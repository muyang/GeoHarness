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
import { runFigures } from './report-figures.ts';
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
  // The map says where it is and how to read it: north arrow, scale bar, coordinates and a legend.
  assert.match(f.figures[0].svg, />N<\/text>/);
  assert.match(f.figures[0].svg, /\d+ k?m<\/text>/);
  assert.match(f.figures[0].svg, /°E<\/text>.*°N<\/text>/s);
  assert.match(f.figures[0].svg, /linearGradient/);
});

test('the report maps every layer a run made: the picture of a grid, features without values, the area boundary', () => {
  const sq = (x: number) => ({ type: 'Polygon', coordinates: [[[114 + x, 30], [114.1 + x, 30], [114.1 + x, 30.1], [114 + x, 30.1], [114 + x, 30]]] });
  const r2 = structuredClone(run);
  r2.evidence[0].cardId = 'gc:operator/zonal-stats';
  (r2.evidence[0].outputs.map as { geojson: { features: { geometry?: unknown }[] } }).geojson.features.forEach((x, i) => { x.geometry = sq(i * 0.1); });
  const extra = structuredClone(r2.evidence[0]);
  extra.stepId = 'px'; extra.cardId = 'gc:operator/water-extent';
  extra.outputs = {
    extent: { ...structuredClone(Object.values(r2.evidence[0].outputs)[0]), geojson: undefined, raster: { url: '/api/files/runs/x/px/image.png', coordinates: [[114, 30.1], [114.3, 30.1], [114.3, 30], [114, 30]] },
      style: { title: 'Water', classes: [{ value: 1, label: 'water', color: '#2563eb' }] } },
    stops: { ...structuredClone(Object.values(r2.evidence[0].outputs)[0]), geojson: { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [114.05, 30.05] } }, { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [114.15, 30.05] } }] } },
  } as never;
  r2.evidence.push(extra);
  const outline = { geojson: { type: 'Polygon', coordinates: [[[114, 30], [114.3, 30], [114.3, 30.1], [114, 30.1], [114, 30]]] }, name: 'Testland' };
  const F = runFigures(r2, plans.get(r2.planId) ?? null, { outline, image: (u) => u })!;
  const maps = F.figures.filter((x) => x.kind === 'map');
  assert.equal(maps.length, 2); // the zones, then the picture
  for (const m of maps) {
    assert.equal(m.svg.match(/<circle [^>]*r="3.2"/g)?.length, 2); // both points on each map
    assert.match(m.svg, /Study area boundary: Testland/);
    assert.match(m.svg, />N<\/text>/);
  }
  assert.match(maps[1].svg, /<image href="\/api\/files\/runs\/x\/px\/image.png"/);
  assert.match(maps[1].svg, /Water:<\/text>.*>water<\/text>/s);
  assert.match(maps[1].svg, /Zone borders \(3\)/);
  // Without the picture's file nothing is drawn for it, and the rest still is.
  assert.equal(runFigures(r2, plans.get(r2.planId) ?? null, { outline, image: () => null })!.figures.filter((x) => x.kind === 'map').length, 1);
});

test('node kinds: platform, third party, local workspace, GeoHarness', () => {
  assert.equal(nodeKind('gh-compute-01'), 'platform');
  assert.equal(nodeKind('ggpg'), 'third_party');
  assert.equal(nodeKind('local-1234abcd'), 'local');
  assert.equal(nodeKind('geoharness'), 'geoharness');
});

