#!/usr/bin/env node
/**
 * OOSAI-Lite Release & Container Build Retention Manager
 * Enforces a strict "keep only last N builds" policy (default: 3) across:
 *   1. GitHub Container Registry (GHCR) package versions — multi-arch OCI index aware!
 *      Inspects each kept tagged version's OCI manifest index and protects all referenced
 *      child platform manifests (amd64/arm64) before deleting older tagged & orphaned untagged versions.
 *      Fail-safe: if OCI manifest inspection fails for any kept build, untagged pruning is skipped.
 *   2. GitHub Releases & automated build git tags (`vX.Y.Z-build.N` / `build-N`)
 *   3. GitHub Actions release artifacts (`oosai-lite-release-*`)
 *
 * Pure Node 24 ESM (zero external npm dependencies).
 *
 * Usage:
 *   GITHUB_TOKEN=... node scripts/prune-releases.mjs \
 *     --repo SureshKViswanathan/oosai-lite \
 *     --package oosai-lite \
 *     --keep 3 [--dry-run] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_KEEP_BUILDS = 3;
export const DEFAULT_BUILD_TAG_RE = /^(?:v?\d+\.\d+\.\d+(?:-[0-9a-z.-]+)?-build\.\d+|build-\d+)$/i;

function parseTimestampMs(raw) {
  const ms = Date.parse(String(raw || ''));
  return Number.isFinite(ms) ? ms : 0;
}

function assertValidKeep(keep) {
  const n = Number(keep);
  if (!Number.isInteger(n) || n < 1 || n > 100) {
    throw new Error(`Invalid keep count "${keep}": must be an integer between 1 and 100`);
  }
  return n;
}

/**
 * Plans GHCR container version retention with multi-arch child-digest protection.
 */
export function planGhcrPruning(
  versions,
  {
    keep = DEFAULT_KEEP_BUILDS,
    protectedTags = ['latest', 'release'],
    protectedChildDigests = new Set(),
    allowUntaggedPrune = false,
  } = {}
) {
  const keepCount = assertValidKeep(keep);
  const protectedTagSet = new Set(protectedTags.map((t) => String(t).toLowerCase()));
  const list = Array.isArray(versions) ? versions : [];

  const tagged = [];
  const untagged = [];
  for (const v of list) {
    const tags = Array.isArray(v?.metadata?.container?.tags)
      ? v.metadata.container.tags.map((t) => String(t).trim()).filter(Boolean)
      : [];
    if (tags.length > 0) {
      tagged.push({ ...v, _tags: tags });
    } else {
      untagged.push({ ...v, _tags: [] });
    }
  }

  // Sort newest-first by created_at (immutable build creation time), tie-break by numeric id desc
  const sortNewestFirst = (a, b) => {
    const dt = parseTimestampMs(b.created_at) - parseTimestampMs(a.created_at);
    if (dt !== 0) return dt;
    return Number(b.id || 0) - Number(a.id || 0);
  };

  tagged.sort(sortNewestFirst);
  untagged.sort(sortNewestFirst);

  const keptIds = new Set();
  const keptTagged = [];

  // 1. Always protect versions carrying floating release tags (`latest`, `release`)
  for (const v of tagged) {
    if (v._tags.some((t) => protectedTagSet.has(t.toLowerCase()))) {
      if (!keptIds.has(v.id)) {
        keptIds.add(v.id);
        keptTagged.push(v);
      }
    }
  }

  // 2. Fill remaining slots up to keepCount from newest tagged builds
  for (const v of tagged) {
    if (keptTagged.length >= keepCount) break;
    if (!keptIds.has(v.id)) {
      keptIds.add(v.id);
      keptTagged.push(v);
    }
  }

  keptTagged.sort(sortNewestFirst);

  const deleteTagged = tagged.filter((v) => !keptIds.has(v.id));

  const protectedDigestSet = new Set(
    [...(protectedChildDigests || []), ...keptTagged.map((v) => v.name)].filter(Boolean)
  );

  const keptUntagged = [];
  const deleteUntagged = [];
  for (const v of untagged) {
    if (!allowUntaggedPrune || protectedDigestSet.has(v.name)) {
      keptUntagged.push(v);
    } else {
      deleteUntagged.push(v);
    }
  }

  return {
    keep: keepCount,
    keptTagged,
    deleteTagged,
    keptUntagged,
    deleteUntagged,
    untaggedPruneEnabled: Boolean(allowUntaggedPrune),
  };
}

