#!/usr/bin/env node
/**
 * Temporary GeoNodes, end to end through the public API with real nodes. Nothing is mocked.
 *
 *   A project of two people counts clinics per 100,000 people by district in Kigali.
 *
 *   guest node      a laptop that speaks GeoMCP (geonode/guest.py) is checked against the protocol and admitted to
 *                   the project for an hour; both members plan and run with its file; nobody outside the project
 *                   sees it; when it leaves, its cards are gone
 *   local computer  one member keeps a file on their own computer (it stays there); the other member cannot use it,
 *                   until its owner lets the computer take part in the project: then the count runs on that computer
 *                   for the other member too, and the file still does not move
 *
 *   node scripts/guest-scenario.mjs --api http://127.0.0.1:8787 [--out <dir>] [--python <path>]
 *
 * It registers three throw-away users (random passwords, never printed) and two projects, and leaves them in place.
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
const record = { scenario: 'temporary-geonodes', api: API, startedAt: new Date().toISOString(), checks: [], runs: [] };
const stage = (name) => console.log(`\n── ${name}`);
function check(name, ok, detail = '') {
  record.checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 400) });
  console.log(`  ${ok ? '✔' : '✖'} ${name}${detail ? ` — ${String(detail).slice(0, 220)}` : ''}`);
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
        record.runs.push({ label, by: name, run: run?.id, status: run?.status, steps: (run?.evidence ?? []).map((e) => ({ step: e.stepId, card: e.cardId, node: e.nodeId, status: e.status, movement: e.movement })) });
        return run;
      }
      await sleep(1500);
    }
    throw new Error(`${label}: the job did not finish`);
  };
  return me;
}
const checksOf = (run, name) => (run?.evidence ?? []).flatMap((e) => e.checks).filter((c) => c.name === name || c.name.startsWith(`${name}:`));
const errorOf = (run) => run?.evidence.find((e) => e.error)?.error ?? '';

const children = [];
function start(args) {
  const p = spawn(PY, args, { env: { ...process.env, PYTHONUNBUFFERED: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  p.log = ''; p.stdout.on('data', (d) => (p.log += d)); p.stderr.on('data', (d) => (p.log += d));
  children.push(p);
  return p;
}
const stop = (p) => new Promise((r) => { if (!p || p.exitCode !== null || p.signalCode) return r(); p.once('exit', r); p.kill(); });

try {
  stage('1 · Two people in one project, and somebody outside it');
  const lead = person(`lead-${STAMP}`), mate = person(`mate-${STAMP}`), other = person(`other-${STAMP}`);
  for (const p of [lead, mate, other]) await p.call('/auth/register', { name: p.name, password: randomUUID() });
  const proj = await lead.call('/projects', { name: `Temporary nodes · ${STAMP}` });
  lead.project = mate.project = proj.id ?? proj.project?.id;
  await lead.call(`/projects/${lead.project}/members`, { name: mate.name, role: 'editor' });
  const elsewhere = await other.call('/projects', { name: `Elsewhere · ${STAMP}` });
  other.project = elsewhere.id ?? elsewhere.project?.id;
  check('two members in the project', (await lead.call('/board')).members.length === 2);

  const parsed = await lead.call('/tasks/parse', { utterance: 'hospitals per 100,000 people by district in Kigali', lang: 'en' });
  const task = parsed.task;
  // A hundred clinics (made up for the test). A data card has to cover the area asked for, so four sit at its corners.
  const [W, S, E, N] = task.area.value.bbox;
  const at = (fx, fy) => [W + (E - W) * fx, S + (N - S) * fy];
  const pts = [at(0, 0), at(1, 0), at(1, 1), at(0, 1), ...Array.from({ length: 96 }, (_, i) => at(0.42 + 0.014 * (i % 12), 0.46 + 0.018 * Math.floor(i / 12)))];
  const clinics = JSON.stringify({ type: 'FeatureCollection', features: pts.map(([x, y], i) => ({ type: 'Feature', properties: { name: `Clinic ${i + 1}` }, geometry: { type: 'Point', coordinates: [x, y] } })) });
  const base = (await lead.call('/plan', { task })).plan;
  const planWith = (cardId, tag) => { const p = structuredClone(base); p.steps.find((s) => s.cardId === 'gc:operator/point-count').inputs.points = `card:${cardId}`; p.id = `${p.id}.${tag}${STAMP}`; return p; };

  stage('2 · A laptop that speaks GeoMCP asks to take part');
  const gid = `field-${STAMP.slice(-6)}`;
  const gdir = join(OUT, `guest-${STAMP}`);
  mkdirSync(gdir, { recursive: true });
  writeFileSync(join(gdir, 'clinics.geojson'), clinics);
  const gport = 8900 + Math.floor(Math.random() * 30);
  const gnode = start(['geonode/guest.py', 'serve', gdir, '--id', gid, '--hold', 'clinics.geojson=facility.hospital', '--host', '127.0.0.1', '--port', String(gport)]);
  const endpoint = `http://127.0.0.1:${gport}`;
  for (let i = 0; i < 40; i++) { if (await fetch(`${endpoint}/health`).then((r) => r.ok, () => false)) break; await sleep(500); }
  // The node made its own key on first start; the scenario reads it as the laptop's owner would, and never prints it.
  const key = readFileSync(join(gdir, '.geonexus', 'guest.key'), 'utf8').trim();
  let c = await lead.call('/guests/check', { endpoint });
  check('without its key the node is not admitted', c.ok === false && c.checks.some((x) => x.name === 'key' && !x.ok), c.checks.filter((x) => !x.ok && x.required).map((x) => x.detail).join('; '));
  c = await lead.call('/guests/check', { endpoint, key });
  check('with the key it keeps the protocol', c.ok === true && c.node === gid && c.cards === 1, c.checks.map((x) => `${x.ok ? '✓' : '✗'} ${x.name}`).join(' '));
  check('…and nothing was admitted by checking', (await lead.call('/guests')).guests.length === 0);
  const notNode = await lead.refused('/guests', { endpoint: API, hours: 1 });
  // Refused by the network guard (the API's own address: 400) or, for any other address, by the protocol check (422).
  check('an address that is not a GeoNode is refused', [400, 422].includes(notNode.status), `${notNode.status}: ${notNode.message}`);
  const mine = other.project;
  other.project = lead.project;
  const intruder = await other.refused('/guests', { endpoint, key, hours: 1 });
  other.project = mine;
  check('somebody outside the project cannot add a node to it', intruder.status === 403 && (await lead.call('/guests')).guests.length === 0, intruder.message);
  const g = await lead.call('/guests', { endpoint, key, hours: 1 });
  const left = (Date.parse(g.until) - Date.now()) / 60000;
  check('admitted for one hour', g.id === gid && g.cards === 1 && left > 55 && left <= 60, `${g.id}: ${g.data} data card, until ${g.until}`);
  const gcard = `gc:data/${gid}.clinics`;
  check('both members see its card', (await lead.call(`/cards/${encodeURIComponent(gcard)}`)).id === gcard && (await mate.call(`/cards/${encodeURIComponent(gcard)}`)).id === gcard, gcard);
  check('somebody outside the project does not', (await other.refused(`/cards/${encodeURIComponent(gcard)}`)).status === 404);
  check('the same node cannot be in two projects at once', (await other.refused('/guests', { endpoint, key, hours: 1 })).status === 409);

  stage('3 · The other member runs the task with the guest\'s file');
  const gplan = planWith(gcard, 'g');
  let run = await mate.run(gplan, task, 'guest data');
  check('the run succeeds', run?.status === 'succeeded', run?.status === 'succeeded' ? `${run.evidence.length} steps on ${[...new Set(run.evidence.map((e) => e.nodeId))].join(', ')}` : errorOf(run));
  const read = checksOf(run, 'read').find((x) => x.name === `read:${gcard}`);
  check('the file was served by the guest node', !!read?.ok && read.detail.includes(gid), read?.detail);
  const report = await mate.call(`/runs/${run.id}/report?format=json`).catch(() => null);
  const flow = report?.report?.flows?.find((f) => f.from === gid);
  check('the report names the move from the guest node', !!flow, flow ? `${flow.from} → ${flow.to} [${flow.basis ?? ''}]` : JSON.stringify(report?.report?.flows ?? null).slice(0, 200));
  run = await other.run(gplan, task, 'guest data, outside');
  check('a run outside the project cannot use the guest', run?.status === 'failed', errorOf(run).slice(0, 160) || run?.failure);

  stage('4 · A member\'s own computer takes part for a while');
  const folder = join(OUT, `lend-${STAMP}`);
  mkdirSync(join(folder, 'data'), { recursive: true });
  writeFileSync(join(folder, 'data', 'my-clinics.geojson'), clinics);
  const made = await lead.call(`/projects/${lead.project}/workspaces`, { kind: 'local', name: `clinics-${STAMP}` });
  const ws = made.workspace;
  const lport = 8940 + Math.floor(Math.random() * 40);
  // The connect token goes to the node on its command line, as the app's own connect command does; it is not logged.
  const lnode = start(['geonode/local.py', 'serve', folder, '--geoharness', API, '--workspace', ws.id, '--token', made.token, '--port', String(lport), '--host', '127.0.0.1']);
  const seen = async (p) => (await p.call(`/projects/${lead.project}/workspaces`)).workspaces.find((w) => w.id === ws.id);
  let w = null;
  for (let i = 0; i < 40 && !(w?.node?.online && w.resources?.length); i++) { await sleep(1500); w = await seen(lead); }
  check('the computer is connected and can compute', w?.node?.online && w.computes === true, w?.node?.id ?? lnode.log.replace(/ghw_\w+/g, 'ghw_…').slice(-300));
  await lead.call(`/workspaces/${ws.id}/concepts`, { resource: w.resources[0].id, concept: 'facility.hospital' }, 'PUT');
  w = await seen(lead);
  const lcard = w.resources[0].cardId, lid = w.node.id;
  check('its file stays on the computer', w.resources[0].policy === 'stay' && !!lcard, lcard);
  const lplan = planWith(lcard, 'l');
  check('the other member does not see the file', (await mate.refused(`/cards/${encodeURIComponent(lcard)}`)).status === 404);
  run = await mate.run(lplan, task, 'private file, not taking part');
  check('…and cannot run with it', run?.status === 'failed' && checksOf(run, 'private-data').some((x) => !x.ok), errorOf(run).slice(0, 140));
  check('only the owner can let the computer take part', (await mate.refused(`/workspaces/${ws.id}/lend`, { hours: 1 }, 'PUT')).status !== 200);
  w = await lead.call(`/workspaces/${ws.id}/lend`, { hours: 1 }, 'PUT');
  check('the owner lets it take part for one hour', !!w.lend?.until, w.lend?.until);
  const theirs = await seen(mate);
  check('the other member sees what it offers, not its folder', theirs?.shared?.length === 1 && theirs.shared[0].cardId === lcard && theirs.folder === undefined && theirs.resources === undefined, JSON.stringify(theirs?.shared));
  check('…and the card', (await mate.call(`/cards/${encodeURIComponent(lcard)}`)).id === lcard);
  check('somebody outside the project still does not', (await other.refused(`/cards/${encodeURIComponent(lcard)}`)).status === 404);
  run = await mate.run(lplan, task, 'private file, taking part');
  check('the other member\'s run succeeds', run?.status === 'succeeded', run?.status === 'succeeded' ? `${run.evidence.length} steps on ${[...new Set(run.evidence.map((e) => e.nodeId))].join(', ')}` : errorOf(run));
  const count = run?.evidence.find((e) => e.cardId === 'gc:operator/point-count');
  const moved = (run?.evidence ?? []).flatMap((e) => e.movement?.moves ?? []).filter((m) => m.cardId === lcard);
  check('the count ran on the owner\'s computer and the file did not move', count?.nodeId === lid && moved.length === 0 && checksOf(run, 'read').some((x) => /did not leave/.test(x.detail ?? '')), `point-count on ${count?.nodeId}; moves of the file: ${moved.length}`);
  await lead.call(`/workspaces/${ws.id}/lend`, { hours: 0 }, 'PUT');
  check('when the owner ends it, the file is private again', (await mate.refused(`/cards/${encodeURIComponent(lcard)}`)).status === 404);
  run = await mate.run(lplan, task, 'private file, ended');
  check('…and the other member\'s run is refused again', run?.status === 'failed' && checksOf(run, 'private-data').some((x) => !x.ok));

  stage('5 · The guest leaves');
  check('the other member cannot send the guest away', (await mate.refused(`/guests/${gid}`, undefined, 'DELETE')).status === 403);
  const longer = await lead.call(`/guests/${gid}`, { hours: 8 }, 'PUT');
  check('its stay can be made longer', (Date.parse(longer.until) - Date.now()) / 3600000 > 7.9, longer.until);
  await lead.call(`/guests/${gid}`, undefined, 'DELETE');
  check('its card is gone', (await lead.refused(`/cards/${encodeURIComponent(gcard)}`)).status === 404 && (await lead.call('/guests')).guests.length === 0);
  run = await lead.run(gplan, task, 'guest data, after it left');
  check('a plan that used it no longer runs', run?.status === 'failed', errorOf(run).slice(0, 140) || run?.failure);
  await stop(gnode); await stop(lnode);
} catch (e) {
  check('the scenario ran to its end', false, e.stack?.split('\n').slice(0, 3).join(' | ') ?? e.message);
} finally {
  for (const p of children) await stop(p);
  record.finishedAt = new Date().toISOString();
  mkdirSync(OUT, { recursive: true });
  const file = join(OUT, `guests-${STAMP}.json`);
  writeFileSync(file, JSON.stringify(record, null, 2));
  const bad = record.checks.filter((c) => !c.ok).length;
  console.log(`\n${record.checks.length - bad} passed, ${bad} failed · record: ${file}`);
  process.exit(bad ? 1 : 0);
}
