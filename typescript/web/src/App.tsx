import { GlobalSearch } from './components/GlobalSearch.tsx';
import { useEffect, useState } from 'react';
import { useI18n } from './i18n/index.ts';
import { useRoute, href, go } from './lib/router.ts';
import { Workbench } from './pages/Workbench.tsx';
import { Marketplace } from './pages/Marketplace.tsx';
import { CardDetail } from './pages/CardDetail.tsx';
import { Register } from './pages/Register.tsx';
import { Runs } from './pages/Runs.tsx';
import { Network } from './pages/Network.tsx';
import { SignIn } from './pages/SignIn.tsx';
import { Reviews } from './pages/Reviews.tsx';
import { Knowledge } from './pages/Knowledge.tsx';
import { ProjectHub } from './pages/Project.tsx';
import { Account } from './pages/Account.tsx';
import { Admin } from './pages/Admin.tsx';
import { refreshSessions } from './lib/sessions.ts';
import { Icon } from './components/Icon.tsx';
import { selectProject, signOut, useSession } from './lib/session.ts';

type NavItem = { id: string; key: string; icon: string; reviewer?: boolean; admin?: boolean };
/** Work: one person's analysis (workbench), the team's shared work on it (project & team), and what has run (runs). */
/** Pages without their own sidebar entry, shown in the breadcrumb under the page they are opened from. */
const SUB: Record<string, string> = { runs: 'nav.runs', register: 'nav.register' };
const GROUPS: { key: string; items: NavItem[] }[] = [
  // Work: the workbench (one session: chat, map, canvas and results in panes), every session and team task, the team.
  { key: 'nav.g.analyze', items: [
    { id: 'workbench', key: 'nav.workbench', icon: 'workbench' },
    { id: 'project', key: 'nav.projects', icon: 'team' },
  ] },
  { key: 'nav.g.resources', items: [
    { id: 'market', key: 'nav.market', icon: 'market' },
    { id: 'kg', key: 'nav.kg', icon: 'kg' },
    { id: 'reviews', key: 'nav.reviews', icon: 'reviews', reviewer: true },
  ] },
  { key: 'nav.g.federation', items: [
    { id: 'network', key: 'nav.network', icon: 'network' },
    { id: 'admin', key: 'nav.admin', icon: 'shield', admin: true },
  ] },
];

