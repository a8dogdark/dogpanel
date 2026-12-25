-- DOGPANEL — recursos por plan, funciones por plan y ajustes por sitio.

ALTER TABLE plans ADD COLUMN cpu_percent integer CHECK (cpu_percent IS NULL OR cpu_percent BETWEEN 5 AND 6400);
ALTER TABLE plans ADD COLUMN ram_mb      integer CHECK (ram_mb IS NULL OR ram_mb BETWEEN 64 AND 1048576);
ALTER TABLE plans ADD COLUMN traffic_gb  integer CHECK (traffic_gb IS NULL OR traffic_gb >= 1);
-- Funciones que el plan NO incluye (vacío = todas las disponibles en el servidor).
ALTER TABLE plans ADD COLUMN disabled_features text[] NOT NULL DEFAULT '{}';
-- Versiones de PHP permitidas (vacío = todas las instaladas).
ALTER TABLE plans ADD COLUMN php_versions text[] NOT NULL DEFAULT '{}';

ALTER TABLE accounts ADD COLUMN over_quota    boolean NOT NULL DEFAULT false;
ALTER TABLE accounts ADD COLUMN traffic_bytes bigint  NOT NULL DEFAULT 0;
ALTER TABLE accounts ADD COLUMN over_traffic  boolean NOT NULL DEFAULT false;

ALTER TABLE sites ADD COLUMN php_settings  jsonb NOT NULL DEFAULT '{}';
ALTER TABLE sites ADD COLUMN node_version  text;
ALTER TABLE sites ADD COLUMN web_server    text NOT NULL DEFAULT 'nginx' CHECK (web_server IN ('nginx', 'apache'));
ALTER TABLE sites ADD COLUMN apache_port   integer UNIQUE;
ALTER TABLE sites ADD COLUMN ssl_custom    boolean NOT NULL DEFAULT false;
ALTER TABLE sites ADD COLUMN traffic_bytes bigint NOT NULL DEFAULT 0;
ALTER TABLE sites ADD COLUMN traffic_month text;

-- Correo: buzones por dominio. Solo se guarda el hash de la contraseña (formato Dovecot).
ALTER TABLE plans ADD COLUMN max_mailboxes integer DEFAULT 10 CHECK (max_mailboxes IS NULL OR max_mailboxes >= 0);

CREATE TABLE mailboxes (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  account_id    uuid REFERENCES accounts(id) ON DELETE CASCADE,
  address       text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  quota_mb      integer NOT NULL DEFAULT 512 CHECK (quota_mb BETWEEN 16 AND 102400),
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX mailboxes_account_idx ON mailboxes (account_id);
