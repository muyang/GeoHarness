import { test } from 'node:test';
import assert from 'node:assert/strict';

// Bridges between the platform's live knowledge graph and the GeoKG node's prior geo-entities. Without the node the
// platform layer stands alone; with an index, a geo-entity is reached from the nodes that name it or a place inside it.
process.env.GH_PEERS = 'geokg=http://127.0.0.1:9';
delete process.env.ANTHROPIC_API_KEY;
const { graph } = await import('./graph.ts');
const { bridges, bridgeStats, crossLinks, geoOf, platformOf, resetBridges } = await import('./bridge.ts');
const { resetGeoKg } = await import('./geokg.ts');

test('with the GeoKG node down there are no bridges and nothing waits on it', async () => {
  resetGeoKg();
  resetBridges();
  const t0 = Date.now();
  await bridges(3000);
  assert.ok(Date.now() - t0 < 3000);
  assert.equal(bridgeStats().state, 'down');
  assert.deepEqual(geoOf('gc:data/worldpop-2020'), []);
  assert.deepEqual(crossLinks([...graph().nodes.keys()]), { geo: [], edges: [] });
});

test('bridges index both ways, through the places inside a unit, and the overview keeps shared entities', () => {
  const wuhan = { id: 'place.1791247', type: 'Place', name: 'Wuhan', lat: 30.58, lon: 114.27, population: 10_392_693,
    path: [{ id: 'admin1.CHN.1806949', type: 'AdminRegion', name: 'Hubei' }, { id: 'country.CHN', type: 'Country', name: 'China' }, { id: 'region.asia', type: 'Region', name: 'Asia' }] };
  const kenya = { id: 'country.KEN', type: 'Country', name: 'Kenya' };
  resetBridges({
    'gc:data/worldpop-2020': [{ geo: wuhan, rel: 'covers' }],
    'gc:data/admin-districts': [{ geo: wuhan, rel: 'names', text: 'Wuhan' }, { geo: kenya, rel: 'names', text: 'Kenya' }],
  });
  assert.equal(bridgeStats().links, 3);
  assert.deepEqual(geoOf('gc:data/admin-districts').map((b) => b.geo.id), ['place.1791247', 'country.KEN']);
  assert.deepEqual(platformOf('place.1791247').map((b) => [b.id, b.rel, !!b.via]), [['gc:data/worldpop-2020', 'covers', false], ['gc:data/admin-districts', 'names', false]]);
  // China is reached through Wuhan; a region is not (it would collect everything).
  assert.deepEqual(platformOf('country.CHN').map((b) => b.via?.id), ['place.1791247', 'place.1791247']);
  assert.deepEqual(platformOf('region.asia'), []);
  // Shared by two nodes: Wuhan; Kenya is named once and stays out of an overview that asks for two.
  const x = crossLinks(['gc:data/worldpop-2020', 'gc:data/admin-districts'], { minDegree: 2 });
  assert.deepEqual(x.geo.map((g) => g.id), ['place.1791247']);
  assert.equal(x.edges.length, 2);
  resetBridges();
});
