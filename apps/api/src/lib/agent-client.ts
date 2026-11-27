import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import http from 'node:http';
import {
  AGENT_HEADER_NONCE,
  AGENT_HEADER_SIG,
  AGENT_HEADER_TS,
  AGENT_ACTIONS,
  agentSigningPayload,
  type AgentAction,
  type AgentParams,
  type AgentResponse,
} from '@dogpanel/shared';
import { HttpError } from './errors.js';

export interface AgentCallOptions {
  timeoutMs?: number;
  actor?: string;
}

export interface AgentClient {
  call<T = unknown>(action: AgentAction, params: AgentParams<AgentAction>, opts?: AgentCallOptions): Promise<T>;
  ping(): Promise<boolean>;
  lastDryRun: boolean;
}

/**
 * Cliente del agente: HTTP sobre socket Unix con firma HMAC-SHA256.
 * Los parámetros se validan localmente ANTES de enviarse (falla rápido) y el
 * agente vuelve a validarlos (nunca confía en la API).
 */
export function createAgentClient(socketPath: string, secret: string): AgentClient {
  const client: AgentClient = {
    lastDryRun: false,
    async call<T>(action: AgentAction, params: unknown, opts: AgentCallOptions = {}): Promise<T> {
      const parsed = AGENT_ACTIONS[action].safeParse(params ?? {});
      if (!parsed.success) {
        throw new HttpError(422, 'VALIDATION', parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
      }
      const body = JSON.stringify({ action, params: params ?? {}, requestId: randomUUID(), actor: opts.actor });
      const ts = String(Date.now());
      const nonce = randomBytes(16).toString('hex');
      const sig = createHmac('sha256', secret).update(agentSigningPayload(ts, nonce, body)).digest('hex');
      const res = await new Promise<{ status: number; body: string }>((resolve, reject) => {
        const req = http.request(
          {
            socketPath,
            path: '/v1/action',
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'content-length': Buffer.byteLength(body),
              [AGENT_HEADER_TS]: ts,
              [AGENT_HEADER_NONCE]: nonce,
              [AGENT_HEADER_SIG]: sig,
            },
            timeout: opts.timeoutMs ?? 60_000,
          },
          (r) => {
            const chunks: Buffer[] = [];
            r.on('data', (c: Buffer) => chunks.push(c));
            r.on('end', () => resolve({ status: r.statusCode ?? 500, body: Buffer.concat(chunks).toString('utf8') }));
            r.on('error', reject);
          },
        );
        req.on('timeout', () => req.destroy(new Error('Tiempo de espera agotado con el agente')));
        req.on('error', reject);
        req.end(body);
      }).catch((e: Error) => {
        throw new HttpError(503, 'AGENT_UNAVAILABLE', `El agente no está disponible: ${e.message}`);
      });
      let parsedRes: AgentResponse<T>;
      try {
        parsedRes = JSON.parse(res.body) as AgentResponse<T>;
      } catch {
        throw new HttpError(502, 'AGENT_BAD_RESPONSE', 'Respuesta inválida del agente');
      }
      client.lastDryRun = Boolean(parsedRes.dryRun);
      if (!parsedRes.ok) {
        const status = res.status === 422 ? 422 : res.status === 401 ? 502 : res.status >= 500 ? 502 : 400;
        throw new HttpError(status, parsedRes.error?.code ?? 'AGENT_ERROR', parsedRes.error?.message ?? 'Error del agente');
      }
      return parsedRes.data as T;
    },
    async ping() {
      try {
        await client.call('agent.ping', {}, { timeoutMs: 3000 });
        return true;
      } catch {
        return false;
      }
    },
  };
  return client;
}
