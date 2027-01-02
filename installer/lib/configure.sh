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
      if is_alma; then alma_pg_hba_scram "$data"; fi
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
    ok "Base de datos '${DP_USER}' creada"
  else
    ok "Base de datos '${DP_USER}' ya existe (se conserva)"
  fi
  # También en bases ya existentes: los roles de las bases de clientes no deben poder conectarse.
  pg_psql -c "REVOKE ALL ON DATABASE ${DP_USER} FROM PUBLIC" >>"$DP_LOG_FILE" 2>&1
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

# Clave que cifra los secretos del doble factor. Vive fuera de la base de datos y no se regenera
# nunca: sin ella los autenticadores registrados dejan de poder verificarse.
ensure_mfa_key() {
  local key="${DP_ETC}/mfa.key"
  if [[ ! -s "$key" ]]; then
    (umask 077 && openssl rand -hex 32 >"$key")
    ok "Clave de cifrado del doble factor generada"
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
DOGPANEL_MFA_KEY_FILE=${DP_ETC}/mfa.key
DOGPANEL_SITES_ROOT=${DP_SITES}
DOGPANEL_BACKUP_DIR=${DP_BACKUPS}
DOGPANEL_LOG_DIR=${DP_LOGDIR}
DOGPANEL_STATE_DIR=${DP_STATE}
DOGPANEL_PANEL_PORT=${PANEL_PORT}
DOGPANEL_PHP_MAX_CHILDREN=${PHP_MAX_CHILDREN}
DOGPANEL_APP_MEMORY_MB=${APP_MEMORY_MB}
EOF
  preserve_env_settings "$DP_ENV" "$tmp"
  if [[ -f "$DP_ENV" ]] && ! diff -q <(grep -v '^#' "$DP_ENV") <(grep -v '^#' "$tmp") >/dev/null; then
    backup_file "$DP_ENV" >/dev/null
  fi
  install -m 0640 -o root -g "$DP_USER" "$tmp" "$DP_ENV"
  rm -f "$tmp"
  ok "Variables de entorno escritas en ${DP_ENV} (0640 root:${DP_USER})"
}

# Al actualizar se mantienen los ajustes que el administrador puede haber cambiado y las variables
# añadidas a mano. El resto (rutas, puertos, versión) lo decide el instalador.
preserve_env_settings() {
  local old="$1" new="$2" line key
  [[ -f "$old" ]] || return 0
  while IFS= read -r line || [[ -n "$line" ]]; do
    [[ "$line" =~ ^[A-Za-z_][A-Za-z0-9_]*= ]] || continue
    key="${line%%=*}"
    if ! grep -q "^${key}=" "$new"; then
      printf '%s\n' "$line" >>"$new"
      continue
    fi
    # DP_ENV_RESET: claves que el administrador ha pedido recalcular (--port, --profile...).
    [[ " ${DP_ENV_RESET:-} " != *" ${key} "* ]] || continue
    case "$key" in
      DOGPANEL_PUBLIC_URL|DOGPANEL_PHP_MAX_CHILDREN|DOGPANEL_APP_MEMORY_MB|DOGPANEL_SESSION_TTL_HOURS|DOGPANEL_SESSION_IDLE_MINUTES|DOGPANEL_LOG_LEVEL|DOGPANEL_TRUST_PROXY|DOGPANEL_COOKIE_SECURE|DOGPANEL_SCHEDULER|DOGPANEL_MAX_UPLOAD_MB)
        LINE="$line" KEY="$key=" awk 'index($0, ENVIRON["KEY"]) == 1 { print ENVIRON["LINE"]; next } { print }' "$new" >"${new}.merge"
        cat "${new}.merge" >"$new"
        rm -f -- "${new}.merge" ;;
    esac
  done <"$old"
}

# ---------- Código de la versión ----------

# Sin la clave original, los secretos cifrados que ya hay en la base de datos quedarían ilegibles.
check_existing_data() {
  [[ -s "${DP_ETC}/mfa.key" ]] && return 0
  run_quiet systemctl start postgresql
  local n
  n="$( (cd / && runuser -u "$DP_USER" -- psql -X -h /var/run/postgresql -d "$DP_USER" -Atc "SELECT count(*) FROM users WHERE totp_secret IS NOT NULL") 2>/dev/null || echo 0)"
  [[ ! "$n" =~ ^[1-9] ]] ||
    die "Riesgo de pérdida de datos: falta ${DP_ETC}/mfa.key y la base de datos tiene secretos cifrados con ella. Restaure el archivo antes de continuar."
}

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

