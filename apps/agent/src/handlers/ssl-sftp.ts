import { promises as fs } from 'node:fs';
import path from 'node:path';
import { AgentError, ensureDir, PATHS, type Ctx } from '../context.js';
import { atomicWrite, exists, readIfExists } from '../fsutil.js';
import { hasBinary } from '../exec.js';

// ───────────────────────────── SSL (Let's Encrypt) ─────────────────────────────

export async function sslStatus(ctx: Ctx, p: { domain: string; slug?: string }) {
  // Si el sitio usa un certificado propio, `slug` indica cuál consultar.
  const certPath = p.slug
    ? path.join(ctx.sys(PATHS.customSslDir), p.slug, 'fullchain.pem')
    : path.join(ctx.sys(PATHS.letsencryptLive), p.domain, 'fullchain.pem');
  if (!(await exists(certPath))) return { domain: p.domain, exists: false };
  const r = await ctx.exec.run('openssl', ['x509', '-noout', '-enddate', '-issuer', '-subject', '-in', certPath], { allowFailure: true });
  const notAfter = /notAfter=(.*)/.exec(r.stdout)?.[1]?.trim() ?? null;
  const expiresAt = notAfter ? new Date(notAfter).toISOString() : null;
  const daysLeft = expiresAt ? Math.floor((Date.parse(expiresAt) - Date.now()) / 86_400_000) : null;
  return {
    domain: p.domain,
    exists: true,
    certPath,
    keyPath: path.join(path.dirname(certPath), 'privkey.pem'),
    issuer: /issuer=(.*)/.exec(r.stdout)?.[1]?.trim() ?? null,
    subject: /subject=(.*)/.exec(r.stdout)?.[1]?.trim() ?? null,
    expiresAt,
    daysLeft,
    valid: daysLeft !== null && daysLeft > 0,
  };
}

export async function sslIssue(ctx: Ctx, p: { slug: string; domains: string[]; email: string | null }) {
  const webroot = path.join(ctx.siteDir(p.slug), 'acme');
  if (!(await exists(ctx.siteDir(p.slug)))) throw new AgentError('SITE_NOT_FOUND', 'El sitio no existe');
  // La carpeta del reto se crea solo cuando se pide un certificado.
  await ensureDir(path.join(webroot, '.well-known/acme-challenge'), 0o755);
  if (hasBinary('restorecon')) await ctx.exec.run('restorecon', ['-R', webroot], { mutating: true, allowFailure: true });
  const primary = p.domains[0] as string;
  const args = [
    'certonly', '--webroot', '-w', webroot, '--cert-name', primary,
    '--non-interactive', '--agree-tos', '--keep-until-expiring', '--expand',
    ...(p.email ? ['--email', p.email] : ['--register-unsafely-without-email']),
  ];
  for (const d of p.domains) args.push('-d', d);
  const r = await ctx.exec.run('certbot', args, { mutating: true, timeoutMs: 300_000 });
  const live = path.join(PATHS.letsencryptLive, primary);
  return {
    dryRun: r.dryRun,
    certPath: `${live}/fullchain.pem`,
    keyPath: `${live}/privkey.pem`,
    status: r.dryRun ? null : await sslStatus(ctx, { domain: primary }),
  };
}

export async function sslRenew(ctx: Ctx) {
  const r = await ctx.exec.run('certbot', ['renew', '--non-interactive', '--no-random-sleep-on-renew'], { mutating: true, timeoutMs: 600_000 });
  return { dryRun: r.dryRun, output: (r.stdout + r.stderr).trim().split('\n').slice(-40) };
}

/**
 * Instala un certificado aportado por el cliente. Se comprueba con OpenSSL que sea un
 * certificado vigente para el dominio y que la clave le corresponda; la clave queda
 * en una carpeta solo de root (Nginx la lee al arrancar).
 */
