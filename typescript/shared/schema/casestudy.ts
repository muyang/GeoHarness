import type { LocalizedText } from './common.ts';
import type { Plan } from './plan.ts';
import type { TaskSpec } from './taskspec.ts';

/**
 * A case study: what was learned from one accepted run and how to repeat it. It corresponds to a TaskSpec without
 * being one. A TaskSpec is what one person asked for once; a case keeps that request as it was (`frozen`), says
 * which of its values a reader may change (`params`), and tells the story around it (question, method, findings,
 * limits). "Reproduce" fills `params` with the reader's values and yields a new TaskSpec and the plan that ran.
 */

/** A value of the original task or plan a reader may change when reproducing. */
export interface CaseParam {
  /** "area" (the study area), "task.<name>" (a task parameter) or "step.<stepId>.<name>" (a step parameter). */
  key: string;
  type: 'int' | 'number' | 'enum' | 'string' | 'boolean' | 'area';
  default: number | string | boolean;
  options?: (number | string)[];
  min?: number;
  max?: number;
  unit?: string;
  label: { en: string; 'zh-CN': string };
}

export interface CaseChapter { id: string; title: { en: string; 'zh-CN': string }; steps: string[]; reruns: boolean }

/** A card the case reads or runs, and whether a reader outside the project can use it. */
export interface CaseInput { id: string; name: string; type: string; version?: string; license?: string; provider?: string; open: boolean; why?: string }

/** The accepted run as it was, kept with the case: read-only. */
export interface CaseFrozen {
  task: TaskSpec;
  plan: Pick<Plan, 'steps' | 'groups' | 'fallbacks' | 'assumptions'>;
  run: { id: string; createdAt: string; digest?: string; acceptedBy?: string };
  evidence: { step: string; card: string; node: string; status: string; checks: number; passed: number; seconds: number }[];
  results: { summary: string[]; top: { name: string; value: number }[]; bottom: { name: string; value: number }[]; zones: number; unit?: string }[];
  acceptance: { text: LocalizedText; ok: boolean }[];
  caveats: string[];
  assumptions: string[];
  citations: { name: string; version: string; provider: string; license: string; doi?: string; uri: string }[];
}

/**
 * review  = waiting in the review queue (with its workflow card);
 * public  = approved: listed under "Cases & solutions" for everyone, and a CaseStudy in the knowledge graph;
 * draft   = sent back by a reviewer: the author can change it and submit again;
 * project = kept inside its project, because it rests on cards people outside the project cannot use.
 */
export type CaseStatus = 'review' | 'public' | 'draft' | 'project';

export interface CaseStudy {
  id: string;
  /** The workflow card that carries the method (reviewed together with the case). */
  workflowId: string;
  runId: string;
  projectId?: string;
  userId: string;
  author: string;
  status: CaseStatus;
  /** Field of GIS application (an expert skill id), from the task. */
  field?: string;
  goal?: string;
  /** GeoKG concept of the main result. */
  concept?: string;
  lang: string;
  title: LocalizedText;
  question: LocalizedText;
  method: LocalizedText;
  findings: LocalizedText;
  limits: LocalizedText;
  references: string[];
  license: string;
  area?: string;
  period?: string;
  params: CaseParam[];
  chapters: CaseChapter[];
  inputs: CaseInput[];
  frozen: CaseFrozen;
  /** The run's result published as a data card, when there is one. */
  resultCard?: string;
  createdAt: string;
  updatedAt: string;
  review?: { decision: 'approve' | 'reject'; note: string; by: string; at: string };
}

/** A check a reviewer sees next to a case. */
export interface CaseCheck { id: string; ok: boolean; severity: 'error' | 'warning' | 'info'; text: string }
