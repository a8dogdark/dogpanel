import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import type { ListeningPort } from '@dogpanel/shared';
import { AgentError, type Ctx } from '../context.js';
import { runDnf, runTransient } from '../transient.js';
import { hasBinary } from '../exec.js';
import { detectFirewall } from './system.js';
import { detectPhpVersions } from '../platform.js';
import { inspectById, inventory } from '../software.js';

// ───────────────────────────── Firewall ─────────────────────────────

export async function firewall(ctx: Ctx) {
  const backend = await detectFirewall();
  if (backend === 'ufw') {
    const r = await ctx.exec.run('ufw', ['status', 'numbered'], { allowFailure: true });
    const active = /Status:\s*active/i.test(r.stdout);
    const rules = r.stdout
      .split('\n')
      .filter((l) => /^\[\s*\d+\]/.test(l))
      .map((l) => l.replace(/^\[\s*\d+\]\s*/, '').trim());
    return { backend, active, rules, raw: (r.stdout || r.stderr).trim(), manageable: true };
  }
  if (backend === 'firewalld') {
    const s = await ctx.exec.run('firewall-cmd', ['--state'], { allowFailure: true });
    const l = await ctx.exec.run('firewall-cmd', ['--list-all'], { allowFailure: true });
    const ports = /ports:\s*(.*)/.exec(l.stdout)?.[1]?.trim().split(/\s+/).filter(Boolean) ?? [];
    const rich = l.stdout.split('\n').filter((x) => x.trim().startsWith('rule ')).map((x) => x.trim());
    return { backend, active: s.stdout.trim() === 'running', rules: [...ports, ...rich], raw: l.stdout.trim(), manageable: true };
  }
  if (backend === 'nftables') {
    const r = await ctx.exec.run('nft', ['list', 'ruleset'], { allowFailure: true });
    return { backend, active: r.stdout.trim().length > 0, rules: [], raw: r.stdout.trim().slice(0, 20_000), manageable: false };
  }
  return { backend, active: false, rules: [], raw: '', manageable: false };
}

function protectedPort(ctx: Ctx, port: number): boolean {
  return port === 22 || port === ctx.config.panelPort;
}

export async function firewallAllow(ctx: Ctx, p: { port: number; protocol: 'tcp' | 'udp'; source: string | null }) {
  const backend = await detectFirewall();
  if (backend === 'ufw') {
    const args = ['allow', 'proto', p.protocol, 'from', p.source ?? 'any', 'to', 'any', 'port', String(p.port), 'comment', 'dogpanel'];
    const r = await ctx.exec.run('ufw', args, { mutating: true });
    return { applied: true, dryRun: r.dryRun };
  }
  if (backend === 'firewalld') {
    const args = p.source
      ? ['--permanent', `--add-rich-rule=rule family="${p.source.includes(':') ? 'ipv6' : 'ipv4'}" source address="${p.source}" port port="${p.port}" protocol="${p.protocol}" accept`]
      : ['--permanent', `--add-port=${p.port}/${p.protocol}`];
    const r = await ctx.exec.run('firewall-cmd', args, { mutating: true });
    await ctx.exec.run('firewall-cmd', ['--reload'], { mutating: true });
    return { applied: true, dryRun: r.dryRun };
  }
  throw new AgentError('FIREWALL_UNSUPPORTED', `La gestión automática de reglas no está soportada para "${backend}". Configure las reglas manualmente.`);
}

export async function firewallRemove(ctx: Ctx, p: { port: number; protocol: 'tcp' | 'udp'; source: string | null }) {
  if (protectedPort(ctx, p.port)) {
    throw new AgentError('PROTECTED', 'No se pueden eliminar desde el panel las reglas de SSH ni del puerto del panel (riesgo de bloqueo)');
  }
  const backend = await detectFirewall();
  if (backend === 'ufw') {
    const args = ['delete', 'allow', 'proto', p.protocol, 'from', p.source ?? 'any', 'to', 'any', 'port', String(p.port)];
    const r = await ctx.exec.run('ufw', args, { mutating: true });
    return { removed: true, dryRun: r.dryRun };
  }
  if (backend === 'firewalld') {
    const args = p.source
      ? ['--permanent', `--remove-rich-rule=rule family="${p.source.includes(':') ? 'ipv6' : 'ipv4'}" source address="${p.source}" port port="${p.port}" protocol="${p.protocol}" accept`]
      : ['--permanent', `--remove-port=${p.port}/${p.protocol}`];
    const r = await ctx.exec.run('firewall-cmd', args, { mutating: true });
    await ctx.exec.run('firewall-cmd', ['--reload'], { mutating: true });
    return { removed: true, dryRun: r.dryRun };
  }
  throw new AgentError('FIREWALL_UNSUPPORTED', `La gestión automática de reglas no está soportada para "${backend}".`);
}

