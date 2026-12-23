import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

function createInMemoryIndexedDb() {
  const databases = new Map();

  function getDbData(name) {
    if (!databases.has(name)) databases.set(name, new Map());
    return databases.get(name);
  }

  return {
    open(name) {
      const req = { result: null, error: null, onupgradeneeded: null, onsuccess: null, onerror: null };
      queueMicrotask(() => {
        const stores = getDbData(name);
        const db = {
          objectStoreNames: {
            contains: (s) => stores.has(s),
          },
          createObjectStore(s, opts = {}) {
            if (!stores.has(s)) stores.set(s, { map: new Map(), keyPath: opts.keyPath || null });
            return stores.get(s);
          },
          transaction(storeNames) {
            const tx = { oncomplete: null, onerror: null };
            const pendingCallbacks = [];
            const api = {
              objectStore(storeName) {
                if (!stores.has(storeName)) stores.set(storeName, { map: new Map(), keyPath: null });
                const store = stores.get(storeName);
                return {
                  put(val, explicitKey) {
                    const k = explicitKey !== undefined ? explicitKey : store.keyPath ? val?.[store.keyPath] : undefined;
                    if (k !== undefined) store.map.set(k, val);
                    return {};
                  },
                  get(key) {
                    const getReq = { result: store.map.get(key), onsuccess: null, onerror: null };
                    pendingCallbacks.push(() => getReq.onsuccess?.());
                    return getReq;
                  },
                };
              },
              get oncomplete() { return tx.oncomplete; },
              set oncomplete(fn) { tx.oncomplete = fn; },
              get onerror() { return tx.onerror; },
              set onerror(fn) { tx.onerror = fn; },
            };
            queueMicrotask(() => {
              for (const cb of pendingCallbacks) cb();
              tx.oncomplete?.();
            });
            return api;
          },
          close() {},
        };
        req.result = db;
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
  };
}

function createFakeElement(tag = 'div', id = '') {
  const classes = new Set();
  const listeners = new Map();
  const attrs = new Map();
  return {
    tagName: tag.toUpperCase(),
    id,
    value: '',
    textContent: '',
    innerHTML: '',
    title: '',
    disabled: false,
    checked: false,
    style: {},
    children: [],
    className: '',
    classList: {
      add: (...c) => c.forEach((x) => classes.add(x)),
      remove: (...c) => c.forEach((x) => classes.delete(x)),
      toggle: (c, force) => {
        if (force === undefined) {
          if (classes.has(c)) classes.delete(c);
          else classes.add(c);
        } else if (force) {
          classes.add(c);
        } else {
          classes.delete(c);
        }
      },
      contains: (c) => classes.has(c),
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.get(k) ?? null; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, ev = {}) {
      for (const fn of listeners.get(type) || []) fn(ev);
    },
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    querySelectorAll() { return []; },
    focus() {},
    remove() {},
  };
}

describe('Workstreams 1-4: Service Worker Orchestration (Model Switch, Updates, Doctor Profiles, Live Events)', () => {
  const origChrome = globalThis.chrome;
  const origBrowser = globalThis.browser;
  const origFetch = globalThis.fetch;
  const origIndexedDb = globalThis.indexedDB;

  let localStore;
  let managedStore;
  let runtimeMessageListeners;
  let emittedRuntimeMessages;
  let sentTabMessages;
  let createdTabs;
  let optionsPageOpened;
  let offscreenResponder;
  let fetchResponder;
  let swDispatch;

  before(async () => {
    localStore = new Map();
    managedStore = {};
    runtimeMessageListeners = [];
    emittedRuntimeMessages = [];
    sentTabMessages = [];
    createdTabs = [];
    optionsPageOpened = 0;
    offscreenResponder = async () => ({ ok: true });
    fetchResponder = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => '' },
      json: async () => ({}),
    });

    const EXT_ID = 'testext1234567890';
    const EXT_ORIGIN = `chrome-extension://${EXT_ID}`;

    globalThis.indexedDB = createInMemoryIndexedDb();
    delete globalThis.browser;
    globalThis.chrome = {
      runtime: {
        id: EXT_ID,
        lastError: null,
        getManifest: () => ({ version: '1.2.0' }),
        getURL: (p = '') => `${EXT_ORIGIN}/${String(p || '').replace(/^\/+/, '')}`,
        getContexts: async () => [{ contextType: 'OFFSCREEN_DOCUMENT' }],
        openOptionsPage: async () => {
          optionsPageOpened += 1;
        },
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onConnect: { addListener() {} },
        onMessage: {
          addListener(fn) {
            runtimeMessageListeners.push(fn);
          },
        },
        sendMessage(msg, cb) {
          if (msg?.target === 'offscreen') {
            Promise.resolve(offscreenResponder(msg)).then(
              (res) => cb?.(res),
              (err) => cb?.({ ok: false, error: err?.message || String(err) })
            );
            return;
          }
          emittedRuntimeMessages.push(msg);
          cb?.({ ok: true });
        },
      },
      offscreen: {
        createDocument: async () => {},
      },
      storage: {
        onChanged: { addListener() {} },
        managed: {
          get(_keys, cb) {
            cb?.({ ...managedStore });
          },
        },
        local: {
          get(keys, cb) {
            if (!keys) {
              cb?.(Object.fromEntries(localStore.entries()));
              return;
            }
            const arr = Array.isArray(keys) ? keys : [keys];
            const out = {};
            for (const k of arr) {
              if (localStore.has(k)) out[k] = localStore.get(k);
            }
            cb?.(out);
          },
          set(obj, cb) {
            for (const [k, v] of Object.entries(obj || {})) {
              localStore.set(k, v);
            }
            cb?.();
          },
          remove(keys, cb) {
            const arr = Array.isArray(keys) ? keys : [keys];
            for (const k of arr) localStore.delete(k);
            cb?.();
          },
        },
      },
      tabs: {
        onRemoved: { addListener() {} },
        query(_q, cb) {
          cb?.([{ id: 42, url: 'http://127.0.0.1:4200/emr/chart', title: 'EMR Chart' }]);
        },
        create(props, cb) {
          createdTabs.push(props);
          cb?.({ id: 99, ...props });
        },
        update(_id, props, cb) {
          cb?.({ id: _id, ...props });
        },
        sendMessage(tabId, msg, cb) {
          sentTabMessages.push({ tabId, msg });
          cb?.({ ok: true });
        },
      },
      commands: {
        onCommand: { addListener() {} },
      },
      scripting: {
        getRegisteredContentScripts: async () => [],
        registerContentScripts: async () => {},
        unregisterContentScripts: async () => {},
      },
      permissions: {
        contains: async () => false,
      },
    };

    globalThis.fetch = async (url, opts = {}) => fetchResponder(String(url), opts);

    const devIdMod = await import('../../extension/src/common/deviceIdentity.js');
    const keyMap = new Map();
    devIdMod.setDeviceKeyStoreForTesting({
      async savePrivateKey(id, key) { keyMap.set(id, key); },
      async loadPrivateKey(id) { return keyMap.get(id) || null; },
    });

    await import('../../extension/src/background/serviceWorker.js');
    assert.ok(runtimeMessageListeners.length >= 1, 'serviceWorker.js must register runtime.onMessage listener');

    swDispatch = (msg, sender = { id: EXT_ID, url: `${EXT_ORIGIN}/options/options.html` }) =>
      new Promise((resolve) => {
        let responded = false;
        const listener = runtimeMessageListeners[0];
        const keepOpen = listener(msg, sender, (resp) => {
          responded = true;
          resolve(resp);
        });
        if (!keepOpen && !responded) resolve(undefined);
      });
  });

  after(() => {
    if (origChrome === undefined) delete globalThis.chrome;
    else globalThis.chrome = origChrome;
    if (origBrowser === undefined) delete globalThis.browser;
    else globalThis.browser = origBrowser;
    globalThis.fetch = origFetch;
    if (origIndexedDb === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = origIndexedDb;
  });

  beforeEach(() => {
    localStore.clear();
    managedStore = {};
    emittedRuntimeMessages.length = 0;
    sentTabMessages.length = 0;
    createdTabs.length = 0;
    optionsPageOpened = 0;

    // Seed configured enrolled workstation session for intranet server
    localStore.set('oosai_it_setup_v1', {
      serverUrl: 'http://127.0.0.1:8787',
      enrollmentKey: 'TEST-KEY',
      workstationName: 'RAD-WS-01',
      allowedDomains: [],
    });
    localStore.set('oosai_auth_session', {
      authMode: 'WORKSTATION',
      accessToken: 'jwt-workstation-token',
      refreshToken: 'refresh-tok',
      expiresAt: Date.now() + 3600_000,
      backendUrl: 'http://127.0.0.1:8787',
      device: { deviceId: 'dev-1', workstationName: 'RAD-WS-01', browserFamily: 'Chrome', browserVersion: '130' },
    });
  });

  it('SWITCH_STT_MODEL saves prefs, invokes OFFSCREEN_SWITCH_STT, broadcasts runtime info, and persists webgpu-too-slow', async () => {
    const offscreenCalls = [];
    offscreenResponder = async (msg) => {
      offscreenCalls.push(msg);
      if (msg.type === 'OFFSCREEN_PROBE_HARDWARE') {
        return {
          ok: true,
          hardware: {
            webgpuAvailable: true,
            shaderF16: false,
            optimalWasmThreads: 4,
            adapterLabel: 'Intel UHD Graphics 630',
            isLikelyIntegratedGpu: true,
            recommendedProfile: 'standard-cpu',
          },
        };
      }
      if (msg.type === 'OFFSCREEN_SWITCH_STT') {
        return {
          ok: true,
          evictedBytes: 718 * 1024 * 1024,
          evictedModels: ['onnx-community/whisper-large-v3-turbo'],
          sttReady: true,
          modelId: 'onnx-community/whisper-small',
          variantKey: 'cpu-q8',
          runtimeBackend: 'wasm',
          sttThreads: 4,
          degradedFromWebGpu: true,
          degradedReason: 'webgpu-too-slow',
          engine: 'whisper-small-wasm',
        };
      }
      return { ok: true };
    };

    const res = await swDispatch({
      type: 'SWITCH_STT_MODEL',
      prefs: { modelProfile: 'standard-cpu', whisperModel: '' },
    });

    assert.equal(res.ok, true);
    assert.equal(res.modelId, 'onnx-community/whisper-small');
    assert.equal(res.runtimeBackend, 'wasm');
    assert.equal(res.sttThreads, 4);
    assert.equal(res.degradedReason, 'webgpu-too-slow');
    assert.equal(res.evictedBytes, 718 * 1024 * 1024);

    const switchCall = offscreenCalls.find((c) => c.type === 'OFFSCREEN_SWITCH_STT');
    assert.ok(switchCall, 'must invoke OFFSCREEN_SWITCH_STT');
    assert.equal(switchCall.modelId, 'onnx-community/whisper-small');
    assert.equal(switchCall.forceTerminateIfBusy, true);
    assert.ok(Array.isArray(switchCall.pinnedModelIds) && switchCall.pinnedModelIds.includes('onnx-community/whisper-small'));

    const runtimeBroadcast = emittedRuntimeMessages.find((m) => m.type === 'STT_RUNTIME_UPDATED');
    assert.ok(runtimeBroadcast, 'must broadcast STT_RUNTIME_UPDATED');
    assert.equal(runtimeBroadcast.runtime.modelId, 'onnx-community/whisper-small');
    assert.equal(runtimeBroadcast.runtime.degradedReason, 'webgpu-too-slow');

    // Verify webgpu-too-slow was persisted strictly per-adapter (never poisoning global webgpuTooSlow when adapterLabel is known!)
    const savedSlow = localStore.get('oosai_webgpu_too_slow_v1');
    assert.equal(savedSlow?.webgpuTooSlow, false);
    assert.equal(savedSlow?.byAdapter?.['Intel UHD Graphics 630'], true);
    assert.equal(savedSlow?.degradedReason, 'webgpu-too-slow');

    // Now test explicit forceWebGpuRetry succeeding on WebGPU -> clears per-adapter slow flag!
    offscreenCalls.length = 0;
    offscreenResponder = async (msg) => {
      offscreenCalls.push(msg);
      if (msg.type === 'OFFSCREEN_SWITCH_STT') {
        return {
          ok: true,
          evictedBytes: 180 * 1024 * 1024,
          evictedModels: ['onnx-community/whisper-small'],
          sttReady: true,
          modelId: 'onnx-community/whisper-large-v3-turbo',
          variantKey: 'webgpu-fp32',
          runtimeBackend: 'webgpu',
          sttThreads: 1,
          degradedFromWebGpu: false,
          degradedReason: null,
          engine: 'whisper-large-v3-turbo-webgpu',
        };
      }
      return { ok: true };
    };
    const retryRes = await swDispatch({
      type: 'SWITCH_STT_MODEL',
      prefs: { modelProfile: 'pro-webgpu-fp32', whisperModel: '' },
      forceWebGpuRetry: true,
    });
    assert.equal(retryRes.ok, true);
    assert.equal(retryRes.runtimeBackend, 'webgpu');
    assert.equal(retryRes.degradedReason, null);
    const retrySwitchCall = offscreenCalls.find((c) => c.type === 'OFFSCREEN_SWITCH_STT');
    assert.equal(retrySwitchCall?.forceWebGpuRetry, true);
    assert.equal(retrySwitchCall?.modelId, 'onnx-community/whisper-large-v3-turbo');
    const clearedSlow = localStore.get('oosai_webgpu_too_slow_v1');
    assert.equal(clearedSlow?.webgpuTooSlow, false);
    assert.equal(clearedSlow?.byAdapter?.['Intel UHD Graphics 630'], undefined);
  });

  it('GET_OPTIONS_STATE treats managed modelProfile:"auto" as unlocked unless lockModelProfile:true', async () => {
    offscreenResponder = async (msg) => {
      if (msg.type === 'OFFSCREEN_PING') {
        return {
          ok: true,
          sttReady: true,
          modelId: 'onnx-community/whisper-small',
          runtimeBackend: 'wasm',
          sttThreads: 4,
          degradedFromWebGpu: false,
          degradedReason: null,
        };
      }
      if (msg.type === 'OFFSCREEN_PROBE_HARDWARE') {
        return { ok: true, hardware: { webgpuAvailable: false, optimalWasmThreads: 4, recommendedProfile: 'standard-cpu' } };
      }
      return { ok: true };
    };
    fetchResponder = async () => ({ ok: false, status: 404, headers: { get: () => '' }, json: async () => ({}) });

    managedStore = { serverUrl: 'http://127.0.0.1:8787', modelProfile: 'auto' };
    const unlockedRes = await swDispatch({ type: 'GET_OPTIONS_STATE' });
    assert.equal(unlockedRes.ok, true);
    assert.equal(unlockedRes.managedLockedKeys.includes('modelProfile'), false);
    assert.equal(unlockedRes.modelProfileLocked, false);
    assert.equal(unlockedRes.loadedSttInfo.modelId, 'onnx-community/whisper-small');
    assert.equal(unlockedRes.loadedSttInfo.sttReady, true);

    managedStore = { serverUrl: 'http://127.0.0.1:8787', modelProfile: 'auto', lockModelProfile: true };
    const lockedRes = await swDispatch({ type: 'GET_OPTIONS_STATE' });
    assert.equal(lockedRes.managedLockedKeys.includes('modelProfile'), true);
    assert.equal(lockedRes.modelProfileLocked, true);
  });

  it('Extension Update Check polls /api/v1/extension/version with ETag 304, compares semver, and exposes updateStatus in GET_POPUP_STATE and GET_OPTIONS_STATE', async () => {
    offscreenResponder = async () => ({ ok: true, sttReady: false });
    const versionReqs = [];
    fetchResponder = async (url, opts) => {
      if (url.endsWith('/api/v1/extension/version')) {
        versionReqs.push({ url, ifNoneMatch: opts.headers?.['If-None-Match'] || '' });
        if (opts.headers?.['If-None-Match'] === '"ver-1.3.0"') {
          return { ok: false, status: 304, headers: { get: () => '"ver-1.3.0"' } };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: (h) => (h.toLowerCase() === 'etag' ? '"ver-1.3.0"' : '') },
          json: async () => ({
            version: '1.3.0',
            buildTag: 'v1.3.0-20261223',
            publishedAt: '2026-12-23T18:00:00Z',
            releaseNotes: 'Roaming personal dictionary & instant model switch',
            artifacts: { chrome: { filename: 'oosai-chrome.zip', url: '/api/v1/extension/download/chrome', bytes: 1234, sha256: 'abc' } },
          }),
        };
      }
      return { ok: false, status: 404, headers: { get: () => '' }, json: async () => ({}) };
    };

    const check1 = await swDispatch({ type: 'CHECK_EXTENSION_UPDATE', force: true });
    assert.equal(check1.ok, true);
    assert.equal(check1.updateStatus.available, true);
    assert.equal(check1.updateStatus.localVersion, '1.2.0');
    assert.equal(check1.updateStatus.serverVersion, '1.3.0');
    assert.equal(check1.updateStatus.updateUrl, 'http://127.0.0.1:8787/update');

    // Exposed identically in GET_POPUP_STATE and GET_OPTIONS_STATE
    const popupState = await swDispatch({ type: 'GET_POPUP_STATE', includeActiveTab: true });
    assert.equal(popupState.ok, true);
    assert.equal(popupState.updateStatus.available, true);
    assert.equal(popupState.updateStatus.serverVersion, '1.3.0');
    assert.equal(popupState.updateStatus.updateUrl, 'http://127.0.0.1:8787/update');

    const optState = await swDispatch({ type: 'GET_OPTIONS_STATE' });
    assert.equal(optState.ok, true);
    assert.equal(optState.updateStatus.available, true);
    assert.equal(optState.updateStatus.serverVersion, '1.3.0');

    // Open update page opens <serverUrl>/update tab cleanly
    const openRes = await swDispatch({ type: 'OPEN_UPDATE_PAGE' });
    assert.equal(openRes.ok, true);
    assert.equal(createdTabs.at(-1)?.url, 'http://127.0.0.1:8787/update');

    // ETag cache hit on subsequent check after TTL expiry
    const cached = localStore.get('oosai_update_status_v1');
    cached.checkedAt = new Date(Date.now() - 5 * 60 * 60 * 1000).toISOString();
    localStore.set('oosai_update_status_v1', cached);
    await swDispatch({ type: 'CHECK_EXTENSION_UPDATE', force: false });
    assert.equal(versionReqs.at(-1)?.ifNoneMatch, '"ver-1.3.0"');
  });

  it('Doctor Profiles full lifecycle: list, select, sync (ETag 304), save, bulk migrate, delete, Whisper prompt boost, GET_PAGE_CONFIG & Guest mode', async () => {
    const fetchLog = [];
    let currentRules = [
      { id: 10, from: 'sub carinal', to: 'subcarinal', specialtyPack: 'radiology', source: 'manual' },
    ];
    let termsVer = 2;

    fetchResponder = async (url, opts) => {
      fetchLog.push({ url, method: opts.method || 'GET', headers: opts.headers || {}, body: opts.body });
      if (url.endsWith('/api/v1/profiles') && (opts.method || 'GET') === 'GET') {
        return {
          ok: true,
          status: 200,
          headers: { get: () => '' },
          json: async () => ({
            allowSelfService: true,
            profiles: [
              { profileId: 'dr.nair', displayName: 'Dr. Anita Nair', hasPin: false, termsVersion: termsVer, ruleCount: currentRules.length },
              { profileId: 'dr.patel', displayName: 'Dr. K. Patel', hasPin: true, termsVersion: 1, ruleCount: 3 },
            ],
          }),
        };
      }
      if (url.endsWith('/api/v1/profiles/select') && opts.method === 'POST') {
        const body = JSON.parse(opts.body);
        if (body.profileId === 'dr.patel' && body.pin !== '1234') {
          return {
            ok: false,
            status: 401,
            headers: { get: () => '' },
            json: async () => ({ code: 'INVALID_PIN', error: 'Invalid 4-digit PIN' }),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: (h) => (h.toLowerCase() === 'etag' ? `"p-v${termsVer}"` : '') },
          json: async () => ({
            ok: true,
            created: false,
            profileToken: 'signed-prof-tok-xyz',
            profile: { profileId: body.profileId, displayName: 'Dr. Anita Nair', hasPin: false, termsVersion: termsVer, ruleCount: currentRules.length },
            termsVersion: termsVer,
            etag: `"p-v${termsVer}"`,
            rules: currentRules,
          }),
        };
      }
      if (url.includes('/api/v1/profiles/dr.nair/rules') && (opts.method || 'GET') === 'GET') {
        if (opts.headers?.['If-None-Match'] === `"p-v${termsVer}"`) {
          return { ok: false, status: 304, headers: { get: () => `"p-v${termsVer}"` } };
        }
        return {
          ok: true,
          status: 200,
          headers: { get: (h) => (h.toLowerCase() === 'etag' ? `"p-v${termsVer}"` : '') },
          json: async () => ({ profileId: 'dr.nair', termsVersion: termsVer, etag: `"p-v${termsVer}"`, rules: currentRules }),
        };
      }
      if (url.endsWith('/api/v1/profiles/dr.nair/rules') && opts.method === 'PUT') {
        assert.equal(opts.headers?.['X-OOSAI-Profile-Token'], 'signed-prof-tok-xyz');
        const body = JSON.parse(opts.body);
        termsVer += 1;
        if (Array.isArray(body.rules)) {
          for (const r of body.rules) {
            currentRules.push({ id: 20 + currentRules.length, from: r.from, to: r.to, source: r.source || 'manual' });
          }
        } else {
          currentRules.push({ id: 20 + currentRules.length, from: body.from, to: body.to, source: body.source || 'manual' });
        }
        return {
          ok: true,
          status: 200,
          headers: { get: (h) => (h.toLowerCase() === 'etag' ? `"p-v${termsVer}"` : '') },
          json: async () => ({ ok: true, profileId: 'dr.nair', termsVersion: termsVer, etag: `"p-v${termsVer}"`, savedCount: 1, skippedCount: 0, rules: currentRules, warnings: [] }),
        };
      }
      if (url.endsWith('/api/v1/profiles/dr.nair/rules/10') && opts.method === 'DELETE') {
        assert.equal(opts.headers?.['X-OOSAI-Profile-Token'], 'signed-prof-tok-xyz');
        termsVer += 1;
        currentRules = currentRules.filter((r) => r.id !== 10);
        return {
          ok: true,
          status: 200,
          headers: { get: (h) => (h.toLowerCase() === 'etag' ? `"p-v${termsVer}"` : '') },
          json: async () => ({ ok: true, profileId: 'dr.nair', deletedRuleId: 10, termsVersion: termsVer, etag: `"p-v${termsVer}"`, rules: currentRules }),
        };
      }
      return { ok: false, status: 404, headers: { get: () => '' }, json: async () => ({}) };
    };

    const tabSender = { id: 'testext1234567890', url: 'http://127.0.0.1:4200/emr', tab: { id: 42, url: 'http://127.0.0.1:4200/emr' } };

    // 1. List profiles
    const listRes = await swDispatch({ type: 'LIST_DOCTOR_PROFILES' }, tabSender);
    assert.equal(listRes.ok, true);
    assert.equal(listRes.allowSelfService, true);
    assert.equal(listRes.profiles.length, 2);

    // 2. Wrong PIN rejected cleanly
    const badPin = await swDispatch({ type: 'SELECT_DOCTOR_PROFILE', profileId: 'dr.patel', pin: '0000' }, tabSender);
    assert.equal(badPin.ok, false);
    assert.equal(badPin.code, 'INVALID_PIN');

    // 3. Select profile without PIN
    const selRes = await swDispatch({ type: 'SELECT_DOCTOR_PROFILE', profileId: 'dr.nair' }, tabSender);
    assert.equal(selRes.ok, true);
    assert.equal(selRes.profile.profileId, 'dr.nair');
    assert.equal(selRes.profile.displayName, 'Dr. Anita Nair');
    assert.equal(selRes.rules.length, 1);

    // 4. GET_PAGE_CONFIG passes personalRules and NEVER leaks profileToken to page script!
    const pageCfg = await swDispatch({ type: 'GET_PAGE_CONFIG' }, tabSender);
    assert.equal(pageCfg.ok, true);
    assert.equal(pageCfg.doctorProfile.profileId, 'dr.nair');
    assert.equal('profileToken' in pageCfg.doctorProfile, false, 'profileToken must stay internal to SW');
    assert.equal(pageCfg.personalRules.length, 1);
    assert.equal(pageCfg.personalRules[0].to, 'subcarinal');

    // 5. ETag 304 sync
    const syncRes = await swDispatch({ type: 'SYNC_DOCTOR_RULES' }, tabSender);
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.notModified, true);

    // 6. PHI & LASA guards block unsafe personal rules BEFORE sending to server
    const phiBlocked = await swDispatch({ type: 'SAVE_DOCTOR_RULE', from: 'patient 9876543210', to: 'pleural effusion' }, tabSender);
    assert.equal(phiBlocked.ok, false);
    assert.equal(phiBlocked.code, 'PHI_CONTAINS_DIGITS');

    const lasaBlocked = await swDispatch({ type: 'SAVE_DOCTOR_RULE', from: 'hydralazine', to: 'hydroxyzine' }, tabSender);
    assert.equal(lasaBlocked.ok, false);
    assert.equal(lasaBlocked.code, 'LASA_PROTECTED_PAIR');

    // 7. Save single rule (including capitalization copd -> COPD & clinical abbreviation pt/inr -> PT/INR) + verify Whisper prompt boost!
    const capRes = await swDispatch({ type: 'SAVE_DOCTOR_RULE', from: 'copd', to: 'COPD', source: 'manual' }, tabSender);
    assert.equal(capRes.ok, true, 'capitalization-only rule copd -> COPD must be allowed');
    const ptInrRes = await swDispatch({ type: 'SAVE_DOCTOR_RULE', from: 'pt/inr', to: 'PT/INR', source: 'manual' }, tabSender);
    assert.equal(ptInrRes.ok, true, 'clinical abbreviation PT/INR must not be blocked as salutation');
    const exactSameBlocked = await swDispatch({ type: 'SAVE_DOCTOR_RULE', from: 'COPD', to: 'COPD', source: 'manual' }, tabSender);
    assert.equal(exactSameBlocked.ok, false);
    assert.equal(exactSameBlocked.code, 'RULE_IDENTICAL');

    const saveRes = await swDispatch({ type: 'SAVE_DOCTOR_RULE', from: 'endo bronchial', to: 'endobronchial', source: 'inline_edit' }, tabSender);
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.rules.length, 4);

    let capturedStartMsg = null;
    offscreenResponder = async (msg) => {
      if (msg.type === 'OFFSCREEN_MIC_START') {
        capturedStartMsg = msg;
        return { ok: true, sttReady: false, sttLoading: true, modelId: 'onnx-community/whisper-small', runtimeBackend: 'wasm', sttThreads: 4 };
      }
      return { ok: true };
    };
    const startRes = await swDispatch({ type: 'START_LIVE_DICTATION', mode: 'voice-typing' }, tabSender);
    assert.equal(startRes.ok, true);
    assert.ok(capturedStartMsg?.initialPrompt, 'must compute Whisper initialPrompt');
    assert.match(capturedStartMsg.initialPrompt, /subcarinal/i);
    assert.match(capturedStartMsg.initialPrompt, /endobronchial/i);
    assert.ok(
      capturedStartMsg.initialPrompt.indexOf('subcarinal') < 80,
      'personal target words must be prepended at the front of the Whisper prompt'
    );

    // 8. Forward live mic events (stt_loading, stt_ready, chunk_transcribing, stt_error) to active tab
    sentTabMessages.length = 0;
    for (const evt of [
      { kind: 'stt_loading', sessionId: startRes.sessionId, pct: 60, phase: 'loading', modelId: 'onnx-community/whisper-small' },
      { kind: 'stt_ready', sessionId: startRes.sessionId, modelId: 'onnx-community/whisper-small', runtimeBackend: 'wasm', sttThreads: 4, degradedReason: null },
      { kind: 'chunk_transcribing', sessionId: startRes.sessionId, active: true },
      { kind: 'stt_error', sessionId: startRes.sessionId, code: 'STT_CHUNK_TIMEOUT', error: 'Chunk timed out' },
    ]) {
      await swDispatch({ type: 'OFFSCREEN_MIC_EVENT', event: evt });
    }
    const forwardedKinds = sentTabMessages
      .filter((m) => m.tabId === 42 && m.msg?.type === 'OOSAI_MIC_EVENT')
      .map((m) => m.msg.event.kind);
    assert.deepEqual(forwardedKinds, ['stt_loading', 'stt_ready', 'chunk_transcribing', 'stt_error']);

    // 9. Bulk migrate + Delete rule
    const bulkRes = await swDispatch({
      type: 'SAVE_DOCTOR_RULES_BULK',
      rules: [
        { from: 'para tracheal', to: 'paratracheal' },
        { from: 'left', to: 'right' }, // LASA skipped with warning!
      ],
    });
    assert.equal(bulkRes.ok, true);
    assert.equal(bulkRes.warnings.length, 1);
    assert.equal(bulkRes.warnings[0].code, 'LASA_PROTECTED_PAIR');

    const delRes = await swDispatch({ type: 'DELETE_DOCTOR_RULE', ruleId: 10 });
    assert.equal(delRes.ok, true);
    assert.equal(delRes.rules.some((r) => r.id === 10), false);

    // 10. Switch to Guest clears active profile
    const guestRes = await swDispatch({ type: 'SELECT_DOCTOR_PROFILE', guest: true }, tabSender);
    assert.equal(guestRes.ok, true);
    assert.equal(guestRes.guest, true);
    assert.equal(guestRes.profile.isGuest, true);

    const guestPageCfg = await swDispatch({ type: 'GET_PAGE_CONFIG' }, tabSender);
    assert.equal(guestPageCfg.doctorProfile.isGuest, true);
    assert.deepEqual(guestPageCfg.personalRules, []);

    // 11. OPEN_OPTIONS_PAGE from content tab works cleanly
    const optOpen = await swDispatch({ type: 'OPEN_OPTIONS_PAGE' }, tabSender);
    assert.equal(optOpen.ok, true);
    assert.equal(optionsPageOpened, 1);

    // 12. Guest mode local fallback for inline "Fix & Remember for Me" (still enforces PHI & LASA!)
    const guestPhi = await swDispatch(
      { type: 'SAVE_DOCTOR_RULE', from: 'mrn 12345', to: 'pleural effusion', fallbackToLocal: true },
      tabSender
    );
    assert.equal(guestPhi.ok, false);
    const guestLocalSave = await swDispatch(
      { type: 'SAVE_DOCTOR_RULE', from: 'sub carinal', to: 'subcarinal', fallbackToLocal: true },
      tabSender
    );
    assert.equal(guestLocalSave.ok, true);
    assert.equal(guestLocalSave.savedLocally, true);
    assert.equal(guestLocalSave.guest, true);

    // 13. Offline fallback: non-PIN cached profile selects offline; PIN-protected profile is never bypassed offline
    const rulesCache = localStore.get('oosai_doctor_rules_cache_v1') || {};
    rulesCache['dr.pinlocked'] = {
      profileId: 'dr.pinlocked',
      displayName: 'Dr. Locked',
      hasPin: true,
      termsVersion: 1,
      rules: [{ id: 99, from: 'foo bar', to: 'foobar' }],
      cachedAt: new Date().toISOString(),
    };
    localStore.set('oosai_doctor_rules_cache_v1', rulesCache);

    fetchResponder = async () => {
      throw new Error('Network unreachable');
    };
    const offlineOk = await swDispatch({ type: 'SELECT_DOCTOR_PROFILE', profileId: 'dr.nair' }, tabSender);
    assert.equal(offlineOk.ok, true);
    assert.equal(offlineOk.offline, true);
    assert.equal(offlineOk.profile.profileId, 'dr.nair');

    const offlinePinBlocked = await swDispatch({ type: 'SELECT_DOCTOR_PROFILE', profileId: 'dr.pinlocked' }, tabSender);
    assert.equal(offlinePinBlocked.ok, false);
    assert.equal(offlinePinBlocked.offline, true);
  });

  it('SWITCH_STT_MODEL degrades gracefully to DISPOSE + CLEAR_INACTIVE + WARMUP if host lacks OFFSCREEN_SWITCH_STT', async () => {
    const seq = [];
    offscreenResponder = async (msg) => {
      seq.push(msg.type);
      if (msg.type === 'OFFSCREEN_PROBE_HARDWARE') {
        return { ok: true, hardware: { webgpuAvailable: false, optimalWasmThreads: 4, recommendedProfile: 'standard-cpu' } };
      }
      if (msg.type === 'OFFSCREEN_SWITCH_STT') {
        return { ok: false, error: 'Unknown offscreen message: OFFSCREEN_SWITCH_STT' };
      }
      if (msg.type === 'OFFSCREEN_DISPOSE_STT') {
        return { ok: true, disposed: true };
      }
      if (msg.type === 'OFFSCREEN_CLEAR_INACTIVE_MODELS') {
        return { ok: true, freedBytes: 500 * 1024 * 1024, removedModels: ['onnx-community/whisper-large-v3-turbo'] };
      }
      if (msg.type === 'OFFSCREEN_WARMUP_STT') {
        return { ok: true, sttReady: true, modelId: 'onnx-community/whisper-small', runtimeBackend: 'wasm', sttThreads: 4 };
      }
      return { ok: true };
    };

    const res = await swDispatch({
      type: 'SWITCH_STT_MODEL',
      prefs: { modelProfile: 'standard-cpu' },
    });
    assert.equal(res.ok, true);
    assert.equal(res.evictedBytes, 500 * 1024 * 1024);
    assert.equal(res.modelId, 'onnx-community/whisper-small');
    assert.ok(seq.includes('OFFSCREEN_DISPOSE_STT'));
    assert.ok(seq.includes('OFFSCREEN_CLEAR_INACTIVE_MODELS'));
    assert.ok(seq.includes('OFFSCREEN_WARMUP_STT'));
  });

  it('authenticatedProfileFetch refreshes expired workstation JWT on 401 TOKEN_EXPIRED even when X-OOSAI-Profile-Token is sent', async () => {
    let rulesAttempts = 0;
    let refreshCalled = 0;

    fetchResponder = async (url, opts) => {
      if (url.endsWith('/api/v1/profiles/select') && opts.method === 'POST') {
        return {
          ok: true,
          status: 200,
          headers: { get: () => '"v1"' },
          json: async () => ({
            ok: true,
            created: false,
            profileToken: 'valid-prof-token',
            profile: { profileId: 'dr.jwt', displayName: 'Dr. JWT', hasPin: false, termsVersion: 1, ruleCount: 0 },
            termsVersion: 1,
            etag: '"v1"',
            rules: [],
          }),
        };
      }
      if (url.endsWith('/api/v1/auth/refresh') && opts.method === 'POST') {
        refreshCalled += 1;
        return {
          ok: true,
          status: 200,
          headers: { get: () => '' },
          json: async () => ({
            authMode: 'WORKSTATION',
            accessToken: 'refreshed-jwt-token',
            refreshToken: 'refresh-tok-2',
            expiresIn: 3600,
            device: { deviceId: 'dev-1', workstationName: 'RAD-WS-01' },
          }),
        };
      }
      if (url.includes('/api/v1/profiles/dr.jwt/rules') && (opts.method || 'GET') === 'GET') {
        rulesAttempts += 1;
        assert.equal(opts.headers?.['X-OOSAI-Profile-Token'], 'valid-prof-token');
        if (opts.headers?.Authorization === 'Bearer jwt-workstation-token') {
          const payload = { code: 'TOKEN_EXPIRED', error: 'Workstation token expired' };
          return {
            ok: false,
            status: 401,
            headers: { get: () => '' },
            clone: () => ({ json: async () => payload }),
            json: async () => payload,
          };
        }
        assert.equal(opts.headers?.Authorization, 'Bearer refreshed-jwt-token');
        return {
          ok: true,
          status: 200,
          headers: { get: () => '"v2"' },
          json: async () => ({
            profileId: 'dr.jwt',
            termsVersion: 2,
            etag: '"v2"',
            rules: [{ id: 77, from: 'plural effusion', to: 'pleural effusion', source: 'manual' }],
          }),
        };
      }
      return { ok: false, status: 404, headers: { get: () => '' }, json: async () => ({}) };
    };

    const tabSender = { id: 'testext1234567890', url: 'http://127.0.0.1:4200/emr', tab: { id: 42, url: 'http://127.0.0.1:4200/emr' } };
    const sel = await swDispatch({ type: 'SELECT_DOCTOR_PROFILE', profileId: 'dr.jwt' }, tabSender);
    assert.equal(sel.ok, true);

    const syncRes = await swDispatch({ type: 'SYNC_DOCTOR_RULES', force: true }, tabSender);
    assert.equal(syncRes.ok, true);
    assert.equal(refreshCalled, 1, 'must refresh workstation JWT on 401 TOKEN_EXPIRED');
    assert.equal(rulesAttempts, 2, 'must retry rules fetch with refreshed workstation JWT');
    assert.equal(syncRes.rules.length, 1);
    assert.equal(syncRes.rules[0].to, 'pleural effusion');
  });
});

