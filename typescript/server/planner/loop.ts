import Anthropic from '@anthropic-ai/sdk';
import type { Plan, TaskSpec, ValidationReport } from '../../shared/schema/index.ts';
import { blockingGaps, pickText } from '../../shared/schema/index.ts';
import { topoOrder, validatePlan } from '../../shared/validator/contract.ts';
import { validationContext } from '../retrieval.ts';
import { visibleCards, getCard, getConcept, save, state } from '../store.ts';
import { cardRef } from '../../shared/ref.ts';
import { findResources, type Resource } from '../resources.ts';
import { semanticRelation } from '../../shared/validator/contract.ts';
import { LlmPlanner, llmAvailable } from './llm.ts';
import { LlmHttpError } from './providers.ts';
import { repairPlan, templatePlan } from './template.ts';
import { CASE, casePlan } from '../cases/nino.ts';

export interface Attempt {
  n: number;
  origin: Plan['origin'];
  plan: Plan | null;
  report: ValidationReport | null;
  questions: string[];
  /** Deterministic fixes the validator applied (inserted reprojection/alignment). */
  repaired: string[];
  note?: string;
}

export interface PlanResult {
  status: 'ok' | 'needs_input' | 'failed';
  planner: 'llm' | 'template';
  plan: Plan | null;
  report: ValidationReport | null;
  attempts: Attempt[];
  questions: string[];
  notice?: string;
  /** What no known resource could provide: reported as "not found among known resources", never as "does not exist". */
  gaps?: Gap[];
  /** Steps of the plan that already have a result from an earlier run and will be reused. */
  reuse?: { step: string; runId: string; at: string }[];
}

export interface Gap {
  semantic: string;
  label?: Record<string, string>;
  /** Cards that describe it but cannot run here (catalog-only: onboard via GeoMCP). */
  catalogOnly: { id: string; name: string }[];
  /** Runnable data that has it, but not for the task area (outside its coverage, or larger than it serves per request). */
  elsewhere: { id: string; name: string; coverage?: string; maxAreaDeg2?: number }[];
  /** Related concepts that some card provides: related is not equivalent; never substituted automatically. */
  related: { id: string; name: string; semantic: string }[];
  /** Where to get it: open sources from the resource directory (server/resources.ts), best match first. */
  directory?: { id: string; name: string; provider: string; url: string; coverage: string; formats: string; license: string; access: string; note?: string; match: string; node?: Resource['node'] }[];
  /** What data the user could upload instead: its meaning, form, area and period. */
  requirement?: { semantic: string; kind: string; geometry?: string; area?: string; bbox?: number[]; period?: string };
}

/**
 * LLM-Modulo loop: the LLM proposes, external critics (contract validator, live state, TaskSpec gaps)
 * verify, and their issues are fed back until the plan passes or attempts run out.
 * Without LLM credentials the deterministic contract planner takes the generator role.
 */
