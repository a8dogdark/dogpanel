# API REST

Base: `https://IP:8443/api` (a través de Nginx) · interna: `http://127.0.0.1:3100/api`.
Formato: JSON. Errores: `{"error":{"code":"…","message":"…","details":…}}`.

## Autenticación

1. `POST /api/auth/login` `{username, password}` → establece la cookie `dp_session` (HttpOnly).
2. `GET /api/auth/me` → `{user, permissions, csrfToken, sandbox}`.
3. Toda petición `POST/PUT/PATCH/DELETE` debe enviar `x-csrf-token: <csrfToken>`.

| Código | Significado |
|---|---|
| 401 `UNAUTHENTICATED` | Sin sesión o caducada |
| 401 `INVALID_CREDENTIALS` | Usuario o contraseña incorrectos |
| 403 `CSRF` | Falta o no coincide el token CSRF |
| 403 `FORBIDDEN` | El rol no tiene el permiso |
| 403 `PASSWORD_CHANGE_REQUIRED` | Debe cambiar la contraseña (`/auth/change-password`) |
| 422 `VALIDATION` | Entrada inválida (`details.fields`) |
| 429 | Rate limit o cuenta bloqueada (`ACCOUNT_LOCKED`) |
| 502/503 `AGENT_*` | Error o indisponibilidad del agente |

Ejemplo con curl:

```bash
B=https://192.168.1.100:8443/api
curl -k -c cj -H 'content-type: application/json' -d '{"username":"admin","password":"…"}' $B/auth/login
CSRF=$(curl -sk -b cj $B/auth/me | jq -r .csrfToken)
curl -k -b cj $B/sites
curl -k -b cj -H "x-csrf-token: $CSRF" -H 'content-type: application/json' \
     -d '{"domain":"ejemplo.com","type":"static"}' $B/sites
```

Las operaciones largas (backups, SSL, instalación de software, WordPress) devuelven `{taskId}`; consulte `GET /api/tasks/:id` hasta `status` = `succeeded` | `failed`.

## Endpoints

