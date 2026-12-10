import { cardIdOf, cardRef } from '../ref.ts';
import { basePort, expandPlan, isCompact, MAX_EXPANDED_STEPS, type Expanded } from '../plan/expand.ts';
import type { GeoCard, Port } from '../schema/geocard.ts';
import type { Issue, Plan, PlanStep, ValidationReport } from '../schema/plan.ts';
import type { KgConcept, LiveState } from '../schema/runtime.ts';
import { blockingGaps, type TaskSpec } from '../schema/taskspec.ts';

export interface ValidationContext {
  getCard(id: string, version?: string): GeoCard | undefined;
  getState?(cardId: string): LiveState | undefined;
  getConcept?(id: string): KgConcept | undefined;
  task?: TaskSpec;
}

/** Ports that TaskSpec values provide when a step binds "task:<field>". */
export const TASK_PORTS: Record<string, Port> = {
  area: { name: 'area', kind: 'vector', geometry: 'polygon', crs: 'EPSG:4326', semantic: 'area.of_interest', valueKind: 'none', required: true },
  time: { name: 'time', kind: 'scalar', semantic: 'time.range', valueKind: 'none', required: true },
};

/** Cards the validator proposes as fixes. They must exist in the registry for the fix to be applicable. */
export const RULE_CARDS = {
  reproject: 'gc:operator/reproject',
  align: 'gc:operator/raster-align',
} as const;

type Resolved = { port: Port; from: 'step' | 'card' | 'task'; sourceId: string };

/** Ancestors of a concept through `broader`, including itself. */
export function conceptLineage(id: string, ctx: ValidationContext): Set<string> {
  const out = new Set<string>();
  const stack = [id];
  while (stack.length) {
    const c = stack.pop()!;
    if (out.has(c)) continue;
    out.add(c);
    // Dotted ids are hierarchical by convention: "population.count.gridded" ⊂ "population.count".
    const parts = c.split('.');
    if (parts.length > 2) stack.push(parts.slice(0, -1).join('.'));
    for (const b of ctx.getConcept?.(c)?.broader ?? []) stack.push(b);
  }
  return out;
}

/** source satisfies target if it is the same concept or a narrower one. Related concepts never satisfy. */
export function semanticRelation(source: string, target: string, ctx: ValidationContext): 'same' | 'narrower' | 'related' | 'unrelated' {
  if (source === target) return 'same';
  if (conceptLineage(source, ctx).has(target)) return 'narrower';
  const s = ctx.getConcept?.(source);
  const t = ctx.getConcept?.(target);
  if (s?.related.includes(target) || t?.related.includes(source)) return 'related';
  return 'unrelated';
}

/** Topological order of steps; returns null when the graph has a cycle. */
export function topoOrder(plan: Plan): PlanStep[] | null {
  const byId = new Map(plan.steps.map((s) => [s.id, s]));
  const deps = new Map(plan.steps.map((s) => [s.id, stepDeps(s).filter((d) => byId.has(d))]));
  const out: PlanStep[] = [];
  const state = new Map<string, 1 | 2>();
  const visit = (id: string): boolean => {
    if (state.get(id) === 2) return true;
    if (state.get(id) === 1) return false;
    state.set(id, 1);
    for (const d of deps.get(id) ?? []) if (!visit(d)) return false;
    state.set(id, 2);
    out.push(byId.get(id)!);
    return true;
  };
  for (const s of plan.steps) if (!visit(s.id)) return null;
  return out;
}

export function stepDeps(step: PlanStep): string[] {
  return Object.values(step.inputs)
    .filter((r) => r.startsWith('step:'))
    .map((r) => r.slice(5).split('.')[0]);
}

/**
 * Validate a plan against GeoCard contracts, live state and the TaskSpec.
 * Pure function: the same checks run for LLM plans, template plans and hand-built canvases.
 */
export const MAX_PLAN_STEPS = 60;
export { MAX_EXPANDED_STEPS };

export function validatePlan(plan: Plan, ctx: ValidationContext): ValidationReport {
  return validateDetailed(plan, ctx).report;
}

/**
 * The report on the plan as authored, plus the flat plan that will run and the report on it (per flat step:
 * checks passed, warnings). For plans without loops or workflow steps all three are the plan and its report.
 */
