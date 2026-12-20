import { test } from 'node:test';
import assert from 'node:assert/strict';
import { expertSkills, matchSkills, skillCautions, skillText } from './index.ts';
import { expertiseFor, interpreterSkills, plannerSkills } from './prompt.ts';
import { goalById, parseTaskRules } from '../planner/taskparse.ts';
import { understand } from '../planner/understand.ts';
import { getCard } from '../store.ts';

test('expert skills: ten fields, each complete, naming only goals and operators the platform has', () => {
  const all = expertSkills();
  assert.equal(all.length, 10);
  assert.equal(new Set(all.map((s) => s.id)).size, 10);
  for (const s of all) {
    assert.ok(s.name.en && s.name['zh-CN'] && s.name['zh-CN'] !== s.name.en, `${s.id}: names in both languages`);
    assert.ok(s.keywords.length >= 10 && s.keywordsZh.length >= 10, `${s.id}: words in both languages`);
    for (const h of ['How an expert reads the request', 'Method', 'Defaults', 'Cautions', 'Ask only when']) assert.match(s.body, new RegExp(`## ${h}\\n`), `${s.id}: section "${h}"`);
    // Goals served by peers ("kg:…") come and go with their nodes; the platform's own must exist.
    for (const g of s.goals.filter((g) => !g.startsWith('kg:'))) assert.ok(goalById(g), `${s.id}: goal ${g} exists`);
    for (const o of s.operators) assert.ok(getCard(o), `${s.id}: operator ${o} exists`);
    assert.ok(skillCautions(s).includes(s.name.en));
  }
  // The text given to a model lists only what exists: an unknown goal is left out, not passed on.
  const text = skillText({ ...all[0], goals: ['indicator.population', 'indicator.no_such_thing'] }, { goal: (id) => goalById(id)?.label.en });
  assert.match(text, /indicator\.population \(/);
  assert.doesNotMatch(text, /no_such_thing/);
});

test('expert skills: the field of a request is found from its words, in English and Chinese', () => {
  const field = (q: string) => matchSkills(q)[0]?.skill.id ?? null;
  const cases: [string, string | null][] = [
    ['Where should we build a golf course near Wuhan?', 'commercial-real-estate'],
    ['新开一家咖啡店选址 上海', 'commercial-real-estate'],
    ['武汉各区公交站点500米覆盖率', 'transport-smart-city'],
    ['Population exposed to a 100-year flood in Bangladesh by district', 'disaster-emergency'],
    ['洪水淹没影响了多少人口', 'disaster-emergency'],
    ['Which countries in Africa have low life expectancy and few physicians?', 'public-health-services'],
    ['hospitals per 100,000 people in Rwanda by district', 'public-health-services'],
    ['湖北省2015到2023年植被覆盖变化', 'eco-environment'],
    ['Best places for a solar farm in Kenya', 'energy-mineral-geology'],
    ['Rainfall in Ethiopia in July 2023 by region', 'hydro-meteo-ocean'],
    ['长江流域的水资源情况', 'hydro-meteo-ocean'],
    ['Reproject this layer to UTM', 'surveying-mapping'],
    ['Maize crop condition in Zambia this season', 'agri-forestry'],
    ['适宜建设用地评价 武汉', 'spatial-planning'],
    ['GDP per capita of Belt and Road countries', null],
    ['那亚洲呢？', null],
  ];
  for (const [q, want] of cases) assert.equal(field(q), want, q);
  // A word inside another word is not a hit ("port" in "report", "mine" in "determine").
  assert.equal(field('Determine and report the population of France'), null);
  // A goal only one field uses points to that field when the words do not.
  assert.equal(matchSkills('by district', { goals: ['flood.exposure'] })[0]?.skill.id, 'disaster-emergency');
});

test('expert skills: recorded on the task and given to the interpreter and the planner', () => {
  const map = { bbox: null, selection: null } as never;
  const task = understand(parseTaskRules('Population exposed to a 100-year flood in Wuhan by district', map, 'en', { places: [] }));
  assert.deepEqual(task.expertise, ['disaster-emergency']);
  assert.match(plannerSkills(task), /Risk = hazard × exposure × vulnerability/);
  // The model's choice of field wins when it names a known one; an unknown name is ignored.
  assert.deepEqual(expertiseFor(task, 'public-health-services'), ['public-health-services']);
  assert.deepEqual(expertiseFor(task, 'astrology'), ['disaster-emergency']);
  // The interpreter sees every field, and the matching skill in full.
  const p = interpreterSkills('武汉各区公交站点500米覆盖率');
  assert.match(p, /disaster-emergency: Disaster Emergency Management/);
  assert.match(p, /Expert skill: Transportation, Logistics and Smart Cities/);
  assert.match(p, /accessibility\.transit_coverage \(/);
  // A follow-up that says nothing itself takes the field of the conversation.
  assert.match(interpreterSkills('那亚洲呢？', 'Which countries in Africa have few hospitals per 100,000 people?'), /Expert skill: Public Health/);
  // A task of no field stays without one.
  assert.equal(understand(parseTaskRules('GDP per capita by country in Asia', map, 'en', { places: [] })).expertise, undefined);
});
