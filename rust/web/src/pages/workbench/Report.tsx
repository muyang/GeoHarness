/** The Report card of the canvas: what a run's report holds. */
import { type ReactNode } from 'react';
import type { Run, TaskSpec } from '../../../../shared/schema/index.ts';
import { useI18n } from '../../i18n/index.ts';
import { useCards } from '../../lib/data.ts';
import { href } from '../../lib/router.ts';
import { Icon } from '../../components/Icon.tsx';
import type { Plan } from '../../../../shared/schema/index.ts';
import type { ReadinessView } from '../../lib/store.ts';
import { Readiness } from './Readiness.tsx';

/** The parts of a run's report the Report card shows (GET /api/runs/:id/report?format=json). */
export interface ReportView {
  question: string; area?: string; period?: string;
  results: { label: string; zones: number; figures?: { story: { title: string }[]; figures: { id: string; kind: string; title: string }[]; table: { rows: unknown[]; total: number } } }[];
  method: { name: string }[];
  citations: { n: number; cardId: string; name: string; provider: string; doi?: string }[];
  caveats: string[]; assumptions: string[]; review?: ReadinessView;
  /** The published case this run reproduced, when there is one. */
  case?: { kind?: string; id: string; title: string; packageId?: string; schemaVersion?: string };
}

/** What a report holds, counted: maps, charts, tables, text (story, caveats, assumptions), data sources, references. */
export function reportParts(r: ReportView) {
  const figs = r.results.flatMap((x) => x.figures?.figures ?? []);
  return {
    maps: figs.filter((f) => f.kind === 'map' || f.kind === 'maps').length,
    charts: figs.filter((f) => f.kind !== 'map' && f.kind !== 'maps').length,
    tables: r.results.filter((x) => (x.figures?.table.total ?? x.zones) > 0).length,
    texts: r.results.reduce((a, x) => a + (x.figures?.story.length ?? 0), 0) + r.caveats.length + r.assumptions.length,
    data: r.citations.filter((c) => c.cardId.startsWith('gc:data/')).length,
    refs: r.citations.length,
  };
}

export const COUNT_KEY = { maps: 'cv.rep.maps', charts: 'cv.rep.charts', tables: 'cv.rep.tables', texts: 'cv.rep.texts', data: 'cv.rep.dataN', refs: 'cv.rep.refs' } as const;

/** The Report card's face: what it will hold (from the plan), or what it holds (after the run). */
export function ReportNodeBody({ plan, run, rep }: { plan: Plan | null; run: Run | null; rep: ReportView | null }) {
  const { t, lang } = useI18n();
  if (run && !['succeeded', 'accepted', 'rejected'].includes(run.status)) return <div className="spec-body xs"><span className="bad-t">{t('cv.reportFailed')}</span></div>;
  if (rep) {
    const n = reportParts(rep);
    return (
      <div className="spec-body">
        <span className={`tag xs ${run!.status === 'rejected' ? 'bad' : run!.status === 'succeeded' ? 'warn' : 'ok'}`} style={{ alignSelf: 'flex-start' }}>{run!.status === 'succeeded' ? t('wb.toAcceptTag') : t(`ac.status.${run!.status}`)}</span>
        <div className="spec-counts">{(['maps', 'charts', 'tables', 'texts', 'data', 'refs'] as const).filter((k) => n[k]).map((k) => <span key={k}>{t(COUNT_KEY[k])} <b>{n[k]}</b></span>)}</div>
        <button type="button" className="btn xs" onPointerDown={(e) => e.stopPropagation()} onClick={() => window.open(`/api/runs/${run!.id}/report?format=html&lang=${lang}`, '_blank')}><Icon name="book" size={12} />{t('cv.openReport')}</button>
      </div>
    );
  }
  const data = new Set(plan?.steps.flatMap((s) => Object.values(s.inputs)).filter((r) => r.startsWith('card:')).map((r) => r.split('@')[0]) ?? []).size;
  return (
    <div className="spec-body xs">
      <span className="muted">{t('cv.reportPlanned')}</span>
      <div className="spec-counts"><span>{t('cv.rep.question')}</span><span>{t('cv.rep.dataN')} <b>{data}</b></span><span>{t('cv.rep.method')} <b>{plan?.steps.length ?? 0}</b></span><span>{t('cv.rep.results')}</span><span>{t('cv.rep.refs')}</span></div>
    </div>
  );
}

