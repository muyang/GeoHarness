import { test } from 'node:test';
import assert from 'node:assert/strict';

const { parseTaskRules } = await import('./taskparse.ts');
const { understand, consistency, scopeOf, intentOf } = await import('./understand.ts');
const { TaskSpec } = await import('../../shared/schema/index.ts');

const read = (q: string, lang = 'en') => understand(parseTaskRules(q, {}, lang));

test('the kind of question is read from the task, not only its words', () => {
  assert.equal(intentOf(parseTaskRules('hospitals in Central Wuhan', { selection: 'Central Wuhan', bbox: [114.2, 30.5, 114.4, 30.66] }, 'en')).ask, 'show');
  assert.equal(read('Population by district').intent?.ask, 'measure');
  assert.equal(read('Top 5 districts by population').intent?.ask, 'rank');
  assert.equal(read('Hospitals per 100,000 people by district').intent?.ask, 'measure');
  assert.equal(read('How did population change between 2010 and 2020 by district?').intent?.ask, 'change');
});

test('a task with nothing to compute yet is in its exploring phase', () => {
  const t = read('what can I do here?');
  assert.equal(t.intent?.phase, 'explore');
  assert.equal(read('Population by district').intent?.phase === 'defined' || read('Population by district').area.status === 'missing', true);
});

test('scope: one answer stays a chat; many countries by district, many years or many questions become work', () => {
  const one = read('Population by district');
  assert.equal(one.scope?.level, 'chat');
  const base = parseTaskRules('Population by district', {}, 'en');
  const many = { ...base, area: { ...base.area, value: { name: 'East Africa', bbox: [29, -12, 42, 5] as [number, number, number, number], countries: ['KEN', 'UGA', 'TZA', 'RWA', 'BDI', 'ETH', 'SOM', 'SSD'] } } };
  const s = scopeOf(many);
  assert.equal(s.level, 'work');
  assert.deepEqual(s.split, { by: 'place', values: ['KEN', 'UGA', 'TZA', 'RWA', 'BDI', 'ETH', 'SOM', 'SSD'] });
  assert.ok(s.reasons[0].en.includes('8 countries'));
  // The same countries compared country by country are one table.
  const perCountry = { ...many, outputs: { ...many.outputs, value: [{ semantic: 'population.count', form: 'table' as const, groupBy: 'admin.boundary.l0' }] } };
  assert.equal(scopeOf(perCountry).level, 'chat');
  assert.equal(scopeOf(base, { parts: 3, plan: { id: 'p', taskId: 't', steps: Array.from({ length: 9 }, (_, i) => ({ id: `s${i}`, cardId: 'c', inputs: {}, params: {} })), assumptions: [], createdAt: '' } as never }).level, 'work');
});

test('consistency: a rate, a year or a top-N in the message that the task lost is reported', () => {
  const base = parseTaskRules('Population by district', {}, 'en');
  const lostRate = { ...base, utterance: 'Hospitals per 100,000 people by district', goal: { ...base.goal, value: 'indicator.population' } };
  assert.match(consistency(lostRate)[0], /asks for a rate/);
  assert.deepEqual(consistency(parseTaskRules('Hospitals per 100,000 people by district', {}, 'en')), []);
  assert.deepEqual(consistency(parseTaskRules('Population density by district', {}, 'en')), []);
  const lostYear = { ...base, utterance: 'Population by district in 2015', time: { ...base.time, value: { start: '2020-01-01', end: '2020-12-31' } } };
  assert.match(consistency(lostYear).join(' '), /mentions 2015/);
  const lostTop = { ...base, utterance: 'top 5 districts by population' };
  assert.match(consistency(lostTop).join(' '), /top or bottom few/);
});

test('an understood task still validates, keeps its relation, and takes its country from its place', () => {
  const base = parseTaskRules('Population by district', {}, 'en');
  const t = understand({ ...base, area: { ...base.area, value: { name: 'Kenya', bbox: [33.9, -4.7, 41.9, 5.5], place: 'ne0:KEN' } } }, { relation: { kind: 'follow_up', of: 'task_1' } });
  assert.equal(t.area.value?.iso3, 'KEN');
  assert.deepEqual(t.relation, { kind: 'follow_up', of: 'task_1' });
  assert.ok(TaskSpec.safeParse(t).success);
  assert.deepEqual(understand(t).interpretation?.checks, t.interpretation?.checks);
});
