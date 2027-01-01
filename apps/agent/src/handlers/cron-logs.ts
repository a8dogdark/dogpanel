import { ensureSiteFolder } from '../site-folders.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { cronUnitName, renderCronUnit, type AccountLimits, type LogSource, appUnitName } from '@dogpanel/shared';
import { applySlice } from './runtime.js';
import { SLUG_RE } from '@dogpanel/shared';
import { AgentError, chown, ensureDir, PATHS, type Ctx, RUNTIME_PATH } from '../context.js';
import { atomicWrite, exists, tailFile } from '../fsutil.js';

// ───────────────────────────── Cron ─────────────────────────────

export const CRON_WRAPPER = '/usr/lib/dogpanel/cron-wrapper';

interface CronJob {
  id: string;
  slug: string;
  schedule: string;
  command: string;
  enabled: boolean;
  account?: AccountLimits | null;
  readOnly?: boolean;
}

/**
 * Sincroniza /etc/cron.d/dogpanel-jobs con el conjunto completo de tareas.
 * Cada tarea:
 *  - se ejecuta SIEMPRE como el usuario del sitio (nunca root);
 *  - su comando se guarda en /etc/dogpanel/cron/<id>.sh (propiedad de root, no editable por el sitio);
 *  - su salida y código de salida se registran en <logDir>/cron/<id>.log mediante el wrapper.
 */
export async function cronSync(ctx: Ctx, p: { jobs: CronJob[] }) {
  const scriptsDir = ctx.sys(PATHS.cronScriptsDir);
  const logDir = path.join(ctx.config.logDir, 'cron');
  await ensureDir(scriptsDir, 0o755);
  await ensureDir(logDir, 0o755);
  const lines = ['# Generado por DOGPANEL — no editar manualmente.', 'SHELL=/bin/sh', 'PATH=/usr/local/bin:/usr/bin:/bin', ''];
  const keep = new Set<string>();
  const unitDir = ctx.sys(PATHS.systemdDir);
  await ensureDir(unitDir, 0o755);
  for (const j of p.jobs) {
    keep.add(`${j.id}.sh`);
    const siteDir = ctx.siteDir(j.slug);
    const user = ctx.siteUser(j.slug);
    // La unidad de la tarea monta tmp/: los sitios estáticos no la tienen hasta que hace falta.
    if (await exists(siteDir)) await ensureSiteFolder(ctx, j.slug, 'tmp', 0o2770);
    // La carpeta de la aplicación se lee de su unidad al ejecutar: el usuario puede cambiarla.
    const appUnit = path.join(unitDir, appUnitName(j.slug));
    const script = `#!/bin/sh\n# DOGPANEL cron ${j.id} (${j.slug})\numask 007\nPATH='${RUNTIME_PATH}'; export PATH\nd=$(sed -n 's/^# dp-appdir: //p' '${appUnit}' 2>/dev/null)\ncd '${siteDir}'/"\${d:-app}" 2>/dev/null || { [ -f '${siteDir}/public_html/artisan' ] && cd '${siteDir}/public_html'; } || cd '${siteDir}' || exit 1\n${j.command}\n`;
    // Legible solo por el propio sitio: los comandos pueden llevar contraseñas.
    const scriptFile = path.join(scriptsDir, `${j.id}.sh`);
    await atomicWrite(scriptFile, script, 0o750);
    await chown(ctx, scriptFile, `root:${user}`);
    const logFile = path.join(logDir, `${j.id}.log`);
    if (!(await exists(logFile))) await fs.writeFile(logFile, '', { mode: 0o640 });
    await chown(ctx, logFile, `${user}:${user}`);
    await applySlice(ctx, j.account);
    await atomicWrite(
      path.join(unitDir, cronUnitName(j.id)),
      renderCronUnit({ id: j.id, user, siteDir, logFile, account: j.account ?? null, readOnly: j.readOnly ?? false }),
      0o644,
    );
    if (j.enabled) {
      // Normaliza espacios para impedir saltos de línea dentro de la expresión.
      const schedule = j.schedule.trim().split(/\s+/).join(' ');
      // cron (root) solo arranca la unidad; la tarea corre como el usuario del sitio, aislada y
      // dentro de los límites de la cuenta.
      lines.push(`${schedule} root systemctl start --no-block ${cronUnitName(j.id)}`);
    } else {
      lines.push(`# (desactivada) ${j.id}`);
    }
  }
  lines.push('');
  await atomicWrite(ctx.sys(PATHS.cronFile), lines.join('\n'), 0o644);
  for (const f of await fs.readdir(scriptsDir)) {
    if (f.endsWith('.sh') && !keep.has(f)) await fs.rm(path.join(scriptsDir, f), { force: true });
  }
  for (const f of await fs.readdir(unitDir)) {
    const m = /^dogpanel-cron-([0-9a-f-]+)\.service$/.exec(f);
    if (m?.[1] && !keep.has(`${m[1]}.sh`)) await fs.rm(path.join(unitDir, f), { force: true });
  }
  await ctx.exec.run('systemctl', ['daemon-reload'], { mutating: true, allowFailure: true });
  return { jobs: p.jobs.length, file: PATHS.cronFile };
}

