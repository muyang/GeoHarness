import type { GeoCard, Plan } from '../shared/schema/index.ts';
import { cardIdOf } from '../shared/ref.ts';
import { basePort } from '../shared/plan/expand.ts';
import { topoOrder } from '../shared/validator/contract.ts';
import { bindingTarget, COMMUNITY_NODES, GUEST_NODES, PEERS, PRIVATE_NODES } from './sdk/geonexus.ts';
import { communityOf, getCard, guestOf, newId, save, state } from './store.ts';
import { getWorkspace, workspaceOf } from './workspaces.ts';

/**
 * Movement control: what may leave the node that holds it, and where each step runs because of that.
 *
 * Data never moves unless its policy allows it; compute goes to the data instead.
 *
 *  - Every data card has a movement policy:
 *      open  it may be copied to whichever node a step runs on (public data);
 *      ask   it leaves its node only with its owner's recorded approval (a grant: this data → that node);
 *      stay  it never leaves its node.
 *    Files in a local workspace start as `stay`; everything else starts as `open`. The owner changes it.
 *  - Nodes belong to domains: the platform (GeoHarness and its own nodes), each third-party peer, each person's
 *    computer. A move inside one domain is not controlled; a move across domains is.
 *  - A step that reads restricted data runs where that data is, when the node there has the operator (the nodes of
 *    local workspaces carry the platform's operators). Open inputs are sent to it. This is recorded as a placement.
 *  - What such a step produces may leave its node when the operator summarises the restricted input per zone (it has a
 *    `zones` input, and the restricted data is not on it), or is the plain-language note. Otherwise the output is the
 *    data in another shape (reprojected, buffered, selected …): it inherits the policy and is kept on the node.
 *  - When no node can run a step without a restricted value crossing a domain, an `ask` value needs a grant and a
 *    `stay` value blocks the run. Nothing is moved first and asked later.
 *
 * The local node applies the same rules itself (geonode/local.py): it refuses to hand out a `stay` file or a kept
 * output whatever GeoHarness asks for.
 */
export type MovePolicy = 'open' | 'ask' | 'stay';
export const POLICIES: MovePolicy[] = ['open', 'ask', 'stay'];
const STRICT: Record<MovePolicy, number> = { open: 0, ask: 1, stay: 2 };
export const HUB = 'geoharness';

export interface Grant {
  id: string; cardId: string;
  /** The node the data may be copied to; `geoharness` for results brought back; `*` for any node. */
  to: string;
  /** once: the next run that needs it; project: runs of one project; always: until revoked. */
  scope: 'once' | 'project' | 'always';
  projectId?: string; by: string; at: string; note?: string;
  uses: { runId: string; at: string }[];
  revokedAt?: string;
}
const st = state as typeof state & { movement?: Record<string, MovePolicy>; grants?: Grant[] };
export const grants = (): Grant[] => (st.grants ??= []);

// ── Policy ──────────────────────────────────────────────────────────────────────────────────────────────────────────
export function policyOf(card?: GeoCard): MovePolicy {
  if (!card || card.type !== 'data') return 'open';
  const ws = workspaceOf(card);
  if (ws) return getWorkspace(ws.id)?.movement?.[ws.resource] ?? 'stay';
  return st.movement?.[card.id] ?? 'open';
}
/** The owner of a card decides how it moves: the workspace's owner, the uploader, or (for cards nobody owns) an admin. */
export const policyOwner = (card: GeoCard): string | undefined => workspaceOf(card)?.owner ?? guestOf(card)?.by ?? communityOf(card)?.owner ?? state.ownership[card.id]?.userId;
export function setCardPolicy(cardId: string, policy: MovePolicy) {
  st.movement = { ...(st.movement ?? {}) };
  if (policy === 'open') delete st.movement[cardId]; else st.movement[cardId] = policy;
  save();
}

