import { useEffect, useMemo, useRef, useState } from 'react';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { go, href } from '../lib/router.ts';
import { noteBoard } from '../lib/team.ts';
import { useSession } from '../lib/session.ts';
import { Icon } from '../components/Icon.tsx';

type Status = 'open' | 'claimed' | 'running' | 'review' | 'done' | 'blocked' | 'cancelled';
interface Progress { done: number; total: number; running?: string; fraction?: number; parts?: number }
interface RunRef { jobId?: string; runId?: string; by: string; at: string; status: string }
interface Part {
  id: string; title: string; status: Status; assignee?: string; assigneeName?: string; split?: { by: string; value: string };
  workers?: string[]; runs: RunRef[]; acceptedRunId?: string; progress: Progress; plan: { id: string; steps: number; nodes: string[] } | null; dependsOn?: string[];
}
interface Merge { v: number; at: string; by: string; byName: string; mode: 'series' | 'union'; parts: { taskId: string; runId: string; label: string }[]; zones: number; changed?: number; runId: string; conflicts: { zone: string; name: string; values: { taskId: string; label: string; value: number }[]; chosen: string }[] }
interface BoardTask extends Omit<Part, 'progress'> {
  projectId: string; brief?: string; createdBy: string; createdByName: string; createdAt: string; updatedAt: string; coordinator?: string;
  progress: Progress & { fraction: number; parts: number }; parts: Part[]; merges: Merge[]; mine: boolean;
  versions: { v: number; planId: string; by: string; byName: string; at: string; note?: string; conflicts?: string[] }[];
  task: { id: string; goal: string; area: string | null } | null;
}
interface Ev { id: string; taskId: string; at: string; by: { kind: string; id: string; name: string }; kind: string; text: string }
interface NodeChoice { id: string; kind: string; label: string; online: boolean; owner?: string }
interface BoardData { tasks: BoardTask[]; events: Ev[]; members: { id: string; name: string; role: string }[]; nodes: NodeChoice[]; me: string }

const when = (iso: string) => iso.slice(5, 16).replace('T', ' ');
function Bar({ f, label }: { f: number; label: string }) {
  return <div className="pbar" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(f * 100)}><span style={{ width: `${Math.round(f * 100)}%` }} /></div>;
}

/** The project's team tasks: split, claim, run on chosen nodes, merge, report — with the team's thread beside it. */
export function TaskBoard({ id }: { id?: string }) {
  const { t, lang } = useI18n();
  const s = useSession();
  const [d, setD] = useState<BoardData | null>(null);
  const [err, setErr] = useState('');
  const [title, setTitle] = useState('');
  const [mine, setMine] = useState(false);
  const load = () => api<BoardData>('/board').then((r) => { setD(r); noteBoard(r); }).catch((e) => setErr(e.message));
  useEffect(() => { void load(); const i = setInterval(load, 4000); return () => clearInterval(i); }, [s.projectId]);
  const act = (f: () => Promise<unknown>) => { setErr(''); f().then(load).catch((e) => setErr((e as Error).message)); };
  const list = (d?.tasks ?? []).filter((x) => !mine || x.mine || x.createdBy === d?.me);
  const sel = d?.tasks.find((x) => x.id === id) ?? list[0];
  const canEdit = s.projects.find((p) => p.id === s.projectId)?.myRole !== 'viewer';
  return (
    <>
      {err && <div className="notice bad" role="alert">{err}</div>}
      <div className="board">
        <aside className="card bd-list stack-s" aria-label={t('bd.title')}>
          {canEdit && (
            <form className="row" onSubmit={(e) => { e.preventDefault(); act(async () => { const r = await api<BoardTask>('/board', { title }); setTitle(''); go('project', 'tasks', 'team', r.id); }); }}>
              <input aria-label={t('bd.new')} value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t('bd.newPh')} style={{ flex: 1 }} />
              <button className="btn sm pri" disabled={!title.trim()}>{t('bd.create')}</button>
            </form>
          )}
          <span className="xs muted">{t('bd.fromWb')}</span>
          <div className="seg" role="group" aria-label={t('bd.filter')}>
            <button aria-pressed={!mine} onClick={() => setMine(false)}>{t('bd.filter.all')}</button>
            <button aria-pressed={mine} onClick={() => setMine(true)}>{t('bd.filter.mine')}</button>
          </div>
          {!list.length && <p className="small muted">{t('bd.empty')}</p>}
          {list.map((x) => (
            <a key={x.id} className={`bd-item ${sel?.id === x.id ? 'on' : ''}`} href={href('project', 'tasks', 'team', x.id)} aria-current={sel?.id === x.id ? 'true' : undefined}>
              <div className="row between"><b>{x.title}</b><span className={`tag st-${x.status}`}>{t(`bd.st.${x.status}`)}</span></div>
              <Bar f={x.progress.fraction} label={t('bd.progress')} />
              <div className="row between xs muted">
                <span>{x.progress.parts ? t('bd.partsDone', { done: x.progress.done, n: x.progress.parts }) : x.assigneeName ?? t('bd.unassigned')}</span>
                <span>{when(x.updatedAt)}</span>
              </div>
            </a>
          ))}
        </aside>
        {sel && d ? <Detail key={sel.id} task={sel} d={d} act={act} canEdit={canEdit} lang={lang} />
          : d && !d.tasks.length ? <FlowGuide />
          : <section className="card pad-l bd-detail"><div className="empty"><span className="empty-ic"><Icon name="board" size={22} /></span><p>{t('bd.pick')}</p></div></section>}
      </div>
    </>
  );
}

