# OOSAI-Lite — Interactive LAN Demo & Evaluation Guide

This guide walks you step by step through starting the LAN demo stack, loading the pre-configured browser extension (zero doctor login, zero browser flags over plain HTTP), trying every dictation workflow with ready-to-read scripts or pre-generated sample WAV files, verifying public-site inertness, and inspecting the tamper-evident workstation audit trail in `/admin`.

---

## 1. Prerequisites (One-Time Setup)

From the repository root:

```bash
# 1. Install dependencies
npm install

# 2. Download & mirror BOTH offline Whisper models locally
#    (Xenova/whisper-base.en ~77 MB default + Xenova/whisper-tiny.en ~42 MB fallback)
npm run setup:models

# 3. Build vad_dsp.wasm + Chrome, Firefox, and Safari MV3 packages
npm run build
```

---

## 2. Start the LAN Server (`npm run start:lan`)

Because `start:lan` binds to `0.0.0.0` (non-loopback), the backend enforces strong explicit secrets (`OOSAI_JWT_SECRET` ≥ 32 chars, `OOSAI_ENROLLMENT_KEY` ≥ 16 chars):

```bash
export OOSAI_JWT_SECRET="$(openssl rand -hex 32)"
export OOSAI_ENROLLMENT_KEY="$(openssl rand -base64 24)"

# Optional: bootstrap an IT Admin account for /admin on first start (see Section 8)
export OOSAI_BOOTSTRAP_ADMIN_USER="admin"
export OOSAI_BOOTSTRAP_ADMIN_PASSWORD="HospitalAudit#2026!"

# Save your enrollment key somewhere handy — you will also enter it once when signing into /admin
echo "Enrollment Key: $OOSAI_ENROLLMENT_KEY"

npm run start:lan
```

### LAN Services & Default Ports

All four servers bind to `OOSAI_BIND_HOST` (default `0.0.0.0`) and are reachable from the host machine and any LAN workstation at `http://<LAN_IP>:<PORT>`:

| Service | Env Var | Default Port | URL |
|---|---|---|---|
| **OOSAI-Lite Backend & `/admin`** | `OOSAI_PORT` | `8788` | `http://<LAN_IP>:8788` (`/admin`) |
| **OneHealth EMR Sandbox** | `ONEHEALTH_PORT` | `4201` | `http://<LAN_IP>:4201/#/forms/op-queue` |
| **Universal & Radiology Demo Pages** | `DEMO_PORT` | `4202` | `http://<LAN_IP>:4202/controls` (`/radiology`, `/iframe-editor`, `/public`) |
| **Pre-Configured Extension Downloads** | `DOWNLOAD_PORT` | `8789` | `http://<LAN_IP>:8789/` |

Additional optional environment variables:
- `LAN_IP`: Override auto-detected RFC-1918 LAN IPv4 address.
- `OOSAI_DB_PATH`: SQLite database path (default `backend/data/lan.sqlite`).
- `OOSAI_EXTRA_DOMAINS`: Comma-separated extra non-intranet clinical/PACS domains (e.g. `pacs.vendor.com,*.cloudrad.org`).
- `OOSAI_WHISPER_MODEL`: Default model baked into the pre-configured zips (`Xenova/whisper-base.en` default, or `Xenova/whisper-tiny.en`).

---

## 3. Install the Pre-Configured Extension (60 Seconds, Zero Doctor Login)

1. **Open the LAN Download Portal** in Chrome or Edge:
   `http://<LAN_IP>:8789/`
2. **Download** `oosai-lite-chrome-lan.zip` (or `oosai-lite-firefox-lan.zip` / `oosai-lite-safari-lan.zip`) and **unzip** it.
   - The zip already contains a generated `preconfigured-policy.json` pointing to `http://<LAN_IP>:8788` with your `OOSAI_ENROLLMENT_KEY`, `allowedDomains: ["<LAN_IP>"]`, `whisperModel`, and `defaultMode: "voice-typing"`.
3. **Load Unpacked (Chrome / Edge)**:
   - Open `chrome://extensions` (or `edge://extensions`).
   - Turn on **Developer mode** (top right).
   - Click **Load unpacked** and select the unzipped **`chrome`** folder (the folder containing `manifest.json`).
   - *(Firefox evaluation: unzip `oosai-lite-firefox-lan.zip`, open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on...**, and select `firefox/manifest.json`.)*
4. **Verify Silent Workstation Enrollment (No Login Screen)**:
   - Click the **OOSAI-Lite** toolbar icon (pin it for convenience).
   - You should immediately see the clean **Doctor View** (**Voice Typing**, **Dictation Panel**, **Whisper Base**) — **no doctor login prompt** and **no IT setup form**.
   - In the background, the extension generates a non-extractable WebCrypto ECDSA P-256 key in IndexedDB and enrolls the workstation with `POST /api/v1/auth/device`.
