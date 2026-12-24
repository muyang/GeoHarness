/** The task and its plan: the chips and fields of the TaskSpec, how it was read, the plan card of the chat, the TaskSpec card of the canvas. */
import { cardRef } from '../../../../shared/ref.ts';
import { useEffect, useState, useRef } from 'react';
import type { TaskSpec } from '../../../../shared/schema/index.ts';
import { TASK_FIELDS, blockingGaps } from '../../../../shared/schema/taskspec.ts';
import { useI18n } from '../../i18n/index.ts';
import { type PlanResult, type SubTask } from '../../lib/store.ts';
import { useCards } from '../../lib/data.ts';
import { href } from '../../lib/router.ts';
import { IssueList, Spinner, StatusTag } from '../../components/bits.tsx';
import { Icon } from '../../components/Icon.tsx';
import type { Plan } from '../../../../shared/schema/index.ts';
import { MethodNote } from './Answer.tsx';
import { Readiness } from './Readiness.tsx';
import { type Acquired, GapList } from './Gaps.tsx';

/** What a clear task needs (what, where, when, result): a guide before the first question, then the state of each part with a fix at hand. */
/** What the task card says was understood: what, where, when, result (and criteria); each opens its fix in place. */
export function TaskChips({ task, goals, busy, concept, onGoal, onPatch, onUseMap }: {
  task: TaskSpec; goals: GoalChoice[]; busy: string | null; concept: (id?: string | null) => string;
  onGoal: (id: string) => void; onPatch: (p: Partial<TaskSpec>) => void; onUseMap: () => void;
}) {
  const { t, pick } = useI18n();
  const [open, setOpen] = useState<string | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  useEffect(() => setOpen(null), [task.id]);
  useEffect(() => {
    if (!open) return;
    const off = (e: PointerEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(null); };
    const esc = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(null); };
    window.addEventListener('pointerdown', off); window.addEventListener('keydown', esc);
    return () => { window.removeEventListener('pointerdown', off); window.removeEventListener('keydown', esc); };
  }, [open]);
  const slots = ['goal', 'area', 'time', 'outputs'] as const;
  const tv = task.time.value as { start?: string; end?: string } | null;
  const val = (f: (typeof slots)[number]) => {
    const v = task[f].value as any;
    // No time stated: the latest data available, which is an assumption, not a gap.
    if (f === 'time') return tv ? `${tv.start?.slice(0, 10) ?? '…'} → ${tv.end?.slice(0, 10) ?? '…'}` : task.time.status === 'assumption' ? t('cv.latest') : null;
    if (v === null || v === undefined || (Array.isArray(v) && !v.length)) return null;
    if (f === 'goal') return concept(v);
    if (f === 'area') return v.name ?? t('wb.mapView');
    return (v as any[]).map((o) => concept(o.semantic)).join(', ');
  };
  return (
    <div className="tguide-wrap" ref={wrap}>
      <div className="tguide">
        {slots.map((f) => {
          const st = task[f].status;
          const v = val(f);
          const cls = st === 'explicit' ? 'ok' : st === 'missing' ? (task[f].blocking ? 'bad' : '') : 'warn';
          return (
            <button key={f} type="button" className={`tchip ${cls} ${open === f ? 'on' : ''}`} onClick={() => setOpen(open === f ? null : f)} title={task[f].note ? pick(task[f].note).text : t(`status.${st}`)}>
              <span className="tchip-k">{t(`tg.${f}`)}</span>
              <span className="tchip-v">{v ?? (st === 'missing' ? t('tg.missing') : '—')}</span>
            </button>
          );
        })}
        {task.composite?.value && (
          <button type="button" className={`tchip ${task.composite.status === 'explicit' ? 'ok' : 'warn'} ${open === 'criteria' ? 'on' : ''}`} onClick={() => setOpen(open === 'criteria' ? null : 'criteria')} title={task.composite.note ? pick(task.composite.note).text : ''}>
            <span className="tchip-k">{t(task.composite.value.method === 'ratio' ? 'tg.ratio' : task.composite.value.method === 'change' ? 'tg.change' : 'tg.criteria')}</span>
            <span className="tchip-v">{task.composite.value.criteria.map((c) => `${c.label ? pick(c.label).text : concept(c.semantic)}${task.composite!.value!.method !== 'weighted_sum' ? '' : c.direction === 'high' ? ' ↑' : ' ↓'}`).join(task.composite.value.method === 'ratio' ? ' ÷ ' : ' · ')}</span>
          </button>
        )}
      </div>
      {open && (
        <div className="tguide-fix">
          <span className="xs muted">{t(open === 'criteria' && task.composite?.value?.method === 'change' ? 'tg.help.change' : `tg.help.${open}`)}</span>
          {open === 'goal' && goals.length > 0 && (
            <select value="" disabled={!!busy} onChange={(e) => { if (e.target.value) { setOpen(null); onGoal(e.target.value); } }}>
              <option value="">{t('wb.goalChoose')}</option>
              <optgroup label={t('wb.goalGroup.global')}>{goals.filter((g) => g.indicator && !g.open && !g.composite).map((g) => <option key={g.id} value={g.id}>{pick(g.label).text}</option>)}</optgroup>
              {goals.some((g) => g.open) && <optgroup label={t('wb.goalGroup.catalog')}>{goals.filter((g) => g.open).sort((a, b) => pick(a.label).text.localeCompare(pick(b.label).text)).map((g) => <option key={g.id} value={g.id}>{pick(g.label).text}</option>)}</optgroup>}
              <optgroup label={t('wb.goalGroup.studies')}>{goals.filter((g) => !g.indicator && !g.composite).map((g) => <option key={g.id} value={g.id}>{pick(g.label).text}</option>)}</optgroup>
            </select>
          )}
          {open === 'area' && task.goal.value !== 'enso.crop_risk' && <button type="button" className="btn sm" onClick={() => { setOpen(null); onUseMap(); }}><Icon name="map" size={13} />{t('wb.useMapArea')}</button>}
          {open === 'criteria' && task.composite?.value && <CriteriaEditor comp={task.composite.value} concept={concept} onSet={(c) => { setOpen(null); onPatch({ composite: { ...task.composite!, value: c, status: 'explicit', source: 'user' } }); }} />}
          {open === 'time' && <TimeEditor onSet={(start, end) => { setOpen(null); onPatch({ time: { value: { start, end }, status: 'explicit', source: 'user', blocking: false } }); }} />}
        </div>
      )}
    </div>
  );
}

