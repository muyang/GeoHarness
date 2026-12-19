import { versionFor } from './cardversion.ts';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { homedir } from 'node:os';
import type { GeoCard, GeoNode, LiveState } from '../../shared/schema/index.ts';
import { allCards, getCard, save, state } from '../store.ts';
import { NINO } from '../cases/nino.ts';
import { isHttp, nodeFetch } from './transport.ts';

/**
 * Peers: GeoNexus nodes run by others that this deployment is configured to use, as `id=url,…`
 * (default: the ENSO crop-risk case node). Their cards are imported into the registry as approved
 * (an admin configured them) and their API key, if they need one, is read from
 * GH_NODE_KEY_<ID> or ~/.config/geonexus/<id>.key — never from the repo.
 */
export const GGPG = { id: 'ggpg', url: (process.env.GGPG_NODE_URL ?? 'http://100.83.183.86:9861').replace(/\/$/, '') };
/** OGE bridge (geonode/oge.py): runs with the local GeoNodes, adapts http://47.107.61.86. */
export const OGE = { id: 'oge', url: (process.env.OGE_BRIDGE_URL ?? 'http://127.0.0.1:8793').replace(/\/$/, '') };
/** GeoKG (github.com/muyang/GeoKG) as a GeoNode: ~125k geo-entities (GeoNames places, admin1/admin2, countries, SDG …). */
export const GEOKG = { id: 'geokg', url: (process.env.GEOKG_NODE_URL ?? 'http://100.83.183.86:9871').replace(/\/$/, '') };
export const PEERS: { id: string; url: string }[] = (process.env.GH_PEERS ?? `${NINO.id}=${NINO.url},${GGPG.id}=${GGPG.url},${OGE.id}=${OGE.url},${GEOKG.id}=${GEOKG.url}`)
  .split(',')
  .map((x) => x.trim())
  .filter(Boolean)
  .map((x) => {
    const [id, url] = x.split('=');
    return { id, url: url.replace(/\/$/, '') };
  });

// Peers onboarded from the UI are kept in the store and join the configured ones.
for (const p of state.extraPeers ?? []) if (!PEERS.some((x) => x.id === p.id)) PEERS.push({ ...p });
export const nodeAdmin = (id: string) => state.nodeAdmin?.[id];
export const nodeDisabled = (id: string) => !!(state.nodeAdmin?.[id]?.disabled || state.nodeAdmin?.[id]?.removed);
export const hasNodeKey = (id: string) => !!nodeKey(id);

/**
 * Private nodes: the GeoNodes of users' local workspaces (server/workspaces.ts). GeoHarness calls them like any node,
 * but they are never in the registry or the node list, and their keys live in the secrets dir, not in the store.
 */
export const PRIVATE_NODES = new Map<string, { url: string; key?: string; ownerId: string; workspaceId: string; lastSeen: number }>();
/**
 * Guest nodes: GeoNodes that take part in one project for a limited time (server/guests.ts). Like private nodes they
 * are never in the registry or the node list; they answer for their project only, and leave when their time is up.
 */
export const GUEST_NODES = new Map<string, { url: string; key?: string; projectId: string; until: number; lastSeen: number; ok: boolean }>();
/**
 * Community nodes: GeoNodes that accounts connect themselves (server/community.ts). They are not in the registry; the
 * hub checks their health itself. Until a node is admitted its cards are its owner's alone. `carries` are the platform
 * operators it also runs (the same operator library), so it can take work when the platform's own node is busy or down.
 */
export const COMMUNITY_NODES = new Map<string, { url: string; key?: string; ownerId: string; admitted: boolean; ok: boolean; lastSeen: number; carries: Set<string>; concurrency: number }>();
/** The key to send to a node, by its URL: configured peers, then private workspace nodes, then guests and community nodes. */
function keyForUrl(url: string): string | undefined {
  const peer = PEERS.find((p) => p.url === url);
  if (peer) return nodeKey(peer.id);
  // Two workspaces can have used the same address at different times: the one seen last is the one there now.
  const mine = [...PRIVATE_NODES.values()].filter((n) => n.url === url).sort((a, b) => (b.lastSeen ?? 0) - (a.lastSeen ?? 0))[0];
  if (mine) return mine.key;
  for (const n of GUEST_NODES.values()) if (n.url === url) return n.key;
  for (const n of COMMUNITY_NODES.values()) if (n.url === url) return n.key;
  return undefined;
}

