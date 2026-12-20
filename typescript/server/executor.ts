import { ctxSession } from './context.ts';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { basename, relative } from 'node:path';
import { etag, offer } from './blob.ts';
import type { Evidence, FailureClass, GeoCard, Plan, Run, TaskSpec } from '../shared/schema/index.ts';
import { asTable } from '../shared/table.ts';
import { topoOrder, validateDetailed, validatePlan } from '../shared/validator/contract.ts';
import { alternativeStep } from './planner/template.ts';
import { basePort } from '../shared/plan/expand.ts';
import { pickText } from '../shared/schema/index.ts';
import { outOfRange, plausibleRange } from '../shared/plausibility.ts';
import { slimPreview } from './slim.ts';
import { clipUpload, uploadFile } from './uploads.ts';
import { cardIdOf, cardRef, formatPeriod, type CardRef } from '../shared/ref.ts';
import { validationContext } from './retrieval.ts';
import { bindingTarget, GeoMcpError, geonexus, OGE, sdkId, type ExecuteRequest, type ExecuteResult, type SkillValue } from './sdk/geonexus.ts';
import { classify, withRetry } from './retry.ts';
import { libraryVersion, routeStep } from './community.ts';
import { limited, nodeLimit, type Limit } from './limits.ts';
import { criticalPath, runDag, type StepOutcome } from './schedule.ts';
import { DATA_DIR, STUDY_AREA, sourceManifest } from './seed.ts';
import { communityOf, getCard, guestOf, lentTo, newId, privateOwner, save, state, upsertUserCard } from './store.ts';
import { bus } from './events.ts';
import { readWorkspaceData, workspaceOf } from './workspaces.ts';
import { jsonCall, type JsonCall } from './cases/nino.ts';
import { createMover, explainNeeds, grants, type Need, type StepPlace } from './movement.ts';
import { PRIVATE_NODES } from './sdk/geonexus.ts';

const RUNS_DIR = `${DATA_DIR}/runs`;

/** Public URL for a file the nodes wrote under data/ (served read-only by the API). */
export const fileUrl = (p?: string) => (p ? `/api/files/${relative(DATA_DIR, p).split('/').map(encodeURIComponent).join('/')}` : undefined);

type Value = SkillValue & { semantic?: string; json?: unknown;
  /** The files are on this node and stay there: restricted data, or restricted data in another shape (server/movement.ts). */
  keptOn?: string;
  /** A file of a local workspace, read by the operator on its own node: nothing is read out of it here. */
  local?: string; card?: string };
/** Bump when the executor adds or changes checks on step outputs (e.g. range.plausible). */
const CHECKS_VERSION = 2;

/**
 * Executes a validated plan on GeoNexus GeoNodes and records an evidence chain.
 *
 * - `card:<data>` inputs are read through the data node's `layer.get` skill. The node's GeoMCP contract
 *   gate checks the task's bbox and period against the data GeoCard first (error 2000 if unmet).
 * - Operator steps call `geo.execute` on the node named in the card binding.
 * - Every check in the evidence is computed by the node; GeoHarness adds the plan-level checks.
 */
export interface Progress { runId: string; done: number; total: number; stepId?: string; cardId?: string; phase: 'start' | 'step' | 'wait' | 'done'; cached?: boolean; status?: string; /** phase "wait": a long call running as a job on a node. */ elapsedS?: number; node?: string }
export interface ExecOpts {
  /** Called when a step starts and ends. */
  onProgress?: (p: Progress) => void;
  /** Checked between steps; the run ends as "cancelled". */
  signal?: AbortSignal;
  /** Reuse results of identical steps from earlier runs (default true). */
  cache?: boolean;
  batch?: string; label?: string; rerunOf?: string; resumeOf?: string;
  /** A step that fails with no fallback is replanned with another source of the same data (default: planning.replan, on). */
  replan?: boolean;
}

// ── Step cache ─────────────────────────────────────────────────────────
// A step result is reused when the card version, parameters, the identity of every input (recursively),
// the area, period and place are the same, and its files still exist. Entries expire (data sources change).
const CACHE_DIR = `${DATA_DIR}/cache/steps`;
const CACHE_TTL_MS = Number(process.env.GH_CACHE_TTL_H ?? 72) * 3600_000;
const hash = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 24);
interface CacheEntry { runId: string; at: string; values: Record<string, Value>; ev: Pick<Evidence, 'nodeId' | 'checks' | 'outputs' | 'assumptions'> }
function cacheGet(key: string): CacheEntry | null {
  const f = `${CACHE_DIR}/${key}.json`;
  try {
    if (Date.now() - statSync(f).mtimeMs > CACHE_TTL_MS) return null;
    const e = JSON.parse(readFileSync(f, 'utf8')) as CacheEntry;
    for (const v of Object.values(e.values)) if (v.path && !existsSync(v.path)) return null;
    return e;
  } catch { return null; }
}
function cachePut(key: string, e: CacheEntry) {
  try { mkdirSync(CACHE_DIR, { recursive: true }); writeFileSync(`${CACHE_DIR}/${key}.json`, JSON.stringify(e)); } catch { /* cache is best effort */ }
}

/** The identity of a step's result: same card version, parameters, inputs (recursively), area, period and placement. */
function stepKey(a: { card: GeoCard; step: Plan['steps'][number]; bbox: number[]; time: unknown; place: unknown; stepKeys: Map<string, string>; skill?: string; plan: Plan; task: TaskSpec }): string {
  const { card, step } = a;
  return hash({
    // CHECKS_VERSION: cached evidence recorded before a check existed must not be replayed as if it had passed.
    card: card.id, v: card.version, params: step.params, bbox: a.bbox, time: a.time, place: a.place, checks: CHECKS_VERSION,
    reach: card.extensions?.reach,
    // Rasters are cut to the study area's outline when it has one: a result for the same box without it is another result.
    outline: a.task.area.value?.place ?? (a.task.area.value?.geojson ? hash(a.task.area.value.geojson) : undefined),
    in: Object.fromEntries(Object.entries(step.inputs).map(([port, ref]) => [port, ref.startsWith('step:') ? `${a.stepKeys.get(ref.slice(5).split('.')[0])}.${ref.split('.').pop()}` : ref.startsWith('card:') ? `${ref}#${getCard(cardIdOf(ref)!)?.version}` : ref])),
    // The uncertainty note carries the run's assumptions; they are part of its identity.
    extra: a.skill === 'uncertainty-note' ? [a.plan.assumptions, a.task.area.status, a.task.params.value] : undefined,
  });
}

/**
 * Review of a plan before it runs: which of its steps already have a result from an earlier run (same card, inputs,
 * area and period) and will be reused, so a re-planned task does not start from the beginning.
 */
export function reusePreview(plan: Plan, task: TaskSpec, meta: { projectId?: string } = {}): { step: string; runId: string; at: string }[] {
  return reuseCount(plan, task, meta).reuse;
}
/**
 * The reused steps and how many steps the run has in all. A step the plan repeats (once per period, per place) is
 * one step of the plan and several of the run, so "n of total" is counted over the run's steps.
 */
export function reuseCount(plan: Plan, task: TaskSpec, meta: { projectId?: string } = {}): { reuse: { step: string; runId: string; at: string }[]; total: number } {
  try {
    const { report, flat } = validateDetailed(plan, validationContext(task));
    const order = report.ok ? topoOrder(flat) : null;
    if (!order) return { reuse: [], total: plan.steps.length };
    const mover = createMover({ projectId: meta.projectId });
    const bbox = (task.area.value?.bbox as number[] | undefined) ?? STUDY_AREA.bbox;
    const stepKeys = new Map<string, string>();
    const out: { step: string; runId: string; at: string }[] = [];
    for (const step of order) {
      const card = getCard(step.cardId);
      if (!card) continue;
      const { place } = mover.place(step, order.filter((o) => Object.values(o.inputs).some((x) => x.startsWith(`step:${step.id}.`))).length);
      const bound = bindingTarget(card);
      const key = stepKey({ card, step, bbox, time: task.time.value, place, stepKeys, skill: bound?.skill, plan, task });
      stepKeys.set(step.id, key);
      const hit = place.hold ? null : cacheGet(key);
      if (hit) out.push({ step: step.id, runId: hit.runId, at: hit.at });
    }
    return { reuse: out, total: order.length };
  } catch { return { reuse: [], total: plan.steps.length }; }
}

