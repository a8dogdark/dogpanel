-- Última consulta de versiones publicadas de DOGPANEL (una sola fila).
CREATE TABLE panel_release (
  id          boolean PRIMARY KEY DEFAULT true CHECK (id),
  checked_at  timestamptz NOT NULL DEFAULT now(),
  manifest    jsonb,
  error       text
);
