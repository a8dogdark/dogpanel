-- «Dominio principal/adicional» pasan a ser simplemente «dominio». Se siguen admitiendo los
-- valores anteriores para que volver a la versión previa no deje el panel sin poder crear sitios.
ALTER TABLE sites DROP CONSTRAINT IF EXISTS sites_kind_check;
UPDATE sites SET kind = 'domain' WHERE kind IN ('primary', 'addon');
ALTER TABLE sites ALTER COLUMN kind SET DEFAULT 'domain';
ALTER TABLE sites ADD CONSTRAINT sites_kind_check CHECK (kind IN ('domain', 'subdomain', 'primary', 'addon'));
-- true: los archivos están en /home/<usuario>/dominios/<dominio>/.
ALTER TABLE sites ADD COLUMN in_home boolean NOT NULL DEFAULT false;
