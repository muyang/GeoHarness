import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join as pathJoin } from 'node:path';
import { GeoCard as GeoCardSchema, type GeoCard } from '../shared/schema/index.ts';
import { CARDS } from './seed.ts';
import { COMMUNITY_NODES, GUEST_NODES, PEERS, PRIVATE_NODES, geonexus } from './sdk/geonexus.ts';
import { save, state, type User } from './store.ts';
import { nodeFetch } from './sdk/transport.ts';

/**
 * Guest GeoNodes: any node that speaks GeoMCP (a third party's server, a laptop running the GeoNexus-SDK) can take
 * part in one project for a limited time. Nobody registers it and no administrator is needed: a project editor gives
 * its address, GeoHarness checks that the node keeps the protocol (`check`), and its cards join that project's
 * catalogue until the stay ends (`join`). The planner and the executor then use the node like any other; movement
 * control treats it as another party's node.
 *
 * What the protocol asks of a guest:
 *   1. `GET /health` answers JSON with `status: "ok"`.
 *   2. `POST /geomcp` speaks JSON-RPC 2.0: `geo.describe` lists the node's skills; an unknown method gets an error object.
 *   3. The skill `catalog.cards` returns GeoHarness GeoCards, each bound to the node itself (`geomcp://<node>/…`).
 *   4. The node's id is its own: not that of a platform node, a peer, or somebody's computer.
 * A key, when the node wants one, is sent as `X-API-Key`; it is kept in the secrets folder, never in the store.
 */
export interface GuestCheck { name: 'health' | 'jsonrpc' | 'describe' | 'identity' | 'catalog' | 'cards' | 'jobs' | 'key'; ok: boolean; required: boolean; detail: string }
export interface Guest {
  id: string; url: string; projectId: string; by: string; at: string; until: string;
  cards: number; data: number; operators: number; rejected: string[]; skills: string[];
  checks: GuestCheck[]; lastSeen?: string; ok: boolean; keyed: boolean;
}
export const HOURS = [1, 8, 24, 168] as const;
const st = state as typeof state & { guests?: Guest[] };
export const guests = (): Guest[] => (st.guests ??= []);
export const guestOfNode = (node: string): Guest | undefined => guests().find((g) => g.id === node && Date.parse(g.until) > Date.now());

const SECRETS = process.env.GH_SECRETS_DIR ?? pathJoin(homedir(), '.config', 'geoharness');
const KEYS = pathJoin(SECRETS, 'guest-node-keys.json');
const readKeys = (): Record<string, string> => { try { return JSON.parse(readFileSync(KEYS, 'utf8')); } catch { return {}; } };
function setKey(id: string, key: string | null) {
  const keys = readKeys();
  if (key) keys[id] = key; else delete keys[id];
  mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
  writeFileSync(KEYS, JSON.stringify(keys), { mode: 0o600 });
  chmodSync(KEYS, 0o600);
}

const cut = (s: unknown, n = 160) => String(s ?? '').replace(/\s+/g, ' ').slice(0, n);
async function post(url: string, key: string | undefined, method: string, params: unknown, timeoutMs = 8000) {
  const res = await nodeFetch(url, '/geomcp', { method: 'POST', headers: { 'content-type': 'application/json', ...(key ? { 'X-API-Key': key } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: 'gh-guest', method, params }), timeoutMs });
  const body = await res.json().catch(() => null) as { jsonrpc?: string; result?: Record<string, unknown>; error?: { code?: number; message?: string } } | null;
  return { status: res.status, body };
}
/** Whose node id this already is, if anyone's. */
function taken(id: string, url: string): string | null {
  if (!/^[A-Za-z0-9][\w.-]{1,62}$/.test(id)) return `"${cut(id, 40)}" is not a usable node id (letters, digits, . _ -)`;
  if (id === 'geoharness' || PRIVATE_NODES.has(id) || /^local-/.test(id)) return `${id} is the id of a GeoHarness node or of somebody's computer`;
  if (COMMUNITY_NODES.has(id)) return `${id} is a community GeoNode of this platform (its owner connects it from Account → Contributions)`;
  if (PEERS.some((p) => p.id === id && p.url !== url)) return `${id} is a peer of this platform at another address`;
  if (PEERS.some((p) => p.id === id)) return `${id} is already a peer of this platform; its cards are in every project`;
  if (state.nodes.some((n) => n.id === id) || geonexus.listNodes().some((n) => n.id === id)) return `${id} is a node of this platform`;
  return null;
}

