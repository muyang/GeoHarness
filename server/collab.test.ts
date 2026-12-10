import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { GeoCard, Plan, Run } from '../shared/schema/index.ts';
import { merge3 } from './collab.ts';
import { checkCompute, limitsOf, PLANS } from './plans.ts';
import { toSdkGeoCard } from './publish.ts';
import { buildReport, nodeKind, reportHtml, reportMarkdown } from './report.ts';
import { bindingTarget } from './sdk/geonexus.ts';
import { allCards, canSee, privateOwner } from './store.ts';
import { rowsToFeatures } from './workspaces.ts';

const step = (id: string, cardId: string, params: Record<string, unknown> = {}, inputs: Record<string, string> = {}) => ({ id, cardId, params, inputs });
const plan = (steps: ReturnType<typeof step>[]): Plan => ({ id: 'p', taskId: 't', steps, assumptions: [] } as unknown as Plan);

test('merge3 takes one-sided changes and reports two-sided ones', () => {
  const base = plan([step('s1', 'a', { k: 1 }), step('s2', 'b', { k: 1 }), step('s3', 'c')]);
  const head = plan([step('s1', 'a', { k: 2 }), step('s2', 'b', { k: 5 }), step('s3', 'c')]); // a teammate changed s1 and s2
  const mine = plan([step('s1', 'a', { k: 1 }), step('s2', 'b', { k: 9 }), step('s4', 'd')]); // I changed s2, dropped s3, added s4
  const m = merge3(base, head, mine);
  const byId = new Map(m.plan.steps.map((s) => [s.id, s]));
  assert.deepEqual(byId.get('s1')!.params, { k: 2 }, 'head-only change kept');
  assert.deepEqual(byId.get('s2')!.params, { k: 5 }, 'conflict keeps head');
  assert.deepEqual(m.conflicts, ['s2']);
  assert.ok(!byId.has('s3'), 'deleted on my side only: deleted');
  assert.ok(byId.has('s4'), 'added on my side: added');
  assert.deepEqual(m.taken.sort(), ['s3', 's4']);
});

test('merge3 with no edits on either side is the head', () => {
  const p = plan([step('s1', 'a')]);
  const m = merge3(p, p, p);
  assert.deepEqual(m.plan.steps, p.steps);
  assert.equal(m.conflicts.length, 0);
});

test('CSV rows with lon/lat become points; without them, no features', () => {
  const f = rowsToFeatures(['site', 'lon', 'lat', 'score'], [{ site: 'A', lon: '114.3', lat: '30.5', score: '3' }, { site: 'B', lon: 'x', lat: '1', score: '1' }]);
  assert.equal(f?.length, 1);
  assert.deepEqual(f![0].geometry, { type: 'Point', coordinates: [114.3, 30.5] });
  assert.equal(f![0].properties!.score, 3);
  assert.equal(rowsToFeatures(['a', 'b'], [{ a: 1, b: 2 }]), null);
});

test('a workspace card is visible to its owner only, not to admins or project members', () => {
  const card = { id: 'gc:data/ws.x.y', source: 'local', status: 'draft', extensions: { workspace: { owner: 'u_owner' } } } as unknown as GeoCard;
  assert.equal(privateOwner(card), 'u_owner');
  assert.equal(canSee(card, { id: 'u_owner', role: 'member' }), true);
  assert.equal(canSee(card, { id: 'u_admin', role: 'admin' }), false);
  assert.equal(canSee(card, { id: 'u_rev', role: 'reviewer' }), false);
  assert.equal(canSee(card, undefined), false);
});

test('plans: free is smaller than pro, pro than team; limits are enforced', () => {
  for (const k of Object.keys(PLANS.free.limits) as (keyof typeof PLANS.free.limits)[]) {
    if (k === 'retentionDays') continue;
    assert.ok(PLANS.free.limits[k] <= PLANS.pro.limits[k] && PLANS.pro.limits[k] <= PLANS.team.limits[k], k);
  }
  const u = { id: 'u_nobody', name: 'n', passwordHash: '', role: 'member' as const, createdAt: '' };
  assert.equal(limitsOf(u).concurrentJobs, PLANS.free.limits.concurrentJobs);
  assert.throws(() => checkCompute(u, 1, PLANS.free.limits.concurrentJobs), /job/);
  assert.throws(() => checkCompute(u, PLANS.free.limits.runsPerDay + 1, 0), /runs used/);
  assert.doesNotThrow(() => checkCompute({ ...u, plan: 'team' }, 1, 1));
});

