# Seguridad

## Modelo de amenazas (resumen)

| Activo | Amenaza | Mitigación |
|---|---|---|
| Acceso al panel | Fuerza bruta, robo de sesión | Rate limiting, bloqueo de cuenta, Fail2ban, cookies HttpOnly/Secure/SameSite=Strict, expiración por inactividad, restricción por IP en Nginx |
| API | CSRF, inyección, escalada de permisos | Token CSRF por sesión, validación zod, consultas parametrizadas, RBAC centralizado |
| Servidor (root) | Ejecución arbitraria a través del panel | Agente separado con lista blanca de acciones, sin shell, binarios en lista blanca, configuración generada (no texto libre) |
| Archivos | Path traversal / symlinks | `resolveInside()` con `realpath`, `O_NOFOLLOW`, carpetas estructurales protegidas |
| Secretos | Fuga en logs/procesos | Contraseñas solo por stdin, nunca en argv ni logs; auditoría con redacción; BD sin contraseña (peer) |

## Autenticación y sesiones

- **Hash**: scrypt (N=2¹⁵, r=8, p=1, sal de 16 bytes, clave de 64 bytes), comparación en tiempo constante. El usuario inexistente consume el mismo tiempo (hash ficticio) para no revelar qué cuentas existen; el mensaje de error es idéntico.
- **Política**: ≥ 6 caracteres, mayúscula, minúscula, número, símbolo, sin el nombre de usuario. Misma regla en instalador (bash), API y frontend.
- **Sesiones**: token aleatorio de 256 bits en cookie `dp_session` (`HttpOnly`, `Secure` en producción, `SameSite=Strict`, `Path=/`). En la BD solo se guarda su **SHA-256**. Caducidad absoluta (12 h) y por inactividad (60 min). Cambiar la contraseña cierra las demás sesiones; desactivar un usuario o restablecer su contraseña cierra todas.
- **Bloqueo**: 8 fallos → 15 min bloqueada. Rate limit del login: 10/min por IP (además de 600/min global). Jail de Fail2ban `dogpanel-auth` sobre el log de Nginx del panel.
- **Primer acceso**: los usuarios creados por un admin deben cambiar su contraseña (opcional, activado por defecto).
- No existen contraseñas predeterminadas.

La cuenta se bloquea 15 minutos al cuarto fallo de contraseña seguido; un acceso completo (con doble factor) borra la cuenta de fallos. Se desbloquea en Seguridad → Cuentas bloqueadas.

## Bloqueos de IP

- Jails propias (`/etc/fail2ban/jail.d/dogpanel.conf`): `dogpanel-auth` (10 accesos fallidos en 10 min) y `dogpanel-web` (una sola solicitud maliciosa, 24 h).
- Qué es «maliciosa» lo decide `/etc/nginx/conf.d/dogpanel-guard.conf`, que mira la dirección pedida y el agente de usuario, **no el contenido de los formularios**. La solicitud recibe un 302 a https://www.google.com/ y queda en `/var/log/nginx/dogpanel-attacks.log`.
- `dogpanel-web` nunca bloquea los rangos de Cloudflare ni las direcciones de confianza (Seguridad → Fail2ban).
- Si hay un `ignoreip` propio en `jail.local`, tiene prioridad sobre la lista de confianza en las jails ajenas al panel.
- Borrar líneas sueltas de un log hace que Fail2ban lo relea: un ataque ocurrido dentro de su ventana (1 min en web, 10 min en el panel) puede volver a bloquear la IP.
- Detrás de un proxy distinto de Cloudflare, Nginx ve la IP del proxy: añádala a las de confianza.

## CSRF

Cada sesión tiene un token CSRF aleatorio, entregado por `GET /api/auth/me`. Toda petición `POST/PUT/PATCH/DELETE` debe incluir `x-csrf-token` igual al de la sesión. Junto con `SameSite=Strict`, impide peticiones cruzadas.

## Autorización (RBAC)