export async function executePlan(plan: Plan, task: TaskSpec, meta: { userId?: string; projectId?: string } = {}, opts: ExecOpts = {}): Promise<Run> {
  const ctx = validationContext(task);
  // Loops and workflow steps run expanded: `flat` is the plan as it runs, `flatReport` its per-step checks.
  const { report, flat, flatReport } = validateDetailed(plan, ctx);
  const sessionId = ctxSession();
  const run: Run = { id: newId('run'), taskId: task.id, planId: plan.id, status: 'running', evidence: [], acceptance: {}, createdAt: new Date().toISOString(), ...meta, ...(sessionId ? { sessionId } : {}), ...(opts.batch ? { batch: opts.batch } : {}), ...(opts.label ? { label: opts.label } : {}), ...(opts.rerunOf ? { rerunOf: opts.rerunOf } : {}), ...(opts.resumeOf ? { resumeOf: opts.resumeOf } : {}) } as Run;
  const useCache = opts.cache !== false;
  const progress = (p: Omit<Progress, 'runId' | 'total'>) => { try { opts.onProgress?.({ runId: run.id, total: flat.steps.length, ...p }); } catch { /* listener errors never break a run */ } };
  progress({ done: 0, phase: 'start' });
  const m = state.metrics;
  m.execution.total++;
  if (!report.ok) return finish(run, 'contract_incompatible');
  // Data private to someone's local workspace is read for its owner only: another member running the same plan is refused.
  for (const s of flat.steps) {
    const ids = [s.cardId, ...Object.values(s.inputs).filter((r) => r.startsWith('card:')).map((r) => cardIdOf(r)!)];
    // …unless the owner lets that computer take part in this project for now. A guest node answers for its project only.
    /** Why this run may not use a card: it is somebody's private data, a guest's that left, or a node's that is not admitted. */
    const refused = (id: string): { check: string; detail: string; error: string } | null => {
      const c = getCard(id);
      const o = privateOwner(c), g = guestOf(c), com = communityOf(c);
      if (o && o !== meta.userId && lentTo(c) !== meta.projectId) return { check: 'private-data', detail: `${id} is private to its owner's local workspace`, error: `${id} is private data from another member's local workspace: only its owner can run steps that read it (ask them to run this part, to let their computer take part in this project, or to share the result)` };
      if (g && (g.project !== meta.projectId || Date.parse(g.until) <= Date.now())) return { check: 'guest-node', detail: `${id} comes from a guest node that is not taking part in this project (any more)`, error: `${id} is served by the guest node ${g.node}, which is not taking part in this project (its stay may have ended): add the node again under Project & team → Workspaces, or plan again without it` };
      if (com && com.state !== 'public' && com.owner !== meta.userId) return { check: 'node-not-admitted', detail: `${id} is on the GeoNode ${com.node}, which is not admitted to the network`, error: `${id} is served by the GeoNode ${com.node}, which is not admitted to the network (yet, or any more): until it is, only its owner can run with what it offers. Plan again without it, or ask its owner to run this part.` };
      return null;
    };
    const no = ids.map(refused).find(Boolean);
    if (!no) continue;
    const now = new Date().toISOString();
    run.evidence.push({ stepId: s.id, cardId: s.cardId, version: getCard(s.cardId)?.version ?? '?', nodeId: 'geoharness', status: 'failed', startedAt: now, finishedAt: now, checks: [{ name: no.check, ok: false, detail: no.detail }], outputs: {}, assumptions: [], simulated: false, error: no.error });
    return finish(run, 'missing_resource');
  }

  const order = topoOrder(flat)!;
  const byId = new Map(order.map((s) => [s.id, s]));
  // Movement control: where each step runs so that restricted data stays where it is, and what has to move.
  const mover = createMover({ projectId: meta.projectId });
  const places = new Map<string, { place: StepPlace; needs: Need[] }>();
  const placeOf = (s: Plan['steps'][number]) => {
    let p = places.get(s.id);
    if (!p) {
      const r = mover.place(s, [...byId.values()].filter((o) => Object.values(o.inputs).some((x) => x.startsWith(`step:${s.id}.`))).length);
      p = { place: r.place, needs: r.needs.filter((n) => n.kind === 'data') };
      places.set(s.id, p);
    }
    return p;
  };
  // What may be sent to somebody else's node: only what everyone may read anyway. A step that reads an upload, a
  // project's own data, a guest's or a workspace's file (or anything made from them) never leaves the platform's
  // nodes for a third party's; the requester's own node may still take it.
  const forAll = (c?: GeoCard) => !!c && c.status === 'public' && c.source !== 'local' && !c.invocable?.binding.uri.startsWith('upload:')
    && !guestOf(c) && !workspaceOf(c) && (communityOf(c)?.state ?? 'public') === 'public';
  const publicReads = new Map<string, boolean>();
  const publicOnly = (step: Plan['steps'][number]): boolean => {
    const known = publicReads.get(step.id);
    if (known !== undefined) return known;
    publicReads.set(step.id, false);
    const ok = Object.values(step.inputs).every((ref) => {
      if (ref.startsWith('card:')) return forAll(getCard(cardIdOf(ref)!));
      if (ref.startsWith('step:')) { const src = byId.get(ref.slice(5).split('.')[0]); return !!src && publicOnly(src); }
      return true;
    });
    publicReads.set(step.id, ok);
    return ok;
  };
  const values = new Map<string, Value>();
  const assumptions = [...plan.assumptions];
  if (task.area.status === 'assumption') assumptions.push(`Area: ${STUDY_AREA.name.en} assumed (no area given).`);
  if (task.params.status === 'assumption') assumptions.push(`Parameters assumed: ${JSON.stringify(task.params.value)}.`);
  for (const i of report.issues) {
    const a = `Time gap: ${i.params.card} covers ${i.params.have}, task period ${i.params.want}.`;
    if (i.code === 'TEMPORAL_MISMATCH' && i.severity === 'warning' && !assumptions.includes(a)) assumptions.push(a);
  }
  const bbox = (task.area.value?.bbox as number[] | undefined) ?? STUDY_AREA.bbox;
  const runDir = `${RUNS_DIR}/${run.id}`;
  const dataCache = new Map<string, Promise<Value>>();
  const time = task.time.value as { start?: string; end?: string } | null;
  const place = task.area.value?.place ?? null;
  const stepKeys = new Map<string, string>();
  const t0 = Date.now();
  let active = 0, peak = 0;
  const signal = opts.signal;

  /** Resolves when a step has its evidence (ran, reused, failed or skipped). */
  const settled = new Map<string, { p: Promise<void>; r: () => void }>();
  for (const s of order) { let r!: () => void; const p = new Promise<void>((res) => { r = res; }); settled.set(s.id, { p, r }); }

  async function runStep(stepId: string): Promise<StepOutcome> {
    const step = byId.get(stepId)!;
    const card = getCard(step.cardId)!;
    const bound = bindingTarget(card);
    const { place } = placeOf(step);
    // The operator runs where the placement put it: on its own node, or on the node that holds data that stays.
    const target = bound && place.node !== place.planned ? { ...bound, node: place.node } : bound;
    const started = new Date();
    progress({ done: run.evidence.length, stepId: step.id, cardId: card.id, phase: 'step' });
    const key = stepKey({ card, step, bbox, time, place, stepKeys, skill: target?.skill, plan, task });
    stepKeys.set(step.id, key);
    const ev: Evidence = {
      stepId: step.id,
      cardId: card.id,
      version: card.version,
      nodeId: target?.node ?? card.invocable?.binding.protocol ?? 'unbound',
      status: 'ok',
      startedAt: started.toISOString(),
      finishedAt: started.toISOString(),
      checks: (flatReport.passed[step.id] ?? []).map((name) => ({ name, ok: true })),
      outputs: {},
      assumptions: [],
      simulated: false,
    };
    for (const w of flatReport.issues.filter((i) => i.stepId === step.id && i.severity === 'warning')) ev.checks.push({ name: `warning:${w.code}`, ok: true, detail: w.message });
    // Plans pin card versions; a card updated since the plan was made is reported, and the current version runs.
    if (step.version && step.version !== card.version) ev.checks.push({ name: 'warning:VERSION_CHANGED', ok: true, detail: `planned with ${card.id}@${step.version}, running @${card.version}` });
    // What stays on a node cannot be reused from here: the step runs there again.
    const cacheable = useCache && !place.hold;
    const hit = cacheable ? cacheGet(key) : null;
    if (hit) {
      // Cached values are keyed by port; older entries by "<their step id>.<port>". Either way, re-key to this step.
      for (const [k, v] of Object.entries(hit.values)) values.set(`${step.id}.${k.split('.').pop()}`, v);
      Object.assign(ev, hit.ev, { cachedFrom: hit.runId, finishedAt: new Date().toISOString() });
      ev.checks = [...ev.checks.filter((c) => !c.name.startsWith('cache') && !['retry', 'job', 'transfer', 'replica', 'failover'].includes(c.name)), { name: 'cache.hit', ok: true, detail: `reused from ${hit.runId} (${hit.at.slice(0, 16).replace('T', ' ')})` }];
      if (target?.skill === 'uncertainty-note') ev.assumptions = assumptions;
      run.evidence.push(ev);
      settled.get(step.id)!.r();
      progress({ done: run.evidence.length, stepId: step.id, cardId: card.id, phase: 'step', cached: true, status: 'ok' });
      return 'ok';
    }
    active++; peak = Math.max(peak, active);
    waiters.set(ev, (w) => progress({ done: run.evidence.length, stepId: step.id, cardId: card.id, phase: 'wait', elapsedS: w.elapsedS, node: w.node }));
    try {
      await execStep(step, card, target, ev);
    } catch (err) {
      ev.status = 'failed';
      ev.error = err instanceof GeoMcpError ? `GeoMCP ${err.code}: ${err.message}${err.data ? ` ${JSON.stringify(err.data)}` : ''}` : err instanceof Error ? err.message : String(err);
      if (ev.attempts && ev.attempts > 1) ev.error += ` (after ${ev.attempts} attempts)`;
      (ev as Evidence & { failure?: FailureClass }).failure = err instanceof GeoMcpError && (err.code === 2000 || err.code === 2002) ? 'missing_resource' : 'execution_failed';
    } finally {
      active--;
    }
    ev.finishedAt = new Date().toISOString();
    run.evidence.push(ev);
    settled.get(step.id)!.r();
    if (ev.status === 'ok' && cacheable && ![...values].some(([k, v]) => k.startsWith(`${step.id}.`) && v.keptOn)) {
      const mine = Object.fromEntries([...values].filter(([k]) => k.startsWith(`${step.id}.`)).map(([k, v]) => [k.slice(step.id.length + 1), v]));
      cachePut(key, { runId: run.id, at: new Date().toISOString(), values: mine, ev: { nodeId: ev.nodeId, checks: ev.checks.filter((c) => !['retry', 'job', 'transfer', 'replica', 'failover'].includes(c.name) && !c.name.startsWith('movement.')), outputs: ev.outputs, assumptions: ev.assumptions } });
    }
    progress({ done: run.evidence.length, stepId: step.id, cardId: card.id, phase: 'step', status: ev.status });
    return ev.status === 'ok' ? 'ok' : 'failed';
  }

  async function execStep(step: Plan['steps'][number], card: GeoCard, target: ReturnType<typeof bindingTarget>, ev: Evidence) {
    if (!target) throw new Error(`${card.id} has no GeoMCP binding (${card.invocable?.binding.protocol ?? 'none'}); it cannot run on a GeoNode`);
    const { place, needs } = placeOf(step);
    if (needs.length) throw new Error(`nothing was moved: ${explainNeeds(needs)}`);
    const one: Record<string, Value> = {};
    for (const [port, ref] of Object.entries(step.inputs)) {
      if (ref === 'task:area') one[port] = areaInput(bbox, runDir);
      else if (ref.startsWith('card:')) {
        const cr = cardRef(ref)!;
        const ws = place.inPlace[port] ? workspaceOf(getCard(cr.id)) : undefined;
        // A file that is read where it is: the node resolves the reference itself, nothing is read out of it here.
        if (ws && PRIVATE_NODES.has(target.node)) one[port] = { local: ws.resource, card: cr.id, kind: ws.kind, keptOn: target.node, semantic: getCard(cr.id)!.invocable!.outputs[0].semantic, summary: `${ws.path ?? ws.resource} (read in place on ${target.node})` };
        else one[port] = await readData(cr, task, bbox, run.id, dataCache, ev, signal, place.inPlace[port] ? target.node : undefined, reachKm(card, step, port));
      } else {
        const v = values.get(ref.slice(5));
        if (!v) throw new Error(`no value for ${ref}`);
        if (v.keptOn && v.keptOn !== target.node) throw new Error(`${ref} is kept on ${v.keptOn} (restricted data in another shape) and this step runs on ${target.node}`);
        one[port] = v;
      }
    }
    // What the placement decided, in the evidence: where the step ran and why, what moved and on what basis.
    ev.movement = { ...(place.node !== place.planned ? { planned: place.planned } : {}), moves: place.moves.map(({ step: _s, ...m }) => m), ...(Object.keys(place.inPlace).length ? { inPlace: Object.values(place.inPlace) } : {}) };
    if (place.node !== place.planned) ev.checks.push({ name: 'movement.placed', ok: true, detail: `ran on ${place.node} instead of ${place.planned}: ${Object.values(place.inPlace).map((id) => pickText(getCard(id)?.discoverable.name, 'en').text || id).join(', ') || 'its restricted input'} does not leave its node, so the operator came to the data` });
    for (const m of place.moves.filter((x) => x.basis === 'grant')) {
      const g = grants().find((x) => x.id === m.grant);
      ev.checks.push({ name: 'movement.granted', ok: true, detail: `${m.label}: ${m.from} → ${m.to}, approved by ${state.users.find((u) => u.id === g?.by)?.name ?? g?.by ?? '?'} on ${g?.at.slice(0, 10) ?? '?'} (${m.grant}, ${g?.scope ?? '?'})` });
    }
    if (target.node !== OGE.id) {
      for (const [port, v] of Object.entries(one)) {
        if (onOge(v)) one[port] = await materialiseOge(v, `${step.id}_${port}`, `${runDir}/${step.id}/oge-${port}`, `${run.id}.${step.id}.oge.${port}`, ev, signal);
      }
    }
    // A gathered loop arrives as "<port>#0", "<port>#1", …: the node gets one list, in iteration order.
    const inputs: Record<string, Value> = {};
    const lists: Record<string, Value[]> = {};
    for (const [k, v] of Object.entries(one).sort(([a], [b]) => Number(a.split('#')[1] ?? 0) - Number(b.split('#')[1] ?? 0))) {
      if (k.includes('#')) (lists[basePort(k)] ??= []).push(v);
      else inputs[k] = v;
    }
    for (const [k, l] of Object.entries(lists)) inputs[k] = Object.assign([...l], { semantic: l[0]?.semantic }) as unknown as Value;
    const call = jsonCall(card);
    if (call) {
      const res = await callJson(call, card, target.node, step.params, inputs, `${runDir}/${step.id}`, `${run.id}.${step.id}`, ev, signal);
      ev.nodeId = res.nodeId;
      for (const [port, v] of Object.entries(res.outputs)) {
        const outPort = card.invocable!.outputs.find((o) => o.name === port);
        values.set(`${step.id}.${port}`, { ...v, semantic: outPort?.semantic });
        ev.outputs[port] = output(res.nodeId, run.id, step.id, port, v);
      }
      ev.checks.push(...res.checks);
      ev.checks.push(...plausibility(card, res.outputs, undefined, inputs));
      return;
    }
    const keep = !!place.hold;
    const params: Record<string, unknown> = { ...step.params };
    if (target.skill === 'uncertainty-note') {
      if (!params.headline && String(task.goal.value ?? '').startsWith('indicator.')) params.headline = 'These values are estimates from open global datasets, not official statistics.';
      params.assumptions = assumptions;
      params.caveats = caveats(flat);
      // The area has a boundary of its own and the plan reads gridded data: a node that can, cuts it to that boundary
      // (its read then carries the check clip.outline). Said from the plan, not from the evidence: this note may be
      // written while the reads are still running.
      const gridded = flat.steps.flatMap((x) => Object.values(x.inputs)).some((r) => r.startsWith('card:') && getCard(cardIdOf(r)!)?.invocable?.outputs[0]?.kind === 'raster');
      if (gridded && (task.area.value?.place || task.area.value?.geojson)) {
        params.caveats = [...(params.caveats as string[]), `Gridded data are cut to the boundary of ${task.area.value?.name ?? 'the study area'} where the data node supports it (the read then carries the check "clip.outline"): areas, shares and means cover what lies inside the boundary, not its bounding box. Cells the boundary crosses are kept whole; statistics by zone count only the part of each cell inside the zone.`];
      }
      ev.assumptions = assumptions;
    }
    // A step whose inputs are all free to move may run on another node that carries the same operator: the requester's
    // own node first, or an admitted community node when the operator's node is down or full (server/community.ts).
    const free = place.node === place.planned && !place.hold && !place.release && !Object.keys(place.inPlace).length && target.node !== OGE.id
      && !Object.values(one).some((v) => v.keptOn || v.local) && !place.moves.some((mv) => mv.basis === 'grant' || mv.basis === 'same_domain');
    const routed = free ? routeStep(target.node, target.skill, { userId: meta.userId, enabled: state.settings.planning.replicas !== false && publicOnly(step) }) : { node: target.node, alternates: [] as string[] };
    const order = [routed.node, ...routed.alternates];
    let res!: ExecuteResult, ran = order[0], failedOver = false;
    for (let i = 0; ; i++) {
      ran = order[i];
      try {
        res = await nodeCall({
          node: ran,
          skill: target.skill,
          params: { inputs: slim(inputs), params, bbox, out_dir: `${runDir}/${step.id}`, ...(place.release ? { _release: true } : {}) },
          requestId: ran === target.node ? `${run.id}.${step.id}` : `${run.id}.${step.id}.${ran}`,
          keep,
        }, card, ev, signal);
        break;
      } catch (e) {
        const next = order[i + 1];
        // Only a node that does not answer is replaced: a request the node refused would be refused anywhere.
        if (!next || classify(e) !== 'transient' || signal?.aborted) throw e;
        failedOver = true;
        ev.checks.push({ name: 'failover', ok: true, detail: `${ran} did not answer (${(e as Error).message.slice(0, 140)}); ${next} carries the same operator and took the step` });
      }
    }
    if (ran !== target.node) {
      const why = failedOver ? 'failover' : routed.why ?? 'failover';
      ev.replica = { home: target.node, why };
      ev.movement = { ...ev.movement, moves: (ev.movement?.moves ?? []).map((mv) => (mv.to === target.node ? { ...mv, to: ran } : mv)) };
      const because = { own: 'it is your own node and takes your work first', offline: `${target.node} is offline`, busy: `${target.node} had no free slot`, failover: `${target.node} did not answer` }[why];
      ev.checks.push({ name: 'replica', ok: true, detail: `ran on ${ran} instead of ${target.node}: ${because}. ${ran} carries ${target.skill} with the platform's operator library (${libraryVersion()}); every input of this step is free to move, so its copies were sent there` });
    }
    ev.nodeId = res.nodeId;
    ev.checks.push(...res.checks);
    // Kept: the node holds the files; here there is a reference and a one-line summary, no preview and no download.
    const kept = keep || !!res.held;
    if (kept) ev.movement = { ...ev.movement, kept: true };
    if (kept && !res.held) ev.checks.push({ name: 'movement.kept', ok: true, detail: `the output is restricted data in another shape (${place.hold?.policy ?? 'restricted'}): left on ${res.nodeId}, not fetched` });
    if (!kept) ev.checks.push(...plausibility(card, res.outputs, undefined, inputs));
    for (const [port, v] of Object.entries(res.outputs)) {
      const outPort = card.invocable!.outputs.find((o) => o.name === port);
      const semantic = outPort?.semantic ?? (outPort?.inherit?.semantic ? inputs[outPort.inherit.semantic]?.semantic : undefined);
      if (kept) {
        values.set(`${step.id}.${port}`, { path: v.path, kind: v.kind, crs: v.crs, summary: v.summary, keptOn: res.nodeId, semantic });
        ev.outputs[port] = { uri: `geonode://${res.nodeId}/runs/${run.id}/${step.id}/${port}`, summary: `${v.summary ?? port} — kept on ${res.nodeId}`, keptOn: res.nodeId };
        continue;
      }
      values.set(`${step.id}.${port}`, { ...v, semantic });
      ev.outputs[port] = output(res.nodeId, run.id, step.id, port, v);
    }
    // A final OGE result (nothing downstream reads it) is run on OGE now, so the run has something to show.
    if (target.node === OGE.id && !plan.steps.some((o) => Object.values(o.inputs).some((r) => r.startsWith(`step:${step.id}.`)))) {
      for (const port of Object.keys(res.outputs)) {
        const v = values.get(`${step.id}.${port}`)!;
        if (!onOge(v)) continue;
        const mv = await materialiseOge(v, `${step.id}_${port}`, `${runDir}/${step.id}/oge`, `${run.id}.${step.id}.oge`, ev, signal);
        values.set(`${step.id}.${port}`, mv);
        ev.outputs[port] = output(OGE.id, run.id, step.id, port, mv);
      }
    }
    if (res.checks.some((c) => !c.ok)) ev.status = 'failed', ev.error = res.checks.filter((c) => !c.ok).map((c) => `${c.name}: ${c.detail ?? 'failed'}`).join('; ');
  }

  // Independent steps run at once (bounded per run, per node and per source); a failure skips only what needs it.
  const depsOf = (s: Plan['steps'][number]) => [...new Set(Object.values(s.inputs).filter((r) => r.startsWith('step:')).map((r) => r.slice(5).split('.')[0]))];
  const allGraph = order.map((s) => ({ id: s.id, deps: depsOf(s) }));
  // Fallbacks: the alternative and the steps only it needs stay on standby until the step they back up is found wanting.
  const fallbacks = new Map((flat.fallbacks ?? []).map((f) => [f.step, f]));
  const uses = new Set((flat.fallbacks ?? []).map((f) => f.use));
  const closure = (ids: string[]) => {
    const acc = new Set<string>();
    const walk = (id: string) => { if (acc.has(id)) return; acc.add(id); for (const d of depsOf(byId.get(id)!)) walk(d); };
    ids.forEach(walk);
    return acc;
  };
  const consumed = new Set(allGraph.flatMap((g) => g.deps));
  const needed = closure(order.filter((s) => !consumed.has(s.id) && !uses.has(s.id)).map((s) => s.id));
  const standby = new Set(order.filter((s) => !needed.has(s.id)).map((s) => s.id));
  const graph = allGraph.filter((g) => !standby.has(g.id));
  // Nothing starts when a step that must run needs data its policy does not let move (fallbacks are checked if used).
  for (const s of order) {
    const p = placeOf(s);
    if (standby.has(s.id) || !p.needs.length) continue;
    const now = new Date().toISOString();
    run.evidence.push({ stepId: s.id, cardId: s.cardId, version: getCard(s.cardId)?.version ?? '?', nodeId: 'geoharness', status: 'failed', startedAt: now, finishedAt: now, checks: p.needs.map((n) => ({ name: 'movement', ok: false, detail: `${n.label} (${n.policy === 'stay' ? 'stays on its node' : 'needs its owner\'s approval to move'}): ${n.from} → ${n.to} — ${n.why}` })), outputs: {}, assumptions: [], simulated: false, movement: { needs: p.needs }, error: `nothing was moved and nothing ran: ${explainNeeds(p.needs)}` });
    return finish(run, 'missing_resource');
  }
  mover.commit(run.id);
  const name = (id: string) => (byId.get(id)?.title ?? pickText(getCard(byId.get(id)!.cardId)?.discoverable.name, 'en').text) || id;
  let cancelled = false;
  const skipHook = (id: string, why: { because?: string; cancelled?: boolean }) => {
    const s = byId.get(id)!;
    const at = new Date().toISOString();
    if (why.cancelled) cancelled = true;
    const because = why.because && byId.has(why.because) ? why.because : undefined;
    const error = why.cancelled ? 'cancelled' : because ? `not run: needs ${because}, which ${run.evidence.find((e) => e.stepId === because)?.status === 'failed' ? 'failed' : 'did not run'}` : 'not run';
    run.evidence.push({ stepId: id, cardId: s.cardId, version: getCard(s.cardId)?.version ?? '', nodeId: '—', status: 'skipped', startedAt: at, finishedAt: at, checks: [], outputs: {}, assumptions: [], simulated: false, error });
    settled.get(id)?.r();
  };
  const parallel = Number(process.env.GH_RUN_PARALLEL ?? 6);

  const rank = new Map<string, number>(order.map((s, i) => [s.id, i]));
  const replanOn = opts.replan ?? state.settings.planning.replan !== false;
  /** Steps of a loop are never replanned one by one: a series comes from one source. */
  const inLoop = (id: string) => (plan.groups ?? []).some((g) => g.steps.some((t) => id.startsWith(`${t}-`)));
  const replanned = new Set<string>();

  /**
   * Replanning at run time: a step that failed (after its retries) and has no planned fallback gets one now, from
   * the planner: the same step reading another open source of the same data. The patched plan is checked by the
   * validator like any plan; only then does the new step run, and its outputs stand in under the failed step's id.
   */
  async function replan(id: string): Promise<StepOutcome> {
    const step = byId.get(id)!;
    const ev = run.evidence.find((e) => e.stepId === id)!;
    if (!replanOn || cancelled || signal?.aborted || inLoop(id) || replanned.has(id) || uses.has(id)) return 'failed';
    replanned.add(id);
    // A source named in the error is not tried again.
    const avoid = new Set(Object.values(step.inputs).map((r) => cardIdOf(r)).filter((c): c is string => !!c && !!ev.error?.includes(sdkId(c))));
    const alt = alternativeStep(step, task, ctx, { avoid });
    if (!alt) return 'failed';
    let k = 1;
    while (byId.has(`${id}r${k}`)) k++;
    const use: Plan['steps'][number] = { ...step, id: `${id}r${k}`, inputs: alt.inputs, title: `${step.title ?? id} (replanned)`, rationale: `Replanned at run time after ${id} failed: ${alt.swaps.map((x) => `${x.to.id} instead of ${x.from.id}`).join('; ')}.` };
    const check = validatePlan({ ...flat, steps: [...flat.steps, use], fallbacks: [...(flat.fallbacks ?? []), { step: id, use: use.id, when: ['failed'] }] }, ctx);
    const bad = check.issues.filter((i) => i.severity === 'error' && (i.stepId === use.id || i.code === 'FALLBACK_INVALID'));
    if (bad.length) { ev.error = `${ev.error}; replanning found ${use.id} but it does not pass the contracts (${bad.map((i) => i.code).join(', ')})`; return 'failed'; }
    byId.set(use.id, use);
    let r!: () => void; const p = new Promise<void>((res) => { r = res; }); settled.set(use.id, { p, r });
    rank.set(use.id, (rank.get(id) ?? 0) + 0.5);
    const o = await runStep(use.id);
    if (o !== 'ok') { ev.error = `${ev.error}; replanned step ${use.id} failed too`; return 'failed'; }
    for (const [key, v] of [...values]) if (key.startsWith(`${use.id}.`)) values.set(`${id}.${key.slice(use.id.length + 1)}`, v);
    stepKeys.set(id, stepKeys.get(use.id)!);
    ev.replacedBy = use.id;
    const what = alt.swaps.map((x) => `${pickText(x.to.discoverable.name, 'en').text} (${x.to.id}) instead of ${pickText(x.from.discoverable.name, 'en').text}`).join('; ');
    const note = `${name(id)} (${id}) failed (${(ev.error ?? '').slice(0, 160)}); replanned at run time: ${use.id} read ${what}, passed the contract check and was used instead.`;
    assumptions.push(`Replanned: ${note}`);
    run.evidence.find((e) => e.stepId === use.id)?.assumptions.push(note);
    return 'ok';
  }

  /**
   * Some zones without data (sea, cloud, outside a source's coverage) do not stop a task: when another source could
   * not fill them either, the step's result stands for the zones that have data, and the run says which were left out.
   */
  function partial(id: string): StepOutcome {
    const ev = run.evidence.find((e) => e.stepId === id);
    const bad = ev?.checks.filter((c) => !c.ok) ?? [];
    if (!ev || ev.status !== 'failed' || ev.replacedBy || !bad.length || !bad.every((c) => c.name === 'coverage.complete')) return 'failed';
    const zones = Math.max(0, ...Object.values(ev.outputs).map((o) => ((o as { geojson?: { features?: unknown[] } }).geojson?.features?.length ?? 0)));
    if (!zones || ![...values.keys()].some((k) => k.startsWith(`${id}.`))) return 'failed';
    const left = bad.map((c) => (c.detail ?? '').replace(/^no valid cells in\s*/i, '')).join(', ');
    for (const c of bad) { c.name = 'warning:coverage.empty'; c.ok = true; c.detail = `zones without data were left out: ${left}`; }
    ev.status = 'ok';
    delete ev.error;
    const note = `${name(id)} (${id}): zones without data were left out (${left}); the result covers the ${zones} zones that have data.`;
    ev.assumptions.push(note);
    assumptions.push(`Partial coverage: ${note}`);
    return 'ok';
  }
  async function runGuarded(id: string): Promise<StepOutcome> {
    const o = await guarded(id);
    return o === 'failed' ? partial(id) : o;
  }

  /** Run a step; if it has a fallback and is found wanting, run the fallback's chain and let it stand in. */
  async function guarded(id: string): Promise<StepOutcome> {
    const o = await runStep(id);
    const f = fallbacks.get(id);
    if (!f) return o === 'failed' ? replan(id) : o;
    const ev = run.evidence.find((e) => e.stepId === id)!;
    const failedCheck = f.when.filter((w) => w.startsWith('check:')).map((w) => w.slice(6)).find((n) => ev.checks.some((c) => (c.name === n || c.name.startsWith(`${n}:`)) && !c.ok));
    const why = o === 'failed' && f.when.includes('failed') ? 'failed' : failedCheck ? `did not pass ${failedCheck}` : '';
    if (!why) return o;
    const need = closure([f.use]);
    // Steps of the main plan the fallback also needs (e.g. shared zones) may still be running: wait for them.
    await Promise.all([...need].filter((x) => !standby.has(x)).map((x) => settled.get(x)?.p));
    const done = new Set(run.evidence.map((e) => e.stepId));
    const sub = allGraph.filter((g) => standby.has(g.id) && need.has(g.id) && !done.has(g.id)).map((g) => ({ ...g, deps: g.deps.filter((d) => !done.has(d) || run.evidence.find((e) => e.stepId === d)?.status !== 'ok') }));
    const out = await runDag(sub, { run: runGuarded, skip: skipHook }, { parallel, signal });
    if (out.get(f.use) !== 'ok') {
      ev.error = `${ev.error ?? why}; fallback ${f.use} did not succeed either`;
      if (ev.status === 'ok') ev.status = 'failed';
      return 'failed';
    }
    // Stand in: consumers read the fallback's outputs under this step's name (ports match: the validator checked).
    for (const [k, v] of [...values]) if (k.startsWith(`${f.use}.`)) values.set(`${id}.${k.slice(f.use.length + 1)}`, v);
    stepKeys.set(id, stepKeys.get(f.use)!);
    ev.replacedBy = f.use;
    const note = `${name(id)} (${id}) ${why}${o === 'failed' && ev.error ? ` (${ev.error.slice(0, 160)})` : ''}; ${name(f.use)} (${f.use}) was used instead${f.note ? ` — ${f.note}` : ''}.`;
    assumptions.push(`Fallback: ${note}`);
    run.evidence.find((e) => e.stepId === f.use)?.assumptions.push(`Fallback for ${id}: ${note}`);
    return 'ok';
  }

  const outcome = await runDag(graph, { run: runGuarded, skip: skipHook }, { parallel, signal });
  // Fallbacks that were not needed: recorded as ready, not run.
  for (const id of standby) {
    if (run.evidence.some((e) => e.stepId === id)) continue;
    const s = byId.get(id)!;
    const at = new Date().toISOString();
    const backs = [...fallbacks.values()].find((f) => closure([f.use]).has(id))?.step;
    run.evidence.push({ stepId: id, cardId: s.cardId, version: getCard(s.cardId)?.version ?? '', nodeId: '—', status: 'skipped', standby: true, startedAt: at, finishedAt: at, checks: [], outputs: {}, assumptions: [], simulated: false, error: `fallback not needed${backs ? `: ${backs} succeeded` : ''}` });
  }

  // Evidence in plan order, whatever order the steps finished in (a replanned step right after the one it replaced).
  run.evidence.sort((x, y) => rank.get(x.stepId)! - rank.get(y.stepId)!);
  const dur = new Map(run.evidence.map((e) => [e.stepId, e.cachedFrom || e.status === 'skipped' ? 0 : Date.parse(e.finishedAt) - Date.parse(e.startedAt)]));
  const cp = criticalPath(graph, dur);
  run.timing = { wallMs: Date.now() - t0, workMs: [...dur.values()].reduce((x, y) => x + y, 0), criticalPath: cp.path, criticalMs: cp.ms, parallel: peak };

  if (cancelled) { run.status = 'cancelled'; return finish(run); }
  // A step a fallback stood in for does not fail the run; a standby step that did not run is not missing.
  const failed = run.evidence.find((e) => e.status === 'failed' && !e.replacedBy);
  if (failed || [...outcome.values()].some((o) => o !== 'ok')) return finish(run, ((failed as Evidence & { failure?: FailureClass } | undefined)?.failure ?? 'execution_failed'));
  run.status = 'succeeded';
  m.execution.ok++;
  run.acceptance = autoAcceptance(task, run);
  for (const e of run.evidence) bumpUsage(e.cardId);
  return finish(run);
}