describe('Workstreams 1 & 4: DictationOverlay Live UX, Error Banners, Profile Switcher & Remember Chip', () => {
  it('renders stt_loading percentage, transcribing shimmer, red error banner with Open Settings, profile chip & remember chip', async () => {
    const { DictationOverlay } = await import('../../extension/src/content/overlayWidget.js');
    const calls = { openSettings: 0, rememberSave: [], rememberHospital: [], rememberDismiss: [] };
    const overlay = new DictationOverlay({
      onOpenSettings: () => { calls.openSettings += 1; },
      onRememberSaveForMe: (c) => calls.rememberSave.push(c),
      onRememberSubmitHospital: (c) => calls.rememberHospital.push(c),
      onRememberDismiss: (c) => calls.rememberDismiss.push(c),
    });

    // Attach lightweight fake elements directly to test DOM state transitions deterministically in Node
    overlay.mounted = true;
    overlay.panelOpen = true;
    overlay.activeMode = 'dictation-panel';
    overlay.liveState = 'RECORDING';
    overlay.els = {
      pillBar: createFakeElement('div'),
      pillDot: createFakeElement('span'),
      panelDot: createFakeElement('span'),
      sfDot: createFakeElement('span'),
      btnMainMic: createFakeElement('button'),
      pillMicLabel: createFakeElement('span'),
      btnPillPause: createFakeElement('button'),
      btnPanelMic: createFakeElement('button'),
      btnPanelPause: createFakeElement('button'),
      btnSfStart: createFakeElement('button'),
      btnSfPause: createFakeElement('button'),
      btnSfResume: createFakeElement('button'),
      btnSfRestart: createFakeElement('button'),
      btnSfStop: createFakeElement('button'),
      pillStatus: createFakeElement('span'),
      panelStatus: createFakeElement('span'),
      sfStatusLine: createFakeElement('div'),
      pillTranscribing: createFakeElement('span'),
      panelTranscribing: createFakeElement('span'),
      pillErrorBanner: createFakeElement('div'),
      pillErrorText: createFakeElement('span'),
      btnPillErrorSettings: createFakeElement('button'),
      panelErrorBanner: createFakeElement('div'),
      panelErrorText: createFakeElement('span'),
      btnPanelErrorSettings: createFakeElement('button'),
      btnProfileChip: createFakeElement('button'),
      panelRememberChip: createFakeElement('div'),
      panelRememberText: createFakeElement('span'),
    };
    overlay.els.pillTranscribing.classList.add('hidden');
    overlay.els.panelTranscribing.classList.add('hidden');
    overlay.els.pillErrorBanner.classList.add('hidden');
    overlay.els.panelErrorBanner.classList.add('hidden');
    overlay.els.panelRememberChip.classList.add('hidden');

    // 1. stt_loading displays percentage
    overlay.setSttLoading({ pct: 42, phase: 'loading', modelId: 'onnx-community/whisper-small' });
    assert.equal(overlay.els.pillStatus.textContent, 'Loading local model (42%)...');
    assert.equal(overlay.els.panelStatus.textContent, 'Loading local model (42%)...');

    // 2. chunk_transcribing toggles shimmer indicator
    overlay.setTranscribing(true, 'dictation-panel');
    assert.equal(overlay.els.pillTranscribing.classList.contains('hidden'), false);
    assert.equal(overlay.els.panelTranscribing.classList.contains('hidden'), false);
    overlay.setTranscribing(false, 'dictation-panel');
    assert.equal(overlay.els.pillTranscribing.classList.contains('hidden'), true);
    assert.equal(overlay.els.panelTranscribing.classList.contains('hidden'), true);

    // 3. stt_error shows red error banner on pill + panel and clears shimmer
    overlay.setTranscribing(true, 'dictation-panel');
    overlay.showErrorBanner('Local AI model files not found on hospital server.', { showOpenSettings: true, mode: 'dictation-panel' });
    assert.equal(overlay.els.pillTranscribing.classList.contains('hidden'), true);
    assert.equal(overlay.els.pillErrorBanner.classList.contains('hidden'), false);
    assert.equal(overlay.els.panelErrorBanner.classList.contains('hidden'), false);
    assert.match(overlay.els.pillErrorText.textContent, /model files not found/i);
    assert.equal(overlay.els.btnPillErrorSettings.classList.contains('hidden'), false);

    // 4. stt_ready clears error banner & restores Listening status
    overlay.setSttReady({ modelId: 'onnx-community/whisper-small', runtimeBackend: 'wasm', degradedReason: null });
    assert.equal(overlay.els.pillErrorBanner.classList.contains('hidden'), true);
    assert.equal(overlay.els.panelErrorBanner.classList.contains('hidden'), true);
    assert.equal(overlay.els.pillStatus.textContent, 'Listening (Panel)...');

    // 5. Doctor profile chip transitions Guest -> Active Doctor -> Guest
    overlay.setDoctorProfileState({ isGuest: false, profileId: 'dr.nair', displayName: 'Dr. Anita Nair', ruleCount: 5 });
    assert.equal(overlay.els.btnProfileChip.textContent, 'Dr. Anita Nair \u25BE');
    assert.equal(overlay.els.btnProfileChip.classList.contains('active-profile'), true);

    overlay.setDoctorProfileState({ isGuest: true });
    assert.equal(overlay.els.btnProfileChip.textContent, 'Guest \u25BE');
    assert.equal(overlay.els.btnProfileChip.classList.contains('active-profile'), false);

    // 6. Inline "Fix & Remember for Me" chip
    overlay.showRememberChip({ from: 'plural effusion', to: 'pleural effusion', profileName: 'Dr. Anita Nair' });
    assert.equal(overlay.els.panelRememberChip.classList.contains('hidden'), false);
    assert.equal(
      overlay.els.panelRememberText.textContent,
      'Remember "plural effusion" \u2192 "pleural effusion" for Dr. Anita Nair?'
    );
    overlay.hideRememberChip();
    assert.equal(overlay.els.panelRememberChip.classList.contains('hidden'), true);
  });
});

