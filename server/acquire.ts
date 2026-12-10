import { lookup } from 'node:dns/promises';
import { randomBytes } from 'node:crypto';
import type { GeoCard } from '../shared/schema/index.ts';
import { harvestFetch, harvestList, loadPeerCatalogs } from './peers.ts';
import { getCard } from './store.ts';
import { MAX_UPLOAD, makeUploadCard } from './uploads.ts';

/**
 * Getting missing data for a task, on the user's request (the boxes they tick under a gap in the conversation):
 *  - an entry of a peer's data list: the peer is asked to download it first, and its card is used once it is ready;
 *  - a direct link to a GeoJSON or CSV file (from the model's suggestions): fetched here, checked like an upload and
 *    registered as a local data card.
 * Landing pages cannot be fetched: those stay links for the user to follow.
 */
export type AcquireItem = { kind: 'node'; node: string; entry: string; label?: string } | { kind: 'url'; url: string; name: string; semantic: string };
export interface AcquireState { key: string; label: string; kind: 'node' | 'url'; state: 'waiting' | 'queued' | 'downloading' | 'preparing' | 'ready' | 'failed'; pct?: number | null; card?: string; semantic?: string; error?: string; checks?: string[] }
export interface AcquireJob { id: string; userId: string; semantic: string; items: AcquireState[]; done: boolean; startedAt: string; finishedAt?: string }

const jobs = new Map<string, AcquireJob>();
export const getAcquire = (id: string) => jobs.get(id);

const PRIVATE = /^(10\.|127\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|0\.)/;
/** An https URL on a public host (no private, loopback or link-local addresses), or a reason it is refused. */
export async function publicHttps(raw: string): Promise<URL | string> {
  let u: URL;
  try { u = new URL(raw); } catch { return 'not a URL'; }
  if (u.protocol !== 'https:') return 'only https links are fetched';
  if (/^(localhost|.*\.local|.*\.internal)$/i.test(u.hostname) || /^[\d.]+$|:/.test(u.hostname)) return 'links to local or numeric hosts are not fetched';
  try {
    const addrs = await lookup(u.hostname, { all: true });
    if (!addrs.length || addrs.some((a) => PRIVATE.test(a.address) || (a.family === 6 && /^(::1|f[cd]|fe80|::ffff:(10|127|192\.168|169\.254)\.)/i.test(a.address)))) return 'the host resolves to a private address';
  } catch { return 'the host does not resolve'; }
  return u;
}

/** Is a suggested link answering, and does it look like a data file the agent can fetch (GeoJSON / CSV)? */
export async function probeLink(raw: string): Promise<{ reachable: boolean | null; direct: boolean }> {
  const u = await publicHttps(raw);
  if (typeof u === 'string') return { reachable: u === 'not a URL' ? false : null, direct: false };
  const ext = /\.(geojson|csv|json)$/i.test(u.pathname);
  try {
    const r = await fetch(u, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(6000) });
    const ct = r.headers.get('content-type') ?? '';
    const ok = r.status < 400 || r.status === 403 || r.status === 405;
    return { reachable: ok, direct: ok && r.status < 300 && (ext || /geo\+json|application\/json|text\/csv/i.test(ct)) && !/text\/html/i.test(ct) };
  } catch { return { reachable: false, direct: false }; }
}

