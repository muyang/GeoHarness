import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cardIdOf } from '../shared/ref.ts';
import type { Plan, Run, TaskSpec } from '../shared/schema/index.ts';
import { validatePlan } from '../shared/validator/contract.ts';
import { bus } from './events.ts';
import { getJob, startJob, sweepItems, type Job } from './jobs.ts';
import { MERGES_DIR } from './paths.ts';
import { getPlace } from './peers.ts';
import { buildReport, nodeKind, reportMarkdown, resultGeojson, type Report } from './report.ts';
import { validationContext } from './retrieval.ts';
import { bindingTarget, geonexus, PRIVATE_NODES, COMMUNITY_NODES } from './sdk/geonexus.ts';
import { getCard, newId, save, state, type User } from './store.ts';
import { placeArea } from './planner/taskparse.ts';
import { contentHooks, deliver, projectWorkspace, workspaces, type Workspace } from './workspaces.ts';

/**
 * Shared tasks (the project's task board). One user with one task needs none of this: the chat session is enough.
 * One user with many tasks, or many users with one or many, get a board:
 *
 *  - a task holds its question (TaskSpec) and plan, with versions: an edit made from an older version is merged by
 *    step (three-way, conflicts reported, never silently overwritten);
 *  - a task is split into parts (by year, by place, by a parameter, or by hand); members claim parts, or are assigned;
 *  - the task's coordinator ("master") node is where merged results and reports are kept — GeoHarness itself, or a
 *    workspace of the project; each part may name its worker ("slave") nodes: the only nodes its steps may run on
 *    (e.g. platform nodes and the claimant's own computer, never a third party, for sensitive work);
 *  - parts run as jobs (the account's plan limits apply); progress comes from the jobs, node events from the leases;
 *  - accepted parts are merged into versions v1, v2, … (a time series when split by year; a union by zone otherwise,
 *    where two parts that disagree on a zone are a conflict to resolve), each with a report crediting every node.
 *  - members talk in the task's thread; GeoHarness posts claims, runs, merges and node events there.
 */
export type BoardStatus = 'open' | 'claimed' | 'running' | 'review' | 'done' | 'blocked' | 'cancelled';
export interface PlanVersion { v: number; planId: string; by: string; at: string; note?: string; base?: number; conflicts?: string[] }
export interface MergeVersion {
  v: number; at: string; by: string; mode: 'series' | 'union';
  parts: { taskId: string; runId: string; label: string }[];
  zones: number; changed?: number; runId: string;
  conflicts: { zone: string; name: string; values: { taskId: string; label: string; value: number }[]; chosen: string }[];
}
export interface BoardTask {
  id: string; projectId: string; parentId?: string;
  title: string; brief?: string; createdBy: string; createdAt: string; updatedAt: string;
  status: BoardStatus; assignee?: string; claimedAt?: string; dependsOn?: string[];
  taskId?: string; versions: PlanVersion[];
  split?: { by: 'year' | 'place' | 'param' | 'manual'; value: string; vary?: string };
  coordinator?: string; workers?: string[];
  runs: { jobId?: string; runId?: string; by: string; at: string; status: string }[];
  acceptedRunId?: string;
  merges?: MergeVersion[];
}
export interface BoardEvent { id: string; projectId: string; taskId: string; at: string; by: { kind: 'user' | 'node' | 'system'; id: string; name: string }; kind: 'note' | 'claim' | 'status' | 'run' | 'merge' | 'node' | 'version' | 'split'; text: string }

const st = state as typeof state & { board?: BoardTask[]; boardLog?: BoardEvent[] };
export const board = (): BoardTask[] => (st.board ??= []);
const log = (): BoardEvent[] => (st.boardLog ??= []);
export const getBoardTask = (id: string) => board().find((t) => t.id === id);
const children = (t: BoardTask) => board().filter((x) => x.parentId === t.id);
const userName = (id?: string) => state.users.find((u) => u.id === id)?.name ?? id ?? '?';
export const headPlan = (t: BoardTask): Plan | undefined => { const v = t.versions.at(-1); return v ? state.plans.find((p) => p.id === v.planId) : undefined; };
export const taskOf = (t: BoardTask): TaskSpec | undefined => state.tasks.find((x) => x.id === t.taskId);
const httpErr = (status: number, message: string) => Object.assign(new Error(message), { status });

export function post(t: BoardTask, by: BoardEvent['by'], kind: BoardEvent['kind'], text: string) {
  const e: BoardEvent = { id: newId('ev'), projectId: t.projectId, taskId: t.parentId ?? t.id, at: new Date().toISOString(), by, kind, text: text.slice(0, 2000) };
  log().push(e);
  if (log().length > 5000) st.boardLog = log().slice(-4000);
  save();
  bus.emit('board', e);
  return e;
}
const asUser = (u: User): BoardEvent['by'] => ({ kind: 'user', id: u.id, name: u.name });
const SYSTEM: BoardEvent['by'] = { kind: 'system', id: 'geoharness', name: 'GeoHarness' };