export interface Checked { node: string | null; checks: GuestCheck[]; ok: boolean; cards: GeoCard[]; rejected: string[]; skills: string[] }
/**
 * Does the node at `url` keep the protocol? Nothing is admitted here; `join` runs this and then admits.
 * `expect`: the id the node must call itself (a community node its owner registered under that id).
 */
export async function check(url: string, key?: string, opts: { expect?: string } = {}): Promise<Checked> {
  const checks: GuestCheck[] = [];
  const add = (name: GuestCheck['name'], ok: boolean, detail: string, required = true) => { checks.push({ name, ok, required, detail }); return ok; };
  const done = (node: string | null, cards: GeoCard[] = [], rejected: string[] = [], skills: string[] = []): Checked => ({ node, checks, ok: checks.every((c) => c.ok || !c.required), cards, rejected, skills });

  let health: { status?: string; node?: string; version?: string; sdk_version?: string } | null = null;
  try {
    const r = await nodeFetch(url, '/health', { timeoutMs: 5000 });
    health = await r.json().catch(() => null);
    add('health', r.ok && health?.status === 'ok', r.ok && health?.status === 'ok' ? `answers ok${health.version ?? health.sdk_version ? ` (version ${cut(health.version ?? health.sdk_version, 20)})` : ''}` : `GET /health answered HTTP ${r.status}${health ? ` with status "${cut(health.status, 30)}"` : ', not JSON'}`);
  } catch (e) {
    add('health', false, `GeoHarness cannot reach ${url} (${cut((e as Error).message, 80)}); the address must be one this server can reach`);
    return done(null);
  }
  if (!checks[0].ok) return done(null);

  let desc: Record<string, unknown> | undefined;
  try {
    const bad = await post(url, key, 'geo.no-such-method', {});
    const d = await post(url, key, 'geo.describe', {});
    if (d.status === 401 || d.status === 403) { add('key', false, key ? 'the node refused this key' : 'the node wants a key'); return done(null); }
    desc = d.body?.result;
    add('jsonrpc', d.body?.jsonrpc === '2.0' && !!bad.body?.error, d.body?.jsonrpc !== '2.0' ? 'POST /geomcp did not answer JSON-RPC 2.0' : bad.body?.error ? 'JSON-RPC 2.0; an unknown method is refused with an error object' : 'an unknown method was not refused with a JSON-RPC error');
  } catch (e) {
    add('jsonrpc', false, `POST /geomcp failed (${cut((e as Error).message, 80)})`);
    return done(null);
  }
  const skills = (Array.isArray(desc?.skills) ? desc!.skills as { name?: string }[] : []).map((s) => String(s?.name ?? '')).filter(Boolean).slice(0, 500);
  add('describe', skills.length > 0, skills.length ? `geo.describe lists ${skills.length} skills` : 'geo.describe lists no skills');
  const node = String(desc?.node_id ?? desc?.node ?? health?.node ?? '');
  const clash = !node ? 'the node does not say its id (geo.describe node_id, or /health node)'
    : opts.expect ? (node === opts.expect ? null : `the node calls itself ${cut(node, 40)}, but it is registered here as ${opts.expect}: start it with that id`)
      : taken(node, url);
  add('identity', !clash, clash ?? `calls itself ${node}`);
  add('jobs', skills.includes('job.status'), skills.includes('job.status') ? 'runs long calls as jobs (job.status)' : 'no job.status: a long call holds its connection open', false);
  if (!skills.includes('catalog.cards')) { add('catalog', false, 'no catalog.cards skill: the node does not say what it offers as GeoCards'); return done(node || null, [], [], skills); }
  if (clash) return done(node || null, [], [], skills);

  const cards: GeoCard[] = [], rejected: string[] = [];
  try {
    const r = await post(url, key, 'geo.execute', { skill: 'catalog.cards', geocards: [], params: {}, request_id: `guest.check.${Date.now().toString(36)}` }, 30_000);
    if (r.status === 401 || r.status === 403) { add('key', false, key ? 'the node refused this key' : 'the node wants a key'); return done(node, [], [], skills); }
    const out = (r.body?.result as { outputs?: { cards?: unknown[] } } | undefined)?.outputs;
    if (r.body?.error || !Array.isArray(out?.cards)) { add('catalog', false, `catalog.cards did not return cards${r.body?.error ? ` (${cut(r.body.error.message, 100)})` : ''}`); return done(node, [], [], skills); }
    add('catalog', true, `catalog.cards returned ${out.cards.length} cards`);
    for (const raw of out.cards.slice(0, 2000)) {
      const p = GeoCardSchema.safeParse(raw);
      const cid = cut((raw as { id?: string })?.id ?? '?', 80);
      if (!p.success) { rejected.push(`${cid}: ${p.error.issues[0]?.path.join('.')} ${cut(p.error.issues[0]?.message, 80)}`); continue; }
      const c = p.data as GeoCard;
      if (!c.invocable?.binding.uri.startsWith(`geomcp://${node}/`)) { rejected.push(`${cid}: bound to another node`); continue; }
      const mine = (x: GeoCard) => { const e = x.extensions as { guest?: { node?: string }; community?: { node?: string } } | undefined; return e?.guest?.node === node || e?.community?.node === node; };
      if (CARDS.some((x) => x.id === c.id && !mine(x)) || state.userCards.some((x) => x.id === c.id)) { rejected.push(`${cid}: a card with this id exists already`); continue; }
      cards.push(c);
    }
    add('cards', cards.length > 0, `${cards.length} cards keep the GeoCard schema and are bound to ${node}${rejected.length ? `; ${rejected.length} refused (${rejected[0]})` : ''}`);
  } catch (e) {
    add('catalog', false, `catalog.cards failed (${cut((e as Error).message, 80)})`);
  }
  return done(node, cards, rejected, skills);
}

