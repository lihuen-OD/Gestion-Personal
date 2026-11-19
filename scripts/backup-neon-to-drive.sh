#!/usr/bin/env bash

# Respaldo lógico de PostgreSQL (Neon Production) hacia Google Drive.
#
# Genera un dump SQL plano, lo comprime con gzip, calcula su SHA-256, lo sube a
# Drive con rclone y verifica que el archivo y el checksum existan en destino.
#
# Variables requeridas:
#   BACKUP_DATABASE_URL        URL directa (libpq) de PostgreSQL. No usar el pooler.
#   BACKUP_TIER                daily | weekly | monthly | pre-migration
#   GDRIVE_FOLDER_ID           ID de la carpeta raíz de backups en Drive.
#   GDRIVE_SERVICE_ACCOUNT_JSON JSON completo de la cuenta de servicio.
#   PG_DUMP_DOCKER_IMAGE       Opcional. Si está definida, pg_dump corre en esa
#                              imagen oficial (por ejemplo postgres:18-bookworm).
#                              Si no, se usa el pg_dump del PATH.
#   BACKUP_FILE_PREFIX         Opcional. Prefijo del archivo generado; por defecto
#                              gestion-personal-production. El workflow usa
#                              gestion-personal-development para el environment de
#                              prueba, así un dump de prueba no se confunde con uno
#                              de Production.
#
# Nunca imprime la URL de la base ni el JSON de la cuenta de servicio.

set -Eeuo pipefail
set +x
umask 077

log() {
  printf '[%s] %s\n' "$(date -u '+%Y-%m-%dT%H:%M:%SZ')" "$*"
}

fail() {
  log "ERROR: $*" >&2
  exit 1
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || fail "Falta el comando requerido: $1"
}

require_variable() {
  local variable_name="$1"
  [[ -n "${!variable_name:-}" ]] || fail "Falta la variable requerida: ${variable_name}"
}

# macOS trae shasum; Ubuntu (GitHub Actions) trae sha256sum. Ambos escriben el
# checksum con el mismo formato "hash  archivo" y aceptan -c para verificarlo.
sha256_file() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1"
  else
    shasum -a 256 "$1"
  fi
}

require_variable BACKUP_DATABASE_URL
require_variable GDRIVE_FOLDER_ID
require_variable GDRIVE_SERVICE_ACCOUNT_JSON

readonly BACKUP_TIER="${BACKUP_TIER:-daily}"
case "$BACKUP_TIER" in
  daily|weekly|monthly|pre-migration) ;;
  *) fail "BACKUP_TIER debe ser daily, weekly, monthly o pre-migration" ;;
esac

readonly BACKUP_FILE_PREFIX="${BACKUP_FILE_PREFIX:-gestion-personal-production}"
[[ "$BACKUP_FILE_PREFIX" =~ ^[a-z0-9][a-z0-9-]*$ ]] ||
  fail "BACKUP_FILE_PREFIX sólo admite minúsculas, números y guiones"

