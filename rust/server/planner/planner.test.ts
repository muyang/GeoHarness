import { test } from 'node:test';
import assert from 'node:assert/strict';

// Keep the test hermetic: no LLM, no writes to the real store.
delete process.env.ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_AUTH_TOKEN;
delete process.env.ANTHROPIC_PROFILE;

const { parseTaskRules, placeArea } = await import('./taskparse.ts');
const { planTask } = await import('./loop.ts');
const { executePlan } = await import('../executor.ts');
const { geonexus } = await import('../sdk/geonexus.ts');

// Planning checks live state, which comes from the GeoNexus registry: without running nodes every
// card is offline and the validator (correctly) refuses to plan. Start them with `npm run nodes`.
const registry = process.env.GH_REGISTRY_URL ?? 'http://127.0.0.1:8790';
const nodesUp = await fetch(`${registry}/nodes`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false);
if (nodesUp) await (geonexus as unknown as { refresh(): Promise<void> }).refresh();
const live = { skip: nodesUp ? false : `GeoNodes not running at ${registry} (start: npm run nodes)` };

test('a China study area covers the mainland, Hong Kong, Macao and Taiwan', async () => {
  const area = placeArea(
    { key: 'ne0:CHN', kind: 'country', name_en: "People's Republic of China", name_zh: '中华人民共和国', iso3: 'CHN', admin_level: 0, bbox: [73.6023, 15.7754, 134.7726, 53.5694] },
    'zh-CN',
  );
  assert.equal(area.value?.place, 'iso:CHN,TWN,HKG,MAC');
  assert.deepEqual(area.value?.countries, ['CHN', 'HKG', 'MAC', 'TWN']);
  const province = placeArea(
    { key: 'ne1:CHN-1810', kind: 'province', name_en: 'Yunnan', name_zh: '云南省', iso3: 'CHN', admin_level: 1, bbox: [97.5, 21.1, 106.2, 29.2] },
    'zh-CN',
  );
  assert.equal(province.value?.place, 'ne1:CHN-1810');
  assert.equal(province.value?.countries, undefined);
});

test('flood exposure: contract planner aligns the SAR mask before the overlay', live, async () => {
  const r = await planTask(parseTaskRules('How many people were exposed to the Wuhan flood in July 2026, by district?'));
  assert.equal(r.status, 'ok');
  const cards = r.plan!.steps.map((s) => s.cardId);
  assert.ok(cards.indexOf('gc:operator/raster-align') < cards.indexOf('gc:operator/exposure-overlay'));
  assert.ok(cards.includes('gc:operator/zonal-stats'));
  assert.ok(!r.plan!.steps.some((s) => Object.values(s.inputs).includes('card:gc:data/worldpop-density-2020')), 'density must not be summed');
});

test('bus coverage (Chinese): walking service area, never the straight-line buffer', live, async () => {
  const r = await planTask(parseTaskRules('武汉每个区县有多少人口住在公交站点 10 分钟步行范围内？'));
  assert.equal(r.status, 'ok');
  const cards = r.plan!.steps.map((s) => s.cardId);
  assert.ok(cards.includes('gc:operator/walk-service-area'));
  assert.ok(!cards.includes('gc:operator/buffer'));
  assert.equal(r.plan!.steps.find((s) => s.cardId === 'gc:operator/walk-service-area')!.params.minutes, 10);
});

test('missing event time is asked, not assumed', async () => {
  const task = parseTaskRules('How many people were exposed to the flood?');
  assert.equal(task.time.status, 'missing');
  const r = await planTask(task);
  assert.equal(r.status, 'needs_input');
  assert.equal(r.plan, null);
});

test('execution on the GeoNodes: bounded coverage ratios and a full evidence chain', live, async () => {
  const task = parseTaskRules('Share of residents within a 10-minute walk of a bus stop, per district in Wuhan');
  const r = await planTask(task);
  const run = await executePlan(r.plan!, task);
  assert.equal(run.status, 'succeeded', JSON.stringify(run.evidence.map((e) => e.error).filter(Boolean)));
  assert.equal(run.evidence.length, r.plan!.steps.length);
  assert.ok(run.evidence.every((e) => !e.simulated));
  const cov = run.evidence.find((e) => e.cardId === 'gc:operator/coverage-ratio')!;
  const fc = cov.outputs.coverage.geojson as { features: { properties: { value: number } }[] };
  assert.ok(fc.features.length >= 5);
  assert.ok(fc.features.every((f) => f.properties.value >= 0 && f.properties.value <= 1));
  assert.ok(Object.values(run.acceptance).every(Boolean), JSON.stringify(run.acceptance));
});

