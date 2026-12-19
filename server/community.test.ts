import assert from 'node:assert/strict';
import { after, beforeEach, test } from 'node:test';
import type { GeoCard, Run } from '../shared/schema/index.ts';
import { register } from './auth.ts';
import { acknowledge, authNode, communityNode, communityNodes, CommunityError, connect, createNode, decide, heartbeat, HEALTHY, idProblem, inNamespace, libraryVersion, onRun, providerPlan, recheck, removeNode, requestAdmission, rotateToken, routeStep, seen, tick, uptime, updateNode } from './community.ts';
import { endpointProblem, kindOf } from './netguard.ts';
import { limitsOf, membership } from './plans.ts';
import { balanceOf, EARN, ledger, SERVED_PER_NODE } from './points.ts';
import { relayAlive, relayAnswer, relayDrop, relayNext, relayReturn } from './relay.ts';
import { CARDS } from './seed.ts';
import { nodeFetch } from './sdk/transport.ts';
import { COMMUNITY_NODES } from './sdk/geonexus.ts';
import { policyOf } from './movement.ts';
import { canSee, communityOf, getCard, state, type User } from './store.ts';

const st = state as typeof state & { points?: unknown[]; pointUses?: unknown; audit?: { action: string; target?: string }[]; communityNodes?: unknown[] };
const fakes: { stop: () => void }[] = [];
beforeEach(() => {
  for (const f of fakes.splice(0)) f.stop();
  for (const n of [...communityNodes()]) { relayDrop(n.id); COMMUNITY_NODES.delete(n.id); }
  for (let i = CARDS.length - 1; i >= 0; i--) if (communityOf(CARDS[i])) CARDS.splice(i, 1);
  state.users = []; state.sessions = []; state.projects = []; state.runs = [];
  st.points = []; st.pointUses = undefined; st.audit = []; st.communityNodes = [];
  state.nodeAdmin = {};
});
after(() => { for (const f of fakes.splice(0)) f.stop(); for (const n of communityNodes()) relayDrop(n.id); });

const PW = 'correct horse battery';
const make = (name: string, profile?: User['profile']) => { const u = register(name, PW).user; if (profile) u.profile = profile; return u; };
const status = (f: () => unknown) => { try { f(); return 200; } catch (e) { return (e as CommunityError).status; } };
const rejects = async (f: () => Promise<unknown>) => { try { await f(); return { status: 200, message: '' }; } catch (e) { return { status: (e as CommunityError).status, message: (e as Error).message }; } };

const data = (node: string, name: string, policy?: 'open' | 'ask' | 'stay', bound = node): GeoCard => ({
  id: `gc:data/${node}.${name}`, version: '1.0.0', type: 'data', source: 'third_party', status: 'public',
  discoverable: { name: { en: name }, summary: { en: `${name} of ${node}` }, topics: [], concepts: ['facility.hospital'], keywords: [name], coverage: { bbox: [30, -2, 31, -1] }, provider: { id: node, name: 'whoever', node }, license: 'CC-BY-4.0' },
  invocable: { binding: { protocol: 'geomcp', uri: `geomcp://${bound}/${name}` }, auth: 'public', inputs: [], params: [], outputs: [{ name: 'features', kind: 'vector', required: true, crs: 'EPSG:4326', geometry: 'point', semantic: 'facility.hospital', valueKind: 'none' }] },
  composable: { outputSemantics: 'facility.hospital', crsBehavior: 'preserve', preconditions: [], postconditions: [] },
  verifiable: { applicability: { en: 'test' }, qualityCriteria: [], referenceCases: [], reports: [] },
  evaluation: { ratings: 0, runs: 0 },
  extensions: policy ? { movement: { policy } } : {},
}) as unknown as GeoCard;

