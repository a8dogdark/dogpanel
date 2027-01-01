# Arquitectura

## Componentes

```
┌──────────────┐  HTTPS :8443 (TLS autofirmado o CA)
│  Navegador   │──────────────────────────────┐
└──────────────┘                              ▼
                                   ┌─────────────────────┐
                                   │ Nginx               │  · sirve la SPA (dist/web)
                                   │ conf.d/dogpanel-*   │  · allow/deny por IP
                                   └─────────┬───────────┘  · cabeceras de seguridad (CSP, HSTS…)
                                             │ http://127.0.0.1:3100/api
                                   ┌─────────▼───────────┐
                                   │ API (Fastify)       │  usuario: dogpanel (sin privilegios)
                                   │ dogpanel-api.service│  sesiones, CSRF, RBAC, auditoría,
                                   └───┬─────────────┬───┘  validación, tareas, programador
              socket Unix peer (sin    │             │  HTTP sobre socket Unix
              contraseña)              │             │  /run/dogpanel/agent.sock (0660 root:dogpanel)
                    ┌──────────────────▼──┐   ┌──────▼──────────────────┐
                    │ PostgreSQL           │   │ Agente                  │  usuario: root
                    │ BD "dogpanel"        │   │ dogpanel-agent.service  │  firma HMAC + anti-replay
                    └──────────────────────┘   │ lista blanca de acciones│  execFile sin shell
                                               └──────┬──────────────────┘
                                                      ▼
                         Nginx vhosts · PHP-FPM · systemd · certbot · useradd/chpasswd
                         MariaDB/PostgreSQL · tar · ufw/firewalld · apt/dnf · journalctl
```

## Principios

1. **Separación de privilegios.** La API, expuesta a la red a través de Nginx, nunca es root. Solo el agente lo es, y no escucha en la red: atiende un socket Unix accesible únicamente por root y el grupo `dogpanel`.
2. **Sin ejecución arbitraria.** El agente expone ~50 acciones con esquemas zod estrictos (`.strict()` rechaza claves desconocidas). No existe ninguna acción tipo "ejecutar comando". Las configuraciones (vhosts, pools, unidades) se **generan** en el agente a partir de datos estructurados validados; nunca se acepta texto de configuración libre.
3. **Defensa en profundidad.** La API valida, el agente vuelve a validar. El ejecutor solo lanza binarios de una lista blanca, resueltos a rutas absolutas del sistema, con `execFile` (sin shell), entorno mínimo y argumentos sin bytes nulos.
4. **Reversibilidad.** Cambios de Nginx/sshd se prueban (`nginx -t`, `sshd -t`) y se revierten si fallan. El instalador respalda (`*.bak-fecha`) todo archivo que modifica. El actualizador hace rollback automático.
5. **Sin dependencias en el servidor.** API y agente se empaquetan con esbuild en archivos `.mjs` únicos: el servidor solo necesita Node.js.

## Monorepo

| Paquete | Responsabilidad |
|---|---|
| `packages/shared` | Fuente única de verdad: validadores (dominios, rutas, identificadores SQL, contraseñas), RBAC, protocolo del agente (acciones + esquemas), generadores de vhost/pool/unidad, parser cron, DTOs |
| `apps/api` | HTTP, autenticación, autorización, persistencia, auditoría, tareas en segundo plano, programador (métricas, backups programados, limpieza) |
| `apps/agent` | Ejecución controlada de operaciones del sistema |
| `apps/web` | Interfaz (React Router, hooks propios, componentes propios, CSS propio) |

`packages/types` de la estructura sugerida se integró en `packages/shared` (los tipos y sus validadores viven juntos para que no diverjan).

## Flujo de una acción (ejemplo: crear un sitio)

1. La SPA envía `POST /api/sites` con cookie de sesión + cabecera `x-csrf-token`.
2. La API: sesión → CSRF → permiso `sites:write` → validación zod → inserta el sitio (`status=pending`).
3. La API firma `{action:"sites.apply", params:{spec}}` con HMAC-SHA256(timestamp.nonce.cuerpo).
4. El agente verifica firma, ventana de 60 s y nonce no repetido; valida `spec`; crea usuario `dp_<slug>`, directorios, pool PHP o unidad systemd, renderiza el vhost, ejecuta `nginx -t` (revierte si falla) y `systemctl reload nginx`.
5. El agente registra la acción en `agent-audit.log` (parámetros sensibles redactados); la API registra en `audit_log` y marca el sitio `active` (o `error` con el mensaje).

## Modo sandbox

Con `DOGPANEL_AGENT_MODE=sandbox` (desarrollo y pruebas):
- Todas las rutas del sistema (`/etc/...`, `/var/www/...`) se reubican bajo `DOGPANEL_SANDBOX_DIR`.
- Los comandos marcados como mutantes (`systemctl reload`, `useradd`, `certbot`, `ufw`…) **no se ejecutan**: se registran y se devuelve `dryRun: true`. La interfaz muestra un aviso permanente.
- Las lecturas (métricas de `/proc`, `systemctl show`, `ss`) y operaciones de archivos/backups dentro del sandbox **sí son reales**.

## Distribución de archivos en producción

| Ruta | Contenido | Permisos |
|---|---|---|
| `/opt/dogpanel/releases/<ver>/` | dist/{api,agent,web}, migraciones, instalador, docs | root, 0755/0644 |
| `/opt/dogpanel/current` | enlace a la versión activa | |
| `/opt/dogpanel/node/` | Node.js privado (solo si el del sistema es < 20.11) | root |
| `/etc/dogpanel/dogpanel.env` | entorno (sin contraseñas) | 0640 root:dogpanel |
| `/etc/dogpanel/agent.key` | secreto HMAC | 0640 root:dogpanel |
| `/etc/dogpanel/tls/` | certificado del panel | dir 0700, clave 0600 |
| `/etc/dogpanel/cron/` | scripts de tareas cron (no editables por los sitios) | 0755 root |
| `/var/lib/dogpanel` | estado de la API | 0750 dogpanel |
| `/var/log/dogpanel` | auditoría del agente, logs de instalación y de cron | 0771 root:dogpanel |
| `/home/<usuario>/dominios/<dominio>/` | dominio: `public_html/ deploy/ process/ app/ logs/ tmp/ acme/ backups/` | raíz root 0755; subdirs del usuario del dominio |
| `/var/www/dogpanel/<slug>` | enlace a la carpeta del dominio | root |
| `/var/backups/dogpanel` | backups | 0700 root |
| `/etc/nginx/conf.d/dogpanel-panel.conf` | servidor HTTPS del panel | |
| `/etc/nginx/conf.d/dogpanel-sites.conf` + `/etc/nginx/dogpanel/sites/` | vhosts de los sitios | |
