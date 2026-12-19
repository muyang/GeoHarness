import { execFileSync } from 'node:child_process';
import { CARD_VERSIONS, homeVersion, type CardVersion } from './sdk/cardversion.ts';
import type { IncomingMessage } from 'node:http';
import type { Plan, Run, TaskSpec } from '../shared/schema/index.ts';
import { Plan as PlanSchema, TaskSpec as TaskSpecSchema } from '../shared/schema/index.ts';
import { HttpError, requireProject, requireUser } from './auth.ts';
import { check as checkGuest, extend as extendGuest, guests, HOURS as GUEST_HOURS, join as joinGuest, leave as leaveGuest, publicGuest } from './guests.ts';
import { accept, board, boardOf, boardReport, claim, createTask, events, getBoardTask, mergeResults, nodeChoices, post, readMerge, runParts, savePlan, setNodes, splitTask, view, type BoardTask } from './collab.ts';
import { checkCompute, settleCompute } from './plans.ts';
import { publishLicences, publishResult, toSdkGeoCard } from './publish.ts';
import { buildReport, reportHtml, reportMarkdown, type Report } from './report.ts';
import { placeShape } from './peers.ts';
import { runningJobs } from './jobs.ts';
import { canSee, getCard, save, state, type ProjectRole, type User, communityOf } from './store.ts';
import { authWorkspace, connect, connectCommand, createWorkspace, getWorkspace, heartbeat, lending, publicWorkspace, pullFile, removeWorkspace, rotateToken, setConcept, setLend, setMovement, usageOf, workspaceOf, workspaces } from './workspaces.ts';
import { endpointProblem } from './netguard.ts';
import { addGrant, domainOf, grants, HUB, placement, POLICIES, policyOf, policyOwner, revokeGrant, setCardPolicy, type Grant, type MovePolicy } from './movement.ts';
import { validateDetailed } from '../shared/validator/contract.ts';
import { validationContext } from './retrieval.ts';

type Handler = (req: IncomingMessage, params: Record<string, string>, body: any, url: URL) => Promise<unknown> | unknown;
type RouteFn = (method: string, path: string, h: Handler) => void;
/** A response that is not JSON (reports as Markdown or HTML). */
export const raw = (type: string, body: string, filename?: string) => ({ __raw: { type, body, ...(filename ? { filename } : {}) } });
const http = <T>(f: () => T): T => { try { return f(); } catch (e) { const s = (e as { status?: number }).status; throw s ? new HttpError(s, (e as Error).message) : e; } };
const ahttp = async <T>(f: () => Promise<T>): Promise<T> => { try { return await f(); } catch (e) { const s = (e as { status?: number }).status; throw s ? new HttpError(s, (e as Error).message) : e; } };
const RANK: Record<ProjectRole, number> = { viewer: 0, editor: 1, owner: 2 };
function member(u: User, projectId: string, min: ProjectRole = 'viewer') {
  const p = state.projects.find((x) => x.id === projectId);
  const m = p?.members.find((x) => x.userId === u.id);
  if (!p || !m) throw new HttpError(404, 'unknown project');
  if (RANK[m.role] < RANK[min]) throw new HttpError(403, `requires project role ${min}`);
  return { p, role: m.role };
}
/** The address the connector should use: GH_PUBLIC_URL, else where the browser reached us (the web proxy serves /api). */
const apiUrl = (req: IncomingMessage) => (process.env.GH_PUBLIC_URL ?? String(req.headers.origin ?? `http://${req.headers['x-forwarded-host'] ?? req.headers.host}`)).replace(/\/$/, '');
/** Exported reports carry their pictures; the report read inside the app (JSON) only names its figures. */
const images = (url: URL): 'embed' | 'link' => (['md', 'html'].includes(url.searchParams.get('format') ?? 'json') ? 'embed' : 'link');
/** Read the outline of each run's study area (a named place) before its report is drawn; the report's map shows it. */
async function outlines(runs: Run[]) {
  const keys = new Set(runs.map((r) => state.tasks.find((t) => t.id === r.taskId)?.area.value).filter((a) => a?.place && !a.geojson).map((a) => a!.place!));
  await Promise.all([...keys].map((k) => placeShape(k).catch(() => null)));
}
function render(r: Report, url: URL, name: string) {
  const f = url.searchParams.get('format') ?? 'json';
  if (f === 'md') return raw('text/markdown; charset=utf-8', reportMarkdown(r), `${name}.md`);
  if (f === 'html') return raw('text/html; charset=utf-8', reportHtml(r));
  return { report: r, markdown: reportMarkdown(r) };
}

