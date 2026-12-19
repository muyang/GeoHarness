import { useEffect, useState } from 'react';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { invalidateCards } from '../lib/data.ts';
import { href } from '../lib/router.ts';
import { invalidateCases } from './CaseRun.tsx';
import { Spinner } from './bits.tsx';

interface Draft {
  publishable: boolean;
  existing?: { id: string; status: 'review' | 'public' | 'draft' | 'project'; workflowId: string; review?: { decision: string; note: string } };
  title: string; question: string; method: string; findings: string; limits: string; references: string[]; license: string; licences: string[];
  field?: string; area?: string; period?: string;
  params: { key: string; type: string; default: string | number | boolean; label: { en: string; 'zh-CN': string }; open: boolean }[];
  inputs: { id: string; open: boolean }[];
  visibility: 'public' | 'project'; blockers: string[]; warnings: string[];
  /** Parts of the drafted text are not in the form's language; canTranslate: a model is configured to put them into it. */
  mixed?: boolean; canTranslate?: boolean;
}

/**
 * Publish an accepted run as a case study. The form starts from the run's own report (question, steps, findings,
 * caveats); the author corrects it, says which values a reader may change, and submits. The case goes to the
 * review queue with its method card, or stays in the project when it rests on cards outsiders cannot use.
 */
