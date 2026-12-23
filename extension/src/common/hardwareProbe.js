/**
 * Client Hardware & Runtime Capability Probe
 * Pure browser / Dedicated Worker safe (zero extApi.runtime / extApi.storage / browserApi imports).
 */

import {
  CLIENT_CACHE_BYTES_PER_MB,
  selectProfileForHardware,
} from '../../../shared/modelCatalog.js';

export function computeOptimalWasmThreads(nav = globalThis.navigator) {
  const isolated = Boolean(globalThis.crossOriginIsolated);
  const hasSab = typeof SharedArrayBuffer !== 'undefined';
  if (!isolated || !hasSab) return 1;
  const hw = Number(nav?.hardwareConcurrency || 1);
  if (!Number.isFinite(hw) || hw < 1) return 1;
  return Math.min(4, Math.max(1, Math.floor(hw)));
}

export function detectBrowserFamily(nav = globalThis.navigator) {
  const ua = typeof nav?.userAgent === 'string' ? nav.userAgent : '';
  if (/Firefox\/[\d.]+/.test(ua)) return 'Firefox';
  if (/Edg\/[\d.]+/.test(ua)) return 'Edge';
  if (/Chrome\/[\d.]+/.test(ua)) return 'Chrome';
  if (/Version\/[\d.]+.*Safari|Safari\/[\d.]+/.test(ua)) return 'Safari';
  return 'Chrome';
}

function normalizeAdapterInfo(rawInfo) {
  if (!rawInfo || typeof rawInfo !== 'object') return null;
  return {
    vendor: String(rawInfo.vendor || ''),
    architecture: String(rawInfo.architecture || ''),
    device: String(rawInfo.device || ''),
    description: String(rawInfo.description || ''),
  };
}

