import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import type { z } from 'zod';
import type { GeoCard, KgConcept, Plan, Port, TaskSpec } from '../../shared/schema/index.ts';
import type { GeoCard as GeoCardSchema } from '../../shared/schema/geocard.ts';
import { CARDS, CONCEPTS, DATA_DIR } from '../seed.ts';

/**
 * The ENSO crop-risk case study (`$NINO_DIR`, default /Users/mu/repos/nino).
 *
 * The case is served by its own GeoNexus 1.1.4 node, `nino-crop-risk` (`revision/geonode` in the case
 * folder): 97 GeoCards, 9 callable operators and models, the study's result tables. GeoHarness does not
 * copy any of it. It
 *   1. imports the node's cards into the registry (configured peer, see sdk/geonexus.ts),
 *   2. turns them into GeoHarness cards: data tables become `gc:data/ninocrop.*` (read through the node),
 *      upstream products become catalogue cards, and the operators/models get full contracts so the
 *      validator and planner can compose them,
 *   3. publishes the case as a workflow card that re-runs every executable chapter on the node and checks
 *      each result against the table the study recorded (gc:operator/table-compare on gh-compute-01).
 */
export const NINO = {
  id: 'nino-crop-risk',
  url: (process.env.NINO_NODE_URL ?? 'http://100.83.183.86:9851').replace(/\/$/, ''),
  dir: process.env.NINO_DIR ?? '/Users/mu/repos/nino',
};
const CACHE = `${DATA_DIR}/cache/nino-describe.json`;

const t = (en: string, zh: string) => ({ en, 'zh-CN': zh });
const port = (p: Partial<Port> & Pick<Port, 'name' | 'kind'>): Port => ({ required: true, ...p }) as Port;
const card = (c: z.input<typeof GeoCardSchema>): GeoCard => ({ extensions: {}, evaluation: { ratings: 0, runs: 0 }, ...c }) as GeoCard;
const provider = { id: 'nino-study', name: 'ENSO crop-risk study team (operator unconfirmed)', node: NINO.id };
const PROV_NOTE = 'Draft manuscript, not yet peer reviewed; no licence declared for the derived tables (see GAPS.md of the case).';

/** How GeoHarness calls a node resource that takes and returns JSON (not files). */
export interface JsonCall {
  /** Card id on the node, e.g. ninocrop.model.nino34-damped-persistence. */
  id: string;
  skill: string;
  /** Input port → node parameter. `column` takes one column of a table; `pick` keeps only these fields of each row. `null` = read for provenance, not sent. */
  in?: Record<string, { param: string; column?: string; pick?: string[] } | null>;
  /** Output port → path in the node's answer ("." = the whole answer). */
  out?: Record<string, string>;
  /** Step parameters forwarded to the node (others configure GeoHarness only). */
  params?: string[];
}
export const jsonCall = (c: GeoCard): JsonCall | undefined => c.extensions['geonexus/json'] as unknown as JsonCall | undefined;

export const NINO_CONCEPTS: KgConcept[] = [
  { id: 'enso.index_monthly', label: t('monthly ENSO indices (ONI, Niño-3/4)', '月尺度 ENSO 指数（ONI、Niño-3/4）'), broader: [], related: ['enso.events'], alignment: 'aligned' },
  { id: 'enso.events', label: t('ENSO event catalogue', 'ENSO 事件目录'), broader: [], related: ['enso.flavour'], alignment: 'aligned' },
  { id: 'enso.flavour', label: t('El Niño flavour (EP / CP)', '厄尔尼诺类型（东部型/中部型）'), broader: ['enso.events'], related: [], alignment: 'aligned' },
  { id: 'enso.forecast_features', label: t('Niño-3.4 forecast features', 'Niño-3.4 预报特征'), broader: [], related: ['enso.index_monthly'], alignment: 'aligned' },
  { id: 'enso.nino34_forecast', label: t('probabilistic Niño-3.4 forecast', 'Niño-3.4 概率预报'), broader: ['forecast.probabilistic'], related: [], alignment: 'aligned' },
  { id: 'forecast.probabilistic', label: t('probabilistic forecast', '概率预报'), broader: [], related: [], alignment: 'aligned' },
  { id: 'forecast.economic_value', label: t('relative economic value of a forecast', '预报的相对经济价值'), broader: [], related: ['enso.nino34_forecast'], alignment: 'aligned' },
  { id: 'crop.exposure_share', label: t('share of cropland exposed', '农田暴露比例'), broader: [], related: ['enso.events'], alignment: 'review' },
  { id: 'crop.yield_panel', label: t('crop yield panel', '作物单产面板'), broader: [], related: [], alignment: 'aligned' },
  { id: 'crop.yield_response', label: t('yield response to ENSO', '单产对 ENSO 的响应'), broader: [], related: ['crop.yield_panel'], alignment: 'review' },
  { id: 'stats.multiple_testing', label: t('false discovery rate control', '错误发现率控制'), broader: [], related: [], alignment: 'aligned' },
  { id: 'study.table', label: t('recorded study table', '研究记录表'), broader: [], related: [], alignment: 'aligned' },
  { id: 'study.region', label: t('study region', '研究区'), broader: ['area.of_interest'], related: ['admin.boundary'], alignment: 'aligned' },
  { id: 'qa.parity', label: t('parity with recorded results', '与研究记录的一致性'), broader: [], related: [], alignment: 'aligned' },
];

