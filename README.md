# DOGPANEL

Panel de administración para servidores VPS Linux: sitios web, aplicaciones, Nginx, bases de datos, archivos, SSL, SFTP, backups, cron, logs, seguridad, servicios y software, desde una interfaz web propia, accesible por **HTTPS directamente con la IP del servidor**.

> Estado: **1.0.0, desarrollo completo, pendiente de validación en servidor real.** Todo el código está implementado y probado localmente (ver [Pruebas](#pruebas)). Las acciones privilegiadas del sistema (Nginx, systemd, certbot, useradd, firewall, gestores de paquetes) se han probado en **modo sandbox** y deben validarse en un VPS de laboratorio antes de usarse en producción. Consulte [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md).

## Características

| Módulo | Qué hace |
|---|---|
| Dashboard | CPU, RAM, disco, red (en vivo + historial de 24 h), servicios, alertas, actividad reciente |
| Sitios web | Crear/editar/desactivar/eliminar sitios, document root, vhost Nginx validado con `nginx -t` y revertido si falla |
| Aplicaciones | Node.js y Python (servicio systemd aislado por sitio), PHP/Laravel/WordPress (pool PHP-FPM por sitio), React/SPA, proxy inverso. Instalación de WordPress verificada por checksum |
| Dominios y DNS | Alias y subdominios; zona DNS con exportación en formato BIND |
| SSL | Let's Encrypt (certbot, HTTP-01), renovación, estado y expiración |
| Archivos | Explorador confinado a cada sitio: subir, descargar, editar, renombrar, eliminar, permisos |
| Bases de datos | MariaDB/MySQL y PostgreSQL: bases, usuarios, permisos (todo / solo lectura), estado |
| SFTP | Cuentas enjauladas (chroot) por sitio, sin shell |
| Backups | Archivos + BD, SHA-256, verificación, restauración, programación cron y retención |
| Cron | Tareas por sitio (nunca como root) con historial de ejecuciones y código de salida |
| Logs | Sistema, Nginx, seguridad, servicios, sitios y panel (lista blanca de fuentes) |
| Seguridad | Firewall (ufw/firewalld), puertos en escucha, Fail2ban, auditoría completa |
| Servicios | Estado, inicio/parada/reinicio y diagnóstico de servicios permitidos |
| Software | Detección de versiones e instalación de componentes desde los repositorios oficiales |
| Usuarios | Usuarios del panel con roles (admin / operator / viewer) |
| Cuentas de hosting | Planes con límites, cuentas de cliente con su propio panel de iconos (estilo cPanel), suspensión y cuota de disco. Ver [docs/ACCOUNTS.md](docs/ACCOUNTS.md) |

Interfaz propia en React con CSS escrito a mano (sin frameworks CSS), tema claro/oscuro y diseño responsive.

## Arquitectura en una línea

`Navegador ⇄ Nginx :8443 (TLS) ⇄ API Fastify (127.0.0.1, usuario dogpanel) ⇄ socket Unix + HMAC ⇄ Agente (root, solo acciones permitidas)`

Detalles: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Estructura

```
dogpanel/
├── apps/
│   ├── web/      React + TypeScript + Vite (CSS propio)
│   ├── api/      Fastify + TypeScript + PostgreSQL (sin privilegios)
│   └── agent/    Agente privilegiado con lista blanca de acciones
├── packages/
│   ├── shared/   Validadores, RBAC, protocolo del agente, generador de vhosts, cron, tipos
│   └── config/   tsconfig base
├── database/migrations/   Esquema SQL
├── installer/    install.sh · update.sh · uninstall.sh · lib/ · templates/ · scripts/
├── docs/         Documentación
├── tests/        unit · integration · installer · e2e (Playwright)
└── scripts/      dev.mjs (entorno local) · e2e-server.mjs
```

## Inicio rápido (desarrollo local)

Requisitos: Node.js ≥ 20.11 y pnpm. No hace falta PostgreSQL, Nginx ni root: en desarrollo se usa PGlite (PostgreSQL embebido) y el agente en **modo sandbox**.

```bash
pnpm install
pnpm dev            # agente (sandbox) + API + web → http://127.0.0.1:5173
```

`pnpm dev` crea el usuario `admin` y muestra su contraseña en la consola (o use `DOGPANEL_DEV_ADMIN_PASSWORD` en `.env`). Más detalles: [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md).

## Instalación en un servidor

```bash
# En su equipo:
pnpm release                      # → release/dogpanel-1.0.0.tar.gz (+ .sha256)
scp release/dogpanel-1.0.0.tar.gz* usuario@servidor:

# En el servidor:
sha256sum -c dogpanel-1.0.0.tar.gz.sha256
tar -xzf dogpanel-1.0.0.tar.gz && cd dogpanel-1.0.0
./installer/install.sh --check    # diagnóstico sin cambios
sudo ./installer/install.sh       # instalación interactiva
```

Al terminar: `https://IP_DEL_SERVIDOR:8443`. Guía completa: [docs/INSTALLATION.md](docs/INSTALLATION.md).

## Comandos

| Comando | Descripción |
|---|---|
| `pnpm dev` | Entorno de desarrollo completo |
| `pnpm build` | Compila web, API y agente |
| `pnpm typecheck` / `pnpm lint` | TypeScript estricto / ESLint |
| `pnpm test` | Pruebas unitarias, de integración y del instalador (Vitest) |
| `pnpm test:e2e` | Pruebas de interfaz (Playwright) |
| `pnpm shellcheck` | Sintaxis + ShellCheck de los scripts del instalador |
| `pnpm release` | Paquete instalable en `release/` |

## Pruebas

| Conjunto | Resultado (local) |
|---|---|
| Unitarias (validadores, cron, RBAC, vhosts, protocolo, path traversal, HMAC, scrypt) | 90 ✓ |
| Integración agente (socket real, firma, replay, sandbox, archivos, backups, cron, logs) | 15 ✓ |
| Integración API (auth, CSRF, RBAC, bloqueo, sitios, DNS, archivos, BD, cron, backups, auditoría) | 24 ✓ |
| Instalador (70 aserciones en bash + ShellCheck + `--check`) | 3 ✓ |
| **Total Vitest** | **132 ✓** |
| E2E Playwright (Chromium) | 6 ✓ |

## Documentación

[Arquitectura](docs/ARCHITECTURE.md) · [Desarrollo](docs/DEVELOPMENT.md) · [Configuración y variables](docs/CONFIGURATION.md) · [Instalación en VPS](docs/INSTALLATION.md) · [Actualización](docs/UPDATE.md) · [Desinstalación](docs/UNINSTALL.md) · [Seguridad](docs/SECURITY.md) · [API](docs/API.md) · [Agente](docs/AGENT.md) · [Base de datos](docs/DATABASE.md) · [Compatibilidad](docs/COMPATIBILITY.md) · [Backups y recuperación](docs/BACKUPS.md) · [Guía de administración](docs/ADMIN-GUIDE.md) · [Solución de problemas](docs/TROUBLESHOOTING.md)

## Licencia

MIT — ver [LICENSE](LICENSE).
