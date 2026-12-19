import { z } from 'zod';
import { LocalizedText } from './common.ts';

/** Dynamic state of a GeoCard on a node. Served by the state service, never stored in the card. */
export const LiveState = z
  .object({
    cardId: z.string(),
    version: z.string(),
    nodeId: z.string(),
    availability: z.enum(['online', 'busy', 'offline']),
    permission: z.enum(['granted', 'request', 'denied']),
    quota: z.object({ remaining: z.number(), limit: z.number(), period: z.string() }).optional(),
    queueDepth: z.number().int().nonnegative().default(0),
    latencyMsP50: z.number().optional(),
    checkedAt: z.string(),
  })
  .meta({ id: 'LiveState' });
export type LiveState = z.infer<typeof LiveState>;

export const GeoNode = z
  .object({
    id: z.string(),
    role: z.enum(['owner', 'peer']),
    org: z.string().optional(),
    endpoint: z.string(),
    status: z.enum(['online', 'busy', 'pending', 'offline']),
    compute: z.array(z.enum(['cpu', 'gpu'])).default(['cpu']),
    broadcast: z.enum(['private', 'public']),
    hosted: z.array(z.string()).default([]),
    /** Kept in the network but not used for planning or runs (admin). */
    disabled: z.boolean().optional(),
    /** Publishes its own GeoCards (catalog.cards); cards imported into the marketplace. */
    catalog: z.object({ cards: z.number(), live: z.boolean(), rejected: z.number() }).optional(),
    /** An API key for this node is configured on the server (the key itself is never sent). */
    keyed: z.boolean().optional(),
  })
  .meta({ id: 'GeoNode' });
export type GeoNode = z.infer<typeof GeoNode>;

export const FailureClass = z
  .enum(['intent_unclear', 'missing_resource', 'contract_incompatible', 'execution_failed', 'result_unacceptable'])
  .meta({ id: 'FailureClass' });
export type FailureClass = z.infer<typeof FailureClass>;

export const Check = z
  .object({ name: z.string(), ok: z.boolean(), detail: z.string().optional() })
  .meta({ id: 'Check' });

export const MoveRecord = z.object({
  what: z.string(), label: z.string(), cardId: z.string().optional(), from: z.string(), to: z.string(),
  policy: z.enum(['open', 'ask', 'stay']),
  /** open: the data's policy allows copies; same_domain: both nodes are run by the same party; grant: the owner approved;
   * summary: figures per zone made from data that itself did not move. */
  basis: z.enum(['open', 'grant', 'same_domain', 'summary']),
  grant: z.string().optional(),
});
export const Evidence = z
  .object({
    stepId: z.string(),
    cardId: z.string(),
    version: z.string(),
    nodeId: z.string(),
    status: z.enum(['ok', 'failed', 'skipped']),
    startedAt: z.string(),
    finishedAt: z.string(),
    checks: z.array(Check),
    outputs: z.record(
      z.string(),
      z.object({
        uri: z.string(),
        summary: z.string(),
        geojson: z.unknown().optional(),
        /** Download link for the full output written by the node. */
        file: z.string().optional(),
        /** Raster preview for the map: PNG + its WGS84 corners (TL, TR, BR, BL). */
        raster: z.object({ url: z.string(), coordinates: z.array(z.array(z.number())) }).optional(),
        style: z.unknown().optional(),
        total: z.number().optional(),
        /** First rows of a tabular output (JSON results of factory nodes, parity reports). */
        table: z.object({ columns: z.array(z.string()), rows: z.array(z.array(z.unknown())) }).optional(),
        /** Re-run vs recorded series, e.g. an economic-value curve. */
        chart: z.object({ x: z.array(z.number().nullable()), xLabel: z.string().optional(), yLabel: z.string().optional(), series: z.array(z.object({ name: z.string(), y: z.array(z.number().nullable()) })) }).optional(),
        /** The files stay on this node (restricted data in another shape): a summary only, no preview or download. */
        keptOn: z.string().optional(),
      }),
    ),
    assumptions: z.array(z.string()).default([]),
    /** True only for evidence produced without a real GeoNode (kept for older runs). */
    simulated: z.boolean().default(false),
    /** Reused from an earlier run with the same card version, inputs, parameters, area and period. */
    cachedFrom: z.string().optional(),
    /** This step failed (or failed a guarded check) and the named fallback step stood in for it. */
    replacedBy: z.string().optional(),
    /** A fallback that was not needed: kept ready, not run. */
    standby: z.boolean().optional(),
    /** Calls made for this step when more than one was needed (transient failures retried). */
    attempts: z.number().int().optional(),
    /**
     * The step ran on another node that carries the same operator (same library version), not on the operator's own:
     * the requester's own node (`own`), or an admitted community node because the operator's node was down (`offline`),
     * had no free slot (`busy`), or stopped answering during the call (`failover`). Only steps whose inputs are all
     * free to move are sent elsewhere.
     */
    replica: z.object({ home: z.string(), why: z.enum(['own', 'offline', 'busy', 'failover']) }).optional(),
    error: z.string().optional(),
    /** Movement control (server/movement.ts): where the step ran and why, what moved between nodes and on what basis. */
    movement: z
      .object({
        /** The operator's usual node, when the step ran elsewhere because its data may not move. */
        planned: z.string().optional(),
        moves: z.array(MoveRecord).optional(),
        /** Cards read where they are, without leaving their node. */
        inPlace: z.array(z.string()).optional(),
        /** The outputs were left on the node. */
        kept: z.boolean().optional(),
        /** What stopped the run: moves the policy forbids or the owner has not approved. */
        needs: z.array(z.unknown()).optional(),
      })
      .optional(),
  })
  .meta({ id: 'Evidence' });
