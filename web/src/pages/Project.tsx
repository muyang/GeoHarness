import { useEffect, useState } from 'react';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { currentProject, useSession } from '../lib/session.ts';
import { href } from '../lib/router.ts';
import { Icon } from '../components/Icon.tsx';
import { useTeam } from '../lib/team.ts';
import { Tasks } from './Tasks.tsx';
import { AllProjectsTab, MembersTab, SettingsTab, WorkspacesTab, type Stats } from './Projects.tsx';
import { stamp } from '../lib/time';

const HUB_TABS = ['tasks', 'members', 'workspaces', 'settings', 'all'] as const;
type HubTab = (typeof HUB_TABS)[number];
const TAB_ICON: Record<HubTab, string> = { tasks: 'tasks', members: 'team', workspaces: 'folder', settings: 'settings', all: 'projects' };

/**
 * Project & team: a project is a body of work made of tasks. Its Tasks tab lists them (each a chat session, or a
 * team task once it has grown into shared work); the other tabs hold its members, workspaces and settings, and every
 * other project to switch to or create.
 */
export function ProjectHub({ tab, sub, id }: { tab?: string; sub?: string; id?: string }) {
  const { t } = useI18n();
  const s = useSession();
  const p = currentProject(s);
  const team = useTeam();
  const cur: HubTab = (HUB_TABS as readonly string[]).includes(tab ?? '') ? (tab as HubTab) : p ? 'tasks' : 'all';
  const [err, setErr] = useState('');
  const [stats, setStats] = useState<Stats>({});
  const loadStats = () => api<Stats>('/projects/stats').then(setStats).catch(() => {});
  useEffect(() => { void loadStats(); }, [s.projects.length]);
  useEffect(() => setErr(''), [cur]);
  const st = p ? stats[p.id] : undefined;
  const count: Partial<Record<HubTab, number>> = { members: p?.members.length, all: s.projects.length };

  return (
    <>
      <div className="hub">
        <div className="hub-top">
          <div className="stack-s" style={{ gap: 4, minWidth: 0 }}>
            <span className="eyebrow"><Icon name="board" size={13} />{t('nav.projects')}</span>
            {p ? <>
              <div className="row" style={{ gap: 8 }}><h1>{p.name}</h1><span className="tag">{t(`pj.role.${p.myRole}`)}</span></div>
              <p>{p.description || t('hub.subtitle')}</p>
            </> : <><h1>{t('hub.tab.all')}</h1><p>{t('hub.subtitle')}</p></>}
            {st && (
              <div className="row small pstats">
                <a href={href('project', 'tasks')}><Icon name="chat" size={13} />{t('pj.sessions', { n: st.sessions })}</a>
                <a href={href('project', 'tasks')}><Icon name="runs" size={13} />{t('pj.runs', { n: st.runs })}</a>
                <span><Icon name="register" size={13} />{t('pj.cards', { n: st.cards })}</span>
                {st.lastActive && <span className="muted">{t('pj.lastActive', { when: stamp(st.lastActive) })}</span>}
              </div>
            )}
          </div>
        </div>
        <nav className="hub-tabs" role="tablist" aria-label={t('nav.projects')}>
          {HUB_TABS.filter((k) => p || k === 'all').map((k) => (
            <a key={k} role="tab" href={href('project', k)} aria-selected={cur === k}>
              <Icon name={TAB_ICON[k]} size={14} />{t(`hub.tab.${k}`)}
              {k === 'tasks' && team.mine > 0 ? <span className="count mine" title={t('hub.mineHint')}>{t('hub.mine', { n: team.mine })}</span>
                : count[k] ? <span className="count">{count[k]}</span> : null}
            </a>
          ))}
        </nav>
      </div>
      {err && <div className="notice bad" role="alert">{err}</div>}
      {cur === 'tasks' && p && <Tasks team={sub === 'team'} id={id} />}
      {cur === 'members' && p && <MembersTab p={p} onError={setErr} />}
      {cur === 'workspaces' && p && <WorkspacesTab p={p} onError={setErr} />}
      {cur === 'settings' && p && <SettingsTab key={p.id} p={p} onError={setErr} />}
      {cur === 'all' && <AllProjectsTab stats={stats} onError={setErr} onChanged={loadStats} />}
    </>
  );
}
