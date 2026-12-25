# shellcheck shell=bash
# shellcheck disable=SC2034
# =============================================================================
# DOGPANEL — instalación de componentes opcionales (lo usan component.sh, install.sh
# y el panel en «Software»). Anota en components.conf lo que queda disponible.
# =============================================================================

DP_COMPONENTS_CONF="${DP_ETC}/components.conf"
DP_DBADMIN_PORT="${DP_DBADMIN_PORT:-8444}"
ADMINER_VERSION="5.4.1"
ADMINER_SHA256="3f65364b4cc96b5e4cae1b3e448b7b6fa42b0da1eeba78bed9b3774ade830fce"

# Memoria RAM total mínima (MB) para añadir cada componente con holgura; 0 = desconocido.
component_min_ram() {
  case "$1" in
    apache | dns | dbadmin) echo 900 ;;
    mariadb | mail) echo 1700 ;;
    *) echo 0 ;;
  esac
}

component_list() {
  cat <<'LIST'
Componente  Qué añade                                   RAM adicional aprox.   RAM mínima
apache      Apache por sitio (detrás de Nginx)          ~30 MB por sitio       1 GB
mariadb     Bases de datos MariaDB                      ~150-300 MB            2 GB
dbadmin     phpMyAdmin y Adminer en el puerto 8444      ~40 MB                 1 GB
dns         Servidor DNS (BIND) para las zonas          ~50 MB                 1 GB
mail        Correo (Postfix, Dovecot, Rspamd/DKIM)      ~300-400 MB            2 GB
LIST
}

component_set() {
  local key="$1" value="$2"
  touch "$DP_COMPONENTS_CONF"
  sed -i "/^${key}=/d" "$DP_COMPONENTS_CONF"
  printf '%s=%s\n' "$key" "$value" >>"$DP_COMPONENTS_CONF"
  chmod 0644 "$DP_COMPONENTS_CONF"
}

component_server_ip() {
  if [[ -n "${SERVER_IP:-}" ]]; then echo "$SERVER_IP"; return; fi
  ip -4 route get 1.1.1.1 2>/dev/null | sed -n 's/.* src \([0-9.]*\).*/\1/p' | head -n1
}

# Abre puertos solo si ya hay un firewall activo (nunca lo activa).
component_open_ports() {
  local p
  if [[ "${FW_ACTIVE:-0}" != 1 ]]; then return 0; fi
  for p in "$@"; do
    case "$FW_BACKEND" in
      ufw) run ufw allow "$p" comment 'dogpanel' ;;
      firewalld) run firewall-cmd --permanent --add-port="$p" ;;
      *) warn "Abra manualmente ${p} en su firewall (${FW_BACKEND})" ;;
    esac
  done
  if [[ "$FW_BACKEND" == firewalld ]]; then run firewall-cmd --reload; fi
}

component_add() {
  local name="$1" force="${2:-0}" need
  need="$(component_min_ram "$name")"
  (( need > 0 )) || die "Componente desconocido: ${name} (use: component.sh list)"
  if (( HW_RAM_MB < need )) && [[ "$force" != 1 ]]; then
    die "${name} necesita al menos ${need} MB de RAM y el equipo tiene ${HW_RAM_MB} MB. Añada --force si asume el riesgo de quedarse sin memoria."
  fi
  wait_apt_idle
  "component_${name}"
  ok "Componente ${name} instalado"
}

component_apache() {
  if [[ "$OS_FAMILY" == debian ]]; then
    # Enmascarado antes de instalar: el paquete intentaría ocupar el puerto 80, que es de Nginx.
    run systemctl mask apache2.service apache-htcacheclean.service
    pkg_install apache2
  else
    pkg_install httpd mailcap
    run_quiet systemctl disable --now httpd.service
  fi
  if [[ "${SELINUX_ENABLED:-0}" == 1 ]]; then
    have semanage || pkg_install policycoreutils-python-utils
    run_quiet semanage port -a -t http_port_t -p tcp 20000-29999 || true
  fi
  component_set APACHE 1
}

component_mariadb() {
  if [[ "$OS_FAMILY" == debian ]]; then
    pkg_install mariadb-server mariadb-client
  else
    if is_alma && [[ "$(alma_major)" == 8 ]]; then run_quiet dnf module enable -y -q mariadb:10.11; fi
    pkg_install mariadb-server
    # El paquete de RHEL escucha en todas las interfaces; las bases de los clientes son locales.
    if ! grep -rqsE '^[[:space:]]*(bind-address|skip-networking)' /etc/my.cnf /etc/my.cnf.d; then
      printf '# DOGPANEL: solo conexiones locales.\n[mysqld]\nbind-address=127.0.0.1\n' >/etc/my.cnf.d/zz-dogpanel.cnf
    fi
  fi
  run_quiet systemctl enable mariadb.service
  run systemctl restart mariadb.service || die "MariaDB no arrancó"
  component_set MARIADB 1
}

