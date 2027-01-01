import type { AgentAction, OperationStage } from '@dogpanel/shared';
import { AgentError, type Ctx } from './context.js';
import { ExecError, type ExecOptions, type ExecResult, type Executor } from './exec.js';
import { withPackageLock, type Operation } from './operations.js';
import { describeCommand, emitLine, failedPackage } from './output.js';
import { installedPackages } from './software.js';
import { runTransient } from './transient.js';

function stageFor(bin: string, args: readonly string[]): OperationStage | undefined {
  if (bin === 'curl') return 'downloading';
  if (bin === 'systemctl') return args.some((a) => ['enable', 'start', 'restart', 'reload'].includes(a)) ? 'starting' : 'configuring';
  if (bin === 'apt-get') return args[0] === 'update' ? 'preparing' : 'installing';
  if (bin === 'dnf') return 'installing';
  if (bin === 'add-apt-repository' || bin === 'rpm') return 'preparing';
  return 'configuring';
}

/**
 * Ejecutor que cuenta lo que hace: cada orden que modifica el sistema queda en el registro de la
 * operación, y apt-get se lanza en una unidad aparte para poder seguir su salida según se produce.
 */
function traced(ctx: Ctx, op: Operation, exec: Executor): Executor {
  const wrapper = Object.create(exec) as Executor;
  wrapper.run = async (bin: string, args: readonly string[], opts: ExecOptions = {}): Promise<ExecResult> => {
    if (!opts.mutating || bin === 'systemd-run') return exec.run(bin, args, opts);
    if (bin === 'apt-get') {
      const apt = ['-o', 'APT::Status-Fd=1', '-o', 'DPkg::Lock::Timeout=300', ...args];
      const env = Object.entries({ NEEDRESTART_MODE: 'a', NEEDRESTART_SUSPEND: '1', ...opts.env }).map(([k, v]) => `--setenv=${k}=${v}`);
      const r = await runTransient(ctx, env, ['apt-get', ...apt], opts.timeoutMs ?? 1_800_000);
      if (r.code !== 0 && !opts.allowFailure) {
        throw new ExecError(`apt-get falló: ${(op.errors.slice(-4).join('\n') || r.stdout.split('\n').slice(-6).join('\n')).trim()}`, r);
      }
      return r;
    }
    op.emit(`Ejecutando: ${describeCommand(bin, args)}`, { stage: stageFor(bin, args) });
    try {
      const r = await exec.run(bin, args, opts);
      if (r.dryRun) op.emit('Simulado: modo de pruebas, no se ha ejecutado', { level: 'warn' });
      else if (r.code !== 0) {
        op.exitCode = r.code;
        op.emit(`Código de salida ${r.code}: ${r.stderr.trim().split('\n').slice(-5).join(' · ')}`, { level: 'warn' });
        await unitJournal(ctx, op, bin, args);
      }
      return r;
    } catch (e) {
      if (e instanceof ExecError) {
        op.exitCode = e.result.code;
        for (const line of `${e.result.stdout}\n${e.result.stderr}`.trim().split('\n').slice(-30)) emitLine(op, line);
        await unitJournal(ctx, op, bin, args);
      }
      throw e;
    }
  };
  return wrapper;
}

/** Si un servicio no arranca, el motivo está en su registro, no en la salida de systemctl. */
async function unitJournal(ctx: Ctx, op: Operation, bin: string, args: readonly string[]): Promise<void> {
  const unit = bin === 'systemctl' ? args.find((a) => /\.(service|timer)$/.test(a)) : undefined;
  if (!unit) return;
  const log = await ctx.exec.run('journalctl', ['-u', unit, '-n', '20', '-o', 'cat', '--no-pager'], { allowFailure: true });
  for (const line of log.stdout.split('\n').filter(Boolean)) op.emit(`${unit}: ${line}`, { level: 'warn' });
}

const INSTALLS: Partial<Record<AgentAction, (p: Record<string, unknown>) => string>> = {
  'software.install': (p) => String(p.component),
  'updates.check': () => 'búsqueda de actualizaciones',
  'updates.apply': (p) => `actualización de ${(p.packages as string[]).length} paquete(s) del sistema`,
  'versions.phpInstall': (p) => `PHP ${String(p.version)}`,
  'versions.nodeInstall': (p) => `Node.js ${String(p.version)}`,
  'apps.install': (p) => `dependencias de ${String(p.slug)}`,
  'apps.build': (p) => `compilación de ${String(p.project)}`,
  'php.extensionInstall': (p) => `extensión ${String(p.extension)} de PHP ${String(p.version)}`,
  'webapps.install': (p) => `${String(p.app)} ${String(p.version)}`,
  'webapps.update': (p) => `actualización de ${String(p.app)} a ${String(p.version)}`,
};
/** Las que usan APT o DNF: van de una en una. */
const PACKAGE_ACTIONS = new Set<AgentAction>(['updates.check', 'updates.apply', 'software.install', 'versions.phpInstall', 'php.extensionInstall']);

/** Ejecuta una instalación anotando sistema, etapas y resultado. */
export async function tracked<T>(ctx: Ctx, op: Operation, action: AgentAction, params: Record<string, unknown>, fn: () => Promise<T>): Promise<T> {
  const label = INSTALLS[action]?.(params) ?? action;
  const usesPackages = PACKAGE_ACTIONS.has(action);
  ctx.operation = op;
  ctx.exec = traced(ctx, op, ctx.exec);
  const noun = action.startsWith('updates.') ? 'Operación' : 'Instalación';
  op.emit(`${noun === 'Operación' ? 'Inicio de' : 'Instalación de'} ${label}`, { stage: 'preparing' });
  op.emit(`Sistema: ${ctx.platform.prettyName} (${ctx.platform.packageManager})`);

  const run = async (): Promise<T> => {
    op.emit('Preparando', { stage: 'preparing' });
    const before = usesPackages ? await installedPackages(ctx) : null;
    const changes = async () => {
      if (!before) return [];
      const after = await installedPackages(ctx);
      return [...after].filter(([name, p]) => before.get(name)?.version !== p.version).map(([name, p]) => `${name} ${p.version}`);
    };
    try {
      const result = await fn();
      const added = await changes();
      if (added.length) op.emit(`Paquetes instalados o actualizados (${added.length}): ${added.join(', ')}`);
      else if (before) op.emit('No se instaló ningún paquete nuevo (ya estaban presentes)');
      op.emit(`${noun} completada`, { stage: 'completed' });
      return result;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      const culprit = op.errors.map(failedPackage).find(Boolean);
      op.emit(message, { level: 'error' });
      if (culprit) op.emit(`Falló en el paquete: ${culprit}`, { level: 'error' });
      const added = await changes().catch(() => []);
      if (added.length) op.emit(`Instalación parcial: ${added.length} paquete(s) quedaron instalados antes del fallo: ${added.join(', ')}`, { level: 'warn' });
      else if (before) op.emit('No quedó ningún paquete nuevo instalado', { level: 'warn' });
      const code = op.exitCode ?? (e instanceof ExecError ? e.result.code : null);
      op.emit(`${noun} fallida${code === null ? '' : ` (código de salida ${code})`}`, { level: 'error', stage: 'failed', exitCode: code });
      // El detalle técnico también se devuelve a la tarea, no solo al registro.
      if (e instanceof AgentError || e instanceof ExecError) throw e;
      throw new AgentError('INSTALL_FAILED', message);
    } finally {
      await op.flush();
    }
  };
  return usesPackages ? withPackageLock(op, label, run) : run();
}
