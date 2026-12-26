import net from 'node:net';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  phpUnitName,
  renderNetguard,
  renderPhpConfig,
  renderPhpUnit,
  renderSlice,
  type AccountLimits,
  type PhpRuntime,
  type SiteSpec, phpSocket } from '@dogpanel/shared';
import { AgentError, ensureDir, PATHS, type Ctx } from '../context.js';
import { atomicWrite, exists, readIfExists } from '../fsutil.js';
import { phpBinaries } from '../platform.js';
import { buildScanDir } from './php.js';

/** Grupo de recursos de la cuenta (cgroup): los límites son del conjunto de sus sitios. */
export async function applySlice(ctx: Ctx, account: AccountLimits | null | undefined): Promise<void> {
  if (!account) return;
  const file = path.join(ctx.sys(PATHS.systemdDir), account.slice);
  const content = renderSlice(account);
  if ((await readIfExists(file)) === content) return;
  await ensureDir(path.dirname(file));
  await atomicWrite(file, content, 0o644);
  await ctx.exec.run('systemctl', ['daemon-reload'], { mutating: true });
}

// ───────────────────────────── PHP-FPM por sitio ─────────────────────────────

async function resolvePhp(ctx: Ctx, requested: string | null): Promise<{ version: string; binary: string }> {
  const installed = await phpBinaries(ctx.platform);
  const found = requested && requested !== 'system' ? installed.find((p) => p.version === requested) : installed.at(-1);
  if (found) return found;
  if (ctx.config.mode === 'sandbox') return { version: requested ?? '8.3', binary: `/usr/sbin/php-fpm${requested ?? ''}` };
  throw new AgentError(
    'PHP_NOT_INSTALLED',
    requested ? `PHP ${requested} no está instalado en el servidor` : 'No hay ninguna versión de PHP-FPM (8.0 o superior) instalada',
  );
}

const phpConfigFile = (ctx: Ctx, slug: string) => path.join(ctx.sys(PATHS.phpDir), `${slug}.conf`);

/** Arranca el PHP-FPM propio del sitio: se ejecuta íntegro como su usuario, dentro del grupo de la cuenta. */
export async function applyPhpUnit(ctx: Ctx, spec: SiteSpec, user: string, siteDir: string): Promise<void> {
  const php = await resolvePhp(ctx, spec.phpVersion);
  const o: PhpRuntime = {
    slug: spec.slug,
    user,
    siteDir,
    binary: php.binary,
    iniScanDir: await buildScanDir(ctx, spec.slug, php.version, php.binary, [...(spec.phpExtensionsOff ?? []), ...(spec.phpExtensionsOffByVersion?.[php.version] ?? [])]),
    configFile: path.join(PATHS.phpDir, `${spec.slug}.conf`),
    maxChildren: ctx.config.phpMaxChildren,
    settings: spec.phpSettings ?? {},
    account: spec.account ?? null,
    readOnly: spec.readOnly ?? false,
  };
  await ensureDir(ctx.sys(PATHS.phpDir), 0o755);
  await atomicWrite(phpConfigFile(ctx, spec.slug), renderPhpConfig(o), 0o644);
  const unit = phpUnitName(spec.slug);
  await ensureDir(ctx.sys(PATHS.systemdDir));
  await atomicWrite(path.join(ctx.sys(PATHS.systemdDir), unit), renderPhpUnit(o), 0o644);
  await ctx.exec.run('systemctl', ['daemon-reload'], { mutating: true });
  await ctx.exec.run('systemctl', ['enable', unit], { mutating: true, allowFailure: true });
  const r = await ctx.exec.run('systemctl', ['restart', unit], { mutating: true, allowFailure: true, timeoutMs: 60_000 });
  if (r.code !== 0) throw new AgentError('PHP_START', `No se pudo arrancar PHP del sitio: ${r.stderr.trim()}`);
  if (!ctx.exec.isSandbox) await waitForSocket(phpSocket(spec.slug));
}