/** Which way each criterion counts and how much: the user's judgement, stated before anything runs. */
/** A change period is a year, "latest", or a date range; the earlier one first. */
export const periodOk = (c: { from: string; to: string }) => {
  const ok = (p: string) => p === 'latest' || /^\d{4}$/.test(p) || /^\d{4}-\d{2}-\d{2}\/\d{4}-\d{2}-\d{2}$/.test(p);
  return ok(c.from) && ok(c.to) && c.from !== 'latest' && (c.to === 'latest' || c.from < c.to);
};

/** Keep a change criterion's label in step with edited periods ("population change (2010 → 2020)"). */
export const relabel = (c: { label?: Record<string, string>; change?: { from: string; to: string } }) => {
  if (!c.label || !c.change) return c.label;
  const swap = (x: string, latest: string) => x.replace(/[(（][^()（）]*[)）]\s*$/, (m) => `${m[0]}${c.change!.from} → ${c.change!.to === 'latest' ? latest : c.change!.to}${m.at(-1)}`);
  return { ...c.label, en: swap(c.label.en ?? '', 'latest'), 'zh-CN': swap(c.label['zh-CN'] ?? '', '最新') };
};

export function CriteriaEditor({ comp, concept, onSet }: { comp: NonNullable<NonNullable<TaskSpec['composite']>['value']>; concept: (id?: string | null) => string; onSet: (c: NonNullable<NonNullable<TaskSpec['composite']>['value']>) => void }) {
  const { t, pick } = useI18n();
  const [crit, setCrit] = useState(comp.criteria);
  const [top, setTop] = useState(comp.select?.rule === 'top_n' ? comp.select.value : 0);
  const ratio = comp.method !== 'weighted_sum'; // rate and change: no direction or weight to set
  const sum = crit.reduce((a, c) => a + c.weight, 0) || 1;
  const set = (i: number, p: Partial<(typeof crit)[number]>) => setCrit(crit.map((c, j) => (j === i ? { ...c, ...p, status: 'explicit' } : c)));
  return (
    <div className="crit stack-s">
      {crit.map((c, i) => (
        <div key={c.id} className="crit-row">
          <span className="crit-name small">{c.label ? pick(c.label).text : concept(c.semantic)}{c.status === 'assumption' && <span className="tag warn xs">{t('status.assumption')}</span>}</span>
          {c.change && (
            <span className="crit-w xs muted">
              <input aria-label={t('tg.from')} value={c.change.from} onChange={(e) => set(i, { change: { ...c.change!, from: e.target.value.trim() } })} style={{ width: 52 }} />
              →
              <input aria-label={t('tg.to')} value={c.change.to} onChange={(e) => set(i, { change: { ...c.change!, to: e.target.value.trim() } })} style={{ width: 52 }} />
              <select aria-label={t('tg.changeMode')} value={c.change.mode} onChange={(e) => set(i, { change: { ...c.change!, mode: e.target.value as 'percent' } })}>
                <option value="percent">{t('tg.mode.percent')}</option>
                <option value="annual_percent">{t('tg.mode.annual_percent')}</option>
                <option value="absolute">{t('tg.mode.absolute')}</option>
              </select>
            </span>
          )}
          {!ratio && (
            <>
              <div className="seg" role="group" aria-label={t('tg.direction')}>
                <button type="button" aria-pressed={c.direction === 'high'} onClick={() => set(i, { direction: 'high' })}>↑ {t('tg.higherFirst')}</button>
                <button type="button" aria-pressed={c.direction === 'low'} onClick={() => set(i, { direction: 'low' })}>↓ {t('tg.lowerFirst')}</button>
              </div>
              <label className="xs muted crit-w">{t('tg.weight')}
                <input type="range" min={0} max={5} step={0.5} value={c.weight} onChange={(e) => set(i, { weight: Number(e.target.value) })} aria-label={`${t('tg.weight')} ${c.label ? pick(c.label).text : c.semantic}`} />
                <span className="mono">{Math.round((c.weight / sum) * 100)}%</span>
              </label>
              {crit.length > 2 && <button type="button" className="iconbtn" aria-label={t('tg.remove')} onClick={() => setCrit(crit.filter((_, j) => j !== i))}><Icon name="x" size={12} /></button>}
            </>
          )}
        </div>
      ))}
      <div className="row" style={{ gap: 8 }}>
        {!ratio && <label className="xs muted">{t('tg.keepTop')} <input type="number" min={0} max={500} value={top} onChange={(e) => setTop(Math.max(0, Math.min(500, Number(e.target.value) || 0)))} style={{ width: 56 }} /></label>}
        <span className="xs muted grow">{t(comp.method === 'change' ? 'tg.changeHint' : ratio ? 'tg.ratioHint' : 'tg.criteriaHint')}</span>
        <button type="button" className="btn sm pri" disabled={(!ratio && crit.every((c) => c.weight === 0)) || crit.some((c) => c.change && !periodOk(c.change))} onClick={() => onSet({ ...comp, criteria: crit.map((c) => (c.change ? { ...c, label: relabel(c) } : c)), select: top > 0 ? { rule: 'top_n', value: top } : undefined })}>{t('tg.apply')}</button>
      </div>
    </div>
  );
}

