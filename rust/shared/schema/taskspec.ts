import { z } from 'zod';
import { Bbox, LocalizedText, TimeRange } from './common.ts';

/**
 * TaskSpec: what the user wants, separated from how it will be done.
 * Every field records where its value came from, so the planner can tell
 * a stated requirement from a guess, and ask before guessing when a gap changes the result.
 */
export const FieldStatus = z.enum(['explicit', 'assumption', 'missing']).meta({
  id: 'FieldStatus',
  description: 'explicit = stated by the user or selected on the map; assumption = filled by the planner; missing = unknown',
});
export type FieldStatus = z.infer<typeof FieldStatus>;

export const FieldSource = z.enum(['user', 'map', 'context', 'planner', 'default']).meta({ id: 'FieldSource' });

function field<T extends z.ZodType>(value: T, id: string) {
  return z
    .object({
      value: value.nullable(),
      status: FieldStatus,
      source: FieldSource.optional(),
      /** Why the value was assumed, or what to ask the user. */
      note: LocalizedText.optional(),
      /** True when the gap would change the result: the planner must ask instead of assuming. */
      blocking: z.boolean().default(false),
    })
    .meta({ id });
}

export const AreaValue = z
  .object({
    name: z.string().optional(),
    bbox: Bbox.optional(),
    geojson: z.unknown().optional(),
    /**
     * Gazetteer key of a named place; data nodes filter zones to it, not just to its bbox. ne0:<ISO3> a country,
     * ne1:… a province, grp:<id> a country group (Belt and Road, G20 …), iso:<ISO3>,… an explicit list of countries.
     */
    place: z.string().optional(),
    /** Member countries (ISO3) when the area is a group or a list of countries. */
    countries: z.array(z.string()).optional(),
    /** The country the area lies in (ISO3), when it is one: admin levels are numbered per country. */
    iso3: z.string().optional(),
  })
  .meta({ id: 'AreaValue' });

export const OutputRequirement = z
  .object({
    /** GeoKG concept of the wanted product, e.g. "population.exposed_count". */
    semantic: z.string(),
    form: z.enum(['map', 'table', 'raster', 'vector', 'report', 'number']),
    groupBy: z.string().optional(),
  })
  .meta({ id: 'OutputRequirement' });

export const AcceptanceCriterion = z
  .object({
    id: z.string(),
    text: LocalizedText,
    /** Machine check run against the evidence chain, e.g. "temporal.overlap:flood", "valueKind:count", "output.form:map". */
    check: z.string().optional(),
  })
  .meta({ id: 'AcceptanceCriterion' });

/**
 * One criterion of a multi-criteria task: an indicator per zone and which way it counts.
 * "high" ranks zones with larger values first; "low" ranks smaller values first (e.g. "transit coverage is insufficient").
 */
export const Criterion = z
  .object({
    id: z.string(),
    /** GeoKG concept of the indicator, e.g. "population.density". */
    semantic: z.string(),
    /** Goal template it came from (gives its acceptance checks and parameters). */
    goal: z.string().optional(),
    direction: z.enum(['high', 'low']),
    weight: z.number().min(0).max(10).default(1),
    label: LocalizedText.optional(),
    /** explicit when the user said which way it counts; assumption otherwise. */
    status: FieldStatus.default('explicit'),
    /**
     * Use the change of the indicator between two periods instead of its value ("population grew fast since 2010").
     * Periods are a year ("2010"), a range ("2010-01-01/2010-12-31") or "latest". Both are read from the same data card.
     */
    change: z.object({ from: z.string(), to: z.string(), mode: z.enum(['percent', 'annual_percent', 'absolute', 'trend']).default('percent'), /** Trend: years between periods (default 1). */ every: z.number().int().positive().max(20).optional() }).optional(),
  })
  .meta({ id: 'Criterion' });
export type Criterion = z.infer<typeof Criterion>;

/**
 * How several indicators per zone become one answer:
 * weighted_sum = normalise each criterion to 0–1 (flipped when "low"), weighted mean, optional selection;
 * ratio        = first criterion divided by the second, times `scale` (e.g. hospitals per 100 000 people);
 * change       = one criterion's change between its two periods (e.g. population change by county 2010–2020).
 */
export const Composite = z
  .object({
    /** weighted_sum and ratio need two or more criteria; change takes exactly one (with its `change`). */
    method: z.enum(['weighted_sum', 'ratio', 'change']),
    criteria: z.array(Criterion).min(1).max(6),
    normalize: z.enum(['minmax', 'rank']).default('minmax'),
    select: z.object({ rule: z.enum(['top_n', 'top_share']), value: z.number().positive() }).optional(),
    scale: z.number().positive().optional(),
  })
  .meta({ id: 'Composite' });
