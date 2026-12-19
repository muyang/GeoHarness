import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { HitList } from '../components/Hits.tsx';
import { searchAll, type Hit } from '../lib/search.ts';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { go, href } from '../lib/router.ts';
import { update, useApp } from '../lib/store.ts';
import { Icon } from '../components/Icon.tsx';
import { MapView, type MapLayer } from '../components/MapView.tsx';
import { stamp } from '../lib/time';

/**
 * Knowledge: the platform's knowledge services in one place, in two layers.
 *
 * - Platform knowledge (live): GeoCards from the Marketplace, concepts, task templates, the case studies and papers peers
 *   publish, curated GIS methods, principles and pitfalls (server/kg/graph.ts). Rebuilt whenever the Marketplace changes.
 * - Geo-entities (prior): the GeoKG node's ~125k reference entities — places, admin units, countries, SDGs, satellites,
 *   hazard and land-cover classes (github.com/muyang/GeoKG over GeoMCP). They change only with a new dataset version.
 *
 * Bridges join the layers (server/kg/bridge.ts): a card or case study names or covers a geo-entity. One search, one
 * canvas (graph, map or list) and one detail panel serve both; the chat and the planner draw on both layers too.
 * Routes: #/kg (overview), #/kg/<platform node>, #/kg/geo/<geo-entity>.
 */
type L = { en: string; 'zh-CN'?: string };
type Layer = 'platform' | 'geo';
type View = 'graph' | 'map' | 'list';
interface PNode { id: string; cls: string; label: L; text?: L; keywords?: string[]; url?: string; props?: Record<string, any>; score?: number; seed?: boolean }
interface GeoE {
  id: string; type: string; name: string; country?: string; level?: string | number; lat?: number; lon?: number; population?: number;
  feature_code?: string; feature?: string; names_zh?: string[]; code?: string; iso3?: string; path?: { id: string; type: string; name: string }[]; score?: number; km?: number;
}
type RawNode = (PNode & { layer: 'platform' }) | (GeoE & { layer: 'geo' });
interface GEdge { s: string; p: string; o: string; x?: boolean }
/** A node on the canvas, from either layer. */
interface GNode { id: string; layer: Layer; kind: string; label?: L; geo?: GeoE; score?: number; seed?: boolean }
interface GeoStats {
  entities: number; base_entities: number; relations: number; dataset_version: string; built_at: string;
  types: { type: string; entities: number }[]; origins: Record<string, number>;
  sources: { id: string; entities: number; name: string; license: string | null; url: string | null; tier: string | null; retrieved: string | null }[];
}
interface Layers {
  platform: { nodes: number; edges: number; classes: Record<string, number>; builtAt: string; cards: number };
  geo: { configured: boolean; url?: string; online: boolean | null; disabled: boolean; error?: string; stats: GeoStats | null };
  bridges: { state: 'ok' | 'down' | 'building' | 'idle'; links: number; platformNodes: number; geoEntities: number; builtAt?: string };
}
/** What a search found (the platform's one search) for the side list and the map. */
interface Found { q: string; hits: Hit[]; errors: Record<string, string> }
const geoOfHit = (h: Hit): GeoE => ({ id: h.id, type: h.type, name: h.name, lat: h.lat, lon: h.lon, population: h.population } as GeoE);
type Rel = 'names' | 'covers';
interface PDetail { node: PNode; nodes: PNode[]; edges: GEdge[]; geo: { geo: GeoE; rel: Rel; text?: string }[] }
interface GDetail {
  entity: GeoE & { provenance: Record<string, string>; properties: Record<string, unknown> };
  out: { relation: string; entity: GeoE }[]; in: { relation: string; entity: GeoE }[]; in_total: number; in_by: { relation: string; type: string; count: number }[];
  platform: { node: { id: string; cls: string; label: L }; rel: Rel; via?: { id: string; type: string; name: string } }[]; platformTotal: number;
}
interface Onto { classes: { id: string; label: L }[]; relations: { id: string; label: L }[] }

// Platform classes: eight categorical slots in fixed order (validated for CVD and normal-vision separation on white);
// the rest fold into "Other". Geo-entities are one hue and a different shape (square), so the layer is never colour
// alone; labels, the legend and the list view name every class.
const SLOTS: [string, string][] = [
  ['CaseStudy', '#257de0'], ['Publication', '#f47230'], ['Method', '#00b894'], ['Principle', '#f2a600'],
  ['Pitfall', '#ee7fac'], ['Operator', '#008a17'], ['Dataset', '#6a4ce2'], ['Concept', '#ec4647'],
];
const COLOR = new Map(SLOTS);
const OTHER = '#9ca3af';
const PRIOR = '#0E6E63';
const FOCUS = '#C2410C';
const colorOf = (n: { layer: Layer; kind: string }) => (n.layer === 'geo' ? PRIOR : COLOR.get(n.kind) ?? OTHER);
const LABELLED = new Set(['CaseStudy', 'Method', 'Principle', 'Pitfall']);
/** GeoKG type filters (when the search covers geo-entities). */
const FILTERS: [string, string[] | null][] = [
  ['all', null], ['place', ['Place']], ['admin', ['AdminRegion']], ['country', ['Country', 'Region']],
  ['sdg', ['SDG_Goal', 'SDG_Target', 'SDG_Indicator']], ['eo', ['Satellite', 'Instrument', 'Organization']],
  ['classes', ['HazardType', 'ClimateClass', 'LandCoverClass', 'Concept', 'ConceptCategory']],
];
const EXAMPLES: [string, Layer][] = [['flood exposure', 'platform'], ['2SFCA', 'platform'], ['MAUP', 'platform'], ['rural access index', 'platform'],
  ['Nairobi', 'geo'], ['武汉', 'geo'], ['Kenya', 'geo'], ['SDG 11.2.1', 'geo'], ['Landsat-8', 'geo']];
const MAPPED = new Set(['Place', 'AdminRegion', 'Country']);
const HIDDEN = new Set(['name', 'asciiname', 'names_zh', 'attribution', 'lat', 'lon', 'population', 'feature', 'feature_code', 'level', 'title']);
const isoOf = (e: GeoE) => (e.type === 'Country' ? e.iso3 ?? e.id.replace(/^country\./, '') : undefined);
const hasPoint = (e: GeoE) => e.lat != null && e.lon != null;

/** A translation, or a fallback when the key is missing (translate() returns the key itself). */
function useText() {
  const { t, lang } = useI18n();
  const zh = lang.startsWith('zh');
  const or = (k: string, fb: string) => { const s = t(k as never); return s === k ? fb : s; };
  const name = (l?: L) => (l ? (zh ? l['zh-CN'] ?? l.en : l.en) : '');
  const geoName = (e: GeoE) => (e.type.startsWith('SDG_') ? e.name.split(' — ')[0] : zh && e.names_zh?.[0] ? e.names_zh[0] : e.name);
  return {
    zh, or, name, geoName,
    geoLong: (e: GeoE) => (zh && e.names_zh?.[0] ? `${e.names_zh[0]} · ${e.name}` : e.name),
    nodeName: (n: GNode) => (n.layer === 'geo' ? geoName(n.geo!) : name(n.label)),
    kindName: (n: { layer: Layer; kind: string }) => (n.layer === 'geo' ? or(`geo.type.${n.kind}`, n.kind.replace(/_/g, ' ')) : t(`kg.cls.${n.kind}` as never)),
    geoRel: (r: string) => or(`geo.rel.${r}`, r.toLowerCase().replace(/_/g, ' ')),
    srcName: (id: string, fb: string) => or(`geo.src.${id}`, fb),
    srcLicence: (id: string, fb: string | null | undefined) => or(`geo.lic.${id}`, fb ?? '—'),
    fcName: (code: string, fb: string) => or(`geo.fc.${code}`, fb),
    propName: (k: string) => or(`geo.prop.${k}`, (k.charAt(0).toUpperCase() + k.slice(1)).replace(/_/g, ' ')),
    time: (iso?: string) => (iso ? new Date(iso).toLocaleTimeString(lang, { hour: '2-digit', minute: '2-digit' }) : '—'),
  };
}

