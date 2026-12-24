import { extApi, sendRuntimeMessage } from '../common/browserApi.js';

const $ = (id) => document.getElementById(id);

let currentUpdateStatus = null;
let currentDoctorProfile = { isGuest: true, profileId: '', displayName: 'Guest', allowSelfService: true };
let popupProfileList = [];
let pendingPopupPinProfile = null;

function setMsg(text, isErr = false) {
  const el = $('msg');
  el.textContent = text || '';
  el.className = isErr ? 'msg err' : 'msg';
}

function setProfileMsg(text, isErr = false) {
  const el = $('popupProfileMsg');
  if (!el) return;
  el.textContent = text || '';
  el.className = isErr ? 'msg err' : 'msg';
}

function renderUpdateBanner(updateStatus) {
  currentUpdateStatus = updateStatus || null;
  const banner = $('updateBanner');
  if (!banner) return;
  if (!updateStatus?.available || !updateStatus?.serverVersion) {
    banner.style.display = 'none';
    return;
  }
  $('updateBannerTitle').textContent = `Update Available (v${updateStatus.serverVersion})`;
  $('updateBannerSub').textContent = updateStatus.localVersion
    ? `Installed v${updateStatus.localVersion} • Zero-internet intranet update`
    : 'Zero-internet intranet update ready';
  banner.style.display = 'flex';
}

function renderDoctorProfileChip(profile) {
  if (!profile || profile.isGuest || !profile.profileId) {
    currentDoctorProfile = {
      isGuest: true,
      profileId: '',
      displayName: 'Guest',
      ruleCount: 0,
      allowSelfService: profile?.allowSelfService !== false,
    };
  } else {
    currentDoctorProfile = {
      isGuest: false,
      profileId: String(profile.profileId),
      displayName: String(profile.displayName || profile.profileId),
      ruleCount: Number(profile.ruleCount || 0),
      allowSelfService: profile.allowSelfService !== false,
    };
  }
  const chip = $('btnPopupProfile');
  if (!chip) return;
  const isGuest = currentDoctorProfile.isGuest;
  chip.textContent = `${isGuest ? 'Guest' : currentDoctorProfile.displayName} \u25BE`;
  chip.className = isGuest ? 'profile-chip' : 'profile-chip active-profile';
  chip.title = isGuest
    ? 'Guest mode (workstation-only). Click to switch to a roaming Doctor Profile.'
    : `Active profile: ${currentDoctorProfile.displayName} (${currentDoctorProfile.ruleCount} personal rule(s))`;
}

async function openPopupProfileMenu() {
  const menu = $('popupProfileMenu');
  if (!menu) return;
  const isOpen = menu.style.display !== 'none';
  if (isOpen) {
    menu.style.display = 'none';
    pendingPopupPinProfile = null;
    return;
  }
  $('popupPinBox').style.display = 'none';
  $('popupCreateBox').style.display = 'none';
  $('popupProfileList').innerHTML = '';
  setProfileMsg('Loading profiles...');
  menu.style.display = 'flex';

  const res = await sendRuntimeMessage({ type: 'LIST_DOCTOR_PROFILES' }).catch((err) => ({
    ok: false,
    error: err?.message || 'Unable to load profiles',
  }));
  const allowSelfService = res?.allowSelfService !== false;
  $('btnPopupProfileNew').style.display = allowSelfService ? 'inline-flex' : 'none';
  $('btnPopupProfileGuest').style.display = currentDoctorProfile.isGuest ? 'none' : 'inline-flex';
  popupProfileList = Array.isArray(res?.profiles) ? res.profiles : [];
  renderPopupProfileList();
  if (res?.offline) {
    setProfileMsg('Offline — showing cached profiles.', false);
  } else if (!res?.ok) {
    setProfileMsg(res?.error || 'Could not load profiles.', true);
  } else {
    setProfileMsg('');
  }
}

