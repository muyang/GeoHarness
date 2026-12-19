import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { GeoCard, Run } from '../shared/schema/index.ts';
import { audit } from './auth.ts';
import { bus } from './events.ts';
import { check, guests, type GuestCheck } from './guests.ts';
import { limitsLoad, nodeLimit, setNodeMax } from './limits.ts';
import { setCardPolicy } from './movement.ts';
import { endpointProblem } from './netguard.ts';
import { limitsOf, planHooks, PLANS } from './plans.ts';
import { awardOnce, awardServed, awardUptime, EARN, pointHooks } from './points.ts';
import { relayAlive, relayDrop } from './relay.ts';
import { CARDS, DATA_DIR } from './seed.ts';
import { COMMUNITY_NODES, GUEST_NODES, PEERS, PRIVATE_NODES, geonexus, nodeDisabled } from './sdk/geonexus.ts';
import { nodeFetch } from './sdk/transport.ts';
import { communityOf, save, state, type ProviderKind, type User } from './store.ts';

/**
 * Community GeoNodes: anyone with an account connects a GeoNode of their own — a cloud provider's cluster, an
 * institute's server, a company's data platform, somebody's workstation — and offers its data, operators and
 * computing power to the network.
 *
 *   1. Register  The account names the node (its id is also the namespace of its cards) and gets a connect token,
 *                shown once, and a one-line command for the node kit (`geonode/kit.py`).
 *   2. Connect   The node calls in with the token and says where it is (or that it has no address of its own and will
 *                work through the relay). The server checks that it keeps the protocol (the same check as for guest
 *                nodes) and reads its catalogue. From then on the owner plans and runs with the node.
 *   3. Admit     The owner asks for admission; a reviewer or an administrator decides. An admitted node's cards are
 *                public, and when it carries the platform's operators it also takes steps for others when the
 *                platform's own node is busy or down.
 *
 * Rules the server keeps whatever the node says:
 *   - a card's id lies in the node's namespace (`gc:<type>/<node id>.<name>`) and is bound to the node itself;
 *   - until the node is admitted its cards are seen and used by its owner only (and by reviewers while it is in review);
 *   - the node's health is what the server itself observes (one check a minute), never what the node reports;
 *   - how a dataset may move is the node's own declaration (`open`, `ask`, `stay`); a step that reads data that stays
 *     runs on the node that holds it (server/movement.ts);
 *   - the node's key lives in the secrets folder, never in the store; the connect token is stored as a hash.
 */
export type NodeState = 'new' | 'connected' | 'review' | 'admitted' | 'suspended';
export interface Capacity { cpu?: number; memGB?: number; gpu?: string; platform?: string; concurrency?: number }
export interface CommunityNode {
  /** The node's id, chosen by its owner; also the namespace of its cards. */
  id: string;
  name: string; about?: string;
  ownerId: string;
  createdAt: string;
  tokenHash: string; tokenHint: string;
  status: NodeState;
  /** Where the server reaches it: its own address, or `relay://<id>` when it works through the relay. */
  endpoint?: string;
  relay?: boolean;
  keyed?: boolean;
  checks?: GuestCheck[]; checkedAt?: string;
  /** Why the last connect did not go through, for the owner. */
  problem?: string;
  cards: { total: number; data: number; operators: number; rejected: string[] };
  skills?: string[];
  capacity?: Capacity;
  /** Platform operators the node also runs, and the version of the operator library it runs them with. */
  carries?: string[];
  library?: string;
  /** Its owner's runs go to it first when it carries the operator (default: yes). */
  preferOwn?: boolean;
  revision?: number; version?: string; host?: string;
  lastSeen?: string; online?: boolean;
  /** Health as observed by the server, per UTC day: checks that passed, and checks made. */
  health?: Record<string, { ok: number; total: number }>;
  served?: { steps: number; forOthers: number; lastAt?: string };
  admission?: { requestedAt?: string; note?: string; decidedAt?: string; by?: string; decision?: 'admit' | 'decline' | 'suspend' | 'resume'; reason?: string; admittedAt?: string };
  /** Cards an admitted node began to offer after it was admitted: public at once, and shown to reviewers until one has looked. */
  changed?: { at: string; added: string[] };
}

const st = state as typeof state & { communityNodes?: CommunityNode[] };
export const communityNodes = (): CommunityNode[] => (st.communityNodes ??= []);
export const communityNode = (id: string) => communityNodes().find((n) => n.id === id);
export class CommunityError extends Error {
  constructor(public status: number, message: string, public checks?: GuestCheck[]) { super(message); }
}
const err = (status: number, message: string, checks?: GuestCheck[]) => new CommunityError(status, message, checks);

