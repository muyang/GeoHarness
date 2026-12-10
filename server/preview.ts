import { existsSync, readFileSync } from 'node:fs';
import type { GeoCard } from '../shared/schema/index.ts';
import { jsonCall, CASE } from './cases/nino.ts';
import { bindingTarget, geonexus, sdkId } from './sdk/geonexus.ts';
import { DATA_DIR } from './seed.ts';

/**
 * What the marketplace shows for a card before anyone uses it: where it is (coverage footprint), what
 * it looks like on the map (vector features, raster overlay, or a table joined onto its regions) and a
 * sample of its rows. Samples are read live from the owning GeoNode and cached for 10 minutes.
 */
export interface CardPreview {
  /** What a sample read over a small area returned (rasters have no map preview, only this). */
  sample?: string;
  bbox?: number[];
  geojson?: unknown;
  /** How `geojson` relates to the card: the data itself, regions the table refers to, or its footprint. */
  geojsonKind?: 'data' | 'regions' | 'footprint';
  mapped?: { field: string; agg: string; rows: number };
  raster?: { url: string; coordinates: number[][] };
  table?: { columns: string[]; rows: unknown[][]; total: number };
  source?: string;
  note?: string;
}

const cache = new Map<string, { at: number; v: CardPreview }>();
let regions: { type: string; features: { properties: Record<string, unknown>; geometry: unknown }[] } | null | undefined;
function studyRegions() {
  if (regions === undefined) {
    const f = `${DATA_DIR}/sources/nino/regions.geojson`;
    regions = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
  }
  return regions;
}

const num = (v: unknown) => (typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)) ? Number(v) : null);

export async function cardPreview(c: GeoCard): Promise<CardPreview> {
  const hit = cache.get(c.id);
  if (hit && Date.now() - hit.at < 600_000) return hit.v;
  const out: CardPreview = { bbox: c.discoverable.coverage.bbox };
  if (c.preview?.raster) out.raster = c.preview.raster;
  if (c.preview?.geojson) Object.assign(out, { geojson: c.preview.geojson, geojsonKind: 'data' });

  // The case workflow and the region layer: the 18 study regions.
  if ((c.id === CASE.workflowId || c.id === 'gc:data/ninocrop-regions') && studyRegions()) Object.assign(out, { geojson: studyRegions(), geojsonKind: c.id === CASE.workflowId ? 'regions' : 'data' });

  const call = jsonCall(c);
  const target = bindingTarget(c);
  if (call && target && c.type === 'data') {
    try {
      const r = await geonexus.execute({ node: target.node, skill: call.skill, geocards: [call.id], params: {}, raw: true });
      const data = (r.raw as { data?: { columns?: string[]; rows?: Record<string, unknown>[] } })?.data ?? {};
      const rows = data.rows ?? [];
      const columns = data.columns ?? Object.keys(rows[0] ?? {});
      out.table = { columns, rows: rows.slice(0, 12).map((x) => columns.map((k) => x[k] ?? null)), total: rows.length };
      out.source = `${r.nodeId} · ${call.skill}`;
      const regs = studyRegions();
      if (regs && columns.includes('region')) {
        const field = columns.find((k) => !['region', 'n', 'order', 'year', 'lead', 'event_id'].includes(k) && rows.slice(0, 50).some((x) => num(x[k]) !== null));
        if (field) {
          const acc = new Map<string, { s: number; n: number }>();
          for (const x of rows) {
            const v = num(x[field]);
            if (v === null) continue;
            const k = String(x.region).toLowerCase();
            const a = acc.get(k) ?? { s: 0, n: 0 };
            a.s += v;
            a.n++;
            acc.set(k, a);
          }
          const multi = [...acc.values()].some((a) => a.n > 1);
          const feats = regs.features
            .filter((f) => acc.has(String(f.properties.region).toLowerCase()))
            .map((f) => {
              const a = acc.get(String(f.properties.region).toLowerCase())!;
              return { ...f, properties: { ...f.properties, value: a.s / a.n, field } };
            });
          if (feats.length) {
            Object.assign(out, { geojson: { type: 'FeatureCollection', features: feats }, geojsonKind: 'regions' });
            out.mapped = { field, agg: multi ? 'mean' : 'value', rows: rows.length };
          }
        }
      }
    } catch (e) {
      out.note = `Sample not available: ${(e as Error).message}`;
    }
  } else if (target && c.type === 'data' && !out.geojson && !out.raster && c.invocable?.auth === 'public' && c.invocable.binding.protocol !== 'catalog') {
    // Peer layers (GGPG …) are served per request: read a sample over a small area to show real data.
    const o = c.invocable.outputs[0];
    const perCountry = o?.geometry === 'polygon' && o.name === 'zones' && !!o.valueKind;
    const WUHAN = [113.7, 30.0, 115.1, 31.4], SEA = [92, -11, 141, 29];
    for (const bbox of perCountry ? [SEA] : [WUHAN, SEA]) {
      try {
        const r = await Promise.race([
          geonexus.execute({ node: target.node, skill: 'layer.get', geocards: [sdkId(c.id)], spatial: { bbox, crs: 'EPSG:4326' }, params: {}, requestId: `preview.${sdkId(c.id)}.${Date.now().toString(36)}` }),
          new Promise<never>((_, no) => setTimeout(() => no(new Error('the node took longer than 30 s')), 30_000)),
        ]);
        const v = Object.values(r.outputs)[0];
        out.bbox = bbox;
        out.sample = v?.summary;
        out.source = `${r.nodeId} · layer.get`;
        const g = v?.preview?.geojson as { features?: unknown[] } | undefined;
        if (g?.features?.length) Object.assign(out, { geojson: g, geojsonKind: 'data' });
        delete out.note;
        break;
      } catch (e) {
        out.note = `Sample not available: ${(e as Error).message.slice(0, 200)}`;
      }
    }
  } else if (c.invocable?.binding.protocol === 'catalog') {
    out.note = 'catalog';
    out.source = c.invocable.binding.uri;
  }
  if (!out.geojson && out.bbox) {
    const [w, s, e, n] = out.bbox;
    Object.assign(out, { geojson: { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[w, s], [e, s], [e, n], [w, n], [w, s]]] } }] }, geojsonKind: 'footprint' });
  }
  cache.set(c.id, { at: Date.now(), v: out });
  return out;
}
