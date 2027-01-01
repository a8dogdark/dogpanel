# Base de datos del panel

PostgreSQL ≥ 13 (se usa `gen_random_uuid()` integrado). En producción, base `dogpanel` propiedad del rol `dogpanel`, conexión por socket Unix con autenticación **peer** (sin contraseña). En desarrollo/pruebas, PGlite (PostgreSQL compilado a WebAssembly).

## Migraciones

- Archivos `database/migrations/NNN_nombre.sql`, aplicados en orden, cada uno en una transacción; registro en `schema_migrations`.
- Se aplican automáticamente al arrancar la API y con `sudo dogpanel migrate` / `pnpm db:migrate`.
- Nunca modifique una migración ya publicada: cree una nueva.

## Tablas

| Tabla | Contenido |
|---|---|
| `users` | Usuarios del panel: `username` (único sin mayúsculas), `email`, `password_hash` (scrypt), `role` (`admin` cuenta principal, única; `staff`; `client`), `first_name`, `last_name`, `is_active`, `must_change_password`, `failed_attempts`, `locked_until`, `last_login_at` |
| `admin_permissions` | Permisos marcados de cada administrador (`user_id`, `permission`) |
| `sessions` | `id` = SHA-256 del token, `user_id`, `csrf_token`, `ip`, `user_agent`, `expires_at`, `last_seen_at` |
| `audit_log` | Quién, qué, sobre qué, IP, éxito y detalles (JSON) |
| `sites` | Dominio, slug, tipo, docroot, PHP, puerto/comando de app, destino de proxy, estado, SSL (rutas y expiración), último error |
| `domains` | Alias/subdominios por sitio |
| `dns_records` | Registros de zona (A, AAAA, CNAME, MX, TXT, NS, SRV, CAA) |
| `databases`, `database_users`, `database_grants` | Inventario de BD de usuarios gestionadas y permisos |
| `sftp_accounts` | Cuentas SFTP por sitio |
| `backups`, `backup_schedules` | Copias (ruta, tamaño, SHA-256, estado, verificación) y programaciones (cron, retención) |
| `cron_jobs` | Tareas por sitio |
| `tasks` | Operaciones en segundo plano |
| `metric_samples` | Una muestra por minuto (7 días) |
| `settings` | Clave/valor (reservada para ajustes futuros) |

## Retención automática (programador de la API)

| Dato | Retención |
|---|---|
| Sesiones caducadas | se eliminan cada hora |
| Métricas | 7 días |
| Tareas | 30 días |
| Auditoría | 365 días |

## Copia de seguridad de la BD del panel

```bash
cd / && sudo -u dogpanel pg_dump -h /var/run/postgresql -Fc -d dogpanel > /var/backups/dogpanel/panel-$(date +%F).dump
```

`update.sh` lo hace automáticamente antes de cada actualización.

## Acceso manual

```bash
cd / && sudo -u dogpanel psql -h /var/run/postgresql -d dogpanel
```
