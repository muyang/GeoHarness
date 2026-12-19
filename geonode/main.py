"""Run the GeoHarness federation locally on GeoNexus-SDK 1.2.0.

    .venv/bin/python -m geonode.main            # registry :8790, gh-data-01 :8791, gh-compute-01 :8792

- The **registry** (geonexus.registry) holds approved GeoCards and skills and
  runs the review queue (pending → approved / rejected).
- **gh-data-01** owns the data GeoCards. Its ``layer.get`` skill serves a layer
  only after the GeoMCP contract gate has checked the request bbox/time
  against the card.
- **gh-compute-01** hosts the operator skills in ``geonode/skills.py``.

All three listen on loopback only; GeoHarness's API is the only client.
"""

from __future__ import annotations

import json
import logging
import os
import re
import signal
import threading
import time
from pathlib import Path

import uvicorn

from geonexus.geocard import GeoCardBuilder
from geonexus.geonode import GeoNode
from geonexus.registry.server import RegistryServer

from .portable import Portable
from .skills import SKILLS, layer_get, raster_preview

ROOT = Path(__file__).resolve().parent.parent
AREA = os.environ.get("GH_AREA", "wuhan")
SRC = ROOT / "data" / "sources" / AREA
# GH_NODE_HOST: the address the nodes listen on and advertise (e.g. a Tailscale IP for nodes on other hosts).
HOST = os.environ.get("GH_NODE_HOST", "127.0.0.1")
REGISTRY_PORT = int(os.environ.get("GH_REGISTRY_PORT", 8790))
DATA_PORT = int(os.environ.get("GH_DATA_PORT", 8791))
COMPUTE_PORT = int(os.environ.get("GH_COMPUTE_PORT", 8792))
OGE_PORT = int(os.environ.get("GH_OGE_PORT", 8793))

log = logging.getLogger("geoharness.geonode")


def sdk_id(gh_id: str) -> str:
    """gc:data/osm-bus-stops → gh.data.osm-bus-stops (SDK ids allow [A-Za-z0-9._-])."""
    return "gh." + gh_id.removeprefix("gc:").replace("/", ".")


def manifest() -> dict:
    p = SRC / "manifest.json"
    return json.loads(p.read_text()) if p.exists() else {}


def data_layers() -> list[dict]:
    m = manifest()
    bbox = m.get("bbox")
    L = m.get("layers", {})
    flood = L.get("flood", {})
    out = [
        dict(id="gc:data/osm-bus-stops", file="bus_stops.geojson", kind="vector", port="stops",
             name="OpenStreetMap bus stops", crs="EPSG:4326", license="ODbL-1.0",
             source=L.get("osm", {}).get("bus_stops", {}).get("endpoint"), geometry="point"),
        dict(id="gc:data/osm-walk-network", file="walk_network.geojson", kind="graph", port="network",
             name="OpenStreetMap walkable street network", crs="EPSG:4326", license="ODbL-1.0",
             source=L.get("osm", {}).get("walk_network", {}).get("endpoint"), geometry="line"),
        dict(id="gc:data/admin-districts", file="districts.geojson", kind="vector", port="zones",
             name="District boundaries (geoBoundaries ADM3)", crs="EPSG:4326", license="ODbL-1.0",
             source=L.get("districts", {}).get("source"), geometry="polygon"),
        dict(id="gc:data/worldpop-2020", file="population_2020_100m.tif", kind="raster", port="population",
             name="WorldPop 2020 constrained population (100 m)", crs="EPSG:4326", license="CC-BY-4.0",
             source=L.get("population", {}).get("source"), start="2020-01-01", end="2020-12-31", resolution=0.000833),
        dict(id="gc:data/worldpop-density-2020", file="population_density_2020_100m.tif", kind="raster", port="density",
             name="Population density 2020 (people/km²)", crs="EPSG:4326", license="CC-BY-4.0",
             source=L.get("population", {}).get("source"), start="2020-01-01", end="2020-12-31", resolution=0.000833),
        dict(id="gc:data/s1-flood-mask", file="flood_mask_s1.tif", kind="raster", port="mask",
             name="Sentinel-1 flood-season water anomaly", crs=flood.get("crs", "EPSG:32649"), license="CC-BY-4.0",
             source="https://planetarycomputer.microsoft.com/api/stac/v1/collections/sentinel-1-rtc",
             start=(flood.get("event_window") or [None])[0], end=(flood.get("event_window") or [None, None])[1], resolution=10),
    ]
    for d in out:
        d["path"] = str(SRC / d["file"])
        d["bbox"] = bbox
    # Case sources (python -m geonode.nino): geometry the nino-crop-risk node does not serve.
    nino = ROOT / "data" / "sources" / "nino"
    if (nino / "manifest.json").exists():
        nm = json.loads((nino / "manifest.json").read_text())
        out.append(dict(id="gc:data/ninocrop-regions", file="regions.geojson", kind="vector", port="zones",
                        name="ENSO crop-risk study regions (18 boxes)", crs="EPSG:4326", license="see source",
                        source=nm["layers"]["regions"]["source"], geometry="polygon",
                        path=str(nino / "regions.geojson"), bbox=nm["bbox"], area="nino"))
    return [d for d in out if Path(d["path"]).exists()]