| Método | Ruta | Acceso |
|---|---|---|
| `POST` | `/api/auth/login` | public (10/min por IP) |
| `POST` | `/api/auth/logout` | authenticated |
| `GET` | `/api/auth/me` | authenticated |
| `POST` | `/api/auth/change-password` | authenticated |
| `GET` | `/api/auth/sessions` | authenticated |
| `DELETE` | `/api/auth/sessions/:id` | authenticated |
| `GET` | `/api/admins` · `/api/admins/:id` | admins.view |
| `POST` | `/api/admins` | cuenta principal |
| `PATCH` · `DELETE` | `/api/admins/:id` | cuenta principal |
| `POST` · `DELETE` | `/api/admins/:id/password` · `/api/admins/:id/sessions` | cuenta principal |
| `GET` | `/api/databases/status` | databases:read |
| `GET` | `/api/databases` | databases:read |
| `POST` | `/api/databases` | databases:write |
| `DELETE` | `/api/databases/:id` | databases:write |
| `GET` | `/api/databases/users` | databases:read |
| `POST` | `/api/databases/users` | databases:write |
| `POST` | `/api/databases/users/:id/password` | databases:write |
| `DELETE` | `/api/databases/users/:id` | databases:write |
| `POST` | `/api/databases/:id/grants` | databases:write |
| `DELETE` | `/api/databases/:id/grants/:userId` | databases:write |
| `GET` | `/api/files/list` | files:read |
| `GET` | `/api/files/read` | files:read |
| `GET` | `/api/files/download` | files:read |
| `PUT` | `/api/files/write` | files:write |
| `POST` | `/api/files/new` | files:write |
| `GET` | `/api/files/extract` | files:write |
| `GET` | `/api/files/extract/:id` | files:write |
| `POST` | `/api/files/upload` | files:write |
| `POST` | `/api/files/uploads` | files:write |
| `GET` | `/api/files/uploads/:id` | files:write |
| `PUT` | `/api/files/uploads/:id` | files:write |
| `DELETE` | `/api/files/uploads/:id` | files:write |
| `POST` | `/api/files/mkdir` | files:write |
| `POST` | `/api/files/rename` | files:write |
| `POST` | `/api/files/delete` | files:write |
| `POST` | `/api/files/chmod` | files:write |
| `GET` | `/api/health` | public |
| `GET` | `/api/system/info` | dashboard:read |
| `GET` | `/api/dashboard` | dashboard:read |
| `GET` | `/api/metrics/history` | dashboard:read |
| `GET` | `/api/services` | services:read |
| `GET` | `/api/services/:name/diagnose` | services:read |
| `POST` | `/api/services/:name/:action` | services:control |
| `GET` | `/api/logs/sources` | logs:read |
| `GET` | `/api/logs/read` | logs:read |
| `GET` | `/api/security/firewall` | security:read |
| `GET` | `/api/security/ports` | security:read |
| `GET` | `/api/security/fail2ban` | security:read |
| `POST` | `/api/security/firewall/rules` | security:write |
| `DELETE` | `/api/security/firewall/rules` | security:write |
| `GET` | `/api/audit` | audit:read |
| `GET` | `/api/software` | software:read |
| `POST` | `/api/software/install` | software:write |
| `GET` | `/api/tasks` | tasks:read |
| `GET` | `/api/tasks/:id` | tasks:read |
| `GET` | `/api/settings` | dashboard:read |
| `GET` | `/api/sites` | sites:read |
| `GET` | `/api/sites/:id` | sites:read |
| `POST` | `/api/sites` | sites:write |
| `PATCH` | `/api/sites/:id` | sites:write |
| `POST` | `/api/sites/:id/reapply` | sites:write |
| `POST` | `/api/sites/:id/enable` | sites:write |
| `POST` | `/api/sites/:id/disable` | sites:write |
| `DELETE` | `/api/sites/:id` | sites:write |
| `GET` | `/api/sites/:id/nginx` | sites:read |
| `GET` | `/api/sites/:id/status` | sites:read |
| `POST` | `/api/sites/:id/app/:action` | apps:control |
| `POST` | `/api/sites/:id/wordpress` | sites:write |
| `GET` | `/api/webserver` | webserver:read |
| `POST` | `/api/webserver/test` | webserver:read |
| `POST` | `/api/webserver/reload` | webserver:write |
| `GET` | `/api/domains` | domains:read |
| `POST` | `/api/domains` | domains:write |
| `DELETE` | `/api/domains/:id` | domains:write |
| `GET` | `/api/dns` | domains:read |
| `POST` | `/api/dns` | domains:write |
| `DELETE` | `/api/dns/:id` | domains:write |
| `GET` | `/api/dns/export/:zone` | domains:read |
| `GET` | `/api/ssl` | ssl:read |
| `POST` | `/api/ssl/:id/issue` | ssl:write |
| `POST` | `/api/ssl/:id/disable` | ssl:write |
| `POST` | `/api/ssl/:id/refresh` | ssl:read |
| `POST` | `/api/ssl/renew` | ssl:write |
| `GET` | `/api/sftp` | sftp:read |
| `POST` | `/api/sftp` | sftp:write |
| `POST` | `/api/sftp/:id/password` | sftp:write |
| `POST` | `/api/sftp/:id/:state` | sftp:write |
| `DELETE` | `/api/sftp/:id` | sftp:write |
| `GET` | `/api/backups` | backups:read |
| `POST` | `/api/backups` | backups:write |
| `POST` | `/api/backups/:id/verify` | backups:read |
| `POST` | `/api/backups/:id/restore` | backups:restore |
| `DELETE` | `/api/backups/:id` | backups:write |
| `GET` | `/api/backups/schedules` | backups:read |
| `POST` | `/api/backups/schedules` | backups:write |
| `PATCH` | `/api/backups/schedules/:id` | backups:write |
| `DELETE` | `/api/backups/schedules/:id` | backups:write |
| `POST` | `/api/backups/schedules/:id/run` | backups:write |
| `GET` | `/api/cron` | cron:read |
| `POST` | `/api/cron` | cron:write |
| `PATCH` | `/api/cron/:id` | cron:write |
| `DELETE` | `/api/cron/:id` | cron:write |
| `GET` | `/api/cron/:id/history` | cron:read |

## Cuerpos principales

