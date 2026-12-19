"""Raster analysis for imagery, hazard and siting tasks: extraction, change detection, classification, exposure,
proximity and weighted overlay.

numpy only (no scipy, no scikit-learn): each method is small enough to state in full in its evidence, and a GeoNode that
carries this library needs nothing beyond the platform's own requirements.

Every operator says what it did in `checks` (threshold used and how it was chosen, agreement with the reference,
consistency of the weights), so a result is never a picture without its method.
"""
from __future__ import annotations

import json
import math

import numpy as np
import rasterio
from rasterio.enums import Resampling
from rasterio.transform import array_bounds
from rasterio.warp import reproject, transform_bounds
from shapely import STRtree
from shapely.geometry import Point, shape
from shapely.ops import transform as shp_transform
from shapely.ops import unary_union

from . import skills as K

BANDS = ["blue", "green", "red", "nir", "swir16", "swir22"]


# ------------------------------------------------------------------ helpers
def _profile(s) -> dict:
    """A raster's profile. A raster cut to the study area's outline (a data node does that when the area has a boundary)
    says how much of its grid lies inside it: kept here as `outline_share`, so that cells cut away are not counted as
    missing data, and written on to what is derived from it (_write)."""
    prof = dict(s.profile)
    try:
        share = float(s.tags().get("outline_share") or 0)
    except ValueError:
        share = 0.0
    if 0 < share < 1:
        prof["outline_share"] = share
    return prof


def _band(path: str, band: int = 1, like: dict | None = None, resampling=Resampling.bilinear):
    """One band as float32 with NaN where there is no data; on the grid of `like` (a profile) when that differs."""
    with rasterio.open(path) as s:
        a = s.read(band).astype("float32")
        nod = s.nodata
        if nod is not None and not (isinstance(nod, float) and math.isnan(nod)):
            a[a == nod] = np.nan
        prof, tags = _profile(s), s.tags()
        names = [str(d).lower() if d else "" for d in s.descriptions]
        moved = False
        if like is not None and (s.crs != like["crs"] or s.transform != like["transform"] or a.shape != (like["height"], like["width"])):
            dst = np.full((like["height"], like["width"]), np.nan, dtype="float32")
            reproject(a, dst, src_transform=s.transform, src_crs=s.crs, dst_transform=like["transform"], dst_crs=like["crs"],
                      resampling=resampling, src_nodata=np.nan, dst_nodata=np.nan)
            a, moved = dst, True
    return a, prof, tags, names, moved


def _bands(path: str, need: list[str]) -> tuple[dict[str, np.ndarray], dict]:
    """Named bands of a reflectance raster (blue, green, red, nir, swir16, swir22), read by name."""
    with rasterio.open(path) as s:
        names = [str(d).lower() if d else "" for d in s.descriptions]
        missing = [b for b in need if b not in names]
        if missing:
            raise ValueError(f"bands.present failed: needs bands {', '.join(need)}; the raster names {', '.join(n or '(unnamed)' for n in names)}")
        out = {}
        for b in need:
            a = s.read(names.index(b) + 1).astype("float32")
            if s.nodata is not None and not (isinstance(s.nodata, float) and math.isnan(s.nodata)):
                a[a == s.nodata] = np.nan
            out[b] = a
        return out, _profile(s)


def _named(path: str, need: list[str]) -> bool:
    """Whether a raster has bands with these names."""
    with rasterio.open(path) as s:
        names = [str(d).lower() if d else "" for d in s.descriptions]
    return all(b in names for b in need)


def _reflectance_on(path: str, need: list[str], like: dict | None) -> tuple[dict[str, np.ndarray], dict, bool]:
    """Named bands of a reflectance raster, on the grid of `like` when one is given."""
    with rasterio.open(path) as s:
        names = [str(d).lower() if d else "" for d in s.descriptions]
    missing = [b for b in need if b not in names]
    if missing:
        raise ValueError(f"bands.present failed: needs bands {', '.join(need)}; the raster names {', '.join(n or '(unnamed)' for n in names)}")
    out, prof, moved = {}, like, False
    for b in need:
        a, pr, _, _, mv = _band(path, names.index(b) + 1, like=like)
        out[b], prof, moved = a, prof or pr, moved or mv
    return out, prof, moved


def _nbr_pair(before: str, after: str) -> tuple[np.ndarray, np.ndarray, dict, np.ndarray, bool]:
    """NBR of two images on one grid, and the cells where it means nothing: open water or snow (MNDWI > 0) and cells
    too dark for a ratio (NIR + SWIR2 < 0.03), in either image."""
    need = ["green", "nir", "swir16", "swir22"]
    b0, like, _ = _reflectance_on(before, need, None)
    b1, _, moved = _reflectance_on(after, need, like)
    with np.errstate(invalid="ignore"):
        unsure = ((_nd(b0["green"], b0["swir16"]) > 0) | (_nd(b1["green"], b1["swir16"]) > 0)
                  | ((b0["nir"] + b0["swir22"]) < 0.03) | ((b1["nir"] + b1["swir22"]) < 0.03))
    n0, n1 = _nd(b0["nir"], b0["swir22"]), _nd(b1["nir"], b1["swir22"])
    # A cell counts only where all four bands of both images have a value: without green and SWIR1 nothing says it is land.
    whole = np.ones(n0.shape, dtype=bool)
    for b in need:
        whole &= np.isfinite(b0[b]) & np.isfinite(b1[b])
    n0[~whole], n1[~whole] = np.nan, np.nan
    return n0, n1, like, unsure, moved


def _nd(a: np.ndarray, b: np.ndarray) -> np.ndarray:
    with np.errstate(all="ignore"):
        v = (a - b) / (a + b)
    v[~np.isfinite(v)] = np.nan
    return v.astype("float32")


def _cell_km2(prof: dict) -> np.ndarray:
    """Area of the cells of each row, km² (a column to multiply a grid with). Degrees: on the sphere, by latitude."""
    tr, h = prof["transform"], prof["height"]
    crs = prof.get("crs")
    if isinstance(crs, str):
        crs = rasterio.crs.CRS.from_user_input(crs)
    if crs is not None and crs.is_geographic:
        lat0 = tr.f + tr.e * np.arange(h)
        lat1 = lat0 + tr.e
        r = 6371.0088
        a = r * r * math.radians(abs(tr.a)) * np.abs(np.sin(np.radians(lat0)) - np.sin(np.radians(lat1)))
        return a[:, None]
    return np.full((h, 1), abs(tr.a * tr.e) / 1e6)


def _write(path, arr: np.ndarray, like: dict, nodata, **tags) -> str:
    path.parent.mkdir(parents=True, exist_ok=True)
    prof = dict(driver="GTiff", height=arr.shape[0], width=arr.shape[1], count=1, dtype=arr.dtype.name, crs=like["crs"],
                transform=like["transform"], nodata=nodata, compress="deflate")
    with rasterio.open(path, "w", **prof) as d:
        d.write(arr, 1)
        d.update_tags(**{k: str(v) for k, v in tags.items()}, **({"outline_share": f"{like['outline_share']:.6f}"} if like.get("outline_share") else {}))
    return str(path)


def _corners(like: dict) -> list[list[float]]:
    w, s, e, n = transform_bounds(like["crs"], "EPSG:4326", *array_bounds(like["height"], like["width"], like["transform"]))
    return [[w, n], [e, n], [e, s], [w, s]]


def _class_png(arr: np.ndarray, like: dict, png, colors: dict[int, str], side: int = 1536) -> dict:
    """A picture of a class raster: one colour per class, nothing where there is no class. Nearest cell, never blended."""
    from PIL import Image

    step = max(1, math.ceil(max(arr.shape) / side))
    a = arr[::step, ::step]
    rgba = np.zeros((*a.shape, 4), dtype="uint8")
    for code, hx in colors.items():
        rgba[a == code] = (int(hx[1:3], 16), int(hx[3:5], 16), int(hx[5:7], 16), 215)
    png.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(rgba, "RGBA").save(png)
    return {"png": str(png), "coordinates": _corners(like)}


def _ramp_png(a: np.ndarray, like: dict, png, colors: list[str], lo: float, hi: float, side: int = 1536) -> dict:
    from PIL import Image

    step = max(1, math.ceil(max(a.shape) / side))
    v = a[::step, ::step]
    ok = np.isfinite(v)
    stops = np.array([[int(c[i:i + 2], 16) for i in (1, 3, 5)] for c in colors], dtype="float32")
    t = np.clip((np.nan_to_num(v, nan=lo) - lo) / ((hi - lo) or 1e-9), 0, 1) * (len(stops) - 1)
    i0 = np.minimum(t.astype(int), len(stops) - 2)
    f = (t - i0)[..., None]
    rgba = np.dstack([stops[i0] * (1 - f) + stops[i0 + 1] * f, np.where(ok, 230, 0)]).astype("uint8")
    png.parent.mkdir(parents=True, exist_ok=True)
    Image.fromarray(rgba, "RGBA").save(png)
    return {"png": str(png), "coordinates": _corners(like)}


