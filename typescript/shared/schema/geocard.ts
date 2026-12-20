import { z } from 'zod';
import { Bbox, LocalizedText, SemVer, TimeRange } from './common.ts';
import { PlanFallback, PlanGroup } from './plan.ts';

/**
 * GeoCard: the static capability contract of a resource.
 * Four description levels, each unlocking more of the platform:
 *   1 Discoverable → search and preview
 *   2 Invocable    → can be executed on a GeoNode
 *   3 Composable   → can take part in automatic orchestration (contract checks are possible)
 *   4 Verifiable   → results can be checked against stated quality criteria and reference cases
 * Dynamic facts (availability, quota, queue) are NOT part of the card: see LiveState.
 */

export const GeoCardType = z
  .enum(['data', 'operator', 'model', 'agent', 'skill', 'workflow', 'knowledge'])
  .meta({ id: 'GeoCardType' });
export type GeoCardType = z.infer<typeof GeoCardType>;

export const CardSource = z.enum(['public', 'third_party', 'local']).meta({
  id: 'CardSource',
  description: 'public = reviewed platform product; third_party = adapted external resource; local = personal resource',
});

export const CardStatus = z.enum(['draft', 'prerelease', 'review', 'public', 'deprecated']).meta({ id: 'CardStatus' });

/** What travels along an edge. */
export const DataKind = z.enum(['raster', 'vector', 'table', 'scalar', 'text', 'graph', 'document']).meta({ id: 'DataKind' });
export type DataKind = z.infer<typeof DataKind>;

export const GeometryType = z.enum(['point', 'line', 'polygon', 'any']).meta({ id: 'GeometryType' });

/** How values may be aggregated. Summing a density or a ratio is a contract error. */
export const ValueKind = z
  .enum(['count', 'density', 'ratio', 'continuous', 'categorical', 'boolean', 'none'])
  .meta({ id: 'ValueKind' });
export type ValueKind = z.infer<typeof ValueKind>;

export const Port = z
  .object({
    name: z.string(),
    kind: DataKind,
    geometry: GeometryType.optional(),
    /** EPSG code like "EPSG:4326", or "any" when the card accepts every CRS. */
    crs: z.string().optional(),
    /** GeoKG concept id, e.g. "population.count", "flood.extent", "accessibility.walk_service_area". */
    semantic: z.string().optional(),
    valueKind: ValueKind.optional(),
    unit: z.string().optional(),
    resolution: z.object({ value: z.number(), unit: z.string() }).optional(),
    temporal: TimeRange.optional(),
    required: z.boolean().default(true),
    /** Input that takes a list: one value per iteration of a loop (a gathered series, e.g. one table per year). */
    many: z.object({ min: z.number().int().min(1).default(1), max: z.number().int().optional() }).optional(),
    description: LocalizedText.optional(),
    /**
     * Output ports of generic operators take properties from an input (by input name),
     * or the CRS from a parameter ("param:<name>"). Input ports with semantic "*" accept any concept.
     */
    inherit: z
      .object({ semantic: z.string(), valueKind: z.string(), crs: z.string(), resolution: z.string(), geometry: z.string() })
      .partial()
      .optional(),
  })
  .meta({ id: 'Port' });
export type Port = z.infer<typeof Port>;

export const Param = z
  .object({
    name: z.string(),
    type: z.enum(['int', 'number', 'string', 'boolean', 'enum']),
    unit: z.string().optional(),
    default: z.union([z.string(), z.number(), z.boolean()]).optional(),
    enum: z.array(z.string()).optional(),
    min: z.number().optional(),
    max: z.number().optional(),
    required: z.boolean().default(false),
    description: LocalizedText.optional(),
  })
  .meta({ id: 'Param' });
export type Param = z.infer<typeof Param>;

export const Discoverable = z
  .object({
    name: LocalizedText,
    summary: LocalizedText,
    topics: z.array(z.string()).default([]),
    /** GeoKG concepts this card is about (used for retrieval, never as proof of equivalence). */
    concepts: z.array(z.string()).default([]),
    coverage: z
      .object({ bbox: Bbox.optional(), description: LocalizedText.optional(), temporal: TimeRange.optional(),
        /** Vertical extent (GeoCard 1.1 spatial.vertical, ISO EX_VerticalExtent): elevations or depths the data spans. */
        vertical: z.object({ min: z.number().optional(), max: z.number().optional(), unit: z.string().optional(), crs: z.string().optional() }).optional() })
      .default({}),
    provider: z.object({ id: z.string(), name: z.string(), node: z.string().optional() }),
    license: z.string().optional(),
    keywords: z.array(z.string()).default([]),
  })
  .meta({ id: 'Discoverable' });

export const Invocable = z
  .object({
    binding: z.object({
      protocol: z.enum(['geomcp', 'http', 'local', 'catalog']),
      uri: z.string(),
      tool: z.string().optional(),
    }),
    auth: z.enum(['public', 'project', 'request']),
    inputs: z.array(Port).default([]),
    outputs: z.array(Port).min(1),
    params: z.array(Param).default([]),
    /** Largest request area the service accepts, in square degrees (e.g. 9 for live Overpass queries); absent = no limit. */
    maxAreaDeg2: z.number().positive().optional(),
    /** Run policy. Extra attempts after a transient failure (timeout, 5xx, upstream outage); default 2. */
    retries: z.number().int().min(0).max(5).optional(),
    /** Longest one call may take, in seconds; default 600. */
    timeoutS: z.number().positive().max(3600).optional(),
    /** Calls in flight at once, across all runs; cards that share an upstream share a key (e.g. "overpass"). */
    concurrency: z.object({ key: z.string().optional(), max: z.number().int().positive() }).optional(),
  })
  .meta({ id: 'Invocable' });

