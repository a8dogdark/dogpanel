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

# Plantillas: ninguna variable sin sustituir y valores aplicados
tmp="$(mktemp -d)"
NODE_BIN=/usr/bin/node; apply_profile STANDARD
render "$TPL_DIR/dogpanel-api.service" "$tmp/api" "ETC=/etc/dogpanel" "PREFIX=/opt/dogpanel" "NODE_BIN=$NODE_BIN" "USER=dogpanel" "STATE=/var/lib/dogpanel" "LOGDIR=/var/log/dogpanel" "API_HEAP_MB=$API_HEAP_MB" "API_MEM_MB=$API_MEM_MB" "AGENT_HEAP_MB=$AGENT_HEAP_MB" "AGENT_MEM_MB=$AGENT_MEM_MB"
t "unidad API: usuario" grep -q '^User=dogpanel$' "$tmp/api"
t "unidad API: ProtectSystem" grep -q '^ProtectSystem=strict$' "$tmp/api"
t "unidad API: sin capacidades" grep -q '^CapabilityBoundingSet=$' "$tmp/api"
ALLOWED_SOURCES="192.168.1.0/24 203.0.113.7"
rules="$(nginx_allow_rules)"
t "allow LAN" grep -q 'allow 192.168.1.0/24;' <<<"$rules"
t "deny all" grep -q 'deny all;' <<<"$rules"
ALLOWED_SOURCES="any"
t "acceso público sin deny" bash -c '! grep -q "deny all" <<<"$1"' _ "$(nginx_allow_rules)"
render "$TPL_DIR/nginx-panel.conf" "$tmp/panel" "PANEL_PORT=8443" "LISTEN_V6=" "ETC=/etc/dogpanel" "ALLOW_RULES=$rules" "PREFIX=/opt/dogpanel" "MAX_UPLOAD_MB=55" "API_PORT=3100"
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

echo "Instalador: ${PASS} pruebas correctas, ${FAIL} fallidas"
(( FAIL == 0 ))
