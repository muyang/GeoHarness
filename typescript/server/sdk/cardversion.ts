/**
 * GeoCard versions: which one GeoHarness writes for whom, and which it reads.
 *
 * - At home (this platform's own registry, workspaces and exports) a card is written as the highest version the
 *   installed GeoNexus-SDK knows: GeoCard 1.1 with SDK 1.2.0. With an older SDK installed it is 1.0 again, by itself.
 * - For another receiver it is GeoCard 1.0 unless that receiver says it accepts more: every 1.x reader accepts 1.0.
 * - GeoCard 1.1 only adds optional blocks to 1.0 (citation, metadata, extensions …). A 1.0 card keeps those blocks:
 *   the 1.0 schema lets unknown top-level members through and old readers ignore them. Only what 1.0 refuses is moved.
 * - A receiver that advertises the versions it accepts gets the highest one both sides know (see `negotiate`).
 * - Reading is tolerant: any 1.x card is read and unknown members are ignored; another major version is refused.
 *
 * The schemas are pinned next to this file (geocard-<version>.schema.json), copied from GeoNexus-SDK. Supporting a new
 * version is a deliberate change: add its schema file, add it to CARD_VERSIONS, teach `asVersion` what it adds, and
 * run the tests. An SDK upgrade or a different SDK checkout changes nothing here.
 */
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

export const CARD_VERSIONS = ['1.0', '1.1'] as const;
export type CardVersion = (typeof CARD_VERSIONS)[number];
/** What every 1.x reader accepts: the version written for a receiver that says nothing about itself. */
export const BASE_VERSION: CardVersion = '1.0';
/** The SDK release GeoHarness is built on (README; `pip install …@<commit>`). */
export const SDK_BASELINE = '1.2.0';
/** The first SDK release whose schema knows each version. */
const SINCE: Record<CardVersion, string> = { '1.0': '1.0.0', '1.1': '1.2.0' };

const cmp = (a: string, b: string) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); return 0; };
const isVersion = (v: unknown): v is CardVersion => typeof v === 'string' && (CARD_VERSIONS as readonly string[]).includes(v);

/** What a receiver said about itself (health, geo.describe or capabilities; any of these members, all optional). */
export interface ReceiverInfo { geocard_versions?: unknown; geocard?: unknown; sdk_version?: unknown; sdk?: unknown }
/** The highest version both sides know; BASE_VERSION when the receiver says nothing usable. */
export function negotiate(info?: ReceiverInfo | null): CardVersion {
  const g = info?.geocard as { versions?: unknown; accepts?: unknown } | undefined;
  const listed = [info?.geocard_versions, g?.versions, g?.accepts].find(Array.isArray) as unknown[] | undefined;
  if (listed) return [...CARD_VERSIONS].reverse().find((v) => listed.map(String).includes(v)) ?? BASE_VERSION;
  const s = info?.sdk as { version?: unknown } | string | undefined;
  const sdk = [info?.sdk_version, typeof s === 'string' ? s : s?.version].find((x) => typeof x === 'string' && /^\d+\.\d+/.test(x)) as string | undefined;
  if (sdk) return [...CARD_VERSIONS].reverse().find((v) => cmp(sdk.replace(/[^\d.].*$/, ''), SINCE[v]) >= 0) ?? BASE_VERSION;
  return BASE_VERSION;
}

/** The GeoNexus-SDK installed in this platform's Python environment (read from its package metadata), or null. */
export function installedSdk(): string | null {
  try {
    const lib = new URL('../../.venv/lib/', import.meta.url).pathname;
    for (const py of readdirSync(lib)) {
      const hit = readdirSync(join(lib, py, 'site-packages')).map((n) => n.match(/^geonexus_sdk-(\d+\.\d+(?:\.\d+)?)[^/]*\.dist-info$/)?.[1]).find(Boolean);
      if (hit) return hit;
    }
  } catch { /* no environment here: the base version is written */ }
  return null;
}
let home: CardVersion | undefined;
/** The version written at home: the highest one the installed SDK knows (GH_GEOCARD_VERSION overrides). */
export function homeVersion(): CardVersion {
  if (home) return home;
  const forced = process.env.GH_GEOCARD_VERSION;
  const sdk = installedSdk();
  home = isVersion(forced) ? forced : sdk ? negotiate({ sdk_version: sdk }) : BASE_VERSION;
  return home;
}
const isHome = (url: string) => /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(url);