component_dns() {
  local include named_group ns ip
  if [[ "$OS_FAMILY" == debian ]]; then
    pkg_install bind9 bind9-utils
    include=/etc/bind/dogpanel-zones.conf
    named_group=bind
    grep -q 'dogpanel-zones.conf' /etc/bind/named.conf.local || printf 'include "%s";\n' "$include" >>/etc/bind/named.conf.local
    # Solo autoritativo: un resolutor abierto a internet se usa para atacar a terceros.
    if ! grep -q 'dogpanel' /etc/bind/named.conf.options; then
      sed -i 's/^\([[:space:]]*\)recursion .*;/\1\/\/ recursion (dogpanel)/' /etc/bind/named.conf.options
      sed -i '0,/^options {/s//options {\n\trecursion no; \/\/ dogpanel\n\tallow-transfer { none; };/' /etc/bind/named.conf.options
    fi
    install -d -m 0755 /etc/bind/dogpanel
  else
    pkg_install bind bind-utils
    include=/etc/named/dogpanel-zones.conf
    named_group=named
    if ! grep -q 'dogpanel' /etc/named.conf; then
      cp -a /etc/named.conf /etc/named.conf.dogpanel-orig
      sed -i -e 's/listen-on port 53 {[^}]*};/listen-on port 53 { any; };/' \
        -e 's/listen-on-v6 port 53 {[^}]*};/listen-on-v6 port 53 { any; };/' \
        -e 's/allow-query *{[^}]*};/allow-query { any; };/' \
        -e 's/^\([[:space:]]*\)recursion yes;/\1recursion no; \/\/ dogpanel/' /etc/named.conf
      printf 'include "%s";\n' "$include" >>/etc/named.conf
    fi
    install -d -m 0755 /var/named/dogpanel
  fi
  [[ -f "$include" ]] || printf '// Generado por DOGPANEL.\n' >"$include"
  chmod 0644 "$include"
  chgrp "$named_group" "$include"
  if [[ "${SELINUX_ENABLED:-0}" == 1 ]] && have restorecon; then run_quiet restorecon -R /var/named /etc/named; fi
  run named-checkconf || die "La configuración de BIND no es válida (ver $DP_LOG_FILE)"
  run_quiet systemctl enable named.service
  run systemctl restart named.service || die "BIND no arrancó: journalctl -u named"
  component_open_ports 53/tcp 53/udp
  ip="$(component_server_ip)"
  ns="${DNS_NS:-}"
  component_set DNS 1
  component_set DNS_NS "$ns"
  component_set SERVER_IP "$ip"
  [[ -n "$ns" ]] || warn "Sin DNS_NS: cada zona usará ns1.<zona> → ${ip}. Registre esos servidores de nombres en su registrador."
}

