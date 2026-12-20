import { useEffect, useState } from 'react';
import { api } from '../lib/api.ts';
import { useI18n } from '../i18n/index.ts';
import { stamp } from '../lib/time';

interface System {
  version: string; node: string; startedAt: string; served: 'api' | 'api+web';
  store: { file: string; bytes: number; savedAt: string | null };
  counts: Record<'users' | 'projects' | 'tasks' | 'runs' | 'cards' | 'cases', number>;
  backups: { hours: number; keep: number; list: { name: string; at: string; bytes: number }[] };
}
const mb = (b: number) => (b >= 1e6 ? `${(b / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(b / 1e3))} kB`);

/** The deployment: version, what the store holds, and its backups (server/backup.ts). */
export function SystemPanel({ onOk, onError }: { onOk: (m: string) => void; onError: (m: string) => void }) {
  const { t, lang } = useI18n();
  const [sys, setSys] = useState<System | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => { api<System>('/admin/system').then(setSys).catch((e) => onError((e as Error).message)); }, []);
  if (!sys) return <p className="muted">{t('common.loading')}</p>;
  const when = (iso: string | null) => (iso ? stamp(iso) : '—');
  async function backup() {
    setBusy(true);
    try { const r = await api<System>('/admin/backups', {}); setSys(r); onOk(t('adm.sys.backedUp', { name: r.backups.list[0]?.name ?? '' })); }
    catch (e) { onError((e as Error).message); } finally { setBusy(false); }
  }
  const counts: [string, number][] = [['adm.sys.users', sys.counts.users], ['adm.sys.projects', sys.counts.projects], ['adm.sys.tasks', sys.counts.tasks], ['adm.sys.runs', sys.counts.runs], ['adm.sys.cards', sys.counts.cards], ['adm.sys.cases', sys.counts.cases]];
  return (
    <div className="stack">
      <section className="card pad-l stack" aria-label={t('adm.tab.system')}>
        <div><h2>{t('adm.tab.system')}</h2><p className="small muted">{t('adm.sys.hint')}</p></div>
        <table className="tbl" style={{ maxWidth: 620 }}>
          <tbody>
            <tr><th scope="row">{t('adm.sys.version')}</th><td className="tnum">{sys.version} · Node {sys.node.replace(/^v/, '')} · {t(sys.served === 'api+web' ? 'adm.sys.servedBoth' : 'adm.sys.servedApi')}</td></tr>
            <tr><th scope="row">{t('adm.sys.started')}</th><td>{when(sys.startedAt)}</td></tr>
            <tr><th scope="row">{t('adm.sys.store')}</th><td><code>{sys.store.file}</code> · {mb(sys.store.bytes)} · {t('adm.sys.saved', { when: when(sys.store.savedAt) })}</td></tr>
            <tr><th scope="row">{t('adm.sys.holds')}</th><td className="small">{counts.map(([k, n]) => `${n.toLocaleString(lang)} ${t(k)}`).join(' · ')}</td></tr>
          </tbody>
        </table>
      </section>
      <section className="card pad-l stack" aria-label={t('adm.sys.backups')}>
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'flex-start', gap: 12, flexWrap: 'wrap' }}>
          <div style={{ flex: '1 1 320px' }}>
            <h2>{t('adm.sys.backups')}</h2>
            <p className="small muted">{sys.backups.hours > 0 ? t('adm.sys.backupsHint', { hours: sys.backups.hours, keep: sys.backups.keep }) : t('adm.sys.backupsOff', { keep: sys.backups.keep })}</p>
          </div>
          <button className="btn" disabled={busy} onClick={backup}>{t('adm.sys.backupNow')}</button>
        </div>
        {sys.backups.list.length === 0 ? <p className="small muted">{t('adm.sys.noBackups')}</p> : (
          <div style={{ overflowX: 'auto' }}>
            <table className="tbl" style={{ minWidth: 480 }}>
              <thead><tr><th>{t('pt.when')}</th><th>{t('adm.sys.file')}</th><th style={{ textAlign: 'right' }}>{t('adm.sys.size')}</th></tr></thead>
              <tbody>{sys.backups.list.map((b) => <tr key={b.name}><td style={{ whiteSpace: 'nowrap' }}>{when(b.at)}</td><td><code>{b.name}</code></td><td className="tnum" style={{ textAlign: 'right' }}>{mb(b.bytes)}</td></tr>)}</tbody>
            </table>
          </div>
        )}
        <p className="xs muted">{t('adm.sys.restore')}</p>
      </section>
    </div>
  );
}
