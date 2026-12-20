import { cardIdOf } from '../../../shared/ref.ts';
import { useEffect, useState } from 'react';
import type { GeoCard, KgConcept, LiveState, Plan, Run, TaskSpec } from '../../../shared/schema/index.ts';
import { api } from './api.ts';
import type { MapLayer } from '../components/MapView.tsx';

export type CardMeta = GeoCard & { level: number; live: LiveState | null; via?: string[]; usedBy?: number;
  /** Data only: how it may move between nodes (server/movement.ts), and whether the viewer decides it. */
  movement?: { policy: 'open' | 'ask' | 'stay'; node: string; canSet: boolean; inWorkspace: boolean } };

let cardsCache: Promise<CardMeta[]> | null = null;
let kgCache: Promise<KgConcept[]> | null = null;
const cardSubs = new Set<() => void>();
/** Forget the card list; every component showing cards loads it again (a new upload, a saved solution …). */
export const invalidateCards = () => { cardsCache = null; cardSubs.forEach((f) => f()); };

export function useCards(): Map<string, CardMeta> {
  const [m, setM] = useState<Map<string, CardMeta>>(new Map());
  const [v, setV] = useState(0);
  useEffect(() => { const f = () => setV((n) => n + 1); cardSubs.add(f); return () => { cardSubs.delete(f); }; }, []);
  useEffect(() => {
    cardsCache ??= api<{ cards: CardMeta[] }>('/cards').then((r) => r.cards);
    cardsCache.then((cs) => setM(new Map(cs.map((c) => [c.id, c])))).catch(() => { cardsCache = null; });
  }, [v]);
  return m;
}

export function useKg(): Map<string, KgConcept> {
  const [m, setM] = useState<Map<string, KgConcept>>(new Map());
  useEffect(() => {
    kgCache ??= api<{ concepts: KgConcept[] }>('/kg').then((r) => r.concepts);
    kgCache.then((cs) => setM(new Map(cs.map((c) => [c.id, c])))).catch(() => { kgCache = null; });
  }, []);
  return m;
}

/** Map layers for a plan's data inputs and a run's vector outputs. */
export function planLayers(plan: Plan | null, cards: Map<string, CardMeta>, pick: (t?: Record<string, string>) => { text: string }) {
  const out: MapLayer[] = [];
  if (!plan) return out;
  const seen = new Set<string>();
  for (const s of plan.steps) for (const ref of Object.values(s.inputs)) {
    if (!ref.startsWith('card:') || seen.has(cardIdOf(ref)!)) continue;
    seen.add(cardIdOf(ref)!);
    const c = cards.get(cardIdOf(ref)!);
    if (c?.preview?.raster) { out.push({ id: c.id, style: 'raster', image: c.preview.raster, color: '#2563EB', label: pick(c.discoverable.name).text }); continue; }
    const gj = c?.preview?.geojson as { features?: { geometry: { type: string } }[] } | undefined;
    if (!c || !gj?.features?.length) continue;
    const g = gj.features[0].geometry.type;
    const color = c.discoverable.concepts.includes('flood.extent') ? '#2F6FB2' : c.discoverable.concepts.includes('transit.stop') ? '#7C3AED' : '#3D4843';
    out.push({ id: c.id, geojson: gj, style: g === 'Point' ? 'circle' : g === 'LineString' ? 'line' : c.discoverable.concepts.includes('admin.boundary') ? 'line' : c.discoverable.concepts.includes('study.region') ? 'outline' : 'fill', color, label: pick(c.discoverable.name).text });
  }
  return out;
}

/**
 * The steps whose zones the plan puts on its map: what each map step (choropleth) reads. A question like "the 10
 * African countries with …" scores every country, then selects ten, then maps the ten: the map shows the ten, not the
 * intermediate layer of all countries. A failed step that was replaced counts as its replacement. Null when the plan
 * has no map step (every result layer is shown, as before).
 */