/** The period a step reads its data for, when pinned (one side of a change). */
export const stepPeriod = (s: { inputs: Record<string, string> }) => Object.values(s.inputs).map((r) => cardRef(r)?.raw).find(Boolean);

/** The plan, summarised in the conversation: what it will do, whether it is valid, and how to run it. */
/**
 * The plan in the conversation, kept short: its steps (one opens its card on the canvas), what is missing, and Run.
 * The task itself and how it was read are behind the Task chip over the message box.
 */
export function TaskCard({ task, r, busy, running, onPlan, onRun, onSweep, onDetails, onUploaded, onAcquired, onBox }: {
  task: TaskSpec; r: PlanResult | null; busy: string | null; running: boolean; onPlan: () => void; onRun: () => void;
  onSweep: (vary: string, values: (string | number)[]) => void; onDetails: (key?: string) => void;
  onUploaded?: (cardId: string, name: string) => void; onAcquired?: (a: Acquired) => void; onBox?: (grid: boolean) => void;
}) {
  const { t, pick } = useI18n();
  const cards = useCards();
  const plan = r?.plan;
  const gaps = blockingGaps(task);
  const errors = r?.report?.issues.filter((i) => i.severity === 'error') ?? [];
  const steps = plan?.steps.filter((s) => !plan.fallbacks?.some((f) => f.use === s.id)) ?? [];
  if (!gaps.length && !plan && !r && busy) return null;
  return (
    <div className="card pad stack-s taskc planc">
      {gaps.length > 0 && <div className="row xs" style={{ gap: 6 }}><span className="tag warn">{t('wb.toFill', { n: gaps.length })}</span><span>{gaps.map((f) => t(`field.${f}`)).join(', ')}</span></div>}
      {r?.status === 'needs_input' && <div className="notice warn small">{r.questions.join(' ')}</div>}
      {steps.length > 0 && (
        <ol className="chain">{steps.map((s) => {
          const g = plan!.groups?.find((x) => x.steps.includes(s.id));
          const fb = plan!.fallbacks?.find((f) => f.step === s.id);
          return <li key={s.id}><button type="button" className="linkish" onClick={() => onDetails(s.id)} title={t('wb.stepOnCanvas')}>{pick(cards.get(s.cardId)?.discoverable.name).text || s.cardId.replace(/^gc:\w+\//, '')}</button>
            {g ? <span className="muted"> · × {g.values.length} ({g.values[0]}–{g.values.at(-1)})</span> : stepPeriod(s) && stepPeriod(s) !== 'each' && <span className="muted"> · {stepPeriod(s)}</span>}
            {fb && <span className="muted" title={fb.note}> · {t('wb.fbReady')}</span>}</li>;
        })}</ol>
      )}
      {r?.gaps?.length ? <GapList gaps={r.gaps} onUploaded={onUploaded} onAcquired={onAcquired} onBox={onBox} /> : errors.length > 0 && <span className="xs" style={{ color: 'var(--bad)' }}>{errors.slice(0, 2).map((e) => e.message).join(' · ')}</span>}
      {r?.method && <MethodNote m={r.method} />}
      {r?.readiness && <Readiness r={r.readiness} onUploaded={onUploaded} onAcquired={onAcquired} />}
      {(plan || !gaps.length) && (
        <div className="card-foot">
          {plan && (r?.report?.ok
            ? r?.readiness && r.readiness.verdict !== 'ready'
              ? <span className="xs foot-state warn" title={r.readiness.summary}>{t('wb.reviewAttention', { fail: r.readiness.counts.fail, warn: r.readiness.counts.warn })}</span>
              : <span className="xs foot-state ok"><Icon name="check" size={12} />{t('wb.ready', { n: steps.length })}{r?.planner === 'manual' ? ` · ${t('wb.editedCanvas')}` : ''}</span>
            : <span className="xs foot-state bad">{t('wb.invalid')}</span>)}
          <span className="grow" />
          {plan ? <RunButton plan={plan} disabled={!r?.report?.ok || !!busy || running} onRun={onRun} onSweep={onSweep} />
            : <button className="btn pri" disabled={!!busy} onClick={onPlan}>{busy === 'plan' ? <Spinner /> : null}{t('wb.plan')}</button>}
        </div>
      )}
    </div>
  );
}

/**
 * How the question was read, folded by default: the question restated in full (when a model read it), what was
 * assumed (by the model, and the values the rules filled in) and what the platform checked.
 */
export function ReadAs({ task, open }: { task: TaskSpec; open?: boolean }) {
  const { t, pick } = useI18n();
  const i = task.interpretation;
  const canonical = i?.by === 'llm' && i.canonical && i.canonical.trim() !== task.utterance.trim() ? i.canonical : null;
  const assumed = [...(i?.assumptions ?? []), ...TASK_FIELDS.filter((f) => task[f].status === 'assumption' && task[f].note).map((f) => `${t(`field.${f}`)}: ${pick(task[f].note).text}`)];
  const checks = i?.checks ?? [];
  const kind = task.intent ? `${t(`wb.ask.${task.intent.ask}`)} · ${t(`wb.phase.${task.intent.phase}`)}` : null;
  const fields = (task.expertise ?? []).map((id) => t(`xs.${id}`)).filter((n) => !n.startsWith('xs.'));
  if (!canonical && !assumed.length && !checks.length && !kind && !fields.length) return null;
  const body = (
    <div className="stack-s readas-body">
      {kind && <p className="xs"><b>{t('wb.askKind')}</b> {kind}</p>}
      {fields.length > 0 && <p className="xs" title={t('wb.fieldHint')}><b>{t('wb.field')}</b> {fields.join(' · ')}</p>}
      {canonical && <p className="xs"><b>{t('wb.readAsQ')}</b> {canonical}</p>}
      {assumed.length > 0 && <div className="xs"><b>{t('wb.assumptions')}</b><ul>{assumed.map((x, k) => <li key={k}>{x}</li>)}</ul></div>}
      {checks.length > 0 && <div className="xs"><b>{t('wb.checked')}</b><ul>{checks.map((x, k) => <li key={k}>{x}</li>)}</ul></div>}
    </div>
  );
  if (open) return <section className="stack-s"><span className="lbl">{t('wb.howRead')}</span>{body}</section>;
  return (
    <details className="readas">
      <summary className="xs muted"><Icon name="spark" size={12} />{t('wb.howRead')}{kind ? ` · ${t(`wb.ask.${task.intent!.ask}`)}` : ''}{assumed.length ? ` · ${t('wb.nAssumed', { n: assumed.length })}` : ''}{checks.length ? ` · ${t('wb.nChecks', { n: checks.length })}` : ''}</summary>
      {body}
    </details>
  );
}

/** The TaskSpec card's face on the canvas: the goal, and where, when and what. */
export function TaskNodeBody({ task, concept }: { task: TaskSpec | null; concept: (id?: string | null) => string }) {
  const { t } = useI18n();
  if (!task) return <div className="spec-body xs muted">{t('cv.noTask')}</div>;
  const tv = task.time.value as { start?: string; end?: string } | null;
  const gaps = blockingGaps(task).length;
  const rows: [string, string | null | undefined, string][] = [
    ['tg.area', task.area.value?.name, task.area.status],
    ['tg.time', tv ? `${tv.start?.slice(0, 10) ?? '…'} → ${tv.end?.slice(0, 10) ?? '…'}` : t('cv.latest'), task.time.status],
    ['tg.outputs', (task.outputs.value ?? []).map((o) => concept(o.semantic)).join(', '), task.outputs.status],
  ];
  return (
    <div className="spec-body">
      <b className="spec-title">{task.goal.value ? concept(task.goal.value) : t('tg.missing')}</b>
      {rows.map(([k, v, st]) => <div key={k} className="spec-kv"><span>{t(k)}</span><span className={st === 'missing' ? 'bad-t' : st === 'assumption' ? 'warn-t' : ''}>{v || (st === 'missing' ? t('tg.missing') : '—')}</span></div>)}
      {gaps > 0 && <span className="tag warn xs" style={{ alignSelf: 'flex-start' }}>{t('wb.toFill', { n: gaps })}</span>}
    </div>
  );
}

/** Selecting the TaskSpec card: the task field by field, how it was read and how it was planned. */
export function TaskDetails({ task, r, goals, busy, concept, onGoal, onPatch, onPlan, onUseMap }: { task: TaskSpec; r: PlanResult | null; goals: GoalChoice[]; busy: string | null; concept: (id?: string | null) => string; onGoal: (id: string) => void; onPatch: (p: Partial<TaskSpec>) => void; onPlan: () => void; onUseMap: () => void }) {
  const { t } = useI18n();
  return (
    <div className="stack-s taskdet">
      <p className="small">{task.utterance} <span className="mono xs muted">{task.id}</span></p>
      <TaskFields task={task} busy={busy} concept={concept} goals={goals} onGoal={onGoal} onPatch={onPatch} onUseMap={onUseMap} />
      <ReadAs task={task} open />
      {r && <PlanInfo r={r} />}
      <button className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={onPlan} disabled={!!busy}>{busy === 'plan' ? <><Spinner /> {t('wb.planning')}</> : r ? t('wb.replan') : t('wb.plan')}</button>
    </div>
  );
}

/** One-line summary of what a follow-up changed. */
export function describeChange(a: TaskSpec, b: TaskSpec): string {
  const out: string[] = [];
  if (JSON.stringify(a.area.value) !== JSON.stringify(b.area.value)) out.push(b.area.value?.name ?? 'area');
  const tv = b.time.value as { start?: string; end?: string } | null;
  if (JSON.stringify(a.time.value) !== JSON.stringify(b.time.value) && tv) out.push(`${tv.start ?? '…'} → ${tv.end ?? '…'}`);
  if (JSON.stringify(a.params.value) !== JSON.stringify(b.params.value)) out.push(Object.entries(b.params.value ?? {}).map(([k, v]) => `${k}=${v}`).join(', '));
  return out.join(' · ') || '—';
}

/** Run the plan, or (from its menu) run it once for each year or value of a parameter and compare the results. */
export function RunButton({ plan, disabled, onRun, onSweep }: { plan: Plan; disabled: boolean; onRun: () => void; onSweep: (vary: string, values: (string | number)[]) => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const [vary, setVary] = useState('year');
  const [vals, setVals] = useState('2016-2024');
  const numeric = plan.steps.flatMap((s) => Object.entries(s.params).filter(([k, v]) => typeof v === 'number' && k !== 'headline').map(([k]) => `param:${s.id}.${k}`));
  const parse = (): (string | number)[] => {
    const m = vals.match(/^\s*(-?\d+(?:\.\d+)?)\s*[-–]\s*(-?\d+(?:\.\d+)?)(?:\s*(?:step|by|\/)\s*(\d+(?:\.\d+)?))?\s*$/);
    if (m) { const [a, b, st] = [Number(m[1]), Number(m[2]), Number(m[3] ?? 1)]; const out = []; for (let x = a; x <= b + 1e-9 && out.length < 40; x += st) out.push(Math.round(x * 1000) / 1000); return out; }
    return vals.split(/[,，\s]+/).filter(Boolean).map((x) => (Number.isFinite(Number(x)) ? Number(x) : x));
  };
  if (!open) return (
    <div className="btn-split">
      <button className="btn pri" disabled={disabled} onClick={onRun} title={t('wb.runHint')}><Icon name="play" size={13} />{t('wb.run')}</button>
      <details className="menu">
        <summary className="btn pri" aria-label={t('wb.runMore')} title={t('wb.runMore')} aria-disabled={disabled} onClick={(e) => { if (disabled) e.preventDefault(); }}>▾</summary>
        <div className="menu-pop" onClick={(e) => { if ((e.target as HTMLElement).closest('button')) (e.currentTarget.parentElement as HTMLDetailsElement).open = false; }}>
          <button onClick={() => setOpen(true)} title={t('sw.hint')}><Icon name="tidy" size={13} />{t('sw.button')}</button>
        </div>
      </details>
    </div>
  );
  return (
    <div className="sweep stack-s">
      <div className="row" style={{ gap: 6 }}>
        <select value={vary} onChange={(e) => setVary(e.target.value)}>
          <option value="year">{t('sw.year')}</option>
          {numeric.map((v) => <option key={v} value={v}>{v.slice(6)}</option>)}
        </select>
        <input value={vals} onChange={(e) => setVals(e.target.value)} placeholder="2016-2024 · 1,2,5" style={{ width: 130 }} />
        <button className="btn sm pri" disabled={!parse().length} onClick={() => { setOpen(false); onSweep(vary, parse()); }}>{t('sw.go', { n: parse().length })}</button>
        <button className="iconbtn sm" onClick={() => setOpen(false)} aria-label={t('common.close')}><Icon name="x" size={14} /></button>
      </div>
    </div>
  );
}

export function SubTasks({ subs, current, busy, onOpen, onRunAll }: { subs: SubTask[]; current?: string; busy: boolean; onOpen: (i: number) => void; onRunAll: () => void }) {
  const { t } = useI18n();
  const ready = subs.filter((x) => x.planResult?.report?.ok).length;
  return (
    <div className="sect stack-s subtasks">
      <span className="lbl">{t('wb.subtasks', { n: subs.length })}</span>
      {subs.map((x, i) => (
        <button key={i} className={`subtask ${x.task.id === current ? 'on' : ''}`} onClick={() => onOpen(i)}>
          <span className={`dot ${x.run ? (x.run.status === 'succeeded' ? 'ok' : 'bad') : x.planResult?.report?.ok ? 'ok' : 'warn'}`} />
          <span className="grow">{i + 1}. {x.label}</span>
          <span className="xs muted">{x.run ? t(`ac.status.${x.run.status}`) : x.planResult?.report?.ok ? t('wb.subReady') : t('wb.subNeeds')}</span>
        </button>
      ))}
      <button className="btn sm pri" style={{ alignSelf: 'flex-start' }} disabled={busy || !ready} onClick={onRunAll}><Icon name="play" size={13} />{t('wb.runAll', { n: ready })}</button>
    </div>
  );
}

export interface GoalChoice { id: string; label: { en: string; 'zh-CN': string }; indicator: boolean; composite?: boolean; open?: boolean }

/** The TaskSpec field by field, with where each value came from; the goal, time and area can be changed here. */
export function TaskFields({ task, busy, concept, goals, onGoal, onPatch, onUseMap }: { task: TaskSpec; busy: string | null; concept: (id?: string | null) => string; goals: GoalChoice[]; onGoal: (id: string) => void; onPatch: (p: Partial<TaskSpec>) => void; onUseMap: () => void }) {
  const { t, pick } = useI18n();
  const [changing, setChanging] = useState(false);
  return (
    <div>
      {TASK_FIELDS.map((f) => {
        const fld = task[f];
        return (
          <div key={f} className={`spec-row ${fld.status === 'missing' && fld.blocking ? 'missing' : ''}`}>
            <strong>{t(`field.${f}`)}</strong>
            <div className="stack-s" style={{ gap: 4 }}>
              <FieldValue name={f} task={task} concept={concept} />
              {fld.note && <span className="xs muted">{pick(fld.note).text}</span>}
              {f === 'goal' && goals.length > 0 && (task.goal.value === null || changing
                ? (
                  <select value="" disabled={!!busy} onChange={(e) => { if (e.target.value) { setChanging(false); onGoal(e.target.value); } }} aria-label={t('wb.goalPick')}>
                    <option value="">{t('wb.goalChoose')}</option>
                    <optgroup label={t('wb.goalGroup.global')}>{goals.filter((g) => g.indicator).map((g) => <option key={g.id} value={g.id}>{pick(g.label).text}</option>)}</optgroup>
                    <optgroup label={t('wb.goalGroup.studies')}>{goals.filter((g) => !g.indicator).map((g) => <option key={g.id} value={g.id}>{pick(g.label).text}</option>)}</optgroup>
                  </select>
                )
                : <button type="button" className="linkbtn xs" style={{ alignSelf: 'flex-start' }} onClick={() => setChanging(true)}>{t('wb.goalChange')}</button>)}
              {f === 'time' && fld.status === 'missing' && <TimeEditor onSet={(start, end) => onPatch({ time: { value: { start, end }, status: 'explicit', source: 'user', blocking: false } })} />}
              {f === 'area' && task.goal.value !== 'enso.crop_risk' && <button type="button" className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={onUseMap}>{t('wb.useMapArea')}</button>}
            </div>
            <StatusTag status={fld.status} />
          </div>
        );
      })}
    </div>
  );
}

export function FieldValue({ name, task, concept }: { name: (typeof TASK_FIELDS)[number]; task: TaskSpec; concept: (id?: string | null) => string }) {
  const { t } = useI18n();
  const v = task[name].value as any;
  if (v === null || v === undefined) return <span className="muted">—</span>;
  switch (name) {
    case 'goal': return <span>{concept(v)} <span className="mono xs muted">{v}</span></span>;
    case 'area': return <span>{v.name ?? ''} {v.bbox && <span className="mono xs muted">[{v.bbox.map((x: number) => x.toFixed(2)).join(', ')}]</span>}</span>;
    case 'time': return <span className="mono">{v.start ?? '…'} → {v.end ?? '…'}</span>;
    case 'outputs': return <span>{(v as any[]).map((o) => `${concept(o.semantic)}${o.groupBy ? ' × ' + concept(o.groupBy) : ''}`).join(' · ')}</span>;
    case 'data': return <span>{Object.keys(v).length ? Object.entries(v).map(([k, c]) => `${k}: ${c}`).join(', ') : <span className="muted">{t('common.none')}</span>}</span>;
    case 'params': return <span className="mono">{Object.keys(v).length ? Object.entries(v).map(([k, x]) => `${k}=${x}`).join(', ') : '—'}</span>;
  }
}

export function TimeEditor({ onSet }: { onSet: (start: string, end: string) => void }) {
  const { t } = useI18n();
  const [a, setA] = useState('2026-07-10');
  const [b, setB] = useState('2026-07-17');
  return (
    <div className="row" style={{ gap: 6 }}>
      <input type="date" aria-label="start" value={a} onChange={(e) => setA(e.target.value)} style={{ width: 140 }} />
      <span>→</span>
      <input type="date" aria-label="end" value={b} onChange={(e) => setB(e.target.value)} style={{ width: 140 }} />
      <button type="button" className="btn sm pri" onClick={() => onSet(a, b)}>{t('wb.setTime')}</button>
    </div>
  );
}

/** How the plan was made: by which planner, after how many attempts, with what it had to assume. */
export function PlanInfo({ r }: { r: PlanResult }) {
  const { t } = useI18n();
  const plan = r.plan;
  const report = r.report;
  const workflow = r.attempts.find((a) => a.note?.startsWith('workflow '))?.note?.slice(9);
  const casePackage = r.attempts.find((a) => a.note?.startsWith('case package '))?.note?.slice(13);
  const caseMessage = (r as PlanResult & { caseMessage?: string }).caseMessage;
  return (
    <section className="stack-s">
      <span className="lbl">{t('wb.planning')}</span>
      <div className="row" style={{ gap: 6 }}>
        <span className="tag info">{workflow ? t('wb.planner.workflow') : casePackage || r.planner === 'case' ? t('wb.planner.casePackage') : r.planner === 'llm' ? t('wb.planner.llm', { model: r.attempts.find((a) => a.note)?.note ?? 'LLM' }) : r.planner === 'manual' ? t('wb.planner.manual') : t('wb.planner.template')}</span>
        {report && <span className={`tag ${report.ok ? 'ok' : 'bad'}`}>{report.ok ? t('wb.valid') : t('wb.invalid')}</span>}
      </div>
      {workflow && <a className="mono xs" href={href('card', workflow)}>{workflow}</a>}
      {casePackage && <a className="mono xs" href={href('story', casePackage)}>{casePackage}</a>}
      {r.notice && <div className="notice warn small">{t(`wb.llmNotice.${r.notice}`) === `wb.llmNotice.${r.notice}` ? t('wb.llmNotice.llm_error', { code: r.notice }) : t(`wb.llmNotice.${r.notice}`)}</div>}
      {caseMessage && <div className="notice bad small">{caseMessage}</div>}
      {r.status === 'needs_input' && <div className="notice warn small"><b>{t('wb.questions')}</b> {r.questions.join(' ')}</div>}
      {r.attempts.length > 0 && !workflow && !casePackage && (
        <ol className="row" style={{ listStyle: 'none', margin: 0, padding: 0, gap: 4 }} aria-label={t('wb.attempts')}>
          {r.attempts.map((a) => (
            <li key={a.n} className={`tag ${a.report?.ok ? 'ok' : 'warn'}`}>
              {t('wb.attempt', { n: a.n })} · {a.origin} · {a.report?.ok ? t('wb.attemptOk') : t('wb.attemptFail', { n: a.report?.issues.filter((i) => i.severity !== 'info').length ?? 0 })}
              {a.repaired.length > 0 && ` · ${t('wb.repaired', { list: a.repaired.join(', ') })}`}
            </li>
          ))}
        </ol>
      )}
      {report && report.issues.some((i) => !i.stepId) && <IssueList issues={report.issues.filter((i) => !i.stepId)} />}
      {plan && plan.assumptions.length > 0 && <div className="xs"><b>{t('wb.assumptions')}</b><ul style={{ margin: '2px 0 0', paddingLeft: 18 }}>{plan.assumptions.map((a, i) => <li key={i}>{a}</li>)}</ul></div>}
      {r.readiness && <Readiness r={r.readiness} compact />}
    </section>
  );
}
