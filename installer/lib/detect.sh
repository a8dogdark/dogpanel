# shellcheck shell=bash
# shellcheck disable=SC2034  # variables usadas por los scripts que cargan esta biblioteca
# =============================================================================
# DOGPANEL — detección de capacidades del sistema
# Todas las funciones son de solo lectura (no modifican el sistema).
# =============================================================================

# Resultado en variables globales OS_*, ARCH_*, HW_*, NET_*, SVC_*.

detect_os() {
  OS_ID="unknown"; OS_LIKE=""; OS_VERSION=""; OS_PRETTY="desconocido"; OS_CODENAME=""
  if [[ -r /etc/os-release ]]; then
    # shellcheck disable=SC1091
    OS_ID="$(. /etc/os-release && printf '%s' "${ID:-unknown}")"
    OS_LIKE="$(. /etc/os-release && printf '%s' "${ID_LIKE:-}")"
    OS_VERSION="$(. /etc/os-release && printf '%s' "${VERSION_ID:-}")"
    OS_PRETTY="$(. /etc/os-release && printf '%s' "${PRETTY_NAME:-$ID}")"
    OS_CODENAME="$(. /etc/os-release && printf '%s' "${VERSION_CODENAME:-}")"
  fi
  OS_IS_RPI=0
  OS_RPI_MODEL="$(tr -d '\0' 2>/dev/null </proc/device-tree/model || true)"
  if [[ "$OS_ID" == "raspbian" ]] || [[ -f /etc/rpi-issue ]] || [[ "$OS_RPI_MODEL" == *[Rr]aspberry\ [Pp]i* ]]; then
    OS_IS_RPI=1
  fi
  if [[ "$OS_ID" =~ ^(debian|ubuntu|raspbian)$ ]] || [[ " $OS_LIKE " == *" debian "* ]]; then
    OS_FAMILY="debian"
  elif [[ "$OS_ID" =~ ^(fedora|almalinux)$ ]] || [[ " $OS_LIKE " == *" fedora "* ]]; then
    OS_FAMILY="rhel"
  else
    OS_FAMILY="unknown"
  fi
  OS_KERNEL="$(uname -r)"
}

# Matriz de compatibilidad. OS_SUPPORT = verified | expected | unsupported
detect_os_support() {
  OS_SUPPORT="unsupported"
  OS_SUPPORT_REASON=""
  local major="${OS_VERSION%%.*}"
  case "$OS_ID" in
    ubuntu)
      # Ubuntu 22.04 o superior: LTS e intermedias (24.04, 24.10, 25.04, 25.10, 26.04…), también en Raspberry Pi.
      if [[ -n "$OS_VERSION" ]] && ver_ge "$OS_VERSION" "22.04"; then
        OS_SUPPORT="expected"
      else
        OS_SUPPORT_REASON="Ubuntu ${OS_VERSION:-?} es demasiado antigua (mínimo 22.04)"
      fi ;;
    debian|raspbian)
      # Debian / Raspberry Pi OS 11 o superior (11, 12, 13…); testing/sid sin VERSION_ID por su nombre en clave.
      if [[ "$major" =~ ^[0-9]+$ ]] && (( major >= 11 )); then
        OS_SUPPORT="expected"
      elif [[ -z "$OS_VERSION" && "$OS_CODENAME" =~ ^(trixie|forky|sid)$ ]]; then
        OS_SUPPORT="expected"
      else
        OS_SUPPORT_REASON="Debian/Raspberry Pi OS ${OS_VERSION:-?} es demasiado antigua (mínimo 11)"
      fi ;;
    fedora)
      if [[ "$major" =~ ^[0-9]+$ ]] && (( major >= 39 )); then OS_SUPPORT="expected"; else OS_SUPPORT_REASON="Fedora ${OS_VERSION} es demasiado antigua (mínimo 39)"; fi ;;
    almalinux)
      if [[ "$major" =~ ^(8|9|10)$ ]]; then OS_SUPPORT="expected"; else OS_SUPPORT_REASON="AlmaLinux ${OS_VERSION:-?} no está soportada (versiones: 8, 9 y 10)"; fi ;;
    *)
      OS_SUPPORT_REASON="Distribución \"${OS_ID}\" no soportada (soportadas: Ubuntu, Debian, Raspberry Pi OS, AlmaLinux, Fedora)" ;;
  esac
  # Ninguna combinación se marca como "verified" hasta probarla en un servidor real (ver docs/COMPATIBILITY.md).
}

