import { createHmac, timingSafeEqual } from 'node:crypto';
import { appendFile, chmod, mkdir, rm } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { ZodError } from 'zod';
import {
  AGENT_ACTIONS,
  AGENT_HEADER_NONCE,
  AGENT_HEADER_SIG,
  AGENT_HEADER_TS,
  AGENT_MAX_SKEW_MS,
  agentSigningPayload,
  isAgentAction,
  type AgentAction,
  type AgentRequestBody,
  type AgentResponse,
} from '@dogpanel/shared';
import type { AgentConfig } from './config.js';
import { AgentError, createCtx } from './context.js';
import { ExecError, type Executor } from './exec.js';
import type { Platform } from './platform.js';
import { Operation } from './operations.js';
import { HANDLERS, READ_ONLY_ACTIONS } from './registry.js';
import { tracked } from './tracking.js';

const SENSITIVE_KEYS = new Set(['password', 'adminPassword', 'contentBase64', 'secret', 'token']);

export function redact(v: unknown, depth = 0): unknown {
  if (depth > 6) return '[…]';
  if (Array.isArray(v)) return v.slice(0, 50).map((x) => redact(x, depth + 1));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, val] of Object.entries(v)) out[k] = SENSITIVE_KEYS.has(k) ? '[REDACTADO]' : redact(val, depth + 1);
    return out;
  }
  if (typeof v === 'string' && v.length > 500) return `${v.slice(0, 500)}…`;
  return v;
}

/** Caché de nonces vistos dentro de la ventana de validez (anti-replay). */
class NonceCache {
  private seen = new Map<string, number>();
  check(nonce: string, now: number): boolean {
    if (this.seen.size > 50_000) {
      for (const [n, t] of this.seen) if (now - t > AGENT_MAX_SKEW_MS * 2) this.seen.delete(n);
    }
    if (this.seen.has(nonce)) return false;
    this.seen.set(nonce, now);
    return true;
  }
}

export function verifySignature(secret: string, ts: string, nonce: string, body: string, sig: string): boolean {
  const expected = createHmac('sha256', secret).update(agentSigningPayload(ts, nonce, body)).digest();
  let given: Buffer;
  try {
    given = Buffer.from(sig, 'hex');
  } catch {
    return false;
  }
  return given.length === expected.length && timingSafeEqual(given, expected);
}

export interface AgentServerDeps {
  config: AgentConfig;
  exec: Executor;
  platform: Platform;
  log?: (msg: string) => void;
}

