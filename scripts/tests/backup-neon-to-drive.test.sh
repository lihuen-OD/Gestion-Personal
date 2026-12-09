#!/usr/bin/env bash

# Prueba local de scripts/backup-neon-to-drive.sh, sin red ni credenciales reales.
#
# Reemplaza docker, pg_dump y rclone por mocks en el PATH:
#   - docker/pg_dump emulan un dump exitoso, un fallo de autenticación, un fallo de
#     Docker o un dump con avisos, y escriben en stderr datos de conexión ficticios
#     (host, IP, usuario, fragmento de datos) como haría libpq.
#   - rclone copia a una carpeta temporal en lugar de Google Drive.
# Sí usa gzip y sha256sum/shasum reales, así que valida generación, compresión,
# checksum y la "subida" con sus rutas remotas.
#
# Uso: bash scripts/tests/backup-neon-to-drive.test.sh

set -Eeuo pipefail

readonly SCRIPT_DIRECTORY="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
readonly BACKUP_SCRIPT="${SCRIPT_DIRECTORY}/../backup-neon-to-drive.sh"
readonly WORK_DIRECTORY="$(mktemp -d)"
trap 'rm -rf -- "$WORK_DIRECTORY"' EXIT

readonly MOCK_BIN="${WORK_DIRECTORY}/bin"
mkdir -p "$MOCK_BIN"

# Valores ficticios. Ninguno corresponde a una base o cuenta real.
readonly FAKE_HOST="ep-fake-endpoint-123456.us-east-2.aws.neon.tech"
readonly FAKE_ENDPOINT="ep-fake-endpoint-123456"
readonly FAKE_USER="gp_backup_fake"
readonly FAKE_PASSWORD_ENCODED="s3cr%2Fet-fake"
readonly FAKE_PASSWORD_DECODED="s3cr/et-fake"
readonly FAKE_DATABASE="fakedb"
readonly FAKE_IP="203.0.113.45"
readonly FAKE_DATA="DNI 12345678"
readonly FAKE_URL="postgresql://${FAKE_USER}:${FAKE_PASSWORD_ENCODED}@${FAKE_HOST}/${FAKE_DATABASE}?sslmode=require"
readonly PINNED_IMAGE="postgres:18-bookworm@sha256:$(printf 'a%.0s' {1..64})"
readonly SENSITIVE_VALUES=(
  "$FAKE_HOST" "$FAKE_ENDPOINT" "$FAKE_USER" "$FAKE_PASSWORD_ENCODED"
  "$FAKE_PASSWORD_DECODED" "$FAKE_DATABASE" "$FAKE_IP" "$FAKE_DATA"
)

# Emula pg_dump según MOCK_DUMP_MODE. Común a los mocks de docker y pg_dump.
cat > "${MOCK_BIN}/mock-dump-behaviour" <<'EOF'
#!/usr/bin/env bash
set -u
host_line="connection to server at \"${MOCK_FAKE_HOST}\" (${MOCK_FAKE_IP}), port 5432 failed"
case "${MOCK_DUMP_MODE:-success}" in
  success)
    printf -- '-- PostgreSQL database dump\nCREATE TABLE public."Employee" (id integer);\n'
    ;;
  warn)
    printf -- '-- PostgreSQL database dump\nCREATE TABLE public."Employee" (id integer);\n'
    printf 'pg_dump: warning: %s; user "%s"\n' "$host_line" "$MOCK_FAKE_USER" >&2
    ;;
  auth)
    printf 'pg_dump: error: %s: FATAL:  password authentication failed for user "%s"\n' \
      "$host_line" "$MOCK_FAKE_USER" >&2
    printf 'DETAIL: row (%s) database %s\n' "$MOCK_FAKE_DATA" "$MOCK_FAKE_DATABASE" >&2
    exit 1
    ;;
  connect)
    printf 'pg_dump: error: %s: Connection refused\n' "$host_line" >&2
    exit 1
    ;;
  docker)
    printf 'docker: Error response from daemon: failed for %s.\n' "$MOCK_FAKE_HOST" >&2
    exit 125
    ;;
esac
EOF

cat > "${MOCK_BIN}/docker" <<'EOF'
#!/usr/bin/env bash
set -u
printf '%s\n' "$*" >> "${MOCK_LOG_DIRECTORY}/docker.argv"
case "$1" in
  pull)
    printf 'sha256:mock\n'
    ;;
  run)
    volume=""
    previous=""
    for argument in "$@"; do
      [[ "$previous" == "--volume" ]] && volume="$argument"
      previous="$argument"
    done
    source_path="${volume%%:*}"
    [[ -r "$source_path" ]] || { echo "mock docker: falta el archivo de la URL" >&2; exit 125; }
    IFS= read -r database_url < "$source_path"
    [[ "$database_url" == "$MOCK_EXPECTED_URL" ]] || { echo "mock docker: URL inesperada" >&2; exit 125; }
    exec mock-dump-behaviour
    ;;
  *)
    echo "mock docker: subcomando no soportado: $1" >&2
    exit 2
    ;;
