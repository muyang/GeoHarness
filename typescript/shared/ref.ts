/**
 * Data references in plans: `card:<cardId>` reads the card for the task period; `card:<cardId>@<period>` reads it for
 * its own period. That is how one plan compares two times ("population change 2010–2020"):
 *
 *   card:gc:data/ggpg.worldpop-1km-2020@2010      a year
 *   card:gc:data/x@2015-03-01/2015-05-31          a date range
 *   card:gc:data/x@latest                         the latest data the source has, whatever the task period
 */
export type RefPeriod = { start: string; end: string } | 'latest';

export interface CardRef { id: string; period?: RefPeriod; raw?: string }

const YEAR = /^\d{4}$/;
const RANGE = /^(\d{4}-\d{2}-\d{2})\/(\d{4}-\d{2}-\d{2})$/;

export function parsePeriod(p: string): RefPeriod | null {
  if (p === 'latest') return 'latest';
  if (YEAR.test(p)) return { start: `${p}-01-01`, end: `${p}-12-31` };
  const m = p.match(RANGE);
  return m && m[1] <= m[2] ? { start: m[1], end: m[2] } : null;
}

/** null when the ref is not a card ref. A suffix that is not a valid period stays part of the id (and fails as an unknown card). */
export function cardRef(ref: string): CardRef | null {
  if (!ref.startsWith('card:')) return null;
  const body = ref.slice(5);
  const at = body.lastIndexOf('@');
  const period = at > 0 ? parsePeriod(body.slice(at + 1)) : null;
  return period ? { id: body.slice(0, at), period, raw: body.slice(at + 1) } : { id: body };
}

/** The card id of a card ref (period ignored), or undefined. */
export const cardIdOf = (ref: string): string | undefined => cardRef(ref)?.id;

export function formatPeriod(p: RefPeriod): string {
  if (p === 'latest') return 'latest';
  return p.start.endsWith('-01-01') && p.end.endsWith('-12-31') && p.start.slice(0, 4) === p.end.slice(0, 4) ? p.start.slice(0, 4) : `${p.start}/${p.end}`;
}

export const toCardRef = (id: string, period?: RefPeriod | string): string =>
  `card:${id}${period ? `@${typeof period === 'string' ? period : formatPeriod(period)}` : ''}`;
