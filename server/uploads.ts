import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { GeoCard } from '../shared/schema/index.ts';
import { getConcept } from './store.ts';
import { PUBLISHED_DIR, WS_DIR } from './paths.ts';

/**
 * Data the user brings when no card provides what a task needs: a GeoJSON file, or a CSV of points (lon/lat
 * columns). It becomes a local data card (binding `local`, uri `upload:<file>`) that the executor reads itself and
 * clips to the request area. Coordinates must be WGS84 longitude/latitude; anything else is refused, not guessed.
 */
/** GH_UPLOAD_DIR points tests and second instances elsewhere. */
export const UPLOAD_DIR = process.env.GH_UPLOAD_DIR ? `${process.env.GH_UPLOAD_DIR.replace(/\/$/, '')}/` : fileURLToPath(new URL('../data/uploads/', import.meta.url));
export const MAX_UPLOAD = 30 * 1024 * 1024;

type Geom = { type: string; coordinates?: unknown; geometries?: Geom[] };
type Feature = { type: 'Feature'; geometry: Geom | null; properties: Record<string, unknown> | null };

const LON = ['lon', 'lng', 'long', 'longitude', 'x', 'stop_lon', '经度'];
const LAT = ['lat', 'latitude', 'y', 'stop_lat', '纬度'];

