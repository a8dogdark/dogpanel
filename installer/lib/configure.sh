# shellcheck shell=bash
# shellcheck disable=SC2034  # variables usadas por los scripts que cargan esta biblioteca
# =============================================================================
# DOGPANEL — pasos de configuración del sistema (idempotentes)
# Usados por install.sh (instalación/reparación) y update.sh.
# Requiere: common.sh, detect.sh, packages.sh cargados.
# =============================================================================

TPL_DIR="${TPL_DIR:-$(cd "$(dirname "${BASH_SOURCE[0]}")/../templates" && pwd)}"

# ---------- Usuario y directorios ----------

ensure_system_user() {
  if ! getent group "$DP_USER" >/dev/null; then run groupadd --system "$DP_USER"; fi
  if ! getent passwd "$DP_USER" >/dev/null; then
    run useradd --system --gid "$DP_USER" --home-dir "$DP_STATE" --no-create-home --shell /usr/sbin/nologin \
      --comment "DOGPANEL API" "$DP_USER"
    ok "Usuario del sistema '${DP_USER}' creado (sin shell ni contraseña)"
  else
    ok "Usuario del sistema '${DP_USER}' ya existe"
  fi
}

ensure_directories() {
  install -d -m 0755 -o root -g root "$DP_PREFIX" "${DP_PREFIX}/releases" "$DP_LIBEXEC"
  # 0751: los usuarios de sitios deben poder atravesar /etc/dogpanel para ejecutar sus scripts de cron;
  # los archivos sensibles (dogpanel.env, agent.key, tls/) tienen permisos propios restrictivos.
  install -d -m 0751 -o root -g "$DP_USER" "$DP_ETC"
  install -d -m 0700 -o root -g root "${DP_ETC}/tls"
  install -d -m 0755 -o root -g root "${DP_ETC}/cron"
  install -d -m 0750 -o "$DP_USER" -g "$DP_USER" "$DP_STATE"
  install -d -m 0771 -o root -g "$DP_USER" "$DP_LOGDIR"
  install -d -m 0755 -o root -g root "${DP_LOGDIR}/cron"
  install -d -m 0755 -o root -g root "$DP_SITES"
  install -d -m 0700 -o root -g root "$DP_BACKUPS"
  install -d -m 0755 -o root -g root "$(dirname "$DP_NGINX_SITES_DIR")" "$DP_NGINX_SITES_DIR"
  ok "Estructura de directorios lista"
}

# ---------- PostgreSQL ----------

pg_psql() { (cd / && runuser -u postgres -- psql -X -q -v ON_ERROR_STOP=1 "$@"); }

ensure_postgres_running() {
  if [[ "$OS_FAMILY" == "rhel" ]]; then
    local data="/var/lib/pgsql/data"
    if [[ ! -s "${data}/PG_VERSION" ]]; then
      info "Inicializando el clúster de PostgreSQL"
      run postgresql-setup --initdb || die "postgresql-setup --initdb falló"
      PG_CREATED=1
    fi
  fi
  run systemctl enable --now postgresql.service || die "No se pudo iniciar PostgreSQL"
  local i
  for i in $(seq 1 30); do
    pg_psql -Atc 'SELECT 1' >/dev/null 2>&1 && break
    sleep 1
  done
  pg_psql -Atc 'SELECT 1' >/dev/null 2>&1 || die "PostgreSQL no responde"
  local num
  num="$(pg_psql -Atc 'SHOW server_version_num')"
  (( num >= 130000 )) || die "Se requiere PostgreSQL 13 o superior (detectado ${num})"
  ok "PostgreSQL $(pg_psql -Atc 'SHOW server_version') en ejecución"
}

