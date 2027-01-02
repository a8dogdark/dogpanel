-- Dominios nuevos: la página de bienvenida se escribe una sola vez, al crearlos.
-- Los planes nuevos admiten 1 GB de subida; los que ya existen conservan su límite.
ALTER TABLE plans ALTER COLUMN max_upload_mb SET DEFAULT 1024;
ALTER TABLE sites ADD COLUMN welcome_pending boolean NOT NULL DEFAULT false;

-- Última comprobación de actualizaciones del sistema (independiente del historial de tareas).
CREATE TABLE system_update_state (
  id           boolean PRIMARY KEY DEFAULT true CHECK (id),
  checked_at   timestamptz,
  attempted_at timestamptz,
  result       jsonb,
  error        text
);

INSERT INTO system_update_state (id, checked_at, result)
SELECT true, COALESCE(finished_at, created_at), result FROM tasks
 WHERE type = 'updates.check' AND status = 'succeeded' AND result IS NOT NULL
 ORDER BY created_at DESC LIMIT 1;

-- Historial de bloqueos de IP observados en Fail2ban.
CREATE TABLE ip_bans (
  id          bigserial PRIMARY KEY,
  ip          text NOT NULL,
  jail        text NOT NULL,
  banned_at   timestamptz NOT NULL,
  expires_at  timestamptz,
  ended_at    timestamptz,
  ended_by    text,
  manual      boolean NOT NULL DEFAULT false,
  created_by  text,
  UNIQUE (ip, jail, banned_at)
);
CREATE INDEX ip_bans_active_idx ON ip_bans (jail, ip) WHERE ended_at IS NULL;
CREATE INDEX ip_bans_ip_idx ON ip_bans (ip);
