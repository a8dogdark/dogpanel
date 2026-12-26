import type { PhpSettings } from './php.js';
import type { PlanFeature } from './runtime.js';
import type { Permission, Role } from './rbac.js';
import type { SiteType } from './sites.js';
import type { ServiceStatus, SystemInfo, SystemMetrics } from './agent-protocol.js';

/** DTOs que la API devuelve al frontend. */

export interface MeDTO {
  user: UserDTO;
  permissions: Permission[];
  csrfToken: string;
  sandbox: boolean;
  /** 'ok' si superó el segundo factor; si no, qué le falta. */
  mfa: 'ok' | 'setup' | 'verify';
  notices: Array<{ id: string; message: string; createdAt: string }>;
  /** Servicio de hosting que el cliente está administrando en esta sesión. */
  service?: { id: string; planName: string; domain: string | null; status: AccountStatus };
}

export interface MfaStatusDTO {
  enabledAt: string | null;
  recoveryRemaining: number;
}

export interface MfaUserDTO extends MfaStatusDTO {
  id: string;
  username: string;
  role: Role;
  isActive: boolean;
}

export interface UserDTO {
  id: string;
  username: string;
  email: string | null;
  role: Role;
  isActive: boolean;
  mustChangePassword: boolean;
  createdAt: string;
  lastLoginAt: string | null;
}

export interface SessionDTO {
  id: string;
  ip: string | null;
  userAgent: string | null;
  createdAt: string;
  lastSeenAt: string;
  current: boolean;
}

export interface SiteDTO {
  id: string;
  domain: string;
  slug: string;
  type: SiteType;
  docRoot: string;
  phpVersion: string | null;
  appPort: number | null;
  appCommand: string | null;
  proxyTarget: string | null;
  enabled: boolean;
  sslEnabled: boolean;
  sslExpiresAt: string | null;
  forceHttps: boolean;
  status: 'active' | 'disabled' | 'error' | 'pending';
  lastError: string | null;
  systemUser: string;
  rootPath: string;
  aliases: string[];
  /** Dominio principal, dominio adicional o subdominio (los alias van en `aliases`). */
  kind: 'primary' | 'addon' | 'subdomain';
  parentId: string | null;
  createdAt: string;
  updatedAt: string;
  phpSettings: PhpSettings;
  nodeVersion: string | null;
  webServer: 'nginx' | 'apache';
  sslCustom: boolean;
  overQuota: boolean;
  overTraffic: boolean;
}

export interface DomainDTO {
  id: string;
  siteId: string;
  siteDomain: string;
  name: string;
  kind: 'alias';
  createdAt: string;
}

export const DNS_RECORD_TYPES = ['A', 'AAAA', 'CNAME', 'MX', 'TXT', 'NS', 'SRV', 'CAA'] as const;
export type DnsRecordType = (typeof DNS_RECORD_TYPES)[number];

export interface DnsRecordDTO {
  id: string;
  zone: string;
  name: string;
  type: DnsRecordType;
  value: string;
  ttl: number;
  priority: number | null;
}

export interface MailboxDTO {
  id: string;
  address: string;
  quotaMb: number;
  createdAt: string;
}

export interface VersionsDTO {
  node: { system: string; installed: string[] };
  php: string[];
  python: string | null;
  apache: boolean;
  memoryMb: number;
  arch: string;
  components: Record<string, string>;
}

export interface DatabaseDTO {
  id: string;
  engine: 'mariadb' | 'postgresql';
  name: string;
  siteId: string | null;
  createdAt: string;
  grants: Array<{ userId: string; username: string; privileges: 'all' | 'readonly' }>;
}

export interface DbUserDTO {
  id: string;
  engine: 'mariadb' | 'postgresql';
  username: string;
  createdAt: string;
}

export interface SftpAccountDTO {
  id: string;
  username: string;
  siteId: string;
  siteDomain: string;
  enabled: boolean;
  createdAt: string;
}

export interface BackupDTO {
  id: string;
  siteId: string | null;
  siteDomain: string | null;
  kind: 'manual' | 'scheduled';
  status: 'pending' | 'running' | 'completed' | 'failed';
  filePath: string | null;
  sizeBytes: number | null;
  sha256: string | null;
  includeFiles: boolean;
  databases: Array<{ engine: string; name: string }>;
  verifiedAt: string | null;
  error: string | null;
  createdAt: string;
}

export interface BackupScheduleDTO {
  id: string;
  siteId: string | null;
  siteDomain: string | null;
  schedule: string;
  retention: number;
  includeDatabases: boolean;
  enabled: boolean;
  lastRunAt: string | null;
  nextRunAt: string | null;
}