detect_arch() {
  ARCH_RAW="$(uname -m)"
  ARCH_SUPPORTED=1
  ARCH_REASON=""
  case "$ARCH_RAW" in
    x86_64|amd64) ARCH="amd64"; NODE_ARCH="x64" ;;
    aarch64|arm64) ARCH="arm64"; NODE_ARCH="arm64" ;;
    armv7l|armv7|armhf) ARCH="armv7"; NODE_ARCH="armv7l" ;;
    armv6l)
      ARCH="armv6"; NODE_ARCH=""; ARCH_SUPPORTED=0
      ARCH_REASON="ARMv6 (Raspberry Pi Zero/1) no tiene binarios oficiales de Node.js ≥20" ;;
    i386|i686)
      ARCH="i386"; NODE_ARCH=""; ARCH_SUPPORTED=0
      ARCH_REASON="Arquitectura de 32 bits x86 no soportada por Node.js ≥20" ;;
    *)
      ARCH="$ARCH_RAW"; NODE_ARCH=""; ARCH_SUPPORTED=0
      ARCH_REASON="Arquitectura ${ARCH_RAW} no soportada" ;;
  esac
  # Raspberry Pi OS de 32 bits sobre CPU de 64 bits: el espacio de usuario manda.
  if [[ "$ARCH" == "arm64" ]] && have dpkg && [[ "$(dpkg --print-architecture 2>/dev/null)" == "armhf" ]]; then
    ARCH="armv7"; NODE_ARCH="armv7l"
  fi
}

detect_hardware() {
  HW_CPU_MODEL="$(awk -F: '/model name|Model|Hardware/ {gsub(/^[ \t]+/, "", $2); print $2; exit}' /proc/cpuinfo 2>/dev/null || true)"
  HW_CPU_MODEL="${HW_CPU_MODEL:-desconocido}"
  HW_CORES="$(nproc 2>/dev/null || echo 1)"
  HW_RAM_MB="$(awk '/MemTotal/ {printf "%d", $2/1024}' /proc/meminfo)"
  HW_SWAP_MB="$(awk '/SwapTotal/ {printf "%d", $2/1024}' /proc/meminfo)"
  # Espacio libre en los puntos donde se instalará (MB).
  HW_DISK_OPT_MB="$(df -Pm /opt 2>/dev/null | awk 'NR==2 {print $4}')"
  HW_DISK_VAR_MB="$(df -Pm /var 2>/dev/null | awk 'NR==2 {print $4}')"
  HW_DISK_ROOT_TOTAL_MB="$(df -Pm / 2>/dev/null | awk 'NR==2 {print $2}')"
  HW_DISK_ROOT_DEV="$(df -P / 2>/dev/null | awk 'NR==2 {print $1}')"
  # ¿Disco rotacional (HDD) o SSD? (informativo)
  HW_DISK_TYPE="desconocido"
  local dev
  dev="$(lsblk -no PKNAME "$HW_DISK_ROOT_DEV" 2>/dev/null | head -n1 || true)"
  [[ -z "$dev" ]] && dev="$(basename "$HW_DISK_ROOT_DEV" 2>/dev/null)"
  if [[ -r "/sys/block/${dev}/queue/rotational" ]]; then
    [[ "$(cat "/sys/block/${dev}/queue/rotational")" == "1" ]] && HW_DISK_TYPE="HDD (rotacional)" || HW_DISK_TYPE="SSD / NVMe"
  fi
  HW_VIRT="$(systemd-detect-virt 2>/dev/null || true)"
  HW_VIRT="${HW_VIRT:-desconocido}"
}

