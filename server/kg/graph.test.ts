import { test } from 'node:test';
import assert from 'node:assert/strict';

// GeoKG: the graph is built from cards, concepts, task templates, peer case studies (with papers) and the curated GIS
// knowledge; retrieval grounds answers, searches and plans in it. Case-study goals and zone levels for them.
delete process.env.ANTHROPIC_API_KEY;
const { setKnowledge } = await import('../peers.ts');
const { graph, retrieve, methodFor, stats, overview } = await import('./graph.ts');
const { RELATIONS, CLASSES } = await import('./ontology.ts');
const { parseTaskRules } = await import('../planner/taskparse.ts');
const { intentOf, answer } = await import('../planner/intent.ts');
type Place = import('../peers.ts').Place;

// A peer's published case study (as GGPGNode's catalog.knowledge sends it), bound to seed cards.
setKnowledge('test-peer', {
  cases: [{
    id: 'rural-access-index', sdg: '9.1.1', concept: 'accessibility.rural_access', goal: 'indicator.rural_access',
    name: { en: 'Rural Access Index (SDG 9.1.1)', 'zh-CN': '农村道路可达性指数（SDG 9.1.1）' },
    summary: { en: 'Share of the rural population within 2 km of an all-season road.', 'zh-CN': '居住在全天候道路 2 公里范围内的农村人口比例。' },
    steps: [{ en: 'Gridded population' }, { en: '2 km road buffer' }], papers: ['10.1596/1813-9450-7876'], data: ['gc:data/worldpop-2020'],
    operators: ['gc:operator/access-share'], example: { en: 'Rural access index by county in Kenya', 'zh-CN': '肯尼亚各县农村道路可达性指数' },
    caveats: { en: 'Road layers stand in for all-season roads.' },
  }],
  papers: [{ doi: '10.1596/1813-9450-7876', url: 'https://doi.org/10.1596/1813-9450-7876', title: 'New Rural Access Index: Main Determinants and Correlation to Poverty', authors: 'Iimi A, Ahmed F', year: 2016, venue: 'World Bank Policy Research Working Paper 7876' }],
  data_papers: {},
  candidates: {
    datasets: [{ id: '10.5281/zenodo.1', source: 'zenodo', theme: 'cropland', title: 'Global cropland extent fractions 2000-2022 at 250 m', doi: '10.5281/zenodo.1',
      url: 'https://doi.org/10.5281/zenodo.1', status: 'needs-review', reasons: ['no paper DOI documents it'], licence: 'cc-by-sa-4.0', papers: [] }],
    papers: [{ id: '10.1038/s43016-021-00429-z', source: 'openalex', theme: 'cropland', title: 'Global maps of cropland extent and change', doi: '10.1038/s43016-021-00429-z',
      url: 'https://doi.org/10.1038/s43016-021-00429-z', status: 'case-candidate', year: 2021, cited_by: 1355 }],
  },
});

test('the graph is typed by the ontology and links a case study to its method, operator, data and paper', () => {
  const g = graph();
  for (const n of g.nodes.values()) assert.ok(n.cls in CLASSES, `${n.id}: unknown class ${n.cls}`);
  for (const e of g.edges) assert.ok(e.p in RELATIONS, `unknown relation ${e.p}`);
  const out = (id: string, p: string) => g.edges.filter((e) => e.s === id && e.p === p).map((e) => e.o);
  assert.deepEqual(out('case:rural-access-index', 'cites'), ['doi:10.1596/1813-9450-7876']);
  assert.ok(out('case:rural-access-index', 'implementedBy').includes('gc:operator/access-share'));
  assert.ok(out('case:rural-access-index', 'answers').includes('concept:accessibility.rural_access'));
  assert.ok(out('case:rural-access-index', 'appliesMethod').includes('gis:method.rural_access_index'), 'the case applies the method its operator implements');
  assert.ok(out('gis:principle.mass_conservation', 'guards').length > 0, 'a principle links to the operators that report its check');
  const s = stats();
  assert.ok(s.classes.Method >= 10 && s.classes.Pitfall >= 8 && s.classes.CaseStudy === 1);
});