// ── Secrets and the last catalogue ─────────────────────────────────────────────────────────────────────────────────
const SECRETS = process.env.GH_SECRETS_DIR ?? join(homedir(), '.config', 'geoharness');
const KEYS = join(SECRETS, 'community-node-keys.json');
const readKeys = (): Record<string, string> => { try { return JSON.parse(readFileSync(KEYS, 'utf8')); } catch { return {}; } };
function setKey(id: string, key: string | null) {
  if (process.env.NODE_TEST_CONTEXT && !process.env.GH_SECRETS_DIR) return; // tests never write into the real secrets folder
  const keys = readKeys();
  if (key) keys[id] = key; else delete keys[id];
  mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
  writeFileSync(KEYS, JSON.stringify(keys), { mode: 0o600 });
  chmodSync(KEYS, 0o600);
}
const cacheFile = (id: string) => `${DATA_DIR}/cache/community-${id}.json`;
const hash = (s: string) => createHash('sha256').update(s).digest('hex');
const today = (at = Date.now()) => new Date(at).toISOString().slice(0, 10);

// ── The platform's operator library ────────────────────────────────────────────────────────────────────────────────
/**
 * The version of the platform's operator library: a hash of the files that hold the operators. A node that carries
 * the operators says which version it runs; only the same version stands in for the platform's own node, so a step
 * gives the same result wherever it ran. `geonode/kit.py` computes the same hash.
 */
export const LIBRARY_FILES = ['skills.py', 'analysis.py'];
let lib: { at: number; value: string } | undefined;
export function libraryVersion(): string {
  if (lib && Date.now() - lib.at < 5000) return lib.value;
  const h = createHash('sha256');
  for (const f of LIBRARY_FILES) {
    const p = new URL(`../geonode/${f}`, import.meta.url);
    if (existsSync(p)) h.update(readFileSync(p, 'utf8').replace(/\r\n/g, '\n'));
  }
  lib = { at: Date.now(), value: h.digest('hex').slice(0, 16) };
  return lib.value;
}

// ── Ids and tokens ─────────────────────────────────────────────────────────────────────────────────────────────────
const RESERVED = new Set(['geoharness', 'geonexus', 'registry', 'platform', 'hub', 'admin', 'api', 'local', 'cloud', 'unbound', 'node', 'public', 'community', 'relay', 'guest']);
/** Why an id cannot be a community node's, or null. */
export function idProblem(id: string): string | null {
  if (!/^[a-z][a-z0-9-]{2,23}$/.test(id) || id.endsWith('-') || id.includes('--')) return 'the id is 3 to 24 lower-case letters, digits and single hyphens, starting with a letter (e.g. wuhan-uni-rs)';
  if (RESERVED.has(id) || /^(local|cloud|gh|geoharness)-/.test(id)) return `${id} is reserved for the platform's own nodes`;
  if (communityNode(id)) return `${id} is taken by another community GeoNode`;
  if (PEERS.some((p) => p.id === id) || PRIVATE_NODES.has(id) || GUEST_NODES.has(id) || guests().some((g) => g.id === id) || state.nodes.some((n) => n.id === id) || geonexus.listNodes().some((n) => n.id === id)) return `${id} is the id of a node this platform already knows`;
  return null;
}
function newToken(n: CommunityNode): string {
  const token = `ghn_${randomBytes(24).toString('base64url')}`;
  n.tokenHash = hash(token);
  n.tokenHint = token.slice(-4);
  return token;
}
/** The node behind a connect token (`Authorization: Bearer ghn_…`). */
export function authNode(id: string, authorization?: string): CommunityNode {
  const n = communityNode(id);
  const token = (authorization ?? '').replace(/^Bearer\s+/i, '');
  if (!n || !token) throw err(401, 'unknown GeoNode or missing connect token');
  const a = Buffer.from(hash(token)), b = Buffer.from(n.tokenHash);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw err(403, 'this connect token is not valid for the GeoNode (it may have been replaced: copy the new one from Account → Contributions)');
  if (state.users.find((u) => u.id === n.ownerId)?.disabled) throw err(403, 'the account that owns this GeoNode is disabled');
  return n;
}
export const connectCommand = (n: CommunityNode, token: string, apiUrl: string) => `python geonode/kit.py serve ./${n.id} --hub ${apiUrl} --node ${n.id} --token ${token}`;

