import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname } from 'node:path';
import { slimRuns } from './slim.ts';
import type { CaseStudy } from '../shared/schema/casestudy.ts';
import { randomUUID } from 'node:crypto';
import type { GeoCard, GeoNode, KgConcept, Metrics, Plan, Run, TaskSpec } from '../shared/schema/index.ts';
import { CARDS, CONCEPTS, NODES } from './seed.ts';
import { ctxProject, ctxUser } from './context.ts';
import type { PlanTier } from './plans.ts';

export interface Settings {
  llm: { enabled: boolean; provider: string; model: string; effort: 'low' | 'medium' | 'high' | 'xhigh' | 'max'; maxAttempts: number; baseUrls?: Record<string, string>; models?: Record<string, string> };
  planning: { knownCardsOnly: boolean; useKg: boolean; validateBeforeRun: boolean; askBeforeAssume: boolean; /** Admitted community GeoNodes that carry the platform's operators take steps when the platform's node is busy or down (default true). */ replicas?: boolean; /** Deterministic contract planner first; the LLM only when it cannot plan (default true). */ contractFirst?: boolean; /** Keep a fallback step ready where another open source of the same data covers the area (default true). */ fallbacks?: boolean; /** At run time, replan a failed step with another source of the same data (default true). */ replan?: boolean };
  map: { service: 'geolibre' | 'custom'; geomcp: string; basemap: 'osm' | 'satellite' | 'terrain'; displayCrs: 'EPSG:3857' | 'EPSG:4326' };
  locale: { replyInInputLanguage: boolean; crossLingualSearch: boolean; metadataFallback: boolean };
  /** Who may create an account: anyone, only with an invitation code, or nobody (server/auth.ts). */
  accounts?: { registration: 'open' | 'invite' | 'closed' };
}

export type Role = 'admin' | 'reviewer' | 'member';
/** Who an account is when it provides nodes and cards: shown with what it publishes. */
export type ProviderKind = 'individual' | 'university' | 'institute' | 'enterprise' | 'cloud';
export interface Profile { displayName?: string; org?: string; kind?: ProviderKind; email?: string; site?: string; about?: string }
export interface User {
  id: string; name: string; passwordHash: string; role: Role; createdAt: string;
  /** Account plan (server/plans.ts): set by an admin, or bought with points for a time; unset: the default for the role. */
  plan?: PlanTier;
  /** When the plan ends (membership time); unset: until an admin changes it. */
  planUntil?: string;
  planSource?: 'admin' | 'points';
  profile?: Profile;
  /** A disabled account cannot sign in; what it published stays. */
  disabled?: { at: string; by: string; reason?: string };
  /** The account's recovery code (its hash): resets the password without an administrator. Shown once. */
  recoveryHash?: string;
  /** A one-time reset code an administrator issued (its hash), valid for a day. */
  reset?: { hash: string; expiresAt: string };
  lastLoginAt?: string;
  /** Use points for runs beyond the plan's runs per day (default: yes). */
  spendOnRuns?: boolean;
  /** The account was closed by its owner: profile erased, name released. */
  closedAt?: string;
}
export interface Session { tokenHash: string; userId: string; expiresAt: string; id?: string; createdAt?: string; seenAt?: string; agent?: string; ip?: string }
export type ProjectRole = 'owner' | 'editor' | 'viewer';
export interface Project {
  id: string; name: string; description?: string; members: { userId: string; role: ProjectRole }[]; createdAt: string;
  /** The project's own LLM choice (its key, if any, is in the secrets dir, never here). */
  llm?: { provider?: string; model?: string };
  /** Limits for the project: runs started per 24 h (a sweep counts each of its runs). */
  quota?: { runsPerDay?: number };
  /** The project's main workspace (server/workspaces.ts): in the cloud, or a folder on the owner's computer. */
  workspaceId?: string;
}
export interface Conversation {
  id: string; projectId: string; userId: string; title: string; pinned?: boolean;
  createdAt: string; updatedAt: string;
  /** Client snapshot: chat messages, current task, plan result, last run id, sub-tasks (runs by id). */
  chat: { role: 'user' | 'system'; text: string; runId?: string }[];
  task?: unknown; planResult?: unknown; lastRunId?: string; subtasks?: unknown[];
  /** Favourite cards selected as assets of this session. */
  assets?: string[];
}
export interface Review { cardId: string; version: string; decision: 'approve' | 'reject'; note: string; by: string; at: string }
/** Who owns a user card, and which project it belongs to. */
export interface Ownership { userId: string; projectId?: string; submittedAt?: string }

