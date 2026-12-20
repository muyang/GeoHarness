"""GeoSkills hosted on the GeoHarness GeoNodes.

Each handler follows the GeoNexus ``handler(params, context) -> dict`` form.
GeoHarness passes, in ``params``:

    inputs:  {port: {"path": str, "kind": "raster"|"vector"|"graph"} | {"bbox": [...]}}
    params:  the step's parameters
    out_dir: where to write outputs (under data/runs/)

and every handler returns ``{"outputs": {port: Value}, "checks": [Check]}``, where
a Value is ``{"path", "kind", "summary", ...}`` plus a small ``preview`` for the
map (GeoJSON for vectors, a PNG overlay for rasters), and a Check is
``{"name", "ok", "detail"}``. Quality checks are computed, never asserted.
"""

from __future__ import annotations

import heapq
import json
import math
from pathlib import Path
from typing import Any

import numpy as np
import rasterio
from rasterio.transform import Affine
from pyproj import Transformer
from rasterio import features as rfeatures
from rasterio.enums import Resampling
from rasterio.transform import from_origin
from rasterio.warp import reproject, transform_bounds
from shapely import STRtree
from shapely.geometry import LineString, Point, box, mapping, shape
from shapely.ops import transform as shp_transform
from shapely.ops import unary_union

UTM = "EPSG:32649"  # central China; the study area lies in UTM zone 49N/50N boundary region
WALK_GRID_M = 20.0
WALK_TRIM_M = 100.0  # polygon extends this far from reachable streets (the common network service-area trim)
SNAP_MAX_M = 200.0


# ----------------------------------------------------------------------- utils


def _read_fc(path: str) -> dict:
    return json.loads(Path(path).read_text())


def _write_fc(path: Path, feats: list[dict]) -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({"type": "FeatureCollection", "features": feats}, separators=(",", ":")))
    return str(path)


