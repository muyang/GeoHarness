import type { Plan, Run } from '../../../shared/schema/index.ts';
import { iterLabel } from '../../../shared/plan/expand.ts';
import type { Compare } from './store.ts';
import type { ChartData } from '../components/DataViz.tsx';

/**
 * What a run's result is made of, for the results dashboard, the story and the map's time player: the zones the plan
 * maps (with their values), time frames when the result has them, the change between two periods, the criteria of a
 * multi-criteria score, charts the steps produced, and the uncertainty note. Pure: built from the run, its plan and,
 * for a "run for each" batch, the comparison of its runs.
 */

type Props = Record<string, unknown>;
interface Feature { type?: string; properties?: Props; geometry?: unknown }
interface FC { type?: string; features?: Feature[] }

export interface Zone { id: string; name: string; value: number | null; props: Props }

/** Values of every zone at each period: a loop over years, a trend's series, the two periods of a change, or a batch. */
export interface Frames {
  kind: 'loop' | 'trend' | 'change' | 'sweep';
  labels: string[];
  /** zone id → value per frame (null where the zone has none). */
  values: Map<string, (number | null)[]>;
  /** What the frames show, e.g. "population count", and its unit. */
  label: string;
  unit: string;
  /** One colour scale for every frame, so colours compare across time. */
  domain: [number, number];
  percent: boolean;
  /** Median over zones at each frame. */
  median: (number | null)[];
  q1: (number | null)[];
  q3: (number | null)[];
}

export interface Criteria { labels: string[]; zones: { id: string; name: string; c: number[]; value: number; selected: boolean }[] }

export interface ResultModel {
  /** The zones the plan maps, as GeoJSON (with frame values added as __f0, __f1 … when there are frames). */
  geojson: FC | null;
  /** The step that produced them. */
  stepId: string | null;
  zones: Zone[];
  label: string;
  unit: string;
  /** Values are shares (0–1, shown as percentages). */
  ratio: boolean;
  frames: Frames | null;
  change: { from: string; to: string; before: Map<string, number>; after: Map<string, number> } | null;
  criteria: Criteria | null;
  /** Charts the steps made themselves (a re-run against the recorded series, a case study's index). */
  charts: { stepId: string; cardId: string; data: ChartData }[];
  note: string | null;
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);
export const zoneId = (p: Props) => String(p.id ?? p.name_en ?? p.name ?? p.region ?? '');
export const zoneName = (p: Props, zh: boolean) => String((zh ? p.name_zh : undefined) ?? p.name_en ?? p.name ?? p.region ?? p.id ?? '—');
/** The key a batch comparison uses for a zone (server/index.ts compareRuns). */
const compareKey = (p: Props) => String(p.name_en ?? p.name ?? p.region ?? p.id ?? '?');
const featuresOf = (o: unknown) => ((o as { geojson?: FC } | undefined)?.geojson?.features ?? []);
const hasValues = (fs: Feature[]) => fs.some((f) => num(f.properties?.value) !== null);

function quantile(sorted: number[], q: number) {
  if (!sorted.length) return null;
  const i = (sorted.length - 1) * q, lo = Math.floor(i), hi = Math.ceil(i);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (i - lo);
}

/** The steps the plan's map step (choropleth) reads; a replaced step counts as its replacement. */
function mappedIds(run: Run, plan?: Plan | null) {
  const src = (plan?.steps ?? []).filter((s) => s.cardId === 'gc:operator/choropleth').flatMap((s) => Object.values(s.inputs)).filter((r) => r.startsWith('step:')).map((r) => r.slice(5).split('.')[0]);
  return new Set(src.map((id) => run.evidence.find((e) => e.stepId === id)?.replacedBy ?? id));
}

