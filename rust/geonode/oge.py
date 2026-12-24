"""OGE bridge: the Open Geospatial Engine (mgEarth, http://47.107.61.86) as a GeoNexus GeoNode.

OGE keeps its data and runs its operators on its own cluster, driven by Python scripts in the `oge` dialect
(``service.getCoverageCollection(...)``, ``service.getProcess("Coverage.NDVI").execute(...)``). The bridge:

* publishes OGE's public catalogue (data products, operators) as GeoHarness GeoCards (``catalog.cards``);
* serves OGE data cards lazily (``layer.get``): it checks with OGE's public scene search that the product has
  scenes in the requested bbox/period, and returns a *reference* — an OGE expression, not pixels;
* composes OGE operators the same way (``op.<Operator>``): references in, a longer expression out;
* materialises a reference (``oge.export``): signs in with the configured OGE account, runs the compiled script
  with ``computation-api/executeCode`` and downloads what OGE returns. The script is always written to the run
  folder, so it can also be pasted into OGE's development centre.

Reading the catalogue needs no account. Running needs one: OGE_USERNAME / OGE_PASSWORD, or
~/.config/geonexus/oge-account.json ({"username": …, "password": …}, mode 0600). Credentials never leave this node.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import threading
import time
from datetime import date, timedelta
from pathlib import Path
from typing import Any

import httpx

log = logging.getLogger("oge")

ROOT = Path(__file__).resolve().parent.parent
OGE_URL = os.environ.get("OGE_URL", "http://47.107.61.86").rstrip("/")
API = f"{OGE_URL}/api"
CACHE = ROOT / "data" / "cache" / "oge"
UA = "GeoHarness-OGE-bridge/1.0"
CATALOGUE_TTL = 24 * 3600
NODE = "oge"
GLOBAL = [-180.0, -90.0, 180.0, 90.0]
PROVIDER = {"id": "oge", "name": "OGE Open Geospatial Engine (mgEarth)", "node": NODE}

_lock = threading.Lock()
_token: dict[str, Any] = {}


def t(en: str, zh: str) -> dict:
    return {"en": en, "zh-CN": zh}


# ------------------------------------------------------------------ HTTP
def _client(timeout: float = 30) -> httpx.Client:
    return httpx.Client(timeout=timeout, headers={"User-Agent": UA}, follow_redirects=True)


def _ok(r: httpx.Response, what: str) -> Any:
    try:
        body = r.json()
    except ValueError:
        raise RuntimeError(f"OGE {what}: HTTP {r.status_code}, not JSON")
    if isinstance(body, dict) and "code" in body:
        if body["code"] == 40003:
            raise PermissionError(f"OGE {what}: sign-in required (40003 无效token)")
        if body["code"] != 20000:
            raise RuntimeError(f"OGE {what}: {body.get('code')} {body.get('msg')}")
        return body.get("data")
    return body


def get(path: str, **params) -> Any:
    with _client() as c:
        return _ok(c.get(API + path, params=params), path)


def post_form(path: str, data: dict, auth: bool = False) -> Any:
    with _client(60) as c:
        return _ok(c.post(API + path, files={k: (None, str(v)) for k, v in data.items()}, headers=_auth() if auth else {}), path)


# ------------------------------------------------------------------ account
def account() -> dict | None:
    u, p = os.environ.get("OGE_USERNAME"), os.environ.get("OGE_PASSWORD")
    if u and p:
        return {"username": u, "password": p, "source": "env"}
    f = Path(os.environ.get("OGE_ACCOUNT_FILE", Path.home() / ".config" / "geonexus" / "oge-account.json"))
    if f.exists():
        d = json.loads(f.read_text())
        if d.get("username") and d.get("password"):
            return {**d, "source": str(f)}
    return None


def login(force: bool = False) -> dict:
    """OAuth password grant, as the OGE portal does it; the token is kept in memory only."""
    with _lock:
        if _token and not force and time.time() < _token.get("until", 0):
            return _token
        acc = account()
        if not acc:
            raise PermissionError("no OGE account configured: set OGE_USERNAME / OGE_PASSWORD or ~/.config/geonexus/oge-account.json")
        with _client() as c:
            r = c.post(f"{API}/oauth/token", params={"scopes": "web", "client_secret": "123456", "client_id": "test", "grant_type": "password"},
                       files={"username": (None, acc["username"]), "password": (None, acc["password"])})
        if r.status_code == 401:
            raise PermissionError("OGE rejected the account (401): check the username and password")
        d = _ok(r, "sign-in")
        if not isinstance(d, dict) or not d.get("token"):
            raise PermissionError(f"OGE sign-in returned no token ({str(d)[:120]})")
        _token.clear()
        _token.update(token=d["token"], head=d.get("tokenHead") or "Bearer ", until=time.time() + 50 * 60)
        try:
            with _client() as c:
                u = _ok(c.get(f"{API}/user/get/user", headers=_auth()), "user")
            _token["uuid"] = (u or {}).get("uuid")
            _token["user"] = (u or {}).get("username") or acc["username"]
        except Exception as e:  # the uuid only labels runs in OGE's task list
            log.warning("OGE user lookup failed: %s", e)
        return _token


def _auth() -> dict:
    return {"Authorization": f"{_token['head']}{_token['token']}"} if _token.get("token") else {}


def status() -> dict:
    acc = account()
    out = {"url": OGE_URL, "account": bool(acc), "account_source": acc and acc["source"], "signed_in": False}
    if acc:
        try:
            tok = login()
            out.update(signed_in=True, user=tok.get("user"))
        except Exception as e:
            out["error"] = str(e)[:200]
    return out


# ------------------------------------------------------------------ catalogue (public)
def _leaves(nodes: list, out: list, path: tuple = ()) -> list:
    for n in nodes or []:
        if n.get("children"):
            _leaves(n["children"], out, path + (n.get("nameEn") or n.get("name"),))
        elif n.get("nodeType"):
            out.append((n, list(path)))
    return out


def catalogue(refresh: bool = False) -> tuple[dict, dict]:
    """(models, products) by id, from OGE's public catalogue; cached for a day, stale cache used if OGE is down."""
    CACHE.mkdir(parents=True, exist_ok=True)
    mf, pf = CACHE / "models.json", CACHE / "products.json"
    fresh = mf.exists() and pf.exists() and time.time() - mf.stat().st_mtime < CATALOGUE_TTL
    if fresh and not refresh:
        return json.loads(mf.read_text()), json.loads(pf.read_text())
    try:
        models, products = {}, {}
        for n, path in _leaves(get("/model/getTree"), []):
            try:
                d = get("/model/get", modelId=n["id"])
                d["_path"] = path
                models[str(n["id"])] = d
            except Exception as e:
                log.warning("OGE model %s: %s", n["id"], e)
            time.sleep(0.1)
        for n, path in _leaves(get("/data-product/getTree"), []):
            if n.get("nodeType") not in (1, 2):  # 5 = AI sample datasets: described only to signed-in users
                continue
            try:
                d = get("/data-product/get", productId=n["id"]) if n["nodeType"] == 1 else get("/data-product/get", productId=n["id"], type=1)
                if d:
                    d["_path"], d["_nodeType"] = path, n["nodeType"]
                    d.setdefault("name", n["name"])
                    products[str(n["id"])] = d
            except Exception as e:
                log.warning("OGE product %s: %s", n["id"], e)
            time.sleep(0.1)
        if models:
            mf.write_text(json.dumps(models, ensure_ascii=False))
            pf.write_text(json.dumps(products, ensure_ascii=False))
        return models, products
    except Exception as e:
        if mf.exists():
            log.warning("OGE catalogue refresh failed (%s); using the cached copy", e)
            return json.loads(mf.read_text()), json.loads(pf.read_text())
        raise