// ── Register, change, withdraw ─────────────────────────────────────────────────────────────────────────────────────
export function createNode(u: User, body: { id?: string; name?: string; about?: string }): { node: CommunityNode; token: string } {
  const id = String(body.id ?? '').trim().toLowerCase();
  const bad = idProblem(id);
  if (bad) throw err(communityNode(id) ? 409 : 400, bad);
  const mine = communityNodes().filter((n) => n.ownerId === u.id).length;
  const max = limitsOf(u).communityNodes;
  if (mine >= max) throw err(403, `this account may connect ${max} GeoNode${max > 1 ? 's' : ''} of its own (it has ${mine}). A larger plan or a higher contribution level allows more: Account → Membership & points.`);
  const node: CommunityNode = {
    id, name: String(body.name ?? '').trim().slice(0, 80) || id, ...(body.about?.trim() ? { about: body.about.trim().slice(0, 400) } : {}),
    ownerId: u.id, createdAt: new Date().toISOString(), tokenHash: '', tokenHint: '', status: 'new',
    cards: { total: 0, data: 0, operators: 0, rejected: [] }, preferOwn: true,
  };
  const token = newToken(node);
  communityNodes().push(node);
  save();
  audit(u, 'node.register', id);
  return { node, token };
}
export function updateNode(n: CommunityNode, body: { name?: string; about?: string; preferOwn?: boolean }) {
  if (body.name !== undefined) n.name = String(body.name).trim().slice(0, 80) || n.id;
  if (body.about !== undefined) { const a = String(body.about).trim().slice(0, 400); if (a) n.about = a; else delete n.about; }
  if (body.preferOwn !== undefined) n.preferOwn = !!body.preferOwn;
  retag(n);
  save();
  return n;
}
/** A new connect token: the old one stops working at once (the running node must be restarted with the new one). */
export function rotateToken(n: CommunityNode): string {
  const token = newToken(n);
  relayDrop(n.id);
  save();
  return token;
}
/** Withdraw the node: its cards leave the catalogue, its key and its last catalogue are deleted. */
export function removeNode(by: User, n: CommunityNode) {
  unload(n.id);
  COMMUNITY_NODES.delete(n.id);
  relayDrop(n.id);
  setKey(n.id, null);
  try { rmSync(cacheFile(n.id), { force: true }); } catch { /* nothing cached */ }
  st.communityNodes = communityNodes().filter((x) => x.id !== n.id);
  save();
  audit(by, 'node.withdraw', n.id, by.id === n.ownerId ? undefined : 'by an administrator');
  console.log(`[community] ${n.id} withdrawn by ${by.name}`);
}

// ── Cards ──────────────────────────────────────────────────────────────────────────────────────────────────────────
const cardState = (n: CommunityNode): 'private' | 'review' | 'public' => (n.status === 'admitted' ? 'public' : n.status === 'review' ? 'review' : 'private');
const providerName = (n: CommunityNode) => { const u = state.users.find((x) => x.id === n.ownerId); return u?.profile?.org || u?.profile?.displayName || u?.name || n.id; };
function unload(id: string) {
  for (let i = CARDS.length - 1; i >= 0; i--) if (communityOf(CARDS[i])?.node === id) CARDS.splice(i, 1);
}
/** Put the node's cards in the catalogue as its status allows: its owner's alone, in review, or public. */
function install(n: CommunityNode, cards: GeoCard[]) {
  unload(n.id);
  const s = cardState(n);
  for (const c of cards) {
    CARDS.push({
      ...c, source: 'third_party', status: s === 'public' ? 'public' : s === 'review' ? 'review' : 'prerelease',
      discoverable: { ...c.discoverable, provider: { id: n.id, name: providerName(n), node: n.id } },
      extensions: { ...(c.extensions ?? {}), community: { node: n.id, owner: n.ownerId, state: s } },
    } as GeoCard);
    // How a dataset may move is the node's own declaration; the node enforces it too.
    if (c.type === 'data') { const p = (c.extensions as { movement?: { policy?: string } } | undefined)?.movement?.policy; setCardPolicy(c.id, p === 'stay' || p === 'ask' ? p : 'open'); }
  }
}
/** The node's status or its owner's name changed: the cards already in the catalogue follow. */
function retag(n: CommunityNode) {
  const s = cardState(n);
  for (const c of CARDS) {
    const tag = communityOf(c);
    if (tag?.node !== n.id) continue;
    tag.state = s;
    c.status = s === 'public' ? 'public' : s === 'review' ? 'review' : 'prerelease';
    c.discoverable.provider = { id: n.id, name: providerName(n), node: n.id };
  }
}
/** A card of a community node keeps to the node's namespace: `gc:<type>/<node id>.<name>`. */
export function inNamespace(nodeId: string, cardId: string): boolean {
  const m = cardId.match(/^gc:[a-z]+\/(.+)$/);
  return !!m && m[1].startsWith(`${nodeId}.`) && /^[a-z0-9][a-z0-9._-]*$/.test(m[1].slice(nodeId.length + 1));
}
const MAX_CARDS = Number(process.env.GH_COMMUNITY_MAX_CARDS ?? 500);

// ── Connect and heartbeat (the node calls these with its token) ────────────────────────────────────────────────────
function live(n: CommunityNode, key: string | undefined, ok: boolean) {
  const usable = !!n.library && n.library === libraryVersion();
  COMMUNITY_NODES.set(n.id, {
    url: n.endpoint!, key, ownerId: n.ownerId, admitted: n.status === 'admitted', ok, lastSeen: n.lastSeen ? Date.parse(n.lastSeen) : 0,
    carries: new Set(usable ? n.carries ?? [] : []), concurrency: Math.max(1, Math.min(32, n.capacity?.concurrency ?? 2)),
  });
  setNodeMax(n.id, Math.max(1, Math.min(32, n.capacity?.concurrency ?? 2)));
}
const cap = (c: unknown): Capacity => {
  const x = (c && typeof c === 'object' ? c : {}) as Record<string, unknown>;
  const num = (v: unknown, lo: number, hi: number) => (Number.isFinite(Number(v)) && Number(v) >= lo ? Math.min(hi, Math.round(Number(v) * 10) / 10) : undefined);
  const out: Capacity = { cpu: num(x.cpu, 1, 4096), memGB: num(x.memGB, 0.1, 65536), concurrency: num(x.concurrency, 1, 32), gpu: typeof x.gpu === 'string' && x.gpu.trim() ? x.gpu.trim().slice(0, 80) : undefined, platform: typeof x.platform === 'string' ? x.platform.slice(0, 60) : undefined };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined)) as Capacity;
};