/**
 * Keep the task and the plan a board task points at. A plan edited after planning still carries the planner's id:
 * it is stored as a plan of its own, never swapped for the one first saved under that id (the team would run a plan
 * nobody shared).
 */
function remember(task: TaskSpec, plan: Plan): Plan {
  if (!state.tasks.some((t) => t.id === task.id)) state.tasks.push(task);
  const had = state.plans.find((p) => p.id === plan.id);
  if (!had) { state.plans.push(plan); return plan; }
  if (JSON.stringify(had) === JSON.stringify(plan)) return had;
  const copy = { ...plan, id: `${plan.id}.e${newId('x').slice(-6)}` };
  state.plans.push(copy);
  return copy;
}

export function createTask(u: User, projectId: string, body: { title?: string; brief?: string; task?: TaskSpec; plan?: Plan; parentId?: string; dependsOn?: string[]; coordinator?: string }): BoardTask {
  const title = String(body.title ?? '').trim().slice(0, 140) || String(body.task?.utterance || body.task?.goal.value || '').slice(0, 140);
  if (!title) throw httpErr(400, 'a title is required');
  const parent = body.parentId ? getBoardTask(body.parentId) : undefined;
  if (body.parentId && parent?.projectId !== projectId) throw httpErr(404, 'unknown parent task');
  const now = new Date().toISOString();
  const t: BoardTask = { id: newId('bt'), projectId, title, brief: body.brief?.slice(0, 2000), createdBy: u.id, createdAt: now, updatedAt: now, status: 'open', versions: [], runs: [], ...(parent ? { parentId: parent.id } : {}) };
  if (body.task && body.plan) {
    const kept = remember(body.task, body.plan);
    t.taskId = body.task.id;
    t.versions.push({ v: 1, planId: kept.id, by: u.id, at: now, note: 'created' });
  } else if (parent?.taskId) {
    t.taskId = parent.taskId;
    if (parent.versions.length) t.versions.push({ v: 1, planId: parent.versions.at(-1)!.planId, by: u.id, at: now, note: `from ${parent.title}` });
  }
  if (body.dependsOn?.length) t.dependsOn = body.dependsOn.filter((id) => getBoardTask(id)?.projectId === projectId);
  if (body.coordinator) t.coordinator = checkNode(projectId, body.coordinator, u);
  if (t.dependsOn?.some((id) => getBoardTask(id)?.status !== 'done')) t.status = 'blocked';
  board().push(t);
  post(t, asUser(u), 'status', parent ? `added the part "${t.title}"` : `created the task "${t.title}"`);
  return t;
}

/** Split a task into parts: one per year, place or parameter value (each with its own task and plan), or by hand. */
export async function splitTask(u: User, t: BoardTask, body: { by: 'year' | 'place' | 'param' | 'manual'; values: (string | number)[]; vary?: string }): Promise<BoardTask[]> {
  const values = (body.values ?? []).map((v) => String(v).trim()).filter(Boolean).slice(0, 40);
  if (!values.length) throw httpErr(400, 'give the values to split by');
  const task = taskOf(t), plan = headPlan(t);
  if (body.by !== 'manual' && (!task || !plan)) throw httpErr(409, 'this task has no plan yet: add one from the workbench (Share to board) before splitting by value');
  const made: BoardTask[] = [];
  const now = new Date().toISOString();
  for (const value of values) {
    let pt: TaskSpec | undefined, pp: Plan | undefined, label = value;
    if (body.by === 'year' || body.by === 'param') {
      const vary = body.by === 'year' ? 'year' : String(body.vary ?? '');
      if (body.by === 'param' && !vary.startsWith('param:')) throw httpErr(400, 'vary must be "param:<step>.<name>"');
      try { [{ task: pt, plan: pp }] = sweepItems(plan!, task!, vary, [body.by === 'year' ? Number(value) : value]); } catch (e) { throw httpErr(400, (e as Error).message); }
    } else if (body.by === 'place') {
      // A bare ISO3 code is a country (what a task's scope suggests for "one part per country").
      const p = await getPlace(/^[A-Za-z]{3}$/.test(value) ? `iso:${value.toUpperCase()}` : value).catch(() => null);
      if (!p) throw httpErr(400, `no place "${value}" in the gazetteer (use a key such as adm:CHN:2:… or iso:KEN)`);
      label = p.name_en;
      // The part's area is the place itself (its key, so data nodes filter zones to it, not only to its box).
      pt = { ...structuredClone(task!), id: `${task!.id}.${value.replace(/[^A-Za-z0-9]+/g, '').slice(0, 16)}`, area: placeArea(p, task!.lang) };
      pp = { ...structuredClone(plan!), id: `${plan!.id}.${value.replace(/[^A-Za-z0-9]+/g, '').slice(0, 16)}` };
    } else if (task && plan) { pt = task; pp = plan; }
    if (pt && pp) pp = remember(pt, pp);
    const c: BoardTask = {
      id: newId('bt'), projectId: t.projectId, parentId: t.id, title: `${t.title} · ${label}`, createdBy: u.id, createdAt: now, updatedAt: now, status: 'open',
      ...(pt ? { taskId: pt.id } : {}), versions: pp ? [{ v: 1, planId: pp.id, by: u.id, at: now, note: `split by ${body.by}` }] : [],
      split: { by: body.by, value: label, ...(body.vary ? { vary: body.vary } : {}) }, runs: [], workers: t.workers ? [...t.workers] : undefined,
    };
    board().push(c);
    made.push(c);
  }
  t.updatedAt = now;
  post(t, asUser(u), 'split', `split into ${made.length} part${made.length > 1 ? 's' : ''} by ${body.by}: ${made.map((c) => c.split!.value).join(', ')}`);
  return made;
}

