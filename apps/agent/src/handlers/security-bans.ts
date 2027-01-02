import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { gunzip } from 'node:zlib';
import type { BanEvent, Fail2banState, JailState } from '@dogpanel/shared';
import { AgentError, ensureDir, type Ctx } from '../context.js';
import { hasBinary } from '../exec.js';
import { atomicWrite, readIfExists } from '../fsutil.js';

/**
 * Bloqueos de Fail2ban. El estado vigente se pregunta a fail2ban-client; el historial y el
 * número de detecciones salen de sus registros y del registro de solicitudes maliciosas.
 */

const TRUSTED_FILE = '/etc/fail2ban/jail.d/zz-dogpanel-trusted.conf';
const LOGS = { fail2ban: '/var/log/fail2ban.log', attacks: '/var/log/nginx/dogpanel-attacks.log' };
/** Lo que se lee como mucho de registros antiguos, para no cargar un equipo pequeño. */
const MAX_LOG_BYTES = 8 * 1024 * 1024;
const MAX_EVENTS = 4000;
const JAIL_NAME = /^[A-Za-z0-9_.-]+$/;

const client = (ctx: Ctx, args: string[], mutating = false) => ctx.exec.run('fail2ban-client', args, { allowFailure: true, mutating, timeoutMs: 60_000 });

const stamp = (date: string, time: string): string => new Date(`${date}T${time}`).toISOString();

/** Líneas de «fail2ban-client get <jail> banip --with-time»: «IP  fecha hora + segundos = fin». */
export function parseBanTimes(text: string): JailState['banned'] {
  const out: JailState['banned'] = [];
  for (const line of text.split('\n')) {
    const m = /^(\S+)\s+(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) \+ (-?\d+) = (\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d)/.exec(line.trim());
    if (m) out.push({ ip: m[1]!, bannedAt: stamp(m[2]!, m[3]!), expiresAt: Number(m[4]) < 0 ? null : stamp(m[5]!, m[6]!) });
  }
  return out;
}

/** Sirve para el archivo propio de Fail2ban y para la salida de journalctl. */
export function parseFail2banLog(text: string): BanEvent[] {
  const out: BanEvent[] = [];
  for (const line of text.split('\n')) {
    const m = /\[([A-Za-z0-9_.-]+)\] (Found|Ban|Restore Ban|Unban) ([0-9a-fA-F.:]+)\b/.exec(line);
    const at = /^(\d{4}-\d\d-\d\d)[ T](\d\d:\d\d:\d\d)(?:[,.]\d+)?([+-]\d\d:?\d\d)?/.exec(line);
    if (!m || !at) continue;
    // «Restore Ban» es el mismo bloqueo, repuesto tras reiniciar el servicio.
    if (m[2] === 'Restore Ban') continue;
    const zone = at[3] ? at[3].replace(/^([+-]\d\d)(\d\d)$/, '$1:$2') : '';
    out.push({ at: new Date(`${at[1]}T${at[2]}${zone}`).toISOString(), jail: m[1]!, type: m[2] as BanEvent['type'], ip: m[3]! });
  }
  return out;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Formato «dp_attack» de Nginx: IP [fecha] dp-attack regla estado método "host" "petición". */
export function parseAttackLog(text: string, jail: string): BanEvent[] {
  const out: BanEvent[] = [];
  for (const line of text.split('\n')) {
    const m = /^(\S+) \[(\d\d)\/(\w{3})\/(\d{4}):(\d\d:\d\d:\d\d) ([+-]\d\d)(\d\d)\] dp-attack ([a-z-]+) (\d{3}) (\S+) "([^"]*)" "(.*)"$/.exec(line);
    if (!m) continue;
    const month = String(MONTHS.indexOf(m[3]!) + 1).padStart(2, '0');
    out.push({
      at: new Date(`${m[4]}-${month}-${m[2]}T${m[5]}${m[6]}:${m[7]}`).toISOString(),
      jail,
      type: 'Attack',
      ip: m[1]!,
      rule: m[8]!,
      status: Number(m[9]),
      request: `${m[10]} ${m[11]}${m[12]}`.slice(0, 500),
    });
  }
  return out;
}