/** The results a session holds: the latest finished run of each task, oldest first, labelled by its question. */
export function sessionParts(runs: Run[]): { label: string; run: Run }[] {
  const latest = new Map<string, Run>();
  for (const r of runs) if (['succeeded', 'accepted'].includes(r.status)) latest.set(r.taskId, r);
  return [...latest.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map((run, i) => {
    const q = state.tasks.find((t) => t.id === run.taskId)?.utterance.split('→').pop()?.trim();
    return { label: `${i + 1}. ${run.label ? `${run.label} · ` : ''}${q ?? run.id}`.slice(0, 120), run };
  });
}

export function registerCollabRoutes(route: RouteFn, deps: { runAccess: (req: IncomingMessage, id: string, min?: ProjectRole) => { u: User; run: Run }; sessionRuns: (req: IncomingMessage, id: string) => { title: string; runs: Run[] } }) {
  // ── Plans and usage ─────────────────────────────────────────────────────────────────────────────────────────────
  route('GET', '/api/me/usage', (req) => { const u = requireUser(req); return usageOf(u, runningJobs(u.id)); });

  // ── Workspaces (signed-in users) ────────────────────────────────────────────────────────────────────────────────
  route('GET', '/api/projects/:id/workspaces', (req, p) => {
    const u = requireUser(req);
    member(u, p.id);
    // Other members' personal local workspaces are not listed: only the project's main one, your own, and a
    // computer its owner lets take part in the project for now (what it offers is listed, not its folder).
    const main = state.projects.find((x) => x.id === p.id)?.workspaceId;
    return { workspaces: workspaces().filter((w) => w.projectId === p.id && (w.id === main || w.ownerId === u.id || lending(w))).map((w) => publicWorkspace(w, u)), nodes: nodeChoices(p.id, u) };
  });
  route('POST', '/api/projects/:id/workspaces', (req, p, body: { kind: 'cloud' | 'local'; name?: string }) => {
    const u = requireUser(req);
    const { p: proj } = member(u, p.id, 'editor');
    if (body.kind !== 'cloud' && body.kind !== 'local') throw new HttpError(400, 'kind must be cloud or local');
    if (body.kind === 'cloud' && !proj.members.some((m) => m.userId === u.id && m.role === 'owner')) throw new HttpError(403, 'only the project owner adds a cloud workspace (it uses their storage)');
    const { ws, token } = http(() => createWorkspace(u, proj, body.kind, body.name));
    return { workspace: publicWorkspace(ws, u), ...(token ? { token, command: connectCommand(ws, token, apiUrl(req)) } : {}) };
  });
  const own = (req: IncomingMessage, id: string) => {
    const u = requireUser(req);
    const ws = getWorkspace(id);
    if (!ws || ws.ownerId !== u.id) throw new HttpError(404, 'unknown workspace');
    return { u, ws };
  };
  route('POST', '/api/workspaces/:id/token', (req, p) => {
    const { ws } = own(req, p.id);
    if (ws.kind !== 'local') throw new HttpError(400, 'only local workspaces connect with a token');
    const token = rotateToken(ws);
    return { token, command: connectCommand(ws, token, apiUrl(req)) };
  });
  route('DELETE', '/api/workspaces/:id', (req, p) => { const { ws } = own(req, p.id); removeWorkspace(ws); return { ok: true }; });
  route('PUT', '/api/workspaces/:id/concepts', (req, p, body: { resource: string; concept: string | null }) => ahttp(async () => {
    const { u, ws } = own(req, p.id);
    await setConcept(ws, String(body.resource), body.concept ? String(body.concept) : null);
    return publicWorkspace(ws, u);
  }));
  // ── Movement control: how data may move, where steps run because of it, and the owner's approvals ───────────────
  const policy = (v: unknown): MovePolicy => { if (!POLICIES.includes(v as MovePolicy)) throw new HttpError(400, `policy must be one of ${POLICIES.join(', ')}`); return v as MovePolicy; };
  /** Who decides for a card: its owner; for a card nobody owns (platform and peer data), an admin. */
  const decides = (u: User, cardId: string) => {
    const c = getCard(cardId);
    if (!c || !canSee(c, u)) throw new HttpError(404, 'unknown card');
    if (c.type !== 'data') throw new HttpError(400, 'only data has a movement policy');
    const owner = policyOwner(c);
    if (owner ? owner !== u.id : u.role !== 'admin') throw new HttpError(403, owner ? 'only the owner of this data decides how it moves' : 'only an administrator decides how platform and peer data moves');
    return c;
  };
  const nodeName = (n: string) => (n === '*' ? 'any node' : n === HUB ? 'GeoHarness (results shown here)' : n);
  const grantView = (g: Grant) => ({ ...g, card: getCard(g.cardId)?.discoverable.name ?? { en: g.cardId }, toName: nodeName(g.to), byName: state.users.find((x) => x.id === g.by)?.name ?? g.by, project: state.projects.find((x) => x.id === g.projectId)?.name, active: !g.revokedAt && (g.scope !== 'once' || !g.uses.length) });
  const mayManage = (u: User, g: Grant) => { const c = getCard(g.cardId); const owner = c ? policyOwner(c) : undefined; return g.by === u.id || owner === u.id || (u.role === 'admin' && !owner); };
  route('PUT', '/api/workspaces/:id/movement', (req, p, body: { resource: string; policy: string }) => http(() => {
    const { u, ws } = own(req, p.id);
    setMovement(ws, String(body.resource), policy(body.policy));
    return publicWorkspace(ws, u);
  }));
  /** The owner lets their computer take part in the project's tasks for a time (hours: 0 ends it). */
  route('PUT', '/api/workspaces/:id/lend', (req, p, body: { hours: number }) => http(() => {
    const { u, ws } = own(req, p.id);
    if (ws.kind !== 'local') throw new HttpError(400, 'only a workspace on a computer can take part this way');
    const hours = Number(body?.hours ?? 0);
    if (hours !== 0 && !(GUEST_HOURS as readonly number[]).includes(hours)) throw new HttpError(400, `hours must be 0 or one of ${GUEST_HOURS.join(', ')}`);
    setLend(ws, hours);
    return publicWorkspace(ws, u);
  }));

  // ── Guest GeoNodes: any node that speaks GeoMCP takes part in this project for a limited time (server/guests.ts) ──
  const endpointOf = (v: unknown) => {
    const url = String(v ?? '').trim().replace(/\/$/, '');
    if (!/^https?:\/\/[^/\s?#]+$/.test(url)) throw new HttpError(400, 'give the node\'s base address, e.g. http://100.64.0.2:8871');
    return url;
  };
  const keyOf = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, 400) : undefined);
  route('GET', '/api/guests', (req) => {
    const u = requireUser(req);
    const proj = requireProject(req, u, 'viewer');
    return { guests: guests().filter((g) => g.projectId === proj.id && Date.parse(g.until) > Date.now()).map((g) => publicGuest(g, u)), hours: GUEST_HOURS };
  });
  /** Does the node keep the protocol? Nothing is admitted. */
  route('POST', '/api/guests/check', async (req, _p, body: { endpoint: string; key?: string }) => {
    const u = requireUser(req);
    requireProject(req, u, 'editor');
    const no = await endpointProblem(endpointOf(body?.endpoint));
    if (no) throw new HttpError(400, no);
    const r = await checkGuest(endpointOf(body?.endpoint), keyOf(body?.key));
    return { node: r.node, ok: r.ok, checks: r.checks, cards: r.cards.length, data: r.cards.filter((c) => c.type === 'data').length, operators: r.cards.filter((c) => c.type !== 'data').length, rejected: r.rejected.slice(0, 10) };
  });
  route('POST', '/api/guests', async (req, _p, body: { endpoint: string; key?: string; hours?: number }) => {
    const u = requireUser(req);
    const proj = requireProject(req, u, 'editor');
    const hours = Number(body?.hours ?? 8);
    if (!(GUEST_HOURS as readonly number[]).includes(hours)) throw new HttpError(400, `hours must be one of ${GUEST_HOURS.join(', ')}`);
    const no = await endpointProblem(endpointOf(body?.endpoint));
    if (no) throw new HttpError(400, no);
    try { return publicGuest(await joinGuest(u, proj.id, endpointOf(body?.endpoint), keyOf(body?.key), hours), u); }
    catch (e) { if (e instanceof HttpError) throw e; throw new HttpError((e as { status?: number }).status ?? 400, (e as Error).message); }
  });
  const guestFor = (req: Parameters<typeof requireUser>[0], id: string) => {
    const u = requireUser(req);
    const g = guests().find((x) => x.id === decodeURIComponent(id));
    if (!g || !state.projects.find((p) => p.id === g.projectId)?.members.some((m) => m.userId === u.id)) throw new HttpError(404, 'unknown guest node');
    if (!publicGuest(g, u).mayRemove) throw new HttpError(403, 'only who added the node, the project owner or an administrator can change its stay');
    return { u, g };
  };
  route('PUT', '/api/guests/:id', (req, p, body: { hours: number }) => {
    const { u, g } = guestFor(req, p.id);
    const hours = Number(body?.hours);
    if (!(GUEST_HOURS as readonly number[]).includes(hours)) throw new HttpError(400, `hours must be one of ${GUEST_HOURS.join(', ')}`);
    return publicGuest(extendGuest(g.id, hours), u);
  });
  route('DELETE', '/api/guests/:id', (req, p) => {
    const { g } = guestFor(req, p.id);
    return { removed: leaveGuest(g.id) };
  });

  route('PUT', '/api/cards/:id/movement', (req, p, body: { policy: string }) => {
    const u = requireUser(req);
    const c = decides(u, decodeURIComponent(p.id));
    if (workspaceOf(c)) throw new HttpError(400, 'set this file\'s policy in its workspace');
    if (communityOf(c)) throw new HttpError(400, `this dataset is on the GeoNode ${communityOf(c)!.node}, which declares how it may move: change "policy" for the file in the node's node.json`);
    setCardPolicy(c.id, policy(body.policy));
    return { id: c.id, policy: policyOf(c) };
  });
  /** Where each step of a plan would run and what would move; nothing runs. */
  route('POST', '/api/movement/check', (req, _p, body) => {
    const u = requireUser(req);
    const proj = requireProject(req, u, 'viewer');
    const plan = PlanSchema.parse(body.plan);
    const task = body.task ? TaskSpecSchema.parse(body.task) : undefined;
    const { flat } = validateDetailed(plan, validationContext(task));
    const r = placement(flat, { projectId: proj.id });
    const name = (id: string) => getCard(id)?.discoverable.name ?? { en: id };
    return {
      ok: r.ok,
      steps: Object.entries(r.steps).filter(([, x]) => x.node !== x.planned || x.hold || x.release || Object.keys(x.inPlace).length).map(([id, x]) => ({ step: id, node: x.node, planned: x.planned, moved: x.node !== x.planned, inPlace: Object.values(x.inPlace).map((c) => ({ id: c, name: name(c) })), kept: !!x.hold, released: !!x.release })),
      moves: r.moves.map((m) => ({ ...m, ...(m.cardId ? { name: name(m.cardId) } : {}), crosses: domainOf(m.from) !== domainOf(m.to) })),
      needs: r.needs.map((n) => ({ ...n, name: name(n.cardId), toName: nodeName(n.to), mine: n.owner ? n.owner === u.id : u.role === 'admin', ownerName: state.users.find((x) => x.id === n.owner)?.name })),
    };
  });
  route('GET', '/api/movement/grants', (req) => {
    const u = requireUser(req);
    // An administrator sees the approvals for platform and peer data; a person's own files stay theirs to see.
    return { grants: grants().filter((g) => mayManage(u, g)).map(grantView).reverse().slice(0, 200) };
  });
  route('POST', '/api/movement/grants', (req, _p, body: { cardId: string; to: string; scope: Grant['scope']; note?: string }) => {
    const u = requireUser(req);
    const c = decides(u, String(body.cardId));
    if (policyOf(c) !== 'ask') throw new HttpError(409, policyOf(c) === 'stay' ? 'this data stays on its node: change its policy to "ask me" before approving a move' : 'this data may already be copied: no approval is needed');
    if (!['once', 'project', 'always'].includes(body.scope)) throw new HttpError(400, 'scope must be once, project or always');
    const to = String(body.to ?? '');
    if (!to) throw new HttpError(400, 'to (a node) is required');
    const proj = body.scope === 'project' ? requireProject(req, u, 'editor') : undefined;
    return { grant: grantView(addGrant(u.id, { cardId: c.id, to, scope: body.scope, projectId: proj?.id, note: body.note })) };
  });
  route('DELETE', '/api/movement/grants/:id', (req, p) => {
    const u = requireUser(req);
    const g = grants().find((x) => x.id === p.id);
    if (!g) throw new HttpError(404, 'unknown approval');
    if (!mayManage(u, g)) throw new HttpError(404, 'unknown approval');
    return { grant: grantView(revokeGrant(g.id)!) };
  });

  route('POST', '/api/workspaces/:id/main', (req, p) => {
    const u = requireUser(req);
    const ws = getWorkspace(p.id);
    if (!ws) throw new HttpError(404, 'unknown workspace');
    const { p: proj } = member(u, ws.projectId, 'owner');
    if (ws.kind === 'local' && ws.ownerId !== u.id) throw new HttpError(403, "another member's computer cannot be the project's main workspace");
    proj.workspaceId = ws.id;
    save();
    return { ok: true };
  });

  // ── Workspaces (the connector, with its token) ──────────────────────────────────────────────────────────────────
  route('POST', '/api/workspaces/:id/connect', (req, p, body) => ahttp(() => connect(http(() => authWorkspace(p.id, req.headers.authorization)), body ?? {})));
  route('POST', '/api/workspaces/:id/heartbeat', (req, p, body) => ahttp(() => heartbeat(http(() => authWorkspace(p.id, req.headers.authorization)), body ?? {})));
  route('GET', '/api/workspaces/:id/file', (req, p, _b, url) => http(() => pullFile(authWorkspace(p.id, req.headers.authorization), String(url.searchParams.get('path') ?? ''))));

  // ── Reports and publishing ──────────────────────────────────────────────────────────────────────────────────────
  route('GET', '/api/runs/:id/report', async (req, p, _b, url) => {
    const { run } = deps.runAccess(req, p.id);
    await outlines([run]);
    return render(buildReport([{ run }], { lang: url.searchParams.get('lang') ?? 'en', figures: true, images: images(url) }), url, `report-${run.id}`);
  });
  // A session with several results (a question, then variations of it): one report holding each of them, oldest
  // first. Of the runs of one task only the latest counts; failed and cancelled runs are left out.
  route('GET', '/api/conversations/:id/report', async (req, p, _b, url) => {
    const { title, runs } = deps.sessionRuns(req, p.id);
    const parts = sessionParts(runs);
    if (!parts.length) throw new HttpError(404, 'this session has no finished result yet');
    await outlines(parts.map((x) => x.run));
    return render(buildReport(parts, { lang: url.searchParams.get('lang') ?? 'en', figures: true, title, images: images(url) }), url, `report-${p.id}`);
  });
  route('GET', '/api/publish/licences', () => ({ licences: publishLicences }));
  route('POST', '/api/runs/:id/publish-result', (req, p, body) => ahttp(async () => {
    const { u, run } = deps.runAccess(req, p.id, 'editor');
    return publishResult(run, u, body ?? {});
  }));
  // The card as an ISO 19115-3 metadata record (mdb:MD_Metadata XML), made by the SDK's own crosswalk
  // (geonexus.geocard.iso19115, SDK 1.2.0) from the GeoCard 1.1 form.
  route('GET', '/api/cards/:id/iso19115', (req, p) => {
    const c = getCard(decodeURIComponent(p.id));
    if (!c || !canSee(c, requireUser(req))) throw new HttpError(404, 'unknown card');
    const run = state.runs.find((r) => r.id === (c.extensions as { provenance?: { run?: string } } | undefined)?.provenance?.run);
    const card = toSdkGeoCard(c, run ? buildReport([{ run }]) : undefined, '1.1');
    const py = new URL('../.venv/bin/python', import.meta.url).pathname;
    let xml: string;
    try {
      xml = execFileSync(py, ['-I', '-c', 'import sys,json\nfrom geonexus.geocard.iso19115 import to_iso19115_xml\nsys.stdout.write(to_iso19115_xml(json.load(sys.stdin)))'], { input: JSON.stringify(card), encoding: 'utf8', timeout: 20_000, maxBuffer: 8 << 20 });
    } catch (e) {
      throw new HttpError(501, `ISO 19115 export needs GeoNexus-SDK 1.2.0 or later in this platform's Python environment (${String((e as { stderr?: string }).stderr ?? (e as Error).message).trim().split('\n').pop()?.slice(0, 200)})`);
    }
    return { __raw: { type: 'application/xml; charset=utf-8', body: xml, filename: `${String(card.id)}.iso19115.xml` } };
  });
  // ?version=1.0 (or an Accept-GeoCard header) asks for another version than the one written at home; unknown ones are refused.
  route('GET', '/api/cards/:id/geocard', (req, p, _b, url) => {
    const c = getCard(decodeURIComponent(p.id));
    if (!c || !canSee(c, requireUser(req))) throw new HttpError(404, 'unknown card');
    const want = url?.searchParams.get('version') ?? String(req.headers['accept-geocard'] ?? '');
    if (want && !(CARD_VERSIONS as readonly string[]).includes(want)) throw new HttpError(400, `GeoCard ${want} is not written here; available: ${CARD_VERSIONS.join(', ')}`);
    const run = state.runs.find((r) => r.id === (c.extensions as { provenance?: { run?: string } } | undefined)?.provenance?.run);
    return toSdkGeoCard(c, run ? buildReport([{ run }]) : undefined, (want || homeVersion()) as CardVersion);
  });

  // ── The task board ──────────────────────────────────────────────────────────────────────────────────────────────
  const task = (req: IncomingMessage, id: string, min: ProjectRole = 'viewer') => {
    const u = requireUser(req);
    const t = getBoardTask(id);
    if (!t) throw new HttpError(404, 'unknown task');
    const { role } = member(u, t.projectId, min);
    return { u, t, role };
  };
  route('GET', '/api/board', (req, _p, _b, url) => {
    const u = requireUser(req);
    const proj = requireProject(req, u);
    return { tasks: boardOf(proj.id, u), events: events(proj.id, url.searchParams.get('since') ?? undefined), members: proj.members.map((m) => ({ id: m.userId, name: state.users.find((x) => x.id === m.userId)?.name, role: m.role })), nodes: nodeChoices(proj.id, u), me: u.id };
  });
  route('POST', '/api/board', (req, _p, body: { title?: string; brief?: string; task?: unknown; plan?: unknown; parentId?: string; dependsOn?: string[]; coordinator?: string }) => {
    const u = requireUser(req);
    const proj = requireProject(req, u, 'editor');
    const t = http(() => createTask(u, proj.id, { ...body, task: body.task ? (TaskSpecSchema.parse(body.task) as TaskSpec) : undefined, plan: body.plan ? (PlanSchema.parse(body.plan) as Plan) : undefined }));
    return view(t, u);
  });
  route('GET', '/api/board/:id', (req, p) => {
    const { u, t } = task(req, p.id);
    const root = t.parentId ? getBoardTask(t.parentId)! : t;
    return { task: view(root, u), events: events(root.projectId, undefined, root.id), plan: state.plans.find((x) => x.id === t.versions.at(-1)?.planId) ?? null, spec: state.tasks.find((x) => x.id === t.taskId) ?? null };
  });
  route('PATCH', '/api/board/:id', (req, p, body: { title?: string; brief?: string; status?: BoardTask['status']; dependsOn?: string[] }) => {
    const { u, t } = task(req, p.id, 'editor');
    if (body.title) t.title = String(body.title).slice(0, 140);
    if (body.brief !== undefined) t.brief = String(body.brief).slice(0, 2000);
    if (body.status === 'cancelled' || (body.status === 'open' && t.status === 'cancelled')) t.status = body.status;
    if (body.dependsOn) t.dependsOn = body.dependsOn.filter((id) => id !== t.id && getBoardTask(id)?.projectId === t.projectId);
    t.updatedAt = new Date().toISOString();
    save();
    return view(t, u);
  });
  route('POST', '/api/board/:id/claim', (req, p, body: { assignee?: string | null }) => {
    const { u, t, role } = task(req, p.id, 'editor');
    const who = body?.assignee === undefined ? u.id : body.assignee;
    if (who && who !== u.id && role !== 'owner' && t.createdBy !== u.id) throw new HttpError(403, 'only the project owner or the task creator assigns others');
    if (!who && t.assignee && t.assignee !== u.id && role !== 'owner') throw new HttpError(403, `claimed by someone else`);
    http(() => claim(u, t, who, u));
    return view(t.parentId ? getBoardTask(t.parentId)! : t, u);
  });
  route('POST', '/api/board/:id/split', (req, p, body) => ahttp(async () => {
    const { u, t } = task(req, p.id, 'editor');
    await splitTask(u, t, body ?? {});
    return view(t, u);
  }));
  route('POST', '/api/board/:id/nodes', (req, p, body) => {
    const { u, t } = task(req, p.id, 'editor');
    http(() => setNodes(u, t, body ?? {}));
    return view(t.parentId ? getBoardTask(t.parentId)! : t, u);
  });
  route('POST', '/api/board/:id/run', (req, p, body: { cache?: boolean }) => {
    const { u, t } = task(req, p.id, 'editor');
    const n = t.parentId ? 1 : Math.max(1, board().filter((x) => x.parentId === t.id && x.status !== 'done').length);
    const compute = http(() => checkCompute(u, n, runningJobs(u.id)));
    const job = http(() => runParts(u, t, body ?? {}));
    http(() => settleCompute(u, compute, t.id));
    return { job };
  });
  route('POST', '/api/board/:id/accept', (req, p, body: { runId: string }) => {
    const { u, t } = task(req, p.id, 'editor');
    http(() => accept(u, t, String(body?.runId ?? '')));
    return view(t.parentId ? getBoardTask(t.parentId)! : t, u);
  });
  route('POST', '/api/board/:id/plan', (req, p, body: { plan: unknown; base?: number; note?: string }) => {
    const { u, t } = task(req, p.id, 'editor');
    return http(() => savePlan(u, t, { plan: PlanSchema.parse(body.plan) as Plan, base: body.base, note: body.note }));
  });
  route('POST', '/api/board/:id/merge', (req, p, body) => {
    const { u, t } = task(req, p.id, 'editor');
    return { merge: http(() => mergeResults(u, t, body ?? {})), task: view(t, u) };
  });
  route('GET', '/api/board/:id/merges/:v', (req, p) => {
    const { t } = task(req, p.id);
    const m = readMerge(t, Number(p.v));
    if (!m) throw new HttpError(404, 'no such version');
    return m;
  });
  route('GET', '/api/board/:id/report', (req, p, _b, url) => {
    const { t } = task(req, p.id);
    const v = url.searchParams.get('v');
    return render(http(() => boardReport(t, url.searchParams.get('lang') ?? 'en', v ? Number(v) : undefined)), url, `report-${t.id}`);
  });
  route('POST', '/api/board/:id/messages', (req, p, body: { text: string }) => {
    const { u, t } = task(req, p.id);
    const text = String(body?.text ?? '').trim();
    if (!text) throw new HttpError(400, 'empty message');
    return post(t, { kind: 'user', id: u.id, name: u.name }, 'note', text);
  });
}
