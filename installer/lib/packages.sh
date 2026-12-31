# shellcheck shell=bash
# shellcheck disable=SC2034  # variables usadas por los scripts que cargan esta biblioteca
# =============================================================================
# DOGPANEL — gestión de paquetes (APT / DNF) y Node.js
# =============================================================================

NODE_MIN="20.11.0"
NODE_LTS_LINE="22"

pkg_installed() {
  case "$PKG_MANAGER" in
    apt) dpkg-query -W -f='${Status}' "$1" 2>/dev/null | grep -q 'install ok installed' ;;
    # --whatprovides: en AlmaLinux 9 "curl" lo aporta curl-minimal y pedir "curl" provoca un conflicto.
    dnf) rpm -q "$1" >/dev/null 2>&1 || rpm -q --whatprovides "$1" >/dev/null 2>&1 ;;
    *) return 1 ;;
  esac
}

# En un sistema recién instalado (Ubuntu Server, Raspberry Pi OS) unattended-upgrades o apt-daily mantienen
# bloqueado apt durante los primeros minutos: se espera a que terminen en lugar de fallar.
apt_busy() {
  local pid
  # packagekitd no cuenta: queda en espera varios minutos tras cada instalación sin retener nada
  # (y apt-get ya espera el candado con DPkg::Lock::Timeout).
  for pid in $(pgrep -x 'apt|apt-get|dpkg|unattended-upgr|apt.systemd.dai' 2>/dev/null); do
    # Ubuntu deja siempre en marcha "unattended-upgrade-shutdown --wait-for-signal": no es una instalación.
    grep -qa -- '--wait-for-signal' "${DP_PROC:-/proc}/${pid}/cmdline" 2>/dev/null || return 0
  done
  return 1
}

wait_apt_idle() {
  local i
  [[ "$PKG_MANAGER" == apt ]] || return 0
  for i in $(seq 1 90); do
    apt_busy || return 0
    (( i != 1 )) || info "Esperando a que termine otra instalación de paquetes del sistema (apt/dpkg)…"
    sleep 5
  done
  warn "apt sigue ocupado tras 7 minutos; se intentará de todos modos."
}

APT_UPDATED=0
# Seguimiento desde el panel: porcentajes reales de APT y salida completa de DNF.
APT_PROGRESS=()
DNF_QUIET=(-q)
if [[ "${DP_PROGRESS:-0}" == 1 ]]; then
  APT_PROGRESS=(-o APT::Status-Fd=1)
  DNF_QUIET=()
fi
pkg_install() {
  local missing=() p
  for p in "$@"; do pkg_installed "$p" || missing+=("$p"); done
  (( ${#missing[@]} == 0 )) && return 0
  info "Instalando paquetes: ${missing[*]}"
  case "$PKG_MANAGER" in
    apt)
      wait_apt_idle
      if [[ "$APT_UPDATED" == 0 ]]; then
        run env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a NEEDRESTART_SUSPEND=1 apt-get update -q -o DPkg::Lock::Timeout=300 \
          || die "apt-get update falló (ver $DP_LOG_FILE)"
        APT_UPDATED=1
      fi
      run env DEBIAN_FRONTEND=noninteractive NEEDRESTART_MODE=a NEEDRESTART_SUSPEND=1 apt-get install -y -q --no-install-recommends \
        "${APT_PROGRESS[@]}" \
        -o APT::Keep-Downloaded-Packages=false -o DPkg::Lock::Timeout=300 -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "${missing[@]}" \
        || die "No se pudieron instalar: ${missing[*]} (ver $DP_LOG_FILE)"
      ;;
    dnf)
      run dnf install -y "${DNF_QUIET[@]}" "${missing[@]}" || die "No se pudieron instalar: ${missing[*]} (ver $DP_LOG_FILE)"
      ;;
    *) die "Gestor de paquetes no soportado" ;;
  esac
  INSTALLED_PACKAGES+=("${missing[@]}")
}

# Nombre de paquetes por familia.
pkgs_base() {
  case "$OS_FAMILY" in
    debian) echo "ca-certificates curl openssl tar xz-utils iproute2 cron logrotate procps nftables" ;;
    rhel) echo "ca-certificates curl openssl tar xz iproute cronie logrotate procps-ng policycoreutils-python-utils nftables" ;;
  esac
  # Herramientas que una instalación mínima de AlmaLinux puede no traer.
  if is_alma; then echo "hostname diffutils findutils util-linux"; fi
}
# Lo que necesitan los clientes: extraer archivos y crear entornos virtuales de Python.
pkgs_hosting() {
  case "$OS_FAMILY" in
    debian) echo "unzip bzip2 python3 python3-venv" ;;
    rhel) echo "unzip bzip2 python3" ;;
  esac
}
pkgs_nginx() { echo "nginx"; }
pkgs_postgres() {
  case "$OS_FAMILY" in
    debian) echo "postgresql postgresql-client" ;;
    rhel) echo "postgresql-server postgresql" ;;
  esac
}
pkgs_certbot() { echo "certbot"; }
pkgs_fail2ban() { if is_alma; then alma_pkgs_fail2ban; else echo "fail2ban"; fi; }

