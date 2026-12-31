#!/usr/bin/env bash
# =============================================================================
# DOGPANEL — actualización autorizada desde el panel
#
#   self-update.sh <versión aprobada>
#
# Lo lanza el agente en la unidad dogpanel-selfupdate. Vuelve a consultar los metadatos oficiales,
# descarga el paquete, comprueba tamaño, SHA-256 y contenido y ejecuta su update.sh (respaldo,
# migraciones, verificación y rollback).
# =============================================================================
set -Eeuo pipefail
umask 022

SCRIPT_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
. "${SCRIPT_DIR}/lib/common.sh"
. "${SCRIPT_DIR}/lib/recovery.sh"

METADATA_URL="https://raw.githubusercontent.com/a8dogdark/dogpanel/main/release.json"
# Solo root escribe aquí; el panel lo lee a través del agente.
SU_DIR="/var/lib/dogpanel-update"
SU_WORK=""
SU_FROM=""
SU_TO=""
SU_STARTED=""
SU_BACKUP=""

json_string() {
  local s="$1"
  s="${s//\\/\\\\}"
  s="${s//\"/\\\"}"
  s="$(printf '%s' "$s" | tr '\n\t' '  ' | tr -d '\000-\037')"
  printf '"%s"' "$s"
}

# write_status estado etapa [error] — escritura atómica.
write_status() {
  local finished=null err=null backup=null
  [[ "$1" == running ]] || finished="$(json_string "$(date -u +%FT%TZ)")"
  [[ -z "${3:-}" ]] || err="$(json_string "$3")"
  [[ -z "$SU_BACKUP" ]] || backup="$(json_string "$SU_BACKUP")"
  printf '{"state":"%s","stage":"%s","from":%s,"to":%s,"actor":%s,"startedAt":"%s","finishedAt":%s,"error":%s,"backup":%s}\n' \
    "$1" "$2" "$(json_string "$SU_FROM")" "$(json_string "$SU_TO")" "$(json_string "${DP_ACTOR:-root}")" \
    "$SU_STARTED" "$finished" "$err" "$backup" >"${SU_DIR}/status.json.new"
  mv -f "${SU_DIR}/status.json.new" "${SU_DIR}/status.json"
}

finish() {
  local code=$? stage state=failed message
  trap - EXIT
  set +e
  [[ -z "$SU_WORK" ]] || rm -rf -- "$SU_WORK"
  stage="$(cat "${SU_DIR}/stage" 2>/dev/null)"
  rm -f -- "${SU_DIR}/stage"
  if (( code == 0 )); then
    write_status succeeded finished
  else
    case "$stage" in
      rolled_back) state=rolled_back ;;
      rollback_failed) state=rollback_failed ;;
    esac
    message="$(grep -E '✖' "${SU_DIR}/current.log" 2>/dev/null | grep -vE 'Recuperando|Rollback' | head -n1 | sed 's/^.*✖[^ ]* //')"
    write_status "$state" finished "${message:-La actualización se interrumpió o falló (código ${code})}"
  fi
  cat "${SU_DIR}/status.json" >>"${SU_DIR}/history.jsonl"
}

stage() {
  printf '%s\n' "$1" >"${SU_DIR}/stage"
  write_status running "$1"
}

fetch() {
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --tlsv1.2 \
    --retry 3 --connect-timeout 15 --max-time "$1" --max-filesize "$2" -o "$3" "$4"
}

