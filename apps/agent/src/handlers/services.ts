import { promises as fs } from 'node:fs';
import type { ServiceStatus } from '@dogpanel/shared';
import { SERVICE_NAME_RE } from '@dogpanel/shared';
import { AgentError, type Ctx } from '../context.js';

/**
 * Lista blanca de servicios que el panel puede consultar/controlar.
 * Cualquier otro nombre es rechazado.
 */
const STATIC_SERVICES: Array<{ name: string; label: string; protect?: 'nostop' | 'readonly' }> = [
  { name: 'nginx', label: 'Nginx' },
  { name: 'postgresql', label: 'PostgreSQL', protect: 'nostop' },
  { name: 'mariadb', label: 'MariaDB' },
  { name: 'mysql', label: 'MySQL' },
  { name: 'ssh', label: 'OpenSSH', protect: 'nostop' },
  { name: 'sshd', label: 'OpenSSH', protect: 'nostop' },
  { name: 'cron', label: 'Cron' },
  { name: 'crond', label: 'Cron' },
  { name: 'fail2ban', label: 'Fail2ban' },
  { name: 'ufw', label: 'UFW', protect: 'nostop' },
  { name: 'firewalld', label: 'firewalld', protect: 'nostop' },
  { name: 'redis-server', label: 'Redis' },
  { name: 'redis', label: 'Redis' },
  { name: 'php-fpm', label: 'PHP-FPM' },
  { name: 'named', label: 'DNS (BIND)' },
  { name: 'postfix', label: 'Postfix' },
  { name: 'dovecot', label: 'Dovecot' },
  { name: 'rspamd', label: 'Rspamd' },
  { name: 'dogpanel-dbadmin', label: 'phpMyAdmin y Adminer' },
  { name: 'dogpanel-netguard', label: 'Aislamiento de puertos', protect: 'readonly' },
  { name: 'dogpanel-api', label: 'DOGPANEL API', protect: 'readonly' },
  { name: 'dogpanel-agent', label: 'DOGPANEL Agente', protect: 'readonly' },
];

function dynamicLabel(name: string): string | null {
  const php = /^php(\d\.\d)-fpm$/.exec(name);
  if (php) return `PHP ${php[1]} FPM`;
  const app = /^dogpanel-app-([a-z][a-z0-9-]{0,39})$/.exec(name);
  if (app) return `App ${app[1]}`;
  const remi = /^php(\d)(\d)-php-fpm$/.exec(name);
  if (remi) return `PHP ${remi[1]}.${remi[2]} FPM`;
  const site = /^dogpanel-(php|web)-([a-z][a-z0-9-]{0,39})$/.exec(name);
  if (site) return `${site[1] === 'php' ? 'PHP' : 'Apache'} ${site[2]}`;
  return null;
}

export function serviceAllowed(name: string): { label: string; protect?: 'nostop' | 'readonly' } | null {
  if (!SERVICE_NAME_RE.test(name)) return null;
  const s = STATIC_SERVICES.find((x) => x.name === name);
  if (s) return s;
  const label = dynamicLabel(name);
  return label ? { label } : null;
}

export async function unitStatus(ctx: Ctx, name: string): Promise<Omit<ServiceStatus, 'label' | 'protected'>> {
  if (!ctx.platform.systemd) {
    return { name, installed: false, active: 'unknown', sub: 'unknown', enabled: 'unknown', description: 'systemd no disponible' };
  }
  const r = await ctx.exec.run(
    'systemctl',
    ['show', `${name}.service`, '--no-pager', '--property=LoadState,ActiveState,SubState,UnitFileState,Description'],
    { allowFailure: true, timeoutMs: 10_000 },
  );
  const kv: Record<string, string> = {};
  for (const l of r.stdout.split('\n')) {
    const i = l.indexOf('=');
    if (i > 0) kv[l.slice(0, i)] = l.slice(i + 1);
  }
  return {
    name,
    installed: kv.LoadState === 'loaded',
    active: kv.ActiveState ?? 'unknown',
    sub: kv.SubState ?? 'unknown',
    enabled: kv.UnitFileState ?? 'unknown',
    description: kv.Description ?? '',
  };
}

