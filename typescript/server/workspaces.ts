import { readable } from './sdk/cardversion.ts';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { GeoCard, Run } from '../shared/schema/index.ts';
import { bus } from './events.ts';
import { WS_DIR } from './paths.ts';
import { limitsOf, PLANS, planOf, runsToday } from './plans.ts';
import { buildReport, reportMarkdown, resultGeojson, runManifest } from './report.ts';
import { DATA_DIR } from './seed.ts';
import { GeoMcpError, geonexus, PRIVATE_NODES, type ExecuteRequest, type ExecuteResult } from './sdk/geonexus.ts';
import { allConcepts, getCard, getConcept, newId, save, state, type Project, type User } from './store.ts';
import { uploadFile, UPLOAD_DIR } from './uploads.ts';
import type { MovePolicy } from './movement.ts';

/**
 * Workspaces: where a project's work is kept. Like Codex's cloud and local environments:
 *
 *  - cloud: a folder on the GeoHarness server (data/workspaces/<id>), counted against the owner's plan (storage, runs,
 *    jobs at once). Uploads of the project go into its data/ folder; reports, manifests and results into tasks/.
 *  - local: a folder on the owner's computer, laid out by the GeoNexus-SDK (geonode/local.py) and served by an SDK
 *    factory node that connects itself to GeoHarness with a one-time token and keeps a lease with heartbeats. Its files
 *    become GeoCards private to the owner: never listed for anyone else, never in the shared GeoKG, never read by
 *    another user's run. Results of the owner's runs are copied back into the folder.
 *
 * Both have the same layout (geoharness.workspace/1): workspace.json, data/, node/inventory.json (node-inventory/1.0),
 * cards/, tasks/<task>/…, reports/.
 */
export const LAYOUT = 'geoharness.workspace/1';
export interface WsResource {
  id: string; name: string; path?: string; adapter: string; kind: 'vector' | 'table';
  cardId?: string; concept?: string; suggest?: string[]; features?: number; rows?: number; geometry?: string;
  bbox?: number[]; license?: string; sha256?: string; problem?: string;
}
export interface Workspace {
  id: string; projectId: string; ownerId: string; kind: 'cloud' | 'local'; name: string; createdAt: string;
  /** Local: the folder and computer the connector reported. */
  folder?: string; host?: string;
  node?: { id: string; endpoint?: string; connectedAt?: string; lastSeen?: string; revision?: number; online?: boolean;
    /** Skills the connector says its node carries: `ws.profile`, and the platform's operators when it can compute. */
    skills?: string[] };
  /** How each file may move (resource id → policy); a file not named here stays on its computer (server/movement.ts). */
  movement?: Record<string, MovePolicy>;
  /** Local: the owner lets this computer take part in the project's tasks until then (members may plan and run with its files). */
  lend?: { until: string; at: string };
  /** sha256 of the connect token (the token itself is shown once); its last four characters. */
  tokenHash?: string; tokenHint?: string;
  /** GeoKG concepts chosen in GeoHarness for files that do not declare one (resource id → concept). */
  concepts?: Record<string, string>;
  resources?: WsResource[];
  /** Files waiting to be copied into a local folder (the connector pulls them with its heartbeat). */
  outbox?: { path: string; ref: { kind: 'report' | 'manifest' | 'result' | 'task' | 'plan' | 'card' | 'merge' | 'board-report'; id: string }; at: string }[];
  synced?: number;
}
const st = state as typeof state & { workspaces?: Workspace[] };
export const workspaces = (): Workspace[] => (st.workspaces ??= []);
export const getWorkspace = (id: string) => workspaces().find((w) => w.id === id);
export const projectWorkspace = (p: Project) => (p.workspaceId ? getWorkspace(p.workspaceId) : undefined);
const LEASE_S = 90;
export const HEARTBEAT_S = 20;

// ── Secrets: local node keys (GeoHarness sends them to call the node), outside the store, mode 0600 ──────────────────
const SECRETS = process.env.GH_SECRETS_DIR ?? join(homedir(), '.config', 'geoharness');
const KEYS = join(SECRETS, 'workspace-node-keys.json');
let keys: Record<string, string> = {};
try { if (existsSync(KEYS)) keys = JSON.parse(readFileSync(KEYS, 'utf8')); } catch (e) { console.warn(`[workspaces] could not read ${KEYS}: ${(e as Error).message}`); }
function setKey(wsId: string, key: string | null) {
  keys = { ...keys };
  if (key) keys[wsId] = key; else delete keys[wsId];
  mkdirSync(SECRETS, { recursive: true, mode: 0o700 });
  writeFileSync(KEYS, JSON.stringify(keys, null, 2), { mode: 0o600 });
  chmodSync(KEYS, 0o600);
}
const hash = (s: string) => createHash('sha256').update(s).digest('hex');

// Private nodes come back after a restart; their lease starts again from the last heartbeat.
for (const w of workspaces()) {
  if (w.kind === 'local' && w.node?.endpoint && keys[w.id]) PRIVATE_NODES.set(w.node.id, { url: w.node.endpoint, key: keys[w.id], ownerId: w.ownerId, workspaceId: w.id, lastSeen: Date.parse(w.node.lastSeen ?? '') || 0 });
}

