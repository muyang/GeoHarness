import type { Plan, Run } from '../shared/schema/index.ts';
import { resultModel, sentences, storyOf, zoneId, type ResultModel } from '../web/src/lib/results.ts';
import { en } from '../web/src/i18n/en.ts';
import { zh as zhDict } from '../web/src/i18n/zh.ts';

/**
 * What the Workbench's results dashboard (the Story panel) shows, for reports: the story points with their captions,
 * the headline figures, the map (and the map by period when the result has periods), the ranking, the change over
 * time, before → after, the criteria, the charts steps made, and every zone in a table. Built from the same result
 * model and story as the dashboard (web/src/lib/results.ts), drawn as self-contained SVG so a report needs no
 * network, no map tiles and no script: it opens offline, prints and goes into a workspace as it is.
 */

type Lang = 'en' | 'zh-CN';
type Props = Record<string, unknown>;
interface Geometry { type: string; coordinates: unknown }
interface Feature { properties?: Props | null; geometry?: Geometry | null }

export interface Figure { id: string; kind: 'map' | 'maps' | 'ranking' | 'trend' | 'change' | 'criteria' | 'chart'; title: string; sub?: string; svg: string }
export interface ResultFigures {
  story: { key: string; title: string; caption: string }[];
  tiles: { label: string; value: string; sub?: string }[];
  figures: Figure[];
  table: { columns: string[]; numeric: boolean[]; rows: string[][]; total: number };
}

const DICT: Record<Lang, Record<string, string>> = { en, 'zh-CN': zhDict };
const tr = (l: Lang, key: string, vars?: Record<string, string | number>) => {
  const s = DICT[l][key] ?? (en as Record<string, string>)[key] ?? key;
  return vars ? s.replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : `{${k}}`)) : s;
};

// The dashboard's colours (MapView RAMP, Charts C), so the report looks like what was on screen.
const RAMP = ['#FDE7D6', '#F7B98C', '#EC8A4F', '#C9531A', '#86300E'];
const NONE = '#dfe3e1';
const C = { mark: '#C9531A', soft: '#F7B98C', wash: 'rgba(236,138,79,0.18)', sel: '#1d4ed8', ctx: '#b8bfbc', grid: '#e7e9e8', axis: '#c2c7c5', ink: '#111827', ink2: '#6b7280', median: '#374151' };
const SERIES = ['#0f766e', '#c2410c', '#1e4fa0', '#6d28d9'];
const DASH = ['', '5 4', '2 3', ''];
const FONT = `font-family="system-ui,-apple-system,'PingFang SC','Noto Sans SC',sans-serif"`;

const esc = (s: unknown) => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const f1 = (v: number) => (Math.round(v * 10) / 10).toString();
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const svgOpen = (w: number, h: number, label: string) => `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}" role="img" aria-label="${esc(label)}" ${FONT} font-size="11">`;

function hex(c: string): [number, number, number] { const n = parseInt(c.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }
/** The ramp over [lo, hi], linear between its stops (as the map's interpolate expression). */
function rampColor(v: number | null | undefined, lo: number, hi: number): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return NONE;
  const t = hi > lo ? Math.min(1, Math.max(0, (v - lo) / (hi - lo))) : 0.5;
  const x = t * (RAMP.length - 1), i = Math.min(RAMP.length - 2, Math.floor(x)), k = x - i;
  const a = hex(RAMP[i]), b = hex(RAMP[i + 1]);
  return `#${a.map((c, j) => Math.round(c + (b[j] - c) * k).toString(16).padStart(2, '0')).join('')}`;
}

/** Round axis ticks over a range. */
function ticks(lo: number, hi: number, n = 4): number[] {
  if (!(hi > lo)) return [lo];
  const raw = (hi - lo) / n, p = 10 ** Math.floor(Math.log10(raw)), m = raw / p;
  const step = (m >= 5 ? 10 : m >= 2 ? 5 : m >= 1 ? 2 : 1) * p;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Math.abs(v) < step * 1e-9 ? 0 : v);
  return out;
}