test('the planner never uses data that does not cover the task area', live, async () => {
  // Bus stops and the walking network exist only for central Wuhan: nothing covers Beijing.
  const task = parseTaskRules('Share of residents within a 10-minute walk of a bus stop, per district', { bbox: [116.3, 39.9, 116.5, 40.0], selection: 'Beijing' });
  const r = await planTask(task);
  assert.ok(!r.plan || r.plan.steps.every((s) => !Object.values(s.inputs).some((ref) => /osm-bus-stops|osm-walk-network|admin-districts/.test(ref))));
});

test('the data node refuses a request outside the card contract (GeoMCP 2000)', live, async () => {
  // A valid Wuhan plan forced onto an area in Beijing. The platform refuses it before any call (OUT_OF_COVERAGE)…
  const wuhan = parseTaskRules('Share of residents within a 10-minute walk of a bus stop, per district in Wuhan');
  const r = await planTask(wuhan);
  const beijing = { ...wuhan, area: { ...wuhan.area, value: { name: 'Beijing', bbox: [116.3, 39.9, 116.5, 40.0] as [number, number, number, number] } } };
  const refused = await executePlan(r.plan!, beijing);
  assert.equal(refused.status, 'failed');
  assert.equal(refused.failure, 'contract_incompatible');
  assert.equal(refused.evidence.length, 0, 'nothing is sent to a node');
  // …and the node's own contract gate refuses the same request if it were sent anyway.
  const { getCard } = await import('../store.ts');
  const { bindingTarget, sdkId } = await import('../sdk/geonexus.ts');
  const stops = getCard('gc:data/osm-bus-stops')!;
  await assert.rejects(
    geonexus.execute({ node: bindingTarget(stops)!.node, skill: 'layer.get', geocards: [sdkId(stops.id)], spatial: { bbox: [116.3, 39.9, 116.5, 40.0], crs: 'EPSG:4326' }, params: {}, requestId: `test.gate.${Date.now()}` }),
    /2000|contract/,
  );
});

test('a question that combines indicators is one multi-criteria task, with stated directions', () => {
  const t = parseTaskRules('Find districts in Wuhan where population density is high and public transport coverage is insufficient');
  assert.equal(t.goal.value, 'composite.score');
  const c = t.composite!.value!;
  assert.deepEqual(c.criteria.map((x) => [x.semantic, x.direction]), [['population.density', 'high'], ['accessibility.population_coverage', 'low']]);
  assert.ok(t.acceptance.some((a) => a.check === 'checks:join.complete'));
  // "per capita" in an indicator's own name is not a request to divide by population.
  const g = parseTaskRules('GDP per capita by country in Africa');
  assert.equal(g.composite, undefined);
  assert.equal(g.goal.value, 'indicator.gdp_per_capita');
});

test('multi-criteria plan: one chain per criterion on the same districts, then the score', live, async () => {
  const r = await planTask(parseTaskRules('哪些武汉的区人口密度高而公交步行覆盖率低？前3'));
  assert.equal(r.status, 'ok', JSON.stringify(r.report?.issues.filter((i) => i.severity === 'error')));
  const cards = r.plan!.steps.map((s) => s.cardId);
  assert.ok(cards.includes('gc:operator/walk-service-area'));
  const score = r.plan!.steps.find((s) => s.cardId === 'gc:operator/zone-score')!;
  assert.equal(score.params.directions, 'high,low');
  assert.ok(cards.indexOf('gc:operator/zone-select') > cards.indexOf('gc:operator/zone-score'));
  assert.ok(r.plan!.assumptions.some((a) => /relative/.test(a)), 'the plan says the score is relative');
});

test('trend questions: a series of years, every n years', () => {
  const t = parseTaskRules('Population trend by district in Wuhan 2000–2020, every 5 years');
  assert.equal(t.goal.value, 'composite.trend');
  assert.deepEqual(t.composite!.value!.criteria[0].change, { from: '2000', to: '2020', mode: 'trend', every: 5 });
  assert.equal(t.outputs.value![0].semantic, 'analysis.trend');
  assert.ok(t.acceptance.some((a) => a.check === 'checks:periods.count'));
  const zh = parseTaskRules('武汉各区2000至2020年人口逐年变化趋势');
  assert.equal(zh.goal.value, 'composite.trend');
  assert.equal(zh.composite!.value!.criteria[0].change!.every, undefined);
});