# Desde dónde se puede entrar AHORA al panel, para no abrirlo más al actualizar: manda lo que Nginx
# restringe (pudo cambiarse a mano); si no restringe, lo guardado en la instalación.
current_allowed_sources() {
  local live
  if [[ -f "$DP_NGINX_PANEL" ]] && grep -Eq '^[[:space:]]*deny[[:space:]]+all;' "$DP_NGINX_PANEL"; then
    live="$(sed -n 's/^[[:space:]]*allow[[:space:]]\+\([^;]*\);.*/\1/p' "$DP_NGINX_PANEL" | grep -vxE '127\.0\.0\.1|::1' | tr '\n' ' ' | sed 's/ $//' || true)"
    printf '%s' "${live:-127.0.0.1}"
    return 0
  fi
  if conf_get DP_ALLOWED; then return 0; fi
  # Sin dato guardado solo es «cualquiera» si Nginx ya lo publica sin restricción.
  [[ -f "$DP_NGINX_PANEL" ]] || return 1
  printf 'any'
}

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
  [[ -n "${NGINX_GUARD_BAK:-}" && -f "$NGINX_GUARD_BAK" ]] && cp -a "$NGINX_GUARD_BAK" "$DP_NGINX_GUARD" || rm -f "$DP_NGINX_GUARD"
}

# Nginx ≥ 1.25.1 marca como obsoleto "listen ... http2" y pide la directiva "http2 on".
nginx_http2_directive() {
  local v="${NGINX_VERSION:-}"
  [[ -n "$v" ]] || v="$(nginx -v 2>&1 | sed -n 's|.*nginx/\([0-9.]*\).*|\1|p')" || true
  [[ -n "$v" ]] && ver_ge "$v" 1.25.1
}

# Variables H2_LISTEN (sufijo de "listen") y H2_ON (línea de directiva) para las plantillas.
nginx_http2_vars() {
  H2_LISTEN=" http2"; H2_ON=""
  if nginx_http2_directive; then H2_LISTEN=""; H2_ON="    http2 on;"; fi
}

render_dbadmin_nginx() {
  local rules
  ALLOWED_SOURCES="$(conf_get DP_ALLOWED || echo any)"
  rules="$(nginx_allow_rules)"
  nginx_http2_vars
  render "${TPL_DIR}/nginx-dbadmin.conf" /etc/nginx/conf.d/dogpanel-dbadmin.conf "ETC=${DP_ETC}" \
    "BASE=${DP_PREFIX}/dbadmin" "PORT=${DP_DBADMIN_PORT:-8444}" "ALLOW_RULES=${rules}" "H2_LISTEN=${H2_LISTEN}" "H2_ON=${H2_ON}"
}

configure_nginx() {
  [[ -d /etc/nginx/conf.d ]] || die "No existe /etc/nginx/conf.d"
  if ! grep -Rqs 'include[[:space:]]\+/etc/nginx/conf.d/\*\.conf' /etc/nginx/nginx.conf; then
    die "/etc/nginx/nginx.conf no incluye conf.d/*.conf. Añada 'include /etc/nginx/conf.d/*.conf;' dentro del bloque http y reintente (DOGPANEL no modifica nginx.conf)."
  fi
  [[ -f "${DP_ETC}/nginx-panel-custom.conf" ]] || printf '# Personalizaciones del bloque server del panel (no se sobrescribe al actualizar).\n' >"${DP_ETC}/nginx-panel-custom.conf"
  chmod 0644 "${DP_ETC}/nginx-panel-custom.conf"
  local v6="" t1 t2
  nginx_http2_vars
  [[ "${NET_IPV6_STACK:-0}" == 1 ]] && v6="    listen [::]:${PANEL_PORT} ssl${H2_LISTEN};"
  t1="$(mktemp)"; t2="$(mktemp)"
  render "${TPL_DIR}/nginx-panel.conf" "$t1" "PANEL_PORT=${PANEL_PORT}" "LISTEN_V6=${v6}" "ETC=${DP_ETC}" "ALLOW_RULES=$(nginx_allow_rules)" \
    "PREFIX=${DP_PREFIX}" "MAX_UPLOAD_MB=$((MAX_UPLOAD_MB + 5))" "API_PORT=${API_PORT}" "H2_LISTEN=${H2_LISTEN}" "H2_ON=${H2_ON}"
  render "${TPL_DIR}/nginx-sites.conf" "$t2" "SITES_CONF_DIR=${DP_NGINX_SITES_DIR}"
  NGINX_PANEL_BAK="$( [[ -f "$DP_NGINX_PANEL" ]] && backup_file "$DP_NGINX_PANEL" || true)"
  NGINX_SITES_BAK="$( [[ -f "$DP_NGINX_SITES" ]] && backup_file "$DP_NGINX_SITES" || true)"
  install -m 0644 "$t1" "$DP_NGINX_PANEL"
  install -m 0644 "$t2" "$DP_NGINX_SITES"
  NGINX_GUARD_BAK="$( [[ -f "$DP_NGINX_GUARD" ]] && backup_file "$DP_NGINX_GUARD" || true)"
  install -m 0644 "${TPL_DIR}/nginx-guard.conf" "$DP_NGINX_GUARD"
  rm -f "$t1" "$t2"
  if [[ -f /etc/nginx/conf.d/dogpanel-dbadmin.conf ]]; then render_dbadmin_nginx; fi
  nginx_test_or _nginx_revert
  run systemctl enable nginx.service
  if systemctl is-active --quiet nginx.service; then
    run systemctl reload nginx.service
  else
    run systemctl start nginx.service || die "Nginx no pudo iniciarse (¿puerto 80/443 ocupado por otro servicio?). Ver: journalctl -u nginx"
  fi
  ok "Nginx: panel en el puerto ${PANEL_PORT} (HTTPS) + include de sitios en ${DP_NGINX_SITES_DIR}"
}

