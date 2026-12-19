import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { GeoCard, Plan, Run, TaskSpec } from '../shared/schema/index.ts';
import { canSeeCase, caseChecks, caseDraft, caseInfo, caseOfCard, caseReviewed, caseTask, publicCases, publishCase, removeCase } from './casestudy.ts';
import { graph } from './kg/graph.ts';
import { bindingTarget } from './sdk/geonexus.ts';
import { allCards, state, upsertUserCard, type User } from './store.ts';

// An accepted run made by hand: a platform data card read by the choropleth operator.
const data = allCards().find((c) => c.type === 'data' && bindingTarget(c)?.node === 'gh-data-01')!;
const op = allCards().find((c) => c.id === 'gc:operator/choropleth')!;
const author: User = { id: 'u_author', name: 'Author', passwordHash: '', role: 'member', createdAt: '' } as User;
const reader = { id: 'u_reader', role: 'member' as const };
const f = <T>(value: T) => ({ value, status: 'explicit' as const, source: 'user' as const, blocking: false });
const task = {
  id: 'task_case', lang: 'en', utterance: 'Where is the exposed share highest?', goal: f('flood.exposure'), area: f({ name: 'Test town', bbox: [114, 30, 114.5, 30.5] }), time: f(null),
  outputs: f([{ semantic: 'population.exposed_share', form: 'table' }, { semantic: 'cartography.map', form: 'map' }]), data: f({}), params: f({ walk_minutes: 10 }),
  acceptance: [{ id: 'a1', text: { en: 'A map by zone' }, check: 'output.form:map' }], assets: ['gc:data/x'], createdAt: '2026-12-01T00:00:00Z',
} as unknown as TaskSpec;
const plan = { id: 'plan_case', taskId: task.id, origin: 'llm', attempt: 1, assumptions: ['Zones are districts.'], steps: [{ id: 's1', cardId: op.id, version: op.version, params: { classes: 5 }, inputs: { features: `card:${data.id}` }, position: { x: 1, y: 2 } }] } as unknown as Plan;
const run = {
  id: 'run_case01', taskId: task.id, planId: plan.id, status: 'accepted', acceptance: { a1: true }, createdAt: '2026-12-01T00:00:00Z', userId: author.id, projectId: 'p_case',
  evidence: [{ stepId: 's1', cardId: op.id, version: op.version, nodeId: 'gh-compute-01', status: 'ok', startedAt: '2026-12-01T00:00:00Z', finishedAt: '2026-12-01T00:00:03Z', assumptions: [], simulated: false,
    checks: [{ name: 'warning:partial', ok: true, detail: 'covers 80%' }],
    outputs: { map: { uri: 'x', summary: '3 zones', geojson: { type: 'FeatureCollection', features: [{ properties: { name_en: 'A', value: 3 } }, { properties: { name_en: 'B', value: 1 } }] } } } }],
} as unknown as Run;
state.tasks.push(task); state.plans.push(plan); state.runs.push(run);
state.projects.push({ id: 'p_case', name: 'P', members: [{ userId: author.id, role: 'owner' }, { userId: 'u_mate', role: 'viewer' }] } as never);

const workflow = (name: string, status: GeoCard['status']): GeoCard => ({
  id: `gc:workflow/${name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}`, version: '0.1.0', type: 'workflow', source: 'local', status,
  discoverable: { name: { en: name }, summary: { en: 'method' }, topics: [], concepts: [], keywords: [], coverage: {}, provider: { id: author.id, name: author.name } },
  extensions: {}, evaluation: { ratings: 0, runs: 1 }, workflow: { steps: plan.steps, acceptance: [], inputs: [], outputs: [], slots: [] },
} as unknown as GeoCard);
const body = { title: 'Exposed share by district', question: 'Where is the exposed share highest?', findings: 'A is highest.', limits: 'One town, one flood map.', params: ['area', 'step.s1.classes'], references: 'https://doi.org/10.1000/xyz123\nhttps://example.org/report' };

test('the draft is written from the run, and only an accepted run can be published', () => {
  const d = caseDraft(run);
  assert.equal(d.publishable, true);
  assert.equal(d.visibility, 'public');
  assert.match(d.question, /exposed share/);
  assert.ok(d.limits.includes('covers 80%') && d.limits.includes('Zones are districts.'));
  assert.deepEqual(d.params.filter((p) => p.open).map((p) => p.key), ['area', 'task.walk_minutes']);
  assert.ok(d.params.some((p) => p.key === 'step.s1.classes' && !p.open));
  assert.throws(() => publishCase({ ...run, status: 'succeeded' } as Run, author, body, workflow), /accepted/);
  assert.throws(() => publishCase(run, author, { ...body, limits: ' ' }, workflow), /limits/);
});

