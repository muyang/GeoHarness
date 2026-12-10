import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateDetailed, validatePlan, type ValidationContext } from '../validator/contract.ts';
import { expandPlan } from './expand.ts';
import { CARDS, CONCEPTS } from '../../server/seed.ts';
import type { GeoCard, Plan } from '../schema/index.ts';

// A population series (2000–2020) and a workflow card, besides the seed catalogue.
const pop = CARDS.find((c) => c.id === 'gc:data/worldpop-2020')!;
const series: GeoCard = { ...pop, id: 'gc:data/pop-series', discoverable: { ...pop.discoverable, coverage: { ...pop.discoverable.coverage, temporal: { start: '2000-01-01', end: '2020-12-31' } } } };
const pop1km: GeoCard = { ...pop, id: 'gc:data/pop-1km' };
const wf: GeoCard = {
  ...CARDS.find((c) => c.id === 'gc:operator/zonal-stats')!, id: 'gc:workflow/pop-by-zone', type: 'workflow',
  invocable: { binding: { protocol: 'local', uri: 'workflow://pop-by-zone' }, auth: 'project', inputs: [{ name: 'zones', kind: 'vector', geometry: 'polygon', required: true }], params: [], outputs: CARDS.find((c) => c.id === 'gc:operator/zonal-stats')!.invocable!.outputs },
  workflow: { steps: [{ id: 's1', cardId: 'gc:operator/zonal-stats', inputs: { values: 'card:gc:data/worldpop-2020' }, params: {} }], acceptance: [], inputs: [{ name: 'zones', to: ['s1.zones'] }], outputs: [{ name: 'table', from: 's1.table' }], slots: [] },
};
const extra = [series, pop1km, wf];
const ctx: ValidationContext = { getCard: (id) => extra.find((c) => c.id === id) ?? CARDS.find((c) => c.id === id), getConcept: (id) => CONCEPTS.find((c) => c.id === id) };
const plan = (p: Partial<Plan> & Pick<Plan, 'steps'>): Plan => ({ id: 'p', origin: 'manual', attempt: 1, assumptions: [], ...p });
const zonal = (values: string) => ({ id: 'z', cardId: 'gc:operator/zonal-stats', inputs: { values, zones: 'card:gc:data/admin-districts' }, params: {} });
const errors = (r: { issues: { severity: string; code: string; stepId?: string }[] }) => r.issues.filter((i) => i.severity === 'error').map((i) => `${i.code}@${i.stepId ?? ''}`);

test('a loop runs its body once per period; a gather feeds every iteration to one input', () => {
  const p = plan({
    steps: [zonal('card:gc:data/pop-series@each'), { id: 't', cardId: 'gc:operator/zone-trend', inputs: { series: 'step:z.table[]' }, params: {} }],
    groups: [{ id: 'g', steps: ['z'], over: 'period', values: ['2010', '2015', '2020'] }],
  });
  const ex = expandPlan(p, ctx);
  assert.deepEqual(ex.issues, []);
  assert.deepEqual(ex.plan.steps.map((s) => s.id), ['z-2010', 'z-2015', 'z-2020', 't']);
  assert.equal(ex.plan.steps[0].inputs.values, 'card:gc:data/pop-series@2010');
  assert.equal(ex.plan.steps[0].inputs.zones, 'card:gc:data/admin-districts', 'refs outside the loop are shared');
  assert.deepEqual(ex.plan.steps[3].inputs, { 'series#0': 'step:z-2010.table', 'series#1': 'step:z-2015.table', 'series#2': 'step:z-2020.table' });
  assert.equal(ex.plan.steps[3].params.labels, '2010,2015,2020');
  assert.equal(ex.origin.get('z-2015')?.template, 'z');
  const r = validatePlan(p, ctx);
  assert.deepEqual(errors(r), []);
  assert.ok(r.edges['t.series'] && r.edges['z.values'], 'edges are reported on the authored steps');
});

test('loops are checked as they run: every period against the data, the series against its input', () => {
  // The 100 m population only covers 2020: two of three periods are outside it, reported once on the authored step.
  const r = validatePlan(plan({
    steps: [zonal('card:gc:data/worldpop-2020@each'), { id: 't', cardId: 'gc:operator/zone-trend', inputs: { series: 'step:z.table[]' }, params: {} }],
    groups: [{ id: 'g', steps: ['z'], over: 'period', values: ['2010', '2015', '2020'] }],
  }), ctx);
  const tm = r.issues.filter((i) => i.code === 'TEMPORAL_MISMATCH');
  assert.equal(tm.length, 1);
  assert.equal(tm[0].stepId, 'z');
  assert.equal(tm[0].params.iterations, 2);
  // A trend needs three periods.
  const two = validatePlan(plan({
    steps: [zonal('card:gc:data/pop-series@each'), { id: 't', cardId: 'gc:operator/zone-trend', inputs: { series: 'step:z.table[]' }, params: {} }],
    groups: [{ id: 'g', steps: ['z'], over: 'period', values: ['2010', '2020'] }],
  }), ctx);
  assert.ok(errors(two).includes('MISSING_INPUT@t'));
});

