import { useI18n } from '../i18n/index.ts';

/** Page numbers to show: the first, the last, and the pages around the current one, with gaps as null. */
export function pageList(page: number, pages: number): (number | null)[] {
  const want = new Set([1, pages, page - 1, page, page + 1].filter((p) => p >= 1 && p <= pages));
  if (page <= 3) [2, 3, 4].forEach((p) => p <= pages && want.add(p));
  if (page >= pages - 2) [pages - 3, pages - 2, pages - 1].forEach((p) => p >= 1 && want.add(p));
  const sorted = [...want].sort((a, b) => a - b);
  return sorted.flatMap((p, i) => (i > 0 && p - sorted[i - 1] > 1 ? [null, p] : [p]));
}

/** Pages of a list: range shown, previous / numbers / next, and the page size. */
export function Pager({ page, size, total, sizes = [24, 48, 96], onPage, onSize }: { page: number; size: number; total: number; sizes?: number[]; onPage: (p: number) => void; onSize: (n: number) => void }) {
  const { t, num } = useI18n();
  const pages = Math.max(1, Math.ceil(total / size));
  if (!total) return null;
  return (
    <nav className="pager" aria-label={t('pg.label')}>
      <span className="xs muted">{t('pg.range', { from: num((page - 1) * size + 1), to: num(Math.min(total, page * size)), n: num(total) })}</span>
      <span className="grow" />
      {pages > 1 && (
        <span className="row" style={{ gap: 4 }}>
          <button className="btn sm" disabled={page <= 1} onClick={() => onPage(page - 1)} aria-label={t('pg.prev')}>‹ {t('pg.prev')}</button>
          {pageList(page, pages).map((p, i) => p === null
            ? <span key={`gap${i}`} className="muted xs" aria-hidden>…</span>
            : <button key={p} className="chip" aria-pressed={p === page} aria-current={p === page ? 'page' : undefined} onClick={() => onPage(p)}>{num(p)}</button>)}
          <button className="btn sm" disabled={page >= pages} onClick={() => onPage(page + 1)} aria-label={t('pg.next')}>{t('pg.next')} ›</button>
        </span>
      )}
      <select aria-label={t('pg.size')} value={size} onChange={(e) => onSize(Number(e.target.value))} style={{ height: 30, width: 'auto' }}>
        {sizes.map((n) => <option key={n} value={n}>{t('pg.perPage', { n })}</option>)}
      </select>
    </nav>
  );
}
