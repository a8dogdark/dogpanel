# Cambios

Cada versión lleva un encabezado `## X.Y.Z - AAAA-MM-DD`, un párrafo de descripción y una lista de cambios.
De aquí salen los metadatos que ve el administrador en el panel (ver [docs/UPDATE.md](docs/UPDATE.md#publicar)).

## 1.0.8 - 2027-01-02

Seguridad con bloqueos administrables, selección múltiple en archivos, limpieza de historiales y reinicio desde el panel.

- Los dominios nuevos traen la página de bienvenida DOGDARK en public_html. No se repone si se borra ni se tocan los existentes.
- Administrador de archivos: botones solo con icono y descripción, selección múltiple (copiar, mover, descargar, eliminar), sin arrastrar y soltar ni accesos deploy.
- PHP: 1 GB de subida y POST por defecto; los planes nuevos admiten 1 GB y los existentes conservan su límite.
- Seguridad: lista de IP bloqueadas con servicio, motivo e historial, desbloqueo, lista de confianza y cuentas bloqueadas.
- Las solicitudes web claramente maliciosas se redirigen (302) y bloquean la IP desde la primera.
- Corregido: la protección de Fail2ban del inicio de sesión del panel no llegaba a bloquear.
- La cuenta se bloquea al cuarto intento fallido seguido.
- Limpieza de auditoría, tareas y logs; rotación de logs también para sitios en /home.
- Botón «Reiniciar servidor» con seguimiento hasta que vuelve.
- Versiones del panel cada hora y actualizaciones del sistema cada día, con aviso naranja en el menú.
- Compatibilidad comprobada en x86_64 con instalación real en AlmaLinux 8, 9 y 10, Debian 13 y Ubuntu 24.04, y actualización desde la 1.0.7 en AlmaLinux 10. En ARM64 se ejecutan las pruebas automáticas y el paquete, no una instalación completa.

## 1.0.7 - 2027-01-01

Varios administradores, cada uno con sus credenciales y sus permisos.

- Nueva sección «Administradores» (sustituye a «Usuarios»): crear, editar, activar, desactivar, restablecer contraseñas y eliminar.
- La cuenta de administración que ya existía pasa a ser la cuenta principal, sin cambiar su usuario, contraseña ni doble factor. Está protegida y es la única que gestiona administradores.
- Permisos individuales por módulos y perfiles de partida (completo, soporte, técnico, solo lectura), comprobados por la API en cada operación.
- Los usuarios con los antiguos roles del personal pasan a ser administradores con los permisos equivalentes.
- Registro de actividad por administrador, incluidas las operaciones rechazadas y las que fallan.

## 1.0.6 - 2027-01-01

Editor de archivos, creación de archivos nuevos y avance visible al descomprimir.

- Las barras de subida desaparecen cuando el servidor confirma cada archivo; solo se ven las transferencias en curso y los errores.
- La descompresión se ejecuta en segundo plano y muestra su avance (porcentaje en ZIP, indicador de actividad en tar), el resultado o el error.
- Editor integrado con numeración de líneas y resaltado de sintaxis. Guarda de forma atómica, conserva los permisos y avisa si el archivo cambió en el servidor.
- «Nuevo archivo» crea archivos vacíos sin pisar los existentes y los abre en el editor.

## 1.0.5 - 2027-01-01

Los sitios nuevos ya no crean las carpetas app ni deploy: el usuario elige los nombres de sus proyectos.

- Al crear un dominio no se crean automáticamente `app/` ni `deploy/`. Las carpetas de sitios existentes no cambian.
- Node.js, Python y ASP.NET se ejecutan desde la carpeta que indique el usuario, con el nombre que quiera.
- «Compilar y publicar» admite cualquier carpeta del sitio.
- Los sitios Laravel nuevos usan `public_html/public` como carpeta pública.

## 1.0.4 - 2027-01-01

Subidas limitadas por la cuota del plan y no por un tope fijo, carpetas mínimas por sitio y confirmación al actualizar.

- Subida de archivos por fragmentos, sin tope fijo: el límite es el espacio libre de la cuota del plan y del disco. Se reanuda y muestra el progreso de cada archivo.
- Las subidas, extracciones y copias simultáneas apartan su espacio y no pueden superar la cuota.
- Durante las sesiones SFTP se aplica la cuota del plan.
- Los ZIP se miden antes de extraerlos (admite ZIP64); descargar archivos grandes ya no tiene tope.
- El administrador de archivos se abre en la raíz del sitio y recuerda la carpeta al recargar.
- Cada sitio nuevo crea solo las carpetas que usa; no se borra ninguna existente.
- Al actualizar desde el panel se confirma que la versión nueva quedó instalada.
- Los límites de PHP de los planes no cambian.

## 1.0.3 - 2027-01-01

Al crear un sitio solo se ofrece lo que permite el plan y está instalado en el servidor.

- El cliente elige tecnología, versión y servidor web (Nginx o Apache) desde «Sitios web» y «Dominios».
- «Dominios» permite también Node.js, Python y ASP.NET.
- Al crear un sitio se puede pedir una base de datos y un certificado SSL.
- La API rechaza tecnologías y versiones que no estén en el plan o no estén instaladas.
- Sin usuarios no se puede crear un sitio, y el panel lo explica.

## 1.0.2 - 2026-12-31

Cada usuario administra sus propios dominios, con sus archivos en su carpeta personal.

- Crear una cuenta ya no crea dominios. Todo dominio nuevo exige elegir su usuario propietario.
- Clases de dominio: «Nuevo dominio», «Subdominio» o «Alias».
- Archivos en `/home/<usuario>/dominios/<dominio>/` con `public_html/`, `deploy/` y `process/`.
- Los dominios existentes se trasladan con el botón «Trasladar a /home» de «Dominios».
- Los archivos grandes se suben y descargan por tramos, sin cargarlos enteros en memoria.
- Compilar e instalar dependencias dispone de al menos 1 GB, salvo que el plan fije otro límite (en equipos de 2 GB fallaba).
- Administrador de archivos: descompresión de ZIP validada, sobrescribir u omitir, detalle del resultado y progreso de subida.
- React desde `deploy/` con «Compilar y publicar» (en «Aplicaciones», también para dominios estáticos); aplicaciones Node ejecutables desde `deploy/<proyecto>`.

## 1.0.1 - 2026-12-31

Identifica como versión nueva los cambios publicados después de la 1.0.0.

- Integraciones de ASP.NET Core y Cloudflare.

## 1.0.0 - 2026-12-30

Primera versión con instalador de un solo archivo y actualización desde el panel.

- Instalación con tres comandos y limpieza de los archivos temporales.
- Sección «Actualizar DOGPANEL» para administradores, con respaldo y recuperación automática.
- Recuperación también tras `kill -9` o corte de energía.
- Actualizar nunca amplía desde dónde se puede entrar al panel.
