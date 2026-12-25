# Solución de problemas

Primero: `sudo dogpanel doctor` y `/var/log/dogpanel/install.log`.

## Instalación

| Síntoma | Causa / solución |
|---|---|
| "systemd no está disponible" | Contenedor sin systemd (LXC/Docker). Use una VM o un contenedor con systemd |
| "Apache está activo y Nginx no está instalado" | DOGPANEL usa Nginx en 80/443. Migre los sitios de Apache o detenga Apache |
| "nginx.conf no incluye conf.d/*.conf" | Añada `include /etc/nginx/conf.d/*.conf;` dentro de `http { }` |
| "El usuario 'dogpanel' no puede conectar por socket" | `pg_hba.conf` necesita `local all all peer` (por defecto en Debian/Ubuntu/Fedora) |
| "Se requiere PostgreSQL 13" | Instale PostgreSQL ≥ 13 (repositorio PGDG) |
| La descarga de Node falla | Sin acceso a nodejs.org: instale Node ≥ 20.11 desde su distribución o NodeSource y reintente |
| Falló en un paso intermedio | Corrija y reejecute `install.sh` (idempotente) |

## Acceso al panel

| Síntoma | Comprobación |
|---|---|
| El navegador no conecta | `curl -k https://127.0.0.1:8443/api/health` en el servidor. Si responde, es red/firewall: `sudo ufw status`, firewall del proveedor, `DP_ALLOWED` en `/etc/dogpanel/install.conf` |
| 403 Forbidden de Nginx | Su IP no está en los orígenes permitidos. Reejecute el instalador con `--allow` |
| Advertencia de certificado | Normal con certificado autofirmado: verifique la huella e impórtelo (INSTALLATION.md) |
| `ERR_CERT_COMMON_NAME_INVALID` | Accede con una IP/nombre no incluido en el certificado: `install.sh --access-ip IP --regen-cert` |
| 502 Bad Gateway | La API no responde: `systemctl status dogpanel-api`, `journalctl -u dogpanel-api` |
| "El agente no está disponible" | `systemctl status dogpanel-agent`; `ls -l /run/dogpanel/agent.sock` |
| "Cuenta bloqueada" | Espere 15 min o `sudo dogpanel reset-password usuario` |
| Bloqueado por Fail2ban | `sudo fail2ban-client set dogpanel-auth unbanip TU_IP` |

## Web pública y aplicaciones

| Síntoma | Qué revisar |
|---|---|
| `http://IP` muestra la bienvenida de Nginx o nada | `ls /etc/nginx/conf.d/dogpanel-public.conf`; si falta, `sudo ./installer/install.sh --public-site` y lea el aviso. `nginx -T \| grep default_server` muestra quién ocupa el puerto |
| La web pública no muestra planes | Active el registro público y marque planes como públicos (**Planes**) |
| La app Node/Python da `EROFS` / `Read-only file system`, o `app.log` vacío | Unidad de una versión anterior (rutas con `..`): ejecute `update.sh`, o guarde el sitio de nuevo en el panel |

## Sitios

| Síntoma | Solución |
|---|---|
| Sitio en estado "Error" | Lea "Último error". Suele ser PHP-FPM no instalado para esa versión o puerto de app ocupado |
| "PHP-FPM X no está instalado" | Software → PHP-FPM, o use la versión instalada (Software muestra las disponibles) |
| 502 en un sitio Node/Python | La app no escucha en `127.0.0.1:PUERTO`: Aplicaciones → Estado / Log de la app |
| Let's Encrypt falla | DNS no apunta al servidor, puerto 80 cerrado, o alias sin DNS. Ver Tareas → detalle |
| SFTP: "sshd_config no incluye sshd_config.d" | Añada `Include /etc/ssh/sshd_config.d/*.conf` al principio de `/etc/ssh/sshd_config` |
| SFTP: acceso denegado tras login | La carpeta del sitio debe ser de root y 0755 (lo hace el agente); revise `/var/log/auth.log` |

## Logs útiles

```bash
journalctl -u dogpanel-api -u dogpanel-agent -f
sudo tail -f /var/log/dogpanel/agent-audit.log
sudo tail -f /var/log/nginx/dogpanel-error.log
sudo tail -f /var/www/dogpanel/<sitio>/logs/error.log
```

## Desarrollo

| Síntoma | Solución |
|---|---|
| `pnpm install` ignora scripts de esbuild | `allowBuilds` en `pnpm-workspace.yaml` ya lo permite; ejecute `pnpm install` de nuevo |
| ESLint: "typescript-eslint does not support TS 7" | Mantenga TypeScript 6.x (fijado en `package.json`) |
| Playwright no encuentra el navegador | `PLAYWRIGHT_BROWSERS_PATH=$PWD/.dev/ms-playwright npx playwright install chromium` |
| Reiniciar el entorno de desarrollo | Detenga `pnpm dev` y borre `.dev/` |