export function claim(u: User, t: BoardTask, assignee: string | null, by: User) {
  if (t.status === 'done' || t.status === 'cancelled') throw httpErr(409, `this task is ${t.status}`);
  if (assignee && t.assignee && t.assignee !== assignee && by.id === assignee) throw httpErr(409, `already claimed by ${userName(t.assignee)}`);
  if (assignee && !state.projects.find((p) => p.id === t.projectId)?.members.some((m) => m.userId === assignee && m.role !== 'viewer')) throw httpErr(400, 'only editors of the project can take a task');
  t.assignee = assignee ?? undefined;
  t.claimedAt = assignee ? new Date().toISOString() : undefined;
  if (t.status === 'open' || t.status === 'claimed') t.status = assignee ? 'claimed' : 'open';
  t.updatedAt = new Date().toISOString();
  post(t, asUser(by), 'claim', assignee ? (assignee === by.id ? `claimed "${t.title}"` : `assigned "${t.title}" to ${userName(assignee)}`) : `released "${t.title}"`);
}

// ── Nodes: the coordinator and the workers ──────────────────────────────────────────────────────────────────────────
/** Nodes the project can name: GeoHarness, its workspaces' nodes (a local one only by its owner), and the network's nodes. */
export function nodeChoices(projectId: string, u: User) {
  const list: { id: string; kind: string; label: string; online: boolean; owner?: string }[] = [{ id: 'geoharness', kind: 'geoharness', label: 'GeoHarness', online: true }];
  const main = state.projects.find((p) => p.id === projectId)?.workspaceId;
  for (const w of workspaces().filter((x) => x.projectId === projectId)) {
    if (w.kind === 'cloud') list.push({ id: `cloud-${w.id.slice(3)}`, kind: 'cloud', label: `${w.name} (cloud)`, online: true, owner: userName(w.ownerId) });
    // Another member's own computer is not shown, unless it is the project's main workspace.
    else if (w.node && (w.ownerId === u.id || w.id === main)) list.push({ id: w.node.id, kind: 'local', label: `${w.name} (${userName(w.ownerId)}'s computer)`, online: !!w.node.online, owner: userName(w.ownerId) });
  }
  for (const n of geonexus.listNodes()) if (!n.disabled && !list.some((x) => x.id === n.id)) list.push({ id: n.id, kind: nodeKind(n.id), label: n.id + (n.org ? ` (${n.org})` : ''), online: n.status === 'online' });
  // Community GeoNodes: the admitted ones, and the member's own whatever their status.
  for (const [id, n] of COMMUNITY_NODES) if ((n.admitted || n.ownerId === u.id) && !list.some((x) => x.id === id)) list.push({ id, kind: 'third_party', label: `${id} (${userName(n.ownerId)})`, online: n.ok, owner: userName(n.ownerId) });
  return list;
}
function checkNode(projectId: string, id: string, u: User) {
  if (!nodeChoices(projectId, u).some((n) => n.id === id)) throw httpErr(400, `unknown node ${id} for this project`);
  return id;
}
export function setNodes(u: User, t: BoardTask, body: { coordinator?: string | null; workers?: string[] | null }) {
  if (body.coordinator !== undefined) {
    if (t.parentId) throw httpErr(400, 'the coordinator is set on the whole task, not on a part');
    const ws = body.coordinator ? workspaceOfNode(body.coordinator) : undefined;
    if (ws?.kind === 'local' && ws.ownerId !== u.id) throw httpErr(403, "a member's computer can coordinate only when its owner chooses it");
    t.coordinator = body.coordinator ? checkNode(t.projectId, body.coordinator, u) : undefined;
  }
  if (body.workers !== undefined) {
    const ws = (body.workers ?? []).map(workspaceOfNode).filter((w): w is Workspace => !!w && w.kind === 'local');
    if (ws.some((w) => w.ownerId !== u.id && w.ownerId !== t.assignee)) throw httpErr(403, "a member's computer can work on a part only for that member");
    t.workers = body.workers?.length ? body.workers.map((id) => checkNode(t.projectId, id, u)) : undefined;
  }
  t.updatedAt = new Date().toISOString();
  post(t, asUser(u), 'node', `${body.coordinator !== undefined ? `coordinator: ${t.coordinator ?? 'GeoHarness'}` : ''}${body.coordinator !== undefined && body.workers !== undefined ? '; ' : ''}${body.workers !== undefined ? `workers of "${t.title}": ${t.workers?.join(', ') ?? 'any node'}` : ''}`);
}
const workspaceOfNode = (id: string) => workspaces().find((w) => w.node?.id === id || `cloud-${w.id.slice(3)}` === id);
/** The nodes a plan's steps run on (and read data from). */
export function planNodes(plan: Plan): string[] {
  const ids = new Set<string>();
  for (const s of plan.steps) {
    for (const cid of [s.cardId, ...Object.values(s.inputs).filter((r) => r.startsWith('card:')).map((r) => cardIdOf(r)!)]) {
      const c = getCard(cid);
      const n = c && bindingTarget(c)?.node;
      ids.add(n ?? 'geoharness');
    }
  }
  return [...ids];
}
/** A part with workers may run only on them (GeoHarness itself, which reads uploads and coordinates, is always allowed). */
function checkWorkers(t: BoardTask, plan: Plan) {
  const allowed = t.workers ?? (t.parentId ? getBoardTask(t.parentId)?.workers : undefined);
  if (!allowed?.length) return;
  const outside = planNodes(plan).filter((n) => n !== 'geoharness' && !allowed.includes(n));
  if (outside.length) throw httpErr(409, `"${t.title}" may run on ${allowed.join(', ')} only, but its plan uses ${outside.join(', ')}: change the plan or the workers`);
}

