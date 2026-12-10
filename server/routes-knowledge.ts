/**
 * Search and knowledge routes.
 *
 * - `/api/search` is the platform's one search (server/search): cards, places, knowledge and, when asked for, open
 *   resources. The search box, Assets, the Knowledge page and the chat's answers all use it.
 * - `/api/kg/*` draws and explains what a search finds: the knowledge graph (server/kg/graph.ts) with the places its
 *   nodes name or cover (links kept by server/kg/bridge.ts), and the GeoKG node's reference geo-entities.
 */
import type { IncomingMessage } from 'node:http';
import { HttpError, requireUser } from './auth.ts';
import { allConcepts } from './store.ts';
import { graph as kgGraph, neighbourhood, overview, retrieve, stats as kgStats, type KgEdge, type KgNode } from './kg/graph.ts';
import { CLASSES, ontology, type KgClass } from './kg/ontology.ts';
import { GeoKgDown, geoEntitiesIn, geoKg, geoKgStatus, type GeoEntity, type GeoStats } from './kg/geokg.ts';
import { bridgeStats, bridgedGeo, bridges, crossLinks, geoOf, platformOf, type CrossEdge, type GeoRef } from './kg/bridge.ts';
import { HIT_KINDS, search, type HitKind } from './search/index.ts';
import './search/providers.ts';

type Handler = (req: IncomingMessage, params: Record<string, string>, body: any, url: URL) => Promise<unknown> | unknown;
type RouteFn = (method: string, path: string, h: Handler) => void;