/** A GeoNode that reaches the server only through the relay, as a node behind a home router does. */
function fake(id: string, cards: () => GeoCard[], opts: { calls?: string[]; says?: string; poll?: () => void; slowly?: () => Promise<void> } = {}) {
  let on = true;
  const loop = async () => {
    while (on) {
      const r = await relayNext(id, 1000);
      if (!r || !on) { if (r) relayReturn(id, r.rid); continue; }
      opts.calls?.push(`${r.method} ${r.path}`);
      opts.poll?.();
      let body: unknown = { error: 'not found' }, code = 404;
      if (r.path === '/health') { body = { status: 'ok', node: opts.says ?? id, version: 'test' }; code = 200; }
      if (r.path === '/geomcp') {
        const q = JSON.parse(r.body ?? '{}') as { id: string; method: string; params?: { skill?: string } };
        code = 200;
        if (q.method === 'geo.describe') body = { jsonrpc: '2.0', id: q.id, result: { node_id: opts.says ?? id, skills: ['catalog.cards', 'job.status', 'layer.get'].map((name) => ({ name })) } };
        else if (q.method === 'geo.execute' && q.params?.skill === 'catalog.cards') { await opts.slowly?.(); body = { jsonrpc: '2.0', id: q.id, result: { outputs: { cards: cards() } } }; }
        else body = { jsonrpc: '2.0', id: q.id, error: { code: -32601, message: 'unknown method' } };
      }
      relayAnswer(id, r.rid, code, JSON.stringify(body));
    }
  };
  // Three polls at once, as the kit keeps them.
  for (let i = 0; i < 3; i++) void loop();
  const f = { stop: () => { on = false; relayDrop(id); } };
  fakes.push(f);
  return f;
}
const CARRIES = ['point-count', 'zonal-stats'];
async function connected(owner: User, id: string, cards: () => GeoCard[] = () => [data(id, 'clinics')], body: Record<string, unknown> = {}) {
  const { node, token } = createNode(owner, { id, name: `${id} node` });
  fake(id, cards);
  await connect(node, { relay: true, capacity: { cpu: 8, concurrency: 3 }, carries: CARRIES, library: libraryVersion(), ...body });
  return { node, token };
}

test('a node id is a slug that is not taken or reserved', () => {
  assert.equal(idProblem('my-lab'), null);
  for (const bad of ['ab', 'My-Lab', '9lives', 'a b', 'x'.repeat(25), 'lab-', 'la--b', 'geoharness', 'registry', 'gh-compute-01'.toUpperCase()]) assert.ok(idProblem(bad), bad);
  assert.ok(inNamespace('my-lab', 'gc:data/my-lab.clinics'));
  assert.ok(inNamespace('my-lab', 'gc:operator/my-lab.threshold-2'));
  for (const id of ['gc:data/other.clinics', 'gc:data/my-lab', 'gc:data/my-labx.clinics', 'gc:data/my-lab.', 'gc:data/my-lab.Bad Name']) assert.ok(!inNamespace('my-lab', id), id);
});

test('registering a node: the token is shown once, only its hash is kept, and the plan sets how many', () => {
  const u = make('ada');
  const other = make('ben');
  const { node, token } = createNode(other, { id: 'ben-lab', name: 'Ben\'s lab' });
  assert.match(token, /^ghn_[\w-]{20,}$/);
  assert.ok(!JSON.stringify(node).includes(token), 'the token is not stored');
  assert.equal(node.tokenHint, token.slice(-4));
  assert.equal(node.status, 'new');
  assert.equal(limitsOf(other).communityNodes, 1);
  assert.equal(status(() => createNode(other, { id: 'ben-lab-2' })), 403, 'a free account connects one node');
  assert.equal(status(() => createNode(u, { id: 'ben-lab' })), 409, 'the id is taken');
  assert.equal(status(() => createNode(u, { id: 'Bad Id' })), 400);
  assert.equal(limitsOf(u).communityNodes, 10, 'the administrator has the team plan');
  // The token opens the node's side of the API, and nothing else does.
  assert.equal(authNode('ben-lab', `Bearer ${token}`).id, 'ben-lab');
  assert.equal(status(() => authNode('ben-lab', 'Bearer ghn_wrong')), 403);
  assert.equal(status(() => authNode('ben-lab', undefined)), 401);
  assert.equal(status(() => authNode('nobody', `Bearer ${token}`)), 401);
  const next = rotateToken(node);
  assert.equal(status(() => authNode('ben-lab', `Bearer ${token}`)), 403, 'the old token stops working');
  assert.equal(authNode('ben-lab', `Bearer ${next}`).id, 'ben-lab');
  other.disabled = { at: new Date().toISOString(), by: u.id };
  assert.equal(status(() => authNode('ben-lab', `Bearer ${next}`)), 403, 'a disabled account\'s node cannot connect');
});

