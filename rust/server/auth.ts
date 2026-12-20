import { planOf } from './plans.ts';
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { newId, save, state, type Project, type ProjectRole, type Role, type User } from './store.ts';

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
  const got = scryptSync(pw, Buffer.from(salt, 'hex'), 32);
  return timingSafeEqual(got, Buffer.from(hash, 'hex'));
}

export const publicUser = (u: User) => ({ id: u.id, name: u.name, role: u.role, createdAt: u.createdAt, plan: planOf(u) });

export function register(name: string, password: string): User {
  name = name.trim();
  if (!/^[\p{L}\p{N}._-]{2,32}$/u.test(name)) throw new HttpError(400, 'user name: 2–32 letters, digits, . _ -');
  if (password.length < 8) throw new HttpError(400, 'password: at least 8 characters');
  if (state.users.some((u) => u.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, 'user name taken');
  // The first account administers the deployment; everyone after starts as a member.
  const user: User = { id: newId('u'), name, passwordHash: hashPassword(password), role: state.users.length ? 'member' : 'admin', createdAt: new Date().toISOString() };
  state.users.push(user);
  const personal: Project = { id: newId('p'), name: `${name}'s project`, members: [{ userId: user.id, role: 'owner' }], createdAt: user.createdAt };
  state.projects.push(personal);
  save();
  return user;
}

export function login(name: string, password: string): { user: User; token: string } {
  const user = state.users.find((u) => u.name.toLowerCase() === String(name ?? '').trim().toLowerCase());
  if (!user || !verifyPassword(String(password ?? ''), user.passwordHash)) throw new HttpError(401, 'wrong user name or password');
  const token = randomBytes(32).toString('base64url');
  const now = Date.now();
  state.sessions = state.sessions.filter((s) => Date.parse(s.expiresAt) > now);
  state.sessions.push({ tokenHash: sha(token), userId: user.id, expiresAt: new Date(now + SESSION_DAYS * 864e5).toISOString() });
  save();
  return { user, token };
}

export function sessionCookie(token: string | null) {
  const attrs = `Path=/; HttpOnly; SameSite=Lax; Max-Age=${token ? SESSION_DAYS * 86400 : 0}`;
  return `${COOKIE}=${token ?? ''}; ${attrs}`;
}

function tokenOf(req: IncomingMessage): string | undefined {
  const m = (req.headers.cookie ?? '').match(new RegExp(`(?:^|;\\s*)${COOKIE}=([^;]+)`));
  return m?.[1];
}

export function logout(req: IncomingMessage) {
  const t = tokenOf(req);
  if (t) {
    state.sessions = state.sessions.filter((s) => s.tokenHash !== sha(t));
    save();
  }
}

export function currentUser(req: IncomingMessage): User | undefined {
  const t = tokenOf(req);
  if (!t) return undefined;
  const s = state.sessions.find((x) => x.tokenHash === sha(t) && Date.parse(x.expiresAt) > Date.now());
  return s && state.users.find((u) => u.id === s.userId);
}

export function requireUser(req: IncomingMessage, roles?: Role[]): User {
  const u = currentUser(req);
  if (!u) throw new HttpError(401, 'sign in required');
  if (roles && !roles.includes(u.role)) throw new HttpError(403, `requires role: ${roles.join(' or ')}`);
  return u;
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
