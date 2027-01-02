# shellcheck shell=bash
# shellcheck disable=SC2034  # variables usadas por los scripts que cargan esta biblioteca
# =============================================================================
# DOGPANEL — utilidades comunes para install.sh / update.sh / uninstall.sh
# =============================================================================
# Este archivo se carga con `source`. No ejecuta nada por sí mismo.

# Bash ≥5.2: evitar que "&" en reemplazos de patrones se interprete.
shopt -u patsub_replacement 2>/dev/null || true

# ---------- Rutas fijas de una instalación ----------
DP_PREFIX="/opt/dogpanel"
DP_ETC="/etc/dogpanel"
DP_STATE="/var/lib/dogpanel"
DP_LOGDIR="/var/log/dogpanel"
DP_SITES="/var/www/dogpanel"
DP_BACKUPS="/var/backups/dogpanel"
DP_LIBEXEC="/usr/lib/dogpanel"
DP_CONF="${DP_ETC}/install.conf"
DP_ENV="${DP_ETC}/dogpanel.env"
DP_USER="dogpanel"
DP_NGINX_PANEL="/etc/nginx/conf.d/dogpanel-panel.conf"
DP_NGINX_SITES="/etc/nginx/conf.d/dogpanel-sites.conf"
# Reconocimiento de solicitudes maliciosas: archivo aparte, que sobrevive a una reversión (los sitios lo usan).
DP_NGINX_GUARD="/etc/nginx/conf.d/dogpanel-guard.conf"
DP_NGINX_PUBLIC="/etc/nginx/conf.d/dogpanel-public.conf"
DP_NGINX_SITES_DIR="/etc/nginx/dogpanel/sites"
DP_UNIT_DIR="/etc/systemd/system"
DP_CLI="/usr/local/sbin/dogpanel"

DP_LOG_FILE="${DP_LOG_FILE:-/tmp/dogpanel-install.log}"
DP_ASSUME_YES="${DP_ASSUME_YES:-0}"

# ---------- Colores (solo si stdout es una terminal) ----------
if [[ -t 1 ]] && [[ "${NO_COLOR:-}" == "" ]]; then
  C_RESET=$'\e[0m'; C_BOLD=$'\e[1m'; C_DIM=$'\e[2m'
  C_RED=$'\e[31m'; C_GREEN=$'\e[32m'; C_YELLOW=$'\e[33m'; C_BLUE=$'\e[34m'; C_ORANGE=$'\e[38;5;208m'; C_CYAN=$'\e[36m'
else
  C_RESET=''; C_BOLD=''; C_DIM=''; C_RED=''; C_GREEN=''; C_YELLOW=''; C_BLUE=''; C_ORANGE=''; C_CYAN=''
fi

_ts() { date '+%Y-%m-%d %H:%M:%S'; }

# Escribe en el log (nunca contraseñas: las funciones de secretos no pasan por aquí).
log_raw() { printf '%s %s\n' "$(_ts)" "$*" >>"$DP_LOG_FILE" 2>/dev/null || true; }

info()  { printf '%s\n' "${C_BLUE}›${C_RESET} $*"; log_raw "INFO  $*"; }
ok()    { printf '%s\n' "${C_GREEN}✔${C_RESET} $*"; log_raw "OK    $*"; }
warn()  { printf '%s\n' "${C_YELLOW}⚠${C_RESET} $*" >&2; log_raw "WARN  $*"; }
error() { printf '%s\n' "${C_RED}✖${C_RESET} $*" >&2; log_raw "ERROR $*"; }
die()   { error "$*"; exit 1; }

title() {
  printf '\n%s\n' "${C_BOLD}${C_ORANGE}━━ $* ${C_RESET}"
  log_raw "==== $*"
}

banner() {
  printf '%s' "${C_ORANGE}${C_BOLD}"
  cat <<'EOF'
  ____   ___   ____ ____   _    _   _ _____ _
 |  _ \ / _ \ / ___|  _ \ / \  | \ | | ____| |
 | | | | | | | |  _| |_) / _ \ |  \| |  _| | |
 | |_| | |_| | |_| |  __/ ___ \| |\  | |___| |___
 |____/ \___/ \____|_| /_/   \_\_| \_|_____|_____|
EOF
  printf '%s\n' "${C_RESET}${C_DIM}  Panel de administración para servidores VPS${C_RESET}"
}

