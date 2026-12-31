/**
 * Control de acceso basado en roles (RBAC).
 * admin    → todo.
 * operator → gestión diaria de sitios, BD, archivos, backups, cron, SSL; sin usuarios ni firewall/software.
 * viewer   → solo lectura.
 * client   → titular de una cuenta de hosting (estilo cPanel): solo ve y gestiona los recursos de SU cuenta,
 *            dentro de los límites de su plan. Nunca accede a rutas de administración (denegación por defecto).
 */
export const ROLES = ['admin', 'operator', 'viewer', 'client'] as const;
export type Role = (typeof ROLES)[number];
/** Roles del personal que administra el servidor (los clientes se crean desde "Cuentas"). */
export const STAFF_ROLES = ['admin', 'operator', 'viewer'] as const;

export const PERMISSIONS = [
  'dashboard:read',
  'sites:read', 'sites:write',
  'apps:control',
  'webserver:read', 'webserver:write',
  'databases:read', 'databases:write',
  'files:read', 'files:write',
  'domains:read', 'domains:write',
  'dns:read', 'dns:write',
  'mail:read', 'mail:write',
  'ssl:read', 'ssl:write', 'ssl:renew',
  'sftp:read', 'sftp:write',
  'backups:read', 'backups:write', 'backups:restore',
  'cron:read', 'cron:write',
  'logs:read',
  'security:read', 'security:write',
  'services:read', 'services:control',
  'software:read', 'software:write',
  // Actualizar el propio DOGPANEL: no termina en ":read", así que solo lo tiene el administrador.
  'panel:update',
  'users:read', 'users:write',
  'audit:read',
  'tasks:read',
  'settings:write',
  'accounts:read', 'accounts:write',
  'plans:read', 'plans:write',
  'my:use',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const READ_ONLY = PERMISSIONS.filter((p) => p.endsWith(':read'));

/** Solo para administradores: usuarios, auditoría, cuentas de hosting y planes. */
const ADMIN_READ_ONLY: Permission[] = ['users:read', 'accounts:read', 'plans:read'];

const OPERATOR: Permission[] = [
  ...READ_ONLY.filter((p) => !ADMIN_READ_ONLY.includes(p)),
  'sites:write', 'apps:control', 'webserver:write', 'databases:write', 'files:write',
  'domains:write', 'dns:write', 'mail:write', 'ssl:write', 'ssl:renew', 'sftp:write', 'backups:write', 'cron:write', 'services:control',
];

/** Lo que puede hacer el titular de una cuenta (siempre acotado a su cuenta en la API). */
const CLIENT: Permission[] = [
  'my:use', 'tasks:read',
  'sites:read', 'sites:write',
  'apps:control',
  'domains:read', 'domains:write',
  'dns:read', 'dns:write',
  'mail:read', 'mail:write',
  'ssl:read', 'ssl:write',
  'files:read', 'files:write',
  'databases:read', 'databases:write',
  'sftp:read', 'sftp:write',
  'backups:read', 'backups:write',
  'cron:read', 'cron:write',
  'logs:read',
];

export const ROLE_PERMISSIONS: Record<Role, ReadonlySet<Permission>> = {
  admin: new Set(PERMISSIONS.filter((p) => p !== 'my:use')),
  operator: new Set(OPERATOR),
  viewer: new Set(READ_ONLY.filter((p) => p !== 'audit:read' && !ADMIN_READ_ONLY.includes(p))),
  client: new Set(CLIENT),
};

export function can(role: Role, perm: Permission): boolean {
  return ROLE_PERMISSIONS[role]?.has(perm) ?? false;
}

export function permissionsFor(role: Role): Permission[] {
  return [...(ROLE_PERMISSIONS[role] ?? [])];
}