test('a published case keeps the run as it was, waits for review, and is approved with its method card', () => {
  const r = publishCase(run, author, body, workflow);
  upsertUserCard(r.card);
  const c = r.case;
  assert.equal(c.status, 'review');
  assert.equal(r.submit, true);
  assert.equal(run.publishedCase, c.id);
  assert.deepEqual((r.card.extensions as { case?: unknown }).case, { id: c.id });
  // Frozen: the request and the plan, without what belonged to the author's session or canvas.
  assert.equal(c.frozen.task.utterance, task.utterance);
  assert.equal(c.frozen.task.assets, undefined);
  assert.equal((c.frozen.plan.steps[0] as { position?: unknown }).position, undefined);
  assert.deepEqual(c.frozen.acceptance.map((a) => a.ok), [true]);
  assert.deepEqual(c.frozen.results[0].top.map((z) => z.name), ['A', 'B']);
  assert.deepEqual(c.params.map((p) => p.key), ['area', 'step.s1.classes']);
  // Before approval: the author, the project and reviewers see it; other people do not.
  assert.equal(canSeeCase(c, reader), false);
  assert.equal(canSeeCase(c, { id: 'u_mate', role: 'member' }), true);
  assert.equal(canSeeCase(c, { id: 'u_rev', role: 'reviewer' }), true);
  assert.equal(publicCases().length, 0);
  assert.throws(() => publishCase(run, author, body, workflow), /waiting for review/);
  assert.ok(caseChecks(c).filter((k) => k.severity === 'error').every((k) => k.ok));
  caseReviewed(r.card.id, 'approve', '', 'u_rev');
  upsertUserCard({ ...r.card, status: 'public' });
  assert.equal(caseOfCard(r.card.id)!.status, 'public');
  assert.equal(canSeeCase(c, reader), true);
  assert.equal(caseInfo(c).kind, 'published');
  // Approved: a CaseStudy in the knowledge graph, implemented by its method card, citing its paper.
  const g = graph();
  const node = g.nodes.get(`case:${c.id}`);
  assert.equal(node?.cls, 'CaseStudy');
  const out = (g.out.get(`case:${c.id}`) ?? []).map((e) => `${e.p}:${e.o}`);
  assert.ok(out.includes(`implementedBy:${r.card.id}`) && out.includes(`uses:${data.id}`) && out.includes('cites:doi:10.1000/xyz123'), out.join(' '));
});

test('reproducing fills only the values the author opened', () => {
  const c = caseOfCard('gc:workflow/exposed-share-by-district')!;
  const same = caseTask(c, {});
  assert.notEqual(same.task.id, task.id);
  assert.deepEqual(same.task.area.value, task.area.value);
  assert.deepEqual(same.plan.steps[0].params, { classes: 5 });
  assert.match(same.plan.assumptions[0], /as published/);
  const mine = caseTask(c, { area: { name: 'Elsewhere', bbox: [10, 10, 11, 11] }, params: { 'step.s1.classes': '7' } });
  assert.equal(mine.task.area.value!.name, 'Elsewhere');
  assert.equal(mine.plan.steps[0].params.classes, 7);
  assert.equal(c.frozen.plan.steps[0].params.classes, 5, 'the frozen plan is not touched');
  assert.throws(() => caseTask(c, { params: { 'task.walk_minutes': 5 } }), /not a parameter/);
  assert.throws(() => caseTask(c, { params: { 'step.s1.classes': 'many' } }), /number/);
  assert.throws(() => caseTask(c, { area: { name: 'nowhere' } }), /box, a place or an outline/);
});

test('a case on cards readers cannot use stays in its project; the author can withdraw a case', () => {
  const priv = { ...data, id: 'gc:data/ws.case.private', source: 'local', status: 'draft', extensions: { workspace: { owner: author.id } } } as unknown as GeoCard;
  upsertUserCard(priv);
  const p2 = { ...plan, id: 'plan_case2', steps: [{ ...plan.steps[0], inputs: { features: `card:${priv.id}` } }] } as Plan;
  const r2 = { ...run, id: 'run_case02', planId: p2.id } as Run;
  state.plans.push(p2); state.runs.push(r2);
  const d = caseDraft(r2);
  assert.equal(d.visibility, 'project');
  assert.match(d.blockers[0], /local workspace/);
  const r = publishCase(r2, author, { ...body, title: 'Private case' }, workflow);
  upsertUserCard(r.card);
  assert.equal(r.case.status, 'project');
  assert.equal(r.submit, false);
  assert.equal(r.card.status, 'draft');
  assert.equal(canSeeCase(r.case, { id: 'u_rev', role: 'reviewer' }), false);
  assert.equal(caseChecks(r.case).find((k) => k.id === 'inputs')!.ok, false);
  assert.throws(() => removeCase(r.case.id, { ...author, id: 'u_other' }), /author/);
  removeCase(r.case.id, author);
  assert.equal(caseOfCard(r.card.id), undefined);
  assert.equal(r2.publishedCase, undefined);
});

test('a draft says when it mixes languages, and translation only touches the foreign fields', async () => {
  const { foreign, translateDraft } = await import('./casestudy.ts');
  assert.equal(foreign('框选区域是否合适建高尔夫球', 'en'), true);
  assert.equal(foreign('Scores rank the cells of this box against each other.', 'en'), false);
  assert.equal(foreign('各准则权重为 1（gc:operator/zone-score，WorldPop 1 km）', 'zh-CN'), false);
  assert.equal(foreign('坡度 Across 80 zones the values range from 0.05 to 0.46', 'zh-CN'), true);

  let asked: Record<string, string> = {};
  const fake = (async (_system: string, user: string) => {
    asked = JSON.parse(user);
    return Object.fromEntries(Object.keys(asked).map((k) => [k, `EN(${k})`]));
  }) as never;
  const out = await translateDraft({ title: 'Golf course suitability', question: '框选区域是否合适建高尔夫球', findings: 'Scores range from 0.05 to 0.46.', limits: '假设：格网 10×10', method: '1. Slope' }, 'en', fake);
  assert.deepEqual(Object.keys(asked).sort(), ['limits', 'question']);
  assert.equal(out.title, 'Golf course suitability');
  assert.equal(out.question, 'EN(question)');
  assert.equal(out.findings, 'Scores range from 0.05 to 0.46.');
  assert.equal(out.limits, 'EN(limits)');

  // Nothing foreign: the model is not asked at all.
  let calls = 0;
  await translateDraft({ title: 'A', question: 'B?' }, 'en', (async () => { calls++; return {}; }) as never);
  assert.equal(calls, 0);
});
