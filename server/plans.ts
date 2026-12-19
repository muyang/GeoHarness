import { state, type User } from './store.ts';

/**
 * Account plans: what a cloud workspace gets (storage, compute) and how much an account may run. Free is the default.
 * GeoHarness takes no payments. An account reaches Pro or Team in three ways (server/points.ts, server/community.ts):
 *   - points: membership time is redeemed with points, and points are earned by contributing (approved GeoCards, their
 *     use by others, a GeoNode that stays healthy, reviews) or granted by an administrator;
 *   - providing: an account whose own GeoNode is admitted and healthy has Pro for as long as it stays so;
 *   - an administrator sets the plan, with or without an end date.
 * A local workspace uses the owner's own machine: it counts towards the number of local nodes only, never towards
 * storage or compute.
 *
 * Compute is the platform's shared GeoNodes: a plan buys runs per day, jobs at once and items of a batch at once
 * (a sweep, a decomposed task), not dedicated machines.
 */
export type PlanTier = 'free' | 'pro' | 'team';
export const TIERS: PlanTier[] = ['free', 'pro', 'team'];
export const tierRank = (t: PlanTier) => TIERS.indexOf(t);
export interface PlanLimits {
  /** Cloud storage: workspace folders and run outputs of the account's cloud workspaces. */
  storageMB: number;
  cloudWorkspaces: number;
  localWorkspaces: number;
  runsPerDay: number;
  /** Background jobs running at once. */
  concurrentJobs: number;
  /** Items of one job (a sweep, a batch of sub-tasks) running at once. */
  parallelItems: number;
  /** How long run outputs are kept in the cloud (0: until deleted). */
  retentionDays: number;
  uploadMB: number;
  /** Members of a project the account owns. */
  projectMembers: number;
  /** GeoNodes of its own the account may connect for everyone (server/community.ts). */
  communityNodes: number;
}
export const PLANS: Record<PlanTier, { name: { en: string; 'zh-CN': string }; price: { en: string; 'zh-CN': string }; limits: PlanLimits }> = {
  free: {
    name: { en: 'Free', 'zh-CN': '免费版' }, price: { en: 'free', 'zh-CN': '免费' },
    limits: { storageMB: 1024, cloudWorkspaces: 2, localWorkspaces: 2, runsPerDay: 50, concurrentJobs: 1, parallelItems: 2, retentionDays: 30, uploadMB: 30, projectMembers: 3, communityNodes: 1 },
  },
  pro: {
    name: { en: 'Pro', 'zh-CN': '专业版' }, price: { en: 'points, or by providing a GeoNode', 'zh-CN': '积分兑换，或提供 GeoNode' },
    limits: { storageMB: 20 * 1024, cloudWorkspaces: 20, localWorkspaces: 10, runsPerDay: 500, concurrentJobs: 3, parallelItems: 4, retentionDays: 365, uploadMB: 200, projectMembers: 10, communityNodes: 3 },
  },
  team: {
    name: { en: 'Team', 'zh-CN': '团队版' }, price: { en: 'points, or set by an administrator', 'zh-CN': '积分兑换，或由管理员设置' },
    limits: { storageMB: 100 * 1024, cloudWorkspaces: 100, localWorkspaces: 50, runsPerDay: 3000, concurrentJobs: 8, parallelItems: 8, retentionDays: 0, uploadMB: 500, projectMembers: 100, communityNodes: 10 },
  },
};

/**
 * What other modules add to a plan. They import this file, so they register here instead of being imported:
 *   bonus     what the account's contribution level adds to its limits (server/points.ts);
 *   provider  the plan an account has because of what it provides (server/community.ts);
 *   ownNodes  the GeoNodes the account runs itself: a run that used only those took none of the platform's compute;
 *   balance   the account's points, and `spend` to take some (runs beyond the daily number).
 */
export const planHooks: {
  bonus?: (userId: string) => Partial<PlanLimits>;
  provider?: (userId: string) => { plan: PlanTier; why: string; until?: string } | undefined;
  ownNodes?: (userId: string) => Set<string>;
  balance?: (userId: string) => number;
  spend?: (userId: string, points: number, ref: string, note: string) => void;
} = {};

type Account = Pick<User, 'role'> & Partial<Pick<User, 'id' | 'plan' | 'planUntil' | 'planSource'>>;
export interface Membership {
  plan: PlanTier;
  /** admin: set by an administrator; points: redeemed; provider: for a healthy GeoNode; role: administrators; default: everyone else. */
  source: 'admin' | 'points' | 'provider' | 'role' | 'default';
  until?: string;
  why?: string;
}
const defaultTier = (): PlanTier => ((process.env.GH_DEFAULT_PLAN as PlanTier) in PLANS ? (process.env.GH_DEFAULT_PLAN as PlanTier) : 'free');

