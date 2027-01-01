-- Carpeta desde la que se ejecuta cada aplicación: app/ (como hasta ahora) o deploy/<proyecto>.
ALTER TABLE sites ADD COLUMN app_dir text NOT NULL DEFAULT 'app';
