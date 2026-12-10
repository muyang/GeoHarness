import type { Plan, Run, TaskSpec } from '../shared/schema/index.ts';
import { executePlan, type Progress } from './executor.ts';
import { newId, save, state } from './store.ts';
import { bus } from './events.ts';
import { limitsOf } from './plans.ts';

/**
 * Background runs. A job runs one or more (plan, task) items, so long OGE or GGPG work doesn't hold an HTTP request
 * open. Items run a few at a time (GH_JOB_PARALLEL, default 3); node and source limits are shared by all of them,
 * and items of a sweep share most steps, so the step cache makes later items cheap.
 *
 * Jobs are saved in the store. A job that was running when the server stopped comes back as "interrupted";
 * resuming it re-runs the items that did not succeed, reusing every finished step from the step cache.
 */
export interface JobItem { label: string; plan: Plan; task: TaskSpec }
export type ItemStatus = Run['status'] | 'interrupted';
export interface Job {
  id: string;
  kind: 'run' | 'sweep' | 'compound' | 'rerun';
  status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';
  userId: string; projectId: string;
  items: { label: string; taskId: string; planId: string; steps: number; runId?: string; status?: ItemStatus; done: number; current?: string; cached: number; running?: string[]; /** Long calls running as jobs on nodes: step → seconds so far and node. */ waiting?: Record<string, { s: number; node: string }> }[];
  createdAt: string; finishedAt?: string;
  /** Sweep: which value varied. */
  vary?: string;
  /** Interrupted or failed job this one resumes; and the job that resumed this one. */
  resumeOf?: string; resumedBy?: string;
  error?: string;
}
interface Saved { job: Job; payload?: JobItem[]; meta?: Meta }
interface Meta { userId: string; projectId: string; vary?: string; cache?: boolean; rerunOf?: string; resumeOf?: string }

const jobs = new Map<string, Job>();
/** What a job needs to run again: kept until all its items succeed. */
const payloads = new Map<string, { items: JobItem[]; meta: Meta }>();
const aborts = new Map<string, AbortController>();
const MAX_KEPT = 200;
const PARALLEL = Math.max(1, Number(process.env.GH_JOB_PARALLEL ?? 3));

/** Jobs this start found unfinished; they are picked up again below (see `pickUp`). */
const cutOff: string[] = [];
// Jobs from before a restart: whatever was running did not finish.
const st = state as typeof state & { jobs?: Saved[] };
for (const s of st.jobs ?? []) {
  const j = s.job;
  if (j.status === 'running' || j.status === 'queued') {
    cutOff.push(j.id);
    j.status = 'interrupted';
    j.finishedAt = new Date().toISOString();
    for (const it of j.items) if (!it.status || it.status === 'running') { it.status = 'interrupted'; it.current = undefined; it.running = undefined; }
  }
  jobs.set(j.id, j);
  if (s.payload && s.meta) payloads.set(j.id, { items: s.payload, meta: s.meta });
}

function persist() {
  const kept = [...jobs.values()].slice(-MAX_KEPT);
  st.jobs = kept.map((job) => {
    const p = payloads.get(job.id);
    return p ? { job, payload: p.items, meta: p.meta } : { job };
  });
  save();
}

export const getJob = (id: string) => jobs.get(id);
/** Jobs of an account that are queued or running (its plan allows a number at once). */
export const runningJobs = (userId: string) => [...jobs.values()].filter((j) => j.userId === userId && (j.status === 'running' || j.status === 'queued')).length;
export const listJobs = (projectId: string) => [...jobs.values()].filter((j) => j.projectId === projectId).slice(-30).reverse();
/** Whether a job can be resumed: it stopped before all its items succeeded, and was not resumed already. */
export const resumable = (j: Job) => ['interrupted', 'failed', 'cancelled'].includes(j.status) && !j.resumedBy && payloads.has(j.id) && j.items.some((x) => x.status !== 'succeeded');

