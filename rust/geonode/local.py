"""A local GeoHarness workspace: a folder on your computer, laid out by the GeoNexus-SDK, served by an SDK factory node
and connected to GeoHarness for your own use only (no other user of the platform sees its data or its node).

  python geonode/local.py init  ~/GeoHarness/flood-study          # make the folder (serve does this too)
  python geonode/local.py scan  ~/GeoHarness/flood-study          # rebuild node/inventory.json after adding files
  python geonode/local.py serve ~/GeoHarness/flood-study --geoharness http://<host>:8787 --workspace ws_… --token ghw_…

The token is shown once, when the workspace is created in GeoHarness (Projects → the project → Workspace). It is kept in
.geonexus/geoharness.json (mode 0600) so later starts need only `serve <folder>`.

Layout (geoharness.workspace/1):
  workspace.json          workspace id, project, GeoHarness URL, node id, per-file notes (no secrets)
  data/                   your GeoJSON and CSV files. A file stays here unless you allow copies in GeoHarness: steps that
                          read it run on this computer (geonode/inplace.py), and only figures per zone leave
  node/inventory.json     node-inventory/1.0 (GeoNexus-SDK node factory), rebuilt from data/ on every change
  node/readiness-gaps.json, node/README.md   what a reviewer would still need before this data could be published
  cards/                  GeoCards you published from results (GeoCard 1.1 JSON), copied from GeoHarness
  tasks/<task>/           task.json, plan.json, runs/<run>/{manifest.json, report.md, result.geojson}, copied
  reports/                merged reports of shared tasks, copied
  .geonexus/              node.key and geoharness.json: secrets, mode 0600; never commit or share this folder.
                          work/ holds what the operators read and wrote here, including outputs kept on this computer

Per-file notes in workspace.json ("data": {"schools.geojson": {"concept": "facility.school", "license": "CC-BY-4.0",
"provider": "…", "source": "…", "version": "2024"}}) go into the inventory: the GeoKG concept says what the file holds
(GeoHarness can also ask you), the rest is the provenance a reviewer needs.
"""
from __future__ import annotations

import argparse
import json
import logging
import os
import secrets
import shutil
import socket
import sys
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

if __package__ in (None, ""):  # run as a script: make the repo importable, for the operators (geonode/skills.py)
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from geonexus.admission import NodeDeclaration
from geonexus.node_factory.factory import FactoryNode
from geonexus.node_factory.models import Inventory, ResourceSpec
from geonexus.node_factory.project import generate_project, scan_files

log = logging.getLogger("workspace")
LAYOUT = "geoharness.workspace/1"
MAX_FILE = 50_000_000
DIRS = ("data", "node", "cards", "tasks", "reports", ".geonexus")


def _private(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    os.chmod(path.parent, 0o700)
    old = os.umask(0o077)
    try:
        path.write_text(text, encoding="utf-8")
    finally:
        os.umask(old)
    os.chmod(path, 0o600)


def init(folder: Path, *, node_id: str | None = None, name: str | None = None) -> dict:
    folder = folder.expanduser().resolve()
    for d in DIRS:
        (folder / d).mkdir(parents=True, exist_ok=True)
    os.chmod(folder / ".geonexus", 0o700)
    meta_file = folder / "workspace.json"
    meta = json.loads(meta_file.read_text()) if meta_file.exists() else {}
    meta.setdefault("layout", LAYOUT)
    meta.setdefault("name", name or folder.name)
    meta.setdefault("node_id", node_id or f"local-{secrets.token_hex(4)}")
    meta.setdefault("data", {})
    meta.setdefault("created", time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()))
    if node_id and meta["node_id"] != node_id:
        meta["node_id"] = node_id  # the workspace in GeoHarness names its node
    meta_file.write_text(json.dumps(meta, indent=2, ensure_ascii=False))
    ignore = folder / ".gitignore"
    if not ignore.exists():
        ignore.write_text(".geonexus/\n")
    return meta


def node_key(folder: Path) -> str:
    key = os.environ.get("GEONEXUS_NODE_API_KEY")
    if key:
        return key
    f = folder / ".geonexus" / "node.key"
    if not f.exists():
        _private(f, secrets.token_urlsafe(32))
    return f.read_text().strip()


