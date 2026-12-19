import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import type { IncomingMessage } from 'node:http';
import type { GeoCard, Run } from '../shared/schema/index.ts';
import { changePassword, closeAccount, createInvite, currentSession, currentUser, endSessions, issueReset, login, recover, register, resetThrottle, sessionCookie, sessionsOf, setDisabled, setProfile } from './auth.ts';
import { checkCompute, limitsOf, membership, PLANS, planOf, runsToday, settleCompute } from './plans.ts';
import { awardOnce, balanceOf, checkin, contributors, EARN, grant, ledger, levelOf, LEVELS, onReview, onRun, redeem, REDEEM, spend, USE_PER_USER } from './points.ts';
import { state, type User } from './store.ts';

const st = state as typeof state & { points?: unknown[]; pointUses?: unknown; invites?: unknown[]; audit?: unknown[] };
beforeEach(() => {
  state.users = []; state.sessions = []; state.projects = []; state.runs = []; state.plans = []; state.userCards = []; state.ownership = {}; state.conversations = [];
  st.points = []; st.pointUses = undefined; st.invites = []; st.audit = [];
  delete state.settings.accounts;
  resetThrottle();
});
const req = (token?: string, extra: Record<string, string> = {}) => ({ headers: { ...(token ? { cookie: `gh_session=${token}` } : {}), ...extra }, socket: { remoteAddress: '10.0.0.9' } }) as unknown as IncomingMessage;
const PW = 'correct horse battery';
const make = (name: string) => register(name, PW).user;

test('the first account administers; later ones are members; each gets a recovery code once', () => {
  const a = register('ada', PW), b = register('ben', PW);
  assert.equal(a.user.role, 'admin');
  assert.equal(b.user.role, 'member');
  assert.match(a.recoveryCode, /^[A-Z2-9]{4}(-[A-Z2-9]{4}){3}$/);
  assert.ok(a.user.recoveryHash && !a.user.recoveryHash.includes(a.recoveryCode), 'only a hash of the code is kept');
  assert.equal(state.projects.length, 2, 'each account starts with its own project');
  assert.throws(() => register('Ada', PW), /taken/);
});

test('passwords that are short, common or the user name are refused', () => {
  assert.throws(() => register('ada', 'short'), /at least 8/);
  assert.throws(() => register('ada', 'password123'), /easy to guess/);
  assert.throws(() => register('adalovelace', 'AdaLovelace'), /easy to guess/);
  assert.throws(() => register('ada', 'aaaaaaaaaa'), /easy to guess/);
});

test('registration can be by invitation only, or closed; the first account is always possible', () => {
  state.settings.accounts = { registration: 'closed' };
  const admin = register('ada', PW).user; // nobody could administer the deployment otherwise
  assert.throws(() => register('ben', PW), /not being created/);
  state.settings.accounts = { registration: 'invite' };
  assert.throws(() => register('ben', PW), /invitation code/);
  const inv = createInvite(admin, { max: 1 });
  assert.equal(register('ben', PW, { invite: inv.code }).user.role, 'member');
  assert.throws(() => register('cy', PW, { invite: inv.code }), /used up/);
  assert.equal(inv.used.length, 1);
});

test('signing in is slowed down after five wrong passwords, for that name', () => {
  make('ada');
  for (let i = 0; i < 5; i++) assert.throws(() => login('ada', 'wrong-password', { ip: '10.0.0.1' }), /wrong user name or password/);
  assert.throws(() => login('ada', PW, { ip: '10.0.0.1' }), /too many failed attempts/);
  resetThrottle();
  assert.ok(login('ada', PW, { ip: '10.0.0.1' }).token);
});

test('sessions: listed with the current one first, ended one by one, and ended by a password change', () => {
  const u = make('ada');
  const s1 = login('ada', PW, { agent: 'Firefox', ip: '10.0.0.1' }), s2 = login('ada', PW, { agent: 'Safari', ip: '10.0.0.2' });
  assert.equal(currentUser(req(s1.token))?.id, u.id);
  const cur = currentSession(req(s2.token))!;
  const list = sessionsOf(u, cur);
  assert.equal(list.length, 2);
  assert.equal(list[0].current, true);
  assert.equal(list[0].agent, 'Safari');
  assert.ok(!JSON.stringify(list).includes(cur.tokenHash), 'the list never carries tokens or their hashes');
  assert.throws(() => changePassword(u, 'not-it', 'another long password'), /current password is wrong/);
  changePassword(u, PW, 'another long password', cur);
  assert.equal(currentUser(req(s1.token)), undefined, 'the other session ended');
  assert.equal(currentUser(req(s2.token))?.id, u.id, 'the one that changed the password stays');
  assert.equal(endSessions(u, { id: cur.id }), 1);
  assert.equal(currentUser(req(s2.token)), undefined);
});

