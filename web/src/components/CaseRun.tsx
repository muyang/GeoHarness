import { useEffect, useState } from 'react';
import type { Plan, TaskSpec, ValidationReport } from '../../../shared/schema/index.ts';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import type { CardMeta } from '../lib/data.ts';
import { go, href } from '../lib/router.ts';
import { getApp, update, useApp, type PlanResult } from '../lib/store.ts';
import { Icon } from './Icon.tsx';
import { Spinner } from './bits.tsx';
import { manualTask } from './CanvasEditor.tsx';

type L10n = { en: string; 'zh-CN': string };
export interface CaseInfo {
  id: string; workflowId: string; title: L10n; subtitle: L10n; question: L10n; source: string;
  params: { key: string; type: string; default: number | string | boolean; options?: (number | string)[]; min?: number; max?: number; unit?: string; label: L10n }[];
  chapters: { id: string; title: L10n; steps: string[]; reruns: boolean }[];
  node: { id: string; url: string; status: string; cards: number };
  panels: { crop: string; region: string }[];
  /** A case published from an accepted run (server/casestudy.ts): it carries its narrative and the run as it was. */
  kind?: 'published';
  status?: 'review' | 'public' | 'draft' | 'project';
  author?: string; field?: string; license?: string;
  method?: L10n; findings?: L10n; limits?: L10n; references?: string[];
  inputs?: { id: string; name: string; type: string; version?: string; license?: string; provider?: string; open: boolean; why?: string }[];
  results?: { summary: string[]; top: { name: string; value: number }[]; bottom: { name: string; value: number }[]; zones: number; unit?: string }[];
  evidence?: { step: string; card: string; node: string; status: string; checks: number; passed: number; seconds: number }[];
  acceptance?: { text: Record<string, string>; ok: boolean }[];
  digest?: string; ranAt?: string; resultCard?: string;
  review?: { decision: 'approve' | 'reject'; note: string; at: string };
  checks?: { id: string; ok: boolean; severity: 'error' | 'warning' | 'info'; text: string }[];
}

let casesCache: Promise<CaseInfo[]> | null = null;
export const loadCases = () => (casesCache ??= api<CaseInfo[]>('/cases').catch(() => { casesCache = null; return []; }));
/** A case was published, reviewed or withdrawn: read the list again. */
export const invalidateCases = () => { casesCache = null; };