// ── Maps ─────────────────────────────────────────────────────────────────────
type Pt = [number, number];
const merc = (lon: number, lat: number): Pt => [lon, -Math.log(Math.tan(Math.PI / 4 + (Math.max(-85, Math.min(85, lat)) * Math.PI) / 360)) * (180 / Math.PI)];
/** Every coordinate list of a geometry: rings of polygons, lines, single points. */
function parts(g: Geometry | null | undefined): { kind: 'ring' | 'line' | 'point'; pts: Pt[] }[] {
  if (!g) return [];
  const c = g.coordinates as never;
  switch (g.type) {
    case 'Polygon': return (c as Pt[][]).map((r) => ({ kind: 'ring', pts: r }));
    case 'MultiPolygon': return (c as Pt[][][]).flatMap((p) => p.map((r) => ({ kind: 'ring' as const, pts: r })));
    case 'LineString': return [{ kind: 'line', pts: c as Pt[] }];
    case 'MultiLineString': return (c as Pt[][]).map((l) => ({ kind: 'line', pts: l }));
    case 'Point': return [{ kind: 'point', pts: [c as Pt] }];
    case 'MultiPoint': return (c as Pt[]).map((p) => ({ kind: 'point', pts: [p] }));
    case 'GeometryCollection': return ((g as unknown as { geometries: Geometry[] }).geometries ?? []).flatMap(parts);
    default: return [];
  }
}
interface Frame { x0: number; y0: number; k: number; w: number; h: number; lat: number }
/** Fit the features into a box (Web Mercator, as the map). */
function fit(features: Feature[], w: number, maxH: number, pad = 10): Frame | null {
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, lat0 = Infinity, lat1 = -Infinity;
  for (const f of features) for (const p of parts(f.geometry)) for (const [lon, lat] of p.pts) {
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
    const [x, y] = merc(lon, lat);
    x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y);
    lat0 = Math.min(lat0, lat); lat1 = Math.max(lat1, lat);
  }
  if (!Number.isFinite(x0)) return null;
  const dx = Math.max(x1 - x0, 1e-6), dy = Math.max(y1 - y0, 1e-6);
  const k = Math.min((w - 2 * pad) / dx, (maxH - 2 * pad) / dy);
  const h = Math.round(Math.max(120, Math.min(maxH, dy * k + 2 * pad)));
  // Centre the drawing in the box.
  const ox = (w - dx * k) / 2, oy = (h - dy * k) / 2;
  return { x0: x0 - ox / k, y0: y0 - oy / k, k, w, h, lat: (lat0 + lat1) / 2 };
}
const px = (fr: Frame, lon: number, lat: number): Pt => { const [x, y] = merc(lon, lat); return [(x - fr.x0) * fr.k, (y - fr.y0) * fr.k]; };
/** A feature's outline as an SVG path, simplified to what shows at this size (points closer than `tol` px are dropped). */
function pathOf(f: Feature, fr: Frame, tol: number): { d: string; dots: Pt[]; lines: boolean } {
  let d = '';
  const dots: Pt[] = [];
  let lines = false;
  for (const p of parts(f.geometry)) {
    if (p.kind === 'point') { const [lon, lat] = p.pts[0]; if (Number.isFinite(lon)) dots.push(px(fr, lon, lat)); continue; }
    const out: Pt[] = [];
    for (const [lon, lat] of p.pts) {
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      const q = px(fr, lon, lat), last = out[out.length - 1];
      if (!last || Math.abs(q[0] - last[0]) + Math.abs(q[1] - last[1]) >= tol) out.push(q);
    }
    if (p.kind === 'ring' && out.length < 3) continue;
    if (out.length < 2) continue;
    if (p.kind === 'line') lines = true;
    d += `M${out.map((q) => `${f1(q[0])},${f1(q[1])}`).join('L')}${p.kind === 'ring' ? 'Z' : ''}`;
  }
  return { d, dots, lines };
}
/** Where to write a zone's name: the centre of its largest ring's box. */
function anchor(f: Feature, fr: Frame): Pt | null {
  let best: { a: number; c: Pt } | null = null;
  for (const p of parts(f.geometry)) {
    const q = p.pts.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b)).map(([lon, lat]) => px(fr, lon, lat));
    if (!q.length) continue;
    const xs = q.map((v) => v[0]), ys = q.map((v) => v[1]);
    const a = (Math.max(...xs) - Math.min(...xs)) * (Math.max(...ys) - Math.min(...ys));
    if (!best || a > best.a) best = { a, c: [(Math.max(...xs) + Math.min(...xs)) / 2, (Math.max(...ys) + Math.min(...ys)) / 2] };
  }
  return best?.c ?? null;
}
/** The zones coloured by a value, drawn inside a translated group (no legend). */
function choropleth(features: Feature[], fr: Frame, value: (p: Props) => number | null, lo: number, hi: number, tol: number): string {
  const out: string[] = [];
  for (const f of features) {
    const v = value(f.properties ?? {});
    const col = rampColor(v, lo, hi);
    const { d, dots, lines } = pathOf(f, fr, tol);
    if (d) out.push(lines ? `<path d="${d}" fill="none" stroke="${col}" stroke-width="1.6"/>` : `<path d="${d}" fill="${col}" stroke="#ffffff" stroke-width="0.6" stroke-linejoin="round"/>`);
    for (const [x, y] of dots) out.push(`<circle cx="${f1(x)}" cy="${f1(y)}" r="3.2" fill="${col}" stroke="#ffffff" stroke-width="0.8"/>`);
  }
  return out.join('');
}
/** Gradient ids are unique across the figures of one report (they share the page). */
let gradients = 0;
function gradient(colors: string[]): { id: string; defs: string } {
  const id = `gh-ramp-${++gradients}`;
  return { id, defs: `<defs><linearGradient id="${id}">${colors.map((c, i) => `<stop offset="${(i / Math.max(1, colors.length - 1)) * 100}%" stop-color="${c}"/>`).join('')}</linearGradient></defs>` };
}
function legend(x: number, y: number, lo: number, hi: number, fmt: (v: number) => string, title: string, none: string | null): string {
  const g = gradient(RAMP);
  return `<g transform="translate(${x},${y})">${g.defs}`
    + `<text x="0" y="0" fill="${C.ink2}">${esc(clip(title, 60))}</text>`
    + `<rect x="0" y="6" width="160" height="9" rx="2" fill="url(#${g.id})"/>`
    + `<text x="0" y="28" fill="${C.ink}">${esc(fmt(lo))}</text><text x="160" y="28" text-anchor="end" fill="${C.ink}">${esc(fmt(hi))}</text>`
    + (none ? `<rect x="176" y="6" width="12" height="9" rx="2" fill="${NONE}"/><text x="193" y="14" fill="${C.ink2}">${esc(none)}</text>` : '')
    + '</g>';
}
/** A scale bar (km at the map's middle latitude) and a north arrow. */
function scaleBar(fr: Frame, x: number, y: number): string {
  const kmPerPx = (111.32 * Math.cos((fr.lat * Math.PI) / 180)) / fr.k;
  if (!(kmPerPx > 0) || !Number.isFinite(kmPerPx)) return '';
  const target = kmPerPx * 110;
  const p = 10 ** Math.floor(Math.log10(target)), m = target / p;
  const km = (m >= 5 ? 5 : m >= 2 ? 2 : 1) * p, len = km / kmPerPx;
  const lab = km >= 1 ? `${km.toLocaleString('en')} km` : `${Math.round(km * 1000)} m`;
  return `<g transform="translate(${f1(x - len)},${y})"><rect x="0" y="0" width="${f1(len / 2)}" height="4" fill="${C.ink}"/><rect x="${f1(len / 2)}" y="0" width="${f1(len / 2)}" height="4" fill="#ffffff" stroke="${C.ink}" stroke-width="0.8"/>`
    + `<text x="${f1(len)}" y="-4" text-anchor="end" fill="${C.ink}">${lab}</text></g>`;
}
const north = (x: number, y: number) => `<g transform="translate(${x},${y})"><path d="M0,-12L5,2L0,-1L-5,2Z" fill="${C.ink}"/><text x="0" y="13" text-anchor="middle" font-weight="600" fill="${C.ink}">N</text></g>`;