component_mail() {
  local host dovecot_version rspamd_group dovecot_conf s
  host="${MAIL_HOSTNAME:-$(hostname -f 2>/dev/null || hostname)}"
  [[ "$host" =~ ^[a-zA-Z0-9.-]+$ ]] || die "Nombre de host inválido; indique MAIL_HOSTNAME=mail.su-dominio"
  if [[ "$host" != *.* ]]; then
    host="${host}.local"
    warn "Indique MAIL_HOSTNAME con un dominio real: otros servidores rechazarán «${host}»."
  fi
  if port_in_use 25 && ! have postfix; then die "El puerto 25 ya está ocupado por otro servidor de correo"; fi

  if [[ "$OS_FAMILY" == debian ]]; then
    printf 'postfix postfix/main_mailer_type select No configuration\n' | debconf-set-selections
    pkg_install postfix dovecot-imapd dovecot-lmtpd rspamd
    [[ -f /etc/postfix/main.cf ]] || cp /usr/share/postfix/main.cf.debian /etc/postfix/main.cf
    [[ -f /etc/postfix/master.cf ]] || cp /usr/share/postfix/master.cf.dist /etc/postfix/master.cf
  else
    pkg_install epel-release
    pkg_install postfix dovecot
    if ! run dnf install -y -q rspamd; then
      info "rspamd no está en EPEL para esta versión: se usa el repositorio oficial de rspamd.com"
      run curl -fsSL --proto '=https' -o /etc/yum.repos.d/rspamd.repo "https://rspamd.com/rpm-stable/centos-$(alma_major)/rspamd.repo" ||
        die "No se pudo añadir el repositorio de rspamd"
      run dnf install -y -q rspamd || die "No se pudo instalar rspamd (ver $DP_LOG_FILE)"
    fi
  fi
  rspamd_group=_rspamd
  getent group "$rspamd_group" >/dev/null || rspamd_group=rspamd

  getent group vmail >/dev/null || run groupadd --system vmail
  getent passwd vmail >/dev/null || run useradd --system --gid vmail --home-dir /var/vmail --no-create-home --shell /usr/sbin/nologin vmail
  install -d -m 0750 -o vmail -g vmail /var/vmail
  install -d -m 0755 "${DP_ETC}/mail"
  touch "${DP_ETC}/mail/domains" "${DP_ETC}/mail/mailboxes" "${DP_ETC}/mail/senders" "${DP_ETC}/mail/users"
  chown root:dovecot "${DP_ETC}/mail/users"
  chmod 0640 "${DP_ETC}/mail/users"
  install -d -m 0750 -o root -g "$rspamd_group" /var/lib/dogpanel-dkim

  # ---------- Dovecot (la sintaxis cambió por completo en 2.4) ----------
  dovecot_version="$(dovecot --version | cut -d' ' -f1)"
  dovecot_conf=/etc/dovecot/dovecot.conf
  [[ -f "${dovecot_conf}.dogpanel-orig" ]] || cp -a "$dovecot_conf" "${dovecot_conf}.dogpanel-orig"
  if ver_ge "$dovecot_version" 2.4; then dovecot_version=2.4; else dovecot_version=2.3; fi
  render "${TPL_DIR}/dovecot-${dovecot_version}.conf" "$dovecot_conf" "ETC=${DP_ETC}" "HOST=${host}"
  chmod 0644 "$dovecot_conf"

  # ---------- Postfix ----------
  local -a settings=(
    "myhostname=${host}" "mydestination=localhost.localdomain, localhost" "inet_interfaces=all" "inet_protocols=all"
    "virtual_mailbox_domains=texthash:${DP_ETC}/mail/domains"
    "virtual_mailbox_maps=texthash:${DP_ETC}/mail/mailboxes"
    "virtual_transport=lmtp:unix:private/dovecot-lmtp"
    "smtpd_sender_login_maps=texthash:${DP_ETC}/mail/senders"
    "smtpd_sasl_type=dovecot" "smtpd_sasl_path=private/auth" "smtpd_sasl_auth_enable=no"
    # Nada de «mynetworks»: el código de los clientes corre en esta máquina y no debe poder enviar sin autenticarse.
    "smtpd_relay_restrictions=permit_sasl_authenticated,reject_unauth_destination"
    "smtpd_sender_restrictions="
    "authorized_submit_users=root" "disable_vrfy_command=yes" "message_size_limit=26214400"
    "smtpd_client_message_rate_limit=120" "smtpd_client_recipient_rate_limit=300"
    "smtpd_tls_cert_file=${DP_ETC}/tls/panel.crt" "smtpd_tls_key_file=${DP_ETC}/tls/panel.key"
    "smtpd_tls_security_level=may" "smtp_tls_security_level=may"
    "smtpd_milters=unix:rspamd/milter.sock" "non_smtpd_milters=unix:rspamd/milter.sock"
    "milter_protocol=6" "milter_default_action=accept"
  )
  for s in "${settings[@]}"; do run postconf -e "$s" || die "postconf falló: $s"; done
  run postconf -M "submission/inet=submission inet n - n - - smtpd"
  for s in smtpd_tls_security_level=encrypt smtpd_sasl_auth_enable=yes "smtpd_sender_restrictions=reject_sender_login_mismatch" \
    "smtpd_relay_restrictions=permit_sasl_authenticated,reject" milter_macro_daemon_name=ORIGINATING; do
    run postconf -P "submission/inet/${s}"
  done

  # ---------- Rspamd: antispam y firma DKIM ----------
  install -d -m 0755 /etc/rspamd/local.d
  # El socket queda dentro del chroot de Postfix y solo él puede usarlo: un proceso de un cliente
  # no puede pedir que le firmen correo con el dominio de otro.
  # setgid: el socket nace con el grupo postfix (rspamd no puede cambiar de grupo por sí mismo).
  install -d -m 2750 -o "$rspamd_group" -g postfix /var/spool/postfix/rspamd
  cat >/etc/rspamd/local.d/worker-proxy.inc <<CONF
milter = yes;
bind_socket = "/var/spool/postfix/rspamd/milter.sock mode=0660 owner=${rspamd_group} group=postfix";
upstream "local" { default = yes; self_scan = yes; }
CONF
  printf 'enabled = false;\n' >/etc/rspamd/local.d/worker-controller.inc
  printf 'enabled = false;\n' >/etc/rspamd/local.d/worker-normal.inc
  cat >/etc/rspamd/local.d/dkim_signing.conf <<'CONF'
path = "/var/lib/dogpanel-dkim/$domain.key";
selector = "dogpanel";
sign_authenticated = true;
sign_local = false;
use_esld = false;
allow_username_mismatch = true;
CONF

  if [[ "${SELINUX_ENABLED:-0}" == 1 ]]; then
    have semanage || pkg_install policycoreutils-python-utils
    alma_fcontext mail_home_rw_t "/var/vmail(/.*)?"
    # En AlmaLinux 10 la carpeta de datos de Postfix nace sin su contexto y no arranca.
    run_quiet restorecon -R /var/vmail "${DP_ETC}/mail" /var/spool/postfix /var/lib/postfix /var/lib/dovecot
    run semodule -i "${TPL_DIR}/dogpanel-mail.cil" || warn "No se pudo cargar la regla SELinux del filtro de correo: se enviará sin firma DKIM"
  fi
  run_quiet newaliases
  run postfix check || die "La configuración de Postfix no es válida (ver $DP_LOG_FILE)"
  run doveconf -n || die "La configuración de Dovecot no es válida (ver $DP_LOG_FILE)"
  run_quiet systemctl enable rspamd.service dovecot.service postfix.service
  run systemctl restart rspamd.service || die "Rspamd no arrancó: journalctl -u rspamd"
  run systemctl restart dovecot.service || die "Dovecot no arrancó: journalctl -u dovecot"
  run systemctl restart postfix.service || die "Postfix no arrancó: journalctl -u postfix"
  component_open_ports 25/tcp 587/tcp 143/tcp 993/tcp
  component_set MAIL 1
  component_set MAIL_HOSTNAME "$host"
  component_set DOVECOT "$dovecot_version"
  component_set RSPAMD_GROUP "$rspamd_group"
  info "Puertos: 25 (entrada), 587 (envío autenticado), 993 (IMAP). Usa el certificado del panel: instale uno válido para ${host}."
}

