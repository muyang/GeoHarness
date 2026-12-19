"""Self-test of the raster analysis operators (geonode/analysis.py) on a made-up scene with known answers.

    .venv/bin/python scripts/analysis-selftest.py        (npm run test:py)

The scene is 240 × 240 cells around 30.5°N 114.3°E: water in the west third, forest in the middle, a town in the east,
each with the reflectance such surfaces have, plus noise. Every operator is run as a GeoNode would run it and its
answer is compared with what the scene was built to hold.
"""
from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

import numpy as np
import rasterio
from rasterio.transform import from_origin

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path.cwd()))
from geonode import skills as K  # noqa: E402
from geonode import analysis as A  # noqa: E402

N = 240
TR = from_origin(114.0, 30.8, 0.0025, 0.0025)  # 0.6° × 0.6°
PROF = dict(driver="GTiff", height=N, width=N, crs="EPSG:4326", transform=TR, compress="deflate")
RNG = np.random.default_rng(7)
# blue, green, red, nir, swir16, swir22
SPECTRA = {"water": [0.06, 0.07, 0.05, 0.03, 0.015, 0.01], "forest": [0.03, 0.06, 0.04, 0.38, 0.17, 0.08], "town": [0.13, 0.15, 0.17, 0.22, 0.26, 0.22],
           "burned": [0.04, 0.05, 0.06, 0.12, 0.24, 0.26], "cleared": [0.10, 0.12, 0.16, 0.24, 0.30, 0.26]}
passed = failed = 0


def check(name: str, ok: bool, detail: str = "") -> None:
    global passed, failed
    passed, failed = passed + bool(ok), failed + (not ok)
    print(f"  {'ok  ' if ok else 'FAIL'}  {name}{' — ' + detail if detail else ''}")


