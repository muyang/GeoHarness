import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCard } from '../store.ts';
import { graph, type KgNode } from './graph.ts';
import type { KgClass } from './ontology.ts';
import { geoKg, type GeoEntity } from './geokg.ts';

/**
 * Links from what the platform knows to where it is.
 *
 * A node of the knowledge graph (a card, a case study, a method, a concept …) *names* a geo-entity of the GeoKG node
 * (entity linking over its name, summary, keywords and example question, in the node's strict catalogue mode) or
 * *covers* one (a card whose coverage box is regional covers the most populous place inside it).
 *
 * The links are kept, not guessed on every read: each node's links are stored with a hash of what was linked
 * (geo-links.json, beside the store), so only new or changed nodes are sent to the GeoKG node, and the links are there
 * at start-up and while the node is down. Everything is linked afresh once a day, so a new GeoKG dataset shows.
 */
export type BridgeRel = 'names' | 'covers';
export interface GeoRef {
  id: string; type: string; name: string; country?: string; level?: string | number; lat?: number; lon?: number; population?: number;
  names_zh?: string[]; feature_code?: string; code?: string; path?: { id: string; type: string; name: string }[];
}
export interface Bridge { geo: GeoRef; rel: BridgeRel; text?: string }
/** A platform node that names or covers a geo-entity, directly or through a place inside it (`via`). */
export interface Back { id: string; rel: BridgeRel; via?: GeoRef }

interface Index { key: string; at: string; out: Map<string, Bridge[]>; back: Map<string, Back[]>; links: number }

/** Classes whose text is linked. Publications (author lists) and providers, licences, nodes are not. */
const BRIDGED = new Set<KgClass>(['Dataset', 'Operator', 'Model', 'Workflow', 'Skill', 'Knowledge', 'CaseStudy', 'Method', 'Principle', 'Pitfall', 'Indicator', 'Goal', 'Concept', 'Candidate']);
const RETRY_MS = 60_000;
/** Everything is linked afresh this often, so a new GeoKG dataset or linker shows. */
const RELINK_MS = 24 * 3600_000;

interface Stored { v: 1; at: number; nodes: Record<string, { h: string; links: Bridge[] }> }
/** Not under the test runner: tests set their own links. */
const FILE = process.env.NODE_TEST_CONTEXT ? null : join(process.env.GH_STORE_FILE ? dirname(process.env.GH_STORE_FILE) : fileURLToPath(new URL('../../data', import.meta.url)), 'geo-links.json');
let stored: Stored = { v: 1, at: 0, nodes: {} };
function load() {
  if (!FILE || !existsSync(FILE)) return;
  try { const x = JSON.parse(readFileSync(FILE, 'utf8')) as Stored; if (x.v === 1 && x.nodes) stored = x; } catch { /* linked again */ }
}
const persist = () => { if (FILE) try { writeFileSync(FILE, JSON.stringify(stored)); } catch { /* kept in memory */ } };
const hashOf = (text: string, box?: number[]) => createHash('sha1').update(text).update(JSON.stringify(box ?? null)).digest('hex').slice(0, 16);
/** A regional coverage box (at most 5° a side), which links a card to the most populous place inside it. */
const regional = (b?: number[]) => (b && b.length === 4 && b[2] - b[0] <= 5 && b[3] - b[1] <= 5 ? b : undefined);

let current: Index | null = null;
let building: Promise<Index | null> | null = null;
let last: { ok: boolean; at: number; error?: string; ms?: number } | null = null;

const ref = (e: GeoEntity): GeoRef => {
  const r: GeoRef = { id: e.id, type: e.type, name: e.name };
  for (const k of ['country', 'level', 'lat', 'lon', 'population', 'names_zh', 'feature_code', 'code', 'path'] as const) if (e[k] != null) (r as unknown as Record<string, unknown>)[k] = e[k];
  return r;
};

/** What a node says about itself, for entity linking. Discovered datasets: the title only (their text lists authors). */
function textOf(n: KgNode): string {
  const parts: (string | undefined)[] = [n.label.en, n.label['zh-CN']];
  if (n.cls === 'Concept') parts.push(...(n.keywords ?? []));
  else if (n.cls !== 'Candidate') {
    parts.push(n.text?.en, n.text?.['zh-CN'], (n.keywords ?? []).join(', '));
    const ex = n.props?.example as { en?: string; 'zh-CN'?: string } | undefined;
    if (ex) parts.push(ex.en, ex['zh-CN']);
  }
  return parts.filter(Boolean).join('\n').slice(0, 2000);
}

