/** Runs in the conversation: the result card with its acceptance, the runs list, job progress. */
import { useEffect, useState } from 'react';
import type { FailureClass, Run, TaskSpec } from '../../../../shared/schema/index.ts';
import { useI18n } from '../../i18n/index.ts';
import { api } from '../../lib/api.ts';
import { type JobView } from '../../lib/store.ts';
import { href } from '../../lib/router.ts';
import { Spinner } from '../../components/bits.tsx';
import { Icon } from '../../components/Icon.tsx';
import { relTime } from './Sessions.tsx';

/**
 * Values to show as percentages: all within 0–1 and without a unit of measure. A 0–1 score is not a share, and neither
 * is a mean flood depth of 0.16 m.
 */
export const isShare = (unit: string, values: number[]) => values.length > 0 && values.every((v) => v >= 0 && v <= 1) && /^\s*(share|ratio|fraction|proportion)?\s*$/i.test(unit);

/**
 * The result, summarised in the conversation: status, checks, the top zones, and its acceptance (criteria from the
 * TaskSpec, accept, or reject with a reason). The full evidence chain stays one link away.
 */
export function ResultCard({ run, task, shown, onDetails, onReviewed }: { run: Run; task: TaskSpec | null; shown: boolean; onDetails: () => void; onReviewed: () => void }) {
  const { t, num, lang } = useI18n();
  const checks = run.evidence.flatMap((e) => e.checks).filter((c) => !c.name.startsWith('warning:'));
  const warnings = run.evidence.flatMap((e) => e.checks).filter((c) => c.name.startsWith('warning:') && c.detail && !/every zone|≥ 80%|at least 4/.test(c.detail));
  // A fallback that was not needed is not a problem; a step a fallback replaced is reported as a substitution.
  const failed = run.evidence.find((e) => e.status === 'failed' && !e.replacedBy) ?? run.evidence.find((e) => e.status === 'skipped' && !e.standby);
  const replaced = run.evidence.find((e) => e.replacedBy);
  const zoneFeats = [...run.evidence].reverse().flatMap((e) => Object.values(e.outputs)).map((o) => (o.geojson as { features?: { properties?: Record<string, any> }[] } | undefined)?.features ?? []).find((f) => f.some((x) => typeof x.properties?.value === 'number')) ?? [];
  const zones = zoneFeats.filter((f) => typeof f.properties?.value === 'number').map((f) => ({ name: String((lang.startsWith('zh') ? f.properties!.name_zh : undefined) ?? f.properties!.name_en ?? f.properties!.name ?? f.properties!.region ?? f.properties!.id ?? '—'), value: f.properties!.value as number })).sort((a, b) => b.value - a.value);
  const raster = run.evidence.flatMap((e) => (e.status === 'ok' ? Object.values(e.outputs) : [])).filter((o) => o.raster).at(-1)?.summary
    ?? run.evidence.find((e) => e.status === 'ok' && e.cardId === 'gc:operator/feature-map')?.outputs.features?.summary;
  const unit = String((zoneFeats[0]?.properties as Record<string, unknown> | undefined)?.unit ?? '');
  // A 0–1 score is not a share: never show it as a percentage.
  const ratio = isShare(unit, zones.map((z) => z.value));
  const fmt = (v: number) => (ratio ? num(v, { style: 'percent', maximumFractionDigits: 1 }) : num(v, { maximumFractionDigits: Math.abs(v) < 10 ? 2 : 0 }));
  const accepted = task ? task.acceptance.filter((c) => run.acceptance[c.id]).length : 0;
  return (
    <div className="card pad stack-s resc">
      <div className="row between">
        <span className="row" style={{ gap: 6 }}><Icon name="runs" size={14} /><b className="small">{t('wb.results')}</b><span className={`tag ${run.status === 'succeeded' || run.status === 'accepted' ? 'ok' : 'bad'}`}>{t(`ac.status.${run.status}`)}</span></span>
        <span className="xs muted">{t('wb.k.checks')} {checks.filter((c) => c.ok).length}/{checks.length}{task?.acceptance.length ? ` · ${t('ac.criteria')} ${accepted}/${task.acceptance.length}` : ''}</span>
      </div>
      {failed && <div className="notice bad small">{failed.stepId}: {failed.error}</div>}
      {replaced && <div className="notice warn small">{t('rn.replacedNote', { step: replaced.stepId, use: replaced.replacedBy!, error: replaced.error ?? '' })}</div>}
      {zones.length > 0 && (
        <div className="zones">
          {zones.slice(0, 3).map((z, i) => <div key={i} className="zone"><span>{z.name}</span><b>{fmt(z.value)}{!ratio && unit ? <span className="xs muted"> {unit}</span> : null}</b></div>)}
          {zones.length > 3 && <span className="xs muted">{t('wb.moreZones', { n: zones.length - 3 })}</span>}
        </div>
      )}
      {!zones.length && raster && !shown && <span className="small">{raster}</span>}
      {warnings.length > 0 && <button className="linkbtn xs" onClick={onDetails}>{t('wb.cautions', { n: warnings.length })}</button>}
      {run.status === 'succeeded' && <Acceptance key={run.id} run={run} task={task} onDone={onReviewed} />}
      {run.status === 'rejected' && run.failure && <span className="xs muted">{t('wb.rejectedAs', { why: t(`fail.${run.failure}`) })}</span>}
      <div className="row" style={{ gap: 12 }}>
        {!shown && <button className="linkbtn xs" onClick={onDetails}>{t('wb.showResults')} →</button>}
        <a className="linkbtn xs" href={href('runs', run.id)}>{t('wb.evidence')} →</a>
      </div>
    </div>
  );
}

