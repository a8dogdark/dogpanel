#!/usr/bin/env bash
# Pruebas de las funciones puras del instalador (no requieren root ni modifican el sistema).
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
export DP_LOG_FILE=/dev/null NO_COLOR=1
# shellcheck source=/dev/null
. "$ROOT/installer/lib/common.sh"
# shellcheck source=/dev/null
. "$ROOT/installer/lib/detect.sh"
# shellcheck source=/dev/null
. "$ROOT/installer/lib/packages.sh"
TPL_DIR="$ROOT/installer/templates"
# shellcheck source=/dev/null
. "$ROOT/installer/lib/configure.sh"
# shellcheck source=/dev/null
. "$ROOT/installer/lib/almalinux.sh"

PASS=0; FAIL=0
t() { local name="$1"; shift; if "$@"; then PASS=$((PASS+1)); else FAIL=$((FAIL+1)); echo "FALLO: $name"; fi; }
nt() { local name="$1"; shift; if "$@"; then FAIL=$((FAIL+1)); echo "FALLO (debía fallar): $name"; else PASS=$((PASS+1)); fi; }
eq() { [[ "$1" == "$2" ]] || { echo "  esperado: [$2]"; echo "  obtenido: [$1]"; return 1; }; }

# Validaciones
t "puerto válido" valid_port 8443
nt "puerto 0" valid_port 0
nt "puerto 70000" valid_port 70000
nt "puerto texto" valid_port abc
t "IPv4" valid_ipv4 192.168.1.10
nt "IPv4 >255" valid_ipv4 192.168.1.300
t "CIDR" valid_cidr 10.0.0.0/8
t "IP sola" valid_cidr 203.0.113.7
nt "CIDR /33" valid_cidr 10.0.0.0/33
nt "CIDR basura" valid_cidr '1.2.3.4; rm -rf /'
t "IPv6 CIDR" valid_cidr 2001:db8::/32
t "usuario panel" valid_panel_user admin
nt "usuario corto" valid_panel_user ab
nt "usuario con espacio" valid_panel_user 'a b c'
t "email" valid_email a@b.co
nt "email inválido" valid_email 'nope'

# Política de contraseñas (misma que la API)
t "contraseña fuerte" check_password 'Clave-Segura-2026!' admin
nt "sin símbolo" check_password 'ClaveSegura2026' admin
nt "corta" check_password 'Ab1!' admin
nt "contiene usuario" check_password 'Admin-Segura-2026!' admin
nt "sin mayúscula" check_password 'clave-segura-2026!' admin

# Red
t "red /24" eq "$(ipv4_network 192.168.1.151/24)" "192.168.1.0/24"
t "red /16" eq "$(ipv4_network 172.20.5.4/16)" "172.20.0.0/16"
t "privada 10/8" is_private_ipv4 10.1.2.3
t "privada 172.16/12" is_private_ipv4 172.31.0.1
nt "pública" is_private_ipv4 8.8.8.8
nt "172.32 pública" is_private_ipv4 172.32.0.1

# Versiones
t "ver_ge igual" ver_ge 20.11.0 20.11.0
t "ver_ge mayor" ver_ge 22.1.0 20.11.0
nt "ver_ge menor" ver_ge 18.19.0 20.11.0

# Perfiles
apply_profile LITE; t "LITE heap" eq "$API_HEAP_MB" 160
apply_profile PERFORMANCE; t "PERF php" eq "$PHP_MAX_CHILDREN" 10
HW_RAM_MB=1900; recommend_profile; t "2GB→LITE" eq "$PROFILE_RECOMMENDED" LITE
HW_RAM_MB=3900; recommend_profile; t "4GB→STANDARD" eq "$PROFILE_RECOMMENDED" STANDARD
HW_RAM_MB=16000; recommend_profile; t "16GB→PERFORMANCE" eq "$PROFILE_RECOMMENDED" PERFORMANCE