/** systemd vuelve antes de que PHP escuche: se espera para no dar por aplicado algo que aún no atiende. */
async function waitForSocket(socket: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const up = await new Promise<boolean>((resolve) => {
      const c = net.createConnection(socket);
      c.once('connect', () => (c.destroy(), resolve(true)));
      c.once('error', () => resolve(false));
    });
    if (up) return;
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new AgentError('PHP_START', 'PHP del sitio no empezó a escuchar. Revise su registro de errores.');
}

export async function removePhpUnit(ctx: Ctx, slug: string): Promise<void> {
  const unit = phpUnitName(slug);
  const file = path.join(ctx.sys(PATHS.systemdDir), unit);
  if (await exists(file)) {
    await ctx.exec.run('systemctl', ['disable', '--now', unit], { mutating: true, allowFailure: true });
    await fs.rm(file, { force: true });
    await ctx.exec.run('systemctl', ['daemon-reload'], { mutating: true, allowFailure: true });
  }
  await fs.rm(phpConfigFile(ctx, slug), { force: true });
  await fs.rm(path.join(ctx.sys(PATHS.phpDir), `${slug}.d`), { recursive: true, force: true });
  await removeLegacyPool(ctx, slug);
}

/** Versiones anteriores usaban un pool en el PHP-FPM del sistema: se retira al migrar. */
async function removeLegacyPool(ctx: Ctx, slug: string): Promise<void> {
  const debian = await fs.readdir(ctx.sys('/etc/php')).catch(() => [] as string[]);
  const pools = [
    { dir: '/etc/php-fpm.d', service: 'php-fpm' },
    ...debian.map((v) => ({ dir: `/etc/php/${v}/fpm/pool.d`, service: `php${v}-fpm` })),
  ];
  for (const p of pools) {
    const file = path.join(ctx.sys(p.dir), `dogpanel-${slug}.conf`);
    if (!(await exists(file))) continue;
    await fs.rm(file, { force: true });
    await ctx.exec.run('systemctl', ['reload-or-restart', `${p.service}.service`], { mutating: true, allowFailure: true });
  }
}

// ───────────────────────────── Red entre clientes ─────────────────────────────

async function uidOf(ctx: Ctx, user: string): Promise<number | null> {
  const r = await ctx.exec.run('id', ['-u', user], { allowFailure: true });
  const n = Number(r.stdout.trim());
  return r.code === 0 && Number.isInteger(n) && n > 0 ? n : null;
}

/**
 * Regenera las reglas nftables a partir de las unidades instaladas (cada una declara su
 * puerto y su usuario en la línea "# dp-port:"), de modo que nunca quedan desfasadas.
 */
export async function syncNetguard(ctx: Ctx): Promise<{ ports: number }> {
  const dir = ctx.sys(PATHS.systemdDir);
  const ports: Array<{ port: number; uid: number }> = [];
  for (const name of await fs.readdir(dir).catch(() => [] as string[])) {
    if (!/^dogpanel-(app|web)-[a-z0-9-]+\.service$/.test(name)) continue;
    const m = /^# dp-port: (\d{2,5}) (\S+)$/m.exec((await readIfExists(path.join(dir, name))) ?? '');
    if (!m?.[1] || !m[2]) continue;
    const uid = await uidOf(ctx, m[2]);
    // En sandbox no existen los usuarios: se usa "nobody" para poder revisar las reglas.
    if (uid === null && ctx.config.mode !== 'sandbox') continue;
    ports.push({ port: Number(m[1]), uid: uid ?? 65534 });
  }
  const webUid = (await uidOf(ctx, ctx.platform.webUser)) ?? 33;
  const file = ctx.sys(PATHS.netguardFile);
  await ensureDir(path.dirname(file), 0o755);
  await atomicWrite(file, renderNetguard(ports, webUid), 0o600);
  await ctx.exec.run('nft', ['-f', file], { mutating: true });
  return { ports: ports.length };
}
