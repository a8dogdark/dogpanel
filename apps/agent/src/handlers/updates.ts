import type { UpdateCheck, UpdateComponent, UpdatePackage, UpdatePreview, UpdateResult } from '@dogpanel/shared';
import { AgentError, type Ctx } from '../context.js';
import { exists } from '../fsutil.js';
import { runDnf, runTransient } from '../transient.js';

/**
 * Actualizaciones del sistema con el gestor nativo (APT o DNF). Solo se actualizan paquetes que el
 * propio gestor declara actualizables; antes se simula la transacción y nunca se reinicia el
 * servidor.
 */

type Installed = Map<string, string>;
type Change = { name: string; from: string | null; to: string };

const manager = (ctx: Ctx): 'apt' | 'dnf' => {
  if (ctx.platform.packageManager === 'unknown') throw new AgentError('UNSUPPORTED', 'Este sistema no usa APT ni DNF');
  return ctx.platform.packageManager;
};

async function installedVersions(ctx: Ctx): Promise<Installed> {
  const out: Installed = new Map();
  const [bin, args] =
    manager(ctx) === 'apt'
      ? (['dpkg-query', ['-W', '-f=${db:Status-Abbrev}\\t${Package}\\t${Version}\\n']] as const)
      : (['rpm', ['-qa', '--qf', 'ii\\t%{NAME}\\t%{EVR}\\n']] as const);
  const r = await ctx.exec.run(bin, args, { allowFailure: true, maxBuffer: 32 * 1024 * 1024 });
  for (const line of r.stdout.split('\n')) {
    const [status = '', name, version] = line.split('\t');
    if (name && version && status[0] === 'i') out.set(name, version);
  }
  return out;
}

/** DNF siempre fuera del aislamiento del agente y sin volcar su salida al registro de la operación. */
async function dnfOutput(ctx: Ctx, args: string[], allow: number[] = [0]): Promise<string> {
  const r = await runTransient({ ...ctx, operation: undefined }, ['--setenv=COLUMNS=250', '-p', 'LogRateLimitIntervalSec=0'], ['dnf', ...args], 600_000, 'all');
  if (!r.dryRun && !allow.includes(r.code)) throw new AgentError('EXEC_FAILED', `dnf falló: ${`${r.stdout}\n${r.stderr}`.trim().split('\n').slice(-6).join('\n')}`);
  return r.dryRun ? '' : r.stdout;
}

/** Líneas «Inst paquete [actual] (nueva Origen:versión/suite [arq])» de una simulación de APT. */
export function parseAptSimulation(text: string): { upgrade: Array<Change & { repo: string }>; remove: string[] } {
  const upgrade: Array<Change & { repo: string }> = [];
  const remove: string[] = [];
  for (const line of text.split('\n')) {
    const inst = /^Inst (\S+) (?:\[([^\]]+)\] )?\((\S+) ([^[)]*)/.exec(line);
    if (inst) upgrade.push({ name: inst[1]!, from: inst[2] ?? null, to: inst[3]!, repo: inst[4]!.trim() });
    const gone = /^Remv (\S+)/.exec(line);
    if (gone) remove.push(gone[1]!);
  }
  return { upgrade, remove };
}

/** Tabla de «dnf upgrade --assumeno»: secciones y filas «nombre arquitectura versión repositorio tamaño». */
export function parseDnfTransaction(text: string): { upgrade: Array<{ name: string; to: string }>; remove: string[]; problems: string[] } {
  const upgrade: Array<{ name: string; to: string }> = [];
  const remove: string[] = [];
  const problems: string[] = [];
  let section: 'add' | 'remove' | 'skip' | null = null;
  for (const line of text.split('\n')) {
    if (/^(Upgrading|Installing|Installing dependencies|Installing weak dependencies|Downgrading):/.test(line)) section = 'add';
    else if (/^(Removing|Removing dependent packages|Removing unused dependencies):/.test(line)) section = 'remove';
    else if (/^Skipping packages/.test(line)) section = 'skip';
    else if (/^Transaction Summary/.test(line)) section = null;
    else if (/^\s*(Problem\b|Error:|- )/.test(line)) problems.push(line.trim());
    else if (section && /^ \S/.test(line)) {
      const [name, arch, version] = line.trim().split(/\s+/);
      if (!name || !arch || !version) continue;
      if (section === 'add') upgrade.push({ name, to: version });
      else if (section === 'remove') remove.push(name);
      else problems.push(`Se omitiría ${name} ${version} por conflictos`);
    }
  }
  return { upgrade, remove, problems };
}

