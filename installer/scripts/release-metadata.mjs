#!/usr/bin/env node
// Genera release/release.json a partir de package.json, CHANGELOG.md y el paquete recién creado.
// Uso: node installer/scripts/release-metadata.mjs <raíz del proyecto> <paquete.tar.gz>
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [root, archive] = process.argv.slice(2);
const fail = (m) => {
  console.error(`ERROR: ${m}`);
  process.exit(1);
};
const read = (f) => readFileSync(path.join(root, f), 'utf8');
const pkg = JSON.parse(read('package.json'));
const version = pkg.version;
if (!/^\d+\.\d+\.\d+$/.test(version)) fail(`La versión de package.json no es MAJOR.MINOR.PATCH: ${version}`);
if (!read('packages/shared/src/index.ts').includes(`DOGPANEL_VERSION = '${version}'`)) {
  fail(`DOGPANEL_VERSION en packages/shared/src/index.ts no coincide con ${version}`);
}

const changelog = [];
for (const block of read('CHANGELOG.md').split(/^## /m).slice(1)) {
  const [head, ...lines] = block.split('\n');
  const m = /^(\d+\.\d+\.\d+) - (\d{4}-\d{2}-\d{2})\s*$/.exec(head);
  if (!m) continue;
  changelog.push({
    version: m[1],
    date: m[2],
    changes: lines.filter((l) => l.startsWith('- ')).map((l) => l.slice(2).trim()),
    description: lines.filter((l) => l.trim() && !l.startsWith('- ')).join(' ').trim(),
  });
}
const current = changelog[0];
if (!current || current.version !== version) fail(`La primera entrada de CHANGELOG.md debe ser «## ${version} - AAAA-MM-DD»`);
if (!current.description || !current.changes.length) fail('La entrada del changelog necesita descripción y al menos un cambio');

const data = readFileSync(archive);
const node = /^NODE_MIN="([\d.]+)"/m.exec(read('installer/lib/packages.sh'))?.[1];
const manifest = {
  schema: 1,
  name: 'DOGPANEL',
  id: pkg.name,
  version,
  minimumVersion: pkg.dogpanel?.minimumVersion ?? '1.0.0',
  publishedAt: new Date().toISOString(),
  description: current.description,
  changelog: changelog.slice(0, 20).map(({ version: v, date, changes }) => ({ version: v, date, changes })),
  package: {
    url: `https://github.com/a8dogdark/dogpanel/releases/download/v${version}/dogpanel-${version}.tar.gz`,
    sha256: createHash('sha256').update(data).digest('hex'),
    size: statSync(archive).size,
  },
  requirements: {
    node,
    distros: { ubuntu: '22.04', debian: '11', raspbian: '11', almalinux: '8', fedora: '39' },
    architectures: ['x86_64', 'aarch64', 'armv7l'],
  },
  compatibility: { notes: pkg.dogpanel?.compatibilityNotes ?? '' },
};
writeFileSync(path.join(root, 'release', 'release.json'), `${JSON.stringify(manifest, null, 2)}\n`);
