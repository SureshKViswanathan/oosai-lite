import { extApi, sendRuntimeMessage } from '../common/browserApi.js';
import { formatTermCorrectionsText, parseTermCorrectionsText } from '../../../shared/termCorrections.js';
import { validateCandidatePair } from '../../../shared/phiScrubber.js';
import { domainToMatchPatterns, normalizeAllowedDomainsList } from '../../../shared/networkGuard.js';
import {
  CLIENT_CACHE_BYTES_PER_MB,
  MODEL_PROFILES,
  getFilesForVariant,
} from '../../../shared/modelCatalog.js';

const $ = (id) => document.getElementById(id);

let lastHardwareInfo = null;
let lastOptionsState = null;

function setMsg(id, text, isErr = false) {
  const el = $(id);
  el.textContent = text || '';
  el.className = isErr ? 'msg err' : 'msg';
}

function formatHardwareTier(hw = {}) {
  if (hw?.webgpuAvailable && hw?.shaderF16) {
    return { label: 'WebGPU FP16', cls: 'pill pill-hw' };
  }
  if (hw?.webgpuAvailable) {
    return { label: 'WebGPU FP32', cls: 'pill pill-hw' };
  }
  if (Number(hw?.optimalWasmThreads || 1) >= 4) {
    return { label: 'CPU 4-Thread WASM', cls: 'pill pill-hw cpu' };
  }
  return { label: 'CPU 1-Thread Lite', cls: 'pill pill-hw lite' };
}

function clampBudgetInput(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return 1000;
  return Math.min(1024, Math.max(256, Math.floor(n)));
}

function renderHardwareInfo(hw) {
  const badge = $('hardwareBadge');
  const details = $('hardwareDetails');
  if (!hw || typeof hw !== 'object') {
    badge.textContent = 'Hardware Probe Pending';
    badge.className = 'pill pill-hw cpu';
    return;
  }
  lastHardwareInfo = hw;
  const tier = formatHardwareTier(hw);
  badge.textContent = tier.label;
  badge.className = tier.cls;

  const parts = [];
  parts.push(`Recommended: ${hw.recommendedProfile || 'standard-cpu'}`);
  parts.push(`WASM Threads: ${hw.optimalWasmThreads || 1}`);
  if (hw.deviceMemoryGB) parts.push(`RAM: ~${hw.deviceMemoryGB} GB`);
  if (hw.webgpuAvailable) parts.push(`WebGPU: Yes (${hw.shaderF16 ? 'shader-f16' : 'fp32'})`);
  parts.push(`SAB/COI: ${hw.crossOriginIsolated && hw.sharedArrayBuffer ? 'Enabled' : '1-Thread'}`);
  details.textContent = parts.join(' • ');
  updateProjectedBudgetUi();
}

function computeProjectedSelection({
  modelProfile,
  whisperModel,
  nerModel,
  enableMedicalExtraction,
  enableSemanticLinking,
  budgetMB,
} = {}) {
  const requestedProfile = String(modelProfile || 'auto');
  const effectiveProfileId =
    requestedProfile === 'auto'
      ? lastHardwareInfo?.recommendedProfile || lastOptionsState?.effectiveProfileId || 'standard-cpu'
      : requestedProfile;
  const profile = MODEL_PROFILES[effectiveProfileId] || MODEL_PROFILES['standard-cpu'];

  const lockedKeys = Array.isArray(lastOptionsState?.managedLockedKeys)
    ? lastOptionsState.managedLockedKeys
    : [];
  const hasLockedStt = lockedKeys.includes('sttModel') && Boolean(lastOptionsState?.sttModel);
  const explicitLegacy =
    !hasLockedStt && requestedProfile === 'auto' ? String(whisperModel || '').trim() : '';
  const sttModelId = hasLockedStt
    ? lastOptionsState.effectiveSttModel || lastOptionsState.sttModel
    : explicitLegacy || profile.sttModel;
  const sttVariant = hasLockedStt
    ? lastOptionsState.effectiveSttVariant || null
    : explicitLegacy
      ? 'cpu-q8'
      : profile.sttVariant;

  const sttBytes = getFilesForVariant(sttModelId, sttVariant)?.approxBytes || 0;
  const vadBytes = getFilesForVariant('silero-vad')?.approxBytes || 0;
  const defaultBioNerId = 'onnx-community/biomedical-ner-all-ONNX';
  const activeNerId =
    nerModel && nerModel !== 'auto' ? nerModel : profile.defaultNerModel || defaultBioNerId;
  const nerBytes = enableMedicalExtraction ? getFilesForVariant(activeNerId)?.approxBytes || 0 : 0;
  const embedBytes =
    enableMedicalExtraction && enableSemanticLinking
      ? (getFilesForVariant('sapbert')?.approxBytes || 0) +
        (getFilesForVariant('catalog-vectors')?.approxBytes || 0)
      : 0;

  const totalBytes = sttBytes + vadBytes + nerBytes + embedBytes;
  const projectedMB = Math.round((totalBytes / CLIENT_CACHE_BYTES_PER_MB) * 10) / 10;
  const safeBudgetMB = clampBudgetInput(budgetMB);
  return {
    effectiveProfileId,
    sttModelId,
    activeNerId,
    totalBytes,
    projectedMB,
    budgetMB: safeBudgetMB,
    exceedsBudget: projectedMB > safeBudgetMB,
  };
}