[[ "$BACKUP_DATABASE_URL" =~ ^postgres(ql)?:// ]] ||
  fail "BACKUP_DATABASE_URL debe ser una URL de PostgreSQL"
[[ "$BACKUP_DATABASE_URL" != *"-pooler."* ]] ||
  fail "Usá el endpoint directo de Neon, no el endpoint -pooler"
[[ "$BACKUP_DATABASE_URL" != *"?schema="* && "$BACKUP_DATABASE_URL" != *"&schema="* ]] ||
  fail "Quitá el parámetro schema=...: es de Prisma y libpq lo rechaza"

require_command gzip
require_command rclone

if [[ -z "${PG_DUMP_DOCKER_IMAGE:-}" ]]; then
  require_command pg_dump
else
  require_command docker
  [[ "$PG_DUMP_DOCKER_IMAGE" =~ ^postgres:[0-9]+([.][0-9]+)?-bookworm$ ]] ||
    fail "PG_DUMP_DOCKER_IMAGE debe usar una imagen oficial como postgres:18-bookworm"
fi

readonly TIMESTAMP="$(date -u '+%Y-%m-%dT%H-%M-%SZ')"
readonly BACKUP_FILENAME="${BACKUP_FILE_PREFIX}_${TIMESTAMP}.sql.gz"
readonly CHECKSUM_FILENAME="${BACKUP_FILENAME}.sha256"
readonly TEMPORARY_DIRECTORY="$(mktemp -d)"
readonly BACKUP_PATH="${TEMPORARY_DIRECTORY}/${BACKUP_FILENAME}"
readonly CHECKSUM_PATH="${TEMPORARY_DIRECTORY}/${CHECKSUM_FILENAME}"
readonly SERVICE_ACCOUNT_PATH="${TEMPORARY_DIRECTORY}/google-service-account.json"
readonly RCLONE_CONFIG_PATH="${TEMPORARY_DIRECTORY}/rclone.conf"
readonly DATABASE_URL_PATH="${TEMPORARY_DIRECTORY}/database-url"

cleanup() {
  unset BACKUP_DATABASE_URL GDRIVE_SERVICE_ACCOUNT_JSON
  if [[ -n "${TEMPORARY_DIRECTORY:-}" && -d "$TEMPORARY_DIRECTORY" ]]; then
    rm -rf -- "$TEMPORARY_DIRECTORY"
  fi
}
trap cleanup EXIT

printf '%s' "$GDRIVE_SERVICE_ACCOUNT_JSON" > "$SERVICE_ACCOUNT_PATH"
unset GDRIVE_SERVICE_ACCOUNT_JSON

cat > "$RCLONE_CONFIG_PATH" <<EOF
[backup-drive]
type = drive
scope = drive
service_account_file = ${SERVICE_ACCOUNT_PATH}
root_folder_id = ${GDRIVE_FOLDER_ID}
EOF

export RCLONE_CONFIG="$RCLONE_CONFIG_PATH"

log "Iniciando backup lógico (${BACKUP_TIER})"

if [[ -n "${PG_DUMP_DOCKER_IMAGE:-}" ]]; then
  # La URL se pasa por archivo para que no quede en la línea de comandos.
  printf '%s\n' "$BACKUP_DATABASE_URL" > "$DATABASE_URL_PATH"
  unset BACKUP_DATABASE_URL
  docker run --rm \
    --volume "${DATABASE_URL_PATH}:/run/secrets/database-url:ro" \
    "$PG_DUMP_DOCKER_IMAGE" \
    sh -ceu \
    'IFS= read -r database_url < /run/secrets/database-url; [ -n "$database_url" ]; exec pg_dump --dbname="$database_url" "$@"' \
    sh \
      --format=plain \
      --encoding=UTF8 \
      --no-owner \
      --no-privileges \
      --no-password |
    gzip -9 > "$BACKUP_PATH"
else
  pg_dump \
    --dbname="$BACKUP_DATABASE_URL" \
    --format=plain \
    --encoding=UTF8 \
    --no-owner \
    --no-privileges \
    --no-password |
    gzip -9 > "$BACKUP_PATH"
fi

unset BACKUP_DATABASE_URL

gzip -t "$BACKUP_PATH"
[[ -s "$BACKUP_PATH" ]] || fail "El backup generado está vacío"

(
  cd "$TEMPORARY_DIRECTORY"
  sha256_file "$BACKUP_FILENAME" > "$CHECKSUM_FILENAME"
)

readonly REMOTE_DIRECTORY="${BACKUP_TIER}/${TIMESTAMP}"

log "Subiendo backup y checksum a Google Drive"
rclone copyto \
  "$BACKUP_PATH" \
  "backup-drive:${REMOTE_DIRECTORY}/${BACKUP_FILENAME}" \
  --drive-stop-on-upload-limit \
  --retries 3 \
  --low-level-retries 10 \
  --log-level NOTICE

rclone copyto \
  "$CHECKSUM_PATH" \
  "backup-drive:${REMOTE_DIRECTORY}/${CHECKSUM_FILENAME}" \
  --drive-stop-on-upload-limit \
  --retries 3 \
  --low-level-retries 10 \
  --log-level NOTICE

remote_listing="$(rclone lsf "backup-drive:${REMOTE_DIRECTORY}" --files-only)"
grep -Fxq "$BACKUP_FILENAME" <<< "$remote_listing" || fail "No se encontró el backup remoto"
grep -Fxq "$CHECKSUM_FILENAME" <<< "$remote_listing" || fail "No se encontró el checksum remoto"

log "Backup completado: ${BACKUP_TIER}/${TIMESTAMP}/${BACKUP_FILENAME}"
log "Backup y checksum verificados en el destino remoto"