/** Selecting the Report card: its sections, what goes into each, and the report itself. */
export function ReportDetails({ task, plan, run, rep, concept, onResults }: { task: TaskSpec | null; plan: Plan | null; run: Run | null; rep: ReportView | null; concept: (id?: string | null) => string; onResults?: () => void }) {
  const { t, pick, lang } = useI18n();
  const cards = useCards();
  const name = (id: string) => pick(cards.get(id)?.discoverable.name).text || id;
  const data = [...new Set(plan?.steps.flatMap((s) => Object.values(s.inputs)).filter((r) => r.startsWith('card:')).map((r) => r.slice(5).split('@')[0]) ?? [])];
  const figs = rep?.results.flatMap((x) => x.figures?.figures ?? []) ?? [];
  const sect = (k: string, body: ReactNode) => <div className="rep-sect"><span className="lbl">{t(k)}</span>{body}</div>;
  return (
    <div className="stack-s">
      <p className="xs muted">{t(rep ? 'cv.reportHint' : 'cv.reportPlannedHint')}</p>
      {sect('cv.rep.question', <p className="small">{rep?.question ?? task?.utterance ?? '—'}{(rep?.area ?? task?.area.value?.name) ? <span className="muted"> · {rep?.area ?? task?.area.value?.name}</span> : null}</p>)}
      {rep?.case && <div className="xs"><span className="lbl">{t('cv.rep.case')}</span> <a href={href(rep.case.kind === 'package' ? 'story' : 'card', rep.case.id)}>{rep.case.title}</a>{rep.case.packageId && <span className="muted"> · {rep.case.packageId}</span>}</div>}
      {sect('cv.rep.data', <ul className="xs">{data.map((id) => <li key={id}>{name(id)}</li>)}</ul>)}
      {sect('cv.rep.method', <span className="xs">{t('cv.rep.methodN', { n: plan?.steps.length ?? 0 })}</span>)}
      {sect('cv.rep.results', rep
        ? <ul className="xs">{figs.map((f) => <li key={f.id}>{f.title}</li>)}{rep.results.filter((x) => (x.figures?.table.total ?? x.zones) > 0).map((x, i) => <li key={`tb${i}`}>{t('cv.rep.tableOf', { n: x.figures?.table.total ?? x.zones })}</li>)}</ul>
        : <ul className="xs">{(task?.outputs.value ?? []).map((o, i) => <li key={i}>{concept(o.semantic)}{o.groupBy ? ` × ${concept(o.groupBy)}` : ''}</li>)}</ul>)}
      {rep && (rep.caveats.length > 0 || rep.assumptions.length > 0) && sect('cv.rep.texts', <ul className="xs">{[...rep.assumptions, ...rep.caveats].slice(0, 6).map((x, i) => <li key={i}>{x}</li>)}</ul>)}
      {rep?.review && <Readiness r={rep.review} compact />}
      {sect('cv.rep.refs', rep
        ? <ol className="xs">{rep.citations.slice(0, 8).map((c) => <li key={c.n}>{c.name} — {c.provider}{c.doi ? ` · doi:${c.doi}` : ''}</li>)}{rep.citations.length > 8 && <li className="muted">{t('cv.rep.more', { n: rep.citations.length - 8 })}</li>}</ol>
        : <span className="xs muted">{t('cv.rep.refsPlanned')}</span>)}
      {run && rep && (
        <div className="row" style={{ gap: 6 }}>
          <button className="btn sm pri" onClick={() => window.open(`/api/runs/${run.id}/report?format=html&lang=${lang}`, '_blank')}><Icon name="book" size={13} />{t('cv.openReport')}</button>
          <a className="btn sm ghost" href={`/api/runs/${run.id}/report?format=md&lang=${lang}`} download><Icon name="download" size={13} />Markdown</a>
          {onResults && <button className="linkbtn xs" onClick={onResults}>{t('wb.showResults')} →</button>}
        </div>
      )}
    </div>
  );
}
