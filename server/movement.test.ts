import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { GeoCard, Plan } from '../shared/schema/index.ts';
import { addGrant, domainOf, placement, policyOf, revokeGrant, summarises } from './movement.ts';
import { buildReport, reportMarkdown } from './report.ts';
import { PRIVATE_NODES } from './sdk/geonexus.ts';
import { getCard, state } from './store.ts';
import { workspaces, type Workspace } from './workspaces.ts';

// A local workspace with one file, on a node that can (or cannot) run the platform's operators.
const NODE = 'local-mvtest';
const CARD = 'gc:data/ws.mvtest.hospitals-abc123';
const ws: Workspace = { id: 'ws_mvtest', projectId: 'proj_mv', ownerId: 'u_mv', kind: 'local', name: 'mv', createdAt: '2026-01-01T00:00:00Z', node: { id: NODE, online: true, skills: ['ws.profile', 'point-count', 'buffer', 'feature-map'] }, resources: [{ id: 'data.hospitals.abc123', name: 'hospitals', adapter: 'geojson', kind: 'vector', cardId: CARD }] };
workspaces().push(ws);
PRIVATE_NODES.set(NODE, { url: 'http://127.0.0.1:1', ownerId: 'u_mv', workspaceId: ws.id, lastSeen: Date.now() });
state.userCards.push({
  id: CARD, version: '1.0.0', type: 'data', source: 'local', status: 'draft',
  extensions: { workspace: { id: ws.id, owner: 'u_mv', project: 'proj_mv', node: NODE, resource: 'data.hospitals.abc123', tool: 'read', adapter: 'geojson', kind: 'vector' } },
  discoverable: { name: { en: 'hospitals (my workspace)' }, summary: { en: '' }, topics: [], concepts: ['facility.hospital'], keywords: [], coverage: {}, provider: { id: 'u_mv', name: 'mv', node: NODE }, license: 'Private' },
  invocable: { binding: { protocol: 'geomcp', uri: `geomcp://${NODE}/read` }, auth: 'private', inputs: [], params: [], outputs: [{ required: true, name: 'features', kind: 'vector', geometry: 'point', crs: 'EPSG:4326', semantic: 'facility.hospital', valueKind: 'none' }] },
} as unknown as GeoCard);

const step = (id: string, cardId: string, inputs: Record<string, string>) => ({ id, cardId, params: {}, inputs });
const plan = (...steps: ReturnType<typeof step>[]): Plan => ({ id: 'p_mv', taskId: 't_mv', steps, assumptions: [] } as unknown as Plan);
const ZONES = 'card:gc:data/admin-districts';
const count = plan(step('s1', 'gc:operator/point-count', { points: `card:${CARD}`, zones: ZONES }), step('s2', 'gc:operator/choropleth', { features: 'step:s1.zones' }));
const policy = (p: 'open' | 'ask' | 'stay') => { ws.movement = { 'data.hospitals.abc123': p }; };

test('a file in a local workspace stays unless its owner says otherwise; other data is open', () => {
  ws.movement = undefined;
  assert.equal(policyOf(getCard(CARD)), 'stay');
  assert.equal(policyOf(getCard('gc:data/admin-districts')), 'open');
  assert.equal(domainOf(NODE), `local:${NODE}`);
  assert.equal(domainOf('gh-compute-01'), 'platform');
  assert.equal(domainOf('geoharness'), 'platform');
});

test('compute goes to the data: a step reading a file that stays runs on the file\'s node', () => {
  policy('stay');
  const r = placement(count);
  assert.equal(r.ok, true);
  assert.equal(r.steps.s1.node, NODE);
  assert.equal(r.steps.s1.planned, 'gh-compute-01');
  assert.deepEqual(r.steps.s1.inPlace, { points: CARD });
  // The open zones are sent to the private node; the private file is in no move at all.
  assert.deepEqual(r.moves.filter((m) => m.step === 's1').map((m) => [m.cardId, m.to, m.basis]), [['gc:data/admin-districts', NODE, 'open']]);
  assert.ok(!r.moves.some((m) => m.cardId === CARD));
  // Counts per zone are a summary: they leave, and the map is drawn on the platform as usual.
  assert.equal(r.steps.s1.hold, undefined);
  assert.equal(r.steps.s2.node, 'gh-compute-01');
});