export async function sslCustom(ctx: Ctx, p: { slug: string; domain: string; certificate: string; privateKey: string }) {
  const cert = pemBlocks(p.certificate, /CERTIFICATE/);
  const key = pemBlocks(p.privateKey, /(RSA |EC )?PRIVATE KEY/);
  if (!cert) throw new AgentError('BAD_CERT', 'El certificado debe estar en formato PEM');
  if (!key) throw new AgentError('BAD_KEY', 'La clave privada debe estar en formato PEM y sin contraseña');
  const dir = path.join(ctx.sys(PATHS.customSslDir), p.slug);
  await ensureDir(ctx.sys(PATHS.customSslDir), 0o700);
  const tmp = await fs.mkdtemp(path.join(ctx.sys(PATHS.customSslDir), '.nuevo-'));
  try {
    const certFile = path.join(tmp, 'fullchain.pem');
    const keyFile = path.join(tmp, 'privkey.pem');
    await fs.writeFile(certFile, cert, { mode: 0o644 });
    await fs.writeFile(keyFile, key, { mode: 0o600 });
    const ssl = (args: string[]) => ctx.exec.run('openssl', args, { allowFailure: true });
    const info = await ssl(['x509', '-noout', '-checkend', '0', '-in', certFile]);
    if (info.code !== 0) throw new AgentError('BAD_CERT', 'El certificado no es válido o ya caducó');
    const host = await ssl(['x509', '-noout', '-checkhost', p.domain, '-in', certFile]);
    if (!/does match certificate/.test(host.stdout)) throw new AgentError('BAD_CERT', `El certificado no cubre el dominio ${p.domain}`);
    const fromCert = await ssl(['x509', '-noout', '-pubkey', '-in', certFile]);
    const fromKey = await ssl(['pkey', '-pubout', '-passin', 'pass:', '-in', keyFile]);
    if (fromKey.code !== 0 || fromKey.stdout.trim() !== fromCert.stdout.trim()) {
      throw new AgentError('BAD_KEY', 'La clave privada no corresponde al certificado (o tiene contraseña)');
    }
    await fs.rm(dir, { recursive: true, force: true });
    await fs.chmod(tmp, 0o700);
    await fs.rename(tmp, dir);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
  if (hasBinary('restorecon')) await ctx.exec.run('restorecon', ['-R', dir], { mutating: true, allowFailure: true });
  const base = path.join(PATHS.customSslDir, p.slug);
  return { certPath: `${base}/fullchain.pem`, keyPath: `${base}/privkey.pem`, status: await sslStatus(ctx, { domain: p.domain, slug: p.slug }) };
}

/** Solo los bloques PEM del tipo esperado (descarta cualquier otro texto). */
function pemBlocks(text: string, label: RegExp): string | null {
  const re = new RegExp(`-----BEGIN (?:${label.source})-----[A-Za-z0-9+/=\\s]+?-----END (?:${label.source})-----`, 'g');
  const found = text.replace(/\r/g, '').match(re);
  return found ? `${found.join('\n')}\n` : null;
}

// ───────────────────────────── SFTP (chroot) ─────────────────────────────

export const SFTP_GROUP = 'dogpanel-sftp';

const SSHD_DROPIN = `# Generado por DOGPANEL — cuentas SFTP enjauladas (chroot) en la carpeta del sitio.
Match Group ${SFTP_GROUP}
    ChrootDirectory %h
    ForceCommand internal-sftp -u 0027
    AllowTcpForwarding no
    AllowAgentForwarding no
    X11Forwarding no
    PermitTunnel no
    PasswordAuthentication yes
Match all
`;

async function ensureSftpInfra(ctx: Ctx): Promise<void> {
  const g = await ctx.exec.run('getent', ['group', SFTP_GROUP], { allowFailure: true });
  if (g.code !== 0) await ctx.exec.run('groupadd', ['--system', SFTP_GROUP], { mutating: true });

  const file = ctx.sys(PATHS.sshdDropIn);
  const prev = await readIfExists(file);
  if (prev === SSHD_DROPIN) return;
  if (ctx.config.mode === 'production') {
    const main = (await readIfExists('/etc/ssh/sshd_config')) ?? '';
    if (!/^\s*Include\s+\/etc\/ssh\/sshd_config\.d\/\*\.conf/im.test(main)) {
      throw new AgentError(
        'SSHD_NO_INCLUDE',
        'sshd_config no incluye /etc/ssh/sshd_config.d/*.conf. Añade esa línea manualmente para habilitar SFTP gestionado.',
      );
    }
  }
  await atomicWrite(file, SSHD_DROPIN, 0o644);
  if (ctx.config.mode === 'production') {
    const t = await ctx.exec.run('sshd', ['-t'], { allowFailure: true });
    if (t.code !== 0) {
      if (prev !== null) await atomicWrite(file, prev, 0o644);
      else await fs.rm(file, { force: true });
      throw new AgentError('SSHD_INVALID', `sshd -t falló; se revirtió la configuración:\n${t.stderr}`);
    }
  }
  await ctx.exec.run('systemctl', ['reload', `${ctx.platform.sshService}.service`], { mutating: true, allowFailure: true });
}

/** Garantiza que el usuario existe y pertenece al grupo SFTP de DOGPANEL (nunca toca otros usuarios). */
async function assertSftpUser(ctx: Ctx, username: string): Promise<void> {
  if (ctx.config.mode === 'sandbox') return;
  if ((await ctx.exec.run('getent', ['passwd', username], { allowFailure: true })).code !== 0) {
    throw new AgentError('NOT_FOUND', 'El usuario no existe');
  }
  // No sirve "id -nG": con el uid compartido devuelve los grupos del usuario del sitio.
  const group = await ctx.exec.run('getent', ['group', SFTP_GROUP], { allowFailure: true });
  if (!(group.stdout.trim().split(':')[3] ?? '').split(',').includes(username)) {
    throw new AgentError('NOT_MANAGED', 'El usuario no es una cuenta SFTP gestionada por DOGPANEL');
  }
}

export async function sftpCreate(ctx: Ctx, p: { username: string; slug: string; password: string }) {
  const siteDir = ctx.siteDir(p.slug);
  if (!(await exists(siteDir))) throw new AgentError('SITE_NOT_FOUND', 'El sitio no existe');
  const existing = await ctx.exec.run('getent', ['passwd', p.username], { allowFailure: true });
  if (existing.code === 0 && ctx.config.mode === 'production') throw new AgentError('EXISTS', 'Ya existe un usuario del sistema con ese nombre');
  await ensureSftpInfra(ctx);
  const siteUser = ctx.siteUser(p.slug);
  // La cuenta SFTP comparte uid con el usuario del sitio (como una cuenta FTP de cPanel):
  // así lo subido por SFTP, por el panel o creado por la aplicación es siempre editable.
  const uid = (await ctx.exec.run('id', ['-u', siteUser], { allowFailure: true })).stdout.trim();
  if (ctx.config.mode === 'production' && !/^[1-9]\d*$/.test(uid)) throw new AgentError('SITE_NOT_FOUND', 'El usuario del sitio no existe');
  const sameUid = uid ? ['--non-unique', '--uid', uid] : [];
  await ctx.exec.run(
    'useradd',
    [...sameUid, '--no-create-home', '--home-dir', siteDir, '--shell', '/usr/sbin/nologin', '--gid', siteUser, '--groups', SFTP_GROUP, p.username],
    { mutating: true },
  );
  await ctx.exec.run('chpasswd', [], { stdin: `${p.username}:${p.password}\n`, mutating: true });
  return { created: p.username, chroot: siteDir, dryRun: ctx.exec.isSandbox };
}

export async function sftpDelete(ctx: Ctx, p: { username: string }) {
  await assertSftpUser(ctx, p.username);
  await ctx.exec.run('userdel', ['--force', p.username], { mutating: true });
  return { deleted: p.username };
}

export async function sftpPassword(ctx: Ctx, p: { username: string; password: string }) {
  await assertSftpUser(ctx, p.username);
  await ctx.exec.run('chpasswd', [], { stdin: `${p.username}:${p.password}\n`, mutating: true });
  return { updated: true };
}

export async function sftpSetEnabled(ctx: Ctx, p: { username: string; enabled: boolean }) {
  await assertSftpUser(ctx, p.username);
  await ctx.exec.run('usermod', [p.enabled ? '--unlock' : '--lock', p.username], { mutating: true });
  return { enabled: p.enabled };
}