export const FAILURES: FailureClass[] = ['intent_unclear', 'missing_resource', 'contract_incompatible', 'execution_failed', 'result_unacceptable'];

/** Accept the result against the TaskSpec's criteria, or reject it with what went wrong. */
export function Acceptance({ run, task, onDone }: { run: Run; task: TaskSpec | null; onDone: () => void }) {
  const { t, pick } = useI18n();
  const crit = task?.acceptance ?? [];
  const [ticked, setTicked] = useState<Record<string, boolean>>(run.acceptance);
  const [rejecting, setRejecting] = useState(false);
  const [failure, setFailure] = useState<FailureClass | null>(null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const all = crit.every((c) => ticked[c.id]);
  async function review(decision: 'accept' | 'reject') {
    setBusy(true); setErr('');
    try { await api(`/runs/${run.id}/review`, { decision, criteria: ticked, failure: failure ?? undefined }); onDone(); }
    catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  }
  return (
    <div className="accept stack-s">
      <div className="row between">
        <span className="lbl">{t('wb.acceptance')}{crit.length > 0 && <span className="muted"> · {crit.filter((c) => ticked[c.id]).length}/{crit.length}</span>}</span>
        {crit.length > 1 && !rejecting && <button type="button" className="linkbtn xs" onClick={() => setTicked(Object.fromEntries(crit.map((c) => [c.id, !all])))}>{t(all ? 'wb.untickAll' : 'wb.tickAllDo')}</button>}
      </div>
      {!rejecting && crit.map((c) => (
        <label key={c.id} className={`accept-c xs ${ticked[c.id] ? 'on' : ''}`}>
          <input type="checkbox" checked={!!ticked[c.id]} onChange={(e) => setTicked({ ...ticked, [c.id]: e.target.checked })} />
          <span>{pick(c.text).text}</span>
        </label>
      ))}
      {rejecting && (
        <div className="stack-s">
          <span className="xs muted">{t('ac.classify')}</span>
          <div className="row" role="radiogroup" aria-label={t('ac.classify')} style={{ gap: 4 }}>
            {FAILURES.map((f) => <button key={f} type="button" role="radio" aria-checked={failure === f} className="chip xs" aria-pressed={failure === f} onClick={() => setFailure(failure === f ? null : f)}>{t(`fail.${f}`)}</button>)}
          </div>
        </div>
      )}
      <div className="card-foot">
        {!rejecting && !all && <span className="xs muted">{t('wb.tickAll')}</span>}
        <span className="grow" />
        {!rejecting ? <>
          <button className="btn danger" disabled={busy} onClick={() => setRejecting(true)}><Icon name="x" size={13} />{t('wb.reject')}</button>
          <button className="btn good" disabled={busy || !all} onClick={() => review('accept')}>{busy ? <Spinner /> : <Icon name="check" size={13} />}{t('wb.accept')}</button>
        </> : <>
          <button className="btn ghost" onClick={() => { setRejecting(false); setFailure(null); }}>{t('common.cancel')}</button>
          <button className="btn danger solid" disabled={busy || !failure} onClick={() => review('reject')}>{busy ? <Spinner /> : null}{t('wb.rejectAs')}</button>
        </>}
      </div>
      {err && <span className="xs bad-t">{err}</span>}
    </div>
  );
}

export type RunRow = Run & { task: TaskSpec | null; by?: string };

/** Runs and their acceptance, over the chat: this conversation's or the whole project's; one opens in the workbench. */
export function RunsRail({ sessionId, current, onHide, onOpen }: { sessionId?: string; current?: string; onHide: () => void; onOpen: (id: string) => void }) {
  const { t } = useI18n();
  const [scope, setScope] = useState<'session' | 'all'>(sessionId ? 'session' : 'all');
  const [list, setList] = useState<RunRow[] | null>(null);
  useEffect(() => {
    setList(null);
    api<{ runs: RunRow[] }>(`/runs${scope === 'session' && sessionId ? `?session=${encodeURIComponent(sessionId)}` : ''}`).then((r) => setList(r.runs), () => setList([]));
  }, [scope, sessionId]);
  const waiting = (list ?? []).filter((r) => r.status === 'succeeded');
  const rest = (list ?? []).filter((r) => r.status !== 'succeeded');
  const row = (r: RunRow) => (
    <button key={r.id} className={`sess-open runrow ${r.id === current ? 'on' : ''}`} onClick={() => onOpen(r.id)} title={r.id}>
      <span className="sess-t">{r.label ? `${r.label} · ` : ''}{r.task?.utterance ?? r.id}</span>
      <span className="row xs muted" style={{ gap: 6 }}>
        <span className={`tag xs ${r.status === 'succeeded' ? 'warn' : r.status === 'accepted' ? 'ok' : r.status === 'cancelled' ? '' : 'bad'}`}>{r.status === 'succeeded' ? t('wb.toAcceptTag') : t(`ac.status.${r.status}`)}</span>
        {relTime(r.createdAt, t)}{r.by ? ` · ${r.by}` : ''}
      </span>
    </button>
  );
  return (
    <>
      <div className="pane-h">
        <span className="lbl"><Icon name="check" size={14} />{t('nav.runs')}</span>
        <span className="grow" />
        <button className="iconbtn sm" onClick={onHide} aria-label={t('wb.hidePane')} title={t('wb.hidePane')}><Icon name="collapse" size={15} /></button>
      </div>
      <div className="sect" style={{ paddingBottom: 8 }}>
        <div className="seg" role="tablist">
          <button role="tab" aria-selected={scope === 'session'} disabled={!sessionId} onClick={() => setScope('session')}>{t('wb.runsSession')}</button>
          <button role="tab" aria-selected={scope === 'all'} onClick={() => setScope('all')}>{t('wb.runsProject')}</button>
        </div>
      </div>
      <div className="scroll sesslist">
        {!list && <p className="xs muted" style={{ padding: '8px 14px' }}><Spinner /> {t('common.loading')}</p>}
        {list && !list.length && <p className="xs muted" style={{ padding: '8px 14px' }}>{t('ac.noRuns')}</p>}
        {waiting.length > 0 && <div className="stack-s" style={{ gap: 2 }}><span className="lbl" style={{ padding: '8px 14px 2px' }}>{t('wb.toAccept', { n: waiting.length })}</span>{waiting.map(row)}</div>}
        {rest.length > 0 && <div className="stack-s" style={{ gap: 2 }}><span className="lbl" style={{ padding: '8px 14px 2px' }}>{t('wb.runsDone')}</span>{rest.map(row)}</div>}
      </div>
      <div className="sect xs"><a href={href('runs')}>{t('wb.allEvidence')} →</a></div>
    </>
  );
}

export function JobBadge({ job, onCancel }: { job: JobView; onCancel: () => void }) {
  const { t } = useI18n();
  if (job.status !== 'running' && job.status !== 'queued') return null;
  const done = job.items.reduce((a, i) => a + i.done, 0), total = job.items.reduce((a, i) => a + i.steps, 0);
  return (
    <span className="jobbadge">
      <Spinner />{t('job.badge', { done, total })}{job.items.length > 1 && ` · ${job.items.filter((i) => i.status).length}/${job.items.length}`}
      <button className="linkbtn xs" onClick={onCancel}>{t('job.cancel')}</button>
    </span>
  );
}

/** A job that stopped early: what finished, and resuming the rest (finished steps are reused). */
export function StoppedJob({ job, onResume, onDismiss }: { job: JobView; onResume: () => void; onDismiss: () => void }) {
  const { t } = useI18n();
  const ok = job.items.filter((i) => i.status === 'succeeded').length;
  const steps = job.items.reduce((a, i) => a + i.done, 0), total = job.items.reduce((a, i) => a + i.steps, 0);
  return (
    <div className="sect stack-s">
      <div className="row between"><span className="lbl">{t(job.status === 'interrupted' ? 'job.stopped.interrupted' : 'job.stopped.partial')}</span><button className="iconbtn sm" onClick={onDismiss} aria-label={t('common.close')}><Icon name="x" size={14} /></button></div>
      <span className="small">{job.items.length > 1 ? t('job.stopped.items', { ok, n: job.items.length }) : t('job.stopped.steps', { done: steps, n: total })}</span>
      <div className="row between"><span className="xs muted">{t('job.stopped.hint')}</span><button className="btn sm pri" onClick={onResume}><Icon name="refresh" size={14} />{t('job.resume')}</button></div>
    </div>
  );
}

export function JobProgress({ job, onCancel }: { job: JobView; onCancel: () => void }) {
  const { t } = useI18n();
  return (
    <div className="sect stack-s">
      <div className="row between"><span className="lbl">{t(`job.kind.${job.kind}`)}</span><button className="btn sm ghost" onClick={onCancel}>{t('job.cancel')}</button></div>
      {job.items.map((it, i) => (
        <div key={i} className="stack-s" style={{ gap: 3 }}>
          <div className="row between small"><span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '70%' }}>{it.label || t('job.thisPlan')}</span><span className="mono xs muted">{it.status && it.status !== 'running' ? t(`ac.status.${it.status}`) : `${it.done}/${it.steps}`}{it.cached > 0 && ` · ${t('job.cached', { n: it.cached })}`}</span></div>
          <div className="bar"><i style={{ width: `${Math.round((100 * it.done) / Math.max(1, it.steps))}%` }} /></div>
          {(it.status === 'running' || !it.status) && (it.running?.length || it.current) && <span className="xs muted">{t('job.now', { step: (it.running?.length ? it.running : [it.current]).map((id) => (id && it.waiting?.[id] ? t('job.onNode', { step: id, node: it.waiting[id].node, t: it.waiting[id].s >= 90 ? `${Math.round(it.waiting[id].s / 60)} min` : `${it.waiting[id].s} s` }) : id)).join(' · ') })}</span>}
        </div>
      ))}
      <span className="xs muted">{t('job.hint')}</span>
    </div>
  );
}

