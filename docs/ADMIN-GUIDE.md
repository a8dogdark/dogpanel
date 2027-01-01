# Guía de administración

## Primer inicio

1. Abra `https://IP:8443`, acepte/importe el certificado (ver INSTALLATION.md) e inicie sesión.
2. **Ajustes**: revise la información del servidor y sus sesiones activas.
3. **Administradores**: dé a cada persona su propia cuenta con los permisos justos. No comparta la cuenta principal.

## Administradores

La cuenta creada al instalar es la **cuenta principal**: tiene todos los permisos, no se puede desactivar ni eliminar desde el panel y es la única que crea, cambia o elimina administradores. Su contraseña se cambia en «Ajustes» (o, como último recurso, con `dogpanel-cli reset-password` en el servidor).

Cada administrador tiene permisos marcados uno a uno; los perfiles solo rellenan las casillas. Un permiso de gestión no incluye el de ver: marque «Ver» para que la sección aparezca. Crear, eliminar, cambiar permisos o contraseñas pide de nuevo la contraseña de la cuenta principal. Desactivar o restablecer la contraseña cierra las sesiones; un cambio de permisos se aplica en la siguiente petición.

«Actividad» muestra quién hizo qué, cuándo, sobre qué y con qué resultado, también los intentos denegados. Se conserva un año y no se puede editar ni borrar desde el panel.
4. **Software**: instale lo que necesitarán sus sitios (PHP-FPM, MariaDB, certbot…).

## Sitios web

| Tipo | Document root | Cómo desplegar |
|---|---|---|
| HTML estático | `public_html` | Suba los archivos a `public_html/` |
| React / SPA | `public_html` | `npm run build` local y suba `dist/` a `public_html/` (las rutas caen en `index.html`) |
| PHP | `public_html` | Suba a `public_html/`; pool PHP-FPM propio |
| Laravel | `public_html/public` | Suba el proyecto a `public_html/`, configure `.env`; tarea cron `php artisan schedule:run` cada minuto |
| WordPress | `public` | "Instalar WordPress" en Aplicaciones + BD MariaDB + usuario con permisos "todos" |
| Node.js | `public_html` | Código en su carpeta de aplicación, escuchar en `127.0.0.1:$PORT`; Aplicaciones → Reiniciar |
| Python | `public_html` | Entorno virtual en `venv/` dentro de la carpeta de la aplicación; comando ej. `venv/bin/gunicorn -b 127.0.0.1:8001 app:app` (use el puerto configurado) |
| Proxy inverso | — | Destino `http://127.0.0.1:PUERTO` de un servicio existente |

Cada dominio vive en `/home/<usuario>/dominios/<dominio>/` (`/var/www/dogpanel/<slug>` es un enlace). Solo se crean las carpetas que el sitio usa; `public_html/` es la única pública:

| Tipo | Carpetas al crear |
|---|---|
| HTML estático, proxy | `public_html`, `logs` |
| React / SPA | `public_html`, `logs` |
| PHP, Laravel, WordPress | `public_html`, `logs`, `tmp` |
| Node.js, Python, ASP.NET | `public_html`, `logs`, `tmp` |

No se crean `app` ni `deploy`: cada usuario crea en «Archivos» las carpetas de sus proyectos, con el nombre que quiera, y las indica en «Carpeta de la aplicación» o en «Compilar y publicar».

`acme` aparece al pedir un certificado, `backups` al exportar una base de datos y `tmp` al compilar o programar una tarea. Las carpetas de dominios anteriores no se borran. Con Apache se crea además `tmp`.

El administrador de archivos se abre en la raíz del dominio. En la raíz se pueden crear carpetas, no subir ni crear archivos (es de `root`, como exige SFTP).