interface State {
  users: User[];
  sessions: Session[];
  projects: Project[];
  reviews: Review[];
  ownership: Record<string, Ownership>;
  /** Task/plan → project, so lists can be scoped. */
  scope: Record<string, { projectId?: string; userId?: string }>;
  userCards: GeoCard[];
  tasks: TaskSpec[];
  plans: Plan[];
  runs: Run[];
  nodes: GeoNode[];
  /** Admin decisions about nodes: disabled (kept, not used) or removed (cards withdrawn). */
  nodeAdmin?: Record<string, { disabled?: boolean; removed?: boolean; org?: string; by: string; at: string }>;
  /** Catalogue-publishing peers onboarded from the UI (in addition to GH_PEERS). */
  extraPeers?: { id: string; url: string }[];
  /** Chat sessions: a conversation and the task, plan and run it reached, saved per project. */
  conversations: Conversation[];
  /** Each user's favourite cards (ids), from the market or a card page; usable as assets in any session. */
  favorites?: Record<string, string[]>;
  /** Case studies published from accepted runs (server/casestudy.ts). */
  cases?: CaseStudy[];
  /** Background jobs (server/jobs.ts), with the plans of unfinished ones so they can be resumed. */
  jobs?: unknown[];
  metrics: Metrics;
  settings: Settings;
}

const DATA = new URL('../data/', import.meta.url);
/** GH_STORE_FILE points a second instance (tests, demos) at its own store. */
// A path, not a URL: `${FILE}.tmp` on a URL gives "file:///…", which no fs call can open.
const FILE: string = process.env.GH_STORE_FILE || fileURLToPath(new URL('store.json', DATA));

const fresh = (): State => ({
  users: [],
  sessions: [],
  projects: [],
  reviews: [],
  ownership: {},
  scope: {},
  userCards: [],
  tasks: [],
  plans: [],
  runs: [],
  conversations: [],
  nodes: structuredClone(NODES),
  metrics: {
    discovery: { ok: 0, total: 0 },
    composability: { ok: 0, total: 0 },
    execution: { ok: 0, total: 0 },
    acceptance: { ok: 0, total: 0 },
    failures: { intent_unclear: 0, missing_resource: 0, contract_incompatible: 0, execution_failed: 0, result_unacceptable: 0 },
  },
  settings: {
    llm: { enabled: true, provider: 'anthropic', model: 'claude-opus-5-5', effort: 'medium', maxAttempts: 3, baseUrls: {}, models: {} },
    planning: { knownCardsOnly: true, useKg: true, validateBeforeRun: true, askBeforeAssume: true },
    map: { service: 'geolibre', geomcp: 'geomcp://localhost:8765', basemap: 'osm', displayCrs: 'EPSG:3857' },
    locale: { replyInInputLanguage: true, crossLingualSearch: true, metadataFallback: true },
  },
});

