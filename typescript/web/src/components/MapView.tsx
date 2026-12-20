import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useI18n } from '../i18n/index.ts';
import * as maplibregl from 'maplibre-gl';
import type { GeoJSONSource, ImageSource, LngLatBoundsLike } from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';

// MapLibre finds its worker next to its own module. That holds in dev (the module is served from node_modules), but a
// build folds MapLibre into the app bundle and the worker file is not there; the build emits it and names it here.
if (import.meta.env.PROD) maplibregl.setWorkerUrl(workerUrl);

export interface MapLayer {
  id: string;
  geojson?: unknown;
  /** fill: polygons; line: lines/outlines; circle: points; choropleth: polygons coloured by properties.value; raster: PNG overlay */
  style: 'fill' | 'line' | 'outline' | 'circle' | 'choropleth' | 'raster';
  /** For style 'raster': image URL and its corners (TL, TR, BR, BL) in WGS84. */
  image?: { url: string; coordinates: number[][] };
  color?: string;
  label?: string;
  /** Choropleth: show values as percentages in the legend. */
  percent?: boolean;
  /** Choropleth: the property coloured (default "value"; a time player switches it to "__f0", "__f1" …). */
  valueKey?: string;
  /** Choropleth: a fixed colour scale (e.g. over every period), else the range of the values shown. */
  domain?: [number, number];
  /** Circle: points can be pointed at and clicked like choropleth zones (tooltip via `describe`, `onPick` by `id`). */
  pickable?: boolean;
  /** Raster: the colour scale of the picture (values at its ends, colours light to dark, unit). */
  ramp?: { lo: number; hi: number; colors: string[]; unit?: string };
  /** Raster: the classes of the picture, each with its colour (a classification, a yes/no extent). */
  swatches?: { color: string; label: string }[];
  /** Starts hidden; "Show on map" puts it on the map. */
  off?: boolean;
  /** Circle: size by this numeric property (square-root scale, e.g. population), else a fixed small dot. */
  sizeBy?: string;
  /** Choropleth: one colour per class (five classes, a fifth of the zones in each) instead of a smooth scale. */
  classes?: boolean;
  /** Raster and choropleth: how solid the picture is drawn (0–1), else the default of its style. */
  opacity?: number;
}

/** What the pointer is over: a zone of a choropleth, by its `id` property. */
export interface MapTip { title: string; value: string; sub?: string }

