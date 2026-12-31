-- Permisos opcionales de plan: nacen desactivados en todos los planes, existentes y nuevos.
ALTER TABLE plans ADD COLUMN IF NOT EXISTS enabled_features text[] NOT NULL DEFAULT '{}';
UPDATE plans SET disabled_features = array_remove(disabled_features, 'aspnet');

-- Conexiones con Cloudflare. site_id NULL = la del administrador del panel. El token se guarda cifrado.
CREATE TABLE IF NOT EXISTS cloudflare_connections (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  site_id      uuid UNIQUE REFERENCES sites(id) ON DELETE CASCADE,
  token_enc    text NOT NULL,
  token_hint   text NOT NULL,
  account_id   text,
  account_name text,
  zone_id      text,
  zone_name    text,
  status       text NOT NULL,
  checked_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS cloudflare_panel_unique ON cloudflare_connections ((site_id IS NULL)) WHERE site_id IS NULL;
