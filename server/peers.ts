import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { GeoCard as GeoCardSchema, KgConcept as KgConceptSchema, type GeoCard, type KgConcept } from '../shared/schema/index.ts';
import { CARDS, CONCEPTS, DATA_DIR } from './seed.ts';
import { PEERS, geonexus, nodeAdmin } from './sdk/geonexus.ts';

/**
 * Peers that publish their own GeoHarness GeoCards through a `catalog.cards` skill (e.g. GGPGNode)
 * are imported generically: no per-node adapter. Cards are validated against the GeoCard schema;
 * concepts the GeoKG does not know yet are added. The last good catalog is cached for offline starts.
 */
export interface PeerCatalog { node: string; cards: unknown[]; concepts?: unknown[] }
const cacheFile = (id: string) => `${DATA_DIR}/cache/${id}-catalog.json`;
export const peerCatalogs = new Map<string, { cards: number; live: boolean; rejected: string[] }>();

function install(id: string, cat: PeerCatalog): { cards: number; rejected: string[] } {
  const rejected: string[] = [];
  let n = 0;
  for (const raw of cat.cards ?? []) {
    const r = GeoCardSchema.safeParse(raw);
    const cid = (raw as { id?: string })?.id ?? '?';
    if (!r.success) { rejected.push(`${cid}: ${r.error.issues[0]?.path.join('.')} ${r.error.issues[0]?.message}`); continue; }
    const c = r.data as GeoCard;
    // A peer may only publish cards bound to itself.
    if (!c.invocable?.binding.uri.startsWith(`geomcp://${id}/`)) { rejected.push(`${cid}: bound to another node`); continue; }
    const i = CARDS.findIndex((x) => x.id === c.id);
    if (i >= 0) CARDS[i] = c;
    else CARDS.push(c);
    n++;
  }
  for (const raw of cat.concepts ?? []) {
    const r = KgConceptSchema.safeParse(raw);
    if (r.success && !CONCEPTS.some((k) => k.id === r.data.id)) CONCEPTS.push(r.data as KgConcept);
  }
  return { cards: n, rejected };
}

// ── Knowledge peers publish for the GeoKG (`catalog.knowledge`, e.g. GGPGNode): case studies from published papers
// (question, method steps, data, operators, caveats) and the papers behind them and behind the data.
export interface PeerPaper { doi: string; url: string; title?: string; authors?: string; year?: number; venue?: string; cited_by?: number | null; oa_url?: string | null }
export interface PeerCase {
  id: string; sdg?: string | null; concept: string; goal?: string; name: { en: string; 'zh-CN'?: string }; summary: { en: string; 'zh-CN'?: string };
  steps: { en: string; 'zh-CN'?: string }[]; papers: string[]; reports?: { title: string; uri: string }[]; data: string[]; operators: string[];
  example?: { en: string; 'zh-CN'?: string }; caveats?: { en: string; 'zh-CN'?: string };
}
/** Found by a peer's discovery crawler, not reviewed: an open dataset (Zenodo) or a much-cited paper to build a case from. */
export interface PeerCandidate {
  id: string; source: string; theme: string; title: string; doi: string; url: string; status: string; reasons?: string[];
  licence?: string | null; files?: { name: string; size: number }[]; size_gb?: number; papers?: string[]; keywords?: string[]; published?: string; creators?: string;
  year?: number; venue?: string; cited_by?: number; authors?: string; oa_url?: string; first_seen?: string;
}
export interface PeerKnowledge {
  cases: PeerCase[]; papers: PeerPaper[]; data_papers: Record<string, string>;
  candidates?: { datasets: PeerCandidate[]; papers: PeerCandidate[]; counts?: Record<string, number>; runs?: { at: string; added: number }[] };
}
export const peerKnowledge = new Map<string, PeerKnowledge>();
export let knowledgeVersion = 0;
const knowledgeFile = (id: string) => `${DATA_DIR}/cache/${id}-knowledge.json`;
export function setKnowledge(id: string, k: PeerKnowledge) {
  if (!Array.isArray(k?.cases) || !Array.isArray(k?.papers)) return;
  const c = k.candidates;
  const list = (x: unknown) => (Array.isArray(x) ? x.filter((v): v is PeerCandidate => !!v && typeof v.id === 'string' && typeof v.title === 'string') : []);
  peerKnowledge.set(id, { cases: k.cases, papers: k.papers, data_papers: k.data_papers ?? {},
    candidates: c && typeof c === 'object' ? { datasets: list(c.datasets), papers: list(c.papers), counts: c.counts, runs: c.runs } : undefined });
  knowledgeVersion++;
}
async function loadKnowledge(id: string, url: string): Promise<void> {
  try {
    const res = await geonexus.execute({ node: url, skill: 'catalog.knowledge', params: {}, raw: true, requestId: `knowledge.${id}.${Date.now().toString(36)}` });
    const k = res.raw as PeerKnowledge;
    setKnowledge(id, k);
    writeFileSync(knowledgeFile(id), JSON.stringify(k));
    console.log(`[peers] ${id}: ${k.cases?.length ?? 0} case studies, ${k.papers?.length ?? 0} papers${k.candidates ? `, ${k.candidates.datasets?.length ?? 0} discovered datasets and ${k.candidates.papers?.length ?? 0} papers to review` : ''}`);
  } catch (e) {
    if (existsSync(knowledgeFile(id))) setKnowledge(id, JSON.parse(readFileSync(knowledgeFile(id), 'utf8')));
    console.warn(`[peers] ${id}: knowledge not loaded (${(e as Error).message})`);
  }
}

