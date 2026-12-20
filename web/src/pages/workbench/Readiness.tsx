/** The server's acceptance review of a plan: event evidence, method and data fit, and ways to fill the gaps. */
import { useI18n } from '../../i18n/index.ts';
import { href } from '../../lib/router.ts';
import type {
  ReadinessView, ReviewCriterionId, ReviewDataCheck, ReviewEventRecord, ReviewMethodKnowledge, ReviewRemediation,
} from '../../lib/store.ts';
import { GapSources, GapUpload, type Acquired } from './Gaps.tsx';

type CriterionKey = 'scientific' | 'reproducibility' | 'economy' | 'credibility';
const CRITERION_KEY: Record<CriterionKey, string> = {
  scientific: 'review.criterion.scientific',
  reproducibility: 'review.criterion.reproducibility',
  economy: 'review.criterion.economy',
  credibility: 'review.criterion.credibility',
};

const statusClass = (status?: string) => (status === 'fail' || status === 'not_ready' ? 'bad' : status === 'warn' || status === 'conditional' || status === 'derived_only' || status === 'not_found' ? 'warn' : status === 'ok' || status === 'ready' || status === 'found' ? 'ok' : 'info');
const levelClass = (level?: string) => (level === 'fail' ? 'bad' : level === 'warn' ? 'warn' : level === 'ok' ? 'ok' : 'info');

/** One of the observed records: a curated official/news item, a peer case, or an event-specific data card. */
function EventRecordRow({ record, pick, t }: { record: ReviewEventRecord; pick: (value?: Record<string, string>) => { text: string }; t: (key: string, vars?: Record<string, string | number>) => string }) {
  const title = record.title ? pick(record.title).text : record.name ? pick(record.name).text : record.id;
  const sourceName = record.source?.name
    ? typeof record.source.name === 'string' ? record.source.name : pick(record.source.name).text
    : '';
  const dataset = record.kind === 'dataset';
  const link = dataset ? href('card', record.id) : record.kind === 'case' ? href('kg', record.id) : record.source?.url;
  const external = record.kind === 'record';
  const when = record.published || (record.coverage?.temporal?.start ? `${record.coverage.temporal.start}${record.coverage.temporal.end ? `..${record.coverage.temporal.end}` : ''}` : '');
  return (
    <li className="review-rec">
      {link
        ? <a href={link} target={external ? '_blank' : undefined} rel={external ? 'noopener noreferrer' : undefined}>{title}</a>
        : <span>{title}</span>}
      {dataset && record.derived && <span className="tag xs warn">{t('review.event.derived')}</span>}
      {!dataset && record.source?.kind && <span className="tag xs">{oneKind(record.source.kind, t)}</span>}
      {sourceName && <span className="xs muted"> · {sourceName}</span>}
      {record.provider && <span className="xs muted"> · {record.provider}</span>}
      {when && <span className="xs muted"> · {when}</span>}
    </li>
  );
}

function oneKind(kind: string, t: (key: string, vars?: Record<string, string | number>) => string): string {
  const known: Record<string, string> = {
    official_notice: 'review.kind.official_notice',
    official_news: 'review.kind.official_news',
    official_met: 'review.kind.official_met',
    official_warning: 'review.kind.official_warning',
  };
  return known[kind] ? t(known[kind]) : kind.replace(/_/g, ' ');
}