/** Data tables of the node that the case workflow reads, with their meaning. Others become `study.table`. */
const DATA_SEMANTICS: Record<string, string> = {
  'enso-months': 'enso.index_monthly',
  'enso-events': 'enso.events',
  'ensopred-features': 'enso.forecast_features',
  'ra-region-totals': 'crop.exposure_share',
  'rb-gdhy-panel': 'crop.yield_panel',
  'rb-i1': 'crop.yield_response',
  'rc-forecasts': 'enso.nino34_forecast',
  'rn-forecasts': 'enso.nino34_forecast',
  'rc-rev': 'forecast.economic_value',
  'rn-rev': 'forecast.economic_value',
};
const ZH: Record<string, string> = {
  'enso-months': 'ENSO 月度指数与事件标记', 'enso-events': 'ENSO 事件目录（NOAA 规则、Ren & Jin 类型）', 'ensopred-features': 'Niño-3.4 预报特征表',
  'ra-region-totals': '各研究区暴露农田面积与比例', 'rb-gdhy-panel': 'GDHY 单产面板', 'rb-i1': '单产—ENSO 响应模型检验（I1）',
  'rc-rev': '阻尼持续性预报的相对经济价值', 'rn-rev': 'NMME 预报的相对经济价值', 'rc-forecasts': '阻尼持续性回报', 'rn-forecasts': 'NMME 回报',
};

type NodeCard = { id: string; type: string; name: string; description?: string; tags?: string[]; spatial?: { bbox?: number[]; crs?: string }; temporal?: { start?: string; end?: string }; access?: { auth?: string | null }; provenance?: { source?: string }; 'x-research'?: Record<string, unknown>; 'x-geonexus'?: Record<string, unknown> };

function bbox(c: NodeCard): [number, number, number, number] | undefined {
  const b = c.spatial?.bbox;
  if (!b || b.length !== 4) return undefined;
  const w = b[0] > 180 ? b[0] - 360 : b[0], e = b[2] > 180 ? b[2] - 360 : b[2];
  return w <= e ? [w, b[1], e, b[3]] : [-180, b[1], 180, b[3]];
}

function dataCard(c: NodeCard): GeoCard {
  const short = c.id.replace(/^ninocrop\.data\./, '');
  const served = c.access?.auth === 'apikey';
  const semantic = DATA_SEMANTICS[short] ?? 'study.table';
  const cols = (c['x-geonexus']?.columns as string[] | undefined) ?? [];
  const where = String(c['x-research']?.location ?? c.provenance?.source ?? '');
  return card({
    id: `gc:data/ninocrop.${short}`, version: '1.0.0', type: 'data', source: 'third_party', status: 'public',
    discoverable: {
      name: t(c.name, ZH[short] ?? c.name),
      summary: t(c.description ?? c.name, c.description ?? c.name),
      topics: ['climate', 'agriculture', 'ENSO'], concepts: [semantic], keywords: ['enso', 'nino', '厄尔尼诺', 'crop', '作物', ...(c.tags ?? []).map((x) => x.toLowerCase())],
      coverage: { bbox: bbox(c), ...(c.temporal?.start ? { temporal: { start: c.temporal.start, end: c.temporal.end } } : {}), description: t(served ? `Served by ${NINO.id}; ${cols.length} columns. ${where}` : `Catalogued on ${NINO.id} (not served). ${where}`, served ? `由 ${NINO.id} 提供；${cols.length} 列。${where}` : `在 ${NINO.id} 上编目（不提供下载）。${where}`) },
      provider, license: undefined,
    },
    invocable: served
      ? { binding: { protocol: 'geomcp', uri: `geomcp://${NINO.id}/resource.${c.id}@1.0.0` }, auth: 'project', inputs: [], params: [],
          outputs: [port({ name: 'table', kind: 'table', semantic, valueKind: 'none', description: t(`Columns: ${cols.slice(0, 24).join(', ')}${cols.length > 24 ? ', …' : ''}`, `列：${cols.slice(0, 24).join('、')}${cols.length > 24 ? '…' : ''}`) })] }
      : { binding: { protocol: 'catalog', uri: where || `urn:${c.id}` }, auth: 'request', inputs: [], params: [], outputs: [port({ name: 'source', kind: 'document', semantic, valueKind: 'none' })] },
    verifiable: served ? { applicability: t('As recorded by the revision run (not peer reviewed).', '修订运行所记录的结果（未经同行评审）。'), qualityCriteria: [{ check: 'sha256.pinned', text: t('Served bytes match the SHA-256 pinned on the card', '提供的字节与卡片固定的 SHA-256 一致') }], referenceCases: [], reports: [] } : undefined,
    extensions: { 'geonexus/json': { id: c.id, skill: `resource.${c.id}` } satisfies JsonCall, 'nino/1': { location: where, columns: cols, note: PROV_NOTE } },
  });
}