test('connecting: the protocol check runs through the relay, and the cards are the owner\'s alone', async () => {
  const admin = make('ada'), owner = make('ben'), other = make('cy');
  const calls: string[] = [];
  const { node } = createNode(owner, { id: 'ben-lab', name: 'Ben\'s lab' });
  fake('ben-lab', () => [data('ben-lab', 'clinics'), data('ben-lab', 'wells', 'stay'), data('someone-else', 'x', undefined, 'ben-lab'), data('ben-lab', 'elsewhere', undefined, 'another-node')], { calls });
  const r = await connect(node, { relay: true, capacity: { cpu: 8, memGB: 16, concurrency: 3, junk: 'x' }, carries: [...CARRIES, 'Bad Name'], library: libraryVersion(), host: 'bens-laptop' });
  assert.equal(r.status, 'connected');
  assert.equal(r.cards, 2);
  assert.equal(r.relay, true);
  assert.ok(calls.includes('GET /health') && calls.includes('POST /geomcp'), 'the check went through the relay');
  assert.equal(node.endpoint, 'relay://ben-lab');
  assert.equal(node.online, true);
  assert.deepEqual(node.capacity, { cpu: 8, memGB: 16, concurrency: 3 });
  assert.deepEqual(node.carries, CARRIES, 'names that are not operator names are dropped');
  assert.ok(node.checks?.every((c) => c.ok), JSON.stringify(node.checks));
  assert.equal(node.cards.rejected.length, 2);
  assert.ok(node.cards.rejected.some((x) => /namespace/.test(x)), 'a card outside the node\'s namespace is refused');
  assert.ok(node.cards.rejected.some((x) => /bound to another node/.test(x)));
  const c = getCard('gc:data/ben-lab.clinics')!;
  assert.equal(c.status, 'prerelease');
  assert.equal(c.source, 'third_party');
  assert.deepEqual(communityOf(c), { node: 'ben-lab', owner: owner.id, state: 'private' });
  assert.equal(c.discoverable.provider.name, 'ben', 'the provider shown is the owner, whatever the node says');
  assert.ok(canSee(c, owner) && !canSee(c, other) && !canSee(c, admin) && !canSee(c), 'only the owner sees them');
  assert.equal(policyOf(getCard('gc:data/ben-lab.wells')), 'stay', 'how data may move is the node\'s own word');
  assert.equal(policyOf(c), 'open');
  assert.equal(COMMUNITY_NODES.get('ben-lab')?.carries.size, 2);
});

test('a node that calls itself something else, or offers nothing, is not connected', async () => {
  const owner = make('ada');
  const a = createNode(owner, { id: 'ada-lab' }).node;
  fake('ada-lab', () => [data('ada-lab', 'clinics')], { says: 'someone-else' });
  let r = await rejects(() => connect(a, { relay: true }));
  assert.equal(r.status, 422);
  assert.match(r.message, /calls itself someone-else/);
  assert.equal(a.status, 'new');
  assert.equal(a.online, false);
  assert.ok(a.problem && a.checks?.some((c) => c.name === 'identity' && !c.ok), 'the failed check stays on the node for its owner');
  assert.equal(getCard('gc:data/ada-lab.clinics'), undefined);

  const b = createNode(owner, { id: 'ada-empty' }).node;
  fake('ada-empty', () => []);
  r = await rejects(() => connect(b, { relay: true }));
  assert.equal(r.status, 422, 'no cards and no operators carried: nothing to offer');
  // …but a node that carries the platform's operators may offer computing power alone.
  const ok = await connect(b, { relay: true, carries: CARRIES, library: libraryVersion() });
  assert.equal(ok.cards, 0);
  assert.equal(ok.carries, 2);
  assert.equal(b.status, 'connected');

  r = await rejects(() => connect(b, { endpoint: 'ftp://x' }));
  assert.equal(r.status, 400);
  r = await rejects(() => connect(b, { endpoint: 'http://203.0.113.7:8881' }));
  assert.equal(r.status, 400, 'a node with an address of its own must send its key');
});

