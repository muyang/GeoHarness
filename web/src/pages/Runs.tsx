import { useEffect, useMemo, useState } from 'react';
import type { FailureClass, Plan, Run, TaskSpec } from '../../../shared/schema/index.ts';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { invalidateCards, layerBbox, mappedSteps, runLayers, useCards } from '../lib/data.ts';
import { href } from '../lib/router.ts';
import { MapView } from '../components/MapView.tsx';
import { Spinner } from '../components/bits.tsx';
import { StepOutputs, checkLabel } from '../components/Outputs.tsx';
import { Icon } from '../components/Icon.tsx';

const FAILURES: FailureClass[] = ['intent_unclear', 'missing_resource', 'contract_incompatible', 'execution_failed', 'result_unacceptable'];

type RunRow = Run & { task: TaskSpec | null; by?: string; session?: { id: string; title?: string } | null };

export function Runs({ id, session }: { id?: string; session?: string }) {
  const { t } = useI18n();
  const [list, setList] = useState<RunRow[] | null>(null);
  useEffect(() => { setList(null); api<{ runs: RunRow[] }>(`/runs${session ? `?session=${encodeURIComponent(session)}` : ''}`).then((r) => setList(r.runs)); }, [id, session]);
  const current = id ?? list?.[0]?.id;
  const title = session ? list?.find((r) => r.session?.title)?.session?.title : undefined;
  const link = (rid: string) => (session ? href('runs', 'session', session, rid) : href('runs', rid));

  return (
    <>
      <div className="head">
        <div><h1>{t('ac.title')}</h1><p>{t('ac.subtitle')}</p></div>
        <a className="btn" href={href('workbench')}>← {t('ac.back')}</a>
      </div>
      {session && (
        <div className="notice info row" style={{ justifyContent: 'space-between' }}>
          <span>{t('ss.historyOf', { name: title ?? session })}</span>
          <a href={href('runs')}>{t('ss.allRuns')}</a>
        </div>
      )}
      {list && list.length === 0 && <p className="muted">{t('ac.noRuns')} <a href={href('workbench')}>{t('nav.workbench')} →</a></p>}
      {list && list.length > 0 && (
        <details className="card pad runhist" open={!!session}>
          <summary className="small"><b>{t('ac.history')}</b> <span className="muted">· {t('ss.nRuns', { n: list.length })}</span></summary>
          <table className="tbl">
            <thead><tr><th>{t('ss.when')}</th><th>{t('ss.question')}</th><th>{t('ss.session')}</th><th>{t('ss.status')}</th><th>{t('ss.by')}</th></tr></thead>
            <tbody>{list.map((r) => (
              <tr key={r.id} className={r.id === current ? 'on' : ''}>
                <td className="xs mono"><a href={link(r.id)}>{r.createdAt.slice(0, 16).replace('T', ' ')}</a></td>
                <td className="small">{r.label ? <span className="tag">{r.label}</span> : null} {r.task?.utterance ?? '—'}</td>
                <td className="xs">{r.session ? <a href={href('runs', 'session', r.session.id)}>{r.session.title ?? r.session.id}</a> : <span className="muted">—</span>}</td>
                <td><span className={`tag ${r.status === 'succeeded' || r.status === 'accepted' ? 'ok' : r.status === 'cancelled' ? '' : 'bad'}`}>{t(`ac.status.${r.status}`)}</span></td>
                <td className="xs muted">{r.by ?? ''}</td>
              </tr>
            ))}</tbody>
          </table>
        </details>
      )}
      {current && <RunView key={current} id={current} />}
    </>
  );
}

