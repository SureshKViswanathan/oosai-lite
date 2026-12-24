# OOSAI-Lite — Offline Clinical Voice Dictation Browser Extension

Simple, **zero-GPU**, **100% in-browser** voice-to-text for **any hospital intranet web app** — EMRs, **radiology / PACS reporting editors**, discharge summaries, and clinical portals — with **no doctor login** and **zero audio ever leaving the browser**.

---

## Install & Use (For Doctors — 1-Page Guide)

### 1. Install (One-Time)
- **Hospital-managed PC**: OOSAI-Lite is installed and configured automatically by Hospital IT. Nothing to sign in to.
- **Manual / LAN install (Chrome or Edge)**: Download and unzip the extension package from your Hospital IT download link → open `chrome://extensions` → enable **Developer mode** → click **Load unpacked** → pick the unzipped `chrome` folder.
- **Allow Microphone Once**: The first time you click **Dictate**, a small OOSAI-Lite tab asks to allow your microphone once. After clicking **Allow**, dictation works across **all** hospital intranet apps (including plain HTTP radiology/PACS pages) with no repeated site prompts.

### 2. Two Simple Ways to Dictate

| Mode | Best For | How to Use | Default Shortcut |
|---|---|---|---|
| **Voice Typing** | Typing directly into any text box, radiology Findings/Impression editor, or rich-text field | Click inside any field → press **Alt+Shift+V** (or click the floating **Dictate** pill) → speak naturally. Text appears at your cursor after each pause. Press **Alt+Shift+V** or say **"stop dictation"** when done. **Ctrl+Z / Cmd+Z** works normally. | `Alt+Shift+V` |
| **Dictation Panel** | Long radiology or clinical reports you want to review/edit before pasting | Press **Alt+Shift+D** (or click **Panel** on the floating pill) → dictate & edit → click **Insert into field** (inserts into your last focused field and clears the draft) or **Copy**. Drafts stay local only and clear on close. | `Alt+Shift+D` |

> **OneHealth EMR Users:** When you open a OneHealth OP consultation form, an optional **✨ Smart Fill** button appears on the pill to auto-fill structured OP sections with 1-Click Undo (never auto-submits). On radiology and all other apps, you only see plain Voice Typing & Dictation Panel.

### 3. Spoken Commands

| Say This | What Happens |
|---|---|
| `"full stop"` or `"period"` | Inserts `.` |
| `"comma"` | Inserts `,` |
| `"question mark"` | Inserts `?` |
| `"new line"` | Moves to the next line |
| `"new paragraph"` | Inserts a blank line |
| `"scratch that"` | Removes the last inserted phrase |
| `"stop dictation"` | Stops listening |

### 4. Customize Settings
Click the OOSAI-Lite toolbar icon → **Settings** to:
- Pick your default mode (**Voice Typing** or **Dictation Panel**)
- Switch speech model (**Whisper Base English** default for highest medical/radiology accuracy, or **Whisper Tiny English** for older PCs)
- Edit your personal **Medical & Radiology Term Corrections** (e.g. `plural effusion => pleural effusion`, `new mo thorax => pneumothorax`)
- Change keyboard shortcuts anytime in `chrome://extensions/shortcuts` (Chrome/Edge) or Add-ons → Manage Extension Shortcuts (Firefox).

---

## Hospital IT Guide

