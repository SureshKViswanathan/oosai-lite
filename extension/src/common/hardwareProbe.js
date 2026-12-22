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

  const probe = {
    webgpuAvailable,
    shaderF16,
    maxBufferSize,
    maxStorageBufferBindingSize,
    adapterInfo,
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

  const selection = selectProfileForHardware(probe, policy);

  return {
    ...probe,
    recommendedProfile: selection.profileId,
  };
}