function load(): State {
  if (process.env.NODE_TEST_CONTEXT || !existsSync(FILE)) return fresh();
  try {
    const s = JSON.parse(readFileSync(FILE, 'utf8')) as Partial<State>;
    const f = fresh();
    const st = { ...f, ...s, settings: { ...f.settings, ...s.settings }, metrics: { ...f.metrics, ...s.metrics } };
    const thinned = slimRuns(st.runs as never);
    if (thinned) console.log(`[store] thinned ${thinned} oversized run previews`);
    // Results once published with the meaning "a map" or "a report" are data: the planner took them for the map of any task there.
    for (const c of st.userCards) {
      const o = c.invocable?.outputs[0];
      if (!o?.semantic || !(c.extensions as { published?: unknown } | undefined)?.published || !/^(cartography|report)\./.test(o.semantic)) continue;
      o.semantic = 'indicator.value';
      c.discoverable.concepts = c.discoverable.concepts.map((x) => (/^(cartography|report)\./.test(x) ? 'indicator.value' : x));
      if (c.composable) c.composable.outputSemantics = 'indicator.value';
      console.log(`[store] ${c.id}: published result relabelled from a map to data`);
    }
    return st;
  } catch (err) {
    // Never start empty over a store that exists: the next save would overwrite it. Keep the file and say so.
    const aside = `${FILE}.unreadable-${new Date().toISOString().replace(/[:.]/g, '-')}`;
    try { renameSync(FILE, aside); } catch { /* keep going: nothing is overwritten unless the rename worked */ }
    console.error(`[store] ${FILE} could not be read (${(err as Error).message}); moved to ${aside} and starting a new store`);
    return fresh();
  }
}

export const state: State = load();

let timer: NodeJS.Timeout | undefined;
let pending = false;
function write() {
  pending = false;
  mkdirSync(dirname(FILE), { recursive: true });
  // Compact JSON: indenting puts every coordinate of every map preview on its own line (≈ 6× the size).
  let text: string;
  try {
    text = JSON.stringify(state);
  } catch {
    // Still too large: thin the previews rather than crash and lose the change.
    slimRuns(state.runs as never);
    try { text = JSON.stringify(state); } catch (err) { console.error('[store] not saved:', (err as Error).message); return; }
  }
  // Write then rename: a crash mid-write never leaves a half-written store. A failed save is logged, never fatal:
  // it runs in a timer, where a throw would take the whole API down.
  try {
    writeFileSync(`${FILE}.tmp`, text, { mode: 0o600 });
    renameSync(`${FILE}.tmp`, FILE);
  } catch (err) {
    console.error('[store] not saved:', (err as Error).message);
  }
}
export function save() {
  if (process.env.NODE_TEST_CONTEXT) return; // tests never touch the real store
  clearTimeout(timer);
  pending = true;
  timer = setTimeout(write, 200);
}
/** Write now what a save() is still waiting to write: called when the server stops, so the last change is not lost. */
export function flush() {
  if (!pending) return;
  clearTimeout(timer);
  write();
}
/** Where the store is kept (backups are written next to it: server/backup.ts). */
export const STORE_FILE = FILE;

export const newId = (prefix: string) => `${prefix}_${randomUUID().slice(0, 8)}`;

/** Registry view: seed cards plus user cards (a user card with the same id overrides the seed). */
export function allCards(): GeoCard[] {
  const user = new Map(state.userCards.map((c) => [c.id, c]));
  return [...CARDS.filter((c) => !user.has(c.id)), ...state.userCards];
}
/**
 * Who may see a card. Reviewed and third-party cards: everyone. A community GeoNode's cards: see `communityOf`. A user's own card (an upload, a workflow): its owner,
 * the members of its project, and reviewers while it is in review. A card from a local workspace is private to the
 * owner of that workspace: not other members, not reviewers, not admins (`extensions.workspace.owner`).
 */