# ---------- Web pública (puertos 80 y 443) ----------

# 0 = no se publica por HTTPS (el panel ya usa el 443, u otro programa lo ocupa).
public_https_port() {
  if [[ "$PANEL_PORT" == 443 ]]; then echo 0; return; fi
  if port_in_use 443 && [[ "$(port_owner 443)" != nginx ]]; then echo 0; return; fi
  echo 443
}

# render_public_server destino puerto-https tls(0|1)
render_public_server() {
  local dest="$1" https="$2" tls="$3" listen tlsconf="" guard="" port=80 ssl=""
  if [[ "$tls" == 1 ]]; then
    nginx_http2_vars
    port="$https"; ssl=" ssl${H2_LISTEN}"
    tlsconf="    ssl_certificate ${DP_ETC}/tls/panel.crt;"$'\n'"    ssl_certificate_key ${DP_ETC}/tls/panel.key;"$'\n'"    ssl_protocols TLSv1.2 TLSv1.3;"
  else
    # Por HTTP solo se consulta: registro y pago exigen HTTPS.
    guard="        limit_except GET { deny all; }"
  fi
  listen="    listen ${port}${ssl} default_server;"
  [[ "${NET_IPV6_STACK:-0}" == 1 ]] && listen+=$'\n'"    listen [::]:${port}${ssl} default_server;"
  [[ "$tls" != 1 || -z "${H2_ON}" ]] || listen+=$'\n'"${H2_ON}"
  if [[ "$tls" == 1 ]]; then
    render "${TPL_DIR}/nginx-portal.conf" "$dest" "LISTEN=${listen}" "TLS=${tlsconf}" "PREFIX=${DP_PREFIX}" \
      "API_PORT=${API_PORT}" "MAX_UPLOAD_MB=$(( ${MAX_UPLOAD_MB:-50} + 5 ))"
    return
  fi
  render "${TPL_DIR}/nginx-public.conf" "$dest" "LISTEN=${listen}" "TLS=${tlsconf}" "PREFIX=${DP_PREFIX}" \
    "PANEL_PORT=${PANEL_PORT}" "HTTPS_PORT=${https}" "API_GUARD=${guard}" "API_PORT=${API_PORT}"
}

# El sitio "Welcome to nginx" de Debian/Ubuntu reclama default_server en el puerto 80.
# Solo se desactiva si es el original del paquete, sin cambios del administrador.
disable_stock_default_site() {
  local link="${DP_NGINX_ROOT:-/etc/nginx}/sites-enabled/default" file="${DP_NGINX_ROOT:-/etc/nginx}/sites-available/default" sum
  [[ -L "$link" && "$(readlink -f "$link")" == "$(readlink -f "$file")" ]] || return 0
  sum="$(dpkg-query -W -f='${Conffiles}\n' nginx-common 2>/dev/null | awk -v f=/etc/nginx/sites-available/default '$1 == f {print $2}')"
  [[ -n "$sum" && "$(md5sum "$file" | awk '{print $1}')" == "$sum" ]] || return 0
  rm -f "$link"
  PUBLIC_DEFAULT_DISABLED=1
  info "Desactivado el sitio de bienvenida de Nginx (se restaura al desinstalar)"
}

