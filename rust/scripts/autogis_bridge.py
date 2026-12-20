#!/usr/bin/env python3
"""AutoGIS as a GeoNode — the adapter, not a translator inside the platform.

AutoGIS speaks its own HTTP API (`/v1/jobs`, `/v1/datasets`, Bearer token, a
self-signed certificate); GeoHarness only ever speaks GeoMCP. This process sits
between them, the same way the OGE bridge does: it publishes GeoCards for
AutoGIS's capabilities and turns a `geo.execute` into the submit → poll →
download dance, so the platform sees one more node and nothing else changes.

Run:

    GEO_AUTOGIS_TOKEN=... python scripts/autogis_bridge.py --port 8794

The token is read from `GEO_AUTOGIS_TOKEN` or `~/.config/geonexus/autogis.token`;
it is never logged and never returned in a response.
"""

from __future__ import annotations

import argparse
import json
import os
import time
import urllib.parse
from pathlib import Path
from typing import Any

import httpx

BASE = os.environ.get("GEO_AUTOGIS_URL", "https://8.153.200.144")
TOKEN_FILE = Path.home() / ".config" / "geonexus" / "autogis.token"
# Files are written where the platform already serves them (`/api/files/sources/…`),
# so a result is a link the UI can open rather than a path only this process knows.
OUT_DIR = Path(os.environ.get("GEO_AUTOGIS_OUT", "data/sources/autogis"))
WEB_PREFIX = "/api/files/sources/autogis"


def token() -> str:
    value = os.environ.get("GEO_AUTOGIS_TOKEN", "").strip()
    if value:
        return value
    if TOKEN_FILE.exists():
        return TOKEN_FILE.read_text().strip()
    return ""


def client() -> httpx.Client:
    """One client, with the certificate the deployment actually serves.

    The node is HTTPS with a self-signed certificate. Verification is disabled
    **for this client only** — the platform's own clients keep verifying — and
    the token, not the certificate, is what authenticates the caller here.
    """
    return httpx.Client(
        base_url=BASE,
        verify=False,
        # Do not inherit ambient proxy settings: this client talks to one known
        # host, and a proxy left in the environment turned a working node into
        # "[Errno 61] Connection refused" while curl reached it fine.
        trust_env=False,
        timeout=httpx.Timeout(60.0, connect=15.0),
        headers={"Authorization": f"Bearer {token()}"} if token() else {},
    )


EXT_BY_KIND = {"vector": ".geojson", "raster": ".tif", "image": ".png", "json": ".json", "table": ".csv"}


def _collect(http: httpx.Client, job_id: str, artifacts: list) -> dict:
    """Download every artifact and shape it as the ports this platform reads."""
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    outputs: dict[str, Any] = {}
    files: list[dict] = []
    for art in artifacts or []:
        art_id = art.get("id")
        kind = art.get("kind") or "json"
        if not art_id:
            continue
        try:
            response = http.get(f"/v1/jobs/{urllib.parse.quote(str(job_id))}/artifacts/{urllib.parse.quote(str(art_id))}")
            if response.status_code >= 400:
                files.append({"id": art_id, "kind": kind, "error": f"HTTP {response.status_code}"})
                continue
        except httpx.HTTPError as error:
            files.append({"id": art_id, "kind": kind, "error": str(error)[:160]})
            continue
        suffix = EXT_BY_KIND.get(kind, ".bin")
        name = f"{job_id}-{art_id}{suffix}"
        (OUT_DIR / name).write_bytes(response.content)
        entry = {"id": art_id, "kind": kind, "file": f"{WEB_PREFIX}/{name}", "bytes": len(response.content)}
        files.append(entry)
        # A GeoJSON artifact is inlined: the map can draw it without a second fetch.
        if kind == "vector":
            try:
                parsed = response.json()
                if isinstance(parsed, dict) and parsed.get("type") in {"FeatureCollection", "Feature"}:
                    # The port value is an object the UI reads keys from
                    # (`o.geojson`), not the geometry itself.
                    outputs["layer"] = {"kind": "vector", "geojson": parsed, "path": entry["file"]}
            except ValueError:
                pass
        # A preview image is what the map panel can actually show.
        if kind == "image":
            outputs["preview"] = {"kind": "image", "raster": entry["file"], "path": entry["file"]}
    if files:
        outputs["files"] = files
    return outputs


