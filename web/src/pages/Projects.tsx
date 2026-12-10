import { useEffect, useState, type FormEvent } from 'react';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { refreshSession, selectProject, useSession, type Project, type ProjectRole } from '../lib/session.ts';
import { go } from '../lib/router.ts';
import { keepCommand, pendingConnect } from '../lib/team.ts';
import { Icon } from '../components/Icon.tsx';
import { ConnectCommand, PlanCard, WorkspacesPanel } from '../components/Workspaces.tsx';

export type Stats = Record<string, { sessions: number; runs: number; cards: number; lastActive?: string }>;

const ROLES: ProjectRole[] = ['owner', 'editor', 'viewer'];
const stamp = (iso: string) => iso.slice(0, 16).replace('T', ' ');

/** A few members as initials, the rest as a count. */
export function Avatars({ p, max = 5 }: { p: Project; max?: number }) {
  return (
    <span className="avatars" aria-label={p.members.map((m) => m.name).join(', ')}>
      {p.members.slice(0, max).map((m) => <span key={m.userId} title={m.name}>{m.name.slice(0, 1).toUpperCase()}</span>)}
      {p.members.length > max && <span className="more">+{p.members.length - max}</span>}
    </span>
  );
}

/** The current project's members: roles, removing, leaving, and adding by user name (owners). */
export function MembersTab({ p, onError }: { p: Project; onError: (m: string) => void }) {
  const { t } = useI18n();
  const s = useSession();
  const [who, setWho] = useState('');
  const [role, setRole] = useState<ProjectRole>('editor');
  const owner = p.myRole === 'owner';
  const act = (f: () => Promise<unknown>) => f().then(refreshSession).catch((e) => onError((e as Error).message));
  return (
    <section className="card pad-l stack" aria-label={t('hub.tab.members')}>
      <div className="row between"><h2>{t('hub.tab.members')} <span className="count">{p.members.length}</span></h2></div>
      <table className="tbl">
        <thead><tr><th>{t('pj.member')}</th><th>{t('pj.role')}</th><th /></tr></thead>
        <tbody>{p.members.map((m) => (
          <tr key={m.userId}>
            <td><span className="row" style={{ gap: 8 }}><span className="avatar sm" aria-hidden="true">{m.name.slice(0, 1).toUpperCase()}</span>{m.name}{m.userId === s.user?.id ? ` (${t('pj.you')})` : ''}</span></td>
            <td>{owner ? (
              <select className="role-sel" aria-label={t('pj.role')} value={m.role} onChange={(e) => act(() => api(`/projects/${p.id}/members`, { name: m.name, role: e.target.value }))}>
                {ROLES.map((r) => <option key={r} value={r}>{t(`pj.role.${r}`)}</option>)}
              </select>) : <span className="tag">{t(`pj.role.${m.role}`)}</span>}</td>
            <td className="num">{(owner || m.userId === s.user?.id) && <button className="btn sm danger" onClick={() => act(() => api(`/projects/${p.id}/members/${m.userId}`, undefined, 'DELETE'))}>{m.userId === s.user?.id ? t('pj.leave') : t('pj.remove')}</button>}</td>
          </tr>
        ))}</tbody>
      </table>
      {owner && (
        <form className="row" style={{ alignItems: 'flex-end' }} onSubmit={(e) => { e.preventDefault(); act(async () => { await api(`/projects/${p.id}/members`, { name: who, role }); setWho(''); }); }}>
          <label className="fld" style={{ flex: 1 }}><span className="l">{t('pj.addMember')}</span><input value={who} onChange={(e) => setWho(e.target.value)} placeholder={t('pj.userPh')} /></label>
          <label className="fld"><span className="l">{t('pj.role')}</span><select value={role} onChange={(e) => setRole(e.target.value as ProjectRole)}>{ROLES.map((r) => <option key={r} value={r}>{t(`pj.role.${r}`)}</option>)}</select></label>
          <button className="btn" disabled={!who.trim()}>{t('pj.add')}</button>
        </form>
      )}
      <dl className="roles">
        {ROLES.map((r) => <div key={r}><dt><span className="tag">{t(`pj.role.${r}`)}</span></dt><dd className="small muted">{t(`hub.role.${r}`)}</dd></div>)}
      </dl>
    </section>
  );
}

