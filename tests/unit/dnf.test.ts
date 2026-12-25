/** dnf nunca se ejecuta dentro del agente (NoNewPrivileges + SELinux impiden los scripts RPM). */
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createCtx, type AgentConfig, type Ctx } from '../../apps/agent/src/context.js';
import { Executor } from '../../apps/agent/src/exec.js';
import { phpInstall } from '../../apps/agent/src/handlers/versions.js';
import { detectPlatform, type Platform } from '../../apps/agent/src/platform.js';
import { runDnf } from '../../apps/agent/src/transient.js';

/** Contexto cuyo ejecutor no lanza nada y responde lo que se le indique. */
function fakeCtx(code: number, journal: string): Ctx {
  const run = async (cmd: string) => ({ code, stdout: cmd === 'journalctl' ? journal : '', stderr: '', dryRun: false });
  return { exec: { run } } as unknown as Ctx;
}

describe('agente: dnf', () => {
  it('instalar otra versión de PHP en AlmaLinux lanza cada dnf como unidad transitoria', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'dp-dnf-'));
    const platform: Platform = { ...(await detectPlatform()), osId: 'almalinux', osVersion: '10.0', family: 'rhel' };
    const exec = new Executor(true);
    const ctx = createCtx({ mode: 'sandbox', sandboxDir: root, sitesRoot: path.join(root, 'sites') } as AgentConfig, exec, platform);
    await phpInstall(ctx, { version: '8.4', extensions: [] });
    const calls = exec.log.filter((e) => e.cmd === 'dnf' || e.args.includes('dnf'));
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c.cmd).toBe('systemd-run');
    expect(calls.some((c) => c.args.includes('php84-php-fpm'))).toBe(true);
    expect(calls.some((c) => c.args.some((a) => a === 'httpd' || a === 'apache2'))).toBe(false);
    await fs.rm(root, { recursive: true, force: true });
  });

  it('un script de paquete fallido es un error aunque dnf termine con código 0', async () => {
    const journal = 'error: failed to exec scriptlet interpreter /bin/sh: Operation not permitted\nwarning: %post(x) scriptlet failed, exit status 127';
    await expect(runDnf(fakeCtx(0, journal), ['install', 'x'], { timeoutMs: 1000 })).rejects.toThrow(/scriptlet failed/);
    await expect(runDnf(fakeCtx(1, 'sin red'), ['install', 'x'], { timeoutMs: 1000 })).rejects.toThrow(/sin red/);
    await expect(runDnf(fakeCtx(0, 'Complete!'), ['install', 'x'], { timeoutMs: 1000 })).resolves.toMatchObject({ code: 0 });
  });

  it('ningún manejador ejecuta dnf directamente', async () => {
    const dir = 'apps/agent/src/handlers';
    for (const f of await fs.readdir(dir)) {
      expect(await fs.readFile(path.join(dir, f), 'utf8'), f).not.toMatch(/run\(\s*'dnf'/);
    }
  });
});