export function validateDetailed(plan: Plan, ctx: ValidationContext): { report: ValidationReport; flat: Plan; flatReport: ValidationReport } {
  if (!isCompact(plan, ctx)) {
    const report = validateFlat(plan, ctx, MAX_PLAN_STEPS);
    return { report, flat: plan, flatReport: report };
  }
  const ex = expandPlan(plan, ctx);
  const authored: Issue[] = plan.steps.length > MAX_PLAN_STEPS
    ? [{ severity: 'error', code: 'PLAN_TOO_LARGE', params: { steps: plan.steps.length, max: MAX_PLAN_STEPS }, message: `The plan has ${plan.steps.length} steps; at most ${MAX_PLAN_STEPS} are allowed. Split the task.` }]
    : [];
  if (ex.issues.length) {
    const report = { ok: false, issues: [...authored, ...ex.issues], edges: {}, passed: {} };
    return { report, flat: ex.plan, flatReport: report };
  }
  const flatReport = validateFlat(ex.plan, ctx, MAX_EXPANDED_STEPS);
  const report = mapBack({ ...flatReport, issues: [...authored, ...flatReport.issues], ok: flatReport.ok && !authored.length }, ex, plan, ctx);
  return { report, flat: ex.plan, flatReport };
}

/** Findings on the flat plan, said about the authored steps: one per step and problem, however many iterations had it. */
function mapBack(r: ValidationReport, ex: Expanded, plan: Plan, ctx: ValidationContext): ValidationReport {
  const tmpl = (id?: string) => (id ? ex.origin.get(id)?.template ?? id : id);
  const seen = new Map<string, Issue>();
  for (const i of r.issues) {
    const o = i.stepId ? ex.origin.get(i.stepId) : undefined;
    const input = i.input ? (o?.workflow ? `${o.workflow.inner}.${basePort(i.input)}` : basePort(i.input)) : undefined;
    const m: Issue = { ...i, stepId: tmpl(i.stepId), ...(input ? { input } : {}), message: o?.workflow ? `In ${o.workflow.step} (step ${o.workflow.inner}): ${i.message}` : i.message };
    const key = `${m.severity}|${m.code}|${m.stepId ?? ''}|${m.input ?? ''}`;
    const had = seen.get(key);
    if (had) had.params = { ...had.params, iterations: Number(had.params.iterations ?? 1) + 1 };
    else seen.set(key, m);
  }
  const rank = { valid: 0, needs_rule: 1, incompatible: 2 } as const;
  const edges: ValidationReport['edges'] = {};
  for (const [k, st] of Object.entries(r.edges)) {
    const fid = k.slice(0, k.lastIndexOf('.')), port = k.slice(k.lastIndexOf('.') + 1);
    const o = ex.origin.get(fid);
    let key: string | undefined = k;
    if (o?.workflow) {
      // Inside a workflow step only its exposed inputs are edges on the authored board.
      const w = plan.steps.find((x) => x.id === o.workflow!.step);
      const name = w && ctx.getCard(w.cardId, w.version)?.workflow?.inputs.find((i) => i.to.includes(`${o.workflow!.inner}.${basePort(port)}`))?.name;
      key = name ? `${o.workflow.step}.${name}` : undefined;
    } else if (o) key = `${o.template}.${basePort(port)}`;
    if (!key) continue;
    if (!(key in edges) || rank[st] > rank[edges[key]]) edges[key] = st;
  }
  const passed: ValidationReport['passed'] = {};
  for (const [fid, checks] of Object.entries(r.passed)) {
    const t = ex.origin.get(fid)?.workflow?.step ?? tmpl(fid)!;
    passed[t] = t in passed ? passed[t].filter((c) => checks.includes(c)) : [...checks];
  }
  return { ok: r.ok, issues: [...seen.values()], edges, passed };
}