/** One finished result of the session, as the switcher lists it. */
export interface SessionResult { id: string; status: string; createdAt: string; label?: string; question: string }

/**
 * A session that went several rounds holds several results. This switches the one on screen (map, results pane and
 * report follow it): back, forward, or pick from the list.
 */
export function ResultSwitch({ results, current, onOpen, compact }: { results: SessionResult[]; current?: string; onOpen: (id: string) => void; compact?: boolean }) {
  const { t } = useI18n();
  if (results.length < 2) return null;
  const i = results.findIndex((r) => r.id === current);
  const name = (r: SessionResult, n: number) => `${n + 1}. ${r.label ? `${r.label} · ` : ''}${r.question}`;
  return (
    <span className={`res-switch ${compact ? 'compact' : ''}`} role="group" aria-label={t('wb.resSwitch')}>
      <button className="iconbtn sm" disabled={i <= 0} onClick={() => onOpen(results[i - 1].id)} title={t('wb.resPrev')} aria-label={t('wb.resPrev')}><Icon name="left" size={13} /></button>
      <select value={i >= 0 ? results[i].id : ''} onChange={(e) => onOpen(e.target.value)} aria-label={t('wb.resSwitch')} title={i >= 0 ? name(results[i], i) : undefined}>
        {i < 0 && <option value="">{t('wb.resPick', { n: results.length })}</option>}
        {results.map((r, n) => <option key={r.id} value={r.id}>{compact ? t('wb.resN', { i: n + 1, n: results.length }) : name(r, n)}</option>)}
      </select>
      <button className="iconbtn sm" disabled={i < 0 || i >= results.length - 1} onClick={() => onOpen(results[i + 1].id)} title={t('wb.resNext')} aria-label={t('wb.resNext')}><Icon name="right" size={13} /></button>
    </span>
  );
}

