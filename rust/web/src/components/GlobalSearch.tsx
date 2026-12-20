import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n/index.ts';
import { update } from '../lib/store.ts';
import { go } from '../lib/router.ts';
import { useSearch } from '../lib/search.ts';
import { HitList } from './Hits.tsx';
import { Icon } from './Icon.tsx';

/**
 * The search box of the top bar (⌘K): one search over cards, places and knowledge, on every page. Enter opens the
 * results in Knowledge services (graph, map, list); "Ask in the chat" sends the words to the workbench instead.
 */
export function GlobalSearch() {
  const { t, lang } = useI18n();
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const box = useRef<HTMLInputElement>(null);
  const { res, busy } = useSearch(open ? q : '', { limit: 6, lang });
  useEffect(() => {
    const key = (e: KeyboardEvent) => { if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); box.current?.focus(); setOpen(true); } };
    const off = (e: PointerEvent) => { if (!wrap.current?.contains(e.target as Node)) setOpen(false); };
    window.addEventListener('keydown', key); window.addEventListener('pointerdown', off);
    return () => { window.removeEventListener('keydown', key); window.removeEventListener('pointerdown', off); };
  }, []);
  const close = () => { setOpen(false); box.current?.blur(); };
  const all = () => { if (!q.trim()) return; update({ pendingSearch: q.trim() }); go('kg'); close(); };
  const ask = () => { if (!q.trim()) return; update({ pendingAsk: q.trim() }); go('workbench'); setQ(''); close(); };
  return (
    <div className="gsearch" ref={wrap}>
      <form onSubmit={(e) => { e.preventDefault(); all(); }}>
        <Icon name="search" size={14} />
        <input ref={box} type="search" value={q} placeholder={t('gs.ph')} aria-label={t('gs.ph')} onFocus={() => setOpen(true)} onChange={(e) => { setQ(e.target.value); setOpen(true); }}
          onKeyDown={(e) => { if (e.key === 'Escape') close(); }} />
        <kbd>⌘K</kbd>
      </form>
      {open && q.trim().length >= 2 && (
        <div className="gsearch-pop card">
          {res && res.hits.length > 0 ? <HitList hits={res.hits} max={5} onPicked={close} /> : <p className="xs muted" style={{ padding: '4px 2px' }}>{busy || !res ? t('common.loading') : t('gs.none')}</p>}
          <div className="row gsearch-foot xs">
            <button type="button" className="linkbtn xs" onClick={all}><Icon name="kg" size={12} /> {t('gs.all')}</button>
            <button type="button" className="linkbtn xs" onClick={ask}><Icon name="spark" size={12} /> {t('gs.ask')}</button>
          </div>
        </div>
      )}
    </div>
  );
}
