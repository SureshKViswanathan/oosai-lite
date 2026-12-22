#!/usr/bin/env bash
# =============================================================================
# OOSAI-Lite Idempotent Linux Production Installer
# Installs the zero-GPU, zero-audio intranet backend to /opt/oosai-lite:
#   1. Creates dedicated unprivileged system user/group `oosai`
#   2. Creates hardened data, models, backup, log, and config directories
#   3. Copies application files into /opt/oosai-lite (preserving existing DB & env)
#   4. Generates cryptographically strong OOSAI_JWT_SECRET & OOSAI_ENROLLMENT_KEY
#      into /etc/oosai-lite/oosai-lite.env if not already present (idempotent)
#   5. Copies pre-provisioned Whisper ONNX model weights if present in source repo
#   6. Installs hardened systemd units (service + daily online backup timer) & logrotate
#   7. Bootstraps initial ADMIN user via scripts/manage-users.mjs if no ADMIN exists yet
#   8. Runs deploy/preflight.mjs validation before enabling/restarting the service
#
# Usage:
#   sudo ./deploy/install.sh [--admin-user it.admin] [--admin-name "Hospital IT Admin"] [--skip-systemd]
#   Optional env: OOSAI_ADMIN_PASSWORD='<strong-password>' (otherwise generated/prompted on first install)
# =============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

INSTALL_DIR="${OOSAI_INSTALL_DIR:-/opt/oosai-lite}"
SERVICE_USER="${OOSAI_SERVICE_USER:-oosai}"
SERVICE_GROUP="${OOSAI_SERVICE_GROUP:-oosai}"
CONFIG_DIR="${OOSAI_CONFIG_DIR:-/etc/oosai-lite}"
ENV_FILE="${CONFIG_DIR}/oosai-lite.env"
DATA_DIR="${OOSAI_DATA_DIR:-/var/lib/oosai-lite}"
MODELS_DIR="${DATA_DIR}/models"
DB_PATH="${DATA_DIR}/oosai-lite.sqlite"
BACKUP_DIR="${OOSAI_BACKUP_DIR:-/var/backups/oosai-lite}"
LOG_DIR="${OOSAI_LOG_DIR:-/var/log/oosai-lite}"

ADMIN_USER="${OOSAI_ADMIN_USER:-it.admin}"
ADMIN_NAME="${OOSAI_ADMIN_NAME:-Hospital IT Administrator}"
SKIP_SYSTEMD=0
INSTALL_NGINX=0

while [ $# -gt 0 ]; do
  case "$1" in
    --admin-user)
      ADMIN_USER="$2"
      shift 2
      ;;
    --admin-name)
      ADMIN_NAME="$2"
      shift 2
      ;;
    --skip-systemd)
      SKIP_SYSTEMD=1
      shift
      ;;
    --install-nginx)
      INSTALL_NGINX=1
      shift
      ;;
    -h|--help)
      echo "Usage: sudo $0 [--admin-user <username>] [--admin-name <displayName>] [--install-nginx] [--skip-systemd]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [ "$(id -u)" -ne 0 ]; then
  echo "[install] ERROR: Must be run as root (use sudo)." >&2
  exit 1
fi

if ! command -v node >/dev/null 2>&1; then
  echo "[install] ERROR: Node.js (>= 22.5, recommended 24 LTS) is required but not found in PATH." >&2
  exit 1
fi

NODE_BIN="$(readlink -f "$(command -v node)" 2>/dev/null || command -v node)"
NODE_MAJOR="$("$NODE_BIN" -p "process.versions.node.split('.')[0]")"
if [ "$NODE_MAJOR" -lt 22 ]; then
  echo "[install] ERROR: Node.js >= 22 (recommended 24 LTS with built-in node:sqlite) is required; found $("$NODE_BIN" -v)." >&2
  exit 1
fi

echo "[install] Installing OOSAI-Lite from ${SRC_DIR} -> ${INSTALL_DIR} (Node $("$NODE_BIN" -v) at ${NODE_BIN})"

# 1. Create dedicated system group & user (idempotent)
if ! getent group "$SERVICE_GROUP" >/dev/null 2>&1; then
  groupadd --system "$SERVICE_GROUP"
  echo "[install] Created system group: ${SERVICE_GROUP}"