function updateProjectedBudgetUi() {
  const hintEl = $('projectedBudgetHint');
  if (!hintEl) return;
  const proj = computeProjectedSelection({
    modelProfile: $('modelProfile')?.value,
    whisperModel: $('whisperModel')?.value,
    nerModel: $('nerModel')?.value,
    enableMedicalExtraction: $('enableMedicalExtraction')?.checked,
    enableSemanticLinking: $('enableSemanticLinking')?.checked,
    budgetMB: $('maxClientModelBudgetMB')?.value,
  });
  if (proj.exceedsBudget) {
    hintEl.textContent = `Warning: Selected models (~${proj.projectedMB.toFixed(0)} MB) exceed your ${proj.budgetMB} MB cache budget. Save will automatically clamp SapBERT / Medical-NER to stay within ${proj.budgetMB} MB.`;
    hintEl.style.color = '#b91c1c';
  } else {
    hintEl.textContent = `Projected combined local cache footprint: ~${proj.projectedMB.toFixed(0)} MB / ${proj.budgetMB} MB.`;
    hintEl.style.color = '';
  }
}

function clampSelectionToBudget(prefs) {
  const adjusted = { ...prefs };
  const notes = [];
  let proj = computeProjectedSelection({
    modelProfile: adjusted.modelProfile,
    whisperModel: adjusted.whisperModel,
    nerModel: adjusted.nerModel,
    enableMedicalExtraction: adjusted.enableMedicalExtraction,
    enableSemanticLinking: adjusted.enableSemanticLinking,
    budgetMB: adjusted.maxClientModelBudgetMB,
  });
  if (proj.exceedsBudget && adjusted.enableSemanticLinking) {
    adjusted.enableSemanticLinking = false;
    if ($('enableSemanticLinking')) $('enableSemanticLinking').checked = false;
    notes.push('disabled SapBERT semantic linking');
    proj = computeProjectedSelection({
      modelProfile: adjusted.modelProfile,
      whisperModel: adjusted.whisperModel,
      nerModel: adjusted.nerModel,
      enableMedicalExtraction: adjusted.enableMedicalExtraction,
      enableSemanticLinking: adjusted.enableSemanticLinking,
      budgetMB: adjusted.maxClientModelBudgetMB,
    });
  }
  if (proj.exceedsBudget && adjusted.nerModel === 'onnx-community/Medical-NER-ONNX') {
    adjusted.nerModel = 'auto';
    if ($('nerModel')) $('nerModel').value = 'auto';
    notes.push('switched NER to Biomedical NER All (65 MB)');
    proj = computeProjectedSelection({
      modelProfile: adjusted.modelProfile,
      whisperModel: adjusted.whisperModel,
      nerModel: adjusted.nerModel,
      enableMedicalExtraction: adjusted.enableMedicalExtraction,
      enableSemanticLinking: adjusted.enableSemanticLinking,
      budgetMB: adjusted.maxClientModelBudgetMB,
    });
  }
  updateProjectedBudgetUi();
  return { prefs: adjusted, notes, proj };
}