ensure_database() {
  if [[ "$(pg_psql -Atc "SELECT 1 FROM pg_roles WHERE rolname = '${DP_USER}'")" != "1" ]]; then
    pg_psql -c "CREATE ROLE ${DP_USER} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE" >>"$DP_LOG_FILE" 2>&1
    ok "Rol PostgreSQL '${DP_USER}' creado (autenticación peer por socket, sin contraseña)"
  fi
  if [[ "$(pg_psql -Atc "SELECT 1 FROM pg_database WHERE datname = '${DP_USER}'")" != "1" ]]; then
    pg_psql -c "CREATE DATABASE ${DP_USER} OWNER ${DP_USER} ENCODING 'UTF8' TEMPLATE template0" >>"$DP_LOG_FILE" 2>&1
    pg_psql -c "REVOKE ALL ON DATABASE ${DP_USER} FROM PUBLIC" >>"$DP_LOG_FILE" 2>&1
    ok "Base de datos '${DP_USER}' creada"
  else
    ok "Base de datos '${DP_USER}' ya existe (se conserva)"
  fi
  if ! (cd / && runuser -u "$DP_USER" -- psql -X -h /var/run/postgresql -d "$DP_USER" -Atc 'SELECT 1') >/dev/null 2>&1; then
    die "El usuario '${DP_USER}' no puede conectar por socket (autenticación peer). Revise pg_hba.conf: se necesita 'local all all peer'."
  fi
  ok "Conexión peer verificada"
}

# ---------- Secretos y entorno ----------

ensure_agent_key() {
  local key="${DP_ETC}/agent.key"
  if [[ ! -s "$key" ]]; then
    (umask 077 && openssl rand -hex 32 >"$key")
    ok "Secreto HMAC del agente generado"
  fi
  chown root:"$DP_USER" "$key"
  chmod 0640 "$key"
}

write_env_file() {
  local tmp
  tmp="$(mktemp)"
  cat >"$tmp" <<EOF
# DOGPANEL — entorno de producción. Generado por el instalador ($(date -u +%FT%TZ)).
# No contiene contraseñas: la BD usa autenticación peer y el secreto del agente está en agent.key.
NODE_ENV=production
DOGPANEL_VERSION=${DP_VERSION}
DOGPANEL_API_HOST=127.0.0.1
DOGPANEL_API_PORT=${API_PORT}
DATABASE_URL=postgresql://${DP_USER}@/${DP_USER}?host=/var/run/postgresql
DOGPANEL_MIGRATIONS_DIR=${DP_PREFIX}/current/database/migrations
DOGPANEL_SESSION_TTL_HOURS=12
DOGPANEL_SESSION_IDLE_MINUTES=60
DOGPANEL_COOKIE_SECURE=true
DOGPANEL_TRUST_PROXY=127.0.0.1
DOGPANEL_LOG_LEVEL=info
DOGPANEL_MAX_UPLOAD_MB=${MAX_UPLOAD_MB}
DOGPANEL_PUBLIC_URL=https://${ACCESS_IP_URL}:${PANEL_PORT}
DOGPANEL_SCHEDULER=true
DOGPANEL_AGENT_SOCKET=/run/dogpanel/agent.sock
DOGPANEL_AGENT_SOCKET_GROUP=${DP_USER}
DOGPANEL_AGENT_SECRET_FILE=${DP_ETC}/agent.key
DOGPANEL_SITES_ROOT=${DP_SITES}
DOGPANEL_BACKUP_DIR=${DP_BACKUPS}
DOGPANEL_LOG_DIR=${DP_LOGDIR}
DOGPANEL_STATE_DIR=${DP_STATE}
DOGPANEL_PANEL_PORT=${PANEL_PORT}
DOGPANEL_PHP_MAX_CHILDREN=${PHP_MAX_CHILDREN}
DOGPANEL_APP_MEMORY_MB=${APP_MEMORY_MB}
EOF
  if [[ -f "$DP_ENV" ]] && ! diff -q <(grep -v '^#' "$DP_ENV") <(grep -v '^#' "$tmp") >/dev/null; then
    backup_file "$DP_ENV" >/dev/null
  fi
  install -m 0640 -o root -g "$DP_USER" "$tmp" "$DP_ENV"
  rm -f "$tmp"
  ok "Variables de entorno escritas en ${DP_ENV} (0640 root:${DP_USER})"
}

# ---------- Código de la versión ----------