# Ejecuta un comando registrando su salida en el log. Uso: run cmd args...
run() {
  log_raw "RUN   $*"
  # Instalación desde el panel (DP_PROGRESS=1): la salida va además a la consola en directo.
  if [[ "${DP_PROGRESS:-0}" == 1 ]]; then
    printf '+ %s\n' "$*"
    "$@" 2>&1 | tee -a "$DP_LOG_FILE" || return "${PIPESTATUS[0]}"
    return 0
  fi
  "$@" >>"$DP_LOG_FILE" 2>&1
}

# Igual que run, pero no falla.
run_quiet() { run "$@" || true; }

have() { command -v "$1" >/dev/null 2>&1; }

# Con DP_TMP definido (install.sh), los temporales nacen en su carpeta y se borran con ella.
# shellcheck disable=SC2120
mktemp() {
  if [[ -n "${DP_TMP:-}" && -d "$DP_TMP" ]] && [[ $# -eq 0 || "$*" == "-d" ]]; then
    command mktemp -p "$DP_TMP" "$@"
  else
    command mktemp "$@"
  fi
}

# AlmaLinux tiene particularidades propias (ver lib/almalinux.sh); Debian y Fedora no pasan por ellas.
is_alma() { [[ "${OS_ID:-}" == "almalinux" ]]; }

# ---------- Interacción ----------

# confirm "pregunta" [s|n]  → 0 si sí
confirm() {
  local q="$1" def="${2:-n}" ans hint
  if [[ "$DP_ASSUME_YES" == "1" ]]; then
    [[ "$def" == "s" ]] && return 0
    # En modo desatendido las preguntas con "no" por defecto se responden "no".
    return 1
  fi
  hint=$([[ "$def" == "s" ]] && echo "[S/n]" || echo "[s/N]")
  while true; do
    read -r -p "$(printf '%s' "${C_CYAN}?${C_RESET} ${q} ${hint} ")" ans </dev/tty || ans=""
    ans="${ans:-$def}"
    case "${ans,,}" in
      s|si|sí|y|yes) return 0 ;;
      n|no) return 1 ;;
    esac
  done
}

# ask VAR "pregunta" "valor por defecto"
ask() {
  local __var="$1" q="$2" def="${3:-}" __answer
  if [[ "$DP_ASSUME_YES" == "1" ]]; then
    printf -v "$__var" '%s' "$def"
    return 0
  fi
  read -r -p "$(printf '%s' "${C_CYAN}?${C_RESET} ${q}${def:+ ${C_DIM}[${def}]${C_RESET}}: ")" __answer </dev/tty || __answer=""
  printf -v "$__var" '%s' "${__answer:-$def}"
}

# ask_secret VAR "pregunta"  — no muestra lo escrito ni lo registra.
ask_secret() {
  local __var="$1" q="$2" ans
  read -r -s -p "$(printf '%s' "${C_CYAN}?${C_RESET} ${q}: ")" ans </dev/tty || ans=""
  printf '\n'
  printf -v "$__var" '%s' "$ans"
}

# ---------- Validaciones (mismas reglas que la API) ----------

valid_port() { [[ "$1" =~ ^[0-9]{1,5}$ ]] && (( $1 >= 1 && $1 <= 65535 )); }
valid_panel_user() { [[ "$1" =~ ^[a-zA-Z][a-zA-Z0-9_.-]{2,31}$ ]]; }
valid_email() { [[ "$1" =~ ^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$ ]]; }

valid_ipv4() {
  local ip="$1" IFS=. o
  [[ "$ip" =~ ^[0-9]{1,3}(\.[0-9]{1,3}){3}$ ]] || return 1
  # shellcheck disable=SC2086
  set -- $ip
  for o in "$@"; do (( o <= 255 )) || return 1; done
}

valid_cidr() {
  local ip="${1%/*}" mask="${1#*/}"
  if [[ "$1" == *:* ]]; then
    [[ "$1" =~ ^[0-9a-fA-F:]+(/[0-9]{1,3})?$ ]] || return 1
    [[ "$1" != */* ]] || (( mask <= 128 ))
    return
  fi
  valid_ipv4 "$ip" || return 1
  [[ "$1" != */* ]] || { [[ "$mask" =~ ^[0-9]{1,2}$ ]] && (( mask <= 32 )); }
}

