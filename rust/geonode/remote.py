"""A second compute node, for federation: on another host, or isolated on this one (GEONODE_ISOLATED=1).

    GH_NODE_HOST=100.x.y.z GH_REGISTRY_URL=http://<registry>:8790 python -m geonode.remote
    GEONODE_ISOLATED=1 GH_REMOTE_WORKDIR=/tmp/node2 python -m geonode.remote     # same host, no shared files

It serves the same operator skills as gh-compute-01 under its own name (GH_REMOTE_NAME, default gh-compute-02),
keeps its files in its own folder, reads inputs from the URLs the caller sends, and registers with the registry.
GeoHarness sends a node's work to it with GH_NODE_ROUTE=gh-compute-01=gh-compute-02 (or =http://host:port when the
node is not in the registry; onboarding it under GeoNodes & settings lists it).
"""

from __future__ import annotations

import logging
import os
import signal
import threading
from pathlib import Path

from .main import HOST, compute_node, serve


def main() -> None:
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(name)s %(message)s")
    name = os.environ.get("GH_REMOTE_NAME", "gh-compute-02")
    port = int(os.environ.get("GH_REMOTE_PORT", 8794))
    workdir = Path(os.environ.get("GH_REMOTE_WORKDIR", Path.home() / ".geoharness-node")).resolve()
    workdir.mkdir(parents=True, exist_ok=True)
    os.chdir(workdir)  # the node's artifact roots include its working directory: nothing of the caller's
    reg_url = os.environ.get("GH_REGISTRY_URL", f"http://{HOST}:8790")
    node = compute_node(name, port, workdir, reg_url)
    server = serve(node.create_app(), port, name)
    try:  # listed in the registry when it has the registry's write key; reachable by URL either way
        node.advertise(reg_url, endpoint=f"http://{HOST}:{port}", api_key=os.environ.get("GH_REGISTRY_KEY"))
    except Exception as e:  # noqa: BLE001
        logging.getLogger("geoharness.remote").warning("not listed in the registry (%s); route to it by URL: GH_NODE_ROUTE=gh-compute-01=http://%s:%d", e, HOST, port)
    print(f"REMOTE NODE READY {name} http://{HOST}:{port} workdir={workdir} isolated={os.environ.get('GEONODE_ISOLATED') == '1'}", flush=True)
    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    stop.wait()
    server.should_exit = True


if __name__ == "__main__":
    main()
