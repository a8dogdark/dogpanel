#!/bin/sh
# DOGPANEL — envoltorio de tareas cron. Ejecuta /etc/dogpanel/cron/<id>.sh como el
# usuario del sitio (cron.d ya lo invoca con ese usuario) y registra salida y código.
set -u
id="${1:-}"
case "$id" in
  ""|*[!0-9a-f-]*) echo "dogpanel-cron: id inválido" >&2; exit 2 ;;
esac
script="/etc/dogpanel/cron/${id}.sh"
log="/var/log/dogpanel/cron/${id}.log"
[ -f "$script" ] || { echo "dogpanel-cron: tarea inexistente" >&2; exit 2; }
[ "$(id -u)" -ne 0 ] || { echo "dogpanel-cron: no se ejecutan tareas como root" >&2; exit 3; }

# Limitar el tamaño del log (conserva los últimos 512 KB).
if [ -f "$log" ] && [ "$(wc -c <"$log")" -gt 1048576 ]; then
  tmp="$(mktemp)" && tail -c 524288 "$log" >"$tmp" && cat "$tmp" >"$log"
  rm -f "$tmp"
fi

echo "=== START $(date -u +%Y-%m-%dT%H:%M:%SZ)" >>"$log"
/bin/sh "$script" >>"$log" 2>&1
rc=$?
echo "=== END $(date -u +%Y-%m-%dT%H:%M:%SZ) exit=${rc}" >>"$log"
exit "$rc"