/** Where the current project's work is kept, and what the account's plan allows. */
export function WorkspacesTab({ p, onError }: { p: Project; onError: (m: string) => void }) {
  const { t } = useI18n();
  return (
    <>
      <section className="card pad-l stack" aria-label={t('ws.title')}>
        <WorkspacesPanel projectId={p.id} owner={p.myRole === 'owner'} editor={p.myRole !== 'viewer'} onError={onError} />
        <p className="xs muted">{t('hub.wsHint')}</p>
      </section>
      <PlanCard />
    </>
  );
}

/** Name and description, the project's own LLM and quota, and deleting or leaving the project. */
export function SettingsTab({ p, onError }: { p: Project; onError: (m: string) => void }) {
  const { t } = useI18n();
  const s = useSession();
  const owner = p.myRole === 'owner';
  const [nm, setNm] = useState(p.name);
  const [desc, setDesc] = useState(p.description ?? '');
  const [saved, setSaved] = useState(false);
  const act = (f: () => Promise<unknown>) => f().then(refreshSession).catch((e) => onError((e as Error).message));
  const dirty = nm !== p.name || desc !== (p.description ?? '');
  return (
    <>
      <section className="card pad-l stack" aria-label={t('hub.about')}>
        <h2>{t('hub.about')}</h2>
        {owner ? (
          <form className="stack-s" onSubmit={(e) => { e.preventDefault(); act(async () => { await api(`/projects/${p.id}`, { name: nm, description: desc }, 'PUT'); setSaved(true); }); }}>
            <label className="fld"><span className="l">{t('pj.name')}</span><input value={nm} onChange={(e) => { setNm(e.target.value); setSaved(false); }} /></label>
            <label className="fld"><span className="l">{t('pj.description')}</span><textarea rows={2} value={desc} onChange={(e) => { setDesc(e.target.value); setSaved(false); }} /></label>
            <div className="row" style={{ gap: 8 }}>
              <button className="btn sm pri" disabled={!nm.trim() || !dirty}>{t('common.save')}</button>
              {saved && !dirty && <span className="xs ok-text"><Icon name="check" size={12} /> {t('hub.saved')}</span>}
            </div>
          </form>
        ) : (
          <div className="stack-s">
            <b>{p.name}</b>
            <p className="small muted">{p.description || t('hub.noDesc')}</p>
            <span className="xs muted">{t('hub.ownerOnly')}</span>
          </div>
        )}
      </section>
      <section className="card pad-l stack" aria-label={t('pj.settings')}>
        <div><h2>{t('pj.settings')}</h2><p className="small muted">{t('pj.settingsHint')}</p></div>
        <ProjectLlm id={p.id} owner={owner} admin={s.user?.role === 'admin'} onError={onError} />
      </section>
      <section className="card pad-l stack danger-zone" aria-label={t('hub.danger')}>
        <h2>{t('hub.danger')}</h2>
        <div className="row between">
          <span className="small muted">{t(owner ? 'hub.deleteHint' : 'hub.leaveHint')}</span>
          {owner
            ? <button className="btn sm danger" onClick={() => { if (confirm(t('pj.confirmDelete', { name: p.name }))) act(() => api(`/projects/${p.id}`, undefined, 'DELETE')); }}><Icon name="trash" size={13} />{t('pj.delete')}</button>
            : <button className="btn sm danger" onClick={() => act(() => api(`/projects/${p.id}/members/${s.user!.id}`, undefined, 'DELETE'))}>{t('pj.leave')}</button>}
        </div>
      </section>
    </>
  );
}