function renderPopupProfileList() {
  const host = $('popupProfileList');
  if (!host) return;
  host.innerHTML = '';
  if (popupProfileList.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'sub';
    empty.textContent = 'No doctor profiles yet. Click "+ New Profile" to create yours.';
    host.appendChild(empty);
    return;
  }
  for (const p of popupProfileList) {
    const btn = document.createElement('button');
    btn.type = 'button';
    const isSel = !currentDoctorProfile.isGuest && p.profileId === currentDoctorProfile.profileId;
    btn.className = isSel ? 'profile-row-btn selected' : 'profile-row-btn';
    const left = document.createElement('span');
    left.textContent = `${p.hasPin ? '\uD83D\uDD12 ' : ''}${p.displayName || p.profileId}`;
    const right = document.createElement('span');
    right.className = 'sub';
    right.textContent = `${Number(p.ruleCount || 0)} rules`;
    btn.appendChild(left);
    btn.appendChild(right);
    btn.onclick = () => {
      if (p.hasPin) {
        pendingPopupPinProfile = p;
        $('popupCreateBox').style.display = 'none';
        $('popupPinLabel').textContent = `Enter 4-digit PIN for ${p.displayName || p.profileId}`;
        $('popupPinInput').value = '';
        $('popupPinBox').style.display = 'flex';
        setProfileMsg('');
        $('popupPinInput').focus();
        return;
      }
      selectPopupProfile({ profileId: p.profileId });
    };
    host.appendChild(btn);
  }
}

async function selectPopupProfile(payload) {
  setProfileMsg('Switching profile...');
  const res = await sendRuntimeMessage({ type: 'SELECT_DOCTOR_PROFILE', ...payload }).catch((err) => ({
    ok: false,
    error: err?.message || 'Switch failed',
  }));
  if (!res?.ok) {
    setProfileMsg(res?.error || 'Could not switch profile.', true);
    return;
  }
  renderDoctorProfileChip(res.profile || { isGuest: true });
  $('popupProfileMenu').style.display = 'none';
  pendingPopupPinProfile = null;
  setMsg(
    res.guest || res.profile?.isGuest
      ? 'Switched to Guest mode.'
      : `Active profile: ${res.profile?.displayName || res.profile?.profileId} (${(res.rules || []).length} rules).`
  );
}

function formatHardwareBadge(hw = {}) {
  if (hw?.webgpuAvailable && hw?.shaderF16) return 'WebGPU FP16';
  if (hw?.webgpuAvailable) return 'WebGPU FP32';
  if (Number(hw?.optimalWasmThreads || 1) >= 4) return 'CPU 4-Thread WASM';
  return 'CPU 1-Thread Lite';
}

function updateCacheMeter(cache, maxBudgetMB = 1000) {
  const usedMB = Number(cache?.usedMB || 0);
  const budgetMB = Number(cache?.budgetMB || maxBudgetMB || 1000);
  const pct = Math.min(100, Math.round((usedMB / Math.max(1, budgetMB)) * 100));
  const txt = $('cacheBudgetText');
  const bar = $('cacheBudgetBar');
  if (txt) txt.textContent = `${usedMB.toFixed(1)} MB / ${budgetMB} MB`;
  if (bar) {
    bar.style.width = `${pct}%`;
    bar.style.background =
      pct >= 90
        ? 'linear-gradient(90deg, #f59e0b, #ef4444)'
        : 'linear-gradient(90deg, #22c55e, #38bdf8)';
  }
}

function formatModelLabel(modelId) {
  const s = String(modelId || 'Xenova/whisper-base.en');
  if (s.includes('parakeet')) return 'Parakeet-TDT-0.6B';
  if (s.includes('moonshine-streaming')) return 'Moonshine Streaming';
  if (s.includes('zipformer')) return 'Sherpa Zipformer Live';
  if (s.includes('whisper-large-v3-turbo')) return 'Whisper Large v3 Turbo';
  if (s.includes('whisper-small')) return 'Whisper Small';
  if (s.includes('moonshine-base')) return 'Moonshine Base';
  if (s.includes('whisper-tiny')) return 'Whisper Tiny';
  if (s.includes('whisper-base')) return 'Whisper Base';
  return s.split('/').pop() || 'Local STT';
}

function openOptionsPage() {
  if (extApi?.runtime?.openOptionsPage) {
    extApi.runtime.openOptionsPage();
  } else {
    const url = extApi?.runtime?.getURL?.('options/options.html');
    if (url && extApi?.tabs?.create) extApi.tabs.create({ url });
  }
}