export function CasePublish({ runId, onDone }: { runId: string; onDone?: () => void }) {
  const { t, pick, lang } = useI18n();
  const [d, setD] = useState<Draft | null>(null);
  const [open, setOpen] = useState(false);
  const [f, setF] = useState({ title: '', question: '', method: '', findings: '', limits: '', references: '', license: 'CC-BY-4.0' });
  const [keys, setKeys] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [translated, setTranslated] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'bad'; text: string } | null>(null);

  const load = () => api<Draft>(`/runs/${runId}/case-draft?lang=${lang}`).then((x) => {
    setD(x);
    setF({ title: x.title, question: x.question, method: x.method, findings: x.findings, limits: x.limits, references: x.references.join('\n'), license: x.license });
    setKeys(x.params.filter((p) => p.open).map((p) => p.key));
  }).catch((e) => setMsg({ kind: 'bad', text: (e as Error).message }));
  useEffect(() => { setD(null); setOpen(false); setMsg(null); setTranslated(false); load(); }, [runId, lang]);

  async function submit() {
    setBusy(true); setMsg(null);
    try {
      const r = await api<{ case: { status: string }; card: { id: string }; registry: string }>(`/runs/${runId}/publish-case`, { ...f, params: keys, lang });
      invalidateCards(); invalidateCases();
      setMsg({ kind: 'ok', text: t(r.case.status === 'review' ? 'cp.sent' : 'cp.kept', { id: r.card.id }) });
      setOpen(false);
      await load();
      onDone?.();
    } catch (e) { setMsg({ kind: 'bad', text: (e as Error).message }); } finally { setBusy(false); }
  }
  async function withdraw() {
    if (!d?.existing || !window.confirm(t('cp.withdrawAsk'))) return;
    setBusy(true); setMsg(null);
    try {
      await api(`/cases/${d.existing.id}`, undefined, 'DELETE');
      invalidateCards(); invalidateCases();
      await load();
      onDone?.();
    } catch (e) { setMsg({ kind: 'bad', text: (e as Error).message }); } finally { setBusy(false); }
  }

  async function translate() {
    setBusy(true); setMsg(null);
    try {
      const r = await api<Pick<typeof f, 'title' | 'question' | 'method' | 'findings' | 'limits'>>(`/runs/${runId}/case-draft/translate`, { title: f.title, question: f.question, method: f.method, findings: f.findings, limits: f.limits, lang });
      setF((x) => ({ ...x, ...r }));
      setTranslated(true);
    } catch (e) { setMsg({ kind: 'bad', text: (e as Error).message }); } finally { setBusy(false); }
  }

  const ex = d?.existing;
  const set = (k: keyof typeof f) => (e: { target: { value: string } }) => setF({ ...f, [k]: e.target.value });
  const ready = f.title.trim() && f.question.trim() && f.findings.trim() && f.limits.trim();

  return (
    <section className="card pad stack-s" style={{ borderColor: 'var(--accent)' }}>
      <h2>{t('cp.title')}</h2>
      <p className="small" style={{ color: 'var(--ink-2)' }}>{t('cp.hint')}</p>
      {!d && !msg && <Spinner />}
      {msg && <div className={`notice ${msg.kind} small`} role="status">{msg.text}</div>}
      {ex && (
        <div className="row small" style={{ gap: 8 }}>
          <span className={`tag ${ex.status === 'public' ? 'ok' : 'warn'}`}>{t(`cs.status.${ex.status}`)}</span>
          <a href={href('card', ex.workflowId)} className="mono xs">{ex.workflowId} →</a>
        </div>
      )}
      {ex?.review?.decision === 'reject' && <div className="notice warn small">{t('cs.sentBack', { note: ex.review.note })}</div>}
      {d && !open && (
        <div className="row" style={{ gap: 6 }}>
          {ex?.status !== 'review' && <button className="btn pri" onClick={() => setOpen(true)}>{t(!ex ? 'cp.start' : ex.status === 'project' ? 'cp.change' : 'cp.edit')}</button>}
          {ex && <button className="btn ghost" disabled={busy} onClick={withdraw}>{t('cp.withdraw')}</button>}
        </div>
      )}
      {d && open && (
        <>
          {d.visibility === 'project' && (
            <div className="notice warn small">
              <div>
                {t('cp.projectOnly')}
                <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>{d.blockers.map((b) => <li key={b} className="mono xs">{b}</li>)}</ul>
              </div>
            </div>
          )}
          {d.warnings.length > 0 && <div className="notice info small">{t('cp.licenceWarn')} <span className="mono xs">{d.warnings.join('; ')}</span></div>}
          {d.mixed && !translated && !ex && (
            <div className="notice info small" style={{ alignItems: 'center', justifyContent: 'space-between' }}>
              <span>{t(d.canTranslate ? 'cp.mixed' : 'cp.mixedManual')}</span>
              {d.canTranslate && <button className="btn" style={{ flex: 'none' }} disabled={busy} onClick={translate}>{busy ? <Spinner /> : null}{t('cp.translate')}</button>}
            </div>
          )}
          {translated && <div className="notice ok small">{t('cp.translated')}</div>}
          <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 380px), 1fr))', gap: '12px 24px', alignItems: 'start' }}>
            <div className="stack-s">
              <label className="fld"><span className="l">{t('cp.f.title')}</span><input type="text" maxLength={120} value={f.title} onChange={set('title')} /></label>
              <label className="fld"><span className="l">{t('cp.f.question')}</span><textarea rows={2} value={f.question} onChange={set('question')} /></label>
              <label className="fld"><span className="l">{t('cp.f.findings')}</span><textarea rows={7} value={f.findings} onChange={set('findings')} /></label>
              <label className="fld"><span className="l">{t('cp.f.limits')}</span><textarea rows={10} value={f.limits} onChange={set('limits')} /></label>
            </div>
            <div className="stack-s">
              <label className="fld"><span className="l">{t('cp.f.method')}</span><textarea rows={9} value={f.method} onChange={set('method')} /></label>
              <label className="fld"><span className="l">{t('cp.f.references')}</span><textarea rows={3} value={f.references} onChange={set('references')} placeholder="https://doi.org/…" /></label>
              <label className="fld"><span className="l">{t('cp.f.license')}</span><select value={f.license} onChange={set('license')}>{d.licences.map((l) => <option key={l}>{l}</option>)}</select></label>
              <fieldset className="stack-s" style={{ border: 0, padding: 0, margin: 0 }}>
                <legend className="l small" style={{ fontWeight: 600 }}>{t('cp.f.params')}</legend>
                <span className="xs muted">{t('cp.paramsHint')}</span>
                {d.params.length === 0 && <span className="xs muted">{t('cs.noParams')}</span>}
                {d.params.map((p) => (
                  <label key={p.key} className="small" style={{ display: 'flex', gap: 6, alignItems: 'flex-start' }}>
                    <input type="checkbox" style={{ flex: 'none', marginTop: 3 }} checked={keys.includes(p.key)} onChange={(e) => setKeys(e.target.checked ? [...keys, p.key] : keys.filter((k) => k !== p.key))} />
                    <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{pick(p.label).text} <span className="mono xs muted">= {String(p.default)}</span></span>
                  </label>
                ))}
              </fieldset>
            </div>
          </div>
          <div className="row" style={{ gap: 6 }}>
            <button className="btn pri" disabled={busy || !ready} onClick={submit}>{busy ? <Spinner /> : null}{t(d.visibility === 'project' ? 'cp.keep' : 'ac.submitReview')}</button>
            <button className="btn ghost" onClick={() => setOpen(false)}>{t('common.cancel')}</button>
          </div>
          {!ready && <span className="xs muted">{t('cp.needs')}</span>}
        </>
      )}
    </section>
  );
}