function renderCacheStatus(cache) {
  const usedMB = Number(cache?.usedMB || 0);
  const budgetMB = clampBudgetInput(cache?.budgetMB ?? $('maxClientModelBudgetMB')?.value ?? 1000);
  const ceilingMB = Number(cache?.ceilingMB || 1024);
  const pct = Math.min(100, Math.round((usedMB / Math.max(1, budgetMB)) * 100));

  $('cacheBackendBadge').textContent =
    cache?.backend === 'cache-storage' ? 'CacheStorage' : 'OPFS';
  $('cacheBudgetText').textContent = `${usedMB.toFixed(1)} MB / ${budgetMB} MB (Ceiling ${ceilingMB} MB)`;
  const bar = $('cacheBudgetBar');
  bar.style.width = `${pct}%`;
  bar.className = pct >= 90 ? 'progress-fill warn' : 'progress-fill';

  const listEl = $('cachedModelsList');
  listEl.innerHTML = '';
  const models = Array.isArray(cache?.models) ? cache.models : [];
  if (models.length === 0) {
    const empty = document.createElement('span');
    empty.className = 'hint';
    empty.textContent = 'No models cached locally yet. Models download on demand or via Preload.';
    listEl.appendChild(empty);
    return;
  }
  for (const m of models) {
    const chip = document.createElement('span');
    chip.className = 'cached-model-chip';
    const mb = (Number(m.bytes || 0) / (1024 * 1024)).toFixed(1);
    const shortName = String(m.modelId || '').split('/').pop() || m.modelId;
    chip.textContent = `${shortName}: ${mb} MB${m.complete ? '' : ' (partial)'}`;
    listEl.appendChild(chip);
  }
}

async function refreshHardwareAndCache() {
  const [hwRes, cacheRes] = await Promise.all([
    sendRuntimeMessage({ type: 'PROBE_HARDWARE' }).catch(() => null),
    sendRuntimeMessage({ type: 'GET_MODEL_CACHE_STATUS' }).catch(() => null),
  ]);
  if (hwRes?.ok) {
    renderHardwareInfo(hwRes.hardware || hwRes);
  }
  if (cacheRes?.ok) {
    renderCacheStatus(cacheRes);
  }
}

let dlSpeedTracker = { key: '', bytes: 0, at: 0, mbps: 0 };

function normalizeDownloadProgress(msg = {}) {
  const status = String(msg.status || '').toLowerCase();
  const rawPhase = String(msg.phase || '').toLowerCase();
  let phase = rawPhase;
  if (!phase) {
    if (status === 'ready') phase = 'ready';
    else phase = 'downloading';
  } else if (status === 'ready') {
    phase = 'ready';
  }

  const modelId = msg.modelId || msg.name || msg.model || 'model';
  const file = msg.file || '';
  const loaded = Math.max(0, Number(msg.loadedBytes ?? msg.loaded ?? 0) || 0);
  const total = Math.max(0, Number(msg.totalBytes ?? msg.total ?? 0) || 0);

  let pct =
    msg.pct !== undefined
      ? Number(msg.pct)
      : msg.progress !== undefined
        ? Number(msg.progress)
        : total > 0
          ? (loaded / total) * 100
          : 0;

  if (phase === 'ready') {
    pct = 100;
  }
  if (!Number.isFinite(pct)) pct = 0;
  pct = Math.max(0, Math.min(100, Math.round(pct)));

  return { modelId, file, loaded, total, pct, phase };
}