const BASEMAPS: Record<string, { tiles: string[]; attribution: string }> = {
  osm: { tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'], attribution: '© OpenStreetMap contributors' },
};

const RAMP = ['#FDE7D6', '#F7B98C', '#EC8A4F', '#C9531A', '#86300E'];
const fmt = (v: number, percent?: boolean) => (percent ? `${(v * 100).toFixed(v < 0.1 ? 1 : 0)}%` : Math.abs(v) >= 1000 ? Math.round(v).toLocaleString() : Math.abs(v) >= 10 ? v.toFixed(0) : v.toPrecision(2));
const range = (l: MapLayer): [number, number] => {
  if (l.domain) return l.domain;
  const k = l.valueKey ?? 'value';
  const vals = ((l.geojson as { features?: { properties?: Record<string, unknown> }[] })?.features ?? []).map((f) => f.properties?.[k]).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
  return vals.length ? [Math.min(...vals), Math.max(...vals)] : [0, 1];
};
/**
 * Where the classes of a choropleth start (four values between its five colours): a fifth of the zones in each
 * class. Over a fixed scale (every period shares it), or when too many zones share a value for that, classes of
 * equal width instead.
 */
export const classBreaks = (l: MapLayer): number[] => {
  const [lo, hi] = range(l);
  const even = [1, 2, 3, 4].map((i) => lo + ((hi - lo) * i) / 5);
  if (l.domain) return even;
  const k = l.valueKey ?? 'value';
  const vals = ((l.geojson as { features?: { properties?: Record<string, unknown> }[] })?.features ?? []).map((f) => f.properties?.[k]).filter((v): v is number => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  const q = [1, 2, 3, 4].map((i) => vals[Math.min(vals.length - 1, Math.floor((vals.length * i) / 5))]);
  return vals.length >= 5 && q.every((v, i) => v > (i ? q[i - 1] : lo)) ? q : even;
};
/** Fill colour of a choropleth: the ramp over its domain; zones without a value (in this period) stay grey. */
const choroplethPaint = (l: MapLayer) => {
  const [lo, hi0] = range(l);
  const hi = Math.max(hi0, lo + 1e-9);
  const k = l.valueKey ?? 'value';
  if (l.classes && hi0 > lo) {
    const b = classBreaks(l);
    return ['case', ['==', ['typeof', ['get', k]], 'number'], ['step', ['get', k], RAMP[0], ...b.flatMap((v, i) => [v, RAMP[i + 1]])], '#dfe3e1'];
  }
  const stops = RAMP.flatMap((c, i) => [lo + ((hi - lo) * i) / (RAMP.length - 1), c]);
  return ['case', ['==', ['typeof', ['get', k]], 'number'], ['interpolate', ['linear'], ['get', k], ...stops], '#dfe3e1'];
};
const HL = '#1d4ed8';
/** Room for the controls over the map's top edge and the legend at its foot. */
const FIT_PAD = { top: 52, bottom: 30, left: 28, right: 28 };

/** MapLibre view standing in for the GeoMCP / GeoLibre map service. */
/** cooperative: in a scrolling page the wheel scrolls the page; ⌘/Ctrl + wheel (or two fingers) moves the map. */
/**
 * Linked views: `selected` zones are outlined, the `hovered` one too; pointing at a zone calls `onHover` and shows
 * `describe` as a tooltip, clicking calls `onPick` (null on empty map). `children` float over the map (a time bar).
 */
export function MapView({ layers, bbox, onMove, height = 360, legend = true, cooperative = false, drawBox = false, onBox, selected, hovered, onHover, onPick, describe, children }: { layers: MapLayer[]; bbox?: number[]; onMove?: (bbox: [number, number, number, number]) => void; height?: number | string; legend?: boolean; cooperative?: boolean; drawBox?: boolean; onBox?: (bbox: [number, number, number, number]) => void; selected?: string[]; hovered?: string | null; onHover?: (id: string | null) => void; onPick?: (id: string | null) => void; describe?: (props: Record<string, unknown>, layer: MapLayer) => MapTip | null; children?: ReactNode }) {
  const { t } = useI18n();
  const el = useRef<HTMLDivElement>(null);
  const [tip, setTip] = useState<(MapTip & { x: number; y: number }) | null>(null);
  // Layers the reader switched from their starting state (see `off`) with "Show on map".
  const [flipped, setFlipped] = useState<Set<string>>(new Set());
  const isOff = (l: MapLayer) => !!l.off !== flipped.has(l.id);
  const all = layers;
  // How the reader asked the result to be drawn (the "Show on map" control): colour classes and how solid.
  const [classes, setClasses] = useState(false);
  const [alpha, setAlpha] = useState<number | null>(null);
  const [vizOpen, setVizOpen] = useState(false);
  layers = useMemo(() => {
    const on = all.some(isOff) ? all.filter((l) => !isOff(l)) : all;
    if (!classes && alpha === null) return on;
    return on.map((l) => (l.style === 'choropleth' ? { ...l, classes, opacity: alpha ?? undefined } : l.style === 'raster' ? { ...l, opacity: alpha ?? undefined } : l));
  }, [all, flipped, classes, alpha]);
  const live = useRef({ layers, onHover, onPick, describe, drawBox, selected, hovered });
  live.current = { layers, onHover, onPick, describe, drawBox, selected, hovered };
  const map = useRef<maplibregl.Map | null>(null);
  const ready = useRef(false);
  /** The area the map was last fitted to; null once the reader moved the map. */
  const fitted = useRef<number[] | null>(bbox ?? null);
  const pending = useRef<MapLayer[]>(layers);
  const moveRef = useRef(onMove);
  moveRef.current = onMove;
  const boxRef = useRef(onBox);
  boxRef.current = onBox;

  // Drawing a box: drag on the map (panning is off meanwhile); the box is reported in lon/lat.
  useEffect(() => {
    const m = map.current;
    if (!m || !drawBox) return;
    const canvas = m.getCanvasContainer();
    canvas.style.cursor = 'crosshair';
    m.dragPan.disable();
    m.boxZoom.disable();
    let start: maplibregl.LngLat | null = null;
    const rect = (a: maplibregl.LngLat, b: maplibregl.LngLat) => ({ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[a.lng, a.lat], [b.lng, a.lat], [b.lng, b.lat], [a.lng, b.lat], [a.lng, a.lat]]] } });
    const clear = () => { for (const id of ['draw-box-f', 'draw-box-l']) if (m.getLayer(id)) m.removeLayer(id); if (m.getSource('draw-box')) m.removeSource('draw-box'); };
    const show = (a: maplibregl.LngLat, b: maplibregl.LngLat) => {
      const src = m.getSource('draw-box') as GeoJSONSource | undefined;
      if (src) { src.setData(rect(a, b) as never); return; }
      m.addSource('draw-box', { type: 'geojson', data: rect(a, b) as never });
      m.addLayer({ id: 'draw-box-f', type: 'fill', source: 'draw-box', paint: { 'fill-color': '#2563EB', 'fill-opacity': 0.12 } });
      m.addLayer({ id: 'draw-box-l', type: 'line', source: 'draw-box', paint: { 'line-color': '#2563EB', 'line-width': 2 } });
    };
    const down = (e: maplibregl.MapMouseEvent) => { start = e.lngLat; };
    const move = (e: maplibregl.MapMouseEvent) => { if (start) show(start, e.lngLat); };
    const up = (e: maplibregl.MapMouseEvent) => {
      if (!start) return;
      const a = start, b = e.lngLat;
      start = null;
      clear();
      const pa = m.project(a), pb = m.project(b);
      if (Math.abs(pa.x - pb.x) < 8 || Math.abs(pa.y - pb.y) < 8) return; // a click, not a box
      const r = (x: number) => Math.round(x * 1e4) / 1e4;
      boxRef.current?.([r(Math.min(a.lng, b.lng)), r(Math.min(a.lat, b.lat)), r(Math.max(a.lng, b.lng)), r(Math.max(a.lat, b.lat))]);
    };
    m.on('mousedown', down);
    m.on('mousemove', move);
    m.on('mouseup', up);
    return () => {
      m.off('mousedown', down); m.off('mousemove', move); m.off('mouseup', up);
      clear();
      m.dragPan.enable(); m.boxZoom.enable();
      canvas.style.cursor = '';
    };
  }, [drawBox]);

  useEffect(() => {
    const b = BASEMAPS.osm;
    const m = new maplibregl.Map({
      container: el.current!,
      style: { version: 8, sources: { base: { type: 'raster', tiles: b.tiles, tileSize: 256, attribution: b.attribution } }, layers: [{ id: 'base', type: 'raster', source: 'base', paint: { 'raster-saturation': -1, 'raster-contrast': -0.25, 'raster-brightness-min': 0.18, 'raster-opacity': 0.9 } }] },
      bounds: (bbox as LngLatBoundsLike) ?? [114.2, 30.5, 114.4, 30.66],
      fitBoundsOptions: { padding: FIT_PAD, maxZoom: 13 },
      renderWorldCopies: false,
      cooperativeGestures: cooperative,
      attributionControl: { compact: true },
    });
    m.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-right');
    m.on('load', () => {
      ready.current = true;
      sync(m, pending.current);
      highlight(m, pending.current, live.current.selected ?? [], live.current.hovered ?? null);
    });
    m.on('moveend', () => {
      const b = m.getBounds();
      moveRef.current?.([b.getWest(), b.getSouth(), b.getEast(), b.getNorth()]);
    });
    // Pointing at and clicking zones of the choropleths (linked to the dashboard's charts and table).
    const zoneAt = (e: maplibregl.MapMouseEvent) => {
      const ids = live.current.layers.flatMap((l) => (l.style === 'choropleth' ? [`gh-${l.id}-f`] : l.style === 'circle' && l.pickable ? [`gh-${l.id}-c`] : [])).filter((id) => m.getLayer(id));
      if (!ids.length) return null;
      const f = m.queryRenderedFeatures(e.point, { layers: ids })[0];
      if (!f) return null;
      const layer = live.current.layers.find((l) => `gh-${l.id}-f` === f.layer.id || `gh-${l.id}-c` === f.layer.id);
      return layer ? { props: (f.properties ?? {}) as Record<string, unknown>, layer } : null;
    };
    let lastHover: string | null = null;
    m.on('mousemove', (e) => {
      if (live.current.drawBox) return;
      const z = zoneAt(e);
      const id = z ? String(z.props.id ?? '') || null : null;
      m.getCanvas().style.cursor = z ? 'pointer' : '';
      if (id !== lastHover) { lastHover = id; live.current.onHover?.(id); }
      const d = z ? (live.current.describe?.(z.props, z.layer) ?? defaultTip(z.props, z.layer)) : null;
      setTip(d ? { ...d, x: e.point.x, y: e.point.y } : null);
    });
    m.on('mouseout', () => { setTip(null); if (lastHover) { lastHover = null; live.current.onHover?.(null); } });
    m.on('click', (e) => {
      if (live.current.drawBox || !live.current.onPick) return;
      const z = zoneAt(e);
      live.current.onPick(z ? String(z.props.id ?? '') || null : null);
    });
    map.current = m;
    // The map may be hidden (workbench canvas view) and shown again, or its panel resized: redraw at the new size.
    // A panel that opens after a result arrived (Results under the map) changes the map's size: the area it was
    // fitted to is fitted again, unless the reader has moved the map themselves since.
    m.on('dragend', () => { fitted.current = null; });
    m.on('zoomend', (e) => { if ((e as { originalEvent?: unknown }).originalEvent) fitted.current = null; });
    const ro = new ResizeObserver(() => {
      if (!el.current || el.current.clientWidth === 0) return;
      m.resize();
      if (fitted.current) m.fitBounds(fitted.current as LngLatBoundsLike, { padding: FIT_PAD, duration: 0, maxZoom: 13 });
    });
    ro.observe(el.current!);
    return () => { ro.disconnect(); m.remove(); map.current = null; ready.current = false; };
  }, []);

  useEffect(() => {
    pending.current = layers;
    if (map.current && ready.current) sync(map.current, layers);
  }, [layers]);

  useEffect(() => {
    if (!bbox || !map.current) return;
    fitted.current = bbox;
    map.current.fitBounds(bbox as LngLatBoundsLike, { padding: FIT_PAD, duration: 400, maxZoom: 13 });
  }, [bbox?.join(',')]);

  // Outline the selected and the hovered zones on every choropleth.
  const selKey = (selected ?? []).join('|');
  useEffect(() => {
    const m = map.current;
    if (!m || !ready.current) return;
    highlight(m, layers, selected ?? [], hovered ?? null);
  }, [selKey, hovered, layers]);

  // The legend explains what is on the map now: a picture put away with "Show on map" leaves it too.
  const shown = all.filter((l) => l.label && !isOff(l));
  // Every picture of the result (a raster, or a map by zone) that can be put on the map, and the one that is.
  const views = all.filter((l) => l.label && (l.style === 'raster' || l.style === 'choropleth'));
  const onNow = views.filter((l) => !isOff(l));
  /** Put one picture on the map and the others away (null: none of them). */
  const showOnly = (id: string | null) => setFlipped((f) => {
    const n = new Set(f);
    for (const l of views) { const want = l.id !== id; if ((!!l.off !== n.has(l.id)) !== want) { if (n.has(l.id)) n.delete(l.id); else n.add(l.id); } }
    return n;
  });
  const zoneView = onNow.find((l) => l.style === 'choropleth');
  return (
    <div className={`mapbox${children ? ' with-bar' : ''}`} style={{ height }}>
      <div ref={el} className="map" style={{ height: '100%' }} role="region" aria-label="Map" />
      {tip && (
        <div className="maptip" style={{ left: tip.x, top: tip.y }} role="tooltip">
          <b>{tip.value}</b>
          <span>{tip.title}</span>
          {tip.sub && <span className="muted">{tip.sub}</span>}
        </div>
      )}
      {children}
      {legend && views.length > 0 && (
        <div className={`mapviz${vizOpen ? ' open' : ''}`}>
          <button className="btn sm" aria-expanded={vizOpen} onClick={() => setVizOpen((o) => !o)} title={t('map.showHint')}>{t('map.show')}{onNow.length === 1 ? <span className="muted ellip">{onNow[0].label}</span> : null}<span aria-hidden="true">▾</span></button>
          {vizOpen && (
            <div className="mapviz-pop" role="group" aria-label={t('map.show')}>
              <div className="stack-s" role="radiogroup" aria-label={t('map.show')}>
                {views.map((l) => (
                  <label key={l.id} className="mapviz-opt" title={l.label}>
                    <input type="radio" name="mapviz" checked={onNow.length === 1 && onNow[0].id === l.id} onChange={() => showOnly(l.id)} />
                    <span className="ellip">{l.label}</span>
                    <span className="xs muted">{t(l.style === 'raster' ? 'map.asRaster' : 'map.asZones')}</span>
                  </label>
                ))}
                <label className="mapviz-opt"><input type="radio" name="mapviz" checked={onNow.length === 0} onChange={() => showOnly(null)} /><span>{t('map.none')}</span></label>
              </div>
              {zoneView && (
                <div className="row between" style={{ gap: 8 }}>
                  <span className="xs muted">{t('map.colours')}</span>
                  <div className="seg">
                    <button aria-pressed={!classes} onClick={() => setClasses(false)}>{t('map.smooth')}</button>
                    <button aria-pressed={classes} onClick={() => setClasses(true)}>{t('map.classes')}</button>
                  </div>
                </div>
              )}
              {onNow.length > 0 && (
                <label className="row between" style={{ gap: 8 }}>
                  <span className="xs muted">{t('map.opacity')}</span>
                  <input type="range" min={20} max={100} step={5} value={Math.round((alpha ?? (zoneView ? 0.72 : 0.85)) * 100)} onChange={(e) => setAlpha(Number(e.target.value) / 100)} aria-label={t('map.opacity')} />
                </label>
              )}
            </div>
          )}
        </div>
      )}
      {legend && shown.length > 0 && (
        <div className="legend" aria-label="Legend">
          {shown.map((l) => {
            if (l.style === 'choropleth') {
              const [lo, hi] = range(l);
              return (
                <span key={l.id} className="stack-s" style={{ gap: 3 }}>
                  <span className="lg-t" title={l.label}>{l.label}</span>
                  <span className={`ramp${classes ? ' cls' : ''}`} title={classes ? [lo, ...classBreaks({ ...l, classes: true }), hi].map((v) => fmt(v, l.percent)).join(' · ') : undefined}><span className="tnum">{fmt(lo, l.percent)}</span>{RAMP.map((c) => <i key={c} style={{ background: c }} />)}<span className="tnum">{fmt(hi, l.percent)}</span></span>
                  {classes && <span className="xs muted tnum">{classBreaks({ ...l, classes: true }).map((v) => fmt(v, l.percent)).join(' · ')}</span>}
                </span>
              );
            }
            if (l.style === 'raster' && l.swatches?.length) {
              return (
                <span key={l.id} className="stack-s" style={{ gap: 3 }}>
                  <span className="lg-t" title={l.label}>{l.label}</span>
                  <span className="lg-classes">{l.swatches.map((c) => <span key={c.label}><i style={{ background: c.color }} />{c.label}</span>)}</span>
                </span>
              );
            }
            if (l.style === 'raster' && l.ramp) {
              return (
                <span key={l.id} className="stack-s" style={{ gap: 3 }}>
                  <span className="lg-t" title={l.label}>{l.label}</span>
                  <span className="ramp"><span className="tnum">{fmt(l.ramp.lo)}</span>{l.ramp.colors.map((c) => <i key={c} style={{ background: c }} />)}<span className="tnum">{fmt(l.ramp.hi)}</span>{l.ramp.unit && <span className="muted">{l.ramp.unit}</span>}</span>
                </span>
              );
            }
            const sw = l.style === 'raster' ? (l.color ?? '#EC8A4F') : l.color ?? '#0F766E';
            return <span key={l.id}><i style={l.style === 'line' || l.style === 'outline' ? { border: `2px ${l.style === 'line' ? 'dashed' : 'solid'} ${sw}`, background: 'transparent' } : { background: sw }} />{l.label}</span>;
          })}
        </div>
      )}
    </div>
  );
}

