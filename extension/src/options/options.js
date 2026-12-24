import { extApi, sendRuntimeMessage } from '../common/browserApi.js';
import { formatTermCorrectionsText, parseTermCorrectionsText } from '../../../shared/termCorrections.js';
import { validateCandidatePair } from '../../../shared/phiScrubber.js';
import { domainToMatchPatterns, normalizeAllowedDomainsList } from '../../../shared/networkGuard.js';
import {
  CLIENT_CACHE_BYTES_PER_MB,
  DEFAULT_STREAMING_MODEL_ID,
  MODEL_PROFILES,
  getFilesForVariant,
} from '../../../shared/modelCatalog.js';

const $ = (id) => document.getElementById(id);

let lastHardwareInfo = null;
let lastOptionsState = null;
let currentUpdateStatus = null;
let currentPersonalRules = [];
let currentDoctorProfile = { isGuest: true, profileId: '', displayName: 'Guest', allowSelfService: true };
let optProfileListCache = [];
let pendingOptPinProfile = null;

function setMsg(id, text, isErr = false) {
  const el = $(id);
  if (!el) return;
  el.textContent = text || '';
  el.className = isErr ? 'msg err' : 'msg';
}

function formatSttModelShortName(modelId) {
  const s = String(modelId || '');
  if (!s) return 'None';
  if (s.includes('zipformer')) return 'Sherpa Zipformer Live';
  if (s.includes('whisper-large-v3-turbo')) return 'Whisper Large v3 Turbo';
  if (s.includes('whisper-small')) return 'Whisper Small';
  if (s.includes('moonshine-base')) return 'Moonshine Base';
  if (s.includes('whisper-tiny')) return 'Whisper Tiny';
  if (s.includes('whisper-base')) return 'Whisper Base';
  return s.split('/').pop() || s;
}

function getHardwareAdapterLabel(hw = {}) {
  if (typeof hw?.adapterLabel === 'string' && hw.adapterLabel.trim()) return hw.adapterLabel.trim();
  const info = hw?.adapterInfo;
  if (!info || typeof info !== 'object') return '';
  return [info.vendor, info.architecture, info.device, info.description]
    .map((x) => String(x || '').trim())
    .filter(Boolean)
    .join(' ')
    .trim();
}

function isWeakOrIntegratedGpu(hw = {}) {
  if (hw?.isLikelyIntegratedGpu === true) return true;
  const label = getHardwareAdapterLabel(hw).toLowerCase();
  if (!label) return false;
  return /intel.*(?:uhd|hd graphics|iris|integrated)|microsoft basic|swiftshader|llvmpipe|radeon\(tm\) graphics|vega [3-8]\b/i.test(
    label
  );
}

function renderLoadedModelBadge(loadedInfo = null) {
  const badge = $('loadedModelBadge');
  if (!badge) return;
  const hasStream = Boolean(loadedInfo?.streamReady);
  const hasStt = Boolean(loadedInfo?.sttReady && loadedInfo?.modelId);
  if (!hasStt && !hasStream) {
    badge.textContent = 'Currently Loaded in Memory: Not loaded yet';
    badge.className = 'pill pill-loaded idle';
    return;
  }
  if (hasStream && (!hasStt || String(loadedInfo.modelId).includes('zipformer'))) {
    badge.textContent = 'Currently Loaded in Memory: Sherpa Zipformer Live (CPU WASM)';
    badge.className = 'pill pill-loaded';
    return;
  }
  const name = formatSttModelShortName(loadedInfo.modelId);
  const backend = loadedInfo.runtimeBackend === 'webgpu' ? 'WebGPU' : 'CPU WASM';
  const threads = Number(loadedInfo.sttThreads || 1);
  const threadMeta = loadedInfo.runtimeBackend === 'webgpu' ? '' : `, ${threads} thread${threads === 1 ? '' : 's'}`;
  const streamPrefix = hasStream ? 'Live Stream + ' : '';
  badge.textContent = `Currently Loaded in Memory: ${streamPrefix}${name} (${backend}${threadMeta})`;
  badge.className = 'pill pill-loaded';
}