function handleDownloadProgress(msg) {
  const wrap = $('downloadProgressWrap');
  const label = $('downloadProgressLabel');
  const meta = $('downloadProgressMeta');
  const bar = $('downloadProgressBar');
  if (!wrap) return;

  const { modelId, file, loaded, total, pct, phase } = normalizeDownloadProgress(msg);
  const modelName = String(modelId || '').split('/').pop() || 'model';
  const fileName = String(file || '').split('/').pop();

  if (phase === 'ready' && pct >= 100) {
    wrap.classList.add('hidden');
    dlSpeedTracker = { key: '', bytes: 0, at: 0, mbps: 0 };
    refreshHardwareAndCache().catch(() => {});
    return;
  }

  wrap.classList.remove('hidden');
  const now = Date.now();
  const trackKey = `${modelName}:${fileName}`;
  if (dlSpeedTracker.key === trackKey && loaded >= dlSpeedTracker.bytes && now > dlSpeedTracker.at) {
    const dt = (now - dlSpeedTracker.at) / 1000;
    if (dt >= 0.1) {
      dlSpeedTracker.mbps = (loaded - dlSpeedTracker.bytes) / (1024 * 1024) / dt;
      dlSpeedTracker.bytes = loaded;
      dlSpeedTracker.at = now;
    }
  } else if (dlSpeedTracker.key !== trackKey) {
    dlSpeedTracker = { key: trackKey, bytes: loaded, at: now, mbps: 0 };
  }

  const loadedMB = (loaded / (1024 * 1024)).toFixed(1);
  const totalMB = (total / (1024 * 1024)).toFixed(1);
  const speedTxt =
    phase === 'downloading' && dlSpeedTracker.mbps > 0
      ? ` • ${dlSpeedTracker.mbps.toFixed(1)} MB/s`
      : '';
  label.textContent = `${phase === 'verifying' ? 'Verifying' : 'Downloading'} ${modelName}${fileName ? ` (${fileName})` : ''}`;
  meta.textContent =
    total > 0
      ? `${pct}% (${loadedMB} / ${totalMB} MB)${speedTxt}`
      : `${pct}%${loaded > 0 ? ` (${loadedMB} MB)` : ''}${speedTxt}`;
  bar.style.width = `${pct}%`;
}

async function renderShortcuts() {
  const host = $('shortcutsList');
  host.innerHTML = '';
  try {
    const cmds = (await extApi?.commands?.getAll?.()) || [];
    if (!cmds.length) {
      host.innerHTML =
        '<div class="shortcut-row"><span>Voice Typing</span><kbd>Alt+Shift+V</kbd></div>' +
        '<div class="shortcut-row"><span>Dictation Panel</span><kbd>Alt+Shift+D</kbd></div>';
      return;
    }
    for (const c of cmds) {
      if (c.name === '_execute_action') continue;
      const row = document.createElement('div');
      row.className = 'shortcut-row';
      const label = document.createElement('span');
      label.textContent = c.description || c.name;
      const key = document.createElement('kbd');
      key.textContent = c.shortcut || 'Not assigned';
      row.appendChild(label);
      row.appendChild(key);
      host.appendChild(row);
    }
  } catch {
    host.innerHTML =
      '<div class="shortcut-row"><span>Voice Typing</span><kbd>Alt+Shift+V</kbd></div>' +
      '<div class="shortcut-row"><span>Dictation Panel</span><kbd>Alt+Shift+D</kbd></div>';
  }
}