export const Condition = z
  .object({
    /** Machine-checkable id understood by the validator, e.g. "crs.equal_area", "network.covers_inputs". */
    check: z.string().optional(),
    text: LocalizedText,
  })
  .meta({ id: 'Condition' });

export const Composable = z
  .object({
    /** The precise meaning of the main output, as a GeoKG concept. Required for automatic orchestration. */
    outputSemantics: z.string(),
    preconditions: z.array(Condition).default([]),
    postconditions: z.array(Condition).default([]),
    /** What happens to the CRS: keep input CRS, or always produce the given one. */
    crsBehavior: z.union([z.literal('preserve'), z.string().regex(/^EPSG:\d+$/)]).default('preserve'),
    aggregation: z.enum(['sum', 'mean', 'area_weighted_sum', 'max', 'min', 'none']).optional(),
  })
  .meta({ id: 'Composable' });

export const Verifiable = z
  .object({
    applicability: LocalizedText,
    qualityCriteria: z.array(Condition).default([]),
    validationMethod: LocalizedText.optional(),
    referenceCases: z
      .array(z.object({ id: z.string(), description: LocalizedText, expected: z.record(z.string(), z.unknown()).optional() }))
      .default([]),
    reports: z.array(z.object({ title: z.string(), uri: z.string() })).default([]),
  })
  .meta({ id: 'Verifiable' });

export const Evaluation = z
  .object({
    platformScore: z.number().min(0).max(5).optional(),
    communityRating: z.number().min(0).max(5).optional(),
    ratings: z.number().int().nonnegative().default(0),
    runs: z.number().int().nonnegative().default(0),
    successRate: z.number().min(0).max(1).optional(),
  })
  .meta({ id: 'Evaluation' });

export const GeoCard = z
  .object({
    /** Stable id, e.g. "gc:operator/zonal-stats". */
    id: z.string().regex(/^gc:[a-z]+\/[a-z0-9._-]+$/),
    version: SemVer,
    type: GeoCardType,
    source: CardSource,
    status: CardStatus,
    discoverable: Discoverable,
    invocable: Invocable.optional(),
    composable: Composable.optional(),
    verifiable: Verifiable.optional(),
    /** Domain extensions keyed by "<domain>/<version>", e.g. "transport/0.3". Kept out of the common contract. */
    extensions: z.record(z.string(), z.record(z.string(), z.unknown())).default({}),
    evaluation: Evaluation.default({ ratings: 0, runs: 0 }),
    /** For workflow cards: the reusable method (steps, contracts, acceptance checks). */
    workflow: z.lazy(() => WorkflowBody).optional(),
    /** Small preview, e.g. GeoJSON for the map. Large payloads are referenced by URI. */
    preview: z.object({ geojson: z.unknown().optional(), uri: z.string().optional(), raster: z.object({ url: z.string(), coordinates: z.array(z.array(z.number())) }).optional() }).optional(),
  })
  .meta({ id: 'GeoCard' });
export type GeoCard = z.infer<typeof GeoCard>;

export const WorkflowBody = z
  .object({
    steps: z.array(
      z.object({
        id: z.string(),
        cardId: z.string(),
        version: z.string().optional(),
        inputs: z.record(z.string(), z.string()),
        params: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).default({}),
      }),
    ),
    acceptance: z.array(z.object({ id: z.string(), text: LocalizedText, check: z.string().optional() })).default([]),
    /**
     * Used as one step of a plan, the workflow exposes ports: each input feeds the internal step inputs it lists
     * ("s2.values"), and each output is an internal step's output ("s4.table"). Its loops and fallbacks come along.
     */
    inputs: z.array(z.object({ name: z.string(), to: z.array(z.string()).min(1) })).default([]),
    outputs: z.array(z.object({ name: z.string(), from: z.string() })).default([]),
    groups: z.array(PlanGroup).optional(),
    fallbacks: z.array(PlanFallback).optional(),
    /** Inputs a reuser has to supply, e.g. "task.area". */
    slots: z.array(z.string()).default([]),
  })
  .meta({ id: 'WorkflowBody' });

export type DescriptionLevel = 0 | 1 | 2 | 3 | 4;

/** Highest description level the card fully satisfies. Levels are cumulative. */
export function descriptionLevel(card: Pick<GeoCard, 'discoverable' | 'invocable' | 'composable' | 'verifiable'>): DescriptionLevel {
  if (!card.discoverable?.name || !card.discoverable?.summary) return 0;
  if (!card.invocable) return 1;
  const ports = [...card.invocable.inputs, ...card.invocable.outputs];
  const portsComposable = ports.every(
    (p) => (p.semantic || p.inherit?.semantic) && (p.kind === 'text' || p.kind === 'document' || p.kind === 'scalar' || p.kind === 'table' || p.crs || p.inherit?.crs),
  );
  const paramsComposable = card.invocable.params.every((p) => p.type !== 'number' && p.type !== 'int' ? true : p.unit !== undefined || /count|steps|n_|^k$/.test(p.name));
  if (!card.composable || !portsComposable || !paramsComposable) return 2;
  if (!card.verifiable || card.verifiable.qualityCriteria.length === 0) return 3;
  return 4;
}

export const LEVEL_NAMES = ['undescribed', 'discoverable', 'invocable', 'composable', 'verifiable'] as const;