async function build(key: string): Promise<Index> {
  const t0 = Date.now();
  const g = graph();
  const afresh = Date.now() - stored.at > RELINK_MS;
  const items = [...g.nodes.values()].filter((n) => BRIDGED.has(n.cls)).map((n) => {
    const text = textOf(n), box = regional(getCard(n.id)?.discoverable.coverage?.bbox);
    return { id: n.id, text, box, h: hashOf(text, box) };
  }).filter((x) => x.text.trim());
  // Only what is new or changed since it was last linked goes to the node.
  const todo = items.filter((x) => afresh || stored.nodes[x.id]?.h !== x.h);
  if (todo.length) {
    const r = await geoKg<{ links: Record<string, { text: string; entity: GeoEntity }[]> }>('kg.link', { items: todo.map(({ id, text }) => ({ id, text })), strict: true, limit: 8 }, 20_000, false);
    for (const x of todo) {
      let links: Bridge[] = (r.links?.[x.id] ?? []).map((m) => ({ geo: ref(m.entity), rel: 'names' as const, text: m.text }));
      if (x.box) {
        const [x0, y0, x1, y1] = x.box;
        const km = Math.min(300, Math.max(5, Math.hypot((x1 - x0) * 111 * Math.cos((((y0 + y1) / 2) * Math.PI) / 180), (y1 - y0) * 111) / 2));
        try {
          const near = await geoKg<{ places: GeoEntity[] }>('kg.near', { lon: (x0 + x1) / 2, lat: (y0 + y1) / 2, radius_km: Math.round(km), limit: 200 }, 5000);
          const inside = near.places.filter((p) => p.lon! >= x0 && p.lon! <= x1 && p.lat! >= y0 && p.lat! <= y1).sort((p, q) => (q.population ?? 0) - (p.population ?? 0))[0];
          if (inside && !links.some((l) => l.geo.id === inside.id)) links = [{ geo: ref(inside), rel: 'covers' }, ...links];
        } catch { /* the box stays unlinked */ }
      }
      stored.nodes[x.id] = { h: x.h, links };
    }
    if (afresh) stored.at = Date.now();
  }
  const live = new Set(items.map((x) => x.id));
  let dropped = false;
  for (const id of Object.keys(stored.nodes)) if (!live.has(id)) { delete stored.nodes[id]; dropped = true; }
  if (todo.length || dropped) persist();
  last = { ok: true, at: Date.now(), ms: Date.now() - t0 };
  return fromStored(key);
}
/** The index of what is stored, for the nodes the graph has now. */
function fromStored(key: string): Index {
  const g = graph();
  return indexOf(key, new Map(Object.entries(stored.nodes).filter(([id, v]) => g.nodes.has(id) && v.links.length).map(([id, v]) => [id, v.links])));
}

/** Back links: a geo-entity is named directly, or through a place or unit inside it (Wuhan → Hubei → China). */
function indexOf(key: string, out: Map<string, Bridge[]>): Index {
  const back = new Map<string, Back[]>();
  const push = (gid: string, x: Back) => {
    const xs = back.get(gid) ?? [];
    const i = xs.findIndex((y) => y.id === x.id);
    if (i < 0) xs.push(x);
    else if (xs[i].via && !x.via) xs[i] = x;
    back.set(gid, xs);
  };
  let links = 0;
  for (const [pid, bs] of out) {
    for (const b of bs) {
      links++;
      push(b.geo.id, { id: pid, rel: b.rel });
      for (const a of b.geo.path ?? []) if (a.type !== 'Region') push(a.id, { id: pid, rel: b.rel, via: b.geo });
    }
  }
  return { key, at: new Date().toISOString(), out, back, links };
}

/** Start a rebuild when the platform graph changed (or the node was down a minute ago); never blocks. */
function refresh(): void {
  const key = graph().key;
  if (building || (current?.key === key && Date.now() - stored.at < RELINK_MS)) return;
  if (last && !last.ok && Date.now() - last.at < RETRY_MS) return;
  building = build(key)
    .then((ix) => { current = ix; return ix; })
    .catch((e) => {
      last = { ok: false, at: Date.now(), error: (e as Error).message.slice(0, 200) };
      // The node is down: what was linked before still holds for the nodes that have not changed.
      if (Object.keys(stored.nodes).length) current = fromStored(key);
      return null;
    })
    .finally(() => { building = null; });
}

