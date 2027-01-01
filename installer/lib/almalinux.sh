# shellcheck shell=bash
# shellcheck disable=SC2034  # variables usadas por los scripts que cargan esta biblioteca
# =============================================================================
# DOGPANEL — particularidades de AlmaLinux 8, 9 y 10 (RPM / DNF)
# =============================================================================
# Todas las funciones se llaman únicamente cuando is_alma es verdadero: nada de
# este archivo se ejecuta en Debian, Ubuntu, Raspberry Pi OS ni Fedora.
# Requiere: common.sh, detect.sh y packages.sh cargados.

alma_major() { printf '%s' "${OS_VERSION%%.*}"; }

# ---------- Repositorios y flujos de módulos ----------

# $1 = módulo, $2 = flujo, $3 = paquete que indica que ya está instalado.
# Solo actúa si el paquete no está instalado y el administrador no eligió otro flujo.
alma_enable_stream() {
  local module="$1" stream="$2" pkg="$3"
  pkg_installed "$pkg" && return 0
  if dnf -q module list --enabled "$module" 2>/dev/null | grep -q "^${module}[[:space:]]"; then
    info "El módulo ${module} ya tiene un flujo habilitado; se respeta."
    return 0
  fi
  info "Habilitando el módulo ${module}:${stream}"
  run dnf -y -q module enable "${module}:${stream}" || die "No se pudo habilitar el módulo ${module}:${stream} (ver $DP_LOG_FILE)"
}

# Antes de instalar dependencias.
alma_prepare_repos() {
  # certbot y fail2ban solo existen en EPEL (epel-release está en el repositorio "extras").
  if [[ "${OPT_CERTBOT:-0}" == 1 || "${OPT_FAIL2BAN:-0}" == 1 ]]; then
    pkg_install epel-release
  fi
  # AlmaLinux 8 ofrece por defecto PostgreSQL 10 (DOGPANEL exige ≥ 13) y Nginx 1.14.
  if [[ "$(alma_major)" == 8 ]]; then
    alma_enable_stream postgresql 16 postgresql-server
    alma_enable_stream nginx 1.24 nginx
  fi
}

# fail2ban (metapaquete) arrastra firewalld, que quedaría habilitado en el siguiente
# arranque y bloquearía el panel: sin firewalld activo se instala solo el servidor.
alma_pkgs_fail2ban() {
  if [[ "${FW_BACKEND:-}" == firewalld && "${FW_ACTIVE:-0}" == 1 ]]; then
    echo "fail2ban"
  else
    echo "fail2ban-server"
  fi
}

# Opciones de las jails generadas por DOGPANEL.
alma_fail2ban_jail_options() {
  # backend=auto: el log de Nginx es un archivo, no está en el journal.
  [[ "${1:-}" == file ]] && printf 'backend  = auto\n'
  # Sin fail2ban-firewalld se bloquea directamente con nftables.
  rpm -q fail2ban-firewalld >/dev/null 2>&1 || printf 'banaction = nftables-multiport\n'
}

# ---------- PostgreSQL ----------

# postgresql-setup inicializa con --auth=ident: las conexiones TCP con contraseña
# (las de las aplicaciones de los sitios) fallarían. Solo se ajusta un clúster que
# acaba de crear este instalador; un pg_hba.conf existente nunca se toca.
alma_pg_hba_scram() {
  local hba="$1/pg_hba.conf"
  [[ -f "$hba" ]] || return 0
  backup_file "$hba" >/dev/null
  sed -i -E 's/^(host[[:space:]].*[[:space:]])ident[[:space:]]*$/\1scram-sha-256/' "$hba"
  ok "PostgreSQL: autenticación por contraseña (scram-sha-256) para conexiones locales TCP"
}

# ---------- Servicios ----------

# A diferencia de Debian, instalar un paquete RPM no activa sus servicios.
alma_enable_services() {
  run systemctl enable --now crond.service || warn "No se pudo iniciar crond: las tareas programadas no se ejecutarán"
  if pkg_installed certbot; then
    run systemctl enable --now certbot-renew.timer || warn "No se pudo activar certbot-renew.timer (renovación de certificados)"
  fi
}

# ---------- SELinux ----------

alma_fcontext() {
  run semanage fcontext -a -t "$1" "$2" || run semanage fcontext -m -t "$1" "$2" ||
    warn "SELinux: no se pudo asignar ${1} a ${2} (ver $DP_LOG_FILE)"
}

# SELinux se mantiene activo: se declaran los contextos mínimos que necesita el panel.
# Se aplica también en modo permisivo para que pasar a enforcing no rompa la instalación.
alma_configure_selinux() {
  [[ "${SELINUX_ENABLED:-0}" == 1 ]] || return 0
  have semanage || pkg_install policycoreutils-python-utils
  run setsebool -P httpd_can_network_connect 1 || die "No se pudo activar httpd_can_network_connect"
  run semanage port -a -t http_port_t -p tcp "$PANEL_PORT" || run semanage port -m -t http_port_t -p tcp "$PANEL_PORT" ||
    die "SELinux no permite asignar el puerto ${PANEL_PORT} a Nginx; elija otro con --port"
  alma_fcontext cert_t "${DP_ETC}/tls(/.*)?"
  alma_fcontext httpd_config_t "${DP_ETC}/nginx-panel-custom.conf"
  alma_fcontext httpd_sys_content_t "${DP_PREFIX}/releases(/.*)?/dist/web(/.*)?"
  # El orden importa: entre reglas locales gana la última añadida.
  alma_fcontext httpd_sys_rw_content_t "${DP_SITES}/[^/]+/(public|public_html|app|deploy|process|tmp)(/.*)?"
  alma_fcontext httpd_log_t "${DP_SITES}/[^/]+/logs(/.*)?"
  # app.log lo abre systemd (StandardOutput=append:), que no puede escribir en httpd_log_t.
  alma_fcontext var_log_t "${DP_SITES}/[^/]+/logs/app\\.log.*"
  # Dominios en /home/<usuario>/dominios/. La carpeta de cada cuenta la etiqueta el agente.
  alma_fcontext httpd_sys_content_t "/home/[^/]+/dominios(/.*)?"
  alma_fcontext httpd_sys_rw_content_t "/home/[^/]+/dominios/[^/]+/(public|public_html|app|deploy|process|tmp)(/.*)?"
  alma_fcontext httpd_log_t "/home/[^/]+/dominios/[^/]+/logs(/.*)?"
  alma_fcontext var_log_t "/home/[^/]+/dominios/[^/]+/logs/app\\.log.*"
  local d
  for d in "$DP_ETC" "$DP_PREFIX" "$DP_SITES" /home/*/dominios; do
    [[ -d "$d" ]] && run_quiet restorecon -R "$d"
  done
  ok "SELinux: contextos y booleanos configurados"
}

# ---------- Utilidades ----------

# sudo en AlmaLinux no incluye /usr/local/sbin en secure_path.
alma_link_cli() {
  if [[ ! -e /usr/sbin/dogpanel || -L /usr/sbin/dogpanel ]]; then
    ln -sfn "$DP_CLI" /usr/sbin/dogpanel
  fi
}

alma_firewall_hint() {
  [[ "${FW_ACTIVE:-0}" == 1 && "${FW_BACKEND:-}" == firewalld ]] || return 0
  info "firewalld está activo y DOGPANEL solo abre el puerto del panel. Para publicar sitios web (y emitir certificados):"
  info "  sudo firewall-cmd --permanent --add-service=http --add-service=https && sudo firewall-cmd --reload"
}