test('a node that cannot run the operator: `stay` blocks, `ask` needs the owner, a grant allows and is recorded', () => {
  ws.node!.skills = ['ws.profile'];
  policy('stay');
  let r = placement(count);
  assert.equal(r.ok, false);
  assert.deepEqual(r.needs.map((n) => [n.status, n.kind, n.cardId, n.to]), [['blocked', 'data', CARD, 'gh-compute-01']]);
  policy('ask');
  r = placement(count);
  assert.equal(r.ok, false);
  assert.equal(r.needs[0].status, 'ask');
  assert.equal(r.needs[0].owner, 'u_mv');
  const g = addGrant('u_mv', { cardId: CARD, to: 'gh-compute-01', scope: 'project', projectId: 'proj_mv' });
  assert.equal(placement(count, { projectId: 'other' }).ok, false, 'a project grant does not cover another project');
  r = placement(count, { projectId: 'proj_mv' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.moves.filter((m) => m.cardId === CARD).map((m) => [m.from, m.to, m.basis, m.grant]), [[NODE, 'gh-compute-01', 'grant', g.id]]);
  revokeGrant(g.id);
  assert.equal(placement(count, { projectId: 'proj_mv' }).ok, false, 'revoked');
  ws.node!.skills = ['ws.profile', 'point-count', 'buffer', 'feature-map'];
});

test('an approved move is not used when the step can run where the data is', () => {
  policy('ask');
  const g = addGrant('u_mv', { cardId: CARD, to: 'gh-compute-01', scope: 'always' });
  const r = placement(count);
  assert.equal(r.steps.s1.node, NODE);
  assert.ok(!r.moves.some((m) => m.basis === 'grant'));
  revokeGrant(g.id);
});

test('private data in another shape is kept on its node; a step that needs it runs there too', () => {
  policy('stay');
  const p = plan(step('s1', 'gc:operator/buffer', { features: `card:${CARD}` }), step('s2', 'gc:operator/point-count', { points: 'step:s1.buffered', zones: ZONES }), step('s3', 'gc:operator/choropleth', { features: 'step:s2.zones' }));
  const r = placement(p);
  assert.equal(r.ok, true);
  assert.equal(r.steps.s1.node, NODE);
  assert.deepEqual(r.steps.s1.hold, { home: NODE, policy: 'stay', sources: [CARD] });
  assert.equal(r.steps.s2.node, NODE, 'the buffered points never left, so the count runs beside them');
  assert.equal(r.steps.s2.hold, undefined);
  assert.equal(r.steps.s3.node, 'gh-compute-01');
});

test('a final result that is the private data itself stays; with `ask` the owner can bring it back', () => {
  policy('stay');
  const p = plan(step('s1', 'gc:operator/feature-map', { features: `card:${CARD}` }));
  let r = placement(p);
  assert.equal(r.ok, true, 'the run works; the result stays on the node');
  assert.deepEqual(r.needs.map((n) => [n.kind, n.status, n.to]), [['result', 'blocked', 'geoharness']]);
  policy('ask');
  r = placement(p);
  assert.deepEqual(r.needs.map((n) => [n.kind, n.status]), [['result', 'ask']]);
  const g = addGrant('u_mv', { cardId: CARD, to: 'geoharness', scope: 'once' });
  r = placement(p);
  assert.equal(r.steps.s1.release, true);
  assert.equal(r.steps.s1.hold, undefined);
  assert.equal(r.needs.length, 0);
  revokeGrant(g.id);
});

test('summarises: per-zone figures leave, unless the private data is the zones', () => {
  const pc = getCard('gc:operator/point-count');
  assert.equal(summarises(pc, ['points']), true);
  assert.equal(summarises(pc, ['zones']), false);
  assert.equal(summarises(getCard('gc:operator/buffer'), ['features']), false);
  assert.equal(summarises(getCard('gc:skill/uncertainty-note'), ['result']), true);
});

test('the report says what moved and why, and what did not move', () => {
  const at = '2026-12-10T00:00:00Z';
  const run = { id: 'run_mv', taskId: 't_mv', planId: 'p_mv', status: 'succeeded', acceptance: {}, createdAt: at, evidence: [
    { stepId: 's1', cardId: 'gc:operator/point-count', version: '1.0.0', nodeId: NODE, status: 'ok', startedAt: at, finishedAt: at, checks: [], outputs: {}, assumptions: [], simulated: false,
      movement: { planned: 'gh-compute-01', inPlace: [CARD], moves: [{ what: 'gc:data/admin-districts', label: 'districts', cardId: 'gc:data/admin-districts', from: 'gh-data-01', to: NODE, policy: 'open', basis: 'open' }] } },
  ] };
  const rep = buildReport([{ run: run as never }], { plans: new Map([['p_mv', count]]) });
  assert.deepEqual(rep.flows.map((f) => [f.from, f.to, f.basis, f.policy]), [['gh-data-01', NODE, ['open'], 'open']]);
  assert.deepEqual(rep.inPlace, [{ node: NODE, what: ['hospitals (my workspace)'], steps: ['s1'], insteadOf: ['gh-compute-01'] }]);
  const md = reportMarkdown(rep);
  assert.match(md, /\| gh-data-01 \| local-mvtest \|.*\| may be copied \| open data \|/);
  assert.match(md, /\*\*Did not move\*\* — hospitals \(my workspace\): read where it is, on local-mvtest; the operator ran there instead of on gh-compute-01/);
});