// ── Usage and plan limits ───────────────────────────────────────────────────────────────────────────────────────────
function du(path: string, budget = { n: 0 }): number {
  if (!existsSync(path) || budget.n > 200_000) return 0;
  const s = statSync(path);
  if (!s.isDirectory()) { budget.n++; return s.size; }
  let total = 0;
  for (const e of readdirSync(path, { withFileTypes: true })) {
    if (e.isSymbolicLink()) continue;
    total += du(join(path, e.name), budget);
  }
  return total;
}
const usageCache = new Map<string, { at: number; v: ReturnType<typeof measure> }>();
function measure(userId: string) {
  const owned = state.projects.filter((p) => p.members.some((m) => m.userId === userId && m.role === 'owner')).map((p) => p.id);
  const wsBytes = workspaces().filter((w) => w.ownerId === userId && w.kind === 'cloud').reduce((s, w) => s + du(`${WS_DIR}/${w.id}`), 0);
  const runBytes = state.runs.filter((r) => r.projectId && owned.includes(r.projectId)).reduce((s, r) => s + du(`${DATA_DIR}/runs/${r.id}`), 0);
  const upBytes = state.userCards.filter((c) => state.ownership[c.id]?.userId === userId).reduce((s, c) => { const f = uploadFile(c); return s + (f && f.startsWith(UPLOAD_DIR) ? du(f) : 0); }, 0);
  return { bytes: wsBytes + runBytes + upBytes, workspaces: wsBytes, runs: runBytes, uploads: upBytes };
}
/** Cloud storage the account uses: its cloud workspaces, the run outputs of projects it owns, its uploads (cached 60 s). */
export function storageUsed(userId: string, fresh = false) {
  const c = usageCache.get(userId);
  if (c && !fresh && Date.now() - c.at < 60_000) return c.v;
  const v = measure(userId);
  usageCache.set(userId, { at: Date.now(), v });
  return v;
}
export function usageOf(u: User, runningJobs: number) {
  const l = limitsOf(u), tier = planOf(u);
  const mine = workspaces().filter((w) => w.ownerId === u.id);
  return {
    plan: tier, name: PLANS[tier].name, price: PLANS[tier].price, limits: l,
    used: { runsToday: runsToday(u.id), jobs: runningJobs, storageMB: Math.round(storageUsed(u.id).bytes / 1e5) / 10, cloudWorkspaces: mine.filter((w) => w.kind === 'cloud').length, localWorkspaces: mine.filter((w) => w.kind === 'local').length },
    plans: Object.fromEntries(Object.entries(PLANS).map(([k, v]) => [k, { name: v.name, price: v.price, limits: v.limits }])),
  };
}
/** Before work that writes to the cloud: the owner of the project must have storage left. */
export function checkStorage(projectId: string) {
  const owner = state.projects.find((p) => p.id === projectId)?.members.find((m) => m.role === 'owner')?.userId;
  const u = state.users.find((x) => x.id === owner);
  if (!u) return;
  const used = storageUsed(u.id).bytes / 1e6, max = limitsOf(u).storageMB;
  if (used >= max) throw Object.assign(new Error(`the project owner's ${PLANS[planOf(u)].name.en} plan has ${max} MB of cloud storage and ${Math.round(used)} MB are used: delete old runs, move data to a local workspace, or ask an admin for a larger plan`), { status: 507 });
}

