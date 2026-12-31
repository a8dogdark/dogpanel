# Actualización

## Desde el proyecto descargado (procedimiento recomendado)

Descargue la versión nueva, entre en su carpeta y ejecute:

```bash
chmod +x installer/install.sh
bash installer/install.sh
```

El instalador detecta la instalación existente, comprueba riesgos de pérdida de datos, respalda configuración y base de datos en `/var/backups/dogpanel/panel-upgrade-…`, compila y actualiza. Esta vía **no revierte sola** si falla a mitad: corrija la causa y vuelva a ejecutarlo, o use el «Rollback manual» de más abajo.

## Desde un paquete ya compilado (con rollback automático)

```bash
# Copie y verifique el nuevo paquete en el servidor
sha256sum -c dogpanel-1.1.0.tar.gz.sha256
tar -xzf dogpanel-1.1.0.tar.gz && cd dogpanel-1.1.0
sudo ./installer/update.sh            # o: sudo dogpanel update "$PWD"
```

Opciones: `--yes` (sin preguntas), `--force` (reinstalar la misma versión o degradar).

## Qué hace `update.sh`

1. **Verifica** la instalación (`/etc/dogpanel/install.conf`), la versión instalada y la del paquete; rechaza degradar sin `--force`.
2. **Respalda** en `/var/backups/dogpanel/panel-upgrade-<fecha>-<versión>/`:
   - `etc-dogpanel.tar.gz` (configuración, secretos, certificado),
   - unidades systemd y archivos Nginx del panel,
   - `dogpanel.dump` (volcado `pg_dump -Fc` de la base de datos del panel).
   Si el respaldo de la BD falla, **aborta sin cambios**.
3. **Instala** la nueva versión en `/opt/dogpanel/releases/<versión>` junto a la anterior y cambia el enlace `current` de forma atómica.
4. **Actualiza** entorno, unidades y Nginx (los archivos que cambian se guardan como `*.bak-<fecha>`; `nginx -t` antes de recargar), wrapper de cron, CLI, logrotate.
5. **Migra** la base de datos y **reinicia** agente y API.
6. **Verifica** la salud (API local, HTTPS del panel e interfaz).
7. Si cualquier paso falla o la salud no es correcta → **rollback automático**: restaura el enlace a la versión anterior, `/etc/dogpanel`, unidades, Nginx y la base de datos (`pg_restore --clean`), y reinicia.
8. Conserva las 3 versiones más recientes en `releases/`.

Además, `update.sh` repara los sitios creados con versiones anteriores (escritura de aplicaciones y `app.log`, propiedad de `logs/`, enlaces simbólicos) y reinicia las aplicaciones afectadas. Ver [INSTALLATION.md](INSTALLATION.md#web-publica) para publicar la web pública.

## Qué se conserva siempre

- Usuarios, sitios, bases de datos, backups, certificados (el TLS del panel nunca se regenera en una actualización).
- Drop-ins de systemd (`systemctl edit dogpanel-api`).
- `/etc/dogpanel/nginx-panel-custom.conf`.

## Rollback manual

```bash
ls /opt/dogpanel/releases/                      # versiones disponibles
sudo systemctl stop dogpanel-api dogpanel-agent
sudo ln -sfn /opt/dogpanel/releases/1.0.0 /opt/dogpanel/current
B=/var/backups/dogpanel/panel-upgrade-AAAAMMDD-HHMMSS-1.0.0
sudo tar -xzf $B/etc-dogpanel.tar.gz -C /
cd / && sudo -u dogpanel pg_restore -h /var/run/postgresql --clean --if-exists -d dogpanel < $B/dogpanel.dump
sudo sed -i 's/^DP_VERSION=.*/DP_VERSION="1.0.0"/' /etc/dogpanel/install.conf
sudo systemctl daemon-reload && sudo systemctl start dogpanel-agent dogpanel-api
```

## Al actualizar desde una versión sin aislamiento de `.env`

`update.sh` además: reescribe las unidades de las aplicaciones (lanzador `app-run`, `PATH` del Node.js del panel), unifica el uid de las cuentas SFTP con el de su sitio (cierre antes las sesiones abiertas), restringe los scripts de cron, escapa los `GRANT` de MariaDB e instala `unzip` (y `python3-venv` en Debian).

## Desde una versión sin aislamiento por cuenta

`update.sh` instala `nftables` y, al arrancar, la API vuelve a aplicar una vez todos los sitios: cada sitio PHP pasa de un *pool* compartido a su propio servicio y las tareas cron a unidades aisladas. Conserva archivos, bases de datos y configuración (probado en Ubuntu 24.04). Haga antes una copia de seguridad.
