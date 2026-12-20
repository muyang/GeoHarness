// Runs the built app: the API serves the web build on one port, next to this installation's own GeoNodes.
//
//   npm run build && npm start
//
// Unlike `npm run dev` nothing is watched or rebuilt, and nothing here is a development server. Settings come from
// the environment (see docs/deployment.md): API_HOST, API_PORT, GH_PUBLIC_URL, GH_TRUST_PROXY, GH_REGISTRY_KEY …
// The peers of the network (GGPG, GeoKG, case nodes) are separate programs with their own life; they are not started here.
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

const web = path.resolve(process.env.GH_WEB_DIR ?? 'dist');
if (!existsSync(path.join(web, 'index.html'))) {
  console.error(`[start] no web build in ${web}: run "npm run build" first (or point GH_WEB_DIR at one).`);
  process.exit(1);
}
// The registry accepts writes only with this key. Set it yourself to keep it across restarts; else one is made per start.
process.env.GH_REGISTRY_KEY ??= randomBytes(24).toString('base64url');
const env = { ...process.env, GH_WEB_DIR: web, NODE_ENV: process.env.NODE_ENV ?? 'production' };

const procs = new Set();
let stopping = false;
const stop = (code = 0) => {
  if (stopping) return;
  stopping = true;
  for (const p of procs) p.kill('SIGTERM');
  // The API writes its store before it leaves; give it a moment, then go.
  setTimeout(() => process.exit(code), 4000).unref();
};
process.on('SIGINT', () => stop(0));
process.on('SIGTERM', () => stop(0));

// This installation's GeoNodes (registry, compute, data). A node that stops is started again, a few times: one crash
// should not take the site down, and a node that cannot start at all should not be restarted forever.
const py = existsSync('.venv/bin/python') ? '.venv/bin/python' : null;
const starts = [];
function startNodes() {
  const p = spawn(py, ['-m', 'geonode.main'], { stdio: 'inherit', env });
  procs.add(p);
  p.on('exit', (code, sig) => {
    procs.delete(p);
    if (stopping) return;
    const now = Date.now();
    starts.push(now);
    while (starts.length && now - starts[0] > 10 * 60_000) starts.shift();
    if (starts.length > 5) { console.error(`[start] GeoNodes stopped ${starts.length} times in ten minutes (last: ${code ?? sig}); giving up.`); return stop(1); }
    const wait = Math.min(30_000, 1000 * 2 ** (starts.length - 1));
    console.error(`[start] GeoNodes stopped (${code ?? sig}); starting them again in ${wait / 1000} s`);
    setTimeout(() => { if (!stopping) startNodes(); }, wait);
  });
}
if (process.env.GH_NO_NODES === '1') console.log('[start] GH_NO_NODES=1: this installation\'s GeoNodes are not started here.');
else if (py) startNodes();
else console.warn('[start] .venv missing: the GeoNodes are not started (see README → Setup). Runs will fail until they are.');

const api = spawn(path.resolve('node_modules/.bin/tsx'), ['server/index.ts'], { stdio: 'inherit', env });
procs.add(api);
api.on('exit', (code, sig) => {
  procs.delete(api);
  if (!stopping) { console.error(`[start] the API stopped (${code ?? sig})`); stop(code || 1); }
  else if (!procs.size) process.exit(0);
});
console.log(`[start] web build ${web} · http://${process.env.API_HOST ?? '127.0.0.1'}:${process.env.API_PORT ?? 8787}`);