const toG = (r: RawNode): GNode => (r.layer === 'geo'
  ? { id: r.id, layer: 'geo', kind: r.type, geo: r }
  : { id: r.id, layer: 'platform', kind: r.cls, label: r.label, score: r.score, seed: r.seed });
const pG = (n: { id: string; cls: string; label: L }): GNode => ({ id: n.id, layer: 'platform', kind: n.cls, label: n.label });
const gG = (e: GeoE): GNode => ({ id: e.id, layer: 'geo', kind: e.type, geo: e });

export function Knowledge({ id, sub }: { id?: string; sub?: string }) {
  const { t, lang } = useI18n();
  const tx = useText();
  const { pendingSearch } = useApp();
  const sel = useMemo<{ layer: Layer; id: string } | null>(() => (id === 'geo' ? (sub ? { layer: 'geo', id: sub } : null) : id ? { layer: 'platform', id } : null), [id, sub]);
  const [layers, setLayers] = useState<Layers | null>(null);
  const [onto, setOnto] = useState<Onto | null>(null);
  const [filter, setFilter] = useState('all');
  const [q, setQ] = useState('');
  const [found, setFound] = useState<Found | null>(null);
  const [showFound, setShowFound] = useState(false);
  const [graph, setGraph] = useState<{ nodes: GNode[]; edges: GEdge[]; key: number }>({ nodes: [], edges: [], key: 0 });
  const [view, setView] = useState<View>('graph');
  const [pd, setPd] = useState<PDetail | null>(null);
  const [gd, setGd] = useState<GDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  const loadLayers = () => api<Layers>('/kg/layers').then(setLayers).catch(() => {});
  useEffect(() => {
    void loadLayers();
    api<Onto>('/kg/ontology').then(setOnto).catch(() => {});
    void overview();
  }, []);
  // Words handed over by the search box of the top bar.
  useEffect(() => {
    if (!pendingSearch) return;
    update({ pendingSearch: null });
    setQ(pendingSearch); void search(pendingSearch);
  }, [pendingSearch]);

  function replaceGraph(ns: GNode[], es: GEdge[]) {
    const ids = new Set<string>();
    const nodes = ns.filter((n) => !ids.has(n.id) && !!ids.add(n.id));
    setGraph((g) => ({ nodes, edges: dedupe(es).filter((e) => ids.has(e.s) && ids.has(e.o)), key: g.key + 1 }));
  }
  function mergeGraph(ns: GNode[], es: GEdge[]) {
    setGraph((g) => {
      const ids = new Set(g.nodes.map((n) => n.id));
      const nodes = [...g.nodes, ...ns.filter((n) => !ids.has(n.id) && !!ids.add(n.id))];
      return { ...g, nodes, edges: dedupe([...g.edges, ...es]).filter((e) => ids.has(e.s) && ids.has(e.o)) };
    });
  }
  async function overview() {
    setErr('');
    try { const r = await api<{ nodes: RawNode[]; edges: GEdge[] }>('/kg/graph'); replaceGraph(r.nodes.map(toG), r.edges); } catch (e) { setErr((e as Error).message); }
  }
  async function search(text: string) {
    const s = text.trim();
    if (!s) { reset(); return; }
    setBusy(true); setErr('');
    const types = FILTERS.find(([k]) => k === filter)?.[1] ?? undefined;
    try {
      // Found by the platform's one search; drawn by the graph of the same words.
      const [r, g] = await Promise.all([
        searchAll(s, { sources: types ? ['geokg'] : ['cards', 'knowledge', 'geokg'], types, limit: 20, lang }),
        api<{ nodes: RawNode[]; edges: GEdge[] }>(`/kg/graph?q=${encodeURIComponent(s)}`),
      ]);
      setFound({ q: s, hits: r.hits, errors: r.errors }); setShowFound(true);
      replaceGraph(g.nodes.map(toG), g.edges);
      if (r.hits.length === 1) openHit(r.hits[0]);
      else if (sel) go('kg');
      else if (view === 'map' && !r.hits.some((h) => h.from === 'geokg' && (h.lon != null || h.type === 'Country'))) setView('graph');
    } catch (e) { setErr((e as Error).message); }
    setBusy(false);
  }
  function reset() {
    setQ(''); setFound(null); setShowFound(false); setView('graph');
    void overview();
    if (sel) go('kg');
  }
  const open = (layer: Layer, nid: string) => (layer === 'geo' ? go('kg', 'geo', nid) : go('kg', nid));
  /** Every hit opens here: a card is a node of the graph like any other. */
  const openHit = (h: Hit) => open(h.from === 'geokg' ? 'geo' : 'platform', h.id);

  // The selection's detail; it joins the graph when it is not on it, and the view follows what it is (a place → map).
  useEffect(() => {
    setErr('');
    if (!sel) { setPd(null); setGd(null); return; }
    let live = true;
    if (sel.layer === 'platform') {
      setGd(null);
      api<PDetail>(`/kg/node/${encodeURIComponent(sel.id)}`).then((d) => {
        if (!live) return;
        setPd(d); setShowFound(false);
        if (!graph.nodes.some((n) => n.id === sel.id)) mergeGraph([pG(d.node), ...d.nodes.map(pG), ...d.geo.map((b) => gG(b.geo))], [...d.edges, ...d.geo.map((b) => ({ s: d.node.id, p: b.rel, o: b.geo.id, x: true }))]);
        const mappable = d.geo.some((b) => hasPoint(b.geo) || b.geo.type === 'Country');
        setView((v) => (v === 'list' ? v : v === 'map' && mappable ? 'map' : 'graph'));
      }).catch((e) => { if (live) { setPd(null); setErr((e as Error).message); } });
    } else {
      setPd(null);
      api<GDetail>(`/kg/geo/entity/${encodeURIComponent(sel.id)}`).then((d) => {
        if (!live) return;
        setGd(d); setShowFound(false);
        if (!graph.nodes.some((n) => n.id === sel.id)) { const x = geoNeighbourhood(d); mergeGraph(x.nodes, x.edges); }
        setView((v) => (v === 'list' ? v : MAPPED.has(d.entity.type) ? 'map' : 'graph'));
      }).catch((e) => { if (live) { setGd(null); setErr((e as Error).message); } });
    }
    return () => { live = false; };
  }, [sel?.layer, sel?.id]);

  async function expand(n: GNode) {
    try {
      if (n.layer === 'platform') {
        const d = await api<PDetail>(`/kg/node/${encodeURIComponent(n.id)}`);
        mergeGraph([...d.nodes.map(pG), ...d.geo.map((b) => gG(b.geo))], [...d.edges, ...d.geo.map((b) => ({ s: d.node.id, p: b.rel, o: b.geo.id, x: true }))]);
      } else {
        const x = geoNeighbourhood(await api<GDetail>(`/kg/geo/entity/${encodeURIComponent(n.id)}`));
        mergeGraph(x.nodes, x.edges);
      }
    } catch (e) { setErr((e as Error).message); }
  }

  const relLabel = (p: string, x?: boolean) => (x ? t(`kn.rel.${p}` as never) : tx.name(onto?.relations.find((r) => r.id === p)?.label) || tx.geoRel(p));
  const geoDown = !!layers && !layers.geo.stats;
  const map = useKnowledgeMap({ sel, pd, gd, found: showFound ? found : null, active: view === 'map' });

  return (
    <div className="kgpage">
      <form className="card pad row kg-bar" onSubmit={(e) => { e.preventDefault(); void search(q); }}>
        <Icon name="search" size={15} />
        <input className="grow" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('kn.searchPh')} aria-label={t('kg.search')} />
        <select value={filter} onChange={(e) => setFilter(e.target.value)} aria-label={t('geo.filter')}>
          {FILTERS.map(([k]) => <option key={k} value={k}>{t(`geo.f.${k}` as never)}</option>)}
        </select>
        <button className="btn pri sm" type="submit" disabled={busy}>{t('kg.search')}</button>
        {(found || sel) && <button className="btn ghost sm" type="button" onClick={reset}>{t('kg.reset')}</button>}
        <div className="seg kn-views" role="tablist" aria-label={t('kn.view')}>
          {(['graph', 'map', 'list'] as View[]).map((v) => <button key={v} type="button" role="tab" aria-selected={view === v} aria-pressed={view === v} onClick={() => setView(v)}><Icon name={v === 'graph' ? 'kg' : v === 'map' ? 'map' : 'table'} size={13} />{t(`kn.view.${v}` as never)}</button>)}
        </div>
      </form>
      {err && <div className="notice bad small">{err}</div>}
      <div className="kg-body">
        <div className="card kg-canvas">
          {view === 'graph' && (
            <GraphCanvas nodes={graph.nodes} edges={graph.edges} layoutKey={graph.key} sel={sel?.id ?? null} searched={!!found}
              counts={layers?.platform.classes ?? {}} geoCount={layers?.geo.stats?.entities}
              onPick={(n) => open(n.layer, n.id)} onExpand={(n) => void expand(n)} relLabel={relLabel} />
          )}
          {view === 'map' && (
            <div className="geo-mapwrap">
              <MapView layers={map.layers} bbox={map.bbox} height="100%" onPick={(gid) => gid && go('kg', 'geo', gid)} describe={map.describe} cooperative={false} />
              {map.note && <div className="geo-mapnote xs">{map.note}</div>}
              {map.empty && (
                <div className="kn-mapempty small">
                  <p>{t('kn.map.empty')}</p>
                  <button className="btn sm" type="button" onClick={() => setView('graph')}><Icon name="kg" size={13} />{t('kn.map.toGraph')}</button>
                </div>
              )}
            </div>
          )}
          {view === 'list' && <ListView nodes={graph.nodes} sel={sel?.id ?? null} onPick={(n) => open(n.layer, n.id)} />}
        </div>
        <aside className="card pad kg-side scroll" key={showFound ? `found:${found?.q}` : sel ? `${sel.layer}:${sel.id}` : 'start'}>
          {showFound && found ? (
            <Results found={found} sel={sel?.id ?? null} onOpen={openHit} onBack={sel && (pd || gd) ? () => setShowFound(false) : undefined} backName={pd ? tx.name(pd.node.label) : gd ? tx.geoName(gd.entity) : ''} />
          ) : sel && pd && sel.layer === 'platform' ? (
            <PlatformDetail d={pd} relLabel={relLabel} builtAt={layers?.platform.builtAt} geoDown={geoDown} onExpand={() => void expand(pG(pd.node))} onBack={found ? () => setShowFound(true) : undefined} />
          ) : sel && gd && sel.layer === 'geo' ? (
            <GeoDetail d={gd} st={layers?.geo.stats ?? null} onExpand={() => void expand(gG(gd.entity))} onBack={found ? () => setShowFound(true) : undefined} />
          ) : sel ? (
            <p className="small muted">{t('geo.loading')}</p>
          ) : (
            <Start layers={layers} onExample={(x) => { setQ(x); void search(x); }} />
          )}
        </aside>
      </div>
      {geoDown && layers && (
        <div className="notice warn xs kn-down">
          <b>{t('geo.down')}</b> {layers.geo.disabled ? t('geo.disabled') : !layers.geo.configured ? t('geo.notConfigured') : t('geo.unreachable', { url: layers.geo.url ?? '' })}
          {' '}{t('kn.downHint')} <code>geokg-node</code> · <a href={href('network')}>{t('nav.network')}</a>
        </div>
      )}
    </div>
  );
}

