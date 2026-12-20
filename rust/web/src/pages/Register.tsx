import { useEffect, useMemo, useState } from 'react';
import type { GeoCardType } from '../../../shared/schema/index.ts';
import { useI18n } from '../i18n/index.ts';
import { api } from '../lib/api.ts';
import { invalidateCards, useKg } from '../lib/data.ts';
import { href } from '../lib/router.ts';
import { LevelBar, Spinner } from '../components/bits.tsx';
import { Icon } from '../components/Icon.tsx';

interface PortRow { name: string; kind: string; geometry: string; crs: string; semantic: string; valueKind: string; unit: string }
interface ParamRow { name: string; type: string; unit: string; default: string }
interface Check { severity: 'pass' | 'warning' | 'error'; code: string; message: string; params?: Record<string, string> }

const KINDS = ['vector', 'raster', 'table', 'graph', 'scalar', 'text', 'document'];
const GEOMS = ['', 'point', 'line', 'polygon', 'any'];
const VALUES = ['', 'count', 'density', 'ratio', 'continuous', 'categorical', 'boolean', 'none'];

const blankPort = (): PortRow => ({ name: '', kind: 'vector', geometry: '', crs: 'any', semantic: '', valueKind: '', unit: '' });
const TYPE_ICON: Record<GeoCardType, string> = { data: 'data', operator: 'flask', model: 'spark', agent: 'chat', skill: 'tidy', workflow: 'canvas', knowledge: 'book' };
/** A card moves through these states: saved privately, run once in the sandbox, reviewed, then public. */
const LIFECYCLE = ['draft', 'prerelease', 'review', 'public'] as const;
/** The section of the form each contract check is about, so a section shows what is left to fix in it. */
const CHECK_SECTION: Record<string, number> = { NO_LICENSE: 1, ONE_LANGUAGE: 1, BINDING_URI: 2, NO_CRS: 2, IMPLICIT_UNIT: 2, NO_SEMANTIC: 2, NO_OUTPUT_SEMANTICS: 3, UNKNOWN_CONCEPT: 3 };