/**
 * One call to a node, under the node's and the card's concurrency limits, retried on transient failures.
 * Every retry uses a new request id (nodes refuse a repeated id with different results: IDEMPOTENCY_CONFLICT).
 */
async function nodeCall(req: ExecuteRequest & { /** Leave the result files on the node (movement control). */ keep?: boolean }, card: GeoCard | undefined, ev: Evidence, signal?: AbortSignal): Promise<ExecuteResult> {
  const inv = card?.invocable;
  // GH_NODE_ROUTE="gh-compute-01=gh-compute-02": send a node's work to another node with the same skills.
  const node = routes().get(req.node) ?? req.node;
  // The step's folder exists before the call: a node that shares this disk writes there, one that does not cannot see it.
  if (typeof req.params.out_dir === 'string') mkdirSync(req.params.out_dir, { recursive: true });
  const limits: Limit[] = [nodeLimit(node)];
  if (inv?.concurrency) limits.push({ key: `src:${inv.concurrency.key ?? card!.id}`, max: inv.concurrency.max });
  const res = await withRetry(
    (n) => limited(limits, () => geonexus.execute({
      ...{ ...req, keep: undefined }, node, requestId: n > 1 && req.requestId ? `${req.requestId}.r${n}` : req.requestId, ...(inv?.timeoutS ? { timeoutMs: inv.timeoutS * 1000 } : {}),
      signal, onWait: waiters.get(ev),
    })),
    { retries: inv?.retries },
    (a) => {
      ev.attempts = a.n + 1;
      ev.checks.push({ name: 'retry', ok: true, detail: `${card?.id ?? req.skill}: attempt ${a.n} failed (${a.error}); retried after ${(a.waitMs / 1000).toFixed(1)} s` });
    },
    signal,
  );
  if (res.job) ev.checks.push({ name: 'job', ok: true, detail: `ran as job ${res.job.id} on ${res.nodeId} for ${secs(res.job.elapsedS)} (${res.job.polls} status call${res.job.polls > 1 ? 's' : ''}; no connection held open)` });
  if (!req.raw && !req.keep && !res.held) await bringBack(res, req, ev);
  return res;
}