// A run made by hand: a platform data read, a platform operator, a third-party-free path.
const data = allCards().find((c) => c.type === 'data' && bindingTarget(c)?.node === 'gh-data-01')!;
const op = allCards().find((c) => c.id === 'gc:operator/choropleth')!;
const now = Date.now();
const iso = (ms: number) => new Date(now + ms).toISOString();
const run: Run = {
  id: 'run_test1', taskId: 'task_t', planId: 'plan_t', status: 'succeeded', acceptance: {}, createdAt: iso(0), userId: 'u_x',
  evidence: [{
    stepId: 's1', cardId: op.id, version: op.version, nodeId: 'gh-compute-01', status: 'ok', startedAt: iso(0), finishedAt: iso(3000), assumptions: ['Area assumed.'], simulated: false,
    checks: [{ name: `read:${data.id}`, ok: true, detail: 'x' }, { name: 'transfer', ok: true, detail: '1 result file (2.50 MB) fetched from gh-compute-01' }, { name: 'warning:partial', ok: true, detail: 'covers 80%' }],
    outputs: { map: { uri: 'x', summary: '3 zones', geojson: { type: 'FeatureCollection', features: [{ properties: { name_en: 'A', value: 3 } }, { properties: { name_en: 'B', value: 1 } }, { properties: { name_en: 'C', value: 2 } }] } } },
  }],
} as unknown as Run;
const plans = new Map([['plan_t', { id: 'plan_t', taskId: 'task_t', steps: [{ id: 's1', cardId: op.id, params: {}, inputs: { zones: `card:${data.id}` } }], assumptions: [] } as unknown as Plan]]);

test('a report credits nodes, cites every card and lists caveats', () => {
  const r = buildReport([{ run }], { plans });
  assert.deepEqual(r.contributions.map((c) => `${c.node}:${c.kind}`).sort(), ['gh-compute-01:platform', 'gh-data-01:platform']);
  const compute = r.contributions.find((c) => c.node === 'gh-compute-01')!;
  assert.equal(compute.steps.length, 1);
  assert.equal(compute.bytesIn, 2.5e6);
  assert.equal(compute.share, 100);
  assert.equal(r.contributions.find((c) => c.node === 'gh-data-01')!.reads[0], data.id);
  assert.deepEqual(r.citations.map((c) => c.cardId), [op.id, data.id]);
  assert.deepEqual(r.method[0].cites, [1, 2]);
  assert.deepEqual(r.flows, [{ from: 'gh-data-01', to: 'gh-compute-01', items: 1, what: [r.citations[1].name] }]);
  assert.deepEqual(r.results[0].top.map((z) => z.name), ['A', 'C', 'B']);
  assert.ok(r.caveats.some((c) => c.includes('covers 80%')));
  assert.deepEqual(r.assumptions, ['Area assumed.']);
  const md = reportMarkdown(r);
  for (const h of ['## Results', '## Contributions', '## Method', '## References', '[1]', '[2]']) assert.ok(md.includes(h), h);
  assert.match(reportHtml(r), /<table>.*<th>Node<\/th>/s);
  assert.ok(reportMarkdown(buildReport([{ run }], { plans, lang: 'zh-CN' })).includes('## 各节点贡献'));
});

