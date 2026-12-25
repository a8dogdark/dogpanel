-- DOGPANEL — aplicaciones por plan y nombres de carpeta retirados.

-- Aplicaciones Node.js/Python que puede crear el cliente (NULL = ilimitado). Los planes
-- existentes quedan en 0: hasta ahora los clientes no podían crear aplicaciones.
ALTER TABLE plans ADD COLUMN max_apps integer DEFAULT 0 CHECK (max_apps IS NULL OR max_apps >= 0);
-- Memoria máxima por aplicación (NULL = la predeterminada del servidor).
ALTER TABLE plans ADD COLUMN app_memory_mb integer CHECK (app_memory_mb IS NULL OR app_memory_mb BETWEEN 64 AND 65536);

-- Sitios eliminados conservando sus archivos: otra cuenta no puede reutilizar esa carpeta.
CREATE TABLE retired_slugs (
  slug       text PRIMARY KEY,
  account_id uuid,
  retired_at timestamptz NOT NULL DEFAULT now()
);
