-- DOGPANEL — tipos de dominio, límites y extensiones de PHP por plan, e instalador de aplicaciones.

-- Cada dominio con contenido propio es un sitio (carpeta, usuario, PHP y certificado propios).
-- Los alias siguen en la tabla "domains": comparten el contenido del sitio.
ALTER TABLE sites ADD COLUMN kind text NOT NULL DEFAULT 'addon' CHECK (kind IN ('primary', 'addon', 'subdomain'));
ALTER TABLE sites ADD COLUMN parent_id uuid REFERENCES sites(id) ON DELETE SET NULL;
CREATE INDEX sites_parent_idx ON sites (parent_id);
-- El primer sitio de cada cuenta es su dominio principal; los sitios del servidor lo son siempre.
UPDATE sites SET kind = 'primary' WHERE account_id IS NULL;
UPDATE sites s SET kind = 'primary' WHERE s.id IN (
  SELECT DISTINCT ON (account_id) id FROM sites WHERE account_id IS NOT NULL ORDER BY account_id, created_at, id);
-- Los antiguos "subdominios" de esta tabla eran en realidad alias (servían el contenido del sitio).
UPDATE domains SET kind = 'alias' WHERE kind = 'subdomain';

-- Máximo de subida de PHP por plan (MB). Los planes existentes conservan el tope que había.
ALTER TABLE plans ADD COLUMN max_upload_mb integer NOT NULL DEFAULT 128 CHECK (max_upload_mb IN (128, 256, 512, 1024));
UPDATE plans SET max_upload_mb = 512;
-- Extensiones de PHP y aplicaciones que el plan NO incluye (vacío = todas).
ALTER TABLE plans ADD COLUMN disabled_extensions text[] NOT NULL DEFAULT '{}';
ALTER TABLE plans ADD COLUMN disabled_apps text[] NOT NULL DEFAULT '{}';

-- Extensiones que el cliente desactivó en su sitio.
ALTER TABLE sites ADD COLUMN php_extensions_off text[] NOT NULL DEFAULT '{}';

-- Catálogo de aplicaciones: ajustes de la administración y versiones consultadas a la fuente oficial.
CREATE TABLE app_catalog (
  id            text PRIMARY KEY,
  enabled       boolean NOT NULL DEFAULT true,
  recommended   boolean NOT NULL DEFAULT false,
  min_memory_mb integer CHECK (min_memory_mb IS NULL OR min_memory_mb BETWEEN 32 AND 1024),
  versions      jsonb NOT NULL DEFAULT '[]'::jsonb,
  checked_at    timestamptz
);

CREATE TABLE app_installs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id     uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  app         text NOT NULL,
  path        text NOT NULL DEFAULT '',
  version     text NOT NULL,
  title       text NOT NULL,
  database_id uuid REFERENCES databases(id) ON DELETE SET NULL,
  -- Base creada por el instalador (se puede eliminar al desinstalar).
  created_database boolean NOT NULL DEFAULT false,
  db_user_id  uuid REFERENCES database_users(id) ON DELETE SET NULL,
  status      text NOT NULL DEFAULT 'installing' CHECK (status IN ('installing', 'installed', 'updating', 'failed')),
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (site_id, path)
);
