import { test } from 'node:test';
import assert from 'node:assert/strict';

process.env.GH_PEERS = 'geokg=http://127.0.0.1:9';
const { search, registerProvider, providerIds } = await import('./index.ts');
await import('./providers.ts');

test('one search asks every source and groups what it finds by kind', async () => {
  const r = await search({ q: 'population density' });
  assert.ok(r.hits.some((h) => h.kind === 'card'), 'cards are found');
  assert.ok(r.hits.some((h) => h.kind === 'knowledge'), 'knowledge is found');
  assert.ok(!r.hits.some((h) => h.kind === 'resource'), 'open resources are leads: only when asked for');
  const kinds = r.hits.map((h) => h.kind);
  assert.deepEqual(kinds, [...kinds].sort((a, b) => ['card', 'place', 'knowledge', 'resource'].indexOf(a) - ['card', 'place', 'knowledge', 'resource'].indexOf(b)));
  assert.ok(r.concepts.length > 0);
});

test('a source that is down is reported and the others still answer', async () => {
  const r = await search({ q: 'population' });
  assert.ok(r.errors.geokg, 'the GeoKG node is unreachable in tests');
  assert.ok(r.hits.length > 0);
});

test('kinds narrow the search; a new source is one provider', async () => {
  const only = await search({ q: 'population', kinds: ['card'] });
  assert.ok(only.hits.length > 0 && only.hits.every((h) => h.kind === 'card'));
  registerProvider({ id: 'notes', kinds: ['knowledge'], search: (c) => [{ kind: 'knowledge', id: 'note:1', type: 'Note', name: `A note on ${c.q}`, score: 1, from: 'notes' }] });
  assert.ok(providerIds().includes('notes'));
  const r = await search({ q: 'zzzunmatched', kinds: ['knowledge'] });
  assert.deepEqual(r.hits.map((h) => h.id), ['note:1']);
});