/** Contracts for the node's callable resources (the node's own JSON schemas are stricter; these say what flows). */
function callableCards(): GeoCard[] {
  const b: [number, number, number, number] = [-170, -5, -120, 5];
  const exec = (id: string, extra: Partial<JsonCall>): Record<string, Record<string, unknown>> => ({ 'geonexus/json': { id, skill: `resource.${id}`, ...extra } as unknown as Record<string, unknown>, 'nino/1': { function: id, note: PROV_NOTE } });
  const forecastParams = [
    { name: 'lead', type: 'int' as const, unit: 'month', default: 4, min: 1, max: 6, required: true, description: t('Months between origin and target', '起始月与目标月相隔的月数') },
    { name: 'threshold', type: 'number' as const, unit: '°C', default: 0.5, min: -3, max: 3, required: true, description: t('Niño-3.4 anomaly whose exceedance probability is forecast', '预报其超越概率的 Niño-3.4 异常阈值') },
  ];
  return [
    card({
      id: 'gc:model/ninocrop.nino34-damped-persistence', version: '1.0.0', type: 'model', source: 'third_party', status: 'public',
      discoverable: { name: t('Niño-3.4 damped-persistence forecast', 'Niño-3.4 阻尼持续性预报'), summary: t('y(t+k) = c(k,m)·y(t), fitted out of sample at every origin; Gaussian spread from errors verified before the origin. Hindcasts from 1993, leads 1–6.', 'y(t+k) = c(k,m)·y(t)，每个起报月样本外拟合；以起报前已验证误差给出高斯离散度。1993 年起回报，提前 1–6 个月。'), topics: ['ENSO', 'forecast'], concepts: ['enso.nino34_forecast'], keywords: ['enso', 'nino3.4', 'forecast', 'persistence', '预报', '厄尔尼诺'], coverage: { bbox: b }, provider },
      invocable: { binding: { protocol: 'geomcp', uri: `geomcp://${NINO.id}/resource.ninocrop.model.nino34-damped-persistence@1.0.0` }, auth: 'project',
        inputs: [port({ name: 'features', kind: 'table', semantic: 'enso.forecast_features', description: t('Read on the node (shown for provenance)', '在节点上读取（用于溯源）') })],
        params: [...forecastParams, { name: 'include_unverified', type: 'boolean', default: false, description: t('Also issue live forecasts beyond the data', '同时给出超出数据末端的实时预报') }],
        outputs: [port({ name: 'forecasts', kind: 'table', semantic: 'enso.nino34_forecast', valueKind: 'none' })] },
      composable: { outputSemantics: 'enso.nino34_forecast', crsBehavior: 'preserve', preconditions: [{ check: 'origin_time_only', text: t('Uses only data available at the origin', '仅使用起报时可得的数据') }], postconditions: [] },
      verifiable: { applicability: t('Monthly Niño-3.4, leads 1–6', '月尺度 Niño-3.4，提前 1–6 个月'), qualityCriteria: [{ check: 'parity.within_tol', text: t('Reproduces rc_forecasts.csv to 1e-9', '与 rc_forecasts.csv 一致（1e-9）') }], validationMethod: t('Parity with the recorded revision run (tests/test_node.py)', '与修订运行记录对照（tests/test_node.py）'), referenceCases: [{ id: 'lead1-3-6', description: t('Hindcasts at leads 1, 3, 6', '提前 1、3、6 个月的回报') }], reports: [] },
      extensions: exec('ninocrop.model.nino34-damped-persistence', { in: { features: null }, out: { forecasts: 'forecasts' }, params: ['lead', 'threshold', 'include_unverified'] }),
    }),
    card({
      id: 'gc:model/ninocrop.nino34-nmme-mme', version: '1.0.0', type: 'model', source: 'third_party', status: 'public',
      discoverable: { name: t('NMME multi-model mean (Niño-3.4 benchmark)', 'NMME 多模式集合平均（Niño-3.4 基准）'), summary: t('Bias-corrected NMME multi-model-mean hindcasts of Niño-3.4, the dynamical benchmark of the study.', '经偏差订正的 NMME 多模式集合平均 Niño-3.4 回报，研究的动力模式基准。'), topics: ['ENSO', 'forecast'], concepts: ['enso.nino34_forecast'], keywords: ['nmme', 'enso', 'forecast', '集合', '预报'], coverage: { bbox: b }, provider },
      invocable: { binding: { protocol: 'geomcp', uri: `geomcp://${NINO.id}/resource.ninocrop.model.nino34-nmme-mme@1.0.0` }, auth: 'project',
        inputs: [port({ name: 'features', kind: 'table', semantic: 'enso.forecast_features', description: t('Read on the node (shown for provenance)', '在节点上读取（用于溯源）') })],
        params: forecastParams, outputs: [port({ name: 'forecasts', kind: 'table', semantic: 'enso.nino34_forecast', valueKind: 'none' })] },
      composable: { outputSemantics: 'enso.nino34_forecast', crsBehavior: 'preserve', preconditions: [], postconditions: [] },
      verifiable: { applicability: t('Hindcasts 1996–', '1996 年起的回报'), qualityCriteria: [{ check: 'parity.within_tol', text: t('Reproduces rn_forecasts.csv to 1e-9', '与 rn_forecasts.csv 一致（1e-9）') }], referenceCases: [], reports: [] },
      extensions: exec('ninocrop.model.nino34-nmme-mme', { in: { features: null }, out: { forecasts: 'forecasts' }, params: ['lead', 'threshold'] }),
    }),
    card({
      id: 'gc:operator/ninocrop.relative-economic-value', version: '1.0.0', type: 'operator', source: 'third_party', status: 'public',
      discoverable: { name: t('Relative economic value (cost–loss)', '相对经济价值（成本—损失）'), summary: t('REV curve of probabilistic forecasts over cost/loss 0.02–1.00, with REV at C/L 0.2 and 0.5 and the break-even range.', '概率预报在成本/损失比 0.02–1.00 上的相对经济价值曲线，以及 C/L=0.2、0.5 时的取值和盈亏平衡区间。'), topics: ['decision', 'forecast'], concepts: ['forecast.economic_value'], keywords: ['rev', 'economic value', 'cost loss', '经济价值', '决策'], coverage: {}, provider },
      invocable: { binding: { protocol: 'geomcp', uri: `geomcp://${NINO.id}/resource.ninocrop.skill.relative-economic-value@1.0.0` }, auth: 'project',
        inputs: [port({ name: 'forecasts', kind: 'table', semantic: 'enso.nino34_forecast' })], params: [],
        outputs: [port({ name: 'value', kind: 'table', semantic: 'forecast.economic_value', valueKind: 'none' })] },
      composable: { outputSemantics: 'forecast.economic_value', crsBehavior: 'preserve', preconditions: [{ check: 'verified_cases', text: t('Only cases with an observed outcome are scored', '只对有观测结果的个例评分') }], postconditions: [] },
      verifiable: { applicability: t('Binary events with probabilistic forecasts', '有概率预报的二元事件'), qualityCriteria: [{ check: 'parity.within_tol', text: t('Reproduces rc_rev.csv and rc_breakeven.csv', '与 rc_rev.csv、rc_breakeven.csv 一致') }], referenceCases: [], reports: [] },
      extensions: exec('ninocrop.skill.relative-economic-value', { in: { forecasts: { param: 'forecasts' } }, out: { value: '.' }, params: [] }),
    }),
    card({
      id: 'gc:operator/ninocrop.noaa-events', version: '1.0.0', type: 'operator', source: 'third_party', status: 'public',
      discoverable: { name: t('NOAA ENSO event rule', 'NOAA ENSO 事件规则'), summary: t('El Niño / La Niña episodes from ONI: five consecutive overlapping seasons at or beyond ±0.5 °C.', '由 ONI 识别厄尔尼诺/拉尼娜事件：连续 5 个重叠季 ≥ ±0.5 °C。'), topics: ['ENSO'], concepts: ['enso.events'], keywords: ['oni', 'enso', 'el nino', 'la nina', '事件', '厄尔尼诺'], coverage: {}, provider },
      invocable: { binding: { protocol: 'geomcp', uri: `geomcp://${NINO.id}/resource.ninocrop.skill.noaa-events@1.0.0` }, auth: 'project',
        inputs: [port({ name: 'months', kind: 'table', semantic: 'enso.index_monthly' })], params: [],
        outputs: [port({ name: 'events', kind: 'table', semantic: 'enso.events', valueKind: 'none' })] },
      composable: { outputSemantics: 'enso.events', crsBehavior: 'preserve', preconditions: [{ check: 'consecutive_months', text: t('Months consecutive and ascending', '月份连续且升序') }], postconditions: [] },
      verifiable: { applicability: t('Monthly ONI series', '月度 ONI 序列'), qualityCriteria: [{ check: 'parity.within_tol', text: t('Reproduces enso_events.csv', '与 enso_events.csv 一致') }], referenceCases: [], reports: [] },
      extensions: exec('ninocrop.skill.noaa-events', { in: { months: { param: 'months', pick: ['period', 'oni'] } }, out: { events: 'events' }, params: [] }),
    }),
    card({
      id: 'gc:operator/ninocrop.ren-jin-flavour', version: '1.0.0', type: 'operator', source: 'third_party', status: 'public',
      discoverable: { name: t('Ren & Jin EP/CP flavour', 'Ren & Jin 东部型/中部型分类'), summary: t('Classifies each El Niño as eastern- or central-Pacific from the Niño-3/Niño-4 transform at its peak season.', '以峰值季节的 Niño-3/Niño-4 变换判定每次厄尔尼诺为东太平洋型或中太平洋型。'), topics: ['ENSO'], concepts: ['enso.flavour'], keywords: ['flavour', 'ep', 'cp', 'modoki', '类型', '中部型'], coverage: {}, provider },
      invocable: { binding: { protocol: 'geomcp', uri: `geomcp://${NINO.id}/resource.ninocrop.skill.ren-jin-flavour@1.0.0` }, auth: 'project',
        inputs: [port({ name: 'months', kind: 'table', semantic: 'enso.index_monthly' })], params: [],
        outputs: [port({ name: 'events', kind: 'table', semantic: 'enso.flavour', valueKind: 'categorical' })] },
      composable: { outputSemantics: 'enso.flavour', crsBehavior: 'preserve', preconditions: [], postconditions: [] },
      verifiable: { applicability: t('Monthly Niño-3/4 with event ids', '带事件编号的月度 Niño-3/4'), qualityCriteria: [{ check: 'parity.within_tol', text: t('Reproduces flavour_rj of enso_events.csv', '与 enso_events.csv 的 flavour_rj 一致') }], referenceCases: [], reports: [] },
      extensions: exec('ninocrop.skill.ren-jin-flavour', { in: { months: { param: 'months', pick: ['period', 'nino3', 'nino4', 'oni', 'event_id'] } }, out: { events: 'events' }, params: [] }),
    }),
    card({
      id: 'gc:operator/ninocrop.bh-fdr', version: '1.0.0', type: 'operator', source: 'third_party', status: 'public',
      discoverable: { name: t('Benjamini–Hochberg FDR', 'Benjamini–Hochberg 错误发现率'), summary: t('Which of many p-values survive false-discovery-rate control at level α.', '多个 p 值中哪些在 α 水平的错误发现率控制下仍然显著。'), topics: ['statistics'], concepts: ['stats.multiple_testing'], keywords: ['fdr', 'multiple testing', 'p value', '多重检验'], coverage: {}, provider },
      invocable: { binding: { protocol: 'geomcp', uri: `geomcp://${NINO.id}/resource.ninocrop.skill.bh-fdr@1.0.0` }, auth: 'project',
        inputs: [port({ name: 'table', kind: 'table', semantic: '*' })],
        params: [{ name: 'column', type: 'string', default: 'p_flavour', required: true, description: t('Column holding the p-values', 'p 值所在列') }, { name: 'alpha', type: 'number', unit: 'probability', default: 0.1, min: 0.001, max: 1 }],
        outputs: [port({ name: 'discoveries', kind: 'table', semantic: 'stats.multiple_testing', valueKind: 'boolean' })] },
      composable: { outputSemantics: 'stats.multiple_testing', crsBehavior: 'preserve', preconditions: [], postconditions: [] },
      verifiable: { applicability: t('Independent or positively dependent tests', '独立或正相关的检验'), qualityCriteria: [{ check: 'parity.within_tol', text: t('Reproduces the *_fdr flags of rb_i1.csv', '与 rb_i1.csv 的 *_fdr 标记一致') }], referenceCases: [], reports: [] },
      extensions: exec('ninocrop.skill.bh-fdr', { in: { table: { param: 'p_values', column: '@column' } }, out: { discoveries: '.' }, params: ['alpha'] }),
    }),
    card({
      id: 'gc:model/ninocrop.yield-enso-response', version: '1.0.0', type: 'model', source: 'third_party', status: 'public',
      discoverable: { name: t('Yield response to ENSO amplitude and flavour (I1)', '单产对 ENSO 强度与类型的响应（I1）'), summary: t('Per crop × region: amplitude-only, flavour-only and full models of relative yield, with HAC Wald tests and cross-validated R².', '逐作物 × 区域：仅强度、仅类型与完整模型的相对单产回归，含 HAC Wald 检验和交叉验证 R²。'), topics: ['agriculture', 'ENSO'], concepts: ['crop.yield_response'], keywords: ['yield', 'gdhy', 'enso', 'regression', '单产', '作物'], coverage: { bbox: [-180, -45, 180, 50] }, provider },
      invocable: { binding: { protocol: 'geomcp', uri: `geomcp://${NINO.id}/resource.ninocrop.model.yield-enso-response@1.0.0` }, auth: 'project',
        inputs: [port({ name: 'panel', kind: 'table', semantic: 'crop.yield_panel', description: t('Read on the node (shown for provenance)', '在节点上读取（用于溯源）') })],
        params: [{ name: 'crop', type: 'string', default: 'maize', required: true }, { name: 'region', type: 'string', default: 'India', required: true }, { name: 'flavour_labels', type: 'enum', enum: ['rj', 'tk', 'n3'], default: 'rj' }],
        outputs: [port({ name: 'fit', kind: 'table', semantic: 'crop.yield_response', valueKind: 'none' })] },
      composable: { outputSemantics: 'crop.yield_response', crsBehavior: 'preserve', preconditions: [], postconditions: [] },
      verifiable: { applicability: t('GDHY panels 1981–2016', 'GDHY 面板 1981–2016'), qualityCriteria: [{ check: 'parity.within_tol', text: t('Reproduces every row of rb_i1.csv', '与 rb_i1.csv 每一行一致') }], referenceCases: [], reports: [] },
      extensions: exec('ninocrop.model.yield-enso-response', { in: { panel: null }, out: { fit: '.' }, params: ['crop', 'region', 'flavour_labels'] }),
    }),
  ];
}

