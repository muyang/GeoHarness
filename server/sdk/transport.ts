/**
 * How the server reaches a GeoNode. Most nodes have an address the server can call (`http://…`, `https://…`). A node
 * behind a home router or a firewall has none: it calls the server instead and carries the requests over that
 * connection (`relay://<node id>`, server/relay.ts). Everything above this file (the adapter, the protocol check, the
 * executor) calls `nodeFetch` and does not know the difference.
 */
export interface NodeResponse { status: number; ok: boolean; text(): Promise<string>; json(): Promise<any>; arrayBuffer(): Promise<ArrayBuffer> }
export interface NodeInit { method?: string; headers?: Record<string, string>; body?: string; timeoutMs?: number }
export type Transport = (path: string, init: NodeInit) => Promise<NodeResponse>;

const schemes = new Map<string, (host: string) => Transport>();
/** Add a way to reach nodes, e.g. `relay` for `relay://<node id>`. */
export function registerScheme(scheme: string, make: (host: string) => Transport) { schemes.set(scheme, make); }

export const isHttp = (base: string) => /^https?:\/\//i.test(base);
/** One request to a node: `base` is the node's address without a trailing slash, `path` starts with a slash. */
export async function nodeFetch(base: string, path: string, init: NodeInit = {}): Promise<NodeResponse> {
  const m = base.match(/^([a-z][a-z0-9+.-]*):\/\/([^/]+)$/i);
  const make = m && !isHttp(base) ? schemes.get(m[1].toLowerCase()) : undefined;
  if (make) return make(m![2])(path, init);
  if (!isHttp(base)) throw new Error(`no way to reach ${base}`);
  return fetch(`${base}${path}`, { method: init.method ?? 'GET', headers: init.headers, body: init.body, signal: AbortSignal.timeout(init.timeoutMs ?? 10_000) });
}