esac
EOF

cat > "${MOCK_BIN}/pg_dump" <<'EOF'
#!/usr/bin/env bash
set -u
printf '%s\n' "$*" >> "${MOCK_LOG_DIRECTORY}/pg_dump.argv"
exec mock-dump-behaviour
EOF

cat > "${MOCK_BIN}/rclone" <<'EOF'
#!/usr/bin/env bash
set -u
printf '%s\n' "$*" >> "${MOCK_LOG_DIRECTORY}/rclone.argv"
grep -qx 'type = drive' "$RCLONE_CONFIG" || { echo "mock rclone: config sin type = drive" >&2; exit 1; }
grep -q '^root_folder_id = ' "$RCLONE_CONFIG" || { echo "mock rclone: config sin root_folder_id" >&2; exit 1; }
case "$1" in
  copyto)
    destination="${3#backup-drive:}"
    mkdir -p "${MOCK_DRIVE_DIRECTORY}/$(dirname "$destination")"
    cp "$2" "${MOCK_DRIVE_DIRECTORY}/${destination}"
    ;;
  lsf)
    ls -1 "${MOCK_DRIVE_DIRECTORY}/${2#backup-drive:}"
    ;;
  *)
    echo "mock rclone: subcomando no soportado: $1" >&2
    exit 2
    ;;
esac
EOF

