-- DOGPANEL — esquema inicial
-- Requiere PostgreSQL 13+ (gen_random_uuid integrado).

CREATE TABLE users (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username         text NOT NULL,
  email            text,
  password_hash    text NOT NULL,
  role             text NOT NULL CHECK (role IN ('admin', 'operator', 'viewer')),
  is_active        boolean NOT NULL DEFAULT true,
  must_change_password boolean NOT NULL DEFAULT false,
  failed_attempts  integer NOT NULL DEFAULT 0,
  locked_until     timestamptz,
  last_login_at    timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX users_username_lower_idx ON users (lower(username));

CREATE TABLE sessions (
  id            text PRIMARY KEY,              -- SHA-256 del token (el token nunca se guarda)
  user_id       uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token    text NOT NULL,
  ip            text,
  user_agent    text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  last_seen_at  timestamptz NOT NULL DEFAULT now(),
  expires_at    timestamptz NOT NULL
);
CREATE INDEX sessions_user_idx ON sessions (user_id);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);

CREATE TABLE audit_log (
  id          bigserial PRIMARY KEY,
  user_id     uuid REFERENCES users(id) ON DELETE SET NULL,
  username    text,
  action      text NOT NULL,
  target      text,
  ip          text,
  success     boolean NOT NULL DEFAULT true,
  details     jsonb,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_log_created_idx ON audit_log (created_at DESC);

CREATE TABLE sites (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  domain         text NOT NULL UNIQUE,
  slug           text NOT NULL UNIQUE,
  type           text NOT NULL,
  doc_root       text NOT NULL,
  php_version    text,
  app_port       integer UNIQUE,
  app_command    text,
  proxy_target   text,
  enabled        boolean NOT NULL DEFAULT true,
  force_https    boolean NOT NULL DEFAULT true,
  ssl_enabled    boolean NOT NULL DEFAULT false,
  ssl_cert_path  text,
  ssl_key_path   text,
  ssl_expires_at timestamptz,
  status         text NOT NULL DEFAULT 'pending',
  last_error     text,
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE domains (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id     uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  name        text NOT NULL UNIQUE,
  kind        text NOT NULL CHECK (kind IN ('alias', 'subdomain')),
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE dns_records (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  zone        text NOT NULL,
  name        text NOT NULL,
  type        text NOT NULL,
  value       text NOT NULL,
  ttl         integer NOT NULL DEFAULT 3600,
  priority    integer,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX dns_records_zone_idx ON dns_records (zone);

CREATE TABLE databases (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  engine      text NOT NULL CHECK (engine IN ('mariadb', 'postgresql')),
  name        text NOT NULL,
  site_id     uuid REFERENCES sites(id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (engine, name)
);

CREATE TABLE database_users (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  engine      text NOT NULL CHECK (engine IN ('mariadb', 'postgresql')),
  username    text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (engine, username)
);

CREATE TABLE database_grants (
  database_id uuid NOT NULL REFERENCES databases(id) ON DELETE CASCADE,
  user_id     uuid NOT NULL REFERENCES database_users(id) ON DELETE CASCADE,
  privileges  text NOT NULL CHECK (privileges IN ('all', 'readonly')),
  PRIMARY KEY (database_id, user_id)
);

CREATE TABLE sftp_accounts (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  username    text NOT NULL UNIQUE,
  site_id     uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  enabled     boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE backups (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id       uuid REFERENCES sites(id) ON DELETE SET NULL,
  site_domain   text,
  kind          text NOT NULL CHECK (kind IN ('manual', 'scheduled')),
  status        text NOT NULL DEFAULT 'pending',
  file_path     text,
  size_bytes    bigint,
  sha256        text,
  include_files boolean NOT NULL DEFAULT true,
  databases     jsonb NOT NULL DEFAULT '[]'::jsonb,
  schedule_id   uuid,
  verified_at   timestamptz,
  error         text,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX backups_created_idx ON backups (created_at DESC);

CREATE TABLE backup_schedules (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id           uuid REFERENCES sites(id) ON DELETE CASCADE,
  schedule          text NOT NULL,
  retention         integer NOT NULL DEFAULT 7 CHECK (retention BETWEEN 1 AND 365),
  include_databases boolean NOT NULL DEFAULT true,
  enabled           boolean NOT NULL DEFAULT true,
  last_run_at       timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE cron_jobs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id      uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  schedule     text NOT NULL,
  command      text NOT NULL,
  description  text,
  enabled      boolean NOT NULL DEFAULT true,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE tasks (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  type         text NOT NULL,
  title        text NOT NULL,
  status       text NOT NULL DEFAULT 'queued',
  result       jsonb,
  error        text,
  created_by   text,
  created_at   timestamptz NOT NULL DEFAULT now(),
  finished_at  timestamptz
);
CREATE INDEX tasks_created_idx ON tasks (created_at DESC);

CREATE TABLE metric_samples (
  ts          timestamptz NOT NULL PRIMARY KEY,
  cpu         real NOT NULL,
  mem_used    bigint NOT NULL,
  mem_total   bigint NOT NULL,
  disk_used   bigint NOT NULL,
  disk_total  bigint NOT NULL,
  net_rx      bigint NOT NULL,
  net_tx      bigint NOT NULL
);

CREATE TABLE settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now()
);
