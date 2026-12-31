#!/usr/bin/env bash
# shellcheck disable=SC2034  # variables de opciones usadas según el modo de ejecución
# =============================================================================
# DOGPANEL — instalador universal
#
# Instalación remota (descarga, compila e instala todo; solo pide usuario y contraseña):
#   curl -fsSL https://raw.githubusercontent.com/a8dogdark/dogpanel/main/installer/install.sh | sudo bash
#
# Instalación local:
#   sudo ./installer/install.sh
#
# Comprobación:
#   ./installer/install.sh --check
#
# Ayuda:
#   ./installer/install.sh --help
#
# Para descarga automática:
#   DOGPANEL_RELEASE_URL=https://dominio/paquete.tar.gz
# =============================================================================

set -Eeuo pipefail
umask 022

# =============================================================================
# DESCARGA Y PREPARACIÓN DEL PAQUETE
# =============================================================================

DP_INSTALLER_VERSION="1.0.0"

DP_DOWNLOAD_DIR=""
DP_REMOTE_INSTALL=0
DP_ORIGINAL_ARGS=("$@")
# install.sh descargado suelto: se borra al terminar (también si falla).
DP_SELF=""
DP_TMP=""
DP_LOG_FILE="${DP_LOG_FILE:-/dev/null}"

SCRIPT_SOURCE="${BASH_SOURCE[0]:-}"
SCRIPT_DIR=""
BUNDLE_DIR=""
TPL_DIR=""

DP_BUILD_SWAP=""
# Carpeta de trabajo de la compilación y carpetas que la compilación creará dentro del paquete.
DP_BUILD_WORK=""
DP_BUILD_OUTPUTS=()

# Desactiva y borra el swap temporal creado para compilar (equipos de poca RAM).
release_build_swap() {
  [[ -n "${DP_BUILD_SWAP:-}" ]] || return 0
  swapoff "$DP_BUILD_SWAP" >/dev/null 2>&1 || true
  rm -f -- "$DP_BUILD_SWAP"
  DP_BUILD_SWAP=""
}

# Borra solo lo que creó la compilación: herramientas, cachés, node_modules y dist.
cleanup_build() {
  local path
  for path in "${DP_BUILD_OUTPUTS[@]+"${DP_BUILD_OUTPUTS[@]}"}"; do
    rm -rf -- "$path"
  done
  DP_BUILD_OUTPUTS=()
  [[ -z "${DP_BUILD_WORK:-}" ]] || rm -rf -- "$DP_BUILD_WORK"
  DP_BUILD_WORK=""
}

# Borra lo creado por este proceso y nada más.
cleanup_download() {
  release_build_swap
  cleanup_build
  if [[ -n "${DP_DOWNLOAD_DIR:-}" &&
        -d "$DP_DOWNLOAD_DIR" &&
        "$DP_REMOTE_INSTALL" == 1 ]]; then
    rm -rf -- "$DP_DOWNLOAD_DIR"
  fi
  [[ -z "${DP_TMP:-}" ]] || rm -rf -- "$DP_TMP"
  if [[ -n "${DP_NEW_RELEASE:-}" ]]; then rm -rf -- "${DP_NEW_RELEASE}.tmp"; fi
  if [[ -n "${DP_PREFIX:-}" && "${DP_LOCK_HELD:-0}" == 1 ]]; then
    rm -rf -- "${DP_PREFIX}/node.new" "${DP_PREFIX}/node.old"
  fi
  if [[ -n "$DP_SELF" && -f "$DP_SELF" && ! -L "$DP_SELF" ]]; then
    rm -f -- "$DP_SELF"
  fi
}

on_exit() {
  local code=$?
  # Primero se recupera la versión anterior; después se limpian los temporales.
  if declare -F rollback_on_exit >/dev/null; then rollback_on_exit "$code"; fi
  cleanup_download
}

trap on_exit EXIT
# Al interrumpir (Ctrl+C, cierre de la sesión) también se limpia.
trap 'exit 130' INT
trap 'exit 143' TERM HUP

installer_die() {
  printf '\nERROR: %s\n' "$*" >&2
  # Antes de tener el proyecto no hay registro de instalación: el fallo se conserva aquí.
  if [[ "$EUID" -eq 0 ]] && mkdir -p /var/log/dogpanel 2>/dev/null; then
    printf '%s ERROR %s\n' "$(date '+%F %T')" "$*" >>/var/log/dogpanel/install.log 2>/dev/null &&
      printf 'Registrado en /var/log/dogpanel/install.log\n' >&2
  fi
  exit 1
}

installer_info() {
  printf '[DOGPANEL] %s\n' "$*"
}

# Privilegios y herramientas mínimas (curl y unzip). El usuario no instala nada a mano.
installer_bootstrap() {
  local arg
  for arg in "${DP_ORIGINAL_ARGS[@]+"${DP_ORIGINAL_ARGS[@]}"}"; do
    case "$arg" in -h|--help|--check) return 0 ;; esac
  done

  if [[ "${EUID}" -ne 0 ]]; then
    command -v sudo >/dev/null 2>&1 && [[ -f "$SCRIPT_SOURCE" ]] ||
      installer_die "Se necesitan privilegios de administrador: entre como root y vuelva a ejecutar: bash installer/install.sh"
    installer_info "Se necesitan privilegios de administrador; se usará sudo."
    exec sudo bash "$SCRIPT_SOURCE" "${DP_ORIGINAL_ARGS[@]+"${DP_ORIGINAL_ARGS[@]}"}"
  fi

  if command -v curl >/dev/null 2>&1 && command -v unzip >/dev/null 2>&1; then
    return 0
  fi

  local id=""
  [[ ! -r /etc/os-release ]] || id="$(. /etc/os-release && printf '%s' "${ID:-}")"

  installer_info "Instalando las herramientas necesarias (curl, unzip)..."

  case "$id" in
    ubuntu|debian|raspbian)
      DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=600 update ||
        installer_die "apt-get update falló. Revise la conexión a Internet y los repositorios."
      DEBIAN_FRONTEND=noninteractive apt-get -o DPkg::Lock::Timeout=600 -o APT::Keep-Downloaded-Packages=false install -y curl unzip ||
        installer_die "No se pudieron instalar curl y unzip."
      ;;
    almalinux|fedora)
      command -v curl >/dev/null 2>&1 || dnf install -y curl ||
        installer_die "No se pudo instalar curl. Revise la conexión a Internet y los repositorios."
      command -v unzip >/dev/null 2>&1 || dnf install -y unzip ||
        installer_die "No se pudo instalar unzip."
      ;;
    *)
      installer_die "Distribución no compatible (${id:-desconocida}). DOGPANEL se instala en Ubuntu, Debian y AlmaLinux."
      ;;
  esac
}

