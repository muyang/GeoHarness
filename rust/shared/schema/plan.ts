import { z } from 'zod';

/**
 * Plan π: a DAG of GeoCard invocations.
 * Input references:
 *   "step:<stepId>.<outputPort>"  output of an earlier step
 *   "card:<cardId>"               a data card used directly (its first output)
 *   "task:<field>"                a TaskSpec value, e.g. "task:area"
 *   "card:<dataCardId>@<period>"  the card read for its own period: "@2010", "@2010-03-01/2010-05-31" or "@latest"
 *                                 (one side of a change between two periods; see shared/ref.ts)
 * Inside a loop (Plan.groups, see shared/plan/expand.ts):
 *   "card:<dataCardId>@each"      the card read for the loop's current period
 *   "step:<stepId>.<port>[]"      from outside the loop: the port in every iteration, as a list (a `many` input)
 *   "step:<stepId>.<port>[0]"     from outside the loop: one iteration (negative counts from the end: [-1] = last)
 */
export const InputRef = z
  .string()
  .regex(/^(step:[A-Za-z0-9_-]+\.[A-Za-z0-9_]+(\[(-?\d+)?\])?|card:gc:[a-z]+\/[a-z0-9._-]+(@(\d{4}|latest|each|\d{4}-\d{2}-\d{2}\/\d{4}-\d{2}-\d{2}))?|task:[a-z_]+)$/)
  .meta({ id: 'InputRef' });

export const PlanStep = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_-]+$/),
    cardId: z.string(),
    version: z.string().optional(),
    title: z.string().optional(),
    inputs: z.record(z.string(), InputRef).default({}),
    params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
    /** Why the planner chose this card (shown to the user). */
    rationale: z.string().optional(),
    /** Canvas position for manual orchestration. */
    position: z.object({ x: z.number(), y: z.number() }).optional(),
  })
  .meta({ id: 'PlanStep' });
export type PlanStep = z.infer<typeof PlanStep>;

export const PlanGroup = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_-]+$/),
    /** The loop body: these steps run once per value; refs between them stay within one iteration. */
    steps: z.array(z.string()).min(1),
    /** "period": values are periods ("2010", "latest", "2015-03-01/2015-05-31"), used by card refs "@each".
     *  "param": values replace step parameters set to "$each". */
    over: z.enum(['period', 'param']).default('period'),
    values: z.array(z.union([z.string(), z.number()])).min(1).max(40),
    title: z.string().optional(),
  })
  .meta({ id: 'PlanGroup' });
export type PlanGroup = z.infer<typeof PlanGroup>;

export const PlanFallback = z
  .object({
    /** The step consumers read; `use` stands in for it when it fails. */
    step: z.string(),
    /** The alternative step: same outputs; it and the steps only it needs stay on standby until required. */
    use: z.string(),
    /** "failed" (the step failed), or "check:<name>" (that check of the step did not pass). */
    when: z.array(z.string().regex(/^(failed|check:[A-Za-z0-9_.:-]+)$/)).min(1).default(['failed']),
    note: z.string().optional(),
  })
  .meta({ id: 'PlanFallback' });
export type PlanFallback = z.infer<typeof PlanFallback>;

export const Plan = z
  .object({
    id: z.string(),
    taskId: z.string().optional(),
    /** `case` replays a published case's recipe; it is not a fresh planner output. */
    origin: z.enum(['llm', 'template', 'manual', 'case']),
    /** The case whose recipe this plan replays (set when origin is `case`). */
    caseId: z.string().optional(),
    attempt: z.number().int().positive().default(1),
    steps: z.array(PlanStep),
    /** Assumptions the planner made, carried into the evidence chain. */
    assumptions: z.array(z.string()).default([]),
    /** Loops: run these steps once per value (a period, or a parameter value); see shared/plan/expand.ts. */
    groups: z.array(PlanGroup).optional(),
    /** Alternatives: if `step` fails (or a named check of it fails), `use` (and the steps only it needs) runs instead. */
    fallbacks: z.array(PlanFallback).optional(),
  })
  .meta({ id: 'Plan' });
export type Plan = z.infer<typeof Plan>;

export const IssueCode = z
  .enum([
    'UNKNOWN_CARD',
    'NOT_INVOCABLE',
    'NOT_COMPOSABLE',
    'UNKNOWN_STEP',
    'UNKNOWN_PORT',
    'MISSING_INPUT',
    'CYCLE',
    'KIND_MISMATCH',
    'GEOMETRY_MISMATCH',
    'CRS_MISMATCH',
    'UNIT_MISMATCH',
    'SEMANTIC_MISMATCH',
    'AGGREGATION_INVALID',
    'RESOLUTION_MISMATCH',
    'TEMPORAL_MISMATCH',
    'PLAN_TOO_LARGE',
    'AREA_TOO_LARGE',
    'OUT_OF_COVERAGE',
    'PARTIAL_COVERAGE',
    'VALUE_NOT_NUMERIC',
    'ZONES_DIFFER',
    'PARAM_INVALID',
    'PARAM_MISSING',
    'CARD_UNAVAILABLE',
    'PERMISSION_REQUIRED',
    'OUTPUT_NOT_PRODUCED',
    'TASK_GAP',
    'GROUP_INVALID',
    'FALLBACK_INVALID',
    'WORKFLOW_INVALID',
  ])
  .meta({ id: 'IssueCode' });
export type IssueCode = z.infer<typeof IssueCode>;

export const Issue = z
  .object({
    severity: z.enum(['error', 'warning', 'info']),
    code: IssueCode,
    stepId: z.string().optional(),
    input: z.string().optional(),
    /** Interpolation values for the localized message of this code. */
    params: z.record(z.string(), z.union([z.string(), z.number()])).default({}),
    /** Plain English explanation, for logs and for the LLM. The UI localizes by code + params. */
    message: z.string(),
    /** Machine-applicable fix, e.g. insert a reprojection step or swap a card. */
    fix: z
      .object({
        kind: z.enum(['insert_step', 'replace_card', 'set_param', 'ask_user']),
        cardId: z.string().optional(),
        detail: z.string().optional(),
      })
      .optional(),
  })
  .meta({ id: 'Issue' });
export type Issue = z.infer<typeof Issue>;

export const EdgeState = z.enum(['valid', 'needs_rule', 'incompatible']).meta({ id: 'EdgeState' });

export const ValidationReport = z
  .object({
    ok: z.boolean(),
    issues: z.array(Issue),
    /** Per edge "<stepId>.<input>" state, drives the canvas colours. */
    edges: z.record(z.string(), EdgeState),
    /** Per step: passed check names. */
    passed: z.record(z.string(), z.array(z.string())),
  })
  .meta({ id: 'ValidationReport' });
export type ValidationReport = z.infer<typeof ValidationReport>;
