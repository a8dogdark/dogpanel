# Desarrollo local

## Requisitos

- Linux o macOS, Node.js ≥ 20.11 (probado con 26.13), pnpm ≥ 10 (probado con 12.23), Git.
- No se necesita PostgreSQL, Nginx, Docker ni privilegios de root.

## Primeros pasos

```bash
pnpm install
cp .env.example .env          # opcional; pnpm dev funciona sin .env
pnpm dev
```

`pnpm dev` (script `scripts/dev.mjs`):
1. Crea `.dev/agent.secret` (secreto HMAC aleatorio, 0600).
2. Crea/actualiza la base de datos PGlite en `.dev/pgdata` y el usuario `admin` (muestra la contraseña generada, o usa `DOGPANEL_DEV_ADMIN_PASSWORD`).
3. Arranca con recarga automática:
   - **agente** en modo sandbox (socket `.dev/run/agent.sock`, sistema de archivos simulado en `.dev/sandbox/`)
   - **API** en `http://127.0.0.1:3100`
   - **web** (Vite) en `http://127.0.0.1:5173` con proxy de `/api` a la API

Abra http://127.0.0.1:5173.

### Arrancar componentes por separado

```bash
pnpm dev:agent     # requiere DOGPANEL_AGENT_MODE=sandbox y DOGPANEL_AGENT_SECRET_FILE en .env
pnpm dev:api
pnpm dev:web
```

### Usar PostgreSQL real en desarrollo

```bash
DATABASE_URL=postgresql://usuario:clave@127.0.0.1:5432/dogpanel_dev pnpm dev
```

## Calidad

```bash
pnpm typecheck        # tsc estricto en los 4 paquetes
pnpm lint             # ESLint + typescript-eslint
pnpm test             # Vitest: unitarias + integración + instalador
pnpm test:e2e         # Playwright (Chromium en .dev/ms-playwright)
pnpm shellcheck       # scripts del instalador
pnpm build            # web (Vite) + API y agente (esbuild)
```

Primera vez con Playwright (descarga Chromium dentro del proyecto, sin tocar el sistema):

```bash
PLAYWRIGHT_BROWSERS_PATH=$PWD/.dev/ms-playwright npx playwright install chromium
```

> TypeScript está fijado en 6.x porque `typescript-eslint` todavía no soporta TypeScript 7.

## Convenciones

- Toda entrada externa se valida con los esquemas de `packages/shared` (la misma regla en web, API y agente).
- Cada ruta de la API declara su nivel de acceso con el helper `router()` (`'public'`, `'authenticated'` o un permiso RBAC). No es posible registrar una ruta sin declararlo.
- Una nueva acción del agente requiere: esquema en `AGENT_ACTIONS` (shared), manejador en `registry.ts` (el tipo obliga a que coincidan) y, si modifica el sistema, `mutating: true` en sus llamadas al ejecutor.
- Los binarios nuevos deben añadirse a `BINARY_ALLOWLIST` del agente.
- Textos de la interfaz en español.

## Generar un paquete de versión

```bash
pnpm release
# release/dogpanel-<versión>.tar.gz  y  .sha256
```

El paquete contiene `dist/{api,agent,web}`, migraciones, instalador y documentación; no incluye `node_modules` ni código fuente TypeScript.

## Estructura de pruebas

| Carpeta | Qué prueba |
|---|---|
| `tests/unit` | Funciones puras: validadores, cron, RBAC, generadores de configuración, protocolo, path traversal, HMAC, hash de contraseñas |
| `tests/integration/agent.test.ts` | Agente real en un socket temporal (modo sandbox) |
| `tests/integration/api.test.ts` | API real (Fastify inject) + PGlite en memoria + agente real |
| `tests/integration/installer.test.ts` | `tests/installer/lib.test.sh`, ShellCheck e `install.sh --check` |
| `tests/e2e` | Interfaz completa en Chromium contra la pila real (`scripts/e2e-server.mjs`) |
