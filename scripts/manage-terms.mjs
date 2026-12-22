#!/usr/bin/env node
/**
 * Hospital IT Medical Terminology & Maturation CLI (`npm run manage:terms`)
 * Commands:
 *   status [--json]
 *   set-mode --mode <OFF|LOCAL_PACKS|SERVER_TEXT> [--passive-learning 0|1] [--use-llm 0|1] [--auto-threshold <n>] [--suggest-threshold <n>]
 *   import-pack --pack <packKey> --file <path.csv|path.json>
 *   harvest
 *   queue [--status pending|approved|rejected|all] [--pack <packKey>] [--json]
 *   approve <id> [--from "..."] [--to "..."] [--pack <packKey>]
 *   reject <id>
 *   dry-run --text "..." [--specialty <packKey>] [--mode LOCAL_PACKS|SERVER_TEXT|OFF] [--json]
 *   publish [--notes "..."]
 *   rollback <version>
 * Global options:
 *   --db <sqlite-path>  (defaults to OOSAI_DB_PATH or backend/data/oosai-lite.sqlite)
 */

import fs from 'node:fs';
import { loadConfig } from '../backend/src/config.js';
import { openDatabase } from '../backend/src/db.js';
import {
  getTerminologyConfig,
  updateTerminologyConfig,
  importPackRules,
  harvestMastersToPack,
  listTerminologyCandidates,
  approveTerminologyCandidate,
  rejectTerminologyCandidate,
  publishTerminologyRelease,
  rollbackTerminologyRelease,
  listTerminologyReleases,
  getDraftTerminologyBundle,
} from '../backend/src/terminologyStore.js';
import {
  buildTerminologyIndex,
  resolveSpecialtyRouting,
  runTerminologyEngine,
} from '../shared/terminologyEngine.js';
import { refineTextWithCpuEngine } from '../backend/src/terminologyRefiner.js';

function printUsage() {
  console.log(`OOSAI-Lite Medical Terminology Management CLI

Usage:
  node scripts/manage-terms.mjs <command> [options]

Commands:
  status [--json]
  set-mode --mode <OFF|LOCAL_PACKS|SERVER_TEXT> [--passive-learning 0|1] [--use-llm 0|1] [--auto-threshold <n>] [--suggest-threshold <n>]
  import-pack --pack <packKey> --file <file.csv|file.json>
  harvest
  queue [--status pending|approved|rejected|all] [--pack <packKey>] [--json]
  approve <id> [--from "..."] [--to "..."] [--pack <packKey>]
  reject <id>
  dry-run --text "..." [--specialty <packKey>] [--mode LOCAL_PACKS|SERVER_TEXT|OFF] [--json]
  publish [--notes "..."]
  rollback <version>

Global options:
  --db <path>   Path to SQLite database (defaults to OOSAI_DB_PATH or backend/data/oosai-lite.sqlite)`);
}

const BOOLEAN_FLAGS = new Set(['json', 'help']);

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      positional.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith('--')) {
      const eqIdx = token.indexOf('=');
      if (eqIdx > 2) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
        continue;
      }
      const key = token.slice(2);
      if (BOOLEAN_FLAGS.has(key)) {
        flags[key] = true;
        continue;
      }
      const next = argv[i + 1];
      if (next !== undefined) {
        flags[key] = next;
        i++;
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { command: positional[0] || '', args: positional.slice(1), flags };
}

function parseBoolOpt(val) {
  if (val === undefined) return undefined;
  const s = String(val).trim().toLowerCase();
  return s === '1' || s === 'true' || s === 'yes' || s === 'on';
}