export function registerKnowledgeRoutes(route: RouteFn) {
route('GET', '/api/search', async (req, _p, _b, url) => {
  const user = requireUser(req);
  const q = (url.searchParams.get('q') ?? '').trim();
  if (!q) throw new HttpError(400, 'q is required');
  const kinds = url.searchParams.get('kinds')?.split(',').filter((k): k is HitKind => HIT_KINDS.includes(k as HitKind));
  const types = url.searchParams.get('types')?.split(',').filter((x) => /^\w{2,30}$/.test(x));
  return search({ q, user, lang: url.searchParams.get('lang') ?? undefined, kinds: kinds?.length ? kinds : undefined, limit: Math.min(50, Number(url.searchParams.get('limit')) || 12),
    sources: url.searchParams.get('sources')?.split(',').filter((x) => /^\w{2,30}$/.test(x)),
    cardType: url.searchParams.get('type') ?? undefined, geoTypes: types?.length ? types : undefined });
});
route('GET', '/api/kg', () => ({ concepts: allConcepts() }));
// GeoKG: the knowledge graph over cards, concepts, case studies with their papers and GIS knowledge (server/kg).
route('GET', '/api/kg/ontology', () => ontology());
route('GET', '/api/kg/stats', (req) => { requireUser(req); return kgStats(); });
/**
 * Knowledge, in two layers drawn as one graph: platform nodes (live; `layer: 'platform'`) and GeoKG geo-entities (prior;
 * `layer: 'geo'`), joined by cross-layer edges (`x: true`, relation names / covers; server/kg/bridge.ts).
 */
type LayeredNode = (KgNode & { layer: 'platform'; score?: number; seed?: boolean }) | (GeoRef & { layer: 'geo' });
function layered(nodes: KgNode[], edges: KgEdge[], geo: GeoRef[] = [], cross: CrossEdge[] = []) {
  const seen = new Set<string>();
  const es = [...edges, ...cross.map((e) => ({ ...e, x: true }))].filter((e) => { const k = `${e.s}|${e.p}|${e.o}`; if (seen.has(k)) return false; seen.add(k); return true; });
  const ids = new Set<string>();
  const ns: LayeredNode[] = [...nodes.map((n) => ({ ...n, layer: 'platform' as const })), ...geo.map((g) => ({ ...g, layer: 'geo' as const }))].filter((n) => !ids.has(n.id) && !!ids.add(n.id));
  return { nodes: ns, edges: es };
}
route('GET', '/api/kg/layers', async (req) => {
  requireUser(req);
  await bridges(1500);
  const st = kgStats();
  const geo = await geoKg<GeoStats>('kg.stats', {}).catch(() => null);
  const cards = ['Dataset', 'Operator', 'Model', 'Workflow', 'Skill', 'Knowledge'].reduce((a, c) => a + (st.classes[c] ?? 0), 0);
  return { platform: { ...st, cards }, geo: { ...geoKgStatus(), stats: geo }, bridges: bridgeStats() };
});
route('GET', '/api/kg/bridges', async (req) => {
  requireUser(req);
  await bridges(1500);
  return { ...bridgeStats(), geo: bridgedGeo() };
});
route('GET', '/api/kg/graph', async (req, _p, _b, url) => {
  requireUser(req);
  await bridges(1500);
  const q = url.searchParams.get('q')?.trim().slice(0, 300);
  if (q) {
    // The graph of a search: what the knowledge graph retrieves, the places it names, and the places the search
    // found together with what the platform has on them.
    const r = retrieve(q, { limit: Math.min(80, Number(url.searchParams.get('limit')) || 40), zh: /[一-鿿]/.test(q) });
    const hits = r.hits.map((h) => ({ ...h.node, score: h.score, seed: h.seed, via: h.via }));
    const x = crossLinks(hits.map((n) => n.id), { cap: 24, perNode: 3 });
    const geo = await geoKg<{ results: GeoEntity[] }>('kg.search', { q: q.slice(0, 200), limit: 12 }).catch(() => null);
    const g = kgGraph();
    const have = new Set(hits.map((n) => n.id));
    const extra: KgNode[] = [];
    const places = new Map(x.geo.map((e) => [e.id, e as GeoRef]));
    const cross = [...x.edges];
    for (const e of (geo?.results ?? []).slice(0, 10)) {
      const backs = platformOf(e.id).filter((b) => !b.via).slice(0, 4);
      if (!backs.length && hits.length) continue;
      places.set(e.id, e);
      for (const b of backs) {
        const n = g.nodes.get(b.id);
        if (!n) continue;
        if (!have.has(n.id)) { have.add(n.id); extra.push(n); }
        cross.push({ s: n.id, p: b.rel, o: e.id });
      }
    }
    return { ...layered([...hits, ...extra], r.edges, [...places.values()], cross), context: r.context };
  }
  const cls = url.searchParams.get('classes')?.split(',').filter((c) => c in CLASSES) as KgClass[] | undefined;
  const o = overview(cls?.length ? cls : undefined, Math.min(800, Number(url.searchParams.get('limit')) || 400));
  // The overview adds the geo-entities several of its nodes name (Kenya, Wuhan, SDG 9.1.1 …): where the layers meet.
  const x = cls?.length ? { geo: [], edges: [] } : crossLinks(o.nodes.map((n) => n.id), { minDegree: 2, cap: 24 });
  return layered(o.nodes, o.edges, x.geo, x.edges);
});
route('GET', '/api/kg/node/:id', async (req, p) => {
  requireUser(req);
  await bridges(1500);
  const id = decodeURIComponent(p.id);
  const n = neighbourhood(id);
  if (!n) throw new HttpError(404, 'no such node');
  return { ...n, geo: geoOf(id) };
});
// GeoKG node (a peer over GeoMCP): ~125k geo-entities — places, admin1/admin2, countries, SDGs, satellites (server/kg/geokg.ts).
const GEO_ID = /^[\w.:-]{1,120}$/;
async function viaGeoKg<T>(skill: string, params: Record<string, unknown>, timeoutMs?: number): Promise<T> {
  try { return await geoKg<T>(skill, params, timeoutMs); } catch (e) {
    throw new HttpError(e instanceof GeoKgDown ? 503 : 502, (e as Error).message);
  }
}
route('GET', '/api/kg/geo/status', async (req) => {
  requireUser(req);
  const stats = await geoKg('kg.stats', {}).catch(() => null);
  return { ...geoKgStatus(), stats };
});
route('GET', '/api/kg/geo/entity/:id', async (req, p) => {
  requireUser(req);
  const id = decodeURIComponent(p.id);
  if (!GEO_ID.test(id)) throw new HttpError(400, 'bad entity id');
  const r = await viaGeoKg<{ found: boolean }>('kg.entity', { id, limit: 60 });
  if (!r.found) throw new HttpError(404, 'no such geo-entity');
  // Across layers: the platform's cards, case studies and knowledge that name this entity or a place inside it.
  await bridges(1500);
  const g = kgGraph();
  const backs = platformOf(id);
  const platform = backs.flatMap((b) => {
    const n = g.nodes.get(b.id);
    return n ? [{ node: { id: n.id, cls: n.cls, label: n.label }, rel: b.rel, via: b.via ? { id: b.via.id, type: b.via.type, name: b.via.name } : undefined }] : [];
  });
  return { ...r, platform: platform.slice(0, 60), platformTotal: platform.length };
});
route('GET', '/api/kg/geo/within/:id', async (req, p, _b, url) => {
  requireUser(req);
  const id = decodeURIComponent(p.id);
  if (!GEO_ID.test(id)) throw new HttpError(400, 'bad entity id');
  return viaGeoKg('kg.within', { id, limit: Math.min(2000, Number(url.searchParams.get('limit')) || 500) });
});
route('GET', '/api/kg/geo/near', (req, _p, _b, url) => {
  requireUser(req);
  const lon = Number(url.searchParams.get('lon')), lat = Number(url.searchParams.get('lat'));
  if (!(Math.abs(lon) <= 180 && Math.abs(lat) <= 90) || url.searchParams.get('lon') === null || url.searchParams.get('lat') === null) throw new HttpError(400, 'lon and lat are required');
  return viaGeoKg('kg.near', { lon, lat, radius_km: Math.min(300, Number(url.searchParams.get('km')) || 40), limit: Math.min(200, Number(url.searchParams.get('limit')) || 60) });
});
route('GET', '/api/kg/geo/graph', (req, _p, _b, url) => {
  requireUser(req);
  const focus = url.searchParams.get('focus') ?? '';
  if (!GEO_ID.test(focus)) throw new HttpError(400, 'bad focus id');
  const dir = url.searchParams.get('direction');
  return viaGeoKg('kg.graph', { focus, depth: Math.min(2, Number(url.searchParams.get('depth')) || 1), limit: Math.min(200, Number(url.searchParams.get('limit')) || 80), direction: dir === 'in' || dir === 'out' ? dir : 'both' });
});
route('GET', '/api/kg/geo/link', async (req, _p, _b, url) => {
  requireUser(req);
  return { mentions: await geoEntitiesIn((url.searchParams.get('text') ?? '').slice(0, 1500)) };
});
}
