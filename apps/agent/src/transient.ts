import { randomBytes } from 'node:crypto';
import type { Ctx } from './context.js';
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
