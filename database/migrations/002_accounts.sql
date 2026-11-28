-- DOGPANEL — cuentas de hosting (estilo WHM/cPanel): planes, cuentas y propiedad de recursos.
-- Un cliente (rol 'client') es titular de UNA cuenta; sus sitios, bases de datos, SFTP, cron
-- y backups pertenecen a esa cuenta y están acotados por los límites de su plan.

ALTER TABLE users DROP CONSTRAINT IF EXISTS users_role_check;
ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN ('admin', 'operator', 'viewer', 'client'));

-- Planes. NULL en un límite = ilimitado.
CREATE TABLE plans (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name           text NOT NULL,
  description    text,
  disk_mb        integer CHECK (disk_mb IS NULL OR disk_mb >= 1),
  max_sites      integer CHECK (max_sites IS NULL OR max_sites >= 0),
  max_subdomains integer CHECK (max_subdomains IS NULL OR max_subdomains >= 0),
  max_databases  integer CHECK (max_databases IS NULL OR max_databases >= 0),
  max_sftp       integer CHECK (max_sftp IS NULL OR max_sftp >= 0),
  max_cron       integer CHECK (max_cron IS NULL OR max_cron >= 0),
  max_backups    integer CHECK (max_backups IS NULL OR max_backups >= 0),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX plans_name_lower_idx ON plans (lower(name));

-- Cuentas de hosting. `prefix` se antepone a las bases de datos y usuarios SFTP del cliente
-- (como cPanel: usuario_basedatos) para evitar colisiones entre cuentas.
CREATE TABLE accounts (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id           uuid NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  plan_id           uuid NOT NULL REFERENCES plans(id) ON DELETE RESTRICT,
  prefix            text NOT NULL UNIQUE,
  status            text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended')),
  suspended_reason  text,
  notes             text,
  disk_used_bytes   bigint NOT NULL DEFAULT 0,
  usage_checked_at  timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now()
);

-- Propiedad de los recursos. NULL = recurso del servidor (administrado por el personal).
ALTER TABLE sites ADD COLUMN account_id uuid REFERENCES accounts(id) ON DELETE RESTRICT;
ALTER TABLE sites ADD COLUMN suspended boolean NOT NULL DEFAULT false;
CREATE INDEX sites_account_idx ON sites (account_id);

ALTER TABLE databases ADD COLUMN account_id uuid REFERENCES accounts(id) ON DELETE RESTRICT;
CREATE INDEX databases_account_idx ON databases (account_id);

ALTER TABLE database_users ADD COLUMN account_id uuid REFERENCES accounts(id) ON DELETE RESTRICT;
CREATE INDEX database_users_account_idx ON database_users (account_id);

ALTER TABLE backups ADD COLUMN account_id uuid REFERENCES accounts(id) ON DELETE SET NULL;
CREATE INDEX backups_account_idx ON backups (account_id);