def data_card(d: dict):
    b = GeoCardBuilder(id=sdk_id(d["id"]), type="data", name=d["name"],
                       description=f"{d['name']} for {d.get('area', AREA)}; GeoHarness card {d['id']}")
    bbox = d["bbox"]
    if d["crs"] != "EPSG:4326":  # SDK cards declare the bbox in the asset's own CRS
        from rasterio.warp import transform_bounds
        bbox = [round(v, 2) for v in transform_bounds("EPSG:4326", d["crs"], *bbox)]
    b.spatial(bbox=bbox, crs=d["crs"], resolution=d.get("resolution"), geometry=d.get("geometry"))
    if d.get("start"):
        b.temporal(start=d["start"], end=d["end"])
    b.capability("layer.get", "Serve this layer to GeoHarness runs")
    b.access(protocol="geomcp", endpoint=f"http://{HOST}:{DATA_PORT}/geomcp", auth="none", format=d["kind"])
    b.provenance(provider="GeoHarness data node", source=d.get("source"), lineage=f"see data/sources/{d.get('area', AREA)}/manifest.json")
    b.license(name=d["license"])
    b.tag("geoharness", d["kind"])
    return b.build()


SKILL_DOCS = {
    "zone-score": "Multi-criteria score per zone: normalise each indicator, flip the ones where lower is better, weighted mean; reports join, correlation and weight sensitivity.",
    "zone-select": "Keep the zones that pass a rule on their value (top N, top share, above or below a threshold).",
    "zone-change": "Change of a per-zone value between two periods (absolute, percent or annualised percent); zones missing in either period are dropped.",
    "zone-trend": "Trend of a per-zone value over a series of periods: least-squares slope per year (% of the mean, or absolute) with R²; zones missing in any period are dropped.",
    "zone-ratio": "Numerator ÷ denominator per zone × scale (e.g. hospitals per 100 000 people); zones with no denominator are dropped.",
    "walk-service-area": "Area reachable on foot along the OSM street network from each stop (multi-source Dijkstra).",
    "buffer": "Straight-line buffer in a projected CRS; not a travel-time area.",
    "coverage-ratio": "Share of each zone's population inside a service area (fractional cells).",
    "raster-align": "Resample a raster onto a reference grid with an explicit rule.",
    "exposure-overlay": "People per cell × hazard share of the cell; refuses mismatched grids.",
    "zonal-stats": "Sum a count raster inside polygons; refuses density rasters; checks mass conservation.",
    "reproject": "Transform vector features to a target CRS.",
    "choropleth": "Quantile classes and a legend for polygon values.",
    "feature-map": "The features themselves as a result: those inside the request area, drawn on the map, listed and downloadable as GeoJSON.",
    "raster-map": "Colour picture of a raster's values (one band) with its scale, and the values as a GeoTIFF to download.",
    "uncertainty-note": "Plain-language uncertainty note from plan assumptions and evidence.",
    "table-compare": "Parity check: compare a re-run's values with a recorded reference table, value by value, within a tolerance.",
    "region-join": "Attach a table's rows to polygons by a key column (e.g. region name) and pick the mapped field.",
    "zonal-mean": "Area-weighted mean of a continuous raster per zone (elevation, rainfall); refuses count rasters.",
    "zonal-density": "People per km²: zone total of a count raster over the zone's geodesic area; checks mass conservation.",
    "class-share": "Share of each zone covered by one land-cover class (categorical raster).",
    "point-count": "Number of points (e.g. hospitals, schools) inside each zone.",
    "line-density": "Length of lines (roads, railways) per km² of each zone, geodesic on WGS84; checks no length is counted twice.",
    "pop-share-where": "Share of each zone's population living where a condition raster meets a threshold or class list (flood depth > 0.15 m, travel time <= 60 min, urban classes); the condition is resampled to the population grid as a cell share.",
    "access-share": "Rural Access Index: share of (rural) population within a distance of lines such as roads, per zone; rural cells from a degree-of-urbanisation raster when given.",
    "two-step-fca": "Two-step floating catchment area (Luo & Wang 2003): supply-to-demand ratio of facilities within a catchment, summed per population cell, population-weighted per zone (per 10,000 people).",
    "point-mean": "Mean of a numeric point attribute (e.g. relative wealth index tiles) inside each zone, with the number of points.",
    "raster-threshold": "Cells of a continuous raster above or below a threshold, as a yes/no raster with its area (water from MNDWI, vegetation from NDVI); the threshold by Otsu's method when the values form two groups, else a stated fixed value.",
    "builtup-mask": "Built-up land from surface reflectance: NDBI − NDVI above a threshold (Otsu, held to a plausible range), not water (MNDWI < 0), not vegetated (NDVI < 0.3); says where the rule is known to err.",
    "mask-share": "Share (0–1) and area (km²) of each zone covered by a yes/no raster (water, built-up, burned); cells without data are left out of both.",
    "raster-change": "Change between two rasters of one quantity, cell by cell: decrease / no clear change / increase against the scene's median change (robust threshold), lost / kept / gained for two yes/no rasters, or burn severity (dNBR, USGS classes) before and after a fire: given the two reflectance images (bands green, nir, swir16, swir22) it works out NBR itself and leaves out open water, snow and cells too dark to measure; given two NBR rasters it differences them as they are.",
    "kmeans-classify": "Unsupervised classification of a multi-band image: k-means (k-means++ start) on standardised bands; classes are spectral groups with their mean spectrum and a suggested name, not a land-cover legend.",
    "supervised-classify": "Supervised classification of a multi-band image trained on a reference class map of the same place: a small neural network on the bands and three indices (default), Gaussian maximum likelihood with spectral subclasses, or minimum distance; an image of another season can be given as a second input; class shares of the reference as priors, 3×3 majority filter. Reports agreement with the reference on held-out cells: confusion matrix, overall agreement, kappa, producer's and user's accuracy.",
    "pop-within-distance": "Share of each zone's population within a straight-line distance of features (epicentres, storm tracks, facilities), optionally only features meeting a rule such as mag>=6.",
    "zone-distance": "Mean straight-line distance (km) from the places of each zone to the nearest feature (road, power plant, city), sampled on a regular grid of points per zone.",
    "weighted-overlay": "Suitability of every cell from several criterion rasters: each rescaled to 0–1, combined by a weighted sum, with optional exclusion raster; weights given or derived from pairwise comparisons (AHP) with the consistency ratio.",
}


