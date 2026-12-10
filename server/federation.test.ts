import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { createServer } from 'node:http';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Federation (Phase 4): a GeoNode that does not share this host's files takes part in a chain. It is started
 * isolated (GEONODE_ISOLATED=1, its own folder): it can only get inputs through the links the run sends, and
 * the run must fetch its results back. Long calls run as node jobs and are long-polled.
 */
for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_PROFILE', 'DASHSCOPE_API_KEY', 'QWEN_API_KEY', 'OPENAI_API_KEY']) delete process.env[k];
const { serveBlob } = await import('./blob.ts');
const { parseTaskRules } = await import('./planner/taskparse.ts');
const { planTask } = await import('./planner/loop.ts');
const { executePlan } = await import('./executor.ts');
const { geonexus } = await import('./sdk/geonexus.ts');
const { state } = await import('./store.ts');

const registry = process.env.GH_REGISTRY_URL ?? 'http://127.0.0.1:8790';
const nodesUp = await fetch(`${registry}/nodes`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false);
const live = { skip: nodesUp ? false : `GeoNodes not running at ${registry} (start: npm run nodes)`, timeout: 300_000 };
const refresh = () => (geonexus as unknown as { refresh(): Promise<void> }).refresh();
const Q = 'Which Wuhan districts have high population density but low bus coverage? Top 3';

async function plan() {
  const task = parseTaskRules(Q);
  const was = state.settings.planning.fallbacks;
  state.settings.planning.fallbacks = false;
  try { return { task, plan: (await planTask(task)).plan! }; } finally { state.settings.planning.fallbacks = was; }
}
const values = (run: Awaited<ReturnType<typeof executePlan>>) => Object.fromEntries(run.evidence.flatMap((e) => Object.entries(e.outputs).map(([p, o]) => [`${e.stepId}.${p}`, ((o.geojson as { features?: { properties: { value?: number } }[] } | undefined)?.features ?? []).map((f) => f.properties.value)])));

test('a GeoNode that shares no files with this host runs part of a chain', live, async (t) => {
  // The links a node fetches inputs from: served here, as the API does at /api/blob/.
  const blob = createServer((req, res) => (req.url?.startsWith('/api/blob/') ? serveBlob(req, res, req.url.slice(10)) : void res.writeHead(404).end()));
  await new Promise<void>((r) => blob.listen(0, '127.0.0.1', r));
  process.env.GH_PUBLIC_URL = `http://127.0.0.1:${(blob.address() as { port: number }).port}`;
  const work = mkdtempSync(join(tmpdir(), 'gh-node2-'));
  const port = 18794 + Math.floor(Math.random() * 100);
  let node: ChildProcess | undefined;
  t.after(() => { node?.kill('SIGTERM'); blob.close(); delete process.env.GH_NODE_ROUTE; delete process.env.GH_NODE_WAIT_S; rmSync(work, { recursive: true, force: true }); });
  node = spawn(join(process.cwd(), '.venv/bin/python'), ['-m', 'geonode.remote'], {
    cwd: process.cwd(), env: { ...process.env, GEONODE_ISOLATED: '1', GH_REMOTE_WORKDIR: work, GH_REMOTE_PORT: String(port), GH_REMOTE_NAME: 'gh-compute-iso' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let log = '';
  node.stderr!.on('data', (d) => { log += d; });
  await new Promise<void>((ok, fail) => {
    const tm = setTimeout(() => fail(new Error(`isolated node did not start:\n${log.slice(-800)}`)), 120_000);
    node!.stdout!.on('data', (d) => { if (String(d).includes('REMOTE NODE READY')) { clearTimeout(tm); ok(); } });
    node!.on('exit', (c) => { clearTimeout(tm); fail(new Error(`isolated node exited ${c}:\n${log.slice(-800)}`)); });
  });
  await refresh();

  const { task, plan: p } = await plan();
  const local = await executePlan(p, task, {}, { cache: false });
  assert.equal(local.status, 'succeeded', JSON.stringify(local.evidence.map((e) => [e.stepId, e.status, e.error])));

  // Every compute step goes to the isolated node, and calls longer than 0.2 s run as jobs on it.
  process.env.GH_NODE_ROUTE = `gh-compute-01=http://127.0.0.1:${port}`;
  process.env.GH_NODE_WAIT_S = '0.2';
  const remote = await executePlan(p, task, {}, { cache: false });
  assert.equal(remote.status, 'succeeded', JSON.stringify(remote.evidence.map((e) => [e.stepId, e.status, e.error])));
  const computed = remote.evidence.filter((e) => e.nodeId === 'gh-compute-iso');
  assert.ok(computed.length >= 5, `compute steps on the isolated node: ${remote.evidence.map((e) => `${e.stepId}@${e.nodeId}`).join(' ')}`);
  // Its results came back as files in the run folder (it keeps its own), and later steps read them.
  assert.ok(computed.some((e) => e.checks.some((c) => c.name === 'transfer')), 'results fetched back from the node');
  for (const e of computed) for (const o of Object.values(e.outputs)) if (o.file) assert.ok(existsSync(join(process.cwd(), 'data', decodeURIComponent(o.file.slice('/api/files/'.length)))), `local copy of ${o.file}`);
  // It fetched its inputs through the links: nothing of this host's was read in place.
  assert.ok(readdirSync(join(work, 'inbox')).length >= 3, 'inputs downloaded into the node inbox');
  // Long calls ran as jobs and were collected by polling.
  assert.ok(remote.evidence.some((e) => e.checks.some((c) => c.name === 'job')), 'at least one call ran as a node job');
  if (process.env.GH_TEST_VERBOSE) for (const e of computed) console.log(e.stepId, e.nodeId, e.checks.filter((c) => ['job', 'transfer'].includes(c.name)).map((c) => c.detail).join(' | '));
  // Same numbers as on the local node.
  assert.deepEqual(values(remote), values(local));
});
