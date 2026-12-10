/**
 * Runs a plan's steps as a dependency graph: every step whose inputs are ready starts, up to `parallel` at once.
 * A failed step does not stop the run; only the steps that need its outputs are skipped, so independent branches
 * finish (their results are cached and reported) and every failure is found in one run, not one per attempt.
 */
export type StepOutcome = 'ok' | 'failed' | 'skipped';

export interface DagStep { id: string; deps: string[] }

export interface DagHooks {
  run: (id: string) => Promise<StepOutcome>;
  /** A step that will not run: an input failed or was skipped (`because` names it), or the run was cancelled. */
  skip: (id: string, reason: { because?: string; cancelled?: boolean }) => void;
}

export async function runDag(steps: DagStep[], hooks: DagHooks, opts: { parallel?: number; signal?: AbortSignal } = {}): Promise<Map<string, StepOutcome>> {
  const parallel = Math.max(1, opts.parallel ?? 6);
  const outcome = new Map<string, StepOutcome>();
  const pending = steps.filter((s) => !outcome.has(s.id));
  const running = new Map<string, Promise<void>>();

  const settle = (id: string, o: StepOutcome) => outcome.set(id, o);
  for (;;) {
    if (opts.signal?.aborted) {
      for (const s of pending.splice(0)) { hooks.skip(s.id, { cancelled: true }); settle(s.id, 'skipped'); }
    }
    // Skip what can no longer run; start what is ready (in plan order, so equal work starts predictably).
    let changed = true;
    while (changed) {
      changed = false;
      for (const s of [...pending]) {
        const bad = s.deps.find((d) => outcome.get(d) === 'failed' || outcome.get(d) === 'skipped');
        if (bad) {
          pending.splice(pending.indexOf(s), 1);
          hooks.skip(s.id, { because: bad });
          settle(s.id, 'skipped');
          changed = true;
        }
      }
    }
    for (const s of [...pending]) {
      if (running.size >= parallel) break;
      if (!s.deps.every((d) => outcome.get(d) === 'ok')) continue;
      pending.splice(pending.indexOf(s), 1);
      const p: Promise<void> = hooks.run(s.id).then(
        (o) => { settle(s.id, o); },
        () => { settle(s.id, 'failed'); },
      ).finally(() => { running.delete(s.id); });
      running.set(s.id, p);
    }
    if (!running.size) {
      // Nothing running and nothing startable: either done, or deps that are not steps (a malformed graph).
      for (const s of pending.splice(0)) { hooks.skip(s.id, { because: s.deps.find((d) => !outcome.has(d)) }); settle(s.id, 'skipped'); }
      return outcome;
    }
    await Promise.race(running.values());
  }
}

/** Longest chain of step durations through the graph: what bounds the run's wall time. */
export function criticalPath(steps: DagStep[], ms: Map<string, number>): { path: string[]; ms: number } {
  const best = new Map<string, { ms: number; prev?: string }>();
  for (const s of steps) {
    const before = s.deps.map((d) => ({ d, b: best.get(d) })).filter((x) => x.b).sort((a, b) => b.b!.ms - a.b!.ms)[0];
    best.set(s.id, { ms: (before?.b!.ms ?? 0) + (ms.get(s.id) ?? 0), prev: before?.d });
  }
  const end = [...best].sort((a, b) => b[1].ms - a[1].ms)[0];
  if (!end) return { path: [], ms: 0 };
  const total = end[1].ms;
  const path: string[] = [];
  for (let id: string | undefined = end[0]; id; id = best.get(id)?.prev) path.unshift(id);
  return { path, ms: total };
}
