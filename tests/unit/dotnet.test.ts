/** .NET 8 y 10: detección, paquetes de instalación y distribuciones admitidas. */
import { describe, expect, it } from 'vitest';
import { commandFitsType, renderAppUnit } from '@dogpanel/shared';
import { createCtx, type AgentConfig, type Ctx } from '../../apps/agent/src/context.js';
import { Executor } from '../../apps/agent/src/exec.js';
import { softwareInstall } from '../../apps/agent/src/handlers/security-software.js';
import { parseDotnetList } from '../../apps/agent/src/handlers/versions.js';
import { detectPlatform, type Platform } from '../../apps/agent/src/platform.js';
import { dotnetRuntimes, type Host } from '../../apps/agent/src/software.js';

const SDKS = '8.0.110 [/usr/lib64/dotnet/sdk]\n10.0.100 [/usr/lib64/dotnet/sdk]\n';
const RUNTIMES = [
  'Microsoft.AspNetCore.App 8.0.10 [/usr/lib64/dotnet/shared/Microsoft.AspNetCore.App]',
  'Microsoft.NETCore.App 8.0.10 [/usr/lib64/dotnet/shared/Microsoft.NETCore.App]',
  'Microsoft.NETCore.App 10.0.0 [/usr/lib64/dotnet/shared/Microsoft.NETCore.App]',
].join('\n');

const host = (packages: string[], dotnet: boolean): Host => ({
  packages: new Map(packages.map((p) => [p, { version: '8.0.10', broken: false }])),
  flags: {},
  siteUnits: [],
  findBin: (b) => (dotnet ? `/usr/bin/${b}` : null),
  fileExists: async () => false,
});

const fake = {
  exec: { run: async (_: string, args: string[]) => ({ code: 0, stdout: args[0] === '--list-sdks' ? SDKS : RUNTIMES, stderr: '', dryRun: false }) },
} as unknown as Ctx;

async function ctxFor(osId: string, family: Platform['family']) {
  const platform: Platform = { ...(await detectPlatform()), osId, osVersion: '10.0', family };
  const exec = new Executor(true);
  const ctx = createCtx({ mode: 'sandbox', sandboxDir: '/nonexistent' } as AgentConfig, exec, platform);
  return { ctx, commands: () => exec.log.map((e) => `${e.cmd} ${e.args.join(' ')}`) };
}

describe('.NET', () => {
  it('separa SDK, runtime y ASP.NET Core por versión', () => {
    const r = parseDotnetList(SDKS, RUNTIMES);
    expect(r['8']).toEqual({ sdk: '8.0.110', runtime: '8.0.10', aspnet: '8.0.10' });
    expect(r['10']).toEqual({ sdk: '10.0.100', runtime: '10.0.0', aspnet: null });
  });

  it('marca como incompleta la versión sin ASP.NET Core y no inventa versiones ausentes', async () => {
    const r = await dotnetRuntimes(fake, host([], true));
    expect(r.map((x) => [x.version, x.state])).toEqual([['8.0.10', 'installed'], ['10.0.0', 'incomplete']]);
    expect(await dotnetRuntimes(fake, host([], false))).toEqual([]);
  });

  it.each(['8', '10'])('AlmaLinux instala .NET %s con SDK y runtime de ASP.NET Core', async (v) => {
    const { ctx, commands } = await ctxFor('almalinux', 'rhel');
    await softwareInstall(ctx, { component: `dotnet${v}` });
    expect(commands().some((c) => c.includes(`dotnet-sdk-${v}.0 aspnetcore-runtime-${v}.0`))).toBe(true);
  });

  it.each(['ubuntu', 'debian'])('%s instala SDK y ASP.NET Core con APT', async (osId) => {
    const { ctx, commands } = await ctxFor(osId, 'debian');
    // El resultado no puede depender de si este equipo ya tiene el repositorio añadido.
    const run = ctx.exec.run.bind(ctx.exec);
    ctx.exec.run = async (bin, args, opts) => (bin === 'dpkg-query' && args.includes('packages-microsoft-prod') ? { code: 1, stdout: '', stderr: '', dryRun: false } : run(bin, args, opts));
    await softwareInstall(ctx, { component: 'dotnet10' });
    expect(commands().some((c) => c.startsWith('apt-get install') && c.includes('dotnet-sdk-10.0 aspnetcore-runtime-10.0'))).toBe(true);
    // Solo Debian necesita el repositorio de Microsoft.
    expect(commands().some((c) => c.includes('packages.microsoft.com'))).toBe(osId === 'debian');
  });

  it.each([['raspbian', 'debian'], ['fedora', 'rhel']] as const)('%s: se rechaza sin ejecutar nada', async (osId, family) => {
    const { ctx, commands } = await ctxFor(osId, family);
    await expect(softwareInstall(ctx, { component: 'dotnet8' })).rejects.toThrow(/AlmaLinux/);
    expect(commands()).toEqual([]);
  });
});

describe('sitios ASP.NET', () => {
  const unit = (dotnetVersion?: '8' | '10') =>
    renderAppUnit({ slug: 'a', domain: 'a.test', user: 'dp_a', workDir: '/s/a/app', command: dotnetVersion ? 'dotnet App.dll' : 'node s.js', port: 10001, memoryMaxMb: 256, dotnetVersion });

  it('la unidad escucha en 127.0.0.1 y no salta de versión; la de Node no cambia', () => {
    expect(unit('10')).toContain('# dp-dotnet: 10 App.dll');
    expect(unit('10')).toContain('Environment=ASPNETCORE_URLS=http://127.0.0.1:10001');
    expect(unit('10')).toContain('Environment=DOTNET_ROLL_FORWARD=LatestPatch');
    expect(unit()).not.toMatch(/dotnet|ASPNETCORE/i);
  });

  it('"dotnet" solo en sitios ASP.NET, con una DLL dentro de app/', () => {
    expect(commandFitsType('aspnet', 'dotnet bin/App.dll --x=1')).toBe(true);
    for (const bad of ['dotnet ../App.dll', 'dotnet /tmp/App.dll', 'dotnet run', 'node server.js']) expect(commandFitsType('aspnet', bad)).toBe(false);
    expect(commandFitsType('node', 'dotnet App.dll')).toBe(false);
  });
});
