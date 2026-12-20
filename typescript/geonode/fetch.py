"""Fetch the real source data for a GeoHarness study area.

Run:  .venv/bin/python -m geonode.fetch [--area wuhan] [--force]

Everything written here is real public data, cropped to the study area, with
its provenance recorded in ``manifest.json``:

- OpenStreetMap (Overpass): bus stops and the walkable street network   (ODbL)
- geoBoundaries gbOpen CHN ADM3: county/district boundaries               (ODbL)
- WorldPop 2020 constrained 100 m population counts                       (CC BY 4.0)
- Sentinel-1 RTC (Planetary Computer): event-period surface-water anomaly (CC BY 4.0, Copernicus)
- JRC Global Surface Water occurrence: permanent water to exclude         (CC BY 4.0)

The flood layer is a *derived* product: open water during the event window
that was not open water in the dry-season reference window and is not
permanent water (JRC occurrence >= 50%). It is a simple threshold method, and
the manifest says so; it is not an official flood delineation.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import math
import time
from datetime import datetime, timezone
from pathlib import Path

import httpx
import numpy as np
import rasterio
from rasterio.enums import Resampling
from rasterio.transform import from_origin
from rasterio.warp import reproject, transform_bounds
from rasterio.windows import from_bounds
from shapely.geometry import box, mapping, shape

ROOT = Path(__file__).resolve().parent.parent
CACHE = ROOT / "data" / "cache"
UA = "GeoHarness/0.1 (research prototype; geospatial collaboration platform)"

AREAS = {
    "wuhan": {
        "name": {"en": "Central Wuhan", "zh-CN": "武汉中心城区"},
        "bbox": [114.2, 30.5, 114.4, 30.66],
        "utm": "EPSG:32649",
        "event": ["2026-07-01", "2026-07-31"],
        "reference": ["2026-01-01", "2026-03-31"],
        "worldpop": "https://data.worldpop.org/GIS/Population/Global_2000_2020_Constrained/2020/BSGM/CHN/chn_ppp_2020_constrained.tif",
        "gb_iso": "CHN",
        "gb_level": "ADM3",
    }
}

OVERPASS = [
    "https://overpass-api.de/api/interpreter",
    "https://maps.mail.ru/osm/tools/overpass/api/interpreter",
    "https://overpass.private.coffee/api/interpreter",
]
STAC = "https://planetarycomputer.microsoft.com/api/stac/v1"
SAS = "https://planetarycomputer.microsoft.com/api/sas/v1/token/"

WALK_HIGHWAYS = (
    "footway|pedestrian|path|steps|living_street|residential|service|unclassified|"
    "tertiary|tertiary_link|secondary|secondary_link|primary|primary_link|track|cycleway"
)
DISTRICT_ZH = {  # Chinese names for the Wuhan districts (geoBoundaries ships English names)
    "Wuchang District": "武昌区", "Hanyang District": "汉阳区", "Jiang'an District": "江岸区",
    "Hongshan District": "洪山区", "Jianghan District": "江汉区", "Qiaokou District": "硚口区",
    "Qingshan District": "青山区", "Dongxihu District": "东西湖区", "Caidian District": "蔡甸区",
    "Jiangxia District": "江夏区", "Huangpi District": "黄陂区", "Xinzhou District": "新洲区",
    "Hannan District": "汉南区",
}
WATER_DB = -17.0  # VV backscatter threshold for open water (dB)
PERMANENT_OCCURRENCE = 50  # JRC occurrence (%) at or above which water counts as permanent


def log(*a):
    print("[fetch]", *a, flush=True)


def sha256(p: Path) -> str:
    h = hashlib.sha256()
    with p.open("rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


# --------------------------------------------------------------------------- OSM


def overpass(query: str, client: httpx.Client) -> dict:
    last = None
    for attempt in range(4):
        for url in OVERPASS:
            try:
                r = client.post(url, data={"data": query}, timeout=240)
                if r.status_code == 200 and r.headers.get("content-type", "").startswith("application/json"):
                    return r.json() | {"_endpoint": url}
                last = f"{url}: HTTP {r.status_code}"
            except httpx.HTTPError as e:  # try the next mirror
                last = f"{url}: {e}"
        time.sleep(5 * 2**attempt)
    raise RuntimeError(f"Overpass unavailable ({last})")


def fetch_osm(area: dict, out: Path, client: httpx.Client) -> dict:
    w, s, e, n = area["bbox"]
    bb = f"{s},{w},{n},{e}"
    stops_q = (
        f'[out:json][timeout:120];(node["highway"="bus_stop"]({bb});'
        f'node["public_transport"="platform"]["bus"="yes"]({bb}););out body;'
    )
    d = overpass(stops_q, client)
    seen, feats = set(), []
    for el in d["elements"]:
        if el["id"] in seen:
            continue
        seen.add(el["id"])
        t = el.get("tags", {})
        feats.append({
            "type": "Feature",
            "geometry": {"type": "Point", "coordinates": [el["lon"], el["lat"]]},
            "properties": {"osm_id": el["id"], "name": t.get("name"), "name_en": t.get("name:en")},
        })
    stamp = d.get("osm3s", {}).get("timestamp_osm_base")
    (out / "bus_stops.geojson").write_text(json.dumps({"type": "FeatureCollection", "features": feats}))
    log("bus stops", len(feats))

    walk_q = f'[out:json][timeout:180];way["highway"~"^({WALK_HIGHWAYS})$"]({bb});out geom;'
    d2 = overpass(walk_q, client)
    lines = []
    for el in d2["elements"]:
        g = el.get("geometry") or []
        t = el.get("tags", {})
        if len(g) < 2 or t.get("foot") == "no" or t.get("access") == "private":
            continue
        lines.append({
            "type": "Feature",
            "geometry": {"type": "LineString", "coordinates": [[round(p["lon"], 7), round(p["lat"], 7)] for p in g]},
            "properties": {"osm_id": el["id"], "highway": t.get("highway")},
        })
    (out / "walk_network.geojson").write_text(json.dumps({"type": "FeatureCollection", "features": lines}, separators=(",", ":")))
    log("walkable ways", len(lines))
    return {
        "bus_stops": {"count": len(feats), "osm_timestamp": stamp, "endpoint": d["_endpoint"], "query": stops_q},
        "walk_network": {"count": len(lines), "osm_timestamp": d2.get("osm3s", {}).get("timestamp_osm_base"),
                         "endpoint": d2["_endpoint"], "query": walk_q},
    }


# ------------------------------------------------------------------ boundaries


def fetch_districts(area: dict, out: Path, client: httpx.Client) -> dict:
    meta = client.get(f"https://www.geoboundaries.org/api/current/gbOpen/{area['gb_iso']}/{area['gb_level']}/").json()
    url = meta["simplifiedGeometryGeoJSON"]
    cached = CACHE / f"gb-{area['gb_iso']}-{area['gb_level']}-simplified.geojson"
    if not cached.exists():
        log("downloading", url)
        cached.write_bytes(client.get(url, timeout=600, follow_redirects=True).content)
    study = box(*area["bbox"])
    feats = []
    for f in json.loads(cached.read_text())["features"]:
        g = shape(f["geometry"])
        if not g.intersects(study):
            continue
        clipped = g.intersection(study)
        if clipped.area < 0.02 * study.area:  # slivers along the edge
            continue
        p = f["properties"]
        name = p.get("shapeName") or p.get("shapeID")
        zh = DISTRICT_ZH.get(name)
        feats.append({
            "type": "Feature",
            "geometry": mapping(clipped),
            "properties": {
                "id": p.get("shapeID"),
                "name_en": name,
                "name_zh": zh or name,
                "share_in_study_area": round(clipped.area / g.area, 3),
            },
        })
    feats.sort(key=lambda f: -shape(f["geometry"]).area)
    (out / "districts.geojson").write_text(json.dumps({"type": "FeatureCollection", "features": feats}))
    log("districts", [f["properties"]["name_en"] for f in feats])
    return {
        "count": len(feats), "source": url, "boundaryID": meta.get("boundaryID"),
        "boundarySource": meta.get("boundarySource"), "boundaryYear": meta.get("boundaryYear"),
        "license": meta.get("boundaryLicense"), "clipped_to_study_area": True,
    }


# ------------------------------------------------------------------ population


def fetch_population(area: dict, out: Path, client: httpx.Client) -> dict:
    src = CACHE / Path(area["worldpop"]).name
    if not src.exists():
        raise SystemExit(
            f"WorldPop file missing: {src}\nThe server does not support range reads; download it once:\n"
            f"  curl -L -o {src} {area['worldpop']}"
        )
    with rasterio.open(src) as s:
        win = from_bounds(*area["bbox"], s.transform).round_offsets().round_lengths()
        a = s.read(1, window=win).astype("float32")
        nod = s.nodata
        tr = s.window_transform(win)
        crs = s.crs
    a[(a == nod) | ~np.isfinite(a) | (a < 0)] = 0
    prof = dict(driver="GTiff", height=a.shape[0], width=a.shape[1], count=1, dtype="float32",
                crs=crs, transform=tr, nodata=None, compress="deflate", tiled=True)
    with rasterio.open(out / "population_2020_100m.tif", "w", **prof) as d:
        d.write(a, 1)
        d.update_tags(units="persons per cell", value_kind="count")
    # people per km2: the same data as a density, for the "do not sum this" contract
    lat = tr.f + tr.e * (np.arange(a.shape[0]) + 0.5)
    cell_km2 = (abs(tr.a) * 111.320 * np.cos(np.radians(lat)))[:, None] * (abs(tr.e) * 110.574)
    with rasterio.open(out / "population_density_2020_100m.tif", "w", **prof) as d:
        d.write((a / cell_km2).astype("float32"), 1)
        d.update_tags(units="persons per km2", value_kind="density")
    total = float(a.sum())
    log("population cells", a.shape, "total", round(total))
    return {"source": area["worldpop"], "total_in_study_area": round(total), "shape": list(a.shape),
            "resolution_deg": abs(tr.a), "license": "CC BY 4.0", "product": "WorldPop 2020 constrained (BSGM), 100 m"}


# ------------------------------------------------------------------- flooding


def _token(client: httpx.Client, coll: str) -> str:
    return client.get(SAS + coll).json()["token"]


def _search(client: httpx.Client, coll: str, bbox, dt: str | None) -> list[dict]:
    body: dict = {"collections": [coll], "bbox": bbox, "limit": 100}
    if dt:
        body["datetime"] = dt
    return client.post(f"{STAC}/search", json=body).json()["features"]


def _target_grid(area: dict, res: float = 10.0):
    b = transform_bounds("EPSG:4326", area["utm"], *area["bbox"])
    w = math.ceil((b[2] - b[0]) / res)
    h = math.ceil((b[3] - b[1]) / res)
    return from_origin(b[0], b[3], res, res), (h, w)


def _composite(client, items, area, tr, shape_) -> tuple[np.ndarray, list[str]]:
    tok = _token(client, "sentinel-1-rtc")
    stack, used = [], []
    for it in items:
        href = it["assets"]["vv"]["href"] + "?" + tok
        dst = np.full(shape_, np.nan, dtype="float32")
        with rasterio.open(href) as s:
            b = transform_bounds("EPSG:4326", s.crs, *area["bbox"])
            win = from_bounds(*b, s.transform)
            a = s.read(1, window=win, boundless=True, fill_value=0).astype("float32")
            a[a <= 0] = np.nan
            reproject(a, dst, src_transform=s.window_transform(win), src_crs=s.crs,
                      dst_transform=tr, dst_crs=area["utm"], resampling=Resampling.bilinear,
                      src_nodata=np.nan, dst_nodata=np.nan)
        if np.isfinite(dst).mean() > 0.5:
            stack.append(dst)
            used.append(it["id"])
        log("  scene", it["id"][:40], "coverage", round(float(np.isfinite(dst).mean()), 2))
    if not stack:
        raise RuntimeError("no Sentinel-1 scene covers the study area")
    with np.errstate(all="ignore"):
        med = np.nanmedian(np.stack(stack), axis=0)
    return 10 * np.log10(med), used


def fetch_flood(area: dict, out: Path, client: httpx.Client) -> dict:
    tr, shp = _target_grid(area)
    ev = _search(client, "sentinel-1-rtc", area["bbox"], f"{area['event'][0]}/{area['event'][1]}")
    ref = _search(client, "sentinel-1-rtc", area["bbox"], f"{area['reference'][0]}/{area['reference'][1]}")
    log("event scenes", len(ev), "reference scenes", len(ref))
    ev_db, ev_used = _composite(client, ev, area, tr, shp)
    ref_db, ref_used = _composite(client, ref[:8], area, tr, shp)

    gsw = _search(client, "jrc-gsw", area["bbox"], None)[0]
    occ = np.zeros(shp, dtype="float32")
    with rasterio.open(gsw["assets"]["occurrence"]["href"] + "?" + _token(client, "jrc-gsw")) as s:
        b = transform_bounds("EPSG:4326", s.crs, *area["bbox"])
        win = from_bounds(*b, s.transform)
        a = s.read(1, window=win, boundless=True, fill_value=0).astype("float32")
        a[a > 100] = 0
        reproject(a, occ, src_transform=s.window_transform(win), src_crs=s.crs, dst_transform=tr,
                  dst_crs=area["utm"], resampling=Resampling.nearest)

    water_ev = ev_db < WATER_DB
    water_ref = ref_db < WATER_DB
    flood = (water_ev & ~water_ref & (occ < PERMANENT_OCCURRENCE)).astype("uint8")
    prof = dict(driver="GTiff", height=shp[0], width=shp[1], count=1, dtype="uint8", crs=area["utm"],
                transform=tr, nodata=255, compress="deflate", tiled=True)
    flood[~np.isfinite(ev_db)] = 255
    with rasterio.open(out / "flood_mask_s1.tif", "w", **prof) as d:
        d.write(flood, 1)
        d.update_tags(value_kind="fraction", meaning="1 = flooded (event water not present in reference, not permanent)")
    frac = float((flood == 1).sum()) / max(1, int((flood != 255).sum()))
    log("flooded share of study area", round(frac, 4))
    dates = sorted(i["properties"]["datetime"][:10] for i in ev if i["id"] in ev_used)
    return {
        "method": f"median VV (RTC, linear→dB) < {WATER_DB} dB in event window and not in reference window; "
                  f"JRC GSW occurrence < {PERMANENT_OCCURRENCE}%",
        "event_window": area["event"], "reference_window": area["reference"],
        "event_scenes": ev_used, "reference_scenes": ref_used, "event_dates": dates,
        "jrc_item": gsw["id"], "crs": area["utm"], "resolution_m": 10, "flooded_share": round(frac, 4),
        "license": "Copernicus Sentinel data (CC BY 4.0 via Planetary Computer); JRC GSW CC BY 4.0",
        "caveat": "Threshold method on a monthly median; urban double-bounce and wet soil are not modelled.",
    }


# ------------------------------------------------------------------------ main


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--area", default="wuhan", choices=list(AREAS))
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--only", nargs="*", choices=["osm", "districts", "population", "flood"])
    args = ap.parse_args()
    area = AREAS[args.area]
    out = ROOT / "data" / "sources" / args.area
    out.mkdir(parents=True, exist_ok=True)
    CACHE.mkdir(parents=True, exist_ok=True)
    man_path = out / "manifest.json"
    manifest = json.loads(man_path.read_text()) if man_path.exists() and not args.force else {}
    manifest |= {"area": args.area, "name": area["name"], "bbox": area["bbox"]}
    steps = {"osm": fetch_osm, "districts": fetch_districts, "population": fetch_population, "flood": fetch_flood}
    with httpx.Client(headers={"User-Agent": UA}, timeout=120, follow_redirects=True) as client:
        for key, fn in steps.items():
            if args.only and key not in args.only:
                continue
            if key in manifest.get("layers", {}) and not args.force and not args.only:
                log("skip", key, "(already fetched; use --force)")
                continue
            log("==", key)
            manifest.setdefault("layers", {})[key] = fn(area, out, client) | {
                "fetched_at": datetime.now(timezone.utc).isoformat(timespec="seconds")}
            man_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False))
    manifest["files"] = {p.name: {"bytes": p.stat().st_size, "sha256": sha256(p)}
                         for p in sorted(out.iterdir()) if p.suffix in (".geojson", ".tif")}
    man_path.write_text(json.dumps(manifest, indent=2, ensure_ascii=False))
    log("done →", out)


if __name__ == "__main__":
    main()