# Solo archivos y carpetas normales, dentro de dogpanel-<versión>/ y en las rutas esperadas.
validate_package() {
  local archive="$1" root="dogpanel-$2" listing names bad
  listing="$(tar -tvzf "$archive")" || die "El paquete está dañado o incompleto."
  names="$(tar -tzf "$archive")" || die "El paquete está dañado o incompleto."
  bad="$(awk '$1 !~ /^[-d]/' <<<"$listing" | head -n1)"
  [[ -z "$bad" ]] || die "El paquete contiene enlaces o archivos especiales."
  bad="$(grep -vE "^${root//./\\.}(/(VERSION|README\\.md|LICENSE|\\.env\\.example|(dist|database|installer|docs)(/.*)?)?)?\$" <<<"$names" | head -n1 || true)"
  [[ -z "$bad" ]] || die "El paquete contiene un archivo inesperado: ${bad}"
  if grep -qE '(^|/)\.\.(/|$)' <<<"$names"; then die "El paquete contiene rutas no permitidas."; fi
  local f
  for f in VERSION installer/update.sh installer/lib/recovery.sh dist/api/api.mjs dist/api/cli.mjs dist/agent/agent.mjs dist/web/index.html; do
    grep -qxF "${root}/${f}" <<<"$names" || die "Al paquete le falta ${f}."
  done
}

main() {
  SU_TO="${1:-}"
  [[ "$SU_TO" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "Uso: self-update.sh <MAJOR.MINOR.PATCH>"
  require_root "$@"
  cd /
  install -d -m 0700 "$SU_DIR"
  SU_FROM="$(conf_get DP_VERSION)" || die "No se encontró una instalación de DOGPANEL."
  local node url sha size out
  node="$(conf_get DP_NODE_BIN)"
  SU_STARTED="$(date -u +%FT%TZ)"
  : >"${SU_DIR}/current.log"
  exec >>"${SU_DIR}/current.log" 2>&1
  DP_LOG_FILE="${DP_LOGDIR}/update.log"
  trap finish EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP

  stage checking
  # Dentro de la trampa: si hay otra instalación en curso, el motivo se ve en el panel.
  update_lock
  SU_WORK="$(mktemp -d /var/tmp/dogpanel-update.XXXXXX)"
  fetch 60 524288 "${SU_WORK}/release.json" "$METADATA_URL" || die "No se pudieron descargar los metadatos oficiales."
  out="$("$node" "${DP_PREFIX}/current/dist/api/cli.mjs" release-verify "${SU_WORK}/release.json" "$SU_FROM" "$SU_TO" 2>&1)" ||
    die "$out"
  { read -r url; read -r sha; read -r size; } <<<"$out"

  local free
  free="$(df -Pk "$DP_BACKUPS" /var/tmp 2>/dev/null | awk 'NR>1 {print $4}' | sort -n | head -n1)"
  [[ ! "$free" =~ ^[0-9]+$ ]] || (( free > size * 8 / 1024 + 102400 )) || die "No hay espacio libre suficiente para descargar y respaldar."
  stage downloading
  info "Descargando ${url}"
  fetch 900 "$size" "${SU_WORK}/package.tar.gz" "$url" || die "No se pudo descargar el paquete oficial."

  stage validating
  [[ "$(stat -c %s "${SU_WORK}/package.tar.gz")" == "$size" ]] || die "La descarga está incompleta."
  [[ "$(sha256sum "${SU_WORK}/package.tar.gz" | awk '{print $1}')" == "$sha" ]] || die "La suma SHA-256 del paquete NO coincide."
  validate_package "${SU_WORK}/package.tar.gz" "$SU_TO"
  mkdir "${SU_WORK}/x"
  tar -xzf "${SU_WORK}/package.tar.gz" -C "${SU_WORK}/x" --no-same-owner --no-same-permissions
  [[ "$(tr -d '[:space:]' <"${SU_WORK}/x/dogpanel-${SU_TO}/VERSION")" == "$SU_TO" ]] || die "La versión del paquete no coincide."
  ok "Paquete verificado (SHA-256 y contenido)."

  SU_BACKUP="${DP_BACKUPS}/panel-upgrade-$(date +%Y%m%d-%H%M%S)-${SU_FROM}"
  stage backup
  DP_FROM_PANEL=1 DP_STAGE_FILE="${SU_DIR}/stage" DP_BACKUP_PATH="$SU_BACKUP" \
    bash "${SU_WORK}/x/dogpanel-${SU_TO}/installer/update.sh" --yes
}

[[ "${BASH_SOURCE[0]}" != "$0" ]] || main "$@"
