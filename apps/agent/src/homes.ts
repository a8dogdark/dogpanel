import { promises as fs } from 'node:fs';
import path from 'node:path';
import { AgentError, ensureDir, type Ctx } from './context.js';
import { exists, readIfExists } from './fsutil.js';
import { hasBinary } from './exec.js';

/**
 * Espacio de cada cuenta: /home/<usuario>/dominios/<dominio>/{public_html,deploy,process,…}
 *
 * <sitesRoot>/<slug> es un enlace a la carpeta del dominio: las rutas anteriores siguen
 * resolviendo y ctx.siteDir() devuelve siempre la ruta real. Las carpetas de la cuenta son
 * de root; el contenido de cada dominio pertenece a su propio usuario del sistema.
 */
const MARK = '.dogpanel-account';

export interface Owner {
  id: string;
  name: string;
}

async function isSystemUser(ctx: Ctx, name: string): Promise<boolean> {
  if (ctx.config.mode !== 'production') return false;
  return (await ctx.exec.run('getent', ['passwd', name], { allowFailure: true })).code === 0;
}

/**
 * Carpeta personal de la cuenta. Nunca se usa la de una persona con usuario en el sistema ni
 * una que el panel no haya creado: en ese caso se añade un sufijo.
 */
async function accountHome(ctx: Ctx, owner: Owner): Promise<string> {
  const base = owner.name.replace(/^[^a-z0-9]+/, '') || 'cuenta';
  for (let i = 0; i < 100; i++) {
    const name = i === 0 ? base : `${base}-dp${i > 1 ? i : ''}`;
    const home = path.join(ctx.config.homesRoot, name);
    const mark = await readIfExists(path.join(home, MARK));
    if (mark?.trim() === owner.id) return home;
    if (mark !== null || (await exists(home)) || (await isSystemUser(ctx, name))) continue;
    await ensureDir(ctx.config.homesRoot, 0o755);
    await fs.mkdir(home, { mode: 0o755 });
    await fs.chmod(home, 0o755);
    await fs.writeFile(path.join(home, MARK), `${owner.id}\n`, { mode: 0o600 });
    // SELinux: el servidor web debe poder atravesar esta carpeta, y solo atravesarla y listarla.
    if (ctx.config.mode === 'production' && hasBinary('semanage')) {
      const rule = home.replace(/[.+]/g, '\\$&');
      const r = await ctx.exec.run('semanage', ['fcontext', '-a', '-t', 'httpd_sys_content_t', rule], { mutating: true, allowFailure: true });
      if (r.code !== 0) await ctx.exec.run('semanage', ['fcontext', '-m', '-t', 'httpd_sys_content_t', rule], { mutating: true, allowFailure: true });
      await ctx.exec.run('restorecon', [home, path.join(home, MARK)], { mutating: true, allowFailure: true });
    }
    return home;
  }
  throw new AgentError('HOME_UNAVAILABLE', `No se pudo crear una carpeta personal para ${owner.name}`);
}

/** Ruta que ocupará un dominio; crea la carpeta de la cuenta y dominios/. */
export async function domainDir(ctx: Ctx, owner: Owner, domain: string): Promise<string> {
  const parent = path.join(await accountHome(ctx, owner), 'dominios');
  await ensureDir(parent, 0o755);
  await fs.chmod(parent, 0o755);
  if (ctx.config.mode === 'production') await ctx.exec.run('restorecon', [parent], { mutating: true, allowFailure: true });
  return path.join(parent, domain);
}

const link = (ctx: Ctx, slug: string) => path.join(ctx.config.sitesRoot, slug);

export async function isLinked(ctx: Ctx, slug: string): Promise<boolean> {
  return (await fs.lstat(link(ctx, slug)).catch(() => null))?.isSymbolicLink() ?? false;
}

/** Dominio nuevo: su carpeta nace en el espacio de la cuenta. Lo que ya existe no se mueve. */
export async function ensureLayout(ctx: Ctx, slug: string, domain: string, owner: Owner | null | undefined): Promise<void> {
  if (!owner || (await fs.lstat(link(ctx, slug)).catch(() => null))) return;
  const target = await domainDir(ctx, owner, domain);
  await ensureDir(target, 0o755);
  await ensureDir(ctx.config.sitesRoot, 0o755);
  await fs.symlink(target, link(ctx, slug));
}

/** Borra la carpeta del dominio, su enlace y, si quedan vacías, las de la cuenta. */
export async function removeSiteDir(ctx: Ctx, slug: string): Promise<void> {
  const dir = ctx.siteDir(slug);
  const linked = await isLinked(ctx, slug);
  const allowed = linked ? ctx.config.homesRoot : ctx.config.sitesRoot;
  if (!dir.startsWith(allowed + path.sep)) throw new AgentError('BAD_PATH', 'Ruta del sitio inválida');
  await fs.rm(dir, { recursive: true, force: true });
  if (!linked) return;
  await fs.rm(link(ctx, slug), { force: true });
  const domains = path.dirname(dir);
  const home = path.dirname(domains);
  await fs.rmdir(domains).catch(() => {});
  if ((await fs.readdir(home).catch(() => [] as string[])).join() === MARK) {
    await fs.rm(path.join(home, MARK));
    await fs.rmdir(home);
    if (ctx.config.mode === 'production' && hasBinary('semanage')) {
      await ctx.exec.run('semanage', ['fcontext', '-d', home.replace(/[.+]/g, '\\$&')], { mutating: true, allowFailure: true });
    }
  }
}

/** Resumen de un árbol para comprobar una copia: tipo, tamaño, permisos y propietario. */
export async function treeSummary(root: string, rel = '', out: string[] = []): Promise<string[]> {
  for (const name of (await fs.readdir(path.join(root, rel))).sort()) {
    const r = rel ? `${rel}/${name}` : name;
    const st = await fs.lstat(path.join(root, r));
    if (st.isSymbolicLink()) out.push(`l ${r} ${await fs.readlink(path.join(root, r))}`);
    else if (st.isDirectory()) {
      out.push(`d ${r} ${st.mode} ${st.uid}:${st.gid}`);
      await treeSummary(root, r, out);
    } else out.push(`f ${r} ${st.size} ${st.mode} ${st.uid}:${st.gid}`);
  }
  return out;
}