test('admission: a named provider asks, somebody else decides, and the cards become public', async () => {
  const admin = make('ada'), owner = make('ben'), other = make('cy');
  const reviewer = make('dee'); reviewer.role = 'reviewer';
  const { node } = await connected(owner, 'ben-lab');
  const card = () => getCard('gc:data/ben-lab.clinics')!;
  assert.equal(status(() => requestAdmission(owner, node)), 409, 'nobody is named as the provider yet');
  owner.profile = { displayName: 'Ben', org: 'Example University' };
  updateNode(node, {}); // the profile changed: the cards follow
  assert.equal(card().discoverable.provider.name, 'Example University');
  requestAdmission(owner, node, 'clinics of the district');
  assert.equal(node.status, 'review');
  assert.equal(card().status, 'review');
  assert.ok(canSee(card(), reviewer) && canSee(card(), admin) && !canSee(card(), other), 'reviewers see what they decide about');
  assert.equal(status(() => decide(admin, node, 'decline')), 400, 'a refusal says why');
  decide(reviewer, node, 'decline', 'no licence on the data');
  assert.equal(node.status, 'connected');
  assert.equal(card().status, 'prerelease');
  assert.equal(node.admission?.reason, 'no licence on the data');
  requestAdmission(owner, node);
  const before = balanceOf(owner.id);
  decide(reviewer, node, 'admit');
  assert.equal(node.status, 'admitted');
  assert.equal(card().status, 'public');
  assert.equal(communityOf(card())?.state, 'public');
  assert.ok(canSee(card(), other) && canSee(card()));
  assert.equal(balanceOf(owner.id) - before, EARN.node_admitted);
  assert.equal(COMMUNITY_NODES.get('ben-lab')?.admitted, true);
  assert.equal(status(() => decide(reviewer, node, 'admit')), 409);
  decide(admin, node, 'suspend', 'results reported wrong');
  assert.equal(node.status, 'suspended');
  assert.ok(!canSee(card(), other), 'a suspended node\'s cards are its owner\'s alone again');
  assert.equal(COMMUNITY_NODES.get('ben-lab')?.admitted, false);
  decide(admin, node, 'resume');
  assert.equal(node.status, 'admitted');
  assert.equal(balanceOf(owner.id) - before, EARN.node_admitted, 'admission is credited once');
  assert.ok(st.audit!.some((a) => a.action === 'node.admit' && a.target === 'ben-lab') && st.audit!.some((a) => a.action === 'node.suspend'));
});

test('nobody admits their own node while somebody else could decide', async () => {
  const admin = make('ada', { displayName: 'Ada' });
  const { node } = await connected(admin, 'ada-lab');
  requestAdmission(admin, node);
  // The only administrator of a small deployment has nobody to ask.
  decide(admin, node, 'admit');
  assert.equal(node.status, 'admitted');
  const second = make('ben', { displayName: 'Ben' }); second.role = 'admin';
  const mine = (await connected(second, 'ben-lab')).node;
  requestAdmission(second, mine);
  assert.equal(status(() => decide(second, mine, 'admit')), 403);
  decide(admin, mine, 'admit');
  assert.equal(mine.status, 'admitted');
});

