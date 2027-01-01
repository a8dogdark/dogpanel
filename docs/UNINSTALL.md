# Desinstalación

```bash
sudo dogpanel uninstall
# o bien
sudo /opt/dogpanel/current/installer/uninstall.sh [--purge-data]
```

El desinstalador detecta la instalación, muestra exactamente qué eliminará y qué conservará, y exige escribir `DESINSTALAR`.

## Se elimina

- Servicios `dogpanel-api` y `dogpanel-agent` (detenidos, deshabilitados y retirados, incluidos sus drop-ins).
- `/opt/dogpanel` (programa y Node.js privado si lo había).
- `/etc/dogpanel/dogpanel.env`, `agent.key`, `install.conf`, `nginx-panel-custom.conf`.
- `/etc/nginx/conf.d/dogpanel-panel.conf` (solo tras comprobar que `nginx -t` sigue siendo válido; si no, lo restaura).
- `/usr/local/sbin/dogpanel`, `/etc/logrotate.d/dogpanel`, jail/filtro de Fail2ban del panel.
- Las reglas de firewall del puerto del panel que añadió el instalador (solo esas).

La web pública (`dogpanel-public.conf`) se retira y el sitio de bienvenida de Nginx se restaura si el instalador lo había desactivado. Los puertos 80/443 del firewall no se cierran, porque los sitios siguen activos.

## Se conserva

- **Sitios web**: `/home/<usuario>/dominios`, `/var/www/dogpanel`, sus vhosts (`/etc/nginx/dogpanel/sites`, `conf.d/dogpanel-sites.conf`), pools PHP-FPM, servicios `dogpanel-app-*`, tareas cron (`/etc/cron.d/dogpanel-jobs`, `/etc/dogpanel/cron`, `/usr/lib/dogpanel/cron-wrapper`) y cuentas SFTP. Los sitios siguen funcionando.
- **Bases de datos de los usuarios** (MariaDB/PostgreSQL).
- **Certificados**: `/etc/letsencrypt`, `/etc/dogpanel/tls`.
- **Backups**: `/var/backups/dogpanel`.
- Paquetes del sistema (nginx, postgresql, certbot, fail2ban…): pueden estar en uso por otros servicios.

## Eliminación de datos internos (`--purge-data`)

Opción independiente que exige una segunda confirmación (`BORRAR DATOS`). Elimina además:

- la base de datos PostgreSQL `dogpanel` y su rol (usuarios del panel, auditoría, historial),
- `/var/lib/dogpanel` y los logs de `/var/log/dogpanel`,
- el usuario del sistema `dogpanel`.

Nunca elimina sitios, bases de datos de usuarios, certificados ni backups.

## Eliminar también los sitios (manual)

Si desea retirar todo, hágalo manualmente y de forma consciente (tras comprobar los backups):

```bash
sudo rm -f /etc/nginx/conf.d/dogpanel-sites.conf && sudo rm -rf /etc/nginx/dogpanel
sudo nginx -t && sudo systemctl reload nginx
sudo rm -f /etc/cron.d/dogpanel-jobs /etc/ssh/sshd_config.d/50-dogpanel-sftp.conf
# Servicios dogpanel-app-*, pools /etc/php/*/fpm/pool.d/dogpanel-*.conf, usuarios dp_* y del grupo dogpanel-sftp
```
