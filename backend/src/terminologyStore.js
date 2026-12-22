/**
 * Server-Side Medical Terminology Governance, Pack Compiler, Maturation Queue,
 * Immutable Releases, ETag/Gzip/Br Bundle Cache, and `/api/v1/terms` Compatibility Facade.
 * Zero external dependencies — pure Node 24 (`node:sqlite`, `node:crypto`, `node:zlib`).
 */

import crypto from 'node:crypto';
import zlib from 'node:zlib';
import {
  clampTerminologyMode,
  isModeWithinCeiling,
  normalizeTerminologyMode,
} from './config.js';
import { writeAuditEvent, normalizeUtcTimestamp } from './audit.js';
import { phoneticKey } from '../../shared/catalogMatcher.js';
import { validateCandidatePair } from '../../shared/phiScrubber.js';
import {
  buildLasaIndex,
  isLasaProtected,
  violatesNegationGuard,
} from '../../shared/terminologyEngine.js';
import { normalizeTermCorrectionList } from '../../shared/termCorrections.js';

const bundleCacheByDb = new WeakMap();
const VALID_PACK_KEY_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;
const VALID_RULE_TYPES = new Set(['exact', 'canonical', 'lasa_block']);
const VALID_MATCH_TYPES = new Set(['domain', 'url_path', 'workstation_prefix']);
const MAX_IMPORT_PAYLOAD_BYTES = 2 * 1024 * 1024;
const MAX_IMPORT_RULES = 50_000;
const BULK_IMPORT_PHI_RE =
  /(?:@|https?:\/\/|www\.|\b\d{1,2}[/-]\d{1,2}[/-]\d{2,4}\b|\b\d{4}[/-]\d{1,2}[/-]\d{1,2}\b|\b(?:uhid|mrn|aadhaar|aadhar|ssn|passport|date\s+of\s+birth|dob)\b|\b(?:s\/o|d\/o|w\/o|c\/o|son\s+of|daughter\s+of|wife\s+of)\b|\b\d{10,12}\b|\b(?:mr|mrs|miss|shri|smt|kumari)\.?\s+[A-Za-z])/i;

export function invalidateTerminologyBundleCache(db) {
  bundleCacheByDb.delete(db);
}

function withImmediateTx(db, fn) {
  const ownTx = !db.isTransaction;
  db.exec(ownTx ? 'BEGIN IMMEDIATE' : 'SAVEPOINT term_tx');
  try {
    const res = fn();
    db.exec(ownTx ? 'COMMIT' : 'RELEASE SAVEPOINT term_tx');
    return res;
  } catch (err) {
    try {
      if (ownTx) db.exec('ROLLBACK');
      else {
        db.exec('ROLLBACK TO SAVEPOINT term_tx');
        db.exec('RELEASE SAVEPOINT term_tx');
      }
    } catch {}
    throw err;
  }
}