// ── Running ─────────────────────────────────────────────────────────────────────────────────────────────────────────
export function runParts(u: User, t: BoardTask, opts: { cache?: boolean } = {}): Job {
  // Running the whole task runs the parts nobody claimed and the runner's own; a part claimed by someone else is theirs to run.
  const open = children(t).filter((c) => c.status !== 'done' && c.status !== 'cancelled' && c.status !== 'running');
  const parts = t.parentId || !children(t).length ? [t] : open.filter((c) => !c.assignee || c.assignee === u.id);
  if (!parts.length) throw httpErr(409, open.length ? `the open parts are claimed by ${[...new Set(open.map((c) => userName(c.assignee)))].join(', ')}` : 'every part is done or running');
  const items = [];
  for (const p of parts) {
    if (p.status === 'blocked') throw httpErr(409, `"${p.title}" waits for ${p.dependsOn?.map((id) => getBoardTask(id)?.title).join(', ')}`);
    const plan = headPlan(p), task = taskOf(p);
    if (!plan || !task) throw httpErr(409, `"${p.title}" has no plan`);
    if (p.assignee && p.assignee !== u.id) throw httpErr(403, `"${p.title}" is claimed by ${userName(p.assignee)}`);
    checkWorkers(p, plan);
    const r = validatePlan(plan, validationContext(task));
    if (!r.ok) throw httpErr(409, `"${p.title}": ${r.issues.filter((i) => i.severity === 'error').map((i) => i.message).join('; ')}`);
    items.push({ label: p.id, plan, task });
  }
  const job = startJob(items.length > 1 ? 'compound' : 'run', items, { userId: u.id, projectId: t.projectId, cache: opts.cache !== false });
  const now = new Date().toISOString();
  for (const p of parts) { p.runs.push({ jobId: job.id, by: u.id, at: now, status: 'running' }); p.status = 'running'; p.updatedAt = now; }
  post(t, asUser(u), 'run', parts.length > 1 ? `started ${parts.length} parts as job ${job.id}` : `started "${t.title}" (job ${job.id})`);
  return job;
}
// Jobs report back: each finished item updates its part.
bus.on('job', (job: Job, kind: string, slot?: Job['items'][number]) => {
  if (kind !== 'item' || !slot) return;
  const t = board().find((x) => x.runs.some((r) => r.jobId === job.id) && (job.items.length === 1 || slot.label === x.id));
  if (!t) return;
  const r = t.runs.find((x) => x.jobId === job.id)!;
  r.runId = slot.runId; r.status = slot.status ?? 'failed';
  const run = state.runs.find((x) => x.id === slot.runId);
  const ok = run?.evidence.filter((e) => e.status === 'ok').length ?? 0, all = run?.evidence.length ?? 0;
  t.status = slot.status === 'succeeded' ? 'review' : t.assignee ? 'claimed' : 'open';
  t.updatedAt = new Date().toISOString();
  const nodes = run ? [...new Set(run.evidence.map((e) => e.nodeId))].join(', ') : '';
  post(t, SYSTEM, 'run', `"${t.title}" ${slot.status === 'succeeded' ? 'finished' : slot.status ?? 'stopped'}: ${ok}/${all} steps ok on ${nodes || 'no node'} (run ${slot.runId ?? '?'})${slot.status === 'succeeded' ? ' — accept it to merge' : ''}`);
});
// Leases: a workspace node coming or going is told to the tasks it works for.
bus.on('node', (e: { nodeId: string; online: boolean; projectId: string }) => {
  for (const t of board().filter((x) => x.projectId === e.projectId && x.status !== 'done' && (x.coordinator === e.nodeId || x.workers?.includes(e.nodeId)))) {
    post(t, { kind: 'node', id: e.nodeId, name: e.nodeId }, 'node', `${e.nodeId} is ${e.online ? 'back online' : 'offline (no heartbeat for 90 s)'}${t.coordinator === e.nodeId ? ' — it coordinates this task' : ` — it works on "${t.title}"`}`);
  }
});

