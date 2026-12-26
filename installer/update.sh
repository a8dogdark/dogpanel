#!/usr/bin/env bash
# =============================================================================
# DOGPANEL — actualizador
#
#   sudo ./installer/update.sh [--yes] [--force]
#
# Se ejecuta desde el paquete de la NUEVA versión descomprimido.
#  1. Verifica la instalación actual y las versiones.
#  2. Respalda configuración (/etc/dogpanel) y la base de datos del panel.
#  3. Instala la nueva versión junto a la anterior (/opt/dogpanel/releases/<ver>).
#  4. Ejecuta migraciones, regenera unidades/Nginx (con copia .bak si cambian) y reinicia.
#  5. Verifica la salud; si falla, revierte código, BD y configuración automáticamente.
# Las personalizaciones se conservan: drop-ins de systemd (systemctl edit), nginx-panel-custom.conf,
# dogpanel.env (se respalda antes de regenerarse) y el certificado TLS (nunca se reemplaza).
# =============================================================================
set -Eeuo pipefail
umask 022

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUNDLE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
TPL_DIR="${SCRIPT_DIR}/templates"
. "${SCRIPT_DIR}/lib/common.sh"
. "${SCRIPT_DIR}/lib/detect.sh"
. "${SCRIPT_DIR}/lib/packages.sh"
. "${SCRIPT_DIR}/lib/configure.sh"
. "${SCRIPT_DIR}/lib/almalinux.sh"

OPT_FORCE=0
while (( $# )); do
  case "$1" in
    -y|--yes) DP_ASSUME_YES=1 ;;
    --force) OPT_FORCE=1 ;;
    -h|--help) echo "Uso: sudo $0 [--yes] [--force]"; exit 0 ;;
    *) die "Opción desconocida: $1" ;;
  esac
  shift
done

require_root "$@"
cd /
[[ -f "$DP_CONF" ]] || die "No se encontró una instalación de DOGPANEL (${DP_CONF}). Use install.sh."
DP_LOG_FILE="${DP_LOGDIR}/update.log"
touch "$DP_LOG_FILE"; chmod 0640 "$DP_LOG_FILE"
log_raw "======== Actualización iniciada ========"
banner

# ---------- Estado actual ----------
OLD_VERSION="$(conf_get DP_VERSION)"
OLD_RELEASE="$(readlink -f "${DP_PREFIX}/current")"
NODE_BIN="$(conf_get DP_NODE_BIN)"
PROFILE="$(conf_get DP_PROFILE)"
PANEL_PORT="$(conf_get DP_PANEL_PORT)"
API_PORT="$(conf_get DP_API_PORT)"
ACCESS_IP="$(conf_get DP_ACCESS_IP)"
ACCESS_IP_URL="$ACCESS_IP"
ALLOWED_SOURCES="$(conf_get DP_ALLOWED)"
MAX_UPLOAD_MB="$(sed -n 's/^DOGPANEL_MAX_UPLOAD_MB=//p' "$DP_ENV" 2>/dev/null || echo 50)"
MAX_UPLOAD_MB="${MAX_UPLOAD_MB:-50}"
PUBLIC_SITE="$(conf_get DP_PUBLIC_SITE 2>/dev/null || true)"
apply_profile "$PROFILE"
detect_os
detect_pkg_manager
detect_network
detect_selinux

resolve_artifacts || die "El paquete no contiene artefactos compilados (dist/)."
DP_VERSION="$(bundle_version)"
[[ "$DP_VERSION" =~ ^[0-9A-Za-z.+-]+$ ]] || die "Versión inválida en el paquete"

title "Actualización"
printf '  %-20s %s\n' "Versión instalada:" "$OLD_VERSION ($OLD_RELEASE)"
printf '  %-20s %s\n' "Nueva versión:" "$DP_VERSION"
if [[ "$OLD_VERSION" == "$DP_VERSION" && "$OPT_FORCE" != 1 ]]; then
  ok "DOGPANEL ya está en la versión ${DP_VERSION}. Use --force para reinstalarla."
  exit 0
fi
if ! ver_ge "$DP_VERSION" "$OLD_VERSION" && [[ "$OPT_FORCE" != 1 ]]; then
  die "La versión del paquete (${DP_VERSION}) es anterior a la instalada (${OLD_VERSION}). Use --force para degradar."
fi
plan_node
ver_ge "$(node_version_of "$NODE_BIN")" "$NODE_MIN" || die "Node.js en ${NODE_BIN} es anterior a ${NODE_MIN}; reinstale con install.sh"
confirm "¿Actualizar DOGPANEL de ${OLD_VERSION} a ${DP_VERSION}?" s || { info "Cancelado."; exit 0; }

# ---------- Respaldo ----------
title "Respaldo previo"
BK="${DP_BACKUPS}/panel-upgrade-$(date +%Y%m%d-%H%M%S)-${OLD_VERSION}"
install -d -m 0700 "$BK"
tar -czf "${BK}/etc-dogpanel.tar.gz" -C / etc/dogpanel 2>>"$DP_LOG_FILE"
for f in "${DP_UNIT_DIR}/dogpanel-api.service" "${DP_UNIT_DIR}/dogpanel-agent.service" "$DP_NGINX_PANEL" "$DP_NGINX_SITES" "$DP_NGINX_PUBLIC"; do
  [[ -f "$f" ]] && cp -a "$f" "$BK/"