export function startJob(kind: Job['kind'], items: JobItem[], meta: Meta): Job {
  const job: Job = {
    id: newId('job'), kind, status: 'queued', userId: meta.userId, projectId: meta.projectId, vary: meta.vary,
    items: items.map((i) => ({ label: i.label, taskId: i.task.id, planId: i.plan.id, steps: i.plan.steps.length, done: 0, cached: 0 })),
    createdAt: new Date().toISOString(),
    ...(meta.resumeOf ? { resumeOf: meta.resumeOf } : {}),
  };
  jobs.set(job.id, job);
  while (jobs.size > MAX_KEPT) { const k = jobs.keys().next().value!; jobs.delete(k); payloads.delete(k); }
  payloads.set(job.id, { items, meta });
  const ctl = new AbortController();
  aborts.set(job.id, ctl);
  persist();
  const emit = (kind: string, slot?: Job['items'][number]) => { try { bus.emit('job', job, kind, slot); } catch { /* listeners never break a job */ } };
  emit('start');
  // Items at once: the server's limit and the account's plan, whichever is smaller.
  const owner = state.users.find((u) => u.id === meta.userId);
  const parallel = Math.min(PARALLEL, owner ? limitsOf(owner).parallelItems : PARALLEL);
  void (async () => {
    job.status = 'running';
    try {
      let next = 0;
      const worker = async () => {
        for (let i = next++; i < items.length; i = next++) {
          const it = items[i], slot = job.items[i];
          if (ctl.signal.aborted) { slot.status = 'cancelled'; continue; }
          slot.status = 'running';
          const onProgress = (p: Progress) => {
            slot.runId = p.runId; slot.done = p.done; slot.steps = p.total;
            if (p.phase === 'step' && p.stepId) {
              const now = new Set(slot.running ?? []);
              if (p.status) now.delete(p.stepId); else now.add(p.stepId);
              slot.running = [...now];
              slot.current = slot.running[0];
              if (p.status && slot.waiting) { delete slot.waiting[p.stepId]; if (!Object.keys(slot.waiting).length) slot.waiting = undefined; }
            }
            if (p.phase === 'wait' && p.stepId) slot.waiting = { ...slot.waiting, [p.stepId]: { s: Math.round(p.elapsedS ?? 0), node: p.node ?? '' } };
            if (p.cached) slot.cached++;
          };
          const run = await executePlan(it.plan, it.task, { userId: meta.userId, projectId: meta.projectId }, {
            onProgress, signal: ctl.signal, cache: meta.cache,
            batch: items.length > 1 ? job.id : undefined, label: items.length > 1 ? it.label : undefined, rerunOf: meta.rerunOf, resumeOf: meta.resumeOf,
          });
          slot.runId = run.id; slot.status = run.status; slot.done = run.evidence.filter((e) => e.status !== 'skipped').length; slot.current = undefined; slot.running = undefined; slot.waiting = undefined;
          persist();
          emit('item', slot);
        }
      };
      await Promise.all(Array.from({ length: Math.min(parallel, items.length) }, worker));
      job.status = ctl.signal.aborted ? 'cancelled' : job.items.every((x) => x.status === 'succeeded') ? 'done' : 'failed';
    } catch (e) {
      job.status = 'failed';
      job.error = (e as Error).message;
    } finally {
      job.finishedAt = new Date().toISOString();
      aborts.delete(job.id);
      if (job.status === 'done') payloads.delete(job.id);
      persist();
      emit('end');
    }
  })();
  return job;
}

export function cancelJob(id: string): boolean {
  const c = aborts.get(id);
  if (!c) return false;
  c.abort();
  return true;
}

/**
 * Run again the items of a stopped job that did not succeed. Finished steps come from the step cache (always on
 * for a resume), so only what failed, was skipped or never started does work.
 */
export function resumeJob(id: string, by: { userId: string }): Job {
  const old = jobs.get(id);
  if (!old) throw new Error('unknown job');
  if (!resumable(old)) throw new Error(old.resumedBy ? `already resumed as ${old.resumedBy}` : old.items.every((x) => x.status === 'succeeded') ? 'every item succeeded; nothing to resume' : 'this job cannot be resumed (it is still running, or its plans were not kept)');
  const p = payloads.get(id)!;
  const todo = p.items.filter((_, i) => old.items[i].status !== 'succeeded');
  const job = startJob(old.kind, todo, { ...p.meta, userId: by.userId, cache: true, resumeOf: old.id });
  old.resumedBy = job.id;
  payloads.delete(old.id);
  persist();
  return job;
}

/** Sweep variables a user can vary without re-planning. */
export function sweepItems(plan: Plan, task: TaskSpec, vary: string, values: (string | number)[]): JobItem[] {
  const out: JobItem[] = [];
  for (const v of values.slice(0, 40)) {
    let t = structuredClone(task);
    let p = structuredClone(plan);
    if (vary === 'year') {
      const y = Number(v);
      if (!Number.isInteger(y) || y < 1900 || y > 2100) throw new Error(`year ${v} is not a year`);
      t = { ...t, id: `${task.id}.y${y}`, time: { value: { start: `${y}-01-01`, end: `${y}-12-31` }, status: 'explicit', source: 'user', blocking: false } };
    } else if (vary.startsWith('param:')) {
      const [stepId, name] = vary.slice(6).split('.');
      const s = p.steps.find((x) => x.id === stepId);
      if (!s || !name) throw new Error(`no step ${stepId} for ${vary}`);
      s.params = { ...s.params, [name]: typeof s.params[name] === 'number' ? Number(v) : v };
      t = { ...t, id: `${task.id}.${hashLabel(String(v))}` };
    } else throw new Error(`cannot vary ${vary}; use "year" or "param:<step>.<name>"`);
    p = { ...p, id: `${plan.id}.${hashLabel(`${vary}=${v}`)}` };
    out.push({ label: `${vary.replace(/^param:/, '')}=${v}`, plan: p, task: t });
  }
  return out;
}
const hashLabel = (s: string) => s.replace(/[^A-Za-z0-9]+/g, '').slice(0, 16) || 'v';

/**
 * A restart must not cost anyone their run: jobs that were cut off continue by themselves, as the resume the person
 * could have pressed (finished steps come from the step cache). A job cut off for the third time in a row is left for
 * its owner to resume, so that a job that brings the server down cannot do so forever.
 * Called once the catalogue is loaded and before the server answers, so no client sees the gap.
 */
export function pickUp() {
  for (const id of cutOff) {
    const j = jobs.get(id);
    if (!j || !resumable(j)) continue;
    let chain = 0;
    for (let k: Job | undefined = j; k?.resumeOf; k = jobs.get(k.resumeOf)) chain += 1;
    if (chain >= 2) continue;
    try { resumeJob(id, { userId: j.userId }); } catch { /* left as interrupted: its owner can still resume it */ }
  }
  cutOff.length = 0;
}