export function accept(u: User, t: BoardTask, runId: string) {
  const run = state.runs.find((r) => r.id === runId);
  if (!run || !t.runs.some((r) => r.runId === runId)) throw httpErr(404, 'that run is not one of this task\'s');
  if (run.status !== 'succeeded' && run.status !== 'accepted') throw httpErr(409, `the run ${run.status}`);
  t.acceptedRunId = runId;
  t.status = 'done';
  t.updatedAt = new Date().toISOString();
  post(t, asUser(u), 'status', `accepted run ${runId} for "${t.title}"`);
  // Tasks waiting for this one can start.
  for (const d of board().filter((x) => x.dependsOn?.includes(t.id) && x.status === 'blocked')) {
    if (d.dependsOn!.every((id) => getBoardTask(id)?.status === 'done')) { d.status = d.assignee ? 'claimed' : 'open'; post(d, SYSTEM, 'status', `"${d.title}" can start: what it waited for is done`); }
  }
}

// ── Plan versions: a three-way merge by step ────────────────────────────────────────────────────────────────────────
const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
/** Merge `mine` (edited from `base`) into `head`: steps changed on one side only are taken; changed on both, a conflict (head kept). */
export function merge3(base: Plan, head: Plan, mine: Plan): { plan: Plan; conflicts: string[]; taken: string[] } {
  const by = (p: Plan) => new Map(p.steps.map((s) => [s.id, s]));
  const B = by(base), H = by(head), M = by(mine);
  const ids = [...H.keys(), ...[...M.keys()].filter((k) => !H.has(k))];
  const steps: Plan['steps'] = [], conflicts: string[] = [], taken: string[] = [];
  for (const id of ids) {
    const b = B.get(id), h = H.get(id), m = M.get(id);
    let pick: Plan['steps'][number] | undefined;
    if (same(h, m)) pick = h;
    else if (same(b, h)) { pick = m; taken.push(id); }
    else if (same(b, m)) pick = h;
    else { pick = h ?? m; conflicts.push(id); }
    if (pick) steps.push(pick);
  }
  const field = <K extends keyof Plan>(k: K) => (same(base[k], head[k]) ? mine[k] : head[k]);
  return { plan: { ...head, steps, assumptions: field('assumptions'), groups: field('groups'), fallbacks: field('fallbacks') } as Plan, conflicts, taken };
}
export function savePlan(u: User, t: BoardTask, body: { plan: Plan; base?: number; note?: string }) {
  const head = t.versions.at(-1);
  const now = new Date().toISOString();
  let plan = body.plan, conflicts: string[] = [], note = body.note?.slice(0, 200);
  if (head && body.base && body.base < head.v) {
    const base = state.plans.find((p) => p.id === t.versions.find((v) => v.v === body.base)?.planId);
    const hp = state.plans.find((p) => p.id === head.planId);
    if (base && hp) {
      const m = merge3(base, hp, body.plan);
      plan = m.plan; conflicts = m.conflicts;
      note = `${note ? `${note}; ` : ''}merged from v${body.base} into v${head.v}: ${m.taken.length} step${m.taken.length === 1 ? '' : 's'} taken${conflicts.length ? `, ${conflicts.length} conflict${conflicts.length > 1 ? 's' : ''} (${conflicts.join(', ')}: v${head.v} kept)` : ''}`;
    }
  }
  plan = { ...plan, id: `${(head ? state.plans.find((p) => p.id === head.planId)?.id : plan.id)?.replace(/\.v\d+$/, '') ?? plan.id}.v${(head?.v ?? 0) + 1}` };
  if (!state.plans.some((p) => p.id === plan.id)) state.plans.push(plan);
  const v: PlanVersion = { v: (head?.v ?? 0) + 1, planId: plan.id, by: u.id, at: now, ...(note ? { note } : {}), ...(body.base ? { base: body.base } : {}), ...(conflicts.length ? { conflicts } : {}) };
  t.versions.push(v);
  t.updatedAt = now;
  const task = taskOf(t);
  const check = task ? validatePlan(plan, validationContext(task)) : null;
  post(t, asUser(u), 'version', `saved plan v${v.v} of "${t.title}"${note ? ` (${note})` : ''}${check && !check.ok ? ' — it does not validate yet' : ''}`);
  return { version: v, plan, conflicts, valid: check?.ok ?? null, issues: check?.issues.filter((i) => i.severity === 'error').map((i) => i.message) ?? [] };
}

