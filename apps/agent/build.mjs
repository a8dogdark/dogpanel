// Empaqueta el agente en un único archivo ESM (sin node_modules en producción).
import { build } from 'esbuild';


await build({
  entryPoints: ['src/main.ts'],
  outfile: 'dist/agent.mjs',
  absWorkingDir: import.meta.dirname,
  bundle: true,
  platform: 'node',
  target: 'node20',
  format: 'esm',
  sourcemap: true,
  legalComments: 'none',
  banner: { js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" },
});
console.log('agent → dist/agent.mjs');
