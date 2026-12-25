import { z } from 'zod';
import { domainSchema } from './validation.js';

/**
 * Registros DNS y buzones. La validación es estricta porque estos valores acaban en
 * archivos de zona y mapas de correo: un salto de línea o un paréntesis no puede colarse.
 */

export const DNS_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SRV', 'CAA'] as const;

const host = /^([a-z0-9_]([a-z0-9_-]{0,62})\.)*[a-z0-9_]([a-z0-9_-]{0,62})\.?$|^@$/i;

export const dnsEntrySchema = z
  .object({
    name: z.string().trim().max(253).regex(/^(@|\*|(\*\.)?[a-z0-9_]([a-z0-9_-]{0,62})(\.[a-z0-9_]([a-z0-9_-]{0,62}))*)$/i, 'Nombre inválido'),
    type: z.enum(DNS_TYPES),
    value: z.string().min(1).max(2048).regex(/^[\x20-\x7e]+$/, 'Solo caracteres ASCII imprimibles en una línea'),
    ttl: z.number().int().min(60).max(604800),
    priority: z.number().int().min(0).max(65535).nullable(),
  })
  .superRefine((v, ctx) => {
    const bad = (message: string) => ctx.addIssue({ code: 'custom', path: ['value'], message });
    switch (v.type) {
      case 'A':
        if (!/^((25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(25[0-5]|2[0-4]\d|1?\d?\d)$/.test(v.value)) bad('IPv4 inválida');
        break;
      case 'AAAA':
        if (!/^[0-9a-f:]{2,39}$/i.test(v.value) || !v.value.includes(':')) bad('IPv6 inválida');
        break;
      case 'CNAME':
      case 'NS':
        if (!host.test(v.value)) bad('Nombre de destino inválido');
        break;
      case 'MX':
        if (!host.test(v.value)) bad('Nombre de destino inválido');
        if (v.priority === null) bad('MX requiere prioridad');
        break;
      case 'SRV':
        if (!/^\d{1,5} \d{1,5} [a-z0-9_.-]+$/i.test(v.value)) bad('Formato SRV: peso puerto destino');
        if (v.priority === null) bad('SRV requiere prioridad');
        break;
      case 'CAA':
        if (!/^(0|128) (issue|issuewild|iodef) "[a-z0-9@:._/-]*"$/i.test(v.value)) bad('Formato CAA: 0 issue "letsencrypt.org"');
        break;
      case 'TXT':
        break;
    }
  });
export type DnsEntry = z.infer<typeof dnsEntrySchema>;

export const dnsZoneSchema = z.object({ name: domainSchema, records: z.array(dnsEntrySchema).max(500) }).strict();

export const mailAddressSchema = z
  .string()
  .trim()
  .toLowerCase()
  .max(200)
  .regex(/^[a-z0-9]([a-z0-9._-]{0,62}[a-z0-9])?@([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/, 'Dirección de correo inválida')
  .refine((a) => !a.includes('..'), 'Dirección de correo inválida');

export const mailHashSchema = z.string().regex(/^\{SHA512-CRYPT\}\$6\$[A-Za-z0-9./]{1,16}\$[A-Za-z0-9./]{86}$/);

export const mailboxSpecSchema = z.object({ address: mailAddressSchema, hash: mailHashSchema, quotaMb: z.number().int().min(16).max(102400) }).strict();
