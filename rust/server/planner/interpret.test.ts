import { test } from 'node:test';
import assert from 'node:assert/strict';

// The model is stubbed (no key in tests): these check what the platform does with its reading — the gazetteer
// resolves the area, the rules build and check the task — and what the model is told.
delete process.env.ANTHROPIC_API_KEY;
const { parseTaskRules } = await import('./taskparse.ts');
const { build, interpret, prompt } = await import('./interpret.ts');
type I = import('./interpret.ts').Interpretation;
const { loadPeerCatalogs, findPlaces, getPlace, listGroups } = await import('../peers.ts');
const { allCards } = await import('../store.ts');
await loadPeerCatalogs().catch(() => {});
const ggpg = allCards().some((c) => c.id === 'gc:data/ggpg.wb-life-expectancy') && (await getPlace('grp:G7').catch(() => null)) !== null;
const live = { skip: ggpg ? false : 'GGPG node (catalogue, gazetteer with country groups) not reachable' };

const deps = { findPlaces, getPlace, map: {}, lang: 'zh-CN' };
const reading = (o: Partial<I>): I => ({ kind: 'new', topic: '', canonical: '', parts: [], goal: 'unknown', criteria: [], area: { kind: 'none', name: '', countries: [] }, level: 'auto', select: { rule: 'none', value: 0 }, question: '', assumptions: [], ...o });
const LE = 'kg:health.life_expectancy', GDP = 'indicator.gdp_per_capita';

test('"那亚洲呢？" after the Africa ranking: the same ranking for Asia', live, async () => {
  const prev = parseTaskRules('非洲哪些国家预期寿命低且人均 GDP 低？前10', {}, 'zh-CN', { places: await findPlaces('非洲哪些国家预期寿命低且人均 GDP 低？前10') });
  const r = await build(reading({ kind: 'follow_up', canonical: 'Which countries in Asia have low life expectancy and low GDP per capita? Top 10', criteria: [{ goal: LE, direction: 'low' }, { goal: GDP, direction: 'low' }], area: { kind: 'region', name: 'Asia', countries: [] }, level: 'country', select: { rule: 'top_n', value: 10 } }), { utterance: '那亚洲呢？', prev }, deps);
  assert.equal(r.kind, 'task');
  if (r.kind !== 'task') return;
  assert.equal(r.followUp, true);
  assert.equal(r.task.goal.value, 'composite.score');
  assert.equal(r.task.area.value?.name, '亚洲');
  assert.deepEqual(r.task.composite?.value?.criteria.map((c) => `${c.goal}:${c.direction}`), [`${LE}:low`, `${GDP}:low`]);
  assert.deepEqual(r.task.composite?.value?.select, { rule: 'top_n', value: 10 });
  assert.equal(r.task.interpretation?.by, 'llm');
  assert.match(r.task.utterance, /非洲.*→ 那亚洲呢/);
});

test('Belt and Road countries: the gazetteer group with its 150 members and source', live, async () => {
  const q = '一带一路国家人口密度高但公交覆盖率低的国家有哪些';
  const r = await build(reading({ canonical: 'Which Belt and Road countries have high population density and low bus transit coverage?', criteria: [{ goal: 'indicator.population_density', direction: 'high' }, { goal: 'accessibility.transit_coverage', direction: 'low' }], area: { kind: 'group', name: 'Belt and Road', countries: [] }, level: 'country' }), { utterance: q }, deps);
  assert.equal(r.kind, 'task');
  if (r.kind !== 'task') return;
  assert.equal(r.task.area.value?.place, 'grp:BRI');
  assert.equal(r.task.area.value?.countries?.length, 150);
  assert.match(r.task.area.note?.['zh-CN'] ?? '', /Green Finance/);
  assert.notEqual(r.task.area.value?.name, 'Central Wuhan');
});

