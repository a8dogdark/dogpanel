import path from 'node:path';
import { DOTNET_VERSIONS, type SoftwareComponent, type SoftwareRuntime, type SoftwareState } from '@dogpanel/shared';
import type { Ctx } from './context.js';
import { findOnPath } from './exec.js';
import { exists } from './fsutil.js';
import { unitStatus } from './handlers/services.js';
import { components as readFlags } from './handlers/dnsmail.js';
import { nodeVersions, parseDotnetList } from './handlers/versions.js';
import { phpBinaries } from './platform.js';

/**
 * Inventario único del software que administra DOGPANEL. El estado sale de lo que hay ahora en
 * el equipo (paquetes, programas, unidades systemd, validadores y una petición real a cada
 * servicio), nunca de un registro propio ni de una respuesta memorizada.
 */

type Family = 'debian' | 'rhel';
type Command = [string, string[]];
/** 'ok' = todo bien; 'broken' = paquete a medio instalar (solo dpkg lo registra). */
export type Packages = Map<string, { version: string; broken: boolean }>;

interface Spec {
  id: string;
  label: string;
  installable: boolean;
  /**
   * Piezas necesarias, cada una con sus nombres de paquete alternativos. La primera identifica
   * al componente: sin ella no está instalado; con ella y sin otra, está incompleto.
   */
  packages: Record<Family, RegExp[]>;
  /** Programas que acompañan al paquete principal (se busca el primero que exista). */
  bins?: string[];
  /** Unidades systemd, con alternativas; todas las posiciones deben estar en marcha. */
  units?: Record<Family, string[][]>;
  version?: { bin: string; args: string[]; parse: RegExp };
  /** Validadores de configuración. */
  check?: Record<Family, Command[]>;
  /** Petición real: si falla con el servicio "activo", el servicio no funciona. */
  ping?: Command;
  /** Clave de components.conf: lo instala installer/component.sh. */
  flag?: string;
  /** Unidades propias de cada sitio (PHP y Apache no usan el servicio general). */
  siteUnits?: RegExp;
}

const both = <T>(v: T): Record<Family, T> => ({ debian: v, rhel: v });