/** The bridge index, waiting at most `waitMs` for a rebuild in progress (the previous index is used meanwhile). */
export async function bridges(waitMs = 0): Promise<void> {
  refresh();
  if (building && waitMs > 0) await Promise.race([building, new Promise((r) => setTimeout(r, waitMs))]);
}

/** Geo-entities a platform node names or covers. */
export const geoOf = (platformId: string): Bridge[] => current?.out.get(platformId) ?? [];
/** Platform nodes that name or cover a geo-entity (directly first). */
export const platformOf = (geoId: string): Back[] => [...(current?.back.get(geoId) ?? [])].sort((a, b) => Number(!!a.via) - Number(!!b.via));

export function bridgeStats() {
  refresh();
  const platformNodes = current?.out.size ?? 0;
  const geoEntities = current ? new Set([...current.out.values()].flatMap((bs) => bs.map((b) => b.geo.id))).size : 0;
  return {
    state: building ? 'building' : last?.ok === false ? 'down' : current ? 'ok' : 'idle',
    stale: !!current && current.key !== graph().key,
    links: current?.links ?? 0, platformNodes, geoEntities, builtAt: current?.at, ms: last?.ms, error: last?.ok === false ? last.error : undefined,
  };
}

/** Reviewed platform nodes that name or cover a geo-entity, for the chat's facts: discovered candidates and papers
 * (unreviewed, or only author lists) are left out. */
export function namedBy(geoId: string, limit = 4): { id: string; cls: string; name: string; via?: string }[] {
  const g = graph();
  return platformOf(geoId).flatMap((b) => {
    const n = g.nodes.get(b.id);
    return n && n.cls !== 'Candidate' && n.cls !== 'Publication' && !n.props?.candidate ? [{ id: n.id, cls: n.cls, name: n.label.en, ...(b.via ? { via: b.via.name } : {}) }] : [];
  }).slice(0, limit);
}

/** Every geo-entity the platform layer names or covers, with how many platform nodes do (the overview map). */
export function bridgedGeo(): (GeoRef & { n: number })[] {
  const m = new Map<string, GeoRef & { n: number }>();
  for (const bs of current?.out.values() ?? []) for (const b of bs) { const x = m.get(b.geo.id) ?? { ...b.geo, n: 0 }; x.n++; m.set(b.geo.id, x); }
  return [...m.values()].sort((a, b) => b.n - a.n);
}

export interface CrossEdge { s: string; p: BridgeRel; o: string }
/**
 * Geo-entities to draw next to some platform nodes, with the bridges to them. `minDegree` keeps only entities named by
 * at least that many of the nodes (the overview shows the shared ones: Kenya, Wuhan, SDG 9.1.1 …).
 */
export function crossLinks(platformIds: Iterable<string>, opts: { minDegree?: number; cap?: number; perNode?: number } = {}): { geo: GeoRef[]; edges: CrossEdge[] } {
  const { minDegree = 1, cap = 30, perNode = 4 } = opts;
  const deg = new Map<string, { g: GeoRef; edges: CrossEdge[] }>();
  for (const pid of platformIds) {
    for (const b of geoOf(pid).slice(0, perNode)) {
      const d = deg.get(b.geo.id) ?? { g: b.geo, edges: [] };
      d.edges.push({ s: pid, p: b.rel, o: b.geo.id });
      deg.set(b.geo.id, d);
    }
  }
  const keep = [...deg.values()].filter((d) => d.edges.length >= minDegree).sort((a, b) => b.edges.length - a.edges.length).slice(0, cap);
  return { geo: keep.map((d) => d.g), edges: keep.flatMap((d) => d.edges) };
}

/** Tests: forget the index, or set one (for the current platform graph) from given bridges. */
export function resetBridges(links?: Record<string, Bridge[]>) {
  building = null; last = null; stored = { v: 1, at: 0, nodes: {} };
  current = links ? indexOf(graph().key, new Map(Object.entries(links))) : null;
}

load();