def _require_token() -> None:
    if not token():
        raise RuntimeError(
            "AutoGIS needs a token: set GEO_AUTOGIS_TOKEN or write it to "
            f"{TOKEN_FILE} (the file is read at call time)"
        )


def _get(http: httpx.Client, path: str) -> dict:
    _require_token()
    response = http.get(path)
    if response.status_code == 401:
        raise RuntimeError("AutoGIS rejected the token (401)")
    if response.status_code >= 400:
        raise RuntimeError(f"AutoGIS {path}: HTTP {response.status_code} {response.text[:200]}")
    return response.json()


def _post(http: httpx.Client, path: str, body: dict) -> dict:
    _require_token()
    response = http.post(path, json=body)
    if response.status_code == 401:
        raise RuntimeError("AutoGIS rejected the token (401)")
    if response.status_code >= 400:
        raise RuntimeError(f"AutoGIS {path}: HTTP {response.status_code} {response.text[:200]}")
    return response.json()


def _read_input(http: httpx.Client, value: str) -> tuple[bytes, str]:
    """Bytes of a platform file, however it is addressed."""
    if value.startswith("http://") or value.startswith("https://"):
        r = httpx.get(value, verify=False, trust_env=False, timeout=120.0)
        r.raise_for_status()
        return r.content, value.rsplit("/", 1)[-1] or "input.geojson"
    # `/api/files/...` is the platform's own address for a run or source file.
    if value.startswith("/api/files/"):
        r = httpx.get(f"http://127.0.0.1:{os.environ.get('GH_WEB_PORT', '8188')}{value}",
                      trust_env=False, timeout=120.0)
        r.raise_for_status()
        return r.content, value.rsplit("/", 1)[-1]
    path = Path(value)
    if not path.is_file():
        raise ValueError(f"input {value!r} is not a readable file")
    return path.read_bytes(), path.name


def _upload(http: httpx.Client, value: str) -> str:
    """Put a platform file on the node and return its `ds_…` id.

    AutoGIS takes data through its own `/v1/datasets`; a platform path means
    nothing to it. This is the step that makes "platform data → node operator"
    a real pipeline instead of two systems side by side.
    """
    body, name = _read_input(http, value)
    files = {"file": (name, body, "application/geo+json" if name.endswith(".geojson") else "application/octet-stream")}
    response = http.post("/v1/datasets", files=files)
    if response.status_code >= 400:
        raise RuntimeError(f"upload {name!r}: HTTP {response.status_code} {response.text[:200]}")
    payload = response.json()
    dataset_id = payload.get("id") or payload.get("dataset_id")
    if not dataset_id:
        raise RuntimeError(f"upload {name!r} returned no id: {payload}")
    return str(dataset_id)


def _upload_geojson(http: httpx.Client, geojson: dict, name: str) -> str:
    body = json.dumps(geojson).encode()
    files = {"file": (name, body, "application/geo+json")}
    response = http.post("/v1/datasets", files=files)
    if response.status_code >= 400:
        raise RuntimeError(f"upload {name!r}: HTTP {response.status_code} {response.text[:200]}")
    payload = response.json()
    dataset_id = payload.get("id") or payload.get("dataset_id")
    if not dataset_id:
        raise RuntimeError(f"upload {name!r} returned no id: {payload}")
    return str(dataset_id)


def _resolve_inputs(http: httpx.Client, inputs: dict) -> dict:
    """Turn whatever the platform passes into a `ds_…` the node understands.

    A step's output is an object: `path` may point at a file this process cannot
    read (a node's own filesystem), while `preview.geojson` carries the geometry
    itself. Both are accepted — the readable file first, the inline geometry
    when the file is out of reach, `ds_…` passed through untouched.
    """
    resolved: dict[str, Any] = {}
    for key, value in (inputs or {}).items():
        if isinstance(value, dict):
            preview = value.get("preview")
            inline = (preview or {}).get("geojson") if isinstance(preview, dict) else value.get("geojson")
            path = value.get("path")
            if isinstance(path, str) and Path(path).is_file():
                resolved[key] = _upload(http, path)
            elif isinstance(inline, dict) and inline.get("type") in {"FeatureCollection", "Feature"}:
                resolved[key] = _upload_geojson(http, inline, f"{key}.geojson")
            else:
                raise ValueError(
                    f"input {key!r} gives neither a readable file nor inline geometry "
                    f"(path={path!r})"
                )
        elif isinstance(value, str) and ("/" in value or value.endswith((".geojson", ".tif", ".tiff", ".json"))):
            resolved[key] = _upload(http, value)
        else:
            resolved[key] = value
    return resolved