function safeJsonParse(raw, fallback) {
  try {
    const v = JSON.parse(raw);
    return v === undefined || v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

function hashWorkstationForCandidate(config, deviceId) {
  const secret = String(config?.jwtSecret || 'oosai-salt');
  const dev = String(deviceId || 'unknown');
  return crypto.createHash('sha256').update(`${secret}:term-ws:${dev}`).digest('hex').slice(0, 24);
}

function loadActiveLasaIndex(db) {
  const rows = db
    .prepare("SELECT from_phrase, to_phrase FROM terminology_rules WHERE rule_type = 'lasa_block' AND status = 'active'")
    .all();
  return buildLasaIndex(rows.map((r) => [r.from_phrase, r.to_phrase]));
}

export function getRoutingRules(db) {
  return db
    .prepare('SELECT id, priority, match_type, pattern, pack_keys_json, enabled, updated_at FROM specialty_routing_rules ORDER BY priority ASC, id ASC')
    .all()
    .map((r) => ({
      id: r.id,
      priority: Number(r.priority || 100),
      matchType: r.match_type,
      pattern: r.pattern,
      packKeys: safeJsonParse(r.pack_keys_json, []),
      enabled: Boolean(r.enabled),
      updatedAt: normalizeUtcTimestamp(r.updated_at),
    }));
}

/**
 * Returns effective terminology configuration clamped by immutable environment ceilings.
 * Secret API tokens are intentionally omitted from all config/API outputs.
 */
export function getTerminologyConfig(db, config) {
  const row = db.prepare('SELECT * FROM terminology_config WHERE id = 1').get() || {
    mode: 'LOCAL_PACKS',
    passive_learning_enabled: 0,
    server_text_use_llm: 0,
    auto_apply_threshold: 0.92,
    suggest_threshold: 0.78,
    active_release_version: 1,
    updated_at: null,
    updated_by: null,
  };

  const termEnv = config?.terminology || {
    maxMode: 'LOCAL_PACKS',
    defaultMode: 'LOCAL_PACKS',
    allowPassiveLearning: false,
    llmUrl: '',
    llmModel: '',
    llmTimeoutMs: 2500,
    llmAllowPrivateVpc: false,
  };

  const maxMode = termEnv.maxMode || 'LOCAL_PACKS';
  const storedMode = normalizeTerminologyMode(row.mode, 'LOCAL_PACKS') || 'LOCAL_PACKS';
  const effectiveMode = clampTerminologyMode(storedMode, maxMode);
  const allowPassiveLearning = Boolean(termEnv.allowPassiveLearning);
  const effectivePassiveLearningEnabled = Boolean(allowPassiveLearning && Number(row.passive_learning_enabled) === 1);
  const llmConfigured = Boolean(termEnv.llmUrl);
  const effectiveUseLlm = Boolean(
    effectiveMode === 'SERVER_TEXT' && llmConfigured && Number(row.server_text_use_llm) === 1
  );

  const activeRel = db
    .prepare('SELECT version, etag, checksum_sha256, rule_count, published_by, published_at, notes FROM terminology_releases WHERE version = ?')
    .get(Number(row.active_release_version || 1));

  const pendingCandidates = db.prepare("SELECT COUNT(*) AS c FROM terminology_candidates WHERE status = 'pending'").get().c;
  const activeRuleCount = db.prepare("SELECT COUNT(*) AS c FROM terminology_rules WHERE status = 'active'").get().c;

  return {
    mode: effectiveMode,
    storedMode,
    maxMode,
    modeClampedByEnv: storedMode !== effectiveMode,
    passiveLearningEnabled: effectivePassiveLearningEnabled,
    storedPassiveLearningEnabled: Boolean(row.passive_learning_enabled),
    allowPassiveLearning,
    serverTextUseLlm: effectiveUseLlm,
    storedServerTextUseLlm: Boolean(row.server_text_use_llm),
    llmConfigured,
    llmModel: termEnv.llmModel || '',
    llmTimeoutMs: Number(termEnv.llmTimeoutMs || 2500),
    llmAllowPrivateVpc: Boolean(termEnv.llmAllowPrivateVpc),
    autoApplyThreshold: Number(row.auto_apply_threshold ?? 0.92),
    suggestThreshold: Number(row.suggest_threshold ?? 0.78),
    activeReleaseVersion: Number(row.active_release_version || 1),
    activeRelease: activeRel
      ? {
          version: activeRel.version,
          etag: activeRel.etag,
          checksumSha256: activeRel.checksum_sha256,
          ruleCount: activeRel.rule_count,
          publishedBy: activeRel.published_by,
          publishedAt: normalizeUtcTimestamp(activeRel.published_at),
          notes: activeRel.notes || '',
        }
      : null,
    pendingCandidates: Number(pendingCandidates || 0),
    activeRuleCount: Number(activeRuleCount || 0),
    routingRules: getRoutingRules(db),
    updatedAt: normalizeUtcTimestamp(row.updated_at),
    updatedBy: row.updated_by || null,
  };
}

/**
 * Updates terminology configuration & optional routing rules while strictly enforcing env ceilings.
 */
export function updateTerminologyConfig(db, config, patch = {}, actorOpts = {}) {
  const current = getTerminologyConfig(db, config);
  const termEnv = config?.terminology || { maxMode: 'LOCAL_PACKS', allowPassiveLearning: false, llmUrl: '' };

  let nextMode = current.mode;
  if (patch.mode !== undefined) {
    const parsed = normalizeTerminologyMode(patch.mode);
    if (!parsed) {
      return {
        ok: false,
        status: 400,
        code: 'INVALID_TERM_MODE',
        error: `Invalid mode "${patch.mode}". Expected OFF, LOCAL_PACKS, or SERVER_TEXT.`,
      };
    }
    if (!isModeWithinCeiling(parsed, termEnv.maxMode)) {
      return {
        ok: false,
        status: 403,
        code: 'TERM_MODE_CEILING_EXCEEDED',
        error: `Mode "${parsed}" exceeds server environment hard ceiling OOSAI_TERM_MAX_MODE="${termEnv.maxMode}".`,
      };
    }
    nextMode = parsed;
  }

  let nextPassive = current.passiveLearningEnabled ? 1 : 0;
  if (patch.passiveLearningEnabled !== undefined) {
    const wantPassive = Boolean(patch.passiveLearningEnabled);
    if (wantPassive && !termEnv.allowPassiveLearning) {
      return {
        ok: false,
        status: 403,
        code: 'PASSIVE_LEARNING_CEILING_DISABLED',
        error: 'Passive edit-diff learning is blocked by server ceiling OOSAI_TERM_ALLOW_PASSIVE_LEARNING=0.',
      };
    }
    nextPassive = wantPassive ? 1 : 0;
  }

  let nextUseLlm = current.serverTextUseLlm ? 1 : 0;
  if (patch.serverTextUseLlm !== undefined) {
    const wantLlm = Boolean(patch.serverTextUseLlm);
    if (wantLlm && (!termEnv.llmUrl || !isModeWithinCeiling('SERVER_TEXT', termEnv.maxMode))) {
      return {
        ok: false,
        status: 403,
        code: 'LLM_NOT_CONFIGURED',
        error: 'Optional LLM adapter requires OOSAI_TERM_MAX_MODE=SERVER_TEXT and a valid OOSAI_TERM_LLM_URL.',
      };
    }
    nextUseLlm = wantLlm ? 1 : 0;
  }
  if (nextMode !== 'SERVER_TEXT') {
    nextUseLlm = 0;
  }

  let nextAuto = current.autoApplyThreshold;
  let nextSuggest = current.suggestThreshold;
  if (patch.autoApplyThreshold !== undefined) {
    const v = Number(patch.autoApplyThreshold);
    if (!Number.isFinite(v) || v < 0.5 || v > 1.0) {
      return { ok: false, status: 400, code: 'INVALID_THRESHOLD', error: 'autoApplyThreshold must be between 0.50 and 1.00' };
    }
    nextAuto = +v.toFixed(3);
  }
  if (patch.suggestThreshold !== undefined) {
    const v = Number(patch.suggestThreshold);
    if (!Number.isFinite(v) || v < 0.4 || v > 1.0) {
      return { ok: false, status: 400, code: 'INVALID_THRESHOLD', error: 'suggestThreshold must be between 0.40 and 1.00' };
    }
    nextSuggest = +v.toFixed(3);
  }
  if (nextSuggest > nextAuto) {
    return {
      ok: false,
      status: 400,
      code: 'INVALID_THRESHOLD_ORDER',
      error: 'suggestThreshold must be less than or equal to autoApplyThreshold',
    };
  }

  let normalizedRouting = null;
  if (Array.isArray(patch.routingRules)) {
    normalizedRouting = [];
    for (const r of patch.routingRules) {
      const matchType = String(r?.matchType ?? r?.match_type ?? '').trim().toLowerCase();
      const pattern = String(r?.pattern ?? '').trim().slice(0, 128);
      const priority = Number(r?.priority ?? 100);
      const rawPacks = Array.isArray(r?.packKeys) ? r.packKeys : Array.isArray(r?.pack_keys) ? r.pack_keys : [];
      const packKeys = rawPacks
        .map((k) => String(k || '').trim())
        .filter((k) => VALID_PACK_KEY_RE.test(k));
      if (!VALID_MATCH_TYPES.has(matchType) || !pattern || packKeys.length === 0) {
        return {
          ok: false,
          status: 400,
          code: 'INVALID_ROUTING_RULE',
          error: `Invalid routing rule: matchType=${matchType}, pattern=${pattern}`,
        };
      }
      normalizedRouting.push({
        priority: Number.isFinite(priority) ? Math.max(1, Math.min(9999, Math.round(priority))) : 100,
        matchType,
        pattern,
        packKeys: Array.from(new Set(packKeys)),
        enabled: r?.enabled === false || r?.enabled === 0 ? 0 : 1,
      });
    }
  }

  const nowIso = new Date().toISOString();
  const actor = actorOpts.actor || 'admin';

  withImmediateTx(db, () => {
    db.prepare(
      `UPDATE terminology_config
       SET mode = ?, passive_learning_enabled = ?, server_text_use_llm = ?,
           auto_apply_threshold = ?, suggest_threshold = ?, updated_at = ?, updated_by = ?
       WHERE id = 1`
    ).run(nextMode, nextPassive, nextUseLlm, nextAuto, nextSuggest, nowIso, actor);

    if (normalizedRouting !== null) {
      db.prepare('DELETE FROM specialty_routing_rules').run();
      const ins = db.prepare(
        'INSERT INTO specialty_routing_rules (priority, match_type, pattern, pack_keys_json, enabled, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
      );
      for (const rr of normalizedRouting) {
        ins.run(rr.priority, rr.matchType, rr.pattern, JSON.stringify(rr.packKeys), rr.enabled, nowIso);
      }
    }

    writeAuditEvent(db, {
      eventType: 'TERMINOLOGY_CONFIG_UPDATED',
      userId: actorOpts.actorUserId ?? null,
      username: actor,
      doctorName: actorOpts.actorName || actor,
      deviceId: actorOpts.deviceId ?? null,
      workstationName: actorOpts.workstationName ?? null,
      browserFamily: actorOpts.browserFamily ?? null,
      ipAddress: actorOpts.ipAddress ?? null,
      metadata: {
        mode: nextMode,
        passiveLearningEnabled: Boolean(nextPassive),
        serverTextUseLlm: Boolean(nextUseLlm),
        autoApplyThreshold: nextAuto,
        suggestThreshold: nextSuggest,
        routingRulesCount: normalizedRouting !== null ? normalizedRouting.length : current.routingRules.length,
      },
    });
  });

  invalidateTerminologyBundleCache(db);
  return { ok: true, status: 200, config: getTerminologyConfig(db, config) };
}

export function listSpecialtyPacks(
  db,
  { packKey = '', search = '', ruleType = '', includeRules = true, limit = 600, offset = 0 } = {}
) {
  const parsedLimit = limit === undefined || limit === null || limit === '' ? 600 : Number(limit);
  const safeLimit =
    Number.isFinite(parsedLimit) && parsedLimit >= 1 ? Math.min(5000, Math.floor(parsedLimit)) : 600;
  const parsedOffset = offset === undefined || offset === null || offset === '' ? 0 : Number(offset);
  const safeOffset = Number.isFinite(parsedOffset) && parsedOffset >= 0 ? Math.floor(parsedOffset) : 0;

  const packs = db
    .prepare('SELECT pack_key, display_name, enabled, source, prompt_terms_json, updated_at FROM specialty_packs ORDER BY pack_key ASC')
    .all()
    .map((p) => {
      const counts = db
        .prepare(
          `SELECT rule_type, COUNT(*) AS c FROM terminology_rules
           WHERE pack_key = ? AND status = 'active'
           GROUP BY rule_type`
        )
        .all(p.pack_key);
      const byType = { exact: 0, canonical: 0, lasa_block: 0 };
      for (const row of counts) {
        if (row.rule_type in byType) byType[row.rule_type] = Number(row.c);
      }
      return {
        packKey: p.pack_key,
        displayName: p.display_name,
        enabled: Boolean(p.enabled),
        source: p.source,
        promptTerms: safeJsonParse(p.prompt_terms_json, []),
        counts: byType,
        totalActiveRules: byType.exact + byType.canonical + byType.lasa_block,
        updatedAt: normalizeUtcTimestamp(p.updated_at),
      };
    });

  const where = [];
  const params = [];
  if (packKey) {
    where.push('pack_key = ?');
    params.push(packKey);
  }
  if (ruleType && VALID_RULE_TYPES.has(ruleType)) {
    where.push('rule_type = ?');
    params.push(ruleType);
  }
  if (search) {
    const escaped = `%${String(search).toLowerCase().replace(/[\\%_]/g, '\\$&')}%`;
    where.push("(LOWER(from_phrase) LIKE ? ESCAPE '\\' OR LOWER(to_phrase) LIKE ? ESCAPE '\\')");
    params.push(escaped, escaped);
  }
  const whereSql = where.length ? 'WHERE ' + where.join(' AND ') : '';
  const totalRules = Number(
    db.prepare(`SELECT COUNT(*) AS c FROM terminology_rules ${whereSql}`).get(...params)?.c || 0
  );

  let rules = [];
  if (includeRules) {
    const sql = `
      SELECT id, pack_key, rule_type, from_phrase, to_phrase, phonetic_key, context_hints_json, status, source, updated_at
      FROM terminology_rules
      ${whereSql}
      ORDER BY status ASC, rule_type ASC, from_phrase ASC
      LIMIT ? OFFSET ?
    `;
    rules = db
      .prepare(sql)
      .all(...params, safeLimit, safeOffset)
      .map((r) => ({
        id: r.id,
        packKey: r.pack_key,
        ruleType: r.rule_type,
        from: r.from_phrase,
        to: r.to_phrase,
        phoneticKey: r.phonetic_key,
        contextHints: safeJsonParse(r.context_hints_json, []),
        status: r.status,
        source: r.source,
        updatedAt: normalizeUtcTimestamp(r.updated_at),
      }));
  }

  const lasaPairs = db
    .prepare("SELECT id, pack_key, from_phrase, to_phrase, status, source FROM terminology_rules WHERE rule_type = 'lasa_block' ORDER BY from_phrase ASC")
    .all()
    .map((r) => ({
      id: r.id,
      packKey: r.pack_key,
      from: r.from_phrase,
      to: r.to_phrase,
      status: r.status,
      source: r.source,
    }));

  return { packs, rules, lasaPairs, totalRules, limit: safeLimit, offset: safeOffset };
}

export function updateSpecialtyPacks(db, payload = {}, actorOpts = {}) {
  const nowIso = new Date().toISOString();
  const actor = actorOpts.actor || 'admin';
  let changes = 0;

  // Support toggling packs, updating promptTerms, upserting/deleting/toggling rules, or adding LASA pairs
  const packsList = Array.isArray(payload.packs)
    ? payload.packs
    : payload.packKey
      ? [{ packKey: payload.packKey, enabled: payload.enabled, displayName: payload.displayName, promptTerms: payload.promptTerms }]
      : [];

  const upsertRules = Array.isArray(payload.upsertRules)
    ? payload.upsertRules
    : payload.rule
      ? [payload.rule]
      : [];

  const deleteRuleIds = Array.isArray(payload.deleteRuleIds)
    ? payload.deleteRuleIds.map(Number).filter((n) => Number.isInteger(n) && n > 0)
    : Number.isInteger(Number(payload.deleteRuleId)) && Number(payload.deleteRuleId) > 0
      ? [Number(payload.deleteRuleId)]
      : [];

  const toggleRule = payload.toggleRule && typeof payload.toggleRule === 'object' ? payload.toggleRule : null;

  // Validate rules BEFORE writing (include any in-batch lasa_block pairs so they guard exact rules in the same request!)
  const extraBatchLasa = upsertRules
    .filter((r) => String(r?.ruleType || '').trim() === 'lasa_block' && r?.status !== 'disabled')
    .map((r) => [String(r.from ?? r.from_phrase ?? '').trim(), String(r.to ?? r.to_phrase ?? '').trim()]);
  const lasaIdx = loadActiveLasaIndex(db);
  for (const [la, lb] of extraBatchLasa) {
    const a = la.toLowerCase();
    const b = lb.toLowerCase();
    if (!a || !b || a === b) continue;
    if (!lasaIdx.has(a)) lasaIdx.set(a, new Set());
    if (!lasaIdx.has(b)) lasaIdx.set(b, new Set());
    lasaIdx.get(a).add(b);
    lasaIdx.get(b).add(a);
  }
  for (const r of upsertRules) {
    const pk = String(r.packKey || payload.packKey || 'custom-hospital').trim();
    const rt = String(r.ruleType || 'exact').trim();
    const from = String(r.from ?? r.from_phrase ?? '').trim().slice(0, 120);
    const to = String(r.to ?? r.to_phrase ?? from).trim().slice(0, 120);
    if (!VALID_PACK_KEY_RE.test(pk)) {
      return { ok: false, status: 400, code: 'INVALID_PACK_KEY', error: `Invalid packKey "${pk}"` };
    }
    if (!VALID_RULE_TYPES.has(rt)) {
      return { ok: false, status: 400, code: 'INVALID_RULE_TYPE', error: `Invalid ruleType "${rt}"` };
    }
    if (!from || !to) {
      return { ok: false, status: 400, code: 'INVALID_RULE_PHRASE', error: 'Rule from and to phrases are required' };
    }
    if (rt === 'exact' && violatesNegationGuard(from, to)) {
      return { ok: false, status: 400, code: 'NEGATION_GUARD_VIOLATION', error: 'Exact rules cannot add or drop clinical negation tokens' };
    }
    if (rt === 'exact' && isLasaProtected(from, to, lasaIdx)) {
      return {
        ok: false,
        status: 400,
        code: 'LASA_RULE_BLOCKED',
        error: `Refusing silent exact rule "${from}" -> "${to}": protected LASA / clinical-contrast pair`,
      };
    }
  }

  withImmediateTx(db, () => {
    for (const p of packsList) {
      const pk = String(p.packKey || '').trim();
      if (!VALID_PACK_KEY_RE.test(pk)) continue;
      const existing = db.prepare('SELECT pack_key, display_name, enabled, prompt_terms_json FROM specialty_packs WHERE pack_key = ?').get(pk);
      if (existing) {
        const nextName = p.displayName !== undefined ? String(p.displayName).trim().slice(0, 80) || existing.display_name : existing.display_name;
        const nextEnabled = p.enabled !== undefined ? (p.enabled ? 1 : 0) : existing.enabled;
        const nextPrompts = Array.isArray(p.promptTerms)
          ? JSON.stringify(p.promptTerms.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 80))
          : existing.prompt_terms_json;
        db.prepare('UPDATE specialty_packs SET display_name = ?, enabled = ?, prompt_terms_json = ?, updated_at = ? WHERE pack_key = ?')
          .run(nextName, nextEnabled, nextPrompts, nowIso, pk);
        changes++;
      } else {
        const nextName = String(p.displayName || pk).trim().slice(0, 80);
        const nextPrompts = JSON.stringify(
          Array.isArray(p.promptTerms) ? p.promptTerms.map((x) => String(x || '').trim()).filter(Boolean).slice(0, 80) : []
        );
        db.prepare('INSERT INTO specialty_packs (pack_key, display_name, enabled, source, prompt_terms_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
          .run(pk, nextName, p.enabled === false ? 0 : 1, 'admin', nextPrompts, nowIso);
        changes++;
      }
    }

    const upsertStmt = db.prepare(`
      INSERT INTO terminology_rules
        (pack_key, rule_type, from_phrase, to_phrase, phonetic_key, context_hints_json, status, source, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(pack_key, rule_type, LOWER(from_phrase), LOWER(to_phrase)) DO UPDATE SET
        from_phrase = excluded.from_phrase,
        to_phrase = excluded.to_phrase,
        phonetic_key = excluded.phonetic_key,
        context_hints_json = excluded.context_hints_json,
        status = excluded.status,
        source = excluded.source,
        updated_at = excluded.updated_at
    `);

    for (const r of upsertRules) {
      const pk = String(r.packKey || payload.packKey || 'custom-hospital').trim();
      const rt = String(r.ruleType || 'exact').trim();
      const from = String(r.from ?? r.from_phrase ?? '').trim().slice(0, 120);
      const to = String(r.to ?? r.to_phrase ?? from).trim().slice(0, 120);
      const hints = Array.isArray(r.contextHints)
        ? r.contextHints.map((h) => String(h || '').trim().toLowerCase()).filter(Boolean).slice(0, 24)
        : [];
      const status = r.status === 'disabled' ? 'disabled' : 'active';
      upsertStmt.run(pk, rt, from, to, phoneticKey(to), JSON.stringify(hints), status, 'admin', nowIso);
      changes++;
    }

    if (toggleRule && Number.isInteger(Number(toggleRule.id))) {
      const st = toggleRule.status === 'disabled' ? 'disabled' : 'active';
      const info = db.prepare('UPDATE terminology_rules SET status = ?, updated_at = ? WHERE id = ?').run(
        st,
        nowIso,
        Number(toggleRule.id)
      );
      changes += Number(info.changes || 0);
    }

    for (const id of deleteRuleIds) {
      const info = db.prepare('DELETE FROM terminology_rules WHERE id = ?').run(id);
      changes += Number(info.changes || 0);
    }

    writeAuditEvent(db, {
      eventType: 'TERMINOLOGY_PACK_UPDATED',
      userId: actorOpts.actorUserId ?? null,
      username: actor,
      doctorName: actorOpts.actorName || actor,
      deviceId: actorOpts.deviceId ?? null,
      workstationName: actorOpts.workstationName ?? null,
      browserFamily: actorOpts.browserFamily ?? null,
      ipAddress: actorOpts.ipAddress ?? null,
      metadata: { changesCount: changes },
    });
  });

  invalidateTerminologyBundleCache(db);
  return { ok: true, status: 200, changes, ...listSpecialtyPacks(db) };
}

function extractPackJsonRules(obj) {
  if (!obj || typeof obj !== 'object') return null;
  if (Array.isArray(obj)) return obj;
  if (Array.isArray(obj.rules)) return obj.rules;
  if (Array.isArray(obj.terms)) return obj.terms;
  if (Array.isArray(obj.exactRules) || Array.isArray(obj.canonicalTerms)) {
    const combined = [];
    for (const ex of obj.exactRules || []) {
      if (ex && typeof ex === 'object') {
        combined.push({ ...ex, ruleType: 'exact' });
      }
    }
    for (const cn of obj.canonicalTerms || []) {
      if (typeof cn === 'string') {
        combined.push({ from: cn, to: cn, ruleType: 'canonical', contextHints: [] });
      } else if (cn && typeof cn === 'object') {
        combined.push({
          from: cn.term ?? cn.from ?? cn.to,
          to: cn.term ?? cn.to ?? cn.from,
          ruleType: 'canonical',
          contextHints: cn.contextHints ?? cn.context_hints ?? cn.hints ?? [],
        });
      }
    }
    return combined;
  }
  return null;
}

function parseCsvOrJsonRules(payload) {
  const direct = extractPackJsonRules(payload);
  if (direct) return direct;

  const rawText = typeof payload === 'string' ? payload : typeof payload?.csv === 'string' ? payload.csv : typeof payload?.text === 'string' ? payload.text : '';
  if (!rawText.trim()) return [];

  // Strip optional UTF-8 BOM and try JSON string first
  const trimmed = rawText.replace(/^\uFEFF/, '').trim();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      const fromJson = extractPackJsonRules(parsed);
      if (fromJson) return fromJson;
    } catch {
      // Fall through to CSV/arrow parser
    }
  }

  const HEADER_ROW_RE =
    /^"?(?:from|from_phrase|spoken|source|source_term|term_a)"?\s*,\s*"?(?:to|to_phrase|corrected|replacement|target|target_term|term_b)"?(?:\s*,|$)/i;
  const out = [];
  const lines = trimmed.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/^\uFEFF/, '').trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) continue;
    // Skip header row if present
    if (i === 0 && HEADER_ROW_RE.test(line)) continue;

    // Support `from => to` or `from -> to` ONLY for non-quoted, non-CSV lines
    if (!line.startsWith('"') && !line.includes(',')) {
      const arrow = /^(.+?)\s*(?:=>|->|→)\s*(.+)$/.exec(line);
      if (arrow) {
        out.push({ from: arrow[1].trim(), to: arrow[2].trim(), ruleType: 'exact', contextHints: [] });
        continue;
      }
    }

    // Simple RFC-4180 CSV line split supporting quoted fields
    const cols = [];
    let cur = '';
    let inQuotes = false;
    for (let c = 0; c < line.length; c++) {
      const ch = line[c];
      if (ch === '"') {
        if (inQuotes && line[c + 1] === '"') {
          cur += '"';
          c++;
        } else {
          inQuotes = !inQuotes;
        }
      } else if (ch === ',' && !inQuotes) {
        cols.push(cur.trim());
        cur = '';
      } else {
        cur += ch;
      }
    }
    cols.push(cur.trim());

    if (cols.length >= 2 && cols[0] && cols[1]) {
      const rt = cols[2] && VALID_RULE_TYPES.has(cols[2].toLowerCase()) ? cols[2].toLowerCase() : 'exact';
      const hints = cols[3]
        ? cols[3].split(/[;|]/).map((h) => h.trim()).filter(Boolean)
        : [];
      out.push({ from: cols[0], to: cols[1], ruleType: rt, contextHints: hints });
    } else if (cols.length === 1 && cols[0].length >= 4) {
      out.push({ from: cols[0], to: cols[0], ruleType: 'canonical', contextHints: [] });
    }
  }
  return out;
}

