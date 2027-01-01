-- Espacio apartado por las operaciones en curso (subidas, extracciones y copias), para que
-- varias a la vez no puedan superar la cuota del plan ni llenar el disco.
CREATE TABLE disk_reservations (
  id          text PRIMARY KEY,
  account_id  uuid REFERENCES accounts(id) ON DELETE CASCADE,
  site_id     uuid NOT NULL REFERENCES sites(id) ON DELETE CASCADE,
  user_id     uuid REFERENCES users(id) ON DELETE CASCADE,
  kind        text NOT NULL CHECK (kind IN ('upload', 'extract', 'copy')),
  path        text NOT NULL,
  size        bigint NOT NULL CHECK (size >= 0),
  received    bigint NOT NULL DEFAULT 0 CHECK (received >= 0),
  overwrite   boolean NOT NULL DEFAULT false,
  fingerprint text NOT NULL DEFAULT '',
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX disk_reservations_account ON disk_reservations (account_id);