restore_stock_default_site() {
  local root="${DP_NGINX_ROOT:-/etc/nginx}"
  [[ "${PUBLIC_DEFAULT_DISABLED:-0}" == 1 && -f "${root}/sites-available/default" && ! -e "${root}/sites-enabled/default" ]] || return 0
  ln -s "${root}/sites-available/default" "${root}/sites-enabled/default"
  PUBLIC_DEFAULT_DISABLED=0
}

configure_public_site() {
  PUBLIC_ACTIVE=0
  PUBLIC_DEFAULT_DISABLED="$(conf_get DP_PUBLIC_DEFAULT_DISABLED 2>/dev/null || echo 0)"
  if [[ "${PUBLIC_SITE:-0}" != 1 ]]; then
    if [[ -f "$DP_NGINX_PUBLIC" ]]; then
      rm -f "$DP_NGINX_PUBLIC"
      restore_stock_default_site
      nginx -t >>"$DP_LOG_FILE" 2>&1 && run systemctl reload nginx.service
    fi
    return 0
  fi
  local https t1 t2 out
  if [[ "$PANEL_PORT" == 80 ]] || { port_in_use 80 && [[ "$(port_owner 80)" != nginx ]]; }; then
    warn "No se publicó la web pública: el puerto 80 lo usa el panel u otro programa ($(port_owner 80))."
    return 0
  fi
  https="$(public_https_port)"
  t1="$(mktemp)"; t2="$(mktemp)"
  render_public_server "$t1" "$https" 0
  if [[ "$https" != 0 ]]; then render_public_server "$t2" "$https" 1; cat "$t2" >>"$t1"; fi
  disable_stock_default_site
  install -m 0644 "$t1" "$DP_NGINX_PUBLIC"
  rm -f "$t1" "$t2"
  if ! out="$(nginx -t 2>&1)"; then
    log_raw "nginx -t (web pública): $out"
    rm -f "$DP_NGINX_PUBLIC"
    restore_stock_default_site
    warn "No se publicó la web pública: otra configuración de Nginx ya es el sitio predeterminado o no es compatible."
    warn "No se modificó. Revise 'nginx -T | grep default_server' y el registro ${DP_LOG_FILE}."
    return 0
  fi
  run systemctl reload nginx.service
  PUBLIC_ACTIVE=1
  [[ "$https" != 0 ]] || warn "La web pública solo usa HTTP: el 443 no está disponible; el registro se abre en el puerto del panel."
  ok "Web pública publicada en el puerto 80$([[ "$https" != 0 ]] && echo " y ${https}")"
}

# Puertos 80/443 para visitantes. Las reglas no se retiran al desinstalar: los sitios siguen activos.
open_web_ports() {
  [[ "${PUBLIC_ACTIVE:-0}" == 1 && "${FW_SKIP:-0}" != 1 && "$FW_ACTIVE" == 1 ]] || return 0
  case "$FW_BACKEND" in
    ufw)
      run ufw allow 80/tcp comment 'dogpanel-web'
      run ufw allow 443/tcp comment 'dogpanel-web' ;;
    firewalld)
      run firewall-cmd --permanent --add-service=http --add-service=https
      run firewall-cmd --reload ;;
    *)
      warn "Firewall ${FW_BACKEND}: permita manualmente TCP 80 y 443 para la web pública."
      return 0 ;;
  esac
  ok "Firewall: puertos 80 y 443 abiertos para la web"
}

# ---------- Sitios ya existentes ----------

ensure_site_log() {
  [[ -e "$1" ]] || install -m 0640 /dev/null "$1"
  chown "$2:$2" "$1"
  chmod 0640 "$1"
}