test('a published result is a valid GeoNexus-SDK GeoCard (1.1 with SDK 1.2.0, 1.0 for older readers)', async (t) => {
  const card = {
    id: 'gc:data/result.test-abc123', version: '1.0.0', type: 'data', source: 'local', status: 'review',
    extensions: { published: { file: 'x.geojson', run: run.id, at: iso(0) }, provenance: { run: run.id, plan: 'plan_t', report: `/api/runs/${run.id}/report?format=html`, data: [{ id: data.id, version: data.version }], steps: [{ step: 's1', card: `${op.id}@${op.version}`, node: 'gh-compute-01' }] } },
    discoverable: { name: { en: 'Test result' }, summary: { en: 'A result.' }, topics: [], concepts: ['indicator.value'], keywords: ['result'], coverage: { bbox: [1, 2, 3, 4], vertical: { min: 2, max: 310, unit: 'm' } }, provider: { id: 'u', name: 'Tester', node: 'geoharness' }, license: 'CC-BY-4.0' },
    invocable: { binding: { protocol: 'local', uri: 'result:x.geojson' }, auth: 'public', inputs: [], params: [], outputs: [{ required: true, name: 'features', kind: 'vector', geometry: 'polygon', crs: 'EPSG:4326', semantic: 'indicator.value' }] },
    verifiable: { reports: [{ title: 'report', uri: '/api/runs/run_test1/report' }] },
  } as unknown as GeoCard;
  const report = buildReport([{ run }], { plans });
  const { homeVersion, installedSdk } = await import('./sdk/cardversion.ts');
  // At home the card is written as the highest version the installed SDK knows: GeoCard 1.1 with SDK 1.2.0.
  const own = toSdkGeoCard(card, report);
  assert.equal(own.geocard_version, homeVersion());
  if (installedSdk()?.startsWith('1.2')) assert.equal(homeVersion(), '1.1');
  const v11 = toSdkGeoCard(card, report, '1.1');
  assert.equal(v11.geocard_version, '1.1');
  assert.equal(v11.id, 'gh.data.result.test-abc123');
  assert.equal(v11.license, 'CC-BY-4.0');
  assert.ok((v11.citation as { references: string[] }).references.some((r) => r.startsWith('[1]')));
  // GeoCard 1.1: what a port means (concept, CRS), and the vertical extent.
  const port = (v11.outputs as { format?: string; semantics?: { concept?: string; crs?: string } }[])[0];
  assert.equal(port.format, 'application/geo+json');
  assert.deepEqual(port.semantics, { concept: 'geokg:indicator.value', crs: 'EPSG:4326' });
  assert.deepEqual((v11.spatial as { vertical?: unknown }).vertical, { min: 2, max: 310, unit: 'm' });
  // GeoCard 1.0 for an older reader (SDK 1.1.4): the optional 1.1 blocks stay; what 1.0 refuses moves, nothing is lost.
  const sdk = toSdkGeoCard(card, report, '1.0');
  assert.equal(sdk.geocard_version, '1.0');
  assert.ok(sdk.citation);
  assert.deepEqual((sdk.outputs as Record<string, unknown>[])[0], { name: 'features', type: 'vector', description: 'indicator.value (polygon)' });
  assert.equal((sdk.spatial as { vertical?: unknown }).vertical, undefined);
  const kept = (sdk.extensions as Record<string, { output_formats?: unknown; geocard_1_1?: { vertical?: unknown; outputs?: Record<string, { semantics?: unknown }> } }>)['x-geoharness'];
  assert.deepEqual(kept.output_formats, { features: 'application/geo+json' });
  assert.deepEqual(kept.geocard_1_1?.vertical, { min: 2, max: 310, unit: 'm' });
  assert.deepEqual(kept.geocard_1_1?.outputs?.features.semantics, { concept: 'geokg:indicator.value', crs: 'EPSG:4326' });
  // Each version against its own schema, pinned in this repository (server/sdk/geocard-<version>.schema.json, copied
  // from GeoNexus-SDK: 1.0 from tag v1.1.4, 1.1 from release 1.2.0). Not the SDK checkout next door, whose branch
  // must not decide whether this passes. Both cards are also loaded by the installed SDK itself, and the 1.1 card
  // goes through its ISO 19115 crosswalk.
  const py = new URL('../.venv/bin/python', import.meta.url).pathname;
  if (!existsSync(py)) return t.skip('Python venv with jsonschema not found');
  const dir = mkdtempSync(join(tmpdir(), 'gc-'));
  const code = `import json,sys,jsonschema
s=json.load(open(sys.argv[1])); c=json.load(open(sys.argv[2]))
errs=[e.message for e in jsonschema.Draft202012Validator(s).iter_errors(c)]
if sys.argv[3]=='sdk':
    try:
        import geonexus
        from geonexus.geocard.model import GeoCard
        from geonexus.geocard.validator import validate_card_schema
        rep=validate_card_schema(c)
        errs+=['sdk schema: '+x for x in getattr(rep,'errors',[])]
        GeoCard.from_dict(c)
        if c['geocard_version']=='1.1':
            from geonexus.geocard.iso19115 import to_iso19115_xml
            x=to_iso19115_xml(c)
            if 'MD_Metadata' not in x or 'gh.data.result.test-abc123' not in x: errs.append('iso19115: record lacks the card')
    except ImportError:
        pass
    except Exception as e:
        errs.append('sdk model: '+str(e)[:300])
print(json.dumps(errs))`;
  for (const [v, c, sdkToo] of [['1.0', sdk, 'sdk'], ['1.1', v11, installedSdk()?.startsWith('1.1.') ? 'no' : 'sdk']] as const) {
    writeFileSync(join(dir, `card-${v}.json`), JSON.stringify(c));
    const out = execFileSync(py, ['-I', '-c', code, new URL(`./sdk/geocard-${v}.schema.json`, import.meta.url).pathname, join(dir, `card-${v}.json`), sdkToo], { encoding: 'utf8' });
    assert.deepEqual(JSON.parse(out), [], `GeoCard ${v}`);
  }
});