fi
if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  NOLOGIN_SHELL="$(command -v nologin || echo /usr/sbin/nologin)"
  useradd --system --gid "$SERVICE_GROUP" --home-dir "$DATA_DIR" --no-create-home --shell "$NOLOGIN_SHELL" "$SERVICE_USER"
  echo "[install] Created system user: ${SERVICE_USER}"
fi

# 2. Create directories with strict permissions
install -d -o root -g "$SERVICE_GROUP" -m 0750 "$CONFIG_DIR"
install -d -o "$SERVICE_USER" -g "$SERVICE_GROUP" -m 0750 "$DATA_DIR" "$MODELS_DIR" "$BACKUP_DIR" "$LOG_DIR"
install -d -o root -g root -m 0755 "$INSTALL_DIR"

# 3. Sync application code into /opt/oosai-lite (excluding dev DBs, demo Chrome profiles, git metadata)
if command -v rsync >/dev/null 2>&1; then
  rsync -a --delete \
    --exclude '.git' \
    --exclude 'node_modules' \
    --exclude 'backend/data/*.sqlite*' \
    --exclude 'backend/data/chrome-demo-profile' \
    --exclude 'backend/data/models' \
    "${SRC_DIR}/" "${INSTALL_DIR}/"
else
  # Fallback without rsync: copy clean runtime directories
  for sub in backend/src backend/data/packs shared scripts deploy extension/dist; do
    if [ -d "${SRC_DIR}/${sub}" ]; then
      mkdir -p "${INSTALL_DIR}/$(dirname "$sub")"
      rm -rf "${INSTALL_DIR}/${sub}"
      cp -a "${SRC_DIR}/${sub}" "${INSTALL_DIR}/${sub}"
    fi
  done
  cp -a "${SRC_DIR}/package.json" "${SRC_DIR}/README.md" "${INSTALL_DIR}/"
fi

chmod 0755 "${INSTALL_DIR}/deploy/backup-sqlite.sh" "${INSTALL_DIR}/deploy/install.sh" "${INSTALL_DIR}/deploy/preflight.mjs"
chmod 0755 "${INSTALL_DIR}/scripts/manage-users.mjs" "${INSTALL_DIR}/scripts/verify-audit.mjs"
chown -R root:root "$INSTALL_DIR"

# 4. Copy pre-provisioned offline clinical AI ONNX model weights & manifest.json if present
if [ -d "${SRC_DIR}/backend/data/models" ]; then
  if [ -f "${SRC_DIR}/backend/data/models/manifest.json" ]; then
    cp -a "${SRC_DIR}/backend/data/models/manifest.json" "${MODELS_DIR}/manifest.json"
    echo "[install] Copied model manifest -> ${MODELS_DIR}/manifest.json"
  fi
  for ns_dir in "${SRC_DIR}/backend/data/models/"*; do
    [ -d "$ns_dir" ] || continue
    ns_name="$(basename "$ns_dir")"
    for model_path in "$ns_dir/"*; do
      [ -d "$model_path" ] || continue
      model_name="$(basename "$model_path")"
      target_model_dir="${MODELS_DIR}/${ns_name}/${model_name}"
      if [ ! -d "$target_model_dir" ] || [ -z "$(ls -A "$target_model_dir" 2>/dev/null)" ]; then
        echo "[install] Copying pre-provisioned model (${ns_name}/${model_name}) -> ${target_model_dir}"
        mkdir -p "$target_model_dir"
        cp -a "${model_path}/." "$target_model_dir/"
        find "$target_model_dir" -type f -name '*.tmp*' -delete 2>/dev/null || true
      fi
    done
  done
  chown -R "${SERVICE_USER}:${SERVICE_GROUP}" "$MODELS_DIR"
fi