async function loadState() {
  const res = await sendRuntimeMessage({ type: 'GET_OPTIONS_STATE' });
  if (!res?.ok) {
    setMsg('prefsMsg', res?.error || 'Failed to load settings', true);
    return;
  }

  lastOptionsState = res;
  $('defaultMode').value = res.defaultMode || 'voice-typing';
  // Keep #whisperModel on "" (Auto) unless an explicit legacy override is active,
  // so saving/preloading never hijacks modelProfile: 'auto' to Xenova/whisper-base.en!
  $('whisperModel').value = res.whisperModelExplicit ? res.whisperModel || '' : '';
  $('modelProfile').value = res.modelProfile || 'auto';
  $('nerModel').value = res.nerModel || 'auto';
  $('micProfile').value = res.micProfile || 'standard';
  $('maxClientModelBudgetMB').value = String(clampBudgetInput(res.maxClientModelBudgetMB ?? 1000));
  $('enableMedicalExtraction').checked = res.enableMedicalExtraction !== false;
  $('enableSemanticLinking').checked = Boolean(res.enableSemanticLinking);
  $('autoPreloadModels').checked = Boolean(res.autoPreloadModels);

  const locked = new Set(Array.isArray(res.managedLockedKeys) ? res.managedLockedKeys : []);
  const prefFieldMap = {
    defaultMode: 'defaultMode',
    whisperModel: 'whisperModel',
    modelProfile: 'modelProfile',
    nerModel: 'nerModel',
    micProfile: 'micProfile',
    maxClientModelBudgetMB: 'maxClientModelBudgetMB',
    enableMedicalExtraction: 'enableMedicalExtraction',
    enableSemanticLinking: 'enableSemanticLinking',
    autoPreloadModels: 'autoPreloadModels',
  };
  let anyPrefLocked = false;
  for (const [key, elId] of Object.entries(prefFieldMap)) {
    const isLocked = locked.has(key);
    if (isLocked) anyPrefLocked = true;
    if ($(elId)) $(elId).disabled = isLocked;
  }
  const sttModelLocked = locked.has('sttModel');
  const sttBadge = $('sttModelPolicyBadge');
  if (sttModelLocked) {
    anyPrefLocked = true;
    if ($('modelProfile')) $('modelProfile').disabled = true;
    if ($('whisperModel')) $('whisperModel').disabled = true;
    if (sttBadge) {
      sttBadge.textContent = `Enterprise Policy Lock: STT model pinned to ${res.sttModel || res.effectiveSttModel || 'configured model'}.`;
      sttBadge.classList.remove('hidden');
    }
  } else if (sttBadge) {
    sttBadge.textContent = '';
    sttBadge.classList.add('hidden');
  }
  $('prefsManagedNote').classList.toggle('hidden', !anyPrefLocked);
  if (res.hardware) {
    renderHardwareInfo(res.hardware);
  }
  updateProjectedBudgetUi();

  $('userTerms').value = formatTermCorrectionsText(res.userTermCorrections || []);
  $('termsCount').textContent = `${(res.effectiveTermCorrections || []).length} active rules`;
  $('effectiveTermsPreview').textContent =
    formatTermCorrectionsText(res.effectiveTermCorrections || []) || '(No rules active)';

  const ts = res.terminologyBundleSummary;
  $('termServerStatus').textContent = ts
    ? `Hospital Terminology Mode: ${ts.mode} • Release v${ts.version} • ${(ts.packs || []).length} specialty pack(s) synced`
    : 'Hospital terminology packs will sync automatically when server is reachable.';
  if (ts?.packs?.length) {
    const sel = $('optTeachPack');
    const prev = sel.value;
    sel.innerHTML = '';
    for (const p of ts.packs) {
      const opt = document.createElement('option');
      opt.value = p.packKey;
      opt.textContent = p.displayName || p.packKey;
      sel.appendChild(opt);
    }
    if (prev && ts.packs.some((p) => p.packKey === prev)) sel.value = prev;
  }

  $('policyBadge').textContent = res.isManaged
    ? `Managed by IT (${res.policySource})`
    : res.configured
      ? 'Workstation Configured'
      : 'IT Setup Needed';

  $('itServerUrl').value = res.serverUrl || '';
  $('itWorkstationName').value = res.workstationName || res.device?.workstationName || '';
  $('itAllowedDomains').value = (res.allowedDomains || []).join('\n');

  const managed = Boolean(res.isManaged);
  $('itManagedNote').classList.toggle('hidden', !managed);
  $('itServerUrl').disabled = managed;
  $('itEnrollKey').disabled = managed;
  $('itWorkstationName').disabled = managed;
  $('itAllowedDomains').disabled = managed;
  $('btnSaveIt').disabled = managed;

  $('itStatusLine').textContent = res.enrolled
    ? `Connected workstation: ${res.device?.workstationName || 'Unknown'} (${res.device?.browserFamily || 'Browser'})`
    : res.configured
      ? 'Configured — workstation will enroll automatically when server is reachable.'
      : 'Not connected to hospital server yet.';
}

for (const ctrlId of [
  'modelProfile',
  'whisperModel',
  'nerModel',
  'enableMedicalExtraction',
  'enableSemanticLinking',
  'maxClientModelBudgetMB',
]) {
  const el = $(ctrlId);
  if (el) {
    el.addEventListener('change', updateProjectedBudgetUi);
    el.addEventListener('input', updateProjectedBudgetUi);
  }
}

$('btnSavePrefs').onclick = async () => {
  setMsg('prefsMsg', 'Saving preferences...');
  const budgetVal = clampBudgetInput($('maxClientModelBudgetMB').value);
  $('maxClientModelBudgetMB').value = String(budgetVal);
  const rawPrefs = {
    defaultMode: $('defaultMode').value,
    whisperModel: $('whisperModel').value,
    modelProfile: $('modelProfile').value,
    nerModel: $('nerModel').value,
    micProfile: $('micProfile').value,
    maxClientModelBudgetMB: budgetVal,
    enableMedicalExtraction: $('enableMedicalExtraction').checked,
    enableSemanticLinking: $('enableSemanticLinking').checked,
    autoPreloadModels: $('autoPreloadModels').checked,
  };
  const { prefs: clampedPrefs, notes, proj } = clampSelectionToBudget(rawPrefs);
  const res = await sendRuntimeMessage({
    type: 'SAVE_USER_PREFS',
    prefs: clampedPrefs,
  });
  const clampNote =
    notes.length > 0
      ? ` (Budget guard ${budgetVal} MB: ${notes.join(' & ')}.)`
      : proj.exceedsBudget
        ? ` (Note: selected profile ~${proj.projectedMB.toFixed(0)} MB exceeds ${budgetVal} MB budget.)`
        : '';
  setMsg(
    'prefsMsg',
    res?.ok ? `Preferences saved.${clampNote}` : res?.error || 'Save failed',
    !res?.ok
  );
  await loadState();
  await refreshHardwareAndCache();
};

