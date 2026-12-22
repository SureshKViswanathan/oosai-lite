/**
 * Cross-Browser Manifest V3 WebExtension API Shim (Chrome, Firefox, Safari)
 */

const isPromiseBrowserApi = typeof globalThis.browser !== 'undefined';
const rawApi = isPromiseBrowserApi ? globalThis.browser : globalThis.chrome;

export const extApi = rawApi;

function getRawApi() {
  if (typeof globalThis.browser !== 'undefined') return { api: globalThis.browser, promiseOnly: true };
  return { api: globalThis.chrome, promiseOnly: false };
}

export function detectBrowserInfo() {
  const ua = typeof navigator !== 'undefined' ? navigator.userAgent : '';
  let family = 'Chrome';
  let version = '0';

  if (/Firefox\/([\d.]+)/.test(ua)) {
    family = 'Firefox';
    version = RegExp.$1;
  } else if (/Edg\/([\d.]+)/.test(ua)) {
    family = 'Edge';
    version = RegExp.$1;
  } else if (/Chrome\/([\d.]+)/.test(ua)) {
    family = 'Chrome';
    version = RegExp.$1;
  } else if (/Version\/([\d.]+).*Safari/.test(ua)) {
    family = 'Safari';
    version = RegExp.$1;
  }

  return {
    browserFamily: family,
    browserVersion: version,
    platform: typeof navigator !== 'undefined' ? (navigator.platform || 'unknown') : 'unknown',
    userAgent: ua,
  };
}

export function getExtensionVersion() {
  try {
    return extApi?.runtime?.getManifest?.()?.version || '1.0.0';
  } catch {
    return '1.0.0';
  }
}

export function getExtensionId() {
  try {
    return extApi?.runtime?.id || 'local-dev';
  } catch {
    return 'local-dev';
  }
}

export function getExtensionOrigin() {
  try {
    if (typeof extApi?.runtime?.getURL === 'function') {
      const rootUrl = extApi.runtime.getURL('');
      if (rootUrl) {
        const parsed = new URL(rootUrl);
        if (parsed.protocol && parsed.host) {
          return `${parsed.protocol}//${parsed.host}`.toLowerCase();
        }
      }
    }
  } catch {}
  return '';
}

export async function storageGet(keys) {
  const { api, promiseOnly } = getRawApi();
  if (!api?.storage?.local) return {};
  if (promiseOnly) {
    try {
      return (await api.storage.local.get(keys)) || {};
    } catch {
      return {};
    }
  }
  return new Promise((resolve) => {
    try {
      const maybePromise = api.storage.local.get(keys, (res) => resolve(res || {}));
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then((res) => resolve(res || {}), () => resolve({}));
      }
    } catch {
      resolve({});
    }
  });
}

export async function storageSet(items) {
  const { api, promiseOnly } = getRawApi();
  if (!api?.storage?.local) return;
  if (promiseOnly) {
    await api.storage.local.set(items);
    return;
  }
  return new Promise((resolve) => {
    try {
      const maybePromise = api.storage.local.set(items, () => resolve());
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(() => resolve(), () => resolve());
      }
    } catch {
      resolve();
    }
  });
}

export async function storageRemove(keys) {
  const { api, promiseOnly } = getRawApi();
  if (!api?.storage?.local) return;
  if (promiseOnly) {
    await api.storage.local.remove(keys);
    return;
  }
  return new Promise((resolve) => {
    try {
      const maybePromise = api.storage.local.remove(keys, () => resolve());
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(() => resolve(), () => resolve());
      }
    } catch {
      resolve();
    }
  });
}

export async function storageManagedGet(keys = null) {
  const { api, promiseOnly } = getRawApi();
  if (!api?.storage?.managed?.get) return {};
  if (promiseOnly) {
    try {
      return (await api.storage.managed.get(keys)) || {};
    } catch {
      return {};
    }
  }
  return new Promise((resolve) => {
    try {
      const maybePromise = api.storage.managed.get(keys, (res) => {
        if (api.runtime?.lastError) return resolve({});
        resolve(res || {});
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then((res) => resolve(res || {}), () => resolve({}));
      }
    } catch {
      resolve({});
    }
  });
}

export async function tabsQuery(queryInfo) {
  const { api, promiseOnly } = getRawApi();
  if (!api?.tabs?.query) return [];
  if (promiseOnly) {
    try {
      return (await api.tabs.query(queryInfo)) || [];
    } catch {
      return [];
    }
  }
  return new Promise((resolve) => {
    try {
      const maybePromise = api.tabs.query(queryInfo, (tabs) => {
        if (api.runtime?.lastError) return resolve([]);
        resolve(tabs || []);
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then((tabs) => resolve(tabs || []), () => resolve([]));
      }
    } catch {
      resolve([]);
    }
  });
}

export async function tabsCreate(createProperties) {
  const { api, promiseOnly } = getRawApi();
  if (!api?.tabs?.create) return null;
  if (promiseOnly) {
    return api.tabs.create(createProperties);
  }
  return new Promise((resolve, reject) => {
    try {
      const maybePromise = api.tabs.create(createProperties, (tab) => {
        const lastErr = api.runtime?.lastError;
        if (lastErr) return reject(new Error(lastErr.message));
        resolve(tab || null);
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then((tab) => resolve(tab || null), reject);
      }
    } catch (err) {
      reject(err);
    }
  });
}

export async function tabsUpdate(tabId, updateProperties) {
  const { api, promiseOnly } = getRawApi();
  if (!api?.tabs?.update) return null;
  if (promiseOnly) {
    return api.tabs.update(tabId, updateProperties);
  }
  return new Promise((resolve, reject) => {
    try {
      const maybePromise = api.tabs.update(tabId, updateProperties, (tab) => {
        const lastErr = api.runtime?.lastError;
        if (lastErr) return reject(new Error(lastErr.message));
        resolve(tab || null);
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then((tab) => resolve(tab || null), reject);
      }
    } catch (err) {
      reject(err);
    }
  });
}

export async function tabsSendMessage(tabId, message) {
  const { api, promiseOnly } = getRawApi();
  if (!api?.tabs?.sendMessage) {
    throw new Error('WebExtension tabs.sendMessage unavailable');
  }
  if (promiseOnly) {
    return api.tabs.sendMessage(tabId, message);
  }
  return new Promise((resolve, reject) => {
    try {
      const maybePromise = api.tabs.sendMessage(tabId, message, (response) => {
        const lastErr = api.runtime?.lastError;
        if (lastErr) return reject(new Error(lastErr.message));
        resolve(response);
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(resolve, reject);
      }
    } catch (err) {
      reject(err);
    }
  });
}

export async function sendRuntimeMessage(message) {
  const { api, promiseOnly } = getRawApi();
  if (!api?.runtime?.sendMessage) {
    throw new Error('WebExtension runtime messaging unavailable');
  }
  if (promiseOnly) {
    return api.runtime.sendMessage(message);
  }
  return new Promise((resolve, reject) => {
    try {
      const maybePromise = api.runtime.sendMessage(message, (response) => {
        const lastErr = api.runtime.lastError;
        if (lastErr) return reject(new Error(lastErr.message));
        resolve(response);
      });
      if (maybePromise && typeof maybePromise.then === 'function') {
        maybePromise.then(resolve, reject);
      }
    } catch (err) {
      reject(err);
    }
  });
}