export function canSee(c: GeoCard, u?: Pick<User, 'id' | 'role'>): boolean {
  const ws = (c.extensions as { workspace?: { owner?: string } } | undefined)?.workspace;
  if (ws) return !!u && (ws.owner === u.id || inProject(lentTo(c), u.id));
  const guest = guestOf(c);
  if (guest) return !!u && Date.parse(guest.until) > Date.now() && inProject(guest.project, u.id);
  const com = communityOf(c);
  if (com) return com.state === 'public' || (!!u && (com.owner === u.id || (com.state === 'review' && (u.role === 'reviewer' || u.role === 'admin'))));
  if (c.source !== 'local' || c.status === 'public') return true;
  if (!u) return false;
  const own = state.ownership[c.id];
  if (own?.userId === u.id) return true;
  if (own?.projectId && state.projects.find((p) => p.id === own.projectId)?.members.some((m) => m.userId === u.id)) return true;
  return c.status === 'review' && (u.role === 'reviewer' || u.role === 'admin');
}
/** Is the user a member of this project, and (when the request names a project) is it the one they are working in? */
function inProject(projectId: string | undefined, userId: string): boolean {
  if (!projectId) return false;
  const here = ctxProject();
  if (here && here !== projectId) return false;
  return !!state.projects.find((p) => p.id === projectId)?.members.some((m) => m.userId === userId);
}
/** A card of a guest node: it belongs to one project until the node's stay ends (server/guests.ts). */
export const guestOf = (c?: GeoCard): { node: string; project: string; until: string; by: string } | undefined => (c?.extensions as { guest?: { node: string; project: string; until: string; by: string } } | undefined)?.guest;
/**
 * A card of a community GeoNode (server/community.ts): its owner's alone until the node is admitted to the network
 * (`private`), seen by reviewers too while admission is asked for (`review`), then everyone's (`public`).
 */
export const communityOf = (c?: GeoCard): { node: string; owner: string; state: 'private' | 'review' | 'public' } | undefined => (c?.extensions as { community?: { node: string; owner: string; state: 'private' | 'review' | 'public' } } | undefined)?.community;
/**
 * The project a local workspace is taking part in, while its owner lets it (`Workspace.lend`): that project's members
 * may then plan and run with its files. How each file may move is still its owner's rule (server/movement.ts).
 */
export function lentTo(c?: GeoCard): string | undefined {
  const id = (c?.extensions as { workspace?: { id?: string } } | undefined)?.workspace?.id;
  if (!id) return undefined;
  const ws = ((state as unknown as { workspaces?: { id: string; projectId: string; lend?: { until: string } }[] }).workspaces ?? []).find((w) => w.id === id);
  return ws?.lend && Date.parse(ws.lend.until) > Date.now() ? ws.projectId : undefined;
}
/** A card private to one user's local workspace. */
export const privateOwner = (c?: GeoCard): string | undefined => (c?.extensions as { workspace?: { owner?: string } } | undefined)?.workspace?.owner;
/**
 * The cards the signed-in user may plan with and search: allCards() less other people's private and draft cards.
 * Outside a request (start-up, tests) there is no user: shared cards only, never anyone's private ones.
 */
export function visibleCards(): GeoCard[] {
  const id = ctxUser();
  const u = id ? state.users.find((x) => x.id === id) : undefined;
  return allCards().filter((c) => (c.source !== 'local' && !privateOwner(c) && !guestOf(c) && !communityOf(c)) || canSee(c, u) || (!id && c.source === 'local' && !privateOwner(c)));
}
export function getCard(id: string): GeoCard | undefined {
  return state.userCards.find((c) => c.id === id) ?? CARDS.find((c) => c.id === id);
}
export function upsertUserCard(card: GeoCard) {
  const i = state.userCards.findIndex((c) => c.id === card.id);
  if (i >= 0) state.userCards[i] = card;
  else state.userCards.push(card);
  save();
}

// Peers add concepts at runtime (catalog.cards), so the index follows the list.
let conceptMap = new Map(CONCEPTS.map((c) => [c.id, c]));
export const getConcept = (id: string): KgConcept | undefined => {
  if (conceptMap.size !== CONCEPTS.length) conceptMap = new Map(CONCEPTS.map((c) => [c.id, c]));
  return conceptMap.get(id);
};
export const allConcepts = () => CONCEPTS;