// ── The map of a result: every layer the run made, with what a reader needs to read it ──────────────────────────
/** A picture a step made from a grid (PNG with its corners TL, TR, BR, BL), and how to read its colours. */
interface Picture { label: string; href: string; corners: number[][]; ramp?: { lo: number; hi: number; colors: string[]; unit?: string }; swatches?: { color: string; label: string }[] }
/** Features a step made that carry no value of their own: points, lines or areas drawn over the result. */
interface Overlay { label: string; features: Feature[]; kind: 'point' | 'line' | 'area'; color: string }
interface Zones { features: Feature[]; lo: number; hi: number; fmt: (v: number) => string; title: string; names: { id: string; name: string }[]; gaps: boolean }
export interface MapSources {
  /** The study area's own boundary (a place's outline, or the polygon or line given with the task) and its name. */
  outline?: { geojson: unknown; name: string } | null;
  /** What to put in the figure for a picture's address: the image itself (a data URI) or a link; null leaves it out. */
  image?: (url: string) => string | null;
}
const OVERLAY = ['#1e4fa0', '#6d28d9', '#be185d', '#0e7490', '#374151'];
const AREA = '#0f766e';
const asFeatures = (g: unknown): Feature[] => {
  const x = g as { type?: string; features?: Feature[]; coordinates?: unknown; geometries?: unknown } | null | undefined;
  if (!x) return [];
  if (x.type === 'FeatureCollection') return x.features ?? [];
  if (x.type === 'Feature') return [x as Feature];
  return x.coordinates || x.geometries ? [{ geometry: x as Geometry }] : [];
};
/** Width of a text in pixels, near enough to lay out a legend (CJK characters are square). */
const textW = (s: string, size = 11) => [...s].reduce((a, ch) => a + (ch.charCodeAt(0) > 0x2e7f ? size : size * 0.56), 0);
const lonOf = (fr: Frame, x: number) => x / fr.k + fr.x0;
const latOf = (fr: Frame, y: number) => ((2 * Math.atan(Math.exp((-(y / fr.k + fr.y0) * Math.PI) / 180)) - Math.PI / 2) * 180) / Math.PI;
/** Longitude and latitude along the top and left edges: where on Earth the map is. */
function graticule(fr: Frame): string {
  const out: string[] = [];
  const deg = (v: number, pos: string, neg: string) => `${Math.abs(Math.round(v * 1000) / 1000)}°${v === 0 ? '' : v > 0 ? pos : neg}`;
  const halo = `stroke="#ffffff" stroke-width="2.5" paint-order="stroke" font-size="9" fill="${C.ink2}"`;
  for (const lon of ticks(lonOf(fr, 0), lonOf(fr, fr.w), 4)) {
    const x = (lon - fr.x0) * fr.k;
    if (x < 26 || x > fr.w - 60) continue;
    out.push(`<path d="M${f1(x)},0v5" stroke="${C.ink2}" stroke-width="0.8"/><text x="${f1(x)}" y="15" text-anchor="middle" ${halo}>${deg(lon, 'E', 'W')}</text>`);
  }
  for (const lat of ticks(latOf(fr, fr.h), latOf(fr, 0), 4)) {
    const y = (merc(0, lat)[1] - fr.y0) * fr.k;
    if (y < 24 || y > fr.h - 14) continue;
    out.push(`<path d="M0,${f1(y)}h5" stroke="${C.ink2}" stroke-width="0.8"/><text x="8" y="${f1(y + 3)}" ${halo}>${deg(lat, 'N', 'S')}</text>`);
  }
  return out.join('');
}
/** Names of zones, highest value first, as many as fit without touching each other. */
function zoneNames(z: Zones, fr: Frame): string {
  const placed: [number, number, number, number][] = [];
  const out: string[] = [];
  for (const { id, name } of z.names.slice(0, 400)) {
    if (out.length >= 40) break;
    const f = z.features.find((x) => zoneId(x.properties ?? {}) === id);
    const a = f ? anchor(f, fr) : null;
    if (!a) continue;
    const text = clip(name, 24), w = textW(text, 10) + 6;
    const box: [number, number, number, number] = [a[0] - w / 2, a[1] - 9, a[0] + w / 2, a[1] + 5];
    if (box[0] < 2 || box[2] > fr.w - 2 || box[1] < 16 || box[3] > fr.h - 2) continue;
    if (placed.some((b) => box[0] < b[2] && box[2] > b[0] && box[1] < b[3] && box[3] > b[1])) continue;
    placed.push(box);
    out.push(`<text x="${f1(a[0])}" y="${f1(a[1])}" text-anchor="middle" font-size="10" font-weight="${out.length < 3 ? 600 : 400}" fill="${C.ink}" stroke="#ffffff" stroke-width="3" paint-order="stroke">${esc(text)}</text>`);
  }
  return out.join('');
}
function overlays(layers: Overlay[], fr: Frame, tint: boolean): string {
  const out: string[] = [];
  // Areas under lines under points, so nothing small is covered.
  for (const kind of ['area', 'line', 'point'] as const) for (const l of layers.filter((x) => x.kind === kind)) {
    const r = l.features.length > 1500 ? 1.4 : l.features.length > 300 ? 2.2 : 3.2;
    for (const f of l.features) {
      const { d, dots } = pathOf(f, fr, 0.6);
      if (d) out.push(kind === 'area' ? `<path d="${d}" fill="${tint ? l.color : 'none'}" fill-opacity="0.2" stroke="${l.color}" stroke-width="${tint ? 1 : 1.2}" stroke-linejoin="round"/>` : `<path d="${d}" fill="none" stroke="${l.color}" stroke-width="1.4" stroke-linejoin="round" stroke-linecap="round"/>`);
      for (const [x, y] of dots) out.push(`<circle cx="${f1(x)}" cy="${f1(y)}" r="${r}" fill="${l.color}"${r > 2 ? ' stroke="#ffffff" stroke-width="0.7"' : ''}/>`);
    }
  }
  return out.join('');
}
/** The legend under the map: one entry per thing drawn, wrapped into rows. Returns the drawing and its height. */
function mapLegend(W: number, items: { w: number; h: number; svg: string }[]): { svg: string; h: number } {
  let x = 4, y = 0, row = 0;
  const out: string[] = [];
  for (const it of items) {
    if (x > 4 && x + it.w > W - 4) { x = 4; y += row + 8; row = 0; }
    out.push(`<g transform="translate(${f1(x)},${y})">${it.svg}</g>`);
    x += it.w + 18; row = Math.max(row, it.h);
  }
  return { svg: out.join(''), h: y + row };
}
const scaleItem = (title: string, lo: string, hi: string, colors: string[], none: string | null) => {
  const g = gradient(colors), t = clip(title, 70);
  return { w: Math.max(none ? 196 + textW(none) : 160, textW(t)), h: 40,
    svg: `${g.defs}<text x="0" y="10" fill="${C.ink2}">${esc(t)}</text><rect x="0" y="16" width="160" height="9" rx="2" fill="url(#${g.id})"/>`
      + `<text x="0" y="38" fill="${C.ink}">${esc(lo)}</text><text x="160" y="38" text-anchor="end" fill="${C.ink}">${esc(hi)}</text>`
      + (none ? `<rect x="176" y="16" width="12" height="9" rx="2" fill="${NONE}"/><text x="193" y="24" fill="${C.ink2}">${esc(none)}</text>` : '') };
};
const keyItem = (mark: string, label: string, bold = false) => {
  const t = clip(label, 60);
  return { w: (mark ? 20 : 0) + textW(t) + (bold ? 4 : 0), h: 16, svg: `${mark}<text x="${mark ? 20 : 0}" y="11" fill="${bold ? C.ink2 : C.ink}">${esc(t)}</text>` };
};