/** GeoHarness operators (gh-compute-01) the case needs: parity checks and mapping tables onto regions. */
function platformCards(): GeoCard[] {
  const platform = { id: 'platform', name: 'GeoHarness public products', node: 'gh-compute-01' };
  return [
    card({
      id: 'gc:operator/table-compare', version: '1.0.0', type: 'operator', source: 'public', status: 'public',
      discoverable: { name: t('Parity check against a recorded table', '与记录表逐值对照'), summary: t('Compares a re-run with the table a study recorded, value by value, and fails if any value differs by more than the tolerance.', '将重新运行的结果与研究记录的表逐值比较；任一值差异超过容差即判定失败。'), topics: ['reproducibility'], concepts: ['qa.parity'], keywords: ['parity', 'reproduce', 'compare', '复现', '对照', '一致'], coverage: {}, provider: platform, license: 'Apache-2.0' },
      invocable: { binding: { protocol: 'geomcp', uri: 'geomcp://gh-compute-01/table-compare@1.0.0' }, auth: 'public',
        inputs: [port({ name: 'candidate', kind: 'table', semantic: '*' }), port({ name: 'reference', kind: 'table', semantic: '*' })],
        params: [
          { name: 'candidate_path', type: 'string', default: '' }, { name: 'candidate_filter', type: 'string', default: '' }, { name: 'reference_filter', type: 'string', default: '' },
          { name: 'fields', type: 'string', required: true }, { name: 'key', type: 'string', default: '' }, { name: 'x', type: 'string', default: '' },
          { name: 'tol', type: 'number', unit: 'abs', default: 1e-9, min: 0 },
        ],
        outputs: [port({ name: 'parity', kind: 'table', semantic: 'qa.parity', valueKind: 'none' })] },
      composable: { outputSemantics: 'qa.parity', crsBehavior: 'preserve', preconditions: [], postconditions: [{ check: 'parity.within_tol', text: t('Every value within tolerance', '每个值都在容差之内') }] },
      verifiable: { applicability: t('Tables with comparable rows', '行可对应的表'), qualityCriteria: [{ check: 'parity.within_tol', text: t('Max |Δ| ≤ tol and no text mismatch', '最大 |Δ| ≤ 容差且文本一致') }, { check: 'parity.rows_match', text: t('Every row has a counterpart', '每一行都有对应行') }], referenceCases: [], reports: [] },
    }),
    card({
      id: 'gc:operator/region-join', version: '1.0.0', type: 'operator', source: 'public', status: 'public',
      discoverable: { name: t('Join a table to regions', '表格关联到区域'), summary: t('Attaches table rows to polygons by a key column and selects the field to map.', '按键列把表格行关联到多边形，并选定要制图的字段。'), topics: ['cartography', 'tables'], concepts: [], keywords: ['join', 'regions', 'table', '关联', '区域'], coverage: {}, provider: platform, license: 'Apache-2.0' },
      invocable: { binding: { protocol: 'geomcp', uri: 'geomcp://gh-compute-01/region-join@1.0.0' }, auth: 'public',
        inputs: [port({ name: 'table', kind: 'table', semantic: '*' }), port({ name: 'zones', kind: 'vector', geometry: 'polygon', crs: 'any', semantic: '*' })],
        params: [{ name: 'key', type: 'string', default: 'region', required: true }, { name: 'field', type: 'string', default: 'share', required: true }, { name: 'filter', type: 'string', default: '' }, { name: 'expect_unmatched', type: 'string', default: '', description: t('Row keys that have no polygon by design (comma-separated)', '按设计没有多边形的行键（逗号分隔）') }],
        outputs: [port({ name: 'features', kind: 'vector', geometry: 'polygon', inherit: { semantic: 'table', crs: 'zones' } })] },
      composable: { outputSemantics: 'cartography.joined', crsBehavior: 'preserve', preconditions: [], postconditions: [{ check: 'join.complete', text: t('Every polygon has a row', '每个多边形都有对应行') }] },
      verifiable: { applicability: t('Key values match exactly (case-insensitive)', '键值精确匹配（不区分大小写）'), qualityCriteria: [{ check: 'join.complete', text: t('No unmatched polygons or rows', '无未匹配的多边形或行') }], referenceCases: [], reports: [] },
    }),
    card({
      id: 'gc:data/ninocrop-regions', version: '1.0.0', type: 'data', source: 'third_party', status: 'public',
      discoverable: { name: t('ENSO crop-risk study regions (18 boxes)', 'ENSO 作物风险研究区（18 个矩形区）'), summary: t('The 18 study regions as defined in the study code (f2_step2_exposure.REGIONS), served as polygons by gh-data-01 so the node\'s regional tables can be mapped.', '研究代码（f2_step2_exposure.REGIONS）定义的 18 个研究区，由 gh-data-01 以多边形提供，用于为节点的分区表制图。'), topics: ['regions'], concepts: ['study.region'], keywords: ['regions', 'enso', '研究区', '区域'], coverage: { bbox: [-180, -45, 180, 50] }, provider: { id: 'nino-study', name: 'ENSO crop-risk study (geometry served by GeoHarness)', node: 'gh-data-01' } },
      invocable: { binding: { protocol: 'geomcp', uri: 'geomcp://gh-data-01/layer.get@1.0.0' }, auth: 'public', inputs: [], params: [],
        outputs: [port({ name: 'zones', kind: 'vector', geometry: 'polygon', crs: 'EPSG:4326', semantic: 'study.region', valueKind: 'none' })] },
    }),
  ];
}