def scene(tmp: Path, name: str, burn: bool = False, grow_water: bool = False, clear: bool = False) -> tuple[str, np.ndarray]:
    """A reflectance raster and the surface of every cell (0 water, 1 forest, 2 town, 3 burned, 4 cleared)."""
    kind = np.ones((N, N), dtype="int64")
    kind[:, : N // 3 + (20 if grow_water else 0)] = 0
    kind[:, 2 * N // 3:] = 2
    if burn:
        kind[60:120, 100:140] = 3
    if clear:
        kind[150:210, 90:150] = 4
    keys = list(SPECTRA)
    x = np.stack([np.choose(kind, [SPECTRA[k][b] for k in keys]) for b in range(6)]).astype("float32")
    x *= 1 + RNG.normal(0, 0.06, x.shape).astype("float32")
    x[:, :4, :] = np.nan  # a strip without data
    path = tmp / f"{name}.tif"
    with rasterio.open(path, "w", count=6, dtype="float32", nodata=float("nan"), **PROF) as d:
        d.write(x)
        for i, b in enumerate(A.BANDS, start=1):
            d.set_band_description(i, b)
        d.update_tags(value_kind="continuous", unit="reflectance")
    return str(path), kind


def single(tmp: Path, name: str, a: np.ndarray, band: str = "", nodata=float("nan"), **tags) -> str:
    path = tmp / f"{name}.tif"
    with rasterio.open(path, "w", count=1, dtype=a.dtype.name, nodata=nodata, **PROF) as d:
        d.write(a, 1)
        if band:
            d.set_band_description(1, band)
        d.update_tags(**{k: str(v) for k, v in tags.items()})
    return str(path)


def index(tmp: Path, refl: str, name: str, a: str, b: str) -> str:
    with rasterio.open(refl) as s:
        x = {n: s.read(i + 1) for i, n in enumerate(A.BANDS)}
    return single(tmp, name, A._nd(x[a], x[b]), band=name.split("-")[0], value_kind="continuous", unit="index")


def run(skill: str, tmp: Path, inputs: dict, **params) -> dict:
    out = tmp / f"out-{skill}-{len(list(tmp.glob('out-*')))}"
    return K.SKILLS[skill]({"inputs": {k: {"path": v} for k, v in inputs.items()}, "params": params, "out_dir": str(out), "bbox": [114.0, 30.2, 114.6, 30.8]}, None)


def checks_ok(r: dict) -> bool:
    return all(c["ok"] for c in r["checks"])


def main() -> int:
    with tempfile.TemporaryDirectory() as t:
        tmp = Path(t)
        refl, kind = scene(tmp, "before")
        refl2, kind2 = scene(tmp, "after", burn=True, grow_water=True, clear=True)
        known = np.ones((N, N), dtype=bool)
        known[:4, :] = False
        cell = A._cell_km2(PROF)
        km2 = lambda m: float((m * cell).sum())  # noqa: E731
        zones = tmp / "zones.geojson"
        zones.write_text(json.dumps({"type": "FeatureCollection", "features": [
            {"type": "Feature", "properties": {"id": "W", "name": "West"}, "geometry": {"type": "Polygon", "coordinates": [[[114.0, 30.2], [114.3, 30.2], [114.3, 30.8], [114.0, 30.8], [114.0, 30.2]]]}},
            {"type": "Feature", "properties": {"id": "E", "name": "East"}, "geometry": {"type": "Polygon", "coordinates": [[[114.3, 30.2], [114.6, 30.2], [114.6, 30.8], [114.3, 30.8], [114.3, 30.2]]]}}]}))

        print("extraction")
        mndwi = index(tmp, refl, "mndwi-before", "green", "swir16")
        r = run("raster-threshold", tmp, {"values": mndwi}, method="otsu", threshold=0, keep="above", min_threshold=-0.3, max_threshold=0.4, label="water")
        with rasterio.open(r["outputs"]["mask"]["path"]) as s:
            m = s.read(1)
        truth = (kind == 0) & known
        check("water by Otsu on MNDWI matches the scene", (m == 1).sum() == truth.sum() and (m[~known] == 255).all(), f"{(m == 1).sum()} cells, truth {truth.sum()}; {r['outputs']['mask']['summary']}")
        check("the threshold and how it was chosen are stated", any(c["name"] == "threshold.stated" and "Otsu" in c["detail"] for c in r["checks"]) and checks_ok(r))
        land_only = single(tmp, "mndwi-land", np.where(kind == 0, np.float32(-0.4), np.float32(-0.45)) + RNG.normal(0, 0.01, (N, N)).astype("float32"), band="mndwi")
        r1 = run("raster-threshold", tmp, {"values": land_only}, method="otsu", threshold=0, min_threshold=-0.3, max_threshold=0.4, label="water")
        with rasterio.open(r1["outputs"]["mask"]["path"]) as s:
            check("a scene without water is not split in two by Otsu", int((s.read(1) == 1).sum()) == 0 and any(c["name"] == "warning:threshold.fallback" for c in r1["checks"]), next((c["detail"] for c in r1["checks"] if "fallback" in c["name"]), ""))
        rs = run("mask-share", tmp, {"mask": r["outputs"]["mask"]["path"], "zones": str(zones)}, label="water share")
        rows = {f["properties"]["id"]: f["properties"] for f in json.loads(Path(rs["outputs"]["table"]["path"]).read_text())["features"]}
        check("water share by zone: two thirds of the west, none of the east", abs(rows["W"]["value"] - 2 / 3) < 0.01 and rows["E"]["value"] == 0 and checks_ok(rs), f"W {rows['W']['value']}, E {rows['E']['value']}")
        check("…and its area in km² is the area of those cells", abs(rows["W"]["area_km2"] - km2(truth)) / km2(truth) < 0.01, f"{rows['W']['area_km2']} vs {km2(truth):.2f} km²")
        rb = run("builtup-mask", tmp, {"reflectance": refl})
        with rasterio.open(rb["outputs"]["mask"]["path"]) as s:
            b = s.read(1)
        town = (kind == 2) & known
        hit = ((b == 1) & town).sum() / town.sum()
        false = ((b == 1) & ~town).sum() / max(1, (b == 1).sum())
        check("built-up from reflectance finds the town and not the forest or the water", hit > 0.97 and false < 0.02, f"{hit:.1%} of the town found, {false:.1%} of the built-up cells are elsewhere")

        print("change")
        mndwi2 = index(tmp, refl2, "mndwi-after", "green", "swir16")
        w2 = run("raster-threshold", tmp, {"values": mndwi2}, method="otsu", threshold=0, min_threshold=-0.3, max_threshold=0.4, label="water")
        rc = run("raster-change", tmp, {"before": r["outputs"]["mask"]["path"], "after": w2["outputs"]["mask"]["path"]}, mode="mask", label="water")
        with rasterio.open(rc["outputs"]["change"]["path"]) as s:
            c = s.read(1)
        gained = (kind2 == 0) & (kind != 0) & known
        check("two water masks: what was gained is the strip the lake grew by", (c == 3).sum() == gained.sum() and (c == 1).sum() == 0 and checks_ok(rc), rc["outputs"]["change"]["summary"])
        ndvi0, ndvi1 = index(tmp, refl, "ndvi-before", "nir", "red"), index(tmp, refl2, "ndvi-after", "nir", "red")
        rd = run("raster-change", tmp, {"before": ndvi0, "after": ndvi1}, mode="difference", label="NDVI")
        with rasterio.open(rd["outputs"]["change"]["path"]) as s:
            c = s.read(1)
        lost = ((kind2 == 3) | (kind2 == 4) | gained) & known
        found = ((c == 1) & lost).sum() / lost.sum()
        extra = ((c == 1) & ~lost).sum() / max(1, (c == 1).sum())
        check("NDVI difference: the burned, cleared and flooded forest is where NDVI decreased", found > 0.97 and extra < 0.03, f"{found:.1%} found, {extra:.1%} elsewhere; {rd['outputs']['change']['summary']}")
        nbr0, nbr1 = index(tmp, refl, "nbr-before", "nir", "swir22"), index(tmp, refl2, "nbr-after", "nir", "swir22")
        rf = run("raster-change", tmp, {"before": nbr0, "after": nbr1}, mode="dnbr")
        with rasterio.open(rf["outputs"]["mask"]["path"]) as s:
            bm = s.read(1)
        with rasterio.open(rf["outputs"]["change"]["path"]) as s:
            sev = s.read(1)
        burned = (kind2 == 3) & known
        check("dNBR: the burned patch is burned, at high or moderate-high severity", ((bm == 1) & burned).sum() / burned.sum() > 0.97 and np.isin(sev[burned], [6, 7]).mean() > 0.9, rf["outputs"]["mask"]["summary"])
        check("…and the unchanged forest and town are not", ((bm == 1) & (kind2 == kind) & known).sum() / ((kind2 == kind) & known).sum() < 0.01)
        # Dark water: two reflectances near zero, whose ratio swings at random from one image to the next.
        sea = (kind == 0) | (kind2 == 0)

        def with_sea(src: str, name: str) -> str:
            with rasterio.open(src) as s0:
                x, prof = s0.read(), s0.profile
            for b in (3, 5):  # nir, swir22
                x[b][sea] = RNG.uniform(0.001, 0.02, int(sea.sum())).astype("float32")
            path = tmp / f"{name}.tif"
            with rasterio.open(path, "w", **prof) as d:
                d.write(x)
                for i, b in enumerate(A.BANDS, start=1):
                    d.set_band_description(i, b)
            return str(path)
        sea0, sea1 = with_sea(refl, "sea-before"), with_sea(refl2, "sea-after")
        rn = run("raster-change", tmp, {"before": index(tmp, sea0, "nbr-sea0", "nir", "swir22"), "after": index(tmp, sea1, "nbr-sea1", "nir", "swir22")}, mode="dnbr")
        with rasterio.open(rn["outputs"]["mask"]["path"]) as s:
            wrong = float(((s.read(1) == 1) & sea & known).sum() / (sea & known).sum())
        ri = run("raster-change", tmp, {"before": sea0, "after": sea1}, mode="dnbr")
        with rasterio.open(ri["outputs"]["mask"]["path"]) as s:
            bi = s.read(1)
        said = next((c for c in ri["checks"] if c["name"] == "water.excluded"), None)
        check("dNBR from the two images: water is left out, where the ratio alone reads much of it as burned",
              wrong > 0.1 and int(((bi == 1) & sea).sum()) == 0 and ((bi == 1) & burned).sum() / burned.sum() > 0.97 and said is not None
              and all(c["ok"] for c in ri["checks"] if c["name"] == "valid.cells"),  # water left out is not "no data"
              f"from NBR rasters {wrong:.0%} of the water reads as burned; from the images {int(((bi == 1) & sea).sum())} cells; patch found {((bi == 1) & burned).sum() / burned.sum():.1%}; {said['detail'][:50] if said else 'no water.excluded check'}")

        print("classification")
        rk = run("kmeans-classify", tmp, {"reflectance": refl}, classes=3)
        with rasterio.open(rk["outputs"]["classes"]["path"]) as s:
            kc = s.read(1)
        purity = sum(np.bincount(kc[(kind == v) & known]).max() for v in (0, 1, 2)) / known.sum()
        tb = rk["outputs"]["classes"]["table"]
        names = [r[tb["columns"].index("suggested")] for r in tb["rows"]]
        check("k-means with 3 classes separates water, forest and town", purity > 0.99 and checks_ok(rk), f"purity {purity:.1%}; suggested names: {', '.join(names)}")
        check("…numbered by greenness, and named from the mean spectrum", names[0] == "water" and "vegetation" in names[-1])
        ref = np.select([kind == 0, kind == 1, kind == 2], [80, 10, 50]).astype("uint8")
        wrong = RNG.random((N, N)) < 0.05  # a reference map with 5 % of its cells wrong
        ref[wrong] = RNG.choice([80, 10, 50], size=int(wrong.sum()))
        refp = single(tmp, "reference", ref, nodata=0, value_kind="categorical")
        for method in ("mlp", "maxlik", "mindist"):
            rsup = run("supervised-classify", tmp, {"reflectance": refl, "reference": refp}, method=method)
            with rasterio.open(rsup["outputs"]["classes"]["path"]) as s:
                sc = s.read(1)
            truth_codes = np.select([kind == 0, kind == 1, kind == 2], [80, 10, 50])
            acc = float((sc[known] == truth_codes[known]).mean())
            said = next(c for c in rsup["checks"] if c["name"] == "agreement.overall")
            check(f"supervised ({method}): the scene is classified right although 5 % of the reference is wrong", acc > 0.99 and said["ok"], f"true accuracy {acc:.1%}; {said['detail'][:90]}")
        acc_file = json.loads((Path(rsup["outputs"]["classes"]["path"]).parent / "accuracy.json").read_text())
        check("…the stated agreement is about the reference, not the truth (≈ 97 %, below the true accuracy)", 0.93 < acc_file["overall_agreement"] < 0.99, f"agreement {acc_file['overall_agreement']:.3f}, κ {acc_file['kappa']:.3f}")

        lone = np.ones((9, 9), dtype="int64")
        lone[4, 4], lone[0:3, 0:3] = 2, 2
        sm = A._majority(lone, [1, 2])
        check("the majority filter removes a stray cell and keeps a block", sm[4, 4] == 1 and sm[1, 1] == 2)
        # Crops and woods look alike in summer; in winter the fields are bare. One season cannot tell them apart, two can.
        kind4 = np.ones((N, N), dtype="int64")
        kind4[:, : N // 4], kind4[:, N // 2: 3 * N // 4], kind4[:, 3 * N // 4:] = 0, 2, 3  # water | forest | crop | town
        def picture(name: str, keys: list[str]) -> str:
            x = np.stack([np.choose(kind4, [SPECTRA[k][b] for k in keys]) for b in range(6)]).astype("float32")
            x *= 1 + RNG.normal(0, 0.06, x.shape).astype("float32")
            path = tmp / f"{name}.tif"
            with rasterio.open(path, "w", count=6, dtype="float32", nodata=float("nan"), **PROF) as d:
                d.write(x)
                for i, b in enumerate(A.BANDS, start=1):
                    d.set_band_description(i, b)
            return str(path)
        summer, winter = picture("summer", ["water", "forest", "forest", "town"]), picture("winter", ["water", "forest", "cleared", "town"])
        ref4 = single(tmp, "reference4", np.select([kind4 == 0, kind4 == 1, kind4 == 2, kind4 == 3], [80, 10, 40, 50]).astype("uint8"), nodata=0, value_kind="categorical")
        truth4 = np.select([kind4 == 0, kind4 == 1, kind4 == 2, kind4 == 3], [80, 10, 40, 50])
        green = (kind4 == 1) | (kind4 == 2)
        def right(res: dict) -> float:
            with rasterio.open(res["outputs"]["classes"]["path"]) as src:
                return float((src.read(1)[green] == truth4[green]).mean())
        one = run("supervised-classify", tmp, {"reflectance": summer, "reference": ref4}, min_agreement=0)
        two = run("supervised-classify", tmp, {"reflectance": summer, "reflectance_b": winter, "reference": ref4})
        shaped = [x["outputs"]["classes"]["table"] for x in (rk, two)]
        check("the per-class tables are columns and rows of cells, the shape pages and reports read",
              all(isinstance(x, dict) and set(x) == {"columns", "rows"} and x["rows"] and all(isinstance(r, list) and len(r) == len(x["columns"]) for r in x["rows"]) for x in shaped),
              f"{shaped[1]['columns']}")
        said1 = next(c for c in one["checks"] if c["name"] == "agreement.overall")
        check("one season: crops and woods that look alike are confused, and the agreement figure says so", right(one) < 0.75 and "%" in said1["detail"], f"{right(one):.1%} of crop and forest cells right; {said1['detail'][:60]}")
        strict = run("supervised-classify", tmp, {"reflectance": summer, "reference": ref4}, min_agreement=0.9)
        said = next(c for c in strict["checks"] if c["name"] == "agreement.overall")
        check("…a bar the result does not reach fails the check and says what usually helps", not said["ok"] and "second season" in said["detail"])
        check("two seasons: the winter image tells them apart", right(two) > 0.98 and checks_ok(two), f"{right(two):.1%} of crop and forest cells right")
        acc2 = json.loads((Path(two["outputs"]["classes"]["path"]).parent / "accuracy.json").read_text())
        check("…and the record says which features and seasons were used", acc2["seasons"] == 2 and "ndvi" in acc2["features"] and acc2["priors"] == "reference")

        print("exposure, proximity, overlay")
        pop = np.full((N, N), 10.0, dtype="float32")
        popp = single(tmp, "pop", pop, value_kind="count", unit="people")
        pts = tmp / "quakes.geojson"
        pts.write_text(json.dumps({"type": "FeatureCollection", "features": [
            {"type": "Feature", "properties": {"mag": 6.4}, "geometry": {"type": "Point", "coordinates": [114.15, 30.5]}},
            {"type": "Feature", "properties": {"mag": 4.8}, "geometry": {"type": "Point", "coordinates": [114.45, 30.5]}}]}))
        rp = run("pop-within-distance", tmp, {"population": popp, "features": str(pts), "zones": str(zones)}, distance_km=10, where="mag>=6", label="epicentres")
        rows = {f["properties"]["id"]: f["properties"] for f in json.loads(Path(rp["outputs"]["table"]["path"]).read_text())["features"]}
        # a circle of 10 km in a zone of about 28.9 km × 66.5 km
        zone_km2 = km2(np.ones((N, N))) / 2
        want = np.pi * 100 / zone_km2
        check("people within 10 km of the M ≥ 6 epicentre: the circle's share of the west, nobody in the east", abs(rows["W"]["value"] - want) < 0.01 and rows["E"]["value"] == 0 and checks_ok(rp), f"W {rows['W']['value']} (circle/zone = {want:.4f}), E {rows['E']['value']}")
        rz = run("zone-distance", tmp, {"features": str(pts), "zones": str(zones)}, label="epicentres")
        rows = {f["properties"]["id"]: f["properties"] for f in json.loads(Path(rz["outputs"]["table"]["path"]).read_text())["features"]}
        check("mean distance to the nearest epicentre is the same for two zones built alike", abs(rows["W"]["value"] - rows["E"]["value"]) < 0.5 and 12 < rows["W"]["value"] < 22, f"W {rows['W']['value']} km, E {rows['E']['value']} km")
        yy, xx = np.mgrid[0:N, 0:N].astype("float32")
        c1, c2 = single(tmp, "sun", xx / N), single(tmp, "slope", yy / N * 30)
        w, cr = A.ahp_weights("1,3;1/3,1")
        check("AHP: a 2 × 2 comparison of 3 to 1 gives weights 0.75 and 0.25, fully consistent", abs(w[0] - 0.75) < 1e-6 and abs(cr) < 1e-9)
        w3, cr3 = A.ahp_weights("1,3,5;1/3,1,2;1/5,1/2,1")
        check("AHP: Saaty's 3 × 3 example is consistent (CR < 0.1)", abs(sum(w3) - 1) < 1e-9 and w3[0] > w3[1] > w3[2] and 0 <= cr3 < 0.1, f"weights {[round(v, 3) for v in w3]}, CR {cr3:.3f}")
        ro = run("weighted-overlay", tmp, {"c1": c1, "c2": c2}, directions="high,low", pairwise="1,3;1/3,1", labels="sun|slope", top_share=0.1)
        with rasterio.open(ro["outputs"]["suitability"]["path"]) as s:
            sc = s.read(1)
        check("overlay: the best cell is the sunniest and flattest corner, the worst the opposite one", sc[0, N - 1] > 0.97 and sc[N - 1, 0] < 0.03 and checks_ok(ro), f"best {sc[0, N - 1]:.2f}, worst {sc[N - 1, 0]:.2f}; {ro['outputs']['best']['summary']}")
        with rasterio.open(ro["outputs"]["best"]["path"]) as s:
            check("…and the most suitable tenth is a tenth of the cells", abs((s.read(1) == 1).mean() - 0.1) < 0.005)
        bad = run("weighted-overlay", tmp, {"c1": c1, "c2": c2, "c3": c1}, pairwise="1,9,1/9;1/9,1,9;9,1/9,1")
        check("overlay: contradictory comparisons are reported, not hidden", any(c["name"] == "ahp.consistent" and not c["ok"] for c in bad["checks"]))
    print(f"\n{passed} passed, {failed} failed")
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
