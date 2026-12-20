import { cardRef } from '../../../shared/ref.ts';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type { Plan, PlanFallback, PlanGroup, PlanStep, Run, TaskSpec, ValidationReport } from '../../../shared/schema/index.ts';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { useCards, type CardMeta } from '../lib/data.ts';
import { update, useApp } from '../lib/store.ts';
import { IssueList, TypeTag } from './bits.tsx';
import { Icon } from './Icon.tsx';
import { StepOutputs } from './Outputs.tsx';
import { invalidateCards } from '../lib/data.ts';
import { isData, usable } from './Assets.tsx';

/** Data cards live on the canvas as source nodes; operators are plan steps. */
/** A data card on the board; `period` pins its read to its own period (card:<id>@2010), e.g. one side of a change. */
interface DataNode { key: string; cardId: string; period?: string; position: Pt }
const dref = (d: { cardId: string; period?: string }) => `card:${d.cardId}${d.period ? `@${d.period}` : ''}`;
/**
 * Loops (steps run once per period or value) and fallbacks (a step kept ready in case another fails) travel with the
 * board. `area` is where the TaskSpec card sits (the plan's input: the task, whose area steps can read) and `report`
 * where the Report card sits (its output: what the task asked for, with the data, method and references).
 */
interface CanvasState { steps: PlanStep[]; data: DataNode[]; area: Pt | null; report?: Pt | null; groups?: PlanGroup[]; fallbacks?: PlanFallback[] }
interface Pt { x: number; y: number }
interface View { x: number; y: number; k: number }
type Edge = { step: string; port: string };

const W = 220;
const GRID = 10;
const K_MIN = 0.15;
const K_MAX = 2.5;
const STORE = 'gh.canvas';
const EMPTY: CanvasState = { steps: [], data: [], area: null };
const clamp = (v: number, a: number, b: number) => Math.min(b, Math.max(a, v));
const snap = (v: number) => Math.round(v / GRID) * GRID;
/** The step a reference reads from, without a gather or index suffix (step:s1.table[0] → s1). */
const refStep = (r: string) => r.slice(5).split('.')[0];
/** `series#2` (one of several values wired to a many-port) → `series`. */
const basePort = (k: string) => k.split('#')[0];
/** Keep only loops and fallbacks whose steps are still on the board. */
function prune(x: CanvasState): CanvasState {
  const ids = new Set(x.steps.map((s) => s.id));
  const groups = (x.groups ?? []).map((g) => ({ ...g, steps: g.steps.filter((id) => ids.has(id)) })).filter((g) => g.steps.length);
  const fallbacks = (x.fallbacks ?? []).filter((f) => ids.has(f.step) && ids.has(f.use));
  return { ...x, groups: groups.length ? groups : undefined, fallbacks: fallbacks.length ? fallbacks : undefined };
}
const iterRange = (g: PlanGroup) => (g.values.length > 1 ? `${g.values[0]}–${g.values.at(-1)}` : String(g.values[0] ?? ''));

/** Column layout by dependency depth: sources on the left, each downstream layer one column to the right. */
function layout(st: CanvasState, heights: Map<string, number> = new Map()): CanvasState {
  const depth = new Map<string, number>();
  const d = (id: string, seen = new Set<string>()): number => {
    if (depth.has(id)) return depth.get(id)!;
    const s = st.steps.find((x) => x.id === id);
    if (!s || seen.has(id)) return 0;
    seen.add(id);
    const v = 1 + Math.max(0, ...Object.values(s.inputs).filter((r) => r.startsWith('step:')).map((r) => d(refStep(r), seen)), ...(st.fallbacks ?? []).filter((f) => f.use === id).map((f) => d(f.step, seen) - 1));
    depth.set(id, v);
    return v;
  };
  const colY = new Map<number, number>();
  const place = (col: number, key: string, fallback: number): Pt => {
    const y = colY.get(col) ?? 40;
    colY.set(col, y + (heights.get(key) ?? fallback) + 36);
    return { x: 40 + col * 280, y };
  };
  // Sources in the order their consumers appear, so wires cross less.
  const order = (ref: string) => { const i = st.steps.findIndex((s) => Object.values(s.inputs).includes(ref)); return i < 0 ? 1e9 : i; };
  const area = st.area ? place(0, 'area', 150) : null;
  const data = [...st.data].sort((a, b) => order(dref(a)) - order(dref(b))).map((n) => ({ ...n, position: place(0, n.key, 90) }));
  const steps = [...st.steps].sort((a, b) => d(a.id) - d(b.id)).map((s) => ({ ...s, position: place(d(s.id), s.id, 150) }));
  const out = { ...st, steps: st.steps.map((s) => steps.find((x) => x.id === s.id)!), data: st.data.map((n) => data.find((x) => x.key === n.key)!), area };
  return { ...out, report: st.steps.length ? reportPos(out) : null };
}

/** The Report card: one column right of the rightmost step, level with the top of the board. */
function reportPos(st: CanvasState): Pt {
  const xs = st.steps.map((s) => s.position?.x ?? 0), ys = [...st.steps.map((s) => s.position?.y ?? 0), ...st.data.map((d) => d.position.y), ...(st.area ? [st.area.y] : [])];
  return { x: snap(Math.max(40, ...xs) + 280), y: snap(Math.min(...ys)) };
}
/** The TaskSpec card of a board that has none yet: above the top-left node. */
function taskPos(st: CanvasState): Pt {
  const ps = [...st.data.map((d) => d.position), ...st.steps.map((s) => s.position ?? { x: 40, y: 40 })];
  return ps.length ? { x: snap(Math.min(...ps.map((p) => p.x))), y: snap(Math.min(...ps.map((p) => p.y)) - 190) } : { x: 40, y: 40 };
}

function fromPlan(plan: Plan | null): CanvasState {
  if (!plan) return EMPTY;
  const data: DataNode[] = [];
  for (const s of plan.steps) for (const ref of Object.values(s.inputs)) {
    // A read in a loop (card:<id>@each) follows the loop's period.
    const r = ref.endsWith('@each') ? { id: ref.slice(5, -5), raw: 'each' } : cardRef(ref);
    if (r && !data.some((d) => dref(d) === ref)) data.push({ key: `d${data.length}`, cardId: r.id, ...(r.raw ? { period: r.raw } : {}), position: { x: 0, y: 0 } });
  }
  // The task is always the plan's first input (a card of its own), whether or not a step reads its area.
  const st = { steps: plan.steps, data, area: plan.steps.length ? { x: 0, y: 0 } : null, groups: plan.groups, fallbacks: plan.fallbacks };
  if (!plan.steps.every((s) => s.position)) return layout(st);
  const laid = { ...layout(st), steps: plan.steps };
  return { ...laid, report: reportPos(laid) };
}

/** A plan's content without the board positions: moving a box is not an edit of the plan. */
const signature = (p: Plan) => JSON.stringify([p.steps.map(({ position: _p, ...x }) => x), p.groups ?? null, p.fallbacks ?? null]);

export const toPlan = (st: CanvasState): Plan => {
  const p = prune(st);
  return { id: 'plan_canvas', origin: 'manual', attempt: 1, steps: st.steps, assumptions: [], ...(p.groups ? { groups: p.groups } : {}), ...(p.fallbacks ? { fallbacks: p.fallbacks } : {}) };
};

export function manualTask(lang: string, base: TaskSpec | null): TaskSpec {
  const now = new Date().toISOString();
  const area = base?.area.value ? base.area : { value: { name: 'Central Wuhan', bbox: [114.2, 30.5, 114.4, 30.66] as [number, number, number, number] }, status: 'explicit' as const, source: 'map' as const, blocking: false };
  return {
    id: base?.id ?? `task_canvas_${Date.now() % 1e6}`,
    lang,
    utterance: base?.utterance ?? 'Manual canvas',
    goal: base?.goal.value ? base.goal : { value: 'manual', status: 'explicit', source: 'user', blocking: false },
    area: { ...area, blocking: false },
    time: base?.time.status === 'explicit' ? base.time : { value: null, status: 'assumption', source: 'default', blocking: false },
    outputs: { value: [], status: 'explicit', source: 'user', blocking: false },
    data: { value: {}, status: 'explicit', source: 'user', blocking: false },
    params: { value: {}, status: 'explicit', source: 'user', blocking: false },
    acceptance: base?.acceptance ?? [],
    createdAt: base?.createdAt ?? now,
  };
}

const EXAMPLE_BUFFER = (): CanvasState => layout({
  data: [
    { key: 'd0', cardId: 'gc:data/osm-bus-stops', position: { x: 0, y: 0 } },
    { key: 'd1', cardId: 'gc:data/worldpop-2020', position: { x: 0, y: 0 } },
    { key: 'd2', cardId: 'gc:data/admin-districts', position: { x: 0, y: 0 } },
  ],
  steps: [
    { id: 'buf', cardId: 'gc:operator/buffer', inputs: { features: 'card:gc:data/osm-bus-stops' }, params: { distance: 800 } },
    { id: 'cov', cardId: 'gc:operator/coverage-ratio', inputs: { service_area: 'step:buf.buffer', population: 'card:gc:data/worldpop-2020', zones: 'card:gc:data/admin-districts' }, params: {} },
    { id: 'map', cardId: 'gc:operator/choropleth', inputs: { features: 'step:cov.coverage' }, params: { classes: 5 } },
  ],
  area: { x: 0, y: 0 },
});

/**
 * Templates a new session can start from. There is no one shape for every question, so each is named for what it
 * does. Data that every area has (global layers) is wired in; what depends on the question is left open and the
 * note on the first step says what to connect. Cards a catalogue does not have are left out, their inputs open.
 */
type Template = { id: string; data: string[]; steps: (note: string) => PlanStep[] };
const NOTE = 'gc:skill/uncertainty-note', MAP = 'gc:operator/choropleth', RMAP = 'gc:operator/raster-map';
const S2 = 'gc:data/ggpg.s2-l2a-reflectance', DEM = 'gc:data/ggpg.cop-dem-90';
const TEMPLATES: Template[] = [
  { id: 'zonal', data: [], steps: (note): PlanStep[] => [
    { id: 'zonal1', cardId: 'gc:operator/zonal-mean', inputs: {}, params: {}, rationale: note },
    { id: 'map1', cardId: MAP, inputs: { features: 'step:zonal1.table' }, params: { classes: 5 } },
    { id: 'note1', cardId: NOTE, inputs: { result: 'step:zonal1.table' }, params: {} },
  ] },
  { id: 'count', data: [], steps: (note): PlanStep[] => [
    { id: 'count1', cardId: 'gc:operator/point-count', inputs: {}, params: {}, rationale: note },
    { id: 'map1', cardId: MAP, inputs: { features: 'step:count1.table' }, params: { classes: 5 } },
    { id: 'note1', cardId: NOTE, inputs: { result: 'step:count1.table' }, params: {} },
  ] },
  { id: 'index', data: [S2], steps: (note): PlanStep[] => [
    { id: 'index1', cardId: 'gc:operator/ggpg.index-ndvi', inputs: { reflectance: `card:${S2}` }, params: { index: 'ndvi' }, rationale: note },
    { id: 'image1', cardId: RMAP, inputs: { values: 'step:index1.index' }, params: { palette: 'auto', band: '' } },
  ] },
  { id: 'terrain', data: [DEM], steps: (note): PlanStep[] => [
    { id: 'slope1', cardId: 'gc:operator/wbt.slope', inputs: { dem: `card:${DEM}` }, params: { tool: 'Slope', units: 'degrees' }, rationale: note },
    { id: 'image1', cardId: RMAP, inputs: { values: 'step:slope1.output' }, params: { palette: 'auto', band: '' } },
  ] },
];
function fromTemplate(tp: Template, note: string, has: (id: string) => boolean): CanvasState {
  const data = tp.data.filter(has);
  const steps = tp.steps(note).filter((x) => has(x.cardId));
  const ids = new Set(steps.map((x) => x.id));
  return layout({
    data: data.map((cardId, i) => ({ key: `d${i}`, cardId, position: { x: 0, y: 0 } })),
    steps: steps.map((x) => ({ ...x, inputs: Object.fromEntries(Object.entries(x.inputs).filter(([, r]) => (r.startsWith('card:') ? data.includes(r.slice(5)) : ids.has(r.slice(5).split('.')[0])))) })),
    area: { x: 0, y: 0 },
  });
}

