import { useEffect, useState } from 'react';
import { api } from './api.ts';
import { href } from './router.ts';

/** The platform's one search (GET /api/search; server/search): what the search box, Assets, Knowledge and the chat's answers show. */
export type HitKind = 'card' | 'place' | 'knowledge' | 'resource';
export interface Hit {
  kind: HitKind; id: string; type: string; name: string; sub?: string; score: number;
  /** The source that found it: cards, gazetteer, knowledge, geokg, resources. */
  from: string;
  provider?: string; coverage?: string; concept?: string; bbox?: [number, number, number, number]; lon?: number; lat?: number; population?: number; url?: string; area?: boolean;
}
export interface SearchResult { q: string; hits: Hit[]; concepts: string[]; errors: Record<string, string> }
export interface SearchOpts { kinds?: HitKind[]; sources?: string[]; types?: string[]; limit?: number; lang?: string }

export function searchAll(q: string, o: SearchOpts = {}): Promise<SearchResult> {
  const p = new URLSearchParams({ q });
  if (o.kinds?.length) p.set('kinds', o.kinds.join(','));
  if (o.sources?.length) p.set('sources', o.sources.join(','));
  if (o.types?.length) p.set('types', o.types.join(','));
  if (o.limit) p.set('limit', String(o.limit));
  if (o.lang) p.set('lang', o.lang);
  return api<SearchResult>(`/search?${p}`);
}

/** Search as the user types (debounced); the last answer stays while the next one loads. */
export function useSearch(q: string, o: SearchOpts = {}) {
  const [res, setRes] = useState<SearchResult | null>(null);
  const [busy, setBusy] = useState(false);
  const needle = q.trim();
  const key = JSON.stringify(o);
  useEffect(() => {
    if (needle.length < 2) { setRes(null); setBusy(false); return; }
    let live = true;
    setBusy(true);
    const h = setTimeout(() => searchAll(needle, o).then((r) => { if (live) { setRes(r); setBusy(false); } }, () => { if (live) setBusy(false); }), 220);
    return () => { live = false; clearTimeout(h); };
  }, [needle, key]);
  return { res: needle.length < 2 ? null : res, busy };
}

/** Where a hit opens: a card's page, a node or a geo-entity of Knowledge services, an outside link. Gazetteer places have no page. */
export function hitHref(h: Hit): string | undefined {
  if (h.kind === 'card') return href('card', h.id);
  if (h.kind === 'resource') return h.url;
  if (h.from === 'geokg') return href('kg', 'geo', h.id);
  if (h.from === 'knowledge') return href('kg', h.id);
  return undefined;
}