5. **One-Time Microphone Allow (Plain-HTTP Safe — Zero Chrome Flags!)**:
   - Click **Enable Microphone (One-Time)** in the popup (or click **Dictate** on any demo page).
   - A small extension tab (`Allow Microphone Once`) opens. Click **Allow Microphone Access** and accept Chrome's permission prompt once.
   - Because audio is captured inside Chrome's secure MV3 Offscreen Document (`USER_MEDIA`), dictation works on **plain-HTTP** hospital intranet and radiology pages (`http://<LAN_IP>:4202/radiology`) with **zero** `--unsafely-treat-insecure-origin-as-secure` flags and zero per-site prompts.
   - *(Tip: On your first dictation, Whisper Base EN (~77 MB) downloads once from your LAN backend and caches in the browser. You can also preload it ahead of time from Toolbar Icon → **Settings** → **Preload Model Now**.)*

---

## 4. Exact Managed Policy Keys (`storage.managed`)

In production, Hospital IT pushes the exact keys defined in `extension/manifests/managed_schema.json` via Windows GPO, macOS MDM, Linux managed Chrome policies, or Firefox `policies.json`.

**Policy Precedence (highest → lowest):**
1. Browser enterprise managed policy (`storage.managed`)
2. Bundled `preconfigured-policy.json` (used by `npm run start:lan` zips)
3. One-time manual IT setup in `storage.local` (shown only if neither 1 nor 2 exists)

| Policy Key | Type | Required | Allowed / Default Values | Purpose |
|---|---|---|---|---|
| `serverUrl` | `string` | **Yes** | Intranet `http://` or `https://` URL (public internet URLs rejected) | OOSAI-Lite backend URL (e.g. `http://10.10.5.10:8788` or `https://oosai.hospital.local`) |
| `enrollmentKey` | `string` | **Yes** | Strong key (≥ 16 chars on non-loopback/prod) | One-time hospital workstation enrollment secret for silent ECDSA P-256 device registration (never returned to Options UI over IPC) |
| `workstationName` | `string` | No | Freeform label (auto-generated if omitted) | Workstation name shown in `/admin` (e.g. `RAD-ROOM-01`, `OP-DESK-11`) |
| `allowedDomains` | `string[]` | No | Exact hostnames or safe subdomain wildcards (e.g. `["pacs.vendor.com", "*.cloudrad.org"]`; `*` and `*.com` rejected) | Extra non-intranet clinical/PACS domains approved for dictation (intranet/private IPs are enabled by default) |
| `termCorrections` | `Array<{ from: string, to: string }>` | No | Objects with `{ "from": "...", "to": "..." }` (empty `to` disables an inherited rule) | IT-managed medical/radiology phrase replacements merged above built-in starter rules & `/api/v1/terms`; user rules in Settings can still override |
| `whisperModel` | `string` | No | `"Xenova/whisper-base.en"` *(default)* or `"Xenova/whisper-tiny.en"` | Legacy default offline in-browser WASM speech model (honored when `modelProfile` is `"auto"` and `sttModel` is empty) |
| `defaultMode` | `string` | No | `"voice-typing"` *(default)* or `"dictation-panel"` | Default action when clicking the floating **Dictate** pill |
| `modelProfile` | `string` | No | `"auto"` *(default)*, `"v2-pro-webgpu"`, `"v2-accent-webgpu"`, `"v2-standard-cpu"`, `"v2-lite-cpu"`, `"streaming-hybrid"`, `"streaming-cpu"`, `"pro-webgpu-fp16"`, `"pro-webgpu-fp32"`, `"standard-cpu"`, `"accent-cpu"`, `"lite"` | Hardware/accuracy tier for local STT + NER models (v2 profiles pair Moonshine streaming with Parakeet-TDT-0.6B / Whisper Large-v3-Turbo on WebGPU or Whisper Small on CPU) |
| `liveTypingStyle` | `string` | No | `"glass-preview"` *(default)* or `"direct-in-field"` | Live dictation UX: `"glass-preview"` streams interim words in a floating dark-glass strip and atomically commits clean punctuated text on pause; `"direct-in-field"` streams directly into the EMR field with retroactive pause polish |
| `noiseSuppression` | `boolean` | No | `true` *(default)* | Enables 100% local in-browser clinic noise suppression (high-pass + spectral subtraction) and real-time Mic Signal Health monitoring |
| `clinicalLlmEnabled` | `boolean` | No | `false` *(default, opt-in)* | Enables optional WebGPU Clinical Mini-LLM copy-editor protected by a deterministic clinical safety guard (requires WebGPU) |
| `enableLiveStreaming` | `boolean` | No | `true` *(default)* | Enables true ~200–350 ms word-by-word in-browser streaming via Moonshine / Sherpa-ONNX Zipformer WASM (100% local in OPFS) |
| `enableWhisperPolishOnPause` | `boolean` | No | `true` *(default)* | When live streaming is active, silently runs background local Whisper/Parakeet polish on completed utterances during natural pauses for maximum clinical accuracy without delaying live typing |
| `lockModelProfile` | `boolean` | No | `false` *(default)* | When `true` under enterprise managed policy (`storage.managed`), locks the Client AI Model Profile setting so users cannot override `modelProfile` in extension Settings |
| `sttModel` | `string` | No | `""` *(empty = derived from `whisperModel` or `modelProfile`)* or catalog STT model ID | Explicit offline STT model override from `shared/modelCatalog.js` (e.g. `onnx-community/whisper-small`) |
| `nerModel` | `string` | No | `"auto"` *(default)*, `"onnx-community/biomedical-ner-all-ONNX"`, `"onnx-community/Medical-NER-ONNX"` | Local in-browser ONNX clinical NER model (`"auto"` selects 65 MB `biomedical-ner-all-ONNX`) |
| `enableMedicalExtraction` | `boolean` | No | `true` *(default)* | Enables local client-side clinical entity extraction (NegEx/ConText badges, attributes, and Hybrid Smart Fill) |
| `enableSemanticLinking` | `boolean` | No | `false` *(default, opt-in)* | Enables read-only SapBERT `[CLS]` UMLS/ICD concept linking suggestions for low-confidence entities |
| `maxClientModelBudgetMB` | `integer` | No | `256`–`1536` (`1000` *(default)*, CPU ceiling `1024`, WebGPU ceiling `1536`) | Maximum client OPFS/CacheStorage budget in MiB across all cached local models |
| `micProfile` | `string` | No | `"standard"` *(default)* or `"headset"` | Audio capture profile (`"standard"` uses browser DSP; `"headset"` disables browser AGC/NS for clinical headset mics) |
| `autoPreloadModels` | `boolean` | No | `false` *(default)* | Automatically preloads configured local AI models into browser OPFS cache on extension startup |