interface Saved { st: CanvasState; view: View; loadedId: string | null; dirty: boolean }
/** Each session has its own canvas (kept in this browser); a new session starts empty. */
const sessKey = (sid: string | null | undefined) => (sid ? `gh.cv.s.${sid}` : null);
const restore = (sid?: string | null): Saved | null => {
  try {
    const k = sessKey(sid);
    return JSON.parse((k && localStorage.getItem(k)) || sessionStorage.getItem(STORE) || 'null');
  } catch { return null; }
};
function keep(sid: string | null | undefined, v: Saved) {
  sessionStorage.setItem(STORE, JSON.stringify(v));
  const k = sessKey(sid);
  if (!k) return;
  try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* storage full: the tab copy remains */ }
}

const isTyping = (el: EventTarget | null) => el instanceof HTMLElement && (el.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName));

/**
 * The plan editor shown in the workbench's Canvas view. Same contract validation as the planner on every change;
 * pan/zoom (wheel, trackpad, drag, keyboard), multi-select, drag-to-connect, undo/redo and a minimap.
 */
/**
 * The canvas edits the session's one plan, the same one the chat shows and runs: every change is passed on
 * (`onChange`, after validation), and a new plan from the chat is shown here at once (the previous board stays one
 * undo away). Runs start from the chat's plan card, or ⌘↵ here.
 */
