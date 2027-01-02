import { z } from 'zod';

/** Bloqueos de IP (Fail2ban), limpieza de registros y reinicio del servidor. */

export const ipSchema = z.union([z.ipv4(), z.ipv6()], 'Dirección IP no válida');
export const jailSchema = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/, 'Jail no válida');

/** Jail propia que bloquea, al primer evento, las solicitudes web claramente maliciosas. */
export const WEB_ATTACK_JAIL = 'dogpanel-web';

const JAILS: Record<string, { service: string; reason: string }> = {
  sshd: { service: 'SSH', reason: 'Fuerza bruta contra SSH' },
  'dogpanel-auth': { service: 'Inicio de sesión del panel', reason: 'Intentos de autenticación fallidos' },
  [WEB_ATTACK_JAIL]: { service: 'Servidor web', reason: 'Solicitud HTTP maliciosa' },
};

export function jailInfo(jail: string): { service: string; reason: string } {
  return JAILS[jail] ?? { service: jail, reason: `Detección de la jail «${jail}»` };
}

/** Nombres de las reglas que anota Nginx (installer/templates/nginx-guard.conf). */
export const ATTACK_RULES: Record<string, string> = {
  'sqli-union': 'Inyección SQL (UNION SELECT)',
  'sqli-boolean': 'Inyección SQL (condición siempre cierta)',
  'sqli-func': 'Inyección SQL (funciones de tiempo o archivos)',
  'sqli-schema': 'Inyección SQL (lectura del esquema)',
  traversal: 'Recorrido de directorios hacia archivos del sistema',
  xss: 'XSS con carga ejecutable',
  rce: 'Intento de ejecución de órdenes',
  probe: 'Sondeo de una vulnerabilidad o un secreto',
  'ua-exploit': 'Cabecera con carga de explotación',
};

export interface BanEvent {
  at: string;
  jail: string;
  type: 'Found' | 'Ban' | 'Unban' | 'Attack';
  ip: string;
  /** Solo detecciones web: regla, petición y respuesta enviada. */
  rule?: string;
  request?: string;
  status?: number;
}

export interface JailState {
  name: string;
  currentlyFailed: number;
  totalFailed: number;
  currentlyBanned: number;
  totalBanned: number;
  banned: Array<{ ip: string; bannedAt: string | null; expiresAt: string | null }>;
}

export interface Fail2banState {
  installed: boolean;
  running: boolean;
  jails: JailState[];
  events: BanEvent[];
  trusted: string[];
}

export interface BanDTO {
  ip: string;
  jail: string;
  service: string;
  reason: string;
  bannedAt: string | null;
  expiresAt: string | null;
  endedAt: string | null;
  endedBy: string | null;
  active: boolean;
  /** Detecciones registradas de esa IP en esa jail. */
  events: number;
  manual: boolean;
  createdBy: string | null;
}

export interface BansDTO {
  installed: boolean;
  running: boolean;
  jails: Array<{ name: string; service: string; currentlyBanned: number; totalBanned: number; totalFailed: number }>;
  active: BanDTO[];
  history: BanDTO[];
  trusted: string[];
  myIp: string;
}

export interface BanDetailDTO {
  ip: string;
  bans: BanDTO[];
  events: BanEvent[];
}

export interface LockedUserDTO {
  id: string;
  username: string;
  role: 'admin' | 'staff' | 'client';
  failedAttempts: number;
  reason: string;
  lockedUntil: string;
  lastAttemptIp: string | null;
}

export interface BootDTO {
  bootId: string;
  bootedAt: string;
}
