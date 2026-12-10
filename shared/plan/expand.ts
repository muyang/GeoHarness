import type { GeoCard, Issue, Plan, PlanFallback, PlanGroup, PlanStep } from '../schema/index.ts';
import { parsePeriod } from '../ref.ts';

/**
 * Plans are authored compactly and run flat.
 *
 * - **Loops** (`plan.groups`): a group's steps run once per value. Inside the body, `card:<id>@each` reads the data
 *   for the iteration's period and a parameter set to "$each" takes the iteration's value; refs between body steps
 *   stay within one iteration. From outside, `step:<id>.<port>[]` gathers the port of every iteration into a `many`
 *   input (`<input>#0`, `<input>#1`, …), and `step:<id>.<port>[i]` takes one iteration ([-1] = the last).
 * - **Workflow steps**: a step whose card is a workflow (a saved solution) is replaced by the workflow's own steps,
 *   ids prefixed with the step's id. The workflow's declared inputs feed its internal steps; its outputs are internal
 *   step outputs. Its loops and fallbacks come along.
 *
 * The validator checks the flat plan with the same contracts as any other (and maps its findings back to the authored
 * steps); the executor runs the flat plan, so iterations run in parallel under the usual limits.
 */
export interface Origin {
  /** The authored step this flat step comes from. */
  template: string;
  /** Loop iteration: group id, value, its index. */
  group?: string; value?: string; index?: number;
  /** Workflow step it was inlined from, and the step's id inside the workflow. */
  workflow?: { step: string; inner: string };
}

export interface Expanded { plan: Plan; origin: Map<string, Origin>; issues: Issue[] }

export interface ExpandCtx { getCard: (id: string, version?: string) => GeoCard | undefined }

/** Upper bound on the flat plan (iterations included): what one run may ask of the nodes. */
export const MAX_EXPANDED_STEPS = 150;

const GATHER = /^step:([A-Za-z0-9_-]+)\.([A-Za-z0-9_]+)\[(-?\d+)?\]$/;
const isWorkflow = (c?: GeoCard) => c?.type === 'workflow' && (c.workflow?.steps.length ?? 0) > 0;

/** Whether a plan uses loops, gathers or workflow steps (and so needs expanding before it runs). */
export function isCompact(plan: Plan, ctx?: ExpandCtx): boolean {
  if (plan.groups?.length) return true;
  return plan.steps.some((s) => Object.values(s.inputs).some((r) => GATHER.test(r) || r.endsWith('@each')) || (ctx && isWorkflow(ctx.getCard(s.cardId, s.version))));
}

/** "2015-03-01/2015-05-31" → "2015-03-01_2015-05-31": usable in a step id. */
export const iterLabel = (v: string | number) => String(v).replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40) || 'v';