function nodeKey(id: string): string | undefined {
  const env = process.env[`GH_NODE_KEY_${id.toUpperCase().replace(/\W/g, '_')}`];
  if (env) return env;
  const f = `${homedir()}/.config/geonexus/${id}.key`;
  return existsSync(f) ? readFileSync(f, 'utf8').trim() : undefined;
}

/**
 * Adapter boundary to GeoNexus-SDK v1.2.0 (github.com/muyang/GeoNexus-SDK).
 *
 * GeoHarness talks to a GeoNexus **registry** (cards, skills, node health, review queue) and to
 * **GeoNodes** over GeoMCP JSON-RPC 2.0 (`POST /geomcp`: geo.execute, geo.describe; `GET /health`).
 * `geonode/main.py` runs a registry and two nodes on loopback with the SDK; any other GeoNexus node
 * can be onboarded by URL.
 */
/** A node that runs calls as jobs answers within this many seconds; longer calls are then polled (long-poll). */
const waitS = () => Math.max(0.2, Number(process.env.GH_NODE_WAIT_S ?? 20));

export interface ExecuteRequest {
  node: string; // node name (e.g. gh-compute-01) or base URL
  skill: string;
  geocards?: string[];
  params: Record<string, unknown>;
  spatial?: { bbox: number[]; crs: string };
  temporal?: { start: string; end: string };
  requestId?: string;
  /** Factory nodes answer with the skill's own JSON; return it as is. */
  raw?: boolean;
  /** Longest the call may take (default 10 min). */
  timeoutMs?: number;
  /** Stops waiting for a long call (the node may finish it anyway). */
  signal?: AbortSignal;
  /** A long call is still running on the node (called every status poll). */
  onWait?: (w: { job: string; elapsedS: number; node: string }) => void;
}
export interface SkillValue {
  path?: string;
  kind?: string;
  crs?: string;
  summary?: string;
  total?: number;
  preview?: { geojson?: unknown; raster?: { png: string; coordinates: number[][] } };
  style?: unknown;
  [k: string]: unknown;
}
export interface ExecuteResult {
  outputs: Record<string, SkillValue>;
  checks: { name: string; ok: boolean; detail?: string }[];
  nodeId: string;
  nodeUrl: string;
  raw?: unknown;
  /** The node kept the result files on its own host (it is not on ours): fetch them through /artifact. */
  storedOnNode?: boolean;
  /** The node keeps these outputs: they are restricted data in another shape (server/movement.ts). Nothing to fetch. */
  held?: boolean;
  /** The call ran as a job on the node (it did not finish within the first wait). */
  job?: { id: string; elapsedS: number; polls: number };
}

export class GeoMcpError extends Error {
  constructor(public code: number, message: string, public data?: unknown) {
    super(message);
  }
}

export interface GeonexusClient {
  readonly kind: 'sdk';
  readonly registryUrl: string;
  listNodes(): GeoNode[];
  queryNetwork(): Promise<GeoNode[]>;
  onboardNode(endpoint: string, org?: string): Promise<GeoNode>;
  broadcast(cardId: string): Promise<{ cardId: string; reached: string[] }>;
  liveState(cardId: string): LiveState | undefined;
  execute(req: ExecuteRequest): Promise<ExecuteResult>;
  fetchArtifact(nodeUrl: string, path: string, dest: string): Promise<number>;
  submitForReview(card: GeoCard): Promise<void>;
  review(cardId: string, decision: 'approve' | 'reject', note: string, by: string): Promise<void>;
  registryStatus(): { reachable: boolean; checkedAt?: string; error?: string };
  checkNode(id: string): Promise<{ ok: boolean; latencyMs: number; skills?: number; cards?: number; version?: string; error?: string }>;
  removeNode(id: string, by: string): Promise<{ withdrawn: number }>;
}