chmod +x "${MOCK_BIN}"/*

failures=0
passes=0

pass() { passes=$((passes + 1)); printf 'ok    %s\n' "$1"; }
fail_test() { failures=$((failures + 1)); printf 'FAIL  %s\n' "$1"; }
check() { if eval "$2"; then pass "$1"; else fail_test "$1"; fi; }

# Ejecuta el script de backup con un entorno mínimo. Deja la salida combinada en
# $CASE_DIRECTORY/output y el código de salida en $status.
run_backup() {
  local mode="$1"
  shift
  CASE_DIRECTORY="$(mktemp -d "${WORK_DIRECTORY}/case.XXXXXX")"
  mkdir -p "${CASE_DIRECTORY}/drive" "${CASE_DIRECTORY}/logs"
  set +e
  env -i \
    PATH="${MOCK_BIN}:/usr/bin:/bin:/usr/sbin:/sbin" \
    HOME="$CASE_DIRECTORY" \
    TMPDIR="$CASE_DIRECTORY" \
    MOCK_DUMP_MODE="$mode" \
    MOCK_LOG_DIRECTORY="${CASE_DIRECTORY}/logs" \
    MOCK_DRIVE_DIRECTORY="${CASE_DIRECTORY}/drive" \
    MOCK_EXPECTED_URL="$FAKE_URL" \
    MOCK_FAKE_HOST="$FAKE_HOST" \
    MOCK_FAKE_IP="$FAKE_IP" \
    MOCK_FAKE_USER="$FAKE_USER" \
    MOCK_FAKE_DATA="$FAKE_DATA" \
    MOCK_FAKE_DATABASE="$FAKE_DATABASE" \
    BACKUP_DATABASE_URL="$FAKE_URL" \
    BACKUP_TIER=daily \
    GDRIVE_FOLDER_ID=fake-folder-id \
    GDRIVE_SERVICE_ACCOUNT_JSON='{"type":"service_account","client_email":"fake@example.invalid"}' \
    "$@" \
    bash "$BACKUP_SCRIPT" > "${CASE_DIRECTORY}/output" 2>&1
  status=$?
  set -e
}

# Salida visible en un log de Actions: el runner oculta las líneas ::add-mask::.
visible_output() {
  grep -v '^::add-mask::' "${CASE_DIRECTORY}/output" || true
}

no_sensitive_values_visible() {
  local value
  for value in "${SENSITIVE_VALUES[@]}"; do
    if visible_output | grep -qF -- "$value"; then
      printf '      valor sensible visible: %s\n' "$value"
      return 1
    fi
  done
}

uploaded_backup() {
  find "${CASE_DIRECTORY}/drive" -name '*.sql.gz' -type f | head -n 1
}

# --- Protocolo de comandos de GitHub Actions ---------------------------------
# El runner decodifica %0D, %0A y %25 (en ese orden) en los datos de ::add-mask::
# y enmascara el log línea por línea.

unescape_command_data() {
  local value="$1"
  value="${value//%0D/$'\r'}"
  value="${value//%0A/$'\n'}"
  value="${value//%25/%}"
  printf '%s' "$value"
}

# Cada línea ::add-mask:: debe ser un comando válido: sólo %25, %0D o %0A como
# escapes y ningún CR crudo (un LF crudo ya la habría partido en dos líneas).
mask_commands_are_valid() {
  local line data
  while IFS= read -r line; do
    [[ "$line" == ::add-mask::* ]] || continue
    data="${line#::add-mask::}"
    if [[ -z "$data" || "$data" == *$'\r'* ]] ||
      printf '%s' "$data" | grep -qE '%($|[^0-9A-F]|.$|[0-9A-F][^0-9A-F])' ||
      printf '%s' "$data" | grep -oE '%[0-9A-F]{2}' | grep -qvE '^%(25|0D|0A)$'; then
      printf '      comando inválido: %q\n' "$line"
      return 1
    fi
  done < "${CASE_DIRECTORY}/output"
}

# Valores que el runner registraría como secretos.
registered_masks() {
  local line
  while IFS= read -r line; do
    [[ "$line" == ::add-mask::* ]] || continue
    unescape_command_data "${line#::add-mask::}"
    printf '\0'
  done < "${CASE_DIRECTORY}/output"
}

fragment_is_masked() {
  local fragment="$1" mask
  while IFS= read -r -d '' mask; do
    [[ "$mask" == "$fragment" ]] && return 0
  done < <(registered_masks)
  printf '      fragmento no registrado como secreto: %q\n' "$fragment"
  return 1
}

# Ningún fragmento puede aparecer en una línea que no sea un comando ::add-mask::
# (las líneas de comando el runner las oculta del log).
fragments_not_visible() {
  local fragment
  for fragment in "$@"; do
    if visible_output | grep -qF -- "$fragment"; then
      printf '      fragmento visible: %q\n' "$fragment"
      return 1
    fi
  done
}

echo "== Docker, dump exitoso, GitHub Actions"
run_backup success GITHUB_ACTIONS=true PG_DUMP_DOCKER_IMAGE="$PINNED_IMAGE"
check "termina con código 0" '[[ $status -eq 0 ]]'
backup_file="$(uploaded_backup)"
check "sube el backup con prefijo y tier" '[[ "$backup_file" == "${CASE_DIRECTORY}/drive/daily/"*/gestion-personal-production_*.sql.gz ]]'
check "el backup es gzip válido" 'gzip -t "$backup_file"'
check "el SQL contiene la tabla sembrada" 'gzip -dc "$backup_file" | grep -q "CREATE TABLE public.\"Employee\""'
check "el checksum remoto verifica" '(cd "$(dirname "$backup_file")" && { sha256sum -c "$(basename "$backup_file").sha256" 2>/dev/null || shasum -a 256 -c "$(basename "$backup_file").sha256"; } >/dev/null)'
check "descarga la imagen por digest" 'grep -qF "pull --quiet ${PINNED_IMAGE}" "${CASE_DIRECTORY}/logs/docker.argv"'
check "docker run no descarga por su cuenta" 'grep -q "^run --rm --pull never " "${CASE_DIRECTORY}/logs/docker.argv"'
check "la URL no aparece en los argumentos de docker" '! grep -qF -- "$FAKE_PASSWORD_ENCODED" "${CASE_DIRECTORY}/logs/docker.argv"'
for value in "$FAKE_URL" "$FAKE_USER" "$FAKE_PASSWORD_ENCODED" "$FAKE_PASSWORD_DECODED" "$FAKE_HOST" "$FAKE_ENDPOINT" "$FAKE_DATABASE"; do
  check "enmascara ${value}" 'fragment_is_masked "$value"'
done
check "los comandos ::add-mask:: son válidos" 'mask_commands_are_valid'
check "informa el éxito" 'visible_output | grep -q "Backup y checksum verificados en el destino remoto"'
check "no muestra datos de conexión" 'no_sensitive_values_visible'

echo "== Docker, autenticación rechazada"
run_backup auth GITHUB_ACTIONS=true PG_DUMP_DOCKER_IMAGE="$PINNED_IMAGE"
check "termina con error" '[[ $status -ne 0 ]]'
check "informa una causa genérica" 'visible_output | grep -q "pg_dump falló: autenticación rechazada"'
check "informa que el backup no se generó" 'visible_output | grep -q "El backup no se generó (código 1)"'
check "no muestra host, IP, usuario ni datos" 'no_sensitive_values_visible'
check "no sube nada a Drive" '[[ -z "$(find "${CASE_DIRECTORY}/drive" -type f)" ]]'

echo "== Docker, sin conexión"
run_backup connect PG_DUMP_DOCKER_IMAGE="$PINNED_IMAGE"
check "informa fallo de conexión" 'visible_output | grep -q "no se pudo conectar con el servidor PostgreSQL"'
check "no muestra host ni IP" 'no_sensitive_values_visible'