export interface ConnectBody { endpoint?: string; relay?: boolean; key?: string; capacity?: unknown; carries?: unknown; library?: string; revision?: number; version?: string; host?: string }
/** Read the node's catalogue and take it in. Throws with the failed checks when the node does not keep the protocol. */
async function admitCatalogue(n: CommunityNode, key: string | undefined) {
  const r = await check(n.endpoint!, key, { expect: n.id });
  n.checks = r.checks;
  n.checkedAt = new Date().toISOString();
  const kept: GeoCard[] = [], rejected = [...r.rejected];
  for (const c of r.cards) {
    if (!inNamespace(n.id, c.id)) { rejected.push(`${c.id}: the id must lie in the node's namespace (gc:${c.type}/${n.id}.<name>)`); continue; }
    if (kept.length >= MAX_CARDS) { rejected.push(`${c.id}: more than ${MAX_CARDS} cards`); continue; }
    kept.push(c);
  }
  // A node may offer no cards at all when it carries the platform's operators: it then offers computing power.
  const computeOnly = !kept.length && (n.carries?.length ?? 0) > 0;
  const failed = r.checks.filter((c) => !c.ok && c.required && !(computeOnly && (c.name === 'cards' || c.name === 'catalog')));
  if (failed.length || !r.node) {
    n.problem = failed.map((c) => c.detail).join('; ') || 'the node did not say its id';
    throw err(422, `the node does not keep the protocol: ${n.problem}`, r.checks);
  }
  delete n.problem;
  n.skills = r.skills.slice(0, 300);
  n.cards = { total: kept.length, data: kept.filter((c) => c.type === 'data').length, operators: kept.filter((c) => c.type !== 'data').length, rejected: rejected.slice(0, 30) };
  mkdirSync(`${DATA_DIR}/cache`, { recursive: true });
  if (!process.env.NODE_TEST_CONTEXT) writeFileSync(cacheFile(n.id), JSON.stringify(kept));
  // What an admitted node adds later was not seen at admission: it is public at once (the node is trusted), and
  // reviewers are shown what is new until one of them has looked at it.
  if (n.status === 'admitted') {
    const had = new Set(CARDS.filter((c) => communityOf(c)?.node === n.id).map((c) => c.id));
    const added = kept.map((c) => c.id).filter((id) => !had.has(id));
    if (added.length && had.size) {
      n.changed = { at: new Date().toISOString(), added: [...new Set([...(n.changed?.added ?? []), ...added])].slice(0, 50) };
      audit(null, 'node.catalogue', n.id, `added after admission: ${added.slice(0, 8).join(', ')}${added.length > 8 ? ` and ${added.length - 8} more` : ''}`);
    }
  }
  install(n, kept);
  return kept;
}
/** A reviewer has looked at what an admitted node added. */
export function acknowledge(by: User, n: CommunityNode) {
  if (!n.changed) return n;
  audit(by, 'node.reviewed', n.id, `${n.changed.added.length} added card${n.changed.added.length === 1 ? '' : 's'} looked at`);
  delete n.changed;
  save();
  return n;
}

/**
 * A connect is a handshake that takes a moment (the server calls the node back and reads its catalogue). Until it is
 * through, the node is not online, and nothing else decides its state: not a health check that began before it, not
 * the relay polls the handshake itself needs.
 */
const connecting = new Set<string>();
const handshakes = new Map<string, number>();