def _classes_port(params: dict, name: str, arr: np.ndarray, like: dict, classes: list[dict], summary: str, label: str, label_zh: str | None = None, **tags) -> dict:
    """A class raster as an output: GeoTIFF (0 = no class / no data), picture, and the classes with their colours."""
    out = K._out(params)
    path = _write(out / f"{name}.tif", arr, like, 0, value_kind="categorical", classes=json.dumps([{k: c[k] for k in ("value", "label")} for c in classes]), **tags)
    present = [c for c in classes if bool((arr == c["value"]).any())]
    return {"path": path, "kind": "raster", "crs": str(like["crs"]), "summary": summary, "label": label,
            "style": {"classes": present or classes, "title": label, "title_zh": label_zh or label},
            "preview": {"raster": _class_png(arr, like, out / f"{name}.png", {c["value"]: c["color"] for c in classes})}}


def otsu(values: np.ndarray, bins: int = 256) -> tuple[float, float]:
    """Otsu's threshold (1979) of a sample, and η: the share of the variance the two classes explain (0 … 1).

    η near 1 means two well separated groups; a low η means the histogram has one mode and any threshold is arbitrary.
    """
    v = values[np.isfinite(values)]
    if v.size < 2:
        return 0.0, 0.0
    lo, hi = (float(x) for x in np.percentile(v, [0.5, 99.5]))
    if hi <= lo:
        return lo, 0.0
    hist, edges = np.histogram(np.clip(v, lo, hi), bins=bins, range=(lo, hi))
    p = hist / hist.sum()
    mids = (edges[:-1] + edges[1:]) / 2
    w0, m = np.cumsum(p), np.cumsum(p * mids)
    mt = m[-1]
    with np.errstate(divide="ignore", invalid="ignore"):
        between = (mt * w0 - m) ** 2 / (w0 * (1 - w0))
    between[~np.isfinite(between)] = 0
    i = int(np.argmax(between))
    total = float((((mids - mt) ** 2) * p).sum())
    return float(edges[i + 1]), (float(between[i]) / total if total > 0 else 0.0)


def _pick_threshold(v: np.ndarray, p: dict, default: float) -> tuple[float, str, str]:
    """(threshold, how it was chosen, why Otsu was not used — or '')."""
    fixed = float(p.get("threshold", default) if p.get("threshold", "") not in ("", None) else default)
    if str(p.get("method", "otsu")) != "otsu":
        return fixed, f"fixed value {fixed:g}", ""
    t, eta = otsu(v)
    lo, hi = p.get("min_threshold"), p.get("max_threshold")
    outside = (lo not in (None, "") and t < float(lo)) or (hi not in (None, "") and t > float(hi))
    need = float(p.get("min_separability", 0.6))
    if outside and p.get("clamp") and eta >= need:
        # Two clear groups, but their midpoint is not where this index separates the surfaces: keep to the bound.
        c = float(lo) if lo not in (None, "") and t < float(lo) else float(hi)
        return c, f"Otsu's method (η = {eta:.2f}) gave {t:.3f}, held to the bound {c:g} of the plausible range", ""
    if outside:
        return fixed, f"fixed value {fixed:g}", f"Otsu's threshold {t:.3f} lies outside the plausible range {lo} … {hi} (the scene probably holds one class only), so the fixed threshold {fixed:g} is used"
    if eta < need:
        return fixed, f"fixed value {fixed:g}", f"the histogram is not clearly two groups (Otsu's η = {eta:.2f} < {need:g}), so the fixed threshold {fixed:g} is used"
    return t, f"Otsu's method (η = {eta:.2f})", ""


def _mask_port(params: dict, hit: np.ndarray, valid: np.ndarray, like: dict, label: str, label_zh: str, color: str, summary: str, name: str = "mask", **tags) -> dict:
    """A yes/no raster: 1 where the thing is, 0 where it is not, 255 where nothing is known."""
    arr = np.where(valid, hit, False).astype("uint8")
    arr[~valid] = 255
    out = K._out(params)
    path = _write(out / f"{name}.tif", arr, like, 255, value_kind="categorical", classes=json.dumps([{"value": 1, "label": label, "label_zh": label_zh}], ensure_ascii=False), **tags)
    shown = np.where(arr == 1, 1, 0).astype("uint8")
    return {"path": path, "kind": "raster", "crs": str(like["crs"]), "summary": summary, "label": label,
            "style": {"classes": [{"value": 1, "label": label, "label_zh": label_zh, "color": color}], "title": label, "title_zh": label_zh},
            "preview": {"raster": _class_png(shown, like, out / f"{name}.png", {1: color})}}


def _cell_table(rows: list[dict]) -> dict:
    """A list of records as the table shape of an output: its columns, and one list of cells per row."""
    cols = list(dict.fromkeys(k for r in rows for k in r))
    return {"columns": cols, "rows": [[r.get(c) for c in cols] for r in rows]}


def _area(hit: np.ndarray, like: dict) -> float:
    return float((hit * _cell_km2(like)).sum())


def _valid_check(valid: np.ndarray, like: dict | None = None) -> dict:
    """Whether enough of the area has a value. When the raster was cut to the area's outline, the cells outside it are
    not missing data: the share is taken of the cells inside the outline."""
    s = float(valid.mean()) if valid.size else 0.0
    inside = (like or {}).get("outline_share")
    if inside:
        s = min(1.0, s / inside)
    of = "of the cells inside the area's boundary" if inside else "of the cells"
    return {"name": "valid.cells", "ok": s >= 0.5, "detail": f"{s:.0%} {of} have a value" + ("" if s >= 0.5 else " (cloud, no image, or outside the data): the result covers less than half of the area")}


# ------------------------------------------------------------------ extraction
def raster_threshold(params: dict, context) -> dict:
    """Cells of a continuous raster above (or below) a threshold, as a yes/no raster; the threshold by Otsu's method
    when the values form two groups, else a stated fixed value."""
    p = params.get("params", {})
    a, like, tags, names, _ = _band(K._inp(params, "values")["path"])
    valid = np.isfinite(a)
    if not valid.any():
        raise ValueError("values.present failed: the raster has no valid cells")
    what = (names[0] or tags.get("index") or "value").upper() if names else "value"
    thr, how, fell = _pick_threshold(a[valid], p, 0.0)
    above = str(p.get("keep", "above")) != "below"
    hit = np.where(valid, a > thr if above else a < thr, False)
    label, label_zh = str(p.get("label") or "above threshold"), str(p.get("label_zh") or p.get("label") or "高于阈值")
    km2, share = _area(hit, like), float(hit.sum() / valid.sum())
    rule = f"{what} {'>' if above else '<'} {thr:.3f}"
    port = _mask_port(params, hit, valid, like, label, label_zh, str(p.get("color") or "#2563eb"),
                      f"{label}: {km2:,.1f} km², {share:.1%} of the cells with a value ({rule}, {how})", threshold=round(thr, 4), rule=rule)
    checks = [{"name": "threshold.stated", "ok": True, "detail": f"{label} where {rule}; threshold by {how}"}, _valid_check(valid, like)]
    if fell:
        checks.append({"name": "warning:threshold.fallback", "ok": True, "detail": fell})
    if share in (0.0, 1.0):
        checks.append({"name": "warning:mask.uniform", "ok": True, "detail": f"{'every' if share else 'no'} cell meets the rule: check the period and the area"})
    return {"outputs": {"mask": port}, "checks": checks}


def builtup_mask(params: dict, context) -> dict:
    """Built-up land from surface reflectance: cells where the built-up index BU = NDBI − NDVI is high, that are not
    water (MNDWI < 0) and not vegetated (NDVI < 0.3). BU after Zha et al. (2003); the threshold by Otsu's method."""
    p = params.get("params", {})
    b, like = _bands(K._inp(params, "reflectance")["path"], ["green", "red", "nir", "swir16"])
    ndvi, ndbi, mndwi = _nd(b["nir"], b["red"]), _nd(b["swir16"], b["nir"]), _nd(b["green"], b["swir16"])
    bu = ndbi - ndvi
    valid = np.isfinite(bu) & np.isfinite(mndwi)
    if not valid.any():
        raise ValueError("values.present failed: the reflectance raster has no valid cells")
    land = valid & (mndwi < 0)
    # Buildings and bare ground: BU about −0.3 … +0.1; crops and woods: −0.4 and below. Otsu finds the gap in a scene
    # that has both, but in a mostly green scene its midpoint lies among the vegetation: it is held to −0.35 … 0.
    thr, how, fell = _pick_threshold(bu[land] if land.any() else bu[valid], {"min_threshold": -0.35, "max_threshold": 0.0, "clamp": True, **p}, -0.2)
    veg_max = float(p.get("max_ndvi", 0.3))
    hit = land & (bu > thr) & (ndvi < veg_max)
    km2, share = _area(hit, like), float(hit.sum() / valid.sum())
    rule = f"NDBI − NDVI > {thr:.3f}, MNDWI < 0, NDVI < {veg_max:g}"
    port = _mask_port(params, hit, valid, like, "built-up", "建成区", "#d7301f",
                      f"built-up: {km2:,.1f} km², {share:.1%} of the cells with a value ({rule}; threshold by {how})", threshold=round(thr, 4), rule=rule)
    checks = [{"name": "threshold.stated", "ok": True, "detail": f"built-up where {rule}; threshold by {how}"}, _valid_check(valid, like),
              {"name": "warning:builtup.confusion", "ok": True, "detail": "bare soil, fallow fields, quarries and dry river beds reflect like buildings: an index rule overstates built-up land where these are common. Compare with a built-up product (GHS-BUILT, WorldCover) before using the area as a figure."}]
    if fell:
        checks.append({"name": "warning:threshold.fallback", "ok": True, "detail": fell})
    return {"outputs": {"mask": port}, "checks": checks}


