/** The sources the platform's one search asks (server/search/index.ts). Importing this file registers them. */
import type { GeoCard } from '../../shared/schema/index.ts';
import { canSee } from '../store.ts';
import { searchCards } from '../retrieval.ts';
import { retrieve } from '../kg/graph.ts';
import { geoKg, type GeoEntity } from '../kg/geokg.ts';
import { findPlaces } from '../peers.ts';
import { findResources } from '../resources.ts';
import { registerProvider, type Hit, type SearchCtx } from './index.ts';

const isZh = (c: SearchCtx) => !!c.lang?.startsWith('zh') || /[一-鿿]/.test(c.q);
const meets = (a: number[], b: number[]) => a[0] <= b[2] && b[0] <= a[2] && a[1] <= b[3] && b[1] <= a[3];
const CARD_CLASSES = ['Dataset', 'Operator', 'Model', 'Workflow', 'Skill', 'Knowledge'];
/** GeoKG entity types that are somewhere; the others (SDG goals, satellites, hazard types …) are reference knowledge. */
const SOMEWHERE = new Set(['Place', 'AdminRegion', 'Country', 'Region']);

export function cardHit(c: GeoCard, zh: boolean, score = 1, via?: string[]): Hit {
  const coverage = (zh ? c.discoverable.coverage.description?.['zh-CN'] : undefined) ?? c.discoverable.coverage.description?.en;
  const provider = c.discoverable.provider.name;
  return {
    kind: 'card', id: c.id, type: c.type, name: (zh ? c.discoverable.name['zh-CN'] : undefined) ?? c.discoverable.name.en, sub: [provider, coverage].filter(Boolean).join(' · '),
    score, from: 'cards', provider, coverage, concept: c.invocable?.outputs[0]?.semantic, ...(c.discoverable.coverage.bbox?.length === 4 ? { bbox: c.discoverable.coverage.bbox as Hit['bbox'] } : {}), ...(via?.length ? { via } : {}),
  };
}

/** GeoCards: published ones and the user's own. */
registerProvider({
  id: 'cards', kinds: ['card'],
  search(ctx) {
    const zh = isZh(ctx);
    const r = searchCards({ q: ctx.q, type: (ctx.cardType as never) ?? 'all' });
    let ok = r.results.filter((x) => (x.card.status === 'public' || x.card.source === 'local') && (!ctx.user || canSee(x.card, ctx.user))
      && (!ctx.area || !x.card.discoverable.coverage.bbox || meets(x.card.discoverable.coverage.bbox, ctx.area)));
    const top = ok[0]?.score ?? 0;
    if (ctx.close) ok = ok.filter((x) => x.score >= Math.max(2, top * 0.5));
    return { hits: ok.slice(0, ctx.limit ?? 20).map((x) => cardHit(x.card, zh, top ? x.score / top : 1, x.via)), concepts: r.concepts };
  },
});

/** Gazetteer places (countries, provinces, cities, districts, country groups): each can be a task's area. */
registerProvider({
  id: 'gazetteer', kinds: ['place'],
  async search(ctx) {
    const zh = isZh(ctx);
    return (await findPlaces(ctx.q)).slice(0, ctx.limit ?? 5).map((p, i): Hit => ({
      kind: 'place', id: p.key, type: p.kind, name: (zh && p.name_zh) || p.name_en, sub: ((zh && p.parent_zh) || p.parent) ?? undefined, score: 1 - i * 0.1, from: 'gazetteer', bbox: p.bbox, area: true,
    }));
  },
});

/** What is known: concepts, methods, principles, pitfalls, case studies and papers of the knowledge graph (cards are found as cards). */
registerProvider({
  id: 'knowledge', kinds: ['knowledge'],
  search(ctx) {
    const zh = isZh(ctx);
    const pick = (l?: { en: string; 'zh-CN'?: string }) => (l ? (zh ? l['zh-CN'] ?? l.en : l.en) : '');
    const hits = retrieve(ctx.q, { limit: 40, zh }).hits.filter((h) => !CARD_CLASSES.includes(h.node.cls));
    const top = hits[0]?.score || 1;
    return hits.slice(0, ctx.limit ?? 20).map((h): Hit => ({
      kind: 'knowledge', id: h.node.id, type: h.node.cls, name: pick(h.node.label), sub: pick(h.node.text).slice(0, 160) || undefined, score: Math.min(1, h.score / top), from: 'knowledge', url: h.node.url,
    }));
  },
});

export function geoHit(e: GeoEntity, zh: boolean, score = 1): Hit {
  const where = (e.path ?? []).map((p) => p.name).join(' › ');
  return {
    kind: SOMEWHERE.has(e.type) ? 'place' : 'knowledge', id: e.id, type: e.type, name: (zh && e.names_zh?.[0]) || e.name,
    sub: [e.feature, where, e.population ? e.population.toLocaleString('en-US') : ''].filter(Boolean).join(' · ') || undefined,
    score, from: 'geokg', ...(e.lon != null && e.lat != null ? { lon: e.lon, lat: e.lat } : {}), ...(e.population ? { population: e.population } : {}),
  };
}
/** Reference geo-entities of the GeoKG node: places, administrative units, countries; SDGs, satellites, hazard and land-cover classes. */
registerProvider({
  id: 'geokg', kinds: ['place', 'knowledge'],
  async search(ctx) {
    const n = ctx.limit ?? 12;
    const r = await geoKg<{ results: GeoEntity[] }>('kg.search', { q: ctx.q.slice(0, 200), limit: n, ...(ctx.geoTypes?.length ? { types: ctx.geoTypes } : {}) });
    return r.results.map((e, i) => geoHit(e, isZh(ctx), 1 - i / (n + 1)));
  },
});

/** Open sources outside the platform (the resource directory): leads, only when asked for. */
registerProvider({
  id: 'resources', kinds: ['resource'], optIn: true,
  search(ctx) {
    return findResources({ q: ctx.q, limit: ctx.limit ?? 6, nodes: false }).map((r, i): Hit => ({ kind: 'resource', id: r.url, type: 'resource', name: r.name, sub: r.provider, provider: r.provider, url: r.url, score: 1 - i * 0.1, from: 'resources' }));
  },
});