// ── Merging results ─────────────────────────────────────────────────────────────────────────────────────────────────
type F = { type: 'Feature'; geometry: unknown; properties: Record<string, unknown> };
const zoneKey = (p: Record<string, unknown>) => String(p.id ?? p.zone_id ?? p.name_en ?? p.name ?? p.region ?? '?');
const zoneLabel = (p: Record<string, unknown>) => String(p.name_en ?? p.name ?? p.region ?? p.id ?? '?');
/** The run that stands for a part: the accepted one, else its latest that succeeded. */
function partRun(p: BoardTask): Run | undefined {
  const id = p.acceptedRunId ?? [...p.runs].reverse().find((r) => r.status === 'succeeded' || r.status === 'accepted')?.runId;
  return state.runs.find((r) => r.id === id);
}
export function mergeResults(u: User, t: BoardTask, body: { resolve?: Record<string, string>; include?: 'accepted' | 'latest' }): MergeVersion {
  if (t.parentId) throw httpErr(400, 'merge the whole task, not a part');
  const parts = children(t).length ? children(t) : [t];
  const usable = parts.map((p) => ({ p, run: body.include === 'latest' ? partRun(p) : (p.acceptedRunId ? state.runs.find((r) => r.id === p.acceptedRunId) : undefined) })).filter((x): x is { p: BoardTask; run: Run } => !!x.run);
  if (!usable.length) throw httpErr(409, body.include === 'latest' ? 'no part has a finished run yet' : 'no part is accepted yet: accept the runs to merge (or merge the latest runs)');
  const byPart = usable.map(({ p, run }) => {
    const g = resultGeojson(run);
    const feats = ((g?.geojson as { features?: F[] } | undefined)?.features ?? []).filter((f) => typeof f.properties?.value === 'number');
    return { p, run, label: p.split?.value ?? p.title, feats: new Map(feats.map((f) => [zoneKey(f.properties), f])) };
  });
  const series = byPart.length > 1 && byPart.every((x) => x.p.split && (x.p.split.by === 'year' || x.p.split.by === 'param'));
  const keys = [...new Set(byPart.flatMap((x) => [...x.feats.keys()]))];
  const prev = t.merges?.at(-1);
  const conflicts: MergeVersion['conflicts'] = [];
  const features: F[] = [];
  for (const k of keys) {
    const have = byPart.filter((x) => x.feats.has(k));
    if (series) {
      // Parts by year (or value) give each zone a series: the dashboard plays it on the time bar.
      const vals = byPart.map((x) => (x.feats.get(k)?.properties.value as number | undefined) ?? null);
      const last = have.at(-1)!.feats.get(k)!;
      features.push({ type: 'Feature', geometry: last.geometry, properties: { ...last.properties, value: vals.filter((v) => v !== null).at(-1) ?? null, series: vals, periods: byPart.map((x) => x.label), merged_from: have.map((x) => x.p.id) } });
      continue;
    }
    // Parts by place (or by hand) are joined; parts that disagree on a zone are a conflict to resolve.
    const values = have.map((x) => ({ taskId: x.p.id, label: x.label, value: x.feats.get(k)!.properties.value as number }));
    const differ = values.some((v) => Math.abs(v.value - values[0].value) > 1e-9 * Math.max(1, Math.abs(values[0].value)));
    let chosen = have[0].p.id;
    if (differ) {
      chosen = body.resolve?.[k] && values.some((v) => v.taskId === body.resolve![k]) ? body.resolve[k] : prev?.conflicts.find((c) => c.zone === k)?.chosen ?? chosen;
      conflicts.push({ zone: k, name: zoneLabel(have[0].feats.get(k)!.properties), values, chosen });
    }
    const f = have.find((x) => x.p.id === chosen)!.feats.get(k)!;
    features.push({ type: 'Feature', geometry: f.geometry, properties: { ...f.properties, merged_from: chosen, ...(differ ? { conflict: values.length } : {}) } });
  }
  // What changed since the previous version.
  let changed: number | undefined;
  if (prev) {
    const old = readMerge(t, prev.v);
    const before = new Map(((old as { features?: F[] } | null)?.features ?? []).map((f) => [zoneKey(f.properties), f.properties.value]));
    changed = features.filter((f) => !same(before.get(zoneKey(f.properties)), f.properties.value)).length;
  }
  const v = (prev?.v ?? 0) + 1;
  const fc = { type: 'FeatureCollection', features };
  mkdirSync(`${MERGES_DIR}/${t.id}`, { recursive: true });
  writeFileSync(`${MERGES_DIR}/${t.id}/v${v}.geojson`, JSON.stringify(fc));
  // The merged version is a run of its own, so it opens in the workbench like any result (map, story, time bar).
  const now = new Date().toISOString();
  const plan = headPlan(t) ?? headPlan(byPart[0].p);
  const run: Run = {
    id: newId('run'), taskId: t.taskId ?? byPart[0].run.taskId, planId: plan?.id ?? byPart[0].run.planId, status: 'succeeded', acceptance: {}, createdAt: now, userId: u.id, projectId: t.projectId, label: `${t.title} · merged v${v}`,
    evidence: [{ stepId: 'merge', cardId: 'gc:operator/merge-parts', version: String(v), nodeId: t.coordinator ?? 'geoharness', status: 'ok', startedAt: now, finishedAt: now, assumptions: [], simulated: false,
      checks: [{ name: 'merge', ok: true, detail: `${byPart.length} part${byPart.length > 1 ? 's' : ''} (${byPart.map((x) => `${x.label}: ${x.run.id}`).join('; ')}) → ${features.length} zones${series ? ', as a series' : ''}` }, ...(conflicts.length ? [{ name: 'warning:merge.conflicts', ok: true, detail: `${conflicts.length} zone${conflicts.length > 1 ? 's' : ''} differ between parts: ${conflicts.slice(0, 5).map((c) => c.name).join(', ')}` }] : [])],
      outputs: { zones: { uri: `merge://${t.id}/v${v}`, summary: `${features.length} zones merged from ${byPart.length} parts`, geojson: fc, file: `/api/board/${t.id}/merges/${v}` } } }],
  } as Run;
  state.runs.push(run);
  const m: MergeVersion = { v, at: now, by: u.id, mode: series ? 'series' : 'union', parts: byPart.map((x) => ({ taskId: x.p.id, runId: x.run.id, label: x.label })), zones: features.length, conflicts, ...(changed !== undefined ? { changed } : {}), runId: run.id };
  (t.merges ??= []).push(m);
  t.updatedAt = now;
  if (children(t).length && children(t).every((c) => c.status === 'done')) t.status = 'done';
  post(t, asUser(u), 'merge', `merged v${v}: ${features.length} zones from ${byPart.length} part${byPart.length > 1 ? 's' : ''}${series ? ' as a time series' : ''}${conflicts.length ? `, ${conflicts.length} conflict${conflicts.length > 1 ? 's' : ''} to check` : ''}${changed !== undefined ? `, ${changed} changed since v${v - 1}` : ''}`);
  // Kept by the coordinator: its workspace (or the project's main one) gets the merged file and the report.
  for (const ws of coordinatorWorkspaces(t, u)) {
    deliver(ws, `reports/${t.id}/v${v}.geojson`, { kind: 'merge', id: `${t.id}:${v}` });
    deliver(ws, `reports/${t.id}/v${v}.md`, { kind: 'board-report', id: `${t.id}:${v}` });
  }
  save();
  return m;
}
function coordinatorWorkspaces(t: BoardTask, u: User): Workspace[] {
  const c = t.coordinator ? workspaces().find((w) => w.node?.id === t.coordinator || `cloud-${w.id.slice(3)}` === t.coordinator) : undefined;
  if (c) return c.kind === 'local' && c.ownerId !== u.id && !PRIVATE_NODES.has(c.node?.id ?? '') ? [] : [c];
  const p = state.projects.find((x) => x.id === t.projectId);
  const main = p ? projectWorkspace(p) : undefined;
  return main && (main.kind === 'cloud' || main.ownerId === u.id) ? [main] : [];
}
export function readMerge(t: BoardTask, v: number): unknown | null {
  const f = `${MERGES_DIR}/${t.id}/v${v}.geojson`;
  return existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
}

