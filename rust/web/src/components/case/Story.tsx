import { useState } from 'react';
import type { CasePackageData, Json, StoryChapter, StoryMetric, StorySelector } from '../../lib/casePackage.ts';
import { asText, defaultSelectorValue, formatNumber, pickOption, storyMetrics, storySelectors } from '../../lib/casePackage.ts';
import { useI18n } from '../../i18n/index.ts';
import { useReaderData } from './CaseData.tsx';
import { StoryMap } from './StoryMap.tsx';
import { Markdown } from './Markdown.tsx';
import { formatMetric, resolveValueRef, tableRecords, ValueText } from './values.tsx';
import type { ValueRef } from './values.tsx';

type Setter = (id: string, value: string | number) => void;

export interface BlockProps {
  block: Json;
  currentMetric: string;
  selectors: Record<string, string | number>;
  setSelector: Setter;
  onBenchRun: (params: Json) => void;
  benchBusy: boolean;
  benchError: string;
}

function L(lang: string, en: string, zh: string): string {
  return lang.startsWith('zh') ? zh : en;
}

function blockText(value: unknown, lang: string): string {
  return asText(value, lang, '');
}

function metricId(ref: unknown, currentMetric: string): string {
  if (typeof ref === 'string') return ref === '$metric' ? currentMetric : ref;
  if (ref && typeof ref === 'object') return currentMetric;
  return currentMetric;
}

function inlineMetric(ref: unknown, story: Json): StoryMetric | undefined {
  if (ref && typeof ref === 'object' && !Array.isArray(ref)) return ref as StoryMetric;
  return storyMetrics(story)[metricId(ref, '')] as StoryMetric | undefined;
}

function applyFilter(rows: Json[], filter: Json | undefined, selectors: Record<string, string | number>): Json[] {
  if (!filter || typeof filter !== 'object') return rows;
  return rows.filter((row) => Object.entries(filter).every(([field, wanted]) => {
    const choices = Array.isArray(wanted) ? wanted : [wanted];
    return choices.some((choice) => {
      const resolved = typeof choice === 'string' && choice.startsWith('$') ? selectors[choice.slice(1)] : choice;
      return row[field] === resolved;
    });
  }));
}

