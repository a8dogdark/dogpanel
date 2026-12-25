/** Inventario de software: el estado refleja paquetes, unidades y comprobaciones del momento. */
import { promises as fs } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { renderNginxVhost, siteSpecSchema } from '@dogpanel/shared';
import type { Ctx } from '../../apps/agent/src/context.js';
import { BINARY_ALLOWLIST, findOnPath } from '../../apps/agent/src/exec.js';
import { CATALOG, inspect, installedPackages, type Host } from '../../apps/agent/src/software.js';

type Result = { code?: number; stdout?: string; stderr?: string };

function fake(family: 'debian' | 'rhel', answers: (cmd: string, args: string[]) => Result = () => ({})): Ctx {
  const run = async (cmd: string, args: string[]) => ({ code: 0, stdout: '', stderr: '', dryRun: false, ...answers(cmd, args) });
  return { exec: { run }, platform: { family, systemd: true }, sys: (p: string) => p } as unknown as Ctx;
}

const host = (packages: string[], extra: Partial<Host> = {}): Host => ({
  packages: new Map(packages.map((p) => [p, { version: '1.0', broken: false }])),
  flags: {},
  siteUnits: [],
  findBin: (b) => `/usr/bin/${b}`,
  fileExists: async () => true,
  ...extra,
});

const spec = (id: string) => CATALOG.find((s) => s.id === id)!;
const unit = (active: string | null) => (cmd: string): Result =>
  cmd === 'systemctl' ? { stdout: active === null ? 'LoadState=not-found' : `LoadState=loaded\nActiveState=${active}` } : {};

describe('inventario de software', () => {
  it('MariaDB: no instalada, detenida, funcionando, sin responder y fallida', async () => {
    const none = host([], { findBin: () => null });
    expect((await inspect(fake('rhel'), spec('mariadb'), none)).state).toBe('not_installed');
    const installed = host(['mariadb-server'], { findBin: (b) => (b === 'mariadb' ? '/usr/bin/mariadb' : null) });
    expect((await inspect(fake('rhel', unit('inactive')), spec('mariadb'), installed)).state).toBe('stopped');
    expect((await inspect(fake('rhel', unit('active')), spec('mariadb'), installed)).state).toBe('running');
    expect((await inspect(fake('rhel', unit('failed')), spec('mariadb'), installed)).state).toBe('failed');
    expect((await inspect(fake('rhel', unit(null)), spec('mariadb'), installed)).state).toBe('incomplete');
    const mute = fake('rhel', (cmd) => (cmd === 'mariadb' ? { code: 1, stderr: 'no responde' } : unit('active')(cmd)));
    expect((await inspect(mute, spec('mariadb'), installed)).state).toBe('failed');
  });

  it('solo el cliente no cuenta como servidor instalado', async () => {
    const r = await inspect(fake('debian'), spec('mariadb'), host(['mariadb-client']));
    expect(r).toMatchObject({ state: 'not_installed', installed: false });
    expect(r.detail).toContain('cliente');
  });

  it('configuración inválida, paquete a medias y componente sin configurar', async () => {
    const bad = fake('debian', (cmd) => (cmd === 'nginx' ? { code: 1, stderr: 'unknown directive' } : unit('active')(cmd)));
    expect((await inspect(bad, spec('nginx'), host(['nginx']))).state).toBe('config_error');
    const half = host(['nginx']);
    half.packages.set('nginx', { version: '1', broken: true });
    expect((await inspect(fake('debian', unit('active')), spec('nginx'), half)).state).toBe('incomplete');
    expect((await inspect(fake('debian', unit('active')), spec('dns'), host(['bind9']))).state).toBe('incomplete');
    expect((await inspect(fake('debian', unit('active')), spec('dns'), host(['bind9'], { flags: { DNS: '1' } }))).state).toBe('running');
  });

  it('el firewall de la otra familia no aplica', async () => {
    expect((await inspect(fake('rhel'), spec('ufw'), host([]))).state).toBe('not_applicable');
  });

  it('dpkg: descarta lo desinstalado y marca lo que quedó a medias', async () => {
    const out = 'ii \ta\t1\nrc \tb\t1\niF \tc\t1\n';
    const p = await installedPackages(fake('debian', () => ({ stdout: out })));
    expect([...p.keys()]).toEqual(['a', 'c']);
    expect(p.get('c')?.broken).toBe(true);
  });

  it('todo programa que ejecuta el inventario está permitido', () => {
    const used = CATALOG.flatMap((s) => [s.version?.bin, s.ping?.[0], ...(s.check ? [...s.check.debian, ...s.check.rhel].map((c) => c[0]) : [])]);
    for (const bin of [...used, 'httpd', 'getent', 'systemctl', 'dpkg-query', 'rpm'].filter(Boolean)) expect(BINARY_ALLOWLIST).toContain(bin);
  });

  it('los programas no se memorizan: ni ausentes ni presentes', async () => {
    const src = await fs.readFile('apps/agent/src/exec.ts', 'utf8');
    expect(src).not.toMatch(/new Map<string, string \| null>/);
    expect(findOnPath('sh')).toBeTruthy();
  });

  it('los vhosts TLS usan "http2 on" solo si Nginx lo admite', () => {
    const s = siteSpecSchema.parse({ slug: 'a-com', domain: 'a.com', type: 'static', docRoot: 'public', ssl: { certPath: '/etc/c.pem', keyPath: '/etc/k.pem' } });
    const fresh = renderNginxVhost(s, { siteDir: '/var/www/dogpanel/a-com', phpFpmSocket: '/run/x.sock', http2Directive: true });
    expect(fresh).toContain('http2 on;');
    expect(fresh).not.toMatch(/listen [^\n]*http2/);
    const old = renderNginxVhost(s, { siteDir: '/var/www/dogpanel/a-com', phpFpmSocket: '/run/x.sock' });
    expect(old).toContain('listen 443 ssl http2;');
  });
});