export async function ports(ctx: Ctx): Promise<{ ports: ListeningPort[] }> {
  const r = await ctx.exec.run('ss', ['-H', '-tulnp'], { allowFailure: true });
  const out: ListeningPort[] = [];
  for (const line of r.stdout.split('\n')) {
    const f = line.trim().split(/\s+/);
    if (f.length < 5) continue;
    const local = f[4] ?? '';
    const idx = local.lastIndexOf(':');
    const port = Number(local.slice(idx + 1));
    if (!Number.isFinite(port)) continue;
    const proc = /users:\(\("([^"]+)"/.exec(line)?.[1] ?? '';
    out.push({ protocol: f[0] ?? '', address: local.slice(0, idx), port, process: proc });
  }
  const uniq = new Map(out.map((p) => [`${p.protocol}/${p.address}/${p.port}`, p]));
  return { ports: [...uniq.values()].sort((a, b) => a.port - b.port) };
}

export async function fail2ban(ctx: Ctx) {
  if (!hasBinary('fail2ban-client')) return { installed: false, jails: [] };
  const r = await ctx.exec.run('fail2ban-client', ['status'], { allowFailure: true });
  const list = /Jail list:\s*(.*)/.exec(r.stdout)?.[1]?.split(',').map((s) => s.trim()).filter((s) => /^[A-Za-z0-9_.-]+$/.test(s)) ?? [];
  const jails = [];
  for (const j of list) {
    const s = await ctx.exec.run('fail2ban-client', ['status', j], { allowFailure: true });
    jails.push({
      name: j,
      currentlyBanned: Number(/Currently banned:\s*(\d+)/.exec(s.stdout)?.[1] ?? 0),
      totalBanned: Number(/Total banned:\s*(\d+)/.exec(s.stdout)?.[1] ?? 0),
      bannedIps: /Banned IP list:\s*(.*)/.exec(s.stdout)?.[1]?.trim().split(/\s+/).filter(Boolean) ?? [],
    });
  }
  return { installed: true, running: r.code === 0, jails };
}

// ───────────────────────────── Software ─────────────────────────────

interface Component {
  packages: { debian: string[]; rhel: string[] };
  service?: { debian: string; rhel: string };
}

/** Qué paquetes instala el panel. La detección vive en ../software.ts. */
const COMPONENTS: Record<string, Component> = {
  nginx: { packages: { debian: ['nginx'], rhel: ['nginx'] }, service: { debian: 'nginx', rhel: 'nginx' } },
  php: {
    packages: {
      debian: ['php-fpm', 'php-cli', 'php-mysql', 'php-pgsql', 'php-curl', 'php-gd', 'php-mbstring', 'php-xml', 'php-zip', 'php-intl'],
      rhel: ['php-fpm', 'php-cli', 'php-mysqlnd', 'php-pgsql', 'php-gd', 'php-mbstring', 'php-xml', 'php-intl'],
    },
  },
  nodejs: { packages: { debian: ['nodejs', 'npm'], rhel: ['nodejs', 'npm'] } },
  // AlmaLinux (AppStream), Ubuntu (archivo propio) y Debian (repositorio oficial de Microsoft).
  dotnet8: { packages: { debian: ['dotnet-sdk-8.0', 'aspnetcore-runtime-8.0'], rhel: ['dotnet-sdk-8.0', 'aspnetcore-runtime-8.0'] } },
  dotnet10: { packages: { debian: ['dotnet-sdk-10.0', 'aspnetcore-runtime-10.0'], rhel: ['dotnet-sdk-10.0', 'aspnetcore-runtime-10.0'] } },
  python: { packages: { debian: ['python3', 'python3-venv', 'python3-pip'], rhel: ['python3', 'python3-pip'] } },
  mariadb: { packages: { debian: ['mariadb-server', 'mariadb-client'], rhel: ['mariadb-server'] }, service: { debian: 'mariadb', rhel: 'mariadb' } },
  postgresql: { packages: { debian: ['postgresql'], rhel: ['postgresql-server'] }, service: { debian: 'postgresql', rhel: 'postgresql' } },
  certbot: { packages: { debian: ['certbot'], rhel: ['certbot'] } },
  fail2ban: { packages: { debian: ['fail2ban'], rhel: ['fail2ban'] }, service: { debian: 'fail2ban', rhel: 'fail2ban' } },
  openssl: { packages: { debian: ['openssl'], rhel: ['openssl'] } },
};

