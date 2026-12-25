import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { DnsEntry } from '@dogpanel/shared';
import { AgentError, chown, ensureDir, type Ctx } from '../context.js';
import { hasBinary } from '../exec.js';
import { atomicWrite, exists, readIfExists } from '../fsutil.js';

/**
 * Zonas DNS (BIND) y buzones (Postfix + Dovecot + Rspamd). Los componentes son opcionales y
 * los instala installer/component.sh, que anota en components.conf lo que dejó instalado.
 */

const DP_ETC = '/etc/dogpanel';

export async function components(ctx: Ctx): Promise<Record<string, string>> {
  const txt = (await readIfExists(ctx.sys(`${DP_ETC}/components.conf`))) ?? '';
  return Object.fromEntries(txt.split('\n').map((l) => /^([A-Z0-9_]+)=(.*)$/.exec(l)).filter(Boolean).map((m) => [m![1]!, m![2]!]));
}

async function requireComponent(ctx: Ctx, key: 'DNS' | 'MAIL'): Promise<Record<string, string>> {
  const c = await components(ctx);
  if (c[key] !== '1' && ctx.config.mode !== 'sandbox') {
    throw new AgentError('COMPONENT_MISSING', `El componente ${key === 'DNS' ? 'DNS' : 'de correo'} no está instalado en el servidor`);
  }
  return c;
}

// ───────────────────────────── DNS ─────────────────────────────

/** TXT: se escapan comillas y barras y se trocea en cadenas de 255, como exige el formato. */
function txtValue(v: string): string {
  const chunks = v.match(/.{1,250}/g) ?? [v];
  return chunks.map((c) => `"${c.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`).join(' ');
}

export function renderZone(zone: string, records: DnsEntry[], opts: { ns: string[]; ip: string | null; serial: number }): string {
  const lines = [
    '; Generado por DOGPANEL — no editar manualmente.',
    '$TTL 3600',
    `$ORIGIN ${zone}.`,
    `@ IN SOA ${opts.ns[0]}. hostmaster.${zone}. ( ${opts.serial} 7200 3600 1209600 3600 )`,
    ...opts.ns.map((n) => `@ IN NS ${n}.`),
  ];
  // Servidores de nombres dentro de la propia zona: necesitan su registro A.
  for (const n of opts.ns) {
    if (opts.ip && n.endsWith(`.${zone}`) && !records.some((r) => r.type === 'A' && `${r.name}.${zone}` === n)) {
      lines.push(`${n.slice(0, -(zone.length + 1))} IN A ${opts.ip}`);
    }
  }
  for (const r of records) {
    const value = r.type === 'TXT' ? txtValue(r.value) : r.type === 'MX' || r.type === 'SRV' ? `${r.priority ?? 10} ${r.value}` : r.value;
    lines.push(`${r.name} ${r.ttl} IN ${r.type} ${value}`);
  }
  return `${lines.join('\n')}\n`;
}

const bindLayout = (ctx: Ctx) =>
  ctx.platform.family === 'rhel'
    ? { dir: '/var/named/dogpanel', include: '/etc/named/dogpanel-zones.conf', service: 'named', group: 'named' }
    : { dir: '/etc/bind/dogpanel', include: '/etc/bind/dogpanel-zones.conf', service: 'named', group: 'bind' };

export async function dnsSync(ctx: Ctx, p: { zones: Array<{ name: string; records: DnsEntry[] }> }) {
  const conf = await requireComponent(ctx, 'DNS');
  const layout = bindLayout(ctx);
  const dir = ctx.sys(layout.dir);
  await ensureDir(dir, 0o755);
  const ns = (conf.DNS_NS ?? '').split(',').filter((n) => /^[a-z0-9.-]+$/.test(n));
  const ip = /^[0-9.]{7,15}$/.test(conf.SERVER_IP ?? '') ? conf.SERVER_IP! : null;
  const serial = Math.floor(Date.now() / 1000);
  const errors: string[] = [];
  const blocks: string[] = ['// Generado por DOGPANEL.'];
  const keep = new Set<string>();
  for (const z of p.zones) {
    const file = path.join(dir, `db.${z.name}`);
    const next = `${file}.nuevo`;
    await atomicWrite(next, renderZone(z.name, z.records, { ns: ns.length ? ns : [`ns1.${z.name}`], ip, serial }), 0o644);
    if (hasBinary('named-checkzone')) {
      const r = await ctx.exec.run('named-checkzone', [z.name, next], { allowFailure: true });
      if (r.code !== 0) {
        // Una zona mal formada no debe dejar sin servicio a las demás: se conserva la anterior.
        errors.push(`${z.name}: ${(r.stdout || r.stderr).trim().split('\n').slice(0, 3).join(' ')}`);
        await fs.rm(next, { force: true });
        if (!(await exists(file))) continue;
      }
    }
    if (await exists(next)) await fs.rename(next, file);
    keep.add(`db.${z.name}`);
    blocks.push(`zone "${z.name}" { type master; file "${layout.dir}/db.${z.name}"; allow-transfer { none; }; };`);
  }
  for (const f of await fs.readdir(dir)) if (!keep.has(f)) await fs.rm(path.join(dir, f), { force: true });
  await ensureDir(path.dirname(ctx.sys(layout.include)));
  await atomicWrite(ctx.sys(layout.include), `${blocks.join('\n')}\n`, 0o644);
  if (hasBinary('restorecon')) await ctx.exec.run('restorecon', ['-R', dir, ctx.sys(layout.include)], { mutating: true, allowFailure: true });
  await ctx.exec.run('systemctl', ['reload-or-restart', `${layout.service}.service`], { mutating: true });
  return { zones: keep.size, errors };
}

