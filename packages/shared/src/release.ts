import { z } from 'zod';

/**
 * Versiones de DOGPANEL publicadas. `release.json` (rama main del repositorio oficial) es la única
 * fuente de metadatos; el paquete es un archivo de una release de GitHub.
 */
export const RELEASE_REPO = 'a8dogdark/dogpanel';
export const RELEASE_METADATA_URL = `https://raw.githubusercontent.com/${RELEASE_REPO}/main/release.json`;
export const releasePackageUrl = (version: string) => `https://github.com/${RELEASE_REPO}/releases/download/v${version}/dogpanel-${version}.tar.gz`;

export const semverSchema = z.string().regex(/^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/, 'Versión MAJOR.MINOR.PATCH inválida');

/** <0 si a es anterior a b, 0 si son iguales, >0 si es posterior. */
export function compareSemver(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] ?? 0) !== (y[i] ?? 0)) return (x[i] ?? 0) - (y[i] ?? 0);
  return 0;
}

const osVersion = z.string().regex(/^\d{1,3}(\.\d{1,3}){0,2}$/);

export const releaseManifestSchema = z
  .object({
    schema: z.literal(1),
    name: z.literal('DOGPANEL'),
    id: z.literal('dogpanel'),
    version: semverSchema,
    minimumVersion: semverSchema,
    publishedAt: z.string().datetime(),
    description: z.string().min(1).max(2000),
    changelog: z.array(z.object({ version: semverSchema, date: z.string().max(30), changes: z.array(z.string().max(500)).max(200) }).strict()).max(50),
    package: z.object({ url: z.string().max(300), sha256: z.string().regex(/^[a-f0-9]{64}$/), size: z.number().int().positive().max(300 * 1024 * 1024) }).strict(),
    requirements: z
      .object({
        node: semverSchema,
        distros: z.record(z.string().regex(/^[a-z]{1,20}$/), osVersion),
        architectures: z.array(z.string().regex(/^[a-z0-9_]{1,20}$/)).min(1).max(10),
      })
      .strict(),
    compatibility: z.object({ notes: z.string().max(2000) }).strict(),
  })
  .strict()
  // Nunca se descarga de otro sitio: la URL solo puede ser la de la release oficial de esa versión.
  .refine((m) => m.package.url === releasePackageUrl(m.version), { message: 'La URL del paquete no es la oficial', path: ['package', 'url'] })
  .refine((m) => compareSemver(m.minimumVersion, m.version) <= 0, { message: 'La versión mínima es posterior a la publicada', path: ['minimumVersion'] });

export type ReleaseManifest = z.output<typeof releaseManifestSchema>;

export interface HostFacts {
  node: string;
  distro: string;
  distroVersion: string;
  /** Como `uname -m`. */
  arch: string;
}

export type ReleaseState = 'current' | 'available' | 'incompatible';

export function evaluateRelease(m: ReleaseManifest, installed: string, host: HostFacts): { state: ReleaseState; reasons: string[] } {
  if (!semverSchema.safeParse(installed).success) return { state: 'incompatible', reasons: [`La versión instalada (${installed}) no es reconocible`] };
  // Nunca se ofrece la misma versión ni una anterior.
  if (compareSemver(m.version, installed) <= 0) return { state: 'current', reasons: [] };
  const reasons: string[] = [];
  if (compareSemver(installed, m.minimumVersion) < 0) reasons.push(`Requiere tener al menos la versión ${m.minimumVersion}`);
  const node = host.node.replace(/^v/, '');
  if (compareSemver(node, m.requirements.node) < 0) reasons.push(`Requiere Node.js ${m.requirements.node} o posterior (hay ${node})`);
  const min = m.requirements.distros[host.distro];
  if (!min) reasons.push(`Distribución no compatible: ${host.distro || 'desconocida'}`);
  else if (compareSemver(host.distroVersion, min) < 0) reasons.push(`Requiere ${host.distro} ${min} o posterior`);
  if (!m.requirements.architectures.includes(host.arch)) reasons.push(`Arquitectura no compatible: ${host.arch}`);
  return { state: reasons.length ? 'incompatible' : 'available', reasons };
}

export type PanelUpdateState = 'running' | 'succeeded' | 'failed' | 'rolled_back' | 'rollback_failed';

/** Operación de actualización del panel, tal como la anota `installer/self-update.sh`. */
export interface PanelOperation {
  state: PanelUpdateState;
  stage: string;
  from: string;
  to: string;
  actor: string;
  startedAt: string;
  finishedAt: string | null;
  error: string | null;
  backup: string | null;
}

export interface PanelAgentStatus {
  operation: PanelOperation | null;
  history: PanelOperation[];
  log: string[];
}

export interface PanelUpdateDTO extends PanelAgentStatus {
  installed: string;
  latest: ReleaseManifest | null;
  checkedAt: string | null;
  checkError: string | null;
  /** 'unknown' = todavía no se ha comprobado o no hay ninguna versión publicada. */
  state: ReleaseState | 'unknown';
  reasons: string[];
}
