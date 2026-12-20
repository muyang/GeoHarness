import { useEffect, useMemo, useState } from 'react';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { go, href } from '../lib/router.ts';
import { useSession } from '../lib/session.ts';
import { newSession, openSession, refreshSessions, useSessions } from '../lib/sessions.ts';
import { noteBoard } from '../lib/team.ts';
import { Icon } from '../components/Icon.tsx';
import { relTime } from './workbench/Sessions.tsx';
import { TaskBoard } from './Board.tsx';

interface TeamTask { id: string; title: string; status: string; assignee?: string; assigneeName?: string; createdByName: string; updatedAt: string; mine: boolean; progress: { fraction: number; parts: number }; parts: { status: string }[] }
type Filter = 'all' | 'mine' | 'review' | 'team';
type Row = { key: string; team: boolean; title: string; sub: string; stage: string; tone: string; who: string; mine: boolean; review: boolean; at: string; id: string; canHand: boolean };

/**
 * Tasks (a tab of Project & team): a project is a body of work made of tasks. A task starts as a chat: one session,
 * one question, explored or answered by one person. When it grows, it becomes work: a team task, split into parts
 * that members take, run and merge. "Team" opens the board where team tasks are split, claimed, run
 * and merged (the only place they are managed).
 */
export function Tasks({ team: board = false, id }: { team?: boolean; id?: string }) {
  const { t } = useI18n();
  const s = useSession();
  const pid = s.projectId;
  const sessions = useSessions();
  const [team, setTeam] = useState<TeamTask[]>([]);
  const [f0, setF0] = useState<Filter>('all');
  const f: Filter = board ? 'team' : f0;
  const setF = (k: Filter) => { if (k === 'team') go('project', 'tasks', 'team'); else { setF0(k); if (board) go('project', 'tasks'); } };
  const [q, setQ] = useState('');
  const [note, setNote] = useState<{ ok: boolean; text: string; to?: string } | null>(null);
  const loadTeam = () => api<{ tasks: TeamTask[]; me: string }>('/board').then((d) => { setTeam(d.tasks); noteBoard(d); }).catch(() => {});
  useEffect(() => { void refreshSessions(pid); void loadTeam(); }, [pid]);

  const rows = useMemo<Row[]>(() => {
    const own = sessions.map((x): Row => {
      const st = x.lastStatus ?? (x.goal ? 'task' : 'talk');
      return { key: `s:${x.id}`, id: x.id, team: false, title: x.title, at: x.updatedAt, mine: x.userId === s.user?.id, review: x.lastStatus === 'succeeded',
        sub: [x.goal?.replace(/^indicator\./, ''), x.area, x.runs ? t('tk.runs', { n: x.runs }) : ''].filter(Boolean).join(' · '),
        stage: t(`tk.st.${st}`), tone: st === 'accepted' ? 'ok' : st === 'succeeded' ? 'info' : st === 'failed' || st === 'rejected' ? 'bad' : '', who: x.by ?? s.user?.name ?? '', canHand: !!x.goal && x.userId === s.user?.id };
    });
    const shared = team.map((x): Row => ({ key: `t:${x.id}`, id: x.id, team: true, title: x.title, at: x.updatedAt, mine: x.mine, review: x.status === 'review' || x.parts.some((p) => p.status === 'review'),
      sub: x.parts.length ? t('tk.parts', { done: x.parts.filter((p) => p.status === 'done').length, n: x.parts.length }) : '',
      stage: t(`bd.st.${x.status}`), tone: x.status === 'done' ? 'ok' : x.status === 'review' ? 'info' : x.status === 'blocked' ? 'warn' : '', who: x.assigneeName ?? (x.parts.length ? x.createdByName : t('tk.unassigned')), canHand: false }));
    return [...own, ...shared].sort((a, b) => b.at.localeCompare(a.at));
  }, [sessions, team, s.user?.id]);
  const shown = rows.filter((r) => (f === 'all' || (f === 'mine' && r.mine) || (f === 'review' && r.review) || (f === 'team' && r.team)) && (!q || `${r.title} ${r.sub}`.toLowerCase().includes(q.toLowerCase())));
  const n = (k: Filter) => rows.filter((r) => k === 'all' || (k === 'mine' && r.mine) || (k === 'review' && r.review) || (k === 'team' && r.team)).length;

  const open = (id: string) => void openSession(id, pid).then(() => go('workbench')).catch((e) => setNote({ ok: false, text: (e as Error).message }));
  /** Hand a session's task and plan over to the team: it becomes a team task others can claim, split and run. */
  async function hand(r: Row) {
    setNote(null);
    try {
      const full = await api<{ task: { utterance?: string } | null; planResult: { plan?: unknown } | null }>(`/conversations/${r.id}`);
      if (!full.task || !full.planResult?.plan) { setNote({ ok: false, text: t('tk.noPlan') }); return; }
      const made = await api<{ id: string; title: string }>('/board', { title: r.title || full.task.utterance, task: full.task, plan: full.planResult.plan });
      setNote({ ok: true, text: t('tk.handed', { title: made.title }), to: made.id });
      void loadTeam();
    } catch (e) { setNote({ ok: false, text: (e as Error).message }); }
  }

  return (
    <div className="tasks stack">
      <div className="row between" style={{ gap: 12, alignItems: 'flex-start' }}>
        <p className="small muted" style={{ maxWidth: 760, margin: 0 }}>{t('tk.sub')}</p>
        <button className="btn pri" onClick={() => void newSession(pid).then(() => go('workbench'))}><Icon name="plus" size={14} />{t('tk.new')}</button>
      </div>
      <div className="row between" style={{ gap: 12, flexWrap: 'wrap' }}>
        <div className="seg" role="tablist" aria-label={t('tk.title')}>
          {(['all', 'mine', 'review', 'team'] as Filter[]).map((k) => <button key={k} role="tab" aria-selected={f === k} onClick={() => setF(k)}>{t(`tk.f.${k}`)}<span className="count">{n(k)}</span></button>)}
        </div>
        {!board && <input type="search" className="sm" style={{ width: 240 }} value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('tk.search')} aria-label={t('tk.search')} />}
      </div>
      {note && <div className={`notice ${note.ok ? 'ok' : 'bad'} small`} role="status">{note.text} {note.to && <a href={href('project', 'tasks', 'team', note.to)}>{t('tk.open')} →</a>}</div>}
      {board ? <TaskBoard id={id} /> : <div className="card tk-list">
        {!shown.length && <p className="muted small" style={{ padding: 18 }}>{t('tk.none')}</p>}
        {shown.map((r) => (
          <div key={r.key} className="tk-row">
            <span className={`tk-kind ${r.team ? 'team' : ''}`} title={t(r.team ? 'tk.team' : 'tk.private')}><Icon name={r.team ? 'team' : 'chat'} size={15} /></span>
            <div className="tk-main">
              <b className="ellip" title={r.title}>{r.title}</b>
              <span className="xs muted ellip">{[t(r.team ? 'tk.team' : 'tk.private'), r.who, r.sub, relTime(r.at, t)].filter(Boolean).join(' · ')}</span>
            </div>
            <span className={`tag ${r.tone}`}>{r.stage}</span>
            <span className="tk-acts">
              {r.team ? <a className="btn sm ghost" href={href('project', 'tasks', 'team', r.id)}><Icon name="team" size={13} />{t('tk.open')}</a> : <>
                <button className="btn sm ghost" onClick={() => open(r.id)}><Icon name="workbench" size={13} />{t('tk.open')}</button>
                {r.canHand && <button className="btn sm ghost" onClick={() => void hand(r)} title={t('tk.handover')}><Icon name="right" size={13} />{t('tk.handover')}</button>}
              </>}
            </span>
          </div>
        ))}
      </div>}
    </div>
  );
}
