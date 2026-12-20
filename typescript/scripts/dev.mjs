// Runs the GeoNexus registry + GeoNodes (Python, GeoNexus-SDK 1.2.0), the API (restarts on change)
// and the Vite dev server (hot module replacement) together.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, watch } from 'node:fs';
import { homedir } from 'node:os';
import { randomBytes } from 'node:crypto';

// The registry accepts writes (card submission, review decisions) only with this key; the API and
// the nodes get it from the environment. A fresh key per start unless one is configured.
process.env.GH_REGISTRY_KEY ??= randomBytes(24).toString('base64url');

const py = existsSync('.venv/bin/python') ? '.venv/bin/python' : null;
const procs = [];
const restarting = new Set();

// GeoNodes: restarted when geonode/*.py changes (the registry persists to data/registry.json).
let nodes = null;
function startNodes() {
  nodes = spawn(py, ['-m', 'geonode.main'], { stdio: 'inherit' });
  procs.push(nodes);
  nodes.on('exit', (code, sig) => {
    procs.splice(procs.indexOf(nodes), 1);
    if (restarting.has('nodes')) { restarting.delete('nodes'); startNodes(); }
    else if (code) { console.error(`[dev] GeoNodes exited with ${code ?? sig}`); stop(); }
  });
}
if (py) {
  startNodes();
  let t;
  watch('geonode', (_, f) => {
    if (!f?.endsWith('.py')) return;
    clearTimeout(t);
    t = setTimeout(() => { console.log(`[dev] ${f} changed → restarting GeoNodes`); restarting.add('nodes'); nodes.kill('SIGTERM'); }, 300);
  });
} else console.warn('[dev] .venv missing: GeoNodes not started (see README → Setup). Runs will fail until they are.');

// The ENSO crop-risk case node runs from its own folder; start it if it is not already up.
const NINO_DIR = process.env.NINO_DIR ?? '/Users/mu/repos/nino';
const NINO_URL = process.env.NINO_NODE_URL ?? 'http://100.83.183.86:9851';
const ninoKey = `${homedir()}/.config/geonexus/nino-crop-risk.key`;
fetch(`${NINO_URL}/health`, { signal: AbortSignal.timeout(2000) }).then(
  () => console.log(`[dev] nino-crop-risk already running at ${NINO_URL}`),
  () => {
    const dir = `${NINO_DIR}/revision/geonode`;
    if (!existsSync(`${dir}/.venv/bin/python`) || !existsSync(ninoKey)) return console.warn(`[dev] nino-crop-risk not running and cannot be started (${dir}/.venv or ${ninoKey} missing)`);
    const host = new URL(NINO_URL).hostname;
    const p = spawn('.venv/bin/python', ['scripts/start_node.py', '--host', host], { cwd: dir, stdio: 'inherit', env: { ...process.env, GEONEXUS_NODE_API_KEY: readFileSync(ninoKey, 'utf8').trim() } });
    procs.push(p);
    console.log(`[dev] started nino-crop-risk at ${NINO_URL}`);
  },
);
// GGPGNode (global public goods) also runs from its own folder.
const GGPG_DIR = process.env.GGPG_DIR ?? '/Users/mu/Repos/GGPGNode';
const GGPG_URL = process.env.GGPG_NODE_URL ?? 'http://100.83.183.86:9861';
const ggpgKey = `${homedir()}/.config/geonexus/ggpg.key`;
fetch(`${GGPG_URL}/health`, { signal: AbortSignal.timeout(2000) }).then(
  () => console.log(`[dev] ggpg already running at ${GGPG_URL}`),
  () => {
    if (!existsSync(`${GGPG_DIR}/.venv/bin/python`) || !existsSync(ggpgKey)) return console.warn(`[dev] ggpg not running and cannot be started (${GGPG_DIR}/.venv or ${ggpgKey} missing)`);
    const u = new URL(GGPG_URL);
    const p = spawn('.venv/bin/python', ['-m', 'ggpg'], { cwd: GGPG_DIR, stdio: 'inherit', env: { ...process.env, GGPG_HOST: u.hostname, GGPG_PORT: u.port || '9861' } });
    procs.push(p);
    console.log(`[dev] started ggpg at ${GGPG_URL}`);
  },
);
// GeoKG (github.com/muyang/GeoKG) as a GeoNode: the ~125k geo-entities of the knowledge base, from its own folder.
const GEOKG_DIR = process.env.GEOKG_DIR ?? '/Users/mu/Repos/GeoKG';
const GEOKG_URL = process.env.GEOKG_NODE_URL ?? 'http://100.83.183.86:9871';
const geokgKey = `${homedir()}/.config/geonexus/geokg.key`;
fetch(`${GEOKG_URL}/health`, { signal: AbortSignal.timeout(2000) }).then(
  () => console.log(`[dev] geokg already running at ${GEOKG_URL}`),
  () => {
    if (!existsSync(`${GEOKG_DIR}/.venv/bin/python`) || !existsSync(geokgKey)) return console.warn(`[dev] geokg not running and cannot be started (${GEOKG_DIR}/.venv or ${geokgKey} missing)`);
    const u = new URL(GEOKG_URL);
    const p = spawn('.venv/bin/python', ['-m', 'geokg.node'], { cwd: GEOKG_DIR, stdio: 'inherit', env: { ...process.env, GEOKG_HOST: u.hostname, GEOKG_PORT: u.port || '9871' } });
    procs.push(p);
    console.log(`[dev] started geokg at ${GEOKG_URL}`);
  },
);
procs.push(spawn('npx', ['tsx', 'watch', '--clear-screen=false', 'server/index.ts'], { stdio: 'inherit' }));
procs.push(spawn('npx', ['vite'], { stdio: 'inherit' }));

const stop = () => { for (const p of procs) p.kill('SIGTERM'); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const p of procs.filter((x) => x !== nodes)) p.on('exit', (code) => { if (code) { console.error(`child exited with ${code}`); stop(); } });