test('GeoCard versions: negotiated per receiver, read tolerantly', async () => {
  const { negotiate, readable, asVersion, BASE_VERSION } = await import('./sdk/cardversion.ts');
  assert.equal(BASE_VERSION, '1.0');
  assert.equal(negotiate(null), '1.0');
  assert.equal(negotiate({}), '1.0');
  assert.equal(negotiate({ geocard_versions: ['0.1', '1.0', '1.1', '1.2'] }), '1.1');
  assert.equal(negotiate({ geocard_versions: ['0.1', '1.0'] }), '1.0');
  assert.equal(negotiate({ geocard: { versions: ['1.1'] } }), '1.1');
  assert.equal(negotiate({ sdk_version: '1.1.4' }), '1.0');
  assert.equal(negotiate({ sdk_version: '1.2.0' }), '1.1');
  assert.equal(negotiate({ sdk: { version: '2.0.1rc1' } }), '1.1');
  assert.equal(negotiate({ geocard_versions: ['3.0'] }), '1.0');
  assert.deepEqual(readable({ geocard_version: '1.0' }), { ok: true, version: '1.0' });
  assert.equal(readable({}).ok, true);
  assert.equal(readable({ geocard_version: '0.1' }).ok, true);
  const newer = readable({ geocard_version: '1.7' });
  assert.equal(newer.ok, true);
  assert.match(newer.note ?? '', /ignored/);
  assert.equal(readable({ geocard_version: '2.0' }).ok, false);
  assert.equal(readable({ geocard_version: 'x' }).ok, false);
  // Down-converting loses nothing: what 1.0 refuses is kept under the platform's extension.
  const back = asVersion({ geocard_version: '1.1', id: 'a', outputs: [{ name: 'features', type: 'vector', format: 'application/geo+json' }], bands: [{ name: 'b1', units: 'm', scale: 0.1, semantics: { unit: 'm' } }], citation: { edition: '1' } }, '1.0');
  assert.deepEqual(back.bands, [{ name: 'b1', units: 'm' }]);
  assert.deepEqual(back.outputs, [{ name: 'features', type: 'vector' }]);
  assert.deepEqual(back.citation, { edition: '1' });
  assert.deepEqual((back.extensions as Record<string, Record<string, unknown>>)['x-geoharness'].output_formats, { features: 'application/geo+json' });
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
