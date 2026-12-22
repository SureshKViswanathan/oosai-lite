/**
 * Local IndexedDB Master Catalog Cache
 * Stores synced OneHealth Prescription, Investigation/Service, Diagnosis, and Complaint catalogs
 * locally in the browser for instant offline fuzzy + phonetic matching (zero per-item latency).
 */

const DB_NAME = 'oosai_lite_catalog_db';
const DB_VERSION = 2;
const STORE_CATALOGS = 'catalogs';
const STORE_META = 'meta';
const STORE_TERMINOLOGY = 'terminology';

function openDb() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_CATALOGS)) {
        db.createObjectStore(STORE_CATALOGS, { keyPath: 'type' });
      }
      if (!db.objectStoreNames.contains(STORE_META)) {
        db.createObjectStore(STORE_META, { keyPath: 'key' });
      }
      if (!db.objectStoreNames.contains(STORE_TERMINOLOGY)) {
        db.createObjectStore(STORE_TERMINOLOGY, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

export async function saveCatalogBundle(bundle) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_CATALOGS, STORE_META], 'readwrite');
    const catStore = tx.objectStore(STORE_CATALOGS);
    const metaStore = tx.objectStore(STORE_META);

    catStore.put({ type: 'prescriptions', items: bundle.prescriptions || [] });
    catStore.put({ type: 'investigations', items: bundle.investigations || [] });
    catStore.put({ type: 'diagnoses', items: bundle.diagnoses || [] });
    catStore.put({ type: 'complaints', items: bundle.complaints || [] });
    catStore.put({ type: 'allergies', items: bundle.allergies || [] });

    metaStore.put({ key: 'version', value: bundle.version || 1 });
    metaStore.put({ key: 'etag', value: bundle.etag || '' });
    metaStore.put({ key: 'lastSyncAt', value: bundle.lastSyncAt || new Date().toISOString() });

    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

export async function loadCatalogBundle() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_CATALOGS, STORE_META], 'readonly');
    const catStore = tx.objectStore(STORE_CATALOGS);
    const metaStore = tx.objectStore(STORE_META);

    const out = {
      version: 0,
      etag: '',
      lastSyncAt: null,
      prescriptions: [],
      investigations: [],
      diagnoses: [],
      complaints: [],
      allergies: [],
    };

    const reqs = [
      [catStore.get('prescriptions'), (r) => { if (r) out.prescriptions = r.items; }],
      [catStore.get('investigations'), (r) => { if (r) out.investigations = r.items; }],
      [catStore.get('diagnoses'), (r) => { if (r) out.diagnoses = r.items; }],
      [catStore.get('complaints'), (r) => { if (r) out.complaints = r.items; }],
      [catStore.get('allergies'), (r) => { if (r) out.allergies = r.items; }],
      [metaStore.get('version'), (r) => { if (r) out.version = r.value; }],
      [metaStore.get('etag'), (r) => { if (r) out.etag = r.value; }],
      [metaStore.get('lastSyncAt'), (r) => { if (r) out.lastSyncAt = r.value; }],
    ];

    for (const [req, cb] of reqs) {
      req.onsuccess = () => cb(req.result);
    }

    tx.oncomplete = () => { db.close(); resolve(out); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

/**
 * Persists the versioned server-synced medical terminology bundle in IndexedDB for instant
 * offline specialty routing, SymSpell/Metaphone matching, and LASA safety checks.
 */
export async function saveTerminologyBundle(bundle) {
  if (!bundle || typeof bundle !== 'object') return;
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_TERMINOLOGY], 'readwrite');
    tx.objectStore(STORE_TERMINOLOGY).put({
      key: 'active_bundle',
      bundle,
      savedAt: new Date().toISOString(),
    });
    tx.oncomplete = () => { db.close(); resolve(); };
    tx.onerror = () => { db.close(); reject(tx.error); };
  });
}

export async function loadTerminologyBundle() {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction([STORE_TERMINOLOGY], 'readonly');
      const req = tx.objectStore(STORE_TERMINOLOGY).get('active_bundle');
      let out = null;
      req.onsuccess = () => {
        out = req.result?.bundle || null;
      };
      tx.oncomplete = () => { db.close(); resolve(out); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  } catch {
    return null;
  }
}