def skill_card(name: str):
    b = GeoCardBuilder(id=f"gh.skill.{name}", type="skill", name=name, description=SKILL_DOCS[name])
    b.capability(name, SKILL_DOCS[name])
    b.access(protocol="geomcp", endpoint=f"http://{HOST}:{COMPUTE_PORT}/geomcp", auth="none")
    b.provenance(provider="GeoHarness compute node", source="geonode/skills.py")
    b.license(name="Apache-2.0")
    b.tag("geoharness", "operator")
    return b.build()


def compute_node(name: str, port: int, workdir: Path, reg_url: str) -> GeoNode:
    """A node with every GeoHarness operator skill (portable: works on another host, long calls as jobs)."""
    node = GeoNode(name=name, host=HOST, port=port, workdir=str(workdir), registry_url=reg_url, enable_plugins=False)
    p = Portable(workdir)
    for skill, fn in SKILLS.items():
        node.register_skill(skill, p.wrap(fn), description=SKILL_DOCS[skill], input_schema={"required": ["inputs", "out_dir"]},
                            geocard=skill_card(skill))
        node.register_geocard(skill_card(skill))
    p.register(node)
    return node


def serve(app, port: int, name: str) -> uvicorn.Server:
    server = uvicorn.Server(uvicorn.Config(app, host=HOST, port=port, log_level="warning"))
    threading.Thread(target=server.run, name=name, daemon=True).start()
    until = time.monotonic() + 15
    while not server.started:
        if time.monotonic() > until:
            raise RuntimeError(f"{name} did not start on :{port}")
        time.sleep(0.05)
    return server


