import { packageListSchema } from './updates.js';
import { semverSchema } from './release.js';
import { z } from 'zod';
import { ipSchema, jailSchema } from './security.js';
import { accountLimitsSchema, NODE_VERSIONS, PHP_EXTENSIONS, PHP_EXTRA_VERSIONS } from './runtime.js';
import { appAdminPasswordSchema, appAdminUserSchema, APP_IDS, appPathSchema } from './apps.js';
import { extensionNameSchema } from './php.js';
import { docRootSchema, siteSpecSchema, appDirSchema } from './sites.js';
import { dnsZoneSchema, mailboxSpecSchema } from './dnsmail.js';
import {
  cronCommandSchema,
  dbIdentSchema,
  PHP_VERSION_RE,
  fileModeSchema,
  fileNameSchema,
  ipOrCidrSchema,
  isValidCron,
  portSchema,
  relPathSchema,
  SERVICE_NAME_RE,
  servicePasswordSchema,
  slugSchema,
  unixUserSchema,
  domainSchema,
} from './index-internal.js';

/**
 * Protocolo API → Agente.
 *
 * El agente SOLO ejecuta las acciones listadas en AGENT_ACTIONS. Cada acción
 * tiene un esquema de parámetros estricto (`.strict()` rechaza claves
 * desconocidas). No existe ninguna acción de "ejecutar comando".
 *
 * Transporte: HTTP sobre socket Unix (0660 root:dogpanel), con firma
 * HMAC-SHA256 del cuerpo + marca de tiempo + nonce (anti-replay).
 */

export const AGENT_PROTOCOL_VERSION = 1;
export const AGENT_HEADER_TS = 'x-dp-timestamp';
export const AGENT_HEADER_NONCE = 'x-dp-nonce';
export const AGENT_HEADER_SIG = 'x-dp-signature';
export const AGENT_MAX_SKEW_MS = 60_000;

const engine = z.enum(['mariadb', 'postgresql']);
const site = z.object({ slug: slugSchema }).strict();
const fileTarget = z.object({ slug: slugSchema, path: relPathSchema }).strict();
const cronExpr = z.string().refine(isValidCron, 'Expresión cron inválida');

export const SERVICE_ACTIONS = ['start', 'stop', 'restart', 'reload'] as const;
export const LOG_LINES_MAX = 2000;

/** Identificador de una operación larga: el agente registra su progreso bajo él. */
const operationId = z.string().uuid().optional();
const appVersionSchema = z.string().regex(/^\d{1,3}(\.\d{1,3}){1,3}$/);