test('the recovery code sets a new password once, ends every session and is replaced', () => {
  const { user, recoveryCode } = register('ada', PW);
  const s = login('ada', PW);
  assert.throws(() => recover('ada', 'AAAA-BBBB-CCCC-DDDD', 'a brand new password'), /wrong user name or recovery code/);
  const r = recover('ada', recoveryCode.toLowerCase().replace(/-/g, ' '), 'a brand new password'); // typed loosely
  assert.equal(currentUser(req(s.token)), undefined);
  assert.notEqual(r.recoveryCode, recoveryCode);
  assert.throws(() => recover('ada', recoveryCode, 'yet another password'), /wrong user name or recovery code/);
  assert.ok(login('ada', 'a brand new password').token);
  assert.equal(user.name, 'ada');
});

test('an administrator can issue a one-time reset code; it expires', () => {
  const admin = make('ada'), ben = make('ben');
  const { code } = issueReset(admin, ben);
  ben.reset!.expiresAt = new Date(Date.now() - 1000).toISOString();
  assert.throws(() => recover('ben', code, 'a brand new password'), /wrong user name or recovery code/);
  const again = issueReset(admin, ben);
  recover('ben', again.code, 'a brand new password');
  assert.equal(ben.reset, undefined, 'used once');
  assert.ok(login('ben', 'a brand new password').token);
});

test('a disabled account is signed out and cannot sign in; the last administrator cannot be disabled', () => {
  const admin = make('ada'), ben = make('ben');
  const s = login('ben', PW);
  setDisabled(admin, ben, true, 'spam');
  assert.equal(currentUser(req(s.token)), undefined);
  assert.throws(() => login('ben', PW), /disabled: spam/);
  assert.throws(() => setDisabled(admin, admin, true), /your own account/);
  setDisabled(admin, ben, false);
  assert.ok(login('ben', PW).token);
});

test('the session cookie is marked Secure only when the site is served over HTTPS', () => {
  assert.ok(!sessionCookie('t', req()).includes('Secure'));
  assert.ok(sessionCookie('t', req(undefined, { 'x-forwarded-proto': 'https' })).includes('; Secure'));
  assert.ok(sessionCookie('t', req()).includes('HttpOnly; SameSite=Lax'));
});

test('profile fields are checked and cleaned', () => {
  const u = make('ada');
  setProfile(u, { displayName: '  Ada L.  ', org: 'Analytical Engines', kind: 'institute', email: 'ada@example.org' });
  assert.deepEqual(u.profile, { displayName: 'Ada L.', org: 'Analytical Engines', kind: 'institute', email: 'ada@example.org' });
  assert.throws(() => setProfile(u, { email: 'not-an-address' }), /e-mail/);
  assert.throws(() => setProfile(u, { kind: 'government' }), /kind must be/);
  assert.throws(() => setProfile(u, { site: 'javascript:alert(1)' }), /http/);
});

test('closing an account erases the profile, releases the name and keeps shared projects for the others', () => {
  const admin = make('ada'), ben = make('ben');
  setProfile(ben, { email: 'ben@example.org' });
  const shared = { id: 'p_shared', name: 'Shared', members: [{ userId: ben.id, role: 'owner' as const }, { userId: admin.id, role: 'editor' as const }], createdAt: '' };
  state.projects.push(shared);
  assert.throws(() => closeAccount(ben, 'wrong'), /password is wrong/);
  assert.throws(() => closeAccount(ben, PW), /only owner of "Shared"/);
  shared.members[1].role = 'owner' as never;
  closeAccount(ben, PW);
  assert.equal(ben.profile, undefined);
  assert.match(ben.name, /^closed-/);
  assert.throws(() => login('ben', PW), /wrong user name or password/);
  assert.deepEqual(shared.members.map((m) => m.userId), [admin.id]);
  assert.ok(!state.projects.some((p) => p.name === "ben's project"), 'a project that was theirs alone is deleted');
  assert.equal(register('ben', PW).user.role, 'member', 'the name is free again');
  assert.throws(() => closeAccount(admin, PW), /only administrator/);
});