export const CATALOG: Spec[] = [
  {
    id: 'nginx', label: 'Nginx', installable: true,
    packages: { debian: [/^nginx(-core|-full|-light|-extras)?$/], rhel: [/^nginx(-core)?$/] },
    bins: ['nginx'], units: both([['nginx']]),
    version: { bin: 'nginx', args: ['-v'], parse: /nginx\/([\d.]+)/ },
    check: both<Command[]>([['nginx', ['-t']]]),
  },
  {
    id: 'python', label: 'Python 3', installable: true,
    packages: { debian: [/^python3$/, /^python3-venv$/, /^python3-pip$/], rhel: [/^python3(\d+)?$/, /^python3(\d+)?-pip(-wheel)?$/] },
    bins: ['python3'], version: { bin: 'python3', args: ['--version'], parse: /Python ([\d.]+)/ },
  },
  {
    id: 'mariadb', label: 'MariaDB', installable: true,
    packages: both([/^(mariadb|mysql)-server(-\d.*)?$/]),
    units: both([['mariadb', 'mysql', 'mysqld']]),
    version: { bin: 'mariadb', args: ['--version'], parse: /([\d.]+)-MariaDB/ },
    ping: ['mariadb', ['--protocol=socket', '-e', 'SELECT 1']],
  },
  {
    id: 'postgresql', label: 'PostgreSQL', installable: true,
    packages: { debian: [/^postgresql(-\d+)?$/], rhel: [/^postgresql(\d+)?-server$/] },
    units: both([['postgresql']]),
    version: { bin: 'psql', args: ['--version'], parse: /\(PostgreSQL\) ([\d.]+)/ },
    ping: ['runuser', ['-u', 'postgres', '--', 'psql', '-X', '-Atc', 'SELECT 1']],
  },
  {
    id: 'apache', label: 'Apache (por sitio)', installable: true, flag: 'APACHE',
    packages: { debian: [/^apache2$/], rhel: [/^httpd$/] },
    siteUnits: /^dogpanel-web-[a-z0-9-]+\.service$/,
    version: { bin: 'apache2', args: ['-v'], parse: /Apache\/([\d.]+)/ },
    check: { debian: [['apache2ctl', ['configtest']]], rhel: [['httpd', ['-t']]] },
  },
  {
    id: 'dbadmin', label: 'phpMyAdmin y Adminer', installable: true, flag: 'DBADMIN',
    packages: both([]), units: both([['dogpanel-dbadmin']]),
  },
  {
    id: 'dns', label: 'Servidor DNS (BIND)', installable: true, flag: 'DNS',
    packages: { debian: [/^bind9$/], rhel: [/^bind$/] },
    bins: ['named'], units: both([['named', 'bind9']]),
    version: { bin: 'named', args: ['-v'], parse: /BIND ([\d.]+)/ },
    check: both<Command[]>([['named-checkconf', []]]),
  },
  {
    id: 'mail', label: 'Correo (Postfix, Dovecot, Rspamd)', installable: true, flag: 'MAIL',
    packages: { debian: [/^postfix$/, /^dovecot-imapd$/, /^dovecot-lmtpd$/, /^rspamd$/], rhel: [/^postfix$/, /^dovecot$/, /^rspamd$/] },
    units: both([['postfix'], ['dovecot'], ['rspamd']]),
    check: both<Command[]>([['postconf', ['-n']], ['doveconf', ['-n']]]),
    ping: ['postfix', ['status']],
  },
  {
    id: 'certbot', label: 'Certbot', installable: true,
    // La versión sale del paquete: "certbot --version" es la llamada más lenta del inventario.
    packages: both([/^certbot$/]), bins: ['certbot'],
  },
  {
    id: 'fail2ban', label: 'Fail2ban', installable: true,
    packages: both([/^fail2ban(-server)?$/]), bins: ['fail2ban-client'], units: both([['fail2ban']]),
    version: { bin: 'fail2ban-client', args: ['--version'], parse: /v?(\d[\d.]+)/ },
    ping: ['fail2ban-client', ['ping']],
  },
  {
    id: 'openssl', label: 'OpenSSL', installable: true,
    packages: both([/^openssl$/]), bins: ['openssl'],
    version: { bin: 'openssl', args: ['version'], parse: /OpenSSL ([\w.]+)/ },
  },
  {
    id: 'sftp', label: 'OpenSSH (SFTP)', installable: false,
    packages: both([/^openssh-server$/]), units: { debian: [['ssh', 'sshd']], rhel: [['sshd']] },
    check: both<Command[]>([['sshd', ['-t']]]),
  },
  {
    id: 'cron', label: 'Tareas programadas (cron)', installable: false,
    packages: { debian: [/^cron(ie)?$/], rhel: [/^cronie$/] }, units: { debian: [['cron']], rhel: [['crond']] },
  },
  {
    id: 'netguard', label: 'Aislamiento de puertos (nftables)', installable: false,
    packages: both([/^nftables$/]), units: both([['dogpanel-netguard']]),
  },
  { id: 'ufw', label: 'Firewall UFW', installable: false, packages: { debian: [/^ufw$/], rhel: [] }, units: { debian: [['ufw']], rhel: [] } },
  { id: 'firewalld', label: 'Firewall firewalld', installable: false, packages: { debian: [], rhel: [/^firewalld$/] }, units: { debian: [], rhel: [['firewalld']] } },
];

export async function installedPackages(ctx: Ctx): Promise<Packages> {
  const out: Packages = new Map();
  if (ctx.platform.family === 'debian') {
    const r = await ctx.exec.run('dpkg-query', ['-W', '-f=${db:Status-Abbrev}\\t${Package}\\t${Version}\\n'], { allowFailure: true });
    for (const line of r.stdout.split('\n')) {
      const [status = '', name, version = ''] = line.split('\t');
      // "rc" y "un": desinstalado. "iU", "iF"…: a medio instalar o configurar.
      if (name && status[0] === 'i') out.set(name, { version, broken: status.trim() !== 'ii' });
    }
  } else if (ctx.platform.family === 'rhel') {
    const r = await ctx.exec.run('rpm', ['-qa', '--qf', '%{NAME}\\t%{VERSION}\\n'], { allowFailure: true });
    for (const line of r.stdout.split('\n')) {
      const [name, version = ''] = line.split('\t');
      if (name && version) out.set(name, { version, broken: false });
    }
  }
  return out;
}

export interface Host {
  packages: Packages;
  flags: Record<string, string>;
  /** Unidades de DOGPANEL instaladas en /etc/systemd/system. */
  siteUnits: string[];
  findBin: (name: string) => string | null;
  fileExists: (file: string) => Promise<boolean>;
}

