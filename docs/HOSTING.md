# Hosting de clientes: uso, componentes y límites

## Puesta en marcha

1. Instale el panel (ver [INSTALLATION.md](INSTALLATION.md)).
2. Añada lo que necesite (también desde **Software** en el panel):

   ```bash
   sudo dogpanel component list
   sudo dogpanel component add mariadb     # y/o apache, dbadmin, dns, mail
   # o durante la instalación:
   sudo bash installer/install.sh --components apache,mariadb,dbadmin,dns,mail
   ```

3. **Planes** → cree un plan (límites, funciones y versiones de PHP).
4. **Cuentas** → cree el cliente con su plan y dominio.
5. El cliente entra en `https://IP:8443` con su usuario.

## Estados del software

La pantalla **Software** se calcula en cada consulta (paquetes, programas, unidades systemd, validadores de configuración y una petición real al servicio):

| Estado | Significado |
|---|---|
| No instalado | No están el paquete ni el programa del servidor (un cliente `mariadb` o `psql` suelto no cuenta) |
| Instalado | Presente y sin servicio propio permanente (herramientas; PHP y Apache arrancan con cada sitio) |
| Instalado, detenido / y funcionando | Según systemd; «funcionando» exige además que responda |
| Instalación incompleta | Falta una pieza, un paquete quedó a medias o falta la configuración de DOGPANEL. Use «Completar instalación» (PHP adicional: vuelva a instalar esa versión) |
| Error de configuración | Falla `nginx -t`, `php-fpm -t`, `sshd -t`, `named-checkconf`, `postconf`, `doveconf` o `apache` |
| Servicio fallido | systemd lo marca fallido o está activo pero no responde |
| No aplicable | No corresponde a esta distribución |

Desinstalar desde el panel **no** está implementado: hágalo con `apt-get remove` / `dnf remove`; el panel lo refleja en la siguiente consulta. Iniciar, detener y reiniciar están en **Servicios**.

## Consola de instalación

Toda instalación (componentes, versiones de PHP y Node.js, dependencias de aplicaciones y WordPress) abre una consola en directo con la salida real de APT/DNF, las órdenes ejecutadas, las etapas y el resultado. Solo APT da porcentajes; en el resto la barra es indeterminada. Cerrarla no cancela nada: mientras dure, queda un aviso abajo a la derecha, y después está en **Tareas → Historial de instalaciones**.

- Dos instalaciones que usen APT/DNF van por turnos; la segunda muestra «En espera».
- Si falla, se indican el mensaje, el código de salida, el paquete (cuando el gestor lo nombra) y qué paquetes quedaron instalados a medias.
- Los registros se guardan en `/var/lib/dogpanel/operations` (solo root; se conservan los 500 últimos). Las contraseñas conocidas se ocultan.
- Un cliente solo ve las instalaciones que él inició.
- Si se reinicia la API, la instalación continúa y la tarea se recupera. Si se reinicia el **agente**, se pierde el seguimiento y la tarea queda como fallida: compruebe el estado en **Software**.

## Qué hace el cliente sin el administrador

| Tarea | Dónde |
|---|---|
| Crear sitios (estático, PHP, WordPress, Laravel, React, Node.js, Python) | Sitios web |
| Elegir versión de PHP y ajustar `memory_limit`, subida, tiempo, zona horaria | Sitios web → sitio → PHP |
| Elegir Nginx o Apache (con `.htaccess`) por sitio | Sitios web → Configuración |
| Elegir versión de Node.js, instalar dependencias, variables en el `.env` de la carpeta de la aplicación, iniciar y detener | Sitios web / Aplicaciones |
| Ver accesos y errores (Nginx, PHP, Apache, aplicación) | Sitios web → Registros |
| Certificado Let's Encrypt o propio, forzar HTTPS | SSL / TLS |
| Bases de datos, usuarios, importar y exportar `.sql` / `.sql.gz`, phpMyAdmin y Adminer | Bases de datos |
| Archivos, SFTP, copias de seguridad y restauración, cron | Sus secciones |
| Registros DNS de sus dominios | Dominios y DNS |
| Buzones y registros MX/SPF/DKIM/DMARC | Correo |