export function normalizeAdapterKey(adapterLabel) {
  const clean = String(adapterLabel || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
  return clean || 'default';
}

export function buildAdapterLabel(adapterInfo) {
  if (!adapterInfo || typeof adapterInfo !== 'object') return '';
  const vendor = String(adapterInfo.vendor || '').trim();
  const description = String(adapterInfo.description || '').trim();
  const architecture = String(adapterInfo.architecture || '').trim();
  const device = String(adapterInfo.device || '').trim();
  if (description) {
    if (vendor && !description.toLowerCase().includes(vendor.toLowerCase())) {
      return `${vendor} ${description}`.trim();
    }
    return description;
  }
  return [vendor, architecture, device].filter(Boolean).join(' ').trim();
}

const DEDICATED_OR_FAST_GPU_RE =
  /\b(?:nvidia|geforce|rtx|gtx|quadro|tesla|radeon\s+rx|radeon\s+pro|firepro|instinct|apple\s*m\d|apple\s+gpu|arc\s*a\d{3})\b/i;

const INTEGRATED_OR_SOFTWARE_GPU_RE =
  /\b(?:uhd\s*graphics|hd\s*graphics|iris\s*(?:xe|plus|pro)?|intel\b.*\b(?:graphics|gen-?\d+|skylake|kabylake|coffeelake|cometlake|tigerlake|alderlake|raptorlake)|swiftshader|llvmpipe|microsoft\s+basic\s+render|software\s+adapter|radeon\s*\(tm\)\s*graphics|vega\s*(?:[3678]|1[01])\b|adreno|mali|powervr)\b/i;

export function detectLikelyIntegratedGpu(adapterInfo, adapterLabel = '') {
  const label = adapterLabel || buildAdapterLabel(adapterInfo);
  const vendor = String(adapterInfo?.vendor || '').trim().toLowerCase();
  const text = [
    adapterInfo?.vendor,
    adapterInfo?.architecture,
    adapterInfo?.device,
    adapterInfo?.description,
    label,
  ]
    .filter(Boolean)
    .join(' ')
    .trim();
  if (!text) return false;
  if (/\b(?:swiftshader|llvmpipe|microsoft\s+basic\s+render|software\s+adapter)\b/i.test(text)) {
    return true;
  }
  if (DEDICATED_OR_FAST_GPU_RE.test(text)) {
    return false;
  }
  if (vendor === 'apple') {
    return false;
  }
  if (INTEGRATED_OR_SOFTWARE_GPU_RE.test(text)) {
    return true;
  }
  if (vendor === 'intel') {
    return true;
  }
  return false;
}

export function isAdapterMarkedWebGpuTooSlow(adapterLabel = '', policy = {}) {
  if (!policy || typeof policy !== 'object') return false;
  if (policy.webgpuTooSlow === true) return true;
  const map = policy.webgpuTooSlowByAdapter;
  if (!map || typeof map !== 'object' || Array.isArray(map)) return false;

  const raw = String(adapterLabel || '').trim();
  const normKey = normalizeAdapterKey(raw);
  const candidates = [normKey];
  if (raw && raw !== normKey) candidates.push(raw);
  if (normKey !== 'default') {
    candidates.push('*');
  } else {
    candidates.push('unknown', '*');
  }

  for (const key of candidates) {
    if (Object.prototype.hasOwnProperty.call(map, key) && Boolean(map[key])) {
      return true;
    }
  }
  for (const [k, v] of Object.entries(map)) {
    if (!v) continue;
    const nk = normalizeAdapterKey(k);
    if (nk === normKey || nk === '*') return true;
  }
  return false;
}

export async function probeClientHardware(policy = {}, deps = {}) {
  const nav = deps.navigator ?? globalThis.navigator;
  const crossOriginIsolated = Boolean(
    deps.crossOriginIsolated !== undefined ? deps.crossOriginIsolated : globalThis.crossOriginIsolated
  );
  const sharedArrayBuffer =
    deps.sharedArrayBuffer !== undefined
      ? Boolean(deps.sharedArrayBuffer)
      : typeof SharedArrayBuffer !== 'undefined';

  const rawHw = Number(nav?.hardwareConcurrency || 1);
  const hardwareConcurrency = Number.isFinite(rawHw) && rawHw >= 1 ? Math.floor(rawHw) : 1;
  const optimalWasmThreads =
    crossOriginIsolated && sharedArrayBuffer ? Math.min(4, Math.max(1, hardwareConcurrency)) : 1;

  const rawDevMem = nav?.deviceMemory;
  const deviceMemoryGB =
    typeof rawDevMem === 'number' && Number.isFinite(rawDevMem) && rawDevMem > 0 ? rawDevMem : null;

  let webgpuAvailable = false;
  let shaderF16 = false;
  let maxBufferSize = null;
  let maxStorageBufferBindingSize = null;
  let adapterInfo = null;

  try {
    if (nav?.gpu && typeof nav.gpu.requestAdapter === 'function') {
      const adapter = await nav.gpu.requestAdapter();
      if (adapter) {
        webgpuAvailable = true;
        shaderF16 = Boolean(adapter.features && typeof adapter.features.has === 'function' && adapter.features.has('shader-f16'));
        const limits = adapter.limits || {};
        if (typeof limits.maxBufferSize === 'number' && Number.isFinite(limits.maxBufferSize)) {
          maxBufferSize = limits.maxBufferSize;
        }
        if (
          typeof limits.maxStorageBufferBindingSize === 'number' &&
          Number.isFinite(limits.maxStorageBufferBindingSize)
        ) {
          maxStorageBufferBindingSize = limits.maxStorageBufferBindingSize;
        }
        if (adapter.info) {
          adapterInfo = normalizeAdapterInfo(adapter.info);
        } else if (typeof adapter.requestAdapterInfo === 'function') {
          try {
            adapterInfo = normalizeAdapterInfo(await adapter.requestAdapterInfo());
          } catch {
            adapterInfo = null;
          }
        }
      }
    }
  } catch {
    webgpuAvailable = false;
    shaderF16 = false;
    maxBufferSize = null;
    maxStorageBufferBindingSize = null;
    adapterInfo = null;
  }

  let storageQuotaMB = null;
  let storageUsageMB = null;
  let storagePersisted = false;

  try {
    if (nav?.storage) {
      if (typeof nav.storage.estimate === 'function') {
        const est = await nav.storage.estimate();
        if (est && typeof est.quota === 'number' && Number.isFinite(est.quota)) {
          storageQuotaMB = Math.round((est.quota / CLIENT_CACHE_BYTES_PER_MB) * 10) / 10;
        }
        if (est && typeof est.usage === 'number' && Number.isFinite(est.usage)) {
          storageUsageMB = Math.round((est.usage / CLIENT_CACHE_BYTES_PER_MB) * 10) / 10;
        }
      }
      if (typeof nav.storage.persisted === 'function') {
        storagePersisted = Boolean(await nav.storage.persisted());
      }
      if (!storagePersisted && typeof nav.storage.persist === 'function') {
        try {
          storagePersisted = Boolean(await nav.storage.persist());
        } catch {
          storagePersisted = false;
        }
      }
    }
  } catch {
    // Non-fatal in private browsing or restricted contexts
  }

  const browserFamily = detectBrowserFamily(nav);

  const freeStorageMB =
    storageQuotaMB !== null && Number.isFinite(storageQuotaMB)
      ? Math.max(0, Math.round((storageQuotaMB - (Number.isFinite(storageUsageMB) ? storageUsageMB : 0)) * 10) / 10)
      : null;

  const adapterLabel = buildAdapterLabel(adapterInfo);
  const isLikelyIntegratedGpu = webgpuAvailable
    ? detectLikelyIntegratedGpu(adapterInfo, adapterLabel)
    : false;
  const webgpuTooSlow = Boolean(
    deps.webgpuTooSlow === true || isAdapterMarkedWebGpuTooSlow(adapterLabel, policy)
  );

  const probe = {
    webgpuAvailable,
    shaderF16,
    maxBufferSize,
    maxStorageBufferBindingSize,
    adapterInfo,
    adapterLabel,
    isLikelyIntegratedGpu,
    webgpuTooSlow,
    crossOriginIsolated,
    sharedArrayBuffer,
    hardwareConcurrency,
    optimalWasmThreads,
    deviceMemoryGB,
    storageQuotaMB,
    storageUsageMB,
    freeStorageMB,
    storagePersisted,
    browserFamily,
  };

  // Honor persisted webgpuTooSlow flag in selectProfileForHardware compatibility
  const selectionProbe = webgpuTooSlow ? { ...probe, webgpuAvailable: false } : probe;
  const selection = selectProfileForHardware(selectionProbe, policy);

  return {
    ...probe,
    recommendedProfile: selection.profileId,
  };
}
