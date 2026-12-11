import type { Run } from '../../../shared/schema/index.ts';
import { useI18n } from '../i18n/index.ts';
import { useCards } from '../lib/data.ts';

/**
 * What went wrong in a run, in plain words: which step did not finish and where to go on (the chat explains the cause
 * and offers corrections), what was replaced on the way, and which zones had no data. The raw message of the step
 * stays one click away for whoever needs it; it is never the first thing shown.
 */
export function StepNotes({ run }: { run: Run }) {
  const { t, pick } = useI18n();
  const cards = useCards();
  const name = (cardId: string) => pick(cards.get(cardId)?.discoverable.name).text || cardId.split('/').pop() || cardId;
  // A fallback that was not needed is not a problem; a step a fallback replaced is reported as a substitution.
  const failed = run.evidence.find((e) => e.status === 'failed' && !e.replacedBy) ?? run.evidence.find((e) => e.status === 'skipped' && !e.standby);
  const replaced = run.evidence.filter((e) => e.replacedBy);
  const left = run.evidence.flatMap((e) => e.checks.filter((c) => c.name === 'warning:coverage.empty').map((c) => ({ e, zones: (c.detail ?? '').replace(/^zones without data were left out:\s*/i, '') })));
  const raw = (text?: string) => (text ? <details className="xs muted"><summary>{t('dg.detail')}</summary><code className="dg-code">{text}</code></details> : null);
  if (!failed && !replaced.length && !left.length) return null;
  return (
    <>
      {failed && <div className="notice bad small">{t(failed.status === 'failed' ? 'rn.failedNote' : 'rn.skippedNote', { step: failed.stepId, name: name(failed.cardId) })}{raw(failed.error)}</div>}
      {replaced.map((e) => <div key={e.stepId} className="notice warn small">{t('rn.replacedPlain', { step: e.stepId, name: name(e.cardId), use: e.replacedBy! })}{raw(e.error)}</div>)}
      {left.map(({ e, zones }) => <div key={e.stepId} className="notice warn small">{t('rn.leftOut', { name: name(e.cardId), zones })}</div>)}
    </>
  );
}