export function Register() {
  const { t } = useI18n();
  const kg = useKg();
  const [type, setType] = useState<GeoCardType>('operator');
  const [slug, setSlug] = useState('walk-service-area-mine');
  const [nameEn, setNameEn] = useState('10-minute walking service area of stops');
  const [nameZh, setNameZh] = useState('站点10分钟步行服务区');
  const [sumEn, setSumEn] = useState('Area reachable on foot along the network from each stop.');
  const [sumZh, setSumZh] = useState('沿路网从各站点步行可达的区域。');
  const [topics, setTopics] = useState('transport, accessibility');
  const [license, setLicense] = useState('');
  const [binding, setBinding] = useState('geomcp://gh-compute-01/walk-service-area@0.2.0');
  const [auth, setAuth] = useState<'public' | 'project' | 'request'>('public');
  const [inputs, setInputs] = useState<PortRow[]>([
    { name: 'stops', kind: 'vector', geometry: 'point', crs: 'any', semantic: 'transit.stop', valueKind: '', unit: '' },
    { name: 'network', kind: 'graph', geometry: '', crs: 'any', semantic: 'network.walk', valueKind: '', unit: '' },
  ]);
  const [outputs, setOutputs] = useState<PortRow[]>([{ name: 'service_area', kind: 'vector', geometry: 'polygon', crs: 'EPSG:4326', semantic: '', valueKind: 'none', unit: '' }]);
  const [params, setParams] = useState<ParamRow[]>([{ name: 'minutes', type: 'int', unit: '', default: '10' }]);
  const [outSem, setOutSem] = useState('');
  const [applic, setApplic] = useState('');
  const [criterion, setCriterion] = useState('');
  const [checks, setChecks] = useState<{ level: number; checks: Check[] } | null>(null);
  const [saved, setSaved] = useState<{ id: string; status: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ kind: 'ok' | 'bad' | 'warn'; text: string } | null>(null);

  const card = useMemo(() => {
    const port = (p: PortRow) => {
      const o: Record<string, unknown> = { name: p.name, kind: p.kind, required: true };
      if (p.geometry) o.geometry = p.geometry;
      if (p.crs) o.crs = p.crs;
      if (p.semantic) o.semantic = p.semantic;
      if (p.valueKind) o.valueKind = p.valueKind;
      if (p.unit) o.unit = p.unit;
      return o;
    };
    const c: Record<string, unknown> = {
      id: `gc:${type}/${slug}`,
      version: '0.1.0',
      type,
      source: 'local',
      status: 'draft',
      discoverable: {
        name: { en: nameEn, ...(nameZh ? { 'zh-CN': nameZh } : {}) },
        summary: { en: sumEn, ...(sumZh ? { 'zh-CN': sumZh } : {}) },
        topics: topics.split(',').map((s) => s.trim()).filter(Boolean),
        concepts: outSem ? [outSem] : [],
        keywords: [],
        coverage: {},
        provider: { id: 'me', name: 'You', node: 'local' },
        ...(license ? { license } : {}),
      },
      invocable: {
        binding: { protocol: 'geomcp', uri: binding },
        auth,
        inputs: inputs.filter((p) => p.name).map(port),
        outputs: outputs.filter((p) => p.name).map(port),
        params: params.filter((p) => p.name).map((p) => ({
          name: p.name, type: p.type, required: false,
          ...(p.unit ? { unit: p.unit } : {}),
          ...(p.default !== '' ? { default: p.type === 'int' || p.type === 'number' ? Number(p.default) : p.type === 'boolean' ? p.default === 'true' : p.default } : {}),
        })),
      },
      extensions: {},
    };
    if (outSem) c.composable = { outputSemantics: outSem, crsBehavior: 'preserve', preconditions: [], postconditions: [] };
    if (applic && criterion) c.verifiable = { applicability: { en: applic }, qualityCriteria: [{ text: { en: criterion } }], referenceCases: [], reports: [] };
    return c;
  }, [type, slug, nameEn, nameZh, sumEn, sumZh, topics, license, binding, auth, inputs, outputs, params, outSem, applic, criterion]);

  useEffect(() => {
    const h = setTimeout(() => api<{ level: number; checks: Check[] }>('/cards/validate', card).then(setChecks, () => {}), 250);
    return () => clearTimeout(h);
  }, [card]);

  const hasErrors = !checks || checks.checks.some((c) => c.severity === 'error');

  async function act(kind: 'save' | 'pre' | 'submit') {
    setBusy(true);
    setMsg(null);
    try {
      const id = card.id as string;
      if (kind === 'save') {
        await api('/cards', card);
        setSaved({ id, status: 'draft' });
        setMsg({ kind: 'ok', text: t('rg.saved', { id }) });
      } else if (kind === 'pre') {
        await api('/cards', card);
        const r = await api<{ status: string; report: { ok: boolean; issues: { message: string }[] } }>(`/cards/${encodeURIComponent(id)}/prerelease`, {});
        setSaved({ id, status: r.status });
        setMsg(r.status === 'prerelease' ? { kind: 'ok', text: t('rg.preOk') } : { kind: 'warn', text: t('rg.preFail', { msg: r.report.issues.map((i) => i.message).join('; ') }) });
      } else {
        await api(`/cards/${encodeURIComponent(id)}/submit`, {});
        setSaved({ id, status: 'review' });
        setMsg({ kind: 'ok', text: t('rg.submitted') });
      }
      invalidateCards();
    } catch (e) {
      setMsg({ kind: 'bad', text: (e as Error).message });
    } finally { setBusy(false); }
  }

  const concepts = [...kg.values()];
  const level = checks?.level ?? 0;
  const fails = checks?.checks.filter((c) => c.severity === 'error') ?? [];
  const warns = checks?.checks.filter((c) => c.severity === 'warning') ?? [];
  const toFix = (n: number) => (checks?.checks ?? []).filter((c) => c.severity !== 'pass' && CHECK_SECTION[c.code] === n);
  const conceptName = (id: string) => { const c = kg.get(id); return c ? `${c.label.en}${c.label['zh-CN'] ? ` · ${c.label['zh-CN']}` : ''}` : ''; };
  const stage = saved ? LIFECYCLE.indexOf(saved.status as (typeof LIFECYCLE)[number]) : -1;

  /** One port: what it is (name, kind, geometry, CRS) on the first line, what it means (concept, values, unit) below. */
  const PortList = ({ rows, set, out }: { rows: PortRow[]; set: (r: PortRow[]) => void; out?: boolean }) => (
    <div className="stack-s">
      {rows.length === 0 && <p className="xs muted">{t(out ? 'rg.noOutputs' : 'rg.noInputs')}</p>}
      {rows.map((r, i) => {
        const setF = (k: keyof PortRow, v: string) => set(rows.map((x, j) => (j === i ? { ...x, [k]: v } : x)));
        const known = r.semantic ? conceptName(r.semantic) : '';
        return (
          <div key={i} className="rg-port">
            <label className="pf f-name"><span>{t('rg.port.name')}</span><input value={r.name} onChange={(e) => setF('name', e.target.value)} /></label>
            <label className="pf"><span>{t('rg.port.kind')}</span><select value={r.kind} onChange={(e) => setF('kind', e.target.value)}>{KINDS.map((k) => <option key={k}>{k}</option>)}</select></label>
            <label className="pf"><span>{t('rg.port.geometry')}</span><select value={r.geometry} onChange={(e) => setF('geometry', e.target.value)}>{GEOMS.map((k) => <option key={k} value={k}>{k || '—'}</option>)}</select></label>
            <label className="pf"><span>{t('rg.port.crs')}</span><input value={r.crs} onChange={(e) => setF('crs', e.target.value)} /></label>
            <button type="button" className="iconbtn sm f-x" aria-label={t('rg.remove')} title={t('rg.remove')} onClick={() => set(rows.filter((_, j) => j !== i))}><Icon name="trash" size={14} /></button>
            <label className={`pf f-sem ${r.semantic ? '' : 'need'}`}><span>{t('rg.port.semantic')}</span><input list="concepts" value={r.semantic} placeholder={t('rg.conceptPh')} onChange={(e) => setF('semantic', e.target.value)} />{known && <em className="xs muted ellip">{known}</em>}</label>
            <label className="pf"><span>{t('rg.port.valueKind')}</span><select value={r.valueKind} onChange={(e) => setF('valueKind', e.target.value)}>{VALUES.map((k) => <option key={k} value={k}>{k || '—'}</option>)}</select></label>
            <label className="pf"><span>{t('rg.port.unit')}</span><input value={r.unit} onChange={(e) => setF('unit', e.target.value)} /></label>
          </div>
        );
      })}
      <button type="button" className="btn sm ghost" style={{ alignSelf: 'flex-start' }} onClick={() => set([...rows, { ...blankPort(), crs: out ? 'EPSG:4326' : 'any' }])}><Icon name="plus" size={13} />{t(out ? 'rg.addOutput' : 'rg.addInput')}</button>
    </div>
  );

  return (
    <>
      <div className="head">
        <div><h1>{t('rg.title')}</h1><p>{t('rg.subtitle')}</p></div>
        <a className="btn" href={href('market')}>← {t('rg.back')}</a>
      </div>
      <datalist id="concepts">{concepts.map((c) => <option key={c.id} value={c.id}>{c.label.en} / {c.label['zh-CN']}</option>)}</datalist>

      {/* The four levels a GeoCard can reach, and what each one unlocks. */}
      <ol className="rg-levels" aria-label={t('rg.levels')}>
        {[1, 2, 3, 4].map((n) => (
          <li key={n} className={level >= n ? 'done' : level + 1 === n ? 'cur' : ''}>
            <a href={`#rg-${n}`} onClick={(e) => { e.preventDefault(); document.getElementById(`rg-${n}`)?.scrollIntoView({ behavior: 'smooth', block: 'start' }); }}>
              <span className="rg-num">{level >= n ? <Icon name="check" size={12} strokeWidth={2.4} /> : n}</span>
              <span><b>{t(`level.${n}`)}</b><em>{t(`rg.unlock.${n}`)}</em></span>
            </a>
          </li>
        ))}
      </ol>

      <div className="rg">
        <form className="rg-main" onSubmit={(e) => { e.preventDefault(); act('save'); }}>
          <Section level={level} issues={toFix(1)} n={1} title={t('level.1')} hint={t('rg.sec.1')}>
            <div className="fld">
              <span className="l">{t('rg.type')}</span>
              <div className="rg-types" role="radiogroup" aria-label={t('rg.type')}>
                {(['data', 'operator', 'model', 'agent', 'skill', 'workflow', 'knowledge'] as const).map((k) => (
                  <button key={k} type="button" role="radio" aria-checked={type === k} className={type === k ? 'on' : ''} onClick={() => setType(k)}><Icon name={TYPE_ICON[k]} size={15} />{t(`type.${k}`)}</button>
                ))}
              </div>
            </div>
            <div className="grid2">
              <label className="fld"><span className="l">{t('rg.id')}</span><input value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase().replace(/[^a-z0-9._-]/g, '-'))} /><span className="mono xs muted">gc:{type}/{slug}</span></label>
              <label className="fld"><span className="l">{t('rg.license')}</span><input value={license} placeholder="e.g. MIT, CC-BY-4.0, ODbL-1.0" onChange={(e) => setLicense(e.target.value)} /></label>
              <label className="fld"><span className="l">{t('rg.nameEn')}</span><input lang="en" value={nameEn} onChange={(e) => setNameEn(e.target.value)} /></label>
              <label className="fld"><span className="l">{t('rg.nameZh')}</span><input lang="zh-CN" value={nameZh} onChange={(e) => setNameZh(e.target.value)} /></label>
              <label className="fld"><span className="l">{t('rg.summaryEn')}</span><textarea lang="en" rows={2} value={sumEn} onChange={(e) => setSumEn(e.target.value)} /></label>
              <label className="fld"><span className="l">{t('rg.summaryZh')}</span><textarea lang="zh-CN" rows={2} value={sumZh} onChange={(e) => setSumZh(e.target.value)} /></label>
            </div>
            <label className="fld"><span className="l">{t('rg.topics')}</span><input value={topics} onChange={(e) => setTopics(e.target.value)} /></label>
          </Section>

          <Section level={level} issues={toFix(2)} n={2} title={t('level.2')} hint={t('rg.sec.2')}>
            <div className="grid2">
              <label className="fld"><span className="l">{t('rg.binding')}</span><input className="mono" value={binding} onChange={(e) => setBinding(e.target.value)} /></label>
              <label className="fld"><span className="l">{t('rg.auth')}</span><select value={auth} onChange={(e) => setAuth(e.target.value as typeof auth)}>{(['public', 'project', 'request'] as const).map((a) => <option key={a} value={a}>{t(`rg.auth.${a}`)}</option>)}</select></label>
            </div>
            <div className="rg-sub"><h3>{t('rg.inputs')} <span className="count">{inputs.length}</span></h3>{PortList({ rows: inputs, set: setInputs })}</div>
            <div className="rg-sub"><h3>{t('rg.outputs')} <span className="count">{outputs.length}</span></h3>{PortList({ rows: outputs, set: setOutputs, out: true })}</div>
            <div className="rg-sub">
              <h3>{t('rg.params')} <span className="count">{params.length}</span></h3>
              {params.length > 0 && (
                <div className="rg-params">
                  <span className="pf-h">{t('rg.port.name')}</span><span className="pf-h">{t('rg.param.type')}</span><span className="pf-h">{t('rg.port.unit')}</span><span className="pf-h">{t('rg.param.default')}</span><span />
                  {params.map((p, i) => {
                    const setF = (k: keyof ParamRow, v: string) => setParams(params.map((x, j) => (j === i ? { ...x, [k]: v } : x)));
                    const needUnit = (p.type === 'int' || p.type === 'number') && !p.unit;
                    return (
                      <div key={i} className="rg-prow">
                        <input aria-label={t('rg.port.name')} value={p.name} onChange={(e) => setF('name', e.target.value)} />
                        <select aria-label={t('rg.param.type')} value={p.type} onChange={(e) => setF('type', e.target.value)}>{['int', 'number', 'string', 'boolean', 'enum'].map((k) => <option key={k}>{k}</option>)}</select>
                        <input aria-label={t('rg.port.unit')} className={needUnit ? 'need' : ''} placeholder={needUnit ? t('rg.unitPh') : ''} value={p.unit} onChange={(e) => setF('unit', e.target.value)} />
                        <input aria-label={t('rg.param.default')} value={p.default} onChange={(e) => setF('default', e.target.value)} />
                        <button type="button" className="iconbtn sm" aria-label={t('rg.remove')} title={t('rg.remove')} onClick={() => setParams(params.filter((_, j) => j !== i))}><Icon name="trash" size={14} /></button>
                      </div>
                    );
                  })}
                </div>
              )}
              <button type="button" className="btn sm ghost" style={{ alignSelf: 'flex-start' }} onClick={() => setParams([...params, { name: '', type: 'number', unit: '', default: '' }])}><Icon name="plus" size={13} />{t('rg.addParam')}</button>
            </div>
          </Section>

          <Section level={level} issues={toFix(3)} n={3} title={t('level.3')} hint={t('rg.sec.3')}>
            <label className={`fld ${outSem ? '' : 'need'}`}>
              <span className="l">{t('rg.outSem')}</span>
              <input list="concepts" value={outSem} placeholder={t('rg.conceptPh')} onChange={(e) => setOutSem(e.target.value)} />
              {outSem && conceptName(outSem) ? <span className="xs muted">GeoKG: {conceptName(outSem)}</span> : <span className="xs" style={{ color: 'var(--warn)' }}>{t('rg.outSemHint')}</span>}
            </label>
          </Section>

          <Section level={level} issues={toFix(4)} n={4} title={t('level.4')} hint={t('rg.sec.4')} optional>
            <div className="grid2">
              <label className="fld"><span className="l">{t('rg.applicability')}</span><textarea rows={2} value={applic} placeholder={t('rg.applicPh')} onChange={(e) => setApplic(e.target.value)} /></label>
              <label className="fld"><span className="l">{t('rg.criterion')}</span><textarea rows={2} value={criterion} placeholder={t('rg.critPh')} onChange={(e) => setCriterion(e.target.value)} /></label>
            </div>
          </Section>
        </form>

        <aside className="rg-side">
          <section className="card pad stack-s" aria-labelledby="rg-checks">
            <div className="row between"><h2 id="rg-checks">{t('rg.checks')}</h2>{checks && <LevelBar level={checks.level} />}</div>
            {checks && <span className="small muted">{t('rg.levelNow', { level: t('level.n', { n: checks.level, name: t(`level.${checks.level}`) }) })}</span>}
            {checks && (
              <div className="row xs" style={{ gap: 6 }}>
                {fails.length > 0 && <span className="tag bad">{t('rg.nFail', { n: fails.length })}</span>}
                {warns.length > 0 && <span className="tag warn">{t('rg.nWarn', { n: warns.length })}</span>}
                <span className="tag ok">{t('rg.nPass', { n: checks.checks.length - fails.length - warns.length })}</span>
              </div>
            )}
            <ul className="rg-checks small">
              {[...fails, ...warns, ...(checks?.checks.filter((c) => c.severity === 'pass') ?? [])].map((c, i) => (
                <li key={i} className={c.severity}>
                  <span className={`tag ${c.severity === 'pass' ? 'ok' : c.severity === 'warning' ? 'warn' : 'bad'}`}>{t(`rg.sev.${c.severity}`)}</span>
                  <span>{t(`cc.${c.code}`, c.params) !== `cc.${c.code}` ? t(`cc.${c.code}`, c.params) : c.message}</span>
                </li>
              ))}
            </ul>
          </section>

          <section className="card pad stack-s" aria-labelledby="rg-pub">
            <h2 id="rg-pub">{t('rg.publish')}</h2>
            {msg && <div className={`notice ${msg.kind}`} role="status">{msg.text}</div>}
            <ol className="rg-steps">
              <li className={stage >= 0 ? 'done' : 'cur'}>
                <span className="rg-num">{stage >= 0 ? <Icon name="check" size={12} strokeWidth={2.4} /> : 1}</span>
                <div><b>{t('rg.saveDraft')}</b><p className="xs muted">{t('rg.step.save')}</p>
                  <button type="button" className="btn sm" disabled={busy || !checks || checks.checks.some((c) => c.code === 'SCHEMA')} onClick={() => act('save')}><Icon name="save" size={13} />{t('rg.saveDraft')}</button></div>
              </li>
              <li className={stage >= 1 ? 'done' : stage === 0 ? 'cur' : ''}>
                <span className="rg-num">{stage >= 1 ? <Icon name="check" size={12} strokeWidth={2.4} /> : 2}</span>
                <div><b>{t('rg.prerelease')}</b><p className="xs muted">{t('rg.step.pre')}</p>
                  <button type="button" className="btn sm" disabled={busy || hasErrors} onClick={() => act('pre')}>{busy ? <Spinner /> : <Icon name="play" size={13} />}{t('rg.prerelease')}</button>
                  {hasErrors && <span className="xs muted">{t('rg.lockedHint')}</span>}</div>
              </li>
              <li className={stage >= 2 ? 'done' : stage === 1 ? 'cur' : ''}>
                <span className="rg-num">{stage >= 2 ? <Icon name="check" size={12} strokeWidth={2.4} /> : 3}</span>
                <div><b>{t('rg.submit')}</b><p className="xs muted">{t('rg.step.submit')}</p>
                  <button type="button" className="btn sm pri" disabled={busy || saved?.status !== 'prerelease'} onClick={() => act('submit')}><Icon name="send" size={13} />{t('rg.submit')}</button></div>
              </li>
            </ol>
            {saved && <span className="small muted">{saved.id} · {t(`cardstatus.${saved.status}`)} · <a href={href('card', saved.id)}>{t('common.open')}</a></span>}
          </section>

          <details className="card pad">
            <summary className="small" style={{ cursor: 'pointer', fontWeight: 600 }}>{t('rg.json')}</summary>
            <pre className="mono xs" style={{ whiteSpace: 'pre-wrap', margin: '10px 0 0', maxHeight: 360, overflow: 'auto' }}>{JSON.stringify(card, null, 2)}</pre>
          </details>
        </aside>
      </div>
    </>
  );
}