### Example Chrome / Edge Managed Policy JSON

Linux path: `/etc/opt/chrome/policies/managed/oosai-lite.json` (Windows GPO / macOS MDM use the same `3rdparty.extensions.<EXTENSION_ID>` structure):

```json
{
  "3rdparty": {
    "extensions": {
      "<YOUR_CHROME_EXTENSION_ID>": {
        "serverUrl": "https://oosai.hospital.local",
        "enrollmentKey": "<YOUR_STRONG_ENROLLMENT_KEY>",
        "workstationName": "RAD-VIEW-01",
        "allowedDomains": ["pacs.vendor.com", "*.cloudrad.org"],
        "whisperModel": "Xenova/whisper-base.en",
        "defaultMode": "voice-typing",
        "modelProfile": "auto",
        "lockModelProfile": false,
        "sttModel": "",
        "nerModel": "auto",
        "enableMedicalExtraction": true,
        "enableSemanticLinking": false,
        "maxClientModelBudgetMB": 1000,
        "micProfile": "standard",
        "autoPreloadModels": false,
        "termCorrections": [
          { "from": "plural effusion", "to": "pleural effusion" },
          { "from": "sub carinal", "to": "subcarinal" }
        ]
      }
    }
  }
}
```

### Example Firefox `policies.json` (`3rdparty`)

```json
{
  "policies": {
    "3rdparty": {
      "Extensions": {
        "oosai-lite@onehealth.intranet": {
          "serverUrl": "https://oosai.hospital.local",
          "enrollmentKey": "<YOUR_STRONG_ENROLLMENT_KEY>",
          "workstationName": "RAD-VIEW-01",
          "allowedDomains": ["pacs.vendor.com"],
          "whisperModel": "Xenova/whisper-base.en",
          "defaultMode": "voice-typing"
        }
      }
    }
  }
}
```

---

## 5. Demo Pages & Testing Public-Site Inertness

All demo pages are linked from the LAN download portal at `http://<LAN_IP>:8789/`:

| Page | URL | Purpose |
|---|---|---|
| **Universal Test Controls** | `http://<LAN_IP>:4202/controls` | 5 field types: Plain Textarea, Plain Text Input, ContentEditable Rich Editor, React-controlled `_valueTracker` Textarea (live State Mirror + `onChange` counter), and an embedded Same-Origin Iframe Rich-Text Editor |
| **Standalone Iframe Editor** | `http://<LAN_IP>:4202/iframe-editor` | Direct view of the `contenteditable` editor embedded inside `/controls` |
| **Radiology / PACS Report Mock** | `http://<LAN_IP>:4202/radiology` | Dark-mode plain-HTTP PACS reporting page (`Findings` textarea + `Impression` contenteditable) showing `isSecureContext=false \| pageMediaDevices=false` while extension mic capture works with zero flags |
| **OneHealth EMR Sandbox** | `http://<LAN_IP>:4201/#/forms/op-queue` | Full Angular OP consultation queue & dynamic doctor templates with the optional **✨ Smart Fill** drawer |
| **Simulated Public Site** | `http://<LAN_IP>:4202/public` | Site-boundary inertness test page (see note below) |

### Important Note on `/public` Inertness Testing

Because `http://<LAN_IP>:4202/public` uses a **private RFC-1918 LAN IP** (or `127.0.0.1` / `localhost`), OOSAI-Lite's intranet boundary treats that host as an allowed hospital intranet site — so the floating **Dictate** pill **will** appear when visited via `<LAN_IP>`. The `/public` page displays a live notice explaining this.

