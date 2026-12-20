import { useEffect, useState } from 'react';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { Spinner } from './bits.tsx';

interface AutogisStatus { reachable: boolean; url?: string; token_configured?: boolean; version?: string; worker_alive?: boolean; error?: string; cards: number }

/** AutoGIS (Tsinghua) connection: the bridge node and the token the analysis service asks for. Write-only. */
export function AutogisConfig({ admin }: { admin: boolean }) {
  const { t } = useI18n();
  const [st, setSt] = useState<AutogisStatus | null>(null);
  const [token, setToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  useEffect(() => { api<AutogisStatus>('/autogis/status').then(setSt, (e) => setErr((e as Error).message)); }, []);
  const save = async (clear = false) => {
    setBusy(true); setErr('');
    try { setSt(await api<AutogisStatus>('/autogis/account', clear ? {} : { token: token.trim() }, 'PUT')); setToken(''); }
    catch (e) { setErr((e as Error).message); } finally { setBusy(false); }
  };
  return (
    <div className="stack-s">
      <p className="small muted">{t('autogis.hint')}</p>
      {!st ? <span className="small muted"><Spinner /> …</span> : (
        <div className="stack-s">
          <span className="small">{st.reachable ? <span className="ok-t">● {t('autogis.bridgeUp', { n: st.cards })}</span> : <span className="bad-t">● {t('autogis.bridgeDown')}</span>} <span className="mono xs muted">{st.url}</span></span>
          <span className="small">{st.token_configured ? <span className="ok-t">✓ {t('autogis.tokenSet')}</span> : <span className="warn-t">{t('autogis.noToken')}</span>}</span>
        </div>
      )}
      {admin && (
        <label className="fld"><span className="l">{t('autogis.token')}</span>
          <input type="password" autoComplete="new-password" value={token} onChange={(e) => setToken(e.target.value)} />
        </label>
      )}
      {admin && (
        <div className="row" style={{ gap: 6 }}>
          <button className="btn sm pri" disabled={busy || !token.trim()} onClick={() => save()}>{busy ? <Spinner /> : null}{t('autogis.save')}</button>
          {st?.token_configured && <button className="btn sm ghost" disabled={busy} onClick={() => save(true)}>{t('autogis.remove')}</button>}
        </div>
      )}
      {err && <span className="small bad-t">{err}</span>}
    </div>
  );
}
