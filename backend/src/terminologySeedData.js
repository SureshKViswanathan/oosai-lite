/**
 * Curated Built-In Medical Specialty Terminology Packs, Routing Rules,
 * Default LASA Blocklist Seed, and Clinical Co-Occurrence Context Disambiguator Table.
 * Loads curated JSON packs from `backend/data/packs/*.json` cleanly at module load.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_LASA_PAIRS } from '../../shared/terminologyEngine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PACKS_DIR = path.resolve(__dirname, '../data/packs');

const BUILTIN_PACK_ORDER = [
  'general-medicine.json',
  'radiology.json',
  'cardiology.json',
  'obg.json',
  'orthopedics.json',
  'neurology.json',
  'indian-pharma.json',
];

function normalizePackEntry(raw, fallbackKey) {
  const packKey = String(raw?.packKey || fallbackKey || '').trim();
  const displayName = String(raw?.displayName || packKey).trim();
  const enabled = raw?.enabled === 0 || raw?.enabled === false ? 0 : 1;
  const source = String(raw?.source || 'builtin').trim() || 'builtin';
  const promptTerms = Array.isArray(raw?.promptTerms)
    ? raw.promptTerms.map((t) => String(t || '').trim()).filter(Boolean)
    : [];
  const exactRules = Array.isArray(raw?.exactRules)
    ? raw.exactRules
        .filter((r) => r && r.from && r.to)
        .map((r) => ({
          from: String(r.from).trim(),
          to: String(r.to).trim(),
          ...(r.entityType ? { entityType: String(r.entityType) } : {}),
          ...(r.code ? { code: String(r.code) } : {}),
          ...(r.codeSystem ? { codeSystem: String(r.codeSystem) } : {}),
        }))
    : [];
  const canonicalTerms = Array.isArray(raw?.canonicalTerms)
    ? raw.canonicalTerms
        .filter((c) => c && (typeof c === 'string' || c.term))
        .map((c) => {
          if (typeof c === 'string') return { term: c.trim(), hints: [] };
          return {
            term: String(c.term).trim(),
            hints: Array.isArray(c.hints) ? c.hints.map((h) => String(h || '').trim().toLowerCase()).filter(Boolean) : [],
            ...(c.entityType ? { entityType: String(c.entityType) } : {}),
            ...(c.code ? { code: String(c.code) } : {}),
            ...(c.codeSystem ? { codeSystem: String(c.codeSystem) } : {}),
          };
        })
    : [];

  return {
    packKey,
    displayName,
    enabled,
    source,
    ...(raw?.description ? { description: String(raw.description) } : {}),
    promptTerms,
    exactRules,
    canonicalTerms,
  };
}

export function loadBuiltinSpecialtyPacks(packsDir = PACKS_DIR) {
  if (!fs.existsSync(packsDir)) return [];
  const allJson = fs
    .readdirSync(packsDir, { withFileTypes: true })
    .filter((d) => d.isFile() && d.name.endsWith('.json') && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort();

  const orderedFiles = [
    ...BUILTIN_PACK_ORDER.filter((name) => allJson.includes(name)),
    ...allJson.filter((name) => !BUILTIN_PACK_ORDER.includes(name)),
  ];

  const packs = [];
  const seenKeys = new Set();
  for (const filename of orderedFiles) {
    const fullPath = path.join(packsDir, filename);
    const raw = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
    const normalized = normalizePackEntry(raw, path.basename(filename, '.json'));
    if (!normalized.packKey || seenKeys.has(normalized.packKey)) continue;
    seenKeys.add(normalized.packKey);
    packs.push(normalized);
  }
  return packs;
}

export const SEED_SPECIALTY_PACKS = [
  ...loadBuiltinSpecialtyPacks(),
  {
    packKey: 'hospital-masters',
    displayName: 'Hospital Masters',
    enabled: 1,
    source: 'master_harvest',
    promptTerms: [],
    exactRules: [],
    canonicalTerms: [],
  },
  {
    packKey: 'custom-hospital',
    displayName: 'Custom Hospital',
    enabled: 1,
    source: 'admin',
    promptTerms: [],
    exactRules: [],
    canonicalTerms: [],
  },
];

export const SEED_ROUTING_RULES = [
  { priority: 10, matchType: 'url_path', pattern: '/radiology', packKeys: ['radiology', 'hospital-masters'] },
  { priority: 15, matchType: 'domain', pattern: 'pacs.*', packKeys: ['radiology', 'hospital-masters'] },
  { priority: 16, matchType: 'domain', pattern: 'radiology.*', packKeys: ['radiology', 'hospital-masters'] },
  { priority: 20, matchType: 'workstation_prefix', pattern: 'RAD-*', packKeys: ['radiology', 'hospital-masters'] },
  { priority: 30, matchType: 'url_path', pattern: '/cardiology', packKeys: ['cardiology', 'indian-pharma', 'hospital-masters'] },
  { priority: 35, matchType: 'workstation_prefix', pattern: 'CARD-*', packKeys: ['cardiology', 'indian-pharma', 'hospital-masters'] },
  { priority: 40, matchType: 'url_path', pattern: '/obg', packKeys: ['obg', 'indian-pharma', 'hospital-masters'] },
  { priority: 45, matchType: 'workstation_prefix', pattern: 'OBG-*', packKeys: ['obg', 'indian-pharma', 'hospital-masters'] },
  { priority: 50, matchType: 'url_path', pattern: '/orthopedics', packKeys: ['orthopedics', 'indian-pharma', 'hospital-masters'] },
  { priority: 55, matchType: 'workstation_prefix', pattern: 'ORTHO-*', packKeys: ['orthopedics', 'indian-pharma', 'hospital-masters'] },
  { priority: 60, matchType: 'url_path', pattern: '/neurology', packKeys: ['neurology', 'indian-pharma', 'hospital-masters'] },
  { priority: 65, matchType: 'workstation_prefix', pattern: 'NEURO-*', packKeys: ['neurology', 'indian-pharma', 'hospital-masters'] },
  { priority: 70, matchType: 'url_path', pattern: '/pharmacy', packKeys: ['indian-pharma', 'general-medicine', 'hospital-masters'] },
  { priority: 100, matchType: 'url_path', pattern: '/', packKeys: ['general-medicine', 'indian-pharma', 'hospital-masters'] },
];

export const SEED_LASA_BLOCKLIST = DEFAULT_LASA_PAIRS.map(([from, to]) => ({ from, to }));

/**
 * Server-side CPU clinical co-occurrence disambiguation rules (Phase 3 `SERVER_TEXT` CPU Refiner).
 * - `mode: 'boost_auto'` boosts a homophone/mis-hearing past auto-apply ONLY when strong clinical
 *   context tokens appear within the surrounding text window.
 * - `mode: 'suggest_disambiguate'` resolves ambiguous clinical acronyms (like "MS", "PE") into
 *   non-intrusive suggestions without silently overwriting doctor shorthand.
 */