function Detail({ task: x, d, act, canEdit, lang }: { task: BoardTask; d: BoardData; act: (f: () => Promise<unknown>) => void; canEdit: boolean; lang: string }) {
  const { t } = useI18n();
  const [by, setBy] = useState<'year' | 'place' | 'param' | 'manual'>(x.plan ? 'year' : 'manual');
  // Without a plan only a split by hand makes sense; switching tasks resets the choice.
  useEffect(() => setBy(x.plan ? 'year' : 'manual'), [x.id, !!x.plan]);
  const [values, setValues] = useState('');
  const [vary, setVary] = useState('');
  const [msg, setMsg] = useState('');
  const owner = d.members.find((m) => m.id === d.me)?.role === 'owner';
  const events = useMemo(() => d.events.filter((e) => e.taskId === x.id).slice(-60), [d.events, x.id]);
  // The thread opens at its newest message and follows new ones.
  const threadRef = useRef<HTMLOListElement>(null);
  useEffect(() => { const el = threadRef.current; if (el) el.scrollTop = el.scrollHeight; }, [x.id, events.length]);
  const nodeLabel = (id: string) => d.nodes.find((n) => n.id === id)?.label ?? id;
  const parts: Part[] = x.parts.length ? x.parts : [];
  const latest = x.merges.at(-1);
  const valuesOf = () => {
    if (by === 'year') { const m = values.match(/^\s*(\d{4})\s*[-–]\s*(\d{4})\s*$/); if (m) return Array.from({ length: Math.max(0, Number(m[2]) - Number(m[1]) + 1) }, (_, i) => Number(m[1]) + i); }
    return values.split(by === 'manual' ? /\n/ : /[,，\n]/).map((v) => v.trim()).filter(Boolean);
  };
  const split = () => act(async () => {
    if (by === 'manual') { for (const v of valuesOf()) await api('/board', { title: String(v), parentId: x.id }); }
    else await api(`/board/${x.id}/split`, { by, values: valuesOf(), ...(by === 'param' ? { vary: `param:${vary}` } : {}) });
    setValues('');
  });
  const report = (v?: number) => window.open(`/api/board/${x.id}/report?format=html&lang=${lang}${v ? `&v=${v}` : ''}`, '_blank');
  const runOne = (p: { id: string }) => act(() => api(`/board/${p.id}/run`, {}));
  const lastRun = (p: Part) => [...p.runs].reverse().find((r) => r.runId);
  return (
    <section className="card pad-l bd-detail stack" aria-label={x.title}>
      <div className="row between">
        <div className="stack-s" style={{ gap: 2 }}>
          <div className="row"><h2>{x.title}</h2><span className={`tag st-${x.status}`}>{t(`bd.st.${x.status}`)}</span></div>
          <span className="xs muted">{t('bd.by', { who: x.createdByName, when: when(x.createdAt) })}{x.task ? ` · ${x.task.goal}${x.task.area ? ` · ${x.task.area}` : ''}` : ''}</span>
        </div>
        <div className="row" style={{ gap: 6 }}>
          {x.plan && <button className="btn sm" onClick={() => go('workbench', 'board', x.id)}><Icon name="workbench" size={13} />{t('bd.open')}</button>}
          {canEdit && (parts.length ? parts.some((p) => p.status !== 'done' && p.plan) : !!x.plan && x.status !== 'running') && <button className="btn sm pri" onClick={() => runOne(x)}><Icon name="play" size={13} />{parts.length ? t('bd.runAll') : t('bd.run')}</button>}
          {canEdit && (parts.some((p) => p.acceptedRunId || p.runs.some((r) => r.status === 'succeeded')) || x.runs.some((r) => r.status === 'succeeded')) && (
            <button className="btn sm" onClick={() => act(() => api(`/board/${x.id}/merge`, { include: parts.some((p) => p.acceptedRunId) || x.acceptedRunId ? 'accepted' : 'latest' }))}><Icon name="layers" size={13} />{t('bd.merge')}</button>
          )}
          {(x.merges.length > 0 || x.runs.some((r) => r.runId) || parts.some((p) => p.runs.some((r) => r.runId))) && <button className="btn sm ghost" onClick={() => report()}><Icon name="book" size={13} />{t('bd.report')}</button>}
        </div>
      </div>
      {x.brief && <p className="small">{x.brief}</p>}
      <TaskFlow x={x} />

      <div className="row bd-nodes">
        <label className="fld"><span className="l">{t('bd.coordinator')}</span>
          <select disabled={!canEdit} value={x.coordinator ?? 'geoharness'} onChange={(e) => act(() => api(`/board/${x.id}/nodes`, { coordinator: e.target.value === 'geoharness' ? null : e.target.value }))}>
            {d.nodes.filter((n) => n.kind !== 'third_party').map((n) => <option key={n.id} value={n.id}>{n.label}{n.online ? '' : ` · ${t('ws.offline')}`}</option>)}
          </select>
        </label>
        <span className="xs muted" style={{ alignSelf: 'flex-end', paddingBottom: 6 }}>{t('bd.coordinatorHint')}</span>
      </div>

      {parts.length > 0 ? (
        <table className="tbl bd-parts">
          <thead><tr><th>{t('bd.part')}</th><th>{t('bd.who')}</th><th>{t('bd.workers')}</th><th>{t('bd.status')}</th><th /></tr></thead>
          <tbody>{parts.map((p) => {
            const lr = lastRun(p);
            return (
              <tr key={p.id}>
                <td><b>{p.split?.value ?? p.title}</b>{p.plan && <div className="xs muted">{t('bd.plan', { n: p.plan.steps, nodes: p.plan.nodes.join(', ') })}</div>}</td>
                <td>
                  {p.assignee === d.me ? <button className="btn xs ghost" onClick={() => act(() => api(`/board/${p.id}/claim`, { assignee: null }))}>{t('bd.release')}</button>
                    : !p.assignee ? (canEdit && <button className="btn xs" onClick={() => act(() => api(`/board/${p.id}/claim`, {}))}>{t('bd.claim')}</button>) : <span>{p.assigneeName}</span>}
                  {owner && (
                    <select className="xs" aria-label={t('bd.assign')} value="" onChange={(e) => act(() => api(`/board/${p.id}/claim`, { assignee: e.target.value }))}>
                      <option value="">{t('bd.assign')}</option>
                      {d.members.filter((m) => m.role !== 'viewer').map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                    </select>
                  )}
                </td>
                <td>
                  <div className="row" style={{ gap: 4, flexWrap: 'wrap' }}>
                    {(p.workers ?? []).map((w) => <span key={w} className="chip xs">{nodeLabel(w)}{canEdit && <button className="linkbtn" aria-label={t('common.remove')} onClick={() => act(() => api(`/board/${p.id}/nodes`, { workers: (p.workers ?? []).filter((y) => y !== w) }))}>×</button>}</span>)}
                    {!p.workers?.length && <span className="xs muted">{t('bd.anyNode')}</span>}
                    {canEdit && (
                      <select className="xs" aria-label={t('bd.addWorker')} value="" onChange={(e) => act(() => api(`/board/${p.id}/nodes`, { workers: [...(p.workers ?? []), e.target.value] }))}>
                        <option value="">+</option>
                        {d.nodes.filter((n) => n.id !== 'geoharness' && !(p.workers ?? []).includes(n.id)).map((n) => <option key={n.id} value={n.id}>{n.label}</option>)}
                      </select>
                    )}
                  </div>
                </td>
                <td style={{ minWidth: 130 }}>
                  <span className={`tag st-${p.status}`}>{t(`bd.st.${p.status}`)}</span>
                  {p.status === 'running' && <><Bar f={p.progress.done / Math.max(1, p.progress.total)} label={t('bd.progress')} /><span className="xs muted">{p.progress.done}/{p.progress.total}{p.progress.running ? ` · ${p.progress.running}` : ''}</span></>}
                </td>
                <td className="num">
                  <div className="row" style={{ gap: 4, justifyContent: 'flex-end' }}>
                    {canEdit && p.plan && p.status !== 'running' && p.status !== 'done' && (!p.assignee || p.assignee === d.me) && <button className="btn xs" onClick={() => runOne(p)}>{t('bd.run')}</button>}
                    {lr && <button className="btn xs ghost" onClick={() => go('workbench', 'run', lr.runId!)}>{t('bd.show')}</button>}
                    {canEdit && lr && lr.status === 'succeeded' && p.status === 'review' && <button className="btn xs pri" onClick={() => act(() => api(`/board/${p.id}/accept`, { runId: lr.runId }))}>{t('bd.accept')}</button>}
                  </div>
                </td>
              </tr>
            );
          })}</tbody>
        </table>
      ) : x.runs.some((r) => r.runId) && (
        <div className="row small">
          {[...x.runs].reverse().filter((r) => r.runId).slice(0, 1).map((r) => <span key={r.runId} className="row" style={{ gap: 6 }}>{t('bd.lastRun', { id: r.runId!, status: r.status })}
            <button className="btn xs ghost" onClick={() => go('workbench', 'run', r.runId!)}>{t('bd.show')}</button>
            {canEdit && r.status === 'succeeded' && x.status === 'review' && <button className="btn xs pri" onClick={() => act(() => api(`/board/${x.id}/accept`, { runId: r.runId }))}>{t('bd.accept')}</button>}
          </span>)}
        </div>
      )}

      {canEdit && (
        <details className="psettings">
          <summary className="small"><b>{t('bd.split')}</b> <span className="muted">· {t('bd.splitHint')}</span></summary>
          <div className="row" style={{ alignItems: 'flex-end', paddingTop: 8 }}>
            <div className="seg" role="group" aria-label={t('bd.split')}>
              {(['year', 'place', 'param', 'manual'] as const).map((k) => <button key={k} aria-pressed={by === k} disabled={k !== 'manual' && !x.plan} onClick={() => setBy(k)}>{t(`bd.split.${k}`)}</button>)}
            </div>
            {by === 'param' && <label className="fld"><span className="l">{t('bd.split.vary')}</span><input value={vary} onChange={(e) => setVary(e.target.value)} placeholder="s2.threshold" style={{ width: 130 }} /></label>}
            <label className="fld" style={{ flex: 1 }}><span className="l">{t('bd.split.values')}</span>
              {by === 'manual' ? <textarea rows={2} value={values} onChange={(e) => setValues(e.target.value)} placeholder={t('bd.split.ph.manual')} />
                : <input value={values} onChange={(e) => setValues(e.target.value)} placeholder={t(`bd.split.ph.${by}`)} />}
            </label>
            <button className="btn sm" disabled={!values.trim()} onClick={split}>{t('bd.splitGo')}</button>
          </div>
        </details>
      )}

      {x.merges.length > 0 && (
        <div className="stack-s">
          <b className="small">{t('bd.merges')}</b>
          <table className="tbl xs">
            <tbody>{[...x.merges].reverse().map((m) => (
              <tr key={m.v}>
                <td><b>v{m.v}</b></td>
                <td>{t(m.mode === 'series' ? 'bd.series' : 'bd.union')} · {t('bd.zones', { n: m.zones })}{m.conflicts.length ? ` · ${t('bd.conflicts', { n: m.conflicts.length })}` : ''}{m.changed !== undefined ? ` · ${t('bd.changed', { n: m.changed })}` : ''}</td>
                <td className="muted">{m.byName} · {when(m.at)}</td>
                <td className="num"><button className="btn xs ghost" onClick={() => go('workbench', 'run', m.runId)}>{t('bd.show')}</button><button className="btn xs ghost" onClick={() => report(m.v)}>{t('bd.report')}</button></td>
              </tr>
            ))}</tbody>
          </table>
          {latest && latest.conflicts.length > 0 && (
            <div className="stack-s bd-conflicts">
              <span className="xs">{t('bd.conflictHint')}</span>
              {latest.conflicts.slice(0, 12).map((c) => (
                <div key={c.zone} className="row xs" style={{ gap: 6 }}>
                  <b>{c.name}</b>
                  {c.values.map((v) => <button key={v.taskId} className={`btn xs ${c.chosen === v.taskId ? 'pri' : 'ghost'}`} disabled={!canEdit} onClick={() => act(() => api(`/board/${x.id}/merge`, { include: 'latest', resolve: { ...Object.fromEntries(latest.conflicts.map((k) => [k.zone, k.chosen])), [c.zone]: v.taskId } }))}>{v.label}: {v.value.toPrecision(4)}</button>)}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {x.versions.length > 0 && (
        <details className="psettings">
          <summary className="small"><b>{t('bd.versions')}</b> <span className="muted">· v{x.versions.at(-1)!.v}</span></summary>
          <ul className="xs bd-versions">{[...x.versions].reverse().map((v) => <li key={v.v}><b>v{v.v}</b> · {v.byName} · {when(v.at)}{v.note ? ` · ${v.note}` : ''}{v.conflicts?.length ? <span className="bad"> · {t('bd.conflicts', { n: v.conflicts.length })}</span> : null}</li>)}</ul>
        </details>
      )}

      <div className="stack-s bd-thread">
        <b className="small">{t('bd.thread')}</b>
        <ol className="thread" aria-live="polite" ref={threadRef}>
          {events.map((e) => (
            <li key={e.id} className={`ev ev-${e.kind} by-${e.by.kind}`}>
              <span className="xs muted">{when(e.at)}</span> <b className="small">{e.by.name}</b> <span className="small">{e.text}</span>
            </li>
          ))}
        </ol>
        <form className="row" onSubmit={(ev) => { ev.preventDefault(); act(async () => { await api(`/board/${x.id}/messages`, { text: msg }); setMsg(''); }); }}>
          <input aria-label={t('bd.say')} value={msg} onChange={(e) => setMsg(e.target.value)} placeholder={t('bd.say')} style={{ flex: 1 }} />
          <button className="btn sm" disabled={!msg.trim()}><Icon name="send" size={13} />{t('bd.send')}</button>
        </form>
      </div>
    </section>
  );
}

/* ── The path a team task takes ─────────────────────────────────────── */

const STAGES = ['plan', 'split', 'run', 'accept', 'merge', 'report'] as const;
type Stage = (typeof STAGES)[number];
type StageState = 'done' | 'cur' | 'todo' | 'skip';
const STAGE_ICON: Record<Stage, string> = { plan: 'workbench', split: 'layers', run: 'play', accept: 'check', merge: 'layers', report: 'book' };

/**
 * Where a task stands: plan → split (optional) → claim & run → accept → merge → report.
 * A task run as one piece skips the split, and merging is optional for it.
 */
function stagesOf(x: BoardTask): { state: Record<Stage, StageState>; cur: Stage | null; count: Partial<Record<Stage, string>> } {
  const parts = x.parts;
  const units: Part[] = parts.length ? parts : [x as unknown as Part];
  const ran = units.filter((u) => u.status === 'done' || u.status === 'review' || u.runs.some((r) => r.status === 'succeeded')).length;
  const accepted = units.filter((u) => u.status === 'done' || !!u.acceptedRunId).length;
  const has: Record<Stage, boolean> = {
    plan: !!x.plan || parts.some((p) => !!p.plan),
    split: parts.length > 0,
    run: ran === units.length,
    accept: accepted === units.length,
    merge: x.merges.length > 0,
    report: x.status === 'done' && (x.merges.length > 0 || !parts.length),
  };
  const optional = (k: Stage) => (k === 'split' && !parts.length && (x.runs.length > 0 || x.status !== 'open')) || (k === 'merge' && !parts.length && has.accept);
  const state = {} as Record<Stage, StageState>;
  let cur: Stage | null = null;
  for (const k of STAGES) {
    if (has[k]) state[k] = 'done';
    else if (optional(k)) state[k] = 'skip';
    else if (!cur) { state[k] = 'cur'; cur = k; }
    else state[k] = 'todo';
  }
  const count: Partial<Record<Stage, string>> = parts.length ? { split: String(parts.length), run: `${ran}/${parts.length}`, accept: `${accepted}/${parts.length}` } : {};
  if (x.merges.length) count.merge = `v${x.merges.at(-1)!.v}`;
  return { state, cur, count };
}

function TaskFlow({ x }: { x: BoardTask }) {
  const { t } = useI18n();
  const { state, cur, count } = stagesOf(x);
  const next = cur === 'run' && !x.parts.length ? 'run1' : cur ?? 'done';
  return (
    <div className="flow-box">
      <ol className="flow" aria-label={t('flow.title')}>
        {STAGES.map((k, i) => (
          <li key={k} className={state[k]} aria-current={state[k] === 'cur' ? 'step' : undefined}>
            <span className="n" aria-hidden="true">{state[k] === 'done' ? <Icon name="check" size={12} strokeWidth={2.4} /> : i + 1}</span>
            <span className="st">{t(`flow.${k}`)}{count[k] ? <em> {count[k]}</em> : null}</span>
            {state[k] === 'skip' && <span className="xs muted">{t('flow.optional')}</span>}
          </li>
        ))}
      </ol>
      <p className="flow-next small"><Icon name={cur ? STAGE_ICON[cur] : 'check'} size={14} /><span><b>{t(cur ? 'flow.nextLabel' : 'flow.doneLabel')}</b> {t(`flow.next.${next}`)}</span></p>
    </div>
  );
}

/** Shown while the project has no team task yet: how one goes from a question to a report. */
function FlowGuide() {
  const { t } = useI18n();
  return (
    <section className="card pad-l bd-detail stack">
      <div className="row"><span className="empty-ic"><Icon name="board" size={22} /></span><div><h2>{t('flow.title')}</h2><p className="small muted">{t('bd.empty')} {t('bd.fromWb')}</p></div></div>
      <ol className="flow-guide">
        {STAGES.map((k, i) => (
          <li key={k}>
            <span className="n">{i + 1}</span>
            <div><b className="small">{t(`flow.${k}`)}</b><p className="xs muted">{t(`flow.d.${k}`)}</p></div>
          </li>
        ))}
      </ol>
      <button className="btn sm pri" style={{ alignSelf: 'flex-start' }} onClick={() => go('workbench')}><Icon name="workbench" size={13} />{t('hub.toWorkbench')}</button>
    </section>
  );
}
