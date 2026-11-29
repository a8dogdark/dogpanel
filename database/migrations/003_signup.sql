-- DOGPANEL — registro público y pagos: precio de los planes, cuentas pendientes de pago y pedidos.

ALTER TABLE plans ADD COLUMN price_cents    integer NOT NULL DEFAULT 0 CHECK (price_cents >= 0);
ALTER TABLE plans ADD COLUMN currency       text    NOT NULL DEFAULT 'USD' CHECK (currency ~ '^[A-Z]{3}$');
ALTER TABLE plans ADD COLUMN billing_period text    NOT NULL DEFAULT 'monthly' CHECK (billing_period IN ('monthly', 'yearly'));
-- Solo los planes marcados como públicos aparecen en la página de registro.
ALTER TABLE plans ADD COLUMN public         boolean NOT NULL DEFAULT false;

ALTER TABLE accounts DROP CONSTRAINT IF EXISTS accounts_status_check;
ALTER TABLE accounts ADD CONSTRAINT accounts_status_check CHECK (status IN ('active', 'suspended', 'pending_payment'));

-- Un correo identifica a un solo cliente (evita registros duplicados desde la página pública).
CREATE UNIQUE INDEX users_client_email_idx ON users (lower(email)) WHERE role = 'client' AND email IS NOT NULL;

CREATE TABLE orders (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  token         text NOT NULL UNIQUE,
  account_id    uuid NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
  plan_id       uuid NOT NULL REFERENCES plans(id) ON DELETE RESTRICT,
  domain        text,
  amount_cents  integer NOT NULL CHECK (amount_cents >= 0),
  currency      text NOT NULL,
  status        text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid', 'cancelled')),
  provider      text,
  provider_ref  text,
  created_at    timestamptz NOT NULL DEFAULT now(),
  paid_at       timestamptz
);
CREATE INDEX orders_account_idx ON orders (account_id);