const guestTag = (c: GeoCard) => (c.extensions as { guest?: { node: string; project: string; until: string; by: string } } | undefined)?.guest;
function unload(id: string) {
  for (let i = CARDS.length - 1; i >= 0; i--) if (guestTag(CARDS[i])?.node === id) CARDS.splice(i, 1);
}
function install(g: Guest, cards: GeoCard[]) {
  unload(g.id);
  for (const c of cards) CARDS.push({ ...c, source: 'third_party', extensions: { ...(c.extensions ?? {}), guest: { node: g.id, project: g.projectId, until: g.until, by: g.by } } } as GeoCard);
}
function admit(g: Guest, key?: string) {
  GUEST_NODES.set(g.id, { url: g.url, key, projectId: g.projectId, until: Date.parse(g.until), lastSeen: Date.now(), ok: true });
}

/** Admit the node at `url` to a project for `hours`. Throws with the failed checks when it does not keep the protocol. */
export async function join(u: User, projectId: string, url: string, key: string | undefined, hours: number): Promise<Guest> {
  const r = await check(url, key);
  if (!r.ok || !r.node) throw Object.assign(new Error(`the node does not keep the protocol: ${r.checks.filter((c) => !c.ok && c.required).map((c) => c.detail).join('; ')}`), { status: 422, checks: r.checks });
  const other = guests().find((g) => g.id === r.node && g.projectId !== projectId && Date.parse(g.until) > Date.now());
  if (other) throw Object.assign(new Error(`${r.node} is taking part in another project until ${other.until.slice(0, 16).replace('T', ' ')}`), { status: 409 });
  const now = new Date();
  const g: Guest = {
    id: r.node, url, projectId, by: u.id, at: now.toISOString(), until: new Date(now.getTime() + hours * 3600_000).toISOString(),
    cards: r.cards.length, data: r.cards.filter((c) => c.type === 'data').length, operators: r.cards.filter((c) => c.type !== 'data').length,
    rejected: r.rejected.slice(0, 20), skills: r.skills.slice(0, 200), checks: r.checks, lastSeen: now.toISOString(), ok: true, keyed: !!key,
  };
  st.guests = [...guests().filter((x) => x.id !== g.id), g];
  setKey(g.id, key ?? null);
  admit(g, key);
  install(g, r.cards);
  save();
  console.log(`[guests] ${g.id} (${url}) takes part in ${projectId} until ${g.until}: ${g.cards} cards`);
  return g;
}
export function leave(id: string, why = 'removed') {
  const g = guests().find((x) => x.id === id);
  if (!g) return false;
  unload(id);
  GUEST_NODES.delete(id);
  setKey(id, null);
  st.guests = guests().filter((x) => x.id !== id);
  save();
  console.log(`[guests] ${id} left ${g.projectId} (${why})`);
  return true;
}
export function extend(id: string, hours: number): Guest {
  const g = guests().find((x) => x.id === id);
  if (!g) throw Object.assign(new Error('unknown guest node'), { status: 404 });
  g.until = new Date(Date.now() + hours * 3600_000).toISOString();
  const n = GUEST_NODES.get(id);
  if (n) n.until = Date.parse(g.until);
  for (const c of CARDS) { const t = guestTag(c); if (t?.node === id) t.until = g.until; }
  save();
  return g;
}