# Copia los artefactos a /opt/dogpanel/releases/<versión> y activa el enlace current.
install_release() {
  local dest="${DP_PREFIX}/releases/${DP_VERSION}"
  local tmp="${dest}.tmp"
  rm -rf "$tmp"
  install -d -m 0755 "$tmp/dist" "$tmp/database" "$tmp/installer" "$tmp/docs"
  cp -a "${ART_API_DIR}" "$tmp/dist/api"
  cp -a "${ART_AGENT_DIR}" "$tmp/dist/agent"
  cp -a "${ART_WEB_DIR}" "$tmp/dist/web"
  cp -a "${BUNDLE_DIR}/database/migrations" "$tmp/database/"
  cp -a "${BUNDLE_DIR}/installer/." "$tmp/installer/"
  [[ -d "${BUNDLE_DIR}/docs" ]] && cp -a "${BUNDLE_DIR}/docs/." "$tmp/docs/"
  printf '%s\n' "$DP_VERSION" >"$tmp/VERSION"
  rm -f "$tmp"/dist/*/*.map
  chown -R root:root "$tmp"
  chmod -R u=rwX,go=rX "$tmp"
  rm -rf "$dest"
  mv "$tmp" "$dest"
  ln -sfn "$dest" "${DP_PREFIX}/current.new"
  mv -T "${DP_PREFIX}/current.new" "${DP_PREFIX}/current"
  ok "DOGPANEL ${DP_VERSION} instalado en ${dest}"
}

# ---------- TLS autofirmado para acceso por IP ----------

tls_san_list() {
  local san="DNS:localhost,IP:127.0.0.1" ip h
  h="$(hostname -f 2>/dev/null || hostname)"
  [[ "$h" =~ ^[A-Za-z0-9.-]+$ ]] && san+=",DNS:${h}"
  for ip in "${NET_PRIVATE_IPS[@]}" "${NET_PUBLIC_IPS[@]}" "${EXTRA_SAN_IPS[@]}" "$ACCESS_IP"; do
    [[ -n "$ip" ]] && [[ ",${san}," != *",IP:${ip},"* ]] && san+=",IP:${ip}"
  done
  printf '%s' "$san"
}

ensure_tls_cert() {
  local crt="${DP_ETC}/tls/panel.crt" key="${DP_ETC}/tls/panel.key"
  if [[ -s "$crt" && -s "$key" && "${REGEN_CERT:-0}" != 1 ]]; then
    if openssl x509 -in "$crt" -noout -ext subjectAltName 2>/dev/null | grep -Eq "IP Address:${ACCESS_IP//./\\.}(,|\$)" \
      && openssl x509 -in "$crt" -noout -checkend 2592000 >/dev/null; then
      ok "Certificado TLS existente válido para ${ACCESS_IP} (se conserva)"
      return
    fi
    if ! openssl x509 -in "$crt" -noout -issuer 2>/dev/null | grep -q 'O *= *DOGPANEL'; then
      warn "El certificado actual no fue generado por DOGPANEL (¿reemplazado por uno de una CA?). Se conserva."
      return
    fi
    backup_file "$crt" >/dev/null
    backup_file "$key" >/dev/null
  fi
  local san
  san="$(tls_san_list)"
  info "Generando certificado autofirmado (ECDSA P-256, 825 días) con SAN: ${san}"
  (umask 077 && openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 825 \
    -subj "/CN=DOGPANEL ${ACCESS_IP}/O=DOGPANEL" \
    -addext "subjectAltName=${san}" \
    -addext "basicConstraints=critical,CA:FALSE" \
    -addext "keyUsage=critical,digitalSignature" \
    -addext "extendedKeyUsage=serverAuth" \
    -keyout "${key}.new" -out "${crt}.new" >>"$DP_LOG_FILE" 2>&1) || die "openssl no pudo generar el certificado"
  mv -f "${key}.new" "$key"
  mv -f "${crt}.new" "$crt"
  chown root:root "$key" "$crt"
  chmod 0600 "$key"
  chmod 0644 "$crt"
  ok "Certificado: ${crt} · clave privada: ${key} (0600 root)"
}

# ---------- systemd ----------

write_units() {
  local t
  for u in dogpanel-agent dogpanel-api; do
    t="$(mktemp)"
    render "${TPL_DIR}/${u}.service" "$t" \
      "ETC=${DP_ETC}" "PREFIX=${DP_PREFIX}" "NODE_BIN=${NODE_BIN}" "USER=${DP_USER}" "STATE=${DP_STATE}" "LOGDIR=${DP_LOGDIR}" \
      "API_HEAP_MB=${API_HEAP_MB}" "API_MEM_MB=${API_MEM_MB}" "AGENT_HEAP_MB=${AGENT_HEAP_MB}" "AGENT_MEM_MB=${AGENT_MEM_MB}"
    install_if_changed "$t" "${DP_UNIT_DIR}/${u}.service" 0644 || true
  done
  run systemctl daemon-reload
  ok "Servicios systemd: dogpanel-agent (root, acciones permitidas) y dogpanel-api (usuario ${DP_USER})"
}

# ---------- Nginx ----------

nginx_allow_rules() {
  local out="" src
  if [[ "$ALLOWED_SOURCES" == "any" ]]; then
    printf '    # Acceso sin restricción por IP (elegido explícitamente durante la instalación).'
    return
  fi
  for src in $ALLOWED_SOURCES; do out+="    allow ${src};"$'\n'; done
  out+="    allow 127.0.0.1;"$'\n'"    allow ::1;"$'\n'"    deny all;"
  printf '%s' "$out"
}

_nginx_revert() {
  [[ -n "${NGINX_PANEL_BAK:-}" && -f "$NGINX_PANEL_BAK" ]] && cp -a "$NGINX_PANEL_BAK" "$DP_NGINX_PANEL" || rm -f "$DP_NGINX_PANEL"
  [[ -n "${NGINX_SITES_BAK:-}" && -f "$NGINX_SITES_BAK" ]] && cp -a "$NGINX_SITES_BAK" "$DP_NGINX_SITES" || rm -f "$DP_NGINX_SITES"
}

configure_nginx() {
  [[ -d /etc/nginx/conf.d ]] || die "No existe /etc/nginx/conf.d"
  if ! grep -Rqs 'include[[:space:]]\+/etc/nginx/conf.d/\*\.conf' /etc/nginx/nginx.conf; then
    die "/etc/nginx/nginx.conf no incluye conf.d/*.conf. Añada 'include /etc/nginx/conf.d/*.conf;' dentro del bloque http y reintente (DOGPANEL no modifica nginx.conf)."
  fi
  [[ -f "${DP_ETC}/nginx-panel-custom.conf" ]] || printf '# Personalizaciones del bloque server del panel (no se sobrescribe al actualizar).\n' >"${DP_ETC}/nginx-panel-custom.conf"
  chmod 0644 "${DP_ETC}/nginx-panel-custom.conf"
  local v6="" t1 t2
  [[ "${NET_IPV6_STACK:-0}" == 1 ]] && v6="    listen [::]:${PANEL_PORT} ssl http2;"
  t1="$(mktemp)"; t2="$(mktemp)"
  render "${TPL_DIR}/nginx-panel.conf" "$t1" "PANEL_PORT=${PANEL_PORT}" "LISTEN_V6=${v6}" "ETC=${DP_ETC}" "ALLOW_RULES=$(nginx_allow_rules)" \
    "PREFIX=${DP_PREFIX}" "MAX_UPLOAD_MB=$((MAX_UPLOAD_MB + 5))" "API_PORT=${API_PORT}"
  render "${TPL_DIR}/nginx-sites.conf" "$t2" "SITES_CONF_DIR=${DP_NGINX_SITES_DIR}"
  NGINX_PANEL_BAK="$( [[ -f "$DP_NGINX_PANEL" ]] && backup_file "$DP_NGINX_PANEL" || true)"
  NGINX_SITES_BAK="$( [[ -f "$DP_NGINX_SITES" ]] && backup_file "$DP_NGINX_SITES" || true)"
  install -m 0644 "$t1" "$DP_NGINX_PANEL"
  install -m 0644 "$t2" "$DP_NGINX_SITES"
  rm -f "$t1" "$t2"
  nginx_test_or _nginx_revert
  run systemctl enable nginx.service
  if systemctl is-active --quiet nginx.service; then
    run systemctl reload nginx.service
  else
    run systemctl start nginx.service || die "Nginx no pudo iniciarse (¿puerto 80/443 ocupado por otro servicio?). Ver: journalctl -u nginx"
  fi
  ok "Nginx: panel en el puerto ${PANEL_PORT} (HTTPS) + include de sitios en ${DP_NGINX_SITES_DIR}"
}

# ---------- Firewall ----------

configure_firewall() {
  FW_APPLIED=""
  if [[ "${FW_SKIP:-0}" == 1 ]]; then
    info "Firewall: no se modifica (elegido por el usuario)"
    return
  fi
  if [[ "$FW_ACTIVE" != 1 ]]; then
    info "Firewall ${FW_BACKEND}: inactivo. No se activa ni se modifica (ver docs/SECURITY.md para endurecerlo)."
    return
  fi
  local src
  case "$FW_BACKEND" in
    ufw)
      if [[ "$ALLOWED_SOURCES" == "any" ]]; then
        run ufw allow "${PANEL_PORT}/tcp" comment 'dogpanel-panel'
      else
        for src in $ALLOWED_SOURCES; do run ufw allow proto tcp from "$src" to any port "$PANEL_PORT" comment 'dogpanel-panel'; done
      fi
      FW_APPLIED="ufw" ;;
    firewalld)
      if [[ "$ALLOWED_SOURCES" == "any" ]]; then
        run firewall-cmd --permanent --add-port="${PANEL_PORT}/tcp"
      else
        for src in $ALLOWED_SOURCES; do
          local fam="ipv4"; [[ "$src" == *:* ]] && fam="ipv6"
          run firewall-cmd --permanent --add-rich-rule="rule family=\"${fam}\" source address=\"${src}\" port port=\"${PANEL_PORT}\" protocol=\"tcp\" accept"
        done
      fi
      run firewall-cmd --reload
      FW_APPLIED="firewalld" ;;
    *)
      warn "Firewall ${FW_BACKEND} activo: DOGPANEL no modifica reglas nftables/iptables manuales."
      warn "Añada manualmente una regla que permita TCP ${PANEL_PORT} desde: ${ALLOWED_SOURCES}"
      return ;;
  esac
  ok "Firewall ${FW_BACKEND}: permitido TCP ${PANEL_PORT} desde ${ALLOWED_SOURCES} (reglas existentes intactas)"
}

# ---------- SELinux (Fedora) ----------

configure_selinux() {
  [[ "${SELINUX_ENFORCING:-0}" == 1 ]] || return 0
  have semanage || pkg_install policycoreutils-python-utils
  run setsebool -P httpd_can_network_connect 1
  run_quiet semanage port -a -t http_port_t -p tcp "$PANEL_PORT"
  run_quiet semanage port -m -t http_port_t -p tcp "$PANEL_PORT"
  run_quiet semanage fcontext -a -t cert_t "${DP_ETC}/tls(/.*)?"
  run_quiet semanage fcontext -a -t httpd_config_t "${DP_ETC}/nginx-panel-custom.conf"
  run_quiet semanage fcontext -a -t httpd_sys_content_t "${DP_PREFIX}/releases(/.*)?/dist/web(/.*)?"
  run_quiet semanage fcontext -a -t httpd_log_t "${DP_SITES}(/.*)?/logs(/.*)?"
  run_quiet restorecon -R "$DP_ETC" "$DP_PREFIX" "$DP_SITES"
  ok "SELinux: contextos y booleanos configurados (requiere validación en Fedora real)"
}

# ---------- Utilidades del sistema ----------

install_support_files() {
  install -m 0755 -o root -g root "${TPL_DIR}/cron-wrapper.sh" "${DP_LIBEXEC}/cron-wrapper"
  local t
  t="$(mktemp)"
  render "${TPL_DIR}/logrotate.conf" "$t" "LOGDIR=${DP_LOGDIR}" "SITES=${DP_SITES}"
  install -m 0644 "$t" /etc/logrotate.d/dogpanel
  rm -f "$t"
  if [[ -d /etc/letsencrypt ]] || have certbot; then
    install -d -m 0755 /etc/letsencrypt/renewal-hooks/deploy
    install -m 0755 "${TPL_DIR}/certbot-deploy-hook.sh" /etc/letsencrypt/renewal-hooks/deploy/dogpanel-reload-nginx
  fi
  install -m 0755 -o root -g root "${TPL_DIR}/dogpanel-cli.sh" "$DP_CLI"
  ok "Utilidades: ${DP_CLI}, wrapper de cron, logrotate, hook de certbot"
}

configure_fail2ban() {
  have fail2ban-client || return 0
  install -d -m 0755 /etc/fail2ban/filter.d /etc/fail2ban/jail.d
  cat >/etc/fail2ban/filter.d/dogpanel-auth.conf <<'EOF'
# DOGPANEL — intentos fallidos de inicio de sesión en el panel (log de Nginx).
[Definition]
failregex = ^<HOST> - \S+ \[[^\]]+\] "POST /api/auth/login HTTP/[0-9.]+" (401|429)
ignoreregex =
EOF
  cat >/etc/fail2ban/jail.d/dogpanel.conf <<EOF
# DOGPANEL — generado por el instalador.
[dogpanel-auth]
enabled  = true
port     = ${PANEL_PORT}
filter   = dogpanel-auth
logpath  = /var/log/nginx/dogpanel-access.log
maxretry = 10
findtime = 10m
bantime  = 1h
EOF
  # En Fedora la jail de SSH no está activa por defecto: solo se crea si no existe configuración propia.
  if [[ "$OS_FAMILY" == "rhel" ]] && ! grep -Rqs '^\[sshd\]' /etc/fail2ban/jail.local /etc/fail2ban/jail.d/; then
    printf '[sshd]\nenabled = true\n' >/etc/fail2ban/jail.d/dogpanel-sshd.conf
  fi
  touch /var/log/nginx/dogpanel-access.log
  run systemctl enable --now fail2ban.service || warn "fail2ban no pudo iniciarse"
  run_quiet fail2ban-client reload
  ok "Fail2ban: jail 'dogpanel-auth' para el login del panel"
}

# ---------- CLI de la API ----------

# Ejecuta la CLI de la API como el usuario del panel con un entorno limpio y explícito.
dp_cli() {
  local -a envs=()
  local line
  while IFS= read -r line; do
    [[ "$line" =~ ^[A-Z_][A-Z0-9_]*= ]] && envs+=("$line")
  done <"$DP_ENV"
  (cd / && runuser -u "$DP_USER" -- env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$DP_STATE" "${envs[@]}" \
    "$NODE_BIN" "${DP_PREFIX}/current/dist/api/cli.mjs" "$@")
}

run_migrations() {
  dp_cli migrate >>"$DP_LOG_FILE" 2>&1 || die "Las migraciones fallaron (ver $DP_LOG_FILE)"
  ok "Migraciones de base de datos aplicadas"
}

admin_count() {
  (cd / && runuser -u "$DP_USER" -- psql -X -h /var/run/postgresql -d "$DP_USER" -Atc "SELECT count(*) FROM users WHERE role='admin'") 2>/dev/null || echo 0
}

# ---------- Servicios y salud ----------

# ---------- Modo compatible (entornos que no permiten espacios de nombres) ----------

COMPAT_MODE=0

# systemd termina con 226/NAMESPACE cuando no puede crear el aislamiento de montajes de la unidad
# (algunos contenedores Docker/LXC y VPS virtualizados). En un servidor o Raspberry Pi normal no ocurre.
unit_namespace_failed() {
  local st
  st="$(systemctl show -p ExecMainStatus --value "$1" 2>/dev/null || true)"
  [[ "$st" == 226 ]] || systemctl status "$1" --no-pager 2>/dev/null | grep -q 'status=226/NAMESPACE'
}

# Desactiva solo el aislamiento que necesita espacios de nombres; el resto del endurecimiento se conserva
# (usuario sin privilegios, NoNewPrivileges, límites de memoria, filtros de llamadas y de sockets).
enable_compat_mode() {
  local u
  for u in dogpanel-agent dogpanel-api; do
    install -d -m 0755 "${DP_UNIT_DIR}/${u}.service.d"
    cat >"${DP_UNIT_DIR}/${u}.service.d/10-compat.conf" <<'EOF'
# DOGPANEL — modo compatible: este entorno no permite los espacios de nombres que usa el aislamiento de systemd.
[Service]
PrivateTmp=no
PrivateDevices=no
PrivateMounts=no
PrivateUsers=no
ProtectSystem=no
ProtectHome=no
ProtectKernelTunables=no
ProtectKernelModules=no
ProtectKernelLogs=no
ProtectControlGroups=no
ProtectClock=no
ProtectHostname=no
ProtectProc=default
ReadWritePaths=
ReadOnlyPaths=
InaccessiblePaths=
EOF
  done
  run systemctl daemon-reload
  run_quiet systemctl reset-failed dogpanel-agent.service dogpanel-api.service
  COMPAT_MODE=1
  warn "Este entorno no permite el aislamiento de sistema de archivos de systemd (error 226/NAMESPACE)."
  warn "Los servicios se ejecutan en modo compatible: funcionan igual, pero con menos aislamiento. En un VPS o Raspberry Pi normal no se activa."
}

start_services() {
  run systemctl enable dogpanel-agent.service dogpanel-api.service
  run systemctl restart dogpanel-agent.service || die "El agente no arrancó: systemctl status dogpanel-agent"
  sleep 2
  if unit_namespace_failed dogpanel-agent.service; then
    enable_compat_mode
    run systemctl restart dogpanel-agent.service || die "El agente no arrancó: systemctl status dogpanel-agent"
  fi
  local i
  for i in $(seq 1 120); do [[ -S /run/dogpanel/agent.sock ]] && break; sleep 0.5; done
  [[ -S /run/dogpanel/agent.sock ]] || die "El socket del agente no apareció. Revise: systemctl status dogpanel-agent  (y journalctl -u dogpanel-agent)"
  run systemctl restart dogpanel-api.service || die "La API no arrancó: systemctl status dogpanel-api"
  sleep 2
  if [[ "$COMPAT_MODE" != 1 ]] && unit_namespace_failed dogpanel-api.service; then
    enable_compat_mode
    run systemctl restart dogpanel-api.service || die "La API no arrancó: systemctl status dogpanel-api"
  fi
}

health_check() {
  local i body=""
  HEALTH_API=0; HEALTH_HTTPS=0; HEALTH_UI=0
  for i in $(seq 1 120); do
    body="$(curl -fsS --max-time 3 "http://127.0.0.1:${API_PORT}/api/health" 2>/dev/null || true)"
    [[ "$body" == *'"ok":true'* ]] && { HEALTH_API=1; break; }
    sleep 1
  done
  curl -kfsS --max-time 5 "https://127.0.0.1:${PANEL_PORT}/api/health" 2>/dev/null | grep -q '"ok":true' && HEALTH_HTTPS=1
  curl -kfsS --max-time 5 "https://127.0.0.1:${PANEL_PORT}/" 2>/dev/null | grep -q '<div id="root">' && HEALTH_UI=1
  log_raw "health: api=${HEALTH_API} https=${HEALTH_HTTPS} ui=${HEALTH_UI} body=${body}"
  (( HEALTH_API && HEALTH_HTTPS && HEALTH_UI ))
}

# ---------- Artefactos del paquete ----------

resolve_artifacts() {
  if [[ -f "${BUNDLE_DIR}/dist/api/api.mjs" ]]; then
    ART_API_DIR="${BUNDLE_DIR}/dist/api"; ART_AGENT_DIR="${BUNDLE_DIR}/dist/agent"; ART_WEB_DIR="${BUNDLE_DIR}/dist/web"
  else
    ART_API_DIR="${BUNDLE_DIR}/apps/api/dist"; ART_AGENT_DIR="${BUNDLE_DIR}/apps/agent/dist"; ART_WEB_DIR="${BUNDLE_DIR}/apps/web/dist"
  fi
  [[ -f "${ART_API_DIR}/api.mjs" && -f "${ART_API_DIR}/cli.mjs" && -f "${ART_AGENT_DIR}/agent.mjs" && -f "${ART_WEB_DIR}/index.html" ]]
}

bundle_version() {
  if [[ -f "${BUNDLE_DIR}/VERSION" ]]; then
    tr -d '[:space:]' <"${BUNDLE_DIR}/VERSION"
  else
    sed -n 's/^[[:space:]]*"version":[[:space:]]*"\([^"]*\)".*/\1/p' "${BUNDLE_DIR}/package.json" | head -n1
  fi
}