test('what an admitted node adds later is public at once and shown to reviewers', async () => {
  const admin = make('ada'), owner = make('ben', { displayName: 'Ben' });
  let cards = [data('ben-lab', 'clinics')];
  const { node } = await connected(owner, 'ben-lab', () => cards);
  requestAdmission(owner, node);
  decide(admin, node, 'admit');
  assert.equal(node.changed, undefined);
  cards = [...cards, data('ben-lab', 'schools')];
  const r = await heartbeat(node, { revision: 2 });
  assert.equal(r.reload, true);
  assert.equal(getCard('gc:data/ben-lab.schools')?.status, 'public');
  assert.deepEqual((node as { changed?: { added: string[] } }).changed?.added, ['gc:data/ben-lab.schools']);
  assert.ok(st.audit!.some((a) => a.action === 'node.catalogue' && a.target === 'ben-lab'));
  acknowledge(admin, node);
  assert.equal(node.changed, undefined);
  // The same revision again reads nothing.
  assert.equal((await heartbeat(node, { revision: 2 })).reload, false);
  cards = [data('ben-lab', 'schools')];
  await heartbeat(node, { revision: 3 });
  assert.equal(getCard('gc:data/ben-lab.clinics'), undefined, 'a card the node no longer offers leaves the catalogue');
  assert.equal(node.cards.total, 1);
});

test('a healthy admitted node gives its provider Pro, with a week\'s grace', async () => {
  const admin = make('ada'), owner = make('ben', { displayName: 'Ben' });
  const { node } = await connected(owner, 'ben-lab');
  assert.equal(membership(owner).plan, 'free', 'a node that is not admitted gives nothing');
  requestAdmission(owner, node);
  decide(admin, node, 'admit');
  let m = membership(owner);
  assert.equal(m.plan, 'pro');
  assert.equal(m.source, 'provider');
  assert.equal(limitsOf(owner).communityNodes, 3);
  const day = (back: number) => new Date(Date.now() - back * 86_400_000).toISOString().slice(0, 10);
  node.online = false;
  node.admission!.admittedAt = `${day(30)}T00:00:00.000Z`;
  assert.equal(providerPlan(owner.id), undefined, 'offline, and no healthy day lately');
  assert.equal(membership(owner).plan, 'free');
  node.health = { [day(3)]: { ok: 1400, total: 1440 } };
  m = membership(owner);
  assert.equal(m.plan, 'pro', 'healthy three days ago: within the grace period');
  assert.ok(m.until && Date.parse(m.until) > Date.now());
  node.health = { [day(3)]: { ok: 600, total: 1440 } };
  assert.equal(membership(owner).plan, 'free', 'a day with too many failed checks does not count');
  node.health = { [day(HEALTHY.graceDays + 2)]: { ok: 1440, total: 1440 } };
  assert.equal(membership(owner).plan, 'free', 'the grace period is over');
  node.online = true;
  decide(admin, node, 'suspend', 'test');
  assert.equal(membership(owner).plan, 'free', 'a suspended node gives nothing');
});

test('health is what the server observes; a healthy day of an admitted node earns once', async () => {
  const admin = make('ada'), owner = make('ben', { displayName: 'Ben' });
  const { node } = await connected(owner, 'ben-lab');
  requestAdmission(owner, node);
  decide(admin, node, 'admit');
  const now = Date.parse('2026-06-10T12:00:00Z');
  node.admission!.admittedAt = '2026-06-01T00:00:00.000Z';
  node.health = { '2026-06-09': { ok: 1430, total: 1440 }, '2026-06-08': { ok: 200, total: 1440 }, '2026-06-07': { ok: 100, total: 100 }, '2026-04-01': { ok: 1440, total: 1440 } };
  const earned = () => ledger().filter((e) => e.userId === owner.id && e.kind === 'node_uptime').reduce((s, e) => s + e.delta, 0);
  await tick(now, async () => true);
  assert.deepEqual(node.health['2026-06-10'], { ok: 1, total: 1 });
  assert.equal(node.online, true);
  assert.equal(earned(), EARN.node_uptime, 'one healthy day (the 9th); the 8th failed too often, the 7th was checked too little');
  assert.equal(node.health['2026-04-01'], undefined, 'old days are dropped');
  await tick(now + 60_000, async () => false);
  assert.deepEqual(node.health['2026-06-10'], { ok: 1, total: 2 });
  assert.equal(node.online, false);
  assert.equal(COMMUNITY_NODES.get('ben-lab')?.ok, false);
  assert.equal(earned(), EARN.node_uptime, 'the same day is not credited twice');
  assert.equal(uptime(node, 3650), 58, 'of 2,982 checks on record, 1,731 passed');
  assert.equal(uptime(node, 1), null, 'nothing was checked on today\'s real date');
});