export async function readHost(ctx: Ctx): Promise<Host> {
  const { promises: fs } = await import('node:fs');
  return {
    packages: await installedPackages(ctx),
    flags: await readFlags(ctx),
    siteUnits: (await fs.readdir(ctx.sys('/etc/systemd/system')).catch(() => [] as string[])).filter((u) => u.startsWith('dogpanel-')),
    findBin: findOnPath,
    fileExists: exists,
  };
}

const find = (host: Host, re: RegExp) => [...host.packages.keys()].find((n) => re.test(n));

/** Salida de un validador que no llegó a ejecutarse (política de seguridad): no es un fallo suyo. */
const notRunnable = (code: number, text: string) => code === 126 || code === 127 || /Operation not permitted/.test(text);

export async function inspect(ctx: Ctx, spec: Spec, host: Host): Promise<SoftwareComponent> {
  const done = (state: SoftwareState, detail: string | null = null, version: string | null = null): SoftwareComponent => ({
    id: spec.id,
    label: spec.label,
    state,
    detail,
    version,
    installed: state !== 'not_installed' && state !== 'not_applicable',
    installable: spec.installable && ctx.platform.family !== 'unknown',
  });
  if (ctx.platform.family === 'unknown') return done('not_applicable', 'Distribución no soportada');
  const fam = ctx.platform.family;
  const patterns = spec.packages[fam];
  const units = spec.units?.[fam] ?? [];
  const names = patterns.map((re) => find(host, re));
  const bin = spec.bins?.map((b) => host.findBin(b)).find(Boolean);

  if (spec.id === 'ufw' || spec.id === 'firewalld') {
    if (!patterns.length) return done('not_applicable', 'No es el firewall de esta distribución');
  }

  // phpMyAdmin y Adminer no son paquetes: se reconocen por sus archivos.
  const problems: string[] = [];
  let present: boolean;
  if (spec.id === 'dbadmin') {
    const base = ctx.sys('/opt/dogpanel/dbadmin');
    const found = await Promise.all(['phpmyadmin/index.php', 'adminer/adminer.php'].map((f) => host.fileExists(path.join(base, f))));
    present = found.some(Boolean);
    if (!found[0]) problems.push('faltan los archivos de phpMyAdmin');
    if (!found[1]) problems.push('faltan los archivos de Adminer');
  } else {
    present = Boolean(names[0]) || Boolean(bin);
  }

  if (!present) {
    if (spec.id === 'mariadb' && host.findBin('mariadb')) return done('not_installed', 'Solo está instalado el cliente, no el servidor');
    if (spec.id === 'postgresql' && host.findBin('psql')) return done('not_installed', 'Solo está instalado el cliente, no el servidor');
    return done('not_installed');
  }

  let version = names[0] ? (host.packages.get(names[0])?.version ?? null) : null;
  const probe = spec.version;
  if (probe) {
    const probeBin = probe.bin === 'apache2' && fam === 'rhel' ? 'httpd' : probe.bin;
    if (host.findBin(probeBin)) {
      const r = await ctx.exec.run(probeBin, probe.args, { allowFailure: true, timeoutMs: 10_000 });
      version = probe.parse.exec(`${r.stdout}\n${r.stderr}`)?.[1] ?? version;
    }
  }

  patterns.forEach((re, i) => {
    const name = names[i];
    if (!name && i > 0) problems.push(`falta el paquete ${re.source.replace(/[\^$]|\(.*?\)\??/g, '')}`);
    else if (name && host.packages.get(name)?.broken) problems.push(`el paquete ${name} quedó a medio instalar`);
  });
  if (spec.bins && !bin) problems.push(`no se encuentra el programa ${spec.bins[0]}`);
  if (spec.flag && !host.flags[spec.flag]) problems.push('falta completar la configuración de DOGPANEL');
  if (spec.id === 'postgresql' && fam === 'rhel' && !(await host.fileExists(ctx.sys('/var/lib/pgsql/data/PG_VERSION')))) {
    problems.push('la base de datos no está inicializada');
  }

  const states: Array<{ unit: string; loaded: boolean; active: string }> = [];
  for (const alternatives of units) {
    let chosen = { unit: alternatives[0]!, loaded: false, active: 'inactive' };
    for (const name of alternatives) {
      const s = await unitStatus(ctx, name);
      if (s.installed) {
        chosen = { unit: name, loaded: true, active: s.active };
        break;
      }
    }
    states.push(chosen);
  }
  for (const s of states) if (!s.loaded) problems.push(`falta el servicio ${s.unit}`);
  if (problems.length) return done('incomplete', problems.join('; '), version);

  for (const [cmd, args] of spec.check?.[fam] ?? []) {
    if (!host.findBin(cmd)) continue;
    const r = await ctx.exec.run(cmd, args, { allowFailure: true, timeoutMs: 20_000 });
    const text = `${r.stderr}\n${r.stdout}`.trim();
    if (r.code !== 0 && !notRunnable(r.code, text)) return done('config_error', text.split('\n').slice(-3).join(' · ') || `${cmd} devolvió ${r.code}`, version);
  }

  if (spec.siteUnits) {
    const own = await siteUnitStates(ctx, host, spec.siteUnits);
    if (own.failed.length) return done('failed', `Sitios con el servicio fallido: ${own.failed.join(', ')}`, version);
    if (own.active) return done('running', `${own.active} sitio(s) en marcha`, version);
    return done('installed', 'Arranca con cada sitio que lo use', version);
  }
  if (!states.length) return done('installed', null, version);

  const failed = states.filter((s) => s.active === 'failed');
  if (failed.length) return done('failed', `Servicio fallido: ${failed.map((s) => s.unit).join(', ')}`, version);
  const stopped = states.filter((s) => s.active !== 'active');
  if (stopped.length) return done('stopped', `Detenido: ${stopped.map((s) => s.unit).join(', ')}`, version);
  if (spec.ping) {
    const r = await ctx.exec.run(spec.ping[0], spec.ping[1], { allowFailure: true, timeoutMs: 15_000 });
    const text = `${r.stderr}\n${r.stdout}`.trim();
    if (r.code !== 0 && !notRunnable(r.code, text)) return done('failed', `El servicio está activo pero no responde: ${text.split('\n').slice(-2).join(' ')}`, version);
  }
  return done('running', null, version);
}

