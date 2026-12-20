"""Skills that work when the node is not on the caller's machine, and calls that outlive one HTTP request.

Inputs: a value is ``{"path": ..., "url": ...}``. A path this host can read is used as it is; otherwise the node
downloads ``url`` (a short-lived link the caller handed out) into its own inbox, once per file.

Outputs: when the caller's run folder does not exist here (another host), the skill writes into the node's own
folder and the result says ``"stored_on_node": true``; the caller fetches the files through ``GET /artifact``.

Long calls: with ``params["_async"] = {"wait_s": n}`` the call waits up to n seconds. A call that is not done by
then returns ``{"job": {"id", "status": "running"}}`` and keeps running; ``job.status`` (long-polled) returns the
result, or raises the skill's error, when it ends. Nodes without this module ignore ``_async`` and answer as before.

``GEONODE_ISOLATED=1`` makes a node behave as if it ran on another host (it never reads paths outside its own
folder), to test federation on one machine.

GeoHarness keeps a copy of this file in the GGPG node (ggpg/portable.py); keep the two the same.
"""

from __future__ import annotations

import hashlib
import os
import re
import shutil
import threading
import time
import urllib.request
import uuid
from concurrent.futures import ThreadPoolExecutor
from concurrent.futures import TimeoutError as FutureTimeout
from pathlib import Path
from typing import Any, Callable

ISOLATED = os.environ.get("GEONODE_ISOLATED") == "1"
KEEP_S = 3600  # finished jobs are kept this long for their caller to collect
MAX_WAIT_S = 25.0  # one status call never holds the connection longer than this


class Portable:
    def __init__(self, workdir: str | Path, workers: int | None = None) -> None:
        self.workdir = Path(workdir).resolve()
        self.inbox = self.workdir / "inbox"
        self.outbox = self.workdir / "out"
        self.pool = ThreadPoolExecutor(max_workers=workers or int(os.environ.get("GEONODE_JOB_WORKERS", 4)), thread_name_prefix="job")
        self.jobs: dict[str, dict[str, Any]] = {}
        self.lock = threading.Lock()

    # ------------------------------------------------------------ data handoff
    def readable(self, path: str) -> bool:
        p = Path(path)
        if ISOLATED:
            try:
                return p.resolve().is_relative_to(self.workdir) and p.exists()
            except OSError:
                return False
        return p.exists()

    def localise(self, v: Any) -> Any:
        """A value whose file is not on this host is downloaded from its URL (once per file and version)."""
        if isinstance(v, list):
            return [self.localise(x) for x in v]
        if not isinstance(v, dict) or not isinstance(v.get("path"), str) or self.readable(v["path"]):
            return v
        url = v.get("url")
        if not url:
            raise FileNotFoundError(f"input {Path(v['path']).name} is not on this node and the caller sent no URL for it")
        suffix = "".join(Path(v["path"]).suffixes[-2:])
        key = hashlib.sha256(f"{v['path']}|{v.get('etag', '')}".encode()).hexdigest()[:24]
        dst = self.inbox / f"{key}{suffix}"
        if not dst.exists():
            self.inbox.mkdir(parents=True, exist_ok=True)
            tmp = dst.with_name(f".{dst.name}.{uuid.uuid4().hex[:6]}")
            with urllib.request.urlopen(url, timeout=600) as r, open(tmp, "wb") as f:
                shutil.copyfileobj(r, f, 1 << 20)
            tmp.replace(dst)
        out = {k: x for k, x in v.items() if k != "url"}
        out["path"] = str(dst)
        out["fetched"] = True
        return out

    def prepare(self, params: dict, context: Any) -> tuple[dict, bool]:
        p = dict(params)
        if isinstance(p.get("inputs"), dict):
            p["inputs"] = {k: self.localise(v) for k, v in p["inputs"].items()}
        remote = False
        out = p.get("out_dir")
        # The caller creates the step's folder before calling: it exists here only if we share the caller's disk.
        if isinstance(out, str) and (ISOLATED or not (Path(out).exists() or Path(out).parent.exists())):
            rid = re.sub(r"[^A-Za-z0-9_.-]", "_", str(getattr(context, "request_id", None) or uuid.uuid4().hex))
            p["out_dir"] = str(self.outbox / rid / Path(out).name)
            Path(p["out_dir"]).mkdir(parents=True, exist_ok=True)
            remote = True
        return p, remote

    # ------------------------------------------------------------ wrapping
    def wrap(self, fn: Callable[[dict, Any], dict]) -> Callable[[dict, Any], dict]:
        def run(params: dict, context: Any) -> dict:
            params = dict(params)
            opts = params.pop("_async", None)

            def work() -> dict:
                p, remote = self.prepare(params, context)
                res = fn(p, context)
                if remote and isinstance(res, dict):
                    res = {**res, "stored_on_node": True}
                return res

            if not opts:
                return work()
            self.sweep()
            jid = uuid.uuid4().hex[:16]
            fut = self.pool.submit(work)
            with self.lock:
                self.jobs[jid] = {"future": fut, "started": time.time(), "request": getattr(context, "request_id", None)}
            wait = float(opts.get("wait_s", 0)) if isinstance(opts, dict) else 0.0
            return self.collect(jid, min(wait, MAX_WAIT_S))

        run.__name__ = getattr(fn, "__name__", "skill")
        run.__doc__ = fn.__doc__
        return run

    def collect(self, jid: str, wait: float) -> dict:
        with self.lock:
            job = self.jobs.get(jid)
        if job is None:
            raise KeyError(f"unknown job {jid}: it finished more than {KEEP_S // 60} min ago, or the node restarted")
        try:
            res = job["future"].result(timeout=max(0.0, wait))
        except FutureTimeout:
            return {"outputs": {}, "checks": [], "job": {"id": jid, "status": "running", "elapsed_s": round(time.time() - job["started"], 1)}}
        job.setdefault("ended", time.time())
        return {**res, "job": {"id": jid, "status": "done", "elapsed_s": round(job["ended"] - job["started"], 1)}}

    def status(self, params: dict, context: Any) -> dict:
        """``job.status``: the result once the job ends (its error if it failed), else ``status: running``."""
        jid = str(params.get("job", ""))
        return self.collect(jid, min(float(params.get("wait_s", 10)), MAX_WAIT_S))

    def sweep(self) -> None:
        now = time.time()
        with self.lock:
            for k in [k for k, j in self.jobs.items() if j["future"].done() and now - j.setdefault("ended", now) > KEEP_S]:
                del self.jobs[k]

    def register(self, node: Any, *, status_skill: bool = True) -> None:
        """Add ``job.status`` to a node (call once, after its skills are registered through ``wrap``)."""
        if status_skill:
            node.register_skill("job.status", self.status, description="Result of a long call started with _async (long-polled; GeoHarness).", input_schema={"required": ["job"]})