# ── skills ──────────────────────────────────────────────────────────────


def health(params: dict, context) -> dict:
    with client() as http:
        try:
            r = http.get("/health")
            info = r.json() if r.status_code < 400 else {"status": f"HTTP {r.status_code}"}
        except httpx.HTTPError as error:  # the node being down is an answer too
            info = {"status": "unreachable", "error": str(error)[:200]}
    return {**info, "url": BASE, "token_configured": bool(token())}


def demo(params: dict, context) -> dict:
    case = str(params.get("case", "1"))
    if case not in {"1", "2"}:
        raise ValueError("case must be \"1\" or \"2\"")
    with client() as http:
        result = _post(http, "/v1/demos", {"case": case})
        outputs: dict[str, Any] = {
            "case": case,
            "mode": result.get("mode"),
            "values": result.get("values"),
            "datasets": result.get("datasets"),
        }
        # The datasets are described, not downloaded here: a COG can be tens of
        # megabytes and the node serves one request at a time, so fetching them
        # inline would block every other call. `autogis.dataset` fetches one.
        outputs["files"] = [
            {"name": d.get("name"), "format": d.get("format"), "download_url": d.get("download_url")}
            for d in (result.get("datasets") or [])
        ]
    return outputs


def submit(params: dict, context) -> dict:
    query = str(params.get("query", "")).strip()
    if not query:
        raise ValueError("query is required")
    with client() as http:
        inputs = _resolve_inputs(http, params.get("inputs") or {})
        return _post(http, "/v1/jobs", {"query": query, "inputs": inputs})


def job(params: dict, context) -> dict:
    job_id = str(params.get("job_id", "")).strip()
    if not job_id:
        raise ValueError("job_id is required")
    with client() as http:
        return _get(http, f"/v1/jobs/{urllib.parse.quote(job_id)}")


def run(params: dict, context) -> dict:
    """Submit and wait — one call for callers that do not want to poll."""
    query = str(params.get("query", "")).strip()
    if not query:
        raise ValueError("query is required")
    timeout = float(params.get("timeout_s", 300))
    interval = float(params.get("poll_s", 2))
    started = time.time()
    with client() as http:
        inputs = _resolve_inputs(http, params.get("inputs") or {})
        created = _post(http, "/v1/jobs", {"query": query, "inputs": inputs})
        job_id = created.get("job_id")
        if not job_id:
            return {"submitted": created, "status": "unknown"}
        while time.time() - started < timeout:
            state = _get(http, f"/v1/jobs/{urllib.parse.quote(job_id)}")
            status = state.get("status")
            if status in {"succeeded", "failed", "cancelled"}:
                out = {"job_id": job_id, "status": status, "elapsed_s": round(time.time() - started, 1), "result": state.get("result"), "error": state.get("error")}
                if status == "succeeded":
                    out.update(_collect(http, job_id, (state.get("result") or {}).get("artifacts") or []))
                return out
            if status == "needs_input":
                return {"job_id": job_id, "status": status, "missing": state.get("missing")}
            time.sleep(interval)
        return {"job_id": job_id, "status": "timeout", "elapsed_s": round(time.time() - started, 1)}


def artifact(params: dict, context) -> dict:
    """Download one artifact next to the bridge and return the local path."""
    job_id = str(params.get("job_id", "")).strip()
    artifact_id = str(params.get("artifact_id", "")).strip()
    if not job_id or not artifact_id:
        raise ValueError("job_id and artifact_id are required")
    with client() as http:
        _require_token()
        path = f"/v1/jobs/{urllib.parse.quote(job_id)}/artifacts/{urllib.parse.quote(artifact_id)}"
        response = http.get(path)
        if response.status_code >= 400:
            raise RuntimeError(f"AutoGIS {path}: HTTP {response.status_code}")
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    suffix = Path(urllib.parse.urlparse(path).path).suffix or ".bin"
    target = OUT_DIR / f"{job_id}-{artifact_id}{suffix}"
    target.write_bytes(response.content)
    return {"path": str(target), "bytes": len(response.content)}