def recheck_nodes(registry) -> None:
    """Have the registry look at every node again now.

    The registry starts first and remembers the nodes from its last run (data/registry.json), so it checks them
    before they listen. Since SDK 1.2.0 a failed check stays in force until the next one is due: 12 to 18 s after
    the first failure, twice as long after each further one (up to 5 min). Without this, the nodes read as
    offline for that long after every restart although they answer.
    """
    probes = registry.probes
    with probes.lock:
        for url in [u for u, (_, o) in probes.entries.items() if o.status != "available"]:
            probes.entries.pop(url, None)
            probes.next_at.pop(url, None)


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    key = os.environ.get("GH_REGISTRY_KEY")  # writes (submit, review) need this key; reads stay open
    registry = RegistryServer(name="geoharness-registry", persist_path=str(ROOT / "data" / "registry.json"),
                              health_probe=True, health_cache_ttl=5.0, api_keys={key} if key else None)
    # The registry checks each node about every 4 s (three quarters of the 5 s validity). Its default allowance of
    # 60 checks a minute is spent before the minute is over once five nodes are listed, and every node then reads
    # as "unverified" until the next minute starts. Room for about twenty nodes.
    registry.probes.audit_budget = 300
    servers = [serve(registry.create_app(), REGISTRY_PORT, "registry")]
    reg_url = f"http://{HOST}:{REGISTRY_PORT}"

    layers = data_layers()
    for d in layers:  # map previews for raster layers
        if d["kind"] == "raster":
            png = Path(d["path"]).with_suffix(".preview.png")
            if not png.exists():
                raster_preview(d["path"], png, "mask" if "flood" in d["file"] else "count")
    data = GeoNode(name="gh-data-01", host=HOST, port=DATA_PORT, workdir=str(ROOT / "data"),
                   registry_url=reg_url, enable_plugins=False)
    by_id = {sdk_id(d["id"]): d for d in layers}
    for d in layers:
        data.register_geocard(data_card(d))

    def layer_handler(params, context):
        card = context.geocards[0]
        d = by_id[card.id]
        return layer_get({**params, "layer": {"path": d["path"], "kind": d["kind"], "port": d["port"]}}, context)

    # Portable: long calls become jobs (job.status); inputs by URL and results kept here when the caller is elsewhere.
    pdata = Portable(ROOT / "data")
    data.register_skill("layer.get", pdata.wrap(layer_handler), description="Serve a registered layer (contract-gated).",
                        input_schema={"required": []})
    pdata.register(data)
    servers.append(serve(data.create_app(), DATA_PORT, "gh-data-01"))

    compute = compute_node("gh-compute-01", COMPUTE_PORT, ROOT / "data" / "runs", reg_url)
    servers.append(serve(compute.create_app(), COMPUTE_PORT, "gh-compute-01"))

    # Advertise descriptions only: the registry never receives data or code.
    data.advertise(reg_url, endpoint=f"http://{HOST}:{DATA_PORT}", api_key=key)
    compute.advertise(reg_url, endpoint=f"http://{HOST}:{COMPUTE_PORT}", api_key=key)
    log.info("registry %s · gh-data-01 :%d (%d layers) · gh-compute-01 :%d (%d skills)",
             reg_url, DATA_PORT, len(layers), COMPUTE_PORT, len(SKILLS))
    print(f"GEONODE READY registry={reg_url} data=:{DATA_PORT} compute=:{COMPUTE_PORT}", flush=True)

    try:  # the OGE bridge must never keep the local nodes from starting
        servers.append(start_oge())
    except Exception as e:
        log.warning("OGE bridge not started: %s", e)
    recheck_nodes(registry)

    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    stop.wait()
    for s in servers:
        s.should_exit = True