/** Componentes opcionales: los instala installer/component.sh, la única implementación. */
const OPTIONAL = ['apache', 'dbadmin', 'dns', 'mail'];

export async function softwareDetect(ctx: Ctx) {
  const found = await inventory(ctx);
  return { ...found, phpVersions: await detectPhpVersions(ctx.platform), packageManager: ctx.platform.packageManager };
}

/** Instalar no basta: se comprueba lo que quedó en el equipo y un problema es un error de la tarea. */
async function verifyInstalled(ctx: Ctx, id: string): Promise<void> {
  ctx.operation?.emit('Comprobando que la instalación ha quedado operativa', { stage: 'verifying' });
  let c = await inspectById(ctx, id);
  // Recién arrancado, un servicio puede estar "activo" unos segundos antes de responder (Fail2ban).
  for (let i = 0; i < 10 && c?.state === 'failed' && !ctx.exec.isSandbox; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    c = await inspectById(ctx, id);
  }
  if (c) ctx.operation?.emit(`Estado detectado de ${c.label}: ${c.state}${c.version ? ` (versión ${c.version})` : ''}${c.detail ? ` — ${c.detail}` : ''}`);
  if (c && ['not_installed', 'incomplete', 'config_error', 'failed', 'stopped'].includes(c.state)) {
    const why = c.detail ?? 'no se detecta tras la instalación';
    throw new AgentError('VERIFY_FAILED', `${c.label} se instaló pero no quedó operativo: ${why}`);
  }
}

/** Flujos de módulos de AlmaLinux cuyas versiones por defecto están obsoletas. */
const ALMA_STREAMS: Record<string, Record<string, string>> = {
  '8': { php: 'php:8.2', nodejs: 'nodejs:22', mariadb: 'mariadb:10.11' },
  '9': { php: 'php:8.2', nodejs: 'nodejs:22' },
};

/** Habilita repositorios/módulos necesarios en AlmaLinux y devuelve los paquetes a instalar. */
async function prepareAlmaInstall(ctx: Ctx, component: string, pkgs: string[]): Promise<string[]> {
  if (component === 'certbot' || component === 'fail2ban') {
    await runDnf(ctx, ['install', '-y', '-q', 'epel-release'], { timeoutMs: 600_000 });
  }
  const stream = ALMA_STREAMS[ctx.platform.osVersion.split('.')[0] ?? '']?.[component];
  if (stream) {
    // Falla si el administrador ya habilitó otro flujo: se respeta su elección.
    await runDnf(ctx, ['module', 'enable', '-y', '-q', stream], { allowFailure: true, timeoutMs: 600_000 });
  }
  if (component === 'php') return [...pkgs, 'php-pecl-zip'];
  if (component === 'fail2ban') {
    // El metapaquete arrastra firewalld; solo se usa si firewalld ya está en marcha.
    const fw = await ctx.exec.run('systemctl', ['is-active', 'firewalld.service'], { allowFailure: true });
    return fw.stdout.trim() === 'active' ? pkgs : ['fail2ban-server'];
  }
  return pkgs;
}

const DOTNET_DISTROS = ['almalinux', 'ubuntu', 'debian'];

