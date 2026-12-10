import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Plan, Run } from '../../../shared/schema/index.ts';
import { resultModel, storyOf } from './results.ts';

const poly = { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] };
const zone = (id: string, name: string, value: number | null, extra: Record<string, unknown> = {}) => ({ type: 'Feature', geometry: poly, properties: { id, name_en: name, name_zh: `${name}区`, value, ...extra } });
const ev = (stepId: string, cardId: string, features: unknown[] = [], extra: Record<string, unknown> = {}) => ({
  stepId, cardId, version: '1', nodeId: 'n1', status: 'ok' as const, startedAt: '2026-01-01T00:00:00Z', finishedAt: '2026-01-01T00:00:01Z', checks: [],
  outputs: { out: { uri: 'x', summary: '', geojson: { type: 'FeatureCollection', features }, ...extra } },
});
const run = (evidence: ReturnType<typeof ev>[]): Run => ({ id: 'run_1', taskId: 't', planId: 'p', status: 'succeeded', evidence, acceptance: {} } as unknown as Run);
const step = (id: string, cardId: string, inputs: Record<string, string> = {}, params: Record<string, unknown> = {}) => ({ id, cardId, inputs, params });
const plan = (steps: ReturnType<typeof step>[], groups?: Plan['groups']): Plan => ({ id: 'p', taskId: 't', steps, groups } as unknown as Plan);
const fmt = (v: number) => v.toFixed(1);
const cardName = (id: string) => (id === 'gc:data/pop' ? 'Population' : id);

test('a loop over years gives one frame per year, one colour scale and the median per year', () => {
  const years = ['2000', '2010', '2020'];
  const p = plan([step('s1', 'gc:operator/zonal-stats', { raster: 'card:gc:data/pop@each' }), step('s2', 'gc:operator/choropleth', { zones: 'step:s1-2020.table' })], [{ id: 'g1', steps: ['s1'], over: 'period', values: years }]);
  const r = run(years.map((y, i) => ev(`s1-${y}`, 'gc:operator/zonal-stats', [zone('a', 'A', 10 + i * 10, { label: 'sum' }), zone('b', 'B', 100 + i, { label: 'sum' }), zone('c', 'C', i === 1 ? null : 50, { label: 'sum' })])));
  const m = resultModel(r, p, { zh: false, cardName });
  assert.equal(m.frames?.kind, 'loop');
  assert.deepEqual(m.frames?.labels, years);
  assert.deepEqual(m.frames?.values.get('a'), [10, 20, 30]);
  assert.deepEqual(m.frames?.values.get('c'), [50, null, 50], 'a zone missing in one period is null there, not zero');
  assert.deepEqual(m.frames?.domain, [10, 102]);
  assert.deepEqual(m.frames?.median, [50, 60.5, 50], 'the median of the zones that have a value');
  assert.equal(m.frames?.label, 'Population · sum');
  // The frame values ride on the mapped features, for the map to colour by.
  const fa = m.geojson?.features?.find((f) => f.properties?.id === 'a');
  assert.equal(fa?.properties?.__f2, 30);
});

test('a trend reads its periods from each zone\'s series; the trend chart is not repeated', () => {
  const props = (s: number[]) => ({ unit: '%/year', label: '2000–2020 trend', series: s, periods: ['2000', '2010', '2020'] });
  const p = plan([step('s1', 'gc:operator/zonal-stats', { raster: 'card:gc:data/pop@each' }), step('s2', 'gc:operator/zone-trend'), step('s3', 'gc:operator/choropleth', { zones: 'step:s2.table' })]);
  const r = run([ev('s2', 'gc:operator/zone-trend', [zone('a', 'A', 3.1, props([1, 2, 3])), zone('b', 'B', 0.5, props([5, 5, 6]))], { chart: { x: [2000], series: [] } })]);
  const m = resultModel(r, p, { zh: true, cardName });
  assert.equal(m.frames?.kind, 'trend');
  assert.deepEqual(m.frames?.values.get('b'), [5, 5, 6]);
  assert.equal(m.unit, '%/year');
  assert.equal(m.zones[0].name, 'A区', 'Chinese names in Chinese');
  assert.equal(m.charts.length, 0);
  const s = storyOf(m, fmt, fmt);
  assert.ok(s.some((x) => x.key === 'time' && x.play && x.frame === 0));
});