# Arquitecturas
uname() { echo "$FAKE_ARCH"; }
FAKE_ARCH=x86_64; detect_arch; t "x86_64" eq "$ARCH/$NODE_ARCH/$ARCH_SUPPORTED" "amd64/x64/1"
FAKE_ARCH=aarch64; detect_arch; t "aarch64" eq "$ARCH/$NODE_ARCH" "arm64/arm64"
FAKE_ARCH=armv7l; detect_arch; t "armv7l" eq "$ARCH/$NODE_ARCH" "armv7/armv7l"
FAKE_ARCH=armv6l; detect_arch; t "armv6 no soportada" eq "$ARCH_SUPPORTED" 0
FAKE_ARCH=i686; detect_arch; t "i686 no soportada" eq "$ARCH_SUPPORTED" 0
unset -f uname

# Matriz de compatibilidad
chk() { OS_ID="$1"; OS_VERSION="$2"; detect_os_support; eq "$OS_SUPPORT" "$3"; }
t "Ubuntu 22.04" chk ubuntu 22.04 expected
t "Ubuntu 24.04" chk ubuntu 24.04 expected
t "Ubuntu 26.04" chk ubuntu 26.04 expected
t "Ubuntu 20.04 no" chk ubuntu 20.04 unsupported
t "Debian 11" chk debian 11 expected
t "Debian 13" chk debian 13 expected
t "Debian 12 (Raspberry Pi OS)" chk debian 12 expected
t "Raspbian 11" chk raspbian 11 expected
t "Debian 10 no" chk debian 10 unsupported
t "Ubuntu 24.10 (intermedia)" chk ubuntu 24.10 expected
t "Ubuntu 25.04 (intermedia)" chk ubuntu 25.04 expected
t "Ubuntu 25.10 (intermedia)" chk ubuntu 25.10 expected
t "Ubuntu 28.04 (futura)" chk ubuntu 28.04 expected
t "Ubuntu 18.04 no" chk ubuntu 18.04 unsupported
t "Ubuntu 21.10 no" chk ubuntu 21.10 unsupported
OS_ID=debian; OS_VERSION=""; OS_CODENAME=trixie; detect_os_support; t "Debian sin VERSION_ID (trixie)" eq "$OS_SUPPORT" expected
OS_CODENAME=""
# Modo compatible (contenedores/VPS sin espacios de nombres: systemd falla con 226/NAMESPACE)
tmpu="$(mktemp -d)"
( DP_UNIT_DIR="$tmpu"; run() { return 0; }; run_quiet() { return 0; }; warn() { :; }; enable_compat_mode )
t "modo compatible: drop-in del agente" grep -q 'ProtectSystem=no' "$tmpu/dogpanel-agent.service.d/10-compat.conf"
t "modo compatible: drop-in de la API" grep -q 'PrivateTmp=no' "$tmpu/dogpanel-api.service.d/10-compat.conf"
t "modo compatible conserva NoNewPrivileges (no lo desactiva)" bash -c '! grep -q NoNewPrivileges "$1"' _ "$tmpu/dogpanel-api.service.d/10-compat.conf"
rm -rf "$tmpu"
t "detecta 226/NAMESPACE" bash -c '. "$1"; systemctl() { [[ "$1" == show ]] && echo 226; return 0; }; unit_namespace_failed x' _ "$ROOT/installer/lib/configure.sh"
nt "no confunde otro fallo con 226" bash -c '. "$1"; systemctl() { [[ "$1" == show ]] && echo 1; return 0; }; unit_namespace_failed x' _ "$ROOT/installer/lib/configure.sh"

# Reloj del sistema (Raspberry Pi sin batería)
date() { echo "${FAKE_YEAR}"; }
FAKE_YEAR=1970; nt "reloj en 1970 no es válido" clock_is_sane
FAKE_YEAR=2026; t "reloj en 2026 es válido" clock_is_sane
unset -f date
# RAM de las Raspberry Pi (MemTotal real: ~1.8 GB en el modelo de 2 GB, ~3.7 GB en el de 4 GB, ~7.6 GB en el de 8 GB)
HW_RAM_MB=1800; recommend_profile; t "Pi 2GB→LITE" eq "$PROFILE_RECOMMENDED" LITE
HW_RAM_MB=3700; recommend_profile; t "Pi 4GB→STANDARD" eq "$PROFILE_RECOMMENDED" STANDARD
HW_RAM_MB=7600; recommend_profile; t "Pi 8GB→PERFORMANCE" eq "$PROFILE_RECOMMENDED" PERFORMANCE
t "Debian 10 no" chk debian 10 unsupported
t "Raspbian 12" chk raspbian 12 expected
t "Fedora 41" chk fedora 41 expected
t "Fedora 38 no" chk fedora 38 unsupported
t "Arch no" chk arch "" unsupported
t "AlmaLinux 8.10" chk almalinux 8.10 expected
t "AlmaLinux 9.6" chk almalinux 9.6 expected
t "AlmaLinux 10.0" chk almalinux 10.0 expected
t "AlmaLinux 7 no" chk almalinux 7.9 unsupported
t "AlmaLinux 11 no" chk almalinux 11.0 unsupported

