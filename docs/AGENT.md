# Agente de administración

El agente (`apps/agent`, servicio `dogpanel-agent`) es el único componente con privilegios de root. Ejecuta **exclusivamente** las acciones definidas en `packages/shared/src/agent-protocol.ts`.

## Protocolo

- Transporte: HTTP/1.1 sobre socket Unix `/run/dogpanel/agent.sock` (`0660 root:dogpanel`, directorio `0750`).
- Petición: `POST /v1/action` con cuerpo `{"action","params","requestId","actor"}`.
- Cabeceras obligatorias:
  - `x-dp-timestamp`: milisegundos Unix (13 dígitos); se rechaza si difiere más de 60 s.
  - `x-dp-nonce`: 32 hex aleatorios; se rechaza si ya se usó (anti-replay).
  - `x-dp-signature`: `HMAC-SHA256(secreto, "<timestamp>.<nonce>.<cuerpo>")` en hex.
- Respuesta: `{"ok", "requestId", "data" | "error":{code,message}, "dryRun"}`.
- Códigos: 401 (firma/tiempo/replay), 403 `ACTION_NOT_ALLOWED`, 413 (tamaño), 422 `VALIDATION`, 400 (error de dominio), 502 `EXEC_FAILED`.

## Acciones permitidas

| Grupo | Acciones | Notas |
|---|---|---|
| Sistema | `agent.ping`, `system.info`, `system.metrics` | `/proc`, `os`, `statfs` |
| Servicios | `services.list`, `services.control`, `services.diagnose` | Lista blanca: nginx, postgresql, mariadb/mysql, ssh/sshd, cron/crond, fail2ban, ufw, firewalld, redis, php*-fpm, dogpanel-app-*. Panel: solo lectura. SSH/PostgreSQL/firewall: no se pueden detener |
| Sitios / Nginx | `sites.apply`, `sites.remove`, `sites.status`, `nginx.test`, `nginx.reload`, `nginx.status` | `apply` genera vhost, unidades de PHP-FPM, Apache o aplicación y reglas nftables; `nginx -t` y reversión automática |
| Apps | `apps.control`, `apps.wordpressInstall` | WordPress: descarga oficial + verificación SHA-1 publicada por wordpress.org |
| Bases de datos | `db.status`, `db.list`, `db.create`, `db.drop`, `db.userCreate`, `db.userDrop`, `db.userPassword`, `db.grant`, `db.revoke` | SQL por stdin; MariaDB vía unix_socket como root; PostgreSQL vía `runuser -u postgres` |
| Archivos | `files.list`, `files.read`, `files.write`, `files.mkdir`, `files.rename`, `files.delete`, `files.chmod` | Confinado a la carpeta del dominio |
| SSL | `ssl.issue`, `ssl.renew`, `ssl.status` | certbot `--webroot` sobre `<sitio>/acme` |
| SFTP | `sftp.create`, `sftp.delete`, `sftp.password`, `sftp.setEnabled` | Solo usuarios del grupo `dogpanel-sftp`; drop-in sshd validado con `sshd -t` |
| Backups | `backup.create`, `backup.verify`, `backup.restore`, `backup.delete` | tar.gz + SHA-256 + manifest |
| Cron | `cron.sync`, `cron.history` | Genera una unidad por tarea y el `/etc/cron.d/dogpanel-jobs` que las arranca |
| Logs | `logs.sources`, `logs.read` | Lista blanca de fuentes |
| Seguridad | `security.firewall`, `security.firewallAllow`, `security.firewallRemove`, `security.ports`, `security.fail2ban` | ufw y firewalld gestionables; nftables/iptables solo lectura |
| Software | `software.detect`, `software.install` | Componentes y paquetes fijos por familia (apt/dnf); los opcionales, con `installer/component.sh` |
| Cuentas y versiones | `account.apply`, `sites.traffic`, `apps.install`, `versions.status`, `versions.nodeInstall`, `versions.phpInstall` | slices de systemd; descargas verificadas u oficiales |
| DNS y correo | `dns.sync`, `mail.hash`, `mail.sync` | zonas validadas con `named-checkzone`; claves DKIM por dominio |
| Volcados | `db.export`, `db.import` | usuario limitado a la base, sin red ni intérprete de órdenes |

Un test (`tests/unit/protocol.test.ts`) garantiza que ninguna acción se llama exec/shell/command/run/eval y que cada acción tiene manejador (el tipo `Registry` lo impone además en compilación).

`panel.status` y `panel.update` actualizan el propio DOGPANEL: el agente solo recibe un número de versión y lanza `installer/self-update.sh` en la unidad `dogpanel-selfupdate` ([UPDATE.md](UPDATE.md)).

## Ejecutor

`apps/agent/src/exec.ts`:
- `BINARY_ALLOWLIST`: systemctl, journalctl, nginx, certbot, openssl, useradd/userdel/usermod/groupadd/chpasswd/id/getent, chown, tar, ss, ufw, firewall-cmd, nft, iptables, fail2ban-client, mariadb/mysql/mysqldump/mariadb-dump, psql/pg_dump/runuser, php/php-fpm, node, python3, sshd, apt-get, dpkg-query, dnf, rpm, curl, postgresql-setup.
- Resolución a ruta absoluta en `/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`.
- `execFile` con `shell: false`, `PATH` fijo, `LANG=C`, tiempo límite y tamaño máximo de salida.
- Opción `mutating`: en modo sandbox no se ejecuta.

## Usuarios y permisos de los sitios

- Cada sitio tiene un usuario/grupo `dp_<slug>` sin shell. El servidor web se añade a su grupo para leer los archivos.
- La carpeta del dominio (`/home/<usuario>/dominios/<dominio>`, enlazada desde `/var/www/dogpanel/<slug>`) y sus carpetas superiores son de root (requisito del chroot SFTP); `public_html/`, `deploy/`, `process/`, `app/`, `tmp/`, `logs/` son del usuario del sitio. Permisos: carpetas 2750 (setgid), archivos 640, ejecutables 750, privados 600, `tmp/` 2770; el servidor web pertenece al grupo del sitio y solo lee.
- PHP-FPM: un servicio propio por sitio (`dogpanel-php-<slug>`) que corre entero con ese usuario, `open_basedir` limitado a la carpeta del sitio y funciones de ejecución deshabilitadas.
- Node/Python: unidad `dogpanel-app-<slug>.service` con `User=dp_<slug>`, `ProtectSystem=strict`, `ProtectHome=tmpfs` (solo ve su propia carpeta), `NoNewPrivileges`, `MemoryMax`.

## Auditoría

`/var/log/dogpanel/agent-audit.log` (JSON por línea): acciones mutantes, rechazos y fallos de autenticación, con `password`, `contentBase64`, `secret` y `token` redactados.

## Limitaciones conocidas

- Las operaciones sobre archivos de un sitio las realiza un proceso auxiliar del agente con el uid/gid del sitio (`--site-fs`): un enlace simbólico solo alcanza lo que ese usuario ya puede alcanzar.
- `dnf` y la instalación de dependencias corren en unidades transitorias (`systemd-run`) y su salida se lee del journal.
- La unidad del agente no declara `User=`: en systemd 255 eso le quitaba `CAP_SETUID`.
- Archivos subidos/descargados viajan en base64 dentro del JSON (límite configurable, 50 MB por defecto).
- Restaurar una BD carga el volcado SQL en memoria.