export function importPackRules(db, packKeyRaw, payload, actorOpts = {}) {
  const packKey = String(packKeyRaw || '').trim();
  if (!VALID_PACK_KEY_RE.test(packKey)) {
    return { ok: false, status: 400, code: 'INVALID_PACK_KEY', error: `Invalid specialty pack key "${packKey}"` };
  }

  const rawPayloadText =
    typeof payload === 'string'
      ? payload
      : typeof payload?.csv === 'string'
        ? payload.csv
        : typeof payload?.text === 'string'
          ? payload.text
          : null;
  if (rawPayloadText !== null && Buffer.byteLength(rawPayloadText, 'utf8') > MAX_IMPORT_PAYLOAD_BYTES) {
    return { ok: false, status: 413, code: 'IMPORT_TOO_LARGE', error: 'Import payload exceeds 2 MB limit' };
  }

  const parsed = parseCsvOrJsonRules(payload);
  if (parsed.length === 0) {
    return { ok: false, status: 400, code: 'EMPTY_IMPORT', error: 'No valid rules found in CSV/JSON payload' };
  }
  if (parsed.length > MAX_IMPORT_RULES) {
    return { ok: false, status: 400, code: 'IMPORT_TOO_LARGE', error: `Maximum ${MAX_IMPORT_RULES.toLocaleString()} rules per import batch` };
  }

  const nowIso = new Date().toISOString();
  const actor = actorOpts.actor || 'admin';
  const lasaIdx = loadActiveLasaIndex(db);
  // Pre-seed any lasa_block pairs included in this same import batch so exact rules in the batch cannot bypass them!
  for (const item of parsed) {
    const rt = String(item?.ruleType || item?.rule_type || 'exact').toLowerCase();
    if (rt !== 'lasa_block') continue;
    const a = String(item?.from ?? item?.from_phrase ?? '').trim().toLowerCase();
    const b = String(item?.to ?? item?.to_phrase ?? '').trim().toLowerCase();
    if (!a || !b || a === b) continue;
    if (!lasaIdx.has(a)) lasaIdx.set(a, new Set());
    if (!lasaIdx.has(b)) lasaIdx.set(b, new Set());
    lasaIdx.get(a).add(b);
    lasaIdx.get(b).add(a);
  }
  let imported = 0;
  let skippedLasa = 0;
  let skippedInvalid = 0;

  withImmediateTx(db, () => {
    // Ensure pack exists
    db.prepare(
      'INSERT OR IGNORE INTO specialty_packs (pack_key, display_name, enabled, source, prompt_terms_json, updated_at) VALUES (?, ?, 1, ?, ?, ?)'
    ).run(packKey, packKey, 'admin', '[]', nowIso);

    const stmt = db.prepare(`
      INSERT INTO terminology_rules
        (pack_key, rule_type, from_phrase, to_phrase, phonetic_key, context_hints_json, status, source, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 'active', 'admin', ?)
      ON CONFLICT(pack_key, rule_type, LOWER(from_phrase), LOWER(to_phrase)) DO UPDATE SET
        from_phrase = excluded.from_phrase,
        to_phrase = excluded.to_phrase,
        phonetic_key = excluded.phonetic_key,
        context_hints_json = excluded.context_hints_json,
        status = 'active',
        source = 'admin',
        updated_at = excluded.updated_at
    `);

    for (const item of parsed) {
      const inferredDefaultType = item?.term && !item?.from && !item?.to ? 'canonical' : 'exact';
      const rawRt = String(item?.ruleType || item?.rule_type || inferredDefaultType).toLowerCase();
      const rt = VALID_RULE_TYPES.has(rawRt) ? rawRt : inferredDefaultType;
      const from = String(item?.from ?? item?.from_phrase ?? item?.term ?? '').trim().slice(0, 120);
      const to = String(item?.to ?? item?.to_phrase ?? item?.term ?? from).trim().slice(0, 120);
      if (!from || !to) {
        skippedInvalid++;
        continue;
      }
      if (BULK_IMPORT_PHI_RE.test(from) || BULK_IMPORT_PHI_RE.test(to)) {
        skippedInvalid++;
        continue;
      }
      if (rt === 'exact' && violatesNegationGuard(from, to)) {
        skippedInvalid++;
        continue;
      }
      if (rt === 'exact' && isLasaProtected(from, to, lasaIdx)) {
        skippedLasa++;
        continue;
      }
      const hints = Array.isArray(item?.contextHints)
        ? item.contextHints
        : Array.isArray(item?.context_hints)
          ? item.context_hints
          : Array.isArray(item?.hints)
            ? item.hints
            : [];
      stmt.run(
        packKey,
        rt,
        from,
        to,
        phoneticKey(to),
        JSON.stringify(hints.map((h) => String(h || '').trim().toLowerCase()).filter(Boolean).slice(0, 24)),
        nowIso
      );
      imported++;
    }

    writeAuditEvent(db, {
      eventType: 'TERMINOLOGY_PACK_IMPORTED',
      userId: actorOpts.actorUserId ?? null,
      username: actor,
      doctorName: actorOpts.actorName || actor,
      deviceId: actorOpts.deviceId ?? null,
      workstationName: actorOpts.workstationName ?? null,
      browserFamily: actorOpts.browserFamily ?? null,
      ipAddress: actorOpts.ipAddress ?? null,
      metadata: { packKey, imported, skippedLasa, skippedInvalid },
    });
  });

  invalidateTerminologyBundleCache(db);
  return { ok: true, status: 200, packKey, imported, skippedLasa, skippedInvalid };
}