test('steps served for others are counted and credited, up to a daily cap; the owner\'s own work is not', async () => {
  const admin = make('ada'), owner = make('ben', { displayName: 'Ben' }), user = make('cy');
  const { node } = await connected(owner, 'ben-lab');
  const run = (by: string, steps: number, extra: Partial<Run> = {}): Run => ({ id: `run_${Math.random()}`, userId: by, status: 'succeeded', evidence: Array.from({ length: steps }, (_, i) => ({ stepId: `s${i}`, cardId: 'gc:operator/point-count', nodeId: 'ben-lab', status: 'ok', checks: [], outputs: {} })), ...extra }) as unknown as Run;
  const earned = () => ledger().filter((e) => e.userId === owner.id && e.kind === 'node_served').reduce((s, e) => s + e.delta, 0);
  onRun(run(user.id, 2));
  assert.deepEqual([node.served?.steps, node.served?.forOthers], [2, 0], 'not admitted: counted, not credited');
  requestAdmission(owner, node);
  decide(admin, node, 'admit');
  onRun(run(owner.id, 3));
  assert.equal(earned(), 0, 'the owner\'s own runs earn nothing');
  onRun(run(user.id, 4));
  assert.equal(node.served?.forOthers, 4);
  assert.equal(earned(), 4 * EARN.node_served);
  onRun(run(user.id, 2, { status: 'failed' } as Partial<Run>));
  assert.equal(earned(), 4 * EARN.node_served, 'a failed run earns nothing');
  const cached = run(user.id, 2);
  for (const e of cached.evidence) (e as { cachedFrom?: string }).cachedFrom = 'run_x';
  onRun(cached);
  assert.equal(node.served?.steps, 11, 'steps replayed from the cache were not served by the node (those of the failed run were)');
  onRun(run(user.id, SERVED_PER_NODE + 50));
  assert.equal(earned(), SERVED_PER_NODE * EARN.node_served, 'capped per node and day');
});

test('routing: the requester\'s own node first, an admitted node when the home node is down, nothing else', async () => {
  const admin = make('ada'), owner = make('ben', { displayName: 'Ben' }), user = make('cy');
  const HOME = 'gh-compute-test';
  const { node } = await connected(owner, 'ben-lab');
  assert.deepEqual(routeStep(HOME, 'point-count', { userId: owner.id }), { node: 'ben-lab', why: 'own', alternates: [HOME] });
  assert.equal(routeStep(HOME, 'point-count', { userId: user.id }).node, HOME, 'a node that is not admitted takes nobody else\'s work');
  assert.equal(routeStep(HOME, 'buffer', { userId: owner.id }).node, HOME, 'it does not carry that operator');
  updateNode(node, { preferOwn: false });
  assert.equal(routeStep(HOME, 'point-count', { userId: owner.id }).node, HOME, 'the owner turned "my work on my node first" off');
  updateNode(node, { preferOwn: true });
  requestAdmission(owner, node);
  decide(admin, node, 'admit');
  assert.deepEqual(routeStep(HOME, 'point-count', { userId: user.id }), { node: HOME, alternates: ['ben-lab'] }, 'home is up and free: the admitted node only stands by');
  state.nodeAdmin = { [HOME]: { disabled: true, by: admin.id, at: new Date().toISOString() } };
  assert.deepEqual(routeStep(HOME, 'point-count', { userId: user.id }), { node: 'ben-lab', why: 'offline', alternates: [] });
  assert.equal(routeStep(HOME, 'point-count', { userId: user.id, enabled: false }).node, HOME, 'replicas turned off, or the step reads private data');
  assert.deepEqual(routeStep(HOME, 'point-count', { userId: owner.id, enabled: false }), { node: 'ben-lab', why: 'own', alternates: [] }, 'one\'s own node still takes one\'s own work');
  state.nodeAdmin = {};
  // Another version of the operator library would give other results: such a node is never a replica.
  await connect(node, { relay: true, carries: CARRIES, library: 'an-old-version' });
  assert.equal(COMMUNITY_NODES.get('ben-lab')?.carries.size, 0);
  assert.equal(routeStep(HOME, 'point-count', { userId: owner.id }).node, HOME);
  await connect(node, { relay: true, carries: CARRIES, library: libraryVersion() });
  COMMUNITY_NODES.get('ben-lab')!.ok = false;
  assert.equal(routeStep(HOME, 'point-count', { userId: owner.id }).node, HOME, 'an offline node takes nothing');
});

