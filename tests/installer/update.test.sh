#!/usr/bin/env bash
# Limpieza del instalador, validación del paquete, entorno y rollback. No requiere root.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
export NO_COLOR=1
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT

PASS=0; FAIL=0
t() { local name="$1"; shift; if "$@"; then PASS=$((PASS+1)); else FAIL=$((FAIL+1)); echo "FALLO: $name"; fi; }
nt() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then FAIL=$((FAIL+1)); echo "FALLO (debía fallar): $name"; else PASS=$((PASS+1)); fi; }

# ---------- install.sh suelto: se descarga el proyecto y después no queda nada ----------
mkdir -p "$work/bin" "$work/src/dogpanel-main" "$work/home"
cp -a "$ROOT/installer" "$work/src/dogpanel-main/"
tar -czf "$work/main.pkg" -C "$work/src" dogpanel-main
cat >"$work/bin/curl" <<X
#!/usr/bin/env bash
out=""; url=""
while ((\$#)); do case \$1 in -o) out=\$2; shift;; https://*) url=\$1;; esac; shift; done
[[ "\$url" != *.sha256 ]] || exit 22
[[ -z "\${FAIL_DOWNLOAD:-}" ]] || exit 22
cp "$work/main.pkg" "\$out"
X
printf '#!/bin/sh\nexit 1\n' >"$work/bin/unzip"
chmod +x "$work/bin/"*
# La prueba no es root: se sustituye solo la comprobación de identidad. Nada llega a instalarse.
standalone() {
  sed -e 's/"${EUID}" -ne 0/0 -ne 0/' -e 's/"$EUID" -eq 0/0 -eq 0/' "$ROOT/installer/install.sh" >"$work/home/install.sh"
  echo propio >"$work/home/otro.txt"
}
leftovers() { find /var/tmp -maxdepth 1 -user "$(id -un)" \( -name 'dogpanel-install.*' -o -name 'dogpanel-tmp.*' \) | wc -l; }
run_installer() { (cd "$work/home" && PATH="$work/bin:$PATH" DP_LOG_FILE=/dev/null timeout 60 bash install.sh "$@" >/dev/null 2>&1 </dev/null); }
before="$(leftovers)"

standalone; FAIL_DOWNLOAD=1 nt "descarga fallida" run_installer --opcion-inexistente
t "tras un fallo se borra install.sh" test ! -e "$work/home/install.sh"
standalone; nt "error posterior a la descarga" run_installer --opcion-inexistente
t "install.sh borrado" test ! -e "$work/home/install.sh"
t "no quedan descargas ni temporales" test "$(leftovers)" = "$before"
t "los archivos ajenos se conservan" test -f "$work/home/otro.txt"
standalone; run_installer --help
t "--help no borra el instalador" test -f "$work/home/install.sh"

# ---------- Validación del paquete ----------
pkg() { # pkg nombre [preparación]
  rm -rf "$work/p"; local d="$work/p/dogpanel-1.1.0"
  mkdir -p "$d/installer/lib" "$d/dist/api" "$d/dist/agent" "$d/dist/web" "$d/database"
  touch "$d/VERSION" "$d/installer/update.sh" "$d/installer/lib/recovery.sh" "$d/dist/api/api.mjs" "$d/dist/api/cli.mjs" "$d/dist/agent/agent.mjs" "$d/dist/web/index.html"
  ( cd "$d" && eval "${2:-:}" )
  tar -czf "$work/$1.tar.gz" -C "$work/p" .  --transform 's#^\./##' 2>/dev/null
}
validate() { bash -c '. "$1/installer/self-update.sh"; validate_package "$2" 1.1.0' _ "$ROOT" "$work/$1.tar.gz"; }
pkg_clean() { rm -rf "$work/p/x"; (cd "$work/p" && tar -czf "$work/$1.tar.gz" dogpanel-1.1.0); }
pkg ok; pkg_clean ok; t "paquete correcto" validate ok
pkg link 'ln -s /etc/shadow dist/enlace'; pkg_clean link; nt "con un enlace simbólico" validate link
pkg extra 'touch postinstall.sh'; pkg_clean extra; nt "con un archivo inesperado" validate extra
pkg missing 'rm dist/api/api.mjs'; pkg_clean missing; nt "incompleto" validate missing
head -c 60 "$work/ok.tar.gz" >"$work/cut.tar.gz"; nt "truncado" validate cut

# ---------- Entorno: se conserva lo personalizado ----------
printf 'DOGPANEL_VERSION=1.0.0\nDOGPANEL_SESSION_TTL_HOURS=48\nMI_VARIABLE=a&b\n' >"$work/old.env"
printf 'DOGPANEL_VERSION=1.1.0\nDOGPANEL_SESSION_TTL_HOURS=12\n' >"$work/new.env"
bash -c '. "$1/installer/lib/common.sh"; . "$1/installer/lib/configure.sh"; preserve_env_settings "$2" "$3"' _ "$ROOT" "$work/old.env" "$work/new.env"
t "entorno fusionado" test "$(cat "$work/new.env")" = $'DOGPANEL_VERSION=1.1.0\nDOGPANEL_SESSION_TTL_HOURS=48\nMI_VARIABLE=a&b'

# ---------- El rollback salta con «die», no solo con ERR; la red de seguridad se arma y se retira ----------
mkdir -p "$work/units" "$work/copia"
rollback_case() { # código de salida, armado(0|1), extra
  bash -c '
    set -Eeuo pipefail; export DP_LOG_FILE=/dev/null
    . "$1/installer/lib/common.sh"; . "$1/installer/lib/recovery.sh"
    SCRIPT_DIR="$1/installer"; DP_SU_DIR="$4/su"; DP_PENDING="$4/su/pending"; DP_UNIT_DIR="$4/units"
    API_PORT=3100; PANEL_PORT=8443
    run() { :; }; run_quiet() { :; }
    restore_panel() { echo "RESTORE $1"; }
    trap "rollback_on_exit \$?" EXIT
    [[ "$3" != 1 ]] || rollback_arm "$4/copia"
    eval "$5"
    (( $2 == 0 )) || die "fallo"' _ "$ROOT" "$1" "$2" "$work" "${3:-:}" 2>/dev/null
}
t "die revierte" grep -q "RESTORE $work/copia" <<<"$(rollback_case 1 1)"
t "tras revertir no queda nada pendiente" test ! -e "$work/su/pending" -a ! -e "$work/units/dogpanel-recover.service"
nt "sin error no revierte" grep -q RESTORE <<<"$(rollback_case 0 1)"
nt "sin respaldo no revierte" grep -q RESTORE <<<"$(rollback_case 1 0)"
rm -rf "$work/su" "$work/units"/*
t "armado: marca pendiente y unidad de arranque" grep -q LISTO <<<"$(rollback_case 0 1 'test -s "$DP_PENDING" && grep -q recover.sh "$DP_UNIT_DIR/dogpanel-recover.service" && echo LISTO')"
t "la copia incluye lo necesario para recuperar" test -f "$work/copia/installer/recover.sh" -a -f "$work/copia/installer/lib/recovery.sh" -a -s "$work/copia/recover.env"
rollback_case 0 1 rollback_disarm >/dev/null
t "confirmada: se retira la red" test ! -e "$work/su/pending" -a ! -e "$work/units/dogpanel-recover.service"

# ---------- Al actualizar, el acceso nunca se abre más ----------
access() { # contenido de nginx ('' = sin archivo), DP_ALLOWED ('' = sin dato)
  rm -f "$work/panel.conf" "$work/install.conf"
  [[ -z "$1" ]] || printf '%b' "$1" >"$work/panel.conf"
  [[ -z "$2" ]] || printf 'DP_ALLOWED="%s"\n' "$2" >"$work/install.conf"
  bash -c '. "$1/installer/lib/common.sh"; . "$1/installer/lib/configure.sh"; DP_NGINX_PANEL="$2/panel.conf"; DP_CONF="$2/install.conf"; current_allowed_sources || echo NADA' _ "$ROOT" "$work"
}
closed='    allow 10.0.0.0/8;\n    allow 127.0.0.1;\n    allow ::1;\n    deny all;\n'
t "manda la restricción de Nginx" test "$(access "$closed" any)" = 10.0.0.0/8
t "sin restricción en Nginx, lo guardado" test "$(access '# abierto\n' 192.0.2.7)" = 192.0.2.7
t "sin dato guardado y Nginx abierto" test "$(access '# abierto\n' '')" = any
t "sin información no se inventa" test "$(access '' '')" = NADA
t "solo local sigue siendo solo local" test "$(access '    allow 127.0.0.1;\n    deny all;\n' any)" = 127.0.0.1

echo "Actualizador: ${PASS} pruebas correctas, ${FAIL} fallidas"
(( FAIL == 0 ))