/**
 * Extracts canonical medical terms & aliases from `master_catalog` (prescription, investigation, diagnosis)
 * into the `hospital-masters` specialty pack.
 */
export function harvestMastersToPack(db, actorOpts = {}) {
  const nowIso = new Date().toISOString();
  const actor = actorOpts.actor || 'admin';
  const rows = db
    .prepare("SELECT catalog_type, name, payload_json FROM master_catalog WHERE catalog_type IN ('prescription', 'investigation', 'diagnosis')")
    .all();

  const extracted = [];
  const seen = new Set();

  const addTerm = (raw, hints) => {
    const s = String(raw || '')
      .replace(/\([^)]*\)/g, ' ')
      .replace(/\b\d+(?:\.\d+)?\s*(?:mg|mcg|ml|gm|g|iu|%|nos|unit|units|sr|xl|duo|tablet|tablets|capsule|capsules|syrup|gel|powder|inhaler|sachet)\b/gi, ' ')
      .replace(/\b(?:tablet|tablets|capsule|capsules|syrup|gel|powder|inhaler|sachet|view|test|profile|examination)\b/gi, ' ')
      .replace(/[^A-Za-z\s'-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!s || s.length < 4 || s.length > 50) return;
    const words = s.split(' ').filter(Boolean);
    if (words.length < 1 || words.length > 3) return;
    const k = s.toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      extracted.push({ term: s, hints });
    }
    if (words.length > 1 && words[0].length >= 5) {
      const k0 = words[0].toLowerCase();
      if (!seen.has(k0)) {
        seen.add(k0);
        extracted.push({ term: words[0], hints });
      }
    }
  };

  for (const r of rows) {
    const payload = safeJsonParse(r.payload_json, {});
    const hints =
      r.catalog_type === 'prescription'
        ? ['tablet', 'capsule', 'mg', 'dose', 'daily', 'twice', 'prescription']
        : r.catalog_type === 'investigation'
          ? ['test', 'lab', 'serum', 'blood', 'scan', 'ultrasound', 'xray']
          : ['diagnosis', 'acute', 'chronic', 'disease'];

    addTerm(r.name, hints);
    if (payload?.moleculeNames) {
      for (const part of String(payload.moleculeNames).split('+')) {
        addTerm(part, hints);
      }
    }
    if (Array.isArray(payload?.aliases)) {
      for (const al of payload.aliases) addTerm(al, hints);
    }
  }

  let harvestedCount = 0;
  withImmediateTx(db, () => {
    db.prepare(
      "INSERT OR IGNORE INTO specialty_packs (pack_key, display_name, enabled, source, prompt_terms_json, updated_at) VALUES ('hospital-masters', 'Hospital Masters', 1, 'master_harvest', '[]', ?)"
    ).run(nowIso);

    const ins = db.prepare(`
      INSERT INTO terminology_rules
        (pack_key, rule_type, from_phrase, to_phrase, phonetic_key, context_hints_json, status, source, updated_at)
      VALUES ('hospital-masters', 'canonical', ?, ?, ?, ?, 'active', 'master_harvest', ?)
      ON CONFLICT(pack_key, rule_type, LOWER(from_phrase), LOWER(to_phrase)) DO UPDATE SET
        phonetic_key = excluded.phonetic_key,
        context_hints_json = excluded.context_hints_json,
        status = 'active',
        updated_at = excluded.updated_at
    `);

    for (const entry of extracted) {
      ins.run(entry.term, entry.term, phoneticKey(entry.term), JSON.stringify(entry.hints), nowIso);
      harvestedCount++;
    }

    const promptTerms = extracted.slice(0, 35).map((e) => e.term);
    db.prepare("UPDATE specialty_packs SET prompt_terms_json = ?, updated_at = ? WHERE pack_key = 'hospital-masters'").run(
      JSON.stringify(promptTerms),
      nowIso
    );

    writeAuditEvent(db, {
      eventType: 'TERMINOLOGY_MASTERS_HARVESTED',
      userId: actorOpts.actorUserId ?? null,
      username: actor,
      doctorName: actorOpts.actorName || actor,
      deviceId: actorOpts.deviceId ?? null,
      workstationName: actorOpts.workstationName ?? null,
      browserFamily: actorOpts.browserFamily ?? null,
      ipAddress: actorOpts.ipAddress ?? null,
      metadata: { sourceRows: rows.length, harvestedTerms: harvestedCount },
    });
  });

  invalidateTerminologyBundleCache(db);
  return { ok: true, status: 200, sourceRows: rows.length, harvestedTerms: harvestedCount };
}

