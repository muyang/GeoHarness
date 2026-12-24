import { useEffect, useState } from 'react';
import type { Plan, TaskSpec, ValidationReport } from '../../../shared/schema/index.ts';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import type { CardMeta } from '../lib/data.ts';
import { go } from '../lib/router.ts';
import { getApp, update, useApp, type PlanResult } from '../lib/store.ts';
import { Icon } from './Icon.tsx';
import { Spinner } from './bits.tsx';
import { manualTask } from './CanvasEditor.tsx';

type L10n = { en: string; 'zh-CN': string };
export interface CaseInfo {
  id: string; workflowId: string; title: L10n; subtitle: L10n; question: L10n; source: string;
  params: { key: string; type: string; default: number | string; options?: (number | string)[]; min?: number; max?: number; unit?: string; label: L10n }[];
  chapters: { id: string; title: L10n; steps: string[]; reruns: boolean }[];
  node: { id: string; url: string; status: string; cards: number };
  panels: { crop: string; region: string }[];
  /** solution-case/3 packages share this list with cases published from runs. */
  kind?: 'package' | string;
  package?: {
    slug: string;
    id?: string;
    schemaVersion?: string;
    profile?: string;
    storyVersion?: string;
    landing?: string;
    rerunEngine?: string;
    region?: unknown;
    method?: unknown;
    trust?: { level?: string; note?: string } | null;
    tags?: unknown;
    hero?: unknown[];
    hasStory?: boolean;
  };
}

let casesCache: Promise<CaseInfo[]> | null = null;
export const loadCases = () => (casesCache ??= api<CaseInfo[]>('/cases').catch(() => { casesCache = null; return []; }));

/** A case study on its card page: the question, its chapters, the parameters, and "reproduce" (plans it in the workbench). */
export function CaseRun({ c }: { c: CaseInfo }) {
  const { t, pick, lang } = useI18n();
  const { lastRun } = useApp();
  const [vals, setVals] = useState<Record<string, string | number>>(() => Object.fromEntries(c.params.map((p) => [p.key, p.default])));
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const crops = [...new Set(c.panels.map((p) => p.crop))];
  const regions = c.panels.filter((p) => p.crop === vals.crop).map((p) => p.region);
  const ok = (id: string) => lastRun?.evidence.find((e) => e.stepId === id);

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