installer_download() {
  # Código oficial del proyecto. DOGPANEL_RELEASE_URL permite usar otro paquete (.zip o .tar.gz) propio.
  local url="${DOGPANEL_RELEASE_URL:-https://github.com/a8dogdark/dogpanel/archive/refs/heads/main.zip}"

  [[ "$url" == https://* ]] ||
    installer_die "La URL del paquete debe utilizar HTTPS."

  # En /var/tmp: /tmp puede estar en memoria y ser demasiado pequeña para compilar.
  DP_DOWNLOAD_DIR="$(mktemp -d /var/tmp/dogpanel-install.XXXXXX)"
  chmod 0700 "$DP_DOWNLOAD_DIR"

  local archive="${DP_DOWNLOAD_DIR}/dogpanel.pkg"

  installer_info "Descargando DOGPANEL desde ${url}"

  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --retry 3 --connect-timeout 15 --max-time 900 "$url" -o "$archive" ||
    installer_die "No se pudo descargar DOGPANEL (vea el mensaje de curl). Revise la conexión a Internet y la hora del sistema."

  [[ -s "$archive" ]] ||
    installer_die "El paquete descargado está vacío."

  # Integridad: suma SHA-256 indicada o publicada junto al paquete; siempre, la comprobación del archivo.
  local want="${DOGPANEL_SHA256:-}"
  [[ -n "$want" ]] ||
    want="$(curl -fsSL --proto '=https' --max-time 20 "${url}.sha256" 2>/dev/null | awk '{print $1; exit}' || true)"

  if [[ "$want" =~ ^[a-f0-9]{64}$ ]]; then
    [[ "$(sha256sum "$archive" | awk '{print $1}')" == "$want" ]] ||
      installer_die "La suma SHA-256 del paquete NO coincide; instalación abortada."
    installer_info "Suma SHA-256 del paquete verificada."
  elif [[ -n "${DOGPANEL_SHA256:-}" ]]; then
    installer_die "DOGPANEL_SHA256 no es una suma SHA-256 válida."
  fi

  mkdir -p "${DP_DOWNLOAD_DIR}/extract"

  if unzip -tqq "$archive" >/dev/null 2>&1; then
    unzip -q "$archive" -d "${DP_DOWNLOAD_DIR}/extract" ||
      installer_die "No se pudo descomprimir el paquete."
  elif tar -tzf "$archive" >/dev/null 2>&1; then
    tar -xzf "$archive" -C "${DP_DOWNLOAD_DIR}/extract" --no-same-owner ||
      installer_die "No se pudo extraer el paquete."
  else
    installer_die "La descarga está dañada o no es un paquete ZIP o TAR.GZ."
  fi

  rm -f -- "$archive"

  local found=""

  if [[ -d "${DP_DOWNLOAD_DIR}/extract/installer/lib" ]]; then
    found="${DP_DOWNLOAD_DIR}/extract"
  else
    local candidate

    while IFS= read -r -d '' candidate; do
      if [[ -d "${candidate}/installer/lib" ]]; then
        found="$candidate"
        break
      fi
    done < <(
      find "${DP_DOWNLOAD_DIR}/extract" \
        -mindepth 1 \
        -maxdepth 3 \
        -type d \
        -print0
    )
  fi

  [[ -n "$found" ]] ||
    installer_die "El paquete no contiene installer/lib."

  [[ -f "${found}/installer/lib/common.sh" ]] ||
    installer_die "Falta installer/lib/common.sh."

  [[ -f "${found}/installer/lib/detect.sh" ]] ||
    installer_die "Falta installer/lib/detect.sh."

  [[ -f "${found}/installer/lib/packages.sh" ]] ||
    installer_die "Falta installer/lib/packages.sh."

  [[ -f "${found}/installer/lib/configure.sh" ]] ||
    installer_die "Falta installer/lib/configure.sh."

  BUNDLE_DIR="$found"
  SCRIPT_DIR="${BUNDLE_DIR}/installer"
  TPL_DIR="${SCRIPT_DIR}/templates"

  installer_info "Paquete descargado y validado."
}

installer_prepare() {

  # Detectar ejecución desde paquete local.
  if [[ -f "$SCRIPT_SOURCE" ]]; then

    local source_dir

    source_dir="$(cd "$(dirname "$SCRIPT_SOURCE")" && pwd)"

    if [[ -d "${source_dir}/lib" &&
          -f "${source_dir}/lib/common.sh" ]]; then

      SCRIPT_DIR="$source_dir"
      BUNDLE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
      TPL_DIR="${SCRIPT_DIR}/templates"

    elif [[ -d "${source_dir}/installer/lib" &&
            -f "${source_dir}/installer/lib/common.sh" ]]; then

      BUNDLE_DIR="$source_dir"
      SCRIPT_DIR="${BUNDLE_DIR}/installer"
      TPL_DIR="${SCRIPT_DIR}/templates"

    fi
  fi

  # Detectar instalación remota o incompleta.
  if [[ ! -f "${SCRIPT_DIR}/lib/common.sh" ]]; then
    DP_REMOTE_INSTALL=1

    installer_info "No se encontró el paquete completo."
    installer_download
  fi

  [[ -f "${SCRIPT_DIR}/lib/common.sh" ]] ||
    installer_die "No se encuentra installer/lib/common.sh."

  [[ -f "${SCRIPT_DIR}/lib/detect.sh" ]] ||
    installer_die "No se encuentra installer/lib/detect.sh."

  [[ -f "${SCRIPT_DIR}/lib/packages.sh" ]] ||
    installer_die "No se encuentra installer/lib/packages.sh."

  [[ -f "${SCRIPT_DIR}/lib/configure.sh" ]] ||
    installer_die "No se encuentra installer/lib/configure.sh."

  export DOGPANEL_BUNDLE_DIR="$BUNDLE_DIR"
}

# =============================================================================
# PREPARAR ENTORNO
# =============================================================================

# Un instalador suelto (no el de una carpeta del proyecto) es un temporal más.
installer_mark_self() {
  local arg dir
  [[ "$EUID" -eq 0 && -f "$SCRIPT_SOURCE" && "$(basename "$SCRIPT_SOURCE")" == install.sh ]] || return 0
  for arg in "${DP_ORIGINAL_ARGS[@]+"${DP_ORIGINAL_ARGS[@]}"}"; do
    case "$arg" in -h|--help|--check) return 0 ;; esac
  done
  dir="$(cd "$(dirname "$SCRIPT_SOURCE")" && pwd)"
  [[ -f "${dir}/lib/common.sh" || -f "${dir}/installer/lib/common.sh" ]] || DP_SELF="${dir}/install.sh"
}

installer_mark_self
installer_bootstrap
installer_prepare

# Bibliotecas del instalador.
. "${SCRIPT_DIR}/lib/common.sh"
. "${SCRIPT_DIR}/lib/detect.sh"
. "${SCRIPT_DIR}/lib/packages.sh"
. "${SCRIPT_DIR}/lib/configure.sh"
# Particularidades de AlmaLinux. Condicional: un paquete de versión anterior descargado no lo incluye.
declare -F is_alma >/dev/null || is_alma() { return 1; }
if [[ -f "${SCRIPT_DIR}/lib/almalinux.sh" ]]; then . "${SCRIPT_DIR}/lib/almalinux.sh"; fi
. "${SCRIPT_DIR}/lib/recovery.sh"

# =============================================================================
# OPCIONES
# =============================================================================

OPT_CHECK=0
OPT_PROFILE=""
OPT_PORT=""
OPT_API_PORT=""
OPT_ACCESS_IP=""
OPT_ALLOW=""
OPT_ADMIN_USER=""
OPT_ADMIN_EMAIL=""
OPT_ADMIN_PW_FILE=""
OPT_CERTBOT=""
OPT_COMPONENTS=""
OPT_FAIL2BAN=""
OPT_ALLOW_UNSUPPORTED=0
OPT_BUILD=0
OPT_INTERACTIVE=0
DP_AUTO=0
NEED_BUILD=0
OPT_NO_FIREWALL=0
OPT_PUBLIC_SITE=""
PUBLIC_ACTIVE=0
OPT_PUBLIC_IP_LOOKUP=""
REGEN_CERT=0
MAX_UPLOAD_MB=50

INSTALLED_PACKAGES=()
EXTRA_SAN_IPS=()
PG_CREATED=0

usage() {
  cat <<EOF
DOGPANEL — instalador universal

Uso: sudo $0 [opciones]

  --check                      Solo detección y compatibilidad.
  -y, --yes                    Instalación desatendida.
  --profile LITE|STANDARD|PERFORMANCE
  --port N                     Puerto HTTPS del panel (8443).
  --api-port N                 Puerto interno de la API (3100).
  --access-ip IP               IP de acceso al panel.
  --allow lan|ssh|any|CIDR[,CIDR...]
  --no-firewall                No modificar el firewall.
  --public-site                Publicar la web pública en 80/443 (por defecto).
  --no-public-site             No publicarla.
  --admin-user NOMBRE          Usuario administrador.
  --admin-email EMAIL
  --admin-password-file RUTA   Archivo con la contraseña.
  --components LISTA           Opcionales, separados por comas: apache,mariadb,dbadmin,dns,mail
  --with-certbot
  --without-certbot
  --with-fail2ban
  --without-fail2ban
  --public-ip-lookup
  --no-public-ip-lookup
  --regen-cert
  --interactive                Preguntar también perfil, puerto, IP, firewall, etc.
  --build
  --allow-unsupported
  -h, --help

Descarga remota:
  DOGPANEL_RELEASE_URL=https://dominio/paquete.tar.gz

EOF
}

require_argument() {
  local option="$1"
  local value="${2-}"

  [[ -n "$value" ]] || die "La opción ${option} necesita un argumento."
}

while (( $# )); do
  case "$1" in
    --check)
      OPT_CHECK=1
      ;;

    -y|--yes)
      DP_ASSUME_YES=1
      ;;

    --profile)
      require_argument "$1" "${2-}"
      OPT_PROFILE="${2^^}"
      shift
      ;;

    --port)
      require_argument "$1" "${2-}"
      OPT_PORT="$2"
      shift
      ;;

    --api-port)
      require_argument "$1" "${2-}"
      OPT_API_PORT="$2"
      shift
      ;;

    --access-ip)
      require_argument "$1" "${2-}"
      OPT_ACCESS_IP="$2"
      shift
      ;;

    --allow)
      require_argument "$1" "${2-}"
      OPT_ALLOW="$2"
      shift
      ;;

    --no-firewall)
      OPT_NO_FIREWALL=1
      ;;

    --public-site)
      OPT_PUBLIC_SITE=1
      ;;

    --no-public-site)
      OPT_PUBLIC_SITE=0
      ;;

    --components)
      require_argument "$1" "${2-}"
      OPT_COMPONENTS="$2"
      [[ "$OPT_COMPONENTS" =~ ^(apache|mariadb|dbadmin|dns|mail)(,(apache|mariadb|dbadmin|dns|mail))*$ ]] ||
        die "Componentes válidos: apache, mariadb, dbadmin, dns, mail"
      shift
      ;;

    --admin-user)
      require_argument "$1" "${2-}"
      OPT_ADMIN_USER="$2"
      shift
      ;;

    --admin-email)
      require_argument "$1" "${2-}"
      OPT_ADMIN_EMAIL="$2"
      shift
      ;;

    --admin-password-file)
      require_argument "$1" "${2-}"
      OPT_ADMIN_PW_FILE="$2"
      shift
      ;;

    --with-certbot)
      OPT_CERTBOT=1
      ;;

    --without-certbot)
      OPT_CERTBOT=0
      ;;

    --with-fail2ban)
      OPT_FAIL2BAN=1
      ;;

    --without-fail2ban)
      OPT_FAIL2BAN=0
      ;;

    --public-ip-lookup)
      OPT_PUBLIC_IP_LOOKUP=1
      ;;

    --no-public-ip-lookup)
      OPT_PUBLIC_IP_LOOKUP=0
      ;;

    --regen-cert)
      REGEN_CERT=1
      ;;

    --build)
      OPT_BUILD=1
      ;;

    --interactive)
      OPT_INTERACTIVE=1
      ;;

    --allow-unsupported)
      OPT_ALLOW_UNSUPPORTED=1
      ;;

    -h|--help)
      usage
      exit 0
      ;;

    *)
      usage
      die "Opción desconocida: $1"
      ;;
  esac

  shift
