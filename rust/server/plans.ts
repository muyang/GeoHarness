import { state, type User } from './store.ts';

/**
 * Account plans: what a cloud workspace gets (storage, compute) and how much an account may run. Free is the default;
 * Pro and Team are paid. GeoHarness does not take payments: an admin sets an account's plan (Projects & people →
 * Users), e.g. after a payment made elsewhere. A local workspace uses the owner's own machine: it counts towards the
 * number of local nodes only, never towards storage or compute.
 *
 * Compute is the platform's shared GeoNodes: a plan buys runs per day, jobs at once and items of a batch at once
 * (a sweep, a decomposed task), not dedicated machines.
 */
export type PlanTier = 'free' | 'pro' | 'team';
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
}
export const PLANS: Record<PlanTier, { name: { en: string; 'zh-CN': string }; price: { en: string; 'zh-CN': string }; limits: PlanLimits }> = {
  free: {
    name: { en: 'Free', 'zh-CN': '免费版' }, price: { en: 'free', 'zh-CN': '免费' },
    limits: { storageMB: 1024, cloudWorkspaces: 2, localWorkspaces: 2, runsPerDay: 50, concurrentJobs: 1, parallelItems: 2, retentionDays: 30, uploadMB: 30, projectMembers: 3 },
  },
  pro: {
    name: { en: 'Pro', 'zh-CN': '专业版' }, price: { en: 'paid, per user', 'zh-CN': '付费，按用户' },
    limits: { storageMB: 20 * 1024, cloudWorkspaces: 20, localWorkspaces: 10, runsPerDay: 500, concurrentJobs: 3, parallelItems: 4, retentionDays: 365, uploadMB: 200, projectMembers: 10 },
  },
  team: {
    name: { en: 'Team', 'zh-CN': '团队版' }, price: { en: 'paid, per organisation', 'zh-CN': '付费，按机构' },
    limits: { storageMB: 100 * 1024, cloudWorkspaces: 100, localWorkspaces: 50, runsPerDay: 3000, concurrentJobs: 8, parallelItems: 8, retentionDays: 0, uploadMB: 500, projectMembers: 100 },
  },
};

/** The account's plan: set by an admin; the deployment's administrators default to Team, everyone else to Free. */
export const planOf = (u: Pick<User, 'role'> & { plan?: PlanTier }): PlanTier => u.plan ?? (u.role === 'admin' ? 'team' : ((process.env.GH_DEFAULT_PLAN as PlanTier) in PLANS ? (process.env.GH_DEFAULT_PLAN as PlanTier) : 'free'));
export const limitsOf = (u: Pick<User, 'role'> & { plan?: PlanTier }) => PLANS[planOf(u)].limits;

export class PlanLimitError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

/** Runs the account started in the last 24 h, across all its projects. */
export const runsToday = (userId: string) => {
  const since = Date.now() - 86_400_000;
  return state.runs.filter((r) => r.userId === userId && Date.parse(r.createdAt) > since).length;
};

/** Before starting `n` runs: within the account's runs per day and jobs at once. */
export function checkCompute(u: User, n: number, runningJobs: number) {
  const l = limitsOf(u), plan = PLANS[planOf(u)].name.en;
  const used = runsToday(u.id);
  if (used + n > l.runsPerDay) throw new PlanLimitError(429, `${plan} plan: ${used} of ${l.runsPerDay} runs used in the last 24 h; this needs ${n} more. Wait, or ask an admin for a larger plan.`);
  if (runningJobs >= l.concurrentJobs) throw new PlanLimitError(429, `${plan} plan: ${l.concurrentJobs} job${l.concurrentJobs > 1 ? 's' : ''} at once, and ${runningJobs} ${runningJobs > 1 ? 'are' : 'is'} running. Wait for ${runningJobs > 1 ? 'one' : 'it'} to finish, or cancel it.`);
}