## Componentes y memoria

El instalador base incluye el panel, Nginx, PostgreSQL y SFTP. **PHP no viene incluido:** instálelo desde **Software** (versión del sistema, o una adicional en «Versiones de PHP y Node.js»). Lo demás tampoco se instala ni arranca si no se pide.

En AlmaLinux, `php-fpm` exige el paquete `httpd-filesystem` (crea carpetas y el usuario `apache`). No es el servidor Apache: `httpd` no se instala.

| Componente | RAM mínima del equipo | RAM adicional aproximada | Puertos |
|---|---|---|---|
| Base | 1 GB | — | 22, 80, 443, 8443 |
| `apache` | 1 GB | ~30 MB por sitio que lo use | interno |
| `mariadb` | 2 GB | 150-300 MB | interno |
| `dbadmin` | 1 GB | ~40 MB (solo mientras se usa) | 8444 |
| `dns` | 1 GB | ~50 MB | 53 |
| `mail` | 2 GB | 300-400 MB | 25, 587, 143, 993 |

`component add` se niega si el equipo no llega al mínimo (`--force` para asumirlo).

### Raspberry Pi / 2 GB

Base + pocos sitios PHP o estáticos es lo razonable. Evite activar a la vez correo, MariaDB y varias aplicaciones Node.js/Python, y ponga en los planes `ramMb` y «memoria por aplicación». Añada swap. **No se ha probado en hardware Raspberry Pi** (sí en aarch64 emulado).

### NAS / 16 GB

Admite todos los componentes. Aun así, asigne memoria y CPU por plan: sin ellos una cuenta puede usar todo el equipo.

## Límites de un plan y cómo se aplican

| Límite | Mecanismo |
|---|---|
| CPU y memoria de la cuenta | cgroups de systemd (`dogpanel-a….slice`): PHP, aplicaciones, Apache, cron e instalación de dependencias |
| Procesos | `TasksMax` de la cuenta |
| Sitios, subdominios, bases, SFTP, cron, copias, aplicaciones, buzones | API, con bloqueo por cuenta (también ante peticiones simultáneas) |
| Disco | Cuota real si el sistema de archivos tiene `quota` activada; si no, al superarla los sitios pasan a solo lectura y se cierra SFTP (se revisa cada 5 minutos) |
| Tráfico mensual | Se mide de los registros de Nginx; al superarlo los sitios responden 509 |
| Funciones y versiones de PHP | API |

El SFTP, las operaciones del gestor de archivos y el correo **no** cuentan para CPU/RAM de la cuenta. El tráfico de SFTP y correo no se contabiliza.

## PHP por defecto

1 GB de subida (`upload_max_filesize`), `post_max_size` igual más 8 MB, `memory_limit` 256 MB y 300 s de ejecución y de entrada. Rigen el menor entre el valor, el plan y el máximo del servidor.

## Aislamiento

- Un usuario Linux por sitio; PHP-FPM, Apache, cron y aplicaciones se ejecutan con él.
- Cada puerto interno de aplicación (10000-29999) solo admite a Nginx y a su dueño (nftables, `inet dogpanel`), y una unidad no puede escuchar en un puerto ajeno.
- Los importes de SQL se ejecutan con un usuario limitado a esa base, sin intérprete de órdenes y sin red exterior.
- Procesos ajenos ocultos (`ProtectProc=invisible`; en AlmaLinux 8, `/proc` con `hidepid=2`).

## DNS

`component add dns` instala BIND solo como autoritativo. Para que internet use las zonas hay que **registrar los servidores de nombres en el registrador** (variables `DNS_NS` y `SERVER_IP` al instalar) y tener IP pública fija. Con un solo servidor no hay DNS secundario.

## Correo

`component add mail` (con `MAIL_HOSTNAME=mail.su-dominio`). Para que se entregue en internet necesita, fuera del panel: IP pública con el puerto 25 saliente abierto (muchos proveedores domésticos y de nube lo bloquean), registro inverso (PTR), MX/SPF/DKIM/DMARC publicados y un certificado válido para el nombre del servidor de correo (sustituya el del panel). No incluye webmail.