# Separación por distribución: los paquetes y ajustes de AlmaLinux no afectan a Debian ni Fedora
FW_BACKEND=none; FW_ACTIVE=0
OS_ID=debian; OS_FAMILY=debian
t "Debian: base sin cambios" eq "$(pkgs_base)" "ca-certificates curl openssl tar xz-utils iproute2 cron logrotate procps nftables"
t "Debian: postgres sin cambios" eq "$(pkgs_postgres)" "postgresql postgresql-client"
t "Debian: fail2ban sin cambios" eq "$(pkgs_fail2ban)" fail2ban
nt "Debian no es AlmaLinux" is_alma
OS_ID=fedora; OS_FAMILY=rhel
t "Fedora: base sin cambios" eq "$(pkgs_base)" "ca-certificates curl openssl tar xz iproute cronie logrotate procps-ng policycoreutils-python-utils nftables"
t "Fedora: fail2ban sin cambios" eq "$(pkgs_fail2ban)" fail2ban
OS_ID=almalinux; OS_FAMILY=rhel
t "AlmaLinux: sin paquetes de APT" bash -c '! grep -qE "xz-utils|iproute2|postgresql-client| cron " <<<" $1 "' _ "$(pkgs_base | tr '\n' ' ') $(pkgs_postgres)"
t "AlmaLinux sin firewalld: fail2ban-server" eq "$(pkgs_fail2ban)" fail2ban-server
FW_BACKEND=firewalld; FW_ACTIVE=1
t "AlmaLinux con firewalld: fail2ban" eq "$(pkgs_fail2ban)" fail2ban

# Gestor de paquetes elegido por familia
have() { [[ "$1" == dnf || "$1" == apt-get ]]; }
OS_FAMILY=rhel; detect_pkg_manager; t "rhel → dnf" eq "$PKG_MANAGER" dnf
OS_FAMILY=debian; detect_pkg_manager; t "debian → apt" eq "$PKG_MANAGER" apt
have() { command -v "$1" >/dev/null 2>&1; }

# pg_hba de un clúster recién creado en AlmaLinux
hbad="$(mktemp -d)"
printf 'local all all peer\nhost all all 127.0.0.1/32 ident\nhost all all ::1/128 ident\n' >"$hbad/pg_hba.conf"
alma_pg_hba_scram "$hbad" >/dev/null
t "pg_hba: TCP con scram" eq "$(grep -c scram-sha-256 "$hbad/pg_hba.conf")" 2
t "pg_hba: socket sigue en peer" grep -q '^local all all peer$' "$hbad/pg_hba.conf"
rm -rf "$hbad"