async function siteUnitStates(ctx: Ctx, host: Host, re: RegExp, filter: (unit: string) => Promise<boolean> = async () => true) {
  let active = 0;
  const failed: string[] = [];
  for (const file of host.siteUnits.filter((u) => re.test(u))) {
    if (!(await filter(file))) continue;
    const name = file.replace(/\.service$/, '');
    const s = await unitStatus(ctx, name);
    if (s.active === 'failed') failed.push(name);
    else if (s.active === 'active') active++;
  }
  return { active, failed };
}

/** Cada versión de PHP instalada, con sus extensiones y el estado de sus sitios. */
export async function phpRuntimes(ctx: Ctx, host: Host): Promise<SoftwareRuntime[]> {
  const rhel = ctx.platform.family === 'rhel';
  const found = new Map<string, { remi: boolean }>();
  for (const [name, pkg] of host.packages) {
    const remi = /^php(\d)(\d)-(php-common|php-fpm|runtime)$/.exec(name);
    const deb = /^php(\d\.\d)-(common|cli|fpm)$/.exec(name);
    if (rhel && remi) found.set(`${remi[1]}.${remi[2]}`, { remi: true });
    else if (rhel && (name === 'php-common' || name === 'php-fpm')) found.set(pkg.version.split('.').slice(0, 2).join('.'), { remi: false });
    else if (!rhel && deb) found.set(deb[1]!, { remi: false });
  }
  const binaries = await phpBinaries(ctx.platform);
  for (const b of binaries) if (!found.has(b.version)) found.set(b.version, { remi: b.binary.startsWith('/opt/remi/') });

  const { promises: fs } = await import('node:fs');
  const out: SoftwareRuntime[] = [];
  for (const [version, { remi }] of [...found].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (Number(version) < 8) continue;
    const tag = `php${version.replace('.', '')}`;
    const cli = rhel ? (remi ? tag : 'php') : `php${version}`;
    const fpmPackage = rhel ? (remi ? `${tag}-php-fpm` : 'php-fpm') : `php${version}-fpm`;
    const binary = binaries.find((b) => b.version === version)?.binary;
    const problems: string[] = [];
    if (!host.packages.has(fpmPackage) || !binary) problems.push(`falta PHP-FPM (paquete ${fpmPackage})`);
    if (host.packages.get(fpmPackage)?.broken) problems.push(`el paquete ${fpmPackage} quedó a medio instalar`);
    if (!host.findBin(cli)) problems.push('falta el intérprete de línea de órdenes');
    // php-fpm exige httpd-filesystem (no es Apache), que crea este usuario: sin él, los scripts
    // de la instalación no llegaron a ejecutarse.
    if (rhel && host.packages.has(fpmPackage) && (await ctx.exec.run('getent', ['passwd', 'apache'], { allowFailure: true })).code !== 0) {
      problems.push('los scripts del paquete no se ejecutaron: instale de nuevo esta versión para repararla');
    }

    let extensions: string[] = [];
    if (host.findBin(cli)) {
      const r = await ctx.exec.run(cli, ['-m'], { allowFailure: true, timeoutMs: 10_000 });
      extensions = r.stdout.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('['));
    }

    let state: SoftwareState = 'installed';
    let detail: string | null = 'Arranca con cada sitio que la use';
    const sites = await siteUnitStates(ctx, host, /^dogpanel-php-[a-z0-9-]+\.service$/, async (unit) => {
      if (!binary) return false;
      const text = await fs.readFile(ctx.sys(`/etc/systemd/system/${unit}`), 'utf8').catch(() => '');
      return text.includes(`${binary} `);
    });
    const general = await unitStatus(ctx, rhel ? (remi ? `${tag}-php-fpm` : 'php-fpm') : `php${version}-fpm`);
    // -t valida la configuración general del paquete (los PHP de Remi quedan fuera de las rutas permitidas).
    const tester = rhel ? (remi ? null : 'php-fpm') : `php-fpm${version}`;
    const test = tester && host.findBin(tester) ? await ctx.exec.run(tester, ['-t'], { allowFailure: true, timeoutMs: 20_000 }) : null;

    if (problems.length) {
      state = 'incomplete';
      detail = problems.join('; ');
    } else if (test && test.code !== 0 && !notRunnable(test.code, `${test.stderr}${test.stdout}`)) {
      state = 'config_error';
      detail = `${test.stderr}\n${test.stdout}`.trim().split('\n').slice(-3).join(' · ');
    } else if (sites.failed.length || general.active === 'failed') {
      state = 'failed';
      detail = `Servicio fallido: ${[...sites.failed, ...(general.active === 'failed' ? [general.name] : [])].join(', ')}`;
    } else if (sites.active || general.active === 'active') {
      state = 'running';
      detail = sites.active ? `${sites.active} sitio(s) en marcha` : null;
    }
    out.push({ kind: 'php', version, state, detail, extensions });
  }
  return out;
}