function dedupe(es: GEdge[]): GEdge[] {
  const seen = new Set<string>();
  return es.filter((e) => { const k = `${e.s}|${e.p}|${e.o}`; if (seen.has(k)) return false; seen.add(k); return true; });
}

/** A geo-entity on the graph: its GeoKG relations and the platform nodes that name it (dashed, across layers). */
function geoNeighbourhood(d: GDetail): { nodes: GNode[]; edges: GEdge[] } {
  const e = d.entity;
  const nodes: GNode[] = [gG(e)];
  const edges: GEdge[] = [];
  for (const o of d.out.slice(0, 12)) { nodes.push(gG(o.entity)); edges.push({ s: e.id, p: o.relation, o: o.entity.id }); }
  for (const o of d.in.slice(0, 10)) { nodes.push(gG(o.entity)); edges.push({ s: o.entity.id, p: o.relation, o: e.id }); }
  for (const b of d.platform.filter((x) => !x.via).slice(0, 12)) { nodes.push(pG(b.node)); edges.push({ s: b.node.id, p: b.rel, o: e.id, x: true }); }
  return { nodes, edges };
}

/** The two layers side by side, with the links between them. */
function Glyph({ layer, color }: { layer: Layer; color?: string }) {
  return <span className={`kn-glyph ${layer}`} style={color ? { background: color } : undefined} aria-hidden />;
}

/** Force layout (hand-written, no dependency): repulsion, springs along relations, a weak pull to the centre. */
interface Pos { x: number; y: number; vx: number; vy: number }
const W = 900, H = 620;

