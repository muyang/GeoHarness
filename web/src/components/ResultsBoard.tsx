import { StepNotes } from './StepNotes.tsx';
import { asTable } from '../../../shared/table.ts';
import { Acceptance } from '../pages/workbench/Runs.tsx';
import { Fragment, useEffect, useMemo, useState, type ReactNode } from 'react';
import type { Evidence, Run, TaskSpec } from '../../../shared/schema/index.ts';
import { useI18n } from '../i18n/index.ts';
import type { Compare } from '../lib/store.ts';
import { useCards } from '../lib/data.ts';
import { href } from '../lib/router.ts';
import type { ResultModel, StoryPoint } from '../lib/results.ts';
import { Dumbbell, RankedBars, Scatter, Sparkline, TrendBand, type Linked } from './Charts.tsx';
import { DataTable, LineChart } from './DataViz.tsx';
import { StepOutputs, checkLabel } from './Outputs.tsx';
import { Icon } from './Icon.tsx';

export interface Formats { value: (v: number) => string; frame: (v: number) => string; axis: (v: number) => string }

/** Number formats for a result: shares as percentages, other values with as many digits as their size needs. */
export function useFormats(m: ResultModel | null): Formats {
  const { num } = useI18n();
  const plain = (v: number) => num(v, { maximumFractionDigits: Math.abs(v) >= 100 ? 0 : Math.abs(v) >= 10 ? 1 : 2 });
  const pct = (v: number) => num(v, { style: 'percent', maximumFractionDigits: 1 });
  return {
    value: (v) => (m?.ratio ? pct(v) : plain(v)),
    frame: (v) => (m?.frames?.percent ? pct(v) : plain(v)),
    axis: (v) => (m?.frames?.percent ? pct(v) : Math.abs(v) >= 10000 ? num(v, { notation: 'compact', maximumFractionDigits: 1 }) : plain(v)),
  };
}

/**
 * The result as a dashboard below the map, after Tableau's dashboards and stories: a story of a few points (each sets
 * the map and the views), the headline figures, charts chosen by what the result holds (ranking, change over time,
 * before → after, criteria, the steps' own charts), the uncertainty note, and every zone in a table. Every view is
 * linked to the map: pointing at a zone highlights it everywhere, a click selects it, and the period on the map's
 * time bar scopes the figures, the ranking and the table.
 */