function replaceVars(text: string, payload: CasePackageData, selectors: Record<string, string | number>): string {
  return text.replace(/\{\$([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
    const value = selectors[name];
    return value === undefined || value === null ? '' : String(value);
  }).replace(/\{summary\.([A-Za-z0-9_]+)\}/g, (_, key: string) => String(payload.baseline?.summary?.[key] ?? '')).replace(/\{parameters\.([A-Za-z0-9_]+)\}/g, (_, key: string) => String(payload.baseline?.parameters?.[key] ?? ''));
}

export function StoryStage({ story, stage, chapter, currentMetric, selectors, setSelector, onBenchRun, benchBusy, benchError }: { story: Json; stage: Json; chapter?: StoryChapter; currentMetric: string; selectors: Record<string, string | number>; setSelector: Setter; onBenchRun: (params: Json) => void; benchBusy: boolean; benchError: string }) {
  const { lang } = useI18n();
  const side = Array.isArray(stage?.side) ? stage.side : [];
  const [tab, setTab] = useState<string>(typeof chapter?.defaults?.tab === 'string' ? chapter.defaults.tab : String(side[0]?.id ?? ''));
  const active = side.find((item: Json) => item.id === tab) ?? side[0];
  const map = stage?.map as Json | undefined;
  return (
    <div className="case-stage">
      {(map || side.length > 0) && (
        <div className="case-stage-body">
          {map && <div className="case-map-pane"><StoryMap map={map} story={story} currentMetric={currentMetric} selectors={selectors} /></div>}
          {side.length > 0 && (
            <aside className="case-side">
              <div className="case-tabs" role="tablist">
                {side.map((item: Json) => (
                  <button key={String(item.id)} type="button" role="tab" aria-selected={active?.id === item.id} className="case-tab" onClick={() => setTab(String(item.id))}>{blockText(item.tab, lang) || String(item.id)}</button>
                ))}
              </div>
              {active && (
                <div className="case-side-body">
                  {active.title && <b className="small">{blockText(active.title, lang)}</b>}
                  {(active.blocks ?? []).map((block: Json, index: number) => (
                    <StoryBlock key={index} block={block} currentMetric={currentMetric} selectors={selectors} setSelector={setSelector} onBenchRun={onBenchRun} benchBusy={benchBusy} benchError={benchError} />
                  ))}
                </div>
              )}
            </aside>
          )}
        </div>
      )}
      {Array.isArray(stage?.below) && stage.below.length > 0 && (
        <div className="case-below">
          {stage.below.map((block: Json, index: number) => (
            <StoryBlock key={index} block={block} currentMetric={currentMetric} selectors={selectors} setSelector={setSelector} onBenchRun={onBenchRun} benchBusy={benchBusy} benchError={benchError} />
          ))}
        </div>
      )}
    </div>
  );
}

export function StoryBlock(props: BlockProps) {
  const { block } = props;
  const { lang } = useI18n();
  const data = useReaderData();
  const type = String(block?.type ?? '');
  if (block?.when?.metric && Array.isArray(block.when.metric)) {
    if (!block.when.metric.includes(props.currentMetric) && !block.when.metric.includes('$metric')) return null;
  }
  switch (type) {
    case 'text': return <TextBlock {...props} />;
    case 'selector': return <SelectorBlock {...props} />;
    case 'rerun': return <RerunBlock {...props} />;
    case 'figures': return <FiguresBlock {...props} />;
    case 'table': return <TableBlock {...props} />;
    case 'checks': return <ChecksBlock {...props} />;
    case 'share': return <ShareBlock {...props} />;
    case 'files': return <FilesBlock {...props} />;
    case 'images': return <ImagesBlock {...props} />;
    case 'tree': return <TreeBlock {...props} />;
    case 'bars': return <BarsBlock {...props} />;
    case 'scatter': return <ScatterBlock {...props} />;
    case 'line': return <LineBlock {...props} />;
    case 'record': return <RecordBlock {...props} />;
    case 'ranking': return <RankingBlock {...props} />;
    case 'map': return <div className="case-block"><StoryMap map={block} story={data.payload.story} currentMetric={props.currentMetric} selectors={props.selectors} height="min(40vh, 380px)" /></div>;
    case 'unit_panel': return <UnsupportedBlock block={block} lang={lang} />;
    case 'radar': case 'ridge': case 'heatmap': return <UnsupportedBlock block={block} lang={lang} />;
    default: return <UnsupportedBlock block={block} lang={lang} />;
  }
}

function BlockShell({ block, children, lang }: { block: Json; children: React.ReactNode; lang: string }) {
  return (
    <section className="case-block">
      {block.title && <h4>{blockText(block.title, lang)}</h4>}
      {children}
      {block.note && <p className="case-note xs muted">{blockText(block.note, lang)}</p>}
    </section>
  );
}

function UnsupportedBlock({ block, lang }: { block: Json; lang: string }) {
  return (
    <BlockShell block={block} lang={lang}>
      <div className="case-unsupported xs muted">{L(lang, `Block “${block?.type ?? 'unknown'}” is not rendered by this GeoHarness reader yet.`, `此 GeoHarness 阅读器暂未渲染“${block?.type ?? '未知'}”区块。`)}</div>
    </BlockShell>
  );
}

function TextBlock({ block }: BlockProps) {
  const data = useReaderData();
  const { lang } = useI18n();
  const loaded = block.data ? data.load(String(block.data)) : undefined;
  const text = typeof block.text === 'string' ? block.text : loaded?.status === 'ready' ? String(loaded.value ?? '') : '';
  return (
    <BlockShell block={block} lang={lang}>
      {block.subtitle && <p className="case-subtitle small">{blockText(block.subtitle, lang)}</p>}
      {block.format === 'markdown'
        ? <Markdown text={replaceVars(text, data.payload, {})} />
        : <div className="case-text" style={{ whiteSpace: 'pre-wrap' }}>{replaceVars(text, data.payload, {})}</div>}
    </BlockShell>
  );
}

function SelectorBlock({ block, selectors, setSelector }: BlockProps) {
  const data = useReaderData();
  const { lang } = useI18n();
  const selector = storySelectors(data.payload.story).find((item) => item.id === block.selector);
  if (!selector) return null;
  return <BlockShell block={block} lang={lang}><SelectorControl selector={selector} value={selectors[selector.id] ?? defaultSelectorValue(selector) ?? ''} onChange={(value) => setSelector(selector.id, value)} /></BlockShell>;
}

export function SelectorControl({ selector, value, onChange }: { selector: StorySelector; value: string | number; onChange: (value: string | number) => void }) {
  const { lang } = useI18n();
  const options = pickOption(selector);
  const range = selector.options && !Array.isArray(selector.options) ? selector.options.range : undefined;
  const label = blockText(selector.label, lang) || selector.id;
  if (selector.ui === 'slider' || (range && !Array.isArray(selector.options))) {
    return (
      <label className="case-selector">
        <span className="row between"><span>{label}</span><b className="tnum">{formatNumber(Number(value), 3)}</b></span>
        <input type="range" min={range?.min ?? options[0] ?? 0} max={range?.max ?? options[options.length - 1] ?? 1} step={range?.step ?? 1} value={value} onChange={(event) => onChange(Number(event.target.value))} />
      </label>
    );
  }
  if (options.length > 0 && selector.ui !== 'search' && selector.ui !== 'chips') {
    return (
      <label className="case-selector">
        <span>{label}</span>
        <select value={value} onChange={(event) => onChange(typeof value === 'number' ? Number(event.target.value) : event.target.value)}>
          {options.map((option) => <option key={String(option)} value={option}>{String(option)}</option>)}
        </select>
      </label>
    );
  }
  return (
    <div className="case-selector">
      <span>{label}</span>
      <div className="case-chips">
        {options.map((option) => (
          <button key={String(option)} type="button" className="chip" aria-pressed={String(value) === String(option)} onClick={() => onChange(option)}>{String(option)}</button>
        ))}
      </div>
    </div>
  );
}

function RerunBlock({ block, onBenchRun, benchBusy, benchError }: BlockProps) {
  const data = useReaderData();
  const { lang } = useI18n();
  const recipe = data.payload.recipe?.rerun;
  const specs: Json[] = Array.isArray(recipe?.params) ? recipe.params : [];
  const [values, setValues] = useState<Record<string, any>>(() => Object.fromEntries(specs.map((spec) => [String(spec.key), spec.default])));
  const set = (key: string, value: any) => setValues((old) => ({ ...old, [key]: value }));
  const groups = Array.isArray(block.groups) && block.groups.length > 0
    ? block.groups.map((group: Json) => ({ ...group, specs: (group.params ?? []).map((key: string) => specs.find((spec) => spec.key === key)).filter(Boolean) }))
    : [{ id: 'all', label: '', specs }];
  const run = () => {
    const payload: Json = { ...values };
    if (Array.isArray(payload.aoi)) {
      payload.area = payload.aoi;
      delete payload.aoi;
    }
    onBenchRun(payload);
  };
  const figures: Json[] = Array.isArray(block.figures) ? block.figures : [];
  return (
    <BlockShell block={block} lang={lang}>
      {!recipe && <div className="case-unsupported xs muted">{L(lang, 'This case has no re-run recipe.', '此案例没有复现配方。')}</div>}
      {recipe && (
        <>
          {figures.length > 0 && (
            <div className="case-figures-table">
              <table className="tbl">
                <thead><tr><th> </th><th>{L(lang, 'Baseline', '基线')}</th><th>{L(lang, 'Run', '复现')}</th></tr></thead>
                <tbody>
                  {figures.map((figure, index) => {
                    const baseline = figure.baseline?.summary ? data.payload.baseline?.summary?.[figure.baseline.summary] : figure.baseline?.value;
                    return <tr key={index}><td>{blockText(figure.label, lang)}</td><td className="num">{formatMetric(baseline, { unit: figure.unit, digits: figure.digits })}</td><td className="num muted">—</td></tr>;
                  })}
                </tbody>
              </table>
            </div>
          )}
          {groups.map((group: Json) => (
            <div key={String(group.id)} className="case-rerun-group">
              {group.label && <b className="xs muted">{blockText(group.label, lang)}</b>}
              {(group.specs as Json[]).map((spec: Json) => (
                <RerunParam key={String(spec.key)} spec={spec} value={values[String(spec.key)]} onChange={(value) => set(String(spec.key), value)} />
              ))}
            </div>
          ))}
          {benchError && <div className="notice bad small">{benchError}</div>}
          <button type="button" className="btn pri case-run-btn" disabled={benchBusy} onClick={run}>
            {benchBusy ? L(lang, 'Loading…', '加载中…') : block.label ? blockText(block.label, lang) : L(lang, 'Open in Workbench to reproduce', '加载到工作台复现')}
          </button>
          <p className="case-note xs muted">{L(lang, 'The re-run runs in the GeoHarness Workbench; this story keeps the recorded baseline and parameters.', '复现在 GeoHarness 工作台中执行；案例故事保留记录的基线与参数。')}</p>
        </>
      )}
    </BlockShell>
  );
}

function RerunParam({ spec, value, onChange }: { spec: Json; value: any; onChange: (value: any) => void }) {
  const { lang } = useI18n();
  const label = blockText(spec.label, lang) || String(spec.key);
  const hint = typeof spec.hint === 'string' ? spec.hint : '';
  const type = typeof spec.type === 'string' ? spec.type : 'string';
  if (type === 'aoi' && Array.isArray(value)) {
    return (
      <div className="case-param">
        <label>{label}</label>
        <div className="case-aoi-grid">
          {value.map((part: number, index: number) => (
            <input key={index} type="number" step="0.0001" value={Number(part)} onChange={(event) => { const next = [...value]; next[index] = Number(event.target.value); onChange(next); }} aria-label={`${label} ${index + 1}`} />
          ))}
        </div>
        {hint && <span className="xs muted">{hint}</span>}
      </div>
    );
  }
  if (type === 'enum') {
    const options: any[] = Array.isArray(spec.options) ? spec.options : [];
    return (
      <label className="case-param">
        <span>{label}</span>
        <select value={value} onChange={(event) => onChange(event.target.value)}>
          {options.map((option) => {
            const [optionValue, optionLabel] = Array.isArray(option) ? option : [option, option];
            return <option key={String(optionValue)} value={optionValue}>{blockText(optionLabel, lang)}</option>;
          })}
        </select>
        {hint && <span className="xs muted">{hint}</span>}
      </label>
    );
  }
  if (type === 'boolean') {
    return <label className="case-param"><span>{label}</span><input type="checkbox" checked={!!value} onChange={(event) => onChange(event.target.checked)} />{hint && <span className="xs muted">{hint}</span>}</label>;
  }
  if (type === 'file') {
    return (
      <label className="case-param">
        <span>{label}</span>
        <input type="text" value={String(value ?? '')} onChange={(event) => onChange(event.target.value)} />
        <span className="xs muted">{L(lang, 'Uploading a replacement file is available in the Workbench.', '替换文件上传请在 GeoHarness 工作台中进行。')}</span>
        {hint && <span className="xs muted">{hint}</span>}
      </label>
    );
  }
  const numeric = type === 'number';
  return (
    <label className="case-param">
      <span>{label}</span>
      <input
        type={numeric ? 'number' : 'text'}
        value={value ?? ''}
        min={typeof spec.min === 'number' ? spec.min : undefined}
        max={typeof spec.max === 'number' ? spec.max : undefined}
        step={typeof spec.step_size === 'number' ? spec.step_size : typeof spec.step === 'number' ? spec.step : undefined}
        onChange={(event) => onChange(numeric ? Number(event.target.value) : event.target.value)}
      />
      {hint && <span className="xs muted">{hint}</span>}
      {spec.unit && numeric && <span className="xs muted">{spec.unit}</span>}
    </label>
  );
}

function FiguresBlock({ block }: BlockProps) {
  const { lang } = useI18n();
  const items: Json[] = Array.isArray(block.items) ? block.items : [];
  return (
    <BlockShell block={block} lang={lang}>
      <div className="case-figure-grid">
        {items.map((figure, index) => (
          <div key={index} className="case-figure">
            <b className="tnum"><ValueText valueRef={figure.value} item={figure} /></b>
            <span className="xs muted">{blockText(figure.label, lang)}</span>
          </div>
        ))}
      </div>
    </BlockShell>
  );
}

function useBlockRecords(id: string | undefined) {
  const data = useReaderData();
  const loaded = id ? data.load(id) : undefined;
  const records = loaded?.status === 'ready' ? tableRecords(loaded.value) : [];
  return { data, loaded, records };
}

function TableBlock({ block, selectors }: BlockProps) {
  const { lang } = useI18n();
  const { records: all, loaded } = useBlockRecords(block.data);
  if (!block.data) return null;
  if (!loaded || loaded.status !== 'ready') return <BlockShell block={block} lang={lang}><span className="xs muted">{loaded?.status === 'error' ? loaded.error : L(lang, 'Loading…', '加载中…')}</span></BlockShell>;
  let records = applyFilter(all, block.filter, selectors);
  const columns: Json[] = Array.isArray(block.columns) ? block.columns : [];
  if (block.sort?.field) {
    const field = block.sort.field;
    records = [...records].sort((a, b) => {
      const av = a[field], bv = b[field];
      const order = String(av).localeCompare(String(bv), undefined, { numeric: true });
      return block.sort.order === 'desc' ? -order : order;
    });
  }
  if (typeof block.limit === 'number') records = records.slice(0, block.limit);
  return (
    <BlockShell block={block} lang={lang}>
      <div className="tblwrap case-table">
        <table className="tbl">
          <thead><tr>{columns.map((column, i) => <th key={i}>{blockText(column.label, lang)}</th>)}</tr></thead>
          <tbody>
            {records.slice(0, 80).map((record, rowIndex) => (
              <tr key={rowIndex}>{columns.map((column, colIndex) => {
                const raw = column.field ? record[column.field] : Array.isArray(column.fields) ? column.fields.map((field: string) => record[field]).join(column.separator ?? ' / ') : '';
                return <td key={colIndex} className={typeof raw === 'number' ? 'num' : undefined}>{raw === null || raw === undefined || raw === '' ? column.empty_text ?? '—' : formatMetric(raw, column)}</td>;
              })}</tr>
            ))}
          </tbody>
        </table>
      </div>
    </BlockShell>
  );
}

function ChecksBlock({ block }: BlockProps) {
  const { lang } = useI18n();
  const data = useReaderData();
  const items: Json[] = Array.isArray(block.items) ? block.items : [];
  return (
    <BlockShell block={block} lang={lang}>
      <ul className="case-checks">
        {items.map((item, index) => {
          const ref = item.ok as ValueRef | undefined;
          let loaded;
          if (ref?.dataset) {
            const state = data.load(String(ref.dataset));
            loaded = state?.status === 'ready' ? state.value : undefined;
          }
          const value = resolveValueRef(ref, data.payload, loaded);
          const ok = value === true || value === 1 || value === 'true';
          return <li key={index}><span className={ok ? 'ok' : 'warn'}>{ok ? '✓' : '!'}</span><span><b>{blockText(item.label, lang)}</b>{item.text && <span className="small"> {blockText(item.text, lang)}</span>}</span></li>;
        })}
      </ul>
    </BlockShell>
  );
}

function ShareBlock({ block }: BlockProps) {
  const { lang } = useI18n();
  const data = useReaderData();
  const resolve = (ref: ValueRef | undefined) => {
    let loaded;
    if (ref?.dataset) {
      const state = data.load(String(ref.dataset));
      loaded = state?.status === 'ready' ? state.value : undefined;
    }
    return resolveValueRef(ref, data.payload, loaded);
  };
  const total = Number(resolve(block.total));
  const parts: Json[] = Array.isArray(block.parts) ? block.parts : [];
  const sum = parts.reduce((s, part) => s + Number(resolve(part.value) || 0), 0) || total || 1;
  return (
    <BlockShell block={block} lang={lang}>
      <b className="case-big tnum">{formatMetric(resolve(block.total), { unit: block.unit, digits: block.digits, scale: block.scale })}</b>
      <div className="case-sharebar">
        {parts.map((part, index) => {
          const value = Number(resolve(part.value) || 0);
          return <span key={index} style={{ width: `${Math.max(0, (value / sum) * 100)}%`, background: String(part.colour ?? '#22c3ee') }} title={`${blockText(part.label, lang)}: ${formatMetric(value, { unit: block.unit, digits: block.digits })}`} />;
        })}
      </div>
      <div className="case-sharelegend">{parts.map((part, index) => <span key={index}><i style={{ background: String(part.colour ?? '#22c3ee') }} />{blockText(part.label, lang)} <b>{formatMetric(resolve(part.value), { unit: block.unit, digits: block.digits })}</b></span>)}</div>
    </BlockShell>
  );
}

function FilesBlock({ block }: BlockProps) {
  const data = useReaderData();
  const { lang } = useI18n();
  if (!Array.isArray(block.items)) return null;
  const wanted = new Set<string>();
  for (const item of block.items) {
    if (Array.isArray(item.roles)) item.roles.forEach((role: string) => wanted.add(role));
    if (item.baseline_evidence) wanted.add('evidence');
  }
  const files: Json[] = Array.isArray(data.payload.manifest?.files) ? data.payload.manifest.files.filter((file: Json) => wanted.has(file.role)) : [];
  return (
    <BlockShell block={block} lang={lang}>
      {files.length === 0 && <span className="xs muted">{L(lang, 'No files of these roles in the package.', '包内没有这些角色的文件。')}</span>}
      <ul className="case-files">
        {files.map((file, index) => (
          <li key={index}><a href={data.asset(String(file.path ?? ''))} target="_blank" rel="noreferrer">{String(file.path ?? '')}</a><span className="xs muted">{file.role} · {typeof file.bytes === 'number' ? `${formatNumber(file.bytes / 1024, 1)} KB` : ''}</span></li>
        ))}
      </ul>
    </BlockShell>
  );
}

function ImagesBlock({ block, selectors }: BlockProps) {
  const data = useReaderData();
  const { lang } = useI18n();
  const items: Json[] = Array.isArray(block.items) ? block.items : [];
  return (
    <BlockShell block={block} lang={lang}>
      <div className={`case-images cols-${Math.min(4, Math.max(1, Number(block.columns) || 1))}`}>
        {items.map((item, index) => {
          const path = typeof item.file === 'string' ? item.file.replace(/\{\$([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => String(selectors[name] ?? '')) : '';
          return <figure key={index}><img src={data.asset(path)} alt={blockText(item.alt, lang) || blockText(item.label, lang)} loading="lazy" /><figcaption>{blockText(item.label, lang)}{item.caption && <span className="xs muted"> {blockText(item.caption, lang)}</span>}</figcaption></figure>;
        })}
      </div>
    </BlockShell>
  );
}

function TreeBlock({ block }: BlockProps) {
  const { lang } = useI18n();
  const groups: Json[] = Array.isArray(block.groups) ? block.groups : [];
  return (
    <BlockShell block={block} lang={lang}>
      <div className="case-tree">
        <div className="case-tree-root" style={{ background: block.root?.colour ?? '#0e5c2f' }}>{blockText(block.root?.label, lang)}</div>
        <div className="case-tree-groups">
          {groups.map((group, index) => <div key={index} className="case-tree-group"><b>{blockText(group.label, lang)}{group.code && <span className="xs muted"> {group.code}</span>}</b>{Array.isArray(group.items) && group.items.map((item: Json, i: number) => <span key={i} className="tag">{blockText(item.label, lang)}</span>)}</div>)}
        </div>
      </div>
    </BlockShell>
  );
}

function RankingBlock({ block, currentMetric, selectors }: BlockProps) {
  const data = useReaderData();
  const { lang } = useI18n();
  const metric = inlineMetric(block.metric, data.payload.story);
  const id = typeof block.metric === 'string' ? block.metric : metricId(block.metric, currentMetric);
  const metricObj = metric ?? storyMetrics(data.payload.story)[id === '$metric' ? currentMetric : id];
  const binding = (metricObj as any)?.data;
  const loaded = binding?.dataset ? data.load(binding.dataset) : undefined;
  const field = binding?.field ?? 'value';
  if (!metricObj || !binding) return <BlockShell block={block} lang={lang}><span className="xs muted">{L(lang, 'This metric is not bound to a table.', '该指标未绑定表格数据。')}</span></BlockShell>;
  if (!loaded || loaded.status !== 'ready') return <BlockShell block={block} lang={lang}><span className="xs muted">{loaded?.status === 'error' ? loaded.error : L(lang, 'Loading…', '加载中…')}</span></BlockShell>;
  let records = applyFilter(tableRecords(loaded.value), block.filter, selectors);
  records = [...records].sort((a, b) => Number(b[field] ?? 0) - Number(a[field] ?? 0));
  const n = typeof block.n === 'number' ? block.n : 12;
  records = records.slice(0, n);
  const max = Math.max(1, ...records.map((row) => Math.abs(Number(row[field] ?? 0))));
  return (
    <BlockShell block={block} lang={lang}>
      <div className="case-ranking">
        {records.map((row, index) => {
          const value = Number(row[field] ?? 0);
          return <div key={index} className="case-rank-row"><span>{String(row.name ?? row.label ?? row[field] ?? index + 1)}</span><div><i style={{ width: `${Math.max(0, Math.abs(value) / max * 100)}%` }} /></div><b className="tnum">{formatMetric(value, metricObj as any)}</b></div>;
        })}
      </div>
    </BlockShell>
  );
}

function BarsBlock({ block }: BlockProps) {
  const data = useReaderData();
  const { lang } = useI18n();
  const loaded = block.data ? data.load(String(block.data)) : undefined;
  if (!block.data) return null;
  if (!loaded || loaded.status !== 'ready') return <BlockShell block={block} lang={lang}><span className="xs muted">{loaded?.status === 'error' ? loaded.error : L(lang, 'Loading…', '加载中…')}</span></BlockShell>;
  const rows = tableRecords(loaded.value).slice(0, 60);
  const values = rows.map((row) => Number(row[block.y] ?? 0));
  const lo = typeof block.domain?.min === 'number' ? block.domain.min : Math.min(0, ...values);
  const hi = typeof block.domain?.max === 'number' ? block.domain.max : Math.max(0, ...values);
  const maxAbs = Math.max(1e-9, Math.max(Math.abs(lo), Math.abs(hi)));
  return (
    <BlockShell block={block} lang={lang}>
      <div className={`case-bars ${block.layout === 'rows' ? 'rows' : ''}`}>
        {rows.map((row, index) => <div key={index} className="case-bar-row"><span>{String(row[block.x] ?? index + 1)}</span><div><i style={{ width: `${Math.abs(Number(row[block.y] ?? 0)) / maxAbs * 100}%`, background: block.colour ?? '#0f766e' }} /></div><b className="tnum">{formatMetric(row[block.y], block.value_format ?? {})}</b></div>)}
      </div>
    </BlockShell>
  );
}

function ScatterBlock({ block }: BlockProps) {
  const data = useReaderData();
  const { lang } = useI18n();
  const loaded = block.data ? data.load(String(block.data)) : undefined;
  if (!block.data) return null;
  if (!loaded || loaded.status !== 'ready') return <BlockShell block={block} lang={lang}><span className="xs muted">{loaded?.status === 'error' ? loaded.error : L(lang, 'Loading…', '加载中…')}</span></BlockShell>;
  const rows = tableRecords(loaded.value);
  const xs = rows.map((row) => Number(row[block.x])).filter(Number.isFinite);
  const ys = rows.map((row) => Number(row[block.y])).filter(Number.isFinite);
  if (!xs.length || !ys.length) return null;
  const x0 = Math.min(...xs), x1 = Math.max(...xs), y0 = Math.min(...ys), y1 = Math.max(...ys);
  const W = 520, H = 280, pad = 36;
  const sx = (value: number) => pad + (value - x0) / (x1 - x0 || 1) * (W - pad * 2);
  const sy = (value: number) => H - pad - (value - y0) / (y1 - y0 || 1) * (H - pad * 2);
  return (
    <BlockShell block={block} lang={lang}>
      <svg className="case-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={blockText(block.title, lang)}>
        <line x1={pad} y1={H - pad} x2={W - pad} y2={H - pad} stroke="#c2c7c5" />
        <line x1={pad} y1={pad} x2={pad} y2={H - pad} stroke="#c2c7c5" />
        {rows.map((row, index) => <circle key={index} cx={sx(Number(row[block.x]))} cy={sy(Number(row[block.y]))} r={4} fill="#0f766e" opacity={0.75}><title>{String(row.name ?? row.label ?? index)}</title></circle>)}
        <text x={W / 2} y={H - 6} textAnchor="middle" className="case-axis-label">{block.x_label ?? block.x}</text>
        <text x={12} y={H / 2} textAnchor="middle" transform={`rotate(-90 12 ${H / 2})`} className="case-axis-label">{block.y_label ?? block.y}</text>
      </svg>
    </BlockShell>
  );
}

function LineBlock({ block }: BlockProps) {
  const data = useReaderData();
  const { lang } = useI18n();
  const series: Json[] = Array.isArray(block.series) ? block.series : [];
  const lines: { label: string; points: { x: string | number; y: number }[] }[] = [];
  for (const item of series) {
    const loaded = data.load(String(item.data ?? ''));
    if (!loaded || loaded.status !== 'ready') continue;
    const rows = tableRecords(loaded.value);
    const columns = Array.isArray(item.columns) ? item.columns : item.y ? [item.y] : [];
    for (const column of columns) {
      lines.push({ label: item.label ?? String(column), points: rows.map((row) => ({ x: block.x?.field ? row[block.x.field] : '', y: Number(row[column]) })).filter((point) => Number.isFinite(point.y)) });
    }
  }
  if (!lines.length) return null;
  const allY = lines.flatMap((line) => line.points.map((point) => point.y));
  const y0 = Math.min(...allY), y1 = Math.max(...allY);
  const W = 540, H = 280, pad = 36;
  const maxPoints = Math.max(...lines.map((line) => line.points.length), 1);
  const sy = (value: number) => H - pad - (value - y0) / (y1 - y0 || 1) * (H - pad * 2);
  const colors = ['#0f766e', '#c2410c', '#1e4fa0', '#6d28d9'];
  return (
    <BlockShell block={block} lang={lang}>
      <svg className="case-chart" viewBox={`0 0 ${W} ${H}`} role="img" aria-label={blockText(block.title, lang)}>
        <line x1={pad} y1={H - pad} x2={W - pad} y2={H - pad} stroke="#c2c7c5" />
        {lines.map((line, lineIndex) => <path key={lineIndex} d={line.points.map((point, i) => `${i === 0 ? 'M' : 'L'}${pad + (i / Math.max(maxPoints - 1, 1)) * (W - pad * 2)},${sy(point.y)}`).join(' ')} fill="none" stroke={colors[lineIndex % colors.length]} strokeWidth={2} />)}
      </svg>
      <div className="case-legend-row">{lines.map((line, index) => <span key={index}><i style={{ background: colors[index % colors.length] }} />{line.label}</span>)}</div>
    </BlockShell>
  );
}

function RecordBlock({ block, selectors }: BlockProps) {
  const data = useReaderData();
  const { lang } = useI18n();
  const loaded = block.data ? data.load(String(block.data)) : undefined;
  if (!block.data) return null;
  if (!loaded || loaded.status !== 'ready') return <BlockShell block={block} lang={lang}><span className="xs muted">{loaded?.status === 'error' ? loaded.error : L(lang, 'Loading…', '加载中…')}</span></BlockShell>;
  const rows = applyFilter(tableRecords(loaded.value), block.filter, selectors);
  const record = rows[0];
  const columns: Json[] = Array.isArray(block.columns) ? block.columns : [];
  const declaredRows: Json[] = Array.isArray(block.rows) ? block.rows : [];
  if (!record) return null;
  return (
    <BlockShell block={block} lang={lang}>
      <div className="case-record">
        {declaredRows.map((row, index) => (
          <div key={index} className="case-record-row">
            <span>{blockText(row.label, lang)}</span>
            {(row.fields ?? []).map((field: string | null, i: number) => <b key={i} className="tnum">{field ? formatMetric(record[field], columns[i] ?? row) : '—'}</b>)}
          </div>
        ))}
      </div>
    </BlockShell>
  );
}
