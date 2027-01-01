# Configuración y variables de entorno

En producción el instalador genera `/etc/dogpanel/dogpanel.env` (0640 root:dogpanel), cargado por ambos servicios systemd. **No contiene contraseñas**: PostgreSQL usa autenticación *peer* por socket y el secreto del agente está en un archivo aparte. En desarrollo, ver `.env.example`.

## API

| Variable | Por defecto | Descripción |
|---|---|---|
| `NODE_ENV` | `development` | `production` activa cookies `Secure` y exige `DATABASE_URL` |
| `DOGPANEL_API_HOST` | `127.0.0.1` | Interfaz de escucha. **Mantener en loopback**: Nginx publica el panel |
| `DOGPANEL_API_PORT` | `3100` | Puerto interno |
| `DATABASE_URL` | dev: `pglite:.dev/pgdata` | Producción: `postgresql://dogpanel@/dogpanel?host=/var/run/postgresql` |
| `DOGPANEL_MIGRATIONS_DIR` | `database/migrations` | Directorio de migraciones SQL |
| `DOGPANEL_SESSION_TTL_HOURS` | `12` | Duración máxima de una sesión |
| `DOGPANEL_SESSION_IDLE_MINUTES` | `60` | Cierre por inactividad |
| `DOGPANEL_COOKIE_SECURE` | prod: `true` | Cookie solo por HTTPS |
| `DOGPANEL_TRUST_PROXY` | `127.0.0.1` | Proxy de confianza para `X-Forwarded-For` |
| `DOGPANEL_LOG_LEVEL` | `info` | `fatal` … `trace` |
| `DOGPANEL_MAX_UPLOAD_MB` | `50` | Máximo de **una sola petición** (p. ej. importaciones). El administrador de archivos sube por fragmentos y solo lo limitan la cuota del plan y el disco |
| `DOGPANEL_PUBLIC_URL` | — | URL mostrada en Ajustes |
| `DOGPANEL_SCHEDULER` | `true` | Métricas periódicas, backups programados y limpieza |

## Agente

| Variable | Por defecto | Descripción |
|---|---|---|
| `DOGPANEL_AGENT_MODE` | `production` | `sandbox` para desarrollo (ver ARCHITECTURE.md) |
| `DOGPANEL_AGENT_SOCKET` | `/run/dogpanel/agent.sock` | Socket Unix |
| `DOGPANEL_AGENT_SOCKET_GROUP` | `dogpanel` | Grupo con acceso al socket |
| `DOGPANEL_AGENT_SECRET_FILE` | — | Archivo con el secreto HMAC (≥ 32 caracteres). Alternativa solo para pruebas: `DOGPANEL_AGENT_SECRET` |
| `DOGPANEL_SANDBOX_DIR` | `.dev/sandbox` | Raíz del sistema simulado (sandbox) |
| `DOGPANEL_SITES_ROOT` | `/var/www/dogpanel` | Enlaces a los dominios (y dominios sin propietario) |
| `DOGPANEL_HOMES_ROOT` | `/home` | Carpetas personales de las cuentas |
| `DOGPANEL_BACKUP_DIR` | `/var/backups/dogpanel` | Destino de backups |
| `DOGPANEL_LOG_DIR` | `/var/log/dogpanel` | Logs del panel y de cron |
| `DOGPANEL_STATE_DIR` | `/var/lib/dogpanel` | Estado |
| `DOGPANEL_PANEL_PORT` | `8443` | Puerto del panel (protegido contra borrado en el firewall) |
| `DOGPANEL_PHP_MAX_CHILDREN` | según perfil | Procesos PHP-FPM por sitio |
| `DOGPANEL_APP_MEMORY_MB` | según perfil | `MemoryMax` de cada aplicación Node/Python |

## Perfiles del instalador

| Perfil | RAM objetivo | API (heap / máx) | Agente (máx) | PHP por sitio | App por sitio | Opcionales por defecto |
|---|---|---|---|---|---|---|
| LITE | ~2 GB | 160 / 320 MB | 768 MB | 3 | 256 MB | Fail2ban (certbot opcional) |
| STANDARD | ~4 GB | 320 / 640 MB | 1024 MB | 5 | 512 MB | certbot + Fail2ban |
| PERFORMANCE | ≥ 8 GB | 640 / 1280 MB | 2048 MB | 10 | 1024 MB | certbot + Fail2ban |

Ningún perfil instala Docker. El límite del agente incluye los procesos que lanza (apt, tar, volcados de BD).

## Archivos de configuración propios

| Archivo | Se regenera al actualizar | Cómo personalizar |
|---|---|---|
| `/etc/dogpanel/dogpanel.env` | Sí (copia `.bak-fecha` si cambia) | Reaplicar tras actualizar, o usar `systemctl edit dogpanel-api` con `Environment=` |
| `/etc/systemd/system/dogpanel-*.service` | Sí (copia `.bak`) | `systemctl edit dogpanel-api` (drop-in, se conserva) |
| `/etc/nginx/conf.d/dogpanel-panel.conf` | Sí (copia `.bak`) | `/etc/dogpanel/nginx-panel-custom.conf` (incluido, nunca se sobrescribe) |
| `/etc/dogpanel/tls/panel.{crt,key}` | No | Reemplazar por un certificado de CA (ver INSTALLATION.md) |
| `/etc/dogpanel/install.conf` | Sí (estado del instalador) | No editar |

## Cambiar el puerto, la IP de acceso o los orígenes permitidos

Vuelva a ejecutar el instalador en modo reparación (conserva datos):

```bash
sudo /opt/dogpanel/current/installer/install.sh --port 9443 --allow 192.168.1.0/24
```

Para regenerar el certificado con una nueva IP: añada `--access-ip NUEVA_IP --regen-cert`.