/**
 * One map of a result: the picture of a grid (when the run made one) or the zones coloured by their value, every
 * other layer the run made drawn over it (areas, lines, points), and the study area's boundary on top. Around it:
 * a north arrow, a scale bar, longitude and latitude along the edges, and a legend with an entry for each layer.
 */
function layerMap(o: { title: string; zones?: Zones | null; picture?: Picture | null; borders?: Feature[]; over: Overlay[]; outline?: { features: Feature[]; name: string } | null; l: Lang }): string | null {
  const W = 720, zh = o.l === 'zh-CN';
  const corners: Feature[] = o.picture ? [{ geometry: { type: 'Polygon', coordinates: [o.picture.corners] } }] : [];
  // The frame holds the result; the boundary and the other layers are drawn where they fall inside it.
  const main = [...(o.zones?.features ?? []), ...corners];
  const fr = fit(main.length ? main : [...o.over.flatMap((x) => x.features), ...(o.outline?.features ?? [])], W, 460);
  if (!fr) return null;
  const clipId = `gh-map-${++gradients}`;
  const body: string[] = [`<rect width="${W}" height="${f1(fr.h)}" fill="#f6f8f7" rx="6"/>`];
  if (o.picture) {
    const [tl, , br] = o.picture.corners;
    const a = px(fr, tl[0], tl[1]), b = px(fr, br[0], br[1]);
    body.push(`<image href="${esc(o.picture.href)}" x="${f1(a[0])}" y="${f1(a[1])}" width="${f1(b[0] - a[0])}" height="${f1(b[1] - a[1])}" preserveAspectRatio="none"/>`);
    // The zones of the result, as lines: which part of the picture belongs to which zone.
    for (const f of o.borders ?? []) { const { d } = pathOf(f, fr, 0.8); if (d) body.push(`<path d="${d}" fill="none" stroke="${C.ink}" stroke-opacity="0.45" stroke-width="0.6" stroke-linejoin="round"/>`); }
  }
  if (o.zones) body.push(choropleth(o.zones.features, fr, (p) => (typeof p.value === 'number' && Number.isFinite(p.value) ? p.value : null), o.zones.lo, o.zones.hi, 0.7));
  // Areas over a coloured result are drawn as lines only: a tint would change the colours the legend explains.
  const tint = !o.zones && !o.picture;
  body.push(overlays(o.over, fr, tint));
  for (const f of o.outline?.features ?? []) { const { d } = pathOf(f, fr, 0.5); if (d) body.push(`<path d="${d}" fill="none" stroke="#ffffff" stroke-width="3.4" stroke-opacity="0.8" stroke-linejoin="round"/><path d="${d}" fill="none" stroke="${AREA}" stroke-width="1.6" stroke-linejoin="round"/>`); }
  if (o.zones) body.push(zoneNames(o.zones, fr));
  body.push(graticule(fr));

  const items: { w: number; h: number; svg: string }[] = [];
  if (o.zones) items.push(scaleItem(o.zones.title, o.zones.fmt(o.zones.lo), o.zones.fmt(o.zones.hi), RAMP, o.zones.gaps ? (zh ? '无值' : 'no value') : null));
  const p = o.picture;
  if (p?.ramp) {
    const n = (v: number) => new Intl.NumberFormat(o.l, { maximumFractionDigits: Math.abs(v) >= 100 ? 0 : Math.abs(v) >= 10 ? 1 : 2 }).format(v);
    items.push(scaleItem(p.label, n(p.ramp.lo), n(p.ramp.hi), p.ramp.colors, null));
  } else if (p?.swatches?.length) {
    items.push(keyItem('', `${p.label}:`, true));
    for (const s of p.swatches) items.push(keyItem(`<rect x="0" y="2" width="14" height="11" rx="2" fill="${esc(s.color)}" stroke="${C.axis}" stroke-width="0.5"/>`, s.label));
  } else if (p) items.push(keyItem(`<rect x="0" y="2" width="14" height="11" rx="2" fill="${C.ctx}"/>`, p.label));
  if (p && o.borders?.length) items.push(keyItem(`<rect x="1" y="3" width="12" height="9" fill="none" stroke="${C.ink}" stroke-opacity="0.55" stroke-width="0.8"/>`, zh ? `区域界线（${o.borders.length}）` : `Zone borders (${o.borders.length})`));
  for (const x of o.over) {
    const mark = x.kind === 'point' ? `<circle cx="7" cy="8" r="3.4" fill="${x.color}" stroke="#ffffff" stroke-width="0.7"/>`
      : x.kind === 'line' ? `<path d="M0,11L5,5L9,9L14,4" fill="none" stroke="${x.color}" stroke-width="1.6" stroke-linejoin="round"/>`
      : `<rect x="0" y="2" width="14" height="11" rx="2" fill="${tint ? x.color : 'none'}" fill-opacity="0.2" stroke="${x.color}"/>`;
    items.push(keyItem(mark, x.features.length > 1 ? `${x.label} (${x.features.length.toLocaleString('en')})` : x.label));
  }
  if (o.outline?.features.length) items.push(keyItem(`<rect x="1" y="3" width="12" height="9" rx="2" fill="none" stroke="${AREA}" stroke-width="1.6"/>`, zh ? `研究区边界：${o.outline.name}` : `Study area boundary: ${o.outline.name}`));
  const lg = mapLegend(W, items);
  const H = Math.round(fr.h + 12 + lg.h + 4);
  return svgOpen(W, H, o.title) + `<defs><clipPath id="${clipId}"><rect width="${W}" height="${f1(fr.h)}" rx="6"/></clipPath></defs>`
    + `<g clip-path="url(#${clipId})">${body.join('')}</g>` + north(W - 20, 26) + scaleBar(fr, W - 12, fr.h - 12)
    + `<g transform="translate(0,${f1(fr.h + 12)})">${lg.svg}</g></svg>`;
}

