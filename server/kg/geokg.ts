import { GEOKG, GeoMcpError, PEERS, geonexus, hasNodeKey, nodeDisabled } from '../sdk/geonexus.ts';

/**
 * The GeoKG node (github.com/muyang/GeoKG run as a GeoNexus GeoNode, `geokg-node`): ~125k base geo-entities —
 * GeoNames populated places, admin1 and admin2 units, UN M49 countries and regions, the SDG framework, WMO OSCAR
 * satellites and instruments, land-cover/climate/hazard classes — reached over GeoMCP like any peer. It stays a
 * separate service: GeoHarness keeps no copy of the graph, caches answers briefly and works without it.
 *
 * Skills: kg.stats, kg.search, kg.entity, kg.graph, kg.within, kg.near, kg.link (see GeoKG src/geokg/node.py). The links
 * between the platform's own knowledge graph and these entities are kept in bridge.ts.
 */
export class GeoKgDown extends Error {}

const TTL = 10 * 60_000;
const MAX = 400;
const cache = new Map<string, { at: number; v: unknown }>();
let health: { ok: boolean; at: number; error?: string } = { ok: true, at: 0 };

export const geoKgPeer = () => PEERS.find((p) => p.id === GEOKG.id);

/** Call a GeoKG skill. Throws GeoKgDown when the node is not configured, disabled or not reachable. */
export async function geoKg<T>(skill: string, params: Record<string, unknown>, timeoutMs = 8000, cacheable = true): Promise<T> {
  const peer = geoKgPeer();
  if (!peer) throw new GeoKgDown('the GeoKG node is not configured (add geokg=<url> to GH_PEERS)');
  if (nodeDisabled(peer.id)) throw new GeoKgDown('the GeoKG node is disabled by an administrator');
  const key = `${skill}|${JSON.stringify(params)}`;
  const hit = cacheable ? cache.get(key) : undefined;
  if (hit && Date.now() - hit.at < TTL) return hit.v as T;
  // While the node is known to be down, fail fast (chat and search must not wait on it); retry after 20 s.
  if (!health.ok && Date.now() - health.at < 20_000) throw new GeoKgDown(`the GeoKG node is not reachable (${health.error ?? 'down'})`);
  try {
    const r = await geonexus.execute({ node: peer.id, skill, params, raw: true, timeoutMs, requestId: `gh-kg-${Date.now().toString(36)}` });
    health = { ok: true, at: Date.now() };
    if (cacheable) {
      cache.set(key, { at: Date.now(), v: r.raw });
      if (cache.size > MAX) cache.delete(cache.keys().next().value!);
    }
    return r.raw as T;
  } catch (e) {
    // A GeoMCP error is the node answering (bad id, skill error); anything else is the node not being there.
    if (e instanceof GeoMcpError && e.code > 0 && e.code !== 401) throw e;
    health = { ok: false, at: Date.now(), error: (e as Error).message.slice(0, 160) };
    throw new GeoKgDown(`the GeoKG node is not reachable: ${(e as Error).message.slice(0, 160)}`);
  }
}

export interface GeoEntity {
  id: string; type: string; name: string; country?: string; level?: string | number; lat?: number; lon?: number; population?: number;
  feature_code?: string; feature?: string; names_zh?: string[]; code?: string; acronym?: string; iso3?: string;
  path?: { id: string; type: string; name: string }[]; score?: number; depth?: number; km?: number;
}
export interface GeoStats {
  node: string; dataset_version: string; built_at: string; entities: number; base_entities: number; relations: number;
  types: { type: string; entities: number }[]; origins: Record<string, number>; relation_types: { relation: string; count: number }[];
  sources: { id: string; entities: number; name: string; license: string | null; url: string | null; tier: string | null; retrieved: string | null }[];
}

export function geoKgStatus() {
  const peer = geoKgPeer();
  return {
    configured: !!peer, url: peer?.url, keyed: peer ? hasNodeKey(peer.id) : false, disabled: peer ? nodeDisabled(peer.id) : false,
    online: health.at ? health.ok : null, checkedAt: health.at ? new Date(health.at).toISOString() : undefined, error: health.ok ? undefined : health.error,
  };
}

/** Geo-entities a message names (entity linking on the GeoKG node); none when the node is down. */
export async function geoEntitiesIn(text: string): Promise<{ text: string; entity: GeoEntity; candidates: number }[]> {
  if (!text.trim()) return [];
  try {
    const r = await geoKg<{ mentions: { text: string; entity: GeoEntity; candidates: number }[] }>('kg.link', { text: text.slice(0, 1500), limit: 8 }, 2500);
    return r.mentions ?? [];
  } catch {
    return [];
  }
}

/** Tests: forget cached answers and the node's health. */
export function resetGeoKg() {
  cache.clear();
  health = { ok: true, at: 0 };
}