/** A minimal CSV reader (quoted fields, commas or semicolons or tabs). */
function csvRows(text: string): string[][] {
  const lines = text.replace(/^﻿/, '').split(/\r?\n/).filter((l) => l.trim());
  const sep = [',', ';', '\t'].map((s) => [s, (lines[0] ?? '').split(s).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  return lines.map((l) => {
    const out: string[] = []; let cur = ''; let q = false;
    for (let i = 0; i < l.length; i++) {
      const ch = l[i];
      if (q) { if (ch === '"' && l[i + 1] === '"') { cur += '"'; i++; } else if (ch === '"') q = false; else cur += ch; }
      else if (ch === '"') q = true;
      else if (ch === sep) { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out.map((x) => x.trim());
  });
}

function fromCsv(text: string): Feature[] {
  const rows = csvRows(text);
  const head = (rows[0] ?? []).map((h) => h.toLowerCase());
  const xi = head.findIndex((h) => LON.includes(h)), yi = head.findIndex((h) => LAT.includes(h));
  if (xi < 0 || yi < 0) throw new Error(`a CSV needs longitude and latitude columns (one of ${LON.join('/')} and ${LAT.join('/')}); found ${rows[0]?.join(', ') ?? 'no header'}`);
  const num = (v: string) => (v === '' ? null : Number.isFinite(Number(v)) ? Number(v) : v);
  return rows.slice(1).filter((r) => r[xi] !== '' && r[yi] !== '').map((r) => ({
    type: 'Feature',
    geometry: { type: 'Point', coordinates: [Number(r[xi]), Number(r[yi])] },
    properties: Object.fromEntries(rows[0].map((h, i) => [h, num(r[i] ?? '')]).filter(([, v], i) => i !== xi && i !== yi && v !== null)),
  }));
}

function fromJson(text: string): Feature[] {
  const j = JSON.parse(text) as { type?: string; features?: Feature[]; geometry?: Geom };
  if (j.type === 'FeatureCollection' && Array.isArray(j.features)) return j.features;
  if (j.type === 'Feature') return [j as unknown as Feature];
  if (j.type && 'coordinates' in j) return [{ type: 'Feature', geometry: j as unknown as Geom, properties: {} }];
  throw new Error('not GeoJSON: expected a FeatureCollection, a Feature or a geometry');
}

function positions(g: Geom | null | undefined, out: number[][] = []): number[][] {
  if (!g) return out;
  if (g.geometries) for (const x of g.geometries) positions(x, out);
  const walk = (c: unknown) => { if (Array.isArray(c) && typeof c[0] === 'number') out.push(c as number[]); else if (Array.isArray(c)) c.forEach(walk); };
  walk(g.coordinates);
  return out;
}
const family = (t?: string) => (!t ? null : /Point/.test(t) ? 'point' : /LineString/.test(t) ? 'line' : /Polygon/.test(t) ? 'polygon' : null);

export interface UploadInput { name: string; semantic: string; filename: string; content: string; lang?: string; description?: string }

/** Parse, check and store an upload; returns the card to register and what was checked. */
export function makeUploadCard(o: UploadInput, owner: { id: string; name: string }, opts: { workspace?: string; maxBytes?: number } = {}): { card: GeoCard; checks: string[] } {
  if (!o.content?.length) throw new Error('the file is empty');
  const max = Math.min(MAX_UPLOAD, opts.maxBytes ?? MAX_UPLOAD);
  if (o.content.length > max) throw new Error(`the file is larger than ${Math.round(max / 1024 / 1024)} MB${max < MAX_UPLOAD ? ' (your plan\'s upload limit)' : ''}; put large data in a local workspace or on a GeoNode instead`);
  const sem = String(o.semantic ?? '').trim();
  if (!sem || !getConcept(sem)) throw new Error(`unknown GeoKG concept "${sem}"`);
  const isCsv = /\.(csv|txt|tsv)$/i.test(o.filename) || !/^\s*[{[]/.test(o.content);
  let feats = isCsv ? fromCsv(o.content) : fromJson(o.content);
  const checks: string[] = [];
  const total = feats.length;
  feats = feats.filter((f) => f && f.geometry && family(f.geometry.type));
  if (feats.length < total) checks.push(`${total - feats.length} features without a usable geometry were left out`);
  if (!feats.length) throw new Error('no features with a point, line or polygon geometry');
  const counts = new Map<string, number>();
  for (const f of feats) counts.set(family(f.geometry!.type)!, (counts.get(family(f.geometry!.type)!) ?? 0) + 1);
  const geometry = [...counts].sort((a, b) => b[1] - a[1])[0][0] as 'point' | 'line' | 'polygon';
  if (counts.size > 1) {
    feats = feats.filter((f) => family(f.geometry!.type) === geometry);
    checks.push(`mixed geometries: kept the ${feats.length} ${geometry} features, left out ${[...counts].filter(([k]) => k !== geometry).map(([k, n]) => `${n} ${k}`).join(', ')}`);
  }
  let w = 180, s = 90, e = -180, n = -90;
  for (const f of feats) for (const [x, y] of positions(f.geometry)) {
    if (!(x >= -180 && x <= 180 && y >= -90 && y <= 90)) throw new Error(`coordinates (${x}, ${y}) are not longitude/latitude: reproject the file to WGS84 (EPSG:4326) first`);
    w = Math.min(w, x); s = Math.min(s, y); e = Math.max(e, x); n = Math.max(n, y);
  }
  checks.push(`${feats.length} ${geometry} features, WGS84 lon/lat, bbox ${[w, s, e, n].map((v) => v.toFixed(3)).join(', ')}`);
  const fileId = `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  // In a project with a cloud workspace the file goes into the workspace's data folder (its storage, its layout).
  const dir = opts.workspace ? `${WS_DIR}/${opts.workspace}/data/` : UPLOAD_DIR;
  mkdirSync(dir, { recursive: true });
  writeFileSync(`${dir}${fileId}.geojson`, JSON.stringify({ type: 'FeatureCollection', features: feats }));
  const slug = (o.name || o.filename).toLowerCase().replace(/\.[a-z]+$/, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'data';
  const name = (o.name || o.filename).trim().slice(0, 100);
  const label = getConcept(sem)!.label;
  const card = {
    id: `gc:data/upload.${slug}-${fileId.slice(-6)}`,
    version: '1.0.0',
    type: 'data',
    source: 'local',
    status: 'draft',
    extensions: { upload: { file: `${fileId}.geojson`, filename: o.filename, by: owner.id, at: new Date().toISOString() } },
    evaluation: { ratings: 0, runs: 0 },
    discoverable: {
      name: { en: name, 'zh-CN': name },
      summary: {
        en: `Uploaded by ${owner.name} from ${o.filename}: ${feats.length} ${geometry} features of ${label.en}.${o.description ? ` ${o.description}` : ''}`,
        'zh-CN': `${owner.name} 从 ${o.filename} 上传：${feats.length} 个${geometry === 'point' ? '点' : geometry === 'line' ? '线' : '面'}要素，${label['zh-CN'] ?? label.en}。${o.description ? ` ${o.description}` : ''}`,
      },
      topics: ['upload'],
      concepts: [sem],
      keywords: ['upload', '上传', label.en, label['zh-CN'] ?? ''].filter(Boolean),
      coverage: { bbox: [w, s, e, n], description: { en: `The uploaded file's extent`, 'zh-CN': '上传文件的范围' } },
      provider: { id: owner.id, name: owner.name, node: 'local' },
      license: 'As stated by the uploader',
    },
    invocable: {
      binding: { protocol: 'local', uri: `upload:${opts.workspace ? `${opts.workspace}/` : ''}${fileId}.geojson` },
      auth: 'project',
      inputs: [],
      params: [],
      outputs: [{ required: true, name: 'features', kind: 'vector', geometry, crs: 'EPSG:4326', semantic: sem, valueKind: geometry === 'polygon' ? 'categorical' : 'none' }],
    },
    composable: { outputSemantics: sem, crsBehavior: 'preserve', preconditions: [], postconditions: [] },
    verifiable: { applicability: { en: 'As described by the uploader; not reviewed', 'zh-CN': '按上传者的描述；未经审核' }, qualityCriteria: [], referenceCases: [], reports: [] },
    level: 1,
  } as unknown as GeoCard;
  return { card, checks };
}

/** The stored file of an upload card, or null for any other card. */
export function uploadFile(card: GeoCard | undefined): string | null {
  const b = card?.invocable?.binding;
  if (!b || b.protocol !== 'local') return null;
  // Uploads (upload:<file>, or upload:ws_<id>/<file> in a cloud workspace's data folder) and published results (result:<file>).
  const m = b.uri.match(/^(upload|result):(?:(ws_[a-z0-9]+)\/)?([a-z0-9-]+\.geojson)$/);
  if (!m) return null;
  const p = m[1] === 'result' ? `${PUBLISHED_DIR}/${m[3]}` : m[2] ? `${WS_DIR}/${m[2]}/data/${m[3]}` : `${UPLOAD_DIR}${m[3]}`;
  return existsSync(p) ? p : null;
}

/** The features of an upload whose extent meets the bbox. */
export function clipUpload(path: string, bbox: number[]): Feature[] {
  const fc = JSON.parse(readFileSync(path, 'utf8')) as { features: Feature[] };
  const [W, S, E, N] = bbox;
  return fc.features.filter((f) => {
    const p = positions(f.geometry);
    if (!p.length) return false;
    let w = 180, s = 90, e = -180, n = -90;
    for (const [x, y] of p) { w = Math.min(w, x); s = Math.min(s, y); e = Math.max(e, x); n = Math.max(n, y); }
    return !(e < W || w > E || n < S || s > N);
  });
}