// ── Create, connect, heartbeat ──────────────────────────────────────────────────────────────────────────────────────
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'workspace';
export function createWorkspace(u: User, p: Project, kind: 'cloud' | 'local', name?: string): { ws: Workspace; token?: string } {
  const l = limitsOf(u);
  const n = workspaces().filter((w) => w.ownerId === u.id && w.kind === kind).length;
  const max = kind === 'cloud' ? l.cloudWorkspaces : l.localWorkspaces;
  if (n >= max) throw Object.assign(new Error(`your ${PLANS[planOf(u)].name.en} plan allows ${max} ${kind} workspace${max > 1 ? 's' : ''}; remove one or ask an admin for a larger plan`), { status: 429 });
  const id = newId('ws').replace('_', '_').toLowerCase().replace(/[^a-z0-9_]/g, '');
  const ws: Workspace = { id, projectId: p.id, ownerId: u.id, kind, name: (name || p.name).trim().slice(0, 80), createdAt: new Date().toISOString() };
  if (kind === 'local') ws.node = { id: `local-${id.slice(3)}` };
  workspaces().push(ws);
  if (!p.workspaceId && p.members.some((m) => m.userId === u.id && m.role === 'owner')) p.workspaceId = ws.id;
  let token: string | undefined;
  if (kind === 'cloud') writeCloudLayout(ws);
  else token = rotateToken(ws);
  save();
  return { ws, token };
}
export function rotateToken(ws: Workspace): string {
  const token = `ghw_${randomBytes(24).toString('base64url')}`;
  ws.tokenHash = hash(token);
  ws.tokenHint = token.slice(-4);
  save();
  return token;
}
/** The command that starts the connector on the owner's computer. */
export function connectCommand(ws: Workspace, token: string, apiUrl: string) {
  return `python geonode/local.py serve ~/GeoHarness/${slug(ws.name)} --geoharness ${apiUrl} --workspace ${ws.id} --token ${token}`;
}
export function authWorkspace(id: string, auth: string | undefined): Workspace {
  const ws = getWorkspace(id);
  const token = (auth ?? '').replace(/^Bearer\s+/i, '');
  if (!ws || ws.kind !== 'local' || !ws.tokenHash || !token) throw Object.assign(new Error('unknown workspace or missing token'), { status: 401 });
  const a = Buffer.from(hash(token)), b = Buffer.from(ws.tokenHash);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw Object.assign(new Error('this token is not valid for the workspace (it may have been replaced)'), { status: 403 });
  return ws;
}
export async function connect(ws: Workspace, body: { endpoint?: string; node_id?: string; key?: string; revision?: number; folder?: string; host?: string; layout?: string; skills?: string[] }) {
  const endpoint = String(body.endpoint ?? '').replace(/\/$/, '');
  if (!/^https?:\/\/[^/\s]+$/.test(endpoint)) throw Object.assign(new Error('endpoint must be the node\'s base URL, e.g. http://100.64.0.2:8871'), { status: 400 });
  if (body.node_id !== ws.node?.id) throw Object.assign(new Error(`this workspace's node is ${ws.node?.id}; the folder says ${body.node_id} (start it with --workspace ${ws.id})`), { status: 409 });
  if (!body.key || String(body.key).length < 16) throw Object.assign(new Error('the node key is missing'), { status: 400 });
  const health = await fetch(`${endpoint}/health`, { signal: AbortSignal.timeout(5000) }).then((r) => r.json()).catch((e) => { throw Object.assign(new Error(`GeoHarness cannot reach ${endpoint} (${(e as Error).message}); set GH_LOCAL_HOST to an address this server can reach (Tailscale, LAN)`), { status: 502 }); });
  if (health?.status !== 'ok') throw Object.assign(new Error(`${endpoint}/health did not answer ok`), { status: 502 });
  setKey(ws.id, String(body.key));
  const now = new Date().toISOString();
  PRIVATE_NODES.set(ws.node!.id, { url: endpoint, key: String(body.key), ownerId: ws.ownerId, workspaceId: ws.id, lastSeen: Date.now() });
  const was = ws.node?.online;
  ws.node = { ...ws.node!, endpoint, connectedAt: now, lastSeen: now, revision: Number(body.revision ?? 1), online: true, skills: skillList(body.skills) };
  ws.folder = body.folder ? String(body.folder).slice(0, 300) : ws.folder;
  ws.host = body.host ? String(body.host).slice(0, 100) : ws.host;
  await loadCards(ws);
  // Results made while the folder was away are queued again.
  if (!ws.outbox?.length) queueExisting(ws);
  save();
  if (!was) bus.emit('node', { workspaceId: ws.id, nodeId: ws.node.id, online: true, projectId: ws.projectId, ownerId: ws.ownerId });
  const ready = (ws.resources ?? []).filter((r) => r.cardId).length;
  return { ok: true, heartbeat_s: HEARTBEAT_S, policy: nodePolicy(ws), message: `${ready} of ${(ws.resources ?? []).length} files usable${(ws.resources ?? []).some((r) => !r.concept) ? '; choose what the others hold in GeoHarness' : ''}` };
}
const skillList = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, 200) : []);
/** What the node is told about its files: how each may move. The node refuses to hand out a file that stays. */
export const nodePolicy = (ws: Workspace): Record<string, MovePolicy> => Object.fromEntries((ws.resources ?? []).map((r) => [r.id, ws.movement?.[r.id] ?? 'stay']));
/** Can the workspace's node run operators on its own files (compute comes to the data)? */
export const nodeComputes = (ws: Workspace) => (ws.node?.skills ?? []).some((s) => s !== 'ws.profile' && s !== 'job.status');
/** Is this computer taking part in its project's tasks right now? */
export const lending = (ws: Workspace) => !!ws.lend && Date.parse(ws.lend.until) > Date.now();
/** The owner lets the computer take part in the project for `hours` (0 ends it). Files keep their movement policy. */
export function setLend(ws: Workspace, hours: number) {
  if (hours > 0) ws.lend = { until: new Date(Date.now() + hours * 3600_000).toISOString(), at: new Date().toISOString() };
  else delete ws.lend;
  save();
}
export function setMovement(ws: Workspace, resource: string, policy: MovePolicy) {
  if (!(ws.resources ?? []).some((r) => r.id === resource)) throw Object.assign(new Error('unknown file of this workspace'), { status: 404 });
  ws.movement = { ...(ws.movement ?? {}), [resource]: policy };
  save();
}
export async function heartbeat(ws: Workspace, body: { revision?: number; synced?: string[]; skills?: string[] }) {
  const n = PRIVATE_NODES.get(ws.node?.id ?? '');
  if (!n) throw Object.assign(new Error('not connected: the connector connects first'), { status: 409 });
  n.lastSeen = Date.now();
  const was = ws.node!.online;
  ws.node!.lastSeen = new Date().toISOString();
  ws.node!.online = true;
  if (Array.isArray(body.skills)) ws.node!.skills = skillList(body.skills);
  if (!was) bus.emit('node', { workspaceId: ws.id, nodeId: ws.node!.id, online: true, projectId: ws.projectId, ownerId: ws.ownerId });
  if (body.revision && body.revision !== ws.node!.revision) {
    ws.node!.revision = body.revision;
    await loadCards(ws).catch((e) => console.warn(`[workspaces] ${ws.id}: reload failed: ${(e as Error).message}`));
  }
  if (Array.isArray(body.synced) && body.synced.length) {
    ws.outbox = (ws.outbox ?? []).filter((o) => !body.synced!.includes(o.path));
    ws.synced = (ws.synced ?? 0) + body.synced.length;
  }
  save();
  return { ok: true, heartbeat_s: HEARTBEAT_S, policy: nodePolicy(ws), pull: (ws.outbox ?? []).slice(0, 20).map((o) => ({ path: o.path })) };
}
// The lease: a node that missed its heartbeats for LEASE_S is offline (runs that need it fail at once, with the reason).
setInterval(() => {
  for (const ws of workspaces()) {
    if (ws.kind !== 'local' || !ws.node?.online) continue;
    if (Date.now() - Date.parse(ws.node.lastSeen ?? '') > LEASE_S * 1000) {
      ws.node.online = false;
      save();
      bus.emit('node', { workspaceId: ws.id, nodeId: ws.node.id, online: false, projectId: ws.projectId, ownerId: ws.ownerId });
    }
  }
}, 15_000).unref?.();

