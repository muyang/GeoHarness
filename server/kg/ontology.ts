/**
 * GeoKG ontology: the classes of things the platform knows and the typed relations between them. The graph
 * (graph.ts) is built from the GeoCards, the concepts, the case studies peers publish (with their papers) and a
 * curated GIS knowledge base (gis.ts); every node has exactly one class and every edge one relation below.
 */
type L = { en: string; 'zh-CN': string };
const t = (en: string, zh: string): L => ({ en, 'zh-CN': zh });

export const CLASSES = {
  Concept: { label: t('Concept', '概念'), text: t('A quantity or feature type (population count, flood depth, road): what ports and goals are typed by.', '数量或要素类型（人口计数、洪水深度、道路）：端口与目标的语义类型。') },
  Dataset: { label: t('Dataset', '数据'), text: t('A data GeoCard: a layer or table a node serves for any area.', '数据 GeoCard：节点可为任意区域提供的图层或表。') },
  Operator: { label: t('Operator', '算子'), text: t('An operator GeoCard: a contract-checked computation.', '算子 GeoCard：经契约检查的计算。') },
  Model: { label: t('Model', '模型'), text: t('A model GeoCard (crop, climate, risk models).', '模型 GeoCard（作物、气候、风险模型）。') },
  Workflow: { label: t('Workflow', '工作流'), text: t('A workflow GeoCard: steps that answer a question end to end.', '工作流 GeoCard：端到端回答问题的步骤。') },
  Skill: { label: t('Skill', '技能'), text: t('A skill or agent GeoCard.', '技能或智能体 GeoCard。') },
  Knowledge: { label: t('Knowledge base', '知识库'), text: t('A knowledge GeoCard published on the platform.', '平台上发布的知识 GeoCard。') },
  Goal: { label: t('Task template', '任务模板'), text: t('A question the planner recognises, with the outputs and acceptance checks it requires.', '规划器识别的问题类型，及其所需输出与验收检查。') },
  CaseStudy: { label: t('Case study', '案例研究'), text: t('A published study reproduced on the platform: question, method steps, data, operators and caveats.', '在平台上复现的已发表研究：问题、方法步骤、数据、算子与注意事项。') },
  Publication: { label: t('Publication', '文献'), text: t('A paper (by DOI) that describes a method or a dataset.', '描述方法或数据的论文（按 DOI）。') },
  Indicator: { label: t('SDG target / indicator', 'SDG 目标 / 指标'), text: t('A Sustainable Development Goal target or indicator a case study informs.', '案例研究所支撑的可持续发展目标或指标。') },
  Method: { label: t('Method', '方法'), text: t('A GIS method (zonal statistics, 2SFCA, network service area …).', 'GIS 方法（分区统计、两步移动搜索法、路网服务区等）。') },
  Principle: { label: t('Principle', '原则'), text: t('GIS knowledge that keeps results right (sum counts, geodesic areas, matching periods).', '保证结果正确的 GIS 知识（计数求和、大地面积、时间一致）。') },
  Pitfall: { label: t('Pitfall', '误区'), text: t('A known way analyses go wrong (MAUP, ecological fallacy, buffering in degrees).', '分析常见的出错方式（可塑面积单元问题、生态谬误、按度缓冲）。') },
  Provider: { label: t('Provider', '提供方'), text: t('Who publishes a card.', '卡片的发布者。') },
  License: { label: t('Licence', '许可'), text: t('Terms of use of a card.', '卡片的使用条款。') },
  Candidate: { label: t('Discovered dataset', '待审数据'), text: t('An open dataset a peer\'s discovery crawler found (with the paper that documents it), not yet reviewed or served on the platform.', '同伴节点的发现爬虫找到的开放数据（附说明它的论文），尚未审核、尚未在平台提供。') },
  Node: { label: t('GeoNode', '节点'), text: t('The compute or data node that serves a card.', '提供卡片服务的计算或数据节点。') },
} as const;
export type KgClass = keyof typeof CLASSES;

/** Relations: label, domain → range, and how strongly retrieval spreads along them (0–1). */
export const RELATIONS = {
  broader: { label: t('is narrower than', '属于'), domain: ['Concept'], range: ['Concept'], w: 0.55 },
  related: { label: t('is related to', '相关'), domain: ['Concept'], range: ['Concept'], w: 0.35 },
  measures: { label: t('measures', '度量'), domain: ['Dataset', 'Model'], range: ['Concept'], w: 0.7 },
  consumes: { label: t('takes as input', '输入'), domain: ['Operator', 'Model', 'Workflow', 'Skill'], range: ['Concept'], w: 0.45 },
  produces: { label: t('produces', '产出'), domain: ['Operator', 'Model', 'Workflow', 'Skill', 'Goal'], range: ['Concept'], w: 0.8 },
  answers: { label: t('answers', '回答'), domain: ['CaseStudy'], range: ['Concept'], w: 0.9 },
  uses: { label: t('uses data', '使用数据'), domain: ['CaseStudy'], range: ['Dataset'], w: 0.8 },
  implementedBy: { label: t('is implemented by', '由…实现'), domain: ['CaseStudy', 'Method'], range: ['Operator', 'Workflow'], w: 0.9 },
  appliesMethod: { label: t('applies', '应用方法'), domain: ['CaseStudy', 'Operator'], range: ['Method'], w: 0.75 },
  cites: { label: t('cites', '引用'), domain: ['CaseStudy', 'Method', 'Principle', 'Pitfall', 'Operator'], range: ['Publication'], w: 0.6 },
  describedIn: { label: t('is described in', '见于'), domain: ['Dataset', 'Candidate'], range: ['Publication'], w: 0.6 },
  suggestsFor: { label: t('could add data on', '可补充'), domain: ['Candidate', 'Publication'], range: ['Concept'], w: 0.3 },
  informs: { label: t('informs', '支撑'), domain: ['CaseStudy'], range: ['Indicator'], w: 0.5 },
  about: { label: t('is about', '关于'), domain: ['Method', 'Principle', 'Pitfall'], range: ['Concept'], w: 0.65 },
  guards: { label: t('is checked in', '检查于'), domain: ['Principle', 'Pitfall'], range: ['Operator', 'Goal'], w: 0.55 },
  providedBy: { label: t('is provided by', '提供方'), domain: ['Dataset', 'Operator', 'Model', 'Workflow', 'Skill', 'Knowledge'], range: ['Provider'], w: 0.15 },
  licensedAs: { label: t('is licensed as', '许可'), domain: ['Dataset', 'Operator', 'Model', 'Workflow', 'Skill', 'Knowledge'], range: ['License'], w: 0.1 },
  hostedOn: { label: t('runs on', '运行于'), domain: ['Dataset', 'Operator', 'Model', 'Workflow', 'Skill'], range: ['Node'], w: 0.1 },
} as const;
export type Relation = keyof typeof RELATIONS;

export function ontology() {
  return {
    classes: Object.entries(CLASSES).map(([id, c]) => ({ id, ...c })),
    relations: Object.entries(RELATIONS).map(([id, r]) => ({ id, label: r.label, domain: r.domain, range: r.range })),
  };
}
