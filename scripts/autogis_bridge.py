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
OUT_DIR = Path(os.environ.get("GEO_AUTOGIS_OUT", "data/autogis"))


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


# ── skills ──────────────────────────────────────────────────────────────


def health(params: dict, context) -> dict:
    with client() as http:
        try:
            r = http.get("/health")
            info = r.json() if r.status_code < 400 else {"status": f"HTTP {r.status_code}"}
        except httpx.HTTPError as error:  # the node being down is an answer too
            info = {"status": "unreachable", "error": str(error)[:200]}
    return {**info, "token_configured": bool(token())}


def demo(params: dict, context) -> dict:
    case = str(params.get("case", "1"))
    if case not in {"1", "2"}:
        raise ValueError("case must be \"1\" or \"2\"")
    with client() as http:
        result = _post(http, "/v1/demos", {"case": case})
    return {
        "case": case,
        "mode": result.get("mode"),
        "values": result.get("values"),
        "datasets": result.get("datasets"),
    }


def submit(params: dict, context) -> dict:
    query = str(params.get("query", "")).strip()
    if not query:
        raise ValueError("query is required")
    inputs = params.get("inputs") or {}
    with client() as http:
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
        created = _post(http, "/v1/jobs", {"query": query, "inputs": params.get("inputs") or {}})
        job_id = created.get("job_id")
        if not job_id:
            return {"submitted": created, "status": "unknown"}
        while time.time() - started < timeout:
            state = _get(http, f"/v1/jobs/{urllib.parse.quote(job_id)}")
            status = state.get("status")
            if status in {"succeeded", "failed", "cancelled"}:
                return {"job_id": job_id, "status": status, "elapsed_s": round(time.time() - started, 1), "result": state.get("result"), "error": state.get("error")}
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
    node.register_skill(name="autogis.demo", handler=demo, description="Precomputed demo (case 1 or 2)", input_schema={"required": []})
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