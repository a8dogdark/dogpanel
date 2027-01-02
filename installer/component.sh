#!/usr/bin/env bash
# shellcheck disable=SC2034  # variables que usan las bibliotecas cargadas
# =============================================================================
# DOGPANEL — componentes opcionales. Ninguno se instala si no se pide.
#
#   sudo dogpanel component list
#   sudo dogpanel component add <apache|mariadb|dbadmin|dns|mail>  [--force]
#
# Variables opcionales: DNS_NS="ns1.ejemplo.com,ns2.ejemplo.com"  SERVER_IP=203.0.113.5
#                       MAIL_HOSTNAME=mail.ejemplo.com
# =============================================================================
set -Eeuo pipefail
umask 022

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TPL_DIR="${SCRIPT_DIR}/templates"
# shellcheck source=lib/common.sh
. "${SCRIPT_DIR}/lib/common.sh"
# shellcheck source=lib/detect.sh
. "${SCRIPT_DIR}/lib/detect.sh"
# shellcheck source=lib/packages.sh
. "${SCRIPT_DIR}/lib/packages.sh"
# shellcheck source=lib/configure.sh
. "${SCRIPT_DIR}/lib/configure.sh"
# shellcheck source=lib/almalinux.sh
. "${SCRIPT_DIR}/lib/almalinux.sh"
# shellcheck source=lib/components.sh
. "${SCRIPT_DIR}/lib/components.sh"

ACTION="${1:-list}"
NAME="${2:-}"
FORCE=0
[[ "${3:-}" == "--force" ]] && FORCE=1

[[ "$ACTION" == list ]] && { component_list; exit 0; }
[[ "$ACTION" == add || "$ACTION" == security ]] || die "Uso: component.sh list | add <componente> [--force] | security"
[[ $EUID -eq 0 ]] || die "Ejecute como root"
[[ -f "$DP_CONF" ]] || die "DOGPANEL no está instalado"

DP_LOG_FILE="${DP_LOGDIR}/components.log"
INSTALLED_PACKAGES=()
detect_os
detect_pkg_manager
detect_arch
detect_hardware
detect_firewall
detect_selinux
if [[ "$ACTION" == security ]]; then
  # Jails de Fail2ban del panel, tras instalarlo desde «Software».
  PANEL_PORT="$(conf_get DP_PANEL_PORT)"
  configure_fail2ban
  exit 0
fi
component_add "$NAME" "$FORCE"
