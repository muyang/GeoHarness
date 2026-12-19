import type { Hit } from './search.ts';
import { useSyncExternalStore } from 'react';
import type { Plan, Run, TaskSpec, ValidationReport } from '../../../shared/schema/index.ts';

export interface Attempt { n: number; origin: Plan['origin']; plan: Plan | null; report: ValidationReport | null; questions: string[]; repaired: string[]; note?: string }
export interface PlanResult { /** Steps that already have a result from an earlier run and will be reused. */ reuse?: { step: string; runId: string; at: string }[]; /** Steps of the run in all (a repeated plan step counts once per repeat): what `reuse` is counted against. */ runSteps?: number; /** The task as rebuilt by the server, when its stored goal no longer exists. */ task?: TaskSpec; /** The task's size, judged with the plan in hand. */ scope?: TaskSpec['scope']; status: 'ok' | 'needs_input' | 'failed'; planner: 'llm' | 'template' | 'manual'; plan: Plan | null; report: ValidationReport | null; attempts: Attempt[]; questions: string[]; notice?: string; gaps?: Gap[]; method?: PlanMethodView }
/** What no known resource could provide ("not found among known resources", never "does not exist"). */
export interface Gap {
  semantic: string; label?: Record<string, string>; catalogOnly: { id: string; name: string }[]; elsewhere: { id: string; name: string; coverage?: string; maxAreaDeg2?: number }[]; related: { id: string; name: string; semantic: string }[];
  /** Open sources from the resource directory, best match first. */
  directory?: {
    id: string; name: string; provider: string; url: string; coverage: string; formats: string; license: string; access: string; note?: string; match: string;
    /** An entry of a node's data list: the agent can have the node fetch it. */
    node?: { id: string; entry: string; card: string; state: string; pct: number | null; error?: string | null; position?: number | null; name_zh?: string; tiles?: string };
  }[];
  /** What the user could upload instead. */
  requirement?: { semantic: string; kind: string; geometry?: string; area?: string; bbox?: number[]; period?: string };
}
/** A question or a search answered without a TaskSpec (server/planner/intent.ts). */
export interface AnswerView {
  intent: 'query' | 'retrieval'; text: string; by: 'llm' | 'rules';
  places: { key: string; kind: string; name: string; bbox: [number, number, number, number]; parent?: string; members?: { iso3: string; name: string }[]; source?: string; as_of?: string }[];
  /** What the platform's search found for the message (cards, open sources, geo-entities). */
  hits?: Hit[];
  /** Answers saved before the one search: cards and open sources as two lists. */
  cards?: { id: string; type: string; name: string; provider: string; coverage?: string }[];
  resources?: { name: string; url: string; provider: string }[];
  followUps: string[];
  /** GeoKG knowledge the answer rests on (server/kg): published case studies with their papers, GIS methods and pitfalls. */
  kg?: KgAnswerView;
}
export interface KgPaper { doi: string; title: string; authors?: string; year?: number; url?: string; venue?: string; cited_by?: number }
export interface KgAnswerView {
  cases: { id: string; name: string; summary: string; example?: string; papers: KgPaper[] }[];
  knowledge: { id: string; cls: string; name: string; text: string }[];
  /** Open data a peer's discovery found: not reviewed, not on the platform. */
  discovered?: { id: string; title: string; url?: string; licence?: string; papers: string[]; ready: boolean; reasons: string[] }[];
}
/** The published method a plan follows (GeoKG case study), shown on the plan card. */
export interface PlanMethodView {
  case: string; name: { en: string; 'zh-CN'?: string }; summary?: { en: string; 'zh-CN'?: string }; caveats?: { en: string; 'zh-CN'?: string };
  papers: KgPaper[]; methods: { id: string; name?: { en: string; 'zh-CN'?: string } }[];
}
/** What the chat can do to recover from a failure (server/diagnose.ts). */
export type DiagAction = { kind: 'draw_box'; grid?: boolean } | { kind: 'level'; concept: string } | { kind: 'retry' } | { kind: 'open'; page: 'network' | 'market' } | { kind: 'ask'; text: string };
/** Why something failed and what to do next. */
export interface DiagView { stage: 'parse' | 'plan' | 'run'; cause: string; suggestions: string[]; actions: { label: string; action: DiagAction }[]; detail: string; by: 'rules' | 'llm' | 'none'; step?: string; source?: 'llm' }
export interface ChatMsg { role: 'user' | 'system'; text: string; runId?: string; answer?: AnswerView; diag?: DiagView }

interface AppState {
  /** Saved chat session this state belongs to (null: not saved yet). */
  session?: { id: string; projectId: string } | null;
  chat: ChatMsg[];
  task: TaskSpec | null;
  planResult: PlanResult | null;
  /** Plan handed to the manual canvas (legacy; the canvas keeps its own state). */
  canvasPlan: Plan | null;
  /** Card ids sent to the canvas from the marketplace or a card page. */
  canvasAdd?: string[];
  /** A question sent to the chat from another page (a case study's example on the knowledge graph page). */
  pendingAsk?: string | null;
  /** Words from the search box, for Knowledge services to search when it opens. */
  pendingSearch?: string | null;
  lastRun: Run | null;
  /** Background job of the current task (run, sweep or compound batch). */
  jobId?: string | null;
  /** Parts of a compound question, each with its own task, plan and run. */
  subtasks?: SubTask[];
  /** Favourite cards selected as assets of this session: candidates on the canvas, context for the agent and planner. */
  assets?: string[];
  /** Comparison across the items of the last batch (sweep or compound). */
  compare?: Compare | null;
}
export interface SubTask { label: string; task: TaskSpec; planResult: PlanResult | null; run: Run | null; runId?: string }
export interface Compare { zones: string[]; series: { label: string; runId?: string; values: Record<string, number> }[] }
export interface JobView {
  id: string; kind: 'run' | 'sweep' | 'compound' | 'rerun'; status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted'; vary?: string; error?: string;
  resumeOf?: string; resumedBy?: string;
  items: { label: string; taskId: string; planId: string; steps: number; runId?: string; status?: Run['status'] | 'interrupted'; done: number; current?: string; running?: string[]; waiting?: Record<string, { s: number; node: string }>; cached: number }[];
}

const KEY = 'gh.app';
let s: AppState = (() => {
  try { return { chat: [], task: null, planResult: null, canvasPlan: null, lastRun: null, ...JSON.parse(sessionStorage.getItem(KEY) ?? '{}') }; }
  catch { return { chat: [], task: null, planResult: null, canvasPlan: null, lastRun: null }; }
})();
const subs = new Set<() => void>();

export function update(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)) {
  s = { ...s, ...(typeof patch === 'function' ? patch(s) : patch) };
  sessionStorage.setItem(KEY, JSON.stringify(s));
  subs.forEach((f) => f());
}
export const getApp = () => s;
export function useApp(): AppState {
  return useSyncExternalStore((f) => (subs.add(f), () => subs.delete(f)), () => s);
}