# 5. Generate production environment file with strong random secrets on first install (idempotent)
GENERATED_ENROLL_KEY=""
if [ ! -f "$ENV_FILE" ]; then
  JWT_SECRET="$("$NODE_BIN" -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))")"
  ENROLL_KEY="$("$NODE_BIN" -e "console.log(require('node:crypto').randomBytes(24).toString('base64url'))")"
  GENERATED_ENROLL_KEY="$ENROLL_KEY"

  "$NODE_BIN" -e "
    const fs = require('node:fs');
    const [templatePath, outPath, jwtSecret, enrollKey, dataDir, dbPath, modelsDir] = process.argv.slice(1);
    const replacements = {
      OOSAI_JWT_SECRET: jwtSecret,
      OOSAI_ENROLLMENT_KEY: enrollKey,
      OOSAI_DATA_DIR: dataDir,
      OOSAI_DB_PATH: dbPath,
      OOSAI_MODELS_DIR: modelsDir,
    };
    const lines = fs.readFileSync(templatePath, 'utf8').split(/\r?\n/).map((line) => {
      for (const [k, v] of Object.entries(replacements)) {
        if (line.startsWith(k + '=')) return k + '=' + v;
      }
      return line;
    });
    fs.writeFileSync(outPath, lines.join('\n'), { mode: 0o640 });
  " "${INSTALL_DIR}/deploy/oosai-lite.env.example" "$ENV_FILE" "$JWT_SECRET" "$ENROLL_KEY" "$DATA_DIR" "$DB_PATH" "$MODELS_DIR"

  chown "root:${SERVICE_GROUP}" "$ENV_FILE"
  chmod 0640 "$ENV_FILE"
  echo "[install] Generated production env file at ${ENV_FILE} (mode 0640, root:${SERVICE_GROUP})"
else
  echo "[install] Preserving existing ${ENV_FILE} (idempotent)"
fi

