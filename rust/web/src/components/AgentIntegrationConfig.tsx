import { useEffect, useRef, useState } from 'react';
import { getLang, translate, useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { Spinner } from './bits.tsx';

type Slot = 'sdg' | 'satellite';
type Source = 'settings' | 'environment' | null;

interface AgentConfigHealth {
  ok: boolean | null;
  latencyMs?: number;
  checkedAt?: string;
  error?: string | null;
}

interface AgentConfigView {
  slot: Slot;
  configured: boolean;
  source: Source;
  id: string;
  name: string;
  kind: string;
  url: string;
  agentId?: string | null;
  apiKeyConfigured: boolean;
  bearerTokenConfigured: boolean;
  bearerTokenExpiresAt?: number | null;
  bearerUser?: string | null;
  health?: AgentConfigHealth | null;
}

function formatEpoch(seconds: number): string {
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? String(seconds) : date.toLocaleString();
}

function originOf(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    return url.origin;
  } catch {
    return null;
  }
}

/**
 * Settings-page configuration for the two external agent integrations.
 * Credentials are write-only: the server stores them in a 0600 file and never
 * returns their values, only whether they are configured.
 *
 * The Geo-SDG card acquires the 239 short-lived SSO token through the 239 SSO
 * authorization popup. The popup uses 138 SSO for login and posts the token
 * back to this page; the admin still saves the form to persist it.
 */