function updateGpuSpeedWarningUi() {
  const warnEl = $('gpuSpeedWarning');
  if (!warnEl) return;
  const selectedProfile = $('modelProfile')?.value || 'auto';
  const hw = lastHardwareInfo || lastOptionsState?.hardware || {};
  const degradedReason =
    lastOptionsState?.degradedReason || lastOptionsState?.loadedSttInfo?.degradedReason || null;
  const webgpuTooSlow = Boolean(
    degradedReason === 'webgpu-too-slow' || hw?.webgpuTooSlow || lastOptionsState?.webgpuTooSlow
  );
  const isProWebGpu = selectedProfile === 'pro-webgpu-fp16' || selectedProfile === 'pro-webgpu-fp32';
  const adapterLabel = getHardwareAdapterLabel(hw);

  let warning = '';
  if (webgpuTooSlow) {
    warning =
      'Hardware Speed Guard: WebGPU previously failed the 1-clip speed check (>2.5s) on this PC' +
      (adapterLabel ? ` (${adapterLabel})` : '') +
      ' and automatically stepped down to Standard CPU (Whisper Small) for faster live dictation.';
  } else if (isProWebGpu && hw && Object.keys(hw).length > 0) {
    if (hw.webgpuAvailable === false) {
      warning =
        'Hardware Warning: WebGPU is unavailable on this browser/PC. Selecting Pro WebGPU will automatically step down to Standard CPU (Whisper Small).';
    } else if (isWeakOrIntegratedGpu(hw)) {
      warning =
        `Hardware Speed Warning: Integrated or weak GPU detected${adapterLabel ? ` (${adapterLabel})` : ''}. ` +
        'Pro WebGPU (Whisper Large v3 Turbo) is often slower on integrated GPUs than Standard CPU (Whisper Small).';
    } else if (selectedProfile === 'pro-webgpu-fp16' && hw.shaderF16 === false) {
      warning =
        'Hardware Warning: This GPU does not support WebGPU shader-f16. Consider Pro WebGPU FP32 or Standard CPU (Whisper Small).';
    }
  }

  warnEl.textContent = warning;
  warnEl.classList.toggle('hidden', !warning);
}

function renderUpdateBanner(updateStatus) {
  currentUpdateStatus = updateStatus || null;
  const banner = $('updateBanner');
  if (!banner) return;
  if (!updateStatus?.available || !updateStatus?.serverVersion) {
    banner.classList.add('hidden');
    return;
  }
  $('updateBannerTitle').textContent = `Update Available (v${updateStatus.serverVersion})`;
  const notes = updateStatus.releaseNotes ? ` — ${updateStatus.releaseNotes}` : '';
  $('updateBannerSub').textContent =
    `Installed v${updateStatus.localVersion || 'current'} • Intranet update ready on hospital server (zero internet needed)${notes}`;
  banner.classList.remove('hidden');
}

function renderPersonalDictionaryUi(profile, rules) {
  currentDoctorProfile =
    profile && !profile.isGuest && profile.profileId
      ? { ...profile, isGuest: false }
      : { isGuest: true, profileId: '', displayName: 'Guest', allowSelfService: profile?.allowSelfService !== false };
  currentPersonalRules = Array.isArray(rules) ? [...rules] : [];

  const isGuest = currentDoctorProfile.isGuest || !currentDoctorProfile.profileId;
  const badge = $('optProfileBadge');
  if (badge) {
    badge.textContent = isGuest
      ? 'Guest Mode (Local Only)'
      : `${currentDoctorProfile.displayName} (${currentDoctorProfile.profileId}) • v${currentDoctorProfile.termsVersion || 1}`;
    badge.className = isGuest ? 'pill pill-muted' : 'pill pill-loaded';
  }

  $('personalDictGuestNote')?.classList.toggle('hidden', !isGuest);
  $('personalDictEditor')?.classList.toggle('hidden', isGuest);
  if ($('btnSyncPersonalRules')) $('btnSyncPersonalRules').disabled = isGuest;

  const localCount = Math.max(
    Array.isArray(lastOptionsState?.userTermCorrections)
      ? lastOptionsState.userTermCorrections.filter((r) => r?.from && r?.to).length
      : 0,
    parseTermCorrectionsText($('userTerms')?.value || '', { allowDisable: false }).length
  );
  if ($('btnMigrateLocalRules')) {
    $('btnMigrateLocalRules').disabled = isGuest || localCount === 0;
    $('btnMigrateLocalRules').title = isGuest
      ? 'Select a Doctor Profile first to migrate local rules.'
      : localCount === 0
        ? 'No local workstation rules to migrate.'
        : `Migrate ${localCount} local rule(s) into ${currentDoctorProfile.displayName}'s roaming profile`;
  }

  renderPersonalRulesRows();
}