# Devuelve en PW_ERRORS los motivos de rechazo (vacío si es válida).
check_password() {
  local pw="$1" user="${2:-}"
  PW_ERRORS=()
  (( ${#pw} >= 6 )) || PW_ERRORS+=("mínimo 6 caracteres")
  (( ${#pw} <= 256 )) || PW_ERRORS+=("máximo 256 caracteres")
  [[ "$pw" =~ [a-z] ]] || PW_ERRORS+=("una minúscula")
  [[ "$pw" =~ [A-Z] ]] || PW_ERRORS+=("una mayúscula")
  [[ "$pw" =~ [0-9] ]] || PW_ERRORS+=("un número")
  [[ "$pw" =~ [^A-Za-z0-9] ]] || PW_ERRORS+=("un símbolo")
  [[ "$pw" != *$'\n'* ]] || PW_ERRORS+=("sin saltos de línea")
  if [[ -n "$user" ]] && [[ "${pw,,}" == *"${user,,}"* ]]; then PW_ERRORS+=("no debe contener el usuario"); fi
  (( ${#PW_ERRORS[@]} == 0 ))
}

# ---------- Utilidades de archivos ----------

# Copia de seguridad con marca de tiempo antes de sobrescribir un archivo existente.
backup_file() {
  local f="$1"
  if [[ -e "$f" ]]; then
    local b
    b="${f}.bak-$(date +%Y%m%d%H%M%S)"
    cp -a "$f" "$b"
    log_raw "Respaldo: $f → $b"
    printf '%s' "$b"
  fi
}

# render plantilla destino KEY=VALUE...  (sustituye {{KEY}}; los valores son controlados por el instalador)
render() {
  local tpl="$1" dest="$2"; shift 2
  local content kv key val
  content="$(<"$tpl")"
  for kv in "$@"; do
    key="${kv%%=*}"; val="${kv#*=}"
    content="${content//\{\{${key}\}\}/${val}}"
  done
  if [[ "$content" == *"{{"*"}}"* ]]; then
    die "Plantilla $tpl con variables sin sustituir"
  fi
  printf '%s\n' "$content" >"$dest"
}

# Escribe un archivo solo si su contenido cambia (devuelve 0 si cambió).
install_if_changed() {
  local src="$1" dest="$2" mode="$3" owner="${4:-root:root}"
  if [[ -f "$dest" ]] && cmp -s "$src" "$dest"; then
    rm -f "$src"
    return 1
  fi
  [[ -f "$dest" ]] && backup_file "$dest" >/dev/null
  install -m "$mode" -o "${owner%%:*}" -g "${owner##*:}" "$src" "$dest"
  rm -f "$src"
  return 0
}

# Lee una clave de install.conf (formato KEY="valor").
conf_get() {
  local key="$1" v
  [[ -r "$DP_CONF" ]] || return 1
  v="$(sed -n "s/^${key}=\"\\(.*\\)\"$/\\1/p" "$DP_CONF" | tail -n1)"
  [[ -n "$v" ]] || return 1
  printf '%s' "$v"
}

conf_set() {
  local key="$1" val="$2" tmp
  [[ "$val" != *'"'* && "$val" != *$'\n'* ]] || die "Valor inválido para $key"
  mkdir -p "$DP_ETC"
  touch "$DP_CONF"
  tmp="$(mktemp)"
  grep -v "^${key}=" "$DP_CONF" >"$tmp" || true
  printf '%s="%s"\n' "$key" "$val" >>"$tmp"
  install -m 0640 -o root -g root "$tmp" "$DP_CONF"
  rm -f "$tmp"
}

require_root() {
  if [[ "${EUID}" -ne 0 ]]; then
    die "Este paso requiere privilegios de administrador. Ejecute con: sudo $0 $*"
  fi
}

# Comprueba que nginx acepta la configuración; si no, ejecuta el callback de reversión.
nginx_test_or() {
  local on_fail="$1" out
  if ! out="$(nginx -t 2>&1)"; then
    log_raw "nginx -t: $out"
    "$on_fail"
    die "La configuración de Nginx no es válida tras los cambios de DOGPANEL; se revirtieron. Detalle:\n$out"
  fi
}

# Versión semántica: ver_ge "20.11.0" "20.0.0"
ver_ge() { [[ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" == "$2" ]]; }