# phpMyAdmin y Adminer, en un origen distinto del panel (otro puerto) y con su propio usuario
# de sistema, sin salida a la red: solo pueden hablar con las bases de datos locales.
component_dbadmin() {
  local fpm="" v base="${DP_PREFIX}/dbadmin" tmp pma sum group
  if [[ "$OS_FAMILY" == debian ]]; then
    pkg_install php-fpm php-cli php-mysql php-pgsql php-mbstring php-xml php-zip php-gd php-curl
    for v in /usr/sbin/php-fpm8.*; do [[ -x "$v" ]] && fpm="$v"; done
    v="${fpm##*php-fpm}"
    run_quiet systemctl disable --now "php${v}-fpm.service"
  else
    if is_alma && [[ "$(alma_major)" != 10 ]]; then run_quiet dnf module enable -y -q php:8.2; fi
    pkg_install php-fpm php-cli php-mysqlnd php-pgsql php-mbstring php-xml php-gd
    fpm=/usr/sbin/php-fpm
  fi
  [[ -x "$fpm" ]] || die "No se encontró PHP-FPM"
  component_set PHP 1

  getent passwd dogpanel-db >/dev/null || run useradd --system --user-group --home-dir "$base" --no-create-home --shell /usr/sbin/nologin dogpanel-db
  group=www-data
  [[ "$OS_FAMILY" == rhel ]] && group=nginx
  run usermod -a -G dogpanel-db "$group"
  install -d -m 0755 "$base" "${base}/phpmyadmin" "${base}/adminer"
  install -d -m 0700 -o dogpanel-db -g dogpanel-db "${base}/tmp"

  tmp="$(mktemp -d)"
  pma="$(curl -fsS --proto '=https' --max-time 30 https://www.phpmyadmin.net/home_page/version.txt | head -n1 | tr -d '\r')"
  [[ "$pma" =~ ^[0-9]+(\.[0-9]+){1,3}$ ]] || die "No se pudo consultar la versión de phpMyAdmin"
  run curl -fsSL --proto '=https' --retry 3 -o "${tmp}/pma.tar.xz" "https://files.phpmyadmin.net/phpMyAdmin/${pma}/phpMyAdmin-${pma}-all-languages.tar.xz" ||
    die "Descarga de phpMyAdmin fallida"
  sum="$(curl -fsSL --proto '=https' --max-time 30 "https://files.phpmyadmin.net/phpMyAdmin/${pma}/phpMyAdmin-${pma}-all-languages.tar.xz.sha256" | awk '{print $1}')"
  [[ "$(sha256sum "${tmp}/pma.tar.xz" | awk '{print $1}')" == "$sum" ]] || die "La suma SHA-256 de phpMyAdmin no coincide"
  run tar -xJf "${tmp}/pma.tar.xz" -C "${base}/phpmyadmin" --strip-components=1 --no-same-owner
  rm -rf "${base}/phpmyadmin/setup"
  run curl -fsSL --proto '=https' --retry 3 -o "${tmp}/adminer.php" "https://github.com/vrana/adminer/releases/download/v${ADMINER_VERSION}/adminer-${ADMINER_VERSION}.php" ||
    die "Descarga de Adminer fallida"
  [[ "$(sha256sum "${tmp}/adminer.php" | awk '{print $1}')" == "$ADMINER_SHA256" ]] || die "La suma SHA-256 de Adminer no coincide"
  install -m 0644 "${tmp}/adminer.php" "${base}/adminer/adminer.php"
  install -m 0644 "${TPL_DIR}/adminer-index.php" "${base}/adminer/index.php"
  rm -rf "$tmp"

  cat >"${base}/phpmyadmin/config.inc.php" <<CONF
<?php
\$cfg['blowfish_secret'] = sodium_hex2bin('$(openssl rand -hex 32)');
\$cfg['Servers'][1]['auth_type'] = 'cookie';
\$cfg['Servers'][1]['host'] = 'localhost';
\$cfg['Servers'][1]['AllowNoPassword'] = false;
\$cfg['Servers'][1]['AllowRoot'] = false;
\$cfg['AllowArbitraryServer'] = false;
\$cfg['TempDir'] = '${base}/tmp';
\$cfg['VersionCheck'] = false;
CONF
  chown root:dogpanel-db "${base}/phpmyadmin/config.inc.php"
  chmod 0640 "${base}/phpmyadmin/config.inc.php"

  render "${TPL_DIR}/dbadmin-fpm.conf" "${DP_ETC}/dbadmin-fpm.conf" "BASE=${base}"
  render "${TPL_DIR}/dbadmin.service" "${DP_UNIT_DIR}/dogpanel-dbadmin.service" "BASE=${base}" "FPM=${fpm}" "ETC=${DP_ETC}"
  local rules
  ALLOWED_SOURCES="$(conf_get DP_ALLOWED || echo any)"
  rules="$(nginx_allow_rules)"
  render "${TPL_DIR}/nginx-dbadmin.conf" /etc/nginx/conf.d/dogpanel-dbadmin.conf "ETC=${DP_ETC}" "BASE=${base}" "PORT=${DP_DBADMIN_PORT}" "ALLOW_RULES=${rules}"
  if [[ "${SELINUX_ENABLED:-0}" == 1 ]]; then
    have semanage || pkg_install policycoreutils-python-utils
    run_quiet semanage port -a -t http_port_t -p tcp "$DP_DBADMIN_PORT" || run_quiet semanage port -m -t http_port_t -p tcp "$DP_DBADMIN_PORT"
    run setsebool -P httpd_can_network_connect_db 1
    alma_fcontext httpd_sys_content_t "${base}(/.*)?"
    alma_fcontext httpd_sys_rw_content_t "${base}/tmp(/.*)?"
    run_quiet restorecon -R "$base"
  fi
  run nginx -t || die "nginx -t falló tras añadir phpMyAdmin"
  run systemctl daemon-reload
  run_quiet systemctl enable dogpanel-dbadmin.service
  run systemctl restart dogpanel-dbadmin.service || die "No arrancó dogpanel-dbadmin"
  run systemctl reload nginx.service
  component_open_ports "${DP_DBADMIN_PORT}/tcp"
  component_set DBADMIN "$DP_DBADMIN_PORT"
  info "phpMyAdmin: https://<servidor>:${DP_DBADMIN_PORT}/phpmyadmin/  ·  Adminer (PostgreSQL): https://<servidor>:${DP_DBADMIN_PORT}/adminer/"
}