def mask_share(params: dict, context) -> dict:
    """Share (0–1) and area (km²) of each zone covered by a yes/no raster; cells without data are left out of both."""
    p = params.get("params", {})
    a, like, tags, _, _ = _band(K._inp(params, "mask")["path"])
    valid = np.isfinite(a)
    hit = np.where(valid, a > 0, False).astype("float64")
    km2 = np.broadcast_to(_cell_km2(like), a.shape)
    label = str(p.get("label") or tags.get("label") or "share covered")
    measure = str(p.get("measure", "share"))
    feats, thin = [], []
    for f in K._zone_feats(params):
        zf = K._zone_fraction(shape(f["geometry"]), like["transform"], a.shape)
        if not zf:
            continue
        w = zf[1] * km2[zf[0]]
        zone, known, inside = float(w.sum()), float((w * valid[zf[0]]).sum()), float((w * hit[zf[0]]).sum())
        if zone and known / zone < 0.8:
            thin.append(K._named(f).get("name_en") or K._named(f).get("name") or "?")
        share = inside / known if known else None
        feats.append({"type": "Feature", "geometry": f["geometry"], "properties": {
            **K._named(f), "value": (round(inside, 3) if measure == "area_km2" else round(share, 4) if share is not None else None),
            "label": label, "unit": "km²" if measure == "area_km2" else "share", "share": round(share, 4) if share is not None else None,
            "area_km2": round(inside, 3), "zone_km2": round(zone, 3), "known_share": round(known / zone, 3) if zone else None}})
    shares = [f["properties"]["share"] for f in feats if f["properties"]["share"] is not None]
    total = sum(f["properties"]["area_km2"] for f in feats)
    return K._zone_out(params, feats, label, "km²" if measure == "area_km2" else "share",
                       f"{len(feats)} zones, {total:,.1f} km² in all; share {min(shares):.1%} … {max(shares):.1%}" if shares else "no zone overlaps the raster",
                       [{"name": "ratio.bounded", "ok": all(0 <= v <= 1 for v in shares), "detail": "every share within [0, 1]"},
                        {"name": "coverage.complete", "ok": bool(feats) and not thin, "detail": f"the raster has data for ≥ 80% of every zone ({len(feats)} zones)" if not thin else f"less than 80% of these zones has data: {', '.join(thin[:8])}"}])


# ------------------------------------------------------------------ change
SEVERITY = [  # dNBR classes of the USGS FIREMON key (Key & Benson 2006), as used in UN-SPIDER's recommended practice
    (1, -9.0, -0.25, "enhanced regrowth, high", "再生增强（高）", "#1a9850"),
    (2, -0.25, -0.1, "enhanced regrowth, low", "再生增强（低）", "#91cf60"),
    (3, -0.1, 0.1, "unburned", "未过火", "#f7f7f7"),
    (4, 0.1, 0.27, "low severity", "轻度过火", "#fee08b"),
    (5, 0.27, 0.44, "moderate-low severity", "中低度过火", "#fdae61"),
    (6, 0.44, 0.66, "moderate-high severity", "中高度过火", "#f46d43"),
    (7, 0.66, 9.0, "high severity", "重度过火", "#a50026"),
]