const routes = (() => {
  let raw: string | undefined, map = new Map<string, string>();
  return () => {
    if (process.env.GH_NODE_ROUTE !== raw) {
      raw = process.env.GH_NODE_ROUTE;
      map = new Map((raw ?? '').split(',').map((x) => x.split('=').map((y) => y.trim())).filter((x): x is [string, string] => x.length === 2 && !!x[0] && !!x[1]));
    }
    return map;
  };
})();
/** Per step: report a long call that is still running on its node. */
const waiters = new WeakMap<Evidence, NonNullable<ExecuteRequest['onWait']>>();
const secs = (s: number) => (s >= 90 ? `${Math.floor(s / 60)} min ${Math.round(s % 60)} s` : `${s.toFixed(1)} s`);

/**
 * A node on another host keeps its result files there (it says `storedOnNode`, or the path is simply not on this
 * host): copy them into the run folder, so later steps, previews and downloads work as for a local node.
 */
async function bringBack(res: ExecuteResult, req: ExecuteRequest, ev: Evidence) {
  const runId = (req.requestId ?? 'adhoc').split('.')[0];
  const dir = typeof req.params.out_dir === 'string' ? req.params.out_dir : `${RUNS_DIR}/${runId}/read`;
  let files = 0, bytes = 0;
  const pull = async (p: string): Promise<string> => {
    if (!res.storedOnNode && existsSync(p)) return p;
    const dest = `${dir}/${res.nodeId}-${basename(p)}`;
    if (!existsSync(dest)) { bytes += await geonexus.fetchArtifact(res.nodeUrl, p, dest); files++; }
    return dest;
  };
  for (const v of Object.values(res.outputs)) {
    if (typeof v.path === 'string') v.path = await pull(v.path);
    if (v.preview?.raster?.png) v.preview.raster.png = await pull(v.preview.raster.png);
  }
  if (files) ev.checks.push({ name: 'transfer', ok: true, detail: `${files} result file${files > 1 ? 's' : ''} (${(bytes / 1e6).toFixed(2)} MB) fetched from ${res.nodeId}, which keeps its files on its own host` });
}

