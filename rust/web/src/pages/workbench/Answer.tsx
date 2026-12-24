/** Messages of the conversation that are not a task: an answer (what the one search found, the knowledge it rests on), and why something failed. */
import { useI18n } from '../../i18n/index.ts';
import { type AgentAnswerView, type AgentCardView, type AgentUnavailableView, type AnswerView, type DiagAction, type DiagView, type KgAnswerView, type KgPaper, type PlanMethodView } from '../../lib/store.ts';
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
  const byLabel = a.by === 'llm' ? 'ans.byLlm' : a.by === 'agent' ? 'ans.byAgent' : 'ans.byRules';
  // Answers saved before the one search listed cards and open sources separately.
  const hits: Hit[] = a.hits ?? [
    ...(a.cards ?? []).map((c): Hit => ({ kind: 'card', id: c.id, type: c.type, name: c.name, sub: [c.provider, c.coverage].filter(Boolean).join(' · '), score: 1, from: 'cards' })),
    ...(a.resources ?? []).map((r): Hit => ({ kind: 'resource', id: r.url, type: 'resource', name: r.name, sub: r.provider, url: r.url, score: 1, from: 'resources' })),
  ];
  return (
    <div className="stack-s">
      {a.agent && <AgentAnswerNote agent={a.agent} />}
      {a.agentUnavailable && <AgentUnavailableNote notice={a.agentUnavailable} />}
      <div className="ans-text">{a.text}</div>
      {a.agent && <AgentAnswerCards agent={a.agent} />}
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
      {!a.agentUnavailable && (
        <div className="row xs muted" style={{ gap: 10 }}>
          <span>{t(byLabel)}</span>
          {place && <button type="button" className="linkbtn xs" onClick={() => onShow(place)}><Icon name="map" size={11} /> {t('ans.showMap', { name: place.name })}</button>}
        </div>
      )}
    </div>
  );
}

/** Text for a scalar value in a 239 table row. */
function cellText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(cellText).join(', ');
  if (typeof value === 'object') {
    const object = value as Record<string, unknown>;
    if (typeof object.name === 'string') return object.name;
    try { return JSON.stringify(value); } catch { return ''; }
  }
  return '';
}

function readableError(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'object') {
    const object = value as Record<string, unknown>;
    if (typeof object.message === 'string') return object.message;
    try { return JSON.stringify(value); } catch { return ''; }
  }
  return String(value);
}

function quicklookUrl(value: unknown, baseUrl?: string): string | undefined {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return undefined;
  try {
    const url = raw.startsWith('//')
      ? (baseUrl ? new URL(raw, new URL(baseUrl).origin) : undefined)
      : new URL(raw, baseUrl);
    return url && (url.protocol === 'http:' || url.protocol === 'https:') ? url.href : undefined;
  } catch {
    return undefined;
  }
}