function RunView({ id }: { id: string }) {
  const { t, pick, num, lang } = useI18n();
  const cards = useCards();
  const [data, setData] = useState<{ run: Run; task: TaskSpec | null; plan: Plan | null } | null>(null);
  const [crit, setCrit] = useState<Record<string, boolean>>({});
  const [failure, setFailure] = useState<FailureClass | null>(null);
  const [wfName, setWfName] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'bad'; text: string } | null>(null);

  const load = () => api<{ run: Run; task: TaskSpec | null; plan: Plan | null }>(`/runs/${id}`).then((d) => {
    setData(d);
    setCrit(d.run.acceptance);
    if (!wfName) setWfName(d.task?.goal.value === 'flood.exposure' ? 'Flood exposure estimate (SAR + gridded population)' : d.task?.goal.value === 'accessibility.transit_coverage' ? 'Walking access to bus stops by district' : 'Reusable workflow');
  }, (e) => setMsg({ kind: 'bad', text: e.message }));
  useEffect(() => { load(); }, [id]);

  const layers = useMemo(() => (data ? runLayers(data.run, cards, pick, data.plan) : []), [data, cards, lang]);
  // Dev-only: an empty map has two very different causes — no layer was built, or
  // a layer was built and never added. This says which, without guessing.
  useEffect(() => {
    // Console output is not always observable in a headless page; the handle is.
    if (import.meta.env.DEV) (window as unknown as { __ghLayers?: unknown }).__ghLayers = (layers as { id: string; style: string }[]).map((l) => `${l.id}:${l.style}`);
  }, [layers]);
  if (!data) return msg ? <div className="notice bad">{msg.text}</div> : <p className="muted">{t('common.loading')}</p>;
  const { run, task } = data;
  const result = [...layers].reverse().find((l) => l.style === 'choropleth');
  const features = (result?.geojson as { features?: { properties: Record<string, any> }[] } | undefined)?.features ?? [];
  const isRatio = features.length > 0 && features.every((f) => typeof f.properties.value === 'number' && f.properties.value >= 0 && f.properties.value <= 1);
  const note = run.evidence.find((e) => e.cardId === 'gc:skill/uncertainty-note')?.outputs.note?.summary;

  async function review(decision: 'accept' | 'reject') {
    setBusy(true);
    try {
      await api(`/runs/${id}/review`, { decision, criteria: crit, failure: failure ?? undefined });
      await load();
    } catch (e) { setMsg({ kind: 'bad', text: (e as Error).message }); } finally { setBusy(false); }
  }
  async function publish() {
    setBusy(true);
    try {
      const r = await api<{ card: { id: string } }>(`/runs/${id}/publish`, { name: wfName });
      invalidateCards();
      setMsg({ kind: 'ok', text: t('ac.published', { id: r.card.id }) });
      await load();
    } catch (e) { setMsg({ kind: 'bad', text: (e as Error).message }); } finally { setBusy(false); }
  }

  async function rerun() {
    setBusy(true);
    try { await api(`/runs/${id}/rerun`, {}); setMsg({ kind: 'ok', text: t('rn.rerunStarted') }); }
    catch (e) { setMsg({ kind: 'bad', text: (e as Error).message }); } finally { setBusy(false); }
  }
  async function manifest() {
    try {
      const m = await api(`/runs/${id}/manifest`);
      const url = URL.createObjectURL(new Blob([JSON.stringify(m, null, 2)], { type: 'application/json' }));
      const a = Object.assign(document.createElement('a'), { href: url, download: `${id}.manifest.json` });
      a.click(); URL.revokeObjectURL(url);
      if ((m as { drift?: string[] }).drift?.length) setMsg({ kind: 'bad', text: `${t('rn.drift')}: ${(m as { drift: string[] }).drift.join('; ')}` });
    } catch (e) { setMsg({ kind: 'bad', text: (e as Error).message }); }
  }

  const okSteps = run.evidence.filter((e) => e.status === 'ok').length;
  const reused = run.evidence.filter((e) => e.cachedFrom).length;
  return (
    <>
      <div className="row between">
        <div className="stack-s">
          <span className="small muted">{task?.utterance} · <span className="mono">{run.id}</span></span>
          <div className="row">
            <span className={`tag ${run.status === 'accepted' || run.status === 'succeeded' ? 'ok' : run.status === 'running' ? 'info' : 'bad'}`}>{t(`ac.status.${run.status}`)}</span>
            <span className="tag">{t('ac.summary', { ok: okSteps, n: data.plan?.steps.length ?? run.evidence.length })}</span>
            {run.evidence.some((e) => e.simulated) && <span className="tag warn">{t('common.simulated')}</span>}
            {run.failure && <span className="tag bad">{t(`fail.${run.failure}`)}</span>}
            {reused > 0 && <span className="tag info" title={run.evidence.filter((e) => e.cachedFrom).map((e) => `${e.stepId} ← ${e.cachedFrom}`).join('\n')}>{reused} {t('rn.cached')}</span>}
            {run.label && <span className="tag">{run.label}</span>}
            {run.rerunOf && <a className="tag" href={href('runs', run.rerunOf)}>↻ {run.rerunOf}</a>}
            {run.resumeOf && <span className="tag" title={t('rn.resumedHint')}>⏵ {t('rn.resumed')}</span>}
            {run.evidence.some((e) => (e.attempts ?? 1) > 1) && <span className="tag warn" title={run.evidence.filter((e) => (e.attempts ?? 1) > 1).map((e) => `${e.stepId}: ${e.attempts} ${t('rn.attempts')}`).join('\n')}>{t('rn.retried', { n: run.evidence.filter((e) => (e.attempts ?? 1) > 1).length })}</span>}
            {run.timing && <span className="tag" title={t('rn.timingHint', { path: run.timing.criticalPath.join(' → '), cp: secs(run.timing.criticalMs) })}>{t('rn.timing', { wall: secs(run.timing.wallMs), work: secs(run.timing.workMs) })}{run.timing.parallel > 1 ? ` · ${t('rn.parallel', { n: run.timing.parallel })}` : ''}</span>}
          </div>
        </div>
        <div className="row">
          <button className="btn ghost" onClick={manifest} title={t('rn.manifestHint')}><Icon name="download" size={14} />{t('rn.manifest')}</button>
          <button className="btn ghost" disabled={busy || run.status === 'running'} onClick={rerun} title={t('rn.rerunHint')}><Icon name="refresh" size={14} />{t('rn.rerun')}</button>
        </div>
        {run.status === 'succeeded' && (
          <div className="row">
            <button className="btn" disabled={busy || !failure} onClick={() => review('reject')}>{t('ac.reject')}</button>
            <button className="btn pri" disabled={busy || !task?.acceptance.every((c) => crit[c.id])} onClick={() => review('accept')}>{busy ? <Spinner /> : null}{t('ac.accept')}</button>
          </div>
        )}
      </div>
      {msg && <div className={`notice ${msg.kind}`} role="status">{msg.text}</div>}
      {run.evidence.some((e) => e.simulated) ? <div className="notice info">{t('ac.simulatedNote')}</div> : run.evidence.length > 0 && <div className="notice ok">{t('ac.real')}</div>}

      <div className="cols">
        <section className="card" style={{ flex: '3 1 520px', padding: '4px 20px 8px' }} aria-labelledby="ev-h">
          <div className="row between" style={{ padding: '14px 0 10px' }}><h2 id="ev-h">{t('ac.evidence')}</h2></div>
          {run.evidence.map((e, i) => {
            const c = cards.get(e.cardId);
            return (
              <div key={e.stepId} className="step">
                <span className={`n ${e.status === 'failed' && !e.replacedBy ? 'bad' : e.status === 'skipped' || e.replacedBy ? 'idle' : ''}`}>{i + 1}</span>
                <div className="stack-s" style={{ gap: 4 }}>
                  <div className="row between">
                    <span className="row" style={{ gap: 6 }}><a href={href('card', e.cardId)} style={{ fontWeight: 600, color: 'inherit' }}>{c ? pick(c.discoverable.name).text : e.cardId}</a>
                      {e.replacedBy && <span className="tag warn" title={t('rn.replacedHint')}>{t('rn.replacedBy', { step: e.replacedBy })}</span>}
                      {e.standby && <span className="tag" title={t('rn.standbyHint')}>{t('rn.standby')}</span>}</span>
                    <span className="mono xs muted">{e.cardId}@{e.version} · {t('ac.node', { node: e.nodeId })} · {Date.parse(e.finishedAt) - Date.parse(e.startedAt)} ms{run.timing?.criticalPath.includes(e.stepId) && run.timing.parallel > 1 ? ` · ${t('rn.onPath')}` : ''}</span>
                  </div>
                  <StepOutputs e={e} />
                  {e.error && <span className="small" style={{ color: e.standby || e.status === 'skipped' ? 'var(--muted)' : 'var(--bad)' }}>{e.error}</span>}
                  <div className="row" style={{ gap: 4 }}>
                    {e.checks.map((ck, k) => (
                      ck.name.startsWith('warning:')
                        ? <span key={k} className="tag warn" title={ck.detail}>{ck.name.slice(8)} · {t('wb.assumptions')}</span>
                        : <span key={k} className={`tag ${ck.ok ? 'ok' : 'bad'}`} title={ck.detail}>{checkLabel(t, ck.name)} {ck.ok ? '✓' : '✗'}</span>
                    ))}
                    <span className="tag mono">{e.cardId.split('/')[1]}@{e.version}</span>
                  </div>
                </div>
              </div>
            );
          })}
        </section>

        <aside className="stack" style={{ flex: '2 1 360px' }}>
          <section className="card" style={{ overflow: 'hidden' }}>
            <div style={{ padding: 6 }}><MapView layers={layers} bbox={(mappedSteps(run, data.plan) ? layerBbox(result) : undefined) ?? layers.map(layerBbox).find(Boolean) ?? task?.area.value?.bbox} height={300} /></div>
            {features.length > 0 && (
              <div className="pad stack-s">
                {!isRatio && <span className="tag warn" style={{ alignSelf: 'flex-start', whiteSpace: 'normal' }}>{t('ac.estimateBadge')}</span>}
                <table className="tbl">
                  <thead><tr><th>{t('ac.zone')}</th><th className="num">{t('ac.value')}</th></tr></thead>
                  <tbody>{features.map((f, i) => (
                    <tr key={i}><td>{lang.startsWith('zh') ? f.properties.name_zh ?? f.properties.name_en ?? f.properties.region : f.properties.name_en ?? f.properties.region ?? f.properties.id}</td>
                      <td className="num">{isRatio ? num(f.properties.value, { style: 'percent', maximumFractionDigits: 1 }) : num(f.properties.value)}</td></tr>
                  ))}</tbody>
                </table>
              </div>
            )}
          </section>
          {note && <section className="card pad stack-s"><h2>{t('ac.note')}</h2><p className="small">{note}</p></section>}

          {task && task.acceptance.length > 0 && (
            <section className="card pad stack-s">
              <h2>{t('ac.criteria')}</h2>
              {task.acceptance.map((c) => (
                <label key={c.id} className="row small" style={{ gap: 8, alignItems: 'flex-start', flexWrap: 'nowrap' }}>
                  
                  <input type="checkbox" checked={!!crit[c.id]} disabled={run.status !== 'succeeded'} onChange={(e) => setCrit({ ...crit, [c.id]: e.target.checked })} />
                  <span>{pick(c.text).text}{c.check && <span className="mono xs muted"> · {c.check}</span>}</span>
                </label>
              ))}
            </section>
          )}

          {run.status === 'succeeded' && (
            <section className="card pad stack-s">
              <h2>{t('ac.classify')}</h2>
              <div className="row" role="radiogroup">
                {FAILURES.map((f) => <button key={f} role="radio" aria-checked={failure === f} className="chip" aria-pressed={failure === f} onClick={() => setFailure(failure === f ? null : f)}>{t(`fail.${f}`)}</button>)}
              </div>
            </section>
          )}

          {run.status === 'accepted' && (
            <section className="card pad stack-s" style={{ borderColor: 'var(--accent)' }}>
              <h2>{t('ac.publish')}</h2>
              <p className="small" style={{ color: 'var(--ink-2)' }}>{t('ac.publishHint')}</p>
              {run.publishedWorkflow ? (
                <a href={href('card', run.publishedWorkflow)} className="mono">{run.publishedWorkflow} →</a>
              ) : (
                <>
                  <label className="fld"><span className="l">{t('ac.wfName')}</span><input type="text" value={wfName} onChange={(e) => setWfName(e.target.value)} /></label>
                  <button className="btn pri" style={{ alignSelf: 'flex-start' }} disabled={busy || !wfName.trim()} onClick={publish}>{t('ac.submitReview')}</button>
                </>
              )}
            </section>
          )}
        </aside>
      </div>
    </>
  );
}

/** 1234 → "1.2 s", 75000 → "1 min 15 s". */
function secs(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}
