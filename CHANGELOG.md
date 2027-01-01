# Cambios

Cada versión lleva un encabezado `## X.Y.Z - AAAA-MM-DD`, un párrafo de descripción y una lista de cambios.
De aquí salen los metadatos que ve el administrador en el panel (ver [docs/UPDATE.md](docs/UPDATE.md#publicar)).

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