/** A section of the form: its number, what it unlocks, and whether the card has reached that level yet. Defined at the
 * top level (not inside Register) so its inputs keep focus while typing. */
function Section({ level, issues, n, title, hint, optional, children }: { level: number; issues: Check[]; n: number; title: string; hint: string; optional?: boolean; children: React.ReactNode }) {
  const { t } = useI18n();
  const fails = issues.filter((c) => c.severity === 'error').length, warns = issues.length - fails;
  return (
    <section className={`card rg-sec ${level >= n ? 'done' : ''}`} id={`rg-${n}`} aria-labelledby={`rg-${n}-h`}>
      <header>
        <span className="rg-num" aria-hidden="true">{level >= n ? <Icon name="check" size={13} strokeWidth={2.4} /> : n}</span>
        <div className="grow">
          <h2 id={`rg-${n}-h`}>{title}</h2>
          <p className="small muted">{hint}</p>
        </div>
        <span className="row" style={{ gap: 4, flexWrap: 'nowrap' }}>
          {fails > 0 && <span className="tag bad">{t('rg.nFail', { n: fails })}</span>}
          {warns > 0 && <span className="tag warn">{t('rg.nWarn', { n: warns })}</span>}
          {!issues.length && <span className={`tag ${level >= n ? 'ok' : optional ? '' : 'warn'}`}>{level >= n ? t('rg.done') : optional ? t('rg.optional') : t('rg.todo')}</span>}
        </span>
      </header>
      <div className="rg-body">{children}</div>
    </section>
  );
}
