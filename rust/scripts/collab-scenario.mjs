#!/usr/bin/env node
/**
 * Collaboration scenario: one complex task, three people, five nodes.
 *
 *   "Health-service access in four cities" — hospitals per 100,000 people by district in Nairobi, Kampala, Kigali
 *   and Wuhan, plus terrain (slope) for Nairobi once its part is accepted.
 *
 * What it exercises, end to end through the public API (nothing is mocked):
 *   decomposition   a team task split by hand into one part per city (each with its own TaskSpec and plan), a second
 *                   task split by value (a sweep), and a task that depends on a part
 *   coordination    three users claim parts; plan versions edited by two people at once (three-way merge); the rules
 *                   that keep people out of each other's parts and off each other's computers
 *   progress        the board's progress and event thread after every stage; blocked → open when a dependency is done
 *   cross-node      data on ggpg and gh-data-01, a member's own file on their local workspace node, operators on
 *                   gh-compute-01 and on ggpg (WhiteboxTools), GeoHarness coordinating
 *   persistence     everything read back after an API restart (when --restart-cmd is given) and from the local folder
 *
 * Usage:
 *   node scripts/collab-scenario.mjs --api http://127.0.0.1:8787 [--invite <user>] [--out <dir>] [--keep-node]
 *        [--restart-cmd '<shell command that restarts the API>'] [--python <path>]
 *
 * It registers three throw-away users (random passwords, never printed), makes one project and leaves it in place so
 * it can be looked at afterwards; --invite adds an existing user to the project as an owner for that.
 */
import { spawn, execSync } from 'node:child_process';
import { mkdirSync, writeFileSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';

const arg = (k, d) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? (process.argv[i + 1]?.startsWith('--') || process.argv[i + 1] === undefined ? true : process.argv[i + 1]) : d; };
const API = String(arg('api', 'http://127.0.0.1:8787')).replace(/\/$/, '');
const OUT = resolve(String(arg('out', 'data/scenarios')));
const STAMP = new Date().toISOString().slice(0, 19).replace(/[-:T]/g, '').slice(2);
const PY = String(arg('python', existsSync('.venv/bin/python') ? '.venv/bin/python' : 'python3'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── Record ──────────────────────────────────────────────────────────────────────────────────────────────────────────
const record = { scenario: 'collab-health-access', api: API, startedAt: new Date().toISOString(), stages: [], checks: [], runs: [], progress: [] };
const stage = (name) => { record.stages.push({ name, at: new Date().toISOString() }); console.log(`\n── ${name}`); };
function check(name, ok, detail = '') {
  record.checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 400) });
  console.log(`  ${ok ? '✔' : '✖'} ${name}${detail ? ` — ${String(detail).slice(0, 200)}` : ''}`);
  return !!ok;
}

// ── One API client per person ───────────────────────────────────────────────────────────────────────────────────────
function client(name) {
  let cookie = '', project = '';
  const call = async (path, body, method) => {
    const r = await fetch(`${API}/api${path}`, { method: method ?? (body !== undefined ? 'POST' : 'GET'), headers: { 'content-type': 'application/json', cookie, ...(project ? { 'x-gh-project': project } : {}) }, body: body !== undefined ? JSON.stringify(body) : undefined });
    const sc = r.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const text = await r.text(); let json; try { json = JSON.parse(text); } catch { json = text; }
    if (!r.ok) throw Object.assign(new Error(typeof json === 'object' ? json.error ?? text : text), { status: r.status });
    return json;
  };
  /** A call that must be refused: returns the status and message. */
  const refused = async (path, body, method) => { try { await call(path, body, method); return { status: 200, message: 'allowed' }; } catch (e) { return { status: e.status, message: e.message }; } };
  /** A file served by the app (a step's output), read as this person. */
  const file = async (url) => (await fetch(url.startsWith('http') ? url : `${API}${url}`, { headers: { cookie, ...(project ? { 'x-gh-project': project } : {}) } })).json();
  return { name, call, refused, file, useProject: (id) => { project = id; }, id: '' };
}
async function person(role) {
  const c = client(`${role}-${STAMP}`);
  const me = await c.call('/auth/register', { name: c.name, password: randomUUID() });
  c.id = me.user.id;
  return c;
}