const REBOOT = /^(linux-image|linux-modules|linux-base|linux-firmware|kernel($|-core|-modules)|glibc$|libc6$|systemd$|dbus($|-broker$)|openssl-libs$|libssl3)/;

/** Servicios que dependen de un paquete. */
export function servicesOf(name: string, family: string): string[] {
  const php = /^php(\d\.\d)-/.exec(name);
  if (php) return [`php${php[1]}-fpm`];
  const remi = /^php(\d)(\d)-php-/.exec(name);
  if (remi) return [`php${remi[1]}${remi[2]}-php-fpm`];
  if (family === 'rhel' && /^php(-|$)/.test(name)) return ['php-fpm'];
  const rules: Array<[RegExp, string]> = [
    [/^nginx/, 'nginx'],
    [/^(mariadb|mysql)-server/, family === 'rhel' && name.startsWith('mysql') ? 'mysqld' : name.startsWith('mysql') ? 'mysql' : 'mariadb'],
    [/^postgresql(-\d+|-server|\d+-server)?$/, 'postgresql'],
    [/^redis(-server)?$/, family === 'rhel' ? 'redis' : 'redis-server'],
    [/^valkey(-server)?$/, family === 'rhel' ? 'valkey' : 'valkey-server'],
    [/^(apache2|httpd)($|-)/, family === 'rhel' ? 'httpd' : 'apache2'],
    [/^openssh-server$/, family === 'rhel' ? 'sshd' : 'ssh'],
    [/^postfix/, 'postfix'],
    [/^dovecot/, 'dovecot'],
    [/^rspamd$/, 'rspamd'],
    [/^bind9?$/, 'named'],
    [/^fail2ban/, 'fail2ban'],
  ];
  return rules.filter(([re]) => re.test(name)).map(([, unit]) => unit);
}

const branch = (version: string) => /^(?:\d+:)?(\d+)(?:\.(\d+))?/.exec(version)?.slice(1).filter(Boolean).join('.') ?? version;

/** Cambios que el panel no hace: necesitan una migración o cambiarían la versión que usan los sitios. */
export function forbidden(changes: Change[], remove: string[], installed: Installed): string[] {
  const out: string[] = [];
  const gone = remove.filter((n) => !/^(linux-|kernel)/.test(n));
  if (gone.length) out.push(`La transacción eliminaría paquetes: ${gone.slice(0, 10).join(', ')}`);
  for (const c of changes) {
    const php = /^php(\d\.\d)-fpm$/.exec(c.name) ?? /^php(\d\d)-php-fpm$/.exec(c.name);
    if (php && !installed.has(c.name) && !/^php-fpm$/.test(c.name)) out.push(`Instalaría una versión nueva de PHP (${c.name}). Las versiones de PHP se añaden desde «Software».`);
    const from = c.from ?? installed.get(c.name);
    if (!from) continue;
    if (/^php(-fpm|-cli)$/.test(c.name) && /^\d+:\d+\.\d+\./.test(`0:${from.replace(/^\d+:/, '')}`) && branch(from) !== branch(c.to)) {
      out.push(`Cambiaría la versión de PHP (${c.name}: ${from} → ${c.to})`);
    }
    if (/^(mariadb-server|mysql-server)$/.test(c.name) && branch(from) !== branch(c.to)) out.push(`Cambiaría la versión principal de la base de datos (${c.name}: ${from} → ${c.to}); requiere una migración`);
    if (/^postgresql(-server)?$/.test(c.name) && branch(from).split('.')[0] !== branch(c.to).split('.')[0]) out.push(`Cambiaría la versión principal de PostgreSQL (${from} → ${c.to}); requiere una migración`);
  }
  return out;
}

const DATABASE = /^(mariadb|mysql|postgresql)[\w.-]*(server|$)|^postgresql-\d+$/;

async function unitState(ctx: Ctx, unit: string): Promise<'active' | 'inactive' | 'missing'> {
  const r = await ctx.exec.run('systemctl', ['show', `${unit}.service`, '-p', 'LoadState', '-p', 'ActiveState'], { allowFailure: true });
  if (!/LoadState=loaded/.test(r.stdout)) return 'missing';
  return /ActiveState=(active|reloading)/.test(r.stdout) ? 'active' : 'inactive';
}