function renderPersonalRulesRows() {
  const host = $('personalRulesList');
  if (!host) return;
  host.innerHTML = '';
  const query = String($('personalDictSearch')?.value || '')
    .trim()
    .toLowerCase();
  const filtered = currentPersonalRules.filter((r) => {
    if (!query) return true;
    return (
      String(r.from || '')
        .toLowerCase()
        .includes(query) ||
      String(r.to || '')
        .toLowerCase()
        .includes(query)
    );
  });

  if (filtered.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'hint';
    empty.textContent =
      currentPersonalRules.length === 0
        ? 'No personal pronunciation rules saved yet. Add one above or use "Fix & Remember for Me" in the Dictation Panel.'
        : 'No personal rules match your search.';
    host.appendChild(empty);
    return;
  }

  for (const rule of filtered) {
    const row = document.createElement('div');
    row.className = 'personal-rule-row';

    const fromInput = document.createElement('input');
    fromInput.value = rule.from || '';
    fromInput.setAttribute('aria-label', 'Spoken phrase');

    const arrow = document.createElement('span');
    arrow.className = 'arrow-sep';
    arrow.textContent = '\u2192';

    const toInput = document.createElement('input');
    toInput.value = rule.to || '';
    toInput.setAttribute('aria-label', 'Preferred replacement');

    const saveBtn = document.createElement('button');
    saveBtn.type = 'button';
    saveBtn.className = 'ghost';
    saveBtn.textContent = 'Save';
    saveBtn.onclick = async () => {
      const nextFrom = fromInput.value.trim();
      const nextTo = toInput.value.trim();
      if (!nextFrom || !nextTo) {
        setMsg('personalDictMsg', 'Both spoken phrase and preferred term are required.', true);
        return;
      }
      saveBtn.disabled = true;
      setMsg('personalDictMsg', 'Saving rule...');
      try {
        const res = await sendRuntimeMessage({
          type: 'SAVE_DOCTOR_RULE',
          from: nextFrom,
          to: nextTo,
          specialtyPack: rule.specialtyPack || '',
          source: 'manual',
        });
        if (!res?.ok) {
          setMsg('personalDictMsg', res?.error || 'Could not save rule.', true);
          return;
        }
        // If spoken phrase changed and old rule had an ID, remove the superseded entry
        let finalProfile = res.profile || currentDoctorProfile;
        let finalRules = res.rules || currentPersonalRules;
        let finalVersion = res.termsVersion;
        if (rule.id !== undefined && nextFrom.toLowerCase() !== String(rule.from || '').toLowerCase()) {
          const delRes = await sendRuntimeMessage({ type: 'DELETE_DOCTOR_RULE', ruleId: rule.id }).catch(() => null);
          if (delRes?.ok) {
            if (delRes.profile) finalProfile = delRes.profile;
            if (Array.isArray(delRes.rules)) finalRules = delRes.rules;
            if (delRes.termsVersion !== undefined) finalVersion = delRes.termsVersion;
          }
        }
        renderPersonalDictionaryUi(finalProfile, finalRules);
        setMsg('personalDictMsg', `Saved "${nextFrom}" -> "${nextTo}" (synced v${finalVersion || ''}).`);
      } finally {
        saveBtn.disabled = false;
      }
    };

    const delBtn = document.createElement('button');
    delBtn.type = 'button';
    delBtn.className = 'danger';
    delBtn.textContent = 'Delete';
    delBtn.onclick = async () => {
      if (rule.id === undefined || rule.id === null) {
        setMsg('personalDictMsg', 'Sync first to delete this rule.', true);
        return;
      }
      delBtn.disabled = true;
      setMsg('personalDictMsg', 'Deleting rule...');
      try {
        const res = await sendRuntimeMessage({ type: 'DELETE_DOCTOR_RULE', ruleId: rule.id });
        if (!res?.ok) {
          setMsg('personalDictMsg', res?.error || 'Delete failed.', true);
          return;
        }
        renderPersonalDictionaryUi(res.profile || currentDoctorProfile, res.rules || []);
        setMsg('personalDictMsg', `Deleted "${rule.from}".`);
      } finally {
        delBtn.disabled = false;
      }
    };

    row.appendChild(fromInput);
    row.appendChild(arrow);
    row.appendChild(toInput);
    row.appendChild(saveBtn);
    row.appendChild(delBtn);
    host.appendChild(row);
  }
}

async function openOptProfileSwitcher() {
  const box = $('optProfileSwitcher');
  if (!box) return;
  if (!box.classList.contains('hidden')) {
    box.classList.add('hidden');
    pendingOptPinProfile = null;
    return;
  }
  $('optPinBox').classList.add('hidden');
  $('optCreateProfileBox').classList.add('hidden');
  box.classList.remove('hidden');
  setMsg('optProfileSwitchMsg', 'Loading profiles...');
  const res = await sendRuntimeMessage({ type: 'LIST_DOCTOR_PROFILES' }).catch((err) => ({
    ok: false,
    error: err?.message || 'Unable to load profiles',
  }));
  const allowSelfService = res?.allowSelfService !== false;
  $('btnOptNewProfile').classList.toggle('hidden', !allowSelfService);
  $('btnOptGuestProfile').classList.toggle('hidden', Boolean(currentDoctorProfile.isGuest));
  optProfileListCache = Array.isArray(res?.profiles) ? res.profiles : [];
  renderOptProfileList();
  setMsg(
    'optProfileSwitchMsg',
    res?.offline ? 'Offline — showing cached profiles.' : res?.ok ? '' : res?.error || 'Could not load profiles.',
    !res?.ok && !res?.offline
  );
}