done
(cd / && runuser -u "$DP_USER" -- pg_dump -h /var/run/postgresql -Fc -d "$DP_USER") >"${BK}/dogpanel.dump" 2>>"$DP_LOG_FILE" \
  || die "No se pudo respaldar la base de datos del panel; actualización abortada sin cambios."
chmod 0600 "$BK"/*
ok "Respaldo en ${BK} (configuración, unidades, Nginx y base de datos)"

ROLLED_BACK=0
rollback() {
  # Un fallo dentro de una subshell llega aquí primero: se deja que aborte el script principal,
  # que es quien debe revertir (si no, la actualización continuaría tras el rollback).
  (( BASH_SUBSHELL == 0 )) || return 0
  trap - ERR
  [[ "$ROLLED_BACK" == 1 ]] && return
  ROLLED_BACK=1
  error "La actualización falló. Revirtiendo a ${OLD_VERSION}…"
  systemctl stop dogpanel-api.service dogpanel-agent.service >>"$DP_LOG_FILE" 2>&1 || true
  ln -sfn "$OLD_RELEASE" "${DP_PREFIX}/current"
  tar -xzf "${BK}/etc-dogpanel.tar.gz" -C / >>"$DP_LOG_FILE" 2>&1 || true
  for f in dogpanel-api.service dogpanel-agent.service; do [[ -f "${BK}/${f}" ]] && cp -a "${BK}/${f}" "${DP_UNIT_DIR}/${f}"; done
  [[ -f "${BK}/$(basename "$DP_NGINX_PANEL")" ]] && cp -a "${BK}/$(basename "$DP_NGINX_PANEL")" "$DP_NGINX_PANEL"
  [[ -f "${BK}/$(basename "$DP_NGINX_SITES")" ]] && cp -a "${BK}/$(basename "$DP_NGINX_SITES")" "$DP_NGINX_SITES"
  if [[ -f "${BK}/$(basename "$DP_NGINX_PUBLIC")" ]]; then cp -a "${BK}/$(basename "$DP_NGINX_PUBLIC")" "$DP_NGINX_PUBLIC"
  else rm -f "$DP_NGINX_PUBLIC"; restore_stock_default_site; fi
  systemctl daemon-reload || true
  # La copia solo la puede leer root: se entrega por la entrada estándar.
  if (cd / && runuser -u "$DP_USER" -- pg_restore -h /var/run/postgresql --clean --if-exists -d "$DP_USER") <"${BK}/dogpanel.dump" >>"$DP_LOG_FILE" 2>&1; then
    ok "Base de datos restaurada"
  else
    warn "pg_restore informó errores; revise ${DP_LOG_FILE}. Respaldo: ${BK}/dogpanel.dump"
  fi
  nginx -t >>"$DP_LOG_FILE" 2>&1 && systemctl reload nginx || true
  systemctl start dogpanel-agent.service dogpanel-api.service || true
  conf_set DP_VERSION "$OLD_VERSION"
  error "Rollback completado: DOGPANEL ${OLD_VERSION} restaurado. Registro: ${DP_LOG_FILE}"
  exit 1
}
trap rollback ERR

# ---------- Actualización ----------
title "Instalando ${DP_VERSION}"
# shellcheck disable=SC2046
pkg_install $(pkgs_hosting) nftables
install_release
ensure_mfa_key
write_env_file
write_units
configure_isolation
configure_nginx
configure_selinux
if [[ "$PUBLIC_SITE" == 1 ]]; then
  configure_public_site
  conf_set DP_PUBLIC_DEFAULT_DISABLED "${PUBLIC_DEFAULT_DISABLED:-0}"
fi
repair_sites
install_support_files
run_migrations
start_services
conf_set DP_VERSION "$DP_VERSION"
conf_set DP_UPDATED_AT "$(date -u +%FT%TZ)"

title "Verificación"
if ! health_check; then
  error "Prueba de salud fallida (API=${HEALTH_API} HTTPS=${HEALTH_HTTPS} UI=${HEALTH_UI})"
  rollback
fi
trap - ERR
[[ -n "$PUBLIC_SITE" ]] || info "Nuevo: web pública en los puertos 80/443. Para publicarla: sudo bash ${DP_PREFIX}/current/installer/install.sh --public-site"
ok "Servicios activos y panel respondiendo en https://${ACCESS_IP_URL}:${PANEL_PORT}"

# Conservar las 3 versiones más recientes.
mapfile -t releases < <(ls -1dt "${DP_PREFIX}/releases/"*/ 2>/dev/null | sed 's#/$##')
cur="$(readlink -f "${DP_PREFIX}/current")"
for r in "${releases[@]:3}"; do
  [[ "$r" != "$cur" ]] && rm -rf -- "$r" && info "Versión antigua eliminada: $(basename "$r")"
done

printf '\n%s\n' "${C_GREEN}${C_BOLD}  ✔ DOGPANEL actualizado a ${DP_VERSION}${C_RESET}"
echo "  Respaldo previo: ${BK}"
echo "  Revertir manualmente: ln -sfn ${OLD_RELEASE} ${DP_PREFIX}/current && pg_restore (ver docs/UPDATE.md)"
