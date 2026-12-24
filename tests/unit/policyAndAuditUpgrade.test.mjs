import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import {
  loadEffectiveConfig,
  resolveEffectiveSttModel,
  resetPreconfiguredCacheForTesting,
  MIN_CLIENT_MODEL_BUDGET_MB,
  MAX_CLIENT_MODEL_BUDGET_MB,
} from '../../extension/src/common/policyConfig.js';
import { validateClientAuditEvent } from '../../backend/src/audit.js';
import { openDatabase } from '../../backend/src/db.js';
import { createBackendServer } from '../../backend/src/server.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

function createEcdsaKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const publicKeyJwk = publicKey.export({ format: 'jwk' });
  const sign = (message) =>
    crypto.sign('sha256', Buffer.from(message, 'utf8'), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64');
  return { publicKeyJwk, sign };
}

function mockBrowserStorage({ managed = {}, local = {} } = {}) {
  globalThis.browser = {
    storage: {
      managed: {
        get: async () => ({ ...managed }),
      },
      local: {
        get: async (keys) => {
          const arr = Array.isArray(keys) ? keys : [keys];
          const out = {};
          for (const k of arr) {
            if (k in local) out[k] = local[k];
          }
          return out;
        },
        set: async (items) => {
          Object.assign(local, items);
        },
      },
    },
  };
}

