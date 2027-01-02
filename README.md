# DOGPANEL

Panel de administración para servidores VPS Linux: sitios web, aplicaciones, Nginx, bases de datos, archivos, SSL, SFTP, backups, cron, logs, seguridad, servicios y software, desde una interfaz web propia, accesible por **HTTPS directamente con la IP del servidor**.

> Estado: **1.0.8**. El código de la 1.0.8 se instaló en AlmaLinux 8.10, 9.9 y 10.3, Debian 13 y Ubuntu 24.04; con el paquete ya publicado se probaron la instalación limpia y la actualización desde el panel 1.0.7 en AlmaLinux 9.9, todo en x86_64. La actualización desde la 1.0.3 se probó en AlmaLinux 9.9 (SELinux *enforcing*) y Debian 13, y la instalación limpia en AlmaLinux 10.3 y Ubuntu 24.04, todo en x86_64. La instalación completa de la 1.0.2 se probó en AlmaLinux 9 y 10 **aarch64 emulado** (procesador Cortex-A72, el de la Raspberry Pi 4); y la de la 1.0.3, en AlmaLinux 9 x86_64. Las versiones anteriores se probaron en x86_64 con Debian 13, Ubuntu 24.04 y AlmaLinux 8, 9 y 10. **No** probado en hardware Raspberry Pi, ni en un servidor público (Let's Encrypt y la entrega de correo en internet). Cubre las funciones habituales de un hosting, pero **no es equivalente a cPanel**. Uso y límites: [docs/HOSTING.md](docs/HOSTING.md).

## Características

| Módulo | Qué hace |
|---|---|
| Dashboard | CPU, RAM, disco, red (en vivo + historial de 24 h), servicios, alertas, actividad reciente |
| Sitios web | Crear/editar/desactivar/eliminar sitios, Nginx o Apache por sitio, versión de PHP y ajustes por sitio, registros. Configuración validada y revertida si falla |
| Aplicaciones | Node.js (versión por sitio) y Python (servicio systemd aislado), PHP/Laravel/WordPress (PHP-FPM propio por sitio), React/SPA, proxy inverso |
| Dominios y DNS | Cada usuario registra sus dominios, subdominios y alias (`/home/<usuario>/dominios/<dominio>/`); zonas DNS por cliente, publicadas con BIND si se instala |
| Correo (opcional) | Buzones por dominio con cuota, IMAP/SMTP, antispam y DKIM (Postfix, Dovecot, Rspamd) |
| SSL | Let's Encrypt (certbot, HTTP-01), renovación, certificados propios, estado y expiración |
| Archivos | Explorador confinado a cada dominio, desde su raíz: subida por fragmentos limitada solo por la cuota del plan y el disco, descargar, crear y editar archivos con resaltado de sintaxis, copiar, mover, renombrar, eliminar, permisos y descompresión de ZIP con avance visible |
| Bases de datos | PostgreSQL y MariaDB/MySQL: bases, usuarios, permisos, importar y exportar; phpMyAdmin y Adminer opcionales |
| SFTP | Cuentas enjauladas (chroot) por sitio, sin shell |
| Backups | Archivos + BD, SHA-256, verificación, restauración, programación cron y retención |
| Cron | Tareas por sitio (nunca como root) con historial de ejecuciones y código de salida |
| Logs | Sistema, Nginx, seguridad, servicios, sitios y panel (lista blanca de fuentes) |
| Seguridad | Firewall (ufw/firewalld), puertos en escucha, Fail2ban, auditoría completa |
| Servicios | Estado, inicio/parada/reinicio y diagnóstico de servicios permitidos |
| Software | Detección de versiones e instalación de componentes desde los repositorios oficiales |
| Administradores | Cuenta principal y administradores con permisos individuales, perfiles y registro de actividad |
| Cuentas de hosting | Planes con límites de CPU, memoria, disco, tráfico y cantidades; funciones y versiones por plan; panel propio del cliente. Ver [docs/HOSTING.md](docs/HOSTING.md) |

Interfaz propia en React con CSS escrito a mano (sin frameworks CSS), tema claro/oscuro y diseño responsive.

## Arquitectura en una línea

`Visitante ⇄ Nginx :80/:443 (web pública)` · `Navegador ⇄ Nginx :8443 (TLS) ⇄ API Fastify (127.0.0.1, usuario dogpanel) ⇄ socket Unix + HMAC ⇄ Agente (root, solo acciones permitidas)`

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
├── installer/    install.sh · update.sh · self-update.sh · uninstall.sh · lib/ · templates/ · scripts/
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

## Instalación

**Sistemas compatibles:** Ubuntu (22.04 o posterior), Debian (11 o posterior) y AlmaLinux (8, 9 y 10), con systemd.

**Requisitos:** un servidor con acceso a Internet, acceso como `root` y `curl`. Al menos 1 GB de RAM (recomendado 2 GB).

**Los tres comandos se ejecutan como usuario `root`** (entre en el servidor como `root`, o pase a `root` con `su -` o `sudo -i`):

**Paso 1. Descargar el instalador:**

```bash
curl -fL https://raw.githubusercontent.com/a8dogdark/dogpanel/main/installer/install.sh -o install.sh
```

**Paso 2. Dar permisos de ejecución:**

```bash
chmod +x install.sh
```

**Paso 3. Ejecutar el instalador:**

```bash
bash install.sh
```

No hay que preparar nada antes. El instalador:

- detecta la distribución y la arquitectura (y se detiene con el motivo si no son compatibles);
- instala las dependencias, descarga el código completo, lo descomprime y lo compila;
- prepara la base de datos, configura los servicios y comprueba que el panel responde;
- al terminar, **también si falla**, borra `install.sh`, la descarga, la carpeta extraída y los temporales de compilación. No toca la instalación, sus datos ni los respaldos; el registro queda en `/var/log/dogpanel/install.log`.

Durante la instalación pregunta el usuario y la contraseña del administrador. Al terminar: `https://IP_DEL_SERVIDOR:8443`.

### Instalación nueva y actualización

Un servidor ya instalado se actualiza desde el propio panel, en **Actualizar DOGPANEL** (solo administradores): avisa de las versiones nuevas y la instala cuando usted la autoriza. Ver [docs/UPDATE.md](docs/UPDATE.md).

También sirven los tres comandos anteriores: si DOGPANEL ya está instalado, el instalador **actualiza** en lugar de instalar desde cero. Antes de cambiar nada respalda el programa, la configuración y la base de datos en `/var/backups/dogpanel/panel-upgrade-…`, y si algo falla recupera la versión anterior.

Se conservan la base de datos, usuarios y clientes, planes y permisos, sitios, dominios, aplicaciones ASP.NET, Node.js y Python, versiones de runtimes instaladas, configuración, secretos, certificados, servicios, configuración de Nginx y Apache y los archivos de los usuarios.

### Si el instalador informa un error

1. Lea el mensaje: indica el paso y el motivo. El registro completo está en `/var/log/dogpanel/install.log`.
2. Corrija la causa (conexión a Internet, espacio en disco, hora del sistema, puerto ocupado).
3. Vuelva a ejecutar los tres comandos (el instalador se habrá borrado); continúa de forma segura.

Si era una actualización, el mensaje indica dónde quedó el respaldo (ver [docs/UPDATE.md](docs/UPDATE.md)). Guía completa: [docs/INSTALLATION.md](docs/INSTALLATION.md).

Con `firewalld` activo, el instalador abre el puerto del panel y, si publica la web pública, también `http` y `https`.

## ASP.NET (.NET 8 y .NET 10)

1. Instale «.NET 8» o «.NET 10» en **Software**.
2. Publique su aplicación en su equipo: `dotnet publish -c Release`. **DOGPANEL no compila aplicaciones: ejecuta el resultado publicado.**
3. Cree un sitio «ASP.NET (.NET)», suba el contenido publicado a la carpeta de la aplicación (la que usted elija) y use el comando `dotnet MiApp.dll`.

Los planes de clientes **no incluyen ASP.NET** hasta que el administrador lo marca en **Planes**.

## Cloudflare (opcional)

El administrador conecta su API Token en **Ajustes → Integraciones → Cloudflare**; cada propietario puede conectar el suyo por sitio en **Dominios → Cloudflare** si su plan incluye «Cloudflare propio». El token solo necesita el permiso `Zone → Zone → Read`, se guarda cifrado y no se vuelve a mostrar. DOGPANEL **no modifica** registros DNS, nameservers ni el proxy de Cloudflare.

## Componentes opcionales

El instalador base no incluye Apache, MariaDB, phpMyAdmin, DNS ni correo. Se añaden con `sudo dogpanel component add <apache|mariadb|dbadmin|dns|mail>` o al instalar con `--components`. Memoria necesaria y requisitos externos en [docs/HOSTING.md](docs/HOSTING.md).

## Web pública (puertos 80 y 443)

Además del panel, el instalador publica en `http://IP_DEL_SERVIDOR` (y en cualquier nombre que apunte al servidor y no sea un sitio alojado) una página que presenta DOGPANEL y sus planes. Igual en todas las distribuciones; para no publicarla: `--no-public-site`.

- El panel sigue en `https://IP_DEL_SERVIDOR:8443`; la web pública no expone el inicio de sesión ni la API de administración.
- Los planes aparecen cuando el administrador activa el registro y marca planes como públicos (**Planes**). Mientras tanto se muestra la presentación.
- El registro y el pago se hacen siempre por HTTPS (443, con el certificado del panel; sustitúyalo por uno de una CA para evitar el aviso del navegador).
- En un servidor ya instalado: descargue el instalador como arriba y ejecute `bash install.sh --public-site`.

## Comandos

| Comando | Descripción |
|---|---|
| `pnpm dev` | Entorno de desarrollo completo |
| `pnpm build` | Compila web, API y agente |
| `pnpm typecheck` / `pnpm lint` | TypeScript estricto / ESLint |
| `pnpm test` | Pruebas unitarias, de integración y del instalador (Vitest) |
| `pnpm test:e2e` | Pruebas de interfaz (Playwright) |
| `pnpm shellcheck` | Sintaxis + ShellCheck de los scripts del instalador |
| `pnpm release` | Paquete instalable y sus metadatos en `release/` |
| `pnpm release:publish` | Anuncia la versión cuando el paquete ya está en GitHub ([UPDATE.md](docs/UPDATE.md#publicar)) |

## Pruebas

| Conjunto | Resultado (2026-12-25) |
|---|---|
| Vitest (unitarias, integración, dos clientes, instalador) | 212 ✓ |
| Funciones del instalador en bash (+ ShellCheck) | 134 ✓ |
| E2E Playwright (Chromium) | 6 ✓ |
| Máquinas virtuales: Debian 13, Ubuntu 24.04, AlmaLinux 8/9/10 | 64 comprobaciones entre dos clientes en cada una ✓ |

## Documentación

[Hosting de clientes](docs/HOSTING.md) · [Arquitectura](docs/ARCHITECTURE.md) · [Desarrollo](docs/DEVELOPMENT.md) · [Configuración y variables](docs/CONFIGURATION.md) · [Instalación en VPS](docs/INSTALLATION.md) · [Actualización](docs/UPDATE.md) · [Desinstalación](docs/UNINSTALL.md) · [Seguridad](docs/SECURITY.md) · [API](docs/API.md) · [Agente](docs/AGENT.md) · [Base de datos](docs/DATABASE.md) · [Compatibilidad](docs/COMPATIBILITY.md) · [Backups y recuperación](docs/BACKUPS.md) · [Guía de administración](docs/ADMIN-GUIDE.md) · [Solución de problemas](docs/TROUBLESHOOTING.md)

## Licencia

MIT — ver [LICENSE](LICENSE).
