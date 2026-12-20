"""Sources GeoHarness adds for the ENSO crop-risk case (``/Users/mu/repos/nino``).

    .venv/bin/python -m geonode.nino            # → data/sources/nino/regions.geojson + manifest.json

The case's own GeoNode (``nino-crop-risk``, ``revision/geonode`` in the case
folder) serves every table, operator and model. The one thing it does not serve
is the geometry of its 18 study regions: those boxes live only in the study code
(``revision/code/f2_step2_exposure.py``, ``REGIONS``). This module reads them
from that file with ``ast`` (no import, nothing executed) and writes them as
polygons for gh-data-01, so exposure tables can be mapped.
"""

from __future__ import annotations

import ast
import hashlib
import json
import os
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
NINO_DIR = Path(os.environ.get("NINO_DIR", "/Users/mu/repos/nino"))
CODE = NINO_DIR / "revision" / "code" / "f2_step2_exposure.py"
OUT = ROOT / "data" / "sources" / "nino"


def regions_from_code(path: Path) -> list[tuple[str, float, float, float, float]]:
    tree = ast.parse(path.read_text())
    for node in ast.walk(tree):
        if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id == "REGIONS" for t in node.targets):
            return [tuple(ast.literal_eval(e)) for e in node.value.elts]  # type: ignore[misc]
    raise ValueError(f"REGIONS not found in {path}")


def lon180(x: float) -> float:
    return x - 360 if x > 180 else x


def main() -> None:
    regions = regions_from_code(CODE)
    feats = []
    for i, (name, lat0, lat1, lon0, lon1) in enumerate(regions, 1):
        w, e = lon180(lon0), lon180(lon1)  # study grid is 0–360; West Africa (340 → 25) becomes -20 → 25
        feats.append({"type": "Feature", "properties": {"region": name, "order": i, "lat_min": lat0, "lat_max": lat1,
                                                        "lon_min": w, "lon_max": e},
                      "geometry": {"type": "Polygon", "coordinates": [[[w, lat0], [e, lat0], [e, lat1], [w, lat1], [w, lat0]]]}})
    OUT.mkdir(parents=True, exist_ok=True)
    p = OUT / "regions.geojson"
    p.write_text(json.dumps({"type": "FeatureCollection", "features": feats}))
    code_sha = hashlib.sha256(CODE.read_bytes()).hexdigest()
    manifest = {
        "area": "nino",
        "name": {"en": "ENSO crop-risk study regions", "zh-CN": "ENSO 作物风险研究区"},
        "bbox": [-180, -45, 180, 50],
        "layers": {"regions": {
            "source": f"{CODE.relative_to(NINO_DIR)} (REGIONS) in the nino case package",
            "source_sha256": code_sha,
            "method": "Region boxes as the study defines them (lat_min, lat_max, lon_min, lon_max; 0–360 converted to -180–180). Boxes overlap; the study assigns each cell to the first matching region.",
            "count": len(feats),
            "fetched_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        }},
        "files": {p.name: {"bytes": p.stat().st_size, "sha256": hashlib.sha256(p.read_bytes()).hexdigest()}},
    }
    (OUT / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False))
    print(f"{len(feats)} regions → {p}")


if __name__ == "__main__":
    main()
