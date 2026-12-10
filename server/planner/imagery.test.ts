import { test } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.ANTHROPIC_API_KEY;
delete process.env.ANTHROPIC_AUTH_TOKEN;
delete process.env.ANTHROPIC_PROFILE;

const { parseTaskRules, seasonPeriod, resolutionOf } = await import('./taskparse.ts');
const { templatePlan, sourceRanking } = await import('./template.ts');
const { state, getCard } = await import('../store.ts');
const { validationContext } = await import('../retrieval.ts');
type Place = import('../peers.ts').Place;

const NYC: Place = { key: 'x:nyc', kind: 'city', name_en: 'New York City', name_zh: '纽约', iso3: 'USA', admin_level: 2, bbox: [-74.26, 40.49, -73.7, 40.92] };
const SYDNEY: Place = { key: 'x:syd', kind: 'city', name_en: 'Sydney', name_zh: '悉尼', iso3: 'AUS', admin_level: 2, bbox: [150.5, -34.2, 151.4, -33.5] };
const NAIROBI: Place = { key: 'x:nbo', kind: 'province', name_en: 'Nairobi', name_zh: '内罗毕', iso3: 'KEN', admin_level: 1, bbox: [36.66, -1.45, 37.11, -1.16] };
const today = new Date('2026-12-10T00:00:00Z');

test('seasons are three months by hemisphere; with no year, the last one that has ended', () => {
  assert.deepEqual(seasonPeriod('NDVI in summer 2025', 40, 2025), { start: '2025-06-01', end: '2025-08-31', label: 'summer 2025' });
  assert.deepEqual(seasonPeriod('2025年夏季', -34, 2025), { start: '2024-12-01', end: '2025-02-28', label: 'summer 2025' }, 'southern summer ends in the named year');
  assert.deepEqual(seasonPeriod('in winter', 40, undefined, false, today), { start: '2025-12-01', end: '2026-02-28', label: 'winter 2026' }, 'this winter has not ended');
  assert.equal(seasonPeriod('NDVI of somewhere', 40), null, 'no season named');
  // No period at all: the last full summer; in the tropics the last 12 months.
  assert.deepEqual(seasonPeriod('', 40, undefined, true, today), { start: '2026-06-01', end: '2026-08-31', label: 'summer 2026' });
  assert.deepEqual(seasonPeriod('', -34, undefined, true, today), { start: '2025-12-01', end: '2026-02-28', label: 'summer 2026' });
  assert.deepEqual(seasonPeriod('', -1.3, undefined, true, today), { start: '2025-12-01', end: '2026-11-30', label: 'last 12 months' });
});

test('a cell size is read only where one is asked for', () => {
  assert.equal(resolutionOf('NDVI of New York at 10 m resolution'), 10);
  assert.equal(resolutionOf('NDVI of New York at 30 m'), 30);
  assert.equal(resolutionOf('以 20 米分辨率计算湖州的NDVI'), 20);
  assert.equal(resolutionOf('NDVI of Kenya, 1 km cells'), 1000);
  assert.equal(resolutionOf('full resolution NDVI of Manhattan'), 10);
  assert.equal(resolutionOf('people within 500 m of a bus stop'), null);
  assert.equal(resolutionOf('NDVI of New York in 2026'), null);
});

test('an index from imagery: the raster is a result too, and no period means the last growing season', () => {
  const t = parseTaskRules('compute the NDVI of New York', {}, 'en', { places: [NYC] });
  assert.equal(t.goal.value, 'indicator.ndvi');
  // A raster question gets a raster: no zones, no choropleth, unless zones are asked for.
  assert.deepEqual(t.outputs.value!.map((o) => `${o.semantic}:${o.form}`), ['vegetation.ndvi:raster', 'cartography.image:map']);
  assert.equal(t.outputs.status, 'assumption');
  assert.deepEqual(t.acceptance.map((a) => a.check), ['output:cartography.image']);
  for (const q of ['NDVI by borough in New York', 'which New York boroughs are greenest by NDVI', 'top 3 boroughs of New York by NDVI', '纽约各区的NDVI'])
    assert.deepEqual(parseTaskRules(q, {}, 'en', { places: [NYC] }).outputs.value!.map((o) => o.semantic), ['vegetation.ndvi', 'cartography.map', 'cartography.image', 'report.uncertainty'], q);
  assert.deepEqual(parseTaskRules('slope of Nairobi', {}, 'en', { places: [NAIROBI] }).outputs.value!.map((o) => o.form), ['raster', 'map']);
  assert.equal(t.time.status, 'assumption');
  const tv = t.time.value as { start: string; end: string };
  assert.match(tv.start, /-06-01$/, 'northern summer');
  assert.ok(t.acceptance.some((a) => a.check === 'output:cartography.image'));
  const south = parseTaskRules('NDVI of Sydney', {}, 'en', { places: [SYDNEY] }).time.value as { start: string };
  assert.match(south.start, /-12-01$/, 'southern summer starts in December');
  const asked = parseTaskRules('NDVI of New York at 10 m resolution in July 2026', {}, 'en', { places: [NYC] });
  assert.equal(asked.params.value!.resolution_m, 10);
  assert.deepEqual(asked.time.value, { start: '2026-07-01', end: '2026-07-31' });
  assert.equal(parseTaskRules('slope by district in Nairobi', {}, 'en', { places: [NAIROBI] }).goal.value, 'indicator.slope');
});