/** The report of a task: every part's run (or a merged version's parts), with who did what and every node's share. */
export function boardReport(t: BoardTask, lang: string, v?: number): Report {
  const root = t.parentId ? getBoardTask(t.parentId)! : t;
  const merge = v ? root.merges?.find((m) => m.v === v) : root.merges?.at(-1);
  const parts = merge
    ? merge.parts.map((p) => ({ label: p.label, run: state.runs.find((r) => r.id === p.runId)!, by: state.runs.find((r) => r.id === p.runId)?.userId })).filter((x) => x.run)
    : (children(root).length ? children(root) : [root]).map((p) => ({ p, run: partRun(p) })).filter((x) => x.run).map((x) => ({ label: x.p.split?.value ?? x.p.title, run: x.run!, by: x.run!.userId }));
  if (!parts.length) throw httpErr(409, 'nothing has run yet');
  const claims: Record<string, string[]> = {};
  for (const c of children(root)) if (c.assignee) (claims[userName(c.assignee)] ??= []).push(c.split?.value ?? c.title);
  const r = buildReport(parts, { lang, title: root.title, claims, figures: true, ...(merge ? { merged: { version: merge.v, zones: merge.zones, conflicts: merge.conflicts.length, changed: merge.changed, note: merge.mode === 'series' ? (lang === 'zh-CN' ? '各子任务按时间合并为序列。' : 'Parts merged as a time series.') : undefined } } : {}) });
  if (merge) {
    const mergedRun = state.runs.find((x) => x.id === merge.runId);
    if (mergedRun) {
      const zones = (mergedRun.evidence[0]?.outputs.zones?.geojson as { features?: F[] } | undefined)?.features ?? [];
      const sorted = zones.filter((f) => typeof f.properties.value === 'number').sort((a, b) => (b.properties.value as number) - (a.properties.value as number));
      r.results.unshift({ label: lang === 'zh-CN' ? `合并 v${merge.v}` : `Merged v${merge.v}`, summary: [mergedRun.evidence[0].outputs.zones.summary], top: sorted.slice(0, 5).map((f) => ({ name: zoneLabel(f.properties), value: f.properties.value as number })), bottom: sorted.length > 5 ? sorted.slice(-3).map((f) => ({ name: zoneLabel(f.properties), value: f.properties.value as number })) : [], zones: sorted.length });
    }
  }
  return r;
}
contentHooks.merge = (id) => { const [tid, v] = id.split(':'); const t = getBoardTask(tid); const m = t && readMerge(t, Number(v)); return m ? JSON.stringify(m) : null; };
contentHooks['board-report'] = (id, lang) => { const [tid, v] = id.split(':'); const t = getBoardTask(tid); try { return t ? reportMarkdown(boardReport(t, lang, Number(v))) : null; } catch { return null; } };