test('"这些国家的人口呢": the countries the last answer selected become the area', live, async () => {
  const prev = parseTaskRules('非洲哪些国家预期寿命低且人均 GDP 低？前10', {}, 'zh-CN');
  const selection = { countries: ['NGA', 'TCD', 'CAF'], names: ['Nigeria', 'Chad', 'Central African Republic'] };
  const r = await build(reading({ kind: 'follow_up', canonical: 'Population of Nigeria, Chad and Central African Republic by country', goal: 'indicator.population', area: { kind: 'previous_selection', name: '', countries: [] }, level: 'country' }), { utterance: '这些国家的人口呢', prev, selection }, deps);
  assert.equal(r.kind, 'task');
  if (r.kind !== 'task') return;
  assert.deepEqual(r.task.area.value?.countries, ['NGA', 'TCD', 'CAF']);
  assert.equal(r.task.area.value?.place, 'iso:NGA,TCD,CAF');
});

test('the rules check the model: invented goals dropped, a written top-N kept', live, async () => {
  const r = await build(reading({ canonical: 'Which countries in Africa have low life expectancy and low GDP per capita? Top 5', criteria: [{ goal: LE, direction: 'low' }, { goal: GDP, direction: 'low' }, { goal: 'kg:made.up', direction: 'high' }], area: { kind: 'region', name: 'Africa', countries: [] }, select: { rule: 'top_n', value: 5 } }), { utterance: '非洲哪些国家预期寿命低且人均GDP低？前10' }, deps);
  assert.equal(r.kind, 'task');
  if (r.kind !== 'task') return;
  assert.deepEqual(r.task.composite?.value?.select, { rule: 'top_n', value: 10 });
  assert.ok(r.task.interpretation?.checks.some((c) => c.includes('kg:made.up')));
  assert.ok(r.task.interpretation?.checks.some((c) => c.includes('10')));
});

test('a group the gazetteer lacks: the model\'s member list, marked as an assumption to check', live, async () => {
  const r = await build(reading({ canonical: 'GDP per capita of Commonwealth countries', goal: GDP, area: { kind: 'group', name: 'Commonwealth', countries: ['GBR', 'CAN', 'AUS', 'IND', 'XXX'] } }), { utterance: '英联邦国家人均GDP' }, deps);
  assert.equal(r.kind, 'task');
  if (r.kind !== 'task') return;
  assert.deepEqual(r.task.area.value?.countries, ['GBR', 'CAN', 'AUS', 'IND']);
  assert.ok(r.task.interpretation?.checks.some((c) => /知识|knowledge/.test(c)));
});

test('view-only and clarify answers do not start a task', live, async () => {
  const prev = parseTaskRules('非洲哪些国家预期寿命低且人均 GDP 低？前10', {}, 'zh-CN');
  assert.equal((await build(reading({ kind: 'view_only' }), { utterance: '只在地图上显示这10个国家', prev }, deps)).kind, 'view');
  const c = await build(reading({ kind: 'clarify', question: '按哪一年比较？' }), { utterance: '比较一下' }, deps);
  assert.deepEqual(c, { kind: 'clarify', question: '按哪一年比较？' });
});

test('the model is told the conversation, the previous task and selection, and the platform\'s knowledge', live, async () => {
  const prev = parseTaskRules('非洲哪些国家预期寿命低且人均 GDP 低？前10', {}, 'zh-CN');
  const groups = await listGroups();
  const p = prompt({ utterance: '那亚洲呢？', history: [{ role: 'user', text: '非洲哪些国家预期寿命低且人均 GDP 低？前10' }, { role: 'agent', text: 'Run finished' }], prev, selection: { countries: ['NGA'], names: ['Nigeria'] }, rules: null, groups });
  assert.match(p.user, /非洲哪些国家/);
  assert.match(p.user, /Previous task/);
  assert.match(p.user, /Nigeria \(ISO3: NGA\)/);
  assert.match(p.system, new RegExp(GDP.replace('.', '\\.')));
  assert.match(p.system, /transit\.stop \(transit stop\): Central Wuhan only/); // bus stops cover one city: the model must know
  assert.match(p.system, /Belt and Road/);
  let seen = '';
  const r = await interpret({ utterance: '那亚洲呢？', history: [], prev, groups }, deps, async (s, u) => { seen = s + u; return null; });
  assert.equal(r, null);
  assert.ok(seen.length > 1000);
});

