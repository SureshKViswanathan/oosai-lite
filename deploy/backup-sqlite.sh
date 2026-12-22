#!/usr/bin/env bash
# =============================================================================
# OOSAI-Lite Online WAL-Safe SQLite Backup + Audit Hash-Chain Verifier
# - Safe to run while oosai-lite.service is serving live traffic (WAL mode)
# - Uses `sqlite3 .backup` if installed, or Node 24 built-in `node:sqlite` VACUUM INTO
# - Verifies SQLite `PRAGMA integrity_check` AND `scripts/verify-audit.mjs` on every snapshot
# - Compresses atomically (umask 077) and prunes backups older than BACKUP_RETENTION_DAYS
# =============================================================================
set -euo pipefail
umask 077

APP_DIR="${OOSAI_APP_DIR:-/opt/oosai-lite}"
ENV_FILE="${OOSAI_ENV_FILE:-/etc/oosai-lite/oosai-lite.env}"
BACKUP_DIR="${OOSAI_BACKUP_DIR:-/var/backups/oosai-lite}"
RETENTION_DAYS="${BACKUP_RETENTION_DAYS:-30}"
NO_GZIP=0
DB_PATH_ARG=""

while [ $# -gt 0 ]; do
  case "$1" in
    --db)
      DB_PATH_ARG="$2"
      shift 2
      ;;
    --out-dir)
      BACKUP_DIR="$2"
      shift 2
      ;;
    --env)
      ENV_FILE="$2"
      shift 2
      ;;
    --retention-days)
      RETENTION_DAYS="$2"
      shift 2
      ;;
    --app-dir)
      APP_DIR="$2"
      shift 2
      ;;
    --no-gzip)
      NO_GZIP=1
      shift
      ;;
    -h|--help)
      echo "Usage: $0 [--db <path>] [--out-dir <dir>] [--env <file>] [--app-dir <dir>] [--retention-days <N>] [--no-gzip]"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

if [ -n "${OOSAI_NODE_BIN:-}" ] && [ -x "$OOSAI_NODE_BIN" ]; then
  NODE_BIN="$OOSAI_NODE_BIN"
else
  NODE_BIN="$(command -v node || echo /usr/bin/node)"
fi
if [ ! -x "$NODE_BIN" ]; then
  echo "[backup-sqlite] ERROR: Node.js binary not found or not executable: $NODE_BIN" >&2
  exit 1
fi