export function ResultsBoard({ run, task, model, story, fmt, frame, onFrame, link, onClearSel, onStory, compare, lead, actions, onReviewed }: {
  run: Run; task: TaskSpec | null; model: ResultModel; story: StoryPoint[]; fmt: Formats;
  frame: number | null; onFrame: (i: number | null) => void;
  link: Linked; onClearSel: () => void; onStory: (p: StoryPoint) => void;
  compare: Compare | null; lead: ReactNode;
  /** Report, publish, share: what the result can become. */
  actions?: ReactNode;
  /** The result was accepted or rejected here (the one place a result is reviewed). */
  onReviewed?: () => void;
}) {
  const { t, num, pick } = useI18n();
  const cards = useCards();
  const [point, setPoint] = useState<number | null>(null);
  useEffect(() => setPoint(null), [run.id]);
  const m = model, f = m.frames;
  const timed = f !== null && frame !== null;
  /** The value shown for a zone: in the period on the map, else the result. */
  const shown = (id: string, v: number | null) => (timed ? f!.values.get(id)?.[frame!] ?? null : v);
  const fv = timed ? fmt.frame : fmt.value;
  const rows = useMemo(() => m.zones.map((z) => ({ id: z.id, name: z.name, value: shown(z.id, z.value) })), [m, frame]);
  const vals = rows.map((r) => r.value).filter((v): v is number => v !== null).sort((a, b) => a - b);
  const ranked = rows.filter((r) => r.value !== null).sort((a, b) => b.value! - a.value!);
  const checks = run.evidence.flatMap((e) => e.checks).filter((c) => !c.name.startsWith('warning:'));
  const warnings = run.evidence.flatMap((e) => e.checks).filter((c) => c.name.startsWith('warning:') && c.detail);
  // Rasters the run drew: a result in their own right (the whole result when the task asked for no zones).
  const drawn = run.evidence.filter((e) => e.status === 'ok').flatMap((e) => Object.entries(e.outputs).filter(([, o]) => o.raster).map(([port, o]) => ({
    key: `${e.stepId}.${port}`, step: e.stepId, made: e.cardId === 'gc:operator/raster-map', summary: o.summary, file: (o as { file?: string }).file,
    ramp: (o.style as { ramp?: { lo: number; hi: number; colors: string[]; unit?: string; name?: string } } | undefined)?.ramp })));
  const rasters = drawn.some((r) => r.made) ? drawn.filter((r) => r.made) : m.zones.length ? [] : drawn.slice(-1);
  // Features kept as features (the whole result when the task asked for no zones).
  const listed = run.evidence.filter((e) => e.status === 'ok' && e.cardId === 'gc:operator/feature-map')
    .map((e) => ({ e, o: Object.values(e.outputs)[0] as Evidence['outputs'][string] & { file?: string; table?: { columns: string[]; rows: unknown[][] } } })).filter((x) => x.o);
  const failed = run.evidence.find((e) => e.status === 'failed' && !e.replacedBy) ?? run.evidence.find((e) => e.status === 'skipped' && !e.standby);
  const replaced = run.evidence.find((e) => e.replacedBy);
  const ms = run.evidence.reduce((a, e) => a + (Date.parse(e.finishedAt) - Date.parse(e.startedAt)), 0);
  const ok = run.status === 'succeeded' || run.status === 'accepted';
  const at = timed ? ` · ${f!.labels[frame!]}` : '';
  const what = timed ? f!.label : m.label;
  const unit = timed ? f!.unit : m.unit;
  const go = (i: number) => { const p = story[i]; if (!p) return; setPoint(i); onStory(p); };
  const median = vals.length ? vals[Math.floor((vals.length - 1) / 2)] : null;
  const names = { median: t('rb.median'), band: t('rb.band') };
  const selLines = link.selected.slice(0, 4).map((id) => ({ id, name: m.zones.find((z) => z.id === id)?.name ?? id, values: f?.values.get(id) ?? [] }));
  if (link.hovered && !link.selected.includes(link.hovered) && f?.values.get(link.hovered)) selLines.push({ id: link.hovered, name: m.zones.find((z) => z.id === link.hovered)?.name ?? '', values: f.values.get(link.hovered)!, hovered: true } as never);

  return (
    <div className="rb">
      <div className="rb-bar">
        {lead}
        <span className="vsep" />
        <span className={`tag ${ok ? 'ok' : 'bad'}`}>{t(`ac.status.${run.status}`)}</span>
        <span className="xs muted ellip">{t('rb.ranIn', { s: ms < 1000 ? `${ms} ms` : `${num(ms / 1000, { maximumFractionDigits: 1 })} s`, n: run.evidence.length })}</span>
        <span className="grow" />
        {link.selected.length > 0 && <button className="btn sm ghost" onClick={onClearSel}>{t('rb.clearSel', { n: link.selected.length })}</button>}
        {actions}
        <a className="btn sm ghost" href={href('runs', run.id)}>{t('rb.openRun')} →</a>
      </div>
      <div className="rb-scroll">
        {story.length > 1 && (
          <nav className="story" aria-label={t('rb.story')}>
            <div className="story-nav">
              <span className="lbl">{t('rb.story')}</span>
              <button className="iconbtn sm" onClick={() => go(point === null ? 0 : Math.max(0, point - 1))} disabled={point === 0} aria-label={t('rb.storyPrev')}>‹</button>
              <ol>
                {story.map((p, i) => (
                  <li key={p.key}><button className={point === i ? 'on' : ''} aria-current={point === i ? 'step' : undefined} onClick={() => go(i)}><span className="n">{i + 1}</span>{t(`st.${p.key}`)}</button></li>
                ))}
              </ol>
              <button className="iconbtn sm" onClick={() => go(point === null ? 0 : Math.min(story.length - 1, point + 1))} disabled={point === story.length - 1} aria-label={t('rb.storyNext')}>›</button>
            </div>
            {point !== null && story[point] && <p className="story-cap" role="status">{t(`st.cap.${story[point].key}`, story[point].vars)}</p>}
          </nav>
        )}
        <StepNotes run={run} />
        {run.status === 'succeeded' && onReviewed && <div className="card pad"><Acceptance key={run.id} run={run} task={task} onDone={onReviewed} /></div>}
        {run.status === 'rejected' && run.failure && <span className="xs muted">{t('wb.rejectedAs', { why: t(`fail.${run.failure}`) })}</span>}

        {ranked.length > 0 && (
          <div className="tiles">
            <div className="tile"><span>{t('rb.k.zones')}</span><b>{num(ranked.length)}</b></div>
            {median !== null && <div className="tile"><span>{t('rb.k.median')}{at}</span><b>{fv(median)}</b>{unit && !m.ratio && <em>{unit}</em>}</div>}
            <div className="tile hit" onMouseEnter={() => link.onHover(ranked[0].id)} onMouseLeave={() => link.onHover(null)} onClick={() => link.onPick(ranked[0].id)}><span>{t('rb.k.high')}{at}</span><b>{fv(ranked[0].value!)}</b><em className="ellip">{ranked[0].name}</em></div>
            <div className="tile hit" onMouseEnter={() => link.onHover(ranked.at(-1)!.id)} onMouseLeave={() => link.onHover(null)} onClick={() => link.onPick(ranked.at(-1)!.id)}><span>{t('rb.k.low')}{at}</span><b>{fv(ranked.at(-1)!.value!)}</b><em className="ellip">{ranked.at(-1)!.name}</em></div>
            <div className={`tile ${checks.every((c) => c.ok) ? '' : 'bad'}`}><span>{t('rb.k.checks')}</span><b>{checks.filter((c) => c.ok).length}/{checks.length}</b>{task?.acceptance.length ? <em>{t('rb.criteriaMet', { n: task.acceptance.filter((c) => run.acceptance[c.id]).length, of: task.acceptance.length })}</em> : null}</div>
          </div>
        )}

        <div className="rb-grid">
          {ranked.length > 1 && (
            <Panel title={t('rb.ranking')} sub={[unit && unit.includes(what) ? '' : what, unit && !m.ratio ? unit : '', timed ? f!.labels[frame!] : ''].filter(Boolean).join(' · ')}>
              <RankedBars rows={rows} fmt={fv} link={link} />
              {ranked.length > 12 && <span className="xs muted">{t('rb.topOf', { n: 12, of: ranked.length })}</span>}
            </Panel>
          )}
          {f && f.kind !== 'change' && f.labels.length >= 3 && (
            <Panel title={t('rb.overTime')} sub={[f.label, f.unit].filter(Boolean).join(' · ')}>
              <TrendBand labels={f.labels} median={f.median} q1={f.q1} q3={f.q3} lines={selLines} frame={frame} onFrame={(i) => onFrame(i)} fmt={fmt.frame} fmtAxis={fmt.axis} names={names} />
              {!link.selected.length && <span className="xs muted">{t('rb.selectHint')}</span>}
            </Panel>
          )}
          {m.change && m.change.before.size > 0 && (
            <Panel title={t('rb.beforeAfter')} sub={[f?.label, `${m.change.from} → ${m.change.to}`].filter(Boolean).join(' · ')}>
              <Dumbbell from={m.change.from} to={m.change.to} fmt={fmt.axis} link={link}
                rows={[...m.zones].filter((z) => m.change!.before.has(z.id) && m.change!.after.has(z.id)).sort((a, b) => Math.abs(b.value ?? 0) - Math.abs(a.value ?? 0)).slice(0, 12).map((z) => ({ id: z.id, name: z.name, before: m.change!.before.get(z.id)!, after: m.change!.after.get(z.id)! }))} />
            </Panel>
          )}
          {m.criteria && (
            <Panel title={t('rb.criteria')} sub={`${m.criteria.labels[0]} · ${m.criteria.labels[1]}`}>
              <Scatter points={m.criteria.zones.map((z) => ({ id: z.id, name: z.name, x: z.c[0], y: z.c[1], chosen: z.selected }))} xLabel={m.criteria.labels[0]} yLabel={m.criteria.labels[1]} fmt={(v) => num(v, { maximumFractionDigits: Math.abs(v) >= 100 ? 0 : 2, notation: Math.abs(v) >= 10000 ? 'compact' : 'standard' })} names={{ chosen: t('rb.chosen'), other: t('rb.other') }} link={link} />
            </Panel>
          )}
          {m.charts.map((c) => (
            <Panel key={c.stepId} title={pick(cards.get(c.cardId)?.discoverable.name).text || c.cardId} sub={c.stepId}>
              <LineChart data={c.data} names={{ rerun: t('dv.rerun'), recorded: t('dv.recorded') }} />
            </Panel>
          ))}
          {listed.map(({ e, o }) => (
            <Panel key={e.stepId} title={t('rb.features')} sub={e.stepId}>
              <p className="small rb-note">{o.summary}</p>
              {(() => { const tb = asTable(o.table); return tb && tb.rows.length > 0 ? <DataTable columns={tb.columns} rows={tb.rows.slice(0, 50)} total={tb.rows.length} maxHeight={260} /> : null; })()}
              <span className="row small" style={{ gap: 12 }}>
                {o.file && <a href={o.file} download>{t('rb.geojson')}</a>}
                <span className="xs muted">{t('rb.featuresHint')}</span>
              </span>
            </Panel>
          ))}
          {rasters.map((r) => (
            <Panel key={r.key} title={t('rb.raster')} sub={[r.ramp?.name?.toUpperCase(), r.step].filter(Boolean).join(' · ')}>
              {r.ramp && (
                <div className="rb-ramp">
                  <span>{fmt.value(r.ramp.lo)}</span>
                  <i style={{ background: `linear-gradient(90deg, ${r.ramp.colors.join(', ')})` }} />
                  <span>{fmt.value(r.ramp.hi)}{r.ramp.unit && r.ramp.unit !== 'index' ? ` ${r.ramp.unit}` : ''}</span>
                </div>
              )}
              <p className="small rb-note">{r.summary}</p>
              <span className="row small" style={{ gap: 12 }}>
                {r.file && <a href={r.file} download>{t('rb.geotiff')}</a>}
                <span className="xs muted">{t('rb.rasterHint')}</span>
              </span>
            </Panel>
          ))}
          {(m.note || warnings.length > 0) && (
            <Panel title={t('rb.note')}>
              {m.note && <p className="small rb-note">{m.note}</p>}
              {warnings.length > 0 && <ul className="xs muted warnlist">{warnings.slice(0, 5).map((w, i) => <li key={i}>{w.detail}</li>)}</ul>}
            </Panel>
          )}
          {compare && (!f || f.kind !== 'sweep') && <Panel title={t('sw.compare', { n: compare.series.length })}><CompareRows c={compare} fmt={fmt.value} /></Panel>}
        </div>

        {m.zones.length > 0 && <ZoneTable model={m} frame={frame} fmt={fmt} link={link} />}
        {!m.zones.length && !m.charts.length && !rasters.length && !listed.length && <div className="empty"><Icon name="runs" size={24} />{t('rb.noZones')}</div>}

        <details className="rb-steps">
          <summary>{t('rb.steps')} <span className="muted">· {run.evidence.filter((e) => e.status === 'ok').length}/{run.evidence.length} · {[...new Set(run.evidence.map((e) => e.nodeId))].join(', ')}</span></summary>
          {run.evidence.map((e, i) => (
            <details key={e.stepId} className="step" style={{ display: 'block' }}>
              <summary className="row" style={{ cursor: 'pointer', flexWrap: 'nowrap' }}>
                <span className={`dot ${e.status === 'ok' && e.checks.every((c) => c.ok) ? 'ok' : e.status === 'skipped' || e.replacedBy ? '' : 'bad'}`} />
                <span className="small ellip" style={{ flex: 1, minWidth: 0 }}>{i + 1}. {pick(cards.get(e.cardId)?.discoverable.name).text || e.cardId}{e.replacedBy && <span className="muted"> · {t('rn.replacedBy', { step: e.replacedBy })}</span>}{e.standby && <span className="muted"> · {t('rn.standby')}</span>}</span>
                <span className="mono xs muted">{e.stepId} · {e.nodeId}</span>
              </summary>
              <div className="stack-s" style={{ padding: '8px 0 0 15px' }}>
                <StepOutputs e={e} charts={false} />
                <div className="row" style={{ gap: 4 }}>{e.checks.filter((c) => !['contract', 'availability', 'permission'].includes(c.name)).map((c, k) => <span key={k} className={`tag ${c.ok ? 'ok' : 'bad'}`} title={c.detail}>{checkLabel(t, c.name)}</span>)}</div>
                {e.error && <span className="small" style={{ color: e.status === 'skipped' ? 'var(--muted)' : 'var(--bad)' }}>{e.error}</span>}
              </div>
            </details>
          ))}
        </details>
      </div>
    </div>
  );
}