export type Composite = z.infer<typeof Composite>;

export const TaskSpec = z
  .object({
    id: z.string(),
    lang: z.string().default('en'),
    utterance: z.string(),
    /** GeoKG concept of the goal, e.g. "flood.exposure" or "accessibility.transit_coverage". */
    goal: field(z.string(), 'GoalField'),
    area: field(AreaValue, 'AreaField'),
    time: field(TimeRange, 'TimeField'),
    outputs: field(z.array(OutputRequirement), 'OutputsField'),
    /** Named inputs the user pinned, e.g. {"flood_extent": "gc:data/s1-flood-mask"}. */
    data: field(z.record(z.string(), z.string()), 'DataField'),
    /** Task-specific parameters, e.g. {"walk_minutes": 10}. */
    params: field(z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])), 'ParamsField'),
    acceptance: z.array(AcceptanceCriterion).default([]),
    /** Multi-criteria tasks: the indicators, their direction and weight, and how they combine. */
    composite: field(Composite, 'CompositeField').optional(),
    /** Single-indicator tasks: keep only some zones ("the 10 lowest", "top 5"). Multi-criteria tasks use composite.select. */
    select: z.object({ rule: z.enum(['top_n', 'bottom_n']), value: z.number().int().positive() }).optional(),
    /**
     * The case this task is reproducing. A case is a recipe, not a TaskSpec: when this is set the planner replays
     * the case instead of reading the question afresh, and the Workbench/report keep the link back to the story.
     */
    caseId: z.string().optional(),
    /**
     * Assets the user chose for this session (favourite cards selected in the chat or on the canvas): the planner
     * prefers them where their contract fits, and says which it used and which it could not.
     */
    assets: z.array(z.string()).optional(),
    /**
     * The fields of GIS application the task belongs to (ids of expert skills, e.g. "disaster-emergency"): chosen
     * by the model or from the task's words and goals. The planner and the diagnosis read the task with that
     * field's methods, defaults and cautions.
     */
    expertise: z.array(z.string()).optional(),
    /**
     * How the question was understood: by the language model (with the conversation, the goal catalogue, the GeoKG
     * and the gazetteer as context) or by the rules alone, the question restated in full, and what the rules checked.
     */
    interpretation: z
      .object({
        by: z.enum(['llm', 'rules']),
        canonical: z.string().optional(),
        assumptions: z.array(z.string()).default([]),
        checks: z.array(z.string()).default([]),
      })
      .optional(),
    /**
     * What kind of question this is and how settled it is. `ask`: show (features or an image as they are), measure
     * (a value per zone), rank (the top or bottom few), compare (places or periods side by side), change (between two
     * periods), relate (several indicators combined), find (where something holds). `phase`: explore while the goal
     * or a field that changes the result is still open, defined once the task can be planned as stated.
     */
    intent: z.object({ ask: z.enum(['show', 'measure', 'rank', 'compare', 'change', 'relate', 'find']), phase: z.enum(['explore', 'defined']) }).optional(),
    /** Where the task stands in its session: a new task, a variation of the one before, a completion of it, or one part of a compound question. */
    relation: z.object({ kind: z.enum(['new', 'follow_up', 'supplement', 'part']), of: z.string().optional() }).optional(),
    /**
     * How large the task is. `chat`: one person answers it in a session. `work`: it has grown into several pieces of
     * work (many countries, many years, several indicators, several questions): better split into parts that members
     * of the project take, run and merge. `split` is the suggested way to cut it (the team board's split).
     */
    scope: z
      .object({
        level: z.enum(['chat', 'work']),
        score: z.number(),
        reasons: z.array(LocalizedText).default([]),
        split: z.object({ by: z.enum(['year', 'place', 'manual']), values: z.array(z.string()).default([]) }).optional(),
      })
      .optional(),
    createdAt: z.string(),
  })
  .meta({ id: 'TaskSpec' });
export type TaskSpec = z.infer<typeof TaskSpec>;
export type TaskField = TaskSpec['goal'];

export const TASK_FIELDS = ['goal', 'area', 'time', 'outputs', 'data', 'params'] as const;
export type TaskFieldName = (typeof TASK_FIELDS)[number];

/** Fields the user must settle before planning can produce a trustworthy plan. */
export function blockingGaps(spec: TaskSpec): TaskFieldName[] {
  return TASK_FIELDS.filter((f) => spec[f].blocking && spec[f].status !== 'explicit');
}