/** A case study on its card page: the question, its chapters, the parameters, and "reproduce" (plans it in the workbench). */
export function CaseRun({ c }: { c: CaseInfo }) {
  const { t, pick, lang } = useI18n();
  const { lastRun } = useApp();
  const [vals, setVals] = useState<Record<string, string | number>>(() => Object.fromEntries(c.params.map((p) => [p.key, p.default as string | number])));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const crops = [...new Set(c.panels.map((p) => p.crop))];
  const regions = c.panels.filter((p) => p.crop === vals.crop).map((p) => p.region);
  const ok = (id: string) => lastRun?.evidence.find((e) => e.stepId === id);
  if (c.kind === 'published') return <PublishedCase c={c} />;

  async function reproduce() {
    setBusy(true); setErr('');
    try {
      const { task } = await api<{ task: TaskSpec }>(`/cases/${c.id}/task`, { params: vals, lang });
      const r = await api<PlanResult>('/plan', { task });
      update((s) => ({ task, planResult: r, lastRun: null, subtasks: [], compare: null, chat: [...s.chat, { role: 'system', text: t('cs.loaded', { title: pick(c.title).text }) }] }));
      go('workbench');
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  }

  return (
    <section className="cd-sec caserun">
      <div className="caserun-hero">
        <span className="lbl">{t('cs.eyebrow')}</span>
        <h2>{pick(c.title).text}</h2>
        <p>{pick(c.subtitle).text}</p>
        <span className="row xs" style={{ gap: 6 }}><span className={`dot ${c.node.status === 'online' ? 'ok' : 'warn'}`} />GeoNode <b className="mono">{c.node.id}</b> · {t('cs.cards', { n: c.node.cards })}</span>
      </div>
      <div className="caserun-body">
        <div className="stack-s">
          <span className="lbl">{t('cs.question')}</span>
          <p className="small" style={{ margin: 0, color: 'var(--text-2)' }}>{pick(c.question).text}</p>
          <span className="lbl" style={{ marginTop: 8 }}>{t('cs.chapters')}</span>
          <ol className="chapters">
            {c.chapters.map((ch, i) => {
              const ev = ch.steps.map(ok);
              const state = lastRun && ev.every(Boolean) ? (ev.every((e) => e!.status === 'ok' && e!.checks.every((k) => k.ok)) ? 'ok' : 'bad') : '';
              return (
                <li key={ch.id} className={state}>
                  <span className="k">{state === 'ok' ? '✓' : i + 1}</span>
                  <span>{pick(ch.title).text}</span>
                  <span className={`tag ${ch.reruns ? 'ok' : ''}`} title={ch.reruns ? t('cs.rerunsHint') : t('cs.recordedHint')}>{ch.reruns ? t('cs.reruns') : t('cs.recorded')}</span>
                </li>
              );
            })}
          </ol>
        </div>
        <div className="stack-s">
          <span className="lbl">{t('cs.params')}</span>
          <div className="grid2">
            {c.params.map((p) => (
              <label key={p.key} className="fld">
                <span className="l">{pick(p.label).text}{p.unit ? ` (${p.unit === 'month' ? t('cs.unit.month') : p.unit})` : ''}</span>
                {p.key === 'crop' && crops.length ? (
                  <select value={vals.crop} onChange={(e) => { const crop = e.target.value; const r = c.panels.find((x) => x.crop === crop && x.region === vals.region) ? vals.region : c.panels.find((x) => x.crop === crop)?.region ?? ''; setVals({ ...vals, crop, region: r }); }}>{crops.map((o) => <option key={o}>{o}</option>)}</select>
                ) : p.key === 'region' && regions.length ? (
                  <select value={vals.region} onChange={(e) => setVals({ ...vals, region: e.target.value })}>{regions.map((o) => <option key={o}>{o}</option>)}</select>
                ) : p.options ? (
                  <select value={vals[p.key]} onChange={(e) => setVals({ ...vals, [p.key]: Number(e.target.value) })}>{p.options.map((o) => <option key={o} value={o}>{o}</option>)}</select>
                ) : (
                  <input type="number" min={p.min} max={p.max} value={vals[p.key]} onChange={(e) => setVals({ ...vals, [p.key]: Number(e.target.value) })} />
                )}
              </label>
            ))}
          </div>
          {err && <div className="notice bad small">{err}</div>}
          <button className="btn pri" style={{ alignSelf: 'flex-start', marginTop: 4 }} disabled={busy} onClick={reproduce}>{busy ? <Spinner /> : <Icon name="flask" size={14} />}{t('cs.reproduce')}</button>
          <span className="xs muted">{t('cs.reproduceHint')} · {t('cs.source')} <span className="mono">{c.source}</span></span>
        </div>
      </div>
    </section>
  );
}

/**
 * A case published from an accepted run: what was asked, what was found and where it stops holding, the method, and
 * the values its author left open. "Reproduce" asks the server for the published TaskSpec with those values filled
 * in and the plan that ran, checks the plan against the catalogue as it is today, and opens both in the workbench.
 */
function PublishedCase({ c }: { c: CaseInfo }) {
  const { t, pick, lang, num } = useI18n();
  const mine = useApp().task?.area.value;
  const [vals, setVals] = useState<Record<string, string | number | boolean>>(() => Object.fromEntries(c.params.filter((p) => p.type !== 'area').map((p) => [p.key, p.default])));
  const [area, setArea] = useState<'published' | 'mine'>('published');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const mineName = mine ? mine.name ?? mine.place ?? mine.bbox?.map((v) => v.toFixed(2)).join(', ') : '';
  const res = c.results?.[0];

  async function reproduce() {
    setBusy(true); setErr('');
    try {
      const { task, plan } = await api<{ task: TaskSpec; plan: Plan }>(`/cases/${c.id}/task`, { params: vals, ...(area === 'mine' && mine ? { area: mine } : {}) });
      const report = await api<ValidationReport>('/plan/validate', { plan, task }).catch(() => null);
      update((s) => ({ task, planResult: { status: report?.ok ? 'ok' : 'failed', planner: 'manual', plan, report, attempts: [], questions: [] }, lastRun: null, subtasks: [], compare: null, chat: [...s.chat, { role: 'system', text: t('cs.loaded', { title: pick(c.title).text }) }] }));
      go('workbench');
    } catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  }
  const para = (text?: string) => text?.split('\n').filter((l) => l.trim()).map((l, i) => <p key={i} className="small" style={{ margin: 0, color: 'var(--text-2)' }}>{l}</p>);

  return (
    <>
      <section className="cd-sec caserun">
        <div className="caserun-hero">
          <span className="lbl">{t('cs.eyebrow')}</span>
          <h2>{pick(c.title).text}</h2>
          {pick(c.subtitle).text && <p>{pick(c.subtitle).text}</p>}
          <span className="xs">{t('cs.by', { name: c.author ?? '?' })}{c.field ? ` · ${t(`xs.${c.field}` as never)}` : ''}</span>
          <span className="row xs" style={{ gap: 6 }}>
            <span className={`tag ${c.status === 'public' ? 'ok' : 'warn'}`}>{t(`cs.status.${c.status ?? 'public'}`)}</span>
            {c.license && <span>{c.license}</span>}
          </span>
        </div>
        <div className="caserun-body">
          <div className="stack-s">
            <span className="lbl">{t('cs.question')}</span>
            {para(pick(c.question).text)}
            <span className="lbl" style={{ marginTop: 8 }}>{t('cs.findings')}</span>
            {para(pick(c.findings).text)}
            {res && res.top.length > 0 && (
              <p className="xs muted" style={{ margin: 0 }}>{t('cs.topZones', { n: num(res.zones) })}: {res.top.map((z) => `${z.name} (${num(z.value, { maximumFractionDigits: 3 })}${res.unit ? ` ${res.unit}` : ''})`).join(', ')}</p>
            )}
            <span className="lbl" style={{ marginTop: 8 }}>{t('cs.limits')}</span>
            {para(pick(c.limits).text)}
            {c.review?.decision === 'reject' && <div className="notice warn small">{t('cs.sentBack', { note: c.review.note })}</div>}
          </div>
          <div className="stack-s">
            <span className="lbl">{t('cs.params')}</span>
            {c.params.length === 0 && <span className="xs muted">{t('cs.noParams')}</span>}
            <div className="grid2">
              {c.params.map((p) => (
                <label key={p.key} className="fld">
                  <span className="l">{pick(p.label).text}{p.unit ? ` (${p.unit})` : ''}</span>
                  {p.type === 'area' ? (
                    <select value={area} onChange={(e) => setArea(e.target.value as 'published' | 'mine')}>
                      <option value="published">{t('cs.areaPublished', { name: String(p.default) })}</option>
                      {mine && <option value="mine">{t('cs.areaMine', { name: mineName ?? '' })}</option>}
                    </select>
                  ) : p.options ? (
                    <select value={String(vals[p.key])} onChange={(e) => setVals({ ...vals, [p.key]: e.target.value })}>{p.options.map((o) => <option key={o} value={o}>{o}</option>)}</select>
                  ) : p.type === 'boolean' ? (
                    <input type="checkbox" checked={!!vals[p.key]} onChange={(e) => setVals({ ...vals, [p.key]: e.target.checked })} />
                  ) : p.type === 'int' || p.type === 'number' ? (
                    <input type="number" min={p.min} max={p.max} step={p.type === 'int' ? 1 : 'any'} value={Number(vals[p.key])} onChange={(e) => setVals({ ...vals, [p.key]: Number(e.target.value) })} />
                  ) : (
                    <input type="text" value={String(vals[p.key] ?? '')} onChange={(e) => setVals({ ...vals, [p.key]: e.target.value })} />
                  )}
                </label>
              ))}
            </div>
            {c.params.some((p) => p.type === 'area') && !mine && <span className="xs muted">{t('cs.areaHint')}</span>}
            {err && <div className="notice bad small">{err}</div>}
            <button className="btn pri" style={{ alignSelf: 'flex-start', marginTop: 4 }} disabled={busy} onClick={reproduce}>{busy ? <Spinner /> : <Icon name="flask" size={14} />}{t('cs.reproducePlan')}</button>
            <span className="xs muted">{t('cs.reproduceHint')}</span>
          </div>
        </div>
      </section>
      <section className="cd-sec stack-s">
        <h2>{t('cs.method')}</h2>
        {para(pick(c.method).text)}
        <h2 style={{ marginTop: 10 }}>{t('cs.original')}</h2>
        <p className="xs muted" style={{ margin: 0 }}>{t('cs.originalHint', { run: c.source, at: c.ranAt?.slice(0, 10) ?? '', digest: c.digest ?? '–' })}{c.resultCard && <> · <a href={href('card', c.resultCard)}>{t('cs.resultCard')} →</a></>}</p>
        {c.evidence && c.evidence.length > 0 && (
          <table className="tbl small">
            <thead><tr><th>{t('cs.col.step')}</th><th>{t('cs.col.card')}</th><th>{t('cs.col.node')}</th><th>{t('cs.col.status')}</th><th>{t('cs.col.checks')}</th></tr></thead>
            <tbody>{c.evidence.map((e) => <tr key={e.step}><td className="mono">{e.step}</td><td className="mono xs">{e.card}</td><td>{e.node}</td><td><span className={`tag ${e.status === 'ok' ? 'ok' : 'bad'}`}>{e.status}</span></td><td>{e.passed}/{e.checks}</td></tr>)}</tbody>
          </table>
        )}
        {c.acceptance && c.acceptance.length > 0 && <p className="xs" style={{ margin: 0 }}>{t('cs.accepted')}: {c.acceptance.map((a, i) => <span key={i} className={`tag ${a.ok ? 'ok' : 'warn'}`} style={{ marginRight: 4 }}>{a.ok ? '✓' : '–'} {pick(a.text).text}</span>)}</p>}
        {c.inputs && c.inputs.length > 0 && (
          <>
            <h2 style={{ marginTop: 10 }}>{t('cs.inputs')}</h2>
            <ul className="plainlist small">
              {c.inputs.map((i) => <li key={i.id}><a href={href('card', i.id)}>{i.name}</a> <span className="mono xs muted">{i.id}{i.version ? `@${i.version}` : ''}</span>{i.type === 'data' && <span className="xs muted"> · {i.license ?? t('cs.noLicence')}</span>}{!i.open && <span className="tag warn" style={{ marginLeft: 6 }}>{t('cs.closedInput')}</span>}</li>)}
            </ul>
          </>
        )}
        {c.references && c.references.length > 0 && (
          <>
            <h2 style={{ marginTop: 10 }}>{t('cs.references')}</h2>
            <ul className="plainlist small">{c.references.map((r) => <li key={r}>{/^https?:\/\//.test(r) ? <a href={r} target="_blank" rel="noreferrer">{r}</a> : r}</li>)}</ul>
          </>
        )}
      </section>
    </>
  );
}

/** A reusable solution (workflow card): its steps become the plan, opened in the workbench for review. */
export async function useSolution(card: CardMeta, lang: string, t: (k: string, v?: Record<string, string | number>) => string, name: string) {
  const full = card.workflow ? card : await api<CardMeta>(`/cards/${encodeURIComponent(card.id)}`);
  const steps = full.workflow?.steps ?? [];
  if (!steps.length) throw new Error(t('cs.noSteps'));
  const spec = getApp().task ?? manualTask(lang, null);
  const p: Plan = { id: `plan_${Date.now().toString(36)}`, origin: 'manual', attempt: 1, steps: steps.map((x) => ({ ...x, rationale: `From solution ${full.id}` })), assumptions: [`Reused solution ${full.id}@${full.version}`] };
  const report = await api<ValidationReport>('/plan/validate', { plan: p, task: spec }).catch(() => null);
  update((st) => ({ task: spec, planResult: { status: report?.ok ? 'ok' : 'failed', planner: 'manual', plan: p, report, attempts: [], questions: [] }, lastRun: null, chat: [...st.chat, { role: 'system', text: t('cs.solutionLoaded', { name, n: steps.length }) }] }));
  go('workbench');
}

/** The case behind a workflow card, if there is one. */
export function useCaseFor(cardId: string) {
  const [c, setC] = useState<CaseInfo | null | undefined>(undefined);
  useEffect(() => { let live = true; loadCases().then((cs) => live && setC(cs.find((x) => x.workflowId === cardId) ?? null)); return () => { live = false; }; }, [cardId]);
  return c;
}
