# Backups y recuperación

## Formato

Cada backup es `/var/backups/dogpanel/<id>.tar.gz` (0600 root) con:

```
manifest.json                 versión, id, fecha, sitio, BD incluidas
files.tar.gz                  carpeta del sitio (excepto tmp/)
db-mariadb-<nombre>.sql       mysqldump/mariadb-dump --single-transaction --routines --triggers
db-postgresql-<nombre>.sql    pg_dump --clean --if-exists --create
```

y `<id>.tar.gz.sha256`. La suma SHA-256 también se guarda en la base de datos del panel.

## Crear

- **Manual**: Backups → Crear backup → sitio (opcional), incluir archivos, bases de datos.
- **Programado**: Backups → Programación → sitio, expresión cron (ej. `0 3 * * *`), copias a conservar, incluir las BD asociadas al sitio. El programador de la API revisa cada minuto; tras cada copia aplica la retención eliminando las más antiguas de esa programación.

## Verificar integridad

"Verificar" recalcula el SHA-256 y comprueba que el tar se puede listar y contiene `manifest.json`. Una diferencia indica alteración o corrupción.

## Restaurar

Requiere el permiso `backups:restore` (solo administradores) y escribir `RESTAURAR`. Siempre verifica la integridad antes. Puede elegir restaurar archivos, bases de datos o ambos. Los archivos se extraen sobre la carpeta del sitio (sobrescribiendo) y se reasigna su propietario; las BD se restauran con su propio volcado (que recrea la BD).

## Destinos

Implementado: **local** (`/var/backups/dogpanel`). Pendiente de integración: destinos remotos (S3, rsync/SSH). Mientras tanto, copie los backups fuera del servidor, por ejemplo desde su equipo:

```bash
rsync -av --rsync-path="sudo rsync" usuario@servidor:/var/backups/dogpanel/ ./backups-servidor/
```

## Recuperación del propio panel

| Situación | Procedimiento |
|---|---|
| Olvidó la contraseña de admin | `sudo dogpanel reset-password admin` |
| La API no arranca | `sudo dogpanel doctor`, `journalctl -u dogpanel-api -n 200` |
| Actualización fallida | Rollback automático; manual en [UPDATE.md](UPDATE.md) |
| BD del panel dañada | Restaure el último `panel-upgrade-*/dogpanel.dump` o un volcado propio con `pg_restore --clean` |
| Reinstalar en otro servidor | Instale DOGPANEL, copie `/var/www/dogpanel` (con sus enlaces), las carpetas completas `/home/<usuario>` creadas por el panel (contienen `.dogpanel-account`) y los backups, restaure la BD del panel, `sudo dogpanel restart` y reaplique cada sitio (Sitios → Reaplicar) |
| Certificado del panel caducado | `sudo /opt/dogpanel/current/installer/install.sh --regen-cert` |