let retry: ReturnType<typeof setInterval> | undefined;
let refresh: ReturnType<typeof setInterval> | undefined;
/** Peers that offer a data list they download in the background (`harvest.list`, e.g. GGPGNode). */
export const harvestPeers = new Set<string>();
export async function loadPeerCatalogs(only?: string[]): Promise<void> {
  // Peers that were down at start (or restarting) are tried again every 30 s until their live catalog is in.
  retry ??= setInterval(() => {
    const missing = PEERS.filter((p) => { if (nodeAdmin(p.id)?.removed) return false; const c = peerCatalogs.get(p.id); return !c?.live || (c.cards === 0 && c.rejected.length > 0); }).map((p) => p.id);
    if (missing.length) void loadPeerCatalogs(missing);
  }, 30_000);
  retry.unref?.();
  // A peer that downloads in the background publishes more cards as they arrive: read its catalogue again when its
  // data list has new ready entries (checked every 2 minutes).
  refresh ??= setInterval(() => { void harvestList(true).catch(() => {}); }, 120_000);
  refresh.unref?.();
  await Promise.all(PEERS.filter((p) => (!only || only.includes(p.id)) && !nodeAdmin(p.id)?.removed).map(async (p) => {
    try {
      const desc = await fetch(`${p.url}/geomcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'geo.describe', params: {} }), signal: AbortSignal.timeout(5000) }).then((r) => r.json());
      const skills: { name?: string }[] = desc.result?.skills ?? [];
      if (!skills.some((s) => s.name === 'catalog.cards')) return; // not a publishing peer
      if (skills.some((s) => s.name === 'harvest.list')) harvestPeers.add(p.id);
      const res = await geonexus.execute({ node: p.url, skill: 'catalog.cards', params: {}, raw: true, requestId: `catalog.${p.id}.${Date.now().toString(36)}` });
      const cat = res.raw as PeerCatalog;
      mkdirSync(`${DATA_DIR}/cache`, { recursive: true });
      writeFileSync(cacheFile(p.id), JSON.stringify(cat));
      const r = install(p.id, cat);
      peerCatalogs.set(p.id, { ...r, live: true });
      console.log(`[peers] ${p.id}: ${r.cards} cards published${r.rejected.length ? `, ${r.rejected.length} rejected (${r.rejected[0]})` : ''}`);
      if (skills.some((s) => s.name === 'catalog.knowledge')) await loadKnowledge(p.id, p.url);
    } catch (e) {
      if (existsSync(cacheFile(p.id))) {
        const r = install(p.id, JSON.parse(readFileSync(cacheFile(p.id), 'utf8')));
        peerCatalogs.set(p.id, { ...r, live: false });
        console.warn(`[peers] ${p.id} not reachable (${(e as Error).message}); ${r.cards} cards from cache`);
      }
      if (existsSync(knowledgeFile(p.id))) setKnowledge(p.id, JSON.parse(readFileSync(knowledgeFile(p.id), 'utf8')));
    }
  }));
  if (harvestPeers.size && !harvestCache.at) void harvestList(true).catch(() => {});
}

/** Places named in a text, from the first peer that offers a gazetteer (`place.find`). */
export interface Place {
  key: string; kind: 'country' | 'province' | 'city' | 'district' | 'group'; name_en: string; name_zh?: string | null; iso3?: string | null; admin_level: number; bbox: [number, number, number, number];
  /** Districts (adm:<ISO>:<level>:<source>:<id>): the unit they lie in, and their source (geoBoundaries, OCHA COD-AB, DataV). */
  parent?: string | null;
  /** The parent in Chinese, when `parent` is its English name (China's districts). */
  parent_zh?: string | null;
  /** Groups (grp:<id>) and country lists (iso:A,B,…): member ISO3 codes, where the list comes from, codes not found. */
  members?: string[]; source?: string; as_of?: string; note_en?: string; note_zh?: string; unknown?: string[];
  /** Groups: the member countries' names (GGPG gazetteer). */
  member_names?: { iso3: string; name_en: string; name_zh?: string | null }[];
}
export interface PlaceGroup { key: string; name_en: string; name_zh: string; aliases: string[]; n: number; as_of?: string }
let groupCache: { at: number; groups: PlaceGroup[] } | null = null;
/** Country groups the gazetteer peer knows (Belt and Road, G20 …), cached for 10 minutes. */
export async function listGroups(): Promise<PlaceGroup[]> {
  if (groupCache && Date.now() - groupCache.at < 600_000) return groupCache.groups;
  for (const p of PEERS) {
    if (!peerCatalogs.has(p.id)) continue;
    try {
      const res = await geonexus.execute({ node: p.url, skill: 'place.groups', params: {}, raw: true, requestId: `place.groups.${Date.now().toString(36)}` });
      const groups = (res.raw as { groups?: PlaceGroup[] })?.groups ?? [];
      groupCache = { at: Date.now(), groups };
      return groups;
    } catch { /* next peer */ }
  }
  return [];
}
/** One place by key from the gazetteer peer, e.g. iso:NGA,TCD (a list of countries) or grp:BRI. Null when unknown. */
export async function getPlace(key: string): Promise<Place | null> {
  for (const p of PEERS) {
    if (!peerCatalogs.has(p.id)) continue;
    try {
      const res = await geonexus.execute({ node: p.url, skill: 'place.get', params: { key }, raw: true, requestId: `place.get.${Date.now().toString(36)}` });
      return (res.raw as { place?: Place | null })?.place ?? null;
    } catch { /* next peer */ }
  }
  return null;
}
const shapeCache = new Map<string, { at: number; geojson: unknown }>();
/** A place's outline if it was read before (any age): for drawing that must not wait, such as a report's map. */
export const cachedPlaceShape = (key: string): unknown | null => shapeCache.get(key)?.geojson ?? null;
/** A place's outline as GeoJSON for the map (a group: one feature per member country), cached for an hour. */
export async function placeShape(key: string): Promise<unknown | null> {
  const hit = shapeCache.get(key);
  if (hit && Date.now() - hit.at < 3_600_000) return hit.geojson;
  for (const p of PEERS) {
    if (!peerCatalogs.has(p.id)) continue;
    try {
      const res = await geonexus.execute({ node: p.url, skill: 'place.shape', params: { key }, raw: true, requestId: `place.shape.${Date.now().toString(36)}` });
      const geojson = (res.raw as { geojson?: unknown })?.geojson ?? null;
      if (geojson) {
        if (shapeCache.size > 200) shapeCache.delete(shapeCache.keys().next().value!);
        shapeCache.set(key, { at: Date.now(), geojson });
        return geojson;
      }
    } catch { /* next peer */ }
  }
  return null;
}
const placeCache = new Map<string, Place[]>();
export async function findPlaces(text: string): Promise<Place[]> {
  const k = text.trim().toLowerCase();
  if (placeCache.has(k)) return placeCache.get(k)!;
  for (const p of PEERS) {
    if (!peerCatalogs.has(p.id)) continue;
    try {
      const res = await geonexus.execute({ node: p.url, skill: 'place.find', params: { text }, raw: true, requestId: `place.${Date.now().toString(36)}` });
      const places = ((res.raw as { places?: Place[] })?.places ?? []).slice(0, 5);
      placeCache.set(k, places);
      return places;
    } catch { /* next peer */ }
  }
  return [];
}

const countryCache = new Map<string, string | null>();
/**
 * The country (ISO3) a map box lies in, from a gazetteer peer; else from a place named in the box's label. Admin
 * levels are numbered per country (a district is ADM3 in China, ADM2 in Kenya), so an area drawn on the map needs it.
 */
export async function countryAt(bbox: [number, number, number, number], label?: string): Promise<string | null> {
  const k = bbox.map((x) => x.toFixed(3)).join(',');
  if (countryCache.has(k)) return countryCache.get(k)!;
  for (const p of PEERS) {
    if (!peerCatalogs.has(p.id)) continue;
    try {
      const res = await geonexus.execute({ node: p.url, skill: 'place.at', params: { bbox }, raw: true, requestId: `place.${Date.now().toString(36)}` });
      const iso = (res.raw as { countries?: string[] })?.countries?.[0] ?? null;
      countryCache.set(k, iso);
      return iso;
    } catch { /* a peer without the skill: next */ }
  }
  const [w, s, e, n] = bbox;
  const named = label ? (await findPlaces(label).catch(() => [])).find((pl) => pl.iso3 && pl.bbox && !(pl.bbox[2] < w || pl.bbox[0] > e || pl.bbox[3] < s || pl.bbox[1] > n)) : undefined;
  return named?.iso3 ?? null; // not cached: a gazetteer may come online
}

// ── Data lists: what publishing peers download in the background (GGPGNode's harvest) ──
export interface HarvestEntry {
  node: string; id: string; card: string; cat: string; name_en: string; name_zh: string; semantic: string; kind: string;
  provider: string; license: string; home: string; urls: string[]; size_mb: number;
  state: 'queued' | 'downloading' | 'preparing' | 'ready' | 'failed' | 'skipped'; bytes?: number | null; total?: number | null;
  error?: string | null; ready_at?: string | null; position?: number | null; tiles_done?: number | null; tiles_total?: number | null;
}
let harvestCache: { at: number; entries: HarvestEntry[]; counts: Record<string, Record<string, number>>; disk: Record<string, number> } = { at: 0, entries: [], counts: {}, disk: {} };
let harvestLoading: Promise<HarvestEntry[]> | null = null;
/** The last data lists read (sync; refreshed in the background). */
export const harvestSnapshot = () => harvestCache;
/** Tests: stand in for a peer's data list. */
export const setHarvestSnapshot = (entries: HarvestEntry[]) => { harvestCache = { at: Date.now(), entries, counts: {}, disk: {} }; };
/** Every publishing peer's data list with download status; cached for 20 s. New ready entries reload that peer's catalogue. */
export async function harvestList(force = false): Promise<HarvestEntry[]> {
  if (!force && Date.now() - harvestCache.at < 20_000) return harvestCache.entries;
  harvestLoading ??= (async () => {
    const entries: HarvestEntry[] = [];
    const counts: Record<string, Record<string, number>> = {}, disk: Record<string, number> = {};
    for (const id of harvestPeers) {
      const p = PEERS.find((x) => x.id === id);
      if (!p || nodeAdmin(id)?.removed) continue;
      try {
        const res = await geonexus.execute({ node: p.url, skill: 'harvest.list', params: {}, raw: true, requestId: `harvest.list.${Date.now().toString(36)}`, timeoutMs: 20_000 });
        const raw = res.raw as { items?: Omit<HarvestEntry, 'node'>[]; counts?: Record<string, number>; disk_gb?: number };
        const list = (raw.items ?? []).map((x) => ({ ...x, node: id }));
        entries.push(...list);
        counts[id] = raw.counts ?? {};
        disk[id] = raw.disk_gb ?? 0;
        // Ready on the node but not in the catalogue yet: read the catalogue again.
        if (list.some((x) => x.state === 'ready' && !CARDS.some((c) => c.id === x.card))) await loadPeerCatalogs([id]);
      } catch { /* keep the previous list of this peer */ entries.push(...harvestCache.entries.filter((x) => x.node === id)); }
    }
    harvestCache = { at: Date.now(), entries, counts, disk };
    return entries;
  })().finally(() => { harvestLoading = null; });
  return harvestLoading;
}
/** Ask a peer to download entries of its data list first. */
export async function harvestFetch(node: string, ids: string[]): Promise<{ id: string; state?: string; position?: number; error?: string }[]> {
  const p = PEERS.find((x) => x.id === node);
  if (!p || !harvestPeers.has(node)) throw new Error(`node ${node} has no data list`);
  const res = await geonexus.execute({ node: p.url, skill: 'harvest.fetch', params: { ids }, raw: true, requestId: `harvest.fetch.${Date.now().toString(36)}`, timeoutMs: 20_000 });
  return (res.raw as { queued?: { id: string; state?: string; position?: number; error?: string }[] }).queued ?? [];
}

/** Take a removed peer's cards out of the catalogue (until it is restored). */
export function unloadPeer(id: string): number {
  let n = 0;
  for (let i = CARDS.length - 1; i >= 0; i--) if (CARDS[i].invocable?.binding.uri.startsWith(`geomcp://${id}/`)) { CARDS.splice(i, 1); n++; }
  peerCatalogs.delete(id);
  return n;
}