/** What a run drew besides its zones: the pictures of its grids and the features without a value of their own. */
function drawn(run: Run, plan: Plan | null | undefined, mainStep: string | null, l: Lang, src: MapSources, cardName: (id: string) => string): { pictures: Picture[]; over: Overlay[] } {
  const zh = l === 'zh-CN';
  type Styled = { classes?: { label: string; label_zh?: string; color: string }[]; ramp?: { lo: number; hi: number; colors: string[]; unit?: string; name?: string }; title?: string; title_zh?: string };
  // A step of a loop ran once per period: its pictures say which.
  const period = (stepId: string): string => {
    for (const g of plan?.groups ?? []) for (const t of g.steps) if (stepId.startsWith(`${t}-`)) {
      const v = g.values.find((x) => String(x).replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, 40) === stepId.slice(t.length + 1));
      if (v !== undefined) return String(v).replace('/', ' – ');
    }
    return '';
  };
  const pictures: (Picture & { looped: boolean })[] = [];
  const over: Overlay[] = [];
  for (const e of run.evidence.filter((x) => !x.replacedBy && x.status === 'ok')) for (const o of Object.values(e.outputs)) {
    const st = o.style as Styled | undefined;
    const pic = o.raster as { url: string; coordinates: number[][] } | undefined;
    if (pic?.url && pic.coordinates?.length === 4) {
      const href = src.image?.(pic.url);
      if (href) {
        const what = (zh ? st?.title_zh ?? st?.title : st?.title) || cardName(e.cardId), when = period(e.stepId);
        const label = `${/^[a-z][a-z]/.test(what) ? what.charAt(0).toUpperCase() + what.slice(1) : what}${st?.ramp?.name && !new RegExp(st.ramp.name, 'i').test(what) ? ` · ${st.ramp.name.toUpperCase()}` : ''}${when ? ` · ${when}` : ''}${st?.ramp?.unit ? ` (${st.ramp.unit})` : ''}`;
        pictures.push({ label, href, corners: pic.coordinates, looped: !!when,
          ...(st?.classes?.length ? { swatches: st.classes.map((c) => ({ color: c.color, label: zh ? c.label_zh ?? c.label : c.label })) }
            : st?.ramp?.colors?.length ? { ramp: st.ramp } : e.cardId.includes('exposure-overlay') ? { swatches: [{ color: '#E5834F', label: what }] } : {}) });
      }
    }
    const feats = ((o.geojson as { features?: Feature[] } | undefined)?.features ?? []).filter((f) => f.geometry);
    if (!feats.length || e.cardId === 'gc:operator/choropleth' || e.stepId === mainStep) continue;
    // Zones with values of an earlier step are that step's result, not a layer of this map.
    if (feats.some((f) => typeof f.properties?.value === 'number')) continue;
    const type = feats[0].geometry?.type ?? '';
    over.push({ label: cardName(e.cardId), features: feats, kind: /Point/.test(type) ? 'point' : /Line/.test(type) ? 'line' : 'area', color: OVERLAY[Math.min(over.length, OVERLAY.length - 1)] });
  }
  // The picture that answers the question first: the last one made outside a loop.
  const lead = [...pictures].reverse().find((x) => !x.looped);
  return { pictures: lead ? [lead, ...pictures.filter((x) => x !== lead)] : pictures, over };
}

/** The map at a few periods on one colour scale: what the map's time player plays. */
function periodMaps(m: ResultModel, fmt: (v: number) => string, title: string, l: Lang): string | null {
  const f = m.frames;
  const feats = (m.geojson?.features ?? []) as Feature[];
  if (!f || f.labels.length < 2 || !feats.length) return null;
  const n = f.labels.length;
  const idx = n <= 6 ? [...Array(n).keys()] : [...new Set(Array.from({ length: 6 }, (_, i) => Math.round((i * (n - 1)) / 5)))];
  const cols = idx.length <= 2 ? 2 : 3, gap = 12, W = 720;
  const cw = (W - gap * (cols - 1)) / cols;
  const fr = fit(feats, cw, cols === 2 ? 300 : 220, 6);
  if (!fr) return null;
  const rows = Math.ceil(idx.length / cols), ch = fr.h + 20;
  // (fr.h is whole pixels, so the figure's size is too.)
  const [lo, hi] = f.domain;
  const cells = idx.map((fi, j) => {
    const x = (j % cols) * (cw + gap), y = Math.floor(j / cols) * (ch + gap);
    return `<g transform="translate(${f1(x)},${f1(y)})"><text x="0" y="12" font-weight="600" fill="${C.ink}">${esc(f.labels[fi])}</text>`
      + `<g transform="translate(0,18)"><rect width="${f1(cw)}" height="${f1(fr.h)}" fill="#f6f8f7" rx="5"/>`
      + choropleth(feats, fr, (p) => { const v = p[`__f${fi}`]; return typeof v === 'number' && Number.isFinite(v) ? v : null; }, lo, hi, 0.9) + '</g></g>';
  }).join('');
  const H = rows * ch + (rows - 1) * gap + 44;
  const gaps = feats.some((x) => idx.some((fi) => { const v = (x.properties ?? {})[`__f${fi}`]; return typeof v !== 'number' || !Number.isFinite(v); }));
  return svgOpen(W, H, title) + cells + legend(4, H - 30, lo, hi, fmt, title, gaps ? (l === 'zh-CN' ? '无值' : 'no value') : null) + '</svg>';
}

// ── Charts ───────────────────────────────────────────────────────────────────
function rankingChart(rows: { name: string; value: number }[], fmt: (v: number) => string, title: string): string {
  const W = 720, LW = 190, VW = 76, rh = 22, top = 6;
  const lo = Math.min(0, ...rows.map((r) => r.value)), hi = Math.max(0, ...rows.map((r) => r.value));
  const sx = (v: number) => LW + ((v - lo) / (hi - lo || 1)) * (W - LW - VW);
  const H = top + rows.length * rh + 8;
  const bars = rows.map((r, i) => {
    const y = top + i * rh, x0 = sx(Math.min(0, r.value)), x1 = sx(Math.max(0, r.value));
    return `<text x="${LW - 8}" y="${y + 14}" text-anchor="end" fill="${C.ink}">${esc(clip(r.name, 30))}</text>`
      + `<rect x="${f1(x0)}" y="${y + 4}" width="${f1(Math.max(1, x1 - x0))}" height="13" rx="3" fill="${i < 3 ? C.mark : C.soft}"/>`
      + `<text x="${f1(x1 + 6)}" y="${y + 14}" fill="${C.ink}">${esc(fmt(r.value))}</text>`;
  }).join('');
  return svgOpen(W, H, title) + `<line x1="${f1(sx(0))}" y1="${top}" x2="${f1(sx(0))}" y2="${H - 6}" stroke="${C.axis}"/>` + bars + '</svg>';
}