// ── Nodes and domains ───────────────────────────────────────────────────────────────────────────────────────────────
/** The node that holds a card's data (uploads and published results are held by GeoHarness itself). */
export const homeOf = (card?: GeoCard): string => (card && bindingTarget(card)?.node) || HUB;
export function domainOf(node: string): string {
  if (PRIVATE_NODES.has(node) || /^local-[a-z0-9]+$/.test(node)) return `local:${node}`;
  if (PEERS.some((p) => p.id === node) || GUEST_NODES.has(node) || COMMUNITY_NODES.has(node) || state.nodes.some((n) => n.id === node && n.role !== 'owner')) return `peer:${node}`;
  return 'platform';
}
/** Can a node other than the operator's own run this skill? Local workspace nodes and community nodes say which skills they carry. */
export function canRun(node: string, skill: string): boolean {
  const community = COMMUNITY_NODES.get(node);
  if (community) return community.ok && community.carries.has(skill);
  const own = PRIVATE_NODES.get(node);
  if (!own) return false;
  const ws = getWorkspace(own.workspaceId);
  return !!ws?.node?.online && !!ws.node.skills?.includes(skill);
}

// ── Grants ──────────────────────────────────────────────────────────────────────────────────────────────────────────
const live = (g: Grant) => !g.revokedAt && (g.scope !== 'once' || !g.uses.length);
export function grantFor(cardId: string, to: string, projectId?: string): Grant | undefined {
  return grants().find((g) => live(g) && g.cardId === cardId && (g.to === to || g.to === '*') && (g.scope !== 'project' || g.projectId === projectId));
}
export function addGrant(by: string, g: { cardId: string; to: string; scope: Grant['scope']; projectId?: string; note?: string }): Grant {
  const have = grants().find((x) => live(x) && x.cardId === g.cardId && x.to === g.to && x.scope === g.scope && x.projectId === g.projectId);
  if (have) return have;
  const grant: Grant = { id: newId('grant'), cardId: g.cardId, to: g.to, scope: g.scope, ...(g.scope === 'project' ? { projectId: g.projectId } : {}), by, at: new Date().toISOString(), ...(g.note ? { note: g.note.slice(0, 200) } : {}), uses: [] };
  grants().push(grant);
  save();
  return grant;
}
export function revokeGrant(id: string) {
  const g = grants().find((x) => x.id === id);
  if (g && !g.revokedAt) { g.revokedAt = new Date().toISOString(); save(); }
  return g;
}

// ── Placement ───────────────────────────────────────────────────────────────────────────────────────────────────────
type Step = Plan['steps'][number];
/** A value that is restricted data, or restricted data in another shape. */
interface Bound { home: string; policy: MovePolicy; sources: string[] }
export interface Move { step: string; what: string; label: string; cardId?: string; from: string; to: string; policy: MovePolicy;
  /** open: the policy allows copies; same_domain: no boundary crossed; grant: the owner approved; summary: figures per zone made from data that did not move. */
  basis: 'open' | 'grant' | 'same_domain' | 'summary'; grant?: string }
export interface Need {
  step: string; cardId: string; label: string; from: string; to: string; policy: MovePolicy;
  /** ask: the owner can approve it; blocked: the policy forbids it. */
  status: 'ask' | 'blocked';
  /** data: the step cannot run otherwise; result: the output stays on its node unless approved (the run still works). */
  kind: 'data' | 'result';
  owner?: string; why: string;
}
export interface StepPlace {
  /** Where the step runs, and where its operator normally runs. */
  node: string; planned: string;
  /** Inputs read where they are, without leaving the node (port → card). */
  inPlace: Record<string, string>;
  /** The outputs are restricted data in another shape: they are kept on `node`. */
  hold?: Bound;
  /** The outputs come back although restricted: the owner approved it. */
  release?: boolean;
  moves: Move[];
}
export interface Placement { steps: Record<string, StepPlace>; moves: Move[]; needs: Need[]; ok: boolean }

const label = (id: string) => getCard(id)?.discoverable.name.en ?? id;
/** Does the operator reduce the restricted inputs to figures per zone (or to a note)? Then its output may leave. */
export function summarises(op: GeoCard | undefined, restrictedPorts: string[]): boolean {
  const skill = op && bindingTarget(op)?.skill;
  if (skill === 'uncertainty-note') return true;
  const ports = (op?.invocable?.inputs ?? []).map((p) => p.name);
  return ports.includes('zones') && !restrictedPorts.map(basePort).includes('zones');
}

