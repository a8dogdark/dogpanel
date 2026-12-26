#!/usr/bin/env bash
# DOGPANEL — utilidad de administración (instalada en /usr/local/sbin/dogpanel).
set -euo pipefail
CONF="/etc/dogpanel/install.conf"
ENVF="/etc/dogpanel/dogpanel.env"
[[ -f "$CONF" ]] || { echo "DOGPANEL no está instalado." >&2; exit 1; }
# shellcheck disable=SC1090
. "$CONF"

need_root() { [[ $EUID -eq 0 ]] || { echo "Ejecute: sudo dogpanel $*" >&2; exit 1; }; }

cli() {
  need_root "$@"
  local -a envs=()
  local line
  while IFS= read -r line; do
    [[ "$line" =~ ^[A-Z_][A-Z0-9_]*= ]] && envs+=("$line")
  done <"$ENVF"
  (cd / && runuser -u dogpanel -- env -i PATH=/usr/local/bin:/usr/bin:/bin HOME=/var/lib/dogpanel "${envs[@]}" \
    "$DP_NODE_BIN" "$DP_PREFIX/current/dist/api/cli.mjs" "$@")
}

usage() {
  cat <<USAGE
Uso: dogpanel <comando>

  status                 Estado de los servicios de DOGPANEL
  start | stop | restart Controla API y agente
  logs [api|agent]       Muestra los logs (journal) en vivo
  url                    Muestra la URL de acceso
  version                Versión instalada
  doctor                 Diagnóstico rápido (servicios, nginx, salud)
  reset-password <user>  Restablece la contraseña de un usuario del panel (pide la nueva)
  create-admin           Crea un administrador adicional (interactivo)
  mfa-reset <user>       Último recurso: quita el doble factor de un usuario (pide confirmación)
  component list|add X   Componentes opcionales (apache, mariadb, dbadmin, dns, mail)
  migrate                Aplica migraciones de base de datos pendientes
  update <bundle_dir>    Actualiza desde un paquete de versión descomprimido
  uninstall              Desinstala DOGPANEL (pide confirmación)
USAGE
}

read_pw() {
  local a b
  read -r -s -p "Nueva contraseña: " a </dev/tty; echo
  read -r -s -p "Repita la contraseña: " b </dev/tty; echo
  [[ "$a" == "$b" ]] || { echo "Las contraseñas no coinciden" >&2; exit 1; }
  printf '%s' "$a"
}

case "${1:-}" in
  status) systemctl --no-pager status dogpanel-agent dogpanel-api | sed -n '1,30p' ;;
  start|stop|restart) need_root "$@"; systemctl "$1" dogpanel-agent dogpanel-api; echo "OK" ;;
  logs) journalctl -u "dogpanel-${2:-api}" -f -n 100 ;;
  url) echo "https://${DP_ACCESS_IP}:${DP_PANEL_PORT}" ;;
  version) echo "DOGPANEL ${DP_VERSION}" ;;
  doctor)
    for s in dogpanel-agent dogpanel-api nginx postgresql; do printf '%-16s %s\n' "$s" "$(systemctl is-active "$s" 2>/dev/null || true)"; done
    nginx -t 2>&1 | tail -n1
    curl -fsS "http://127.0.0.1:${DP_API_PORT}/api/health" && echo || echo "API: sin respuesta"
    curl -kfsS "https://127.0.0.1:${DP_PANEL_PORT}/api/health" >/dev/null && echo "HTTPS ${DP_PANEL_PORT}: OK" || echo "HTTPS ${DP_PANEL_PORT}: sin respuesta"
    ;;
  reset-password)
    [[ -n "${2:-}" ]] || { usage; exit 1; }
    need_root "$@"
    pw="$(read_pw)"
    printf '%s\n' "$pw" | cli reset-password "$2"
    ;;
  mfa-reset)
    [[ -n "${2:-}" ]] || { usage; exit 1; }
    need_root "$@"
    echo "Esto quita el doble factor de «$2» y cierra sus sesiones. Verifique antes que quien lo pide es esa persona."
    read -r -p "Escriba el nombre de usuario para confirmar: " c </dev/tty
    printf '%s\n' "$c" | cli mfa-reset "$2"
    ;;
  create-admin)
    need_root "$@"
    read -r -p "Usuario: " u </dev/tty
    pw="$(read_pw)"
    read -r -p "Email (opcional): " e </dev/tty
    printf '%s\n%s\n%s\n' "$u" "$pw" "$e" | cli create-admin
    ;;
  migrate) cli migrate ;;
  component) exec bash "$DP_PREFIX/current/installer/component.sh" "${@:2}" ;;
  update) need_root "$@"; [[ -n "${2:-}" ]] || { echo "Indique el directorio del paquete descomprimido" >&2; exit 1; }; exec bash "$2/installer/update.sh" ;;
  uninstall) need_root "$@"; exec bash "$DP_PREFIX/current/installer/uninstall.sh" ;;
  ""|-h|--help|help) usage ;;
  *) usage; exit 1 ;;
esac