def inventory(folder: Path, endpoint: str, revision: int) -> Inventory:
    """node-inventory/1.0 for the files in data/, with the notes from workspace.json."""
    meta = json.loads((folder / "workspace.json").read_text())
    notes = meta.get("data", {})
    resources = []
    for r in scan_files(folder / "data", max_files=200):
        note = notes.get(r.path) or notes.get(Path(r.path).name) or {}
        upd: dict = {"visibility": "sensitive", "description": note.get("description") or f"{r.path} in the local workspace {meta['name']}"}
        for k in ("license", "provider", "source", "version"):
            if note.get(k):
                upd[k] = str(note[k])
        md = {}
        if note.get("concept"):
            md["knowledge_refs"] = [str(note["concept"])]
        md["tags"] = ["geoharness-workspace", "local"]
        upd["metadata"] = md
        resources.append(ResourceSpec.model_validate({**r.model_dump(), **upd}))
    return Inventory(
        node=NodeDeclaration(node_id=meta["node_id"], name=f"{meta['name']} (local workspace)", operator=os.environ.get("USER") or "owner", endpoint=endpoint),
        revision=revision,
        resource_root=str(folder / "data"),
        max_file_bytes=MAX_FILE,
        max_concurrency=4,
        resources=resources,
    )


def write_node_folder(folder: Path, inv: Inventory) -> None:
    """node/ as the SDK's project generator writes it (inventory, readiness gaps, README)."""
    tmp = folder / ".geonexus" / "node.tmp"
    shutil.rmtree(tmp, ignore_errors=True)
    generate_project(inv, tmp)
    for f in tmp.iterdir():
        shutil.move(str(f), folder / "node" / f.name)
    shutil.rmtree(tmp, ignore_errors=True)


def fingerprint(folder: Path) -> str:
    parts = []
    for p in sorted((folder / "data").rglob("*")):
        if p.is_file() and p.suffix.lower() in {".geojson", ".csv"}:
            s = p.stat()
            parts.append(f"{p.relative_to(folder)}:{s.st_size}:{int(s.st_mtime)}")
    parts.append(str((folder / "workspace.json").stat().st_mtime))
    return "|".join(parts)


async def _reply(send, status: int, body: dict) -> None:
    data = json.dumps(body).encode()
    await send({"type": "http.response.start", "status": status, "headers": [(b"content-type", b"application/json"), (b"content-length", str(len(data)).encode())]})
    await send({"type": "http.response.body", "body": data})


class SwapApp:
    """An ASGI app whose inner app is replaced when the data changes (the SDK node is rebuilt, the port stays).

    With `guard` (geonode/inplace.py) it also decides what leaves this computer: a raw read of a file that stays is
    refused before it reaches the node, and result files are served from the node's own output folder only, never a
    kept one. Both need the node key.
    """

    def __init__(self, app, guard=None, key: str | None = None):
        self.app = app
        self.guard = guard
        self.key = key

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http" or self.guard is None:
            return await self.app(scope, receive, send)
        path, method = scope["path"].rstrip("/"), scope["method"]
        if path == "/artifact" and method == "GET":
            headers = {k.decode().lower(): v.decode() for k, v in scope["headers"]}
            if not self.key or not secrets.compare_digest(headers.get("x-api-key", ""), self.key):
                return await _reply(send, 401, {"error": "Authentication required"})
            want = urllib.parse.parse_qs(scope.get("query_string", b"").decode()).get("path", [""])[0]
            try:
                f = self.guard.artifact(want)
            except PermissionError as e:
                return await _reply(send, 403, {"error": str(e)})
            except (FileNotFoundError, OSError, ValueError) as e:
                return await _reply(send, 404, {"error": str(e)})
            await send({"type": "http.response.start", "status": 200, "headers": [(b"content-type", b"application/octet-stream"), (b"content-length", str(f.stat().st_size).encode())]})
            with open(f, "rb") as fh:
                while chunk := fh.read(1 << 20):
                    await send({"type": "http.response.body", "body": chunk, "more_body": True})
            return await send({"type": "http.response.body", "body": b""})
        if path == "/geomcp" and method == "POST":
            body, more = b"", True
            while more:
                m = await receive()
                body += m.get("body", b"")
                more = m.get("more_body", False)
            no = self.guard.refuse(body)
            if no:
                return await _reply(send, 200, {"jsonrpc": "2.0", "id": no[0], "error": {"code": 2003, "message": no[1]}})
            sent = False

            async def replay():
                nonlocal sent
                if not sent:
                    sent = True
                    return {"type": "http.request", "body": body, "more_body": False}
                return await receive()

            return await self.app(scope, replay, send)
        await self.app(scope, receive, send)


