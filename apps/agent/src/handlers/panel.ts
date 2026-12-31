import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { PanelAgentStatus, PanelOperation } from '@dogpanel/shared';
import { AgentError, type Ctx } from '../context.js';
import { sanitize } from '../operations.js';

/**
 * Actualización del propio DOGPANEL. El agente no descarga nada: lanza `installer/self-update.sh`
 * de la versión instalada en una unidad transitoria (sobrevive al reinicio del agente y la API).
 * Lo único que recibe de la API es el número de versión aprobado por el administrador.
 */
export const UPDATE_UNIT = 'dogpanel-selfupdate';
const SCRIPT = '/opt/dogpanel/current/installer/self-update.sh';
/** Fuera de /var/lib/dogpanel: la escribe root y el usuario del panel no puede tocarla. */
const DIR = '/var/lib/dogpanel-update';

const readText = (file: string) => fs.readFile(file, 'utf8').catch(() => '');

function parseOperation(text: string): PanelOperation | null {
  try {
    const o = JSON.parse(text) as PanelOperation;
    return typeof o?.state === 'string' && typeof o.to === 'string' ? o : null;
  } catch {
    return null;
  }
}

async function unitActive(ctx: Ctx): Promise<boolean> {
  const r = await ctx.exec.run('systemctl', ['is-active', `${UPDATE_UNIT}.service`], { allowFailure: true });
  return /^(active|activating|deactivating|reloading)$/.test(r.stdout.trim());
}

export async function status(ctx: Ctx): Promise<PanelAgentStatus> {
  const dir = ctx.sys(DIR);
  const operation = parseOperation(await readText(path.join(dir, 'status.json')));
  // update.sh anota su etapa en un archivo aparte mientras se ejecuta.
  if (operation?.state === 'running') operation.stage = (await readText(path.join(dir, 'stage'))).trim() || operation.stage;
  if (operation?.state === 'running' && !ctx.exec.isSandbox && !(await unitActive(ctx))) {
    operation.state = 'failed';
    operation.error = `La actualización se interrumpió sin terminar.${operation.backup ? ` Respaldo previo: ${operation.backup}` : ''}`;
  }
  const history = (await readText(path.join(dir, 'history.jsonl')))
    .split('\n')
    .map(parseOperation)
    .filter((o): o is PanelOperation => o !== null)
    .slice(-30)
    .reverse();
  const log = (await readText(path.join(dir, 'current.log'))).split('\n').filter(Boolean).slice(-200).map(sanitize);
  return { operation, history, log };
}

export async function update(ctx: Ctx, p: { version: string }): Promise<{ started: true }> {
  if (!ctx.exec.isSandbox && (await unitActive(ctx))) throw new AgentError('BUSY', 'Ya hay una actualización del panel en curso');
  const actor = ctx.actor.replace(/[^A-Za-z0-9_.-]/g, '').slice(0, 32) || 'admin';
  // El nombre fijo de la unidad impide, además, dos ejecuciones simultáneas.
  await ctx.exec.run('systemd-run', ['--collect', '--quiet', `--unit=${UPDATE_UNIT}`, '--property=ExecStopPost=-/usr/bin/systemctl start --no-block dogpanel-recover.service', `--setenv=DP_ACTOR=${actor}`, '--', 'bash', SCRIPT, p.version], { mutating: true });
  return { started: true };
}
