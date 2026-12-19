#!/usr/bin/env python3
"""Inspect and crop a raster for GeoHarness's local adapter.

The local adapter keeps uploads and published results on GeoHarness itself. This
helper is its raster side: it reads the CRS, extent and pixel geometry with
rasterio, and for a step read it writes the requested area as a GeoTIFF under the
run folder. It never guesses a CRS: a raster without one is refused, because a
silently assumed CRS would put the values in the wrong place.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

import rasterio
from rasterio.warp import transform_bounds
from rasterio.windows import from_bounds


def _number(value):
    if value is None:
        return None
    try:
        return float(value)
    except (TypeError, ValueError):
        return str(value)


def _resolution(ds):
    x, y = ds.res
    try:
        unit = ds.crs.linear_units if ds.crs and ds.crs.is_projected else "degree"
    except Exception:
        unit = "unknown"
    return {"value": max(abs(x), abs(y)), "unit": unit, "x": abs(x), "y": abs(y)}


def _summary(info: dict) -> str:
    return (
        f"{info.get('driver', 'raster')} {info['width']}×{info['height']}, "
        f"{info['bands']} band{'s' if info['bands'] != 1 else ''} {info['dtype']}, "
        f"{info['crs']}, bbox {', '.join(f'{v:.3f}' for v in info['bbox'])}"
    )


def inspect_raster(src: Path) -> dict:
    with rasterio.open(src) as ds:
        if ds.crs is None:
            raise ValueError(f"{src.name} has no CRS; georeference it before uploading")
        bbox = list(transform_bounds(ds.crs, "EPSG:4326", *ds.bounds, densify_pts=21))
        if not all(abs(v) != float("inf") for v in bbox):
            raise ValueError(f"{src.name}: its extent cannot be expressed in WGS84")
        info = {
            "driver": ds.driver,
            "width": ds.width,
            "height": ds.height,
            "bands": ds.count,
            "dtype": ds.dtypes[0] if ds.dtypes else "",
            "crs": ds.crs.to_string(),
            "bounds": [float(v) for v in ds.bounds],
            "bbox": [float(v) for v in bbox],
            "resolution": _resolution(ds),
            "nodata": _number(ds.nodata),
            "transform": [float(v) for v in ds.transform[:6]],
        }
    info["summary"] = _summary(info)
    return info


def read_raster(src: Path, out: Path, bbox: list[float] | None) -> dict:
    with rasterio.open(src) as ds:
        if ds.crs is None:
            raise ValueError(f"{src.name} has no CRS; georeference it before reading")
        if ds.width <= 0 or ds.height <= 0:
            raise ValueError(f"{src.name} has no pixels")
        window = None
        if bbox is not None:
            w, s, e, n = bbox
            if e < w or n < s:
                raise ValueError("the request area is empty")
            src_bbox = transform_bounds("EPSG:4326", ds.crs, w, s, e, n, densify_pts=21)
            try:
                window = from_bounds(*src_bbox, transform=ds.transform)
            except Exception as exc:
                raise ValueError(f"cannot crop {src.name} to the request area: {exc}") from exc
            window = window.intersection(rasterio.windows.Window(0, 0, ds.width, ds.height))
            if window.width <= 0 or window.height <= 0:
                raise ValueError(f"{src.name} does not cover the request area")
            # Snap to whole pixels so the output keeps a valid geotransform.
            window = rasterio.windows.Window(
                col_off=round(window.col_off),
                row_off=round(window.row_off),
                width=max(1, round(window.width)),
                height=max(1, round(window.height)),
            ).intersection(rasterio.windows.Window(0, 0, ds.width, ds.height))
        profile = ds.profile.copy()
        profile.update(
            driver="GTiff",
            width=int(window.width) if window is not None else ds.width,
            height=int(window.height) if window is not None else ds.height,
            count=ds.count,
            dtype=ds.dtypes[0],
        )
        if window is not None:
            profile.update(transform=ds.window_transform(window))
        out.parent.mkdir(parents=True, exist_ok=True)
        data = ds.read(window=window) if window is not None else ds.read()
        with rasterio.open(out, "w", **profile) as dst:
            dst.write(data)
    info = inspect_raster(out)
    info["source"] = str(src)
    info["path"] = str(out)
    return info


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="command", required=True)
    p = sub.add_parser("inspect")
    p.add_argument("src")
    p = sub.add_parser("read")
    p.add_argument("src")
    p.add_argument("out")
    p.add_argument("--bbox", default=None, help="JSON [w,s,e,n] in WGS84")
    args = parser.parse_args()
    try:
        if args.command == "inspect":
            result = inspect_raster(Path(args.src))
        else:
            bbox = json.loads(args.bbox) if args.bbox else None
            if bbox is not None and (not isinstance(bbox, list) or len(bbox) != 4):
                raise ValueError("bbox must be [w, s, e, n]")
            result = read_raster(Path(args.src), Path(args.out), bbox)
    except Exception as exc:  # a single line on stderr is what the Rust side shows
        print(f"raster: {exc}", file=sys.stderr)
        return 1
    print(json.dumps(result, ensure_ascii=False))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