done

# =============================================================================
# VALIDACIONES
# =============================================================================

if [[ -n "$OPT_PROFILE" ]]; then
  case "$OPT_PROFILE" in
    LITE|STANDARD|PERFORMANCE) ;;
    *) die "Perfil inválido: ${OPT_PROFILE}" ;;
  esac
fi

if [[ -n "$OPT_PORT" ]]; then
  valid_port "$OPT_PORT" || die "Puerto HTTPS inválido: ${OPT_PORT}"
  (( OPT_PORT >= 1024 )) || [[ "$OPT_PORT" == 443 ]] ||
    die "El puerto HTTPS debe ser 443 o superior a 1023."
  [[ "$OPT_PORT" != 80 ]] || die "El puerto 80 está reservado para los sitios."
fi

if [[ -n "$OPT_API_PORT" ]]; then
  valid_port "$OPT_API_PORT" || die "Puerto de API inválido: ${OPT_API_PORT}"
  (( OPT_API_PORT >= 1024 )) || die "El puerto de API debe ser superior a 1023."
fi

if [[ -n "$OPT_ACCESS_IP" ]]; then
  valid_ipv4 "$OPT_ACCESS_IP" || die "IP de acceso inválida: ${OPT_ACCESS_IP}"
fi

if [[ -n "$OPT_ADMIN_USER" ]]; then
  valid_panel_user "$OPT_ADMIN_USER" || die "Nombre de administrador inválido."
fi

if [[ -n "$OPT_ADMIN_EMAIL" ]]; then
  valid_email "$OPT_ADMIN_EMAIL" || die "Email inválido."
fi

# =============================================================================
# MANEJO DE ERRORES
# =============================================================================

CURRENT_STEP="inicio"
UPDATE_BACKUP=""

on_error() {
  local code=$?
  local line="${BASH_LINENO[0]:-?}"
  local logfile="${DP_LOG_FILE:-/tmp/dogpanel-install.log}"

  trap - ERR

  printf '\n'

  error "La instalación falló en el paso: ${CURRENT_STEP} (línea ${line}, código ${code})."
  error "Registro completo: ${logfile}"
  [[ -z "${UPDATE_BACKUP:-}" ]] ||
    error "Era una actualización: se recupera la versión anterior. Respaldo previo: ${UPDATE_BACKUP} (ver docs/UPDATE.md)."

  cat >&2 <<EOF

  Cómo recuperarse:
   • Revise el registro para identificar la causa.
   • Corrija el problema y vuelva a ejecutar el instalador.
   • Los archivos modificados pueden tener copias *.bak-<fecha>.
   • No ejecute la desinstalación para intentar reparar una instalación.

EOF

  exit "$code"
}

trap on_error ERR

STEP_N=0
STEP_TOTAL=27

step() {
  STEP_N=$((STEP_N + 1))
  CURRENT_STEP="$*"

  printf '\n%s\n' "${C_BOLD}[${STEP_N}/${STEP_TOTAL}]${C_RESET} ${C_BOLD}$*${C_RESET}"

  log_raw "---- PASO ${STEP_N}/${STEP_TOTAL}: $*"
}

