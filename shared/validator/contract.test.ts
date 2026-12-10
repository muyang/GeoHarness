import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validatePlan, type ValidationContext } from './contract.ts';
import { CARDS, CONCEPTS } from '../../server/seed.ts';
import type { Plan } from '../schema/plan.ts';
import { descriptionLevel } from '../schema/geocard.ts';

const ctx: ValidationContext = {
  getCard: (id) => CARDS.find((c) => c.id === id),
  getConcept: (id) => CONCEPTS.find((c) => c.id === id),
};
const plan = (steps: Plan['steps']): Plan => ({ id: 'p', origin: 'llm', attempt: 1, steps, assumptions: [] });

const floodSteps: Plan['steps'] = [
  { id: 'align', cardId: 'gc:operator/raster-align', inputs: { source: 'card:gc:data/s1-flood-mask', reference: 'card:gc:data/worldpop-2020' }, params: { method: 'fraction' } },
  { id: 'expose', cardId: 'gc:operator/exposure-overlay', inputs: { hazard: 'step:align.aligned', population: 'card:gc:data/worldpop-2020' }, params: {} },
  { id: 'zonal', cardId: 'gc:operator/zonal-stats', inputs: { values: 'step:expose.exposed', zones: 'card:gc:data/admin-districts' }, params: {} },
  { id: 'map', cardId: 'gc:operator/choropleth', inputs: { features: 'step:zonal.table' }, params: {} },
];

test('flood exposure plan passes', () => {
  const r = validatePlan(plan(floodSteps), ctx);
  assert.deepEqual(r.issues.filter((i) => i.severity === 'error'), []);
  assert.equal(r.ok, true);
});

test('skipping alignment is caught (valueKind + resolution)', () => {
  const steps = floodSteps.filter((s) => s.id !== 'align').map((s) => (s.id === 'expose' ? { ...s, inputs: { ...s.inputs, hazard: 'card:gc:data/s1-flood-mask' } } : s));
  const r = validatePlan(plan(steps), ctx);
  assert.equal(r.ok, false);
  const codes = r.issues.map((i) => i.code);
  assert.ok(codes.includes('AGGREGATION_INVALID'));
  assert.ok(codes.includes('RESOLUTION_MISMATCH'));
  assert.equal(r.edges['expose.hazard'], 'incompatible');
});

test('density cannot be summed by zone', () => {
  const steps = floodSteps.map((s) => (s.id === 'expose' ? { ...s, inputs: { ...s.inputs, population: 'card:gc:data/worldpop-density-2020' } } : s));
  const r = validatePlan(plan(steps), ctx);
  assert.ok(r.issues.some((i) => i.code === 'SEMANTIC_MISMATCH' && i.params.relation === 'related'));
});

test('buffer is related to, not equivalent to, a walking service area', () => {
  const r = validatePlan(
    plan([
      { id: 'buf', cardId: 'gc:operator/buffer', inputs: { features: 'card:gc:data/osm-bus-stops' }, params: { distance: 800 } },
      { id: 'cov', cardId: 'gc:operator/coverage-ratio', inputs: { service_area: 'step:buf.buffer', population: 'card:gc:data/worldpop-2020', zones: 'card:gc:data/admin-districts' }, params: {} },
    ]),
    ctx,
  );
  const i = r.issues.find((x) => x.code === 'SEMANTIC_MISMATCH');
  assert.ok(i);
  assert.equal(i!.params.relation, 'related');
  assert.equal(r.edges['cov.service_area'], 'incompatible');
});

test('walking service area satisfies service area (narrower)', () => {
  const r = validatePlan(
    plan([
      { id: 'sa', cardId: 'gc:operator/walk-service-area', inputs: { stops: 'card:gc:data/osm-bus-stops', network: 'card:gc:data/osm-walk-network' }, params: { minutes: 10 } },
      { id: 'cov', cardId: 'gc:operator/coverage-ratio', inputs: { service_area: 'step:sa.service_area', population: 'card:gc:data/worldpop-2020', zones: 'card:gc:data/admin-districts' }, params: {} },
    ]),
    ctx,
  );
  assert.equal(r.ok, true, JSON.stringify(r.issues));
});