# Safely read OOSAI_DB_PATH (or fallback OOSAI_DATA_DIR/oosai-lite.sqlite) from env file using the same parser as preflight.mjs
DB_PATH="${DB_PATH_ARG:-${OOSAI_DB_PATH:-}}"
if [ -z "$DB_PATH" ] && [ -r "$ENV_FILE" ]; then
  DB_PATH="$("$NODE_BIN" --input-type=module -e "
    import fs from 'node:fs';
    import path from 'node:path';
    const raw = fs.readFileSync(process.argv[1], 'utf8');
    const env = {};
    for (const rawLine of raw.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const cleaned = line.startsWith('export ') ? line.slice(7).trim() : line;
      const eqIdx = cleaned.indexOf('=');
      if (eqIdx <= 0) continue;
      const key = cleaned.slice(0, eqIdx).trim();
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
      let val = cleaned.slice(eqIdx + 1).trim();
      if (val.startsWith('\"')) {
        let out = '';
        let closed = false;
        for (let i = 1; i < val.length; i++) {
          if (val[i] === '\\\\' && i + 1 < val.length) {
            out += val[++i];
          } else if (val[i] === '\"') {
            closed = true;
            break;
          } else {
            out += val[i];
          }
        }
        val = closed ? out : val;
      } else if (val.startsWith(\"'\")) {
        const closeIdx = val.indexOf(\"'\", 1);
        if (closeIdx >= 1) val = val.slice(1, closeIdx);
      } else {
        const hashIdx = val.search(/\s+#/);
        if (hashIdx >= 0) val = val.slice(0, hashIdx).trim();
      }
      env[key] = val;
    }
    const resolved = env.OOSAI_DB_PATH || (env.OOSAI_DATA_DIR ? path.join(env.OOSAI_DATA_DIR, 'oosai-lite.sqlite') : '');
    process.stdout.write(resolved);
  " "$ENV_FILE" || true)"
fi
DB_PATH="${DB_PATH:-/var/lib/oosai-lite/oosai-lite.sqlite}"

if [ ! -f "$DB_PATH" ]; then
  echo "[backup-sqlite] ERROR: SQLite database not found at: $DB_PATH" >&2
  exit 1
fi

mkdir -p "$BACKUP_DIR"

STAMP="$(date -u +%Y%m%dT%H%M%SZ)"
TMP_DIR="$(mktemp -d "${BACKUP_DIR}/.oosai-backup-${STAMP}.XXXXXX")"
TMP_SNAP="${TMP_DIR}/oosai-lite-${STAMP}.sqlite"
cleanup() {
  rm -rf "$TMP_DIR"
}
trap cleanup EXIT

echo "[backup-sqlite] Creating online WAL-safe snapshot of $DB_PATH ..."
if [ "${OOSAI_BACKUP_FORCE_NODE:-0}" != "1" ] && command -v sqlite3 >/dev/null 2>&1; then
  # Busy timeout 10s + native SQLite online backup API (escape any single quotes in path)
  SQLITE_ESCAPED_SNAP="${TMP_SNAP//\'/\'\'}"
  sqlite3 "$DB_PATH" ".timeout 10000" ".backup '${SQLITE_ESCAPED_SNAP}'"
else
  # Pure Node 24 built-in SQLite online snapshot via VACUUM INTO (zero native CLI required)
  "$NODE_BIN" -e "
    const { DatabaseSync } = require('node:sqlite');
    const src = process.argv[1];
    const dst = process.argv[2];
    const db = new DatabaseSync(src);
    db.exec('PRAGMA busy_timeout = 10000;');
    const escaped = dst.replace(/'/g, \"''\");
    db.exec(\"VACUUM INTO '\" + escaped + \"'\");
    db.close();
  " "$DB_PATH" "$TMP_SNAP"
fi

# Verify SQLite B-tree structural integrity on the snapshot
INTEGRITY="$("$NODE_BIN" -e "
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(process.argv[1], { readOnly: true });
  const row = db.prepare('PRAGMA integrity_check;').get();
  db.close();
  console.log(row ? Object.values(row)[0] : 'error');
" "$TMP_SNAP")"

if [ "$INTEGRITY" != "ok" ]; then
  echo "[backup-sqlite] ERROR: SQLite integrity_check failed on snapshot: $INTEGRITY" >&2
  exit 1
fi

# Verify tamper-evident SHA-256 audit hash chain on the snapshot
VERIFY_SCRIPT="${APP_DIR}/scripts/verify-audit.mjs"
if [ -f "$VERIFY_SCRIPT" ]; then
  "$NODE_BIN" "$VERIFY_SCRIPT" --db "$TMP_SNAP"
else
  echo "[backup-sqlite] WARNING: verify-audit.mjs not found at $VERIFY_SCRIPT; skipping hash-chain check" >&2
fi

if [ "$NO_GZIP" -eq 1 ]; then
  FINAL_OUT="${BACKUP_DIR}/oosai-lite-${STAMP}.sqlite"
  mv "$TMP_SNAP" "$FINAL_OUT"
else
  FINAL_OUT="${BACKUP_DIR}/oosai-lite-${STAMP}.sqlite.gz"
  gzip -9 -c "$TMP_SNAP" > "${TMP_SNAP}.gz"
  mv "${TMP_SNAP}.gz" "$FINAL_OUT"
  rm -f "$TMP_SNAP"
fi

chmod 0640 "$FINAL_OUT"
SIZE_BYTES="$(wc -c < "$FINAL_OUT" | tr -d ' ')"
echo "[backup-sqlite] SUCCESS: ${FINAL_OUT} (${SIZE_BYTES} bytes, integrity=ok)"

# Prune old backups beyond retention window
if [ "$RETENTION_DAYS" -gt 0 ] 2>/dev/null; then
  find "$BACKUP_DIR" -maxdepth 1 -type f \( -name 'oosai-lite-*.sqlite' -o -name 'oosai-lite-*.sqlite.gz' \) \
    -mtime "+${RETENTION_DAYS}" -delete
fi
