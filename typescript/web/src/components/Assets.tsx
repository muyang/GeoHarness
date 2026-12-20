import { useMemo, useState } from 'react';
import { useI18n } from '../i18n/index.ts';
import { useCards, type CardMeta } from '../lib/data.ts';
import { useApp } from '../lib/store.ts';
import { setAsset, toggleFavorite, useFavorites } from '../lib/favorites.ts';
import { href } from '../lib/router.ts';
import { useSearch } from '../lib/search.ts';
import { TypeTag } from './bits.tsx';
import { Icon } from './Icon.tsx';

/** A card the canvas can place: a callable card, or a solution with steps. */
export const usable = (c: CardMeta) => (!!c.invocable && c.invocable.binding.protocol !== 'catalog' && c.type !== 'workflow') || (c.type === 'workflow' && (c.workflow?.steps.length ?? 0) > 0);
/** A card read as a data source on the canvas (no inputs). */
export const isData = (c?: CardMeta) => !!c?.invocable && c.invocable.inputs.length === 0 && c.type !== 'workflow';
const matches = (c: CardMeta, needle: string) => [...Object.values(c.discoverable.name), ...c.discoverable.keywords, c.id].join(' ').toLowerCase().includes(needle);

/**
 * The session's assets: the user's favourite products, ticked to take part in this task. A ticked card goes with
 * every message (the planner prefers it where its contract fits) and is offered over the canvas to drop in. One
 * search covers the favourites and the whole market: a market card is added (favourited and ticked) in one click.
 */
export function AssetsPanel() {
  const { t, pick, lang } = useI18n();
  const { assets = [] } = useApp();
  const favs = useFavorites();
  const cards = useCards();
  const [q, setQ] = useState('');
  const needle = q.trim().toLowerCase();
  // Ticked ones first, then the other favourites.
  const mine = useMemo(() => [...new Set([...assets, ...favs])].map((id) => cards.get(id)).filter((c): c is CardMeta => !!c && (!needle || matches(c, needle))), [assets, favs, cards, needle]);
  // Beyond the favourites: the platform's one search, cards only.
  const { res } = useSearch(q, { kinds: ['card'], limit: 30, lang });
  const market = (res?.hits ?? []).map((h) => cards.get(h.id)).filter((c): c is CardMeta => !!c && !favs.includes(c.id) && !assets.includes(c.id));
  /** Tick (or untick) a card for this task; a market card becomes a favourite as well, so it stays at hand. */
  const tick = (c: CardMeta, on: boolean) => {
    setAsset(c.id, on);
    if (on && !favs.includes(c.id)) void toggleFavorite(c.id, true).catch(() => {});
  };
  const row = (c: CardMeta, fromMarket = false) => {
    const on = assets.includes(c.id);
    return (
      <label key={c.id} className={`asset-row ${on ? 'on' : ''}`} title={fromMarket ? t('as.addMarket') : c.id}>
        <input type="checkbox" checked={on} onChange={(e) => tick(c, e.target.checked)} />
        <TypeTag type={isData(c) ? 'data' : c.type} /><span className="asset-n">{pick(c.discoverable.name).text || c.id}</span>
      </label>
    );
  };
  return (
    <div className="assets">
      <div className="row assets-top">
        <input type="search" autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('as.searchPh')} aria-label={t('as.searchPh')} />
        <a className="linkbtn xs" href={href('market')}>{t('as.findMore')} →</a>
      </div>
      {mine.length > 0 && <span className="lbl"><Icon name="star" size={11} /> {t('as.favs')} · {mine.length}</span>}
      {mine.map((c) => row(c))}
      {!mine.length && !needle && <p className="xs muted">{t('as.noFavs')}</p>}
      {needle && !mine.length && !market.length && <p className="xs muted">{t('as.noMatch', { q })}</p>}
      {market.length > 0 && <span className="lbl">{t('as.inMarket')} · {market.length}</span>}
      {market.slice(0, 40).map((c) => row(c, true))}
    </div>
  );
}
