"""GeoNode kit: a folder of data and Python functions becomes a GeoNode, connected to a GeoHarness hub.

    python geonode/kit.py init  ./my-node --id my-lab          # make the folder, with an example operator
    python geonode/kit.py check ./my-node                      # what the node would offer, and what is still wrong
    python geonode/kit.py serve ./my-node --hub http://<hub>:8787 --node my-lab --token ghn_…

The id and the token come from GeoHarness: Account → Contributions → My GeoNodes → New GeoNode. They are kept in
``.geonexus/hub.json`` (mode 0600), so later starts need only ``serve ./my-node``.

The folder (layout ``geoharness.node/1``):

  node.json        who provides the node, the licence, and one note per data file (no secrets)
  data/            GeoJSON, CSV with longitude/latitude columns, GeoTIFF. One GeoCard per file that has a concept
  operators/       Python files; every function marked with ``@operator`` becomes an operator GeoCard
  .geonexus/       the node key, the hub token and the work folder: secrets, mode 0600; never commit or share it

A note in node.json says what a file holds and how it may be used::

    "data": {"clinics.geojson": {"concept": "facility.hospital", "name": "Clinics 2024", "name_zh": "诊所 2024",
                                 "license": "CC-BY-4.0", "source": "Health bureau", "year": 2024, "policy": "open"}}

``policy`` is how the file may move: ``open`` (copies may go to the node a step runs on), ``ask`` (only with your
recorded approval) or ``stay`` (never: steps that read it run on this node, and only figures per zone leave). The
node enforces it itself, whatever the hub asks for.

An operator is a function::

    from geonode.kit import operator

    @operator("threshold", title="Cells at or above a value",
              inputs={"values": "raster"}, outputs={"mask": "raster:hazard.extent"}, params={"at_least": 1.0})
    def threshold(inputs, params, out_dir):
        ...
        return {"mask": {"path": str(out_dir / "mask.tif"), "summary": "…"}}

A port is ``"<kind>"`` or ``"<kind>:<concept>"`` (kinds: raster, vector, table, scalar, text), or a dict with the
fields of a GeoCard port. The function gets its inputs as files on this computer and returns one value per output.

With ``--carry`` (the default when numpy, rasterio and shapely are installed) the node also runs the platform's own
operators. Once the node is admitted it then takes steps for others when the platform's node is busy or down, and
steps that read data that must stay here can run here.

A node behind a home router has no address the hub can call. The kit notices and works through the hub's relay
instead: nothing listens for the outside, the node calls the hub. ``--relay`` asks for that from the start.
"""

from __future__ import annotations

import sys
from pathlib import Path

if __name__ == "__main__":  # run as a script: hand over to the package's copy, so operator files and the kit share one registry
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    from geonode.kit import main as _main

    raise SystemExit(_main())

import argparse
import difflib
import hashlib
import importlib.util
import inspect
import json
import logging
import os
import platform
import re
import secrets
import shutil
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from typing import Any, Callable

log = logging.getLogger("geonode.kit")
LAYOUT = "geoharness.node/1"
KIT_VERSION = "1.0"
VECTOR = (".geojson", ".json", ".csv")
RASTER = (".tif", ".tiff")
KINDS = ("raster", "vector", "table", "scalar", "text")
POLICIES = ("open", "ask", "stay")
GEOM = {"Point": "point", "MultiPoint": "point", "LineString": "line", "MultiLineString": "line", "Polygon": "polygon", "MultiPolygon": "polygon"}
LIBRARY_FILES = ("skills.py", "analysis.py")  # the platform's operator library (server/community.ts hashes the same files)
MAX_PIXELS = 36_000_000
HERE = Path(__file__).resolve().parent


