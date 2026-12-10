import type { GeoCard, GeoCardType, TaskSpec } from '../shared/schema/index.ts';
import { descriptionLevel, pickText } from '../shared/schema/index.ts';
import type { ValidationContext } from '../shared/validator/contract.ts';
import { visibleCards, allConcepts, getCard, getConcept, state } from './store.ts';
import { geonexus } from './sdk/geonexus.ts';
import { retrieve } from './kg/graph.ts';

export function validationContext(task?: TaskSpec): ValidationContext {
  return {
    getCard: (id) => {
      const c = getCard(id);
      if (!c) return undefined;
      // "Plans only use known GeoCards": drafts of other users never reach the planner.
      if (state.settings.planning.knownCardsOnly && c.status === 'deprecated') return undefined;
      return c;
    },
    getState: (id) => geonexus.liveState(id),
    getConcept,
    task,
  };
}

export interface SearchQuery {
  q?: string;
  type?: GeoCardType | 'all';
  source?: string;
  minLevel?: number;
  lang?: string;
  /** Data theme (geospatial, environmental, social, economic): data cards only. */
  theme?: string;
}

export const THEMES = ['geospatial', 'environmental', 'social', 'economic'] as const;
const THEME_ROOTS: Record<(typeof THEMES)[number], string[]> = {
  geospatial: ['water', 'geography', 'terrain', 'cryosphere', 'admin', 'settlement', 'landcover', 'urban', 'transport', 'transit', 'network', 'infrastructure', 'facility', 'imagery', 'ocean', 'poi', 'building', 'road'],
  environmental: ['climate', 'soil', 'flood', 'hazard', 'ecology', 'environment', 'energy', 'weather', 'vegetation', 'air'],
  social: ['population', 'health', 'society', 'education', 'demography'],
  economic: ['economy', 'industry', 'agriculture', 'supplychain', 'trade'],
};
/** The theme of a data card: the one its topics name, else the one its main concept falls under; undefined for other cards. */
export function dataTheme(c: GeoCard): (typeof THEMES)[number] | undefined {
  if (c.type !== 'data') return undefined;
  const named = THEMES.find((t) => c.discoverable.topics.includes(t));
  if (named) return named;
  const root = (c.invocable?.outputs[0]?.semantic ?? c.discoverable.concepts[0] ?? '').split('.')[0];
  return THEMES.find((t) => THEME_ROOTS[t].includes(root)) ?? 'geospatial';
}

/**
 * Keyword + concept search. GeoKG expands the query with related concepts so a Chinese query can find
 * English-only cards, but related concepts only raise recall; they never make two methods equivalent.
 */
export function searchCards(query: SearchQuery) {
  const terms = tokenize(query.q ?? '');
  const conceptHits = new Set<string>();
  const relatedHits = new Set<string>();
  if (terms.length && state.settings.planning.useKg) {
    for (const c of allConcepts()) {
      const labels = Object.values(c.label).map((s) => s.toLowerCase());
      if (terms.some((t) => labels.some((l) => l.includes(t) || (t.length > 3 && t.includes(l))))) {
        conceptHits.add(c.id);
        c.related.forEach((r) => relatedHits.add(r));
      }
    }
  }
  // GeoKG: cards reached from the case studies, methods and concepts the query names (graph retrieval).
  const kg = new Map<string, { score: number; via: string }>();
  if (terms.length && state.settings.planning.useKg) {
    try {
      for (const h of retrieve(query.q ?? '', { classes: ['Dataset', 'Operator', 'Model', 'Workflow', 'Skill', 'Knowledge'], limit: 40 }).hits) {
        if (h.score >= 0.25) kg.set(h.node.id, { score: h.score, via: h.seed ? 'kg' : `kg:${h.via?.p}` });
      }
    } catch { /* the graph is an aid to search, never a reason for it to fail */ }
  }
  const scored = visibleCards()
    .filter((c) => !query.type || query.type === 'all' || c.type === query.type)
    .filter((c) => !query.source || query.source === 'all' || c.source === query.source)
    .filter((c) => !query.minLevel || descriptionLevel(c) >= query.minLevel)
    .filter((c) => !query.theme || query.theme === 'all' || dataTheme(c) === query.theme)
    .filter((c) => c.status !== 'draft' || c.source === 'local')
    .map((c) => {
      if (!terms.length) return { card: c, score: 1, via: [] as string[] };
      const hay = [
        ...Object.values(c.discoverable.name),
        ...Object.values(c.discoverable.summary),
        ...c.discoverable.keywords,
        ...c.discoverable.topics,
        c.id,
      ]
        .join(' ')
        .toLowerCase();
      let score = 0;
      const via: string[] = [];
      for (const t of terms) if (hay.includes(t)) score += 2;
      const cardConcepts = [...c.discoverable.concepts, c.composable?.outputSemantics ?? ''];
      for (const k of cardConcepts) {
        if (conceptHits.has(k)) { score += 3; via.push(k); }
        else if (relatedHits.has(k)) { score += 1; via.push(`~${k}`); }
      }
      const k = kg.get(c.id);
      if (k) { score += Math.round(k.score * 4); via.push(k.via); }
      return { card: c, score, via };
    })
    .filter((r) => r.score > 0)
    .sort((a, b) => b.score - a.score || (b.card.evaluation.platformScore ?? 0) - (a.card.evaluation.platformScore ?? 0));
  return { results: scored, concepts: [...conceptHits], related: [...relatedHits].filter((r) => !conceptHits.has(r)) };
}

export function tokenize(q: string): string[] {
  const lower = q.toLowerCase();
  const latin = lower.match(/[a-z0-9][a-z0-9-]{1,}/g) ?? [];
  // CJK: use 2-character shingles so "洪水暴露人口" matches "洪水" and "人口".
  const cjk = (lower.match(/[一-鿿]+/g) ?? []).flatMap((s) => (s.length <= 2 ? [s] : Array.from({ length: s.length - 1 }, (_, i) => s.slice(i, i + 2))));
  const stop = new Set(['the', 'of', 'in', 'and', 'for', 'to', 'by', 'with', 'what', 'how', 'many', 'are', 'is', 'show', 'me', 'within']);
  return [...new Set([...latin.filter((w) => !stop.has(w)), ...cjk])];
}

export function cardLabel(c: GeoCard, lang: string) {
  return pickText(c.discoverable.name, lang).text;
}