keep_previous_choices() {
  local v asked_allow="$OPT_ALLOW"
  DP_ENV_RESET=""
  [[ -z "$OPT_PORT$OPT_ACCESS_IP" ]] || DP_ENV_RESET="DOGPANEL_PUBLIC_URL"
  [[ -z "$OPT_PROFILE" ]] || DP_ENV_RESET+=" DOGPANEL_PHP_MAX_CHILDREN DOGPANEL_APP_MEMORY_MB"
  if [[ -z "$OPT_ALLOW" ]]; then
    v="$(current_allowed_sources)" ||
      die "No se pudo determinar desde dónde se accede al panel. Indíquelo con --allow (no se cambió nada)."
    OPT_ALLOW="${v// /,}"
  fi
  [[ -n "$OPT_PROFILE" ]] || OPT_PROFILE="$(conf_get DP_PROFILE || true)"
  # Las reglas del firewall ya están como el administrador las dejó.
  [[ -n "$OPT_PUBLIC_SITE$OPT_PORT$asked_allow" ]] || OPT_NO_FIREWALL=1
  # Nunca se publica al actualizar lo que no estaba publicado.
  if [[ -z "$OPT_PUBLIC_SITE" ]]; then
    OPT_PUBLIC_SITE="$(conf_get DP_PUBLIC_SITE || true)"
    [[ -n "$OPT_PUBLIC_SITE" ]] || { [[ -f "$DP_NGINX_PUBLIC" ]] && OPT_PUBLIC_SITE=1 || OPT_PUBLIC_SITE=0; }
  fi
  # Lo ya instalado se conserva; no se añade lo que no se eligió en su día.
  [[ -n "$OPT_CERTBOT" ]] || OPT_CERTBOT=0
  [[ -n "$OPT_FAIL2BAN" ]] || OPT_FAIL2BAN=0
  v="$(sed -n 's/^DOGPANEL_MAX_UPLOAD_MB=//p' "$DP_ENV" 2>/dev/null || true)"
  [[ ! "$v" =~ ^[0-9]+$ ]] || MAX_UPLOAD_MB="$v"
}

# =============================================================================
# CONFIGURACIÓN INTERACTIVA
# =============================================================================

choose_profile() {
  if [[ -n "$OPT_PROFILE" ]]; then
    apply_profile "$OPT_PROFILE"
    return
  fi

  title "Perfil de instalación"

  cat <<EOF
  1) LITE         ~2 GB RAM
  2) STANDARD     ~4 GB RAM
  3) PERFORMANCE  ≥8 GB RAM
EOF

  local def=2
  local ans

  case "$PROFILE_RECOMMENDED" in
    LITE) def=1 ;;
    STANDARD) def=2 ;;
    PERFORMANCE) def=3 ;;
  esac

  info "Recomendado: ${PROFILE_RECOMMENDED} (${HW_RAM_MB} MB RAM)"

  while true; do
    ask ans "Elija un perfil (1-3)" "$def"

    case "$ans" in
      1) apply_profile LITE; break ;;
      2) apply_profile STANDARD; break ;;
      3) apply_profile PERFORMANCE; break ;;
      *) warn "Seleccione 1, 2 o 3." ;;
    esac
  done
}

choose_ports() {
  local prev_port
  local p

  prev_port="$(conf_get DP_PANEL_PORT 2>/dev/null || true)"

  PANEL_PORT="${OPT_PORT:-${prev_port:-8443}}"

  while true; do
    if [[ -z "$OPT_PORT" ]]; then
      ask PANEL_PORT "Puerto HTTPS del panel" "$PANEL_PORT"
    fi

    valid_port "$PANEL_PORT" || {
      [[ -n "$OPT_PORT" ]] && die "Puerto HTTPS inválido."
      warn "Puerto inválido."
      PANEL_PORT=8443
      continue
    }

    (( PANEL_PORT >= 1024 )) || [[ "$PANEL_PORT" == 443 ]] || {
      [[ -n "$OPT_PORT" ]] && die "Use 443 o un puerto igual o superior a 1024."
      warn "Use 443 o un puerto igual o superior a 1024."
      PANEL_PORT=8443
      continue
    }

    [[ "$PANEL_PORT" != 80 ]] || {
      [[ -n "$OPT_PORT" ]] && die "El puerto 80 está reservado para los sitios."
      warn "El puerto 80 está reservado para los sitios."
      PANEL_PORT=8443
      continue
    }

    if port_in_use "$PANEL_PORT" && [[ "$PANEL_PORT" != "$prev_port" ]]; then
      warn "El puerto ${PANEL_PORT} está ocupado por: $(port_owner "$PANEL_PORT" || echo desconocido)"

      [[ -n "$OPT_PORT" ]] && die "Elija otro puerto con --port."
      [[ "$DP_ASSUME_YES" == 1 ]] && die "El puerto predeterminado está ocupado. Indique otro con --port."

      PANEL_PORT=8443
      continue
    fi

    break
  done

  p="${OPT_API_PORT:-$(conf_get DP_API_PORT 2>/dev/null || echo 3100)}"

  valid_port "$p" || die "Puerto de API inválido."
  (( p >= 1024 )) || die "El puerto de API debe ser superior a 1023."

  # En una reparación, el puerto de la API lo ocupa el propio servicio
  # dogpanel-api (que se reiniciará más adelante): no es un conflicto.
  local own_api=0

  if [[ "$PREV_INSTALL" == 1 &&
        "$p" == "$(conf_get DP_API_PORT 2>/dev/null || true)" ]] &&
     systemctl is-active --quiet dogpanel-api.service; then
    own_api=1
  fi

  if (( ! own_api )) && port_in_use "$p"; then
    if [[ -n "$OPT_API_PORT" ]]; then
      die "El puerto interno de API ${p} ya está ocupado."
    fi

    if [[ "$p" == "$(conf_get DP_API_PORT 2>/dev/null || true)" ]]; then
      die "El puerto de API configurado (${p}) está ocupado."
    fi

    while port_in_use "$p"; do
      (( p < 65535 )) || die "No hay puertos disponibles para la API."
      p=$((p + 1))
    done
  fi

  API_PORT="$p"
}

