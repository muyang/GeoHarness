/**
 * Run evidence keeps a map preview of each vector output so the result shows without another request. World-scale
 * layers (≈200 country outlines) can be several MB each; kept whole, a few hundred runs exceed what the store can
 * write. Large previews are thinned (coordinate precision, every k-th vertex of long rings); properties, and so the
 * values, are untouched, and the full-resolution file stays linked from the output.
 */
const LIMIT = 400_000; // bytes of JSON per preview

type Geo = { type?: string; coordinates?: unknown; geometries?: Geo[] };
type FC = { type?: string; features?: { geometry?: Geo | null; properties?: unknown }[]; simplified?: boolean };

function thin(coords: unknown, step: number, digits: number): unknown {
  if (!Array.isArray(coords)) return coords;
  if (typeof coords[0] === 'number') return (coords as number[]).map((x) => Number(x.toFixed(digits)));
  // A ring or line: an array of positions.
  if (Array.isArray(coords[0]) && typeof (coords[0] as unknown[])[0] === 'number') {
    const pts = coords as number[][];
    const keep = pts.length > 16 && step > 1 ? pts.filter((_, i) => i % step === 0 || i === pts.length - 1) : pts;
    const out = keep.map((p) => p.map((x) => Number(x.toFixed(digits))));
    // Rings stay closed and valid (≥ 4 positions).
    return out.length >= 4 || pts.length < 4 ? out : pts.map((p) => p.map((x) => Number(x.toFixed(digits))));
  }
  return coords.map((c) => thin(c, step, digits));
}
const geom = (g: Geo | null | undefined, step: number, digits: number): Geo | null | undefined =>
  !g ? g : g.geometries ? { ...g, geometries: g.geometries.map((x) => geom(x, step, digits)!) } : { ...g, coordinates: thin(g.coordinates, step, digits) };

export function slimPreview<T>(gj: T): T {
  const fc = gj as FC;
  if (!fc || !Array.isArray(fc.features)) return gj;
  let size = JSON.stringify(fc).length;
  if (size <= LIMIT) return gj;
  let out: FC = fc;
  for (const [step, digits] of [[1, 4], [2, 3], [4, 3], [8, 2], [16, 2], [32, 2]] as const) {
    out = { ...fc, simplified: true, features: fc.features.map((f) => ({ ...f, geometry: geom(f.geometry, step, digits) })) };
    size = JSON.stringify(out).length;
    if (size <= LIMIT) break;
  }
  return out as T;
}

/** Thin every stored run's previews (store load, and before a save that would be too large). */
export function slimRuns(runs: { evidence?: { outputs?: Record<string, { geojson?: unknown }> }[] }[]): number {
  let n = 0;
  for (const r of runs) for (const e of r.evidence ?? []) for (const o of Object.values(e.outputs ?? {})) {
    if (o?.geojson) {
      const s = slimPreview(o.geojson);
      if (s !== o.geojson) { o.geojson = s; n++; }
    }
  }
  return n;
}
