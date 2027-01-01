/**
 * Administradores: permisos individuales del personal de DOGPANEL.
 *
 * La cuenta principal (rol `admin`) lo puede todo. Los demás administradores (rol `staff`) solo
 * pueden lo que se les haya marcado: la API lo comprueba ruta por ruta y deniega lo que no figure.
 * La gestión de administradores y de permisos no es un permiso: es exclusiva de la cuenta principal.
 */
import type { Permission } from './rbac.js';

export const ADMIN_MODULES = [
  {
    id: 'clients',
    label: 'Clientes',
    permissions: {
      'clients.view': 'Ver clientes',
      'clients.create': 'Crear clientes',
      'clients.edit': 'Editar clientes',
      'clients.status': 'Activar, desactivar y suspender clientes',
      'clients.delete': 'Eliminar clientes',
      'clients.password': 'Restablecer contraseñas y doble factor de clientes',
    },
  },
  {
    id: 'domains',
    label: 'Dominios y sitios',
    permissions: {
      'domains.view': 'Ver dominios y sitios',
      'domains.create': 'Crear dominios',
      'domains.edit': 'Editar dominios, DNS y SSL',
      'domains.status': 'Suspender y activar dominios',
      'domains.delete': 'Eliminar dominios',
      'sites.config': 'Configurar sitios e instalar en ellos',
    },
  },
  {
    id: 'content',
    label: 'Archivos y datos de los sitios',
    permissions: {
      'files.view': 'Ver y descargar archivos',
      'files.manage': 'Modificar archivos',
      'sftp.manage': 'Gestionar cuentas SFTP',
      'mail.view': 'Ver correo',
      'mail.manage': 'Gestionar correo',
      'backups.view': 'Ver copias de seguridad',
      'backups.manage': 'Crear y eliminar copias',
      'backups.restore': 'Restaurar copias',
      'cron.view': 'Ver tareas cron',
      'cron.manage': 'Gestionar tareas cron',
    },
  },
  {
    id: 'plans',
    label: 'Planes y recursos',
    permissions: {
      'plans.view': 'Ver planes',
      'plans.create': 'Crear planes',
      'plans.edit': 'Editar nombre, precio y estado de los planes',
      'plans.delete': 'Eliminar planes',
      'plans.limits': 'Modificar límites y recursos',
      'plans.assign': 'Asignar planes a clientes',
    },
  },
  {
    id: 'software',
    label: 'Software y servicios',
    permissions: {
      'software.view': 'Consultar software instalado',
      'software.install': 'Instalar software',
      'software.update': 'Actualizar software',
      'software.uninstall': 'Desinstalar aplicaciones',
      'software.php': 'Gestionar PHP',
      'software.webserver': 'Gestionar Apache y Nginx',
      'software.node': 'Gestionar Node.js',
      'software.python': 'Gestionar Python',
      'software.dotnet': 'Gestionar .NET',
      'databases.view': 'Ver bases de datos',
      'software.databases': 'Gestionar bases de datos',
    },
  },
  {
    id: 'server',
    label: 'Administración del servidor',
    permissions: {
      'server.status': 'Consultar estado y recursos del servidor',
      'server.logs': 'Consultar registros',
      'server.services': 'Iniciar, detener y reiniciar servicios',
      'server.security.view': 'Ver firewall, puertos y bloqueos',
      'server.security.manage': 'Modificar el firewall',
    },
  },
  {
    id: 'finance',
    label: 'Finanzas y estadísticas',
    permissions: {
      'stats.view': 'Consultar estadísticas',
      'billing.view': 'Consultar solicitudes e información comercial',
      'billing.manage': 'Aprobar y rechazar solicitudes',
    },
  },
  {
    id: 'config',
    label: 'Configuración e integraciones',
    permissions: {
      'config.view': 'Consultar configuración',
      'config.edit': 'Modificar configuración',
      'integrations.manage': 'Gestionar integraciones',
      'panel.update': 'Actualizar DOGPANEL',
    },
  },
  {
    id: 'admins',
    label: 'Administradores',
    permissions: {
      'admins.view': 'Ver administradores (crearlos o cambiarlos es solo de la cuenta principal)',
      'audit.view': 'Consultar el registro de actividad',
    },
  },
] as const;

export type AdminPermission = { [M in (typeof ADMIN_MODULES)[number] as M['id']]: keyof M['permissions'] }[(typeof ADMIN_MODULES)[number]['id']];

export const ADMIN_PERMISSIONS = ADMIN_MODULES.flatMap((m) => Object.keys(m.permissions)) as AdminPermission[];

export const ADMIN_PERMISSION_LABELS = Object.fromEntries(ADMIN_MODULES.flatMap((m) => Object.entries(m.permissions))) as Record<AdminPermission, string>;