/** GET a public https file, following up to 3 redirects (each checked), no larger than MAX_UPLOAD. */
async function download(raw: string): Promise<{ text: string; filename: string }> {
  let url = raw;
  for (let hop = 0; hop < 4; hop++) {
    const u = await publicHttps(url);
    if (typeof u === 'string') throw new Error(u);
    const r = await fetch(u, { redirect: 'manual', signal: AbortSignal.timeout(90_000), headers: { 'user-agent': 'GeoHarness/1.0 (data acquisition)' } });
    if (r.status >= 300 && r.status < 400 && r.headers.get('location')) { url = new URL(r.headers.get('location')!, u).toString(); continue; }
    if (!r.ok) throw new Error(`the server answered ${r.status}`);
    const ct = r.headers.get('content-type') ?? '';
    if (/text\/html/i.test(ct)) throw new Error('the link is a web page, not a data file: open it, download the data and upload it');
    if (Number(r.headers.get('content-length') ?? 0) > MAX_UPLOAD) throw new Error(`the file is larger than ${MAX_UPLOAD / 1024 / 1024} MB: register it on a GeoNode instead`);
    const reader = r.body?.getReader();
    if (!reader) throw new Error('empty answer');
    const chunks: Uint8Array[] = [];
    let n = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      n += value.length;
      if (n > MAX_UPLOAD) { await reader.cancel(); throw new Error(`the file is larger than ${MAX_UPLOAD / 1024 / 1024} MB: register it on a GeoNode instead`); }
      chunks.push(value);
    }
    const buf = Buffer.concat(chunks);
    if (buf[0] === 0x50 && buf[1] === 0x4b) throw new Error('the file is a zip archive: unpack it and upload the GeoJSON or CSV inside');
    const name = decodeURIComponent(u.pathname.split('/').pop() || 'download') || 'download';
    return { text: buf.toString('utf8'), filename: /\.(geojson|json|csv|txt)$/i.test(name) ? name : `${name}${/json/i.test(ct) ? '.geojson' : '.csv'}` };
  }
  throw new Error('too many redirects');
}

/**
 * Start getting the items; progress is read with getAcquire. `register` stores a card made from a fetched file
 * (checked like any card) and returns its id.
 */
export function startAcquire(items: AcquireItem[], user: { id: string; name: string }, semantic: string, register: (card: GeoCard) => string): AcquireJob {
  const job: AcquireJob = {
    id: `acq-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`, userId: user.id, semantic, done: false, startedAt: new Date().toISOString(),
    items: items.map((x) => ({ key: x.kind === 'node' ? `${x.node}:${x.entry}` : x.url, label: x.kind === 'node' ? x.label ?? x.entry : x.name, kind: x.kind, state: 'waiting' })),
  };
  jobs.set(job.id, job);
  for (const k of [...jobs.keys()].slice(0, Math.max(0, jobs.size - 200))) jobs.delete(k);
  const one = async (x: AcquireItem, st: AcquireState) => {
    try {
      if (x.kind === 'url') {
        st.state = 'downloading';
        const { text, filename } = await download(x.url);
        st.state = 'preparing';
        const made = makeUploadCard({ name: x.name, semantic: x.semantic, filename, content: text, description: `Fetched by the agent from ${x.url}` }, user);
        st.card = register(made.card);
        st.semantic = x.semantic;
        st.checks = made.checks;
        st.state = 'ready';
        return;
      }
      const q = await harvestFetch(x.node, [x.entry]);
      if (q[0]?.error) throw new Error(q[0].error);
      const deadline = Date.now() + 60 * 60_000;
      while (Date.now() < deadline) {
        const e = (await harvestList(true)).find((y) => y.node === x.node && y.id === x.entry);
        if (!e) throw new Error('the node no longer lists this entry');
        st.state = e.state === 'skipped' ? 'failed' : e.state;
        st.pct = e.bytes && e.total ? Math.round((100 * e.bytes) / e.total) : null;
        if (e.state === 'ready') {
          if (!getCard(e.card)) await loadPeerCatalogs([x.node]);
          if (!getCard(e.card)) throw new Error(`downloaded, but the node's catalogue does not list ${e.card}`);
          st.card = e.card;
          st.semantic = e.semantic;
          return;
        }
        if (e.state === 'failed' || e.state === 'skipped') throw new Error(e.error ?? 'the node could not download it');
        await new Promise((r) => setTimeout(r, 4000));
      }
      throw new Error('still downloading after an hour: it will be listed in the market when ready');
    } catch (e) {
      st.state = 'failed';
      st.error = (e as Error).message.slice(0, 300);
    }
  };
  void Promise.all(items.map((x, i) => one(x, job.items[i]))).then(() => { job.done = true; job.finishedAt = new Date().toISOString(); });
  return job;
}