export function resultModel(run: Run, plan: Plan | null | undefined, opts: { zh: boolean; compare?: Compare | null; cardName?: (id: string) => string }): ResultModel {
  const { zh } = opts;
  // What frames show: the data read for each period ("card:<id>@2010", "@each"), with the statistic taken.
  const timed = plan?.steps.flatMap((s) => Object.values(s.inputs)).find((r) => /^card:[^@]+@.+/.test(r));
  const dataName = timed && opts.cardName ? opts.cardName(timed.slice(5).split('@')[0]) : '';
  const frameLabel = (stat: string) => [dataName, stat].filter(Boolean).join(' · ');
  // The mapped zones: what the map step reads, else the last step with zone values.
  const mapped = mappedIds(run, plan);
  const withVals = run.evidence.filter((e) => e.status === 'ok' && e.cardId !== 'gc:operator/choropleth' && Object.values(e.outputs).some((o) => hasValues(featuresOf(o))));
  const main = withVals.find((e) => mapped.has(e.stepId)) ?? withVals.at(-1) ?? null;
  const fc: FC | null = main ? (Object.values(main.outputs).map((o) => (o as { geojson?: FC }).geojson).find((g) => g?.features && hasValues(g.features)) ?? null) : null;
  const feats = fc?.features ?? [];
  const p0 = (feats.find((f) => num(f.properties?.value) !== null)?.properties ?? {}) as Props;
  const unit = String(p0.unit ?? '');
  const label = String(p0.label ?? '');
  const zones: Zone[] = feats.map((f) => ({ id: zoneId(f.properties ?? {}), name: zoneName(f.properties ?? {}, zh), value: num(f.properties?.value), props: f.properties ?? {} }))
    .sort((a, b) => (b.value ?? -Infinity) - (a.value ?? -Infinity));
  const vals = zones.map((z) => z.value).filter((v): v is number => v !== null);
  const ratio = vals.length > 0 && vals.every((v) => v >= 0 && v <= 1) && /^\s*(share|ratio|fraction|proportion)?\s*$/i.test(unit);

  // ── Time frames ──
  let frames: Frames | null = null;
  const ids = zones.map((z) => z.id);
  const build = (kind: Frames['kind'], labels: string[], get: (id: string) => (number | null)[], what: string, u: string): Frames | null => {
    if (labels.length < 2) return null;
    const values = new Map(ids.map((id) => [id, get(id)]));
    const all = [...values.values()].flat().filter((v): v is number => v !== null);
    if (!all.length) return null;
    const stats = labels.map((_, i) => [...values.values()].map((s) => s[i]).filter((v): v is number => v !== null).sort((a, b) => a - b));
    return {
      kind, labels, values, label: what, unit: u, domain: [Math.min(...all), Math.max(...all)],
      percent: all.every((v) => v >= 0 && v <= 1) && /^\s*(share|ratio|fraction|proportion)?\s*$/i.test(u),
      median: stats.map((s) => quantile(s, 0.5)), q1: stats.map((s) => quantile(s, 0.25)), q3: stats.map((s) => quantile(s, 0.75)),
    };
  };
  const byId = new Map(zones.map((z) => [z.id, z.props]));
  // A trend carries each zone's series and periods.
  const series = p0.series, periods = p0.periods;
  if (Array.isArray(series) && Array.isArray(periods) && periods.length >= 2) {
    const read = run.evidence.find((e) => e.cardId === 'gc:operator/zonal-stats' && Object.values(e.outputs).some((o) => hasValues(featuresOf(o))));
    const stat = read ? String(Object.values(read.outputs).map(featuresOf).find(hasValues)?.[0]?.properties?.label ?? '') : '';
    frames = build('trend', periods.map(String), (id) => ((byId.get(id)?.series as unknown[]) ?? []).map(num), frameLabel(stat) || label, '');
  }
  // A loop over periods (or values): each iteration's zones.
  if (!frames && plan?.groups?.length) {
    for (const g of plan.groups) {
      const body = [...g.steps].reverse();
      const per = g.values.map((v) => {
        for (const s of body) {
          const e = run.evidence.find((x) => x.stepId === `${s}-${iterLabel(v)}` && x.status === 'ok');
          const fs = e ? Object.values(e.outputs).map(featuresOf).find(hasValues) : undefined;
          if (fs) return new Map(fs.map((f) => [zoneId(f.properties ?? {}), num(f.properties?.value)]));
        }
        return null;
      });
      if (per.filter(Boolean).length < 2) continue;
      const first = run.evidence.find((x) => g.steps.some((s) => x.stepId.startsWith(`${s}-`)) && Object.values(x.outputs).some((o) => hasValues(featuresOf(o))));
      const fp = (first ? Object.values(first.outputs).map(featuresOf).find(hasValues)?.[0]?.properties : undefined) ?? {};
      frames = build('loop', g.values.map(String), (id) => per.map((m) => m?.get(id) ?? null), frameLabel(String(fp.label ?? '')) || g.title || '', String(fp.unit ?? ''));
      if (frames) break;
    }
  }
  // A "run for each" batch: the comparison's values, joined to the mapped zones by name.
  if (!frames && opts.compare && opts.compare.series.length >= 2) {
    const c = opts.compare;
    const keyOf = new Map(zones.map((z) => [z.id, compareKey(z.props)]));
    frames = build('sweep', c.series.map((s) => s.label), (id) => c.series.map((s) => num(s.values[keyOf.get(id) ?? ''])), label, unit);
  }
  // A change between two periods: the values before and after.
  let change: ResultModel['change'] = null;
  if (num(p0.before) !== null && num(p0.after) !== null) {
    const before = new Map<string, number>(), after = new Map<string, number>();
    for (const z of zones) { const b = num(z.props.before), a = num(z.props.after); if (b !== null) before.set(z.id, b); if (a !== null) after.set(z.id, a); }
    change = { from: String(p0.from ?? ''), to: String(p0.to ?? ''), before, after };
    // Two periods read by a loop are the change's two periods, not a time series.
    if (frames && frames.labels.length === 2) frames = { ...frames, kind: 'change' };
    if (!frames) {
      const read = run.evidence.find((e) => e.cardId === 'gc:operator/zonal-stats' && Object.values(e.outputs).some((o) => hasValues(featuresOf(o))));
      const stat = read ? String(Object.values(read.outputs).map(featuresOf).find(hasValues)?.[0]?.properties?.label ?? '') : '';
      frames = build('change', [change.from, change.to], (id) => [before.get(id) ?? null, after.get(id) ?? null], frameLabel(stat), '');
    }
  }
  // Frame values on the features, so the map changes period by changing which property it colours by.
  const geojson: FC | null = fc && frames
    ? { ...fc, features: feats.map((f) => { const s = frames!.values.get(zoneId(f.properties ?? {})) ?? []; return { ...f, properties: { ...f.properties, ...Object.fromEntries(s.map((v, i) => [`__f${i}`, v])) } }; }) }
    : fc;

  // ── Criteria of a multi-criteria score ──
  let criteria: Criteria | null = null;
  const score = run.evidence.find((e) => e.cardId === 'gc:operator/zone-score' && e.status === 'ok');
  if (score) {
    const step = plan?.steps.find((s) => s.id === score.stepId);
    const fs = Object.values(score.outputs).map(featuresOf).find(hasValues) ?? [];
    const n = Object.keys(fs[0]?.properties ?? {}).filter((k) => /^c\d+$/.test(k)).length;
    const given = String(step?.params?.labels ?? '').split(/[|,;]/).map((x) => x.trim());
    const chosen = new Set(zones.map((z) => z.id));
    if (n >= 2) criteria = {
      labels: Array.from({ length: n }, (_, i) => given[i] || `c${i + 1}`),
      zones: fs.map((f) => { const p = f.properties ?? {}; return { id: zoneId(p), name: zoneName(p, zh), c: Array.from({ length: n }, (_, i) => Number(p[`c${i + 1}`])), value: Number(p.value), selected: p.selected === true || (main !== score && chosen.has(zoneId(p))) }; }),
    };
  }

  const charts = run.evidence.flatMap((e) => Object.values(e.outputs).filter((o) => (o as { chart?: ChartData }).chart).map((o) => ({ stepId: e.stepId, cardId: e.cardId, data: (o as { chart: ChartData }).chart })))
    // A trend's own chart (five steepest zones) is drawn by the dashboard from the frames instead.
    .filter((c) => !(frames && c.cardId === 'gc:operator/zone-trend'));
  const noteStep = [...run.evidence].reverse().find((e) => e.cardId.includes('uncertainty-note') && e.status === 'ok');
  const noteOut = noteStep ? Object.values(noteStep.outputs)[0] as { text?: string; summary?: string } | undefined : undefined;
  const note = noteOut?.text ?? noteOut?.summary ?? null;
  return { geojson, stepId: main?.stepId ?? null, zones, label, unit, ratio, frames, change, criteria, charts, note };
}

