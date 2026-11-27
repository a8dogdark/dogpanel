import type { FastifyInstance } from 'fastify';
import type { SystemInfo } from '@dogpanel/shared';

let cache: { at: number; info: SystemInfo } | null = null;

/** Información del sistema del agente, cacheada 60 s. Devuelve null si el agente no responde. */
export async function getSystemInfo(app: FastifyInstance, force = false): Promise<SystemInfo | null> {
  if (!force && cache && Date.now() - cache.at < 60_000) return cache.info;
  try {
    const info = await app.agent.call<SystemInfo>('system.info', {}, { timeoutMs: 5000 });
    cache = { at: Date.now(), info };
    return info;
  } catch {
    return cache?.info ?? null;
  }
}