test('unknown cards, cycles, bad params and catalog-only cards', () => {
  const r = validatePlan(
    plan([
      { id: 'a', cardId: 'gc:operator/does-not-exist', inputs: {}, params: {} },
      { id: 'b', cardId: 'gc:operator/walk-service-area', inputs: { stops: 'card:gc:data/osm-bus-stops', network: 'card:gc:data/landsat-c2-l2' }, params: { minutes: 600 } },
    ]),
    ctx,
  );
  const codes = r.issues.map((i) => i.code);
  assert.ok(codes.includes('UNKNOWN_CARD'));
  assert.ok(codes.includes('NOT_INVOCABLE'));
  assert.ok(codes.includes('PARAM_INVALID'));
  const cyc = validatePlan(plan([{ id: 'x', cardId: 'gc:operator/buffer', inputs: { features: 'step:y.buffer' }, params: {} }, { id: 'y', cardId: 'gc:operator/buffer', inputs: { features: 'step:x.buffer' }, params: {} }]), ctx);
  assert.ok(cyc.issues.some((i) => i.code === 'CYCLE'));
});

test('description levels', () => {
  const lv = (id: string) => descriptionLevel(CARDS.find((c) => c.id === id)!);
  assert.equal(lv('gc:operator/zonal-stats'), 4);
  assert.equal(lv('gc:agent/retrieval'), 1);
  assert.equal(lv('gc:model/mgearth-catalog'), 2);
  assert.equal(lv('gc:operator/walk-service-area'), 3);
});

test('every seed card satisfies the GeoCard schema', async () => {
  const { GeoCard } = await import('../schema/geocard.ts');
  for (const c of CARDS) {
    const r = GeoCard.safeParse(c);
    assert.ok(r.success, `${c.id}: ${r.success ? '' : r.error.message}`);
  }
});

test('multi-criteria score: criteria must be numbers per zone; oversized plans are refused', () => {
  const zonal = floodSteps.slice(0, 3);
  const ok = validatePlan(plan([...zonal, { id: 'score', cardId: 'gc:operator/zone-score', inputs: { c1: 'step:zonal.table', c2: 'step:zonal.table' }, params: { directions: 'high,low' } }]), ctx);
  assert.ok(!ok.issues.some((i) => i.code === 'VALUE_NOT_NUMERIC'), JSON.stringify(ok.issues));
  // District outlines carry names, not values: scoring them is caught before anything runs.
  const bad = validatePlan(plan([...zonal, { id: 'score', cardId: 'gc:operator/zone-score', inputs: { c1: 'step:zonal.table', c2: 'card:gc:data/admin-districts' }, params: {} }]), ctx);
  assert.ok(bad.issues.some((i) => i.code === 'VALUE_NOT_NUMERIC' && i.input === 'c2'), JSON.stringify(bad.issues.map((i) => i.code)));
  assert.equal(bad.ok, false);
  const big = validatePlan(plan(Array.from({ length: 61 }, (_, i) => ({ id: `m${i}`, cardId: 'gc:operator/choropleth', inputs: { features: 'step:zonal.table' }, params: {} }))), ctx);
  assert.ok(big.issues.some((i) => i.code === 'PLAN_TOO_LARGE'));
});

test('a read pinned to a period the card does not cover is refused; a change compares one quantity', () => {
  const bad = validatePlan(plan([{ id: 'z', cardId: 'gc:operator/zonal-stats', inputs: { values: 'card:gc:data/worldpop-2020@1990', zones: 'card:gc:data/admin-districts' }, params: {} }]), ctx);
  assert.ok(bad.issues.some((i) => i.code === 'TEMPORAL_MISMATCH' && i.params.want === '1990'), JSON.stringify(bad.issues.map((i) => i.code)));
  const zonal = floodSteps.slice(0, 3);
  const mixed = validatePlan(plan([...zonal, { id: 'd', cardId: 'gc:operator/zonal-density', inputs: { values: 'card:gc:data/worldpop-2020', zones: 'card:gc:data/admin-districts' }, params: {} },
    { id: 'c', cardId: 'gc:operator/zone-change', inputs: { before: 'step:zonal.table', after: 'step:d.table' }, params: { mode: 'percent' } }]), ctx);
  assert.ok(mixed.issues.some((i) => i.code === 'SEMANTIC_MISMATCH' && i.stepId === 'c'), JSON.stringify(mixed.issues.map((i) => `${i.code}@${i.stepId}`)));
});