async function rebootRequired(ctx: Ctx): Promise<boolean> {
  if (manager(ctx) === 'apt') return exists(ctx.sys('/var/run/reboot-required'));
  const r = await runTransient({ ...ctx, operation: undefined }, [], ['dnf', '-q', 'needs-restarting', '-r'], 300_000);
  return !r.dryRun && r.code === 1;
}

/** Componentes que el panel vigila, si están instalados. */
const COMPONENTS: Array<{ id: string; label: string; package: RegExp }> = [
  { id: 'nginx', label: 'Nginx', package: /^nginx(-core|-full|-light|-extras)?$/ },
  { id: 'mariadb', label: 'MariaDB', package: /^mariadb-server$/ },
  { id: 'mysql', label: 'MySQL', package: /^mysql-server$/ },
  { id: 'postgresql', label: 'PostgreSQL', package: /^postgresql(-\d+|-server|\d+-server)?$/ },
  { id: 'redis', label: 'Redis / Valkey', package: /^(redis|redis-server|valkey|valkey-server)$/ },
  { id: 'nodejs', label: 'Node.js (sistema)', package: /^nodejs$/ },
  { id: 'dotnet8', label: '.NET 8 SDK', package: /^dotnet-sdk-8\.0$/ },
  { id: 'dotnet10', label: '.NET 10 SDK', package: /^dotnet-sdk-10\.0$/ },
  { id: 'python', label: 'Python', package: /^python3(\.\d+)?$/ },
  { id: 'certbot', label: 'Certbot', package: /^certbot$/ },
  { id: 'apache', label: 'Apache', package: /^(apache2|httpd)$/ },
  { id: 'openssh', label: 'OpenSSH', package: /^openssh-server$/ },
  { id: 'openssl', label: 'OpenSSL', package: /^openssl$/ },
  { id: 'bind', label: 'BIND (DNS)', package: /^bind9?$/ },
  { id: 'postfix', label: 'Postfix', package: /^postfix$/ },
  { id: 'dovecot', label: 'Dovecot', package: /^(dovecot|dovecot-imapd)$/ },
  { id: 'rspamd', label: 'Rspamd', package: /^rspamd$/ },
  { id: 'fail2ban', label: 'Fail2Ban', package: /^fail2ban(-server)?$/ },
];

/** Cada versión de PHP por separado, con su PHP-FPM. */
export function phpInstalls(installed: Installed, family: string): Array<{ version: string; package: string; unit: string; extensions: number }> {
  const names = [...installed.keys()];
  const out: Array<{ version: string; package: string; unit: string; extensions: number }> = [];
  for (const name of names) {
    const deb = /^php(\d\.\d)-fpm$/.exec(name);
    const remi = /^php(\d)(\d)-php-fpm$/.exec(name);
    if (deb) out.push({ version: deb[1]!, package: name, unit: `php${deb[1]}-fpm`, extensions: names.filter((n) => n.startsWith(`php${deb[1]}-`) && !/-(fpm|cli|common)$/.test(n)).length });
    else if (remi) out.push({ version: `${remi[1]}.${remi[2]}`, package: name, unit: `php${remi[1]}${remi[2]}-php-fpm`, extensions: names.filter((n) => n.startsWith(`php${remi[1]}${remi[2]}-php-`) && !/-(fpm|cli|common)$/.test(n)).length });
    else if (family === 'rhel' && name === 'php-fpm') out.push({ version: branch(installed.get(name)!), package: name, unit: 'php-fpm', extensions: names.filter((n) => /^php-(?!fpm$|cli$|common$)/.test(n)).length });
  }
  return out.sort((a, b) => a.version.localeCompare(b.version));
}

async function components(ctx: Ctx, installed: Installed, packages: UpdatePackage[]): Promise<UpdateComponent[]> {
  const family = ctx.platform.family;
  const candidate = (name: string) => packages.find((p) => p.name === name)?.candidate ?? null;
  const make = async (id: string, label: string, pkg: string, unit: string | null): Promise<UpdateComponent> => {
    const state = unit ? await unitState(ctx, unit) : 'missing';
    return { id, label, package: pkg, installed: installed.get(pkg)!, candidate: candidate(pkg), unit: state === 'missing' ? null : unit, active: state === 'missing' ? null : state === 'active' };
  };
  const out: UpdateComponent[] = [];
  for (const php of phpInstalls(installed, family)) {
    out.push({ ...(await make(`php-${php.version}`, `PHP ${php.version} (FPM)`, php.package, php.unit)), phpVersion: php.version, extensions: php.extensions });
  }
  for (const c of COMPONENTS) {
    for (const pkg of [...installed.keys()].filter((n) => c.package.test(n)).sort()) {
      out.push(await make(c.id, c.label, pkg, servicesOf(pkg, family)[0] ?? null));
    }
  }
  return out;
}

