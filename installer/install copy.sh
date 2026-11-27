#!/usr/bin/env bash
# =============================================================================
# DOGPANEL — instalador universal
#
#   sudo ./installer/install.sh            Instalación interactiva
#   ./installer/install.sh --check         Solo detección y compatibilidad (no modifica nada, no requiere root)
#   sudo ./installer/install.sh --help     Opciones
#
# Se ejecuta desde un paquete de versión descomprimido (dogpanel-<ver>/) o desde
# una copia del repositorio ya compilada (pnpm build). Nunca descarga y ejecuta
# scripts remotos; las únicas descargas posibles son paquetes de la distribución
# y, si hace falta, el binario oficial de Node.js verificado por SHA-256.
# =============================================================================
set -Eeuo pipefail
umask 022

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BUNDLE_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
TPL_DIR="${SCRIPT_DIR}/templates"

# shellcheck source=lib/common.sh
. "${SCRIPT_DIR}/lib/common.sh"
# shellcheck source=lib/detect.sh
. "${SCRIPT_DIR}/lib/detect.sh"
# shellcheck source=lib/packages.sh
. "${SCRIPT_DIR}/lib/packages.sh"
# shellcheck source=lib/configure.sh
. "${SCRIPT_DIR}/lib/configure.sh"

# ---------- Opciones ----------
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
OPT_FAIL2BAN=""
OPT_ALLOW_UNSUPPORTED=0
OPT_BUILD=0
OPT_NO_FIREWALL=0
OPT_PUBLIC_IP_LOOKUP=""
REGEN_CERT=0
MAX_UPLOAD_MB=50
INSTALLED_PACKAGES=()
EXTRA_SAN_IPS=()
PG_CREATED=0

usage() {
  cat <<EOF
DOGPANEL — instalador

Uso: sudo $0 [opciones]

  --check                      Solo detecta el sistema y muestra el plan (sin cambios, sin root).
  -y, --yes                    Modo desatendido (acepta valores por defecto; requiere --admin-password-file).
  --profile LITE|STANDARD|PERFORMANCE
  --port N                     Puerto HTTPS del panel (por defecto 8443).
  --api-port N                 Puerto interno (loopback) de la API (por defecto 3100).
  --access-ip IP               IP con la que se accederá al panel (por defecto: la IP privada principal).
  --allow lan|ssh|any|CIDR[,CIDR...]
                               Orígenes permitidos para el panel (por defecto: red local).
  --no-firewall                No modificar el firewall aunque esté activo.
  --admin-user NOMBRE          Usuario administrador (por defecto: admin).
  --admin-email EMAIL
  --admin-password-file RUTA   Lee la contraseña del administrador de un archivo (modo desatendido).
  --with-certbot / --without-certbot
  --with-fail2ban / --without-fail2ban
  --public-ip-lookup / --no-public-ip-lookup
                               Consultar (o no) la IP pública en api.ipify.org si no hay IP pública en las interfaces.
  --regen-cert                 Regenerar el certificado autofirmado.
  --build                      Compilar desde el código fuente si no hay artefactos (requiere Node ≥20 y pnpm).
  --allow-unsupported          Continuar en distribuciones no listadas (bajo su responsabilidad).
  -h, --help
EOF
}

while (( $# )); do
  case "$1" in
    --check) OPT_CHECK=1 ;;
    -y|--yes) DP_ASSUME_YES=1 ;;
    --profile) OPT_PROFILE="${2^^}"; shift ;;
    --port) OPT_PORT="$2"; shift ;;
    --api-port) OPT_API_PORT="$2"; shift ;;
    --access-ip) OPT_ACCESS_IP="$2"; shift ;;
    --allow) OPT_ALLOW="$2"; shift ;;
    --no-firewall) OPT_NO_FIREWALL=1 ;;
    --admin-user) OPT_ADMIN_USER="$2"; shift ;;
    --admin-email) OPT_ADMIN_EMAIL="$2"; shift ;;
    --admin-password-file) OPT_ADMIN_PW_FILE="$2"; shift ;;
    --with-certbot) OPT_CERTBOT=1 ;;
    --without-certbot) OPT_CERTBOT=0 ;;
    --with-fail2ban) OPT_FAIL2BAN=1 ;;
    --without-fail2ban) OPT_FAIL2BAN=0 ;;
    --public-ip-lookup) OPT_PUBLIC_IP_LOOKUP=1 ;;
    --no-public-ip-lookup) OPT_PUBLIC_IP_LOOKUP=0 ;;
    --regen-cert) REGEN_CERT=1 ;;
    --build) OPT_BUILD=1 ;;
    --allow-unsupported) OPT_ALLOW_UNSUPPORTED=1 ;;
    -h|--help) usage; exit 0 ;;
    *) usage; die "Opción desconocida: $1" ;;
  esac
  shift