export function removeWorkspace(ws: Workspace) {
  for (const c of state.userCards.filter((x) => workspaceOf(x)?.id === ws.id)) dropCard(c.id);
  if (ws.node) PRIVATE_NODES.delete(ws.node.id);
  setKey(ws.id, null);
  st.workspaces = workspaces().filter((w) => w.id !== ws.id);
  for (const p of state.projects) if (p.workspaceId === ws.id) p.workspaceId = undefined;
  // A cloud folder is set aside, never deleted here: an admin can restore it.
  if (ws.kind === 'cloud' && existsSync(`${WS_DIR}/${ws.id}`)) renameSync(`${WS_DIR}/${ws.id}`, `${WS_DIR}/.removed-${ws.id}-${Date.now()}`);
  save();
}

// ── The node's files as private cards ───────────────────────────────────────────────────────────────────────────────
interface SdkCard { spatial?: { vertical?: { min?: number; max?: number; unit?: string; crs?: string } }; id: string; type: string; name: string; description?: string; license?: string | { name?: string }; provenance?: { provider?: string; source?: string }; knowledge_refs?: string[]; 'x-geonexus'?: { artifact_sha256?: string; profile?: string; columns?: string[] } }
export interface WsRef { id: string; owner: string; project: string; node: string; resource: string; tool: string; sha256?: string; path?: string; adapter: string; kind: 'vector' | 'table'; lon?: string; lat?: string }
export const workspaceOf = (c?: GeoCard): WsRef | undefined => (c?.extensions as { workspace?: WsRef } | undefined)?.workspace;
function dropCard(id: string) {
  state.userCards = state.userCards.filter((c) => c.id !== id);
  delete state.ownership[id];
}
const LON = ['lon', 'lng', 'long', 'longitude', 'x', '经度'], LAT = ['lat', 'latitude', 'y', '纬度'];
type Feature = { type: 'Feature'; geometry: { type: string; coordinates: unknown } | null; properties: Record<string, unknown> | null };
const num = (v: unknown) => (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : v);
/** CSV rows with longitude/latitude columns as point features; null when there are no such columns. */
export function rowsToFeatures(columns: string[], rows: Record<string, unknown>[]): Feature[] | null {
  const lo = columns.find((c) => LON.includes(c.toLowerCase())), la = columns.find((c) => LAT.includes(c.toLowerCase()));
  if (!lo || !la) return null;
  return rows.filter((r) => Number.isFinite(Number(r[lo])) && Number.isFinite(Number(r[la]))).map((r) => ({
    type: 'Feature', geometry: { type: 'Point', coordinates: [Number(r[lo]), Number(r[la])] },
    properties: Object.fromEntries(Object.entries(r).filter(([k]) => k !== lo && k !== la).map(([k, v]) => [k, num(v)])),
  }));
}
function extent(fs: Feature[]): { bbox: number[]; geometry: string } | null {
  let w = 180, s = 90, e = -180, n = -90, ok = false;
  const fam = new Map<string, number>();
  const walk = (c: unknown) => { if (Array.isArray(c) && typeof c[0] === 'number') { const [x, y] = c as number[]; if (x >= -180 && x <= 180 && y >= -90 && y <= 90) { w = Math.min(w, x); s = Math.min(s, y); e = Math.max(e, x); n = Math.max(n, y); ok = true; } } else if (Array.isArray(c)) c.forEach(walk); };
  for (const f of fs) {
    if (!f.geometry) continue;
    walk(f.geometry.coordinates);
    const t = /Point/.test(f.geometry.type) ? 'point' : /Line/.test(f.geometry.type) ? 'line' : /Polygon/.test(f.geometry.type) ? 'polygon' : null;
    if (t) fam.set(t, (fam.get(t) ?? 0) + 1);
  }
  if (!ok || !fam.size) return null;
  return { bbox: [w, s, e, n], geometry: [...fam].sort((a, b) => b[1] - a[1])[0][0] };
}
/** GeoKG concepts whose name appears in a file name: offered when the file does not say what it holds. */
function suggest(name: string): string[] {
  const words = new Set(name.toLowerCase().split(/[^a-z一-鿿]+/).filter((w) => w.length > 2).map((w) => w.replace(/s$/, '')));
  if (!words.size) return [];
  return allConcepts().filter((c) => [c.label.en, c.label['zh-CN'] ?? '', c.id.split('.').pop() ?? ''].some((l) => String(l).toLowerCase().split(/[^a-z一-鿿]+/).some((w) => words.has(w.replace(/s$/, ''))))).slice(0, 5).map((c) => c.id);
}

