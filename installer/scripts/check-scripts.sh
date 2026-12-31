#!/usr/bin/env bash
# Verificación estática de los scripts del instalador (sintaxis + ShellCheck).
set -euo pipefail
cd "$(dirname "$0")/../.."
files=(installer/install.sh installer/update.sh installer/self-update.sh installer/recover.sh installer/uninstall.sh installer/component.sh installer/lib/*.sh installer/templates/*.sh installer/scripts/*.sh)
for f in "${files[@]}"; do bash -n "$f"; done
echo "Sintaxis bash: OK (${#files[@]} archivos)"
SC="$(command -v shellcheck || echo .dev/bin/shellcheck)"
[[ -x "$SC" ]] || { echo "ShellCheck no encontrado: instálelo (apt install shellcheck) o colóquelo en .dev/bin/"; exit 1; }
"$SC" -x -S warning -e SC1091 -P installer -P installer/lib "${files[@]}"
echo "ShellCheck: OK"