const TECHNICAL: AdminPermission[] = [
  'domains.view', 'domains.create', 'domains.edit', 'domains.status', 'domains.delete', 'sites.config',
  'files.view', 'files.manage', 'sftp.manage', 'mail.view', 'mail.manage', 'backups.view', 'backups.manage', 'cron.view', 'cron.manage',
  'software.view', 'software.php', 'software.webserver', 'software.node', 'software.python', 'software.dotnet', 'databases.view', 'software.databases',
  'server.status', 'server.logs', 'server.services',
];

/** Plantillas: solo rellenan las casillas. Una cuenta no guarda su perfil, solo sus permisos. */
export const ADMIN_PROFILES = {
  full: { label: 'Administrador completo', description: 'Todos los módulos. No puede gestionar administradores.', permissions: ADMIN_PERMISSIONS },
  support: {
    label: 'Soporte',
    description: 'Atención de clientes y consulta de dominios, sin operaciones del servidor.',
    permissions: ['clients.view', 'clients.edit', 'clients.password', 'domains.view', 'plans.view'] as AdminPermission[],
  },
  technical: { label: 'Técnico', description: 'Dominios, sitios y servicios técnicos.', permissions: TECHNICAL },
  readonly: {
    label: 'Solo lectura',
    description: 'Consultar sin modificar.',
    permissions: [
      'clients.view', 'domains.view', 'files.view', 'mail.view', 'backups.view', 'cron.view', 'plans.view', 'software.view', 'databases.view',
      'server.status', 'server.security.view', 'stats.view', 'billing.view', 'config.view',
    ] as AdminPermission[],
  },
} as const;
export type AdminProfile = keyof typeof ADMIN_PROFILES;

/** El perfil cuyos permisos coinciden exactamente, o null si están personalizados. */
export function profileOf(permissions: readonly string[]): AdminProfile | null {
  const set = new Set(permissions);
  return (Object.keys(ADMIN_PROFILES) as AdminProfile[]).find((k) => ADMIN_PROFILES[k].permissions.length === set.size && ADMIN_PROFILES[k].permissions.every((p) => set.has(p))) ?? null;
}

/**
 * Secciones y controles de la interfaz que ve un administrador. Solo decide qué se muestra: la
 * autorización real de cada operación la hace la API.
 */
const VISIBLE: Partial<Record<Permission, AdminPermission[]>> = {
  'sites:read': ['domains.view', 'sites.config'],
  'sites:write': ['domains.create', 'domains.edit', 'domains.status', 'domains.delete', 'sites.config'],
  'apps:control': ['software.node', 'software.python', 'software.dotnet'],
  'webserver:read': ['software.view', 'software.webserver'],
  'webserver:write': ['software.webserver'],
  'databases:read': ['databases.view'],
  'databases:write': ['software.databases'],
  'files:read': ['files.view'],
  'files:write': ['files.manage'],
  'domains:read': ['domains.view'],
  'domains:write': ['domains.create', 'domains.edit', 'domains.delete'],
  'dns:read': ['domains.view'],
  'dns:write': ['domains.edit'],
  'ssl:read': ['domains.view'],
  'ssl:write': ['domains.edit'],
  'ssl:renew': ['domains.edit'],
  'mail:read': ['mail.view'],
  'mail:write': ['mail.manage'],
  'sftp:read': ['sftp.manage'],
  'sftp:write': ['sftp.manage'],
  'backups:read': ['backups.view'],
  'backups:write': ['backups.manage'],
  'backups:restore': ['backups.restore'],
  'cron:read': ['cron.view'],
  'cron:write': ['cron.manage'],
  'logs:read': ['server.logs'],
  'security:read': ['server.security.view', 'audit.view'],
  'security:write': ['server.security.manage'],
  'services:read': ['server.status'],
  'services:control': ['server.services'],
  'software:read': ['software.view'],
  'software:write': ['software.install', 'software.update', 'software.php'],
  'panel:update': ['panel.update'],
  'users:read': ['admins.view'],
  'audit:read': ['audit.view'],
  'settings:write': ['integrations.manage'],
  'accounts:read': ['clients.view'],
  'accounts:write': ['clients.create', 'clients.edit', 'clients.status', 'clients.delete', 'clients.password', 'billing.manage'],
  'plans:read': ['plans.view'],
  'plans:write': ['plans.create', 'plans.edit', 'plans.delete', 'plans.limits'],
};

export function staffUiPermissions(granted: readonly string[]): Permission[] {
  const set = new Set(granted);
  const out = (Object.keys(VISIBLE) as Permission[]).filter((p) => VISIBLE[p]!.some((a) => set.has(a)));
  // Inicio, ajustes propios y seguimiento de las tareas que uno lanza: cualquier administrador.
  return ['dashboard:read', 'tasks:read', ...out];
}
