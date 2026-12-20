import { randomBytes } from 'node:crypto';
import { createWriteStream, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { DATA_DIR } from './seed.ts';
import { registerScheme, type NodeInit, type NodeResponse } from './sdk/transport.ts';

/**
 * Relay: a GeoNode that the server cannot call (a laptop behind a home router, a machine behind a firewall) calls the
 * server instead. The node keeps a few long-polls open (`next`); each one brings it one request the server wants to
 * make (GeoMCP call, health, a result file). The node makes the request against itself and sends the answer back
 * (`answer`, or `upload` for a file). To the rest of the server the node has the address `relay://<node id>`.
 *
 * Only the node's own connect token opens its queue (server/community.ts checks it before calling `next`, `answer`
 * or `upload`). Requests wait in memory: a server restart drops them, and the calls they belong to are retried.
 */
interface Pending {
  rid: string; method: string; path: string; headers: Record<string, string>; body?: string;
  resolve: (r: NodeResponse) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; sent?: boolean;
}
interface Queue { waiting: Pending[]; open: Map<string, Pending>; parked: ((p: Pending | null) => void)[]; lastPoll: number }
const queues = new Map<string, Queue>();
const queue = (node: string): Queue => {
  let q = queues.get(node);
  if (!q) queues.set(node, (q = { waiting: [], open: new Map(), parked: [], lastPoll: 0 }));
  return q;
};
const UPLOADS = `${DATA_DIR}/cache/relay`;
export const RELAY_MAX_MB = Number(process.env.GH_RELAY_MAX_MB ?? 512);

/**
 * Is the node there? It keeps a poll open at all times (it answers each request on a thread of its own and asks
 * again at once), so either one of its polls is waiting here now, or it asked a moment ago. When its connection
 * drops, its polls end with it (`relayNext` hears the socket close), and `GRACE_MS` later the node counts as gone.
 */
const GRACE_MS = 12_000;
export const relayAlive = (node: string) => { const q = queues.get(node); return !!q && (q.parked.length > 0 || Date.now() - q.lastPoll < GRACE_MS); };
export const relayLoad = (node: string) => { const q = queues.get(node); return { waiting: q?.waiting.length ?? 0, open: q?.open.size ?? 0 }; };

function respond(status: number, body: Buffer | string): NodeResponse {
  const buf = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  return {
    status, ok: status >= 200 && status < 300,
    text: async () => buf.toString('utf8'),
    json: async () => JSON.parse(buf.toString('utf8')),
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer,
  };
}

/** The server's side: queue one request for the node and wait for its answer. */
function send(node: string, path: string, init: NodeInit): Promise<NodeResponse> {
  const q = queue(node);
  return new Promise<NodeResponse>((resolve, reject) => {
    const rid = randomBytes(9).toString('base64url');
    const timeoutMs = init.timeoutMs ?? 10_000;
    const p: Pending = {
      rid, method: init.method ?? 'GET', path, headers: init.headers ?? {}, body: init.body, resolve, reject,
      timer: setTimeout(() => {
        q.open.delete(rid);
        q.waiting = q.waiting.filter((x) => x !== p);
        const e = new Error(relayAlive(node) ? `${node} did not answer within ${Math.round(timeoutMs / 1000)} s (relay)` : `${node} is not connected (it reaches this server through a relay, and is not asking for work now)`);
        e.name = 'TimeoutError';
        reject(e);
      }, timeoutMs),
    };
    const taker = q.parked.shift();
    if (taker) { p.sent = true; q.open.set(rid, p); taker(p); } else q.waiting.push(p);
  });
}
registerScheme('relay', (node) => (path, init) => send(node, path, init));

/** Whoever waits for a node that is gone hears so within seconds, not when the call's own (long) time is up. */
const sweeper = setInterval(() => {
  for (const [node, q] of queues) {
    if (relayAlive(node) || (!q.waiting.length && !q.open.size)) continue;
    for (const p of [...q.waiting, ...q.open.values()]) {
      clearTimeout(p.timer);
      const e = new Error(`${node} is not connected (it reaches this server through a relay, and its connection dropped${p.sent ? ' during the call' : ''})`);
      e.name = 'TimeoutError';
      p.reject(e);
    }
    q.waiting = [];
    q.open.clear();
  }
}, 3000);
sweeper.unref();

/**
 * The node's side: the next request for it, or null after `waitMs` with nothing to do. `gone` fires when the node's
 * connection closes before it was answered: the poll ends, and a request it had just been given goes back in line.
 */
export function relayNext(node: string, waitMs = 25_000, gone?: AbortSignal): Promise<{ rid: string; method: string; path: string; headers: Record<string, string>; body?: string } | null> {
  const q = queue(node);
  q.lastPoll = Date.now();
  const view = (p: Pending) => ({ rid: p.rid, method: p.method, path: p.path, headers: p.headers, ...(p.body !== undefined ? { body: p.body } : {}) });
  if (gone?.aborted) return Promise.resolve(null);
  const next = q.waiting.shift();
  if (next) { next.sent = true; q.open.set(next.rid, next); return Promise.resolve(view(next)); }
  return new Promise((resolve) => {
    let done = false;
    const take = (p: Pending | null) => {
      if (done) { if (p) requeue(q, p); return; }
      done = true;
      clearTimeout(t);
      gone?.removeEventListener('abort', drop);
      q.lastPoll = Date.now();
      resolve(p ? view(p) : null);
    };
    const drop = () => { q.parked = q.parked.filter((x) => x !== take); if (!done) { done = true; clearTimeout(t); resolve(null); } };
    const t = setTimeout(() => { q.parked = q.parked.filter((x) => x !== take); take(null); }, Math.min(Math.max(waitMs, 1000), 25_000));
    gone?.addEventListener('abort', drop, { once: true });
    q.parked.push(take);
  });
}
function requeue(q: Queue, p: Pending) {
  if (!q.open.delete(p.rid)) return;
  p.sent = false;
  const taker = q.parked.shift();
  if (taker) { p.sent = true; q.open.set(p.rid, p); taker(p); } else q.waiting.unshift(p);
}
/** A request was handed to a poll whose connection had just closed: it never reached the node, so it waits again. */
export function relayReturn(node: string, rid: string) {
  const q = queues.get(node);
  const p = q?.open.get(rid);
  if (q && p) requeue(q, p);
}

/** The node answers a request with text (JSON-RPC, health). False when nobody waits for it any more. */
export function relayAnswer(node: string, rid: string, status: number, body: string): boolean {
  const q = queue(node);
  const p = q.open.get(rid);
  if (!p) return false;
  q.open.delete(rid);
  clearTimeout(p.timer);
  p.resolve(respond(Number(status) || 502, String(body ?? '')));
  return true;
}

/**
 * The node answers a request with a file (a result the server asked for through /artifact): the bytes are the request
 * body. They go to a temporary file first, so a large result never sits in memory twice.
 */
export function relayUpload(node: string, rid: string, req: IncomingMessage, res: ServerResponse) {
  const q = queue(node);
  const p = q.open.get(rid);
  const done = (code: number, msg: Record<string, unknown>) => void res.writeHead(code, { 'content-type': 'application/json' }).end(JSON.stringify(msg));
  if (!p) { req.resume(); return done(404, { error: 'nobody waits for this answer (it timed out)' }); }
  const max = RELAY_MAX_MB * 1e6;
  if (Number(req.headers['content-length'] ?? 0) > max) { req.resume(); return done(413, { error: `a relayed file may be at most ${RELAY_MAX_MB} MB` }); }
  mkdirSync(UPLOADS, { recursive: true });
  const tmp = `${UPLOADS}/${rid}.part`;
  const out = createWriteStream(tmp, { mode: 0o600 });
  let size = 0, failed = false;
  const fail = (code: number, error: string) => {
    if (failed) return;
    failed = true;
    out.destroy();
    rmSync(tmp, { force: true });
    q.open.delete(rid);
    clearTimeout(p.timer);
    p.reject(new Error(error));
    req.resume();
    done(code, { error });
  };
  req.on('data', (c: Buffer) => { size += c.length; if (size > max) fail(413, `a relayed file may be at most ${RELAY_MAX_MB} MB`); });
  req.on('error', () => fail(400, 'the upload broke off'));
  req.pipe(out);
  out.on('error', (e) => fail(500, `the upload could not be stored (${e.message})`));
  out.on('finish', () => {
    if (failed) return;
    q.open.delete(rid);
    clearTimeout(p.timer);
    try {
      const buf = readFileSync(tmp);
      p.resolve(respond(Number(req.headers['x-relay-status'] ?? 200) || 200, buf));
      done(200, { ok: true, bytes: statSync(tmp).size });
    } catch (e) { p.reject(e as Error); done(500, { error: (e as Error).message }); }
    finally { rmSync(tmp, { force: true }); }
  });
}

/** The node is gone (withdrawn, token replaced): whoever waits for it hears so now. */
export function relayDrop(node: string) {
  const q = queues.get(node);
  if (!q) return;
  for (const p of [...q.waiting, ...q.open.values()]) { clearTimeout(p.timer); p.reject(new Error(`${node} was disconnected`)); }
  for (const take of q.parked) take(null);
  queues.delete(node);
}