recommend_profile() {
  if (( HW_RAM_MB < 3000 )); then PROFILE_RECOMMENDED="LITE"
  elif (( HW_RAM_MB < 7000 )); then PROFILE_RECOMMENDED="STANDARD"
  else PROFILE_RECOMMENDED="PERFORMANCE"; fi
}

# Parámetros derivados del perfil.
apply_profile() {
  case "$1" in
    # El límite de memoria del agente incluye los procesos que lanza (apt/dnf, tar, volcados).
    LITE) API_HEAP_MB=160; API_MEM_MB=320; AGENT_HEAP_MB=128; AGENT_MEM_MB=768; PHP_MAX_CHILDREN=3; APP_MEMORY_MB=256 ;;
    STANDARD) API_HEAP_MB=320; API_MEM_MB=640; AGENT_HEAP_MB=192; AGENT_MEM_MB=1024; PHP_MAX_CHILDREN=5; APP_MEMORY_MB=512 ;;
    PERFORMANCE) API_HEAP_MB=640; API_MEM_MB=1280; AGENT_HEAP_MB=256; AGENT_MEM_MB=2048; PHP_MAX_CHILDREN=10; APP_MEMORY_MB=1024 ;;
    *) die "Perfil desconocido: $1" ;;
  esac
  PROFILE="$1"
}

# El reloj puede estar mal en equipos sin batería (Raspberry Pi sin red al arrancar): rompe HTTPS y apt.
clock_is_sane() { (( $(date +%Y) >= 2024 )); }

detect_systemd() {
  [[ -d /run/systemd/system ]] && have systemctl
}

detect_pkg_manager() {
  if [[ "${OS_FAMILY:-}" == rhel ]] && have dnf; then PKG_MANAGER="dnf"
  elif have apt-get; then PKG_MANAGER="apt"
  elif have dnf; then PKG_MANAGER="dnf"
  else PKG_MANAGER="unknown"; fi
}

port_in_use() {
  local p="$1"
  if have ss; then
    ss -Hltn "sport = :${p}" 2>/dev/null | grep -q .
  else
    (exec 3<>"/dev/tcp/127.0.0.1/${p}") 2>/dev/null
  fi
}

port_owner() {
  ss -Hltnp "sport = :$1" 2>/dev/null | sed -n 's/.*users:(("\([^"]*\)".*/\1/p' | head -n1
}

# Servicios relevantes: instalado / activo
svc_state() {
  local u="$1"
  if systemctl list-unit-files "${u}.service" --no-legend 2>/dev/null | grep -q "^${u}.service"; then
    systemctl is-active --quiet "${u}.service" && echo "activo" || echo "inactivo"
  else
    echo "no"
  fi
}

detect_services() {
  SVC_NGINX="$(svc_state nginx)"
  SVC_APACHE="$(svc_state apache2)"; [[ "$SVC_APACHE" == "no" ]] && SVC_APACHE="$(svc_state httpd)"
  SVC_POSTGRES="$(svc_state postgresql)"
  SVC_MARIADB="$(svc_state mariadb)"; [[ "$SVC_MARIADB" == "no" ]] && SVC_MARIADB="$(svc_state mysql)"
  SVC_DOCKER="$(svc_state docker)"
  SVC_FAIL2BAN="$(svc_state fail2ban)"
  SVC_SSH="$(svc_state ssh)"; [[ "$SVC_SSH" == "no" ]] && SVC_SSH="$(svc_state sshd)"

  VER_NODE="$(have node && node -v 2>/dev/null | sed 's/^v//' || true)"
  VER_NGINX="$(have nginx && nginx -v 2>&1 | sed -n 's#.*nginx/\([0-9.]*\).*#\1#p' || true)"
  VER_PSQL="$(have psql && psql -V 2>/dev/null | awk '{print $3}' || true)"
  VER_PHP="$(have php && php -r 'echo PHP_VERSION;' 2>/dev/null || true)"
  VER_PYTHON="$(have python3 && python3 -V 2>&1 | awk '{print $2}' || true)"
  VER_MARIADB="$( { mariadb --version || mysql --version; } 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -n1 || true)"
  VER_OPENSSL="$(have openssl && openssl version 2>/dev/null | awk '{print $2}' || true)"
}

