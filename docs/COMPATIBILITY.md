# Compatibilidad

> **Ninguna combinación está marcada como "verificada" todavía.** El instalador se ha desarrollado y probado en su modo de diagnóstico (`--check`), sus funciones puras (70 pruebas) y ShellCheck, pero **no se ha ejecutado una instalación real** en ninguna distribución. El estado "prevista" significa que el código contempla esa plataforma. Actualice esta tabla tras cada prueba en un servidor real.

## Matriz

| Distribución | Versiones | Arquitecturas | Estado | Notas |
|---|---|---|---|---|
| Ubuntu | 22.04, 24.04, 26.04 | amd64, arm64 | Prevista | `--check` ejecutado en Ubuntu 26.04 amd64 (equipo de desarrollo). Node del sistema: 22.04 → 12.x, 24.04 → 18.x (se descarga Node 22 oficial) |
| Debian | 11, 12, 13 | amd64, arm64, armv7 | Prevista | PostgreSQL 13/15/17. Debian 11/12 tienen Node < 20 → descarga oficial |
| Raspberry Pi OS | 11, 12, 13 (base Debian) | arm64, armv7 | Prevista | Pi Zero/1 (ARMv6) **no soportado**. Recomendado perfil LITE y swap |
| Fedora | ≥ 39 | amd64, arm64 | Prevista, requiere más validación | `postgresql-setup --initdb`, SELinux (booleano y contextos), firewalld, `crond`, usuario web `nginx`, pool PHP en `/etc/php-fpm.d` |
| Otras (Arch, Alpine, RHEL/Rocky/Alma, openSUSE…) | — | — | No soportadas | El instalador se detiene. `--allow-unsupported` permite continuar en derivados de Debian/Fedora bajo su responsabilidad |

| Requisito | Comportamiento si falta |
|---|---|
| systemd | Se detiene (no hay soporte para OpenRC/SysV) |
| apt o dnf | Se detiene |
| Node.js ≥ 20.11 | Descarga Node 22 LTS oficial (x64, arm64, armv7l) verificado por SHA-256 en `/opt/dogpanel/node` |
| Nginx | Lo instala. Si Apache usa el puerto 80, se detiene |
| PostgreSQL | Lo instala. Si existe, lo reutiliza sin cambiar su configuración (requiere ≥ 13 y `local all all peer`) |
| Firewall | ufw/firewalld: añade regla (con permiso). nftables/iptables: solo informa. Ninguno: informa |
| SELinux | Configura booleanos y contextos (Fedora) |
| Disco | No asume SSD: informa el tipo (HDD/SSD) |
| `conf.d` en nginx.conf | Requerido; si no está incluido, se detiene sin modificar `nginx.conf` |
| `Include sshd_config.d` | Requerido solo para SFTP gestionado (Ubuntu ≥ 20.04, Debian ≥ 11, Fedora lo tienen) |

## Arquitectura de detección

`installer/lib/detect.sh` detecta en variables independientes: distribución y familia (`ID`, `ID_LIKE`), Raspberry Pi, arquitectura del espacio de usuario (corrige armhf sobre CPU de 64 bits), CPU, RAM, swap, discos, tipo de disco, virtualización, systemd, gestor de paquetes, puertos ocupados (y por qué proceso), servicios existentes y versiones, firewall, SELinux, IPs privadas/públicas, redes LAN (CIDR), IP del cliente SSH e instalaciones previas. El agente repite la detección en tiempo de ejecución (`apps/agent/src/platform.ts`) para adaptar rutas (pools PHP, servicio SSH, logs de autenticación, usuario web).

## VPS de referencia (InterServer Storage-kvm4.lax1)

- Ubuntu 26.04, ~4 GB RAM → perfil **STANDARD**.
- "2 TB": verifique la naturaleza real con `lsblk -o NAME,SIZE,ROTA,TYPE,MOUNTPOINT` y `cat /sys/block/*/queue/rotational` (1 = HDD). El panel muestra el tipo detectado en `--check`.
- Ya aloja sitios: ejecute primero `--check`. Si usa Apache en el puerto 80 deberá migrarlo a Nginx antes; si ya usa Nginx, DOGPANEL solo añade dos archivos en `conf.d` y valida con `nginx -t`.

## Registro de pruebas reales

| Fecha | Sistema | Arquitectura | Resultado | Observaciones |
|---|---|---|---|---|
| — | — | — | — | Pendiente |