### Architecture (Zero Audio to Server, Zero Doctor Login)
- **Browser Extension (MV3 — Chrome / Edge / Firefox / Safari)**: Captures microphone inside the extension's own secure context (Chrome Offscreen Document with `USER_MEDIA` + `WORKERS` + COOP/COEP multi-threaded WASM), runs offline `vad_dsp.wasm` + `Xenova/whisper-base.en` (q8, fallback `whisper-tiny.en`) with medical vocabulary prompt biasing + term corrections, and inserts text into inputs, textareas, contenteditable editors, framework-controlled fields (React/Angular/Vue), and same-origin iframes.
- **Ultra-Thin CPU Backend (Node 24 + SQLite WAL)**: ~40–65 MB RSS RAM, zero GPU, strict HTTP 415 zero-audio blocker. Handles passwordless workstation ECDSA P-256 device enrollment (`/api/v1/auth/device`), static Whisper ONNX model mirroring (`/api/v1/models/`), optional central term corrections (`/api/v1/terms`), OneHealth master catalogs (`/api/v1/masters/bundle`), and tamper-evident SHA-256 workstation audit logs (dictation start/stop, duration, inserted char count, mode, hostname only — **never** any transcript text or audio).
- **Offline Resilience**: Dictation is **never blocked** if the server is unreachable; local cached WASM models keep working offline and audit events queue in the persistent `AuditOutbox`.
- **Site Boundary**: Enabled by default on private intranet / loopback sites (`10.x`, `172.16–31.x`, `192.168.x`, `127.x`, `*.local`, `*.intranet`, `*.lan`, `*.internal`, single-label hosts) plus IT-approved `allowedDomains`. **Public internet sites not on the list stay 100% inert.** Uses minimal permissions (`activeTab` + `scripting` on-demand injection via hotkeys/toolbar, plus `scripting.registerContentScripts` for permitted IT domains).

### Managed Policy Keys (`storage.managed`)

| Policy Key | Type | Required | Description |
|---|---|---|---|
| `serverUrl` | `string` | Yes | Intranet URL of OOSAI-Lite backend (e.g. `http://10.10.5.10:8787` or `https://oosai.hospital.local`) |
| `enrollmentKey` | `string` | Yes | Hospital workstation enrollment key (used once during silent ECDSA device registration) |
| `workstationName` | `string` | No | Workstation label in `/admin` audit console (e.g. `RAD-VIEW-02`); auto-generated if omitted |
| `allowedDomains` | `string[]` | No | Extra non-intranet clinical/PACS domains (e.g. `["pacs.vendor.com", "*.cloudrad.org"]`; wildcards like `*` or `*.com` rejected) |
| `termCorrections` | `Array<{from,to}>` | No | IT-managed medical/radiology term replacements (merged above built-in & central server rules; user options can override) |
| `whisperModel` | `string` | No | `"Xenova/whisper-base.en"` (default) or `"Xenova/whisper-tiny.en"` |
| `defaultMode` | `string` | No | `"voice-typing"` (default) or `"dictation-panel"` |
| `modelProfile` | `string` | No | `"auto"` (default), `"v2-pro-webgpu"`, `"v2-accent-webgpu"`, `"v2-standard-cpu"`, `"v2-lite-cpu"`, `"streaming-hybrid"`, `"streaming-cpu"`, `"pro-webgpu-fp16"`, `"pro-webgpu-fp32"`, `"standard-cpu"`, `"accent-cpu"`, or `"lite"` |
| `liveTypingStyle` | `string` | No | `"glass-preview"` (default — floating glass preview strip with clean pause commit) or `"direct-in-field"` |
| `noiseSuppression` | `boolean` | No | `true` (default); enables local 80 Hz high-pass filter, target-RMS AGC, and lightweight clinic noise gate before VAD |
| `clinicalLlmEnabled` | `boolean` | No | `false` (default, opt-in); enables local WebGPU Qwen2.5/Gemma clinical copy-editor guarded by deterministic clinical safety invariants |
| `enableLiveStreaming` | `boolean` | No | `true` (default); enables ~200–350 ms word-by-word local WASM streaming (Moonshine / Sherpa-ONNX Zipformer) |
| `enableWhisperPolishOnPause` | `boolean` | No | `true` (default); runs background local Whisper/Parakeet polish on completed utterances during natural pauses |
| `lockModelProfile` | `boolean` | No | `false` (default); when `true` under `storage.managed`, locks `modelProfile` so users cannot override it in extension Settings |
| `sttModel` | `string` | No | `""` (default) or explicit catalog STT model ID override |
| `nerModel` | `string` | No | `"auto"` (default), `"onnx-community/biomedical-ner-all-ONNX"`, or `"onnx-community/Medical-NER-ONNX"` |
| `enableMedicalExtraction` | `boolean` | No | `true` (default); enables local client-side clinical entity extraction (NegEx/ConText, attributes, hybrid Smart Fill) |
| `enableSemanticLinking` | `boolean` | No | `false` (default, opt-in); enables read-only SapBERT `[CLS]` UMLS/ICD concept suggestion linking |
| `maxClientModelBudgetMB` | `integer` | No | `256`–`1536` (`1000` default; CPU-only workstations strictly clamp to `1024` MB, WebGPU `>= 16 GB` workstations allow up to `1536` MB) |
| `micProfile` | `string` | No | `"standard"` (default, browser DSP) or `"headset"` (disables browser AGC/NS for clinical headset mics) |
| `autoPreloadModels` | `boolean` | No | `false` (default); automatically preloads configured local AI models into OPFS cache on startup |