| Rol | Permisos |
|---|---|
| `admin` | Todo |
| `staff` | Administrador secundario: solo los permisos marcados. La API decide ruta por ruta (`apps/api/src/lib/admin-access.ts`) y deniega lo que no figure. Nunca gestiona administradores |

Cada ruta declara obligatoriamente su permiso (`router()`); el `preHandler` global lo comprueba. Protecciones adicionales: no se puede eliminar/degradar al último administrador, ni cambiarse el propio rol o desactivarse.

## Validación e inyección

- **SQL**: solo consultas parametrizadas en la API. En el agente, los identificadores de MariaDB/PostgreSQL deben cumplir `^[a-z][a-z0-9_]{0,31}$` (y no ser reservados) antes de entrecomillarse; las contraseñas de servicio excluyen comillas, espacios y barras invertidas y se envían por **stdin**.
- **Comandos**: `execFile` sin shell; binarios resueltos en `/usr/sbin`, `/usr/bin`… desde una lista blanca (no se usa el `PATH` del entorno); entorno mínimo; rechazo de bytes nulos.
- **Nginx**: los vhosts se generan desde un `SiteSpec` validado (dominio FQDN, docroot sin `..`, destino de proxy con formato estricto). Imposible inyectar directivas.
- **systemd**: el comando de una app solo admite `[A-Za-z0-9 _./:=@+,-]` y debe empezar por un ejecutable permitido (node, npm, python3, gunicorn, venv/bin/…); no admite `%`, `$`, `;`, saltos de línea.
- **cron**: el comando es de una línea, se guarda en un script propiedad de root y se ejecuta **como el usuario del sitio** (el wrapper se niega a ejecutar como root).
- **Logs**: solo fuentes de una lista blanca; las de sitios se resuelven por slug validado.
- **Archivos**: rutas relativas sin `..` ni bytes de control; verificación con `realpath` de cada componente; `O_NOFOLLOW` al leer/escribir; no se permite `chmod` con escritura para otros, setuid/setgid/sticky; carpetas estructurales protegidas.

## Separación API / agente

- La API corre como `dogpanel` con `ProtectSystem=strict`, `ProtectHome`, `NoNewPrivileges`, sin capacidades, `PrivateTmp`, `RestrictNamespaces`, etc. Solo escucha en `127.0.0.1`.
- El agente corre como root (necesario para administrar el sistema) pero:
  - escucha **solo** en un socket Unix `0660 root:dogpanel` dentro de `/run/dogpanel` (`0750`);
  - exige firma **HMAC-SHA256** (`timestamp.nonce.cuerpo`, secreto de 256 bits en `/etc/dogpanel/agent.key`), ventana de ±60 s y nonce de un solo uso (anti-replay);
  - valida de nuevo todos los parámetros (`.strict()`);
  - no expone el socket de Docker ni ninguna acción genérica;
  - servicios: solo los de una lista blanca; los del propio panel no se pueden detener; SSH, PostgreSQL y el firewall no se pueden detener desde el panel;
  - firewall: no se pueden eliminar las reglas de SSH (22) ni del puerto del panel;
  - SFTP: solo gestiona usuarios del grupo `dogpanel-sftp` (nunca otros usuarios del sistema);
  - registra cada acción mutante en `/var/log/dogpanel/agent-audit.log` con datos sensibles redactados.

## Transporte y cabeceras

- Panel solo por HTTPS (TLS 1.2/1.3). HTTP en el puerto HTTPS se redirige.
- Cabeceras en Nginx: `Strict-Transport-Security`, `Content-Security-Policy` (`script-src 'self'`, sin inline scripts), `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Permissions-Policy`.
- API: Helmet (CSP `default-src 'none'`), `Cache-Control: no-store`.
- `X-Forwarded-For` lo sobrescribe Nginx con la IP real (no se concatena), y la API solo confía en `127.0.0.1`.

## Aislamiento entre sitios y web pública

