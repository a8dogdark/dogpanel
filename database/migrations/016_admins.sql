-- DOGPANEL — varios administradores: una cuenta principal y administradores con permisos propios.
ALTER TABLE users ADD COLUMN first_name text;
ALTER TABLE users ADD COLUMN last_name  text;

CREATE TABLE admin_permissions (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  permission text NOT NULL,
  PRIMARY KEY (user_id, permission)
);

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;

-- La cuenta principal es la administración activa más antigua (la que creó el instalador). No se
-- toca su usuario, su contraseña ni su doble factor. El resto del personal conserva su acceso como
-- permisos individuales: 'admin' todo, 'operator' y 'viewer' lo que ya podían hacer.
CREATE TABLE migration_016_staff AS
  SELECT id, role AS old_role FROM users
   WHERE role IN ('admin', 'operator', 'viewer')
     AND id IS DISTINCT FROM (SELECT id FROM users WHERE role = 'admin' ORDER BY is_active DESC, created_at, id LIMIT 1);

INSERT INTO admin_permissions (user_id, permission)
  SELECT m.id, p FROM migration_016_staff m, unnest(ARRAY[
    'clients.view', 'clients.create', 'clients.edit', 'clients.status', 'clients.delete', 'clients.password', 'domains.view', 'domains.create', 'domains.edit', 'domains.status', 'domains.delete', 'sites.config', 'files.view', 'files.manage', 'sftp.manage', 'mail.view', 'mail.manage', 'backups.view', 'backups.manage', 'backups.restore', 'cron.view', 'cron.manage', 'plans.view', 'plans.create', 'plans.edit', 'plans.delete', 'plans.limits', 'plans.assign', 'software.view', 'software.install', 'software.update', 'software.uninstall', 'software.php', 'software.webserver', 'software.node', 'software.python', 'software.dotnet', 'databases.view', 'software.databases', 'server.status', 'server.logs', 'server.services', 'server.security.view', 'server.security.manage', 'stats.view', 'billing.view', 'billing.manage', 'config.view', 'config.edit', 'integrations.manage', 'panel.update', 'admins.view', 'audit.view']) AS p
   WHERE m.old_role = 'admin';

INSERT INTO admin_permissions (user_id, permission)
  SELECT m.id, p FROM migration_016_staff m, unnest(ARRAY[
    'domains.view', 'domains.create', 'domains.edit', 'domains.status', 'domains.delete', 'sites.config',
    'files.view', 'files.manage', 'sftp.manage', 'mail.view', 'mail.manage', 'backups.view', 'backups.manage', 'cron.view', 'cron.manage',
    'software.view', 'software.webserver', 'software.node', 'software.python', 'software.dotnet', 'databases.view', 'software.databases',
    'server.status', 'server.logs', 'server.services', 'server.security.view', 'stats.view', 'config.view']) AS p
   WHERE m.old_role = 'operator';

INSERT INTO admin_permissions (user_id, permission)
  SELECT m.id, p FROM migration_016_staff m, unnest(ARRAY[
    'domains.view', 'files.view', 'mail.view', 'backups.view', 'cron.view', 'software.view', 'databases.view',
    'server.status', 'server.logs', 'server.security.view', 'stats.view', 'config.view']) AS p
   WHERE m.old_role = 'viewer';

UPDATE users SET role = 'staff' WHERE id IN (SELECT id FROM migration_016_staff);
DROP TABLE migration_016_staff;
UPDATE users SET is_active = true WHERE role = 'admin' AND NOT is_active;

ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin', 'staff', 'client'));
-- Garantías en la propia base de datos: una sola cuenta principal y siempre activa.
ALTER TABLE users ADD CONSTRAINT users_primary_active_check CHECK (role <> 'admin' OR is_active);
CREATE UNIQUE INDEX users_single_primary_idx ON users (role) WHERE role = 'admin';

-- Quién actuaba (principal, administrador o cliente), aunque después se elimine la cuenta.
ALTER TABLE audit_log ADD COLUMN actor_role text;
UPDATE audit_log SET actor_role = u.role FROM users u WHERE u.id = audit_log.user_id;
