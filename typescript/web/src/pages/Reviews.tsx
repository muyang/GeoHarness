import { useEffect, useState } from 'react';
import type { GeoCard } from '../../../shared/schema/index.ts';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { invalidateCards } from '../lib/data.ts';
import { href } from '../lib/router.ts';
import { LevelBar, Spinner, TypeTag } from '../components/bits.tsx';
import { invalidateCases, type CaseInfo } from '../components/CaseRun.tsx';
import { useSession } from '../lib/session.ts';
import { stamp } from '../lib/time';

interface Pending { card: GeoCard & { level: number }; owner?: string; ownerId?: string; submittedAt?: string; checks: { code: string; severity: string; message: string }[];
  /** The case study reviewed together with this method card (server/casestudy.ts). */
  case?: CaseInfo }
interface Past { cardId: string; version: string; decision: 'approve' | 'reject'; note: string; byName: string; at: string }

export function Reviews() {
  const { t, pick } = useI18n();
  const s = useSession();
  const [data, setData] = useState<{ pending: Pending[]; history: Past[] } | null>(null);
  const [err, setErr] = useState('');
  const [notes, setNotes] = useState<Record<string, string>>({});
  const load = () => api('/reviews').then(setData).catch((e) => setErr(e.message));
  useEffect(() => { void load(); }, []);

  const decide = async (id: string, decision: 'approve' | 'reject') => {
    setErr('');
    try {
      const r = await api(`/reviews/${encodeURIComponent(id)}`, { decision, note: notes[id] ?? '' });
      if (r.registry !== 'recorded') setErr(r.registry);
      invalidateCards(); invalidateCases();
      await load();
    } catch (e) { setErr((e as Error).message); }
  };

  return (
    <>
      <div className="head"><div><h1>{t('rv.title')}</h1><p>{t('rv.subtitle')}</p></div></div>
      {err && <div className="notice bad" role="alert">{err}</div>}
      {!data && !err && <Spinner />}
      {data && data.pending.length === 0 && <p className="muted">{t('rv.empty')}</p>}
      {data?.pending.map((p) => {
        const caseErrors = (p.case?.checks ?? []).filter((c) => c.severity === 'error' && !c.ok).length;
        const errors = p.checks.filter((c) => c.severity === 'error').length + caseErrors;
        const warns = p.checks.filter((c) => c.severity === 'warning').length;
        const own = p.ownerId === s.user?.id;
        return (
          <section key={p.card.id} className="card pad-l stack" aria-label={pick(p.card.discoverable.name).text}>
            <div className="row between">
              <div className="row"><TypeTag type={p.card.type} /><h2><a href={href('card', p.card.id)}>{pick(p.card.discoverable.name).text}</a></h2><span className="mono xs muted">{p.card.id}@{p.card.version}</span></div>
              <LevelBar level={p.card.level} />
            </div>
            <p className="small">{pick(p.card.discoverable.summary).text}</p>
            <div className="row small">
              <span className="muted">{t('rv.by', { name: p.owner ?? '?', at: p.submittedAt ? stamp(p.submittedAt) : '' })}</span>
              <span className={`tag ${errors ? 'bad' : 'ok'}`}>{t('rv.errors', { n: errors })}</span>
              <span className={`tag ${warns ? 'warn' : ''}`}>{t('rv.warnings', { n: warns })}</span>
              <span className="mono xs">{p.card.invocable?.binding.uri}</span>
            </div>
            {p.case && (
              <div className="stack-s" style={{ borderTop: '1px solid var(--surface-3)', paddingTop: 10 }}>
                <div className="row small" style={{ gap: 6 }}><span className="tag info">{t('mk.caseTag')}</span>{p.case.field && <span className="tag">{t(`xs.${p.case.field}` as never)}</span>}<span className="muted">{pick(p.case.subtitle).text}</span></div>
                {([['cs.question', p.case.question], ['cs.findings', p.case.findings], ['cs.limits', p.case.limits]] as const).map(([k, v]) => (
                  <div key={k}><span className="lbl">{t(k)}</span><p className="small" style={{ margin: 0, whiteSpace: 'pre-wrap' }}>{pick(v).text}</p></div>
                ))}
                <span className="lbl">{t('rv.caseChecks')}</span>
                <ul style={{ listStyle: 'none', margin: 0, padding: 0 }} className="small">
                  {(p.case.checks ?? []).map((k) => <li key={k.id}><span className={`tag ${k.ok ? 'ok' : k.severity === 'error' ? 'bad' : k.severity === 'warning' ? 'warn' : ''}`} style={{ marginRight: 6 }}>{k.ok ? '✓' : k.severity === 'info' ? 'i' : '!'}</span>{k.text}</li>)}
                </ul>
                <span className="xs muted">{t('rv.caseHint')}</span>
              </div>
            )}
            {own ? <div className="notice info">{t('rv.own')}</div> : (
              <div className="row" style={{ alignItems: 'flex-end' }}>
                <label className="fld" style={{ flex: 1 }}><span className="l">{t('rv.note')}</span><input value={notes[p.card.id] ?? ''} onChange={(e) => setNotes({ ...notes, [p.card.id]: e.target.value })} placeholder={t('rv.notePh')} /></label>
                <button className="btn danger" onClick={() => decide(p.card.id, 'reject')} disabled={!(notes[p.card.id] ?? '').trim()} title={t('rv.rejectHint')}>{t('rv.reject')}</button>
                <button className="btn pri" onClick={() => decide(p.card.id, 'approve')} disabled={errors > 0}>{t('rv.approve')}</button>
              </div>
            )}
          </section>
        );
      })}
      {data && data.history.length > 0 && (
        <section className="card pad-l stack">
          <h2>{t('rv.history')}</h2>
          <table className="tbl">
            <thead><tr><th>{t('rv.card')}</th><th>{t('rv.decision')}</th><th>{t('rv.note')}</th><th>{t('rv.reviewer')}</th><th>{t('rv.when')}</th></tr></thead>
            <tbody>{data.history.map((h, i) => (
              <tr key={i}><td className="mono xs">{h.cardId}@{h.version}</td><td><span className={`tag ${h.decision === 'approve' ? 'ok' : 'bad'}`}>{t(h.decision === 'approve' ? 'rv.approved' : 'rv.rejected')}</span></td><td className="small">{h.note || '—'}</td><td>{h.byName}</td><td className="xs muted">{stamp(h.at)}</td></tr>
            ))}</tbody>
          </table>
        </section>
      )}
    </>
  );
}