function EventSection({ r, t, pick }: { r: ReadinessView; t: (key: string, vars?: Record<string, string | number>) => string; pick: (value?: Record<string, string>) => { text: string } }) {
  const event = r.event;
  if (!event.required) return null;
  const records = [...(event.records ?? [])];
  const evidence = records.filter((record) => record.kind !== 'dataset');
  const datasets = records.filter((record) => record.kind === 'dataset');
  return (
    <section className="review-sect">
      <div className="row review-sect-head">
        <b>{t('review.event')}</b>
        <span className={`tag xs ${statusClass(event.status)}`}>{t(`review.event.status.${event.status}`)}</span>
        {event.period && <span className="xs muted">{event.period.start} → {event.period.end}</span>}
        {event.place?.name && <span className="xs muted"> · {event.place.name}</span>}
      </div>
      {event.message && <p className="xs review-text">{event.message}</p>}
      {evidence.length > 0 && (
        <div className="review-group">
          <span className="lbl">{t('review.event.records')} <span className="muted">{evidence.length}</span></span>
          <ul className="review-list">{evidence.map((record) => <EventRecordRow key={record.id} record={record} pick={pick} t={t} />)}</ul>
        </div>
      )}
      {datasets.length > 0 && (
        <div className="review-group">
          <span className="lbl">{t('review.event.datasets')} <span className="muted">{datasets.length}</span></span>
          <ul className="review-list">{datasets.map((record) => <EventRecordRow key={record.id} record={record} pick={pick} t={t} />)}</ul>
        </div>
      )}
      {event.sources && event.sources.length > 0 && (
        <div className="review-group">
          <span className="lbl">{t('review.event.sources')}</span>
          <ul className="review-list">
            {event.sources.map((source) => (
              <li key={source.id}>
                <a href={source.url} target="_blank" rel="noopener noreferrer">{source.name}</a>
                {source.provider && <span className="xs muted"> · {source.provider}</span>}
                {source.coverage && <span className="xs muted"> · {source.coverage}</span>}
                {source.access && source.access !== 'open' && <span className="xs muted"> · {t(`gap.access.${source.access}`)}</span>}
                {source.why && <span className="xs muted"> — {source.why}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
      {event.searched && event.searched.length > 0 && (
        <details className="review-more">
          <summary className="xs muted">{t('review.event.searched')}</summary>
          <ul className="review-list xs muted">{event.searched.map((item) => <li key={item.source}>{item.text}</li>)}</ul>
        </details>
      )}
      {event.sourceNote && <p className="xs muted">{event.sourceNote}</p>}
    </section>
  );
}

function MethodSection({ r, t, pick }: { r: ReadinessView; t: (key: string, vars?: Record<string, string | number>) => string; pick: (value?: Record<string, string>) => { text: string } }) {
  const method = r.method;
  return (
    <section className="review-sect">
      <div className="row review-sect-head">
        <b>{t('review.method')}</b>
        <span className={`tag xs ${statusClass(method.status)}`}>{t(`review.verdict.${method.status === 'fail' ? 'not_ready' : method.status === 'warn' ? 'conditional' : 'ready'}`)}</span>
      </div>
      <div className="review-criteria">
        {method.criteria.map((criterion) => (
          <div className="review-criterion" key={criterion.id}>
            <div className="row" style={{ gap: 6 }}>
              <span className={`tag xs ${statusClass(criterion.status)}`}>{t('review.status.' + criterion.status)}</span>
              <b className="xs">{t(CRITERION_KEY[criterion.id as ReviewCriterionId])}</b>
            </div>
            <p className="xs review-text">{criterion.summary}</p>
            {criterion.findings.length > 0 && (
              <ul className="review-list review-findings">
                {criterion.findings.map((finding, index) => (
                  <li key={index} className={finding.level === 'info' ? 'muted' : undefined}>
                    <span className={`tag xs ${levelClass(finding.level)}`}>{t(`review.level.${finding.level}`)}</span>{' '}
                    <span>{finding.text}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>
        ))}
      </div>
      {method.knowledge && method.knowledge.length > 0 && (
        <details className="review-more">
          <summary className="xs muted">{t('review.method.knowledge', { n: method.knowledge.length })}</summary>
          <ul className="review-list">
            {method.knowledge.map((entry: ReviewMethodKnowledge) => (
              <li key={entry.id}>
                <a href={href('kg', entry.id)}>{entry.name ? pick(entry.name).text : entry.id}</a>
                {entry.cls && <span className={`tag xs kgc-${entry.cls}`}>{t(`kg.cls.${entry.cls}`)}</span>}
              </li>
            ))}
          </ul>
        </details>
      )}
      {method.references && method.references.length > 0 && (
        <div className="review-group">
          <span className="lbl">{t('review.method.references')}</span>
          <ul className="review-list xs">
            {method.references.map((paper, index) => (
              <li key={index}>
                {paper.url ? <a href={paper.url} target="_blank" rel="noopener noreferrer">{paper.title || paper.doi}</a> : (paper.title || paper.doi)}
                {paper.doi && <span className="mono muted"> · {paper.doi}</span>}
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function DataSection({ r, t, pick, onUploaded, onAcquired }: {
  r: ReadinessView; t: (key: string, vars?: Record<string, string | number>) => string; pick: (value?: Record<string, string>) => { text: string };
  onUploaded?: (cardId: string, name: string) => void; onAcquired?: (a: Acquired) => void;
}) {
  const data = r.data;
  const items = data.items ?? [];
  const check = (id: string): ReviewDataCheck | undefined => data.checks.find((item) => item.id === id);
  const label = (item: ReviewDataCheck | undefined) => item ? t(`review.check.${item.id}`) : '';
  return (
    <section className="review-sect">
      <div className="row review-sect-head">
        <b>{t('review.data')}</b>
        <span className={`tag xs ${statusClass(data.status)}`}>{t('review.status.' + data.status)}</span>
      </div>
      <ul className="review-checks">
        {(['space', 'time', 'resolution', 'source', 'quality'] as const).map((id) => {
          const item = check(id);
          if (!item) return null;
          return (
            <li key={id}>
              <span className={`tag xs ${statusClass(item.status)}`}>{t('review.status.' + item.status)}</span>
              <b>{label(item)}</b>
              <span className="xs review-text"> {item.text}</span>
            </li>
          );
        })}
      </ul>
      {items.length > 0 && (
        <details className="review-more">
          <summary className="xs muted">{t('review.data.inputs', { n: items.length })}</summary>
          <ul className="review-list">
            {items.map((item) => (
              <li key={item.cardId}>
                <a href={href('card', item.cardId)}>{item.name ? pick(item.name).text : item.cardId}</a>
                <span className="tag xs">{t(`review.role.${item.role}`)}</span>
                {item.provider?.name && <span className="xs muted"> · {item.provider.name}</span>}
                {item.resolution && <span className="xs muted"> · {item.resolution.value} {item.resolution.unit}</span>}
                {item.version && <span className="xs muted"> · v{item.version}</span>}
                {item.issues && item.issues.length > 0 && (
                  <ul className="review-list review-findings">
                    {item.issues.map((issue) => (
                      <li key={issue.code}><span className={`tag xs ${levelClass(issue.level)}`}>{t(`review.level.${issue.level}`)}</span> <span>{issue.text}</span></li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </details>
      )}
      {data.remediations && data.remediations.length > 0 && (
        <div className="review-group">
          <span className="lbl">{t('review.data.remediate')}</span>
          {data.remediations.map((remediation: ReviewRemediation) => (
            <div className="review-fix" key={remediation.id ?? remediation.semantic}>
              <div className="row" style={{ gap: 6 }}>
                <span className={`tag xs ${statusClass(remediation.severity)}`}>{t('review.status.' + (remediation.severity ?? 'warn'))}</span>
                {remediation.title && <b className="xs">{remediation.title}</b>}
              </div>
              {remediation.issue && <p className="xs muted">{remediation.issue}</p>}
              <GapSources g={remediation} onAcquired={onAcquired} />
              <GapUpload g={remediation} onUploaded={onUploaded} />
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

/**
 * The full review is a compact panel on the plan card; `compact` is the
 * inspector summary (verdict, counts and the decisive issues) without links
 * that would duplicate upload controls.
 */
export function Readiness({ r, onUploaded, onAcquired, compact = false }: {
  r: ReadinessView; onUploaded?: (cardId: string, name: string) => void; onAcquired?: (a: Acquired) => void; compact?: boolean;
}) {
  const { t, pick } = useI18n();
  const verdict = t(`review.verdict.${r.verdict}`);
  const counts = [
    r.counts.fail > 0 ? `${r.counts.fail} ${t('review.count.fail')}` : '',
    r.counts.warn > 0 ? `${r.counts.warn} ${t('review.count.warn')}` : '',
  ].filter(Boolean);
  if (compact) {
    return (
      <section className={`review-compact review-${r.verdict}`}>
        <div className="row" style={{ gap: 6 }}>
          <span className="lbl">{t('review.title')}</span>
          <span className={`tag xs ${statusClass(r.verdict)}`}>{verdict}</span>
          {counts.length > 0 && <span className="xs muted">{counts.join(' · ')}</span>}
        </div>
        <p className="xs">{r.summary}</p>
        {r.keyIssues && r.keyIssues.length > 0 && (
          <ul className="review-list review-findings">
            {r.keyIssues.slice(0, 2).map((issue, index) => (
              <li key={index}><span className={`tag xs ${levelClass(issue.level)}`}>{t(`review.level.${issue.level}`)}</span> <span>{issue.text}</span></li>
            ))}
          </ul>
        )}
      </section>
    );
  }
  return (
    <details className={`review review-${r.verdict}`} open={r.verdict !== 'ready'}>
      <summary className="review-head">
        <span className="lbl">{t('review.title')}</span>
        <span className={`tag xs ${statusClass(r.verdict)}`}>{verdict}</span>
        {counts.length > 0 && <span className="xs muted">{counts.join(' · ')}</span>}
        <span className="xs muted review-summary">{r.summary}</span>
      </summary>
      <div className="review-body">
        {r.keyIssues && r.keyIssues.length > 0 && (
          <ul className="review-key">
            {r.keyIssues.filter((issue) => issue.level === 'fail').map((issue, index) => (
              <li key={index} className="xs"><span className="tag xs bad">{t('review.level.fail')}</span> {issue.text}</li>
            ))}
          </ul>
        )}
        <EventSection r={r} t={t} pick={pick} />
        <MethodSection r={r} t={t} pick={pick} />
        <DataSection r={r} t={t} pick={pick} onUploaded={onUploaded} onAcquired={onAcquired} />
      </div>
    </details>
  );
}