test('one iteration by index; refs into a loop must say which iterations', () => {
  const ok = validateDetailed(plan({
    steps: [zonal('card:gc:data/pop-series@each'), { id: 'c', cardId: 'gc:operator/zone-change', inputs: { before: 'step:z.table[0]', after: 'step:z.table[-1]' }, params: { mode: 'percent' } }],
    groups: [{ id: 'g', steps: ['z'], over: 'period', values: ['2010', '2020'] }],
  }), ctx);
  assert.deepEqual(errors(ok.report), []);
  assert.deepEqual(ok.flat.steps.find((s) => s.id === 'c')!.inputs, { before: 'step:z-2010.table', after: 'step:z-2020.table' });
  const cases: [Plan, RegExp][] = [
    [plan({ steps: [zonal('card:gc:data/pop-series@each'), { id: 'c', cardId: 'gc:operator/choropleth', inputs: { features: 'step:z.table' }, params: {} }], groups: [{ id: 'g', steps: ['z'], over: 'period', values: ['2010', '2020'] }] }), /without saying which iterations/],
    [plan({ steps: [zonal('card:gc:data/pop-series'), { id: 'c', cardId: 'gc:operator/zone-trend', inputs: { series: 'step:z.table[]' }, params: {} }] }), /not in a loop/],
    [plan({ steps: [zonal('card:gc:data/pop-series@each')] }), /only means something inside a loop/],
    [plan({ steps: [zonal('card:gc:data/pop-series@each')], groups: [{ id: 'g', steps: ['z'], over: 'period', values: ['2010', 'soon'] }] }), /not a period/],
  ];
  for (const [p, msg] of cases) {
    const r = validatePlan(p, ctx);
    assert.equal(r.ok, false);
    assert.ok(r.issues.some((i) => i.code === 'GROUP_INVALID' && msg.test(i.message)), `${msg}: ${JSON.stringify(r.issues.map((i) => i.message))}`);
  }
});

test('fallbacks: an alternative with the same outputs, on standby, independent of the step it replaces', () => {
  const base = [zonal('card:gc:data/worldpop-2020'), { id: 'zb', cardId: 'gc:operator/zonal-stats', inputs: { values: 'card:gc:data/pop-1km', zones: 'card:gc:data/admin-districts' }, params: {} }, { id: 'm', cardId: 'gc:operator/choropleth', inputs: { features: 'step:z.table' }, params: {} }];
  assert.deepEqual(errors(validatePlan(plan({ steps: base, fallbacks: [{ step: 'z', use: 'zb', when: ['failed'] }] }), ctx)), []);
  const bad: [Plan, RegExp][] = [
    [plan({ steps: [...base, { id: 'm2', cardId: 'gc:operator/choropleth', inputs: { features: 'step:zb.table' }, params: {} }], fallbacks: [{ step: 'z', use: 'zb', when: ['failed'] }] }), /is read by m2/],
    [plan({ steps: base.map((s) => (s.id === 'zb' ? { ...s, cardId: 'gc:operator/choropleth', inputs: { features: 'step:z.table' } } : s)), fallbacks: [{ step: 'z', use: 'zb', when: ['failed'] }] }), /depends on z/],
    // A map cannot stand in for a zone table.
    [plan({ steps: [...base, { id: 'zc', cardId: 'gc:operator/choropleth', inputs: { features: 'card:gc:data/admin-districts' }, params: {} }], fallbacks: [{ step: 'z', use: 'zc', when: ['failed'] }] }), /has no output "table"/],
  ];
  for (const [p, msg] of bad) {
    const r = validatePlan(p, ctx);
    assert.ok(r.issues.some((i) => i.code === 'FALLBACK_INVALID' && msg.test(i.message)), `${msg}: ${JSON.stringify(r.issues.map((i) => `${i.code} ${i.message}`))}`);
  }
  // Not inside a loop: every period of a series must come from one source.
  const loop = validatePlan(plan({ steps: [zonal('card:gc:data/pop-series@each'), { ...base[1], id: 'zb' }, { id: 't', cardId: 'gc:operator/zone-trend', inputs: { series: 'step:z.table[]' }, params: {} }], groups: [{ id: 'g', steps: ['z'], over: 'period', values: ['2010', '2015', '2020'] }], fallbacks: [{ step: 'z', use: 'zb', when: ['failed'] }] }), ctx);
  assert.ok(loop.issues.some((i) => i.code === 'FALLBACK_INVALID' && /one source/.test(i.message)));
});

test('a workflow card runs as one step: its inputs feed its steps, its outputs are theirs', () => {
  const p = plan({ steps: [{ id: 'w', cardId: 'gc:workflow/pop-by-zone', inputs: { zones: 'card:gc:data/admin-districts' }, params: {} }, { id: 'm', cardId: 'gc:operator/choropleth', inputs: { features: 'step:w.table' }, params: {} }] });
  const d = validateDetailed(p, ctx);
  assert.deepEqual(errors(d.report), []);
  assert.deepEqual(d.flat.steps.map((s) => s.id), ['w-s1', 'm']);
  assert.deepEqual(d.flat.steps[0].inputs, { values: 'card:gc:data/worldpop-2020', zones: 'card:gc:data/admin-districts' });
  assert.equal(d.flat.steps[1].inputs.features, 'step:w-s1.table');
  assert.ok(d.report.passed.w, 'checks are reported on the workflow step');
  const missing = validatePlan(plan({ steps: [{ id: 'w', cardId: 'gc:workflow/pop-by-zone', inputs: {}, params: {} }] }), ctx);
  assert.ok(missing.issues.some((i) => i.code === 'MISSING_INPUT' && i.stepId === 'w'));
});