test('the model restates, the user\'s own message decides: map area, ratio and feature form are kept', live, async () => {
  // 1. An area chosen on the map, a ratio of two indicators: the model names the city and one goal.
  const map = { selection: 'Central Wuhan', bbox: [114.2, 30.5, 114.4, 30.66] as [number, number, number, number], iso3: 'CHN' };
  const q = 'Hospitals per 100,000 people by district';
  const rules = parseTaskRules(q, map, 'en', { places: await findPlaces(q) });
  assert.equal(rules.goal.value, 'composite.ratio');
  const r = await build(reading({ canonical: 'What is the number of hospitals per 100,000 people in each district of Central Wuhan?', goal: 'indicator.population', area: { kind: 'place', name: 'Wuhan', countries: [] }, level: 'district' }), { utterance: q, rules }, { ...deps, map, lang: 'en' });
  assert.equal(r.kind, 'task');
  if (r.kind !== 'task') return;
  assert.equal(r.task.goal.value, 'composite.ratio');
  assert.deepEqual(r.task.area.value?.bbox, map.bbox);
  assert.equal(r.task.area.source, 'map');
  assert.ok(r.task.interpretation?.checks.some((c) => /chosen on the map/.test(c)));
  // 2. Features asked for plainly stay features, however the model rewords the question.
  const k = 'hospitals in Kigali';
  const kr = parseTaskRules(k, {}, 'en', { places: await findPlaces(k) });
  const f = await build(reading({ canonical: 'How many hospitals are there in Kigali, counted per administrative subdivision?', goal: 'indicator.hospitals', level: 'district', area: { kind: 'place', name: 'Kigali', countries: [] } }), { utterance: k, rules: kr }, { ...deps, lang: 'en' });
  assert.equal(f.kind, 'task');
  if (f.kind !== 'task') return;
  assert.equal(f.task.outputs.value?.[0].form, 'vector');
  assert.equal(f.task.area.value?.name, 'Kigali');
  // …and a place named in the message still wins over the map.
  const n = await build(reading({ canonical: 'Hospitals in Kigali', goal: 'indicator.hospitals', area: { kind: 'place', name: 'Kigali', countries: [] } }), { utterance: k, rules: kr }, { ...deps, map, lang: 'en' });
  assert.equal(n.kind === 'task' && n.task.area.value?.name, 'Kigali');
});

test('a correction that names no indicator keeps the previous criteria; "use the box, not admin polygons" means grid cells', live, async () => {
  const map = { bbox: [-74.317, 40.475, -73.628, 40.914] as [number, number, number, number], selection: 'box', iso3: 'USA' };
  const q = 'Which districts have low slope and high NDVI and low population density?';
  const prev = parseTaskRules(q, map, 'en', {});
  assert.equal(prev.goal.value, 'composite.score');
  const before = prev.composite?.value?.criteria.map((c) => c.goal);
  // The model once answered this with a "study table" goal, which is not a goal any more.
  const r = await build(reading({ kind: 'follow_up', canonical: 'Assess the map-selected box using the drawn bounding box itself as the analysis boundary instead of administrative polygons.', goal: 'kg:study.table', area: { kind: 'previous_area', name: '', countries: [] } }), { utterance: '所有涉及vector边界数据不用adm polygon，使用框选范围', prev }, { ...deps, map });
  assert.equal(r.kind, 'task');
  if (r.kind !== 'task') return;
  assert.equal(r.task.goal.value, 'composite.score');
  assert.deepEqual(r.task.composite?.value?.criteria.map((c) => c.goal), before);
  assert.equal(r.task.outputs.value?.find((o) => o.groupBy)?.groupBy, 'zone.grid');
});
