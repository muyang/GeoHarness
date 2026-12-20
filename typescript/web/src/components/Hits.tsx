import { useI18n } from '../i18n/index.ts';
import { useApp, update } from '../lib/store.ts';
import { setAsset, toggleFavorite, useFavorites } from '../lib/favorites.ts';
import { go } from '../lib/router.ts';
import { hitHref, type Hit, type HitKind } from '../lib/search.ts';
import { Icon } from './Icon.tsx';

const ORDER: HitKind[] = ['card', 'place', 'knowledge', 'resource'];

/**
 * What a search found, the same wherever it is shown (the search box, Assets, Knowledge services, a chat answer):
 * grouped by kind, each hit with its type, name and one line, and the same actions. A card can be starred and ticked
 * for the task; a place can be asked about; everything with a page opens it.
 */
export function HitList({ hits, kinds, max = 6, selected, onOpen, onPicked, flat }: {
  hits: Hit[]; kinds?: HitKind[]; max?: number; selected?: string | null;
  /** Open a hit here instead of following its link (Knowledge services). Return false to follow the link. */
  onOpen?: (h: Hit) => boolean | void;
  /** After a hit was opened or acted on (the search box closes). */
  onPicked?: () => void;
  /** No group headings (one kind only). */
  flat?: boolean;
}) {
  const { t } = useI18n();
  const { assets = [] } = useApp();
  const favs = useFavorites();
  const label = (h: Hit) => {
    const k = h.kind === 'card' ? `type.${h.type}` : h.from === 'knowledge' ? `kg.cls.${h.type}` : h.kind === 'resource' ? 'hit.type.resource' : `geo.type.${h.type}`;
    const s = t(k as never);
    return s === k ? h.type.replace(/_/g, ' ') : s;
  };
  const row = (h: Hit) => {
    const link = hitHref(h);
    const fav = favs.includes(h.id), on = assets.includes(h.id);
    return (
      <li key={`${h.from}:${h.id}`} className={`hit ${h.id === selected ? 'sel' : ''}`}>
        <a className="hit-main" href={link} {...(h.kind === 'resource' ? { target: '_blank', rel: 'noopener noreferrer' } : {})}
          onClick={(e) => { if (onOpen && onOpen(h) !== false) e.preventDefault(); onPicked?.(); }}>
          <span className={`tag hit-ty ${h.kind === 'card' ? `ty ty-${h.type}` : `hk-${h.kind}`}`}>{label(h)}</span>
          <span className="hit-text"><span className="hit-name">{h.name}</span>{h.sub && <span className="xs muted hit-sub">{h.sub}</span>}</span>
        </a>
        {h.kind === 'card' && <>
          <button type="button" className={`iconbtn sm ${fav ? 'on' : ''}`} aria-pressed={fav} title={t(fav ? 'hit.unstar' : 'hit.star')} aria-label={t(fav ? 'hit.unstar' : 'hit.star')} onClick={() => void toggleFavorite(h.id, !fav).catch(() => {})}><Icon name="star" size={13} /></button>
          <label className="hit-use xs" title={t('hit.useHint')}><input type="checkbox" checked={on} onChange={(e) => { setAsset(h.id, e.target.checked); if (e.target.checked && !fav) void toggleFavorite(h.id, true).catch(() => {}); }} />{t('hit.use')}</label>
        </>}
        {h.kind === 'place' && <button type="button" className="linkbtn xs" title={t('hit.askHint')} onClick={() => { update({ pendingAsk: t('hit.askPlace', { name: h.name }) }); go('workbench'); onPicked?.(); }}>{t('hit.ask')}</button>}
      </li>
    );
  };
  const shown = ORDER.filter((k) => (!kinds || kinds.includes(k)) && hits.some((h) => h.kind === k));
  if (flat) return <ul className="hits">{hits.slice(0, max).map(row)}</ul>;
  return (
    <div className="hit-groups">
      {shown.map((k) => {
        const hs = hits.filter((h) => h.kind === k);
        return (
          <section key={k}>
            <span className="lbl">{t(`hit.kind.${k}`)} · {hs.length}</span>
            <ul className="hits">{hs.slice(0, max).map(row)}</ul>
          </section>
        );
      })}
    </div>
  );
}
