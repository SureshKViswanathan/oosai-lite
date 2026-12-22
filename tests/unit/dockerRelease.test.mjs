import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_KEEP_BUILDS,
  planGhcrPruning,
  planReleasePruning,
  planArtifactPruning,
} from '../../scripts/prune-releases.mjs';
import {
  validateReleaseBranchName,
  syncReleaseBranch,
} from '../../scripts/sync-release-branch.mjs';
import { loadConfig, validateServerConfig } from '../../backend/src/config.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');

describe('Release Retention Planner (scripts/prune-releases.mjs)', () => {
  it('keeps up to 3 builds without deleting anything when <= 3 builds exist', () => {
    assert.equal(DEFAULT_KEEP_BUILDS, 3);
    const versions = [
      { id: 101, name: 'sha256:aaa', created_at: '2026-12-20T01:00:00Z', metadata: { container: { tags: ['v1.2.0-build.1'] } } },
      { id: 102, name: 'sha256:bbb', created_at: '2026-12-21T01:00:00Z', metadata: { container: { tags: ['v1.2.0-build.2', 'latest', 'release'] } } },
    ];
    const plan = planGhcrPruning(versions, { keep: 3, allowUntaggedPrune: true });
    assert.equal(plan.keptTagged.length, 2);
    assert.equal(plan.deleteTagged.length, 0);
    assert.equal(plan.deleteUntagged.length, 0);

    const emptyPlan = planGhcrPruning([], { keep: 3, allowUntaggedPrune: true });
    assert.deepEqual(emptyPlan.keptTagged, []);
    assert.deepEqual(emptyPlan.deleteTagged, []);
  });

  it('retains newest 3 multi-arch GHCR builds, protects their child digests, and prunes older builds & orphaned children', () => {
    const versions = [
      // Build 1 (oldest -> should be deleted along with its amd64 & arm64 child manifests)
      { id: 1, name: 'sha256:idx1', created_at: '2026-12-01T00:00:00Z', metadata: { container: { tags: ['v1.2.0-build.1', 'build-1'] } } },
      { id: 2, name: 'sha256:idx1-amd64', created_at: '2026-12-01T00:00:00Z', metadata: { container: { tags: [] } } },
      { id: 3, name: 'sha256:idx1-arm64', created_at: '2026-12-01T00:00:00Z', metadata: { container: { tags: [] } } },
      // Build 2 (2nd oldest -> should be deleted)
      { id: 4, name: 'sha256:idx2', created_at: '2026-12-02T00:00:00Z', metadata: { container: { tags: ['v1.2.0-build.2', 'build-2'] } } },
      { id: 5, name: 'sha256:idx2-amd64', created_at: '2026-12-02T00:00:00Z', metadata: { container: { tags: [] } } },
      // Build 3 (kept)
      { id: 6, name: 'sha256:idx3', created_at: '2026-12-03T00:00:00Z', metadata: { container: { tags: ['v1.2.0-build.3', 'build-3'] } } },
      { id: 7, name: 'sha256:idx3-amd64', created_at: '2026-12-03T00:00:00Z', metadata: { container: { tags: [] } } },
      // Build 4 (kept)
      { id: 8, name: 'sha256:idx4', created_at: '2026-12-04T00:00:00Z', metadata: { container: { tags: ['v1.2.0-build.4', 'build-4'] } } },
      { id: 9, name: 'sha256:idx4-arm64', created_at: '2026-12-04T00:00:00Z', metadata: { container: { tags: [] } } },
      // Build 5 (newest + latest/release -> kept)
      { id: 10, name: 'sha256:idx5', created_at: '2026-12-05T00:00:00Z', metadata: { container: { tags: ['v1.2.0-build.5', 'build-5', 'latest', 'release'] } } },
      { id: 11, name: 'sha256:idx5-amd64', created_at: '2026-12-05T00:00:00Z', metadata: { container: { tags: [] } } },
      { id: 12, name: 'sha256:idx5-arm64', created_at: '2026-12-05T00:00:00Z', metadata: { container: { tags: [] } } },
    ];

    const protectedChildDigests = new Set([
      'sha256:idx3-amd64',
      'sha256:idx4-arm64',
      'sha256:idx5-amd64',
      'sha256:idx5-arm64',
    ]);

    const plan = planGhcrPruning(versions, {
      keep: 3,
      protectedChildDigests,
      allowUntaggedPrune: true,
    });

    assert.deepEqual(
      plan.keptTagged.map((v) => v.name),
      ['sha256:idx5', 'sha256:idx4', 'sha256:idx3']
    );
    assert.deepEqual(
      plan.deleteTagged.map((v) => v.name),
      ['sha256:idx2', 'sha256:idx1']
    );
    assert.deepEqual(
      plan.deleteUntagged.map((v) => v.name).sort(),
      ['sha256:idx1-amd64', 'sha256:idx1-arm64', 'sha256:idx2-amd64']
    );
    assert.deepEqual(
      plan.keptUntagged.map((v) => v.name).sort(),
      ['sha256:idx3-amd64', 'sha256:idx4-arm64', 'sha256:idx5-amd64', 'sha256:idx5-arm64']
    );

    // Fail-safe: when allowUntaggedPrune is false (OCI manifest lookup failed), NEVER delete untagged manifests
    const failSafePlan = planGhcrPruning(versions, {
      keep: 3,
      allowUntaggedPrune: false,
    });
    assert.equal(failSafePlan.deleteTagged.length, 2);
    assert.equal(failSafePlan.deleteUntagged.length, 0);
    assert.equal(failSafePlan.keptUntagged.length, 7);
  });

  it('always protects floating latest/release tags and rejects invalid keep bounds', () => {
    const versions = [
      { id: 1, name: 'sha256:v1', created_at: '2026-12-01T00:00:00Z', metadata: { container: { tags: ['latest'] } } },
      { id: 2, name: 'sha256:v2', created_at: '2026-12-02T00:00:00Z', metadata: { container: { tags: ['build-2'] } } },
      { id: 3, name: 'sha256:v3', created_at: '2026-12-03T00:00:00Z', metadata: { container: { tags: ['build-3'] } } },
      { id: 4, name: 'sha256:v4', created_at: '2026-12-04T00:00:00Z', metadata: { container: { tags: ['build-4'] } } },
    ];
    const plan = planGhcrPruning(versions, { keep: 3 });
    assert.ok(plan.keptTagged.some((v) => v.name === 'sha256:v1'), 'latest tag must remain protected');
    assert.deepEqual(
      plan.deleteTagged.map((v) => v.name),
      ['sha256:v2']
    );

    for (const badKeep of [0, -1, 1.5, NaN, 'abc', 101]) {
      assert.throws(() => planGhcrPruning(versions, { keep: badKeep }), /Invalid keep count/);
      assert.throws(() => planReleasePruning([], { keep: badKeep }), /Invalid keep count/);
      assert.throws(() => planArtifactPruning([], { keep: badKeep }), /Invalid keep count/);
    }
  });

  it('prunes GitHub Releases beyond last 3, deletes automated build tags (including prereleases), and preserves drafts & manual tags', () => {
    const releases = [
      { id: 10, tag_name: 'v1.0.0', draft: false, published_at: '2026-12-01T00:00:00Z' },
      { id: 11, tag_name: 'v1.2.0-build.1', draft: false, published_at: '2026-12-02T00:00:00Z' },
      { id: 12, tag_name: 'v1.2.0-rc.1-build.2', draft: false, published_at: '2026-12-03T00:00:00Z' },
      { id: 13, tag_name: 'v1.2.0-build.3', draft: false, published_at: '2026-12-04T00:00:00Z' },
      { id: 14, tag_name: 'v1.2.0-build.4', draft: false, published_at: '2026-12-05T00:00:00Z' },
      { id: 15, tag_name: 'v1.2.0-build.5', draft: false, published_at: '2026-12-06T00:00:00Z' },
      { id: 16, tag_name: 'v1.3.0-draft', draft: true, created_at: '2026-12-07T00:00:00Z' },
    ];

    const plan = planReleasePruning(releases, { keep: 3 });
    assert.deepEqual(
      plan.keptReleases.map((r) => r.tag_name),
      ['v1.2.0-build.5', 'v1.2.0-build.4', 'v1.2.0-build.3']
    );
    assert.deepEqual(
      plan.deleteReleases.map((r) => r.tag_name),
      ['v1.2.0-rc.1-build.2', 'v1.2.0-build.1', 'v1.0.0']
    );
    // Manual semantic tag v1.0.0 preserved by default; automated build tags scheduled for cleanup
    assert.deepEqual(plan.deleteTags, ['v1.2.0-rc.1-build.2', 'v1.2.0-build.1']);
    assert.equal(plan.drafts.length, 1);
  });

  it('prunes workflow release artifacts beyond last 3 while ignoring expired & unrelated artifacts', () => {
    const artifacts = [
      { id: 1, name: 'oosai-lite-release-v1.2.0-build.1', expired: false, created_at: '2026-12-01T00:00:00Z' },
      { id: 2, name: 'oosai-lite-release-v1.2.0-build.2', expired: false, created_at: '2026-12-02T00:00:00Z' },
      { id: 3, name: 'oosai-lite-release-v1.2.0-build.3', expired: false, created_at: '2026-12-03T00:00:00Z' },
      { id: 4, name: 'oosai-lite-release-v1.2.0-build.4', expired: false, created_at: '2026-12-04T00:00:00Z' },
      { id: 5, name: 'oosai-lite-release-v1.2.0-build.0', expired: true, created_at: '2026-11-01T00:00:00Z' },
      { id: 6, name: 'other-ci-report', expired: false, created_at: '2026-12-01T00:00:00Z' },
    ];

    const plan = planArtifactPruning(artifacts, { keep: 3 });
    assert.deepEqual(
      plan.keptArtifacts.map((a) => a.name),
      [
        'oosai-lite-release-v1.2.0-build.4',
        'oosai-lite-release-v1.2.0-build.3',
        'oosai-lite-release-v1.2.0-build.2',
      ]
    );
    assert.deepEqual(
      plan.deleteArtifacts.map((a) => a.name),
      ['oosai-lite-release-v1.2.0-build.1']
    );
  });
});