function main() {
  const { command, args, flags } = parseArgs(process.argv.slice(2));
  if (!command || command === 'help' || flags.help) {
    printUsage();
    process.exit(command ? 0 : 1);
  }

  const config = loadConfig(flags.db ? { dbPath: flags.db } : {});
  const db = openDatabase(config.dbPath, {
    seedDemoUsers: false,
    seedCatalogs: false,
    terminologyDefaultMode: config.terminology.defaultMode,
  });

  try {
    switch (command) {
      case 'status': {
        const status = getTerminologyConfig(db, config);
        const releases = listTerminologyReleases(db).slice(0, 5);
        const out = { ...status, recentReleases: releases };
        if (flags.json) {
          console.log(JSON.stringify(out, null, 2));
        } else {
          console.log(`Terminology Mode        : ${status.mode} (Env Hard Ceiling: ${status.maxMode})`);
          console.log(`Passive Learning        : ${status.passiveLearningEnabled ? 'ENABLED' : 'OFF'} (Env Ceiling: ${status.allowPassiveLearning ? '1' : '0'})`);
          console.log(`Optional LLM Adapter    : ${status.serverTextUseLlm ? 'ENABLED' : 'OFF'} (Configured: ${status.llmConfigured ? 'YES' : 'NO'})`);
          console.log(`Thresholds              : autoApply=${status.autoApplyThreshold}, suggest=${status.suggestThreshold}`);
          console.log(`Active Release          : v${status.activeReleaseVersion} (${status.activeRelease?.ruleCount ?? 0} rules, sha256=${String(status.activeRelease?.checksumSha256 || '').slice(0, 12)})`);
          console.log(`Pending Queue           : ${status.pendingCandidates} candidate(s)`);
        }
        return;
      }

      case 'set-mode': {
        const mode = flags.mode || args[0];
        const patch = {};
        if (mode !== undefined) patch.mode = mode;
        if (flags['passive-learning'] !== undefined) patch.passiveLearningEnabled = parseBoolOpt(flags['passive-learning']);
        if (flags['use-llm'] !== undefined) patch.serverTextUseLlm = parseBoolOpt(flags['use-llm']);
        if (flags['auto-threshold'] !== undefined) patch.autoApplyThreshold = Number(flags['auto-threshold']);
        if (flags['suggest-threshold'] !== undefined) patch.suggestThreshold = Number(flags['suggest-threshold']);
        const res = updateTerminologyConfig(db, config, patch, { actor: 'cli:manage-terms' });
        if (!res.ok) {
          console.error(`Error [${res.code}]: ${res.error}`);
          process.exit(1);
        }
        if (flags.json) console.log(JSON.stringify(res.config, null, 2));
        else console.log(`Updated terminology config: mode=${res.config.mode} (ceiling=${res.config.maxMode}), passive=${res.config.passiveLearningEnabled}`);
        return;
      }

      case 'import-pack': {
        const packKey = flags.pack || args[0];
        const filePath = flags.file || args[1];
        if (!packKey || !filePath) {
          console.error('Error: import-pack requires --pack <packKey> --file <path>');
          process.exit(1);
        }
        const raw = fs.readFileSync(filePath, 'utf8');
        const res = importPackRules(db, packKey, { text: raw }, { actor: 'cli:manage-terms' });
        if (!res.ok) {
          console.error(`Error [${res.code}]: ${res.error}`);
          process.exit(1);
        }
        if (flags.json) console.log(JSON.stringify(res, null, 2));
        else console.log(`Imported ${res.imported} rule(s) into "${res.packKey}" (skippedLasa=${res.skippedLasa}, skippedInvalid=${res.skippedInvalid}). Run "publish" to release.`);
        return;
      }

      case 'harvest': {
        const res = harvestMastersToPack(db, { actor: 'cli:manage-terms' });
        if (flags.json) console.log(JSON.stringify(res, null, 2));
        else console.log(`Harvested ${res.harvestedTerms} canonical terms from ${res.sourceRows} master catalog row(s) into hospital-masters.`);
        return;
      }

      case 'queue': {
        const list = listTerminologyCandidates(db, {
          status: flags.status || 'pending',
          specialtyPack: flags.pack || '',
        });
        if (flags.json) {
          console.log(JSON.stringify(list, null, 2));
        } else if (list.length === 0) {
          console.log('No matching terminology candidates.');
        } else {
          console.table(
            list.map((c) => ({
              id: c.id,
              from: c.from,
              to: c.to,
              pack: c.specialtyPack,
              origin: c.origin,
              hits: c.hitCount,
              workstations: c.distinctWorkstations,
              status: c.status,
            }))
          );
        }
        return;
      }

      case 'approve': {
        const id = Number(args[0] || flags.id);
        const res = approveTerminologyCandidate(
          db,
          id,
          {
            ...(flags.from ? { from: flags.from } : {}),
            ...(flags.to ? { to: flags.to } : {}),
            ...(flags.pack ? { specialtyPack: flags.pack } : {}),
          },
          { actor: 'cli:manage-terms' }
        );
        if (!res.ok) {
          console.error(`Error [${res.code}]: ${res.error}`);
          process.exit(1);
        }
        if (flags.json) console.log(JSON.stringify(res, null, 2));
        else console.log(`Approved candidate #${res.candidateId}: "${res.rule.from}" => "${res.rule.to}" (${res.rule.packKey}).`);
        return;
      }

      case 'reject': {
        const id = Number(args[0] || flags.id);
        const res = rejectTerminologyCandidate(db, id, { actor: 'cli:manage-terms' });
        if (!res.ok) {
          console.error(`Error [${res.code}]: ${res.error}`);
          process.exit(1);
        }
        if (flags.json) console.log(JSON.stringify(res, null, 2));
        else console.log(`Rejected candidate #${res.candidateId} (suppressed from re-queueing).`);
        return;
      }

      case 'dry-run': {
        const text = flags.text || args.join(' ');
        if (!text) {
          console.error('Error: dry-run requires --text "<sample transcript>"');
          process.exit(1);
        }
        const bundle = getDraftTerminologyBundle(db, config);
        const specialty = flags.specialty || flags.pack || 'radiology';
        const mode = String(flags.mode || bundle.config.mode || 'LOCAL_PACKS').toUpperCase();
        let out;
        if (mode === 'SERVER_TEXT') {
          out = refineTextWithCpuEngine(text, bundle, { specialtyPack: specialty });
        } else {
          const routing = resolveSpecialtyRouting(bundle, { overridePackKey: specialty });
          const idx = buildTerminologyIndex(bundle, {
            primaryPack: routing.primaryPack,
            activePackKeys: routing.activePackKeys,
          });
          const r = runTerminologyEngine(text, idx, { mode: mode === 'OFF' ? 'OFF' : 'LOCAL_PACKS' });
          out = {
            refinedText: r.text,
            originalText: r.originalText,
            autoApplied: r.autoApplied,
            suggestions: r.suggestions,
            lasaProtected: r.lasaProtected,
            primaryPack: routing.primaryPack,
            engine: mode === 'OFF' ? 'exact-only' : 'local-symspell-phonetic',
            latencyMs: r.latencyMs,
          };
        }
        if (flags.json) {
          console.log(JSON.stringify(out, null, 2));
        } else {
          console.log(`Specialty : ${out.primaryPack} (${out.engine}, ${out.latencyMs}ms)`);
          console.log(`Original  : ${text}`);
          console.log(`Refined   : ${out.refinedText}`);
          console.log(`Auto-Apply: ${out.autoApplied.map((a) => `${a.from}->${a.to}`).join(', ') || 'none'}`);
          console.log(`Suggest   : ${out.suggestions.map((s) => `${s.from}->${s.to}?`).join(', ') || 'none'}`);
          console.log(`LASA Guard: ${out.lasaProtected.map((l) => `${l.from}!=${l.to}`).join(', ') || 'none'}`);
        }
        return;
      }

      case 'publish': {
        const res = publishTerminologyRelease(db, config, { notes: flags.notes || '' }, { actor: 'cli:manage-terms' });
        if (flags.json) console.log(JSON.stringify(res, null, 2));
        else console.log(`Published release v${res.release.version} (${res.release.ruleCount} rules, sha256=${res.release.checksumSha256.slice(0, 16)}).`);
        return;
      }

      case 'rollback': {
        const ver = Number(args[0] || flags.version);
        const res = rollbackTerminologyRelease(db, config, ver, { actor: 'cli:manage-terms' });
        if (!res.ok) {
          console.error(`Error [${res.code}]: ${res.error}`);
          process.exit(1);
        }
        if (flags.json) console.log(JSON.stringify(res, null, 2));
        else console.log(`Rolled back from v${res.fromVersion} to v${res.toVersion} (sha256=${res.release.checksumSha256.slice(0, 16)}).`);
        return;
      }

      default:
        console.error(`Unknown command: "${command}"`);
        printUsage();
        process.exit(1);
    }
  } finally {
    db.close();
  }
}

try {
  main();
} catch (err) {
  console.error(`Fatal error: ${err?.message || err}`);
  process.exit(1);
}