export async function nodeRuntimes(ctx: Ctx, host: Host): Promise<SoftwareRuntime[]> {
  const out: SoftwareRuntime[] = [];
  if (host.packages.has('nodejs') || host.findBin('node')) {
    const r = host.findBin('node') ? await ctx.exec.run('node', ['-v'], { allowFailure: true, timeoutMs: 10_000 }) : null;
    const version = /v([\d.]+)/.exec(r?.stdout ?? '')?.[1] ?? host.packages.get('nodejs')?.version ?? '?';
    const problems = [r?.code === 0 ? null : 'el programa node no funciona', host.findBin('npm') ? null : 'falta npm'].filter(Boolean);
    out.push({ kind: 'node', version, state: problems.length ? 'incomplete' : 'installed', detail: problems.join('; ') || 'Versión del sistema', extensions: [] });
  }
  for (const v of await nodeVersions()) {
    out.push({ kind: 'node', version: v, state: 'installed', detail: 'Instalada desde el panel', extensions: [] });
  }
  return out;
}

/**
 * Cada versión de .NET presente, según sus paquetes y lo que informa el propio programa.
 * Está completa con SDK, runtime y ASP.NET Core.
 */
export async function dotnetRuntimes(ctx: Ctx, host: Host): Promise<SoftwareRuntime[]> {
  let sdks = '';
  let runtimes = '';
  let broken = false;
  if (host.findBin('dotnet')) {
    const list = async (arg: string) => {
      const r = await ctx.exec.run('dotnet', [arg], { allowFailure: true, timeoutMs: 10_000 });
      if (r.code !== 0 && !notRunnable(r.code, `${r.stderr}${r.stdout}`)) broken = true;
      return r.stdout;
    };
    sdks = await list('--list-sdks');
    runtimes = await list('--list-runtimes');
  }
  const found = parseDotnetList(sdks, runtimes);
  const out: SoftwareRuntime[] = [];
  for (const v of DOTNET_VERSIONS) {
    const { sdk, runtime, aspnet } = found[v];
    const names = [...host.packages.keys()].filter((n) => new RegExp(`^(dotnet-sdk|dotnet-runtime|aspnetcore-runtime)-${v}\\.0$`).test(n));
    if (!names.length && !sdk && !runtime && !aspnet) continue;
    const problems: string[] = [];
    if (broken) problems.push('el programa dotnet no funciona');
    if (!sdk) problems.push('falta el SDK');
    if (!runtime) problems.push('falta el runtime de .NET');
    if (!aspnet) problems.push('falta el runtime de ASP.NET Core');
    for (const n of names) if (host.packages.get(n)?.broken) problems.push(`el paquete ${n} quedó a medio instalar`);
    out.push({
      kind: 'dotnet',
      version: runtime ?? host.packages.get(names[0] ?? '')?.version ?? v,
      state: problems.length ? 'incomplete' : 'installed',
      detail: problems.join('; ') || `SDK ${sdk} · ASP.NET Core ${aspnet}`,
      extensions: [],
    });
  }
  return out;
}