def scenes(product: str, pid: int, bbox: list[float], start: str | None, end: str | None) -> int:
    """How many scenes of a product OGE holds in a bbox/period (public search)."""
    # A one-day search misses scenes whose archived timestamp falls on the next
    # UTC day (for example LC08_L1TP_119039_20210114 is found in a
    # 2021-01-14..2021-01-15 window but not in 2021-01-14..2021-01-14).
    query_end = end or date.today().isoformat()
    if start and end and start == end:
        try:
            query_end = (date.fromisoformat(end) + timedelta(days=1)).isoformat()
        except ValueError:
            pass
    d = post_form("/data-product/getDataProductListBySpatioTemporalRange", {
        "type": 3, "productIds": pid, "minx": bbox[0], "miny": bbox[1], "maxx": bbox[2], "maxy": bbox[3],
        "startTime": f"{start or '1970-01-01'} 00:00:00", "endTime": f"{query_end} 23:59:59",
        "useCloud": "false", "pageNum": 1, "pageSize": 20,
    })
    return sum(int(r.get("imageCount") or 0) for r in (d or {}).get("records", []) if r.get("name") == product or r.get("id") == pid)


# ------------------------------------------------------------------ cards
def slug(name: str) -> str:
    s = re.sub(r"[^A-Za-z0-9]+", "-", name).strip("-").lower()
    return s or "p" + hashlib.sha1(name.encode()).hexdigest()[:8]