/**
 * Plans GitHub Release and automated build-tag retention.
 */
export function planReleasePruning(
  releases,
  {
    keep = DEFAULT_KEEP_BUILDS,
    buildTagRegex = DEFAULT_BUILD_TAG_RE,
    pruneAllDeletedReleaseTags = false,
  } = {}
) {
  const keepCount = assertValidKeep(keep);
  const list = Array.isArray(releases) ? releases : [];

  const drafts = list.filter((r) => Boolean(r?.draft));
  const published = list
    .filter((r) => !r?.draft)
    .slice()
    .sort((a, b) => {
      const dt =
        parseTimestampMs(b.published_at || b.created_at) -
        parseTimestampMs(a.published_at || a.created_at);
      if (dt !== 0) return dt;
      return Number(b.id || 0) - Number(a.id || 0);
    });

  const keptReleases = published.slice(0, keepCount);
  const deleteReleases = published.slice(keepCount);

  const keptTagNames = new Set(
    [...keptReleases, ...drafts].map((r) => String(r?.tag_name || '')).filter(Boolean)
  );

  const deleteTags = [];
  for (const rel of deleteReleases) {
    const tag = String(rel?.tag_name || '').trim();
    if (!tag || keptTagNames.has(tag)) continue;
    if (pruneAllDeletedReleaseTags || buildTagRegex.test(tag)) {
      deleteTags.push(tag);
    }
  }

  return {
    keep: keepCount,
    drafts,
    keptReleases,
    deleteReleases,
    deleteTags,
  };
}

/**
 * Plans GitHub Actions workflow artifact retention.
 */
export function planArtifactPruning(
  artifacts,
  { keep = DEFAULT_KEEP_BUILDS, namePrefix = 'oosai-lite-release-' } = {}
) {
  const keepCount = assertValidKeep(keep);
  const list = Array.isArray(artifacts) ? artifacts : [];

  const matching = list
    .filter((a) => !a?.expired)
    .filter((a) => !namePrefix || String(a?.name || '').startsWith(namePrefix))
    .slice()
    .sort((a, b) => {
      const dt = parseTimestampMs(b.created_at) - parseTimestampMs(a.created_at);
      if (dt !== 0) return dt;
      return Number(b.id || 0) - Number(a.id || 0);
    });

  return {
    keep: keepCount,
    keptArtifacts: matching.slice(0, keepCount),
    deleteArtifacts: matching.slice(keepCount),
  };
}

// ============================================================================
// Live GitHub REST + GHCR OCI Registry API Execution
// ============================================================================

async function githubRequest(token, apiPath, { method = 'GET', allow404 = false } = {}) {
  const url = apiPath.startsWith('http') ? apiPath : `https://api.github.com${apiPath}`;
  const res = await fetch(url, {
    method,
    headers: {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${token}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'oosai-lite-release-pruner',
    },
  });
  if (allow404 && res.status === 404) {
    return { status: 404, data: null };
  }
  if (res.status === 204) {
    return { status: 204, data: null };
  }
  const text = await res.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = text;
  }
  if (!res.ok) {
    const msg = typeof data === 'object' && data?.message ? data.message : text.slice(0, 300);
    const err = new Error(`GitHub API ${method} ${apiPath} failed (${res.status}): ${msg}`);
    err.status = res.status;
    throw err;
  }
  return { status: res.status, data };
}

async function githubListPaginated(token, apiPath, { extractArray = null, allow404 = false, maxPages = 10 } = {}) {
  const results = [];
  for (let page = 1; page <= maxPages; page++) {
    const sep = apiPath.includes('?') ? '&' : '?';
    const { status, data } = await githubRequest(token, `${apiPath}${sep}per_page=100&page=${page}`, { allow404 });
    if (status === 404) return null;
    const chunk = extractArray ? extractArray(data) : data;
    if (!Array.isArray(chunk) || chunk.length === 0) break;
    results.push(...chunk);
    if (chunk.length < 100) break;
  }
  return results;
}

