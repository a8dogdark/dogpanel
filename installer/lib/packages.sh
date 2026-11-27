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
    dnf) rpm -q "$1" >/dev/null 2>&1 ;;
    *) return 1 ;;
  esac
}

APT_UPDATED=0
pkg_install() {
  local missing=() p
  for p in "$@"; do pkg_installed "$p" || missing+=("$p"); done
  (( ${#missing[@]} == 0 )) && return 0
  info "Instalando paquetes: ${missing[*]}"
  case "$PKG_MANAGER" in
    apt)
      if [[ "$APT_UPDATED" == 0 ]]; then
        run env DEBIAN_FRONTEND=noninteractive apt-get update -q || die "apt-get update falló (ver $DP_LOG_FILE)"
        APT_UPDATED=1
      fi
      run env DEBIAN_FRONTEND=noninteractive apt-get install -y -q --no-install-recommends \
        -o Dpkg::Options::=--force-confdef -o Dpkg::Options::=--force-confold "${missing[@]}" \
        || die "No se pudieron instalar: ${missing[*]} (ver $DP_LOG_FILE)"
      ;;
    dnf)
      run dnf install -y -q "${missing[@]}" || die "No se pudieron instalar: ${missing[*]} (ver $DP_LOG_FILE)"
      ;;
    *) die "Gestor de paquetes no soportado" ;;
  esac
  INSTALLED_PACKAGES+=("${missing[@]}")
}

# Nombre de paquetes por familia.
pkgs_base() {
  case "$OS_FAMILY" in
    debian) echo "ca-certificates curl openssl tar xz-utils iproute2 cron logrotate procps" ;;
    rhel) echo "ca-certificates curl openssl tar xz iproute cronie logrotate procps-ng policycoreutils-python-utils" ;;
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
pkgs_fail2ban() { echo "fail2ban"; }

# Lista de dependencias que realmente faltan (para el resumen previo).
plan_packages() {
  PLAN_PACKAGES=()
  local list p
  list="$(pkgs_base) $(pkgs_nginx) $(pkgs_postgres)"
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