def raster_change(params: dict, context) -> dict:
    """Change between two rasters of the same quantity, cell by cell.

    mode "difference": after − before, classed as decrease / no change / increase where it differs from the scene's
    mean change by more than k standard deviations (or by a fixed amount). mode "mask": two yes/no rasters → lost,
    gained, kept. mode "dnbr": burn severity from NBR before and after a fire (dNBR = before − after, USGS classes).
    """
    p = params.get("params", {})
    mode = str(p.get("mode", "difference"))
    before, after = K._inp(params, "before")["path"], K._inp(params, "after")["path"]
    unsure = None
    if mode == "dnbr" and _named(before, ["nir", "swir22"]):
        # Given the images themselves: the burn ratio is worked out here, and what is not land is left out.
        a0, a1, like, unsure, moved = _nbr_pair(before, after)
        tags, names = {}, ["nbr"]
    else:
        a0, like, tags, names, _ = _band(before)
        a1, _, _, _, moved = _band(after, like=like, resampling=Resampling.nearest if mode == "mask" else Resampling.bilinear)
    valid = np.isfinite(a0) & np.isfinite(a1)
    seen = valid  # cells both images have a value for: water left out below is seen, not missing
    if unsure is not None:
        left_out = valid & unsure
        valid = valid & ~unsure
    if not valid.any():
        raise ValueError("values.present failed: the two rasters share no valid cell")
    # What the two rasters show: the label given, else what the earlier raster says of itself (the one class of a
    # yes/no raster, the name of its band or index), so that the classes read "water lost", "NDVI decreased".
    own, own_zh = "", ""
    try:
        first = json.loads(tags.get("classes") or "[]")[0]
        own, own_zh = str(first.get("label") or ""), str(first.get("label_zh") or "")
    except (ValueError, IndexError, AttributeError):
        pass
    band = str(names[0] if names and names[0] and not str(names[0]).startswith("b1") else tags.get("index") or "")
    band = band.upper() if 0 < len(band) <= 5 else band
    what = str(p.get("label") or own or band or "value")
    what_zh = str(p.get("label_zh") or (own_zh if not p.get("label") else "") or what)
    km2 = _cell_km2(like)
    area = lambda m: float((m * km2).sum())  # noqa: E731
    total = area(valid)
    checks = [{"name": "grids.aligned", "ok": True, "detail": "the later raster was resampled onto the grid of the earlier one" if moved else "both rasters are on the same grid"}, _valid_check(seen, like)]
    outputs: dict = {}
    if mode == "mask":
        b0, b1 = a0 > 0, a1 > 0
        cls = np.zeros(a0.shape, dtype="uint8")
        cls[valid & b0 & ~b1], cls[valid & b0 & b1], cls[valid & ~b0 & b1] = 1, 2, 3
        classes = [{"value": 1, "label": f"{what} lost", "label_zh": f"{what_zh}减少", "color": "#d7301f"},
                   {"value": 2, "label": f"{what} kept", "label_zh": f"{what_zh}保持", "color": "#9ecae1"},
                   {"value": 3, "label": f"{what} gained", "label_zh": f"{what_zh}新增", "color": "#08519c"}]
        lost, kept, gained = area(cls == 1), area(cls == 2), area(cls == 3)
        before, after = lost + kept, kept + gained
        summary = f"{what}: {before:,.1f} → {after:,.1f} km² ({(after - before) / before:+.1%})" if before else f"{what}: 0 → {after:,.1f} km²"
        summary += f"; lost {lost:,.1f}, gained {gained:,.1f}, kept {kept:,.1f} km²"
        outputs["change"] = _classes_port(params, "change", cls, like, classes, summary, f"{what} change", f"{what_zh}变化")
        outputs["mask"] = _mask_port(params, cls == 3, valid, like, f"{what} gained", f"{what_zh}新增", "#08519c", f"{what} gained: {gained:,.1f} km²", name="gained")
        checks.append({"name": "area.balance", "ok": abs((before - lost + gained) - after) < 1e-6 * max(1.0, after), "detail": f"before {before:,.1f} − lost {lost:,.1f} + gained {gained:,.1f} = after {after:,.1f} km²"})
    else:
        d = (a0 - a1) if mode == "dnbr" else (a1 - a0)
        d[~valid] = np.nan
        out = K._out(params)
        dpath = _write(out / "difference.tif", d.astype("float32"), like, float("nan"), value_kind="continuous", unit=tags.get("unit", ""))
        m = float(np.nanpercentile(np.abs(d), 98)) or 1.0
        outputs["difference"] = {"path": dpath, "kind": "raster", "crs": str(like["crs"]), "label": f"{'dNBR' if mode == 'dnbr' else what + ' difference'}",
                                 "summary": f"{'dNBR (before − after)' if mode == 'dnbr' else 'after − before'}: mean {float(np.nanmean(d)):+.3f}, 2nd–98th percentile {float(np.nanpercentile(d, 2)):+.3f} … {float(np.nanpercentile(d, 98)):+.3f}",
                                 "style": {"ramp": {"lo": round(-m, 4), "hi": round(m, 4), "colors": ["#b2182b", "#ef8a62", "#f7f7f7", "#67a9cf", "#2166ac"] if mode != "dnbr" else ["#1a9850", "#d9ef8b", "#f7f7f7", "#fdae61", "#a50026"], "unit": tags.get("unit", ""), "name": "dnbr" if mode == "dnbr" else "difference"},
                                           "title": "dNBR" if mode == "dnbr" else f"{what} difference", "title_zh": "dNBR" if mode == "dnbr" else f"{what_zh}\u5dee\u503c"},
                                 "preview": {"raster": _ramp_png(d, like, out / "difference.png", ["#b2182b", "#ef8a62", "#f7f7f7", "#67a9cf", "#2166ac"] if mode != "dnbr" else ["#1a9850", "#d9ef8b", "#f7f7f7", "#fdae61", "#a50026"], -m, m)}}
        cls = np.zeros(a0.shape, dtype="uint8")
        if mode == "dnbr":
            for code, lo, hi, *_ in SEVERITY:
                cls[valid & (d >= lo) & (d < hi)] = code
            classes = [{"value": c, "label": en, "label_zh": zh, "color": col} for c, _, _, en, zh, col in SEVERITY]
            floor = float(p.get("min_dnbr", 0.27))
            burned = valid & (d >= floor)
            parts = "; ".join(f"{en} {area(cls == c):,.1f} km²" for c, _, _, en, _, _ in SEVERITY if c >= 4)
            outputs["change"] = _classes_port(params, "severity", cls, like, classes, f"burn severity (dNBR, USGS classes): {parts}", "burn severity", "过火烈度")
            outputs["mask"] = _mask_port(params, burned, valid, like, "burned", "过火区", "#a50026", f"burned (dNBR ≥ {floor:g}): {area(burned):,.1f} km², {area(burned) / total:.1%} of the {'land' if unsure is not None else 'area'} with data", name="burned", threshold=floor)
            checks.append({"name": "threshold.stated", "ok": True, "detail": f"dNBR = NBR before − NBR after; classes of the USGS key (unburned −0.1 … 0.1, low 0.1 … 0.27, moderate-low … 0.44, moderate-high … 0.66, high above); burned where dNBR ≥ {floor:g}"})
            if unsure is not None:
                checks.append({"name": "water.excluded", "ok": True, "detail": f"{area(left_out):,.1f} km² of open water, snow, or cells too dark to measure (MNDWI > 0 or NIR + SWIR2 < 0.03 in either image) are left out: a ratio of two near-zero reflectances swings at random and would read as burned"})
            checks.append({"name": "warning:dnbr.season", "ok": True, "detail": "dNBR also rises where vegetation dried out or was harvested between the two images: use images shortly before and after the fire, of the same season, and read low-severity cells with care"})
        else:
            fixed = p.get("threshold")
            # What did not change sets the scale: the median difference (a shift of the whole scene: season, haze) and
            # the spread around it by the median absolute deviation, which the changed cells themselves do not inflate
            # as they inflate a mean and a standard deviation.
            med = float(np.nanmedian(d))
            sd = 1.4826 * float(np.nanmedian(np.abs(d[valid] - med)))
            if sd == 0:
                sd = float(np.nanstd(d))
            k = float(p.get("k_sigma", 3))
            floor = float(p.get("min_change", 0) or 0)
            if fixed not in (None, "") and float(fixed) > 0:
                lo, hi, how = -float(fixed), float(fixed), f"a difference beyond ±{float(fixed):g}"
            else:
                band = max(k * sd, floor)
                lo, hi = med - band, med + band
                how = (f"more than {band:.3f} from the scene's median change ({med:+.3f}): {k:g} robust standard deviations (1.4826 × MAD = {sd:.3f})" + (f", and at least {floor:g}" if floor else ""))
            cls[valid] = 2
            if hi > lo:
                cls[valid & (d < lo)], cls[valid & (d > hi)] = 1, 3
            classes = [{"value": 1, "label": f"{what} decreased", "label_zh": f"{what_zh}下降", "color": "#b2182b"},
                       {"value": 2, "label": "no clear change", "label_zh": "无明显变化", "color": "#f0f0f0"},
                       {"value": 3, "label": f"{what} increased", "label_zh": f"{what_zh}上升", "color": "#2166ac"}]
            dec, inc = area(cls == 1), area(cls == 3)
            outputs["change"] = _classes_port(params, "change", cls, like, classes, f"{what}: decreased on {dec:,.1f} km² ({dec / total:.1%}), increased on {inc:,.1f} km² ({inc / total:.1%}) of {total:,.1f} km²; change = {how}", f"{what} change", f"{what_zh}变化")
            which = str(p.get("mask_of", "decrease"))
            hit = (cls == 1) if which == "decrease" else (cls == 3) if which == "increase" else ((cls == 1) | (cls == 3))
            outputs["mask"] = _mask_port(params, hit, valid, like, f"{what} {which}d" if which != "any" else f"{what} changed", f"{what_zh}变化", "#b2182b" if which == "decrease" else "#2166ac", f"{area(hit):,.1f} km²", name="changed")
            checks.append({"name": "threshold.stated", "ok": True, "detail": f"change = {how}; cells between {lo:+.3f} and {hi:+.3f} count as no clear change"})
            checks.append({"name": "warning:change.relative", "ok": True, "detail": "with a threshold from the scene itself a few cells count as changed even when nothing did; a difference in season, sun angle or haze between the two images shifts every cell alike and is removed by measuring from the median change, but vegetation that follows another calendar (crops against woods) still reads as change"} if fixed in (None, "") else {"name": "warning:change.absolute", "ok": True, "detail": "a fixed threshold does not allow for a difference in season or haze between the two images"})
    return {"outputs": outputs, "checks": checks}


# ------------------------------------------------------------------ classification
def _stack(path: str) -> tuple[np.ndarray, dict, list[str]]:
    """All bands of a raster as (bands, rows, cols) float32 with NaN where any band has no data."""
    with rasterio.open(path) as s:
        x = s.read().astype("float32")
        nod = s.nodata
        if nod is not None and not (isinstance(nod, float) and math.isnan(nod)):
            x[x == nod] = np.nan
        names = [str(d).lower() if d else f"b{i + 1}" for i, d in enumerate(s.descriptions)]
        return x, _profile(s), names


def _index_means(names: list[str], centre: np.ndarray) -> dict:
    """NDVI / MNDWI / NDBI of a mean spectrum, when the bands are named: what a class looks like, in familiar terms."""
    g = {n: float(centre[i]) for i, n in enumerate(names)}
    nd = lambda a, b: round((g[a] - g[b]) / (g[a] + g[b]), 3) if a in g and b in g and (g[a] + g[b]) else None  # noqa: E731
    return {"ndvi": nd("nir", "red"), "mndwi": nd("green", "swir16"), "ndbi": nd("swir16", "nir")}


def _guess(ix: dict) -> tuple[str, str]:
    ndvi, mndwi, ndbi = ix.get("ndvi"), ix.get("mndwi"), ix.get("ndbi")
    if mndwi is not None and mndwi > 0.1 and (ndvi is None or ndvi < 0.2):
        return "water", "水体"
    if ndvi is None:
        return "class", "类别"
    if ndvi >= 0.6:
        return "dense vegetation", "茂密植被"
    if ndvi >= 0.35:
        return "vegetation", "植被"
    if ndvi >= 0.2:
        return "sparse vegetation or cropland", "稀疏植被或耕地"
    if ndbi is not None and ndbi > -0.05:
        return "built-up or bare ground", "建成区或裸地"
    return "bare or mixed ground", "裸地或混合地表"


CLUSTER_COLORS = ["#1f78b4", "#33a02c", "#b2df8a", "#fdbf6f", "#e31a1c", "#a6761d", "#cab2d6", "#6a3d9a", "#fb9a99", "#b15928", "#a6cee3", "#666666"]


