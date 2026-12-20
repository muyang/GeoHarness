import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classify, withRetry } from './retry.ts';
import { limited } from './limits.ts';
import { criticalPath, runDag, type StepOutcome } from './schedule.ts';
import { GeoMcpError } from './sdk/geonexus.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('errors: "not now" is retried, "not this" is not', () => {
  assert.equal(classify(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' })), 'transient');
  assert.equal(classify(new TypeError('fetch failed')), 'transient');
  assert.equal(classify(new GeoMcpError(2003, 'Overpass: HTTP 504 Gateway Timeout')), 'transient');
  assert.equal(classify(new GeoMcpError(2010, 'quota exceeded')), 'transient');
  assert.equal(classify(new GeoMcpError(2000, 'contract not satisfied: bbox outside coverage')), 'permanent');
  assert.equal(classify(new GeoMcpError(2012, 'request id reused with different parameters')), 'permanent');
  assert.equal(classify(new GeoMcpError(2003, 'column "pop" not found')), 'permanent');
});

test('retry: transient failures are retried with fresh attempts; permanent ones fail at once', async () => {
  const seen: number[] = [];
  const log: string[] = [];
  const v = await withRetry(async (n) => { seen.push(n); if (n < 3) throw new TypeError('fetch failed'); return 'ok'; }, { baseMs: 1 }, (a) => log.push(a.error));
  assert.equal(v, 'ok');
  assert.deepEqual(seen, [1, 2, 3]);
  assert.equal(log.length, 2);
  let calls = 0;
  await assert.rejects(withRetry(async () => { calls++; throw new GeoMcpError(2000, 'contract'); }, { baseMs: 1 }));
  assert.equal(calls, 1);
  calls = 0;
  await assert.rejects(withRetry(async () => { calls++; throw new TypeError('fetch failed'); }, { baseMs: 1, retries: 1 }));
  assert.equal(calls, 2);
});

test('limits: a shared key admits one call at a time across callers', async () => {
  let inFlight = 0, peak = 0;
  const job = () => limited([{ key: 'src:test-overpass', max: 1 }, { key: 'node:test', max: 4 }], async () => { inFlight++; peak = Math.max(peak, inFlight); await sleep(10); inFlight--; });
  await Promise.all([job(), job(), job()]);
  assert.equal(peak, 1);
  peak = 0;
  await Promise.all([1, 2, 3, 4, 5, 6].map(() => limited([{ key: 'node:test2', max: 3 }], async () => { inFlight++; peak = Math.max(peak, inFlight); await sleep(10); inFlight--; })));
  assert.equal(peak, 3);
});

test('scheduler: independent branches run together; a failure skips only what needs it', async () => {
  // a ─┬─ b ─┐
  //    └─ c ─┴─ d        e (independent)        f ← b
  const graph = [{ id: 'a', deps: [] }, { id: 'b', deps: ['a'] }, { id: 'c', deps: ['a'] }, { id: 'd', deps: ['b', 'c'] }, { id: 'e', deps: [] }, { id: 'f', deps: ['b'] }];
  const started: Record<string, number> = {};
  const skipped: Record<string, string | undefined> = {};
  const t0 = Date.now();
  const out = await runDag(graph, {
    run: async (id): Promise<StepOutcome> => { started[id] = Date.now() - t0; await sleep(30); if (id === 'c') throw new Error('boom'); return 'ok'; },
    skip: (id, why) => { skipped[id] = why.because; },
  });
  assert.equal(out.get('c'), 'failed');
  assert.equal(out.get('d'), 'skipped');
  assert.equal(skipped.d, 'c');
  assert.equal(out.get('f'), 'ok', 'f needs only b, which succeeded');
  assert.equal(out.get('e'), 'ok');
  assert.ok(Math.abs(started.b - started.c) < 15, 'b and c start together');
  assert.ok(started.e < 15, 'e does not wait for a');
});

test('scheduler: cancellation skips what has not started; the critical path is the longest chain', async () => {
  const ctl = new AbortController();
  const graph = [{ id: 'a', deps: [] }, { id: 'b', deps: ['a'] }];
  const out = await runDag(graph, { run: async () => { ctl.abort(); return 'ok'; }, skip: () => {} }, { signal: ctl.signal });
  assert.equal(out.get('a'), 'ok');
  assert.equal(out.get('b'), 'skipped');
  const cp = criticalPath([{ id: 'a', deps: [] }, { id: 'b', deps: ['a'] }, { id: 'c', deps: ['a'] }, { id: 'd', deps: ['b', 'c'] }], new Map([['a', 1], ['b', 5], ['c', 2], ['d', 1]]));
  assert.deepEqual(cp, { path: ['a', 'b', 'd'], ms: 7 });
});