test('a change keeps before and after, and shows the two periods as frames', () => {
  const c = (id: string, v: number, b: number, a: number) => zone(id, id.toUpperCase(), v, { unit: '%', label: '2010 → 2020', before: b, after: a, from: '2010', to: '2020' });
  const p = plan([step('s3', 'gc:operator/zone-change'), step('s4', 'gc:operator/choropleth', { zones: 'step:s3.table' })]);
  const r = run([ev('s3', 'gc:operator/zone-change', [c('a', 20, 100, 120), c('b', -10, 50, 45), c('c', 5, 10, 10.5), c('d', 1, 7, 7.07)])]);
  const m = resultModel(r, p, { zh: false });
  assert.equal(m.change?.from, '2010');
  assert.equal(m.change?.before.get('b'), 50);
  assert.equal(m.frames?.kind, 'change');
  assert.deepEqual(m.frames?.values.get('a'), [100, 120]);
  const s = storyOf(m, fmt, fmt);
  const ch = s.find((x) => x.key === 'change')!;
  assert.deepEqual(ch.select, ['a', 'b']);
  assert.ok(!s.some((x) => x.key === 'time'), 'two periods are not a time series');
});

test('a "run for each" batch joins its comparison to the mapped zones by name', () => {
  const p = plan([step('s1', 'gc:operator/zonal-stats'), step('s2', 'gc:operator/choropleth', { zones: 'step:s1.table' })]);
  const r = run([ev('s1', 'gc:operator/zonal-stats', [zone('x1', 'Alpha', 3), zone('x2', 'Beta', 4)])]);
  const m = resultModel(r, p, { zh: false, compare: { zones: ['Alpha', 'Beta'], series: [{ label: '500', values: { Alpha: 1, Beta: 2 } }, { label: '1000', values: { Alpha: 3 } }] } });
  assert.equal(m.frames?.kind, 'sweep');
  assert.deepEqual(m.frames?.values.get('x2'), [2, null]);
});

test('the map shows the selection; the criteria come from the scored zones with the plan\'s labels', () => {
  const scored = [zone('a', 'A', 0.9, { c1: 10, c2: 0.2, selected: true }), zone('b', 'B', 0.5, { c1: 5, c2: 0.5 }), zone('c', 'C', 0.1, { c1: 1, c2: 0.9 })];
  const p = plan([step('s4', 'gc:operator/zone-score', {}, { labels: 'density|coverage' }), step('s5', 'gc:operator/zone-select'), step('s6', 'gc:operator/choropleth', { zones: 'step:s5.table' })]);
  const r = run([ev('s4', 'gc:operator/zone-score', scored), ev('s5', 'gc:operator/zone-select', [scored[0]]), ev('s7', 'gc:skill/uncertainty-note', [], { text: 'Scores are relative. Second sentence. Third.' })]);
  const m = resultModel(r, p, { zh: false });
  assert.equal(m.stepId, 's5');
  assert.deepEqual(m.zones.map((z) => z.id), ['a']);
  assert.deepEqual(m.criteria?.labels, ['density', 'coverage']);
  assert.deepEqual(m.criteria?.zones.filter((z) => z.selected).map((z) => z.id), ['a']);
  assert.equal(m.frames, null);
  const s = storyOf(m, fmt, fmt);
  assert.deepEqual(s.map((x) => x.key), ['overview', 'criteria', 'caveats']);
  assert.equal(s.at(-1)!.vars.note, 'Scores are relative. Second sentence.');
});

test('two periods read by a loop for a change are a change, not a time series', () => {
  const c = (id: string, v: number, b: number, a: number) => zone(id, id, v, { unit: '%', before: b, after: a, from: '2010', to: '2020' });
  const p = plan([step('s1', 'gc:operator/zonal-stats', { raster: 'card:gc:data/pop@each' }), step('s2', 'gc:operator/zone-change'), step('s3', 'gc:operator/choropleth', { zones: 'step:s2.table' })], [{ id: 'g1', steps: ['s1'], over: 'period', values: ['2010', '2020'] }]);
  const r = run([ev('s1-2010', 'gc:operator/zonal-stats', [zone('a', 'a', 1), zone('b', 'b', 2)]), ev('s1-2020', 'gc:operator/zonal-stats', [zone('a', 'a', 2), zone('b', 'b', 3)]), ev('s2', 'gc:operator/zone-change', [c('a', 100, 1, 2), c('b', 50, 2, 3)])]);
  const m = resultModel(r, p, { zh: false, cardName });
  assert.equal(m.frames?.kind, 'change');
  assert.ok(!storyOf(m, fmt, fmt).some((x) => x.key === 'time'));
});