function validateFlat(plan: Plan, ctx: ValidationContext, maxSteps: number): ValidationReport {
  const issues: Issue[] = [];
  const edges: ValidationReport['edges'] = {};
  const passed: ValidationReport['passed'] = {};
  const add = (i: Omit<Issue, 'params'> & { params?: Issue['params'] }) => issues.push({ params: {}, ...i });

  // A bound on what one plan may ask of the nodes (and on what a prompt-injected or runaway generator can make them do).
  if (plan.steps.length > maxSteps) {
    add({ severity: 'error', code: 'PLAN_TOO_LARGE', params: { steps: plan.steps.length, max: maxSteps }, message: `The plan runs ${plan.steps.length} steps; at most ${maxSteps} are allowed. Split the task${maxSteps !== MAX_PLAN_STEPS ? ' or loop over fewer values' : ''}.` });
  }
  const order = topoOrder(plan);
  if (!order) {
    add({ severity: 'error', code: 'CYCLE', message: 'The plan contains a cycle; steps must form a DAG.' });
  }
  const steps = order ?? plan.steps;
  const byId = new Map(plan.steps.map((s) => [s.id, s]));
  /** Effective output ports per step (CRS resolved through crsBehavior). */
  const outPorts = new Map<string, Port[]>();
  const manual = plan.origin === 'manual';

  // Task-level gaps: the planner must ask instead of assuming.
  if (ctx.task) {
    for (const f of blockingGaps(ctx.task)) {
      add({
        severity: 'error',
        code: 'TASK_GAP',
        params: { field: f },
        message: `TaskSpec field "${f}" is ${ctx.task[f].status} and would change the result; ask the user.`,
        fix: { kind: 'ask_user', detail: f },
      });
    }
  }

  for (const step of steps) {
    const ok: string[] = [];
    const card = ctx.getCard(step.cardId, step.version);
    if (!card) {
      add({ severity: 'error', code: 'UNKNOWN_CARD', stepId: step.id, params: { card: step.cardId }, message: `Card ${step.cardId} is not in the registry. Plans may only use known GeoCards.` });
      outPorts.set(step.id, []);
      continue;
    }
    if (!card.invocable || card.invocable.binding.protocol === 'catalog') {
      add({ severity: 'error', code: 'NOT_INVOCABLE', stepId: step.id, params: { card: card.id }, message: `Card ${card.id} is catalog-only; onboard it via GeoMCP before it can run.` });
      outPorts.set(step.id, []);
      continue;
    }
    if (!card.composable) {
      add({
        severity: manual ? 'warning' : 'error',
        code: 'NOT_COMPOSABLE',
        stepId: step.id,
        params: { card: card.id },
        message: `Card ${card.id} has no composable contract (output semantics, conditions); ${manual ? 'the user must confirm the connection' : 'automatic orchestration cannot use it'}.`,
      });
    }

    const inputs = card.invocable.inputs;
    let inputCrs: string | undefined;
    let stepOk = true;
    const resolvedIn: Record<string, Port> = {};
    const rasterRes: { input: string; res: string }[] = [];

    for (const name of Object.keys(step.inputs)) {
      const port = inputs.find((p) => p.name === basePort(name));
      if (!port) {
        add({ severity: 'error', code: 'UNKNOWN_PORT', stepId: step.id, input: name, params: { port: name, card: card.id }, message: `Card ${card.id} has no input "${basePort(name)}".` });
        stepOk = false;
      } else if (name.includes('#') && !port.many) {
        add({ severity: 'error', code: 'UNKNOWN_PORT', stepId: step.id, input: name, params: { port: basePort(name), card: card.id }, message: `Input "${port.name}" of ${card.id} takes one value, not a gathered list.` });
        stepOk = false;
      }
    }

    // A `many` input takes every "<name>#<i>" key (a gathered loop) or a single "<name>".
    const wired = inputs.flatMap((target): { target: Port; key: string; ref: string | undefined }[] => {
      if (!target.many) return [{ target, key: target.name, ref: step.inputs[target.name] }];
      const keys = Object.keys(step.inputs).filter((k) => basePort(k) === target.name).sort((a, b) => Number(a.split('#')[1] ?? 0) - Number(b.split('#')[1] ?? 0));
      const min = target.many.min ?? 1, max = target.many.max;
      if (keys.length && (keys.length < min || (max && keys.length > max))) {
        add({ severity: 'error', code: 'MISSING_INPUT', stepId: step.id, input: target.name, params: { port: target.name, have: keys.length, min, ...(max ? { max } : {}) }, message: `Input "${target.name}" of step ${step.id} takes ${min}${max ? `–${max}` : ' or more'} values (one per period); it has ${keys.length}.` });
        stepOk = false;
      }
      return keys.length ? keys.map((key) => ({ target, key, ref: step.inputs[key] })) : [{ target, key: target.name, ref: undefined }];
    });

    for (const { target, key, ref } of wired) {
      const edgeKey = `${step.id}.${key}`;
      if (!ref) {
        if (target.required !== false) {
          add({ severity: 'error', code: 'MISSING_INPUT', stepId: step.id, input: target.name, params: { port: target.name }, message: `Required input "${target.name}" of step ${step.id} is not connected.` });
          stepOk = false;
        }
        continue;
      }
      if (ref.startsWith('card:')) {
        const dc = ctx.getCard(cardIdOf(ref)!);
        const b = ctx.task?.area.value?.bbox;
        const max = dc?.invocable?.maxAreaDeg2;
        // Data that does not cover the task area cannot answer for it: bus stops of one city do not give bus coverage
        // for 150 countries. Little overlap is an error, partial overlap a warning (zones outside get no value).
        const cov = dc?.discoverable.coverage.bbox;
        if (b && cov && cov.length === 4) {
          const ix = Math.max(0, Math.min(b[2], cov[2]) - Math.max(b[0], cov[0])), iy = Math.max(0, Math.min(b[3], cov[3]) - Math.max(b[1], cov[1]));
          const share = (ix * iy) / Math.max(1e-9, (b[2] - b[0]) * (b[3] - b[1]));
          if (share < 0.1) {
            add({ severity: 'error', code: 'OUT_OF_COVERAGE', stepId: step.id, input: target.name, params: { card: dc!.id, share: Math.round(share * 100) }, message: `${dc!.id} covers ${share > 0 ? `only about ${Math.max(1, Math.round(share * 100))}% of` : 'none of'} the task area (${ctx.task?.area.value?.name ?? 'area'}); it cannot answer for the rest.` });
            edges[edgeKey] = 'incompatible';
            stepOk = false;
          } else if (share < 0.8) {
            add({ severity: 'warning', code: 'PARTIAL_COVERAGE', stepId: step.id, input: target.name, params: { card: dc!.id, share: Math.round(share * 100) }, message: `${dc!.id} covers about ${Math.round(share * 100)}% of the task area; zones outside it get no value.` });
          }
        }
        if (max && b && (b[2] - b[0]) * (b[3] - b[1]) > max) {
          const area = (b[2] - b[0]) * (b[3] - b[1]);
          add({ severity: 'error', code: 'AREA_TOO_LARGE', stepId: step.id, input: target.name, params: { card: dc!.id, area: Math.round(area), max }, message: `${dc!.id} serves at most ${max} square degrees per request; the task area is about ${Math.round(area)}. Choose a smaller area or a dataset without this limit.` });
          edges[edgeKey] = 'incompatible';
          stepOk = false;
        }
      }
      const src = resolveRef(ref, ctx, byId, outPorts);
      if ('error' in src) {
        add({ ...src.error, stepId: step.id, input: target.name });
        edges[edgeKey] = 'incompatible';
        stepOk = false;
        continue;
      }
      resolvedIn[key] = src.port;
      const before = issues.length;
      checkEdge(src, target, step, card, ctx, add);
      const mine = issues.slice(before);
      edges[edgeKey] = mine.some((i) => i.severity === 'error') ? 'incompatible' : mine.some((i) => i.severity === 'warning') ? 'needs_rule' : 'valid';
      if (edges[edgeKey] === 'incompatible') stepOk = false;
      if (!inputCrs && src.port.crs && src.port.crs !== 'any') inputCrs = src.port.crs;
      if (src.port.kind === 'raster' && src.port.resolution) {
        rasterRes.push({ input: key, res: `${src.port.resolution.value} ${src.port.resolution.unit}` });
      }
    }

    // Several raster inputs at different resolutions need an explicit alignment rule.
    const distinctRes = new Set(rasterRes.map((r) => r.res));
    if (distinctRes.size > 1 && !card.composable?.preconditions.some((c) => c.check === 'raster.resamples_inputs')) {
      add({
        severity: 'warning',
        code: 'RESOLUTION_MISMATCH',
        stepId: step.id,
        params: { resolutions: [...distinctRes].join(' vs ') },
        message: `Raster inputs of step ${step.id} have different resolutions (${[...distinctRes].join(' vs ')}); insert an alignment step with an explicit resampling rule.`,
        fix: { kind: 'insert_step', cardId: RULE_CARDS.align },
      });
      for (const r of rasterRes) if (edges[`${step.id}.${r.input}`] === 'valid') edges[`${step.id}.${r.input}`] = 'needs_rule';
    }

    // Parameters.
    for (const p of card.invocable.params) {
      const v = step.params[p.name] ?? p.default;
      if (v === undefined) {
        if (p.required) {
          add({ severity: 'error', code: 'PARAM_MISSING', stepId: step.id, params: { param: p.name }, message: `Parameter "${p.name}" of step ${step.id} is required.` });
          stepOk = false;
        }
        continue;
      }
      const bad =
        ((p.type === 'int' || p.type === 'number') && (typeof v !== 'number' || (p.type === 'int' && !Number.isInteger(v)) || (p.min !== undefined && v < p.min) || (p.max !== undefined && v > p.max))) ||
        (p.type === 'boolean' && typeof v !== 'boolean') ||
        (p.type === 'enum' && !p.enum?.includes(String(v)));
      if (bad) {
        add({ severity: 'error', code: 'PARAM_INVALID', stepId: step.id, params: { param: p.name, value: String(v) }, message: `Parameter "${p.name}" = ${JSON.stringify(v)} is outside its contract (${p.type}${p.unit ? ', ' + p.unit : ''}${p.enum ? ': ' + p.enum.join('|') : ''}).` });
        stepOk = false;
      }
    }
    for (const name of Object.keys(step.params)) {
      if (!card.invocable.params.some((p) => p.name === name)) {
        add({ severity: 'warning', code: 'PARAM_INVALID', stepId: step.id, params: { param: name, value: String(step.params[name]) }, message: `Card ${card.id} has no parameter "${name}"; it will be ignored.` });
      }
    }

    // Domain rules declared as machine-checkable preconditions on the card.
    const pre = new Set((card.composable?.preconditions ?? []).map((c) => c.check).filter(Boolean));
    if (pre.has('inputs.numeric')) {
      for (const [name, port] of Object.entries(resolvedIn)) {
        if (port.valueKind && ['none', 'categorical', 'boolean'].includes(port.valueKind)) {
          add({ severity: 'error', code: 'VALUE_NOT_NUMERIC', stepId: step.id, input: name, params: { port: name, valueKind: port.valueKind }, message: `Input "${name}" of step ${step.id} holds ${port.valueKind} values; this step combines numbers per zone (map classes to shares or counts first).` });
          edges[`${step.id}.${name}`] = 'incompatible';
          stepOk = false;
        }
      }
    }
    if (pre.has('inputs.same_meaning')) {
      const sems = [...new Set(Object.values(resolvedIn).map((p) => p.semantic).filter((x): x is string => !!x && x !== '*'))];
      if (sems.length > 1) {
        add({ severity: 'error', code: 'SEMANTIC_MISMATCH', stepId: step.id, params: { from: sems[0], to: sems[1], relation: 'unrelated' }, message: `Step ${step.id} compares different quantities (${sems.join(' vs ')}); a change needs the same indicator at both times.` });
        stepOk = false;
      }
    }
    if (pre.has('inputs.same_zones')) {
      const lineage = Object.entries(step.inputs).map(([name, ref]) => ({ name, src: zoneSource(ref, byId) }));
      const distinct = [...new Set(lineage.map((l) => l.src))];
      if (distinct.length > 1) {
        add({
          severity: 'warning',
          code: 'ZONES_DIFFER',
          stepId: step.id,
          params: { sources: distinct.map((d) => d.replace(/^card:gc:\w+\//, '')).join(', ') },
          message: `Inputs of step ${step.id} come from different zone layers (${distinct.join(', ')}); zones are matched by code or name, and zones that do not match are dropped (reported in the run), never imputed.`,
        });
      }
    }

    // Live state is checked separately from the static contract.
    const st = ctx.getState?.(card.id);
    if (st) {
      if (st.availability === 'offline') {
        add({ severity: 'error', code: 'CARD_UNAVAILABLE', stepId: step.id, params: { card: card.id, node: st.nodeId }, message: `Card ${card.id} is offline on ${st.nodeId}.` });
        stepOk = false;
      } else ok.push('availability');
      if (st.permission === 'denied') {
        add({ severity: 'error', code: 'PERMISSION_REQUIRED', stepId: step.id, params: { card: card.id }, message: `Access to ${card.id} was denied.` });
        stepOk = false;
      } else if (st.permission === 'request') {
        add({ severity: 'warning', code: 'PERMISSION_REQUIRED', stepId: step.id, params: { card: card.id }, message: `Access to ${card.id} must be requested before execution.` });
      } else ok.push('permission');
    }

    // Data cards bound directly: check their own live state and temporal fit.
    for (const [port, ref] of Object.entries(step.inputs)) {
      const r = cardRef(ref);
      if (!r) continue;
      const dc = ctx.getCard(r.id);
      const ds = dc && ctx.getState?.(dc.id);
      if (ds?.availability === 'offline') {
        add({ severity: 'error', code: 'CARD_UNAVAILABLE', stepId: step.id, params: { card: dc!.id, node: ds.nodeId }, message: `Data card ${dc!.id} is offline on ${ds.nodeId}.` });
      }
      // A read pinned to its own period (card:<id>@2010) must fall inside what the card covers: never a silent "nearest year".
      const have = dc?.discoverable.coverage.temporal;
      if (dc && r.period && r.period !== 'latest' && (!have?.start || !have?.end || r.period.end < have.start || r.period.start > have.end)) {
        const haveTxt = have?.start ? `${have.start.slice(0, 10)}–${have.end?.slice(0, 10) ?? '…'}` : 'no stated period';
        add({ severity: 'error', code: 'TEMPORAL_MISMATCH', stepId: step.id, input: port, params: { card: dc.id, have: haveTxt, want: r.raw ?? '' }, message: `${dc.id} covers ${haveTxt}; step ${step.id} reads it for ${r.raw}.` });
        edges[`${step.id}.${port}`] = 'incompatible';
      }
    }

    // Effective outputs: an output with crs "any" inherits the input CRS when the card preserves it.
    const crsBehavior = card.composable?.crsBehavior ?? 'preserve';
    outPorts.set(step.id, card.invocable.outputs.map((o) => effectiveOutput(o, crsBehavior, inputCrs, resolvedIn, step)));
    if (stepOk) ok.unshift('contract');
    passed[step.id] = ok;
  }

  // Fallbacks: the alternative stands in for the step, so it must give what the step's consumers read, without
  // depending on the step it replaces, and stay on standby (nothing else reads it).
  const consumersOf = (id: string) => plan.steps.filter((x) => stepDeps(x).includes(id));
  const ancestors = (id: string, acc = new Set<string>()): Set<string> => {
    for (const d of stepDeps(byId.get(id) ?? ({ inputs: {} } as PlanStep))) if (!acc.has(d)) { acc.add(d); ancestors(d, acc); }
    return acc;
  };
  for (const f of plan.fallbacks ?? []) {
    const p = byId.get(f.step), u = byId.get(f.use);
    const err = (message: string) => add({ severity: 'error', code: 'FALLBACK_INVALID', stepId: f.step, params: { use: f.use }, message });
    if (!p || !u) { err(`Fallback ${f.step} → ${f.use}: ${!p ? f.step : f.use} is not a step of the plan.`); continue; }
    if (f.step === f.use) { err(`Step ${f.step} cannot be its own fallback.`); continue; }
    if (ancestors(f.use).has(f.step)) { err(`Fallback ${f.use} depends on ${f.step}, the step it would replace.`); continue; }
    if (consumersOf(f.use).length) err(`Fallback ${f.use} is read by ${consumersOf(f.use).map((x) => x.id).join(', ')}; a fallback only runs in place of ${f.step}.`);
    if ((plan.fallbacks ?? []).filter((x) => x.step === f.step).length > 1) err(`Step ${f.step} has more than one fallback; chain them instead (a fallback can have its own).`);
    const read = new Set(consumersOf(f.step).flatMap((x) => Object.values(x.inputs)).filter((r) => r.startsWith(`step:${f.step}.`)).map((r) => r.slice(5).split('.')[1].replace(/\[.*$/, '')));
    const pOut = new Map((outPorts.get(f.step) ?? []).map((o) => [o.name, o]));
    const uOut = new Map((outPorts.get(f.use) ?? []).map((o) => [o.name, o]));
    for (const port of read) {
      const a = pOut.get(port), b = uOut.get(port);
      if (!b) { err(`Fallback ${f.use} has no output "${port}", which consumers of ${f.step} read.`); continue; }
      if (a?.semantic && b.semantic && a.semantic !== '*' && b.semantic !== '*' && !['same', 'narrower'].includes(semanticRelation(b.semantic, a.semantic, ctx))) {
        err(`Fallback ${f.use} gives ${b.semantic} for "${port}", where ${f.step} gives ${a.semantic}.`);
      }
      if (a && b && a.kind !== b.kind) err(`Fallback ${f.use} gives a ${b.kind} for "${port}", where ${f.step} gives a ${a.kind}.`);
    }
  }

  // Does the plan produce what the task asks for?
  if (ctx.task && ctx.task.outputs.value && ctx.task.outputs.status !== 'missing') {
    // Data wired into the plan counts too: a per-country statistic can be the answer itself (then mapped and noted).
    const read = plan.steps.flatMap((st) => Object.values(st.inputs)).filter((r) => r.startsWith('card:')).map((r) => ctx.getCard(cardIdOf(r)!)?.invocable?.outputs[0]?.semantic);
    const produced = [...[...outPorts.values()].flat().map((p) => p.semantic), ...read].filter(Boolean) as string[];
    for (const want of ctx.task.outputs.value) {
      const hit = produced.some((s) => ['same', 'narrower'].includes(semanticRelation(s, want.semantic, ctx)));
      if (!hit) {
        add({ severity: 'error', code: 'OUTPUT_NOT_PRODUCED', params: { semantic: want.semantic }, message: `No step produces "${want.semantic}", which the TaskSpec requires.` });
      }
    }
  }

  return { ok: !issues.some((i) => i.severity === 'error'), issues, edges, passed };
}

function resolveRef(
  ref: string,
  ctx: ValidationContext,
  byId: Map<string, PlanStep>,
  outPorts: Map<string, Port[]>,
): Resolved | { error: Omit<Issue, 'stepId' | 'input'> } {
  if (ref.startsWith('task:')) {
    const f = ref.slice(5);
    const port = TASK_PORTS[f];
    if (!port) return { error: { severity: 'error', code: 'UNKNOWN_PORT', params: { port: ref }, message: `TaskSpec has no bindable field "${f}".` } };
    if (ctx.task && f in ctx.task && (ctx.task as Record<string, any>)[f].status === 'missing') {
      return { error: { severity: 'error', code: 'TASK_GAP', params: { field: f }, message: `TaskSpec field "${f}" is missing.`, fix: { kind: 'ask_user', detail: f } } };
    }
    return { port, from: 'task', sourceId: f };
  }
  if (ref.startsWith('card:')) {
    const id = cardIdOf(ref)!;
    const c = ctx.getCard(id);
    if (!c) return { error: { severity: 'error', code: 'UNKNOWN_CARD', params: { card: id }, message: `Card ${id} is not in the registry.` } };
    if (!c.invocable || c.invocable.binding.protocol === 'catalog') {
      return { error: { severity: 'error', code: 'NOT_INVOCABLE', params: { card: id }, message: `Data card ${id} is catalog-only; onboard it via GeoMCP first.` } };
    }
    return { port: c.invocable.outputs[0], from: 'card', sourceId: id };
  }
  const [stepId, portName] = ref.slice(5).split('.');
  if (!byId.has(stepId)) return { error: { severity: 'error', code: 'UNKNOWN_STEP', params: { step: stepId }, message: `Step "${stepId}" does not exist.` } };
  const ports = outPorts.get(stepId);
  if (!ports) return { error: { severity: 'error', code: 'CYCLE', params: { step: stepId }, message: `Step "${stepId}" is not upstream of this step.` } };
  const port = ports.find((p) => p.name === portName);
  if (!port) {
    if (ports.length === 0) return { error: { severity: 'error', code: 'UNKNOWN_PORT', params: { port: ref }, message: `Upstream step "${stepId}" has no usable outputs.` } };
    return { error: { severity: 'error', code: 'UNKNOWN_PORT', params: { port: ref }, message: `Step "${stepId}" has no output "${portName}" (has: ${ports.map((p) => p.name).join(', ')}).` } };
  }
  return { port, from: 'step', sourceId: stepId };
}

function checkEdge(
  src: Resolved,
  target: Port,
  step: PlanStep,
  card: GeoCard,
  ctx: ValidationContext,
  add: (i: Omit<Issue, 'params'> & { params?: Issue['params'] }) => void,
) {
  const s = src.port;
  const base = { stepId: step.id, input: target.name };
  const label = `${src.from === 'step' ? 'step ' : ''}${src.sourceId}.${s.name} → ${step.id}.${target.name}`;

  if (s.kind !== target.kind) {
    add({ ...base, severity: 'error', code: 'KIND_MISMATCH', params: { from: s.kind, to: target.kind }, message: `${label}: ${s.kind} cannot feed an input expecting ${target.kind}.` });
    return;
  }
  if (target.geometry && target.geometry !== 'any' && s.geometry && s.geometry !== 'any' && s.geometry !== target.geometry) {
    add({ ...base, severity: 'error', code: 'GEOMETRY_MISMATCH', params: { from: s.geometry, to: target.geometry }, message: `${label}: ${s.geometry} geometry where ${target.geometry} is required.` });
  }
  if (target.semantic && target.semantic !== '*' && s.semantic) {
    const rel = semanticRelation(s.semantic, target.semantic, ctx);
    if (rel === 'related' || rel === 'unrelated') {
      add({
        ...base,
        severity: 'error',
        code: 'SEMANTIC_MISMATCH',
        params: { from: s.semantic, to: target.semantic, relation: rel },
        message: `${label}: "${s.semantic}" is ${rel === 'related' ? 'related to, but not equivalent to,' : 'not'} "${target.semantic}".`,
      });
    }
  }
  if (target.valueKind && s.valueKind && target.valueKind !== s.valueKind && target.valueKind !== 'none') {
    add({
      ...base,
      severity: 'error',
      code: 'AGGREGATION_INVALID',
      params: { from: s.valueKind, to: target.valueKind, aggregation: card.composable?.aggregation ?? '' },
      message: `${label}: values are ${s.valueKind} but the input expects ${target.valueKind}${card.composable?.aggregation ? ` (aggregated by ${card.composable.aggregation})` : ''}.`,
    });
  }
  if (target.unit && s.unit && target.unit !== s.unit) {
    add({ ...base, severity: 'warning', code: 'UNIT_MISMATCH', params: { from: s.unit, to: target.unit }, message: `${label}: unit ${s.unit} vs ${target.unit}; a conversion rule is needed.` });
  }
  if (target.crs && target.crs !== 'any' && s.crs && s.crs !== 'any' && s.crs !== target.crs) {
    add({
      ...base,
      severity: 'warning',
      code: 'CRS_MISMATCH',
      params: { from: s.crs, to: target.crs },
      message: `${label}: CRS ${s.crs} vs ${target.crs}; insert a reprojection step.`,
      fix: { kind: 'insert_step', cardId: RULE_CARDS.reproject, detail: target.crs },
    });
  }
  // A data card whose time range misses the task's explicit time range.
  if (src.from === 'card' && ctx.task?.time.status === 'explicit' && ctx.task.time.value) {
    const dc = ctx.getCard(src.sourceId);
    const t = dc?.discoverable.coverage.temporal ?? s.temporal;
    if (t && !overlaps(t, ctx.task.time.value)) {
      // Event data (flood extent) must match the period; slowly changing data (population) only adds an assumption.
      const strict = dc?.composable?.preconditions.some((c) => c.check === 'temporal.must_overlap');
      add({
        ...base,
        severity: strict ? 'error' : 'warning',
        code: 'TEMPORAL_MISMATCH',
        params: { card: src.sourceId, have: `${t.start ?? '…'}–${t.end ?? '…'}`, want: `${ctx.task.time.value.start ?? '…'}–${ctx.task.time.value.end ?? '…'}` },
        message: `${label}: ${src.sourceId} covers ${t.start ?? '…'}–${t.end ?? '…'}, outside the task period.`,
      });
    }
  }
}

/** The zone layer a per-zone value ultimately rests on (the polygons it was aggregated to). */
function zoneSource(ref: string, byId: Map<string, PlanStep>, depth = 0): string {
  if (ref.startsWith('card:')) return `card:${cardIdOf(ref)}`; // the same layer read for two periods is still the same zones
  if (!ref.startsWith('step:') || depth > 12) return ref;
  const s = byId.get(ref.slice(5).split('.')[0]);
  if (!s) return ref;
  for (const port of ['zones', 'c1', 'numerator', 'features', 'table']) {
    if (s.inputs[port]) return zoneSource(s.inputs[port], byId, depth + 1);
  }
  return `step:${s.id}`;
}

/** Resolve an output port's inherited properties against the step's actual inputs. */
export function effectiveOutput(o: Port, crsBehavior: string, inputCrs: string | undefined, inputs: Record<string, Port>, step: PlanStep): Port {
  const out: Port = { ...o };
  const inh = o.inherit ?? {};
  if (inh.semantic && inputs[inh.semantic]?.semantic) out.semantic = inputs[inh.semantic].semantic;
  if (inh.valueKind && inputs[inh.valueKind]?.valueKind) out.valueKind = inputs[inh.valueKind].valueKind;
  if (inh.geometry && inputs[inh.geometry]?.geometry) out.geometry = inputs[inh.geometry].geometry;
  if (inh.resolution) out.resolution = inputs[inh.resolution]?.resolution;
  if (inh.crs?.startsWith('param:')) {
    const v = step.params[inh.crs.slice(6)];
    if (typeof v === 'string') out.crs = v;
  } else if (inh.crs && inputs[inh.crs]?.crs) out.crs = inputs[inh.crs].crs;
  else if (crsBehavior !== 'preserve') out.crs = crsBehavior;
  else if (!o.crs || o.crs === 'any') out.crs = inputCrs ?? o.crs;
  delete out.inherit;
  return out;
}

function overlaps(a: { start?: string; end?: string }, b: { start?: string; end?: string }) {
  const lo = (x?: string) => (x ? Date.parse(x) : -Infinity);
  const hi = (x?: string) => (x ? Date.parse(x) : Infinity);
  return lo(a.start) <= hi(b.end) && lo(b.start) <= hi(a.end);
}