test('withdrawing a node removes its cards; only its owner or an administrator may', async () => {
  const admin = make('ada'), owner = make('ben', { displayName: 'Ben' });
  const { node } = await connected(owner, 'ben-lab');
  requestAdmission(owner, node);
  decide(admin, node, 'admit');
  const before = balanceOf(owner.id);
  removeNode(owner, node);
  assert.equal(communityNode('ben-lab'), undefined);
  assert.equal(getCard('gc:data/ben-lab.clinics'), undefined);
  assert.ok(!COMMUNITY_NODES.has('ben-lab'));
  assert.equal(balanceOf(owner.id), before, 'what the node earned stays');
  assert.equal(membership(owner).plan, 'free');
  assert.ok(st.audit!.some((a) => a.action === 'node.withdraw'));
});

test('relay: a node that is gone is noticed at once, and nothing is handed to a closed connection', async () => {
  const owner = make('ada');
  const { node } = createNode(owner, { id: 'ada-lab' });
  assert.equal(relayAlive('ada-lab'), false);
  const f = fake('ada-lab', () => [data('ada-lab', 'clinics')]);
  await connect(node, { relay: true });
  assert.equal(relayAlive('ada-lab'), true);
  assert.equal((await nodeFetch('relay://ada-lab', '/health', { timeoutMs: 2000 })).ok, true);
  f.stop();
  assert.equal(relayAlive('ada-lab'), false, 'its polls ended with it');
  await recheck(node);
  assert.equal(node.online, false);
  const r = await rejects(() => nodeFetch('relay://ada-lab', '/health', { timeoutMs: 1500 }));
  assert.notEqual(r.status, 200);
  assert.match(r.message, /not connected|did not answer/);

  // A poll whose connection closes takes no request with it: the request waits for the next poll.
  const gone = new AbortController();
  const dead = relayNext('ada-lab', 5000, gone.signal);
  gone.abort();
  assert.equal(await dead, null);
  const asked = nodeFetch('relay://ada-lab', '/health', { timeoutMs: 3000 });
  const got = await relayNext('ada-lab', 1000);
  assert.equal(got?.path, '/health');
  relayAnswer('ada-lab', got!.rid, 200, JSON.stringify({ status: 'ok' }));
  assert.equal((await asked).ok, true);
  // A request that was handed over but never reached the node goes back in line.
  const again = nodeFetch('relay://ada-lab', '/health', { timeoutMs: 3000 });
  const first = await relayNext('ada-lab', 1000);
  relayReturn('ada-lab', first!.rid);
  const second = await relayNext('ada-lab', 1000);
  assert.equal(second?.rid, first?.rid);
  relayAnswer('ada-lab', second!.rid, 200, '{"status":"ok"}');
  assert.equal((await again).ok, true);
  assert.equal(relayAnswer('ada-lab', second!.rid, 200, '{}'), false, 'an answer nobody waits for is dropped');
});