// ── Views ───────────────────────────────────────────────────────────────────────────────────────────────────────────
function progressOf(t: BoardTask): { done: number; total: number; running?: string } {
  const r = t.runs.at(-1);
  if (t.status === 'done') return { done: 1, total: 1 };
  if (r?.jobId && t.status === 'running') {
    const j = getJob(r.jobId);
    const it = j?.items.find((x) => x.label === t.id) ?? (j?.items.length === 1 ? j.items[0] : undefined);
    if (it) return { done: it.done, total: Math.max(1, it.steps), running: it.running?.join(', ') };
  }
  return { done: 0, total: 1 };
}
export function view(t: BoardTask, viewer: User) {
  const kids = children(t);
  const own = progressOf(t);
  const parts = kids.map((c) => ({ ...c, assigneeName: c.assignee ? userName(c.assignee) : undefined, progress: progressOf(c), plan: headPlan(c) ? { id: headPlan(c)!.id, steps: headPlan(c)!.steps.length, nodes: planNodes(headPlan(c)!) } : null, lastRun: c.runs.at(-1) }));
  const frac = kids.length ? kids.reduce((s, c) => { const p = progressOf(c); return s + p.done / p.total; }, 0) / kids.length : own.done / own.total;
  return {
    ...t, assigneeName: t.assignee ? userName(t.assignee) : undefined, createdByName: userName(t.createdBy),
    progress: { ...own, fraction: Math.round(frac * 100) / 100, parts: kids.length, done: kids.length ? kids.filter((c) => c.status === 'done').length : own.done },
    plan: headPlan(t) ? { id: headPlan(t)!.id, steps: headPlan(t)!.steps.length, nodes: planNodes(headPlan(t)!) } : null,
    task: taskOf(t) ? { id: t.taskId, goal: taskOf(t)!.utterance || taskOf(t)!.goal.value, area: taskOf(t)!.area.value?.name ?? taskOf(t)!.area.value?.place ?? null } : null,
    versions: t.versions.map((v) => ({ ...v, byName: userName(v.by) })),
    merges: (t.merges ?? []).map((m) => ({ ...m, byName: userName(m.by) })),
    parts,
    mine: t.assignee === viewer.id || kids.some((c) => c.assignee === viewer.id),
  };
}
export function events(projectId: string, since?: string, taskId?: string) {
  return log().filter((e) => e.projectId === projectId && (!since || e.at > since) && (!taskId || e.taskId === taskId)).slice(-200);
}
export function boardOf(projectId: string, viewer: User) {
  return board().filter((t) => t.projectId === projectId && !t.parentId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).map((t) => view(t, viewer));
}
export const __test = { merge3 };