# Aplica a los sitios creados con versiones anteriores las mismas reglas que usa el agente:
# logs/ de root (sin enlaces simbólicos) y unidades de aplicación sin rutas ".." (systemd las ignoraba).
# Vhosts anteriores: añade disable_symlinks (un sitio no puede publicar archivos de otro).
repair_vhost_symlinks() {
  local f slug changed=0 bk
  bk="$(mktemp -d)"
  for f in "$DP_NGINX_SITES_DIR"/*.conf "$DP_NGINX_SITES_DIR"/*.conf.disabled; do
    [[ -f "$f" ]] || continue
    grep -q disable_symlinks "$f" && continue
    slug="${f##*/}"; slug="${slug%.disabled}"; slug="${slug%.conf}"
    cp -a "$f" "$bk/"
    sed -i "/^    client_max_body_size /a \\    disable_symlinks if_not_owner from=${DP_SITES}/${slug};" "$f"
    changed=$((changed + 1))
  done
  if (( changed )); then
    if nginx -t >>"$DP_LOG_FILE" 2>&1; then
      run systemctl reload nginx.service
      ok "Sitios protegidos frente a enlaces simbólicos ajenos: ${changed}"
    else
      cp -a "$bk/." "$DP_NGINX_SITES_DIR/"
      warn "nginx -t falló al proteger los sitios; se dejaron como estaban (ver ${DP_LOG_FILE})."
    fi
  fi
  rm -rf "$bk"
}

# Lanzador de las aplicaciones: carga su .env ya sin privilegios (ver templates/app-run.sh).
install_app_launcher() {
  install -d -m 0755 "$DP_LIBEXEC"
  install -m 0755 "${TPL_DIR}/app-run.sh" "${DP_LIBEXEC}/app-run"
  if is_alma; then alma_fcontext bin_t "${DP_LIBEXEC}/app-run"; fi
}

# Unidades anteriores: systemd (root) leía el .env y seguía enlaces hacia archivos de otros clientes.
# Devuelve 0 si la unidad se reescribió.
repair_app_env() {
  local unit="$1" env
  grep -q '^EnvironmentFile=' "$unit" || return 1
  env="$(sed -n 's/^EnvironmentFile=-\{0,1\}//p' "$unit" | head -n1)"
  sed -i -e '/^EnvironmentFile=/d' -e "s#^ExecStart=\(.*\)\$#ExecStart=${DP_LIBEXEC}/app-run ${env} \1#" "$unit"
}

# Cuentas SFTP anteriores: tenían un uid propio y no podían sobrescribir lo creado por el panel
# o la aplicación. Pasan a compartir el uid de su sitio (como las cuentas FTP de cPanel).
repair_sftp_accounts() {
  local u group uid dir changed=0
  local -a users=()
  # Sin cuentas SFTP el grupo no existe todavía.
  IFS=, read -r -a users <<<"$(getent group dogpanel-sftp 2>/dev/null | cut -d: -f4 || true)"
  for u in "${users[@]}"; do
    group="$(id -gn "$u" 2>/dev/null)" || continue
    [[ "$group" == dp_* ]] || continue
    uid="$(id -u "$group" 2>/dev/null)" || continue
    [[ "$(id -u "$u")" != "$uid" ]] || continue
    if run usermod --non-unique --uid "$uid" "$u"; then
      changed=$((changed + 1))
    else
      warn "No se pudo actualizar la cuenta SFTP ${u} (¿hay una sesión abierta?). Repita la actualización al cerrarla."
    fi
  done
  (( changed == 0 )) || ok "Cuentas SFTP unificadas con el usuario de su sitio: ${changed}"
}

# Archivos de los sitios con el propietario correcto (chown -R no sigue enlaces simbólicos).
repair_site_ownership() {
  local dir="$1" user="$2" sub
  for sub in public app tmp; do
    if [[ -d "${dir}/${sub}" && ! -L "${dir}/${sub}" ]]; then run_quiet chown -R -P "${user}:${user}" "${dir}/${sub}"; fi
  done
}