class GeoHarness:
    def __init__(self, url: str, workspace: str, token: str):
        self.url, self.workspace, self.token = url.rstrip("/"), workspace, token

    def call(self, method: str, path: str, body: dict | None = None, timeout: float = 30):
        req = urllib.request.Request(f"{self.url}/api/workspaces/{self.workspace}/{path}", method=method,
                                     data=json.dumps(body or {}).encode() if body is not None else None,
                                     headers={"content-type": "application/json", "authorization": f"Bearer {self.token}"})
        with urllib.request.urlopen(req, timeout=timeout) as r:
            data = r.read()
            return json.loads(data) if r.headers.get_content_type() == "application/json" else data


def reachable_host() -> str:
    """The address GeoHarness can reach this computer at: GH_LOCAL_HOST, else the outbound interface's address."""
    if os.environ.get("GH_LOCAL_HOST"):
        return os.environ["GH_LOCAL_HOST"]
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        s.connect(("100.100.100.100", 80))  # no packet is sent; picks the interface (Tailscale if present)
        return s.getsockname()[0]
    except OSError:
        return "127.0.0.1"
    finally:
        s.close()


def serve(folder: Path, *, url: str | None, workspace: str | None, token: str | None, port: int, host: str, compute: bool = True) -> None:
    import uvicorn

    folder = folder.expanduser().resolve()
    conf_file = folder / ".geonexus" / "geoharness.json"
    conf = json.loads(conf_file.read_text()) if conf_file.exists() else {}
    url, workspace, token = url or conf.get("url"), workspace or conf.get("workspace"), token or conf.get("token")
    # The workspace in GeoHarness names the node (local-<workspace id>); a folder moved to another workspace follows it.
    meta = init(folder, node_id=f"local-{workspace[3:]}" if workspace else conf.get("node_id"))
    if url and workspace and token:
        _private(conf_file, json.dumps({"url": url, "workspace": workspace, "token": token, "node_id": meta["node_id"]}, indent=2))
    key = node_key(folder)
    public = os.environ.get("GH_LOCAL_ENDPOINT") or f"http://{reachable_host() if host == '0.0.0.0' else host}:{port}"
    state = {"revision": int(meta.get("revision", 0)) + 1, "fp": fingerprint(folder)}

    from geonode.inplace import InPlace

    inplace = InPlace(folder, meta["node_id"])

    def build() -> FactoryNode:
        inv = inventory(folder, public, state["revision"])
        write_node_folder(folder, inv)
        node = FactoryNode(inv, api_key=key)
        inplace.bind(node, operators=compute)
        log.info("inventory r%d: %d files from data/, %d operators%s", inv.revision, len(inv.resources), len(inplace.skills), f" ({inplace.problem})" if inplace.problem else "")
        return node

    app = SwapApp(build().create_app(), guard=inplace, key=key)
    server = uvicorn.Server(uvicorn.Config(app, host=host, port=port, log_level="warning"))
    threading.Thread(target=server.run, daemon=True).start()
    for _ in range(100):
        if server.started:
            break
        time.sleep(0.1)
    log.info("local node %s on %s (data: %s)", meta["node_id"], public, folder / "data")

    gh = GeoHarness(url, workspace, token) if url and workspace and token else None
    if not gh:
        log.warning("not connected: pass --geoharness, --workspace and --token once (from GeoHarness → Projects → Workspace)")
    connected, wait = False, 2.0
    while True:
        fp = fingerprint(folder)
        if fp != state["fp"]:
            state["fp"] = fp
            state["revision"] += 1
            try:
                app.app = build().create_app()
            except Exception as e:  # a bad file must not stop the node: the previous inventory stays served
                log.error("data changed but the inventory could not be rebuilt (%s); still serving r%d", e, state["revision"] - 1)
                state["revision"] -= 1
        if gh:
            try:
                if not connected:
                    r = gh.call("POST", "connect", {"endpoint": public, "node_id": meta["node_id"], "key": key, "revision": state["revision"],
                                                    "folder": str(folder), "host": socket.gethostname(), "layout": LAYOUT,
                                                    "skills": ["ws.profile", *inplace.skills]}, timeout=120)
                    if isinstance(r.get("policy"), dict):
                        inplace.policy = r["policy"]
                    connected, wait = True, 2.0
                    log.info("connected to %s as %s: %s", gh.url, workspace, r.get("message", "ok"))
                r = gh.call("POST", "heartbeat", {"revision": state["revision"], "skills": ["ws.profile", *inplace.skills]})
                # How each file may move is set by its owner in GeoHarness; a file it does not name stays.
                if isinstance(r.get("policy"), dict):
                    inplace.policy = r["policy"]
                for item in r.get("pull", []):
                    sync(gh, folder, item)
                time.sleep(float(r.get("heartbeat_s", 20)))
                continue
            except urllib.error.HTTPError as e:
                detail = e.read().decode(errors="replace")[:300]
                if e.code in (401, 403, 404):
                    log.error("GeoHarness refused this workspace (%s %s): create a new token in GeoHarness and pass --token", e.code, detail)
                    gh, connected = None, False
                else:
                    log.warning("GeoHarness answered %s (%s); retrying", e.code, detail)
                    connected = e.code != 409 and connected
            except (urllib.error.URLError, OSError, TimeoutError) as e:
                if connected:
                    log.warning("lost GeoHarness (%s); reconnecting", e)
                connected = False
            time.sleep(wait)
            wait = min(wait * 2, 60)
        else:
            time.sleep(5)