def _years(frame: str | None) -> dict | None:
    """'2023年1月至2024年12月' → 2023-01-01 … 2024-12-31; '2000年1月' → that month."""
    ms = re.findall(r"(\d{4})年(\d{1,2})月", frame or "")
    if not ms:
        return None
    (y0, m0), (y1, m1) = ms[0], ms[-1]
    import calendar
    return {"start": f"{y0}-{int(m0):02d}-01", "end": f"{y1}-{int(m1):02d}-{calendar.monthrange(int(y1), int(m1))[1]:02d}"}


def _mission_span(name: str) -> dict | None:
    """Archive coverage for a long-running mission.

    OGE's catalogue timeFrame for the Landsat products currently says
    2023–2024, but the archive and the scene search hold much older scenes. A
    study that reproduces a recorded 2021 scene would otherwise be rejected by
    the card contract before OGE is asked for the data.
    """
    upper = (name or "").upper()
    starts = {
        "LC08": "2013-02-11",
        "LC09": "2021-10-31",
    }
    prefix = next((p for p in starts if upper.startswith(p)), None)
    if not prefix:
        return None
    return {"start": starts[prefix], "end": date.today().isoformat()}


# Product → meaning. Unknown products stay generic (semantic "imagery.optical" / "feature.generic").
def _product_meaning(p: dict) -> dict:
    n, tag, cat = p["name"], (p.get("keyTagEn") or ""), (p.get("catalogNameEn") or "")
    if "DEM" in n or "DEM" in tag or "DEM" in cat:
        return {"semantic": "terrain.elevation", "valueKind": "continuous", "unit": "m", "concepts": ["terrain.elevation"], "reduce": "mean"}
    if "NPP" in n:
        return {"semantic": "vegetation.npp", "valueKind": "continuous", "concepts": ["vegetation.npp"], "reduce": "mean"}
    if "SDG15.3.1" in n:
        return {"semantic": "land.degradation", "valueKind": "categorical", "concepts": ["land.degradation"], "reduce": "mode"}
    if p.get("_nodeType") == 2:
        return {"semantic": "feature.generic", "concepts": ["feature.generic"]}
    if re.search(r"_L2|SR", n):
        return {"semantic": "imagery.reflectance", "valueKind": "continuous", "concepts": ["imagery.reflectance", "imagery.optical"], "reduce": "median"}
    return {"semantic": "imagery.optical", "valueKind": "continuous", "concepts": ["imagery.optical"], "reduce": "median"}


