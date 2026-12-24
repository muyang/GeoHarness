/**
 * The workbench: map, canvas or results, and the conversation. This file holds the page's state and layout; its parts
 * are in ./workbench (Task, Gaps, Runs, Report, Answer, Sessions, MapPane, Layout).
 */
import { useEffect, useMemo, useRef, useState } from 'react';
import type { Run, TaskSpec } from '../../../shared/schema/index.ts';
import { blockingGaps } from '../../../shared/schema/taskspec.ts';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { getApp, update, useApp, type AnswerView, type ChatMsg, type Compare, type DiagAction, type DiagView, type JobView, type PlanResult, type SubTask } from '../lib/store.ts';
import { useSession } from '../lib/session.ts';
import { setAsset } from '../lib/favorites.ts';
import { newSession, useSessionSync, useSessions } from '../lib/sessions.ts';
import { invalidateCards } from '../lib/data.ts';
import { bboxLayer, bboxOf, layerBbox, mappedSteps, planLayers, runLayers, useCards, useKg, useStudyArea } from '../lib/data.ts';
import { go, href, useRoute } from '../lib/router.ts';
import { ResultActions } from '../components/ResultActions.tsx';
import { type MapLayer } from '../components/MapView.tsx';
import { TimeBar } from '../components/TimeBar.tsx';
import { ResultsBoard, useFormats } from '../components/ResultsBoard.tsx';
import { resultModel, storyOf, zoneName, type StoryPoint } from '../lib/results.ts';
import { Spinner } from '../components/bits.tsx';
import { Icon } from '../components/Icon.tsx';
import { CanvasEditor, manualTask } from '../components/CanvasEditor.tsx';
import type { Plan, ValidationReport } from '../../../shared/schema/index.ts';
import { AnswerMsg, DiagMsg } from './workbench/Answer.tsx';
import { type Acquired } from './workbench/Gaps.tsx';
import { Readiness } from './workbench/Readiness.tsx';
import { ChatBar, Grip, useWorkspace } from './workbench/Layout.tsx';
import { MapPane } from './workbench/MapPane.tsx';
import { ReportDetails, ReportNodeBody, type ReportView } from './workbench/Report.tsx';
import { JobBadge, JobProgress, moveDecision, MovePrompt, NewTaskPrompt, ResultSwitch, RunsRail, StoppedJob, WorkGuide, type MoveCheck, type MoveNeed, type SessionResult } from './workbench/Runs.tsx';
import { SessionsRail } from './workbench/Sessions.tsx';
import { type GoalChoice, ReadAs, SubTasks, TaskCard, TaskChips, TaskDetails, TaskNodeBody, describeChange } from './workbench/Task.tsx';

/** The external capability node that answered the turn immediately before this one, if any. */
function activeAgent(chat: ChatMsg[]): { id: string; capability?: string; conversationId?: string } | undefined {
  for (let i = chat.length - 1; i >= 0; i -= 1) {
    const message = chat[i];
    if (message.role === 'user') return undefined;
    const agent = message.answer?.agent;
    if (agent) return { id: agent.id, capability: agent.capability, conversationId: agent.conversationId };
  }
  return undefined;
}