/** Every minute: guests whose time is up leave; the others are asked for their health. */
async function tick() {
  for (const g of [...guests()]) {
    if (Date.parse(g.until) <= Date.now()) { leave(g.id, 'its time was up'); continue; }
    const n = GUEST_NODES.get(g.id);
    const ok = await fetch(`${g.url}/health`, { signal: AbortSignal.timeout(4000) }).then((r) => r.ok, () => false);
    if (ok) g.lastSeen = new Date().toISOString();
    g.ok = ok;
    if (n) { n.ok = ok; if (ok) n.lastSeen = Date.now(); }
  }
}
/** After a restart: guests still within their stay come back with their cards (read again from the node). */
export async function restoreGuests() {
  const keys = readKeys();
  for (const g of [...guests()]) {
    if (Date.parse(g.until) <= Date.now()) { leave(g.id, 'its time was up'); continue; }
    admit(g, keys[g.id]);
    const r = await check(g.url, keys[g.id]).catch(() => null);
    const n = GUEST_NODES.get(g.id)!;
    if (r?.ok && r.node === g.id) { install(g, r.cards); g.cards = r.cards.length; g.ok = true; } else { g.ok = false; n.ok = false; }
  }
  const t = setInterval(() => { void tick().catch(() => {}); }, 60_000);
  t.unref?.();
}

export function publicGuest(g: Guest, viewer: User) {
  const p = state.projects.find((x) => x.id === g.projectId);
  const mayRemove = g.by === viewer.id || viewer.role === 'admin' || !!p?.members.some((m) => m.userId === viewer.id && m.role === 'owner');
  return { id: g.id, endpoint: g.url, by: state.users.find((x) => x.id === g.by)?.name ?? '—', at: g.at, until: g.until, cards: g.cards, data: g.data, operators: g.operators, rejected: g.rejected.length, checks: g.checks, online: g.ok, lastSeen: g.lastSeen, keyed: g.keyed, mayRemove };
}