/** Sentences of a text: a full stop followed by a space (not the point in "1.1"), or a Chinese full stop. */
export const sentences = (s: string) => s.split(/(?<=\.)\s+|(?<=。)\s*/).filter(Boolean);

export interface StoryPoint {
  key: 'overview' | 'top' | 'bottom' | 'time' | 'change' | 'criteria' | 'caveats';
  /** Zones to select (and frame on the map). */
  select: string[];
  /** Frame to show (null: the result); `play` starts the time player. */
  frame: number | null;
  play?: boolean;
  vars: Record<string, string | number>;
}

/**
 * A story through the result, like a Tableau story: each point sets the map and the views (selected zones, the period
 * shown) and has a caption. Built from what the result has: no time point without frames, no change point without
 * a change.
 */
export function storyOf(m: ResultModel, fmt: (v: number) => string, fmtFrame: (v: number) => string): StoryPoint[] {
  const z = m.zones.filter((x) => x.value !== null);
  if (!z.length) return [];
  const vals = z.map((x) => x.value!).sort((a, b) => a - b);
  const out: StoryPoint[] = [];
  const top = z.slice(0, Math.min(3, z.length));
  const bottom = z.slice(-Math.min(3, z.length)).reverse();
  const list = (xs: Zone[]) => xs.map((x) => `${x.name} (${fmt(x.value!)})`).join(', ');
  out.push({ key: 'overview', select: [], frame: null, vars: { n: z.length, what: m.label || '—', lo: fmt(vals[0]), hi: fmt(vals[vals.length - 1]), median: fmt(quantile(vals, 0.5)!) } });
  if (z.length >= 4) {
    out.push({ key: 'top', select: top.map((x) => x.id), frame: null, vars: { list: list(top) } });
    out.push({ key: 'bottom', select: bottom.map((x) => x.id), frame: null, vars: { list: list(bottom) } });
  }
  const f = m.frames;
  if (f && f.kind !== 'change' && f.labels.length >= 3) {
    const a = f.median[0], b = f.median[f.median.length - 1];
    out.push({ key: 'time', select: [], frame: 0, play: true, vars: { what: f.label || m.label, from: f.labels[0], to: f.labels[f.labels.length - 1], a: a === null ? '—' : fmtFrame(a), b: b === null ? '—' : fmtFrame(b), n: f.labels.length } });
  }
  if (m.change && z.length >= 2) {
    out.push({ key: 'change', select: [z[0].id, z[z.length - 1].id], frame: null, vars: { from: m.change.from, to: m.change.to, up: z[0].name, upv: fmt(z[0].value!), down: z[z.length - 1].name, downv: fmt(z[z.length - 1].value!) } });
  }
  if (m.criteria) {
    const sel = m.criteria.zones.filter((x) => x.selected);
    if (sel.length) out.push({ key: 'criteria', select: sel.map((x) => x.id), frame: null, vars: { n: sel.length, of: m.criteria.zones.length, list: sel.slice(0, 5).map((x) => x.name).join(', '), crit: m.criteria.labels.join(' · ') } });
  }
  if (m.note) out.push({ key: 'caveats', select: [], frame: null, vars: { note: sentences(m.note).slice(0, 2).join(' ') } });
  return out;
}