// ─── The case as a workflow ──────────────────────────────────────────────────

export interface CaseParam { key: string; type: 'int' | 'number' | 'enum' | 'string'; default: number | string; options?: (number | string)[]; min?: number; max?: number; unit?: string; label: { en: string; 'zh-CN': string } }
export interface CaseChapter { id: string; title: { en: string; 'zh-CN': string }; steps: string[]; reruns: boolean }

export const CASE = {
  id: 'nino-crop-risk',
  workflowId: 'gc:workflow/nino-crop-risk-case',
  goal: 'enso.crop_risk',
  title: t('When El Niño comes, what happens to cropland?', '厄尔尼诺来了，农田会怎样？'),
  subtitle: t('ENSO and global crop risk: from climate hazard to farm decisions', 'ENSO 与全球作物风险：从气候危险到农户决策'),
  question: t('How much cropland faces growing-season drought or heat beyond chance during El Niño, how does that exposure turn into yield losses, and when does a Niño-3.4 forecast help farmers act ahead?', '厄尔尼诺期间，全球有多少农田在生长季真正面临超出偶然的干旱或高温？这种暴露如何转化为产量损失，ENSO 预报又在什么条件下能帮助农户提前行动？'),
  source: NINO.dir,
  params: [
    { key: 'lead', type: 'int', default: 4, min: 1, max: 6, unit: 'month', label: t('Forecast lead', '预报提前期') },
    { key: 'threshold', type: 'enum', default: 0.5, options: [0.5, 1, 1.5], unit: '°C', label: t('Event threshold (Niño-3.4 ≥)', '事件阈值（Niño-3.4 ≥）') },
    { key: 'crop', type: 'enum', default: 'maize', options: ['maize', 'rice', 'soybean', 'wheat'], label: t('Yield panel: crop', '单产面板：作物') },
    { key: 'region', type: 'string', default: 'India', label: t('Yield panel: region', '单产面板：区域') },
  ] satisfies CaseParam[],
  chapters: [
    { id: 'hazard', title: t('Which El Niño events, by the NOAA rule', '按 NOAA 规则有哪些厄尔尼诺事件'), steps: ['e1', 'e2'], reruns: true },
    { id: 'modulation', title: t('Eastern- or central-Pacific flavour', '东太平洋型还是中太平洋型'), steps: ['f1', 'f2'], reruns: true },
    { id: 'exposure', title: t('Share of cropland exposed, by region', '各区域农田暴露比例'), steps: ['x1', 'x2'], reruns: false },
    { id: 'impact', title: t('Yield response to amplitude and flavour', '单产对强度与类型的响应'), steps: ['y1', 'y2', 'q1', 'q2'], reruns: true },
    { id: 'value', title: t('When a forecast is worth acting on', '预报何时值得据以行动'), steps: ['v1', 'v2', 'v3', 'n1', 'n2', 'n3'], reruns: true },
    { id: 'limits', title: t('What the study does and does not show', '研究说明了什么、没有说明什么'), steps: ['u1'], reruns: false },
  ] satisfies CaseChapter[],
};