/**
 * Accepts a workstation-submitted candidate (`origin: 'teach' | 'passive_diff'`), enforces
 * server-side PHI firewall, LASA protection, passive-learning ceiling/toggle, deduplication,
 * salted workstation hashes, and rejection suppression.
 */
export function submitTerminologyCandidate(db, config, payload = {}, actorOpts = {}) {
  const origin = payload?.origin === 'passive_diff' ? 'passive_diff' : 'teach';
  const cfg = getTerminologyConfig(db, config);

  if (origin === 'passive_diff' && !cfg.passiveLearningEnabled) {
    return {
      ok: false,
      status: 403,
      code: 'PASSIVE_LEARNING_DISABLED',
      error: 'Passive edit-diff learning is disabled by hospital server policy.',
    };
  }

  const phiCheck = validateCandidatePair(payload?.from, payload?.to, { origin });
  if (!phiCheck.ok) {
    return {
      ok: false,
      status: 400,
      code: 'PHI_FIREWALL_REJECTED',
      phiCode: phiCheck.code,
      error: phiCheck.reason,
    };
  }

  const lasaIdx = loadActiveLasaIndex(db);
  if (violatesNegationGuard(phiCheck.from, phiCheck.to)) {
    return {
      ok: false,
      status: 400,
      code: 'NEGATION_GUARD_VIOLATION',
      error: 'Candidate cannot add or drop clinical negation tokens.',
    };
  }
  if (isLasaProtected(phiCheck.from, phiCheck.to, lasaIdx)) {
    return {
      ok: false,
      status: 400,
      code: 'LASA_CANDIDATE_BLOCKED',
      error: 'LASA / clinical-contrast pairs cannot be queued as silent replacement candidates.',
    };
  }

  let specialtyPack = String(payload?.specialtyPack || 'general-medicine').trim();
  if (!VALID_PACK_KEY_RE.test(specialtyPack)) {
    specialtyPack = 'general-medicine';
  }
  const packExists = db.prepare('SELECT pack_key FROM specialty_packs WHERE pack_key = ?').get(specialtyPack);
  if (!packExists) specialtyPack = 'general-medicine';

  const wsHash = hashWorkstationForCandidate(config, actorOpts.deviceId || actorOpts.workstationName || 'anon');
  const nowIso = new Date().toISOString();
  let outcome = 'queued';
  let candidateRow = null;

  withImmediateTx(db, () => {
    const existing = db
      .prepare(
        `SELECT * FROM terminology_candidates
         WHERE LOWER(from_phrase) = LOWER(?) AND LOWER(to_phrase) = LOWER(?) AND specialty_pack = ?`
      )
      .get(phiCheck.from, phiCheck.to, specialtyPack);

    if (existing) {
      if (existing.status === 'rejected') {
        outcome = 'suppressed_rejected';
        candidateRow = existing;
      } else if (existing.status === 'approved') {
        outcome = 'already_approved';
        candidateRow = existing;
      } else {
        const hashes = safeJsonParse(existing.workstation_hashes_json, []);
        if (!hashes.includes(wsHash)) hashes.push(wsHash);
        const nextHits = Number(existing.hit_count || 1) + 1;
        const nextDistinct = hashes.length;
        // Promote origin from passive_diff -> teach if explicitly taught later
        const nextOrigin = existing.origin === 'teach' || origin === 'teach' ? 'teach' : 'passive_diff';
        db.prepare(
          `UPDATE terminology_candidates
           SET hit_count = ?, distinct_workstations = ?, workstation_hashes_json = ?, origin = ?, updated_at = ?
           WHERE id = ?`
        ).run(nextHits, nextDistinct, JSON.stringify(hashes), nextOrigin, nowIso, existing.id);
        outcome = 'deduplicated';
        candidateRow = db.prepare('SELECT * FROM terminology_candidates WHERE id = ?').get(existing.id);
      }
    } else {
      const info = db
        .prepare(
          `INSERT INTO terminology_candidates
            (from_phrase, to_phrase, specialty_pack, origin, hit_count, distinct_workstations, workstation_hashes_json, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, 1, ?, 'pending', ?, ?)`
        )
        .run(phiCheck.from, phiCheck.to, specialtyPack, origin, JSON.stringify([wsHash]), nowIso, nowIso);
      outcome = 'queued';
      candidateRow = db.prepare('SELECT * FROM terminology_candidates WHERE id = ?').get(Number(info.lastInsertRowid));
    }

    // Audit metadata strictly PHI-free (never logs candidate words!)
    writeAuditEvent(db, {
      eventType: 'TERMINOLOGY_CANDIDATE_SUBMITTED',
      userId: actorOpts.actorUserId ?? null,
      username: actorOpts.actor || 'workstation',
      doctorName: actorOpts.actorName || 'Workstation',
      deviceId: actorOpts.deviceId ?? null,
      workstationName: actorOpts.workstationName ?? null,
      browserFamily: actorOpts.browserFamily ?? null,
      ipAddress: actorOpts.ipAddress ?? null,
      metadata: { origin, specialtyPack, outcome },
    });
  });

  return {
    ok: true,
    status: outcome === 'queued' ? 201 : 200,
    outcome,
    suppressed: outcome === 'suppressed_rejected',
    alreadyApproved: outcome === 'already_approved',
    candidate: candidateRow
      ? {
          id: candidateRow.id,
          from: candidateRow.from_phrase,
          to: candidateRow.to_phrase,
          specialtyPack: candidateRow.specialty_pack,
          origin: candidateRow.origin,
          hitCount: candidateRow.hit_count,
          distinctWorkstations: candidateRow.distinct_workstations,
          status: candidateRow.status,
          createdAt: normalizeUtcTimestamp(candidateRow.created_at),
        }
      : null,
  };
}