export async function planTask(task: TaskSpec, opts: { done?: Plan['steps'] } = {}): Promise<PlanResult> {
  const ctx = validationContext(task);
  const gaps = blockingGaps(task);
  const useLlm = llmAvailable();
  const planner = useLlm ? 'llm' : 'template';

  if (gaps.length && state.settings.planning.askBeforeAssume) {
    const questions = gaps.map((g) => pickText(task[g].note, task.lang).text || `Please specify: ${g}`);
    record(task, null, false);
    return { status: 'needs_input', planner, plan: null, report: null, attempts: [], questions };
  }

  const attempts: Attempt[] = [];
  let notice: string | undefined;

  // A published case workflow reproduces a study exactly as recorded: no generation needed.
  if (task.goal.value === CASE.goal) {
    const plan = casePlan((task.params.value ?? {}) as Record<string, string | number>, task.id);
    const report = validatePlan(plan, ctx);
    attempts.push({ n: 1, origin: 'template', plan, report, questions: [], repaired: [], note: `workflow ${CASE.workflowId}` });
    if (report.ok) return finish(task, plan, report, attempts, 'template');
    record(task, report, true);
    return { status: 'failed', planner: 'template', plan, report, attempts, questions: [] };
  }

  // Contract planner first (deterministic, explainable, cannot invent cards); the LLM only where it cannot plan.
  const contractFirst = state.settings.planning.contractFirst !== false;
  let contract: { plan: Plan; report: ValidationReport; missing: string[] } | null = null;
  const runContract = () => {
    const { plan, notes } = templatePlan(task, ctx, { fallbacks: state.settings.planning.fallbacks !== false });
    const ordered = normalize(plan);
    const report = validatePlan(ordered, ctx);
    const missing = notes.filter((x) => x.startsWith('missing_resource:')).map((x) => x.slice(17));
    attempts.push({ n: attempts.length + 1, origin: 'template', plan: ordered, report, questions: [], repaired: [], note: missing.length ? `no card produces: ${missing.join(', ')}` : undefined });
    return { plan: ordered, report, missing };
  };
  if (contractFirst || !useLlm) {
    contract = runContract();
    if (contract.report.ok && contract.plan.steps.length) return finish(task, contract.plan, contract.report, attempts, 'template');
    if (!useLlm) {
      record(task, contract.report, contract.missing.length === 0);
      return { status: 'failed', planner: 'template', plan: contract.plan, report: contract.report, attempts, questions: [], gaps: gapsFor(contract.missing, task, ctx) };
    }
  }

  if (useLlm) {
    const llm = LlmPlanner(task, contract || opts.done?.length ? { missing: contract?.missing ?? [], issues: contract?.report.issues.filter((i) => i.severity === 'error').slice(0, 12) ?? [], done: opts.done } : undefined);
    let feedback: { issues: ValidationReport['issues']; attempt: number } | undefined;
    try {
      for (let n = 1; n <= state.settings.llm.maxAttempts; n++) {
        const a = await llm.propose(feedback);
        if (!a.plan) {
          attempts.push({ n: attempts.length + 1, origin: 'llm', plan: null, report: null, questions: [], repaired: [], note: `stop_reason=${a.stopReason}` });
          break;
        }
        if (a.questions.length && a.plan.steps.length === 0) {
          attempts.push({ n: attempts.length + 1, origin: 'llm', plan: null, report: null, questions: a.questions, repaired: [] });
          record(task, null, true);
          return { status: 'needs_input', planner, plan: null, report: null, attempts, questions: a.questions, gaps: contract ? gapsFor(contract.missing, task, ctx) : undefined };
        }
        const report = validatePlan(a.plan, ctx);
        attempts.push({ n: attempts.length + 1, origin: 'llm', plan: a.plan, report, questions: a.questions, repaired: [], note: a.model });
        if (report.ok) return finish(task, a.plan, report, attempts, planner);
        feedback = { issues: report.issues.filter((i) => i.severity !== 'info'), attempt: n };
      }
      // Last resort: deterministic fixes on the final LLM plan.
      const last = [...attempts].reverse().find((x) => x.origin === 'llm')?.plan;
      if (last) {
        const r = repairPlan(last, ctx);
        if (r.applied.length) {
          attempts.push({ n: attempts.length + 1, origin: 'llm', plan: r.plan, report: r.report, questions: [], repaired: r.applied, note: 'validator repair' });
          if (r.report.ok) return finish(task, r.plan, r.report, attempts, planner);
        }
      }
    } catch (err) {
      notice =
        err instanceof Anthropic.AuthenticationError || (err instanceof LlmHttpError && (err.status === 401 || err.status === 403))
          ? 'llm_auth_failed'
          : err instanceof Anthropic.APIError || err instanceof LlmHttpError
            ? `llm_error_${err.status ?? ''}`
            : 'llm_unreachable';
      console.error('[planner] LLM failed, falling back to the contract planner:', err instanceof Error ? err.message : err);
    }
    if (!notice) {
      const last = attempts.at(-1);
      record(task, last?.report ?? null, true);
      return { status: 'failed', planner, plan: last?.plan ?? null, report: last?.report ?? null, attempts, questions: [], gaps: contract ? gapsFor(contract.missing, task, ctx) : undefined };
    }
  }

  contract ??= runContract();
  if (contract.report.ok && contract.plan.steps.length) return { ...finish(task, contract.plan, contract.report, attempts, 'template'), notice };
  record(task, contract.report, contract.missing.length === 0);
  return { status: 'failed', planner: 'template', plan: contract.plan, report: contract.report, attempts, questions: [], notice, gaps: gapsFor(contract.missing, task, ctx) };
}

