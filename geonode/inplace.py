"""Compute comes to the data: the operators of the platform, run on the computer that holds a local workspace.

A file in a local workspace has a movement policy, set by its owner in GeoHarness (unknown here = ``stay``):

  stay   the file never leaves this computer;
  ask    it leaves only with the owner's approval, which GeoHarness records as a grant;
  open   it may be copied to the node a step runs on.

GeoHarness sends a step that reads a ``stay`` or ``ask`` file here instead of to its usual compute node. The step's
other inputs arrive by URL; the file is read from ``data/`` (clipped to the request area) and never sent anywhere.

This node enforces the rules itself, whatever GeoHarness asks for:

- the read skill of a ``stay`` file is refused (``refuse``);
- an output is *kept* unless the operator summarises the private input per zone (it has a ``zones`` input and the
  private data is not on it) or is the plain-language note: a kept output has no preview, and ``/artifact`` does not
  serve its files. A later step that needs it runs here too;
- a kept output is released only when every private input behind it is ``ask`` and the call says the owner approved.

The same rule is in GeoHarness (server/movement.ts ``summarises``); keep the two the same.
"""

from __future__ import annotations

import csv
import hashlib
import json
import re
import uuid
from pathlib import Path
from typing import Any, Callable

from .portable import Portable

LON = ("lon", "lng", "long", "longitude", "x", "经度")
LAT = ("lat", "latitude", "y", "纬度")
STRICT = {"open": 0, "ask": 1, "stay": 2}
MARK = ".kept.json"
PRIVATE_KEYS = ("preview", "table", "chart", "json", "style")


def _num(v: Any) -> Any:
    if isinstance(v, str) and v.strip():
        try:
            return float(v) if any(c in v for c in ".eE") else int(v)
        except ValueError:
            return v
    return v


def _walk(c: Any, box: list[float]) -> None:
    if isinstance(c, (list, tuple)) and c and isinstance(c[0], (int, float)):
        x, y = float(c[0]), float(c[1])
        box[0], box[1], box[2], box[3] = min(box[0], x), min(box[1], y), max(box[2], x), max(box[3], y)
    elif isinstance(c, (list, tuple)):
        for x in c:
            _walk(x, box)


def _extent(f: dict) -> list[float] | None:
    g = f.get("geometry")
    if not g:
        return None
    box = [180.0, 90.0, -180.0, -90.0]
    _walk(g.get("coordinates"), box)
    return box if box[0] <= box[2] else None


def read_features(path: Path) -> tuple[list[dict] | None, list[dict], dict]:
    """A data file as features (GeoJSON, or CSV with longitude/latitude columns), else as rows."""
    if path.suffix.lower() == ".csv":
        with open(path, newline="", encoding="utf-8-sig") as f:
            rows = list(csv.DictReader(f))
        cols = list(rows[0].keys()) if rows else []
        lo = next((c for c in cols if c.lower() in LON), None)
        la = next((c for c in cols if c.lower() in LAT), None)
        info = {"columns": cols, "lon": lo, "lat": la}
        if not lo or not la:
            return None, [{k: _num(v) for k, v in r.items()} for r in rows], info
        feats = []
        for r in rows:
            try:
                x, y = float(r[lo]), float(r[la])
            except (TypeError, ValueError):
                continue
            feats.append({"type": "Feature", "geometry": {"type": "Point", "coordinates": [x, y]},
                          "properties": {k: _num(v) for k, v in r.items() if k not in (lo, la)}})
        return feats, [], info
    fc = json.loads(path.read_text(encoding="utf-8"))
    return list(fc.get("features") or []), [], {}