def product_card(p: dict) -> dict:
    short = slug(p["name"])
    m = _product_meaning(p)
    vector = p.get("_nodeType") == 2
    bbox = [p.get("minLon"), p.get("minLat"), p.get("maxLon"), p.get("maxLat")]
    bbox = [float(v) for v in bbox] if all(v is not None for v in bbox) else GLOBAL
    span = _years(p.get("timeFrame"))
    mission = _mission_span(p.get("name") or "")
    if mission:
        span = mission
    multi = bool(span and span["start"][:7] != span["end"][:7])
    bands = [b.get("bandNum") for b in p.get("imageProductBands") or [] if b.get("bandNum")]
    res = re.match(r"([\d.]+)\s*m", p.get("resolutionEn") or "")
    port: dict = {"name": "features" if vector else "coverage", "kind": "vector" if vector else "raster", "required": True,
                  "crs": "EPSG:4326", "semantic": m["semantic"]}
    if vector:
        port["geometry"] = "any"
    else:
        port["valueKind"] = m.get("valueKind", "continuous")
        if m.get("unit"):
            port["unit"] = m["unit"]
        if res:
            port["resolution"] = {"value": float(res.group(1)), "unit": "m"}
    if multi:
        port["temporal"] = span
    name_en = p.get("aliasEn") or p["name"]
    name_zh = p.get("alias") or p["name"]
    desc_en = (p.get("descriptionEn") or name_en).strip()
    desc_zh = (p.get("description") or name_zh).strip()
    reduce = m.get("reduce")
    how = "" if vector else (f" Scenes in the request area and period are mosaicked on OGE ({reduce})." if multi else " Tiles are mosaicked on OGE.")
    cov: dict = {"bbox": bbox, "description": t(f"{p.get('areaEn') or p.get('area') or 'See footprint'}{'; ' + p['timeFrame'] if p.get('timeFrame') else ''}",
                                                 f"{p.get('area') or '见覆盖范围'}{'；' + p['timeFrame'] if p.get('timeFrame') else ''}")}
    if span:
        cov["temporal"] = span
    # Elevation products have a vertical extent (GeoCard 1.1 spatial.vertical). OGE does not publish each product's
    # range, so these are bounds that contain the land surface (Dead Sea shore to Everest), with the vertical
    # reference of the source DEM: ASTER GDEM is orthometric on EGM96; the ALOS PALSAR 12.5 m DEM (ASF terrain-
    # corrected product) is in WGS 84 ellipsoidal heights, which differ from EGM96 by up to about ±105 m.
    if m.get("semantic") == "terrain.elevation":
        ellipsoidal = "PALSAR" in p["name"].upper() or "ALOS" in p["name"].upper()
        cov["vertical"] = ({"min": -550, "max": 8950, "unit": "m", "crs": "WGS 84 ellipsoidal height (EPSG:4979)"} if ellipsoidal
                           else {"min": -450, "max": 8850, "unit": "m", "crs": "EPSG:5773"})
    return {
        "id": f"gc:data/oge.{short}", "version": "1.0.0", "type": "data", "source": "third_party", "status": "public",
        "discoverable": {
            "name": t(f"{name_en} (OGE)", f"{name_zh}（OGE）"),
            "summary": t(desc_en[:400] + how, desc_zh[:300] + ("" if vector else "在 OGE 上镶嵌请求范围内的影像。")),
            "topics": ["oge", "remote sensing" if not vector else "vector"], "concepts": m["concepts"],
            "keywords": list(dict.fromkeys(filter(None, [p["name"], p.get("missionEn"), p.get("sensorEn"), p.get("keyTagEn"), p.get("keyTag"), "OGE", "mgEarth"]))),
            "coverage": cov, "provider": PROVIDER, "license": "OGE-terms",
        },
        "invocable": {"binding": {"protocol": "geomcp", "uri": f"geomcp://{NODE}/{short}"}, "auth": "request", "inputs": [], "params": [], "outputs": [port]},
        "composable": {"outputSemantics": m["semantic"], "crsBehavior": "preserve", "preconditions": [], "postconditions": [], **({"aggregation": reduce} if reduce in ("mean", "sum") else {})},
        "verifiable": {
            "applicability": t(f"Runs on OGE (lazy). Source {p.get('source') or 'OGE'}; level {p.get('productLevelEn') or '—'}; {p.get('resolutionEn') or ''} resolution; bands {', '.join(bands[:12]) or '—'}.",
                               f"在 OGE 上惰性执行。来源 {p.get('source') or 'OGE'}；级别 {p.get('productLevel') or '—'}；分辨率 {p.get('resolution') or ''}；波段 {', '.join(bands[:12]) or '—'}。"),
            "qualityCriteria": [{"text": t("Scenes exist in the request area/period (checked with OGE's catalogue search)", "请求范围与时段内有影像（经 OGE 目录检索确认）")}] if not vector else [],
            "referenceCases": [], "reports": [{"title": "OGE data centre", "uri": f"{OGE_URL}/dataset"}],
        },
        "evaluation": {"ratings": 0, "runs": 0},
        "extensions": {"oge/1": {"productId": p.get("id") or p.get("productId"), "product": p["name"], "vector": vector, "bands": bands,
                                 "rgb": p.get("rgbBand"), "reduce": reduce, "path": p.get("_path"), "sample": p.get("sampleCode")}},
    }