/** Axes for x categories / numbers and a y range: grid, tick labels; returns scales. */
function axes(W: number, H: number, ylo: number, yhi: number, fmtY: (v: number) => string, xl: { at: number; text: string }[], m = { l: 56, r: 14, t: 12, b: 30 }) {
  const sy = (v: number) => m.t + (1 - (v - ylo) / (yhi - ylo || 1)) * (H - m.t - m.b);
  const grid = ticks(ylo, yhi).map((v) => `<line x1="${m.l}" x2="${W - m.r}" y1="${f1(sy(v))}" y2="${f1(sy(v))}" stroke="${C.grid}"/><text x="${m.l - 6}" y="${f1(sy(v) + 4)}" text-anchor="end" fill="${C.ink2}">${esc(fmtY(v))}</text>`).join('');
  const xs = xl.map((x) => `<text x="${f1(x.at)}" y="${H - m.b + 16}" text-anchor="middle" fill="${C.ink2}">${esc(x.text)}</text>`).join('');
  return { sy, svg: grid + xs + `<line x1="${m.l}" x2="${W - m.r}" y1="${H - m.b}" y2="${H - m.b}" stroke="${C.axis}"/>`, m };
}

function trendChart(m: ResultModel, fmt: (v: number) => string, title: string, names: { median: string; band: string }): string | null {
  const f = m.frames!;
  const n = f.labels.length, W = 720, H = 260;
  const all = [...f.q1, ...f.q3, ...f.median].filter((v): v is number => v !== null);
  if (!all.length) return null;
  let lo = Math.min(...all), hi = Math.max(...all);
  if (lo === hi) { lo -= 1; hi += 1; }
  const L = 56, R = 14;
  const sx = (i: number) => L + (n === 1 ? 0.5 : i / (n - 1)) * (W - L - R);
  const every = Math.max(1, Math.ceil(n / 9));
  const ax = axes(W, H, lo, hi, fmt, f.labels.map((t, i) => ({ at: sx(i), text: t })).filter((_, i) => i % every === 0 || i === n - 1));
  const pts = (s: (number | null)[]) => s.map((v, i) => (v === null ? null : `${f1(sx(i))},${f1(ax.sy(v))}`)).filter(Boolean) as string[];
  const band = f.q1.map((_, i) => i).filter((i) => f.q1[i] !== null && f.q3[i] !== null);
  const area = band.length > 1 ? `<path d="M${band.map((i) => `${f1(sx(i))},${f1(ax.sy(f.q3[i]!))}`).join('L')}L${[...band].reverse().map((i) => `${f1(sx(i))},${f1(ax.sy(f.q1[i]!))}`).join('L')}Z" fill="${C.wash}"/>` : '';
  const med = pts(f.median);
  const leg = `<g transform="translate(${L},${H - 4})"><line x1="0" x2="18" y1="-4" y2="-4" stroke="${C.median}" stroke-width="2"/><text x="24" y="0" fill="${C.ink2}">${esc(names.median)}</text>`
    + `<rect x="150" y="-9" width="18" height="10" fill="${C.wash}" stroke="${C.soft}"/><text x="174" y="0" fill="${C.ink2}">${esc(names.band)}</text></g>`;
  return svgOpen(W, H + 14, title) + ax.svg + area + (med.length > 1 ? `<polyline points="${med.join(' ')}" fill="none" stroke="${C.median}" stroke-width="2"/>` : '')
    + med.map((p) => `<circle cx="${p.split(',')[0]}" cy="${p.split(',')[1]}" r="2.5" fill="${C.median}"/>`).join('') + leg + '</svg>';
}

function dumbbellChart(rows: { name: string; before: number; after: number }[], from: string, to: string, fmt: (v: number) => string, title: string): string {
  const W = 720, LW = 190, rh = 22, top = 22;
  const vs = rows.flatMap((r) => [r.before, r.after]);
  let lo = Math.min(...vs), hi = Math.max(...vs);
  if (lo === hi) { lo -= 1; hi += 1; }
  const sx = (v: number) => LW + ((v - lo) / (hi - lo)) * (W - LW - 70);
  const H = top + rows.length * rh + 26;
  const grid = ticks(lo, hi).map((v) => `<line x1="${f1(sx(v))}" x2="${f1(sx(v))}" y1="${top - 4}" y2="${H - 22}" stroke="${C.grid}"/><text x="${f1(sx(v))}" y="${H - 8}" text-anchor="middle" fill="${C.ink2}">${esc(fmt(v))}</text>`).join('');
  const body = rows.map((r, i) => {
    const y = top + i * rh + 10;
    return `<text x="${LW - 8}" y="${y + 4}" text-anchor="end" fill="${C.ink}">${esc(clip(r.name, 30))}</text>`
      + `<line x1="${f1(sx(r.before))}" x2="${f1(sx(r.after))}" y1="${y}" y2="${y}" stroke="${C.ctx}" stroke-width="2"/>`
      + `<circle cx="${f1(sx(r.before))}" cy="${y}" r="4.5" fill="#ffffff" stroke="${C.median}" stroke-width="1.5"/><circle cx="${f1(sx(r.after))}" cy="${y}" r="4.5" fill="${C.mark}"/>`;
  }).join('');
  const leg = `<g transform="translate(${LW},12)"><circle cx="0" cy="-4" r="4.5" fill="#ffffff" stroke="${C.median}" stroke-width="1.5"/><text x="9" y="0" fill="${C.ink2}">${esc(from)}</text><circle cx="110" cy="-4" r="4.5" fill="${C.mark}"/><text x="119" y="0" fill="${C.ink2}">${esc(to)}</text></g>`;
  return svgOpen(W, H, title) + grid + leg + body + '</svg>';
}