const S = (id: string, cardId: string, inputs: Record<string, string>, params: Record<string, string | number | boolean>, title: string) => ({ id, cardId, inputs, params, title });

/** Steps of the case; `${lead}` etc. are filled from the case parameters. */
const STEPS = [
  S('e1', 'gc:operator/ninocrop.noaa-events', { months: 'card:gc:data/ninocrop.enso-months' }, {}, 'El Niño and La Niña episodes from ONI'),
  S('e2', 'gc:operator/table-compare', { candidate: 'step:e1.events', reference: 'card:gc:data/ninocrop.enso-events' }, { candidate_filter: 'kind=el_nino', key: 'start', fields: 'end,n_months,peak_oni,ongoing', tol: 1e-9 }, 'Parity with enso_events.csv'),
  S('f1', 'gc:operator/ninocrop.ren-jin-flavour', { months: 'card:gc:data/ninocrop.enso-months' }, {}, 'EP/CP flavour of each El Niño'),
  S('f2', 'gc:operator/table-compare', { candidate: 'step:f1.events', reference: 'card:gc:data/ninocrop.enso-events' }, { fields: 'flavour=flavour_rj,nct_minus_nwp', tol: 1e-9 }, 'Parity with the recorded flavours'),
  S('x1', 'gc:operator/region-join', { table: 'card:gc:data/ninocrop.ra-region-totals', zones: 'card:gc:data/ninocrop-regions' }, { key: 'region', field: 'share', expect_unmatched: 'other / unassigned' }, 'Exposure share onto the 18 regions'),
  S('x2', 'gc:operator/choropleth', { features: 'step:x1.features' }, { classes: 5 }, 'Map of exposed cropland share'),
  S('y1', 'gc:model/ninocrop.yield-enso-response', { panel: 'card:gc:data/ninocrop.rb-gdhy-panel' }, { crop: '${crop}', region: '${region}', flavour_labels: 'rj' }, 'Yield model for one crop × region'),
  S('y2', 'gc:operator/table-compare', { candidate: 'step:y1.fit', reference: 'card:gc:data/ninocrop.rb-i1' }, { key: 'crop+region', fields: 'n,r2_amp,r2_full,cvr2_full,p_flavour,p_amplitude,b_oni_pos,se_oni_pos', tol: 1e-9 }, 'Parity with rb_i1.csv'),
  S('q1', 'gc:operator/ninocrop.bh-fdr', { table: 'card:gc:data/ninocrop.rb-i1' }, { column: 'p_flavour', alpha: 0.1 }, 'FDR across all 58 crop × region tests'),
  S('q2', 'gc:operator/table-compare', { candidate: 'step:q1.discoveries', reference: 'card:gc:data/ninocrop.rb-i1' }, { candidate_path: 'discoveries', fields: '.=p_flavour_fdr', tol: 0 }, 'Parity with the recorded FDR flags'),
  S('v1', 'gc:model/ninocrop.nino34-damped-persistence', { features: 'card:gc:data/ninocrop.ensopred-features' }, { lead: '${lead}', threshold: '${threshold}', include_unverified: false }, 'Damped-persistence hindcasts'),
  S('v2', 'gc:operator/ninocrop.relative-economic-value', { forecasts: 'step:v1.forecasts' }, {}, 'Economic value of the damped forecast'),
  S('v3', 'gc:operator/table-compare', { candidate: 'step:v2.value', reference: 'card:gc:data/ninocrop.rc-rev' }, { candidate_path: 'curve', reference_filter: 'model=damped;lead=${lead};threshold=${threshold}', fields: 'rev=rev_prob', x: 'cost_loss', tol: 1e-9 }, 'Parity with rc_rev.csv'),
  S('n1', 'gc:model/ninocrop.nino34-nmme-mme', { features: 'card:gc:data/ninocrop.ensopred-features' }, { lead: '${lead}', threshold: '${threshold}' }, 'NMME benchmark hindcasts'),
  S('n2', 'gc:operator/ninocrop.relative-economic-value', { forecasts: 'step:n1.forecasts' }, {}, 'Economic value of the NMME forecast'),
  S('n3', 'gc:operator/table-compare', { candidate: 'step:n2.value', reference: 'card:gc:data/ninocrop.rn-rev' }, { candidate_path: 'curve', reference_filter: 'model=nmme;lead=${lead};threshold=${threshold}', fields: 'rev=rev_prob', x: 'cost_loss', tol: 1e-9 }, 'Parity with rn_rev.csv'),
  S('u1', 'gc:skill/uncertainty-note', {}, { headline: 'Re-run of the ENSO crop-risk study on its own GeoNode; each re-run step is compared value by value with the table the study recorded.' }, 'Limits and caveats'),
];