const nodeOf = (cards, id) => (cards.get(id)?.invocable?.binding?.uri ?? '').match(/^geomcp:\/\/([^/]+)/)?.[1] ?? (id?.startsWith('gc:data/ws.') ? 'local' : 'geoharness');
async function planFor(c, utterance, assets, map) {
  const p = await c.call('/tasks/parse', { utterance, lang: 'en', ...(assets ? { assets } : {}), ...(map ? { map } : {}) });
  if (!p.task) throw new Error(`"${utterance}" did not parse into a task`);
  const r = await c.call('/plan', { task: p.task });
  if (!r.plan) throw new Error(`"${utterance}" has no plan: ${JSON.stringify(r.notes ?? r.questions ?? r.status).slice(0, 200)}`);
  return { task: p.task, plan: r.plan };
}
async function waitJob(c, jobId, label, minutes = 12) {
  const until = Date.now() + minutes * 60_000;
  for (;;) {
    const { job } = await c.call(`/jobs/${jobId}`);
    if (job.status !== 'running' && job.status !== 'queued') return job;
    if (Date.now() > until) throw new Error(`${label}: job ${jobId} still ${job.status} after ${minutes} min`);
    await sleep(2500);
  }
}
async function snapshot(c, label) {
  const b = await c.call('/board');
  const rows = b.tasks.map((t) => ({ task: t.title, status: t.status, fraction: t.progress.fraction, parts: t.parts.map((p) => ({ part: p.title.replace(`${t.title} · `, ''), status: p.status, by: p.assigneeName ?? '—', nodes: p.plan?.nodes ?? [] })) }));
  record.progress.push({ at: new Date().toISOString(), label, rows });
  for (const r of rows) console.log(`  ${String(Math.round(r.fraction * 100)).padStart(3)}% ${r.status.padEnd(8)} ${r.task}${r.parts.length ? `  [${r.parts.map((p) => `${p.part}:${p.status}`).join(', ')}]` : ''}`);
  return b;
}
function noteRun(run, part, by, cards) {
  if (!run) return;
  const steps = run.evidence.map((e) => ({ step: e.stepId, card: e.cardId, node: e.nodeId, status: e.status, ms: Date.parse(e.finishedAt) - Date.parse(e.startedAt), reads: e.checks.filter((c) => c.name.startsWith('read:')).map((c) => `${c.name.slice(5)}@${nodeOf(cards, c.name.slice(5))}`) }));
  record.runs.push({ part, by, run: run.id, status: run.status, nodes: [...new Set([...run.evidence.map((e) => e.nodeId), ...steps.flatMap((x) => x.reads.map((r) => r.split('@').at(-1)))])].filter((n) => n && n !== '—'), steps, checks: `${run.evidence.flatMap((e) => e.checks).filter((c) => c.ok).length}/${run.evidence.flatMap((e) => e.checks).length}` });
}