async function loadCards(ws: Workspace) {
  const node = ws.node!.id;
  const url = PRIVATE_NODES.get(node)!.url;
  const desc = await geonexusRpc(url, 'geo.describe', PRIVATE_NODES.get(node)!.key) as { geocards?: SdkCard[]; skills?: { name: string; geocard_id?: string }[] };
  const owner = state.users.find((u) => u.id === ws.ownerId);
  const out: WsResource[] = [];
  const keep = new Set<string>();
  // A node that can describe its own files does so there: nothing is read out of the folder to list it.
  type Profile = { features?: number; rows?: number; bbox?: number[]; geometry?: string; columns?: string[]; lon?: string; lat?: string; sha256?: string; problem?: string };
  let profiles: Record<string, Profile> | undefined;
  if (ws.node!.skills?.includes('ws.profile')) {
    try { profiles = ((await geonexus.execute({ node, skill: 'ws.profile', params: {}, raw: true, requestId: `ws.${ws.id}.profile.${Date.now().toString(36)}`, timeoutMs: 60_000 })).raw as { resources?: Record<string, Profile> })?.resources; } catch (e) { console.warn(`[workspaces] ${ws.id}: ws.profile failed (${(e as Error).message}); reading the files instead`); }
  }
  for (const sc of desc.geocards ?? []) {
    if (sc.type !== 'data') continue;
    const tool = desc.skills?.find((s) => s.geocard_id === sc.id)?.name;
    if (!tool) continue;
    const profile = sc['x-geonexus']?.profile;
    const r: WsResource = { id: sc.id, name: sc.name, path: sc.description?.match(/^(\S+\.(?:geojson|csv))/i)?.[1], adapter: profile === 'table/1' ? 'csv' : 'geojson', kind: 'vector', sha256: sc['x-geonexus']?.artifact_sha256, license: typeof sc.license === 'string' ? sc.license : sc.license?.name };
    out.push(r);
    // Any GeoCard 1.x is read (members this platform does not know are ignored); another major version is not guessed at.
    const rd = readable(sc as { geocard_version?: unknown });
    if (!rd.ok) { r.problem = rd.note; continue; }
    let feats: Feature[] | null = null;
    let lonlat: { lon?: string; lat?: string } = {};
    const pf = profiles?.[sc.id];
    if (pf) {
      if (pf.problem) { r.problem = pf.problem; continue; }
      r.sha256 = pf.sha256 ?? r.sha256;
      lonlat = { lon: pf.lon, lat: pf.lat };
      if (pf.features == null) { r.kind = 'table'; r.rows = pf.rows ?? 0; }
      else if (!pf.bbox || !pf.geometry) { r.problem = 'no longitude/latitude coordinates (reproject the file to WGS84, EPSG:4326)'; continue; }
      else { r.features = pf.features; r.bbox = pf.bbox; r.geometry = pf.geometry; }
    } else try {
      const res = await geonexus.execute({ node, skill: tool, geocards: [sc.id], params: {}, raw: true, requestId: `ws.${ws.id}.${sc.id}`, timeoutMs: 60_000 });
      const data = (res.raw as { data?: { features?: Feature[]; columns?: string[]; rows?: Record<string, unknown>[] } })?.data;
      if (data?.features) feats = data.features;
      else if (data?.columns) {
        feats = rowsToFeatures(data.columns, data.rows ?? []);
        lonlat = { lon: data.columns.find((c) => LON.includes(c.toLowerCase())), lat: data.columns.find((c) => LAT.includes(c.toLowerCase())) };
        if (!feats) { r.kind = 'table'; r.rows = data.rows?.length ?? 0; }
      }
    } catch (e) { r.problem = (e as Error).message.slice(0, 200); continue; }
    const ext = feats ? extent(feats) : null;
    if (feats && !pf) {
      if (!ext) { r.problem = 'no longitude/latitude coordinates (reproject the file to WGS84, EPSG:4326)'; continue; }
      r.features = feats.length; r.bbox = ext.bbox; r.geometry = ext.geometry;
    }
    const concept = (sc.knowledge_refs ?? []).find((k) => getConcept(k)) ?? ws.concepts?.[sc.id];
    if (!concept || !getConcept(concept)) { r.suggest = suggest(`${sc.name} ${r.path ?? ''}`); continue; }
    r.concept = concept;
    const card = workspaceCard(ws, sc, r, tool, owner, lonlat);
    r.cardId = card.id;
    keep.add(card.id);
    const i = state.userCards.findIndex((c) => c.id === card.id);
    if (i >= 0) state.userCards[i] = card; else state.userCards.push(card);
    state.ownership[card.id] = { userId: ws.ownerId };
  }
  for (const c of state.userCards.filter((x) => workspaceOf(x)?.id === ws.id && !keep.has(x.id))) dropCard(c.id);
  ws.resources = out;
  save();
}
async function geonexusRpc(url: string, method: string, key?: string) {
  // geo.describe on a private node needs its key: the key of that node, not of whichever node was last seen at the
  // same address (a folder reconnected on a port another workspace once used).
  const res = await fetch(`${url}/geomcp`, { method: 'POST', headers: { 'content-type': 'application/json', 'X-API-Key': key ?? [...PRIVATE_NODES.values()].find((n) => n.url === url)?.key ?? '' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: {} }), signal: AbortSignal.timeout(10_000) });
  const body = await res.json().catch(() => ({}));
  if (body.error || !res.ok) throw new Error(`${method} on ${url}: ${body.error?.message ?? res.status}`);
  return body.result;
}
function workspaceCard(ws: Workspace, sc: SdkCard, r: WsResource, tool: string, owner: User | undefined, lonlat: { lon?: string; lat?: string }): GeoCard {
  const label = getConcept(r.concept!)!.label;
  const who = owner?.name ?? ws.ownerId;
  const what = r.kind === 'table' ? `${r.rows} rows` : `${r.features} ${r.geometry} features`;
  const slugged = slug(sc.name).slice(0, 30);
  return {
    id: `gc:data/ws.${ws.id.slice(3)}.${slugged}-${sc.id.slice(-6)}`,
    version: `1.0.0-${(r.sha256 ?? 'x').slice(0, 8)}`,
    type: 'data', source: 'local', status: 'draft',
    extensions: { workspace: { id: ws.id, owner: ws.ownerId, project: ws.projectId, node: ws.node!.id, resource: sc.id, tool, sha256: r.sha256, path: r.path, adapter: r.adapter, kind: r.kind, ...lonlat } satisfies WsRef },
    evaluation: { ratings: 0, runs: 0 },
    discoverable: {
      name: { en: `${sc.name} (my workspace)`, 'zh-CN': `${sc.name}（我的工作区）` },
      summary: { en: `${r.path ?? sc.name} in ${who}'s local workspace "${ws.name}": ${what} of ${label.en}. Private: only ${who} sees and runs it.`, 'zh-CN': `${who} 的本地工作区「${ws.name}」中的 ${r.path ?? sc.name}：${what}，${label['zh-CN'] ?? label.en}。私有：仅 ${who} 可见、可运行。` },
      topics: ['workspace'], concepts: [r.concept!], keywords: ['workspace', 'local', '工作区', label.en, label['zh-CN'] ?? ''].filter(Boolean),
      // The vertical extent a GeoCard 1.1 states (spatial.vertical) is kept with the file's own extent.
      ...(r.bbox ? { coverage: { bbox: r.bbox, description: { en: "The file's extent", 'zh-CN': '文件范围' }, ...(sc.spatial?.vertical ? { vertical: sc.spatial.vertical } : {}) } } : { coverage: {} }),
      provider: { id: ws.ownerId, name: who, node: ws.node!.id },
      license: r.license ?? 'Private (not stated)',
    },
    invocable: {
      binding: { protocol: 'geomcp', uri: `geomcp://${ws.node!.id}/${tool}` },
      auth: 'private', inputs: [], params: [],
      outputs: [r.kind === 'table'
        ? { required: true, name: 'table', kind: 'table', semantic: r.concept!, valueKind: 'none' }
        : { required: true, name: 'features', kind: 'vector', geometry: r.geometry, crs: 'EPSG:4326', semantic: r.concept!, valueKind: r.geometry === 'polygon' ? 'categorical' : 'none' }],
    },
    composable: { outputSemantics: r.concept!, crsBehavior: 'preserve', preconditions: [], postconditions: [] },
    verifiable: { applicability: { en: 'As described by the owner; private, not reviewed', 'zh-CN': '按所有者描述；私有，未经审核' }, qualityCriteria: [], referenceCases: [], reports: [] },
    level: 1,
  } as unknown as GeoCard;
}
export async function setConcept(ws: Workspace, resource: string, concept: string | null) {
  if (concept && !getConcept(concept)) throw Object.assign(new Error(`unknown GeoKG concept ${concept}`), { status: 400 });
  ws.concepts = { ...(ws.concepts ?? {}) };
  if (concept) ws.concepts[resource] = concept; else delete ws.concepts[resource];
  if (PRIVATE_NODES.has(ws.node?.id ?? '')) await loadCards(ws);
  save();
}

