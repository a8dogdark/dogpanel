import { randomBytes } from 'node:crypto';
import { AgentError, type Ctx } from './context.js';
import type { ExecResult } from './exec.js';

/**
 * Ejecuta un comando en una unidad transitoria de systemd y devuelve su salida (leída del journal).
 *
 * No se usa "systemd-run --pipe": Node entrega sockets como entrada/salida y systemd 239
 * (AlmaLinux 8) rechaza la unidad ("Connection reset by peer").
 */
export async function runTransient(ctx: Ctx, props: string[], command: string[], timeoutMs: number): Promise<ExecResult> {
  const unit = `dogpanel-run-${randomBytes(6).toString('hex')}`;
  const r = await ctx.exec.run(
    'systemd-run',
    ['--wait', '--quiet', '--collect', `--unit=${unit}`, ...props, '--', ...command],
    { mutating: true, timeoutMs, allowFailure: true },
  );
  if (r.dryRun) return r;
  await ctx.exec.run('journalctl', ['--sync'], { allowFailure: true });
  const log = await ctx.exec.run('journalctl', ['-u', `${unit}.service`, '-o', 'cat', '--no-pager', '-n', '200'], { allowFailure: true });
  return { ...r, stdout: log.stdout, stderr: r.stderr };
}

/**
 * Única forma de lanzar dnf desde el agente, siempre como unidad transitoria: el agente lleva
 * NoNewPrivileges y, con él, SELinux deniega la transición de dnf a rpm_script_t, así que ningún
 * script de paquete puede ejecutar /bin/sh. La unidad transitoria nace sin esa restricción.
 *
 * dnf termina con código 0 aunque fallen scripts posteriores a la instalación: también es error.
 */
export async function runDnf(ctx: Ctx, args: string[], opts: { allowFailure?: boolean; timeoutMs: number }): Promise<ExecResult> {
  const r = await runTransient(ctx, [], ['dnf', ...args], opts.timeoutMs);
  const output = `${r.stdout}\n${r.stderr}`.trim();
  if (!r.dryRun && !opts.allowFailure && (r.code !== 0 || /scriptlet failed|failed to exec scriptlet/i.test(output))) {
    throw new AgentError('EXEC_FAILED', `dnf falló: ${output.split('\n').slice(-6).join('\n')}`);
  }
  return r;
}