def _utm(params: dict | None = None) -> str:
    """UTM zone of the request area's centre (metric work anywhere); the study area's zone when no area is given."""
    b = (params or {}).get("bbox")
    if not b or len(b) != 4:
        return UTM
    lon, lat = (b[0] + b[2]) / 2, (b[1] + b[3]) / 2
    # Near the study area keep its zone (49N, central meridian 111°E) so its results stay as they were.
    if lat >= 0 and abs(lon - 111) <= 6:
        return UTM
    zone = min(60, max(1, int((lon + 180) // 6) + 1))
    return f"EPSG:{(32600 if lat >= 0 else 32700) + zone}"


def _to_utm(params: dict | None = None):
    return Transformer.from_crs("EPSG:4326", _utm(params), always_xy=True).transform


def _to_wgs(params: dict | None = None):
    return Transformer.from_crs(_utm(params), "EPSG:4326", always_xy=True).transform


def _preview_fc(feats: list[dict], tol: float = 0.0001, keep: tuple[str, ...] = ()) -> dict:
    out = []
    for f in feats:
        g = shape(f["geometry"]).simplify(tol, preserve_topology=True)
        props = {k: v for k, v in f.get("properties", {}).items() if not keep or k in keep}
        out.append({"type": "Feature", "geometry": mapping(g), "properties": props})
    return {"type": "FeatureCollection", "features": out}


def raster_preview(path: str, out_png: Path, mode: str = "count") -> dict:
    """Render a small RGBA PNG and its WGS84 corners for a MapLibre image source."""
    from PIL import Image

    with rasterio.open(path) as s:
        b = transform_bounds(s.crs, "EPSG:4326", *s.bounds)
        scale = max(1, int(math.ceil(max(s.width, s.height) / 1024)))
        a = s.read(1, out_shape=(s.height // scale, s.width // scale), resampling=Resampling.average).astype("float32")
        nod = s.nodata
    if nod is not None:
        a[a == nod] = np.nan
    rgba = np.zeros((*a.shape, 4), dtype="uint8")
    valid = np.isfinite(a) & (a > 0)
    if mode == "mask":
        rgba[valid] = (37, 99, 235, 170)
    else:
        v = np.zeros_like(a)
        if valid.any():
            hi = float(np.nanpercentile(a[valid], 98)) or 1.0
            v[valid] = np.clip(a[valid] / hi, 0, 1)
        # light yellow → deep orange
        rgba[..., 0] = (255 * (0.99 - 0.1 * v)).astype("uint8")
        rgba[..., 1] = (255 * (0.93 - 0.55 * v)).astype("uint8")
        rgba[..., 2] = (255 * (0.6 - 0.55 * v)).astype("uint8")
        rgba[..., 3] = np.where(valid, (60 + 170 * v).astype("uint8"), 0)
    out_png.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(rgba, "RGBA").save(out_png)
    w, s_, e, n = b
    return {"png": str(out_png), "coordinates": [[w, n], [e, n], [e, s_], [w, s_]]}


def _write_raster(path: Path, arr: np.ndarray, like: dict, **tags) -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    prof = dict(like)
    prof.update(dtype=arr.dtype.name, count=1, compress="deflate", driver="GTiff")
    prof.pop("blockxsize", None), prof.pop("blockysize", None)
    with rasterio.open(path, "w", **prof) as d:
        d.write(arr, 1)
        if tags:
            d.update_tags(**{k: str(v) for k, v in tags.items()})
    return str(path)


def _out(params: dict) -> Path:
    p = Path(params["out_dir"])
    p.mkdir(parents=True, exist_ok=True)
    return p


def _inp(params: dict, port: str) -> dict:
    v = params.get("inputs", {}).get(port)
    if not v:
        raise ValueError(f"missing input '{port}'")
    return v


def _value_kind(path: str) -> str | None:
    with rasterio.open(path) as s:
        return s.tags().get("value_kind")


# -------------------------------------------------------------- data access


def layer_get(params: dict, context) -> dict:
    """Data node: return a registered layer, gated by the GeoCard contract (bbox/time)."""
    card = context.geocards[0] if context.geocards else None
    if card is None:
        raise ValueError("layer.get needs exactly one GeoCard")
    meta = params["layer"]
    path = meta["path"]
    out: dict[str, Any] = {"path": path, "kind": meta["kind"], "card": card.id}
    if meta["kind"] == "raster":
        with rasterio.open(path) as s:
            a = s.read(1, masked=True)
            out |= {"crs": str(s.crs), "resolution": abs(s.transform.a), "shape": [s.height, s.width],
                    "value_kind": s.tags().get("value_kind")}
            if s.tags().get("value_kind") == "count":
                out["total"] = float(a.sum())
        out["summary"] = f"{card.id}: raster {out['shape'][1]}×{out['shape'][0]} @ {out['resolution']:g} ({out['crs']})"
    else:
        fc = _read_fc(path)
        out["count"] = len(fc["features"])
        out["summary"] = f"{card.id}: {out['count']} features"
        if out["count"] <= 2000:
            out["preview"] = {"geojson": _preview_fc(fc["features"])}
    return {"outputs": {meta["port"]: out}, "checks": [{"name": "contract.bbox_time", "ok": True,
            "detail": "request bbox/time satisfied the data GeoCard (GeoMCP contract gate)"}]}


# --------------------------------------------------------------- operators


def walk_service_area(params: dict, context) -> dict:
    p = params.get("params", {})
    minutes = float(p.get("minutes", 10))
    speed = float(p.get("speed", 4.8))
    reach = minutes / 60 * speed * 1000
    fwd = _to_utm(params)

    stops = [shape(f["geometry"]) for f in _read_fc(_inp(params, "stops")["path"])["features"]]
    stops = [shp_transform(fwd, g) for g in stops if g.geom_type == "Point"]
    lines = _read_fc(_inp(params, "network")["path"])["features"]

    # Build the graph: OSM ways share node coordinates, so rounded coordinates join them.
    index: dict[tuple, int] = {}
    xy: list[tuple[float, float]] = []
    adj: list[list[tuple[int, float]]] = []

    def node(c):
        k = (round(c[0], 1), round(c[1], 1))
        i = index.get(k)
        if i is None:
            i = index[k] = len(xy)
            xy.append(k)
            adj.append([])
        return i

    for f in lines:
        cs = [fwd(*c) for c in f["geometry"]["coordinates"]]
        prev = node(cs[0])
        for c in cs[1:]:
            cur = node(c)
            if cur != prev:
                d = math.dist(xy[prev], xy[cur])
                adj[prev].append((cur, d))
                adj[cur].append((prev, d))
            prev = cur

    pts = [Point(c) for c in xy]
    tree = STRtree(pts)
    snapped = 0
    dist = np.full(len(xy), np.inf)
    heap: list[tuple[float, int]] = []
    for s in stops:
        i = int(tree.nearest(s))
        d0 = s.distance(pts[i])
        if d0 <= SNAP_MAX_M:
            snapped += 1
            if d0 < dist[i]:
                dist[i] = d0
                heapq.heappush(heap, (d0, i))
    while heap:  # multi-source Dijkstra, bounded by the walking distance
        d, u = heapq.heappop(heap)
        if d > dist[u] or d > reach:
            continue
        for v, w in adj[u]:
            nd = d + w
            if nd < dist[v] and nd <= reach:
                dist[v] = nd
                heapq.heappush(heap, (nd, v))

    # Reachable street segments (partial at the frontier) → raster band → polygons.
    def part(a, b, length):
        w = math.dist(xy[a], xy[b])
        t = min(1.0, length / w) if w else 1.0
        return LineString([xy[a], (xy[a][0] + t * (xy[b][0] - xy[a][0]), xy[a][1] + t * (xy[b][1] - xy[a][1]))])

    segs = []
    for u in range(len(xy)):
        du = dist[u]
        if not np.isfinite(du):
            continue
        for v, w in adj[u]:
            dv = dist[v]
            if np.isfinite(dv) and v < u:
                continue  # each reached pair once
            if du + w <= reach or dv + w <= reach:
                segs.append(LineString([xy[u], xy[v]]))
            else:  # frontier: walk in from whichever ends were reached
                if reach - du > 0:
                    segs.append(part(u, v, reach - du))
                if np.isfinite(dv) and reach - dv > 0:
                    segs.append(part(v, u, reach - dv))
    bx = transform_bounds("EPSG:4326", _utm(params), *params["bbox"])
    W = int(math.ceil((bx[2] - bx[0]) / WALK_GRID_M))
    H = int(math.ceil((bx[3] - bx[1]) / WALK_GRID_M))
    tr = from_origin(bx[0], bx[3], WALK_GRID_M, WALK_GRID_M)
    grid = rfeatures.rasterize(((g, 1) for g in segs), out_shape=(H, W), transform=tr, all_touched=True, dtype="uint8") if segs else np.zeros((H, W), "uint8")
    r = int(round(WALK_TRIM_M / WALK_GRID_M))  # dilate with a disc of radius WALK_TRIM_M
    disc = [(dy, dx) for dy in range(-r, r + 1) for dx in range(-r, r + 1) if dy * dy + dx * dx <= r * r]
    g = np.zeros_like(grid)
    for dy, dx in disc:
        g[max(dy, 0):H + min(dy, 0), max(dx, 0):W + min(dx, 0)] |= grid[max(-dy, 0):H + min(-dy, 0), max(-dx, 0):W + min(-dx, 0)]
    grid = g
    back = _to_wgs(params)
    polys = [shp_transform(back, shape(geom)) for geom, val in rfeatures.shapes(grid, mask=grid == 1, transform=tr) if val == 1]
    union = unary_union(polys) if polys else None
    feats = [{"type": "Feature", "geometry": mapping(union), "properties": {"minutes": minutes, "speed_kmh": speed}}] if union else []
    out = _out(params)
    path = _write_fc(out / "service_area.geojson", feats)
    area_km2 = float(grid.sum()) * WALK_GRID_M**2 / 1e6
    share = snapped / max(1, len(stops))
    return {
        "outputs": {"service_area": {
            "path": path, "kind": "vector", "crs": "EPSG:4326",
            "summary": f"{snapped} stops on a {len(xy):,}-node walk graph; {area_km2:.1f} km² reachable within {minutes:g} min at {speed:g} km/h ({reach:.0f} m along streets, polygon trimmed {WALK_TRIM_M:.0f} m from reachable streets)",
            "preview": {"geojson": _preview_fc(feats, 0.00015)},
            "area_km2": round(area_km2, 2),
        }},
        "checks": [{"name": "network.covers_inputs", "ok": share >= 0.95,
                    "detail": f"{snapped}/{len(stops)} stops within {SNAP_MAX_M:.0f} m of the walk graph"}],
    }


def buffer(params: dict, context) -> dict:
    dist_m = float(params.get("params", {}).get("distance", 500))
    fwd, back = _to_utm(params), _to_wgs(params)
    src = _read_fc(_inp(params, "features")["path"])["features"]
    geoms = [shp_transform(fwd, shape(f["geometry"])).buffer(dist_m, 16) for f in src]
    union = shp_transform(back, unary_union(geoms)) if geoms else None
    feats = [{"type": "Feature", "geometry": mapping(union), "properties": {"distance_m": dist_m}}] if union else []
    path = _write_fc(_out(params) / "buffer.geojson", feats)
    return {"outputs": {"buffer": {"path": path, "kind": "vector", "crs": "EPSG:4326",
            "summary": f"{len(src)} features buffered {dist_m:g} m (straight line, {_utm(params)})",
            "preview": {"geojson": _preview_fc(feats, 0.00015)}}}, "checks": []}


def _zone_feats(params: dict, port: str = "zones") -> list[dict]:
    return _read_fc(_inp(params, port)["path"])["features"]


def _fraction_grid(geoms: list, like_shape, like_transform, factor: int = 5) -> np.ndarray:
    """Share of each cell covered by `geoms`, by rasterising at `factor`× resolution."""
    h, w = like_shape
    fine_tr = like_transform * like_transform.scale(1 / factor, 1 / factor)
    fine = rfeatures.rasterize(((g, 1) for g in geoms), out_shape=(h * factor, w * factor), transform=fine_tr, dtype="uint8")
    return fine.reshape(h, factor, w, factor).mean(axis=(1, 3))


def coverage_ratio(params: dict, context) -> dict:
    pop_path = _inp(params, "population")["path"]
    if _value_kind(pop_path) != "count":
        raise ValueError("population must be a count raster (value_kind=count)")
    with rasterio.open(pop_path) as s:
        pop = s.read(1).astype("float64")
        tr, shp_ = s.transform, pop.shape
    sa = [shape(f["geometry"]) for f in _read_fc(_inp(params, "service_area")["path"])["features"]]
    covered = _fraction_grid(sa, shp_, tr) if sa else np.zeros(shp_)
    feats, ok = [], True
    for f in _zone_feats(params):
        zone = _fraction_grid([shape(f["geometry"])], shp_, tr)
        total = float((pop * zone).sum())
        inside = float((pop * zone * covered).sum())
        r = inside / total if total else 0.0
        ok &= 0.0 <= r <= 1.0
        feats.append({"type": "Feature", "geometry": f["geometry"], "properties": {
            **f["properties"], "value": round(r, 4), "population": round(total), "covered": round(inside),
            "label": "population share within walking distance"}})
    path = _write_fc(_out(params) / "coverage.geojson", feats)
    tot = sum(f["properties"]["population"] for f in feats)
    cov = sum(f["properties"]["covered"] for f in feats)
    return {"outputs": {"coverage": {
        "path": path, "kind": "vector", "crs": "EPSG:4326",
        "summary": f"{len(feats)} zones; {cov:,} of {tot:,} residents ({(cov / tot if tot else 0):.1%}) inside the service area",
        "preview": {"geojson": _preview_fc(feats)}, "total": tot}},
        "checks": [{"name": "ratio.bounded", "ok": bool(ok), "detail": "every zone ratio within [0, 1]"},
                   {"name": "population.fractional_cells", "ok": True,
                    "detail": "service area and zones rasterised at 5× the population grid (fractional cells)"}]}


def raster_align(params: dict, context) -> dict:
    method = params.get("params", {}).get("method", "fraction")
    src_p, ref_p = _inp(params, "source")["path"], _inp(params, "reference")["path"]
    with rasterio.open(ref_p) as r:
        ref_prof = r.profile
        dst = np.full((r.height, r.width), np.nan, dtype="float32")
        dst_tr, dst_crs = r.transform, r.crs
    with rasterio.open(src_p) as s:
        a = s.read(1).astype("float32")
        if s.nodata is not None:
            a[a == s.nodata] = np.nan
        rs = {"fraction": Resampling.average, "nearest": Resampling.nearest, "bilinear": Resampling.bilinear, "sum": Resampling.sum}[method]
        reproject(a, dst, src_transform=s.transform, src_crs=s.crs, dst_transform=dst_tr, dst_crs=dst_crs,
                  resampling=rs, src_nodata=np.nan, dst_nodata=np.nan)
        src_desc = f"{s.width}×{s.height} @ {abs(s.transform.a):g} {s.crs}"
    nod = float(np.isnan(dst).mean())
    out = _out(params)
    path = _write_raster(out / "aligned.tif", dst, ref_prof | {"nodata": np.nan}, value_kind="ratio" if method == "fraction" else "")
    return {"outputs": {"aligned": {"path": path, "kind": "raster", "crs": str(dst_crs),
            "summary": f"{src_desc} → reference grid {dst.shape[1]}×{dst.shape[0]} @ {abs(dst_tr.a):g} {dst_crs} ({method}); flooded cells {float(np.nansum(dst > 0)):,.0f}",
            "preview": {"raster": raster_preview(path, out / "aligned.png", "mask")}}},
            "checks": [{"name": "nodata.fraction<0.01", "ok": nod < 0.01, "detail": f"NoData {nod:.2%}"}]}


def exposure_overlay(params: dict, context) -> dict:
    hz_p, pop_p = _inp(params, "hazard")["path"], _inp(params, "population")["path"]
    with rasterio.open(hz_p) as h, rasterio.open(pop_p) as p:
        same = h.shape == p.shape and h.transform.almost_equals(p.transform) and h.crs == p.crs
        if not same:
            raise ValueError(f"raster.same_grid failed: hazard {h.shape} {h.crs} vs population {p.shape} {p.crs}")
        hz = np.nan_to_num(h.read(1).astype("float64"), nan=0.0)
        pop = p.read(1).astype("float64")
        prof = p.profile
    exp = (pop * np.clip(hz, 0, 1)).astype("float32")
    out = _out(params)
    path = _write_raster(out / "exposed.tif", exp, prof, value_kind="count", units="persons")
    tot, ptot = float(exp.sum()), float(pop.sum())
    return {"outputs": {"exposed": {"path": path, "kind": "raster", "crs": str(prof["crs"]), "total": tot,
            "summary": f"{tot:,.0f} people in flooded cells (of {ptot:,.0f} in the study area)",
            "preview": {"raster": raster_preview(path, out / "exposed.png")}}},
            "checks": [{"name": "raster.same_grid", "ok": True, "detail": "hazard and population on one grid"},
                       {"name": "mass.bounded", "ok": tot <= ptot + 1e-6, "detail": f"exposed {tot:,.0f} ≤ population {ptot:,.0f}"}]}


def zonal_stats(params: dict, context) -> dict:
    vp = _inp(params, "values")["path"]
    vk = _value_kind(vp)
    if vk not in ("count", None):
        raise ValueError(f"values.count failed: raster value_kind is '{vk}', summing it is meaningless")
    with rasterio.open(vp) as s:
        a = np.nan_to_num(s.read(1).astype("float64"), nan=0.0)
        tr, shp_ = s.transform, a.shape
    feats, cover = [], np.zeros(shp_)
    for f in _zone_feats(params):
        z = _fraction_grid([shape(f["geometry"])], shp_, tr)
        cover += z
        v = float((a * z).sum())
        feats.append({"type": "Feature", "geometry": f["geometry"], "properties": {**f["properties"], "value": round(v), "label": "sum"}})
    zone_total = sum(f["properties"]["value"] for f in feats)
    raster_total = float((a * np.clip(cover, 0, 1)).sum())
    err = abs(zone_total - raster_total) / raster_total if raster_total else 0.0
    path = _write_fc(_out(params) / "table.geojson", feats)
    return {"outputs": {"table": {"path": path, "kind": "vector", "crs": "EPSG:4326", "total": zone_total,
            "summary": f"{len(feats)} zones, total {zone_total:,.0f}", "preview": {"geojson": _preview_fc(feats)}}},
            "checks": [{"name": "mass.conserved", "ok": err <= 0.005,
                        "detail": f"zone total {zone_total:,.0f} vs raster total in zones {raster_total:,.0f} ({err:.3%})"}]}


def reproject_vector(params: dict, context) -> dict:
    to = params.get("params", {}).get("to", "EPSG:4326")
    src = _inp(params, "features")
    tf = Transformer.from_crs(src.get("crs", "EPSG:4326"), to, always_xy=True).transform
    feats = [{**f, "geometry": mapping(shp_transform(tf, shape(f["geometry"])))} for f in _read_fc(src["path"])["features"]]
    path = _write_fc(_out(params) / "features.geojson", feats)
    return {"outputs": {"features": {"path": path, "kind": "vector", "crs": to, "summary": f"{len(feats)} features → {to}"}}, "checks": []}


PALETTE = ["#fef0d9", "#fdd49e", "#fdbb84", "#fc8d59", "#e34a33", "#b30000", "#7f0000", "#4d0000", "#260000"]


def choropleth(params: dict, context) -> dict:
    k = int(params.get("params", {}).get("classes", 5))
    feats = _read_fc(_inp(params, "features")["path"])["features"]
    # Zones without a value (no people, no data) stay on the map as "no data", outside the classes.
    vals = sorted(float(v) for v in (_num(f["properties"].get("value")) for f in feats) if v is not None)
    missing = sum(1 for f in feats if _num(f["properties"].get("value")) is None)
    k = max(2, min(k, len(vals) or 2))
    breaks = [vals[min(len(vals) - 1, round(i * (len(vals) - 1) / k))] for i in range(k + 1)] if vals else []
    spec = {"field": "value", "method": "quantile", "classes": k, "breaks": breaks, "colors": PALETTE[:k]}
    p = _out(params) / "map.json"
    p.write_text(json.dumps(spec))
    return {"outputs": {"map": {"path": str(p), "kind": "document", "style": spec,
            "summary": f"choropleth, {k} quantile classes" + (f", {missing} zones without data" if missing else ""), "preview": {"geojson": _preview_fc(feats)}}},
            "checks": [{"name": "legend.matches_classes", "ok": len(breaks) == k + 1, "detail": f"{k} classes, {len(breaks)} breaks"}]}


def _quantified(params: dict) -> list[str]:
    """Numbers behind the uncertainty: spread within zones, data coverage, cells per zone (when the result has them)."""
    try:
        r = (params.get("inputs") or {}).get("result") or {}
        feats = _read_fc(r["path"])["features"] if r.get("path", "").endswith(".geojson") else []
    except Exception:
        return []
    ps = [f.get("properties", {}) for f in feats if isinstance(f.get("properties", {}).get("value"), (int, float))]
    if not ps:
        return []
    out, unit = [], ps[0].get("unit", "")
    vals = sorted(p["value"] for p in ps)
    if len(vals) > 1:
        out.append(f"Across {len(vals)} zones the values range from {vals[0]:,.4g} to {vals[-1]:,.4g} {unit} (median {vals[len(vals) // 2]:,.4g}).".replace("  ", " "))
    sds = [(p["std"], p["value"], p.get("name_en") or p.get("name") or "?") for p in ps if isinstance(p.get("std"), (int, float))]
    if sds:
        rel = [sd / abs(v) for sd, v, _ in sds if v]
        top = max(sds, key=lambda x: x[0])
        out.append(f"Within zones the values vary by a standard deviation of {np.mean([x[0] for x in sds]):,.3g} {unit} on average"
                   + (f" ({np.median(rel):.0%} of the zone mean)" if rel else "") + f"; most in {top[2]} (±{top[0]:,.3g}). A zone mean hides this spread.")
    part = [p for p in ps if isinstance(p.get("valid_share"), (int, float)) and p["valid_share"] < 0.8 and not p.get("approx")]
    if part:
        out.append(f"{len(part)} of {len(ps)} zones have data for less than 80% of their area ({', '.join((p.get('name_en') or '?') for p in part[:5])}); their values describe only the covered part.")
    ap = [p for p in ps if p.get("approx")]
    if ap:
        out.append(f"{len(ap)} zones are smaller than one raster cell ({', '.join((p.get('name_en') or '?') for p in ap[:5])}); they show the value of the nearest cell, not a measured mean.")
    few = [p for p in ps if isinstance(p.get("cells"), (int, float)) and 0 < p["cells"] < 4]
    if few:
        out.append(f"{len(few)} zones are smaller than about 4 raster cells ({', '.join((p.get('name_en') or '?') for p in few[:5])}), so their values rest on very few measurements.")
    return out


def uncertainty_note(params: dict, context) -> dict:
    p = params.get("params", {})
    lines = [p.get("headline") or "This is a spatial estimate, not a verified count of affected people."]
    lines += _quantified(params)
    lines += p.get("assumptions", [])
    lines += p.get("caveats", [])
    text = " ".join(lines)
    path = _out(params) / "note.txt"
    path.write_text(text)
    return {"outputs": {"note": {"path": str(path), "kind": "text", "summary": text}},
            "checks": [{"name": "mentions.every_assumption", "ok": all(a in text for a in p.get("assumptions", [])), "detail": f"{len(p.get('assumptions', []))} assumptions"}]}


# ------------------------------------------------------ tables (case reruns)


def _load_json(path: str) -> Any:
    return json.loads(Path(path).read_text())


def _dig(obj: Any, path: str) -> Any:
    for part in [x for x in (path or "").split(".") if x]:
        obj = obj[int(part)] if isinstance(obj, list) else obj[part]
    return obj


def _num(v: Any) -> float | None:
    if v is None or v == "" or isinstance(v, bool):
        return None if not isinstance(v, bool) else float(v)
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _same(a: Any, b: Any) -> bool:
    na, nb = _num(a), _num(b)
    if na is not None and nb is not None:
        return na == nb
    return str(a).strip().lower() == str(b).strip().lower()


def _rows_where(rows: list[dict], spec: str) -> list[dict]:
    """``"model=damped;lead=4"`` keeps rows whose columns equal the values (numbers compared as numbers)."""
    conds = [c.split("=", 1) for c in (spec or "").split(";") if "=" in c]
    return [r for r in rows if all(_same(r.get(k.strip()), v.strip()) for k, v in conds)]


def table_compare(params: dict, context) -> dict:
    """Value-by-value parity between a re-run (candidate) and a recorded table (reference).

    params: candidate_path (where the rows sit in the candidate JSON), candidate_filter, reference_filter,
    fields ("cand=ref,…"; "." is the row itself), key ("cand=ref"; positional if absent), x (x-axis field
    for the chart), tol (absolute tolerance for numbers; text must match exactly).
    """
    p = params.get("params", {})
    cand = _dig(_load_json(_inp(params, "candidate")["path"]), p.get("candidate_path", ""))
    if isinstance(cand, dict):
        cand = [cand]
    cand = _rows_where(cand, p.get("candidate_filter", "")) if p.get("candidate_filter") else cand
    ref = _rows_where(_load_json(_inp(params, "reference")["path"]), p.get("reference_filter", ""))
    fields = [tuple(x.split("=", 1)) if "=" in x else (x, x) for x in str(p.get("fields", "")).split(",") if x]
    tol = float(p.get("tol", 1e-9))
    get = lambda r, f: r if f == "." else (r.get(f) if isinstance(r, dict) else None)  # noqa: E731
    if p.get("key"):
        ck, rk = p["key"].split("=", 1) if "=" in p["key"] else (p["key"], p["key"])
        ck_parts, rk_parts = ck.split("+"), rk.split("+")
        index = {tuple(str(r.get(k)).lower() for k in rk_parts): r for r in ref}
        pairs = [(c, index.get(tuple(str(c.get(k)).lower() for k in ck_parts))) for c in cand]
    else:
        pairs = list(zip(cand, ref))
    rows, worst, mismatches, missing = [], 0.0, 0, 0
    for i, (c, r) in enumerate(pairs):
        if r is None:
            missing += 1
            continue
        for cf, rf in fields:
            a, b = get(c, cf), get(r, rf)
            na, nb = _num(a), _num(b)
            if na is not None and nb is not None:
                d = abs(na - nb)
                worst = max(worst, d)
                ok = d <= tol
            else:
                ok = (a is None and b in (None, "")) or _same(a, b)
                d = None
            mismatches += 0 if ok else 1
            rows.append({"i": i, "field": cf, "candidate": a, "reference": b, "diff": d, "ok": ok})
    n_ref = len(ref)
    same_len = p.get("key") or len(cand) == n_ref
    out = _out(params) / "parity.json"
    out.write_text(json.dumps({"rows": rows, "max_abs_diff": worst, "mismatches": mismatches}))
    value: dict[str, Any] = {
        "path": str(out), "kind": "table",
        "summary": f"{len(pairs) - missing} rows × {len(fields)} fields compared with the recorded table: "
                   f"max |Δ| = {worst:.2e}, {mismatches} mismatches (tol {tol:g})",
        "table": {"columns": ["i", "field", "candidate", "reference", "diff"],
                  "rows": [[r["i"], r["field"], r["candidate"], r["reference"], r["diff"]] for r in rows[:40]]},
    }
    if p.get("x") and fields:
        cf, rf = fields[0]
        xs = [_num(get(c, p["x"])) for c, r in pairs if r is not None]
        value["chart"] = {"x": xs, "xLabel": p["x"], "yLabel": cf, "series": [
            {"name": "rerun", "y": [_num(get(c, cf)) for c, r in pairs if r is not None]},
            {"name": "recorded", "y": [_num(get(r, rf)) for c, r in pairs if r is not None]}]}
    return {"outputs": {"parity": value}, "checks": [
        {"name": "parity.rows_match", "ok": bool(same_len) and missing == 0 and len(pairs) > 0,
         "detail": f"{len(cand)} re-run rows, {n_ref} recorded rows, {missing} without a match"},
        {"name": "parity.within_tol", "ok": mismatches == 0 and len(rows) > 0,
         "detail": f"max |Δ| = {worst:.3g} over {len(rows)} values (tol {tol:g})"},
    ]}


def region_join(params: dict, context) -> dict:
    """Attach table rows to polygons by key; ``value`` is the mapped field (for choropleth)."""
    p = params.get("params", {})
    rows = _load_json(_inp(params, "table")["path"])
    rows = _rows_where(rows, p.get("filter", "")) if p.get("filter") else rows
    key, field = p.get("key", "region"), p.get("field", "share")
    zones = _read_fc(_inp(params, "zones")["path"])["features"]
    # A join needs the key on both sides. Without it nothing can match (and "None" must never match "None").
    if rows and not any(r.get(key) not in (None, "") for r in rows):
        raise ValueError(f"join.key failed: the table has no '{key}' column to join on (its columns: {', '.join(sorted(rows[0])[:12])})")
    if zones and not any(f["properties"].get(key) not in (None, "") for f in zones):
        raise ValueError(f"join.key failed: the polygons have no '{key}' attribute, so the table cannot be joined to them "
                         f"(their attributes: {', '.join(sorted(zones[0]['properties'])[:12])}). The table and the zones describe different places or units.")
    by = {str(r.get(key)).strip().lower(): r for r in rows if r.get(key) not in (None, "")}
    feats, unmatched = [], []
    for i, f in enumerate(zones):
        k = f["properties"].get(key)
        r = by.pop(str(k).strip().lower(), None) if k not in (None, "") else None
        if r is None:
            unmatched.append(k if k not in (None, "") else f["properties"].get("name") or f["properties"].get("id") or f"polygon {i + 1} (no '{key}')")
            continue
        props = {**f["properties"], **{k: (_num(v) if _num(v) is not None else v) for k, v in r.items()}}
        props["value"] = _num(r.get(field))
        feats.append({**f, "properties": props})
    expected = {x.strip().lower() for x in str(p.get("expect_unmatched", "")).split(",") if x.strip()}
    leftover = [k for k in by if k not in expected]
    path = _write_fc(_out(params) / "joined.geojson", feats)
    return {"outputs": {"features": {"path": path, "kind": "vector", "crs": "EPSG:4326",
            "summary": f"{len(feats)} regions joined on '{key}', mapped field '{field}'",
            "preview": {"geojson": _preview_fc(feats, keep=(key, field, "value"))}}},
            "checks": [{"name": "join.complete", "ok": not unmatched and not leftover and len(feats) > 0,
                        "detail": f"{len(feats)} matched; polygons without a row: {unmatched or 'none'}; rows without a polygon: {leftover[:5] or 'none'}"
                                  + (f" (expected, not mapped: {sorted(expected & set(by))})" if expected & set(by) else "")}]}



# ----------------------------------------------------------- generic zonal operators (any region)

def _zone_fraction(geom, transform, shp) -> tuple[tuple[slice, slice], np.ndarray] | None:
    """Cell-coverage fractions of one zone, computed only in the zone's own window (adaptive supersampling)."""
    from rasterio.windows import from_bounds as _fb
    h, w = shp
    win = _fb(*geom.bounds, transform=transform).round_offsets(op="floor").round_lengths(op="ceil")
    r0, c0 = max(int(win.row_off) - 1, 0), max(int(win.col_off) - 1, 0)
    r1, c1 = min(int(win.row_off + win.height) + 1, h), min(int(win.col_off + win.width) + 1, w)
    if r1 <= r0 or c1 <= c0:
        return None
    sub_tr = transform * Affine.translation(c0, r0)
    cells = (r1 - r0) * (c1 - c0)
    factor = 5 if cells <= 400_000 else 3 if cells <= 2_000_000 else 1
    return (slice(r0, r1), slice(c0, c1)), _fraction_grid([geom], (r1 - r0, c1 - c0), sub_tr, factor)


def _zone_out(params: dict, feats: list[dict], label: str, unit: str, summary: str, checks: list[dict]) -> dict:
    path = _write_fc(_out(params) / "table.geojson", feats)
    return {"outputs": {"table": {"path": path, "kind": "vector", "crs": "EPSG:4326", "summary": summary,
                                  "unit": unit, "label": label, "preview": {"geojson": _preview_fc(feats)}}}, "checks": checks}


def _named(f: dict) -> dict:
    p = f.get("properties", {})
    return {k: p[k] for k in ("id", "name_en", "name_zh", "iso3", "level", "name", "parent", "pcode", "adcode") if k in p}


def _nearest_valid(geom, transform, valid: np.ndarray, radius: int) -> tuple[int, int] | None:
    """Row/column of the valid cell nearest to the geometry's centre, searching up to ``radius`` cells away."""
    c = geom.representative_point()
    col, row = ~transform * (c.x, c.y)
    r0, c0 = int(row), int(col)
    best = None
    for dr in range(-radius, radius + 1):
        for dc in range(-radius, radius + 1):
            r, k = r0 + dr, c0 + dc
            if 0 <= r < valid.shape[0] and 0 <= k < valid.shape[1] and valid[r, k]:
                d = (r + 0.5 - row) ** 2 + (k + 0.5 - col) ** 2
                if best is None or d < best[0]:
                    best = (d, (r, k))
    return best[1] if best else None


# Colour scales: one hue, light to dark, for a magnitude; two hues around a neutral middle for values around zero.
RAMPS = {
    "green": ["#f7fcf5", "#c7e9c0", "#74c476", "#238b45", "#00441b"],
    "orange": ["#fff5eb", "#fdd0a2", "#fd8d3c", "#d94801", "#7f2704"],
    "water": ["#a6611a", "#dfc27d", "#f0f0f0", "#92c5de", "#0571b0"],
}


def raster_map(params: dict, context) -> dict:
    """A raster as a picture for the map, with the scale used, and its values as a GeoTIFF."""
    src = _inp(params, "values")["path"]
    out = Path(params["out_dir"])
    out.mkdir(parents=True, exist_ok=True)
    from PIL import Image

    with rasterio.open(src) as s:
        names = [d or "" for d in s.descriptions]
        want = str(params.get("params", {}).get("band") or "")
        bi = names.index(want) + 1 if want in names and want else 1
        scale = max(1, int(math.ceil(max(s.width, s.height) / 2048)))
        a = s.read(bi, out_shape=(max(1, s.height // scale), max(1, s.width // scale)), resampling=Resampling.average).astype("float32")
        if s.nodata is not None and not math.isnan(s.nodata):
            a[a == s.nodata] = np.nan
        b = transform_bounds(s.crs, "EPSG:4326", *s.bounds)
        unit, name = s.tags().get("unit", ""), (names[bi - 1] or s.tags().get("index", "")).lower()
        # The values themselves, for download: the band shown, as it was served.
        tif = out / "values.tif"
        prof = s.profile | dict(count=1, driver="GTiff", compress="deflate")
        with rasterio.open(tif, "w", **prof) as d:
            d.write(s.read(bi), 1)
            d.set_band_description(1, names[bi - 1] or "value")
            d.update_tags(**s.tags())
        res_m = abs(s.transform.a) * (111320 if s.crs and s.crs.is_geographic else 1)
        shape = (s.height, s.width)
    valid = np.isfinite(a)
    if not valid.any():
        raise ValueError("the raster has no valid cells to draw")
    lo, hi = (float(x) for x in np.percentile(a[valid], [2, 98]))
    palette = str(params.get("params", {}).get("palette") or "auto")
    if palette == "auto":
        palette = "green" if name in ("ndvi", "evi", "savi") else "water" if name in ("ndwi", "mndwi", "ndmi") else "orange"
    if palette == "water":  # around zero: water above, land below
        m = max(abs(lo), abs(hi)) or 1.0
        lo, hi = -m, m
    elif palette == "green":
        lo = max(lo, 0.0)  # below zero is water or bare ground: the lightest step
    if hi <= lo:
        hi = lo + 1e-6
    stops = np.array([[int(c[i:i + 2], 16) for i in (1, 3, 5)] for c in RAMPS[palette]], dtype="float32")
    t = np.clip((np.nan_to_num(a, nan=lo) - lo) / (hi - lo), 0, 1) * (len(stops) - 1)
    i0 = np.minimum(t.astype(int), len(stops) - 2)
    f = (t - i0)[..., None]
    rgb = stops[i0] * (1 - f) + stops[i0 + 1] * f
    rgba = np.dstack([rgb, np.where(valid, 235, 0)]).astype("uint8")
    png = out / "image.png"
    Image.fromarray(rgba, "RGBA").save(png)
    w, s_, e, n = b
    share = float(valid.mean())
    return {"outputs": {"image": {
        "path": str(tif), "kind": "raster", "crs": "EPSG:4326",
        "summary": f"raster {shape[1]}×{shape[0]} @ ~{res_m:,.0f} m, {name or 'values'} {lo:.2f} … {hi:.2f} {unit} (2nd–98th percentile), {share:.0%} of cells with a value",
        "style": {"ramp": {"lo": round(lo, 4), "hi": round(hi, 4), "colors": RAMPS[palette], "unit": unit, "name": name}},
        "preview": {"raster": {"png": str(png), "coordinates": [[w, n], [e, n], [e, s_], [w, s_]]}}}},
        "checks": [{"name": "image.drawn", "ok": True, "detail": f"{shape[1]}×{shape[0]} cells at ~{res_m:,.0f} m; colour scale {lo:.2f} … {hi:.2f} {unit}; {share:.0%} of cells have a value"}]}


def feature_map(params: dict, context) -> dict:
    """Features as a result in their own form: those that meet the request area, for the map, as a list and as GeoJSON."""
    src = _read_fc(_inp(params, "features")["path"])["features"]
    b = params.get("bbox")
    area = box(*b) if b else None
    feats = [f for f in src if f.get("geometry") and (area is None or shape(f["geometry"]).intersects(area))]
    if not feats:
        raise ValueError("features.found failed: no feature of this layer lies in the request area")
    kinds = sorted({f["geometry"]["type"].replace("Multi", "") for f in feats})
    filled = lambda k: sum(1 for f in feats if f.get("properties", {}).get(k) not in (None, ""))
    # The name column most features have; columns hardly any feature fills are left out of the list.
    label = max(("name", "name_en", "name_zh", "title"), key=filled)
    label = label if filled(label) else None
    named = filled(label) if label else 0
    keys = list(dict.fromkeys(k for f in feats[:200] for k, v in f.get("properties", {}).items() if not k.startswith("_") and isinstance(v, (str, int, float))))
    cols = ([label] if label else []) + [k for k in keys if k != label and not k.startswith("name") and filled(k) >= len(feats) / 4][:5]
    rows = [[f.get("properties", {}).get(c) for c in cols] for f in feats[:500]]
    out = Path(params["out_dir"]) / "features.geojson"
    shown = feats[:5000]
    return {"outputs": {"features": {
        "path": _write_fc(out, feats), "kind": "vector", "crs": "EPSG:4326",
        "summary": f"{len(feats):,} features ({', '.join(kinds)}) in the area" + (f", {named:,} with a name" if label else ""),
        "table": {"columns": cols, "rows": rows} if cols else None,
        "preview": {"geojson": _preview_fc(shown, keep=tuple(cols))}}},
        "checks": [{"name": "features.drawn", "ok": True, "detail": f"{len(feats):,} of {len(src):,} features read lie in the request area" + ("" if len(shown) == len(feats) else f"; the map shows the first {len(shown):,}")}]}


def zonal_mean(params: dict, context) -> dict:
    """Area-weighted mean of a continuous raster per zone (elevation, rainfall …). Refuses count rasters."""
    vp = _inp(params, "values")["path"]
    vk = _value_kind(vp)
    if vk == "count":
        raise ValueError("values.continuous failed: the raster holds counts; average a density or sum the counts instead")
    with rasterio.open(vp) as s:
        a = s.read(1, masked=True).astype("float64")
        tr, unit = s.transform, s.tags().get("unit", "")
    vals, valid = a.filled(0.0), (~np.ma.getmaskarray(a)).astype("float64")
    feats, empty = [], []
    for f in _zone_feats(params):
        g = shape(f["geometry"])
        zf = _zone_fraction(g, tr, a.shape)
        w = (zf[1] * valid[zf[0]]) if zf else None
        if w is None or w.sum() == 0:
            # Smaller than a cell, or between valid cells: take the nearest valid cell to its centre (within 2 cells), flagged.
            near = _nearest_valid(g, tr, valid, 2)
            if near is None:
                empty.append(_named(f).get("name_en") or "?")
                continue
            v = float(vals[near])
            feats.append({"type": "Feature", "geometry": f["geometry"], "properties": {
                **_named(f), "value": round(v, 2), "label": "mean", "unit": unit, "std": None, "min": round(v, 2), "max": round(v, 2),
                "valid_share": 0.0, "cells": 0.0, "approx": "nearest cell"}})
            continue
        sub = vals[zf[0]]
        v = float((sub * w).sum() / w.sum())
        # Spread within the zone (area-weighted), its range, how much of it has data, and on how many cells it rests.
        sd = float(np.sqrt(max(0.0, (w * (sub - v) ** 2).sum() / w.sum())))
        inside = w > 0
        share = float(w.sum() / max(zf[1].sum(), 1e-12))
        feats.append({"type": "Feature", "geometry": f["geometry"], "properties": {
            **_named(f), "value": round(v, 2), "label": "mean", "unit": unit, "std": round(sd, 2),
            "min": round(float(sub[inside].min()), 2), "max": round(float(sub[inside].max()), 2),
            "valid_share": round(min(1.0, share), 3), "cells": round(float(zf[1].sum()), 1)}})
    vs = [f["properties"]["value"] for f in feats]
    approx = [f["properties"].get("name_en") or "?" for f in feats if f["properties"].get("approx")]
    partial = [f["properties"].get("name_en") or "?" for f in feats if f["properties"]["valid_share"] < 0.8 and not f["properties"].get("approx")]
    few = [f["properties"].get("name_en") or "?" for f in feats if f["properties"]["cells"] < 4]
    return _zone_out(params, feats, "mean", unit, f"{len(feats)} zones, mean {min(vs):,.1f}–{max(vs):,.1f} {unit}" if vs else "no zone has valid cells",
                     [{"name": "coverage.complete", "ok": not empty, "detail": f"every zone has valid cells" if not empty else f"no valid cells in {', '.join(empty[:5])}"},
                      {"name": "warning:coverage.partial", "ok": True, "detail": f"{len(partial)} zones have data for < 80% of their area: {', '.join(partial[:6])}" if partial else "every zone has data for ≥ 80% of its area"},
                      *([{"name": "warning:zone.smaller_than_cell", "ok": True, "detail": f"{len(approx)} zones are smaller than one raster cell; they take the nearest cell's value: {', '.join(approx[:6])}"}] if approx else []),
                      {"name": "warning:resolution.coarse", "ok": True, "detail": f"{len(few)} zones rest on fewer than 4 raster cells: {', '.join(few[:6])}" if few else "every zone spans at least 4 raster cells"}])


def zonal_density(params: dict, context) -> dict:
    """People per km²: zone total of a count raster divided by the zone's geodesic area."""
    from pyproj import Geod
    vp = _inp(params, "values")["path"]
    if _value_kind(vp) != "count":
        raise ValueError("values.count failed: density needs a count raster")
    with rasterio.open(vp) as s:
        a = np.nan_to_num(s.read(1).astype("float64"), nan=0.0)
        tr = s.transform
    geod = Geod(ellps="WGS84")
    feats, tot_zone, cover = [], 0.0, np.zeros(a.shape)
    for f in _zone_feats(params):
        g = shape(f["geometry"])
        zf = _zone_fraction(g, tr, a.shape)
        n = float((a[zf[0]] * zf[1]).sum()) if zf else 0.0
        if zf:
            cover[zf[0]] += zf[1]
        km2 = abs(geod.geometry_area_perimeter(g)[0]) / 1e6
        tot_zone += n
        feats.append({"type": "Feature", "geometry": f["geometry"], "properties": {**_named(f), "value": round(n / km2, 1) if km2 else 0.0,
                      "label": "people per km²", "unit": "people/km²", "population": round(n), "area_km2": round(km2, 1)}})
    ras = float((a * np.clip(cover, 0, 1)).sum())
    err = abs(tot_zone - ras) / ras if ras else 0.0
    return _zone_out(params, feats, "density", "people/km²", f"{len(feats)} zones, {tot_zone:,.0f} people",
                     [{"name": "mass.conserved", "ok": err <= 0.005, "detail": f"zone total {tot_zone:,.0f} vs raster {ras:,.0f} ({err:.3%})"}])


LANDCOVER = {"tree": 10, "shrub": 20, "grass": 30, "cropland": 40, "built": 50, "bare": 60, "snow": 70, "water": 80, "wetland": 90, "mangrove": 95, "moss": 100}


def class_share(params: dict, context) -> dict:
    """Share (0–1) of each zone covered by one land-cover class."""
    cls = str(params.get("params", {}).get("class", "built"))
    if cls not in LANDCOVER:
        raise ValueError(f"unknown class {cls!r}; one of {', '.join(LANDCOVER)}")
    vp = _inp(params, "values")["path"]
    if _value_kind(vp) not in ("categorical", None):
        raise ValueError("values.categorical failed: class shares need a categorical raster")
    with rasterio.open(vp) as s:
        a = s.read(1)
        tr, nod = s.transform, s.nodata
    code = LANDCOVER[cls]
    valid = (a != (nod if nod is not None else -1)).astype("float64")
    hit = (a == code).astype("float64")
    feats = []
    for f in _zone_feats(params):
        zf = _zone_fraction(shape(f["geometry"]), tr, a.shape)
        den = float((zf[1] * valid[zf[0]]).sum()) if zf else 0.0
        r = float((zf[1] * hit[zf[0]]).sum()) / den if den else 0.0
        feats.append({"type": "Feature", "geometry": f["geometry"], "properties": {**_named(f), "value": round(r, 4), "label": f"{cls} share", "unit": "share", "class": cls}})
    ok = all(0 <= f["properties"]["value"] <= 1 for f in feats)
    return _zone_out(params, feats, f"{cls} share", "share", f"{len(feats)} zones, {cls} share",
                     [{"name": "ratio.bounded", "ok": ok, "detail": "every share within [0, 1]"}])


def point_count(params: dict, context) -> dict:
    """Number of points (e.g. hospitals) inside each zone."""
    from shapely.prepared import prep as _prep
    pts = [shape(f["geometry"]) for f in _read_fc(_inp(params, "points")["path"])["features"]]
    feats, assigned = [], 0
    for f in _zone_feats(params):
        g = _prep(shape(f["geometry"]))
        n = sum(1 for p in pts if g.contains(p))
        assigned += n
        feats.append({"type": "Feature", "geometry": f["geometry"], "properties": {**_named(f), "value": n, "label": "count", "unit": "count"}})
    share = assigned / len(pts) if pts else 1.0
    return _zone_out(params, feats, "count", "count", f"{len(feats)} zones, {assigned} of {len(pts)} points",
                     [{"name": "points.assigned", "ok": share >= 0.95 or not pts, "detail": f"{assigned}/{len(pts)} points fall inside a zone ({share:.0%})"}])


def line_density(params: dict, context) -> dict:
    """Length of lines (roads, railways) per km² of each zone: geodesic length and area on the WGS84 ellipsoid."""
    from pyproj import Geod
    from shapely.strtree import STRtree
    geod = Geod(ellps="WGS84")

    def km(g) -> float:
        if g.is_empty:
            return 0.0
        if g.geom_type in ("LineString", "MultiLineString", "LinearRing"):
            return geod.geometry_length(g) / 1e3
        if g.geom_type == "GeometryCollection":
            return sum(km(x) for x in g.geoms)
        return 0.0  # a line touching a zone at a point adds no length

    def within(line, z) -> float:
        part = line.intersection(z)
        if part.is_empty:
            return 0.0
        # A road running along a border belongs half to each side, so neighbouring zones do not both count it in full.
        return km(part) - 0.5 * km(line.intersection(z.boundary))

    lines = [g for g in (shape(f["geometry"]) for f in _read_fc(_inp(params, "lines")["path"])["features"] if f.get("geometry")) if not g.is_empty]
    tree = STRtree(lines) if lines else None
    total = sum(km(g) for g in lines)
    feats, inside = [], 0.0
    for f in _zone_feats(params):
        z = shape(f["geometry"])
        if not z.is_valid:
            z = z.buffer(0)
        n = sum(within(lines[i], z) for i in tree.query(z)) if tree is not None else 0.0
        km2 = abs(geod.geometry_area_perimeter(z)[0]) / 1e6
        inside += n
        feats.append({"type": "Feature", "geometry": f["geometry"], "properties": {**_named(f), "value": round(n / km2, 4) if km2 else 0.0,
                      "label": "km per km²", "unit": "km/km²", "length_km": round(n, 1), "area_km2": round(km2, 1)}})
    # Zones do not overlap, so their lengths add up to at most the length of the lines (else a road was counted twice).
    ok = inside <= total * 1.001 + 0.01
    return _zone_out(params, feats, "density", "km/km²", f"{len(feats)} zones, {inside:,.0f} km of {len(lines)} lines",
                     [{"name": "length.bounded", "ok": ok, "detail": f"{inside:,.0f} km inside zones of {total:,.0f} km in the layer"}])


# ------------------------------------------------- combining indicators per zone (multi-criteria)

def _zone_values(params: dict, port: str) -> list[dict]:
    """Features of a zone table that carry a numeric value."""
    v = (params.get("inputs") or {}).get(port)
    if not v:
        return []
    return [f for f in _read_fc(v["path"])["features"] if isinstance(f.get("properties", {}).get("value"), (int, float))]


def _zkeys(p: dict) -> dict:
    """Ways to recognise the same zone in two tables: ISO3 code, zone id, name."""
    out = {}
    if p.get("iso3"):
        out["iso3"] = str(p["iso3"]).upper()
    if p.get("id") not in (None, ""):
        out["id"] = str(p["id"])
    n = p.get("name_en") or p.get("name")
    if n:
        out["name"] = " ".join(str(n).lower().replace("-", " ").split())
    return out


def _join(tables: list[list[dict]]) -> tuple[str, list[tuple[dict, list[float]]], list[str]]:
    """Join zone tables on the key that matches most zones in all of them. Zones missing from any table are dropped, never imputed."""
    best = ("name", [], [])
    for kind in ("iso3", "id", "name"):
        maps = [{_zkeys(f["properties"]).get(kind): f for f in t if _zkeys(f["properties"]).get(kind)} for t in tables]
        common = set(maps[0]).intersection(*maps[1:]) if maps and all(maps) else set()
        if len(common) > len(best[1]):
            rows = [(maps[0][k], [float(m[k]["properties"]["value"]) for m in maps]) for k in sorted(common)]
            dropped = sorted({(f["properties"].get("name_en") or f["properties"].get("name") or "?") for t in tables for f in t
                              if _zkeys(f["properties"]).get(kind) not in common})
            best = (kind, rows, dropped)
    return best


def _norm(vals: list[float], how: str) -> tuple[list[float], bool]:
    lo, hi = min(vals), max(vals)
    if hi - lo < 1e-12:
        return [0.5] * len(vals), True
    if how == "rank":
        order = sorted(range(len(vals)), key=lambda i: vals[i])
        r = [0.0] * len(vals)
        for pos, i in enumerate(order):
            r[i] = pos / (len(vals) - 1)
        return r, False
    return [(v - lo) / (hi - lo) for v in vals], False


def _csv(s, n: int, cast=str, default=None) -> list:
    xs = [x.strip() for x in str(s or "").split("|" if cast is str else ",") if x.strip()]
    return [cast(xs[i]) if i < len(xs) else default for i in range(n)]


def zone_score(params: dict, context) -> dict:
    """Multi-criteria score per zone: each criterion normalised to 0–1 (flipped when lower is better), weighted mean,
    optional top-N selection. Reports the join, correlated criteria and how stable the ranking is when weights change."""
    p = params.get("params", {})
    ports = [k for k in ("c1", "c2", "c3", "c4", "c5", "c6") if (params.get("inputs") or {}).get(k)]
    if len(ports) < 2:
        raise ValueError("criteria.count failed: a score needs at least two criteria")
    tables = [_zone_values(params, k) for k in ports]
    for k, t in zip(ports, tables):
        if not t:
            raise ValueError(f"inputs.numeric failed: criterion {k} has no numeric values per zone")
    n = len(ports)
    dirs = [d if d in ("high", "low") else "high" for d in _csv(str(p.get("directions", "")).replace(",", "|"), n, str, "high")]
    weights = [max(0.0, w) for w in _csv(p.get("weights", ""), n, float, 1.0)]
    if sum(weights) <= 0:
        weights = [1.0] * n
    labels = [x or ports[i] for i, x in enumerate(_csv(p.get("labels", ""), n, str, None))]
    how = p.get("normalize", "minmax") if p.get("normalize") in ("minmax", "rank") else "minmax"
    key, rows, dropped = _join(tables)
    if len(rows) < 2:
        raise ValueError(f"join.complete failed: only {len(rows)} zones appear in every criterion (joined by {key})")
    cols = list(zip(*[vals for _, vals in rows]))
    normed, flat = [], []
    for i, col in enumerate(cols):
        nv, const = _norm(list(col), how)
        if const:
            flat.append(labels[i])
        normed.append([1 - x if dirs[i] == "low" else x for x in nv])

    def scores(ws):
        tot = sum(ws) or 1.0
        return [sum(ws[i] * normed[i][j] for i in range(n)) / tot for j in range(len(rows))]

    sc = scores(weights)
    order = sorted(range(len(rows)), key=lambda j: -sc[j])
    top_n = int(p.get("top") or 0)
    share = float(p.get("top_share") or 0)
    k_sel = top_n if top_n > 0 else (max(1, round(share * len(rows))) if share > 0 else 0)
    k_chk = k_sel or max(3, len(rows) // 5)
    top = set(order[:k_chk])
    # Sensitivity: halve and double each weight in turn; how much of the top set survives?
    overlaps = []
    for i in range(n):
        for f in (0.5, 2.0):
            ws = [w * f if j == i else w for j, w in enumerate(weights)]
            s2 = scores(ws)
            t2 = set(sorted(range(len(rows)), key=lambda j: -s2[j])[:k_chk])
            overlaps.append(len(top & t2) / len(top))
    stable = min(overlaps) if overlaps else 1.0
    # Strongly correlated criteria count the same thing twice.
    corr = []
    for a in range(n):
        for b in range(a + 1, n):
            r = np.corrcoef(cols[a], cols[b])[0, 1] if len(rows) > 2 else 0.0
            if np.isfinite(r) and abs(r) >= 0.85:
                corr.append(f"{labels[a]} ~ {labels[b]} (r = {r:+.2f})")
    feats = []
    for rank, j in enumerate(order, 1):
        base, vals = rows[j]
        props = {**_named(base), "value": round(sc[j], 4), "label": "score", "unit": "score 0–1", "rank": rank,
                 "selected": bool(k_sel and rank <= k_sel)}
        for i in range(n):
            props[f"c{i + 1}"] = round(vals[i], 4)
            props[f"c{i + 1}_score"] = round(normed[i][j], 3)
        feats.append({"type": "Feature", "geometry": base["geometry"], "properties": props})
    total = max(len(t) for t in tables)
    joined = len(rows) / total if total else 0.0
    crit = "; ".join(f"{labels[i]} ({'higher' if dirs[i] == 'high' else 'lower'} ranks first, weight {weights[i]:g})" for i in range(n))
    checks = [
        {"name": "join.complete", "ok": joined >= 0.8, "detail": f"{len(rows)} of {total} zones have every criterion (joined by {key})" + (f"; dropped, not imputed: {', '.join(dropped[:6])}" if dropped else "")},
        {"name": "score.bounded", "ok": all(0 <= s <= 1 for s in sc), "detail": f"{how} normalisation; scores {min(sc):.2f}–{max(sc):.2f}"},
        {"name": "criteria.stated", "ok": True, "detail": crit},
        {"name": "sensitivity.weights" if stable >= 0.6 else "warning:ranking.sensitive", "ok": True,
         "detail": f"top {k_chk} keeps {stable:.0%} of its zones when any weight is halved or doubled"},
    ]
    if corr:
        checks.append({"name": "warning:criteria.correlated", "ok": True, "detail": "strongly correlated criteria weigh the same thing twice: " + ", ".join(corr)})
    if flat:
        checks.append({"name": "warning:criterion.constant", "ok": True, "detail": f"no variation across zones, so no effect on the ranking: {', '.join(flat)}"})
    best = feats[0]["properties"]
    summary = f"{len(feats)} zones scored on {n} criteria; best: {best.get('name_en') or best.get('name') or '?'} ({best['value']:.2f})" + (f"; top {k_sel} selected" if k_sel else "")
    return _zone_out(params, feats, "score", "score 0–1", summary, checks)


def zone_select(params: dict, context) -> dict:
    """Keep the zones that pass a rule on their value: the top N, the top share, or above / below a threshold."""
    p = params.get("params", {})
    rule, v = p.get("rule", "top_n"), float(p.get("value", 5))
    feats = _zone_values(params, "zones")
    order = sorted(feats, key=lambda f: -f["properties"]["value"])
    if rule == "top_n":
        keep = order[: max(1, int(v))]
    elif rule == "top_share":
        keep = order[: max(1, round(v * len(order)))]
    elif rule == "bottom_n":
        keep = order[::-1][: max(1, int(v))]
    elif rule == "above":
        keep = [f for f in order if f["properties"]["value"] > v]
    elif rule == "below":
        keep = [f for f in order if f["properties"]["value"] < v]
    else:
        raise ValueError(f"unknown rule {rule!r}")
    unit = (feats[0]["properties"].get("unit") if feats else "") or ""
    names = ", ".join((f["properties"].get("name_en") or f["properties"].get("name") or "?") for f in keep[:8])
    return _zone_out(params, keep, (feats[0]["properties"].get("label") if feats else "value") or "value", unit,
                     f"{len(keep)} of {len(feats)} zones ({rule} {v:g}): {names}",
                     [{"name": "selection.nonempty", "ok": bool(keep), "detail": f"{len(keep)} of {len(feats)} zones pass {rule} {v:g}"}])


def zone_ratio(params: dict, context) -> dict:
    """Numerator ÷ denominator per zone × scale, e.g. hospitals per 100 000 people. Zones with no denominator are dropped."""
    p = params.get("params", {})
    scale = float(p.get("scale", 1) or 1)
    key, rows, dropped = _join([_zone_values(params, "numerator"), _zone_values(params, "denominator")])
    feats, zero = [], []
    for base, (a, b) in rows:
        if b <= 0:
            zero.append(base["properties"].get("name_en") or base["properties"].get("name") or "?")
            continue
        feats.append({"type": "Feature", "geometry": base["geometry"], "properties": {
            **_named(base), "value": round(a / b * scale, 4), "label": f"per {scale:g}", "unit": f"per {scale:g}", "numerator": a, "denominator": b}})
    vs = [f["properties"]["value"] for f in feats]
    return _zone_out(params, feats, f"per {scale:g}", f"per {scale:g}", f"{len(feats)} zones, {min(vs):,.4g}–{max(vs):,.4g} per {scale:g}" if vs else "no zone has a denominator",
                     [{"name": "join.complete", "ok": bool(feats) and len(rows) >= 0.8 * (len(rows) + len(dropped)), "detail": f"{len(rows)} zones in both tables (joined by {key})" + (f"; dropped: {', '.join(dropped[:6])}" if dropped else "")},
                      {"name": "denominator.positive", "ok": bool(feats) and len(zero) <= 0.2 * max(1, len(rows)), "detail": "every zone has a positive denominator" if not zero else f"no denominator in {', '.join(zero[:6])}; left out"}])


def zone_change(params: dict, context) -> dict:
    """Change of a per-zone value between two periods: absolute, percent, or annualised percent (compound).
    The same zones are matched by code or name; zones missing in either period are dropped, never imputed."""
    p = params.get("params", {})
    mode = str(p.get("mode", "percent"))
    years = float(p.get("years", 0) or 0)
    t0, t1 = str(p.get("from", "before")), str(p.get("to", "after"))
    key, rows, dropped = _join([_zone_values(params, "before"), _zone_values(params, "after")])
    feats, nobase = [], []
    unit = {"absolute": "change", "percent": "%", "annual_percent": "%/year"}.get(mode, "%")
    for base, (a, b) in rows:
        if mode == "absolute":
            v = b - a
        elif a <= 0:
            nobase.append(base["properties"].get("name_en") or base["properties"].get("name") or "?")
            continue
        elif mode == "annual_percent" and years > 0:
            v = ((b / a) ** (1 / years) - 1) * 100 if b >= 0 else float("nan")
        else:
            v = (b / a - 1) * 100
        if v != v:  # NaN
            continue
        feats.append({"type": "Feature", "geometry": base["geometry"], "properties": {
            **_named(base), "value": round(v, 4), "unit": unit, "label": f"{t0} → {t1}", "before": a, "after": b, "from": t0, "to": t1}})
    vs = [f["properties"]["value"] for f in feats]
    total = len(rows) + len(dropped)
    checks = [
        {"name": "join.complete", "ok": bool(feats) and len(rows) >= 0.8 * total,
         "detail": f"{len(rows)} of {total} zones have both periods (joined by {key})" + (f"; dropped, not imputed: {', '.join(dropped[:6])}" if dropped else "")},
        {"name": "periods.distinct", "ok": t0 != t1, "detail": f"{t0} → {t1}" + ("" if t0 != t1 else ": the two periods are the same")},
    ]
    if mode != "absolute":
        checks.append({"name": "base.positive", "ok": len(nobase) <= 0.2 * max(1, len(rows)),
                       "detail": "every zone has a positive starting value" if not nobase else f"no starting value in {', '.join(nobase[:6])}; left out"})
    if feats and all(abs(f["properties"]["before"] - f["properties"]["after"]) < 1e-9 for f in feats):
        checks.append({"name": "warning:change.none", "ok": True, "detail": "every zone has the same value in both periods: the source may not differ between them"})
    summary = f"{len(feats)} zones, {t0} → {t1}: {min(vs):,.3g} … {max(vs):,.3g} {unit}" if vs else "no zone has both periods"
    return _zone_out(params, feats, f"{t0} → {t1}", unit, summary, checks)


def zone_trend(params: dict, context) -> dict:
    """Trend of a per-zone value over a series of periods: the least-squares slope per year, as a percentage of the
    zone's mean (percent_per_year) or in the value's own unit (absolute). Zones are matched by code or name across every
    period; a zone missing in any period is dropped, never imputed. Reports how well a straight line fits (R²)."""
    p = params.get("params", {})
    mode = str(p.get("mode", "percent_per_year"))
    series = (params.get("inputs") or {}).get("series") or []
    if isinstance(series, dict):
        series = [series]
    labels = [x.strip() for x in str(p.get("labels", "")).split(",") if x.strip()]
    if len(labels) != len(series):
        labels = [str(i) for i in range(len(series))]
    xs = [float(l[:4]) if l[:4].isdigit() else float(i) for i, l in enumerate(labels)]
    tables = [[f for f in _read_fc(v["path"])["features"] if isinstance(f.get("properties", {}).get("value"), (int, float))] for v in series]
    key, rows, dropped = _join(tables) if len(tables) >= 2 else ("name", [], [])
    n = len(xs)
    mx = sum(xs) / n if n else 0
    sxx = sum((x - mx) ** 2 for x in xs)
    unit = "%/year" if mode == "percent_per_year" else "per year"
    feats, flat, r2s = [], [], []
    for base, ys in rows:
        my = sum(ys) / n
        if sxx == 0:
            continue
        slope = sum((x - mx) * (y - my) for x, y in zip(xs, ys)) / sxx
        ss_tot = sum((y - my) ** 2 for y in ys)
        r2 = 1 - sum((y - (my + slope * (x - mx))) ** 2 for x, y in zip(xs, ys)) / ss_tot if ss_tot > 0 else 1.0
        if mode == "percent_per_year":
            if my <= 0:
                flat.append(base["properties"].get("name_en") or base["properties"].get("name") or "?")
                continue
            v = slope / my * 100
        else:
            v = slope
        r2s.append(r2)
        feats.append({"type": "Feature", "geometry": base["geometry"], "properties": {
            **_named(base), "value": round(v, 4), "unit": unit, "label": f"{labels[0]}–{labels[-1]} trend",
            "r2": round(r2, 3), "first": ys[0], "last": ys[-1], "series": [round(y, 4) for y in ys], "periods": labels}})
    vs = [f["properties"]["value"] for f in feats]
    total = len(rows) + len(dropped)
    med_r2 = sorted(r2s)[len(r2s) // 2] if r2s else 0
    checks = [
        {"name": "periods.count", "ok": n >= 3, "detail": f"{n} periods ({', '.join(labels[:8])}{'…' if n > 8 else ''})" + ("" if n >= 3 else "; a trend needs at least three")},
        {"name": "periods.distinct", "ok": len(set(labels)) == n, "detail": "every period is different" if len(set(labels)) == n else "some periods repeat"},
        {"name": "join.complete", "ok": bool(feats) and len(rows) >= 0.8 * max(1, total),
         "detail": f"{len(rows)} of {total} zones have every period (joined by {key})" + (f"; dropped, not imputed: {', '.join(dropped[:6])}" if dropped else "")},
    ]
    if mode == "percent_per_year":
        checks.append({"name": "base.positive", "ok": len(flat) <= 0.2 * max(1, len(rows)), "detail": "every zone has a positive mean" if not flat else f"no positive mean in {', '.join(flat[:6])}; left out"})
    if feats and med_r2 < 0.3:
        checks.append({"name": "warning:trend.weak", "ok": True, "detail": f"median R² {med_r2:.2f}: values move up and down more than along a line; read the slope with care"})
    if tables and len(tables) >= 2 and rows and all(len(set(round(y, 9) for y in ys)) == 1 for _, ys in rows):
        checks.append({"name": "warning:change.none", "ok": True, "detail": "every zone has the same value in every period: the source may not differ between them"})
    summary = (f"{len(feats)} zones, {labels[0]}–{labels[-1]} ({n} periods): {min(vs):,.3g} … {max(vs):,.3g} {unit}, median R² {med_r2:.2f}"
               if vs else "no zone has every period")
    out = _zone_out(params, feats, f"{labels[0]}–{labels[-1]} trend" if labels else "trend", unit, summary, checks)
    # The series of the zones with the steepest trends, for a chart.
    top = sorted(feats, key=lambda f: -abs(f["properties"]["value"]))[:5]
    if top:
        out["outputs"]["table"]["chart"] = {"x": xs, "xLabel": "period", "yLabel": "value",
                                            "series": [{"name": str(f["properties"].get("name_en") or f["properties"].get("name") or "?"), "y": f["properties"]["series"]} for f in top]}
    return out



# ----------------------------------------------------------- operators of published case studies (GGPG cases)

def _ints(v) -> list[int]:
    return [int(float(x)) for x in str(v or "").replace(";", ",").split(",") if x.strip()]


def _cond_on_grid(path: str, pop_shape, pop_tr, pop_crs, test, nodata_as: str) -> tuple[np.ndarray, np.ndarray]:
    """Share (0–1) of each population cell where `test` holds on the condition raster, and the share with data."""
    with rasterio.open(path) as s:
        a = s.read(1, masked=True).astype("float64")
        src_tr, src_crs = s.transform, s.crs
    data = ~np.ma.getmaskarray(a) & np.isfinite(a.filled(np.nan))
    vals = a.filled(np.nan)
    hit = np.zeros(vals.shape, "float32")
    hit[data] = test(vals[data]).astype("float32")
    if nodata_as == "false":  # no modelled flooding = not flooded: cells without data count as tested false
        data = np.ones_like(data)
    share, valid = np.zeros(pop_shape, "float32"), np.zeros(pop_shape, "float32")
    finer = abs(src_tr.a) < abs(pop_tr.a) * 0.75
    rs = Resampling.average if finer else Resampling.nearest
    reproject(hit, share, src_transform=src_tr, src_crs=src_crs, dst_transform=pop_tr, dst_crs=pop_crs, resampling=rs)
    reproject(data.astype("float32"), valid, src_transform=src_tr, src_crs=src_crs, dst_transform=pop_tr, dst_crs=pop_crs, resampling=rs)
    return np.clip(share, 0, 1).astype("float64"), np.clip(valid, 0, 1).astype("float64")


def _pop_grid(params: dict) -> tuple[np.ndarray, Any, Any, dict]:
    pp = _inp(params, "population")["path"]
    if _value_kind(pp) != "count":
        raise ValueError("values.count failed: population must be a count raster")
    with rasterio.open(pp) as s:
        return np.nan_to_num(s.read(1).astype("float64"), nan=0.0).clip(0), s.transform, s.crs, s.profile


def _share_table(params: dict, pop: np.ndarray, tr, inside: np.ndarray, valid: np.ndarray, label: str, extra=None) -> tuple[list[dict], list[str], float, float]:
    feats, gaps, tot_p, tot_in = [], [], 0.0, 0.0
    for f in _zone_feats(params):
        zf = _zone_fraction(shape(f["geometry"]), tr, pop.shape)
        if not zf:
            continue
        w = pop[zf[0]] * zf[1]
        n, n_in = float(w.sum()), float((w * inside[zf[0]]).sum())
        known = float((w * valid[zf[0]]).sum())
        tot_p, tot_in = tot_p + n, tot_in + n_in
        if n and known / n < 0.8:
            gaps.append(_named(f).get("name_en") or _named(f).get("name") or "?")
        props = {**_named(f), "value": round(n_in / n, 4) if n else None, "label": label, "unit": "share",
                 "population": round(n), "people": round(n_in), "known_share": round(known / n, 3) if n else None}
        if extra:
            props.update(extra(zf, w))
        feats.append({"type": "Feature", "geometry": f["geometry"], "properties": props})
    return feats, gaps, tot_p, tot_in


def pop_share_where(params: dict, context) -> dict:
    """Share of each zone's population where a condition holds on another raster: value > threshold (flood depth),
    value <= threshold (travel time) or value in a class list (degree of urbanisation)."""
    p = params.get("params", {})
    op, thr = str(p.get("op", ">")), float(p.get("threshold", 0) or 0)
    classes = _ints(p.get("classes"))
    label = str(p.get("label") or "population share")
    tests = {">": lambda v: v > thr, ">=": lambda v: v >= thr, "<": lambda v: v < thr, "<=": lambda v: v <= thr}
    if op == "in":
        if not classes:
            raise ValueError("op 'in' needs a class list (classes)")
        test = lambda v: np.isin(np.round(v).astype(int), classes)  # noqa: E731
    elif op in tests:
        test = tests[op]
    else:
        raise ValueError(f"unknown op {op!r}; one of >, >=, <, <=, in")
    pop, tr, crs, _ = _pop_grid(params)
    cp = _inp(params, "condition")["path"]
    inside, valid = _cond_on_grid(cp, pop.shape, tr, crs, test, str(p.get("nodata_as", "unknown")))
    with rasterio.open(cp) as s:
        cunit = s.tags().get("unit") or s.tags().get("units") or ""
        cvals = s.read(1, masked=True)
    feats, gaps, tot_p, tot_in = _share_table(params, pop, tr, inside, valid, label)
    vs = [f["properties"]["value"] for f in feats if f["properties"]["value"] is not None]
    cond = f"{'class in ' + ','.join(map(str, classes)) if op == 'in' else f'value {op} {thr:g} {cunit}'.strip()}"
    return _zone_out(params, feats, label, "share",
                     f"{len(feats)} zones, {tot_in:,.0f} of {tot_p:,.0f} people where {cond} ({(tot_in / tot_p if tot_p else 0):.1%})" if feats else "no zone overlaps the population grid",
                     [{"name": "ratio.bounded", "ok": all(0 <= v <= 1 for v in vs), "detail": "every share within [0, 1]"},
                      {"name": "mass.bounded", "ok": tot_in <= tot_p + 1e-6, "detail": f"{tot_in:,.0f} people meeting the condition ≤ {tot_p:,.0f} people"},
                      {"name": "warning:condition.coverage", "ok": True,
                       "detail": f"the condition layer has no data for > 20% of the people in {', '.join(gaps[:6])}" if gaps else
                                 f"the condition layer covers ≥ 80% of the people of every zone (condition: {cond}; range {float(cvals.min()):g}–{float(cvals.max()):g})" if cvals.count() else "condition layer empty"}])


def access_share(params: dict, context) -> dict:
    """Rural Access Index: share of the (rural) population within `distance_km` of the lines (roads), per zone."""
    p = params.get("params", {})
    dist_m = float(p.get("distance_km", 2)) * 1000
    pop, tr, crs, _ = _pop_grid(params)
    lines = [shape(f["geometry"]) for f in _read_fc(_inp(params, "lines")["path"])["features"] if f.get("geometry")]
    fwd, back = _to_utm(params), _to_wgs(params)
    if lines:
        buf = shp_transform(back, unary_union([shp_transform(fwd, g).buffer(dist_m, 8) for g in lines]))
        near = _fraction_grid([buf], pop.shape, tr, 3)
    else:
        near = np.zeros(pop.shape)
    rural_note = "all people (no degree-of-urbanisation layer given)"
    rural = np.ones(pop.shape)
    if params.get("inputs", {}).get("rural"):
        rs = _ints(p.get("rural_classes") or "11,12,13")
        rural, _ = _cond_on_grid(_inp(params, "rural")["path"], pop.shape, tr, crs, lambda v: np.isin(np.round(v).astype(int), rs), "unknown")
        rural_note = f"rural people only (degree-of-urbanisation classes {','.join(map(str, rs))})"
    rpop = pop * rural
    feats, _, tot_p, tot_in = _share_table({**params}, rpop, tr, near, np.ones(pop.shape), "rural access")
    for f in feats:
        f["properties"]["label"] = "share within %g km of a road" % (dist_m / 1000)
    vs = [f["properties"]["value"] for f in feats if f["properties"]["value"] is not None]
    return _zone_out(params, feats, "access share", "share",
                     f"{len(feats)} zones, {tot_in:,.0f} of {tot_p:,.0f} {('rural ' if 'rural people' in rural_note else '')}people within {dist_m / 1000:g} km of {len(lines)} lines ({(tot_in / tot_p if tot_p else 0):.1%})",
                     [{"name": "ratio.bounded", "ok": all(0 <= v <= 1 for v in vs), "detail": "every share within [0, 1]"},
                      {"name": "lines.present", "ok": bool(lines), "detail": f"{len(lines)} lines buffered {dist_m:g} m (straight line, {_utm(params)})"},
                      {"name": "warning:population.scope", "ok": True, "detail": rural_note}])


def two_step_fca(params: dict, context) -> dict:
    """Two-step floating catchment area on the population grid (straight-line catchment, capacity 1 per facility
    unless a capacity field is given): A_i = Σ_j∈d S_j / Σ_k∈d P_k; per zone the population-weighted mean × 10,000."""
    p = params.get("params", {})
    d_km = float(p.get("catchment_km", 10))
    cap_field = str(p.get("capacity_field", "") or "")
    pop, tr, crs, _ = _pop_grid(params)
    fac = [f for f in _read_fc(_inp(params, "supply")["path"])["features"] if f.get("geometry")]
    pts = [shape(f["geometry"]) for f in fac]
    pts = [g if g.geom_type == "Point" else g.representative_point() for g in pts]
    caps = np.array([max(_num(f.get("properties", {}).get(cap_field)) or 1.0, 0.0) if cap_field else 1.0 for f in fac])
    h, w = pop.shape
    rows, cols = np.nonzero(pop > 0)
    xs, ys = rasterio.transform.xy(tr, rows, cols)
    xs, ys = np.asarray(xs), np.asarray(ys)
    lat0 = float(np.mean(ys)) if len(ys) else 0.0
    kx, ky = 111.32 * math.cos(math.radians(lat0)), 110.57  # km per degree near the area (local equirectangular)
    cx, cy = xs * kx, ys * ky
    P = pop[rows, cols]
    R = np.zeros(len(pts))
    reach = []
    for j, g in enumerate(pts):
        dx, dy = cx - g.x * kx, cy - g.y * ky
        m = np.nonzero(dx * dx + dy * dy <= d_km * d_km)[0]
        reach.append(m)
        tot = float(P[m].sum())
        R[j] = caps[j] / tot if tot > 0 else 0.0
    A = np.zeros(len(P))
    for j, m in enumerate(reach):
        A[m] += R[j]
    grid = np.zeros(pop.shape)
    grid[rows, cols] = A * 10_000
    feats = []
    for f in _zone_feats(params):
        zf = _zone_fraction(shape(f["geometry"]), tr, pop.shape)
        if not zf:
            continue
        wgt = pop[zf[0]] * zf[1]
        n = float(wgt.sum())
        v = float((wgt * grid[zf[0]]).sum() / n) if n else None
        no = float((wgt * (grid[zf[0]] == 0)).sum())
        feats.append({"type": "Feature", "geometry": f["geometry"], "properties": {**_named(f), "value": round(v, 3) if v is not None else None,
                      "label": "facilities per 10,000 people within reach", "unit": "per 10,000", "population": round(n), "people_without_access": round(no)}})
    supply, served = float(caps.sum()), float((A * P).sum())
    used = sum(1 for m in reach if len(m))
    return _zone_out(params, feats, "2SFCA access", "per 10,000",
                     f"{len(feats)} zones, {len(pts)} facilities, catchment {d_km:g} km",
                     [{"name": "supply.conserved", "ok": abs(served - float(caps[[len(m) > 0 for m in reach]].sum() if len(pts) else 0)) <= 1e-6 * max(supply, 1),
                       "detail": f"Σ access × population = {served:,.2f} = capacity of facilities with people in reach ({used} of {len(pts)})"},
                      {"name": "facilities.present", "ok": bool(pts), "detail": f"{len(pts)} facilities"},
                      {"name": "warning:catchment.straight_line", "ok": True, "detail": f"catchments are straight-line {d_km:g} km circles, not travel time"}])


def point_mean(params: dict, context) -> dict:
    """Mean of a numeric point attribute inside each zone (relative wealth index tiles …)."""
    field = str(params.get("params", {}).get("field", "value"))
    src = _read_fc(_inp(params, "points")["path"])["features"]
    pts, vals = [], []
    for f in src:
        v = _num((f.get("properties") or {}).get(field))
        if v is not None and f.get("geometry"):
            pts.append(shape(f["geometry"]))
            vals.append(v)
    tree = STRtree(pts) if pts else None
    feats, used = [], 0
    for f in _zone_feats(params):
        g = shape(f["geometry"])
        idx = [int(i) for i in tree.query(g, predicate="contains")] if tree is not None else []
        vs = [vals[i] for i in idx]
        used += len(vs)
        feats.append({"type": "Feature", "geometry": f["geometry"], "properties": {**_named(f), "value": round(float(np.mean(vs)), 3) if vs else None,
                      "label": f"mean {field}", "unit": "", "points": len(vs), "std": round(float(np.std(vs)), 3) if len(vs) > 1 else None}})
    few = [f["properties"].get("name_en") or "?" for f in feats if f["properties"]["points"] < 3]
    return _zone_out(params, feats, f"mean {field}", "", f"{len(feats)} zones, {used} of {len(pts)} points with '{field}'",
                     [{"name": "points.present", "ok": bool(pts), "detail": f"{len(pts)} points carry '{field}'" if pts else f"no point carries '{field}'"},
                      {"name": "warning:points.few", "ok": True, "detail": f"{len(few)} zones hold fewer than 3 points: {', '.join(few[:6])}" if few else "every zone holds at least 3 points"}])


SKILLS = {
    "zone-trend": zone_trend,
    "zone-change": zone_change,
    "zone-score": zone_score,
    "zone-select": zone_select,
    "zone-ratio": zone_ratio,
    "walk-service-area": walk_service_area,
    "buffer": buffer,
    "coverage-ratio": coverage_ratio,
    "raster-align": raster_align,
    "exposure-overlay": exposure_overlay,
    "zonal-stats": zonal_stats,
    "reproject": reproject_vector,
    "choropleth": choropleth,
    "raster-map": raster_map,
    "feature-map": feature_map,
    "uncertainty-note": uncertainty_note,
    "table-compare": table_compare,
    "region-join": region_join,
    "zonal-mean": zonal_mean,
    "zonal-density": zonal_density,
    "class-share": class_share,
    "point-count": point_count,
    "line-density": line_density,
    "pop-share-where": pop_share_where,
    "access-share": access_share,
    "two-step-fca": two_step_fca,
    "point-mean": point_mean,
}

# Raster analysis (extraction, change detection, classification, exposure, proximity, overlay) lives in its own module
# and joins the same table: one library, one version, carried whole by every node that carries it.
from . import analysis as _analysis  # noqa: E402

SKILLS.update(getattr(_analysis, "SKILLS", {}))