def oge_key() -> str:
    """The key GeoHarness uses for geo.execute on the OGE bridge (created on first start, mode 0600)."""
    f = Path(os.environ.get("GH_OGE_KEY_FILE", Path.home() / ".config" / "geonexus" / "oge.key"))
    if not f.exists():
        import secrets
        f.parent.mkdir(parents=True, exist_ok=True)
        old = os.umask(0o077)
        try:
            f.write_text(secrets.token_urlsafe(32))
        finally:
            os.umask(old)
    return f.read_text().strip()


def start_oge() -> uvicorn.Server:
    from . import oge

    cards = oge.cards()
    by_sdk = {sdk_id(c["id"]): c for c in cards if c["type"] == "data"}
    key = oge_key()
    node = GeoNode(name="oge", host=HOST, port=OGE_PORT, workdir=str(ROOT / "data" / "runs"), enable_plugins=False,
                   api_key_principals={key: {"subject": "geoharness", "tenant": "geoharness", "key_id": "oge-geoharness", "scopes": ["geo:execute"]}})
    for c in by_sdk.values():
        cov = c["discoverable"]["coverage"]
        out = c["invocable"]["outputs"][0]
        b = GeoCardBuilder(id=sdk_id(c["id"]), type="data", name=c["discoverable"]["name"]["en"], description=c["discoverable"]["summary"]["en"][:500])
        b.spatial(bbox=cov["bbox"], crs="EPSG:4326")
        if out.get("temporal"):
            b.temporal(start=out["temporal"]["start"], end=out["temporal"]["end"])
        b.capability("layer.get", "Reference this OGE product over the request area (and period)")
        b.access(protocol="geomcp", endpoint=f"http://{HOST}:{OGE_PORT}/geomcp", auth="api_key", format=out["kind"])
        b.provenance(provider="OGE Open Geospatial Engine", source=oge.OGE_URL, lineage="served lazily by OGE")
        b.license(name="OGE-terms")
        b.tag("oge", out["kind"])
        node.register_geocard(b.build())
    ops = {c["invocable"]["binding"]["uri"].split("/", 3)[3]: c for c in cards if c["type"] == "operator"}

    def layer(params, context):
        card = context.geocards[0] if context.geocards else None
        if card is None or card.id not in by_sdk:
            raise ValueError("layer.get needs exactly one OGE data card")
        c = by_sdk[card.id]
        sp = getattr(context, "spatial", None)
        bbox = [float(v) for v in (getattr(sp, "bbox", None) or c["discoverable"]["coverage"]["bbox"])]
        tp = getattr(context, "temporal", None)
        period = {"start": str(tp.start)[:10], "end": str(tp.end)[:10]} if tp is not None and getattr(tp, "start", None) else None
        ext = c["extensions"]["oge/1"]
        r = oge.read_ref(c, bbox, period)
        checks = []
        indexed = c["discoverable"]["coverage"]["bbox"] != oge.GLOBAL  # global DEMs have no footprint and are not in the scene index
        if not ext["vector"] and ext.get("productId") and not indexed:
            checks.append({"name": "oge.scenes", "ok": True, "detail": f"{ext['product']} is global and not in OGE's scene index; tiles are resolved by OGE at run time"})
        if not ext["vector"] and ext.get("productId") and indexed:
            try:
                n = oge.scenes(ext["product"], int(ext["productId"]), bbox, (period or {}).get("start"), (period or {}).get("end"))
            except Exception as e:
                n = None
                checks.append({"name": "oge.scenes", "ok": True, "detail": f"scene search unavailable ({e}); OGE will decide at run time"})
            if n == 0:
                raise ValueError(f"OGE has no {ext['product']} scenes in {bbox} for {period or 'any period'}")
            if n is not None:
                r["summary"] += f" · {n} scenes on OGE"
                checks.append({"name": "oge.scenes", "ok": True, "detail": f"{n} {ext['product']} scenes in the request bbox/period (OGE catalogue search)"})
        return {"outputs": {c["invocable"]["outputs"][0]["name"]: r}, "checks": checks}

    def make_op(skill: str):
        c = ops[skill]

        def run(params, context):
            r = oge.op_ref(c, (params or {}).get("inputs") or {}, (params or {}).get("params") or {})
            return {"outputs": {"output": r}, "checks": [{"name": "oge.composed", "ok": True, "detail": f"{c['extensions']['oge/1']['operator']} added to the OGE script (runs when the result is needed)"}]}
        return run

    def export(params, context):
        p = params or {}
        v = (p.get("inputs") or {}).get("value")
        if not isinstance(v, dict) or "oge" not in v:
            raise ValueError("oge.export needs an OGE reference as inputs.value")
        name = str((p.get("params") or {}).get("name") or "geoharness")[:60]
        res = oge.materialise(v, p.get("out_dir") or str(ROOT / "data" / "runs" / "oge"), re.sub(r"[^A-Za-z0-9_]+", "_", name))
        if res.get("path", "").endswith(".tif"):
            try:
                res["preview"] = {"raster": raster_preview(res["path"], Path(res["path"]).with_suffix(".preview.png"), "continuous")}
            except Exception as e:
                log.warning("OGE preview failed: %s", e)
        return {"outputs": {"value": res}, "checks": [{"name": "oge.executed", "ok": True, "detail": res["summary"]}]}

    node.register_skill("catalog.cards", lambda params, context: {"node": "oge", "cards": oge.cards(), "concepts": oge.CONCEPTS},
                        description="GeoHarness GeoCards for OGE's public data products and operators.", input_schema={"required": []})
    poge = Portable(ROOT / "data" / "runs")
    node.register_skill("layer.get", poge.wrap(layer), description="Reference an OGE product over the request bbox/period (scene search checked).", input_schema={"required": []})
    node.register_skill("oge.export", poge.wrap(export), description="Run an OGE reference on OGE (signed in) and bring the result back.", input_schema={"required": ["inputs"]})
    poge.register(node)
    node.register_skill("oge.status", lambda params, context: oge.status(), description="OGE URL and account state (no secrets).", input_schema={"required": []})
    for skill in ops:
        node.register_skill(skill, make_op(skill), description=f"Compose OGE operator {ops[skill]['extensions']['oge/1']['operator']}.", input_schema={"required": ["inputs"]})
    log.info("OGE bridge :%d · %d data products · %d operators · %s", OGE_PORT, len(by_sdk), len(ops), oge.OGE_URL)
    return serve(node.create_app(), OGE_PORT, "oge")


if __name__ == "__main__":
    main()