function finish(run: Run, failure?: FailureClass): Run {
  if (run.status === 'cancelled') state.metrics.execution.total--;
  else if (failure) {
    run.status = 'failed';
    run.failure = failure;
    state.metrics.failures[failure]++;
  }
  state.runs.push(run);
  save();
  try { bus.emit('run', run); } catch (e) { console.error('[run] listener failed:', (e as Error).message); }
  return run;
}

function bumpUsage(cardId: string) {
  const c = getCard(cardId);
  if (!c) return;
  const ev = (c.evaluation ??= { ratings: 0, runs: 0 });
  ev.runs = (ev.runs ?? 0) + 1;
  if (c.source === 'local') upsertUserCard(c);
}

// Every file goes with a short-lived link, so a node on another host can fetch what it cannot read (server/blob.ts).
const slimOne = (v: Value) => (v.local
  ? { local: v.local, card: v.card, kind: v.kind }
  // A value kept on a node goes back to that node by its path there: no link, nothing of it is served from here.
  : { path: v.path, kind: v.kind, crs: v.crs, ...(v.path && !v.keptOn ? { url: offer(v.path), etag: etag(v.path) } : {}), ...(v.oge ? { oge: v.oge, summary: v.summary } : {}) });
/** What a node needs of each input: files, not previews. A gathered input is a list. */
const slim = (inputs: Record<string, Value>) =>
  Object.fromEntries(Object.entries(inputs).map(([k, v]) => [k, Array.isArray(v) ? (v as Value[]).map(slimOne) : slimOne(v)]));