async function fetchGhcrRegistryToken(token, owner, pkg) {
  const scope = `repository:${owner.toLowerCase()}/${pkg.toLowerCase()}:pull`;
  const basic = Buffer.from(`x-access-token:${token}`, 'utf8').toString('base64');
  const res = await fetch(`https://ghcr.io/token?scope=${encodeURIComponent(scope)}`, {
    headers: {
      Authorization: `Basic ${basic}`,
      Accept: 'application/json',
    },
  });
  if (!res.ok) {
    throw new Error(`GHCR token exchange failed (${res.status})`);
  }
  const body = await res.json();
  if (!body?.token) {
    throw new Error('GHCR token response missing token field');
  }
  return body.token;
}

async function collectProtectedChildDigests(token, owner, pkg, keptTaggedVersions) {
  const protectedDigests = new Set();
  if (!keptTaggedVersions || keptTaggedVersions.length === 0) {
    return { ok: true, protectedDigests };
  }

  let regToken;
  try {
    regToken = await fetchGhcrRegistryToken(token, owner, pkg);
  } catch (err) {
    console.warn(`[prune] WARNING: ${err.message}; skipping untagged GHCR manifest cleanup to protect multi-arch builds.`);
    return { ok: false, protectedDigests };
  }

  const acceptHeader = [
    'application/vnd.oci.image.index.v1+json',
    'application/vnd.docker.distribution.manifest.list.v2+json',
    'application/vnd.oci.image.manifest.v1+json',
    'application/vnd.docker.distribution.manifest.v2+json',
  ].join(', ');

  for (const version of keptTaggedVersions) {
    const digest = String(version?.name || '').trim();
    if (!digest) continue;
    protectedDigests.add(digest);
    const url = `https://ghcr.io/v2/${owner.toLowerCase()}/${pkg.toLowerCase()}/manifests/${encodeURIComponent(digest)}`;
    try {
      const res = await fetch(url, {
        headers: {
          Authorization: `Bearer ${regToken}`,
          Accept: acceptHeader,
        },
      });
      if (!res.ok) {
        console.warn(
          `[prune] WARNING: Could not inspect OCI manifest ${digest} (HTTP ${res.status}); skipping untagged cleanup.`
        );
        return { ok: false, protectedDigests };
      }
      const manifest = await res.json();
      if (Array.isArray(manifest?.manifests)) {
        for (const child of manifest.manifests) {
          if (child?.digest) protectedDigests.add(String(child.digest));
        }
      }
    } catch (err) {
      console.warn(
        `[prune] WARNING: Error inspecting OCI manifest ${digest}: ${err.message}; skipping untagged cleanup.`
      );
      return { ok: false, protectedDigests };
    }
  }

  return { ok: true, protectedDigests };
}