# Plantillas: ninguna variable sin sustituir y valores aplicados
tmp="$(mktemp -d)"
NODE_BIN=/usr/bin/node; apply_profile STANDARD
render "$TPL_DIR/dogpanel-api.service" "$tmp/api" "ETC=/etc/dogpanel" "PREFIX=/opt/dogpanel" "NODE_BIN=$NODE_BIN" "USER=dogpanel" "STATE=/var/lib/dogpanel" "LOGDIR=/var/log/dogpanel" "API_HEAP_MB=$API_HEAP_MB" "API_MEM_MB=$API_MEM_MB" "AGENT_HEAP_MB=$AGENT_HEAP_MB" "AGENT_MEM_MB=$AGENT_MEM_MB"
nt "unidad agente: sin User= (systemd 255 quitaría CAP_SETUID)" grep -q '^User=' "$TPL_DIR/dogpanel-agent.service"
t "unidad API: usuario" grep -q '^User=dogpanel$' "$tmp/api"
t "unidad API: ProtectSystem" grep -q '^ProtectSystem=strict$' "$tmp/api"
t "unidad API: sin capacidades" grep -q '^CapabilityBoundingSet=$' "$tmp/api"
ALLOWED_SOURCES="192.168.1.0/24 203.0.113.7"
rules="$(nginx_allow_rules)"
t "allow LAN" grep -q 'allow 192.168.1.0/24;' <<<"$rules"
t "deny all" grep -q 'deny all;' <<<"$rules"
ALLOWED_SOURCES="any"
t "acceso público sin deny" bash -c '! grep -q "deny all" <<<"$1"' _ "$(nginx_allow_rules)"
render "$TPL_DIR/nginx-panel.conf" "$tmp/panel" "PANEL_PORT=8443" "LISTEN_V6=" "ETC=/etc/dogpanel" "ALLOW_RULES=$rules" "PREFIX=/opt/dogpanel" "MAX_UPLOAD_MB=55" "API_PORT=3100" "H2_LISTEN= http2" "H2_ON="
t "nginx: listen 8443 ssl" grep -q 'listen 8443 ssl http2;' "$tmp/panel"
t "nginx: proxy API" grep -q 'proxy_pass http://127.0.0.1:3100;' "$tmp/panel"
t "nginx: XFF sobrescrito" grep -q 'proxy_set_header X-Forwarded-For $remote_addr;' "$tmp/panel"
t "nginx: CSP" grep -q "Content-Security-Policy \"default-src 'self'" "$tmp/panel"
t "nginx: llaves equilibradas" eq "$(grep -o '{' "$tmp/panel" | wc -l)" "$(grep -o '}' "$tmp/panel" | wc -l)"
nt "render detecta variables faltantes" bash -c ". '$ROOT/installer/lib/common.sh'; render '$TPL_DIR/nginx-sites.conf' /dev/null 2>/dev/null"

# SAN del certificado
NET_PRIVATE_IPS=(192.168.1.10); NET_PUBLIC_IPS=(203.0.113.5); EXTRA_SAN_IPS=(); ACCESS_IP=192.168.1.10
san="$(tls_san_list)"
t "SAN incluye IP privada" grep -q 'IP:192.168.1.10' <<<"$san"
t "SAN incluye IP pública" grep -q 'IP:203.0.113.5' <<<"$san"
t "SAN sin duplicados" eq "$(grep -o 'IP:192.168.1.10' <<<"$san" | wc -l)" 1
# Generación real del certificado (en un directorio temporal)
DP_ETC="$tmp/etc"; mkdir -p "$DP_ETC/tls"
chown() { :; }
ensure_tls_cert >/dev/null
t "certificado generado" test -s "$DP_ETC/tls/panel.crt"
t "clave 0600" eq "$(stat -c %a "$DP_ETC/tls/panel.key")" 600
t "certificado con SAN de IP" bash -c "openssl x509 -in '$DP_ETC/tls/panel.crt' -noout -ext subjectAltName | grep -q 'IP Address:192.168.1.10'"
t "certificado no es CA" bash -c "openssl x509 -in '$DP_ETC/tls/panel.crt' -noout -ext basicConstraints | grep -q 'CA:FALSE'"
unset -f chown
rm -rf "$tmp"