function GraphCanvas({ nodes, edges, layoutKey, sel, searched, counts, geoCount, onPick, onExpand, relLabel }: {
  nodes: GNode[]; edges: GEdge[]; layoutKey: number; sel: string | null; searched: boolean; counts: Record<string, number>; geoCount?: number;
  onPick: (n: GNode) => void; onExpand: (n: GNode) => void; relLabel: (p: string, x?: boolean) => string;
}) {
  const { t, num } = useI18n();
  const tx = useText();
  const pos = useRef(new Map<string, Pos>());
  const [, setTick] = useState(0);
  const alpha = useRef(1);
  /** The view is fitted once per layout (a search, the overview), not on every expansion. */
  const fitted = useRef(false);
  const [view, setView] = useState({ x: 0, y: 0, k: 1 });
  const svg = useRef<SVGSVGElement>(null);
  const drag = useRef<{ x: number; y: number; vx: number; vy: number } | null>(null);
  const [hover, setHover] = useState<{ n: GNode; x: number; y: number } | null>(null);
  const laid = useRef(-1);

  // New nodes get a position: around the centre for a new layout, next to the selected node for an expansion.
  useEffect(() => {
    const fresh = laid.current !== layoutKey;
    if (fresh) { pos.current = new Map(); fitted.current = false; setView({ x: 0, y: 0, k: 1 }); laid.current = layoutKey; }
    const near = !fresh && sel ? pos.current.get(sel) : undefined;
    let added = 0;
    nodes.forEach((n, i) => {
      if (pos.current.has(n.id)) return;
      const a = i * 2.399, r = near ? 40 + (added % 5) * 8 : 30 + Math.sqrt(i) * 28;
      pos.current.set(n.id, { x: (near?.x ?? 0) + Math.cos(a) * r, y: (near?.y ?? 0) + Math.sin(a) * r, vx: 0, vy: 0 });
      added++;
    });
    if (added) { alpha.current = fresh ? 1 : Math.max(alpha.current, 0.7); setTick((x) => x + 1); }
  }, [nodes, layoutKey]);

  useEffect(() => {
    let raf = 0;
    const step = () => {
      const P = pos.current;
      const ids = nodes.map((n) => n.id).filter((x) => P.has(x));
      if (!ids.length) return;
      // Keep the graph framed while it settles (the central 94% of nodes), until the user pans or zooms.
      if (!fitted.current && alpha.current < 0.6) {
        const q = (a: number[], f: number) => a.sort((u, v) => u - v)[Math.min(a.length - 1, Math.max(0, Math.round(f * (a.length - 1))))];
        const xs = ids.map((x) => P.get(x)!.x), ys = ids.map((x) => P.get(x)!.y);
        const x0 = q(xs, 0.03), x1 = q(xs, 0.97), y0 = q(ys, 0.03), y1 = q(ys, 0.97);
        const k = Math.max(0.3, Math.min(1.6, (W - 160) / Math.max(1, x1 - x0), (H - 170) / Math.max(1, y1 - y0)));
        setView({ k, x: -k * (x0 + x1) / 2, y: -k * (y0 + y1) / 2 - 24 });
      }
      if (alpha.current < 0.02) { fitted.current = true; return; }
      for (let it = 0; it < 3; it++) {
        const a = alpha.current;
        for (let i = 0; i < ids.length; i++) {
          const p = P.get(ids[i])!;
          for (let j = i + 1; j < ids.length; j++) {
            const q2 = P.get(ids[j])!;
            let dx = p.x - q2.x, dy = p.y - q2.y;
            let d2 = dx * dx + dy * dy;
            if (d2 < 1) { dx = Math.random() - 0.5; dy = Math.random() - 0.5; d2 = 1; }
            if (d2 > 90000) continue;
            const f = (900 / d2) * a;
            p.vx += dx * f; p.vy += dy * f; q2.vx -= dx * f; q2.vy -= dy * f;
          }
        }
        for (const e of edges) {
          const s = P.get(e.s), o = P.get(e.o);
          if (!s || !o) continue;
          const dx = o.x - s.x, dy = o.y - s.y;
          const d = Math.sqrt(dx * dx + dy * dy) || 1;
          const f = ((d - (e.x ? 90 : 70)) / d) * 0.04 * a;
          s.vx += dx * f; s.vy += dy * f; o.vx -= dx * f; o.vy -= dy * f;
        }
        for (const x of ids) {
          const p = P.get(x)!;
          p.vx -= p.x * 0.004 * a; p.vy -= p.y * 0.004 * a;
          p.vx *= 0.6; p.vy *= 0.6;
          p.x += Math.max(-20, Math.min(20, p.vx)); p.y += Math.max(-20, Math.min(20, p.vy));
        }
        alpha.current *= 0.985;
      }
      setTick((x) => x + 1);
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [nodes, edges, layoutKey]);

  const linked = useMemo(() => {
    if (!sel) return null;
    const s = new Set([sel]);
    for (const e of edges) { if (e.s === sel) s.add(e.o); if (e.o === sel) s.add(e.s); }
    return s;
  }, [sel, edges]);
  const toSvg = (cx: number, cy: number) => {
    const r = svg.current!.getBoundingClientRect();
    return { x: ((cx - r.left) / r.width) * W, y: ((cy - r.top) / r.height) * H };
  };
  const onWheel = (e: React.WheelEvent) => {
    fitted.current = true;
    const p = toSvg(e.clientX, e.clientY);
    const k = Math.max(0.2, Math.min(4, view.k * (e.deltaY < 0 ? 1.12 : 1 / 1.12)));
    setView({ k, x: p.x - ((p.x - view.x) * k) / view.k, y: p.y - ((p.y - view.y) * k) / view.k });
  };
  const geoN = nodes.filter((n) => n.layer === 'geo').length;
  const shown = [...new Set(nodes.filter((n) => n.layer === 'platform').map((n) => n.kind))];
  const others = shown.filter((c) => !COLOR.has(c));
  const legend: ReactNode[] = [
    ...SLOTS.filter(([c]) => shown.includes(c)).map(([c, col]) => <span key={c}><span className="kg-dot" style={{ background: col }} />{t(`kg.cls.${c}` as never)}{counts[c] ? <span className="muted"> {num(counts[c])}</span> : null}</span>),
    ...(others.length ? [<span key="other"><span className="kg-dot" style={{ background: OTHER }} />{t('kg.other')} ({others.map((c) => t(`kg.cls.${c}` as never)).join(', ')})</span>] : []),
    ...(geoN ? [<span key="geo"><Glyph layer="geo" />{t('kn.legend.geo')}{geoCount ? <span className="muted"> {num(geoCount)}</span> : null}</span>,
      <span key="x"><svg width="22" height="8" aria-hidden><line x1="1" y1="4" x2="21" y2="4" stroke={PRIOR} strokeWidth="1.6" strokeDasharray="4 3" /></svg>{t('kn.legend.across')}</span>] : []),
  ];
  const label = (n: GNode) => tx.nodeName(n).slice(0, 42);

  return (
    <>
      <svg ref={svg} viewBox={`0 0 ${W} ${H}`} className="kg-svg" role="img" aria-label={t('nav.kg')}
        onWheel={onWheel}
        onPointerDown={(e) => { if ((e.target as Element).tagName === 'svg') { fitted.current = true; drag.current = { x: e.clientX, y: e.clientY, vx: view.x, vy: view.y }; (e.target as Element).setPointerCapture(e.pointerId); } }}
        onPointerMove={(e) => { const d = drag.current; if (!d) return; const r = svg.current!.getBoundingClientRect(); setView((v) => ({ ...v, x: d.vx + ((e.clientX - d.x) / r.width) * W, y: d.vy + ((e.clientY - d.y) / r.height) * H })); }}
        onPointerUp={() => { drag.current = null; }}>
        <g transform={`translate(${W / 2 + view.x} ${H / 2 + view.y}) scale(${view.k})`}>
          {edges.map((e, i) => {
            const s = pos.current.get(e.s), o = pos.current.get(e.o);
            if (!s || !o) return null;
            const on = !!linked && (e.s === sel || e.o === sel);
            return <line key={i} x1={s.x} y1={s.y} x2={o.x} y2={o.y} stroke={on ? '#374151' : e.x ? PRIOR : '#d0d5dc'} strokeWidth={(on ? 1.6 : e.x ? 1.2 : 1) / view.k}
              strokeDasharray={e.x ? `${4 / view.k} ${3 / view.k}` : undefined} opacity={linked && !on ? 0.3 : e.x ? 0.7 : 1}><title>{relLabel(e.p, e.x)}</title></line>;
          })}
          {nodes.map((n) => {
            const p = pos.current.get(n.id);
            if (!p) return null;
            const dim = linked && !linked.has(n.id);
            const isSel = n.id === sel;
            const geo = n.layer === 'geo';
            const r = geo ? (n.kind === 'Country' || n.kind === 'Region' ? 6.5 : 5.5) : n.kind === 'CaseStudy' ? 9 : LABELLED.has(n.kind) ? 7 : n.kind === 'Publication' ? 6 : 5;
            const showLabel = (n.layer === 'platform' && LABELLED.has(n.kind)) || (geo && geoN <= 30) || isSel || (linked?.has(n.id) && view.k > 0.8) || (n.seed && searched);
            return (
              <g key={n.id} transform={`translate(${p.x} ${p.y})`} opacity={dim ? 0.3 : 1} style={{ cursor: 'pointer' }}
                onClick={() => onPick(n)} onDoubleClick={() => onExpand(n)}
                onPointerEnter={(e) => setHover({ n, x: e.clientX, y: e.clientY })} onPointerLeave={() => setHover(null)}>
                <circle r={r + 6} fill="transparent" />
                {geo
                  ? <rect x={-r} y={-r} width={r * 2} height={r * 2} rx={2} fill={PRIOR} stroke={isSel ? '#111827' : '#ffffff'} strokeWidth={isSel ? 2.5 : 2} />
                  : <circle r={r} fill={colorOf(n)} stroke={isSel ? '#111827' : '#ffffff'} strokeWidth={isSel ? 2.5 : 2} />}
                {showLabel && <text x={r + 4} y={4} fontSize={11 / Math.pow(view.k, 0.85)} fill={geo ? '#0b4f47' : '#374151'} className="kg-label">{label(n)}</text>}
              </g>
            );
          })}
        </g>
      </svg>
      <div className="kg-legend xs" aria-label={t('kg.legend')}>{legend}</div>
      <div className="kg-hint xs muted">{t('kn.hint')}</div>
      {hover && (
        <div className="kg-tip xs" style={{ left: hover.x + 12, top: hover.y + 12 }}>
          <b>{tx.nodeName(hover.n)}</b><br /><span className="muted">{tx.kindName(hover.n)} · {t(hover.n.layer === 'geo' ? 'kn.layer.geo' : 'kn.layer.platform')}</span>
        </div>
      )}
    </>
  );
}

function ListView({ nodes, sel, onPick }: { nodes: GNode[]; sel: string | null; onPick: (n: GNode) => void }) {
  const { t, num } = useI18n();
  const tx = useText();
  const rows = [...nodes].sort((a, b) => Number(a.layer === 'geo') - Number(b.layer === 'geo') || (b.score ?? 0) - (a.score ?? 0) || (b.geo?.population ?? 0) - (a.geo?.population ?? 0));
  return (
    <div className="scroll kg-list">
      <table className="tbl small">
        <thead><tr><th>{t('kn.col.kind')}</th><th>{t('kn.col.name')}</th><th className="num">{t('kn.col.score')}</th></tr></thead>
        <tbody>{rows.map((n) => (
          <tr key={n.id} className={sel === n.id ? 'sel' : ''} onClick={() => onPick(n)} style={{ cursor: 'pointer' }}>
            <td><Glyph layer={n.layer} color={n.layer === 'platform' ? colorOf(n) : undefined} /> {tx.kindName(n)}</td>
            <td>{tx.nodeName(n)}</td>
            <td className="num">{n.score != null ? n.score.toFixed(2) : n.geo?.population ? num(n.geo.population) : ''}</td>
          </tr>))}</tbody>
      </table>
    </div>
  );
}

/** What the map shows: the selected geo-entity with the places in or near it; the geo-entities a selected platform node
 * names or covers; what a search found; else where the two layers meet (every place and country platform knowledge names). */
const outlines = new Map<string, unknown | null>();
function useKnowledgeMap({ sel, pd, gd, found, active }: { sel: { layer: Layer; id: string } | null; pd: PDetail | null; gd: GDetail | null; found: Found | null; active: boolean }) {
  const { t, num } = useI18n();
  const tx = useText();
  const [around, setAround] = useState<{ id: string; total: number; places: GeoE[] } | null>(null);
  const [meet, setMeet] = useState<(GeoE & { n: number })[] | null>(null);
  const [shapes, setShapes] = useState<Record<string, unknown>>({});
  const e = sel?.layer === 'geo' ? gd?.entity : undefined;

  useEffect(() => {
    if (!e || !MAPPED.has(e.type)) { setAround(null); return; }
    if (around?.id === e.id) return;
    let live = true;
    const done = (r: { total?: number; places: GeoE[] }) => { if (live) setAround({ id: e.id, total: r.total ?? r.places.length, places: r.places }); };
    if (e.type === 'Place' && hasPoint(e)) api<{ places: GeoE[] }>(`/kg/geo/near?lon=${e.lon}&lat=${e.lat}&km=40&limit=80`).then(done).catch(() => {});
    else api<{ total: number; places: GeoE[] }>(`/kg/geo/within/${encodeURIComponent(e.id)}?limit=600`).then(done).catch(() => {});
    return () => { live = false; };
  }, [e?.id]);

  // The overview: every place and country platform knowledge names (sized by how many of its nodes do).
  const overview = !sel && !found;
  useEffect(() => { if (active && overview && !meet) api<{ geo: (GeoE & { n: number })[] }>('/kg/bridges').then((r) => setMeet(r.geo)).catch(() => setMeet([])); }, [active, overview]);
  const named: GeoE[] = useMemo(() => {
    if (sel?.layer === 'geo') return e ? [e] : [];
    if (sel?.layer === 'platform') return pd?.geo.map((b) => b.geo) ?? [];
    if (found) return found.hits.filter((h) => h.from === 'geokg').map(geoOfHit);
    return (meet ?? []).filter((g) => hasPoint(g) || g.type === 'Country').map((g) => ({ ...g, population: g.n }));
  }, [sel?.layer, sel?.id, e, pd, found, meet]);
  const isos = named.map(isoOf).filter(Boolean).slice(0, overview ? 16 : 6) as string[];

  useEffect(() => {
    if (!active) return;
    let live = true;
    for (const iso of isos) {
      if (outlines.has(iso)) { const g = outlines.get(iso); if (g) setShapes((s) => (s[iso] ? s : { ...s, [iso]: g })); continue; }
      api<{ geojson: unknown }>(`/places/${encodeURIComponent(`iso:${iso}`)}/shape`).then((r) => { outlines.set(iso, r.geojson); if (live) setShapes((s) => ({ ...s, [iso]: r.geojson })); }).catch(() => outlines.set(iso, null));
    }
    return () => { live = false; };
  }, [active, isos.join()]);

  return useMemo(() => {
    const ls: MapLayer[] = [];
    const feats = isos.flatMap((iso) => ((shapes[iso] as { features?: unknown[] } | undefined)?.features ?? []));
    if (feats.length) ls.push({ id: 'kn-countries', geojson: { type: 'FeatureCollection', features: feats }, style: 'outline', color: PRIOR, label: t('kn.map.countries') });
    let pts: GeoE[] = [];
    let note = '';
    if (e) {
      const others = (around?.id === e.id ? around.places : []).filter((p) => p.id !== e.id);
      if (others.length) ls.push({ id: 'kn-places', geojson: points(others), style: 'circle', color: PRIOR, label: e.type === 'Place' ? t('geo.map.near') : t('geo.map.within'), pickable: true, sizeBy: 'population' });
      if (hasPoint(e)) ls.push({ id: 'kn-focus', geojson: points([e]), style: 'circle', color: FOCUS, label: tx.geoName(e), pickable: true, sizeBy: 'population' });
      pts = [...others, ...(hasPoint(e) ? [e] : [])];
      note = !MAPPED.has(e.type) ? '' : around?.id !== e.id ? t('geo.loading')
        : (e.type === 'Place' ? t('geo.map.nearN', { n: num(others.length) }) : around.places.length >= around.total ? t('geo.map.allN', { n: num(around.total) }) : t('geo.map.withinN', { n: num(around.places.length), total: num(around.total) })) + ' · GeoNames (CC BY 4.0)';
    } else {
      pts = named.filter(hasPoint);
      if (pts.length) ls.push({ id: 'kn-named', geojson: points(pts), style: 'circle', color: sel ? FOCUS : PRIOR, label: sel ? t('kn.map.named') : found ? t('kn.map.foundL') : t('kn.map.meetL'), pickable: true, sizeBy: 'population' });
      const on = pts.length + feats.length;
      note = !named.length ? '' : sel ? (pd ? t('kn.map.names', { n: num(on), total: num(named.length) }) : '') : found ? t('kn.map.found', { n: num(on), total: num(named.length) }) : on ? t('kn.map.meet', { n: num(on) }) : '';
    }
    const box = bboxOf([...pts.map((p) => [p.lon!, p.lat!] as [number, number]), ...feats.flatMap(coordsOf)]);
    const describe = (p: Record<string, unknown>) => (p.iso3 ? { title: String(p.name_en ?? p.iso3), value: '', sub: '' }
      : overview ? { title: String(p.name ?? ''), value: t('kn.map.namedBy', { n: num(Number(p.population)) }), sub: '' }
      : { title: String(p.name ?? ''), value: Number(p.population) ? t('geo.pop', { n: num(Number(p.population)) }) : '—', sub: String(p.feature ?? '') });
    return { layers: ls, bbox: box, note, describe, empty: !!sel && (sel.layer === 'platform' ? !!pd : !!gd) && !ls.length && !(e && MAPPED.has(e.type)) };
  }, [e, around, named, shapes, sel, pd, gd, found, isos.join(), overview, t]);
}

const points = (xs: GeoE[]) => ({
  type: 'FeatureCollection',
  features: xs.filter(hasPoint).map((p) => ({ type: 'Feature', geometry: { type: 'Point', coordinates: [p.lon, p.lat] }, properties: { id: p.id, name: p.name, population: p.population ?? 0, feature: p.feature ?? '' } })),
});
function coordsOf(f: unknown): [number, number][] {
  const out: [number, number][] = [];
  const walk = (c: unknown) => { if (Array.isArray(c) && typeof c[0] === 'number') out.push([c[0] as number, c[1] as number]); else if (Array.isArray(c)) c.forEach(walk); };
  walk((f as { geometry?: { coordinates?: unknown } }).geometry?.coordinates);
  return out;
}
function bboxOf(pts: [number, number][]): number[] | undefined {
  if (!pts.length) return undefined;
  let [x0, y0, x1, y1] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const [x, y] of pts) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  const px = Math.max(0.15, (x1 - x0) * 0.08), py = Math.max(0.15, (y1 - y0) * 0.08);
  return [x0 - px, y0 - py, x1 + px, y1 + py];
}

/** Search results, grouped by layer. */
function Results({ found, sel, onOpen, onBack, backName }: { found: Found; sel: string | null; onOpen: (h: Hit) => void; onBack?: () => void; backName: string }) {
  const { t } = useI18n();
  return (
    <div className="stack-s small">
      <div className="row" style={{ justifyContent: 'space-between', gap: 8 }}>
        <b>{t('kn.results', { q: found.q })}</b>
        {onBack && <button className="linkbtn xs" onClick={onBack}>{t('geo.backTo', { name: backName })}</button>}
      </div>
      {found.hits.length === 0 && <p className="xs muted">{t('gs.none')}</p>}
      <HitList hits={found.hits} max={8} selected={sel} onOpen={onOpen} />
      {found.errors.geokg && <p className="xs notice warn">{t('kn.geoDown')}</p>}
    </div>
  );
}

/** The head every detail shares: back link, layer, class or type, title. */
function Head({ layer, kind, tags, title, sub, color, onBack }: { layer: Layer; kind: string; tags?: (string | undefined | false)[]; title: string; sub?: ReactNode; color?: string; onBack?: () => void }) {
  const { t } = useI18n();
  return (
    <>
      {onBack && <button className="linkbtn xs geo-back" onClick={onBack}>← {t('geo.backResults')}</button>}
      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
        <span className="tag">{color ? <span className="kg-dot" style={{ background: color }} /> : <Glyph layer={layer} />}{kind}</span>
        {tags?.filter(Boolean).map((x) => <span key={x as string} className="tag">{x}</span>)}
      </div>
      <h3 className="kg-title">{title}</h3>
      {sub}
    </>
  );
}

/** Relations grouped by name: "relation  a, b, c +n". */
function RelRow({ label, items, extra }: { label: string; items: { id: string; name: string; href: string }[]; extra?: ReactNode }) {
  return (
    <div className="xs kg-rel"><span className="muted">{label}</span>{' '}
      {items.map((x, i) => <span key={x.id}>{i ? ', ' : ''}<a href={x.href}>{x.name}</a></span>)}{extra}
    </div>
  );
}

function PlatformDetail({ d, relLabel, builtAt, geoDown, onExpand, onBack }: { d: PDetail; relLabel: (p: string, x?: boolean) => string; builtAt?: string; geoDown: boolean; onExpand: () => void; onBack?: () => void }) {
  const { t, num } = useI18n();
  const tx = useText();
  const n = d.node;
  const p = n.props ?? {};
  const byId = new Map(d.nodes.map((x) => [x.id, x]));
  const groups = new Map<string, { id: string; name: string; href: string }[]>();
  for (const e of d.edges) {
    const out = e.s === n.id;
    const k = `${out ? '' : '← '}${relLabel(e.p)}`;
    const o = out ? e.o : e.s;
    groups.set(k, [...(groups.get(k) ?? []), { id: o, name: tx.name(byId.get(o)?.label) || o, href: href('kg', o) }]);
  }
  const papers = d.edges.filter((e) => e.s === n.id && (e.p === 'cites' || e.p === 'describedIn')).map((e) => byId.get(e.o)).filter(Boolean) as PNode[];
  const isCard = /^gc:/.test(n.id);
  const example = tx.name(p.example as L | undefined);
  const outOf = (rel: string) => d.edges.filter((e) => e.s === n.id && e.p === rel).map((e) => tx.name(byId.get(e.o)?.label)).filter(Boolean);
  const source = isCard ? [t('kn.src.card'), ...outOf('providedBy'), ...outOf('licensedAs'), ...outOf('hostedOn').map((x) => t('kn.src.node', { node: x }))].join(' · ')
    : n.cls === 'CaseStudy' ? t('kn.src.case', { peer: String(p.peer ?? '') })
    : typeof p.candidate === 'string' ? t('kn.src.discovered', { peer: String(p.peer ?? '') })
    : n.id.startsWith('gis:') ? t('kn.src.gis')
    : n.cls === 'Concept' ? t('kn.src.concept')
    : n.cls === 'Goal' ? t('kn.src.goal')
    : n.cls === 'Publication' ? t('kn.src.paper') : t('kn.src.platform');
  return (
    <div className="stack-s small">
      <Head layer="platform" kind={t(`kg.cls.${n.cls}` as never)} color={colorOf({ layer: 'platform', kind: n.cls })} tags={[p.sdg && `SDG ${p.sdg}`]} title={tx.name(n.label)} onBack={onBack} />
      {n.text && <p>{tx.name(n.text)}</p>}
      {n.cls === 'Publication' && (
        <p className="xs">{[p.authors, p.year, p.venue].filter(Boolean).join(' · ')}{p.cited_by != null && <> · {t('kg.cited', { n: num(p.cited_by) })}</>}
          <br /><a href={n.url} target="_blank" rel="noopener noreferrer">doi:{p.doi}</a>{p.oa_url && <> · <a href={p.oa_url} target="_blank" rel="noopener noreferrer">{t('kg.oa')}</a></>}</p>
      )}
      {Array.isArray(p.steps) && p.steps.length > 0 && <div><b className="xs">{t('kg.steps')}</b><ol className="ans-list xs">{(p.steps as L[]).map((s, i) => <li key={i}>{tx.name(s)}</li>)}</ol></div>}
      {p.caveats && <div className="notice warn xs"><b>{t('kg.caveats')}:</b> {tx.name(p.caveats as L)}</div>}
      {typeof p.candidate === 'string' && (
        <div className="notice xs">
          <b>{p.candidate === 'candidate' ? t('kg.cand.ready') : p.candidate === 'needs-review' ? t('kg.cand.review') : t('kg.cand.paper')}</b> — {p.candidate === 'case-candidate' ? t('kg.cand.paperWhat') : t('kg.cand.what')}
          {Array.isArray(p.reasons) && p.reasons.length > 0 && <ul className="ans-list">{(p.reasons as string[]).map((r) => <li key={r}>{r}</li>)}</ul>}
          {Array.isArray(p.files) && p.files.length > 0 && <div className="muted">{(p.files as { name: string; size: number }[]).slice(0, 5).map((f) => `${f.name} (${(f.size / 1e6).toFixed(f.size > 1e8 ? 0 : 1)} MB)`).join(' · ')}</div>}
          {typeof p.oa_url === 'string' && <div><a href={p.oa_url} target="_blank" rel="noopener noreferrer">{t('kg.oa')}</a></div>}
        </div>
      )}
      {papers.length > 0 && <div><b className="xs">{t('kg.papers')}</b><ul className="ans-list xs">{papers.map((x) => <li key={x.id}><a href={x.url} target="_blank" rel="noopener noreferrer">{x.label.en}</a>{x.props?.year ? <span className="muted"> · {x.props.year}</span> : null}</li>)}</ul></div>}
      {Array.isArray(p.refs) && p.refs.length > 0 && <div><b className="xs">{t('kg.refs')}</b><ul className="ans-list xs">{(p.refs as { title: string; doi?: string; uri?: string }[]).map((r) => <li key={r.title}><a href={r.doi ? `https://doi.org/${r.doi}` : r.uri} target="_blank" rel="noopener noreferrer">{r.title}</a></li>)}</ul></div>}
      {Array.isArray(p.checks) && p.checks.length > 0 && <p className="xs"><b>{t('kg.checks')}:</b> <span className="mono">{(p.checks as string[]).join(', ')}</span></p>}
      <div className="geo-prov xs">
        <b>{t('kn.source')}</b>
        <div>{source}</div>
        <div className="muted">{t('kn.rebuilt', { time: tx.time(builtAt) })}</div>
      </div>
      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
        {example && <button className="btn pri sm geo-ask" onClick={() => { update({ pendingAsk: example }); go('workbench'); }}><Icon name="spark" size={12} />{t('kg.ask')}: {example}</button>}
        {isCard && <a className="btn ghost sm" href={href('card', n.id)}>{t('kg.openCard')} →</a>}
        <button className="btn ghost sm" onClick={onExpand}>{t('kg.expand')}</button>
      </div>
      <Across title={t('kn.where')}>
        {geoDown ? <p className="xs muted">{t('kn.acrossDown')}</p> : d.geo.length === 0 ? <p className="xs muted">{t('kn.noAcross.platform')}</p> : (
          <ul className="kn-across">{d.geo.map((b) => (
            <li key={b.geo.id}>
              <a href={href('kg', 'geo', b.geo.id)}><Glyph layer="geo" />{tx.geoLong(b.geo)}</a>
              <span className="xs muted"> {[t(`kn.rel.${b.rel}` as never), tx.kindName({ layer: 'geo', kind: b.geo.type }), (b.geo.path ?? []).filter((x) => x.type !== 'Region').map((x) => x.name).join(' › ')].filter(Boolean).join(' · ')}</span>
            </li>))}
          </ul>
        )}
      </Across>
      <div><b className="xs">{t('kg.links')}</b>
        {[...groups.entries()].map(([k, xs]) => <RelRow key={k} label={k} items={xs.slice(0, 14)} extra={xs.length > 14 && <span className="muted"> +{xs.length - 14}</span>} />)}
      </div>
    </div>
  );
}

function Across({ title, children }: { title: string; children: ReactNode }) {
  return <section className="kn-across-box"><b className="xs">{title}</b>{children}</section>;
}

function GeoDetail({ d, st, onExpand, onBack }: { d: GDetail; st: GeoStats | null; onExpand: () => void; onBack?: () => void }) {
  const { t, num } = useI18n();
  const tx = useText();
  const e = d.entity;
  const sid = e.provenance.source ?? '';
  const src = st?.sources.find((s) => s.id === sid);
  const facts: [string, string][] = [];
  if (e.population) facts.push([t('geo.population'), num(e.population)]);
  if (hasPoint(e)) facts.push([t('geo.coords'), `${e.lat!.toFixed(4)}, ${e.lon!.toFixed(4)}`]);
  if (e.feature_code) facts.push([t('geo.feature'), `${tx.fcName(e.feature_code, e.feature ?? '')} (${e.feature_code})`]);
  if (e.level != null && e.type === 'AdminRegion') facts.push([t('geo.level'), String(e.level)]);
  for (const [k, v] of Object.entries(e.properties)) if (!HIDDEN.has(k) && v !== '' && v != null && facts.length < 14) facts.push([tx.propName(k), typeof v === 'object' ? JSON.stringify(v).slice(0, 80) : String(v).slice(0, 160)]);
  const outBy = new Map<string, GeoE[]>();
  for (const o of d.out) outBy.set(o.relation, [...(outBy.get(o.relation) ?? []), o.entity]);
  const inBy = new Map<string, GeoE[]>();
  for (const o of d.in) inBy.set(o.relation, [...(inBy.get(o.relation) ?? []), o.entity]);
  const countIn = (r: string) => d.in_by.filter((x) => x.relation === r).reduce((a, x) => a + x.count, 0);
  const ask = MAPPED.has(e.type) ? (tx.zh ? `${e.names_zh?.[0] ?? e.name}各区的人口密度` : `Population density by district in ${e.name}`) : '';
  const title = e.type.startsWith('SDG_') ? String(e.properties.title ?? e.name) : tx.geoLong(e);
  const item = (x: GeoE) => ({ id: x.id, name: tx.geoLong(x), href: href('kg', 'geo', x.id) });
  // What the platform has here, by kind (data first), those naming the place itself before those naming a place inside it.
  const KINDS = ['Dataset', 'CaseStudy', 'Workflow', 'Method', 'Operator', 'Model'];
  const rank = (c: string) => (KINDS.indexOf(c) + 1 || 99);
  const byCls = [...d.platform.reduce((m, b) => m.set(b.node.cls, [...(m.get(b.node.cls) ?? []), b]), new Map<string, GDetail['platform']>()).entries()]
    .map(([c, bs]) => [c, [...bs].sort((a, b) => Number(!!a.via) - Number(!!b.via))] as const).sort((a, b) => rank(a[0]) - rank(b[0]));
  return (
    <div className="stack-s small">
      <Head layer="geo" kind={tx.kindName({ layer: 'geo', kind: e.type })} tags={[e.feature_code, e.code]} title={title} onBack={onBack}
        sub={<>
          {e.names_zh && e.names_zh.length > 0 && <p className="xs muted">{e.names_zh.join(' · ')}</p>}
          {e.path && e.path.length > 0 && <nav className="geo-path xs" aria-label={t('geo.path')}>{e.path.map((p, i) => <span key={p.id}>{i ? ' › ' : ''}<a href={href('kg', 'geo', p.id)}>{p.name}</a></span>)}</nav>}
        </>} />
      <Across title={t('kn.here')}>
        {d.platform.length === 0 ? <p className="xs muted">{t('kn.noAcross.geo')}</p> : byCls.map(([cls, bs]) => (
          <div key={cls} className="kn-here">
            <span className="xs muted"><span className="kg-dot" style={{ background: colorOf({ layer: 'platform', kind: cls }) }} />{t(`kg.cls.${cls}` as never)}</span>
            <ul className="kn-across">{bs.slice(0, 8).map((b) => (
              <li key={b.node.id}><a href={href('kg', b.node.id)}>{tx.name(b.node.label)}</a>{b.via && <span className="xs muted"> {t('kn.via', { name: b.via.name })}</span>}</li>
            ))}{bs.length > 8 && <li className="xs muted">{t('geo.more', { n: num(bs.length - 8) })}</li>}</ul>
          </div>
        ))}
      </Across>
      {facts.length > 0 && <dl className="geo-facts xs">{facts.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>}
      <div className="geo-prov xs">
        <b>{t('geo.provenance')}</b>
        <div>{src?.url ? <a href={src.url} target="_blank" rel="noopener noreferrer">{tx.srcName(sid, src.name)}</a> : tx.srcName(sid, src?.name ?? sid)}{e.provenance.source_tier ? ` · ${e.provenance.source_tier}` : ''}{e.provenance.origin ? ` · ${t(`geo.origin.${e.provenance.origin}` as never)}` : ''}</div>
        {e.provenance.license && <div className="muted">{t('geo.licence')}: {tx.srcLicence(sid, e.provenance.license)}</div>}
        {e.provenance.attribution && <div className="muted">{e.provenance.attribution}</div>}
        {e.provenance.retrieved && <div className="muted">{t('geo.retrieved', { d: e.provenance.retrieved })}{st ? ` · ${t('kn.dataset', { v: st.dataset_version })}` : ''}</div>}
      </div>
      <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
        {ask && <button className="btn pri sm geo-ask" onClick={() => { update({ pendingAsk: ask }); go('workbench'); }}><Icon name="spark" size={12} />{t('kg.ask')}: {ask}</button>}
        <button className="btn ghost sm" onClick={onExpand}>{t('kg.expand')}</button>
      </div>
      <div>
        <b className="xs">{t('kg.links')}</b>
        {[...outBy.entries()].map(([r, xs]) => <RelRow key={`o-${r}`} label={tx.geoRel(r)} items={xs.map(item)} />)}
        {[...inBy.entries()].map(([r, xs]) => {
          const n = countIn(r);
          return <RelRow key={`i-${r}`} label={`← ${tx.geoRel(r)}${n > xs.length ? ` (${num(n)})` : ''}`} items={xs.slice(0, 24).map(item)}
            extra={n > Math.min(24, xs.length) && <span className="muted"> {t('geo.more', { n: num(n - Math.min(24, xs.length)) })}</span>} />;
        })}
        {!d.out.length && !d.in.length && <p className="xs muted">{t('geo.noLinks')}</p>}
      </div>
    </div>
  );
}

/** Nothing selected: what each layer holds, and examples. */
function Start({ layers, onExample }: { layers: Layers | null; onExample: (q: string) => void }) {
  const { t, num } = useI18n();
  const tx = useText();
  const st = layers?.geo.stats;
  const classes = Object.entries(layers?.platform.classes ?? {}).sort((a, b) => b[1] - a[1]);
  const max = Math.max(1, ...(st?.types.map((x) => x.entities) ?? [1]));
  return (
    <div className="stack-s small kn-start">
      <p>{t('kn.intro')}</p>
      <section>
        <h4>{t('kn.platform')}</h4>
        <p className="xs muted">{t('kn.platform.about')}</p>
        <ul className="kn-classes xs">{classes.map(([c, n]) => <li key={c}><span className="kg-dot" style={{ background: colorOf({ layer: 'platform', kind: c }) }} />{t(`kg.cls.${c}` as never)}<span className="muted num">{num(n)}</span></li>)}</ul>
      </section>
      <section>
        <h4><Glyph layer="geo" />{t('kn.geo')}</h4>
        <p className="xs muted">{t('kn.geo.about')}</p>
        {st ? <>
          <table className="geo-bars xs"><tbody>{st.types.slice(0, 10).map((x) => (
            <tr key={x.type}><th scope="row">{tx.kindName({ layer: 'geo', kind: x.type })}</th><td><span className="geo-bar" style={{ width: `${Math.max(0.6, (x.entities / max) * 100)}%` }} /></td><td className="num">{num(x.entities)}</td></tr>
          ))}</tbody></table>
          <details className="xs">
            <summary>{t('geo.sources')} ({st.sources.length})</summary>
            <ul className="kn-sources">{st.sources.map((s) => (
              <li key={s.id}>{s.url ? <a href={s.url} target="_blank" rel="noopener noreferrer">{tx.srcName(s.id, s.name)}</a> : tx.srcName(s.id, s.name)} <span className="muted">· {num(s.entities)} · {tx.srcLicence(s.id, s.license)}{s.tier ? ` · ${s.tier}` : ''}</span></li>
            ))}</ul>
            <p className="muted">{t('geo.version', { v: st.dataset_version, at: stamp(st.built_at) })}</p>
          </details>
        </> : <p className="xs muted">{layers ? t('kn.geo.unavailable') : t('geo.loading')}</p>}
      </section>
      <section>
        <h4>{t('geo.try')}</h4>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>{EXAMPLES.map(([x, l]) => <button key={x} className="chip" type="button" onClick={() => onExample(x)}><Glyph layer={l} />{x}</button>)}</div>
      </section>
    </div>
  );
}