export function createMover(opts: { projectId?: string } = {}) {
  const bound = new Map<string, Bound>();
  const nodeOf = new Map<string, string>();
  /** Steps that reduced restricted data to a summary: what they pass on is not the data, and says so. */
  const summary = new Map<string, MovePolicy>();
  const usedGrants = new Set<string>();

  function place(step: Step, consumers = 1): { place: StepPlace; needs: Need[] } {
    const card = getCard(step.cardId);
    const target = card && bindingTarget(card);
    const T = target?.node ?? HUB;
    const skill = target?.skill ?? '';
    const free: { what: string; label: string; from: string; cardId?: string; summaryOf?: MovePolicy }[] = [];
    const restricted: (Bound & { port: string; what: string; cardId?: string })[] = [];
    for (const [port, ref] of Object.entries(step.inputs)) {
      if (ref.startsWith('card:')) {
        const id = cardIdOf(ref)!;
        const c = getCard(id);
        const pol = policyOf(c);
        if (pol === 'open') free.push({ what: id, label: label(id), from: homeOf(c), cardId: id });
        else restricted.push({ port, what: id, cardId: id, home: homeOf(c), policy: pol, sources: [id] });
      } else if (ref.startsWith('step:')) {
        const src = ref.slice(5).split('.')[0];
        const b = bound.get(src);
        if (b) restricted.push({ port, what: ref.slice(5), ...b });
        else free.push({ what: ref.slice(5), label: ref.slice(5), from: nodeOf.get(src) ?? HUB, summaryOf: summary.get(src) });
      }
    }
    // Where can it run? On the operator's own node, or on a node that holds a restricted input and has the operator.
    const candidates = [...new Set([...restricted.map((r) => r.home).filter((h) => h !== T && canRun(h, skill)), T])];
    const rate = (N: string) => {
      let rank = 0;
      for (const r of restricted) {
        if (domainOf(r.home) === domainOf(N)) continue;
        for (const s of r.sources) {
          const pol = policyOf(getCard(s));
          rank = Math.max(rank, pol === 'stay' ? 3 : grantFor(s, N, opts.projectId) ? 1 : 2);
        }
      }
      return rank;
    };
    const N = candidates.map((n) => ({ n, rank: rate(n) })).sort((a, b) => a.rank - b.rank)[0].n;
    const needs: Need[] = [];
    const moves: Move[] = [];
    const inPlace: Record<string, string> = {};
    for (const f of free) if (f.from !== N) moves.push({ step: step.id, what: f.what, label: f.label, cardId: f.cardId, from: f.from, to: N, policy: f.summaryOf ?? 'open', basis: f.summaryOf ? 'summary' : 'open' });
    for (const r of restricted) {
      if (r.home === N) { if (r.cardId) inPlace[r.port] = r.cardId; continue; }
      if (domainOf(r.home) === domainOf(N)) { moves.push({ step: step.id, what: r.what, label: r.cardId ? label(r.cardId) : r.what, cardId: r.cardId, from: r.home, to: N, policy: r.policy, basis: 'same_domain' }); continue; }
      for (const s of r.sources) {
        const pol = policyOf(getCard(s));
        const g = pol === 'ask' ? grantFor(s, N, opts.projectId) : undefined;
        if (g) { usedGrants.add(g.id); moves.push({ step: step.id, what: r.what, label: label(s), cardId: s, from: r.home, to: N, policy: pol, basis: 'grant', grant: g.id }); continue; }
        const cannot = r.home !== T && !canRun(r.home, skill)
          ? (PRIVATE_NODES.has(r.home) ? `${r.home} cannot run ${skill || step.cardId} (restart its connector with the operators, or it is offline)`
            : COMMUNITY_NODES.has(r.home) ? `${r.home} does not carry ${skill || step.cardId} (start the node with --carry so the platform's operators run where its data is, or it is offline)` : `${r.home} does not offer ${skill || step.cardId}`)
          : `this step also needs data that may not leave ${[...new Set(restricted.map((x) => x.home))].filter((h) => h !== r.home).join(', ') || 'another node'}`;
        needs.push({ step: step.id, cardId: s, label: label(s), from: r.home, to: N, policy: pol, status: pol === 'ask' ? 'ask' : 'blocked', kind: 'data', owner: policyOwner(getCard(s)!), why: cannot });
      }
    }
    const out: StepPlace = { node: N, planned: T, inPlace, moves };
    if (restricted.length && !summarises(card, restricted.map((r) => r.port))) {
      const sources = [...new Set(restricted.flatMap((r) => r.sources))];
      const policy = restricted.map((r) => r.policy).sort((a, b) => STRICT[b] - STRICT[a])[0];
      const b: Bound = { home: N, policy, sources };
      if (domainOf(N) !== 'platform') {
        // The output would have to cross to GeoHarness to be shown or passed on: only with a grant for every source.
        const gs = sources.map((s) => (policyOf(getCard(s)) === 'ask' ? grantFor(s, HUB, opts.projectId) : undefined));
        if (gs.every(Boolean)) {
          for (const [i, g] of gs.entries()) { usedGrants.add(g!.id); moves.push({ step: step.id, what: `${step.id} (result)`, label: label(sources[i]), cardId: sources[i], from: N, to: HUB, policy: 'ask', basis: 'grant', grant: g!.id }); }
          out.release = true;
          b.home = HUB;
        } else {
          out.hold = b;
          // A result nobody downstream reads is what the person asked for: say that it stays, and whether it could come back.
          if (!consumers) for (const s of sources) { const pol = policyOf(getCard(s)); needs.push({ step: step.id, cardId: s, label: label(s), from: N, to: HUB, policy: pol, status: pol === 'ask' ? 'ask' : 'blocked', kind: 'result', owner: policyOwner(getCard(s)!), why: `the result of ${step.id} is this data in another shape, so it is kept on ${N}` }); }
        }
      }
      bound.set(step.id, b);
    } else if (restricted.length) summary.set(step.id, restricted.map((r) => r.policy).sort((a, b) => STRICT[b] - STRICT[a])[0]);
    nodeOf.set(step.id, out.release ? HUB : N);
    return { place: out, needs };
  }

  return {
    place,
    /** The grants the placement relied on are used by this run (a one-time grant is spent). */
    commit(runId: string) {
      const at = new Date().toISOString();
      for (const g of grants()) if (usedGrants.has(g.id)) g.uses.push({ runId, at });
      if (usedGrants.size) save();
    },
  };
}

/** Where every step of a plan would run and what would move, without running anything. */
export function placement(plan: Plan, opts: { projectId?: string } = {}): Placement {
  const mover = createMover(opts);
  const order = topoOrder(plan) ?? plan.steps;
  // Steps kept ready as fallbacks do not count as readers of a result.
  const readers = (id: string) => plan.steps.filter((s) => Object.values(s.inputs).some((r) => r.startsWith(`step:${id}.`))).length;
  const steps: Record<string, StepPlace> = {};
  const needs: Need[] = [];
  for (const s of order) {
    const r = mover.place(s, readers(s.id));
    steps[s.id] = r.place;
    needs.push(...r.needs);
  }
  return { steps, moves: Object.values(steps).flatMap((p) => p.moves), needs, ok: !needs.some((n) => n.kind === 'data') };
}

/** One sentence per thing that stops a run, for the run's error. */
export function explainNeeds(needs: Need[]): string {
  const data = needs.filter((n) => n.kind === 'data');
  return data.map((n) => (n.status === 'ask'
    ? `${n.label} may leave ${n.from} for ${n.to} only with its owner's approval (step ${n.step}: ${n.why})`
    : `${n.label} stays on ${n.from} and step ${n.step} cannot run there (${n.why})`)).join('; ');
}