# Web pública
tmp="$(mktemp -d)"
PANEL_PORT=8443; API_PORT=3100; NET_IPV6_STACK=1; DP_PREFIX=/opt/dogpanel; DP_ETC=/etc/dogpanel
render_public_server "$tmp/http" 443 0; render_public_server "$tmp/https" 443 1
t "web pública: 80 predeterminado" grep -q '^    listen 80 default_server;$' "$tmp/http"
t "web pública: IPv6" grep -q 'listen \[::\]:80 default_server;' "$tmp/http"
t "web pública: HTTP solo consulta" grep -q 'limit_except GET' "$tmp/http"
# Nginx anterior a 1.25.1 declara HTTP/2 en "listen"; los posteriores, con la directiva "http2 on".
https_http2() {
  grep -q 'listen 443 ssl http2 default_server;' "$1" ||
    { grep -q 'listen 443 ssl default_server;' "$1" && grep -qE '^[[:space:]]*http2 on;' "$1"; }
}
t "web pública: HTTPS con TLS y HTTP/2" https_http2 "$tmp/https"
nt "web pública: HTTPS admite registro" grep -q 'limit_except' "$tmp/https"
t "portal: marca las peticiones de la API" grep -q 'proxy_set_header X-DogPanel-Portal public;' "$tmp/https"
t "portal: publica la aplicación de clientes" grep -q 'try_files $uri /index.html;' "$tmp/https"
t "panel: borra la marca del portal" grep -q 'proxy_set_header X-DogPanel-Portal "";' "$TPL_DIR/nginx-panel.conf"
t "web pública: no publica el resto de la API" grep -q 'location ^~ /api/ {' "$tmp/http"
nt "web pública: sin server_name _ (choca con el de AlmaLinux)" grep -q 'server_name _;' "$tmp/http"
NGINX_VERSION=1.26.3; render_public_server "$tmp/new" 443 1; unset NGINX_VERSION
t "nginx >= 1.25.1: directiva http2" grep -q '^    http2 on;$' "$tmp/new"
nt "nginx >= 1.25.1: sin http2 en listen" grep -q 'listen.*http2' "$tmp/new"
NGINX_VERSION=1.20.1; render_public_server "$tmp/old" 443 1; unset NGINX_VERSION
nt "nginx antiguo: sin directiva http2" grep -q '^    http2 on;$' "$tmp/old"
# sitio de bienvenida de Debian: solo se desactiva si es el original del paquete
DP_NGINX_ROOT="$tmp/nginx"; mkdir -p "$DP_NGINX_ROOT"/sites-{available,enabled}
echo original >"$DP_NGINX_ROOT/sites-available/default"; ln -s "$DP_NGINX_ROOT/sites-available/default" "$DP_NGINX_ROOT/sites-enabled/default"
STOCK="$(md5sum "$DP_NGINX_ROOT/sites-available/default" | awk '{print $1}')"
dpkg-query() { echo " /etc/nginx/sites-available/default $STOCK"; }
PUBLIC_DEFAULT_DISABLED=0; disable_stock_default_site >/dev/null
nt "sitio original: desactivado" test -e "$DP_NGINX_ROOT/sites-enabled/default"
restore_stock_default_site; t "sitio original: restaurable" test -L "$DP_NGINX_ROOT/sites-enabled/default"
echo "cambios del administrador" >>"$DP_NGINX_ROOT/sites-available/default"
disable_stock_default_site >/dev/null
t "sitio modificado: se respeta" test -L "$DP_NGINX_ROOT/sites-enabled/default"
unset -f dpkg-query; unset DP_NGINX_ROOT

