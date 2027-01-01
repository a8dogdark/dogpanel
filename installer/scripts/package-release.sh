#!/usr/bin/env bash
# Genera el paquete de versión instalable: release/dogpanel-<versión>.tar.gz (+ .sha256)
# Contiene artefactos compilados (sin node_modules): el servidor no necesita pnpm ni compilar.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
VERSION="$(node -p "require('./package.json').version")"
NAME="dogpanel-${VERSION}"
OUT="${ROOT}/release"
STAGE="${OUT}/${NAME}"

echo "› Compilando DOGPANEL ${VERSION}…"
pnpm build >/dev/null

rm -rf "$STAGE" "${OUT}/${NAME}.tar.gz" "${OUT}/${NAME}.tar.gz.sha256"
mkdir -p "$STAGE/dist" "$STAGE/database"
cp -a apps/api/dist "$STAGE/dist/api"
cp -a apps/agent/dist "$STAGE/dist/agent"
cp -a apps/web/dist "$STAGE/dist/web"
rm -f "$STAGE"/dist/*/*.map
cp -a database/migrations "$STAGE/database/"
cp -a installer "$STAGE/installer"
rm -rf "$STAGE/installer/scripts/package-release.sh" "$STAGE/installer/scripts/publish-metadata.sh" "$STAGE/installer/scripts/release-metadata.mjs" \
  "$STAGE/installer/scripts/release-notes.mjs"
# Copias sueltas del explorador de archivos («install copy.sh»): no son parte del programa.
find "$STAGE/installer" -type f -name '* copy*' -delete
cp -a docs "$STAGE/docs"
cp README.md LICENSE .env.example "$STAGE/"
printf '%s\n' "$VERSION" >"$STAGE/VERSION"
find "$STAGE" -type d -exec chmod 0755 {} +
find "$STAGE" -type f -exec chmod 0644 {} +
chmod 0755 "$STAGE"/installer/*.sh "$STAGE"/installer/scripts/*.sh "$STAGE"/installer/templates/*.sh

tar --owner=0 --group=0 --numeric-owner -C "$OUT" -czf "${OUT}/${NAME}.tar.gz" "$NAME"
(cd "$OUT" && sha256sum "${NAME}.tar.gz" >"${NAME}.tar.gz.sha256")
rm -rf "$STAGE"
node installer/scripts/release-metadata.mjs "$ROOT" "${OUT}/${NAME}.tar.gz"
echo "✔ ${OUT}/${NAME}.tar.gz"
echo "✔ ${OUT}/release.json (todavía no publicado)"
cat "${OUT}/${NAME}.tar.gz.sha256"
