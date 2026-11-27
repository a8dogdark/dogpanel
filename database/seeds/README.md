# Datos iniciales

DOGPANEL no incluye datos de ejemplo ni credenciales predeterminadas.

- **Producción**: el instalador crea el primer administrador de forma interactiva
  (`dogpanel-cli create-admin`, contraseña por stdin, hash scrypt).
- **Desarrollo**: `pnpm db:seed` (o `pnpm dev`) crea el usuario `admin` con la contraseña de
  `DOGPANEL_DEV_ADMIN_PASSWORD` o una aleatoria que se muestra en la consola. Está bloqueado
  cuando `NODE_ENV=production`.