# Scripts de cron: antes eran legibles por todos los usuarios del servidor.
repair_cron_scripts() {
  local f slug user
  for f in "$DP_ETC"/cron/*.sh; do
    [[ -f "$f" && ! -L "$f" ]] || continue
    slug="$(sed -n '2s/^# DOGPANEL cron .* (\(.*\))$/\1/p' "$f")"
    [[ -n "$slug" ]] || continue
    user="dp_${slug//-/_}"; user="${user:0:31}"
    getent passwd "$user" >/dev/null || continue
    chown "root:${user}" "$f"
    chmod 0750 "$f"
  done
}

# En GRANT, "_" es un comodín: el permiso sobre "ana_a_b" alcanzaba también bases de otra cuenta.
repair_mariadb_grants() {
  local client
  if have mariadb; then client=mariadb; elif have mysql; then client=mysql; else return 0; fi
  run_quiet "$client" --batch -e "UPDATE mysql.db SET Db = REPLACE(Db, '_', CONCAT(CHAR(92), '_')) WHERE LOCATE(CHAR(92), Db) = 0 AND LOCATE('_', Db) > 0 AND Db IN (SELECT schema_name FROM information_schema.schemata); FLUSH PRIVILEGES;"
}

# Con Node.js privado, las unidades anteriores no encontraban "node" ni "npm". Devuelve 0 si cambia.
repair_app_path() {
  local unit="$1" bin="${DP_PREFIX}/node/bin"
  [[ -x "${bin}/node" ]] || return 1
  grep -q '^Environment=PATH=' "$unit" && return 1
  sed -i "/^Environment=NODE_ENV=production\$/a Environment=PATH=${bin}:/usr/local/bin:/usr/bin:/bin" "$unit"
}

repair_sites() {
  local dir slug user unit f
  local -a restart=()
  install_app_launcher
  repair_sftp_accounts
  repair_cron_scripts
  repair_mariadb_grants
  for dir in "$DP_SITES"/*/; do
    dir="${dir%/}"; slug="${dir##*/}"
    # Un dominio en /home es un enlace: se trabaja sobre su carpeta real.
    [[ ! -L "$dir" ]] || dir="$(readlink -f "$dir")"
    user="dp_${slug//-/_}"; user="${user:0:31}"
    [[ -d "${dir}/logs" && ! -L "${dir}/logs" ]] || continue
    getent passwd "$user" >/dev/null || continue
    repair_site_ownership "$dir" "$user"
    chown "root:${user}" "${dir}/logs"
    chmod 2750 "${dir}/logs"
    find "${dir}/logs" -mindepth 1 -maxdepth 1 -type l -delete
    for f in "${DP_PHP_GLOB:-/etc/php}"/*/fpm/pool.d/"dogpanel-${slug}.conf" "${DP_FPM_DIR:-/etc/php-fpm.d}/dogpanel-${slug}.conf"; do
      if [[ -f "$f" ]]; then ensure_site_log "${dir}/logs/php-error.log" "$user"; fi
    done
    unit="${DP_UNIT_DIR}/dogpanel-app-${slug}.service"
    if [[ -f "$unit" ]]; then
      ensure_site_log "${dir}/logs/app.log" "$user"
      if grep -q '/app/\.\.' "$unit"; then
        sed -i -e "s#${dir}/app/\.\./#${dir}/#g" -e "s#${dir}/app/\.\.\$#${dir}#" \
          -e "/^Environment=NODE_ENV=production\$/a Environment=HOME=${dir}/tmp\nEnvironment=PYTHONUNBUFFERED=1" "$unit"
        restart+=("dogpanel-app-${slug}.service")
      fi
      if repair_app_path "$unit" && [[ " ${restart[*]} " != *" dogpanel-app-${slug}.service "* ]]; then
        restart+=("dogpanel-app-${slug}.service")
      fi
      if repair_app_env "$unit" && [[ " ${restart[*]} " != *" dogpanel-app-${slug}.service "* ]]; then
        restart+=("dogpanel-app-${slug}.service")
      fi
    fi
    if is_alma && have restorecon; then run_quiet restorecon -R "$dir"; fi
  done
  repair_vhost_symlinks
  if (( ${#restart[@]} )); then
    run systemctl daemon-reload
    run_quiet systemctl try-restart "${restart[@]}"
    ok "Aplicaciones reparadas (.env sin root, escritura en su carpeta y app.log): ${#restart[@]}"
  fi
}

# ---------- Aislamiento entre clientes ----------

# Reglas de puertos entre clientes: las genera el agente; esta unidad las carga al arrancar.
install_netguard() {
  local nft
  nft="$(command -v nft)" || die "Falta nftables: sin él un cliente podría conectarse a las aplicaciones de otro"
  install -d -m 0755 "${DP_ETC}/nft"
  [[ -f "${DP_ETC}/nft/netguard.nft" ]] ||
    printf 'table inet dogpanel\n' >"${DP_ETC}/nft/netguard.nft"
  local t
  t="$(mktemp)"
  render "${TPL_DIR}/dogpanel-netguard.service" "$t" "NFT=${nft}" "ETC=${DP_ETC}"
  install_if_changed "$t" "${DP_UNIT_DIR}/dogpanel-netguard.service" 0644 || true
  run systemctl daemon-reload
  run_quiet systemctl enable dogpanel-netguard.service
  run systemctl restart dogpanel-netguard.service || die "No se pudieron cargar las reglas de red (journalctl -u dogpanel-netguard)"
  ok "Aislamiento de red entre clientes activo (nftables)"
}

# systemd anterior a 247 (AlmaLinux 8) ignora ProtectProc: sin esto, el código de un cliente
# vería los procesos (y sus argumentos) de los demás. /proc se monta con hidepid=2.
configure_proc_privacy() {
  local version
  version="$(systemctl --version 2>/dev/null | awk 'NR==1 {print $2}' | cut -d. -f1)"
  [[ "$version" =~ ^[0-9]+$ ]] && (( version < 247 )) || return 0
  getent group dogpanel-proc >/dev/null || run groupadd --system dogpanel-proc
  # polkit necesita seguir viendo procesos ajenos.
  if getent passwd polkitd >/dev/null; then run usermod -a -G dogpanel-proc polkitd; fi
  local gid
  gid="$(getent group dogpanel-proc | cut -d: -f3)"
  if ! grep -Eq '^[^#]*[[:space:]]/proc[[:space:]]+proc[[:space:]]' /etc/fstab; then
    printf 'proc /proc proc defaults,hidepid=2,gid=%s 0 0 # dogpanel\n' "$gid" >>/etc/fstab
  fi
  run mount -o "remount,hidepid=2,gid=${gid}" /proc || warn "No se pudo restringir /proc; se aplicará al reiniciar"
  run_quiet systemctl try-restart polkit.service
  ok "Procesos ocultos entre usuarios (/proc con hidepid=2)"
}

# SELinux: sockets de PHP y Apache por sitio y certificados propios.
configure_selinux_hosting() {
  [[ "${SELINUX_ENABLED:-0}" == 1 ]] || return 0
  have semanage || pkg_install policycoreutils-python-utils
  install -d -m 0755 "${DP_ETC}/php" "${DP_ETC}/apache"
  install -d -m 0700 "${DP_ETC}/ssl"
  # Según la versión de la política, la regla se declara sobre /run o sobre /var/run.
  local p
  for p in 'dogpanel-php-[^/]+' 'dogpanel-web-[^/]+' 'dogpanel-dbadmin'; do
    run_quiet semanage fcontext -a -t httpd_var_run_t "/var/run/${p}(/.*)?" ||
      run_quiet semanage fcontext -a -t httpd_var_run_t "/run/${p}(/.*)?" || true
  done
  run_quiet semanage fcontext -a -t cert_t "${DP_ETC}/ssl(/.*)?" || true
  # Los PHP adicionales (Remi) traen su binario como bin_t: sin esto Nginx no puede usar su socket.
  # La regla se declara antes de instalarlos para que el paquete ya salga etiquetado.
  run_quiet semanage fcontext -a -t httpd_exec_t '/opt/remi/php[0-9]+/root/usr/sbin/php-fpm' || true
  if compgen -G '/opt/remi/php*/root/usr/sbin/php-fpm' >/dev/null; then run_quiet restorecon /opt/remi/php*/root/usr/sbin/php-fpm; fi
  run_quiet restorecon -R "${DP_ETC}/ssl"
  run semodule -i "${TPL_DIR}/dogpanel-nnp.cil" || warn "No se pudo cargar la regla SELinux para PHP y Apache aislados"
}