/** A value that still lives on OGE (a lazy expression), not a file. */
const onOge = (v?: Value) => !!v && typeof v === 'object' && 'oge' in v && !!(v as { oge?: unknown }).oge && !v.path;

/** Run an OGE reference on OGE and bring the result back as a file the local nodes can read. */
async function materialiseOge(v: Value, name: string, outDir: string, requestId: string, ev: Evidence, signal?: AbortSignal): Promise<Value> {
  const res = await nodeCall({ node: OGE.id, skill: 'oge.export', params: { inputs: { value: v }, params: { name }, out_dir: outDir }, requestId }, undefined, ev, signal);
  ev.checks.push(...res.checks);
  const out = Object.values(res.outputs)[0];
  return { ...out, semantic: v.semantic } as Value;
}

function areaInput(bbox: number[], runDir: string): Value {
  mkdirSync(runDir, { recursive: true });
  const [w, s, e, n] = bbox;
  const path = `${runDir}/area.geojson`;
  writeFileSync(path, JSON.stringify({ type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] } }] }));
  return { path, kind: 'vector', crs: 'EPSG:4326', summary: 'area of interest' };
}

/** Read a data card through its owning data node; the node's contract gate checks bbox and time. */
/**
 * The period a data read asks for:
 * - a ref pinned to a period (card:<id>@2010) asks for that period; @latest asks for none (the source's latest);
 * - otherwise the task period, when the card's output is time-indexed, or when the user stated the period and the card
 *   covers it (e.g. "GDP per capita in 2015"); an assumed default period is not imposed on data that does not need it.
 */
function readPeriod(ref: CardRef, card: GeoCard, task: TaskSpec): { start: string; end: string } | undefined {
  if (ref.period === 'latest') return undefined;
  if (ref.period) return ref.period;
  const time = task.time.value as { start?: string; end?: string } | undefined;
  if (!time?.start || !time?.end) return undefined;
  if (card.invocable!.outputs[0].temporal) return { start: time.start, end: time.end };
  const have = card.discoverable.coverage.temporal;
  // Sources keyed by year read the period's end year: only ask when that falls inside what the card covers.
  const endInside = !!(have?.start && have?.end && time.end.slice(0, 10) >= have.start.slice(0, 10) && time.end.slice(0, 10) <= have.end.slice(0, 10));
  return task.time.status === 'explicit' && endInside ? { start: time.start, end: time.end } : undefined;
}

/**
 * How far beyond the task's area one input of a step is read, in km (0: not at all). A step that measures nearness
 * says so on its card (extensions.reach = { input, km }): the epicentre of an earthquake 30 km off the coast lies
 * outside the country's outline, and the people near it are near it all the same.
 */
export function reachKm(card: GeoCard, step: { params?: Record<string, unknown> }, port: string): number {
  const r = card.extensions?.reach as { input?: string; km?: string | number } | undefined;
  if (!r || r.input !== port) return 0;
  const v = typeof r.km === 'number' ? r.km : Number(step.params?.[String(r.km)] ?? card.invocable?.params.find((p) => p.name === r.km)?.default);
  return Number.isFinite(v) && v > 0 ? Math.min(v, 500) : 0;
}

/** A bounding box grown by a distance on every side (degrees of longitude shrink with latitude). */
export function widen(bbox: number[], km: number): number[] {
  const [w, s, e, n] = bbox;
  const dy = km / 111.32, dx = km / (111.32 * Math.max(0.2, Math.cos(((s + n) / 2) * Math.PI / 180)));
  const r = (x: number) => Math.round(x * 1e5) / 1e5;
  return [r(Math.max(-180, w - dx)), r(Math.max(-90, s - dy)), r(Math.min(180, e + dx)), r(Math.min(90, n + dy))];
}

/** Reads of the same card (and period) within a run share one request, even when two steps ask at once. */
function readData(ref: CardRef, task: TaskSpec, bbox: number[], runId: string, cache: Map<string, Promise<Value>>, ev: Evidence, signal?: AbortSignal, keepOn?: string, reach = 0): Promise<Value> {
  const key = `${ref.period ? `${ref.id}@${formatPeriod(ref.period)}` : ref.id}${keepOn ? `|kept:${keepOn}` : ''}${reach ? `|reach:${reach}` : ''}`;
  let p = cache.get(key);
  if (!p) {
    p = readDataOnce(ref, task, reach ? widen(bbox, reach) : bbox, runId, ev, signal, keepOn, reach);
    cache.set(key, p);
    p.catch(() => cache.delete(key));
  }
  return p;
}

