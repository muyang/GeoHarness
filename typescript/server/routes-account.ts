import type { IncomingMessage } from 'node:http';
import { audit, auditLog, changePassword, closeAccount, closeCheck, createInvite, currentSession, endSessions, HttpError, invites, issueReset, metaOf, newRecoveryCode, passwordOk, PROVIDER_KINDS, publicUser, recover, registration, removeInvite, requireUser, sessionCookie, sessionsOf, setDisabled, setProfile } from './auth.ts';
import { limitsOf, membership, PLANS, TIERS, type PlanTier } from './plans.ts';
import { balanceOf, checkin, contributors, grant, ledger, levelOf, pointsView, redeem, rules } from './points.ts';
import { descriptionLevel } from '../shared/schema/index.ts';
import { save, state, type User } from './store.ts';
import { removeWorkspace, workspaces } from './workspaces.ts';

type Handler = (req: IncomingMessage, params: Record<string, string>, body: any, url: URL) => Promise<unknown> | unknown;
type RouteFn = (method: string, path: string, h: Handler) => void;
/** Errors of modules that do not know HTTP carry a `status`. */
const http = <T>(f: () => T): T => { try { return f(); } catch (e) { const s = (e as { status?: number }).status; throw s && !(e instanceof HttpError) ? new HttpError(s, (e as Error).message) : e; } };

/** What an account sees about itself. */
export function accountView(u: User) {
  const m = membership(u), lv = levelOf(u.id);
  return {
    user: publicUser(u), profile: u.profile ?? {}, kinds: PROVIDER_KINDS,
    membership: { ...m, name: PLANS[m.plan].name, limits: limitsOf(u), base: PLANS[m.plan].limits },
    points: { balance: balanceOf(u.id), earned: lv.earned, level: lv.level, next: lv.next ?? null },
    security: { recovery: !!u.recoveryHash, lastLoginAt: u.lastLoginAt ?? null },
  };
}
/** What an administrator sees about an account. Never the password, the recovery code or the session tokens. */
function adminView(u: User) {
  const m = membership(u);
  return {
    ...publicUser(u), profile: u.profile ?? {}, membership: m, planSet: u.plan ?? null, planUntil: u.planUntil ?? null,
    disabled: u.disabled ?? null, closedAt: u.closedAt ?? null, lastLoginAt: u.lastLoginAt ?? null,
    sessions: state.sessions.filter((s) => s.userId === u.id && Date.parse(s.expiresAt) > Date.now()).length,
    points: balanceOf(u.id), level: levelOf(u.id).level.id,
    projects: state.projects.filter((p) => p.members.some((x) => x.userId === u.id)).length,
    cards: Object.values(state.ownership).filter((o) => o.userId === u.id).length,
    resetPending: !!u.reset && Date.parse(u.reset.expiresAt) > Date.now(),
  };
}

/** What others add to "what I contributed" and to closing an account (server/community.ts: the account's own GeoNodes). */
export const accountHooks: { nodes?: (u: User) => unknown[]; close?: (u: User) => void } = {};