async function triggerMode(mode) {
  setMsg('');
  const res = await sendRuntimeMessage({ type: 'TRIGGER_ACTIVE_TAB_MODE', mode, source: 'popup' });
  if (!res?.ok) {
    setMsg(res?.error || 'Could not start dictation on this tab.', true);
    return;
  }
  window.close();
}

async function refresh() {
  const res = await sendRuntimeMessage({ type: 'GET_POPUP_STATE', includeActiveTab: true });
  if (!res?.ok) {
    setMsg(res?.error || 'Unable to check status', true);
    return;
  }

  renderUpdateBanner(res.updateStatus);
  renderDoctorProfileChip(res.doctorProfile);

  if (!res.configured) {
    $('doctorView').style.display = 'none';
    $('itSetupView').style.display = 'flex';
    $('statusPill').textContent = 'IT Setup';
    $('statusPill').className = 'pill warn';
    if (res.backendUrl && !$('itServerUrl').value) {
      $('itServerUrl').value = res.backendUrl;
    }
    return;
  }

  $('itSetupView').style.display = 'none';
  $('doctorView').style.display = 'flex';

  const pill = $('statusPill');
  if (res.micActive) {
    pill.textContent = 'Listening';
    pill.className = 'pill live';
  } else if (res.enrolled) {
    pill.textContent = 'Ready';
    pill.className = 'pill';
  } else {
    pill.textContent = 'Offline Local';
    pill.className = 'pill warn';
  }

  const loadedInfo = res.loadedSttInfo || {};
  const activeModelId =
    res.streamingOnly
      ? res.streamModel || 'csukuangfj/sherpa-onnx-streaming-zipformer-en-2023-06-26'
      : (loadedInfo.sttReady && loadedInfo.modelId) ||
        res.sttModel ||
        res.modelId ||
        res.whisperModel ||
        'Xenova/whisper-base.en';
  const modelLabel = formatModelLabel(activeModelId);
  const livePrefix =
    !res.streamingOnly && (res.enableLiveStreaming || loadedInfo.streamReady) && !String(activeModelId).includes('zipformer')
      ? 'Live Stream + '
      : '';
  const effectiveBackend = loadedInfo.runtimeBackend || res.runtimeBackend || 'wasm';
  const backendLbl = effectiveBackend === 'webgpu' ? 'WebGPU' : 'local';
  const loadedTag = loadedInfo.sttReady || loadedInfo.streamReady ? ' • Loaded' : '';
  $('modelMeta').textContent = `${livePrefix}${modelLabel} (${backendLbl}${loadedTag}) • 0 Audio TX`;

  if ($('popupTypingStyleBadge')) {
    const isGlass = (res.liveTypingStyle || 'glass-preview') === 'glass-preview';
    $('popupTypingStyleBadge').textContent = isGlass ? 'Clean Strip' : 'Direct Typing';
    $('popupTypingStyleBadge').className = isGlass ? 'v2-chip on' : 'v2-chip';
  }
  if ($('popupNoiseBadge')) {
    const nsOn = res.noiseSuppression !== false;
    $('popupNoiseBadge').textContent = nsOn ? 'Noise Filter ON' : 'Noise Filter OFF';
    $('popupNoiseBadge').className = nsOn ? 'v2-chip on' : 'v2-chip';
  }
  if ($('popupFormularyBadge')) {
    const cnt = Number(res.formularySummary?.count || 0);
    $('popupFormularyBadge').textContent = cnt > 0 ? `Formulary: ${cnt.toLocaleString()}` : 'Formulary Ready';
    $('popupFormularyBadge').className = cnt > 0 ? 'v2-chip on' : 'v2-chip';
  }

  const degradedReason = res.degradedReason || loadedInfo.degradedReason || null;
  const gpuWarnEl = $('gpuFallbackNotice');
  if (gpuWarnEl) {
    if (degradedReason === 'webgpu-too-slow' || res.webgpuTooSlow) {
      gpuWarnEl.style.display = 'block';
      gpuWarnEl.textContent =
        'Weak/slow GPU detected — stepped down automatically to Standard CPU (Whisper Small) for faster dictation.';
    } else {
      gpuWarnEl.style.display = 'none';
    }
  }

  if ($('hardwareBadge')) {
    $('hardwareBadge').textContent = formatHardwareBadge(res.hardware || {});
  }
  updateCacheMeter(res.cache, res.maxClientModelBudgetMB || 1000);
  if (!res.cache) {
    sendRuntimeMessage({ type: 'GET_MODEL_CACHE_STATUS' })
      .then((cacheRes) => {
        if (cacheRes?.ok) updateCacheMeter(cacheRes, res.maxClientModelBudgetMB || 1000);
      })
      .catch(() => {});
  }

  $('micBanner').style.display = res.micPermissionGranted ? 'none' : 'flex';

  const tabAllowed = res.activeTabAllowed !== false;
  const noticeEl = $('siteNotice');
  if (!tabAllowed) {
    noticeEl.style.display = 'block';
    noticeEl.textContent =
      res.activeTabReason ||
      'Dictation stays off on public internet sites. Open a hospital intranet or IT-approved clinical app.';
    $('btnVoiceTyping').disabled = true;
    $('btnDictationPanel').disabled = true;
  } else {
    noticeEl.style.display = 'none';
    $('btnVoiceTyping').disabled = false;
    $('btnDictationPanel').disabled = false;
  }
}