export function createAgentServer(deps: AgentServerDeps): http.Server {
  const { config } = deps;
  const nonces = new NonceCache();
  const log = deps.log ?? ((m: string) => console.log(m));
  const auditFile = path.join(config.logDir, 'agent-audit.log');
  const maxBody = Math.ceil(config.maxUploadBytes * 1.4) + 1024 * 1024;

  async function audit(entry: Record<string, unknown>) {
    try {
      await mkdir(config.logDir, { recursive: true });
      await appendFile(auditFile, `${JSON.stringify({ ts: new Date().toISOString(), ...entry })}\n`, { mode: 0o640 });
    } catch (e) {
      log(`No se pudo escribir la auditoría: ${(e as Error).message}`);
    }
  }

  function send(res: http.ServerResponse, status: number, body: AgentResponse) {
    const json = JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json) });
    res.end(json);
  }

  return http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/action') {
      send(res, 404, { ok: false, requestId: '', error: { code: 'NOT_FOUND', message: 'Ruta no encontrada' } });
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > maxBody) {
        aborted = true;
        send(res, 413, { ok: false, requestId: '', error: { code: 'TOO_LARGE', message: 'Petición demasiado grande' } });
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (aborted) return;
      void handle(Buffer.concat(chunks).toString('utf8'), req, res);
    });
  });

  async function handle(raw: string, req: http.IncomingMessage, res: http.ServerResponse) {
    const ts = String(req.headers[AGENT_HEADER_TS] ?? '');
    const nonce = String(req.headers[AGENT_HEADER_NONCE] ?? '');
    const sig = String(req.headers[AGENT_HEADER_SIG] ?? '');
    const now = Date.now();

    if (!/^\d{13}$/.test(ts) || Math.abs(now - Number(ts)) > AGENT_MAX_SKEW_MS || !/^[a-f0-9]{32}$/.test(nonce)) {
      await audit({ event: 'auth_failed', reason: 'timestamp/nonce' });
      return send(res, 401, { ok: false, requestId: '', error: { code: 'UNAUTHORIZED', message: 'Firma caducada o inválida' } });
    }
    if (!verifySignature(config.secret, ts, nonce, raw, sig)) {
      await audit({ event: 'auth_failed', reason: 'signature' });
      return send(res, 401, { ok: false, requestId: '', error: { code: 'UNAUTHORIZED', message: 'Firma inválida' } });
    }
    if (!nonces.check(nonce, now)) {
      await audit({ event: 'auth_failed', reason: 'replay' });
      return send(res, 401, { ok: false, requestId: '', error: { code: 'REPLAY', message: 'Petición repetida' } });
    }

    let body: AgentRequestBody;
    try {
      body = JSON.parse(raw) as AgentRequestBody;
    } catch {
      return send(res, 400, { ok: false, requestId: '', error: { code: 'BAD_JSON', message: 'JSON inválido' } });
    }
    const requestId = typeof body.requestId === 'string' ? body.requestId.slice(0, 64) : '';
    const actor = typeof body.actor === 'string' ? body.actor.slice(0, 64) : 'api';

    if (typeof body.action !== 'string' || !isAgentAction(body.action)) {
      await audit({ event: 'rejected', action: String(body.action).slice(0, 64), actor, requestId, reason: 'acción no permitida' });
      return send(res, 403, { ok: false, requestId, error: { code: 'ACTION_NOT_ALLOWED', message: 'Acción no permitida' } });
    }
    const action: AgentAction = body.action;
    const started = Date.now();
    try {
      const params = AGENT_ACTIONS[action].parse(body.params ?? {});
      const ctx = createCtx(config, deps.exec, deps.platform, actor);
      const handler = HANDLERS[action] as (c: typeof ctx, p: unknown) => Promise<unknown>;
      const operationId = action === 'ops.read' ? undefined : (params as { operationId?: string }).operationId;
      const data = operationId
        ? await tracked(ctx, await Operation.create(config.stateDir, operationId), action, params as Record<string, unknown>, () => handler(ctx, params))
        : await handler(ctx, params);
      if (!READ_ONLY_ACTIONS.has(action)) {
        await audit({ event: 'action', action, actor, requestId, ok: true, ms: Date.now() - started, params: redact(params), dryRun: config.mode === 'sandbox' });
      }
      return send(res, 200, { ok: true, requestId, data, dryRun: config.mode === 'sandbox' });
    } catch (e) {
      let code = 'INTERNAL';
      let message = 'Error interno del agente';
      let status = 500;
      if (e instanceof ZodError) {
        code = 'VALIDATION';
        status = 422;
        message = e.issues.map((i) => `${i.path.join('.') || 'params'}: ${i.message}`).join('; ');
      } else if (e instanceof AgentError) {
        code = e.code;
        status = 400;
        message = e.message;
      } else if (e instanceof ExecError) {
        code = 'EXEC_FAILED';
        status = 502;
        message = e.message;
      } else if (e instanceof Error) {
        log(`[${requestId}] ${action}: ${e.stack ?? e.message}`);
        const errno = (e as NodeJS.ErrnoException).code;
        if (errno === 'ENOENT') {
          code = 'NOT_FOUND';
          status = 404;
          message = 'No encontrado';
        } else if (errno === 'EACCES' || errno === 'EPERM') {
          code = 'PERMISSION_DENIED';
          status = 403;
          message = 'Permiso denegado en el sistema';
        } else if (errno === 'ENOTEMPTY' || errno === 'EEXIST') {
          code = errno;
          status = 409;
          message = errno === 'EEXIST' ? 'Ya existe' : 'El directorio no está vacío';
        }
      }
      await audit({ event: 'action', action, actor, requestId, ok: false, code, message: message.slice(0, 500), ms: Date.now() - started });
      return send(res, status, { ok: false, requestId, error: { code, message } });
    }
  }
}

/** Escucha en el socket Unix con permisos 0660 (y grupo del panel en producción). */
export async function listenOnSocket(server: http.Server, socketPath: string): Promise<void> {
  if (Buffer.byteLength(socketPath) > 100) {
    throw new Error(`La ruta del socket es demasiado larga para un socket Unix (máx. ~100 bytes): ${socketPath}`);
  }
  await mkdir(path.dirname(socketPath), { recursive: true, mode: 0o750 });
  await rm(socketPath, { force: true });
  const oldUmask = process.umask(0o117);
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => resolve());
    });
  } finally {
    process.umask(oldUmask);
  }
  await chmod(socketPath, 0o660);
}