/** A new question in a session that already has a result: each task gets its own session, unless the user keeps it here. */
export function NewTaskPrompt({ question, onNew, onKeep, busy }: { question: string; onNew: () => void; onKeep: () => void; busy: boolean }) {
  const { t } = useI18n();
  return (
    <div className="card guide" role="status">
      <div className="row" style={{ gap: 8 }}><Icon name="tasks" size={15} /><b>{t('wb.fork.title')}</b></div>
      <p className="small muted">{t('wb.fork.text', { q: question.length > 80 ? `${question.slice(0, 80)}…` : question })}</p>
      <div className="row" style={{ gap: 8 }}>
        <button className="btn sm pri" disabled={busy} onClick={onNew}><Icon name="plus" size={13} />{t('wb.fork.new')}</button>
        <button className="btn sm ghost" disabled={busy} onClick={onKeep}>{t('wb.fork.keep')}</button>
      </div>
    </div>
  );
}

/** A task that has outgrown one chat: say why, and offer to make it project work (a team task, split into parts). */
export function WorkGuide({ scope, canMake, busy, onMake, onDismiss }: { scope: NonNullable<TaskSpec['scope']>; canMake: boolean; busy: boolean; onMake: () => void; onDismiss: () => void }) {
  const { t, lang } = useI18n();
  const zh = lang.startsWith('zh');
  const cut = scope.split?.by === 'place' ? t('wb.work.byPlace', { n: scope.split.values.length }) : scope.split?.by === 'year' ? t('wb.work.byYear', { v: scope.split.values.join(', ') }) : '';
  return (
    <div className="card guide work" role="status">
      <div className="row" style={{ gap: 8 }}><Icon name="team" size={15} /><b>{t('wb.work.title')}</b></div>
      <ul className="small">{scope.reasons.map((r, i) => <li key={i}>{(zh ? r['zh-CN'] : undefined) ?? r.en}</li>)}</ul>
      <p className="small muted">{t('wb.work.text')}{cut ? ` ${cut}` : ''}</p>
      <div className="row" style={{ gap: 8 }}>
        <button className="btn sm pri" disabled={busy || !canMake} onClick={onMake} title={canMake ? undefined : t('wb.work.needPlan')}><Icon name="right" size={13} />{t('wb.work.make')}</button>
        <button className="btn sm ghost" onClick={onDismiss}>{t('wb.work.keep')}</button>
      </div>
    </div>
  );
}

