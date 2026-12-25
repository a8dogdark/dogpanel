import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AgentConfig } from '../../apps/agent/src/config.js';
import { createCtx, type Ctx } from '../../apps/agent/src/context.js';
import { Executor } from '../../apps/agent/src/exec.js';
import { softwareInstall } from '../../apps/agent/src/handlers/security-software.js';
import { apply } from '../../apps/agent/src/handlers/sites.js';
import { detectPlatform, type Platform } from '../../apps/agent/src/platform.js';

let dir: string;
beforeAll(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dp-alma-'));
});
afterAll(async () => {
  await fs.rm(dir, { recursive: true, force: true });
});

/** Contexto en sandbox (nada se ejecuta) simulando una distribución concreta. */
async function ctxFor(osId: string, osVersion: string, family: Platform['family']) {
  const base = await detectPlatform();
  const platform: Platform = { ...base, osId, osVersion, family, webUser: family === 'rhel' ? 'nginx' : 'www-data' };
  const root = path.join(dir, `${osId}-${osVersion}`);
  const config = { mode: 'sandbox', sandboxDir: root, sitesRoot: path.join(root, 'sites'), phpMaxChildren: 5, appMemoryMb: 256 } as AgentConfig;
  const exec = new Executor(true);
  const ctx: Ctx = createCtx(config, exec, platform);
  // dnf se lanza dentro de una unidad transitoria (systemd-run); interesa la orden que ejecuta.
  const commands = () => exec.log.map((e) => `${e.cmd} ${e.args.join(' ')}`.replace(/^systemd-run --wait --quiet --collect --unit=\S+ -- /, ''));
  return { ctx, commands, root };
}

const nodeSite = {
  slug: 'app1', domain: 'app1.example.com', aliases: [], type: 'node' as const, docRoot: 'public', phpVersion: null,
  appPort: 3000, appCommand: 'node server.js', proxyTarget: null, enabled: true, ssl: null, forceHttps: true, clientMaxBodyMb: 64,
};

describe('agente: aplicaciones y particularidades por distribución', () => {
  it.each([['almalinux', '9.6', 'rhel'], ['debian', '12', 'debian'], ['ubuntu', '24.04', 'debian']] as const)(
    '%s %s: unidad sin "..", app.log preparado; SELinux solo en AlmaLinux',
    async (os_, version, family) => {
      const { ctx, commands, root } = await ctxFor(os_, version, family);
      await apply(ctx, { spec: nodeSite });
      const unit = await fs.readFile(path.join(root, 'etc/systemd/system/dogpanel-app-app1.service'), 'utf8');
      const site = path.join(root, 'sites/app1');
      expect(unit).not.toContain('/..');
      expect(unit).toContain(`ReadWritePaths=${site}\n`);
      expect(unit).toContain(`StandardOutput=append:${site}/logs/app.log`);
      await expect(fs.stat(path.join(site, 'logs/app.log'))).resolves.toBeTruthy();
      const restorecon = commands().filter((c) => c.startsWith('restorecon'));
      if (os_ !== 'almalinux') expect(restorecon).toEqual([]);
      else for (const c of restorecon) expect(c).toContain(site);
    },
  );

  it('retira los enlaces simbólicos que hubiera en logs/ sin tocar su destino', async () => {
    const { ctx, root } = await ctxFor('debian', '13', 'debian');
    const victim = path.join(root, 'victima');
    const logs = path.join(root, 'sites/app1/logs');
    await fs.mkdir(logs, { recursive: true });
    await fs.writeFile(victim, 'intacto');
    await fs.symlink(victim, path.join(logs, 'app.log'));
    await fs.symlink(victim, path.join(logs, 'error.log'));
    await apply(ctx, { spec: nodeSite });
    expect((await fs.lstat(path.join(logs, 'app.log'))).isFile()).toBe(true);
    await expect(fs.lstat(path.join(logs, 'error.log'))).rejects.toThrow();
    expect(await fs.readFile(victim, 'utf8')).toBe('intacto');
    expect((await fs.stat(logs)).mode & 0o7777).toBe(0o2750);
  });

  it.each([
    ['8.10', 'php', 'dnf module enable -y -q php:8.2', 'php-pecl-zip'],
    ['8.10', 'mariadb', 'dnf module enable -y -q mariadb:10.11', 'mariadb-server'],
    ['9.6', 'nodejs', 'dnf module enable -y -q nodejs:22', 'nodejs npm'],
    ['10.0', 'certbot', 'dnf install -y -q epel-release', 'certbot'],
  ])('AlmaLinux %s: instala %s con su repositorio o módulo', async (version, component, prep, pkg) => {
    const { ctx, commands } = await ctxFor('almalinux', version, 'rhel');
    await softwareInstall(ctx, { component });
    const run = commands();
    expect(run[0]).toBe(prep);
    expect(run.some((c) => c.startsWith('dnf install') && c.includes(pkg))).toBe(true);
    expect(run.some((c) => c.startsWith('apt'))).toBe(false);
  });

  it('AlmaLinux 10 no habilita módulos (no los tiene)', async () => {
    const { ctx, commands } = await ctxFor('almalinux', '10.0', 'rhel');
    await softwareInstall(ctx, { component: 'php' });
    expect(commands().some((c) => c.includes('module'))).toBe(false);
    expect(commands()).toContain('systemctl enable --now php-fpm.service');
  });

  it('Fedora y Debian conservan los comandos anteriores', async () => {
    const fedora = await ctxFor('fedora', '41', 'rhel');
    await softwareInstall(fedora.ctx, { component: 'certbot' });
    expect(fedora.commands()).toEqual(['dnf install -y -q certbot']);
    const debian = await ctxFor('debian', '12', 'debian');
    await softwareInstall(debian.ctx, { component: 'certbot' });
    expect(debian.commands()).toEqual(['apt-get update -q', 'apt-get install -y -q --no-install-recommends certbot']);
  });
});