/** Paquetes que el gestor declara actualizables ahora mismo (sin refrescar la lista). */
async function upgradable(ctx: Ctx, installed: Installed): Promise<UpdatePackage[]> {
  const family = ctx.platform.family;
  const make = (name: string, from: string, to: string, repo: string, type: UpdatePackage['type'], severity: string | null, advisory: string | null): UpdatePackage => ({
    name, installed: from, candidate: to, repo, type, severity, advisory, services: servicesOf(name, family), reboot: REBOOT.test(name),
  });
  if (manager(ctx) === 'apt') {
    const r = await ctx.exec.run('apt-get', ['-s', '-o', 'Debug::NoLocking=1', 'dist-upgrade'], { allowFailure: true, maxBuffer: 16 * 1024 * 1024, timeoutMs: 300_000 });
    if (r.code !== 0) throw new AgentError('EXEC_FAILED', `apt-get no pudo calcular las actualizaciones: ${r.stderr.trim().split('\n').slice(-5).join(' · ')}`);
    return parseAptSimulation(r.stdout)
      .upgrade.filter((c) => c.from)
      .map((c) => make(c.name, c.from!, c.to, c.repo, /-security\b/.test(c.repo) ? 'security' : 'general', null, null));
  }
  const list = await dnfOutput(ctx, ['-q', 'repoquery', '--upgrades', '--latest-limit=1', '--qf', 'PKG|%{name}|%{arch}|%{evr}|%{repoid}']);
  // «aviso  tipo  paquete-versión»: el tipo de los de seguridad es «Important/Sec.».
  const advisories = await dnfOutput(ctx, ['-q', 'updateinfo', 'list', '--updates']);
  const info = new Map<string, { advisory: string; kind: string }>();
  for (const line of advisories.split('\n')) {
    const [advisory, kind, nevra] = line.trim().split(/\s+/);
    if (!advisory || !kind || !nevra) continue;
    const name = /^(.+)-[^-]+-[^-]+$/.exec(nevra)?.[1];
    if (name && !info.get(name)?.kind.endsWith('Sec.')) info.set(name, { advisory, kind });
  }
  const out = new Map<string, UpdatePackage>();
  for (const line of list.split('\n')) {
    const [tag, name, , evr, repo] = line.split('|');
    if (tag !== 'PKG' || !name || !evr || !installed.has(name)) continue;
    const i = info.get(name);
    const security = i?.kind.endsWith('Sec.');
    out.set(name, make(name, installed.get(name)!, evr, repo ?? '', security ? 'security' : i?.kind === 'bugfix' || i?.kind === 'enhancement' ? i.kind : 'general', security ? i!.kind.split('/')[0]! : null, i?.advisory ?? null));
  }
  return [...out.values()];
}

async function refresh(ctx: Ctx): Promise<void> {
  ctx.operation?.emit('Consultando los repositorios configurados', { stage: 'downloading' });
  if (manager(ctx) === 'apt') await ctx.exec.run('apt-get', ['update'], { mutating: true, timeoutMs: 900_000 });
  else await runDnf(ctx, ['makecache', '--refresh'], { timeoutMs: 900_000 });
}

export async function check(ctx: Ctx): Promise<UpdateCheck> {
  await refresh(ctx);
  ctx.operation?.emit('Calculando los paquetes actualizables', { stage: 'preparing' });
  const installed = await installedVersions(ctx);
  const packages = (await upgradable(ctx, installed)).sort((a, b) => Number(b.type === 'security') - Number(a.type === 'security') || a.name.localeCompare(b.name));
  ctx.operation?.emit(`${packages.length} paquete(s) actualizables, ${packages.filter((p) => p.type === 'security').length} de seguridad`);
  return {
    distro: ctx.platform.prettyName,
    manager: manager(ctx),
    checkedAt: new Date().toISOString(),
    packages,
    components: await components(ctx, installed, packages),
    rebootRequired: await rebootRequired(ctx),
  };
}

