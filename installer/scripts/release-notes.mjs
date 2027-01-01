#!/usr/bin/env node
// Notas de la GitHub Release a partir de release.json (que sale de CHANGELOG.md).
// Uso: node installer/scripts/release-notes.mjs release/release.json
import { readFileSync } from 'node:fs';

const m = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const file = `dogpanel-${m.version}.tar.gz`;
const changes = m.changelog.find((c) => c.version === m.version)?.changes ?? [];

console.log(`${m.description}

## Cambios

${changes.map((c) => `- ${c}`).join('\n')}

## Instalar desde este paquete (como root)

\`\`\`bash
curl -fLO ${m.package.url}
echo "${m.package.sha256}  ${file}" | sha256sum -c
tar -xzf ${file}
bash dogpanel-${m.version}/installer/install.sh
\`\`\`

Un panel ya instalado se actualiza desde **Actualizar DOGPANEL** (versión mínima de partida: ${m.minimumVersion}).

SHA-256: \`${m.package.sha256}\``);
