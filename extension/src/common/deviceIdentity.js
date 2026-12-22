/**
 * Persistent Browser + Workstation Device Identity (WebCrypto ECDSA P-256)
 * - Generates a NON-EXTRACTABLE ECDSA P-256 private key and persists the CryptoKey directly in IndexedDB
 * - Stores ONLY public metadata + publicKeyJwk in extension storage.local (zero private key material!)
 * - Transparently migrates legacy enrolled devices that previously stored extractable privateKeyJwk
 *   in storage.local -> non-extractable CryptoKey in IndexedDB, preserving deviceId & publicKeyJwk.
 */

import { detectBrowserInfo, getExtensionId, getExtensionVersion, storageGet, storageSet } from './browserApi.js';

const STORAGE_KEY = 'oosai_device_identity_v1';
const KEY_DB_NAME = 'oosai_lite_identity_db';
const KEY_DB_VERSION = 1;
const KEY_STORE = 'keys';

function createIndexedDbKeyStore() {
  const openDb = () =>
    new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB is unavailable in this environment'));
        return;
      }
      const req = indexedDB.open(KEY_DB_NAME, KEY_DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(KEY_STORE)) {
          db.createObjectStore(KEY_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

  return {
    async savePrivateKey(deviceId, cryptoKey) {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction([KEY_STORE], 'readwrite');
        tx.objectStore(KEY_STORE).put(cryptoKey, `priv:${deviceId}`);
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error);
        };
      });
    },
    async loadPrivateKey(deviceId) {
      const db = await openDb();
      return new Promise((resolve, reject) => {
        const tx = db.transaction([KEY_STORE], 'readonly');
        const req = tx.objectStore(KEY_STORE).get(`priv:${deviceId}`);
        let key = null;
        req.onsuccess = () => {
          key = req.result || null;
        };
        tx.oncomplete = () => {
          db.close();
          resolve(key);
        };
        tx.onerror = () => {
          db.close();
          reject(tx.error);
        };
      });
    },
  };
}

let activeKeyStore = createIndexedDbKeyStore();
let identityLock = Promise.resolve();

/**
 * Allows unit tests in Node to inject an in-memory CryptoKey store (never used in browsers).
 */
export function setDeviceKeyStoreForTesting(customStore) {
  activeKeyStore = customStore || createIndexedDbKeyStore();
}

function serializeIdentityOp(fn) {
  const next = identityLock.then(fn, fn);
  identityLock = next.catch(() => {});
  return next;
}

async function sha256Hex(str) {
  const data = new TextEncoder().encode(str);
  const hashBuf = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

async function buildEnrichedIdentity(base, customWorkstationName) {
  const browserInfo = detectBrowserInfo();
  const extId = getExtensionId();
  const extVersion = getExtensionVersion();
  const workstationName = customWorkstationName || base.workstationName;
  const browserFingerprint = await sha256Hex(
    `${base.deviceId}|${browserInfo.browserFamily}|${browserInfo.platform}|${extId}`
  );
  return {
    deviceId: base.deviceId,
    workstationName,
    publicKeyJwk: base.publicKeyJwk,
    keyStorage: base.keyStorage || 'indexeddb-non-extractable',
    createdAt: base.createdAt,
    browserFamily: browserInfo.browserFamily,
    browserVersion: browserInfo.browserVersion,
    extensionId: extId,
    extensionVersion: extVersion,
    browserFingerprint,
  };
}

export function getOrCreateDeviceIdentity(customWorkstationName = '') {
  return serializeIdentityOp(async () => {
    const stored = (await storageGet([STORAGE_KEY]))[STORAGE_KEY];

    if (stored?.deviceId && stored?.publicKeyJwk) {
      // 1. Transparent migration from legacy extractable JWK in storage.local -> non-extractable CryptoKey in IndexedDB
      if (stored.privateKeyJwk) {
        const importableJwk = { ...stored.privateKeyJwk, ext: false, key_ops: ['sign'] };
        const nonExtractablePrivKey = await crypto.subtle.importKey(
          'jwk',
          importableJwk,
          { name: 'ECDSA', namedCurve: 'P-256' },
          false, // NON-EXTRACTABLE!
          ['sign']
        );
        await activeKeyStore.savePrivateKey(stored.deviceId, nonExtractablePrivKey);
        const workstationName = customWorkstationName || stored.workstationName;
        const migrated = {
          deviceId: stored.deviceId,
          workstationName,
          publicKeyJwk: stored.publicKeyJwk,
          keyStorage: 'indexeddb-non-extractable',
          createdAt: stored.createdAt || new Date().toISOString(),
          migratedAt: new Date().toISOString(),
        };
        // Overwrite storage.local WITHOUT privateKeyJwk!
        await storageSet({ [STORAGE_KEY]: migrated });
        return buildEnrichedIdentity(migrated, workstationName);
      }

      // 2. Verify non-extractable CryptoKey exists in IndexedDB
      const existingPrivKey = await activeKeyStore.loadPrivateKey(stored.deviceId).catch(() => null);
      if (existingPrivKey) {
        const workstationName = customWorkstationName || stored.workstationName;
        if (customWorkstationName && customWorkstationName !== stored.workstationName) {
          await storageSet({
            [STORAGE_KEY]: {
              deviceId: stored.deviceId,
              workstationName,
              publicKeyJwk: stored.publicKeyJwk,
              keyStorage: 'indexeddb-non-extractable',
              createdAt: stored.createdAt,
            },
          });
        }
        return buildEnrichedIdentity(stored, workstationName);
      }
    }

    // 3. Brand-new device identity: generate NON-EXTRACTABLE ECDSA P-256 keypair
    //    Per W3C WebCrypto spec, publicKey remains exportable while privateKey.extractable === false
    const deviceId = crypto.randomUUID();
    const keyPair = await crypto.subtle.generateKey(
      { name: 'ECDSA', namedCurve: 'P-256' },
      false,
      ['sign', 'verify']
    );
    const publicKeyJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
    await activeKeyStore.savePrivateKey(deviceId, keyPair.privateKey);

    const workstationName = customWorkstationName || `OP-WS-${deviceId.slice(0, 6).toUpperCase()}`;
    const persisted = {
      deviceId,
      workstationName,
      publicKeyJwk,
      keyStorage: 'indexeddb-non-extractable',
      createdAt: new Date().toISOString(),
    };

    await storageSet({ [STORAGE_KEY]: persisted });
    return buildEnrichedIdentity(persisted, workstationName);
  });
}

export async function signDeviceAttestation(identity, nonce) {
  const privKey = await activeKeyStore.loadPrivateKey(identity.deviceId);
  if (!privKey) {
    throw new Error('Non-extractable workstation private key not found in IndexedDB');
  }
  const message = new TextEncoder().encode(`${identity.deviceId}:${nonce}`);
  const sigBuf = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, privKey, message);
  return arrayBufferToBase64(sigBuf);
}