# AlmaLinux 8: sshd no lee sshd_config.d, donde el panel define las cuentas SFTP.
ensure_sshd_include() {
  local conf=/etc/ssh/sshd_config
  [[ -f "$conf" ]] || return 0
  if grep -Eiq '^[[:space:]]*Include[[:space:]]+/etc/ssh/sshd_config\.d/\*\.conf' "$conf"; then return 0; fi
  # Si ya hay archivos ahí que hoy sshd ignora, incluirlos cambiaría su comportamiento: decide una persona.
  if compgen -G '/etc/ssh/sshd_config.d/*.conf' >/dev/null; then
    warn "sshd_config no incluye sshd_config.d y esa carpeta ya tiene archivos: añada el Include a mano para usar SFTP"
    return 0
  fi
  local backup
  backup="${conf}.dogpanel-$(date +%s)"
  install -d -m 0755 /etc/ssh/sshd_config.d
  cp -a "$conf" "$backup"
  sed -i '1i Include /etc/ssh/sshd_config.d/*.conf' "$conf"
  if run sshd -t; then
    run_quiet systemctl try-reload-or-restart sshd.service
    ok "sshd lee ahora sshd_config.d (copia: ${backup})"
  else
    cp -a "$backup" "$conf"
    warn "sshd rechazó el cambio; se restauró la configuración. SFTP quedará deshabilitado."
  fi
}