export type Evidence = z.infer<typeof Evidence>;

export const Run = z
  .object({
    id: z.string(),
    taskId: z.string(),
    planId: z.string(),
    status: z.enum(['running', 'succeeded', 'failed', 'accepted', 'rejected', 'cancelled']),
    evidence: z.array(Evidence),
    acceptance: z.record(z.string(), z.boolean()).default({}),
    failure: FailureClass.optional(),
    publishedWorkflow: z.string().optional(),
    /** The case study made from this run (shared/schema/casestudy.ts). */
    publishedCase: z.string().optional(),
    /** Batch (sweep or compound task) this run belongs to, and its label there, e.g. "year=2020". */
    batch: z.string().optional(),
    label: z.string().optional(),
    /** Run this one re-executes (reproducibility). */
    rerunOf: z.string().optional(),
    /** Interrupted job this run resumed (finished steps reused from the step cache). */
    resumeOf: z.string().optional(),
    /** Wall time against the steps' total work; the critical path is the chain of steps that bounded it. */
    timing: z.object({ wallMs: z.number(), workMs: z.number(), criticalPath: z.array(z.string()), criticalMs: z.number(), parallel: z.number() }).optional(),
    userId: z.string().optional(),
    projectId: z.string().optional(),
    /** Chat session that started the run. */
    sessionId: z.string().optional(),
    createdAt: z.string(),
  })
  .meta({ id: 'Run' });
export type Run = z.infer<typeof Run>;

/** The four separately reported success rates. A single blended number hides where the system fails. */
export const Metrics = z
  .object({
    discovery: z.object({ ok: z.number(), total: z.number() }),
    composability: z.object({ ok: z.number(), total: z.number() }),
    execution: z.object({ ok: z.number(), total: z.number() }),
    acceptance: z.object({ ok: z.number(), total: z.number() }),
    failures: z.record(FailureClass, z.number()),
  })
  .meta({ id: 'Metrics' });
export type Metrics = z.infer<typeof Metrics>;

export const KgConcept = z
  .object({
    id: z.string(),
    label: LocalizedText,
    broader: z.array(z.string()).default([]),
    /** Related is NOT equivalent: related concepts help retrieval, contracts decide substitution. */
    related: z.array(z.string()).default([]),
    alignment: z.enum(['aligned', 'review']).default('aligned'),
  })
  .meta({ id: 'KgConcept' });
export type KgConcept = z.infer<typeof KgConcept>;