done

# ---------- Manejo de errores y recuperación ----------
CURRENT_STEP="inicio"
on_error() {
  local code=$? line="${BASH_LINENO[0]:-?}"
  trap - ERR
  printf '\n'
  error "La instalación falló en el paso: ${C_BOLD}${CURRENT_STEP}${C_RESET} (línea ${line}, código ${code})."
  error "Registro completo: ${DP_LOG_FILE}"
  cat >&2 <<EOF

  Cómo recuperarse:
   • Corrija la causa indicada en el registro y vuelva a ejecutar este instalador:
     todos los pasos son idempotentes y la instalación se reanuda sin perder datos.
   • Para revertir lo instalado: sudo ${SCRIPT_DIR}/uninstall.sh
   • No se ha eliminado ninguna configuración preexistente; los archivos modificados
     tienen copia de seguridad *.bak-<fecha>.
EOF
  exit "$code"
}
trap on_error ERR

STEP_N=0
STEP_TOTAL=26
step() {
  STEP_N=$((STEP_N + 1))
  CURRENT_STEP="$*"
  printf '\n%s\n' "${C_BOLD}[${STEP_N}/${STEP_TOTAL}]${C_RESET} ${C_BOLD}$*${C_RESET}"
  log_raw "---- PASO ${STEP_N}/${STEP_TOTAL}: $*"
}

# ---------- Preguntas ----------

choose_profile() {
  if [[ -n "$OPT_PROFILE" ]]; then apply_profile "$OPT_PROFILE"; return; fi
  title "Perfil de instalación"
  cat <<EOF
  1) LITE         ~2 GB RAM  · servicios mínimos, bajo consumo, sin Docker
  2) STANDARD     ~4 GB RAM  · configuración equilibrada
  3) PERFORMANCE  ≥8 GB RAM  · más memoria para API/agente/PHP y componentes opcionales
EOF
  local def=2 ans
  case "$PROFILE_RECOMMENDED" in LITE) def=1 ;; STANDARD) def=2 ;; PERFORMANCE) def=3 ;; esac
  info "Recomendado según los recursos detectados (${HW_RAM_MB} MB RAM): ${C_BOLD}${PROFILE_RECOMMENDED}${C_RESET}"
  while true; do
    ask ans "Elija un perfil (1-3)" "$def"
    case "$ans" in 1) apply_profile LITE; break ;; 2) apply_profile STANDARD; break ;; 3) apply_profile PERFORMANCE; break ;; esac
  done
}

choose_ports() {
  local p prev_port
  prev_port="$(conf_get DP_PANEL_PORT 2>/dev/null || true)"
  PANEL_PORT="${OPT_PORT:-${prev_port:-8443}}"
  while true; do
    [[ -z "$OPT_PORT" ]] && ask PANEL_PORT "Puerto HTTPS del panel" "$PANEL_PORT"
    valid_port "$PANEL_PORT" || { warn "Puerto inválido"; OPT_PORT=""; continue; }
    (( PANEL_PORT >= 1024 )) || [[ "$PANEL_PORT" == 443 ]] || { warn "Use 443 o un puerto ≥1024"; OPT_PORT=""; continue; }
    if [[ "$PANEL_PORT" == 80 ]]; then warn "El puerto 80 está reservado para los sitios"; OPT_PORT=""; continue; fi
    if port_in_use "$PANEL_PORT" && [[ "$PANEL_PORT" != "$prev_port" ]]; then
      warn "El puerto ${PANEL_PORT} está en uso por: $(port_owner "$PANEL_PORT" || echo desconocido)"
      [[ -n "$OPT_PORT" || "$DP_ASSUME_YES" == 1 ]] && die "Elija otro puerto con --port"
      continue
    fi
    break
  done
  p="${OPT_API_PORT:-$(conf_get DP_API_PORT 2>/dev/null || echo 3100)}"
  valid_port "$p" || die "Puerto de API inválido"
  if [[ -z "$OPT_API_PORT" ]] && [[ "$p" != "$(conf_get DP_API_PORT 2>/dev/null || true)" ]]; then
    while port_in_use "$p"; do p=$((p + 1)); done
  fi
  API_PORT="$p"
}