SKIP = re.compile(r"^(Geometry\.|Service\.|.*\.addStyles$|.*\.export$)")
DATA_TYPES = {"Coverage": "raster", "CoverageCollection": "raster", "FeatureCollection": "vector", "Geometry": "vector"}
OUT_MEANING = {
    "Coverage.NDVI": ("vegetation.ndvi", "continuous"), "Coverage.NDWI": ("water.ndwi", "continuous"), "Coverage.NDBI": ("builtup.ndbi", "continuous"),
    "Coverage.NDSSI": ("water.ndssi", "continuous"), "Coverage.LST": ("temperature.surface", "continuous"),
    "Coverage.normalizedDifference": ("index.normalized_difference", "continuous"),
    "Coverage.terrSlope": ("terrain.slope", "continuous"), "Coverage.terrAspect": ("terrain.aspect", "continuous"),
    "Coverage.terrHillshade": ("terrain.hillshade", "continuous"), "Coverage.terrCurvature": ("terrain.curvature", "continuous"),
    "Coverage.terrRuggedness": ("terrain.ruggedness", "continuous"), "Coverage.terrSlopelength": ("terrain.slope_length", "continuous"),
    "maskcd": ("change.detected", None),
}
TERRAIN_IN = re.compile(r"^Coverage\.terr")


def _arg_param(a: dict) -> dict:
    ty = a.get("type", "String")
    default = a.get("default")
    p: dict = {"name": a["name"], "required": str(a.get("optional")).lower() == "false",
               "description": t((a.get("descriptionEn") or a.get("aliasEn") or a["name"])[:240], (a.get("description") or a.get("alias") or a["name"])[:240])}
    if ty in ("Double", "Float"):
        p["type"] = "number"
        p["unit"] = "value"
    elif ty in ("Integer", "Long"):
        p["type"] = "int"
        p["unit"] = "value"
    elif ty == "Boolean":
        p["type"] = "boolean"
    elif isinstance(default, list) and default and all(isinstance(x, str) for x in default) and ty == "String":
        # OGE lists suggestions (e.g. band names RED / NIR); real names depend on the product (Landsat SR: SR_B4 …).
        p["type"] = "string"
        p["description"]["en"] = f"e.g. {', '.join(default)}. " + p["description"]["en"]
        p["description"]["zh-CN"] = f"例如 {', '.join(default)}。" + p["description"]["zh-CN"]
        default = default[0]
    else:
        p["type"] = "string"
    if isinstance(default, (str, int, float, bool)) and default not in ("None", "null", ""):
        if p["type"] in ("number", "int"):
            try:
                default = float(default) if p["type"] == "number" else int(float(default))
            except (TypeError, ValueError):
                default = None
        if default is not None:
            p["default"] = default
    if ty.startswith("List") or ty == "Any":
        p["description"]["en"] = f"JSON value ({ty}). " + p["description"]["en"]
    return p


def model_signature(d: dict) -> dict | None:
    try:
        dj = json.loads(d.get("definitionJson") or "{}")
    except ValueError:
        return None
    args = dj.get("args") or []
    out = dj.get("output") or {"type": dj.get("returns")}
    data_args = [a for a in args if a.get("type") in DATA_TYPES]
    if not data_args or (out.get("type") not in DATA_TYPES):
        return None
    return {"args": args, "data": data_args, "out": out}