test('a node that connects again is not online until the handshake is through, and nothing else decides meanwhile', async () => {
  const ann = make('ann');
  let slow = false;
  let release = () => {};
  const { node } = await connected(ann, 'ann-lab', () => [data('ann-lab', 'clinics')]);
  assert.equal(node.online, true);
  assert.equal(COMMUNITY_NODES.get('ann-lab')?.ok, true);
  // The node restarts and connects again; this time the server's reading of its catalogue takes a moment.
  fakes.splice(0).forEach((f) => f.stop());
  const gate = new Promise<void>((r) => { release = r; });
  // Every poll of a relayed node says "I am here" (the route does this), also the polls of the handshake itself.
  fake('ann-lab', () => [data('ann-lab', 'clinics')], { poll: () => seen(node), slowly: async () => { if (slow) await gate; } });
  fakes.push({ stop: () => release() });
  slow = true;
  const again = connect(node, { relay: true, carries: CARRIES, library: libraryVersion() });
  await new Promise((r) => setTimeout(r, 150));
  // In the middle of the handshake: not online, whatever the polls and a health check say.
  assert.equal(node.online, false, 'not online while it connects');
  assert.equal(COMMUNITY_NODES.get('ann-lab')?.ok, false);
  seen(node);
  assert.equal(node.online, false, 'a poll during the handshake does not put it online');
  const before = JSON.stringify(node.health ?? {});
  await tick(Date.now(), async () => true);
  assert.equal(node.online, false, 'neither does a health check');
  assert.equal(JSON.stringify(node.health ?? {}), before, 'and it is not counted');
  // A health check that began before the handshake ends answers "down" after it: that answer is about the past.
  let answer = (_ok: boolean) => {};
  const stale = tick(Date.now() - 1, () => new Promise<boolean>((r) => { answer = r; }));
  slow = false; release();
  await again;
  assert.equal(node.online, true);
  assert.equal(COMMUNITY_NODES.get('ann-lab')?.ok, true);
  answer(false);
  await stale;
  assert.equal(node.online, true, 'the handshake decided');
});

test('addresses users give are checked before the server calls them', async () => {
  const lookup = (ips: string[]) => async () => ips;
  const env = { ...process.env };
  try {
    delete process.env.GH_NODE_NET; delete process.env.GH_NODE_ALLOW;
    assert.equal(kindOf('127.0.0.1'), 'loopback');
    assert.equal(kindOf('10.1.2.3'), 'private');
    assert.equal(kindOf('100.83.1.2'), 'cgnat');
    assert.equal(kindOf('169.254.169.254'), 'link_local');
    assert.equal(kindOf('::ffff:169.254.169.254'), 'link_local', 'an IPv4 address written as IPv6 is read as IPv4');
    assert.equal(kindOf('8.8.8.8'), 'public');
    assert.equal(kindOf('::1'), 'loopback');
    assert.equal(kindOf('fe80::1'), 'link_local');
    assert.equal(kindOf('fd00::1'), 'private');
    // A trial on one computer or one network: private addresses are fine, the cloud's metadata service never is.
    assert.equal(await endpointProblem('http://192.168.1.20:8881', lookup(['192.168.1.20'])), null);
    assert.ok(await endpointProblem('http://169.254.169.254', lookup(['169.254.169.254'])));
    assert.ok(await endpointProblem('http://metadata.example', lookup(['169.254.169.254'])), 'a name that resolves there is refused too');
    assert.ok(await endpointProblem(`http://127.0.0.1:${process.env.API_PORT ?? 8787}`, lookup(['127.0.0.1'])), 'the API itself is not a GeoNode');
    assert.ok(await endpointProblem('file:///etc/passwd', lookup([])));
    // A public deployment: nothing inside the server's own network, unless it is listed.
    process.env.GH_NODE_NET = 'public';
    assert.ok(await endpointProblem('http://192.168.1.20:8881', lookup(['192.168.1.20'])));
    assert.ok(await endpointProblem('http://127.0.0.1:8881', lookup(['127.0.0.1'])));
    assert.ok(await endpointProblem('http://node.example:8881', lookup(['203.0.113.9', '10.0.0.5'])), 'every address a name resolves to must be allowed');
    assert.equal(await endpointProblem('http://node.example:8881', lookup(['203.0.113.9'])), null);
    process.env.GH_NODE_ALLOW = '192.168.1.0/24, lab.internal';
    assert.equal(await endpointProblem('http://192.168.1.20:8881', lookup(['192.168.1.20'])), null);
    assert.ok(await endpointProblem('http://192.168.2.20:8881', lookup(['192.168.2.20'])));
    assert.equal(await endpointProblem('http://lab.internal:8881', lookup(['10.9.9.9'])), null);
  } finally { process.env = env; }
});