$('btnWarmupModel').onclick = async () => {
  const btn = $('btnWarmupModel');
  btn.disabled = true;
  setMsg('prefsMsg', 'Downloading/loading selected local AI model into OPFS...');
  try {
    const budgetVal = clampBudgetInput($('maxClientModelBudgetMB').value);
    const { prefs: clampedPrefs } = clampSelectionToBudget({
      whisperModel: $('whisperModel').value,
      modelProfile: $('modelProfile').value,
      nerModel: $('nerModel').value,
      micProfile: $('micProfile').value,
      maxClientModelBudgetMB: budgetVal,
      enableMedicalExtraction: $('enableMedicalExtraction').checked,
      enableSemanticLinking: $('enableSemanticLinking').checked,
      autoPreloadModels: $('autoPreloadModels').checked,
    });
    await sendRuntimeMessage({
      type: 'SAVE_USER_PREFS',
      prefs: clampedPrefs,
    });
    const res = await sendRuntimeMessage({ type: 'WARMUP_STT' });
    $('downloadProgressWrap')?.classList.add('hidden');
    setMsg(
      'prefsMsg',
      res?.ok
        ? `Ready locally: ${res.modelId || lastOptionsState?.effectiveSttModel || 'local STT model'} (${res.runtimeBackend || 'wasm'}, ${res.sttThreads || 1} thread(s)).`
        : res?.error || 'Model load failed',
      !res?.ok
    );
  } finally {
    btn.disabled = false;
    await refreshHardwareAndCache();
  }
};

$('btnCancelDownload').onclick = async () => {
  setMsg('cacheMsg', 'Cancelling active download...');
  const res = await sendRuntimeMessage({ type: 'CANCEL_MODEL_DOWNLOAD' }).catch((err) => ({
    ok: false,
    error: err?.message,
  }));
  $('downloadProgressWrap')?.classList.add('hidden');
  setMsg(
    'cacheMsg',
    res?.ok
      ? res.cancelled
        ? 'Model download cancelled.'
        : 'No active download in progress.'
      : res?.error || 'Cancel failed',
    !res?.ok
  );
  await refreshHardwareAndCache();
};

$('btnClearInactiveModels').onclick = async () => {
  const btn = $('btnClearInactiveModels');
  btn.disabled = true;
  setMsg('cacheMsg', 'Clearing inactive cached models...');
  try {
    const res = await sendRuntimeMessage({ type: 'CLEAR_INACTIVE_MODELS' });
    const freedMB = (Number(res?.freedBytes || 0) / (1024 * 1024)).toFixed(1);
    setMsg(
      'cacheMsg',
      res?.ok
        ? `Cleared ${res.removedModels?.length || 0} inactive model(s) (freed ${freedMB} MB).`
        : res?.error || 'Clear failed',
      !res?.ok
    );
  } finally {
    btn.disabled = false;
    await refreshHardwareAndCache();
  }
};

$('btnRefreshCache').onclick = async () => {
  setMsg('cacheMsg', 'Refreshing hardware & cache status...');
  await refreshHardwareAndCache();
  setMsg('cacheMsg', 'Cache status updated.');
};

if (extApi?.runtime?.onMessage) {
  extApi.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'MODEL_DOWNLOAD_PROGRESS') {
      handleDownloadProgress(msg);
    }
  });
}

$('btnMicSetup').onclick = () => {
  const url = extApi?.runtime?.getURL?.('onboarding/mic-setup.html');
  if (url && extApi?.tabs?.create) {
    extApi.tabs.create({ url });
  }
};

