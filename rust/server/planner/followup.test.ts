import { test } from 'node:test';
import assert from 'node:assert/strict';

delete process.env.ANTHROPIC_API_KEY;
const { parseTaskRules } = await import('./taskparse.ts');
const { aboutResult } = await import('./followup.ts');
const { loadPeerCatalogs } = await import('../peers.ts');

// Country indicators (life expectancy, GDP per capita) come from the GGPG node's catalogue.
const peers = await loadPeerCatalogs().then(() => true, () => false);
const { allCards } = await import('../store.ts');
const ggpg = peers && allCards().some((c) => c.id === 'gc:data/ggpg.wb-life-expectancy');
const live = { skip: ggpg ? false : 'GGPG catalogue not reachable (country indicators)' };

// The question from a user test: a top-10 selection over African countries, then follow-ups about that result.
const prev = parseTaskRules('非洲哪些国家预期寿命低且人均 GDP 低？前10', {}, 'zh-CN');
const about = (u: string) => aboutResult(prev, u, parseTaskRules(u, {}, 'zh-CN'));

test('the top-10 question keeps its selection', live, () => {
  assert.equal(prev.goal.value, 'composite.score');
  assert.deepEqual(prev.composite?.value?.select, { rule: 'top_n', value: 10 });
});

test('"only show these 10 on the map" changes the view, not the task', live, () => {
  for (const u of ['只在地图上显示这10个国家', '地图上只显示这些国家', 'only show these 10 countries on the map', 'zoom to them']) {
    const f = about(u);
    assert.equal(f?.view, 'selection', u);
    assert.equal(f?.task, prev, u);
  }
});

test('a new count re-plans the same question with that count', live, () => {
  for (const [u, n] of [['前20', 20], ['改成前5个', 5], ['top 15 instead', 15]] as const) {
    const f = about(u);
    assert.ok(f && !f.view && !f.unclear, u);
    assert.equal(f!.task.goal.value, 'composite.score');
    assert.deepEqual(f!.task.composite?.value?.select, { rule: 'top_n', value: n });
    assert.deepEqual(f!.task.composite?.value?.criteria, prev.composite?.value?.criteria);
  }
});

test('pointing back without a change keeps the task and asks', live, () => {
  assert.equal(about('这些国家怎么样')?.unclear, true);
});

test('a new question is not taken for a follow-up', live, () => {
  assert.equal(about('武汉各区的人口密度'), null);
});

test('a country group the agent has no list for is asked about, never replaced by Wuhan', live, () => {
  for (const q of ['一带一路国家人口密度高但公交不行覆盖率低的国家有哪些', '一带一路国家人均GDP', 'GDP per capita in G20 countries']) {
    const t = parseTaskRules(q, {}, /[一-龥]/.test(q) ? 'zh-CN' : 'en');
    assert.equal(t.area.blocking, true, q);
    assert.equal(t.area.value, null, q);
  }
});

test('a region named in the question is used for any goal; "那亚洲呢" names Asia', live, async () => {
  const { findPlaces } = await import('../peers.ts');
  for (const [q, name] of [['那亚洲呢？', '亚洲'], ['东南亚各国人均GDP', '东南亚'], ['东南亚人口密度高但公交覆盖率低的地区', '东南亚']] as const) {
    const t = parseTaskRules(q, {}, 'zh-CN', { places: await findPlaces(q).catch(() => []), goal: q.startsWith('那') ? prev.goal.value! : undefined });
    assert.equal(t.area.value?.name, name, q);
    assert.equal(t.area.status, 'explicit', q);
  }
});

test('how many zones a single-indicator answer keeps, and from which end', async () => {
  const { selectOf } = await import('./taskparse.ts');
  assert.deepEqual(selectOf('一带一路国家人均GDP最低的10个国家'), { rule: 'bottom_n', value: 10 });
  assert.deepEqual(selectOf('撒哈拉以南非洲人口最多的5个国家'), { rule: 'top_n', value: 5 });
  assert.deepEqual(selectOf('Top 5 provinces by population in Kenya'), { rule: 'top_n', value: 5 });
  assert.deepEqual(selectOf('the 3 lowest countries by GDP per capita'), { rule: 'bottom_n', value: 3 });
  assert.equal(selectOf('Population by county in Kenya in 2020'), undefined);
});

test('regions are the countries in them, not boxes: Asia does not reach into Africa', live, async () => {
  const { findPlaces, getPlace } = await import('../peers.ts');
  const t = parseTaskRules('亚洲哪些国家预期寿命低且人均 GDP 低？前10', {}, 'zh-CN', { places: await findPlaces('亚洲哪些国家预期寿命低且人均 GDP 低？前10') });
  assert.equal(t.area.value?.place, 'rgn:asia');
  const asia = await getPlace('rgn:asia');
  assert.ok(asia?.members?.includes('CHN') && !asia.members.includes('KEN') && !asia.members.includes('SOM'));
  // Names inside other names do not count: 印度尼西亚 is Indonesia, not West Asia; 拉美国家 is not the USA.
  assert.deepEqual((await findPlaces('印度尼西亚人口')).map((p) => p.key), ['ne0:IDN']);
  assert.deepEqual((await findPlaces('拉美国家人均GDP')).map((p) => p.key), ['rgn:latin-america']);
});