export function listTerminologyCandidates(db, { status = 'pending', specialtyPack = '', limit = 100 } = {}) {
  const where = [];
  const params = [];
  if (status && status !== 'all') {
    where.push('status = ?');
    params.push(status);
  }
  if (specialtyPack) {
    where.push('specialty_pack = ?');
    params.push(specialtyPack);
  }
  const lim = Math.min(500, Math.max(1, Number(limit || 100)));
  params.push(lim);

  const rows = db
    .prepare(
      `SELECT id, from_phrase, to_phrase, specialty_pack, origin, hit_count, distinct_workstations,
              status, reviewed_by, reviewed_at, created_at, updated_at
       FROM terminology_candidates
       ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
       ORDER BY distinct_workstations DESC, hit_count DESC, created_at DESC
       LIMIT ?`
    )
    .all(...params);

  return rows.map((r) => ({
    id: r.id,
    from: r.from_phrase,
    to: r.to_phrase,
    specialtyPack: r.specialty_pack,
    origin: r.origin,
    hitCount: Number(r.hit_count || 1),
    distinctWorkstations: Number(r.distinct_workstations || 1),
    status: r.status,
    reviewedBy: r.reviewed_by || null,
    reviewedAt: normalizeUtcTimestamp(r.reviewed_at),
    createdAt: normalizeUtcTimestamp(r.created_at),
    updatedAt: normalizeUtcTimestamp(r.updated_at),
  }));
}

export function approveTerminologyCandidate(db, candidateId, overrides = {}, actorOpts = {}) {
  const id = Number(candidateId);
  if (!Number.isInteger(id) || id <= 0) {
    return { ok: false, status: 400, code: 'INVALID_CANDIDATE_ID', error: 'Invalid candidate ID' };
  }
  const row = db.prepare('SELECT * FROM terminology_candidates WHERE id = ?').get(id);
  if (!row) {
    return { ok: false, status: 404, code: 'CANDIDATE_NOT_FOUND', error: `Candidate #${id} not found` };
  }

  const finalFrom = String(overrides.from ?? row.from_phrase).trim();
  const finalTo = String(overrides.to ?? row.to_phrase).trim();
  const finalPack = String(overrides.specialtyPack ?? row.specialty_pack ?? 'custom-hospital').trim();
  const ruleType = overrides.ruleType === 'canonical' ? 'canonical' : 'exact';

  if (!VALID_PACK_KEY_RE.test(finalPack)) {
    return { ok: false, status: 400, code: 'INVALID_PACK_KEY', error: `Invalid specialtyPack "${finalPack}"` };
  }

  // Re-run PHI firewall on edited approval values!
  const phiCheck = validateCandidatePair(finalFrom, finalTo, { origin: 'teach', minSimilarity: 0.25 });
  if (!phiCheck.ok) {
    return { ok: false, status: 400, code: 'PHI_FIREWALL_REJECTED', error: phiCheck.reason };
  }

  const lasaIdx = loadActiveLasaIndex(db);
  if (violatesNegationGuard(finalFrom, finalTo)) {
    return { ok: false, status: 400, code: 'NEGATION_GUARD_VIOLATION', error: 'Cannot approve rule altering negation' };
  }
  if (isLasaProtected(finalFrom, finalTo, lasaIdx)) {
    return { ok: false, status: 400, code: 'LASA_RULE_BLOCKED', error: 'Refusing silent exact rule on LASA pair' };
  }

  const nowIso = new Date().toISOString();
  const actor = actorOpts.actor || 'admin';

  withImmediateTx(db, () => {
    db.prepare(
      'INSERT OR IGNORE INTO specialty_packs (pack_key, display_name, enabled, source, prompt_terms_json, updated_at) VALUES (?, ?, 1, ?, ?, ?)'
    ).run(finalPack, finalPack, 'admin', '[]', nowIso);

    db.prepare(`
      INSERT INTO terminology_rules
        (pack_key, rule_type, from_phrase, to_phrase, phonetic_key, context_hints_json, status, source, updated_at)
      VALUES (?, ?, ?, ?, ?, '[]', 'active', 'learned', ?)
      ON CONFLICT(pack_key, rule_type, LOWER(from_phrase), LOWER(to_phrase)) DO UPDATE SET
        from_phrase = excluded.from_phrase,
        to_phrase = excluded.to_phrase,
        phonetic_key = excluded.phonetic_key,
        status = 'active',
        source = 'learned',
        updated_at = excluded.updated_at
    `).run(finalPack, ruleType, finalFrom, finalTo, phoneticKey(finalTo), nowIso);

    const existingDup = db
      .prepare(
        `SELECT id, hit_count, workstation_hashes_json FROM terminology_candidates
         WHERE LOWER(from_phrase) = LOWER(?) AND LOWER(to_phrase) = LOWER(?) AND specialty_pack = ? AND id != ?`
      )
      .get(finalFrom, finalTo, finalPack, id);

    if (existingDup) {
      // Admin edited this candidate to match an existing candidate pair: merge stats cleanly without UNIQUE error!
      const mergedHashes = Array.from(
        new Set([
          ...safeJsonParse(existingDup.workstation_hashes_json, []),
          ...safeJsonParse(row.workstation_hashes_json, []),
        ])
      );
      const mergedHits = Number(existingDup.hit_count || 1) + Number(row.hit_count || 1);
      db.prepare('DELETE FROM terminology_candidates WHERE id = ?').run(id);
      db.prepare(
        `UPDATE terminology_candidates
         SET from_phrase = ?, to_phrase = ?, specialty_pack = ?, status = 'approved',
             hit_count = ?, distinct_workstations = ?, workstation_hashes_json = ?,
             reviewed_by = ?, reviewed_at = ?, updated_at = ?
         WHERE id = ?`
      ).run(
        finalFrom,
        finalTo,
        finalPack,
        mergedHits,
        mergedHashes.length,
        JSON.stringify(mergedHashes),
        actor,
        nowIso,
        nowIso,
        existingDup.id
      );
    } else {
      db.prepare(
        `UPDATE terminology_candidates
         SET from_phrase = ?, to_phrase = ?, specialty_pack = ?, status = 'approved',
             reviewed_by = ?, reviewed_at = ?, updated_at = ?
         WHERE id = ?`
      ).run(finalFrom, finalTo, finalPack, actor, nowIso, nowIso, id);
    }

    // Also add approved target to pack prompt terms so Whisper learns to decode it directly!
    const packRow = db.prepare('SELECT prompt_terms_json FROM specialty_packs WHERE pack_key = ?').get(finalPack);
    const promptTerms = safeJsonParse(packRow?.prompt_terms_json, []);
    if (!promptTerms.some((t) => String(t).toLowerCase() === finalTo.toLowerCase())) {
      promptTerms.unshift(finalTo);
      db.prepare('UPDATE specialty_packs SET prompt_terms_json = ?, updated_at = ? WHERE pack_key = ?').run(
        JSON.stringify(promptTerms.slice(0, 60)),
        nowIso,
        finalPack
      );
    }

    writeAuditEvent(db, {
      eventType: 'TERMINOLOGY_CANDIDATE_APPROVED',
      userId: actorOpts.actorUserId ?? null,
      username: actor,
      doctorName: actorOpts.actorName || actor,
      deviceId: actorOpts.deviceId ?? null,
      workstationName: actorOpts.workstationName ?? null,
      browserFamily: actorOpts.browserFamily ?? null,
      ipAddress: actorOpts.ipAddress ?? null,
      metadata: { candidateId: id, specialtyPack: finalPack, ruleType },
    });
  });

  invalidateTerminologyBundleCache(db);
  return {
    ok: true,
    status: 200,
    approved: true,
    candidateId: id,
    rule: { packKey: finalPack, ruleType, from: finalFrom, to: finalTo },
  };
}

export function rejectTerminologyCandidate(db, candidateId, actorOpts = {}) {
  const id = Number(candidateId);
  if (!Number.isInteger(id) || id <= 0) {
    return { ok: false, status: 400, code: 'INVALID_CANDIDATE_ID', error: 'Invalid candidate ID' };
  }
  const row = db.prepare('SELECT * FROM terminology_candidates WHERE id = ?').get(id);
  if (!row) {
    return { ok: false, status: 404, code: 'CANDIDATE_NOT_FOUND', error: `Candidate #${id} not found` };
  }
  const nowIso = new Date().toISOString();
  const actor = actorOpts.actor || 'admin';

  withImmediateTx(db, () => {
    db.prepare(
      "UPDATE terminology_candidates SET status = 'rejected', reviewed_by = ?, reviewed_at = ?, updated_at = ? WHERE id = ?"
    ).run(actor, nowIso, nowIso, id);

    writeAuditEvent(db, {
      eventType: 'TERMINOLOGY_CANDIDATE_REJECTED',
      userId: actorOpts.actorUserId ?? null,
      username: actor,
      doctorName: actorOpts.actorName || actor,
      deviceId: actorOpts.deviceId ?? null,
      workstationName: actorOpts.workstationName ?? null,
      browserFamily: actorOpts.browserFamily ?? null,
      ipAddress: actorOpts.ipAddress ?? null,
      metadata: { candidateId: id, specialtyPack: row.specialty_pack },
    });
  });

  return { ok: true, status: 200, rejected: true, candidateId: id };
}