/** Un componente por versión de .NET: cada una se instala y se comprueba por separado. */
function dotnetComponents(ctx: Ctx, runtimes: SoftwareRuntime[]): SoftwareComponent[] {
  // La instalación desde el panel está preparada en estas distribuciones; la detección, en todas.
  const installable = ['almalinux', 'ubuntu', 'debian'].includes(ctx.platform.osId);
  return DOTNET_VERSIONS.map((v) => {
    const r = runtimes.find((x) => x.version === v || x.version.startsWith(`${v}.`));
    return {
      id: `dotnet${v}`,
      label: `.NET ${v} (ASP.NET Core)`,
      state: r?.state ?? 'not_installed',
      installed: Boolean(r),
      installable,
      version: r?.version ?? null,
      detail: r ? r.detail : installable ? null : 'La instalación desde el panel solo está preparada en AlmaLinux, Ubuntu y Debian',
    };
  });
}

const SEVERITY: SoftwareState[] = ['failed', 'config_error', 'incomplete', 'running', 'installed'];

/** Resumen de varias versiones en un solo componente: manda el estado que más atención pide. */
function summary(id: string, label: string, runtimes: SoftwareRuntime[], installable: boolean): SoftwareComponent {
  const state = SEVERITY.find((s) => runtimes.some((r) => r.state === s)) ?? 'not_installed';
  const bad = runtimes.filter((r) => ['failed', 'config_error', 'incomplete'].includes(r.state));
  return {
    id,
    label,
    state,
    installed: runtimes.length > 0,
    installable,
    version: runtimes.map((r) => r.version).join(', ') || null,
    detail: bad.map((r) => `${r.version}: ${r.detail}`).join(' · ') || null,
  };
}

/** Un componente que no se pudo examinar no debe ocultar el estado de todos los demás. */
function unverifiable(spec: Spec, error: unknown): SoftwareComponent {
  const detail = `No se pudo comprobar: ${error instanceof Error ? error.message : String(error)}`;
  return { id: spec.id, label: spec.label, state: 'config_error', detail, version: null, installed: false, installable: false };
}

export async function inventory(ctx: Ctx): Promise<{ components: SoftwareComponent[]; runtimes: SoftwareRuntime[] }> {
  const host = await readHost(ctx);
  const [php, node, dotnet, rest] = await Promise.all([
    phpRuntimes(ctx, host),
    nodeRuntimes(ctx, host),
    dotnetRuntimes(ctx, host),
    Promise.all(CATALOG.map((s) => inspect(ctx, s, host).catch((e: unknown) => unverifiable(s, e)))),
  ]);
  const installable = ctx.platform.family !== 'unknown';
  const components = [
    rest[0]!,
    summary('php', 'PHP-FPM', php, installable),
    summary('nodejs', 'Node.js', node, installable),
    ...dotnetComponents(ctx, dotnet),
    ...rest.slice(1),
  ];
  return { components, runtimes: [...php, ...node, ...dotnet] };
}

export async function inspectById(ctx: Ctx, id: string): Promise<SoftwareComponent | null> {
  const spec = CATALOG.find((s) => s.id === id);
  if (spec) return inspect(ctx, spec, await readHost(ctx));
  if (id === 'php' || id === 'nodejs' || DOTNET_VERSIONS.some((v) => id === `dotnet${v}`)) return (await inventory(ctx)).components.find((c) => c.id === id) ?? null;
  return null;
}
