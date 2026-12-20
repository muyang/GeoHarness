/** Messages of the conversation that are not a task: an answer (what the one search found, the knowledge it rests on), and why something failed. */
import { useI18n } from '../../i18n/index.ts';
import { type AnswerView, type DiagAction, type DiagView, type KgAnswerView, type KgPaper, type PlanMethodView } from '../../lib/store.ts';
import { HitList } from '../../components/Hits.tsx';
import type { Hit } from '../../lib/search.ts';
import { href } from '../../lib/router.ts';
import { Icon } from '../../components/Icon.tsx';

export const paperRef = (p: KgPaper) => `${p.authors?.split(',')[0] ?? ''}${p.authors?.includes(',') ? ' et al.' : ''}${p.year ? ` ${p.year}` : ''}`.trim() || p.doi;

/** GeoKG knowledge an answer rests on: published case studies (papers linked by DOI), then methods, principles, pitfalls. */
export function KgNote({ kg }: { kg: KgAnswerView }) {
  const { t } = useI18n();
  return (
    <div className="xs kg-note">
      <b><Icon name="kg" size={12} /> {t('kg.from')}</b>
      <ul className="ans-list">
        {kg.cases.map((c) => (
          <li key={c.id}><a href={href('kg', c.id)}>{c.name}</a> <span className="tag xs">{t('kg.cls.CaseStudy')}</span>
            {c.papers.map((p) => <span key={p.doi} className="muted"> · <a href={p.url ?? `https://doi.org/${p.doi}`} target="_blank" rel="noopener noreferrer" title={p.title}>{paperRef(p)}</a></span>)}
          </li>
        ))}
        {kg.knowledge.map((k) => (
          <li key={k.id}><a href={href('kg', k.id)}>{k.name}</a> <span className={`tag xs kgc-${k.cls}`}>{t(`kg.cls.${k.cls}`)}</span></li>
        ))}
      </ul>
      {kg.discovered && kg.discovered.length > 0 && <>
        <span className="muted">{t('kg.discovered')}</span>
        <ul className="ans-list">
          {kg.discovered.map((d) => (
            <li key={d.id}><a href={d.url} target="_blank" rel="noopener noreferrer">{d.title}</a> <span className="tag xs">{d.ready ? t('kg.cand.ready') : t('kg.cand.review')}</span>
              {d.licence && <span className="muted"> · {d.licence}</span>}
              {d.papers[0] && <span className="muted"> · <a href={`https://doi.org/${d.papers[0]}`} target="_blank" rel="noopener noreferrer">doi:{d.papers[0]}</a></span>}</li>
          ))}
        </ul>
      </>}
    </div>
  );
}

/** The published method a plan follows: the case study and its papers, and what to keep in mind. */
export function MethodNote({ m }: { m: PlanMethodView }) {
  const { t, pick } = useI18n();
  return (
    <div className="xs kg-note">
      <span><Icon name="kg" size={12} /> {t('kg.method')} <a href={href('kg', m.case)}>{pick(m.name).text}</a>
        {m.papers.map((p) => <span key={p.doi} className="muted"> · <a href={p.url ?? `https://doi.org/${p.doi}`} target="_blank" rel="noopener noreferrer" title={p.title}>{paperRef(p)}</a></span>)}</span>
      {m.caveats && <div className="muted">{pick(m.caveats).text}</div>}
    </div>
  );
}

/** A question or a search answered without a task: the answer, the cards and sources it found, and next questions. */
export function AnswerMsg({ a, busy, onAsk, onShow }: { a: AnswerView; busy: boolean; onAsk: (q: string) => void; onShow: (p: AnswerView['places'][number]) => void }) {
  const { t, lang } = useI18n();
  const place = a.places[0];
  // Answers saved before the one search listed cards and open sources separately.
  const hits: Hit[] = a.hits ?? [
    ...(a.cards ?? []).map((c): Hit => ({ kind: 'card', id: c.id, type: c.type, name: c.name, sub: [c.provider, c.coverage].filter(Boolean).join(' · '), score: 1, from: 'cards' })),
    ...(a.resources ?? []).map((r): Hit => ({ kind: 'resource', id: r.url, type: 'resource', name: r.name, sub: r.provider, url: r.url, score: 1, from: 'resources' })),
  ];
  return (
    <div className="stack-s">
      <div className="ans-text">{a.text}</div>
      {a.places.filter((p) => p.members?.length).map((p) => (
        <details key={p.key} className="xs ans-members" open={a.by === 'rules' && p.members!.length <= 24}>
          <summary><b>{t('ans.members', { name: p.name, n: p.members!.length })}</b></summary>
          <div className="ans-members-list">{p.members!.map((m) => m.name).join(lang.startsWith('zh') ? '、' : ', ')}</div>
        </details>
      ))}
      {a.kg && <KgNote kg={a.kg} />}
      {hits.length > 0 && <HitList hits={hits} max={a.intent === 'retrieval' ? 10 : 5} />}
      {a.followUps.length > 0 && (
        <div className="ans-next">
          {a.followUps.map((q) => <button key={q} type="button" className="chip" disabled={busy} onClick={() => onAsk(q)}><Icon name="spark" size={12} />{q}</button>)}
        </div>
      )}
      <div className="row xs muted" style={{ gap: 10 }}>
        <span>{t(a.by === 'llm' ? 'ans.byLlm' : 'ans.byRules')}</span>
        {place && <button type="button" className="linkbtn xs" onClick={() => onShow(place)}><Icon name="map" size={11} /> {t('ans.showMap', { name: place.name })}</button>}
      </div>
    </div>
  );
}

/** Why something failed and what to do next, with the actions the platform can take. */
export function DiagMsg({ d, busy, onAct }: { d: DiagView; busy: boolean; onAct: (a: DiagAction) => void }) {
  const { t } = useI18n();
  return (
    <div className="stack-s">
      <div><b>{t(d.source === 'llm' ? 'dg.title.llm' : `dg.title.${d.stage}`)}</b> {d.cause}</div>
      {d.suggestions.length > 0 && <ul className="ans-list xs">{d.suggestions.map((s) => <li key={s}>{s}</li>)}</ul>}
      {d.actions.length > 0 && <div className="ans-next">{d.actions.map((a) => <button key={a.label} type="button" className="btn sm" disabled={busy} onClick={() => onAct(a.action)}>{a.action.kind === 'draw_box' && <Icon name="layers" size={12} />}{a.label}</button>)}</div>}
      {d.by !== 'none' && d.detail && <details className="xs muted"><summary>{t('dg.detail')}{d.step ? ` · ${d.step}` : ''}</summary><code className="dg-code">{d.detail}</code></details>}
    </div>
  );
}