function renderOptProfileList() {
  const host = $('optProfileList');
  if (!host) return;
  host.innerHTML = '';
  if (optProfileListCache.length === 0) {
    const empty = document.createElement('span');
    empty.className = 'hint';
    empty.textContent = 'No doctor profiles yet. Click "+ New Profile" to create one.';
    host.appendChild(empty);
    return;
  }
  for (const p of optProfileListCache) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const isSel = !currentDoctorProfile.isGuest && p.profileId === currentDoctorProfile.profileId;
    btn.className = isSel ? 'opt-profile-btn selected' : 'opt-profile-btn';
    btn.textContent = `${p.hasPin ? '\uD83D\uDD12 ' : ''}${p.displayName || p.profileId} (${Number(p.ruleCount || 0)})`;
    btn.onclick = () => {
      if (p.hasPin) {
        pendingOptPinProfile = p;
        $('optCreateProfileBox').classList.add('hidden');
        $('optPinLabel').textContent = `Enter 4-digit PIN for ${p.displayName || p.profileId}`;
        $('optPinInput').value = '';
        $('optPinBox').classList.remove('hidden');
        setMsg('optProfileSwitchMsg', '');
        $('optPinInput').focus();
        return;
      }
      selectOptProfile({ profileId: p.profileId });
    };
    host.appendChild(btn);
  }
}

async function selectOptProfile(payload) {
  setMsg('optProfileSwitchMsg', 'Switching profile...');
  const res = await sendRuntimeMessage({ type: 'SELECT_DOCTOR_PROFILE', ...payload }).catch((err) => ({
    ok: false,
    error: err?.message || 'Switch failed',
  }));
  if (!res?.ok) {
    setMsg('optProfileSwitchMsg', res?.error || 'Could not switch profile.', true);
    return;
  }
  $('optProfileSwitcher').classList.add('hidden');
  pendingOptPinProfile = null;
  renderPersonalDictionaryUi(res.profile || { isGuest: true }, res.rules || []);
  setMsg(
    'personalDictMsg',
    res.guest || res.profile?.isGuest
      ? 'Switched to Guest Mode (local workstation rules active).'
      : `Active profile: ${res.profile?.displayName || res.profile?.profileId} (${(res.rules || []).length} synced rule(s)).`
  );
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
  if (hw.webgpuAvailable) {
    const adapter = getHardwareAdapterLabel(hw);
    parts.push(`WebGPU: Yes (${hw.shaderF16 ? 'shader-f16' : 'fp32'}${adapter ? `, ${adapter}` : ''})`);
  }
  parts.push(`SAB/COI: ${hw.crossOriginIsolated && hw.sharedArrayBuffer ? 'Enabled' : '1-Thread'}`);
  details.textContent = parts.join(' • ');
  updateProjectedBudgetUi();
  updateGpuSpeedWarningUi();
}