choose_access() {
  title "Acceso por IP y HTTPS"

  if (( ${#NET_PUBLIC_IPS[@]} == 0 )); then
    local lookup="${OPT_PUBLIC_IP_LOOKUP}"

    if [[ -z "$lookup" ]]; then
      if confirm "No hay IP pública en las interfaces. ¿Consultar api.ipify.org?" n; then
        lookup=1
      else
        lookup=0
      fi
    fi

    if [[ "$lookup" == 1 ]]; then
      local pub

      pub="$(curl -fsS --max-time 6 --proto '=https' https://api.ipify.org 2>/dev/null || true)"

      if valid_ipv4 "$pub"; then
        NET_DETECTED_PUBLIC="$pub"
        info "IP pública externa: ${pub}"
        EXTRA_SAN_IPS+=("$pub")
      else
        warn "No se pudo determinar una IP pública válida."
      fi
    fi
  fi

  local candidates=("${NET_PRIVATE_IPS[@]}" "${NET_PUBLIC_IPS[@]}")
  local def="${OPT_ACCESS_IP:-$(conf_get DP_ACCESS_IP 2>/dev/null || true)}"

  [[ -n "$def" ]] || def="${candidates[0]:-127.0.0.1}"

  if [[ -z "$OPT_ACCESS_IP" ]] && (( ${#candidates[@]} > 0 )); then
    info "Direcciones disponibles: ${candidates[*]}"
  fi

  while true; do
    ACCESS_IP="$def"

    if [[ -z "$OPT_ACCESS_IP" ]]; then
      ask ACCESS_IP "IP de acceso al panel" "$def"
    fi

    if valid_ipv4 "$ACCESS_IP"; then
      break
    fi

    [[ -n "$OPT_ACCESS_IP" ]] && die "IP de acceso inválida."
    [[ "$DP_ASSUME_YES" == 1 ]] && die "La IP predeterminada no es válida."

    warn "IP inválida."
    def="${candidates[0]:-127.0.0.1}"
  done

  ACCESS_IP_URL="$ACCESS_IP"

  [[ " ${candidates[*]} " == *" ${ACCESS_IP} "* ]] || EXTRA_SAN_IPS+=("$ACCESS_IP")

  local choice="${OPT_ALLOW}"

  if [[ -z "$choice" ]]; then
    title "¿Desde dónde se podrá acceder al panel?"

    local n=1
    local opts=()

    if (( ${#NET_LAN_CIDRS[@]} )); then
      echo "  ${n}) Solo red local: ${NET_LAN_CIDRS[*]}"
      opts+=(lan)
      n=$((n + 1))
    fi

    if [[ -n "$NET_SSH_CLIENT_IP" ]]; then
      echo "  ${n}) Solo mi IP actual: ${NET_SSH_CLIENT_IP}"
      opts+=(ssh)
      n=$((n + 1))
    fi

    echo "  ${n}) IPs o redes concretas (CIDR)"
    opts+=(custom)
    n=$((n + 1))

    echo "  ${n}) Cualquier origen (público)"
    opts+=(any)

    local ans

    while true; do
      ask ans "Opción" "1"

      if [[ "$ans" =~ ^[0-9]+$ ]] &&
        (( ans >= 1 && ans <= ${#opts[@]} )); then
        choice="${opts[$((ans - 1))]}"
        break
      fi

      warn "Opción inválida."
    done

    if [[ "$choice" == custom ]]; then
      ask choice "CIDR separados por comas" ""
    fi

    if [[ "$choice" == any ]]; then
      local typed

      ask typed "Escriba PUBLICO para confirmar el acceso desde cualquier IP" ""

      [[ "$typed" == PUBLICO ]] || die "Acceso público no confirmado."
    fi
  fi

  case "$choice" in
    lan)
      (( ${#NET_LAN_CIDRS[@]} )) || die "No se detectó ninguna red local."
      ALLOWED_SOURCES="${NET_LAN_CIDRS[*]}"
      ;;

    ssh)
      [[ -n "$NET_SSH_CLIENT_IP" ]] || die "No hay sesión SSH detectada."
      ALLOWED_SOURCES="$NET_SSH_CLIENT_IP"
      ;;

    any)
      ALLOWED_SOURCES="any"
      ;;

    *)
      local s
      local list=()

      IFS=',' read -r -a list <<<"$choice"

      ALLOWED_SOURCES=""

      for s in "${list[@]}"; do
        s="${s// /}"

        [[ -z "$s" ]] && continue

        valid_cidr "$s" || die "Origen inválido: ${s}"

        ALLOWED_SOURCES+="${ALLOWED_SOURCES:+ }${s}"
      done

      [[ -n "$ALLOWED_SOURCES" ]] || die "No se indicó ningún origen."
      ;;
  esac

  FW_SKIP="$OPT_NO_FIREWALL"

  if [[ "$FW_ACTIVE" == 1 &&
        "$FW_SKIP" == 0 &&
        ( "$FW_BACKEND" == ufw || "$FW_BACKEND" == firewalld ) ]]; then

    confirm "¿Añadir regla TCP ${PANEL_PORT} desde ${ALLOWED_SOURCES}?" s || FW_SKIP=1
  fi
}

choose_optional() {
  local def_cb
  local def_f2b

  case "$PROFILE" in
    LITE)
      def_cb=n
      def_f2b=s
      ;;
    *)
      def_cb=s
      def_f2b=s
      ;;
  esac

  if [[ -z "$OPT_CERTBOT" ]]; then
    if confirm "¿Instalar Certbot?" "$def_cb"; then
      OPT_CERTBOT=1
    else
      OPT_CERTBOT=0
    fi
  fi

  if [[ -z "$OPT_PUBLIC_SITE" ]]; then
    OPT_PUBLIC_SITE="$(conf_get DP_PUBLIC_SITE 2>/dev/null || true)"
  fi
  if [[ -z "$OPT_PUBLIC_SITE" ]]; then
    if confirm "¿Publicar la web pública en los puertos 80/443 (visible para cualquiera)?" s; then
      OPT_PUBLIC_SITE=1
    else
      OPT_PUBLIC_SITE=0
    fi
  fi
  PUBLIC_SITE="$OPT_PUBLIC_SITE"

  if [[ -z "$OPT_FAIL2BAN" ]]; then
    if confirm "¿Instalar Fail2ban?" "$def_f2b"; then
      OPT_FAIL2BAN=1
    else
      OPT_FAIL2BAN=0
    fi
  fi
}

choose_admin() {
  ADMIN_NEEDED=1

  if [[ "$PREV_INSTALL" == 1 ]] &&
    [[ "$(admin_count 2>/dev/null || echo 0)" =~ ^[1-9] ]]; then

    ADMIN_NEEDED=0

    info "Ya existe un administrador. Se conservará."
    return
  fi

  title "Cuenta de administrador del panel"

  ADMIN_USER="${OPT_ADMIN_USER:-admin}"

  while true; do
    if [[ -z "$OPT_ADMIN_USER" ]]; then
      ask ADMIN_USER "Usuario administrador" "$ADMIN_USER"
    fi

    valid_panel_user "$ADMIN_USER" && break

    [[ -n "$OPT_ADMIN_USER" ]] && die "Usuario administrador inválido."
    warn "Usuario inválido."
  done

  ADMIN_EMAIL="$OPT_ADMIN_EMAIL"

  if [[ -z "$ADMIN_EMAIL" && "$DP_ASSUME_YES" != 1 && "$DP_AUTO" != 1 ]]; then
    ask ADMIN_EMAIL "Email (opcional)" ""
  fi

  [[ -z "$ADMIN_EMAIL" ]] || valid_email "$ADMIN_EMAIL" || die "Email inválido."

  if [[ -n "$OPT_ADMIN_PW_FILE" ]]; then
    [[ -r "$OPT_ADMIN_PW_FILE" ]] || die "No se puede leer el archivo de contraseña."

    IFS= read -r ADMIN_PW <"$OPT_ADMIN_PW_FILE" || true

    check_password "$ADMIN_PW" "$ADMIN_USER" ||
      die "La contraseña no cumple la política: ${PW_ERRORS[*]}"

    return
  fi

  [[ "$DP_ASSUME_YES" == 1 ]] && die "En modo desatendido indique --admin-password-file."

  info "Política: mínimo 6 caracteres, mayúscula, minúscula, número y símbolo."

  local pw2

  while true; do
    ask_secret ADMIN_PW "Contraseña"

    if ! check_password "$ADMIN_PW" "$ADMIN_USER"; then
      warn "Contraseña insegura. Falta: ${PW_ERRORS[*]}"
      continue
    fi

    ask_secret pw2 "Repita la contraseña"

    [[ "$ADMIN_PW" == "$pw2" ]] && break

    warn "Las contraseñas no coinciden."
  done

  unset pw2
}

# =============================================================================
# RESUMEN
# =============================================================================

print_plan() {
  plan_packages
  plan_node

  title "Resumen de la instalación"

  printf '  %-26s %s\n' "Versión:" "DOGPANEL ${DP_VERSION}"

  printf '  %-26s %s\n' "Perfil:" \
    "${PROFILE} (API ${API_MEM_MB} MB · agente ${AGENT_MEM_MB} MB)"

  printf '  %-26s %s\n' "URL de acceso:" \
    "https://${ACCESS_IP_URL}:${PANEL_PORT}"

  printf '  %-26s %s\n' "Orígenes permitidos:" "$ALLOWED_SOURCES"

  printf '  %-26s %s\n' "Web pública (80/443):" \
    "$( [[ "$PUBLIC_SITE" == 1 ]] && echo "sí, abierta a cualquiera" || echo no )"

  printf '  %-26s %s\n' "Puertos:" \
    "${PANEL_PORT}/tcp · 127.0.0.1:${API_PORT} · 80/443"

  printf '  %-26s %s\n' "Paquetes:" \
    "${PLAN_PACKAGES[*]:-ninguno}"

  printf '  %-26s %s\n' "Node.js:" \
    "${NODE_SOURCE} (${NODE_BIN})"

  printf '  %-26s %s\n' "Firewall:" \
    "${FW_BACKEND} (skip=${FW_SKIP})"

  printf '  %-26s %s\n' "Administrador:" \
    "$( [[ "$ADMIN_NEEDED" == 1 ]] && echo "$ADMIN_USER" || echo existente )"

  title "Cambios en el sistema"

  cat <<EOF
  Programa:       ${DP_PREFIX}
  Configuración:  ${DP_ETC}
  Estado:         ${DP_STATE}
  Logs:           ${DP_LOGDIR}
  Sitios:         ${DP_SITES}
  Backups:        ${DP_BACKUPS}

  Usuario:        ${DP_USER}
  Base de datos:  ${DP_USER}
  Servicios:      dogpanel-agent y dogpanel-api
  Web:            Nginx
  TLS:            Certificado autofirmado
EOF

  return 0
}

# =============================================================================
# COMPILACIÓN
# =============================================================================

# Swap temporal para compilar en equipos de poca RAM (Raspberry Pi de 2 GB, VPS pequeños). Se elimina al terminar.
create_build_swap() {
  (( HW_RAM_MB < 3000 && HW_SWAP_MB < 1024 )) || return 0
  have swapon || return 0
  (( ${HW_DISK_VAR_MB:-0} >= 4096 )) || return 0

  local f="/var/swap.dogpanel-build"

  rm -f -- "$f"

  # En AlmaLinux (XFS) un archivo creado con fallocate puede no servir como swap: se usa dd.
  if { { ! is_alma && fallocate -l 2G "$f" 2>/dev/null; } || dd if=/dev/zero of="$f" bs=1M count=2048 status=none 2>/dev/null; } &&
    chmod 0600 "$f" && mkswap "$f" >/dev/null 2>&1 && swapon "$f" >/dev/null 2>&1; then
    DP_BUILD_SWAP="$f"
    info "Poca memoria (${HW_RAM_MB} MB): se usa 2 GB de swap temporal solo para compilar."
  else
    rm -f -- "$f"
    warn "No se pudo crear swap temporal; si la compilación termina con \"Killed\", cree swap manualmente."
  fi
}

build_from_source() {
  local nodebin tools pnpm_ver

  # Herramientas y cachés en una carpeta temporal que se borra al terminar (también si falla).
  DP_BUILD_WORK="$(mktemp -d /var/tmp/dogpanel-build.XXXXXX)"
  tools="${DP_BUILD_WORK}/tools"
  rm -rf -- "${DP_PREFIX}/buildtools" # restos de instaladores anteriores

  local part out
  DP_BUILD_OUTPUTS=()
  for part in "$BUNDLE_DIR" "$BUNDLE_DIR"/apps/* "$BUNDLE_DIR"/packages/*; do
    for out in node_modules dist; do
      [[ -e "${part}/${out}" ]] || DP_BUILD_OUTPUTS+=("${part}/${out}")
    done
  done

  # El paquete "nodejs" de la distribución no siempre trae npm: en ese caso se
  # usa el Node.js oficial (verificado por SHA-256), que incluye npm.
  if ! have npm && [[ ! -x "$(dirname "$NODE_BIN")/npm" ]]; then
    info "Node.js del sistema sin npm: se usará el Node.js oficial para compilar."
    NODE_SOURCE="private-download"
    install_private_node
  fi

  nodebin="$(dirname "$NODE_BIN")"

  pnpm_ver="$(sed -n 's/.*"packageManager"[[:space:]]*:[[:space:]]*"pnpm@\([0-9][0-9.]*\).*/\1/p' "${BUNDLE_DIR}/package.json" | head -n1)"
  pnpm_ver="${pnpm_ver:-latest}"

  info "Instalando pnpm ${pnpm_ver}."

  mkdir -p "$tools"

  ( export PATH="${nodebin}:${PATH}" npm_config_cache="${DP_BUILD_WORK}/npm"
    npm install --prefix "$tools" --no-audit --no-fund --loglevel=error "pnpm@${pnpm_ver}" ) \
    >>"$DP_LOG_FILE" 2>&1 ||
    die "No se pudo instalar pnpm. Revise ${DP_LOG_FILE}."

  info "Compilando DOGPANEL (en una Raspberry Pi puede tardar 10-15 minutos)..."

  create_build_swap

  # Con poca RAM se compila un módulo cada vez y con el heap acotado (tres compilaciones
  # simultáneas agotan 2 GB y el sistema mata el proceso).
  (
    cd "$BUNDLE_DIR"
    export HOME="${HOME:-/root}"
    export PATH="${tools}/node_modules/.bin:${nodebin}:${PATH}"
    export CI=true
    export TMPDIR="${DP_BUILD_WORK}"
    export npm_config_cache="${DP_BUILD_WORK}/npm" XDG_CACHE_HOME="${DP_BUILD_WORK}/cache"
    export XDG_DATA_HOME="${DP_BUILD_WORK}/data" XDG_STATE_HOME="${DP_BUILD_WORK}/state"
    (( HW_RAM_MB >= 3000 )) || export NODE_OPTIONS="--max-old-space-size=1024"
    pnpm install --frozen-lockfile --network-concurrency=4 --store-dir "${DP_BUILD_WORK}/store"
    pnpm -r --workspace-concurrency=1 --filter "./apps/*" build
  ) >>"$DP_LOG_FILE" 2>&1 || {
    release_build_swap
    tail -n 25 "$DP_LOG_FILE" >&2
    if grep -qE "Killed|heap out of memory|ENOMEM" "$DP_LOG_FILE"; then
      warn "La compilación se quedó sin memoria. Cree swap (p. ej. 2 GB) o use el paquete ya compilado de GitHub Releases."
    fi
    die "La compilación falló. Revise ${DP_LOG_FILE}."
  }

  release_build_swap

  ok "Compilación completada."
}

# =============================================================================
# RESULTADO
# =============================================================================

print_result() {
  local good="$1"
  local ips="${NET_PRIVATE_IPS[*]:-—}"

  printf '\n'

  if [[ "$good" == 1 ]]; then
    printf '%s\n' "${C_GREEN}${C_BOLD}  ✔ INSTALACIÓN COMPLETADA${C_RESET}"
  else
    printf '%s\n' "${C_RED}${C_BOLD}  ✖ INSTALACIÓN COMPLETADA CON ERRORES${C_RESET}"
  fi

  cat <<EOF

  Acceso
    URL:                 https://${ACCESS_IP_URL}:${PANEL_PORT}
    IP local:            ${ips}
    IP pública:          ${NET_PUBLIC_IPS[*]:-${NET_DETECTED_PUBLIC:-no detectada}}
    Puerto HTTPS:        ${PANEL_PORT}
    Orígenes permitidos: ${ALLOWED_SOURCES}
    Web pública:         $( [[ "${PUBLIC_ACTIVE:-0}" == 1 ]] && echo "http://${ACCESS_IP_URL}" || echo "no publicada" )
    Administrador:       ${ADMIN_USER:-(existente)}
    Doble factor:        obligatorio; en el primer acceso registrará su aplicación autenticadora (QR)

  Certificado
    Certificado:         ${DP_ETC}/tls/panel.crt
    Clave privada:       ${DP_ETC}/tls/panel.key
    Huella SHA-256:      $(openssl x509 -in "${DP_ETC}/tls/panel.crt" -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2)

  Servicios
    dogpanel-agent:      $(systemctl is-active dogpanel-agent 2>/dev/null || true)
    dogpanel-api:        $(systemctl is-active dogpanel-api 2>/dev/null || true)
    nginx:               $(systemctl is-active nginx 2>/dev/null || true)
    postgresql:          $(systemctl is-active postgresql 2>/dev/null || true)

  Ubicaciones
    Programa:            ${DP_PREFIX}/current
    Configuración:       ${DP_ETC}
    Logs:                ${DP_LOGDIR}
    Sitios:              ${DP_SITES}
    Backups:             ${DP_BACKUPS}

  Comandos
    sudo dogpanel status
    sudo dogpanel doctor
    sudo dogpanel logs api
    sudo dogpanel restart
    sudo dogpanel reset-password <usuario>
EOF
}

# =============================================================================
# PROGRAMA PRINCIPAL
# =============================================================================

main() {

  if [[ "$OPT_CHECK" == 1 ]]; then
    DP_LOG_FILE="/dev/null"

    banner

    detect_all
    print_detection

    title "Evaluación"

    local okc=1

    detect_systemd || {
      error "systemd no está disponible."
      okc=0
    }

    [[ "$OS_SUPPORT" != unsupported ]] || {
      error "$OS_SUPPORT_REASON"
      okc=0
    }

    [[ "$ARCH_SUPPORTED" == 1 ]] || {
      error "$ARCH_REASON"
      okc=0
    }

    (( HW_RAM_MB >= 900 )) || {
      error "Memoria insuficiente: ${HW_RAM_MB} MB."
      okc=0
    }

    info "Perfil recomendado: ${PROFILE_RECOMMENDED}"

    port_in_use 8443 &&
      warn "El puerto 8443 está ocupado. Puede usar --port."

    if ! have nginx &&
      { [[ "$SVC_APACHE" == activo ]] || port_in_use 80; }; then

      error "Conflicto con Apache u otro servicio en el puerto 80."
      okc=0
    fi

    [[ "$SVC_DOCKER" == activo ]] &&
      info "Docker está activo. DOGPANEL no lo modifica."

    if resolve_artifacts; then
      ok "Artefactos compilados presentes."
    else
      warn "No hay artefactos compilados: el instalador los compilará automáticamente."
    fi

    if (( okc )); then
      ok "El sistema cumple los requisitos."
    else
      error "El sistema NO cumple los requisitos."
    fi

    exit $(( okc ? 0 : 1 ))
  fi

  require_root

  cd /

  update_lock
  DP_TMP="$(command mktemp -d /var/tmp/dogpanel-tmp.XXXXXX)"
  export DP_TMP

  install -d -m 0771 "$DP_LOGDIR"

  DP_LOG_FILE="${DP_LOGDIR}/install.log"

  touch "$DP_LOG_FILE"
  chmod 0640 "$DP_LOG_FILE"

  log_raw "======== Instalación iniciada ========"

  banner

  step "Verificar privilegios"

  ok "Ejecutando como root."

  step "Verificar compatibilidad"

  detect_all
  print_detection

  detect_systemd ||
    die "systemd no está disponible. DOGPANEL requiere systemd."

  [[ "$ARCH_SUPPORTED" == 1 ]] ||
    die "Arquitectura no soportada: ${ARCH_REASON}"

  [[ "$OS_FAMILY" != unknown && "$PKG_MANAGER" != unknown ]] ||
    die "Distribución sin gestor de paquetes compatible."

  if [[ "$OS_SUPPORT" == unsupported ]]; then
    if [[ "$OPT_ALLOW_UNSUPPORTED" == 1 ]]; then
      warn "${OS_SUPPORT_REASON}. Continuando bajo su responsabilidad."
    else
      die "${OS_SUPPORT_REASON}. Use --allow-unsupported si acepta el riesgo."
    fi
  fi

  ok "Sistema compatible: ${OS_PRETTY} (${ARCH})."

  if ! clock_is_sane; then
    warn "El reloj del sistema parece incorrecto ($(date +%F)); se intenta sincronizarlo."
    run_quiet timedatectl set-ntp true
    sleep 5

    clock_is_sane ||
      warn "Sin hora correcta pueden fallar apt y las descargas HTTPS. Conecte la red o ajuste la hora con: sudo timedatectl set-time 'AAAA-MM-DD HH:MM:SS'"
  fi

  step "Detectar instalaciones previas"

  case "$PREV_INSTALL" in
    1)
      warn "DOGPANEL ${PREV_VERSION:-?} ya está instalado: se ACTUALIZARÁ (no se instala desde cero)."
      info "Se conservan la base de datos, clientes, planes, sitios, certificados, secretos y configuración."

      [[ -z "$PREV_VERSION" ]] || ver_ge "$(bundle_version)" "$PREV_VERSION" ||
        die "El paquete ($(bundle_version)) es anterior a la versión instalada (${PREV_VERSION}). No se modifica nada."

      confirm "¿Actualizar conservando datos y configuración?" s ||
        {
          info "Operación cancelada."
          exit 0
        }
      ;;

    2)
      warn "Se detectaron restos de una instalación incompleta."
      ;;

    *)
      ok "No hay instalaciones previas."
      ;;
  esac

  step "Verificar recursos"

  (( HW_RAM_MB >= 900 )) ||
    die "Memoria insuficiente: ${HW_RAM_MB} MB."

  (( HW_RAM_MB >= 1800 || HW_SWAP_MB >= 1024 )) ||
    warn "Se recomienda crear 1-2 GB de swap."

  (( ${HW_DISK_OPT_MB:-0} >= 1024 )) ||
    die "Espacio insuficiente en /opt."

  (( ${HW_DISK_VAR_MB:-0} >= 2048 )) ||
    die "Espacio insuficiente en /var."

  if [[ "$SVC_APACHE" == activo ]] && ! have nginx; then
    die "Apache está activo. No se instalará Nginx mientras exista ese conflicto."
  fi

  if ! have nginx && port_in_use 80; then
    die "El puerto 80 está ocupado. Libérelo antes de continuar."
  fi

  if ! resolve_artifacts; then
    NEED_BUILD=1
    info "No hay artefactos compilados: se compilarán automáticamente."
  fi

  DP_VERSION="$(bundle_version)"

  [[ "$DP_VERSION" =~ ^[0-9A-Za-z.+-]+$ ]] ||
    die "Versión del paquete inválida."

  ok "Recursos suficientes. DOGPANEL ${DP_VERSION}."

  # Al actualizar se mantiene lo elegido al instalar, salvo que se indique otra cosa.
  if [[ "$PREV_INSTALL" == 1 ]]; then
    keep_previous_choices
  fi

  # Por defecto todo es automático y solo se pregunta usuario y contraseña.
  # Con --interactive se pregunta todo; con --yes no se pregunta nada.
  if [[ "$OPT_INTERACTIVE" != 1 ]]; then
    [[ -n "$OPT_ALLOW" ]] || OPT_ALLOW="any"

    if [[ "$DP_ASSUME_YES" != 1 ]]; then
      DP_AUTO=1
      DP_ASSUME_YES=1
    fi
  fi

  choose_profile
  choose_ports
  choose_access
  choose_optional

  [[ "$DP_AUTO" == 1 ]] && DP_ASSUME_YES=0
  choose_admin
  [[ "$DP_AUTO" == 1 ]] && DP_ASSUME_YES=1

  print_plan

  printf '\n'

  confirm "¿Aplicar estos cambios en el sistema?" s ||
    {
      info "Instalación cancelada."
      exit 0
    }

  # Antes de tocar nada en una instalación existente: comprobar riesgos y respaldar.
  if [[ "$PREV_INSTALL" != 0 ]]; then
    check_existing_data
  fi
  if [[ "$PREV_INSTALL" == 1 ]]; then
    UPDATE_BACKUP="${DP_BACKUPS}/panel-upgrade-$(date +%Y%m%d-%H%M%S)-${PREV_VERSION:-previa}"
    stop_api_for_backup
    backup_panel "$UPDATE_BACKUP"
    rollback_arm "$UPDATE_BACKUP"
  fi
  DP_NEW_RELEASE="${DP_PREFIX}/releases/${DP_VERSION}"

  step "Instalar dependencias"

  if is_alma; then alma_prepare_repos; fi

  local pkgs

  pkgs="$(pkgs_base) $(pkgs_hosting) $(pkgs_nginx) $(pkgs_postgres)"

  [[ "$OPT_CERTBOT" == 1 ]] && pkgs+=" $(pkgs_certbot)"
  [[ "$OPT_FAIL2BAN" == 1 ]] && pkgs+=" $(pkgs_fail2ban)"

  pkg_install $pkgs

  if is_alma; then alma_enable_services; fi

  plan_node

  if [[ "$NODE_SOURCE" == private-download ]]; then
    install_private_node
  else
    ok "Node.js $(node_version_of "$NODE_BIN") (${NODE_SOURCE})."
  fi

  if [[ "$NEED_BUILD" == 1 ]]; then
    build_from_source

    resolve_artifacts ||
      die "La compilación no produjo los artefactos esperados."
  fi

  ok "Dependencias listas."

  # El usuario y el grupo deben existir ANTES de crear los directorios,
  # porque ensure_directories usa "install -o dogpanel -g dogpanel".
  step "Crear usuario del sistema dedicado"

  ensure_system_user

  step "Crear estructura de directorios"

  ensure_directories

  chown "$DP_USER":"$DP_USER" "$DP_STATE"

  step "Configurar PostgreSQL"

  ensure_postgres_running

  step "Crear base de datos"

  ensure_database

  step "Configurar variables de entorno y secretos"

  ensure_agent_key
  ensure_mfa_key
  write_env_file

  step "Instalar frontend"

  install_release

  [[ -d "${DP_PREFIX}/current/dist/web" ]] ||
    die "No se encontró el frontend instalado."

  ok "Frontend instalado."

  step "Instalar API"

  [[ -f "${DP_PREFIX}/current/dist/api/api.mjs" ]] ||
    die "Falta api.mjs."

  ok "API localizada."

  step "Instalar agente"

  [[ -f "${DP_PREFIX}/current/dist/agent/agent.mjs" ]] ||
    die "Falta agent.mjs."

  ok "Agente localizado."

  step "Configurar servicios systemd"

  write_units

  step "Aislar a los clientes entre sí"

  configure_isolation

  step "Generar certificado TLS"

  ensure_tls_cert

  step "Configurar Nginx"

  # AlmaLinux: con SELinux, el puerto y los certificados deben etiquetarse antes de arrancar Nginx.
  if is_alma; then configure_selinux; fi

  configure_nginx

  configure_public_site

  step "Configurar firewall"

  configure_firewall
  open_web_ports
  configure_selinux
  if is_alma && [[ "$PUBLIC_ACTIVE" != 1 ]]; then alma_firewall_hint; fi

  step "Configurar permisos"

  chown -R root:root "${DP_PREFIX}/releases"

  chmod 0640 "$DP_ENV" "${DP_ETC}/agent.key" "${DP_ETC}/mfa.key"
  chmod 0600 "${DP_ETC}/tls/panel.key"

  # Al actualizar se hace al final: no se puede revertir y solo procede si todo lo demás funcionó.
  [[ "$PREV_INSTALL" == 1 ]] || repair_sites

  ok "Permisos aplicados."

  step "Configurar logs y utilidades"

  install_support_files

  if [[ "$OPT_FAIL2BAN" == 1 ]]; then
    configure_fail2ban
  fi

  step "Ejecutar migraciones"

  run_migrations

  step "Crear credenciales iniciales"

  if [[ "$ADMIN_NEEDED" == 1 ]]; then

    printf '%s\n%s\n%s\n' \
      "$ADMIN_USER" \
      "$ADMIN_PW" \
      "$ADMIN_EMAIL" |
      dp_cli create-admin >>"$DP_LOG_FILE" 2>&1 ||
      die "No se pudo crear el administrador."

    unset ADMIN_PW

    ok "Administrador creado."
  else
    ok "Administrador existente conservado."
  fi

  step "Iniciar servicios"

  start_services

  ok "Servicios iniciados."

  step "Configurar acceso web"

  conf_set DP_VERSION "$DP_VERSION"
  conf_set DP_PREFIX "$DP_PREFIX"
  conf_set DP_NODE_BIN "$NODE_BIN"
  conf_set DP_NODE_SOURCE "$NODE_SOURCE"
  conf_set DP_PROFILE "$PROFILE"
  conf_set DP_PANEL_PORT "$PANEL_PORT"
  conf_set DP_API_PORT "$API_PORT"
  conf_set DP_ACCESS_IP "$ACCESS_IP"
  conf_set DP_ALLOWED "$ALLOWED_SOURCES"
  conf_set DP_PUBLIC_SITE "$PUBLIC_SITE"
  conf_set DP_PUBLIC_DEFAULT_DISABLED "${PUBLIC_DEFAULT_DISABLED:-0}"
  conf_set DP_FW_APPLIED "${FW_APPLIED:-$(conf_get DP_FW_APPLIED || true)}"
  conf_set DP_OS "${OS_ID} ${OS_VERSION}"
  conf_set DP_ARCH "$ARCH"
  (( PG_CREATED == 0 )) && conf_get DP_PG_INITIALIZED >/dev/null || conf_set DP_PG_INITIALIZED "$PG_CREATED"
  # shellcheck disable=SC2046  # la lista guardada se separa por palabras
  conf_set DP_PKGS_INSTALLED "$(printf '%s\n' $(conf_get DP_PKGS_INSTALLED || true) "${INSTALLED_PACKAGES[@]+"${INSTALLED_PACKAGES[@]}"}" | sort -u | tr '\n' ' ' | sed 's/ $//')"
  conf_set DP_COMPAT_MODE "$COMPAT_MODE"

  conf_set DP_INSTALLED_AT \
    "$(conf_get DP_INSTALLED_AT 2>/dev/null || date -u +%FT%TZ)"

  conf_set DP_UPDATED_AT "$(date -u +%FT%TZ)"

  ok "Configuración guardada."

  step "Verificar servicios"

  local s
  local all_ok=1

  for s in dogpanel-agent dogpanel-api nginx postgresql; do
    if systemctl is-active --quiet "$s"; then
      ok "$s activo."
    else
      error "$s NO está activo."
      all_ok=0
    fi
  done

  step "Pruebas de salud"

  if health_check; then
    ok "API, HTTPS e interfaz web responden correctamente."
  else
    all_ok=0

    error "Prueba de salud fallida."
    error "API=${HEALTH_API} HTTPS=${HEALTH_HTTPS} UI=${HEALTH_UI}"
  fi

  # Una actualización que no responde se revierte; si todo va bien, queda confirmada.
  if (( all_ok )); then
    rollback_disarm
    if [[ "$PREV_INSTALL" == 1 ]]; then
      drop_failed_database
      ( repair_sites ) || warn "Alguna reparación de sitios no se completó; ver ${DP_LOG_FILE}."
    fi
  fi

  if [[ -n "$OPT_COMPONENTS" ]]; then
    STEP_TOTAL=$((STEP_TOTAL + 1))
    step "Componentes opcionales"
    local c
    for c in ${OPT_COMPONENTS//,/ }; do
      # Un componente que no quepa o falle no invalida el panel ya instalado.
      bash "${DP_PREFIX}/current/installer/component.sh" add "$c" || warn "Componente ${c} no instalado (puede repetirlo: dogpanel component add ${c})"
    done
  fi

  step "Resultado"

  print_result "$all_ok"

  trap - ERR

  (( all_ok )) || exit 1
}

main "$@"