test('retrieval: words pick seeds, the graph adds what they link to; English and Chinese', () => {
  const r = retrieve('rural access index');
  assert.equal(r.cases[0]?.id, 'case:rural-access-index');
  assert.ok(r.context[0].includes('doi:10.1596/1813-9450-7876'), 'the context cites the paper by DOI');
  assert.ok(r.hits.some((h) => h.node.id === 'gc:operator/access-share'));
  const zh = retrieve('两步移动搜索法是什么', { zh: true });
  assert.equal(zh.knowledge[0]?.id, 'gis:method.2sfca');
  assert.match(zh.context.join('\n'), /两步移动搜索法/);
  assert.equal(retrieve('what is MAUP').knowledge[0]?.id, 'gis:pitfall.maup');
  // One shared word is not relevance: "degrees" does not bring in the Degree of Urbanisation.
  assert.ok(!retrieve('buffer in degrees').knowledge.some((k) => k.id === 'gis:method.degree_of_urbanisation'));
  assert.equal(retrieve('qwzx').hits.length, 0);
});

test('a plan cites the published method its goal follows', () => {
  const m = methodFor('accessibility.rural_access', 'indicator.rural_access');
  assert.equal(m?.case, 'case:rural-access-index');
  assert.equal(m?.papers[0].doi, '10.1596/1813-9450-7876');
  assert.equal(methodFor('terrain.elevation'), undefined);
});

test('answers rest on the GeoKG: the method, its paper, and its example as a next question', async () => {
  const deps = { findPlaces: () => Promise.resolve([] as Place[]), getPlace: () => Promise.resolve(null), ask: null };
  const a = await answer('query', 'How is the rural access index computed?', { lang: 'en' }, deps);
  assert.equal(a.kg?.cases[0]?.id, 'case:rural-access-index');
  assert.match(a.text, /Published method — Rural Access Index/);
  assert.match(a.text, /doi:10\.1596\/1813-9450-7876/);
  assert.ok(a.followUps.includes('Rural access index by county in Kenya'));
  const b = await answer('query', 'Should I average population counts by district?', { lang: 'en' }, deps);
  assert.ok(b.kg?.knowledge.some((k) => k.id === 'gis:principle.counts_vs_density'), JSON.stringify(b.kg?.knowledge.map((k) => k.id)));
});

test('case-study goals, method questions and zone levels', () => {
  const goal = (u: string, places: Place[] = []) => parseTaskRules(u, {}, 'en', { places }).goal.value;
  assert.equal(goal('Share of people exposed to 100-year floods by district in Bangladesh'), 'indicator.flood_exposed_share');
  assert.equal(goal('Rural access index by county'), 'indicator.rural_access');
  assert.equal(goal('Spatial accessibility to hospitals (2SFCA) by sub-county'), 'indicator.spatial_access');
  assert.equal(goal('Share of people within 1 hour of healthcare by state'), 'indicator.healthcare_access');
  assert.equal(goal('Travel time to hospitals by district'), 'indicator.travel_time_healthcare');
  assert.equal(goal('Relative wealth by county'), 'indicator.relative_wealth');
  assert.equal(goal('Urban population share by province'), 'indicator.urban_population_share');
  assert.equal(goal('number of hospitals within each district'), 'indicator.hospitals');
  const KEN: Place = { key: 'ne0:KEN', kind: 'country', name_en: 'Kenya', iso3: 'KEN', admin_level: 0, bbox: [33.9, -4.7, 41.9, 5] };
  const level = (u: string, p: Place) => parseTaskRules(u, {}, 'en', { places: [p] }).outputs.value?.[0]?.groupBy;
  assert.equal(level('Rural access index by county in Kenya', KEN), 'admin.boundary.l1', "Kenya's counties are first-level units");
  assert.equal(level('Rural access index by sub-county in Kenya', KEN), 'admin.boundary.l2');
  assert.equal(level('Population by ward in Kenya', KEN), 'admin.boundary.l4');
  const KIBRA: Place = { key: 'adm:KEN:2:gb:x', kind: 'district', name_en: 'Kibra', iso3: 'KEN', admin_level: 2, bbox: [36.75, -1.32, 36.82, -1.29] };
  assert.equal(level('Population density in Kibra', KIBRA), 'admin.boundary.l3', 'a district splits into the level below it');
  const intent = (u: string) => intentOf(u, parseTaskRules(u, {}, undefined, { places: [] }));
  assert.equal(intent('怎样计算农村道路可达性指数？'), 'query');
  assert.equal(intent('How is the rural access index computed?'), 'query');
  assert.equal(intent('Should I average population counts by district?'), 'query');
  assert.equal(intent('Rural access index by county in Kenya'), 'compute');
});