export const AGENT_ACTIONS = {
  'agent.ping': z.object({}).strict(),

  // Sistema
  'system.info': z.object({}).strict(),
  'system.metrics': z.object({}).strict(),

  // Servicios (solo lista blanca, ver agente)
  'services.list': z.object({}).strict(),
  'services.control': z.object({ name: z.string().regex(SERVICE_NAME_RE), action: z.enum(SERVICE_ACTIONS) }).strict(),
  'services.diagnose': z.object({ name: z.string().regex(SERVICE_NAME_RE) }).strict(),

  // Sitios / Nginx
  // welcome: solo al crear el dominio; después su index.html es del cliente.
  'sites.apply': z.object({ spec: siteSpecSchema, welcome: z.boolean().default(false) }).strict(),
  'sites.migrate': z.object({ spec: siteSpecSchema, sftpUsers: z.array(z.string().regex(/^[a-z_][a-z0-9_-]{0,31}$/)).max(200).default([]) }).strict(),
  'sites.remove': z.object({ slug: slugSchema, deleteFiles: z.boolean().default(false) }).strict(),
  'sites.status': site,
  'sites.usage': site,
  'sites.traffic': site,
  'account.apply': z.object({ account: accountLimitsSchema }).strict(),
  'nginx.test': z.object({}).strict(),
  'nginx.reload': z.object({}).strict(),
  'nginx.status': z.object({}).strict(),

  // Aplicaciones de proceso
  'apps.control': z.object({ slug: slugSchema, action: z.enum(['start', 'stop', 'restart', 'status']) }).strict(),
  // Instalador de aplicaciones: la descarga, la verificación y la ejecución son del agente.
  'webapps.install': z
    .object({
      operationId,
      id: z.string().uuid(),
      slug: slugSchema,
      docRoot: docRootSchema,
      path: appPathSchema,
      app: z.enum(APP_IDS),
      version: appVersionSchema,
      phpVersion: z.string().regex(PHP_VERSION_RE),
      title: z.string().min(1).max(100),
      siteUrl: z.string().url().max(300),
      adminUser: appAdminUserSchema,
      adminPassword: appAdminPasswordSchema,
      adminEmail: z.string().email().max(200),
      db: z.object({ name: dbIdentSchema, username: dbIdentSchema, password: servicePasswordSchema }).strict().nullable(),
      adminDir: z.string().regex(/^admin-[a-z0-9]{8}$/).nullable().default(null),
      account: accountLimitsSchema.nullable().default(null),
      memoryMb: z.number().int().min(32).max(1024),
    })
    .strict(),
  // Actualizaciones del sistema: solo nombres de paquete; el agente decide la orden.
  'updates.check': z.object({ operationId }).strict(),
  'updates.preview': z.object({ packages: packageListSchema }).strict(),
  'updates.apply': z.object({ operationId, packages: packageListSchema }).strict(),
  // Actualización del propio panel: solo se admite un número de versión.
  'panel.status': z.object({}).strict(),
  'panel.update': z.object({ version: semverSchema }).strict(),
  'webapps.versions': z.object({ app: z.enum(APP_IDS) }).strict(),
  'webapps.status': z.object({ slug: slugSchema, id: z.string().uuid(), docRoot: docRootSchema, path: appPathSchema, app: z.enum(APP_IDS) }).strict(),
  'webapps.update': z
    .object({
      operationId,
      id: z.string().uuid(),
      slug: slugSchema,
      docRoot: docRootSchema,
      path: appPathSchema,
      app: z.enum(APP_IDS),
      version: appVersionSchema,
      phpVersion: z.string().regex(PHP_VERSION_RE),
      account: accountLimitsSchema.nullable().default(null),
      overwriteModified: z.boolean().default(false),
      siteUrl: z.string().url().max(300),
    })
    .strict(),
  'webapps.remove': z.object({ slug: slugSchema, id: z.string().uuid(), docRoot: docRootSchema, path: appPathSchema, app: z.enum(APP_IDS), deleteFiles: z.boolean() }).strict(),
  // PHP: extensiones del servidor y valores que aplica realmente el PHP de un sitio.
  'php.extensions': z.object({ version: z.string().regex(PHP_VERSION_RE) }).strict(),
  'php.extensionInstall': z.object({ operationId, version: z.string().regex(PHP_VERSION_RE), extension: extensionNameSchema }).strict(),
  'php.probe': z.object({ slug: slugSchema }).strict(),
  'db.tableCount': z.object({ name: dbIdentSchema }).strict(),
  'apps.build': z
    .object({
      operationId,
      slug: slugSchema,
      dir: appDirSchema,
      docRoot: docRootSchema,
      memoryMb: z.number().int().min(64).max(65536).nullable().default(null),
      nodeVersion: z.enum(NODE_VERSIONS).nullable().default(null),
      account: accountLimitsSchema.nullable().default(null),
    })
    .strict(),
  'files.fixPermissions': z.object({ slug: slugSchema, path: relPathSchema }).strict(),
  'apps.install': z
    .object({
      operationId,
      slug: slugSchema,
      runtime: z.enum(['node', 'python']),
      appDir: appDirSchema.default('app'),
      memoryMb: z.number().int().min(64).max(65536).nullable().default(null),
      nodeVersion: z.enum(NODE_VERSIONS).nullable().default(null),
      account: accountLimitsSchema.nullable().default(null),
    })
    .strict(),

  // DNS y correo (componentes opcionales)
  'dns.sync': z.object({ zones: z.array(dnsZoneSchema).max(2000) }).strict(),
  'mail.hash': z.object({ password: servicePasswordSchema }).strict(),
  'mail.sync': z.object({ mailboxes: z.array(mailboxSpecSchema).max(20000) }).strict(),

  // Versiones y extensiones
  'versions.status': z.object({}).strict(),
  'versions.nodeInstall': z.object({ version: z.enum(NODE_VERSIONS), operationId }).strict(),
  'versions.phpInstall': z.object({ version: z.enum(PHP_EXTRA_VERSIONS), extensions: z.array(z.enum(PHP_EXTENSIONS)).max(20).default([]), operationId }).strict(),

  // Bases de datos
  'db.status': z.object({}).strict(),
  'db.list': z.object({ engine }).strict(),
  'db.create': z.object({ engine, name: dbIdentSchema }).strict(),
  'db.drop': z.object({ engine, name: dbIdentSchema }).strict(),
  'db.userCreate': z.object({ engine, username: dbIdentSchema, password: servicePasswordSchema }).strict(),
  'db.userDrop': z.object({ engine, username: dbIdentSchema }).strict(),
  'db.userPassword': z.object({ engine, username: dbIdentSchema, password: servicePasswordSchema }).strict(),
  'db.grant': z
    .object({ engine, database: dbIdentSchema, username: dbIdentSchema, privileges: z.enum(['all', 'readonly']) })
    .strict(),
  'db.revoke': z.object({ engine, database: dbIdentSchema, username: dbIdentSchema }).strict(),
  'db.export': z.object({ engine, name: dbIdentSchema, slug: slugSchema }).strict(),
  'db.import': z.object({ engine, name: dbIdentSchema, slug: slugSchema, path: relPathSchema, owner: dbIdentSchema.nullable().default(null) }).strict(),

  // Administrador de archivos (confinado a la carpeta de cada sitio)
  'files.list': fileTarget,
  'files.read': fileTarget
    .extend({
      maxBytes: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).default(5 * 1024 * 1024),
      /** Lectura por tramos: la API no carga archivos grandes enteros en memoria. */
      offset: z.number().int().min(0).optional(),
      length: z.number().int().min(1).max(8 * 1024 * 1024).optional(),
    })
    .strict(),
  'files.write': fileTarget
    .extend({
      contentBase64: z.string().max(1500 * 1024 * 1024),
      overwrite: z.boolean().default(false),
      /** Subida por tramos: se acumulan en un temporal y `done` lo coloca en su destino. */
      part: z.object({ id: z.string().regex(/^[a-f0-9]{32}$/), done: z.boolean(), abort: z.boolean().optional() , offset: z.number().int().min(0).optional(), total: z.number().int().min(0).optional()}).strict().optional(),
    })
    .strict(),
  /** Tamaño de un destino y espacio libre del disco: base de las comprobaciones de cuota. */
  'files.probe': fileTarget,
  /** Bytes que ocupa un árbol o, si es un archivo comprimido, lo que ocupará al extraerlo. */
  'files.measure': fileTarget.extend({ archive: z.boolean().default(false) }).strict(),
  'files.mkdir': fileTarget,
  'files.rename': fileTarget.extend({ newName: fileNameSchema }).strict(),
  'files.delete': fileTarget,
  'files.chmod': fileTarget.extend({ mode: fileModeSchema }).strict(),
  'files.copy': fileTarget.extend({ dest: relPathSchema }).strict(),
  'files.move': fileTarget.extend({ dest: relPathSchema }).strict(),
  'files.extract': fileTarget.extend({ overwrite: z.boolean().default(false), maxBytes: z.number().int().min(0).optional(), job: z.string().regex(/^[a-f0-9]{32}$/).optional() }).strict(),
  'files.extractProgress': z.object({ job: z.string().regex(/^[a-f0-9]{32}$/) }).strict(),
  /** Guardado del editor: reemplazo atómico que conserva permisos; `baseHash` detecta conflictos. */
  'files.save': fileTarget.extend({ contentBase64: z.string().max(3 * 1024 * 1024), baseHash: z.string().regex(/^[a-f0-9]{64}$/).optional() }).strict(),

  // SSL
  'ssl.issue': z.object({ slug: slugSchema, domains: z.array(domainSchema).min(1).max(50), email: z.string().email().nullable() }).strict(),
  'ssl.renew': z.object({}).strict(),
  'ssl.status': z.object({ domain: domainSchema, slug: slugSchema.optional() }).strict(),
  'ssl.custom': z
    .object({ slug: slugSchema, domain: domainSchema, certificate: z.string().min(100).max(200_000), privateKey: z.string().min(100).max(20_000) })
    .strict(),

  // SFTP
  'sftp.create': z.object({ username: unixUserSchema, slug: slugSchema, password: servicePasswordSchema }).strict(),
  'sftp.delete': z.object({ username: unixUserSchema }).strict(),
  'sftp.password': z.object({ username: unixUserSchema, password: servicePasswordSchema }).strict(),
  /** Cuentas cuyo espacio vigila el agente mientras haya sesiones SFTP abiertas. */
  'sftp.guard': z
    .object({
      accounts: z
        .array(
          z
            .object({
              id: z.string().uuid(),
              /** Espacio para el contenido: la cuota menos lo reservado por subidas del panel. */
              quotaBytes: z.number().int().min(0),
              slugs: z.array(slugSchema).max(5000),
              users: z.array(unixUserSchema).max(5000),
            })
            .strict(),
        )
        .max(20_000),
    })
    .strict(),
  'sftp.setEnabled': z.object({ username: unixUserSchema, enabled: z.boolean() }).strict(),

  // Backups
  'backup.create': z
    .object({
      id: z.string().regex(/^[a-zA-Z0-9-]{8,64}$/),
      slug: slugSchema.nullable(),
      databases: z.array(z.object({ engine, name: dbIdentSchema })).max(50).default([]),
      includeFiles: z.boolean().default(true),
    })
    .strict(),
  'backup.verify': z.object({ id: z.string().regex(/^[a-zA-Z0-9-]{8,64}$/), sha256: z.string().regex(/^[a-f0-9]{64}$/) }).strict(),
  'backup.restore': z
    .object({
      id: z.string().regex(/^[a-zA-Z0-9-]{8,64}$/),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      slug: slugSchema.nullable(),
      restoreFiles: z.boolean(),
      restoreDatabases: z.boolean(),
      /** Usuario propietario de cada base PostgreSQL: la restauración se ejecuta con sus permisos. */
      owners: z.record(dbIdentSchema, dbIdentSchema).default({}),
      /** Pedida por un cliente: nunca se ejecuta un volcado como superusuario. */
      restricted: z.boolean().default(false),
    })
    .strict(),
  'backup.delete': z.object({ id: z.string().regex(/^[a-zA-Z0-9-]{8,64}$/) }).strict(),

  // Cron (sincroniza el conjunto completo de tareas)
  'cron.sync': z
    .object({
      jobs: z
        .array(
          z
            .object({
              id: z.string().uuid(),
              slug: slugSchema,
              schedule: cronExpr,
              command: cronCommandSchema,
              enabled: z.boolean(),
              account: accountLimitsSchema.nullable().optional(),
              readOnly: z.boolean().optional(),
            })
            .strict(),
        )
        .max(500),
    })
    .strict(),
  'cron.history': z.object({ id: z.string().uuid(), lines: z.number().int().min(1).max(500).default(50) }).strict(),

  // Logs
  'logs.sources': z.object({}).strict(),
  'logs.read': z
    .object({ source: z.string().regex(/^[a-z0-9:._-]{1,80}$/), lines: z.number().int().min(1).max(LOG_LINES_MAX).default(200) })
    .strict(),

  // Seguridad
  'security.firewall': z.object({}).strict(),
  'security.firewallAllow': z
    .object({ port: portSchema, protocol: z.enum(['tcp', 'udp']), source: ipOrCidrSchema.nullable() })
    .strict(),
  'security.firewallRemove': z
    .object({ port: portSchema, protocol: z.enum(['tcp', 'udp']), source: ipOrCidrSchema.nullable() })
    .strict(),
  'security.ports': z.object({}).strict(),
  'security.fail2ban': z.object({}).strict(),
  'security.ban': z.object({ jail: jailSchema, ip: ipSchema }).strict(),
  'security.unban': z.object({ jail: jailSchema, ip: ipSchema }).strict(),
  'security.trusted': z.object({ ips: z.array(ipSchema).max(100) }).strict(),
  'security.blocks': z.object({ ip: ipSchema }).strict(),

  // Registros y mantenimiento
  'logs.clear': z.object({ source: z.string().regex(/^[a-z0-9:._-]{1,80}$/), rotated: z.boolean().default(false) }).strict(),
  'logs.deleteLines': z.object({ source: z.string().regex(/^[a-z0-9:._-]{1,80}$/), lines: z.array(z.string().max(20_000)).min(1).max(2000) }).strict(),
  'ops.delete': z.object({ operationIds: z.array(z.uuid()).max(1000) }).strict(),
  'system.boot': z.object({}).strict(),
  'system.reboot': z.object({}).strict(),

  // Software
  'software.detect': z.object({}).strict(),
  'software.install': z.object({ component: z.string().regex(/^[a-z0-9.-]{1,40}$/), operationId }).strict(),

  // Registro de las operaciones largas (solo lectura).
  'ops.read': z.object({ operationId: z.string().uuid(), after: z.number().int().min(0).default(0) }).strict(),
} as const;