def model_card(d: dict) -> dict | None:
    name = d["name"]
    if SKIP.match(name):
        return None
    sig = model_signature(d)
    if not sig:
        return None
    first = sig["data"][0]["name"]
    inputs = []
    for a in sig["data"]:
        kind = DATA_TYPES[a["type"]]
        port = {"name": a["name"], "kind": kind, "crs": "any", "semantic": "*", "required": True,
                "description": t((a.get("description") or a["name"])[:200], (a.get("alias") or a["name"])[:200])}
        if a["type"] == "Geometry":
            port["geometry"] = "polygon"
        if TERRAIN_IN.match(name):
            port["semantic"] = "terrain.elevation"
        inputs.append(port)
    out_kind = DATA_TYPES[sig["out"]["type"]]
    meaning = OUT_MEANING.get(name)
    out: dict = {"name": "output", "kind": out_kind, "required": True, "inherit": {"crs": first}}
    if meaning:
        out["semantic"] = meaning[0]
        if meaning[1]:
            out["valueKind"] = meaning[1]
    elif DATA_TYPES[sig["data"][0]["type"]] == out_kind:
        out["inherit"].update(semantic=first, valueKind=first)
    else:
        out["semantic"] = "feature.generic" if out_kind == "vector" else "imagery.derived"
    if out_kind == "vector":
        out["geometry"] = "any"
    short = name
    en, zh = d.get("aliasEn") or name, d.get("alias") or name
    return {
        "id": f"gc:operator/oge.{slug(name)}", "version": "1.0.0", "type": "operator", "source": "third_party", "status": "public",
        "discoverable": {
            "name": t(f"{en} · OGE", f"{zh} · OGE"),
            "summary": t((d.get("descriptionEn") or en)[:420], (d.get("description") or zh)[:300]),
            "topics": ["oge"] + [x for x in d.get("_path", [])[1:2]], "concepts": [meaning[0]] if meaning else [],
            "keywords": list(dict.fromkeys(filter(None, [name, en, zh, d.get("catalogNameEn"), d.get("catalogName"), "OGE"] + [x.get("tagEn") for x in d.get("tags") or []]))),
            "coverage": {}, "provider": PROVIDER, "license": "OGE-terms",
        },
        "invocable": {"binding": {"protocol": "geomcp", "uri": f"geomcp://{NODE}/op.{short}"}, "auth": "request", "inputs": inputs,
                      "params": [_arg_param(a) for a in sig["args"] if a.get("type") not in DATA_TYPES], "outputs": [out]},
        "composable": {"outputSemantics": meaning[0] if meaning else "imagery.derived", "crsBehavior": "preserve",
                       "preconditions": [{"check": "inputs.on_oge", "text": t("Inputs must be OGE data or OGE results (local data is not uploaded)", "输入须为 OGE 数据或 OGE 结果（不会上传本地数据）")}],
                       "postconditions": [], },
        "verifiable": {"applicability": t(f"Runs on OGE ({' / '.join(d.get('_path', []))}). Signature: {name}({', '.join(a['name'] + ': ' + a.get('type', '?') for a in sig['args'])}) → {sig['out']['type']}.",
                                          f"在 OGE 上执行（{' / '.join(d.get('_path', []))}）。签名：{name}({', '.join(a['name'] + ': ' + a.get('type', '?') for a in sig['args'])}) → {sig['out']['type']}。"),
                       "qualityCriteria": [], "referenceCases": [], "reports": [{"title": "OGE operator reference", "uri": f"{OGE_URL}/models"}]},
        "evaluation": {"ratings": 0, "runs": 0},
        "extensions": {"oge/1": {"operator": name, "modelId": d.get("id"), "args": sig["args"], "output": sig["out"], "sample": d.get("sampleCode")}},
    }


CONCEPTS = [
    {"id": "imagery.optical", "label": t("optical satellite imagery", "光学卫星影像"), "broader": [], "related": ["imagery.reflectance"], "alignment": "aligned"},
    {"id": "imagery.reflectance", "label": t("surface reflectance", "地表反射率"), "broader": ["imagery.optical"], "related": [], "alignment": "aligned"},
    {"id": "imagery.derived", "label": t("derived raster", "派生栅格"), "broader": [], "related": [], "alignment": "candidate"},
    {"id": "vegetation.ndvi", "label": t("NDVI vegetation index", "归一化植被指数 NDVI"), "broader": [], "related": ["vegetation.npp"], "alignment": "aligned"},
    {"id": "vegetation.npp", "label": t("net primary productivity", "净初级生产力"), "broader": [], "related": [], "alignment": "aligned"},
    {"id": "water.ndwi", "label": t("NDWI water index", "归一化水体指数 NDWI"), "broader": [], "related": [], "alignment": "aligned"},
    {"id": "water.ndssi", "label": t("suspended sediment index", "悬浮泥沙指数"), "broader": [], "related": [], "alignment": "candidate"},
    {"id": "builtup.ndbi", "label": t("NDBI built-up index", "归一化建筑指数 NDBI"), "broader": [], "related": [], "alignment": "aligned"},
    {"id": "temperature.surface", "label": t("land surface temperature", "地表温度"), "broader": [], "related": [], "alignment": "aligned"},
    {"id": "index.normalized_difference", "label": t("normalised difference index", "归一化差值指数"), "broader": [], "related": [], "alignment": "aligned"},
    {"id": "terrain.slope", "label": t("slope", "坡度"), "broader": [], "related": ["terrain.elevation"], "alignment": "aligned"},
    {"id": "terrain.aspect", "label": t("aspect", "坡向"), "broader": [], "related": ["terrain.elevation"], "alignment": "aligned"},
    {"id": "terrain.hillshade", "label": t("hillshade", "山体阴影"), "broader": [], "related": ["terrain.elevation"], "alignment": "aligned"},
    {"id": "terrain.curvature", "label": t("curvature", "曲率"), "broader": [], "related": ["terrain.elevation"], "alignment": "aligned"},
    {"id": "terrain.ruggedness", "label": t("terrain ruggedness", "地形起伏度"), "broader": [], "related": ["terrain.elevation"], "alignment": "aligned"},
    {"id": "terrain.slope_length", "label": t("slope length", "坡长"), "broader": [], "related": ["terrain.elevation"], "alignment": "candidate"},
    {"id": "land.degradation", "label": t("land degradation (SDG 15.3.1)", "土地退化（SDG 15.3.1）"), "broader": [], "related": [], "alignment": "aligned"},
    {"id": "change.detected", "label": t("detected change", "变化检测结果"), "broader": [], "related": [], "alignment": "candidate"},
    {"id": "feature.generic", "label": t("vector features", "矢量要素"), "broader": [], "related": [], "alignment": "candidate"},
]