def slug(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or "item"


# ───────────────────────────────────────────────────────────────── operators

class Op:
    def __init__(self, name: str, fn: Callable, meta: dict) -> None:
        self.name, self.fn, self.meta = name, fn, meta
        self.inputs = [_port(k, v, out=False) for k, v in (meta.get("inputs") or {}).items()]
        self.outputs = [_port(k, v, out=True) for k, v in (meta.get("outputs") or {}).items()]
        self.params = [_param(k, v) for k, v in (meta.get("params") or {}).items()]
        if not self.outputs:
            raise ValueError(f"operator {name}: say what it returns (outputs={{'result': 'vector:<concept>'}})")


_OPS: dict[str, Op] = {}


def operator(name: str, *, title: str | None = None, title_zh: str | None = None, summary: str | None = None,
             summary_zh: str | None = None, inputs: dict | None = None, outputs: dict | None = None, params: dict | None = None,
             keywords: tuple | list = (), topics: tuple | list = (), applicability: str | None = None, license: str | None = None,
             version: str = "1.0.0", timeout_s: float | None = None, example: dict | None = None):
    """Mark a function as an operator of this node. See the module text for the shape of the function."""
    if not re.fullmatch(r"[a-z][a-z0-9-]{1,40}", name):
        raise ValueError(f"operator name {name!r}: lower-case letters, digits and hyphens, starting with a letter")

    def wrap(fn: Callable) -> Callable:
        _OPS[name] = Op(name, fn, {"title": title, "title_zh": title_zh, "summary": summary or (fn.__doc__ or "").strip().split("\n\n")[0],
                                   "summary_zh": summary_zh, "inputs": inputs, "outputs": outputs, "params": params, "keywords": list(keywords),
                                   "topics": list(topics), "applicability": applicability, "license": license, "version": version,
                                   "timeout_s": timeout_s, "example": example})
        return fn

    return wrap


def _port(name: str, spec: Any, *, out: bool) -> dict:
    if name == "checks":
        raise ValueError("a port cannot be called 'checks'")
    d = dict(spec) if isinstance(spec, dict) else {}
    if isinstance(spec, str):
        kind, _, concept = spec.partition(":")
        d = {"kind": kind.strip()}
        if concept.strip():
            d["semantic"] = concept.strip()
    if d.get("kind") not in KINDS:
        raise ValueError(f"port {name}: kind must be one of {', '.join(KINDS)}")
    port: dict[str, Any] = {"name": name, "kind": d["kind"], "required": bool(d.get("required", True))}
    if d["kind"] in ("raster", "vector"):
        port["crs"] = d.get("crs", "any" if not out else "EPSG:4326" if d["kind"] == "vector" else "any")
    for k in ("geometry", "semantic", "valueKind", "unit", "inherit", "resolution", "many"):
        if d.get(k) is not None:
            port[k] = d[k]
    if d.get("description"):
        port["description"] = d["description"] if isinstance(d["description"], dict) else {"en": str(d["description"])}
    if not out and "semantic" not in port:
        port["semantic"] = "*"  # accepts any concept
    if out and "semantic" not in port and not (port.get("inherit") or {}).get("semantic"):
        raise ValueError(f"output {name}: say what it means, e.g. '{d['kind']}:landcover.class' (a concept of the knowledge graph)")
    return port


def _param(name: str, spec: Any) -> dict:
    d = dict(spec) if isinstance(spec, dict) else {"default": spec}
    v = d.get("default")
    t = d.get("type") or ("enum" if d.get("enum") else "boolean" if isinstance(v, bool) else "int" if isinstance(v, int) else "number" if isinstance(v, float) else "string")
    if t not in ("int", "number", "string", "boolean", "enum"):
        raise ValueError(f"param {name}: type must be int, number, string, boolean or enum")
    out: dict[str, Any] = {"name": name, "type": t, "required": bool(d.get("required", False))}
    for k in ("default", "enum", "min", "max", "unit"):
        if d.get(k) is not None:
            out[k] = d[k]
    if d.get("description"):
        out["description"] = d["description"] if isinstance(d["description"], dict) else {"en": str(d["description"])}
    return out


def _coerce(p: dict, v: Any) -> Any:
    if v is None or v == "":
        return p.get("default")
    try:
        if p["type"] == "int":
            return int(float(v))
        if p["type"] == "number":
            return float(v)
        if p["type"] == "boolean":
            return v if isinstance(v, bool) else str(v).strip().lower() in ("1", "true", "yes", "on")
    except (TypeError, ValueError):
        raise ValueError(f"parameter {p['name']}: {v!r} is not a {p['type']}") from None
    if p["type"] == "enum" and p.get("enum") and str(v) not in p["enum"]:
        raise ValueError(f"parameter {p['name']}: {v!r} is not one of {', '.join(p['enum'])}")
    return v


def _finish(v: Any, port: dict, out_dir: Path) -> dict:
    """Complete what an operator returned for one output: its kind, a count, a summary, a preview for the map."""
    if isinstance(v, (str, Path)):
        v = {"path": str(v)}
    if not isinstance(v, dict):
        v = {"json": v, "summary": str(v)[:200]}
    v = dict(v)
    v.setdefault("kind", port["kind"])
    path = v.get("path")
    if isinstance(path, str) and Path(path).is_file():
        if v["kind"] == "vector" and path.endswith((".geojson", ".json")):
            try:
                feats = json.loads(Path(path).read_text()).get("features") or []
                v.setdefault("crs", "EPSG:4326")
                v.setdefault("count", len(feats))
                v.setdefault("summary", f"{len(feats)} features")
                if "preview" not in v and len(feats) <= 2000:
                    v["preview"] = {"geojson": {"type": "FeatureCollection", "features": feats}}
            except (ValueError, OSError):
                pass
        if v["kind"] == "raster":
            try:
                import rasterio

                with rasterio.open(path) as s:
                    v.setdefault("crs", str(s.crs))
                    v.setdefault("shape", [s.height, s.width])
                    v.setdefault("resolution", abs(s.transform.a))
                v.setdefault("summary", f"raster {v['shape'][1]}×{v['shape'][0]} ({v['crs']})")
                if "preview" not in v:
                    pv = _raster_preview(path, port.get("valueKind"))
                    if pv:
                        v["preview"] = {"raster": pv}
            except Exception as e:  # a result that cannot be opened is reported by the hub's own checks
                log.warning("output %s: %s", port["name"], e)
    v.setdefault("summary", port["name"])
    return v


def _raster_preview(path: str, value_kind: str | None) -> dict | None:
    try:
        from .skills import raster_preview

        return raster_preview(path, Path(path).with_suffix(".preview.png"), "mask" if value_kind == "boolean" else "count")
    except Exception:  # no pillow, or the operator library is not installed here: the result has no picture, that is all
        return None


def _runner(op: Op, node_id: str) -> Callable[[dict, Any], dict]:
    names = set(inspect.signature(op.fn).parameters)

    def run(p: dict, context: Any) -> dict:
        inputs = p.get("inputs") or {}
        missing = [i["name"] for i in op.inputs if i["required"] and i["name"] not in inputs]
        if missing:
            raise ValueError(f"{op.name}: missing input{'s' if len(missing) > 1 else ''} {', '.join(missing)}")
        given = p.get("params") or {}
        params = {d["name"]: _coerce(d, given.get(d["name"])) for d in op.params}
        out_dir = Path(p.get("out_dir") or ".")
        out_dir.mkdir(parents=True, exist_ok=True)
        args = {"inputs": inputs, "params": params, "out_dir": out_dir, "bbox": p.get("bbox"), "context": context}
        t0 = time.time()
        res = op.fn(**{k: v for k, v in args.items() if k in names})
        if not isinstance(res, dict):
            raise TypeError(f"{op.name} must return a dict: one value per output ({', '.join(o['name'] for o in op.outputs)})")
        checks = [c for c in (res.get("checks") or []) if isinstance(c, dict) and "name" in c]
        outputs = {}
        for port in op.outputs:
            if res.get(port["name"]) is None:
                if port["required"]:
                    raise ValueError(f"{op.name} did not return its output '{port['name']}'")
                continue
            outputs[port["name"]] = _finish(res[port["name"]], port, out_dir)
        checks.append({"name": "node.executed", "ok": True, "detail": f"{op.name} ran on {node_id} in {time.time() - t0:.1f} s"})
        return {"outputs": outputs, "checks": checks}

    run.__name__ = op.name
    return run


def load_operators(folder: Path) -> tuple[dict[str, Op], list[str]]:
    """Import every file in operators/; what it marks with @operator is this node's. A file that fails is reported."""
    _OPS.clear()
    problems: list[str] = []
    for f in sorted((folder / "operators").glob("*.py")):
        if f.name.startswith("_"):
            continue
        before = set(_OPS)
        try:
            spec = importlib.util.spec_from_file_location(f"geonode_kit_ops_{slug(f.stem).replace('-', '_')}_{uuid.uuid4().hex[:6]}", f)
            mod = importlib.util.module_from_spec(spec)  # type: ignore[arg-type]
            spec.loader.exec_module(mod)  # type: ignore[union-attr]
        except Exception as e:
            for k in set(_OPS) - before:
                _OPS.pop(k, None)
            problems.append(f"operators/{f.name}: {type(e).__name__}: {e}")
    return dict(_OPS), problems


# ───────────────────────────────────────────────────────────────── the folder

def read_meta(folder: Path) -> dict:
    f = folder / "node.json"
    if not f.exists():
        raise SystemExit(f"{f} is missing: run  python geonode/kit.py init {folder}")
    meta = json.loads(f.read_text(encoding="utf-8"))
    if not isinstance(meta, dict):
        raise SystemExit("node.json must hold one JSON object")
    return meta


def init(folder: Path, node_id: str | None, name: str | None) -> dict:
    folder = folder.expanduser().resolve()
    for d in ("data", "operators", ".geonexus"):
        (folder / d).mkdir(parents=True, exist_ok=True)
    os.chmod(folder / ".geonexus", 0o700)
    f = folder / "node.json"
    meta = json.loads(f.read_text(encoding="utf-8")) if f.exists() else {}
    meta.setdefault("layout", LAYOUT)
    meta.setdefault("id", node_id or slug(folder.name))
    if node_id:
        meta["id"] = node_id
    meta.setdefault("name", name or folder.name)
    meta.setdefault("provider", os.environ.get("USER") or "provider")
    meta.setdefault("license", "unspecified")
    meta.setdefault("data", {})
    f.write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    if not (folder / ".gitignore").exists():
        (folder / ".gitignore").write_text(".geonexus/\n")
    ex = folder / "operators" / "example_threshold.py"
    if not any((folder / "operators").glob("*.py")):
        ex.write_text(EXAMPLE_OPERATOR, encoding="utf-8")
    if not (folder / "README.md").exists():
        (folder / "README.md").write_text(FOLDER_README.format(id=meta["id"]), encoding="utf-8")
    return meta


EXAMPLE_OPERATOR = '''"""An example operator. Delete it, change it, or add files next to it: every function marked with
@operator becomes an operator GeoCard of this node (id: gc:operator/<node id>.<name>)."""

from geonode.kit import operator


@operator(
    "threshold",
    title="Cells at or above a value", title_zh="不低于阈值的像元",
    summary="A mask of the cells of a raster whose value is at or above a threshold.",
    inputs={"values": "raster"},                       # any raster; "raster:terrain.elevation" would ask for elevation
    outputs={"mask": {"kind": "raster", "semantic": "hazard.extent", "valueKind": "boolean"}},
    params={"at_least": {"type": "number", "default": 1.0}},
    keywords=["threshold", "mask", "阈值"],
)
def threshold(inputs, params, out_dir):
    import numpy as np
    import rasterio

    with rasterio.open(inputs["values"]["path"]) as src:
        a = src.read(1, masked=True)
        like = {"crs": src.crs, "transform": src.transform, "height": src.height, "width": src.width}
    mask = (a.filled(float("-inf")) >= params["at_least"]).astype("uint8")
    out = out_dir / "mask.tif"
    with rasterio.open(out, "w", driver="GTiff", count=1, dtype="uint8", nodata=0, compress="deflate", **like) as dst:
        dst.write(mask, 1)
    share = float(mask.sum()) / max(1, int((~np.ma.getmaskarray(a)).sum()))
    return {"mask": {"path": str(out), "summary": f"{share:.1%} of the cells are at or above {params['at_least']:g}"},
            "checks": [{"name": "ratio.bounded", "ok": 0 <= share <= 1, "detail": f"share {share:.4f}"}]}
'''

FOLDER_README = """# GeoNode {id}

    python geonode/kit.py check .      # what this node would offer, and what is still wrong
    python geonode/kit.py serve .      # serve it (the hub address, node id and token are asked once)

- `data/`: GeoJSON, CSV with longitude/latitude columns, GeoTIFF. Describe each file in `node.json` under `data`
  (at least `"concept"`: what the file holds). Files without a concept are not offered.
- `operators/`: Python files; functions marked with `@operator` become operator GeoCards.
- `.geonexus/`: the node key and the hub token. Never commit or share this folder.
"""


def _note(meta: dict, rel: str) -> dict:
    notes = meta.get("data") or {}
    n = notes.get(rel) or notes.get(Path(rel).name) or notes.get(Path(rel).stem) or {}
    return n if isinstance(n, dict) else {}


def offers(folder: Path, meta: dict) -> tuple[list[dict], list[str]]:
    """One entry per data file that can be offered (its GeoCard, where it is, how it may move), and why others are not."""
    node_id = str(meta["id"])
    provider = str(meta.get("provider") or node_id)
    items: list[dict] = []
    problems: list[str] = []
    root = folder / "data"
    files = sorted(p for p in root.rglob("*") if p.is_file() and p.suffix.lower() in VECTOR + RASTER and not any(x.startswith(".") for x in p.relative_to(root).parts))[:500]
    seen: set[str] = set()
    for path in files:
        rel = str(path.relative_to(root))
        note = _note(meta, rel)
        concept = str(note.get("concept") or "").strip()
        if not concept:
            problems.append(f"data/{rel}: not offered. Say what it holds: add  \"{rel}\": {{\"concept\": \"<concept>\"}}  under \"data\" in node.json")
            continue
        policy = str(note.get("policy") or "open")
        if policy not in POLICIES:
            problems.append(f"data/{rel}: policy {policy!r} is not one of {', '.join(POLICIES)}; treated as stay")
            policy = "stay"
        name = slug(str(note.get("id") or Path(rel).with_suffix("").as_posix()))
        if name in seen:
            problems.append(f"data/{rel}: another file already has the id {name}; give this one an \"id\" in node.json")
            continue
        try:
            info = _probe_raster(path) if path.suffix.lower() in RASTER else _probe_vector(path)
        except Exception as e:
            problems.append(f"data/{rel}: not offered ({type(e).__name__}: {e})")
            continue
        seen.add(name)
        title = str(note.get("name") or Path(rel).stem.replace("_", " ").replace("-", " "))
        title_zh = str(note.get("name_zh") or title)
        licence = str(note.get("license") or meta.get("license") or "unspecified")
        temporal = None
        if note.get("start") and note.get("end"):
            temporal = {"start": str(note["start"]), "end": str(note["end"])}
        elif note.get("year"):
            temporal = {"start": f"{int(note['year'])}-01-01", "end": f"{int(note['year'])}-12-31"}
        vk = str(note.get("valueKind") or ("continuous" if info["kind"] == "raster" else "none"))
        out_port: dict[str, Any] = {"required": True, "name": info["port"], "kind": info["kind"], "crs": info["crs"], "semantic": concept, "valueKind": vk}
        if info.get("geometry"):
            out_port["geometry"] = info["geometry"]
        if note.get("unit"):
            out_port["unit"] = str(note["unit"])
        if info.get("resolution_m"):
            out_port["resolution"] = {"value": round(info["resolution_m"], 2), "unit": "m"}
        if temporal:
            out_port["temporal"] = temporal
        what = f"{info['count']} {info['geometry']} features" if info["kind"] == "vector" else f"raster {info['width']}×{info['height']}, {info['bands']} band{'s' if info['bands'] > 1 else ''}"
        card = {
            "id": f"gc:data/{node_id}.{name}", "version": str(note.get("version") or "1.0.0"), "type": "data", "source": "third_party", "status": "public",
            "discoverable": {
                "name": {"en": title, "zh-CN": title_zh},
                "summary": {"en": str(note.get("summary") or f"{what} from {Path(rel).name}, provided by {provider}."),
                            "zh-CN": str(note.get("summary_zh") or note.get("summary") or f"来自 {Path(rel).name} 的数据（{what}），由 {provider} 提供。")},
                "topics": [str(t) for t in note.get("topics") or []], "concepts": [concept],
                "keywords": [str(k) for k in note.get("keywords") or [Path(rel).stem, node_id]],
                "coverage": {"bbox": [round(v, 6) for v in info["bbox"]], **({"temporal": temporal} if temporal else {})},
                "provider": {"id": node_id, "name": provider, "node": node_id}, "license": licence,
            },
            "invocable": {"binding": {"protocol": "geomcp", "uri": f"geomcp://{node_id}/{name}"}, "auth": "public", "inputs": [], "params": [], "outputs": [out_port]},
            "composable": {"outputSemantics": concept, "crsBehavior": "preserve", "preconditions": [], "postconditions": [],
                           **({"aggregation": "sum"} if vk == "count" else {})},
            "verifiable": {"applicability": {"en": str(note.get("applicability") or "As provided by its owner; see the source and licence."),
                                             "zh-CN": str(note.get("applicability_zh") or note.get("applicability") or "由提供者提供；请参阅来源与许可。")},
                           "qualityCriteria": [], "referenceCases": [],
                           "reports": [{"title": str(note["source"]), "uri": str(note["source_url"])}] if note.get("source") and note.get("source_url") else []},
            "evaluation": {"ratings": 0, "runs": 0},
            "extensions": {"movement": {"policy": policy}, "kit": {"version": KIT_VERSION, "file": rel, **({"source": str(note["source"])} if note.get("source") else {})}},
        }
        items.append({"card": card, "sdk": f"gh.data.{node_id}.{name}", "path": path, "rel": rel, "policy": policy, "value_kind": vk, "source": note.get("source"), "licence": licence, "temporal": temporal, **info})
    return items, problems


def _probe_vector(path: Path) -> dict:
    from .inplace import _extent, read_features

    feats, _rows, _info = read_features(path)
    if feats is None:
        raise ValueError("a CSV needs longitude and latitude columns (lon/lat, lng, x/y, 经度/纬度)")
    if not feats:
        raise ValueError("no features")
    box = [180.0, 90.0, -180.0, -90.0]
    for f in feats:
        b = _extent(f)
        if b:
            box = [min(box[0], b[0]), min(box[1], b[1]), max(box[2], b[2]), max(box[3], b[3])]
    if box[0] > box[2]:
        raise ValueError("no feature has a geometry")
    if not (-180.001 <= box[0] <= 180.001 and -90.001 <= box[1] <= 90.001 and box[2] <= 180.001 and box[3] <= 90.001):
        raise ValueError("coordinates are not longitude/latitude (EPSG:4326): reproject the file first")
    geometry = GEOM.get((feats[0].get("geometry") or {}).get("type"), "point")
    return {"kind": "vector", "port": "features", "crs": "EPSG:4326", "bbox": box, "bbox_native": box, "bbox_crs": "EPSG:4326", "count": len(feats), "geometry": geometry}


def _probe_raster(path: Path) -> dict:
    try:
        import rasterio
        from rasterio.warp import transform_bounds
    except ImportError:
        raise ValueError("GeoTIFF files need rasterio on this computer (pip install rasterio)") from None
    with rasterio.open(path) as s:
        if s.crs is None or s.crs.to_epsg() is None:
            raise ValueError("the file has no EPSG coordinate reference system")
        code = f"EPSG:{s.crs.to_epsg()}"
        box = [float(v) for v in transform_bounds(s.crs, "EPSG:4326", *s.bounds)]
        utm = bool(re.fullmatch(r"EPSG:32[67]\d\d", code))
        # The hub asks in the file's own CRS for UTM files and in longitude/latitude otherwise (server/executor.ts).
        native = [float(v) for v in s.bounds] if utm else box
        res_m = abs(s.transform.a) * (111_320.0 if s.crs.is_geographic else 1.0)
        return {"kind": "raster", "port": "values", "crs": code, "bbox": box, "bbox_native": native, "bbox_crs": code if utm else "EPSG:4326",
                "width": s.width, "height": s.height, "bands": s.count, "resolution_m": res_m, "resolution": abs(s.transform.a)}


def operator_card(op: Op, node_id: str, provider: str, licence: str) -> dict:
    m = op.meta
    title = m.get("title") or op.name.replace("-", " ").capitalize()
    main = op.outputs[0]
    concept = main.get("semantic") or "stats.zonal"
    return {
        "id": f"gc:operator/{node_id}.{op.name}", "version": str(m.get("version") or "1.0.0"), "type": "operator", "source": "third_party", "status": "public",
        "discoverable": {
            "name": {"en": title, "zh-CN": m.get("title_zh") or title},
            "summary": {"en": m.get("summary") or title, "zh-CN": m.get("summary_zh") or m.get("summary") or title},
            "topics": [str(t) for t in m.get("topics") or []], "concepts": [concept] if main.get("semantic") else [],
            "keywords": [str(k) for k in m.get("keywords") or [op.name]], "coverage": {},
            "provider": {"id": node_id, "name": provider, "node": node_id}, "license": str(m.get("license") or licence),
        },
        "invocable": {"binding": {"protocol": "geomcp", "uri": f"geomcp://{node_id}/{op.name}@{m.get('version') or '1.0.0'}"}, "auth": "public",
                      "inputs": op.inputs, "params": op.params, "outputs": op.outputs,
                      **({"timeoutS": float(m["timeout_s"])} if m.get("timeout_s") else {})},
        "composable": {"outputSemantics": concept, "crsBehavior": "preserve", "preconditions": [], "postconditions": []},
        "verifiable": {"applicability": {"en": m.get("applicability") or "As described by its provider; not reviewed by the platform until the node is admitted.",
                                         "zh-CN": m.get("applicability") or "以提供者的说明为准；节点获准加入前未经平台审核。"},
                       "qualityCriteria": [], "referenceCases": [], "reports": []},
        "evaluation": {"ratings": 0, "runs": 0},
        "extensions": {"kit": {"version": KIT_VERSION}},
    }


def validate_cards(cards: list[dict]) -> list[str]:
    """Problems of the cards against the GeoCard schema of this repository (when jsonschema is installed)."""
    schema_file = HERE.parent / "schemas" / "GeoCard.schema.json"
    try:
        import jsonschema
    except ImportError:
        return []
    if not schema_file.exists():
        return []
    v = jsonschema.Draft202012Validator(json.loads(schema_file.read_text()))
    out = []
    for c in cards:
        for e in list(v.iter_errors(c))[:3]:
            out.append(f"{c.get('id')}: {'/'.join(str(x) for x in e.absolute_path) or '(card)'} {e.message[:160]}")
    return out


# ───────────────────────────────────────────────────────────────── capacity and the operator library

def capacity(concurrency: int | None = None) -> dict:
    cpu = os.cpu_count() or 1
    out: dict[str, Any] = {"cpu": cpu, "platform": f"{platform.system()} {platform.machine()}", "concurrency": max(1, min(32, concurrency or min(4, max(1, cpu // 2))))}
    try:
        out["memGB"] = round(os.sysconf("SC_PAGE_SIZE") * os.sysconf("SC_PHYS_PAGES") / 2**30, 1)
    except (ValueError, OSError, AttributeError):
        pass
    try:
        if shutil.which("nvidia-smi"):
            r = subprocess.run(["nvidia-smi", "--query-gpu=name", "--format=csv,noheader"], capture_output=True, text=True, timeout=5)
            names = [x.strip() for x in r.stdout.splitlines() if x.strip()]
            if names:
                out["gpu"] = f"{len(names)} × {names[0]}" if len(names) > 1 else names[0]
        elif platform.system() == "Darwin" and platform.machine() == "arm64":
            out["gpu"] = "Apple silicon (integrated)"
    except (OSError, subprocess.SubprocessError):
        pass
    return out


def library_version() -> str:
    """The version of the platform's operator library on this computer: a hash of the files that hold the operators."""
    h = hashlib.sha256()
    for f in LIBRARY_FILES:
        p = HERE / f
        if p.exists():
            h.update(p.read_text(encoding="utf-8").replace("\r\n", "\n").encode("utf-8"))
    return h.hexdigest()[:16]


def platform_operators() -> tuple[dict[str, Callable], dict[str, str], str | None]:
    """The platform's operators, when what they need is installed here: (skills, descriptions, why not)."""
    try:
        from .main import SKILL_DOCS
        from .skills import SKILLS

        return dict(SKILLS), dict(SKILL_DOCS), None
    except Exception as e:  # numpy, rasterio, shapely, pyproj … are not installed on this computer
        return {}, {}, f"{type(e).__name__}: {e}"


# ───────────────────────────────────────────────────────────────── the node

class Built:
    def __init__(self) -> None:
        self.app: Any = None
        self.guard: Any = None
        self.items: list[dict] = []
        self.ops: dict[str, Op] = {}
        self.cards: list[dict] = []
        self.carries: list[str] = []
        self.problems: list[str] = []
        self.carry_problem: str | None = None


def build(folder: Path, meta: dict, *, host: str, port: int, key: str, carry: bool, serve: bool = True) -> Built:
    from geonexus.geocard import GeoCardBuilder
    from geonexus.geonode import GeoNode

    from .inplace import MARK, PRIVATE_KEYS, InPlace, _extent, read_features
    from .portable import Portable

    b = Built()
    node_id = str(meta["id"])
    provider = str(meta.get("provider") or node_id)
    licence = str(meta.get("license") or "unspecified")
    b.items, b.problems = offers(folder, meta)
    b.ops, op_problems = load_operators(folder)
    b.problems += op_problems
    own, docs, why = platform_operators() if carry else ({}, {}, "started with --no-carry")
    b.carry_problem = why
    for name in list(b.ops):
        if name in own or name in ("layer.get", "catalog.cards", "job.status"):
            b.problems.append(f"operator {name}: the name is taken by a platform operator; it is not offered")
            del b.ops[name]
    b.cards = [i["card"] for i in b.items] + [operator_card(op, node_id, provider, licence) for op in b.ops.values()]
    b.carries = sorted(own)
    if not serve:
        return b

    ip = InPlace(folder, node_id)  # keeps what must stay: kept outputs have no preview and /artifact does not serve them
    ip.policy = {i["card"]["id"]: i["policy"] for i in b.items}
    node = GeoNode(name=node_id, host=host, port=port, workdir=str(ip.work), enable_plugins=False,
                   api_key_principals={key: {"subject": "geoharness", "tenant": "geoharness", "key_id": f"{node_id}-hub", "scopes": ["geo:execute"]}})
    by_sdk = {i["sdk"]: i for i in b.items}
    for i in b.items:
        c = i["card"]
        g = GeoCardBuilder(id=i["sdk"], type="data", name=c["discoverable"]["name"]["en"], description=c["discoverable"]["summary"]["en"][:500])
        g.spatial(bbox=[round(v, 6) for v in i["bbox_native"]], crs=i["bbox_crs"], **({"geometry": i["geometry"]} if i.get("geometry") else {}), **({"resolution": i["resolution"]} if i.get("resolution") else {}))
        if i.get("temporal"):
            g.temporal(start=i["temporal"]["start"], end=i["temporal"]["end"])
        g.capability("layer.get", "Serve this layer inside the request area")
        g.access(protocol="geomcp", endpoint=f"http://{host}:{port}/geomcp", auth="api_key", format=i["kind"])
        g.provenance(provider=provider, source=str(i.get("source") or i["rel"]), lineage=f"data/{i['rel']} on the GeoNode {node_id}")
        g.license(name=i["licence"])
        g.tag("community", i["kind"])
        node.register_geocard(g.build())

    def layer(params: dict, context: Any) -> dict:
        card = context.geocards[0] if getattr(context, "geocards", None) else None
        item = by_sdk.get(getattr(card, "id", None))
        if item is None:
            raise ValueError("layer.get needs exactly one data card of this node")
        p = params or {}
        rid = re.sub(r"[^A-Za-z0-9_.-]", "_", str(getattr(context, "request_id", None) or uuid.uuid4().hex))
        home = ip.out / rid
        dst = home / "read"
        dst.mkdir(parents=True, exist_ok=True)
        sp = getattr(context, "spatial", None)
        box = [float(v) for v in (getattr(sp, "bbox", None) or item["bbox_native"])]
        crs = str(getattr(sp, "crs", None) or item["bbox_crs"])
        checks = [{"name": "contract.bbox_time", "ok": True, "detail": f"clipped to the request area on {node_id}"}]
        if item["kind"] == "vector":
            feats, _, _ = read_features(item["path"])
            W, S, E, N = box
            keep = [f for f in feats or [] if (e := _extent(f)) and not (e[2] < W or e[0] > E or e[3] < S or e[1] > N)]
            out = dst / f"{slug(Path(item['rel']).stem)}.geojson"
            out.write_text(json.dumps({"type": "FeatureCollection", "features": keep}))
            res: dict[str, Any] = {"path": str(out), "kind": "vector", "crs": "EPSG:4326", "count": len(keep), "card": card.id,
                                   "summary": f"{item['card']['id']}: {len(keep)} of {len(feats or [])} features in the request area"}
            if len(keep) <= 2000:
                res["preview"] = {"geojson": {"type": "FeatureCollection", "features": keep}}
        else:
            res = _read_raster(item, box, crs, dst, checks)
            res["card"] = card.id
        result: dict[str, Any] = {"outputs": {item["port"]: res}, "checks": checks, "stored_on_node": True}
        policy = item["policy"]
        if policy == "stay" or (policy == "ask" and not p.get("_release")):
            # What must stay is read here for a step that runs here: no preview, and /artifact will not serve it.
            (home / MARK).write_text(json.dumps({"policy": policy, "sources": [item["card"]["id"]]}))
            result["outputs"] = {k: {x: y for x, y in v.items() if x not in PRIVATE_KEYS} for k, v in result["outputs"].items()}
            result["held"] = True
            checks.append({"name": "movement.kept", "ok": True, "detail": f"{item['card']['id']} is '{policy}': read in place on {node_id}, nothing was sent"})
        elif policy == "ask":
            checks.append({"name": "movement.released", "ok": True, "detail": f"{item['card']['id']} left {node_id} with its owner's recorded approval"})
        return result

    node.register_skill("catalog.cards", lambda params, context: {"node": node_id, "cards": b.cards, "concepts": [c for c in meta.get("concepts") or [] if isinstance(c, dict)]},
                        description="GeoHarness GeoCards for what this GeoNode offers.", input_schema={"required": []})
    portable = Portable(ip.work)
    node.register_skill("layer.get", portable.wrap(layer), description="Serve a data file inside the request area.", input_schema={"required": []})
    for op in b.ops.values():
        node.register_skill(op.name, portable.wrap(ip.wrap(op.name, _runner(op, node_id))), description=(op.meta.get("summary") or op.name)[:300], input_schema={"required": ["inputs", "out_dir"]})
    for name, fn in own.items():
        node.register_skill(name, portable.wrap(ip.wrap(name, fn)), description=docs.get(name, name), input_schema={"required": ["inputs", "out_dir"]})
    portable.register(node)
    b.app, b.guard = node.create_app(), ip
    return b


def _read_raster(item: dict, box: list[float], crs: str, dst: Path, checks: list[dict]) -> dict:
    import rasterio
    from rasterio.enums import Resampling
    from rasterio.warp import transform_bounds
    from rasterio.windows import Window, from_bounds

    with rasterio.open(item["path"]) as s:
        b = transform_bounds(crs, s.crs, *box) if str(s.crs) != crs else box
        w = from_bounds(*b, transform=s.transform).round_offsets().round_lengths()
        col, row = max(0, int(w.col_off)), max(0, int(w.row_off))
        width, height = min(s.width, int(w.col_off + w.width)) - col, min(s.height, int(w.row_off + w.height)) - row
        if width <= 0 or height <= 0:
            raise ValueError(f"the request area lies outside {item['rel']}")
        win = Window(col, row, width, height)
        step = max(1, int((width * height / MAX_PIXELS) ** 0.5 + 0.999))
        shape = (s.count, max(1, height // step), max(1, width // step))
        categorical = item["value_kind"] in ("categorical", "boolean")
        data = s.read(window=win, out_shape=shape, resampling=Resampling.nearest if categorical or step == 1 else Resampling.average)
        tr = s.window_transform(win)
        if step > 1:
            from rasterio.transform import Affine

            tr = tr * Affine.scale(width / shape[2], height / shape[1])
            checks.append({"name": "resolution.coarsened", "ok": True, "detail": f"{item['rel']}: the request area holds {width}×{height} cells; sent at 1/{step} of the resolution"})
        prof = s.profile
        prof.update(driver="GTiff", height=shape[1], width=shape[2], transform=tr, compress="deflate")
        prof.pop("blockxsize", None), prof.pop("blockysize", None), prof.pop("tiled", None)
        out = dst / f"{slug(Path(item['rel']).stem)}.tif"
        with rasterio.open(out, "w", **prof) as d:
            d.write(data)
            d.update_tags(**{**s.tags(), "value_kind": item["value_kind"]})
        res: dict[str, Any] = {"path": str(out), "kind": "raster", "crs": str(s.crs), "resolution": abs(tr.a), "shape": [shape[1], shape[2]],
                               "value_kind": item["value_kind"], "summary": f"{item['card']['id']}: raster {shape[2]}×{shape[1]} @ {abs(tr.a):g} ({s.crs})"}
        if item["value_kind"] == "count":
            import numpy as np

            a = np.ma.masked_equal(data[0], s.nodata) if s.nodata is not None else data[0]
            res["total"] = float(a.sum())
    pv = _raster_preview(str(out), item["value_kind"])
    if pv:
        res["preview"] = {"raster": pv}
    return res


# ───────────────────────────────────────────────────────────────── the hub

class HubError(Exception):
    def __init__(self, status: int, message: str, checks: list | None = None) -> None:
        super().__init__(message)
        self.status, self.checks = status, checks or []


class Hub:
    def __init__(self, url: str, node: str, token: str) -> None:
        self.url, self.node, self.token = url.rstrip("/"), node, token

    def call(self, method: str, path: str, body: dict | None = None, timeout: float = 30) -> dict:
        req = urllib.request.Request(f"{self.url}/api/community/nodes/{urllib.parse.quote(self.node)}/{path}", method=method,
                                     data=json.dumps(body).encode() if body is not None else None,
                                     headers={"content-type": "application/json", "authorization": f"Bearer {self.token}"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read() or b"{}")
        except urllib.error.HTTPError as e:
            try:
                d = json.loads(e.read() or b"{}")
            except ValueError:
                d = {}
            raise HubError(e.code, str(d.get("error") or e.reason), d.get("checks")) from None

    def upload(self, rid: str, status: int, stream: Any, length: int) -> None:
        req = urllib.request.Request(f"{self.url}/api/community/nodes/{urllib.parse.quote(self.node)}/relay/{rid}/body", method="PUT", data=stream,
                                     headers={"content-type": "application/octet-stream", "content-length": str(length), "x-relay-status": str(status), "authorization": f"Bearer {self.token}"})
        with urllib.request.urlopen(req, timeout=900) as r:
            r.read()


class Relay:
    """The node has no address the hub can call: it asks the hub for the requests meant for it and answers them.

    A few polls stay open at all times; each request is answered on a thread of its own, so a long call never keeps
    the node from asking again. That is how the hub knows the node is there: when the polls stop, it is gone.
    """

    def __init__(self, hub: Hub, port: int, key: str, pollers: int = 3) -> None:
        self.hub, self.local, self.key = hub, f"http://127.0.0.1:{port}", key
        self.stop = threading.Event()
        self.busy = threading.BoundedSemaphore(64)
        self.threads = [threading.Thread(target=self.loop, name=f"relay-{i}", daemon=True) for i in range(max(2, pollers))]

    def start(self) -> None:
        for t in self.threads:
            t.start()

    def loop(self) -> None:
        wait = 1.0
        while not self.stop.is_set():
            try:
                r = self.hub.call("GET", "relay/next?wait=25", None, timeout=40).get("request")
                wait = 1.0
            except HubError as e:
                if e.status in (401, 403, 404):
                    log.error("the hub refused this node's token (%s); relay stopped", e)
                    return
                self.stop.wait(wait)
                wait = min(wait * 2, 15)
                continue
            except (urllib.error.URLError, OSError, TimeoutError, ValueError):
                self.stop.wait(wait)
                wait = min(wait * 2, 15)
                continue
            if r:
                self.busy.acquire()
                threading.Thread(target=self.answer, args=(r,), name="relay-call", daemon=True).start()

    def answer(self, r: dict) -> None:
        try:
            self.handle(r)
        except Exception as e:  # one bad request must not end the node
            log.warning("relay: %s %s failed: %s", r.get("method"), r.get("path"), e)
            try:
                self.hub.call("POST", f"relay/{r['rid']}", {"status": 502, "body": json.dumps({"error": str(e)[:300]})})
            except Exception:
                pass
        finally:
            self.busy.release()

    def handle(self, r: dict) -> None:
        path = str(r.get("path") or "/")
        if not path.startswith("/") or path.startswith("//"):
            raise ValueError("not a path of this node")
        body = r.get("body")
        req = urllib.request.Request(self.local + path, method=str(r.get("method") or "GET"), data=body.encode() if isinstance(body, str) else None,
                                     headers={"content-type": "application/json", "x-api-key": self.key})
        try:
            resp = urllib.request.urlopen(req, timeout=3600)
        except urllib.error.HTTPError as e:
            resp = e
        with resp:
            status = getattr(resp, "status", None) or resp.getcode()
            if path.startswith("/artifact") and status == 200:
                self.hub.upload(r["rid"], status, resp, int(resp.headers.get("content-length") or 0))
            else:
                self.hub.call("POST", f"relay/{r['rid']}", {"status": status, "body": resp.read().decode("utf-8", "replace")}, timeout=120)


# ───────────────────────────────────────────────────────────────── commands

def node_key(folder: Path) -> str:
    from .local import _private

    f = folder / ".geonexus" / "node.key"
    if not f.exists():
        _private(f, secrets.token_urlsafe(32))
    return f.read_text().strip()


def fingerprint(folder: Path) -> str:
    parts = []
    for sub in ("data", "operators"):
        for p in sorted((folder / sub).rglob("*")):
            if p.is_file() and not p.name.startswith(".") and "__pycache__" not in p.parts:
                s = p.stat()
                parts.append(f"{p.relative_to(folder)}:{s.st_size}:{int(s.st_mtime)}")
    parts.append(str((folder / "node.json").stat().st_mtime))
    return "|".join(parts)


def report(folder: Path, meta: dict, b: Built, concepts: dict[str, str] | None = None, carry: bool = True) -> tuple[list[tuple[str, str, str]], bool]:
    """The doctor's findings as (level, what, detail), and whether the node may be served."""
    rows: list[tuple[str, str, str]] = []
    nid = str(meta.get("id") or "")
    ok_id = bool(re.fullmatch(r"[a-z][a-z0-9-]{2,23}", nid)) and not nid.endswith("-") and "--" not in nid
    rows.append(("ok" if ok_id else "FAIL", "node id", nid if ok_id else f"{nid!r}: 3 to 24 lower-case letters, digits and single hyphens, starting with a letter"))
    for i in b.items:
        rows.append(("ok", f"data/{i['rel']}", f"{i['card']['id']} · {i['card']['discoverable']['concepts'][0]} · {i['kind']} · moves: {i['policy']} · licence {i['licence']}"))
        if i["licence"] == "unspecified":
            rows.append(("warn", f"data/{i['rel']}", "no licence: reviewers ask for one before a node is admitted (\"license\" in node.json)"))
    for op in b.ops.values():
        rows.append(("ok", f"operator {op.name}", f"gc:operator/{nid}.{op.name} · {', '.join(p['name'] + ':' + p['kind'] for p in op.inputs) or 'no inputs'} → {', '.join(p['name'] + ':' + p['kind'] for p in op.outputs)}"))
    for p in b.problems:
        rows.append(("warn", "not offered", p))
    for e in validate_cards(b.cards):
        rows.append(("FAIL", "GeoCard schema", e))
    if concepts is not None:
        for c in b.cards:
            for port in [*c["invocable"]["inputs"], *c["invocable"]["outputs"]]:
                s = port.get("semantic")
                if s and s != "*" and s not in concepts:
                    near = difflib.get_close_matches(s, list(concepts), n=3, cutoff=0.5)
                    rows.append(("warn", c["id"], f"concept {s!r} is not in the hub's knowledge graph{': did you mean ' + ', '.join(near) + '?' if near else ''} (the planner matches inputs and outputs by concept)"))
    if carry:
        if b.carries:
            rows.append(("ok", "platform operators", f"{len(b.carries)} carried, library {library_version()}"))
        else:
            rows.append(("warn", "platform operators", f"not carried ({b.carry_problem}): the node offers its own cards only, and data that must stay cannot be computed on here"))
    if not b.cards and not b.carries:
        rows.append(("FAIL", "nothing to offer", "no data file with a concept, no operator, and the platform's operators are not carried"))
    for op in b.ops.values():
        ex = op.meta.get("example")
        if not ex:
            continue
        try:
            out = folder / ".geonexus" / "work" / "selftest" / op.name
            shutil.rmtree(out, ignore_errors=True)
            ins = {k: ({"path": str((folder / v).resolve())} if isinstance(v, str) else v) for k, v in (ex.get("inputs") or {}).items()}
            r = _runner(op, nid)({"inputs": ins, "params": ex.get("params") or {}, "out_dir": str(out)}, None)
            bad = [c for c in r["checks"] if not c.get("ok")]
            rows.append(("FAIL" if bad else "ok", f"self-test {op.name}", "; ".join(f"{c['name']}: {c.get('detail', 'failed')}" for c in bad) or ", ".join(f"{k}: {v.get('summary', '')}" for k, v in r["outputs"].items())))
        except Exception as e:
            rows.append(("FAIL", f"self-test {op.name}", f"{type(e).__name__}: {e}"))
    return rows, not any(r[0] == "FAIL" for r in rows)


def print_report(rows: list[tuple[str, str, str]]) -> None:
    w = max((len(r[1]) for r in rows), default=10)
    for level, what, detail in rows:
        print(f"  {level:<4}  {what:<{w}}  {detail}")


def hub_config(folder: Path, url: str | None, node: str | None, token: str | None, save: bool = True) -> dict:
    from .local import _private

    f = folder / ".geonexus" / "hub.json"
    conf = json.loads(f.read_text()) if f.exists() else {}
    conf = {"url": url or conf.get("url"), "node": node or conf.get("node"), "token": token or conf.get("token")}
    if save and all(conf.values()):
        _private(f, json.dumps(conf, indent=2))
    return conf


def cmd_check(folder: Path, a: argparse.Namespace) -> int:
    folder = folder.expanduser().resolve()
    meta = read_meta(folder)
    b = build(folder, meta, host="127.0.0.1", port=0, key="", carry=not a.no_carry, serve=False)
    conf = hub_config(folder, a.hub, a.node, a.token, save=False)
    concepts = None
    if all(conf.values()):
        try:
            k = Hub(conf["url"], conf["node"], conf["token"]).call("GET", "kit")
            concepts = {c["id"]: c.get("en", "") for c in k.get("concepts", [])}
            print(f"hub {conf['url']}: node {k.get('node')} is {k.get('status')}; {len(concepts)} concepts; operator library {k.get('library')}"
                  + ("" if k.get("library") == library_version() or not b.carries else f" (this computer has {library_version()}: update the repository to stand in for the platform's node)"))
        except (HubError, urllib.error.URLError, OSError) as e:
            print(f"hub {conf['url']}: not asked ({e})")
    rows, ok = report(folder, meta, b, concepts, carry=not a.no_carry)
    print(f"GeoNode {meta.get('id')} in {folder}: {len(b.items)} data cards, {len(b.ops)} operators")
    print_report(rows)
    print("ready to serve" if ok else "not ready: fix what is marked FAIL")
    return 0 if ok else 1


def cmd_serve(folder: Path, a: argparse.Namespace) -> int:
    import uvicorn

    from .local import SwapApp, reachable_host

    folder = folder.expanduser().resolve()
    if not (folder / "node.json").exists():
        init(folder, a.node, None)
    meta = read_meta(folder)
    conf = hub_config(folder, a.hub, a.node, a.token)
    if conf["node"] and conf["node"] != meta.get("id"):
        meta["id"] = conf["node"]  # the hub names the node
        (folder / "node.json").write_text(json.dumps(meta, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    key = node_key(folder)
    carry = not a.no_carry
    relay = bool(a.relay)
    host = "127.0.0.1" if relay and a.host == "0.0.0.0" else a.host
    b = build(folder, meta, host=host, port=a.port, key=key, carry=carry)
    rows, ok = report(folder, meta, b, None, carry=carry)
    print_report(rows)
    if not ok:
        raise SystemExit("not served: fix what is marked FAIL (python geonode/kit.py check shows it again)")
    app = SwapApp(b.app, guard=b.guard, key=key)
    server = uvicorn.Server(uvicorn.Config(app, host=host, port=a.port, log_level="warning"))
    threading.Thread(target=server.run, daemon=True).start()
    for _ in range(100):
        if server.started:
            break
        time.sleep(0.1)
    if not server.started:
        raise SystemExit(f"could not listen on {host}:{a.port} (is the port in use? try --port)")
    public = a.endpoint or os.environ.get("GH_LOCAL_ENDPOINT") or f"http://{reachable_host() if host == '0.0.0.0' else host}:{a.port}"
    log.info("GeoNode %s: %d data cards, %d operators, %d platform operators carried", meta["id"], len(b.items), len(b.ops), len(b.carries))
    hub = Hub(conf["url"], conf["node"], conf["token"]) if all(conf.values()) else None
    if not hub:
        log.warning("not connected to a hub: pass --hub, --node and --token once (GeoHarness → Account → Contributions → My GeoNodes)")
    state = {"revision": 1, "fp": fingerprint(folder), "relay": None}
    cap = capacity(a.concurrency)

    def start_relay() -> None:
        if state["relay"] is None:
            state["relay"] = Relay(hub, a.port, key)  # type: ignore[arg-type]
            state["relay"].start()

    def connect() -> dict:
        nonlocal relay
        body = {"capacity": cap, "carries": b.carries, "library": library_version() if b.carries else None, "revision": state["revision"],
                "version": KIT_VERSION, "host": socket.gethostname()}
        if relay:
            start_relay()
            return hub.call("POST", "connect", {**body, "relay": True}, timeout=180)  # type: ignore[union-attr]
        try:
            return hub.call("POST", "connect", {**body, "endpoint": public, "key": key}, timeout=180)  # type: ignore[union-attr]
        except HubError as e:
            unreachable = e.status == 400 or any(c.get("name") == "health" and not c.get("ok") for c in e.checks)
            if not unreachable or a.no_relay:
                raise
            log.warning("the hub cannot reach %s (%s): working through the hub's relay instead", public, e)
            relay = True
            start_relay()
            return hub.call("POST", "connect", {**body, "relay": True}, timeout=180)  # type: ignore[union-attr]

    connected, wait, beat = False, 2.0, 30.0
    while True:
        fp = fingerprint(folder)
        if fp != state["fp"]:
            state["fp"] = fp
            try:
                meta = read_meta(folder)
                nb = build(folder, meta, host=host, port=a.port, key=key, carry=carry)
                r2, ok2 = report(folder, meta, nb, None, carry=carry)
                if not ok2:
                    raise ValueError("; ".join(d for lv, _, d in r2 if lv == "FAIL"))
                b = nb
                app.app, app.guard = b.app, b.guard
                state["revision"] += 1
                log.info("the folder changed: now %d data cards and %d operators (revision %d)", len(b.items), len(b.ops), state["revision"])
            except Exception as e:  # a bad file must not stop the node: what was served before stays served
                log.error("the folder changed but the node could not be rebuilt (%s); still serving revision %d", e, state["revision"])
        if hub:
            try:
                if not connected:
                    r = connect()
                    connected, wait = True, 2.0
                    beat = float(r.get("heartbeat_s", 30))
                    log.info("connected to %s as %s%s: %s", hub.url, hub.node, " (relay)" if relay else f" at {public}", r.get("message", "ok"))
                    for x in r.get("rejected") or []:
                        log.warning("refused by the hub: %s", x)
                r = hub.call("POST", "heartbeat", {"revision": state["revision"]})
                beat = float(r.get("heartbeat_s", beat))
                time.sleep(min(beat, 5.0) if state["fp"] != fingerprint(folder) else beat)
                continue
            except HubError as e:
                if e.status in (401, 403, 404):
                    log.error("the hub refused this node (%s): copy a new token from GeoHarness → Account → Contributions and pass --token", e)
                    hub, connected = None, False
                elif e.status == 422:
                    log.error("the hub's protocol check failed: %s", e)
                    for c in e.checks:
                        log.error("  %s %s: %s", "ok  " if c.get("ok") else "FAIL", c.get("name"), c.get("detail"))
                    connected = False
                else:
                    log.warning("the hub answered %s (%s); retrying", e.status, e)
                    connected = connected and e.status != 409
            except (urllib.error.URLError, OSError, TimeoutError) as e:
                if connected:
                    log.warning("lost the hub (%s); reconnecting", e)
                connected = False
            time.sleep(wait)
            wait = min(wait * 2, 60)
        else:
            time.sleep(5)


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    ap = argparse.ArgumentParser(prog="kit.py", description="Make a GeoNode from a folder of data and Python functions, and connect it to a GeoHarness hub.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    for name, text in (("init", "make the folder"), ("check", "what the node would offer, and what is still wrong"), ("cards", "print the node's GeoCards as JSON"), ("serve", "serve the node and connect it to the hub")):
        c = sub.add_parser(name, help=text)
        c.add_argument("folder", type=Path)
        if name == "init":
            c.add_argument("--id", help="the node's id, as registered in GeoHarness (3 to 24 lower-case letters, digits, hyphens)")
            c.add_argument("--name")
        if name in ("check", "serve"):
            c.add_argument("--hub", help="the hub's address, e.g. http://203.0.113.5:8787")
            c.add_argument("--node", help="the node's id, as registered in GeoHarness")
            c.add_argument("--token", help="the connect token GeoHarness showed once (ghn_…)")
            c.add_argument("--no-carry", action="store_true", help="do not run the platform's operators on this node")
        if name == "serve":
            c.add_argument("--host", default=os.environ.get("GH_NODE_BIND", "0.0.0.0"))
            c.add_argument("--port", type=int, default=int(os.environ.get("GH_NODE_PORT", 8881)))
            c.add_argument("--endpoint", help="the address the hub should call, when it is not this computer's own (a reverse proxy, a tunnel)")
            c.add_argument("--relay", action="store_true", help="work through the hub's relay: nothing listens for the outside (for nodes behind a router or firewall)")
            c.add_argument("--no-relay", action="store_true", help="never fall back to the relay when the hub cannot reach this node")
            c.add_argument("--concurrency", type=int, help="calls this node takes at once (default: half its cores, at most 4)")
    a = ap.parse_args(argv)
    if a.cmd == "init":
        if a.id and (not re.fullmatch(r"[a-z][a-z0-9-]{2,23}", a.id) or a.id.endswith("-") or "--" in a.id):
            raise SystemExit("--id: 3 to 24 lower-case letters, digits and single hyphens, starting with a letter")
        meta = init(a.folder, a.id, a.name)
        print(f"GeoNode folder ready: {a.folder.expanduser().resolve()} (id {meta['id']})")
        print("  1. put files in data/ and say what each holds in node.json; write operators in operators/")
        print(f"  2. python geonode/kit.py check {a.folder}")
        print(f"  3. register the node in GeoHarness (Account → Contributions → My GeoNodes) and run the serve command shown there")
        return 0
    if a.cmd == "check":
        return cmd_check(a.folder, a)
    if a.cmd == "cards":
        folder = a.folder.expanduser().resolve()
        print(json.dumps(build(folder, read_meta(folder), host="127.0.0.1", port=0, key="", carry=False, serve=False).cards, indent=2, ensure_ascii=False))
        return 0
    return cmd_serve(a.folder, a)