function scatterChart(pts: { name: string; x: number; y: number; chosen: boolean }[], xl: string, yl: string, fmt: (v: number) => string, title: string, names: { chosen: string; other: string }): string {
  const W = 720, H = 340, L = 64, R = 16, T = 14, B = 46;
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y);
  const pad = (a: number, b: number) => (a === b ? [a - 1, b + 1] : [a - (b - a) * 0.05, b + (b - a) * 0.05]);
  const [x0, x1] = pad(Math.min(...xs), Math.max(...xs)), [y0, y1] = pad(Math.min(...ys), Math.max(...ys));
  const sx = (v: number) => L + ((v - x0) / (x1 - x0)) * (W - L - R), sy = (v: number) => T + (1 - (v - y0) / (y1 - y0)) * (H - T - B);
  const grid = ticks(y0, y1).map((v) => `<line x1="${L}" x2="${W - R}" y1="${f1(sy(v))}" y2="${f1(sy(v))}" stroke="${C.grid}"/><text x="${L - 6}" y="${f1(sy(v) + 4)}" text-anchor="end" fill="${C.ink2}">${esc(fmt(v))}</text>`).join('')
    + ticks(x0, x1, 6).map((v) => `<text x="${f1(sx(v))}" y="${H - B + 16}" text-anchor="middle" fill="${C.ink2}">${esc(fmt(v))}</text>`).join('');
  const dots = [...pts].sort((a, b) => Number(a.chosen) - Number(b.chosen)).map((p) => `<circle cx="${f1(sx(p.x))}" cy="${f1(sy(p.y))}" r="${p.chosen ? 5 : 3.5}" fill="${p.chosen ? C.mark : C.ctx}" stroke="#ffffff" stroke-width="1"/>`).join('');
  // Names of the chosen zones; on the left of the dot when the dot is in the right third, so they stay inside.
  const labels = pts.filter((p) => p.chosen).slice(0, 6).map((p) => { const x = sx(p.x), left = x > L + (W - L - R) * 0.66;
    return `<text x="${f1(left ? x - 7 : x + 7)}" y="${f1(sy(p.y) - 6)}"${left ? ' text-anchor="end"' : ''} fill="${C.ink}" stroke="#ffffff" stroke-width="3" paint-order="stroke">${esc(clip(p.name, 24))}</text>`; }).join('');
  const axl = `<text x="${(L + W - R) / 2}" y="${H - 14}" text-anchor="middle" fill="${C.ink}">${esc(xl)}</text><text transform="translate(14,${(T + H - B) / 2}) rotate(-90)" text-anchor="middle" fill="${C.ink}">${esc(yl)}</text>`;
  const leg = `<g transform="translate(${W - 210},${H - 4})"><circle cx="0" cy="-4" r="5" fill="${C.mark}"/><text x="9" y="0" fill="${C.ink2}">${esc(names.chosen)}</text><circle cx="90" cy="-4" r="3.5" fill="${C.ctx}"/><text x="99" y="0" fill="${C.ink2}">${esc(names.other)}</text></g>`;
  return svgOpen(W, H + 6, title) + grid + `<line x1="${L}" x2="${W - R}" y1="${H - B}" y2="${H - B}" stroke="${C.axis}"/>` + dots + labels + axl + leg + '</svg>';
}

interface ChartData { x: (number | null)[]; xLabel?: string; yLabel?: string; series: { name: string; y: (number | null)[] }[] }
function lineChart(d: ChartData, fmt: (v: number) => string, title: string, seriesName: (n: string) => string): string | null {
  const W = 720, H = 250, L = 56, R = 14;
  const xs = d.x.filter((v): v is number => v !== null && Number.isFinite(v));
  const ys = d.series.flatMap((s) => s.y).filter((v): v is number => v !== null && Number.isFinite(v));
  if (xs.length < 2 || !ys.length) return null;
  let lo = Math.min(...ys), hi = Math.max(...ys);
  if (lo === hi) { lo -= 1; hi += 1; }
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  const sx = (v: number) => L + ((v - x0) / (x1 - x0 || 1)) * (W - L - R);
  const ax = axes(W, H, lo, hi, fmt, ticks(x0, x1, 6).map((v) => ({ at: sx(v), text: String(Math.round(v * 100) / 100) })));
  const lines = d.series.slice(0, 4).map((s, i) => {
    const p = s.y.map((v, j) => (v === null || d.x[j] === null ? null : `${f1(sx(d.x[j]!))},${f1(ax.sy(v))}`)).filter(Boolean);
    return `<polyline points="${p.join(' ')}" fill="none" stroke="${SERIES[i]}" stroke-width="2"${DASH[i] ? ` stroke-dasharray="${DASH[i]}"` : ''}/>`;
  }).join('');
  const leg = d.series.slice(0, 4).map((s, i) => `<g transform="translate(${L + i * 170},${H + 8})"><line x1="0" x2="18" y1="-4" y2="-4" stroke="${SERIES[i]}" stroke-width="2"${DASH[i] ? ` stroke-dasharray="${DASH[i]}"` : ''}/><text x="24" y="0" fill="${C.ink2}">${esc(clip(seriesName(s.name), 24))}</text></g>`).join('');
  const labs = `${d.xLabel ? `<text x="${W - R}" y="${H - 2}" text-anchor="end" fill="${C.ink2}">${esc(d.xLabel)}</text>` : ''}${d.yLabel ? `<text x="${L}" y="9" fill="${C.ink2}">${esc(d.yLabel)}</text>` : ''}`;
  return svgOpen(W, H + 14, title) + ax.svg + lines + labs + leg + '</svg>';
}

