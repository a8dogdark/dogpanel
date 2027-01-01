# Compatibilidad

> Probado con instalación real en máquinas virtuales (VirtualBox, x86_64) el 2026-12-25: Debian 13, Ubuntu 24.04, AlmaLinux 8.10, 9.9 y 10.3. La 1.0.2 se instaló además en AlmaLinux 9.9 y 10.3 **aarch64 emulado** (ver el registro). **Raspberry Pi OS, hardware ARM real, armv7, Fedora y el resto de versiones no se han probado.** Antes de producción, pruebe en un laboratorio igual a su servidor.

## Matriz

| Distribución | Versiones | Arquitecturas | Estado | Notas |
|---|---|---|---|---|
| Ubuntu | 22.04 o superior (22.04, 24.04, 24.10, 25.04, 25.10, 26.04…) | amd64, arm64, armv7 | **24.04 amd64 probado**; resto previstas | Node del sistema: 22.04 → 12.x, 24.04 → 18.x (se descarga Node 22 oficial) |
| Debian | 11 o superior (11, 12, 13…) | amd64, arm64, armv7 | **13 amd64 probado**; resto previstas | PostgreSQL 13/15/17. Debian 11/12 tienen Node < 20 → descarga oficial |
| Raspberry Pi OS | 11, 12, 13 (base Debian) | arm64, armv7 | Prevista | Pi Zero/1 (ARMv6) **no soportado**. Ver «Raspberry Pi» más abajo |
| Fedora | ≥ 39 | amd64, arm64 | Prevista, requiere más validación | `postgresql-setup --initdb`, SELinux (booleano y contextos), firewalld, `crond`, usuario web `nginx`, pool PHP en `/etc/php-fpm.d` |
| AlmaLinux | 8, 9, 10 | x86_64, aarch64 | **8.10, 9.9 y 10.3 x86_64 probados; 9.9 y 10.3 aarch64 emulado** (SELinux *enforcing*) | Ver [INSTALLATION.md](INSTALLATION.md#almalinux).  |
| Otras (Arch, Alpine, RHEL/Rocky, openSUSE…) | — | — | No soportadas | El instalador se detiene. `--allow-unsupported` permite continuar en derivados de Debian/Fedora bajo su responsabilidad |

| Requisito | Comportamiento si falta |
|---|---|
| systemd | Se detiene (no hay soporte para OpenRC/SysV) |
| apt o dnf | Se detiene |
| Node.js ≥ 20.11 | Descarga Node 22 LTS oficial (x64, arm64, armv7l) verificado por SHA-256 en `/opt/dogpanel/node` |
| Nginx | Lo instala. Si Apache usa el puerto 80, se detiene |
| PostgreSQL | Lo instala. Si existe, lo reutiliza sin cambiar su configuración (requiere ≥ 13 y `local all all peer`) |
| Firewall | ufw/firewalld: añade regla (con permiso). nftables/iptables: solo informa. Ninguno: informa |
| SELinux | Configura booleanos y contextos (AlmaLinux, Fedora) |
| Disco | No asume SSD: informa el tipo (HDD/SSD) |
| `conf.d` en nginx.conf | Requerido; si no está incluido, se detiene sin modificar `nginx.conf` |
| `Include sshd_config.d` | Requerido para SFTP; en AlmaLinux 8 el instalador lo añade |

## Arquitectura de detección

`installer/lib/detect.sh` detecta en variables independientes: distribución y familia (`ID`, `ID_LIKE`), Raspberry Pi, arquitectura del espacio de usuario (corrige armhf sobre CPU de 64 bits), CPU, RAM, swap, discos, tipo de disco, virtualización, systemd, gestor de paquetes, puertos ocupados (y por qué proceso), servicios existentes y versiones, firewall, SELinux, IPs privadas/públicas, redes LAN (CIDR), IP del cliente SSH e instalaciones previas. El agente repite la detección en tiempo de ejecución (`apps/agent/src/platform.ts`) para adaptar rutas (pools PHP, servicio SSH, logs de autenticación, usuario web).

## VPS de referencia (InterServer Storage-kvm4.lax1)

- Ubuntu 26.04, ~4 GB RAM → perfil **STANDARD**.
- "2 TB": verifique la naturaleza real con `lsblk -o NAME,SIZE,ROTA,TYPE,MOUNTPOINT` y `cat /sys/block/*/queue/rotational` (1 = HDD). El panel muestra el tipo detectado en `--check`.
- Ya aloja sitios: ejecute primero `--check`. Si usa Apache en el puerto 80 deberá migrarlo a Nginx antes; si ya usa Nginx, DOGPANEL solo añade dos archivos en `conf.d` y valida con `nginx -t`.

## .NET 8 y .NET 10

Desde **Software** se instalan por separado «.NET 8» y «.NET 10» (`dotnet-sdk-X.0` y `aspnetcore-runtime-X.0`): en AlmaLinux desde AppStream, en Ubuntu desde su propio archivo y en Debian desde el repositorio oficial de Microsoft, que el panel añade. En Raspberry Pi OS y otras distribuciones solo se detectan.

### Sitios ASP.NET

Tipo de sitio «ASP.NET (.NET)»: publique la aplicación (`dotnet publish -c Release`, dependiente del framework), súbala a `app/`, elija la versión de .NET y use el comando `dotnet MiApp.dll`. El panel crea una unidad systemd propia que escucha en `127.0.0.1` y Nginx hace de proxy. El panel no compila en el servidor y Apache no se ofrece para este tipo. Los planes no incluyen ASP.NET hasta que el administrador activa la función.

## Registro de pruebas reales

| Fecha | Sistema (VM x86_64) | Resultado | Observaciones |
|---|---|---|---|
| 2026-12-25 | AlmaLinux 9.9 | Instalación limpia con todos los componentes, 125 comprobaciones entre dos clientes, reinicio | SELinux *enforcing* |
| 2026-12-25 | Debian 13, **2 GB de RAM** | Instalación limpia con todos los componentes, 125 comprobaciones | Perfil LITE, ~730 MB en reposo |
| 2026-12-25 | Ubuntu 24.04.5 | Actualización desde la versión anterior con datos, 125 comprobaciones, reinicio | |
| 2026-12-25 | AlmaLinux 8.10 | 125 comprobaciones, reinicio | SELinux *enforcing*, `/proc` con `hidepid=2` |
| 2026-12-25 | AlmaLinux 10.3 | 125 comprobaciones, reinicio | SELinux *enforcing* |

**1.0.3 en x86_64** (01-01-2027): AlmaLinux 9.9 con SELinux *enforcing*, actualización desde la 1.0.2 publicada; PHP 8.2 con Apache, Node.js 24, Python 3.9, .NET 8 y 10 y sitio estático.

**1.0.2 en aarch64 emulado** (31-12-2026; QEMU, CPU Cortex-A72, sin hardware real): instalación limpia de AlmaLinux 9.9 (4 GB, compilando desde el código) y 10.3 (2 GB, perfil LITE, desde el paquete), SELinux *enforcing*; cuentas, dominios, subdominios, archivos y ZIP desde el navegador, PHP 8.3, React, Node.js, WordPress, cron, SFTP, aislamiento entre cuentas y reinicio.

No probado: hardware Raspberry Pi, Debian 11 (Debian 12 solo instalador y actualizador, ver abajo), Ubuntu 22.04/26.04, Fedora, Let's Encrypt real, entrega de correo y DNS en internet.

**Instalador y actualizador de un solo archivo** (30-12-2026), en máquinas virtuales x86_64 con Ubuntu 24.04, Debian 12 y AlmaLinux 9.9 (SELinux en modo estricto), con GitHub simulado dentro de cada máquina: instalación nueva con los tres comandos, actualización desde el panel, fallos de hash, descarga, contenido, migración, servicios, Nginx y salud con recuperación, `kill -9` y reinicio en seco a mitad de una migración, autorizaciones simultáneas, permisos de operador y reejecución de `install.sh`. No se ha probado contra GitHub real ni en ARM.

**No probado en máquina real:** certificados de Let's Encrypt (sin dominio público), Raspberry Pi y hardware ARM.

## Raspberry Pi (4 y 5, de 2 a 8 GB)

Previsto para **AlmaLinux 9 y 10** (aarch64), **Raspberry Pi OS** (Debian 12/13) y **Ubuntu Server 22.04 o superior** en arm64. **Ninguno se ha probado en una Raspberry Pi real.**

| RAM de la Pi | Perfil automático | Notas |
|---|---|---|
| 2 GB | LITE | Se crea 2 GB de **swap temporal** solo mientras se compila y se elimina después |
| 4 GB | STANDARD | |
| 8 GB | PERFORMANCE | |

- **Compilar en una Pi es lento** (10-15 minutos con 2 GB). Lo más rápido es instalar el paquete ya compilado de GitHub Releases (`dogpanel-X.Y.Z.tar.gz`, se descomprime y se ejecuta su `installer/install.sh`); los tres comandos del README compilan el código de `main`.
- Con poca memoria se compila **un módulo cada vez** y con el heap acotado; tres compilaciones simultáneas agotan 2 GB.
- En un Ubuntu recién instalado, `unattended-upgrades` bloquea apt unos minutos: el instalador espera a que termine.
- Las tarjetas SD son lentas: el instalador espera hasta 60 s al agente y 2 min a la API en el primer arranque. Un SSD por USB mejora mucho la experiencia.
- Sin batería, una Pi puede arrancar con la hora equivocada y fallar apt y HTTPS: el instalador lo detecta e intenta sincronizar la hora.
- En algunos kernels de Raspberry el control de memoria de cgroups está desactivado; entonces systemd ignora `MemoryMax=` (no es un error, solo no se limita la memoria de cada servicio).
- **Pi Zero y Pi 1 (ARMv6)** no tienen Node.js ≥ 20 oficial: no soportadas. Pi 3 (1 GB) cumple el mínimo de 900 MB pero no se ha probado.

## Contenedores y VPS virtualizados (modo compatible)

Si systemd no puede crear espacios de nombres (algunos contenedores Docker/LXC y VPS OpenVZ), los servicios fallan con `status=226/NAMESPACE`. El instalador lo detecta, desactiva **solo** el aislamiento de sistema de archivos de systemd (`ProtectSystem`, `PrivateTmp`, etc., mediante un *drop-in* `10-compat.conf`), lo avisa y reintenta. Se conservan el usuario sin privilegios, `NoNewPrivileges`, los límites de memoria y los filtros de sockets y llamadas. Queda anotado como `DP_COMPAT_MODE="1"` en `/etc/dogpanel/install.conf`. En un servidor o Raspberry Pi normal no se activa.