def kmeans_classify(params: dict, context) -> dict:
    """Unsupervised classification: k-means (Lloyd's algorithm, k-means++ start) on the standardised bands of an image.
    The classes are spectral groups, not land-cover types: each comes with its mean spectrum and a suggested name."""
    p = params.get("params", {})
    k = max(2, min(12, int(p.get("classes", 6) or 6)))
    x, like, names = _stack(K._inp(params, "reflectance")["path"])
    nb, h, w = x.shape
    flat = x.reshape(nb, -1).T
    valid = np.isfinite(flat).all(axis=1)
    if valid.sum() < k * 10:
        raise ValueError("values.present failed: too few valid cells to classify")
    rng = np.random.default_rng(int(p.get("seed", 42)))
    data = flat[valid]
    mu, sd = data.mean(axis=0), data.std(axis=0)
    sd[sd == 0] = 1.0
    z = (data - mu) / sd
    sample = z[rng.choice(len(z), size=min(len(z), 60_000), replace=False)]
    # k-means++: each new centre is drawn with probability proportional to its squared distance from those chosen
    centres = [sample[rng.integers(len(sample))]]
    for _ in range(1, k):
        d2 = np.min(((sample[:, None, :] - np.array(centres)[None, :, :]) ** 2).sum(axis=2), axis=1)
        centres.append(sample[rng.choice(len(sample), p=d2 / d2.sum())] if d2.sum() > 0 else sample[rng.integers(len(sample))])
    c = np.array(centres)
    rounds = 0
    for rounds in range(1, 61):
        lab = np.argmin(((sample[:, None, :] - c[None, :, :]) ** 2).sum(axis=2), axis=1)
        new = np.array([sample[lab == j].mean(axis=0) if (lab == j).any() else c[j] for j in range(k)])
        moved = float(np.abs(new - c).max())
        c = new
        if moved < 1e-4:
            break
    labels = np.empty(len(z), dtype="int64")
    for i in range(0, len(z), 400_000):
        labels[i:i + 400_000] = np.argmin(((z[i:i + 400_000, None, :] - c[None, :, :]) ** 2).sum(axis=2), axis=1)
    # Stable numbering: by NDVI of the class mean when the bands are named, else by brightness.
    raw = c * sd + mu
    ix = [_index_means(names, raw[j]) for j in range(k)]
    order = sorted(range(k), key=lambda j: (ix[j]["ndvi"] if ix[j]["ndvi"] is not None else float(raw[j].mean())))
    remap = np.zeros(k, dtype="int64")
    for new_id, j in enumerate(order, start=1):
        remap[j] = new_id
    cls = np.zeros(h * w, dtype="uint8")
    cls[valid] = remap[labels]
    cls = cls.reshape(h, w)
    km2 = _cell_km2(like)
    total = float(((cls > 0) * km2).sum())
    classes, rows = [], []
    for new_id, j in enumerate(order, start=1):
        en, zh = _guess(ix[j])
        share = float((labels == j).mean())
        classes.append({"value": new_id, "label": f"{new_id} · {en}", "label_zh": f"{new_id} · {zh}", "color": CLUSTER_COLORS[(new_id - 1) % len(CLUSTER_COLORS)]})
        rows.append({"class": new_id, "suggested": en, "share": round(share, 4), "km2": round(float(((cls == new_id) * km2).sum()), 2),
                     **{n: round(float(raw[j][i]), 4) for i, n in enumerate(names)}, **{a: b for a, b in ix[j].items() if b is not None}})
    tss = float((z ** 2).sum())
    wss = float(((z - c[labels]) ** 2).sum())
    explained = 1 - wss / tss if tss else 0.0
    out = K._out(params)
    (out / "classes.json").write_text(json.dumps({"method": "k-means", "bands": names, "classes": rows}, indent=1))
    port = _classes_port(params, "classes", cls, like, classes,
                         f"{k} spectral classes over {total:,.1f} km² ({len(names)} bands, {rounds} rounds): " + "; ".join(f"{r['class']} {r['suggested']} {r['share']:.0%}" for r in rows), "spectral classes", "光谱类别", method="k-means")
    port["table"] = _cell_table(rows)
    return {"outputs": {"classes": port}, "checks": [
        {"name": "clusters.separated", "ok": explained >= 0.5, "detail": f"the {k} classes explain {explained:.0%} of the variance of the standardised bands (k-means++, seed {int(p.get('seed', 42))}, {rounds} rounds)"},
        {"name": "clusters.nonempty", "ok": all(r["share"] > 0 for r in rows), "detail": "every class has cells"},
        {"name": "warning:classes.spectral", "ok": True, "detail": "the classes are groups of similar reflectance; the names are suggestions from each class's mean NDVI, MNDWI and NDBI, not a land-cover legend. For named classes with an agreement figure, classify with a reference map."},
        _valid_check(valid, like)]}


WORLDCOVER = {10: ("tree cover", "林地", "#006400"), 20: ("shrubland", "灌木", "#ffbb22"), 30: ("grassland", "草地", "#ffff4c"), 40: ("cropland", "耕地", "#f096ff"),
              50: ("built-up", "建成区", "#fa0000"), 60: ("bare / sparse vegetation", "裸地", "#b4b4b4"), 70: ("snow and ice", "冰雪", "#f0f0f0"), 80: ("permanent water", "水体", "#0064c8"),
              90: ("herbaceous wetland", "湿地", "#0096a0"), 95: ("mangroves", "红树林", "#00cf75"), 100: ("moss and lichen", "苔藓地衣", "#fae6a0")}


def _majority(cls: np.ndarray, codes: list[int]) -> np.ndarray:
    """3×3 majority filter: a cell takes the class that at least 5 of the 9 cells around it have; otherwise it keeps its own."""
    h, w = cls.shape
    best = np.zeros_like(cls)
    bestn = np.zeros(cls.shape, dtype="int16")
    for c in codes:
        pad = np.pad((cls == c).astype("int16"), 1)
        n = sum(pad[i:i + h, j:j + w] for i in range(3) for j in range(3))
        upd = n > bestn
        best[upd], bestn[upd] = c, n[upd]
    out = cls.copy()
    sel = (cls > 0) & (bestn >= 5)
    out[sel] = best[sel]
    return out


INDEX_PAIRS = {"ndvi": ("nir", "red"), "mndwi": ("green", "swir16"), "ndbi": ("swir16", "nir")}


def _cell_features(b: np.ndarray, names: list[str], indices: bool) -> tuple[np.ndarray, list[str]]:
    """Features of some cells, (features, cells): the bands as they are and, where asked, three indices of them held to −1 … 1."""
    rows, labels = [b], list(names)
    if indices:
        at = {n: i for i, n in enumerate(names)}
        for nm, (p, q) in INDEX_PAIRS.items():
            if p in at and q in at:
                s = b[at[p]] + b[at[q]]
                with np.errstate(divide="ignore", invalid="ignore"):
                    v = np.where(np.abs(s) > 1e-6, (b[at[p]] - b[at[q]]) / s, 0.0)
                rows.append(np.clip(v, -1, 1)[None].astype("float32"))
                labels.append(nm)
    return np.concatenate(rows, axis=0), labels


def _lloyd(z: np.ndarray, k: int, rng, rounds: int = 25) -> np.ndarray:
    """k-means labels of a few thousand points (spectral subclasses of one class)."""
    c = z[rng.choice(len(z), size=k, replace=False)].copy()
    lab = np.zeros(len(z), dtype="int64")
    for _ in range(rounds):
        lab = np.argmin(((z[:, None, :] - c[None, :, :]) ** 2).sum(axis=2), axis=1)
        for j in range(k):
            if (lab == j).sum() > 5:
                c[j] = z[lab == j].mean(axis=0)
    return lab


def _fit_gauss(sample: dict, n_classes: int, sub: int, rng):
    """Gaussian maximum likelihood, each class as up to `sub` spectral subclasses (a class is rarely one cloud of points)."""
    comps = []
    for j in range(n_classes):
        v = sample[j].astype("float64")
        nf = v.shape[1]
        lab = _lloyd((v - v.mean(axis=0)) / (v.std(axis=0) + 1e-9), sub, rng) if sub > 1 and len(v) >= 200 * sub else np.zeros(len(v), dtype="int64")
        groups = [v[lab == s] for s in range(int(lab.max()) + 1)]
        groups = [g for g in groups if len(g) >= max(30, nf * 5)] or [v]
        for g in groups:
            cov = np.cov(g.T) if len(g) > nf else np.diag(g.var(axis=0) + 1e-6)
            cov = cov + np.eye(nf) * (1e-6 + 1e-4 * float(np.trace(cov)) / nf)
            ch = np.linalg.cholesky(cov)
            comps.append((j, g.mean(axis=0), ch, 2 * float(np.log(np.diag(ch)).sum()), math.log(len(g) / len(v))))

    def score(x: np.ndarray) -> np.ndarray:
        out = np.full((len(x), n_classes), -np.inf)
        for j, mu, ch, logdet, logw in comps:
            z = np.linalg.solve(ch, (x - mu).T.astype("float64"))
            out[:, j] = np.logaddexp(out[:, j], -0.5 * logdet - 0.5 * (z ** 2).sum(axis=0) + logw)
        return out
    return score


def _fit_mindist(sample: dict, n_classes: int):
    mu = np.stack([sample[j].mean(axis=0) for j in range(n_classes)])

    def score(x: np.ndarray) -> np.ndarray:
        return -((x[:, None, :] - mu[None, :, :]) ** 2).sum(axis=2)
    return score