/** gc:data/osm-bus-stops ⇄ gh.data.osm-bus-stops (SDK ids allow [A-Za-z0-9._-]). */
export const sdkId = (id: string) => 'gh.' + id.replace(/^gc:/, '').replace(/\//g, '.');
export const ghId = (id: string) => (id.startsWith('gh.') ? 'gc:' + id.slice(3).replace('.', '/') : id);

/** geomcp://gh-compute-01/walk-service-area@0.2.0 → { node: 'gh-compute-01', skill: 'walk-service-area' } */
export function bindingTarget(card: GeoCard): { node: string; skill: string } | null {
  const b = card.invocable?.binding;
  if (!b || b.protocol !== 'geomcp') return null;
  const m = b.uri.match(/^geomcp:\/\/([^/]+)\/([^@?#]+)/);
  return m ? { node: m[1], skill: m[2] } : null;
}
export function cardNode(card: GeoCard) {
  return bindingTarget(card)?.node ?? card.discoverable.provider.node ?? 'unbound';
}

type Observation = { status: string; latency_ms?: number; observed_at?: string; layers?: { transport?: boolean } };
type RegistryNode = { cards: string[]; skills: string[]; observation?: Observation; healthy: boolean | null };

class SdkGeonexus implements GeonexusClient {
  readonly kind = 'sdk' as const;
  readonly registryUrl = process.env.GH_REGISTRY_URL ?? 'http://127.0.0.1:8790';
  private key = process.env.GH_REGISTRY_KEY;
  private nodes = new Map<string, { url: string; reg: RegistryNode }>(); // by node name
  private names = new Map<string, string>(); // url → node name
  private status: { reachable: boolean; checkedAt?: string; error?: string } = { reachable: false };
  private timer: NodeJS.Timeout;
  private importing = new Set<string>();
  /** Peers seen answering (by URL): one that publishes skills but no cards is not in the registry, yet online. */
  private seen = new Map<string, { ok: boolean; at: number; skills?: string[]; error?: string }>();

  constructor() {
    this.timer = setInterval(() => void this.refresh().catch(() => {}), 5000);
    this.timer.unref();
    void this.refresh().catch(() => {});
  }

  registryStatus() {
    return this.status;
  }

  private async http(url: string, init?: RequestInit & { timeoutMs?: number }) {
    // A node without an address of its own (relay://<id>) is reached through its transport, and never gets the registry key.
    const relayed = isHttp(url) ? null : url.match(/^([a-z][a-z0-9+.-]*:\/\/[^/]+)(\/.*)?$/i);
    const res = relayed
      ? await nodeFetch(relayed[1], relayed[2] ?? '/', { method: init?.method, headers: { 'content-type': 'application/json' }, body: typeof init?.body === 'string' ? init.body : undefined, timeoutMs: init?.timeoutMs ?? 5000 })
      : await fetch(url, {
        ...init,
        headers: { 'content-type': 'application/json', ...(this.key ? { 'X-API-Key': this.key } : {}), ...(init?.headers ?? {}) },
        signal: AbortSignal.timeout(init?.timeoutMs ?? 5000),
      });
    const text = await res.text();
    const body = text ? JSON.parse(text) : {};
    if (!res.ok) throw new Error(`${init?.method ?? 'GET'} ${url} → ${res.status}: ${typeof body.detail === 'string' ? body.detail : JSON.stringify(body.detail ?? body)}`);
    return body;
  }

  private async nameOf(url: string): Promise<string> {
    const peer = PEERS.find((p) => p.url === url.replace(/\/$/, ''));
    if (peer) return peer.id;
    for (const [id, n] of PRIVATE_NODES) if (n.url === url.replace(/\/$/, '')) return id;
    for (const [id, n] of GUEST_NODES) if (n.url === url.replace(/\/$/, '')) return id;
    for (const [id, n] of COMMUNITY_NODES) if (n.url === url.replace(/\/$/, '')) return id;
    const known = this.names.get(url);
    if (known) return known;
    try {
      const h = await this.http(`${url}/health`, { timeoutMs: 2000 });
      const name = String(h.node ?? url);
      this.names.set(url, name);
      return name;
    } catch {
      return url.replace(/^https?:\/\//, '');
    }
  }

  async refresh() {
    try {
      const r = await this.http(`${this.registryUrl}/nodes`, { timeoutMs: 3000 });
      const next = new Map<string, { url: string; reg: RegistryNode }>();
      for (const [url, reg] of Object.entries(r.nodes as Record<string, RegistryNode>)) next.set(await this.nameOf(url), { url, reg });
      // The registry keeps a failed check in force until its next one is due: 12 to 18 s after one failure, longer
      // after each further one (SDK 1.2.0). One slow answer must not take a node's cards offline for that long, so
      // a node the registry calls unavailable is asked directly; if it answers, it is treated as not yet verified.
      await Promise.all([...next.values()].filter((n) => n.reg.observation?.status === 'unavailable').map(async (n) => {
        try {
          await this.http(`${n.url}/health`, { timeoutMs: 1500 });
          n.reg = { ...n.reg, healthy: null, observation: { ...n.reg.observation!, status: 'unverified', layers: { ...n.reg.observation?.layers, transport: true } } };
        } catch { /* it does not answer us either: offline */ }
      }));
      this.nodes = next;
      this.status = { reachable: true, checkedAt: new Date().toISOString() };
      for (const p of PEERS) if (!next.has(p.id) && !this.importing.has(p.id) && !nodeAdmin(p.id)?.removed) void this.importPeer(p);
      // A peer the registry does not list (it publishes skills, no cards): its health, once a minute.
      for (const p of PEERS) {
        const s = this.seen.get(p.url);
        if (next.has(p.id) || !s || Date.now() - s.at < 60_000 || nodeAdmin(p.id)?.removed) continue;
        this.seen.set(p.url, { ...s, at: Date.now() }); // one probe at a time
        this.http(`${p.url}/health`, { timeoutMs: 3000 }).then(
          () => this.seen.set(p.url, { ...s, ok: true, at: Date.now(), error: undefined }),
          (e) => this.seen.set(p.url, { ...s, ok: false, at: Date.now(), error: (e as Error).message }),
        );
      }
    } catch (e) {
      this.status = { reachable: false, checkedAt: new Date().toISOString(), error: (e as Error).message };
      throw e;
    }
  }

  private nodeUrl(node: string): string | undefined {
    if (/^(https?|relay):\/\//.test(node)) return node.replace(/\/$/, '');
    const own = PRIVATE_NODES.get(node);
    if (own) return own.url;
    const guest = GUEST_NODES.get(node);
    if (guest) return guest.until > Date.now() ? guest.url : undefined;
    const community = COMMUNITY_NODES.get(node);
    if (community) return community.url;
    return this.nodes.get(node)?.url ?? state.nodes.find((n) => n.id === node && /^https?:/.test(n.endpoint))?.endpoint ?? PEERS.find((p) => p.id === node)?.url;
  }

  listNodes(): GeoNode[] {
    const out: GeoNode[] = [];
    for (const [name, { url, reg }] of this.nodes) {
      const st = reg.observation?.status;
      if (nodeAdmin(name)?.removed) continue;
      out.push({
        disabled: nodeAdmin(name)?.disabled || undefined,
        keyed: hasNodeKey(name) || undefined,
        id: name,
        role: /\/\/(127\.0\.0\.1|localhost)[:/]/.test(url) ? 'owner' : 'peer',
        endpoint: url,
        status: st === 'available' ? 'online' : st === 'degraded' ? 'busy' : st === 'unavailable' ? 'offline' : st === 'unverified' && reg.observation?.layers?.transport ? 'online' : 'pending',
        compute: ['cpu'],
        broadcast: 'public',
        hosted: [...reg.cards.map(ghId), ...reg.skills.map((s) => `skill:${s}`)],
        org: nodeAdmin(name)?.org ?? state.nodes.find((n) => n.id === name)?.org,
      });
    }
    // Onboarded peers that have not advertised anything yet.
    for (const n of state.nodes) if (!nodeAdmin(n.id)?.removed && !out.some((o) => o.id === n.id || o.endpoint === n.endpoint)) out.push({ ...n, disabled: nodeAdmin(n.id)?.disabled || undefined });
    // Configured peers the registry does not list (down, or not imported yet).
    for (const p of PEERS) {
      if (nodeAdmin(p.id)?.removed || out.some((o) => o.id === p.id)) continue;
      const s = this.seen.get(p.url);
      const online = !!s?.ok && Date.now() - s.at < 10 * 60_000;
      out.push({ id: p.id, role: 'peer', endpoint: p.url, status: online ? 'online' : 'offline', compute: ['cpu'], broadcast: 'public', hosted: online ? (s?.skills ?? []).map((x) => `skill:${x}`) : [], disabled: nodeAdmin(p.id)?.disabled || undefined, keyed: hasNodeKey(p.id) || undefined });
    }
    return out;
  }

  async queryNetwork() {
    await this.refresh().catch(() => {});
    return this.listNodes();
  }

  /** Probe a GeoNexus node, then submit its cards to the registry review queue (pending). */
  async onboardNode(endpoint: string, org?: string): Promise<GeoNode> {
    const url = endpoint.replace(/\/$/, '');
    if (!/^https?:\/\//.test(url)) throw new Error('endpoint must be an http(s) URL of a GeoNexus node');
    const health = await this.http(`${url}/health`, { timeoutMs: 4000 });
    const name = String(health.node ?? url);
    if (this.nodes.has(name) || state.nodes.some((n) => n.id === name)) throw new Error(`node ${name} is already known`);
    const desc = await this.rpc(url, 'geo.describe', {});
    let submitted = 0;
    for (const card of desc.geocards ?? []) {
      try {
        await this.http(`${this.registryUrl}/cards`, { method: 'POST', body: JSON.stringify({ card, node_url: url, status: 'pending' }) });
        submitted++;
      } catch { /* duplicate ids stay with their first owner */ }
    }
    const node: GeoNode = { id: name, role: 'peer', org, endpoint: url, status: submitted ? 'pending' : 'online', compute: ['cpu'], broadcast: 'public', hosted: [] };
    state.nodes.push(node);
    save();
    await this.refresh().catch(() => {});
    return node;
  }

  async broadcast(cardId: string) {
    const card = getCard(cardId);
    if (!card) throw new Error(`unknown card ${cardId}`);
    if (card.status !== 'public') throw new Error(`only public cards can be broadcast (status: ${card.status})`);
    await this.refresh().catch(() => {});
    const reached = [...this.nodes.entries()].filter(([, n]) => n.reg.healthy !== false).map(([name]) => name);
    return { cardId, reached };
  }

  liveState(cardId: string): LiveState | undefined {
    const card = getCard(cardId);
    if (!card?.invocable) return undefined;
    const target = bindingTarget(card);
    const auth = card.invocable.auth;
    const base = { cardId, version: card.version, checkedAt: this.status.checkedAt ?? new Date().toISOString(), queueDepth: 0 };
    if (!target) return { ...base, nodeId: card.invocable.binding.protocol, availability: card.invocable.binding.protocol === 'local' ? 'online' : 'offline', permission: auth === 'request' ? 'request' : 'granted' };
    // A local workspace node is live while its lease holds (heartbeats within 90 s).
    const own = PRIVATE_NODES.get(target.node);
    if (own) return { ...base, nodeId: target.node, availability: Date.now() - own.lastSeen < 90_000 ? 'online' : 'offline', permission: 'granted' };
    // A guest node is live while its stay lasts and its last health check passed.
    const guest = GUEST_NODES.get(target.node);
    if (guest) return { ...base, nodeId: target.node, availability: guest.until > Date.now() && guest.ok ? 'online' : 'offline', permission: 'granted' };
    // A community node is live while the hub's own health checks of it pass.
    const community = COMMUNITY_NODES.get(target.node);
    if (community) return { ...base, nodeId: target.node, availability: community.ok && !nodeDisabled(target.node) ? 'online' : 'offline', permission: 'granted' };
    const n = this.nodes.get(target.node);
    const st = n?.reg.observation?.status;
    if (nodeDisabled(target.node)) return { ...base, nodeId: target.node, availability: 'offline', permission: auth === 'request' ? 'request' : 'granted' };
    return {
      ...base,
      nodeId: target.node,
      availability: !this.status.reachable || !n ? 'offline' : st === 'available' ? 'online' : st === 'degraded' ? 'busy' : st === 'unavailable' ? 'offline' : 'online',
      permission: auth === 'request' ? 'request' : 'granted',
      latencyMsP50: n?.reg.observation?.latency_ms != null ? Math.round(n.reg.observation.latency_ms) : undefined,
    };
  }

  /** Import a configured peer's cards into the registry (approved: an admin configured the peer). */
  private async importPeer(p: { id: string; url: string }) {
    this.importing.add(p.id);
    try {
      await this.http(`${p.url}/health`, { timeoutMs: 3000 });
      const desc = await this.rpc(p.url, 'geo.describe', {});
      this.seen.set(p.url, { ok: true, at: Date.now(), skills: (desc.skills ?? []).map((x: { name: string }) => x.name) });
      let n = 0;
      for (const card of desc.geocards ?? []) {
        try {
          await this.http(`${this.registryUrl}/cards`, { method: 'POST', body: JSON.stringify({ card, node_url: p.url, status: 'approved' }) });
          n++;
        } catch { /* already registered */ }
      }
      console.log(`[geonexus] peer ${p.id} (${p.url}): ${n} cards imported into the registry`);
    } catch (e) {
      console.warn(`[geonexus] peer ${p.id} not reachable: ${(e as Error).message}`);
      setTimeout(() => this.importing.delete(p.id), 60_000).unref(); // retry later
      return;
    }
  }

  private async rpc(url: string, method: string, params: unknown, timeoutMs = 10000) {
    const id = `gh-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const key = keyForUrl(url);
    let res: Awaited<ReturnType<typeof nodeFetch>>;
    try {
      res = await nodeFetch(url, '/geomcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(key ? { 'X-API-Key': key } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
        timeoutMs,
      });
    } catch (e) {
      this.seen.set(url, { ...this.seen.get(url), ok: false, at: Date.now(), error: (e as Error).message });
      throw e;
    }
    const prev = this.seen.get(url);
    this.seen.set(url, { ...prev, ok: true, at: Date.now(), error: undefined });
    const body = await res.json().catch(() => ({}));
    if (body.error) throw new GeoMcpError(body.error.code, body.error.message, body.error.data);
    if (!res.ok) throw new GeoMcpError(res.status, `${method} on ${url} → HTTP ${res.status}${res.status === 401 ? ' (node needs an API key: set GH_NODE_KEY_<ID> or ~/.config/geonexus/<id>.key)' : ''}: ${JSON.stringify(body.detail ?? body).slice(0, 200)}`);
    return body.result;
  }

  async execute(req: ExecuteRequest): Promise<ExecuteResult> {
    if (nodeDisabled(req.node)) throw new GeoMcpError(2002, `node ${req.node} is disabled by an administrator`);
    const url = this.nodeUrl(req.node);
    if (!url) throw new GeoMcpError(-1, `node ${req.node} is not reachable through the registry (${this.registryUrl})`);
    const timeoutMs = req.timeoutMs ?? 600_000;
    // A node that runs long calls as jobs answers within WAIT_S either way; the call then never holds a connection
    // for minutes, and a dropped connection does not lose the work.
    const jobs = !req.raw && (await this.runsJobs(url));
    const WAIT_S = waitS();
    const params = jobs ? { ...req.params, _async: { wait_s: WAIT_S } } : req.params;
    let result = await this.rpc(
      url,
      'geo.execute',
      { skill: req.skill, geocards: req.geocards ?? [], spatial: req.spatial, temporal: req.temporal, params, request_id: req.requestId },
      jobs ? (WAIT_S + 20) * 1000 : timeoutMs,
    );
    if (req.raw) return { outputs: {}, checks: [], raw: result.outputs, nodeId: await this.nameOf(url), nodeUrl: url };
    let out = result.outputs ?? {};
    let polls = 0;
    const t0 = Date.now();
    if (out.job?.status === 'running') {
      const id = String(out.job.id);
      let misses = 0;
      while (out.job?.status === 'running') {
        if (req.signal?.aborted) throw new GeoMcpError(-1, `stopped waiting for job ${id} on ${req.node} (cancelled)`);
        if (Date.now() - t0 > timeoutMs) throw new GeoMcpError(-32001, `job ${id} on ${req.node} timed out after ${Math.round(timeoutMs / 1000)} s`);
        req.onWait?.({ job: id, elapsedS: Number(out.job.elapsed_s ?? (Date.now() - t0) / 1000), node: req.node });
        polls++;
        try {
          result = await this.rpc(url, 'geo.execute', { skill: 'job.status', geocards: [], params: { job: id, wait_s: WAIT_S }, request_id: `${req.requestId ?? 'gh'}.p${polls}` }, (WAIT_S + 20) * 1000);
          out = result.outputs ?? {};
          misses = 0;
        } catch (e) {
          // The job keeps running on the node: a lost connection is retried; a node that forgot the job (restart) is not.
          if (e instanceof GeoMcpError && /unknown job/.test(e.message)) throw new GeoMcpError(2013, `job ${id} on ${req.node} was lost (the node restarted?): run it again`);
          if (e instanceof GeoMcpError && e.code > 0 && e.code !== 2010) throw e;
          if (++misses > 6) throw e;
          await new Promise((r) => setTimeout(r, 2000 * misses));
        }
      }
    }
    return {
      outputs: out.outputs ?? {}, checks: out.checks ?? [], nodeId: await this.nameOf(url), nodeUrl: url,
      ...(out.stored_on_node ? { storedOnNode: true } : {}),
      ...(out.held ? { held: true } : {}),
      ...(polls ? { job: { id: String(out.job?.id ?? ''), elapsedS: Number(out.job?.elapsed_s ?? (Date.now() - t0) / 1000), polls } } : {}),
    };
  }

  /** Whether a node runs long calls as jobs (it offers job.status); asked once per node. */
  private jobNodes = new Map<string, Promise<boolean>>();
  private runsJobs(url: string): Promise<boolean> {
    if (process.env.GH_NODE_JOBS === '0') return Promise.resolve(false);
    let p = this.jobNodes.get(url);
    if (!p) {
      p = this.rpc(url, 'geo.describe', {}, 5000).then(
        (d: { skills?: { name: string }[] }) => !!d?.skills?.some((x) => x.name === 'job.status'),
        () => { this.jobNodes.delete(url); return false; },
      );
      this.jobNodes.set(url, p);
    }
    return p;
  }

  /** Copy a result file a node kept on its own host (GET /artifact, with the node's key if it has one). */
  async fetchArtifact(nodeUrl: string, path: string, dest: string): Promise<number> {
    const key = keyForUrl(nodeUrl);
    const res = await nodeFetch(nodeUrl, `/artifact?path=${encodeURIComponent(path)}`, { headers: key ? { 'X-API-Key': key } : {}, timeoutMs: 600_000 });
    if (!res.ok) throw new GeoMcpError(res.status, `fetching ${path.split('/').pop()} from ${nodeUrl} → HTTP ${res.status}: ${(await res.text()).slice(0, 160)}`);
    const buf = Buffer.from(await res.arrayBuffer());
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, buf);
    return buf.length;
  }

  /** Health and capabilities of one node, timed. */
  async checkNode(id: string): Promise<{ ok: boolean; latencyMs: number; skills?: number; cards?: number; version?: string; error?: string }> {
    const url = this.nodeUrl(id) ?? PEERS.find((p) => p.id === id)?.url;
    if (!url) return { ok: false, latencyMs: 0, error: 'unknown node' };
    const t0 = Date.now();
    try {
      const h = await this.http(`${url}/health`, { timeoutMs: 5000 });
      const latencyMs = Date.now() - t0;
      const d = await this.rpc(url, 'geo.describe', {}, 8000).catch(() => null);
      return { ok: true, latencyMs, skills: d?.skills?.length, cards: d?.geocards?.length, version: h.version ?? h.sdk_version };
    } catch (e) {
      return { ok: false, latencyMs: Date.now() - t0, error: (e as Error).message.slice(0, 200) };
    }
  }

  /** Withdraw a node: unregister its cards from the registry and stop importing it. */
  async removeNode(id: string, by: string): Promise<{ withdrawn: number }> {
    const n = this.nodes.get(id);
    let withdrawn = 0;
    for (const c of n?.reg.cards ?? []) {
      try { await this.http(`${this.registryUrl}/cards/${encodeURIComponent(c)}`, { method: 'DELETE' }); withdrawn++; } catch { /* already gone */ }
    }
    state.nodeAdmin = { ...(state.nodeAdmin ?? {}), [id]: { ...(state.nodeAdmin?.[id] ?? {}), removed: true, by, at: new Date().toISOString() } };
    state.nodes = state.nodes.filter((x) => x.id !== id);
    state.extraPeers = (state.extraPeers ?? []).filter((p) => p.id !== id);
    save();
    this.nodes.delete(id);
    return { withdrawn };
  }

  async submitForReview(card: GeoCard) {
    const t = bindingTarget(card);
    const nodeUrl = (t && this.nodeUrl(t.node)) || 'unknown';
    const sdk = {
      // The version the registry accepts (asked at its /health; 1.0 when it does not say).
      geocard_version: await versionFor(this.registryUrl, this.key ? { 'X-API-Key': this.key } : {}),
      id: sdkId(card.id),
      type: ({ operator: 'skill', data: 'data', model: 'model', skill: 'skill', agent: 'agent', workflow: 'workflow', knowledge: 'knowledge' } as Record<string, string>)[card.type] ?? 'skill',
      name: card.discoverable.name.en ?? Object.values(card.discoverable.name)[0],
      description: card.discoverable.summary.en ?? Object.values(card.discoverable.summary)[0] ?? '',
      tags: card.discoverable.keywords,
      ...(card.discoverable.coverage.bbox ? { spatial: { bbox: card.discoverable.coverage.bbox, crs: 'EPSG:4326' } } : {}),
      ...(card.discoverable.license ? { license: { name: card.discoverable.license } } : {}),
      access: { protocol: card.invocable?.binding.protocol, endpoint: card.invocable?.binding.uri },
      provenance: { provider: card.discoverable.provider.name },
    };
    await this.http(`${this.registryUrl}/cards/${sdk.id}`, { method: 'DELETE' }).catch(() => {}); // resubmission replaces
    await this.http(`${this.registryUrl}/cards`, { method: 'POST', body: JSON.stringify({ card: sdk, node_url: nodeUrl, status: 'pending' }) });
  }

  async review(cardId: string, decision: 'approve' | 'reject', note: string, by: string) {
    await this.http(`${this.registryUrl}/cards/${sdkId(cardId)}/${decision}`, { method: 'POST', body: JSON.stringify({ note: `${note} (by ${by})` }) });
  }
}

export const geonexus: GeonexusClient = new SdkGeonexus();
export { allCards };