export async function runPrune(opts = {}) {
  const keep = assertValidKeep(opts.keep ?? DEFAULT_KEEP_BUILDS);
  const dryRun = Boolean(opts.dryRun);
  const token = String(opts.token || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
  const repoFull = String(opts.repo || process.env.GITHUB_REPOSITORY || '').trim();
  const [owner, repo] = repoFull.split('/');

  if (!owner || !repo) {
    throw new Error('Missing repository. Pass --repo <owner>/<repo> or set GITHUB_REPOSITORY.');
  }
  if (!token) {
    throw new Error('Missing GitHub token. Set GITHUB_TOKEN or GH_TOKEN.');
  }

  const pkg = String(opts.packageName || repo).trim();
  const summary = {
    repo: `${owner}/${repo}`,
    packageName: pkg,
    keep,
    dryRun,
    ghcr: { skipped: Boolean(opts.skipGhcr), kept: [], deletedTagged: [], deletedUntagged: [], warnings: [] },
    releases: { skipped: Boolean(opts.skipReleases), kept: [], deletedReleases: [], deletedTags: [] },
    artifacts: { skipped: Boolean(opts.skipArtifacts), kept: [], deletedArtifacts: [] },
  };

  // 1. GHCR Container Package Retention
  if (!opts.skipGhcr) {
    const ownerInfo = await githubRequest(token, `/users/${encodeURIComponent(owner)}`);
    const ownerSegment = ownerInfo.data?.type === 'Organization' ? 'orgs' : 'users';
    const basePkgPath = `/${ownerSegment}/${encodeURIComponent(owner)}/packages/container/${encodeURIComponent(pkg)}/versions`;

    let versions = null;
    try {
      versions = await githubListPaginated(token, basePkgPath, { allow404: true });
    } catch (err) {
      if (err.status === 403) {
        summary.ghcr.warnings.push(
          `403 accessing ${basePkgPath}. Ensure workflow has packages:write and container package is linked to ${owner}/${repo}.`
        );
      } else {
        throw err;
      }
    }

    if (versions === null) {
      summary.ghcr.warnings.push(`GHCR package "${pkg}" not found yet under ${owner}; nothing to prune.`);
    } else if (Array.isArray(versions)) {
      // First pass: find the kept tagged versions so we can inspect their OCI child digests
      const initialPlan = planGhcrPruning(versions, { keep, allowUntaggedPrune: false });
      const childCheck = await collectProtectedChildDigests(token, owner, pkg, initialPlan.keptTagged);
      const finalPlan = planGhcrPruning(versions, {
        keep,
        protectedChildDigests: childCheck.protectedDigests,
        allowUntaggedPrune: childCheck.ok,
      });

      summary.ghcr.kept = finalPlan.keptTagged.map((v) => ({
        id: v.id,
        digest: v.name,
        tags: v._tags,
        created_at: v.created_at,
      }));

      for (const v of finalPlan.deleteTagged) {
        if (!dryRun) {
          await githubRequest(token, `${basePkgPath}/${v.id}`, { method: 'DELETE', allow404: true });
        }
        summary.ghcr.deletedTagged.push({ id: v.id, digest: v.name, tags: v._tags, created_at: v.created_at });
      }

      for (const v of finalPlan.deleteUntagged) {
        if (!dryRun) {
          await githubRequest(token, `${basePkgPath}/${v.id}`, { method: 'DELETE', allow404: true });
        }
        summary.ghcr.deletedUntagged.push({ id: v.id, digest: v.name, created_at: v.created_at });
      }

      if (!childCheck.ok) {
        summary.ghcr.warnings.push('Untagged GHCR manifest cleanup skipped (fail-safe after OCI index lookup failure).');
      }
    }
  }

  // 2. GitHub Releases & Automated Build Tags Retention
  if (!opts.skipReleases) {
    const releases = await githubListPaginated(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases`
    );
    const relPlan = planReleasePruning(releases || [], {
      keep,
      pruneAllDeletedReleaseTags: Boolean(opts.pruneAllTags),
    });

    summary.releases.kept = relPlan.keptReleases.map((r) => ({
      id: r.id,
      tag_name: r.tag_name,
      published_at: r.published_at || r.created_at,
    }));

    for (const rel of relPlan.deleteReleases) {
      if (!dryRun) {
        await githubRequest(
          token,
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/releases/${rel.id}`,
          { method: 'DELETE', allow404: true }
        );
      }
      summary.releases.deletedReleases.push({ id: rel.id, tag_name: rel.tag_name });
    }

    for (const tag of relPlan.deleteTags) {
      if (!dryRun) {
        await githubRequest(
          token,
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/git/refs/tags/${encodeURIComponent(tag)}`,
          { method: 'DELETE', allow404: true }
        );
      }
      summary.releases.deletedTags.push(tag);
    }
  }

  // 3. GitHub Actions Artifacts Retention
  if (!opts.skipArtifacts) {
    const artifacts = await githubListPaginated(
      token,
      `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/artifacts`,
      { extractArray: (d) => d?.artifacts || [] }
    );
    const artPlan = planArtifactPruning(artifacts || [], {
      keep,
      namePrefix: opts.artifactPrefix ?? 'oosai-lite-release-',
    });
    summary.artifacts.kept = artPlan.keptArtifacts.map((a) => ({ id: a.id, name: a.name }));
    for (const art of artPlan.deleteArtifacts) {
      if (!dryRun) {
        await githubRequest(
          token,
          `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/actions/artifacts/${art.id}`,
          { method: 'DELETE', allow404: true }
        );
      }
      summary.artifacts.deletedArtifacts.push({ id: art.id, name: art.name });
    }
  }

  return summary;
}

function writeStepSummaryIfConfigured(summary) {
  const stepSummaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!stepSummaryPath) return;

  const lines = [
    `### Build Retention Summary (Keep Last ${summary.keep} Builds${summary.dryRun ? ' — DRY RUN' : ''})`,
    '',
    `- **GHCR Container Versions Kept (${summary.ghcr.kept.length})**: ${
      summary.ghcr.kept.map((v) => `\`${v.tags.join(', ')}\``).join(' | ') || 'none'
    }`,
    `- **GHCR Versions Pruned**: ${summary.ghcr.deletedTagged.length} older tagged build(s), ${summary.ghcr.deletedUntagged.length} orphaned untagged manifest(s)`,
    `- **GitHub Releases Kept (${summary.releases.kept.length})**: ${
      summary.releases.kept.map((r) => `\`${r.tag_name}\``).join(', ') || 'none'
    }`,
    `- **GitHub Releases Pruned**: ${summary.releases.deletedReleases.length} release(s), ${summary.releases.deletedTags.length} build tag(s)`,
    `- **Workflow Artifacts Pruned**: ${summary.artifacts.deletedArtifacts.length} artifact(s)`,
  ];
  if (summary.ghcr.warnings.length > 0) {
    lines.push(`- **Warnings**: ${summary.ghcr.warnings.join('; ')}`);
  }
  lines.push('');

  try {
    fs.appendFileSync(stepSummaryPath, lines.join('\n') + '\n', 'utf8');
  } catch {}
}

function parseCliArgs(argv) {
  const opts = {
    repo: process.env.GITHUB_REPOSITORY || '',
    packageName: '',
    keep: Number(process.env.KEEP_BUILDS || DEFAULT_KEEP_BUILDS),
    dryRun: false,
    json: false,
    skipGhcr: false,
    skipReleases: false,
    skipArtifacts: false,
    pruneAllTags: false,
    artifactPrefix: 'oosai-lite-release-',
  };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--help' || tok === '-h') {
      console.log(
        'Usage: node scripts/prune-releases.mjs --repo <owner/repo> [--package <name>] [--keep 3] [--dry-run] [--json]'
      );
      process.exit(0);
    } else if (tok === '--repo' && argv[i + 1]) {
      opts.repo = argv[++i];
    } else if (tok.startsWith('--repo=')) {
      opts.repo = tok.slice('--repo='.length);
    } else if (tok === '--package' && argv[i + 1]) {
      opts.packageName = argv[++i];
    } else if (tok.startsWith('--package=')) {
      opts.packageName = tok.slice('--package='.length);
    } else if (tok === '--keep' && argv[i + 1]) {
      opts.keep = Number(argv[++i]);
    } else if (tok.startsWith('--keep=')) {
      opts.keep = Number(tok.slice('--keep='.length));
    } else if (tok === '--dry-run') {
      opts.dryRun = true;
    } else if (tok === '--json') {
      opts.json = true;
    } else if (tok === '--skip-ghcr') {
      opts.skipGhcr = true;
    } else if (tok === '--skip-releases') {
      opts.skipReleases = true;
    } else if (tok === '--skip-artifacts') {
      opts.skipArtifacts = true;
    } else if (tok === '--prune-all-tags') {
      opts.pruneAllTags = true;
    }
  }
  return opts;
}

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const opts = parseCliArgs(process.argv.slice(2));
  runPrune(opts)
    .then((summary) => {
      writeStepSummaryIfConfigured(summary);
      if (opts.json) {
        console.log(JSON.stringify(summary, null, 2));
      } else {
        const prefix = summary.dryRun ? '[prune:dry-run]' : '[prune]';
        console.log(`${prefix} Repo=${summary.repo} Package=${summary.packageName} KeepLast=${summary.keep}`);
        console.log(
          `${prefix} GHCR kept=${summary.ghcr.kept.length}, deletedTagged=${summary.ghcr.deletedTagged.length}, deletedUntagged=${summary.ghcr.deletedUntagged.length}`
        );
        console.log(
          `${prefix} Releases kept=${summary.releases.kept.length}, deleted=${summary.releases.deletedReleases.length}, deletedTags=${summary.releases.deletedTags.length}`
        );
        console.log(
          `${prefix} Artifacts kept=${summary.artifacts.kept.length}, deleted=${summary.artifacts.deletedArtifacts.length}`
        );
        for (const w of summary.ghcr.warnings) {
          console.warn(`${prefix} WARNING: ${w}`);
        }
      }
    })
    .catch((err) => {
      console.error(`[prune] FAILED: ${err?.message || err}`);
      process.exit(1);
    });
}
