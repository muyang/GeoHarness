import type { Issue, GeoCard } from '../../../shared/schema/index.ts';
import { useI18n } from '../i18n/index.ts';

export function StatusTag({ status }: { status: 'explicit' | 'assumption' | 'missing' }) {
  const { t } = useI18n();
  const cls = status === 'explicit' ? 'ok' : status === 'assumption' ? 'warn' : 'bad';
  return <span className={`tag ${cls}`}>{t(`status.${status}`)}</span>;
}

export function LevelBar({ level }: { level: number }) {
  const { t } = useI18n();
  return (
    <span className="row" style={{ gap: 6 }} title={t('level.n', { n: level, name: t(`level.${level}`) })}>
      <span className="lv" aria-hidden="true">{[1, 2, 3, 4].map((i) => <i key={i} className={i <= level ? 'on' : ''} />)}</span>
      <span className="xs muted">{t(`level.${level}`)}</span>
    </span>
  );
}

export function TypeTag({ type }: { type: GeoCard['type'] }) {
  const { t } = useI18n();
  return <span className={`tag ty ty-${type}`}>{t(`type.${type}`)}</span>;
}

export function issueText(t: (k: string, v?: Record<string, string | number>) => string, i: Issue) {
  const params: Record<string, string | number> = { ...i.params };
  if (i.code === 'SEMANTIC_MISMATCH') params.relation = t(`issue.relation.${i.params.relation ?? 'unrelated'}`);
  const key = `issue.${i.code}`;
  const s = t(key, params);
  return s === key ? i.message : s;
}

export function IssueList({ issues }: { issues: Issue[] }) {
  const { t } = useI18n();
  if (!issues.length) return null;
  return (
    <div>
      {issues.map((i, k) => (
        <div className="issue" key={k}>
          <span className={`tag ${i.severity === 'error' ? 'bad' : i.severity === 'warning' ? 'warn' : 'info'}`}>{i.code}</span>
          <span>
            {i.stepId && <span className="mono muted">{i.stepId}{i.input ? `.${i.input}` : ''} · </span>}
            {issueText(t, i)}
          </span>
        </div>
      ))}
    </div>
  );
}

export function EdgeTag({ state }: { state?: 'valid' | 'needs_rule' | 'incompatible' }) {
  const { t } = useI18n();
  if (!state) return null;
  return <span className={`tag ${state === 'valid' ? 'ok' : state === 'needs_rule' ? 'warn' : 'bad'}`}>{t(`edge.${state}`)}</span>;
}

export function Spinner() {
  return <span className="spinner" aria-hidden="true" />;
}