def upload(params: dict, context) -> dict:
    """Upload one platform file and return the node's dataset id."""
    value = str(params.get("path", "")).strip()
    if not value:
        raise ValueError("path is required")
    with client() as http:
        dataset_id = _upload(http, value)
    return {"dataset_id": dataset_id}


def dataset(params: dict, context) -> dict:
    """Download one demo dataset (a small vector file, or a named raster)."""
    case = str(params.get("case", "1"))
    name = str(params.get("name", "")).strip()
    if not name:
        raise ValueError("name is required (e.g. \"zones\")")
    with client() as http:
        meta = _post(http, "/v1/demos", {"case": case})
        items = meta.get("datasets") or []
        # A dataset is named by `name` or by `id` depending on the release.
        item = next((d for d in items if str(d.get("name") or d.get("id")) == name), None)
        if item is None:
            available = [str(d.get("name") or d.get("id")) for d in items]
            raise ValueError(f"case {case} has no dataset {name!r}; it has: {available}")
        url = item.get("download_url")
        if not url:
            raise ValueError(f"dataset {name!r} has no download_url")
        response = http.get(url, timeout=180.0)
        if response.status_code >= 400:
            raise RuntimeError(f"download {url}: HTTP {response.status_code}")
    OUT_DIR.mkdir(parents=True, exist_ok=True)
    fmt = str(item.get("format") or "").upper()
    suffix = ".geojson" if fmt == "GEOJSON" else ".tif" if fmt == "COG" else ".bin"
    filename = f"demo{case}-{name}{suffix}"
    (OUT_DIR / filename).write_bytes(response.content)
    out: dict[str, Any] = {
        "name": name,
        "format": fmt,
        "file": f"{WEB_PREFIX}/{filename}",
        "bytes": len(response.content),
    }
    if suffix == ".geojson":
        try:
            parsed = response.json()
            if isinstance(parsed, dict) and parsed.get("type") == "FeatureCollection":
                # Wrapped, because the map reads `outputs[port].geojson`.
                out = {
                    "name": name,
                    "layer": {
                        "kind": "vector",
                        "geojson": parsed,
                        "path": f"{WEB_PREFIX}/{filename}",
                        "bytes": len(response.content),
                    },
                }
        except ValueError:
            pass
    return out


# ── cards ───────────────────────────────────────────────────────────────

CARDS = [
    {
        "id": "gc:operator/autogis.run",
        "type": "operator",
        "name": {"en": "AutoGIS: run an analysis", "zh-CN": "AutoGIS：提交并等待分析"},
        "summary": {
            "en": "Send a plain-language geospatial request to the Tsinghua AutoGIS node and wait for its result files.",
            "zh-CN": "把自然语言地理分析需求提交给清华 AutoGIS 节点，等待结果文件。",
        },
        "skill": "run",
        "skill_full": "autogis.run",
        "semantic": "analysis.workflow",
    },
    {
        "id": "gc:operator/autogis.spectral",
        "type": "operator",
        "name": {"en": "AutoGIS: remote-sensing indices", "zh-CN": "AutoGIS：遥感指数"},
        "summary": {
            "en": "NDVI, NDWI, NDBI and the rest, with statistics and a preview.",
            "zh-CN": "NDVI、NDWI、NDBI 等指数，附统计值与预览图。",
        },
        "skill": "demo",
        "skill_full": "autogis.demo",
        "semantic": "imagery.index",
    },
    {
        "id": "gc:operator/autogis.classify",
        "type": "operator",
        "name": {"en": "AutoGIS: land-cover classification", "zh-CN": "AutoGIS：地表覆盖分类"},
        "summary": {
            "en": "Rule-based coarse classification, or a trained random forest when samples are supplied.",
            "zh-CN": "规则粗分类；提供样本时可训练随机森林。",
        },
        "skill": "demo",
        "skill_full": "autogis.demo",
        "semantic": "landcover.class",
    },
    {
        "id": "gc:operator/autogis.dataset",
        "type": "operator",
        "name": {"en": "AutoGIS: fetch a demo dataset", "zh-CN": "AutoGIS：取演示数据集"},
        "summary": {
            "en": "Download one spatial dataset from the precomputed demos (zones, change regions, index rasters).",
            "zh-CN": "下载预计算演示中的一份空间数据集（分区、变化斑块、指数栅格）。",
        },
        "skill": "dataset",
        "skill_full": "autogis.dataset",
        "semantic": "cartography.features",
    },
    {
        "id": "gc:operator/autogis.buffer",
        "type": "operator",
        "name": {"en": "AutoGIS: buffer and zonal statistics", "zh-CN": "AutoGIS：缓冲区与分区统计"},
        "summary": {
            "en": "Metric buffers, and statistics inside them (NDVI means, per-zone sums).",
            "zh-CN": "米制缓冲区，以及缓冲区内的统计（NDVI 均值、分区汇总量）。",
        },
        "skill": "run",
        "skill_full": "autogis.run",
        "semantic": "geometry.buffer",
    },
]