If no managed policy exists, clicking the extension icon shows a **one-time IT Setup screen** (server URL + enrollment key), never a doctor login form.

#### Browser Policy Deployment Examples
- **Chrome / Edge (Windows GPO / macOS MDM / Linux `/etc/opt/chrome/policies/managed/oosai-lite.json`)**:
  Schema ships in `extension/manifests/managed_schema.json` (bundled as `managed_schema.json` in `dist/chrome`).
  ```json
  {
    "3rdparty": {
      "extensions": {
        "<YOUR_CHROME_EXTENSION_ID>": {
          "serverUrl": "https://oosai.hospital.local",
          "enrollmentKey": "<YOUR_STRONG_ENROLLMENT_KEY>",
          "workstationName": "RAD-ROOM-01",
          "allowedDomains": ["pacs.vendor.com"],
          "whisperModel": "Xenova/whisper-base.en",
          "defaultMode": "voice-typing",
          "termCorrections": [
            { "from": "plural effusion", "to": "pleural effusion" },
            { "from": "new mo thorax", "to": "pneumothorax" }
          ]
        }
      }
    }
  }
  ```
- **Firefox (`policies.json` `3rdparty`)**:
  ```json
  {
    "policies": {
      "3rdparty": {
        "Extensions": {
          "oosai-lite@onehealth.intranet": {
            "serverUrl": "https://oosai.hospital.local",
            "enrollmentKey": "<YOUR_STRONG_ENROLLMENT_KEY>",
            "allowedDomains": ["pacs.vendor.com"],
            "whisperModel": "Xenova/whisper-base.en"
          }
        }
      }
    }
  }
  ```
