/**
 * Retrying node calls. Only failures that say nothing about the request itself are retried: timeouts, refused or
 * reset connections, HTTP 5xx / 429, quota and "still running" answers, and upstream outages a node reports
 * (e.g. Overpass 504). A request the node rejected (contract unmet, bad argument, unknown card, permission) fails
 * at once: asking again cannot change the answer.
 */
export type ErrorClass = 'transient' | 'permanent';

/** GeoMCP codes whose meaning is "not now", not "not this". */
const TRANSIENT_CODES = new Set([429, 500, 502, 503, 504, 2010 /* quota */, 2013 /* invocation pending */]);
/** GeoMCP codes that are about the request: contract, card, skill, argument, auth, idempotency. */
const PERMANENT_CODES = new Set([-32700, -32600, -32601, -32602, 400, 401, 403, 404, 2000, 2001, 2002, 2004, 2005, 2006, 2007, 2011, 2012]);
const TRANSIENT_TEXT = /\b(timed? ?out|timeout|ETIMEDOUT|ECONNRESET|ECONNREFUSED|EPIPE|EAI_AGAIN|socket hang up|fetch failed|network|temporar(il)?y|unavailable|overloaded|too many requests|rate.?limit|gateway|5\d\d\b|429\b|try again)/i;

export function classify(err: unknown): ErrorClass {
  const e = err as { code?: unknown; name?: string; message?: string; cause?: { code?: string; message?: string } };
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return 'transient';
  const code = typeof e?.code === 'number' ? e.code : undefined;
  if (code !== undefined && TRANSIENT_CODES.has(code)) return 'transient';
  if (code !== undefined && PERMANENT_CODES.has(code)) return 'permanent';
  // Execution failures (2003, -32603) and plain errors: decide on what the node said.
  const text = `${e?.message ?? ''} ${e?.cause?.code ?? ''} ${e?.cause?.message ?? ''}`;
  return TRANSIENT_TEXT.test(text) ? 'transient' : 'permanent';
}

export interface RetryPolicy {
  /** Extra attempts after the first (default 2). */
  retries?: number;
  /** First backoff; doubles each time, ±25 % jitter (default 2 s; GH_RETRY_BASE_MS overrides). */
  baseMs?: number;
}

export interface Attempt { n: number; error: string; waitMs: number }

/**
 * Run `fn(n)` (n = 1, 2, …) until it succeeds, a permanent error occurs, or retries run out.
 * `onRetry` hears each transient failure that will be retried (for the run's evidence).
 */
export async function withRetry<T>(fn: (n: number) => Promise<T>, policy: RetryPolicy = {}, onRetry?: (a: Attempt) => void, signal?: AbortSignal): Promise<T> {
  const retries = Math.max(0, Math.min(5, policy.retries ?? 2));
  const base = policy.baseMs ?? Number(process.env.GH_RETRY_BASE_MS ?? 2000);
  for (let n = 1; ; n++) {
    try {
      return await fn(n);
    } catch (err) {
      if (n > retries || classify(err) === 'permanent' || signal?.aborted) throw err;
      const waitMs = Math.round(base * 2 ** (n - 1) * (0.75 + Math.random() * 0.5));
      onRetry?.({ n, error: (err as Error)?.message?.slice(0, 200) ?? String(err), waitMs });
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}