export function mappedSteps(run: Run, plan?: Plan | null): Set<string> | null {
  if (!plan) return null;
  const sources = plan.steps.filter((s) => s.cardId === 'gc:operator/choropleth').flatMap((s) => Object.values(s.inputs)).filter((r) => r.startsWith('step:')).map((r) => r.slice(5).split('.')[0]);
  if (!sources.length) return null;
  const ids = new Set(sources.map((id) => run.evidence.find((e) => e.stepId === id)?.replacedBy ?? id));
  // Only when those steps are in the run with map data; otherwise (loops, older runs) show everything.
  return run.evidence.some((e) => ids.has(e.stepId) && Object.values(e.outputs).some((o) => (o.geojson as { features?: unknown[] } | undefined)?.features?.length)) ? ids : null;
}

/** Bounds of a layer's features ([w, s, e, n]), to zoom the map to a result. */
export function layerBbox(l?: MapLayer): number[] | undefined {
  const gj = l?.geojson as { features?: { geometry?: { coordinates?: unknown } }[] } | undefined;
  if (!gj?.features?.length) return undefined;
  const b = [Infinity, Infinity, -Infinity, -Infinity];
  const walk = (c: unknown): void => {
    if (!Array.isArray(c)) return;
    if (typeof c[0] === 'number' && typeof c[1] === 'number') { b[0] = Math.min(b[0], c[0]); b[1] = Math.min(b[1], c[1]); b[2] = Math.max(b[2], c[0]); b[3] = Math.max(b[3], c[1]); return; }
    for (const x of c) walk(x);
  };
  for (const f of gj.features) walk(f.geometry?.coordinates);
  return Number.isFinite(b[0]) ? b : undefined;
}

