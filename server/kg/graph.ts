/**
 * GeoKG: a knowledge graph over everything the platform knows, typed by the ontology (ontology.ts).
 *
 * Built from the GeoCards (data, operators, models, workflows), the concepts and their broader/related links, the
 * planner's task templates, the case studies peers publish with their papers (GGPGNode `catalog.knowledge`) and the
 * curated GIS knowledge base (gis.ts). Rebuilt when cards, concepts or peer knowledge change.
 *
 * Retrieval (graph RAG): words of the question pick seed nodes (labels, keywords, text; English words and Chinese
 * bigrams), then activation spreads two hops along the relations, weighted by relation and damped at hubs. The result
 * is a small subgraph and context lines (case study → method → data → paper, principles, pitfalls) that chat answers,
 * searches and the planner's prompts are grounded in.
 */
import { casesVersion, publicCases } from '../casestudy.ts';
import type { GeoCard } from '../../shared/schema/index.ts';
import { allCards, allConcepts, privateOwner, guestOf, communityOf } from '../store.ts';
import { GOALS } from '../planner/taskparse.ts';
import { knowledgeVersion, peerKnowledge, type PeerCandidate, type PeerCase } from '../peers.ts';
import { CLASSES, RELATIONS, type KgClass, type Relation } from './ontology.ts';
import { GIS } from './gis.ts';

type L = { en: string; 'zh-CN'?: string };
export interface KgNode { id: string; cls: KgClass; label: L; text?: L; keywords?: string[]; url?: string; props?: Record<string, unknown> }
export interface KgEdge { s: string; p: Relation; o: string }
export interface Graph { nodes: Map<string, KgNode>; edges: KgEdge[]; out: Map<string, KgEdge[]>; inn: Map<string, KgEdge[]>; builtAt: string; key: string }

