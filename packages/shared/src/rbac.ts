/**
 * Control de acceso basado en roles (RBAC).
 * admin    → todo.
 * operator → gestión diaria de sitios, BD, archivos, backups, cron, SSL; sin usuarios ni firewall/software.
 * viewer   → solo lectura.
 */
export const ROLES = ['admin', 'operator', 'viewer'] as const;
export type Role = (typeof ROLES)[number];

export const PERMISSIONS = [
  'dashboard:read',
  'sites:read', 'sites:write',
  'apps:control',
  'webserver:read', 'webserver:write',
  'databases:read', 'databases:write',
  'files:read', 'files:write',
  'domains:read', 'domains:write',
  'ssl:read', 'ssl:write',
  'sftp:read', 'sftp:write',
  'backups:read', 'backups:write', 'backups:restore',
  'cron:read', 'cron:write',
  'logs:read',
  'security:read', 'security:write',
  'services:read', 'services:control',
  'software:read', 'software:write',
  'users:read', 'users:write',
  'audit:read',
  'tasks:read',
  'settings:write',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

const READ_ONLY = PERMISSIONS.filter((p) => p.endsWith(':read'));

const OPERATOR: Permission[] = [
  ...READ_ONLY.filter((p) => p !== 'users:read'),
  'sites:write', 'apps:control', 'webserver:write', 'databases:write', 'files:write',
  'domains:write', 'ssl:write', 'sftp:write', 'backups:write', 'cron:write', 'services:control',
];

export const ROLE_PERMISSIONS: Record<Role, ReadonlySet<Permission>> = {
  admin: new Set(PERMISSIONS),
  operator: new Set(OPERATOR),
  viewer: new Set(READ_ONLY.filter((p) => p !== 'users:read' && p !== 'audit:read')),
};

export function can(role: Role, perm: Permission): boolean {
  return ROLE_PERMISSIONS[role]?.has(perm) ?? false;
}

export function permissionsFor(role: Role): Permission[] {
  return [...(ROLE_PERMISSIONS[role] ?? [])];
}