function Panel({ title, sub, children }: { title: string; sub?: string; children: ReactNode }) {
  return (
    <section className="panel">
      <header><h3>{title}</h3>{sub && <span className="xs muted ellip" title={sub}>{sub}</span>}</header>
      {children}
    </section>
  );
}

function CompareRows({ c, fmt }: { c: Compare; fmt: (v: number) => string }) {
  const { t } = useI18n();
  return (
    <div className="tblwrap" style={{ maxHeight: 260 }}>
      <table className="tbl">
        <thead><tr><th>{t('ac.zone')}</th>{c.series.map((s) => <th key={s.label} className="num">{s.label}</th>)}</tr></thead>
        <tbody>{c.zones.map((z) => <tr key={z}><td>{z}</td>{c.series.map((s) => <td key={s.label} className="num">{s.values[z] === undefined ? '—' : fmt(s.values[z])}</td>)}</tr>)}</tbody>
      </table>
    </div>
  );
}

type SortKey = 'name' | 'value' | 'frame' | 'before' | 'after' | `c${number}`;

/** Every zone: its result, its values over time (a sparkline, the period on the map), before and after, the criteria. */
function ZoneTable({ model: m, frame, fmt, link }: { model: ResultModel; frame: number | null; fmt: Formats; link: Linked }) {
  const { t } = useI18n();
  const [q, setQ] = useState('');
  const [sort, setSort] = useState<{ k: SortKey; desc: boolean }>({ k: 'value', desc: true });
  const f = m.frames;
  const crit = m.criteria ? new Map(m.criteria.zones.map((z) => [z.id, z.c])) : null;
  const ncrit = m.criteria?.labels.length ?? 0;
  const val = (z: ResultModel['zones'][number], k: SortKey): number | string | null => {
    if (k === 'name') return z.name;
    if (k === 'value') return z.value;
    if (k === 'frame') return f && frame !== null ? f.values.get(z.id)?.[frame] ?? null : null;
    if (k === 'before') return m.change?.before.get(z.id) ?? null;
    if (k === 'after') return m.change?.after.get(z.id) ?? null;
    return crit?.get(z.id)?.[Number(k.slice(1)) - 1] ?? null;
  };
  const list = m.zones.filter((z) => !q || z.name.toLowerCase().includes(q.toLowerCase())).sort((a, b) => {
    const x = val(a, sort.k), y = val(b, sort.k);
    if (x === null) return 1; if (y === null) return -1;
    const c = typeof x === 'string' ? x.localeCompare(String(y)) : x - (y as number);
    return sort.desc ? -c : c;
  });
  const th = (k: SortKey, label: string, numeric = true) => (
    <th className={numeric ? 'num' : undefined} aria-sort={sort.k === k ? (sort.desc ? 'descending' : 'ascending') : 'none'}>
      <button className="sortbtn" onClick={() => setSort({ k, desc: sort.k === k ? !sort.desc : numeric })}>{label}{sort.k === k ? (sort.desc ? ' ↓' : ' ↑') : ''}</button>
    </th>
  );
  const n = (v: number | null | undefined, g: (v: number) => string) => (v === null || v === undefined || !Number.isFinite(v) ? <span className="muted">—</span> : g(v));
  return (
    <section className="panel wide">
      <header>
        <h3>{t('rb.table')}</h3><span className="xs muted">{list.length === m.zones.length ? m.zones.length : `${list.length}/${m.zones.length}`}</span>
        <span className="grow" />
        <input type="search" className="sm" placeholder={t('rb.filter')} aria-label={t('rb.filter')} value={q} onChange={(e) => setQ(e.target.value)} style={{ width: 180 }} />
      </header>
      <div className="tblwrap" style={{ maxHeight: 340 }}>
        <table className="tbl ztbl">
          <thead>
            <tr>
              {th('name', t('ac.zone'), false)}
              {th('value', [m.label || t('ac.value'), m.unit && !m.ratio ? `(${m.unit})` : ''].filter(Boolean).join(' '))}
              {f && f.kind !== 'change' && <th>{f.labels[0]}–{f.labels.at(-1)}</th>}
              {f && frame !== null && th('frame', f.labels[frame])}
              {m.change && th('before', m.change.from)}
              {m.change && th('after', m.change.to)}
              {Array.from({ length: ncrit }, (_, i) => <Fragment key={i}>{th(`c${i + 1}`, m.criteria!.labels[i])}</Fragment>)}
            </tr>
          </thead>
          <tbody>
            {list.slice(0, 400).map((z) => (
              <tr key={z.id} className={`${link.selected.includes(z.id) ? 'sel' : ''} ${link.hovered === z.id ? 'hov' : ''}`}
                onMouseEnter={() => link.onHover(z.id)} onMouseLeave={() => link.onHover(null)} onClick={() => link.onPick(z.id)}>
                <td>{z.name}</td>
                <td className="num">{n(z.value, fmt.value)}</td>
                {f && f.kind !== 'change' && <td><Sparkline values={f.values.get(z.id) ?? []} frame={frame} domain={spark(f.values.get(z.id) ?? [])} /></td>}
                {f && frame !== null && <td className="num">{n(f.values.get(z.id)?.[frame], fmt.frame)}</td>}
                {m.change && <td className="num">{n(m.change.before.get(z.id), fmt.axis)}</td>}
                {m.change && <td className="num">{n(m.change.after.get(z.id), fmt.axis)}</td>}
                {Array.from({ length: ncrit }, (_, i) => <td key={i} className="num">{n(crit?.get(z.id)?.[i], (v) => fmt.axis(v))}</td>)}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {list.length > 400 && <span className="xs muted">{t('dv.showing', { n: 400, total: list.length })}</span>}
    </section>
  );
}

/** A sparkline's own range: each zone's shape over time shows, whatever its size. */
const spark = (vs: (number | null)[]): [number, number] => {
  const x = vs.filter((v): v is number => v !== null);
  return x.length ? [Math.min(...x), Math.max(...x)] : [0, 1];
};