describe('Workstreams 1-4: Content Script, Popup & Settings Wiring & Contract Invariants', () => {
  it('contentMain.js handles all v1.3 mic events, stop failure visibility, personalRules & non-PHI inline edit detection', () => {
    const src = fs.readFileSync(path.join(ROOT, 'extension/src/content/contentMain.js'), 'utf8');

    // Live events & error visibility (including Smart Fill tail STT failure evt.ok === false)
    for (const token of [
      "evt.kind === 'stt_loading'",
      "evt.kind === 'stt_ready'",
      "evt.kind === 'chunk_transcribing'",
      "evt.kind === 'stt_error'",
      'res && res.ok === false',
      'evt && evt.ok === false',
      'showErrorBanner',
      'OPEN_OPTIONS_PAGE',
    ]) {
      assert.ok(src.includes(token), `contentMain.js missing required live UX handler: ${token}`);
    }

    // Personal pronunciation dictionary + inline "Fix & Remember"
    for (const token of [
      'OOSAI_DOCTOR_PROFILE_UPDATED',
      'LIST_DOCTOR_PROFILES',
      'SELECT_DOCTOR_PROFILE',
      'SAVE_DOCTOR_RULE',
      'personalRules',
      'refineTranscriptLocally',
      'extractPersonalEditCandidate',
      'showRememberChip',
      'handleRememberSaveForMe',
      'handleRememberSubmitHospital',
    ]) {
      assert.ok(src.includes(token), `contentMain.js missing required personal dictionary integration: ${token}`);
    }
  });

  it('popup HTML/JS renders Update Available banner, Doctor Profile Switcher (with PIN, + New Profile, Guest), and GPU fallback guidance', () => {
    const html = fs.readFileSync(path.join(ROOT, 'extension/src/popup/popup.html'), 'utf8');
    const js = fs.readFileSync(path.join(ROOT, 'extension/src/popup/popup.js'), 'utf8');

    for (const token of [
      'data-testid="oosai-update-banner"',
      'data-testid="oosai-update-btn"',
      'data-testid="oosai-popup-profile-chip"',
      'data-testid="oosai-popup-profile-menu"',
      'data-testid="oosai-popup-pin-input"',
      'data-testid="oosai-popup-profile-new"',
      'data-testid="oosai-popup-profile-guest"',
      'data-testid="oosai-popup-gpu-warning"',
    ]) {
      assert.ok(html.includes(token), `popup.html missing ${token}`);
    }

    for (const token of [
      "type: 'GET_POPUP_STATE'",
      "type: 'LIST_DOCTOR_PROFILES'",
      "type: 'SELECT_DOCTOR_PROFILE'",
      "type: 'OPEN_UPDATE_PAGE'",
      'Update Available (v',
      'webgpu-too-slow',
    ]) {
      assert.ok(js.includes(token), `popup.js missing ${token}`);
    }
  });

  it('options HTML/JS renders Loaded Model badge, SWITCH_STT_MODEL wiring, GPU speed warning, Update banner & My Pronunciation Dictionary', () => {
    const html = fs.readFileSync(path.join(ROOT, 'extension/src/options/options.html'), 'utf8');
    const js = fs.readFileSync(path.join(ROOT, 'extension/src/options/options.js'), 'utf8');

    for (const token of [
      'data-testid="oosai-update-banner"',
      'data-testid="oosai-update-btn"',
      'data-testid="oosai-loaded-model-badge"',
      'data-testid="oosai-gpu-speed-warning"',
      'My Pronunciation Dictionary (Synced Across PCs)',
      'data-testid="oosai-personal-dict-section"',
      'data-testid="oosai-personal-search"',
      'data-testid="oosai-sync-personal-btn"',
      'data-testid="oosai-migrate-local-btn"',
      'data-testid="oosai-personal-guest-note"',
    ]) {
      assert.ok(html.includes(token), `options.html missing ${token}`);
    }

    for (const token of [
      "type: 'SWITCH_STT_MODEL'",
      'Currently Loaded in Memory:',
      'webgpu-too-slow',
      'isLikelyIntegratedGpu',
      'Update Available (v',
      "type: 'SAVE_DOCTOR_RULE'",
      "type: 'SAVE_DOCTOR_RULES_BULK'",
      "type: 'DELETE_DOCTOR_RULE'",
      "type: 'SYNC_DOCTOR_RULES'",
      "type: 'LIST_DOCTOR_PROFILES'",
      "type: 'SELECT_DOCTOR_PROFILE'",
      'const delRes = await sendRuntimeMessage',
    ]) {
      assert.ok(js.includes(token), `options.js missing ${token}`);
    }
  });
});
