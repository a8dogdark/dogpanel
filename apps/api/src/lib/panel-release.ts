import { readFileSync } from 'node:fs';
import os from 'node:os';
import { RELEASE_METADATA_URL, releaseManifestSchema, type HostFacts, type ReleaseManifest } from '@dogpanel/shared';
import type { Db } from '../db.js';

const MAX_BYTES = 512 * 1024;
export const CHECK_EVERY_MS = 3600_000;

export function parseManifest(text: string): ReleaseManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error('Los metadatos publicados no son JSON válido');
  }
  const r = releaseManifestSchema.safeParse(raw);
  if (!r.success) throw new Error(`Metadatos no válidos: ${r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).slice(0, 5).join('; ')}`);
  return r.data;
}

export function hostFacts(osRelease?: string): HostFacts {
  let text = osRelease;
  if (text === undefined) {
    try {
      text = readFileSync('/etc/os-release', 'utf8');
    } catch {
      text = '';
    }
  }
  const get = (k: string) => new RegExp(`^${k}="?([^"\\n]*)"?$`, 'm').exec(text)?.[1] ?? '';
  return { node: process.versions.node, distro: get('ID'), distroVersion: get('VERSION_ID') || '0', arch: os.machine() };
}

export interface ReleaseCache {
  checkedAt: string | null;
  manifest: ReleaseManifest | null;
  error: string | null;
}

export async function readRelease(db: Db): Promise<ReleaseCache> {
  const row = (await db.query<{ checked_at: Date; manifest: unknown; error: string | null }>('SELECT checked_at, manifest, error FROM panel_release')).rows[0];
  if (!row) return { checkedAt: null, manifest: null, error: null };
  const parsed = releaseManifestSchema.safeParse(row.manifest);
  return { checkedAt: new Date(row.checked_at).toISOString(), manifest: parsed.success ? parsed.data : null, error: row.error };
}

const inFlight = new WeakMap<Db, Promise<ReleaseCache>>();

/** Varias sesiones pidiéndolo a la vez comparten una única consulta a GitHub. */
export function checkRelease(db: Db, fetcher: typeof fetch = fetch): Promise<ReleaseCache> {
  let current = inFlight.get(db);
  if (!current) {
    current = queryRelease(db, fetcher).finally(() => inFlight.delete(db));
    inFlight.set(db, current);
  }
  return current;
}

/** Consulta la fuente oficial y guarda el resultado. Un fallo no borra lo último conocido. */
async function queryRelease(db: Db, fetcher: typeof fetch): Promise<ReleaseCache> {
  let manifest: ReleaseManifest | null = null;
  let error: string | null = null;
  try {
    const res = await fetcher(RELEASE_METADATA_URL, { signal: AbortSignal.timeout(15_000), headers: { 'cache-control': 'no-cache' } });
    // 404: todavía no se ha publicado ninguna versión.
    if (res.status !== 404) {
      if (res.status === 403 || res.status === 429) throw new Error('GitHub ha limitado las consultas; se volverá a intentar en una hora');
      if (!res.ok) throw new Error(`GitHub respondió ${res.status}`);
      const text = await res.text();
      if (text.length > MAX_BYTES) throw new Error('Metadatos demasiado grandes');
      manifest = parseManifest(text);
    }
  } catch (e) {
    error = (e instanceof Error ? e.message : String(e)).slice(0, 500);
    manifest = (await readRelease(db)).manifest;
  }
  await db.query(
    `INSERT INTO panel_release (id, checked_at, manifest, error) VALUES (true, now(), $1::jsonb, $2)
     ON CONFLICT (id) DO UPDATE SET checked_at = now(), manifest = EXCLUDED.manifest, error = EXCLUDED.error`,
    [manifest ? JSON.stringify(manifest) : null, error],
  );
  return readRelease(db);
}