/** Every project the user belongs to: create one, switch between them; admins also manage users here. */
export function AllProjectsTab({ stats, onError, onChanged }: { stats: Stats; onError: (m: string) => void; onChanged: () => void }) {
  const { t } = useI18n();
  const s = useSession();
  const [name, setName] = useState('');
  const [where, setWhere] = useState<'cloud' | 'local'>('cloud');
  const [cmd, setCmd] = useState<string | null>(() => pendingConnect(s.projectId));
  const create = (e: FormEvent) => {
    e.preventDefault();
    api('/projects', { name, workspace: { kind: where } })
      .then(async (p) => { await refreshSession(); keepCommand(p.id, p.command ?? null); setName(''); setCmd(p.command ?? null); selectProject(p.id); onChanged(); })
      .catch((x) => onError((x as Error).message));
  };
  const close = () => { keepCommand('', null); setCmd(null); };
  const list = [...s.projects].sort((a, b) => Number(b.id === s.projectId) - Number(a.id === s.projectId));
  return (
    <>
      <form className="card pad-l stack-s" onSubmit={create} aria-label={t('pj.new')}>
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <label className="fld" style={{ flex: 1 }}><span className="l">{t('pj.new')}</span><input id="new-project" value={name} onChange={(e) => setName(e.target.value)} placeholder={t('pj.namePh')} /></label>
          <div className="fld"><span className="l">{t('pj.where')}</span>
            <div className="seg" role="radiogroup" aria-label={t('pj.where')}>
              {(['cloud', 'local'] as const).map((k) => <button type="button" key={k} role="radio" aria-checked={where === k} aria-pressed={where === k} onClick={() => setWhere(k)}><Icon name={k === 'cloud' ? 'globe' : 'folder'} size={13} />{t(`pj.where.${k}`)}</button>)}
            </div>
          </div>
          <button className="btn pri" disabled={!name.trim()}><Icon name="plus" size={14} />{t('pj.create')}</button>
        </div>
        <span className="xs muted">{t(`pj.where.hint.${where}`)}</span>
      </form>
      {cmd && <ConnectCommand command={cmd} onClose={close} />}
      <div className="pj-grid">
        {list.map((p) => {
          const st = stats[p.id];
          const cur = p.id === s.projectId;
          return (
            <article key={p.id} className={`card pj-tile ${cur ? 'on' : ''}`} aria-label={p.name}>
              <div className="row between" style={{ alignItems: 'flex-start' }}>
                <div className="stack-s" style={{ gap: 3, minWidth: 0 }}>
                  <div className="row" style={{ gap: 6 }}><b className="ellip">{p.name}</b>{cur && <span className="tag ok">{t('pj.current')}</span>}</div>
                  <span className="xs muted">{t(`pj.role.${p.myRole}`)} · {p.members.length === 1 ? t('hub.oneMember') : t('hub.nMembers', { n: p.members.length })}</span>
                </div>
                <Avatars p={p} max={4} />
              </div>
              <p className="small muted pj-desc">{p.description || t('hub.noDesc')}</p>
              {st && (
                <div className="row xs muted pstats">
                  <span><Icon name="chat" size={12} />{t('pj.sessions', { n: st.sessions })}</span>
                  <span><Icon name="runs" size={12} />{t('pj.runs', { n: st.runs })}</span>
                  <span><Icon name="register" size={12} />{t('pj.cards', { n: st.cards })}</span>
                </div>
              )}
              <div className="row between">
                <span className="xs muted">{st?.lastActive ? t('pj.lastActive', { when: stamp(st.lastActive) }) : ''}</span>
                {cur
                  ? <button className="btn sm" onClick={() => go('project', 'tasks')}>{t('hub.openTasks')}</button>
                  : <button className="btn sm pri" onClick={() => { selectProject(p.id); go('project', 'tasks'); }}>{t('pj.switch')}</button>}
              </div>
            </article>
          );
        })}
      </div>
      {s.user?.role === 'admin' && <Users onError={onError} />}
    </>
  );
}

function Users({ onError }: { onError: (m: string) => void }) {
  const { t } = useI18n();
  const [users, setUsers] = useState<{ id: string; name: string; role: string; createdAt: string; plan: string }[]>([]);
  const load = () => api('/users').then((r) => setUsers(r.users)).catch((e) => onError(e.message));
  useEffect(() => { void load(); }, []);
  return (
    <section className="card pad-l stack">
      <h2>{t('pj.users')}</h2>
      <p className="small muted">{t('pj.usersHint')}</p>
      <table className="tbl">
        <thead><tr><th>{t('pj.member')}</th><th>{t('pj.siteRole')}</th><th>{t('pj.plan')}</th><th>{t('pj.joined')}</th></tr></thead>
        <tbody>{users.map((u) => (
          <tr key={u.id}>
            <td>{u.name}</td>
            <td><select aria-label={t('pj.siteRole')} value={u.role} onChange={(e) => api(`/users/${u.id}`, { role: e.target.value }, 'PUT').then(load).catch((x) => onError(x.message))}>
              {['admin', 'reviewer', 'member'].map((r) => <option key={r} value={r}>{t(`role.${r}`)}</option>)}
            </select></td>
            <td><select aria-label={t('pj.plan')} value={u.plan} onChange={(e) => api(`/users/${u.id}/plan`, { plan: e.target.value }, 'PUT').then(load).catch((x) => onError(x.message))}>
              {['free', 'pro', 'team'].map((r) => <option key={r} value={r}>{t(`plan.tier.${r}`)}</option>)}
            </select></td>
            <td className="xs muted">{u.createdAt.slice(0, 10)}</td>
          </tr>
        ))}</tbody>
      </table>
    </section>
  );
}

