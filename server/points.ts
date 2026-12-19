import type { GeoCard, Run } from '../shared/schema/index.ts';
import { cardIdOf } from '../shared/ref.ts';
import { bus } from './events.ts';
import { EXTRA_RUN_POINTS, membership, PLANS, planHooks, tierRank, type PlanLimits, type PlanTier } from './plans.ts';
import { getCard, newId, save, state, type User } from './store.ts';

/**
 * Points: what an account earns by taking part and contributing, and what it can do with them.
 *
 * Points are not money: they cannot be bought, sold, transferred or paid out. They are earned (below), granted by an
 * administrator, and spent on runs beyond the plan's daily number or on membership time. Every change is one line in
 * a ledger the account can read.
 *
 * Earning rewards what makes the network more useful to others, with caps so it cannot be farmed:
 *   - a GeoCard that passes review, by type (once per card);
 *   - each run by another account that uses one of your public cards (at most USE_PER_USER a day per user and card,
 *     USE_PER_OWNER a day in all; your own runs never count; a step replayed from the cache is not a use);
 *   - a GeoNode of yours admitted to the network, each day it stays healthy, and each step it serves for others;
 *   - a review decision (reviewers);
 *   - signing up, a first successful run, a daily check-in.
 * The contribution level follows everything earned (grants excluded) and adds to the plan's limits.
 */
export type PointKind = 'signup' | 'checkin' | 'streak' | 'first_run' | 'card_approved' | 'card_used' | 'node_admitted' | 'node_served' | 'node_uptime' | 'review' | 'grant' | 'redeem' | 'extra_run';
export interface PointEntry {
  id: string; userId: string; at: string; delta: number; kind: PointKind;
  /** What it is for: a card, a node, a run, a redeemed item. */
  ref?: string; note?: string;
  /** Who granted it (administrators). */
  by?: string;
  /** Uses and served steps are added up per day: the day and how many. */
  day?: string; n?: number;
}

export const EARN = {
  signup: 100,
  checkin: 5,
  /** Every seventh day in a row. */
  streak: 20,
  first_run: 20,
  card_approved: { data: 50, operator: 80, model: 100, agent: 80, skill: 60, workflow: 80, knowledge: 40 } as Record<GeoCard['type'], number>,
  card_used: 1,
  node_admitted: 200,
  node_uptime: 10,
  node_served: 1,
  review: 10,
};
/** Caps on what use by others earns, per UTC day. */
export const USE_PER_USER = 3, USE_PER_OWNER = 200, SERVED_PER_NODE = 300;

export const REDEEM: Record<string, { plan: PlanTier; days: number; points: number }> = {
  pro_7: { plan: 'pro', days: 7, points: 400 },
  pro_30: { plan: 'pro', days: 30, points: 1500 },
  team_30: { plan: 'team', days: 30, points: 5000 },
};

export interface Level { id: string; name: { en: string; 'zh-CN': string }; min: number; bonus: Partial<PlanLimits> }
export const LEVELS: Level[] = [
  { id: 'explorer', name: { en: 'Explorer', 'zh-CN': '探索者' }, min: 0, bonus: {} },
  { id: 'contributor', name: { en: 'Contributor', 'zh-CN': '贡献者' }, min: 300, bonus: { runsPerDay: 25, storageMB: 1024 } },
  { id: 'builder', name: { en: 'Builder', 'zh-CN': '建设者' }, min: 1500, bonus: { runsPerDay: 100, storageMB: 5 * 1024 } },
  { id: 'steward', name: { en: 'Steward', 'zh-CN': '守护者' }, min: 6000, bonus: { runsPerDay: 300, storageMB: 20 * 1024, communityNodes: 2 } },
  { id: 'pioneer', name: { en: 'Pioneer', 'zh-CN': '先行者' }, min: 20000, bonus: { runsPerDay: 1000, storageMB: 50 * 1024, communityNodes: 5 } },
];

export class PointsError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

const st = state as typeof state & { points?: PointEntry[]; pointUses?: { day: string; n: Record<string, number> } };
export const ledger = (): PointEntry[] => (st.points ??= []);
const today = (at = Date.now()) => new Date(at).toISOString().slice(0, 10);