async function readDataOnce(ref: CardRef, task: TaskSpec, bbox: number[], runId: string, ev: Evidence, signal?: AbortSignal, keepOn?: string, reach = 0): Promise<Value> {
  const cardId = ref.id;
  const card = getCard(cardId);
  // Data the user uploaded: read here (no node holds it), clipped to the request area.
  const up = uploadFile(card);
  if (up) {
    const feats = clipUpload(up, bbox);
    mkdirSync(`${RUNS_DIR}/${runId}/read`, { recursive: true });
    const path = `${RUNS_DIR}/${runId}/read/${cardId.replace(/[^a-zA-Z0-9.-]+/g, '_')}.geojson`;
    writeFileSync(path, JSON.stringify({ type: 'FeatureCollection', features: feats }));
    const published = card!.invocable!.binding.uri.startsWith('result:');
    ev.checks.push({ name: `read:${cardId}`, ok: feats.length > 0, detail: `${feats.length} features of the ${published ? 'published result' : 'uploaded file'} meet the request area (bbox gated)${published ? `; ${card!.status === 'public' ? 'reviewed' : 'not reviewed yet'}` : '; uploaded data, not reviewed'}` });
    return { path, kind: 'vector', crs: 'EPSG:4326', count: feats.length, summary: `${cardId}: ${feats.length} features (uploaded)`, semantic: card!.invocable!.outputs[0].semantic, ...(feats.length <= 2000 ? { preview: { geojson: { type: 'FeatureCollection', features: feats } } } : {}) };
  }
  // Data in the owner's local workspace: read through its private node (the SDK factory's resource skill).
  const ws = workspaceOf(card);
  if (ws) return readWorkspaceData(card!, ws, bbox, `${RUNS_DIR}/${runId}/read`, ev, (req) => nodeCall({ ...req, requestId: `${runId}.read.${ws.resource}` }, card, ev, signal));
  const target = card && bindingTarget(card);
  if (!card || !target) throw new GeoMcpError(2002, `data card ${cardId} is not served by any GeoNode`);
  const call = jsonCall(card);
  if (call) {
    const res = await nodeCall({ node: target.node, skill: call.skill, geocards: [call.id], params: {}, requestId: `${runId}.read.${call.id}`, raw: true }, card, ev, signal);
    const data = (res.raw as { data?: { columns?: string[]; rows?: Record<string, unknown>[] }; sha256?: string }) ?? {};
    const rows = (data.data?.rows ?? []).map(coerceRow);
    const path = `${RUNS_DIR}/${runId}/read/${call.id}.json`;
    mkdirSync(`${RUNS_DIR}/${runId}/read`, { recursive: true });
    writeFileSync(path, JSON.stringify(rows));
    const out: Value = { path, kind: 'table', json: rows, semantic: card.invocable!.outputs[0].semantic, summary: `${call.id}: ${rows.length} rows × ${data.data?.columns?.length ?? 0} columns` };
    ev.checks.push({ name: `read:${cardId}`, ok: rows.length > 0, detail: `${rows.length} rows, sha256 ${data.sha256?.slice(0, 12) ?? '?'}… — served by ${res.nodeId}` });
    return out;
  }
  const period = readPeriod(ref, card, task);
  const res = await nodeCall({
    node: target.node,
    skill: 'layer.get',
    geocards: [sdkId(cardId)],
    spatial: requestSpatial(bbox, card.invocable!.outputs[0].crs),
    ...(period ? { temporal: period } : {}),
    // What the task asks of the data itself (the cell size of imagery) goes with the read.
    // The place's outline goes with the read: vectors are filtered to it and rasters are cut to it (cells outside it
    // are no-data), so maps and every later figure are about the area itself, not its bounding box.
    // A read that reaches beyond the area is not cut to the place's outline: what lies just outside is the point of it.
    // The area's own boundary (a polygon, or a closed line, sent with the task) is used the same way: `clip`.
    params: { ...(task.area.value?.place && !reach ? { place: task.area.value.place, ...(task.area.value.name ? { place_name: task.area.value.name } : {}) } : {}), ...(task.area.value?.geojson && !reach ? { clip: task.area.value.geojson } : {}), ...(Number(task.params.value?.resolution_m) > 0 ? { resolution_m: Number(task.params.value!.resolution_m) } : {}) },
    requestId: `${runId}.read.${sdkId(cardId)}${ref.period ? `.${formatPeriod(ref.period)}` : ''}${Number(task.params.value?.resolution_m) > 0 ? `.r${task.params.value!.resolution_m}` : ''}${reach ? `.w${reach}` : ''}`,
    // Restricted data read for a step on its own node: the file is not fetched, the step gets its path there.
    keep: !!keepOn && keepOn === target.node,
  }, card, ev, signal);
  let v = Object.values(res.outputs)[0];
  if (keepOn && keepOn === target.node) v = { path: v.path, kind: v.kind, crs: v.crs, summary: v.summary, keptOn: res.nodeId } as Value;
  const when = period ? ` for ${period.start.slice(0, 10)}–${period.end.slice(0, 10)} (bbox + period gated)` : ref.period === 'latest' ? ' latest available (bbox gated)' : ' (bbox gated)';
  ev.checks.push({ name: `read:${cardId}`, ok: true, detail: `${v.summary} — served by ${res.nodeId}${when}${reach ? `; read for the area widened by ${reach} km on every side and not cut to the place's outline, so that what lies just outside still counts` : ''}` });
  // The node's own checks (partial coverage, coarsened resolution, …) belong to the run's evidence.
  for (const c of res.checks ?? []) ev.checks.push({ name: c.name, ok: c.ok, ...(c.detail ? { detail: c.detail } : {}) });
  if (!v.keptOn) ev.checks.push(...plausibility(card, res.outputs, cardId));
  return { ...v, semantic: card.invocable!.outputs[0].semantic, ...(period ? { period } : {}) };
}

/** The contract gate compares in the card's CRS, so express the request bbox in it. */
function requestSpatial(bbox: number[], crs?: string): { bbox: number[]; crs: string } {
  const m = crs?.match(/^EPSG:32([67])(\d{2})$/);
  if (!m) return { bbox, crs: 'EPSG:4326' };
  const [w, s, e, n] = bbox;
  const pts = [[w, s], [w, n], [e, s], [e, n], [(w + e) / 2, s], [(w + e) / 2, n]].map(([x, y]) => utm(x, y, Number(m[2]), m[1] === '7'));
  const xs = pts.map((p) => p[0]);
  const ys = pts.map((p) => p[1]);
  return { bbox: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)], crs: crs! };
}

/** WGS84 → UTM (Snyder's transverse Mercator series; sub-metre in the zone). */
function utm(lon: number, lat: number, zone: number, south: boolean): [number, number] {
  const a = 6378137, f = 1 / 298.257223563, k0 = 0.9996, e2 = f * (2 - f), ep2 = e2 / (1 - e2);
  const φ = (lat * Math.PI) / 180, λ0 = (((zone - 1) * 6 - 180 + 3) * Math.PI) / 180;
  const N = a / Math.sqrt(1 - e2 * Math.sin(φ) ** 2), T = Math.tan(φ) ** 2, C = ep2 * Math.cos(φ) ** 2;
  const A = Math.cos(φ) * ((lon * Math.PI) / 180 - λ0);
  const M = a * ((1 - e2 / 4 - (3 * e2 ** 2) / 64 - (5 * e2 ** 3) / 256) * φ - ((3 * e2) / 8 + (3 * e2 ** 2) / 32 + (45 * e2 ** 3) / 1024) * Math.sin(2 * φ) + ((15 * e2 ** 2) / 256 + (45 * e2 ** 3) / 1024) * Math.sin(4 * φ) - ((35 * e2 ** 3) / 3072) * Math.sin(6 * φ));
  const x = k0 * N * (A + ((1 - T + C) * A ** 3) / 6 + ((5 - 18 * T + T ** 2 + 72 * C - 58 * ep2) * A ** 5) / 120) + 500000;
  const y = k0 * (M + N * Math.tan(φ) * (A ** 2 / 2 + ((5 - T + 9 * C + 4 * C ** 2) * A ** 4) / 24 + ((61 - 58 * T + T ** 2 + 600 * C - 330 * ep2) * A ** 6) / 720));
  return [x, south ? y + 10000000 : y];
}

/** Numeric strings from CSV tables become numbers; empty cells become null. */
function coerceRow(r: Record<string, unknown>): Record<string, unknown> {
  const o: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(r)) {
    if (typeof v !== 'string') o[k] = v;
    else if (v === '') o[k] = null;
    else if (/^-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(v.trim())) o[k] = Number(v);
    else if (v === 'True' || v === 'False') o[k] = v === 'True';
    else o[k] = v;
  }
  return o;
}

const dig = (o: unknown, path: string): unknown => (path === '.' || !path ? o : path.split('.').reduce<unknown>((a, k) => (a as Record<string, unknown> | undefined)?.[k], o));

