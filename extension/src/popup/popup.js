import { extApi, sendRuntimeMessage } from '../common/browserApi.js';

const $ = (id) => document.getElementById(id);

function setMsg(text, isErr = false) {
  const el = $('msg');
  el.textContent = text || '';
  el.className = isErr ? 'msg err' : 'msg';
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
  const res = await sendRuntimeMessage({ type: 'GET_STATUS', includeActiveTab: true });
  if (!res?.ok) {
    setMsg(res?.error || 'Unable to check status', true);
    return;
  }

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

  const activeModelId = res.sttModel || res.modelId || res.whisperModel || 'Xenova/whisper-base.en';
  const modelLabel = formatModelLabel(activeModelId);
  const backendLbl = res.runtimeBackend === 'webgpu' ? 'WebGPU' : 'local';
  $('modelMeta').textContent = `${modelLabel} (${backendLbl}) • 0 Audio TX`;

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
