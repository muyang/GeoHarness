// Runs the GeoNexus registry + GeoNodes (Python, GeoNexus-SDK 1.2.0), the API
// (the Rust server by default; GH_SERVER=ts keeps the TypeScript reference
// server) and the Vite dev server together.
import { spawn, spawnSync } from 'node:child_process';
import { resolve } from 'node:path';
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
// The API: the Rust server (supported baseline) unless GH_SERVER=ts. The Rust
// server reads its catalogue peers from GH_PEERS; include the local GeoNodes so
// the marketplace and the executor see the same cards as the TypeScript server.
const USE_TS = process.env.GH_SERVER === 'ts';
const API_HOST = process.env.API_HOST ?? '127.0.0.1';
const API_PORT = process.env.API_PORT ?? '8787';
const REGISTRY_PORT = process.env.GH_REGISTRY_PORT ?? '8790';
if (!USE_TS) {
  const cargo = existsSync(`${homedir()}/.cargo/bin/cargo`) ? `${homedir()}/.cargo/bin/cargo` : 'cargo';
  const sdk = '/Volumes/mac/Library/Developer/CommandLineTools/SDKs/MacOSX15.5.sdk';
  const wrapper = ['.rust-toolchain/ld-wrapper.sh', '../.rust-toolchain/ld-wrapper.sh']
    .map((candidate) => resolve(candidate))
    .find((candidate) => existsSync(candidate));
  const buildEnv = { ...process.env };
  if (wrapper && existsSync(sdk)) {
    buildEnv.RUSTFLAGS = `-C linker=${wrapper} -C link-arg=-syslibroot -C link-arg=${sdk} -C link-arg=-platform_version -C link-arg=macos -C link-arg=10.12 -C link-arg=15.5`;
  }
  console.log('[dev] building the Rust server...');
  const build = spawnSync(cargo, ['build', '--manifest-path', 'rust/Cargo.toml', '-p', 'gh-server'], { stdio: 'inherit', env: buildEnv });
  if (build.error || build.status !== 0) {
    console.error('[dev] Rust build failed (install cargo, or set GH_SERVER=ts for the TypeScript reference server)');
    for (const p of procs) p.kill('SIGTERM');
    process.exit(1);
  }
  if (py) {
    for (let i = 0; i < 40; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${REGISTRY_PORT}/health`, { signal: AbortSignal.timeout(1000) });
        if (r.ok) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 500));
    }
  }
  const peers = process.env.GH_PEERS ?? [
    'gh-data-01=http://127.0.0.1:8791',
    'gh-compute-01=http://127.0.0.1:8792',
    `oge=${process.env.OGE_BRIDGE_URL ?? 'http://127.0.0.1:8793'}`,
    `ggpg=${process.env.GGPG_NODE_URL ?? 'http://100.83.183.86:9861'}`,
    `geokg=${process.env.GEOKG_NODE_URL ?? 'http://100.83.183.86:9871'}`,
  ].join(',');
  const api = spawn('rust/target/debug/geoharness', [], {
    stdio: 'inherit',
    env: {
      ...buildEnv,
      PORT: String(API_PORT),
      HOST: API_HOST,
      GH_REGISTRY_URL: process.env.GH_REGISTRY_URL ?? `http://127.0.0.1:${REGISTRY_PORT}`,
      GH_PUBLIC_URL: process.env.GH_PUBLIC_URL ?? `http://${API_HOST}:${API_PORT}`,
      GH_STORE: process.env.GH_STORE ?? './data/store.json',
      GH_PEERS: peers,
    },
  });
  procs.push(api);
} else {
  procs.push(spawn('npx', ['tsx', 'watch', '--clear-screen=false', 'server/index.ts'], { stdio: 'inherit' }));
}
procs.push(spawn('npx', ['vite'], { stdio: 'inherit' }));

const stop = () => { for (const p of procs) p.kill('SIGTERM'); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const p of procs.filter((x) => x !== nodes)) p.on('exit', (code) => { if (code) { console.error(`child exited with ${code}`); stop(); } });
