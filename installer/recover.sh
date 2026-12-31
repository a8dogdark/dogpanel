#!/usr/bin/env bash
# =============================================================================
# DOGPANEL — recupera una actualización que murió sin poder revertirse (kill -9,
# falta de memoria, corte de luz). Lo lanza dogpanel-recover.service desde la
# copia guardada junto al respaldo. No hace nada si no hay ninguna pendiente.
# =============================================================================
set -Eeuo pipefail
umask 022

SCRIPT_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
TPL_DIR="${SCRIPT_DIR}/templates"
. "${SCRIPT_DIR}/lib/common.sh"
. "${SCRIPT_DIR}/lib/configure.sh"
. "${SCRIPT_DIR}/lib/recovery.sh"

require_root "$@"
cd /
[[ -s "$DP_PENDING" ]] || exit 0
# Si hay una actualización viva, el pendiente es suyo.
if [[ "${DP_LOCK_HELD:-0}" != 1 ]] && have flock; then
  exec 9>"$DP_LOCK_FILE"
  flock -w 30 9 || exit 0
  [[ -s "$DP_PENDING" ]] || exit 0
fi
export DP_LOCK_HELD=1
# La descarga a medias de la actualización muerta también sobra (con el bloqueo, nadie más la usa).
rm -rf -- /var/tmp/dogpanel-update.??????
DP_LOG_FILE="${DP_LOGDIR}/update.log"
bk="$(<"$DP_PENDING")"
[[ -s "${bk}/dogpanel.dump" && -s "${bk}/recover.env" ]] || die "Actualización pendiente sin respaldo válido: ${bk}"
. "${bk}/recover.env"
warn "Se encontró una actualización interrumpida."
if restore_panel "$bk"; then
  state=rolled_back
  message="La actualización se interrumpió; se recuperó la versión anterior."
  ok "$message"
else
  state=rollback_failed
  message="La actualización se interrumpió y la recuperación quedó incompleta. Respaldo: ${bk}"
  error "$message"
fi
rollback_disarm
# El panel muestra el resultado real, no "en curso".
status="${DP_SU_DIR}/status.json"
if [[ -f "$status" ]] && grep -q '"state":"running"' "$status"; then
  sed -i -e "s/\"state\":\"running\"/\"state\":\"${state}\"/" -e "s#\"error\":null#\"error\":\"${message//#/}\"#" \
    -e 's/"stage":"[a-z]*"/"stage":"finished"/' \
    -e "s/\"finishedAt\":null/\"finishedAt\":\"$(date -u +%FT%TZ)\"/" "$status"
  cat "$status" >>"${DP_SU_DIR}/history.jsonl"
  rm -f -- "${DP_SU_DIR}/stage"
fi
[[ "$state" == rolled_back ]]