function compileCurrentDraftSnapshot(db, version) {
  const packs = db
    .prepare('SELECT pack_key, display_name, enabled, source, prompt_terms_json FROM specialty_packs ORDER BY pack_key ASC')
    .all()
    .map((p) => ({
      packKey: p.pack_key,
      displayName: p.display_name,
      enabled: Boolean(p.enabled),
      source: p.source,
      promptTerms: safeJsonParse(p.prompt_terms_json, []),
    }));

  const routingRules = db
    .prepare('SELECT id, priority, match_type, pattern, pack_keys_json, enabled FROM specialty_routing_rules ORDER BY priority ASC, id ASC')
    .all()
    .map((r) => ({
      id: r.id,
      priority: Number(r.priority || 100),
      matchType: r.match_type,
      pattern: r.pattern,
      packKeys: safeJsonParse(r.pack_keys_json, []),
      enabled: Boolean(r.enabled),
    }));

  const rules = db
    .prepare(
      `SELECT pack_key, rule_type, from_phrase, to_phrase, phonetic_key, context_hints_json, source
       FROM terminology_rules
       WHERE status = 'active'
       ORDER BY pack_key ASC, rule_type ASC, LOWER(from_phrase) ASC, LOWER(to_phrase) ASC`
    )
    .all()
    .map((r) => ({
      packKey: r.pack_key,
      ruleType: r.rule_type,
      from: r.from_phrase,
      to: r.to_phrase,
      phoneticKey: r.phonetic_key,
      contextHints: safeJsonParse(r.context_hints_json, []),
      source: r.source,
    }));

  const lasaBlocklist = rules
    .filter((r) => r.ruleType === 'lasa_block')
    .map((r) => [r.from, r.to]);

  return {
    version,
    packs,
    routingRules,
    rules,
    lasaBlocklist,
  };
}

/**
 * Compiles current draft packs/rules/routing into an immutable versioned release snapshot,
 * computes SHA-256 + strong ETag, updates `active_release_version`, and logs audit event.
 */