- `logs/` de cada sitio es de `root` (grupo del sitio, 2750): systemd y Nginx escriben ahí como root y el sitio no puede sustituir los archivos por enlaces. `app.log` y `php-error.log` son del usuario del sitio.
- Nginx usa `disable_symlinks if_not_owner`: un enlace hacia archivos de otro propietario no se sirve.
- La web pública (80/443) solo reenvía `/api/public/`; por HTTP solo admite consultas.
- El `.env` de cada aplicación lo carga `/usr/lib/dogpanel/app-run` **ya con el usuario del sitio**; systemd (root) no lo lee. No se evalúa como código. Instalaciones anteriores: `update.sh` reescribe sus unidades.
- El gestor de archivos, las extracciones, las restauraciones de archivos y la descarga de WordPress se ejecutan con el usuario del sitio, no como root.
- Cada cuenta SFTP comparte el uid de su sitio. Los scripts de cron son `root:<sitio>` 0750.
- En MariaDB, los `_` de los nombres de base se escapan en los `GRANT`.
- Cada cuenta tiene un *slice* de systemd (CPU, memoria, procesos). PHP-FPM, Apache, cron y aplicaciones de cada sitio corren con su usuario dentro de él, sin ver procesos ajenos.
- Puertos internos (10000-29999): nftables (`inet dogpanel`) solo deja conectar a Nginx y al dueño, y descarta las respuestas de un proceso que suplante un puerto ajeno.
- Los volcados SQL de clientes se ejecutan con un usuario limitado a su base, con usuario de sistema desechable, sin red exterior y sin intérprete de órdenes.
- Correo: Rspamd firma DKIM a través de un socket que solo usa Postfix; no hay `mynetworks`, así que el código de un cliente no puede enviar sin autenticarse.
- **Límites conocidos:** sin `quota` en el sistema de archivos, el disco se controla cada 5 minutos (puede excederse entre revisiones); en AlmaLinux 8 y 9 el aislamiento de SELinux entre sitios depende de los permisos Unix (todos comparten dominio); el certificado de correo y de phpMyAdmin es el del panel; no hay auditoría de seguridad externa.

## Secretos

| Secreto | Ubicación | Permisos |
|---|---|---|
| Secreto HMAC del agente | `/etc/dogpanel/agent.key` | 0640 root:dogpanel |
| Clave TLS del panel | `/etc/dogpanel/tls/panel.key` | 0600 root |
| Contraseña de BD del panel | — (no existe: autenticación peer) | |
| Contraseñas de usuarios | Hash scrypt en BD | |
| Contraseñas generadas (BD/SFTP) | Se muestran **una vez**; no se almacenan | |

`.gitignore` excluye `.env`, `*.pem`, `*.key` y `.dev/`.

## Instalador

Sin `curl | bash`, sin scripts remotos, sin contraseñas por defecto, sin 777, sin desactivar el firewall, sin borrar configuraciones (copias `.bak`). Node.js, si se descarga, se verifica con SHA-256 contra `SHASUMS256.txt` de nodejs.org por HTTPS. *Limitación*: no se verifica la firma GPG de `SHASUMS256.txt`.

## Terminal web

**No implementada** a propósito: una terminal en el navegador equivale a ejecución arbitraria y contradice el modelo de seguridad. Use SSH.

## Recomendaciones de endurecimiento

1. Limite el acceso al panel a IPs concretas (`--allow`) o use una VPN (WireGuard) y `--allow 10.x.x.x/32`.
2. Active el firewall tras permitir 22 y el puerto del panel: `sudo ufw allow 22/tcp && sudo ufw enable`.
3. SSH solo con clave; deshabilite el login de root.
4. Instale Fail2ban.
5. Copie los backups fuera del servidor.
6. Revise periódicamente **Seguridad → Auditoría**.

## Vulnerabilidades de dependencias

`pnpm audit` se ejecuta en CI. Al cierre del desarrollo (2026-11-24): **0 vulnerabilidades conocidas** en dependencias de producción y de desarrollo.
