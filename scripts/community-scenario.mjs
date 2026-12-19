#!/usr/bin/env node
/**
 * Somebody provides a GeoNode, end to end through the public API with a real node. Nothing is mocked.
 *
 *   A provider has a folder: clinic locations (free to share), monitoring wells (must stay on their computer), a
 *   raster, and one Python function. They register a GeoNode in their account and serve the folder with the node
 *   kit (geonode/kit.py). The scenario follows the node from "yours alone" to "admitted":
 *
 *   yours alone   the node connects and passes the protocol check; its cards are the provider's alone; the
 *                 provider's own run uses them, and the steps the node can do run on it
 *   admission     without a name on the profile it cannot be asked for; a reviewer admits it; the provider gets the
 *                 points; everybody sees the cards
 *   use           somebody else runs with the clinics (they move), with the wells (they stay: the count runs on the
 *                 provider's node) and with the provider's own operator; the provider is credited for each
 *   relay         the node restarts with nothing listening for the outside and works through the hub's relay
 *   withdrawal    the provider stops the node (plans that need it say so) and withdraws it (its cards are gone)
 *
 *   node scripts/community-scenario.mjs --api http://127.0.0.1:8787 --admin <name> --admin-password-file <file>
 *        [--out <dir>] [--python <path>] [--kit geonode/kit.py]
 *
 * It registers two throw-away users (random passwords, never printed). Admission needs an administrator: give one
 * with --admin and --admin-password-file; on a new, empty store the scenario's first user is the administrator.
 * Without one, the stages after "yours alone" are left out and the scenario says so.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? process.argv[i + 1] : d; };
const API = String(arg('api', 'http://127.0.0.1:8787')).replace(/\/$/, '');
const OUT = resolve(String(arg('out', 'data/scenarios')));
const STAMP = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '').slice(2);
const PY = String(arg('python', existsSync('.venv/bin/python') ? '.venv/bin/python' : 'python3'));
const KIT = String(arg('kit', 'geonode/kit.py'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const record = { scenario: 'community-geonode', api: API, startedAt: new Date().toISOString(), checks: [], runs: [], skipped: [] };
const stage = (name) => console.log(`\n── ${name}`);
const hide = (s) => String(s).replace(/ghn_[\w-]+/g, 'ghn_…');
function check(name, ok, detail = '') {
  record.checks.push({ name, ok: !!ok, detail: hide(detail).slice(0, 400) });
  console.log(`  ${ok ? '✔' : '✖'} ${name}${detail ? ` — ${hide(detail).slice(0, 220)}` : ''}`);
  return !!ok;
}
/** One signed-in person. */
function person(name) {
  const me = { name, cookie: '', project: '' };
  me.call = async (path, body, method) => {
    const r = await fetch(`${API}/api${path}`, { method: method ?? (body !== undefined ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', cookie: me.cookie, ...(me.project ? { 'x-gh-project': me.project } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie'); if (sc) me.cookie = sc.split(';')[0];
    const text = await r.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
    if (!r.ok) throw Object.assign(new Error(typeof json === 'object' ? json.error ?? text : text), { status: r.status });
    return json;
  };
  me.refused = async (path, body, method) => { try { await me.call(path, body, method); return { status: 200, message: 'allowed' }; } catch (e) { return { status: e.status, message: e.message }; } };
  me.run = async (plan, task, label) => {
    const { job } = await me.call('/runs', { plan, task, async: true, cache: false });
    for (let i = 0; i < 240; i++) {
      const j = (await me.call(`/jobs/${job.id}`)).job;
      if (j.status !== 'running' && j.status !== 'queued') {
        const run = j.items[0]?.runId ? (await me.call(`/runs/${j.items[0].runId}`)).run : null;
        record.runs.push({ label, by: name, run: run?.id, status: run?.status, steps: (run?.evidence ?? []).map((e) => ({ step: e.stepId, card: e.cardId, node: e.nodeId, status: e.status, replica: e.replica, movement: e.movement })) });
        return run;
      }
      await sleep(1500);
    }
    const j = (await me.call(`/jobs/${job.id}`)).job;
    throw new Error(`${label}: the job did not finish (${j.status}; ${JSON.stringify(j.items?.[0] ?? {}).slice(0, 300)})`);
  };
  me.points = async () => (await me.call('/me/points'));
  return me;
}
const checksOf = (run, name) => (run?.evidence ?? []).flatMap((e) => e.checks).filter((c) => c.name === name || c.name.startsWith(`${name}:`));
const errorOf = (run) => run?.evidence.find((e) => e.error)?.error ?? '';
/** Why a run failed: the failing step's error, or — when the plan was refused before any step ran — what validation said. */
async function whyFailed(who, run, plan, task) {
  const e = errorOf(run);
  if (e || !run || run.evidence.length) return e || run?.failure || '';
  let v; try { v = await who.call('/plan/validate', { plan, task }); } catch (err) { return `${run.failure ?? 'failed'} — ${err.message}`; }
  const issues = ((v.report ?? v).issues ?? []).filter((i) => i.severity !== 'warning').map((i) => `${i.code}: ${i.message}`);
  return `${run.failure ?? 'failed'} — ${issues.join(' | ') || 'validation finds nothing now (the refusal was momentary)'}`;
}
const nodesOf = (run) => [...new Set((run?.evidence ?? []).map((e) => e.nodeId))].join(', ');
const earned = (pts, kind) => pts.ledger.filter((e) => e.kind === kind).reduce((s, e) => s + e.delta, 0);

const children = [];
function start(args) {
  const p = spawn(PY, args, { env: { ...process.env, PYTHONUNBUFFERED: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.log = ''; p.stdout.on('data', (d) => (p.log += d)); p.stderr.on('data', (d) => (p.log += d));
  children.push(p);
  return p;
}
const stop = (p) => new Promise((r) => { if (!p || p.exitCode !== null || p.signalCode) return r(); p.once('exit', r); p.kill(); });

try {
  stage('1 · A provider, somebody else, and an administrator');
  const prov = person(`provider-${STAMP}`), user = person(`user-${STAMP}`);
  const first = await prov.call('/auth/register', { name: prov.name, password: `Aa1-${randomUUID()}` });
  await user.call('/auth/register', { name: user.name, password: `Aa1-${randomUUID()}` });
  let admin = null;
  if (arg('admin') && arg('admin-password-file')) {
    admin = person(String(arg('admin')));
    await admin.call('/auth/login', { name: admin.name, password: readFileSync(String(arg('admin-password-file')), 'utf8').trim() });
  } else if (first.user?.role === 'admin') {
    // A new store: its first account is the administrator. An administrator does not admit their own node when
    // somebody else could, so the node below is still the provider's and this account only decides.
    admin = prov;
  }
  check('an administrator is at hand to decide about admission', !!admin, admin ? admin.name : 'none given (--admin, --admin-password-file): the stages after "yours alone" are left out');
  const before = await prov.points();

  const parsed = await prov.call('/tasks/parse', { utterance: 'hospitals per 100,000 people by district in Kigali', lang: 'en' });
  const task = parsed.task;
  const [W, S, E, N] = task.area.value.bbox;
  const at = (fx, fy) => [W + (E - W) * fx, S + (N - S) * fy];
  // Made up for the test. A data card has to cover the area asked for, so four points sit at its corners.
  const spread = (n, cols) => [at(0, 0), at(1, 0), at(1, 1), at(0, 1), ...Array.from({ length: n - 4 }, (_, i) => at(0.42 + 0.014 * (i % cols), 0.46 + 0.018 * Math.floor(i / cols)))];
  const base = (await prov.call('/plan', { task })).plan;
  const planWith = (cardId, tag, extra) => {
    const p = structuredClone(base);
    p.steps.find((s) => s.cardId === 'gc:operator/point-count').inputs.points = `card:${cardId}`;
    if (extra) p.steps.push(extra);
    p.id = `${p.id}.${tag}${STAMP}`;
    return p;
  };

  stage('2 · The provider makes a folder and checks it');
  const nid = `lab-${STAMP.slice(-6)}`;
  const folder = join(OUT, `node-${STAMP}`);
  mkdirSync(OUT, { recursive: true });
  let r = spawnSync(PY, [KIT, 'init', folder, '--id', nid, '--name', 'Scenario lab'], { encoding: 'utf8' });
  check('kit init makes the folder', r.status === 0 && existsSync(join(folder, 'node.json')) && existsSync(join(folder, 'operators', 'example_threshold.py')), (r.stderr || r.stdout).trim().split('\n')[0]);
  const fc = (pts, label) => JSON.stringify({ type: 'FeatureCollection', features: pts.map(([x, y], i) => ({ type: 'Feature', properties: { name: `${label} ${i + 1}` }, geometry: { type: 'Point', coordinates: [x, y] } })) });
  writeFileSync(join(folder, 'data', 'clinics.geojson'), fc(spread(100, 12), 'Clinic'));
  writeFileSync(join(folder, 'data', 'wells.csv'), ['name,lon,lat,depth_m', ...spread(100, 10).map(([x, y], i) => `Well ${i + 1},${x.toFixed(6)},${y.toFixed(6)},${10 + (i * 7) % 80}`)].join('\n'));
  writeFileSync(join(folder, 'data', 'notes.csv'), 'a,b\n1,2\n');
  // A small raster over the area (a made-up index between 0.1 and 0.4), written with the node's own Python.
  r = spawnSync(PY, ['-c', `
import sys, numpy as np, rasterio
from rasterio.transform import from_origin
W, S, E, N = map(float, sys.argv[2:6]); res = 0.002
w, h = int((E - W) / res) + 1, int((N - S) / res) + 1
yy, xx = np.mgrid[0:h, 0:w]
a = (0.25 + 0.15 * np.sin(xx / 17.0) * np.cos(yy / 23.0)).astype('float32')
with rasterio.open(sys.argv[1], 'w', driver='GTiff', height=h, width=w, count=1, dtype='float32', crs='EPSG:4326', transform=from_origin(W, N, res, res), nodata=-9999) as d:
    d.write(a, 1)
`, join(folder, 'data', 'moisture.tif'), String(W), String(S), String(E), String(N)], { encoding: 'utf8' });
  check('a raster is written for the node', r.status === 0, r.stderr.trim().split('\n').pop());
  const meta = JSON.parse(readFileSync(join(folder, 'node.json'), 'utf8'));
  Object.assign(meta, { provider: 'Scenario Lab, Example University', license: 'CC-BY-4.0', data: {
    'clinics.geojson': { concept: 'facility.hospital', name: 'Community clinics (scenario)', name_zh: '社区诊所（场景）', source: 'made up for a test', year: 2026 },
    'wells.csv': { concept: 'facility.hospital', name: 'Monitoring wells (scenario)', policy: 'stay' },
    'moisture.tif': { concept: 'climate.precipitation', name: 'A made-up index (scenario)', valueKind: 'continuous', year: 2026 },
  } });
  writeFileSync(join(folder, 'node.json'), JSON.stringify(meta, null, 2));
  r = spawnSync(PY, [KIT, 'check', folder], { encoding: 'utf8' });
  check('kit check finds the folder ready', r.status === 0 && /ready to serve/.test(r.stdout), r.stdout.trim().split('\n').filter((l) => /FAIL|ready/.test(l)).join(' | '));
  check('…and says which file is not offered, and why', /notes\.csv: not offered/.test(r.stdout));
  r = spawnSync(PY, [KIT, 'cards', folder], { encoding: 'utf8' });
  const kitCards = r.status === 0 ? JSON.parse(r.stdout) : [];
  check('kit cards prints the GeoCards the node would offer', kitCards.length === 4 && kitCards.every((c) => c.id.split('/')[1].startsWith(`${nid}.`)), kitCards.map((c) => c.id).join(', '));

  stage('3 · The provider registers the node in their account and serves the folder');
  check('an id that is taken or not allowed is refused', (await prov.refused('/community/nodes', { id: 'gh-data-01', name: 'x' })).status >= 400 && (await prov.refused('/community/nodes', { id: 'Bad Id', name: 'x' })).status === 400);
  const made = await prov.call('/community/nodes', { id: nid, name: 'Scenario lab', about: 'Made-up data for the community scenario' });
  check('the node is registered; its token is shown once', made.node?.id === nid && made.node.status === 'new' && /^ghn_/.test(made.token) && made.command.includes(made.token), `${made.node?.id}: ${made.node?.status}`);
  check('the account view never returns the token again', !JSON.stringify(await prov.call('/community/nodes')).includes(made.token));
  const limit = await prov.refused('/community/nodes', { id: `${nid}-b`, name: 'second' });
  check('a second node needs a higher plan or level', limit.status === 403 || limit.status === 402 || limit.status === 409, limit.message);
  const wrong = (await fetch(`${API}/api/community/nodes/${nid}/heartbeat`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ghn_wrong' }, body: '{}' })).status;
  check('a wrong token is refused', wrong === 401 || wrong === 403, `HTTP ${wrong}`);
  const port = 8950 + Math.floor(Math.random() * 30);
  // The token goes to the node on its command line, as the command shown in the account does; it is not logged.
  let node = start([KIT, 'serve', folder, '--hub', API, '--node', nid, '--token', made.token, '--host', '127.0.0.1', '--port', String(port)]);
  const mine = async () => (await prov.call('/community/nodes')).mine.find((n) => n.id === nid);
  let n = null;
  for (let i = 0; i < 60 && !(n?.online && n.cards?.total); i++) { await sleep(1000); n = await mine(); }
  check('the node is connected and keeps the protocol', n?.status === 'connected' && n.online && n.checks.every((c) => c.ok || !c.required), n ? n.checks.map((c) => `${c.ok ? '✓' : '✗'} ${c.name}`).join(' ') : hide(node.log).slice(-300));
  check('three data cards and one operator', n?.cards.data === 3 && n.cards.operators === 1, JSON.stringify(n?.cards));
  check('it also carries the platform\'s operators, same version', n?.carries > 0 && n.libraryOk === true, `${n?.carries} operators, library ${n?.library}`);
  const clinics = `gc:data/${nid}.clinics`, wells = `gc:data/${nid}.wells`, raster = `gc:data/${nid}.moisture`, op = `gc:operator/${nid}.threshold`;
  const cardOf = (p, id) => p.call(`/cards/${encodeURIComponent(id)}`);
  check('its cards are the provider\'s alone', (await cardOf(prov, clinics)).status === 'prerelease' && (await user.refused(`/cards/${encodeURIComponent(clinics)}`)).status === 404);
  check('…and not listed for anybody else', !(await user.call('/nodes')).community?.some((x) => x.id === nid));
  check('how the wells may move is the node\'s own word', (await prov.refused(`/cards/${encodeURIComponent(wells)}/movement`, { policy: 'open' }, 'PUT')).status >= 400);

  stage('4 · The provider runs with their own data, on their own node');
  let run = await prov.run(planWith(clinics, 'a'), task, 'own data, own node');
  check('the run succeeds', run?.status === 'succeeded', run?.status === 'succeeded' ? `${run.evidence.length} steps on ${nodesOf(run)}` : errorOf(run));
  const read = checksOf(run, 'read').find((x) => x.name === `read:${clinics}`);
  check('the clinics were served by the node', !!read?.ok && read.detail.includes(nid), read?.detail);
  const own = (run?.evidence ?? []).filter((e) => e.replica?.why === 'own');
  check('steps the node can do ran on it instead of the platform\'s node', own.length > 0 && own.every((e) => e.nodeId === nid), own.map((e) => `${e.cardId.split('/')[1]} on ${e.nodeId} (home ${e.replica.home})`).join('; '));
  run = await user.run(planWith(clinics, 'b'), task, 'somebody else, before admission');
  check('somebody else cannot run with it yet', run?.status === 'failed', errorOf(run).slice(0, 160) || run?.failure);

  if (!admin) {
    record.skipped.push('admission', 'use by others', 'relay', 'withdrawal');
    console.log('\n   (no administrator: the stages after "yours alone" are left out)');
  } else {
    stage('5 · Admission');
    const early = await prov.refused(`/community/nodes/${nid}/submit`, { note: 'please' });
    check('admission cannot be asked for without a name on the profile', early.status >= 400, early.message);
    await prov.call('/me', { displayName: 'Scenario Lab', org: 'Example University', kind: 'institute' }, 'PUT');
    n = (await prov.call(`/community/nodes/${nid}/submit`, { note: 'Clinic locations and wells for Kigali; made up for a test.' })).node;
    check('with a name it is in review', n?.status === 'review' && (await cardOf(prov, clinics)).status === 'review', n?.status);
    check('somebody else still does not see the cards', (await user.refused(`/cards/${encodeURIComponent(clinics)}`)).status === 404);
    check('only a reviewer decides', (await user.refused(`/community/nodes/${nid}/decision`, { decision: 'admit' })).status === 403);
    const queue = await admin.call('/community/review');
    check('the reviewer sees it waiting', queue.nodes?.some((x) => x.id === nid), `${queue.nodes?.length} waiting`);
    let admitted = null;
    if (admin === prov) {
      const self = await prov.refused(`/community/nodes/${nid}/decision`, { decision: 'admit' });
      check('the only administrator may admit their own node (nobody else could)', self.status === 200 || self.status === 409, self.message);
      admitted = await mine();
    } else {
      admitted = (await admin.call(`/community/nodes/${nid}/decision`, { decision: 'admit', reason: 'Protocol kept; data described and licensed.' })).node;
    }
    check('the node is admitted', admitted?.status === 'admitted', admitted?.status);
    const pts = await prov.points();
    check('the provider is credited for the admission', earned(pts, 'node_admitted') === 200, `${earned(pts, 'node_admitted')} points; balance ${before.balance} → ${pts.balance}`);
    const c = await cardOf(user, clinics);
    check('everybody sees its cards now, with the provider\'s name', c.status === 'public' && c.discoverable.provider.name === 'Example University', `${c.id}: ${c.status}, ${c.discoverable.provider.name}`);
    check('…and the node among the community\'s', (await user.call('/nodes')).community?.some((x) => x.id === nid && x.provider?.org === 'Example University'));
    const found = await user.call(`/search?q=${encodeURIComponent('Community clinics (scenario)')}`).catch(() => null);
    check('the cards are found by search', JSON.stringify(found ?? '').includes(clinics));

    stage('6 · Somebody else uses what the node offers');
    run = await user.run(planWith(clinics, 'c'), task, 'somebody else, data that may move');
    check('a run with the clinics succeeds', run?.status === 'succeeded', run?.status === 'succeeded' ? `${run.evidence.length} steps on ${nodesOf(run)}` : errorOf(run));
    const moves = (run?.evidence ?? []).flatMap((e) => e.movement?.moves ?? []).filter((m) => m.cardId === clinics);
    check('the clinics moved to where the count ran, and the report says so', moves.length > 0, moves.map((m) => `${m.from} → ${m.to} [${m.basis ?? ''}]`).join('; '));
    run = await user.run(planWith(wells, 'd'), task, 'somebody else, data that stays');
    check('a run with the wells succeeds', run?.status === 'succeeded', run?.status === 'succeeded' ? `${run.evidence.length} steps on ${nodesOf(run)}` : errorOf(run));
    const count = run?.evidence.find((e) => e.cardId === 'gc:operator/point-count');
    const moved = (run?.evidence ?? []).flatMap((e) => e.movement?.moves ?? []).filter((m) => m.cardId === wells);
    check('the count ran on the provider\'s node and the wells did not move', count?.nodeId === nid && count.status === 'ok' && moved.length === 0 && checksOf(run, 'movement.kept').some((x) => x.ok), `point-count ${count?.status} on ${count?.nodeId}; moves of the file: ${moved.length}; ${checksOf(run, 'movement.placed')[0]?.detail ?? ''}`);
    const artifact = await fetch(`${API}/api/runs/${run.id}`, { headers: { cookie: user.cookie } }).then((x) => x.text());
    check('no well leaves with the result', !/Well 1\b/.test(artifact));
    const extra = { id: 's9', cardId: op, version: '1.0.0', title: 'Cells at or above a value', inputs: { values: `card:${raster}` }, params: { at_least: 0.3 }, rationale: 'The provider\'s own operator.' };
    run = await user.run(planWith(clinics, 'e', extra), task, 'somebody else, the provider\'s operator');
    const ev = run?.evidence.find((e) => e.stepId === 's9');
    check('the provider\'s own operator runs on the provider\'s node', run?.status === 'succeeded' && ev?.status === 'ok' && ev.nodeId === nid, ev ? `${ev.status} on ${ev.nodeId}: ${Object.values(ev.outputs ?? {})[0]?.summary ?? ev.error ?? ''}` : errorOf(run));
    const after = await prov.points();
    check('the provider is credited for the use of their cards', earned(after, 'card_used') > 0, `${earned(after, 'card_used')} points for use by others`);
    check('…and for the steps the node served', earned(after, 'node_served') > 0, `${earned(after, 'node_served')} points for steps served`);
    n = await mine();
    check('the node counts what it served for others', n.served > 0, `${n.served} steps for others, ${n.servedAll} in all`);
    const mb = await prov.call('/me');
    check('a healthy admitted node gives its provider Pro', mb.membership?.tier === 'pro' || mb.membership?.plan === 'pro', JSON.stringify(mb.membership ?? {}).slice(0, 200));

    stage('7 · Behind a router: the same node through the relay');
    await stop(node);
    node = start([KIT, 'serve', folder, '--relay', '--host', '127.0.0.1', '--port', String(port)]);
    n = null;
    for (let i = 0; i < 60 && !(n?.relay && n.online); i++) { await sleep(1000); n = await mine(); }
    check('the node is connected through the relay, still admitted', n?.relay === true && n.online && n.status === 'admitted' && n.endpoint === undefined, n ? `${n.status}, relay ${n.relay}` : hide(node.log).slice(-300));
    const relayPlan = planWith(clinics, 'f', { ...extra, id: 's9' });
    run = await user.run(relayPlan, task, 'through the relay');
    check('a run with its data and its operator succeeds through the relay', run?.status === 'succeeded' && run.evidence.find((e) => e.stepId === 's9')?.nodeId === nid, run?.status === 'succeeded' ? `${run.evidence.length} steps on ${nodesOf(run)}` : await whyFailed(user, run, relayPlan, task));

    stage('8 · The node goes away');
    await stop(node);
    n = (await prov.call(`/community/nodes/${nid}/check`, {})).node;
    check('when the node stops, the hub sees it offline', n?.online === false, `online: ${n?.online}`);
    const v = await user.call('/plan/validate', { plan: planWith(wells, 'g'), task });
    const down = (v.report ?? v).issues?.find((i) => i.code === 'CARD_UNAVAILABLE');
    check('a plan that needs it is told so before it runs', !!down, down?.message ?? JSON.stringify(v).slice(0, 200));
    const fresh = (await user.call('/plan', { task })).plan;
    check('a new plan does not choose what an offline node offers', !JSON.stringify(fresh.steps.filter((x) => !/fallback/.test(x.title ?? ''))).includes(`${nid}.`), fresh.steps.map((x) => Object.values(x.inputs).filter((i) => String(i).startsWith('card:')).join(' ')).filter(Boolean).join(' | ').slice(0, 300));
    run = await user.run(fresh, task, 'node offline, a new plan');
    check('…and runs', run?.status === 'succeeded', run?.status === 'succeeded' ? `on ${nodesOf(run)}` : errorOf(run) || run?.failure);
    check('somebody else cannot withdraw it', [403, 404].includes((await user.refused(`/community/nodes/${nid}`, undefined, 'DELETE')).status) && !!(await mine()));
    await prov.call(`/community/nodes/${nid}`, undefined, 'DELETE');
    check('withdrawn: its cards are gone', (await prov.refused(`/cards/${encodeURIComponent(clinics)}`)).status === 404 && !(await prov.call('/community/nodes')).mine.length);
    check('…what it earned stays', (await prov.points()).balance >= after.balance, `balance ${(await prov.points()).balance}`);
  }
  await stop(node);
} catch (e) {
  check('the scenario ran to its end', false, e.stack?.split('\n').slice(0, 3).join(' | ') ?? e.message);
} finally {
  for (const p of children) await stop(p);
  mkdirSync(OUT, { recursive: true });
  // What the node itself logged, for whoever reads a failed scenario (the connect token is never written).
  writeFileSync(join(OUT, `community-${STAMP}.node.log`), children.map((p) => hide(p.log)).join('\n──\n'));
  record.finishedAt = new Date().toISOString();
  mkdirSync(OUT, { recursive: true });
  const file = join(OUT, `community-${STAMP}.json`);
  writeFileSync(file, JSON.stringify(record, null, 2));
  const bad = record.checks.filter((c) => !c.ok).length;
  console.log(`\n${record.checks.length - bad} passed, ${bad} failed${record.skipped.length ? ` · left out: ${record.skipped.join(', ')}` : ''} · record: ${file}`);
  process.exit(bad ? 1 : 0);
}
