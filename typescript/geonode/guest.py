"""Guest GeoNode: this computer takes part in a GeoHarness project for a while, over GeoMCP.

    python geonode/guest.py serve <folder> --id field-laptop --hold clinics.geojson=facility.hospital

Any node that keeps the protocol can be a guest; this file is the shortest way to make one from a folder of GeoJSON
(or CSV with longitude/latitude) files. Nothing is registered anywhere. In GeoHarness, a project editor opens
*Project & team → Workspaces → Guest GeoNodes*, gives this node's address and key, and chooses how long it stays.
GeoHarness then checks the protocol and, for that time, the project plans and runs with what the node offers.

What the protocol asks (server/guests.ts checks exactly this):

1. ``GET /health`` answers ``{"status": "ok", ...}``.
2. ``POST /geomcp`` is JSON-RPC 2.0: ``geo.describe`` lists the skills; an unknown method gets an error object.
3. The skill ``catalog.cards`` returns GeoHarness GeoCards, each bound to this node (``geomcp://<id>/…``).
4. The node has an id of its own.

Data cards are read with ``layer.get`` (the request's area is applied here; only the features inside it are sent),
and the files a call writes are fetched with ``GET /artifact`` — both need the node key, which is created on first
start in ``<folder>/.geonexus/guest.key`` (mode 0600) and printed once.

Unlike a local workspace (geonode/local.py), a guest's data is not private to one person: the project it joins may
read it. Use a local workspace for files that must stay on the computer.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import re
import secrets
import sys
import time
from pathlib import Path

if __package__ in (None, ""):
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
    __package__ = "geonode"

from geonexus.geocard import GeoCardBuilder  # noqa: E402
from geonexus.geonode import GeoNode  # noqa: E402

from .inplace import _extent, read_features  # noqa: E402
from .local import SwapApp, _private, reachable_host  # noqa: E402
from .portable import Portable  # noqa: E402

log = logging.getLogger("geoharness.guest")
GEOM = {"Point": "point", "MultiPoint": "point", "LineString": "line", "MultiLineString": "line", "Polygon": "polygon", "MultiPolygon": "polygon"}


def slug(name: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-") or "file"


def node_key(folder: Path) -> tuple[str, bool]:
    f = folder / ".geonexus" / "guest.key"
    if f.exists():
        return f.read_text().strip(), False
    key = secrets.token_urlsafe(32)
    _private(f, key)
    return key, True


def offers(folder: Path, node_id: str, hold: dict[str, str], licence: str) -> list[dict]:
    """One entry per usable file: its GeoHarness card, and where the file is."""
    out = []
    for path in sorted(p for p in folder.iterdir() if p.suffix.lower() in (".geojson", ".json", ".csv") and not p.name.startswith(".")):
        concept = hold.get(path.name) or hold.get(path.stem)
        if not concept:
            log.warning("%s is not offered: say what it holds with --hold %s=<concept>", path.name, path.name)
            continue
        try:
            feats, rows, _ = read_features(path)
        except Exception as e:  # a file that cannot be read is skipped, the others are still offered
            log.warning("%s is not offered: %s", path.name, e)
            continue
        if not feats:
            log.warning("%s is not offered: no features (a CSV needs longitude and latitude columns)", path.name)
            continue
        box = [180.0, 90.0, -180.0, -90.0]
        for f in feats:
            b = _extent(f)
            if b:
                box = [min(box[0], b[0]), min(box[1], b[1]), max(box[2], b[2]), max(box[3], b[3])]
        geometry = GEOM.get((feats[0].get("geometry") or {}).get("type"), "point")
        name = f"{node_id}.{slug(path.stem)}"
        title = path.stem.replace("_", " ").replace("-", " ")
        card = {
            "id": f"gc:data/{name}", "version": "1.0.0", "type": "data", "source": "third_party", "status": "public",
            "discoverable": {
                "name": {"en": f"{title} ({node_id})", "zh-CN": f"{title}（{node_id}）"},
                "summary": {"en": f"{len(feats)} {geometry} features from {path.name}, offered by the guest node {node_id} for the time it takes part.",
                            "zh-CN": f"来自 {path.name} 的 {len(feats)} 个要素，由访客节点 {node_id} 在其参与期间提供。"},
                "topics": ["guest"], "concepts": [concept], "keywords": [path.stem, node_id],
                "coverage": {"bbox": box, "description": {"en": "The extent of the file", "zh-CN": "文件的范围"}},
                "provider": {"id": node_id, "name": node_id, "node": node_id}, "license": licence,
            },
            "invocable": {
                "binding": {"protocol": "geomcp", "uri": f"geomcp://{node_id}/{slug(path.stem)}"}, "auth": "public", "inputs": [], "params": [],
                "outputs": [{"required": True, "crs": "EPSG:4326", "name": "features", "kind": "vector", "geometry": geometry, "semantic": concept, "valueKind": "none"}],
            },
            "composable": {"outputSemantics": concept, "crsBehavior": "preserve", "preconditions": [], "postconditions": [], "aggregation": "none"},
            "verifiable": {"applicability": {"en": "As provided by the guest node; not reviewed by the platform.", "zh-CN": "由访客节点提供；未经平台审核。"},
                           "qualityCriteria": [], "referenceCases": [], "reports": []},
            "evaluation": {"ratings": 0, "runs": 0},
            "extensions": {},
        }
        out.append({"card": card, "sdk": "gh.data." + name, "path": path, "bbox": box, "count": len(feats), "geometry": geometry})
    return out


class Guard:
    """What leaves this computer: only files this node wrote for a call."""

    def __init__(self, work: Path):
        self.work = work.resolve()

    def refuse(self, body: bytes):
        return None

    def artifact(self, want: str) -> Path:
        f = Path(want).resolve()
        if self.work not in f.parents or not f.is_file():
            raise FileNotFoundError("not a result file of this node")
        return f


def build(folder: Path, node_id: str, hold: dict[str, str], licence: str, host: str, port: int, key: str):
    work = folder / ".geonexus" / "guest-work"
    work.mkdir(parents=True, exist_ok=True)
    items = offers(folder, node_id, hold, licence)
    by_sdk = {i["sdk"]: i for i in items}
    node = GeoNode(name=node_id, host=host, port=port, workdir=str(work), enable_plugins=False,
                   api_key_principals={key: {"subject": "geoharness", "tenant": "geoharness", "key_id": f"{node_id}-guest", "scopes": ["geo:execute"]}})
    for i in items:
        c = i["card"]
        b = GeoCardBuilder(id=i["sdk"], type="data", name=c["discoverable"]["name"]["en"], description=c["discoverable"]["summary"]["en"][:500])
        b.spatial(bbox=i["bbox"], crs="EPSG:4326")
        b.capability("layer.get", "Serve the features inside the request area")
        b.access(protocol="geomcp", endpoint=f"http://{host}:{port}/geomcp", auth="api_key", format="vector")
        b.provenance(provider=node_id, source=i["path"].name, lineage="a file on the guest node")
        b.license(name=licence)
        b.tag("guest", "vector")
        node.register_geocard(b.build())

    def layer(params, context):
        card = context.geocards[0] if context.geocards else None
        item = by_sdk.get(getattr(card, "id", None))
        if item is None:
            raise ValueError("layer.get needs exactly one data card of this node")
        feats, _, _ = read_features(item["path"])
        sp = getattr(context, "spatial", None)
        bbox = [float(v) for v in (getattr(sp, "bbox", None) or item["bbox"])]
        W, S, E, N = bbox
        keep = [f for f in feats or [] if (b := _extent(f)) and not (b[2] < W or b[0] > E or b[3] < S or b[1] > N)]
        out_dir = Path((params or {}).get("out_dir") or work / "out" / secrets.token_hex(6))
        out_dir.mkdir(parents=True, exist_ok=True)
        dst = out_dir / f"{slug(item['path'].stem)}.geojson"
        dst.write_text(json.dumps({"type": "FeatureCollection", "features": keep}))
        res = {"path": str(dst), "kind": "vector", "crs": "EPSG:4326", "count": len(keep), "card": card.id,
               "summary": f"{item['card']['id']}: {len(keep)} of {len(feats or [])} features in the request area"}
        if len(keep) <= 2000:
            res["preview"] = {"geojson": {"type": "FeatureCollection", "features": keep}}
        return {"outputs": {"features": res}, "checks": [{"name": "contract.bbox_time", "ok": True, "detail": f"clipped to the request area on {node_id}"}]}

    node.register_skill("catalog.cards", lambda params, context: {"node": node_id, "cards": [i["card"] for i in items], "concepts": []},
                        description="GeoHarness GeoCards for what this guest node offers.", input_schema={"required": []})
    p = Portable(work)
    node.register_skill("layer.get", p.wrap(layer), description="Serve a file's features inside the request area.", input_schema={"required": []})
    p.register(node)
    return node, items, Guard(work)


def serve(folder: Path, node_id: str, hold: dict[str, str], licence: str, host: str, port: int) -> None:
    import threading

    import uvicorn

    folder = folder.expanduser().resolve()
    key, fresh = node_key(folder)
    public = os.environ.get("GH_LOCAL_ENDPOINT") or f"http://{reachable_host() if host == '0.0.0.0' else host}:{port}"
    node, items, guard = build(folder, node_id, hold, licence, host, port, key)
    if not items:
        raise SystemExit("nothing to offer: no file has a --hold concept")
    server = uvicorn.Server(uvicorn.Config(SwapApp(node.create_app(), guard=guard, key=key), host=host, port=port, log_level="warning"))
    threading.Thread(target=server.run, daemon=True).start()
    for _ in range(100):
        if server.started:
            break
        time.sleep(0.1)
    log.info("guest node %s on %s offers %d files: %s", node_id, public, len(items), ", ".join(f"{i['path'].name} ({i['count']})" for i in items))
    log.info("in GeoHarness: Project & team → Workspaces → Guest GeoNodes → address %s, key from %s", public, folder / ".geonexus" / "guest.key")
    if fresh:
        log.info("a node key was created (mode 0600); GeoHarness needs it once")
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        pass


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(prog="guest.py", description="Let this computer take part in a GeoHarness project as a guest GeoNode.")
    sub = ap.add_subparsers(dest="cmd", required=True)
    s = sub.add_parser("serve", help="offer a folder's files over GeoMCP")
    s.add_argument("folder", type=Path)
    s.add_argument("--id", required=True, help="this node's id, e.g. field-laptop (letters, digits, . _ -)")
    s.add_argument("--hold", action="append", default=[], metavar="FILE=CONCEPT", help="what a file holds, e.g. clinics.geojson=facility.hospital (repeat per file)")
    s.add_argument("--license", default="unspecified", help="licence of the files (shown on their cards)")
    s.add_argument("--host", default="0.0.0.0")
    s.add_argument("--port", type=int, default=8881)
    a = ap.parse_args(argv)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    if not re.fullmatch(r"[A-Za-z0-9][\w.-]{1,62}", a.id) or a.id.startswith("local-"):
        raise SystemExit("--id: letters, digits, . _ - (2 to 63 characters), not starting with local-")
    hold = dict(h.split("=", 1) for h in a.hold if "=" in h)
    serve(a.folder, a.id, hold, a.license, a.host, a.port)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
