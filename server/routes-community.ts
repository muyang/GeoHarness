import type { IncomingMessage, ServerResponse } from 'node:http';
import { HttpError, requireUser } from './auth.ts';
import { acknowledge, authNode, closeAccountNodes, communityNode, communityNodes, CommunityError, connect, connectCommand, createNode, decide, heartbeat, HEALTHY, libraryVersion, nodesOf, ownerNode, publicNode, recheck, removeNode, requestAdmission, rotateToken, seen, updateNode, type CommunityNode, type Decision } from './community.ts';
import { limitsOf } from './plans.ts';
import { EARN, SERVED_PER_NODE } from './points.ts';
import { relayAnswer, relayNext, relayReturn, relayUpload, RELAY_MAX_MB } from './relay.ts';
import { accountHooks } from './routes-account.ts';
import { allConcepts, type User } from './store.ts';
import { cardSupport } from './sdk/cardversion.ts';

type Handler = (req: IncomingMessage, params: Record<string, string>, body: any, url: URL) => Promise<unknown> | unknown;
type RouteFn = (method: string, path: string, h: Handler) => void;
/** Errors of the community module carry a status; a failed protocol check also carries its checks. */
async function http<T>(f: () => T | Promise<T>): Promise<T> {
  try { return await f(); } catch (e) {
    if (e instanceof CommunityError) throw Object.assign(new HttpError(e.status, e.message), e.checks ? { checks: e.checks } : {});
    throw e;
  }
}
const apiUrl = (req: IncomingMessage) => (process.env.GH_PUBLIC_URL ?? String(req.headers.origin ?? `http://${req.headers['x-forwarded-host'] ?? req.headers.host}`)).replace(/\/$/, '');
const decides = (u: User) => u.role === 'admin' || u.role === 'reviewer';

accountHooks.nodes = (u) => nodesOf(u.id).map(ownerNode);
accountHooks.close = (u) => closeAccountNodes(u);