// Totals per account, kept in step with the ledger (rebuilt when the ledger was replaced, e.g. in tests).
let totals = new Map<string, { balance: number; earned: number }>();
let counted: PointEntry[] | null = null, countedN = 0;
function sums() {
  const l = ledger();
  if (counted !== l || countedN > l.length) { totals = new Map(); counted = l; countedN = 0; }
  for (; countedN < l.length; countedN++) tally(l[countedN], l[countedN].delta);
  return totals;
}
function tally(e: PointEntry, delta: number) {
  const t = totals.get(e.userId) ?? { balance: 0, earned: 0 };
  t.balance += delta;
  if (delta > 0 && e.kind !== 'grant') t.earned += delta;
  totals.set(e.userId, t);
}
export const balanceOf = (userId: string) => sums().get(userId)?.balance ?? 0;
/** Everything the account earned itself (grants excluded): what its level follows. */
export const earnedOf = (userId: string) => sums().get(userId)?.earned ?? 0;
export function levelOf(userId: string): { level: Level; next?: Level; earned: number } {
  const earned = earnedOf(userId);
  const i = LEVELS.findLastIndex((l) => earned >= l.min);
  return { level: LEVELS[Math.max(0, i)], next: LEVELS[i + 1], earned };
}

function add(e: Omit<PointEntry, 'id' | 'at'> & { at?: string }): PointEntry {
  sums();
  const entry: PointEntry = { id: newId('pt'), at: e.at ?? new Date().toISOString(), ...e };
  ledger().push(entry);
  sums();
  save();
  return entry;
}

/** Earned once per account and reference (a sign-up, an approved card, an admitted node). Null when already given. */
export function awardOnce(userId: string, kind: PointKind, points: number, ref?: string, note?: string): PointEntry | null {
  if (!points || !state.users.some((u) => u.id === userId)) return null;
  if (ledger().some((e) => e.userId === userId && e.kind === kind && e.ref === ref)) return null;
  return add({ userId, kind, delta: points, ref, note });
}
/** Earned many times a day (uses, served steps): one ledger line per day and reference, capped. Returns what was added. */
function awardDaily(userId: string, kind: PointKind, ref: string, points: number, cap: number, note?: string): number {
  if (!state.users.some((u) => u.id === userId)) return 0;
  const day = today();
  const line = ledger().find((e) => e.userId === userId && e.kind === kind && e.ref === ref && e.day === day);
  const sofar = ledger().filter((e) => e.userId === userId && e.kind === kind && e.day === day && (kind !== 'node_served' || e.ref === ref)).reduce((s, e) => s + e.delta, 0);
  const give = Math.max(0, Math.min(points, cap - sofar));
  if (!give) return 0;
  if (line) { sums(); line.delta += give; line.n = (line.n ?? 0) + give; tally(line, give); save(); }
  else add({ userId, kind, delta: give, ref, note, day, n: give });
  return give;
}

/** Take points for something. Refused when the account has too few. */
export function spend(userId: string, points: number, kind: 'redeem' | 'extra_run', ref: string, note: string): PointEntry {
  const have = balanceOf(userId);
  if (points > have) throw new PointsError(402, `this costs ${points} points and the account has ${have}`);
  return add({ userId, kind, delta: -points, ref, note });
}

/** An administrator gives or takes points (a correction, a prize, a payment made elsewhere). The balance never goes below zero. */
export function grant(by: User, userId: string, delta: number, note: string): PointEntry {
  if (!state.users.some((u) => u.id === userId)) throw new PointsError(404, 'unknown user');
  delta = Math.round(Number(delta));
  if (!Number.isFinite(delta) || !delta || Math.abs(delta) > 1_000_000) throw new PointsError(400, 'points: a whole number other than 0, at most a million');
  if (!note.trim()) throw new PointsError(400, 'say what the points are for');
  if (delta < 0) delta = -Math.min(-delta, balanceOf(userId));
  if (!delta) throw new PointsError(409, 'the account has no points to take');
  return add({ userId, kind: 'grant', delta, note: note.trim().slice(0, 200), by: by.id });
}