# Reparación de sitios creados por versiones anteriores
DP_SITES="$tmp/sites"; DP_UNIT_DIR="$tmp/units"; mkdir -p "$DP_SITES/mi-app"/{logs,app,tmp} "$DP_UNIT_DIR"
echo secreto >"$tmp/victima"; ln -s "$tmp/victima" "$DP_SITES/mi-app/logs/app.log"
d="$DP_SITES/mi-app"
printf 'Environment=NODE_ENV=production\nReadWritePaths=%s/app/..\nStandardOutput=append:%s/app/../logs/app.log\n' "$d" "$d" >"$DP_UNIT_DIR/dogpanel-app-mi-app.service"
DP_NGINX_SITES_DIR="$tmp/vhosts"; DP_LOG_FILE=/dev/null; mkdir -p "$DP_NGINX_SITES_DIR"
printf 'server {\n    client_max_body_size 64m;\n}\n' >"$DP_NGINX_SITES_DIR/mi-app.conf"
printf 'EnvironmentFile=-%s/app/.env\nExecStart=/usr/bin/env npm start\n' "$d" >>"$DP_UNIT_DIR/dogpanel-app-mi-app.service"
mkdir -p "$tmp/etc-cron/cron"
printf '#!/bin/sh\n# DOGPANEL cron 7 (mi-app)\ntrue\n' >"$tmp/etc-cron/cron/7.sh"; chmod 0755 "$tmp/etc-cron/cron/7.sh"
(
  nginx() { :; }
  getent() { [[ "$2" == dp_mi_app ]]; }
  chown() { :; }; run() { :; }; run_quiet() { :; }; ok() { :; }; is_alma() { false; }
  DP_LIBEXEC="$tmp/libexec"; DP_ETC="$tmp/etc-cron"
  repair_sites
  repair_sites
)
u="$DP_UNIT_DIR/dogpanel-app-mi-app.service"
nt "reparación: sin rutas .." grep -q '/\.\.' "$u"
t "reparación: ReadWritePaths del sitio" grep -qx "ReadWritePaths=$d" "$u"
t "reparación: app.log en logs/" grep -qx "StandardOutput=append:$d/logs/app.log" "$u"
t "reparación: HOME escribible" grep -qx "Environment=HOME=$d/tmp" "$u"
t "reparación: app.log es un archivo" bash -c '[[ -f "$1" && ! -L "$1" ]]' _ "$d/logs/app.log"
t "reparación: el destino del enlace no se toca" eq "$(<"$tmp/victima")" secreto
t "reparación: vhost sin enlaces ajenos" grep -qx "    disable_symlinks if_not_owner from=$d;" "$DP_NGINX_SITES_DIR/mi-app.conf"
t "reparación: logs/ 2750" eq "$(stat -c %a "$d/logs")" 2750
nt "reparación: systemd ya no lee .env" grep -q '^EnvironmentFile=' "$u"
t "reparación: .env lo carga el lanzador (una sola vez)" grep -qx "ExecStart=$tmp/libexec/app-run $d/app/.env /usr/bin/env npm start" "$u"
t "reparación: lanzador instalado" test -x "$tmp/libexec/app-run"
t "reparación: script de cron no legible por otros" eq "$(stat -c %a "$tmp/etc-cron/cron/7.sh")" 750

# Cuentas SFTP antiguas: adoptan el uid de su sitio
calls="$(
  getent() { echo 'dogpanel-sftp:x:990:ana_web,ya_bien,ajeno'; }
  id() { case "$1 $2" in "-gn ajeno") echo ajeno ;; "-gn "*) echo dp_ana ;; "-u dp_ana") echo 1001 ;; "-u ana_web") echo 1002 ;; "-u "*) echo 1001 ;; esac; }
  run() { echo "$*"; }; ok() { :; }
  repair_sftp_accounts
)"
t "SFTP: solo se cambia la cuenta desalineada" eq "$calls" "usermod --non-unique --uid 1001 ana_web"
t "SFTP: sin grupo (ninguna cuenta) no falla ni dispara ERR" bash -c 'set -Eeuo pipefail; . "$1/installer/lib/common.sh"; . "$1/installer/lib/configure.sh"; trap "echo ERR; exit 1" ERR; getent() { return 2; }; [[ -z "$(repair_sftp_accounts)" ]]' _ "$ROOT"
rm -rf "$tmp"

# apt_busy: el vigilante permanente de Ubuntu no cuenta como instalación en curso
pr="$(mktemp -d)"; mkdir -p "$pr/1" "$pr/2"
printf 'python3\0unattended-upgrade-shutdown\0--wait-for-signal\0' >"$pr/1/cmdline"
printf 'apt-get\0install\0' >"$pr/2/cmdline"
nt "apt: solo el vigilante = libre" bash -c '. "$1/installer/lib/common.sh"; . "$1/installer/lib/packages.sh"; pgrep() { echo 1; }; DP_PROC="$2" apt_busy' _ "$ROOT" "$pr"
t "apt: con apt-get en curso = ocupado" bash -c '. "$1/installer/lib/common.sh"; . "$1/installer/lib/packages.sh"; pgrep() { echo 1; echo 2; }; DP_PROC="$2" apt_busy' _ "$ROOT" "$pr"
rm -rf "$pr"

echo "Instalador: ${PASS} pruebas correctas, ${FAIL} fallidas"
(( FAIL == 0 ))