$('btnSaveTerms').onclick = async () => {
  const parsed = parseTermCorrectionsText($('userTerms').value, { allowDisable: true });
  setMsg('termsMsg', 'Saving term corrections...');
  const res = await sendRuntimeMessage({
    type: 'SAVE_USER_PREFS',
    prefs: { userTermCorrections: parsed },
  });
  setMsg(
    'termsMsg',
    res?.ok ? `Saved ${parsed.length} custom rule(s).` : res?.error || 'Save failed',
    !res?.ok
  );
  await loadState();
};

$('btnSyncTerms').onclick = async () => {
  setMsg('termsMsg', 'Syncing hospital term list & specialty packs...');
  const res = await sendRuntimeMessage({ type: 'SYNC_CENTRAL_TERMS' });
  const ver = res?.terminology?.bundle?.version;
  setMsg(
    'termsMsg',
    res?.ok
      ? `Synced ${res.terms?.length || 0} custom rule(s)${ver ? ` + terminology release v${ver}` : ''}.`
      : res?.error || 'Server unreachable (local list still active)',
    !res?.ok
  );
  await loadState();
};

$('btnOptTeachSubmit').onclick = async () => {
  const from = $('optTeachFrom').value.trim();
  const to = $('optTeachTo').value.trim();
  const specialtyPack = $('optTeachPack').value || 'general-medicine';
  const check = validateCandidatePair(from, to, { origin: 'teach' });
  if (!check.ok) {
    setMsg('optTeachMsg', `Blocked by PHI Firewall: ${check.reason}`, true);
    return;
  }
  setMsg('optTeachMsg', 'Submitting to Hospital IT review queue...');
  const res = await sendRuntimeMessage({
    type: 'SUBMIT_TERMINOLOGY_CANDIDATE',
    from: check.from,
    to: check.to,
    specialtyPack,
    origin: 'teach',
  });
  if (res?.ok) {
    $('optTeachFrom').value = '';
    $('optTeachTo').value = '';
    setMsg(
      'optTeachMsg',
      res.suppressed
        ? 'This pair was previously rejected by Hospital IT.'
        : 'Submitted to Hospital IT Terminology Review Queue!',
      false
    );
  } else {
    setMsg('optTeachMsg', res?.error || 'Submission failed', true);
  }
};

$('btnSaveIt').onclick = async () => {
  setMsg('itMsg', 'Saving IT configuration & enrolling workstation...');
  const domains = normalizeAllowedDomainsList($('itAllowedDomains').value);
  const res = await sendRuntimeMessage({
    type: 'SAVE_IT_SETUP',
    payload: {
      serverUrl: $('itServerUrl').value.trim(),
      enrollmentKey: $('itEnrollKey').value.trim() || undefined,
      workstationName: $('itWorkstationName').value.trim(),
      allowedDomains: domains,
    },
  });
  if (res?.ok) {
    $('itEnrollKey').value = '';
    setMsg(
      'itMsg',
      res.enrolled
        ? `Connected as ${res.device?.workstationName || 'workstation'}.`
        : `Saved settings (offline: ${res.enrollError || 'will enroll when server is reachable'}).`,
      false
    );
  } else {
    setMsg('itMsg', res?.error || 'Failed to save IT configuration', true);
  }
  await loadState();
};

$('btnGrantDomains').onclick = async () => {
  const domains = normalizeAllowedDomainsList($('itAllowedDomains').value);
  const origins = domains.flatMap((d) => domainToMatchPatterns(d));
  if (origins.length === 0) {
    setMsg('itMsg', 'No extra domains listed above.', false);
    return;
  }
  try {
    if (!extApi?.permissions?.request) {
      setMsg('itMsg', 'Optional host permissions API is not supported in this browser.', true);
      return;
    }
    const granted = await extApi.permissions.request({ origins });
    if (granted) {
      await sendRuntimeMessage({ type: 'SYNC_DYNAMIC_SCRIPTS' });
      setMsg('itMsg', `Enabled automatic mic button on ${domains.join(', ')}.`, false);
    } else {
      setMsg('itMsg', 'Permission was not granted; hotkey/toolbar activation still works on demand.', true);
    }
  } catch (err) {
    setMsg('itMsg', err?.message || 'Permission request failed', true);
  }
};

renderShortcuts();
loadState().then(() => refreshHardwareAndCache()).catch(() => {});