export async function cronHistory(ctx: Ctx, p: { id: string; lines: number }) {
  const file = path.join(ctx.config.logDir, 'cron', `${p.id}.log`);
  if (!(await exists(file))) return { runs: [], output: [] };
  const raw = await tailFile(file, p.lines * 20);
  const runs: Array<{ startedAt: string; finishedAt: string | null; exitCode: number | null; output: string[] }> = [];
  let cur: (typeof runs)[number] | null = null;
  for (const l of raw) {
    const s = /^=== START (\S+)/.exec(l);
    const e = /^=== END (\S+) exit=(\d+)/.exec(l);
    if (s?.[1]) {
      cur = { startedAt: s[1], finishedAt: null, exitCode: null, output: [] };
      runs.push(cur);
    } else if (e?.[1] && cur) {
      cur.finishedAt = e[1];
      cur.exitCode = Number(e[2]);
      cur = null;
    } else if (cur && cur.output.length < 200) {
      cur.output.push(l);
    }
  }
  return { runs: runs.slice(-p.lines).reverse() };
}

// ───────────────────────────── Logs ─────────────────────────────

const JOURNAL_UNITS = ['nginx', 'postgresql', 'mariadb', 'mysql', 'ssh', 'sshd', 'cron', 'crond', 'fail2ban', 'dogpanel-api', 'dogpanel-agent'];

type Resolved = { kind: 'file'; path: string } | { kind: 'journal'; unit: string | null };

async function siteLogSources(ctx: Ctx): Promise<LogSource[]> {
  const out: LogSource[] = [];
  const slugs = await fs.readdir(ctx.config.sitesRoot).catch(() => [] as string[]);
  for (const slug of slugs) {
    if (!SLUG_RE.test(slug)) continue;
    for (const [kind, label] of [
      ['access', 'acceso'],
      ['error', 'errores'],
      ['app', 'aplicación'],
      ['php-error', 'PHP'],
      ['apache-error', 'Apache'],
    ] as const) {
      if (await exists(path.join(ctx.config.sitesRoot, slug, 'logs', `${kind}.log`))) {
        out.push({ id: `site:${slug}:${kind}`, label: `${slug} — ${label}`, group: 'app' });
      }
    }
  }
  return out;
}

function staticSources(ctx: Ctx): Array<LogSource & { resolve: Resolved }> {
  return [
    { id: 'journal', label: 'Journal del sistema', group: 'system', resolve: { kind: 'journal', unit: null } },
    { id: 'syslog', label: 'Syslog', group: 'system', resolve: { kind: 'file', path: ctx.platform.family === 'rhel' ? '/var/log/messages' : '/var/log/syslog' } },
    { id: 'auth', label: 'Autenticación', group: 'security', resolve: { kind: 'file', path: ctx.platform.authLog } },
    { id: 'fail2ban', label: 'Fail2ban', group: 'security', resolve: { kind: 'file', path: '/var/log/fail2ban.log' } },
    { id: 'nginx:access', label: 'Nginx — acceso', group: 'nginx', resolve: { kind: 'file', path: '/var/log/nginx/access.log' } },
    { id: 'nginx:error', label: 'Nginx — errores', group: 'nginx', resolve: { kind: 'file', path: '/var/log/nginx/error.log' } },
    { id: 'nginx:panel', label: 'Nginx — panel', group: 'nginx', resolve: { kind: 'file', path: '/var/log/nginx/dogpanel-access.log' } },
    { id: 'panel:api', label: 'DOGPANEL — API', group: 'panel', resolve: { kind: 'file', path: path.join(ctx.config.logDir, 'api.log') } },
    { id: 'panel:agent', label: 'DOGPANEL — auditoría del agente', group: 'panel', resolve: { kind: 'file', path: path.join(ctx.config.logDir, 'agent-audit.log') } },
    { id: 'panel:install', label: 'DOGPANEL — instalador', group: 'panel', resolve: { kind: 'file', path: path.join(ctx.config.logDir, 'install.log') } },
    ...JOURNAL_UNITS.map((u) => ({ id: `unit:${u}`, label: `Servicio ${u}`, group: 'service' as const, resolve: { kind: 'journal' as const, unit: u } })),
  ];
}

export async function logSources(ctx: Ctx): Promise<LogSource[]> {
  const out: LogSource[] = [];
  for (const s of staticSources(ctx)) {
    if (s.resolve.kind === 'file' && !(await exists(s.resolve.path))) continue;
    out.push({ id: s.id, label: s.label, group: s.group });
  }
  return [...out, ...(await siteLogSources(ctx))];
}

function resolveSource(ctx: Ctx, id: string): Resolved {
  const st = staticSources(ctx).find((s) => s.id === id);
  if (st) return st.resolve;
  const m = /^site:([a-z][a-z0-9-]{0,39}):(access|error|app|php-error|apache-error)$/.exec(id);
  if (m?.[1] && m[2]) return { kind: 'file', path: path.join(ctx.siteDir(m[1]), 'logs', `${m[2]}.log`) };
  throw new AgentError('LOG_NOT_ALLOWED', 'Fuente de log no permitida');
}

export async function logRead(ctx: Ctx, p: { source: string; lines: number }) {
  const r = resolveSource(ctx, p.source);
  if (r.kind === 'journal') {
    const args = ['--no-pager', '-n', String(p.lines), '-o', 'short-iso'];
    if (r.unit) args.push('-u', `${r.unit}.service`);
    const out = await ctx.exec.run('journalctl', args, { allowFailure: true, timeoutMs: 20_000 });
    return { source: p.source, lines: out.stdout.split('\n').filter(Boolean) };
  }
  if (!(await exists(r.path))) return { source: p.source, lines: [], missing: true };
  return { source: p.source, lines: await tailFile(r.path, p.lines) };
}