/** Read a workspace card's data through its node, clipped to the request area (executor). */
export async function readWorkspaceData(card: GeoCard, ref: WsRef, bbox: number[], dir: string, ev: { checks: { name: string; ok: boolean; detail?: string }[] }, call: (req: ExecuteRequest) => Promise<ExecuteResult>) {
  const n = PRIVATE_NODES.get(ref.node);
  const ws = getWorkspace(ref.id);
  if (!n || !ws) throw new GeoMcpError(2002, `${card.id}: its local workspace is not connected`);
  let res: ExecuteResult;
  try {
    res = await call({ node: ref.node, skill: ref.tool, geocards: [ref.resource], params: {}, raw: true, timeoutMs: 120_000 });
  } catch (e) {
    const ago = Math.round((Date.now() - n.lastSeen) / 60000);
    throw new GeoMcpError(2002, `${ws.name}: the local workspace did not answer (${(e as Error).message.slice(0, 120)}); last heard from ${ago} min ago — start its connector (python geonode/local.py serve …) on ${ws.host ?? 'its computer'}`);
  }
  const raw = res.raw as { data?: { features?: Feature[]; columns?: string[]; rows?: Record<string, unknown>[] }; sha256?: string };
  mkdirSync(dir, { recursive: true });
  const changed = raw.sha256 && ref.sha256 && raw.sha256 !== ref.sha256;
  const base = { semantic: card.invocable!.outputs[0].semantic };
  if (ref.kind === 'table') {
    const rows = (raw.data?.rows ?? []).map((r) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, num(v)])));
    const path = `${dir}/${ref.resource}.json`;
    writeFileSync(path, JSON.stringify(rows));
    ev.checks.push({ name: `read:${card.id}`, ok: rows.length > 0, detail: `${rows.length} rows from ${ref.path ?? ref.resource} — served by ${ref.node}, your local workspace (private), sha256 ${raw.sha256?.slice(0, 12) ?? '?'}…` });
    if (changed) ev.checks.push({ name: 'warning:workspace.changed', ok: true, detail: `${ref.path} changed since GeoHarness last read the workspace` });
    return { path, kind: 'table' as const, json: rows, summary: `${ref.path}: ${rows.length} rows`, ...base };
  }
  const all = raw.data?.features ?? rowsToFeatures(raw.data?.columns ?? [], raw.data?.rows ?? []) ?? [];
  const [W, S, E, N] = bbox;
  const feats = all.filter((f) => { const x = extent([f]); if (!x) return false; const [w, s, e, nn] = x.bbox; return !(e < W || w > E || nn < S || s > N); });
  const path = `${dir}/${ref.resource}.geojson`;
  const fc = { type: 'FeatureCollection', features: feats };
  writeFileSync(path, JSON.stringify(fc));
  ev.checks.push({ name: `read:${card.id}`, ok: feats.length > 0, detail: `${feats.length} of ${all.length} features of ${ref.path ?? ref.resource} meet the request area (bbox gated) — served by ${ref.node}, your local workspace (private), sha256 ${raw.sha256?.slice(0, 12) ?? '?'}…` });
  if (changed) ev.checks.push({ name: 'warning:workspace.changed', ok: true, detail: `${ref.path} changed since GeoHarness last read the workspace; the card is updated at the next heartbeat` });
  return { path, kind: 'vector' as const, crs: 'EPSG:4326', count: feats.length, summary: `${ref.path}: ${feats.length} features (local workspace)`, ...base, ...(feats.length <= 2000 ? { preview: { geojson: fc } } : {}) };
}