/** El registro actual y sus rotaciones (también comprimidas), hasta el tope de lectura. */
async function readRotated(file: string): Promise<string> {
  const dir = path.dirname(file);
  const base = path.basename(file);
  const names = (await fs.readdir(dir).catch(() => [] as string[])).filter((n) => n === base || new RegExp(`^${base.replace('.', '\\.')}([.-]\\d+)(\\.gz)?$`).test(n));
  const files = await Promise.all(names.map(async (n) => ({ file: path.join(dir, n), at: (await fs.stat(path.join(dir, n)).catch(() => null))?.mtimeMs ?? 0 })));
  const parts: string[] = [];
  let left = MAX_LOG_BYTES;
  for (const f of files.sort((a, b) => b.at - a.at)) {
    if (left <= 0) break;
    let data = await fs.readFile(f.file).catch(() => null);
    if (data && f.file.endsWith('.gz')) data = await promisify(gunzip)(data, { maxOutputLength: 64 * 1024 * 1024 }).catch(() => null);
    if (!data) continue;
    const part = data.subarray(Math.max(0, data.length - left));
    left -= part.length;
    parts.unshift(part.toString('utf8'));
  }
  return parts.join('\n');
}

async function jailNames(ctx: Ctx): Promise<{ running: boolean; names: string[] }> {
  const r = await client(ctx, ['status']);
  const names = /Jail list:\s*(.*)/.exec(r.stdout)?.[1]?.split(',').map((s) => s.trim()).filter((s) => JAIL_NAME.test(s)) ?? [];
  return { running: r.code === 0, names };
}

async function jailState(ctx: Ctx, name: string): Promise<JailState> {
  const s = (await client(ctx, ['status', name])).stdout;
  const num = (label: string) => Number(new RegExp(`${label}:\\s*(\\d+)`).exec(s)?.[1] ?? 0);
  let banned = parseBanTimes((await client(ctx, ['get', name, 'banip', '--with-time'])).stdout);
  // Fail2ban antiguos no conocen «--with-time»: se listan las direcciones sin fechas.
  const ips = /Banned IP list:\s*(.*)/.exec(s)?.[1]?.trim().split(/\s+/).filter(Boolean) ?? [];
  banned = ips.map((ip) => banned.find((b) => b.ip === ip) ?? { ip, bannedAt: null, expiresAt: null });
  return { name, currentlyFailed: num('Currently failed'), totalFailed: num('Total failed'), currentlyBanned: num('Currently banned'), totalBanned: num('Total banned'), banned };
}

async function trustedList(ctx: Ctx): Promise<string[]> {
  const line = /^dp_trusted\s*=(.*)$/m.exec((await readIfExists(ctx.sys(TRUSTED_FILE))) ?? '')?.[1];
  return line?.trim().split(/\s+/).filter(Boolean) ?? [];
}

export async function state(ctx: Ctx): Promise<Fail2banState> {
  const trusted = await trustedList(ctx);
  const attacks = parseAttackLog(await readRotated(ctx.sys(LOGS.attacks)), 'dogpanel-web');
  if (!hasBinary('fail2ban-client')) return { installed: false, running: false, jails: [], events: attacks.slice(-MAX_EVENTS), trusted };
  const { running, names } = await jailNames(ctx);
  const jails: JailState[] = [];
  for (const name of names) jails.push(await jailState(ctx, name));
  let text = await readRotated(ctx.sys(LOGS.fail2ban));
  if (!text.trim()) {
    text = (await ctx.exec.run('journalctl', ['--no-pager', '-u', 'fail2ban.service', '-n', '5000', '-o', 'short-iso'], { allowFailure: true, maxBuffer: 16 * 1024 * 1024 })).stdout
      // journalctl antepone su propia fecha: es la que vale.
      .replace(/^(\S+) .*?(?=\[[A-Za-z0-9_.-]+\] (?:Found|Ban|Unban))/gm, '$1 ');
  }
  const events = [...parseFail2banLog(text), ...attacks].sort((a, b) => a.at.localeCompare(b.at)).slice(-MAX_EVENTS);
  return { installed: true, running, jails, events, trusted };
}

async function requireJail(ctx: Ctx, jail: string): Promise<void> {
  if (!hasBinary('fail2ban-client')) throw new AgentError('FAIL2BAN_MISSING', 'Fail2ban no está instalado');
  const { running, names } = await jailNames(ctx);
  if (!running && !ctx.exec.isSandbox) throw new AgentError('FAIL2BAN_DOWN', 'Fail2ban no está en marcha');
  if (!names.includes(jail)) throw new AgentError('JAIL_NOT_FOUND', `La jail «${jail}» no existe`);
}