$('btnVoiceTyping').onclick = () => triggerMode('voice-typing');
$('btnDictationPanel').onclick = () => triggerMode('dictation-panel');
$('btnOpenSettings').onclick = openOptionsPage;
$('btnOpenSettingsIt').onclick = openOptionsPage;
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
if ($('btnPopupProfile')) {
  $('btnPopupProfile').onclick = () => openPopupProfileMenu();
}
if ($('btnPopupProfileClose')) {
  $('btnPopupProfileClose').onclick = () => {
    $('popupProfileMenu').style.display = 'none';
    pendingPopupPinProfile = null;
  };
}
if ($('btnPopupProfileNew')) {
  $('btnPopupProfileNew').onclick = () => {
    pendingPopupPinProfile = null;
    $('popupPinBox').style.display = 'none';
    $('popupCreateId').value = '';
    $('popupCreateName').value = '';
    $('popupCreatePin').value = '';
    $('popupCreateBox').style.display = 'flex';
    setProfileMsg('');
    $('popupCreateId').focus();
  };
}
if ($('btnPopupCreateCancel')) {
  $('btnPopupCreateCancel').onclick = () => {
    $('popupCreateBox').style.display = 'none';
    setProfileMsg('');
  };
}
if ($('btnPopupCreateSubmit')) {
  $('btnPopupCreateSubmit').onclick = () => {
    const profileId = $('popupCreateId').value.trim().toLowerCase();
    const displayName = $('popupCreateName').value.trim();
    const pin = $('popupCreatePin').value.trim();
    if (!/^[a-z0-9._-]{2,48}$/.test(profileId)) {
      setProfileMsg('Doctor ID: 2-48 chars (a-z, 0-9, ., _, -).', true);
      return;
    }
    if (!displayName) {
      setProfileMsg('Display Name is required.', true);
      return;
    }
    if (pin && !/^\d{4}$/.test(pin)) {
      setProfileMsg('PIN must be 4 digits or blank.', true);
      return;
    }
    selectPopupProfile({ profileId, displayName, ...(pin ? { pin } : {}), createIfMissing: true });
  };
}
if ($('btnPopupPinCancel')) {
  $('btnPopupPinCancel').onclick = () => {
    pendingPopupPinProfile = null;
    $('popupPinBox').style.display = 'none';
    $('popupPinInput').value = '';
    setProfileMsg('');
  };
}
if ($('btnPopupPinUnlock')) {
  $('btnPopupPinUnlock').onclick = () => {
    if (!pendingPopupPinProfile) return;
    const pin = $('popupPinInput').value.trim();
    if (!/^\d{4}$/.test(pin)) {
      setProfileMsg('Enter a valid 4-digit PIN.', true);
      return;
    }
    selectPopupProfile({ profileId: pendingPopupPinProfile.profileId, pin });
  };
}
if ($('popupPinInput')) {
  $('popupPinInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      $('btnPopupPinUnlock')?.click();
    }
  });
}
if ($('btnPopupProfileGuest')) {
  $('btnPopupProfileGuest').onclick = () => selectPopupProfile({ guest: true });
}
$('btnEnableMic').onclick = () => {
  const url = extApi?.runtime?.getURL?.('onboarding/mic-setup.html?autoClose=1');
  if (url && extApi?.tabs?.create) extApi.tabs.create({ url });
};
if ($('btnPopupCancelDl')) {
  $('btnPopupCancelDl').onclick = () => {
    sendRuntimeMessage({ type: 'CANCEL_MODEL_DOWNLOAD' }).catch(() => {});
    $('popupDlWrap').style.display = 'none';
  };
}
function normalizeDownloadProgress(msg = {}) {
  const status = String(msg.status || '').toLowerCase();
  const rawPhase = String(msg.phase || '').toLowerCase();
  let phase = rawPhase;
  if (!phase) {
    phase = status === 'ready' ? 'ready' : 'downloading';
  } else if (status === 'ready') {
    phase = 'ready';
  }
  const modelId = msg.modelId || msg.name || msg.model || 'model';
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
  if (phase === 'ready') pct = 100;
  if (!Number.isFinite(pct)) pct = 0;
  pct = Math.max(0, Math.min(100, Math.round(pct)));
  return { modelId, pct, phase };
}