test('an exported report carries the Story panel: story, figures (map, ranking) and every zone', () => {
  const sq = (x: number) => ({ type: 'Polygon', coordinates: [[[114 + x, 30], [114.1 + x, 30], [114.1 + x, 30.1], [114 + x, 30.1], [114 + x, 30]]] });
  const mapped = structuredClone(run);
  mapped.evidence[0].cardId = 'gc:operator/zonal-stats'; // the choropleth step only draws what another step computed
  (mapped.evidence[0].outputs.map as { geojson: { features: { geometry?: unknown }[] } }).geojson.features.forEach((f, i) => { f.geometry = sq(i * 0.1); });
  const r = buildReport([{ run: mapped }], { plans, figures: true });
  const f = r.results[0].figures!;
  assert.deepEqual(f.figures.map((x) => x.kind), ['map', 'ranking']);
  assert.match(f.figures[0].svg, /^<svg [^>]*viewBox="0 0 720 \d+"/);
  assert.equal(f.figures[0].svg.match(/<path d="[^"]+" fill="#[0-9a-f]{6}" stroke="#ffffff"/g)?.length, 3); // one polygon per zone
  assert.deepEqual(f.table.rows.map((row) => row[0]), ['A', 'C', 'B']);
  assert.ok(f.story.some((p) => p.key === 'overview'));
  const md = reportMarkdown(r);
  assert.match(md, /!\[Figure 1\. Map[^\]]*\]\(data:image\/svg\+xml;base64,/);
  assert.ok(md.includes('### All zones (3)'));
  const html = reportHtml(r);
  assert.match(html, /<figure><svg [^>]*>.*<\/svg><figcaption>Figure 1\. Map/s);
  assert.match(html, /<td class="num">3<\/td>/);
  // Citations and cards do not need the figures.
  assert.equal(buildReport([{ run: mapped }], { plans }).results[0].figures, undefined);
});

test('node kinds: platform, third party, local workspace, GeoHarness', () => {
  assert.equal(nodeKind('gh-compute-01'), 'platform');
  assert.equal(nodeKind('ggpg'), 'third_party');
  assert.equal(nodeKind('local-1234abcd'), 'local');
  assert.equal(nodeKind('geoharness'), 'geoharness');
});

test('a published result is a valid GeoNexus-SDK GeoCard 1.1', (t) => {
  const card = {
    id: 'gc:data/result.test-abc123', version: '1.0.0', type: 'data', source: 'local', status: 'review',
    extensions: { published: { file: 'x.geojson', run: run.id, at: iso(0) }, provenance: { run: run.id, plan: 'plan_t', report: `/api/runs/${run.id}/report?format=html`, data: [{ id: data.id, version: data.version }], steps: [{ step: 's1', card: `${op.id}@${op.version}`, node: 'gh-compute-01' }] } },
    discoverable: { name: { en: 'Test result' }, summary: { en: 'A result.' }, topics: [], concepts: ['indicator.value'], keywords: ['result'], coverage: { bbox: [1, 2, 3, 4] }, provider: { id: 'u', name: 'Tester', node: 'geoharness' }, license: 'CC-BY-4.0' },
    invocable: { binding: { protocol: 'local', uri: 'result:x.geojson' }, auth: 'public', inputs: [], params: [], outputs: [{ required: true, name: 'features', kind: 'vector', geometry: 'polygon', crs: 'EPSG:4326', semantic: 'indicator.value' }] },
    verifiable: { reports: [{ title: 'report', uri: '/api/runs/run_test1/report' }] },
  } as unknown as GeoCard;
  const sdk = toSdkGeoCard(card, buildReport([{ run }], { plans }));
  assert.equal(sdk.geocard_version, '1.1');
  assert.equal(sdk.id, 'gh.data.result.test-abc123');
  assert.equal(sdk.license, 'CC-BY-4.0');
  assert.ok((sdk.citation as { references: string[] }).references.some((r) => r.startsWith('[1]')));
  // Validate with the SDK's own JSON Schema when the SDK and jsonschema are installed.
  const schema = join(process.env.HOME ?? '', 'Repos/GeoNexus-SDK/schemas/geocard.schema.json');
  const py = new URL('../.venv/bin/python', import.meta.url).pathname;
  if (!existsSync(schema) || !existsSync(py)) return t.skip('GeoNexus-SDK schema or venv not found');
  const dir = mkdtempSync(join(tmpdir(), 'gc-'));
  writeFileSync(join(dir, 'card.json'), JSON.stringify(sdk));
  const out = execFileSync(py, ['-I', '-c', 'import json,sys,jsonschema; s=json.load(open(sys.argv[1])); c=json.load(open(sys.argv[2])); errs=[e.message for e in jsonschema.Draft202012Validator(s).iter_errors(c)]; print(json.dumps(errs))', schema, join(dir, 'card.json')], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out), []);
});


test('a plan edited after planning is shared as edited, not swapped for the plan first saved under its id', async () => {
  const { state } = await import('./store.ts');
  const { createTask, headPlan } = await import('./collab.ts');
  const u = state.users[0] ?? { id: 'u_test', name: 'tester', role: 'member' };
  const base = state.plans.find((p) => p.steps.length > 1) ?? { id: 'plan_fixture', taskId: 'task_fixture', steps: [{ id: 's1', cardId: 'gc:operator/choropleth', inputs: { features: 'card:gc:data/admin-districts' }, params: { classes: 5 } }], assumptions: [], createdAt: new Date().toISOString() };
  if (!state.plans.includes(base as never)) state.plans.push(base as never);
  const task = { id: `task_${Date.now()}`, utterance: 'x', goal: { value: 'indicator.population' } } as never;
  const edited = structuredClone(base) as typeof base;
  edited.steps[0] = { ...edited.steps[0], params: { ...edited.steps[0].params, classes: 7 } };
  const t = createTask(u as never, 'p_test', { title: 'edited plan', task, plan: edited as never });
  assert.equal(headPlan(t)!.steps[0].params.classes, 7);
  assert.notEqual(headPlan(t)!.id, base.id);
  assert.equal(state.plans.find((p) => p.id === base.id)!.steps[0].params.classes, base.steps[0].params.classes, 'the original is untouched');
});
