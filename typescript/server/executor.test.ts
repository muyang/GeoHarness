import { test } from 'node:test';
import assert from 'node:assert/strict';

// Hermetic: no LLM; fast backoff for injected failures.
for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_PROFILE', 'DASHSCOPE_API_KEY', 'QWEN_API_KEY', 'OPENAI_API_KEY']) delete process.env[k];
process.env.GH_RETRY_BASE_MS = '5';
const { parseTaskRules } = await import('./planner/taskparse.ts');
const { planTask } = await import('./planner/loop.ts');
const { executePlan } = await import('./executor.ts');
const { geonexus, GeoMcpError } = await import('./sdk/geonexus.ts');

const registry = process.env.GH_REGISTRY_URL ?? 'http://127.0.0.1:8790';
const nodesUp = await fetch(`${registry}/nodes`, { signal: AbortSignal.timeout(1500) }).then((r) => r.ok, () => false);
if (nodesUp) await (geonexus as unknown as { refresh(): Promise<void> }).refresh();
// Peer catalogues (GGPG): alternative sources for fallbacks, multi-year data for loops.
if (nodesUp) await (await import('./peers.ts')).loadPeerCatalogs();
const { state } = await import('./store.ts');
/** Plan without the planner's automatic fallbacks (tests of plain failure behaviour). */
async function plainPlan(task: Parameters<typeof planTask>[0]) {
  const was = state.settings.planning.fallbacks;
  state.settings.planning.fallbacks = false;
  try { return await planTask(task); } finally { state.settings.planning.fallbacks = was; }
}
const live = { skip: nodesUp ? false : `GeoNodes not running at ${registry} (start: npm run nodes)` };

type Exec = typeof geonexus.execute;
/** Run with node calls intercepted: `fault` may throw for a call (fault injection), otherwise the real node answers. */
async function withFaults<T>(fault: (req: Parameters<Exec>[0], n: number) => void, fn: () => Promise<T>): Promise<T> {
  const real = geonexus.execute.bind(geonexus);
  const counts = new Map<string, number>();
  geonexus.execute = (async (req) => {
    const n = (counts.get(req.skill) ?? 0) + 1;
    counts.set(req.skill, n);
    fault(req, n);
    return real(req);
  }) as Exec;
  try { return await fn(); } finally { geonexus.execute = real; }
}

const Q = 'Which Wuhan districts have high population density but low bus coverage? Top 3';

test('a node that fails twice with a timeout, then answers: the run succeeds and says it retried', live, async () => {
  const task = parseTaskRules(Q);
  const r = await plainPlan(task);
  assert.equal(r.status, 'ok');
  const density = r.plan!.steps.find((s) => s.cardId.includes('zonal-density'))!;
  const run = await withFaults((req, n) => {
    // The step's own call: "<run>.<step>", and "<run>.<step>.r<n>" for retries.
    if (new RegExp(`\\.${density.id}(\\.r\\d)?$`).test(req.requestId ?? '') && n <= 2) throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
  }, () => executePlan(r.plan!, task, {}, { cache: false }));
  assert.equal(run.status, 'succeeded', JSON.stringify(run.evidence.map((e) => [e.stepId, e.status, e.error])));
  const ev = run.evidence.find((e) => e.stepId === density.id)!;
  assert.equal(ev.attempts, 3);
  assert.equal(ev.checks.filter((c) => c.name === 'retry').length, 2);
});

test('a permanent failure in one branch: the other branch still runs, only dependent steps are skipped', live, async () => {
  const task = parseTaskRules(Q);
  const r = await plainPlan(task);
  assert.equal(r.plan!.fallbacks, undefined);
  const steps = r.plan!.steps;
  const density = steps.find((s) => s.cardId.includes('zonal-density'))!;
  const run = await withFaults((req) => {
    if (req.requestId?.endsWith(`.${density.id}`)) throw new GeoMcpError(2003, 'column "population" not found');
  }, () => executePlan(r.plan!, task, {}, { cache: false, replan: false }));
  assert.equal(run.status, 'failed');
  const by = new Map(run.evidence.map((e) => [e.stepId, e]));
  assert.equal(by.get(density.id)!.status, 'failed');
  assert.equal(by.get(density.id)!.attempts, undefined, 'a permanent error is not retried');
  // Steps that do not depend on the failed one ran to completion.
  const needs = (id: string): boolean => Object.values(steps.find((s) => s.id === id)!.inputs).some((ref) => ref.startsWith('step:') && (ref.slice(5).split('.')[0] === density.id || needs(ref.slice(5).split('.')[0])));
  const independent = steps.filter((s) => s.id !== density.id && !needs(s.id));
  const dependent = steps.filter((s) => needs(s.id));
  assert.ok(independent.length && dependent.length);
  for (const s of independent) assert.equal(by.get(s.id)!.status, 'ok', `${s.id} ${s.cardId}`);
  for (const s of dependent) assert.equal(by.get(s.id)!.status, 'skipped', `${s.id} ${s.cardId}`);
  assert.match(by.get(dependent[0].id)!.error!, /not run: needs/);
  assert.deepEqual(run.evidence.map((e) => e.stepId), steps.map((s) => s.id), 'evidence in plan order');
});