/** For each concept no runnable card covering the area provides: what the catalogue knows about it, honestly. */
export function gapsFor(missing: string[], task: TaskSpec, ctx: ReturnType<typeof validationContext>): Gap[] {
  const area = task.area.value?.bbox;
  const cards = visibleCards().filter((c) => (c.status === 'public' || c.source === 'local') && !c.invocable?.binding.uri.startsWith('upload:'));
  const nm = (c: (typeof cards)[number]) => c.discoverable.name.en;
  const outs = (c: (typeof cards)[number]) => (c.invocable?.outputs ?? []).map((o) => o.semantic).filter(Boolean) as string[];
  const misses = (b?: number[]) => !!(area && b && (b[2] < area[0] || b[0] > area[2] || b[3] < area[1] || b[1] > area[3]));
  const tooBig = (max?: number) => !!(area && max && (area[2] - area[0]) * (area[3] - area[1]) > max);
  return [...new Set(missing)].map((sem) => {
    const has = (c: (typeof cards)[number]) => outs(c).some((o) => ['same', 'narrower'].includes(semanticRelation(o, sem, ctx)));
    const rel = (c: (typeof cards)[number]) => outs(c).find((o) => semanticRelation(o, sem, ctx) === 'related');
    // What it would be made from: the inputs of the operators that produce it, and of those that produce these.
    // Where that data exists but not for this area (too large for one request, or outside its coverage), that is
    // the obstacle, and saying "no card produces it" would hide it.
    const need = new Set<string>([sem]);
    const makes = (c: (typeof cards)[number]) => outs(c).some((o) => [...need].some((n) => ['same', 'narrower'].includes(semanticRelation(o, n, ctx))));
    for (let depth = 0, grew = true; depth < 4 && grew; depth++) {
      grew = false;
      for (const c of cards) {
        if (!c.invocable?.inputs.length || c.invocable.binding.protocol === 'catalog' || !makes(c)) continue;
        const pair = (c.extensions as Record<string, { quantity?: unknown }> | undefined)?.pair?.quantity;
        for (const x of [...c.invocable.inputs.map((p) => p.semantic), typeof pair === 'string' ? pair : undefined]) if (x && x !== '*' && !need.has(x)) { need.add(x); grew = true; }
      }
    }
    const obstacle = (c: (typeof cards)[number]) => misses(c.discoverable.coverage.bbox) || tooBig(c.invocable?.maxAreaDeg2);
    const source = (c: (typeof cards)[number]) => c.invocable?.binding.protocol !== 'catalog' && c.type === 'data';
    const direct = cards.filter((c) => source(c) && has(c) && obstacle(c));
    // Only when nothing that covers the area provides the same input: otherwise that input is not what is missing.
    const upstream = direct.length ? [] : cards.filter((c) => source(c) && !has(c) && makes(c) && obstacle(c)
      && !cards.some((o) => source(o) && !obstacle(o) && outs(o).some((x) => outs(c).some((y) => ['same', 'narrower'].includes(semanticRelation(x, y, ctx))))));
    return {
      semantic: sem,
      label: getConcept(sem)?.label,
      catalogOnly: cards.filter((c) => c.invocable?.binding.protocol === 'catalog' && has(c)).slice(0, 4).map((c) => ({ id: c.id, name: nm(c) })),
      elsewhere: [...direct, ...upstream].slice(0, 4)
        .map((c) => ({ id: c.id, name: nm(c), coverage: c.discoverable.coverage.description?.en, ...(tooBig(c.invocable?.maxAreaDeg2) ? { maxAreaDeg2: c.invocable!.maxAreaDeg2 } : {}) })),
      related: cards.filter((c) => c.invocable?.binding.protocol !== 'catalog' && rel(c)).slice(0, 4).map((c) => ({ id: c.id, name: nm(c), semantic: rel(c)! })),
      directory: findResources({ concept: sem, limit: 8 }).map(({ concepts: _c, ...r }) => r),
      requirement: requirementFor(sem, task, cards),
    };
  });
}