test('a record that starts after the period asked for comes after one that reaches back', () => {
  const card = (id: string, start: string) => ({ type: 'data', discoverable: { coverage: { bbox: [-180, -90, 180, 90], temporal: { start, end: '2099-12-31' } } }, invocable: { maxAreaDeg2: 4, binding: { protocol: 'geomcp', uri: 'geomcp://x/y' }, inputs: [], outputs: [{ name: 'v', kind: 'raster', semantic: 'vegetation.ndvi' }] }, id }) as never;
  const old = sourceRanking(parseTaskRules('NDVI of New York in July 2005', {}, 'en', { places: [NYC] })).fit;
  assert.ok(old(card('landsat', '1982-08-22')) > old(card('s2', '2017-01-01')), 'Landsat for 2005');
  const now = sourceRanking(parseTaskRules('NDVI of New York in July 2026', {}, 'en', { places: [NYC] })).fit;
  assert.equal(now(card('landsat', '1982-08-22')), now(card('s2', '2017-01-01')), 'no preference by start when both hold the period');
});

test('a map is made by a step, never taken from a data card that claims to be one', () => {
  // What publishing a result once produced: a data card whose output says "cartography.map".
  const base = getCard('gc:data/admin-districts')!;
  const fake = { ...structuredClone(base), id: 'gc:data/result.test-map', source: 'local' as const,
    discoverable: { ...structuredClone(base.discoverable), coverage: { bbox: [-180, -90, 180, 90] } } };
  fake.invocable!.outputs[0] = { ...fake.invocable!.outputs[0], semantic: 'cartography.map' };
  fake.invocable!.binding = { protocol: 'local', uri: 'result:test.geojson' } as never;
  state.userCards.push(fake as never);
  try {
    const task = parseTaskRules('Population density by district in Wuhan');
    const { plan, notes } = templatePlan(task, validationContext(task), { fallbacks: false });
    assert.ok(!JSON.stringify(plan).includes('result.test-map'), 'the published result is not wired in as the map');
    assert.ok(!plan.steps.length || plan.steps.some((s) => s.cardId === 'gc:operator/choropleth') || notes.some((n) => n.includes('cartography.map')), 'the map comes from the choropleth step or is reported missing');
  } finally { state.userCards.splice(state.userCards.indexOf(fake as never), 1); }
});

test('features stay features unless a count or zones are asked for', () => {
  const sem = (q: string) => parseTaskRules(q, {}, 'en', { places: [NAIROBI] }).outputs.value!.map((o) => `${o.semantic}:${o.form}`);
  assert.deepEqual(sem('hospitals in Nairobi'), ['facility.hospital:vector', 'cartography.features:map']);
  assert.deepEqual(sem('show the schools of Nairobi'), ['facility.school:vector', 'cartography.features:map']);
  assert.deepEqual(parseTaskRules('hospitals in Nairobi', {}, 'en', { places: [NAIROBI] }).acceptance.map((a) => a.check), ['output:cartography.features']);
  for (const q of ['hospitals by district in Nairobi', 'how many hospitals are there in Nairobi', 'which Nairobi districts have the most schools', '内罗毕各区的医院数量'])
    assert.equal(sem(q)[1], 'cartography.map:map', q);
});

test('an area drawn on the map takes its admin levels from the country it lies in', () => {
  const box = { selection: 'Central Wuhan', bbox: [114.2, 30.5, 114.4, 30.66] as [number, number, number, number] };
  const zones = (iso3?: string) => parseTaskRules('Hospitals per 100,000 people by district', { ...box, iso3 }, 'en').outputs.value?.find((o) => o.groupBy)?.groupBy;
  assert.equal(zones('CHN'), 'admin.boundary.l3'); // a district in China is a county-level unit
  assert.equal(zones('KEN'), 'admin.boundary.l2');
  assert.equal(zones(), 'admin.boundary.l2'); // country unknown: as before
});