To verify **true 100% public-site inertness** (zero DOM injected, `SITE_NOT_ALLOWED` if you press `Alt+Shift+V` or click the toolbar icon), use either option:

1. **Offline / LAN unlisted host alias (no internet needed):**
   - Temporarily add `<LAN_IP> public-news.example.com` to `/etc/hosts` (or launch Chrome with `--host-resolver-rules="MAP public-news.example.com <LAN_IP>"`), then open:
     `http://public-news.example.com:4202/public`
   - Because `public-news.example.com` is neither an intranet host nor in `allowedDomains`, the page banner turns green and OOSAI-Lite injects **zero** floating pill DOM and refuses dictation with `SITE_NOT_ALLOWED`.
2. **Any real public website:**
   - Open any public internet page not in `allowedDomains` (for example `https://example.com`). Confirm no floating pill appears and clicking the toolbar icon shows the site is blocked.

---

## 6. No Microphone? How to Run Demos with the Sample WAV Files

Matching 16 kHz mono PCM WAV files are pre-generated under `tests/e2e/audio/` (and can be regenerated anytime on macOS via `node tests/e2e/generate-test-audio.mjs`):

| Script | Matching WAV File | How to Feed It |
|---|---|---|
| **Script 1** (Generic clinical note) | `tests/e2e/audio/demo_clinical_note.wav` | Chrome fake-mic flag (below) |
| **Script 2A** (Chest X-ray report) | `tests/e2e/audio/demo_radiology_cxr.wav` | Chrome fake-mic flag (below) |
| **Script 2B** (CT Chest & Abdomen report) | `tests/e2e/audio/demo_radiology_ct.wav` | Chrome fake-mic flag (below) |
| **Script 4** (OneHealth Smart Fill — Arun / Gen Med) | `tests/e2e/audio/patient1_arun_genmed.wav` | Zero flags! Click **🎤 Dictaphone WAV** in Smart Fill drawer |
| **Script 4** (OneHealth Smart Fill — Lakshmi / Cardio) | `tests/e2e/audio/patient2_lakshmi_cardio.wav` | Zero flags! Click **🎤 Dictaphone WAV** in Smart Fill drawer |
| **Script 4** (OneHealth Smart Fill — Priya / OBG + Undo) | `tests/e2e/audio/patient3_priya_obg_undo.wav` | Zero flags! Click **🎤 Dictaphone WAV** in Smart Fill drawer |

### Launching Chrome with a Demo WAV as a Virtual Microphone (Scripts 1 & 2)

> Note: Scripts 1, 2A, and 2B each end with `"Stop dictation."` followed by 8 seconds of silence, so clicking **Dictate** will stream the entire dictation progressively into your focused field and stop automatically before Chrome loops the WAV!

**macOS:**
```bash
"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
  --user-data-dir="/tmp/oosai-demo-chrome" \
  --use-fake-ui-for-media-stream \
  --use-fake-device-for-media-stream \
  --use-file-for-fake-audio-capture="$(pwd)/tests/e2e/audio/demo_radiology_cxr.wav" \
  "http://<LAN_IP>:4202/radiology"
```

**Linux:**
```bash
google-chrome \
  --user-data-dir="/tmp/oosai-demo-chrome" \
  --use-fake-ui-for-media-stream \
  --use-fake-device-for-media-stream \
  --use-file-for-fake-audio-capture="$(pwd)/tests/e2e/audio/demo_radiology_cxr.wav" \
  "http://<LAN_IP>:4202/radiology"
```

**Windows (PowerShell):**
```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" `
  --user-data-dir="$env:TEMP\oosai-demo-chrome" `
  --use-fake-ui-for-media-stream `
  --use-fake-device-for-media-stream `
  --use-file-for-fake-audio-capture="$PWD\tests\e2e\audio\demo_radiology_cxr.wav" `
  "http://<LAN_IP>:4202/radiology"
```

Load the unpacked `chrome` folder once inside that demo Chrome profile, then swap the `--use-file-for-fake-audio-capture=...` filename between `demo_clinical_note.wav`, `demo_radiology_cxr.wav`, and `demo_radiology_ct.wav` to try each script hands-free.

---

## 7. Ready-to-Read Sample Dictation Scripts

> **Pacing tip:** Speak at a natural clinical pace and pause ~1 second between sentences or before `"scratch that"` / `"stop dictation"`. Progressive voice typing streams text into your cursor after each ~0.6 s pause!

### Spoken Commands Reference

| Say | Effect |
|---|---|
| `"full stop"` or `"period"` | Inserts `.` (with English/clinical guard so phrases like `"menstrual period"` or `"follow-up period"` stay text) |
| `"comma"` | Inserts `,` |
| `"question mark"` | Inserts `?` |
| `"new line"` | Inserts a line break (`\n`) |
| `"new paragraph"` | Inserts a blank line (`\n\n`) |
| `"scratch that"` | Removes the last inserted phrase |
| `"stop dictation"` | Stops listening automatically (never inserted as text) |

---

### Script (1) — Generic Clinical Note into Plain Fields

- **Target Page:** `http://<LAN_IP>:4202/controls`
- **Target Field:** Click inside **1. Plain Textarea** (`#plain-textarea`) — or test **3. ContentEditable Rich Editor**, **4. Framework-Controlled Textarea (React `_valueTracker`)**, or **5. Same-Origin Iframe Rich-Text Editor**!
- **Start:** Press **`Alt+Shift+V`** or click the floating **Dictate** pill.
- **Matching WAV (no mic):** `tests/e2e/audio/demo_clinical_note.wav`

