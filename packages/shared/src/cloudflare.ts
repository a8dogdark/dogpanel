import { z } from 'zod';

export const CLOUDFLARE_STATUSES = ['connected', 'invalid_token', 'insufficient_permissions', 'communication_error', 'not_configured'] as const;
export type CloudflareStatus = (typeof CLOUDFLARE_STATUSES)[number];

export const CLOUDFLARE_STATUS_LABEL: Record<CloudflareStatus, string> = {
  connected: 'Conectado',
  invalid_token: 'Token inválido',
  insufficient_permissions: 'Permisos insuficientes',
  communication_error: 'Error de comunicación',
  not_configured: 'No configurado',
};

export const cloudflareTokenSchema = z
  .object({ token: z.string().trim().regex(/^[A-Za-z0-9_-]{30,200}$/, 'El API Token de Cloudflare no tiene un formato válido') })
  .strict();
export const cloudflareZoneSchema = z.object({ zoneId: z.string().regex(/^[a-f0-9]{32}$/, 'Zona inválida') }).strict();

export interface CloudflareZone {
  id: string;
  name: string;
  accountId: string;
  accountName: string;
}

/** Nunca incluye el token: solo sus últimos cuatro caracteres. */
export interface CloudflareDTO {
  status: CloudflareStatus;
  tokenHint: string | null;
  accountId: string | null;
  accountName: string | null;
  zoneId: string | null;
  zoneName: string | null;
  checkedAt: string | null;
  /** Dominio del sitio con el que debe corresponder la zona (null en la conexión del panel). */
  domain: string | null;
}

/** ¿El dominio es la zona o cuelga de ella? */
export function domainInZone(domain: string, zone: string): boolean {
  const d = domain.toLowerCase();
  const z2 = zone.toLowerCase();
  return d === z2 || d.endsWith(`.${z2}`);
}