function computeProjectedSelection({
  modelProfile,
  whisperModel,
  nerModel,
  enableLiveStreaming,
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

  const isStreamOnly = Boolean(profile.streamingOnly);
  const sttBytes = isStreamOnly ? 0 : getFilesForVariant(sttModelId, sttVariant)?.approxBytes || 0;
  const isRequiredStreamProfile = isStreamOnly || effectiveProfileId === 'streaming-hybrid';
  const wantStream = isRequiredStreamProfile || enableLiveStreaming !== false;
  const streamFullBytes = getFilesForVariant(DEFAULT_STREAMING_MODEL_ID, 'cpu-int8')?.approxBytes || 0;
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

  const safeBudgetMB = clampBudgetInput(budgetMB);
  const safeBudgetBytes = safeBudgetMB * CLIENT_CACHE_BYTES_PER_MB;
  const streamClampedByBudget =
    wantStream &&
    !isRequiredStreamProfile &&
    sttBytes + vadBytes + nerBytes <= safeBudgetBytes &&
    sttBytes + vadBytes + nerBytes + streamFullBytes > safeBudgetBytes;
  const streamBytes = wantStream && !streamClampedByBudget ? streamFullBytes : 0;

  const totalBytes = sttBytes + streamBytes + vadBytes + nerBytes + embedBytes;
  const projectedMB = Math.round((totalBytes / CLIENT_CACHE_BYTES_PER_MB) * 10) / 10;
  return {
    effectiveProfileId,
    sttModelId: isStreamOnly ? DEFAULT_STREAMING_MODEL_ID : sttModelId,
    isStreamOnly,
    wantStream: wantStream && !streamClampedByBudget,
    streamClampedByBudget,
    activeNerId,
    totalBytes,
    projectedMB,
    budgetMB: safeBudgetMB,
    exceedsBudget: projectedMB > safeBudgetMB,
  };
}

function syncStreamingCheckboxesUi() {
  const prof = $('modelProfile')?.value || 'auto';
  const streamEl = $('enableLiveStreaming');
  const polishEl = $('enableWhisperPolishOnPause');
  if (!streamEl || !polishEl) return;
  const locked = new Set(Array.isArray(lastOptionsState?.managedLockedKeys) ? lastOptionsState.managedLockedKeys : []);

  if (prof === 'streaming-cpu') {
    streamEl.checked = true;
    streamEl.disabled = true;
    polishEl.checked = false;
    polishEl.disabled = true;
  } else if (prof === 'streaming-hybrid') {
    streamEl.checked = true;
    streamEl.disabled = true;
    polishEl.disabled = locked.has('enableWhisperPolishOnPause');
  } else {
    streamEl.disabled = locked.has('enableLiveStreaming');
    polishEl.disabled = locked.has('enableWhisperPolishOnPause') || !streamEl.checked;
  }
}

function updateProjectedBudgetUi() {
  const hintEl = $('projectedBudgetHint');
  if (!hintEl) return;
  const proj = computeProjectedSelection({
    modelProfile: $('modelProfile')?.value,
    whisperModel: $('whisperModel')?.value,
    nerModel: $('nerModel')?.value,
    enableLiveStreaming: $('enableLiveStreaming')?.checked,
    enableMedicalExtraction: $('enableMedicalExtraction')?.checked,
    enableSemanticLinking: $('enableSemanticLinking')?.checked,
    budgetMB: $('maxClientModelBudgetMB')?.value,
  });
  if (proj.exceedsBudget) {
    hintEl.textContent = `Warning: Selected models (~${proj.projectedMB.toFixed(0)} MB) exceed your ${proj.budgetMB} MB cache budget. Save will automatically clamp SapBERT / Medical-NER to stay within ${proj.budgetMB} MB.`;
    hintEl.style.color = '#b91c1c';
  } else if (proj.streamClampedByBudget) {
    hintEl.textContent = `Projected combined local cache footprint: ~${proj.projectedMB.toFixed(0)} MB / ${proj.budgetMB} MB (Live Zipformer streaming auto-disabled under ${proj.budgetMB} MB budget).`;
    hintEl.style.color = '';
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
    enableLiveStreaming: adjusted.enableLiveStreaming,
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
      enableLiveStreaming: adjusted.enableLiveStreaming,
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
      enableLiveStreaming: adjusted.enableLiveStreaming,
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
  $('enableLiveStreaming').checked = res.enableLiveStreaming !== false;
  $('enableWhisperPolishOnPause').checked = res.enableWhisperPolishOnPause !== false;
  $('enableMedicalExtraction').checked = res.enableMedicalExtraction !== false;
  $('enableSemanticLinking').checked = Boolean(res.enableSemanticLinking);
  $('autoPreloadModels').checked = Boolean(res.autoPreloadModels);

  const locked = new Set(Array.isArray(res.managedLockedKeys) ? res.managedLockedKeys : []);
  if (res.modelProfileLocked === true) locked.add('modelProfile');
  else if (res.modelProfileLocked === false) locked.delete('modelProfile');
  const prefFieldMap = {
    defaultMode: 'defaultMode',
    whisperModel: 'whisperModel',
    modelProfile: 'modelProfile',
    nerModel: 'nerModel',
    micProfile: 'micProfile',
    maxClientModelBudgetMB: 'maxClientModelBudgetMB',
    enableLiveStreaming: 'enableLiveStreaming',
    enableWhisperPolishOnPause: 'enableWhisperPolishOnPause',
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
  renderLoadedModelBadge(res.loadedSttInfo);
  renderUpdateBanner(res.updateStatus);
  syncStreamingCheckboxesUi();
  updateProjectedBudgetUi();
  updateGpuSpeedWarningUi();

  $('userTerms').value = formatTermCorrectionsText(res.userTermCorrections || []);
  renderPersonalDictionaryUi(res.doctorProfile, res.personalRules);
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
  'enableLiveStreaming',
  'enableWhisperPolishOnPause',
  'enableMedicalExtraction',
  'enableSemanticLinking',
  'maxClientModelBudgetMB',
]) {
  const el = $(ctrlId);
  if (el) {
    el.addEventListener('change', () => {
      syncStreamingCheckboxesUi();
      updateProjectedBudgetUi();
      updateGpuSpeedWarningUi();
    });
    el.addEventListener('input', () => {
      syncStreamingCheckboxesUi();
      updateProjectedBudgetUi();
      updateGpuSpeedWarningUi();
    });
  }
}

async function switchSttModelWithPrefs(clampedPrefs, { clampNote = '', triggerLabel = 'Saving & switching model' } = {}) {
  const saveBtn = $('btnSavePrefs');
  const warmBtn = $('btnWarmupModel');
  if (saveBtn) saveBtn.disabled = true;
  if (warmBtn) warmBtn.disabled = true;
  setMsg('prefsMsg', `${triggerLabel}, clearing old model cache & loading new model...`);
  try {
    const forceWebGpuRetry =
      clampedPrefs.modelProfile === 'pro-webgpu-fp16' || clampedPrefs.modelProfile === 'pro-webgpu-fp32';
    const res = await sendRuntimeMessage({
      type: 'SWITCH_STT_MODEL',
      prefs: clampedPrefs,
      forceWebGpuRetry,
    });
    $('downloadProgressWrap')?.classList.add('hidden');
    let finalMsg = res?.error || 'Model switch failed';
    let isErr = !res?.ok;
    if (res?.ok) {
      const evictedMB = Number(res.evictedBytes || 0) / (1024 * 1024);
      const evictedNote = evictedMB > 0.1 ? ` Freed ${evictedMB.toFixed(1)} MB from old cache.` : '';
      const degradedNote =
        res.degradedReason === 'webgpu-too-slow'
          ? ' Slow GPU detected — stepped down automatically to Standard CPU (Whisper Small).'
          : '';
      finalMsg = `Loaded locally: ${formatSttModelShortName(res.modelId)} (${res.runtimeBackend || 'wasm'}, ${res.sttThreads || 1} thread(s)).${evictedNote}${degradedNote}${clampNote}`;
    }
    await loadState();
    await refreshHardwareAndCache();
    if (res?.ok) {
      renderLoadedModelBadge({
        sttReady: Boolean(res.sttReady),
        streamReady: Boolean(res.streamReady),
        streamModelId: res.streamModelId || '',
        modelId: res.modelId,
        runtimeBackend: res.runtimeBackend,
        sttThreads: res.sttThreads,
        degradedReason: res.degradedReason,
      });
    }
    setMsg('prefsMsg', finalMsg, isErr);
    return res;
  } finally {
    if (saveBtn) saveBtn.disabled = false;
    if (warmBtn) warmBtn.disabled = false;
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
    enableLiveStreaming: $('enableLiveStreaming') ? $('enableLiveStreaming').checked : true,
    enableWhisperPolishOnPause: $('enableWhisperPolishOnPause') ? $('enableWhisperPolishOnPause').checked : true,
    enableMedicalExtraction: $('enableMedicalExtraction').checked,
    enableSemanticLinking: $('enableSemanticLinking').checked,
    autoPreloadModels: $('autoPreloadModels').checked,
  };
  const { prefs: clampedPrefs, notes, proj } = clampSelectionToBudget(rawPrefs);
  const clampNote =
    notes.length > 0
      ? ` (Budget guard ${budgetVal} MB: ${notes.join(' & ')}.)`
      : proj.exceedsBudget
        ? ` (Note: selected profile ~${proj.projectedMB.toFixed(0)} MB exceeds ${budgetVal} MB budget.)`
        : '';

  const prevProfile = lastOptionsState?.modelProfile || 'auto';
  const prevWhisper = lastOptionsState?.whisperModelExplicit ? lastOptionsState?.whisperModel || '' : '';
  const prevStreaming = lastOptionsState?.enableLiveStreaming !== false;
  const loadedInfo = lastOptionsState?.loadedSttInfo || {};
  const loadedWhisperId = loadedInfo.sttReady ? loadedInfo.modelId || '' : '';
  const modelChanged =
    clampedPrefs.modelProfile !== prevProfile ||
    clampedPrefs.whisperModel !== prevWhisper ||
    clampedPrefs.enableLiveStreaming !== prevStreaming ||
    (!proj.isStreamOnly && Boolean(loadedWhisperId) && loadedWhisperId !== proj.sttModelId) ||
    (proj.isStreamOnly && Boolean(loadedWhisperId));

  if (modelChanged) {
    await switchSttModelWithPrefs(clampedPrefs, {
      clampNote,
      triggerLabel: 'Switching local STT model',
    });
    return;
  }

  const saveBtn = $('btnSavePrefs');
  if (saveBtn) saveBtn.disabled = true;
  try {
    const res = await sendRuntimeMessage({
      type: 'SAVE_USER_PREFS',
      prefs: clampedPrefs,
    });
    await loadState();
    await refreshHardwareAndCache();
    setMsg(
      'prefsMsg',
      res?.ok ? `Preferences saved.${clampNote}` : res?.error || 'Save failed',
      !res?.ok
    );
  } finally {
    if (saveBtn) saveBtn.disabled = false;
  }
};

$('btnWarmupModel').onclick = async () => {
  const budgetVal = clampBudgetInput($('maxClientModelBudgetMB').value);
  const { prefs: clampedPrefs, notes } = clampSelectionToBudget({
    defaultMode: $('defaultMode').value,
    whisperModel: $('whisperModel').value,
    modelProfile: $('modelProfile').value,
    nerModel: $('nerModel').value,
    micProfile: $('micProfile').value,
    maxClientModelBudgetMB: budgetVal,
    enableLiveStreaming: $('enableLiveStreaming') ? $('enableLiveStreaming').checked : true,
    enableWhisperPolishOnPause: $('enableWhisperPolishOnPause') ? $('enableWhisperPolishOnPause').checked : true,
    enableMedicalExtraction: $('enableMedicalExtraction').checked,
    enableSemanticLinking: $('enableSemanticLinking').checked,
    autoPreloadModels: $('autoPreloadModels').checked,
  });
  const clampNote = notes.length > 0 ? ` (Budget guard ${budgetVal} MB: ${notes.join(' & ')}.)` : '';
  await switchSttModelWithPrefs(clampedPrefs, {
    clampNote,
    triggerLabel: 'Switching & preloading local AI model',
  });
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
      return;
    }
    if (msg?.type === 'STT_RUNTIME_UPDATED' && msg.runtime) {
      if (lastOptionsState) {
        lastOptionsState.loadedSttInfo = msg.runtime;
        lastOptionsState.degradedReason = msg.runtime.degradedReason || lastOptionsState.degradedReason;
      }
      renderLoadedModelBadge(msg.runtime);
      updateGpuSpeedWarningUi();
      refreshHardwareAndCache().catch(() => {});
      return;
    }
    if (msg?.type === 'DOCTOR_PROFILE_CHANGED') {
      renderPersonalDictionaryUi(msg.doctorProfile, msg.personalRules);
    }
  });
}