export function expandPlan(plan: Plan, ctx: ExpandCtx): Expanded {
  const issues: Issue[] = [];
  const bad = (code: Issue['code'], message: string, stepId?: string, params: Issue['params'] = {}) =>
    issues.push({ severity: 'error', code, message, params, ...(stepId ? { stepId } : {}) });
  const origin = new Map<string, Origin>();
  let steps: PlanStep[] = plan.steps.map((s) => ({ ...s, inputs: { ...s.inputs }, params: { ...s.params } }));
  let groups: PlanGroup[] = (plan.groups ?? []).map((g) => ({ ...g, steps: [...g.steps] }));
  let fallbacks: PlanFallback[] = (plan.fallbacks ?? []).map((f) => ({ ...f }));
  for (const s of steps) origin.set(s.id, { template: s.id });

  // ── 1. Workflow steps → their own steps (nested workflows up to three deep) ──
  for (let depth = 0; depth < 3; depth++) {
    const wfs = steps.filter((s) => isWorkflow(ctx.getCard(s.cardId, s.version)));
    if (!wfs.length) break;
    for (const w of wfs) {
      const card = ctx.getCard(w.cardId, w.version)!;
      const body = card.workflow!;
      const pre = (id: string) => `${w.id}-${id}`;
      const innerIds = new Set(body.steps.map((x) => x.id));
      const reref = (r: string) => {
        const m = r.match(/^step:([A-Za-z0-9_-]+)\.(.+)$/);
        return m && innerIds.has(m[1]) ? `step:${pre(m[1])}.${m[2]}` : r;
      };
      const inner: PlanStep[] = body.steps.map((x) => ({
        id: pre(x.id), cardId: x.cardId, version: x.version, title: `${w.title ?? card.discoverable.name.en} · ${x.id}`,
        inputs: Object.fromEntries(Object.entries(x.inputs).map(([k, r]) => [k, reref(r)])), params: { ...x.params },
      }));
      // Exposed inputs feed internal ports; a required one left unconnected is reported on the workflow step.
      for (const inp of body.inputs) {
        const ref = w.inputs[inp.name];
        if (!ref) { bad('MISSING_INPUT', `Input "${inp.name}" of workflow step ${w.id} (${card.id}) is not connected.`, w.id, { port: inp.name }); continue; }
        for (const to of inp.to) {
          const [sid, port] = to.split('.');
          const t = inner.find((x) => x.id === pre(sid));
          if (!t || !port) { bad('WORKFLOW_INVALID', `Workflow ${card.id} routes input "${inp.name}" to ${to}, which it does not have.`, w.id); continue; }
          t.inputs[port] = ref;
        }
      }
      for (const k of Object.keys(w.inputs)) if (!body.inputs.some((i) => i.name === k)) bad('UNKNOWN_PORT', `Workflow ${card.id} has no input "${k}".`, w.id, { port: k, card: card.id });
      // Consumers of the workflow's outputs read the internal step that produces them.
      const consumed = new Set(body.steps.flatMap((x) => Object.values(x.inputs)).filter((r) => r.startsWith('step:')).map((r) => r.slice(5).split('.')[0]));
      const sink = [...body.steps].reverse().find((x) => !consumed.has(x.id));
      const outFor = (port: string): string | undefined => {
        const o = body.outputs.find((x) => x.name === port);
        if (o) return `${pre(o.from.split('.')[0])}.${o.from.split('.').slice(1).join('.')}`;
        return !body.outputs.length && sink ? `${pre(sink.id)}.${port}` : undefined;
      };
      for (const s of steps) {
        for (const [k, r] of Object.entries(s.inputs)) {
          const m = r.match(/^step:([A-Za-z0-9_-]+)\.([A-Za-z0-9_]+)(\[.*\])?$/);
          if (!m || m[1] !== w.id) continue;
          const to = outFor(m[2]);
          if (!to) bad('UNKNOWN_PORT', `Workflow ${card.id} has no output "${m[2]}".`, s.id, { port: m[2], card: card.id });
          else s.inputs[k] = `step:${to}${m[3] ?? ''}`;
        }
      }
      const wo = origin.get(w.id) ?? { template: w.id };
      for (const x of inner) origin.set(x.id, { ...wo, template: wo.template, workflow: wo.workflow ?? { step: w.id, inner: x.id.slice(w.id.length + 1) } });
      origin.delete(w.id);
      steps = steps.flatMap((s) => (s.id === w.id ? inner : [s]));
      // A loop that contained the workflow step now contains its steps; its own loops and fallbacks come along.
      groups = groups.map((g) => ({ ...g, steps: g.steps.flatMap((id) => (id === w.id ? inner.map((x) => x.id) : [id])) }));
      for (const g of body.groups ?? []) groups.push({ ...g, id: pre(g.id), steps: g.steps.map(pre) });
      for (const f of body.fallbacks ?? []) fallbacks.push({ ...f, step: pre(f.step), use: pre(f.use) });
      fallbacks = fallbacks.map((f) => (f.step === w.id ? { ...f, step: outFor('table')?.split('.')[0] ?? f.step } : f));
    }
  }

  // ── 2. Loops ──
  const byId = new Map(steps.map((s) => [s.id, s]));
  const groupOf = new Map<string, PlanGroup>();
  for (const g of groups) {
    for (const id of g.steps) {
      if (!byId.has(id)) bad('GROUP_INVALID', `Loop ${g.id} lists step ${id}, which the plan does not have.`, undefined, { group: g.id });
      else if (groupOf.has(id)) bad('GROUP_INVALID', `Step ${id} is in two loops (${groupOf.get(id)!.id}, ${g.id}); loops cannot share or nest steps.`, id, { group: g.id });
      else groupOf.set(id, g);
    }
    const labels = g.values.map(iterLabel);
    if (new Set(labels).size !== labels.length) bad('GROUP_INVALID', `Loop ${g.id} repeats a value.`, undefined, { group: g.id });
    if (g.over === 'period') for (const v of g.values) if (!parsePeriod(String(v))) bad('GROUP_INVALID', `Loop ${g.id}: "${v}" is not a period (a year, "latest", or YYYY-MM-DD/YYYY-MM-DD).`, undefined, { group: g.id, value: String(v) });
  }
  for (const f of fallbacks) for (const id of [f.step, f.use]) if (groupOf.has(id)) {
    bad('FALLBACK_INVALID', `Step ${id} is inside loop ${groupOf.get(id)!.id}; fallbacks are not allowed in a loop (every period of a series must come from one source).`, id);
  }
  // Refs into a loop from outside must say which iteration(s); refs inside never gather from their own loop.
  for (const s of steps) {
    const own = groupOf.get(s.id);
    for (const [k, r] of Object.entries(s.inputs)) {
      const m = r.match(/^step:([A-Za-z0-9_-]+)\.([A-Za-z0-9_]+)(\[(-?\d+)?\])?$/);
      if (r.endsWith('@each') && !own) bad('GROUP_INVALID', `Step ${s.id} reads ${r}, but "@each" only means something inside a loop.`, s.id, { input: k });
      if (!m) continue;
      const g = groupOf.get(m[1]);
      if (m[3] && !g) bad('GROUP_INVALID', `Step ${s.id} gathers ${r}, but step ${m[1]} is not in a loop.`, s.id, { input: k });
      if (g && g === own && m[3]) bad('GROUP_INVALID', `Step ${s.id} gathers from its own loop (${r}); gather from a step outside the loop.`, s.id, { input: k });
      if (g && g !== own && !m[3]) bad('GROUP_INVALID', `Step ${s.id} reads ${r} from loop ${g.id} without saying which iterations: use "[]" for all, or "[0]", "[-1]" for one.`, s.id, { input: k });
    }
    for (const [k, v] of Object.entries(s.params)) if (v === '$each' && !own) bad('GROUP_INVALID', `Step ${s.id} sets ${k} to "$each" outside a loop.`, s.id, { param: k });
  }
  if (issues.length) return { plan: { ...plan, steps, groups: undefined, fallbacks }, origin, issues };

  const flat: PlanStep[] = [];
  const out = (s: PlanStep) => flat.push(s);
  for (const s of steps) {
    const g = groupOf.get(s.id);
    if (g) {
      // Emit all iterations of a body step where it stood.
      g.values.forEach((v, i) => {
        const lab = iterLabel(v);
        const id = `${s.id}-${lab}`;
        if (byId.has(id)) bad('GROUP_INVALID', `Loop ${g.id} would create step ${id}, which the plan already has.`, s.id);
        out({
          ...s, id, title: `${s.title ?? s.id} · ${v}`,
          inputs: Object.fromEntries(Object.entries(s.inputs).map(([k, r]) => {
            const m = r.match(/^step:([A-Za-z0-9_-]+)\.(.+)$/);
            if (m && groupOf.get(m[1]) === g) return [k, `step:${m[1]}-${lab}.${m[2]}`];
            if (r.endsWith('@each')) return [k, `${r.slice(0, -'@each'.length)}@${v}`];
            return [k, r];
          })),
          params: Object.fromEntries(Object.entries(s.params).map(([k, p]) => [k, p === '$each' ? (g.over === 'param' && typeof v === 'number' ? v : String(v)) : p])),
        });
        origin.set(id, { ...(origin.get(s.id) ?? { template: s.id }), group: g.id, value: String(v), index: i });
      });
      origin.delete(s.id);
      continue;
    }
    // Outside a loop: gathers become one input per iteration; an index picks one.
    const inputs: Record<string, string> = {};
    let gathered: PlanGroup | undefined;
    for (const [k, r] of Object.entries(s.inputs)) {
      const m = r.match(GATHER);
      if (!m) { inputs[k] = r; continue; }
      const gg = groupOf.get(m[1])!;
      const labs = gg.values.map(iterLabel);
      if (m[3] === undefined) {
        labs.forEach((lab, i) => { inputs[`${k}#${i}`] = `step:${m[1]}-${lab}.${m[2]}`; });
        gathered = gg;
      } else {
        const n = Number(m[3]);
        const i = n < 0 ? labs.length + n : n;
        if (i < 0 || i >= labs.length) { bad('GROUP_INVALID', `Step ${s.id} reads iteration ${n} of loop ${gg.id}, which has ${labs.length}.`, s.id, { input: k }); continue; }
        inputs[k] = `step:${m[1]}-${labs[i]}.${m[2]}`;
      }
    }
    const params = { ...s.params };
    // A gathering step that takes the iterations' labels gets them, in order.
    if (gathered && params.labels === undefined && ctx.getCard(s.cardId, s.version)?.invocable?.params.some((p) => p.name === 'labels')) params.labels = gathered.values.join(',');
    out({ ...s, inputs, params });
  }
  return { plan: { ...plan, steps: flat, groups: undefined, fallbacks }, origin, issues };
}

/** The base input port of a flat input key: "series#3" → "series". */
export const basePort = (key: string) => key.split('#')[0];