export interface MoveNeed { step: string; cardId: string; name: Record<string, string>; from: string; to: string; toName: string; policy: 'open' | 'ask' | 'stay'; status: 'ask' | 'blocked'; kind: 'data' | 'result'; mine: boolean; ownerName?: string; why: string }
export interface MoveCheck { ok: boolean; needs: MoveNeed[]; steps: { step: string; node: string; planned: string; moved: boolean; kept: boolean }[] }
/** Does a check need a decision before the run starts? Data that must move; or a result its owner could bring back. */
export const moveDecision = (c: MoveCheck | null) => !!c && c.needs.some((n) => n.kind === 'data' || (n.status === 'ask' && n.mine));

/**
 * Before a run moves anything it may not: what would have to leave which node, and why the step cannot run where the
 * data is. Data that asks first is approved here by its owner (once, for this project, or always); data that stays is not.
 */
export function MovePrompt({ check, busy, onApprove, onRun, onCancel }: { check: MoveCheck; busy: boolean; onApprove: (scope: 'once' | 'project' | 'always', needs: MoveNeed[]) => void; onRun: () => void; onCancel: () => void }) {
  const { t, pick } = useI18n();
  const data = check.needs.filter((n) => n.kind === 'data');
  const list = data.length ? data : check.needs.filter((n) => n.status === 'ask' && n.mine);
  const blocked = data.filter((n) => n.status === 'blocked');
  const others = data.filter((n) => n.status === 'ask' && !n.mine);
  const can = !blocked.length && !others.length;
  return (
    <div className="card guide move" role="alertdialog" aria-label={t(data.length ? 'mv.title' : 'mv.resultTitle')}>
      <div className="row" style={{ gap: 8 }}><Icon name="reviews" size={15} /><b>{t(data.length ? 'mv.title' : 'mv.resultTitle')}</b></div>
      <ul className="small">{list.map((n, i) => (
        <li key={i}><b>{pick(n.name as never).text || n.cardId}</b> <span className="tag">{t(`ws.move.${n.policy}`)}</span><br /><span className="mono xs">{n.from} → {n.toName}</span> <span className="muted">· {n.why}</span></li>
      ))}</ul>
      <p className="small muted">{blocked.length ? t('mv.blocked') : others.length ? t('mv.notYours', { who: [...new Set(others.map((n) => n.ownerName ?? '?'))].join(', ') }) : data.length ? t('mv.ask') : t('mv.resultAsk')}</p>
      <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
        {can && <button className="btn sm pri" disabled={busy} onClick={() => onApprove('once', list)}>{t(data.length ? 'mv.once' : 'mv.bringOnce')}</button>}
        {can && data.length > 0 && <button className="btn sm" disabled={busy} onClick={() => onApprove('project', list)}>{t('mv.project')}</button>}
        {can && data.length > 0 && <button className="btn sm" disabled={busy} onClick={() => onApprove('always', list)}>{t('mv.always')}</button>}
        {!data.length && <button className="btn sm" disabled={busy} onClick={onRun}>{t('mv.keepThere')}</button>}
        <button className="btn sm ghost" onClick={onCancel}>{t('job.cancel')}</button>
      </div>
    </div>
  );
}