/** The daily check-in: once per UTC day, with a bonus every seventh day in a row. */
export function checkin(u: User): { points: number; streak: number; bonus: number; already: boolean } {
  const day = today();
  const days = new Set(ledger().filter((e) => e.userId === u.id && e.kind === 'checkin').map((e) => e.day ?? e.at.slice(0, 10)));
  const streakFrom = (d: number) => { let n = 0; for (let t = d; days.has(today(t)); t -= 86_400_000) n++; return n; };
  if (days.has(day)) return { points: 0, streak: streakFrom(Date.now()), bonus: 0, already: true };
  add({ userId: u.id, kind: 'checkin', delta: EARN.checkin, day });
  days.add(day);
  const streak = streakFrom(Date.now());
  const bonus = streak % 7 === 0 ? EARN.streak : 0;
  if (bonus) add({ userId: u.id, kind: 'streak', delta: bonus, ref: day, note: `${streak} days in a row` });
  return { points: EARN.checkin, streak, bonus, already: false };
}
export function checkinState(userId: string): { today: boolean; streak: number } {
  const days = new Set(ledger().filter((e) => e.userId === userId && e.kind === 'checkin').map((e) => e.day ?? e.at.slice(0, 10)));
  const done = days.has(today());
  let n = 0;
  for (let t = done ? Date.now() : Date.now() - 86_400_000; days.has(today(t)); t -= 86_400_000) n++;
  return { today: done, streak: n };
}

/**
 * Membership time for points. Same plan: the time is added to what is left. A higher plan than the one running replaces
 * it (the caller confirms, the rest of the lower plan is lost). A lower plan than the one the account already has is refused.
 */
export function redeem(u: User, item: string, opts: { replace?: boolean } = {}): { plan: PlanTier; until: string; points: number } {
  const it = REDEEM[item];
  if (!it) throw new PointsError(400, `unknown item; one of ${Object.keys(REDEEM).join(', ')}`);
  const now = Date.now();
  const own = u.plan && (!u.planUntil || Date.parse(u.planUntil) > now) ? { plan: u.plan, until: u.planUntil } : undefined;
  const cur = membership(u);
  if (own && !own.until && tierRank(own.plan) >= tierRank(it.plan)) throw new PointsError(409, `the account already has ${PLANS[own.plan].name.en} with no end date`);
  if (!own && cur.source === 'role' && tierRank(cur.plan) >= tierRank(it.plan)) throw new PointsError(409, `administrators already have ${PLANS[cur.plan].name.en}`);
  if (own?.until && tierRank(own.plan) > tierRank(it.plan)) throw new PointsError(409, `the account has ${PLANS[own.plan].name.en} until ${own.until.slice(0, 10)}; redeem ${PLANS[it.plan].name.en} after that`);
  if (own?.until && tierRank(own.plan) < tierRank(it.plan) && !opts.replace) {
    const left = Math.ceil((Date.parse(own.until) - now) / 86_400_000);
    throw new PointsError(409, `this replaces ${PLANS[own.plan].name.en}, which has ${left} day${left > 1 ? 's' : ''} left; confirm to go on`);
  }
  const from = own?.until && own.plan === it.plan ? Date.parse(own.until) : now;
  const until = new Date(from + it.days * 86_400_000).toISOString();
  spend(u.id, it.points, 'redeem', item, `${PLANS[it.plan].name.en} for ${it.days} days, until ${until.slice(0, 10)}`);
  u.plan = it.plan; u.planUntil = until; u.planSource = 'points';
  save();
  return { plan: it.plan, until, points: it.points };
}

// ── What a review and a run earn ────────────────────────────────────────────────────────────────────────────────────
/** A review decision: the reviewer earns for the work; on approval the card's owner earns for the card. */
export function onReview(card: GeoCard, decision: 'approve' | 'reject', reviewerId: string) {
  awardOnce(reviewerId, 'review', EARN.review, `${card.id}@${card.version}`, `reviewed ${card.id}`);
  const owner = state.ownership[card.id]?.userId;
  if (decision === 'approve' && owner) awardOnce(owner, 'card_approved', EARN.card_approved[card.type] ?? 40, card.id, `${card.discoverable.name.en} passed review`);
}

/** Who a card belongs to for the purpose of points: the account that published it, or the owner of the node that serves it. */
export const pointHooks: { cardOwner?: (card: GeoCard) => string | undefined } = {};
const ownerOf = (c: GeoCard) => state.ownership[c.id]?.userId ?? pointHooks.cardOwner?.(c);