// ── The scenario ────────────────────────────────────────────────────────────────────────────────────────────────────
let localNode = null;
try {
  stage('1 · People and project');
  const lead = await person('lead'), ana = await person('analyst'), ben = await person('field');
  const proj = await lead.call('/projects', { name: `Health access in four cities · ${STAMP}`, description: 'Collaboration scenario: decomposition, coordination, progress and cross-node computation.' });
  const pid = proj.id ?? proj.project?.id;
  for (const c of [ana, ben]) await lead.call(`/projects/${pid}/members`, { name: c.name, role: 'editor' });
  if (typeof arg('invite') === 'string') await lead.call(`/projects/${pid}/members`, { name: arg('invite'), role: 'owner' }).then(() => console.log(`  invited ${arg('invite')} as owner`), (e) => console.log(`  could not invite: ${e.message}`));
  for (const c of [lead, ana, ben]) c.useProject(pid);
  record.project = { id: pid, people: { lead: lead.name, analyst: ana.name, field: ben.name } };
  check('three members in one project', (await lead.call('/board')).members.length >= 3);
  const outsider = await person('outsider');
  outsider.useProject(pid);
  check('someone outside the project cannot read its board', (await outsider.refused('/board')).status === 403);

  stage('2 · A member\'s own data on their own computer (local workspace node)');
  // The field analyst keeps a facility list of their own: here, the hospitals the platform itself reads for Kigali,
  // saved as a file (OpenStreetMap, ODbL) — real data, standing in for a survey file that never leaves their machine.
  const kigaliOsm = await planFor(ben, 'hospitals in Kigali');
  const seedJob = (await ben.call('/runs', { plan: kigaliOsm.plan, task: kigaliOsm.task, async: true })).job ?? null;
  let fc = null;
  if (seedJob) {
    const j = await waitJob(ben, seedJob.id, 'Kigali facilities');
    const run = (await ben.call(`/runs/${j.items[0].runId}`)).run;
    const file = Object.values(run.evidence.at(-1)?.outputs ?? {})[0]?.file;
    if (file) fc = await ben.file(file).catch((e) => (console.log('  file:', file, String(e).slice(0, 160)), null));
    else console.log('  outputs:', JSON.stringify(run.evidence.at(-1)?.outputs).slice(0, 300));
  }
  check('facility file prepared from a real run', fc?.features?.length > 0, fc ? `${fc.features.length} features` : 'no features');
  const folder = join(OUT, `ws-${STAMP}`);
  mkdirSync(join(folder, 'data'), { recursive: true });
  writeFileSync(join(folder, 'data', 'kigali-facilities.geojson'), JSON.stringify(fc ?? { type: 'FeatureCollection', features: [] }));
  const made = await ben.call(`/projects/${pid}/workspaces`, { kind: 'local', name: `field-${STAMP}` });
  const ws = made.workspace;
  const port = 8880 + Math.floor(Math.random() * 60);
  // The connect token goes to the node on its command line, as the app's own connect command does; it is not logged.
  localNode = spawn(PY, ['geonode/local.py', 'serve', folder, '--geoharness', API, '--workspace', ws.id, '--token', made.token, '--port', String(port), '--host', '127.0.0.1'], { env: { ...process.env, GH_LOCAL_HOST: '127.0.0.1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let nodeLog = '';
  localNode.stdout.on('data', (d) => (nodeLog += d)); localNode.stderr.on('data', (d) => (nodeLog += d));
  let mine = null;
  for (let i = 0; i < 40 && !mine?.node?.online; i++) { await sleep(1500); mine = (await ben.call(`/projects/${pid}/workspaces`)).workspaces.find((w) => w.id === ws.id); }
  check('local workspace node is online', mine?.node?.online, mine?.node?.online ? mine.node.id : nodeLog.replace(/ghw_\w+/g, 'ghw_…').slice(-300));
  const localId = mine?.node?.id ?? ws.node?.id;
  const list = async (c) => new Map(((await c.call('/cards')).cards ?? []).map((x) => [x.id, x]));
  let cards;
  // A file becomes a data card once its owner says what it holds (a GeoKG concept): here, hospitals.
  // (The node lists its files a moment after it connects.)
  for (let i = 0; i < 30 && !(mine?.resources ?? []).length; i++) { await sleep(1500); mine = (await ben.call(`/projects/${pid}/workspaces`)).workspaces.find((w) => w.id === ws.id); }
  const res = (mine?.resources ?? []).find((r) => /kigali/.test(r.name ?? r.path ?? r.id ?? ''));
  if (res && !res.cardId) await ben.call(`/workspaces/${ws.id}/concepts`, { resource: res.id, concept: 'facility.hospital' }, 'PUT').catch((e) => console.log('  concept:', e.message));
  else if (!res) console.log('  resources:', JSON.stringify(mine?.resources ?? null).slice(0, 300));
  cards = await list(ben);
  const localCard = [...cards.values()].find((c) => c.extensions?.workspace?.id === ws.id);
  check('the file is a private data card of its owner', !!localCard, localCard?.id);
  check('…and nobody else sees it, not even the project owner', localCard && ![...(await list(lead)).keys()].includes(localCard.id) && ![...(await list(ana)).keys()].includes(localCard.id));
  check('…nor its node', !(await lead.call('/board')).nodes.some((n) => n.id === localId));
  record.local = { workspace: ws.id, node: localId, card: localCard?.id, folder };

  stage('3 · Decomposition');
  const cities = ['Nairobi', 'Kampala', 'Kigali', 'Wuhan'];
  const study = (await lead.call('/health')).area;
  const q = (city) => `Hospitals per 100,000 people by district in ${city}`;
  const root = await lead.call('/board', { title: 'Hospitals per 100,000 people by district — four cities', brief: 'One part per city. Nairobi: lead. Kampala and Wuhan: analyst. Kigali: field analyst, with their own facility list. Merge when all four are accepted.' });
  const parts = {};
  for (const city of cities) {
    // Wuhan has regional layers on the data node gh-data-01 (population, districts): the lead picks them as assets.
    // (The study area drawn on the map is central Wuhan, which is what those layers cover.)
    const { task, plan } = city === 'Wuhan' ? await planFor(lead, 'Hospitals per 100,000 people by district', ['gc:data/worldpop-2020', 'gc:data/admin-districts'], { selection: study.name.en, bbox: study.bbox }) : await planFor(lead, q(city));
    if (city === 'Wuhan') {
      // The area comes from the map, without a place name: the planner still has to know it lies in China, where a
      // district is a county-level unit, and take the boundaries from the regional node (the global one has none here).
      const zones = [...new Set(plan.steps.map((s) => s.inputs.zones).filter(Boolean))];
      check('the Wuhan plan takes its districts from the regional node', zones.length === 1 && zones[0] === 'card:gc:data/admin-districts', zones.join(', '));
    }
    const part = await lead.call('/board', { title: city, parentId: root.id, task, plan });
    parts[city] = { id: part.id, task, plan, nodes: [...new Set(plan.steps.flatMap((s) => [nodeOf(cards, s.cardId), ...Object.values(s.inputs).filter((r) => r.startsWith('card:')).map((r) => nodeOf(cards, r.slice(5).split('@')[0]))]))] };
    console.log(`  ${city}: ${plan.steps.length} steps on ${parts[city].nodes.join(', ')}`);
  }
  check('data and operators of every part are on different nodes', Object.values(parts).every((p) => p.nodes.includes('gh-compute-01') && p.nodes.length >= 2));
  check('the Wuhan part reads the regional data node', parts.Wuhan.nodes.includes('gh-data-01'), parts.Wuhan.nodes.join(', '));
  check('the other parts read the global public-goods node', ['Nairobi', 'Kampala', 'Kigali'].every((c) => parts[c].nodes.includes('ggpg')));
  // A task that waits for a part: terrain for Nairobi, once Nairobi's access figures are accepted.
  const slopeSpec = await planFor(lead, 'slope by district in Nairobi');
  const slope = await lead.call('/board', { title: 'Mean slope by district in Nairobi (after the Nairobi part)', task: slopeSpec.task, plan: slopeSpec.plan, dependsOn: [parts.Nairobi.id] });
  check('the dependent task is blocked', slope.status === 'blocked', slope.status);
  check('…and its operator is on another node than the one that maps it', slopeSpec.plan.steps.some((s) => nodeOf(cards, s.cardId) === 'ggpg') && slopeSpec.plan.steps.some((s) => nodeOf(cards, s.cardId) === 'gh-compute-01'));
  // A task split by value: the same plan for two map classifications (a sweep, merged as a series).
  const density = await planFor(ana, 'Population density by district in Nairobi');
  const sweep = await ana.call('/board', { title: 'Population density by district in Nairobi — classes', task: density.task, plan: density.plan });
  const mapStep = density.plan.steps.find((s) => s.cardId === 'gc:operator/choropleth');
  const split = mapStep ? await ana.refused(`/board/${sweep.id}/split`, { by: 'param', vary: `param:${mapStep.id}.classes`, values: [4, 6] }) : { status: 0, message: 'no map step' };
  check('a task splits by a parameter value into parts', split.status === 200, split.message);
  await snapshot(lead, 'after decomposition');

  stage('4 · Coordination: who does what, on which nodes');
  await lead.call(`/board/${parts.Nairobi.id}/claim`, {});
  await lead.call(`/board/${parts.Kampala.id}/claim`, { assignee: ana.id });
  await ana.call(`/board/${parts.Wuhan.id}/claim`, {});
  await ben.call(`/board/${parts.Kigali.id}/claim`, {});
  check('a part already taken cannot be claimed by someone else', (await ana.refused(`/board/${parts.Kigali.id}/claim`, {})).status === 409);
  check('an editor cannot assign other people', (await ana.refused(`/board/${parts.Nairobi.id}/claim`, { assignee: ben.id })).status === 403);
  check('nobody runs a part claimed by someone else', (await ana.refused(`/board/${parts.Kigali.id}/run`, {})).status === 403);
  check('a blocked task does not run', (await lead.refused(`/board/${slope.id}/run`, {})).status === 409);
  await lead.call(`/board/${root.id}/nodes`, { coordinator: 'geoharness', workers: ['ggpg', 'gh-compute-01'] });
  await lead.call(`/board/${parts.Wuhan.id}/nodes`, { workers: ['gh-data-01', 'ggpg', 'gh-compute-01'] });
  check('someone else cannot put a member\'s computer to work', [400, 403].includes((await lead.refused(`/board/${parts.Nairobi.id}/nodes`, { workers: [localId, 'gh-compute-01'] })).status));
  await ben.call(`/board/${parts.Kigali.id}/nodes`, { workers: [localId, 'ggpg', 'gh-compute-01'] });
  check('a part is held to its workers', (await ana.refused(`/board/${parts.Wuhan.id}/nodes`, { workers: ['gh-compute-01'] }).then(async () => ana.refused(`/board/${parts.Wuhan.id}/run`, {}))).status === 409);
  await ana.call(`/board/${parts.Wuhan.id}/nodes`, { workers: ['gh-data-01', 'ggpg', 'gh-compute-01'] });
  await lead.call(`/board/${root.id}/messages`, { text: 'Parts assigned. Kigali uses the field list; please save it as a new plan version before running.' });

  stage('5 · Two people edit one plan (versions, three-way merge)');
  const kig = parts.Kigali;
  // The lead changes the map (6 classes) while the field analyst, from the same version, swaps the hospital source.
  const leadEdit = structuredClone(kig.plan);
  const lm = leadEdit.steps.find((s) => s.cardId === 'gc:operator/choropleth'); if (lm) lm.params = { ...lm.params, classes: 6 };
  const v2 = await lead.call(`/board/${kig.id}/plan`, { plan: leadEdit, base: 1, note: 'six classes on the map' });
  const benEdit = structuredClone(kig.plan);
  const count = benEdit.steps.find((s) => s.cardId === 'gc:operator/point-count');
  if (count && localCard) count.inputs.points = `card:${localCard.id}`;
  const v3 = await ben.call(`/board/${kig.id}/plan`, { plan: benEdit, base: 1, note: 'hospitals from my own facility list' });
  const head = (await ben.call(`/board/${kig.id}`)).plan;
  check('both edits are in the head version, no conflict', head.steps.find((s) => s.cardId === 'gc:operator/choropleth')?.params.classes === 6 && head.steps.find((s) => s.cardId === 'gc:operator/point-count')?.inputs.points === `card:${localCard?.id}` && !v3.conflicts?.length, `v${v2.version?.v} then v${v3.version?.v}; conflicts: ${v3.conflicts?.length ?? 0}`);
  const clash = structuredClone(kig.plan);
  const cm = clash.steps.find((s) => s.cardId === 'gc:operator/choropleth'); if (cm) cm.params = { ...cm.params, classes: 3 };
  const v4 = await ana.call(`/board/${kig.id}/plan`, { plan: clash, base: 1, note: 'three classes' });
  check('the same step changed twice is reported as a conflict, the head is kept', v4.conflicts?.length === 1 && (await ben.call(`/board/${kig.id}`)).plan.steps.find((s) => s.cardId === 'gc:operator/choropleth')?.params.classes === 6, (v4.conflicts ?? []).join(', '));

  stage('6 · Running: each person their parts, on the nodes that hold the data and the operators');
  const started = [];
  started.push({ city: 'Nairobi', by: lead, job: (await lead.call(`/board/${parts.Nairobi.id}/run`, {})).job });
  // Running the whole task as the analyst starts the analyst's own open parts together (Kampala and Wuhan).
  started.push({ city: 'Kampala+Wuhan', by: ana, job: (await ana.call(`/board/${root.id}/run`, {})).job });
  started.push({ city: 'Kigali', by: ben, job: (await ben.call(`/board/${parts.Kigali.id}/run`, {})).job });
  check('the analyst\'s two parts run as one job', started[1].job.items.length === 2, `${started[1].job.items.length} items`);
  await snapshot(lead, 'while running');
  for (const s of started) s.done = await waitJob(s.by, s.job.id, s.city);
  const afterRun = await snapshot(lead, 'after the runs');
  const rootView = afterRun.tasks.find((t) => t.id === root.id);
  for (const city of cities) {
    const p = rootView.parts.find((x) => x.id === parts[city].id);
    const runId = p.lastRun?.runId;
    const owner = city === 'Nairobi' ? lead : city === 'Kigali' ? ben : ana;
    const run = runId ? (await owner.call(`/runs/${runId}`)).run : null;
    noteRun(run, city, owner.name, cards);
    const nodes = run ? [...new Set(run.evidence.map((e) => e.nodeId))] : [];
    check(`${city} ran`, p.status === 'review' && run?.status === 'succeeded', run ? `${run.evidence.filter((e) => e.status === 'ok').length}/${run.evidence.length} steps on ${nodes.join(', ')}` : p.lastRun?.status ?? p.status);
    parts[city].runId = runId; parts[city].run = run;
  }
  const kRun = parts.Kigali.run;
  const kRead = kRun?.evidence.flatMap((e) => e.checks).find((c) => c.name === `read:${localCard?.id}`);
  check('Kigali read the member\'s file from their own node', !!kRead?.ok, kRead?.detail ?? 'no read of the local card in the evidence');
  // Movement control: the file stays on the member's computer, so the count ran there and only the counts came back.
  const kCount = kRun?.evidence.find((e) => e.cardId === 'gc:operator/point-count');
  check('…in place: the count ran on that node, and the file did not move', kCount?.nodeId === localId && kCount.movement?.planned === 'gh-compute-01' && /did not leave/.test(kRead?.detail ?? '') && !(kRun?.evidence ?? []).flatMap((e) => e.movement?.moves ?? []).some((m) => m.cardId === localCard?.id), kCount ? `point-count on ${kCount.nodeId} (planned ${kCount.movement?.planned ?? 'there'})` : 'no count step');
  const wReads = (parts.Wuhan.run?.evidence ?? []).flatMap((e) => e.checks).filter((c) => c.name.startsWith('read:') && c.ok).map((c) => nodeOf(cards, c.name.slice(5)));
  check('Wuhan computed on gh-compute-01 from data on gh-data-01 and ggpg', wReads.includes('gh-data-01') && wReads.includes('ggpg') && parts.Wuhan.run?.evidence.some((e) => e.nodeId === 'gh-compute-01'), `reads from ${[...new Set(wReads)].join(', ')}`);
  record.kigaliRunAsLead = (await lead.refused(`/runs/${parts.Kigali.runId}`)).status;

  stage('7 · Acceptance, the dependency, and the dependent task');
  for (const city of cities) {
    const owner = city === 'Nairobi' ? lead : city === 'Kigali' ? ben : ana;
    if (parts[city].runId && parts[city].run?.status === 'succeeded') await owner.call(`/board/${parts[city].id}/accept`, { runId: parts[city].runId });
  }
  const b7 = await snapshot(lead, 'after acceptance');
  const slopeNow = b7.tasks.find((t) => t.id === slope.id);
  check('the dependent task opened when Nairobi was accepted', slopeNow.status === 'open', slopeNow.status);
  const sj = await waitJob(lead, (await lead.call(`/board/${slope.id}/run`, {})).job.id, 'slope');
  const sRun = (await lead.call(`/runs/${sj.items[0].runId}`)).run;
  noteRun(sRun, 'Slope (Nairobi)', lead.name, cards);
  check('slope: operator on ggpg, zonal mean and maps on gh-compute-01', sRun.status === 'succeeded' && sRun.evidence.some((e) => e.nodeId === 'ggpg' && e.cardId.includes('wbt.')) && sRun.evidence.some((e) => e.nodeId === 'gh-compute-01'), sRun.evidence.map((e) => `${e.stepId}@${e.nodeId}:${e.status}`).join(' '));
  if (sRun.status === 'succeeded') await lead.call(`/board/${slope.id}/accept`, { runId: sRun.id });
  if (split.status === 200) {
    const swJob = await waitJob(ana, (await ana.call(`/board/${sweep.id}/run`, {})).job.id, 'sweep');
    check('the two sweep parts ran as one job', swJob.items.length === 2 && swJob.items.every((i) => i.status === 'succeeded'), swJob.items.map((i) => i.status).join(', '));
    const sv = (await ana.call(`/board/${sweep.id}`)).task;
    for (const p of sv.parts) if (p.lastRun?.runId && p.lastRun.status === 'succeeded') await ana.call(`/board/${p.id}/accept`, { runId: p.lastRun.runId });
  }

  stage('8 · Merge and report');
  const merged = await lead.call(`/board/${root.id}/merge`, {});
  const m = merged.merge;
  check('four parts merged into one result', m.parts.length === 4 && m.zones > 0, `v${m.v}: ${m.zones} zones from ${m.parts.map((p) => p.label).join(', ')} (${m.mode}); conflicts ${m.conflicts.length}`);
  const mergedData = await lead.call(`/board/${root.id}/merges/${m.v}`);
  const rep = await lead.call(`/board/${root.id}/report?format=json`).catch((e) => ({ error: e.message }));
  check('the merged result and its report can be read back', !!mergedData && !rep.error, rep.error ?? '');
  if (split.status === 200) {
    const sm = await ana.refused(`/board/${sweep.id}/merge`, {});
    check('the sweep merges as a series', sm.status === 200, sm.message);
  }
  const final = await snapshot(lead, 'final');
  const fr = final.tasks.find((t) => t.id === root.id);
  check('the task reports 100 % with 4/4 parts done', fr.progress.fraction === 1 && fr.progress.done === 4, `${fr.progress.done}/${fr.progress.parts}`);
  const thread = (await lead.call(`/board/${root.id}`)).events;
  record.thread = thread.map((e) => ({ at: e.at, by: e.by.name, kind: e.kind, text: e.text }));
  check('the thread tells the whole story', ['claim', 'node', 'run', 'status'].every((k) => thread.some((e) => e.kind === k)), `${thread.length} events`);

  stage('9 · Persistence');
  const before = { tasks: final.tasks.map((t) => [t.id, t.status, t.progress.fraction, t.parts.length, t.merges.length, t.versions.length]), events: thread.length, run: parts.Nairobi.runId };
  if (typeof arg('restart-cmd') === 'string') {
    await sleep(1500);
    execSync(String(arg('restart-cmd')), { stdio: 'ignore', shell: '/bin/zsh' });
    let up = false;
    for (let i = 0; i < 60 && !up; i++) { await sleep(1500); up = await fetch(`${API}/api/health`).then((r) => r.ok, () => false); }
    check('the API came back after a restart', up);
    const again = await lead.call('/board');
    const after = { tasks: again.tasks.map((t) => [t.id, t.status, t.progress.fraction, t.parts.length, t.merges.length, t.versions.length]), events: (await lead.call(`/board/${root.id}`)).events.length, run: (await lead.call(`/runs/${before.run}`)).run?.id };
    check('board, parts, plan versions, merges, thread and runs are the same after the restart', JSON.stringify(after) === JSON.stringify(before), `${after.tasks.length} tasks, ${after.events} events`);
    check('the merged result is still readable', !!(await lead.call(`/board/${root.id}/merges/${m.v}`)));
  } else console.log('  (no --restart-cmd: restart not tested)');
  const walk = (d) => (existsSync(d) ? readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)])) : []);
  await sleep(4000);
  const kept = walk(join(folder, 'tasks')).concat(walk(join(folder, 'reports')));
  check('the member\'s folder holds the records of their own run', kept.some((f) => f.endsWith('manifest.json')), `${kept.length} files under tasks/ and reports/`);
  record.local.files = kept.map((f) => f.replace(folder + '/', ''));
  record.ids = { root: root.id, slope: slope.id, sweep: sweep.id, parts: Object.fromEntries(cities.map((c) => [c, parts[c].id])) };
} catch (e) {
  check('scenario completed', false, e.stack?.split('\n').slice(0, 3).join(' | ') ?? String(e));
} finally {
  if (localNode && !arg('keep-node')) localNode.kill();
  record.finishedAt = new Date().toISOString();
  record.passed = record.checks.filter((c) => c.ok).length; record.failed = record.checks.filter((c) => !c.ok).length;
  mkdirSync(OUT, { recursive: true });
  const file = join(OUT, `collab-${STAMP}.json`);
  writeFileSync(file, JSON.stringify(record, null, 2));
  console.log(`\n${record.passed} passed, ${record.failed} failed · record: ${file}`);
  process.exit(record.failed ? 1 : 0);
}