export type AgentAction = keyof typeof AGENT_ACTIONS;
export type AgentParams<A extends AgentAction> = z.input<(typeof AGENT_ACTIONS)[A]>;
export type AgentParsedParams<A extends AgentAction> = z.output<(typeof AGENT_ACTIONS)[A]>;

export const AGENT_ACTION_NAMES = Object.keys(AGENT_ACTIONS) as AgentAction[];

export function isAgentAction(a: string): a is AgentAction {
  return Object.prototype.hasOwnProperty.call(AGENT_ACTIONS, a);
}

export interface AgentRequestBody {
  action: string;
  params: unknown;
  requestId: string;
  actor?: string;
}

export interface AgentResponse<T = unknown> {
  ok: boolean;
  requestId: string;
  dryRun?: boolean;
  data?: T;
  error?: { code: string; message: string };
}

/** Mensaje canónico firmado: `${ts}.${nonce}.${body}`. */
export function agentSigningPayload(ts: string, nonce: string, body: string): string {
  return `${ts}.${nonce}.${body}`;
}

// ---- Tipos de resultados usados por el frontend ----

export interface SystemMetrics {
  ts: number;
  cpu: { usage: number; cores: number; load: [number, number, number]; model: string };
  memory: { total: number; used: number; available: number; swapTotal: number; swapUsed: number };
  disks: Array<{ mount: string; fs: string; total: number; used: number; available: number }>;
  network: { rxBytes: number; txBytes: number; interfaces: Array<{ name: string; rxBytes: number; txBytes: number }> };
  uptime: number;
}