/** Structured SDG rows from the 239 query tool. */
function AgentTable({ card }: { card: AgentCardView }) {
  const { t } = useI18n();
  const rows = card.rows ?? [];
  const columns = Array.from(new Set(rows.flatMap((row) => Object.keys(row))));
  if (!rows.length || !columns.length) return <div className="xs muted">{t('agent.table.empty')}</div>;
  return (
    <div className="agent-card-block">
      {card.title && <div className="xs muted">{card.title}</div>}
      <div className="agent-table-wrap">
        <table className="agent-table">
          <thead><tr>{columns.map((column) => <th key={column}>{column}</th>)}</tr></thead>
          <tbody>
            {rows.map((row, index) => (
              <tr key={index}>{columns.map((column) => <td key={column}>{cellText(row[column])}</td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
      {typeof card.rowsTotal === 'number' && card.rowsTotal > rows.length && (
        <div className="xs muted">{t('agent.table.truncated', { n: rows.length, total: card.rowsTotal })}</div>
      )}
    </div>
  );
}

/** Compact 240 image-search results (thumbnail, satellite, time, cloud and resolution). */
function SatelliteResults({ card, baseUrl }: { card: AgentCardView; baseUrl?: string }) {
  const { t } = useI18n();
  const data = card.data;
  const features = Array.isArray(data?.features) ? data.features : [];
  const total = typeof data?.totalFeatures === 'number' ? data.totalFeatures : features.length;
  const searchError = readableError(data?.search_error);
  return (
    <div className="agent-card-block">
      <div className="agent-results-head">
        <b className="xs">{t('agent.sat.results', { n: total })}</b>
        {data?.truncated && <span className="xs muted">{t('agent.sat.truncated', { n: features.length, total })}</span>}
      </div>
      {searchError && <div className="xs bad-t">{t('agent.sat.error')}：{searchError}</div>}
      {features.length === 0 && !searchError && <div className="xs muted">{t('agent.sat.noResults')}</div>}
      {features.length > 0 && (
        <ul className="agent-result-list">
          {features.map((feature, index) => {
            const props = feature.properties ?? {};
            const title = (typeof props.title === 'string' && props.title.trim())
              || (typeof feature.id === 'string' && feature.id.trim())
              || t('agent.sat.untitled');
            const platform = [props.satellite, props.platform, props.nameZh, props.nameEn, props.sensor]
              .find((value): value is string => typeof value === 'string' && value.trim().length > 0);
            const acquired = typeof props.acquisitionDate === 'string' ? props.acquisitionDate.trim() : '';
            const cloud = typeof props.cloudCover === 'number' && Number.isFinite(props.cloudCover) ? props.cloudCover : null;
            const resolution = typeof props.resolution === 'number' || typeof props.resolution === 'string'
              ? String(props.resolution)
              : '';
            const thumb = quicklookUrl(props.quicklook, baseUrl);
            return (
              <li key={`${feature.id ?? index}:${index}`} className="agent-result">
                {thumb && (
                  <a href={thumb} target="_blank" rel="noopener noreferrer" title={t('agent.sat.quicklook')}>
                    <img src={thumb} alt={title} loading="lazy" onError={(event) => { event.currentTarget.style.display = 'none'; }} />
                  </a>
                )}
                <div className="agent-result-body">
                  <div className="agent-result-title">{title}</div>
                  <div className="agent-result-meta xs muted">
                    {platform && <span>{platform}</span>}
                    {acquired && <span>{t('agent.sat.acquired')} {acquired}</span>}
                    {cloud !== null && <span>{t('agent.sat.cloud')} {cloud}%</span>}
                    {resolution && <span>{t('agent.sat.resolution')} {resolution}</span>}
                  </div>
                  {thumb && <a className="agent-result-link linkbtn" href={thumb} target="_blank" rel="noopener noreferrer">{t('agent.sat.quicklook')}</a>}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}

function AgentAnswerNote({ agent }: { agent: AgentAnswerView }) {
  const { t } = useI18n();
  return (
    <div className="xs agent-head">
      <span className={`tag ${agent.error ? 'bad' : ''}`}>
        <Icon name="network" size={11} />{t('ans.agentBy', { name: agent.name ?? agent.id, id: agent.id })}
      </span>
      {agent.interrupted && <span className="warn-t">{t('agent.interrupted')}</span>}
      {agent.error && <span className="bad-t">{t('agent.failed')}</span>}
    </div>
  );
}

function AgentUnavailableNote({ notice }: { notice: AgentUnavailableView }) {
  const { t } = useI18n();
  return (
    <div className="xs agent-unavailable" data-family={notice.family}>
      <span className="tag warn"><Icon name="network" size={11} />{t('ans.agentUnavailable')}</span>
      <a href={href('network')}>{t('ans.agentConfigure')}</a>
    </div>
  );
}

function AgentAnswerCards({ agent }: { agent: AgentAnswerView }) {
  const cards = agent.cards ?? [];
  const items = cards.flatMap((card, index) => {
    if (card.type === 'satellite_recommendation') {
      return [<SatelliteResults key={`sat-${index}`} card={card} baseUrl={agent.baseUrl} />];
    }
    if (card.type === 'table') {
      return [<AgentTable key={`table-${index}`} card={card} />];
    }
    return [];
  });
  return items.length ? <div className="stack-s">{items}</div> : null;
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