**Editor.** «Editar» (o clic en el nombre) abre archivos de texto UTF-8 de hasta 2 MB; los binarios y otras codificaciones se rechazan. Guarda con el botón o Ctrl+S mediante un temporal que reemplaza al original: conserva permisos y grupo, no guarda sobre archivos de solo lectura y pide confirmación si el archivo cambió en el servidor. «Nuevo archivo» crea uno vacío y lo abre.

**Descompresión.** Sigue en el servidor aunque se cambie de página. Los ZIP muestran porcentaje; los tar, solo actividad. Si el panel se reinicia a medias, hay que repetirla.

### Cuota de almacenamiento y límites de PHP

Son independientes. Los límites de PHP del plan afectan solo a PHP. La cuota de disco (`vacía` = ilimitada) se aplica a las subidas, extracciones y copias del panel, y a las sesiones SFTP: cada usuario SFTP tiene como tamaño máximo de archivo el espacio libre de la cuenta, y si varias escrituras juntas la rebasan se cierran las sesiones que escriben y se borra lo que subieron desde la última comprobación correcta (unas cuatro por segundo). Quien solo lista o borra no se corta. Puede quedar un exceso pequeño: hasta ~1 MB por archivo nuevo con la cuota llena, o archivos que empiecen y terminen entre dos comprobaciones. Lo que escriben las aplicaciones del sitio se controla cada 5 minutos. DOGPANEL no incluye servidor FTP.

Los dominios creados antes de la 1.0.2 siguen en `/var/www/dogpanel/<slug>/` hasta pulsar **Dominios → Trasladar a /home** (cierre antes las sesiones SFTP). La carpeta original se conserva en `/var/www/dogpanel/.anterior/`: bórrela cuando haya comprobado los sitios.

Estados: **Activo**, **Desactivado** (vhost guardado como `.disabled`), **Error** (ver "Último error"; corrija y pulse "Reaplicar configuración").

Eliminar un sitio exige escribir el dominio; por defecto conserva los archivos.

## Dominios y SSL

1. Cree registros DNS (A/AAAA) del dominio y alias hacia la IP pública del servidor.
2. En **SSL**, "Emitir": el certificado cubre el dominio y todos sus alias. Si añade un alias después, pulse "Reemitir".
3. La renovación es automática (temporizador de certbot) y Nginx se recarga tras renovar.

## Bases de datos

Cree la base, cree un usuario (contraseña generada que se muestra **una vez**) y asígnele permisos. Conexión desde las aplicaciones: host `localhost` (MariaDB) o `127.0.0.1` (PostgreSQL), puerto por defecto.

## SFTP

Cree una cuenta por persona. El usuario ve la carpeta de su sitio y puede escribir en `public_html/` y en las carpetas que usted cree. Conexión: `sftp usuario@servidor` (puerto 22). Para bloquear temporalmente: "Bloquear".

## Cron

Expresión de 5 campos (o `@daily`, `@hourly`…). El comando se ejecuta en la carpeta de la aplicación (en su defecto, `app/` si existe o la carpeta del sitio) como el usuario del sitio. "Historial" muestra cada ejecución con su código de salida y salida.

## Monitorización

- Dashboard: métricas cada 10 s, historial de 24 h (muestreo por minuto) y alertas (RAM/disco ≥ 80/90 %, carga alta, servicios habilitados detenidos, certificados a < 14 días, agente desconectado).
- Logs: elija la fuente; "Seguir" actualiza cada 5 s.
- Seguridad → Auditoría: todas las acciones del panel con usuario, IP y resultado.

## Línea de comandos

```bash
sudo dogpanel status | doctor | url | version
sudo dogpanel restart
sudo dogpanel logs api      # o agent
sudo dogpanel reset-password <usuario>
sudo dogpanel create-admin
```

## Buenas prácticas

- Backups programados diarios con retención ≥ 7 y copia externa.
- Restrinja el acceso al panel por IP o VPN.
- Revise la auditoría y los logs de seguridad periódicamente.
- Pruebe actualizaciones primero en un entorno de laboratorio.