function uses(): Record<string, number> {
  const day = today();
  if (st.pointUses?.day !== day) st.pointUses = { day, n: {} };
  return st.pointUses.n;
}
/** A finished run: its first success earns once; every public card of another account it really used earns that account a point. */
export function onRun(run: Run) {
  if (!run.userId || !['succeeded', 'accepted'].includes(run.status)) return;
  awardOnce(run.userId, 'first_run', EARN.first_run, 'first', 'first successful run');
  const plan = state.plans.find((p) => p.id === run.planId);
  const ran = new Set(run.evidence.filter((e) => e.status === 'ok' && !e.cachedFrom).map((e) => e.stepId));
  const cards = new Set<string>();
  for (const e of run.evidence) if (ran.has(e.stepId)) cards.add(e.cardId);
  for (const s of plan?.steps ?? []) if (ran.has(s.id)) for (const r of Object.values(s.inputs)) { const id = cardIdOf(r); if (id) cards.add(id); }
  const n = uses();
  for (const id of cards) {
    const c = getCard(id);
    const owner = c && c.status === 'public' ? ownerOf(c) : undefined;
    if (!owner || owner === run.userId) continue;
    const k = `${run.userId}|${id}`;
    if ((n[k] ?? 0) >= USE_PER_USER) continue;
    if (awardDaily(owner, 'card_used', id, EARN.card_used, USE_PER_OWNER, `${c!.discoverable.name.en} used by others`)) n[k] = (n[k] ?? 0) + 1;
  }
}
/** Steps a node served for accounts other than its owner (server/community.ts calls this from the same run). */
export const awardServed = (ownerId: string, nodeId: string, steps: number) => awardDaily(ownerId, 'node_served', nodeId, steps * EARN.node_served, SERVED_PER_NODE, `steps served by ${nodeId}`);
/** A day a node stayed healthy (once per node and day). */
export const awardUptime = (ownerId: string, nodeId: string, day: string) => awardOnce(ownerId, 'node_uptime', EARN.node_uptime, `${nodeId}@${day}`, `${nodeId} healthy on ${day}`);

bus.on('run', (run: Run) => { try { onRun(run); } catch (e) { console.error('[points] run not counted:', (e as Error).message); } });
planHooks.bonus = (userId) => levelOf(userId).level.bonus;
planHooks.balance = balanceOf;
planHooks.spend = (userId, points, ref, note) => { spend(userId, points, 'extra_run', ref, note); };

// ── Views ───────────────────────────────────────────────────────────────────────────────────────────────────────────
/** The rules, for the account page and the documentation: one place holds the numbers. */
export const rules = () => ({
  earn: EARN, caps: { usePerUser: USE_PER_USER, usePerOwner: USE_PER_OWNER, servedPerNode: SERVED_PER_NODE },
  spend: { extraRun: EXTRA_RUN_POINTS, redeem: Object.entries(REDEEM).map(([id, r]) => ({ id, ...r, name: PLANS[r.plan].name })) },
  levels: LEVELS,
});
export function pointsView(u: User, limit = 100) {
  const { level, next, earned } = levelOf(u.id);
  return {
    balance: balanceOf(u.id), earned, level, next: next ?? null, checkin: checkinState(u.id),
    ledger: ledger().filter((e) => e.userId === u.id).slice(-limit).reverse().map((e) => ({ ...e, byName: e.by ? state.users.find((x) => x.id === e.by)?.name : undefined })),
    spendOnRuns: u.spendOnRuns !== false,
  };
}
const CONTRIB: PointKind[] = ['card_approved', 'card_used', 'node_admitted', 'node_served', 'node_uptime', 'review'];
/** Accounts by what their contributions earned (cards, their use, nodes, reviews); activity and grants are left out. */
export function contributors(limit = 20) {
  const by = new Map<string, { points: number; cards: number; used: number; served: number }>();
  for (const e of ledger()) {
    if (!CONTRIB.includes(e.kind) || e.delta <= 0) continue;
    const t = by.get(e.userId) ?? { points: 0, cards: 0, used: 0, served: 0 };
    t.points += e.delta;
    if (e.kind === 'card_approved') t.cards++;
    if (e.kind === 'card_used') t.used += e.n ?? e.delta;
    if (e.kind === 'node_served') t.served += e.n ?? e.delta;
    by.set(e.userId, t);
  }
  return [...by].map(([id, t]) => ({ u: state.users.find((x) => x.id === id), t })).filter((x) => x.u && !x.u.disabled && !x.u.closedAt)
    .sort((a, b) => b.t.points - a.t.points).slice(0, limit)
    .map(({ u, t }, i) => ({ rank: i + 1, id: u!.id, name: u!.profile?.displayName || u!.name, org: u!.profile?.org, kind: u!.profile?.kind, level: levelOf(u!.id).level.id, ...t }));
}