// ───────────────────────────── Correo ─────────────────────────────

/** Hash para Dovecot. La contraseña va por la entrada estándar, nunca en argumentos. */
export async function mailHash(ctx: Ctx, p: { password: string }) {
  const r = await ctx.exec.run('openssl', ['passwd', '-6', '-stdin'], { stdin: `${p.password}\n` });
  const hash = r.stdout.trim();
  if (!hash.startsWith('$6$')) throw new AgentError('HASH', 'No se pudo cifrar la contraseña');
  return { hash: `{SHA512-CRYPT}${hash}` };
}

export async function mailSync(ctx: Ctx, p: { mailboxes: Array<{ address: string; hash: string; quotaMb: number }> }) {
  await requireComponent(ctx, 'MAIL');
  const etc = ctx.sys(`${DP_ETC}/mail`);
  const dkim = ctx.sys('/var/lib/dogpanel-dkim');
  await ensureDir(etc, 0o755);
  await ensureDir(dkim, 0o750);
  const domains = [...new Set(p.mailboxes.map((m) => m.address.split('@')[1]!))].sort();

  // Mapas de Postfix (texthash): dominios, buzones y qué usuario puede usar cada remitente.
  await atomicWrite(path.join(etc, 'domains'), domains.map((d) => `${d} OK\n`).join(''), 0o644);
  await atomicWrite(path.join(etc, 'mailboxes'), p.mailboxes.map((m) => `${m.address} OK\n`).join(''), 0o644);
  await atomicWrite(path.join(etc, 'senders'), p.mailboxes.map((m) => `${m.address} ${m.address}\n`).join(''), 0o644);
  const dovecot = (await components(ctx)).DOVECOT;
  const users = p.mailboxes
    .map((m) => {
      const [user, domain] = m.address.split('@') as [string, string];
      // usuario:hash:uid:gid:gecos:home:shell:extra — la cuota se declara distinto en 2.3 y 2.4.
      const quota = dovecot === '2.4' ? `userdb_quota_storage_size=${m.quotaMb}M` : `userdb_quota_rule=*:storage=${m.quotaMb}M`;
      return `${m.address}:${m.hash}::::/var/vmail/${domain}/${user}::${quota}`;
    })
    .join('\n');
  const usersFile = path.join(etc, 'users');
  await atomicWrite(usersFile, users ? `${users}\n` : '', 0o640);
  await chown(ctx, usersFile, 'root:dovecot');

  // Una clave DKIM por dominio.
  const keys: Record<string, string> = {};
  for (const d of domains) {
    const key = path.join(dkim, `${d}.key`);
    if (!(await exists(key))) {
      await ctx.exec.run('openssl', ['genrsa', '-out', key, '2048']);
    }
    await fs.chmod(key, 0o640).catch(() => {});
    const pub = await ctx.exec.run('openssl', ['pkey', '-in', key, '-pubout'], { allowFailure: true });
    const b64 = pub.stdout.replace(/-----[A-Z ]+-----|\s/g, '');
    if (b64) keys[d] = `v=DKIM1; k=rsa; p=${b64}`;
  }
  const rspamdGroup = (await components(ctx)).RSPAMD_GROUP ?? '_rspamd';
  if (domains.length) await chown(ctx, dkim, `root:${rspamdGroup}`, true);
  await ctx.exec.run('systemctl', ['reload', 'postfix.service'], { mutating: true, allowFailure: true });
  return { mailboxes: p.mailboxes.length, domains, dkim: keys };
}