def _fit_mlp(sample: dict, n_classes: int, rng, hidden: int = 48, epochs: int = 60):
    """A small neural network (one hidden layer) on standardised features; every class weighs the same in training,
    so that how common a class is can be brought in afterwards, as a prior, and only once."""
    x0 = np.concatenate([sample[j] for j in range(n_classes)]).astype("float64")
    y = np.concatenate([np.full(len(sample[j]), j) for j in range(n_classes)])
    m, s = x0.mean(axis=0), x0.std(axis=0) + 1e-9
    x = ((x0 - m) / s).astype("float32")
    wy = np.array([len(x) / (n_classes * max(1, len(sample[j]))) for j in range(n_classes)], dtype="float32")[y]
    nf = x.shape[1]
    par = [(rng.standard_normal((nf, hidden)) * math.sqrt(2 / nf)).astype("float32"), np.zeros(hidden, "float32"),
           (rng.standard_normal((hidden, n_classes)) * math.sqrt(2 / hidden)).astype("float32"), np.zeros(n_classes, "float32")]
    m1, m2, step = [np.zeros_like(q) for q in par], [np.zeros_like(q) for q in par], 0
    for _ in range(epochs):
        order = rng.permutation(len(x))
        for i in range(0, len(x), 256):
            bi = order[i:i + 256]
            xb, yb = x[bi], y[bi]
            a1 = np.maximum(xb @ par[0] + par[1], 0)
            z = a1 @ par[2] + par[3]
            z -= z.max(axis=1, keepdims=True)
            pr = np.exp(z)
            pr /= pr.sum(axis=1, keepdims=True)
            pr[np.arange(len(bi)), yb] -= 1
            pr *= (wy[bi] / len(bi))[:, None]
            da = (pr @ par[2].T) * (a1 > 0)
            grads = [xb.T @ da + 1e-4 * par[0], da.sum(axis=0), a1.T @ pr + 1e-4 * par[2], pr.sum(axis=0)]
            step += 1
            for k, g in enumerate(grads):
                m1[k] = 0.9 * m1[k] + 0.1 * g
                m2[k] = 0.999 * m2[k] + 0.001 * g * g
                par[k] -= 2e-3 * (m1[k] / (1 - 0.9 ** step)) / (np.sqrt(m2[k] / (1 - 0.999 ** step)) + 1e-8)

    def score(v: np.ndarray) -> np.ndarray:
        a1 = np.maximum(((v - m) / s).astype("float32") @ par[0] + par[1], 0)
        return (a1 @ par[2] + par[3]).astype("float64")
    return score


METHOD_NAMES = {"mlp": ("a small neural network", "小型神经网络"), "maxlik": ("maximum likelihood", "最大似然法"), "mindist": ("minimum distance", "最小距离法")}


def supervised_classify(params: dict, context) -> dict:
    """Supervised classification of an image, trained on a reference class map of the same place.

    A random sample of cells per reference class is split into test cells (a random sample of all cells of the class,
    never shown to the classifier) and training cells (by preference cells whose eight neighbours have the same class
    in the reference: an edge cell is a mixture, and a poor example of its class). The classifier is a small neural
    network on the bands and three indices of them ("mlp", the default), Gaussian maximum likelihood with spectral
    subclasses ("maxlik"), or minimum distance to the class mean ("mindist"). How common each class is in the reference
    is used as a prior, and a 3×3 majority filter removes single stray cells. A second image of the same place in
    another season, when given, is used together with the first: what looks alike in summer often differs in winter.
    The test cells give the confusion matrix; the agreement is with the reference map, which has errors of its own.
    """
    p = params.get("params", {})
    method = str(p.get("method", "mlp") or "mlp")
    if method not in METHOD_NAMES:
        raise ValueError(f"unknown method {method!r}; mlp, maxlik or mindist")
    x, like, names = _stack(K._inp(params, "reflectance")["path"])
    ref, _, rtags, _, _ = _band(K._inp(params, "reference")["path"], like=like, resampling=Resampling.nearest)
    nb, h, w = x.shape
    bands = [x.reshape(nb, -1)]
    second = (params.get("inputs") or {}).get("reflectance_b")
    names_b: list[str] = []
    if second and second.get("path"):
        with rasterio.open(second["path"]) as s2:
            names_b = [str(d).lower() if d else f"b{i + 1}" for i, d in enumerate(s2.descriptions)]
            n2 = s2.count
        xb = np.stack([_band(second["path"], i + 1, like=like, resampling=Resampling.bilinear)[0] for i in range(n2)])
        bands.append(xb.reshape(n2, -1))
    r = ref.reshape(-1)
    valid = np.isfinite(bands[0]).all(axis=0)
    both = valid & np.isfinite(bands[1]).all(axis=0) if len(bands) > 1 else np.zeros_like(valid)
    known = valid & np.isfinite(r) & (r > 0)
    if known.sum() < 200:
        raise ValueError("reference.overlap failed: the reference map and the image share too few cells")
    codes, counts = np.unique(r[known].astype("int64"), return_counts=True)
    floor = max(60, int(p.get("min_cells", 60)))
    use = [int(c) for c, n in zip(codes, counts) if n >= floor]
    dropped = [int(c) for c, n in zip(codes, counts) if n < floor]
    if len(use) < 2:
        raise ValueError("reference.classes failed: fewer than two reference classes have enough cells in this area")
    if max(use) > 255:
        raise ValueError("reference.classes failed: class codes above 255 are not supported")
    n = len(use)
    seed = int(p.get("seed", 42))
    rng = np.random.default_rng(seed)
    per = max(100, int(p.get("samples_per_class", 3000)))
    test_share = min(0.5, max(0.1, float(p.get("test_share", 0.3))))
    # Cells whose 3×3 neighbourhood is one class in the reference: the clean examples.
    rp = np.pad(np.nan_to_num(ref, nan=-1.0), 1, mode="edge")
    pure = np.ones((h, w), dtype=bool)
    for i in range(3):
        for j in range(3):
            pure &= rp[i:i + h, j:j + w] == rp[1:1 + h, 1:1 + w]
    pure = pure.reshape(-1)
    idx_all = np.flatnonzero(known)
    r_known = r[idx_all].astype("int64")
    train, test, clean = {}, {}, 0
    for c in use:
        ids = rng.permutation(idx_all[r_known == c])
        n_test = max(1, int(round(min(per, len(ids)) * test_share)))
        test[c], rest = ids[:n_test], ids[n_test:]
        good = rest[pure[rest]]
        if len(good) >= 200:
            rest, clean = good, clean + 1
        train[c] = rest[:max(1, int(round(per * (1 - test_share))))]
    share = np.array([counts[list(codes).index(c)] for c in use], dtype="float64")
    share /= share.sum()
    # A distance is not a probability: how common a class is can only weigh in where the classifier gives likelihoods.
    prior = "equal" if method == "mindist" else str(p.get("priors", "reference") or "reference")
    logp = np.log(share) if prior == "reference" else np.zeros(n)
    with_idx = method == "mlp"

    def feats(ids: np.ndarray, two: bool) -> np.ndarray:
        parts = [_cell_features(bands[0][:, ids], names, with_idx)[0]]
        if two:
            parts.append(_cell_features(bands[1][:, ids], names_b, with_idx)[0])
        return np.concatenate(parts, axis=0).T

    def fit(two: bool):
        sample = {j: feats(train[c][both[train[c]]] if two else train[c], two) for j, c in enumerate(use)}
        if two and min(len(v) for v in sample.values()) < 30:
            return None  # some class has almost no cell with both seasons: the second image cannot be used
        if method == "mlp":
            return _fit_mlp(sample, n, rng)
        if method == "maxlik":
            return _fit_gauss(sample, n, max(1, int(p.get("subclasses", 3) or 1)), rng)
        return _fit_mindist(sample, n)

    one = fit(False)
    two = fit(True) if len(bands) > 1 else None
    code_of = np.array(use, dtype="int64")
    pred = np.zeros(h * w, dtype="int64")
    vi = np.flatnonzero(valid)
    for i in range(0, len(vi), 200_000):
        part = vi[i:i + 200_000]
        if two is not None:
            b2 = both[part]
            if b2.any():
                pred[part[b2]] = code_of[np.argmax(two(feats(part[b2], True)) + logp, axis=1)]
            part = part[~b2]
        if len(part):
            pred[part] = code_of[np.argmax(one(feats(part, False)) + logp, axis=1)]
    smooth = str(p.get("smooth", 1)).strip().lower() not in ("0", "false", "no", "")
    cls = pred.reshape(h, w)
    if smooth:
        cls = _majority(cls, use)
        pred = cls.reshape(-1)
    # Agreement on the test cells, which the classifier never saw.
    cm = np.zeros((n, n), dtype="int64")  # rows: reference, columns: classified
    for i, c in enumerate(use):
        got = pred[test[c]]
        for j, c2 in enumerate(use):
            cm[i, j] = int((got == c2).sum())
    recall = np.array([cm[i, i] / cm[i].sum() if cm[i].sum() else 0.0 for i in range(n)])
    # The sample is equal per class; each class counts by its share of the reference map (stratified estimate).
    pm = np.array([[share[i] * cm[i, j] / cm[i].sum() if cm[i].sum() else 0.0 for j in range(n)] for i in range(n)])
    overall = float(np.trace(pm))
    precision = np.array([pm[j, j] / pm[:, j].sum() if pm[:, j].sum() else 0.0 for j in range(n)])
    chance = float((pm.sum(axis=1) * pm.sum(axis=0)).sum())
    kappa = (overall - chance) / (1 - chance) if chance < 1 else 0.0
    known_codes = set(WORLDCOVER) >= set(use)
    name = lambda c: WORLDCOVER[c][0] if known_codes else f"class {c}"  # noqa: E731
    classes = [{"value": c, "label": name(c), "label_zh": WORLDCOVER[c][1] if known_codes else f"类别 {c}", "color": WORLDCOVER[c][2] if known_codes else CLUSTER_COLORS[i % len(CLUSTER_COLORS)]} for i, c in enumerate(use)]
    cls = cls.astype("uint8")
    km2 = _cell_km2(like)
    rows = [{"class": c, "name": name(c), "km2": round(float(((cls == c) * km2).sum()), 2), "share": round(float((cls == c).sum() / max(1, valid.sum())), 4),
             "producers_accuracy": round(float(recall[i]), 3), "users_accuracy": round(float(precision[i]), 3), "train_cells": int(len(train[c])), "test_cells": int(len(test[c]))} for i, c in enumerate(use)]
    seasons = 2 if two is not None else 1
    both_share = float(both[vi].mean()) if two is not None and len(vi) else 0.0
    feat_names = _cell_features(bands[0][:, :1], names, with_idx)[1]
    how = METHOD_NAMES[method][0] + (f" on two seasons ({both_share:.0%} of the cells have both)" if seasons == 2 else "")
    out = K._out(params)
    (out / "accuracy.json").write_text(json.dumps({
        "method": method, "features": feat_names, "seasons": seasons, "cells_with_both_seasons": round(both_share, 4) if seasons == 2 else None,
        "priors": prior, "majority_filter": smooth, "seed": seed, "classes": rows, "overall_agreement": round(overall, 4), "kappa": round(kappa, 4),
        "confusion_reference_rows": {"codes": use, "counts": cm.tolist()}, "reference": rtags.get("card", "")}, indent=1))
    weakest = min(rows, key=lambda q: min(q["producers_accuracy"], q["users_accuracy"]))
    port = _classes_port(params, "classes", cls, like, classes,
                         f"{n} classes by {how}; agreement with the reference on held-out cells {overall:.1%} (κ = {kappa:.2f}); "
                         + "; ".join(f"{q['name']} {q['share']:.0%}" for q in sorted(rows, key=lambda q: -q["share"])[:5]), "land cover (classified)", "土地覆盖（分类结果）", method=method)
    port["table"] = _cell_table(rows)
    bar = min(0.95, max(0.0, float(p.get("min_agreement", 0.6))))
    n_test = sum(len(v) for v in test.values())
    checks = [
        {"name": "agreement.overall", "ok": overall >= bar,
         "detail": f"{overall:.1%} of held-out reference cells are classified as the reference says (κ = {kappa:.2f}; {n_test:,} test cells, weighted by each class's share of the reference map)"
                   + ("" if overall >= bar else f": below the {bar:.0%} asked for. A smaller area (finer cells), a second season, or fewer classes usually help; the bar can be lowered with min_agreement, which is then recorded with the result")},
        {"name": "classes.trained", "ok": True,
         "detail": f"{n} classes by {how}, trained on {sum(len(v) for v in train.values()):,} cells ({per:,} sampled per class at most, {test_share:.0%} held out for testing, seed {seed}); "
                   f"features: {', '.join(feat_names)}{' of each season' if seasons == 2 else ''}; training cells of {clean} of {n} classes are cells whose neighbours have the same reference class; "
                   f"{'class shares of the reference used as priors' if prior == 'reference' else 'equal priors'}; {'3×3 majority filter applied' if smooth else 'no majority filter'}"
                   + (f"; left out for having fewer than {floor} cells: {', '.join(name(c) for c in dropped)}" if dropped else "")},
        {"name": "warning:agreement.weakest", "ok": True, "detail": f"least reliable class: {weakest['name']} (producer's accuracy {weakest['producers_accuracy']:.0%}, user's accuracy {weakest['users_accuracy']:.0%})"},
        {"name": "warning:reference.is_a_map", "ok": True, "detail": "the figure is agreement with the reference map on cells of the same image, not accuracy against ground truth: the reference has errors of its own and may be from another year, and neighbouring cells are alike, which flatters the figure"},
        _valid_check(valid, like)]
    if len(bands) > 1 and two is None:
        checks.append({"name": "warning:season.unused", "ok": True, "detail": "the second image has too few valid cells for some class and was not used: classified from one season"})
    return {"outputs": {"classes": port}, "checks": checks}