export async function preview(ctx: Ctx, p: { packages: string[] }): Promise<UpdatePreview> {
  const installed = await installedVersions(ctx);
  const available = new Set((await upgradable(ctx, installed)).map((x) => x.name));
  const unknown = p.packages.filter((n) => !available.has(n));
  if (unknown.length) throw new AgentError('NOT_UPGRADABLE', `No tienen actualización disponible (vuelva a buscar): ${unknown.slice(0, 10).join(', ')}`);
  let changes: Change[];
  let remove: string[];
  let problems: string[] = [];
  if (manager(ctx) === 'apt') {
    const r = await ctx.exec.run('apt-get', ['-s', '-o', 'Debug::NoLocking=1', 'install', '--only-upgrade', ...p.packages], { allowFailure: true, maxBuffer: 16 * 1024 * 1024, timeoutMs: 300_000 });
    if (r.code !== 0) problems = [`apt-get: ${`${r.stdout}\n${r.stderr}`.trim().split('\n').slice(-8).join(' · ')}`];
    ({ upgrade: changes, remove } = parseAptSimulation(r.stdout));
  } else {
    // --assumeno termina con código 1 tras mostrar la transacción.
    const t = parseDnfTransaction(await dnfOutput(ctx, ['upgrade', '--assumeno', ...p.packages], [0, 1]));
    changes = t.upgrade.map((c) => ({ name: c.name, from: installed.get(c.name) ?? null, to: c.to }));
    remove = t.remove;
    problems = t.problems;
  }
  return {
    upgrade: changes.map((c) => ({ name: c.name, from: c.from, to: c.to })),
    remove,
    services: [...new Set(changes.flatMap((c) => servicesOf(c.name, ctx.platform.family)))],
    reboot: changes.some((c) => REBOOT.test(c.name)),
    database: changes.some((c) => DATABASE.test(c.name)),
    blocked: [...forbidden(changes, remove, installed), ...problems],
  };
}

export async function apply(ctx: Ctx, p: { packages: string[] }): Promise<UpdateResult> {
  if (ctx.exec.isSandbox) return { changes: [], services: [], rebootRequired: false };
  await refresh(ctx);
  const plan = await preview(ctx, p);
  if (plan.blocked.length) throw new AgentError('UPDATE_BLOCKED', `No se actualiza nada: ${plan.blocked.join(' · ')}`);
  ctx.operation?.emit(`Se modificarán ${plan.upgrade.length} paquete(s): ${plan.upgrade.map((c) => `${c.name} ${c.to}`).join(', ')}`);
  const running: string[] = [];
  for (const unit of plan.services) if ((await unitState(ctx, unit)) === 'active') running.push(unit);
  const before = await installedVersions(ctx);

  if (manager(ctx) === 'apt') {
    await ctx.exec.run('apt-get', ['install', '-y', '--only-upgrade', '--no-remove', '-o', 'Dpkg::Options::=--force-confold', ...p.packages], {
      mutating: true,
      timeoutMs: 3_500_000,
      env: { DEBIAN_FRONTEND: 'noninteractive' },
    });
  } else {
    await runDnf(ctx, ['upgrade', '-y', ...p.packages], { timeoutMs: 3_500_000 });
  }

  const after = await installedVersions(ctx);
  const changes: Change[] = [...after].filter(([n, v]) => before.get(n) !== v).map(([name, to]) => ({ name, from: before.get(name) ?? null, to }));
  ctx.operation?.emit('Comprobando los servicios', { stage: 'verifying' });
  const services: UpdateResult['services'] = [];
  for (const unit of running) {
    let active = (await unitState(ctx, unit)) === 'active';
    if (!active) {
      await ctx.exec.run('systemctl', ['start', `${unit}.service`], { mutating: true, allowFailure: true });
      active = (await unitState(ctx, unit)) === 'active';
    }
    services.push({ unit, active });
    ctx.operation?.emit(`${unit}: ${active ? 'activo' : 'NO está activo'}`, active ? {} : { level: 'error' });
  }
  const down = services.filter((s) => !s.active);
  if (down.length) throw new AgentError('SERVICE_DOWN', `Los paquetes se actualizaron, pero no arrancan: ${down.map((s) => s.unit).join(', ')}`);
  const reboot = await rebootRequired(ctx);
  if (reboot) ctx.operation?.emit('El sistema indica que conviene reiniciar el servidor. El panel no lo reinicia.', { level: 'warn' });
  return { changes, services, rebootRequired: reboot };
}