**Read aloud** *(pause ~1 s at each `[pause]`)*:

> 52 year old male reports low grade fever and dry cough for three days **full stop** `[pause]`
> Blood pressure is 128 over 80 **comma** pulse 84 per minute **comma** oxygen saturation 98 percent on room air **full stop** `[pause]`
> **New paragraph** Advised tablet Paracetamol 650 mg twice daily after food and adequate hydration **full stop** `[pause]`
> Continue regular Metformin 500 mg and Amlodipine 5 mg once daily **full stop** `[pause]`
> Follow up in five days for clinical review **full stop** `[pause]`
> **Stop dictation**

**Expected inserted text** *(exact output with `demo_clinical_note.wav` and `Xenova/whisper-base.en`; minor casing/digit variations are normal with live speech)*:
```text
52-year-old male reports low-grade fever and dry cough for three days. Blood pressure is 128/80, pulse 84 per minute, oxygen saturation 98% on room air.

Advised tablet paracetamol 650mg twice daily after food and adequate hydration. Continue regular metformin 500 mg and amlodipine 5 mg once daily. Follow up in 5 days for clinical review.
```

**Also try the other 4 fields on `/controls`:**
- **2. Plain Text Input (`#plain-input`):** Click in the single-line input and say: *"Acute viral upper respiratory tract infection **stop dictation**"* (spoken newlines collapse cleanly to spaces in single-line inputs).
- **3. ContentEditable Rich Editor (`#plain-ce`):** Dictate a short note and verify cursor-relative rich-text insertion.
- **4. Framework-Controlled Textarea (`#react-textarea`):** Dictate a sentence and confirm **`React State Mirror`** updates live and **`onChange count`** increments (proves native value setter + `_valueTracker` compatibility with React/Angular/Vue).
- **5. Same-Origin Iframe Rich-Text Editor (`#rich-iframe`):** Click inside the embedded iframe box and dictate — text inserts directly inside the iframe document.

---

### Script (2) — Radiology PACS Report Mock (`/radiology`)

- **Target Page:** `http://<LAN_IP>:4202/radiology`
- **Observe first:**
  - When opened via `http://<LAN_IP>:4202/radiology`, the top-right badge shows **`isSecureContext=false | pageMediaDevices=false`** — confirming plain HTTP cannot access the mic directly, yet OOSAI-Lite captures cleanly via its extension offscreen context with zero browser flags.
  - Notice the OneHealth **✨ Smart Fill** button is **hidden** on this page — radiologists see only clean Voice Typing and Dictation Panel.
- **Target Field:** Click inside **Findings** (`#rad-findings`), then press **`Alt+Shift+V`** or click **Dictate**.

#### Script (2A) — Chest X-Ray Report (Spoken Commands + Starter Term Corrections)

- **Matching WAV (no mic):** `tests/e2e/audio/demo_radiology_cxr.wav`

**Read aloud** *(enunciate the bolded deliberately mis-heard terms to watch the built-in starter term list correct them!)*:

> Bilateral lungs are clear **comma** no focal consolidation or **plural effusion** **full stop** `[pause]`
> Mild left lower lobe decoy opacity noted **full stop** `[pause]`
> **Scratch that** `[pause]`
> Bilateral **cost of phrenic** angles are sharp and clear **full stop** `[pause]`
> **New paragraph** Cardiac silhouette is normal with no **cardio megaly**, and the **media spinal** contour is normal **full stop** `[pause]`
> No **new mo thorax** **full stop** `[pause]`
> **Stop dictation**

**What to verify:**
1. **`Mild left lower lobe decoy opacity noted.`** appears first, then vanishes completely when you say **`Scratch that`**.
2. **`New paragraph`** inserts a blank line between the lungs and cardiac paragraphs.
3. **`Stop dictation`** stops recording automatically and is never typed.
4. **Starter term corrections triggered** (from `shared/termCorrections.js`):
   - `plural effusion` → **`pleural effusion`**
   - `cost of phrenic` → **`costophrenic`**
   - `cardio megaly` → **`cardiomegaly`**
   - `media spinal` → **`mediastinal`**
   - `new mo thorax` → **`pneumothorax`**
5. Press **`Ctrl+Z`** (Windows/Linux) or **`Cmd+Z`** (macOS) inside Findings to verify native browser undo works cleanly.

#### Script (2B) — Contrast-Enhanced CT Chest & Upper Abdomen Report

