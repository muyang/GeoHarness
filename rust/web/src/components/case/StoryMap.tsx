import { useMemo, useState } from 'react';
import { MapView, type MapLayer } from '../MapView.tsx';
import type { Json, StoryMetric } from '../../lib/casePackage.ts';
import { storyMetrics } from '../../lib/casePackage.ts';
import { useReaderData } from './CaseData.tsx';
import { decodeGrid, gridDataUrl } from './grid.ts';
import { formatNumber } from '../../lib/casePackage.ts';

interface Props {
  map: Json;
  story: Json;
  currentMetric: string;
  selectors: Record<string, string | number>;
  height?: number | string;
}

interface LayerStatus {
  label: string;
  kind: string;
  colour?: string;
  error?: string;
  rerun?: boolean;
  loading?: boolean;
  checked: boolean;
  toggle(index: number): void;
  index: number;
}

function colourOf(layer: Json): string | undefined {
  return typeof layer.colour === 'string' ? layer.colour : typeof layer.color === 'string' ? layer.color : undefined;
}

/**
 * A story map: the case declares its layers in the package, and this component
 * only turns those declarations into MapLibre overlays. Temporary raster images
 * are produced locally from the package's compact grids; no calculation is done
 * on the server.
 */
export function StoryMap({ map, story, currentMetric, selectors, height = 'min(64vh, 620px)' }: Props) {
  const data = useReaderData();
  const metrics = storyMetrics(story);
  const mapLayers: Json[] = Array.isArray(map?.layers) ? map.layers : [];
  const [toggled, setToggled] = useState<Record<number, boolean>>({});

  const state = useMemo(() => {
    const layers: MapLayer[] = [];
    const statuses: LayerStatus[] = [];
    const rasterLegends: { label: string; ramp?: Json; metric?: StoryMetric }[] = [];
    const metricFor = (ref: unknown): StoryMetric | undefined => {
      if (ref && typeof ref === 'object') return ref as StoryMetric;
      if (typeof ref !== 'string') return undefined;
      return metrics[ref === '$metric' ? currentMetric : ref];
    };
    mapLayers.forEach((layer, index) => {
      const kind = typeof layer.type === 'string' ? layer.type : 'vector';
      const label = typeof layer.label === 'string' ? layer.label : kind;
      const rerun = !!layer.rerun;
      const checked = toggled[index] ?? layer.visible !== false;
      const colour = colourOf(layer);
      const status: LayerStatus = {
        label, kind, colour, rerun, checked, index,
        toggle: (i: number) => setToggled((old) => ({ ...old, [i]: !(old[i] ?? mapLayers[i]?.visible !== false) })),
      };
      if (rerun) {
        status.loading = true;
        statuses.push(status);
        return;
      }
      if (!checked) {
        statuses.push(status);
        return;
      }
      if (kind === 'vector') {
        const loaded = data.load(String(layer.data ?? ''));
        if (!loaded) { status.error = 'Dataset not found'; statuses.push(status); return; }
        if (loaded.status === 'loading') { status.loading = true; statuses.push(status); return; }
        if (loaded.status === 'error') { status.error = loaded.error; statuses.push(status); return; }
        const geom = String(layer.geom ?? 'polygon');
        const style: MapLayer['style'] = geom === 'line' ? 'line' : geom === 'point' ? 'circle' : 'fill';
        const mapLayer: MapLayer = {
          id: `case-layer-${index}`,
          geojson: loaded.value,
          style,
          color: colour ?? '#ff7f0e',
          label,
          opacity: typeof layer.opacity === 'number' ? layer.opacity : undefined,
        };
        layers.push(mapLayer);
        statuses.push(status);
      } else if (kind === 'choropleth') {
        const loaded = data.load(String(layer.geometry ?? layer.data ?? ''));
        if (!loaded) { status.error = 'Dataset not found'; statuses.push(status); return; }
        if (loaded.status === 'loading') { status.loading = true; statuses.push(status); return; }
        if (loaded.status === 'error') { status.error = loaded.error; statuses.push(status); return; }
        const metric = metricFor(layer.metric) ?? metrics[String(layer.value ?? '')];
        const metricBinding = (metric as any)?.data as { dataset?: string; field?: string } | undefined;
        layers.push({
          id: `case-layer-${index}`,
          geojson: loaded.value,
          style: 'choropleth',
          valueKey: typeof layer.value === 'string' ? layer.value : metricBinding?.field ?? 'value',
          label,
          opacity: typeof layer.opacity === 'number' ? layer.opacity : undefined,
          percent: metric?.unit === 'fraction' || metric?.unit === 'percent',
        });
        statuses.push(status);
      } else if (kind === 'grid') {
        const metric = metricFor(layer.metric);
        const grid: Json | undefined = metric?.grid;
        const dataset = grid?.dataset ? data.load(String(grid.dataset)) : undefined;
        if (!grid) { status.error = 'Metric not found'; statuses.push(status); return; }
        if (!dataset) { status.error = 'Grid dataset not found'; statuses.push(status); return; }
        if (dataset.status === 'loading') { status.loading = true; statuses.push(status); return; }
        if (dataset.status === 'error') { status.error = dataset.error; statuses.push(status); return; }
        if (!(dataset.value instanceof ArrayBuffer)) { status.error = 'Grid data is not binary'; statuses.push(status); return; }
        const def = story?.datasets?.[String(grid.dataset ?? '')] as any;
        const gridInfo = decodeGrid(dataset.value, def);
        if (!gridInfo) { status.error = 'Grid metadata is incomplete'; statuses.push(status); return; }
        const image = gridDataUrl(gridInfo, metric, selectors);
        if (!image) { status.error = 'Grid could not be coloured'; statuses.push(status); return; }
        layers.push({
          id: `case-layer-${index}`,
          style: 'raster',
          image: { url: image.url, coordinates: image.coords },
          color: colour ?? '#EC8A4F',
          label,
          opacity: typeof layer.opacity === 'number' ? layer.opacity : 0.92,
          ramp: {
            lo: typeof metric?.grid?.min === 'number' ? metric.grid.min : -1,
            hi: typeof metric?.grid?.max === 'number' ? metric.grid.max : 1,
            colors: (metric?.grid?.classes?.colours ?? metric?.grid?.ramp?.stops ?? ['#fff', '#000']) as string[],
            unit: metric?.unit_text ?? metric?.unit,
          },
        });
        rasterLegends.push({ label, ramp: metric?.grid?.classes ?? metric?.grid?.ramp, metric });
        statuses.push(status);
      } else if (kind === 'image') {
        const loaded = data.load(String(layer.data ?? ''));
        if (!loaded) { status.error = 'Image dataset not found'; statuses.push(status); return; }
        if (loaded.status === 'loading') { status.loading = true; statuses.push(status); return; }
        if (loaded.status === 'error') { status.error = loaded.error; statuses.push(status); return; }
        const datasetDef = story?.datasets?.[String(layer.data ?? '')] as any;
        const url = (loaded.value as any)?.url;
        const bounds = datasetDef?.bounds ?? datasetDef?.from?.bounds;
        if (url && Array.isArray(bounds) && bounds.length === 4) {
          const [w, s, e, n] = bounds;
          layers.push({ id: `case-layer-${index}`, style: 'raster', image: { url, coordinates: [[w, n], [e, n], [e, s], [w, s]] }, color: colour ?? '#EC8A4F', label });
        } else {
          status.error = 'Image is missing package bounds';
        }
        statuses.push(status);
      } else if (kind === 'tiles') {
        // Platform tile layers need a service the package reader does not have
        // offline; keep the declaration visible but do nothing on the map.
        status.error = 'Tiles are not packaged with this case';
        statuses.push(status);
      } else {
        statuses.push(status);
      }
    });
    return { layers, statuses, rasterLegends };
  }, [currentMetric, data, mapLayers, metrics, selectors, story, toggled]);

  const fit = Array.isArray(map?.fit) && map.fit.length === 4 ? map.fit : undefined;
  const basemap = story?.map_defaults?.basemap === 'imagery' ? 'imagery' : 'osm';
  const mapType = story?.map_defaults?.view === '3d' ? '3d' : '2d';

  return (
    <div className="case-map stack-s">
      {(map?.label || map?.sublabel) && (
        <div className="row between">
          {map.label && <b className="small">{map.label}</b>}
          {mapType === '3d' && <span className="tag">{mapType.toUpperCase()}</span>}
        </div>
      )}
      {map?.sublabel && <span className="xs muted">{map.sublabel}</span>}
      <MapView layers={state.layers} bbox={fit} basemap={basemap} height={height} legend={false} cooperative />
      <div className="case-layers" aria-label="Map layers">
        {state.statuses.map((layer) => (
          <div key={layer.index} className={`case-layer-row ${layer.checked ? '' : 'off'}`}>
            <label className="row" style={{ gap: 6 }}>
              <input type="checkbox" checked={layer.checked} disabled={layer.rerun} onChange={() => layer.toggle(layer.index)} />
              {layer.colour && <i className="case-swatch" style={{ background: layer.colour }} />}
              <span>{layer.label}</span>
              {layer.rerun && <span className="tag info">run to see</span>}
              {layer.loading && !layer.rerun && <span className="xs muted">loading…</span>}
              {layer.error && <span className="xs muted" title={layer.error}>{layer.error}</span>}
            </label>
            {layer.checked && layer.kind === 'grid' && (() => {
              const legend = state.rasterLegends.find((item) => item.label === layer.label);
              const stops = legend?.metric?.grid?.classes?.colours ?? legend?.metric?.grid?.ramp?.stops;
              if (!Array.isArray(stops) || stops.length === 0) return null;
              return (
                <span className="case-ramp">
                  <span className="xs muted">{formatNumber(legend?.metric?.grid?.min, 2)}</span>
                  {stops.map((colour: string, i: number) => <i key={i} style={{ background: colour }} />)}
                  <span className="xs muted">{formatNumber(legend?.metric?.grid?.max, 2)}</span>
                </span>
              );
            })()}
          </div>
        ))}
      </div>
    </div>
  );
}