def cards() -> list[dict]:
    models, products = catalogue()
    out = [product_card(p) for p in products.values()]
    out += [c for c in (model_card(d) for d in models.values()) if c]
    return out


# ------------------------------------------------------------------ references and script compilation
def _lit(v: Any) -> str:
    if isinstance(v, bool):
        return "True" if v else "False"
    if v is None:
        return "None"
    if isinstance(v, (int, float)):
        return repr(v)
    if isinstance(v, (list, dict)):
        return json.dumps(v, ensure_ascii=False)
    return json.dumps(str(v), ensure_ascii=False)


def _var(*parts: Any) -> str:
    return "v_" + hashlib.sha1(json.dumps(parts, sort_keys=True, default=str).encode()).hexdigest()[:10]


def ref(kind: str, lines: list[str], var: str, summary: str, **extra) -> dict:
    """A value that lives on OGE: the script lines that build it, and the variable holding it."""
    return {"kind": kind, "crs": "EPSG:4326", "summary": summary, "oge": {"lines": lines, "var": var, **extra}}


def _merge(*refs: dict) -> list[str]:
    seen, out = set(), []
    for r in refs:
        for line in r["oge"]["lines"]:
            if line not in seen:
                seen.add(line)
                out.append(line)
    return out


def read_ref(card: dict, bbox: list[float], period: dict | None) -> dict:
    ext = card["extensions"]["oge/1"]
    prod = ext["product"]
    if ext["vector"]:
        v = _var("fc", prod)
        poly = [[[bbox[0], bbox[1]], [bbox[2], bbox[1]], [bbox[2], bbox[3]], [bbox[0], bbox[3]], [bbox[0], bbox[1]]]]
        g = _var("bbox", bbox)
        lines = [f"{v}_all = service.getFeatureCollection({_lit(prod)})",
                 f"{g} = service.getProcess(\"Geometry.Polygon\").execute({_lit(poly)}, \"EPSG:4326\")",
                 f"{v} = service.getProcess(\"FeatureCollection.filterBounds\").execute({v}_all, {g})"]
        return ref("vector", lines, v, f"OGE {prod}: features in the request bbox (lazy)")
    start = (period or {}).get("start") or (card["discoverable"]["coverage"].get("temporal") or {}).get("start") or "2000-01-01"
    end = (period or {}).get("end") or (card["discoverable"]["coverage"].get("temporal") or {}).get("end") or start
    v = _var("cov", prod, bbox, start, end)
    method = {"median": "median", "mode": "mode"}.get(ext.get("reduce") or "", "mean")
    lines = [f"{v}_coll = service.getCoverageCollection(productID={_lit(prod)}, datetime=[{_lit(f'{start} 00:00:00,{end} 23:59:59')}], bbox={_lit([round(x, 6) for x in bbox])})",
             f"{v} = service.getProcess(\"CoverageCollection.mosaic\").execute({v}_coll, {_lit(method)})"]
    return ref("raster", lines, v, f"OGE {prod}: {start}…{end} mosaic ({method}) over the request bbox (lazy)", product=prod, bands=ext.get("bands"))