echo "== Docker no inicia el contenedor"
run_backup docker PG_DUMP_DOCKER_IMAGE="$PINNED_IMAGE"
check "termina con error" '[[ $status -ne 0 ]]'
check "informa error de Docker" 'visible_output | grep -q "Docker no pudo iniciar el contenedor"'
check "no muestra el host" 'no_sensitive_values_visible'

echo "== Dump exitoso con avisos en stderr"
run_backup warn PG_DUMP_DOCKER_IMAGE="$PINNED_IMAGE"
check "termina con código 0" '[[ $status -eq 0 ]]'
check "informa avisos sin mostrarlos" 'visible_output | grep -q "emitió 1 línea(s) de aviso; no se muestran"'
check "no muestra datos de conexión" 'no_sensitive_values_visible'

echo "== Imagen sin digest"
run_backup success PG_DUMP_DOCKER_IMAGE="postgres:18-bookworm"
check "rechaza la imagen sólo por tag" '[[ $status -ne 0 ]] && grep -q "fijada por digest" "${CASE_DIRECTORY}/output"'
check "no ejecuta docker" '[[ ! -e "${CASE_DIRECTORY}/logs/docker.argv" ]]'

echo "== pg_dump local (sin Docker), fuera de GitHub Actions"
run_backup success
check "termina con código 0" '[[ $status -eq 0 ]]'
check "sube el backup" '[[ -n "$(uploaded_backup)" ]]'
check "no emite ::add-mask:: fuera de Actions" '! grep -q "^::add-mask::" "${CASE_DIRECTORY}/output"'

echo "== pg_dump local, autenticación rechazada"
run_backup auth
check "termina con error sin mostrar datos" '[[ $status -ne 0 ]] && no_sensitive_values_visible'

echo "== Credencial con %, CR, LF y caracteres codificados en la URL"
readonly TRICKY_USER_ENCODED="fakeuser%0Asecondline"
readonly TRICKY_PASSWORD_ENCODED="fa%25ke%0Apwline2%0Dpwline3%2Fx%40y%3Az"
readonly TRICKY_URL="postgresql://${TRICKY_USER_ENCODED}:${TRICKY_PASSWORD_ENCODED}@${FAKE_HOST}/${FAKE_DATABASE}?sslmode=require"
readonly TRICKY_FRAGMENTS=(
  "$TRICKY_USER_ENCODED" "$TRICKY_PASSWORD_ENCODED"
  "fakeuser" "secondline" "fa%ke" "pwline2" "pwline3/x@y:z"
)
run_backup success GITHUB_ACTIONS=true BACKUP_DATABASE_URL="$TRICKY_URL"
check "termina con código 0" '[[ $status -eq 0 ]]'
check "los comandos ::add-mask:: son válidos" 'mask_commands_are_valid'
check "registra la URL completa" 'fragment_is_masked "$TRICKY_URL"'
check "registra el usuario decodificado completo" 'fragment_is_masked "fakeuser"$'"'"'\n'"'"'"secondline"'
check "registra la contraseña decodificada completa" 'fragment_is_masked "fa%ke"$'"'"'\n'"'"'"pwline2"$'"'"'\r'"'"'"pwline3/x@y:z"'
for fragment in "${TRICKY_FRAGMENTS[@]}"; do
  check "registra ${fragment}" 'fragment_is_masked "$fragment"'
done
check "ningún fragmento queda visible" 'fragments_not_visible "${TRICKY_FRAGMENTS[@]}"'

echo "== Credencial con CR y LF literales y salto de línea final"
readonly RAW_PASSWORD="rawpw-part1"$'\n'"rawpw-part2"$'\r'"rawpw-%25tail"
readonly RAW_URL="postgresql://${FAKE_USER}:${RAW_PASSWORD}@${FAKE_HOST}/${FAKE_DATABASE}"$'\n'
readonly RAW_FRAGMENTS=("rawpw-part1" "rawpw-part2" "rawpw-%25tail" "rawpw-%tail")
run_backup auth GITHUB_ACTIONS=true BACKUP_DATABASE_URL="$RAW_URL"
check "termina con error" '[[ $status -ne 0 ]]'
check "los comandos ::add-mask:: son válidos" 'mask_commands_are_valid'
check "registra la contraseña completa" 'fragment_is_masked "$RAW_PASSWORD"'
for fragment in "${RAW_FRAGMENTS[@]}"; do
  check "registra ${fragment}" 'fragment_is_masked "$fragment"'
done
check "ningún fragmento queda visible" 'fragments_not_visible "${RAW_FRAGMENTS[@]}"'
check "no muestra datos de conexión" 'no_sensitive_values_visible'

printf '\n%d ok, %d fallas\n' "$passes" "$failures"
(( failures == 0 ))
