import { hkdfSync } from 'node:crypto';
import type { CloudflareStatus, CloudflareZone } from '@dogpanel/shared';

const API = 'https://api.cloudflare.com/client/v4';

export type Fetch = typeof fetch;

export interface Probe {
  status: CloudflareStatus;
  zones: CloudflareZone[];
}

/** Clave propia para Cloudflare, derivada de la del panel (que no está en la base de datos). */
export function cloudflareKey(master: Buffer): Buffer {
  return Buffer.from(hkdfSync('sha256', master, Buffer.alloc(0), 'dogpanel:cloudflare', 32));
}

interface Reply {
  success?: boolean;
  result?: Array<{ id: string; name: string; account?: { id?: string; name?: string } }>;
  result_info?: { total_pages?: number };
}

/**
 * Comprueba el token leyendo las zonas que alcanza (solo necesita "Zone → Zone → Read").
 * Nunca modifica nada en Cloudflare y nunca propaga el token en errores.
 */
export async function probeToken(token: string, fetcher: Fetch = fetch): Promise<Probe> {
  const zones: CloudflareZone[] = [];
  try {
    for (let page = 1; page <= 20; page++) {
      const res = await fetcher(`${API}/zones?per_page=50&page=${page}`, {
        headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status === 429 || res.status >= 500) return { status: 'communication_error', zones: [] };
      if (res.status === 400 || res.status === 401) return { status: 'invalid_token', zones: [] };
      if (res.status === 403) {
        // Cloudflare responde 403 tanto a un token inexistente (código 9109) como a uno sin permiso.
        const body = (await res.json().catch(() => null)) as { errors?: Array<{ code?: number; message?: string }> } | null;
        const bad = body?.errors?.some((e) => e.code === 1000 || e.code === 6003 || /invalid (access|api) token/i.test(e.message ?? ''));
        return { status: bad ? 'invalid_token' : 'insufficient_permissions', zones: [] };
      }
      const body = (await res.json()) as Reply;
      if (!res.ok || !body.success || !Array.isArray(body.result)) return { status: 'communication_error', zones: [] };
      for (const z of body.result) zones.push({ id: z.id, name: z.name, accountId: z.account?.id ?? '', accountName: z.account?.name ?? '' });
      if (page >= (body.result_info?.total_pages ?? 1)) break;
    }
  } catch {
    return { status: 'communication_error', zones: [] };
  }
  // Un token válido que no alcanza ninguna zona no sirve para nada: le falta permiso o alcance.
  return { status: zones.length ? 'connected' : 'insufficient_permissions', zones };
}
