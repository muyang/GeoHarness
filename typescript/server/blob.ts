import { randomBytes } from 'node:crypto';
import { createReadStream, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';

/**
 * Short-lived download links for files a run hands to a node: a GeoNode on another host cannot read our paths,
 * so every input carries `url` as well. A link names one file the executor chose (never a path from the request),
 * needs no session, and expires (GH_BLOB_TTL_MIN, default 120 min). Links live in memory: a restart ends them.
 *
 * The base URL must be reachable from the nodes: GH_PUBLIC_URL (e.g. http://100.x.y.z:8787), else the local API.
 */
const TTL_MS = Number(process.env.GH_BLOB_TTL_MIN ?? 120) * 60_000;
const links = new Map<string, { path: string; until: number }>();
const byPath = new Map<string, string>();

export const publicBase = () => (process.env.GH_PUBLIC_URL ?? `http://127.0.0.1:${process.env.API_PORT ?? 8787}`).replace(/\/$/, '');

/** A link to `path` (reused while it has at least half its life left). */
export function offer(path: string): string {
  const now = Date.now();
  const have = byPath.get(path);
  if (have && links.get(have) && links.get(have)!.until - now > TTL_MS / 2) return `${publicBase()}/api/blob/${have}`;
  if (links.size > 5000) for (const [k, v] of links) if (v.until < now) { links.delete(k); byPath.delete(v.path); }
  const token = randomBytes(18).toString('base64url');
  links.set(token, { path, until: now + TTL_MS });
  byPath.set(path, token);
  return `${publicBase()}/api/blob/${token}`;
}

/** File version, so a node's cached copy is refreshed when the file changes. */
export function etag(path: string): string | undefined {
  try { const st = statSync(path); return `${st.size}-${Math.round(st.mtimeMs)}`; } catch { return undefined; }
}

export function serveBlob(_req: IncomingMessage, res: ServerResponse, token: string) {
  const l = links.get(token);
  if (!l || l.until < Date.now()) return void res.writeHead(404, { 'content-type': 'text/plain' }).end('link expired or unknown');
  let size: number;
  try { size = statSync(l.path).size; } catch { return void res.writeHead(404).end('file gone'); }
  res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-length': size, 'cache-control': 'no-store' });
  createReadStream(l.path).pipe(res);
}