interface PSettings { llm: { provider?: string; model?: string }; keys: Record<string, string>; quota: { runsPerDay?: number }; usage: { runs24h: number } }

/** The project's own LLM (provider, model, key) and its run quota. Keys are write-only. */
function ProjectLlm({ id, owner, admin, onError }: { id: string; owner: boolean; admin: boolean; onError: (m: string) => void }) {
  const { t } = useI18n();
  const [st, setSt] = useState<PSettings | null>(null);
  const [providers, setProviders] = useState<{ id: string; label: string }[]>([]);
  const [prov, setProv] = useState('');
  const [model, setModel] = useState('');
  const [key, setKey] = useState('');
  const [quota, setQuota] = useState('');
  useEffect(() => {
    api<PSettings>(`/projects/${id}/settings`).then((r) => { setSt(r); setProv(r.llm.provider ?? ''); setModel(r.llm.model ?? ''); setQuota(r.quota.runsPerDay ? String(r.quota.runsPerDay) : ''); }).catch((e) => onError(e.message));
    api<{ llm: { providers: { id: string; label: string }[] } }>('/settings').then((r) => setProviders(r.llm.providers)).catch(() => {});
  }, [id]);
  const put = (body: unknown) => api<PSettings>(`/projects/${id}/settings`, body, 'PUT').then((r) => { setSt(r); setKey(''); }).catch((e) => onError(e.message));
  if (!st) return null;
  return (
    <div className="stack">
      <div className="grid2">
        <label className="fld"><span className="l">{t('pj.llmProvider')}</span>
          <select disabled={!owner} value={prov} onChange={(e) => setProv(e.target.value)}>
            <option value="">{t('pj.serverDefault')}</option>
            {providers.map((x) => <option key={x.id} value={x.id}>{x.label}{st.keys[x.id] ? ` · ${t('pj.ownKey')}` : ''}</option>)}
          </select>
        </label>
        <label className="fld"><span className="l">{t('pj.llmModel')}</span><input disabled={!owner || !prov} value={model} onChange={(e) => setModel(e.target.value)} placeholder={t('pj.modelPh')} /></label>
      </div>
      {owner && <button className="btn sm" style={{ alignSelf: 'flex-start' }} onClick={() => put({ llm: { provider: prov, model } })}>{t('common.save')}</button>}
      {owner && prov && (
        <div className="row" style={{ alignItems: 'flex-end' }}>
          <label className="fld" style={{ flex: 1 }}><span className="l">{t('pj.key', { provider: prov })}{st.keys[prov] && <span className="muted"> · {t('pj.keySet', { hint: st.keys[prov] })}</span>}</span>
            <input type="password" autoComplete="new-password" value={key} onChange={(e) => setKey(e.target.value)} placeholder={t('pj.keyPh')} />
          </label>
          <button className="btn sm pri" disabled={!key.trim()} onClick={() => put({ key: { provider: prov, key } })}>{t('pj.saveKey')}</button>
          {st.keys[prov] && <button className="btn sm ghost" onClick={() => put({ key: { provider: prov, key: null } })}>{t('pj.removeKey')}</button>}
        </div>
      )}
      <div className="row small" style={{ alignItems: 'flex-end', borderTop: '1px solid var(--border)', paddingTop: 10 }}>
        <span>{t('pj.usage', { n: st.usage.runs24h })}{st.quota.runsPerDay ? ` / ${st.quota.runsPerDay}` : ` · ${t('pj.noQuota')}`}</span>
        {admin && <>
          <label className="fld"><span className="l">{t('pj.quota')}</span><input type="number" min={0} value={quota} onChange={(e) => setQuota(e.target.value)} style={{ width: 110 }} /></label>
          <button className="btn sm" onClick={() => put({ quota: { runsPerDay: quota ? Number(quota) : null } })}>{t('common.save')}</button>
        </>}
      </div>
    </div>
  );
}
