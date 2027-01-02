#!/usr/bin/env bash
# =============================================================================
# DOGPANEL — desinstalador
#
#   sudo ./uninstall.sh              Elimina el panel; conserva sitios, BD de usuarios, certificados y backups.
#   sudo ./uninstall.sh --purge-data También elimina la BD interna del panel, sus logs y su estado
#                                    (requiere una segunda confirmación explícita).
#
# NUNCA elimina: /var/www/dogpanel (sitios), bases de datos de usuarios, /var/backups/dogpanel,
# certificados (Let's Encrypt y /etc/dogpanel/tls), paquetes del sistema (nginx, postgresql…).
# Los sitios siguen funcionando: sus vhosts, pools PHP, apps y tareas cron se conservan.
# =============================================================================
set -Eeuo pipefail
umask 022

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "${SCRIPT_DIR}/lib/common.sh"

OPT_PURGE=0
while (( $# )); do
  case "$1" in
    --purge-data) OPT_PURGE=1 ;;
    -y|--yes) DP_ASSUME_YES=1 ;;
    -h|--help) sed -n '2,13p' "$0"; exit 0 ;;
    *) die "Opción desconocida: $1" ;;
  esac
  shift
done

require_root "$@"
cd /
# No se desinstala a mitad de una actualización.
if command -v flock >/dev/null 2>&1; then exec 9>/run/dogpanel-update.lock; flock -n 9 || die "Hay una instalación o actualización en curso."; fi
DP_LOG_FILE="/var/log/dogpanel-uninstall.log"
touch "$DP_LOG_FILE"; chmod 0640 "$DP_LOG_FILE"
banner