/** `lead`: which picture starts on top when a run made both a raster and a map by zone (the other waits in the legend). */
export function runLayers(run: Run | null, cards: Map<string, CardMeta>, pick: (t?: Record<string, string>) => { text: string }, plan?: Plan | null, lead: 'zones' | 'raster' = 'zones') {
  const out: MapLayer[] = [];
  if (!run) return out;
  type Styled = { classes?: { value: number; label: string; label_zh?: string; color: string }[]; ramp?: { lo: number; hi: number; colors: string[]; unit?: string; name?: string }; title?: string; title_zh?: string };
  const styleOf = (o: { style?: unknown }) => o.style as Styled | undefined;
  /** A raster a step made that says how to read it (its classes, or its colour scale): a picture of the result. */
  const pictured = (e: Run['evidence'][number], o: Run['evidence'][number]['outputs'][string]) =>
    !!o.raster && e.cardId !== 'gc:operator/raster-map' && !e.cardId.includes('exposure-overlay') && !!(styleOf(o)?.classes?.length || styleOf(o)?.ramp);
  const live = run.evidence.filter((x) => !x.replacedBy && x.status === 'ok');
  const both = live.some((e) => Object.values(e.outputs).some((o) => o.raster && (e.cardId === 'gc:operator/raster-map' || pictured(e, o))));
  // A step of a loop ran once per period: its pictures say which.
  const period = (stepId: string): string => {
    for (const g of plan?.groups ?? []) for (const t of g.steps) if (stepId.startsWith(`${t}-`)) {
      const v = g.values.find((x) => String(x).replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40) === stepId.slice(t.length + 1));
      if (v !== undefined) return String(v).replace('/', ' – ');
    }
    return '';
  };
  const styled: MapLayer[] = [];
  const mapped = mappedSteps(run, plan);
  // A layer is named after what it shows (the data a step measured), then how: "Slope · Zonal mean (degrees)",
  // not after the operator alone, which several layers of one run share.
  const nameOf = (cardId: string) => pick(cards.get(cardId)?.discoverable.name).text || cardId.split('/').pop() || cardId;
  const steps = new Map((plan?.steps ?? []).map((s) => [s.id, s]));
  const subject = (stepId: string, depth = 0): string | undefined => {
    const s = steps.get(stepId.replace(/r\d+$/, '')) ?? steps.get(stepId);
    if (!s || depth > 4) return undefined;
    const ref = s.inputs.values ?? s.inputs.raster ?? s.inputs.source ?? s.inputs.dem ?? s.inputs.features ?? s.inputs.table ?? (Object.keys(s.inputs).length === 1 ? Object.values(s.inputs)[0] : undefined);
    if (!ref) return undefined;
    if (ref.startsWith('card:')) return nameOf(ref.slice(5).split('@')[0]);
    if (!ref.startsWith('step:')) return undefined;
    const up = steps.get(ref.slice(5).split('.')[0]);
    if (!up) return undefined;
    // A step that derives a new quantity names it (a tool: "Slope"); one that only reshapes passes its subject on.
    const tool = typeof up.params?.tool === 'string' ? up.params.tool : typeof up.params?.index === 'string' ? up.params.index.toUpperCase() : '';
    if (tool) return tool;
    const c = cards.get(up.cardId);
    return c?.type === 'data' ? nameOf(up.cardId) : subject(up.id, depth + 1) ?? nameOf(up.cardId);
  };
  const title = (e: Run['evidence'][number], unit = '') => {
    // A step replanned at run time read another source than the plan says: its own note names it.
    const swapped = steps.has(e.stepId) ? undefined : e.assumptions.join(' ').match(/read (.+?) \((gc:[^)\s]+)\) instead of/);
    const what = swapped ? nameOf(swapped[2]) || swapped[1] : subject(e.stepId), how = nameOf(e.cardId);
    return `${what ? `${what} · ` : ''}${how}${unit ? ` (${unit})` : ''}`;
  };
  // A step that failed and was replaced has nothing to show: its replacement's result is the one drawn.
  for (const e of run.evidence.filter((x) => !x.replacedBy && x.status === 'ok')) for (const [port, o] of Object.entries(e.outputs)) {
    if (o.raster && e.cardId.includes('exposure-overlay')) {
      out.push({ id: `${run.id}-${e.stepId}-${port}`, style: 'raster', image: o.raster, color: '#E5834F', label: title(e) });
      continue;
    }
    if (o.raster && e.cardId === 'gc:operator/raster-map') {
      const ramp = (o.style as { ramp?: { lo: number; hi: number; colors: string[]; unit?: string; name?: string } } | undefined)?.ramp;
      out.push({ id: `${run.id}-${e.stepId}-${port}`, style: 'raster', image: o.raster, color: ramp?.colors.at(-2) ?? '#238b45', ramp, off: lead !== 'raster',
        label: `${subject(e.stepId) ?? nameOf(e.cardId)}${ramp?.name && !new RegExp(ramp.name, 'i').test(subject(e.stepId) ?? '') ? ` · ${ramp.name.toUpperCase()}` : ''}${ramp?.unit ? ` (${ramp.unit})` : ''}` });
      continue;
    }
    if (pictured(e, o)) {
      const st = styleOf(o)!;
      const what = pick({ en: st.title ?? '', 'zh-CN': st.title_zh ?? st.title ?? '' }).text || nameOf(e.cardId);
      const when = period(e.stepId);
      const l: MapLayer = {
        id: `${run.id}-${e.stepId}-${port}`, style: 'raster', image: o.raster, label: `${/^[a-z][a-z]/.test(what) ? what.charAt(0).toUpperCase() + what.slice(1) : what}${when ? ` · ${when}` : ''}${st.ramp?.unit ? ` (${st.ramp.unit})` : ''}`,
        ...(st.classes?.length ? { swatches: st.classes.map((c) => ({ color: c.color, label: pick({ en: c.label, 'zh-CN': c.label_zh ?? c.label }).text })), color: st.classes[0].color } : { ramp: st.ramp, color: st.ramp?.colors.at(-2) ?? '#238b45' }),
      };
      out.push(l);
      styled.push(l);
      continue;
    }
    const gj = o.geojson as { features?: { properties?: Record<string, unknown>; geometry: { type: string } }[] } | undefined;
    if (!gj?.features?.length || e.cardId === 'gc:operator/choropleth') continue;
    const c = cards.get(e.cardId);
    if (!c || c.type === 'data' || e.cardId.includes('raster-align') || e.cardId.includes('exposure-overlay')) continue;
    if (mapped && !mapped.has(e.stepId)) continue;
    const hasValue = gj.features.some((f) => typeof f.properties?.value === 'number');
    // Values in 0–1 are shown as percentages only when they are shares: an index or a score with a unit of its own is not.
    const unit = String(gj.features.find((f) => f.properties?.unit !== undefined)?.properties?.unit ?? '');
    const ratio = hasValue && /^\s*(share|ratio|fraction|proportion)?\s*$/i.test(unit) && gj.features.every((f) => typeof f.properties?.value !== 'number' || ((f.properties.value as number) >= 0 && (f.properties.value as number) <= 1));
    out.push({ id: `${run.id}-${e.stepId}-${port}`, geojson: gj, style: hasValue ? 'choropleth' : /Point/.test(gj.features[0]?.geometry?.type ?? '') ? 'circle' : /Line/.test(gj.features[0]?.geometry?.type ?? '') ? 'line' : 'fill', color: '#0E6E63', percent: ratio, ...(both && hasValue ? { off: lead === 'raster' } : {}), label: title(e, hasValue && !ratio ? unit : '') });
  }
  // One picture on the map at a time. Of the rasters a run made, the main one is the first raster output of its
  // last step outside a loop (the answer), else of its last step; the map by zone leads when zones were asked for.
  if (styled.length) {
    const stepOf = (l: MapLayer) => live.find((e) => l.id.startsWith(`${run.id}-${e.stepId}-`));
    const outside = styled.filter((l) => !period(stepOf(l)?.stepId ?? ''));
    const lastStep = stepOf((outside.length ? outside : styled).at(-1)!)?.stepId;
    const ofLast = styled.filter((l) => stepOf(l)?.stepId === lastStep);
    const order = (cards.get(stepOf(ofLast[0])?.cardId ?? '')?.invocable?.outputs ?? []).map((p) => p.name);
    const rank = (l: MapLayer) => { const i = order.indexOf(l.id.split('-').pop() ?? ''); return i < 0 ? 99 : i; };
    const main = [...ofLast].sort((a, b) => rank(a) - rank(b))[0];
    const zones = out.some((l) => l.style === 'choropleth');
    const other = out.some((l) => l.style === 'raster' && !styled.includes(l) && !l.off);
    for (const l of styled) l.off = !(l === main && !other && (!zones || lead === 'raster'));
  }
  // Two layers that would still read the same are told apart by their step.
  const seen = new Map<string, number>();
  for (const l of out) if (l.label) seen.set(l.label, (seen.get(l.label) ?? 0) + 1);
  for (const l of out) {
    const step = run.evidence.find((e) => l.id.startsWith(`${run.id}-${e.stepId}-`))?.stepId;
    if (l.label && (seen.get(l.label) ?? 0) > 1 && step) l.label = `${l.label} · ${step}`;
  }
  return out;
}

export function bboxOf(task: TaskSpec | null): number[] | undefined {
  return task?.area.value?.bbox ?? undefined;
}
export function bboxLayer(task: TaskSpec | null, label: string) {
  const b = bboxOf(task);
  if (!b) return [];
  const [w, s, e, n] = b;
  return [{ id: 'task-area', style: 'line' as const, color: '#16201B', label, geojson: { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: [[w, s], [e, s], [e, n], [w, n], [w, s]] } }] } }];
}

export interface StudyArea { id: string; name: Record<string, string>; bbox: [number, number, number, number] }
let areaCache: Promise<StudyArea> | null = null;
/** The area whose real data the GeoNodes hold (from /api/health). */
export function useStudyArea(): StudyArea | null {
  const [a, setA] = useState<StudyArea | null>(null);
  useEffect(() => {
    areaCache ??= api<{ area: StudyArea }>('/health').then((r) => r.area);
    areaCache.then(setA).catch(() => { areaCache = null; });
  }, []);
  return a;
}