// ── Files into workspaces: cloud written at once, local queued for the connector ────────────────────────────────────
export function writeCloudLayout(ws: Workspace) {
  const root = `${WS_DIR}/${ws.id}`;
  for (const d of ['data', 'node', 'cards', 'tasks', 'reports']) mkdirSync(`${root}/${d}`, { recursive: true });
  const owner = state.users.find((u) => u.id === ws.ownerId);
  writeFileSync(`${root}/workspace.json`, JSON.stringify({ layout: LAYOUT, id: ws.id, name: ws.name, project: ws.projectId, owner: owner?.name, kind: 'cloud', created: ws.createdAt }, null, 2));
  writeCloudInventory(ws);
}
/** node/inventory.json (node-inventory/1.0) of a cloud workspace: the files in its data folder, as the SDK factory would list them. */
export function writeCloudInventory(ws: Workspace) {
  const root = `${WS_DIR}/${ws.id}`;
  if (!existsSync(`${root}/data`)) return;
  const owner = state.users.find((u) => u.id === ws.ownerId);
  const cards = state.userCards.filter((c) => c.invocable?.binding.uri.startsWith(`upload:${ws.id}/`));
  const resources = readdirSync(`${root}/data`).filter((f) => /\.(geojson|csv)$/i.test(f)).sort().map((f) => {
    const c = cards.find((x) => x.invocable!.binding.uri.endsWith(`/${f}`));
    return {
      resource_id: `data.${slug(f.replace(/\.[a-z]+$/i, ''))}.${createHash('sha256').update(f).digest('hex').slice(0, 10)}`,
      kind: 'data', adapter: /\.csv$/i.test(f) ? 'csv' : 'geojson', name: c?.discoverable.name.en ?? f, description: c?.discoverable.summary.en ?? `${f} in the cloud workspace ${ws.name}`,
      ...(c?.discoverable.license && c.discoverable.license !== 'As stated by the uploader' ? { license: c.discoverable.license } : {}),
      provider: owner?.name, path: f, visibility: 'restricted',
      metadata: { ...(c ? { knowledge_refs: c.discoverable.concepts } : {}), tags: ['geoharness-workspace', 'cloud'], ...(c ? { geoharness_card: c.id } : {}) },
    };
  });
  const inv = {
    schema_version: 'node-inventory/1.0',
    node: { node_id: `cloud-${ws.id.slice(3)}`, name: `${ws.name} (cloud workspace)`, operator: owner?.name ?? 'owner', endpoint: process.env.GH_PUBLIC_URL ?? 'http://127.0.0.1:8787', protocol: 'geomcp-http', jurisdictions: [], capacity: {}, provider_class: 'official' },
    revision: Math.max(1, resources.length), resource_root: `${root}/data`, max_file_bytes: 50_000_000, timeout_seconds: 15, max_concurrency: 4, allowed_http_endpoints: [], resources,
  };
  writeFileSync(`${root}/node/inventory.json`, JSON.stringify(inv, null, 2));
}
type OutRef = NonNullable<Workspace['outbox']>[number]['ref'];
/** The content of a workspace file, made when it is written (cloud) or pulled (local). */
export function fileContent(ref: OutRef, lang = 'en'): string | null {
  const run = state.runs.find((r) => r.id === ref.id);
  switch (ref.kind) {
    case 'report': return run ? reportMarkdown(buildReport([{ run }], { lang, figures: true })) : null;
    case 'manifest': return run ? JSON.stringify(runManifest(run), null, 2) : null;
    case 'result': { const g = run && resultGeojson(run); return g ? JSON.stringify(g.geojson) : null; }
    case 'task': { const t = state.tasks.find((x) => x.id === ref.id); return t ? JSON.stringify(t, null, 2) : null; }
    case 'plan': { const p = state.plans.find((x) => x.id === ref.id); return p ? JSON.stringify(p, null, 2) : null; }
    default: return contentHooks[ref.kind]?.(ref.id, lang) ?? null;
  }
}
/** Other modules add file kinds (published cards, merged versions, board reports). */
export const contentHooks: Partial<Record<OutRef['kind'], (id: string, lang: string) => string | null>> = {};
export function deliver(ws: Workspace, path: string, ref: OutRef) {
  if (ws.kind === 'cloud') {
    const text = fileContent(ref);
    if (text == null) return;
    const dest = `${WS_DIR}/${ws.id}/${path}`;
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, text);
  } else {
    ws.outbox = [...(ws.outbox ?? []).filter((o) => o.path !== path), { path, ref, at: new Date().toISOString() }].slice(-500);
  }
}
/** The workspaces a run's files go to: the project's main workspace, and the runner's own local workspaces there. */
export function workspacesFor(projectId: string, userId?: string): Workspace[] {
  const p = state.projects.find((x) => x.id === projectId);
  const main = p ? projectWorkspace(p) : undefined;
  const mine = workspaces().filter((w) => w.projectId === projectId && w.kind === 'local' && w.ownerId === userId && w.id !== main?.id);
  // A main workspace on someone else's computer receives the run only if that person ran it: private folders stay private.
  return [...(main && (main.kind === 'cloud' || main.ownerId === userId) ? [main] : []), ...mine];
}
const RUN_FILES = (run: Run) => [
  { path: `tasks/${run.taskId}/task.json`, ref: { kind: 'task' as const, id: run.taskId } },
  { path: `tasks/${run.taskId}/plan.json`, ref: { kind: 'plan' as const, id: run.planId } },
  { path: `tasks/${run.taskId}/runs/${run.id}/manifest.json`, ref: { kind: 'manifest' as const, id: run.id } },
  { path: `tasks/${run.taskId}/runs/${run.id}/report.md`, ref: { kind: 'report' as const, id: run.id } },
  ...(resultGeojson(run) ? [{ path: `tasks/${run.taskId}/runs/${run.id}/result.geojson`, ref: { kind: 'result' as const, id: run.id } }] : []),
];
bus.on('run', (run: Run) => {
  if (!run.projectId || run.status === 'cancelled') return;
  try {
    for (const ws of workspacesFor(run.projectId, run.userId)) for (const f of RUN_FILES(run)) deliver(ws, f.path, f.ref);
    usageCache.delete(state.projects.find((p) => p.id === run.projectId)?.members.find((m) => m.role === 'owner')?.userId ?? '');
    save();
  } catch (e) { console.warn(`[workspaces] run ${run.id} not written to its workspace: ${(e as Error).message}`); }
});
/** A local folder that connects for the first time gets the project's last runs of its owner. */
function queueExisting(ws: Workspace) {
  for (const run of state.runs.filter((r) => r.projectId === ws.projectId && r.userId === ws.ownerId && r.status !== 'running').slice(-10)) for (const f of RUN_FILES(run)) deliver(ws, f.path, f.ref);
}
export function pullFile(ws: Workspace, path: string): { content: string; path: string } {
  const o = (ws.outbox ?? []).find((x) => x.path === path);
  if (!o) throw Object.assign(new Error('nothing to copy at this path'), { status: 404 });
  const text = fileContent(o.ref);
  if (text == null) { ws.outbox = ws.outbox!.filter((x) => x.path !== path); save(); throw Object.assign(new Error('this file is gone (its run was deleted)'), { status: 410 }); }
  return { path, content: text };
}