# ------------------------------------------------------------------ exposure and proximity
def _where(feats: list[dict], spec: str) -> tuple[list[dict], str]:
    """Features whose numeric property meets a rule such as "mag>=6" (empty rule: all of them)."""
    spec = (spec or "").strip()
    if not spec:
        return feats, ""
    import re
    m = re.match(r"^\s*([A-Za-z_][\w.]*)\s*(>=|<=|>|<|==|=)\s*(-?\d+(?:\.\d+)?)\s*$", spec)
    if not m:
        raise ValueError(f"where: a rule such as mag>=6 is expected, got {spec!r}")
    key, op, val = m.group(1), m.group(2), float(m.group(3))
    test = {">=": lambda v: v >= val, "<=": lambda v: v <= val, ">": lambda v: v > val, "<": lambda v: v < val, "==": lambda v: v == val, "=": lambda v: v == val}[op]
    keep, seen = [], False
    for f in feats:
        v = K._num((f.get("properties") or {}).get(key))
        seen = seen or v is not None
        if v is not None and test(v):
            keep.append(f)
    if feats and not seen:
        # A rule on a property no feature has would quietly find nothing, and "nobody is exposed" would be the answer.
        have = sorted({k for f in feats[:200] for k, x in (f.get("properties") or {}).items() if K._num(x) is not None})
        raise ValueError(f"where.property failed: no feature has a number called {key!r}; the features have {', '.join(have) or 'no numeric property'}")
    return keep, f"{key} {op} {val:g}"


def pop_within_distance(params: dict, context) -> dict:
    """Share of each zone's population living within a straight-line distance of features (epicentres, storm tracks,
    facilities): the features are buffered in metres and the people in the buffer are counted on the population grid."""
    p = params.get("params", {})
    dist_km = float(p.get("distance_km", 50))
    pop, tr, crs, _ = K._pop_grid(params)
    feats, rule = _where([f for f in K._read_fc(K._inp(params, "features")["path"])["features"] if f.get("geometry")], str(p.get("where", "")))
    fwd, back = K._to_utm(params), K._to_wgs(params)
    if feats:
        buf = shp_transform(back, unary_union([shp_transform(fwd, shape(f["geometry"])).buffer(dist_km * 1000, 12) for f in feats]))
        near = K._fraction_grid([buf], pop.shape, tr, 3)
    else:
        near = np.zeros(pop.shape)
    what = str(p.get("label") or "features")
    feats_out, _, tot_p, tot_in = K._share_table(params, pop, tr, near, np.ones(pop.shape), f"share within {dist_km:g} km of {what}")
    vs = [f["properties"]["value"] for f in feats_out if f["properties"]["value"] is not None]
    return K._zone_out(params, feats_out, f"share within {dist_km:g} km of {what}", "share",
                       f"{len(feats_out)} zones, {tot_in:,.0f} of {tot_p:,.0f} people within {dist_km:g} km of {len(feats)} {what}{' (' + rule + ')' if rule else ''} ({(tot_in / tot_p if tot_p else 0):.1%})",
                       [{"name": "ratio.bounded", "ok": all(0 <= v <= 1 for v in vs), "detail": "every share within [0, 1]"},
                        {"name": "mass.bounded", "ok": tot_in <= tot_p + 1e-6, "detail": f"{tot_in:,.0f} people within the distance ≤ {tot_p:,.0f} people"},
                        {"name": "features.present", "ok": True, "detail": f"{len(feats)} {what}{' with ' + rule if rule else ''}, buffered {dist_km:g} km (straight line, {K._utm(params)})"},
                        *([] if feats else [{"name": "warning:features.none", "ok": True, "detail": f"no {what}{' with ' + rule if rule else ''} in the area and period asked for: every share is 0. Check that the period and the area are the ones meant before reading this as \"nobody is exposed\""}]),
                        {"name": "warning:exposure.proximity", "ok": True, "detail": "living within a distance of an event is not the same as being harmed by it: this counts who was near, not the damage, which depends on depth, magnitude, ground and buildings"}])


