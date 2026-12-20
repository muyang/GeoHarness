import { useEffect, useMemo, useState } from 'react';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import type { CardMeta } from '../lib/data.ts';
import { MapView, type MapLayer } from './MapView.tsx';
import { DataTable } from './DataViz.tsx';
import { Spinner } from './bits.tsx';

interface Preview {
  bbox?: number[];
  geojson?: { features?: { properties?: Record<string, unknown> }[] };
  geojsonKind?: 'data' | 'regions' | 'footprint';
  mapped?: { field: string; agg: string; rows: number };
  raster?: { url: string; coordinates: number[][] };
  table?: { columns: string[]; rows: unknown[][]; total: number };
  source?: string;
  note?: string;
  sample?: string;
}
const box = (b: number[]) => ({ type: 'Polygon', coordinates: [[[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]], [b[0], b[1]]]] });

/** A data card on the map: coverage at once, the preview data (sample clip, raster, rows) when it arrives. */
export function CardPreview({ card, height = 420 }: { card: CardMeta; height?: number | string }) {
  const { t, pick, num, lang } = useI18n();
  const [prev, setPrev] = useState<Preview | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let live = true;
    setLoading(true); setPrev(null);
    api<Preview>(`/cards/${encodeURIComponent(card.id)}/preview`).then((p) => live && setPrev(p), () => live && setPrev({})).finally(() => live && setLoading(false));
    return () => { live = false; };
  }, [card.id]);

  const layers = useMemo<MapLayer[]>(() => {
    const out: MapLayer[] = [];
    const cb = card.discoverable.coverage.bbox;
    if (cb && !prev?.geojson?.features?.length && !prev?.raster) out.push({ id: `p-c-${card.id}`, style: 'outline', color: '#0F766E', geojson: { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: box(cb) }] }, label: t('mk.coverage') });
    const name = pick(card.discoverable.name).text;
    if (prev?.raster) out.push({ id: `p-r-${card.id}`, style: 'raster', image: prev.raster, color: '#EC8A4F', label: name });
    if (prev?.geojson?.features?.length) {
      const g = (prev.geojson.features[0] as { geometry?: { type: string } }).geometry?.type;
      const hasValue = prev.geojson.features.some((f) => typeof f.properties?.value === 'number');
      const vals = prev.geojson.features.map((f) => Number(f.properties?.value)).filter(Number.isFinite);
      out.push({
        id: `p-g-${card.id}`,
        geojson: prev.geojson,
        style: hasValue ? 'choropleth' : prev.geojsonKind === 'footprint' ? 'outline' : g === 'Point' ? 'circle' : g === 'LineString' || g === 'MultiLineString' ? 'line' : 'fill',
        color: card.discoverable.concepts.includes('transit.stop') ? '#7C3AED' : '#0F766E',
        label: prev.mapped ? `${prev.mapped.field}${prev.mapped.agg === 'mean' ? ` (${t('mk.mean')})` : ''}` : prev.geojsonKind === 'footprint' ? t('mk.coverage') : name,
        percent: hasValue && vals.every((v) => v >= 0 && v <= 1) && /share|ratio|rate/.test(prev.mapped?.field ?? ''),
      });
    }
    return out;
  }, [card.id, prev, lang]);

  return (
    <div className="cardprev">
      <div className="cardprev-map"><MapView layers={layers} bbox={prev?.bbox ?? card.discoverable.coverage.bbox ?? [-170, -50, 175, 70]} height={height} /></div>
      <div className="stack-s cardprev-info">
        {loading && <span className="row small muted"><Spinner />{t('mk.loadingPreview')}</span>}
        {prev && (
          <>
            <span className="small" style={{ color: 'var(--text-2)' }}>
              {prev.mapped ? t('mk.mapped', { field: prev.mapped.field, n: prev.mapped.rows, agg: prev.mapped.agg === 'mean' ? t('mk.mean') : t('mk.value') })
                : prev.raster ? t('mk.rasterShown')
                : prev.geojsonKind === 'data' ? t('mk.featuresShown', { n: prev.geojson?.features?.length ?? 0 })
                : prev.geojsonKind === 'regions' ? t('mk.regionsShown', { n: prev.geojson?.features?.length ?? 0 })
                : prev.bbox ? t('mk.footprintShown') : t('mk.noFootprint')}
            </span>
            {prev.sample && <div className="cardprev-note"><span className="lbl">{t('mk.sampleRead')}</span><div>{prev.sample}</div>{prev.source && <span className="mono xs muted"> · {prev.source}</span>}</div>}
            {prev.bbox && <span className="mono xs muted">bbox [{prev.bbox.map((x) => num(x, { maximumFractionDigits: 2 })).join(', ')}]</span>}
            {prev.note === 'catalog' && <div className="notice info">{t('mk.catalogNote')}{prev.source && <> <span className="mono">{prev.source}</span></>}</div>}
            {prev.note && prev.note !== 'catalog' && <div className="notice warn">{prev.note}</div>}
          </>
        )}
        {prev?.table && (
          <div className="stack-s">
            <span className="lbl">{t('mk.sample')} <span className="muted" style={{ textTransform: 'none', letterSpacing: 0, fontWeight: 400 }}>· {prev.source}</span></span>
            <DataTable columns={prev.table.columns.slice(0, 6)} rows={prev.table.rows.map((r) => r.slice(0, 6))} total={prev.table.total} maxHeight={260} />
            {prev.table.columns.length > 6 && <span className="xs muted">{t('mk.moreCols', { n: prev.table.columns.length - 6 })}</span>}
          </div>
        )}
      </div>
    </div>
  );
}