if ($('btnOpenUpdate')) {
  $('btnOpenUpdate').onclick = () => {
    const url = currentUpdateStatus?.updateUrl;
    if (url && extApi?.tabs?.create) {
      extApi.tabs.create({ url });
    } else {
      sendRuntimeMessage({ type: 'OPEN_UPDATE_PAGE' }).catch(() => {});
    }
  };
}

if ($('btnOptSwitchProfile')) {
  $('btnOptSwitchProfile').onclick = () => openOptProfileSwitcher();
}
if ($('btnOptCloseProfileSwitcher')) {
  $('btnOptCloseProfileSwitcher').onclick = () => {
    $('optProfileSwitcher').classList.add('hidden');
    pendingOptPinProfile = null;
  };
}
if ($('btnOptNewProfile')) {
  $('btnOptNewProfile').onclick = () => {
    pendingOptPinProfile = null;
    $('optPinBox').classList.add('hidden');
    $('optCreateProfileId').value = '';
    $('optCreateProfileName').value = '';
    $('optCreateProfilePin').value = '';
    $('optCreateProfileBox').classList.remove('hidden');
    setMsg('optProfileSwitchMsg', '');
    $('optCreateProfileId').focus();
  };
}
if ($('btnOptCreateProfileCancel')) {
  $('btnOptCreateProfileCancel').onclick = () => {
    $('optCreateProfileBox').classList.add('hidden');
    setMsg('optProfileSwitchMsg', '');
  };
}
if ($('btnOptCreateProfileSubmit')) {
  $('btnOptCreateProfileSubmit').onclick = () => {
    const profileId = $('optCreateProfileId').value.trim().toLowerCase();
    const displayName = $('optCreateProfileName').value.trim();
    const pin = $('optCreateProfilePin').value.trim();
    if (!/^[a-z0-9._-]{2,48}$/.test(profileId)) {
      setMsg('optProfileSwitchMsg', 'Doctor ID: 2-48 chars (letters, digits, ., _, -).', true);
      return;
    }
    if (!displayName) {
      setMsg('optProfileSwitchMsg', 'Display Name is required.', true);
      return;
    }
    if (pin && !/^\d{4}$/.test(pin)) {
      setMsg('optProfileSwitchMsg', 'PIN must be exactly 4 digits or blank.', true);
      return;
    }
    selectOptProfile({ profileId, displayName, ...(pin ? { pin } : {}), createIfMissing: true });
  };
}
if ($('btnOptPinCancel')) {
  $('btnOptPinCancel').onclick = () => {
    pendingOptPinProfile = null;
    $('optPinBox').classList.add('hidden');
    $('optPinInput').value = '';
    setMsg('optProfileSwitchMsg', '');
  };
}
if ($('btnOptPinUnlock')) {
  $('btnOptPinUnlock').onclick = () => {
    if (!pendingOptPinProfile) return;
    const pin = $('optPinInput').value.trim();
    if (!/^\d{4}$/.test(pin)) {
      setMsg('optProfileSwitchMsg', 'Enter a valid 4-digit PIN.', true);
      return;
    }
    selectOptProfile({ profileId: pendingOptPinProfile.profileId, pin });
  };
}
if ($('btnOptGuestProfile')) {
  $('btnOptGuestProfile').onclick = () => selectOptProfile({ guest: true });
}
if ($('personalDictSearch')) {
  $('personalDictSearch').addEventListener('input', () => renderPersonalRulesRows());
}
if ($('btnPersonalAddRule')) {
  $('btnPersonalAddRule').onclick = async () => {
    const from = $('personalAddFrom').value.trim();
    const to = $('personalAddTo').value.trim();
    if (!from || !to) {
      setMsg('personalDictMsg', 'Enter both spoken phrase and preferred term.', true);
      return;
    }
    const btn = $('btnPersonalAddRule');
    btn.disabled = true;
    setMsg('personalDictMsg', 'Adding rule...');
    try {
      const res = await sendRuntimeMessage({
        type: 'SAVE_DOCTOR_RULE',
        from,
        to,
        source: 'manual',
      });
      if (!res?.ok) {
        setMsg('personalDictMsg', res?.error || 'Could not add rule.', true);
        return;
      }
      $('personalAddFrom').value = '';
      $('personalAddTo').value = '';
      renderPersonalDictionaryUi(res.profile || currentDoctorProfile, res.rules || []);
      setMsg('personalDictMsg', `Added "${from}" -> "${to}" (synced v${res.termsVersion || ''}).`);
    } finally {
      btn.disabled = false;
    }
  };
}
if ($('btnSyncPersonalRules')) {
  $('btnSyncPersonalRules').onclick = async () => {
    setMsg('personalDictMsg', 'Syncing personal pronunciation dictionary...');
    const res = await sendRuntimeMessage({ type: 'SYNC_DOCTOR_RULES', force: true });
    if (res?.ok) {
      renderPersonalDictionaryUi(res.profile || currentDoctorProfile, res.rules || currentPersonalRules);
      setMsg(
        'personalDictMsg',
        res.offline
          ? 'Offline — cached personal rules remain active.'
          : res.notModified
            ? `Already up to date (v${res.termsVersion || 1}, ${(res.rules || []).length} rules).`
            : `Synced v${res.termsVersion || 1} (${(res.rules || []).length} personal rules).`
      );
    } else {
      setMsg('personalDictMsg', res?.error || 'Personal dictionary sync failed.', true);
    }
  };
}
if ($('btnMigrateLocalRules')) {
  $('btnMigrateLocalRules').onclick = async () => {
    const localRules = parseTermCorrectionsText($('userTerms').value, { allowDisable: false });
    if (localRules.length === 0) {
      setMsg('personalDictMsg', 'No valid local workstation rules to migrate.', true);
      return;
    }
    const btn = $('btnMigrateLocalRules');
    btn.disabled = true;
    setMsg('personalDictMsg', `Migrating ${localRules.length} local rule(s) to your roaming profile...`);
    try {
      const res = await sendRuntimeMessage({
        type: 'SAVE_DOCTOR_RULES_BULK',
        rules: localRules.map((r) => ({ from: r.from, to: r.to, source: 'manual' })),
      });
      if (!res?.ok) {
        setMsg('personalDictMsg', res?.error || 'Migration failed.', true);
        return;
      }
      renderPersonalDictionaryUi(res.profile || currentDoctorProfile, res.rules || []);
      const warnCount = Array.isArray(res.warnings) ? res.warnings.length : 0;
      const warnNote = warnCount > 0 ? ` (${warnCount} skipped by PHI/LASA safety guard)` : '';
      setMsg(
        'personalDictMsg',
        `Migrated ${res.savedCount ?? localRules.length} local rule(s) to ${currentDoctorProfile.displayName}'s synced profile${warnNote}.`
      );
    } finally {
      btn.disabled = false;
    }
  };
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