const LIMITS = [
  'Exposure (ra_region_totals) is the recorded result of the revision run: rebuilding it needs about 13 GB of gridded inputs and 1 h, which the node does not serve.',
  'The manuscript is a draft and not peer reviewed; the node operator and the licences of the derived tables are not yet declared.',
  'GDHY yields end in 2016.',
  'Live forecasts beyond the last observed month (2026-08) are excluded: value can only be scored on observed outcomes.',
];

function workflowCard(): GeoCard {
  return card({
    id: CASE.workflowId, version: '1.0.0', type: 'workflow', source: 'third_party', status: 'public',
    discoverable: { name: CASE.title, summary: t(`Reproduces the ENSO crop-risk case on its GeoNode ${NINO.id}: events, flavours, exposure map, yield response with FDR, and the economic value of damped-persistence and NMME forecasts. Every re-run is checked value by value against the study's recorded tables.`, `在案例自己的 GeoNode ${NINO.id} 上复现 ENSO 作物风险案例：事件、类型、暴露地图、单产响应与 FDR、阻尼持续性与 NMME 预报的经济价值。每一步重算都与研究记录的表逐值对照。`), topics: ['case study', 'ENSO', 'agriculture'], concepts: [CASE.goal, 'forecast.economic_value', 'crop.exposure_share'], keywords: ['case', 'enso', 'el nino', 'crop', 'nino', '案例', '厄尔尼诺', '作物', '复现'], coverage: { bbox: [-180, -45, 180, 50], description: t('18 study regions; ENSO 1979–2026', '18 个研究区；ENSO 1979–2026') }, provider },
    invocable: { binding: { protocol: 'local', uri: 'workflow://nino-crop-risk-case' }, auth: 'project', inputs: [], params: [], outputs: [port({ name: 'value', kind: 'table', semantic: 'forecast.economic_value' })] },
    workflow: { steps: STEPS.map(({ title: _t, ...s }) => s), acceptance: [], slots: ['params.lead', 'params.threshold', 'params.crop', 'params.region'] },
    extensions: { 'case/1': { id: CASE.id, chapters: CASE.chapters, source: NINO.dir } },
  });
}