detect_firewall() {
  FW_BACKEND="none"; FW_ACTIVE=0
  if have ufw; then
    FW_BACKEND="ufw"
    ufw status 2>/dev/null | grep -qi '^Status: active' && FW_ACTIVE=1
  elif have firewall-cmd; then
    FW_BACKEND="firewalld"
    [[ "$(firewall-cmd --state 2>/dev/null)" == "running" ]] && FW_ACTIVE=1
  elif have nft && nft list ruleset 2>/dev/null | grep -q 'hook input'; then
    FW_BACKEND="nftables"; FW_ACTIVE=1
  elif have iptables && iptables -S INPUT 2>/dev/null | grep -qv -- '-P INPUT ACCEPT'; then
    FW_BACKEND="iptables"; FW_ACTIVE=1
  fi
  return 0
}

is_private_ipv4() {
  [[ "$1" =~ ^10\. ]] || [[ "$1" =~ ^192\.168\. ]] || [[ "$1" =~ ^172\.(1[6-9]|2[0-9]|3[01])\. ]] || [[ "$1" =~ ^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\. ]]
}

# Convierte IP/prefijo a la red CIDR (IPv4).
ipv4_network() {
  local ip="${1%/*}" prefix="${1#*/}" a b c d mask n
  IFS=. read -r a b c d <<<"$ip"
  n=$(( (a << 24) | (b << 16) | (c << 8) | d ))
  mask=$(( prefix == 0 ? 0 : (0xFFFFFFFF << (32 - prefix)) & 0xFFFFFFFF ))
  n=$(( n & mask ))
  printf '%d.%d.%d.%d/%d' $(( (n >> 24) & 255 )) $(( (n >> 16) & 255 )) $(( (n >> 8) & 255 )) $(( n & 255 )) "$prefix"
}

detect_network() {
  NET_PRIVATE_IPS=(); NET_PUBLIC_IPS=(); NET_LAN_CIDRS=(); NET_IPV6=0
  local line ip
  while read -r line; do
    ip="${line%/*}"
    if is_private_ipv4 "$ip"; then
      NET_PRIVATE_IPS+=("$ip")
      NET_LAN_CIDRS+=("$(ipv4_network "$line")")
    else
      NET_PUBLIC_IPS+=("$ip")
    fi
  done < <(ip -o -4 addr show scope global 2>/dev/null | awk '{print $4}')
  if ip -o -6 addr show scope global 2>/dev/null | grep -q inet6; then NET_IPV6=1; fi
  [[ -f /proc/net/if_inet6 ]] && NET_IPV6_STACK=1 || NET_IPV6_STACK=0
  NET_SSH_CLIENT_IP="$(awk '{print $1}' <<<"${SSH_CLIENT:-}")"
  NET_HOSTNAME="$(hostname -f 2>/dev/null || hostname 2>/dev/null || uname -n)"
}

detect_selinux() {
  SELINUX_ENFORCING=0
  SELINUX_ENABLED=0
  if have getenforce && [[ "$(getenforce 2>/dev/null)" =~ ^(Enforcing|Permissive)$ ]]; then SELINUX_ENABLED=1; fi
  if have getenforce && [[ "$(getenforce 2>/dev/null)" == "Enforcing" ]]; then SELINUX_ENFORCING=1; fi
}

detect_previous_install() {
  PREV_INSTALL=0; PREV_VERSION=""
  if [[ -f "$DP_CONF" ]]; then
    PREV_INSTALL=1
    PREV_VERSION="$(conf_get DP_VERSION || true)"
  elif [[ -d "$DP_PREFIX" ]] || [[ -f "${DP_UNIT_DIR}/dogpanel-api.service" ]]; then
    PREV_INSTALL=2   # restos de una instalación incompleta
  fi
}

detect_all() {
  detect_os
  detect_os_support
  detect_arch
  detect_hardware
  recommend_profile
  detect_pkg_manager
  detect_services
  detect_firewall
  detect_network
  detect_selinux
  detect_previous_install
}