describe('Managed Policy Upgrade, Non-PHI Audit Allowlist, DB Migration, Device Profile & Pack Caps', () => {
  afterEach(() => {
    delete globalThis.browser;
    delete globalThis.chrome;
    resetPreconfiguredCacheForTesting();
  });

  it('managed_schema.json defines all v1/v2 keys and policyConfig enforces defaults, hardware-adaptive 1536 MB WebGPU / 1024 MB CPU clamping, and whisperModel backward compatibility', async () => {
    const schemaPath = path.join(ROOT, 'extension/manifests/managed_schema.json');
    const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
    const props = schema.properties || {};

    const expectedKeys = [
      'modelProfile',
      'liveTypingStyle',
      'noiseSuppression',
      'clinicalLlmEnabled',
      'sttModel',
      'nerModel',
      'enableMedicalExtraction',
      'enableSemanticLinking',
      'maxClientModelBudgetMB',
      'micProfile',
      'autoPreloadModels',
    ];
    for (const k of expectedKeys) {
      assert.ok(k in props, `managed_schema.json missing property "${k}"`);
    }
    assert.equal(props.liveTypingStyle.default, 'glass-preview');
    assert.equal(props.noiseSuppression.default, true);
    assert.equal(props.clinicalLlmEnabled.default, false);
    assert.equal(props.enableSemanticLinking.default, false);
    assert.equal(props.enableMedicalExtraction.default, true);
    assert.equal(props.maxClientModelBudgetMB.minimum, 256);
    assert.equal(props.maxClientModelBudgetMB.maximum, 1536);
    assert.equal(props.maxClientModelBudgetMB.default, 1000);

    // 1. Default values when nothing is configured
    mockBrowserStorage({});
    const defCfg = await loadEffectiveConfig();
    assert.equal(defCfg.modelProfile, 'auto');
    assert.equal(defCfg.sttModel, '');
    assert.equal(defCfg.nerModel, 'auto');
    assert.equal(defCfg.enableMedicalExtraction, true);
    assert.equal(defCfg.enableSemanticLinking, false);
    assert.equal(defCfg.maxClientModelBudgetMB, 1000);
    assert.equal(defCfg.micProfile, 'standard');
    assert.equal(defCfg.autoPreloadModels, false);
    assert.equal(defCfg.whisperModelExplicit, false);

    // 2. Ceiling clamping (<= 1536 MB WebGPU hard ceiling, <= 1024 MB CPU runtime ceiling, >= 256 MB) and managed policy ceiling over user prefs
    mockBrowserStorage({
      managed: {
        serverUrl: 'http://127.0.0.1:8787',
        maxClientModelBudgetMB: 4096,
      },
      local: {
        oosai_user_prefs_v1: {
          maxClientModelBudgetMB: 2048,
        },
      },
    });
    const clampedHigh = await loadEffectiveConfig();
    assert.equal(clampedHigh.maxClientModelBudgetMB, MAX_CLIENT_MODEL_BUDGET_MB);
    assert.equal(clampedHigh.maxClientModelBudgetMB, 1536);

    // Hardware-adaptive runtime clamping: CPU-only strictly clamps to 1024 MB, WebGPU allows up to 1536 MB
    const clampedCpuRuntime = resolveEffectiveSttModel(clampedHigh, {
      webgpuAvailable: false,
      optimalWasmThreads: 4,
      deviceMemoryGB: 8,
    });
    assert.equal(clampedCpuRuntime.budgetMB, 1024);
    const clampedWebGpuRuntime = resolveEffectiveSttModel(clampedHigh, {
      webgpuAvailable: true,
      shaderF16: true,
      deviceMemoryGB: 8,
      maxBufferSize: 512 * 1024 * 1024,
    });
    assert.equal(clampedWebGpuRuntime.budgetMB, 1536);

    mockBrowserStorage({
      managed: {
        serverUrl: 'http://127.0.0.1:8787',
        maxClientModelBudgetMB: 700,
      },
      local: {
        oosai_user_prefs_v1: {
          maxClientModelBudgetMB: 950,
        },
      },
    });
    const cappedByManaged = await loadEffectiveConfig();
    assert.equal(cappedByManaged.maxClientModelBudgetMB, 700, 'User prefs must not exceed managed ceiling');

    mockBrowserStorage({
      local: {
        oosai_user_prefs_v1: { maxClientModelBudgetMB: 64 },
      },
    });
    const clampedLow = await loadEffectiveConfig();
    assert.equal(clampedLow.maxClientModelBudgetMB, MIN_CLIENT_MODEL_BUDGET_MB);

    // 3. whisperModel backward-compatibility precedence in resolveEffectiveSttModel
    const cpuProbe = { webgpuAvailable: false, optimalWasmThreads: 4, deviceMemoryGB: 8 };

    // 3a. Legacy whisperModel wins when modelProfile is 'auto' and sttModel is unset
    mockBrowserStorage({
      managed: { serverUrl: 'http://127.0.0.1:8787', whisperModel: 'Xenova/whisper-tiny.en' },
    });
    const legacyCfg = await loadEffectiveConfig();
    assert.equal(legacyCfg.whisperModelExplicit, true);
    const legacyResolved = resolveEffectiveSttModel(legacyCfg, cpuProbe);
    assert.equal(legacyResolved.sttSource, 'explicit-whisperModel');
    assert.equal(legacyResolved.sttModel, 'Xenova/whisper-tiny.en');

    // 3b. Explicit modelProfile overrides legacy whisperModel when sttModel is empty
    const profileResolved = resolveEffectiveSttModel(
      { ...legacyCfg, modelProfile: 'lite' },
      cpuProbe
    );
    assert.equal(profileResolved.sttSource, 'profile');
    assert.equal(profileResolved.sttModel, 'Xenova/whisper-base.en');

    // 3b-ii. Moonshine remains selectable via explicit sttModel override
    const moonshineResolved = resolveEffectiveSttModel(
      { ...legacyCfg, modelProfile: 'lite', sttModel: 'onnx-community/moonshine-base-ONNX' },
      cpuProbe
    );
    assert.equal(moonshineResolved.sttSource, 'explicit-sttModel');
    assert.equal(moonshineResolved.sttModel, 'onnx-community/moonshine-base-ONNX');

    // 3c. Explicit sttModel outranks both whisperModel and modelProfile
    const explicitSttResolved = resolveEffectiveSttModel(
      { ...legacyCfg, modelProfile: 'lite', sttModel: 'onnx-community/distil-small.en' },
      cpuProbe
    );
    assert.equal(explicitSttResolved.sttSource, 'explicit-sttModel');
    assert.equal(explicitSttResolved.sttModel, 'onnx-community/distil-small.en');
  });

  it('validateClientAuditEvent allows new non-PHI metrics and rejects PHI keys/strings', () => {
    const valid = validateClientAuditEvent({
      eventType: 'FORM_AUTOFILLED',
      filledCount: 5,
      latencyMs: 120,
      metadata: {
        mode: 'smart-fill',
        extractedEntityCount: 7,
        negatedEntityCount: 2,
        modelProfile: 'standard-cpu',
        runtimeBackend: 'wasm',
        nerEngine: 'biomedical-ner-all-q8',
      },
    });
    assert.equal(valid.ok, true);
    assert.deepEqual(valid.event.metadata, {
      mode: 'smart-fill',
      extractedEntityCount: 7,
      negatedEntityCount: 2,
      modelProfile: 'standard-cpu',
      runtimeBackend: 'wasm',
      nerEngine: 'biomedical-ner-all-q8',
    });

    // Accept 'webgpu' runtimeBackend
    const validWebGpu = validateClientAuditEvent({
      eventType: 'STT_WARMUP',
      metadata: { runtimeBackend: 'webgpu', modelProfile: 'pro-webgpu-fp16' },
    });
    assert.equal(validWebGpu.ok, true);

    // Reject invalid runtimeBackend or non-integer counts
    assert.equal(
      validateClientAuditEvent({ eventType: 'STT_WARMUP', metadata: { runtimeBackend: 'cuda' } }).ok,
      false
    );
    assert.equal(
      validateClientAuditEvent({ eventType: 'FORM_AUTOFILLED', metadata: { extractedEntityCount: -1 } }).ok,
      false
    );

    // Reject PHI keys
    for (const phiKey of ['transcript', 'clinicalText', 'patientName', 'diagnoses', 'medications']) {
      const bad = validateClientAuditEvent({
        eventType: 'FORM_AUTOFILLED',
        metadata: { [phiKey]: 'Fever and Tab Dolo 650' },
      });
      assert.equal(bad.ok, false);
      assert.equal(bad.code, 'CLINICAL_TEXT_FORBIDDEN_IN_AUDIT');
    }

    // Reject unallowlisted arbitrary metadata key
    const unknownKey = validateClientAuditEvent({
      eventType: 'FORM_AUTOFILLED',
      metadata: { arbitraryPhiNote: 'some clinical text' },
    });
    assert.equal(unknownKey.ok, false);
    assert.equal(unknownKey.code, 'AUDIT_METADATA_KEY_NOT_ALLOWED');
  });

  it('idempotently migrates legacy devices table to add model_profile & runtime_backend without losing rows', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-db-mig-'));
    const dbPath = path.join(tmpDir, 'legacy.sqlite');

    try {
      // Create legacy DB missing model_profile, runtime_backend, auth_mode, token_epoch and with user_id NOT NULL
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`
        CREATE TABLE users (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          username TEXT UNIQUE NOT NULL,
          password_hash TEXT NOT NULL,
          doctor_id INTEGER,
          doctor_name TEXT NOT NULL,
          department TEXT,
          role TEXT NOT NULL DEFAULT 'DOCTOR',
          active INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
        CREATE TABLE devices (
          device_id TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL,
          username TEXT NOT NULL DEFAULT 'workstation',
          workstation_name TEXT NOT NULL,
          browser_family TEXT NOT NULL,
          browser_version TEXT NOT NULL,
          browser_fingerprint TEXT NOT NULL,
          extension_id TEXT,
          extension_version TEXT,
          public_key_jwk TEXT,
          status TEXT NOT NULL DEFAULT 'ACTIVE',
          first_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          last_seen_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
          revoked_at TEXT
        );
        CREATE TABLE refresh_tokens (
          token_hash TEXT PRIMARY KEY,
          user_id INTEGER NOT NULL,
          device_id TEXT NOT NULL,
          browser_fingerprint TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          revoked INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
        CREATE TABLE term_corrections (id INTEGER PRIMARY KEY AUTOINCREMENT, from_phrase TEXT UNIQUE NOT NULL, to_phrase TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
        CREATE TABLE revoked_tokens (jti TEXT PRIMARY KEY, expires_at INTEGER NOT NULL, revoked_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
        CREATE TABLE auth_rate_limits (bucket_key TEXT PRIMARY KEY, scope TEXT NOT NULL, subject TEXT NOT NULL, failure_timestamps_json TEXT NOT NULL DEFAULT '[]', failure_count INTEGER NOT NULL DEFAULT 0, locked_until_ms INTEGER NOT NULL DEFAULT 0, last_audit_ms INTEGER NOT NULL DEFAULT 0, last_activity_ms INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
        CREATE TABLE master_catalog (catalog_type TEXT NOT NULL, item_id TEXT NOT NULL, name TEXT NOT NULL, payload_json TEXT NOT NULL, version INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')), PRIMARY KEY (catalog_type, item_id));
        CREATE TABLE catalog_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE audit_chain_state (id INTEGER PRIMARY KEY CHECK (id = 1), anchor_after_id INTEGER NOT NULL DEFAULT 0, anchor_hash TEXT NOT NULL DEFAULT 'GENESIS', updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
        CREATE TABLE audit_logs (id INTEGER PRIMARY KEY AUTOINCREMENT, event_type TEXT NOT NULL, user_id INTEGER, username TEXT, doctor_name TEXT, device_id TEXT, workstation_name TEXT, browser_family TEXT, browser_version TEXT, extension_version TEXT, emr_host TEXT, patient_visit_ref TEXT, filled_count INTEGER DEFAULT 0, unmatched_count INTEGER DEFAULT 0, removed_count INTEGER DEFAULT 0, latency_ms INTEGER DEFAULT 0, metadata_json TEXT, ip_address TEXT, created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')));
      `);
      legacy.prepare("INSERT INTO users (id, username, password_hash, doctor_name, role) VALUES (1, 'legacy_doc', 'x:y', 'Dr. Legacy', 'DOCTOR')").run();
      legacy.prepare("INSERT INTO devices (device_id, user_id, username, workstation_name, browser_family, browser_version, browser_fingerprint) VALUES ('legacy-dev-1', 1, 'legacy_doc', 'WS-LEGACY', 'Chrome', '130.0', 'fp-leg-1')").run();
      legacy.close();

      // Open twice via openDatabase() to prove idempotency
      const db1 = openDatabase(dbPath, { seedCatalogs: false });
      db1.close();
      const db2 = openDatabase(dbPath, { seedCatalogs: false });
      try {
        const cols = new Set(db2.prepare('PRAGMA table_info(devices)').all().map((c) => c.name));
        assert.equal(cols.has('model_profile'), true);
        assert.equal(cols.has('runtime_backend'), true);
        const row = db2.prepare('SELECT device_id, workstation_name, model_profile, runtime_backend FROM devices WHERE device_id = ?').get('legacy-dev-1');
        assert.equal(row.device_id, 'legacy-dev-1');
        assert.equal(row.workstation_name, 'WS-LEGACY');
        assert.equal(row.model_profile, '');
        assert.equal(row.runtime_backend, '');
      } finally {
        db2.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('POST /api/v1/auth/device & GET /api/v1/devices persist modelProfile/runtimeBackend, GET /api/v1/terminology/packs paginates, and 2 MB import vs 64 KB refine cap work', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'oosai-upgrade-srv-'));
    const app = createBackendServer({
      port: 0,
      dataDir: tmpDir,
      dbPath: path.join(tmpDir, 'upgrade.sqlite'),
      seedDemoUsers: true,
      terminologyDefaultMode: 'SERVER_TEXT',
      terminologyMaxMode: 'SERVER_TEXT',
    });
    await app.start();
    const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

    try {
      // 1. Enroll device via POST /api/v1/auth/device with modelProfile & runtimeBackend
      const kp = createEcdsaKeyPair();
      const deviceId = 'ws-upgrade-01';
      const fp = 'fp-upgrade-01';
      const nonce = 'nonce-up-1';
      const enrollRes = await fetch(`${baseUrl}/api/v1/auth/device`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          deviceId,
          workstationName: 'RAD-DESK-09',
          browserFamily: 'Chrome',
          browserVersion: '136.0',
          browserFingerprint: fp,
          modelProfile: 'standard-cpu',
          runtimeBackend: 'wasm',
          publicKeyJwk: kp.publicKeyJwk,
          enrollmentKey: 'ONEHEALTH-INTRANET-2026',
          attestationNonce: nonce,
          attestationSignature: kp.sign(`${deviceId}:${nonce}`),
        }),
      });
      assert.equal(enrollRes.status, 200);
      const enrollData = await enrollRes.json();
      assert.equal(enrollData.device.modelProfile, 'standard-cpu');
      assert.equal(enrollData.device.runtimeBackend, 'wasm');

      // Verify /api/v1/auth/me exposes device modelProfile & runtimeBackend
      const meRes = await fetch(`${baseUrl}/api/v1/auth/me`, {
        headers: {
          Authorization: `Bearer ${enrollData.accessToken}`,
          'X-OOSAI-Device-Id': deviceId,
          'X-OOSAI-Browser-Fingerprint': fp,
        },
      });
      assert.equal(meRes.status, 200);
      const meData = await meRes.json();
      assert.equal(meData.device.modelProfile, 'standard-cpu');
      assert.equal(meData.device.runtimeBackend, 'wasm');

      // 2. Login as ADMIN and verify GET /api/v1/devices returns model_profile & runtime_backend
      const adminRes = await fetch(`${baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: 'admin',
          password: 'Admin@123',
          deviceId: 'adm-up-1',
          workstationName: 'ADMIN-01',
          browserFamily: 'Chrome',
          browserVersion: '136.0',
          browserFingerprint: 'fp-adm-up-1',
          enrollmentKey: 'ONEHEALTH-INTRANET-2026',
        }),
      });
      assert.equal(adminRes.status, 200);
      const adminData = await adminRes.json();
      const adminHeaders = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${adminData.accessToken}`,
        'X-OOSAI-Device-Id': 'adm-up-1',
        'X-OOSAI-Browser-Fingerprint': 'fp-adm-up-1',
      };

      const devicesRes = await fetch(`${baseUrl}/api/v1/devices`, { headers: adminHeaders });
      assert.equal(devicesRes.status, 200);
      const devicesData = await devicesRes.json();
      const enrolled = devicesData.devices.find((d) => d.device_id === deviceId);
      assert.ok(enrolled);
      assert.equal(enrolled.model_profile, 'standard-cpu');
      assert.equal(enrolled.runtime_backend, 'wasm');
      assert.equal(enrolled.modelProfile, 'standard-cpu');
      assert.equal(enrolled.runtimeBackend, 'wasm');

      // 3. GET /api/v1/terminology/packs pagination
      const page1 = await fetch(`${baseUrl}/api/v1/terminology/packs?packKey=radiology&limit=5&offset=0`, {
        headers: adminHeaders,
      }).then((r) => r.json());
      const page2 = await fetch(`${baseUrl}/api/v1/terminology/packs?packKey=radiology&limit=5&offset=5`, {
        headers: adminHeaders,
      }).then((r) => r.json());

      assert.equal(page1.limit, 5);
      assert.equal(page1.offset, 0);
      assert.equal(page1.rules.length, 5);
      assert.equal(page2.offset, 5);
      assert.equal(page2.rules.length, 5);
      assert.ok(page1.totalRules > 10);
      assert.notEqual(page1.rules[0].id, page2.rules[0].id);

      const noRules = await fetch(`${baseUrl}/api/v1/terminology/packs?includeRules=0`, {
        headers: adminHeaders,
      }).then((r) => r.json());
      assert.equal(noRules.rules.length, 0);
      assert.ok(noRules.packs.length >= 7);

      // 4. 2 MB pack import cap (allows > 64 KB) vs 64 KB refine cap (rejects > 64 KB with 413)
      const rulesBatch = Array.from({ length: 1200 }, (_, i) => ({
        from: `spoken test term ${i}`,
        to: `Canonical Term ${i}`,
        ruleType: 'exact',
      }));
      const importBodyStr = JSON.stringify({ rules: rulesBatch });
      assert.ok(Buffer.byteLength(importBodyStr, 'utf8') > 70 * 1024, 'Pack import payload must exceed 64 KB');

      const importRes = await fetch(`${baseUrl}/api/v1/terminology/packs/custom-hospital/import`, {
        method: 'POST',
        headers: adminHeaders,
        body: importBodyStr,
      });
      assert.equal(importRes.status, 200);
      const importData = await importRes.json();
      assert.equal(importData.ok, true);
      assert.equal(importData.imported, 1200);

      // 64 KB cap on /api/v1/terminology/refine -> 413
      const oversizedRefine = JSON.stringify({ text: 'A'.repeat(70 * 1024) });
      const refine413 = await fetch(`${baseUrl}/api/v1/terminology/refine`, {
        method: 'POST',
        headers: adminHeaders,
        body: oversizedRefine,
      });
      assert.equal(refine413.status, 413);
    } finally {
      await app.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
