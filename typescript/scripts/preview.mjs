// Build the web app and serve the build beside a running dev stack, against any API.
//
//   API_PORT=8797 PORT=8198 npm run preview
//
// For checking a production build, or for pointing a browser at a test API with its own store (GH_STORE_FILE …)
// without touching the dev stack: Vite allows one dev server per project, and this is not one.
// The build goes to a temporary folder, not dist/.
import { spawnSync, spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const host = process.env.HOST ?? '127.0.0.1';
const port = process.env.PORT ?? '8198';
const out = mkdtempSync(path.join(tmpdir(), 'geoharness-preview-'));
const vite = path.resolve('node_modules/.bin/vite');

const built = spawnSync(vite, ['build', '--outDir', out, '--emptyOutDir'], { stdio: 'inherit' });
if (built.status !== 0) { rmSync(out, { recursive: true, force: true }); process.exit(built.status ?? 1); }

// vite.config.ts forwards /api and /prototype to API_PORT for the preview server too.
const server = spawn(vite, ['preview', '--outDir', out, '--host', host, '--port', port, '--strictPort'], { stdio: 'inherit' });
const stop = () => server.kill('SIGTERM');
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
server.on('exit', (code) => { rmSync(out, { recursive: true, force: true }); process.exit(code ?? 0); });