// ── Points ──────────────────────────────────────────────────────────────────────────────────────────────────────────
test('points are earned once per thing, and the daily check-in once per day with a bonus on the seventh day', () => {
  const u = make('ada');
  assert.ok(awardOnce(u.id, 'signup', EARN.signup, 'signup'));
  assert.equal(awardOnce(u.id, 'signup', EARN.signup, 'signup'), null);
  assert.equal(balanceOf(u.id), 100);
  // Six earlier days in a row, then today.
  for (let d = 6; d >= 1; d--) ledger().push({ id: `x${d}`, userId: u.id, at: new Date(Date.now() - d * 864e5).toISOString(), delta: EARN.checkin, kind: 'checkin', day: new Date(Date.now() - d * 864e5).toISOString().slice(0, 10) });
  const r = checkin(u);
  assert.deepEqual(r, { points: 5, streak: 7, bonus: 20, already: false });
  assert.equal(checkin(u).already, true);
  assert.equal(balanceOf(u.id), 100 + 6 * 5 + 5 + 20);
});

const card = (id: string, type: GeoCard['type'] = 'operator'): GeoCard => ({
  id, version: '1.0.0', type, source: 'local', status: 'public', discoverable: { name: { en: id }, summary: { en: id }, topics: [], concepts: [], coverage: {}, provider: { id: 'x', name: 'x' }, keywords: [] },
  extensions: {}, evaluation: { ratings: 0, runs: 0 },
});
const run = (userId: string, cards: string[], o: Partial<Run> = {}): Run => ({
  id: `run_${Math.random().toString(36).slice(2, 8)}`, taskId: 't', planId: 'none', status: 'succeeded', acceptance: {}, userId, createdAt: new Date().toISOString(),
  evidence: cards.map((c, i) => ({ stepId: `s${i + 1}`, cardId: c, version: '1.0.0', nodeId: 'gh-compute-01', status: 'ok' as const, startedAt: '', finishedAt: '', checks: [], outputs: {}, assumptions: [], simulated: false })), ...o,
});

test('an approved card earns its owner points by type, and the reviewer for the review', () => {
  const admin = make('ada'), ben = make('ben');
  const c = card('gc:model/yield', 'model');
  state.ownership[c.id] = { userId: ben.id };
  onReview(c, 'approve', admin.id);
  onReview(c, 'approve', admin.id); // a second decision on the same version earns nothing more
  assert.equal(balanceOf(ben.id), EARN.card_approved.model);
  assert.equal(balanceOf(admin.id), EARN.review);
  onReview(card('gc:data/rejected', 'data'), 'reject', admin.id);
  assert.equal(balanceOf(admin.id), 2 * EARN.review, 'a rejection is review work too');
});

test('use by others earns the owner a point per run, capped per user; own runs and cached steps earn nothing', () => {
  const ada = make('ada'), ben = make('ben'), cy = make('cy');
  const c = card('gc:operator/slope-mask');
  state.userCards.push(c);
  state.ownership[c.id] = { userId: ada.id };
  onRun(run(ada.id, [c.id]));
  assert.equal(balanceOf(ada.id), EARN.first_run, 'her own run: the first-run points only');
  for (let i = 0; i < USE_PER_USER + 2; i++) onRun(run(ben.id, [c.id]));
  assert.equal(balanceOf(ada.id), EARN.first_run + USE_PER_USER, 'one user cannot farm a card');
  onRun(run(cy.id, [c.id], { status: 'failed' }));
  const cached = run(cy.id, [c.id]);
  cached.evidence[0].cachedFrom = 'run_earlier';
  onRun(cached);
  assert.equal(balanceOf(ada.id), EARN.first_run + USE_PER_USER, 'a failed run and a replayed step are not uses');
  onRun(run(cy.id, [c.id]));
  assert.equal(balanceOf(ada.id), EARN.first_run + USE_PER_USER + 1);
  const line = ledger().filter((e) => e.userId === ada.id && e.kind === 'card_used');
  assert.equal(line.length, 1, 'uses of a day are one ledger line');
  assert.equal(line[0].n, USE_PER_USER + 1);
  // A draft card earns nothing: only reviewed, public cards count.
  c.status = 'draft';
  onRun(run(make('dee').id, [c.id]));
  assert.equal(balanceOf(ada.id), EARN.first_run + USE_PER_USER + 1);
});

test('administrators grant and take points with a note; a balance never goes below zero', () => {
  const admin = make('ada'), ben = make('ben');
  assert.throws(() => grant(admin, ben.id, 50, ' '), /what the points are for/);
  grant(admin, ben.id, 50, 'workshop prize');
  assert.equal(grant(admin, ben.id, -80, 'correction').delta, -50);
  assert.equal(balanceOf(ben.id), 0);
  assert.equal(levelOf(ben.id).earned, 0, 'grants do not raise the contribution level');
  assert.throws(() => spend(ben.id, 1, 'redeem', 'x', 'x'), /costs 1 points and the account has 0/);
});