| Endpoint | Cuerpo |
|---|---|
| `POST /sites` | `{domain, type: static\|react\|php\|laravel\|wordpress\|node\|python\|proxy, docRoot?, phpVersion?, appPort?, appCommand?, proxyTarget?, forceHttps?}` |
| `PATCH /sites/:id` | `{docRoot?, phpVersion?, appPort?, appCommand?, proxyTarget?, forceHttps?}` |
| `DELETE /sites/:id` | `{confirm: "<dominio>", deleteFiles?: boolean}` |
| `POST /sites/:id/app/:action` | `action`: start \| stop \| restart \| status |
| `POST /domains` | `{siteId, name, kind: alias\|subdomain}` |
| `POST /dns` | `{zone, name, type: A\|AAAA\|CNAME\|MX\|TXT\|NS\|SRV\|CAA, value, ttl?, priority?}` |
| `POST /databases` | `{engine: mariadb\|postgresql, name, siteId?}` |
| `DELETE /databases/:id` | `{confirm: "<nombre>"}` |
| `POST /databases/users` | `{engine, username, password? \| generate: true}` → `{generatedPassword}` (una sola vez) |
| `POST /databases/:id/grants` | `{userId, privileges: all\|readonly}` |
| `GET /files/list?siteId&path` | `path` relativo a la carpeta del sitio |
| `PUT /files/write` | `{siteId, path, content, baseHash?}` (texto, ≤ 2 MB; `baseHash` es el `hash` de `/files/read` y rechaza con `CONFLICT` si cambió) |
| `POST /files/new` | `{siteId, path, name}` (archivo vacío; no sobrescribe) |
| `POST /files/extract` | `{siteId, path, overwrite?, background?}`; con `background` responde 202 y el estado se consulta en `/files/extract/:id?siteId=` |
| `POST /files/upload` | multipart: `siteId`, `path`, `overwrite`, `file` (una sola petición; máximo `DOGPANEL_MAX_UPLOAD_MB`) |
| `POST /files/uploads` | `{siteId, path, name, size, overwrite?, fingerprint?}` → `{id, received, chunkSize}` (aparta el espacio) |
| `PUT /files/uploads/:id?offset=` | cuerpo `application/octet-stream`, cabecera opcional `x-chunk-sha256` → `{received, done}` |
| `GET`, `DELETE /files/uploads/:id` | posición para reanudar · cancelar |
| `POST /files/{mkdir,delete}` | `{siteId, path}` · `rename`: `+newName` · `chmod`: `+mode` (`644`…) |
| `POST /ssl/:id/issue` | `{email?}` → `{taskId}` |
| `POST /sftp` | `{username, siteId, password? \| generate: true}` |
| `POST /sftp/:id/:state` | `state`: enable \| disable |
| `POST /backups` | `{siteId \| null, includeFiles, databaseIds[]}` → `{taskId}` |
| `POST /backups/:id/restore` | `{restoreFiles, restoreDatabases, confirm: "RESTAURAR"}` |
| `POST /backups/schedules` | `{siteId, schedule: "<cron>", retention, includeDatabases, enabled}` |
| `POST /cron` | `{siteId, schedule, command, description?, enabled}` |
| `POST /services/:name/:action` | `action`: start \| stop \| restart \| reload |
| `GET /logs/read?source&lines` | `source` de `GET /logs/sources` |
| `POST /security/firewall/rules` | `{port, protocol: tcp\|udp, source: CIDR \| null}` (DELETE igual) |
| `POST /software/install` | `{component: nginx\|php\|nodejs\|dotnet8\|dotnet10\|python\|mariadb\|postgresql\|certbot\|fail2ban\|openssl\|apache\|dbadmin\|dns\|mail}` |
| `POST /admins` | `{firstName, lastName?, username, email, password, passwordConfirm, isActive?, mustChangePassword?, permissions[], currentPassword}` |
| `PATCH /admins/:id` | `{firstName?, lastName?, email?, isActive?, permissions?, currentPassword}` (la contraseña actual, si cambian estado o permisos) |

### Hosting de clientes

| Método y ruta | Cuerpo |
|---|---|
| `GET /software` | `{components[], runtimes[]}`, cada uno con `state` (`not_installed`, `installed`, `stopped`, `running`, `incomplete`, `config_error`, `failed`, `not_applicable`) y `detail` |
| `GET /tasks/:id/events?after=N` | `{task, available, events[]}`: registro de una instalación desde el evento N |
| `GET /tasks/:id/stream` | Lo mismo en directo (Server-Sent Events); al reconectar, `Last-Event-ID` evita repetidos |
| `POST /auth/login` | Solo contraseña: sesión provisional de 10 min, `{mfa: "setup"\|"verify", csrfToken}` |
| `POST /auth/mfa/setup` · `enable` · `verify` | QR (PNG), activación y verificación (`{code}` o `{recoveryCode}`) |
| `GET /auth/mfa/status` · `POST /auth/mfa/recovery-codes` · `revoke` | Gestión propia (contraseña y código) |
| `GET /mfa/users` · `POST /mfa/users/:id/reset` | Administración del 2FA |
| `GET /versions` | versiones de PHP/Node/.NET instaladas y componentes (el cliente ve las de su plan) |
| `POST /versions/php` · `POST /versions/node` | `{version, extensions?}` → `{taskId}` (software:write) |
| `GET /sites/:id/logs/:kind` | `access` \| `error` \| `app` \| `php-error` \| `apache-error` |
| `POST /ssl/:id/custom` | `{certificate, privateKey}` (PEM) |
| `POST /databases/:id/export` · `/import` | `{siteId}` · `{siteId, path}` → `{taskId}` |
| `GET/POST /mail`, `PATCH/DELETE /mail/:id` | `{address, password?, quotaMb}` |
| `GET /mail/dns/:domain` | registros MX, SPF, DKIM y DMARC |

`POST/PATCH /sites` admiten `webServer` (`nginx`\|`apache`), `nodeVersion` y `phpSettings`; los planes, `cpuPercent`, `ramMb`, `trafficGb`, `disabledFeatures`, `phpVersions` y `maxMailboxes`.

Los tipos TypeScript de las respuestas están en `packages/shared/src/api-types.ts`.

## Actualización de DOGPANEL

Solo administradores (`panel:update`). Durante una actualización las demás peticiones de escritura responden 503 `UPDATING` (salvo `/auth/*`).

| Método | Ruta | Qué hace |
|---|---|---|
| `GET` | `/api/panel-update` | Versión instalada y publicada, estado, progreso e historial |
| `GET` | `/api/panel-update/notice` | `{ version }` si hay una versión nueva instalable |
| `POST` | `/api/panel-update/check` | Consulta los metadatos oficiales |
| `POST` | `/api/panel-update/apply` | `{ version }` autorizada; 202 si se inicia |

La tabla de permisos muestra el que se comprueba a clientes y a la cuenta principal. A un administrador (`staff`) se le exige además el permiso concreto de cada ruta, definido en `apps/api/src/lib/admin-access.ts`.