const SDG: Record<string, L> = {
  '9.1.1': { en: 'SDG 9.1.1 — rural population within 2 km of an all-season road', 'zh-CN': 'SDG 9.1.1 — 居住在全天候道路 2 公里内的农村人口比例' },
  '11.2.1': { en: 'SDG 11.2.1 — population with convenient access to public transport', 'zh-CN': 'SDG 11.2.1 — 便利获得公共交通的人口比例' },
  '1.5': { en: 'SDG target 1.5 — resilience of the poor to climate-related extremes and disasters', 'zh-CN': 'SDG 目标 1.5 — 增强穷人抵御气候极端事件与灾害的能力' },
  '3.8': { en: 'SDG target 3.8 — universal health coverage', 'zh-CN': 'SDG 目标 3.8 — 全民健康覆盖' },
  '1.2': { en: 'SDG target 1.2 — halve poverty in all its dimensions', 'zh-CN': 'SDG 目标 1.2 — 各种形式的贫困人口减半' },
  '15.1': { en: 'SDG target 15.1 — conserve and restore terrestrial ecosystems', 'zh-CN': 'SDG 目标 15.1 — 养护与恢复陆地生态系统' },
};
/** A discovery theme's concept: the first of these the platform knows. */
const THEME_CONCEPT: Record<string, string[]> = {
  accessibility: ['accessibility.population_coverage'], health: ['accessibility.spatial_access', 'accessibility.population_coverage'], flood: ['flood.exposure'],
  poverty: ['economy.relative_wealth', 'economy.poverty_rate'], population: ['population.count'], urban: ['urban.population_share', 'urban.population_share_grid'],
  landcover: ['landcover.class'], forest: ['landcover.forest_loss'], air: ['air.pm25', 'air.quality'], lights: ['nightlights.radiance', 'economy.gdp'],
  buildings: ['building.footprint'], roads: ['transport.road'], water: ['water.surface'], cropland: ['agriculture', 'landcover.class'], soil: ['soil.property'],
  heat: ['climate.temperature'], drought: ['climate.precipitation'], energy: ['energy'],
};
const CARD_CLASS: Record<string, KgClass> = { data: 'Dataset', operator: 'Operator', model: 'Model', workflow: 'Workflow', skill: 'Skill', agent: 'Skill', knowledge: 'Knowledge' };
// The graph is shared by everyone: cards private to someone's local workspace are never in it.
const visible = (c: GeoCard) => (c.status === 'public' || c.source === 'local') && !privateOwner(c) && !guestOf(c) && (communityOf(c)?.state ?? 'public') === 'public';
const doiOf = (uri?: string) => uri?.match(/10\.\d{4,9}\/[^\s"<>]+/)?.[0]?.replace(/[.)]+$/, '');
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60);

let cache: Graph | null = null;

/**
 * The graph is rebuilt whenever what it is built from changes, so the knowledge base and the graph never drift apart:
 * a card added, removed, re-versioned, edited or reviewed (its status decides whether it is in the graph at all), a
 * concept added or relabelled, or a peer publishing new knowledge. Counting cards alone missed every change in place.
 */
function cacheKey(): string {
  let h = 0;
  const mix = (t: string) => { for (let i = 0; i < t.length; i++) h = (Math.imul(h, 31) + t.charCodeAt(i)) | 0; };
  const cards = allCards();
  for (const c of cards) mix(`${c.id}@${c.version}:${c.status}:${c.discoverable.name.en}:${c.discoverable.summary.en.length}:${c.discoverable.concepts.join(',')}|`);
  const concepts = allConcepts();
  for (const c of concepts) mix(`${c.id}:${c.label.en}:${c.broader.join(',')}:${c.related.join(',')}|`);
  mix(casesVersion());
  return `${cards.length}:${concepts.length}:${knowledgeVersion}:${h}`;
}

export function graph(): Graph {
  const key = cacheKey();
  if (cache?.key === key) return cache;
  cache = build(key);
  return cache;
}

function build(key: string): Graph {
  const nodes = new Map<string, KgNode>();
  const edges: KgEdge[] = [];
  const seen = new Set<string>();
  const add = (n: KgNode) => { if (!nodes.has(n.id)) nodes.set(n.id, n); return n.id; };
  const link = (s: string, p: Relation, o: string) => {
    if (s === o) return;
    const k = `${s}|${p}|${o}`;
    if (seen.has(k)) return;
    seen.add(k);
    edges.push({ s, p, o });
  };
  const concept = (id: string) => `concept:${id}`;
  const paper = (doi: string, title?: string) => add({ id: `doi:${doi.toLowerCase()}`, cls: 'Publication', label: { en: title ?? doi }, url: `https://doi.org/${doi}`, props: { doi } });

  // Concepts.
  for (const c of allConcepts()) {
    add({ id: concept(c.id), cls: 'Concept', label: { en: c.label.en, 'zh-CN': c.label['zh-CN'] }, keywords: [c.id.replace(/[._]/g, ' ')], props: { concept: c.id } });
  }
  for (const c of allConcepts()) {
    for (const b of c.broader) if (nodes.has(concept(b))) link(concept(c.id), 'broader', concept(b));
    for (const r of c.related) if (nodes.has(concept(r))) link(concept(c.id), 'related', concept(r));
  }
  const conceptRef = (id?: string) => (id && id !== '*' && nodes.has(concept(id)) ? concept(id) : undefined);

  // Papers peers publish (titles, citation counts), so cards citing a DOI link to a titled node.
  for (const k of peerKnowledge.values()) {
    for (const p of k.papers) {
      const id = paper(p.doi, p.title);
      const n = nodes.get(id)!;
      n.label = { en: p.title ?? p.doi };
      n.text = { en: [p.authors, p.year, p.venue].filter(Boolean).join(' · ') };
      n.props = { ...n.props, authors: p.authors, year: p.year, venue: p.venue, cited_by: p.cited_by, oa_url: p.oa_url };
    }
  }

  // GeoCards.
  for (const c of allCards().filter(visible)) {
    const cls = CARD_CLASS[c.type] ?? 'Dataset';
    add({ id: c.id, cls, label: { en: c.discoverable.name.en, 'zh-CN': c.discoverable.name['zh-CN'] }, text: { en: c.discoverable.summary.en, 'zh-CN': c.discoverable.summary['zh-CN'] },
      keywords: c.discoverable.keywords.slice(0, 16), props: { type: c.type, provider: c.discoverable.provider.name, license: c.discoverable.license, platformScore: c.evaluation.platformScore } });
    const outs = c.invocable?.outputs.map((o) => o.semantic) ?? [];
    for (const s of new Set([...outs, ...c.discoverable.concepts])) {
      const ref = conceptRef(s);
      if (ref) link(c.id, cls === 'Dataset' ? 'measures' : 'produces', ref);
    }
    if (cls !== 'Dataset') for (const i of c.invocable?.inputs ?? []) { const ref = conceptRef(i.semantic); if (ref) link(c.id, 'consumes', ref); }
    const prov = c.discoverable.provider;
    link(c.id, 'providedBy', add({ id: `provider:${slug(prov.id || prov.name)}`, cls: 'Provider', label: { en: prov.name } }));
    if (c.discoverable.license) link(c.id, 'licensedAs', add({ id: `license:${slug(c.discoverable.license)}`, cls: 'License', label: { en: c.discoverable.license } }));
    const node = c.invocable?.binding.uri.match(/^geomcp:\/\/([^/]+)\//)?.[1];
    if (node) link(c.id, 'hostedOn', add({ id: `node:${node}`, cls: 'Node', label: { en: node } }));
    for (const r of c.verifiable?.reports ?? []) {
      const d = doiOf(r.uri);
      if (d) link(c.id, cls === 'Dataset' ? 'describedIn' : 'cites', paper(d, r.title));
    }
  }

  // Task templates the planner recognises.
  for (const [id, g] of Object.entries(GOALS)) {
    const sem = g.outputs[0]?.semantic;
    const ref = conceptRef(sem);
    if (!ref) continue;
    add({ id: `goal:${id}`, cls: 'Goal', label: { en: g.label.en, 'zh-CN': g.label['zh-CN'] }, text: { en: g.acceptance.map((a) => a.text.en).join('; '), 'zh-CN': g.acceptance.map((a) => a.text['zh-CN'] ?? a.text.en).join('；') }, props: { goal: id } });
    link(`goal:${id}`, 'produces', ref);
  }

  // Case studies from published papers.
  for (const [peer, k] of peerKnowledge) {
    for (const [card, d] of Object.entries(k.data_papers)) if (nodes.has(card)) link(card, 'describedIn', paper(d));
    for (const cs of k.cases) addCase(cs, peer);
  }
  // Case studies published here from accepted runs, once approved (server/casestudy.ts).
  for (const cs of publicCases()) addCase(cs, 'local');
  function addCase(cs: PeerCase, peer: string) {
    const id = add({ id: `case:${cs.id}`, cls: 'CaseStudy', label: cs.name as L, text: cs.summary as L,
      keywords: [cs.example?.en, cs.example?.['zh-CN'], cs.sdg ? `sdg ${cs.sdg}` : undefined].filter(Boolean) as string[],
      props: { peer, steps: cs.steps, caveats: cs.caveats, example: cs.example, reports: cs.reports, sdg: cs.sdg, goal: cs.goal } });
    const ref = conceptRef(cs.concept);
    if (ref) link(id, 'answers', ref);
    // Findable by what it answers: the concept and its related concepts ("hospital", "travel time to healthcare").
    const kc = allConcepts().find((c) => c.id === cs.concept);
    const n = nodes.get(id)!;
    for (const c of [kc, ...(kc?.related ?? []).map((r) => allConcepts().find((x) => x.id === r))]) if (c) n.keywords!.push(c.label.en, ...(c.label['zh-CN'] ? [c.label['zh-CN']] : []));
    for (const d of cs.data) if (nodes.has(d)) link(id, 'uses', d);
    for (const o of cs.operators) if (nodes.has(o)) link(id, 'implementedBy', o);
    for (const d of cs.papers) link(id, 'cites', paper(d));
    if (cs.sdg && SDG[cs.sdg]) link(id, 'informs', add({ id: `sdg:${cs.sdg}`, cls: 'Indicator', label: SDG[cs.sdg] }));
    if (cs.goal && nodes.has(`goal:${cs.goal}`)) link(`goal:${cs.goal}`, 'produces', ref ?? id);
  }

  // Discovered, not reviewed: open datasets documented by a paper, and papers to build case studies from. They are
  // findable (so a search shows what could be added), but never planned with: no card, no binding.
  for (const [peer, k] of peerKnowledge) {
    for (const c of k.candidates?.datasets ?? []) addCandidate(c, peer, 'Candidate');
    for (const c of k.candidates?.papers ?? []) addCandidate(c, peer, 'Publication');
  }
  function addCandidate(c: PeerCandidate, peer: string, cls: 'Candidate' | 'Publication') {
    const doi = c.doi.toLowerCase();
    const id = cls === 'Publication' ? `doi:${doi}` : `cand:${doi}`;
    if (cls === 'Publication' && nodes.has(id)) return; // already cited by a case or a card
    add({ id, cls, label: { en: c.title }, url: c.url, keywords: [c.theme, ...(c.keywords ?? []).slice(0, 8)],
      text: { en: cls === 'Candidate'
        ? [c.creators, c.published, c.licence ?? 'licence unknown', c.size_gb != null ? `${c.size_gb} GB` : '', (c.files ?? []).slice(0, 3).map((f) => f.name).join(', ')].filter(Boolean).join(' · ')
        : [c.authors, c.year, c.venue, c.cited_by != null ? `cited ${c.cited_by}×` : ''].filter(Boolean).join(' · ') },
      props: { peer, doi: c.doi, candidate: c.status, reasons: c.reasons, theme: c.theme, licence: c.licence, files: c.files, size_gb: c.size_gb,
        year: c.year, venue: c.venue, authors: c.authors, cited_by: c.cited_by, oa_url: c.oa_url, first_seen: c.first_seen } });
    for (const d of c.papers ?? []) link(id, 'describedIn', paper(d));
    const ref = (THEME_CONCEPT[c.theme] ?? []).map(conceptRef).find(Boolean);
    if (ref) link(id, 'suggestsFor', ref);
  }

  // Curated GIS knowledge: methods, principles, pitfalls.
  const checkers = new Map<string, string[]>(); // check name → operator cards reporting or declaring it
  for (const c of allCards().filter((x) => visible(x) && x.type === 'operator')) {
    const names = [...(c.composable?.preconditions ?? []), ...(c.composable?.postconditions ?? []), ...(c.verifiable?.qualityCriteria ?? [])].map((q) => q.check).filter(Boolean) as string[];
    for (const n of names) checkers.set(n, [...(checkers.get(n) ?? []), c.id]);
  }
  for (const g of GIS) {
    const id = add({ id: `gis:${g.id}`, cls: g.cls, label: g.label, text: g.text, keywords: g.keywords, props: { checks: g.checks, refs: g.refs } });
    for (const a of g.about ?? []) { const ref = conceptRef(a); if (ref) link(id, 'about', ref); }
    for (const o of g.operators ?? []) if (nodes.has(o)) {
      if (g.cls === 'Method') { link(id, 'implementedBy', o); link(o, 'appliesMethod', id); } else link(id, 'guards', o);
    }
    for (const ch of g.checks ?? []) for (const o of (checkers.get(ch) ?? []).slice(0, 12)) link(id, 'guards', o);
    for (const r of g.refs ?? []) if (r.doi) link(id, 'cites', paper(r.doi, r.title));
  }
  // A case study applies the methods its operators implement.
  for (const e of [...edges]) {
    if (e.p !== 'implementedBy' || !e.s.startsWith('case:')) continue;
    for (const m of edges.filter((x) => x.p === 'appliesMethod' && x.s === e.o)) link(e.s, 'appliesMethod', m.o);
  }

  const out = new Map<string, KgEdge[]>();
  const inn = new Map<string, KgEdge[]>();
  for (const e of edges) {
    if (!nodes.has(e.s) || !nodes.has(e.o)) continue;
    (out.get(e.s) ?? out.set(e.s, []).get(e.s)!).push(e);
    (inn.get(e.o) ?? inn.set(e.o, []).get(e.o)!).push(e);
  }
  index = null;
  return { nodes, edges: edges.filter((e) => nodes.has(e.s) && nodes.has(e.o)), out, inn, builtAt: new Date().toISOString(), key };
}

// ── Lexical index (BM25-like over label, keywords and text) ─────────────────────────────────
const STOP = new Set(['the', 'of', 'in', 'and', 'for', 'to', 'by', 'with', 'what', 'how', 'many', 'are', 'is', 'show', 'me', 'a', 'an', 'on', 'at', 'per', 'from', 'which', 'where', 'do', 'does', 'can', 'i', 'you', 'it', 'this', 'that', 'be', 'as', 'or', 'each', 'all', 'my', 'we', 'about', 'there', 'any', 'some', 'into', 'than', 'its', 'their', 'not', 'one', 'use', 'used', 'using', 'data', 'map', 'measure', 'compute', 'calculate', 'get', 'find', 'should', 'would', 'could', 'need', 'want', 'way', 'best', 'good']);
/** Generic zone and place words: every case study is "by district", so they say nothing about which method is meant. */
const ZONE_WORDS = new Set(['district', 'districts', 'county', 'counties', 'sub-county', 'province', 'provinces', 'state', 'states', 'region', 'regions', 'zone', 'zones',
  'ward', 'wards', 'city', 'cities', 'country', 'countries', 'municipality', 'prefecture', 'commune', 'village', 'villages', 'admin', 'level', 'unit', 'units']);
/** A Chinese bigram spanning a function character ("区在", "在哪") matches text by accident. */
const CJK_FUNCTION = /[的在是哪里么吗呢了和与及或把被从按我你他它这那有怎样如何请给个各些]/;
export function terms(text: string): string[] {
  const lower = text.toLowerCase();
  const latin = (lower.match(/[a-z0-9][a-z0-9.'-]*[a-z0-9]|[a-z0-9]/g) ?? []).map((w) => w.replace(/'s$/, '')).filter((w) => w.length > 1 && !STOP.has(w) && !ZONE_WORDS.has(w));
  const stem = (w: string) => (w.length > 4 && w.endsWith('ies') ? w.slice(0, -3) + 'y' : w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
  const cjk = (lower.match(/[一-鿿]+/g) ?? []).flatMap((s) => (s.length <= 2 ? [s] : Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2))))
    .filter((b) => !CJK_FUNCTION.test(b));
  // "travel-time", "all-season": the parts count as words too.
  const parts = latin.filter((w) => w.includes('-')).flatMap((w) => w.split('-').filter((x) => x.length > 1 && !STOP.has(x)));
  return [...latin.map(stem), ...parts.map(stem), ...cjk];
}
let index: { g: Graph; df: Map<string, number>; docs: Map<string, Map<string, number>>; len: Map<string, number>; avg: number } | null = null;
function lexical(g: Graph) {
  if (index?.g === g) return index;
  const df = new Map<string, number>();
  const docs = new Map<string, Map<string, number>>();
  const len = new Map<string, number>();
  for (const n of g.nodes.values()) {
    const tf = new Map<string, number>();
    const put = (s: string | undefined, w: number) => { for (const x of terms(s ?? '')) tf.set(x, (tf.get(x) ?? 0) + w); };
    put(n.label.en, 3); put(n.label['zh-CN'], 3);
    for (const k of n.keywords ?? []) put(k, 2);
    put(n.text?.en?.slice(0, 400), 1); put(n.text?.['zh-CN']?.slice(0, 200), 1);
    docs.set(n.id, tf);
    len.set(n.id, [...tf.values()].reduce((a, b) => a + b, 0));
    for (const x of tf.keys()) df.set(x, (df.get(x) ?? 0) + 1);
  }
  const avg = [...len.values()].reduce((a, b) => a + b, 0) / Math.max(1, len.size);
  index = { g, df, docs, len, avg };
  return index;
}

export interface KgHit { node: KgNode; score: number; seed: boolean; via?: { p: Relation; from: string } }
export interface KgResult { hits: KgHit[]; edges: KgEdge[]; context: string[]; cases: KgNode[]; knowledge: KgNode[]; discovered: KgNode[] }

/** Classes retrieval may return (providers, licences and nodes are kept out of answers). */
const ANSWERABLE: KgClass[] = ['CaseStudy', 'Method', 'Principle', 'Pitfall', 'Publication', 'Concept', 'Dataset', 'Operator', 'Model', 'Workflow', 'Goal', 'Indicator', 'Knowledge', 'Skill', 'Candidate'];

/** Graph retrieval for a question: seeds by words, spread along relations; the best nodes, their subgraph and RAG lines. */
export function retrieve(q: string, opts: { limit?: number; classes?: KgClass[]; zh?: boolean } = {}): KgResult {
  const g = graph();
  const ix = lexical(g);
  const qt = [...new Set(terms(q))];
  const N = g.nodes.size;
  const lowerQ = q.toLowerCase();
  const raw = new Map<string, number>();
  if (qt.length) {
    for (const [id, tf] of ix.docs) {
      let s = 0;
      let matched = 0;
      for (const x of qt) {
        const f = tf.get(x);
        if (!f) continue;
        matched++;
        const idf = Math.log(1 + (N - (ix.df.get(x) ?? 0) + 0.5) / ((ix.df.get(x) ?? 0) + 0.5));
        s += idf * (f * 2.2) / (f + 1.2 * (0.25 + 0.75 * (ix.len.get(id)! / ix.avg)));
      }
      if (!s) continue;
      // Coordination: a node that matches more of the question's words ranks above one that shares a single rare word.
      if (qt.length > 1) s *= 0.4 + 0.6 * (matched / qt.length);
      const n = g.nodes.get(id)!;
      // A label named in full ("rural access index", "两步移动搜索法") is a strong signal.
      const full = [n.label.en, n.label['zh-CN']].some((l) => l && l.length >= 4 && lowerQ.includes(l.toLowerCase().replace(/\s*\(.*\)$/, '')));
      if (full) s *= 1.8;
      // Knowledge is what retrieval is for: case studies, methods and pitfalls rank above single cards with the same words.
      if (['CaseStudy', 'Method', 'Principle', 'Pitfall'].includes(n.cls)) s *= 1.25;
      raw.set(id, s);
    }
  }
  const seeds = [...raw.entries()].sort((a, b) => b[1] - a[1]).slice(0, 12);
  const top = seeds[0]?.[1] ?? 0;
  const act = new Map<string, { score: number; seed: boolean; via?: { p: Relation; from: string } }>();
  for (const [id, s] of seeds) if (s >= top * 0.25) act.set(id, { score: s / top, seed: true });
  // Spread two hops; hubs (a concept with 200 data cards) pass on little to each neighbour.
  let frontier = [...act.entries()].map(([id, a]) => ({ id, a: a.score }));
  for (let hop = 0; hop < 2; hop++) {
    const next: { id: string; a: number }[] = [];
    for (const { id, a } of frontier) {
      const nb = [...(g.out.get(id) ?? []).map((e) => ({ e, to: e.o })), ...(g.inn.get(id) ?? []).map((e) => ({ e, to: e.s }))];
      const damp = 1 / Math.sqrt(Math.max(1, nb.length));
      for (const { e, to } of nb) {
        const v = a * RELATIONS[e.p].w * 0.6 * Math.max(damp, 0.08);
        if (v < 0.02) continue;
        const cur = act.get(to);
        if (!cur) { act.set(to, { score: v, seed: false, via: { p: e.p, from: id } }); next.push({ id: to, a: v }); }
        else if (!cur.seed && v > cur.score) { cur.score = v; cur.via = { p: e.p, from: id }; }
        else if (cur) cur.score += v * 0.25;
      }
    }
    frontier = next;
  }
  const allowed = opts.classes ?? ANSWERABLE;
  const hits = [...act.entries()]
    .map(([id, a]) => ({ node: g.nodes.get(id)!, score: Math.round(a.score * 1000) / 1000, seed: a.seed, via: a.via }))
    .filter((h) => h.node && allowed.includes(h.node.cls))
    .sort((a, b) => b.score - a.score)
    .slice(0, opts.limit ?? 24);
  const ids = new Set(hits.map((h) => h.node.id));
  const edges = g.edges.filter((e) => ids.has(e.s) && ids.has(e.o));
  // Only knowledge close to the best match goes into answers: one shared word ("degrees") is not relevance.
  const best = hits[0]?.score ?? 0;
  const cases = hits.filter((h) => h.node.cls === 'CaseStudy' && h.score >= Math.max(0.3, best * 0.55)).map((h) => h.node).slice(0, 2);
  const knowledge = hits.filter((h) => ['Method', 'Principle', 'Pitfall'].includes(h.node.cls) && h.score >= Math.max(0.3, best * 0.5)).map((h) => h.node).slice(0, 4);
  // A method asked about directly: the published case study that applies it shows how it is run (and can be run).
  if (!cases.length && knowledge[0]?.cls === 'Method') {
    const users = (g.inn.get(knowledge[0].id) ?? []).filter((e) => e.p === 'appliesMethod' && e.s.startsWith('case:')).map((e) => g.nodes.get(e.s)!).filter(Boolean);
    const best = users.sort((a, b) => (act.get(b.id)?.score ?? 0) - (act.get(a.id)?.score ?? 0))[0];
    if (best) cases.push(best);
  }
  // Open data a peer found but nobody has reviewed yet: named as such, never used to plan or cited as a source.
  const discovered = hits.filter((h) => h.node.cls === 'Candidate' && h.seed && h.score >= Math.max(0.35, best * 0.5))
    .sort((a, b) => Number(b.node.props?.candidate === 'candidate') - Number(a.node.props?.candidate === 'candidate') || b.score - a.score).map((h) => h.node).slice(0, 3);
  return { hits, edges, context: contextLines(cases, knowledge, !!opts.zh), cases, knowledge, discovered };
}

const pick = (l: L | undefined, zh: boolean) => (l ? (zh ? l['zh-CN'] ?? l.en : l.en) : '');
function cite(id: string): string {
  const n = graph().nodes.get(id);
  if (!n) return id;
  const p = n.props ?? {};
  const authors = String(p.authors ?? '').split(',')[0]?.trim();
  return `${authors ? `${authors}${String(p.authors).includes(',') ? ' et al.' : ''} ` : ''}${p.year ? `(${p.year}) ` : ''}${n.label.en}${p.venue ? `, ${p.venue}` : ''} — doi:${p.doi}`;
}
const linked = (id: string, p: Relation) => (graph().out.get(id) ?? []).filter((e) => e.p === p).map((e) => e.o);
/** The papers a node cites. */
export const kgCites = (id: string): KgNode[] => linked(id, 'cites').map((x) => graph().nodes.get(x)!).filter(Boolean);

/** RAG lines: each case study with its method steps, data, operators and papers; then principles and pitfalls. */
export function contextLines(cases: KgNode[], knowledge: KgNode[], zh: boolean): string[] {
  const g = graph();
  const name = (id: string) => pick(g.nodes.get(id)?.label, zh) || id;
  const lines: string[] = [];
  for (const c of cases) {
    const steps = ((c.props?.steps as L[] | undefined) ?? []).map((s, i) => `${i + 1}. ${pick(s, zh)}`).join(' ');
    const data = linked(c.id, 'uses').map(name).join('; ');
    const ops = linked(c.id, 'implementedBy').map(name).join('; ');
    const papers = linked(c.id, 'cites').map(cite).join('; ');
    const caveat = pick(c.props?.caveats as L | undefined, zh);
    lines.push(zh
      ? `案例研究「${pick(c.label, zh)}」：${pick(c.text, zh)} 步骤：${steps}${data ? ` 数据：${data}。` : ''}${ops ? ` 算子：${ops}。` : ''}${papers ? ` 文献：${papers}。` : ''}${caveat ? ` 注意：${caveat}` : ''}`
      : `Case study "${pick(c.label, zh)}": ${pick(c.text, zh)} Steps: ${steps}${data ? ` Data: ${data}.` : ''}${ops ? ` Operators: ${ops}.` : ''}${papers ? ` Papers: ${papers}.` : ''}${caveat ? ` Caveat: ${caveat}` : ''}`);
  }
  for (const k of knowledge) {
    const refs = linked(k.id, 'cites').map(cite).slice(0, 2).join('; ');
    const kind = zh ? ({ Method: '方法', Principle: '原则', Pitfall: '误区' } as Record<string, string>)[k.cls] : k.cls;
    lines.push(`${kind} — ${pick(k.label, zh)}: ${pick(k.text, zh)}${refs ? ` (${refs})` : ''}`);
  }
  return lines;
}

/** The case study whose question a goal or concept answers (cited on plans). */
export function caseFor(concept?: string, goal?: string): KgNode | undefined {
  const g = graph();
  for (const n of g.nodes.values()) {
    if (n.cls !== 'CaseStudy') continue;
    if ((goal && n.props?.goal === goal) || (concept && linked(n.id, 'answers').includes(`concept:${concept}`))) return n;
  }
  return undefined;
}

/** A plan's method citation: the case study, its papers (with links) and caveats. */
export function methodFor(concept?: string, goal?: string) {
  const c = caseFor(concept, goal);
  if (!c) return undefined;
  const g = graph();
  return {
    case: c.id, name: c.label, summary: c.text, caveats: c.props?.caveats as L | undefined,
    papers: linked(c.id, 'cites').map((id) => { const p = g.nodes.get(id)!; return { doi: String(p.props?.doi), title: p.label.en, authors: p.props?.authors as string | undefined, year: p.props?.year as number | undefined, venue: p.props?.venue as string | undefined, url: p.url, cited_by: p.props?.cited_by as number | undefined }; }),
    methods: linked(c.id, 'appliesMethod').map((id) => ({ id, name: g.nodes.get(id)?.label })),
  };
}

/** One node with its neighbours (both directions), for the KG page. */
export function neighbourhood(id: string, limit = 60) {
  const g = graph();
  const n = g.nodes.get(id);
  if (!n) return null;
  const es = [...(g.out.get(id) ?? []), ...(g.inn.get(id) ?? [])].slice(0, limit);
  const ids = new Set([id, ...es.map((e) => e.s), ...es.map((e) => e.o)]);
  return { node: n, nodes: [...ids].map((x) => g.nodes.get(x)!).filter(Boolean), edges: es };
}

/** Summary counts per class and relation. */
export function stats() {
  const g = graph();
  const classes: Record<string, number> = {};
  for (const n of g.nodes.values()) classes[n.cls] = (classes[n.cls] ?? 0) + 1;
  const relations: Record<string, number> = {};
  for (const e of g.edges) relations[e.p] = (relations[e.p] ?? 0) + 1;
  return { nodes: g.nodes.size, edges: g.edges.length, classes, relations, builtAt: g.builtAt, classLabels: Object.fromEntries(Object.entries(CLASSES).map(([k, v]) => [k, v.label])) };
}

/** A view of the graph for drawing: the knowledge core (case studies, methods, principles, pitfalls, papers, SDGs,
 * the concepts and cards they touch), or the subgraph of a search. */
export function overview(classes?: KgClass[], limit = 400) {
  const g = graph();
  const core: KgClass[] = classes ?? ['CaseStudy', 'Method', 'Principle', 'Pitfall', 'Publication', 'Indicator'];
  // Discovered papers and datasets stay out of the overview (they are many and unreviewed); a search shows them.
  const ids = new Set([...g.nodes.values()].filter((n) => core.includes(n.cls) && (classes || !n.props?.candidate)).map((n) => n.id));
  if (!classes) for (const id of [...ids]) for (const e of [...(g.out.get(id) ?? [])]) if (['answers', 'uses', 'implementedBy', 'about'].includes(e.p)) ids.add(e.o);
  const nodes = [...ids].slice(0, limit).map((id) => g.nodes.get(id)!).filter(Boolean);
  const keep = new Set(nodes.map((n) => n.id));
  return { nodes, edges: g.edges.filter((e) => keep.has(e.s) && keep.has(e.o)) };
}
