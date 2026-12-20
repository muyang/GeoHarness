import { test } from 'node:test';
import assert from 'node:assert/strict';

// The GeoKG node is a separate service: when it is not there, calls fail fast with GeoKgDown and the chat's entity
// linking returns nothing (it never blocks an answer). Port 9 on loopback: nothing listens.
process.env.GH_PEERS = 'geokg=http://127.0.0.1:9';
const { GeoKgDown, geoKg, geoEntitiesIn, geoKgStatus, resetGeoKg } = await import('./geokg.ts');

test('a GeoKG node that is down fails fast and the chat carries on without it', async () => {
  resetGeoKg();
  assert.equal(geoKgStatus().configured, true);
  assert.equal(geoKgStatus().online, null, 'not asked yet');
  await assert.rejects(geoKg('kg.search', { q: 'Nairobi' }, 2000), GeoKgDown);
  assert.equal(geoKgStatus().online, false);
  const t0 = Date.now();
  await assert.rejects(geoKg('kg.search', { q: 'Nairobi' }), (e: Error) => e instanceof GeoKgDown && /not reachable/.test(e.message));
  assert.ok(Date.now() - t0 < 50, 'the second call does not wait on the node');
  assert.deepEqual(await geoEntitiesIn('Where is Kitale?'), []);
  assert.deepEqual(await geoEntitiesIn(''), []);
});