test('discovered data is findable and labelled, but never planned with or cited as a source', async () => {
  const r = retrieve('global cropland extent map');
  assert.equal(r.discovered[0]?.id, 'cand:10.5281/zenodo.1');
  assert.ok(!r.context.join('\n').includes('zenodo.1'), 'leads are not RAG context');
  assert.ok(!overview().nodes.some((n) => n.props?.candidate), 'the overview shows reviewed knowledge only');
  const deps = { findPlaces: () => Promise.resolve([] as Place[]), getPlace: () => Promise.resolve(null), ask: null };
  const a = await answer('retrieval', 'Find data on global cropland extent', { lang: 'en' }, deps);
  assert.equal(a.kg?.discovered?.[0]?.ready, false);
  assert.match(a.text, /not yet reviewed or on the platform/);
  assert.ok(!(a.hits ?? []).some((c) => c.id.startsWith('cand:')));
});

test('the graph follows the knowledge base: a card changed in place (same count) rebuilds it', async () => {
  const { state } = await import('../store.ts');
  const before = graph();
  const seed = [...before.nodes.values()].find((n) => n.cls === 'Dataset' && n.id.startsWith('gc:data/'))!;
  const { allCards } = await import('../store.ts');
  const card = allCards().find((c) => c.id === seed.id)!;
  state.userCards.push({ ...card, discoverable: { ...card.discoverable, name: { ...card.discoverable.name, en: 'Renamed for the test' } } });
  try {
    assert.equal(allCards().length, [...new Set(allCards().map((c) => c.id))].length, 'the override replaces, it does not add');
    assert.notEqual(graph(), before, 'rebuilt');
    assert.equal(graph().nodes.get(seed.id)!.label.en, 'Renamed for the test');
  } finally { state.userCards.pop(); }
  assert.equal(graph().nodes.get(seed.id)!.label.en, seed.label.en);
});

test('imagery and terrain knowledge is in the graph, tied to concepts, and retrieved for index questions', () => {
  const g = graph();
  for (const id of ['gis:method.spectral_index', 'gis:method.image_composite', 'gis:method.terrain_derivatives', 'gis:principle.phenology', 'gis:pitfall.cloud_gaps', 'gis:pitfall.sensor_change', 'gis:pitfall.ndvi_saturation'])
    assert.ok(g.nodes.has(id), id);
  assert.ok(g.edges.some((e) => e.s === 'gis:method.spectral_index' && e.p === 'cites' && e.o === 'doi:10.1016/0034-4257(79)90013-0'));
  const ids = (q: string) => { const r = retrieve(q); return [...r.hits.map((h) => h.node.id), ...r.knowledge.map((n) => n.id)]; };
  assert.ok(ids('NDVI of a city from satellite imagery').some((x) => x === 'gis:method.spectral_index' || x === 'gis:pitfall.ndvi_saturation'));
  assert.ok(ids('坡度 地形分析').includes('gis:method.terrain_derivatives'));
});