function defaultTip(p: Record<string, unknown>, l: MapLayer): MapTip | null {
  const v = p[l.valueKey ?? 'value'];
  return { title: String(p.name_en ?? p.name ?? p.id ?? ''), value: typeof v === 'number' ? fmt(v, l.percent) : '—' };
}

function highlight(m: maplibregl.Map, layers: MapLayer[], selected: string[], hovered: string | null) {
  for (const l of layers) {
    if (l.style !== 'choropleth' && !(l.style === 'circle' && l.pickable)) continue;
    const sid = `gh-${l.id}`;
    if (m.getLayer(`${sid}-sel`)) m.setFilter(`${sid}-sel`, ['in', ['to-string', ['get', 'id']], ['literal', selected]] as never);
    if (m.getLayer(`${sid}-hov`)) m.setFilter(`${sid}-hov`, ['==', ['to-string', ['get', 'id']], hovered ?? '\u0000'] as never);
  }
}

/** Per map: the data and paint last given to each source, so a new period repaints instead of reloading the data. */
const given = new WeakMap<maplibregl.Map, Map<string, { data: unknown; paint: string }>>();

function sync(m: maplibregl.Map, layers: MapLayer[]) {
  const seen = given.get(m) ?? new Map();
  given.set(m, seen);
  const want = new Set(layers.map((l) => `gh-${l.id}`));
  for (const lyr of m.getStyle().layers ?? []) {
    const src = (lyr as { source?: string }).source;
    if (lyr.id.startsWith('gh-') && !want.has(src ?? '')) m.removeLayer(lyr.id);
  }
  for (const id of Object.keys(m.getStyle().sources ?? {})) if (id.startsWith('gh-') && !want.has(id)) { m.removeSource(id); seen.delete(id); }

  for (const l of layers) {
    const sid = `gh-${l.id}`;
    if (l.style === 'raster') {
      if (!l.image) continue;
      const img = m.getSource(sid) as ImageSource | undefined;
      if (img) {
        img.updateImage({ url: l.image.url, coordinates: l.image.coordinates as never });
        if (m.getLayer(`${sid}-r`)) m.setPaintProperty(`${sid}-r`, 'raster-opacity', l.opacity ?? 0.85);
        continue;
      }
      m.addSource(sid, { type: 'image', url: l.image.url, coordinates: l.image.coordinates as never });
      // Under the outlines and points already drawn, so the area's edge and the features stay readable on the image.
      const above = (m.getStyle().layers ?? []).find((x) => x.id.startsWith('gh-') && x.type !== 'raster')?.id;
      m.addLayer({ id: `${sid}-r`, type: 'raster', source: sid, paint: { 'raster-opacity': l.opacity ?? 0.85, 'raster-resampling': 'nearest' } }, above);
      continue;
    }
    const src = m.getSource(sid) as GeoJSONSource | undefined;
    if (src) {
      const prev = seen.get(sid);
      if (prev?.data !== l.geojson) src.setData(l.geojson as never);
      if (l.style === 'choropleth') {
        const paint = JSON.stringify(choroplethPaint(l));
        if (prev?.paint !== paint && m.getLayer(`${sid}-f`)) m.setPaintProperty(`${sid}-f`, 'fill-color', JSON.parse(paint));
        if (m.getLayer(`${sid}-f`)) m.setPaintProperty(`${sid}-f`, 'fill-opacity', l.opacity ?? 0.72);
        seen.set(sid, { data: l.geojson, paint });
      } else seen.set(sid, { data: l.geojson, paint: '' });
      continue;
    }
    m.addSource(sid, { type: 'geojson', data: l.geojson as never });
    const color = l.color ?? '#0E6E63';
    if (l.style === 'fill') {
      m.addLayer({ id: `${sid}-f`, type: 'fill', source: sid, paint: { 'fill-color': color, 'fill-opacity': 0.35 } });
      m.addLayer({ id: `${sid}-l`, type: 'line', source: sid, paint: { 'line-color': color, 'line-width': 1.2 } });
    } else if (l.style === 'outline') {
      m.addLayer({ id: `${sid}-f`, type: 'fill', source: sid, paint: { 'fill-color': color, 'fill-opacity': 0.06 } });
      m.addLayer({ id: `${sid}-l`, type: 'line', source: sid, paint: { 'line-color': color, 'line-width': 1.4, 'line-opacity': 0.8 } });
    } else if (l.style === 'line') {
      m.addLayer({ id: `${sid}-l`, type: 'line', source: sid, paint: { 'line-color': color, 'line-width': 2, 'line-dasharray': [2, 1] } });
    } else if (l.style === 'circle') {
      const radius = l.sizeBy
        ? ['interpolate', ['linear'], ['sqrt', ['max', 0, ['to-number', ['get', l.sizeBy], 0]]], 0, 2.5, 100, 3.5, 1000, 9, 3000, 16]
        : ['interpolate', ['linear'], ['zoom'], 10, 1.6, 15, 4.5];
      m.addLayer({ id: `${sid}-c`, type: 'circle', source: sid, paint: { 'circle-radius': radius as never, 'circle-color': color, 'circle-opacity': l.sizeBy ? 0.78 : 1, 'circle-stroke-color': '#fff', 'circle-stroke-width': l.sizeBy ? 1 : 0.6 } });
      if (l.pickable) m.addLayer({ id: `${sid}-sel`, type: 'circle', source: sid, filter: ['in', ['to-string', ['get', 'id']], ['literal', []]] as never, paint: { 'circle-radius': radius as never, 'circle-color': 'rgba(0,0,0,0)', 'circle-stroke-color': HL, 'circle-stroke-width': 2.5 } });
    } else {
      const paint = choroplethPaint(l);
      m.addLayer({ id: `${sid}-f`, type: 'fill', source: sid, paint: { 'fill-color': paint as never, 'fill-opacity': l.opacity ?? 0.72 } });
      m.addLayer({ id: `${sid}-l`, type: 'line', source: sid, paint: { 'line-color': '#ffffff', 'line-width': 1.5 } });
      m.addLayer({ id: `${sid}-hov`, type: 'line', source: sid, filter: ['==', ['get', 'id'], '\u0000'] as never, paint: { 'line-color': '#16201B', 'line-width': 2 } });
      m.addLayer({ id: `${sid}-sel`, type: 'line', source: sid, filter: ['in', ['get', 'id'], ['literal', []]] as never, paint: { 'line-color': HL, 'line-width': 3 } });
      seen.set(sid, { data: l.geojson, paint: JSON.stringify(paint) });
      continue;
    }
    seen.set(sid, { data: l.geojson, paint: '' });
  }
}
