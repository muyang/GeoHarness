#!/usr/bin/env node
/**
 * Movement control, end to end through the public API with a real local workspace node. Nothing is mocked.
 *
 *   A person keeps a clinic list on their own computer and asks for clinics per 100,000 people by district in Kigali.
 *
 *   stay, node cannot compute   the run is refused before anything moves
 *   ask,  node cannot compute   the run waits for the owner; a one-run approval lets the file go to the compute node,
 *                               is recorded in the evidence, and is spent afterwards
 *   stay, node computes         the count runs on the person's computer; the file is never read out; only the counts
 *                               per district leave; the report says what moved, why, and what did not
 *   the file itself as result   it is kept on the node (no map, no download) unless the owner brings it back
 *   the node on its own         refuses a raw read of a file that stays, whoever asks with its key
 *
 *   node scripts/movement-scenario.mjs --api http://127.0.0.1:8787 [--out <dir>] [--python <path>]
 *
 * It registers one throw-away user (random password, never printed) and one project, and leaves them in place.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const API = String(arg('api', 'http://127.0.0.1:8787')).replace(/\/$/, '');
const OUT = resolve(String(arg('out', 'data/scenarios')));
const STAMP = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '').slice(2);
const PY = String(arg('python', existsSync('.venv/bin/python') ? '.venv/bin/python' : 'python3'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const record = { scenario: 'movement-control', api: API, startedAt: new Date().toISOString(), checks: [], runs: [] };
const stage = (name) => console.log(`\n── ${name}`);
function check(name, ok, detail = '') {
  record.checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 400) });
  console.log(`  ${ok ? '✔' : '✖'} ${name}${detail ? ` — ${String(detail).slice(0, 220)}` : ''}`);
  return !!ok;
}
let cookie = '', project = '';
async function call(path, body, method) {
  const r = await fetch(`${API}/api${path}`, { method: method ?? (body !== undefined ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', cookie, ...(project ? { 'x-gh-project': project } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
  const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
  const text = await r.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
  if (!r.ok) throw Object.assign(new Error(typeof json === 'object' ? json.error ?? text : text), { status: r.status });
  return json;
}
const refused = async (path, body, method) => { try { await call(path, body, method); return { status: 200, message: 'allowed' }; } catch (e) { return { status: e.status, message: e.message }; } };
async function runPlan(plan, task, label) {
  const { job } = await call('/runs', { plan, task, async: true, cache: false });
  for (let i = 0; i < 240; i++) {
    const j = (await call(`/jobs/${job.id}`)).job;
    if (j.status !== 'running' && j.status !== 'queued') {
      const run = j.items[0]?.runId ? (await call(`/runs/${j.items[0].runId}`)).run : null;
      if (run?.failure === 'contract_incompatible') console.log(`  (${label}: the plan does not pass the contracts: ${(await call('/plan/validate', { plan, task })).issues.filter((i) => i.severity === 'error').map((i) => i.message).join('; ').slice(0, 300)})`);
      record.runs.push({ label, run: run?.id, status: run?.status, steps: (run?.evidence ?? []).map((e) => ({ step: e.stepId, card: e.cardId, node: e.nodeId, status: e.status, movement: e.movement })) });
      return run;
    }
    await sleep(1500);
  }
  throw new Error(`${label}: the job did not finish`);
}
const checksOf = (run, name) => (run?.evidence ?? []).flatMap((e) => e.checks).filter((c) => c.name === name || c.name.startsWith(`${name}:`));

let node = null, nodeLog = '';
function startNode(folder, ws, token, port, compute) {
  // The connect token goes to the node on its command line, as the app's own connect command does; it is not logged.
  node = spawn(PY, ['geonode/local.py', 'serve', folder, ...(token ? ['--geoharness', API, '--workspace', ws, '--token', token] : []), '--port', String(port), '--host', '127.0.0.1', ...(compute ? [] : ['--no-compute'])], { env: { ...process.env, GH_LOCAL_HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  node.stdout.on('data', (d) => (nodeLog += d)); node.stderr.on('data', (d) => (nodeLog += d));
}
const stopNode = () => new Promise((r) => { if (!node) return r(); node.once('exit', r); node.kill(); node = null; });

try {
  stage('1 · A person, a project, and a clinic list on their own computer');
  const name = `mover-${STAMP}`;
  await call('/auth/register', { name, password: randomUUID() });
  const proj = await call('/projects', { name: `Movement control · ${STAMP}` });
  project = proj.id ?? proj.project?.id;
  const folder = join(OUT, `mv-${STAMP}`);
  mkdirSync(join(folder, 'data'), { recursive: true });
  const parsed = await call('/tasks/parse', { utterance: 'hospitals per 100,000 people by district in Kigali', lang: 'en' });
  // A hundred clinics (made up for the test: a file nobody else has). The file has to cover the area asked for, as
  // any data card must, so four sit at its corners; the rest are in the middle, inside the districts.
  const [W, S, E, N] = parsed.task.area.value.bbox;
  const at = (fx, fy) => [W + (E - W) * fx, S + (N - S) * fy];
  const pts = [at(0, 0), at(1, 0), at(1, 1), at(0, 1), ...Array.from({ length: 96 }, (_, i) => at(0.42 + 0.014 * (i % 12), 0.46 + 0.018 * Math.floor(i / 12)))];
  writeFileSync(join(folder, 'data', 'my-clinics.geojson'), JSON.stringify({ type: 'FeatureCollection', features: pts.map(([x, y], i) => ({ type: 'Feature', properties: { name: `Clinic ${i + 1}`, beds: 10 + i }, geometry: { type: 'Point', coordinates: [x, y] } })) }));
  const made = await call(`/projects/${project}/workspaces`, { kind: 'local', name: `clinics-${STAMP}` });
  const ws = made.workspace;
  const port = 8940 + Math.floor(Math.random() * 40);
  startNode(folder, ws.id, made.token, port, false);
  const mine = async () => (await call(`/projects/${project}/workspaces`)).workspaces.find((w) => w.id === ws.id);
  let w = null;
  for (let i = 0; i < 40 && !(w?.node?.online && w.resources?.length); i++) { await sleep(1500); w = await mine(); }
  check('the node is connected, without operators (--no-compute)', w?.node?.online && w.computes === false, w?.node?.online ? w.node.id : nodeLog.replace(/ghw_\w+/g, 'ghw_…').slice(-300));
  const res = w?.resources?.[0];
  check('the file was described on the node (100 points), not read out', res?.features === 100 && res.geometry === 'point', JSON.stringify({ features: res?.features, geometry: res?.geometry, policy: res?.policy }));
  check('a new file stays on its computer by default', res?.policy === 'stay');
  await call(`/workspaces/${ws.id}/concepts`, { resource: res.id, concept: 'facility.hospital' }, 'PUT');
  w = await mine();
  const cardId = w.resources[0].cardId;
  check('the file is a private data card', !!cardId, cardId);
  const setPolicy = async (policy) => { await call(`/workspaces/${ws.id}/movement`, { resource: res.id, policy }, 'PUT'); };

  const planned = await call('/plan', { task: parsed.task });
  const task = parsed.task, plan = structuredClone(planned.plan);
  const count = plan.steps.find((s) => s.cardId === 'gc:operator/point-count');
  count.inputs.points = `card:${cardId}`;
  plan.id = `${plan.id}.mv${STAMP}`;
  const local = w.node.id;

  stage('2 · The file stays and its node cannot compute: nothing moves, nothing runs');
  let c = await call('/movement/check', { plan, task });
  check('the check says the run is blocked, before anything starts', c.ok === false && c.needs.some((n) => n.kind === 'data' && n.status === 'blocked' && n.cardId === cardId), c.needs.map((n) => `${n.status}: ${n.from} → ${n.to} (${n.why})`).join('; '));
  let run = await runPlan(plan, task, 'stay, no compute');
  check('the run is refused with the reason', run?.status === 'failed' && checksOf(run, 'movement').some((x) => !x.ok), run?.evidence.find((e) => e.error)?.error);
  check('…and the file was not read', !checksOf(run, 'read').some((x) => x.name === `read:${cardId}`));
  check('an approval cannot override "stays"', (await refused('/movement/grants', { cardId, to: 'gh-compute-01', scope: 'once' })).status === 409);

  stage('3 · The owner is asked first: one approved run, recorded and then spent');
  await setPolicy('ask');
  c = await call('/movement/check', { plan, task });
  const need = c.needs.find((n) => n.kind === 'data');
  check('the check names the move and who may approve it', need?.status === 'ask' && need.mine === true && need.from === local && need.to === 'gh-compute-01', need ? `${need.from} → ${need.to}` : JSON.stringify(c.needs));
  run = await runPlan(plan, task, 'ask, not approved');
  check('without the approval the run is refused', run?.status === 'failed' && /approval/.test(run.evidence.find((e) => e.error)?.error ?? ''));
  const g = (await call('/movement/grants', { cardId, to: need.to, scope: 'once' })).grant;
  check('the owner approves this run only', g?.active && g.scope === 'once', g?.id);
  check('the check is clear now', (await call('/movement/check', { plan, task })).ok === true);
  await sleep(23_000); // the node learns the new policy with its next heartbeat
  run = await runPlan(plan, task, 'ask, approved once');
  const granted = checksOf(run, 'movement.granted')[0];
  check('the run works on the usual compute node', run?.status === 'succeeded' && !run.evidence.some((e) => e.replacedBy) && run.evidence.find((e) => e.cardId === 'gc:operator/point-count')?.nodeId === 'gh-compute-01', run?.evidence.map((e) => `${e.stepId}@${e.nodeId}:${e.status}`).join(' '));
  check('…and the evidence names the approval', !!granted && granted.detail.includes(g.id), granted?.detail);
  check('the approval is spent after one run', (await call('/movement/check', { plan, task })).ok === false && (await call('/movement/grants')).grants.find((x) => x.id === g.id)?.active === false);

  stage('4 · Compute comes to the data: the count runs on the person\'s own computer');
  await stopNode();
  startNode(folder, null, null, port, true); // the folder remembers its workspace and token
  for (let i = 0; i < 40 && !(w?.node?.online && w.computes); i++) { await sleep(1500); w = await mine(); }
  check('the node is back with the operators', w?.computes === true, nodeLog.split('\n').filter((l) => /operators/.test(l)).at(-1)?.replace(/^.*workspace /, '') ?? '');
  await setPolicy('stay');
  await sleep(23_000);
  c = await call('/movement/check', { plan, task });
  const placed = c.steps.find((s) => s.moved);
  check('the check places the count on the node that holds the file', c.ok === true && placed?.node === local && placed.planned === 'gh-compute-01' && c.needs.length === 0, placed ? `${placed.step}: ${placed.planned} → ${placed.node}` : JSON.stringify(c.steps));
  check('…and the file is in no move at all', !c.moves.some((m) => m.cardId === cardId), c.moves.filter((m) => m.to === local).map((m) => `${m.label}: ${m.from} → ${m.to}`).join('; '));
  run = await runPlan(plan, task, 'stay, compute on the node');
  const ev = run?.evidence.find((e) => e.cardId === 'gc:operator/point-count');
  check('the run succeeded, with no fallback to other data', run?.status === 'succeeded' && !run.evidence.some((e) => e.replacedBy), run?.evidence.map((e) => `${e.stepId}@${e.nodeId}:${e.status}`).join(' ') + (run?.evidence.find((e) => e.error) ? ` — ${run.evidence.find((e) => e.error).error}` : ''));
  check('the count ran on the person\'s computer', ev?.nodeId === local && ev.movement?.planned === 'gh-compute-01', checksOf(run, 'movement.placed')[0]?.detail);
  const read = checksOf(run, 'read').find((x) => x.name === `read:${cardId}`);
  check('the file was read in place and did not leave', !!read?.ok && /did not leave/.test(read.detail), read?.detail);
  check('only the counts per district came back, and the rest ran on the platform', run?.evidence.filter((e) => e.cardId !== 'gc:operator/point-count' && e.status === 'ok').every((e) => e.nodeId === 'gh-compute-01') && !ev?.movement?.kept);
  const rep = await call(`/runs/${run.id}/report?format=json`);
  check('the report lists each move with its policy and reason', rep.report.flows.length > 0 && rep.report.flows.every((f) => f.basis?.length), rep.report.flows.map((f) => `${f.from} → ${f.to} [${f.basis}]`).join('; '));
  check('…the counts as a summary of data that stayed', rep.report.flows.some((f) => f.from === local && f.basis.includes('summary')));
  check('…and what did not move', rep.report.inPlace?.[0]?.node === local && /Did not move/.test(rep.markdown), rep.markdown.split('\n').find((l) => /Did not move/.test(l)));

  stage('5 · The file itself as a result: kept on the node unless the owner brings it back');
  const p2 = await call('/tasks/parse', { utterance: 'hospitals in Kigali', lang: 'en' });
  const task2 = p2.task, shown = structuredClone((await call('/plan', { task: task2 })).plan);
  let fm = shown.steps.find((x) => x.cardId === 'gc:operator/feature-map');
  if (!fm) {
    // The point of this stage is what happens to a file returned as the result;
    // it must not depend on a model selecting the feature map. The rules plan
    // for "hospitals in Kigali" counts them, so when no feature map is offered
    // use the same operator directly.
    shown.steps = [{ id: 's1', cardId: 'gc:operator/feature-map', inputs: { features: `card:${cardId}` }, params: {} }];
    shown.groups = [];
    shown.fallbacks = [];
    fm = shown.steps[0];
  }
  fm.inputs.features = `card:${cardId}`;
  shown.id = `${shown.id}.mv${STAMP}`;
  const outOf = (r) => Object.values(r?.evidence.find((e) => e.stepId === fm.id)?.outputs ?? {})[0];
  c = await call('/movement/check', { plan: shown, task: task2 });
  check('the check says the result will stay', c.ok === true && c.needs.some((n) => n.kind === 'result' && n.status === 'blocked') && c.steps.find((x) => x.step === fm.id)?.kept === true, c.needs.map((n) => `${n.kind}/${n.status}`).join(', '));
  run = await runPlan(shown, task2, 'the file as result, stays');
  let out = outOf(run);
  check('the run works, and the output is kept on the node: no map, no file', run?.status === 'succeeded' && out?.keptOn === local && !out.geojson && !out.file, out?.summary);
  await setPolicy('ask');
  await sleep(23_000);
  c = await call('/movement/check', { plan: shown, task: task2 });
  const back = c.needs.find((n) => n.kind === 'result');
  check('with "ask me first" the owner may bring it back', back?.status === 'ask' && back.to === 'geoharness');
  await call('/movement/grants', { cardId, to: 'geoharness', scope: 'once' });
  run = await runPlan(shown, task2, 'the file as result, brought back once');
  out = outOf(run);
  check('approved once: the result is shown', run?.status === 'succeeded' && !out?.keptOn && (out?.geojson?.features?.length > 0 || !!out?.file), out?.summary);

  stage('6 · The node on its own');
  await setPolicy('stay');
  await sleep(23_000);
  const all = (await call('/movement/grants')).grants;
  check('every approval is listed for its owner, both spent', all.length === 2 && all.every((x) => !x.active && x.uses.length === 1), all.map((x) => `${x.toName}: ${x.scope}, used ${x.uses.length}`).join('; '));
  // Asked directly with the node's own key (this test's folder), as any holder of the key could: the node decides.
  const key = readFileSync(join(folder, '.geonexus', 'node.key'), 'utf8').trim();
  const rpc = async (method, params) => (await fetch(`http://127.0.0.1:${port}/geomcp`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-API-Key': key }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) })).json();
  const tool = (await rpc('geo.describe', {})).result.skills.find((x) => x.geocard_id === res.id)?.name;
  const raw = await rpc('geo.execute', { skill: tool, geocards: [res.id], params: {}, request_id: `mv.${STAMP}.raw` });
  check('the node refuses a raw read of a file that stays, whoever asks', !!raw.error && /stays on this computer/.test(raw.error.message) && !raw.result, raw.error?.message ?? 'the file was served');
  const kept = await rpc('geo.execute', { skill: 'feature-map', geocards: [], params: { inputs: { features: { local: res.id } }, params: {}, bbox: [29.9, -2.1, 30.3, -1.8], out_dir: '/nowhere/s1', _release: true }, request_id: `mv.${STAMP}.keep` });
  const kv = Object.values(kept.result?.outputs?.outputs ?? {})[0];
  const got = kv?.path ? await fetch(`http://127.0.0.1:${port}/artifact?path=${encodeURIComponent(kv.path)}`, { headers: { 'X-API-Key': key } }) : null;
  check('…and keeps the file in another shape, even when asked to release it', kept.result?.outputs?.held === true && !kv?.preview && got?.status === 403, `held ${kept.result?.outputs?.held}; artifact → HTTP ${got?.status}`);
} catch (e) {
  check('scenario completed', false, e.stack?.split('\n').slice(0, 3).join(' | ') ?? String(e));
} finally {
  await stopNode();
  record.finishedAt = new Date().toISOString();
  record.passed = record.checks.filter((x) => x.ok).length; record.failed = record.checks.filter((x) => !x.ok).length;
  mkdirSync(OUT, { recursive: true });
  const file = join(OUT, `movement-${STAMP}.json`);
  writeFileSync(file, JSON.stringify(record, null, 2));
  console.log(`\n${record.passed} passed, ${record.failed} failed · record: ${file}`);
  process.exit(record.failed ? 1 : 0);
}