- **Matching WAV (no mic):** `tests/e2e/audio/demo_radiology_ct.wav`
- Clear **Findings** (`#rad-findings`), click inside it, and start dictation (`Alt+Shift+V` or **Dictate**).

**Read aloud:**

> Contrast enhanced CT chest shows clear lung fields with no **bronchi ectasis** or **plural effusion** **full stop** `[pause]`
> Small right apical calcified decoy nodule seen **full stop** `[pause]`
> **Scratch that** `[pause]`
> No abnormal **lymph adenopathy** or **retro peritoneal** mass is identified **full stop** `[pause]`
> **New paragraph** Upper abdomen shows no **hydro nephrosis** **comma** no gallstones **comma** and no suspicious bone **meta stasis** **full stop** `[pause]`
> Mild thoracic spine degenerative **osteo fights** noted **full stop** `[pause]`
> **Stop dictation**

**What to verify:**
1. **`Small right apical calcified decoy nodule seen.`** is erased cleanly by **`Scratch that`**.
2. **`New paragraph`** separates thoracic and upper-abdominal findings; **`Stop dictation`** ends capture automatically.
3. **Starter term corrections triggered**:
   - `bronchi ectasis` → **`bronchiectasis`**
   - `plural effusion` → **`pleural effusion`**
   - `lymph adenopathy` → **`lymphadenopathy`**
   - `retro peritoneal` → **`retroperitoneal`**
   - `hydro nephrosis` → **`hydronephrosis`**
   - `meta stasis` → **`metastasis`**
   - `osteo fights` → **`osteophytes`**

*(Want to add your own specialty rules? Click Toolbar Icon → **Settings** → **Medical & Radiology Term Corrections**, add e.g. `sub carinal => subcarinal`, and click **Save Term Corrections**.)*

---

### Script (3) — Dictation Panel Review + Insert

Use this workflow when dictating an Impression or long clinical summary that you want to review and edit before inserting into the page.

1. On `http://<LAN_IP>:4202/radiology`, click inside **Impression (Rich Editor)** (`#rad-impression`) so OOSAI-Lite tracks it as your target field.
2. Start dictation inside the **Dictation Panel** using either way:
   - **Click `Panel` on the floating pill** to open the panel idle, then click **🎤 Dictate** inside the panel; **or**
   - **Press `Alt+Shift+D`** — this opens the panel **and immediately starts listening** (the panel button turns red **`■ Stop`**; do not click it again until you want to stop).
3. Read aloud:

> 1. No acute cardiopulmonary abnormality **full stop** `[pause]`
> **New line** 2. No **plural effusion** or **new mo thorax** **full stop** `[pause]`
> **New line** 3. Mild thoracic spondylosis with small **osteo fights** **full stop** `[pause]`
> **Stop dictation**

4. **Review & edit locally** in the Panel textarea (for example, add a final line: `Recommend routine clinical correlation.`). Notice the page's Impression box is untouched while you edit, and the status footer reminds you: *"Draft stays local only — clears after insert or close."*
5. Click **Insert into field**.
6. **Verify:**
   - The edited multi-line report inserts directly into **Impression (Rich Editor)** (`contenteditable`).
   - The Dictation Panel textarea clears immediately, and its tab-local `sessionStorage` draft (`oosai_lite_panel_draft_v1`) is deleted.
   - *(Optional: You can also test **Copy** to copy to clipboard, which logs a PHI-free `PANEL_COPIED` event with character count only.)*

---

### Script (4) — OneHealth EMR Smart Fill (Structured OP Auto-Fill + 1-Click Undo)

- **Target Page:** `http://<LAN_IP>:4201/#/forms/op-queue`
- **Step 1 — Open a Test Patient OP Consultation Form:**
  - Click the floating **`+ Add / Switch Test Patient`** helper pill at the **bottom-left** of the OneHealth sandbox, then click **Open** next to **Mr. Arun Kumar** (`OP-2026-001`, Dr. Rajesh Sharma — General Medicine).
  - *(Other built-in templates: **Mrs. Lakshmi Devi** `OP-2026-002` for Cardiology, **Ms. Priya Menon** `OP-2026-003` for OBG Women Wellness.)*
- **Step 2 — Open the OneHealth Smart Fill Drawer:**
  - Once the OP consultation form renders, notice the floating OOSAI-Lite pill at the **bottom-right** now reveals the **✨ Smart Fill** button.
  - Click **✨ Smart Fill** to open the structured OP drawer.

#### Option A — Live Microphone (Read Aloud)

Click **● Start** (or toggle **Hands-Free: ON** and start with *"Start recording"*), read the script below for **Mr. Arun Kumar**, then click **■ Stop & Fill** (or say *"Stop recording"* in Hands-Free mode):