/** Direcciones del propio servidor: bloquearlas lo dejaría sin servicio. */
function ownAddress(ip: string): boolean {
  return ip === '::1' || ip.startsWith('127.') || Object.values(os.networkInterfaces()).some((list) => list?.some((a) => a.address === ip));
}

export async function ban(ctx: Ctx, p: { jail: string; ip: string }) {
  if (ownAddress(p.ip) || (await trustedList(ctx)).includes(p.ip)) throw new AgentError('PROTECTED', 'Esa dirección es del propio servidor o está marcada como de confianza');
  await requireJail(ctx, p.jail);
  const r = await client(ctx, ['set', p.jail, 'banip', p.ip], true);
  if (!r.dryRun && r.code !== 0) throw new AgentError('EXEC_FAILED', `fail2ban no bloqueó la dirección: ${r.stderr.trim()}`);
  return { banned: true, dryRun: r.dryRun };
}

export async function unban(ctx: Ctx, p: { jail: string; ip: string }) {
  await requireJail(ctx, p.jail);
  const r = await client(ctx, ['set', p.jail, 'unbanip', p.ip], true);
  // Se comprueba el resultado real, no solo el código de salida.
  if (!r.dryRun && (await jailState(ctx, p.jail)).banned.some((b) => b.ip === p.ip)) {
    throw new AgentError('EXEC_FAILED', `La dirección sigue bloqueada en ${p.jail}: ${r.stderr.trim()}`);
  }
  return { unbanned: true, dryRun: r.dryRun };
}

/** Todo lo que sigue restringiendo una dirección: otras jails y reglas propias del cortafuegos. */
export async function blocks(ctx: Ctx, p: { ip: string }): Promise<{ jails: string[]; firewall: string[] }> {
  const jails: string[] = [];
  if (hasBinary('fail2ban-client')) {
    for (const name of (await jailNames(ctx)).names) {
      if ((await jailState(ctx, name)).banned.some((b) => b.ip === p.ip)) jails.push(name);
    }
  }
  const firewall: string[] = [];
  const mentions = new RegExp(`(^|[^0-9a-fA-F.:])${p.ip.replace(/[.]/g, '\\.')}($|[^0-9a-fA-F.:])`);
  if (hasBinary('ufw')) {
    const out = (await ctx.exec.run('ufw', ['status'], { allowFailure: true })).stdout;
    firewall.push(...out.split('\n').filter((l) => /\b(DENY|REJECT)\b/.test(l) && mentions.test(l)).map((l) => `ufw: ${l.trim()}`));
  }
  if (hasBinary('firewall-cmd')) {
    const out = (await ctx.exec.run('firewall-cmd', ['--list-rich-rules'], { allowFailure: true })).stdout;
    firewall.push(...out.split('\n').filter((l) => /\b(reject|drop)\b/.test(l) && mentions.test(l)).map((l) => `firewalld: ${l.trim()}`));
  }
  return { jails, firewall };
}

/** Lista de confianza: Fail2ban nunca bloquea estas direcciones (dp_trusted en la jail). */
export async function setTrusted(ctx: Ctx, p: { ips: string[] }) {
  const file = ctx.sys(TRUSTED_FILE);
  await ensureDir(path.dirname(file), 0o755);
  const list = [...new Set(p.ips)];
  await atomicWrite(file, `# DOGPANEL — direcciones de confianza. Se gestiona desde Seguridad → Fail2ban.\n[DEFAULT]\ndp_trusted = ${list.join(' ')}\nignoreip = 127.0.0.1/8 ::1 %(dp_trusted)s\n`, 0o644);
  if (hasBinary('fail2ban-client')) {
    const r = await client(ctx, ['reload'], true);
    if (!r.dryRun && r.code !== 0) throw new AgentError('EXEC_FAILED', `Fail2ban no aceptó la lista: ${r.stderr.trim()}`);
    // Una dirección recién marcada de confianza no debe seguir bloqueada.
    for (const ip of list) for (const jail of (await blocks(ctx, { ip })).jails) await client(ctx, ['set', jail, 'unbanip', ip], true);
  }
  return { trusted: list };
}
