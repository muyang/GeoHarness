/**
 * One search for the whole platform. The chat, the search box, the Marketplace's Assets and the Knowledge page all ask
 * here; what can be found is decided by the providers registered below it (server/search/providers.ts), each wrapping
 * one source: the card registry, the knowledge graph, the GeoKG node, the gazetteer, the open-resource directory.
 * A new source is one new provider: nothing that searches needs to change.
 *
 * What the four things are to each other:
 * - cards     what can be used and run (GeoCards; the registry is their one source of truth);
 * - knowledge what is known about cards and places (concepts, methods, case studies, papers): explains, never runs;
 * - places    where: gazetteer places (usable as a task's area) and GeoKG geo-entities;
 * - resources open sources outside the platform, as leads.
 */
import type { User } from '../store.ts';

export type HitKind = 'card' | 'place' | 'knowledge' | 'resource';
export const HIT_KINDS: HitKind[] = ['card', 'place', 'knowledge', 'resource'];
export interface Hit {
  kind: HitKind;
  /** Card id, graph node id, GeoKG entity id, gazetteer key, or (resources) the URL. */
  id: string;
  /** Within the kind: a card type (data, operator …), a knowledge class (Method, CaseStudy …), a place type (city, Place, AdminRegion …). */
  type: string;
  name: string;
  /** One line under the name: provider and coverage, where it lies, what it says. */
  sub?: string;
  /** 0–1 within its provider's results. */
  score: number;
  /** The provider that found it. */
  from: string;
  provider?: string; coverage?: string; concept?: string;
  bbox?: [number, number, number, number]; lon?: number; lat?: number; population?: number;
  url?: string;
  /** Gazetteer places: usable as a task's area. */
  area?: boolean;
  via?: string[];
}
export interface SearchCtx {
  q: string;
  lang?: string;
  /** Whose search it is: private cards of others never show. Absent: the request's user (or shared cards only). */
  user?: User;
  kinds?: HitKind[];
  /** Only these providers (by id). */
  sources?: string[];
  /** Per provider. */
  limit?: number;
  /** Cards: only this type. */
  cardType?: string;
  /** Cards: only those whose stated coverage meets this box. */
  area?: [number, number, number, number];
  /** Cards: only matches close to the best one (a word in a summary does not make a card relevant). */
  close?: boolean;
  /** GeoKG: only these entity types. */
  geoTypes?: string[];
}
export interface Found { hits: Hit[]; concepts?: string[] }
export interface Provider {
  id: string;
  kinds: HitKind[];
  /** Searched only when asked for by kind (resources: leads outside the platform). */
  optIn?: boolean;
  search(ctx: SearchCtx): Promise<Found | Hit[]> | Found | Hit[];
}
export interface SearchResult { q: string; hits: Hit[]; concepts: string[]; errors: Record<string, string> }

const providers: Provider[] = [];
/** Add a source. Earlier providers win when two name the same place. */
export function registerProvider(p: Provider) {
  const i = providers.findIndex((x) => x.id === p.id);
  if (i >= 0) providers[i] = p; else providers.push(p);
}
export const providerIds = () => providers.map((p) => p.id);

const TIMEOUT_MS = 6000;
const timed = <T>(p: Promise<T>): Promise<T> => Promise.race([p, new Promise<T>((_, no) => setTimeout(() => no(new Error('timed out')), TIMEOUT_MS))]);

/** Ask every provider of the kinds wanted, at once; a provider that fails is reported, never fatal. */
export async function search(ctx: SearchCtx): Promise<SearchResult> {
  const q = ctx.q.trim().slice(0, 300);
  const errors: Record<string, string> = {};
  if (!q) return { q, hits: [], concepts: [], errors };
  const wanted = providers.filter((p) => !ctx.sources || ctx.sources.includes(p.id)).filter((p) => (ctx.kinds ? p.kinds.some((k) => ctx.kinds!.includes(k)) : !p.optIn));
  const found = await Promise.all(wanted.map(async (p) => {
    try { const r = await timed(Promise.resolve(p.search({ ...ctx, q }))); return Array.isArray(r) ? { hits: r } : r; }
    catch (e) { errors[p.id] = (e as Error).message.slice(0, 200); return { hits: [] as Hit[] }; }
  }));
  const seen = new Set<string>();
  const hits: Hit[] = [];
  for (const f of found) {
    for (const h of f.hits) {
      if (ctx.kinds && !ctx.kinds.includes(h.kind)) continue;
      // The same thing from two sources (a card and its graph node; a city in the gazetteer and in GeoKG): the first wins.
      const key = h.kind === 'place' ? `place:${h.name.toLowerCase()}` : `${h.kind}:${h.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      hits.push(h);
    }
  }
  hits.sort((a, b) => HIT_KINDS.indexOf(a.kind) - HIT_KINDS.indexOf(b.kind) || b.score - a.score);
  return { q, hits, concepts: [...new Set(found.flatMap((f) => f.concepts ?? []))], errors };
}