async function candidateNames(): Promise<string[]> {
  const names = STATIC_SERVICES.map((s) => s.name);
  const php = await fs.readdir('/etc/php').catch(() => [] as string[]);
  for (const v of php) if (/^\d\.\d$/.test(v)) names.push(`php${v}-fpm`);
  for (const d of await fs.readdir('/opt/remi').catch(() => [] as string[])) if (/^php\d\d$/.test(d)) names.push(`${d}-php-fpm`);
  const units = await fs.readdir('/etc/systemd/system').catch(() => [] as string[]);
  for (const u of units) {
    const m = /^(dogpanel-(?:app|php|web)-[a-z][a-z0-9-]{0,39})\.service$/.exec(u);
    if (m?.[1]) names.push(m[1]);
  }
  return [...new Set(names)];
}

export async function list(ctx: Ctx): Promise<ServiceStatus[]> {
  const names = await candidateNames();
  const all = await Promise.all(
    names.map(async (n) => {
      const st = await unitStatus(ctx, n);
      const meta = serviceAllowed(n);
      return { ...st, label: meta?.label ?? n, protected: Boolean(meta?.protect) };
    }),
  );
  return all.filter((s) => s.installed);
}

export async function control(ctx: Ctx, p: { name: string; action: 'start' | 'stop' | 'restart' | 'reload' }) {
  const meta = serviceAllowed(p.name);
  if (!meta) throw new AgentError('SERVICE_NOT_ALLOWED', `Servicio no permitido: ${p.name}`);
  if (meta.protect === 'readonly') throw new AgentError('SERVICE_PROTECTED', 'Los servicios del panel no pueden controlarse desde el propio panel');
  if (meta.protect === 'nostop' && p.action === 'stop') {
    throw new AgentError('SERVICE_PROTECTED', `${meta.label} no puede detenerse desde el panel (riesgo de perder acceso)`);
  }
  if (p.name === 'nginx' && (p.action === 'reload' || p.action === 'restart')) {
    const t = await ctx.exec.run('nginx', ['-t'], { allowFailure: true });
    if (t.code !== 0 && !t.dryRun) throw new AgentError('NGINX_INVALID', `Configuración de Nginx inválida:\n${t.stderr}`);
  }
  const r = await ctx.exec.run('systemctl', [p.action, `${p.name}.service`], { mutating: true, timeoutMs: 90_000 });
  return { dryRun: r.dryRun, status: await unitStatus(ctx, p.name) };
}

export async function diagnose(ctx: Ctx, p: { name: string }) {
  const meta = serviceAllowed(p.name);
  if (!meta) throw new AgentError('SERVICE_NOT_ALLOWED', `Servicio no permitido: ${p.name}`);
  const status = await unitStatus(ctx, p.name);
  const journal = await ctx.exec.run('journalctl', ['-u', `${p.name}.service`, '-n', '60', '--no-pager', '-o', 'short-iso'], {
    allowFailure: true,
    timeoutMs: 15_000,
  });
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];
  checks.push({ name: 'Unidad cargada', ok: status.installed, detail: status.installed ? 'Sí' : 'No encontrada' });
  checks.push({ name: 'En ejecución', ok: status.active === 'active', detail: `${status.active} (${status.sub})` });
  checks.push({ name: 'Arranque automático', ok: status.enabled === 'enabled', detail: status.enabled });
  if (p.name === 'nginx') {
    const t = await ctx.exec.run('nginx', ['-t'], { allowFailure: true });
    checks.push({ name: 'Sintaxis (nginx -t)', ok: t.code === 0, detail: t.stderr.trim() });
  }
  if (p.name === 'sshd' || p.name === 'ssh') {
    const t = await ctx.exec.run('sshd', ['-t'], { allowFailure: true });
    checks.push({ name: 'Sintaxis (sshd -t)', ok: t.code === 0, detail: t.stderr.trim() || 'OK' });
  }
  return { status: { ...status, label: meta.label, protected: Boolean(meta.protect) }, checks, journal: journal.stdout.split('\n').filter(Boolean) };
}
