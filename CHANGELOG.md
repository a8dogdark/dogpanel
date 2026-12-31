# Cambios

Cada versión lleva un encabezado `## X.Y.Z - AAAA-MM-DD`, un párrafo de descripción y una lista de cambios.
De aquí salen los metadatos que ve el administrador en el panel (ver [docs/UPDATE.md](docs/UPDATE.md#publicar)).

## 1.0.0 - 2026-12-30

Primera versión con instalador de un solo archivo y actualización desde el panel.

- Instalación con tres comandos y limpieza de los archivos temporales.
- Sección «Actualizar DOGPANEL» para administradores, con respaldo y recuperación automática.
- Recuperación también tras `kill -9` o corte de energía.
- Actualizar nunca amplía desde dónde se puede entrar al panel.