/** The plan an account has now, and why. A plan with an end date falls back to the default when it has passed. */
export function membership(u: Account): Membership {
  let m: Membership = u.role === 'admin' ? { plan: 'team', source: 'role' } : { plan: defaultTier(), source: 'default' };
  if (u.plan && u.plan in PLANS && (!u.planUntil || Date.parse(u.planUntil) > Date.now())) m = { plan: u.plan, source: u.planSource ?? 'admin', ...(u.planUntil ? { until: u.planUntil } : {}) };
  const p = u.id ? planHooks.provider?.(u.id) : undefined;
  if (p && tierRank(p.plan) > tierRank(m.plan)) m = { plan: p.plan, source: 'provider', why: p.why, ...(p.until ? { until: p.until } : {}) };
  return m;
}
export const planOf = (u: Account): PlanTier => membership(u).plan;
/** The plan's limits plus what the account's contribution level adds (more runs per day, more storage). */
export function limitsOf(u: Account): PlanLimits {
  const l = { ...PLANS[planOf(u)].limits };
  const b = u.id ? planHooks.bonus?.(u.id) : undefined;
  if (b) for (const k of Object.keys(b) as (keyof PlanLimits)[]) if (typeof b[k] === 'number' && k !== 'retentionDays') l[k] += b[k]!;
  return l;
}

export class PlanLimitError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/**
 * Runs the account started in the last 24 h, across all its projects. A run whose every step ran on the account's own
 * GeoNodes used none of the platform's compute and is not counted.
 */
export const runsToday = (userId: string) => {
  const since = Date.now() - 86_400_000;
  const own = planHooks.ownNodes?.(userId);
  return state.runs.filter((r) => r.userId === userId && Date.parse(r.createdAt) > since && !(own?.size && onOwnNodes(r, own))).length;
};
function onOwnNodes(r: (typeof state.runs)[number], own: Set<string>): boolean {
  const ran = r.evidence.filter((e) => e.status !== 'skipped' && !e.cachedFrom);
  return ran.length > 0 && ran.every((e) => own.has(e.nodeId));
}

/** Points one run beyond the plan's runs per day costs. */
export const EXTRA_RUN_POINTS = 2;
export interface ComputeCheck { used: number; limit: number; /** Runs of this request beyond the daily number, paid with points. */ extra: number; cost: number }

/**
 * Before starting `n` runs: within the account's jobs at once and runs per day. Runs beyond the daily number are paid
 * with points when the account has enough and has not turned that off; `settleCompute` takes them once the start is certain.
 */
export function checkCompute(u: User, n: number, runningJobs: number): ComputeCheck {
  const l = limitsOf(u), plan = PLANS[planOf(u)].name.en;
  const used = runsToday(u.id);
  if (runningJobs >= l.concurrentJobs) throw new PlanLimitError(429, `${plan} plan: ${l.concurrentJobs} job${l.concurrentJobs > 1 ? 's' : ''} at once, and ${runningJobs} ${runningJobs > 1 ? 'are' : 'is'} running. Wait for ${runningJobs > 1 ? 'one' : 'it'} to finish, or cancel it.`);
  const extra = Math.min(n, Math.max(0, used + n - l.runsPerDay));
  if (!extra) return { used, limit: l.runsPerDay, extra: 0, cost: 0 };
  const cost = extra * EXTRA_RUN_POINTS, have = planHooks.balance?.(u.id) ?? 0;
  const over = `${plan} plan: ${used} of ${l.runsPerDay} runs used in the last 24 h; this needs ${n} more`;
  if (u.spendOnRuns === false) throw new PlanLimitError(429, `${over}. Wait, or allow points to be used for extra runs under Account → Membership (${have} points; ${EXTRA_RUN_POINTS} per run).`);
  if (have < cost) throw new PlanLimitError(429, `${over}, which costs ${cost} points (${EXTRA_RUN_POINTS} per extra run) and the account has ${have}. Wait, earn points by contributing, or get a larger plan under Account → Membership.`);
  return { used, limit: l.runsPerDay, extra, cost };
}
/** Take the points of the extra runs a `checkCompute` allowed. */
export function settleCompute(u: User, c: ComputeCheck | undefined, ref: string) {
  if (c?.cost) planHooks.spend?.(u.id, c.cost, ref, `${c.extra} run${c.extra > 1 ? 's' : ''} beyond the ${c.limit} per day of the plan`);
}