/** What the workspace panel shows (no token, no key, no folder of other people). */
export function publicWorkspace(ws: Workspace, viewer: User) {
  const mine = ws.ownerId === viewer.id;
  const lease = ws.node?.lastSeen ? Math.round((Date.now() - Date.parse(ws.node.lastSeen)) / 1000) : null;
  return {
    id: ws.id, projectId: ws.projectId, kind: ws.kind, name: ws.name, createdAt: ws.createdAt, owner: state.users.find((u) => u.id === ws.ownerId)?.name, mine,
    main: state.projects.find((p) => p.id === ws.projectId)?.workspaceId === ws.id,
    ...(ws.kind === 'cloud' ? { storageMB: Math.round(du(`${WS_DIR}/${ws.id}`) / 1e5) / 10, layout: LAYOUT } : {}),
    ...(ws.kind === 'local' ? {
      node: ws.node ? { id: ws.node.id, online: !!ws.node.online, lastSeenS: lease, revision: ws.node.revision, connectedAt: ws.node.connectedAt } : null,
      lend: lending(ws) ? { until: ws.lend!.until } : null,
      // While the computer takes part, members see what it offers (the cards they can now plan with), not its folder.
      ...(!mine && lending(ws) ? { computes: nodeComputes(ws), shared: (ws.resources ?? []).filter((r) => r.cardId).map((r) => ({ id: r.id, cardId: r.cardId, concept: r.concept, policy: ws.movement?.[r.id] ?? 'stay' })) } : {}),
      ...(mine ? { folder: ws.folder, host: ws.host, tokenHint: ws.tokenHint, computes: nodeComputes(ws), resources: (ws.resources ?? []).map((r) => ({ ...r, policy: ws.movement?.[r.id] ?? 'stay' })), pending: (ws.outbox ?? []).length, synced: ws.synced ?? 0 } : {}),
    } : {}),
  };
}