export function registerAccountRoutes(route: RouteFn, deps: { setCookie: (req: IncomingMessage, cookie: string) => void }) {
  // ── Signing in again without an administrator ───────────────────────────────────────────────────────────────────
  route('GET', '/api/auth/config', () => ({ registration: state.users.length ? registration() : 'open', firstRun: state.users.length === 0, passwordMin: 8 }));
  route('POST', '/api/auth/recover', (req, _p, body: { name?: string; code?: string; password?: string }) => {
    const { recoveryCode } = recover(String(body?.name ?? ''), String(body?.code ?? ''), String(body?.password ?? ''), metaOf(req));
    // Not signed in by this: the new password is used to sign in, so a stolen code alone opens no session unnoticed.
    return { ok: true, recoveryCode };
  });

  // ── The account itself ──────────────────────────────────────────────────────────────────────────────────────────
  route('GET', '/api/me', (req) => accountView(requireUser(req)));
  route('PUT', '/api/me', (req, _p, body) => {
    const u = requireUser(req);
    setProfile(u, body ?? {});
    if (typeof body?.spendOnRuns === 'boolean') { u.spendOnRuns = body.spendOnRuns; save(); }
    return accountView(u);
  });
  route('POST', '/api/me/password', (req, _p, body: { current?: string; next?: string }) => {
    const u = requireUser(req);
    changePassword(u, String(body?.current ?? ''), String(body?.next ?? ''), currentSession(req));
    return { ok: true, sessions: sessionsOf(u, currentSession(req)).length };
  });
  /** A new recovery code (the old one stops working). Needs the password: a borrowed session must not be able to take the account. */
  route('POST', '/api/me/recovery', (req, _p, body: { password?: string }) => {
    const u = requireUser(req);
    if (!passwordOk(u, String(body?.password ?? ''))) throw new HttpError(403, 'the password is wrong');
    audit(u, 'recovery.new', u.id);
    return { recoveryCode: newRecoveryCode(u) };
  });
  route('GET', '/api/me/sessions', (req) => { const u = requireUser(req); return { sessions: sessionsOf(u, currentSession(req)) }; });
  route('DELETE', '/api/me/sessions/:id', (req, p) => {
    const u = requireUser(req);
    const cur = currentSession(req);
    if ((cur?.id ?? cur?.tokenHash.slice(0, 12)) === p.id) throw new HttpError(409, 'this is the session you are using: sign out instead');
    if (!endSessions(u, { id: p.id })) throw new HttpError(404, 'unknown session');
    return { sessions: sessionsOf(u, cur) };
  });
  route('POST', '/api/me/sessions/end-others', (req) => {
    const u = requireUser(req);
    const cur = currentSession(req);
    const ended = endSessions(u, { keep: cur });
    return { ended, sessions: sessionsOf(u, cur) };
  });
  route('DELETE', '/api/me', (req, _p, body: { password?: string }) => {
    const u = requireUser(req);
    closeCheck(u, String(body?.password ?? ''));
    for (const ws of workspaces().filter((w) => w.ownerId === u.id)) removeWorkspace(ws);
    accountHooks.close?.(u);
    closeAccount(u, String(body?.password ?? ''));
    deps.setCookie(req, sessionCookie(null, req));
    return { ok: true };
  });

  // ── Points and membership ───────────────────────────────────────────────────────────────────────────────────────
  route('GET', '/api/me/points', (req) => ({ ...pointsView(requireUser(req)), rules: rules() }));
  route('POST', '/api/me/checkin', (req) => { const u = requireUser(req); const r = checkin(u); return { ...r, balance: balanceOf(u.id) }; });
  route('POST', '/api/me/redeem', (req, _p, body: { item?: string; replace?: boolean }) => {
    const u = requireUser(req);
    const r = http(() => redeem(u, String(body?.item ?? ''), { replace: body?.replace === true }));
    audit(u, 'membership.redeem', u.id, `${r.plan} until ${r.until.slice(0, 10)} for ${r.points} points`);
    return { ...r, account: accountView(u) };
  });
  /** What the account has put into the network, and what that earned. */
  route('GET', '/api/me/contributions', (req) => {
    const u = requireUser(req);
    const earnedBy = new Map<string, number>();
    for (const e of ledger()) if (e.userId === u.id && e.ref && e.delta > 0) earnedBy.set(e.ref, (earnedBy.get(e.ref) ?? 0) + e.delta);
    const cards = state.userCards.filter((c) => state.ownership[c.id]?.userId === u.id && !(c.extensions as { workspace?: unknown }).workspace && !c.invocable?.binding.uri.startsWith('upload:'))
      .map((c) => ({ id: c.id, name: c.discoverable.name, type: c.type, status: c.status, version: c.version, level: descriptionLevel(c), runs: c.evaluation?.runs ?? 0, points: earnedBy.get(c.id) ?? 0 }));
    return { cards, nodes: accountHooks.nodes?.(u) ?? [], rules: rules(), membership: membership(u) };
  });
  route('GET', '/api/contributors', (req) => { requireUser(req); return { contributors: contributors(20) }; });
  /** The rules of points, levels and plans: public, so the sign-in page and the documentation can show them. */
  route('GET', '/api/benefits', () => ({ ...rules(), plans: Object.fromEntries(TIERS.map((t) => [t, { name: PLANS[t].name, price: PLANS[t].price, limits: PLANS[t].limits }])) }));

  // ── Administration: accounts ────────────────────────────────────────────────────────────────────────────────────
  const target = (id: string) => { const u = state.users.find((x) => x.id === id); if (!u) throw new HttpError(404, 'unknown user'); return u; };
  route('GET', '/api/users', (req, _p, _b, url) => {
    requireUser(req, ['admin']);
    const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
    const role = url.searchParams.get('role'), plan = url.searchParams.get('plan'), st = url.searchParams.get('state');
    const all = state.users.filter((u) => !u.closedAt || st === 'closed').map(adminView);
    const users = all.filter((u) => (!q || [u.name, u.profile.displayName, u.profile.org, u.profile.email, u.id].some((x) => x?.toLowerCase().includes(q)))
      && (!role || u.role === role) && (!plan || u.plan === plan)
      && (!st || (st === 'disabled' ? !!u.disabled && !u.closedAt : st === 'closed' ? !!u.closedAt : st === 'active' ? !u.disabled : true)));
    return { users, total: all.length, registration: registration(), counts: { admins: all.filter((u) => u.role === 'admin').length, reviewers: all.filter((u) => u.role === 'reviewer').length, disabled: all.filter((u) => u.disabled).length } };
  });
  route('PUT', '/api/users/:id', (req, p, body) => {
    const admin = requireUser(req, ['admin']);
    const u = target(p.id);
    if (!['admin', 'reviewer', 'member'].includes(body?.role)) throw new HttpError(400, 'role must be admin, reviewer or member');
    if (u.role === 'admin' && body.role !== 'admin' && state.users.filter((x) => x.role === 'admin' && !x.disabled).length <= 1) throw new HttpError(409, 'keep at least one admin');
    if (u.role !== body.role) audit(admin, 'role.set', u.id, `${u.name}: ${u.role} → ${body.role}`);
    u.role = body.role;
    save();
    return adminView(u);
  });
  /** Set an account's plan, for a number of days or until changed; null goes back to the default for its role. */
  route('PUT', '/api/users/:id/plan', (req, p, body: { plan: PlanTier | null; days?: number }) => {
    const admin = requireUser(req, ['admin']);
    const u = target(p.id);
    if (body.plan !== null && !(body.plan in PLANS)) throw new HttpError(400, `plan must be one of ${Object.keys(PLANS).join(', ')}`);
    const days = Number(body.days);
    if (body.days !== undefined && body.days !== null && !(days > 0 && days <= 3660)) throw new HttpError(400, 'days: between 1 and 3660, or leave it out for no end date');
    if (body.plan === null) { delete u.plan; delete u.planUntil; delete u.planSource; }
    else { u.plan = body.plan; u.planSource = 'admin'; if (days > 0) u.planUntil = new Date(Date.now() + days * 864e5).toISOString(); else delete u.planUntil; }
    audit(admin, 'plan.set', u.id, `${u.name}: ${body.plan ?? 'default'}${u.planUntil ? ` until ${u.planUntil.slice(0, 10)}` : ''}`);
    save();
    return adminView(u);
  });
  route('POST', '/api/users/:id/disable', (req, p, body: { reason?: string }) => { const a = requireUser(req, ['admin']); const u = target(p.id); setDisabled(a, u, true, body?.reason); return adminView(u); });
  route('POST', '/api/users/:id/enable', (req, p) => { const a = requireUser(req, ['admin']); const u = target(p.id); if (u.closedAt) throw new HttpError(409, 'a closed account cannot be reopened'); setDisabled(a, u, false); return adminView(u); });
  /** A one-time code the account's owner uses under "Forgot password" (shown to the administrator once, to pass on). */
  route('POST', '/api/users/:id/reset', (req, p) => { const a = requireUser(req, ['admin']); const u = target(p.id); if (u.closedAt) throw new HttpError(409, 'the account is closed'); return { ...issueReset(a, u), name: u.name }; });
  route('DELETE', '/api/users/:id/sessions', (req, p) => { const a = requireUser(req, ['admin']); const u = target(p.id); const ended = endSessions(u, {}); audit(a, 'sessions.end', u.id, `${u.name}: ${ended}`); return { ended }; });
  route('GET', '/api/users/:id/points', (req, p) => { requireUser(req, ['admin']); return pointsView(target(p.id), 200); });
  route('POST', '/api/users/:id/points', (req, p, body: { delta?: number; note?: string }) => {
    const a = requireUser(req, ['admin']);
    const u = target(p.id);
    const e = http(() => grant(a, u.id, Number(body?.delta), String(body?.note ?? '')));
    audit(a, 'points.grant', u.id, `${u.name}: ${e.delta > 0 ? '+' : ''}${e.delta} (${e.note})`);
    return { entry: e, balance: balanceOf(u.id) };
  });

  // ── Administration: who may register ────────────────────────────────────────────────────────────────────────────
  const inviteView = () => invites().map((i) => ({ ...i, byName: state.users.find((x) => x.id === i.by)?.name, used: i.used.map((x) => ({ ...x, name: state.users.find((u) => u.id === x.userId)?.name })), open: i.used.length < i.max && (!i.expiresAt || Date.parse(i.expiresAt) > Date.now()) })).reverse();
  route('GET', '/api/admin/accounts', (req) => { requireUser(req, ['admin']); return { registration: registration(), invites: inviteView() }; });
  route('PUT', '/api/admin/accounts', (req, _p, body: { registration?: string }) => {
    const a = requireUser(req, ['admin']);
    if (!['open', 'invite', 'closed'].includes(String(body?.registration))) throw new HttpError(400, 'registration must be open, invite or closed');
    state.settings.accounts = { registration: body.registration as 'open' | 'invite' | 'closed' };
    audit(a, 'registration.set', undefined, String(body.registration));
    save();
    return { registration: registration(), invites: inviteView() };
  });
  route('POST', '/api/admin/invites', (req, _p, body: { max?: number; days?: number; note?: string }) => { const a = requireUser(req, ['admin']); createInvite(a, body ?? {}); return { registration: registration(), invites: inviteView() }; });
  route('DELETE', '/api/admin/invites/:code', (req, p) => { const a = requireUser(req, ['admin']); if (!removeInvite(a, decodeURIComponent(p.code))) throw new HttpError(404, 'unknown invitation'); return { registration: registration(), invites: inviteView() }; });
  route('GET', '/api/admin/audit', (req, _p, _b, url) => { requireUser(req, ['admin']); return { entries: auditLog(Math.min(1000, Number(url.searchParams.get('limit')) || 200)) }; });
}