# Lista de dependencias que realmente faltan (para el resumen previo).
plan_packages() {
  PLAN_PACKAGES=()
  local list p
  list="$(pkgs_base) $(pkgs_hosting) $(pkgs_nginx) $(pkgs_postgres)"
  if is_alma && [[ "${OPT_CERTBOT:-0}" == 1 || "${OPT_FAIL2BAN:-0}" == 1 ]]; then list+=" epel-release"; fi
  [[ "${OPT_CERTBOT:-0}" == 1 ]] && list+=" $(pkgs_certbot)"
  [[ "${OPT_FAIL2BAN:-0}" == 1 ]] && list+=" $(pkgs_fail2ban)"
  for p in $list; do pkg_installed "$p" || PLAN_PACKAGES+=("$p"); done
}

# ---------- Node.js ----------

node_version_of() { "$1" -v 2>/dev/null | sed 's/^v//'; }

# Decide qué Node usar: el del sistema si cumple, o uno privado en /opt/dogpanel/node.
plan_node() {
  NODE_SOURCE=""
  NODE_BIN=""
  local v
  if [[ -x "${DP_PREFIX}/node/bin/node" ]]; then
    v="$(node_version_of "${DP_PREFIX}/node/bin/node")"
    if [[ -n "$v" ]] && ver_ge "$v" "$NODE_MIN"; then NODE_SOURCE="private-existing"; NODE_BIN="${DP_PREFIX}/node/bin/node"; return; fi
  fi
  if have node; then
    v="$(node_version_of "$(command -v node)")"
    if [[ -n "$v" ]] && ver_ge "$v" "$NODE_MIN"; then
      NODE_SOURCE="system"; NODE_BIN="$(readlink -f "$(command -v node)")"; return
    fi
  fi
  NODE_SOURCE="private-download"
  NODE_BIN="${DP_PREFIX}/node/bin/node"
}

# Descarga el binario oficial de Node.js LTS desde nodejs.org y verifica su SHA-256.
install_private_node() {
  [[ -n "$NODE_ARCH" ]] || die "No hay binarios de Node.js para esta arquitectura"
  local base="https://nodejs.org/dist/latest-v${NODE_LTS_LINE}.x" tmp file sum
  tmp="$(mktemp -d)"
  info "Descargando Node.js ${NODE_LTS_LINE}.x LTS (${NODE_ARCH}) desde nodejs.org"
  run curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "${tmp}/SHASUMS256.txt" "${base}/SHASUMS256.txt" \
    || die "No se pudo descargar SHASUMS256.txt de nodejs.org"
  file="$(awk -v a="linux-${NODE_ARCH}.tar.xz" '$2 ~ a"$" {print $2; exit}' "${tmp}/SHASUMS256.txt")"
  [[ "$file" =~ ^node-v[0-9.]+-linux-[a-z0-9]+\.tar\.xz$ ]] || die "No se encontró el paquete de Node.js para ${NODE_ARCH}"
  run curl -fsSL --proto '=https' --tlsv1.2 --retry 3 -o "${tmp}/${file}" "${base}/${file}" || die "Descarga de ${file} fallida"
  sum="$(awk -v f="$file" '$2 == f {print $1}' "${tmp}/SHASUMS256.txt")"
  if [[ "$(sha256sum "${tmp}/${file}" | awk '{print $1}')" != "$sum" ]]; then
    rm -rf "$tmp"
    die "La suma SHA-256 de ${file} NO coincide; instalación abortada"
  fi
  ok "Suma SHA-256 de ${file} verificada"
  rm -rf "${DP_PREFIX}/node.new"
  mkdir -p "${DP_PREFIX}/node.new"
  run tar -xJf "${tmp}/${file}" -C "${DP_PREFIX}/node.new" --strip-components=1 --no-same-owner
  rm -rf "${DP_PREFIX}/node.old"
  [[ -d "${DP_PREFIX}/node" ]] && mv "${DP_PREFIX}/node" "${DP_PREFIX}/node.old"
  mv "${DP_PREFIX}/node.new" "${DP_PREFIX}/node"
  rm -rf "${DP_PREFIX}/node.old" "$tmp"
  chown -R root:root "${DP_PREFIX}/node"
  chmod -R go-w "${DP_PREFIX}/node"
  NODE_BIN="${DP_PREFIX}/node/bin/node"
  ok "Node.js $(node_version_of "$NODE_BIN") instalado en ${DP_PREFIX}/node (privado; no modifica el Node del sistema)"
}