> Vitals: temperature 101.2, pulse 92, blood pressure 130 over 84, SpO2 98, height 172, weight 74, pain score 4.
> Allergies: Penicillin.
> Complaints: fever for 3 days, dry cough for 5 days, headache for 2 days.
> Habits: smoking regular current 5 cigarettes per day, alcohol occasional previous 60 ml per day.
> General examination: pallor.
> Investigations: CBC, chest x-ray, lipid profile.
> Provisional diagnosis: viral fever.
> Medications: tablet Dolo 650 mg twice daily after food for 5 days, tablet Azithromycin 500 mg once daily after food for 3 days, tablet Pantoprazole 40 mg once daily before food for 5 days.
> Patient advice: drink plenty of fluids, adequate rest.
> Referred to doctor: Dr. David Thomas.
> Remove Azithromycin. Remove lipid profile. Remove headache. Remove alcohol.
> Follow up after 5 days.

#### Option B — Zero-Mic Instant Demo (`🎤 Dictaphone WAV`)

Inside the **OneHealth Smart Fill** drawer, click **🎤 Dictaphone WAV** and select one of the matching pre-generated WAV files:
- For **Mr. Arun Kumar** (Gen Med): `tests/e2e/audio/patient1_arun_genmed.wav`
- For **Mrs. Lakshmi Devi** (Cardiology): `tests/e2e/audio/patient2_lakshmi_cardio.wav`
- For **Ms. Priya Menon** (OBG + Unmatched medication review): `tests/e2e/audio/patient3_priya_obg_undo.wav`

#### What to Verify in OneHealth Smart Fill

1. **Auto-Filled Sections (No Auto-Submit):** Vitals, Allergies, Complaints, Habits, General Examination, Investigations, Diagnosis, Medications, Advice, and Referral populate automatically — and the form is **never** auto-submitted.
2. **Applied Voice Removals:** `Azithromycin`, `lipid profile`, `headache`, and `alcohol` appear as red strikethrough chips and are excluded from the filled form.
3. **Unmatched Master Items Warning:** When testing **Ms. Priya Menon** (`patient3_priya_obg_undo.wav`), the fictional drug `Zyxophilin 999 mg` is flagged under **Unmatched Master Items (Review Required)** instead of silently guessing a catalog drug.
4. **1-Click Undo:** Click **↩ 1-Click Undo Fill** to revert every auto-filled section cleanly in one click.

---

## 8. Viewing the Workstation Audit in `/admin` (and Getting Your LAN Admin Login)

Doctors never log in, but the **Hospital IT Audit Console** at `http://<LAN_IP>:8788/admin` enforces strict `ADMIN` authentication bound to your admin browser device identity (plus non-extractable IndexedDB ECDSA P-256 cryptographic attestation whenever accessed over HTTPS or `http://127.0.0.1` / `localhost`, where WebCrypto `crypto.subtle` is available).

### Step 1 — Create / Bootstrap an ADMIN Login for the LAN Database

`npm run start:lan` uses `backend/data/lan.sqlite` by default (unless `OOSAI_DB_PATH` is set) and starts with **zero** seeded users for security. Choose any of the three supported ways to obtain an `ADMIN` login:

1. **Recommended (works even while `npm run start:lan` is already running — SQLite WAL mode):**
   Run the user management CLI against `backend/data/lan.sqlite`:
   ```bash
   npm run manage:users -- --db backend/data/lan.sqlite bootstrap-admin \
     --username admin \
     --password 'HospitalAudit#2026!' \
     --name "Hospital IT Admin"
   ```
   *(Password policy: 12–128 chars, uppercase + lowercase + digit + special char, no spaces, must not contain the username, and must not be a demo password like `Admin@123`. Use `--password-env VAR` or `--password-stdin` to keep the password out of shell history.)*

2. **At `start:lan` startup via environment variables:**
   Pass both `OOSAI_BOOTSTRAP_ADMIN_USER` and `OOSAI_BOOTSTRAP_ADMIN_PASSWORD` when launching `npm run start:lan` (shown in Section 2). This creates the `ADMIN` account automatically on first boot if it does not already exist.

3. **Non-production local demo shortcut only (`OOSAI_SEED_DEMO=1`):**
   If `NODE_ENV` is not `production` and `backend/data/lan.sqlite` has zero users, starting with `OOSAI_SEED_DEMO=1` seeds `admin` / `Admin@123`. *(Forbidden when `NODE_ENV=production`, and skipped if users already exist — prefer Method 1 or 2.)*

### Step 2 — Sign In to `http://<LAN_IP>:8788/admin`

Enter all **three** fields on first sign-in from your admin browser:
1. **Admin Username** (e.g. `admin`)
2. **Admin Password** (e.g. `HospitalAudit#2026!`)
3. **Workstation Enrollment Key (first-time setup)** — the exact `OOSAI_ENROLLMENT_KEY` value you used when launching `npm run start:lan` (binds your admin browser device key once; subsequent logins from the same browser do not need it).

Click **Sign In to Audit Console**.

### Step 3 — Where to See the Workstation Audit

Once signed in, inspect these sections on `/admin`:

1. **Top KPI Cards:**
   - **Server RSS RAM** (~40–65 MB for standalone `npm run start:backend`; higher during `npm run start:lan` because one Node process also hosts the OneHealth sandbox, demo site, download server, and extension packager), **GPU Required** (`No (0%)`), **Audio Sent to Server** (`0 Bytes`), **Active Workstations**, **Total Audit Events**, **Failed Auth (24h)**, and **Audit Hash Chain** (`Verified (...)`).