# ---------- Detección ----------
FOUND=()
[[ -f "$DP_CONF" ]] && FOUND+=("$DP_CONF")
[[ -d "$DP_PREFIX" ]] && FOUND+=("$DP_PREFIX")
[[ -f "${DP_UNIT_DIR}/dogpanel-api.service" ]] && FOUND+=("dogpanel-api.service")
[[ -f "${DP_UNIT_DIR}/dogpanel-agent.service" ]] && FOUND+=("dogpanel-agent.service")
(( ${#FOUND[@]} )) || die "No se detectó ninguna instalación de DOGPANEL."

VERSION="$(conf_get DP_VERSION 2>/dev/null || echo '?')"
PANEL_PORT="$(conf_get DP_PANEL_PORT 2>/dev/null || echo 8443)"
ALLOWED="$(conf_get DP_ALLOWED 2>/dev/null || echo '')"
FW_APPLIED="$(conf_get DP_FW_APPLIED 2>/dev/null || echo '')"

title "Se ELIMINARÁ (DOGPANEL ${VERSION})"
cat <<EOF
  • Servicios dogpanel-api y dogpanel-agent (detenidos y retirados)
  • Programa: ${DP_PREFIX} (incluye el Node.js privado si existe)
  • Configuración del panel: ${DP_ENV}, ${DP_ETC}/agent.key, ${DP_ETC}/mfa.key, ${DP_CONF}
  • Nginx: ${DP_NGINX_PANEL} (acceso al panel en el puerto ${PANEL_PORT})
  • Utilidades: ${DP_CLI}, /etc/logrotate.d/dogpanel, jail de fail2ban del panel
  • Regla de firewall del puerto ${PANEL_PORT} añadida por el instalador${FW_APPLIED:+ (${FW_APPLIED})}
EOF
title "Se CONSERVARÁ"
cat <<EOF
  • Sitios web: ${DP_SITES}, /home/<usuario>/dominios y su configuración Nginx (${DP_NGINX_SITES_DIR}, ${DP_NGINX_SITES})
  • Servicios de los sitios (dogpanel-php-*, dogpanel-app-*, dogpanel-web-*, dogpanel-cron-*),
    reglas de red entre clientes, tareas cron (/etc/cron.d/dogpanel-jobs) y cuentas SFTP
  • Correo, DNS y zonas, si se instalaron (dejan de poder administrarse desde el panel)
  • Bases de datos de los usuarios (MariaDB / PostgreSQL)
  • Certificados: /etc/letsencrypt y ${DP_ETC}/tls
  • Backups: ${DP_BACKUPS}
  • Paquetes del sistema (nginx, postgresql, certbot, …)
EOF
if [[ "$OPT_PURGE" == 1 ]]; then
  title "Datos internos del panel (--purge-data)"
  cat <<EOF
  • Base de datos PostgreSQL '${DP_USER}' (usuarios del panel, auditoría, historial)
  • ${DP_STATE} y ${DP_LOGDIR} (excepto los logs de cron de los sitios)
  • Usuario del sistema '${DP_USER}'
EOF
fi
printf '\n'
if [[ "$DP_ASSUME_YES" != 1 ]]; then
  ask typed "Escriba DESINSTALAR para continuar" ""
  [[ "${typed:-}" == "DESINSTALAR" ]] || { info "Cancelado. No se realizaron cambios."; exit 0; }
  if [[ "$OPT_PURGE" == 1 ]]; then
    ask typed2 "Escriba BORRAR DATOS para eliminar también la base de datos del panel" ""
    [[ "${typed2:-}" == "BORRAR DATOS" ]] || { warn "Confirmación de borrado no válida: se conservarán los datos."; OPT_PURGE=0; }
  fi
fi

# ---------- Desinstalación ----------
title "Desinstalando"
for s in dogpanel-api dogpanel-agent; do
  run_quiet systemctl disable --now "${s}.service"
  rm -f "${DP_UNIT_DIR}/${s}.service"
  rm -rf "${DP_UNIT_DIR}/${s}.service.d"
done
run_quiet systemctl disable dogpanel-recover.service
rm -f "${DP_UNIT_DIR}/dogpanel-recover.service"
run_quiet systemctl daemon-reload
ok "Servicios del panel retirados"

# phpMyAdmin/Adminer viven dentro del programa: se retiran con él. Las reglas de red entre
# clientes (dogpanel-netguard) se conservan porque los sitios siguen funcionando.
if [[ -f /etc/nginx/conf.d/dogpanel-dbadmin.conf ]]; then
  run_quiet systemctl disable --now dogpanel-dbadmin.service
  rm -f /etc/nginx/conf.d/dogpanel-dbadmin.conf "${DP_UNIT_DIR}/dogpanel-dbadmin.service"
  run_quiet systemctl daemon-reload
  nginx -t >>"$DP_LOG_FILE" 2>&1 && run_quiet systemctl reload nginx
fi

if [[ -f "$DP_NGINX_PANEL" ]]; then
  mv -f "$DP_NGINX_PANEL" "${DP_NGINX_PANEL}.removed"
  if nginx -t >>"$DP_LOG_FILE" 2>&1; then
    rm -f "${DP_NGINX_PANEL}.removed"
    run_quiet systemctl reload nginx
    ok "Acceso Nginx al panel retirado (los sitios siguen activos)"
  else
    mv -f "${DP_NGINX_PANEL}.removed" "$DP_NGINX_PANEL"
    warn "nginx -t falló tras retirar el panel; se restauró el archivo. Revise la configuración de Nginx."
  fi
fi

if [[ -f "$DP_NGINX_PUBLIC" ]]; then
  rm -f "$DP_NGINX_PUBLIC"
  if [[ "$(conf_get DP_PUBLIC_DEFAULT_DISABLED 2>/dev/null || true)" == 1 && -f /etc/nginx/sites-available/default && ! -e /etc/nginx/sites-enabled/default ]]; then
    ln -s /etc/nginx/sites-available/default /etc/nginx/sites-enabled/default
  fi
  nginx -t >>"$DP_LOG_FILE" 2>&1 && run_quiet systemctl reload nginx
  ok "Web pública retirada"
fi

if [[ -n "$FW_APPLIED" ]]; then
  case "$FW_APPLIED" in
    ufw)
      if [[ "$ALLOWED" == "any" ]]; then run_quiet ufw delete allow "${PANEL_PORT}/tcp"
      else for src in $ALLOWED; do run_quiet ufw delete allow proto tcp from "$src" to any port "$PANEL_PORT"; done; fi ;;
    firewalld)
      if [[ "$ALLOWED" == "any" ]]; then run_quiet firewall-cmd --permanent --remove-port="${PANEL_PORT}/tcp"
      else
        for src in $ALLOWED; do
          fam="ipv4"; [[ "$src" == *:* ]] && fam="ipv6"
          run_quiet firewall-cmd --permanent --remove-rich-rule="rule family=\"${fam}\" source address=\"${src}\" port port=\"${PANEL_PORT}\" protocol=\"tcp\" accept"
        done
      fi
      run_quiet firewall-cmd --reload ;;
  esac
  ok "Reglas de firewall del panel retiradas"
fi

rm -f /etc/fail2ban/jail.d/dogpanel.conf /etc/fail2ban/filter.d/dogpanel-auth.conf /etc/fail2ban/filter.d/dogpanel-web.conf /etc/fail2ban/jail.d/zz-dogpanel-trusted.conf
# Sin el agente, el tope de tamaño de las cuentas SFTP quedaría fijo para siempre.
rm -f /etc/security/limits.d/90-dogpanel-sftp.conf
command -v fail2ban-client >/dev/null && run_quiet fail2ban-client reload
rm -f "$DP_CLI" /etc/logrotate.d/dogpanel
# Enlace creado solo en AlmaLinux.
if [[ -L /usr/sbin/dogpanel && "$(readlink /usr/sbin/dogpanel)" == "$DP_CLI" ]]; then rm -f /usr/sbin/dogpanel; fi
rm -rf "$DP_PREFIX"
rm -f "$DP_ENV" "${DP_ETC}/agent.key" "${DP_ETC}/mfa.key" "${DP_ETC}/nginx-panel-custom.conf"
ok "Programa y configuración del panel eliminados"

if [[ "$OPT_PURGE" == 1 ]]; then
  (cd / && runuser -u postgres -- psql -X -q -c "DROP DATABASE IF EXISTS ${DP_USER} WITH (FORCE)" -c "DROP ROLE IF EXISTS ${DP_USER}") >>"$DP_LOG_FILE" 2>&1 \
    || warn "No se pudo eliminar la base de datos del panel (¿PostgreSQL detenido?)"
  rm -rf "$DP_STATE" /var/lib/dogpanel-update
  find "$DP_LOGDIR" -maxdepth 1 -type f -name '*.log*' -delete 2>/dev/null || true
  rm -f "$DP_CONF"
  if getent passwd "$DP_USER" >/dev/null; then run_quiet userdel "$DP_USER"; fi
  ok "Datos internos del panel eliminados"
else
  rm -f "$DP_CONF"
  info "Datos internos conservados: base de datos '${DP_USER}', ${DP_STATE}, ${DP_LOGDIR}"
fi

printf '\n%s\n' "${C_GREEN}${C_BOLD}  ✔ DOGPANEL desinstalado${C_RESET}"
cat <<EOF
  Sitios, bases de datos de usuarios, certificados y backups se han conservado.
  ${DP_LIBEXEC}/cron-wrapper y ${DP_ETC}/cron se mantienen porque las tareas cron de los sitios los usan.
  Registro: ${DP_LOG_FILE}
EOF