export interface SystemInfo {
  hostname: string;
  os: { id: string; name: string; version: string; prettyName: string };
  kernel: string;
  arch: string;
  cpuModel: string;
  cores: number;
  memoryTotal: number;
  ips: Array<{ iface: string; address: string; family: 'IPv4' | 'IPv6'; internal: boolean }>;
  initSystem: 'systemd' | 'other';
  packageManager: 'apt' | 'dnf' | 'unknown';
  firewall: 'ufw' | 'firewalld' | 'nftables' | 'iptables' | 'none';
  agentMode: 'production' | 'sandbox';
  agentVersion: string;
}

export interface ServiceStatus {
  name: string;
  label: string;
  installed: boolean;
  active: string;
  sub: string;
  enabled: string;
  description: string;
  protected: boolean;
}

export interface FileEntry {
  name: string;
  type: 'file' | 'dir' | 'symlink' | 'other';
  size: number;
  mode: string;
  mtime: number;
  owner: string;
}

export interface ListeningPort {
  protocol: string;
  address: string;
  port: number;
  process: string;
}

export type SoftwareState =
  | 'not_installed'
  | 'installed'
  | 'stopped'
  | 'running'
  | 'incomplete'
  | 'config_error'
  | 'failed'
  | 'not_applicable';

export interface SoftwareComponent {
  id: string;
  label: string;
  installed: boolean;
  state: SoftwareState;
  detail: string | null;
  version: string | null;
  installable: boolean;
}