/** Call a node resource that takes JSON parameters and answers with JSON (GeoNexus factory nodes). */
async function callJson(call: JsonCall, card: GeoCard, node: string, stepParams: Record<string, unknown>, inputs: Record<string, Value>, outDir: string, requestId: string, ev: Evidence, signal?: AbortSignal) {
  const params: Record<string, unknown> = {};
  for (const k of call.params ?? []) if (stepParams[k] !== undefined && stepParams[k] !== '') params[k] = stepParams[k];
  const checks: Evidence['checks'] = [];
  for (const [portName, map] of Object.entries(call.in ?? {})) {
    const v = inputs[portName];
    if (!map) {
      if (v) checks.push({ name: `input:${portName}`, ok: true, detail: `${v.summary ?? portName} (read for provenance; the node uses its own pinned copy)` });
      continue;
    }
    if (!v) throw new Error(`input ${portName} has no value`);
    let x = v.json ?? JSON.parse(readFileSync(v.path!, 'utf8'));
    if (map.column) {
      const col = map.column.startsWith('@') ? String(stepParams[map.column.slice(1)]) : map.column;
      x = (x as Record<string, unknown>[]).map((r) => r[col] ?? null);
    } else if (map.pick) {
      x = (x as Record<string, unknown>[]).map((r) => Object.fromEntries(map.pick!.map((k) => [k, r[k] ?? null])));
    }
    params[map.param] = x;
  }
  const res = await nodeCall({ node, skill: call.skill, geocards: [call.id], params, requestId, raw: true }, card, ev, signal);
  mkdirSync(outDir, { recursive: true });
  const outputs: Record<string, Value> = {};
  for (const [portName, path] of Object.entries(call.out ?? { result: '.' })) {
    const json = dig(res.raw, path);
    const file = `${outDir}/${portName}.json`;
    writeFileSync(file, JSON.stringify(json));
    outputs[portName] = { path: file, kind: 'table', json, summary: summarize(json), table: tablePreview(json) };
  }
  checks.push({ name: 'node.executed', ok: true, detail: `${call.skill} on ${res.nodeId}; inputs checked against the node's JSON schema` });
  return { outputs, checks, nodeId: res.nodeId };
}

function summarize(x: unknown): string {
  if (Array.isArray(x)) {
    const first = x[0];
    return first && typeof first === 'object' ? `${x.length} rows (${Object.keys(first).slice(0, 8).join(', ')})` : `${x.length} values${typeof first === 'boolean' ? `, ${x.filter(Boolean).length} true` : ''}`;
  }
  if (x && typeof x === 'object') {
    return Object.entries(x)
      .filter(([, v]) => v === null || typeof v !== 'object')
      .slice(0, 8)
      .map(([k, v]) => `${k}=${typeof v === 'number' && !Number.isInteger(v) ? v.toPrecision(4) : v}`)
      .join(' · ');
  }
  return String(x);
}

function tablePreview(x: unknown): { columns: string[]; rows: unknown[][] } | undefined {
  if (Array.isArray(x) && x.length && typeof x[0] === 'object' && x[0]) {
    const columns = Object.keys(x[0] as object).slice(0, 10);
    return { columns, rows: x.slice(0, 40).map((r) => columns.map((c) => (r as Record<string, unknown>)[c] ?? null)) };
  }
  if (Array.isArray(x)) return { columns: ['i', 'value'], rows: x.slice(0, 40).map((v, i) => [i, v]) };
  if (x && typeof x === 'object') {
    const rows = Object.entries(x).filter(([, v]) => v === null || typeof v !== 'object').map(([k, v]) => [k, v]);
    for (const [k, v] of Object.entries(x)) if (Array.isArray(v)) rows.push([k, `${v.length} items`]);
    return { columns: ['field', 'value'], rows };
  }
  return undefined;
}

function output(nodeId: string, runId: string, stepId: string, port: string, v: SkillValue): Evidence['outputs'][string] {
  const raster = v.preview?.raster;
  return {
    table: asTable(v.table),
    chart: v.chart as never,
    uri: `geonode://${nodeId}/runs/${runId}/${stepId}/${port}`,
    summary: v.summary ?? '',
    geojson: v.preview?.geojson ? slimPreview(v.preview.geojson) : undefined,
    file: fileUrl(v.path),
    raster: raster ? { url: fileUrl(raster.png)!, coordinates: raster.coordinates } : undefined,
    style: v.style,
    total: v.total,
  } as Evidence['outputs'][string];
}

function caveats(plan: Plan): string[] {
  const m = sourceManifest();
  const used = new Set(plan.steps.flatMap((s) => Object.values(s.inputs)).filter((r) => r.startsWith('card:')).map((r) => cardIdOf(r)!));
  const out: string[] = [];
  if (used.has('gc:data/s1-flood-mask') && m.layers?.flood) out.push(`Flood layer: ${m.layers.flood.method}. ${m.layers.flood.caveat}`);
  if (used.has('gc:data/worldpop-2020')) out.push('Population: WorldPop 2020 constrained estimates (modelled, not a census count; 2020 population).');
  if (used.has('gc:data/osm-bus-stops')) out.push(`Bus stops and streets: OpenStreetMap as of ${m.layers?.osm?.bus_stops?.osm_timestamp?.slice(0, 10) ?? 'fetch date'}; completeness varies.`);
  if (used.has('gc:data/admin-districts')) out.push('Districts are clipped to the study area; totals cover only the part inside it.');
  // Any other data card speaks for itself: its published applicability note, with source and licence.
  const known = new Set(['gc:data/s1-flood-mask', 'gc:data/worldpop-2020', 'gc:data/osm-bus-stops', 'gc:data/admin-districts']);
  for (const id of used) {
    const c = getCard(id);
    if (!c || known.has(id) || c.type !== 'data') continue;
    const note = c.verifiable?.applicability?.en;
    out.push(`${c.discoverable.name.en}${note ? `: ${note.replace(/\.?$/, '.')}` : '.'} Licence ${c.discoverable.license}.`);
  }
  return out;
}

/**
 * Values outside the physical range of their concept (see shared/plausibility.ts) on vector outputs:
 * a failed check, not a silent map. Raster outputs are checked by the node's own statistics.
 */
function plausibility(card: GeoCard, outputs: Record<string, SkillValue>, label?: string, inputs?: Record<string, Value>): Evidence['checks'] {
  const out: Evidence['checks'] = [];
  for (const [port, v] of Object.entries(outputs)) {
    const p = card.invocable?.outputs.find((o) => o.name === port);
    // Operators that pass their input's meaning through (zonal mean of temperature …) are checked against that meaning.
    const src = p?.inherit?.semantic ? inputs?.[p.inherit.semantic] : undefined;
    const unit = p?.unit ?? (typeof v.unit === 'string' ? v.unit : undefined) ?? (typeof src?.unit === 'string' ? src.unit : undefined);
    const range = plausibleRange(p?.semantic ?? src?.semantic, unit);
    if (!range || !p || p.kind !== 'vector') continue;
    const vals = numericValues(v);
    if (!vals.length) continue;
    const { bad, examples } = outOfRange(vals, range);
    const span = `${range.min ?? '−∞'} … ${range.max ?? '∞'}`;
    out.push({
      name: 'range.plausible',
      ok: bad === 0,
      detail: bad === 0
        ? `${label ?? port}: ${vals.length} values within ${span} (${range.why})`
        : `${label ?? port}: ${bad} of ${vals.length} values outside ${span} (${range.why}), e.g. ${examples.join(', ')}: likely a unit, no-data or join error`,
    });
  }
  return out;
}
function numericValues(v: SkillValue): number[] {
  let gj = v.preview?.geojson as { features?: { properties?: Record<string, unknown> }[] } | undefined;
  if (!gj?.features && typeof v.path === 'string' && /\.(geo)?json$/.test(v.path) && existsSync(v.path) && statSync(v.path).size < 40e6) {
    try { gj = JSON.parse(readFileSync(v.path, 'utf8')); } catch { return []; }
  }
  return (gj?.features ?? []).map((f) => f.properties?.value).filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
}

function autoAcceptance(task: TaskSpec, run: Run): Record<string, boolean> {
  const res: Record<string, boolean> = {};
  const produced = new Set(run.evidence.flatMap((e) => Object.keys(e.outputs).map((p) => `${e.cardId}.${p}`)));
  const checks = run.evidence.flatMap((e) => e.checks);
  for (const c of task.acceptance) {
    const [kind, arg] = (c.check ?? '').split(':');
    if (kind === 'output') res[c.id] = [...produced].some((p) => (arg === 'cartography.map' ? p.includes('choropleth') : arg === 'cartography.image' ? p.includes('raster-map') : arg === 'cartography.features' ? p.includes('feature-map') : arg === 'report.uncertainty' ? p.includes('uncertainty') : false))
      // Any other result named by its meaning (a water extent, a class raster): a step that succeeded made it.
      || run.evidence.some((e) => e.status === 'ok' && (getCard(e.cardId)?.invocable?.outputs ?? []).some((o) => o.semantic === arg && !!e.outputs[o.name]));
    else if (kind === 'semantic') res[c.id] = run.evidence.some((e) => getCard(e.cardId)?.composable?.outputSemantics === arg);
    else if (kind === 'ratio.bounded') res[c.id] = checks.some((x) => x.name === 'ratio.bounded') && checks.every((x) => x.name !== 'ratio.bounded' || x.ok);
    else if (kind === 'valueKind') res[c.id] = checks.some((x) => x.name === 'mass.conserved' && x.ok);
    else if (kind === 'read') res[c.id] = checks.some((x) => x.name.startsWith('read:')) && checks.every((x) => !x.name.startsWith('read:') || x.ok);
    else if (kind === 'checks') res[c.id] = checks.some((x) => x.name === arg) && checks.every((x) => x.name !== arg || x.ok);
    else if (kind === 'temporal.overlap') res[c.id] = !checks.some((x) => x.name === 'warning:TEMPORAL_MISMATCH' && x.detail?.includes('flood'));
    else res[c.id] = false;
  }
  return res;
}