/** Which of the session's selected assets the plan uses, and why the others are not in it. */
export function assetNote(task: TaskSpec, plan: Plan): string | null {
  const chosen = task.assets ?? [];
  if (!chosen.length) return null;
  const used = new Set([...plan.steps.map((s) => s.cardId), ...plan.steps.flatMap((s) => Object.values(s.inputs).map((r) => cardRef(r)?.id).filter((x): x is string => !!x))]);
  const name = (id: string) => getCard(id)?.discoverable.name.en ?? id;
  const yes = chosen.filter((id) => used.has(id)), no = chosen.filter((id) => !used.has(id));
  const why = (id: string) => {
    const c = getCard(id);
    if (!c) return 'no longer in the catalogue';
    if (c.invocable?.binding.protocol === 'catalog') return 'catalogue entry only, it cannot run here';
    const b = c.discoverable.coverage.bbox, a = task.area.value?.bbox;
    if (a && b && (b[2] < a[0] || b[0] > a[2] || b[3] < a[1] || b[1] > a[3])) return 'it does not cover the task area';
    if (a && b && c.type === 'data' && !(b[0] <= a[0] && b[1] <= a[1] && b[2] >= a[2] && b[3] >= a[3])) return 'it covers only part of the task area, so data covering all of it was used';
    return 'no step of this plan takes what it provides';
  };
  return [yes.length ? `Selected assets used: ${yes.map(name).join(', ')}.` : '', no.length ? `Selected assets not used: ${no.map((id) => `${name(id)} (${why(id)})`).join('; ')}.` : ''].filter(Boolean).join(' ');
}

/** The form a card providing `sem` usually takes (from cards that provide it anywhere), with the task's area and period. */
function requirementFor(sem: string, task: TaskSpec, cards: ReturnType<typeof visibleCards>): NonNullable<Gap['requirement']> {
  const port = cards.flatMap((c) => c.invocable?.outputs ?? []).find((o) => o.semantic === sem || o.semantic?.startsWith(`${sem}.`));
  const tv = task.time.value as { start?: string; end?: string } | null;
  return {
    semantic: sem,
    kind: port?.kind ?? 'vector',
    ...(port?.geometry ? { geometry: port.geometry } : {}),
    ...(task.area.value?.name ? { area: task.area.value.name } : {}),
    ...(task.area.value?.bbox ? { bbox: task.area.value.bbox } : {}),
    ...(tv?.start || tv?.end ? { period: `${tv?.start?.slice(0, 10) ?? '…'} – ${tv?.end?.slice(0, 10) ?? '…'}` } : {}),
  };
}

function finish(task: TaskSpec, plan: Plan, report: ValidationReport, attempts: Attempt[], planner: 'llm' | 'template'): PlanResult {
  const note = assetNote(task, plan);
  if (note && !plan.assumptions.includes(note)) plan.assumptions.push(note);
  state.plans.push(plan);
  record(task, report, true);
  return { status: 'ok', planner, plan, report, attempts, questions: [] };
}

function record(task: TaskSpec, report: ValidationReport | null, discovered: boolean) {
  if (!state.tasks.some((t) => t.id === task.id)) state.tasks.push(task);
  const m = state.metrics;
  m.discovery.total++;
  if (discovered) m.discovery.ok++;
  if (report) {
    m.composability.total++;
    if (report.ok) m.composability.ok++;
    else m.failures.contract_incompatible++;
  } else if (!discovered) {
    m.failures.intent_unclear++;
  }
  save();
}

/** Topological order with readable ids s1…sn. */
export function normalize(plan: Plan): Plan {
  const order = topoOrder(plan);
  if (!order) return plan;
  const rename = new Map(order.map((s, i) => [s.id, /^s\d+$/.test(s.id) ? `s${i + 1}` : s.id]));
  const fix = (r: string) => (r.startsWith('step:') ? `step:${rename.get(r.slice(5).split('.')[0]) ?? r.slice(5).split('.')[0]}.${r.split('.').slice(1).join('.')}` : r);
  const id = (x: string) => rename.get(x) ?? x;
  return {
    ...plan,
    steps: order.map((s) => ({ ...s, id: rename.get(s.id)!, inputs: Object.fromEntries(Object.entries(s.inputs).map(([k, v]) => [k, fix(v)])) })),
    ...(plan.groups ? { groups: plan.groups.map((g) => ({ ...g, steps: g.steps.map(id) })) } : {}),
    ...(plan.fallbacks ? { fallbacks: plan.fallbacks.map((f) => ({ ...f, step: id(f.step), use: id(f.use) })) } : {}),
  };
}