const asked = new Map<string, { at: number; v: CardVersion }>();
/** The version to write for the service at `url` (asked once an hour at its /health; BASE_VERSION when it does not say). */
export async function versionFor(url: string, headers: Record<string, string> = {}): Promise<CardVersion> {
  const hit = asked.get(url);
  if (hit && Date.now() - hit.at < 3600_000) return hit.v;
  // A service on this machine is started from this platform's own environment: it runs the installed SDK.
  let v: CardVersion = isHome(url) ? homeVersion() : BASE_VERSION;
  try {
    const r = await fetch(`${url.replace(/\/$/, '')}/health`, { headers, signal: AbortSignal.timeout(4000) });
    const info = r.ok ? await r.json() as ReceiverInfo : null;
    // What the service says about itself wins over what is assumed of it.
    if (info && (info.geocard_versions || info.geocard || info.sdk_version || info.sdk)) v = negotiate(info);
  } catch { /* unreachable: keep the safe choice */ }
  asked.set(url, { at: Date.now(), v });
  return v;
}

type Card = Record<string, unknown>;
/**
 * A card built with everything GeoHarness knows (the 1.1 form) as the given version. For 1.0: the version, and the
 * members the 1.0 schema refuses move under extensions["x-geoharness"]; the optional 1.1 blocks stay (1.0 readers
 * ignore them).
 */
export function asVersion(rich: Card, v: CardVersion = homeVersion()): Card {
  if (v === '1.1') return { ...rich, geocard_version: '1.1' };
  // 1.0 refuses a few members inside objects it already had (an output port's "format", a port's or band's
  // "semantics", band scale/offset/wavelength, the vertical extent): they are kept under the platform's extension.
  const ports = (k: string) => (Array.isArray(rich[k]) ? rich[k] as Record<string, unknown>[] : undefined);
  const moved: Record<string, unknown> = {};
  const strip = (k: string, drop: string[]) => {
    const list = ports(k);
    if (!list) return {};
    const kept = Object.fromEntries(list.map((o) => [String(o.name), Object.fromEntries(drop.filter((d) => o[d] !== undefined).map((d) => [d, o[d]]))]).filter(([, v]) => Object.keys(v as object).length));
    if (Object.keys(kept).length) moved[k] = kept;
    return { [k]: list.map((o) => Object.fromEntries(Object.entries(o).filter(([key]) => !drop.includes(key)))) };
  };
  const spatial = rich.spatial as Record<string, unknown> | undefined;
  if (spatial?.vertical !== undefined) moved.vertical = spatial.vertical;
  const ext = (rich.extensions ?? {}) as Record<string, Record<string, unknown>>;
  const md = rich.metadata as Record<string, unknown> | undefined;
  const stripped = { ...strip('outputs', ['format', 'semantics']), ...strip('inputs', ['format', 'semantics']), ...strip('bands', ['semantics', 'scale', 'offset', 'wavelength']) };
  const formats = (moved.outputs ?? {}) as Record<string, { format?: unknown }>;
  return {
    ...rich,
    geocard_version: '1.0',
    ...stripped,
    ...(spatial ? { spatial: Object.fromEntries(Object.entries(spatial).filter(([k]) => k !== 'vertical')) } : {}),
    ...(md ? { metadata: { ...md, standard: 'ISO 19115-1:2014 / GeoCard 1.0 with optional 1.1 blocks' } } : {}),
    extensions: { ...ext, 'x-geoharness': { ...(ext['x-geoharness'] ?? {}),
      ...(Object.values(formats).some((o) => o.format !== undefined) ? { output_formats: Object.fromEntries(Object.entries(formats).filter(([, o]) => o.format !== undefined).map(([n, o]) => [n, o.format])) } : {}),
      ...(Object.keys(moved).length ? { geocard_1_1: moved } : {}), written_as: '1.0', richest: '1.1' } },
  };
}

/** Whether a card someone else wrote can be read: any 1.x (unknown members are ignored); no version means 1.0. */
export function readable(card: { geocard_version?: unknown } | null | undefined): { ok: boolean; version: string; note?: string } {
  const version = String(card?.geocard_version ?? BASE_VERSION);
  const m = version.match(/^(\d+)\.(\d+)/);
  if (!m) return { ok: false, version, note: `unreadable GeoCard version "${version}"` };
  if (m[1] !== '1' && version !== '0.1') return { ok: false, version, note: `GeoCard ${version} is a different major version; this platform reads 0.1 and 1.x` };
  return isVersion(version) || version === '0.1' ? { ok: true, version } : { ok: true, version, note: `GeoCard ${version} is newer than this platform knows (${CARD_VERSIONS.at(-1)}); members it does not know are ignored` };
}

/** What this platform says about itself, so others can negotiate with it. */
export const cardSupport = () => ({ versions: [...CARD_VERSIONS], writes: homeVersion(), fallback: BASE_VERSION, reads: '0.1, 1.x', sdk_baseline: SDK_BASELINE, sdk_installed: installedSdk() });