export function App() {
  const { t, lang, setLang } = useI18n();
  const route = useRoute();
  // The former "Shared tasks" (#/board/<id>) and "Projects & people" (#/projects) pages live on in Project & team.
  // Old addresses: the board and the Tasks page now live under Project & team → Tasks.
  const old = route[0] === 'board' ? ['project', 'tasks', 'team', ...route.slice(1)]
    : route[0] === 'tasks' ? ['project', 'tasks', ...route.slice(1)]
    : route[0] === 'project' && route[1] === 'tasks' && route[2] && route[2] !== 'team' ? ['project', 'tasks', 'team', route[2]]
    : route[0] === 'projects' ? ['project', 'all'] : route;
  const [page, ...rest] = old;
  // Pages reached from another page keep that page lit: a card and Register from the Marketplace, runs and their
  // acceptance from the Workbench (they are where a workbench run is reviewed).
  const parent: Record<string, string> = { card: 'market', cases: 'market', register: 'market', canvas: 'workbench', runs: 'project' };
  const active = parent[page] ?? page;
  const session = useSession();
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem('gh.nav') === 'collapsed');
  const wb = page === 'workbench' || page === 'canvas';
  // The short-lived #/chat page is the workbench with the chat pane maximised.
  useEffect(() => { if (page === 'chat') go('workbench'); }, [page]);
  useEffect(() => {
    if (!session.user || !session.projectId) return;
    void refreshSessions(session.projectId);
  }, [session.user?.id, session.projectId]);

  if (!session.loaded) return null;
  if (!session.user) return <SignIn firstRun={session.firstRun} />;
  const reviewer = session.user.role === 'reviewer' || session.user.role === 'admin';
  const admin = session.user.role === 'admin';
  const group = GROUPS.find((g) => g.items.some((i) => i.id === active));
  const item = group?.items.find((i) => i.id === active);
  const toggle = () => { localStorage.setItem('gh.nav', collapsed ? '' : 'collapsed'); setCollapsed(!collapsed); };

  return (
    <div className={`shell ${collapsed ? 'collapsed' : ''}`}>
      <nav className="side" aria-label="Main">
        <div className="brand">
          <span className="logo"><Icon name="logo" size={17} strokeWidth={2} /></span>
          <div><b>{t('app.name')}</b><span>{t('app.tagline')}</span></div>
        </div>
        {GROUPS.map((g) => (
          <div className="navgroup" key={g.key}>
            <span className="gl">{t(g.key)}</span>
            {g.items.filter((i) => (!i.reviewer || reviewer) && (!i.admin || admin)).map((i) => (
              <a key={i.id} className="nav" href={href(i.id)} aria-current={active === i.id ? 'page' : undefined} title={collapsed ? t(i.key) : undefined}>
                <Icon name={i.icon} size={17} /><span>{t(i.key)}</span>
              </a>
            ))}
          </div>
        ))}
        <div className="spacer" />
        <div className="foot">
          <a href="/prototype/" target="_blank" rel="noreferrer"><Icon name="external" size={13} />{t('nav.prototype')}</a>
          <span className="sdk"><i aria-hidden="true" />GeoNexus SDK 1.2.0</span>
        </div>
      </nav>

      <header className="topbar">
        <button className="iconbtn" onClick={toggle} aria-label={t(collapsed ? 'nav.expand' : 'nav.collapse')} title={t(collapsed ? 'nav.expand' : 'nav.collapse')}>
          <Icon name={collapsed ? 'expand' : 'collapse'} />
        </button>
        <div className="crumb">
          {item && <span className="pi" aria-hidden="true"><Icon name={item.icon} size={15} /></span>}
          {group && <span>{t(group.key)}</span>}
          {group && <span className="sep" aria-hidden="true">/</span>}
          {item && SUB[page] ? <a href={href(item.id)}>{t(item.key)}</a> : <b>{item ? t(item.key) : ''}</b>}
          {SUB[page] && <><span className="sep" aria-hidden="true">/</span><b>{t(SUB[page])}</b></>}
          {page === 'card' && <span className="mono xs">{decodeURIComponent(rest.join('/'))}</span>}
          {page === 'project' && rest[0] && <><span className="sep" aria-hidden="true">/</span><span>{t(`hub.tab.${rest[0]}`)}</span></>}
          {page === 'account' && <><span className="pi" aria-hidden="true"><Icon name="user" size={15} /></span><b>{t('acct.title')}</b><span className="sep" aria-hidden="true">/</span><span>{t(`acct.tab.${rest[0] ?? 'profile'}`)}</span></>}
          {page === 'admin' && rest[0] && <><span className="sep" aria-hidden="true">/</span><span>{t(`adm.tab.${rest[0]}`)}</span></>}
        </div>
        <div className="grow" />
        <GlobalSearch />
        <label className="projsel" title={t('pj.label')}>
          <Icon name="folder" size={15} />
          <select aria-label={t('pj.label')} value={session.projectId} onChange={(e) => selectProject(e.target.value)}>
            {session.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </label>
        <button type="button" className="langbtn projnew" title={t('pj.new')} aria-label={t('pj.new')}
          onClick={() => { go('project', 'all'); setTimeout(() => document.getElementById('new-project')?.focus(), 80); }}><Icon name="plus" size={15} /></button>
        <button type="button" className="langbtn" lang={lang === 'en' ? 'zh-CN' : 'en'} title={t('lang.label')} aria-label={t('lang.label')}
          onClick={() => setLang(lang === 'en' ? 'zh-CN' : 'en')}>{lang === 'en' ? '中' : 'EN'}</button>
        <div className="user">
          <a className="pts" href={href('account', 'membership')} title={t('pt.chip', { level: t(`lvl.${session.user.level ?? 'explorer'}`) })}><Icon name="award" size={14} />{(session.user.points ?? 0).toLocaleString()}</a>
          <a className="acct" href={href('account')} title={t('acct.title')} aria-current={page === 'account' ? 'page' : undefined}>
            <span className="avatar" aria-hidden="true">{(session.user.displayName || session.user.name).slice(0, 1)}</span>
            <span className="who"><b>{session.user.displayName || session.user.name}</b><small>{t(`role.${session.user.role}`)} · {t(`plan.tier.${session.user.plan ?? 'free'}`)}</small></span>
          </a>
          <button className="iconbtn" onClick={() => void signOut()} aria-label={t('auth.signOut')} title={t('auth.signOut')}><Icon name="logout" /></button>
        </div>
      </header>

      <main className={`main ${wb ? 'full' : ''}`} key={session.projectId}>
        {wb && <Workbench />}
        
        {(page === 'market' || page === 'cases') && <Marketplace key={`${page}/${rest[1] ?? ''}`} initialType={page === 'cases' ? 'workflow' : (rest[0] as never)} initialQuery={page === 'market' ? rest[1] : undefined} />}
        {page === 'card' && <CardDetail id={rest.join('/')} />}
        {page === 'register' && <Register />}
        {page === 'runs' && <Runs id={rest[0] === 'session' ? rest[2] : rest[0]} session={rest[0] === 'session' ? rest[1] : undefined} />}
        {page === 'network' && <Network />}
        {page === 'reviews' && <Reviews />}
        {page === 'kg' && <Knowledge id={rest[0]} sub={rest[1]} />}
        {page === 'project' && <ProjectHub tab={rest[0]} sub={rest[1]} id={rest[2]} />}
        {page === 'account' && <Account tab={rest[0]} />}
        {page === 'admin' && <Admin tab={rest[0]} />}
      </main>
    </div>
  );
}