test('membership time is redeemed with points, added to what is left, and ends', () => {
  const admin = make('ada'), ben = make('ben');
  assert.equal(planOf(ben), 'free');
  assert.throws(() => redeem(ben, 'pro_30'), /costs 1500 points/);
  grant(admin, ben.id, 4000, 'test');
  const a = redeem(ben, 'pro_30');
  assert.equal(planOf(ben), 'pro');
  assert.equal(membership(ben).source, 'points');
  const b = redeem(ben, 'pro_7');
  assert.equal(Math.round((Date.parse(b.until) - Date.parse(a.until)) / 864e5), 7, 'seven days after the thirty');
  assert.equal(balanceOf(ben.id), 4000 - REDEEM.pro_30.points - REDEEM.pro_7.points);
  ben.planUntil = new Date(Date.now() - 1000).toISOString();
  assert.equal(planOf(ben), 'free', 'after the end date the default plan applies again');
  assert.equal(limitsOf(ben).runsPerDay, PLANS.free.limits.runsPerDay);
  // An administrator's plan without an end date is not replaced by a lower or equal one.
  ben.plan = 'team'; delete ben.planUntil; ben.planSource = 'admin';
  assert.throws(() => redeem(ben, 'pro_30'), /already has Team with no end date/);
  assert.throws(() => redeem(admin, 'team_30'), /administrators already have Team/);
});

test('a higher plan replaces a running lower one only when confirmed', () => {
  const admin = make('ada'), ben = make('ben');
  grant(admin, ben.id, 8000, 'test');
  redeem(ben, 'pro_30');
  assert.throws(() => redeem(ben, 'team_30'), /replaces Pro, which has 30 days left/);
  assert.equal(redeem(ben, 'team_30', { replace: true }).plan, 'team');
  assert.throws(() => redeem(ben, 'pro_7'), /has Team until/);
});

test('the contribution level adds to the plan\'s limits', () => {
  make('ada');
  const ben = make('ben');
  assert.equal(levelOf(ben.id).level.id, 'explorer');
  awardOnce(ben.id, 'card_approved', LEVELS[1].min, 'gc:data/x');
  assert.equal(levelOf(ben.id).level.id, 'contributor');
  assert.equal(levelOf(ben.id).next?.id, 'builder');
  assert.equal(limitsOf(ben).runsPerDay, PLANS.free.limits.runsPerDay + LEVELS[1].bonus.runsPerDay!);
  assert.equal(limitsOf(ben).retentionDays, PLANS.free.limits.retentionDays);
});

test('runs beyond the daily number are paid with points once the start is certain, unless the account turned that off', () => {
  const admin = make('ada'), ben = make('ben');
  const limit = PLANS.free.limits.runsPerDay;
  for (let i = 0; i < limit; i++) state.runs.push(run(ben.id, []));
  assert.equal(runsToday(ben.id), limit);
  assert.throws(() => checkCompute(ben, 2, 0), /runs used in the last 24 h.*costs 4 points.*has 0/);
  grant(admin, ben.id, 10, 'test');
  const c = checkCompute(ben, 2, 0);
  assert.deepEqual({ extra: c.extra, cost: c.cost }, { extra: 2, cost: 4 });
  assert.equal(balanceOf(ben.id), 10, 'checking takes nothing');
  settleCompute(ben, c, 'p_x');
  assert.equal(balanceOf(ben.id), 6);
  ben.spendOnRuns = false;
  assert.throws(() => checkCompute(ben, 1, 0), /allow points to be used/);
  // Within the daily number nothing is charged.
  assert.equal(checkCompute(admin, 1, 0).cost, 0);
});

test('contributors are ranked by what their contributions earned, not by activity or grants', () => {
  const admin = make('ada'), ben = make('ben'), cy = make('cy');
  grant(admin, cy.id, 9000, 'gift');
  checkin(cy);
  const c = card('gc:data/rivers', 'data');
  state.ownership[c.id] = { userId: ben.id };
  onReview(c, 'approve', admin.id);
  const top = contributors();
  assert.deepEqual(top.map((x) => x.name), ['ben', 'ada']);
  assert.equal(top[0].cards, 1);
  assert.equal(top[0].points, EARN.card_approved.data);
});