export function registerCommunityRoutes(route: RouteFn) {
  const mine = (req: IncomingMessage, id: string, opts: { orStaff?: boolean } = {}) => {
    const u = requireUser(req);
    const n = communityNode(decodeURIComponent(id));
    if (!n || (n.ownerId !== u.id && !(opts.orStaff && decides(u)))) throw new HttpError(404, 'unknown GeoNode');
    return { u, n };
  };
  const rules = () => ({ admitted: EARN.node_admitted, uptime: EARN.node_uptime, served: EARN.node_served, servedCap: SERVED_PER_NODE, healthy: HEALTHY });

  // ── For people ──
  route('GET', '/api/community/nodes', (req) => {
    const u = requireUser(req);
    const own = nodesOf(u.id);
    return {
      mine: own.map(ownerNode), limit: limitsOf(u).communityNodes, used: own.length,
      admitted: communityNodes().filter((n) => n.status === 'admitted').map(publicNode),
      pending: decides(u) ? communityNodes().filter((n) => n.status === 'review').length : 0,
      library: libraryVersion(), rules: rules(), relayMaxMB: RELAY_MAX_MB,
    };
  });
  route('POST', '/api/community/nodes', (req, _p, body) => http(() => {
    const u = requireUser(req);
    const { node, token } = createNode(u, body ?? {});
    return { node: ownerNode(node), token, command: connectCommand(node, token, apiUrl(req)) };
  }));
  route('GET', '/api/community/review', (req) => {
    const u = requireUser(req, ['admin', 'reviewer']);
    const order: Record<string, number> = { review: 0, suspended: 1, admitted: 2, connected: 3, new: 4 };
    return { nodes: communityNodes().filter((n) => u.role === 'admin' || n.status !== 'new').sort((a, b) => order[a.status] - order[b.status] || a.id.localeCompare(b.id)).map(ownerNode), rules: rules() };
  });
  route('GET', '/api/community/nodes/:id', (req, p) => {
    const u = requireUser(req);
    const n = communityNode(decodeURIComponent(p.id));
    if (!n) throw new HttpError(404, 'unknown GeoNode');
    if (n.ownerId === u.id || decides(u)) return { node: ownerNode(n) };
    if (n.status !== 'admitted') throw new HttpError(404, 'unknown GeoNode');
    return { node: publicNode(n) };
  });
  route('PATCH', '/api/community/nodes/:id', (req, p, body) => ({ node: ownerNode(updateNode(mine(req, p.id).n, body ?? {})) }));
  route('POST', '/api/community/nodes/:id/token', (req, p) => {
    const { n } = mine(req, p.id);
    const token = rotateToken(n);
    return { token, command: connectCommand(n, token, apiUrl(req)) };
  });
  /** Look at the node again now (its health and its catalogue). */
  route('POST', '/api/community/nodes/:id/check', (req, p) => http(async () => ({ node: ownerNode(await recheck(mine(req, p.id, { orStaff: true }).n)) })));
  route('POST', '/api/community/nodes/:id/submit', (req, p, body) => http(() => { const { u, n } = mine(req, p.id); return { node: ownerNode(requestAdmission(u, n, body?.note)) }; }));
  route('POST', '/api/community/nodes/:id/decision', (req, p, body: { decision?: Decision; reason?: string }) => http(() => {
    const u = requireUser(req, ['admin', 'reviewer']);
    const n = communityNode(decodeURIComponent(p.id));
    if (!n) throw new HttpError(404, 'unknown GeoNode');
    if (!['admit', 'decline', 'suspend', 'resume'].includes(String(body?.decision))) throw new HttpError(400, 'decision: admit, decline, suspend or resume');
    if ((body!.decision === 'suspend' || body!.decision === 'resume') && u.role !== 'admin') throw new HttpError(403, 'only an administrator suspends or resumes a node');
    return { node: ownerNode(decide(u, n, body!.decision!, body?.reason)) };
  }));
  /** A reviewer has looked at the cards an admitted node added since its admission. */
  route('POST', '/api/community/nodes/:id/ack', (req, p) => {
    const u = requireUser(req, ['admin', 'reviewer']);
    const n = communityNode(decodeURIComponent(p.id));
    if (!n) throw new HttpError(404, 'unknown GeoNode');
    return { node: ownerNode(acknowledge(u, n)) };
  });
  route('DELETE', '/api/community/nodes/:id', (req, p) => {
    const u = requireUser(req);
    const n = communityNode(decodeURIComponent(p.id));
    if (!n || (n.ownerId !== u.id && u.role !== 'admin')) throw new HttpError(404, 'unknown GeoNode');
    removeNode(u, n);
    return { removed: n.id };
  });

  // ── For the node itself (its connect token) ──
  const node = (req: IncomingMessage, id: string): CommunityNode => { try { return authNode(decodeURIComponent(id), req.headers.authorization); } catch (e) { throw new HttpError((e as CommunityError).status ?? 401, (e as Error).message); } };
  route('POST', '/api/community/nodes/:id/connect', (req, p, body) => http(() => connect(node(req, p.id), body ?? {})));
  route('POST', '/api/community/nodes/:id/heartbeat', (req, p, body) => http(() => heartbeat(node(req, p.id), body ?? {})));
  /** What the kit needs to check a node before it connects: the concepts cards may name, and the versions in use. */
  route('GET', '/api/community/nodes/:id/kit', (req, p) => {
    const n = node(req, p.id);
    return { node: n.id, status: n.status, library: libraryVersion(), geocard: cardSupport(), relayMaxMB: RELAY_MAX_MB, concepts: allConcepts().map((c) => ({ id: c.id, en: c.label.en, zh: c.label['zh-CN'] })) };
  });
  route('GET', '/api/community/nodes/:id/relay/next', async (req, p, _b, url) => {
    const n = node(req, p.id);
    if (!n.relay && n.endpoint) throw new HttpError(409, 'this node has an address of its own; connect with relay to work through the relay');
    seen(n);
    // When the node's connection closes before it is answered, its poll ends with it: nothing is handed to a dead line.
    const gone = new AbortController();
    const closed = () => gone.abort();
    req.socket.once('close', closed);
    try {
      const request = await relayNext(n.id, Number(url.searchParams.get('wait') ?? 25) * 1000, gone.signal);
      if (request && gone.signal.aborted) { relayReturn(n.id, request.rid); return { request: null }; }
      return { request };
    } finally { req.socket.off('close', closed); }
  });
  route('POST', '/api/community/nodes/:id/relay/:rid', (req, p, body: { status?: number; body?: string }) => {
    const n = node(req, p.id);
    return { ok: relayAnswer(n.id, p.rid, Number(body?.status ?? 200), String(body?.body ?? '')) };
  });
}

/** A relayed result file: the request body is the file, so it never passes through the JSON reader. */
export function serveRelayUpload(req: IncomingMessage, res: ServerResponse, id: string, rid: string) {
  let n: CommunityNode;
  try { n = authNode(decodeURIComponent(id), req.headers.authorization); }
  catch (e) { req.resume(); return void res.writeHead((e as CommunityError).status ?? 401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: (e as Error).message })); }
  relayUpload(n.id, rid, req, res);
}
export const RELAY_UPLOAD = /^\/api\/community\/nodes\/([^/]+)\/relay\/([^/]+)\/body$/;