/** Debian no distribuye .NET: se añade el repositorio oficial de Microsoft (paquetes firmados), por HTTPS. */
async function addMicrosoftRepo(ctx: Ctx, env: Record<string, string>): Promise<void> {
  const have = await ctx.exec.run('dpkg-query', ['-W', '-f=${Status}', 'packages-microsoft-prod'], { allowFailure: true });
  if (have.stdout.includes('install ok installed')) return;
  const major = ctx.platform.osVersion.split('.')[0] ?? '';
  if (!/^\d{2}$/.test(major)) throw new AgentError('UNSUPPORTED', 'No se reconoce la versión de Debian');
  // Fuera de /tmp: el del agente es privado y APT puede ejecutarse en otra unidad que no lo ve.
  // En modo sandbox nada se ejecuta y no hay por qué (ni permisos para) escribir en /var/cache.
  const dir = await fs.mkdtemp(path.join(ctx.exec.isSandbox ? os.tmpdir() : '/var/cache', 'dp-msrepo-'));
  try {
    const deb = path.join(dir, 'packages-microsoft-prod.deb');
    const url = `https://packages.microsoft.com/config/debian/${major}/packages-microsoft-prod.deb`;
    await ctx.exec.run('curl', ['--fail', '--silent', '--show-error', '--location', '--proto', '=https', '-o', deb, url], { mutating: true, timeoutMs: 120_000 });
    await fs.chmod(dir, 0o755);
    await ctx.exec.run('apt-get', ['install', '-y', '-q', deb], { mutating: true, env, timeoutMs: 600_000 });
    await ctx.exec.run('apt-get', ['update', '-q'], { mutating: true, env, timeoutMs: 600_000 });
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

/** El paquete de RHEL escucha en todas las interfaces; las bases de los clientes son locales. */
async function bindMariadbLocal(): Promise<void> {
  const dir = '/etc/my.cnf.d';
  const names = await fs.readdir(dir).catch(() => [] as string[]);
  for (const file of ['/etc/my.cnf', ...names.map((n) => `${dir}/${n}`)]) {
    if (/^\s*(bind-address|skip-networking)/m.test(await fs.readFile(file, 'utf8').catch(() => ''))) return;
  }
  await fs.writeFile(`${dir}/zz-dogpanel.cnf`, '# DOGPANEL: solo conexiones locales.\n[mysqld]\nbind-address=127.0.0.1\n', { mode: 0o644 });
}

export async function softwareInstall(ctx: Ctx, p: { component: string }) {
  if (OPTIONAL.includes(p.component)) {
    const script = `${process.env.DOGPANEL_INSTALLER_DIR ?? '/opt/dogpanel/current/installer'}/component.sh`;
    // DP_PROGRESS: el instalador muestra también la salida de APT/DNF, no solo su resumen.
    const env = ctx.operation ? ['--setenv=DP_PROGRESS=1', '--setenv=PYTHONUNBUFFERED=1'] : [];
    const r = await runTransient(ctx, env, ['/usr/bin/env', 'bash', script, 'add', p.component], 1_800_000);
    if (r.code !== 0) throw new AgentError('EXEC_FAILED', (r.stdout + r.stderr).trim().split('\n').slice(-6).join('\n'));
    if (!r.dryRun) await verifyInstalled(ctx, p.component);
    return { installed: p.component, packages: [], dryRun: r.dryRun };
  }
  const c = COMPONENTS[p.component];
  if (!c) throw new AgentError('NOT_ALLOWED', 'Componente no permitido');
  const fam = ctx.platform.family;
  if (fam === 'unknown') throw new AgentError('UNSUPPORTED', 'Gestor de paquetes no soportado');
  const id = p.component;
  if (id.startsWith('dotnet') && !DOTNET_DISTROS.includes(ctx.platform.osId)) {
    throw new AgentError('UNSUPPORTED', 'La instalación de .NET desde el panel solo está preparada para AlmaLinux, Ubuntu y Debian');
  }
  let pkgs = c.packages[fam];
  let r;
  if (fam === 'debian') {
    const env = { DEBIAN_FRONTEND: 'noninteractive' };
    await ctx.exec.run('apt-get', ['update', '-q'], { mutating: true, env, timeoutMs: 600_000 });
    if (id.startsWith('dotnet') && ctx.platform.osId === 'debian') await addMicrosoftRepo(ctx, env);
    r = await ctx.exec.run('apt-get', ['install', '-y', '-q', '--no-install-recommends', ...pkgs], { mutating: true, env, timeoutMs: 1_800_000 });
  } else {
    if (ctx.platform.osId === 'almalinux') pkgs = await prepareAlmaInstall(ctx, id, pkgs);
    r = await runDnf(ctx, ['install', '-y', '-q', ...pkgs], { timeoutMs: 1_800_000 });
    if (id === 'postgresql') {
      // Fuera del agente: con NoNewPrivileges SELinux puede impedir que el script cambie de dominio.
      await runTransient(ctx, [], ['postgresql-setup', '--initdb'], 300_000);
    }
  }
  if (id === 'mariadb' && fam === 'rhel' && ctx.config.mode === 'production') await bindMariadbLocal();
  if (c.service) {
    await ctx.exec.run('systemctl', ['enable', '--now', `${c.service[fam]}.service`], { mutating: true, allowFailure: true });
  }
  if (ctx.platform.osId === 'almalinux') {
    // Los paquetes RPM no activan sus servicios al instalarse.
    const unit = id === 'php' ? 'php-fpm.service' : id === 'certbot' ? 'certbot-renew.timer' : null;
    if (unit) await ctx.exec.run('systemctl', ['enable', '--now', unit], { mutating: true, allowFailure: true });
  }
  if (!r.dryRun) await verifyInstalled(ctx, id);
  return { installed: id, packages: pkgs, dryRun: r.dryRun };
}