def zone_distance(params: dict, context) -> dict:
    """Mean straight-line distance (km) from the places of each zone to the nearest feature (road, power plant, city):
    the zone is sampled on a regular grid of points and each point's distance to the nearest feature is averaged."""
    p = params.get("params", {})
    feats = [f for f in K._read_fc(K._inp(params, "features")["path"])["features"] if f.get("geometry")]
    what = str(p.get("label") or "features")
    if not feats:
        raise ValueError(f"features.present failed: no {what} in or near the area")
    fwd = K._to_utm(params)
    geoms = [shp_transform(fwd, shape(f["geometry"])) for f in feats]
    tree = STRtree(geoms)
    n = max(4, min(40, int(p.get("grid", 16))))
    out = []
    for f in K._zone_feats(params):
        g = shape(f["geometry"])
        w, s, e, nn = g.bounds
        xs, ys = np.linspace(w, e, n + 2)[1:-1], np.linspace(s, nn, n + 2)[1:-1]
        pts = [Point(x, y) for x in xs for y in ys]
        pts = [q for q in pts if g.contains(q)] or [g.representative_point()]
        up = [shp_transform(fwd, q) for q in pts]
        d = np.array([q.distance(geoms[int(tree.nearest(q))]) for q in up]) / 1000
        out.append({"type": "Feature", "geometry": f["geometry"], "properties": {**K._named(f), "value": round(float(d.mean()), 3), "label": f"distance to nearest {what}", "unit": "km",
                                                                               "nearest_km": round(float(d.min()), 3), "farthest_km": round(float(d.max()), 3), "points": len(pts)}})
    vs = [f["properties"]["value"] for f in out]
    return K._zone_out(params, out, f"distance to nearest {what}", "km",
                       f"{len(out)} zones, mean distance to the nearest of {len(feats)} {what}: {min(vs):,.1f} … {max(vs):,.1f} km" if vs else "no zones",
                       [{"name": "features.present", "ok": True, "detail": f"{len(feats)} {what}; distances are straight lines in {K._utm(params)}, sampled on up to {n * n} points per zone"},
                        {"name": "coverage.complete", "ok": bool(out), "detail": f"every zone has a distance ({len(out)} zones)"},
                        {"name": "warning:distance.straight", "ok": True, "detail": "straight-line distance, not travel along roads; features outside the requested area are not seen, so zones at its edge may read farther than they are"}])


RI = {1: 0.0, 2: 0.0, 3: 0.58, 4: 0.90, 5: 1.12, 6: 1.24, 7: 1.32, 8: 1.41, 9: 1.45}  # Saaty's random index


def ahp_weights(spec: str) -> tuple[list[float], float]:
    """Weights from a pairwise comparison matrix ("1,3,5;1/3,1,2;1/5,1/2,1") by the principal eigenvector, and the
    consistency ratio CR (Saaty 1977): CR < 0.1 is the usual bound for judgements that do not contradict each other."""
    num = lambda s: (float(s.split("/")[0]) / float(s.split("/")[1])) if "/" in s else float(s)  # noqa: E731
    m = np.array([[num(c.strip()) for c in row.split(",")] for row in spec.strip().strip(";").split(";")], dtype="float64")
    if m.shape[0] != m.shape[1] or m.shape[0] < 2 or (m <= 0).any():
        raise ValueError("pairwise: a square matrix of positive numbers is expected, rows separated by ';'")
    vals, vecs = np.linalg.eig(m)
    i = int(np.argmax(vals.real))
    wv = np.abs(vecs[:, i].real)
    wv /= wv.sum()
    n = m.shape[0]
    ci = (float(vals[i].real) - n) / (n - 1)
    ri = RI.get(n, 1.49)
    return [float(x) for x in wv], (ci / ri if ri else 0.0)


def weighted_overlay(params: dict, context) -> dict:
    """Suitability of every cell from several criterion rasters: each is rescaled to 0–1 (reversed where low values are
    better), the rasters are combined by a weighted sum (weighted linear combination), and cells an exclusion raster
    marks are left out. Weights are given, or derived from pairwise comparisons (AHP) with their consistency ratio."""
    p = params.get("params", {})
    ports = [k for k in ("c1", "c2", "c3", "c4", "c5", "c6") if params.get("inputs", {}).get(k)]
    if len(ports) < 2:
        raise ValueError("criteria.present failed: at least two criterion rasters are needed (c1, c2, …)")
    first, like, _, _, _ = _band(K._inp(params, ports[0])["path"])
    layers = [first] + [_band(K._inp(params, k)["path"], like=like)[0] for k in ports[1:]]
    n = len(layers)
    listed = lambda v: [x.strip() for x in str(v or "").replace("|", ",").split(",") if x.strip()]  # noqa: E731
    dirs = (listed(p.get("directions")) + ["high"] * n)[:n]
    given = str(p.get("labels")).split("|") if p.get("labels") else []
    labels = [given[i].strip() if i < len(given) and given[i].strip() else ports[i] for i in range(n)]
    checks = []
    if p.get("pairwise"):
        weights, cr = ahp_weights(str(p["pairwise"]))
        if len(weights) != n:
            raise ValueError(f"pairwise: the matrix has {len(weights)} criteria, the overlay {n}")
        checks.append({"name": "ahp.consistent", "ok": cr < 0.1, "detail": f"weights from pairwise comparisons (principal eigenvector): {', '.join(f'{labels[i]} {weights[i]:.3f}' for i in range(n))}; consistency ratio {cr:.3f} ({'acceptable, below 0.1' if cr < 0.1 else 'the judgements contradict each other: revise the comparisons'})"})
    else:
        weights = ([float(x) for x in listed(p.get("weights"))] + [1.0] * n)[:n] if p.get("weights") else [1.0] * n
        if min(weights) < 0 or sum(weights) <= 0:
            raise ValueError("weights: non-negative numbers with a positive sum are expected")
        weights = [x / sum(weights) for x in weights]
    valid = np.all([np.isfinite(a) for a in layers], axis=0)
    if params.get("inputs", {}).get("exclude"):
        ex, _, _, _, _ = _band(K._inp(params, "exclude")["path"], like=like, resampling=Resampling.nearest)
        barred = np.isfinite(ex) & (ex > 0) & (ex != 255)
        checks.append({"name": "constraint.applied", "ok": True, "detail": f"{float((barred & valid).sum() / max(1, valid.sum())):.1%} of the cells are excluded by the constraint raster"})
        valid &= ~barred
    if not valid.any():
        raise ValueError("values.present failed: no cell has a value in every criterion")
    score = np.zeros(first.shape, dtype="float64")
    parts = []
    for a, d, wgt, lab in zip(layers, dirs, weights, labels):
        lo, hi = (float(v) for v in np.percentile(a[valid], [2, 98]))
        s = np.clip((a - lo) / ((hi - lo) or 1e-9), 0, 1)
        if str(d).strip().lower().startswith("l"):
            s = 1 - s
        score += wgt * np.nan_to_num(s, nan=0.0)
        parts.append(f"{lab} ({'lower' if str(d).strip().lower().startswith('l') else 'higher'} is better, weight {wgt:.2f}, scaled over {lo:.3g} … {hi:.3g})")
    score = np.where(valid, score, np.nan).astype("float32")
    out = K._out(params)
    spath = _write(out / "suitability.tif", score, like, float("nan"), value_kind="continuous", unit="score")
    ramp = ["#f7fcf5", "#c7e9c0", "#74c476", "#238b45", "#00441b"]
    top = min(0.5, max(0.01, float(p.get("top_share", 0.1))))
    cut = float(np.nanquantile(score, 1 - top))
    best = valid & (score >= cut)
    km2 = _area(best, like)
    checks = [{"name": "weights.normalised", "ok": abs(sum(weights) - 1) < 1e-6, "detail": "; ".join(parts)}, *checks, _valid_check(valid, like),
              {"name": "warning:score.relative", "ok": True, "detail": "each criterion is rescaled over the values found in this area (2nd–98th percentile), so the score ranks places within this area only; it is not an absolute measure and changes with the area chosen"}]
    return {"outputs": {
        "suitability": {"path": spath, "kind": "raster", "crs": str(like["crs"]), "label": "suitability",
                        "summary": f"suitability 0–1 from {n} criteria (weighted sum): mean {float(np.nanmean(score)):.2f}, best {top:.0%} of cells score ≥ {cut:.2f}",
                        "style": {"ramp": {"lo": 0.0, "hi": 1.0, "colors": ramp, "unit": "score", "name": "suitability"}, "title": "suitability", "title_zh": "适宜性"},
                        "preview": {"raster": _ramp_png(score, like, out / "suitability.png", ramp, 0.0, 1.0)}},
        "best": _mask_port(params, best, valid, like, f"most suitable {top:.0%}", f"最适宜的 {top:.0%}", "#00441b", f"most suitable {top:.0%} of the cells: {km2:,.1f} km² (score ≥ {cut:.2f})", name="best", threshold=round(cut, 4)),
    }, "checks": checks}


SKILLS = {
    "raster-threshold": raster_threshold,
    "builtup-mask": builtup_mask,
    "mask-share": mask_share,
    "raster-change": raster_change,
    "kmeans-classify": kmeans_classify,
    "supervised-classify": supervised_classify,
    "pop-within-distance": pop_within_distance,
    "zone-distance": zone_distance,
    "weighted-overlay": weighted_overlay,
}

# Whichever of the two modules is imported first, the operators end up in the one table the node serves.
if hasattr(K, "SKILLS"):
    K.SKILLS.update(SKILLS)
