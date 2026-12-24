/**
 * Minimal Floating Shadow-DOM Mic Pill, Dictation Panel & Optional OneHealth Smart Fill Drawer
 * - Doctors only ever see a clean Mic button, Panel, and concise status — zero server/key/login clutter!
 * - Uses mousedown preventDefault() on mic controls so clicking never steals caret focus from the target field.
 * - "Smart Fill" button appears ONLY on OneHealth OP consultation forms; hidden on all other web apps.
 * - Dictation Panel drafts live strictly in memory + tab sessionStorage and clear after Insert or Close.
 */

function escHtml(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const DRAFT_SESSION_KEY = 'oosai_lite_panel_draft_v1';

export class DictationOverlay {
  constructor(callbacks) {
    this.callbacks = callbacks;
    this.host = null;
    this.shadow = null;
    this.els = {};
    this.mounted = false;
    this.panelOpen = false;
    this.smartFillOpen = false;
    this.isOneHealthForm = false;
    this.activeMode = null; // null | 'voice-typing' | 'dictation-panel' | 'smart-fill'
    this.liveState = 'IDLE'; // 'IDLE' | 'RECORDING' | 'PAUSED' | 'PROCESSING' | 'STOPPED'
    this.quickFixTimer = null;
    this.activeQuickFix = null;
    this.panelSuggestions = [];
    this.panelAutoApplied = [];
    this.specialtyPacks = [];
    this.activeSpecialtyKey = 'general-medicine';
    this.activeSpecialtyName = 'General Medicine';
    this.specialtyOverridden = false;
    this.terminologyMode = 'OFF';
    this.medicalExtractionEnabled = true;
    this.extractionTrayOpen = true;
    this.panelExtraction = { entities: [], vitals: {}, findings: [], nerEngine: '', latencyMs: 0 };
    this.doctorProfile = { isGuest: true, profileId: '', displayName: 'Guest', allowSelfService: true };
    this.profileListCache = [];
    this.pendingPinProfile = null;
    this.activeRememberCandidate = null;
    this.isTranscribing = false;
    this.isLiveStreaming = false;
    this._polishFlashTimer = null;
    this.liveTypingStyle = 'glass-preview';
    this.glassPreviewVisible = false;
    this.glassPreviewText = '';
    this.glassPolishing = false;
    this.glassTargetEl = null;
    this.micHealth = { status: 'good', rms: 0, snrDb: 0, clippedRatio: 0 };
    this.amberItems = [];
    this.amberRememberEnabled = true;
    this._amberDismissTimer = null;
    this._repositionBound = null;
    this._repositionTargets = [];
  }

  mount() {
    if (this.mounted && document.contains(this.host)) return;
    const existing = document.getElementById('oosai-lite-overlay-root');
    if (existing) existing.remove();

    this.host = document.createElement('div');
    this.host.id = 'oosai-lite-overlay-root';
    this.host.style.cssText =
      'position:fixed;bottom:18px;right:18px;z-index:2147483640;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;display:flex;flex-direction:column;align-items:flex-end;gap:10px;';
    this.shadow = this.host.attachShadow({ mode: 'open' });

    this.shadow.innerHTML = `
      <style>
        * { box-sizing: border-box; }
        .card {
          display: none;
          width: 390px;
          max-width: calc(100vw - 32px);
          background: #0f172a;
          color: #f8fafc;
          border: 1px solid #334155;
          border-radius: 14px;
          box-shadow: 0 18px 42px rgba(2, 6, 23, 0.55);
          overflow: hidden;
          font-size: 12.5px;
        }
        .card.open { display: flex; flex-direction: column; }
        .card-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          padding: 9px 12px;
          background: linear-gradient(135deg, #0c4a6e, #1e293b);
          border-bottom: 1px solid #334155;
        }
        .card-title {
          font-weight: 700;
          font-size: 13px;
          display: flex;
          align-items: center;
          gap: 7px;
        }
        .card-body {
          padding: 11px 12px;
          display: flex;
          flex-direction: column;
          gap: 9px;
          max-height: 440px;
          overflow-y: auto;
        }
        .icon-close {
          border: 0;
          background: transparent;
          color: #cbd5e1;
          font-size: 16px;
          line-height: 1;
          padding: 2px 6px;
          border-radius: 6px;
          cursor: pointer;
        }
        .icon-close:hover { background: rgba(255,255,255,0.1); color: #fff; }
        .dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          background: #64748b;
          display: inline-block;
          flex-shrink: 0;
        }
        .dot.recording { background: #ef4444; box-shadow: 0 0 0 4px rgba(239, 68, 68, 0.28); }
        .dot.paused { background: #f59e0b; }
        .dot.processing { background: #38bdf8; }
        .dot.ready { background: #22c55e; }

        /* Floating minimal Mic Pill */
        .pill-bar {
          position: relative;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          padding: 6px 8px;
          background: #0f172a;
          color: #f8fafc;
          border: 1px solid #334155;
          border-radius: 999px;
          box-shadow: 0 12px 30px rgba(2, 6, 23, 0.45);
          overflow: hidden;
        }
        .pill-bar.live { border-color: #ef4444; }
        .pill-meter {
          position: absolute;
          left: 0;
          bottom: 0;
          height: 3px;
          width: 0%;
          background: linear-gradient(90deg, #22c55e, #38bdf8);
          transition: width 0.08s linear;
        }
        button {
          border: 0;
          border-radius: 8px;
          padding: 7px 10px;
          font-size: 12px;
          font-weight: 600;
          cursor: pointer;
          color: #fff;
          background: #334155;
          transition: background 0.12s, opacity 0.12s;
        }
        button:hover { opacity: 0.94; }
        button:disabled { opacity: 0.38; cursor: not-allowed; }
        button.primary { background: #0284c7; }
        button.danger { background: #dc2626; }
        button.warn { background: #d97706; }
        button.success { background: #16a34a; }
        button.ghost { background: #1e293b; border: 1px solid #475569; color: #e2e8f0; }
        button.mic-btn {
          border-radius: 999px;
          padding: 6px 12px;
          display: inline-flex;
          align-items: center;
          gap: 6px;
          background: #0284c7;
        }
        button.mic-btn.live { background: #dc2626; }
        button.pill-icon {
          border-radius: 999px;
          padding: 6px 9px;
          background: #1e293b;
          border: 1px solid #334155;
          color: #e2e8f0;
          font-size: 11.5px;
        }
        button.pill-icon.smart {
          background: rgba(14, 165, 233, 0.16);
          border-color: #38bdf8;
          color: #7dd3fc;
        }
        .pill-status {
          font-size: 11.5px;
          color: #cbd5e1;
          padding: 0 4px;
          max-width: 170px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }

        /* Dictation Panel */
        .panel-textarea {
          width: 100%;
          min-height: 150px;
          max-height: 280px;
          resize: vertical;
          background: #020617;
          color: #f8fafc;
          border: 1px solid #334155;
          border-radius: 9px;
          padding: 10px;
          font-family: inherit;
          font-size: 13px;
          line-height: 1.5;
        }
        .panel-textarea:focus { outline: 1px solid #38bdf8; border-color: #38bdf8; }
        .row { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
        .row-between { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
        .hint { font-size: 11px; color: #94a3b8; }
        .meter-wrap { height: 5px; background: #1e293b; border-radius: 999px; overflow: hidden; }
        .meter-bar { height: 100%; width: 0%; background: linear-gradient(90deg, #22c55e, #38bdf8); transition: width 0.08s linear; }
        .status-line {
          font-size: 11.5px;
          color: #cbd5e1;
          background: #1e293b;
          padding: 6px 9px;
          border-radius: 8px;
          border: 1px solid #334155;
        }
        .review { display: none; flex-direction: column; gap: 8px; border-top: 1px solid #334155; padding-top: 9px; }
        .review.open { display: flex; }
        .section-lbl { font-size: 10.5px; text-transform: uppercase; letter-spacing: 0.05em; color: #94a3b8; font-weight: 700; }
        .transcript { background: #020617; border: 1px solid #334155; border-radius: 7px; padding: 7px; font-size: 11.5px; color: #e2e8f0; max-height: 75px; overflow-y: auto; line-height: 1.4; }
        .chips { display: flex; flex-wrap: wrap; gap: 5px; }
        .chip { font-size: 11px; padding: 3px 7px; border-radius: 6px; font-weight: 600; }
        .chip.ok { background: rgba(34,197,94,.18); color: #86efac; }
        .chip.rm { background: rgba(239,68,68,.18); color: #fca5a5; text-decoration: line-through; }
        .chip.warn { background: rgba(245,158,11,.2); color: #fde68a; }
        .chip.info { background: rgba(56,189,248,.16); color: #bae6fd; }
        .file-label { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; color: #7dd3fc; cursor: pointer; }
        .hidden { display: none !important; }

        /* Specialty Badge & Popover (Non-Focus-Stealing) */
        button.spec-badge {
          border-radius: 999px;
          padding: 4px 8px;
          background: rgba(14, 165, 233, 0.14);
          border: 1px solid rgba(56, 189, 248, 0.35);
          color: #bae6fd;
          font-size: 11px;
          font-weight: 600;
          max-width: 118px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        button.spec-badge.overridden {
          background: rgba(245, 158, 11, 0.18);
          border-color: rgba(245, 158, 11, 0.5);
          color: #fde68a;
        }
        .spec-menu {
          display: none;
          flex-direction: column;
          gap: 3px;
          min-width: 185px;
          background: #0f172a;
          border: 1px solid #334155;
          border-radius: 10px;
          padding: 6px;
          box-shadow: 0 12px 28px rgba(2, 6, 23, 0.55);
        }
        .spec-menu.open { display: flex; }
        .spec-menu-title {
          font-size: 10.5px;
          text-transform: uppercase;
          letter-spacing: 0.05em;
          color: #94a3b8;
          padding: 2px 6px 4px;
          font-weight: 700;
        }
        .spec-menu button {
          text-align: left;
          background: transparent;
          color: #e2e8f0;
          padding: 5px 8px;
          border-radius: 6px;
          font-size: 11.5px;
        }
        .spec-menu button:hover { background: #1e293b; }
        .spec-menu button.active { background: #0369a1; color: #fff; }

        /* Voice Typing Non-Intrusive Quick-Fix Chip (8s auto-dismiss, zero focus theft) */
        .quickfix-chip {
          display: none;
          align-items: center;
          gap: 7px;
          padding: 6px 10px;
          background: #1e293b;
          color: #fef3c7;
          border: 1px solid #f59e0b;
          border-radius: 999px;
          box-shadow: 0 10px 26px rgba(2, 6, 23, 0.5);
          font-size: 11.5px;
          max-width: 400px;
        }
        .quickfix-chip.open { display: inline-flex; }
        .quickfix-text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 220px; }
        .quickfix-lasa {
          font-size: 10px;
          font-weight: 700;
          padding: 1px 5px;
          border-radius: 4px;
          background: rgba(239, 68, 68, 0.25);
          color: #fca5a5;
        }
        .qf-btn {
          padding: 3px 8px;
          font-size: 11px;
          border-radius: 999px;
        }

        /* Dictation Panel Inline Amber Suggestions, Corrected Badge & Teach Drawer */
        .corrected-badge {
          font-size: 10.5px;
          padding: 2px 7px;
          border-radius: 999px;
          background: rgba(34, 197, 94, 0.18);
          color: #86efac;
          border: 1px solid rgba(34, 197, 94, 0.35);
          font-weight: 600;
        }
        .panel-suggestions {
          display: flex;
          flex-direction: column;
          gap: 5px;
          padding: 7px 8px;
          background: rgba(245, 158, 11, 0.10);
          border: 1px solid rgba(245, 158, 11, 0.42);
          border-radius: 8px;
        }
        .panel-sug-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
          font-size: 11.5px;
          color: #fde68a;
        }
        .panel-sug-span {
          background: rgba(245, 158, 11, 0.22);
          padding: 1px 5px;
          border-radius: 4px;
          color: #fef3c7;
          font-weight: 600;
        }
        .panel-sug-actions { display: inline-flex; gap: 4px; flex-shrink: 0; }
        .panel-sug-actions button { padding: 3px 7px; font-size: 10.5px; border-radius: 6px; }
        .teach-drawer {
          display: flex;
          flex-direction: column;
          gap: 6px;
          padding: 8px;
          background: #020617;
          border: 1px solid #334155;
          border-radius: 8px;
        }
        .teach-drawer input, .teach-drawer select {
          width: 100%;
          background: #0f172a;
          color: #f8fafc;
          border: 1px solid #475569;
          border-radius: 6px;
          padding: 5px 8px;
          font-size: 12px;
        }
        .teach-msg { font-size: 11px; min-height: 14px; color: #86efac; }
        .teach-msg.err { color: #fca5a5; }

        /* Collapsible Clinical Entity Extraction Tray */
        .ext-tray {
          display: flex;
          flex-direction: column;
          background: #020617;
          border: 1px solid #334155;
          border-radius: 8px;
          overflow: hidden;
        }
        .ext-toggle {
          width: 100%;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          padding: 7px 9px;
          background: #1e293b;
          color: #e2e8f0;
          border: 0;
          border-radius: 0;
          font-size: 11.5px;
          font-weight: 700;
          text-align: left;
        }
        .ext-toggle:hover { background: #263449; }
        .ext-chevron { font-size: 10px; color: #94a3b8; }
        .ext-body {
          display: flex;
          flex-direction: column;
          gap: 6px;
          padding: 7px 8px;
          max-height: 165px;
          overflow-y: auto;
          border-top: 1px solid #334155;
        }
        .ext-body.collapsed { display: none; }
        .ext-list { display: flex; flex-direction: column; gap: 5px; }
        .ext-item {
          display: flex;
          flex-direction: column;
          gap: 3px;
          padding: 5px 7px;
          background: #0f172a;
          border: 1px solid #1e293b;
          border-radius: 6px;
        }
        .ext-item-top {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
        }
        .ext-item-main {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 5px;
          min-width: 0;
        }
        .ext-text { font-weight: 600; font-size: 11.5px; color: #f8fafc; }
        .ext-text.negated { text-decoration: line-through; color: #fca5a5; }
        .ext-badge {
          font-size: 9.5px;
          font-weight: 700;
          padding: 1px 6px;
          border-radius: 999px;
          text-transform: uppercase;
          letter-spacing: 0.03em;
        }
        .ext-badge.affirmed { background: rgba(34, 197, 94, 0.2); color: #86efac; border: 1px solid rgba(34, 197, 94, 0.4); }
        .ext-badge.negated { background: rgba(239, 68, 68, 0.2); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.45); text-decoration: line-through; }
        .ext-badge.uncertain { background: rgba(245, 158, 11, 0.2); color: #fde68a; border: 1px solid rgba(245, 158, 11, 0.45); }
        .ext-badge.historical { background: rgba(100, 116, 139, 0.28); color: #cbd5e1; border: 1px solid rgba(148, 163, 184, 0.4); }
        .ext-badge.family { background: rgba(56, 189, 248, 0.2); color: #7dd3fc; border: 1px solid rgba(56, 189, 248, 0.45); }
        .ext-type {
          font-size: 9.5px;
          color: #94a3b8;
          font-weight: 600;
        }
        .ext-attrs { display: flex; flex-wrap: wrap; gap: 4px; }
        .ext-attr {
          font-size: 10px;
          padding: 1px 5px;
          border-radius: 4px;
          background: #1e293b;
          color: #cbd5e1;
          border: 1px solid #334155;
        }
        .ext-attr.allergy { background: rgba(239, 68, 68, 0.16); color: #fca5a5; border-color: rgba(239, 68, 68, 0.35); }
        .ext-code {
          font-size: 10px;
          padding: 1px 5px;
          border-radius: 4px;
          background: rgba(56, 189, 248, 0.14);
          color: #bae6fd;
          border: 1px solid rgba(56, 189, 248, 0.35);
          cursor: help;
        }
        .ext-teach-btn {
          padding: 2px 6px;
          font-size: 10px;
          border-radius: 5px;
          flex-shrink: 0;
        }
        .ext-actions {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
          padding-top: 2px;
        }
        .ext-actions button { padding: 4px 8px; font-size: 11px; }

        /* Live Transcribing Shimmer Indicator */
        @keyframes oosaiShimmer {
          0%, 100% { opacity: 0.55; }
          50% { opacity: 1; }
        }
        .transcribing-badge {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          font-size: 10.5px;
          font-weight: 700;
          padding: 2px 7px;
          border-radius: 999px;
          background: linear-gradient(90deg, rgba(56, 189, 248, 0.18), rgba(125, 211, 252, 0.34), rgba(56, 189, 248, 0.18));
          color: #bae6fd;
          border: 1px solid rgba(56, 189, 248, 0.45);
          animation: oosaiShimmer 1.2s ease-in-out infinite;
          white-space: nowrap;
        }
        .live-stream-badge {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          font-size: 10px;
          font-weight: 800;
          letter-spacing: 0.04em;
          padding: 2px 7px;
          border-radius: 999px;
          background: rgba(16, 185, 129, 0.18);
          color: #6ee7b7;
          border: 1px solid rgba(16, 185, 129, 0.48);
          white-space: nowrap;
        }
        .live-stream-badge.polished {
          background: rgba(56, 189, 248, 0.2);
          color: #bae6fd;
          border-color: rgba(56, 189, 248, 0.52);
        }

        /* Visible Red STT Error Banner (Pill + Dictation Panel) */
        .error-banner {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          padding: 7px 10px;
          background: rgba(127, 29, 29, 0.94);
          border: 1px solid #ef4444;
          border-radius: 10px;
          color: #fee2e2;
          font-size: 11.5px;
          line-height: 1.35;
          max-width: 420px;
          box-shadow: 0 10px 26px rgba(2, 6, 23, 0.5);
        }
        .error-banner-text {
          flex: 1;
          min-width: 0;
          word-break: break-word;
        }
        .error-banner-actions {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          flex-shrink: 0;
        }
        .err-btn {
          padding: 3px 8px;
          font-size: 11px;
          border-radius: 6px;
        }

        /* Doctor Profile Switcher Chip & Popover */
        button.profile-chip {
          border-radius: 999px;
          padding: 4px 8px;
          background: #1e293b;
          border: 1px solid #475569;
          color: #e2e8f0;
          font-size: 11px;
          font-weight: 600;
          max-width: 124px;
          white-space: nowrap;
          overflow: hidden;
          text-overflow: ellipsis;
        }
        button.profile-chip.active-profile {
          background: rgba(34, 197, 94, 0.16);
          border-color: rgba(34, 197, 94, 0.45);
          color: #86efac;
        }
        .profile-menu {
          display: none;
          flex-direction: column;
          gap: 7px;
          width: 265px;
          max-width: calc(100vw - 32px);
          background: #0f172a;
          color: #f8fafc;
          border: 1px solid #334155;
          border-radius: 12px;
          padding: 10px;
          box-shadow: 0 14px 32px rgba(2, 6, 23, 0.6);
          font-size: 12px;
        }
        .profile-menu.open { display: flex; }
        .profile-list {
          display: flex;
          flex-direction: column;
          gap: 4px;
          max-height: 175px;
          overflow-y: auto;
        }
        .profile-item-btn {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
          width: 100%;
          text-align: left;
          background: #1e293b;
          color: #e2e8f0;
          border: 1px solid #334155;
          padding: 6px 8px;
          border-radius: 7px;
          font-size: 11.5px;
        }
        .profile-item-btn:hover { background: #263449; }
        .profile-item-btn.selected {
          background: rgba(2, 132, 199, 0.25);
          border-color: #38bdf8;
          color: #fff;
        }
        .profile-item-meta {
          font-size: 10px;
          color: #94a3b8;
          white-space: nowrap;
        }
        .profile-subbox {
          display: flex;
          flex-direction: column;
          gap: 6px;
          padding: 7px;
          background: #020617;
          border: 1px solid #334155;
          border-radius: 8px;
        }
        .profile-subbox input {
          width: 100%;
          background: #0f172a;
          color: #f8fafc;
          border: 1px solid #475569;
          border-radius: 6px;
          padding: 5px 8px;
          font-size: 12px;
        }
        .profile-msg {
          font-size: 11px;
          min-height: 14px;
          color: #86efac;
        }
        .profile-msg.err { color: #fca5a5; }

        /* Inline "Fix & Remember for Me" Chip in Dictation Panel */
        .remember-chip {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
          padding: 7px 9px;
          background: rgba(14, 165, 233, 0.14);
          border: 1px solid rgba(56, 189, 248, 0.48);
          border-radius: 8px;
          font-size: 11.5px;
          color: #e0f2fe;
        }
        .remember-text {
          flex: 1;
          min-width: 140px;
          line-height: 1.35;
        }
        .remember-actions {
          display: inline-flex;
          flex-wrap: wrap;
          gap: 4px;
          flex-shrink: 0;
        }
        .remember-actions button {
          padding: 3px 7px;
          font-size: 10.5px;
          border-radius: 6px;
        }

        /* v2.0 Floating Dark-Glass Preview Strip + 1-Click Amber Confidence Chips */
        .glass-anchor-wrap {
          position: fixed;
          z-index: 2147483641;
          display: flex;
          flex-direction: column;
          gap: 6px;
          width: 400px;
          max-width: calc(100vw - 24px);
          pointer-events: none;
        }
        .glass-preview-strip {
          pointer-events: auto;
          display: flex;
          flex-direction: column;
          gap: 6px;
          padding: 9px 12px;
          background: rgba(15, 23, 42, 0.93);
          backdrop-filter: blur(12px);
          -webkit-backdrop-filter: blur(12px);
          color: #f8fafc;
          border: 1px solid rgba(56, 189, 248, 0.45);
          border-radius: 12px;
          box-shadow: 0 14px 36px rgba(2, 6, 23, 0.62);
          font-size: 12.5px;
        }
        .glass-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          font-size: 11px;
        }
        .glass-head-left {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          min-width: 0;
        }
        .glass-head-right {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          flex-shrink: 0;
        }
        .health-dot {
          width: 8px;
          height: 8px;
          border-radius: 50%;
          display: inline-block;
          flex-shrink: 0;
          background: #22c55e;
          box-shadow: 0 0 0 3px rgba(34, 197, 94, 0.24);
        }
        .health-dot.too_quiet,
        .health-dot.noisy {
          background: #f59e0b;
          box-shadow: 0 0 0 3px rgba(245, 158, 11, 0.28);
        }
        .health-dot.clipping {
          background: #ef4444;
          box-shadow: 0 0 0 3px rgba(239, 68, 68, 0.32);
        }
        .health-hint {
          font-size: 10.5px;
          font-weight: 700;
          padding: 1px 6px;
          border-radius: 999px;
          background: rgba(245, 158, 11, 0.2);
          color: #fde68a;
          border: 1px solid rgba(245, 158, 11, 0.45);
          white-space: nowrap;
        }
        .health-hint.clipping {
          background: rgba(239, 68, 68, 0.22);
          color: #fecaca;
          border-color: rgba(239, 68, 68, 0.5);
        }
        .glass-audio-wrap {
          width: 58px;
          height: 5px;
          border-radius: 999px;
          background: rgba(148, 163, 184, 0.25);
          overflow: hidden;
        }
        .glass-audio-bar {
          height: 100%;
          width: 8%;
          background: linear-gradient(90deg, #22c55e, #38bdf8);
          transition: width 0.08s linear;
        }
        .glass-polishing {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          font-size: 10px;
          font-weight: 700;
          padding: 1px 7px;
          border-radius: 999px;
          background: linear-gradient(90deg, rgba(56, 189, 248, 0.2), rgba(167, 139, 250, 0.32), rgba(56, 189, 248, 0.2));
          color: #e0f2fe;
          border: 1px solid rgba(125, 211, 252, 0.48);
          animation: oosaiShimmer 1.1s ease-in-out infinite;
          white-space: nowrap;
        }
        .glass-text {
          font-size: 13px;
          line-height: 1.45;
          color: #f8fafc;
          max-height: 82px;
          overflow-y: auto;
          word-break: break-word;
        }
        .glass-text.muted {
          color: #94a3b8;
          font-style: italic;
        }

        /* 1-Click Amber Confidence & Fix-and-Remember Chip Bar */
        .amber-chip-bar {
          pointer-events: auto;
          display: flex;
          flex-direction: column;
          gap: 6px;
          padding: 8px 10px;
          background: rgba(30, 27, 16, 0.95);
          backdrop-filter: blur(10px);
          -webkit-backdrop-filter: blur(10px);
          border: 1px solid rgba(245, 158, 11, 0.62);
          border-radius: 10px;
          box-shadow: 0 12px 28px rgba(2, 6, 23, 0.56);
          color: #fef3c7;
          font-size: 11.5px;
        }
        .amber-bar-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 6px;
          font-size: 10.5px;
          color: #fcd34d;
        }
        .amber-remember-toggle {
          padding: 2px 7px;
          font-size: 10.5px;
          border-radius: 999px;
          background: #1e293b;
          border: 1px solid #64748b;
          color: #cbd5e1;
        }
        .amber-remember-toggle.on {
          background: rgba(22, 163, 74, 0.24);
          border-color: rgba(74, 222, 128, 0.65);
          color: #bbf7d0;
        }
        .amber-row {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 5px;
        }
        .amber-from {
          font-weight: 700;
          padding: 2px 6px;
          border-radius: 5px;
          background: rgba(245, 158, 11, 0.24);
          border: 1px dashed rgba(251, 191, 36, 0.55);
          color: #fef3c7;
        }
        .amber-arrow {
          color: #fbbf24;
          font-weight: 700;
        }
        .amber-cand-btn {
          padding: 3px 9px;
          font-size: 11px;
          font-weight: 700;
          border-radius: 999px;
          background: rgba(245, 158, 11, 0.22);
          border: 1px solid #f59e0b;
          color: #fffbeb;
        }
        .amber-cand-btn:hover {
          background: #d97706;
          color: #ffffff;
        }
        .amber-dismiss-btn {
          padding: 2px 6px;
          font-size: 11px;
          border-radius: 6px;
          background: transparent;
          border: 1px solid rgba(148, 163, 184, 0.35);
          color: #cbd5e1;
          margin-left: auto;
        }
      </style>

      <!-- Floating Dark-Glass Preview Strip + 1-Click Amber Confidence Chip Bar (anchored to focused EMR field) -->
      <div class="glass-anchor-wrap hidden" id="glassAnchorWrap" data-testid="oosai-glass-anchor-wrap">
        <div class="glass-preview-strip hidden" id="glassPreviewStrip" data-testid="oosai-glass-preview-strip">
          <div class="glass-head">
            <span class="glass-head-left">
              <span class="health-dot" id="glassHealthDot" data-testid="oosai-mic-health-dot" title="Mic signal healthy"></span>
              <span class="glass-audio-wrap" aria-hidden="true"><span class="glass-audio-bar" id="glassAudioBar"></span></span>
              <span class="health-hint hidden" id="glassHealthHint" data-testid="oosai-mic-health-hint"></span>
            </span>
            <span class="glass-head-right">
              <span class="glass-polishing hidden" id="glassPolishingBadge" data-testid="oosai-glass-polishing">Polishing...</span>
            </span>
          </div>
          <div class="glass-text muted" id="glassPreviewText" data-testid="oosai-glass-preview-text">Listening...</div>
        </div>
        <div class="amber-chip-bar hidden" id="amberChipBar" data-testid="oosai-amber-chip-bar"></div>
      </div>

      <!-- Floating Dictation Panel -->
      <div class="card" id="dictationPanel" data-testid="oosai-dictation-panel">
        <div class="card-head">
          <div class="card-title">
            <span class="dot ready" id="panelDot"></span>
            <span>Dictation Panel</span>
            <span class="transcribing-badge hidden" id="panelTranscribing" data-testid="oosai-panel-transcribing">Transcribing...</span>
            <span class="corrected-badge hidden" id="panelCorrectedBadge" data-testid="oosai-corrected-badge" title=""></span>
          </div>
          <button class="icon-close" id="btnClosePanel" type="button" title="Close and clear local draft">&times;</button>
        </div>
        <div class="card-body">
          <div id="panelErrorBanner" class="error-banner hidden" data-testid="oosai-panel-error-banner" role="alert">
            <span class="error-banner-text" id="panelErrorText"></span>
            <span class="error-banner-actions">
              <button class="danger err-btn" id="btnPanelErrorSettings" data-testid="oosai-panel-error-open-settings" type="button">Open Settings</button>
              <button class="ghost err-btn" id="btnPanelErrorDismiss" data-testid="oosai-panel-error-dismiss" type="button">&times;</button>
            </span>
          </div>
          <textarea
            id="panelTextarea"
            class="panel-textarea"
            data-testid="oosai-panel-textarea"
            placeholder="Click Dictate to speak a report, or edit here before inserting..."
          ></textarea>
          <div id="panelSuggestionsBox" class="panel-suggestions hidden" data-testid="oosai-panel-suggestions"></div>
          <div id="panelAmberChipBar" class="amber-chip-bar hidden" data-testid="oosai-panel-amber-chip-bar"></div>
          <div id="panelRememberChip" class="remember-chip hidden" data-testid="oosai-remember-chip">
            <span class="remember-text" id="panelRememberText"></span>
            <span class="remember-actions">
              <button class="success" id="btnRememberSaveMe" data-testid="oosai-remember-save-me" type="button">Save for Me</button>
              <button class="ghost" id="btnRememberHospital" data-testid="oosai-remember-hospital" type="button">+ Hospital IT</button>
              <button class="ghost" id="btnRememberDismiss" data-testid="oosai-remember-dismiss" type="button">Dismiss</button>
            </span>
          </div>
          <div id="panelTeachDrawer" class="teach-drawer hidden" data-testid="oosai-teach-drawer">
            <div class="section-lbl">Teach Hospital Medical Term (PHI-Safe Review Queue)</div>
            <input id="teachFromInput" data-testid="oosai-teach-from" placeholder="Spoken / mis-heard phrase (e.g. sub carinal)" />
            <input id="teachToInput" data-testid="oosai-teach-to" placeholder="Correct medical term (e.g. subcarinal)" />
            <select id="teachPackSelect" data-testid="oosai-teach-pack"></select>
            <div class="row">
              <button class="primary" id="btnTeachSubmit" data-testid="oosai-teach-submit" type="button">Submit to Queue</button>
              <button class="ghost" id="btnTeachCancel" type="button">Cancel</button>
            </div>
            <div id="teachDrawerMsg" class="teach-msg" data-testid="oosai-teach-msg"></div>
          </div>
          <div id="panelExtractionTray" class="ext-tray hidden" data-testid="oosai-extraction-tray">
            <button
              type="button"
              class="ext-toggle"
              id="btnExtTrayToggle"
              data-testid="oosai-extraction-tray-toggle"
              aria-expanded="true"
            >
              <span id="extTrayTitle">Extracted Medical Terms (0)</span>
              <span class="ext-chevron" id="extTrayChevron">&#9660;</span>
            </button>
            <div class="ext-body" id="extTrayBody">
              <div class="ext-list" id="extEntityList"></div>
              <div class="ext-actions">
                <button class="ghost" id="btnExtCopyJson" data-testid="oosai-copy-json" type="button">Copy Structured JSON</button>
                <button class="ghost" id="btnExtCopyBullets" data-testid="oosai-copy-bullets" type="button">Copy Clinical Bullets</button>
              </div>
            </div>
          </div>
          <div class="meter-wrap"><div class="meter-bar" id="panelMeter"></div></div>
          <div class="row">
            <button class="primary" id="btnPanelMic" data-testid="oosai-panel-mic-btn" type="button">&#127908; Dictate</button>
            <button class="warn hidden" id="btnPanelPause" type="button">&#10074;&#10074; Pause</button>
            <button class="success" id="btnPanelInsert" data-testid="oosai-panel-insert" type="button">Insert into field</button>
            <button class="ghost" id="btnPanelCopy" data-testid="oosai-panel-copy" type="button">Copy</button>
            <button class="ghost" id="btnPanelTeach" data-testid="oosai-panel-teach-btn" type="button">+ Teach</button>
            <button class="ghost" id="btnPanelClear" type="button">Clear</button>
            <button class="ghost hidden" id="btnPanelSmartFill" type="button">&#10024; Smart Fill</button>
          </div>
          <div class="row-between">
            <span class="hint" id="panelStatus">Draft stays local only — clears after insert or close.</span>
          </div>
        </div>
      </div>

      <!-- Optional OneHealth OP Smart Fill Drawer (ONLY shown on OneHealth OP forms) -->
      <div class="card" id="smartFillDrawer" data-testid="oosai-smart-fill-drawer">
        <div class="card-head">
          <div class="card-title">
            <span class="dot ready" id="sfDot"></span>
            <span>OneHealth Smart Fill</span>
          </div>
          <button class="icon-close" id="btnCloseSf" type="button" title="Close Smart Fill">&times;</button>
        </div>
        <div class="card-body">
          <div class="row">
            <button class="primary" id="btnSfStart" data-cmd="start" type="button">&#9679; Start</button>
            <button class="warn" id="btnSfPause" data-cmd="pause" type="button" disabled>&#10074;&#10074; Pause</button>
            <button class="primary" id="btnSfResume" data-cmd="resume" type="button" disabled>&#9654; Resume</button>
            <button class="ghost" id="btnSfRestart" data-cmd="restart" type="button" disabled>&#8634; Restart</button>
            <button class="danger" id="btnSfStop" data-cmd="stop" type="button" disabled>&#9632; Stop &amp; Fill</button>
            <button class="ghost" id="btnSfHandsFree" type="button">Hands-Free: OFF</button>
          </div>
          <div class="row-between">
            <label class="file-label" title="Transcribe local WAV audio via in-browser WASM Whisper">
              <input type="file" id="wavInput" accept=".wav,audio/wav" style="display:none;" />
              &#127908; Dictaphone WAV
            </label>
            <span class="hint" id="sfFormMeta">OP Form ready</span>
          </div>
          <div class="meter-wrap"><div class="meter-bar" id="sfMeter"></div></div>
          <div class="status-line" id="sfStatusLine">Ready &mdash; Dictate clinical consultation and click Stop &amp; Fill.</div>

          <div class="review" id="reviewBox">
            <div class="section-lbl">Local Transcript</div>
            <div class="transcript" id="transcriptBox"></div>

            <div class="section-lbl">Auto-Filled Sections (No Auto-Submit)</div>
            <div class="chips" id="filledChips"></div>

            <div id="removedWrap" style="display:none;">
              <div class="section-lbl">Applied Voice Removals</div>
              <div class="chips" id="removedChips"></div>
            </div>

            <div id="unmatchedWrap" style="display:none;">
              <div class="section-lbl">Unmatched Master Items (Review Required)</div>
              <div class="chips" id="unmatchedChips"></div>
            </div>

            <div id="skippedWrap" style="display:none;">
              <div class="section-lbl">Skipped (Not on This Form)</div>
              <div class="chips" id="skippedChips"></div>
            </div>

            <div class="row" style="margin-top:4px;">
              <button class="danger" id="btnUndo" style="flex:1;" type="button" disabled>&#8617; 1-Click Undo Fill</button>
              <button class="ghost" id="btnClearReview" type="button">Dismiss</button>
            </div>
            <div class="hint" style="text-align:center;">Review &amp; click Submit manually &mdash; never auto-submits.</div>
          </div>
        </div>
      </div>

      <!-- Visible Floating Pill Error Banner (shown on stt_error / stop failure) -->
      <div class="error-banner hidden" id="pillErrorBanner" data-testid="oosai-pill-error-banner" role="alert">
        <span class="error-banner-text" id="pillErrorText"></span>
        <span class="error-banner-actions">
          <button class="danger err-btn" id="btnPillErrorSettings" data-testid="oosai-error-open-settings" type="button">Open Settings</button>
          <button class="ghost err-btn" id="btnPillErrorDismiss" data-testid="oosai-error-dismiss" type="button">&times;</button>
        </span>
      </div>

      <!-- Voice Typing Quick-Fix Suggestion Chip (auto-dismiss 8s, never steals focus) -->
      <div class="quickfix-chip" id="quickFixChip" data-testid="oosai-quickfix-chip">
        <span class="quickfix-lasa hidden" id="quickFixLasa">LASA</span>
        <span class="quickfix-text" id="quickFixText"></span>
        <button class="success qf-btn" id="btnQuickFixApply" data-testid="oosai-quickfix-apply" type="button">Apply</button>
        <button class="ghost qf-btn" id="btnQuickFixDismiss" data-testid="oosai-quickfix-dismiss" type="button">&times;</button>
      </div>

      <!-- Specialty Override Popover Menu -->
      <div class="spec-menu" id="specialtyMenu" data-testid="oosai-specialty-menu"></div>

      <!-- Doctor Profile Switcher Popover Menu -->
      <div class="profile-menu" id="profileMenu" data-testid="oosai-profile-menu">
        <div class="row-between">
          <span class="section-lbl">Doctor Profile (Roaming)</span>
          <button class="icon-close" id="btnCloseProfileMenu" type="button" title="Close">&times;</button>
        </div>
        <div class="profile-list" id="profileList" data-testid="oosai-profile-list"></div>
        <div class="profile-subbox hidden" id="profilePinBox" data-testid="oosai-profile-pin-box">
          <span class="hint" id="profilePinLabel">Enter 4-digit PIN</span>
          <input id="profilePinInput" data-testid="oosai-profile-pin-input" type="password" inputmode="numeric" maxlength="4" placeholder="4-digit PIN" autocomplete="off" />
          <div class="row">
            <button class="primary" id="btnProfilePinUnlock" data-testid="oosai-profile-pin-unlock" type="button">Unlock</button>
            <button class="ghost" id="btnProfilePinCancel" type="button">Cancel</button>
          </div>
        </div>
        <div class="profile-subbox hidden" id="profileCreateBox" data-testid="oosai-profile-create-box">
          <span class="section-lbl">Create New Doctor Profile</span>
          <input id="profileCreateId" data-testid="oosai-profile-create-id" placeholder="Doctor ID (e.g. dr.nair)" autocomplete="off" />
          <input id="profileCreateName" data-testid="oosai-profile-create-name" placeholder="Display Name (e.g. Dr. Anita Nair)" autocomplete="off" />
          <input id="profileCreatePin" data-testid="oosai-profile-create-pin" type="password" inputmode="numeric" maxlength="4" placeholder="Optional 4-digit PIN" autocomplete="off" />
          <div class="row">
            <button class="primary" id="btnProfileCreateSubmit" data-testid="oosai-profile-create-submit" type="button">Create &amp; Switch</button>
            <button class="ghost" id="btnProfileCreateCancel" type="button">Cancel</button>
          </div>
        </div>
        <div class="row-between">
          <button class="ghost" id="btnProfileNew" data-testid="oosai-profile-new-btn" type="button">+ New Profile</button>
          <button class="ghost" id="btnProfileGuest" data-testid="oosai-profile-guest-btn" type="button">Switch to Guest</button>
        </div>
        <div class="profile-msg" id="profileMenuMsg" data-testid="oosai-profile-msg"></div>
      </div>

      <!-- Compact Floating Mic Pill (always simple for doctors!) -->
      <div class="pill-bar" id="pillBar" data-testid="oosai-mic-pill">
        <button class="mic-btn" id="btnMainMic" data-testid="oosai-mic-btn" type="button" title="Start or stop dictation (Alt+Shift+V)">
          <span class="dot ready" id="pillDot"></span>
          <span id="pillMicLabel">Dictate</span>
        </button>
        <button class="pill-icon hidden" id="btnPillPause" type="button" title="Pause or resume">&#10074;&#10074;</button>
        <button class="profile-chip" id="btnProfileChip" data-testid="oosai-profile-chip" type="button" title="Switch roaming doctor profile">Guest &#9662;</button>
        <button class="spec-badge hidden" id="btnSpecialtyBadge" data-testid="oosai-specialty-badge" type="button" title="Active specialty pack (click to override for this tab)">General</button>
        <span class="health-dot hidden" id="pillHealthDot" data-testid="oosai-pill-health-dot" title="Mic signal healthy"></span>
        <span class="live-stream-badge hidden" id="pillLiveBadge" data-testid="oosai-live-badge" title="True word-by-word in-browser streaming active">LIVE</span>
        <span class="transcribing-badge hidden" id="pillTranscribing" data-testid="oosai-pill-transcribing">Transcribing...</span>
        <span class="pill-status" id="pillStatus">Ready</span>
        <button class="pill-icon" id="btnTogglePanel" data-testid="oosai-open-panel-btn" type="button" title="Open Dictation Panel (Alt+Shift+D)">Panel</button>
        <button class="pill-icon smart hidden" id="btnToggleSmartFill" data-testid="oosai-smart-fill-btn" type="button" title="Structured OneHealth OP Form Auto-Fill">&#10024; Smart Fill</button>
        <div class="pill-meter" id="pillMeter"></div>
      </div>
    `;

    this.els = {
      pillBar: this.shadow.getElementById('pillBar'),
      pillDot: this.shadow.getElementById('pillDot'),
      btnMainMic: this.shadow.getElementById('btnMainMic'),
      pillMicLabel: this.shadow.getElementById('pillMicLabel'),
      btnPillPause: this.shadow.getElementById('btnPillPause'),
      btnProfileChip: this.shadow.getElementById('btnProfileChip'),
      profileMenu: this.shadow.getElementById('profileMenu'),
      btnCloseProfileMenu: this.shadow.getElementById('btnCloseProfileMenu'),
      profileList: this.shadow.getElementById('profileList'),
      profilePinBox: this.shadow.getElementById('profilePinBox'),
      profilePinLabel: this.shadow.getElementById('profilePinLabel'),
      profilePinInput: this.shadow.getElementById('profilePinInput'),
      btnProfilePinUnlock: this.shadow.getElementById('btnProfilePinUnlock'),
      btnProfilePinCancel: this.shadow.getElementById('btnProfilePinCancel'),
      profileCreateBox: this.shadow.getElementById('profileCreateBox'),
      profileCreateId: this.shadow.getElementById('profileCreateId'),
      profileCreateName: this.shadow.getElementById('profileCreateName'),
      profileCreatePin: this.shadow.getElementById('profileCreatePin'),
      btnProfileCreateSubmit: this.shadow.getElementById('btnProfileCreateSubmit'),
      btnProfileCreateCancel: this.shadow.getElementById('btnProfileCreateCancel'),
      btnProfileNew: this.shadow.getElementById('btnProfileNew'),
      btnProfileGuest: this.shadow.getElementById('btnProfileGuest'),
      profileMenuMsg: this.shadow.getElementById('profileMenuMsg'),
      btnSpecialtyBadge: this.shadow.getElementById('btnSpecialtyBadge'),
      specialtyMenu: this.shadow.getElementById('specialtyMenu'),
      pillErrorBanner: this.shadow.getElementById('pillErrorBanner'),
      pillErrorText: this.shadow.getElementById('pillErrorText'),
      btnPillErrorSettings: this.shadow.getElementById('btnPillErrorSettings'),
      btnPillErrorDismiss: this.shadow.getElementById('btnPillErrorDismiss'),
      pillLiveBadge: this.shadow.getElementById('pillLiveBadge'),
      pillHealthDot: this.shadow.getElementById('pillHealthDot'),
      pillTranscribing: this.shadow.getElementById('pillTranscribing'),
      glassAnchorWrap: this.shadow.getElementById('glassAnchorWrap'),
      glassPreviewStrip: this.shadow.getElementById('glassPreviewStrip'),
      glassHealthDot: this.shadow.getElementById('glassHealthDot'),
      glassHealthHint: this.shadow.getElementById('glassHealthHint'),
      glassAudioBar: this.shadow.getElementById('glassAudioBar'),
      glassPolishingBadge: this.shadow.getElementById('glassPolishingBadge'),
      glassPreviewText: this.shadow.getElementById('glassPreviewText'),
      amberChipBar: this.shadow.getElementById('amberChipBar'),
      panelAmberChipBar: this.shadow.getElementById('panelAmberChipBar'),
      quickFixChip: this.shadow.getElementById('quickFixChip'),
      quickFixLasa: this.shadow.getElementById('quickFixLasa'),
      quickFixText: this.shadow.getElementById('quickFixText'),
      btnQuickFixApply: this.shadow.getElementById('btnQuickFixApply'),
      btnQuickFixDismiss: this.shadow.getElementById('btnQuickFixDismiss'),
      pillStatus: this.shadow.getElementById('pillStatus'),
      btnTogglePanel: this.shadow.getElementById('btnTogglePanel'),
      btnToggleSmartFill: this.shadow.getElementById('btnToggleSmartFill'),
      pillMeter: this.shadow.getElementById('pillMeter'),

      dictationPanel: this.shadow.getElementById('dictationPanel'),
      panelDot: this.shadow.getElementById('panelDot'),
      panelTranscribing: this.shadow.getElementById('panelTranscribing'),
      panelCorrectedBadge: this.shadow.getElementById('panelCorrectedBadge'),
      btnClosePanel: this.shadow.getElementById('btnClosePanel'),
      panelErrorBanner: this.shadow.getElementById('panelErrorBanner'),
      panelErrorText: this.shadow.getElementById('panelErrorText'),
      btnPanelErrorSettings: this.shadow.getElementById('btnPanelErrorSettings'),
      btnPanelErrorDismiss: this.shadow.getElementById('btnPanelErrorDismiss'),
      panelTextarea: this.shadow.getElementById('panelTextarea'),
      panelSuggestionsBox: this.shadow.getElementById('panelSuggestionsBox'),
      panelRememberChip: this.shadow.getElementById('panelRememberChip'),
      panelRememberText: this.shadow.getElementById('panelRememberText'),
      btnRememberSaveMe: this.shadow.getElementById('btnRememberSaveMe'),
      btnRememberHospital: this.shadow.getElementById('btnRememberHospital'),
      btnRememberDismiss: this.shadow.getElementById('btnRememberDismiss'),
      panelTeachDrawer: this.shadow.getElementById('panelTeachDrawer'),
      teachFromInput: this.shadow.getElementById('teachFromInput'),
      teachToInput: this.shadow.getElementById('teachToInput'),
      teachPackSelect: this.shadow.getElementById('teachPackSelect'),
      btnTeachSubmit: this.shadow.getElementById('btnTeachSubmit'),
      btnTeachCancel: this.shadow.getElementById('btnTeachCancel'),
      teachDrawerMsg: this.shadow.getElementById('teachDrawerMsg'),
      panelExtractionTray: this.shadow.getElementById('panelExtractionTray'),
      btnExtTrayToggle: this.shadow.getElementById('btnExtTrayToggle'),
      extTrayTitle: this.shadow.getElementById('extTrayTitle'),
      extTrayChevron: this.shadow.getElementById('extTrayChevron'),
      extTrayBody: this.shadow.getElementById('extTrayBody'),
      extEntityList: this.shadow.getElementById('extEntityList'),
      btnExtCopyJson: this.shadow.getElementById('btnExtCopyJson'),
      btnExtCopyBullets: this.shadow.getElementById('btnExtCopyBullets'),
      panelMeter: this.shadow.getElementById('panelMeter'),
      btnPanelMic: this.shadow.getElementById('btnPanelMic'),
      btnPanelPause: this.shadow.getElementById('btnPanelPause'),
      btnPanelInsert: this.shadow.getElementById('btnPanelInsert'),
      btnPanelCopy: this.shadow.getElementById('btnPanelCopy'),
      btnPanelTeach: this.shadow.getElementById('btnPanelTeach'),
      btnPanelClear: this.shadow.getElementById('btnPanelClear'),
      btnPanelSmartFill: this.shadow.getElementById('btnPanelSmartFill'),
      panelStatus: this.shadow.getElementById('panelStatus'),

      smartFillDrawer: this.shadow.getElementById('smartFillDrawer'),
      sfDot: this.shadow.getElementById('sfDot'),
      btnCloseSf: this.shadow.getElementById('btnCloseSf'),
      btnSfStart: this.shadow.getElementById('btnSfStart'),
      btnSfPause: this.shadow.getElementById('btnSfPause'),
      btnSfResume: this.shadow.getElementById('btnSfResume'),
      btnSfRestart: this.shadow.getElementById('btnSfRestart'),
      btnSfStop: this.shadow.getElementById('btnSfStop'),
      btnSfHandsFree: this.shadow.getElementById('btnSfHandsFree'),
      wavInput: this.shadow.getElementById('wavInput'),
      sfFormMeta: this.shadow.getElementById('sfFormMeta'),
      sfMeter: this.shadow.getElementById('sfMeter'),
      sfStatusLine: this.shadow.getElementById('sfStatusLine'),
      reviewBox: this.shadow.getElementById('reviewBox'),
      transcriptBox: this.shadow.getElementById('transcriptBox'),
      filledChips: this.shadow.getElementById('filledChips'),
      removedWrap: this.shadow.getElementById('removedWrap'),
      removedChips: this.shadow.getElementById('removedChips'),
      unmatchedWrap: this.shadow.getElementById('unmatchedWrap'),
      unmatchedChips: this.shadow.getElementById('unmatchedChips'),
      skippedWrap: this.shadow.getElementById('skippedWrap'),
      skippedChips: this.shadow.getElementById('skippedChips'),
      btnUndo: this.shadow.getElementById('btnUndo'),
      btnClearReview: this.shadow.getElementById('btnClearReview'),
    };

    // Prevent floating pill controls & panel mic/action buttons from stealing caret focus!
    for (const btn of [
      this.els.btnMainMic,
      this.els.btnPillPause,
      this.els.btnProfileChip,
      this.els.btnSpecialtyBadge,
      this.els.btnPillErrorSettings,
      this.els.btnPillErrorDismiss,
      this.els.btnPanelErrorSettings,
      this.els.btnPanelErrorDismiss,
      this.els.btnQuickFixApply,
      this.els.btnQuickFixDismiss,
      this.els.btnTogglePanel,
      this.els.btnToggleSmartFill,
      this.els.btnPanelMic,
      this.els.btnPanelPause,
      this.els.btnPanelInsert,
    ]) {
      btn.addEventListener('mousedown', (e) => e.preventDefault());
    }

    for (const box of [this.els.glassPreviewStrip, this.els.amberChipBar, this.els.panelAmberChipBar]) {
      if (box) box.addEventListener('mousedown', (e) => e.preventDefault());
    }

    // Main pill interactions
    this.els.btnMainMic.onclick = () => this.callbacks.onMainMicClick?.();
    this.els.btnPillPause.onclick = () => this.callbacks.onPauseResumeToggle?.();
    this.els.btnProfileChip.onclick = () => this._toggleProfileMenu();
    this.els.btnCloseProfileMenu.onclick = () => this.closeProfileMenu();
    this.els.btnProfileNew.onclick = () => this._showProfileCreateBox();
    this.els.btnProfileCreateCancel.onclick = () => {
      this.els.profileCreateBox.classList.add('hidden');
      this._setProfileMenuMsg('');
    };
    this.els.btnProfileCreateSubmit.onclick = () => this._submitCreateProfile();
    this.els.btnProfilePinCancel.onclick = () => {
      this.pendingPinProfile = null;
      this.els.profilePinBox.classList.add('hidden');
      this.els.profilePinInput.value = '';
      this._setProfileMenuMsg('');
    };
    this.els.btnProfilePinUnlock.onclick = () => this._submitProfilePin();
    this.els.profilePinInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        this._submitProfilePin();
      }
    });
    this.els.btnProfileGuest.onclick = () => this._selectDoctorProfile({ guest: true });
    this.els.btnPillErrorSettings.onclick = () => this.callbacks.onOpenSettings?.();
    this.els.btnPanelErrorSettings.onclick = () => this.callbacks.onOpenSettings?.();
    this.els.btnPillErrorDismiss.onclick = () => this.clearErrorBanner();
    this.els.btnPanelErrorDismiss.onclick = () => this.clearErrorBanner();
    this.els.btnRememberSaveMe.onclick = () => {
      const cand = this.activeRememberCandidate;
      this.hideRememberChip();
      if (cand) this.callbacks.onRememberSaveForMe?.(cand);
    };
    this.els.btnRememberHospital.onclick = () => {
      const cand = this.activeRememberCandidate;
      this.hideRememberChip();
      if (cand) this.callbacks.onRememberSubmitHospital?.(cand);
    };
    this.els.btnRememberDismiss.onclick = () => {
      const cand = this.activeRememberCandidate;
      this.hideRememberChip();
      if (cand) this.callbacks.onRememberDismiss?.(cand);
    };
    this.els.btnSpecialtyBadge.onclick = () => this._toggleSpecialtyMenu();
    this.els.btnQuickFixApply.onclick = () => {
      const sug = this.activeQuickFix;
      this.hideQuickFixChip();
      if (sug) this.callbacks.onQuickFixApply?.(sug);
    };
    this.els.btnQuickFixDismiss.onclick = () => this.hideQuickFixChip();
    this.els.btnTogglePanel.onclick = () => {
      if (typeof this.callbacks.onTogglePanel === 'function') {
        this.callbacks.onTogglePanel();
      } else {
        this.togglePanel();
      }
    };
    this.els.btnToggleSmartFill.onclick = () => this.toggleSmartFillDrawer();

    // Dictation Panel interactions
    this.els.btnClosePanel.onclick = () => this.closePanel({ clearDraft: true });
    this.els.btnPanelMic.onclick = () => this.callbacks.onPanelMicToggle?.();
    this.els.btnPanelPause.onclick = () => this.callbacks.onPauseResumeToggle?.();
    this.els.btnPanelInsert.onclick = () => this.callbacks.onPanelInsert?.(this.getPanelText());
    this.els.btnPanelCopy.onclick = () => this.callbacks.onPanelCopy?.(this.getPanelText());
    this.els.btnPanelTeach.onclick = () => {
      const ta = this.els.panelTextarea;
      const selected =
        ta && ta.selectionEnd > ta.selectionStart
          ? ta.value.slice(ta.selectionStart, ta.selectionEnd).trim()
          : '';
      this.openTeachDrawer({ from: selected, to: '' });
    };
    this.els.btnTeachCancel.onclick = () => this.closeTeachDrawer();
    this.els.btnTeachSubmit.onclick = () => this._submitTeachDrawer();
    this.els.btnExtTrayToggle.onclick = () => {
      this.extractionTrayOpen = !this.extractionTrayOpen;
      this._renderPanelExtraction();
    };
    this.els.btnExtCopyJson.onclick = () => this.callbacks.onCopyExtractedJson?.(this.panelExtraction);
    this.els.btnExtCopyBullets.onclick = () => this.callbacks.onCopyExtractedBullets?.(this.panelExtraction);
    this.els.btnPanelClear.onclick = () => {
      this.setPanelText('');
      this.clearPanelTerminologyHints();
      this.clearPanelExtraction();
      this.setPanelStatus('Draft cleared.');
      this.callbacks.onPanelClear?.();
    };
    this.els.btnPanelSmartFill.onclick = () => this.callbacks.onPanelSmartFill?.(this.getPanelText());
    this.els.panelTextarea.addEventListener('input', () => {
      this._persistLocalDraft(this.els.panelTextarea.value);
      this.callbacks.onPanelTextEdit?.(this.els.panelTextarea.value);
    });

    // Restore any in-tab session draft cleanly
    const restoredDraft = this._readLocalDraft();
    if (restoredDraft) {
      this.els.panelTextarea.value = restoredDraft;
    }

    // OneHealth Smart Fill Drawer interactions
    this.els.btnCloseSf.onclick = () => this.setSmartFillOpen(false);
    this.els.btnSfStart.onclick = () => this.callbacks.onSmartFillCommand?.('start');
    this.els.btnSfPause.onclick = () => this.callbacks.onSmartFillCommand?.('pause');
    this.els.btnSfResume.onclick = () => this.callbacks.onSmartFillCommand?.('resume');
    this.els.btnSfRestart.onclick = () => this.callbacks.onSmartFillCommand?.('restart');
    this.els.btnSfStop.onclick = () => this.callbacks.onSmartFillCommand?.('stop');
    this.els.btnSfHandsFree.onclick = () => this.callbacks.onToggleHandsFree?.();
    this.els.btnUndo.onclick = () => this.callbacks.onUndo?.();
    this.els.btnClearReview.onclick = () => this.els.reviewBox.classList.remove('open');
    this.els.wavInput.onchange = async (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const buf = await file.arrayBuffer();
      this.callbacks.onWavUpload?.(buf, file.name);
      e.target.value = '';
    };

    document.body.appendChild(this.host);
    this.mounted = true;
    this.setOneHealthFormVisible(this.isOneHealthForm);
    this._renderSpecialtyState();
    this._renderDoctorProfileChip();
  }

  // ---- Live Transcription Loading / Transcribing Shimmer / Error Banner ----

  setLiveStreamingActive(active, { computeMs = null } = {}) {
    this.isLiveStreaming = Boolean(active);
    if (!this.mounted || !this.els.pillLiveBadge) return;
    if (this._polishFlashTimer) {
      clearTimeout(this._polishFlashTimer);
      this._polishFlashTimer = null;
    }
    this.els.pillLiveBadge.classList.remove('polished');
    this.els.pillLiveBadge.classList.toggle('hidden', !this.isLiveStreaming);
    if (this.isLiveStreaming) {
      this.els.pillLiveBadge.textContent =
        Number.isFinite(Number(computeMs)) && Number(computeMs) > 0
          ? `LIVE ${Math.round(Number(computeMs))}ms`
          : 'LIVE';
    }
  }

  setLiveStreamingPreview(previewText, computeMs = null) {
    if (!this.mounted) return;
    this.setLiveStreamingActive(true, { computeMs });
    const clean = String(previewText || '').trim();
    if (!clean) return;
    const clipped = clean.length > 34 ? `\u2026${clean.slice(clean.length - 33)}` : clean;
    this.els.pillStatus.textContent = clipped;
  }

  flashPolishedBadge(durationMs = 1400) {
    if (!this.mounted || !this.els.pillLiveBadge) return;
    if (this._polishFlashTimer) clearTimeout(this._polishFlashTimer);
    this.els.pillLiveBadge.classList.remove('hidden');
    this.els.pillLiveBadge.classList.add('polished');
    this.els.pillLiveBadge.textContent = 'POLISHED';
    this._polishFlashTimer = setTimeout(() => {
      this._polishFlashTimer = null;
      if (!this.mounted || !this.els.pillLiveBadge) return;
      this.els.pillLiveBadge.classList.remove('polished');
      if (this.isLiveStreaming) {
        this.els.pillLiveBadge.textContent = 'LIVE';
      } else {
        this.els.pillLiveBadge.classList.add('hidden');
      }
    }, durationMs);
  }

  setTranscribing(active, mode = this.activeMode) {
    this.isTranscribing = Boolean(active);
    if (!this.mounted) return;
    if (this.els.pillTranscribing) {
      this.els.pillTranscribing.classList.toggle('hidden', !this.isTranscribing);
    }
    if (this.els.panelTranscribing) {
      const showOnPanel = this.isTranscribing && (mode === 'dictation-panel' || this.panelOpen);
      this.els.panelTranscribing.classList.toggle('hidden', !showOnPanel);
    }
  }

  setSttLoading({ pct, phase = 'loading', modelId = '' } = {}) {
    if (!this.mounted) return;
    this.clearErrorBanner();
    const hasPct = typeof pct === 'number' && Number.isFinite(pct);
    const rounded = hasPct ? Math.max(0, Math.min(100, Math.round(pct))) : null;
    const label =
      rounded !== null
        ? `Loading local model (${rounded}%)...`
        : phase === 'downloading'
          ? 'Downloading local model...'
          : 'Loading local model...';
    this.els.pillStatus.textContent = label;
    if (this.panelOpen || this.activeMode === 'dictation-panel') {
      this.els.panelStatus.textContent = label;
    }
    if (this.activeMode === 'smart-fill' && this.els.sfStatusLine) {
      this.els.sfStatusLine.textContent = label;
    }
    void modelId;
  }

  setSttReady({ degradedReason = null, streaming = false } = {}) {
    if (!this.mounted) return;
    this.clearErrorBanner();
    if (streaming) {
      this.setLiveStreamingActive(true);
    }
    const note = degradedReason === 'webgpu-too-slow' ? 'Listening (CPU fallback)...' : '';
    if (this.liveState === 'RECORDING') {
      const lbl =
        note ||
        (this.activeMode === 'dictation-panel'
          ? streaming ? 'Live streaming (Panel)...' : 'Listening (Panel)...'
          : this.activeMode === 'smart-fill'
            ? 'Listening (Smart Fill)...'
            : streaming ? 'Live streaming...' : 'Listening...');
      this.els.pillStatus.textContent = lbl;
      if (this.activeMode === 'dictation-panel' || this.panelOpen) {
        this.els.panelStatus.textContent = lbl;
      }
      if (this.activeMode === 'smart-fill' && this.els.sfStatusLine) {
        this.els.sfStatusLine.textContent = lbl;
      }
    }
  }

  showErrorBanner(message, { showOpenSettings = true, mode = this.activeMode } = {}) {
    const clean = String(message || 'Local speech transcription failed.').trim();
    this.setTranscribing(false);
    if (!this.mounted) return;
    if (this.els.pillErrorBanner && this.els.pillErrorText) {
      this.els.pillErrorText.textContent = clean;
      this.els.pillErrorBanner.classList.remove('hidden');
      if (this.els.btnPillErrorSettings) {
        this.els.btnPillErrorSettings.classList.toggle('hidden', !showOpenSettings);
      }
    }
    if (this.els.panelErrorBanner && this.els.panelErrorText) {
      if (this.panelOpen || mode === 'dictation-panel') {
        this.els.panelErrorText.textContent = clean;
        this.els.panelErrorBanner.classList.remove('hidden');
        if (this.els.btnPanelErrorSettings) {
          this.els.btnPanelErrorSettings.classList.toggle('hidden', !showOpenSettings);
        }
      }
    }
    if (this.els.pillStatus) this.els.pillStatus.textContent = clean;
    if ((this.panelOpen || mode === 'dictation-panel') && this.els.panelStatus) {
      this.els.panelStatus.textContent = clean;
    }
    if (mode === 'smart-fill' && this.els.sfStatusLine) {
      this.els.sfStatusLine.textContent = clean;
    }
  }

  clearErrorBanner() {
    if (!this.mounted) return;
    if (this.els.pillErrorBanner) this.els.pillErrorBanner.classList.add('hidden');
    if (this.els.panelErrorBanner) this.els.panelErrorBanner.classList.add('hidden');
  }

  // ---- Doctor Profile Switcher (Roaming Personal Pronunciation Dictionary) ----

  setDoctorProfileState(profile = null) {
    if (!profile || profile.isGuest || !profile.profileId) {
      this.doctorProfile = {
        isGuest: true,
        profileId: '',
        displayName: 'Guest',
        ruleCount: 0,
        allowSelfService: profile?.allowSelfService !== false,
      };
    } else {
      this.doctorProfile = {
        isGuest: false,
        profileId: String(profile.profileId),
        displayName: String(profile.displayName || profile.profileId),
        specialtyPack: String(profile.specialtyPack || ''),
        hasPin: Boolean(profile.hasPin),
        termsVersion: Number(profile.termsVersion || 1),
        ruleCount: Number(profile.ruleCount || 0),
        allowSelfService: profile.allowSelfService !== false,
      };
    }
    this._renderDoctorProfileChip();
  }

  _renderDoctorProfileChip() {
    if (!this.mounted || !this.els.btnProfileChip) return;
    const isGuest = this.doctorProfile.isGuest || !this.doctorProfile.profileId;
    const label = isGuest ? 'Guest' : this.doctorProfile.displayName || this.doctorProfile.profileId;
    this.els.btnProfileChip.textContent = `${label} \u25BE`;
    this.els.btnProfileChip.classList.toggle('active-profile', !isGuest);
    this.els.btnProfileChip.title = isGuest
      ? 'Guest mode (workstation-only). Click to switch to a roaming Doctor Profile.'
      : `Active Doctor Profile: ${label} (${this.doctorProfile.ruleCount || 0} personal rule(s)). Click to switch.`;
  }

  _setProfileMenuMsg(text, isErr = false) {
    if (!this.mounted || !this.els.profileMenuMsg) return;
    this.els.profileMenuMsg.textContent = text || '';
    this.els.profileMenuMsg.className = isErr ? 'profile-msg err' : 'profile-msg';
  }

  closeProfileMenu() {
    this.pendingPinProfile = null;
    if (!this.mounted || !this.els.profileMenu) return;
    this.els.profileMenu.classList.remove('open');
    this.els.profilePinBox?.classList.add('hidden');
    this.els.profileCreateBox?.classList.add('hidden');
  }

  async _toggleProfileMenu() {
    if (!this.mounted || !this.els.profileMenu) return;
    if (this.els.profileMenu.classList.contains('open')) {
      this.closeProfileMenu();
      return;
    }
    this.els.specialtyMenu?.classList.remove('open');
    this.els.profilePinBox.classList.add('hidden');
    this.els.profileCreateBox.classList.add('hidden');
    this._setProfileMenuMsg('Loading profiles...');
    this.els.profileList.innerHTML = '';
    this.els.profileMenu.classList.add('open');

    const res = await this.callbacks.onListDoctorProfiles?.();
    if (!res) {
      this._setProfileMenuMsg('Profile service unavailable.', true);
      return;
    }
    const allowSelfService = res.allowSelfService !== false;
    this.doctorProfile.allowSelfService = allowSelfService;
    this.els.btnProfileNew.classList.toggle('hidden', !allowSelfService);
    this.els.btnProfileGuest.classList.toggle('hidden', Boolean(this.doctorProfile.isGuest));
    this.profileListCache = Array.isArray(res.profiles) ? res.profiles : [];
    this._renderProfileList();
    if (res.offline) {
      this._setProfileMenuMsg('Offline — showing cached profiles.', false);
    } else if (!res.ok) {
      this._setProfileMenuMsg(res.error || 'Could not fetch profiles.', true);
    } else {
      this._setProfileMenuMsg('');
    }
  }

  _renderProfileList() {
    if (!this.mounted || !this.els.profileList) return;
    if (this.profileListCache.length === 0) {
      this.els.profileList.innerHTML =
        '<div class="hint">No doctor profiles yet. Click "+ New Profile" to create yours.</div>';
      return;
    }
    this.els.profileList.innerHTML = this.profileListCache
      .map((p) => {
        const isSelected = !this.doctorProfile.isGuest && p.profileId === this.doctorProfile.profileId;
        const lock = p.hasPin ? '&#128274; ' : '';
        const rulesMeta = `${Number(p.ruleCount || 0)} rules`;
        return (
          `<button type="button" class="profile-item-btn ${isSelected ? 'selected' : ''}" data-prof-id="${escHtml(p.profileId)}">` +
          `<span>${lock}${escHtml(p.displayName || p.profileId)}</span>` +
          `<span class="profile-item-meta">${escHtml(rulesMeta)}</span>` +
          `</button>`
        );
      })
      .join('');

    this.els.profileList.querySelectorAll('button[data-prof-id]').forEach((btn) => {
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.onclick = () => {
        const pid = btn.getAttribute('data-prof-id');
        const item = this.profileListCache.find((x) => x.profileId === pid);
        if (!item) return;
        if (item.hasPin) {
          this.pendingPinProfile = item;
          this.els.profileCreateBox.classList.add('hidden');
          this.els.profilePinLabel.textContent = `Enter 4-digit PIN for ${item.displayName || item.profileId}`;
          this.els.profilePinInput.value = '';
          this.els.profilePinBox.classList.remove('hidden');
          this._setProfileMenuMsg('');
          this.els.profilePinInput.focus();
          return;
        }
        this._selectDoctorProfile({ profileId: item.profileId });
      };
    });
  }

  _showProfileCreateBox() {
    this.pendingPinProfile = null;
    this.els.profilePinBox.classList.add('hidden');
    this.els.profileCreateId.value = '';
    this.els.profileCreateName.value = '';
    this.els.profileCreatePin.value = '';
    this.els.profileCreateBox.classList.remove('hidden');
    this._setProfileMenuMsg('');
    this.els.profileCreateId.focus();
  }

  async _submitProfilePin() {
    if (!this.pendingPinProfile) return;
    const pin = String(this.els.profilePinInput.value || '').trim();
    if (!/^\d{4}$/.test(pin)) {
      this._setProfileMenuMsg('Enter a valid 4-digit PIN.', true);
      return;
    }
    await this._selectDoctorProfile({ profileId: this.pendingPinProfile.profileId, pin });
  }

  async _submitCreateProfile() {
    const profileId = String(this.els.profileCreateId.value || '').trim().toLowerCase();
    const displayName = String(this.els.profileCreateName.value || '').trim();
    const pin = String(this.els.profileCreatePin.value || '').trim();
    if (!/^[a-z0-9._-]{2,48}$/.test(profileId)) {
      this._setProfileMenuMsg('Doctor ID: 2-48 chars (letters, digits, ., _, -).', true);
      return;
    }
    if (!displayName) {
      this._setProfileMenuMsg('Display Name is required.', true);
      return;
    }
    if (pin && !/^\d{4}$/.test(pin)) {
      this._setProfileMenuMsg('PIN must be exactly 4 digits (or leave blank).', true);
      return;
    }
    await this._selectDoctorProfile({
      profileId,
      displayName,
      ...(pin ? { pin } : {}),
      createIfMissing: true,
    });
  }

  async _selectDoctorProfile(payload) {
    this._setProfileMenuMsg('Switching profile...');
    const res = await this.callbacks.onSelectDoctorProfile?.(payload);
    if (!res?.ok) {
      this._setProfileMenuMsg(res?.error || 'Could not switch profile.', true);
      return;
    }
    this.setDoctorProfileState(res.profile || { isGuest: true });
    this.closeProfileMenu();
    this.setStatus(
      res.guest || res.profile?.isGuest
        ? 'Guest mode active'
        : `${res.profile?.displayName || res.profile?.profileId} (${(res.rules || []).length} rules)`
    );
  }

  // ---- Inline "Fix & Remember for Me" Chip in Dictation Panel ----

  showRememberChip({ from, to, profileName = '' } = {}) {
    if (!this.mounted || !this.els.panelRememberChip || !from || !to) return;
    this.activeRememberCandidate = { from, to };
    const who =
      profileName ||
      (!this.doctorProfile.isGuest && this.doctorProfile.displayName) ||
      'Guest';
    this.els.panelRememberText.textContent = `Remember "${from}" \u2192 "${to}" for ${who}?`;
    this.els.panelRememberChip.classList.remove('hidden');
  }

  hideRememberChip() {
    this.activeRememberCandidate = null;
    if (this.mounted && this.els.panelRememberChip) {
      this.els.panelRememberChip.classList.add('hidden');
    }
  }

  setTerminologySpecialtyState({ mode = 'OFF', primaryPack = 'general-medicine', displayName = 'General Medicine', overridden = false, packs = [] } = {}) {
    this.terminologyMode = mode || 'OFF';
    this.activeSpecialtyKey = primaryPack || 'general-medicine';
    this.activeSpecialtyName = displayName || primaryPack || 'General Medicine';
    this.specialtyOverridden = Boolean(overridden);
    if (Array.isArray(packs) && packs.length > 0) {
      this.specialtyPacks = packs;
    }
    this._renderSpecialtyState();
  }

  _renderSpecialtyState() {
    if (!this.mounted || !this.els.btnSpecialtyBadge) return;
    const hide = this.terminologyMode === 'OFF' || this.specialtyPacks.length === 0;
    this.els.btnSpecialtyBadge.classList.toggle('hidden', hide);
    if (hide) {
      this.els.specialtyMenu.classList.remove('open');
      return;
    }
    this.els.btnSpecialtyBadge.textContent = this.activeSpecialtyName;
    this.els.btnSpecialtyBadge.classList.toggle('overridden', this.specialtyOverridden);
    this.els.btnSpecialtyBadge.title =
      `Specialty: ${this.activeSpecialtyName} (${this.terminologyMode}${this.specialtyOverridden ? ', overridden' : ', auto-routed'}) — click to switch`;

    // Sync Teach pack dropdown options
    if (this.els.teachPackSelect) {
      const sel = this.els.teachPackSelect;
      sel.innerHTML = '';
      for (const p of this.specialtyPacks) {
        const opt = document.createElement('option');
        opt.value = p.packKey;
        opt.textContent = p.displayName || p.packKey;
        sel.appendChild(opt);
      }
      if (this.specialtyPacks.some((p) => p.packKey === this.activeSpecialtyKey)) {
        sel.value = this.activeSpecialtyKey;
      }
    }
  }

  _toggleSpecialtyMenu() {
    if (!this.mounted || !this.els.specialtyMenu) return;
    const menu = this.els.specialtyMenu;
    if (menu.classList.contains('open')) {
      menu.classList.remove('open');
      return;
    }
    const items = [{ packKey: 'auto', displayName: 'Auto (Server Routing)' }];
    for (const p of this.specialtyPacks) {
      if (p.packKey === 'hospital-masters' || p.packKey === 'custom-hospital') continue;
      items.push(p);
    }
    menu.innerHTML =
      '<div class="spec-menu-title">Specialty Pack Override</div>' +
      items
        .map((it) => {
          const isAct =
            (it.packKey === 'auto' && !this.specialtyOverridden) ||
            (this.specialtyOverridden && it.packKey === this.activeSpecialtyKey);
          return `<button type="button" class="${isAct ? 'active' : ''}" data-spec-pack="${escHtml(it.packKey)}">${escHtml(it.displayName || it.packKey)}</button>`;
        })
        .join('');
    menu.querySelectorAll('button[data-spec-pack]').forEach((btn) => {
      btn.addEventListener('mousedown', (e) => e.preventDefault());
      btn.onclick = () => {
        const key = btn.getAttribute('data-spec-pack');
        menu.classList.remove('open');
        this.callbacks.onSpecialtyOverride?.(key === 'auto' ? '' : key);
      };
    });
    menu.classList.add('open');
  }

  showQuickFixChip(suggestion, durationMs = 8000) {
    if (!this.mounted || !this.els.quickFixChip || !suggestion) return;
    this.hideQuickFixChip();
    this.activeQuickFix = suggestion;
    this.els.quickFixText.textContent = `"${suggestion.from}" \u2192 "${suggestion.to}"?`;
    this.els.quickFixLasa.classList.toggle('hidden', !suggestion.lasaFlagged);
    this.els.quickFixChip.classList.add('open');
    this.quickFixTimer = setTimeout(() => {
      this.hideQuickFixChip();
    }, durationMs);
  }

  hideQuickFixChip() {
    if (this.quickFixTimer) {
      clearTimeout(this.quickFixTimer);
      this.quickFixTimer = null;
    }
    this.activeQuickFix = null;
    if (this.mounted && this.els.quickFixChip) {
      this.els.quickFixChip.classList.remove('open');
    }
  }

  updatePanelTerminologyFeedback({ autoApplied = [], suggestions = [] } = {}) {
    if (Array.isArray(autoApplied) && autoApplied.length > 0) {
      this.panelAutoApplied = this.panelAutoApplied.concat(autoApplied);
    }
    if (Array.isArray(suggestions) && suggestions.length > 0) {
      for (const s of suggestions) {
        const dup = this.panelSuggestions.some(
          (x) => x.from.toLowerCase() === s.from.toLowerCase() && x.to.toLowerCase() === s.to.toLowerCase()
        );
        if (!dup) this.panelSuggestions.push({ ...s });
      }
    }
    this._renderPanelTerminologyFeedback();
  }

  clearPanelTerminologyHints() {
    this.panelAutoApplied = [];
    this.panelSuggestions = [];
    this.closeTeachDrawer();
    this._renderPanelTerminologyFeedback();
  }

  setMedicalExtractionEnabled(enabled) {
    this.medicalExtractionEnabled = enabled !== false;
    if (!this.medicalExtractionEnabled) {
      this.clearPanelExtraction();
    } else {
      this._renderPanelExtraction();
    }
  }

  setPanelExtraction(result = {}) {
    const entities = Array.isArray(result?.entities) ? result.entities : [];
    this.panelExtraction = {
      entities,
      vitals: result?.vitals && typeof result.vitals === 'object' ? result.vitals : {},
      findings: Array.isArray(result?.findings) ? result.findings : [],
      nerEngine: String(result?.nerEngine || ''),
      latencyMs: Number(result?.latencyMs || 0),
    };
    this._renderPanelExtraction();
  }

  clearPanelExtraction() {
    this.panelExtraction = { entities: [], vitals: {}, findings: [], nerEngine: '', latencyMs: 0 };
    this._renderPanelExtraction();
  }

  _renderPanelExtraction() {
    if (!this.mounted || !this.els.panelExtractionTray) return;
    const tray = this.els.panelExtractionTray;
    const entities = this.panelExtraction?.entities || [];
    const hasPanelText = Boolean(this.getPanelText().trim());

    if (!this.medicalExtractionEnabled || (!hasPanelText && entities.length === 0)) {
      tray.classList.add('hidden');
      this.els.extEntityList.innerHTML = '';
      return;
    }

    tray.classList.remove('hidden');
    this.els.extTrayTitle.textContent = `Extracted Medical Terms (${entities.length})`;
    this.els.btnExtTrayToggle.setAttribute('aria-expanded', this.extractionTrayOpen ? 'true' : 'false');
    this.els.extTrayChevron.innerHTML = this.extractionTrayOpen ? '&#9660;' : '&#9654;';
    this.els.extTrayBody.classList.toggle('collapsed', !this.extractionTrayOpen);

    if (entities.length === 0) {
      this.els.extEntityList.innerHTML = '<div class="hint">No clinical terms detected yet.</div>';
      this.els.btnExtCopyJson.disabled = true;
      this.els.btnExtCopyBullets.disabled = true;
      return;
    }

    this.els.btnExtCopyJson.disabled = false;
    this.els.btnExtCopyBullets.disabled = false;

    const ASSERTION_LABEL = {
      AFFIRMED: 'Affirmed',
      NEGATED: 'Negated',
      UNCERTAIN: 'Uncertain',
      HISTORICAL: 'Historical',
      FAMILY: 'Family',
    };
    const ATTR_KEYS = [
      'laterality',
      'severity',
      'anatomy',
      'measurement',
      'strength',
      'dose',
      'frequency',
      'duration',
      'timing',
    ];

    this.els.extEntityList.innerHTML = entities
      .map((ent, idx) => {
        const assertion = String(ent?.assertion || 'AFFIRMED').toUpperCase();
        const badgeCls = ASSERTION_LABEL[assertion] ? assertion.toLowerCase() : 'affirmed';
        const badgeLbl = ASSERTION_LABEL[assertion] || 'Affirmed';
        const textCls = assertion === 'NEGATED' ? 'ext-text negated' : 'ext-text';
        const attrs = ent?.attributes && typeof ent.attributes === 'object' ? ent.attributes : {};
        const attrPills = [];
        if (attrs.allergyContext) {
          attrPills.push('<span class="ext-attr allergy">Allergy Context</span>');
        }
        for (const k of ATTR_KEYS) {
          if (attrs[k]) {
            attrPills.push(`<span class="ext-attr">${escHtml(k)}: ${escHtml(attrs[k])}</span>`);
          }
        }
        if (ent?.linkedCode?.code) {
          const lc = ent.linkedCode;
          const sys = lc.system || 'UMLS';
          const tip = `${lc.preferredName || ent.text || ''} (${sys} ${lc.code}${lc.similarity ? `, sim ${Number(lc.similarity).toFixed(2)}` : ''}) — Read-only suggestion`;
          attrPills.push(
            `<span class="ext-code" title="${escHtml(tip)}">${escHtml(sys)}: ${escHtml(lc.code)}</span>`
          );
        } else if (ent?.code) {
          const sys = ent.codeSystem || 'Code';
          const tip = `${ent.canonical || ent.text || ''} (${sys} ${ent.code}) — Clinical catalog code`;
          attrPills.push(
            `<span class="ext-code" title="${escHtml(tip)}">${escHtml(sys)}: ${escHtml(ent.code)}</span>`
          );
        }
        return (
          `<div class="ext-item" data-ext-idx="${idx}" data-assertion="${escHtml(assertion)}">` +
          `<div class="ext-item-top">` +
          `<div class="ext-item-main">` +
          `<span class="${textCls}">${escHtml(ent?.text || '')}</span>` +
          `<span class="ext-badge ${badgeCls}">${escHtml(badgeLbl)}</span>` +
          `<span class="ext-type">${escHtml(ent?.type || '')}</span>` +
          `</div>` +
          `<button class="ghost ext-teach-btn" type="button" data-ext-teach="${idx}" data-testid="oosai-entity-teach-btn">+ Teach</button>` +
          `</div>` +
          (attrPills.length > 0 ? `<div class="ext-attrs">${attrPills.join('')}</div>` : '') +
          `</div>`
        );
      })
      .join('');

    this.els.extEntityList.querySelectorAll('button[data-ext-teach]').forEach((btn) => {
      btn.onclick = () => {
        const idx = Number(btn.getAttribute('data-ext-teach'));
        const ent = this.panelExtraction?.entities?.[idx];
        if (!ent) return;
        const fromText = String(ent.text || '').trim();
        const canon = String(ent.canonical || '').trim();
        const toText = canon && canon.toLowerCase() !== fromText.toLowerCase() ? canon : '';
        this.openTeachDrawer({ from: fromText, to: toText });
        if (this.els.teachToInput && !toText) {
          this.els.teachToInput.focus();
        }
      };
    });
  }

  _renderPanelTerminologyFeedback() {
    if (!this.mounted) return;
    const badge = this.els.panelCorrectedBadge;
    if (badge) {
      const cnt = this.panelAutoApplied.length;
      badge.classList.toggle('hidden', cnt === 0);
      if (cnt > 0) {
        badge.textContent = cnt === 1 ? '1 term corrected' : `${cnt} terms corrected`;
        badge.title = this.panelAutoApplied.map((a) => `${a.from} \u2192 ${a.to}`).join('\n');
      }
    }

    const box = this.els.panelSuggestionsBox;
    if (!box) return;
    if (this.panelSuggestions.length === 0) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    box.classList.remove('hidden');
    box.innerHTML = this.panelSuggestions
      .map(
        (s, idx) =>
          `<div class="panel-sug-row" data-sug-idx="${idx}">` +
          `<span>${s.lasaFlagged ? '<span class="quickfix-lasa">LASA</span> ' : ''}<span class="panel-sug-span">${escHtml(s.from)}</span> &rarr; <strong>${escHtml(s.to)}</strong>?</span>` +
          `<span class="panel-sug-actions">` +
          `<button class="success" type="button" data-sug-accept="${idx}">Accept</button>` +
          `<button class="ghost" type="button" data-sug-ignore="${idx}">Ignore</button>` +
          `<button class="ghost" type="button" data-sug-teach="${idx}">Teach custom</button>` +
          `</span></div>`
      )
      .join('');

    box.querySelectorAll('button[data-sug-accept]').forEach((btn) => {
      btn.onclick = () => {
        const idx = Number(btn.getAttribute('data-sug-accept'));
        const item = this.panelSuggestions[idx];
        if (!item) return;
        this.panelSuggestions.splice(idx, 1);
        this._renderPanelTerminologyFeedback();
        this.callbacks.onPanelSuggestionAccept?.(item);
      };
    });
    box.querySelectorAll('button[data-sug-ignore]').forEach((btn) => {
      btn.onclick = () => {
        const idx = Number(btn.getAttribute('data-sug-ignore'));
        this.panelSuggestions.splice(idx, 1);
        this._renderPanelTerminologyFeedback();
      };
    });
    box.querySelectorAll('button[data-sug-teach]').forEach((btn) => {
      btn.onclick = () => {
        const idx = Number(btn.getAttribute('data-sug-teach'));
        const item = this.panelSuggestions[idx];
        this.openTeachDrawer({ from: item?.from || '', to: item?.to || '' });
      };
    });
  }

  openTeachDrawer({ from = '', to = '' } = {}) {
    if (!this.mounted || !this.els.panelTeachDrawer) return;
    this._renderSpecialtyState();
    this.els.teachFromInput.value = from;
    this.els.teachToInput.value = to;
    this.els.teachDrawerMsg.textContent = '';
    this.els.teachDrawerMsg.className = 'teach-msg';
    this.els.panelTeachDrawer.classList.remove('hidden');
  }

  closeTeachDrawer() {
    if (!this.mounted || !this.els.panelTeachDrawer) return;
    this.els.panelTeachDrawer.classList.add('hidden');
  }

  async _submitTeachDrawer() {
    const from = this.els.teachFromInput.value.trim();
    const to = this.els.teachToInput.value.trim();
    const specialtyPack = this.els.teachPackSelect.value || this.activeSpecialtyKey || 'general-medicine';
    const msgEl = this.els.teachDrawerMsg;
    msgEl.className = 'teach-msg';
    msgEl.textContent = 'Submitting...';
    const res = await this.callbacks.onTeachTermSubmit?.({ from, to, specialtyPack });
    if (res?.ok) {
      msgEl.className = 'teach-msg';
      msgEl.textContent = res.suppressed
        ? 'Note: this pair was previously rejected by hospital IT.'
        : 'Submitted to Hospital IT review queue.';
      this.els.teachFromInput.value = '';
      this.els.teachToInput.value = '';
    } else {
      msgEl.className = 'teach-msg err';
      msgEl.textContent = res?.error || 'Rejected by PHI firewall or server unreachable.';
    }
  }

  unmount() {
    this._detachRepositionListeners();
    if (this._amberDismissTimer) {
      clearTimeout(this._amberDismissTimer);
      this._amberDismissTimer = null;
    }
    if (this.host && document.contains(this.host)) this.host.remove();
    this.mounted = false;
  }

  // ---- v2.0 Floating Glass Preview Strip, Mic Health & 1-Click Amber Confidence Chips ----

  setLiveTypingStyle(style) {
    this.liveTypingStyle = style === 'direct-in-field' ? 'direct-in-field' : 'glass-preview';
    if (this.liveTypingStyle === 'direct-in-field') {
      this.clearGlassPreview();
    }
  }

  setGlassPreviewTarget(targetEl) {
    this.glassTargetEl = targetEl || null;
    if (this.glassPreviewVisible || this.amberItems.length > 0) {
      this.repositionGlassAnchor();
    }
  }

  updateGlassPreview({ text = '', polishing = false, targetEl = undefined } = {}) {
    if (targetEl !== undefined) {
      this.glassTargetEl = targetEl || null;
    }
    if (this.liveTypingStyle === 'direct-in-field') {
      this.clearGlassPreview();
      return;
    }
    this.glassPreviewText = String(text || '').trim();
    this.glassPolishing = Boolean(polishing);
    this.glassPreviewVisible = Boolean(this.glassPreviewText || this.glassPolishing);
    if (!this.mounted) return;

    if (this.els.glassPreviewText) {
      this.els.glassPreviewText.textContent = this.glassPreviewText || (this.glassPolishing ? 'Finalizing phrase...' : 'Listening...');
      this.els.glassPreviewText.classList.toggle('muted', !this.glassPreviewText);
    }
    if (this.els.glassPolishingBadge) {
      this.els.glassPolishingBadge.classList.toggle('hidden', !this.glassPolishing);
    }
    if (this.els.glassPreviewStrip) {
      this.els.glassPreviewStrip.classList.toggle('hidden', !this.glassPreviewVisible);
    }
    this._syncGlassAnchorVisibility();
  }

  clearGlassPreview() {
    this.glassPreviewVisible = false;
    this.glassPreviewText = '';
    this.glassPolishing = false;
    if (!this.mounted) return;
    if (this.els.glassPreviewStrip) this.els.glassPreviewStrip.classList.add('hidden');
    if (this.els.glassPolishingBadge) this.els.glassPolishingBadge.classList.add('hidden');
    if (this.els.glassPreviewText) {
      this.els.glassPreviewText.textContent = 'Listening...';
      this.els.glassPreviewText.classList.add('muted');
    }
    this._syncGlassAnchorVisibility();
  }

  setMicHealth(health = {}) {
    const rawStatus = String(health?.status || 'good').trim().toLowerCase();
    const status =
      rawStatus === 'too_quiet' || rawStatus === 'noisy' || rawStatus === 'clipping' ? rawStatus : 'good';
    this.micHealth = {
      status,
      rms: Number(health?.rms || 0),
      snrDb: Number(health?.snrDb || 0),
      clippedRatio: Number(health?.clippedRatio || 0),
    };
    if (!this.mounted) return;

    const hintText =
      status === 'too_quiet'
        ? 'Speak closer'
        : status === 'noisy'
          ? 'High clinic noise'
          : status === 'clipping'
            ? 'Mic clipping'
            : '';
    const dotTitle = hintText ? `Mic signal: ${hintText}` : 'Mic signal healthy';

    for (const dot of [this.els.glassHealthDot, this.els.pillHealthDot]) {
      if (!dot) continue;
      dot.classList.remove('too_quiet', 'noisy', 'clipping');
      if (status !== 'good') dot.classList.add(status);
      dot.title = dotTitle;
    }
    if (this.els.pillHealthDot) {
      const live = this.liveState === 'RECORDING' || this.liveState === 'PAUSED';
      this.els.pillHealthDot.classList.toggle('hidden', !live);
    }
    if (this.els.glassHealthHint) {
      this.els.glassHealthHint.textContent = hintText;
      this.els.glassHealthHint.classList.toggle('hidden', !hintText);
      this.els.glassHealthHint.classList.toggle('clipping', status === 'clipping');
    }
  }

  _normalizeAmberItem(raw, idx = 0) {
    if (!raw || typeof raw !== 'object') return null;
    const from = String(raw.from ?? raw.word ?? '').trim();
    if (!from) return null;
    const rawCands = Array.isArray(raw.candidates)
      ? raw.candidates
      : raw.to
        ? [{ brand: raw.to, generic: raw.generic || '', form: raw.form || '', score: Number(raw.score || 0.8), isLasa: Boolean(raw.isLasa || raw.lasaFlagged) }]
        : [];
    const candidates = rawCands
      .map((c) => {
        if (typeof c === 'string') return { brand: c.trim(), generic: '', form: '', score: 0.8, isLasa: false };
        const brand = String(c?.brand ?? c?.to ?? c?.label ?? '').trim();
        if (!brand) return null;
        return {
          brand,
          generic: String(c?.generic || '').trim(),
          form: String(c?.form || '').trim(),
          score: Number(c?.score || 0.8),
          isLasa: Boolean(c?.isLasa || c?.lasaFlagged),
        };
      })
      .filter(Boolean)
      .slice(0, 3);
    if (candidates.length === 0) return null;
    return {
      id: String(raw.id || `amber-${Date.now()}-${idx}-${from.toLowerCase()}`),
      from,
      start: Number.isFinite(Number(raw.start)) ? Number(raw.start) : -1,
      end: Number.isFinite(Number(raw.end)) ? Number(raw.end) : -1,
      confidence: Number.isFinite(Number(raw.confidence)) ? Number(raw.confidence) : null,
      isLasa: Boolean(raw.isLasa || raw.lasaFlagged || candidates.some((c) => c.isLasa)),
      candidates,
      targetEl: raw.targetEl || this.glassTargetEl || null,
      source: String(raw.source || 'formulary'),
    };
  }

  showAmberConfidenceChips(items = [], { targetEl = undefined, autoDismissMs = 15_000 } = {}) {
    if (targetEl !== undefined) {
      this.glassTargetEl = targetEl || null;
    }
    const normalized = [];
    const seen = new Set();
    for (let i = 0; i < (Array.isArray(items) ? items.length : 0); i++) {
      const item = this._normalizeAmberItem(items[i], i);
      if (!item) continue;
      const key = `${item.from.toLowerCase()}->${item.candidates[0]?.brand.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      normalized.push(item);
      if (normalized.length >= 4) break;
    }
    this.amberItems = normalized;
    if (this._amberDismissTimer) {
      clearTimeout(this._amberDismissTimer);
      this._amberDismissTimer = null;
    }
    this._renderAmberChipBars();
    if (this.amberItems.length > 0 && autoDismissMs > 0) {
      this._amberDismissTimer = setTimeout(() => {
        this._amberDismissTimer = null;
        this.clearAmberConfidenceChips();
      }, autoDismissMs);
    }
  }

  dismissAmberConfidenceChip(id) {
    const idx = this.amberItems.findIndex((it) => it.id === id);
    if (idx === -1) return;
    const [removed] = this.amberItems.splice(idx, 1);
    this._renderAmberChipBars();
    if (removed) this.callbacks.onAmberChipDismiss?.(removed);
  }

  clearAmberConfidenceChips() {
    if (this._amberDismissTimer) {
      clearTimeout(this._amberDismissTimer);
      this._amberDismissTimer = null;
    }
    this.amberItems = [];
    this._renderAmberChipBars();
  }

  _renderAmberChipBars() {
    if (!this.mounted) return;
    const hasItems = this.amberItems.length > 0;
    const buildHtml = () => {
      const who = !this.doctorProfile.isGuest && this.doctorProfile.displayName
        ? this.doctorProfile.displayName
        : 'me';
      const remLabel = this.amberRememberEnabled ? `\u2713 + Remember for ${who}` : `+ Remember for ${who}`;
      const rows = this.amberItems
        .map((it) => {
          const lasaBadge = it.isLasa ? '<span class="quickfix-lasa">LASA</span>' : '';
          const candsHtml = it.candidates
            .map((c, cIdx) => {
              const cleanForm = c.form ? c.form.split('/')[0].replace(/_/g, ' ').trim() : '';
              const title = [c.generic, cleanForm].filter(Boolean).join(' \u2022 ') || c.brand;
              const pillLbl = cleanForm && !c.brand.toLowerCase().includes(cleanForm.toLowerCase())
                ? `${c.brand} ${cleanForm}`
                : c.brand;
              return (
                `<button type="button" class="amber-cand-btn" data-testid="oosai-amber-candidate" ` +
                `data-amber-id="${escHtml(it.id)}" data-cand-idx="${cIdx}" title="${escHtml(title)}">${escHtml(pillLbl)}</button>`
              );
            })
            .join('');
          return (
            `<div class="amber-row" data-amber-row="${escHtml(it.id)}">` +
            `${lasaBadge}<span class="amber-from">${escHtml(it.from)} ?</span>` +
            `<span class="amber-arrow">&rarr;</span>${candsHtml}` +
            `<button type="button" class="amber-dismiss-btn" data-testid="oosai-amber-dismiss" data-amber-dismiss="${escHtml(it.id)}" title="Dismiss">&times;</button>` +
            `</div>`
          );
        })
        .join('');
      return (
        `<div class="amber-bar-head">` +
        `<span>Verify clinical term (1-click replace)</span>` +
        `<button type="button" class="amber-remember-toggle ${this.amberRememberEnabled ? 'on' : ''}" data-testid="oosai-amber-remember-toggle" data-amber-remember-toggle="1">${escHtml(remLabel)}</button>` +
        `</div>` +
        rows
      );
    };

    const wireBar = (bar) => {
      if (!bar) return;
      if (!hasItems) {
        bar.classList.add('hidden');
        bar.innerHTML = '';
        return;
      }
      bar.innerHTML = buildHtml();
      bar.classList.remove('hidden');
      bar.querySelectorAll('button').forEach((btn) => {
        btn.addEventListener('mousedown', (e) => e.preventDefault());
      });
      const toggleBtn = bar.querySelector('[data-amber-remember-toggle]');
      if (toggleBtn) {
        toggleBtn.onclick = () => {
          this.amberRememberEnabled = !this.amberRememberEnabled;
          this._renderAmberChipBars();
        };
      }
      bar.querySelectorAll('[data-amber-id][data-cand-idx]').forEach((btn) => {
        btn.onclick = () => {
          const itemId = btn.getAttribute('data-amber-id');
          const candIdx = Number(btn.getAttribute('data-cand-idx'));
          const item = this.amberItems.find((x) => x.id === itemId);
          const candidate = item?.candidates?.[candIdx];
          if (!item || !candidate) return;
          this.amberItems = this.amberItems.filter((x) => x.id !== itemId);
          this._renderAmberChipBars();
          this.callbacks.onAmberChipApply?.({
            item,
            candidate,
            rememberForMe: Boolean(this.amberRememberEnabled),
          });
        };
      });
      bar.querySelectorAll('[data-amber-dismiss]').forEach((btn) => {
        btn.onclick = () => this.dismissAmberConfidenceChip(btn.getAttribute('data-amber-dismiss'));
      });
    };

    const showOnPanel = this.panelOpen || this.activeMode === 'dictation-panel';
    if (this.els.panelAmberChipBar) {
      if (showOnPanel && hasItems) wireBar(this.els.panelAmberChipBar);
      else {
        this.els.panelAmberChipBar.classList.add('hidden');
        this.els.panelAmberChipBar.innerHTML = '';
      }
    }
    if (this.els.amberChipBar) {
      if (!showOnPanel && hasItems) wireBar(this.els.amberChipBar);
      else {
        this.els.amberChipBar.classList.add('hidden');
        this.els.amberChipBar.innerHTML = '';
      }
    }
    this._syncGlassAnchorVisibility();
  }

  _syncGlassAnchorVisibility() {
    if (!this.mounted || !this.els.glassAnchorWrap) return;
    const showFloatingAmber = this.amberItems.length > 0 && !this.panelOpen && this.activeMode !== 'dictation-panel';
    const showAnchor = this.glassPreviewVisible || showFloatingAmber;
    this.els.glassAnchorWrap.classList.toggle('hidden', !showAnchor);
    if (showAnchor) {
      this._attachRepositionListeners();
      this.repositionGlassAnchor();
    } else {
      this._detachRepositionListeners();
    }
  }

  _computeFieldViewportRect(el) {
    if (!el || typeof el.getBoundingClientRect !== 'function') return null;
    try {
      const rect = el.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) return null;
      let left = rect.left;
      let top = rect.top;
      let win = el.ownerDocument?.defaultView || null;
      let depth = 0;
      while (win && win !== window && depth < 6) {
        const frameEl = win.frameElement;
        if (!frameEl || typeof frameEl.getBoundingClientRect !== 'function') break;
        const fRect = frameEl.getBoundingClientRect();
        left += fRect.left;
        top += fRect.top;
        win = frameEl.ownerDocument?.defaultView || null;
        depth += 1;
      }
      return {
        left,
        top,
        width: rect.width,
        height: rect.height,
        right: left + rect.width,
        bottom: top + rect.height,
      };
    } catch {
      return null;
    }
  }

  repositionGlassAnchor() {
    if (!this.mounted || !this.els.glassAnchorWrap) return;
    const wrap = this.els.glassAnchorWrap;
    const vw = typeof window !== 'undefined' && window.innerWidth ? window.innerWidth : 1024;
    const vh = typeof window !== 'undefined' && window.innerHeight ? window.innerHeight : 768;
    const rect = this._computeFieldViewportRect(this.glassTargetEl);
    const estWidth = Math.min(Math.max(rect ? rect.width : 380, 320), Math.min(520, Math.max(260, vw - 24)));
    const measuredH = typeof wrap.getBoundingClientRect === 'function' ? wrap.getBoundingClientRect().height : 0;
    const estHeight = measuredH > 20 ? measuredH : this.amberItems.length > 0 ? 148 : 88;

    wrap.style.width = `${Math.round(estWidth)}px`;

    if (!rect) {
      const left = Math.max(12, Math.round((vw - estWidth) / 2));
      wrap.style.left = `${left}px`;
      wrap.style.top = `${Math.max(12, Math.round(vh - estHeight - 76))}px`;
      return;
    }

    const left = Math.max(12, Math.min(Math.round(rect.left), Math.max(12, Math.round(vw - estWidth - 12))));
    const spaceAbove = rect.top - 10;
    const spaceBelow = vh - rect.bottom - 10;
    let top;
    if (spaceAbove >= estHeight + 12 || spaceAbove >= spaceBelow) {
      top = Math.max(12, Math.round(rect.top - estHeight - 10));
    } else {
      top = Math.min(Math.max(12, Math.round(vh - estHeight - 12)), Math.round(rect.bottom + 10));
    }
    wrap.style.left = `${left}px`;
    wrap.style.top = `${top}px`;
  }

  _attachRepositionListeners() {
    if (this._repositionBound || typeof window === 'undefined') return;
    this._repositionBound = () => this.repositionGlassAnchor();
    const targets = [window];
    const targetWin = this.glassTargetEl?.ownerDocument?.defaultView;
    if (targetWin && targetWin !== window) targets.push(targetWin);
    this._repositionTargets = targets;
    for (const t of targets) {
      try {
        t.addEventListener('scroll', this._repositionBound, { capture: true, passive: true });
        t.addEventListener('resize', this._repositionBound, { passive: true });
      } catch {}
    }
  }

  _detachRepositionListeners() {
    if (!this._repositionBound) return;
    for (const t of this._repositionTargets || []) {
      try {
        t.removeEventListener('scroll', this._repositionBound, true);
        t.removeEventListener('resize', this._repositionBound);
      } catch {}
    }
    this._repositionTargets = [];
    this._repositionBound = null;
  }

  _persistLocalDraft(val) {
    try {
      if (!val) {
        sessionStorage.removeItem(DRAFT_SESSION_KEY);
        return;
      }
      if (!this.panelOpen) {
        return;
      }
      sessionStorage.setItem(DRAFT_SESSION_KEY, val);
    } catch {}
  }

  _readLocalDraft() {
    try {
      return sessionStorage.getItem(DRAFT_SESSION_KEY) || '';
    } catch {
      return '';
    }
  }

  clearLocalDraft() {
    this._persistLocalDraft('');
    if (this.mounted && this.els.panelTextarea) {
      this.els.panelTextarea.value = '';
    }
  }

  getPanelText() {
    return this.mounted && this.els.panelTextarea ? this.els.panelTextarea.value : '';
  }

  setPanelText(text) {
    const val = String(text ?? '');
    if (this.mounted && this.els.panelTextarea) {
      this.els.panelTextarea.value = val;
    }
    this._persistLocalDraft(val);
    if (!val.trim()) {
      this.clearPanelExtraction();
    }
  }

  scrollPanelToBottom() {
    if (this.mounted && this.els.panelTextarea) {
      this.els.panelTextarea.scrollTop = this.els.panelTextarea.scrollHeight;
    }
  }

  openPanel() {
    if (!this.mounted) this.mount();
    this.panelOpen = true;
    this.smartFillOpen = false;
    this.els.smartFillDrawer.classList.remove('open');
    this.els.dictationPanel.classList.add('open');
    this.callbacks.onPanelOpen?.(this.getPanelText());
  }

  closePanel({ clearDraft = true } = {}) {
    this.panelOpen = false;
    if (this.mounted) {
      this.els.dictationPanel.classList.remove('open');
    }
    if (clearDraft) {
      this.clearLocalDraft();
      this.clearPanelTerminologyHints();
      this.clearPanelExtraction();
      this.hideRememberChip();
    }
    this.callbacks.onPanelClose?.({ clearDraft });
  }

  togglePanel() {
    if (this.panelOpen) this.closePanel({ clearDraft: true });
    else this.openPanel();
  }

  setSmartFillOpen(open) {
    if (!this.mounted) this.mount();
    this.smartFillOpen = Boolean(open);
    if (this.smartFillOpen) {
      this.panelOpen = false;
      this.els.dictationPanel.classList.remove('open');
      this.els.smartFillDrawer.classList.add('open');
      this.callbacks.onSmartFillOpen?.();
    } else {
      this.els.smartFillDrawer.classList.remove('open');
    }
  }

  toggleSmartFillDrawer() {
    this.setSmartFillOpen(!this.smartFillOpen);
  }

  setOneHealthFormVisible(visible, metaText = '') {
    this.isOneHealthForm = Boolean(visible);
    if (!this.mounted) return;
    this.els.btnToggleSmartFill.classList.toggle('hidden', !this.isOneHealthForm);
    this.els.btnPanelSmartFill.classList.toggle('hidden', !this.isOneHealthForm);
    if (metaText) this.els.sfFormMeta.textContent = metaText;
    if (!this.isOneHealthForm && this.smartFillOpen) {
      this.setSmartFillOpen(false);
    }
  }

  setStatus(text) {
    if (!this.mounted) return;
    this.els.pillStatus.textContent = text || 'Ready';
  }

  setPanelStatus(text) {
    if (!this.mounted) return;
    this.els.panelStatus.textContent = text || 'Draft stays local only — clears after insert or close.';
  }

  setDictationState(mode, state, statusText = '') {
    this.activeMode = state === 'RECORDING' || state === 'PAUSED' || state === 'PROCESSING' ? mode : null;
    this.liveState = state;
    if (!this.mounted) return;

    const isLive = state === 'RECORDING' || state === 'PAUSED';
    const isProcessing = state === 'PROCESSING';
    if (!isLive && !isProcessing) {
      this.setTranscribing(false, mode);
      this.setLiveStreamingActive(false);
      this.clearGlassPreview();
    }
    if (this.els.pillHealthDot) {
      this.els.pillHealthDot.classList.toggle('hidden', !isLive);
    }
    const dotCls =
      state === 'RECORDING'
        ? 'dot recording'
        : state === 'PAUSED'
          ? 'dot paused'
          : isProcessing
            ? 'dot processing'
            : 'dot ready';

    this.els.pillDot.className = dotCls;
    this.els.panelDot.className = mode === 'dictation-panel' ? dotCls : 'dot ready';
    this.els.sfDot.className = mode === 'smart-fill' ? dotCls : 'dot ready';
    this.els.pillBar.classList.toggle('live', state === 'RECORDING');
    this.els.btnMainMic.classList.toggle('live', isLive);
    this.els.btnMainMic.disabled = isProcessing;
    this.els.pillMicLabel.textContent = isLive ? 'Stop' : isProcessing ? 'Working...' : 'Dictate';

    this.els.btnPillPause.classList.toggle('hidden', !isLive);
    this.els.btnPillPause.innerHTML = state === 'PAUSED' ? '&#9654;' : '&#10074;&#10074;';

    const panelLive = isLive && mode === 'dictation-panel';
    this.els.btnPanelMic.className = panelLive ? 'danger' : 'primary';
    this.els.btnPanelMic.disabled = isProcessing && mode === 'dictation-panel';
    this.els.btnPanelMic.innerHTML = panelLive ? '&#9632; Stop' : isProcessing && mode === 'dictation-panel' ? 'Working...' : '&#127908; Dictate';
    this.els.btnPanelPause.classList.toggle('hidden', !panelLive);
    this.els.btnPanelPause.innerHTML = state === 'PAUSED' ? '&#9654; Resume' : '&#10074;&#10074; Pause';

    // Smart Fill drawer buttons
    const sfActive = mode === 'smart-fill' ? state : 'IDLE';
    this.els.btnSfStart.disabled = !(sfActive === 'IDLE' || sfActive === 'STOPPED');
    this.els.btnSfPause.disabled = sfActive !== 'RECORDING';
    this.els.btnSfResume.disabled = sfActive !== 'PAUSED';
    this.els.btnSfRestart.disabled = !(sfActive === 'RECORDING' || sfActive === 'PAUSED' || sfActive === 'STOPPED');
    this.els.btnSfStop.disabled = !(sfActive === 'RECORDING' || sfActive === 'PAUSED');

    if (statusText) {
      this.els.pillStatus.textContent = statusText;
      if (mode === 'dictation-panel') this.els.panelStatus.textContent = statusText;
      if (mode === 'smart-fill') this.els.sfStatusLine.textContent = statusText;
    } else if (state === 'RECORDING') {
      const lbl = mode === 'dictation-panel' ? 'Listening (Panel)...' : mode === 'smart-fill' ? 'Listening (Smart Fill)...' : 'Listening...';
      this.els.pillStatus.textContent = lbl;
      if (mode === 'dictation-panel') this.els.panelStatus.textContent = lbl;
    } else if (state === 'PAUSED') {
      this.els.pillStatus.textContent = 'Paused';
      if (mode === 'dictation-panel') this.els.panelStatus.textContent = 'Paused';
    } else if (state === 'PROCESSING') {
      this.els.pillStatus.textContent = 'Transcribing...';
      if (mode === 'dictation-panel') this.els.panelStatus.textContent = 'Transcribing...';
    } else {
      this.els.pillStatus.textContent = 'Ready';
    }
  }

  setHandsFreeState(enabled) {
    if (!this.mounted || !this.els.btnSfHandsFree) return;
    this.els.btnSfHandsFree.textContent = enabled ? 'Hands-Free: ON' : 'Hands-Free: OFF';
    this.els.btnSfHandsFree.className = enabled ? 'success' : 'ghost';
  }

  setAudioLevel(rms) {
    if (!this.mounted) return;
    const pct = `${Math.min(100, Math.round(rms * 550))}%`;
    this.els.pillMeter.style.width = pct;
    this.els.panelMeter.style.width = this.activeMode === 'dictation-panel' ? pct : '0%';
    this.els.sfMeter.style.width = this.activeMode === 'smart-fill' ? pct : '0%';
    if (this.els.glassAudioBar) {
      this.els.glassAudioBar.style.width = `${Math.max(6, Math.min(100, Math.round(rms * 550)))}%`;
    }
  }

  showSmartFillReview({ transcript, fillResult, appliedRemovals, unmatched, skippedSections, canUndo }) {
    if (!this.mounted) return;
    this.setSmartFillOpen(true);
    this.els.reviewBox.classList.add('open');
    this.els.transcriptBox.textContent = transcript || '(No speech detected)';

    const chips = [];
    for (const [sec, count] of Object.entries(fillResult?.filledBreakdown || {})) {
      if (count > 0) chips.push(`<span class="chip ok">${escHtml(sec)}: ${escHtml(count)}</span>`);
    }
    this.els.filledChips.innerHTML = chips.length
      ? chips.join('')
      : '<span class="chip info">No clinical values matched active form</span>';

    if (appliedRemovals?.length) {
      this.els.removedWrap.style.display = 'block';
      this.els.removedChips.innerHTML = appliedRemovals
        .map((r) => `<span class="chip rm">${escHtml(r.removed)} (${escHtml(r.section)})</span>`)
        .join('');
    } else {
      this.els.removedWrap.style.display = 'none';
    }

    const allUnmatched = [
      ...(unmatched?.medications || []).map((m) => `Rx: ${m.spokenName}`),
      ...(unmatched?.investigations || []).map((i) => `Inv: ${i.spokenName}`),
      ...(unmatched?.diagnoses || []).map((d) => `Dx: ${d.spokenName}`),
    ];
    if (allUnmatched.length) {
      this.els.unmatchedWrap.style.display = 'block';
      this.els.unmatchedChips.innerHTML = allUnmatched
        .map((t) => `<span class="chip warn">&#9888; ${escHtml(t)}</span>`)
        .join('');
    } else {
      this.els.unmatchedWrap.style.display = 'none';
    }

    if (skippedSections?.length) {
      this.els.skippedWrap.style.display = 'block';
      this.els.skippedChips.innerHTML = skippedSections
        .map((s) => `<span class="chip info">${escHtml(s)}</span>`)
        .join('');
    } else {
      this.els.skippedWrap.style.display = 'none';
    }

    this.els.btnUndo.disabled = !canUndo;
  }

  setUndoEnabled(enabled) {
    if (!this.mounted) return;
    this.els.btnUndo.disabled = !enabled;
  }
}