/** The case plan with parameters filled in. */
export function casePlan(params: Record<string, string | number>, taskId?: string): Plan {
  const v = { ...Object.fromEntries(CASE.params.map((p) => [p.key, p.default])), ...params } as Record<string, string | number>;
  const fill = (x: string | number | boolean) => {
    if (typeof x !== 'string') return x;
    const whole = x.match(/^\$\{(\w+)\}$/);
    if (whole) return v[whole[1]];
    return x.replace(/\$\{(\w+)\}/g, (_, k) => String(v[k]));
  };
  return {
    id: `plan_case_${Date.now().toString(36)}`,
    taskId,
    origin: 'template',
    attempt: 1,
    steps: STEPS.map((s) => ({ ...s, version: '1.0.0', params: Object.fromEntries(Object.entries(s.params).map(([k, x]) => [k, fill(x)])) as Record<string, string | number | boolean>, rationale: `Case workflow ${CASE.workflowId}: ${s.title}.` })),
    assumptions: LIMITS,
  };
}

export const CASE_GOAL = {
  match: [/enso|el ?ni[nñ]o|la ?ni[nñ]a|nino|厄尔尼诺|拉尼娜|恩索/i, /crop|yield|farm|agri|forecast|risk|case|作物|农田|单产|产量|预报|风险|案例|复现/i],
  outputs: [
    { semantic: 'enso.events', form: 'table' as const },
    { semantic: 'cartography.map', form: 'map' as const },
    { semantic: 'crop.yield_response', form: 'table' as const },
    { semantic: 'forecast.economic_value', form: 'table' as const },
    { semantic: 'qa.parity', form: 'report' as const },
  ],
  acceptance: [
    { id: 'parity', text: t('Every re-run step matches the recorded table', '每一步重算都与记录表一致'), check: 'checks:parity.within_tol' },
    { id: 'map', text: t('Map of exposed cropland share by region', '按区域的农田暴露比例地图'), check: 'output:cartography.map' },
    { id: 'note', text: t('Limits of the study stated', '说明研究的局限'), check: 'output:report.uncertainty' },
  ] as TaskSpec['acceptance'],
};

// ─── Loading ─────────────────────────────────────────────────────────────────

let loaded = false;
function install(describe: { geocards: NodeCard[] }) {
  const ours = new Set<string>();
  const cards = [
    ...describe.geocards.filter((c) => c.type === 'data').map(dataCard),
    ...callableCards(),
    ...platformCards(),
    workflowCard(),
  ];
  const regionsFile = `${DATA_DIR}/sources/nino/regions.geojson`;
  if (existsSync(regionsFile)) {
    const geojson = JSON.parse(readFileSync(regionsFile, 'utf8'));
    for (const c of cards) if (c.id === 'gc:data/ninocrop-regions' || c.id === CASE.workflowId) c.preview = { geojson };
  }
  for (const c of cards) {
    ours.add(c.id);
    const i = CARDS.findIndex((x) => x.id === c.id);
    if (i >= 0) CARDS[i] = c;
    else CARDS.push(c);
  }
  for (const k of [...NINO_CONCEPTS, { id: CASE.goal, label: t('ENSO crop-risk case', 'ENSO 作物风险案例'), broader: [], related: ['forecast.economic_value', 'crop.exposure_share'], alignment: 'aligned' as const }, { id: 'cartography.joined', label: t('table joined to regions', '关联到区域的表'), broader: [], related: [], alignment: 'aligned' as const }]) {
    if (!CONCEPTS.some((c) => c.id === k.id)) CONCEPTS.push(k);
  }
  loaded = true;
  return ours.size;
}

/** Load the node's cards (live geo.describe, falling back to the last cached copy). */
export async function loadNinoCase(): Promise<{ cards: number; live: boolean } | null> {
  try {
    const res = await fetch(`${NINO.url}/geomcp`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'geo.describe', params: {} }), signal: AbortSignal.timeout(5000) });
    const body = await res.json();
    if (!body.result?.geocards) throw new Error(body.error?.message ?? 'no geocards');
    mkdirSync(`${DATA_DIR}/cache`, { recursive: true });
    writeFileSync(CACHE, JSON.stringify(body.result));
    return { cards: install(body.result), live: true };
  } catch (err) {
    if (existsSync(CACHE)) return { cards: install(JSON.parse(readFileSync(CACHE, 'utf8'))), live: false };
    console.warn(`[cases] ${NINO.id} not reachable at ${NINO.url} and no cached describe: ${(err as Error).message}`);
    return null;
  }
}

export const ninoLoaded = () => loaded;