# 6. Bootstrap initial ADMIN account via manage-users CLI if no active ADMIN exists yet
HAS_ADMIN="$(runuser -u "$SERVICE_USER" -- "$NODE_BIN" -e "
  const fs = require('node:fs');
  const { DatabaseSync } = require('node:sqlite');
  const p = process.argv[1];
  if (!fs.existsSync(p)) { console.log('0'); process.exit(0); }
  const db = new DatabaseSync(p, { readOnly: true });
  const row = db.prepare(\"SELECT COUNT(*) AS c FROM users WHERE role = 'ADMIN' AND active = 1\").get();
  db.close();
  console.log(String(row ? row.c : 0));
" "$DB_PATH" 2>/dev/null || echo 0)"

GENERATED_ADMIN_PWD=""
if [ "$HAS_ADMIN" = "0" ]; then
  ADMIN_PWD="${OOSAI_ADMIN_PASSWORD:-}"
  if [ -z "$ADMIN_PWD" ]; then
    # Generate a policy-compliant 20-char random password (upper + lower + digit + special)
    ADMIN_PWD="$("$NODE_BIN" -e "const c=require('node:crypto'); console.log('Adm!' + c.randomBytes(12).toString('base64url') + '9#');")"
    GENERATED_ADMIN_PWD="$ADMIN_PWD"
  fi
  echo "[install] Bootstrapping initial ADMIN account '${ADMIN_USER}'..."
  # Deliver password via stdin (--password-stdin) so it is immune to runuser env stripping and never visible in ps!
  printf '%s\n' "$ADMIN_PWD" | runuser -u "$SERVICE_USER" -- \
    "$NODE_BIN" "${INSTALL_DIR}/scripts/manage-users.mjs" \
      --db "$DB_PATH" \
      bootstrap-admin \
      --username "$ADMIN_USER" \
      --password-stdin \
      --name "$ADMIN_NAME"
  unset ADMIN_PWD
else
  echo "[install] Existing active ADMIN account(s) detected (${HAS_ADMIN}); skipping bootstrap."
fi

# 7. Install logrotate rule & optional Nginx template
if [ -d /etc/logrotate.d ]; then
  install -o root -g root -m 0644 "${INSTALL_DIR}/deploy/logrotate/oosai-lite" /etc/logrotate.d/oosai-lite
  echo "[install] Installed /etc/logrotate.d/oosai-lite"
fi

if [ "$INSTALL_NGINX" -eq 1 ] && [ -d /etc/nginx/sites-available ]; then
  if [ ! -f /etc/nginx/sites-available/oosai-lite.conf ]; then
    install -o root -g root -m 0644 "${INSTALL_DIR}/deploy/nginx/oosai-lite.conf" /etc/nginx/sites-available/oosai-lite.conf
    echo "[install] Installed template /etc/nginx/sites-available/oosai-lite.conf (update server_name & TLS certs, then symlink to sites-enabled)"
  else
    echo "[install] Preserving existing /etc/nginx/sites-available/oosai-lite.conf"
  fi
fi

# 8. Install hardened systemd service & backup timer (stamping resolved absolute Node binary path!)
if [ "$SKIP_SYSTEMD" -eq 0 ] && command -v systemctl >/dev/null 2>&1 && [ -d /etc/systemd/system ]; then
  "$NODE_BIN" -e "
    const fs = require('node:fs');
    const [src, dst, nodeBin] = process.argv.slice(1);
    const body = fs.readFileSync(src, 'utf8').replaceAll('/usr/bin/env node', nodeBin);
    fs.writeFileSync(dst, body, { mode: 0o644 });
  " "${INSTALL_DIR}/deploy/systemd/oosai-lite.service" /etc/systemd/system/oosai-lite.service "$NODE_BIN"

  "$NODE_BIN" -e "
    const fs = require('node:fs');
    const [src, dst, nodeBin] = process.argv.slice(1);
    const body = fs.readFileSync(src, 'utf8').replace(
      /^(Environment=OOSAI_NODE_BIN=).*$/m,
      '\$1' + nodeBin
    );
    fs.writeFileSync(dst, body, { mode: 0o644 });
  " "${INSTALL_DIR}/deploy/systemd/oosai-lite-backup.service" /etc/systemd/system/oosai-lite-backup.service "$NODE_BIN"

  install -o root -g root -m 0644 "${INSTALL_DIR}/deploy/systemd/oosai-lite-backup.timer" /etc/systemd/system/oosai-lite-backup.timer
  chown root:root /etc/systemd/system/oosai-lite.service /etc/systemd/system/oosai-lite-backup.service
  systemctl daemon-reload
  echo "[install] Installed systemd units (Node=${NODE_BIN}): oosai-lite.service, oosai-lite-backup.service, oosai-lite-backup.timer"
fi

# 9. Run preflight validation as service user
echo "[install] Running preflight checks against ${ENV_FILE} ..."
PREFLIGHT_OK=0
if runuser -u "$SERVICE_USER" -- "$NODE_BIN" "${INSTALL_DIR}/deploy/preflight.mjs" --env "$ENV_FILE"; then
  PREFLIGHT_OK=1
else
  echo "[install] WARNING: Preflight reported issues (e.g. Whisper models not yet copied to ${MODELS_DIR}). Fix them before starting oosai-lite.service." >&2
fi

if [ "$SKIP_SYSTEMD" -eq 0 ] && [ "$PREFLIGHT_OK" -eq 1 ] && command -v systemctl >/dev/null 2>&1; then
  systemctl enable oosai-lite.service
  systemctl restart oosai-lite.service
  systemctl enable --now oosai-lite-backup.timer
  echo "[install] Enabled & started/restarted oosai-lite.service and oosai-lite-backup.timer"
fi

echo ""
echo "====================================================================="
echo "OOSAI-Lite Installation Complete"
echo "  App directory : ${INSTALL_DIR}"
echo "  Config file   : ${ENV_FILE}"
echo "  SQLite DB     : ${DB_PATH}"
echo "  Models dir    : ${MODELS_DIR}"
echo "  Backup dir    : ${BACKUP_DIR}"
if [ -n "$GENERATED_ENROLL_KEY" ]; then
  echo "  Enrollment key: stored in ${ENV_FILE} (OOSAI_ENROLLMENT_KEY)"
fi
if [ -n "$GENERATED_ADMIN_PWD" ]; then
  echo "  Initial ADMIN : ${ADMIN_USER}"
  echo "  Temp Password : ${GENERATED_ADMIN_PWD}"
  echo "  ACTION REQUIRED: Record this initial password in your IT vault and rotate via manage-users!"
fi
echo "====================================================================="