export function AgentIntegrationConfig({ slot, admin }: { slot: Slot; admin: boolean }) {
  const { t } = useI18n();
  const [st, setSt] = useState<AgentConfigView | null>(null);
  const [url, setUrl] = useState('');
  const [agentId, setAgentId] = useState('satellite');
  const [apiKey, setApiKey] = useState('');
  const [bearerToken, setBearerToken] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');
  const [ssoBusy, setSsoBusy] = useState(false);
  const [ssoNotice, setSsoNotice] = useState('');
  const [pendingTokenExpiresAt, setPendingTokenExpiresAt] = useState<number | null>(null);
  const [pendingTokenUser, setPendingTokenUser] = useState<string | null>(null);
  const authPopup = useRef<Window | null>(null);
  const authOrigin = useRef<string | null>(null);
  const ssoPoll = useRef<number | null>(null);

  const stopSsoPoll = () => {
    if (ssoPoll.current != null) {
      window.clearInterval(ssoPoll.current);
      ssoPoll.current = null;
    }
  };

  const apply = (view: AgentConfigView) => {
    setSt(view);
    setUrl(view.url ?? '');
    setAgentId(view.agentId || 'satellite');
    setPendingTokenExpiresAt(null);
    setPendingTokenUser(null);
    setSsoNotice('');
  };

  const load = async () => {
    setErr('');
    try {
      apply(await api<AgentConfigView>(`/agent/config/${slot}`));
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  useEffect(() => {
    void load();
  }, [slot]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (slot !== 'sdg') return;
      const expected = authOrigin.current;
      const popup = authPopup.current;
      if (!expected || event.origin !== expected) return;
      const source = event.source as Window | null;
      if (popup && source && source !== popup) return;
      const data = event.data as Record<string, unknown> | null;
      if (!data || data.type !== 'sdg:agent-sso-token') return;

      stopSsoPoll();
      setSsoBusy(false);
      if (data.ok !== true) {
        const detail = typeof data.error === 'string' && data.error ? ` (${data.error})` : '';
        setErr(translate(getLang(), 'agentcfg.sdg.ssoFailed', { detail }));
        return;
      }
      const token = typeof data.token === 'string' ? data.token.trim() : '';
      if (!token) {
        setErr(translate(getLang(), 'agentcfg.sdg.ssoFailed', { detail: '' }));
        return;
      }
      let expiresAt: number | null = null;
      if (typeof data.expires_at === 'number' && Number.isFinite(data.expires_at) && data.expires_at > 0) {
        expiresAt = Math.floor(data.expires_at);
      } else if (typeof data.expires_in === 'number' && Number.isFinite(data.expires_in) && data.expires_in > 0) {
        expiresAt = Math.floor(Date.now() / 1000 + data.expires_in);
      }
      let userName = '';
      if (data.user && typeof data.user === 'object') {
        const user = data.user as Record<string, unknown>;
        const display = typeof user.display_name === 'string' ? user.display_name.trim() : '';
        const id = typeof user.id === 'string' ? user.id.trim() : '';
        userName = display && id ? `${display} (${id})` : display || id;
      }
      setErr('');
      setBearerToken(token);
      setPendingTokenExpiresAt(expiresAt);
      setPendingTokenUser(userName || null);
      setSsoNotice(translate(getLang(), 'agentcfg.sdg.ssoSuccess', {
        user: userName || translate(getLang(), 'agentcfg.sdg.ssoNoUser'),
        time: expiresAt ? formatEpoch(expiresAt) : '—',
      }));
      try {
        popup?.close();
      } catch {
        // The browser may already have closed it.
      }
      authPopup.current = null;
      authOrigin.current = null;
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      stopSsoPoll();
      try {
        authPopup.current?.close();
      } catch {
        // Ignore a popup that was already closed.
      }
      authPopup.current = null;
      authOrigin.current = null;
    };
  }, [slot]);

  const startSso = () => {
    const authErr = (key: string) => setErr(translate(getLang(), key));
    setErr('');
    setSsoNotice('');
    const base = url.trim().replace(/\/+$/, '');
    if (!base) {
      authErr('agentcfg.sdg.ssoUrlRequired');
      return;
    }
    const origin = originOf(base);
    if (!origin) {
      authErr('agentcfg.sdg.ssoUrlInvalid');
      return;
    }
    const popup = window.open(
      `${base}/agent-sso-token.html?origin=${encodeURIComponent(window.location.origin)}`,
      'sdg-sso-auth',
      'width=620,height=760',
    );
    if (!popup) {
      authErr('agentcfg.sdg.ssoPopupBlocked');
      return;
    }
    authPopup.current = popup;
    authOrigin.current = origin;
    setSsoBusy(true);
    stopSsoPoll();
    ssoPoll.current = window.setInterval(() => {
      if (!authPopup.current || authPopup.current.closed) {
        stopSsoPoll();
        setSsoBusy(false);
        authPopup.current = null;
        authOrigin.current = null;
      }
    }, 800);
  };

  const save = async () => {
    setBusy(true);
    setErr('');
    try {
      const body: Record<string, unknown> = { url: url.trim() };
      if (slot === 'satellite') body.agentId = agentId.trim() || 'satellite';
      if (apiKey.trim()) body.apiKey = apiKey.trim();
      if (bearerToken.trim()) {
        body.bearerToken = bearerToken.trim();
        if (slot === 'sdg') {
          if (pendingTokenExpiresAt) body.bearerTokenExpiresAt = pendingTokenExpiresAt;
          if (pendingTokenUser) body.bearerUser = pendingTokenUser;
        }
      }
      apply(await api<AgentConfigView>(`/agent/config/${slot}`, body, 'PUT'));
      setApiKey('');
      setBearerToken('');
      setSsoNotice('');
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!confirm(t('agentcfg.removeConfirm'))) return;
    setBusy(true);
    setErr('');
    try {
      apply(await api<AgentConfigView>(`/agent/config/${slot}`, undefined, 'DELETE'));
      setApiKey('');
      setBearerToken('');
      setSsoNotice('');
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const hint = slot === 'sdg' ? 'agentcfg.sdg.hint' : 'agentcfg.sat.hint';
  const keyLabel = slot === 'sdg' ? 'agentcfg.sdg.keyLabel' : 'agentcfg.sat.appKeyLabel';
  const keySet = slot === 'sdg' ? 'agentcfg.sdg.keySet' : 'agentcfg.sat.appKeySet';
  const keyMissing = slot === 'sdg' ? 'agentcfg.sdg.keyMissing' : 'agentcfg.sat.appKeyMissing';
  const bearerSet = slot === 'sdg' ? 'agentcfg.sdg.bearerSet' : 'agentcfg.sat.bearerSet';
  const bearerMissing = slot === 'sdg' ? 'agentcfg.sdg.bearerMissing' : 'agentcfg.sat.bearerMissing';
  const placeholder = slot === 'sdg'
    ? 'http://192.168.100.239:8093'
    : 'http://192.168.100.240:5173';
  const canSave = Boolean(st) && url.trim() !== ''
    && (st!.apiKeyConfigured || apiKey.trim() !== '')
    && (st!.bearerTokenConfigured || bearerToken.trim() !== '');
  const tokenExpiresAt = st?.bearerTokenExpiresAt ?? null;
  const tokenExpired = tokenExpiresAt != null && tokenExpiresAt * 1000 < Date.now();

  return (
    <div className="stack-s">
      <p className="small muted">{t(hint)}</p>
      {!st ? <span className="small muted"><Spinner /> …</span> : (
        <div className="stack-s">
          <span className="small">
            {st.configured ? (
              st.health?.ok === true
                ? <span className="ok-t">● {t('agentcfg.reachable')}</span>
                : st.health?.ok === false
                  ? <span className="bad-t" title={st.health.error ?? ''}>● {t('agentcfg.unreachable')}</span>
                  : <span className="warn-t">● {t('agentcfg.healthUnknown')}</span>
            ) : <span className="warn-t">● {t('agentcfg.notConfigured')}</span>}
            {st.url && <span className="mono xs muted" style={{ marginLeft: 6 }}>{st.url}</span>}
            <button type="button" className="linkbtn xs" style={{ marginLeft: 8 }} onClick={() => void load()}>{t('agentcfg.refresh')}</button>
          </span>
          <span className="small">
            {st.apiKeyConfigured
              ? <span className="ok-t">✓ {t(keySet)}</span>
              : <span className="warn-t">{t(keyMissing)}</span>}
            <span style={{ marginLeft: 10 }}>
              {st.bearerTokenConfigured
                ? <span className="ok-t">✓ {t(bearerSet)}</span>
                : <span className="warn-t">{t(bearerMissing)}</span>}
            </span>
          </span>
          {slot === 'sdg' && st.bearerTokenConfigured && tokenExpiresAt != null && (
            <span className={tokenExpired ? 'small bad-t' : 'small muted'}>
              {t(tokenExpired ? 'agentcfg.sdg.tokenExpired' : 'agentcfg.sdg.tokenExpires', {
                time: formatEpoch(tokenExpiresAt),
              })}
            </span>
          )}
          {slot === 'sdg' && st.bearerUser && (
            <span className="xs muted">{t('agentcfg.sdg.authorizedAs', { user: st.bearerUser })}</span>
          )}
          {st.source && <span className="xs muted">{t(`agentcfg.source.${st.source}`)}</span>}
        </div>
      )}
      {admin && st && (
        <div className="stack-s">
          <div className="grid2">
            <label className="fld">
              <span className="l">{t('agentcfg.endpoint')}</span>
              <input className="mono" value={url} onChange={(e) => setUrl(e.target.value)} placeholder={placeholder} />
            </label>
            {slot === 'satellite' && (
              <label className="fld">
                <span className="l">{t('agentcfg.agentId')}</span>
                <input value={agentId} onChange={(e) => setAgentId(e.target.value)} placeholder="satellite" />
              </label>
            )}
            <label className="fld">
              <span className="l">{t(keyLabel)}</span>
              <input
                type="password"
                autoComplete="new-password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={st.apiKeyConfigured ? t('agentcfg.keepSecret') : ''}
              />
            </label>
            {slot === 'satellite' && (
              <label className="fld">
                <span className="l">{t('agentcfg.sat.bearerLabel')}</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={bearerToken}
                  onChange={(e) => setBearerToken(e.target.value)}
                  placeholder={st.bearerTokenConfigured ? t('agentcfg.keepSecret') : ''}
                />
              </label>
            )}
          </div>
          {slot === 'sdg' && (
            <div className="fld">
              <span className="l">{t('agentcfg.sdg.bearerLabel')}</span>
              <div className="row" style={{ gap: 6 }}>
                <input
                  type="password"
                  autoComplete="new-password"
                  style={{ flex: 1, minWidth: 0 }}
                  value={bearerToken}
                  onChange={(e) => {
                    setBearerToken(e.target.value);
                    setPendingTokenExpiresAt(null);
                    setPendingTokenUser(null);
                    setSsoNotice('');
                  }}
                  placeholder={st.bearerTokenConfigured ? t('agentcfg.keepSecret') : ''}
                />
                <button type="button" className="btn sm" disabled={busy || ssoBusy} onClick={startSso}>
                  {ssoBusy ? <Spinner /> : null}
                  {t(ssoBusy ? 'agentcfg.sdg.ssoBusy' : 'agentcfg.sdg.ssoButton')}
                </button>
              </div>
              <span className="xs muted">{t('agentcfg.sdg.ssoHelp')}</span>
              {ssoNotice && <span className="small ok-t" role="status">{ssoNotice}</span>}
            </div>
          )}
          <div className="row" style={{ gap: 6 }}>
            <button type="button" className="btn sm pri" disabled={busy || ssoBusy || !canSave} onClick={() => void save()}>
              {busy ? <Spinner /> : null}{t('agentcfg.save')}
            </button>
            {st.source === 'settings' && (
              <button type="button" className="btn sm ghost" disabled={busy || ssoBusy} onClick={() => void remove()}>
                {t('agentcfg.remove')}
              </button>
            )}
          </div>
        </div>
      )}
      {err && <span className="small bad-t">{err}</span>}
    </div>
  );
}