export async function connect(n: CommunityNode, body: ConnectBody): Promise<{ ok: true; status: NodeState; message: string; heartbeat_s: number; cards: number; rejected: string[]; library: string; carries: number; relay: boolean }> {
  const relay = !!body.relay;
  let endpoint: string;
  if (relay) endpoint = `relay://${n.id}`;
  else {
    endpoint = String(body.endpoint ?? '').trim().replace(/\/$/, '');
    if (!/^https?:\/\/[^/\s?#]+$/.test(endpoint)) throw err(400, 'endpoint: the node\'s base address, e.g. http://203.0.113.7:8881 (or connect with relay when the node has no address this server can reach)');
    const no = await endpointProblem(endpoint);
    if (no) throw err(400, no);
    const other = communityNodes().find((x) => x.id !== n.id && x.endpoint === endpoint);
    if (other) throw err(409, `${endpoint} is the address of another community GeoNode (${other.id})`);
  }
  const key = typeof body.key === 'string' && body.key.trim() ? body.key.trim().slice(0, 400) : undefined;
  if (!relay && !key) throw err(400, 'key: a node with an address of its own must ask for a key (the kit creates one); send it so this server can call the node');
  n.endpoint = endpoint;
  n.relay = relay;
  n.keyed = !!key;
  n.capacity = cap(body.capacity);
  n.carries = Array.isArray(body.carries) ? [...new Set(body.carries.map(String))].filter((s) => /^[a-z0-9][a-z0-9._-]{1,60}$/.test(s)).slice(0, 200) : [];
  n.library = typeof body.library === 'string' ? body.library.slice(0, 64) : undefined;
  n.revision = Number(body.revision) || 1;
  n.version = typeof body.version === 'string' ? body.version.slice(0, 40) : undefined;
  n.host = typeof body.host === 'string' ? body.host.slice(0, 80) : undefined;
  // The node is reachable under its id from now on, so the check below can call it (through the relay too).
  const shake = (handshakes.get(n.id) ?? 0) + 1;
  handshakes.set(n.id, shake);
  connecting.add(n.id);
  n.online = false;
  live(n, key, false);
  try {
    await admitCatalogue(n, key);
  } catch (e) {
    if (handshakes.get(n.id) === shake) { connecting.delete(n.id); n.online = false; live(n, key, false); }
    save();
    throw e;
  }
  // A newer connect of the same node (it was started twice) decides instead of this one.
  if (handshakes.get(n.id) !== shake) throw err(409, 'the node connected again while this connect was being checked');
  connecting.delete(n.id);
  setKey(n.id, key ?? null);
  n.lastSeen = new Date().toISOString();
  n.online = true;
  if (n.status === 'new') n.status = 'connected';
  live(n, key, true);
  retag(n);
  save();
  const mismatch = (n.carries?.length ?? 0) > 0 && n.library !== libraryVersion();
  console.log(`[community] ${n.id} connected (${relay ? 'relay' : endpoint}): ${n.cards.total} cards, carries ${n.carries?.length ?? 0} operators${mismatch ? ' (another library version: not used as a replica)' : ''}`);
  return {
    ok: true, status: n.status, heartbeat_s: 30, cards: n.cards.total, rejected: n.cards.rejected, library: libraryVersion(), carries: mismatch ? 0 : n.carries?.length ?? 0, relay,
    message: `${n.cards.total} card${n.cards.total === 1 ? '' : 's'} taken in${n.cards.rejected.length ? `, ${n.cards.rejected.length} refused` : ''}`
      + (mismatch ? `; the operator library on this node (${n.library ?? 'unknown'}) is not the platform's (${libraryVersion()}): update the node's copy of the repository to stand in for the platform's node` : '')
      + (n.status === 'admitted' ? '; the node is admitted: its cards are public' : n.status === 'review' ? '; admission is being reviewed' : '; the cards are yours alone until the node is admitted (ask under Account → Contributions)'),
  };
}

export async function heartbeat(n: CommunityNode, body: { revision?: number; load?: number }): Promise<{ status: NodeState; heartbeat_s: number; reload: boolean; library: string }> {
  if (!n.endpoint) throw err(409, 'connect first');
  n.lastSeen = new Date().toISOString();
  const rev = Number(body.revision) || n.revision || 1;
  let reload = false;
  if (rev !== n.revision) {
    // The node's data or operators changed: read its catalogue again.
    n.revision = rev;
    reload = true;
    try { await admitCatalogue(n, readKeys()[n.id]); retag(n); } catch (e) { console.warn(`[community] ${n.id}: catalogue r${rev} not taken in (${(e as Error).message})`); }
  }
  const cur = COMMUNITY_NODES.get(n.id);
  if (!cur) live(n, readKeys()[n.id], !!n.online);
  save();
  return { status: n.status, heartbeat_s: 30, reload, library: libraryVersion() };
}

// ── Admission ──────────────────────────────────────────────────────────────────────────────────────────────────────
/** The owner asks for admission. Only a node that is connected, online and passed the protocol check can ask. */
export function requestAdmission(u: User, n: CommunityNode, note?: string) {
  if (n.status === 'admitted') throw err(409, 'the node is admitted already');
  if (n.status === 'review') throw err(409, 'admission is being reviewed already');
  if (n.status === 'suspended') throw err(409, `the node is suspended${n.admission?.reason ? ` (${n.admission.reason})` : ''}: an administrator resumes it`);
  if (n.status === 'new' || !n.endpoint) throw err(409, 'connect the node first: start the node kit with the command shown when the node was registered');
  if (!n.online) throw err(409, 'the node is offline: start it, and ask again when it shows as online');
  if (!n.cards.total && !(n.carries?.length && n.library === libraryVersion())) throw err(409, 'the node offers nothing yet: no cards, and it does not carry the platform\'s operators');
  const p = state.users.find((x) => x.id === n.ownerId)?.profile;
  if (!p?.displayName && !p?.org) throw err(409, 'say who provides the node first: a display name or an organisation under Account → Profile (it is shown with the node\'s cards)');
  n.status = 'review';
  n.admission = { ...(n.admission ?? {}), requestedAt: new Date().toISOString(), ...(note?.trim() ? { note: note.trim().slice(0, 600) } : {}), decidedAt: undefined, decision: undefined, by: undefined, reason: undefined };
  retag(n);
  save();
  audit(u, 'node.submit', n.id);
  return n;
}
export type Decision = 'admit' | 'decline' | 'suspend' | 'resume';
/** A reviewer's or an administrator's decision about a node. */
export function decide(by: User, n: CommunityNode, decision: Decision, reason?: string): CommunityNode {
  const why = String(reason ?? '').trim().slice(0, 400);
  const from: Record<Decision, NodeState[]> = { admit: ['review'], decline: ['review'], suspend: ['admitted'], resume: ['suspended'] };
  if (!from[decision]?.includes(n.status)) throw err(409, `a node that is ${n.status} cannot be ${decision === 'admit' ? 'admitted' : decision === 'decline' ? 'declined' : decision === 'suspend' ? 'suspended' : 'resumed'}`);
  if (by.id === n.ownerId && decision === 'admit' && state.users.filter((u) => (u.role === 'admin' || u.role === 'reviewer') && !u.disabled && !u.closedAt).length > 1) throw err(403, 'somebody else decides about your own node');
  if ((decision === 'decline' || decision === 'suspend') && !why) throw err(400, 'say why, so the owner knows what to change');
  const now = new Date().toISOString();
  n.status = decision === 'admit' || decision === 'resume' ? 'admitted' : decision === 'decline' ? 'connected' : 'suspended';
  n.admission = { ...(n.admission ?? {}), decidedAt: now, by: by.id, decision, ...(why ? { reason: why } : { reason: undefined }), ...(decision === 'admit' ? { admittedAt: now } : {}) };
  retag(n);
  const cur = COMMUNITY_NODES.get(n.id);
  if (cur) cur.admitted = n.status === 'admitted';
  if (decision === 'admit') awardOnce(n.ownerId, 'node_admitted', EARN.node_admitted, n.id, `${n.name} admitted to the network`);
  save();
  audit(by, `node.${decision}`, n.id, why || undefined);
  console.log(`[community] ${n.id}: ${decision} by ${by.name}${why ? ` (${why})` : ''}`);
  return n;
}

// ── Health, as the server observes it ──────────────────────────────────────────────────────────────────────────────
/** A day counts as healthy when the server checked the node for long enough and nearly every check passed. */
export const HEALTHY = { minChecks: 360, ratio: 0.9, graceDays: 7 };
const healthyDay = (h?: { ok: number; total: number }) => !!h && h.total >= HEALTHY.minChecks && h.ok / h.total >= HEALTHY.ratio;
export function uptime(n: CommunityNode, days: number): number | null {
  let ok = 0, total = 0;
  for (let i = 0; i < days; i++) { const h = n.health?.[today(Date.now() - i * 86_400_000)]; if (h) { ok += h.ok; total += h.total; } }
  return total ? Math.round((ok / total) * 1000) / 10 : null;
}
async function probe(n: CommunityNode): Promise<boolean> {
  // A relayed node is asked like any other: the question waits for one of its polls, so a node that is gone does not answer.
  if (n.relay && !relayAlive(n.id)) return false;
  try { return (await nodeFetch(n.endpoint!, '/health', { timeoutMs: 4000 })).ok; } catch { return false; }
}
/**
 * A relayed node asked for work: it is there. (A node with an address of its own is online when this server can
 * call it, which only the health check shows.)
 */
export function seen(n: CommunityNode) {
  if (!n.relay || n.online || !n.endpoint || connecting.has(n.id)) return;
  n.online = true;
  n.lastSeen = new Date().toISOString();
  const cur = COMMUNITY_NODES.get(n.id);
  if (cur) { cur.ok = true; cur.lastSeen = Date.now(); } else live(n, readKeys()[n.id], true);
  console.log(`[community] ${n.id} is online (relay)`);
  save();
}
/** One round of health checks; also what a day of good health earns. `now` is for tests. */
export async function tick(now = Date.now(), ask: (n: CommunityNode) => Promise<boolean> = probe) {
  const day = today(now);
  let changed = false;
  await Promise.all(communityNodes().filter((n) => n.endpoint && !connecting.has(n.id)).map(async (n) => {
    const shake = handshakes.get(n.id);
    const ok = await ask(n);
    // The node connected (again) while it was being asked: the answer is about what it was before.
    if (connecting.has(n.id) || handshakes.get(n.id) !== shake) return;
    const h = ((n.health ??= {})[day] ??= { ok: 0, total: 0 });
    h.total++;
    if (ok) { h.ok++; n.lastSeen = new Date(now).toISOString(); }
    if (n.online !== ok) { changed = true; console.log(`[community] ${n.id} is ${ok ? 'online' : 'offline'}`); }
    n.online = ok;
    const cur = COMMUNITY_NODES.get(n.id);
    if (cur) { cur.ok = ok; if (ok) cur.lastSeen = now; }
    for (const d of Object.keys(n.health)) if (d < today(now - 40 * 86_400_000)) delete n.health[d];
    // Yesterday and the days before: a healthy day of an admitted node earns once.
    if (n.status === 'admitted') for (const d of Object.keys(n.health)) if (d < day && d >= (n.admission?.admittedAt ?? '').slice(0, 10) && healthyDay(n.health[d])) awardUptime(n.ownerId, n.id, d);
  }));
  if (changed || new Date(now).getUTCMinutes() % 5 === 0) save();
}

/** Look at the node again now: its health, and (when it answers) its catalogue. */
export async function recheck(n: CommunityNode): Promise<CommunityNode> {
  if (!n.endpoint) throw err(409, 'the node has not connected yet');
  const key = readKeys()[n.id];
  const shake = handshakes.get(n.id);
  const ok = await probe(n);
  if (connecting.has(n.id) || handshakes.get(n.id) !== shake) return n; // connecting right now: the handshake decides
  n.online = ok;
  live(n, key, ok);
  if (ok) {
    n.lastSeen = new Date().toISOString();
    // A failed check stays on the node for its owner to read (`problem`, `checks`).
    try { await admitCatalogue(n, key); retag(n); } catch { /* recorded on the node */ }
  }
  save();
  return n;
}

// ── What providing earns ───────────────────────────────────────────────────────────────────────────────────────────
/**
 * Pro for as long as an admitted node of the account stays healthy: online now, or healthy on one of the last
 * `graceDays` days (a node may be down for a few days without the account losing its plan at once).
 */
export function providerPlan(userId: string, now = Date.now()): { plan: 'pro'; why: string; until?: string } | undefined {
  let best: { plan: 'pro'; why: string; until?: string } | undefined;
  for (const n of communityNodes()) {
    if (n.ownerId !== userId || n.status !== 'admitted') continue;
    if (n.online) return { plan: 'pro', why: `${n.name} (${n.id}) is admitted and online` };
    for (let i = 0; i < HEALTHY.graceDays; i++) {
      const d = today(now - i * 86_400_000);
      // The day of admission counts: there is no history yet.
      if (!healthyDay(n.health?.[d]) && (n.admission?.admittedAt ?? '').slice(0, 10) !== d) continue;
      const until = new Date(Date.parse(`${d}T00:00:00Z`) + (HEALTHY.graceDays + 1) * 86_400_000).toISOString();
      if (!best || (best.until ?? '') < until) best = { plan: 'pro', why: `${n.name} (${n.id}) is admitted; it is offline now and keeps the plan until ${until.slice(0, 10)}`, until };
      break;
    }
  }
  return best;
}
planHooks.provider = (userId) => providerPlan(userId);
/** The nodes an account runs itself: its community nodes and the nodes of its local workspaces. */
planHooks.ownNodes = (userId) => new Set([
  ...communityNodes().filter((n) => n.ownerId === userId).map((n) => n.id),
  ...[...PRIVATE_NODES].filter(([, v]) => v.ownerId === userId).map(([id]) => id),
]);
pointHooks.cardOwner = (card) => communityOf(card)?.owner;

/** A finished run: steps a community node really ran (not replayed from the cache), and those it ran for somebody else. */
export function onRun(run: Run) {
  const by = new Map<string, number>();
  for (const e of run.evidence) if (e.status === 'ok' && !e.cachedFrom && communityNode(e.nodeId)) by.set(e.nodeId, (by.get(e.nodeId) ?? 0) + 1);
  for (const [id, steps] of by) {
    const n = communityNode(id)!;
    const s = (n.served ??= { steps: 0, forOthers: 0 });
    s.steps += steps;
    s.lastAt = new Date().toISOString();
    if (run.userId && run.userId !== n.ownerId && n.status === 'admitted' && ['succeeded', 'accepted'].includes(run.status)) {
      s.forOthers += steps;
      awardServed(n.ownerId, n.id, steps);
    }
  }
  if (by.size) save();
}
bus.on('run', (run: Run) => { try { onRun(run); } catch (e) { console.error('[community] run not counted:', (e as Error).message); } });

// ── Replicas: who else can run a step ──────────────────────────────────────────────────────────────────────────────
export interface Routed {
  /** Where the step goes. */
  node: string;
  /** Why it is not the operator's own node. */
  why?: 'own' | 'offline' | 'busy';
  /** Others that could take it if this one does not answer, best first. */
  alternates: string[];
}
const load = (node: string) => { const l = limitsLoad()[nodeLimit(node).key]; return l ? (l.active + l.waiting) / Math.max(1, l.max) : 0; };
const homeOnline = (home: string) => !nodeDisabled(home) && (geonexus.listNodes().find((n) => n.id === home)?.status ?? 'online') !== 'offline';
/**
 * Where a step whose inputs are all free to move should run. Its operator's own node, unless:
 *   own      the requester has a node of their own that carries the operator (and wants its own work there);
 *   offline  the operator's node is down or disabled, and an admitted node carries the operator (failover);
 *   busy     every slot of the operator's node is taken, and an admitted node has a free one (overflow).
 * Only nodes that run the platform's own version of the operator library are considered, so the result is the same.
 */
export function routeStep(home: string, skill: string, opts: { userId?: string; enabled?: boolean } = {}): Routed {
  const all = [...COMMUNITY_NODES].filter(([id, n]) => id !== home && n.ok && n.carries.has(skill) && !nodeDisabled(id));
  const own = all.filter(([id, n]) => n.ownerId === opts.userId && communityNode(id)?.preferOwn !== false).map(([id]) => id).sort((a, b) => load(a) - load(b));
  const shared = opts.enabled === false ? [] : all.filter(([id, n]) => n.admitted && !own.includes(id)).map(([id]) => id).sort((a, b) => load(a) - load(b));
  const up = homeOnline(home);
  if (own.length) return { node: own[0], why: 'own', alternates: [...own.slice(1), ...(up ? [home] : []), ...shared] };
  if (!up && shared.length) return { node: shared[0], why: 'offline', alternates: shared.slice(1) };
  if (up && shared.length && load(home) >= 1 && load(shared[0]) < 1) return { node: shared[0], why: 'busy', alternates: [home, ...shared.slice(1)] };
  return { node: home, alternates: shared };
}

// ── Start-up ───────────────────────────────────────────────────────────────────────────────────────────────────────
let timer: NodeJS.Timeout | undefined;
/** After a restart: every connected node is reachable again under its id, with its last catalogue until it is read anew. */
export async function restoreCommunity() {
  const keys = readKeys();
  for (const n of communityNodes()) {
    if (!n.endpoint) continue;
    live(n, keys[n.id], false);
    try { if (existsSync(cacheFile(n.id))) install(n, JSON.parse(readFileSync(cacheFile(n.id), 'utf8')) as GeoCard[]); } catch { /* read from the node below */ }
  }
  // Read each catalogue again in the background: a node that is down keeps its last one (shown as offline).
  void Promise.all(communityNodes().filter((n) => n.endpoint).map(async (n) => {
    try { await admitCatalogue(n, keys[n.id]); n.online = true; live(n, keys[n.id], true); retag(n); }
    catch { n.online = false; }
  })).then(() => save());
  timer ??= setInterval(() => { void tick().catch(() => {}); }, 60_000);
  timer.unref?.();
}

// ── Views ──────────────────────────────────────────────────────────────────────────────────────────────────────────
const userName = (id: string) => { const u = state.users.find((x) => x.id === id); return u?.profile?.displayName || u?.name || '—'; };
/** What everyone may know about an admitted node: who provides it, what it offers, how reliable it has been. */
export function publicNode(n: CommunityNode) {
  const u = state.users.find((x) => x.id === n.ownerId);
  return {
    id: n.id, name: n.name, about: n.about, status: n.status, online: !!n.online,
    provider: { name: userName(n.ownerId), org: u?.profile?.org, kind: u?.profile?.kind as ProviderKind | undefined, site: u?.profile?.site },
    cards: { total: n.cards.total, data: n.cards.data, operators: n.cards.operators },
    carries: n.library === libraryVersion() ? n.carries?.length ?? 0 : 0,
    capacity: n.capacity ?? {}, relay: !!n.relay,
    uptime7: uptime(n, 7), uptime30: uptime(n, 30), served: n.served?.forOthers ?? 0,
    admittedAt: n.admission?.admittedAt, createdAt: n.createdAt,
  };
}
/** What the owner (and whoever decides about admission) sees: also the checks, the address and what is still missing. */
export function ownerNode(n: CommunityNode) {
  const libraryOk = !n.carries?.length || n.library === libraryVersion();
  return {
    ...publicNode(n), ownerId: n.ownerId, owner: userName(n.ownerId),
    endpoint: n.relay ? undefined : n.endpoint, tokenHint: n.tokenHint, keyed: !!n.keyed,
    checks: n.checks ?? [], checkedAt: n.checkedAt, problem: n.problem, rejected: n.cards.rejected,
    carried: n.carries ?? [], libraryOk, library: n.library, preferOwn: n.preferOwn !== false,
    lastSeen: n.lastSeen, version: n.version, host: n.host, revision: n.revision,
    servedAll: n.served?.steps ?? 0, changed: n.changed,
    admission: n.admission ? { ...n.admission, byName: n.admission.by ? userName(n.admission.by) : undefined } : undefined,
    health: Object.entries(n.health ?? {}).sort(([a], [b]) => a.localeCompare(b)).slice(-30).map(([day, h]) => ({ day, ok: h.ok, total: h.total })),
    plan: PLANS.pro.name,
  };
}
export const nodesOf = (userId: string) => communityNodes().filter((n) => n.ownerId === userId);
/** The account is closed: its nodes are withdrawn. */
export function closeAccountNodes(u: User) { for (const n of nodesOf(u.id)) removeNode(u, n); }
