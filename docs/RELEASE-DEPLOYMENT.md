# OOSAI-Lite Release Management & Docker Server Deployment Guide

This document defines the release branching model, GitHub Actions container build pipeline, **last-3-builds retention policy**, and step-by-step deployment on another server using only **`docker-compose.yml`** (plus `.env`, with `Dockerfile` only needed if building locally from source).

---

## 1. Release Management Architecture

### Branching Strategy
| Branch / Tag | Purpose | GitHub Action Triggered |
|---|---|---|
| `main` | Active development & PR integration | [`.github/workflows/ci.yml`](../.github/workflows/ci.yml) — `npm ci`, `npm run build`, `npm run lint`, `npm run test:unit`, Docker build & read-only container smoke test |
| `release` (and `release/**`) | Production release branch (also auto-created/fast-forwarded by `release.yml` when dispatched from `main` or a `v*.*.*` tag) | [`.github/workflows/release.yml`](../.github/workflows/release.yml) — Verifies, builds multi-arch (`linux/amd64`, `linux/arm64`) container image, pushes to GHCR, smoke-tests published image, creates/updates the `release` branch, publishes GitHub Release with MV3 extension zips, and prunes to the **last 3 builds** |
| `vX.Y.Z` (e.g. `v1.2.0`) | Explicit semantic release tag | Same release pipeline (`release.yml`) |
| Manual (`workflow_dispatch` on `main` or `release`) | On-demand release build from GitHub UI | Same release pipeline (builds containers, then creates/fast-forwards `release` branch; supports optional version override, `release_branch`, & `keep_builds`, default `3`) |

### Standard Release Promotion Flow
**Option A — Promote via Git `release` branch:**
```bash
# 1. Develop and verify on main
git checkout main
npm run build && npm run lint && npm run test:unit

# 2. Promote verified main commits to the release branch
git checkout release
git merge --ff-only main
git push origin release
```
**Option B — Trigger directly from GitHub Actions UI (on `main`):**
Run **Release — Build Container, Publish & Keep Last 3 Builds** with `update_release_branch=true` (default). After the multi-arch container passes its smoke test, the workflow automatically creates or fast-forwards `origin/release` to that verified commit via [`scripts/sync-release-branch.mjs`](../scripts/sync-release-branch.mjs).

Running the release pipeline automatically:
1. Builds `vad_dsp.wasm` and Chrome/Firefox/Safari MV3 extensions, runs `npm run lint` and `npm run test:unit`.
2. Builds and pushes the hardened multi-arch container image to **GitHub Container Registry (GHCR)**:
   `ghcr.io/sureshkviswanathan/oosai-lite`
3. Smoke-tests the published GHCR image and creates/fast-forwards the **`release` branch** to the verified commit.
4. Tags the build with:
   - `v<version>-build.<run_number>` (immutable build tag, e.g. `v1.2.0-build.4`)
   - `build-<run_number>` (short immutable build tag)
   - `v<version>` (current version tag, e.g. `v1.2.0`)
   - `release` and `latest` (floating current release tags)
5. Publishes a **GitHub Release** containing:
   - `docker-compose.yml` & `oosai-lite.env.example` (ready to drop on the target server)
   - `oosai-lite-chrome-<tag>.zip`, `oosai-lite-firefox-<tag>.zip`, `oosai-lite-safari-<tag>.zip`
   - `SHA256SUMS.txt`
6. Runs [`scripts/prune-releases.mjs`](../scripts/prune-releases.mjs) to **retain only the last 3 builds**:
   - Keeps the newest **3 tagged GHCR container builds** plus all child `amd64`/`arm64` platform manifests referenced by those 3 OCI indexes; deletes older tagged versions and orphaned untagged manifests.
   - Keeps the newest **3 GitHub Releases** and deletes older automated `*-build.*` git tags.
   - Keeps the newest **3 workflow release artifacts**.

---

## 2. Target Server Deployment (Only `docker-compose.yml` + `.env`)

No git checkout, Node.js installation, npm install, GPU, or `Dockerfile` is needed on the target server — only **Docker Engine** and **Docker Compose v2**.

### Prerequisites on Target Server
- Linux (`amd64` or `arm64`) with Docker Engine + `docker compose` plugin
- ~1 GB free disk for `standard` clinical AI models (~320 MB) + image (~250 MB) + SQLite DB/backups (or ~3.5 GB if using `pro` / `all` models)
- RAM: 512 MB container limit (typical RSS ~45–65 MB, zero GPU)

### Step 1: Copy Deployment Files to Target Server
```bash
mkdir -p /opt/oosai-lite && cd /opt/oosai-lite

# Option A: Download directly from the release branch (or from the GitHub Release page)
curl -fsSLO https://raw.githubusercontent.com/SureshKViswanathan/oosai-lite/release/docker-compose.yml
curl -fsSL https://raw.githubusercontent.com/SureshKViswanathan/oosai-lite/release/.env.example -o .env
chmod 600 .env
```

### Step 2: Configure Secrets & Options in `.env`
Generate strong cryptographic secrets (required; Compose and the backend fail closed if secrets are empty, weak, or placeholders):
```bash
JWT_SECRET="$(openssl rand -hex 32)"
ENROLL_KEY="$(openssl rand -base64 24 | tr -d '=+/')"

sed -i.bak "s|^OOSAI_JWT_SECRET=.*|OOSAI_JWT_SECRET=${JWT_SECRET}|" .env
sed -i.bak "s|^OOSAI_ENROLLMENT_KEY=.*|OOSAI_ENROLLMENT_KEY=${ENROLL_KEY}|" .env
rm -f .env.bak
chmod 600 .env
```

