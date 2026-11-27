// Empaqueta la API y su CLI en archivos ESM únicos (sin node_modules en producción).
import { build } from 'esbuild';


const common = {
  absWorkingDir: import.meta.dirname,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  sourcemap: true,
  legalComments: 'none',
  // PGlite solo se usa en desarrollo/pruebas.
  external: ['@electric-sql/pglite', 'pg-native'],
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
};

await build({ ...common, entryPoints: ['src/main.ts'], outfile: 'dist/api.mjs' });
await build({ ...common, entryPoints: ['src/cli.ts'], outfile: 'dist/cli.mjs' });
console.log('api → dist/api.mjs, dist/cli.mjs');
