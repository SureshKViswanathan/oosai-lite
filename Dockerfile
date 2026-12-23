# syntax=docker/dockerfile:1.7
# =============================================================================
# OOSAI-Lite — Multi-Stage Zero-GPU, Zero-Audio Production Container
# Stage 1 (ext-builder): Builds vad_dsp.wasm + Chrome/Firefox/Safari MV3
#   extension packages & distribution zips on native BUILDPLATFORM (zero QEMU).
# Stage 2 (runtime): Ultra-thin Node 24 CPU-only backend (zero npm runtime
#   dependencies, non-root `node` user, built-in node:sqlite WAL, medical
#   specialty packs, operational CLIs, and ready-to-distribute extension zips).
# =============================================================================

# --- Stage 1: Build MV3 Browser Extensions (arch-independent static assets) ---
FROM --platform=$BUILDPLATFORM node:24-bookworm-slim AS ext-builder

WORKDIR /build

RUN apt-get update \
  && apt-get install -y --no-install-recommends zip \
  && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

COPY extension ./extension
COPY shared ./shared
COPY scripts/build-vad-wasm.mjs scripts/build-extension.mjs ./scripts/

ARG OOSAI_EMR_MATCHES=""
ARG APP_VERSION=1.2.0
ARG BUILD_TAG=local
ARG BUILD_DATE=unknown
ARG RELEASE_NOTES=""
RUN OOSAI_EMR_MATCHES="${OOSAI_EMR_MATCHES}" npm run build \
  && mkdir -p /out/extensions/zips \
  && (cd extension/dist && zip -qr /out/extensions/zips/oosai-lite-chrome.zip chrome) \
  && (cd extension/dist && zip -qr /out/extensions/zips/oosai-lite-firefox.zip firefox) \
  && (cd extension/dist && zip -qr /out/extensions/zips/oosai-lite-safari.zip safari) \
  && APP_VERSION="${APP_VERSION}" BUILD_TAG="${BUILD_TAG}" BUILD_DATE="${BUILD_DATE}" RELEASE_NOTES="${RELEASE_NOTES}" \
     node scripts/build-extension.mjs --write-release-meta /out/extensions/zips

# --- Stage 2: Hardened Ultra-Thin Production Runtime (zero node_modules!) ---
FROM node:24-bookworm-slim AS runtime

ARG APP_VERSION=1.2.0
ARG BUILD_TAG=local
ARG VCS_REF=unknown
ARG BUILD_DATE=unknown

LABEL org.opencontainers.image.title="OOSAI-Lite" \
      org.opencontainers.image.description="Zero-GPU, zero-audio clinical voice dictation intranet backend & MV3 extension artifacts" \
      org.opencontainers.image.source="https://github.com/SureshKViswanathan/oosai-lite" \
      org.opencontainers.image.url="https://github.com/SureshKViswanathan/oosai-lite" \
      org.opencontainers.image.version="${APP_VERSION}" \
      org.opencontainers.image.revision="${VCS_REF}" \
      org.opencontainers.image.created="${BUILD_DATE}" \
      com.oosai.build_tag="${BUILD_TAG}"

WORKDIR /app

ENV NODE_ENV=production \
    OOSAI_HOST=0.0.0.0 \
    OOSAI_PORT=8787 \
    OOSAI_DATA_DIR=/var/lib/oosai-lite/db \
    OOSAI_DB_PATH=/var/lib/oosai-lite/db/oosai-lite.sqlite \
    OOSAI_MODELS_DIR=/var/lib/oosai-lite/models \
    OOSAI_EXTENSIONS_DIR=/app/extensions/zips \
    OOSAI_BACKUP_DIR=/var/backups/oosai-lite \
    OOSAI_APP_DIR=/app

# Application runtime code (pure Node 24 ESM — zero runtime npm packages)
COPY package.json ./
COPY backend/src ./backend/src
COPY backend/data/packs ./backend/data/packs
COPY shared ./shared
COPY scripts/download-whisper-model.mjs \
     scripts/manage-users.mjs \
     scripts/manage-terms.mjs \
     scripts/verify-audit.mjs ./scripts/
COPY deploy/preflight.mjs \
     deploy/backup-sqlite.sh \
     deploy/oosai-lite.env.example \
     deploy/docker-entrypoint.sh ./deploy/

# Built generic MV3 browser extension bundles & zips (extractable via `docker cp`)
COPY --from=ext-builder /out/extensions ./extensions

RUN chmod 0755 /app/deploy/docker-entrypoint.sh \
               /app/deploy/backup-sqlite.sh \
               /app/deploy/preflight.mjs \
               /app/scripts/download-whisper-model.mjs \
               /app/scripts/manage-users.mjs \
               /app/scripts/manage-terms.mjs \
               /app/scripts/verify-audit.mjs \
  && for cmd in manage-users manage-terms verify-audit preflight backup provision-models; do \
       printf '#!/usr/bin/env bash\nexec /app/deploy/docker-entrypoint.sh %s "$@"\n' "$cmd" > "/usr/local/bin/${cmd}" \
       && chmod 0755 "/usr/local/bin/${cmd}"; \
     done \
  && mkdir -p /var/lib/oosai-lite/db /var/lib/oosai-lite/models /var/backups/oosai-lite \
  && chown -R node:node /var/lib/oosai-lite /var/backups/oosai-lite \
  && chmod 0750 /var/lib/oosai-lite /var/lib/oosai-lite/db /var/lib/oosai-lite/models /var/backups/oosai-lite

USER node

EXPOSE 8787

# Persistent volumes (/var/lib/oosai-lite/db, /var/lib/oosai-lite/models, /var/backups/oosai-lite)
# are declared in docker-compose.yml (omitting Dockerfile VOLUME avoids leaking anonymous volumes
# on one-shot model-init / `docker compose run` containers while still seeding node:node ownership).

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + (process.env.OOSAI_PORT || 8787) + '/api/v1/health', { signal: AbortSignal.timeout(4000) }).then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

ENTRYPOINT ["/app/deploy/docker-entrypoint.sh"]
CMD ["server"]