Review optional settings in `.env`:
- `OOSAI_IMAGE_TAG=latest` (or pin a specific build tag such as `v1.2.0-build.4`)
- `OOSAI_PORT=8787` (and `OOSAI_BIND_IP=0.0.0.0`, or `127.0.0.1` if fronted by Nginx/Caddy TLS)
- `OOSAI_AUTO_PROVISION_MODELS=standard` (`standard` ~380 MB recommended, `streaming-hybrid` ~215 MB, `streaming-cpu` ~140 MB, `lite` ~215 MB, `pro` ~2.0 GB, `all` ~3.1 GB, or `off` for air-gapped servers)
- `OOSAI_TRUST_PROXY=off` (behind host Nginx/Caddy/Traefik on Docker's default bridge network, set `intranet` or the Docker bridge gateway/proxy IP — do **not** use `loopback` under bridge networking because the peer socket IP is the bridge gateway, not `127.0.0.1`)

### Step 3: Pull & Start
> If the GHCR package is private, log in first once on the server:
> `echo "<GHCR_READ_TOKEN>" | docker login ghcr.io -u SureshKViswanathan --password-stdin`

```bash
docker compose pull
docker compose up -d
```

What happens on first start:
1. `model-init` downloads and SHA-256 verifies the selected offline clinical AI model profile into the persistent `oosai_models` Docker volume (runs once; subsequent restarts/upgrades verify and exit in <1 second).
2. `oosai-backend` starts as non-root user `node` (UID 1000) with a read-only root filesystem, dropped Linux capabilities, and 512 MB RAM ceiling.

Watch progress & check health:
```bash
docker compose logs -f model-init oosai-backend
curl -fsS http://127.0.0.1:8787/api/v1/health
```

### Step 4: Bootstrap Hospital IT Admin Account (One-Time)
```bash
docker compose exec -T oosai-backend manage-users bootstrap-admin \
  --username it.admin \
  --name "Hospital IT Administrator" \
  --password-stdin <<< 'ReplaceWithStrong!Pass2026#9'
```
Password policy: >= 12 chars, uppercase, lowercase, digit, special character, no spaces, cannot contain username.

Then run preflight verification:
```bash
docker compose exec oosai-backend preflight
```
Open `/admin` at `http://<SERVER_IP>:8787/admin` (or `https://oosai.hospital.local/admin` behind TLS).

### Step 5: Distribute Browser Extensions to Workstations
Download `oosai-lite-chrome-*.zip`, `oosai-lite-firefox-*.zip`, or `oosai-lite-safari-*.zip` from the **GitHub Releases** page — or extract them directly from the running container:
```bash
mkdir -p ./extensions
docker compose cp oosai-backend:/app/extensions/zips/. ./extensions/
```
Configure workstations via Chrome/Edge GPO or Firefox `policies.json` using `serverUrl` + `enrollmentKey` (see [`README.md`](../README.md#managed-policy-keys-storagemanaged)), or enter them once in the extension's IT Setup screen.

---

## 3. Air-Gapped Target Server Deployment (Zero Internet Access)

1. On a connected staging machine:
   ```bash
   docker pull --platform linux/amd64 ghcr.io/sureshkviswanathan/oosai-lite:latest
   docker save ghcr.io/sureshkviswanathan/oosai-lite:latest | gzip > oosai-lite-latest.tar.gz
   ```
   Copy `oosai-lite-latest.tar.gz`, `docker-compose.yml`, `.env` (with `OOSAI_AUTO_PROVISION_MODELS=off`), and your pre-downloaded models directory (`backend/data/models/` including `manifest.json`) to the air-gapped server.
2. On the air-gapped server:
   ```bash
   docker load < oosai-lite-latest.tar.gz
   docker compose up -d
   # Copy models from host directory ./usb-models into the persistent volume:
   docker compose run --rm --no-deps \
     -v "$(pwd)/usb-models:/mnt/usb-models:ro" \
     oosai-backend provision-models --profile standard --from-dir /mnt/usb-models
   docker compose exec oosai-backend preflight
   ```

---

## 4. Upgrading & Rolling Back Across the Last 3 Builds

Persistent data lives in named volumes (`oosai_data`, `oosai_models`, `oosai_backups`), so upgrades and rollbacks preserve the SQLite audit database and mirrored models without re-downloading weights.

### Upgrade to Latest Release
```bash
docker compose exec oosai-backend backup
docker compose pull
docker compose up -d
docker image prune -f
```

### Roll Back to One of the Previous 3 Builds
```bash
# Example: roll back to build 2
sed -i.bak 's|^OOSAI_IMAGE_TAG=.*|OOSAI_IMAGE_TAG=v1.2.0-build.2|' .env && rm -f .env.bak
docker compose pull
docker compose up -d
```

---

## 5. Day-2 Container Operations

| Task | Command |
|---|---|
| Run preflight validation | `docker compose exec oosai-backend preflight` |
| Online WAL-safe SQLite backup + audit check | `docker compose exec oosai-backend backup` |
| Verify tamper-evident SHA-256 audit chain | `docker compose exec oosai-backend verify-audit` |
| Manage IT admin / user accounts & lockouts | `docker compose exec oosai-backend manage-users list` |
| Manage medical terminology packs & releases | `docker compose exec oosai-backend manage-terms status` |
| Provision/upgrade additional model profiles | `docker compose run --rm --no-deps oosai-backend provision-models --profile pro` |
| Build locally from `Dockerfile` (optional) | `docker compose -f docker-compose.yml -f docker-compose.build.yml up -d --build` |
| Dry-run build retention locally | `GITHUB_TOKEN=... node scripts/prune-releases.mjs --repo SureshKViswanathan/oosai-lite --keep 3 --dry-run` |