export function CanvasEditor({ active, source, onChange, onRun, lead, taskNode, taskInspector, reportNode, reportInspector, focus, onAssets }: {
  active: boolean; source: Plan | null; onChange: (plan: Plan | null, report: ValidationReport | null) => void; onRun: (plan: Plan) => void;
  /** Shown first in the toolbar (the workbench's Canvas / Results switch). */ lead?: ReactNode;
  /** The TaskSpec card's body and what selecting it shows (the task in detail); the same for the Report card. */
  taskNode?: ReactNode; taskInspector?: ReactNode; reportNode?: ReactNode; reportInspector?: ReactNode;
  /** Select a card from outside (the chat's "Details" opens the TaskSpec card; a plan step opens its card). */
  focus?: { key: string; n: number } | null;
  /** Open the session's assets (the one place products are searched and chosen). */
  onAssets?: () => void;
}) {
  const { t, pick, lang } = useI18n();
  const { task, canvasAdd, session, assets, lastRun } = useApp();
  const sid = session?.id ?? null;
  const cards = useCards();
  const saved = useRef(restore(sid));
  const [st, setStRaw] = useState<CanvasState>(saved.current?.st ?? EMPTY);
  const stRef = useRef(st);
  const hist = useRef<{ past: CanvasState[]; future: CanvasState[] }>({ past: [], future: [] });
  const [, bumpHist] = useState(0);
  const [view, setView] = useState<View>(saved.current?.view ?? { x: 0, y: 0, k: 1 });
  const loaded = useRef<string | null>(saved.current?.loadedId ?? null);
  const dirty = useRef(saved.current?.dirty ?? false);
  /** What the chat last knows of this board (its plan without positions): edits that change it are passed on. */
  // A board restored from the browser is the session's plan already (its edits reached the chat when they were made).
  const synced = useRef<string>(saved.current?.st?.steps.length ? signature(toPlan(saved.current.st)) : '');
  /** The chat's own plan last shown here: editing back to it (undo) gives that plan back, not a copy. */
  const base = useRef<{ id: string; sig: string } | null>(saved.current?.loadedId && synced.current ? { id: saved.current.loadedId, sig: synced.current } : null);
  /** The chat's new plan replaced edits made here: offer to undo. */
  const [replaced, setReplaced] = useState(false);
  const [sel, setSel] = useState<string[]>([]);
  const [edge, setEdge] = useState<Edge | null>(null);
  const [armed, setArmed] = useState<{ ref: string; label: string } | null>(null);
  const [report, setReport] = useState<ValidationReport | null>(null);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'warn' | 'bad'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [issuesOpen, setIssuesOpen] = useState(false);
  // The session's last run, when it ran this very plan: the board marks each step with how it went.
  const run: Run | null = lastRun && lastRun.planId === loaded.current ? lastRun : null;
  const fitReq = useRef(0);
  const [fitTick, setFitTick] = useState(0);
  const requestFit = () => { fitReq.current++; setFitTick((n) => n + 1); };

  /** A change worth undoing. */
  const edit = useCallback((f: (x: CanvasState) => CanvasState) => {
    const cur = stRef.current;
    const next = f(cur);
    if (next === cur) return;
    hist.current.past.push(cur);
    if (hist.current.past.length > 200) hist.current.past.shift();
    hist.current.future = [];
    dirty.current = true;
    stRef.current = next;
    setStRaw(next);
    bumpHist((n) => n + 1);
  }, []);
  /** A live change (dragging): the undo point was taken when the drag started. */
  const live = useCallback((f: (x: CanvasState) => CanvasState) => { stRef.current = f(stRef.current); setStRaw(stRef.current); }, []);
  const checkpoint = useCallback(() => { hist.current.past.push(stRef.current); hist.current.future = []; dirty.current = true; bumpHist((n) => n + 1); }, []);
  const undo = () => { const p = hist.current.past.pop(); if (!p) return; hist.current.future.push(stRef.current); stRef.current = p; setStRaw(p); bumpHist((n) => n + 1); };
  const redo = () => { const f = hist.current.future.pop(); if (!f) return; hist.current.past.push(stRef.current); stRef.current = f; setStRaw(f); bumpHist((n) => n + 1); };

  function load(plan: Plan | null, fresh = false) {
    const next = fresh ? EMPTY : fromPlan(plan);
    edit(() => next);
    loaded.current = plan?.id ?? null;
    if (plan) { synced.current = signature(toPlan(next)); base.current = { id: plan.id, sig: synced.current }; }
    dirty.current = false;
    setSel([]); setEdge(null); setArmed(null); setReplaced(false);
    requestFit();
  }

  // Persist the whole canvas (positions, view) with its session.
  const sidRef = useRef(sid);
  useEffect(() => {
    const h = setTimeout(() => keep(sidRef.current, { st, view, loadedId: loaded.current, dirty: dirty.current }), 200);
    return () => clearTimeout(h);
  }, [st, view]);

  // Another session: keep this canvas with the one being left, and show the other's (a new session starts empty).
  // The first question of an unsaved conversation creates its session: the canvas stays, it belongs to that session.
  useEffect(() => {
    const prev = sidRef.current;
    if (prev === sid) return;
    sidRef.current = sid;
    if (prev) keep(prev, { st: stRef.current, view, loadedId: loaded.current, dirty: dirty.current });
    const k = sessKey(sid);
    const next: Saved | null = k ? (() => { try { return JSON.parse(localStorage.getItem(k) ?? 'null'); } catch { return null; } })() : null;
    if (!next && !prev) return;
    const to = next?.st ?? EMPTY;
    stRef.current = to; setStRaw(to);
    hist.current = { past: [], future: [] }; bumpHist((n) => n + 1);
    loaded.current = next?.loadedId ?? null;
    synced.current = to.steps.length ? signature(toPlan(to)) : '';
    dirty.current = next?.dirty ?? false;
    setSel([]); setEdge(null); setArmed(null); setReplaced(false); setMsg(null); setReport(null);
    if (next?.view) setView(next.view); else requestFit();
  }, [sid]);

  // A new plan from the chat (a question, a follow-up, a re-plan) is shown at once; edits made here are one undo away.
  useEffect(() => {
    if (!active || !source || source.id === loaded.current) return;
    const hadEdits = dirty.current && (stRef.current.steps.length > 0 || stRef.current.data.length > 0);
    load(source);
    if (hadEdits) setReplaced(true);
  }, [active, source?.id]);

  // Cards sent from the marketplace or a card page.
  useEffect(() => {
    if (!canvasAdd?.length || !cards.size) return;
    const add = canvasAdd.map((id) => cards.get(id)).filter((c): c is CardMeta => !!c);
    update({ canvasAdd: [] });
    add.forEach((c, i) => addCard(c, undefined, i));
  }, [canvasAdd, cards.size]);

  // Validate on every change.
  useEffect(() => {
    if (!st.steps.length) {
      setReport(null);
      // The board was emptied here: the session has no plan any more (⌘Z brings it back).
      if (synced.current && dirty.current) { synced.current = ''; loaded.current = null; onChange(null, null); }
      return;
    }
    const plan = toPlan(st);
    // Checked against the session's task, as a run is: a plan that drops an output the task needs is not valid.
    const h = setTimeout(() => api<ValidationReport>('/plan/validate', { plan, ...(task ? { task } : {}) }).then((r) => {
      setReport(r);
      const sig = signature(plan);
      if (sig === synced.current) return;
      synced.current = sig;
      loaded.current = base.current?.sig === sig ? base.current.id : `plan_canvas_${Date.now() % 1e6}`;
      onChange({ ...plan, id: loaded.current }, r);
    }, (e) => setMsg({ kind: 'bad', text: e.message })), 150);
    return () => clearTimeout(h);
  }, [st, task]);

  /** A workflow card that can run as one step (it declares its outputs); older ones can only be expanded. */
  const asStep = (c: CardMeta) => c.type !== 'workflow' || (c.invocable?.outputs.length ?? 0) > 0;
  const board = useRef<BoardApi | null>(null);

  function addCard(c: CardMeta, at?: Pt, i = 0) {
    const pos = at ?? board.current?.centre(i) ?? { x: 40 + i * 30, y: 40 + i * 30 };
    if (isData(c)) {
      const key = `d${Date.now() % 1e6}${i}`;
      // A second node of the same card is allowed once the first is pinned to a period (two times of one source).
      edit((x) => (x.data.some((d) => d.cardId === c.id && !d.period) ? x : { ...x, data: [...x.data, { key, cardId: c.id, position: pos }] }));
      setSel([key]);
      return;
    }
    const base = c.id.split('/')[1].split('-')[0].replace(/[^a-z0-9]/g, '').slice(0, 6) || 'n';
    let n = 1;
    while (stRef.current.steps.some((s) => s.id === `${base}${n}`)) n++;
    const id = `${base}${n}`;
    const params = Object.fromEntries((c.invocable?.params ?? []).filter((p) => p.default !== undefined).map((p) => [p.name, p.default!]));
    edit((x) => ({ ...x, steps: [...x.steps, { id, cardId: c.id, version: c.version, inputs: {}, params, position: pos }] }));
    setSel([id]);
  }

  /** A solution card expanded into its steps (ids prefixed so they never clash); `replace` swaps a workflow step for them. */
  function expandSolution(c: CardMeta, at?: Pt, replace?: string) {
    const steps = c.workflow?.steps ?? [];
    if (!steps.length) return;
    let pre = c.id.split('/')[1].replace(/[^a-z0-9]/g, '').slice(0, 4) || 'w';
    let n = 1;
    while (stRef.current.steps.some((s) => s.id.startsWith(`${pre}${n}_`))) n++;
    pre = `${pre}${n}_`;
    const ren = (r: string) => (r.startsWith('step:') ? `step:${pre}${r.slice(5)}` : r);
    const wf = c.workflow!;
    const sub = fromPlan({ id: c.id, origin: 'manual', attempt: 1, assumptions: [], steps: steps.map((x) => ({ ...x, id: `${pre}${x.id}`, inputs: Object.fromEntries(Object.entries(x.inputs).map(([k, r]) => [k, ren(r)])), rationale: `From solution ${c.id}` })),
      ...(wf.groups?.length ? { groups: wf.groups.map((g) => ({ ...g, id: `${pre}${g.id}`, steps: g.steps.map((id) => `${pre}${id}`) })) } : {}),
      ...(wf.fallbacks?.length ? { fallbacks: wf.fallbacks.map((f) => ({ ...f, step: `${pre}${f.step}`, use: `${pre}${f.use}` })) } : {}) });
    const o = at ?? board.current?.centre(0) ?? { x: 40, y: 40 };
    const shift = (q: Pt) => ({ x: q.x + o.x - 40, y: q.y + o.y - 40 });
    edit((x) => {
      let steps = [...x.steps, ...sub.steps.map((y) => ({ ...y, position: shift(y.position ?? { x: 0, y: 0 }) }))];
      // Replacing a workflow step: its wired inputs go to the inner ports they feed, its consumers to the inner outputs.
      if (replace) {
        const outer = x.steps.find((y) => y.id === replace);
        const into = new Map<string, string>();
        for (const i of wf.inputs ?? []) if (outer?.inputs[i.name]) for (const to of i.to) into.set(`${pre}${to}`, outer.inputs[i.name]);
        const outs = new Map((wf.outputs ?? []).map((o) => [o.name, `step:${pre}${o.from}`]));
        steps = steps.filter((y) => y.id !== replace).map((y) => ({ ...y, inputs: Object.fromEntries([
          ...Object.entries(y.inputs).map(([k, r]) => {
            if (!r.startsWith(`step:${replace}.`)) return [k, r];
            const [port, tail = ''] = r.slice(6 + replace.length).split(/(?=\[)/);
            return [k, outs.has(port) ? `${outs.get(port)}${tail}` : r];
          }),
          ...[...into].filter(([to]) => to.startsWith(`${y.id}.`)).map(([to, r]) => [to.slice(y.id.length + 1), r]),
        ]) }));
      }
      return prune({
        ...x,
        steps,
        data: [...x.data, ...sub.data.filter((d) => !x.data.some((e) => dref(e) === dref(d))).map((d) => ({ ...d, key: `${pre}${d.key}`, position: shift(d.position) }))],
        area: x.area ?? (sub.area ? shift(sub.area) : null),
        groups: [...(x.groups ?? []).map((g) => ({ ...g, steps: g.steps.flatMap((id) => (id === replace ? sub.steps.map((y) => y.id) : [id])) })), ...(sub.groups ?? [])],
        fallbacks: [...(x.fallbacks ?? []), ...(sub.fallbacks ?? [])],
      });
    });
    setSel(sub.steps.map((y) => y.id));
    setMsg({ kind: 'ok', text: t('cv.expanded', { id: c.id, n: sub.steps.length }) });
  }

  function useTemplate(tp: Template) {
    const next = fromTemplate(tp, t(`cv.tpl.${tp.id}.note`), (id) => cards.has(id));
    edit(() => next);
    loaded.current = null; setSel(next.steps[0] ? [next.steps[0].id] : []); requestFit();
  }
  const templates = (
    <span className="tpl-list">
      {TEMPLATES.map((tp) => <button key={tp.id} className="btn sm" onClick={() => useTemplate(tp)} title={t(`cv.tpl.${tp.id}.note`)}><Icon name="canvas" size={13} />{t(`cv.tpl.${tp.id}`)}</button>)}
    </span>
  );

  /** Save the selection (or the whole board) as a reusable solution card. */
  async function saveSolution() {
    const keys = sel.filter((k) => st.steps.some((s) => s.id === k));
    const steps = keys.length ? st.steps.filter((s) => keys.includes(s.id)) : st.steps;
    if (!steps.length) return;
    const name = prompt(t('cv.solutionName'));
    if (!name?.trim()) return;
    try {
      const ids = new Set(steps.map((x) => x.id));
      const p = prune({ ...st, steps });
      const groups = p.groups?.filter((g) => g.steps.every((id) => ids.has(id)));
      const fallbacks = p.fallbacks?.filter((f) => ids.has(f.step) && ids.has(f.use));
      const r = await api<{ card: { id: string } }>('/workflows', { name: name.trim(), steps: steps.map(({ position: _p, ...x }) => x), task, ...(groups?.length ? { groups } : {}), ...(fallbacks?.length ? { fallbacks } : {}) });
      invalidateCards();
      setMsg({ kind: 'ok', text: t('cv.solutionSaved', { id: r.card.id }) });
    } catch (e) { setMsg({ kind: 'bad', text: (e as Error).message }); }
  }

  const [drafts, setDrafts] = useState<{ name: string; at: string; st: CanvasState }[]>(() => { try { return JSON.parse(localStorage.getItem('gh.cv.drafts') ?? '[]'); } catch { return []; } });
  function saveDraft() {
    const name = prompt(t('cv.saveDraft'), `${task?.utterance?.slice(0, 40) ?? 'Draft'} · ${new Date().toLocaleString()}`);
    if (!name) return;
    const next = [{ name, at: new Date().toISOString(), st: stRef.current }, ...drafts.filter((d) => d.name !== name)].slice(0, 20);
    setDrafts(next); localStorage.setItem('gh.cv.drafts', JSON.stringify(next));
    setMsg({ kind: 'ok', text: t('cv.draftSaved') });
  }

  function connect(stepId: string, port: string, ref = armed?.ref) {
    if (!ref || ref === `step:${stepId}` || ref.startsWith(`step:${stepId}.`)) return;
    edit((x) => ({ ...x, steps: x.steps.map((s) => (s.id === stepId ? { ...s, inputs: { ...s.inputs, [port]: ref } } : s)) }));
    setArmed(null);
  }
  function disconnect(stepId: string, port: string) {
    edit((x) => ({ ...x, steps: x.steps.map((s) => (s.id === stepId ? { ...s, inputs: Object.fromEntries(Object.entries(s.inputs).filter(([k]) => k !== port)) } : s)) }));
    setEdge(null);
  }
  /** Pin (or unpin) a data node's read to its own period; every wire from it follows. */
  function setPeriod(key: string, period: string | undefined) {
    edit((x) => {
      const node = x.data.find((d) => d.key === key);
      if (!node) return x;
      const from = dref(node), to = dref({ ...node, period });
      if (from === to || x.data.some((d) => d.key !== key && dref(d) === to)) return x;
      return {
        ...x,
        data: x.data.map((d) => (d.key === key ? { ...d, period } : d)),
        steps: x.steps.map((s) => ({ ...s, inputs: Object.fromEntries(Object.entries(s.inputs).map(([k, r]) => [k, r === from ? to : r])) })),
      };
    });
  }
  /** Run the selected steps once per value (periods or a parameter); their time-indexed reads follow the loop. */
  function makeLoop(ids: string[], values: string[], over: 'period' | 'param') {
    edit((x) => {
      const inLoop = new Set((x.groups ?? []).flatMap((g) => g.steps));
      const take = ids.filter((id) => x.steps.some((s) => s.id === id) && !inLoop.has(id));
      if (!take.length || values.length < 2) return x;
      let n = 1;
      while ((x.groups ?? []).some((g) => g.id === `g${n}`)) n++;
      const body = new Set(take);
      return {
        ...x,
        groups: [...(x.groups ?? []), { id: `g${n}`, steps: take, over, values: over === 'param' ? values.map((v) => (/^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v)) : values }],
        // A period loop: the body's data reads without a period of their own follow it.
        steps: over === 'period' ? x.steps.map((s) => (body.has(s.id) ? { ...s, inputs: Object.fromEntries(Object.entries(s.inputs).map(([k, r]) => [k, r.startsWith('card:') && !r.includes('@') && cards.get(r.slice(5))?.discoverable.coverage.temporal ? `${r}@each` : r])) } : s)) : x.steps,
        data: over === 'period' ? [...x.data, ...x.data.filter((d) => !d.period && cards.get(d.cardId)?.discoverable.coverage.temporal && x.steps.some((s) => body.has(s.id) && Object.values(s.inputs).includes(dref(d))) && !x.data.some((e) => e.cardId === d.cardId && e.period === 'each')).map((d) => ({ ...d, key: `${d.key}e`, period: 'each', position: { x: d.position.x, y: d.position.y + 110 } }))] : x.data,
      };
    });
  }
  function setLoopValues(gid: string, values: string[]) {
    const num = (g: PlanGroup) => (g.over === 'param' ? values.map((v) => (/^-?\d+(\.\d+)?$/.test(v) ? Number(v) : v)) : values);
    edit((x) => ({ ...x, groups: (x.groups ?? []).map((g) => (g.id === gid && values.length >= 2 ? { ...g, values: num(g) } : g)) }));
  }
  function unloop(gid: string) {
    edit((x) => {
      const g = x.groups?.find((y) => y.id === gid);
      if (!g) return x;
      const first = g.over === 'period' ? String(g.values[0]) : undefined;
      return prune({ ...x, groups: x.groups!.filter((y) => y.id !== gid),
        // Reads that followed the loop are pinned to its first value; gathers become plain reads of the step.
        steps: x.steps.map((s) => ({ ...s, inputs: Object.fromEntries(Object.entries(s.inputs).map(([k, r]) => [k, g.steps.includes(s.id) && r.endsWith('@each') ? (first ? r.replace(/@each$/, `@${first}`) : r.replace(/@each$/, '')) : r.startsWith('step:') && g.steps.includes(refStep(r)) ? r.replace(/\[.*\]$/, '') : r])) })),
        data: x.data.map((d) => (d.period === 'each' ? { ...d, period: first } : d)).filter((d, i, all) => all.findIndex((e) => dref(e) === dref(d)) === i),
      });
    });
  }
  function makeFallback(step: string, use: string) {
    edit((x) => (step === use || (x.fallbacks ?? []).some((f) => f.step === step || f.use === use) ? x : { ...x, fallbacks: [...(x.fallbacks ?? []), { step, use, when: ['failed'] }] }));
  }
  function setFallbackWhen(use: string, when: string[]) {
    edit((x) => ({ ...x, fallbacks: (x.fallbacks ?? []).map((f) => (f.use === use ? { ...f, when: when.length ? when : ['failed'] } : f)) }));
  }
  function dropFallback(use: string) { edit((x) => prune({ ...x, fallbacks: (x.fallbacks ?? []).filter((f) => f.use !== use) })); }

  function remove(all: string[]) {
    const keys = all.filter((k) => k !== 'area' && k !== 'report');
    if (!keys.length) return;
    edit((x) => {
      const drop = new Set(x.data.filter((n) => keys.includes(n.key)).map(dref));
      const gone = (r: string) => drop.has(r) || keys.some((k) => r.startsWith(`step:${k}.`));
      return prune({
        ...x,
        steps: x.steps.filter((s) => !keys.includes(s.id)).map((s) => ({ ...s, inputs: Object.fromEntries(Object.entries(s.inputs).filter(([, r]) => !gone(r))) })),
        data: x.data.filter((n) => !keys.includes(n.key)),
      });
    });
    setSel([]);
  }
  function duplicate(keys: string[]) {
    const ids: string[] = [];
    edit((x) => {
      const steps = [...x.steps];
      for (const k of keys) {
        const s = x.steps.find((y) => y.id === k);
        if (!s) continue;
        const base = s.id.replace(/\d+$/, '');
        let n = 1;
        while (steps.some((y) => y.id === `${base}${n}`)) n++;
        steps.push({ ...s, id: `${base}${n}`, inputs: { ...s.inputs }, params: { ...s.params }, position: { x: (s.position?.x ?? 0) + 30, y: (s.position?.y ?? 0) + 30 } });
        ids.push(`${base}${n}`);
      }
      return ids.length ? { ...x, steps } : x;
    });
    if (ids.length) setSel(ids);
  }
  const posOf = (x: CanvasState, k: string): Pt | undefined => (k === 'area' ? x.area ?? undefined : k === 'report' ? x.report ?? undefined : x.data.find((d) => d.key === k)?.position ?? x.steps.find((s) => s.id === k)?.position);
  const moveTo = (x: CanvasState, ps: Map<string, Pt>): CanvasState => ({
    ...x,
    area: ps.has('area') ? ps.get('area')! : x.area,
    report: ps.has('report') ? ps.get('report')! : x.report,
    data: x.data.map((d) => (ps.has(d.key) ? { ...d, position: ps.get(d.key)! } : d)),
    steps: x.steps.map((s) => (ps.has(s.id) ? { ...s, position: ps.get(s.id)! } : s)),
  });
  const nudge = (dx: number, dy: number) => edit((x) => moveTo(x, new Map(sel.map((k) => [k, posOf(x, k)]).filter((e): e is [string, Pt] => !!e[1]).map(([k, p]) => [k, { x: p.x + dx, y: p.y + dy }]))));

  async function applyFixes() {
    setBusy(true);
    try {
      const r = await api<{ plan: Plan; applied: string[] }>('/plan/repair', { plan: toPlan(st) });
      if (!r.applied.length) { setMsg({ kind: 'warn', text: t('cv.noFixes') }); return; }
      const keep = new Map(st.steps.map((s) => [s.id, s.position]));
      edit((x) => {
        const next = { ...x, steps: r.plan.steps.map((s) => ({ ...s, position: keep.get(s.id) })), groups: r.plan.groups, fallbacks: r.plan.fallbacks };
        // New steps (inserted by the repair) get a column position; the user's layout is kept for the rest.
        const tidy = layout(next, board.current?.heights());
        return { ...next, steps: next.steps.map((s) => (s.position ? s : tidy.steps.find((y) => y.id === s.id)!)) };
      });
      setMsg({ kind: 'ok', text: t('cv.fixesApplied', { list: r.applied.join(', ') }) });
    } catch (e) {
      setMsg({ kind: 'bad', text: (e as Error).message });
    } finally { setBusy(false); }
  }

  
  // Keyboard: only while the canvas view is showing and no field has focus.
  const keys = useRef<(e: KeyboardEvent) => void>(() => {});
  keys.current = (e: KeyboardEvent) => {
    if (!active || isTyping(e.target)) return;
    const mod = e.metaKey || e.ctrlKey;
    const k = e.key.toLowerCase();
    if (mod && k === 'z') { e.preventDefault(); if (e.shiftKey) redo(); else undo(); return; }
    if (mod && k === 'y') { e.preventDefault(); redo(); return; }
    if (mod && k === 'a') { e.preventDefault(); setSel([...(st.area ? ['area'] : []), ...st.data.map((d) => d.key), ...st.steps.map((s) => s.id), ...(st.report ? ['report'] : [])]); return; }
    if (mod && k === 'd') { e.preventDefault(); duplicate(sel); return; }
    if (mod && k === 'enter') { e.preventDefault(); if (report?.ok && loaded.current && synced.current === signature(toPlan(st))) onRun({ ...toPlan(st), id: loaded.current }); return; }
    if (mod) return;
    if (k === 'delete' || k === 'backspace') { e.preventDefault(); if (edge) disconnect(edge.step, edge.port); else remove(sel); return; }
    if (k === 'escape') { setArmed(null); setSel([]); setEdge(null); return; }
    if (k.startsWith('arrow') && sel.length) {
      e.preventDefault();
      const d = e.shiftKey ? 1 : GRID;
      nudge(k === 'arrowleft' ? -d : k === 'arrowright' ? d : 0, k === 'arrowup' ? -d : k === 'arrowdown' ? d : 0);
      return;
    }
    if (k === '=' || k === '+') board.current?.zoomBy(1.2);
    else if (k === '-' || k === '_') board.current?.zoomBy(1 / 1.2);
    else if (k === '0') board.current?.zoomTo(1);
    else if (k === 'f' || k === '1') board.current?.fit();
  };
  useEffect(() => {
    const h = (e: KeyboardEvent) => keys.current(e);
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, []);

  /** The session's selected assets not on the board yet: offered over the board while the assets panel is closed. */
  const candidates = useMemo(() => (assets ?? []).map((id) => cards.get(id)).filter((c): c is CardMeta => !!c && !!usable(c)
    && !st.steps.some((x) => x.cardId === c.id) && !st.data.some((d) => d.cardId === c.id)), [assets, cards, st]);
  const one = sel.length === 1 ? sel[0] : null;
  const selStep = st.steps.find((s) => s.id === one);
  const selCard = selStep ? cards.get(selStep.cardId) : undefined;
  const selData = st.data.find((d) => d.key === one);
  const errors = report?.issues.filter((i) => i.severity === 'error').length ?? 0;
  const warnings = report?.issues.filter((i) => i.severity === 'warning').length ?? 0;
  // Evidence is per run step: a loop's steps ran once per value (s1-2000, s1-2005 …); the board shows the worst.
  const runState = useMemo(() => {
    const m = new Map<string, string>();
    const rank = (v: string) => ['ok', 'standby', 'replaced', 'skipped', 'failed'].indexOf(v);
    for (const e of run?.evidence ?? []) {
      const v = e.replacedBy ? 'replaced' : e.standby ? 'standby' : e.status;
      const id = st.steps.some((s) => s.id === e.stepId) ? e.stepId : st.steps.find((s) => e.stepId.startsWith(`${s.id}-`) && st.groups?.some((g) => g.steps.includes(s.id)))?.id;
      if (id && (!m.has(id) || rank(v) > rank(m.get(id)!))) m.set(id, v);
    }
    return m;
  }, [run, st.steps, st.groups]);
  const empty = !st.steps.length && !st.data.length && !st.area;
  // The TaskSpec card is there whenever there is a task or a board; the Report card once there are steps.
  const showTask = !!task || st.steps.length > 0 || st.data.length > 0;
  const showReport = st.steps.length > 0;
  useEffect(() => {
    if (showTask && !st.area) live((x) => ({ ...x, area: taskPos(x) }));
    if (showReport && !st.report) live((x) => ({ ...x, report: reportPos(x) }));
  }, [showTask, showReport, !!st.area, !!st.report]);
  /**
   * What goes into the report: the outputs that deliver what the TaskSpec asks for (the indicator, the map, the
   * note); without a task, the outputs nothing else reads.
   */
  const reportFrom = useMemo(() => {
    const want = (task?.outputs.value ?? []).map((o) => o.semantic).filter(Boolean) as string[];
    const standby = new Set((st.fallbacks ?? []).map((f) => f.use));
    const read = new Set(st.steps.flatMap((s) => Object.values(s.inputs)).filter((r) => r.startsWith('step:')).map(refStep));
    const outs = st.steps.filter((s) => !standby.has(s.id)).flatMap((s) => (cards.get(s.cardId)?.invocable?.outputs ?? []).map((o) => ({ s, o })));
    const asked = outs.filter(({ o }) => o.semantic && want.some((w) => o.semantic === w || o.semantic!.startsWith(`${w}.`) || w.startsWith(`${o.semantic}.`)));
    const pick = asked.length ? asked : outs.filter(({ s }) => !read.has(s.id));
    return pick.map(({ s, o }) => ({ dot: `out:${s.id}.${o.name}`, step: s.id, port: o.name, semantic: o.semantic }));
  }, [st.steps, st.fallbacks, task, cards]);
  // Selected from outside (the chat): show that card and what it holds.
  useEffect(() => {
    if (!focus?.n) return;
    setSel([focus.key]); setEdge(null); setArmed(null);
    const p = posOf(stRef.current, focus.key);
    if (p) requestAnimationFrame(() => board.current?.reveal(p));
  }, [focus?.n]);

  return (
    <div className="cvx">
      <div className="cvx-bar">
        <div className="row" style={{ gap: 4 }}>
          {lead}{lead && <span className="vsep" />}
          <button className="iconbtn" onClick={onAssets} title={t('cv.palette')} aria-label={t('cv.palette')}><Icon name="plus" size={16} /></button>
          <span className="vsep" />
          <button className="iconbtn" onClick={undo} disabled={!hist.current.past.length} title={`${t('cv.undo')} (⌘Z)`} aria-label={t('cv.undo')}><Icon name="undo" size={16} /></button>
          <button className="iconbtn" onClick={redo} disabled={!hist.current.future.length} title={`${t('cv.redo')} (⇧⌘Z)`} aria-label={t('cv.redo')}><Icon name="redo" size={16} /></button>
          <button className="iconbtn" onClick={() => { edit((x) => layout(x, board.current?.heights())); requestFit(); }} disabled={empty} title={t('cv.tidy')} aria-label={t('cv.tidy')}><Icon name="tidy" size={16} /></button>
          <details className="menu">
            <summary className="btn sm ghost">{t('cv.more')} ▾</summary>
            <div className="menu-pop" onClick={(e) => { if ((e.target as HTMLElement).closest('button')) (e.currentTarget.parentElement as HTMLDetailsElement).open = false; }}>
              <span className="menu-sep">{t('cv.template')}</span>
              {TEMPLATES.map((tp) => <button key={tp.id} onClick={() => useTemplate(tp)}>{t(`cv.tpl.${tp.id}`)}</button>)}
              <button onClick={() => { edit(() => EXAMPLE_BUFFER()); loaded.current = null; requestFit(); }}>{t('cv.loadExample')}</button>
              <button onClick={saveDraft} disabled={empty}><Icon name="save" size={13} />{t('cv.saveDraft')}</button>
              {drafts.length > 0 && <span className="menu-sep">{t('cv.drafts')}</span>}
              {drafts.slice(0, 8).map((d, i) => <button key={i} onClick={() => { edit(() => d.st); loaded.current = null; requestFit(); }}>{d.name}</button>)}
              <span className="menu-sep" />
              <button onClick={saveSolution} disabled={!st.steps.length} title={t('cv.saveSolutionHint')}><Icon name="flask" size={13} />{t('cv.saveSolution')}</button>
              <button onClick={() => load(null, true)} disabled={empty}>{t('cv.clear')}</button>
            </div>
          </details>
        </div>
        <div className="row" style={{ gap: 6 }}>
          {report && <button className={`tag ${report.ok ? 'ok' : 'bad'} tagbtn`} onClick={() => setIssuesOpen(!issuesOpen)} title={`${t('cv.validation')}${report.ok ? ` — ${t('cv.runHint')}` : ''}`}>
            {report.ok ? `${t('cv.valid')}${warnings ? ` · ${warnings}⚠` : ''}` : t('cv.invalid', { e: errors, w: warnings })}
          </button>}
        </div>
      </div>
      {replaced && (
        <div className="notice info row between" role="status" style={{ margin: '8px 12px 0' }}>
          <span>{t('cv.replaced')}</span>
          <span className="row" style={{ gap: 6 }}><button className="btn sm" onClick={() => { undo(); setReplaced(false); }}>{t('cv.undo')}</button><button className="linkbtn xs" onClick={() => setReplaced(false)}>{t('common.dismiss')}</button></span>
        </div>
      )}
      {msg && <div className={`notice ${msg.kind} row between`} role="status" style={{ margin: '8px 12px 0' }}><span>{msg.text}</span><button className="linkbtn xs" onClick={() => setMsg(null)}>{t('common.dismiss')}</button></div>}

      <div className="cvx-body" style={{ gridTemplateColumns: 'minmax(0, 1fr)' }}>

        <div className="cvx-stage">
        {candidates.length > 0 && (
          <div className="cand-strip" aria-label={t('as.candidates')}>
            <span className="xs muted" title={t('as.candHint')}><Icon name="star" size={11} /> {t('as.candidates')}</span>
            {candidates.map((c) => (
              <button key={c.id} className="pal-item" draggable onDragStart={(e) => { e.dataTransfer.setData('text/gh-card', c.id); e.dataTransfer.effectAllowed = 'copy'; }} onClick={() => (asStep(c) ? addCard(c) : expandSolution(c))} title={`${c.id} · ${t('as.candHint')}`}>
                <TypeTag type={isData(c) ? 'data' : c.type} /><span>{pick(c.discoverable.name).text}</span>
              </button>
            ))}
          </div>
        )}
        <Board
          apiRef={board} active={active} st={st} cards={cards} report={report} sel={sel} edge={edge} armed={armed} view={view} setView={setView} runState={runState}
          fitTick={fitTick} empty={<><span>{t('cv.empty')}</span><span className="xs">{t('cv.template')}</span>{templates}</>}
          showTask={showTask} showReport={showReport} taskNode={taskNode} reportNode={reportNode} reportFrom={reportFrom}
          onSelect={(keys, add) => { setEdge(null); setSel((cur) => (add ? [...new Set([...cur.filter((k) => !keys.includes(k) || keys.length > 1), ...keys.filter((k) => !cur.includes(k) || keys.length > 1)])] : keys)); }}
          onEdge={(e) => { setEdge(e); setSel([]); }}
          setArmed={setArmed} connect={connect} live={live} checkpoint={checkpoint} moveTo={moveTo} posOf={posOf}
          onDropCard={(id, at) => { const c = cards.get(id); if (c) (asStep(c) ? addCard(c, at) : expandSolution(c, at)); }}
        />

        {(armed || edge || sel.length > 0 || issuesOpen) && <aside className={`cvx-insp float ${one === 'area' || one === 'report' ? 'wide' : ''}`} aria-label={t('cv.inspector')}>
          <div className="scroll">
            {(armed || edge || sel.length > 0) && <section className="sect stack-s">
              <div className="row between"><h2>{one === 'area' ? t('cv.taskNode') : one === 'report' ? t('cv.reportNode') : t('cv.inspector')}</h2><button className="iconbtn sm" onClick={() => { setSel([]); setEdge(null); setArmed(null); }} aria-label={t('common.close')}><Icon name="x" size={14} /></button></div>
              {armed && <p className="notice info">{t('cv.connectHint', { from: armed.label })}</p>}
              {edge ? (
                <div className="stack-s">
                  <span className="mono small">{st.steps.find((s) => s.id === edge.step)?.inputs[edge.port]?.replace('card:gc:', '')} → {edge.step}.{edge.port}</span>
                  {report?.edges[`${edge.step}.${edge.port}`] && <span className="xs muted">{t(`edge.${report.edges[`${edge.step}.${edge.port}`]}`)}</span>}
                  <button className="btn sm danger" onClick={() => disconnect(edge.step, edge.port)}>{t('cv.disconnect')}</button>
                </div>
              ) : sel.length > 1 ? (
                <div className="stack-s">
                  <span className="small">{t('cv.nSelected', { n: sel.length })}</span>
                  <div className="row" style={{ gap: 6 }}>
                    <button className="btn sm" onClick={() => duplicate(sel)}>{t('cv.duplicate')}</button>
                    <button className="btn sm danger" onClick={() => remove(sel)}>{t('cv.remove')}</button>
                  </div>
                  {sel.some((k) => st.steps.some((s) => s.id === k)) && <button className="btn sm" title={t('cv.loopHint')} onClick={() => {
                    const v = prompt(t('cv.loopPrompt'), '2000,2005,2010,2015,2020');
                    const values = (v ?? '').split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
                    if (values.length >= 2) makeLoop(sel, values, values.every((x) => /^(\d{4}|latest)$/.test(x)) ? 'period' : 'param');
                  }}>{t('cv.loopMake')}</button>}
                  {sel.length === 2 && sel.every((k) => st.steps.some((s) => s.id === k)) && <button className="btn sm" title={t('cv.fallbackHint')} onClick={() => makeFallback(sel[0], sel[1])}>{t('cv.fallbackMake', { a: sel[0], b: sel[1] })}</button>}
                </div>
              ) : selStep && selCard ? (
                <div className="stack-s">
                  <a href={`#/card/${encodeURIComponent(selCard.id)}`} style={{ fontWeight: 600 }}>{pick(selCard.discoverable.name).text}</a>
                  <span className="mono xs muted">{selStep.id} · {selCard.id}@{selCard.version}</span>
                  {(selCard.invocable?.params ?? []).map((p) => (
                    <label key={p.name} className="fld">
                      <span className="l">{p.name}{p.unit ? ` (${p.unit})` : ''}</span>
                      {p.type === 'enum' ? (
                        <select value={String(selStep.params[p.name] ?? p.default ?? '')} onChange={(e) => edit((x) => ({ ...x, steps: x.steps.map((s) => (s.id === selStep.id ? { ...s, params: { ...s.params, [p.name]: e.target.value } } : s)) }))}>
                          {p.enum?.map((o) => <option key={o}>{o}</option>)}
                        </select>
                      ) : (
                        <input type={p.type === 'int' || p.type === 'number' ? 'number' : 'text'} value={String(selStep.params[p.name] ?? '')} onChange={(e) => {
                          const v = p.type === 'int' || p.type === 'number' ? (e.target.value === '' ? '' : Number(e.target.value)) : e.target.value;
                          edit((x) => ({ ...x, steps: x.steps.map((s) => (s.id === selStep.id ? { ...s, params: { ...s.params, [p.name]: v } } : s)) }));
                        }} />
                      )}
                    </label>
                  ))}
                  {(selCard.invocable?.inputs ?? []).map((ip) => {
                    const ref = selStep.inputs[ip.name];
                    return (
                      <div key={ip.name} className="row between small" style={{ gap: 6 }}>
                        <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>{ip.name} ← {ref ? ref.replace('card:gc:', '') : <span className="muted">—</span>}</span>
                        {ref ? <button className="btn sm" onClick={() => disconnect(selStep.id, ip.name)}>{t('cv.disconnect')}</button> : armed && <button className="btn sm" onClick={() => connect(selStep.id, ip.name)}>{t('cv.connect')}</button>}
                      </div>
                    );
                  })}
                  <label className="fld"><span className="l">{t('cv.note')}</span>
                    <textarea rows={2} value={selStep.rationale ?? ''} placeholder={t('cv.notePh')} onChange={(e) => edit((x) => ({ ...x, steps: x.steps.map((y) => (y.id === selStep.id ? { ...y, rationale: e.target.value } : y)) }))} />
                  </label>
                  {selCard.type === 'workflow' && <button className="btn sm" onClick={() => expandSolution(selCard, selStep.position, selStep.id)} title={t('cv.wfExpandHint')}>{t('cv.wfExpand', { n: selCard.workflow?.steps.length ?? 0 })}</button>}
                  <LoopFallback stepId={selStep.id} st={st} report={report} onValues={setLoopValues} onUnloop={unloop} onWhen={setFallbackWhen} onDrop={dropFallback} />
                  {(() => { const ev = run?.evidence.find((e) => e.stepId === selStep.id) ?? run?.evidence.filter((e) => e.stepId.startsWith(`${selStep.id}-`)).at(-1); return ev && ev.status !== 'skipped' ? <div className="stack-s"><span className="lbl">{t('cv.stepOutputs')}</span><StepOutputs e={ev} charts={false} />{ev.error && <span className="small bad-t">{ev.error}</span>}</div> : null; })()}
                  <div className="row" style={{ gap: 6 }}>
                    <button className="btn sm" onClick={() => duplicate([selStep.id])}>{t('cv.duplicate')}</button>
                    <button className="btn sm danger" onClick={() => remove([selStep.id])}>{t('cv.remove')}</button>
                  </div>
                </div>
              ) : one === 'area' ? (taskInspector ?? <p className="small muted">{t('cv.noTask')}</p>)
              : one === 'report' ? (reportInspector ?? null)
              : one && selData ? (
                <div className="stack-s">
                  <a href={`#/card/${encodeURIComponent(selData.cardId)}`} style={{ fontWeight: 600 }}>{pick(cards.get(selData.cardId)?.discoverable.name).text || selData.cardId}</a>
                  {selData && selData.period === 'each' ? <span className="xs muted">{t('cv.eachPeriodHint')}</span> : selData && cards.get(selData.cardId)?.discoverable.coverage.temporal && <DataPeriod node={selData} onSet={setPeriod} />}
                  <button className="btn sm danger" onClick={() => remove([one])}>{t('cv.remove')}</button>
                </div>
              ) : <p className="small muted">{t('cv.noSelection')}</p>}
            </section>}
            {issuesOpen && <section className="sect stack-s">
              <div className="row between"><h2>{t('cv.validation')}</h2><button className="iconbtn sm" onClick={() => setIssuesOpen(false)} aria-label={t('common.close')}><Icon name="x" size={14} /></button></div>
              {!report ? <p className="small muted">{t('cv.empty')}</p> : report.ok
                ? <div className="notice ok">{t('cv.valid')}{warnings ? ` · ${t('cv.invalid', { e: 0, w: warnings })}` : ''}</div>
                : <div className="notice bad">{t('cv.invalid', { e: errors, w: warnings })}</div>}
              {report && <IssueList issues={report.issues} />}
              {report && report.issues.some((i) => i.fix?.kind === 'insert_step') && <button className="btn sm" onClick={applyFixes} disabled={busy}>{t('cv.applyFixes')}</button>}
            </section>}
          </div>
        </aside>}
        </div>
      </div>
    </div>
  );
}

interface BoardApi { centre: (i: number) => Pt; zoomBy: (f: number) => void; zoomTo: (k: number) => void; fit: () => void; heights: () => Map<string, number>; reveal: (p: Pt) => void }

function Board(props: {
  apiRef: React.MutableRefObject<BoardApi | null>; active: boolean;
  st: CanvasState; cards: Map<string, CardMeta>; report: ValidationReport | null; sel: string[]; edge: Edge | null; armed: { ref: string; label: string } | null;
  view: View; setView: React.Dispatch<React.SetStateAction<View>>; runState: Map<string, string>; fitTick: number; empty: React.ReactNode;
  onSelect: (keys: string[], add: boolean) => void; onEdge: (e: Edge) => void; setArmed: (a: { ref: string; label: string } | null) => void;
  connect: (step: string, port: string, ref?: string) => void; live: (f: (x: CanvasState) => CanvasState) => void; checkpoint: () => void;
  moveTo: (x: CanvasState, ps: Map<string, Pt>) => CanvasState; posOf: (x: CanvasState, k: string) => Pt | undefined; onDropCard: (id: string, at: Pt) => void;
  showTask: boolean; showReport: boolean; taskNode?: ReactNode; reportNode?: ReactNode; reportFrom: { dot: string; step: string; port: string }[];
}) {
  const { st, cards, report, sel, edge, armed, view, setView, runState, active } = props;
  const { t, pick } = useI18n();
  const wrap = useRef<HTMLDivElement>(null);
  const plane = useRef<HTMLDivElement>(null);
  const [dots, setDots] = useState<Record<string, Pt>>({});
  const sizes = useRef(new Map<string, { w: number; h: number }>());
  const [, setTick] = useState(0);
  const [wheelZoom, setWheelZoom] = useState(() => localStorage.getItem('gh.cv.wheel') === 'zoom');
  const [marquee, setMarquee] = useState<{ a: Pt; b: Pt } | null>(null);
  const [wire, setWire] = useState<{ from: string; to: Pt } | null>(null);
  const [panning, setPanning] = useState(false);
  const space = useRef(false);
  const viewRef = useRef(view);
  viewRef.current = view;

  /** Screen (client) → canvas coordinates. */
  const toCanvas = (cx: number, cy: number): Pt => {
    const r = wrap.current!.getBoundingClientRect();
    const v = viewRef.current;
    return { x: (cx - r.left - v.x) / v.k, y: (cy - r.top - v.y) / v.k };
  };
  const zoomAt = (sx: number, sy: number, f: number) => setView((v) => {
    const k = clamp(v.k * f, K_MIN, K_MAX);
    const s = k / v.k;
    return { k, x: sx - (sx - v.x) * s, y: sy - (sy - v.y) * s };
  });
  const bounds = () => {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    const add = (k: string, p?: Pt | null) => {
      if (!p) return;
      const s = sizes.current.get(k) ?? { w: W, h: 120 };
      x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x + s.w); y1 = Math.max(y1, p.y + s.h);
    };
    if (props.showTask) add('area', st.area);
    st.data.forEach((d) => add(d.key, d.position));
    st.steps.forEach((s) => add(s.id, s.position));
    if (props.showReport) add('report', st.report);
    return Number.isFinite(x0) ? { x0, y0, x1, y1 } : null;
  };
  const fit = () => {
    const el = wrap.current;
    const b = bounds();
    if (!el || !el.clientWidth) return;
    if (!b) { setView({ x: 0, y: 0, k: 1 }); return; }
    const pad = 48;
    const k = clamp(Math.min((el.clientWidth - pad * 2) / (b.x1 - b.x0), (el.clientHeight - pad * 2) / (b.y1 - b.y0)), K_MIN, 1.1);
    setView({ k, x: (el.clientWidth - (b.x1 - b.x0) * k) / 2 - b.x0 * k, y: (el.clientHeight - (b.y1 - b.y0) * k) / 2 - b.y0 * k });
  };
  props.apiRef.current = {
    centre: (i) => {
      const el = wrap.current;
      if (!el) return { x: 40, y: 40 };
      const v = viewRef.current;
      return { x: snap((el.clientWidth / 2 - v.x) / v.k - W / 2 + i * 30), y: snap((el.clientHeight / 2 - v.y) / v.k - 60 + i * 30) };
    },
    zoomBy: (f) => { const el = wrap.current; if (el) zoomAt(el.clientWidth / 2, el.clientHeight / 2, f); },
    zoomTo: (k) => { const el = wrap.current; if (el) zoomAt(el.clientWidth / 2, el.clientHeight / 2, k / viewRef.current.k); },
    fit,
    heights: () => new Map([...sizes.current].map(([k, s]) => [k, s.h])),
    reveal: (p) => {
      const el = wrap.current;
      if (!el) return;
      const k = clamp(viewRef.current.k, 0.75, 1);
      // At the left edge, near the top: the inspector opens over the right of the board.
      setView({ k, x: 24 - p.x * k, y: 24 - p.y * k });
    },
  };

  // Fit after a plan is loaded (once its nodes have been measured) and when the view first becomes visible.
  useEffect(() => { if (props.fitTick) requestAnimationFrame(() => requestAnimationFrame(fit)); }, [props.fitTick]);
  useEffect(() => { if (active) setTick((n) => n + 1); }, [active]);

  // Wheel and trackpad: scroll pans, pinch or ⌘/Ctrl+wheel zooms (or the wheel always zooms, if chosen).
  useEffect(() => {
    const el = wrap.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientHeight : 1;
      const dx = e.deltaX * scale, dy = e.deltaY * scale;
      const r = el.getBoundingClientRect();
      if (e.ctrlKey || e.metaKey || (wheelZoom && !e.shiftKey)) {
        // Pinch gestures arrive as ctrl+wheel with small deltas: scale them up.
        zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-dy * (e.ctrlKey && Math.abs(dy) < 40 ? 0.012 : 0.0018)));
      } else if (e.shiftKey && !dx) setView((v) => ({ ...v, x: v.x - dy }));
      else setView((v) => ({ ...v, x: v.x - dx, y: v.y - dy }));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [wheelZoom]);

  // Space held: drag anywhere to pan.
  useEffect(() => {
    if (!active) return;
    const down = (e: KeyboardEvent) => { if (e.code === 'Space' && !isTyping(e.target)) { space.current = true; wrap.current?.classList.add('grab'); e.preventDefault(); } };
    const up = (e: KeyboardEvent) => { if (e.code === 'Space') { space.current = false; wrap.current?.classList.remove('grab'); } };
    window.addEventListener('keydown', down);
    window.addEventListener('keyup', up);
    return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); };
  }, [active]);

  // Node sizes change when fonts arrive or text wraps: re-measure.
  useEffect(() => {
    const bump = () => setTick((n) => n + 1);
    document.fonts?.ready.then(bump);
    const ro = new ResizeObserver(bump);
    wrap.current?.querySelectorAll('[data-node]').forEach((n) => ro.observe(n));
    if (wrap.current) ro.observe(wrap.current);
    return () => ro.disconnect();
  }, [st.steps.length, st.data.length, !!st.area, !!st.report, props.showTask, props.showReport]);

  // Port positions in canvas coordinates (independent of pan and zoom).
  useLayoutEffect(() => {
    const p = plane.current;
    if (!p || !wrap.current?.clientWidth) return;
    const r0 = p.getBoundingClientRect();
    const k = viewRef.current.k;
    const next: Record<string, Pt> = {};
    p.querySelectorAll<HTMLElement>('[data-dot]').forEach((el) => {
      const r = el.getBoundingClientRect();
      next[el.dataset.dot!] = { x: (r.left + r.width / 2 - r0.left) / k, y: (r.top + r.height / 2 - r0.top) / k };
    });
    p.querySelectorAll<HTMLElement>('[data-node]').forEach((el) => sizes.current.set(el.dataset.node!, { w: el.offsetWidth, h: el.offsetHeight }));
    setDots((prev) => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
  });

  /** Pan with the background (or anywhere with space / middle button); ⇧-drag on the background draws a selection box. */
  function onPointerDown(e: React.PointerEvent) {
    const target = e.target as Element;
    const onNode = !!target.closest('[data-node], .cv-ctl, .minimap, [data-wire]');
    const pan = e.button === 1 || space.current || (e.button === 0 && !onNode && !e.shiftKey);
    if (!pan && !(e.button === 0 && e.shiftKey && !onNode)) return;
    e.preventDefault();
    (document.activeElement as HTMLElement | null)?.blur?.();
    const sx = e.clientX, sy = e.clientY;
    const v0 = viewRef.current;
    let moved = false;
    if (pan) {
      setPanning(true);
      const mv = (ev: PointerEvent) => { moved ||= Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) > 3; setView({ ...v0, x: v0.x + ev.clientX - sx, y: v0.y + ev.clientY - sy }); };
      const upH = () => {
        window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', upH);
        setPanning(false);
        if (!moved && !onNode) { props.onSelect([], false); props.setArmed(null); }
      };
      window.addEventListener('pointermove', mv);
      window.addEventListener('pointerup', upH);
      return;
    }
    const a = toCanvas(sx, sy);
    setMarquee({ a, b: a });
    const mv = (ev: PointerEvent) => setMarquee({ a, b: toCanvas(ev.clientX, ev.clientY) });
    const upH = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', upH);
      const b = toCanvas(ev.clientX, ev.clientY);
      const x0 = Math.min(a.x, b.x), x1 = Math.max(a.x, b.x), y0 = Math.min(a.y, b.y), y1 = Math.max(a.y, b.y);
      const hit = (k: string, p?: Pt | null) => {
        if (!p) return false;
        const s = sizes.current.get(k) ?? { w: W, h: 100 };
        return p.x < x1 && p.x + s.w > x0 && p.y < y1 && p.y + s.h > y0;
      };
      const keys = [...(props.showTask && hit('area', st.area) ? ['area'] : []), ...st.data.filter((d) => hit(d.key, d.position)).map((d) => d.key), ...st.steps.filter((s) => hit(s.id, s.position)).map((s) => s.id), ...(props.showReport && hit('report', st.report) ? ['report'] : [])];
      setMarquee(null);
      props.onSelect(keys, true);
    };
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', upH);
  }

  /** Drag nodes (all selected ones together). Positions snap to a 10 px grid; hold Alt for free placement. */
  function dragNode(key: string, e: React.PointerEvent) {
    if (e.button !== 0 || space.current) return;
    e.stopPropagation();
    const additive = e.shiftKey || e.metaKey || e.ctrlKey;
    const group = additive ? (sel.includes(key) ? sel : [...sel, key]) : sel.includes(key) ? sel : [key];
    if (additive && sel.includes(key)) props.onSelect([key], true);
    else if (!sel.includes(key)) props.onSelect([key], additive);
    const sx = e.clientX, sy = e.clientY;
    const start = new Map<string, Pt>();
    for (const k of group) { const p = props.posOf(st, k); if (p) start.set(k, p); }
    let began = false;
    const mv = (ev: PointerEvent) => {
      const k = viewRef.current.k;
      const dx = (ev.clientX - sx) / k, dy = (ev.clientY - sy) / k;
      if (!began) { if (Math.abs(dx) + Math.abs(dy) < 3 / k) return; began = true; props.checkpoint(); }
      const f = ev.altKey ? (v: number) => v : snap;
      props.live((x) => props.moveTo(x, new Map([...start].map(([kk, p]) => [kk, { x: f(p.x + dx), y: f(p.y + dy) }]))));
    };
    const upH = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', upH); };
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', upH);
  }

  /** From an output port: drag a wire onto an input, or click to arm it and then click an input. */
  function startWire(ref: string, label: string, dot: string, e: React.PointerEvent) {
    if (e.button !== 0 || space.current) return;
    e.stopPropagation();
    e.preventDefault();
    const sx = e.clientX, sy = e.clientY;
    let dragging = false;
    const mv = (ev: PointerEvent) => {
      if (!dragging && Math.abs(ev.clientX - sx) + Math.abs(ev.clientY - sy) < 5) return;
      dragging = true;
      setWire({ from: dot, to: toCanvas(ev.clientX, ev.clientY) });
    };
    const upH = (ev: PointerEvent) => {
      window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', upH);
      setWire(null);
      if (!dragging) { props.setArmed(armed?.ref === ref ? null : { ref, label }); return; }
      const hit = document.elementFromPoint(ev.clientX, ev.clientY)?.closest<HTMLElement>('[data-inport]');
      if (hit) { const [step, port] = hit.dataset.inport!.split('|'); props.connect(step, port, ref); }
    };
    window.addEventListener('pointermove', mv);
    window.addEventListener('pointerup', upH);
  }

  const wires: { from: string; to: string; state?: string; step: string; port: string; gather: string }[] = [];
  for (const s of st.steps) for (const [port, ref] of Object.entries(s.inputs)) {
    let from = '';
    let gather = '';
    if (ref.startsWith('step:')) { from = `out:${ref.slice(5).replace(/\[.*\]$/, '')}`; gather = ref.match(/\[(-?\d*)\]$/)?.[1] ?? ''; if (ref.endsWith('[]')) gather = '*'; }
    else if (ref.startsWith('card:')) { const d = st.data.find((x) => dref(x) === ref); if (d) from = `out:${d.key}`; }
    else if (ref === 'task:area') from = 'out:area';
    if (from) wires.push({ from, to: `in:${s.id}.${basePort(port)}`, state: report?.edges[`${s.id}.${port}`], step: s.id, port, gather });
  }
  // What goes into the report: thin dashed lines from those outputs to the Report card (not editable).
  const toReport = props.showReport ? props.reportFrom.filter((r) => dots[r.dot] && dots['in:report']) : [];
  // Fallbacks: a dashed line from the step to the one kept ready in case it fails.
  const fbLines = (st.fallbacks ?? []).flatMap((f) => {
    const a = st.steps.find((x) => x.id === f.step)?.position, b = st.steps.find((x) => x.id === f.use)?.position;
    return a && b ? [{ f, a: { x: a.x + W / 2, y: a.y + (sizes.current.get(f.step)?.h ?? 80) }, b: { x: b.x + W / 2, y: b.y } }] : [];
  });
  const color = (s?: string) => (s === 'incompatible' ? '#B42318' : s === 'needs_rule' ? '#C2410C' : s === 'valid' ? '#0E6E63' : '#8A958F');
  const curve = (a: Pt, b: Pt) => { const dx = Math.max(40, Math.abs(b.x - a.x) / 2); return `M${a.x},${a.y} C${a.x + dx},${a.y} ${b.x - dx},${b.y} ${b.x},${b.y}`; };
  const b = bounds() ?? { x0: 0, y0: 0, x1: 900, y1: 600 };
  const svgBox = { x: b.x0 - 400, y: b.y0 - 400, w: b.x1 - b.x0 + 800, h: b.y1 - b.y0 + 800 };
  const grid = GRID * 2 * view.k;
  const nodeCls = (k: string, extra = '') => `node ${sel.includes(k) ? 'sel' : ''} ${extra}`;

  return (
    <div
      ref={wrap}
      className={`canvas-wrap board ${panning ? 'panning' : ''}`}
      style={{ backgroundSize: `${grid}px ${grid}px`, backgroundPosition: `${view.x}px ${view.y}px` }}
      onPointerDown={onPointerDown}
      onAuxClick={(e) => e.preventDefault()}
      onDragOver={(e) => { if (e.dataTransfer.types.includes('text/gh-card')) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } }}
      onDrop={(e) => { const id = e.dataTransfer.getData('text/gh-card'); if (!id) return; e.preventDefault(); const p = toCanvas(e.clientX, e.clientY); props.onDropCard(id, { x: snap(p.x - W / 2), y: snap(p.y - 20) }); }}
      aria-label={t('cv.board')}
    >
      <div ref={plane} className="plane" style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.k})` }}>
        <svg className="wires" style={{ left: svgBox.x, top: svgBox.y }} width={svgBox.w} height={svgBox.h} viewBox={`${svgBox.x} ${svgBox.y} ${svgBox.w} ${svgBox.h}`}>
          {wires.map((w) => {
            const a = dots[w.from], c = dots[w.to];
            if (!a || !c) return null;
            const on = edge?.step === w.step && edge.port === w.port;
            return (
              <g key={`${w.step}.${w.port}`} data-wire onPointerDown={(e) => { e.stopPropagation(); props.onEdge({ step: w.step, port: w.port }); }}>
                <path d={curve(a, c)} fill="none" stroke="transparent" strokeWidth={14} style={{ pointerEvents: 'stroke', cursor: 'pointer' }} />
                <path d={curve(a, c)} fill="none" stroke={on ? 'var(--accent)' : color(w.state)} strokeWidth={on ? 4 : w.gather === '*' ? 4.5 : 2.5} strokeDasharray={w.state === 'needs_rule' ? '6 4' : undefined} />
                {w.gather && <text x={(a.x + c.x) / 2} y={(a.y + c.y) / 2 - 6} className="wire-lbl" textAnchor="middle">{w.gather === '*' ? t('cv.gatherAll') : w.gather === '0' ? t('cv.gatherFirst') : w.gather === '-1' ? t('cv.gatherLast') : `[${w.gather}]`}</text>}
              </g>
            );
          })}
          {toReport.map((r) => <path key={`rep.${r.dot}`} d={curve(dots[r.dot], dots['in:report'])} fill="none" className="wire-report" />)}
          {fbLines.map(({ f, a, b }) => (
            <g key={`fb.${f.use}`}>
              <path d={`M${a.x},${a.y} C${a.x},${a.y + 40} ${b.x},${b.y - 40} ${b.x},${b.y}`} fill="none" stroke="#8A958F" strokeWidth={2} strokeDasharray="4 4" markerEnd="url(#fb-arrow)" />
              <text x={(a.x + b.x) / 2 + 6} y={(a.y + b.y) / 2} className="wire-lbl">{f.when.map((w) => (w === 'failed' ? t('cv.fbIfFails') : t('cv.fbIfCheck', { check: w.slice(6) }))).join(' / ')}</text>
            </g>
          ))}
          <defs><marker id="fb-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M0,0 L10,5 L0,10 z" fill="#8A958F" /></marker></defs>
          {wire && dots[wire.from] && <path d={curve(dots[wire.from], wire.to)} fill="none" stroke="var(--accent)" strokeWidth={2.5} strokeDasharray="5 4" />}
          {marquee && <rect className="marquee" x={Math.min(marquee.a.x, marquee.b.x)} y={Math.min(marquee.a.y, marquee.b.y)} width={Math.abs(marquee.b.x - marquee.a.x)} height={Math.abs(marquee.b.y - marquee.a.y)} />}
        </svg>

        {props.showTask && st.area && (
          <div data-node="area" className={nodeCls('area', 'specnode')} style={{ left: st.area.x, top: st.area.y }} onPointerDown={(e) => dragNode('area', e)}>
            <header><span className="row between"><span className="tag ty ty-task">{t('cv.taskNode')}</span><span className="xs muted">{t('cv.input')}</span></span></header>
            {props.taskNode}
            <div className="ports"><div /><div>
              <button className={`port out ${armed?.ref === 'task:area' ? 'armed' : ''}`} title={t('cv.areaPort')} onPointerDown={(e) => startWire('task:area', t('cv.areaNode'), 'out:area', e)}><span className="dot" data-dot="out:area" />area</button>
            </div></div>
          </div>
        )}

        {props.showReport && st.report && (
          <div data-node="report" className={nodeCls('report', 'specnode reportnode')} style={{ left: st.report.x, top: st.report.y }} onPointerDown={(e) => dragNode('report', e)}>
            <header><span className="row between"><span className="tag ty ty-report">{t('cv.reportNode')}</span><span className="xs muted">{t('cv.output')}</span></span></header>
            {props.reportNode}
            <div className="ports"><div>
              <span className="port in" title={t('cv.reportPort')}><span className="dot" data-dot="in:report" />{t('cv.reportIn', { n: props.reportFrom.length })}</span>
            </div><div /></div>
          </div>
        )}

        {st.data.map((d) => {
          const c = cards.get(d.cardId);
          const out = c?.invocable?.outputs[0];
          const ref = dref(d);
          const label = `${c ? pick(c.discoverable.name).text : d.cardId}${d.period ? ` · ${d.period === 'each' ? t('cv.eachPeriod') : d.period}` : ''}`;
          return (
            <div key={d.key} data-node={d.key} className={nodeCls(d.key, 'src')} style={{ left: d.position.x, top: d.position.y }}>
              <header onPointerDown={(e) => dragNode(d.key, e)}><span className="row"><TypeTag type="data" /></span><b>{label}</b></header>
              <div className="ports"><div /><div>
                {out && <button className={`port out ${armed?.ref === ref ? 'armed' : ''}`} title={`${out.kind} · ${out.semantic ?? ''} · ${out.crs ?? ''}`} onPointerDown={(e) => startWire(ref, label, `out:${d.key}`, e)}><span className="dot" data-dot={`out:${d.key}`} />{out.name}</button>}
              </div></div>
            </div>
          );
        })}

        {st.steps.map((s) => {
          const c = cards.get(s.cardId);
          const bad = report?.issues.some((i) => i.stepId === s.id && i.severity === 'error');
          const ran = runState.get(s.id);
          const p = s.position ?? { x: 0, y: 0 };
          const g = st.groups?.find((x) => x.steps.includes(s.id));
          const fbFor = st.fallbacks?.find((f) => f.use === s.id);
          const hasFb = st.fallbacks?.some((f) => f.step === s.id);
          return (
            <div key={s.id} data-node={s.id} className={nodeCls(s.id, `${bad ? 'err' : ''} ${ran ? `ran-${ran}` : ''} ${g ? 'loop' : ''} ${fbFor ? 'standby' : ''}`)} style={{ left: p.x, top: p.y }}>
              <header onPointerDown={(e) => dragNode(s.id, e)}>
                <span className="row between">{c && <TypeTag type={c.type} />}<span className="mono xs muted">{ran && <span className={`dot ${ran === 'ok' ? 'ok' : ran === 'standby' || ran === 'replaced' ? 'idle' : 'bad'}`} />}{s.id}</span></span>
                <b>{c ? pick(c.discoverable.name).text : s.cardId}</b>
                {(g || fbFor || hasFb) && <span className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
                  {g && <span className="tag info xs" title={g.values.join(', ')}>× {g.values.length} · {iterRange(g)}</span>}
                  {fbFor && <span className="tag xs" title={fbFor.note}>{t('cv.fbFor', { step: fbFor.step })}</span>}
                  {hasFb && <span className="tag xs muted">{t('cv.fbReady')}</span>}
                </span>}
              </header>
              <div className="ports">
                <div>{(c?.invocable?.inputs ?? []).map((ip) => (
                  <button key={ip.name} data-inport={`${s.id}|${ip.name}`} className={`port in ${armed ? 'target' : ''}`} title={`${ip.kind} · ${ip.semantic ?? ''}${ip.valueKind ? ' · ' + ip.valueKind : ''}`}
                    onPointerDown={(e) => e.stopPropagation()} onClick={() => (armed ? props.connect(s.id, ip.name) : props.onSelect([s.id], false))}>
                    <span className="dot" data-dot={`in:${s.id}.${ip.name}`} style={{ borderColor: report?.edges[`${s.id}.${ip.name}`] ? color(report.edges[`${s.id}.${ip.name}`]) : undefined }} />{ip.name}{ip.required === false ? '?' : ''}
                  </button>
                ))}</div>
                <div>{(c?.invocable?.outputs ?? []).map((op) => {
                  const ref = `step:${s.id}.${op.name}`;
                  return (
                    <button key={op.name} className={`port out ${armed?.ref === ref ? 'armed' : ''}`} onPointerDown={(e) => startWire(ref, `${s.id}.${op.name}`, `out:${s.id}.${op.name}`, e)}>
                      <span className="dot" data-dot={`out:${s.id}.${op.name}`} />{op.name}
                    </button>
                  );
                })}</div>
              </div>
            </div>
          );
        })}
      </div>

      {!st.steps.length && !st.data.length && <div className={`board-empty muted small stack-s ${props.showTask ? 'aside' : ''}`}>{props.empty}</div>}

      <Minimap st={{ ...st, area: props.showTask ? st.area : null, report: props.showReport ? st.report : null }} sizes={sizes.current} view={view} wrap={wrap} setView={setView} />

      <div className="cv-ctl" role="toolbar" aria-label={t('cv.zoom')}>
        <button onClick={() => props.apiRef.current?.zoomBy(1 / 1.2)} title={`${t('cv.zoomOut')} (−)`} aria-label={t('cv.zoomOut')}>−</button>
        <button className="pct mono" onClick={() => props.apiRef.current?.zoomTo(1)} title={`${t('cv.zoomReset')} (0)`}>{Math.round(view.k * 100)}%</button>
        <button onClick={() => props.apiRef.current?.zoomBy(1.2)} title={`${t('cv.zoomIn')} (+)`} aria-label={t('cv.zoomIn')}>+</button>
        <button onClick={fit} title={`${t('cv.fit')} (F)`} aria-label={t('cv.fit')}><Icon name="fit" size={14} /></button>
        <button className={wheelZoom ? 'on' : ''} aria-pressed={wheelZoom} onClick={() => { localStorage.setItem('gh.cv.wheel', wheelZoom ? 'pan' : 'zoom'); setWheelZoom(!wheelZoom); }} title={t('cv.wheelHint')}>
          {t(wheelZoom ? 'cv.wheelZoom' : 'cv.wheelPan')}
        </button>
      </div>
    </div>
  );
}

function Minimap({ st, sizes, view, wrap, setView }: { st: CanvasState; sizes: Map<string, { w: number; h: number }>; view: View; wrap: React.RefObject<HTMLDivElement | null>; setView: React.Dispatch<React.SetStateAction<View>> }) {
  const el = wrap.current;
  const rects: { x: number; y: number; w: number; h: number; k: string }[] = [];
  const add = (k: string, p?: Pt | null) => { if (p) { const s = sizes.get(k) ?? { w: W, h: 110 }; rects.push({ x: p.x, y: p.y, w: s.w, h: s.h, k }); } };
  add('area', st.area);
  st.data.forEach((d) => add(d.key, d.position));
  st.steps.forEach((s) => add(s.id, s.position));
  add('report', st.report);
  if (!el || rects.length < 2) return null;
  const vp = { x: -view.x / view.k, y: -view.y / view.k, w: el.clientWidth / view.k, h: el.clientHeight / view.k };
  const x0 = Math.min(vp.x, ...rects.map((r) => r.x)) - 40, y0 = Math.min(vp.y, ...rects.map((r) => r.y)) - 40;
  const x1 = Math.max(vp.x + vp.w, ...rects.map((r) => r.x + r.w)) + 40, y1 = Math.max(vp.y + vp.h, ...rects.map((r) => r.y + r.h)) + 40;
  const MW = 168, MH = 112;
  const s = Math.min(MW / (x1 - x0), MH / (y1 - y0));
  const centreOn = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect();
    const cx = (e.clientX - r.left) / s + x0, cy = (e.clientY - r.top) / s + y0;
    setView((v) => ({ ...v, x: el.clientWidth / 2 - cx * v.k, y: el.clientHeight / 2 - cy * v.k }));
  };
  return (
    <svg className="minimap" width={MW} height={MH} aria-hidden="true"
      onPointerDown={(e) => { e.stopPropagation(); centreOn(e); const t = e.currentTarget; t.setPointerCapture(e.pointerId); }}
      onPointerMove={(e) => { if (e.buttons & 1) centreOn(e); }}>
      {rects.map((r) => <rect key={r.k} x={(r.x - x0) * s} y={(r.y - y0) * s} width={Math.max(2, r.w * s)} height={Math.max(2, r.h * s)} rx={1.5} className="mm-node" />)}
      <rect x={(vp.x - x0) * s} y={(vp.y - y0) * s} width={vp.w * s} height={vp.h * s} className="mm-view" />
    </svg>
  );
}

/** The period a data node reads: the task's (empty), a year, a date range, or "latest". */
function DataPeriod({ node, onSet }: { node: DataNode; onSet: (key: string, period: string | undefined) => void }) {
  const { t } = useI18n();
  const [v, setV] = useState(node.period ?? '');
  useEffect(() => setV(node.period ?? ''), [node.key, node.period]);
  const ok = !v || v === 'latest' || /^\d{4}$/.test(v) || /^\d{4}-\d{2}-\d{2}\/\d{4}-\d{2}-\d{2}$/.test(v);
  return (
    <label className="field xs">
      <span>{t('cv.period')}</span>
      <input value={v} placeholder={t('cv.periodPh')} aria-invalid={!ok} onChange={(e) => setV(e.target.value.trim())} onBlur={() => ok && onSet(node.key, v || undefined)} onKeyDown={(e) => { if (e.key === 'Enter' && ok) onSet(node.key, v || undefined); }} />
      <span className="muted">{t('cv.periodHint')}</span>
    </label>
  );
}

/** Inspector section for a step in a loop, or one kept ready as a fallback. */
function LoopFallback({ stepId, st, report, onValues, onUnloop, onWhen, onDrop }: { stepId: string; st: CanvasState; report: ValidationReport | null; onValues: (gid: string, v: string[]) => void; onUnloop: (gid: string) => void; onWhen: (use: string, when: string[]) => void; onDrop: (use: string) => void }) {
  const { t } = useI18n();
  const g = st.groups?.find((x) => x.steps.includes(stepId));
  const fb = st.fallbacks?.find((f) => f.use === stepId);
  const primary = st.fallbacks?.find((f) => f.step === stepId);
  const [vals, setVals] = useState(g?.values.join(', ') ?? '');
  useEffect(() => setVals(g?.values.join(', ') ?? ''), [g?.id, g?.values.join(',')]);
  const [check, setCheck] = useState(fb?.when.find((w) => w.startsWith('check:'))?.slice(6) ?? '');
  useEffect(() => setCheck(fb?.when.find((w) => w.startsWith('check:'))?.slice(6) ?? ''), [fb?.use, fb?.when.join(',')]);
  if (!g && !fb && !primary) return null;
  const parse = (v: string) => v.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
  const issues = report?.issues.filter((i) => (i.code === 'GROUP_INVALID' || i.code === 'FALLBACK_INVALID') && (i.stepId === stepId || (fb && i.stepId === fb.step)));
  return (
    <div className="stack-s cv-loop">
      {g && <>
        <span className="lbl">{t('cv.loopTitle', { n: g.values.length, over: t(g.over === 'period' ? 'cv.loopPeriods' : 'cv.loopValues') })}</span>
        <input value={vals} onChange={(e) => setVals(e.target.value)} onBlur={() => onValues(g.id, parse(vals))} onKeyDown={(e) => { if (e.key === 'Enter') onValues(g.id, parse(vals)); }} aria-label={t('cv.loopTitle', { n: g.values.length, over: '' })} />
        <span className="xs muted">{t('cv.loopSteps', { steps: g.steps.join(', ') })}</span>
        <button className="btn sm ghost" onClick={() => onUnloop(g.id)}>{t('cv.loopRemove')}</button>
      </>}
      {fb && <>
        <span className="lbl">{t('cv.fbFor', { step: fb.step })}</span>
        {fb.note && <span className="xs muted">{fb.note}</span>}
        <label className="row small" style={{ gap: 6 }}><input type="checkbox" checked={fb.when.includes('failed')} onChange={(e) => onWhen(fb.use, [...(e.target.checked ? ['failed'] : []), ...fb.when.filter((w) => w !== 'failed')])} />{t('cv.fbIfFails')}</label>
        <label className="fld"><span className="l">{t('cv.fbCheck')}</span>
          <input value={check} placeholder="join.complete" onChange={(e) => setCheck(e.target.value.trim())} onBlur={() => onWhen(fb.use, [...fb.when.filter((w) => !w.startsWith('check:')), ...(check ? [`check:${check}`] : [])])} />
        </label>
        <button className="btn sm ghost" onClick={() => onDrop(fb.use)}>{t('cv.fbRemove')}</button>
      </>}
      {primary && !fb && <span className="xs muted">{t('cv.fbHas', { use: primary.use })}</span>}
      {issues?.map((i, k) => <span key={k} className="xs bad-t">{i.message}</span>)}
    </div>
  );
}