// ── The whole Story panel of one run ───────────────────────────────────────────
export function runFigures(run: Run, plan: Plan | null | undefined, opts: { lang?: string; cardName?: (id: string) => string; checks?: { ok: number; total: number; criteria?: string } } & MapSources): ResultFigures | null {
  const l: Lang = opts.lang === 'zh-CN' ? 'zh-CN' : 'en';
  const zh = l === 'zh-CN';
  const m = resultModel(run, plan ?? null, { zh, cardName: opts.cardName });
  const layers = drawn(run, plan, m.stepId, l, opts, (id) => opts.cardName?.(id) || id.split('/').pop() || id);
  const outline = opts.outline && asFeatures(opts.outline.geojson).length ? { features: asFeatures(opts.outline.geojson), name: opts.outline.name } : null;
  if (!m.zones.length && !m.charts.length && !layers.pictures.length && !layers.over.length) return null;
  // Number formats as on the dashboard (useFormats).
  const nf = (o: Intl.NumberFormatOptions) => new Intl.NumberFormat(l, o);
  const plain = (v: number) => nf({ maximumFractionDigits: Math.abs(v) >= 100 ? 0 : Math.abs(v) >= 10 ? 1 : 2 }).format(v);
  const pct = (v: number) => nf({ style: 'percent', maximumFractionDigits: 1 }).format(v);
  const value = (v: number) => (m.ratio ? pct(v) : plain(v));
  const frame = (v: number) => (m.frames?.percent ? pct(v) : plain(v));
  const axis = (v: number) => (m.frames?.percent ? pct(v) : Math.abs(v) >= 10000 ? nf({ notation: 'compact', maximumFractionDigits: 1 }).format(v) : plain(v));
  const what = [m.label, m.unit && !m.ratio && !m.unit.includes(m.label) ? m.unit : ''].filter(Boolean).join(' · ');

  const story = storyOf(m, value, frame).map((p) => ({
    key: p.key, title: tr(l, `st.${p.key}`),
    // The dashboard's time caption tells the reader to use the time player; a report shows the periods as maps instead.
    caption: p.key === 'time' ? sentences(tr(l, 'st.cap.time', p.vars))[0] : tr(l, `st.cap.${p.key}`, p.vars),
  }));

  const ranked = m.zones.filter((z): z is typeof z & { value: number } => z.value !== null);
  const vals = ranked.map((z) => z.value).sort((a, b) => a - b);
  const median = vals.length ? vals[Math.floor((vals.length - 1) / 2)] : null;
  const unit = m.unit && !m.ratio ? ` ${m.unit}` : '';
  const tiles: ResultFigures['tiles'] = [];
  if (ranked.length) {
    tiles.push({ label: tr(l, 'rb.k.zones'), value: nf({}).format(ranked.length) });
    if (median !== null) tiles.push({ label: tr(l, 'rb.k.median'), value: value(median) + unit });
    tiles.push({ label: tr(l, 'rb.k.high'), value: value(ranked[0].value) + unit, sub: ranked[0].name });
    tiles.push({ label: tr(l, 'rb.k.low'), value: value(ranked[ranked.length - 1].value) + unit, sub: ranked[ranked.length - 1].name });
  }
  if (opts.checks) tiles.push({ label: tr(l, 'rb.k.checks'), value: `${opts.checks.ok}/${opts.checks.total}`, sub: opts.checks.criteria });

  const figures: Figure[] = [];
  const add = (kind: Figure['kind'], title: string, sub: string | undefined, svg: string | null) => { if (svg) figures.push({ id: `${run.id}-${figures.length + 1}`, kind, title, sub, svg }); };
  const mapTitle = what || tr(l, 'ac.value');
  // The map by zone, then a map for each picture of a grid: every layer the run made is on one of them.
  const zoneFeats = ((m.geojson?.features ?? []) as Feature[]).filter((x) => x.geometry);
  const zoneVals = ranked.map((z) => z.value);
  const zones: Zones | null = zoneFeats.length && zoneVals.length
    ? { features: zoneFeats, lo: Math.min(...zoneVals), hi: Math.max(...zoneVals), fmt: value, title: mapTitle, names: ranked.map((z) => ({ id: z.id, name: z.name })), gaps: m.zones.some((z) => z.value === null) } : null;
  if (zones) add('map', zh ? '地图' : 'Map', mapTitle, layerMap({ title: mapTitle, zones, over: layers.over, outline, l }));
  const MAX_PICTURES = 8;
  for (const p of layers.pictures.slice(0, MAX_PICTURES)) add('map', zh ? '地图' : 'Map', p.label, layerMap({ title: p.label, picture: p, borders: zoneFeats, over: layers.over, outline, l }));
  if (!zones && !layers.pictures.length && layers.over.length) add('map', zh ? '地图' : 'Map', layers.over.map((x) => x.label).join(' · '), layerMap({ title: mapTitle, over: layers.over, outline, l }));
  const f = m.frames;
  if (f && f.labels.length >= 2) add('maps', zh ? (f.kind === 'change' ? '两个时期的地图' : '各时期的地图') : f.kind === 'change' ? 'Map in both periods' : 'Map by period',
    [f.label, f.unit].filter(Boolean).join(' · ') + (f.labels.length > 6 ? ` · ${zh ? `${f.labels.length} 期中的 6 期` : `6 of ${f.labels.length} periods`}` : ''), periodMaps(m, axis, [f.label, f.unit].filter(Boolean).join(' · ') || mapTitle, l));
  if (ranked.length > 1) add('ranking', tr(l, 'rb.ranking'), [what, ranked.length > 12 ? (zh ? `前 12 / 共 ${ranked.length}` : `top 12 of ${ranked.length}`) : ''].filter(Boolean).join(' · '),
    rankingChart(ranked.slice(0, 12).map((z) => ({ name: z.name, value: z.value })), value, tr(l, 'rb.ranking')));
  if (f && f.kind !== 'change' && f.labels.length >= 3) add('trend', tr(l, 'rb.overTime'), [f.label, f.unit].filter(Boolean).join(' · '), trendChart(m, axis, tr(l, 'rb.overTime'), { median: tr(l, 'rb.median'), band: tr(l, 'rb.band') }));
  if (m.change && m.change.before.size > 0) {
    const rows = [...m.zones].filter((z) => m.change!.before.has(z.id) && m.change!.after.has(z.id)).sort((a, b) => Math.abs(b.value ?? 0) - Math.abs(a.value ?? 0)).slice(0, 12)
      .map((z) => ({ name: z.name, before: m.change!.before.get(z.id)!, after: m.change!.after.get(z.id)! }));
    if (rows.length) add('change', tr(l, 'rb.beforeAfter'), [f?.label, `${m.change.from} → ${m.change.to}`].filter(Boolean).join(' · '), dumbbellChart(rows, m.change.from, m.change.to, axis, tr(l, 'rb.beforeAfter')));
  }
  if (m.criteria) add('criteria', tr(l, 'rb.criteria'), `${m.criteria.labels[0]} · ${m.criteria.labels[1]}`,
    scatterChart(m.criteria.zones.map((z) => ({ name: z.name, x: z.c[0], y: z.c[1], chosen: z.selected })), m.criteria.labels[0], m.criteria.labels[1], axis, tr(l, 'rb.criteria'), { chosen: tr(l, 'rb.chosen'), other: tr(l, 'rb.other') }));
  for (const c of m.charts) {
    const name = opts.cardName?.(c.cardId) || c.cardId;
    add('chart', name, c.stepId, lineChart(c.data as ChartData, axis, name, (s) => { const k = `dv.${s}`; const v = tr(l, k); return v === k ? s : v; }));
  }

  // Every zone, as the dashboard's table: the result, the periods, before and after, the criteria.
  const columns = [tr(l, 'ac.zone'), [m.label || tr(l, 'ac.value'), m.unit && !m.ratio ? `(${m.unit})` : ''].filter(Boolean).join(' ')];
  const numeric = [false, true];
  const showFrames = f && f.kind !== 'change' ? (f.labels.length <= 12 ? f.labels.map((_, i) => i) : [0, f.labels.length - 1]) : [];
  for (const i of showFrames) { columns.push(f!.labels[i]); numeric.push(true); }
  if (m.change) { columns.push(m.change.from, m.change.to); numeric.push(true, true); }
  const crit = m.criteria ? new Map(m.criteria.zones.map((z) => [z.id, z.c])) : null;
  for (const c of m.criteria?.labels ?? []) { columns.push(c); numeric.push(true); }
  const cell = (v: number | null | undefined, g: (v: number) => string) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : g(v));
  const rows = m.zones.map((z) => [
    z.name, cell(z.value, value),
    ...showFrames.map((i) => cell(f!.values.get(z.id)?.[i], frame)),
    ...(m.change ? [cell(m.change.before.get(z.id), axis), cell(m.change.after.get(z.id), axis)] : []),
    ...(m.criteria ? m.criteria.labels.map((_, i) => cell(crit?.get(z.id)?.[i], axis)) : []),
  ]);
  return { story, tiles, figures, table: { columns, numeric, rows, total: rows.length } };
}
