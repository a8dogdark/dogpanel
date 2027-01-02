/**
 * Control de acceso basado en roles (RBAC).
 * admin    → cuenta principal: todo.
 * staff    → administrador secundario: lo que tenga marcado en sus permisos (ver admins.ts). Aquí no
 *            tiene ninguno: la API decide ruta por ruta y deniega por defecto.
 * client   → titular de una cuenta de hosting (estilo cPanel): solo ve y gestiona los recursos de SU cuenta,
 *            dentro de los límites de su plan. Nunca accede a rutas de administración (denegación por defecto).
 */
export const ROLES = ['admin', 'staff', 'client'] as const;
export type Role = (typeof ROLES)[number];
/** Roles del personal que administra el servidor (los clientes se crean desde "Clientes"). */
export const STAFF_ROLES = ['admin', 'staff'] as const;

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
  // Borrar historiales y reiniciar el servidor: no terminan en «:read» y solo los tiene el administrador.
  'tasks:delete', 'audit:write', 'logs:delete', 'server:reboot',
  'settings:write',
  'accounts:read', 'accounts:write',
  'plans:read', 'plans:write',
  'my:use',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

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
  staff: new Set<Permission>(),
  client: new Set(CLIENT),
};

export function can(role: Role, perm: Permission): boolean {
  return ROLE_PERMISSIONS[role]?.has(perm) ?? false;
}

export function permissionsFor(role: Role): Permission[] {
  return [...(ROLE_PERMISSIONS[role] ?? [])];
}
