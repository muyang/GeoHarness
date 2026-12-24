import { useEffect, useState } from 'react';
import type { GeoCardType } from '../../../shared/schema/index.ts';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { useKg, type CardMeta } from '../lib/data.ts';
import { update, useApp } from '../lib/store.ts';
import { go, href } from '../lib/router.ts';
import { LevelBar, TypeTag } from '../components/bits.tsx';
import { Icon } from '../components/Icon.tsx';
import { loadCases, type CaseInfo } from '../components/CaseRun.tsx';
import { Pager } from '../components/Pager.tsx';
import { toggleFavorite, useFavorites } from '../lib/favorites.ts';
import './case.css';

const TYPES: (GeoCardType | 'all')[] = ['all', 'data', 'operator', 'model', 'workflow', 'skill', 'agent', 'knowledge'];
const THEMES = ['all', 'geospatial', 'environmental', 'social', 'economic'] as const;

export function Marketplace({ initialType }: { initialType?: GeoCardType | 'all' } = {}) {
  const { t, pick, num, lang } = useI18n();
  const kg = useKg();
  const [q, setQ] = useState('');
  const [type, setType] = useState<GeoCardType | 'all'>(initialType && TYPES.includes(initialType) ? initialType : 'all');
  const [source, setSource] = useState('all');
  const [level, setLevel] = useState(0);
  const [theme, setTheme] = useState<(typeof THEMES)[number]>('all');
  const [res, setRes] = useState<{ cards: CardMeta[]; concepts: string[]; related: string[] } | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [page, setPage] = useState(1);
  const [size, setSize] = useState(() => Number(localStorage.getItem('gh.market.pageSize')) || 48);
  const favs = useFavorites();
  const [favOnly, setFavOnly] = useState(false);
  const shown = res ? (favOnly ? res.cards.filter((c) => favs.includes(c.id)) : res.cards) : [];
  const [caseIds, setCaseIds] = useState<Set<string>>(new Set());
  const [cases, setCases] = useState<CaseInfo[]>([]);
  useEffect(() => { loadCases().then((cs) => { setCaseIds(new Set(cs.map((c) => c.workflowId))); setCases(cs); }); }, []);
  useEffect(() => setPage(1), [q, type, source, level, favOnly, theme, size]);
  const pages = Math.max(1, Math.ceil(shown.length / size));
  const cur = Math.min(page, pages);
  const goPage = (p: number) => { setPage(p); document.querySelector('.market')?.scrollIntoView({ behavior: 'smooth', block: 'start' }); };
  const pager = <Pager page={cur} size={size} total={shown.length} onPage={goPage} onSize={(n) => { setSize(n); localStorage.setItem('gh.market.pageSize', String(n)); }} />;

  useEffect(() => {
    const ctl = setTimeout(() => {
      // A theme is a kind of data: choosing one shows data cards.
      const p = new URLSearchParams({ type: theme !== 'all' ? 'data' : type, source, level: String(level), theme });
      if (q.trim()) p.set('q', q.trim());
      api<typeof res>(`/cards?view=list&${p}`).then(setRes, (e) => setErr(e.message));
    }, 180);
    return () => clearTimeout(ctl);
  }, [q, type, source, level, theme]);

  const label = (id: string) => pick(kg.get(id)?.label).text || id;
  const packageCases = cases.filter((item) => item.kind === 'package' && item.package?.hasStory);
  const shownPackages = packageCases.filter((item) => {
    const query = q.trim().toLowerCase();
    if (!query) return true;
    return [item.title?.en, item.title?.['zh-CN'], item.subtitle?.en, item.subtitle?.['zh-CN'], item.question?.en, item.question?.['zh-CN'], item.package?.profile, item.package?.region]
      .filter(Boolean)
      .some((text) => String(text).toLowerCase().includes(query));
  });
  const packagesVisible = shownPackages.length > 0 && (type === 'workflow' || type === 'all') && !favOnly;

  function useInCanvas(c: CardMeta) {
    update((st) => ({ canvasAdd: [...(st.canvasAdd ?? []), c.id] }));
    go('workbench');
  }

  return (
    <>
      <div className="head">
        <div><h1>{t('mk.title')}</h1><p>{t('mk.subtitle')}</p></div>
        <a className="btn pri" href={href('register')}><Icon name="register" size={14} />{t('nav.register')}</a>
      </div>
      {err && <div className="notice bad">{t('common.error', { msg: err })}</div>}

      <section className="panel">
        <div className="body stack" style={{ gap: 10 }}>
          <div className="filters">
            <div className="search">
              <Icon name="search" size={15} />
              <label className="sr" htmlFor="mq">{t('mk.search')}</label>
              <input id="mq" type="search" value={q} placeholder={t('mk.search')} onChange={(e) => setQ(e.target.value)} />
            </div>
            <select aria-label={t('mk.source')} value={source} onChange={(e) => setSource(e.target.value)} style={{ width: 160, height: 36 }}>
              <option value="all">{t('mk.source')}: {t('mk.all')}</option>
              <option value="public">{t('source.public')}</option>
              <option value="third_party">{t('source.third_party')}</option>
              <option value="local">{t('source.local')}</option>
            </select>
            <select aria-label={t('mk.level')} value={level} onChange={(e) => setLevel(Number(e.target.value))} style={{ width: 180, height: 36 }}>
              {[0, 1, 2, 3, 4].map((l) => <option key={l} value={l}>{l === 0 ? `${t('mk.level')}: ${t('mk.all')}` : t('level.n', { n: l, name: t(`level.${l}`) })}</option>)}
            </select>
          </div>
          <div className="row" role="group" aria-label={t('rg.type')} style={{ gap: 6 }}>
            {TYPES.map((ty) => <button key={ty} className="chip" aria-pressed={type === ty} onClick={() => { setType(ty); if (ty !== 'all' && ty !== 'data') setTheme('all'); }}>{ty === 'all' ? t('mk.all') : ty === 'workflow' ? t('mk.casesChip') : t(`type.${ty}`)}</button>)}
            <span className="vsep" />
            <button className="chip" aria-pressed={favOnly} onClick={() => setFavOnly(!favOnly)} title={t('as.marketHint')}><Icon name="star" size={12} /> {t('as.myFavs')}{favs.length ? ` · ${favs.length}` : ''}</button>
          </div>
          {(type === 'all' || type === 'data') && (
            <div className="row" role="group" aria-label={t('mk.theme.title')} style={{ gap: 6 }}>
              <span className="xs muted">{t('mk.theme.title')}</span>
              {THEMES.map((th) => <button key={th} className="chip" aria-pressed={theme === th} onClick={() => { setTheme(th); if (th !== 'all') setType('data'); }}>{t(`mk.theme.${th}`)}</button>)}
            </div>
          )}
          {res && (res.concepts.length > 0 || res.related.length > 0) && (
            <div className="row small">
              {res.concepts.length > 0 && <><span className="muted">{t('mk.concepts')}:</span>{res.concepts.map((c) => <span key={c} className="tag ok">{label(c)}</span>)}</>}
              {res.related.length > 0 && <><span className="muted" style={{ marginLeft: 8 }}>{t('mk.related')}:</span>{res.related.map((c) => <span key={c} className="tag warn">~ {label(c)}</span>)}</>}
            </div>
          )}
        </div>
      </section>

      {packagesVisible && (
        <section className="case-market" aria-label={t('mk.casePackages')}>
          <div className="row between">
            <div>
              <h2>{t('mk.casePackages')} <span className="case-pkg-count">{t('mk.casePackagesCount', { n: shownPackages.length })}</span></h2>
              <p className="small muted">{t('mk.casePackagesHint')}</p>
            </div>
          </div>
          <div className="case-pkg-grid">
            {shownPackages.map((item) => {
              const pkg = item.package!;
              const title = pick(item.title).text;
              const subtitle = pick(item.subtitle).text;
              const question = pick(item.question).text;
              const tags = Array.isArray(pkg.tags) ? pkg.tags.filter((tag): tag is string => typeof tag === 'string') : [];
              const benchHref = href('story', item.id, pkg.landing || item.chapters[0]?.id || 'bench');
              return (
                <article key={item.id} className="case-pkg-card">
                  <div className="row between">
                    <span className="tag info">{t('mk.casePackage')} {pkg.schemaVersion ?? pkg.storyVersion ?? ''}</span>
                    {pkg.trust?.level && <span className="tag ok">{String(pkg.trust.level)}</span>}
                  </div>
                  <h3>{title}</h3>
                  {subtitle && <p className="small muted">{subtitle}</p>}
                  {question && <p className="case-pkg-question small">{question}</p>}
                  <div className="case-pkg-tags">
                    {!!pkg.region && <span className="tag">{String(pkg.region)}</span>}
                    {tags.slice(0, 3).map((tag) => <span key={tag} className="tag">{tag}</span>)}
                    {pkg.rerunEngine && <span className="tag">{pkg.rerunEngine}</span>}
                  </div>
                  <footer className="row" style={{ gap: 6, marginTop: 'auto' }}>
                    <a className="btn sm" href={href('story', item.id)}>{t('mk.openStory')}</a>
                    <a className="btn sm pri" href={benchHref}>{t('mk.openBench')}</a>
                  </footer>
                </article>
              );
            })}
          </div>
        </section>
      )}

      <div className="market solo">
        <div className="stack">
          {!res ? <p className="muted">{t('common.loading')}</p> : (
            <>
              <p className="small muted" aria-live="polite">{t('mk.count', { n: shown.length })} · {favOnly ? t('as.marketHint') : t('mk.pickHint3')}</p>
              {shown.length > size && pager}
              <div className="cards" aria-label={t('mk.title')}>
                {shown.slice((cur - 1) * size, cur * size).map((c) => {
                  const name = pick(c.discoverable.name);
                  const node = c.discoverable.provider.node;
                  return (
                    <article key={c.id} className="card gcard" onClick={(e) => { if (!(e.target as HTMLElement).closest('button,a')) go('card', c.id); }}>
                      <div className="row between">
                        <span className="row" style={{ gap: 4 }}><TypeTag type={c.type} />{c.type === 'workflow' && <span className="tag info">{caseIds.has(c.id) ? t('mk.caseTag') : t('mk.solution')}</span>}{c.status !== 'public' && <span className="tag warn">{t(`cardstatus.${c.status}`)}</span>}</span>
                        <span className="row xs muted" style={{ gap: 5 }}>
                          {c.live && <span className={`dot ${c.live.availability === 'online' ? 'ok' : c.live.availability === 'busy' ? 'warn' : 'bad'}`} title={t(`live.${c.live.availability}`)} />}
                          {c.invocable?.binding.protocol === 'catalog' ? t('mk.catalogOnly') : node}
                        </span>
                      </div>
                      <h3 lang={name.fallback ? name.lang : undefined}><a href={href('card', c.id)} className="plain">{name.text}</a></h3>
                      <p className="small muted sum">{pick(c.discoverable.summary).text}</p>
                      {c.via && c.via.length > 0 && <span className="xs muted">GeoKG: {c.via.map((v) => (v.startsWith('~') ? '~' + label(v.slice(1)) : label(v))).join(', ')}</span>}
                      {/* One footer for every card: what it is on its own line, then the actions at fixed places
                          (favourite at the left edge, details at the right), whatever the text above wraps to. */}
                      <footer className="gcard-foot">
                        <span className="gcard-meta"><LevelBar level={c.level} /><span className="xs muted ellip">{t(`source.${c.source}`)} · {t('mk.runs', { n: num(c.evaluation.runs) })}</span></span>
                        <span className="gcard-acts">
                          <FavButton id={c.id} on={favs.includes(c.id)} />
                          {c.invocable && c.invocable.binding.protocol !== 'catalog' && c.type !== 'workflow' && c.type !== 'data' && (
                            <button className="iconbtn sm" onClick={() => useInCanvas(c)} title={t('gc.useInCanvas')} aria-label={t('gc.useInCanvas')}><Icon name="canvas" size={14} /></button>
                          )}
                          <a className="btn sm gcard-go" href={href('card', c.id)}>{c.type === 'data' ? <Icon name="map" size={13} /> : <Icon name="info" size={13} />}{t('mk.details')}</a>
                        </span>
                      </footer>
                    </article>
                  );
                })}
              </div>
              {pager}
            </>
          )}
        </div>

      </div>

    </>
  );
}

/** Star a card: favourites are listed in the market ("My favourites"), on the canvas, and can be selected as session assets. */
export function FavButton({ id, on, label }: { id: string; on: boolean; label?: boolean }) {
  const { t } = useI18n();
  const [err, setErr] = useState('');
  return (
    <button className={`${label ? 'btn sm' : 'iconbtn sm'} favbtn ${on ? 'on' : ''}`} aria-pressed={on} title={err || t(on ? 'as.unfav' : 'as.fav')} aria-label={t(on ? 'as.unfav' : 'as.fav')}
      onClick={() => { setErr(''); toggleFavorite(id, !on).catch((e) => setErr((e as Error).message)); }}>
      <Icon name="star" size={14} />{label && (on ? t('as.faved') : t('as.fav'))}
    </button>
  );
}
