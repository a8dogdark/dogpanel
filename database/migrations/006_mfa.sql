-- DOGPANEL — doble factor (TOTP) obligatorio para todos los usuarios.

-- El secreto se guarda cifrado (AES-256-GCM) con una clave que no está en la base de datos.
ALTER TABLE users ADD COLUMN totp_secret     text;
ALTER TABLE users ADD COLUMN totp_enabled_at timestamptz;
-- Último paso de 30 s aceptado: un código no puede usarse dos veces.
ALTER TABLE users ADD COLUMN totp_last_step  bigint;
-- Intentos de segundo factor sin éxito (solo se reinicia al acertar).
ALTER TABLE users ADD COLUMN mfa_failed      integer NOT NULL DEFAULT 0;

-- Una sesión no da acceso a nada hasta que mfa_ok.
ALTER TABLE sessions ADD COLUMN mfa_ok       boolean NOT NULL DEFAULT false;
ALTER TABLE sessions ADD COLUMN totp_pending text;

-- Solo se guarda el HMAC de cada código de recuperación.
CREATE TABLE recovery_codes (
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash  text NOT NULL,
  used_at    timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, code_hash)
);

-- Avisos de seguridad que el usuario ve al entrar (restablecimientos, intentos fallidos…).
CREATE TABLE user_notices (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id    uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message    text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  read_at    timestamptz
);
CREATE INDEX user_notices_user_idx ON user_notices (user_id) WHERE read_at IS NULL;

-- Las sesiones abiertas antes de esta versión no han pasado el segundo factor.
DELETE FROM sessions;