describe('Docker, Compose & GitHub Actions Release Configuration Invariants', () => {
  it('hardens Dockerfile with multi-stage Node 24 build, non-root user, OCI source label, healthcheck, zero runtime node_modules & zero anonymous VOLUME leaks', () => {
    const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
    assert.match(dockerfile, /FROM --platform=\$BUILDPLATFORM node:24-bookworm-slim AS ext-builder/);
    assert.match(dockerfile, /FROM node:24-bookworm-slim AS runtime/);
    assert.match(dockerfile, /org\.opencontainers\.image\.source="https:\/\/github\.com\/SureshKViswanathan\/oosai-lite"/);
    assert.match(dockerfile, /^USER node$/m);
    assert.match(dockerfile, /HEALTHCHECK/);
    assert.match(dockerfile, /\/api\/v1\/health/);
    assert.match(dockerfile, /COPY backend\/data\/packs \.\/backend\/data\/packs/);
    assert.match(dockerfile, /COPY --from=ext-builder \/out\/extensions \.\/extensions/);
    assert.equal(/^\s*VOLUME\b/m.test(dockerfile), false, 'Dockerfile must not declare VOLUME (leaks anonymous volumes on model-init)');
    const runtimeStage = dockerfile.split('AS runtime')[1] || '';
    assert.equal(runtimeStage.includes('node_modules'), false, 'Runtime stage must not copy node_modules');
  });

  it('keeps docker-compose.yml self-contained for target server with non-overlapping volumes, no hardcoded container_name & hardened runtime', () => {
    const compose = fs.readFileSync(path.join(ROOT, 'docker-compose.yml'), 'utf8');
    assert.match(compose, /image:\s+ghcr\.io\/sureshkviswanathan\/oosai-lite:\$\{OOSAI_IMAGE_TAG:-latest\}/);
    assert.match(compose, /read_only:\s+true/);
    assert.match(compose, /no-new-privileges:true/);
    assert.match(compose, /-\s+ALL/);
    assert.match(compose, /OOSAI_SEED_DEMO:\s+"0"/);
    assert.match(compose, /OOSAI_JWT_SECRET:\s+\$\{OOSAI_JWT_SECRET:\?/);
    assert.match(compose, /OOSAI_ENROLLMENT_KEY:\s+\$\{OOSAI_ENROLLMENT_KEY:\?/);
    assert.match(compose, /oosai_data:\/var\/lib\/oosai-lite\/db/);
    assert.match(compose, /oosai_models:\/var\/lib\/oosai-lite\/models/);
    assert.match(compose, /oosai_backups:\/var\/backups\/oosai-lite/);
    assert.equal(compose.includes('./deploy/'), false, 'docker-compose.yml must not require host-side deploy config files');
    assert.equal(/^\s*build:/m.test(compose), false, 'docker-compose.yml should pull prebuilt GHCR image directly');
    assert.equal(/^\s*container_name:/m.test(compose), false, 'docker-compose.yml must not hardcode container_name (blocks multi-instance hosts)');
  });

  it('fails closed on template placeholder secrets in validateServerConfig and leaves secrets empty in .env.example', () => {
    assert.throws(
      () =>
        validateServerConfig(
          loadConfig({
            host: '0.0.0.0',
            nodeEnv: 'production',
            jwtSecret: 'REPLACE_WITH_64_HEX_CHARS_FROM_OPENSSL_RAND_HEX_32',
            workstationEnrollmentKey: 'HospEnrollKey-Prod-987654!',
          })
        ),
      /OOSAI_JWT_SECRET/
    );
    assert.throws(
      () =>
        validateServerConfig(
          loadConfig({
            host: '0.0.0.0',
            nodeEnv: 'production',
            jwtSecret: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2',
            workstationEnrollmentKey: 'REPLACE_WITH_STRONG_ENROLLMENT_KEY_AT_LEAST_16_CHARS',
          })
        ),
      /OOSAI_ENROLLMENT_KEY/
    );
    const envExample = fs.readFileSync(path.join(ROOT, '.env.example'), 'utf8');
    assert.match(envExample, /^OOSAI_JWT_SECRET=\s*$/m, '.env.example must leave OOSAI_JWT_SECRET empty');
    assert.match(envExample, /^OOSAI_ENROLLMENT_KEY=\s*$/m, '.env.example must leave OOSAI_ENROLLMENT_KEY empty');
  });

  it('configures release workflow for release branch, automatic release-branch sync, multi-arch GHCR push, and last-3-builds pruning', () => {
    const relWorkflow = fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8');
    assert.match(relWorkflow, /branches:\s*\n\s*-\s+release/);
    assert.match(relWorkflow, /packages:\s+write/);
    assert.match(relWorkflow, /contents:\s+write/);
    assert.match(relWorkflow, /actions:\s+write/);
    assert.match(relWorkflow, /linux\/amd64,linux\/arm64/);
    assert.match(relWorkflow, /default:\s+'3'/);
    assert.match(relWorkflow, /DOCKER_BUILD_RECORD_UPLOAD:\s+'false'/);
    assert.match(relWorkflow, /node scripts\/sync-release-branch\.mjs/);
    assert.match(relWorkflow, /node scripts\/prune-releases\.mjs/);
    assert.match(relWorkflow, /release-assets\/oosai-lite\.env\.example/);
    assert.equal(
      relWorkflow.includes('release-assets/.env.example'),
      false,
      'Must not place dotfiles in release-assets/ where bash glob * would skip them'
    );
  });

  it('validates release branch names and creates/updates/no-ops release branch safely via scripts/sync-release-branch.mjs', async () => {
    assert.equal(validateReleaseBranchName('release'), 'release');
    assert.equal(validateReleaseBranchName('release/v1.2'), 'release/v1.2');
    for (const bad of ['', 'main', 'master', 'release/', 'release/../main', 'release/a.lock', 'release/a b']) {
      assert.throws(() => validateReleaseBranchName(bad), /Invalid release branch|cannot be empty/);
    }

    const sha1 = '1111111111111111111111111111111111111111';
    const sha2 = '2222222222222222222222222222222222222222';

    // 1. Creates branch when absent (404)
    const calls1 = [];
    const resCreate = await syncReleaseBranch({
      repo: 'SureshKViswanathan/oosai-lite',
      token: 'tok',
      branch: 'release',
      sha: sha1,
      fetchImpl: async (url, init) => {
        calls1.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
        if (init.method === 'GET') return { status: 404, ok: false, text: async () => '' };
        return { status: 201, ok: true, text: async () => JSON.stringify({ ref: 'refs/heads/release' }) };
      },
    });
    assert.equal(resCreate.action, 'created');
    assert.equal(calls1.length, 2);
    assert.equal(calls1[1].method, 'POST');
    assert.deepEqual(calls1[1].body, { ref: 'refs/heads/release', sha: sha1 });

    // 2. Unchanged when already at target SHA
    const resSame = await syncReleaseBranch({
      repo: 'SureshKViswanathan/oosai-lite',
      token: 'tok',
      branch: 'release',
      sha: sha1,
      fetchImpl: async () => ({
        status: 200,
        ok: true,
        text: async () => JSON.stringify({ object: { sha: sha1 } }),
      }),
    });
    assert.equal(resSame.action, 'unchanged');

    // 3. Fast-forward updates with force: false when behind
    const calls3 = [];
    const resUpdate = await syncReleaseBranch({
      repo: 'SureshKViswanathan/oosai-lite',
      token: 'tok',
      branch: 'release',
      sha: sha2,
      fetchImpl: async (url, init) => {
        calls3.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
        if (init.method === 'GET') {
          return { status: 200, ok: true, text: async () => JSON.stringify({ object: { sha: sha1 } }) };
        }
        return { status: 200, ok: true, text: async () => JSON.stringify({ object: { sha: sha2 } }) };
      },
    });
    assert.equal(resUpdate.action, 'updated');
    assert.equal(calls3[1].method, 'PATCH');
    assert.deepEqual(calls3[1].body, { sha: sha2, force: false });

    // 4. Rejects non-fast-forward (422) cleanly without force-pushing
    await assert.rejects(
      () =>
        syncReleaseBranch({
          repo: 'SureshKViswanathan/oosai-lite',
          token: 'tok',
          branch: 'release',
          sha: sha2,
          fetchImpl: async (url, init) => {
            if (init.method === 'GET') {
              return { status: 200, ok: true, text: async () => JSON.stringify({ object: { sha: sha1 } }) };
            }
            return { status: 422, ok: false, text: async () => JSON.stringify({ message: 'Update is not a fast forward' }) };
          },
        }),
      /Cannot fast-forward "release"/
    );
  });

  it('excludes sensitive/local artifacts in .gitignore while keeping synthetic demo WAVs for CI unit tests', () => {
    const gitignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
    for (const reqLine of [
      '.env',
      'backend/data/*.sqlite*',
      'backend/data/models/',
      'backend/data/chrome-demo-profile/',
      '.agents/',
      '!tests/e2e/audio/demo_*.wav',
    ]) {
      assert.ok(gitignore.includes(reqLine), `.gitignore missing required entry: ${reqLine}`);
    }
  });
});
