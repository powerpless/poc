// Desktop build: Electron main + preload, and the hub bundled into one ESM file that the app runs itself
// (Electron's Node, ELECTRON_RUN_AS_NODE). `--web` also builds the web UI the embedded hub serves.
import { build } from 'esbuild';
import { execSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');

if (process.argv.includes('--web')) execSync('npm run build -w @agent-hub/web', { cwd: root, stdio: 'inherit', shell: true });

await build({ entryPoints: [join(here, 'src/main.ts')], bundle: true, platform: 'node', format: 'cjs', target: 'node22', external: ['electron'], outfile: join(here, 'dist/main.cjs'), logLevel: 'warning' });
await build({ entryPoints: [join(here, 'src/preload.ts')], bundle: true, platform: 'node', format: 'cjs', external: ['electron'], outfile: join(here, 'dist/preload.cjs'), logLevel: 'warning' });
// The hub uses top-level await → ESM; CommonJS dependencies inside get a real `require`.
await build({
  entryPoints: [join(root, 'apps/hub/src/index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: ['bufferutil', 'utf-8-validate'],
  banner: { js: "import { createRequire as __agentHubRequire } from 'node:module'; const require = __agentHubRequire(import.meta.url);" },
  outfile: join(here, 'dist/hub.mjs'),
  logLevel: 'warning',
});
console.log('desktop build: dist/main.cjs, dist/preload.cjs, dist/hub.mjs');
