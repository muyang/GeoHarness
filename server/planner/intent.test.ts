import { test } from 'node:test';
import assert from 'node:assert/strict';

// Messages that need no TaskSpec (questions, searches), tasks the conversation completes, and failure diagnosis.
delete process.env.ANTHROPIC_API_KEY;
const { parseTaskRules } = await import('./taskparse.ts');
const { intentOf, answer } = await import('./intent.ts');
const { supplementTask } = await import('./followup.ts');
const { diagnose } = await import('../diagnose.ts');
type Place = import('../peers.ts').Place;

const BRI: Place = {
  key: 'grp:bri', kind: 'group', name_en: 'Belt and Road', name_zh: '一带一路', admin_level: 0, bbox: [-90, -56, 180, 72],
  members: ['KEN', 'PAK', 'ITA'], source: 'Belt and Road Portal', as_of: '2026-06',
  member_names: [{ iso3: 'KEN', name_en: 'Kenya', name_zh: '肯尼亚' }, { iso3: 'PAK', name_en: 'Pakistan', name_zh: '巴基斯坦' }, { iso3: 'ITA', name_en: 'Italy', name_zh: '意大利' }],
};
const NAIROBI: Place = { key: 'ne1:KEN-1196', kind: 'province', name_en: 'Nairobi', name_zh: '内罗毕', iso3: 'KEN', admin_level: 1, bbox: [36.66, -1.45, 37.11, -1.16] };
const find = (text: string) => Promise.resolve(/belt and road|一带一路/i.test(text) ? [BRI] : /nairobi|内罗毕/i.test(text) ? [NAIROBI] : []);
const intent = (u: string, places: Place[] = []) => intentOf(u, parseTaskRules(u, {}, undefined, { places }));

test('questions, searches and computations are told apart before any TaskSpec', () => {
  assert.equal(intent('What are the Belt and Road countries?', [BRI]), 'query');
  assert.equal(intent('一带一路国家有哪些？', [BRI]), 'query');
  assert.equal(intent('What is population density?'), 'query');
  assert.equal(intent('Is there rainfall data for Kenya?'), 'retrieval');
  assert.equal(intent('有没有公交站点数据'), 'retrieval');
  assert.equal(intent('Population density by district in Nairobi', [NAIROBI]), 'compute');
  assert.equal(intent('Show me rainfall data for Nairobi by district', [NAIROBI]), 'compute');
  assert.equal(intent('Which countries in Africa have the lowest GDP per capita?'), 'compute');
});

test('a query is answered from the gazetteer without a model, and with the model grounded in the same facts', async () => {
  const rules = await answer('query', 'What are the Belt and Road countries?', { lang: 'en' }, { findPlaces: find, getPlace: async () => null, ask: null });
  assert.equal(rules.by, 'rules');
  assert.match(rules.text, /Belt and Road: 3 countries \(source: Belt and Road Portal, as of 2026-06\)/);
  assert.deepEqual(rules.places[0].members?.map((m) => m.name), ['Kenya', 'Pakistan', 'Italy'], 'the members are listed by the chat');
  assert.equal(rules.places[0].members?.length, 3);
  assert.ok(rules.followUps.some((f) => /GDP per capita/.test(f)));

  let told = '';
  const llm = await answer('query', '一带一路国家有哪些？', { lang: 'zh-CN' }, {
    findPlaces: find, getPlace: async () => null,
    ask: async (_s, u) => { told = u; return { answer: '一带一路共 3 个国家：肯尼亚、巴基斯坦、意大利。', followUps: ['一带一路各国人均 GDP'] }; },
  });
  assert.equal(llm.by, 'llm');
  assert.match(told, /肯尼亚, 巴基斯坦, 意大利/, 'the model is given the member list');
  assert.match(told, /source: Belt and Road Portal/);
  assert.deepEqual(llm.followUps, ['一带一路各国人均 GDP']);
});

