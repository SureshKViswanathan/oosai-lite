/**
 * Lightweight Intranet Audit & Workstation Monitoring Dashboard (/admin)
 * - Zero external CDN dependencies (100% intranet-safe)
 * - Zero inline scripts or inline styles (strict CSP: script-src 'self'; style-src 'self'; frame-ancestors 'none')
 * - Non-extractable WebCrypto ECDSA P-256 device private key persisted in IndexedDB (with automatic JWK migration)
 * - Enforces ADMIN user + browser + device Bearer authentication (no unauthenticated bypass!)
 * - Single-flight sign-in with live lockout retryAfterSec countdown
 * - Local timezone rendering with zone indicator + exact UTC tooltip
 * - Active lockouts & 24h failed-login visibility with one-click ADMIN Unlock
 * - Full audit filtering (event type, user, workstation, browser, date range), keyset "Load More" pagination,
 *   readable reason/metadata details, incremental chain status + explicit Full Verify, and audited CSV export
 * - Escapes all rendered fields to prevent Stored XSS
 */

export function renderAdminDashboardHtml() {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>OOSAI-Lite Intranet Audit &amp; Workstation Console</title>
<link rel="stylesheet" href="/admin/admin.css" />
</head>
<body>
<header>
  <div>
    <h1>OOSAI-Lite &mdash; Zero-GPU Intranet Audit Console</h1>
    <div class="subhead">Browser-First WASM STT &bull; Zero Audio to Server &bull; Authenticated Workstation &amp; Browser Governance</div>
  </div>
  <div class="header-actions">
    <span class="pill">CPU-ONLY &bull; ZERO AUDIO</span>
    <span id="tzBadge" class="pill pill-muted">TZ: Local</span>
    <span id="adminUserBadge" class="user-badge"></span>
    <button id="btnAdminLogout" class="ghost hidden" type="button">Sign Out</button>
  </div>
</header>
<main>
  <section id="loginSection" class="card login-panel">
    <h2 class="panel-title">Hospital IT Admin Sign-In</h2>
    <div class="hint">Audit logs and workstation controls require authenticated ADMIN credentials bound to this browser.</div>
    <form id="adminLoginForm" class="login-form">
      <input id="adminUser" placeholder="Admin Username" autocomplete="username" />
      <input id="adminPass" type="password" placeholder="Admin Password" autocomplete="current-password" />
      <input id="adminEnrollKey" type="password" placeholder="Workstation Enrollment Key (first-time setup)" autocomplete="off" />
      <button id="btnAdminLogin" type="submit">Sign In to Audit Console</button>
    </form>
    <div id="loginMsg" class="msg" role="alert"></div>
  </section>

  <section id="dashboardSection" class="hidden">
    <nav class="studio-tabs" aria-label="Console Sections">
      <button id="btnTabAudit" class="tab-btn active" type="button" data-main-tab="audit">Audit &amp; Workstations</button>
      <button id="btnTabTerminology" class="tab-btn" type="button" data-main-tab="terminology">
        Terminology Studio <span id="termQueueBadge" class="tab-badge hidden">0</span>
      </button>
      <button id="btnTabProfiles" class="tab-btn" type="button" data-main-tab="profiles">
        Doctor Profiles <span id="profilesCountBadge" class="tab-badge hidden">0</span>
      </button>
      <button id="btnTabFormulary" class="tab-btn" type="button" data-main-tab="formulary">
        Drug Formulary <span id="formularyCountBadge" class="tab-badge hidden">0</span>
      </button>
      <button id="btnTabTemplates" class="tab-btn" type="button" data-main-tab="templates">
        Voice Templates <span id="templatesCountBadge" class="tab-badge hidden">0</span>
      </button>
    </nav>

    <div id="tabPanelAudit">
    <div class="grid" id="kpis"></div>

    <div class="card section-gap">
      <div class="card-header-bar">
        <div>
          <h3 class="card-title-inline">Failed Logins &amp; Active Lockouts</h3>
          <div id="failedSummaryLine" class="hint">Checking recent failed authentication activity...</div>
        </div>
        <div class="bar-actions">
          <button id="btnShowFailedLogs" class="ghost" type="button">Filter Failed Auth</button>
        </div>
      </div>
      <div id="failedReasonChips" class="chips"></div>
      <div class="table-wrap">
        <table>
          <thead><tr><th>Scope</th><th>Target (User / IP)</th><th>Locked Until (Local)</th><th>Remaining</th><th>Action</th></tr></thead>
          <tbody id="lockoutsBody"></tbody>
        </table>
      </div>
      <form id="manualUnlockForm" class="inline-form">
        <select id="unlockScope" aria-label="Unlock scope">
          <option value="username">Username</option>
          <option value="ip">IP Address</option>
        </select>
        <input id="unlockTarget" placeholder="Unlock username or IP (e.g. dr.sharma or 10.10.1.5)" />
        <button id="btnManualUnlock" class="ghost" type="submit">Unlock</button>
        <span id="unlockFeedback" class="hint"></span>
      </form>
    </div>

    <div class="row">
      <div class="card">
        <div class="card-header-bar">
          <div>
            <h3 class="card-title-inline">Enrolled Workstations &amp; Browsers</h3>
            <div id="extComplianceSummaryLine" class="hint">Checking extension version compliance...</div>
          </div>
          <div class="bar-actions">
            <span id="extComplianceBadge" class="pill pill-muted">Extension v-</span>
            <a class="pill link-pill" href="/update" target="_blank" rel="noopener">Update Page</a>
          </div>
        </div>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Workstation</th><th>User</th><th>Browser</th><th>Extension</th><th>AI Profile</th><th>Status</th><th>Last Seen (Local)</th><th>Action</th></tr></thead>
            <tbody id="devicesBody"></tbody>
          </table>
        </div>
      </div>
      <div class="card">
        <h3 class="card-title">Usage by Doctor</h3>
        <div class="table-wrap">
          <table>
            <thead><tr><th>Doctor</th><th>Auto-Fills</th><th>Fields Filled</th><th>Removes</th><th>Unmatched</th><th>Failed Auth</th></tr></thead>
            <tbody id="doctorsBody"></tbody>
          </table>
        </div>
      </div>
    </div>

    <div class="card section-gap">
      <div class="card-header-bar">
        <div>
          <h3 class="card-title-inline">Mirrored Local AI Models &amp; Verified en-IN Profiles</h3>
          <div id="mirroredModelsSummaryLine" class="hint">Checking local intranet model mirror (/api/v1/models/manifest.json)...</div>
        </div>
        <div class="bar-actions">
          <span class="badge ok">100% In-Browser &bull; 0 Audio TX</span>
        </div>
      </div>
      <div id="verifiedEnInProfilesChips" class="chips"></div>
      <div class="table-wrap table-scroll">
        <table>
          <thead><tr><th>Model ID</th><th>License</th><th>Files</th><th>Mirror Size</th></tr></thead>
          <tbody id="mirroredModelsBody"><tr><td colspan="4">Loading mirrored models...</td></tr></tbody>
        </table>
      </div>
    </div>

    <div class="card">
      <div class="card-header-bar">
        <div>
          <h3 class="card-title-inline">Server-Side Audit Trail</h3>
          <div id="chainStatusMsg" class="chain-msg"></div>
        </div>
        <div class="bar-actions">
          <button id="btnVerifyChain" class="ghost" type="button">Full Verify</button>
          <button id="btnExportCsv" class="ghost" type="button">Export CSV</button>
          <button id="btnRefresh" type="button">Refresh</button>
        </div>
      </div>

      <form id="auditFilterForm" class="filter-bar">
        <label class="filter-field">
          <span>Event Type</span>
          <select id="filterEventType">
            <option value="">All Events</option>
            <option value="AUTH_FAILED,AUTH_LOCKED_OUT,AUTH_RATE_LIMITED,DEVICE_REJECTED,REFRESH_TOKEN_REUSE,AUDIO_POLICY_BLOCKED">All Failed / Blocked / Security</option>
          </select>
        </label>
        <label class="filter-field">
          <span>User</span>
          <select id="filterUser">
            <option value="">All Users</option>
          </select>
        </label>
        <label class="filter-field">
          <span>Workstation</span>
          <select id="filterWorkstation">
            <option value="">All Workstations</option>
          </select>
        </label>
        <label class="filter-field">
          <span>Browser</span>
          <select id="filterBrowser">
            <option value="">All Browsers</option>
          </select>
        </label>
        <label class="filter-field">
          <span>From (Local)</span>
          <input id="filterFrom" type="datetime-local" />
        </label>
        <label class="filter-field">
          <span>To (Local)</span>
          <input id="filterTo" type="datetime-local" />
        </label>
        <div class="filter-actions">
          <button id="btnApplyFilters" type="submit">Apply</button>
          <button id="btnResetFilters" class="ghost" type="button">Reset</button>
        </div>
      </form>

      <div id="auditActionMsg" class="action-msg"></div>

      <div class="table-wrap">
        <table>
          <thead>
            <tr>
              <th id="timeColHeader">Time (Local)</th>
              <th>Event</th>
              <th>User / Doctor</th>
              <th>Workstation</th>
              <th>Browser</th>
              <th>Details / Reason</th>
              <th>Visit / Fill / Latency</th>
            </tr>
          </thead>
          <tbody id="logsBody"></tbody>
        </table>
      </div>

      <div class="pagination-bar">
        <span id="logsCountInfo" class="hint">Showing 0 events</span>
        <button id="btnLoadMore" class="ghost hidden" type="button">Load More</button>
      </div>
    </div>
    </div><!-- /#tabPanelAudit -->

    <div id="tabPanelTerminology" class="hidden">
      <div class="card section-gap">
        <div class="card-header-bar">
          <div>
            <h3 class="card-title-inline">Medical Terminology Correction &amp; Maturation Studio</h3>
            <div id="termStudioSummaryLine" class="hint">Loading server terminology configuration...</div>
          </div>
          <div class="bar-actions">
            <span id="termCeilingBadge" class="pill">Ceiling: LOCAL_PACKS</span>
            <span id="termActiveRelBadge" class="pill pill-muted">Release v1</span>
            <button id="btnRefreshTerminology" class="ghost" type="button">Refresh Studio</button>
          </div>
        </div>
        <div class="sub-tabs" role="tablist">
          <button id="btnSubConfig" class="sub-tab-btn active" type="button" data-term-sub="config">1. Config &amp; Routing</button>
          <button id="btnSubPacks" class="sub-tab-btn" type="button" data-term-sub="packs">2. Specialty Packs &amp; LASA Guard</button>
          <button id="btnSubQueue" class="sub-tab-btn" type="button" data-term-sub="queue">3. Maturation Queue <span id="subQueueBadge" class="tab-badge hidden">0</span></button>
          <button id="btnSubDryRun" class="sub-tab-btn" type="button" data-term-sub="dryrun">4. Dry-Run Playground &amp; Releases</button>
        </div>
        <div id="termStudioMsg" class="action-msg"></div>
      </div>

      <!-- Sub-tab 1: Config & Routing -->
      <div id="termPanelConfig">
        <div class="row">
          <div class="card">
            <h3 class="card-title">Execution Tier &amp; Security Ceilings</h3>
            <div id="termCeilingNote" class="hint section-gap">Environment hard ceilings cannot be escalated from the web UI.</div>
            <form id="termConfigForm" class="studio-form">
              <label class="filter-field">
                <span>Terminology Correction Mode</span>
                <select id="termModeSelect">
                  <option value="OFF">OFF — Exact built-in/policy/user rules only</option>
                  <option value="LOCAL_PACKS">LOCAL_PACKS — Local Specialty Packs + SymSpell/Phonetic + LASA (Zero text leaves PC)</option>
                  <option value="SERVER_TEXT">SERVER_TEXT — Text-Only CPU Intranet Refiner (Zero audio, Zero retention)</option>
                </select>
              </label>
              <div class="row-two">
                <label class="filter-field">
                  <span>Auto-Apply Threshold (0.50–1.00)</span>
                  <input id="termAutoThreshold" type="number" min="0.5" max="1" step="0.01" value="0.92" />
                </label>
                <label class="filter-field">
                  <span>Suggestion Threshold (0.40–1.00)</span>
                  <input id="termSuggestThreshold" type="number" min="0.4" max="1" step="0.01" value="0.78" />
                </label>
              </div>
              <label class="check-row">
                <input id="termPassiveCheck" type="checkbox" />
                <span>Enable opt-in PHI-scrubbed passive edit-diff learning <span id="termPassiveCeilingHint" class="meta-detail"></span></span>
              </label>
              <label class="check-row">
                <input id="termUseLlmCheck" type="checkbox" />
                <span>Enable optional intranet/VPC LLM adapter in SERVER_TEXT mode <span id="termLlmStatusHint" class="meta-detail"></span></span>
              </label>
              <div class="bar-actions">
                <button id="btnSaveTermConfig" type="submit">Save Configuration</button>
              </div>
            </form>
          </div>

          <div class="card">
            <div class="card-header-bar">
              <div>
                <h3 class="card-title-inline">Automatic Specialty Routing Rules</h3>
                <div class="hint">Evaluated by priority ASC; doctors can also override per tab on the floating pill.</div>
              </div>
              <button id="btnSaveRoutingRules" type="button">Save Routing</button>
            </div>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Priority</th><th>Match Type</th><th>Pattern</th><th>Specialty Packs</th><th>Action</th></tr></thead>
                <tbody id="termRoutingBody"></tbody>
              </table>
            </div>
            <form id="addRoutingForm" class="inline-form">
              <input id="routePriority" type="number" min="1" max="9999" value="25" placeholder="Priority" class="input-sm" />
              <select id="routeMatchType" aria-label="Route match type">
                <option value="url_path">url_path</option>
                <option value="domain">domain</option>
                <option value="workstation_prefix">workstation_prefix</option>
              </select>
              <input id="routePattern" placeholder="Pattern (e.g. /radiology, pacs.*, RAD-*)" />
              <input id="routePacks" placeholder="Packs CSV (e.g. radiology,hospital-masters)" />
              <button id="btnAddRouteRule" class="ghost" type="submit">Add Rule</button>
            </form>
          </div>
        </div>
      </div>

      <!-- Sub-tab 2: Specialty Packs & LASA Guard -->
      <div id="termPanelPacks" class="hidden">
        <div class="card section-gap">
          <div class="card-header-bar">
            <div>
              <h3 class="card-title-inline">Specialty Packs</h3>
              <div class="hint">Toggle packs on/off or harvest hospital Drug/Lab/ICD-10 masters into <code>hospital-masters</code>.</div>
            </div>
            <div class="bar-actions">
              <button id="btnHarvestMasters" type="button">Harvest Hospital Masters</button>
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>Pack Key</th><th>Display Name</th><th>Source</th><th>Exact</th><th>Canonical</th><th>LASA</th><th>Enabled</th><th>Action</th></tr></thead>
              <tbody id="termPacksBody"></tbody>
            </table>
          </div>
        </div>

        <div class="row">
          <div class="card">
            <h3 class="card-title">Search &amp; Manage Pack Rules</h3>
            <form id="ruleFilterForm" class="inline-form">
              <select id="termRulePackFilter" aria-label="Filter by pack">
                <option value="">All Packs</option>
              </select>
              <select id="termRuleTypeFilter" aria-label="Filter by rule type">
                <option value="">All Types</option>
                <option value="exact">exact</option>
                <option value="canonical">canonical</option>
                <option value="lasa_block">lasa_block</option>
              </select>
              <input id="termRuleSearch" placeholder="Search phrase..." />
              <button id="btnSearchRules" class="ghost" type="submit">Search</button>
            </form>
            <div class="table-wrap table-scroll">
              <table>
                <thead><tr><th>Pack</th><th>Type</th><th>From / Term</th><th>To</th><th>Source</th><th>Action</th></tr></thead>
                <tbody id="termRulesBody"></tbody>
              </table>
            </div>
            <div class="card-header-bar">
              <span id="termRulesPageInfo" class="hint">Showing 0 of 0</span>
              <div class="bar-actions">
                <button id="btnTermRulesPrev" class="ghost" type="button" disabled>&larr; Prev</button>
                <button id="btnTermRulesNext" class="ghost" type="button" disabled>Next &rarr;</button>
              </div>
            </div>
            <form id="addRuleForm" class="inline-form">
              <select id="newRulePack" aria-label="New rule pack"></select>
              <select id="newRuleType" aria-label="New rule type">
                <option value="exact">exact</option>
                <option value="canonical">canonical</option>
                <option value="lasa_block">lasa_block</option>
              </select>
              <input id="newRuleFrom" placeholder="Spoken / Term A" />
              <input id="newRuleTo" placeholder="Replacement / Term B" />
              <button id="btnAddTermRule" type="submit">Add Rule</button>
            </form>
          </div>

          <div class="card">
            <h3 class="card-title">Bulk CSV / JSON Pack Import &amp; LASA Guard</h3>
            <div class="hint">Paste CSV (<code>from,to,rule_type</code>), arrow lines (<code>from =&gt; to</code>), or JSON array. LASA pairs are auto-protected.</div>
            <form id="importPackForm" class="studio-form">
              <label class="filter-field">
                <span>Target Specialty Pack</span>
                <select id="importPackSelect"></select>
              </label>
              <textarea id="importRulesText" rows="5" placeholder="sub carinal => subcarinal&#10;fibro adenoma,fibroadenoma,exact"></textarea>
              <div class="bar-actions">
                <input id="importRulesFile" type="file" accept=".csv,.json,.txt" />
                <button id="btnImportPackRules" type="submit">Import Rules</button>
              </div>
            </form>
            <h4 class="sub-heading">Active LASA / Clinical-Contrast Blocklist</h4>
            <div id="termLasaChips" class="chips"></div>
          </div>
        </div>
      </div>

      <!-- Sub-tab 3: Maturation Review Queue -->
      <div id="termPanelQueue" class="hidden">
        <div class="card">
          <div class="card-header-bar">
            <div>
              <h3 class="card-title-inline">Candidate Maturation Review Queue</h3>
              <div class="hint">PHI-scrubbed doctor Teach &amp; opt-in passive candidates sorted by distinct workstations &amp; hits. Approve/Edit &amp; Approve before publishing.</div>
            </div>
            <div class="bar-actions">
              <select id="candStatusFilter" aria-label="Candidate status filter">
                <option value="pending">Pending Review</option>
                <option value="approved">Approved</option>
                <option value="rejected">Rejected</option>
                <option value="all">All</option>
              </select>
              <button id="btnRefreshQueue" class="ghost" type="button">Refresh Queue</button>
            </div>
          </div>
          <div class="table-wrap">
            <table>
              <thead><tr><th>ID</th><th>Spoken Phrase (Editable)</th><th>Replacement (Editable)</th><th>Specialty Pack</th><th>Origin</th><th>Hits / Workstations</th><th>Status</th><th>Decision</th></tr></thead>
              <tbody id="termCandidatesBody"></tbody>
            </table>
          </div>
        </div>
      </div>

      <!-- Sub-tab 4: Dry-Run Playground & Releases -->
      <div id="termPanelDryRun" class="hidden">
        <div class="row">
          <div class="card">
            <h3 class="card-title">Dry-Run Playground (Tests Draft Rules Before Publish)</h3>
            <form id="dryRunForm" class="studio-form">
              <div class="row-two">
                <label class="filter-field">
                  <span>Specialty Pack</span>
                  <select id="dryRunSpecialty"></select>
                </label>
                <label class="filter-field">
                  <span>Engine Mode</span>
                  <select id="dryRunMode">
                    <option value="LOCAL_PACKS">LOCAL_PACKS (Local SymSpell + Phonetic + LASA)</option>
                    <option value="SERVER_TEXT">SERVER_TEXT (CPU Context Ontology + LASA)</option>
                    <option value="OFF">OFF (Exact Only)</option>
                  </select>
                </label>
              </div>
              <label class="filter-field">
                <span>Sample Clinical / Radiology Transcript</span>
                <textarea id="dryRunText" rows="4" placeholder="Paste sample transcript, e.g. Bilateral lungs are clear. No plural effusion, mild hypertension, possible sub carinal node."></textarea>
              </label>
              <div class="bar-actions">
                <button id="btnRunDryRun" type="submit">Run Dry-Run</button>
              </div>
            </form>
            <div id="dryRunResultBox" class="dry-run-box hidden">
              <div class="label">Refined Output Preview</div>
              <div id="dryRunRefinedText" class="dry-run-preview"></div>
              <div id="dryRunMetaLine" class="hint"></div>
              <div class="label">Auto-Applied (High Confidence / Exact)</div>
              <div id="dryRunAutoChips" class="chips"></div>
              <div class="label">Suggestions (Medium Confidence / Ambiguous)</div>
              <div id="dryRunSuggestChips" class="chips"></div>
              <div class="label">LASA Safety Guard Protected (Never Silently Flipped)</div>
              <div id="dryRunLasaChips" class="chips"></div>
            </div>
          </div>

          <div class="card">
            <h3 class="card-title">Immutable Releases &amp; 1-Click Rollback</h3>
            <form id="publishReleaseForm" class="inline-form">
              <input id="publishNotes" placeholder="Release notes (e.g. Approved radiology subcarinal rule)" />
              <button id="btnPublishRelease" type="submit">Publish New Release</button>
            </form>
            <div class="table-wrap">
              <table>
                <thead><tr><th>Version</th><th>Rules</th><th>SHA-256</th><th>Published</th><th>Notes</th><th>Action</th></tr></thead>
                <tbody id="termReleasesBody"></tbody>
              </table>
            </div>
          </div>
        </div>
      </div>
    </div><!-- /#tabPanelTerminology -->

    <div id="tabPanelProfiles" class="hidden">
      <div class="card section-gap">
        <div class="card-header-bar">
          <div>
            <h3 class="card-title-inline">Roaming Doctor Profiles &amp; Personal Pronunciation Dictionaries</h3>
            <div id="profilesSummaryLine" class="hint">Loading doctor profiles...</div>
          </div>
          <div class="bar-actions">
            <button id="btnRefreshProfiles" class="ghost" type="button">Refresh Profiles</button>
          </div>
        </div>
        <div class="profiles-settings-row">
          <label class="check-row">
            <input id="allowSelfServiceProfilesCheck" type="checkbox" checked />
            <span>Allow Self-Service Profile Creation (doctors can create their own roaming profile from the extension)</span>
          </label>
        </div>
        <div id="profilesStudioMsg" class="action-msg"></div>
      </div>

      <div class="card section-gap">
        <h3 class="card-title">Create Doctor Profile</h3>
        <div class="hint">Pre-provision a roaming doctor profile with an optional 4-digit PIN (scrypt-hashed, rate-limited).</div>
        <form id="createProfileForm" class="inline-form">
          <input id="newProfileId" placeholder="Profile ID (e.g. dr.patel)" maxlength="48" />
          <input id="newProfileDisplayName" placeholder="Display Name (e.g. Dr. Anita Patel)" maxlength="80" />
          <input id="newProfileSpecialty" placeholder="Specialty Pack (optional, e.g. radiology)" maxlength="40" />
          <input id="newProfilePin" type="password" inputmode="numeric" maxlength="4" placeholder="4-digit PIN (optional)" class="input-pin" />
          <button id="btnCreateProfile" type="submit">Create Profile</button>
        </form>
      </div>

      <div class="card">
        <h3 class="card-title">Registered Doctor Profiles</h3>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Profile ID</th>
                <th>Display Name</th>
                <th>Specialty</th>
                <th>PIN</th>
                <th>Rules</th>
                <th>Version</th>
                <th>Status</th>
                <th>Last Seen (Local)</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody id="doctorProfilesBody"></tbody>
          </table>
        </div>
      </div>
    </div><!-- /#tabPanelProfiles -->

    <div id="tabPanelFormulary" class="hidden">
      <div class="card section-gap">
        <div class="card-header-bar">
          <div>
            <h3 class="card-title-inline">Indian Drug Formulary Manager</h3>
            <div id="formularySummaryLine" class="hint">Loading offline Indian pharmacy formulary stats...</div>
          </div>
          <div class="bar-actions">
            <span id="formularyVersionBadge" class="pill pill-muted">v2</span>
            <button id="btnRefreshFormulary" class="ghost" type="button">Refresh Formulary</button>
          </div>
        </div>
        <div id="formularyStatsChips" class="chips"></div>
        <div id="formularyStudioMsg" class="action-msg"></div>
      </div>

      <div class="row">
        <div class="card">
          <h3 class="card-title">Search Formulary Brands &amp; Molecules</h3>
          <form id="formularySearchForm" class="inline-form">
            <input id="formularyQuery" placeholder="Search brand or molecule (e.g. Foracort, Asthalin, Telma)..." />
            <select id="formularySpecFilter" aria-label="Filter by specialty">
              <option value="">All Specialties</option>
            </select>
            <select id="formularyFormFilter" aria-label="Filter by dosage form">
              <option value="">All Forms</option>
              <option value="tablet">tablet</option>
              <option value="capsule">capsule</option>
              <option value="rotacaps">rotacaps</option>
              <option value="inhaler">inhaler</option>
              <option value="nasal_spray">nasal_spray</option>
              <option value="respules">respules</option>
              <option value="syrup">syrup</option>
              <option value="drops">drops</option>
              <option value="injection">injection</option>
              <option value="ointment">ointment</option>
              <option value="cream">cream</option>
              <option value="gel">gel</option>
              <option value="powder">powder</option>
              <option value="sachet">sachet</option>
            </select>
            <button id="btnSearchFormulary" class="ghost" type="submit">Search</button>
          </form>
          <div class="table-wrap table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Brand</th>
                  <th>Generic Molecule</th>
                  <th>Form</th>
                  <th>Strengths</th>
                  <th>Specialty</th>
                  <th>Safety / Source</th>
                </tr>
              </thead>
              <tbody id="formularyTableBody"></tbody>
            </table>
          </div>
          <div class="card-header-bar">
            <span id="formularyPageInfo" class="hint">Showing 0 of 0</span>
            <div class="bar-actions">
              <button id="btnFormularyPrev" class="ghost" type="button" disabled>&larr; Prev</button>
              <button id="btnFormularyNext" class="ghost" type="button" disabled>Next &rarr;</button>
            </div>
          </div>
        </div>

        <div class="card">
          <h3 class="card-title">Bulk CSV / JSON Hospital Formulary Upload</h3>
          <div class="hint">
            Upload hospital pharmacy CSV (<code>brand,generic,form,strengths,specialty,lasaGroup,aliases</code>) or JSON array.
            ISMP LASA pairs are auto-protected and PHI rows are strictly rejected.
          </div>
          <form id="formularyImportForm" class="studio-form">
            <textarea id="formularyImportText" rows="7" placeholder="brand,generic,form,strengths,specialty&#10;Foracort 200,Budesonide + Formoterol,rotacaps,200,pulmonology"></textarea>
            <div class="bar-actions">
              <input id="formularyImportFile" type="file" accept=".csv,.json,.txt" />
              <button id="btnImportFormulary" type="submit">Import Formulary Entries</button>
            </div>
          </form>
        </div>
      </div>
    </div><!-- /#tabPanelFormulary -->

    <div id="tabPanelTemplates" class="hidden">
      <div class="card section-gap">
        <div class="card-header-bar">
          <div>
            <h3 class="card-title-inline">Department Voice Templates &amp; Dot-Macros</h3>
            <div id="templatesSummaryLine" class="hint">Loading department voice templates...</div>
          </div>
          <div class="bar-actions">
            <button id="btnRefreshTemplates" class="ghost" type="button">Refresh Templates</button>
          </div>
        </div>
        <div id="templatesStudioMsg" class="action-msg"></div>
      </div>

      <div class="row">
        <div class="card">
          <h3 class="card-title">Add / Override Department Voice Template</h3>
          <div class="hint">Templates are available across all workstations via voice (<code>insert &lt;trigger&gt; template</code>) or dot-macro (<code>.macro</code>). Strictly non-PHI.</div>
          <form id="deptTemplateForm" class="studio-form">
            <div class="row-two">
              <label class="filter-field">
                <span>Dot-Macro (e.g. .chest)</span>
                <input id="deptTplMacro" placeholder=".asthma" maxlength="25" />
              </label>
              <label class="filter-field">
                <span>Spoken Trigger Phrase</span>
                <input id="deptTplTrigger" placeholder="asthma plan" maxlength="80" />
              </label>
            </div>
            <div class="row-two">
              <label class="filter-field">
                <span>Title</span>
                <input id="deptTplTitle" placeholder="Bronchial Asthma OPD Action Plan" maxlength="100" />
              </label>
              <label class="filter-field">
                <span>Specialty</span>
                <input id="deptTplSpecialty" placeholder="pulmonology" maxlength="40" value="general-medicine" />
              </label>
            </div>
            <label class="filter-field">
              <span>Template Text</span>
              <textarea id="deptTplText" rows="5" placeholder="Enter clinical examination or OPD advice template text (zero PHI)..."></textarea>
            </label>
            <div class="bar-actions">
              <button id="btnSaveDeptTemplate" type="submit">Save Department Template</button>
            </div>
          </form>
        </div>

        <div class="card">
          <h3 class="card-title">Active Department Voice Templates</h3>
          <div class="table-wrap table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Macro</th>
                  <th>Spoken Trigger</th>
                  <th>Specialty</th>
                  <th>Preview</th>
                  <th>Source</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody id="deptTemplatesBody"></tbody>
            </table>
          </div>
        </div>
      </div>
    </div><!-- /#tabPanelTemplates -->
  </section>
</main>
<script src="/admin/admin.js" defer></script>
</body>
</html>`;
}

export function renderAdminDashboardCss() {
  return `:root {
  --bg: #0f172a;
  --card: #1e293b;
  --muted: #94a3b8;
  --text: #f8fafc;
  --accent: #38bdf8;
  --ok: #22c55e;
  --warn: #f59e0b;
  --err: #ef4444;
  --border: #334155;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  background: var(--bg);
  color: var(--text);
}
header {
  padding: 18px 28px;
  border-bottom: 1px solid var(--border);
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 12px;
}
h1 { margin: 0; font-size: 19px; }
.subhead { font-size: 12px; color: var(--muted); margin-top: 4px; }
.header-actions { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
.user-badge { font-size: 12px; color: #cbd5e1; }
.pill {
  font-size: 11.5px;
  padding: 4px 10px;
  border-radius: 999px;
  background: #0c4a6e;
  color: #7dd3fc;
  font-weight: 600;
}
.pill-muted {
  background: #1e293b;
  color: #cbd5e1;
  border: 1px solid var(--border);
}
.pill-ok {
  background: rgba(34, 197, 94, 0.18);
  color: #86efac;
  border: 1px solid rgba(34, 197, 94, 0.3);
}
.pill-warn {
  background: rgba(245, 158, 11, 0.18);
  color: #fde68a;
  border: 1px solid rgba(245, 158, 11, 0.35);
}
.link-pill {
  text-decoration: none;
  cursor: pointer;
}
.profiles-settings-row {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
}
.input-pin {
  min-width: 150px !important;
  max-width: 170px !important;
  flex: 0 0 auto !important;
}
main { padding: 24px 28px; max-width: 1400px; margin: 0 auto; }
.grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(190px, 1fr));
  gap: 14px;
  margin-bottom: 20px;
}
.section-gap { margin-bottom: 20px; }
.card {
  background: var(--card);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 16px;
  min-width: 0;
}
.panel-title { margin: 0 0 4px; font-size: 16px; }
.card-title { margin: 0 0 8px; font-size: 15px; }
.card-title-inline { margin: 0; font-size: 15px; }
.card-header-bar { display: flex; justify-content: space-between; align-items: flex-start; gap: 10px; flex-wrap: wrap; }
.bar-actions { display: flex; gap: 8px; flex-wrap: wrap; }
.hint { font-size: 12px; color: var(--muted); }
.label { font-size: 11.5px; color: var(--muted); text-transform: uppercase; letter-spacing: 0.05em; }
.val { font-size: 22px; font-weight: 700; margin-top: 6px; }
.val-ok { color: #86efac; }
.val-err { color: #fca5a5; }
.val-sub { font-size: 11px; color: var(--muted); margin-top: 3px; font-weight: 500; }
.sub-id { font-size: 11px; color: var(--muted); margin-top: 2px; }
.table-wrap { width: 100%; overflow-x: auto; margin-top: 10px; }
table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--border); vertical-align: top; }
th { color: var(--muted); font-weight: 600; white-space: nowrap; }
.nowrap { white-space: nowrap; }
.details-cell { max-width: 340px; word-break: break-word; line-height: 1.4; color: #e2e8f0; }
.reason-pill {
  display: inline-block;
  font-size: 11px;
  font-weight: 600;
  padding: 1px 6px;
  border-radius: 5px;
  background: rgba(148, 163, 184, 0.16);
  color: #e2e8f0;
  margin-right: 5px;
}
.reason-pill.err { background: rgba(239, 68, 68, 0.18); color: #fca5a5; }
.reason-pill.ok { background: rgba(34, 197, 94, 0.18); color: #86efac; }
.meta-detail { color: #94a3b8; font-size: 11.5px; }
.badge { padding: 2px 8px; border-radius: 6px; font-size: 11px; font-weight: 600; display: inline-block; white-space: nowrap; }
.ok { background: rgba(34, 197, 94, 0.16); color: #86efac; }
.warn { background: rgba(245, 158, 11, 0.16); color: #fde68a; }
.err { background: rgba(239, 68, 68, 0.16); color: #fca5a5; }
.info { background: rgba(56, 189, 248, 0.16); color: #bae6fd; }
.row { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: 16px; margin-bottom: 20px; }
@media (max-width: 960px) { .row { grid-template-columns: minmax(0, 1fr); } }
button {
  background: #0284c7;
  color: #fff;
  border: 0;
  padding: 7px 13px;
  border-radius: 6px;
  cursor: pointer;
  font-weight: 600;
  font-size: 12.5px;
}
button.danger { background: #dc2626; }
button.warn-btn { background: #d97706; }
button.ok-btn { background: #16a34a; }
button.ghost { background: #334155; }
button:disabled { opacity: 0.5; cursor: not-allowed; }
input, select {
  background: #0f172a;
  color: #fff;
  border: 1px solid var(--border);
  padding: 7px 10px;
  border-radius: 6px;
  font-size: 12.5px;
}
.login-panel { max-width: 430px; margin: 48px auto; display: flex; flex-direction: column; gap: 10px; }
.login-form { display: flex; flex-direction: column; gap: 10px; }
.msg { font-size: 12.5px; min-height: 18px; color: #fca5a5; }
.msg.info-msg { color: #7dd3fc; }
.chain-msg { font-size: 12px; color: #86efac; margin-top: 5px; min-height: 16px; }
.chain-msg.bad { color: #fca5a5; font-weight: 600; }
.action-msg { font-size: 12px; color: #7dd3fc; margin-top: 8px; min-height: 16px; }
.action-msg.err-msg { color: #fca5a5; }
.chips { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
.chip {
  font-size: 11.5px;
  padding: 3px 8px;
  border-radius: 999px;
  background: rgba(239, 68, 68, 0.14);
  color: #fca5a5;
  border: 1px solid rgba(239, 68, 68, 0.25);
}
.filter-bar {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(155px, 1fr));
  gap: 10px;
  margin-top: 12px;
  padding: 12px;
  background: #0f172a;
  border: 1px solid var(--border);
  border-radius: 8px;
  align-items: end;
}
.filter-field { display: flex; flex-direction: column; gap: 4px; font-size: 11px; color: var(--muted); }
.filter-field select, .filter-field input { width: 100%; }
.filter-actions { display: flex; gap: 6px; align-items: center; }
.inline-form { display: flex; gap: 8px; align-items: center; flex-wrap: wrap; margin-top: 12px; }
.inline-form input { min-width: 240px; flex: 1; max-width: 360px; }
.pagination-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--border);
}
.studio-tabs {
  display: flex;
  gap: 8px;
  margin-bottom: 16px;
  border-bottom: 1px solid var(--border);
  padding-bottom: 10px;
}
.tab-btn {
  background: #1e293b;
  color: #cbd5e1;
  border: 1px solid var(--border);
  padding: 8px 16px;
  border-radius: 8px;
}
.tab-btn.active {
  background: #0284c7;
  color: #fff;
  border-color: #38bdf8;
}
.tab-badge {
  display: inline-block;
  margin-left: 6px;
  padding: 1px 6px;
  border-radius: 999px;
  background: #f59e0b;
  color: #0f172a;
  font-size: 11px;
  font-weight: 700;
}
.sub-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-top: 12px;
}
.sub-tab-btn {
  background: #0f172a;
  color: #cbd5e1;
  border: 1px solid var(--border);
  padding: 6px 12px;
  border-radius: 6px;
  font-size: 12px;
}
.sub-tab-btn.active {
  background: #0369a1;
  color: #fff;
  border-color: #38bdf8;
}
.studio-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 8px;
}
.row-two {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}
.check-row {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: #e2e8f0;
  cursor: pointer;
}
.check-row input { width: auto; }
textarea {
  background: #0f172a;
  color: #fff;
  border: 1px solid var(--border);
  padding: 8px 10px;
  border-radius: 6px;
  font-size: 12.5px;
  font-family: inherit;
  width: 100%;
  resize: vertical;
}
.input-sm { width: 82px !important; min-width: 72px !important; flex: 0 0 auto !important; }
.table-scroll { max-height: 310px; overflow-y: auto; }
.sub-heading { margin: 14px 0 6px; font-size: 13px; color: #cbd5e1; }
.dry-run-box {
  margin-top: 14px;
  padding: 12px;
  background: #0f172a;
  border: 1px solid var(--border);
  border-radius: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.dry-run-preview {
  padding: 10px;
  background: #020617;
  border: 1px solid #334155;
  border-radius: 6px;
  font-size: 13px;
  line-height: 1.5;
  color: #f8fafc;
  white-space: pre-wrap;
}
.chip.ok-chip { background: rgba(34, 197, 94, 0.16); color: #86efac; border-color: rgba(34, 197, 94, 0.3); }
.chip.warn-chip { background: rgba(245, 158, 11, 0.18); color: #fde68a; border-color: rgba(245, 158, 11, 0.35); }
.chip.info-chip { background: rgba(56, 189, 248, 0.16); color: #bae6fd; border-color: rgba(56, 189, 248, 0.3); }
.cand-input { min-width: 110px; width: 100%; padding: 4px 7px; font-size: 12px; }
.hidden { display: none !important; }
`;
}

export function renderAdminDashboardJs() {
  return `(function () {
  'use strict';

  const IDENTITY_KEY = 'oosai_admin_device_v1';
  const SESSION_KEY = 'oosai_admin_session_v1';
  const KEY_DB_NAME = 'oosai_admin_identity_db';
  const KEY_STORE = 'keys';
  const PAGE_SIZE = 50;

  const FAILED_AUTH_FILTER =
    'AUTH_FAILED,AUTH_LOCKED_OUT,AUTH_RATE_LIMITED,DEVICE_REJECTED,REFRESH_TOKEN_REUSE,AUDIO_POLICY_BLOCKED';

  const REASON_LABELS = {
    INVALID_PASSWORD: 'Wrong password',
    UNKNOWN_USER: 'Unknown user',
    USER_DISABLED: 'User disabled',
    MISSING_ENROLLMENT_KEY: 'Missing enrollment key',
    INVALID_ENROLLMENT_KEY: 'Invalid enrollment key',
    DEVICE_REVOKED: 'Device revoked',
    DEVICE_BINDING_MISMATCH: 'Browser/device binding mismatch',
    REFRESH_DEVICE_BINDING_MISMATCH: 'Refresh device mismatch',
    INVALID_DEVICE_SIGNATURE: 'Invalid ECDSA attestation',
    ACCOUNT_LOCKED: 'Account locked out',
    IP_RATE_LIMITED: 'IP rate-limited',
    ROTATED_TOKEN_REPLAY: 'Rotated refresh token replay',
    REVOKED_TOKEN_REPLAY: 'Revoked refresh token replay',
    CONCURRENT_ROTATION_REPLAY: 'Concurrent refresh replay',
    ADMIN_UNLOCK: 'Admin unlock',
    ADMIN_DEVICE_REVOKE: 'Device revoked by admin',
    ADMIN_FORCE_LOGOUT_ALL: 'Admin force logout-all',
    SELF_LOGOUT_ALL: 'User logout-all',
    PASSWORD_RESET: 'Password reset',
    ACCOUNT_DISABLED: 'User disabled',
    ACCOUNT_ENABLED: 'User enabled',
    CSV_EXPORT: 'CSV audit export',
    PROFILE_PIN_LOCKED: 'Doctor profile PIN locked out',
    UNSPECIFIED: 'Unspecified (legacy row)',
  };

  let loginInFlight = false;
  let refreshInFlight = false;
  let loadMoreInFlight = false;
  let verifyInFlight = false;
  let exportInFlight = false;
  let unlockInFlight = false;
  let refreshSessionPromise = null;
  let lockoutTimer = null;
  let lockoutEndMs = 0;
  let activeLockoutsTimer = null;

  let loadedLogs = [];
  let nextBeforeId = null;
  let hasMoreLogs = false;
  let totalMatchedLogs = 0;

  let activeMainTab = 'audit';
  let activeTermSub = 'config';
  let termConfigState = null;
  let termRoutingDraft = [];
  let termPacksState = [];
  let doctorProfilesState = [];
  let allowSelfServiceProfilesState = true;
  let formularyOffset = 0;
  const FORMULARY_PAGE_SIZE = 50;
  let deptTemplatesState = [];

  const localTimeZone = (function () {
    try {
      const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Local';
      return tz === 'Asia/Calcutta' ? 'Asia/Kolkata' : tz;
    } catch {
      return 'Local';
    }
  })();

  const localTzShort = (function () {
    try {
      const parts = new Intl.DateTimeFormat(undefined, { timeZoneName: 'short' }).formatToParts(new Date());
      const tzPart = parts.find((p) => p.type === 'timeZoneName');
      return tzPart ? tzPart.value : localTimeZone;
    } catch {
      return localTimeZone;
    }
  })();

  const localDateFormatter = (function () {
    try {
      return new Intl.DateTimeFormat(undefined, {
        year: 'numeric',
        month: 'short',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
        timeZoneName: 'short',
      });
    } catch {
      return null;
    }
  })();

  function esc(v) {
    return String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function normalizeUtcIso(ts) {
    if (!ts) return '';
    const s = String(ts).trim();
    if (/^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?$/.test(s)) {
      return s.replace(' ', 'T') + 'Z';
    }
    if (/^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?$/.test(s)) {
      return s + 'Z';
    }
    return s;
  }

  function formatLocalTime(ts) {
    const iso = normalizeUtcIso(ts);
    if (!iso) return { text: '-', utc: '' };
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return { text: String(ts), utc: iso };
    const text = localDateFormatter ? localDateFormatter.format(d) : d.toLocaleString() + ' ' + localTzShort;
    return { text, utc: d.toISOString() };
  }

  function compareSemver(aRaw, bRaw) {
    const parse = (raw) => {
      const clean = String(raw || '').trim().replace(/^v/i, '');
      const m = /^(\\d+)(?:\\.(\\d+))?(?:\\.(\\d+))?(?:[-+].*)?$/.exec(clean);
      if (!m) return null;
      return [Number(m[1] || 0), Number(m[2] || 0), Number(m[3] || 0)];
    };
    const a = parse(aRaw);
    const b = parse(bRaw);
    if (!a && !b) return 0;
    if (!a) return -1;
    if (!b) return 1;
    for (let i = 0; i < 3; i++) {
      if (a[i] !== b[i]) return a[i] > b[i] ? 1 : -1;
    }
    return 0;
  }

  function formatDurationSec(sec) {
    const s = Math.max(0, Math.ceil(Number(sec || 0)));
    const m = Math.floor(s / 60);
    const rem = s % 60;
    return m > 0 ? m + 'm ' + rem + 's' : rem + 's';
  }

  function humanReason(code) {
    if (!code) return '';
    return REASON_LABELS[code] || String(code).replace(/_/g, ' ');
  }

  function formatAuditDetails(log) {
    const meta = log.metadata && typeof log.metadata === 'object' ? log.metadata : null;
    const reason = log.reason || (meta && meta.reason) || '';
    const parts = [];

    if (reason) {
      const isErr =
        /INVALID|UNKNOWN|DISABLED|MISSING|REVOKED|MISMATCH|LOCKED|LIMITED|REPLAY/i.test(reason);
      const isOk = /UNLOCK|ENABLED|EXPORT/i.test(reason);
      const pillCls = isErr ? 'err' : isOk ? 'ok' : '';
      parts.push('<span class="reason-pill ' + pillCls + '">' + esc(humanReason(reason)) + '</span>');
    } else if (log.event_type === 'AUTH_FAILED') {
      parts.push('<span class="reason-pill err">Unspecified (legacy row)</span>');
    }

    if (meta) {
      const detailBits = [];
      if (meta.scope) detailBits.push('scope: ' + meta.scope);
      if (meta.retryAfterSec) detailBits.push('retry: ' + formatDurationSec(meta.retryAfterSec));
      if (typeof meta.failureCount === 'number' && typeof meta.remainingAttempts === 'number') {
        detailBits.push('attempts: ' + meta.failureCount + ' (rem: ' + meta.remainingAttempts + ')');
      }
      if (meta.triggeredLockout) detailBits.push('locked: ' + meta.triggeredLockout);
      if (meta.target) detailBits.push('target: ' + meta.target);
      if (meta.targetUsername) detailBits.push('user: ' + meta.targetUsername);
      if (meta.role) detailBits.push('role: ' + meta.role);
      if (meta.revokedBy) detailBits.push('by: ' + meta.revokedBy);
      if (typeof meta.clearedBuckets === 'number') detailBits.push('cleared: ' + meta.clearedBuckets);
      if (typeof meta.revokedTokensInFamily === 'number') {
        detailBits.push('revoked tokens: ' + meta.revokedTokensInFamily);
      }
      if (meta.invalidatedDeviceAccessTokens || meta.invalidatedAccessTokens) {
        detailBits.push('access JWTs invalidated');
      }
      if (typeof meta.exportedRows === 'number') {
        detailBits.push('rows: ' + meta.exportedRows + (meta.truncated ? ' (truncated)' : ''));
      }
      if (meta.filters && typeof meta.filters === 'object' && Object.keys(meta.filters).length > 0) {
        detailBits.push(
          'filters: ' +
            Object.entries(meta.filters)
              .map(([k, v]) => k + '=' + v)
              .join(', ')
        );
      }
      if (meta.filledBreakdown && typeof meta.filledBreakdown === 'object') {
        const fb = Object.entries(meta.filledBreakdown)
          .map(([k, v]) => k + ':' + v)
          .join(', ');
        if (fb) detailBits.push('filled: ' + fb);
      }
      if (meta.removedCategories && typeof meta.removedCategories === 'object') {
        const rc = Object.entries(meta.removedCategories)
          .map(([k, v]) => k + ':' + v)
          .join(', ');
        if (rc) detailBits.push('removed: ' + rc);
      }
      if (meta.mode) detailBits.push('mode: ' + meta.mode);
      if (typeof meta.insertedChars === 'number') detailBits.push('chars: ' + meta.insertedChars);
      if (typeof meta.durationMs === 'number' && meta.durationMs > 0) detailBits.push('dur: ' + (meta.durationMs / 1000).toFixed(1) + 's');
      if (meta.targetKind) detailBits.push('target: ' + meta.targetKind);
      if (meta.model) detailBits.push('model: ' + meta.model);
      if (meta.modelProfile) detailBits.push('profile: ' + meta.modelProfile);
      if (meta.runtimeBackend) detailBits.push('backend: ' + meta.runtimeBackend);
      if (meta.nerEngine) detailBits.push('ner: ' + meta.nerEngine);
      if (typeof meta.extractedEntityCount === 'number') detailBits.push('entities: ' + meta.extractedEntityCount);
      if (typeof meta.negatedEntityCount === 'number' && meta.negatedEntityCount > 0) {
        detailBits.push('negated: ' + meta.negatedEntityCount);
      }
      if (log.emr_host) detailBits.push('host: ' + log.emr_host);
      if (meta.audioDurationSec !== undefined) detailBits.push('audio: ' + meta.audioDurationSec + 's');
      if (meta.progressiveSegments) detailBits.push('prog segs: ' + meta.progressiveSegments);
      if (meta.sttThreads) detailBits.push(meta.sttThreads + 'T WASM');
      if (typeof meta.purgedCount === 'number') {
        detailBits.push('purged: ' + meta.purgedCount + ' (' + (meta.retentionDays || 0) + 'd)');
      }
      if (meta.pathname) detailBits.push('path: ' + meta.pathname);
      if (meta.source) detailBits.push('src: ' + meta.source);
      if (typeof meta.undoneCount === 'number') detailBits.push('reverted: ' + meta.undoneCount);
      if (meta.version && meta.prescriptions !== undefined) {
        detailBits.push('v' + meta.version + ' (' + meta.prescriptions + ' Rx)');
      }
      if (meta.profileId) detailBits.push('profile: ' + meta.profileId);
      if (typeof meta.savedCount === 'number') detailBits.push('saved: ' + meta.savedCount);
      if (typeof meta.termsVersion === 'number') detailBits.push('terms v' + meta.termsVersion);
      if (typeof meta.allowSelfServiceProfiles === 'boolean') {
        detailBits.push('self-service: ' + (meta.allowSelfServiceProfiles ? 'ON' : 'OFF'));
      }
      if (detailBits.length > 0) {
        parts.push('<span class="meta-detail">' + esc(detailBits.join(' • ')) + '</span>');
      }
    }

    return parts.length > 0 ? parts.join(' ') : '<span class="meta-detail">-</span>';
  }

  function detectBrowser() {
    const ua = navigator.userAgent || '';
    if (/Firefox\\/([\\d.]+)/.test(ua)) return { family: 'Firefox', version: RegExp.$1 };
    if (/Edg\\/([\\d.]+)/.test(ua)) return { family: 'Edge', version: RegExp.$1 };
    if (/Chrome\\/([\\d.]+)/.test(ua)) return { family: 'Chrome', version: RegExp.$1 };
    if (/Version\\/([\\d.]+).*Safari/.test(ua)) return { family: 'Safari', version: RegExp.$1 };
    return { family: 'Browser', version: '0' };
  }

  function bufToBase64(buf) {
    const bytes = new Uint8Array(buf);
    let bin = '';
    for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin);
  }

  function openKeyDb() {
    return new Promise((resolve, reject) => {
      if (typeof indexedDB === 'undefined') {
        reject(new Error('IndexedDB unavailable'));
        return;
      }
      const req = indexedDB.open(KEY_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(KEY_STORE)) {
          db.createObjectStore(KEY_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function saveNonExtractableKey(deviceId, cryptoKey) {
    const db = await openKeyDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([KEY_STORE], 'readwrite');
      tx.objectStore(KEY_STORE).put(cryptoKey, 'priv:' + deviceId);
      tx.oncomplete = () => { db.close(); resolve(); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  }

  async function loadNonExtractableKey(deviceId) {
    const db = await openKeyDb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction([KEY_STORE], 'readonly');
      const req = tx.objectStore(KEY_STORE).get('priv:' + deviceId);
      let result = null;
      req.onsuccess = () => { result = req.result || null; };
      tx.oncomplete = () => { db.close(); resolve(result); };
      tx.onerror = () => { db.close(); reject(tx.error); };
    });
  }

  async function getOrCreateAdminDevice() {
    const storedRaw = localStorage.getItem(IDENTITY_KEY);
    const b = detectBrowser();

    if (storedRaw) {
      try {
        const parsed = JSON.parse(storedRaw);
        if (parsed.deviceId && parsed.browserFingerprint) {
          // Transparent migration from legacy extractable JWK in localStorage -> non-extractable CryptoKey in IndexedDB
          if (parsed.privateKeyJwk && crypto?.subtle) {
            try {
              const importableJwk = { ...parsed.privateKeyJwk, ext: false, key_ops: ['sign'] };
              const nonExtractable = await crypto.subtle.importKey(
                'jwk',
                importableJwk,
                { name: 'ECDSA', namedCurve: 'P-256' },
                false,
                ['sign']
              );
              await saveNonExtractableKey(parsed.deviceId, nonExtractable);
              const cleaned = {
                deviceId: parsed.deviceId,
                workstationName: parsed.workstationName || 'IT-ADMIN-CONSOLE',
                browserFamily: parsed.browserFamily || b.family,
                browserFingerprint: parsed.browserFingerprint,
                publicKeyJwk: parsed.publicKeyJwk || null,
                keyStorage: 'indexeddb-non-extractable',
              };
              localStorage.setItem(IDENTITY_KEY, JSON.stringify(cleaned));
              return { ...cleaned, browserVersion: b.version };
            } catch {
              // Fall through carefully if IDB unavailable
            }
          }
          return { ...parsed, browserFamily: parsed.browserFamily || b.family, browserVersion: b.version };
        }
      } catch {}
    }

    const deviceId = crypto.randomUUID
      ? crypto.randomUUID()
      : 'adm-' + Date.now() + '-' + Math.random().toString(36).slice(2);
    const browserFingerprint = 'adm-fp-' + deviceId + '-' + b.family;
    let publicKeyJwk = null;
    let keyStorage = 'none';

    if (crypto?.subtle) {
      try {
        const kp = await crypto.subtle.generateKey(
          { name: 'ECDSA', namedCurve: 'P-256' },
          false,
          ['sign', 'verify']
        );
        publicKeyJwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
        await saveNonExtractableKey(deviceId, kp.privateKey);
        keyStorage = 'indexeddb-non-extractable';
      } catch {}
    }

    const identity = {
      deviceId,
      workstationName: 'IT-ADMIN-CONSOLE',
      browserFamily: b.family,
      browserFingerprint,
      publicKeyJwk,
      keyStorage,
    };
    localStorage.setItem(IDENTITY_KEY, JSON.stringify(identity));
    return { ...identity, browserVersion: b.version };
  }

  async function signAttestation(identity, nonce) {
    if (!crypto?.subtle) return null;
    try {
      const privKey = await loadNonExtractableKey(identity.deviceId);
      if (!privKey) return null;
      const sigBuf = await crypto.subtle.sign(
        { name: 'ECDSA', hash: 'SHA-256' },
        privKey,
        new TextEncoder().encode(identity.deviceId + ':' + nonce)
      );
      return bufToBase64(sigBuf);
    } catch {
      return null;
    }
  }

  function getSession() {
    try { return JSON.parse(sessionStorage.getItem(SESSION_KEY) || 'null'); }
    catch { return null; }
  }

  function setSession(s) {
    if (s) sessionStorage.setItem(SESSION_KEY, JSON.stringify(s));
    else sessionStorage.removeItem(SESSION_KEY);
  }

  async function authHeaders(tokenOverride) {
    const s = getSession();
    const id = await getOrCreateAdminDevice();
    return {
      'Content-Type': 'application/json',
      'Authorization': 'Bearer ' + (tokenOverride || s?.accessToken || ''),
      'X-OOSAI-Device-Id': id.deviceId,
      'X-OOSAI-Browser-Fingerprint': id.browserFingerprint,
      'X-OOSAI-Browser': id.browserFamily + '/' + id.browserVersion,
    };
  }

  async function tryRefreshSession() {
    // Single-flight deduplication prevents parallel 401s from replaying the same single-use refresh token!
    if (refreshSessionPromise) return refreshSessionPromise;
    const s = getSession();
    if (!s?.refreshToken) return false;
    refreshSessionPromise = (async () => {
      try {
        const id = await getOrCreateAdminDevice();
        const res = await fetch('/api/v1/auth/refresh', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-OOSAI-Device-Id': id.deviceId,
            'X-OOSAI-Browser-Fingerprint': id.browserFingerprint,
            'X-OOSAI-Browser': id.browserFamily + '/' + id.browserVersion,
          },
          body: JSON.stringify({ refreshToken: s.refreshToken }),
        });
        if (!res.ok) return false;
        const data = await res.json();
        if (data?.user?.role !== 'ADMIN') return false;
        setSession(data);
        return true;
      } catch {
        return false;
      } finally {
        refreshSessionPromise = null;
      }
    })();
    return refreshSessionPromise;
  }

  function clearActiveLockoutsTimer() {
    if (activeLockoutsTimer) {
      clearTimeout(activeLockoutsTimer);
      activeLockoutsTimer = null;
    }
  }

  function scheduleActiveLockoutsTick() {
    clearActiveLockoutsTimer();
    const cells = document.querySelectorAll('td[data-locked-until-ms]');
    if (!cells.length) return;
    let anyActive = false;
    const now = Date.now();
    cells.forEach((td) => {
      const endMs = Number(td.getAttribute('data-locked-until-ms') || 0);
      const rem = Math.ceil((endMs - now) / 1000);
      if (rem > 0) {
        td.textContent = formatDurationSec(rem);
        anyActive = true;
      } else {
        td.textContent = 'Expired';
      }
    });
    if (anyActive) {
      activeLockoutsTimer = setTimeout(scheduleActiveLockoutsTick, 1000);
    }
  }

  async function apiFetch(url, options) {
    const opts = options || {};
    let headers = await authHeaders();
    let res = await fetch(url, { ...opts, headers: { ...headers, ...(opts.headers || {}) } });
    if (res.status === 401) {
      const refreshed = await tryRefreshSession();
      if (refreshed) {
        headers = await authHeaders();
        res = await fetch(url, { ...opts, headers: { ...headers, ...(opts.headers || {}) } });
      }
    }
    return res;
  }

  function clearLockoutTimer() {
    if (lockoutTimer) {
      clearTimeout(lockoutTimer);
      lockoutTimer = null;
    }
    lockoutEndMs = 0;
  }

  function startLoginLockoutCountdown(retryAfterSec, baseError) {
    clearLockoutTimer();
    const sec = Math.max(1, Math.ceil(Number(retryAfterSec || 0)));
    lockoutEndMs = Date.now() + sec * 1000;
    const btn = document.getElementById('btnAdminLogin');
    const msgEl = document.getElementById('loginMsg');
    msgEl.className = 'msg';

    const tick = () => {
      const remaining = Math.ceil((lockoutEndMs - Date.now()) / 1000);
      if (remaining <= 0) {
        clearLockoutTimer();
        btn.disabled = false;
        btn.textContent = 'Sign In to Audit Console';
        msgEl.textContent = 'Lockout expired — you may try signing in again.';
        return;
      }
      btn.disabled = true;
      btn.textContent = 'Locked (' + formatDurationSec(remaining) + ')';
      msgEl.textContent =
        (baseError ? baseError.replace(/Retry in \\d+s\\.?/i, '').trim() + ' ' : 'Temporarily locked. ') +
        'Retry in ' +
        formatDurationSec(remaining) +
        '.';
      lockoutTimer = setTimeout(tick, 1000);
    };
    tick();
  }

  function showLoggedOut(msg) {
    clearActiveLockoutsTimer();
    document.getElementById('loginSection').classList.remove('hidden');
    document.getElementById('dashboardSection').classList.add('hidden');
    document.getElementById('btnAdminLogout').classList.add('hidden');
    document.getElementById('adminUserBadge').textContent = '';
    const passEl = document.getElementById('adminPass');
    if (passEl) passEl.value = '';
    if (msg !== undefined) {
      const msgEl = document.getElementById('loginMsg');
      msgEl.className = 'msg';
      msgEl.textContent = msg;
    }
  }

  function showLoggedIn(session) {
    clearLockoutTimer();
    document.getElementById('loginSection').classList.add('hidden');
    document.getElementById('dashboardSection').classList.remove('hidden');
    document.getElementById('btnAdminLogout').classList.remove('hidden');
    document.getElementById('adminUserBadge').textContent =
      (session.user?.doctorName || session.user?.username || 'Admin') + ' (' + (session.user?.role || '') + ')';
  }

  async function loginAdmin(ev) {
    if (ev && ev.preventDefault) ev.preventDefault();
    if (loginInFlight || Date.now() < lockoutEndMs) return;

    const btn = document.getElementById('btnAdminLogin');
    const msgEl = document.getElementById('loginMsg');
    const username = document.getElementById('adminUser').value.trim();
    const password = document.getElementById('adminPass').value;

    if (!username || !password) {
      msgEl.className = 'msg';
      msgEl.textContent = 'Username and password are required.';
      return;
    }

    loginInFlight = true;
    btn.disabled = true;
    btn.textContent = 'Signing in...';
    msgEl.className = 'msg info-msg';
    msgEl.textContent = 'Authenticating...';

    let locked = false;
    try {
      const id = await getOrCreateAdminDevice();
      const nonce = Date.now() + '-' + Math.random().toString(36).slice(2, 10);
      const sig = await signAttestation(id, nonce);
      const res = await fetch('/api/v1/auth/login', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-OOSAI-Device-Id': id.deviceId,
          'X-OOSAI-Browser-Fingerprint': id.browserFingerprint,
          'X-OOSAI-Browser': id.browserFamily + '/' + id.browserVersion,
        },
        body: JSON.stringify({
          username,
          password,
          deviceId: id.deviceId,
          workstationName: id.workstationName,
          browserFamily: id.browserFamily,
          browserVersion: id.browserVersion,
          browserFingerprint: id.browserFingerprint,
          publicKeyJwk: id.publicKeyJwk,
          enrollmentKey: document.getElementById('adminEnrollKey').value.trim(),
          attestationNonce: sig ? nonce : undefined,
          attestationSignature: sig || undefined,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const retrySec = Number(data.retryAfterSec || res.headers.get('retry-after') || 0);
        if (res.status === 429 && retrySec > 0) {
          locked = true;
          startLoginLockoutCountdown(retrySec, data.error || 'Too many failed attempts.');
          return;
        }
        throw new Error(data.error || 'Authentication failed');
      }
      if (data.user?.role !== 'ADMIN') {
        try {
          await fetch('/api/v1/auth/logout', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Authorization': 'Bearer ' + (data.accessToken || ''),
              'X-OOSAI-Device-Id': id.deviceId,
              'X-OOSAI-Browser-Fingerprint': id.browserFingerprint,
              'X-OOSAI-Browser': id.browserFamily + '/' + id.browserVersion,
            },
            body: '{}',
          });
        } catch {}
        throw new Error('ADMIN role is required for the audit console');
      }
      setSession(data);
      document.getElementById('adminPass').value = '';
      msgEl.textContent = '';
      showLoggedIn(data);
      await refresh();
    } catch (err) {
      msgEl.className = 'msg';
      msgEl.textContent = err.message || String(err);
    } finally {
      loginInFlight = false;
      if (!locked) {
        btn.disabled = false;
        btn.textContent = 'Sign In to Audit Console';
      }
    }
  }

  function setActionMessage(text, isErr) {
    const el = document.getElementById('auditActionMsg');
    el.className = isErr ? 'action-msg err-msg' : 'action-msg';
    el.textContent = text || '';
  }

  function readActiveFilterParams(extra) {
    const params = new URLSearchParams();
    const et = document.getElementById('filterEventType').value.trim();
    const user = document.getElementById('filterUser').value.trim();
    const ws = document.getElementById('filterWorkstation').value.trim();
    const br = document.getElementById('filterBrowser').value.trim();
    const fromVal = document.getElementById('filterFrom').value.trim();
    const toVal = document.getElementById('filterTo').value.trim();

    if (et) params.set('eventType', et);
    if (user) params.set('username', user);
    if (ws) params.set('workstation', ws);
    if (br) params.set('browserFamily', br);
    if (fromVal) {
      const d = new Date(fromVal);
      if (!Number.isNaN(d.getTime())) params.set('from', d.toISOString());
    }
    if (toVal) {
      const d = new Date(toVal);
      if (!Number.isNaN(d.getTime())) {
        // Make minute-precision ("YYYY-MM-DDTHH:MM") or second-precision ("...:SS") upper bounds inclusive!
        if (/^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}$/.test(toVal)) {
          d.setSeconds(59, 999);
        } else if (/^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}$/.test(toVal)) {
          d.setMilliseconds(999);
        }
        params.set('to', d.toISOString());
      }
    }
    if (extra) {
      for (const [k, v] of Object.entries(extra)) {
        if (v !== undefined && v !== null && v !== '') params.set(k, String(v));
      }
    }
    return params;
  }

  function syncSelectOptions(selectEl, values, preserveDefaultCount) {
    const currentVal = selectEl.value;
    while (selectEl.options.length > preserveDefaultCount) {
      selectEl.remove(preserveDefaultCount);
    }
    const existingValues = new Set(Array.from(selectEl.options).map((o) => o.value));
    for (const val of values || []) {
      if (!val || existingValues.has(val)) continue;
      const opt = document.createElement('option');
      opt.value = val;
      opt.textContent = val;
      selectEl.appendChild(opt);
      existingValues.add(val);
    }
    if (currentVal && existingValues.has(currentVal)) {
      selectEl.value = currentVal;
    }
  }

  function renderChainKpiHtml(chain) {
    const chainValid = Boolean(chain?.valid);
    return chainValid
      ? '<span class="val-ok">Verified (' + esc(chain.checkedCount) + ')</span><div class="val-sub">' + esc(chain.mode || 'incremental') + '</div>'
      : '<span class="val-err">TAMPERED</span><div class="val-sub">' + esc(chain?.reason || 'ALERT') + '</div>';
  }

  function renderChainStatus(chain) {
    const msgEl = document.getElementById('chainStatusMsg');
    const kpiValEl = document.getElementById('chainKpiVal');
    if (kpiValEl && chain) {
      kpiValEl.innerHTML = renderChainKpiHtml(chain);
    }
    if (!chain) {
      msgEl.className = 'chain-msg';
      msgEl.textContent = '';
      return;
    }
    if (chain.valid) {
      const verifiedLocal = chain.verifiedAt ? formatLocalTime(chain.verifiedAt).text : '';
      const modeText = chain.mode === 'full' ? 'full scan' : 'incremental checkpoint';
      msgEl.className = 'chain-msg';
      msgEl.textContent =
        'Hash chain intact (' +
        modeText +
        '): ' +
        chain.checkedCount +
        ' row(s) verified' +
        (typeof chain.newlyVerifiedCount === 'number' && chain.mode === 'incremental'
          ? ' (+' + chain.newlyVerifiedCount + ' new)'
          : '') +
        ', tip ' +
        String(chain.latestHash || '').slice(0, 12) +
        (verifiedLocal ? ' • checked ' + verifiedLocal : '');
    } else {
      msgEl.className = 'chain-msg bad';
      msgEl.textContent =
        'INTEGRITY ALERT: chain broken at row #' +
        (chain.brokenAtId ?? '?') +
        ' (' +
        (chain.reason || 'UNKNOWN') +
        ')';
    }
  }

  function renderLogsTable() {
    const tbody = document.getElementById('logsBody');
    tbody.innerHTML =
      loadedLogs
        .map((l) => {
          const et = String(l.event_type || '');
          const cls =
            et.includes('REJECT') || et.includes('BLOCK') || et.includes('FAIL') || et.includes('REUSE') || et.includes('LOCK') || et.includes('REVOKED')
              ? 'err'
              : et.includes('AUTOFILL') || et.includes('UNLOCK') || et.includes('EXPORT') || et.includes('INSERTED')
                ? 'ok'
                : et.includes('LOGIN') || et.includes('ENROLL') || et.includes('SYNC') || et.includes('DEVICE_AUTH') || et.includes('DICTATION')
                  ? 'info'
                  : 'warn';
          const t = formatLocalTime(l.created_at);
          const actorName = l.doctor_name || l.username || '-';
          const actorSub =
            (l.doctor_name && l.username ? l.username + ' • ' : '') + (l.ip_address ? l.ip_address : '');
          const metricParts = [];
          if (l.patient_visit_ref) metricParts.push('Visit: ' + l.patient_visit_ref);
          if (l.filled_count || l.unmatched_count || l.removed_count) {
            metricParts.push('F:' + l.filled_count + ' U:' + l.unmatched_count + ' R:' + l.removed_count);
          }
          if (l.latency_ms) metricParts.push(l.latency_ms + 'ms');
          return (
            '<tr data-row-id="' +
            esc(l.id) +
            '"><td class="nowrap" title="UTC: ' +
            esc(t.utc) +
            '">' +
            esc(t.text) +
            '<div class="sub-id">#' +
            esc(l.id) +
            '</div></td><td><span class="badge ' +
            cls +
            '">' +
            esc(et) +
            '</span></td><td>' +
            esc(actorName) +
            (actorSub ? '<div class="sub-id">' + esc(actorSub) + '</div>' : '') +
            '</td><td>' +
            esc(l.workstation_name || '-') +
            '</td><td class="nowrap">' +
            esc(((l.browser_family || '-') + ' ' + (l.browser_version || '')).trim()) +
            '</td><td class="details-cell">' +
            formatAuditDetails(l) +
            '</td><td class="nowrap">' +
            esc(metricParts.join(' • ') || '-') +
            '</td></tr>'
          );
        })
        .join('') || '<tr><td colspan="7">No audit logs match the current filters</td></tr>';

    const countEl = document.getElementById('logsCountInfo');
    countEl.textContent =
      'Showing ' +
      loadedLogs.length +
      ' of ' +
      (totalMatchedLogs ?? loadedLogs.length) +
      ' matching event(s)';

    const loadMoreBtn = document.getElementById('btnLoadMore');
    if (hasMoreLogs && nextBeforeId) {
      loadMoreBtn.classList.remove('hidden');
      loadMoreBtn.disabled = false;
      loadMoreBtn.textContent = 'Load More';
    } else {
      loadMoreBtn.classList.add('hidden');
    }
  }

  async function fetchAuditLogsPage(append, opts) {
    const preserveMsg = Boolean(opts && opts.preserveActionMsg);
    const extra = { limit: PAGE_SIZE };
    if (append && nextBeforeId) extra.beforeId = nextBeforeId;
    const params = readActiveFilterParams(extra);
    const res = await apiFetch('/api/v1/audit/logs?' + params.toString());
    if (res.status === 401 || res.status === 403) {
      setSession(null);
      showLoggedOut('Session expired or unauthorized. Please sign in as ADMIN.');
      return false;
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setActionMessage(data.error || 'Failed to load audit logs', true);
      return false;
    }
    if (!preserveMsg) setActionMessage('', false);
    if (append) {
      loadedLogs = loadedLogs.concat(data.logs || []);
    } else {
      loadedLogs = data.logs || [];
    }
    hasMoreLogs = Boolean(data.hasMore);
    nextBeforeId = data.nextBeforeId || null;
    totalMatchedLogs = typeof data.totalMatched === 'number' ? data.totalMatched : loadedLogs.length;
    renderLogsTable();
    return true;
  }

  async function revokeDevice(deviceId, btnEl) {
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = 'Revoking...';
    }
    try {
      const res = await apiFetch('/api/v1/devices/' + encodeURIComponent(deviceId) + '/revoke', {
        method: 'POST',
        body: '{}',
      });
      if (res.status === 401 || res.status === 403) {
        setSession(null);
        showLoggedOut('Session expired or unauthorized. Please sign in as ADMIN.');
        return;
      }
      if (res.ok) {
        setActionMessage('Workstation revoked & active tokens invalidated.', false);
        await refresh({ preserveActionMsg: true });
      } else {
        const d = await res.json().catch(() => ({}));
        setActionMessage(d.error || 'Revoke failed', true);
        if (btnEl) {
          btnEl.disabled = false;
          btnEl.textContent = 'Revoke';
        }
      }
    } catch (err) {
      setActionMessage(err.message || String(err), true);
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = 'Revoke';
      }
    }
  }

  async function unlockBucket(payload, btnEl) {
    if (unlockInFlight) return false;
    unlockInFlight = true;
    if (btnEl) {
      btnEl.disabled = true;
      btnEl.textContent = 'Unlocking...';
    }
    const fb = document.getElementById('unlockFeedback');
    fb.style.color = '';
    try {
      const res = await apiFetch('/api/v1/auth/unlock', {
        method: 'POST',
        body: JSON.stringify(payload),
      });
      if (res.status === 401 || res.status === 403) {
        setSession(null);
        showLoggedOut('Session expired or unauthorized. Please sign in as ADMIN.');
        return false;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Unlock failed');
      fb.style.color = '#86efac';
      fb.textContent = 'Unlocked ' + data.scope + ' "' + data.target + '" (' + data.clearedBuckets + ' cleared).';
      await refresh();
      return true;
    } catch (err) {
      fb.style.color = '#fca5a5';
      fb.textContent = err.message || String(err);
      if (btnEl) {
        btnEl.disabled = false;
        btnEl.textContent = 'Unlock';
      }
      return false;
    } finally {
      unlockInFlight = false;
    }
  }

  async function verifyChainFull() {
    if (verifyInFlight) return;
    verifyInFlight = true;
    const btn = document.getElementById('btnVerifyChain');
    const msgEl = document.getElementById('chainStatusMsg');
    btn.disabled = true;
    btn.textContent = 'Verifying...';
    msgEl.className = 'chain-msg';
    msgEl.textContent = 'Running full SHA-256 audit hash-chain verification...';
    try {
      const res = await apiFetch('/api/v1/audit/verify');
      if (res.status === 401 || res.status === 403) {
        setSession(null);
        showLoggedOut('Session expired or unauthorized. Please sign in as ADMIN.');
        return;
      }
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || 'Verification request failed');
      renderChainStatus(data);
    } catch (err) {
      msgEl.className = 'chain-msg bad';
      msgEl.textContent = err.message || String(err);
    } finally {
      verifyInFlight = false;
      btn.disabled = false;
      btn.textContent = 'Full Verify';
    }
  }

  async function exportCsv() {
    if (exportInFlight) return;
    exportInFlight = true;
    const btn = document.getElementById('btnExportCsv');
    btn.disabled = true;
    btn.textContent = 'Exporting...';
    setActionMessage('Preparing audited CSV export...', false);
    try {
      const params = readActiveFilterParams();
      const qs = params.toString();
      const res = await apiFetch('/api/v1/audit/export' + (qs ? '?' + qs : ''));
      if (res.status === 401 || res.status === 403) {
        setSession(null);
        showLoggedOut('Session expired or unauthorized. Please sign in as ADMIN.');
        return;
      }
      if (!res.ok) {
        const errData = await res.json().catch(() => ({}));
        throw new Error(errData.error || 'CSV export failed');
      }
      const csvText = await res.text();
      const rowCount = res.headers.get('x-oosai-export-rows') || '0';
      const truncated = res.headers.get('x-oosai-export-truncated') === '1';
      const cd = res.headers.get('content-disposition') || '';
      const fnMatch = /filename="([^"]+)"/.exec(cd);
      const filename = fnMatch ? fnMatch[1] : 'oosai-audit-export.csv';

      const blob = new Blob([csvText], { type: 'text/csv;charset=utf-8' });
      const blobUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = blobUrl;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 2000);

      const exportNote = truncated
        ? 'Exported ' +
          rowCount +
          ' audit row(s) to ' +
          filename +
          ' (TRUNCATED at export cap — narrow filters to export all rows; audit event recorded).'
        : 'Exported ' + rowCount + ' audit row(s) to ' + filename + ' (audit event recorded).';
      setActionMessage(exportNote, truncated);
      await refresh({ preserveActionMsg: true });
    } catch (err) {
      setActionMessage(err.message || String(err), true);
    } finally {
      exportInFlight = false;
      btn.disabled = false;
      btn.textContent = 'Export CSV';
    }
  }

  async function refresh(opts) {
    const preserveActionMsg = Boolean(opts && opts.preserveActionMsg);
    const session = getSession();
    if (!session?.accessToken) {
      showLoggedOut('');
      return;
    }
    if (refreshInFlight) return;
    refreshInFlight = true;
    const btnRef = document.getElementById('btnRefresh');
    btnRef.disabled = true;
    btnRef.textContent = 'Refreshing...';

    try {
      const sumRes = await apiFetch('/api/v1/audit/summary');
      if (sumRes.status === 401 || sumRes.status === 403) {
        setSession(null);
        showLoggedOut('Session expired or unauthorized. Please sign in as ADMIN.');
        return;
      }
      const sum = await sumRes.json().catch(() => ({}));
      if (!sumRes.ok) {
        setActionMessage(sum.error || 'Failed to load audit summary (HTTP ' + sumRes.status + ')', true);
        return;
      }

      const chainVal = renderChainKpiHtml(sum.auditChain);
      const activeLockCount = (sum.activeLockouts || []).length;
      const failed24h = sum.failedLoginSummary?.total ?? 0;

      document.getElementById('kpis').innerHTML = [
        ['Server RSS RAM', esc(sum.serverFootprint?.rssMB ?? '-') + ' MB', ''],
        ['GPU Required', 'No (0%)', ''],
        ['Audio Sent to Server', '0 Bytes', ''],
        ['Active Workstations', esc(sum.activeWorkstations) + ' / ' + esc(sum.totalWorkstations), ''],
        ['Total Audit Events', esc(sum.totalEvents), ''],
        [
          'Failed Auth (24h)',
          '<span class="' +
            (failed24h > 0 || activeLockCount > 0 ? 'val-err' : 'val-ok') +
            '">' +
            esc(failed24h) +
            '</span><div class="val-sub">' +
            esc(activeLockCount) +
            ' active lockout(s)</div>',
          '',
        ],
        ['Audit Hash Chain', chainVal, ' id="chainKpiVal"'],
      ]
        .map(([l, v, idAttr]) => '<div class="card"><div class="label">' + l + '</div><div class="val"' + idAttr + '>' + v + '</div></div>')
        .join('');

      renderChainStatus(sum.auditChain);

      // Failed logins & Active lockouts panel
      const fs = sum.failedLoginSummary || { total: 0, authFailed: 0, lockouts: 0, deviceRejected: 0, byReason: [] };
      document.getElementById('failedSummaryLine').textContent =
        'Last 24h: ' +
        fs.authFailed +
        ' failed login(s), ' +
        fs.lockouts +
        ' lockout/rate-limit event(s), ' +
        fs.deviceRejected +
        ' device rejection(s) • ' +
        activeLockCount +
        ' active lockout(s) right now.' +
        (fs.reasonBreakdownCapped ? ' (reason chips sampled from latest 2,000 events)' : '');

      document.getElementById('failedReasonChips').innerHTML = (fs.byReason || [])
        .map((r) => '<span class="chip">' + esc(humanReason(r.reason)) + ': ' + esc(r.count) + '</span>')
        .join('');

      document.getElementById('lockoutsBody').innerHTML =
        (sum.activeLockouts || [])
          .map((l) => {
            const until = formatLocalTime(l.lockedUntil);
            const untilMs = Date.parse(l.lockedUntil) || (Date.now() + Number(l.retryAfterSec || 0) * 1000);
            return (
              '<tr><td><span class="badge err">' +
              esc(l.scope) +
              '</span></td><td>' +
              esc(l.subject) +
              '</td><td class="nowrap" title="UTC: ' +
              esc(until.utc) +
              '">' +
              esc(until.text) +
              '</td><td class="nowrap" data-locked-until-ms="' +
              esc(untilMs) +
              '">' +
              esc(formatDurationSec(l.retryAfterSec)) +
              '</td><td><button class="warn-btn" type="button" data-unlock-bucket="' +
              esc(l.bucketKey) +
              '">Unlock</button></td></tr>'
            );
          })
          .join('') || '<tr><td colspan="5">No active lockouts</td></tr>';

      scheduleActiveLockoutsTick();

      document.querySelectorAll('button[data-unlock-bucket]').forEach((btn) => {
        btn.onclick = () => unlockBucket({ bucketKey: btn.getAttribute('data-unlock-bucket') }, btn);
      });

      // Extension version compliance badge & summary
      const serverExtVer = sum.extensionRelease?.version || sum.extensionVersionCompliance?.serverVersion || '';
      const comp = sum.extensionVersionCompliance || null;
      const compBadgeEl = document.getElementById('extComplianceBadge');
      const compLineEl = document.getElementById('extComplianceSummaryLine');
      if (compBadgeEl && compLineEl) {
        if (serverExtVer && comp) {
          const hasOutdated = Number(comp.outdated || 0) > 0;
          compBadgeEl.className = hasOutdated ? 'pill pill-warn' : 'pill pill-ok';
          compBadgeEl.textContent = hasOutdated
            ? 'v' + serverExtVer + ' • ' + comp.outdated + ' Outdated'
            : 'v' + serverExtVer + ' • All Up to date';
          compLineEl.textContent =
            'Server bundle v' +
            serverExtVer +
            ': ' +
            (comp.upToDate || 0) +
            ' up to date, ' +
            (comp.outdated || 0) +
            ' outdated' +
            (comp.unknown ? ', ' + comp.unknown + ' unreported' : '') +
            ' (active workstations).';
        } else if (serverExtVer) {
          compBadgeEl.className = 'pill pill-muted';
          compBadgeEl.textContent = 'Server v' + serverExtVer;
          compLineEl.textContent = 'Server extension bundle v' + serverExtVer + '.';
        }
      }

      // Workstations table
      const curDevId = (await getOrCreateAdminDevice()).deviceId;
      document.getElementById('devicesBody').innerHTML =
        (sum.workstations || [])
          .map((d) => {
            const canRevoke = d.status === 'ACTIVE' && d.device_id !== curDevId;
            const seen = formatLocalTime(d.last_seen_at);
            const extVer = d.extension_version || d.extensionVersion || '';
            let extCell = '<span class="meta-detail">-</span>';
            if (extVer) {
              const isUpToDate = serverExtVer ? compareSemver(extVer, serverExtVer) >= 0 : true;
              extCell =
                '<span class="badge ' +
                (isUpToDate ? 'ok' : 'warn') +
                '" title="Server bundle: v' +
                esc(serverExtVer || extVer) +
                '">v' +
                esc(extVer) +
                ' &bull; ' +
                (isUpToDate ? 'Up to date' : 'Outdated') +
                '</span>';
            }
            const modelProf = d.model_profile || d.modelProfile || '';
            const rtBackend = d.runtime_backend || d.runtimeBackend || '';
            const aiBadges = [
              modelProf ? '<span class="badge info">' + esc(modelProf) + '</span>' : '',
              rtBackend
                ? '<span class="badge ' +
                  (rtBackend === 'webgpu' ? 'ok' : 'warn') +
                  '">' +
                  esc(rtBackend.toUpperCase()) +
                  '</span>'
                : '',
            ]
              .filter(Boolean)
              .join(' ');
            return (
              '<tr><td>' +
              esc(d.workstation_name) +
              '<div class="sub-id">' +
              esc(String(d.device_id).slice(0, 12)) +
              '</div></td><td>' +
              esc(d.username) +
              '</td><td class="nowrap">' +
              esc(d.browser_family) +
              ' ' +
              esc(d.browser_version) +
              '</td><td class="nowrap">' +
              extCell +
              '</td><td>' +
              (aiBadges || '<span class="meta-detail">-</span>') +
              '</td><td><span class="badge ' +
              (d.status === 'ACTIVE' ? 'ok' : 'err') +
              '">' +
              esc(d.status) +
              '</span></td><td class="nowrap" title="UTC: ' +
              esc(seen.utc) +
              '">' +
              esc(seen.text) +
              '</td><td>' +
              (canRevoke
                ? '<button class="danger" type="button" data-revoke="' + esc(d.device_id) + '">Revoke</button>'
                : '-') +
              '</td></tr>'
            );
          })
          .join('') || '<tr><td colspan="8">No enrolled workstations yet</td></tr>';

      document.querySelectorAll('button[data-revoke]').forEach((btn) => {
        btn.onclick = () => revokeDevice(btn.getAttribute('data-revoke'), btn);
      });

      // Usage by Doctor table (grouped cleanly by username)
      document.getElementById('doctorsBody').innerHTML =
        (sum.byDoctor || [])
          .map(
            (d) =>
              '<tr><td>' +
              esc(d.doctor_name || d.username) +
              (d.doctor_name && d.username && d.doctor_name !== d.username
                ? '<div class="sub-id">' + esc(d.username) + '</div>'
                : '') +
              '</td><td>' +
              esc(d.autofill_sessions || 0) +
              '</td><td>' +
              esc(d.total_fields_filled || 0) +
              '</td><td>' +
              esc(d.total_voice_removes || 0) +
              '</td><td>' +
              esc(d.total_unmatched || 0) +
              '</td><td>' +
              (d.failed_auth_events
                ? '<span class="badge err">' + esc(d.failed_auth_events) + '</span>'
                : '0') +
              '</td></tr>'
          )
          .join('') || '<tr><td colspan="6">No activity yet</td></tr>';

      // Populate filter dropdowns cleanly while preserving active selections
      if (sum.filterOptions) {
        syncSelectOptions(document.getElementById('filterEventType'), sum.filterOptions.eventTypes, 2);
        syncSelectOptions(document.getElementById('filterUser'), sum.filterOptions.usernames, 1);
        syncSelectOptions(document.getElementById('filterWorkstation'), sum.filterOptions.workstations, 1);
        syncSelectOptions(document.getElementById('filterBrowser'), sum.filterOptions.browsers, 1);
      }

      async function refreshMirroredModels() {
        const body = document.getElementById('mirroredModelsBody');
        const summary = document.getElementById('mirroredModelsSummaryLine');
        const chips = document.getElementById('verifiedEnInProfilesChips');
        if (!body || !summary) return;
        try {
          const r = await fetch('/api/v1/models/manifest.json', { credentials: 'same-origin' });
          if (!r.ok) {
            summary.textContent = 'Model manifest not yet generated (run npm run setup:models -- --profile v2-en-in).';
            body.innerHTML = '<tr><td colspan="4">No local manifest found</td></tr>';
            return;
          }
          const manifest = await r.json();
          const models = manifest?.models || {};
          const entries = Object.entries(models);
          let totalBytes = 0;
          const rows = entries.map(([id, info]) => {
            const files = info?.files || {};
            const fList = Object.values(files);
            const bytes = fList.reduce((acc, f) => acc + Number(f?.bytes || 0), 0);
            totalBytes += bytes;
            return (
              '<tr><td><code>' + esc(id) + '</code></td><td>' +
              esc(info?.license || '-') + '</td><td>' +
              esc(fList.length) + '</td><td>' +
              esc((bytes / (1024 * 1024)).toFixed(1) + ' MB') + '</td></tr>'
            );
          });
          body.innerHTML = rows.join('') || '<tr><td colspan="4">No mirrored models indexed</td></tr>';
          summary.textContent =
            entries.length + ' local model repo(s) SHA-256 verified (' +
            (totalBytes / (1024 * 1024)).toFixed(1) + ' MB total on intranet server).';
          if (chips) {
            const hasFile = (repoId, rel) => Boolean(models[repoId]?.files?.[rel]?.bytes > 0);
            const hasCore =
              hasFile('onnx-community/silero-vad', 'onnx/model.onnx') &&
              hasFile('onnx-community/biomedical-ner-all-ONNX', 'onnx/model_quantized.onnx');
            const hasMoonshineBase =
              hasFile('onnx-community/moonshine-base-ONNX', 'onnx/encoder_model_quantized.onnx') &&
              hasFile('onnx-community/moonshine-base-ONNX', 'onnx/decoder_model_merged_quantized.onnx');
            const hasParakeet =
              hasFile('istupakov/parakeet-tdt-0.6b-v2-onnx', 'encoder-model.int8.onnx') &&
              hasFile('istupakov/parakeet-tdt-0.6b-v2-onnx', 'decoder_joint-model.int8.onnx');
            const hasTurboCompact =
              hasFile('onnx-community/whisper-large-v3-turbo', 'onnx/encoder_model_q4f16.onnx') &&
              hasFile('onnx-community/whisper-large-v3-turbo', 'onnx/decoder_model_merged_q4f16.onnx');
            const hasSmall =
              hasFile('onnx-community/whisper-small', 'onnx/encoder_model_quantized.onnx') &&
              hasFile('onnx-community/whisper-small', 'onnx/decoder_model_merged_quantized.onnx');
            const defs = [
              { id: 'v2-en-in-cpu', label: 'v2-en-in-cpu (Parakeet-TDT-0.6B + Moonshine Base, ~747 MB)', ok: hasCore && hasParakeet && hasMoonshineBase },
              { id: 'v2-en-in-webgpu', label: 'v2-en-in-webgpu (Whisper Large-v3-Turbo + Moonshine Base, ~673 MB)', ok: hasCore && hasTurboCompact && hasMoonshineBase },
              { id: 'v2-lite-cpu', label: 'v2-lite-cpu (Whisper Small + Moonshine Base, ~372 MB)', ok: hasCore && hasSmall && hasMoonshineBase },
            ];
            chips.innerHTML = defs
              .map((p) => '<span class="badge ' + (p.ok ? 'ok' : 'warn') + '">' + esc(p.label) + (p.ok ? ' &bull; Ready' : ' &bull; Missing') + '</span>')
              .join(' ');
          }
        } catch {
          summary.textContent = 'Unable to inspect /api/v1/models/manifest.json.';
        }
      }

      await fetchAuditLogsPage(false, { preserveActionMsg });
      refreshMirroredModels().catch(() => {});
      refreshTerminologyStudio({ silent: true }).catch(() => {});
      refreshDoctorProfiles({ silent: true }).catch(() => {});
      refreshFormularyStudio({ silent: true }).catch(() => {});
      refreshDepartmentTemplates({ silent: true }).catch(() => {});
    } catch (err) {
      setActionMessage(err?.message || 'Failed to refresh dashboard data', true);
    } finally {
      refreshInFlight = false;
      btnRef.disabled = false;
      btnRef.textContent = 'Refresh';
    }
  }

  // Initialize timezone labels
  document.getElementById('tzBadge').textContent = 'TZ: ' + localTimeZone + ' (' + localTzShort + ')';
  document.getElementById('timeColHeader').textContent = 'Time (' + localTzShort + ')';

  document.getElementById('adminLoginForm').onsubmit = loginAdmin;
  document.getElementById('btnRefresh').onclick = () => refresh();
  document.getElementById('btnVerifyChain').onclick = verifyChainFull;
  document.getElementById('btnExportCsv').onclick = exportCsv;

  document.getElementById('auditFilterForm').onsubmit = async (ev) => {
    ev.preventDefault();
    await fetchAuditLogsPage(false);
  };

  document.getElementById('btnResetFilters').onclick = async () => {
    document.getElementById('filterEventType').value = '';
    document.getElementById('filterUser').value = '';
    document.getElementById('filterWorkstation').value = '';
    document.getElementById('filterBrowser').value = '';
    document.getElementById('filterFrom').value = '';
    document.getElementById('filterTo').value = '';
    await fetchAuditLogsPage(false);
  };

  document.getElementById('btnShowFailedLogs').onclick = async () => {
    document.getElementById('filterEventType').value = FAILED_AUTH_FILTER;
    document.getElementById('filterUser').value = '';
    document.getElementById('filterWorkstation').value = '';
    document.getElementById('filterBrowser').value = '';
    document.getElementById('filterFrom').value = '';
    document.getElementById('filterTo').value = '';
    await fetchAuditLogsPage(false);
    document.getElementById('auditFilterForm').scrollIntoView({ behavior: 'smooth', block: 'start' });
  };

  document.getElementById('btnLoadMore').onclick = async () => {
    if (loadMoreInFlight || !hasMoreLogs || !nextBeforeId) return;
    loadMoreInFlight = true;
    const btn = document.getElementById('btnLoadMore');
    btn.disabled = true;
    btn.textContent = 'Loading...';
    try {
      await fetchAuditLogsPage(true);
    } catch (err) {
      setActionMessage(err?.message || 'Failed to load more audit logs', true);
    } finally {
      loadMoreInFlight = false;
      if (hasMoreLogs && nextBeforeId) {
        btn.disabled = false;
        btn.textContent = 'Load More';
      }
    }
  };

  document.getElementById('manualUnlockForm').onsubmit = async (ev) => {
    ev.preventDefault();
    if (unlockInFlight) return;
    const scope = document.getElementById('unlockScope').value;
    const val = document.getElementById('unlockTarget').value.trim();
    const fb = document.getElementById('unlockFeedback');
    if (!val) {
      fb.style.color = '#fca5a5';
      fb.textContent = 'Enter a username or IP address to unlock.';
      return;
    }
    const btn = document.getElementById('btnManualUnlock');
    const payload = scope === 'ip' ? { ip: val } : { username: val };
    const ok = await unlockBucket(payload, btn);
    if (ok) {
      document.getElementById('unlockTarget').value = '';
    }
    btn.disabled = false;
    btn.textContent = 'Unlock';
  };

  // ---- Terminology Studio Governance UI (Zero Inline Scripts, Strict CSP, HTML-Escaped) ----
  const MODE_RANK = { OFF: 0, LOCAL_PACKS: 1, SERVER_TEXT: 2 };

  function setTermMsg(text, isErr) {
    const el = document.getElementById('termStudioMsg');
    if (!el) return;
    el.className = isErr ? 'action-msg err-msg' : 'action-msg';
    el.textContent = text || '';
  }

  function switchMainTab(tab) {
    const allowed = ['audit', 'terminology', 'profiles', 'formulary', 'templates'];
    activeMainTab = allowed.includes(tab) ? tab : 'audit';
    document.getElementById('tabPanelAudit').classList.toggle('hidden', activeMainTab !== 'audit');
    document.getElementById('tabPanelTerminology').classList.toggle('hidden', activeMainTab !== 'terminology');
    document.getElementById('tabPanelProfiles').classList.toggle('hidden', activeMainTab !== 'profiles');
    document.getElementById('tabPanelFormulary').classList.toggle('hidden', activeMainTab !== 'formulary');
    document.getElementById('tabPanelTemplates').classList.toggle('hidden', activeMainTab !== 'templates');
    document.getElementById('btnTabAudit').classList.toggle('active', activeMainTab === 'audit');
    document.getElementById('btnTabTerminology').classList.toggle('active', activeMainTab === 'terminology');
    document.getElementById('btnTabProfiles').classList.toggle('active', activeMainTab === 'profiles');
    document.getElementById('btnTabFormulary').classList.toggle('active', activeMainTab === 'formulary');
    document.getElementById('btnTabTemplates').classList.toggle('active', activeMainTab === 'templates');
    if (activeMainTab === 'terminology') {
      refreshTerminologyStudio();
    } else if (activeMainTab === 'profiles') {
      refreshDoctorProfiles();
    } else if (activeMainTab === 'formulary') {
      refreshFormularyStudio();
    } else if (activeMainTab === 'templates') {
      refreshDepartmentTemplates();
    }
  }

  function switchTermSub(sub) {
    activeTermSub = sub;
    const panels = {
      config: 'termPanelConfig',
      packs: 'termPanelPacks',
      queue: 'termPanelQueue',
      dryrun: 'termPanelDryRun',
    };
    const btns = {
      config: 'btnSubConfig',
      packs: 'btnSubPacks',
      queue: 'btnSubQueue',
      dryrun: 'btnSubDryRun',
    };
    for (const [k, pid] of Object.entries(panels)) {
      document.getElementById(pid).classList.toggle('hidden', k !== sub);
      document.getElementById(btns[k]).classList.toggle('active', k === sub);
    }
  }

  function renderRoutingTable() {
    const tbody = document.getElementById('termRoutingBody');
    tbody.innerHTML =
      termRoutingDraft
        .map(
          (r, idx) =>
            '<tr><td>' +
            esc(r.priority) +
            '</td><td><span class="badge info">' +
            esc(r.matchType) +
            '</span></td><td><code>' +
            esc(r.pattern) +
            '</code></td><td>' +
            esc((r.packKeys || []).join(', ')) +
            '</td><td><button class="danger" type="button" data-del-route="' +
            esc(idx) +
            '">Remove</button></td></tr>'
        )
        .join('') || '<tr><td colspan="5">No routing rules</td></tr>';

    tbody.querySelectorAll('button[data-del-route]').forEach((btn) => {
      btn.onclick = () => {
        const i = Number(btn.getAttribute('data-del-route'));
        termRoutingDraft.splice(i, 1);
        renderRoutingTable();
      };
    });
  }

  function renderTermConfig(cfg) {
    termConfigState = cfg;
    termRoutingDraft = (cfg.routingRules || []).map((r) => ({ ...r, packKeys: [...(r.packKeys || [])] }));

    document.getElementById('termCeilingBadge').textContent = 'Env Ceiling: ' + cfg.maxMode;
    document.getElementById('termActiveRelBadge').textContent =
      'Active Release v' + cfg.activeReleaseVersion + (cfg.activeRelease ? ' (' + cfg.activeRelease.ruleCount + ' rules)' : '');
    document.getElementById('termStudioSummaryLine').textContent =
      'Active Mode: ' +
      cfg.mode +
      ' • Pending Queue: ' +
      cfg.pendingCandidates +
      ' • Active Draft Rules: ' +
      cfg.activeRuleCount +
      (cfg.llmConfigured ? ' • Optional LLM Configured (' + (cfg.llmModel || 'default') + ')' : ' • Zero-GPU CPU Only');

    const qCount = Number(cfg.pendingCandidates || 0);
    for (const bid of ['termQueueBadge', 'subQueueBadge']) {
      const b = document.getElementById(bid);
      b.textContent = String(qCount);
      b.classList.toggle('hidden', qCount <= 0);
    }

    const modeSel = document.getElementById('termModeSelect');
    const maxRank = MODE_RANK[cfg.maxMode] ?? 1;
    Array.from(modeSel.options).forEach((opt) => {
      const rank = MODE_RANK[opt.value] ?? 0;
      opt.disabled = rank > maxRank;
    });
    modeSel.value = cfg.mode;
    document.getElementById('termAutoThreshold').value = String(cfg.autoApplyThreshold ?? 0.92);
    document.getElementById('termSuggestThreshold').value = String(cfg.suggestThreshold ?? 0.78);

    const passiveChk = document.getElementById('termPassiveCheck');
    passiveChk.checked = Boolean(cfg.passiveLearningEnabled);
    passiveChk.disabled = !cfg.allowPassiveLearning;
    document.getElementById('termPassiveCeilingHint').textContent = cfg.allowPassiveLearning
      ? '(Allowed by OOSAI_TERM_ALLOW_PASSIVE_LEARNING=1)'
      : '(Locked OFF by OOSAI_TERM_ALLOW_PASSIVE_LEARNING=0)';

    const llmChk = document.getElementById('termUseLlmCheck');
    llmChk.checked = Boolean(cfg.serverTextUseLlm);
    llmChk.disabled = !cfg.llmConfigured || cfg.maxMode !== 'SERVER_TEXT';
    document.getElementById('termLlmStatusHint').textContent = cfg.llmConfigured
      ? '(Configured: ' + (cfg.llmModel || 'default') + ', timeout ' + cfg.llmTimeoutMs + 'ms)'
      : '(Disabled — OOSAI_TERM_LLM_URL not set)';

    renderRoutingTable();
  }

  function populatePackSelects(packs) {
    const keys = (packs || []).map((p) => p.packKey);
    const fill = (id, includeAll) => {
      const sel = document.getElementById(id);
      if (!sel) return;
      const prev = sel.value;
      sel.innerHTML = '';
      if (includeAll) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'All Packs';
        sel.appendChild(opt);
      }
      for (const p of packs || []) {
        const opt = document.createElement('option');
        opt.value = p.packKey;
        opt.textContent = p.displayName + ' (' + p.packKey + ')';
        sel.appendChild(opt);
      }
      if (prev && keys.includes(prev)) sel.value = prev;
    };
    fill('termRulePackFilter', true);
    fill('newRulePack', false);
    fill('importPackSelect', false);
    fill('dryRunSpecialty', false);
    if (!document.getElementById('newRulePack').value && keys.includes('custom-hospital')) {
      document.getElementById('newRulePack').value = 'custom-hospital';
    }
    if (!document.getElementById('dryRunSpecialty').value && keys.includes('radiology')) {
      document.getElementById('dryRunSpecialty').value = 'radiology';
    }
  }

  const TERM_RULES_PAGE_SIZE = 100;
  let termRulesOffset = 0;
  let termRulesTotal = 0;

  async function refreshTermPacks(searchParams) {
    if (searchParams?.resetPage) {
      termRulesOffset = 0;
    } else if (typeof searchParams?.offset === 'number' && Number.isFinite(searchParams.offset)) {
      termRulesOffset = Math.max(0, Math.floor(searchParams.offset));
    }
    const qs = new URLSearchParams();
    const pk = searchParams?.packKey ?? document.getElementById('termRulePackFilter').value;
    const rt = searchParams?.ruleType ?? document.getElementById('termRuleTypeFilter').value;
    const q = searchParams?.search ?? document.getElementById('termRuleSearch').value.trim();
    if (pk) qs.set('packKey', pk);
    if (rt) qs.set('ruleType', rt);
    if (q) qs.set('search', q);
    qs.set('limit', String(TERM_RULES_PAGE_SIZE));
    qs.set('offset', String(termRulesOffset));

    const res = await apiFetch('/api/v1/terminology/packs?' + qs.toString());
    if (!res.ok) return;
    const data = await res.json();
    termRulesTotal = Number(data.totalRules ?? (data.rules || []).length);
    if (termRulesOffset > 0 && termRulesOffset >= termRulesTotal && termRulesTotal > 0) {
      termRulesOffset = Math.max(0, Math.floor((termRulesTotal - 1) / TERM_RULES_PAGE_SIZE) * TERM_RULES_PAGE_SIZE);
      return refreshTermPacks({ packKey: pk, ruleType: rt, search: q, offset: termRulesOffset });
    }
    termPacksState = data.packs || [];
    populatePackSelects(termPacksState);

    const packsBody = document.getElementById('termPacksBody');
    packsBody.innerHTML =
      termPacksState
        .map(
          (p) =>
            '<tr><td><code>' +
            esc(p.packKey) +
            '</code></td><td>' +
            esc(p.displayName) +
            '</td><td><span class="badge info">' +
            esc(p.source) +
            '</span></td><td>' +
            esc(p.counts?.exact || 0) +
            '</td><td>' +
            esc(p.counts?.canonical || 0) +
            '</td><td>' +
            esc(p.counts?.lasa_block || 0) +
            '</td><td><span class="badge ' +
            (p.enabled ? 'ok' : 'err') +
            '">' +
            (p.enabled ? 'ENABLED' : 'DISABLED') +
            '</span></td><td><button class="ghost" type="button" data-toggle-pack="' +
            esc(p.packKey) +
            '" data-next-enabled="' +
            (p.enabled ? '0' : '1') +
            '">' +
            (p.enabled ? 'Disable' : 'Enable') +
            '</button></td></tr>'
        )
        .join('') || '<tr><td colspan="8">No specialty packs</td></tr>';

    packsBody.querySelectorAll('button[data-toggle-pack]').forEach((btn) => {
      btn.onclick = async () => {
        const packKey = btn.getAttribute('data-toggle-pack');
        const enabled = btn.getAttribute('data-next-enabled') === '1';
        const r = await apiFetch('/api/v1/terminology/packs', {
          method: 'PUT',
          body: JSON.stringify({ packKey, enabled }),
        });
        const d = await r.json().catch(() => ({}));
        setTermMsg(r.ok ? 'Updated pack "' + packKey + '". Publish a release to push to workstations.' : d.error || 'Update failed', !r.ok);
        await refreshTermPacks();
      };
    });

    const pageRules = data.rules || [];
    const rulesBody = document.getElementById('termRulesBody');
    rulesBody.innerHTML =
      pageRules
        .map(
          (r) =>
            '<tr><td><code>' +
            esc(r.packKey) +
            '</code></td><td><span class="badge ' +
            (r.ruleType === 'lasa_block' ? 'err' : r.ruleType === 'exact' ? 'ok' : 'info') +
            '">' +
            esc(r.ruleType) +
            '</span></td><td>' +
            esc(r.from) +
            '</td><td>' +
            esc(r.to) +
            '</td><td>' +
            esc(r.source) +
            '</td><td><button class="danger" type="button" data-del-rule="' +
            esc(r.id) +
            '">Delete</button></td></tr>'
        )
        .join('') || '<tr><td colspan="6">No rules match the filter</td></tr>';

    const pageInfo = document.getElementById('termRulesPageInfo');
    if (pageInfo) {
      if (termRulesTotal === 0 || pageRules.length === 0) {
        pageInfo.textContent = 'Showing 0 of ' + termRulesTotal;
      } else {
        const startNum = termRulesOffset + 1;
        const endNum = Math.min(termRulesTotal, termRulesOffset + pageRules.length);
        pageInfo.textContent = 'Showing ' + startNum + '–' + endNum + ' of ' + termRulesTotal;
      }
    }
    const btnPrev = document.getElementById('btnTermRulesPrev');
    const btnNext = document.getElementById('btnTermRulesNext');
    if (btnPrev) btnPrev.disabled = termRulesOffset <= 0;
    if (btnNext) btnNext.disabled = termRulesOffset + TERM_RULES_PAGE_SIZE >= termRulesTotal;

    rulesBody.querySelectorAll('button[data-del-rule]').forEach((btn) => {
      btn.onclick = async () => {
        const id = Number(btn.getAttribute('data-del-rule'));
        const r = await apiFetch('/api/v1/terminology/packs', {
          method: 'PUT',
          body: JSON.stringify({ deleteRuleId: id }),
        });
        const d = await r.json().catch(() => ({}));
        setTermMsg(r.ok ? 'Deleted rule #' + id + '.' : d.error || 'Delete failed', !r.ok);
        await refreshTermPacks();
      };
    });

    document.getElementById('termLasaChips').innerHTML =
      (data.lasaPairs || [])
        .map((lp) => '<span class="chip">' + esc(lp.from) + ' &#8596; ' + esc(lp.to) + '</span>')
        .join('') || '<span class="hint">Built-in LASA guard active</span>';
  }

  async function refreshTermCandidates() {
    const status = document.getElementById('candStatusFilter').value || 'pending';
    const res = await apiFetch('/api/v1/terminology/candidates?status=' + encodeURIComponent(status));
    if (!res.ok) return;
    const data = await res.json();
    const tbody = document.getElementById('termCandidatesBody');
    const packOptionsHtml = (selectedPack) =>
      (termPacksState.length ? termPacksState : [{ packKey: selectedPack || 'custom-hospital', displayName: selectedPack || 'Custom Hospital' }])
        .map(
          (p) =>
            '<option value="' +
            esc(p.packKey) +
            '"' +
            (p.packKey === selectedPack ? ' selected' : '') +
            '>' +
            esc(p.packKey) +
            '</option>'
        )
        .join('');

    tbody.innerHTML =
      (data.candidates || [])
        .map((c) => {
          const isPending = c.status === 'pending';
          return (
            '<tr data-candidate-id="' +
            esc(c.id) +
            '"><td>#' +
            esc(c.id) +
            '</td><td>' +
            (isPending
              ? '<input class="cand-input" data-cand-from="' + esc(c.id) + '" value="' + esc(c.from) + '" />'
              : esc(c.from)) +
            '</td><td>' +
            (isPending
              ? '<input class="cand-input" data-cand-to="' + esc(c.id) + '" value="' + esc(c.to) + '" />'
              : esc(c.to)) +
            '</td><td>' +
            (isPending
              ? '<select class="cand-input" data-cand-pack="' + esc(c.id) + '">' + packOptionsHtml(c.specialtyPack) + '</select>'
              : '<code>' + esc(c.specialtyPack) + '</code>') +
            '</td><td><span class="badge info">' +
            esc(c.origin) +
            '</span></td><td>' +
            esc(c.hitCount) +
            ' hits / ' +
            esc(c.distinctWorkstations) +
            ' ws</td><td><span class="badge ' +
            (c.status === 'approved' ? 'ok' : c.status === 'rejected' ? 'err' : 'warn') +
            '">' +
            esc(c.status) +
            '</span></td><td class="nowrap">' +
            (isPending
              ? '<button class="ok-btn" type="button" data-approve-cand="' +
                esc(c.id) +
                '">Approve</button> <button class="danger" type="button" data-reject-cand="' +
                esc(c.id) +
                '">Reject</button>'
              : esc(c.reviewedBy || '-')) +
            '</td></tr>'
          );
        })
        .join('') || '<tr><td colspan="8">No candidates in this status</td></tr>';

    tbody.querySelectorAll('button[data-approve-cand]').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.getAttribute('data-approve-cand');
        const fromVal = tbody.querySelector('input[data-cand-from="' + id + '"]')?.value?.trim();
        const toVal = tbody.querySelector('input[data-cand-to="' + id + '"]')?.value?.trim();
        const packVal = tbody.querySelector('select[data-cand-pack="' + id + '"]')?.value?.trim();
        const r = await apiFetch('/api/v1/terminology/candidates/' + encodeURIComponent(id) + '/approve', {
          method: 'POST',
          body: JSON.stringify({ from: fromVal, to: toVal, specialtyPack: packVal }),
        });
        const d = await r.json().catch(() => ({}));
        setTermMsg(
          r.ok
            ? 'Approved candidate #' + id + ' into draft pack "' + packVal + '". Click Publish Release to roll out to workstations.'
            : d.error || 'Approve failed',
          !r.ok
        );
        await refreshTerminologyStudio({ preserveMsg: true });
      };
    });

    tbody.querySelectorAll('button[data-reject-cand]').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.getAttribute('data-reject-cand');
        const r = await apiFetch('/api/v1/terminology/candidates/' + encodeURIComponent(id) + '/reject', {
          method: 'POST',
          body: '{}',
        });
        const d = await r.json().catch(() => ({}));
        setTermMsg(r.ok ? 'Rejected candidate #' + id + ' (suppressed from re-queueing).' : d.error || 'Reject failed', !r.ok);
        await refreshTerminologyStudio({ preserveMsg: true });
      };
    });
  }

  async function refreshTermReleases() {
    const res = await apiFetch('/api/v1/terminology/releases');
    if (!res.ok) return;
    const data = await res.json();
    const tbody = document.getElementById('termReleasesBody');
    tbody.innerHTML =
      (data.releases || [])
        .map((rel) => {
          const t = formatLocalTime(rel.publishedAt);
          return (
            '<tr data-release-version="' +
            esc(rel.version) +
            '"><td><strong>v' +
            esc(rel.version) +
            '</strong> ' +
            (rel.active ? '<span class="badge ok">ACTIVE</span>' : '') +
            '</td><td>' +
            esc(rel.ruleCount) +
            '</td><td><code>' +
            esc(String(rel.checksumSha256 || '').slice(0, 12)) +
            '</code></td><td class="nowrap" title="UTC: ' +
            esc(t.utc) +
            '">' +
            esc(t.text) +
            '<div class="sub-id">' +
            esc(rel.publishedBy || '-') +
            '</div></td><td>' +
            esc(rel.notes || '-') +
            '</td><td>' +
            (rel.active
              ? '-'
              : '<button class="warn-btn" type="button" data-rollback-version="' + esc(rel.version) + '">Rollback</button>') +
            '</td></tr>'
          );
        })
        .join('') || '<tr><td colspan="6">No releases yet</td></tr>';

    tbody.querySelectorAll('button[data-rollback-version]').forEach((btn) => {
      btn.onclick = async () => {
        const ver = btn.getAttribute('data-rollback-version');
        const r = await apiFetch('/api/v1/terminology/rollback/' + encodeURIComponent(ver), {
          method: 'POST',
          body: '{}',
        });
        const d = await r.json().catch(() => ({}));
        setTermMsg(
          r.ok ? 'Rolled back active release to v' + ver + ' (exact prior checksum restored).' : d.error || 'Rollback failed',
          !r.ok
        );
        await refreshTerminologyStudio({ preserveMsg: true });
      };
    });
  }

  async function refreshTerminologyStudio(opts) {
    const preserveMsg = Boolean(opts && opts.preserveMsg);
    const silent = Boolean(opts && opts.silent);
    try {
      const cfgRes = await apiFetch('/api/v1/terminology/config');
      if (!cfgRes.ok) return;
      const cfg = await cfgRes.json();
      renderTermConfig(cfg);
      if (!silent) {
        await refreshTermPacks();
        await Promise.all([refreshTermCandidates(), refreshTermReleases()]);
        if (!preserveMsg) setTermMsg('', false);
      }
    } catch (err) {
      if (!silent) setTermMsg(err?.message || 'Failed to load Terminology Studio', true);
    }
  }

  // ---- Roaming Doctor Profiles Governance UI ----
  function setProfilesMsg(text, isErr) {
    const el = document.getElementById('profilesStudioMsg');
    if (!el) return;
    el.className = isErr ? 'action-msg err-msg' : 'action-msg';
    el.textContent = text || '';
  }

  function renderDoctorProfilesTable() {
    const badge = document.getElementById('profilesCountBadge');
    if (badge) {
      badge.textContent = String(doctorProfilesState.length);
      badge.classList.toggle('hidden', doctorProfilesState.length <= 0);
    }

    const activeCount = doctorProfilesState.filter((p) => p.status === 'ACTIVE').length;
    const totalRules = doctorProfilesState.reduce((acc, p) => acc + Number(p.ruleCount || 0), 0);
    const summaryEl = document.getElementById('profilesSummaryLine');
    if (summaryEl) {
      summaryEl.textContent =
        doctorProfilesState.length +
        ' profile(s) (' +
        activeCount +
        ' active) • ' +
        totalRules +
        ' personal pronunciation rule(s) • Self-service creation: ' +
        (allowSelfServiceProfilesState ? 'ENABLED' : 'IT-ONLY');
    }

    const toggleEl = document.getElementById('allowSelfServiceProfilesCheck');
    if (toggleEl) {
      toggleEl.checked = Boolean(allowSelfServiceProfilesState);
    }

    const tbody = document.getElementById('doctorProfilesBody');
    if (!tbody) return;
    tbody.innerHTML =
      doctorProfilesState
        .map((p) => {
          const seen = formatLocalTime(p.lastSeenAt);
          const isActive = p.status === 'ACTIVE';
          return (
            '<tr data-profile-id="' +
            esc(p.profileId) +
            '"><td><code>' +
            esc(p.profileId) +
            '</code><div class="sub-id">by ' +
            esc(p.createdBy || 'self') +
            '</div></td><td>' +
            esc(p.displayName) +
            '</td><td>' +
            (p.specialtyPack ? '<span class="badge info">' + esc(p.specialtyPack) + '</span>' : '<span class="meta-detail">All</span>') +
            '</td><td>' +
            (p.hasPin ? '<span class="badge ok">PIN Set</span>' : '<span class="badge warn">No PIN</span>') +
            '</td><td>' +
            esc(p.ruleCount || 0) +
            '</td><td>v' +
            esc(p.termsVersion || 1) +
            '</td><td><span class="badge ' +
            (isActive ? 'ok' : 'err') +
            '">' +
            esc(p.status) +
            '</span></td><td class="nowrap" title="UTC: ' +
            esc(seen.utc) +
            '">' +
            esc(seen.text) +
            '</td><td class="nowrap">' +
            '<button class="warn-btn" type="button" data-reset-pin-profile="' +
            esc(p.profileId) +
            '">Reset PIN</button> ' +
            '<button class="' +
            (isActive ? 'danger' : 'ok-btn') +
            '" type="button" data-toggle-profile-status="' +
            esc(p.profileId) +
            '" data-next-status="' +
            (isActive ? 'DISABLED' : 'ACTIVE') +
            '">' +
            (isActive ? 'Disable' : 'Enable') +
            '</button></td></tr>'
          );
        })
        .join('') || '<tr><td colspan="9">No doctor profiles created yet</td></tr>';

    tbody.querySelectorAll('button[data-reset-pin-profile]').forEach((btn) => {
      btn.onclick = async () => {
        const pid = btn.getAttribute('data-reset-pin-profile');
        btn.disabled = true;
        const r = await apiFetch('/api/v1/admin/profiles/' + encodeURIComponent(pid), {
          method: 'PATCH',
          body: JSON.stringify({ resetPin: true }),
        });
        const d = await r.json().catch(() => ({}));
        setProfilesMsg(
          r.ok ? 'Cleared PIN & lockouts for profile "' + pid + '".' : d.error || 'Reset PIN failed',
          !r.ok
        );
        await refreshDoctorProfiles({ preserveMsg: true });
      };
    });

    tbody.querySelectorAll('button[data-toggle-profile-status]').forEach((btn) => {
      btn.onclick = async () => {
        const pid = btn.getAttribute('data-toggle-profile-status');
        const nextStatus = btn.getAttribute('data-next-status');
        btn.disabled = true;
        const r = await apiFetch('/api/v1/admin/profiles/' + encodeURIComponent(pid), {
          method: 'PATCH',
          body: JSON.stringify({ status: nextStatus }),
        });
        const d = await r.json().catch(() => ({}));
        setProfilesMsg(
          r.ok ? 'Updated profile "' + pid + '" status to ' + nextStatus + '.' : d.error || 'Status update failed',
          !r.ok
        );
        await refreshDoctorProfiles({ preserveMsg: true });
      };
    });
  }

  async function refreshDoctorProfiles(opts) {
    const preserveMsg = Boolean(opts && opts.preserveMsg);
    const silent = Boolean(opts && opts.silent);
    try {
      const res = await apiFetch('/api/v1/admin/profiles');
      if (!res.ok) return;
      const data = await res.json();
      doctorProfilesState = data.profiles || [];
      allowSelfServiceProfilesState = Boolean(data.allowSelfServiceProfiles);
      renderDoctorProfilesTable();
      if (!silent && !preserveMsg) setProfilesMsg('', false);
    } catch (err) {
      if (!silent) setProfilesMsg(err?.message || 'Failed to load doctor profiles', true);
    }
  }

  document.getElementById('btnTabAudit').onclick = () => switchMainTab('audit');
  document.getElementById('btnTabTerminology').onclick = () => switchMainTab('terminology');
  document.getElementById('btnTabProfiles').onclick = () => switchMainTab('profiles');
  document.getElementById('btnTabFormulary').onclick = () => switchMainTab('formulary');
  document.getElementById('btnTabTemplates').onclick = () => switchMainTab('templates');
  document.getElementById('btnRefreshProfiles').onclick = () => refreshDoctorProfiles();

  // ---- Indian Drug Formulary Manager UI ----
  function setFormularyMsg(text, isErr) {
    const el = document.getElementById('formularyStudioMsg');
    if (!el) return;
    el.className = isErr ? 'action-msg err-msg' : 'action-msg';
    el.textContent = text || '';
  }

  async function loadFormularyPage(opts) {
    const resetPage = Boolean(opts && opts.resetPage);
    if (resetPage) formularyOffset = 0;
    else if (opts && typeof opts.offset === 'number') formularyOffset = Math.max(0, opts.offset);

    const q = document.getElementById('formularyQuery')?.value?.trim() || '';
    const specialty = document.getElementById('formularySpecFilter')?.value || '';
    const form = document.getElementById('formularyFormFilter')?.value || '';
    const params = new URLSearchParams({
      limit: String(FORMULARY_PAGE_SIZE),
      offset: String(formularyOffset),
    });
    if (q) params.set('q', q);
    if (specialty) params.set('specialty', specialty);
    if (form) params.set('form', form);

    const res = await apiFetch('/api/v1/formulary/search?' + params.toString());
    if (!res.ok) return;
    const data = await res.json();
    const tbody = document.getElementById('formularyTableBody');
    if (!tbody) return;

    tbody.innerHTML =
      (data.entries || [])
        .map(
          (e) =>
            '<tr><td><strong>' +
            esc(e.brand) +
            '</strong></td><td>' +
            esc(e.generic || '-') +
            '</td><td><span class="badge info">' +
            esc(e.form) +
            '</span></td><td>' +
            esc((e.strengths || []).join(', ') || '-') +
            '</td><td>' +
            esc(e.specialty) +
            '</td><td>' +
            (e.lasaGroup ? '<span class="badge warn">LASA</span> ' : '') +
            '<span class="badge ' +
            (e.source === 'hospital' ? 'ok' : 'info') +
            '">' +
            esc(e.source || 'baseline') +
            '</span></td></tr>'
        )
        .join('') || '<tr><td colspan="6">No matching formulary entries</td></tr>';

    const total = Number(data.total || 0);
    const shownStart = total === 0 ? 0 : formularyOffset + 1;
    const shownEnd = Math.min(total, formularyOffset + (data.entries || []).length);
    const pageInfo = document.getElementById('formularyPageInfo');
    if (pageInfo) {
      pageInfo.textContent = 'Showing ' + shownStart + '-' + shownEnd + ' of ' + total + ' brands';
    }
    const prevBtn = document.getElementById('btnFormularyPrev');
    const nextBtn = document.getElementById('btnFormularyNext');
    if (prevBtn) prevBtn.disabled = formularyOffset <= 0;
    if (nextBtn) nextBtn.disabled = formularyOffset + FORMULARY_PAGE_SIZE >= total;
  }

  async function refreshFormularyStudio(opts) {
    const preserveMsg = Boolean(opts && opts.preserveMsg);
    const silent = Boolean(opts && opts.silent);
    try {
      const statsRes = await apiFetch('/api/v1/formulary/stats');
      if (!statsRes.ok) return;
      const stats = await statsRes.json();

      const badge = document.getElementById('formularyCountBadge');
      if (badge) {
        badge.textContent = String(stats.totalCount || 0);
        badge.classList.toggle('hidden', Number(stats.totalCount || 0) <= 0);
      }
      const verBadge = document.getElementById('formularyVersionBadge');
      if (verBadge) verBadge.textContent = 'Pack v' + esc(stats.version || 2);

      const sumLine = document.getElementById('formularySummaryLine');
      if (sumLine) {
        sumLine.textContent =
          (stats.totalCount || 0) +
          ' active Indian pharmacy brands (' +
          (stats.baselineCount || 0) +
          ' baseline + ' +
          (stats.hospitalOverrideCount || 0) +
          ' hospital overrides) • ' +
          (stats.lasaCount || 0) +
          ' ISMP LASA-protected entries.';
      }

      const specSel = document.getElementById('formularySpecFilter');
      if (specSel && stats.specialtyCounts) {
        const curVal = specSel.value;
        const specs = Object.keys(stats.specialtyCounts).sort();
        specSel.innerHTML =
          '<option value="">All Specialties</option>' +
          specs
            .map(
              (s) =>
                '<option value="' +
                esc(s) +
                '">' +
                esc(s) +
                ' (' +
                esc(stats.specialtyCounts[s]) +
                ')</option>'
            )
            .join('');
        specSel.value = curVal;
      }

      const chipsEl = document.getElementById('formularyStatsChips');
      if (chipsEl && stats.specialtyCounts) {
        chipsEl.innerHTML = Object.entries(stats.specialtyCounts)
          .sort((a, b) => b[1] - a[1])
          .slice(0, 10)
          .map(([k, v]) => '<span class="chip info-chip">' + esc(k) + ': ' + esc(v) + '</span>')
          .join('');
      }

      if (!silent) {
        await loadFormularyPage({ resetPage: false });
        if (!preserveMsg) setFormularyMsg('', false);
      }
    } catch (err) {
      if (!silent) setFormularyMsg(err?.message || 'Failed to load formulary stats', true);
    }
  }

  document.getElementById('btnRefreshFormulary').onclick = () => refreshFormularyStudio();
  document.getElementById('formularySearchForm').onsubmit = async (ev) => {
    ev.preventDefault();
    await loadFormularyPage({ resetPage: true });
  };
  document.getElementById('formularySpecFilter').onchange = () => loadFormularyPage({ resetPage: true });
  document.getElementById('formularyFormFilter').onchange = () => loadFormularyPage({ resetPage: true });
  document.getElementById('btnFormularyPrev').onclick = () =>
    loadFormularyPage({ offset: Math.max(0, formularyOffset - FORMULARY_PAGE_SIZE) });
  document.getElementById('btnFormularyNext').onclick = () =>
    loadFormularyPage({ offset: formularyOffset + FORMULARY_PAGE_SIZE });

  document.getElementById('formularyImportFile').onchange = async (ev) => {
    const f = ev.target.files?.[0];
    if (!f) return;
    document.getElementById('formularyImportText').value = await f.text();
  };

  document.getElementById('formularyImportForm').onsubmit = async (ev) => {
    ev.preventDefault();
    const rawText = document.getElementById('formularyImportText').value.trim();
    if (!rawText) {
      setFormularyMsg('Paste CSV/JSON formulary entries or select a file first.', true);
      return;
    }
    const res = await apiFetch('/api/v1/formulary/import', {
      method: 'POST',
      body: JSON.stringify({ text: rawText }),
    });
    const data = await res.json().catch(() => ({}));
    setFormularyMsg(
      res.ok
        ? 'Imported ' +
            data.importedCount +
            ' formulary entry(ies) (Pack v' +
            data.version +
            ', skipped: ' +
            data.skippedCount +
            ', LASA protected: ' +
            data.lasaFlaggedCount +
            ').'
        : data.error || 'Formulary import failed',
      !res.ok
    );
    if (res.ok) {
      document.getElementById('formularyImportText').value = '';
      const fIn = document.getElementById('formularyImportFile');
      if (fIn) fIn.value = '';
      await refreshFormularyStudio({ preserveMsg: true });
    }
  };

  // ---- Department Voice Templates UI ----
  function setTemplatesMsg(text, isErr) {
    const el = document.getElementById('templatesStudioMsg');
    if (!el) return;
    el.className = isErr ? 'action-msg err-msg' : 'action-msg';
    el.textContent = text || '';
  }

  function renderDeptTemplatesTable() {
    const badge = document.getElementById('templatesCountBadge');
    if (badge) {
      badge.textContent = String(deptTemplatesState.length);
      badge.classList.toggle('hidden', deptTemplatesState.length <= 0);
    }
    const tbody = document.getElementById('deptTemplatesBody');
    if (!tbody) return;
    tbody.innerHTML =
      deptTemplatesState
        .map(
          (t) =>
            '<tr><td><code>' +
            esc(t.macro) +
            '</code></td><td>' +
            esc(t.trigger) +
            '</td><td><span class="badge info">' +
            esc(t.specialty) +
            '</span></td><td class="details-cell">' +
            esc(String(t.text || '').slice(0, 140)) +
            (String(t.text || '').length > 140 ? '&hellip;' : '') +
            '</td><td><span class="badge ' +
            (t.builtin ? 'info' : 'ok') +
            '">' +
            (t.builtin ? 'built-in' : 'hospital') +
            '</span></td><td>' +
            (t.builtin
              ? '<span class="meta-detail">Default</span>'
              : '<button class="danger" type="button" data-del-dept-tpl="' + esc(t.id) + '">Delete</button>') +
            '</td></tr>'
        )
        .join('') || '<tr><td colspan="6">No templates configured</td></tr>';

    tbody.querySelectorAll('button[data-del-dept-tpl]').forEach((btn) => {
      btn.onclick = async () => {
        const id = btn.getAttribute('data-del-dept-tpl');
        btn.disabled = true;
        const r = await apiFetch('/api/v1/admin/templates/' + encodeURIComponent(id), { method: 'DELETE' });
        const d = await r.json().catch(() => ({}));
        setTemplatesMsg(r.ok ? 'Deleted custom department template.' : d.error || 'Delete failed', !r.ok);
        await refreshDepartmentTemplates({ preserveMsg: true });
      };
    });
  }

  async function refreshDepartmentTemplates(opts) {
    const preserveMsg = Boolean(opts && opts.preserveMsg);
    const silent = Boolean(opts && opts.silent);
    try {
      const res = await apiFetch('/api/v1/admin/templates');
      if (!res.ok) return;
      const data = await res.json();
      deptTemplatesState = data.templates || [];
      const sumLine = document.getElementById('templatesSummaryLine');
      if (sumLine) {
        sumLine.textContent =
          deptTemplatesState.length +
          ' department voice template(s) (' +
          (data.builtinCount || 0) +
          ' built-in OPD/Radiology defaults, ' +
          (data.customCount || 0) +
          ' hospital overrides).';
      }
      renderDeptTemplatesTable();
      if (!silent && !preserveMsg) setTemplatesMsg('', false);
    } catch (err) {
      if (!silent) setTemplatesMsg(err?.message || 'Failed to load department templates', true);
    }
  }

  document.getElementById('btnRefreshTemplates').onclick = () => refreshDepartmentTemplates();
  document.getElementById('deptTemplateForm').onsubmit = async (ev) => {
    ev.preventDefault();
    const macro = document.getElementById('deptTplMacro').value.trim();
    const trigger = document.getElementById('deptTplTrigger').value.trim();
    const title = document.getElementById('deptTplTitle').value.trim();
    const specialty = document.getElementById('deptTplSpecialty').value.trim() || 'general-medicine';
    const text = document.getElementById('deptTplText').value.trim();
    const res = await apiFetch('/api/v1/admin/templates', {
      method: 'POST',
      body: JSON.stringify({ macro, trigger, title, specialty, text }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setTemplatesMsg(data.error || 'Failed to save department template', true);
      return;
    }
    document.getElementById('deptTplMacro').value = '';
    document.getElementById('deptTplTrigger').value = '';
    document.getElementById('deptTplTitle').value = '';
    document.getElementById('deptTplText').value = '';
    setTemplatesMsg('Saved department template "' + data.template.macro + '".', false);
    await refreshDepartmentTemplates({ preserveMsg: true });
  };

  document.getElementById('allowSelfServiceProfilesCheck').onchange = async (ev) => {
    const checked = Boolean(ev.target.checked);
    const res = await apiFetch('/api/v1/admin/profiles/settings', {
      method: 'PUT',
      body: JSON.stringify({ allowSelfServiceProfiles: checked }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      ev.target.checked = !checked;
      setProfilesMsg(data.error || 'Failed to update self-service setting', true);
      return;
    }
    allowSelfServiceProfilesState = Boolean(data.allowSelfServiceProfiles);
    renderDoctorProfilesTable();
    setProfilesMsg(
      'Self-service doctor profile creation is now ' + (allowSelfServiceProfilesState ? 'ENABLED.' : 'DISABLED (IT-only).'),
      false
    );
  };

  document.getElementById('createProfileForm').onsubmit = async (ev) => {
    ev.preventDefault();
    const profileId = document.getElementById('newProfileId').value.trim();
    const displayName = document.getElementById('newProfileDisplayName').value.trim();
    const specialtyPack = document.getElementById('newProfileSpecialty').value.trim();
    const pin = document.getElementById('newProfilePin').value.trim();
    const res = await apiFetch('/api/v1/admin/profiles', {
      method: 'POST',
      body: JSON.stringify({
        profileId,
        displayName: displayName || profileId,
        specialtyPack,
        pin: pin || undefined,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setProfilesMsg(data.error || 'Failed to create doctor profile', true);
      return;
    }
    document.getElementById('newProfileId').value = '';
    document.getElementById('newProfileDisplayName').value = '';
    document.getElementById('newProfileSpecialty').value = '';
    document.getElementById('newProfilePin').value = '';
    setProfilesMsg('Created doctor profile "' + data.profile.profileId + '".', false);
    await refreshDoctorProfiles({ preserveMsg: true });
  };
  document.getElementById('btnSubConfig').onclick = () => switchTermSub('config');
  document.getElementById('btnSubPacks').onclick = () => switchTermSub('packs');
  document.getElementById('btnSubQueue').onclick = () => switchTermSub('queue');
  document.getElementById('btnSubDryRun').onclick = () => switchTermSub('dryrun');
  document.getElementById('btnRefreshTerminology').onclick = () => refreshTerminologyStudio();

  document.getElementById('termConfigForm').onsubmit = async (ev) => {
    ev.preventDefault();
    const res = await apiFetch('/api/v1/terminology/config', {
      method: 'PUT',
      body: JSON.stringify({
        mode: document.getElementById('termModeSelect').value,
        autoApplyThreshold: Number(document.getElementById('termAutoThreshold').value),
        suggestThreshold: Number(document.getElementById('termSuggestThreshold').value),
        passiveLearningEnabled: document.getElementById('termPassiveCheck').checked,
        serverTextUseLlm: document.getElementById('termUseLlmCheck').checked,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setTermMsg(data.error || 'Failed to save configuration', true);
      return;
    }
    renderTermConfig(data);
    setTermMsg('Terminology configuration saved (effective mode: ' + data.mode + ').', false);
  };

  document.getElementById('addRoutingForm').onsubmit = (ev) => {
    ev.preventDefault();
    const priority = Number(document.getElementById('routePriority').value || 50);
    const matchType = document.getElementById('routeMatchType').value;
    const pattern = document.getElementById('routePattern').value.trim();
    const packKeys = document
      .getElementById('routePacks')
      .value.split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    if (!pattern || packKeys.length === 0) {
      setTermMsg('Routing pattern and at least one pack key are required.', true);
      return;
    }
    termRoutingDraft.push({ priority, matchType, pattern, packKeys, enabled: true });
    termRoutingDraft.sort((a, b) => a.priority - b.priority);
    document.getElementById('routePattern').value = '';
    document.getElementById('routePacks').value = '';
    renderRoutingTable();
  };

  document.getElementById('btnSaveRoutingRules').onclick = async () => {
    const res = await apiFetch('/api/v1/terminology/config', {
      method: 'PUT',
      body: JSON.stringify({ routingRules: termRoutingDraft }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setTermMsg(data.error || 'Failed to save routing rules', true);
      return;
    }
    renderTermConfig(data);
    setTermMsg('Saved ' + termRoutingDraft.length + ' specialty routing rule(s).', false);
  };

  document.getElementById('btnHarvestMasters').onclick = async () => {
    const res = await apiFetch('/api/v1/terminology/harvest-masters', { method: 'POST', body: '{}' });
    const data = await res.json().catch(() => ({}));
    setTermMsg(
      res.ok
        ? 'Harvested ' + data.harvestedTerms + ' hospital master terms from ' + data.sourceRows + ' catalog rows.'
        : data.error || 'Harvest failed',
      !res.ok
    );
    await refreshTermPacks();
  };

  document.getElementById('ruleFilterForm').onsubmit = async (ev) => {
    ev.preventDefault();
    await refreshTermPacks({ resetPage: true });
  };
  document.getElementById('termRulePackFilter').onchange = () => refreshTermPacks({ resetPage: true });
  document.getElementById('termRuleTypeFilter').onchange = () => refreshTermPacks({ resetPage: true });
  document.getElementById('btnTermRulesPrev').onclick = () =>
    refreshTermPacks({ offset: Math.max(0, termRulesOffset - TERM_RULES_PAGE_SIZE) });
  document.getElementById('btnTermRulesNext').onclick = () =>
    refreshTermPacks({ offset: termRulesOffset + TERM_RULES_PAGE_SIZE });

  document.getElementById('addRuleForm').onsubmit = async (ev) => {
    ev.preventDefault();
    const packKey = document.getElementById('newRulePack').value;
    const ruleType = document.getElementById('newRuleType').value;
    const from = document.getElementById('newRuleFrom').value.trim();
    const to = document.getElementById('newRuleTo').value.trim() || from;
    const res = await apiFetch('/api/v1/terminology/packs', {
      method: 'PUT',
      body: JSON.stringify({ rule: { packKey, ruleType, from, to } }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setTermMsg(data.error || 'Failed to add rule', true);
      return;
    }
    document.getElementById('newRuleFrom').value = '';
    document.getElementById('newRuleTo').value = '';
    setTermMsg('Added ' + ruleType + ' rule to "' + packKey + '".', false);
    await refreshTermPacks();
  };

  document.getElementById('importRulesFile').onchange = async (ev) => {
    const f = ev.target.files?.[0];
    if (!f) return;
    document.getElementById('importRulesText').value = await f.text();
  };

  document.getElementById('importPackForm').onsubmit = async (ev) => {
    ev.preventDefault();
    const packKey = document.getElementById('importPackSelect').value;
    const text = document.getElementById('importRulesText').value;
    const res = await apiFetch('/api/v1/terminology/packs/' + encodeURIComponent(packKey) + '/import', {
      method: 'POST',
      body: JSON.stringify({ text }),
    });
    const data = await res.json().catch(() => ({}));
    setTermMsg(
      res.ok
        ? 'Imported ' + data.imported + ' rule(s) into "' + packKey + '" (skipped LASA: ' + data.skippedLasa + ').'
        : data.error || 'Import failed',
      !res.ok
    );
    if (res.ok) {
      document.getElementById('importRulesText').value = '';
      const fIn = document.getElementById('importRulesFile');
      if (fIn) fIn.value = '';
      await refreshTermPacks();
    }
  };

  document.getElementById('candStatusFilter').onchange = () => refreshTermCandidates();
  document.getElementById('btnRefreshQueue').onclick = () => refreshTermCandidates();

  document.getElementById('dryRunForm').onsubmit = async (ev) => {
    ev.preventDefault();
    const text = document.getElementById('dryRunText').value;
    const specialtyPack = document.getElementById('dryRunSpecialty').value;
    const mode = document.getElementById('dryRunMode').value;
    const res = await apiFetch('/api/v1/terminology/dry-run', {
      method: 'POST',
      body: JSON.stringify({ text, specialtyPack, mode, useDraft: true }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setTermMsg(data.error || 'Dry-run failed', true);
      return;
    }
    const box = document.getElementById('dryRunResultBox');
    box.classList.remove('hidden');
    document.getElementById('dryRunRefinedText').textContent = data.refinedText || '';
    document.getElementById('dryRunMetaLine').textContent =
      'Engine: ' + data.engine + ' • Pack: ' + data.primaryPack + ' • Latency: ' + data.latencyMs + 'ms';
    document.getElementById('dryRunAutoChips').innerHTML =
      (data.autoApplied || [])
        .map(
          (a) =>
            '<span class="chip ok-chip">' +
            esc(a.from) +
            ' &rarr; ' +
            esc(a.to) +
            ' (' +
            esc(a.stage) +
            ', ' +
            esc(a.confidence) +
            ')</span>'
        )
        .join('') || '<span class="hint">None</span>';
    document.getElementById('dryRunSuggestChips').innerHTML =
      (data.suggestions || [])
        .map(
          (s) =>
            '<span class="chip warn-chip">' +
            esc(s.from) +
            ' &rarr; ' +
            esc(s.to) +
            '? (' +
            esc(s.confidence) +
            (s.lasaFlagged ? ', LASA' : '') +
            ')</span>'
        )
        .join('') || '<span class="hint">None</span>';
    document.getElementById('dryRunLasaChips').innerHTML =
      (data.lasaProtected || [])
        .map((l) => '<span class="chip">' + esc(l.from) + ' &#8800; ' + esc(l.to) + ' (Protected)</span>')
        .join('') || '<span class="hint">None triggered</span>';
  };

  document.getElementById('publishReleaseForm').onsubmit = async (ev) => {
    ev.preventDefault();
    const notes = document.getElementById('publishNotes').value.trim();
    const res = await apiFetch('/api/v1/terminology/publish', {
      method: 'POST',
      body: JSON.stringify({ notes }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      setTermMsg(data.error || 'Publish failed', true);
      return;
    }
    document.getElementById('publishNotes').value = '';
    setTermMsg('Published immutable release v' + data.release.version + ' (' + data.release.ruleCount + ' active rules).', false);
    await refreshTerminologyStudio({ preserveMsg: true });
  };

  document.getElementById('btnAdminLogout').onclick = async () => {
    try {
      await apiFetch('/api/v1/auth/logout', { method: 'POST', body: '{}' });
    } catch {}
    setSession(null);
    showLoggedOut('Signed out.');
  };

  const existing = getSession();
  if (existing?.accessToken) {
    showLoggedIn(existing);
    refresh();
  }
})();
`;
}