export function publishTerminologyRelease(db, config, { notes = '' } = {}, actorOpts = {}) {
  const nowIso = new Date().toISOString();
  const actor = actorOpts.actor || 'admin';
  const cleanNotes = String(notes || '').trim().slice(0, 240);

  let releaseMeta = null;
  withImmediateTx(db, () => {
    const maxRow = db.prepare('SELECT COALESCE(MAX(version), 0) AS maxVer FROM terminology_releases').get();
    const nextVersion = Number(maxRow?.maxVer || 0) + 1;
    const snapshot = compileCurrentDraftSnapshot(db, nextVersion);
    const snapshotJson = JSON.stringify(snapshot);
    const checksum = crypto.createHash('sha256').update(snapshotJson).digest('hex');
    const etag = `"oosai-term-v${nextVersion}-${checksum.slice(0, 16)}"`;

    db.prepare(
      `INSERT INTO terminology_releases
        (version, etag, checksum_sha256, bundle_json, rule_count, published_by, published_at, notes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(nextVersion, etag, checksum, snapshotJson, snapshot.rules.length, actor, nowIso, cleanNotes);

    db.prepare('UPDATE terminology_config SET active_release_version = ?, updated_at = ?, updated_by = ? WHERE id = 1').run(
      nextVersion,
      nowIso,
      actor
    );

    writeAuditEvent(db, {
      eventType: 'TERMINOLOGY_RELEASE_PUBLISHED',
      userId: actorOpts.actorUserId ?? null,
      username: actor,
      doctorName: actorOpts.actorName || actor,
      deviceId: actorOpts.deviceId ?? null,
      workstationName: actorOpts.workstationName ?? null,
      browserFamily: actorOpts.browserFamily ?? null,
      ipAddress: actorOpts.ipAddress ?? null,
      metadata: {
        version: nextVersion,
        ruleCount: snapshot.rules.length,
        checksumPrefix: checksum.slice(0, 16),
      },
    });

    releaseMeta = {
      version: nextVersion,
      etag,
      checksumSha256: checksum,
      ruleCount: snapshot.rules.length,
      publishedBy: actor,
      publishedAt: nowIso,
      notes: cleanNotes,
    };
  });

  invalidateTerminologyBundleCache(db);
  return { ok: true, status: 201, release: releaseMeta };
}

/**
 * 1-Click Rollback: reactivates an immutable prior release snapshot and restores working draft tables
 * so both active sync bundles and Admin Studio reflect the exact prior version & checksum.
 */
export function rollbackTerminologyRelease(db, config, targetVersionRaw, actorOpts = {}) {
  const targetVersion = Number(targetVersionRaw);
  if (!Number.isInteger(targetVersion) || targetVersion <= 0) {
    return { ok: false, status: 400, code: 'INVALID_RELEASE_VERSION', error: 'Invalid release version' };
  }

  const target = db.prepare('SELECT * FROM terminology_releases WHERE version = ?').get(targetVersion);
  if (!target) {
    return { ok: false, status: 404, code: 'RELEASE_NOT_FOUND', error: `Terminology release v${targetVersion} not found` };
  }

  const snapshot = safeJsonParse(target.bundle_json, null);
  if (!snapshot) {
    return { ok: false, status: 500, code: 'CORRUPT_RELEASE_SNAPSHOT', error: 'Release snapshot JSON is unreadable' };
  }

  const nowIso = new Date().toISOString();
  const actor = actorOpts.actor || 'admin';
  const prevRow = db.prepare('SELECT active_release_version FROM terminology_config WHERE id = 1').get();
  const fromVersion = Number(prevRow?.active_release_version || 1);

  withImmediateTx(db, () => {
    // Restore active_release_version pointer to immutable release
    db.prepare('UPDATE terminology_config SET active_release_version = ?, updated_at = ?, updated_by = ? WHERE id = 1').run(
      targetVersion,
      nowIso,
      actor
    );

    // Sync working draft tables back to the rolled-back snapshot so Studio edits start cleanly from it
    db.prepare('DELETE FROM specialty_packs').run();
    const insPack = db.prepare(
      'INSERT INTO specialty_packs (pack_key, display_name, enabled, source, prompt_terms_json, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    );
    for (const p of snapshot.packs || []) {
      insPack.run(
        p.packKey,
        p.displayName,
        p.enabled ? 1 : 0,
        p.source || 'builtin',
        JSON.stringify(p.promptTerms || []),
        nowIso
      );
    }

    db.prepare('DELETE FROM specialty_routing_rules').run();
    const insRouteWithId = db.prepare(
      'INSERT INTO specialty_routing_rules (id, priority, match_type, pattern, pack_keys_json, enabled, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
    );
    const insRouteAuto = db.prepare(
      'INSERT INTO specialty_routing_rules (priority, match_type, pattern, pack_keys_json, enabled, updated_at) VALUES (?, ?, ?, ?, ?, ?)'
    );
    for (const r of snapshot.routingRules || []) {
      if (Number.isInteger(Number(r.id)) && Number(r.id) > 0) {
        insRouteWithId.run(
          Number(r.id),
          Number(r.priority || 100),
          r.matchType,
          r.pattern,
          JSON.stringify(r.packKeys || []),
          r.enabled === false ? 0 : 1,
          nowIso
        );
      } else {
        insRouteAuto.run(
          Number(r.priority || 100),
          r.matchType,
          r.pattern,
          JSON.stringify(r.packKeys || []),
          r.enabled === false ? 0 : 1,
          nowIso
        );
      }
    }

    db.prepare('DELETE FROM terminology_rules').run();
    const insRule = db.prepare(
      `INSERT OR IGNORE INTO terminology_rules
        (pack_key, rule_type, from_phrase, to_phrase, phonetic_key, context_hints_json, status, source, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'active', ?, ?)`
    );
    for (const r of snapshot.rules || []) {
      insRule.run(
        r.packKey,
        r.ruleType,
        r.from,
        r.to,
        r.phoneticKey || phoneticKey(r.to),
        JSON.stringify(r.contextHints || []),
        r.source || 'builtin',
        nowIso
      );
    }

    writeAuditEvent(db, {
      eventType: 'TERMINOLOGY_RELEASE_ROLLED_BACK',
      userId: actorOpts.actorUserId ?? null,
      username: actor,
      doctorName: actorOpts.actorName || actor,
      deviceId: actorOpts.deviceId ?? null,
      workstationName: actorOpts.workstationName ?? null,
      browserFamily: actorOpts.browserFamily ?? null,
      ipAddress: actorOpts.ipAddress ?? null,
      metadata: {
        fromVersion,
        toVersion: targetVersion,
        checksumPrefix: String(target.checksum_sha256 || '').slice(0, 16),
      },
    });
  });

  invalidateTerminologyBundleCache(db);
  return {
    ok: true,
    status: 200,
    rolledBack: true,
    fromVersion,
    toVersion: targetVersion,
    release: {
      version: target.version,
      etag: target.etag,
      checksumSha256: target.checksum_sha256,
      ruleCount: target.rule_count,
      publishedBy: target.published_by,
      publishedAt: normalizeUtcTimestamp(target.published_at),
      notes: target.notes || '',
    },
  };
}

export function listTerminologyReleases(db) {
  const activeVer = Number(
    db.prepare('SELECT active_release_version FROM terminology_config WHERE id = 1').get()?.active_release_version || 1
  );
  return db
    .prepare('SELECT version, etag, checksum_sha256, rule_count, published_by, published_at, notes FROM terminology_releases ORDER BY version DESC LIMIT 50')
    .all()
    .map((r) => ({
      version: r.version,
      etag: r.etag,
      checksumSha256: r.checksum_sha256,
      ruleCount: Number(r.rule_count || 0),
      publishedBy: r.published_by || null,
      publishedAt: normalizeUtcTimestamp(r.published_at),
      notes: r.notes || '',
      active: r.version === activeVer,
    }));
}

/**
 * Returns a cached, pre-serialized, pre-compressed (gzip + br) versioned terminology bundle
 * with deterministic strong ETag for workstation sync (`GET /api/v1/terminology/bundle`).
 * Never exposes private server credentials.
 */
export function getTerminologyBundleCached(db, config) {
  const cfg = getTerminologyConfig(db, config);
  const activeVer = cfg.activeReleaseVersion || 1;
  const relRow =
    db.prepare('SELECT version, etag, checksum_sha256, bundle_json, rule_count, published_at FROM terminology_releases WHERE version = ?').get(activeVer) ||
    db.prepare('SELECT version, etag, checksum_sha256, bundle_json, rule_count, published_at FROM terminology_releases ORDER BY version DESC LIMIT 1').get();

  const snapshot = relRow ? safeJsonParse(relRow.bundle_json, null) : compileCurrentDraftSnapshot(db, 1);
  const releaseChecksum = relRow?.checksum_sha256 || crypto.createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');

  const clientConfig = {
    mode: cfg.mode,
    passiveLearningEnabled: cfg.passiveLearningEnabled,
    autoApplyThreshold: cfg.autoApplyThreshold,
    suggestThreshold: cfg.suggestThreshold,
    activeReleaseVersion: relRow?.version || activeVer,
  };

  // Use live routing rules (canonical fields without unstable DB row IDs) so rollback restores exact ETag
  const liveRouting = cfg.routingRules.map((r) => ({
    priority: r.priority,
    matchType: r.matchType,
    pattern: r.pattern,
    packKeys: r.packKeys,
    enabled: r.enabled,
  }));

  const cacheFingerprint = JSON.stringify([
    clientConfig.activeReleaseVersion,
    releaseChecksum,
    clientConfig.mode,
    clientConfig.passiveLearningEnabled,
    clientConfig.autoApplyThreshold,
    clientConfig.suggestThreshold,
    liveRouting,
  ]);

  const cached = bundleCacheByDb.get(db);
  if (cached && cached.cacheFingerprint === cacheFingerprint) {
    return cached;
  }

  const bundleCore = {
    version: clientConfig.activeReleaseVersion,
    checksumSha256: releaseChecksum,
    publishedAt: normalizeUtcTimestamp(relRow?.published_at) || new Date().toISOString(),
    config: clientConfig,
    packs: (snapshot?.packs || []).filter((p) => p.enabled !== false),
    routingRules: liveRouting,
    rules: snapshot?.rules || [],
    lasaBlocklist: snapshot?.lasaBlocklist || [],
  };

  const fullHash = crypto.createHash('sha256').update(JSON.stringify(bundleCore)).digest('hex').slice(0, 16);
  const etag = `"oosai-term-v${bundleCore.version}-${fullHash}"`;
  const bundle = { ...bundleCore, etag };

  const jsonBuf = Buffer.from(JSON.stringify(bundle), 'utf8');
  const gzipBuf = zlib.gzipSync(jsonBuf, { level: 6 });
  const brBuf = zlib.brotliCompressSync(jsonBuf, {
    params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 4 },
  });

  const entry = {
    cacheFingerprint,
    version: bundle.version,
    checksumSha256: releaseChecksum,
    etag,
    ruleCount: bundle.rules.length,
    bundle,
    jsonBuf,
    gzipBuf,
    brBuf,
  };

  bundleCacheByDb.set(db, entry);
  return entry;
}

/**
 * Returns the live draft bundle (unsaved/published working rules) for Dry-Run Playground testing
 * BEFORE publishing to workstations!
 */
export function getDraftTerminologyBundle(db, config) {
  const cfg = getTerminologyConfig(db, config);
  const snapshot = compileCurrentDraftSnapshot(db, cfg.activeReleaseVersion);
  return {
    version: cfg.activeReleaseVersion,
    isDraft: true,
    config: {
      mode: cfg.mode,
      passiveLearningEnabled: cfg.passiveLearningEnabled,
      autoApplyThreshold: cfg.autoApplyThreshold,
      suggestThreshold: cfg.suggestThreshold,
      activeReleaseVersion: cfg.activeReleaseVersion,
    },
    packs: snapshot.packs.filter((p) => p.enabled !== false),
    routingRules: snapshot.routingRules,
    rules: snapshot.rules,
    lasaBlocklist: snapshot.lasaBlocklist,
  };
}

/**
 * Backward-compatible facade for `GET /api/v1/terms` backed by `custom-hospital` pack
 * (and mirrored with legacy `term_corrections`).
 */
export function getLegacyTermsFacade(db) {
  const customRows = db
    .prepare("SELECT from_phrase, to_phrase FROM terminology_rules WHERE pack_key = 'custom-hospital' AND rule_type = 'exact' AND status = 'active' ORDER BY id ASC")
    .all();
  const verRow = db.prepare("SELECT value FROM catalog_meta WHERE key = 'termsVersion'").get();
  const updRow = db.prepare("SELECT value FROM catalog_meta WHERE key = 'termsUpdatedAt'").get();
  return {
    version: Number(verRow?.value || 1),
    updatedAt: updRow?.value ? normalizeUtcTimestamp(updRow.value) : null,
    terms: customRows.map((r) => ({ from: r.from_phrase, to: r.to_phrase })),
  };
}

/**
 * Backward-compatible facade for `PUT /api/v1/terms` — replaces `custom-hospital` exact rules
 * and mirrors `term_corrections`, preserving exact API contract.
 */
export function replaceLegacyTermsFacade(db, config, rawBody, actorOpts = {}) {
  const normalized = normalizeTermCorrectionList(rawBody?.terms ?? rawBody);
  const nowIso = new Date().toISOString();
  let nextVer = 1;

  withImmediateTx(db, () => {
    db.prepare('DELETE FROM term_corrections').run();
    const insLegacy = db.prepare('INSERT INTO term_corrections (from_phrase, to_phrase, updated_at) VALUES (?, ?, ?)');
    for (const t of normalized) {
      insLegacy.run(t.from, t.to, nowIso);
    }

    db.prepare("DELETE FROM terminology_rules WHERE pack_key = 'custom-hospital' AND rule_type = 'exact'").run();
    const insRule = db.prepare(
      `INSERT OR IGNORE INTO terminology_rules
        (pack_key, rule_type, from_phrase, to_phrase, phonetic_key, context_hints_json, status, source, updated_at)
       VALUES ('custom-hospital', 'exact', ?, ?, ?, '[]', 'active', 'admin', ?)`
    );
    for (const t of normalized) {
      insRule.run(t.from, t.to, phoneticKey(t.to), nowIso);
    }

    const curVer = Number(db.prepare("SELECT value FROM catalog_meta WHERE key = 'termsVersion'").get()?.value || 0);
    nextVer = curVer + 1;
    db.prepare("INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('termsVersion', ?)").run(String(nextVer));
    db.prepare("INSERT OR REPLACE INTO catalog_meta (key, value) VALUES ('termsUpdatedAt', ?)").run(nowIso);

    writeAuditEvent(db, {
      eventType: 'TERMS_UPDATED',
      userId: actorOpts.actorUserId ?? null,
      username: actorOpts.actor || 'admin',
      doctorName: actorOpts.actorName || 'Admin',
      deviceId: actorOpts.deviceId ?? null,
      workstationName: actorOpts.workstationName ?? null,
      browserFamily: actorOpts.browserFamily ?? null,
      metadata: { count: normalized.length, version: nextVer },
      ipAddress: actorOpts.ipAddress ?? null,
    });
  });

  invalidateTerminologyBundleCache(db);
  return { version: nextVer, updatedAt: nowIso, count: normalized.length, terms: normalized };
}
