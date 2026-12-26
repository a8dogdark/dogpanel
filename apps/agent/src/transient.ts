import { randomBytes } from 'node:crypto';
import { AgentError, type Ctx } from './context.js';
import type { ExecResult } from './exec.js';
import { describeCommand, emitLine } from './output.js';

/** Sigue el registro de la unidad mientras se ejecuta y entrega cada línea nueva. */
function follow(ctx: Ctx, unit: string) {
  const lines: string[] = [];
  let cursor: string | null = null;
  const drain = async () => {
    const after = cursor ? [`--after-cursor=${cursor}`] : [];
    const r = await ctx.exec.run('journalctl', [`_SYSTEMD_UNIT=${unit}.service`, '-o', 'cat', '--no-pager', '--show-cursor', ...after], { allowFailure: true });
    for (const line of r.stdout.split('\n')) {
      const c = /^-- cursor: (.+)$/.exec(line);
      if (c) cursor = c[1]!;
      else if (line && !line.startsWith('-- ')) {
        lines.push(line);
        emitLine(ctx.operation!, line);
      }
    }
  };
  return { lines, drain };
}

/**
 * Ejecuta un comando en una unidad transitoria de systemd y devuelve su salida (leída del journal).
 *
 * No se usa "systemd-run --pipe": Node entrega sockets como entrada/salida y systemd 239
 * (AlmaLinux 8) rechaza la unidad ("Connection reset by peer").
 */
export async function runTransient(ctx: Ctx, props: string[], command: string[], timeoutMs: number, maxLines: number | 'all' = 200): Promise<ExecResult> {
  const unit = `dogpanel-run-${randomBytes(6).toString('hex')}`;
  const op = ctx.operation;
  const output = op ? follow(ctx, unit) : null;
  op?.emit(`Ejecutando: ${describeCommand(command[0]!, command.slice(1))}`);
  const launch = () =>
    ctx.exec.run('systemd-run', ['--wait', '--quiet', '--collect', `--unit=${unit}`, ...props, '--', ...command], {
      mutating: true,
      timeoutMs,
      allowFailure: true,
    });
  let done = false;
  const polling = output
    ? (async () => {
        while (!done) {
          await new Promise((resolve) => setTimeout(resolve, 700));
          await output.drain();
        }
      })()
    : null;
  let r: ExecResult;
  try {
    r = await launch();
  } finally {
    done = true;
    await polling;
  }
  if (r.dryRun) {
    op?.emit('Simulado: modo de pruebas, no se ha ejecutado', { level: 'warn' });
    return r;
  }
  await ctx.exec.run('journalctl', ['--sync'], { allowFailure: true });
  if (output) {
    await output.drain();
    if (r.code !== 0) {
      op!.exitCode = r.code;
      op!.emit(`La orden terminó con código de salida ${r.code}${r.stderr.trim() ? `: ${r.stderr.trim()}` : ''}`, { level: 'error' });
    }
    return { ...r, stdout: output.lines.join('\n'), stderr: r.stderr };
  }
  const log = await ctx.exec.run('journalctl', ['-u', `${unit}.service`, '-o', 'cat', '--no-pager', '-n', String(maxLines)], { allowFailure: true, maxBuffer: 32 * 1024 * 1024 });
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
  // Con seguimiento se quita -q (queremos ver descargas y paquetes) y se evita el búfer de Python.
  const op = ctx.operation;
  const r = op
    ? await runTransient(ctx, ['--setenv=PYTHONUNBUFFERED=1'], ['dnf', ...args.filter((a) => a !== '-q')], opts.timeoutMs)
    : await runTransient(ctx, [], ['dnf', ...args], opts.timeoutMs);
  const output = `${r.stdout}\n${r.stderr}`.trim();
  if (!r.dryRun && !opts.allowFailure && (r.code !== 0 || /scriptlet failed|failed to exec scriptlet/i.test(output))) {
    throw new AgentError('EXEC_FAILED', `dnf falló: ${output.split('\n').slice(-6).join('\n')}`);
  }
  return r;
}