test('change questions: two periods of one indicator; countries default to the world', () => {
  const t = parseTaskRules('Population change by district in Wuhan between 2010 and 2020');
  assert.equal(t.goal.value, 'composite.change');
  assert.deepEqual(t.composite!.value!.criteria[0].change, { from: '2010', to: '2020', mode: 'percent' });
  const since = parseTaskRules('Which districts in Wuhan had fast population growth since 2015 and low bus coverage?');
  assert.equal(since.composite!.value!.method, 'weighted_sum');
  assert.deepEqual(since.composite!.value!.criteria.find((c) => c.change)!.change, { from: '2015', to: 'latest', mode: 'percent' });
  const w = parseTaskRules('哪些国家人均 GDP 低且预期寿命低');
  assert.equal(w.area.status, 'assumption');
  assert.equal(w.area.value!.name, '全球');
});

// Multi-year population comes from the GGPG peer (WorldPop 2000–2020).
const ggpgUp = nodesUp && (await fetch(`${registry}/nodes`, { signal: AbortSignal.timeout(1500) }).then((r) => r.text(), () => '')).includes(':9861');
test('change plan: the same data read for both periods, then compared', { skip: ggpgUp ? false : 'GGPG peer not running at :9861' }, async () => {
  const { loadPeerCatalogs } = await import('../peers.ts');
  await loadPeerCatalogs();
  // With the catalogue's own growth-rate indicator, a growth *rate* is asked as it is, not differenced.
  assert.equal(parseTaskRules('Population growth rate by country in Asia').composite, undefined);
  const r = await planTask(parseTaskRules('Which Wuhan districts had fast population growth since 2010 and low bus coverage? Top 3'));
  assert.equal(r.status, 'ok', JSON.stringify(r.report?.issues.filter((i) => i.severity === 'error')));
  const zc = r.plan!.steps.find((s) => s.cardId === 'gc:operator/zone-change')!;
  // One chain in a loop over the two periods, not two copies: the first and last iteration are compared.
  const g = r.plan!.groups?.[0];
  assert.ok(g, 'the change is planned as a loop');
  assert.deepEqual(g.values, ['2010', 'latest']);
  const [b0, a0] = [zc.inputs.before, zc.inputs.after];
  assert.match(b0, /\[0\]$/); assert.match(a0, /\[-1\]$/);
  assert.equal(b0.replace(/\[.*$/, ''), a0.replace(/\[.*$/, ''), 'both periods come from the same step');
  const body = r.plan!.steps.filter((s) => g.steps.includes(s.id));
  assert.ok(body.some((s) => Object.values(s.inputs).some((v) => v.endsWith('@each'))), 'time-indexed reads follow the loop');
  // The zones are read once, outside the loop.
  assert.ok(!body.some((s) => Object.values(s.inputs).some((v) => /admin|boundar/.test(v) && v.endsWith('@each'))));
});

test('a saved workflow without inputs is not taken for a data source', live, async () => {
  const { state } = await import('../store.ts');
  const { getCard } = await import('../store.ts');
  const map = getCard('gc:operator/choropleth')!;
  // A solution card runs as one step: it declares outputs (here a map) and no inputs, like a data card would.
  const wf = { ...structuredClone(map), id: 'gc:workflow/test-map-only', type: 'workflow' as const, source: 'local' as const, status: 'public' as const,
    invocable: { ...structuredClone(map.invocable!), inputs: [] }, workflow: { steps: [], inputs: [], outputs: [] } };
  state.userCards.push(wf as never);
  try {
    const r = await planTask(parseTaskRules('Share of residents within a 10-minute walk of a bus stop, per district in Wuhan'));
    assert.equal(r.status, 'ok', JSON.stringify(r.report?.issues.filter((i) => i.severity === 'error')));
    assert.ok(!JSON.stringify(r.plan).includes('gc:workflow/test-map-only'));
  } finally { state.userCards.splice(state.userCards.indexOf(wf as never), 1); }
});
