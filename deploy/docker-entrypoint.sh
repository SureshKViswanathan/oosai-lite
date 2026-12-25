#!/usr/bin/env bash
# =============================================================================
# OOSAI-Lite Container Entrypoint
# Single image supports:
#   server           - Start ultra-thin CPU backend (default)
#   provision-models - Idempotently download/verify offline clinical AI models
#   preflight        - Run deploy/preflight.mjs against active container env
#   manage-users     - Run scripts/manage-users.mjs (IT admin/user/lockout CLI)
#   manage-terms     - Run scripts/manage-terms.mjs (Terminology Studio CLI)
#   verify-audit     - Run scripts/verify-audit.mjs (read-only SHA-256 chain check)
#   backup           - Run deploy/backup-sqlite.sh (WAL-safe verified snapshot)
# =============================================================================
set -euo pipefail

APP_DIR="${OOSAI_APP_DIR:-/app}"
DATA_DIR="${OOSAI_DATA_DIR:-/var/lib/oosai-lite/db}"
MODELS_DIR="${OOSAI_MODELS_DIR:-/var/lib/oosai-lite/models}"
BACKUP_DIR="${OOSAI_BACKUP_DIR:-/var/backups/oosai-lite}"

CMD="${1:-server}"
if [ "$#" -gt 0 ]; then
  shift
fi

ensure_writable_dir() {
  local dir="$1"
  local label="$2"
  mkdir -p "$dir" 2>/dev/null || true
  if [ ! -d "$dir" ] || [ ! -w "$dir" ]; then
    echo "[entrypoint] ERROR: ${label} directory is not writable by uid $(id -u): ${dir}" >&2
    echo "[entrypoint] Fix host bind-mount ownership (e.g. chown -R 1000:1000 <host-dir>) or use the named Docker volumes in docker-compose.yml." >&2
    exit 1
  fi
}

case "$CMD" in
  server)
    ensure_writable_dir "$DATA_DIR" "Data/SQLite"
    mkdir -p "$MODELS_DIR" 2>/dev/null || true

    if [ "${OOSAI_SKIP_PREFLIGHT:-0}" != "1" ]; then
      if [ "${OOSAI_STRICT_PREFLIGHT:-0}" = "1" ]; then
        node "${APP_DIR}/deploy/preflight.mjs"
      else
        if ! node "${APP_DIR}/deploy/preflight.mjs"; then
          echo "[entrypoint] WARNING: Preflight reported warnings/failures above (continuing because OOSAI_STRICT_PREFLIGHT!=1; server.js still enforces mandatory secret & terminology guards)." >&2
        fi
      fi
    fi

    exec node "${APP_DIR}/backend/src/server.js" "$@"
    ;;

  provision-models)
    if [ "$#" -gt 0 ]; then
      ensure_writable_dir "$MODELS_DIR" "Models"
      exec node "${APP_DIR}/scripts/download-whisper-model.mjs" --models-dir "$MODELS_DIR" "$@"
    fi

    RAW_PROFILE="${OOSAI_AUTO_PROVISION_MODELS:-standard}"
    PROFILE="$(printf '%s' "$RAW_PROFILE" | tr '[:upper:]' '[:lower:]' | tr -d '[:space:]')"

    case "$PROFILE" in
      off|false|0|none|skip|"")
        echo "[model-init] Automatic model download disabled (OOSAI_AUTO_PROVISION_MODELS=${RAW_PROFILE})."
        if [ -f "${MODELS_DIR}/manifest.json" ]; then
          echo "[model-init] Found existing model manifest at ${MODELS_DIR}/manifest.json."
        else
          echo "[model-init] Air-gapped mode: mount or copy pre-provisioned models into ${MODELS_DIR} (with manifest.json)."
        fi
        exit 0
        ;;
      lite|streaming|streaming-hybrid|streaming-cpu|standard|standard-cpu|accent|accent-cpu|pro|pro-webgpu-fp16|pro-webgpu-fp32|all)
        ;;
      v2-en-in|v2-en-in-cpu|v2-en-in-webgpu|v2-lite|v2-lite-cpu|v2-standard|v2-standard-cpu|v2-accent|v2-accent-webgpu|v2-pro|v2-pro-webgpu)
        ;;
      *)
        echo "[model-init] ERROR: Invalid OOSAI_AUTO_PROVISION_MODELS='${RAW_PROFILE}'. Expected off|v2-en-in|v2-en-in-cpu|v2-en-in-webgpu|v2-lite|v2-standard|v2-accent|v2-pro|lite|streaming|streaming-hybrid|streaming-cpu|standard|accent|pro|all." >&2
        exit 1
        ;;
    esac

    ensure_writable_dir "$MODELS_DIR" "Models"

    PROVISION_ARGS=(--profile "$PROFILE" --models-dir "$MODELS_DIR")
    if [ "${OOSAI_PROVISION_SAPBERT:-0}" = "1" ] || [ "${OOSAI_PROVISION_SAPBERT:-0}" = "true" ]; then
      PROVISION_ARGS+=(--with-sapbert)
    fi

    if node "${APP_DIR}/scripts/download-whisper-model.mjs" "${PROVISION_ARGS[@]}" --verify-only >/dev/null 2>&1; then
      echo "[model-init] Offline clinical AI models (profile=${PROFILE}) already present and SHA-256 verified in ${MODELS_DIR}."
      exit 0
    fi

    echo "[model-init] Provisioning offline clinical AI models (profile=${PROFILE}) into ${MODELS_DIR} ..."
    if ! node "${APP_DIR}/scripts/download-whisper-model.mjs" "${PROVISION_ARGS[@]}"; then
      echo "[model-init] ERROR: Model download failed. For air-gapped servers without internet access, set OOSAI_AUTO_PROVISION_MODELS=off and copy/mount pre-provisioned models into ${MODELS_DIR}." >&2
      exit 1
    fi
    node "${APP_DIR}/scripts/download-whisper-model.mjs" "${PROVISION_ARGS[@]}" --verify-only
    ;;

  preflight)
    exec node "${APP_DIR}/deploy/preflight.mjs" "$@"
    ;;

  manage-users)
    exec node "${APP_DIR}/scripts/manage-users.mjs" "$@"
    ;;

  manage-terms)
    exec node "${APP_DIR}/scripts/manage-terms.mjs" "$@"
    ;;

  verify-audit)
    exec node "${APP_DIR}/scripts/verify-audit.mjs" "$@"
    ;;

  backup)
    ensure_writable_dir "$BACKUP_DIR" "Backup"
    exec "${APP_DIR}/deploy/backup-sqlite.sh" --app-dir "${APP_DIR}" --out-dir "${BACKUP_DIR}" "$@"
    ;;

  *)
    exec "$CMD" "$@"
    ;;
esac