class InPlace:
    def __init__(self, folder: Path, node_id: str) -> None:
        self.folder = folder
        self.node_id = node_id
        self.work = (folder / ".geonexus" / "work").resolve()
        self.out = self.work / "out"
        self.out.mkdir(parents=True, exist_ok=True)
        self.portable = Portable(self.work)
        self.policy: dict[str, str] = {}
        self.resources: dict[str, Path] = {}
        self.read_tools: dict[str, str] = {}
        self.skills: list[str] = []
        self.problem: str | None = None

    # ------------------------------------------------------------ what this node holds
    def bind(self, factory: Any, operators: bool = True) -> None:
        """Called for every rebuilt node: its files, their read skills, then the operators."""
        root = Path(factory.inventory.resource_root)
        self.resources = {r.resource_id: (root / r.path).resolve() for r in factory.inventory.resources if r.path}
        self.read_tools = {}
        for s in factory.node.skill_registry.list_skills():
            name = getattr(s, "name", None) or (s.get("name") if isinstance(s, dict) else str(s))
            card = getattr(s, "geocard", None)
            cid = getattr(card, "id", None) or getattr(s, "geocard_id", None)
            if cid in self.resources:
                self.read_tools[name] = cid
        factory.node.register_skill("ws.profile", self.profile, description="What each file holds (counts, extent, columns), computed here: no data in the answer.", input_schema={"required": []})
        self.skills = []
        if not operators:
            self.problem = "started with --no-compute"
            return
        try:
            from .main import SKILL_DOCS
            from .skills import SKILLS
        except Exception as e:  # numpy, rasterio, shapely … are not installed on this computer
            self.problem = f"operators not available here ({e}); files that stay cannot be computed on"
            return
        self.problem = None
        for name, fn in SKILLS.items():
            factory.node.register_skill(name, self.portable.wrap(self.wrap(name, fn)), description=SKILL_DOCS.get(name, name), input_schema={"required": ["inputs", "out_dir"]})
            self.skills.append(name)
        self.portable.register(factory.node)

    def policy_of(self, rid: str) -> str:
        p = self.policy.get(rid, "stay")
        return p if p in STRICT else "stay"

    def profile(self, params: dict, context: Any) -> dict:
        out = {}
        for rid, path in self.resources.items():
            try:
                feats, rows, info = read_features(path)
                p: dict[str, Any] = {"sha256": hashlib.sha256(path.read_bytes()).hexdigest(), **{k: v for k, v in info.items() if v}}
                if feats is None:
                    p["rows"] = len(rows)
                else:
                    box = [180.0, 90.0, -180.0, -90.0]
                    fam: dict[str, int] = {}
                    for f in feats:
                        g = f.get("geometry") or {}
                        _walk(g.get("coordinates"), box)
                        t = str(g.get("type", ""))
                        k = "point" if "Point" in t else "line" if "Line" in t else "polygon" if "Polygon" in t else None
                        if k:
                            fam[k] = fam.get(k, 0) + 1
                    p["features"] = len(feats)
                    if fam and box[0] <= box[2]:
                        p["bbox"] = box
                        p["geometry"] = max(fam, key=fam.get)  # type: ignore[arg-type]
                out[rid] = p
            except Exception as e:  # one bad file must not hide the others
                out[rid] = {"problem": str(e)[:200]}
        return {"resources": out, "compute": bool(self.skills)}

    # ------------------------------------------------------------ inputs
    def _kept(self, path: str) -> dict | None:
        """The mark of a kept output, when the path is inside one."""
        try:
            rel = Path(path).resolve().relative_to(self.out)
        except (ValueError, OSError):
            return None
        mark = self.out / rel.parts[0] / MARK
        return json.loads(mark.read_text()) if mark.exists() else None

    def _local(self, v: dict, bbox: list[float] | None, into: Path, checks: list[dict]) -> dict:
        rid = str(v["local"])
        path = self.resources.get(rid)
        if path is None or not path.exists():
            raise FileNotFoundError(f"{rid} is not a file of this workspace (was it renamed or removed?)")
        feats, rows, _ = read_features(path)
        sha = hashlib.sha256(path.read_bytes()).hexdigest()
        into.mkdir(parents=True, exist_ok=True)
        name = re.sub(r"[^A-Za-z0-9_.-]", "_", rid)
        label = v.get("card") or rid
        if feats is None:
            dst = into / f"{name}.json"
            dst.write_text(json.dumps(rows))
            checks.append({"name": f"read:{label}", "ok": len(rows) > 0, "detail": f"{len(rows)} rows of {path.name} read in place on {self.node_id}; the file did not leave this computer (sha256 {sha[:12]}…)"})
            return {"path": str(dst), "kind": "table", "summary": f"{path.name}: {len(rows)} rows"}
        if bbox and len(bbox) == 4:
            W, S, E, N = bbox
            keep = []
            for f in feats:
                b = _extent(f)
                if b and not (b[2] < W or b[0] > E or b[3] < S or b[1] > N):
                    keep.append(f)
        else:
            keep = feats
        dst = into / f"{name}.geojson"
        dst.write_text(json.dumps({"type": "FeatureCollection", "features": keep}))
        checks.append({"name": f"read:{label}", "ok": len(keep) > 0, "detail": f"{len(keep)} of {len(feats)} features of {path.name} meet the request area, read in place on {self.node_id}; the file did not leave this computer (sha256 {sha[:12]}…)"})
        return {"path": str(dst), "kind": "vector", "crs": "EPSG:4326", "count": len(keep), "summary": f"{path.name}: {len(keep)} features (read in place)"}

    # ------------------------------------------------------------ operators
    def wrap(self, skill: str, fn: Callable[[dict, Any], dict]) -> Callable[[dict, Any], dict]:
        def run(params: dict, context: Any) -> dict:
            p = dict(params)
            release = bool(p.pop("_release", False))
            rid = re.sub(r"[^A-Za-z0-9_.-]", "_", str(getattr(context, "request_id", None) or uuid.uuid4().hex))
            home = self.out / rid
            p["out_dir"] = str(home / Path(str(p.get("out_dir") or "step")).name)
            Path(p["out_dir"]).mkdir(parents=True, exist_ok=True)
            checks: list[dict] = []
            private: dict[str, dict] = {}  # port → {policy, sources}

            def one(port: str, v: Any) -> Any:
                if isinstance(v, list):
                    return [one(port, x) for x in v]
                if isinstance(v, dict) and "local" in v:
                    pol = self.policy_of(str(v["local"]))
                    if pol != "open":
                        private[port] = {"policy": pol, "sources": [str(v["local"])]}
                    return self._local(v, p.get("bbox"), home / "in", checks)
                if isinstance(v, dict) and isinstance(v.get("path"), str):
                    mark = self._kept(v["path"])
                    if mark:
                        private[port] = mark
                return v

            p["inputs"] = {k: one(k, v) for k, v in (p.get("inputs") or {}).items()}
            res = fn(p, context)
            if not isinstance(res, dict):
                return res
            res = {**res, "checks": [*checks, *(res.get("checks") or [])], "stored_on_node": True}
            ports = {k.split("#")[0] for k in private}
            summary = skill == "uncertainty-note" or ("zones" in {k.split("#")[0] for k in p["inputs"]} and "zones" not in ports)
            if private and not summary:
                policy = max((m["policy"] for m in private.values()), key=lambda x: STRICT.get(x, 2))
                sources = sorted({s for m in private.values() for s in m["sources"]})
                if release and all(self.policy_of(s) == "ask" for s in sources):
                    res["checks"].append({"name": "movement.released", "ok": True, "detail": f"the output is {', '.join(sources)} in another shape; its owner approved bringing it back"})
                else:
                    (home / MARK).write_text(json.dumps({"policy": policy, "sources": sources}))
                    res["outputs"] = {k: {x: y for x, y in v.items() if x not in PRIVATE_KEYS} if isinstance(v, dict) else v for k, v in (res.get("outputs") or {}).items()}
                    res["held"] = True
                    res["checks"].append({"name": "movement.kept", "ok": True, "detail": f"the output is {', '.join(sources)} in another shape ({policy}): kept on {self.node_id}, no preview and no file sent"})
            return res

        run.__name__ = skill
        return run

    # ------------------------------------------------------------ what may leave
    def refuse(self, body: bytes) -> tuple[Any, str] | None:
        """A raw read of a file that stays is refused (JSON-RPC request body) → (id, message)."""
        try:
            req = json.loads(body or b"{}")
        except ValueError:
            return None
        if not isinstance(req, dict) or req.get("method") != "geo.execute":
            return None
        rid = self.read_tools.get(str((req.get("params") or {}).get("skill")))
        if rid and self.policy_of(rid) == "stay":
            return req.get("id"), f"{rid} stays on this computer: it is not sent out. Run the operator here instead (compute comes to the data), or let its owner change the file's movement policy in GeoHarness."
        return None

    def artifact(self, path: str) -> Path:
        """A result file the caller may fetch: inside this node's output folder and not kept."""
        p = Path(path).resolve()
        if not p.is_relative_to(self.out) or not p.is_file():
            raise FileNotFoundError("not a result file of this node")
        if self._kept(str(p)) is not None or p.name == MARK or "in" in p.relative_to(self.out).parts[1:2]:
            raise PermissionError("this output is kept on the node (it is private data in another shape)")
        return p