test('a failed step with a fallback: the alternative stands in, the run succeeds and says so', live, async () => {
  const task = parseTaskRules(Q);
  const r = await planTask(task);
  assert.equal(r.status, 'ok');
  const fb = r.plan!.fallbacks?.find((f) => r.plan!.steps.find((s) => s.id === f.step)!.cardId.includes('zonal-density'));
  assert.ok(fb, `the planner keeps a fallback for the population read: ${JSON.stringify(r.plan!.fallbacks)}`);
  const run = await withFaults((req) => {
    if (req.requestId?.endsWith(`.${fb!.step}`)) throw new GeoMcpError(2003, 'raster file is corrupt');
  }, () => executePlan(r.plan!, task, {}, { cache: false }));
  assert.equal(run.status, 'succeeded', JSON.stringify(run.evidence.map((e) => [e.stepId, e.status, e.error])));
  const primary = run.evidence.find((e) => e.stepId === fb!.step)!;
  assert.equal(primary.status, 'failed');
  assert.equal(primary.replacedBy, fb!.use);
  assert.equal(run.evidence.find((e) => e.stepId === fb!.use)!.status, 'ok');
  const note = run.evidence.find((e) => e.cardId.includes('uncertainty-note'))!;
  assert.ok(note.assumptions.some((a) => a.startsWith('Fallback:') && a.includes(fb!.use)), 'the uncertainty note states the substitution');
  // The other fallback was not needed.
  for (const f of r.plan!.fallbacks!.filter((x) => x !== fb)) assert.equal(run.evidence.find((e) => e.stepId === f.use)!.standby, true);
});

test('a fallback guarded on a check: it runs when the data read reports that check failed', live, async () => {
  const task = parseTaskRules(Q);
  const r = await planTask(task);
  const fb = r.plan!.fallbacks!.find((f) => r.plan!.steps.find((s) => s.id === f.step)!.cardId.includes('zonal-density'))!;
  const plan = { ...r.plan!, fallbacks: r.plan!.fallbacks!.map((f) => (f === fb ? { ...f, when: ['check:coverage.partial'] } : f)) };
  const real = geonexus.execute.bind(geonexus);
  geonexus.execute = (async (req) => {
    const res = await real(req);
    // The local population layer says it only partly covers the area.
    return req.skill === 'layer.get' && req.geocards?.some((g) => g.includes('worldpop-2020')) && req.requestId?.includes(`.read.`) ? { ...res, checks: [...res.checks, { name: 'coverage.partial', ok: false, detail: 'injected' }] } : res;
  }) as typeof geonexus.execute;
  try {
    const run = await executePlan(plan, task, {}, { cache: false });
    assert.equal(run.status, 'succeeded');
    const primary = run.evidence.find((e) => e.stepId === fb.step)!;
    assert.equal(primary.status, 'ok', 'the step itself ran');
    assert.equal(primary.replacedBy, fb.use, 'but its failed check called the fallback');
  } finally { geonexus.execute = real; }
});

test('a loop runs every period in parallel and gathers them in order', live, async () => {
  const ggpg = (await fetch(`${registry}/nodes`).then((x) => x.text(), () => '')).includes(':9861');
  if (!ggpg) return;
  const { findPlaces } = await import('./peers.ts');
  const q = 'Population trend by county in Kenya 2000–2010, every 5 years';
  const task = parseTaskRules(q, {}, 'en', { places: await findPlaces(q) });
  const r = await planTask(task);
  assert.equal(r.status, 'ok', `${r.status}: ${JSON.stringify(r.report?.issues.filter((i) => i.severity === 'error') ?? r.questions)}`);
  assert.deepEqual(r.plan!.groups?.[0].values, ['2000', '2005', '2010']);
  const run = await executePlan(r.plan!, task);
  assert.equal(run.status, 'succeeded');
  const loopSteps = run.evidence.filter((e) => /-(2000|2005|2010)$/.test(e.stepId));
  assert.equal(loopSteps.length, 3);
  const trend = run.evidence.find((e) => e.cardId === 'gc:operator/zone-trend')!;
  assert.ok(trend.checks.find((c) => c.name === 'periods.count')?.detail?.startsWith('3 periods (2000, 2005, 2010)'));
});

test('replanning at run time: a step whose source fails gets another source of the same data, checked, then used', live, async () => {
  const task = parseTaskRules(Q);
  const r = await plainPlan(task);
  const density = r.plan!.steps.find((s) => s.cardId.includes('zonal-density'))!;
  const fail = (req: Parameters<Exec>[0]) => { if (req.requestId?.endsWith(`.${density.id}`)) throw new GeoMcpError(2003, 'raster file is corrupt'); };
  const run = await withFaults(fail, () => executePlan(r.plan!, task, {}, { cache: false }));
  assert.equal(run.status, 'succeeded', JSON.stringify(run.evidence.map((e) => [e.stepId, e.status, e.error])));
  const primary = run.evidence.find((e) => e.stepId === density.id)!;
  assert.equal(primary.status, 'failed');
  assert.equal(primary.replacedBy, `${density.id}r1`);
  const used = run.evidence.find((e) => e.stepId === `${density.id}r1`)!;
  assert.equal(used.status, 'ok');
  assert.ok(run.evidence.indexOf(used) === run.evidence.indexOf(primary) + 1, 'the replanned step is listed right after the one it replaced');
  // It read a different source of the same quantity.
  assert.ok(used.checks.some((c) => c.name.startsWith('read:') && !c.name.includes('worldpop-2020')), used.checks.map((c) => c.name).join(' '));
  // The substitution is an assumption of the run, stated in the uncertainty note.
  const note = run.evidence.find((e) => e.cardId.includes('uncertainty-note'))!;
  assert.ok(note.assumptions.some((a) => a.startsWith('Replanned:') && a.includes(`${density.id}r1`)));
  // Off: the run fails as before.
  const off = await withFaults(fail, () => executePlan(r.plan!, task, {}, { cache: false, replan: false }));
  assert.equal(off.status, 'failed');
  assert.ok(!off.evidence.some((e) => e.stepId === `${density.id}r1`));
});