test('places the gazetteer does not know come from the GeoKG node: in the facts for the model, in the text without one', async () => {
  const KITALE = { text: 'Kitale', entity: { id: 'place.181135', type: 'Place', name: 'Kitale', population: 106187, feature: 'seat of a second-order administrative division', path: [{ name: 'Trans Nzoia' }, { name: 'Kenya' }] } };
  const geoEntities = async (t: string) => (/kitale/i.test(t) ? [KITALE] : /nairobi/i.test(t) ? [{ text: 'Nairobi', entity: { id: 'place.184745', type: 'Place', name: 'Nairobi' } }] : []);
  const rules = await answer('query', 'Where is Kitale?', { lang: 'en' }, { findPlaces: find, getPlace: async () => null, ask: null, geoEntities });
  assert.match(rules.text, /GeoKG: Kitale is a populated place in Trans Nzoia, Kenya, population about 106,187 \(GeoNames\)/);
  let told = '';
  await answer('query', 'Where is Kitale?', { lang: 'en' }, { findPlaces: find, getPlace: async () => null, geoEntities, ask: async (_s, u) => { told = u; return { answer: 'In western Kenya.', followUps: [] }; } });
  assert.match(told, /## GeoKG geo-entities[^\n]*\nKitale → Kitale \[place\.181135\]: seat of a second-order administrative division; in Trans Nzoia › Kenya; population 106,187/);
  // A place the gazetteer resolved is not repeated; a node that fails changes nothing.
  const nb = await answer('query', 'What is the population of Nairobi?', { lang: 'en' }, { findPlaces: find, getPlace: async () => null, ask: null, geoEntities });
  assert.doesNotMatch(nb.text, /GeoKG:/);
  const down = await answer('query', 'Where is Kitale?', { lang: 'en' }, { findPlaces: find, getPlace: async () => null, ask: null, geoEntities: async () => { throw new Error('down'); } });
  assert.doesNotMatch(down.text, /GeoKG:/);
});

test('the model is told which platform knowledge names a place, also when the gazetteer resolved it', async () => {
  const named = [{ id: 'gc:data/upload.nairobi-stops', cls: 'Dataset', name: 'Nairobi stops sample' }, { id: 'case:spatial-access', cls: 'CaseStudy', name: 'Spatial access to hospitals (2SFCA)' }];
  const geoEntities = async () => [{ text: 'Nairobi', entity: { id: 'place.184745', type: 'Place', name: 'Nairobi' }, named }];
  let told = '';
  await answer('query', 'What is the population of Nairobi?', { lang: 'en' }, { findPlaces: find, getPlace: async () => null, geoEntities, ask: async (_s, u) => { told = u; return { answer: 'About 4.4 million.', followUps: [] }; } });
  assert.doesNotMatch(told, /## GeoKG geo-entities/, 'the gazetteer already resolved Nairobi');
  assert.match(told, /## Platform knowledge that names these places[^\n]*\nNairobi: Nairobi stops sample \[gc:data\/upload\.nairobi-stops, Dataset\]; Spatial access to hospitals \(2SFCA\) \[case:spatial-access, CaseStudy\]/);
});

test('a retrieval lists matching cards', async () => {
  const r = await answer('retrieval', 'Is there population data?', { lang: 'en', topic: 'population' }, { findPlaces: find, getPlace: async () => null, ask: null });
  assert.equal(r.intent, 'retrieval');
  assert.ok(r.hits.some((h) => h.kind === 'card'), 'population cards are found');
  assert.match(r.text, /GeoCards? on the platform match(es)? “population”/);
});

test('the next message completes an incomplete task instead of starting over', async () => {
  const prev = parseTaskRules('population density by district', {}, 'en', { places: [] });
  assert.equal(prev.area.status, 'missing');
  const t = await supplementTask(prev, 'in Nairobi', {}, 'en', find);
  assert.ok(t, 'the place completes the task');
  assert.equal(t!.goal.value, 'indicator.population_density');
  assert.equal(t!.area.value?.name, 'Nairobi');
  assert.match(t!.utterance, /→ in Nairobi/);
  assert.equal(await supplementTask(prev, 'What is NDVI?', {}, 'en', find), null, 'a question about something else is not merged');
  const done = parseTaskRules('population density by district in Nairobi', {}, 'en', { places: [NAIROBI] });
  assert.equal(await supplementTask(done, 'in Nairobi', {}, 'en', find), null, 'a complete task is not supplemented');
});

test('a place name is not a goal: "Belt and Road" is a group of countries, not the roads indicator', async () => {
  const { withoutPlaces } = await import('./taskparse.ts');
  const group: Place = { ...BRI, name_en: 'Belt and Road Initiative countries' };
  assert.equal(withoutPlaces('What are the Belt and Road countries?', [group]).replace(/\s+/g, ' '), 'What are the countries?');
  assert.equal(withoutPlaces('Road density in Belt and Road countries', [group]).replace(/\s+/g, ' ').trim(), 'Road density in countries');
  assert.equal(intent('What are the Belt and Road countries?', [group]), 'query');
  const { topicOf } = await import('./intent.ts');
  assert.equal(topicOf('Is there rainfall data for Kenya?', [{ ...NAIROBI, name_en: 'Kenya', name_zh: '肯尼亚' }]), 'rainfall');
  assert.equal(topicOf('有没有公交站点数据', []), '公交站点');
  assert.equal(topicOf('What is NDVI?', []), 'NDVI');
});

test('grid cells are a zone level', () => {
  const t = parseTaskRules('population density by grid in Nairobi', {}, 'en', { places: [NAIROBI] });
  assert.equal(t.outputs.value?.find((o) => o.groupBy)?.groupBy, 'zone.grid');
});

test('failures are explained with a cause, suggestions and actions', async () => {
  const cap = await diagnose({ stage: 'run', message: 'area spans 31 countries; admin level 2 is served for at most 8 at a time', groupBy: 'admin.boundary.l2', lang: 'en' }, null);
  assert.equal(cap.by, 'rules');
  assert.match(cap.cause, /31 countries/);
  assert.deepEqual(cap.actions.map((a) => a.action.kind), ['level', 'draw_box']);
  assert.deepEqual(cap.actions[0].action, { kind: 'level', concept: 'admin.boundary.l1' });

  const none = await diagnose({ stage: 'run', message: 'gc:data/ggpg.gb-adm3: no features in the requested area (geoBoundaries gbOpen ADM3 (—; licence —), centre inside the request bbox; no ADM3 for SSD)', lang: 'zh-CN', groupBy: 'admin.boundary.l3' }, null);
  assert.match(none.cause, /没有开放的行政边界/);
  assert.deepEqual(none.actions[0].action, { kind: 'draw_box', grid: true });

  const odd = await diagnose({ stage: 'run', message: 'quaternion underflow in step s4', lang: 'en' }, null);
  assert.equal(odd.by, 'none');
  assert.match(odd.cause, /quaternion underflow/);

  const llm = await diagnose({ stage: 'run', message: 'quaternion underflow in step s4', lang: 'en' }, async () => ({ cause: 'A numerical error in the operator.', suggestions: ['Use a smaller area.'], boxHelps: true }));
  assert.equal(llm.by, 'llm');
  assert.deepEqual(llm.actions.map((a) => a.action.kind), ['draw_box', 'retry']);
});

test('road density is its own goal: a bare "density" does not mean population density', async () => {
  const { matchGoal, withoutPlaces } = await import('./taskparse.ts');
  const group: Place = { ...BRI, name_en: 'Belt and Road Initiative countries' };
  const goal = (u: string) => matchGoal(withoutPlaces(u, [group]))?.id;
  assert.equal(goal('Road density in Belt and Road countries'), 'indicator.road_density');
  assert.equal(goal('一带一路国家的道路密度'), 'indicator.road_density');
  assert.equal(goal('武汉各区路网密度'), 'indicator.road_density');
  assert.equal(goal('population density by district'), 'indicator.population_density');
  assert.equal(goal('人口密度'), 'indicator.population_density');
  assert.equal(goal('What is the density?'), undefined);
  const t = parseTaskRules('road density by district in Nairobi', {}, 'en', { places: [NAIROBI] });
  assert.equal(t.outputs.value?.[0].semantic, 'transport.road_density');
  assert.ok(t.acceptance.some((a) => a.check === 'checks:length.bounded'));
});

test('when the area fits, a detailed source that takes only small requests beats a generalised world layer', async () => {
  const { sourceRanking } = await import('./template.ts');
  const t = parseTaskRules('road density by district in Nairobi', {}, 'en', { places: [NAIROBI] });
  const { fit } = sourceRanking(t);
  const base = { id: 'x', type: 'data', discoverable: { coverage: { bbox: [-180, -90, 180, 90] } }, invocable: { binding: { protocol: 'geomcp', uri: 'geomcp://n/x' }, inputs: [], params: [], outputs: [{ name: 'roads', kind: 'vector', geometry: 'line', semantic: 'transport.road' }] } };
  const world = base as unknown as Parameters<typeof fit>[0];
  const osm = { ...base, invocable: { ...base.invocable, maxAreaDeg2: 1 } } as unknown as Parameters<typeof fit>[0];
  assert.ok(fit(osm) > fit(world), 'OSM main roads for a city, not Natural Earth 1:10m');
  const big = parseTaskRules('road density by province in Kenya', {}, 'en', { places: [{ ...NAIROBI, key: 'ne0:KEN', kind: 'country', name_en: 'Kenya', name_zh: '肯尼亚', admin_level: 0, bbox: [33.9, -4.7, 41.9, 5.0] }] });
  assert.equal(sourceRanking(big).fit(osm), -Infinity, 'too large an area for the OSM query');
});

test('"What is X?" without a model says how the platform computes X, from the card that makes it', async () => {
  const r = await answer('query', 'What is population density?', { lang: 'en' }, { findPlaces: find, getPlace: async () => null, ask: null });
  assert.match(r.text, /How the platform computes it \(Population density by zone\): People per km²/);
  assert.doesNotMatch(r.text, /GeoKG concept “population count”/, 'only the concept the question names');
  const zh = await answer('query', '什么是路网密度？', { lang: 'zh-CN' }, { findPlaces: find, getPlace: async () => null, ask: null });
  assert.match(zh.text, /平台的计算方式（分区路网密度）/);
});

test('a model failure is explained as one: the rules read the message, and the key or quota is what to fix', async () => {
  const key = await diagnose({ stage: 'parse', message: 'Qwen 401: Incorrect API key provided.', lang: 'en', source: 'llm', provider: 'Qwen' }, null);
  assert.equal(key.by, 'rules');
  assert.equal(key.source, 'llm');
  assert.match(key.cause, /Qwen rejected its API key, so this message was read by the rule-based parser/);
  assert.deepEqual(key.actions.map((a) => a.action), [{ kind: 'open', page: 'network' }]);
  const quota = await diagnose({ stage: 'parse', message: 'Qwen 429: Requests rate limit exceeded', lang: 'zh-CN', source: 'llm', provider: 'Qwen' }, null);
  assert.match(quota.cause, /繁忙或账户额度已用完/);
  const odd = await diagnose({ stage: 'parse', message: 'Qwen: unexpected end of JSON', lang: 'en', source: 'llm', provider: 'Qwen' }, async () => { throw new Error('the model must not be asked about its own failure'); });
  assert.match(odd.cause, /Qwen returned an error/);
  const node = await diagnose({ stage: 'run', message: 'gc:data/oge.x: 401 not signed in to OGE', lang: 'en' }, null);
  assert.match(node.cause, /The service refused the request/, 'a node\'s 401 keeps the node advice');
});
