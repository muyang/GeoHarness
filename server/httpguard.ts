import type { IncomingMessage } from 'node:http';
import { HttpError } from './auth.ts';

/**
 * What every request to the API passes before a route sees it: a limit on its size, a check that it does not come
 * from another site, and the headers every answer carries.
 */
/** Sent with every answer: no sniffing, no framing by other sites, nothing of a signed-in answer kept by caches. */
export const SECURE = { 'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'same-origin' };
export const API_HEADERS = { ...SECURE, 'cache-control': 'no-store' };
/** The largest JSON body. Small everywhere; the route that takes a file as text (uploads) passes its own, larger limit. */
export const BODY_MAX = Math.max(0.1, Number(process.env.GH_MAX_BODY_MB ?? 4)) * 1e6;
export async function readBody(req: IncomingMessage, max: number): Promise<unknown> {
  const tooLarge = () => new HttpError(413, `the request is larger than ${Math.round(max / 1e6)} MB`);
  if (Number(req.headers['content-length'] ?? 0) > max) throw tooLarge();
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw tooLarge();
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new HttpError(400, 'the request body is not valid JSON'); }
}
/**
 * A page of another site must not act with a visitor's session. For a request that changes something, the browser
 * says where it comes from. `Sec-Fetch-Site` is its own word and no proxy touches it: `same-origin` passes and
 * `cross-site` does not. Without it (older browsers), or from a sibling site, `Origin` has to be this site: the host
 * the request was sent to (also as a proxy forwards it), the public address, or an origin listed in
 * GH_ALLOWED_ORIGINS. Programs that are not browsers (scripts, the node kit) send neither header and pass; the
 * session cookie is SameSite=Lax besides, so this is the second lock, not the only one.
 */
const ALLOWED_ORIGINS = new Set((process.env.GH_ALLOWED_ORIGINS ?? '').split(',').map((x) => x.trim().replace(/\/$/, '').toLowerCase()).filter(Boolean));
export function crossSite(req: Pick<IncomingMessage, 'method' | 'headers'>): boolean {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') return false;
  const site = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
  if (site === 'same-origin' || site === 'none') return false;
  const origin = String(req.headers.origin ?? '').toLowerCase();
  if (origin && ALLOWED_ORIGINS.has(origin)) return false;
  if (site === 'cross-site') return true;
  if (!origin) return false;
  let host: string;
  try { host = new URL(origin).host; } catch { return true; } // "null" (a sandboxed page, a redirect across sites)
  const mine = [req.headers.host, String(req.headers['x-forwarded-host'] ?? '').split(',')[0].trim()].filter(Boolean).map((h) => String(h).toLowerCase());
  try { if (process.env.GH_PUBLIC_URL) mine.push(new URL(process.env.GH_PUBLIC_URL).host.toLowerCase()); } catch { /* not a URL: ignored */ }
  return !mine.includes(host);
}
