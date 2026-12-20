/** The history of conversations. */
import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n/index.ts';
import { useApp } from '../../lib/store.ts';
import { deleteSession, openSession, pinSession, refreshSessions, renameSession, useSessions, type SessionBrief } from '../../lib/sessions.ts';
import { href } from '../../lib/router.ts';
import { Icon } from '../../components/Icon.tsx';

/** Saved chat sessions of the current project: new, search, open, rename, pin, delete. */
export function SessionsRail({ pid, onHide, onOpened }: { pid: string; onHide: () => void; onOpened: () => void }) {
  const { t } = useI18n();
  const all = useSessions();
  const { session } = useApp();
  const [q, setQ] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [err, setErr] = useState('');
  useEffect(() => { const h = setTimeout(() => void refreshSessions(pid, q), 200); return () => clearTimeout(h); }, [q, pid]);
  const today = new Date().toISOString().slice(0, 10);
  const groups: [string, SessionBrief[]][] = [
    [t('ss.pinned'), all.filter((x) => x.pinned)],
    [t('ss.today'), all.filter((x) => !x.pinned && x.updatedAt.slice(0, 10) === today)],
    [t('ss.earlier'), all.filter((x) => !x.pinned && x.updatedAt.slice(0, 10) !== today)],
  ];
  const act = (f: () => Promise<unknown>) => { setErr(''); f().catch((e) => setErr((e as Error).message)); };
  return (
    <>
      <div className="pane-h">
        <span className="lbl"><Icon name="history" size={14} />{t('ss.title')}</span>
        <span className="grow" />
        <button className="iconbtn sm" onClick={onHide} aria-label={t('wb.hidePane')} title={t('wb.hidePane')}><Icon name="collapse" size={15} /></button>
      </div>
      <div className="sect stack-s" style={{ paddingBottom: 8 }}>
        <input type="search" value={q} onChange={(e) => setQ(e.target.value)} placeholder={t('ss.search')} aria-label={t('ss.search')} />
        {err && <span className="xs" style={{ color: 'var(--bad)' }}>{err}</span>}
      </div>
      <div className="scroll sesslist">
        {!all.length && <p className="xs muted" style={{ padding: '8px 14px' }}>{q ? t('ss.noMatch') : t('ss.none')}</p>}
        {groups.filter(([, xs]) => xs.length).map(([g, xs]) => (
          <div key={g} className="stack-s" style={{ gap: 2 }}>
            <span className="lbl" style={{ padding: '8px 14px 2px' }}>{g}</span>
            {xs.map((x) => (
              <div key={x.id} className={`sess ${session?.id === x.id ? 'on' : ''}`}>
                {editing === x.id ? (
                  <form className="row" style={{ gap: 4, flex: 1 }} onSubmit={(e) => { e.preventDefault(); setEditing(null); act(() => renameSession(x.id, name)); }}>
                    <input autoFocus value={name} onChange={(e) => setName(e.target.value)} onBlur={() => setEditing(null)} onKeyDown={(e) => { if (e.key === 'Escape') setEditing(null); }} aria-label={t('ss.rename')} />
                  </form>
                ) : (
                  <button className="sess-open" onClick={() => act(async () => { if (session?.id !== x.id) await openSession(x.id, pid); onOpened(); })} title={x.title}>
                    <span className="sess-t">{x.title}</span>
                    <span className="xs muted">{relTime(x.updatedAt, t)}{x.runs ? ` · ${t('ss.runs', { n: x.runs })}` : ''}{x.by ? ` · ${x.by}` : ''}</span>
                  </button>
                )}
                <span className="sess-acts">
                  <button className="iconbtn xs" onClick={() => act(() => pinSession(x.id, !x.pinned))} aria-label={x.pinned ? t('ss.unpin') : t('ss.pin')} title={x.pinned ? t('ss.unpin') : t('ss.pin')}><Icon name="pin" size={12} /></button>
                  <button className="iconbtn xs" onClick={() => { setEditing(x.id); setName(x.title); }} aria-label={t('ss.rename')} title={t('ss.rename')}><Icon name="edit" size={12} /></button>
                  <a className="iconbtn xs" href={href('runs', 'session', x.id)} aria-label={t('ss.history')} title={t('ss.history')}><Icon name="runs" size={12} /></a>
                  <button className="iconbtn xs" onClick={() => { if (confirm(t('ss.confirmDelete', { name: x.title }))) act(() => deleteSession(x.id, pid)); }} aria-label={t('ss.delete')} title={t('ss.delete')}><Icon name="trash" size={12} /></button>
                </span>
              </div>
            ))}
          </div>
        ))}
      </div>
    </>
  );
}

export function relTime(iso: string, t: (k: string, v?: Record<string, string | number>) => string) {
  const m = Math.round((Date.now() - Date.parse(iso)) / 60000);
  if (m < 1) return t('ss.justNow');
  if (m < 60) return t('ss.minAgo', { n: m });
  if (m < 1440) return t('ss.hAgo', { n: Math.round(m / 60) });
  return iso.slice(0, 10);
}
