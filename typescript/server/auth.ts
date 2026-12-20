import { planOf } from './plans.ts';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { newId, save, state, type Profile, type Project, type ProjectRole, type ProviderKind, type Role, type Session, type User } from './store.ts';

export class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const COOKIE = 'gh_session';
const SESSION_DAYS = 14;
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export function hashPassword(pw: string): string {
  const salt = randomBytes(16);
  return `scrypt$${salt.toString('hex')}$${scryptSync(pw, salt, 32).toString('hex')}`;
}
function verifyPassword(pw: string, stored: string): boolean {
  const [, salt, hash] = stored.split('$');
  if (!salt || !hash) return false; // a closed account has no password
  const got = scryptSync(pw, Buffer.from(salt, 'hex'), 32);
  const want = Buffer.from(hash, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}
const COMMON = new Set(['password', 'password1', 'password123', '12345678', '123456789', '1234567890', 'qwertyui', 'qwerty123', '11111111', '00000000', 'iloveyou', 'abc12345', 'letmein1', 'admin123', 'geoharness']);
/** A password must be long enough to resist guessing and must not be the name or one everybody tries first. */
export function checkPassword(pw: string, name: string) {
  if (typeof pw !== 'string' || pw.length < 8) throw new HttpError(400, 'password: at least 8 characters');
  if (pw.length > 200) throw new HttpError(400, 'password: at most 200 characters');
  if (COMMON.has(pw.toLowerCase()) || pw.toLowerCase() === name.toLowerCase() || /^(.)\1+$/.test(pw)) throw new HttpError(400, 'password: too easy to guess; choose another');
}

export const publicUser = (u: User) => ({
  id: u.id, name: u.name, role: u.role, createdAt: u.createdAt, plan: planOf(u),
  ...(u.profile?.displayName ? { displayName: u.profile.displayName } : {}), ...(u.profile?.org ? { org: u.profile.org } : {}), ...(u.profile?.kind ? { kind: u.profile.kind } : {}),
});

// ── Who may register ────────────────────────────────────────────────────────────────────────────────────────────────
export interface Invite { code: string; by: string; at: string; note?: string; max: number; used: { userId: string; at: string }[]; expiresAt?: string }
const st = state as typeof state & { invites?: Invite[]; audit?: AuditEntry[] };
export const invites = (): Invite[] => (st.invites ??= []);
export type Registration = 'open' | 'invite' | 'closed';
/** GH_REGISTRATION sets the deployment's default; an administrator changes it under Administration. */
export const registration = (): Registration => state.settings.accounts?.registration ?? (['open', 'invite', 'closed'].includes(String(process.env.GH_REGISTRATION)) ? (process.env.GH_REGISTRATION as Registration) : 'open');
const inviteOpen = (i: Invite) => i.used.length < i.max && (!i.expiresAt || Date.parse(i.expiresAt) > Date.now());
export function createInvite(by: User, o: { max?: number; days?: number; note?: string }): Invite {
  const i: Invite = { code: `ghi-${randomBytes(9).toString('base64url')}`, by: by.id, at: new Date().toISOString(), max: Math.min(1000, Math.max(1, Math.round(Number(o.max) || 1))), used: [],
    ...(o.note ? { note: String(o.note).slice(0, 120) } : {}), ...(Number(o.days) > 0 ? { expiresAt: new Date(Date.now() + Math.min(365, Number(o.days)) * 864e5).toISOString() } : {}) };
  invites().push(i);
  audit(by, 'invite.create', i.code.slice(0, 8), `${i.max} use${i.max > 1 ? 's' : ''}`);
  save();
  return i;
}
export function removeInvite(by: User, code: string): boolean {
  const n = invites().length;
  st.invites = invites().filter((i) => i.code !== code);
  if (st.invites.length !== n) { audit(by, 'invite.remove', code.slice(0, 8)); save(); }
  return st.invites.length !== n;
}

// ── A record of what was done to accounts (administrators read it) ─────────────────────────────────────────────────
export interface AuditEntry { at: string; by: string; byName: string; action: string; target?: string; detail?: string }
export function audit(by: Pick<User, 'id' | 'name'> | null, action: string, target?: string, detail?: string) {
  const log = (st.audit ??= []);
  log.push({ at: new Date().toISOString(), by: by?.id ?? '', byName: by?.name ?? 'system', action, ...(target ? { target } : {}), ...(detail ? { detail: detail.slice(0, 300) } : {}) });
  if (log.length > 2000) log.splice(0, log.length - 2000);
}
export const auditLog = (limit = 200) => (st.audit ?? []).slice(-limit).reverse();

// ── Guessing is slowed down: per account name and per address ──────────────────────────────────────────────────────
// GH_MAX_SIGNUPS_PER_IP: new accounts one address may create in 15 minutes (10). A site behind one shared address
// (a campus, a workshop) or a run of the scenario scripts may need more.
const WINDOW_MS = 15 * 60_000, MAX_PER_NAME = 5, MAX_PER_IP = 30, MAX_SIGNUPS_PER_IP = Math.max(1, Number(process.env.GH_MAX_SIGNUPS_PER_IP) || 10);
const tries = new Map<string, { n: number; first: number }>();
function hit(key: string, max: number): number {
  const now = Date.now();
  const t = tries.get(key);
  if (!t || now - t.first > WINDOW_MS) { tries.set(key, { n: 1, first: now }); return 1; }
  t.n++;
  if (tries.size > 20_000) for (const [k, v] of tries) if (now - v.first > WINDOW_MS) tries.delete(k);
  return t.n > max ? Infinity : t.n;
}
function blocked(key: string, max: number): number {
  const t = tries.get(key);
  if (!t || Date.now() - t.first > WINDOW_MS) return 0;
  return t.n >= max ? Math.ceil((t.first + WINDOW_MS - Date.now()) / 60_000) : 0;
}
function guard(name: string, ip: string) {
  const wait = Math.max(blocked(`n:${name}`, MAX_PER_NAME), blocked(`i:${ip}`, MAX_PER_IP));
  if (wait) throw new HttpError(429, `too many failed attempts; try again in ${wait} minute${wait > 1 ? 's' : ''}`);
}
const failed = (name: string, ip: string) => { hit(`n:${name}`, MAX_PER_NAME); hit(`i:${ip}`, MAX_PER_IP); };
/** Tests: forget the attempts counted so far. */
export const resetThrottle = () => tries.clear();

export interface ReqMeta { ip?: string; agent?: string }
/** The caller's address and browser, for the session list. Behind the web proxy the address is the first forwarded one. */
export function metaOf(req: IncomingMessage): ReqMeta {
  const fwd = process.env.GH_TRUST_PROXY === '0' ? '' : String(req.headers['x-forwarded-for'] ?? '').split(',')[0].trim();
  return { ip: (fwd || req.socket?.remoteAddress || '').replace(/^::ffff:/, '').slice(0, 64), agent: String(req.headers['user-agent'] ?? '').slice(0, 200) };
}

// ── Recovery codes ──────────────────────────────────────────────────────────────────────────────────────────────────
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0/O/1/I
function newCode(groups = 4): string {
  const b = randomBytes(groups * 4);
  return Array.from({ length: groups }, (_, g) => Array.from({ length: 4 }, (_, i) => ALPHABET[b[g * 4 + i] % 32]).join('')).join('-');
}
const codeHash = (code: string) => sha(code.toUpperCase().replace(/[^A-Z0-9]/g, ''));
/** A new recovery code for the account: the old one stops working. Returned once, never stored in the clear. */
export function newRecoveryCode(u: User): string {
  const code = newCode();
  u.recoveryHash = codeHash(code);
  save();
  return code;
}

export function register(name: string, password: string, opts: { invite?: string; ip?: string } = {}): { user: User; recoveryCode: string } {
  name = name.trim();
  const first = state.users.length === 0;
  const mode = registration();
  if (!first && mode === 'closed') throw new HttpError(403, 'new accounts are not being created on this deployment; ask its administrator');
  if (!/^[\p{L}\p{N}._-]{2,32}$/u.test(name)) throw new HttpError(400, 'user name: 2–32 letters, digits, . _ -');
  checkPassword(password, name);
  if (opts.ip && hit(`s:${opts.ip}`, MAX_SIGNUPS_PER_IP) === Infinity) throw new HttpError(429, 'too many accounts created from this address; try again later');
  let invite: Invite | undefined;
  if (!first && mode === 'invite') {
    invite = invites().find((i) => i.code === String(opts.invite ?? '').trim());
    if (!invite || !inviteOpen(invite)) throw new HttpError(403, 'an invitation code is required to create an account; the one given is unknown, used up or expired');
  }
  if (state.users.some((u) => u.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, 'user name taken');
  // The first account administers the deployment; everyone after starts as a member.
  const user: User = { id: newId('u'), name, passwordHash: hashPassword(password), role: first ? 'admin' : 'member', createdAt: new Date().toISOString() };
  state.users.push(user);
  const recoveryCode = newRecoveryCode(user);
  invite?.used.push({ userId: user.id, at: user.createdAt });
  const personal: Project = { id: newId('p'), name: `${name}'s project`, members: [{ userId: user.id, role: 'owner' }], createdAt: user.createdAt };
  state.projects.push(personal);
  audit(user, 'account.create', user.id, invite ? `invitation ${invite.code.slice(0, 8)}…` : first ? 'first account: administrator' : undefined);
  save();
  return { user, recoveryCode };
}

function openSession(user: User, meta: ReqMeta): string {
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  state.sessions = state.sessions.filter((s) => Date.parse(s.expiresAt) > now);
  const at = new Date(now).toISOString();
  state.sessions.push({ id: newId('s'), tokenHash: sha(token), userId: user.id, createdAt: at, seenAt: at, expiresAt: new Date(now + SESSION_DAYS * 864e5).toISOString(), ...(meta.agent ? { agent: meta.agent } : {}), ...(meta.ip ? { ip: meta.ip } : {}) });
  user.lastLoginAt = at;
  save();
  return token;
}

export function login(name: string, password: string, meta: ReqMeta = {}): { user: User; token: string } {
  const key = String(name ?? '').trim().toLowerCase(), ip = meta.ip ?? '';
  guard(key, ip);
  const user = state.users.find((u) => u.name.toLowerCase() === key);
  if (!user || !verifyPassword(String(password ?? ''), user.passwordHash)) {
    failed(key, ip);
    throw new HttpError(401, 'wrong user name or password');
  }
  if (user.disabled) throw new HttpError(403, `this account is disabled${user.disabled.reason ? `: ${user.disabled.reason}` : ''}; ask an administrator`);
  tries.delete(`n:${key}`);
  return { user, token: openSession(user, meta) };
}

/** HTTPS in front (the proxy says so, or the public address is https): the cookie is then sent over HTTPS only. */
export const isSecure = (req?: IncomingMessage) => /^https:/i.test(process.env.GH_PUBLIC_URL ?? '') || String(req?.headers['x-forwarded-proto'] ?? '').split(',')[0].trim() === 'https';
export function sessionCookie(token: string | null, req?: IncomingMessage) {
  const attrs = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${token ? SESSION_DAYS * 86400 : 0}${isSecure(req) ? '; Secure' : ''}`;
  return `${COOKIE}=${token ?? ''}; ${attrs}`;
}

function tokenOf(req: IncomingMessage): string | undefined {
  const m = (req.headers.cookie ?? '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  return m?.[1];
}
/** The session the request came with, if it is still good. */
export function currentSession(req: IncomingMessage): Session | undefined {
  const t = tokenOf(req);
  if (!t) return undefined;
  const h = sha(t);
  return state.sessions.find((x) => x.tokenHash === h && Date.parse(x.expiresAt) > Date.now());
}

export function logout(req: IncomingMessage) {
  const t = tokenOf(req);
  if (t) {
    state.sessions = state.sessions.filter((s) => s.tokenHash !== sha(t));
    save();
  }
}

export function currentUser(req: IncomingMessage): User | undefined {
  const s = currentSession(req);
  const u = s && state.users.find((x) => x.id === s.userId);
  if (!u || u.disabled) return undefined;
  // When the session was last used, to the nearest five minutes (the session list shows it).
  if (!s.seenAt || Date.now() - Date.parse(s.seenAt) > 300_000) { s.seenAt = new Date().toISOString(); save(); }
  return u;
}

export function requireUser(req: IncomingMessage, roles?: Role[]): User {
  const u = currentUser(req);
  if (!u) throw new HttpError(401, 'sign in required');
  if (roles && !roles.includes(u.role)) throw new HttpError(403, `requires role: ${roles.join(' or ')}`);
  return u;
}

// ── Password, recovery, sessions ────────────────────────────────────────────────────────────────────────────────────
/** Change the password with the current one. Every other session of the account ends. */
export function changePassword(u: User, current: string, next: string, keep?: Session) {
  if (!verifyPassword(String(current ?? ''), u.passwordHash)) throw new HttpError(403, 'the current password is wrong');
  checkPassword(next, u.name);
  if (next === current) throw new HttpError(400, 'the new password is the same as the current one');
  u.passwordHash = hashPassword(next);
  delete u.reset;
  state.sessions = state.sessions.filter((s) => s.userId !== u.id || s === keep);
  audit(u, 'password.change', u.id);
  save();
}
export const passwordOk = (u: User, pw: string) => verifyPassword(String(pw ?? ''), u.passwordHash);

/**
 * Set a new password with the account's recovery code, or with a one-time code an administrator issued. All sessions
 * end and the recovery code is replaced (the new one is returned once).
 */
export function recover(name: string, code: string, password: string, meta: ReqMeta = {}): { user: User; recoveryCode: string } {
  const key = String(name ?? '').trim().toLowerCase(), ip = meta.ip ?? '';
  guard(`r:${key}`, ip);
  const u = state.users.find((x) => x.name.toLowerCase() === key);
  const h = codeHash(String(code ?? ''));
  const byOwn = !!u?.recoveryHash && u.recoveryHash === h;
  const byAdmin = !!u?.reset && u.reset.hash === h && Date.parse(u.reset.expiresAt) > Date.now();
  if (!u || (!byOwn && !byAdmin)) { failed(`r:${key}`, ip); throw new HttpError(401, 'wrong user name or recovery code'); }
  if (u.disabled) throw new HttpError(403, 'this account is disabled; ask an administrator');
  checkPassword(password, u.name);
  u.passwordHash = hashPassword(password);
  delete u.reset;
  state.sessions = state.sessions.filter((s) => s.userId !== u.id);
  const recoveryCode = newRecoveryCode(u);
  audit(u, 'password.recover', u.id, byAdmin ? 'with an administrator\'s reset code' : 'with the recovery code');
  save();
  return { user: u, recoveryCode };
}
/** An administrator issues a one-time code (valid 24 h) that lets the account's owner set a new password. */
export function issueReset(by: User, u: User): { code: string; expiresAt: string } {
  const code = newCode(3);
  u.reset = { hash: codeHash(code), expiresAt: new Date(Date.now() + 864e5).toISOString() };
  audit(by, 'password.reset_code', u.id, u.name);
  save();
  return { code, expiresAt: u.reset.expiresAt };
}

export const sessionsOf = (u: User, current?: Session) => state.sessions.filter((s) => s.userId === u.id && Date.parse(s.expiresAt) > Date.now())
  .map((s) => ({ id: s.id ?? s.tokenHash.slice(0, 12), createdAt: s.createdAt, seenAt: s.seenAt, expiresAt: s.expiresAt, agent: s.agent, ip: s.ip, current: s === current }))
  .sort((a, b) => Number(b.current) - Number(a.current) || String(b.seenAt ?? '').localeCompare(String(a.seenAt ?? '')));
/** End one session of the account (by its id), or every one but `keep`. Returns how many ended. */
export function endSessions(u: User, which: { id?: string; keep?: Session }): number {
  const n = state.sessions.length;
  state.sessions = state.sessions.filter((s) => s.userId !== u.id || (which.id ? (s.id ?? s.tokenHash.slice(0, 12)) !== which.id : s === which.keep));
  if (state.sessions.length !== n) save();
  return n - state.sessions.length;
}

// ── Profile ─────────────────────────────────────────────────────────────────────────────────────────────────────────
export const PROVIDER_KINDS: ProviderKind[] = ['individual', 'university', 'institute', 'enterprise', 'cloud'];
const clean = (v: unknown, max: number) => String(v ?? '').replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max) || undefined;
export function setProfile(u: User, body: Partial<Record<keyof Profile, unknown>>): Profile {
  const p: Profile = { ...(u.profile ?? {}) };
  if (body.displayName !== undefined) p.displayName = clean(body.displayName, 60);
  if (body.org !== undefined) p.org = clean(body.org, 100);
  if (body.about !== undefined) p.about = clean(body.about, 500);
  if (body.kind !== undefined) {
    if (body.kind && !PROVIDER_KINDS.includes(body.kind as ProviderKind)) throw new HttpError(400, `kind must be one of ${PROVIDER_KINDS.join(', ')}`);
    p.kind = (body.kind as ProviderKind) || undefined;
  }
  if (body.email !== undefined) {
    const e = clean(body.email, 200);
    if (e && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e)) throw new HttpError(400, 'that does not look like an e-mail address');
    p.email = e;
  }
  if (body.site !== undefined) {
    const s = clean(body.site, 200);
    if (s && !/^https?:\/\/[^\s]+$/.test(s)) throw new HttpError(400, 'the website must start with http:// or https://');
    p.site = s;
  }
  u.profile = p;
  save();
  return p;
}

/** Disable or enable an account (administrators). A disabled account is signed out everywhere; what it published stays. */
export function setDisabled(by: User, u: User, disabled: boolean, reason?: string) {
  if (disabled) {
    if (u.id === by.id) throw new HttpError(409, 'you cannot disable your own account');
    if (u.role === 'admin' && state.users.filter((x) => x.role === 'admin' && !x.disabled).length <= 1) throw new HttpError(409, 'keep at least one active administrator');
    u.disabled = { at: new Date().toISOString(), by: by.id, ...(reason ? { reason: String(reason).slice(0, 200) } : {}) };
    state.sessions = state.sessions.filter((s) => s.userId !== u.id);
  } else delete u.disabled;
  audit(by, disabled ? 'account.disable' : 'account.enable', u.id, `${u.name}${reason ? `: ${reason}` : ''}`);
  save();
}

/**
 * Close one's own account. The profile, password and sessions are erased and the name is released; projects where the
 * account was the only member are deleted with their sessions. What it published stays (runs and cards are evidence
 * others may rely on), attributed to a closed account. The last administrator cannot close theirs.
 */
export function closeCheck(u: User, password: string) {
  if (!verifyPassword(String(password ?? ''), u.passwordHash)) throw new HttpError(403, 'the password is wrong');
  if (u.role === 'admin' && state.users.filter((x) => x.role === 'admin' && !x.disabled && !x.closedAt).length <= 1) throw new HttpError(409, 'this is the only administrator: make someone else an administrator first');
  const shared = state.projects.filter((p) => p.members.length > 1 && p.members.some((m) => m.userId === u.id && m.role === 'owner') && !p.members.some((m) => m.userId !== u.id && m.role === 'owner'));
  if (shared.length) throw new HttpError(409, `you are the only owner of ${shared.map((p) => `"${p.name}"`).join(', ')}: make another member an owner, or delete the project, first`);
}
export function closeAccount(u: User, password: string) {
  closeCheck(u, password);
  const solo = new Set(state.projects.filter((p) => p.members.length === 1 && p.members[0].userId === u.id).map((p) => p.id));
  state.projects = state.projects.filter((p) => !solo.has(p.id));
  state.conversations = state.conversations.filter((c) => !solo.has(c.projectId) && c.userId !== u.id);
  for (const p of state.projects) p.members = p.members.filter((m) => m.userId !== u.id);
  state.sessions = state.sessions.filter((s) => s.userId !== u.id);
  if (state.favorites) delete state.favorites[u.id];
  audit(u, 'account.close', u.id, u.name);
  const at = new Date().toISOString();
  u.name = `closed-${u.id.slice(2)}`;
  u.passwordHash = 'closed';
  u.role = 'member';
  u.closedAt = at;
  u.disabled = { at, by: u.id, reason: 'closed by its owner' };
  delete u.profile; delete u.recoveryHash; delete u.reset; delete u.plan; delete u.planUntil; delete u.planSource;
  save();
}

const RANK: Record<ProjectRole, number> = { viewer: 0, editor: 1, owner: 2 };

/** The project named in the `x-gh-project` header, checked against membership. */
export function requireProject(req: IncomingMessage, user: User, min: ProjectRole = 'viewer'): Project {
  const id = String(req.headers['x-gh-project'] ?? '');
  const p = state.projects.find((x) => x.id === id) ?? state.projects.find((x) => x.members.some((m) => m.userId === user.id && m.role === 'owner'));
  if (!p) throw new HttpError(404, 'no project selected');
  const mem = p.members.find((m) => m.userId === user.id);
  if (!mem) throw new HttpError(403, 'not a member of this project');
  if (RANK[mem.role] < RANK[min]) throw new HttpError(403, `requires project role ${min}`);
  return p;
}

export const myProjects = (user: User) => state.projects.filter((p) => p.members.some((m) => m.userId === user.id));