def sync(gh: GeoHarness, folder: Path, item: dict) -> None:
    """Copy a file GeoHarness made for this workspace (a report, a manifest, a published card) into the folder."""
    rel = Path(item["path"])
    if rel.is_absolute() or ".." in rel.parts or rel.parts[0] not in ("tasks", "reports", "cards"):
        log.warning("refused to write %s outside tasks/, reports/ and cards/", rel)
        return
    data = gh.call("GET", f"file?path={urllib.parse.quote(str(rel))}", None, timeout=120)
    dest = folder / rel
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_text(data["content"] if isinstance(data, dict) and "content" in data else json.dumps(data, indent=2, ensure_ascii=False), encoding="utf-8")
    gh.call("POST", "heartbeat", {"synced": [item["path"]]})
    log.info("synced %s", rel)


def main(argv: list[str] | None = None) -> int:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    p = argparse.ArgumentParser(prog="local.py", description=__doc__.split("\n\n")[0])
    sub = p.add_subparsers(dest="cmd", required=True)
    for name in ("init", "scan", "serve"):
        c = sub.add_parser(name)
        c.add_argument("folder", type=Path)
        if name == "init":
            c.add_argument("--node-id")
            c.add_argument("--name")
        if name == "serve":
            c.add_argument("--geoharness", help="GeoHarness API URL, e.g. http://100.83.183.86:8787")
            c.add_argument("--workspace", help="workspace id (ws_…)")
            c.add_argument("--token", help="connect token shown once by GeoHarness")
            c.add_argument("--port", type=int, default=int(os.environ.get("GH_LOCAL_PORT", 8871)))
            c.add_argument("--host", default=os.environ.get("GH_LOCAL_BIND", "0.0.0.0"))
            c.add_argument("--no-compute", action="store_true", help="serve the files only: no operators run on this computer (files that stay cannot be computed on)")
    a = p.parse_args(argv)
    if a.cmd == "init":
        print(json.dumps(init(a.folder, node_id=a.node_id, name=a.name), indent=2, ensure_ascii=False))
    elif a.cmd == "scan":
        folder = a.folder.expanduser().resolve()
        init(folder)
        inv = inventory(folder, "http://127.0.0.1:8871", 1)
        write_node_folder(folder, inv)
        gaps = json.loads((folder / "node" / "readiness-gaps.json").read_text())
        print(json.dumps({"resources": len(inv.resources), "gaps": gaps}, indent=2, ensure_ascii=False))
    else:
        serve(a.folder, url=a.geoharness, workspace=a.workspace, token=a.token, port=a.port, host=a.host, compute=not a.no_compute)
    return 0


if __name__ == "__main__":
    sys.exit(main())