export interface CronJobDTO {
  id: string;
  siteId: string;
  siteDomain: string;
  schedule: string;
  command: string;
  description: string | null;
  enabled: boolean;
  nextRunAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface TaskDTO {
  id: string;
  type: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed';
  title: string;
  result: unknown;
  error: string | null;
  createdBy: string | null;
  createdAt: string;
  finishedAt: string | null;
}

export interface AuditEntryDTO {
  id: string;
  username: string | null;
  action: string;
  target: string | null;
  ip: string | null;
  success: boolean;
  details: unknown;
  createdAt: string;
}

export interface AlertDTO {
  level: 'info' | 'warning' | 'critical';
  title: string;
  message: string;
}

export interface DashboardDTO {
  info: SystemInfo | null;
  metrics: SystemMetrics | null;
  services: ServiceStatus[];
  alerts: AlertDTO[];
  activity: AuditEntryDTO[];
  counts: { sites: number; databases: number; backups: number; cronJobs: number; sftp: number };
  agentOnline: boolean;
}

export interface MetricSampleDTO {
  ts: string;
  cpu: number;
  memUsed: number;
  memTotal: number;
  diskUsed: number;
  diskTotal: number;
  netRx: number;
  netTx: number;
}

export interface ApiErrorBody {
  error: { code: string; message: string; details?: unknown };
}

// ───────────── Planes y cuentas de hosting (estilo WHM / cPanel) ─────────────

/** Límites de un plan. `null` = ilimitado. */
export interface PlanLimits {
  diskMb: number | null;
  maxSites: number | null;
  maxSubdomains: number | null;
  maxDatabases: number | null;
  maxSftp: number | null;
  maxCron: number | null;
  maxBackups: number | null;
  /** Aplicaciones Node.js/Python. */
  maxApps: number | null;
  /** Memoria máxima por aplicación; null = la predeterminada del servidor. */
  appMemoryMb: number | null;
  /** CPU y memoria del conjunto de la cuenta (cgroups); null = sin límite. */
  cpuPercent: number | null;
  ramMb: number | null;
  trafficGb: number | null;
  disabledFeatures: PlanFeature[];
  /** Versiones de PHP permitidas; vacío = todas las instaladas. */
  phpVersions: string[];
  maxMailboxes: number | null;
  /** Máximo de subida de PHP por sitio: 128, 256, 512 o 1024 MB. */
  maxUploadMb: number;
  /** Extensiones de PHP y aplicaciones que el plan no incluye. */
  disabledExtensions: string[];
  disabledApps: string[];
}

export type BillingPeriod = 'monthly' | 'yearly';
export type AccountStatus = 'active' | 'suspended' | 'pending_payment';

export interface PlanDTO extends PlanLimits {
  id: string;
  name: string;
  description: string | null;
  /** Precio en centavos de la moneda del plan (0 = gratis). */
  priceCents: number;
  currency: string;
  billingPeriod: BillingPeriod;
  /** Visible en la página pública de registro. */
  public: boolean;
  /** Se resalta en la página pública. */
  featured: boolean;
  accounts: number;
  createdAt: string;
}

/** Lo que ve un visitante sin sesión en la página de planes. */
export interface PublicPlanDTO extends PlanLimits {
  id: string;
  name: string;
  description: string | null;
  priceCents: number;
  currency: string;
  billingPeriod: BillingPeriod;
  featured: boolean;
  /** Versiones de PHP que podrá usar (las del plan que estén instaladas). */
  phpAvailable: string[];
  /** Aplicaciones del instalador incluidas. */
  apps: string[];
  mailAvailable: boolean;
}

export interface SignupSettings {
  /** Texto que se acepta al registrarse. */
  terms: string;
  enabled: boolean;
  /** Sufijo del dominio de prueba que se asigna a quien se registra sin dominio (usuario.sufijo). */
  freeDomainSuffix: string;
}

export interface PublicConfigDTO extends SignupSettings {
  signupEnabled: boolean;
}

export interface SignupResultDTO {
  username: string;
  domain: string;
  status: AccountStatus;
  /** Solicitud pendiente de que la administración la confirme (planes de pago). */
  order: { token: string; amountCents: number; currency: string } | null;
  siteError: string | null;
}

export type OrderStatus = 'pending' | 'paid' | 'cancelled';

export interface PublicOrderDTO {
  token: string;
  status: OrderStatus;
  planName: string;
  amountCents: number;
  currency: string;
  billingPeriod: BillingPeriod;
  username: string;
  domain: string | null;
}

/** Solicitud de contratación, tal como la gestiona la administración. */
export interface OrderDTO extends Omit<PublicOrderDTO, 'token'> {
  id: string;
  accountId: string;
  fullName: string | null;
  email: string | null;
  createdAt: string;
  decidedAt: string | null;
}

/** Un servicio de hosting contratado por el cliente. */
export interface ServiceDTO {
  id: string;
  planId: string;
  planName: string;
  status: AccountStatus;
  suspendedReason: string | null;
  domains: string[];
  priceCents: number;
  currency: string;
  billingPeriod: BillingPeriod;
  contractedAt: string;
  expiresAt: string | null;
  /** Última solicitud de contratación de este servicio. */
  order: { status: OrderStatus; createdAt: string; amountCents: number } | null;
  /** Es el que se administra ahora. */
  current: boolean;
}

export interface MyServicesDTO {
  account: { username: string; fullName: string | null; email: string | null; createdAt: string };
  services: ServiceDTO[];
}

export interface AccountUsage {
  sites: number;
  subdomains: number;
  databases: number;
  sftp: number;
  cron: number;
  backups: number;
  apps: number;
  diskBytes: number;
  /** Servido en el mes en curso. */
  trafficBytes: number;
  diskCheckedAt: string | null;
}

export interface AccountDTO {
  expiresAt: string | null;
  fullName: string | null;
  id: string;
  userId: string;
  username: string;
  email: string | null;
  prefix: string;
  status: AccountStatus;
  suspendedReason: string | null;
  notes: string | null;
  plan: { id: string; name: string } & PlanLimits;
  usage: AccountUsage;
  domains: string[];
  createdAt: string;
  lastLoginAt: string | null;
}

export interface MyOverviewDTO {
  account: Pick<AccountDTO, 'id' | 'username' | 'email' | 'prefix' | 'status' | 'suspendedReason'>;
  /** Token del pedido pendiente de pago (si la cuenta aún no está activa por falta de pago). */
  pendingOrderToken: string | null;
  plan: { id: string; name: string } & PlanLimits;
  usage: AccountUsage;
  sites: Array<{ id: string; domain: string; type: string; enabled: boolean; status: string; sslEnabled: boolean }>;
}

export interface PhpSiteDTO {
  siteId: string;
  version: string | null;
  running: boolean;
  /** Motivo por el que no se pudo consultar PHP. */
  error: string | null;
  settings: PhpSettings;
  limits: { planMaxUploadMb: number | null; serverMaxUploadMb: number; maxUploadMb: number };
  /** Valores que aplica realmente el servidor (preguntados a PHP y a Nginx). */
  effective: {
    ini: Record<string, string>;
    nginxMaxBodyMb: number | null;
    uploadMb: number | null;
    diskFreeMb: number | null;
  };
  warnings: string[];
  timezones: string[];
  extensions: SiteExtensionDTO[];
}

export interface SiteExtensionDTO {
  name: string;
  label: string;
  loaded: boolean;
  version: string | null;
  installed: boolean;
  /** Se puede activar o desactivar en este sitio. */
  toggleable: boolean;
  /** Por qué no: 'builtin' (parte de PHP), 'plan', 'admin' o 'missing' (hay que instalarla). */
  reason: 'builtin' | 'plan' | 'admin' | 'missing' | null;
}

export interface PhpAdminDTO {
  serverMaxUploadMb: number;
  versions: Array<{
    version: string;
    error: string | null;
    modules: Array<{ name: string; label: string; packageVersion: string | null; disabled: boolean }>;
    builtin: string[];
    installable: Array<{ name: string; label: string }>;
    sites: number;
  }>;
}

export interface AppCardDTO {
  id: string;
  name: string;
  mark: string;
  color: string;
  description: string;
  homepage: string;
  extensions: string[];
  recommendedExtensions: string[];
  minMemoryMb: number;
  diskMb: number;
  database: boolean;
  updatable: boolean;
  enabled: boolean;
  recommended: boolean;
  versions: Array<{ version: string; minPhp: string; belowPhp: string | null }>;
  checkedAt: string | null;
  sites: Array<{ id: string; domain: string; phpVersion: string | null; sslEnabled: boolean }>;
}

export interface AppInstallDTO {
  id: string;
  siteId: string;
  siteDomain: string;
  app: string;
  appName: string;
  path: string;
  url: string;
  adminUrl: string;
  version: string;
  title: string;
  databaseName: string | null;
  createdDatabase: boolean;
  status: 'installing' | 'installed' | 'updating' | 'failed';
  error: string | null;
  updateAvailable: string | null;
  createdAt: string;
}
