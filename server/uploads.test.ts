import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';

// Uploads, the resource directory and session assets: what the platform does when the market lacks the data.
process.env.GH_UPLOAD_DIR = mkdtempSync(`${tmpdir()}/gh-up-`);
const { makeUploadCard, uploadFile, clipUpload } = await import('./uploads.ts');
const { findResources } = await import('./resources.ts');
const { assetNote } = await import('./planner/loop.ts');
const { sourceRanking } = await import('./planner/template.ts');
const { parseTaskRules } = await import('./planner/taskparse.ts');
const { checkCard } = await import('./cardcheck.ts');
const { state } = await import('./store.ts');
const me = { id: 'u1', name: 'Tester' };

test('a CSV of points becomes a valid local data card, clipped to the request area when read', () => {
  const { card, checks } = makeUploadCard({ name: 'Stops', semantic: 'transit.stop', filename: 's.csv', content: 'name,lon,lat\nA,36.82,-1.29\nB,36.83,-1.28\nC,10,10\n' }, me);
  assert.ok(checkCard(card).card, checkCard(card).checks.map((c) => c.message).join('; '));
  assert.equal(card.invocable?.binding.protocol, 'local');
  assert.equal(card.invocable?.outputs[0].semantic, 'transit.stop');
  assert.equal(card.invocable?.outputs[0].geometry, 'point');
  assert.match(checks[0], /3 point features/);
  const f = uploadFile(card)!;
  assert.equal(clipUpload(f, [36.7, -1.4, 36.9, -1.2]).length, 2);
});

test('uploads are refused when coordinates are not lon/lat, the concept is unknown, or the file has no geometry', () => {
  assert.throws(() => makeUploadCard({ name: 'p', semantic: 'transit.stop', filename: 'p.csv', content: 'x,y\n500000,3400000\n' }, me), /longitude\/latitude/);
  assert.throws(() => makeUploadCard({ name: 'p', semantic: 'made.up', filename: 'p.csv', content: 'lon,lat\n1,1\n' }, me), /unknown GeoKG concept/);
  assert.throws(() => makeUploadCard({ name: 'p', semantic: 'transit.stop', filename: 'p.csv', content: 'name,city\na,b\n' }, me), /longitude and latitude columns/);
  const mixed = makeUploadCard({ name: 'm', semantic: 'water.surface', filename: 'm.geojson', content: JSON.stringify({ type: 'FeatureCollection', features: [
    { type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[0, 0], [1, 0], [1, 1], [0, 0]]] } },
    { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [0.5, 0.5] } },
  ] }) }, me);
  assert.equal(mixed.card.invocable?.outputs[0].geometry, 'polygon');
  assert.ok(mixed.checks.some((c) => /mixed geometries/.test(c)));
});

test('an upload is used only in tasks that chose it', () => {
  const { card } = makeUploadCard({ name: 'Mine', semantic: 'transit.stop', filename: 'm.csv', content: 'lon,lat\n114.3,30.6\n' }, me);
  state.userCards.push(card);
  try {
    const task = parseTaskRules('武汉中心城区公交站点覆盖率', {}, 'zh-CN');
    assert.ok(!sourceRanking(task).cards.some((c) => c.id === card.id));
    assert.ok(sourceRanking({ ...task, assets: [card.id] }).cards.some((c) => c.id === card.id));
  } finally { state.userCards = state.userCards.filter((c) => c.id !== card.id); }
});

test('the resource directory answers by GeoKG concept, exact matches first', () => {
  const r = findResources({ concept: 'transit.stop' });
  assert.ok(r.length >= 2);
  assert.ok(r.every((x) => x.url.startsWith('https://')));
  assert.equal(r[0].match, 'exact');
  assert.ok(findResources({ concept: 'admin.boundary.l2' }).some((x) => x.id === 'geoboundaries'));
  assert.ok(findResources({ concept: 'water' }).some((x) => x.match === 'narrower'));
});

test('a plan says which selected assets it used and why it left others out', () => {
  const task = { ...parseTaskRules('武汉中心城区公交站点覆盖率', {}, 'zh-CN'), assets: ['gc:operator/buffer', 'gc:data/osm-bus-stops'] };
  const plan = { id: 'p', origin: 'template' as const, attempt: 1, assumptions: [], steps: [{ id: 's1', cardId: 'gc:operator/walk-service-area', inputs: { stops: 'card:gc:data/osm-bus-stops' }, params: {} }] };
  const note = assetNote(task, plan)!;
  assert.match(note, /used: .*bus stops/i);
  assert.match(note, /not used: .*buffer.*no step/i);
});

test('the directory offers data a node can fetch in its own slots, the concept itself first, then directly related data', async () => {
  const { setHarvestSnapshot } = await import('./peers.ts');
  const { CONCEPTS } = await import('./seed.ts');
  const kg = (id: string, broader: string[] = [], related: string[] = []) => { if (!CONCEPTS.some((c) => c.id === id)) CONCEPTS.push({ id, label: { en: id }, broader, related, alignment: 'aligned' } as never); };
  kg('flood'); kg('flood.hazard_depth', ['flood'], ['flood.extent']); kg('flood.hazard_depth.rp100', ['flood.hazard_depth']);
  kg('water'); kg('water.lake', ['water', 'water.surface']);
  const e = (id: string, semantic: string, state: 'ready' | 'queued') => ({ node: 'ggpg', id, card: `gc:data/ggpg.${id}`, cat: 'environmental', name_en: id, name_zh: id, semantic, kind: 'tiles', provider: 'P', license: 'CC-BY-4.0', home: 'https://example.org', urls: [], size_mb: 1, state });
  setHarvestSnapshot([e('lakes', 'water.lake', 'queued'), e('flood-rp100', 'flood.hazard_depth.rp100', 'ready'), e('flood-exact', 'flood.extent', 'queued')]);
  const d = findResources({ concept: 'flood.extent', limit: 8 });
  const nodes = d.filter((r) => r.node);
  assert.equal(nodes[0].node!.entry, 'flood-exact');
  assert.equal(nodes[0].match, 'exact');
  assert.equal(nodes[1].node!.entry, 'flood-rp100');
  assert.equal(nodes[1].match, 'related');
  assert.ok(d.some((r) => !r.node), 'curated links are still listed');
  assert.ok(findResources({ concept: 'flood.extent', limit: 4 }).filter((r) => r.node).length >= 2, 'node data keeps its slots');
  setHarvestSnapshot([]);
});

test('the agent fetches only public https data links', async () => {
  const { publicHttps } = await import('./acquire.ts');
  assert.equal(await publicHttps('http://example.com/a.geojson'), 'only https links are fetched');
  assert.equal(await publicHttps('https://localhost/a.geojson'), 'links to local or numeric hosts are not fetched');
  assert.equal(await publicHttps('https://10.0.0.8/a.geojson'), 'links to local or numeric hosts are not fetched');
  assert.equal(await publicHttps('not a url'), 'not a URL');
});
