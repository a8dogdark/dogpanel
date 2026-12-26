-- Portal de clientes: planes destacados, datos de registro, varios servicios por cliente,
-- solicitudes gestionadas por la administración e historial de actualizaciones del sistema.

-- Zona de administración de cada instalación (PrestaShop usa un nombre de carpeta aleatorio).
ALTER TABLE app_installs ADD COLUMN admin_path text NOT NULL DEFAULT '';

ALTER TABLE plans ADD COLUMN featured boolean NOT NULL DEFAULT false;

ALTER TABLE users ADD COLUMN full_name text;
ALTER TABLE users ADD COLUMN terms_accepted_at timestamptz;

-- Un cliente puede contratar varios servicios de hosting.
ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_user_id_key;
CREATE INDEX accounts_user_idx ON accounts (user_id);
ALTER TABLE accounts ADD COLUMN expires_at timestamptz;
-- Servicio que se está administrando en cada sesión.
ALTER TABLE sessions ADD COLUMN account_id uuid REFERENCES accounts(id) ON DELETE SET NULL;

ALTER TABLE orders ADD COLUMN decided_at timestamptz;

CREATE TABLE system_updates (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  task_id     uuid,
  username    text,
  requested   jsonb NOT NULL,
  changes     jsonb NOT NULL DEFAULT '[]',
  services    jsonb NOT NULL DEFAULT '[]',
  status      text NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'succeeded', 'failed')),
  error       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);