def op_ref(card: dict, inputs: dict, params: dict) -> dict:
    ext = card["extensions"]["oge/1"]
    name = ext["operator"]
    args = []
    used = []
    for a in ext["args"]:
        if a.get("type") in DATA_TYPES:
            r = inputs.get(a["name"])
            if r is None:
                args.append("None")
                continue
            if not isinstance(r, dict) or "oge" not in r:
                raise ValueError(f"input '{a['name']}' is not on OGE ({(r or {}).get('summary', 'local data')}); OGE operators take OGE data or OGE results only")
            args.append(r["oge"]["var"])
            used.append(r)
        else:
            v = params.get(a["name"], None)
            if isinstance(v, str) and (a.get("type", "").startswith("List") or a.get("type") == "Any"):
                try:
                    v = json.loads(v)
                except ValueError:
                    pass
            if v in (None, "") and a.get("default") not in (None, "None", "") and str(a.get("optional")).lower() == "false":
                v = a["default"][0] if isinstance(a["default"], list) and a.get("type") == "String" else a["default"]
            args.append(_lit(v) if v not in (None, "") else "None")
    while args and args[-1] == "None":
        args.pop()
    v = _var(name, [r["oge"]["var"] for r in used], params)
    lines = _merge(*used) + [f"{v} = service.getProcess({_lit(name)}).execute({', '.join(args)})"]
    kind = DATA_TYPES[ext["output"]["type"]]
    return ref(kind, lines, v, f"OGE {name}({', '.join(r['oge']['var'] for r in used)}) (lazy)")


def script(r: dict, name: str, vis: dict | None = None) -> str:
    var = r["oge"]["var"]
    body = "\n".join(r["oge"]["lines"])
    show = f'{var}.styles({_lit(vis or {})}).getMap({_lit(name)})' if r["kind"] == "raster" else f'{var}.styles(["#0f766e"]).getMap({_lit(name)})'
    return f"import oge\n\noge.initialize()\nservice = oge.Service.initialize()\n\n{body}\n\n{var}.export({_lit(name)})\n{show}\n"


URL = re.compile(r"https?://[^\s\"'<>]+")


def execute(code: str, name: str) -> dict:
    """Run a script on OGE. Returns the raw response (OGE answers with JSON describing layers/exports)."""
    login()
    with _client(3600) as c:
        r = c.post(f"{API}/computation-api/executeCode", json={"code": code, "userId": _token.get("uuid") or "", "sampleName": name}, headers=_auth())
    if r.status_code == 401:
        login(force=True)
        with _client(3600) as c:
            r = c.post(f"{API}/computation-api/executeCode", json={"code": code, "userId": _token.get("uuid") or "", "sampleName": name}, headers=_auth())
    body = r.json()
    if isinstance(body, dict) and body.get("code") in (40001, 406, 50000):
        raise RuntimeError(f"OGE refused the script: {body.get('code')} {body.get('msg')}")
    if isinstance(body, dict) and body.get("code") == 40003:
        raise PermissionError("OGE sign-in expired or rejected (40003)")
    return body


def materialise(r: dict, out_dir: str, name: str) -> dict:
    """Run the reference on OGE and bring the result back: a GeoTIFF / GeoJSON when OGE offers one, else its map layer."""
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)
    code = script(r, name)
    (out / "oge-script.py").write_text(code)
    try:
        body = execute(code, name)
    except PermissionError as e:
        raise PermissionError(f"{e}. The compiled OGE script is saved at {out / 'oge-script.py'}") from None
    (out / "oge-response.json").write_text(json.dumps(body, ensure_ascii=False, indent=1))
    urls = list(dict.fromkeys(URL.findall(json.dumps(body, ensure_ascii=False))))
    files = [u for u in urls if re.search(r"\.(tiff?|geojson|json)(\?|$)", u, re.I)]
    tiles = [u for u in urls if "{z}" in u or "/tms" in u.lower() or "wmts" in u.lower()]
    res: dict = {"kind": r["kind"], "crs": "EPSG:4326", "oge": {**r["oge"], "script": str(out / "oge-script.py"), "response": str(out / "oge-response.json")}}
    for u in files:
        ext = ".tif" if re.search(r"\.tiff?(\?|$)", u, re.I) else ".geojson"
        dest = out / f"{name}{ext}"
        try:
            with _client(600) as c, c.stream("GET", u, headers=_auth()) as s:
                s.raise_for_status()
                with open(dest, "wb") as f:
                    for chunk in s.iter_bytes():
                        f.write(chunk)
            res["path"] = str(dest)
            break
        except Exception as e:
            log.warning("OGE download %s failed: %s", u, e)
    if tiles:
        res["tiles"] = tiles[0]
    res["summary"] = f"OGE result {name}: " + ("downloaded " + Path(res["path"]).name if res.get("path") else f"map layer {tiles[0]}" if tiles else "run accepted; see oge-response.json")
    return res
