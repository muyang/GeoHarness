import { test } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_AUTH_TOKEN;
delete process.env.ANTHROPIC_PROFILE;

const { parseTaskRules, pairPeriods } = await import('./taskparse.ts');
const { templatePlan } = await import('./template.ts');
const { gapsFor } = await import('./loop.ts');
const { validatePlan } = await import('../../shared/validator/contract.ts');
const { state, getCard } = await import('../store.ts');
const { validationContext } = await import('../retrieval.ts');
type GeoCard = import('../../shared/schema/index.ts').GeoCard;
type Place = import('../peers.ts').Place;

// Central Wuhan: the area the seed data covers (districts, population).
const BOX = { bbox: [114.2, 30.5, 114.4, 30.66] as [number, number, number, number], selection: 'Central Wuhan', iso3: 'CHN' };
const parse = (q: string, map: typeof BOX | Record<string, never> = BOX) => parseTaskRules(q, map, /[一-鿿]/.test(q) ? 'zh-CN' : 'en');
const outs = (q: string) => parse(q).outputs.value!.map((o) => `${o.semantic}:${o.form}`);

/** What an imagery node offers, as cards: reflectance by period, a land-cover map, and two spectral indices. */
function fixtures(): GeoCard[] {
  const data = (id: string, semantic: string, valueKind: string, extra: Record<string, unknown> = {}): GeoCard => {
    const c = structuredClone(getCard('gc:data/worldpop-2020')!);
    c.id = `gc:data/fx.${id}`;
    c.discoverable.name = { en: `Fixture ${id}`, 'zh-CN': `测试 ${id}` };
    c.discoverable.concepts = [semantic];
    c.discoverable.coverage = { bbox: [-180, -90, 180, 90], ...(extra.temporal ? { temporal: extra.temporal as { start: string; end: string } } : {}) };
    c.invocable!.binding = { protocol: 'geomcp', uri: `geomcp://gh-data-01/fx-${id}` } as never;
    c.invocable!.outputs = [{ ...c.invocable!.outputs[0], semantic, valueKind: valueKind as never, unit: undefined }];
    if (extra.maxAreaDeg2) (c.invocable as { maxAreaDeg2?: number }).maxAreaDeg2 = extra.maxAreaDeg2 as number;
    return c;
  };
  const index = (id: string, semantic: string): GeoCard => {
    const c = structuredClone(getCard('gc:operator/water-extent')!);
    c.id = `gc:operator/fx.index-${id}`;
    c.discoverable.name = { en: `Fixture index ${id}`, 'zh-CN': `测试指数 ${id}` };
    c.invocable!.binding = { protocol: 'geomcp', uri: `geomcp://gh-compute-01/fx-index-${id}@1.0.0` } as never;
    c.invocable!.inputs = [{ ...c.invocable!.inputs[0], name: 'reflectance', semantic: 'reflectance.surface' }];
    c.invocable!.params = [];
    c.invocable!.outputs = [{ ...c.invocable!.outputs[0], name: 'index', semantic, valueKind: 'continuous', unit: 'index' }];
    c.composable = { ...c.composable!, outputSemantics: semantic, postconditions: [] };
    delete (c as { extensions?: unknown }).extensions;
    return c;
  };
  return [
    data('reflectance', 'reflectance.surface', 'continuous', { temporal: { start: '2017-01-01', end: '2099-12-31' }, maxAreaDeg2: 4 }),
    data('landcover', 'landcover.class', 'categorical'),
    index('nbr', 'fire.nbr'), index('mndwi', 'water.mndwi'),
  ];
}
function withFixtures<T>(fn: () => T): T {
  const fx = fixtures();
  state.userCards.push(...(fx as never[]));
  try { return fn(); } finally { for (const c of fx) state.userCards.splice(state.userCards.indexOf(c as never), 1); }
}
const planOf = (q: string, map: typeof BOX = BOX) => {
  const task = parse(q, map);
  const ctx = validationContext(task);
  const { plan, notes } = templatePlan(task, ctx, { fallbacks: false });
  // No node runs under test, so every card is "offline": what is checked here is the contracts between the steps.
  const issues = validatePlan(plan, ctx).issues.filter((i) => i.severity === 'error' && i.code !== 'CARD_UNAVAILABLE');
  return { task, plan, notes, issues, ctx };
};
const short = (id: string) => id.replace(/^gc:(operator|data|skill)\//, '');
/** The cards of a plan in the order the steps depend on each other (a step after everything it reads). */
const chain = (plan: { steps: { id: string; cardId: string; inputs: Record<string, string> }[] }) => {
  const done: string[] = [], left = [...plan.steps];
  while (left.length) {
    const i = left.findIndex((s) => Object.values(s.inputs).every((r) => !r.startsWith('step:') || done.includes(r.slice(5).split('.')[0])));
    done.push(left.splice(i < 0 ? 0 : i, 1)[0].id);
  }
  return done.map((id) => short(plan.steps.find((s) => s.id === id)!.cardId));
};
const step = (plan: { steps: { id: string; cardId: string; inputs: Record<string, string>; params: Record<string, unknown> }[] }, card: string) => plan.steps.find((s) => short(s.cardId) === card)!;

test('what is read from imagery: an extent as a raster, or its share by zone when zones are asked for', () => {
  assert.equal(parse('Surface water extent in summer 2023').goal.value, 'indicator.water_extent');
  assert.deepEqual(outs('Surface water extent in summer 2023'), ['water.extent:raster', 'report.uncertainty:report']);
  assert.deepEqual(outs('Water area by district in 2023'), ['water.extent_share:table', 'cartography.map:map', 'report.uncertainty:report']);
  assert.deepEqual(parse('Surface water extent in summer 2023').acceptance.map((a) => a.check), ['output:water.extent', 'output:report.uncertainty']);
  assert.equal(parse('水体面积提取').goal.value, 'indicator.water_extent');
  // Built-up land from imagery needs a sign that imagery or a change is meant; a plain share stays the land-cover product.
  assert.equal(parse('Built-up area change by district between 2000 and 2020').composite?.value?.criteria[0].semantic, 'urban.built_share');
  assert.equal(parse('Built-up share by district').goal.value, 'indicator.landcover');
  assert.equal(parse('提取建成区范围，使用遥感影像').goal.value, 'indicator.builtup_extent');
});

test('buildings asked of 10–30 m imagery: answered as built-up land, and said so', () => {
  const t = parse('Detect buildings from satellite imagery');
  assert.equal(t.goal.value, 'indicator.builtup_extent');
  assert.equal(t.goal.status, 'assumption');
  assert.match(t.goal.note!.en, /built-up land/);
  assert.match(t.goal.note!['zh-CN'], /建成区/);
  assert.deepEqual(t.outputs.value!.map((o) => o.semantic), ['urban.built_mask', 'report.uncertainty']);
});

test('classification of an image is always a raster; the number of spectral classes is read', () => {
  assert.deepEqual(outs('Classify land cover from Sentinel-2 imagery'), ['landcover.classified:raster', 'report.uncertainty:report']);
  assert.deepEqual(outs('用哨兵二号影像做土地覆盖分类'), ['landcover.classified:raster', 'report.uncertainty:report']);
  // Zones named do not turn a classification into a table.
  assert.deepEqual(outs('Classify land cover by district from satellite imagery'), ['landcover.classified:raster', 'report.uncertainty:report']);
  assert.ok(parse('Classify land cover from Sentinel-2 imagery').acceptance.some((a) => a.check === 'checks:agreement.overall'));
  const k = parse('Unsupervised classification of Sentinel-2 imagery into 5 classes');
  assert.equal(k.goal.value, 'indicator.image_clusters');
  assert.deepEqual(k.params.value, { classes: 5 });
  assert.equal(k.params.status, 'explicit');
  assert.deepEqual(parse('对遥感影像做非监督分类，分成 8 类').params.value, { classes: 8 });
  const six = parse('k-means clustering of the satellite image');
  assert.deepEqual(six.params.value, { classes: 6 });
  assert.equal(six.params.status, 'assumption');
});

test('before and after: two periods from what is said, or asked for when nothing is', () => {
  assert.deepEqual(pairPeriods('between June and September 2023'), { before: '2023-06-01/2023-06-30', after: '2023-09-01/2023-09-30' });
  assert.deepEqual(pairPeriods('from November 2022 to February 2023'), { before: '2022-11-01/2022-11-30', after: '2023-02-01/2023-02-28' });
  assert.deepEqual(pairPeriods('2023年6月至9月'), { before: '2023-06-01/2023-06-30', after: '2023-09-01/2023-09-30' });
  assert.deepEqual(pairPeriods('2019 and 2023'), { before: '2019', after: '2023' });
  const one = pairPeriods('the fire of August 2023')!;
  assert.deepEqual([one.before, one.after], ['2023-07-01/2023-07-31', '2023-09-01/2023-09-30']);
  assert.ok(one.note, 'one month named: the months either side, said as an assumption');
  const jan = pairPeriods('January 2024')!;
  assert.deepEqual([jan.before, jan.after], ['2023-12-01/2023-12-31', '2024-02-01/2024-02-29'], 'across the year end, and a leap February');
  const yr = pairPeriods('burned area in 2023')!;
  assert.deepEqual([yr.before, yr.after], ['2022', '2023']);
  assert.match(yr.note![0], /2022 is compared with 2023/);
  assert.equal(pairPeriods('burned area'), null);

  const t = parse('Burn severity between June and August 2023');
  assert.equal(t.goal.value, 'indicator.burn_severity');
  assert.deepEqual(t.params.value, { before: '2023-06-01/2023-06-30', after: '2023-08-01/2023-08-31' });
  assert.deepEqual(t.time.value, { start: '2023-06-01', end: '2023-08-31' });
  assert.equal(t.time.status, 'explicit');
  assert.deepEqual(t.outputs.value!.map((o) => `${o.semantic}:${o.form}`), ['fire.burn_severity:raster', 'report.uncertainty:report']);
  assert.deepEqual(outs('Burned area by district between June and August 2023')[0], 'fire.burned_share:table');
  const none = parse('Burned area by district');
  assert.equal(none.time.blocking, true, 'no period at all: asked, not guessed');
  assert.match(none.time.note!.en, /month of the fire/);
  assert.equal(parse('2023年7月的过火面积').time.status, 'assumption');
});

test('people exposed to flooding with no event named: the hazard map answers; a dated flood stays an event', () => {
  const t = parse('Population exposed to flooding by district');
  assert.equal(t.goal.value, 'indicator.flood_exposed_share');
  assert.equal(t.goal.status, 'assumption');
  assert.match(t.goal.note!.en, /100-year/);
  assert.equal(t.time.blocking, false);
  assert.equal(parse('Population exposed to the July 2020 flood by district').goal.value, 'flood.exposure');
  assert.equal(parse('本次洪水的暴露人口').goal.value, 'flood.exposure');
  // One flood in particular, without its date: the date is asked for, a scenario is not put in its place.
  for (const q of ['How many people were exposed to the flood?', 'People affected by this flood by district', '这场洪水影响了多少人']) {
    const e = parse(q);
    assert.equal(e.goal.value, 'flood.exposure', q);
    assert.equal(e.time.status, 'missing', q);
  }
  assert.equal(parse('Flood risk: share of people exposed to floods by district').goal.value, 'indicator.flood_exposed_share');
});

test('people near a hazard, and distance to things as a criterion', () => {
  assert.equal(parse('Population exposed to earthquakes by district since 2020').goal.value, 'indicator.quake_exposure');
  assert.equal(parse('How many earthquakes by district since 2020').goal.value, 'indicator.earthquakes', 'counting events is another question');
  assert.equal(parse('台风影响人口，按区统计').goal.value, 'indicator.cyclone_exposure');
  assert.equal(parse('Distance to the nearest hospital by district').goal.value, 'indicator.distance_hospital');
  assert.equal(parse('各区到最近医院的距离').goal.value, 'indicator.distance_hospital');
  const c = parse('Best districts for a solar farm: high solar radiation, low slope, close to power plants, far from schools').composite!.value!;
  assert.equal(c.method, 'weighted_sum');
  const dir = Object.fromEntries(c.criteria.map((x) => [x.semantic, x.direction]));
  assert.equal(dir['terrain.slope'], 'low');
  assert.equal(dir['proximity.power_plant'], 'low', 'close to: a short distance ranks first');
  assert.equal(dir['proximity.school'], 'high', 'far from: a long distance ranks first');
  // "from A and B" names the criteria of a susceptibility.
  const ls = parse('Landslide susceptibility by district from slope and rainfall').composite!.value!;
  assert.deepEqual(ls.criteria.map((x) => x.semantic).sort(), ['climate.precipitation', 'terrain.slope']);
  // A span written the Chinese way is read as the two years of a change.
  const zh = parse('2019 年到 2023 年水体面积变化').composite!.value!.criteria[0];
  assert.deepEqual([zh.semantic, zh.change?.from, zh.change?.to], ['water.extent_share', '2019', '2023']);
});

test('an extent from imagery plans as index → threshold → share, and passes the contracts', () => withFixtures(() => {
  const r = planOf('Surface water extent in summer 2023');
  assert.deepEqual(chain(r.plan), ['fx.index-mndwi', 'water-extent', 'uncertainty-note']);
  assert.deepEqual(r.issues, []);
  const z = planOf('Water area by district in 2023');
  assert.deepEqual(chain(z.plan), ['fx.index-mndwi', 'water-extent', 'water-extent-share', 'choropleth', 'uncertainty-note']);
  assert.equal(step(z.plan, 'water-extent-share').inputs.zones, 'card:gc:data/admin-districts');
  assert.deepEqual(z.issues, []);
}));

test('a change of an extent: one chain looped over the two years, the zone change, and the cell-by-cell change of the same two rasters', () => withFixtures(() => {
  const r = planOf('Water area change by district between 2019 and 2023');
  assert.deepEqual(r.issues, []);
  assert.deepEqual(r.plan.groups?.map((g) => g.values), [['2019', '2023']]);
  const by = Object.fromEntries(r.plan.steps.map((s) => [short(s.cardId), s]));
  assert.deepEqual(r.plan.groups![0].steps.map((id) => short(r.plan.steps.find((s) => s.id === id)!.cardId)).sort(), ['fx.index-mndwi', 'water-extent', 'water-extent-share']);
  assert.equal(by['fx.index-mndwi'].inputs.reflectance, 'card:gc:data/fx.reflectance@each');
  const share = by['water-extent-share'].id, mask = by['water-extent'].id;
  assert.deepEqual(by['zone-change'].inputs, { before: `step:${share}.table[0]`, after: `step:${share}.table[-1]` });
  assert.deepEqual(by['extent-change'].inputs, { before: `step:${mask}.mask[0]`, after: `step:${mask}.mask[-1]` }, 'the same two extents, compared cell by cell');
  assert.equal(by['extent-change'].params.mode, 'mask');
  assert.deepEqual([by['extent-change'].params.label, by['extent-change'].params.label_zh], ['water', '水体'], 'named after what the two rasters show');
  assert.ok(r.plan.assumptions.some((a) => /gained and lost/.test(a)));
}));

test('burn severity: the image before and the image after are the same data at two periods', () => withFixtures(() => {
  const r = planOf('Burn severity between June and August 2023');
  assert.deepEqual(r.issues, []);
  assert.deepEqual(chain(r.plan), ['burn-severity', 'uncertainty-note']);
  assert.deepEqual(step(r.plan, 'burn-severity').inputs, { before: 'card:gc:data/fx.reflectance@2023-06-01/2023-06-30', after: 'card:gc:data/fx.reflectance@2023-08-01/2023-08-31' });
  assert.equal(r.plan.groups, undefined, 'two reads of one card need no loop');
  const z = planOf('Burned area by district between June and August 2023');
  assert.deepEqual(z.issues, []);
  assert.deepEqual(chain(z.plan), ['burn-severity', 'burned-share', 'choropleth', 'uncertainty-note']);
  assert.equal(step(z.plan, 'burned-share').inputs.mask, `step:${step(z.plan, 'burn-severity').id}.mask`);
  assert.equal(step(z.plan, 'burned-share').inputs.zones, 'card:gc:data/admin-districts');
}));

test('a before/after card whose quantity a step makes: that step is planned once and looped over the two periods', () => withFixtures(() => {
  // A card that compares the burn ratio itself (as a node might offer): its two inputs come from the index step.
  const pairCard = structuredClone(getCard('gc:operator/burn-severity')!);
  pairCard.id = 'gc:operator/fx.nbr-change';
  pairCard.invocable!.inputs = pairCard.invocable!.inputs.map((p) => ({ ...p, semantic: 'fire.nbr' }));
  pairCard.invocable!.outputs = [{ ...pairCard.invocable!.outputs[0], name: 'change', semantic: 'fx.nbr_change' }];
  pairCard.composable = { ...pairCard.composable!, outputSemantics: 'fx.nbr_change', preconditions: [], postconditions: [] };
  pairCard.extensions = { pair: { before: 'before', after: 'after', quantity: 'fire.nbr' } };
  state.userCards.push(pairCard as never);
  try {
    const task = parse('Burn severity between June and August 2023');
    task.outputs = { ...task.outputs, value: [{ semantic: 'fx.nbr_change', form: 'raster' }] };
    const ctx = validationContext(task);
    const { plan } = templatePlan(task, ctx, { fallbacks: false });
    assert.deepEqual(chain(plan), ['fx.index-nbr', 'fx.nbr-change']);
    assert.deepEqual(plan.groups?.map((g) => g.values), [['2023-06-01/2023-06-30', '2023-08-01/2023-08-31']]);
    const nbr = step(plan, 'fx.index-nbr'), cmp = step(plan, 'fx.nbr-change');
    assert.deepEqual(plan.groups![0].steps, [nbr.id], 'only the index is in the loop');
    assert.equal(nbr.inputs.reflectance, 'card:gc:data/fx.reflectance@each');
    assert.deepEqual(cmp.inputs, { before: `step:${nbr.id}.index[0]`, after: `step:${nbr.id}.index[-1]` });
    assert.equal(plan.groups?.length, 1, 'one loop, not one per search attempt');
    assert.deepEqual(validatePlan(plan, ctx).issues.filter((i) => i.severity === 'error' && i.code !== 'CARD_UNAVAILABLE'), []);
  } finally { state.userCards.splice(state.userCards.indexOf(pairCard as never), 1); }
}));

test('classification reads the opposite season too when the period is a season; a whole year has none', () => withFixtures(() => {
  const r = planOf('Classify land cover from Sentinel-2 imagery in summer 2025');
  assert.deepEqual(r.issues, []);
  const s = step(r.plan, 'landcover-classification');
  assert.deepEqual(s.inputs, { reflectance: 'card:gc:data/fx.reflectance', reference: 'card:gc:data/fx.landcover', reflectance_b: 'card:gc:data/fx.reflectance@2024-12-01/2025-02-28' });
  assert.equal(s.params.method, 'mlp');
  assert.ok(r.plan.assumptions.some((a) => /opposite season \(2024-12-01\/2025-02-28\)/.test(a)));
  const year = planOf('Classify land cover from Sentinel-2 imagery in 2023');
  assert.equal(step(year.plan, 'landcover-classification').inputs.reflectance_b, undefined);
  assert.deepEqual(year.issues, []);
  // Before the record starts there is no other season to read.
  const early = planOf('Classify land cover from Sentinel-2 imagery in spring 2017');
  assert.equal(step(early.plan, 'landcover-classification').inputs.reflectance_b, undefined);
}));

test('an area too large for the imagery: the gap names the imagery and its limit, not "no card produces it"', () => withFixtures(() => {
  const big = { bbox: [110, 28, 118, 34] as [number, number, number, number], selection: 'A wide box', iso3: 'CHN' };
  const r = planOf('Burn severity between June and August 2023', big);
  assert.ok(r.issues.some((i) => i.code === 'OUTPUT_NOT_PRODUCED'));
  assert.ok(r.notes.includes('missing_resource:fire.burn_severity'));
  const [gap] = gapsFor(['fire.burn_severity'], r.task, r.ctx);
  assert.deepEqual(gap.elsewhere.map((e) => [e.id, e.maxAreaDeg2]), [['gc:data/fx.reflectance', 4]]);
  // Inside the limit nothing is reported as elsewhere.
  const ok = planOf('Burn severity between June and August 2023');
  assert.deepEqual(gapsFor(['fire.burn_severity'], ok.task, ok.ctx)[0].elsewhere, []);
}));

test('a step that measures nearness reads its features beyond the area, by its own distance', async () => {
  const { reachKm, widen } = await import('../executor.ts');
  const quake = getCard('gc:operator/quake-exposed-share')!, share = getCard('gc:operator/water-extent-share')!;
  assert.equal(reachKm(quake, { params: { distance_km: 50 } }, 'features'), 50);
  assert.equal(reachKm(quake, { params: {} }, 'features'), 50, 'the card’s own default when the step names none');
  assert.equal(reachKm(quake, { params: { distance_km: 80 } }, 'features'), 80, 'the distance of the step, not a fixed one');
  assert.equal(reachKm(quake, { params: { distance_km: 50 } }, 'population'), 0, 'only the input the card names');
  assert.equal(reachKm(share, { params: {} }, 'mask'), 0);
  assert.equal(reachKm(getCard('gc:operator/cyclone-exposed-share')!, { params: {} }, 'features'), 100);
  // 50 km is about 0.45° of latitude everywhere, and more degrees of longitude the farther from the equator.
  const [w, s, e, n] = widen([139, 35, 140, 36], 50);
  assert.ok(Math.abs((35 - s) - 0.449) < 0.002 && Math.abs((n - 36) - 0.449) < 0.002);
  assert.ok(Math.abs((139 - w) - 0.449 / Math.cos(35.5 * Math.PI / 180)) < 0.003 && Math.abs((e - 140) - (139 - w)) < 1e-6);
  assert.deepEqual(widen([-179.9, -89.9, 179.9, 89.9], 100), [-180, -90, 180, 90], 'never past the edge of the world');
});

test('two periods named with their seasons are still two periods', () => {
  const span = (q: string) => (parse(q)!.composite?.value?.criteria ?? []).map((c) => c.change && `${c.change.from}→${c.change.to}`).filter(Boolean).join();
  for (const q of [
    'Water extent change in Wuhan between summer 2019 and summer 2023',
    'Water extent change in Wuhan from summer 2019 to summer 2023',
    'Water extent change in Wuhan, summer 2019 vs summer 2023',
    'Water extent change in Wuhan between the summer of 2019 and the summer of 2023',
    'Water extent change in Wuhan between 2019 and 2023',
    '武汉 2019 年夏季至 2023 年夏季水体范围变化',
  ]) assert.equal(span(q), '2019→2023', q);
  const seasonal = parse('Water extent change in Wuhan between summer 2019 and summer 2023')!;
  assert.match(seasonal.composite?.note?.en ?? '', /season named is not applied/, 'the task says the years are read whole');
  assert.equal(seasonal.composite?.status, 'assumption');
  assert.doesNotMatch(parse('Water extent change in Wuhan between 2019 and 2023')!.composite?.note?.en ?? '', /season named/);
  // Burn severity keeps its own two periods when each is given with a season.
  assert.equal(parse('Burn severity on Rhodes between spring 2023 and autumn 2023')!.time.status === 'missing', false);
});

test('GDP and income below the country level: a finer unit or a place inside a country reads the sub-national data', () => {
  const HUBEI: Place = { key: 'ne1:CHN-1811', kind: 'province', name_en: 'Hubei', name_zh: '湖北', iso3: 'CHN', admin_level: 1, bbox: [108.36, 29.03, 116.13, 33.27] };
  const CHINA: Place = { key: 'ne0:CHN', kind: 'country', name_en: 'China', name_zh: '中国', iso3: 'CHN', admin_level: 0, bbox: [73.5, 18.2, 134.8, 53.6] };
  const goal = (q: string, places: Place[] = []) => parseTaskRules(q, {}, /[\u4e00-\u9fff]/.test(q) ? 'zh-CN' : 'en', { places }).goal.value;
  // A finer unit is named: provinces, cities, districts.
  assert.equal(goal('GDP per capita by province in China', [CHINA]), 'indicator.gdp_per_capita_subnational');
  assert.equal(goal('GDP by district in Hubei', [HUBEI]), 'indicator.gdp_subnational');
  assert.equal(goal('湖北各市人均收入', [HUBEI]), 'indicator.income_subnational');
  assert.equal(goal('Income inequality by state in Brazil'), 'indicator.gini_subnational');
  // No unit named, but the place lies inside a country: its own figure, not the country's.
  const t = parseTaskRules('GDP per capita of Hubei', {}, 'en', { places: [HUBEI] });
  assert.equal(t.goal.value, 'indicator.gdp_per_capita_subnational');
  assert.equal(t.outputs.value?.[0].semantic, 'economy.gdp_per_capita_subnational');
  assert.equal(t.area.value?.place, HUBEI.key);
  // Countries compared: the national statistics, as before.
  assert.equal(goal('GDP per capita by country in Africa'), 'indicator.gdp_per_capita');
  assert.equal(goal('东南亚各国人均收入'), 'indicator.income');
  assert.equal(goal('GDP of China', [CHINA]), 'indicator.gdp');
});