export const SERVER_CONTEXT_DISAMBIGUATORS = [
  {
    spoken: 'plural',
    replacement: 'pleural',
    mode: 'boost_auto',
    minContextHits: 1,
    confidence: 0.96,
    specialtyPacks: ['radiology', 'general-medicine', 'cardiology'],
    contextTokens: [
      'lungs', 'lung', 'thorax', 'thoracic', 'chest', 'effusion', 'effusions',
      'bilateral', 'unilateral', 'costophrenic', 'hemithorax', 'space', 'cavity',
      'thickening', 'basal', 'base', 'fluid', 'pneumothorax', 'pulmonary',
    ],
  },
  {
    spoken: 'ilium',
    replacement: 'ileum',
    mode: 'suggest_lasa',
    minContextHits: 1,
    confidence: 0.86,
    specialtyPacks: ['radiology', 'general-medicine'],
    contextTokens: ['bowel', 'terminal', 'intestine', 'intestinal', 'loop', 'crohn', 'ileocecal', 'abdomen'],
  },
  {
    spoken: 'ileum',
    replacement: 'ilium',
    mode: 'suggest_lasa',
    minContextHits: 1,
    confidence: 0.86,
    specialtyPacks: ['radiology', 'orthopedics'],
    contextTokens: ['fracture', 'bone', 'pelvic', 'crest', 'wing', 'acetabulum', 'sacrum', 'sacroiliac'],
  },
  {
    spoken: 'MS',
    caseSensitiveToken: true,
    replacement: 'mitral stenosis',
    mode: 'suggest_disambiguate',
    minContextHits: 1,
    confidence: 0.85,
    specialtyPacks: ['cardiology', 'general-medicine'],
    contextTokens: ['valve', 'mitral', 'echo', 'echocardiogram', 'murmur', 'diastolic', 'atrium', 'atrial', 'cardiac', 'rheumatic'],
  },
  {
    spoken: 'MS',
    caseSensitiveToken: true,
    replacement: 'multiple sclerosis',
    mode: 'suggest_disambiguate',
    minContextHits: 1,
    confidence: 0.85,
    specialtyPacks: ['neurology', 'radiology', 'general-medicine'],
    contextTokens: ['lesions', 'white', 'matter', 'mri', 'demyelinating', 'plaques', 'optic', 'neuritis', 'periventricular', 'spine'],
  },
  {
    spoken: 'PE',
    caseSensitiveToken: true,
    replacement: 'pulmonary embolism',
    mode: 'suggest_disambiguate',
    minContextHits: 1,
    confidence: 0.84,
    specialtyPacks: ['radiology', 'cardiology', 'general-medicine'],
    contextTokens: ['ctpa', 'embolism', 'filling', 'defect', 'pulmonary', 'artery', 'd-dimer', 'dyspnea', 'thrombus', 'anticoagulation'],
  },
];