- **Safari / macOS MDM**: Convert `extension/dist/safari` with `xcrun safari-web-extension-converter extension/dist/safari` and distribute via Apple MDM; deliver IT defaults via managed app preferences / bundled `preconfigured-policy.json` or one-time IT Setup.
- **Plain-HTTP Mic Capture Note (Firefox / Safari)**: Chrome/Edge capture the mic silently inside a secure MV3 Offscreen Document (`USER_MEDIA`), so plain-HTTP intranet pages work with zero browser flags. On Firefox and Safari (which lack Chrome's Offscreen `USER_MEDIA` API), OOSAI-Lite automatically opens and routes capture through a pinned extension-context bridge tab (`onboarding/mic-setup.html?mode=capture`) so plain-HTTP intranet portals still capture audio inside the extension's secure origin without leaving the browser.

### Server-Configurable Medical Terminology & Maturation Studio
OOSAI-Lite ships a 3-tier medical terminology engine with **zero audio leaving the browser**, **zero-GPU CPU default**, **offline resilience**, and **LASA clinical safety guards**:
- **Execution Tiers (clamped by immutable env hard ceiling `OOSAI_TERM_MAX_MODE`):**
  - `OFF`: Built-in + IT policy + user exact rules only.
  - `LOCAL_PACKS` *(default)*: Syncs versioned Specialty Packs (`general-medicine`, `radiology`, `cardiology`, `obg`, `orthopedics`, `neurology`, `hospital-masters`, `custom-hospital`) with ETag `304` + gzip/br into browser IndexedDB. Routes automatically by URL path/domain/workstation prefix (with a 1-click pill Specialty badge override), dynamically biases Whisper's `<|startofprev|>` prompt, and runs local Exact + SymSpell/Metaphone fuzzy matching (< 5 ms/chunk) with LASA clinical-contrast protection (`hypertension/hypotension`, `ileum/ilium`, `left/right`, `metformin/metronidazole`, negations never silently flipped).
  - `SERVER_TEXT` *(opt-in)*: Transient text-only intranet CPU context refiner (`POST /api/v1/terminology/refine`, 64 KB cap, HTTP `415 AUDIO_FORBIDDEN`, strict zero-retention in RAM only, < 40 ms/request) with transparent offline fallback to `LOCAL_PACKS` and an optional pluggable OpenAI-compatible intranet/private-VPC LLM adapter (pre-LLM PHI masking + `temperature: 0` diff-only JSON + post-LLM safety verifier).
- **PHI-Safe Maturation Loop:** Doctors can submit new mis-heard phrases via `+ Teach` in the Dictation Panel / Options (or opt-in passive word-diff capture when BOTH `OOSAI_TERM_ALLOW_PASSIVE_LEARNING=1` and `/admin` toggle are enabled). A dual-layer client + server PHI firewall (`shared/phiScrubber.js`) blocks digits, dates, UHIDs/MRNs, phones, emails, URLs, person titles/names, >4 words, >60 chars, and low-similarity rewrites.
- **Governance & Rollback:** Manage config, specialty packs, CSV/JSON imports, hospital master harvesting, candidate review queue, Dry-Run Playground, and immutable versioned releases with **1-Click Rollback** in `/admin` → **Terminology Studio** or via CLI:
  ```bash
  npm run manage:terms -- status | set-mode | import-pack | harvest | queue | approve | reject | dry-run | publish | rollback
  ```
- **Backward Compatibility:** `GET / PUT /api/v1/terms` stays active as a facade over the `custom-hospital` pack.

### Quick Start & LAN Demo (`npm run start:lan`)

```bash
# 1. Install dependencies & provision BOTH offline Whisper Base EN (~77MB) + Tiny EN (~42MB)
npm install
npm run setup:models

# 2. Build VAD WASM + Chrome, Firefox, and Safari MV3 extension packages
npm run build

# 3. Local loopback dev backend (optional demo admin user for /admin console)
OOSAI_SEED_DEMO=1 npm run start:backend

# 4. LAN launcher: serves backend + OneHealth sandbox + universal/radiology demo pages on 0.0.0.0 + ready-to-load pre-configured extension zips!
OOSAI_JWT_SECRET="$(openssl rand -hex 32)" \
OOSAI_ENROLLMENT_KEY="$(openssl rand -base64 24)" \
npm run start:lan
# Optional env: LAN_IP, OOSAI_PORT (8788), ONEHEALTH_PORT (4201), DEMO_PORT (4202), DOWNLOAD_PORT (8789), OOSAI_EXTRA_DOMAINS
```

See [docs/DEMO-GUIDE.md](docs/DEMO-GUIDE.md) for the full step-by-step LAN setup, exact managed policy keys, ready-to-read dictation scripts (plus sample WAV files under `tests/e2e/audio/`), public-site inertness checks, and `/admin` workstation audit walkthrough.

### Docker Deployment & Automated Release Management (Recommended for Target Servers)

Deploy OOSAI-Lite on any Docker server using **only** [docker-compose.yml](docker-compose.yml) and `.env` (pulling pre-built multi-arch `linux/amd64` + `linux/arm64` images from `ghcr.io/sureshkviswanathan/oosai-lite` created automatically by GitHub Actions on the `release` branch, keeping the **last 3 builds**):

```bash
# 1. Copy docker-compose.yml and .env.example -> .env on the target server
cp .env.example .env && chmod 600 .env
# 2. Set strong OOSAI_JWT_SECRET (>=32 chars) and OOSAI_ENROLLMENT_KEY (>=16 chars) in .env
# 3. Pull and start (model-init provisions offline models once into persistent oosai_models volume)
docker compose pull && docker compose up -d
# 4. Bootstrap initial Hospital IT Admin account
docker compose exec -T oosai-backend manage-users bootstrap-admin \
  --username it.admin --name "Hospital IT Administrator" --password-stdin <<< 'YourStrong!Pass2026#9'
```

See [docs/RELEASE-DEPLOYMENT.md](docs/RELEASE-DEPLOYMENT.md) for the full release branching plan (`main` → `release`), GHCR last-3-builds retention, air-gapped server transfer, extension zip distribution, backups, and instant rollback steps.

### Production Linux Deployment (`deploy/`)

When bound non-loopback or running with `NODE_ENV=production`, the backend refuses to start without strong explicit `OOSAI_JWT_SECRET` (>= 32 chars) and `OOSAI_ENROLLMENT_KEY` (>= 16 chars), and forbids `OOSAI_SEED_DEMO=1`.

| Artifact | Purpose |
|---|---|
| [deploy/install.sh](deploy/install.sh) | Idempotent Linux installer (`/opt/oosai-lite`, `oosai` user, strong secrets in `/etc/oosai-lite/oosai-lite.env`, systemd + logrotate, copies `whisper-base.en` + `whisper-tiny.en`, bootstraps IT ADMIN, runs preflight) |
| [deploy/preflight.mjs](deploy/preflight.mjs) | Pre-go-live validator (`npm run preflight -- --env /etc/oosai-lite/oosai-lite.env`) |
| [deploy/nginx/oosai-lite.conf](deploy/nginx/oosai-lite.conf) | Hardened Nginx TLS reverse-proxy (`256k` zero-audio body cap, `X-Forwarded-For`/`X-Forwarded-Proto`, 1-year immutable model cache) |
| [deploy/systemd/oosai-lite.service](deploy/systemd/oosai-lite.service) | Hardened systemd unit (`ProtectSystem=strict`, `MemoryMax=512M`, `ExecStartPre` preflight) |
| [deploy/backup-sqlite.sh](deploy/backup-sqlite.sh) | Online WAL-safe SQLite backup + `PRAGMA integrity_check` + `scripts/verify-audit.mjs` + rotation |
| [deploy/oosai-lite.env.example](deploy/oosai-lite.env.example) | Full annotated production environment reference |

### Admin Audit Console (`/admin`) & CLI Tools
- `/admin` keeps strict `ADMIN` login (non-extractable IndexedDB ECDSA key, strict CSP, local timezone rendering with UTC tooltips, failed-auth reasons, persistent SQLite lockouts + one-click Unlock, keyset pagination, audited CSV export, incremental + full SHA-256 chain verification, and instant workstation revocation).
- User & lockout CLI: `npm run manage:users -- list | bootstrap-admin | add | reset-password | disable | enable | lockouts | unlock | logout-all`
- Read-only audit chain verifier: `npm run verify:audit`

### Build, Lint & Test Verification

```bash
npm run build         # Build vad_dsp.wasm + Chrome/Firefox/Safari MV3 extensions
npm run lint          # Syntax (JS/MJS + deploy/*.sh), 3 manifests, managed_schema, zero-audio & security invariants
npm run test:unit     # Unit tests (commands, term corrections, insertion helpers, policy, device auth, backend, benchmarks)
npm run test:e2e      # Real Chrome E2E: plain-HTTP radiology + universal fields + public-site inertness + OneHealth Smart Fill
npm run test:e2e:soak # Optional ~10-minute live fake-mic memory/compaction soak test
```