print_detection() {
  title "Sistema detectado"
  printf '  %-22s %s\n' "Distribución:" "$OS_PRETTY (${OS_ID} ${OS_VERSION}, familia ${OS_FAMILY})"
  [[ "$OS_IS_RPI" == 1 ]] && printf '  %-22s %s\n' "Hardware:" "${OS_RPI_MODEL:-Raspberry Pi}"
  printf '  %-22s %s\n' "Compatibilidad:" "$( [[ "$OS_SUPPORT" == unsupported ]] && echo "${C_RED}no soportada${C_RESET} — ${OS_SUPPORT_REASON}" || echo "${C_GREEN}prevista${C_RESET} (pendiente de verificación en servidor real)")"
  printf '  %-22s %s\n' "Kernel:" "$OS_KERNEL"
  printf '  %-22s %s\n' "Arquitectura:" "$ARCH_RAW → ${ARCH}$( [[ "$ARCH_SUPPORTED" == 0 ]] && echo " ${C_RED}(no soportada: ${ARCH_REASON})${C_RESET}")"
  printf '  %-22s %s\n' "Virtualización:" "$HW_VIRT"
  printf '  %-22s %s\n' "CPU:" "$HW_CPU_MODEL (${HW_CORES} núcleos)"
  printf '  %-22s %s\n' "Memoria RAM:" "${HW_RAM_MB} MB (swap ${HW_SWAP_MB} MB)"
  printf '  %-22s %s\n' "Disco raíz:" "${HW_DISK_ROOT_TOTAL_MB} MB total · ${HW_DISK_TYPE} · ${HW_DISK_ROOT_DEV}"
  printf '  %-22s %s\n' "Libre en /opt, /var:" "${HW_DISK_OPT_MB} MB, ${HW_DISK_VAR_MB} MB"
  printf '  %-22s %s\n' "Usuario:" "$(id -un) (uid ${EUID})${SUDO_USER:+ vía sudo desde ${SUDO_USER}}"
  printf '  %-22s %s\n' "Gestor de paquetes:" "$PKG_MANAGER"
  printf '  %-22s %s\n' "Init:" "$(detect_systemd && echo systemd || echo "${C_RED}sin systemd${C_RESET}")"
  printf '  %-22s %s\n' "Firewall:" "$FW_BACKEND $( [[ "$FW_ACTIVE" == 1 ]] && echo "(activo)" || echo "(inactivo)")"
  printf '  %-22s %s\n' "SELinux:" "$( [[ "$SELINUX_ENFORCING" == 1 ]] && echo enforcing || echo "no / permisivo")"
  printf '  %-22s %s\n' "IP privadas:" "${NET_PRIVATE_IPS[*]:-ninguna}"
  printf '  %-22s %s\n' "IP públicas:" "${NET_PUBLIC_IPS[*]:-ninguna en las interfaces}"
  title "Software y servicios existentes"
  printf '  %-22s %s\n' "Node.js:" "${VER_NODE:-no instalado}"
  printf '  %-22s %s\n' "Nginx:" "${VER_NGINX:-no instalado} (servicio: $SVC_NGINX)"
  printf '  %-22s %s\n' "Apache:" "$SVC_APACHE"
  printf '  %-22s %s\n' "PostgreSQL:" "${VER_PSQL:-no instalado} (servicio: $SVC_POSTGRES)"
  printf '  %-22s %s\n' "MariaDB/MySQL:" "${VER_MARIADB:-—} (servicio: $SVC_MARIADB)"
  printf '  %-22s %s\n' "PHP:" "${VER_PHP:-no instalado}"
  printf '  %-22s %s\n' "Python:" "${VER_PYTHON:-no instalado}"
  printf '  %-22s %s\n' "Docker:" "$SVC_DOCKER"
  printf '  %-22s %s\n' "Fail2ban:" "$SVC_FAIL2BAN"
  printf '  %-22s %s\n' "OpenSSH:" "$SVC_SSH"
  printf '  %-22s %s\n' "DOGPANEL previo:" "$( case "$PREV_INSTALL" in 1) echo "sí (versión ${PREV_VERSION:-?})";; 2) echo "restos de una instalación incompleta";; *) echo no;; esac)"
}