def catalog_cards(params: dict, context) -> dict:
    """The platform's own dialect: `gc:` ids and `discoverable`.

    GeoHarness imports these directly, so an AutoGIS capability appears in the
    marketplace like any other card instead of needing a converter.
    """
    cards = []
    for spec in CARDS:
        cards.append(
            {
                "id": spec["id"],
                "version": "1.0.0",
                "type": spec["type"],
                "source": "public",
                "status": "public",
                "discoverable": {
                    "name": spec["name"],
                    "summary": spec["summary"],
                    "provider": {"id": "autogis", "name": "Tsinghua AutoGIS", "node": "autogis"},
                    "topics": ["remote sensing", "geoprocessing"],
                    "concepts": [spec["semantic"]],
                    # Optional on the wire, but the card page reads it.
                    "coverage": {},
                    "keywords": ["autogis", spec["skill"]],
                },
                "invocable": {
                    "binding": {"protocol": "geomcp", "uri": f"geomcp://autogis/{spec['skill_full']}"},
                    "auth": "public",
                    "inputs": [],
                    "outputs": [
                        {"name": "result", "kind": "document", "semantic": spec["semantic"]}
                    ],
                    "params": [],
                },
                "evaluation": {"runs": 0},
            }
        )
    return {"cards": cards, "node": "autogis", "count": len(cards)}


def main() -> None:
    parser = argparse.ArgumentParser(description="Serve AutoGIS as a GeoNode")
    parser.add_argument("--port", type=int, default=8794)
    parser.add_argument("--name", default="autogis")
    args = parser.parse_args()

    from geonexus.geonode import GeoNode

    node = GeoNode(name=args.name, port=args.port)
    node.register_skill(name="autogis.health", handler=health, description="AutoGIS liveness", input_schema={"required": []})
    node.register_skill(name="autogis.dataset", handler=dataset, description="Download one demo dataset", input_schema={"required": ["name"]})
    node.register_skill(name="autogis.demo", handler=demo, description="Precomputed demo (case 1 or 2)", input_schema={"required": []})
    node.register_skill(name="autogis.upload", handler=upload, description="Upload a platform file as a dataset", input_schema={"required": ["path"]})
    node.register_skill(name="autogis.submit", handler=submit, description="Submit an analysis job", input_schema={"required": ["query"]})
    node.register_skill(name="autogis.job", handler=job, description="Poll a job", input_schema={"required": ["job_id"]})
    node.register_skill(name="autogis.run", handler=run, description="Submit and wait for the result", input_schema={"required": ["query"]})
    node.register_skill(name="autogis.artifact", handler=artifact, description="Download one artifact", input_schema={"required": ["job_id", "artifact_id"]})
    node.register_skill(name="catalog.cards", handler=catalog_cards, description="Cards this node publishes", input_schema={"required": []})

    server = node.start_in_thread(port=args.port)
    server.wait_until_ready()
    print(f"autogis bridge on :{args.port} | token: {'configured' if token() else 'MISSING'}", flush=True)
    try:
        while True:
            time.sleep(3600)
    except KeyboardInterrupt:
        server.stop()


if __name__ == "__main__":
    main()