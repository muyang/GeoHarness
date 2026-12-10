import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardRef, toCardRef } from './ref.ts';

test('data refs can pin their own period', () => {
  assert.deepEqual(cardRef('card:gc:data/x'), { id: 'gc:data/x' });
  assert.deepEqual(cardRef('card:gc:data/x@2010'), { id: 'gc:data/x', period: { start: '2010-01-01', end: '2010-12-31' }, raw: '2010' });
  assert.equal(cardRef('card:gc:data/x@latest')!.period, 'latest');
  assert.deepEqual(cardRef('card:gc:data/x@2015-03-01/2015-05-31')!.period, { start: '2015-03-01', end: '2015-05-31' });
  // Not a period: stays part of the id, so it fails loudly as an unknown card instead of being read for a guessed time.
  assert.equal(cardRef('card:gc:data/x@soon')!.id, 'gc:data/x@soon');
  assert.equal(cardRef('step:s1.table'), null);
  assert.equal(toCardRef('gc:data/x', { start: '2010-01-01', end: '2010-12-31' }), 'card:gc:data/x@2010');
});