if (extApi?.runtime?.onMessage) {
  extApi.runtime.onMessage.addListener((msg) => {
    if (msg?.type === 'DOCTOR_PROFILE_CHANGED') {
      renderDoctorProfileChip(msg.doctorProfile);
      return;
    }
    if (msg?.type === 'STT_RUNTIME_UPDATED' || msg?.type === 'V2_PREFS_UPDATED') {
      refresh().catch(() => {});
      return;
    }
    if (msg?.type !== 'MODEL_DOWNLOAD_PROGRESS') return;
    const wrap = $('popupDlWrap');
    const lbl = $('popupDlLabel');
    const bar = $('popupDlBar');
    if (!wrap) return;
    const { modelId, pct, phase } = normalizeDownloadProgress(msg);
    if (phase === 'ready' && pct >= 100) {
      wrap.style.display = 'none';
      sendRuntimeMessage({ type: 'GET_MODEL_CACHE_STATUS' })
        .then((cacheRes) => {
          if (cacheRes?.ok) updateCacheMeter(cacheRes);
        })
        .catch(() => {});
      return;
    }
    wrap.style.display = 'flex';
    const shortModel = String(modelId || '').split('/').pop() || 'model';
    if (lbl) lbl.textContent = `${phase === 'verifying' ? 'Verifying' : 'Downloading'} ${shortModel} (${pct}%)`;
    if (bar) bar.style.width = `${pct}%`;
  });
}

async function submitItSetup() {
  const btn = $('btnConnectIt');
  const serverUrl = $('itServerUrl').value.trim();
  const enrollmentKey = $('itEnrollKey').value.trim();
  const workstationName = $('itWorkstation').value.trim();
  if (!serverUrl) {
    setMsg('Please enter the hospital intranet server URL.', true);
    return;
  }
  btn.disabled = true;
  btn.textContent = 'Connecting...';
  setMsg('Enrolling workstation...');
  try {
    const res = await sendRuntimeMessage({
      type: 'SAVE_IT_SETUP',
      payload: { serverUrl, enrollmentKey, workstationName },
    });
    if (!res?.ok) {
      throw new Error(res?.error || 'Workstation setup failed');
    }
    $('itEnrollKey').value = '';
    setMsg(
      res.enrolled
        ? 'Workstation ready for doctors.'
        : `Saved (${res.enrollError || 'will connect when server is reachable'}).`
    );
    await refresh();
  } catch (err) {
    setMsg(err?.message || String(err), true);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Connect Workstation';
  }
}

$('btnConnectIt').onclick = submitItSetup;
for (const id of ['itServerUrl', 'itEnrollKey', 'itWorkstation']) {
  $(id).addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      submitItSetup();
    }
  });
}

refresh();
