#!/usr/bin/env node
/**
 * OOSAI-Lite Release Branch Sync Utility
 * Creates or fast-forwards the designated release branch (`release` or `release/*`)
 * to the verified commit SHA after container build & smoke-test pass in GitHub Actions.
 *
 * Uses GitHub REST API with GITHUB_TOKEN (never force-pushes; never triggers recursive push runs).
 * Pure Node 24 ESM (zero external npm dependencies).
 *
 * Usage:
 *   GITHUB_TOKEN=... node scripts/sync-release-branch.mjs \
 *     --repo SureshKViswanathan/oosai-lite \
 *     --branch release \
 *     --sha <40-hex-commit-sha> [--dry-run] [--json]
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SHA_RE = /^[0-9a-f]{40}$/i;
const SAFE_BRANCH_RE = /^release(?:\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)?$/;

export function validateReleaseBranchName(rawBranch) {
  const branch = String(rawBranch || '').trim();
  if (!branch) {
    throw new Error('Release branch name cannot be empty');
  }
  if (branch.length > 100) {
    throw new Error(`Release branch name too long (${branch.length} > 100): "${branch}"`);
  }
  if (
    !SAFE_BRANCH_RE.test(branch) ||
    branch.includes('..') ||
    branch.includes('/.') ||
    branch.endsWith('.') ||
    branch.endsWith('.lock')
  ) {
    throw new Error(
      `Invalid release branch "${branch}": must be "release" or "release/<name>" with safe git ref characters`
    );
  }
  return branch;
}

function encodeRefSegments(refName) {
  return refName
    .split('/')
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

async function githubJson(fetchImpl, token, apiPath, { method = 'GET', body = null, allow404 = false } = {}) {
  const url = `https://api.github.com${apiPath}`;
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'oosai-lite-release-branch-sync',
  };
  const init = { method, headers };
  if (body !== null) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetchImpl(url, init);
  if (allow404 && res.status === 404) {
    return { status: 404, data: null };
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
    err.body = data;
    throw err;
  }
  return { status: res.status, data };
}

export async function syncReleaseBranch(opts = {}) {
  const repoFull = String(opts.repo || process.env.GITHUB_REPOSITORY || '').trim();
  const [owner, repo] = repoFull.split('/');
  if (!owner || !repo) {
    throw new Error('Missing repository. Pass --repo <owner>/<repo> or set GITHUB_REPOSITORY.');
  }

  const token = String(opts.token || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || '').trim();
  if (!token) {
    throw new Error('Missing GitHub token. Set GITHUB_TOKEN or GH_TOKEN.');
  }

  const branch = validateReleaseBranchName(opts.branch || 'release');
  const sha = String(opts.sha || process.env.GITHUB_SHA || '').trim();
  if (!SHA_RE.test(sha)) {
    throw new Error(`Invalid commit SHA "${sha}": expected 40-character hexadecimal git SHA`);
  }

  const dryRun = Boolean(opts.dryRun);
  const fetchImpl = opts.fetchImpl || fetch;
  const repoBase = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const encodedBranch = encodeRefSegments(branch);
  const refGetPath = `${repoBase}/git/ref/heads/${encodedBranch}`;

  const existing = await githubJson(fetchImpl, token, refGetPath, { allow404: true });
  if (existing.status === 404) {
    if (!dryRun) {
      await githubJson(fetchImpl, token, `${repoBase}/git/refs`, {
        method: 'POST',
        body: { ref: `refs/heads/${branch}`, sha },
      });
    }
    return {
      repo: `${owner}/${repo}`,
      branch,
      sha,
      previousSha: null,
      action: 'created',
      dryRun,
    };
  }

  const previousSha = String(existing.data?.object?.sha || '').trim();
  if (previousSha.toLowerCase() === sha.toLowerCase()) {
    return {
      repo: `${owner}/${repo}`,
      branch,
      sha,
      previousSha,
      action: 'unchanged',
      dryRun,
    };
  }

  if (!dryRun) {
    try {
      await githubJson(fetchImpl, token, `${repoBase}/git/refs/heads/${encodedBranch}`, {
        method: 'PATCH',
        body: { sha, force: false },
      });
    } catch (err) {
      if (err.status === 422) {
        throw new Error(
          `Cannot fast-forward "${branch}" from ${previousSha.slice(0, 7)} to ${sha.slice(0, 7)}: branch has diverged. Merge "${branch}" into your source branch first.`
        );
      }
      throw err;
    }
  }

  return {
    repo: `${owner}/${repo}`,
    branch,
    sha,
    previousSha,
    action: 'updated',
    dryRun,
  };
}

function writeStepSummaryIfConfigured(result) {
  const stepSummaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!stepSummaryPath) return;
  const line =
    result.action === 'created'
      ? `- **Release Branch**: Created \`${result.branch}\` at \`${result.sha.slice(0, 7)}\``
      : result.action === 'updated'
        ? `- **Release Branch**: Fast-forwarded \`${result.branch}\` (\`${String(result.previousSha).slice(0, 7)}\` -> \`${result.sha.slice(0, 7)}\`)`
        : `- **Release Branch**: \`${result.branch}\` already at \`${result.sha.slice(0, 7)}\``;
  try {
    fs.appendFileSync(stepSummaryPath, line + '\n', 'utf8');
  } catch {}
}

function parseCliArgs(argv) {
  const opts = {
    repo: process.env.GITHUB_REPOSITORY || '',
    branch: 'release',
    sha: process.env.GITHUB_SHA || '',
    dryRun: false,
    json: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === '--help' || tok === '-h') {
      console.log(
        'Usage: node scripts/sync-release-branch.mjs --repo <owner/repo> --branch <release|release/*> --sha <sha> [--dry-run] [--json]'
      );
      process.exit(0);
    } else if (tok === '--repo' && argv[i + 1]) {
      opts.repo = argv[++i];
    } else if (tok.startsWith('--repo=')) {
      opts.repo = tok.slice('--repo='.length);
    } else if (tok === '--branch' && argv[i + 1]) {
      opts.branch = argv[++i];
    } else if (tok.startsWith('--branch=')) {
      opts.branch = tok.slice('--branch='.length);
    } else if (tok === '--sha' && argv[i + 1]) {
      opts.sha = argv[++i];
    } else if (tok.startsWith('--sha=')) {
      opts.sha = tok.slice('--sha='.length);
    } else if (tok === '--dry-run') {
      opts.dryRun = true;
    } else if (tok === '--json') {
      opts.json = true;
    }
  }
  return opts;
}

const __filename = fileURLToPath(import.meta.url);
if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  const opts = parseCliArgs(process.argv.slice(2));
  syncReleaseBranch(opts)
    .then((result) => {
      writeStepSummaryIfConfigured(result);
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        const prefix = result.dryRun ? '[release-branch:dry-run]' : '[release-branch]';
        console.log(
          `${prefix} ${result.action} branch=${result.branch} sha=${result.sha.slice(0, 7)}` +
            (result.previousSha ? ` previous=${result.previousSha.slice(0, 7)}` : '')
        );
      }
    })
    .catch((err) => {
      console.error(`[release-branch] FAILED: ${err?.message || err}`);
      process.exit(1);
    });
}
