import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { crossSite, readBody } from './httpguard.ts';

const req = (method: string, headers: Record<string, string> = {}) => ({ method, headers });

test('a request that changes something has to come from this site', () => {
  // Reading is never refused here: what a reader may see is decided by the session.
  assert.equal(crossSite(req('GET', { origin: 'http://evil.example', 'sec-fetch-site': 'cross-site' })), false);
  // A program that is not a browser (curl, the node kit) sends neither header.
  assert.equal(crossSite(req('POST', { host: '127.0.0.1:8787' })), false);
  // The browser's own word.
  assert.equal(crossSite(req('POST', { host: 'gh.example', origin: 'https://gh.example', 'sec-fetch-site': 'same-origin' })), false);
  assert.equal(crossSite(req('POST', { host: 'gh.example', origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' })), true);
  assert.equal(crossSite(req('DELETE', { host: 'gh.example', 'sec-fetch-site': 'cross-site' })), true, 'cross-site without an Origin is still cross-site');
  // An older browser: Origin against the host that was asked.
  assert.equal(crossSite(req('POST', { host: 'gh.example', origin: 'https://gh.example' })), false);
  assert.equal(crossSite(req('POST', { host: 'gh.example', origin: 'https://evil.example' })), true);
  assert.equal(crossSite(req('PUT', { host: 'gh.example', origin: 'null' })), true, 'a sandboxed page');
  // Behind a proxy that rewrites the host (the dev server, nginx): the host the browser asked is forwarded.
  assert.equal(crossSite(req('POST', { host: '127.0.0.1:8787', 'x-forwarded-host': '100.83.183.86:8188', origin: 'http://100.83.183.86:8188' })), false);
  assert.equal(crossSite(req('POST', { host: '127.0.0.1:8787', 'x-forwarded-host': '100.83.183.86:8188', origin: 'http://evil.example' })), true);
  // A sibling site (same registrable domain, another host) is another site unless it is listed.
  assert.equal(crossSite(req('POST', { host: 'gh.example', origin: 'https://other.gh.example', 'sec-fetch-site': 'same-site' })), true);
});

const body = (chunks: (string | Buffer)[], headers: Record<string, string> = {}) =>
  Object.assign(Readable.from(chunks.map((c) => Buffer.from(c))), { headers }) as unknown as IncomingMessage;

test('a request body has a size limit and has to be JSON', async () => {
  assert.deepEqual(await readBody(body(['{"a":', '1}']), 100), { a: 1 });
  assert.deepEqual(await readBody(body([]), 100), {}, 'no body is an empty object');
  await assert.rejects(readBody(body(['{oops']), 100), (e: { status?: number }) => e.status === 400);
  // Refused by what the client announces, before anything is read…
  await assert.rejects(readBody(body(['{}'], { 'content-length': '5000' }), 100), (e: { status?: number }) => e.status === 413);
  // …and by what actually arrives when it announces nothing (chunked).
  await assert.rejects(readBody(body(['"' + 'x'.repeat(80), 'y'.repeat(80) + '"']), 100), (e: { status?: number }) => e.status === 413);
});
