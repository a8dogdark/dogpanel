#!/usr/bin/env bash
# Segundo y último paso de publicación: comprueba que el paquete YA está en GitHub y coincide, y solo
# entonces copia release/release.json a ./release.json. No hace commit ni push.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
NEW="release/release.json"
die() { echo "ERROR: $*" >&2; exit 1; }
[[ -f "$NEW" ]] || die "Falta ${NEW}: ejecute antes pnpm release"

field() { node -e 'const m = require(process.argv[1]); console.log(process.argv[2].split(".").reduce((o, k) => o[k], m))' "${ROOT}/$1" "$2"; }
version="$(field "$NEW" version)"
url="$(field "$NEW" package.url)"
if [[ -f release.json ]]; then
  published="$(field release.json version)"
  [[ "$published" != "$version" && "$(printf '%s\n%s\n' "$published" "$version" | sort -V | tail -n1)" == "$version" ]] ||
    die "La versión ${version} no es posterior a la ya publicada (${published})"
fi

[[ "$version" == "$(node -p 'require("./package.json").version')" ]] || die "release/release.json es de otra versión: repita pnpm release"
tmp="$(mktemp)"
trap 'rm -f -- "$tmp"' EXIT
curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' --max-time 900 -o "$tmp" "$url" ||
  die "El paquete todavía no está disponible en ${url}. Cree la release v${version} y súbalo."
[[ "$(sha256sum "$tmp" | awk '{print $1}')" == "$(field "$NEW" package.sha256)" ]] ||
  die "El paquete publicado no coincide con el generado (SHA-256). Vuelva a subir release/dogpanel-${version}.tar.gz."
# El contenido debe superar la misma validación que hará cada servidor.
DP_LOG_FILE=/dev/null bash -c '. installer/self-update.sh; validate_package "$1" "$2"' _ "$tmp" "$version" ||
  die "El paquete publicado no supera la validación."
[[ "$(tar -xzOf "$tmp" "dogpanel-${version}/VERSION" | tr -d '[:space:]')" == "$version" ]] ||
  die "El paquete publicado contiene otra versión."
cp "$NEW" release.json
echo "✔ release.json actualizado a ${version}. Haga commit y push de release.json a main para anunciarla."