export function Workbench() {
  const { t, lang, pick } = useI18n();
  const { chat, task, planResult, lastRun, jobId, subtasks, compare, session, assets = [], pendingAsk } = useApp();
  /** The session's selected assets go with the task to the planner (it prefers them where their contract fits). */
  const withAssets = (x: TaskSpec, list: string[] = getApp().assets ?? []): TaskSpec => ({ ...x, assets: list.length ? list : undefined });
  const sess = useSession();
  useSessionSync(sess.projectId);
  const sessions = useSessions();
  const current = session ? sessions.find((x) => x.id === session.id) : undefined;
  // Keep the newest turn in view.
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => { const el = scroller.current; if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' }); }, [chat.length, planResult?.plan?.id, lastRun?.id]);
  const cards = useCards();
  const area = useStudyArea();
  const [text, setText] = useState('');
  const [busy, setBusy] = useState<'parse' | 'plan' | 'run' | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // A new question asked in a session that already has a result, waiting for the user to say where it goes.
  const [fork, setFork] = useState<string | null>(null);
  // Tasks the user chose to keep as a chat (the guide to project work is not shown again for them).
  const [asChat, setAsChat] = useState<string[]>([]);
  // The finished results of this session, oldest first.
  const [results, setResults] = useState<SessionResult[]>([]);
  /** Drawing a box on the map: grid cells as zones afterwards, and whether to plan and run at once. */
  const [drawing, setDrawing] = useState<{ grid: boolean; auto: boolean } | null>(null);
  /** A box drawn before any task: the area of the next question. */
  const [drawn, setDrawn] = useState<[number, number, number, number] | null>(null);
  /** The place an answer was about, outlined on the map. */
  const [focus, setFocus] = useState<{ name: string; bbox: [number, number, number, number]; key?: string } | null>(null);
  /** Outlines of places (gazetteer keys → GeoJSON): an answer's place, a group's member countries, the task's area. */
  const [shapes, setShapes] = useState<Record<string, unknown>>({});
  const shapeAsked = useRef(new Set<string>());
  const wantShape = (key?: string | null) => {
    if (!key || shapeAsked.current.has(key) || key.startsWith('bbox:')) return;
    shapeAsked.current.add(key);
    api<{ geojson: unknown }>(`/places/${encodeURIComponent(key)}/shape`).then((r) => setShapes((m) => ({ ...m, [key]: r.geojson }))).catch(() => {});
  };
  const view = useRef<[number, number, number, number] | null>(null);
  /** The last model failure explained in the chat: the same one is not explained again on every message. */
  const modelWarned = useRef<string | null>(null);
  const kg = useKg();
  // A case package has no goal concept of its own: the recipe is the goal. Say
  // that rather than showing the internal id "case" to the reader.
  const concept = (id?: string | null) => (id === 'case' ? t('wb.caseGoal') : id ? pick(kg.get(id)?.label).text || id : '—');
  const [goals, setGoals] = useState<GoalChoice[]>([]);
  useEffect(() => { api<{ goals: GoalChoice[] }>('/goals').then((r) => setGoals(r.goals)).catch(() => {}); }, []);
  // Plans saved before the review existed, and plans edited on the canvas, get
  // the review without regenerating the plan. One request per plan content.
  const planSignature = useMemo(() => planResult?.plan ? JSON.stringify(planResult.plan) : '', [planResult?.plan]);
  const reviewInFlight = useRef(new Set<string>());
  useEffect(() => {
    const plan = planResult?.plan;
    const reviewTask = task ?? planResult?.task;
    if (!plan || !reviewTask || planResult.readiness) return;
    const key = `${plan.id}:${reviewTask.id}:${planSignature}`;
    if (reviewInFlight.current.has(key)) return;
    reviewInFlight.current.add(key);
    let live = true;
    void api<{ readiness?: PlanResult['readiness']; method?: PlanResult['method'] }>('/plan/review', { task: reviewTask, plan }).then((res) => {
      if (!live) return;
      const current = getApp().planResult;
      if (!current?.plan || current.plan.id !== plan.id || JSON.stringify(current.plan) !== planSignature) return;
      update({ planResult: { ...current, ...(res.readiness ? { readiness: res.readiness } : {}), ...(res.method && !current.method ? { method: res.method } : {}) } });
    }, () => {}).finally(() => { reviewInFlight.current.delete(key); });
    return () => { live = false; };
  }, [planSignature, planResult?.plan?.id, planResult?.readiness, planResult?.task?.id, task?.id]);
  const goalLabel = (id: string) => { const g = goals.find((x) => x.id === id); return g ? pick(g.label).text : concept(id); };
  // A question sent from another page (a case study's example on the knowledge graph page) is asked once.
  useEffect(() => {
    if (!pendingAsk) return;
    update({ pendingAsk: null });
    void understand(pendingAsk);
  }, [pendingAsk]);

  async function understand(utterance: string, again = false, here = false) {
    if (!utterance.trim()) return;
    setFork(null);
    setErr(null);
    setBusy('parse');
    const prev = again ? null : task;
    if (!again) update((s) => ({ chat: [...s.chat, { role: 'user', text: utterance }] }));
    try {
      // The conversation so far, the task it reached and the last result go with every message: a follow-up is read
      // in context ("那亚洲呢？", "这些国家的人口呢"), by the model when one is configured, else by the rules.
      const history = chat.slice(-12).map((m) => ({ role: m.role === 'user' ? 'user' : 'agent', text: m.text }));
      // If the previous answer came from an external capability node (239 / 240), the server can continue that
      // conversation for a follow-up instead of sending the message to the local planner.
      const lastAgent = activeAgent(chat);
      // A box drawn on the map before the question is its area (used once).
      const map = drawn ? { bbox: drawn, selection: t('wb.drawnBox') } : undefined;
      const r = await api<{ task?: TaskSpec; answer?: AnswerView; followUp?: boolean; supplemented?: boolean; view?: 'selection'; unclear?: boolean; question?: string; parts?: TaskSpec[]; llmError?: { provider: string; status?: number; message: string } }>('/tasks/parse', { utterance, lang, prev: prev ?? undefined, history, lastRunId: lastRun?.id, assets: getApp().assets ?? [], map, sessionId: session?.id, lastAgent });
      // The model failed while reading the message (the rules read it instead): say why and what to fix, once per failure.
      if (r.llmError) {
        const sig = `${r.llmError.provider}|${r.llmError.status ?? ''}`;
        if (modelWarned.current !== sig) { modelWarned.current = sig; await explain('parse', r.llmError.message, undefined, { source: 'llm', provider: r.llmError.provider }); }
      } else modelWarned.current = null;
      // A question or a search: answered here, nothing to plan; the task in progress stays as it is.
      if (r.answer) {
        const a = r.answer;
        update((s) => ({ chat: [...s.chat, { role: 'system', text: a.text, answer: a }] }));
        if (a.places[0]) setFocus({ name: a.places[0].name, bbox: a.places[0].bbox, key: a.places[0].key });
        setText('');
        return;
      }
      if (!r.task) return;
      if (map) setDrawn(null);
      setFocus(null);
      if (r.question) {
        update((s) => ({ chat: [...s.chat, { role: 'system', text: r.question! }] }));
        setText('');
        return;
      }
      // About the result on screen: change the view, or keep the task and ask; never start an unrelated question.
      if (r.followUp && (r.view || r.unclear)) {
        const shown = [...layers].reverse().find((l) => l.style === 'choropleth');
        const n = (shown?.geojson as { features?: unknown[] } | undefined)?.features?.length ?? 0;
        const text = r.unclear ? t('wb.followUpUnclear') : lastRun && n ? t('wb.viewSelection', { n }) : t('wb.viewSelectionNoRun');
        update((s) => ({ chat: [...s.chat, { role: 'system', text }] }));
        if (r.view && ws.mapShut) ws.set({ mapShut: false });
        setText('');
        if (r.view && !lastRun && planResult?.plan) await run();
        return;
      }
      if (r.followUp) {
        const next = r.task;
        const note = r.supplemented ? t('wb.supplemented', { q: next.utterance.split(' → ').join(' + ') }) : t('wb.followUp', { what: describeChange(prev!, next) });
        update((s) => ({ task: next, planResult: null, lastRun: null, compare: null, chat: [...s.chat, { role: 'system', text: note }] }));
        setText('');
        if (!blockingGaps(next).length) await plan(next, true);
        return;
      }
      if (r.parts) {
        setText('');
        await compound(r.parts);
        return;
      }
      // One task, one session: a new question where a result already stands is offered its own session, so the
      // results of different tasks stay apart (variations and follow-ups of the same task stay here).
      if (!again && !here && prev?.goal.value && (lastRun || chat.some((m) => m.runId))) {
        setFork(utterance);
        setText('');
        return;
      }
      update({ planResult: null, lastRun: null, subtasks: [], compare: null });
      // The task card shows what was understood (and, folded, how it was read): no message repeats it.
      const task = r.task;
      update({ task });
      setText('');
      if (!blockingGaps(task).length) await plan(task, true);
    } catch (e) {
      void explain('parse', (e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  /**
   * Something failed: ask the server why (server/diagnose.ts) and say it in the conversation, with what to do next.
   * `runId`: a failed run, diagnosed from its failed step. The raw error stays on screen if the diagnosis is unavailable.
   */
  async function explain(stage: 'parse' | 'plan' | 'run', message: string, runId?: string, from?: { source: 'llm'; provider?: string }) {
    try {
      const r = await api<{ diagnosis: DiagView | null }>('/diagnose', { stage, message: message || undefined, runId, lang, task: getApp().task ?? undefined, ...from });
      if (r.diagnosis) { const d = r.diagnosis; update((s) => ({ chat: [...s.chat, { role: 'system', text: d.cause, diag: d }] })); return; }
    } catch { /* below */ }
    if (message) setErr(message);
  }

  /** What a diagnosis offers: draw a box, change the zone level, retry, open a page, ask. */
  async function act(a: DiagAction, stage: DiagView['stage']) {
    setErr(null);
    if (a.kind === 'draw_box') { setDrawing({ grid: !!a.grid, auto: true }); if (ws.mapShut) ws.set({ mapShut: false }); return; }
    if (a.kind === 'open') { go(a.page); return; }
    if (a.kind === 'ask') { await understand(a.text); return; }
    if (a.kind === 'level') {
      if (!task) return;
      const next = { ...task, outputs: { ...task.outputs, value: task.outputs.value?.map((o) => (o.groupBy ? { ...o, groupBy: a.concept } : o)) ?? null } };
      update((s) => ({ task: next, planResult: null, lastRun: null, chat: [...s.chat, { role: 'system', text: t('wb.levelSet', { level: concept(a.concept) }) }] }));
      await plan(next, true);
      return;
    }
    if (stage === 'run' && planResult?.plan) await run();
    else if (stage !== 'parse' && task) await plan(task, true);
    else { const last = [...chat].reverse().find((m) => m.role === 'user')?.text; if (last) await understand(last, true); }
  }

  /**
   * A box drawn on the map: the task's area (with grid cells as zones when asked for, where boundaries are missing),
   * or, before any task, the area of the next question.
   */
  async function boxed(b: [number, number, number, number]) {
    const mode = drawing;
    setDrawing(null);
    const where = b.map((x) => x.toFixed(3)).join(', ');
    if (!task) {
      setDrawn(b);
      update((s) => ({ chat: [...s.chat, { role: 'system', text: t('wb.boxForNext', { bbox: where }) }] }));
      box.current?.focus();
      return;
    }
    let next: TaskSpec = { ...task, area: { value: { name: t('wb.drawnBox'), bbox: b }, status: 'explicit', source: 'map', blocking: false } };
    if (mode?.grid) next = { ...next, outputs: { ...next.outputs, value: next.outputs.value?.map((o) => (o.groupBy ? { ...o, groupBy: 'zone.grid' } : o)) ?? null } };
    update((s) => ({ task: next, planResult: null, lastRun: null, chat: [...s.chat, { role: 'system', text: t(mode?.grid ? 'wb.boxGrid' : 'wb.boxSet', { bbox: where }) }] }));
    if (next.goal.value) await plan(next, !!mode?.auto);
  }

  async function regoal(goal: string) {
    if (!task) return;
    setErr(null);
    setBusy('parse');
    try {
      const map = task.area.source === 'map' && task.area.value?.bbox ? { bbox: task.area.value.bbox, selection: task.area.value.name } : undefined;
      const r = await api<{ task: TaskSpec }>('/tasks/regoal', { task, goal, map });
      update({ task: r.task, planResult: null, lastRun: null });
      if (!blockingGaps(r.task).length) await plan(r.task, true);
    } catch (e) {
      void explain('parse', (e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  /**
   * Plan the task. With `auto` (the agent understood the question and nothing blocks it), a plan that passes every
   * check is run straight away: there is nothing left for the user to decide.
   */
  async function plan(spec: TaskSpec | null = task, auto = false) {
    if (!spec) return;
    setErr(null);
    setBusy('plan');
    let ready: Plan | null = null;
    setFocus(null);
    try {
      const r = await api<PlanResult>('/plan', { task: withAssets(spec), sessionId: session?.id });
      // The server rebuilt a task whose goal no longer exists: that task is the session's task from here on.
      if (r.task) spec = r.task;
      // Review of a re-planned task: say how much of it is already computed and will not run again.
      const reused = r.plan && r.reuse?.length ? t('wb.reuse', { n: r.reuse.length, total: r.plan.steps.length, run: r.plan.steps.length - r.reuse.length }) : null;
      update((s) => ({ ...(r.task ? { task: r.task } : {}), planResult: r, lastRun: null, ...(reused ? { chat: [...s.chat, { role: 'system' as const, text: reused }] } : {}) }));
      // A task that has grown into work is not run on the spot: the user decides first whether to split it.
      if (auto && r.status === 'ok' && r.plan && r.report?.ok !== false && !blockingGaps(spec).length && r.scope?.level !== 'work') ready = r.plan;
      // A plan that failed its checks for another reason than missing data (gaps have their own card): explain it.
      if (r.status === 'failed' && !r.gaps?.length) {
        const why = (r.report?.issues ?? []).filter((i) => i.severity === 'error').map((i) => i.message).join('; ') || r.notice || '';
        if (why) void explain('plan', why);
      }
    } catch (e) {
      void explain('plan', (e as Error).message);
    } finally {
      setBusy(null);
    }
    if (ready) await run(ready, spec);
  }

  /** A run that would have to move restricted data waits here for its owner's decision. */
  const [moveAsk, setMoveAsk] = useState<{ check: MoveCheck; plan: Plan; task: TaskSpec } | null>(null);
  async function approveMove(scope: 'once' | 'project' | 'always', needs: MoveNeed[]) {
    const m = moveAsk;
    if (!m) return;
    setBusy('run');
    try {
      const seen = new Set<string>();
      for (const n of needs) { const k = `${n.cardId}|${n.to}`; if (seen.has(k)) continue; seen.add(k); await api('/movement/grants', { cardId: n.cardId, to: n.to, scope }); }
      setMoveAsk(null);
      await run(m.plan, m.task, true);
    } catch (e) { setErr((e as Error).message); setBusy(null); }
  }
  async function run(p: Plan | null | undefined = planResult?.plan, spec: TaskSpec | null = task, checked = false) {
    if (!spec || !p) return;
    setBusy('run');
    setErr(null);
    try {
      // Nothing is moved first and asked later: what the run would have to move is checked before it starts.
      if (!checked) {
        const c = await api<MoveCheck>('/movement/check', { plan: p, task: spec }).catch(() => null);
        if (moveDecision(c)) { setMoveAsk({ check: c!, plan: p, task: spec }); return; }
      }
      setMoveAsk(null);
      const r = await api<{ job: JobView }>('/runs', { plan: p, task: spec, async: true });
      setJob(r.job);
      update({ jobId: r.job.id, compare: null });
    } catch (e) {
      void explain('run', (e as Error).message);
    } finally {
      setBusy(null);
    }
  }

  // ── Background jobs ──
  const [job, setJob] = useState<JobView | null>(null);
  /** A job that stopped before finishing (server restart, failed or cancelled batch items) and can be resumed. */
  const [stopped, setStopped] = useState<JobView | null>(null);
  useEffect(() => {
    if (!jobId) { setJob(null); return; }
    let live = true;
    let timer: ReturnType<typeof setTimeout>;
    let misses = 0;
    const poll = async () => {
      try {
        const r = await api<{ job: JobView; run?: Run; compare?: Compare; resumable?: boolean }>(`/jobs/${jobId}`);
        if (!live) return;
        misses = 0;
        setJob(r.job);
        if (r.job.status === 'running' || r.job.status === 'queued') { timer = setTimeout(poll, 900); return; }
        // Cut off by a server restart and picked up again by the server: follow the job that continues it.
        if (r.job.status === 'interrupted' && r.job.resumedBy) { update({ jobId: r.job.resumedBy }); return; }
        if (r.resumable && (r.job.status === 'interrupted' || r.job.items.length > 1)) setStopped(r.job);
        const runs = await Promise.all(r.job.items.filter((i) => i.runId).map((i) => api<{ run: Run }>(`/runs/${i.runId}`).then((x) => x.run).catch(() => null)));
        update((st) => {
          const subs = st.subtasks?.length ? st.subtasks.map((x) => ({ ...x, run: runs.find((rr) => rr?.taskId === x.task.id) ?? x.run })) : st.subtasks;
          const mine = runs.find((rr) => rr?.taskId === st.task?.id) ?? runs.at(-1) ?? null;
          const single = r.job.kind === 'run' || r.job.kind === 'rerun';
          const msg = single
            ? mine ? { role: 'system' as const, text: t('wb.runDone', { status: t(`ac.status.${mine.status}`), steps: mine.evidence.filter((e) => e.status === 'ok').length, total: mine.evidence.length }), runId: mine.id } : null
            : { role: 'system' as const, text: t('wb.batchDone', { n: runs.filter((x) => x?.status === 'succeeded').length, total: r.job.items.length }) };
          const note = r.job.status === 'interrupted' ? { role: 'system' as const, text: t('job.interrupted') } : msg;
          return { lastRun: mine ?? st.lastRun, subtasks: subs, compare: r.compare ?? null, jobId: null, chat: note ? [...st.chat, note] : st.chat };
        });
        // A run that failed: say why and what to do next, from its failed step.
        if (r.job.kind === 'run' || r.job.kind === 'rerun') {
          const bad = runs.find((x) => x?.status === 'failed');
          if (bad) void explain('run', '', bad.id);
        }
      } catch {
        // The server may be restarting: keep asking for a while; the job comes back as "interrupted" if it was cut off.
        if (!live) return;
        if (++misses < 40) timer = setTimeout(poll, 1500); else update({ jobId: null });
      }
    };
    void poll();
    return () => { live = false; clearTimeout(timer); };
  }, [jobId]);
  // Links from the task board: #/workbench/run/<id> opens a result, #/workbench/board/<id> a shared task's plan.
  const route = useRoute();
  const [boardTask, setBoardTask] = useState<{ id: string; title: string; version: number; parent: string } | null>(null);
  useEffect(() => {
    const [, kind, id] = route;
    if (!id) return;
    if (kind === 'run') { setBoardTask(null); void openRun(id); }
    if (kind === 'board') void openBoard(id);
    go('workbench');
  }, [route[1], route[2]]);
  async function openBoard(id: string) {
    setErr(null);
    try {
      type V = { id: string; title: string; versions: { v: number }[]; parts: V[] };
      const r = await api<{ task: V; plan: Plan | null; spec: TaskSpec | null }>(`/board/${id}`);
      const t0 = r.task.id === id ? r.task : r.task.parts.find((p) => p.id === id) ?? r.task;
      if (!r.plan || !r.spec) throw new Error(t('rp.noPlan'));
      setBoardTask({ id, title: t0.title, version: t0.versions.at(-1)?.v ?? 1, parent: r.task.id });
      update((st) => ({ task: r.spec!, lastRun: null, planResult: { status: 'ok', planner: st.planResult?.planner ?? 'template', plan: r.plan!, report: null, attempts: [], questions: [] } }));
      // The team task's plan comes without its check: check it, so it can be run from here.
      const plan = r.plan;
      const report = await api<ValidationReport>('/plan/validate', { plan, task: r.spec }).catch(() => null);
      if (report) update((st) => (st.planResult?.plan?.id === plan.id ? { planResult: { ...st.planResult, report } } : {}));
    } catch (e) { setErr((e as Error).message); }
  }
  /** Reopen an earlier result of this conversation (its task and plan come with it). */
  /** The new question leaves for a session of its own (it is taken out of this chat and asked there). */
  async function forkOut(q: string) {
    setFork(null);
    update((s) => { const at = s.chat.map((m) => m.role === 'user' && m.text === q).lastIndexOf(true); return { chat: s.chat.filter((_, i) => i !== at) }; });
    try { await newSession(sess.projectId); update({ pendingAsk: q }); } catch (e) { setErr((e as Error).message); }
  }
  /**
   * Chat → work: the session's task and plan become a team task of the project, cut into parts the way its scope
   * suggests (one per country, or one per year), ready for members to take.
   */
  async function toWork() {
    if (!task || !planResult?.plan) return;
    setBusy('plan');
    try {
      const made = await api<{ id: string }>('/board', { title: task.utterance.split('→').pop()!.trim().slice(0, 140), task, plan: planResult.plan });
      const cut = scope?.split;
      if (cut && cut.by !== 'manual' && cut.values.length) await api(`/board/${made.id}/split`, { by: cut.by, values: cut.values }).catch(() => { /* the board offers the split again */ });
      // It is work now: the guide is not offered again for this task (a second click would make a second team task).
      setAsChat((a) => [...a, task.id]);
      go('project', 'tasks', 'team', made.id);
    } catch (e) { setErr((e as Error).message); } finally { setBusy(null); }
  }
  async function openRun(id: string) {
    setErr(null);
    try {
      const r = await api<{ run: Run; task: TaskSpec | null; plan: Plan | null }>(`/runs/${id}`);
      update((st) => ({ lastRun: r.run, task: r.task ?? st.task, planResult: r.plan ? { status: 'ok', planner: st.planResult?.planner ?? 'template', plan: r.plan, report: st.planResult?.plan?.id === r.plan.id ? st.planResult.report : null, attempts: [], questions: [] } : st.planResult }));
      // A run from another conversation comes without its check: check the plan again, so it can be run again.
      const plan = r.plan;
      if (plan && !getApp().planResult?.report) {
        const report = await api<ValidationReport>('/plan/validate', { plan, ...(r.task ? { task: r.task } : {}) }).catch(() => null);
        if (report) update((st) => (st.planResult?.plan?.id === plan.id ? { planResult: { ...st.planResult, report } } : {}));
      }
    } catch (e) { setErr((e as Error).message); }
  }
  async function cancelJob() { if (job) await api(`/jobs/${job.id}/cancel`, {}).catch(() => {}); }
  async function resumeJob() {
    if (!stopped) return;
    setErr(null);
    try {
      const r = await api<{ job: JobView }>(`/jobs/${stopped.id}/resume`, {});
      setStopped(null); setJob(r.job); update({ jobId: r.job.id });
    } catch (e) { setErr((e as Error).message); }
  }

  /** Same plan for several values, e.g. every year in a range, as one background batch. */
  async function sweep(vary: string, values: (string | number)[]) {
    if (!task || !planResult?.plan) return;
    setErr(null);
    try {
      const r = await api<{ job: JobView }>('/runs/sweep', { plan: planResult.plan, task, vary, values });
      setJob(r.job); update((st) => ({ jobId: r.job.id, compare: null, chat: [...st.chat, { role: 'system', text: t('wb.sweepStarted', { n: values.length, vary }) }] }));
    } catch (e) { setErr((e as Error).message); }
  }

  /** A compound question: plan every part on its own, then offer to run them together. */
  async function compound(parts: TaskSpec[]) {
    setBusy('plan');
    const subs: SubTask[] = [];
    for (const p of parts) {
      let pr: PlanResult | null = null;
      if (!blockingGaps(p).length) pr = await api<PlanResult>('/plan', { task: withAssets(p) }).catch(() => null);
      subs.push({ label: p.utterance, task: p, planResult: pr, run: null });
    }
    const first = subs[0];
    update((st) => ({ subtasks: subs, task: first.task, planResult: first.planResult, lastRun: null, compare: null, chat: [...st.chat, { role: 'system', text: t('wb.compound', { n: subs.length, ready: subs.filter((x) => x.planResult?.report?.ok).length }) }] }));
    setBusy(null);
  }
  function openSub(i: number) {
    const x = subtasks?.[i];
    if (x) update({ task: x.task, planResult: x.planResult, lastRun: x.run });
  }
  async function runAll() {
    const ready = (subtasks ?? []).filter((x) => x.planResult?.plan && x.planResult.report?.ok);
    if (!ready.length) return;
    try {
      const r = await api<{ job: JobView }>('/runs/batch', { items: ready.map((x) => ({ label: x.label, plan: x.planResult!.plan, task: x.task })) });
      setJob(r.job); update({ jobId: r.job.id });
    } catch (e) { setErr((e as Error).message); }
  }

  function patchTask(p: Partial<TaskSpec>) {
    if (!task) return;
    update({ task: { ...task, ...p }, planResult: null, lastRun: null });
  }

  // After a run whose plan maps a result, the map shows that result alone (not the inputs or the intermediate layers)
  // and zooms to it: "the 10 countries" shows ten countries, framed.
  // The task's size: judged with the plan when there is one, else from the task alone.
  const scope = planResult?.scope ?? task?.scope ?? null;
  useEffect(() => {
    if (!session?.id) { setResults([]); return; }
    let live = true;
    api<{ runs: { id: string; status: string; createdAt: string; label?: string; task?: { utterance?: string } | null }[] }>(`/runs?session=${encodeURIComponent(session.id)}`).then((r) => {
      if (live) setResults(r.runs.filter((x) => x.status === 'succeeded' || x.status === 'accepted').reverse().map((x) => ({ id: x.id, status: x.status, createdAt: x.createdAt, label: x.label, question: (x.task?.utterance ?? x.id).split('→').pop()!.trim() })));
    }, () => { /* the switcher is simply not shown */ });
    return () => { live = false; };
  }, [session?.id, lastRun?.id, lastRun?.status]);
  const mapped = lastRun ? mappedSteps(lastRun, planResult?.plan) : null;
  const rectLayer = (id: string, b: number[], label: string, style: 'outline' | 'line', color: string) => ({ id, style, color, label, geojson: { type: 'FeatureCollection', features: [{ type: 'Feature', properties: {}, geometry: { type: 'Polygon', coordinates: [[[b[0], b[1]], [b[2], b[1]], [b[2], b[3]], [b[0], b[3]], [b[0], b[1]]]] } }] } });
  // The real outline of the place asked about (a district, a province, every member of a group), not just its box.
  const areaKey = task?.area.value?.place;
  useEffect(() => { wantShape(focus?.key); }, [focus?.key]);
  useEffect(() => { wantShape(areaKey); }, [areaKey]);
  const areaShape = areaKey && !mapped ? shapes[areaKey] : undefined;

  // ── The result: model, linked selection, time player, story ──
  const zh = lang.startsWith('zh');
  const model = useMemo(() => (lastRun ? resultModel(lastRun, planResult?.plan, { zh, compare, cardName: (id) => pick(cards.get(id)?.discoverable.name).text || id }) : null), [lastRun, planResult?.plan, compare, zh, cards]);
  const fmt = useFormats(model);
  const story = useMemo(() => (model ? storyOf(model, fmt.value, fmt.frame) : []), [model, lang]);
  /** Zones selected in any view (map, chart, table, story) and the one pointed at. */
  const [selected, setSelected] = useState<string[]>([]);
  const [hovered, setHovered] = useState<string | null>(null);
  /** The period shown on the map (null: the result) and whether the time bar is playing. */
  const [frame, setFrame] = useState<number | null>(null);
  const [playing, setPlaying] = useState(false);
  /** Where a story point framed the map. */
  const [storyBox, setStoryBox] = useState<number[] | null>(null);
  const [paneAsked, setPane] = useState<'canvas' | 'results'>(lastRun ? 'results' : 'canvas');
  // Results only while there is a result: a new session has none, and must show the canvas (with its bar), not nothing.
  const pane: 'canvas' | 'results' = paneAsked === 'results' && lastRun && model ? 'results' : 'canvas';
  useEffect(() => { setSelected([]); setHovered(null); setFrame(null); setPlaying(false); setStoryBox(null); }, [lastRun?.id]);
  // A new result is shown as soon as it is there; a new plan from the chat is shown on the canvas.
  const seenRun = useRef(lastRun?.id ?? null);
  useEffect(() => { if (lastRun && lastRun.id !== seenRun.current) { seenRun.current = lastRun.id; setPane('results'); } }, [lastRun?.id]);
  const seenPlan = useRef(planResult?.plan?.id ?? null);
  useEffect(() => { const p = planResult?.plan; if (p && p.id !== seenPlan.current && planResult?.planner !== 'manual' && !lastRun) setPane('canvas'); seenPlan.current = p?.id ?? null; }, [planResult?.plan?.id]);
  const pickZone = (id: string | null) => setSelected((s) => (id === null ? [] : s.includes(id) ? s.filter((x) => x !== id) : [...s, id]));
  const zonesBox = (ids: string[]) => {
    const fs = (model?.geojson?.features ?? []).filter((f) => ids.includes(String(f.properties?.id ?? '')));
    return fs.length ? layerBbox({ id: 'sel', style: 'fill', geojson: { type: 'FeatureCollection', features: fs } }) : undefined;
  };
  function tell(p: StoryPoint) {
    setSelected(p.select);
    setFrame(p.frame);
    setPlaying(!!p.play);
    setStoryBox((p.select.length ? zonesBox(p.select) : undefined) ?? (model?.geojson ? layerBbox({ id: 'all', style: 'fill', geojson: model.geojson }) : null) ?? null);
    if (ws.mapShut) ws.set({ mapShut: false });
  }
  const showResults = () => { if (ws.chatMax) ws.set({ chatMax: false }); setPane('results'); if (ws.mapShut) ws.set({ mapShut: false }); };

  const baseLayers = useMemo(
    () => [
      ...(focus ? [focus.key && shapes[focus.key] ? { id: 'focus', style: 'outline', color: '#7C3AED', label: focus.name, geojson: shapes[focus.key] } : rectLayer('focus', focus.bbox, focus.name, 'outline', '#7C3AED')] : []),
      ...(drawn ? [rectLayer('drawn', drawn, t('wb.drawnBox'), 'line', '#2563EB')] : []),
      ...(areaShape ? [{ id: 'area-shape', style: 'outline', color: '#0F766E', label: task?.area.value?.name ?? t('field.area'), geojson: areaShape }] : bboxLayer(task, t('field.area'))),
      ...(mapped ? [] : planLayers(planResult?.plan ?? null, cards, pick)), ...runLayers(lastRun, cards, pick, planResult?.plan, task?.outputs.status === 'explicit' ? 'zones' : 'raster'),
    ] as ReturnType<typeof planLayers>,
    [task, planResult, lastRun, cards, lang, focus, drawn, shapes, areaShape],
  );
  // The mapped result carries its frame values; the time bar switches which one the map colours by.
  const layers = useMemo(() => {
    if (!lastRun || !model?.geojson || !model.stepId) return baseLayers;
    const f = model.frames;
    return baseLayers.map((l): MapLayer => {
      if (l.style !== 'choropleth' || !l.id.startsWith(`${lastRun.id}-${model.stepId}-`)) return l;
      const base = { ...l, geojson: model.geojson };
      return f && frame !== null ? { ...base, valueKey: `__f${frame}`, domain: f.domain, percent: f.percent, label: `${f.label || l.label} · ${f.labels[frame]}` } : base;
    });
  }, [baseLayers, model, frame]);
  const mapBbox = storyBox ?? focus?.bbox ?? (mapped ? layerBbox([...layers].reverse().find((l) => l.style === 'choropleth' || l.style === 'fill')) : undefined) ?? drawn ?? bboxOf(task);
  const steps = planResult?.plan?.steps.length ?? 0;

  /** The last plan the chat made (not an edit of it). */
  const basePlan = useRef<PlanResult | null>(null);
  useEffect(() => { if (planResult && planResult.planner !== 'manual') basePlan.current = planResult; }, [planResult]);
  /**
   * The canvas changed the plan: it is the session's plan now (one plan, shown in both places). The published method
   * it follows stays cited; data gaps stay listed until the edited plan is valid. The last result stays until a run.
   */
  function canvasChanged(p: Plan | null, report: ValidationReport | null) {
    // Back to the plan the chat made (an undo): that plan again, with its planner, report, gaps and method.
    if (p && basePlan.current?.plan?.id === p.id) { const b = basePlan.current; update({ planResult: b }); return; }
    update((st) => p
      ? {
          task: st.task ?? manualTask(lang, null),
          planResult: { status: report?.ok ? 'ok' : 'failed', planner: 'manual', plan: p, report, attempts: [], questions: [],
            ...(st.planResult?.method ? { method: st.planResult.method } : {}), ...(!report?.ok && st.planResult?.gaps ? { gaps: st.planResult.gaps } : {}) },
        }
      : { planResult: null });
  }

  /** Data the user uploaded for a gap: it becomes an asset of the session and the task is planned again with it. */
  async function uploaded(cardId: string, name: string) {
    invalidateCards();
    setAsset(cardId, true);
    update((s) => ({ chat: [...s.chat, { role: 'system', text: t('up.done', { name }) }] }));
    if (task) await plan(task, true);
  }

  /**
   * Data the agent got for a gap (ticked by the user): the cards become assets of the session and the task continues.
   * Data of the concept asked for: planned again. Related data (a flood hazard map for a flood extent): the question is
   * read again with it, so the model can adapt the task to what is now available.
   */
  async function acquired(a: Acquired) {
    invalidateCards();
    for (const c of a.cards) setAsset(c.id, true);
    const errs = a.errors.length ? ` ${t('acq.errors', { list: a.errors.join('; ') })}` : '';
    if (!a.cards.length) { update((s) => ({ chat: [...s.chat, { role: 'system', text: t('acq.none') + errs }] })); return; }
    const fits = a.cards.some((c) => c.semantic === a.semantic || !!c.semantic?.startsWith(`${a.semantic}.`));
    const list = a.cards.map((c) => `“${c.name}”`).join(', ');
    const other = a.cards.find((c) => c.semantic && c.semantic !== a.semantic)?.semantic;
    // The missing concept was the very quantity asked for: answer with the related data instead, and say so.
    const swap = !fits && other && task?.goal.value === `kg:${a.semantic}`;
    const key = fits ? 'acq.done' : swap ? 'acq.swap' : 'acq.other';
    update((s) => ({ chat: [...s.chat, { role: 'system', text: t(key, { list, need: concept(a.semantic), got: [...new Set(a.cards.map((c) => concept(c.semantic)))].join(', ') }) + errs }] }));
    if (!task) return;
    if (fits) await plan(task, true);
    else if (swap) await regoal(`kg:${other}`);
    else await understand(task.utterance, true);
  }

  const ws = useWorkspace();
  const [sessOpen, setSessOpen] = useState(false);
  /** Runs of this conversation (or the project) and their acceptance, over the chat. */
  const [runsOpen, setRunsOpen] = useState(false);
  /** Which popover of the bar over the message box is open. */
  const [bar, setBar] = useState(false);
  const box = useRef<HTMLTextAreaElement>(null);
  /** A card on the canvas to show: the TaskSpec card (the task and plan in detail) or a step. */
  const [cvFocus, setCvFocus] = useState<{ key: string; n: number } | null>(null);
  const details = (key = 'area') => { if (ws.chatMax) ws.set({ chatMax: false }); setPane('canvas'); setCvFocus((f) => ({ key, n: (f?.n ?? 0) + 1 })); };
  /** After an accept or reject: the result and the waiting count follow. */
  async function reviewed(id: string) {
    const r = await api<{ run: Run }>(`/runs/${id}`).catch(() => null);
    if (r) update((st) => (st.lastRun?.id === id ? { lastRun: r.run } : {}));
    api<{ total: number; toAccept: number }>('/runs/summary').then(setRunSum, () => {});
  }
  const useView = () => view.current && patchTask({ area: { value: { name: t('wb.mapView'), bbox: view.current }, status: 'explicit', source: 'map', blocking: false } });
  const runOk = lastRun ? lastRun.status === 'succeeded' || lastRun.status === 'accepted' : false;
  /** Runs of the project and how many wait for acceptance (the badge on the chat's Runs button). */
  const [runSum, setRunSum] = useState<{ total: number; toAccept: number } | null>(null);
  useEffect(() => { api<{ total: number; toAccept: number }>('/runs/summary').then(setRunSum, () => setRunSum(null)); }, [sess.projectId, lastRun?.id, lastRun?.status]);
  /** The pane under the map: the plan on the canvas, or the result as a dashboard. */
  const paneSwitch = (
    <div className="seg" role="tablist" aria-label={t('wb.paneSwitch')}>
      <button role="tab" aria-selected={pane === 'canvas'} onClick={() => setPane('canvas')}><Icon name="canvas" size={13} />{t('wb.mode.canvas')}{steps > 0 && <span className="count">{steps}</span>}</button>
      <button role="tab" aria-selected={pane === 'results'} disabled={!lastRun} onClick={showResults} title={lastRun ? undefined : t('wb.noRun')}><Icon name="runs" size={13} />{t('wb.results')}{lastRun && <span className={`dot ${runOk ? 'ok' : 'bad'}`} />}</button>
    </div>
  );
  // Split view: canvas and results side by side (once there is a result), each in its own pane.
  const canSplit = !!(lastRun && model);
  const split = ws.split && canSplit;
  const viewBtns = (
    <>
      <button className={`iconbtn sm ${split ? 'on' : ''}`} disabled={!canSplit} aria-pressed={split} onClick={() => ws.set({ split: !ws.split })} title={t(canSplit ? 'wb.split' : 'wb.noRun')} aria-label={t('wb.split')}><Icon name="split" size={15} /></button>
      {/* An icon among icons is not findable: once the chat is shut this says so in words. */}
      {ws.chatShut && <button className="btn sm" onClick={() => ws.set({ chatShut: false })} title={t('wb.showChat')} aria-label={t('wb.showChat')}><Icon name="chat" size={13} />{t('wb.showChat')}</button>}
    </>
  );
  const resSwitch = (compact = false) => <ResultSwitch results={results} current={lastRun?.id} compact={compact} onOpen={(id) => void openRun(id)} />;
  const sessionReport = results.length > 1 && session?.id ? <a className="btn sm ghost" href={`/api/conversations/${session.id}/report?format=html&lang=${lang}`} target="_blank" rel="noreferrer" title={t('wb.sessionReportHint', { n: results.length })}><Icon name="book" size={13} />{t('wb.sessionReport', { n: results.length })}</a> : null;
  const canvasLead = <>{split ? <span className="pane-t"><Icon name="canvas" size={13} />{t('wb.mode.canvas')}</span> : paneSwitch}{viewBtns}</>;
  const resultsLead = <>{split ? <span className="pane-t"><Icon name="runs" size={13} />{t('wb.results')}</span> : <>{paneSwitch}{viewBtns}</>}{resSwitch()}{sessionReport}</>;
  // The report of the result on screen (what the Report card on the canvas holds), once the run has finished well.
  const [rep, setRep] = useState<{ id: string; report: ReportView } | null>(null);
  useEffect(() => {
    const r = lastRun;
    if (!r || !['succeeded', 'accepted', 'rejected'].includes(r.status)) { setRep(null); return; }
    let live = true;
    api<{ report: ReportView }>(`/runs/${r.id}/report?format=json&lang=${lang}`).then((x) => { if (live) setRep({ id: r.id, report: x.report }); }, () => { if (live) setRep(null); });
    return () => { live = false; };
  }, [lastRun?.id, lastRun?.status, lang]);
  const taskConcept = (id?: string | null) => (id && goals.some((g) => g.id === id) ? goalLabel(id) : concept(id));
  /** The result on screen when it ran the plan on the canvas: its report is the Report card's. */
  const boardRun = lastRun && planResult?.plan && lastRun.planId === planResult.plan.id ? lastRun : null;
  const resultLayer = (l: MapLayer) => !!lastRun && !!model?.stepId && l.id.startsWith(`${lastRun.id}-${model.stepId}-`);
  const describe = (p: Record<string, unknown>, l: MapLayer) => {
    const k = l.valueKey ?? 'value', v = p[k];
    if (!resultLayer(l) || !model) return null;
    const f = model.frames, inFrame = k !== 'value' && f && frame !== null;
    const unit = inFrame ? f!.unit : model.ratio ? '' : model.unit;
    return { title: zoneName(p, zh), value: typeof v === 'number' ? `${inFrame ? fmt.frame(v) : fmt.value(v)}${unit ? ` ${unit}` : ''}` : '—', sub: inFrame ? `${f!.label} · ${f!.labels[frame!]}` : model.label };
  };

  return (
    <div className={`ws ${ws.chatMax ? 'chat-only' : ''}`} style={{ gridTemplateColumns: ws.chatMax || ws.chatShut ? 'minmax(0, 1fr)' : `minmax(0, 1fr) ${ws.chatW}px` }}>
      {!ws.chatMax && <section className="ws-main" aria-label={t('wb.mode.canvas')}>
        <MapPane layers={layers} bbox={mapBbox} title={task?.area.value?.name ?? (area ? pick(area.name).text : '')} h={ws.mapH} shut={ws.mapShut}
          onResize={(dy) => ws.set({ mapH: ws.mapH + dy })} onToggle={() => ws.set({ mapShut: !ws.mapShut })} onMove={(b) => (view.current = b)}
          onUseView={task && task.goal.value !== 'enso.crop_risk' ? useView : undefined}
          drawing={!!drawing} onDraw={() => setDrawing(drawing ? null : { grid: false, auto: false })} onBox={boxed}
          selected={selected} hovered={hovered} onHover={setHovered} onPick={lastRun ? pickZone : undefined} describe={describe} extra={resSwitch(true)}>
          {model?.frames && (
            <TimeBar labels={model.frames.labels} frame={frame} playing={playing} onFrame={setFrame} onPlay={setPlaying}
              result={[model.label || t('tb.result'), model.ratio ? '' : model.unit].filter(Boolean).join(' · ')} what={[model.frames.label, model.frames.unit].filter(Boolean).join(' · ')} />
          )}
        </MapPane>
        <div className={`ws-split ${split ? 'on' : ''}`}>
        <div className="ws-pane" hidden={!split && pane !== 'canvas'}>
          <CanvasEditor active={split || pane === 'canvas'} lead={canvasLead} source={planResult?.plan ?? null} onChange={canvasChanged} onRun={(p) => { if (!busy && job?.status !== 'running') void run(p, task ?? manualTask(lang, null)); }}
            focus={cvFocus} onAssets={() => setBar(true)}
            taskNode={<TaskNodeBody task={task} concept={taskConcept} />}
            taskInspector={task ? <TaskDetails task={task} r={planResult} goals={goals} busy={busy} concept={taskConcept} onGoal={regoal} onPatch={patchTask} onPlan={() => plan()} onUseMap={useView} /> : undefined}
            reportNode={<ReportNodeBody plan={planResult?.plan ?? null} run={boardRun} rep={boardRun && rep?.id === boardRun.id ? rep.report : null} />}
            reportInspector={<ReportDetails task={task} plan={planResult?.plan ?? null} run={boardRun} rep={boardRun && rep?.id === boardRun.id ? rep.report : null} concept={taskConcept} onResults={boardRun ? showResults : undefined} />} />
        </div>
        {(split || pane === 'results') && lastRun && model && (
          <div className="ws-pane res" style={split ? { flex: `0 0 ${ws.splitW}px` } : undefined}>
          {split && <Grip side="right" onDrag={(dx) => ws.set({ splitW: ws.splitW - dx })} onReset={() => ws.set({ splitW: 460 })} />}
          {planResult?.readiness && lastRun.planId === planResult.plan?.id && <Readiness r={planResult.readiness} compact />}
          <ResultsBoard run={lastRun} task={task} model={model} story={story} fmt={fmt} frame={frame} onFrame={(i) => { setPlaying(false); setFrame(i); }}
            link={{ selected, hovered, onHover: setHovered, onPick: (id) => pickZone(id) }} onClearSel={() => setSelected([])} onStory={tell} compare={compare ?? null} lead={resultsLead}
            onReviewed={() => reviewed(lastRun.id)}
            actions={<ResultActions run={lastRun} task={task} plan={planResult?.plan ?? null} boardTask={boardTask} />} />
          </div>
        )}
        </div>
      </section>}

      {(ws.chatMax || !ws.chatShut) && <aside className="ws-chat" aria-label={t('wb.title')}>
        {!ws.chatMax && <Grip side="right" onDrag={(dx) => ws.set({ chatW: ws.chatW - dx })} onReset={() => ws.set({ chatW: 400 })} />}
        <div className="convo-h">
          <Icon name="chat" size={14} />
          <b className="sess-title" onMouseEnter={(e) => { const el = e.currentTarget, inner = el.firstElementChild as HTMLElement; requestAnimationFrame(() => { const d = Math.min(0, el.clientWidth - inner.offsetWidth); inner.style.setProperty('--dur', `${Math.max(0.3, -d / 60)}s`); inner.style.setProperty('--shift', `${d}px`); }); }}>
            <span>{current?.title ?? (chat.length ? t('ss.unsaved') : t('ss.newSession'))}</span>
          </b>
          {session && <span className="sess-saved" title={t('ss.saved')} aria-label={t('ss.saved')} role="img"><Icon name="save" size={13} /></span>}
          <span className="grow" />
          {job && <JobBadge job={job} onCancel={cancelJob} />}
          <button className={`iconbtn sm ${ws.chatMax ? 'on' : ''}`} aria-pressed={ws.chatMax} onClick={() => ws.set({ chatMax: !ws.chatMax, chatShut: false })} title={t(ws.chatMax ? 'wb.chatRestore' : 'wb.chatMax')} aria-label={t(ws.chatMax ? 'wb.chatRestore' : 'wb.chatMax')}><Icon name={ws.chatMax ? 'restore' : 'maximize'} size={15} /></button>
          {!ws.chatMax && <button className="iconbtn sm" onClick={() => ws.set({ chatShut: true })} title={t('wb.hideChat')} aria-label={t('wb.hideChat')}><Icon name="sidehide" size={15} /></button>}
          <button className={`iconbtn sm runsbtn ${runsOpen ? 'on' : ''}`} onClick={() => { setSessOpen(false); setRunsOpen(!runsOpen); }} aria-pressed={runsOpen}
            title={t('wb.runsHint', { n: runSum?.total ?? 0, k: runSum?.toAccept ?? 0 })} aria-label={t('nav.runs')}>
            <Icon name="check" size={16} />
          </button>
          <button className={`iconbtn sm ${sessOpen ? 'on' : ''}`} onClick={() => { setRunsOpen(false); setSessOpen(!sessOpen); }} aria-pressed={sessOpen} title={t('ss.title')} aria-label={t('ss.title')}><Icon name="history" size={16} /></button>
          <button className="iconbtn sm" onClick={() => { setSessOpen(false); setRunsOpen(false); void newSession(sess.projectId).catch((e) => setErr((e as Error).message)); }} title={t('ss.new')} aria-label={t('ss.new')}><Icon name="plus" size={16} /></button>
        </div>
        {sessOpen && <div className="sess-pop"><SessionsRail pid={sess.projectId} onHide={() => setSessOpen(false)} onOpened={() => setSessOpen(false)} /></div>}
        {runsOpen && <div className="sess-pop"><RunsRail sessionId={session?.id} current={lastRun?.id} onHide={() => setRunsOpen(false)} onOpen={(id) => { setRunsOpen(false); void openRun(id).then(showResults); }} /></div>}
        {boardTask && (
          <div className="team-ctx small" role="status">
            <Icon name="team" size={14} />
            <span className="ellip" title={boardTask.title}>{t('wb.teamTask')} <b>{boardTask.title}</b></span>
            <a href={href('project', 'tasks', 'team', boardTask.parent)}>{t('wb.backToTask')}</a>
            <button className="iconbtn xs" onClick={() => setBoardTask(null)} aria-label={t('wb.detachTask')} title={t('wb.detachTask')}><Icon name="x" size={12} /></button>
          </div>
        )}
        {err && <div className="notice bad" role="alert" style={{ margin: '8px 12px 0' }}>{t('common.error', { msg: err })}</div>}

        <>
          <div className="scroll convo-scroll" ref={scroller} aria-live="polite">
            <div className="convo-inner">
              {chat.length === 0 && !task ? (
                <div className="hello stack">
                  <h2>{t('wb.helloTitle')}</h2>
                  <p className="muted small">{t('wb.subtitle')}</p>
                  <div className="suggest">
                    {[t('wb.ex7'), t('wb.ex8'), t('wb.ex5'), t('wb.ex9'), t('wb.ex1')].map((ex, i) => <button key={i} type="button" onClick={() => understand(ex)}><Icon name="spark" size={14} />{ex}</button>)}
                  </div>
                </div>
              ) : chat.slice(-60).map((m, i) => (
                <div key={i} className={`msg ${m.role}${m.answer ? ' answer' : ''}${m.diag ? ' diag' : ''}`}>
                  {m.answer ? <AnswerMsg a={m.answer} busy={!!busy} onAsk={(q) => understand(q)} onShow={(p) => { setFocus({ name: p.name, bbox: p.bbox, key: p.key }); if (ws.mapShut) ws.set({ mapShut: false }); }} />
                    : m.diag ? <DiagMsg d={m.diag} busy={!!busy} onAct={(a) => act(a, m.diag!.stage)} />
                    : m.text}
                  {m.runId && m.runId !== lastRun?.id && <button className="linkbtn xs" style={{ marginLeft: 8 }} onClick={() => openRun(m.runId!)}>{t('wb.openResult')}</button>}
                </div>
              ))}
              {subtasks && subtasks.length > 1 && <SubTasks subs={subtasks} current={task?.id} busy={!!busy || !!job} onOpen={openSub} onRunAll={runAll} />}
              {busy && <div className="msg system row" style={{ gap: 8 }}><Spinner />{t(busy === 'run' ? 'wb.running' : busy === 'plan' ? 'wb.planning' : 'wb.understanding')}</div>}
              {task && <ReadAs task={task} />}
              {task && <TaskCard task={task} r={planResult} busy={busy} running={job?.status === 'running'}
                onPlan={() => plan()} onRun={() => run()} onSweep={sweep} onDetails={details}
                onUploaded={uploaded} onAcquired={acquired} onBox={(grid) => { setDrawing({ grid, auto: true }); if (ws.mapShut) ws.set({ mapShut: false }); }} />}
              {fork && <NewTaskPrompt question={fork} busy={!!busy} onNew={() => void forkOut(fork)} onKeep={() => { const q = fork; setFork(null); void understand(q, true, true); }} />}
              {moveAsk && <MovePrompt check={moveAsk.check} busy={!!busy} onApprove={(sc, needs) => void approveMove(sc, needs)} onRun={() => { const m = moveAsk; setMoveAsk(null); void run(m.plan, m.task, true); }} onCancel={() => setMoveAsk(null)} />}
              {task && scope?.level === 'work' && !asChat.includes(task.id) && !boardTask && <WorkGuide scope={scope} canMake={!!planResult?.plan} busy={!!busy} onMake={() => void toWork()} onDismiss={() => setAsChat((a) => [...a, task.id])} />}
              {job && (job.status === 'running' || job.status === 'queued') && <div className="card"><JobProgress job={job} onCancel={cancelJob} /></div>}
              {stopped && !(job && (job.status === 'running' || job.status === 'queued')) && <div className="card"><StoppedJob job={stopped} onResume={resumeJob} onDismiss={() => setStopped(null)} /></div>}
            </div>
          </div>
          <div className="convo-foot">
            <ChatBar open={bar} setOpen={setBar}
              taskChips={task && <TaskChips task={task} goals={goals} busy={busy} concept={taskConcept} onGoal={regoal} onPatch={patchTask} onUseMap={useView} />} />
            <form className="composer" onSubmit={(e) => { e.preventDefault(); understand(text); }}>
              <label className="sr" htmlFor="utt">{t('wb.placeholder')}</label>
              <textarea id="utt" ref={box} rows={2} value={text} placeholder={task ? t('wb.placeholderFollow') : t('wb.placeholder')} onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  // Enter sends, Shift+Enter adds a line. Never send while an IME is composing (Enter confirms the candidate).
                  if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || e.keyCode === 229) return;
                  e.preventDefault();
                  if (!busy) void understand(text);
                }} />
              <button className="send" type="submit" disabled={!!busy || !text.trim()} aria-label={t('wb.send')} title={`${t('wb.send')} (↵) · ${t('wb.keyNewline')} (⇧↵)`}>{busy === 'parse' ? <Spinner /> : <Icon name="send" size={15} />}</button>
            </form>
          </div>
        </>
      </aside>}
    </div>
  );
}