configure_isolation() {
  ensure_sshd_include
  install_netguard
  configure_proc_privacy
  configure_selinux_hosting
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
  # AlmaLinux: reglas propias (lib/almalinux.sh). Lo que sigue es el camino de Fedora.
  if is_alma; then alma_configure_selinux; return; fi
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
  install_app_launcher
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
  if is_alma; then alma_link_cli; fi
  ok "Utilidades: ${DP_CLI}, wrapper de cron, logrotate, hook de certbot"
}

# Rangos publicados por Cloudflare: delante de un sitio, son las direcciones que ve el servidor.
# Bloquearlas cortaría a todos sus visitantes (la redirección 302 se les sigue enviando).
DP_CLOUDFLARE_RANGES="173.245.48.0/20 103.21.244.0/22 103.22.200.0/22 103.31.4.0/22 141.101.64.0/18 108.162.192.0/18 190.93.240.0/20 188.114.96.0/20 197.234.240.0/22 198.41.128.0/17 162.158.0.0/15 104.16.0.0/13 104.24.0.0/14 172.64.0.0/13 131.0.72.0/22 2400:cb00::/32 2606:4700::/32 2803:f800::/32 2405:b500::/32 2405:8100::/32 2a06:98c0::/29 2c0f:f248::/32"

# configure_fail2ban [keep] — con «keep» (actualización) no activa un servicio que el administrador detuvo.
configure_fail2ban() {
  have fail2ban-client || return 0
  install -d -m 0755 /etc/fail2ban/filter.d /etc/fail2ban/jail.d /var/log/nginx
  cat >/etc/fail2ban/filter.d/dogpanel-auth.conf <<'EOF'
# DOGPANEL — intentos fallidos de inicio de sesión en el panel (log de Nginx).
[Definition]
# Fail2ban retira la fecha antes de comparar: los corchetes llegan vacíos.
failregex = ^<HOST> - \S+ \[[^\]]*\] "POST /api/auth/login HTTP/[0-9.]+" (401|429)
ignoreregex =
EOF
  cat >/etc/fail2ban/filter.d/dogpanel-web.conf <<'EOF'
# DOGPANEL — solicitudes que Nginx reconoció como ataque (dogpanel-guard.conf).
[Definition]
failregex = ^<HOST> .*\bdp-attack [a-z-]+ \d{3}
ignoreregex =
EOF
  local file_opts="" journal_opts=""
  if is_alma; then file_opts="$(alma_fail2ban_jail_options)"; journal_opts="$file_opts"; fi
  cat >/etc/fail2ban/jail.d/dogpanel.conf <<EOF
# DOGPANEL — generado por el instalador. Direcciones de confianza: zz-dogpanel-trusted.conf.
[DEFAULT]
dp_trusted =

[dogpanel-auth]
enabled  = true
port     = ${PANEL_PORT}
filter   = dogpanel-auth
# Lee un archivo: Debian y Ubuntu fijan «backend = systemd» para todas las jails.
backend  = auto
logpath  = /var/log/nginx/dogpanel-access.log
maxretry = 10
findtime = 10m
bantime  = 1h
${file_opts}

# Una solicitud inequívocamente maliciosa bloquea desde la primera.
[dogpanel-web]
enabled  = true
port     = http,https,${PANEL_PORT}
filter   = dogpanel-web
backend  = auto
logpath  = /var/log/nginx/dogpanel-attacks.log
maxretry = 1
findtime = 1m
bantime  = 24h
ignoreip = 127.0.0.1/8 ::1 ${DP_CLOUDFLARE_RANGES} %(dp_trusted)s
${file_opts}
EOF
  # En Fedora la jail de SSH no está activa por defecto: solo se crea si no existe configuración propia.
  if [[ "$OS_FAMILY" == "rhel" ]] && ! grep -Rqs '^\[sshd\]' /etc/fail2ban/jail.local /etc/fail2ban/jail.d/; then
    printf '[sshd]\nenabled = true\n' >/etc/fail2ban/jail.d/dogpanel-sshd.conf
    [[ -z "$journal_opts" ]] || printf '%s\n' "$journal_opts" >>/etc/fail2ban/jail.d/dogpanel-sshd.conf
  fi
  touch /var/log/nginx/dogpanel-access.log /var/log/nginx/dogpanel-attacks.log
  chmod 0640 /var/log/nginx/dogpanel-attacks.log
  if [[ "${1:-}" != keep ]]; then run systemctl enable --now fail2ban.service || warn "fail2ban no pudo iniciarse"; fi
  run_quiet fail2ban-client reload
  ok "Fail2ban: jails del panel (inicio de sesión y solicitudes web maliciosas)"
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