choose_access() {
  title "Acceso por IP y HTTPS"
  if (( ${#NET_PUBLIC_IPS[@]} == 0 )); then
    local lookup="${OPT_PUBLIC_IP_LOOKUP}"
    if [[ -z "$lookup" ]]; then
      confirm "No hay IP pública en las interfaces (¿NAT?). ¿Consultar la IP pública en https://api.ipify.org?" n && lookup=1 || lookup=0
    fi
    if [[ "$lookup" == 1 ]]; then
      local pub
      pub="$(curl -fsS --max-time 6 --proto '=https' https://api.ipify.org 2>/dev/null || true)"
      if valid_ipv4 "$pub"; then
        NET_DETECTED_PUBLIC="$pub"
        info "IP pública externa: ${pub} (requiere redirección de puertos en su router para usarla)"
        EXTRA_SAN_IPS+=("$pub")
      fi
    fi
  fi
  local candidates=("${NET_PRIVATE_IPS[@]}" "${NET_PUBLIC_IPS[@]}")
  local def="${OPT_ACCESS_IP:-$(conf_get DP_ACCESS_IP 2>/dev/null || true)}"
  [[ -z "$def" ]] && def="${candidates[0]:-127.0.0.1}"
  if [[ -z "$OPT_ACCESS_IP" ]] && (( ${#candidates[@]} > 0 )); then
    info "Direcciones disponibles: ${candidates[*]}"
  fi
  while true; do
    ACCESS_IP="$def"
    [[ -z "$OPT_ACCESS_IP" ]] && ask ACCESS_IP "IP de acceso al panel (se incluirá en el certificado)" "$def"
    valid_ipv4 "$ACCESS_IP" && break
    warn "IP inválida"; OPT_ACCESS_IP=""
  done
  ACCESS_IP_URL="$ACCESS_IP"
  [[ " ${candidates[*]} " == *" ${ACCESS_IP} "* ]] || EXTRA_SAN_IPS+=("$ACCESS_IP")

  # Orígenes permitidos.
  local choice="${OPT_ALLOW}"
  if [[ -z "$choice" ]]; then
    title "¿Desde dónde se podrá acceder al panel?"
    local n=1 opts=()
    if (( ${#NET_LAN_CIDRS[@]} )); then echo "  ${n}) Solo red local: ${NET_LAN_CIDRS[*]}"; opts+=(lan); n=$((n+1)); fi
    if [[ -n "$NET_SSH_CLIENT_IP" ]]; then echo "  ${n}) Solo mi IP actual (sesión SSH): ${NET_SSH_CLIENT_IP}"; opts+=(ssh); n=$((n+1)); fi
    echo "  ${n}) IPs o redes concretas (CIDR)"; opts+=(custom); n=$((n+1))
    echo "  ${n}) Cualquier origen (público) — no recomendado"; opts+=(any)
    local ans
    while true; do
      ask ans "Opción" "1"
      [[ "$ans" =~ ^[0-9]+$ ]] && (( ans >= 1 && ans <= ${#opts[@]} )) && { choice="${opts[$((ans-1))]}"; break; }
    done
    if [[ "$choice" == custom ]]; then
      ask choice "CIDR separados por comas (ej. 192.168.1.0/24,203.0.113.7)" ""
    fi
    if [[ "$choice" == any ]]; then
      local typed
      ask typed "Escriba PUBLICO para confirmar el acceso desde cualquier IP" ""
      [[ "$typed" == "PUBLICO" ]] || die "Acceso público no confirmado. Vuelva a ejecutar y elija otra opción."
    fi
  fi
  case "$choice" in
    lan) (( ${#NET_LAN_CIDRS[@]} )) || die "No se detectó ninguna red local"; ALLOWED_SOURCES="${NET_LAN_CIDRS[*]}" ;;
    ssh) [[ -n "$NET_SSH_CLIENT_IP" ]] || die "No hay sesión SSH detectada"; ALLOWED_SOURCES="$NET_SSH_CLIENT_IP" ;;
    any) ALLOWED_SOURCES="any" ;;
    *)
      local s list=()
      IFS=',' read -r -a list <<<"$choice"
      ALLOWED_SOURCES=""
      for s in "${list[@]}"; do
        s="${s// /}"
        [[ -z "$s" ]] && continue
        valid_cidr "$s" || die "Origen inválido: $s"
        ALLOWED_SOURCES+="${ALLOWED_SOURCES:+ }${s}"
      done
      [[ -n "$ALLOWED_SOURCES" ]] || die "No se indicó ningún origen"
      ;;
  esac

  FW_SKIP="$OPT_NO_FIREWALL"
  if [[ "$FW_ACTIVE" == 1 && "$FW_SKIP" == 0 && ( "$FW_BACKEND" == ufw || "$FW_BACKEND" == firewalld ) ]]; then
    confirm "El firewall ${FW_BACKEND} está activo. ¿Añadir regla para TCP ${PANEL_PORT} desde ${ALLOWED_SOURCES}? (no se tocan otras reglas)" s || FW_SKIP=1
  fi
}

choose_optional() {
  local def_cb def_f2b
  case "$PROFILE" in LITE) def_cb=n; def_f2b=s ;; *) def_cb=s; def_f2b=s ;; esac
  OPT_CERTBOT="${OPT_CERTBOT:-$( confirm "¿Instalar certbot (certificados Let's Encrypt para los sitios)?" "$def_cb" && echo 1 || echo 0 )}"
  OPT_FAIL2BAN="${OPT_FAIL2BAN:-$( confirm "¿Instalar Fail2ban (protección contra fuerza bruta en SSH y en el login del panel)?" "$def_f2b" && echo 1 || echo 0 )}"
}

choose_admin() {
  ADMIN_NEEDED=1
  if [[ "$PREV_INSTALL" == 1 ]] && [[ "$(admin_count 2>/dev/null || echo 0)" =~ ^[1-9] ]]; then
    ADMIN_NEEDED=0
    info "Ya existe al menos un administrador; no se crea otro (use 'dogpanel create-admin' si lo necesita)."
    return
  fi
  title "Cuenta de administrador del panel"
  ADMIN_USER="${OPT_ADMIN_USER:-admin}"
  while true; do
    [[ -z "$OPT_ADMIN_USER" ]] && ask ADMIN_USER "Usuario administrador" "$ADMIN_USER"
    valid_panel_user "$ADMIN_USER" && break
    warn "Usuario inválido: 3-32 caracteres, empieza con letra; letras, números, . _ -"
    [[ -n "$OPT_ADMIN_USER" ]] && die "--admin-user inválido"
  done
  ADMIN_EMAIL="${OPT_ADMIN_EMAIL}"
  [[ -z "$ADMIN_EMAIL" && "$DP_ASSUME_YES" != 1 ]] && ask ADMIN_EMAIL "Email (opcional)" ""
  [[ -z "$ADMIN_EMAIL" ]] || valid_email "$ADMIN_EMAIL" || die "Email inválido"

  if [[ -n "$OPT_ADMIN_PW_FILE" ]]; then
    [[ -r "$OPT_ADMIN_PW_FILE" ]] || die "No se puede leer ${OPT_ADMIN_PW_FILE}"
    IFS= read -r ADMIN_PW <"$OPT_ADMIN_PW_FILE" || true
    check_password "$ADMIN_PW" "$ADMIN_USER" || die "La contraseña del archivo no cumple la política: ${PW_ERRORS[*]}"
    return
  fi
  [[ "$DP_ASSUME_YES" == 1 ]] && die "En modo desatendido indique --admin-password-file"
  info "Política: mínimo 12 caracteres, con mayúscula, minúscula, número y símbolo; sin contener el usuario."
  local pw2
  while true; do
    ask_secret ADMIN_PW "Contraseña"
    if ! check_password "$ADMIN_PW" "$ADMIN_USER"; then
      warn "Contraseña insegura. Falta: ${PW_ERRORS[*]}"
      continue
    fi
    ask_secret pw2 "Repita la contraseña"
    [[ "$ADMIN_PW" == "$pw2" ]] && break
    warn "Las contraseñas no coinciden"
  done
  unset pw2
}

print_plan() {
  plan_packages
  plan_node
  title "Resumen de la instalación"
  printf '  %-26s %s\n' "Versión:" "DOGPANEL ${DP_VERSION}"
  printf '  %-26s %s\n' "Perfil:" "${PROFILE} (API ${API_MEM_MB} MB máx · agente ${AGENT_MEM_MB} MB máx · PHP ${PHP_MAX_CHILDREN} procesos/sitio)"
  printf '  %-26s %s\n' "URL de acceso:" "${C_BOLD}https://${ACCESS_IP_URL}:${PANEL_PORT}${C_RESET}"
  printf '  %-26s %s\n' "Orígenes permitidos:" "${ALLOWED_SOURCES}"
  printf '  %-26s %s\n' "Puertos:" "${PANEL_PORT}/tcp (HTTPS panel) · 127.0.0.1:${API_PORT} (API interna) · 80/443 (sitios, Nginx)"
  printf '  %-26s %s\n' "Paquetes a instalar:" "${PLAN_PACKAGES[*]:-ninguno (ya instalados)}"
  printf '  %-26s %s\n' "Node.js:" "$( case "$NODE_SOURCE" in system) echo "del sistema (${NODE_BIN})";; private-existing) echo "privado existente";; *) echo "descarga oficial verificada → ${DP_PREFIX}/node (no altera el sistema)";; esac )"
  printf '  %-26s %s\n' "Firewall:" "$( if [[ "$FW_ACTIVE" != 1 ]]; then echo "${FW_BACKEND} inactivo → sin cambios"; elif [[ "$FW_SKIP" == 1 ]]; then echo "sin cambios (elegido)"; else echo "${FW_BACKEND}: añadir permiso TCP ${PANEL_PORT}"; fi )"
  printf '  %-26s %s\n' "Administrador:" "$( [[ "$ADMIN_NEEDED" == 1 ]] && echo "${ADMIN_USER}" || echo "(existente)")"
  title "Cambios que se realizarán en el sistema"
  cat <<EOF
  Directorios:   ${DP_PREFIX} · ${DP_ETC} · ${DP_STATE} · ${DP_LOGDIR}
                 ${DP_SITES} (sitios) · ${DP_BACKUPS} (backups, 0700)
  Usuario:       ${DP_USER} (sistema, sin shell) — ejecuta la API
  PostgreSQL:    rol y base de datos '${DP_USER}' (autenticación peer, sin contraseña)
  Servicios:     dogpanel-agent.service (root, solo acciones permitidas)
                 dogpanel-api.service (usuario ${DP_USER}, endurecido)
  Nginx:         ${DP_NGINX_PANEL} (nuevo) · ${DP_NGINX_SITES} (nuevo)
                 No se modifica nginx.conf ni ningún sitio existente; se valida con nginx -t.
  TLS:           certificado autofirmado en ${DP_ETC}/tls (SAN con las IPs del servidor)
  Otros:         ${DP_CLI} · /etc/logrotate.d/dogpanel · ${DP_LIBEXEC}/cron-wrapper
EOF
  [[ "$OPT_FAIL2BAN" == 1 ]] && echo "                 /etc/fail2ban/jail.d/dogpanel.conf (jail del login del panel)"
  [[ "$SELINUX_ENFORCING" == 1 ]] && echo "  SELinux:       booleano httpd_can_network_connect y contextos de archivos"
  return 0
}

# ---------- Programa principal ----------

main() {
  if [[ "$OPT_CHECK" == 1 ]]; then
    DP_LOG_FILE="/dev/null"
    banner
    detect_all
    print_detection
    title "Evaluación"
    local okc=1
    detect_systemd || { error "systemd no está disponible: DOGPANEL requiere systemd"; okc=0; }
    [[ "$OS_SUPPORT" != unsupported ]] || { error "$OS_SUPPORT_REASON"; okc=0; }
    [[ "$ARCH_SUPPORTED" == 1 ]] || { error "$ARCH_REASON"; okc=0; }
    (( HW_RAM_MB >= 900 )) || { error "Memoria insuficiente (${HW_RAM_MB} MB; mínimo 1 GB)"; okc=0; }
    info "Perfil recomendado: ${PROFILE_RECOMMENDED}"
    port_in_use 8443 && warn "El puerto 8443 está ocupado por $(port_owner 8443 || echo '?'); use --port"
    if ! have nginx && { [[ "$SVC_APACHE" == activo ]] || port_in_use 80; }; then
      error "Conflicto: Nginx no está instalado y el puerto 80 lo usa otro servicio (${SVC_APACHE/activo/Apache activo}). Libérelo antes de instalar."
      okc=0
    fi
    [[ "$SVC_DOCKER" == activo ]] && info "Docker está activo: DOGPANEL no lo usa ni lo modifica."
    if resolve_artifacts; then ok "Artefactos compilados presentes"; else warn "No hay artefactos compilados: genere el paquete con 'pnpm release' o use --build"; fi
    (( okc )) && ok "El sistema cumple los requisitos para instalar DOGPANEL" || error "El sistema NO cumple los requisitos"
    exit $(( okc ? 0 : 1 ))
  fi

  require_root "$@"
  cd /
  install -d -m 0771 "$DP_LOGDIR"
  DP_LOG_FILE="${DP_LOGDIR}/install.log"
  touch "$DP_LOG_FILE"; chmod 0640 "$DP_LOG_FILE"
  log_raw "======== Instalación iniciada (args: $*) ========"

  banner

  step "Verificar privilegios"
  ok "Ejecutando como root${SUDO_USER:+ (sudo desde ${SUDO_USER})}. Los servicios del panel NO se ejecutarán como root salvo el agente."

  step "Verificar compatibilidad"
  detect_all
  print_detection
  detect_systemd || die "systemd no está disponible. DOGPANEL requiere systemd (no se realizaron cambios)."
  [[ "$ARCH_SUPPORTED" == 1 ]] || die "Arquitectura no soportada: ${ARCH_REASON} (no se realizaron cambios)."
  [[ "$OS_FAMILY" != unknown && "$PKG_MANAGER" != unknown ]] || die "Distribución sin gestor de paquetes compatible (apt/dnf). No se realizaron cambios."
  if [[ "$OS_SUPPORT" == unsupported ]]; then
    if [[ "$OPT_ALLOW_UNSUPPORTED" == 1 ]]; then
      warn "${OS_SUPPORT_REASON}. Continuando por --allow-unsupported (sin garantías)."
    else
      die "${OS_SUPPORT_REASON}. No se realizaron cambios. (Use --allow-unsupported bajo su responsabilidad.)"
    fi
  fi
  ok "Sistema compatible (${OS_PRETTY}, ${ARCH})"

  step "Detectar instalaciones previas"
  case "$PREV_INSTALL" in
    1)
      warn "DOGPANEL ${PREV_VERSION} ya está instalado."
      info "Para actualizar use update.sh. Continuar aquí REPARA la instalación conservando datos, usuarios y configuración."
      confirm "¿Reparar/reinstalar conservando los datos?" n || { info "Sin cambios."; exit 0; }
      ;;
    2) warn "Se detectaron restos de una instalación incompleta: se reanudará." ;;
    *) ok "No hay instalaciones previas" ;;
  esac

  step "Verificar recursos"
  (( HW_RAM_MB >= 900 )) || die "Memoria insuficiente: ${HW_RAM_MB} MB (mínimo 1 GB)."
  (( HW_RAM_MB >= 1800 || HW_SWAP_MB >= 1024 )) || warn "Poca memoria y sin swap suficiente: se recomienda crear 1-2 GB de swap."
  (( ${HW_DISK_OPT_MB:-0} >= 1024 )) || die "Espacio insuficiente en /opt (${HW_DISK_OPT_MB} MB; mínimo 1 GB)."
  (( ${HW_DISK_VAR_MB:-0} >= 2048 )) || die "Espacio insuficiente en /var (${HW_DISK_VAR_MB} MB; mínimo 2 GB)."
  if [[ "$SVC_APACHE" == activo ]] && ! have nginx; then
    die "Apache está activo y Nginx no está instalado: instalar Nginx entraría en conflicto con los puertos 80/443. Migre o detenga Apache antes de instalar DOGPANEL."
  fi
  if ! have nginx && port_in_use 80; then
    die "El puerto 80 está ocupado por $(port_owner 80 || echo '?') y Nginx no está instalado. Libere el puerto antes de continuar."
  fi
  if ! resolve_artifacts; then
    if [[ "$OPT_BUILD" == 1 ]] || confirm "No hay artefactos compilados. ¿Compilar desde el código fuente ahora (requiere Node ≥20 y pnpm)?" n; then
      build_from_source
      resolve_artifacts || die "La compilación no produjo los artefactos esperados"
    else
      die "Faltan artefactos compilados. Genere el paquete con 'pnpm release' en su equipo y copie el .tar.gz al servidor."
    fi
  fi
  DP_VERSION="$(bundle_version)"
  [[ "$DP_VERSION" =~ ^[0-9A-Za-z.+-]+$ ]] || die "Versión del paquete inválida"
  ok "Recursos suficientes · paquete DOGPANEL ${DP_VERSION}"

  # ---- Configuración interactiva ----
  choose_profile
  choose_ports
  choose_access
  choose_optional
  choose_admin
  print_plan
  printf '\n'
  confirm "¿Aplicar estos cambios en el sistema?" s || { info "Instalación cancelada. No se realizaron cambios."; exit 0; }

  step "Instalar dependencias"
  local pkgs
  pkgs="$(pkgs_base) $(pkgs_nginx) $(pkgs_postgres)"
  [[ "$OPT_CERTBOT" == 1 ]] && pkgs+=" $(pkgs_certbot)"
  [[ "$OPT_FAIL2BAN" == 1 ]] && pkgs+=" $(pkgs_fail2ban)"
  # shellcheck disable=SC2086
  pkg_install $pkgs
  plan_node
  if [[ "$NODE_SOURCE" == "private-download" ]]; then install_private_node; else ok "Node.js $(node_version_of "$NODE_BIN") (${NODE_SOURCE})"; fi
  ok "Dependencias listas${INSTALLED_PACKAGES[*]:+ (instalados: ${INSTALLED_PACKAGES[*]})}"

  step "Crear estructura de directorios"
  getent group "$DP_USER" >/dev/null || run groupadd --system "$DP_USER"
  ensure_directories

  step "Crear usuario del sistema dedicado"
  ensure_system_user
  chown "$DP_USER":"$DP_USER" "$DP_STATE"

  step "Configurar PostgreSQL"
  ensure_postgres_running

  step "Crear base de datos"
  ensure_database

  step "Configurar variables de entorno y secretos"
  ensure_agent_key
  write_env_file

  step "Instalar frontend"
  install_release
  ok "Interfaz web en ${DP_PREFIX}/current/dist/web"

  step "Instalar API"
  [[ -f "${DP_PREFIX}/current/dist/api/api.mjs" ]] || die "Falta api.mjs"
  ok "API en ${DP_PREFIX}/current/dist/api (escucha solo en 127.0.0.1:${API_PORT})"

  step "Instalar agente"
  [[ -f "${DP_PREFIX}/current/dist/agent/agent.mjs" ]] || die "Falta agent.mjs"
  ok "Agente en ${DP_PREFIX}/current/dist/agent (socket Unix /run/dogpanel/agent.sock, 0660 root:${DP_USER})"

  step "Configurar servicios systemd"
  write_units

  step "Generar certificado TLS para acceso por IP"
  ensure_tls_cert

  step "Configurar Nginx"
  configure_nginx

  step "Configurar firewall"
  configure_firewall
  configure_selinux

  step "Configurar permisos"
  chown -R root:root "${DP_PREFIX}/releases"
  chmod 0640 "$DP_ENV" "${DP_ETC}/agent.key"
  chmod 0600 "${DP_ETC}/tls/panel.key"
  ok "Permisos aplicados (sin 777; secretos 0640/0600)"

  step "Configurar logs y utilidades"
  install_support_files
  [[ "$OPT_FAIL2BAN" == 1 ]] && configure_fail2ban

  step "Ejecutar migraciones"
  run_migrations

  step "Crear credenciales iniciales"
  if [[ "$ADMIN_NEEDED" == 1 ]]; then
    printf '%s\n%s\n%s\n' "$ADMIN_USER" "$ADMIN_PW" "$ADMIN_EMAIL" | dp_cli create-admin >>"$DP_LOG_FILE" 2>&1 \
      || die "No se pudo crear el administrador (ver $DP_LOG_FILE)"
    unset ADMIN_PW
    ok "Administrador '${ADMIN_USER}' creado (contraseña con hash scrypt; no se registró en ningún log)"
  else
    ok "Administrador existente conservado"
  fi

  step "Iniciar servicios"
  start_services
  ok "dogpanel-agent y dogpanel-api iniciados y habilitados al arranque"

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
  conf_set DP_FW_APPLIED "${FW_APPLIED:-}"
  conf_set DP_OS "${OS_ID} ${OS_VERSION}"
  conf_set DP_ARCH "$ARCH"
  conf_set DP_PG_INITIALIZED "$PG_CREATED"
  conf_set DP_PKGS_INSTALLED "${INSTALLED_PACKAGES[*]:-}"
  conf_set DP_INSTALLED_AT "$(conf_get DP_INSTALLED_AT 2>/dev/null || date -u +%FT%TZ)"
  conf_set DP_UPDATED_AT "$(date -u +%FT%TZ)"
  ok "Configuración de la instalación guardada en ${DP_CONF}"

  step "Verificar servicios"
  local s all_ok=1
  for s in dogpanel-agent dogpanel-api nginx postgresql; do
    if systemctl is-active --quiet "$s"; then ok "$s activo"; else error "$s NO está activo"; all_ok=0; fi
  done

  step "Pruebas de salud"
  if health_check; then
    ok "API, HTTPS en ${PANEL_PORT} e interfaz web responden correctamente"
  else
    all_ok=0
    error "Prueba de salud fallida (API=${HEALTH_API} HTTPS=${HEALTH_HTTPS} UI=${HEALTH_UI}). Revise: journalctl -u dogpanel-api -u dogpanel-agent"
  fi

  step "Resultado"
  print_result "$all_ok"
  trap - ERR
  (( all_ok )) || exit 1
}

build_from_source() {
  have node || die "Node.js no está instalado; no se puede compilar"
  ver_ge "$(node -v | sed 's/^v//')" "$NODE_MIN" || die "Se necesita Node.js ≥ ${NODE_MIN} para compilar"
  have pnpm || die "pnpm no está instalado; compile en su equipo con 'pnpm release'"
  local builder="${SUDO_USER:-}"
  [[ -n "$builder" && "$builder" != root ]] || die "Ejecute con sudo desde un usuario normal: la compilación no se realiza como root"
  info "Compilando como ${builder} (sin privilegios)…"
  runuser -u "$builder" -- bash -c 'cd "$1" && pnpm install --frozen-lockfile && pnpm build' _ "$BUNDLE_DIR" >>"$DP_LOG_FILE" 2>&1 \
    || die "La compilación falló (ver $DP_LOG_FILE)"
  ok "Compilación completada"
}

print_result() {
  local good="$1" ips
  ips="${NET_PRIVATE_IPS[*]:-—}"
  printf '\n'
  if [[ "$good" == 1 ]]; then
    printf '%s\n' "${C_GREEN}${C_BOLD}  ✔ INSTALACIÓN COMPLETADA${C_RESET}"
  else
    printf '%s\n' "${C_RED}${C_BOLD}  ✖ INSTALACIÓN COMPLETADA CON ERRORES — revise los avisos anteriores${C_RESET}"
  fi
  cat <<EOF

  ${C_BOLD}Acceso${C_RESET}
    URL:                 ${C_BOLD}https://${ACCESS_IP_URL}:${PANEL_PORT}${C_RESET}
    IP local:            ${ips}
    IP pública:          ${NET_PUBLIC_IPS[*]:-${NET_DETECTED_PUBLIC:-no detectada}}
    Puerto HTTPS:        ${PANEL_PORT}
    Orígenes permitidos: ${ALLOWED_SOURCES}
    Administrador:       ${ADMIN_USER:-(existente)}

  ${C_BOLD}Certificado${C_RESET}
    Estado:              autofirmado (el navegador mostrará una advertencia hasta que confíe en él)
    Certificado:         ${DP_ETC}/tls/panel.crt
    Clave privada:       ${DP_ETC}/tls/panel.key (0600 root)
    Huella SHA-256:      $(openssl x509 -in "${DP_ETC}/tls/panel.crt" -noout -fingerprint -sha256 2>/dev/null | cut -d= -f2)
    Confiar en él:       copie panel.crt a su equipo e impórtelo como certificado de confianza
                         (ver ${DP_PREFIX}/current/docs/INSTALLATION.md#certificado)

  ${C_BOLD}Desde otro equipo de la red${C_RESET}
    1. Abra https://${ACCESS_IP_URL}:${PANEL_PORT} (el equipo debe estar en: ${ALLOWED_SOURCES}).
    2. Verifique que la huella SHA-256 coincide con la mostrada arriba y acepte/importe el certificado.
    3. Si no conecta, revise el firewall del servidor y del router (puerto TCP ${PANEL_PORT}).

  ${C_BOLD}Servicios${C_RESET}
    dogpanel-agent  $(systemctl is-active dogpanel-agent 2>/dev/null || true)     dogpanel-api  $(systemctl is-active dogpanel-api 2>/dev/null || true)
    nginx           $(systemctl is-active nginx 2>/dev/null || true)     postgresql    $(systemctl is-active postgresql 2>/dev/null || true)

  ${C_BOLD}Ubicaciones${C_RESET}
    Programa:        ${DP_PREFIX}/current  ·  Configuración: ${DP_ETC}
    Logs:            ${DP_LOGDIR} · journalctl -u dogpanel-api -u dogpanel-agent
    Sitios:          ${DP_SITES}  ·  Backups: ${DP_BACKUPS}

  ${C_BOLD}Comandos útiles${C_RESET}
    sudo dogpanel status | doctor | logs api | url
    sudo dogpanel start | stop | restart
    sudo dogpanel reset-password <usuario>
    Actualizar:     sudo ./installer/update.sh   (desde el nuevo paquete descomprimido)
    Desinstalar:    sudo dogpanel uninstall
EOF
}

main "$@"