2. **Enrolled Workstations & Browsers** table:
   - Shows every silently enrolled browser workstation (`Workstation` e.g. `OP-WS-...` or your policy `workstationName`, `User` shown as `ws:<WORKSTATION_NAME>`, `Browser` version, `Status: ACTIVE`, `Last Seen (Local)` with UTC tooltip, and a one-click **Revoke** button to immediately invalidate a workstation's tokens).
3. **Server-Side Audit Trail** table (filter by **Event Type**, **User**, **Workstation**, **Browser**, or **From / To (Local)**):
   - **`DEVICE_ENROLL`** & **`DEVICE_AUTH`** — silent zero-login workstation registration and token issuance when you loaded the extension.
   - **`CATALOG_SYNC`** — initial OneHealth master catalog sync (e.g. `v1 (40 Rx)`).
   - **`DICTATION_STARTED`** — shows `mode` (`voice-typing`, `dictation-panel`, `smart-fill`), `target` (`textarea`, `input`, `contenteditable`, `iframe-editor`, `panel`, `onehealth-form`), short `model` name (`whisper-base.en` or `whisper-tiny.en`), `host` (`<LAN_IP>`), and `src` (`button`, `hotkey`, `popup`, `panel`, `hands-free`).
   - **`TEXT_INSERTED`** — shows `mode`, `chars` (character count only), `target`, `model`, and `host`. **Verify zero dictated clinical/radiology text or PHI appears anywhere in any row!**
   - **`DICTATION_STOPPED`** — shows `mode`, `chars`, `dur` (seconds), `target`, `model`, and `host`.
   - **`PANEL_COPIED`** — logged if you clicked **Copy** in the Dictation Panel (`mode: dictation-panel`, character count only, `target: clipboard`).
   - **`FORM_AUTOFILLED`** & **`FORM_UNDONE`** — logged during OneHealth Smart Fill (`FORM_AUTOFILLED` records visit ref, `filled:` / `removed:` section counts, `F:<filled> U:<unmatched> R:<removed>`, and latency — never drug names or patient text; `FORM_UNDONE` records reverted count on 1-Click Undo).
4. **Tamper-Evident Integrity & Export:**
   - Click **Full Verify** in the Server-Side Audit Trail header to run a full SHA-256 chain verification across all rows.
   - Click **Export CSV** for an audited CSV export of the filtered trail.
   - Or verify read-only from the terminal:
     ```bash
     npm run verify:audit -- --db backend/data/lan.sqlite
     ```

---

## 9. Terminology Correction & Maturation Studio Walkthrough (`/admin` → Terminology Studio)

1. **Automatic Specialty Routing & Floating Pill Badge:**
   - Open `http://<LAN_IP>:4202/radiology` — notice the compact **`Radiology`** badge on the floating pill (auto-routed via `/radiology` + `RAD-*` rules). Click the badge anytime to override the specialty for the current tab without losing cursor focus.
   - High-confidence radiology errors auto-apply silently; medium-confidence or LASA-guarded terms (like `hypertension/hypotension`, `ileum/ilium`, `left/right`, `metformin/metronidazole`) never silently overwrite and instead surface a non-intrusive quick-fix chip (`"plural" → "pleural"? [Apply] [×]`) or amber inline suggestion in the Dictation Panel.
2. **Teach a New Term → Review → Dry-Run → Publish → Sync → Rollback:**
   - Click **Panel** → **`+ Teach`** (or Toolbar Icon → **Settings** → *Teach a New Medical Term*) and submit e.g. `sub carinal` → `subcarinal` under `Radiology` (note that digits, dates, UHIDs, names, or unrelated rewrites are blocked immediately by the dual-layer PHI firewall).
   - Sign in to `/admin` → click the **Terminology Studio** tab → open **3. Maturation Queue** → click **Approve** (or edit inline & Approve).
   - Open **4. Dry-Run Playground & Releases** → test a sample radiology transcript to preview green Auto-Applied, amber Suggestions, and red LASA-Protected badges → click **Publish New Release** (creates immutable v2 with SHA-256 checksum & ETag `304` sync).
   - Workstations sync v2 automatically on next refresh and apply the newly matured term; click **Rollback** next to v1 anytime to restore the exact prior release instantly.
3. **CLI Alternative (`npm run manage:terms`):**
   ```bash
   npm run manage:terms -- --db backend/data/lan.sqlite status
   npm run manage:terms -- --db backend/data/lan.sqlite queue
   npm run manage:terms -- --db backend/data/lan.sqlite approve 1
   npm run manage:terms -- --db backend/data/lan.sqlite dry-run --specialty radiology --text "No plural effusion or sub carinal node."
   npm run manage:terms -- --db backend/data/lan.sqlite publish --notes "Added subcarinal rule"
   npm run manage:terms -- --db backend/data/lan.sqlite rollback 1
   ```
