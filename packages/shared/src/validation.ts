import { z } from 'zod';

/**
 * Validadores estrictos compartidos por la API, el agente y el frontend.
 * Toda entrada que termine formando parte de un nombre de archivo, un
 * identificador SQL, un usuario del sistema o un argumento de proceso
 * DEBE pasar por uno de estos validadores.
 */

/** Nombre de dominio FQDN (minúsculas, sin comodines, sin punto final). */
export const DOMAIN_RE =
  /^(?=.{1,253}$)(?!-)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** Identificador corto seguro: usado para slugs, nombres de unidades systemd, etc. */
export const SLUG_RE = /^[a-z][a-z0-9-]{0,39}$/;

/** Identificador SQL seguro (MariaDB / PostgreSQL). */
export const DB_IDENT_RE = /^[a-z][a-z0-9_]{0,31}$/;

/** Usuario del sistema seguro (POSIX portable, sin mayúsculas). */
export const UNIX_USER_RE = /^[a-z_][a-z0-9_-]{0,30}$/;

/** Nombre de usuario del panel. */
export const PANEL_USER_RE = /^[a-zA-Z][a-zA-Z0-9_.-]{2,31}$/;

/** Nombre de servicio systemd permitido como entrada (se valida además contra lista blanca). */
export const SERVICE_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9@._-]{0,99}$/;

/** Versión de PHP (8.1, 8.3...). */
export const PHP_VERSION_RE = /^[5-9]\.[0-9]$/;

/** Reservados: no pueden usarse como usuarios del sistema ni de BD. */
export const RESERVED_NAMES = new Set([
  'root', 'admin', 'administrator', 'postgres', 'mysql', 'mariadb', 'www-data', 'nginx',
  'apache', 'daemon', 'bin', 'sys', 'sync', 'nobody', 'dogpanel', 'information_schema',
  'performance_schema', 'pg_catalog', 'template0', 'template1', 'sshd', 'systemd',
]);

export const domainSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(DOMAIN_RE, 'Dominio inválido');

export const slugSchema = z.string().regex(SLUG_RE, 'Identificador inválido');

export const dbIdentSchema = z
  .string()
  .regex(DB_IDENT_RE, 'Solo minúsculas, números y _ (máx. 32, empieza con letra)')
  .refine((v) => !RESERVED_NAMES.has(v), 'Nombre reservado');

export const unixUserSchema = z
  .string()
  .regex(UNIX_USER_RE, 'Usuario inválido')
  .refine((v) => !RESERVED_NAMES.has(v), 'Nombre reservado');

export const portSchema = z.coerce.number().int().min(1).max(65535);

/** Puerto no privilegiado para aplicaciones de usuario. */
export const appPortSchema = z.coerce.number().int().min(1024).max(65535);

export const phpVersionSchema = z.string().regex(PHP_VERSION_RE, 'Versión de PHP inválida');

const IPV4_RE = /^(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(\.(25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

export function isIPv4(v: string): boolean {
  return IPV4_RE.test(v);
}

export function isIPv6(v: string): boolean {
  if (!/^[0-9a-fA-F:.]+$/.test(v) || !v.includes(':')) return false;
  if ((v.match(/::/g) ?? []).length > 1) return false;
  const parts = v.split(':');
  return parts.length >= 3 && parts.length <= 8 && parts.every((p) => p.length <= 4 || isIPv4(p));
}

/** IP o CIDR (v4/v6). */
export function isIpOrCidr(v: string): boolean {
  const [ip, mask, extra] = v.split('/');
  if (extra !== undefined || !ip) return false;
  if (isIPv4(ip)) return mask === undefined || (/^\d{1,2}$/.test(mask) && Number(mask) <= 32);
  if (isIPv6(ip)) return mask === undefined || (/^\d{1,3}$/.test(mask) && Number(mask) <= 128);
  return false;
}

export const ipOrCidrSchema = z.string().trim().refine(isIpOrCidr, 'IP o CIDR inválido');

/**
 * Ruta relativa dentro de un directorio raíz. No admite rutas absolutas,
 * componentes "..", bytes nulos ni caracteres de control.
 * La verificación definitiva contra symlinks se hace en el agente (realpath).
 */
export function isSafeRelativePath(p: string): boolean {
  if (p.length > 1024) return false;
  if (/[\x00-\x1f\x7f]/.test(p)) return false;
  if (p.startsWith('/') || p.startsWith('\\')) return false;
  const parts = p.split('/');
  return parts.every((s) => s !== '..');
}

export const relPathSchema = z
  .string()
  .default('')
  .refine(isSafeRelativePath, 'Ruta inválida')
  .transform((p) => p.split('/').filter((s) => s && s !== '.').join('/'));

/** Nombre de archivo simple (sin separadores). */
export const fileNameSchema = z
  .string()
  .min(1)
  .max(255)
  .refine((n) => !n.includes('/') && n !== '.' && n !== '..' && !/[\x00-\x1f\x7f]/.test(n), 'Nombre inválido');

/** Modo octal de permisos. Se rechazan bits setuid/setgid/sticky y escritura para "otros". */
export const fileModeSchema = z
  .string()
  .regex(/^[0-7]{3}$/, 'Modo inválido (ej. 644)')
  .refine((m) => !['2', '3', '6', '7'].includes(m[2] ?? '0'), 'No se permite escritura para "otros"');

export interface PasswordCheck {
  ok: boolean;
  errors: string[];
}

/** Política de contraseñas del panel (misma regla en instalador, API y frontend). */
export function checkPasswordPolicy(pw: string, username?: string): PasswordCheck {
  const errors: string[] = [];
  if (pw.length < 12) errors.push('Mínimo 12 caracteres');
  if (pw.length > 256) errors.push('Máximo 256 caracteres');
  if (!/[a-z]/.test(pw)) errors.push('Debe incluir una minúscula');
  if (!/[A-Z]/.test(pw)) errors.push('Debe incluir una mayúscula');
  if (!/[0-9]/.test(pw)) errors.push('Debe incluir un número');
  if (!/[^A-Za-z0-9]/.test(pw)) errors.push('Debe incluir un símbolo');
  if (username && pw.toLowerCase().includes(username.toLowerCase())) {
    errors.push('No debe contener el nombre de usuario');
  }
  if (/^(.)\1+$/.test(pw)) errors.push('No puede ser un carácter repetido');
  return { ok: errors.length === 0, errors };
}

/**
 * Contraseña para servicios (BD, SFTP). Se restringe el juego de caracteres
 * para que sea seguro de transportar a herramientas externas.
 */
export const servicePasswordSchema = z
  .string()
  .min(12, 'Mínimo 12 caracteres')
  .max(128)
  .regex(/^[A-Za-z0-9!#$%&()*+,\-.:;<=>?@[\]^_{|}~]+$/, 'Caracteres no permitidos (sin comillas, espacios ni barras invertidas)');

/** Comando de cron: una línea, sin bytes de control. Se ejecuta como el usuario del sitio. */
export const cronCommandSchema = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .refine((c) => !/[\x00-\x08\x0a-\x1f\x7f]/.test(c), 'El comando debe ser una sola línea');

export function slugFromDomain(domain: string): string {
  const base = domain
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  const s = (/^[a-z]/.test(base) ? base : `s-${base}`).slice(0, 32).replace(/-+$/, '');
  return s;
}

/** Usuario del sistema asociado a un sitio: dp_<slug normalizado>. */
export function siteSystemUser(slug: string): string {
  return `dp_${slug.replace(/-/g, '_')}`.slice(0, 31);
}