/** Etapas reales de una operación de instalación. */
export type OperationStage =
  | 'preparing'
  | 'waiting'
  | 'downloading'
  | 'installing'
  | 'configuring'
  | 'starting'
  | 'verifying'
  | 'completed'
  | 'failed';

export interface OperationEvent {
  seq: number;
  ts: string;
  level: 'info' | 'output' | 'warn' | 'error';
  stage: OperationStage;
  message: string;
  /** Solo cuando el gestor de paquetes da un porcentaje real (APT). */
  percent: number | null;
  /** Solo en el evento final de un fallo. */
  exitCode?: number | null;
}

/** Una versión concreta de PHP, Node.js o .NET. */
export interface SoftwareRuntime {
  kind: 'php' | 'node' | 'dotnet';
  version: string;
  state: SoftwareState;
  detail: string | null;
  extensions: string[];
}

export interface LogSource {
  id: string;
  label: string;
  group: 'system' | 'panel' | 'nginx' | 'security' | 'app' | 'service';
  /** Es un archivo: se puede vaciar o editar (el journal no). */
  file?: boolean;
}

export interface PhpModule {
  name: string;
  zend: boolean;
  /** Versión del paquete del sistema que la trae. */
  packageVersion: string | null;
}

export interface PhpExtensionsResult {
  version: string;
  modules: PhpModule[];
  /** Compiladas dentro de PHP: siempre activas. */
  builtin: string[];
}

export interface PhpProbe {
  running: boolean;
  error: string | null;
  version: string | null;
  ini: Record<string, string>;
  extensions: Record<string, string>;
  timezones: string[];
  nginxMaxBodyMb: number | null;
  diskFreeMb: number | null;
}
