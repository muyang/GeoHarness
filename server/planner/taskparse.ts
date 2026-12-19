import type { TaskSpec } from '../../shared/schema/index.ts';
import { parsePeriod } from '../../shared/ref.ts';
import { visibleCards, allConcepts, getConcept, newId } from '../store.ts';
import { plausibleRange } from '../../shared/plausibility.ts';
import { PROXIMITY, STUDY_AREA } from '../seed.ts';
import { CASE, CASE_GOAL } from '../cases/nino.ts';
import type { Place } from '../peers.ts';

export interface MapContext {
  bbox?: [number, number, number, number];
  selection?: string;
  /** The country the box lies in (ISO3), when known: admin levels are numbered per country. */
  iso3?: string | null;
}

const t = (en: string, zh: string) => ({ en, 'zh-CN': zh });

/** "Values are physically possible" when the concept has known bounds (catches unit, no-data and join errors). */
const rangeCheck = (semantic: string): TaskSpec['acceptance'] => {
  const r = plausibleRange(semantic);
  return r ? [{ id: 'range', text: t(`Every value physically plausible (${r.why})`, `所有数值在合理物理范围内（${r.why}）`), check: 'checks:range.plausible' }] : [];
};
/** Goal templates: what a known goal needs as outputs and acceptance checks. */
type Goal = {
  outputs: NonNullable<TaskSpec['outputs']['value']>;
  acceptance: TaskSpec['acceptance'];
  timeBlocking: boolean;
  match: RegExp[];
  label: { en: string; 'zh-CN': string };
  /** Indicator goals: a value per admin unit anywhere in the world (data from public-goods nodes). */
  indicator?: boolean;
  /** Indicator goals that need a period (rainfall): default to the last full year. */
  needsPeriod?: boolean;
  /** Values exist only per country (World Bank, FAOSTAT): results are always by country. */
  countryLevel?: boolean;
  /** A per-country goal's counterpart below the country level (gridded or sub-national data): used when the question
   *  names a finer unit ("by province") or a place inside a country ("GDP per capita of Hubei"). */
  finer?: string;
  /** A published method (case study): wins over a goal made from data keywords alone. */
  method?: boolean;
  /** Read from imagery: the picture itself is a result too, and with no period the last growing season is used. */
  imagery?: boolean;
  /** The data behind it is a raster, so the raster itself is the default result: zones only when asked for. */
  raster?: boolean;
  /** The data behind it is features (points, lines, polygons), so the features themselves are the default result. */
  vector?: boolean;
  /** The raster behind the per-zone value has a meaning and a legend of its own (the water behind a water share). */
  own?: { raster: string };
  /** Always a raster (a classification of an image): never grouped by zone. */
  rasterOnly?: boolean;
  /** Read from one quantity at two periods (before and after a fire): the two periods are asked for, not one. */
  pair?: boolean;
};
const IMAGE = { semantic: 'cartography.image', form: 'map' } as const;
/** An index computed from imagery: per zone as any indicator, plus the raster itself, drawn and downloadable. */
const I = (semantic: string, en: string, zh: string, match: RegExp[]): Goal => {
  const g = G(semantic, en, zh, match, { imagery: true, raster: true });
  return { ...g, outputs: [...g.outputs.slice(0, 2), IMAGE, ...g.outputs.slice(2)],
    acceptance: [...g.acceptance, { id: 'image', text: t('Raster of the result (image and GeoTIFF)', '结果栅格（图像与 GeoTIFF）'), check: 'output:cartography.image' }] };
};
const FEATURES = { semantic: 'cartography.features', form: 'map' } as const;
const FEATURES_CHECK = { id: 'features', text: t('The features in the area, on the map and as GeoJSON', '区域内的要素（地图与 GeoJSON）'), check: 'output:cartography.features' };
const MAP = { semantic: 'cartography.map', form: 'map' } as const;
const C = (semantic: string, en: string, zh: string, match: RegExp[], extra: Partial<Goal> = {}) =>
  indicator(semantic, t(en, zh), match, [{ id: 'source', text: t('Official statistics per country, latest year unless one was asked for', '各国官方统计，未指定年份时为最新年份'), check: 'read:data' }], { countryLevel: true, ...extra });
const G = (semantic: string, en: string, zh: string, match: RegExp[], extra: Partial<Goal> = {}) =>
  indicator(semantic, t(en, zh), match, [{ id: 'cover', text: t('Every unit has data', '每个单元都有数据'), check: 'checks:coverage.complete' }], extra);
/** A goal of a published case study, accepted on the check its operator reports. */
const K = (semantic: string, en: string, zh: string, match: RegExp[], check: string, text: [string, string]) =>
  indicator(semantic, t(en, zh), match, [{ id: 'method', text: t(text[0], text[1]), check: `checks:${check}` }], { method: true });
const P = (semantic: string, en: string, zh: string, match: RegExp[]) =>
  indicator(semantic, t(en, zh), match, [{ id: 'assigned', text: t('Every feature falls inside a unit', '每个要素都落在某个单元内'), check: 'checks:points.assigned' }], { vector: true });
/** Extracted from imagery (water, built-up land, burned area): a share per zone, or the extent itself as a raster. */
const X = (semantic: string, en: string, zh: string, match: RegExp[], text: [string, string], extra: Partial<Goal>): Goal =>
  ({ ...K(semantic, en, zh, match, 'ratio.bounded', text), imagery: true, raster: true, ...extra });
/** A classification of an image: the class raster with its legend, and what its checks say about it. */
const R = (semantic: string, en: string, zh: string, match: RegExp[], check: string, text: [string, string]): Goal => ({
  outputs: [{ semantic, form: 'raster' }, { semantic: 'report.uncertainty', form: 'report' }],
  acceptance: [{ id: 'method', text: t(text[0], text[1]), check: `checks:${check}` }, OWN_RASTER(semantic), { id: 'note', text: t('Method and its limits stated', '说明方法及其局限'), check: 'output:report.uncertainty' }],
  timeBlocking: false, match, label: t(en, zh), indicator: true, imagery: true, rasterOnly: true, method: true,
});
const OWN_RASTER = (semantic: string) => ({ id: 'raster', text: t('The result on the map with its legend, and as a GeoTIFF', '结果显示在地图上并附图例，同时提供 GeoTIFF'), check: `output:${semantic}` });
/** A unit finer than a country is named, and countries are not what is compared. */
const SUBNAT = /^(?![\s\S]*(?:countr|各国|国家))[\s\S]*(?:district|count(?:y|ies)|province|\bstates?\b|prefecture|\bcit(?:y|ies)\b|municipal|canton|sub-?national|regional|by region|grid|各区|分区|区县|各县|县区|各省|分省|省份|各州|各市|地级市|乡镇|街道|网格|格网)/i;
const NEAR = /distance|close to|closest|near|proximity|far from|away from|remote from|距离|靠近|邻近|临近|远离|附近/i;
const NEAR_TO: Record<string, RegExp> = {
  road: /\broads?\b|highway|motorway|道路|公路/i, railway: /railway|railroad|rail line|train station|铁路|火车站/i, power_plant: /power (?:plant|station)s?|电厂|发电厂|电站/i,
  hospital: /hospital|医院/i, school: /school|学校/i, airport: /airport|机场/i, port: /sea ?port|harbou?r|\bports?\b|港口|码头/i,
};
const cropGoal = (crop: string, rx: RegExp, en: string, zh: string): Goal => C(`agriculture.production.${crop}`, `${en} production by country`, `各国${zh}产量`, [rx, /production|produc|output|harvest|grow|产量|生产|种植|收成/i]);
const mapCheck = { id: 'map', text: t('Map of the result by unit', '按单元的结果地图'), check: 'output:cartography.map' };
const indicator = (semantic: string, label: Goal['label'], match: RegExp[], acceptance: TaskSpec['acceptance'], extra: Partial<Goal> = {}): Goal => ({
  outputs: [{ semantic, form: 'table', groupBy: 'admin.boundary' }, MAP, { semantic: 'report.uncertainty', form: 'report' }],
  acceptance: [...acceptance, ...rangeCheck(semantic), mapCheck, { id: 'note', text: t('Data sources and their limits stated', '说明数据来源及其局限'), check: 'output:report.uncertainty' }],
  timeBlocking: false,
  match,
  label,
  indicator: true,
  ...extra,
});

/** Goal templates: what a known goal needs as outputs and acceptance checks. Order matters: first match wins. */
export const GOALS: Record<string, Goal> = {
  [CASE.goal]: { ...CASE_GOAL, timeBlocking: false, label: t('Reproduce the ENSO crop-risk case', '复现 ENSO 作物风险案例') },
  // Published case studies (GGPGNode cases; GeoKG cites the papers). Before the general templates: they name a method.
  'indicator.flood_exposed_share': K('flood.exposed_share', 'Share of people exposed to 100-year floods', '百年一遇洪水暴露人口比例',
    [/100[- ]?year|1[- ]in[- ]100|return period|flood (?:hazard|risk)|百年一遇|洪水(?:风险|危险)|重现期/i, /popul|people|expos|share|percent|resident|人口|暴露|比例|居民/i], 'ratio.bounded', ['Shares of people within [0, 1], flood depth > 0.15 m', '人口比例位于 [0, 1]，淹没深度 > 0.15 米']),
  'indicator.rural_access': K('accessibility.rural_access', 'Rural Access Index by area', '分区农村道路可达性指数',
    [/rural access|\bRAI\b|9\.1\.1|within 2 ?km of (?:an? )?(?:all[- ]season )?road|农村(?:道路)?可达|全天候道路/i], 'ratio.bounded', ['Shares of rural people within 2 km of a road, within [0, 1]', '道路 2 公里内农村人口比例位于 [0, 1]']),
  'indicator.spatial_access': K('accessibility.spatial_access', 'Spatial access to hospitals (2SFCA)', '医院空间可达性（两步移动搜索法）',
    [/2sfca|two[- ]step floating|floating catchment|spatial accessib|两步移动搜索|空间可达性/i], 'supply.conserved', ['Facility capacity is shared out, not created or lost', '设施能力被分摊，既不增加也不丢失']),
  'indicator.healthcare_access': K('accessibility.healthcare_within_1h', 'Share of people within 1 hour of healthcare', '1 小时内可达医疗设施的人口比例',
    [/health ?care|hospital|clinic|medical|医疗|医院|诊所|就医/i, /within|share|percent|proportion|access|reach|比例|以内|可达|覆盖/i, /hour|\bhr\b|min|access|reach|travel|小时|分钟|可达/i], 'ratio.bounded', ['Shares of people within 60 minutes, within [0, 1]', '60 分钟内人口比例位于 [0, 1]']),
  'indicator.travel_time_healthcare': G('accessibility.travel_time_healthcare', 'Travel time to healthcare by area', '分区就医出行时间',
    [/health ?care|hospital|clinic|medical|医疗|医院|诊所|就医/i, /travel time|how long|minutes? to|time to reach|出行时间|就医时间|多久|多长时间/i]),
  'indicator.travel_time_city': G('accessibility.travel_time_city', 'Travel time to cities by area', '分区到城市的出行时间',
    [/(?:travel time|time|access(?:ibility)?) to (?:the )?(?:nearest )?(?:city|cities|town|market)|remoteness|market access|到(?:最近的?)?城市的?(?:出行)?时间|偏远/i]),
  'indicator.relative_wealth': K('economy.relative_wealth_zone', 'Relative wealth by area', '分区相对财富',
    [/wealth|\brwi\b|poverty map|财富|贫困地图/i], 'points.present', ['Wealth tiles fall inside the units', '财富格网落在各单元内']),
  'indicator.urban_population_share': K('urban.population_share_grid', 'Urban population share (Degree of Urbanisation)', '城镇人口比例（城镇化等级法）',
    [/degree of urbani[sz]ation|urbani[sz]ation (?:rate|level)|urban (?:population )?share|share (?:of (?:people|population) )?(?:living )?in (?:towns|cities|urban)|城镇化(?:率|水平|等级)|城镇人口(?:比例|占比)|城市人口(?:比例|占比)/i], 'ratio.bounded', ['Urban shares within [0, 1]', '城镇人口比例位于 [0, 1]']),
  // ── Read from imagery by extraction, change or classification, and nearness to things (geonode/analysis.py) ──
  'indicator.burn_severity': X('fire.burned_share', 'Burned area and burn severity', '过火面积与烈度',
    [/burn(?:ed|t)?[- ]?(?:area|scar|severity|land)|(?:wild|forest|bush) ?fires?|fire (?:damage|scar|severity|extent)|\bdnbr\b|过火|火烧迹地|烧毁|林火|山火|火灾(?:范围|面积|损失|烈度)/i],
    ['Burned share of every unit within [0, 1]', '各单元过火占比位于 [0, 1]'], { own: { raster: 'fire.burn_severity' }, pair: true }),
  'indicator.water_extent': X('water.extent_share', 'Surface water extent', '水体范围',
    [/water (?:extent|area|surface area|coverage)|surface[- ]water|open water|(?:lake|reservoir|river|flooded) (?:area|extent|size)|水体(?:面积|范围|提取|变化)|水域(?:面积|范围|变化)|水面(?:面积|变化)|湖泊(?:面积|变化)|水库(?:面积|变化)/i],
    ['Water share of every unit within [0, 1]', '各单元水体占比位于 [0, 1]'], { own: { raster: 'water.extent' } }),
  'indicator.builtup_extent': X('urban.built_share', 'Built-up land from imagery', '影像提取建成区',
    [/built[- ]?up|urban (?:extent|expansion|sprawl|area|footprint|land)|impervious|buildings?|settlements?|建成区|城市扩张|城镇扩张|不透水面|城市用地|建筑|房屋|居民地/i,
      /chang|expan|grow|sprawl|between|since|landsat|sentinel|imagery|satellite|remote sensing|extract|detect|recogni|identif|\b(?:19[89]\d|20[012]\d)\b|变化|扩张|增长|提取|识别|检测|影像|遥感|卫星|\d{4}\s*年/i],
    ['Built-up share of every unit within [0, 1]', '各单元建成区占比位于 [0, 1]'], { own: { raster: 'urban.built_mask' } }),
  'indicator.image_clusters': R('landcover.cluster', 'Unsupervised classification of an image', '影像非监督分类',
    [/unsupervised|cluster(?:ing|s)?\b|k-?means|isodata|非监督|聚类/i, /imagery|image|sentinel|landsat|satellite|remote sensing|classif|land ?cover|影像|遥感|卫星|分类|地物/i],
    'clusters.separated', ['The classes explain at least half of the variance of the bands', '各类别解释至少一半的波段方差']),
  'indicator.landcover_classified': R('landcover.classified', 'Land-cover classification of an image', '影像土地覆盖分类',
    [/classif|land[- ]?cover map|map(?:ping)? (?:the )?land[- ]?cover|土地覆盖制图|分类|解译/i, /imagery|image|sentinel|landsat|satellite|remote sensing|supervised|maximum likelihood|影像|遥感|卫星|监督|最大似然/i],
    'agreement.overall', ['At least 60% of held-out reference cells are classified as the reference map says', '留出的参考像元中至少 60% 与参考图一致']),
  'indicator.quake_exposure': K('hazard.earthquake_exposed_share', 'People near strong earthquakes', '强震震中附近人口比例',
    [/earthquake|seismic|quake|地震/i, /popul|people|expos|affected|resident|人口|暴露|受影响|居民/i], 'ratio.bounded', ['Shares of people near epicentres within [0, 1]', '震中附近人口比例位于 [0, 1]']),
  'indicator.cyclone_exposure': K('hazard.cyclone_exposed_share', 'People near tropical-cyclone tracks', '热带气旋路径附近人口比例',
    [/cyclone|typhoon|hurricane|tropical storm|台风|飓风|气旋|热带风暴/i, /popul|people|expos|affected|resident|人口|暴露|受影响|居民/i], 'ratio.bounded', ['Shares of people near storm tracks within [0, 1]', '风暴路径附近人口比例位于 [0, 1]']),
  ...Object.fromEntries(PROXIMITY.map((x) => [`indicator.distance_${x.id}`, K(`proximity.${x.id}`, `Distance to the nearest ${x.en} by area`, `分区到最近${x.zh}的距离`,
    [NEAR, NEAR_TO[x.id]], 'features.present', [`At least one ${x.en} in or near the area`, `区域内或附近至少有一处${x.zh}`])])),
  'flood.exposure': {
    label: t('Population exposed to a flood', '洪水暴露人口'),
    match: [/flood|inundat|洪水|洪涝|淹没/i, /popul|people|exposed|resident|人口|暴露|居民|受影响|影响了|多少人|受灾|灾民/i],
    timeBlocking: true,
    outputs: [
      { semantic: 'population.exposed_count', form: 'table', groupBy: 'admin.boundary' },
      { semantic: 'cartography.map', form: 'map' },
      { semantic: 'report.uncertainty', form: 'report' },
    ],
    acceptance: [
      { id: 'time', text: t('Flood extent dates match the event', '洪水范围时间与事件一致'), check: 'temporal.overlap:flood.extent' },
      { id: 'count', text: t('Population values are counts, aggregated by sum', '人口数值为计数，按求和汇总'), check: 'valueKind:count' },
      { id: 'zones', text: t('Result per district with a map', '按区县给出结果并附地图'), check: 'output:cartography.map' },
      { id: 'note', text: t('Uncertainty note included', '包含不确定性说明'), check: 'output:report.uncertainty' },
    ],
  },
  'accessibility.transit_coverage': {
    label: t('Walking access to public transport', '公交步行可达覆盖'),
    match: [/bus|transit|stop|public transport|公交|站点|公共交通/i, /walk|cover|access|reach|步行|覆盖|可达|服务/i],
    timeBlocking: false,
    outputs: [
      { semantic: 'accessibility.population_coverage', form: 'table', groupBy: 'admin.boundary' },
      { semantic: 'cartography.map', form: 'map' },
    ],
    acceptance: [
      { id: 'network', text: t('Walking distance along the network, not a straight-line buffer', '沿路网的步行距离，而非直线缓冲区'), check: 'semantic:accessibility.walk_service_area' },
      { id: 'ratio', text: t('Coverage ratios within [0, 1] per district', '每个区县覆盖率位于 [0, 1]'), check: 'ratio.bounded' },
      { id: 'map', text: t('Map of coverage by district', '按区县的覆盖率地图'), check: 'output:cartography.map' },
    ],
  },
  // ── Foundational global datasets (GGPG node): economy, agriculture, climate, ocean, hazards, infrastructure ──
  // Below the country level (GGPG node: sub-national statistics downscaled to a grid). Before the per-country goals:
  // "by province", "各市" name the finer unit; a place inside a country switches to these too (see indicatorTask).
  'indicator.gini_subnational': G('economy.gini_subnational', 'Income inequality (Gini) by area', '分区收入不平等（基尼系数）', [/\bgini\b|income inequal|inequality of income|基尼|收入不平等|收入差距/i, SUBNAT]),
  'indicator.income_subnational': G('economy.income_per_capita_subnational', 'Income per capita by area', '分区人均收入', [/\bincomes?\b|\bgni\b|收入/i, SUBNAT]),
  'indicator.gdp_per_capita_subnational': G('economy.gdp_per_capita_subnational', 'GDP per capita by area', '分区人均 GDP', [/gdp per capita|per[- ]capita gdp|gdp per (person|head)|人均\s*(gdp|国内生产总值|生产总值)/i, SUBNAT]),
  'indicator.gdp_subnational': G('economy.gdp_grid', 'GDP by area', '分区 GDP', [/\bgdp\b|gross domestic product|economic output|国内生产总值|生产总值|经济总量|GDP/i, SUBNAT]),
  'indicator.income': { ...C('economy.gni_per_capita', 'Income (GNI per capita) by country', '各国人均收入（人均国民总收入）', [/\bgni\b|national income|income per (capita|person|head)|per[- ]capita income|(?:average|mean|household|personal) incomes?|income levels?|人均(?:国民)?(?:总)?收入|国民(?:总)?收入|居民收入|收入水平/i]), finer: 'indicator.income_subnational' },
  'indicator.gini': { ...C('economy.gini', 'Income inequality (Gini) by country', '各国收入不平等（基尼系数）', [/\bgini\b|income inequal|inequality of income|基尼|收入不平等|收入差距/i]), finer: 'indicator.gini_subnational' },
  'indicator.gdp_per_capita': { ...C('economy.gdp_per_capita', 'GDP per capita by country', '各国人均 GDP', [/gdp per capita|per[- ]capita gdp|gdp per (person|head)|人均\s*(gdp|国内生产总值|生产总值)/i]), finer: 'indicator.gdp_per_capita_subnational' },
  'indicator.gdp': { ...C('economy.gdp', 'GDP by country', '各国 GDP', [/\bgdp\b|gross domestic product|economic output|size of (the )?econom|国内生产总值|经济总量|GDP/i]), finer: 'indicator.gdp_subnational' },
  'indicator.poverty': C('economy.poverty_rate', 'Poverty rate by country', '各国贫困率', [/poverty|poor\b|贫困/i]),
  'indicator.manufacturing': C('industry.manufacturing_share', 'Manufacturing share of GDP by country', '各国制造业占 GDP 比重', [/manufactur|制造业/i]),
  'indicator.industry_share': C('industry.value_added_share', 'Industry share of GDP by country', '各国工业占 GDP 比重', [/industr(y|ial)\s*(share|value|sector|% of gdp)|工业(增加值|占|比重)/i]),
  'indicator.agri_share': C('agriculture.gdp_share', 'Agriculture share of GDP by country', '各国农业占 GDP 比重', [/agricultur\w*\s*(share|value added|% of gdp|sector)|农业(增加值|占|比重)/i]),
  'indicator.cereal_yield': C('agriculture.cereal_yield', 'Cereal yield by country', '各国谷物单产', [/cereal|grain yield|谷物|粮食单产/i]),
  'indicator.logistics': C('supplychain.logistics_performance', 'Logistics performance by country', '各国物流绩效', [/logistic|supply[- ]chain|物流|供应链/i]),
  'indicator.trade': C('economy.trade_share', 'Trade share of GDP by country', '各国贸易占 GDP 比重', [/trade (share|openness|intensity|% of gdp)|openness to trade|贸易(依存|占|比重)/i]),
  'indicator.electricity': C('infrastructure.electricity_access', 'Access to electricity by country', '各国通电率', [/electricity access|access to electricity|electrif|通电/i]),
  'indicator.maize_production': cropGoal('maize', /\b(maize|corn)\b|玉米/i, 'Maize', '玉米'),
  'indicator.rice_production': cropGoal('rice', /\b(rice|paddy)\b|水稻|稻谷|大米/i, 'Rice', '水稻'),
  'indicator.wheat_production': cropGoal('wheat', /\bwheat\b|小麦/i, 'Wheat', '小麦'),
  'indicator.soybean_production': cropGoal('soybean', /\bsoy(a|bean)?s?\b|大豆/i, 'Soybean', '大豆'),
  'indicator.sst': G('ocean.sst', 'Sea-surface temperature by area', '分区海表温度', [/sea[- ]surface temp|\bsst\b|ocean temp|海温|海表温度|海水温度/i], { needsPeriod: true }),
  'indicator.depth': G('terrain.relief', 'Ocean depth and relief by area', '分区水深与地形', [/bathymetr|ocean depth|sea ?floor|water depth|水深|海底|海深/i]),
  'indicator.temperature': G('climate.temperature', 'Air temperature by area', '分区气温', [/temperature|how (hot|cold|warm)|气温|温度/i], { needsPeriod: true }),
  'indicator.solar': G('climate.solar_radiation', 'Solar radiation by area', '分区太阳辐射', [/solar|irradian|sunshine|photovolta|\bpv\b|太阳(能|辐射)|光伏|日照/i], { needsPeriod: true }),
  'indicator.wind': G('climate.wind_speed', 'Wind speed by area', '分区风速', [/wind|风速|风能|风力/i], { needsPeriod: true }),
  'indicator.humidity': G('climate.humidity', 'Relative humidity by area', '分区相对湿度', [/humid|湿度/i], { needsPeriod: true }),
  'indicator.forest_loss': G('landcover.forest_loss', 'Forest loss by area', '分区森林损失', [/deforest|forest loss|tree cover loss|logging|毁林|森林(损失|砍伐|减少)/i]),
  'indicator.earthquakes': P('hazard.earthquake', 'Earthquakes by area', '分区地震次数', [/earthquake|seismic|quake|地震/i]),
  'indicator.power_plants': P('industry.power_plant', 'Power plants by area', '分区发电厂数量', [/power (plant|station)|generat\w* capacity|电厂|发电厂|电站/i]),
  'indicator.airports': P('transport.airport', 'Airports by area', '分区机场数量', [/airport|机场/i]),
  'indicator.ports': P('transport.port', 'Seaports by area', '分区港口数量', [/sea ?port|harbou?r|\bports?\b|港口|码头/i]),
  'indicator.industrial_sites': P('industry.site', 'Industrial areas by area', '分区工业用地', [/industrial (area|site|zone|park|land)|factor(y|ies)|工业(园|用地|区)|工厂/i]),
  'indicator.logistics_sites': P('supplychain.logistics_site', 'Warehouses and logistics sites by area', '分区仓储物流设施', [/warehouse|distribution cent|freight terminal|仓库|仓储|物流(园|中心|设施)/i]),
  'indicator.road_density': indicator('transport.road_density', t('Road density by area', '分区路网密度'),
    [/\broads?\b|street|highway|motorway|road network|道路|路网|公路/i, /densit|km per km|per (?:square )?k(?:ilo)?m|密度/i],
    [{ id: 'length', text: t('No road length counted in two units', '没有道路长度被计入两个单元'), check: 'checks:length.bounded' }]),
  'indicator.population_density': indicator('population.density', t('Population density by area', '分区人口密度'),
    [/densit|密度/i, /popul|people|inhabit|人口/i],
    [{ id: 'mass', text: t('Zone totals add up to the gridded total (counts summed, then divided by area)', '分区总和与格网总量一致（先求和再除以面积）'), check: 'checks:mass.conserved' }]),
  'indicator.population': indicator('population.count', t('Population by area', '分区人口'),
    [/popul|people|inhabitant|resident|how many live|人口|居民|多少人/i],
    [{ id: 'count', text: t('Population values are counts, aggregated by sum', '人口数值为计数，按求和汇总'), check: 'valueKind:count' }]),
  // Spectral indices from satellite imagery (GGPGNode: Sentinel-2 composites, MODIS NDVI, spectral-index operators).
  'indicator.evi': I('vegetation.evi', 'EVI (enhanced vegetation index) by area', '分区增强型植被指数 EVI',
    [/\bevi\b|enhanced vegetation index|增强型?植被指数/i]),
  'indicator.ndvi': I('vegetation.ndvi', 'NDVI (vegetation index) by area', '分区植被指数 NDVI',
    [/\bndvi\b|vegetation index|greenness|how green|植被指数|绿度|植被覆盖度/i]),
  'indicator.ndwi': I('water.ndwi', 'NDWI (water index) by area', '分区水体指数 NDWI',
    [/\bm?ndwi\b|water index|水体指数/i]),
  'indicator.ndbi': I('builtup.ndbi', 'NDBI (built-up index) by area', '分区建筑指数 NDBI',
    [/\bndbi\b|built[- ]?up index|建筑指数|建成区指数/i]),
  'indicator.slope': { ...I('terrain.slope', 'Slope by area', '分区坡度',
    [/\bslopes?\b(?! of the (?:line|trend))|steepness|how steep|坡度|陡峭/i]), imagery: false },
  'indicator.elevation': indicator('terrain.elevation', t('Elevation by area', '分区高程'),
    [/elevation|altitude|terrain|topograph|海拔|高程|地形/i],
    [{ id: 'cover', text: t('Every unit has elevation data', '每个单元都有高程数据'), check: 'checks:coverage.complete' }]),
  'indicator.precipitation': indicator('climate.precipitation', t('Rainfall by area', '分区降水量'),
    [/rain|precip|降水|降雨|雨量/i],
    [
      { id: 'period', text: t('Rainfall covers the requested period', '降水覆盖所请求的时段'), check: 'temporal.overlap:climate.precipitation' },
      { id: 'cover', text: t('Every unit has rainfall data', '每个单元都有降水数据'), check: 'checks:coverage.complete' },
    ], { needsPeriod: true }),
  'indicator.landcover': indicator('landcover.share', t('Land-cover share by area', '分区土地覆盖占比'),
    [/land ?cover|forest|tree cover|greenest|green ?space|green cover|cropland|farmland|built[- ]?up|urbani[sz]ed|impervious|wetland|water bod|grassland|森林|林地|绿地|绿化|耕地|农田|建成区|建设用地|不透水|土地覆盖|水体|湿地|草地/i],
    [{ id: 'ratio', text: t('Shares within [0, 1] per unit', '每个单元的占比位于 [0, 1]'), check: 'checks:ratio.bounded' }]),
  'indicator.hospitals': indicator('facility.hospital', t('Hospitals by area', '分区医院数量'),
    [/hospital|医院/i],
    [{ id: 'assigned', text: t('Every hospital falls inside a unit', '每家医院都落在某个单元内'), check: 'checks:points.assigned' }], { vector: true }),
  'composite.score': { ...indicator('analysis.composite_index', t('Multi-criteria ranking of areas', '多准则区域排名'), [/(?!)/], []), indicator: false },
  'composite.ratio': { ...indicator('analysis.rate_per_population', t('Rate per population by area', '分区人均比率'), [/(?!)/], []), indicator: false },
  'composite.change': { ...indicator('analysis.change', t('Change between two periods by area', '分区两期变化'), [/(?!)/], []), indicator: false },
  'composite.trend': { ...indicator('analysis.trend', t('Trend over a series of years by area', '分区多年趋势'), [/(?!)/], []), indicator: false },
  'indicator.schools': indicator('facility.school', t('Schools by area', '分区学校数量'),
    [/school|学校/i],
    [{ id: 'assigned', text: t('Every school falls inside a unit', '每所学校都落在某个单元内'), check: 'checks:points.assigned' }], { vector: true }),
};

/** Words that ask for a value per place, not a picture: comparing, ranking, averaging over zones. */
const ZONE_WORDS = /\bby\s+(?!sentinel|landsat|modis|satellite|the\s+(?:sensor|satellite))[a-z]|\b(?:which|rank(?:ing|ed)?|compare|comparison|per|each|every|average|mean|highest|lowest|greenest|steepest|wettest|table|chart)\b|哪|排名|排序|比较|对比|各|每个|平均|均值|最高|最低|表格|统计/i;
const COUNT_WORDS = /\bhow many\b|\bnumber of\b|\bcount\b|\bdensity\b|多少|数量|个数|密度/i;
/** Which admin level the result is grouped by: asked for explicitly, else the place's own level. */
const COUNTY_L1 = new Set(['KEN', 'LBR', 'NOR', 'HUN', 'ROU', 'HRV', 'SWE', 'EST', 'LTU', 'TWN']);
export const NO_ADMIN = /\b(?:no|not|without|instead of|don'?t use|do not use|rather than)\s+(?:any\s+|the\s+)?(?:adm\w*|admin\w*|district|county|boundar\w+)(?:\s+(?:polygons?|boundar\w+|units?|areas?|zones?))?\b|\buse\s+(?:only\s+)?(?:the\s+|my\s+)?(?:drawn\s+|selected\s+)?(?:box|bbox|rectangle|selection)\s+(?:as|for|instead)\b|(?:不用|不要|不使用|别用|不采用|不按|而不是)\s*(?:任何\s*)?(?:adm\w*|admin\w*|行政区划?|行政边界|行政单元|区县)\s*(?:polygons?|边界|面|数据)?|(?:使用|改用|采用|就用|只用|以|按)\s*框选(?:的)?(?:范围|区域|矩形)?(?:作为|为)?(?:边界|分区|范围)?/i;
function zoneLevel(u: string, place?: Place, mapIso?: string | null): { concept: string; asked: boolean } {
  // An area drawn on the map has no named place: its country still decides what "district" means.
  const iso = place?.iso3 ?? mapIso;
  // Regular grid cells: zones where boundaries are missing, or when asked for ("by grid", "按网格").
  if (/\b(?:by|per|in|on|as|using)\s+(?:a\s+)?(?:regular\s+)?grid(?:\s+cells?)?\b|\bgrid cells?\b|网格|格网/i.test(u)) return { concept: 'zone.grid', asked: true };
  // "No administrative boundaries, use the box I drew": the area itself is the frame, cut into grid cells.
  if (NO_ADMIN.test(u)) return { concept: 'zone.grid', asked: true };
  if (/by country|per country|each country|countries|各国|每个国家|分国家|哪些国家|这些国家|各个国家/i.test(u)) return { concept: 'admin.boundary.l0', asked: true };
  if (/canton/i.test(u)) return { concept: 'admin.boundary.l1', asked: true };
  // Counties are first-level units in some countries (Kenya's 47 counties, Norway's fylker, Romania's județe …).
  if (/\bcount(?:y|ies)\b/i.test(u) && !/sub-?count/i.test(u) && iso && COUNTY_L1.has(iso)) return { concept: 'admin.boundary.l1', asked: true };
  // Below districts: wards, villages, communes (geoBoundaries ADM4/ADM5 where a country publishes them).
  if (/\bvillages?\b|\bhamlets?\b|各村|村级|行政村/i.test(u)) return { concept: 'admin.boundary.l5', asked: true };
  if (/\bwards?\b|\bcommunes?\b|sub-?locations?|parish(?:es)?|各乡镇|乡镇|街道/i.test(u)) return { concept: 'admin.boundary.l4', asked: true };
  if (/district|county|counties|各区|分区|区县|各县|县区|每个区|每个县/i.test(u)) return { concept: iso === 'CHN' ? 'admin.boundary.l3' : 'admin.boundary.l2', asked: true };
  // Japan's prefectures (都道府県) are its first-level units; China's prefectures (地级市) are second-level.
  if (/prefecture/i.test(u) && iso && iso !== 'CHN') return { concept: 'admin.boundary.l1', asked: true };
  if (/prefecture|by city|per city|each city|cities|各市|地级市|每个市|分市|州市|各地州/i.test(u)) return { concept: 'admin.boundary.l2', asked: true };
  // 州 is a prefecture in China (自治州) but a state elsewhere (美国各州).
  if (/各州|每个州/.test(u)) return { concept: iso === 'CHN' ? 'admin.boundary.l2' : 'admin.boundary.l1', asked: true };
  if (/province|by state|per state|each state|states|region|各省|分省|省份|每个省/i.test(u)) return { concept: 'admin.boundary.l1', asked: true };
  // A group or list of countries is compared country by country unless a finer level is asked for.
  if (place?.kind === 'group') return { concept: 'admin.boundary.l0', asked: false };
  // Otherwise one level finer than the place itself (a single zone makes a poor map): country → provinces,
  // province → districts (counties in China), city → its districts.
  const own = place?.admin_level ?? 1;
  // A district (adm:… key) is split into the level below it (Kibra → its wards).
  const finer = place?.kind === 'district' ? Math.min(own + 1, 5) : own === 0 ? 1 : iso === 'CHN' ? 3 : 2;
  return { concept: `admin.boundary.l${finer}`, asked: /which (areas|parts|regions)|areas of|parts of|where in|哪些(地区|区域|地方)|哪里/i.test(u) };
}

/** Land-cover class named in the question (ESA WorldCover classes). */
function landcoverClass(u: string): string | null {
  if (/forest|tree|woodland|green|森林|林地|树|绿/i.test(u)) return 'tree';
  if (/crop|farm|agricultur|耕地|农田/i.test(u)) return 'cropland';
  if (/built|urban|impervious|建成区|建设用地|不透水|城市用地/i.test(u)) return 'built';
  if (/wetland|湿地/i.test(u)) return 'wetland';
  if (/water|水体|水域/i.test(u)) return 'water';
  if (/grass|草地|草原/i.test(u)) return 'grass';
  return null;
}

const placeName = (p: Place, lang: string) => (lang.startsWith('zh') && p.name_zh ? p.name_zh : p.name_en);
const LEVEL_LABEL: Record<string, { en: string; 'zh-CN': string }> = {
  'admin.boundary.l0': t('country', '国家'),
  'admin.boundary.l1': t('province / state', '省级行政区'),
  'admin.boundary.l2': t('second-level unit (prefecture / district)', '二级行政区（地级市 / 区县）'),
  'admin.boundary.l3': t('district / county', '区县'),
  'admin.boundary.l4': t('fourth-level unit (ward / township / sub-district)', '四级行政区（乡镇 / 街道）'),
  'admin.boundary.l5': t('fifth-level unit (village)', '五级行政区（村）'),
  'zone.grid': t('grid cell', '格网单元'),
};

/**
 * The message without the names of the places the gazetteer found in it, for reading the goal: "Belt and Road" is a
 * place, not the roads indicator. Runs of two or more words of a name are removed (the message may shorten it:
 * "Belt and Road countries" for "Belt and Road Initiative countries"), longest first, and one-word names whole.
 */
export function withoutPlaces(utterance: string, places: Place[]): string {
  let s = utterance;
  const esc = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/ /g, '\\s+');
  for (const p of places) {
    for (const name of [p.name_en, p.name_zh ?? '']) {
      const words = name.trim().split(/\s+/).filter(Boolean);
      const spans: string[] = [];
      for (let n = words.length; n >= 2; n--) for (let i = 0; i + n <= words.length; i++) {
        const run = words.slice(i, i + n);
        if (run.some((w) => !/^(of|the|and|de|du|des|la|le|al|el|da|do|y|et|in|on|for|countries)$/i.test(w))) spans.push(run.join(' '));
      }
      if (words.length === 1 && name.trim().length >= 2) spans.push(name.trim());
      for (const sp of spans) s = s.replace(new RegExp(/^[\x00-\x7f]+$/.test(sp) ? `\\b${esc(sp)}\\b` : esc(sp), 'gi'), ' ');
    }
  }
  return s;
}

/**
 * Rule-based TaskSpec extraction, used when no LLM is configured and as a cross-check.
 * Every field says whether it was stated, assumed or is missing.
 */
export function parseTaskRules(utterance: string, map: MapContext = {}, langHint?: string, opts: { places?: Place[]; goal?: string } = {}): TaskSpec {
  const zh = /[一-鿿]/.test(utterance);
  const lang = langHint ?? (zh ? 'zh-CN' : 'en');
  if (!opts.goal) {
    const multi = compositeTask(utterance, map, lang, opts.places ?? []);
    if (multi) return multi;
  }
  let goalId = opts.goal && goalById(opts.goal) ? opts.goal : matchGoal(withoutPlaces(utterance, opts.places ?? []))?.id;
  // Countries compared as wholes (a group or a list): the per-country total (World Bank), not a sum over a global
  // grid spanning continents — what a GIS analyst would take, and seconds instead of minutes.
  // Unless a finer level is asked for ("by district"): then it is each country's own grid, by its districts.
  const finer = /district|count(?:y|ies)|province|\bstates?\b|ward|village|区县|各区|各县|各省|分省|乡镇/i.test(utterance);
  if (goalId === 'indicator.population' && opts.places?.[0]?.kind === 'group' && !finer && goalById('kg:population.total')) goalId = 'kg:population.total';
  // "People exposed to flooding" with no event named: the hazard map answers it (who lives where a 1-in-100-year
  // flood would reach). A dated event needs the extent of that flood, which is another question.
  const DATED = /\b(?:19|20)\d{2}\b|\d{4}\s*年|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b|\d{1,2}\s*月|yesterday|last (?:week|month|night)|this (?:week|month)|recent|current|ongoing|\bevent\b|昨|上周|本周|上个月|最近|当前|这次|此次|本次/i;
  // One flood in particular ("the flood", "were exposed", 这场洪水): its date is asked for, never replaced by a scenario.
  const EVENT = /\b(?:the|this|that|these|those) floods?\b|\b(?:were|was|been|got) (?:exposed|affected|flooded|inundated|hit|displaced)\b|\bduring\b|\bafter the\b|那场|这场|洪水中|受灾|被淹|灾后/i;
  const hazardMap = goalId === 'flood.exposure' && !opts.goal && !DATED.test(utterance) && !EVENT.test(utterance) && !!goalById('indicator.flood_exposed_share');
  if (hazardMap) goalId = 'indicator.flood_exposed_share';
  const goal = goalId ? goalById(goalId) : undefined;
  if (goal?.indicator) {
    const task = indicatorTask(utterance, lang, goalId!, goal, map, opts.places ?? [], !!opts.goal);
    // Asked for buildings: what imagery at 10–30 m can show is built-up land, not each building. Said, not glossed over.
    if (goalId === 'indicator.builtup_extent' && /buildings?|houses?|rooftops?|建筑|房屋|屋顶/i.test(utterance)) task.goal = { ...task.goal, status: 'assumption', source: 'planner', note: t('Answered as built-up land (cells of 10–30 m that are mostly buildings and paved ground), which is what this imagery can show. Outlining single buildings needs sub-metre imagery and a trained detection model, which no node here offers yet.', '按建成区回答（10–30 米像元中以建筑和硬化地面为主者），这是此类影像所能分辨的。逐栋建筑的提取需要亚米级影像和训练好的检测模型，目前没有节点提供。') };
    if (hazardMap) task.goal = { ...task.goal, status: 'assumption', source: 'planner', note: t('No flood event or date named: answered from the 100-year river-flood hazard map (who lives where such a flood would be deeper than 0.15 m). Name the event and its date to assess one flood.', '未指明洪水事件或日期：按百年一遇河流洪水危险性图回答（居住在淹没深度超过 0.15 米处的人口）。如需评估某次洪水，请说明事件及其日期。') };
    return task;
  }

  // Area: map selection beats text; then a place or region the question names; a group of countries the rules do not
  // know ("一带一路国家", "G20") is asked about, never replaced by the study area; otherwise assume the study area and say so.
  const named = map.bbox || /wuhan|武汉|study area|研究区/i.test(utterance) ? null : namedArea(utterance, lang, opts.places ?? []);
  const area: TaskSpec['area'] = map.bbox
    ? { value: { name: map.selection, bbox: map.bbox }, status: 'explicit', source: 'map', blocking: false }
    : /wuhan|武汉|study area|研究区/i.test(utterance)
      ? { value: { name: STUDY_AREA.name.en, bbox: STUDY_AREA.bbox }, status: 'explicit', source: 'user', blocking: false }
      : named ? named
      : unresolvedArea(utterance) ? unresolvedArea(utterance)!
      : { value: { name: STUDY_AREA.name.en, bbox: STUDY_AREA.bbox }, status: 'assumption', source: 'default', note: t(`No area given; using the study area (${STUDY_AREA.name.en}), the only area with fetched data. Draw or select an area inside it to narrow the analysis.`, `未指定区域，暂用研究区（${STUDY_AREA.name['zh-CN']}），这是目前已获取数据的唯一区域。可在其中绘制或选择区域以缩小范围。`), blocking: false };

  // Time: explicit year/month, else missing (blocking for event-based goals).
  const year = relYear(utterance) ?? utterance.match(/\b(20\d{2})\b|(20\d{2})\s*年/);
  const month = utterance.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\b|(\d{1,2})\s*月/i);
  let time: TaskSpec['time'];
  if (year) {
    const y = year[1] ?? year[2];
    const months = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
    const m = month ? (month[1] ? months.indexOf(month[1].toLowerCase().slice(0, 3)) + 1 : Number(month[2])) : 0;
    time = m
      ? { value: { start: `${y}-${String(m).padStart(2, '0')}-01`, end: `${y}-${String(m).padStart(2, '0')}-${new Date(Number(y), m, 0).getDate()}` }, status: 'explicit', source: 'user', blocking: false }
      : { value: { start: `${y}-01-01`, end: `${y}-12-31` }, status: 'explicit', source: 'user', blocking: false };
  } else if (goal?.timeBlocking) {
    time = { value: null, status: 'missing', blocking: true, note: t('Which flood event (date or week)? The flood extent must match it.', '是哪一次洪水（日期或周）？洪水范围必须与之对应。') };
  } else {
    time = { value: null, status: 'assumption', source: 'default', blocking: false, note: t('Latest available data', '使用最新可用数据') };
  }

  if (goalId === CASE.goal) return caseTask(utterance, lang, goal!);

  const params: Record<string, number> = {};
  const minutes = utterance.match(/(\d{1,2})\s*(?:-|\s)?(?:min|minute|分钟)/i);
  const paramsField: TaskSpec['params'] =
    goalId === 'accessibility.transit_coverage'
      ? minutes
        ? { value: { ...params, minutes: Number(minutes[1]) }, status: 'explicit', source: 'user', blocking: false }
        : { value: { minutes: 10 }, status: 'assumption', source: 'default', blocking: false, note: t('Assumed a 10-minute walk at 4.8 km/h.', '假设步行 10 分钟、速度 4.8 km/h。') }
      : { value: {}, status: 'explicit', source: 'default', blocking: false };

  return {
    id: newId('task'),
    lang,
    utterance,
    goal: goalId
      ? { value: goalId, status: 'explicit', source: 'user', blocking: false }
      : { value: null, status: 'missing', blocking: true, note: t('What should the result be? e.g. exposed population, coverage, change over time.', '希望得到什么结果？例如暴露人口、覆盖率、随时间变化。') },
    area,
    time,
    outputs: goal
      ? { value: goal.outputs, status: 'assumption', source: 'planner', blocking: false, note: t('Derived from the goal; edit if you need a different product.', '由目标推断；如需其他产品请修改。') }
      : { value: null, status: 'missing', blocking: true },
    data: { value: {}, status: 'assumption', source: 'planner', blocking: false, note: t('The planner chooses data; pin a card to override.', '由规划器选择数据；可固定某个 GeoCard。') },
    params: paramsField,
    acceptance: goal?.acceptance ?? [],
    createdAt: new Date().toISOString(),
  };
}

/** The ENSO crop-risk case: global study regions, the study period, and the case parameters. */
function caseTask(utterance: string, lang: string, goal: (typeof GOALS)[string]): TaskSpec {
  const v: Record<string, string | number> = {};
  const lead = utterance.match(/lead\s*(?:time\s*)?(?:of\s*)?(\d)|提前\s*(\d)\s*个?月|(\d)\s*(?:-|\s)?months?\s*(?:ahead|lead)/i);
  if (lead) v.lead = Number(lead[1] ?? lead[2] ?? lead[3]);
  const th = utterance.match(/(?:threshold|阈值|≥|>=)\s*(\d(?:\.\d)?)/i);
  if (th) v.threshold = Number(th[1]);
  const crop = utterance.match(/\b(maize|rice|soybean|wheat)\b|(玉米|水稻|大豆|小麦)/i);
  if (crop) v.crop = crop[1]?.toLowerCase() ?? ({ 玉米: 'maize', 水稻: 'rice', 大豆: 'soybean', 小麦: 'wheat' } as Record<string, string>)[crop[2]];
  const defaults = Object.fromEntries(CASE.params.map((p) => [p.key, p.default]));
  const given = Object.keys(v).length > 0;
  return {
    id: newId('task'),
    lang,
    utterance,
    goal: { value: CASE.goal, status: 'explicit', source: 'user', blocking: false },
    area: { value: { name: 'ENSO crop-risk study regions (18)', bbox: [-180, -45, 180, 50] }, status: 'explicit', source: 'planner', blocking: false, note: t('The case defines its own 18 study regions.', '案例自带 18 个研究区。') },
    time: { value: { start: '1979-01-01', end: '2026-08-31' }, status: 'explicit', source: 'planner', blocking: false, note: t('Study period: ENSO record 1979 – Aug 2026; hindcasts from 1993.', '研究时段：ENSO 记录 1979 年至 2026 年 8 月；回报自 1993 年起。') },
    outputs: { value: goal.outputs, status: 'assumption', source: 'planner', blocking: false, note: t('Every executable chapter of the case, each checked against the recorded table.', '案例中所有可执行的章节，每一章都与记录表对照。') },
    data: { value: {}, status: 'assumption', source: 'planner', blocking: false, note: t('Data are the case node\'s own tables.', '数据为案例节点自己的表。') },
    params: given
      ? { value: { ...defaults, ...v }, status: 'explicit', source: 'user', blocking: false }
      : { value: defaults, status: 'assumption', source: 'default', blocking: false, note: t('The study\'s recorded settings: lead 4 months, threshold 0.5 °C, maize in India.', '研究记录的设置：提前 4 个月、阈值 0.5 °C、印度玉米。') },
    acceptance: goal.acceptance,
    createdAt: new Date().toISOString(),
  };
}

const iso = (d: Date) => d.toISOString().slice(0, 10);
const SEASONS: { rx: RegExp; north: number }[] = [
  { rx: /\bspring\b|春季|春天/i, north: 3 }, { rx: /\bsummer\b|growing season|夏季|夏天|生长季/i, north: 6 },
  { rx: /\bautumn\b|\bfall\b|秋季|秋天/i, north: 9 }, { rx: /\bwinter\b|冬季|冬天/i, north: 12 },
];
/**
 * A season as three months, by hemisphere (summer is June–August in the north, December–February in the south).
 * With a year: that year's season (a season starting in December belongs to the year it ends in). Without: the
 * last one that has ended. No season named and `fallback`: the last full summer, or the last 12 months in the tropics,
 * where seasons follow rain, not temperature.
 */
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
/**
 * The two periods of a before/after comparison, as period texts a card reference takes: stated ("from June to
 * September 2023", "2022 and 2023"), or the months either side of a month named, or the year before against the year
 * named (said as an assumption).
 */
export function pairPeriods(u: string): { before: string; after: string; note?: [string, string] } | null {
  const mon = '(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\\.?';
  const idx = (x: string) => MONTHS.indexOf(x.toLowerCase().slice(0, 3)) + 1;
  const month = (y: number, m: number) => {
    const d = new Date(Date.UTC(y, m - 1, 1));
    const yy = d.getUTCFullYear(), mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    return `${yy}-${mm}-01/${yy}-${mm}-${new Date(Date.UTC(yy, d.getUTCMonth() + 1, 0)).getUTCDate()}`;
  };
  let m = u.match(new RegExp(`\\b${mon}(?:\\s+(\\d{4}))?\\s*(?:-|–|—|to|and|until|through)\\s*${mon}\\s+(\\d{4})`, 'i'));
  if (m) return { before: month(Number(m[2] ?? m[4]), idx(m[1])), after: month(Number(m[4]), idx(m[3])) };
  m = u.match(/(\d{4})\s*年\s*(\d{1,2})\s*月\s*(?:至|到|-|–|—|~|和|与)\s*(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月/);
  if (m) return { before: month(Number(m[1]), Number(m[2])), after: month(Number(m[3] ?? m[1]), Number(m[4])) };
  m = u.match(new RegExp(`(?:between|from)?\\s*\\b(19[89]\\d|20\\d{2})\\s*年?\\s*${ZQUAL}\\s*(?:and|to|vs\\.?|versus|-|–|—|至|到|与|和)\\s*${QUAL}(19[89]\\d|20\\d{2})(?!\\d)`, 'i'));
  if (m && m[1] < m[2]) return { before: m[1], after: m[2] };
  m = u.match(new RegExp(`\\b${mon},?\\s+(?:of\\s+)?(\\d{4})\\b`, 'i'));
  const zm = u.match(/(\d{4})\s*年\s*(\d{1,2})\s*月/);
  const one = m ? { y: Number(m[2]), mo: idx(m[1]) } : zm ? { y: Number(zm[1]), mo: Number(zm[2]) } : null;
  if (one && one.mo >= 1 && one.mo <= 12) {
    const before = month(one.y, one.mo - 1), after = month(one.y, one.mo + 1);
    return { before, after, note: [`One month named: the month before it (${before}) is compared with the month after it (${after}). Give two periods for another comparison.`, `只给出了一个月份：对比其前一个月（${before}）与后一个月（${after}）。如需其他对比请给出两个时段。`] };
  }
  const y = u.match(/\b(19[89]\d|20\d{2})\b|(19[89]\d|20\d{2})\s*年/);
  if (y) {
    const yr = Number(y[1] ?? y[2]);
    return { before: String(yr - 1), after: String(yr), note: [`One year named: ${yr - 1} is compared with ${yr}, each as a whole year. A fire early in the year, and regrowth since, can hide in a yearly picture: give the months before and after the fire for a sharper answer.`, `只给出了一个年份：以整年对比 ${yr - 1} 与 ${yr}。年度合成影像可能掩盖年初的火灾及其后的植被恢复：给出火灾前后的月份可得到更准确的结果。`] };
  }
  return null;
}
export function seasonPeriod(u: string, lat: number, year?: number, fallback = false, today = new Date()): { start: string; end: string; label: string } | null {
  const s = SEASONS.find((x) => x.rx.test(u));
  if (!s && !fallback) return null;
  if (!s && Math.abs(lat) < 15) {
    const end = new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(), 0));
    return { start: iso(new Date(Date.UTC(end.getUTCFullYear() - 1, end.getUTCMonth() + 1, 1))), end: iso(end), label: 'last 12 months' };
  }
  const north = s?.north ?? 6;
  const m0 = lat >= 0 ? north : ((north + 6 - 1) % 12) + 1; // first month, 1–12
  const span = (y: number) => {
    const sy = m0 === 12 ? y - 1 : y;
    return { start: new Date(Date.UTC(sy, m0 - 1, 1)), end: new Date(Date.UTC(sy, m0 + 2, 0)) };
  };
  let y = year ?? today.getUTCFullYear() + 1;
  if (!year) while (span(y).end >= today) y--;
  const p = span(y);
  const name = ['spring', 'summer', 'autumn', 'winter'][[3, 6, 9, 12].indexOf(north)];
  return { start: iso(p.start), end: iso(p.end), label: `${name} ${y}` };
}

/** "at 10 m", "30 m resolution", "10 米分辨率", "full resolution": the cell size asked for, in metres. */
export function resolutionOf(u: string): number | null {
  if (/full[- ]resolution|native resolution|highest resolution|原始分辨率|最高分辨率|全分辨率/i.test(u)) return 10;
  const m = u.match(/(\d+(?:\.\d+)?)\s*(?:-|\s)?(m|meters?|metres?|km|米|公里|千米)\s*(?:spatial\s+)?(?:resolution|pixels?|cells?|分辨率|像元|格网)|(?:resolution|分辨率)\s*(?:of|为|:|：)?\s*(\d+(?:\.\d+)?)\s*(m|meters?|metres?|km|米|公里|千米)|\bat\s+(\d+(?:\.\d+)?)\s*(m|km)\b(?!\s*(?:of|from|around|buffer|walk))/i);
  if (!m) return null;
  const n = Number(m[1] ?? m[3] ?? m[5]), unit = (m[2] ?? m[4] ?? m[6]).toLowerCase();
  const v = /km|公里|千米/.test(unit) ? n * 1000 : n;
  return v >= 1 && v <= 100000 ? v : null;
}

/** "last year" / 去年 / "this year" / 今年 → a match-like tuple for the year parser. */
function relYear(u: string): RegExpMatchArray | null {
  const now = new Date().getFullYear();
  const y = /last year|previous year|去年|上一年/i.test(u) ? now - 1 : /this year|今年|本年/i.test(u) ? now : null;
  return y ? ([String(y), String(y)] as unknown as RegExpMatchArray) : null;
}

/** World regions for per-country statistics (the gazetteer has countries, provinces and cities only). Boxes are approximate. */
const REGIONS: { rx: RegExp; en: string; zh: string; bbox: [number, number, number, number] }[] = [
  { rx: /south[- ]?east asia|asean|东南亚/i, en: 'Southeast Asia', zh: '东南亚', bbox: [92, -11, 141, 29] },
  { rx: /south asia|南亚/i, en: 'South Asia', zh: '南亚', bbox: [60, 5, 98, 38] },
  { rx: /east asia|东亚/i, en: 'East Asia', zh: '东亚', bbox: [73, 18, 146, 54] },
  { rx: /central asia|中亚/i, en: 'Central Asia', zh: '中亚', bbox: [46, 35, 88, 56] },
  { rx: /middle east|west asia|中东|西亚/i, en: 'Middle East', zh: '中东', bbox: [25, 12, 63, 42] },
  { rx: /sub-?saharan|撒哈拉以南/i, en: 'Sub-Saharan Africa', zh: '撒哈拉以南非洲', bbox: [-18, -35, 52, 18] },
  { rx: /\basia\b|亚洲/i, en: 'Asia', zh: '亚洲', bbox: [25, -11, 150, 56] },
  { rx: /\bafrica|非洲/i, en: 'Africa', zh: '非洲', bbox: [-18, -35, 52, 38] },
  { rx: /\beurope|欧洲/i, en: 'Europe', zh: '欧洲', bbox: [-25, 34, 45, 71] },
  { rx: /latin america|south america|南美|拉美/i, en: 'South America', zh: '南美洲', bbox: [-82, -56, -34, 13] },
  { rx: /central america|caribbean|中美洲|加勒比/i, en: 'Central America & Caribbean', zh: '中美洲与加勒比', bbox: [-93, 7, -59, 24] },
  { rx: /north america|北美/i, en: 'North America', zh: '北美洲', bbox: [-170, 14, -52, 72] },
  { rx: /oceania|pacific islands|大洋洲/i, en: 'Oceania', zh: '大洋洲', bbox: [110, -48, 180, 0] },
  { rx: /\bamericas\b|美洲/i, en: 'Americas', zh: '美洲', bbox: [-170, -56, -34, 72] },
  { rx: /\b(world|global|worldwide|all countries|every country)\b|全球|世界|各国|所有国家/i, en: 'World', zh: '全球', bbox: [-180, -60, 180, 84] },
];

/**
 * A gazetteer place as the task area. A group or list of countries carries its members and says where the list
 * comes from (membership changes, so the user should see the source and its date).
 */
export function placeArea(place: Place, lang: string, others: Place[] = []): TaskSpec['area'] {
  const zh = lang.startsWith('zh');
  if (place.kind === 'group') {
    const n = place.members?.length ?? 0;
    const unknown = place.unknown?.length ? (zh ? ` 未识别的代码：${place.unknown.join(', ')}。` : ` Codes not recognised: ${place.unknown.join(', ')}.`) : '';
    return {
      value: { name: placeName(place, lang), bbox: place.bbox, place: place.key, countries: place.members },
      status: 'explicit', source: 'user', blocking: false,
      note: t(`${place.name_en}: ${n} countries${place.source ? `; source: ${place.source}${place.as_of ? ` (as of ${place.as_of})` : ''}` : ''}. ${place.note_en ?? ''}${unknown}`.trim(),
        `${place.name_zh ?? place.name_en}：${n} 个国家${place.source ? `；来源：${place.source}${place.as_of ? `（截至 ${place.as_of}）` : ''}` : ''}。${place.note_zh ?? ''}${unknown}`.trim()),
    };
  }
  const list = others.slice(0, 2).map((p) => placeName(p, lang)).join(zh ? '、' : ', ');
  return {
    value: { name: placeName(place, lang), bbox: place.bbox, place: place.key },
    status: 'explicit', source: 'user', blocking: false,
    note: t(
      `Found ${place.name_en} (${place.kind}${place.iso3 ? `, ${place.iso3}` : ''}) in the gazetteer${place.key.startsWith('box:') ? '; the city extent is approximated by a ~40 km box' : ''}.${list ? ` Other matches: ${list}.` : ''}`,
      `在地名库中找到${place.name_zh ?? place.name_en}（${({ country: '国家', province: '省级', city: '城市' } as Record<string, string>)[place.kind] ?? place.kind}）${place.key.startsWith('box:') ? '；城市范围以约 40 km 方框近似' : ''}。${list ? `其他匹配：${list}。` : ''}`,
    ),
  };
}

/** Region names the rules resolve (for the interpreter's context). */
export const regionNames = () => REGIONS.map((r) => `${r.en} / ${r.zh}`);

/** The place or region a question names (gazetteer first, then continent-scale regions), or null. */
export function namedArea(utterance: string, lang: string, places: Place[]): TaskSpec['area'] | null {
  const place = placeOf(utterance, places);
  if (place) return placeArea(place, lang, places.slice(1));
  const r = REGIONS.find((x) => x.rx.test(utterance));
  if (!r) return null;
  return { value: { name: lang.startsWith('zh') ? r.zh : r.en, bbox: r.bbox }, status: 'explicit', source: 'user', blocking: false,
    note: t(`${r.en}: the approximate box ${r.bbox.join(', ')}.`, `${r.zh}：近似范围 ${r.bbox.join(', ')}。`) };
}
/**
 * The gazetteer's first match, unless the question names a region and the place's own name is not in it: the
 * gazetteer matches loosely ("东南亚" finds a province "东南省"), a region name is exact.
 */
function placeOf(utterance: string, places: Place[]): Place | undefined {
  const p = places[0];
  // Groups are matched by their exact names ("东盟", "G20"), never loosely.
  if (!p || p.kind === 'group' || !REGIONS.some((r) => r.rx.test(utterance))) return p;
  const u = utterance.toLowerCase();
  return [p.name_en, p.name_zh].some((n) => n && n.length >= 2 && u.includes(n.toLowerCase())) ? p : undefined;
}
/** Country groups that are lists of countries, not areas with a box (no gazetteer entry yet). */
const GROUPS = /一带一路|丝绸之路经济带|belt\s*(?:and|&)\s*road|\bBRI\b|\bG7\b|\bG20\b|七国集团|二十国集团|金砖|\bBRICS\b|\bOECD\b|经合组织|欧盟|\bEU\b|上合组织|\bSCO\b|发展中国家|developing countries|最不发达国家|least developed|\bLDCs?\b|小岛屿|\bSIDS\b|内陆国|landlocked|英联邦|commonwealth|阿拉伯国家|arab (?:states|countries)|伊斯兰国家/i;
/** A question about countries whose area the rules cannot resolve: ask (blocking), never use the study area. */
function unresolvedArea(utterance: string): TaskSpec['area'] | null {
  const g = utterance.match(GROUPS)?.[0];
  if (!g && !/\bcountr(?:y|ies)\b|国家|各国/i.test(utterance)) return null;
  return {
    value: null, status: 'missing', source: 'default', blocking: true,
    note: g
      ? t(`"${g}" is a group of countries this agent has no list for yet. Name a region (e.g. Southeast Asia, Africa), list the countries, or draw an area.`, `“${g}”是一组国家，目前还没有它的国家名单。请写出地区（如东南亚、非洲）、列出国家，或在地图上绘制范围。`)
      : t('Which countries? Name a region (e.g. Southeast Asia), list the countries, or draw an area.', '哪些国家？请写出地区（如东南亚）、列出国家，或在地图上绘制范围。'),
  };
}

/**
 * "the 10 lowest", "最低的10个", "top 5", "前5": how many zones a single-indicator answer keeps, and from which end.
 * Multi-criteria rankings carry this in composite.select.
 */
export function selectOf(u: string): TaskSpec['select'] {
  const m = u.match(/\b(?:top|bottom|lowest|highest|least|most|poorest|richest)\s*(\d{1,3})\b|\b(\d{1,3})\s*(?:lowest|highest|least|most|poorest|richest|best|worst)\b|前\s*(\d{1,3})|最(?:低|少|小|差|穷|高|多|大|富)的?\s*(\d{1,3})|(\d{1,3})\s*(?:个|名|位)?\s*最(?:低|少|小|差|穷|高|多|大|富)/i);
  if (!m) return undefined;
  const n = Number(m[1] ?? m[2] ?? m[3] ?? m[4] ?? m[5]);
  if (!(n > 0)) return undefined;
  const low = /\b(bottom|lowest|least|poorest|worst|smallest)\b|最(?:低|少|小|差|穷)|倒数/i.test(u);
  return { rule: low ? 'bottom_n' : 'top_n', value: n };
}

/** "<indicator> by <admin unit> in <place>": anywhere in the world, with data from public-goods nodes. */
function indicatorTask(utterance: string, lang: string, goalId: string, goal: Goal, map: MapContext, places: Place[], forced: boolean): TaskSpec {
  const place = placeOf(utterance, places);
  // A per-country figure asked about a province, a city or a district (or a box drawn on the map) is answered from
  // the data below the country level, when there is such data: "GDP per capita of Hubei" is not China's.
  if (!forced && goal.finer && GOALS[goal.finer] && !/countr|各国|国家/i.test(utterance) && ((place && place.kind !== 'country' && place.kind !== 'group') || (!place && !!map.bbox))) {
    goalId = goal.finer;
    goal = GOALS[goal.finer];
  }
  const level = goal.countryLevel ? { concept: 'admin.boundary.l0', asked: true } : zoneLevel(utterance, place, map.bbox ? map.iso3 : undefined);
  let area: TaskSpec['area'];
  if (map.bbox) area = { value: { name: map.selection, bbox: map.bbox }, status: 'explicit', source: 'map', blocking: false };
  else if (place) {
    area = placeArea(place, lang, places.slice(1, 3));
  } else if (goal.countryLevel && REGIONS.some((r) => r.rx.test(utterance))) {
    const r = REGIONS.find((x) => x.rx.test(utterance))!;
    area = { value: { name: lang.startsWith('zh') ? r.zh : r.en, bbox: r.bbox }, status: 'explicit', source: 'user', blocking: false,
      note: t(`${r.en}: every country whose outline meets the approximate box ${r.bbox.join(', ')}.`, `${r.zh}：轮廓与近似范围 ${r.bbox.join(', ')} 相交的所有国家。`) };
  } else if (goal.countryLevel && GROUPS.test(utterance)) {
    area = unresolvedArea(utterance)!;
  } else if (goal.countryLevel) {
    // Comparing countries with no region named: all countries is the natural reading; say so and let the user narrow it.
    area = { value: { name: lang.startsWith('zh') ? '全球' : 'World', bbox: [-180, -60, 180, 84] }, status: 'assumption', source: 'default', blocking: false,
      note: t('No region named: comparing all countries. Name a region (e.g. Africa, Southeast Asia) or draw an area to narrow it.', '未指定地区：比较全球所有国家。可写出地区（如非洲、东南亚）或在地图上绘制范围来缩小。') };
  } else {
    area = { value: null, status: 'missing', blocking: true, note: t('Which place? Name a country, province/state or city (in English or Chinese), or draw an area on the map.', '哪个地方？请写出国家、省/州或城市名称（中英文均可），或在地图上绘制区域。') };
  }

  // Time: explicit / relative year, a season, else the last full year for rainfall, else latest data.
  const ab = area.value?.bbox;
  const lat = ab ? (ab[1] + ab[3]) / 2 : 45;
  const yr = relYear(utterance) ?? utterance.match(/\b(19[89]\d|20\d{2})\b|(19[89]\d|20\d{2})\s*年/);
  let time: TaskSpec['time'];
  // "since 2020" / "from 2020" / "2020 年以来" / "自 2020 年": that year to today.
  const since = utterance.match(/\b(?:since|from|after)\s+(19[89]\d|20\d{2})\b|(?:自|从)\s*(19[89]\d|20\d{2})\s*年?|(19[89]\d|20\d{2})\s*年?\s*(?:以来|至今|起)/i);
  if (since) {
    const y = since[1] ?? since[2] ?? since[3];
    time = { value: { start: `${y}-01-01`, end: new Date().toISOString().slice(0, 10) }, status: 'explicit', source: 'user', blocking: false };
  } else if (yr) {
    const y = yr[1] ?? yr[2];
    // "July 2026" / "2026 年 7 月": that month, which matters for anything seasonal (vegetation, rainfall).
    const mon = utterance.match(/\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\.?,?\s+(?:of\s+)?(?:19[89]\d|20\d{2})\b|(?:19[89]\d|20\d{2})\s*年\s*(\d{1,2})\s*月/i);
    const m = mon ? (mon[1] ? ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(mon[1].toLowerCase()) + 1 : Number(mon[2])) : 0;
    if (m >= 1 && m <= 12) {
      const mm = String(m).padStart(2, '0');
      time = { value: { start: `${y}-${mm}-01`, end: `${y}-${mm}-${String(new Date(Date.UTC(Number(y), m, 0)).getUTCDate()).padStart(2, '0')}` }, status: 'explicit', source: 'user', blocking: false };
    } else if (seasonPeriod(utterance, lat, Number(y))) {
      const sp = seasonPeriod(utterance, lat, Number(y))!;
      time = { value: { start: sp.start, end: sp.end }, status: 'explicit', source: 'user', blocking: false, note: t(`${sp.label}: ${sp.start} … ${sp.end} (seasons by hemisphere).`, `${sp.label}：${sp.start} … ${sp.end}（按半球划分季节）。`) };
    } else time = { value: { start: `${y}-01-01`, end: `${y}-12-31` }, status: 'explicit', source: 'user', blocking: false };
  } else if (seasonPeriod(utterance, lat)) {
    const sp = seasonPeriod(utterance, lat)!;
    time = { value: { start: sp.start, end: sp.end }, status: 'explicit', source: 'user', blocking: false, note: t(`${sp.label}, the last one that has ended: ${sp.start} … ${sp.end}.`, `最近一个已结束的季节（${sp.label}）：${sp.start} … ${sp.end}。`) };
  } else if (goal.imagery) {
    // An index from imagery follows the season: "latest" would be winter for half the year. Use the last growing season.
    const sp = seasonPeriod('', lat, undefined, true)!;
    time = { value: { start: sp.start, end: sp.end }, status: 'assumption', source: 'default', blocking: false,
      note: Math.abs(lat) < 15
        ? t(`No period given: using the last 12 months (${sp.start} … ${sp.end}). Name a month, season or year for another period.`, `未指定时段：使用最近 12 个月（${sp.start} … ${sp.end}）。可指定月份、季节或年份。`)
        : t(`No period given: using the last full summer (${sp.start} … ${sp.end}), when vegetation is out; the latest images would be winter for half the year. Name a month, season or year for another period.`, `未指定时段：使用最近一个完整夏季（${sp.start} … ${sp.end}），此时植被最茂盛；直接取最新影像在半年时间里会是冬季。可指定月份、季节或年份。`) };
  } else if (goal.needsPeriod) {
    const y = new Date().getFullYear() - 1;
    time = { value: { start: `${y}-01-01`, end: `${y}-12-31` }, status: 'assumption', source: 'default', blocking: false, note: t(`No period given: using the last full year (${y}).`, `未指定时段：使用最近一个完整年份（${y}）。`) };
  } else {
    time = { value: null, status: 'assumption', source: 'default', blocking: false, note: t('Latest available data (population 2020, land cover 2021, current OpenStreetMap)', '使用最新可用数据（人口 2020、土地覆盖 2021、当前 OpenStreetMap）') };
  }

  // Open prefecture-level boundaries for China are not on the network (geoBoundaries' CHN ADM2 is a partial county layer).
  const chinaPrefecture = level.concept === 'admin.boundary.l2' && (place?.iso3 ?? (map.bbox ? map.iso3 : undefined)) === 'CHN';
  if (chinaPrefecture) level.concept = 'admin.boundary.l3';
  // A result takes the form of its data unless another is asked for: a raster stays a raster (drawn, and as a GeoTIFF);
  // zones come with "by district", a ranking ("top 5"), or a question that compares places.
  const asRaster = !!goal.rasterOnly || (!!goal.raster && !level.asked && !selectOf(utterance) && !ZONE_WORDS.test(utterance));
  // Features stay features. "How many" asks for a number, which is a count per zone.
  const asVector = !!goal.vector && !level.asked && !selectOf(utterance) && !ZONE_WORDS.test(utterance) && !COUNT_WORDS.test(utterance);
  const outputs = goal.rasterOnly ? goal.outputs
    : asRaster && goal.own ? [{ semantic: goal.own.raster, form: 'raster' as const }, { semantic: 'report.uncertainty', form: 'report' as const }]
    : asRaster
    ? [{ semantic: goal.outputs[0].semantic, form: 'raster' as const }, IMAGE]
    : asVector ? [{ semantic: goal.outputs[0].semantic, form: 'vector' as const }, FEATURES]
    : goal.outputs.map((o) => (o.groupBy ? { ...o, groupBy: level.concept } : o));
  const lvl = LEVEL_LABEL[level.concept] ?? t('zone', '分区');
  const params: Record<string, string | number> = {};
  let paramsField: TaskSpec['params'] = { value: {}, status: 'explicit', source: 'default', blocking: false };
  if (goal.pair) {
    // Two periods, not one: before and after. Stated, or around the month named, or the year before against the year named.
    const pp = pairPeriods(utterance);
    if (pp) {
      const a = parsePeriod(pp.before), b = parsePeriod(pp.after);
      if (a && b && a !== 'latest' && b !== 'latest') time = { value: { start: a.start, end: b.end }, status: pp.note ? 'assumption' : 'explicit', source: pp.note ? 'default' : 'user', blocking: false, ...(pp.note ? { note: t(pp.note[0], pp.note[1]) } : {}) };
      paramsField = { value: { before: pp.before, after: pp.after }, status: pp.note ? 'assumption' : 'explicit', source: pp.note ? 'default' : 'user', blocking: false,
        note: t(`Compared: ${pp.before} (before) against ${pp.after} (after).`, `对比时段：${pp.before}（之前）与 ${pp.after}（之后）。`) };
    } else {
      time = { value: null, status: 'missing', blocking: true, note: t('When? Give the month of the fire ("August 2023"), or the two periods to compare ("between June and September 2023", "2022 and 2023").', '什么时候？请给出火灾发生的月份（如"2023 年 8 月"），或要对比的两个时段（如"2023 年 6 月至 9 月""2022 与 2023 年"）。') };
    }
  }
  if (goalId === 'indicator.landcover') {
    const cls = landcoverClass(utterance);
    paramsField = cls
      ? { value: { ...params, class: cls }, status: 'explicit', source: 'user', blocking: false }
      : { value: { class: 'built' }, status: 'assumption', source: 'default', blocking: false, note: t('Assumed built-up land; say forest, cropland, water, wetland or grass for another class.', '假设为建成区；如需其他类型请说明森林、耕地、水体、湿地或草地。') };
  }
  if (goalId === 'indicator.image_clusters') {
    // "into 5 classes", "分成 5 类": how many spectral groups; six when nothing is said.
    const m = utterance.match(/\b(\d{1,2})\s*(?:spectral\s+|land[- ]?cover\s+)?(?:classes|clusters|groups|categories)\b|(?:分为|分成|聚为|聚成|划分为)\s*(\d{1,2})\s*(?:个)?(?:类|簇|组)|(\d{1,2})\s*(?:个)?(?:类别|聚类|类)/i);
    const k = m ? Math.min(12, Math.max(2, Number(m[1] ?? m[2] ?? m[3]))) : 0;
    paramsField = k
      ? { value: { classes: k }, status: 'explicit', source: 'user', blocking: false }
      : { value: { classes: 6 }, status: 'assumption', source: 'default', blocking: false, note: t('Six spectral classes assumed; say how many you want (2 to 12).', '假设分为 6 个光谱类别；可说明需要几类（2 至 12）。') };
  }
  const res = goal.imagery ? resolutionOf(utterance) : null;
  if (res) paramsField = { ...paramsField, value: { ...(paramsField.value ?? {}), resolution_m: res }, status: 'explicit', source: 'user', blocking: false,
    note: t(`Imagery asked at ${res} m cells; the node serves the nearest it can for this area and says what it served.`, `要求影像像元为 ${res} 米；节点按该区域能提供的最接近分辨率提供，并说明实际分辨率。`) };
  const select = selectOf(utterance);
  return {
    ...(select ? { select } : {}),
    id: newId('task'),
    lang,
    utterance,
    goal: { value: goalId, status: 'explicit', source: 'user', blocking: false, ...(forced ? { note: t('Chosen from the goal list.', '从目标列表中选择。') } : {}) },
    area,
    time,
    outputs: {
      value: outputs, status: level.asked && !chinaPrefecture ? 'explicit' : 'assumption', source: level.asked && !chinaPrefecture ? 'user' : 'planner', blocking: false,
      note: asVector
        ? t(`Shown as features, the form of the data; ask "by ${lvl.en}" for a count per zone.`, `按数据本身的形式以要素呈现；可说"按${lvl['zh-CN']}"得到各分区的数量。`)
        : asRaster
        ? t(`Shown as a raster, the form of the data; ask "by ${lvl.en}" for a value per zone.`, `按数据本身的形式以栅格呈现；可说"按${lvl['zh-CN']}"得到各分区的数值。`)
        : chinaPrefecture
        ? t('No open prefecture-level boundaries for China are available on the network, so the result is grouped by county/district instead.', '网络上暂无开放许可的中国地级市边界，因此改为按区县分组。')
        : level.asked ? undefined : t(`Grouped by ${lvl.en} within the place you named; ask "by district", "by province" … for another level.`, `在所提地点内按${lvl['zh-CN']}分组；可说"按区县""按省"等更换层级。`),
    },
    data: { value: {}, status: 'assumption', source: 'planner', blocking: false, note: t('The planner picks the data that covers the place, preferring local high-resolution layers over global ones.', '规划器选择覆盖该地点的数据，优先本地高分辨率图层，其次全球图层。') },
    params: paramsField,
    acceptance: asVector ? [FEATURES_CHECK] : goal.rasterOnly ? goal.acceptance
      : asRaster && goal.own ? [OWN_RASTER(goal.own.raster), ...goal.acceptance.filter((a) => a.check === 'output:report.uncertainty')]
      : asRaster ? goal.acceptance.filter((a) => a.check === 'output:cartography.image') : goal.acceptance,
    createdAt: new Date().toISOString(),
  };
}

/** Goals a user can pick when the question did not name one: the templates, then every indicator the catalogue can produce. */
export const goalChoices = () => [
  ...Object.entries(GOALS).map(([id, g]) => ({ id, label: g.label, indicator: !!g.indicator, composite: id.startsWith('composite.') })),
  ...openGoals().filter((o) => !Object.values(GOALS).some((g) => g.outputs[0]?.semantic === o.semantic)).map((o) => ({ id: o.id, label: goalById(o.id)!.label, indicator: true, composite: false, open: true })),
];

// ── Open goals: any indicator a runnable data card produces, named by its GeoKG concept ─────────
// The task space grows with the catalogue: a new public data card makes its quantity askable without new rules.
// `study.`: a recorded table of some study is a container, not a quantity anyone asks for ("study table by area").
const NOT_GOAL = /^(area\.|admin\.|zone\.|study\.|cartography\.|report\.|stats\.|crs\.|network\.|geometry\.|imagery\.|analysis\.|ninocrop\.|enso\.)/;
const MEASURE_WORD = /^(?:density|densities|count|counts|number|share|rate|ratio|index|total|amount|level|value|values|data|per km2|密度|数量|个数|占比|比例|比率|指数|总量|数值|数据)$/;
interface OpenGoal { id: string; semantic: string; shape: 'country' | 'grid' | 'points' | 'zones'; temporal: boolean; terms: string[] }
let openCache: { n: number; goals: OpenGoal[] } | null = null;
export function openGoals(): OpenGoal[] {
  const cards = visibleCards();
  if (openCache?.n === cards.length + allConcepts().length) return openCache.goals;
  const by = new Map<string, OpenGoal>();
  for (const c of cards) {
    const inv = c.invocable;
    if (!inv || inv.binding.protocol === 'catalog' || inv.inputs.length || c.type !== 'data' || !(c.status === 'public' || c.source === 'local')) continue;
    const out = inv.outputs[0];
    const sem = out?.semantic;
    if (!sem || sem === '*' || NOT_GOAL.test(sem)) continue;
    const country = out.kind === 'vector' && out.geometry === 'polygon' && /(^|\.)(wb|fao)-|country/i.test(`${c.id} ${c.discoverable.keywords.join(' ')}`);
    const shape: OpenGoal['shape'] = out.kind === 'raster' ? 'grid' : out.geometry === 'point' ? 'points' : country ? 'country' : 'zones';
    const k = getConcept(sem);
    const terms = [k?.label.en, k?.label['zh-CN'], ...c.discoverable.keywords].filter((x): x is string => !!x && x.length >= 2).map((x) => x.toLowerCase().replace(/\s*\(.*?\)\s*/g, ' ').trim());
    const g = by.get(sem) ?? { id: `kg:${sem}`, semantic: sem, shape, temporal: !!out.temporal, terms: [] };
    g.terms = [...new Set([...g.terms, ...terms])];
    if (shape === 'country') g.shape = 'country';
    by.set(sem, g);
  }
  // A term several quantities share ("country / 国家", "world bank / 世界银行", "population") names none of them: it
  // must not pick a goal on its own ("only show these 10 countries" is not a question about GDP per capita).
  const df = new Map<string, number>();
  for (const g of by.values()) for (const x of g.terms) df.set(x, (df.get(x) ?? 0) + 1);
  // A bare measure word ("density", "密度", "share") says how, not what: "road density" is not population density.
  for (const g of by.values()) g.terms = g.terms.filter((x) => (df.get(x) ?? 0) < 3 && !MEASURE_WORD.test(x));
  openCache = { n: cards.length + allConcepts().length, goals: [...by.values()] };
  return openCache.goals;
}

/** A goal template by id: the fixed ones, or an open goal (kg:<concept>) built from the catalogue. */
export function goalById(id: string): Goal | undefined {
  if (GOALS[id]) return GOALS[id];
  if (!id.startsWith('kg:')) return undefined;
  const o = openGoals().find((x) => x.id === id);
  if (!o) return undefined;
  const k = getConcept(o.semantic);
  const en = k?.label.en ?? o.semantic, zh = k?.label['zh-CN'] ?? en;
  if (o.shape === 'country') return C(o.semantic, `${cap(en)} by country`, `各国${zh}`, [/(?!)/]);
  if (o.shape === 'points') return P(o.semantic, `${cap(en)} by area`, `分区${zh}`, [/(?!)/]);
  return G(o.semantic, `${cap(en)} by area`, `分区${zh}`, [/(?!)/], o.shape === 'grid' && o.temporal ? { needsPeriod: true } : {});
}
const cap = (x: string) => x.charAt(0).toUpperCase() + x.slice(1);

const ASCII = /^[\x00-\x7f]+$/;
/** Match strength: a CJK character carries about as much meaning as 2.5 Latin letters. */
const weight = (x: string) => [...x].reduce((a, ch) => a + (ch.charCodeAt(0) > 0x2e80 ? 2.5 : 1), 0);
const hit = (u: string, term: string) => (ASCII.test(term) ? new RegExp(`\\b${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i').test(u) : u.includes(term));
/** Zone levels finer than a country, named in the question. */
const FINER = /district|county|counties|province|state|prefecture|city|cities|municipal|canton|region|各区|区县|各县|县区|各省|分省|省份|各州|各市|地级市|乡镇|街道/i;

/** The goal a question names: the best fixed template, unless an open goal names the quantity more precisely. */
export function matchGoal(u: string): { id: string; goal: Goal } | null {
  const lower = u.toLowerCase();
  let fixed: { id: string; goal: Goal; score: number } | null = null;
  for (const [id, g] of Object.entries(GOALS)) {
    if (!g.match.every((r) => r.test(u))) continue;
    const score = g.match.reduce((a, r) => a + weight(u.match(r)?.[0] ?? ''), 0);
    fixed = { id, goal: g, score };
    break; // order matters: first match wins among templates
  }
  let open: { o: OpenGoal; score: number } | null = null;
  for (const o of openGoals()) {
    const score = Math.max(0, ...o.terms.filter((x) => hit(lower, x)).map(weight));
    if (score >= 4 && (!open || score > open.score)) open = { o, score };
  }
  if (open && open.o.shape === 'country' && FINER.test(u) && !/countr|各国|国家/i.test(u)) open = null;
  // Comparing countries: a per-country indicator beats a gridded template that only sounds similar ("forest share by country").
  if (open && open.o.shape === 'country' && fixed && !fixed.goal.countryLevel && fixed.goal.indicator && /countr|各国|国家/i.test(u)) fixed = null;
  // A curated analysis template (transit coverage, flood exposure …) always wins: it names a method, not just a quantity.
  if (open && fixed && (!fixed.goal.indicator || fixed.goal.method || fixed.goal.outputs[0]?.semantic === open.o.semantic || open.score < fixed.score + 3)) open = null;
  if (open) return { id: open.o.id, goal: goalById(open.o.id)! };
  return fixed ? { id: fixed.id, goal: fixed.goal } : null;
}

// ── Multi-criteria and per-population questions ─────────────────────────────────────────────
// "Find districts where population density is high and transit coverage is insufficient", "哪些省森林多而人口少",
// "hospitals per 100,000 people by county in Kenya", "每万人学校数".
const SELECT = /\b(where|which|find|identify|locate|rank|ranking|prioriti[sz]e|priority|suitab\w*|susceptib\w*|vulnerab\w*|candidates?|best|top\s*\d+|siting|site selection|score)\b|选址|易发性|脆弱性|危险性|风险评[价估]|风险区划|哪些|哪里|找出|识别|筛选|排名|排序|优先|适合|适宜|候选|综合|评分|选址/i;
const CLAUSE = /\s*(?:,|，|、|;|；|\band\b|\bwith\b|\bbut\b|\bwhile\b|\bwhere\b|\bwhose\b|\bthat\b|且|并且|而且|同时|但是?|而|和|与|以及)\s*/i;
const LOW = /\b(low|lower|lowest|least|less|few|fewer|fewest|lack\w*|insufficient\w*|inadequate|poor\w*|weak\w*|limited|scarce|shortage|under-?served|below|little|worst|slow\w*|declin\w*|cold\w*)\b|不足|缺乏|较少|偏少|少|低|差|欠缺|薄弱|短缺|落后|不够|慢|下降/i;
const HIGH = /\b(high|higher|highest|most|many|more|large|larger|great\w*|rapid\w*|fast\w*|quick\w*|grow\w*|strong\w*|dense|above|rich|plenty|abundant|good|best|top|hot\w*|warm\w*)\b|多|高|快|大|密集|丰富|强|充足|好|增长/i;
const PER = /\bper\s+(capita|person|head|inhabitant|resident|(?:1,?000|10,?000|100,?000|1,?000,?000|thousand|million)\s*(?:people|persons|inhabitants|residents|population)?)\b|每\s*(千|万|十万|百万)\s*人|人均/i;
const TOP = /\btop\s*(\d{1,3})\b|\b(\d{1,3})\s*(?:best|top|most|highest|priority)\b|前\s*(\d{1,3})\s*(?:个|名|位)?/i;

function perScale(m: RegExpMatchArray): number {
  const x = (m[1] ?? '').replace(/,/g, '').toLowerCase();
  if (m[2]) return ({ 千: 1e3, 万: 1e4, 十万: 1e5, 百万: 1e6 } as Record<string, number>)[m[2]] ?? 1;
  if (/^1000000|million/.test(x)) return 1e6;
  if (/^100000/.test(x)) return 1e5;
  if (/^10000/.test(x)) return 1e4;
  if (/^1000|thousand/.test(x)) return 1e3;
  return 1;
}

/** Goals that give one value per zone and can be a criterion. */
const zoneGoal = (id: string, g: Goal) => !id.startsWith('composite.') && id !== CASE.goal && id !== 'flood.exposure' && !!g.outputs[0]?.groupBy;

// ── Change between two periods ─────────────────────────────────────────────────────────────
// "population change by county in Kenya between 2010 and 2020", "districts where population grew fast since 2010",
// "近十年人口增长最快的区", "forest share declined since 2005 in which countries".
const CHANGE = /\b(grow|grew|grown|growth|growing|increas\w*|rise|risen|rising|rose|declin\w*|decreas\w*|fell|fall(?:en|ing)?|drop\w*|shr[iu]nk\w*|chang\w*|trend\w*)\b|变化|变动|增长|增加|增速|减少|下降|上升|萎缩|扩张/i;
const DECLINE = /\b(declin\w*|decreas\w*|fell|fall(?:en|ing)?|drop\w*|shr[iu]nk\w*|loss|lost)\b|减少|下降|萎缩|流失/i;
const ANNUAL = /\b(annual(?:ly|ised|ized)?|per year|a year|yearly|cagr)\b|每年|年均|年平均/i;
const ABSOLUTE = /\b(absolute|how many more|how many fewer|net (?:gain|loss))\b|绝对|增加了多少|减少了多少/i;
// A season or part of a year said with a year ("summer 2019", "the spring of 2020", 2019 年夏季) does not hide the year.
const QUAL = "(?:(?:the\\s+)?(?:(?:early|mid|late)[\\s-]+)?(?:spring|summer|autumn|fall|winter|growing season|year)\\s+(?:of\\s+)?)?";
const ZQUAL = '(?:春季|夏季|秋季|冬季|春天|夏天|秋天|冬天|生长季)?';
const SPAN = new RegExp(`(?:between|from)\\s+${QUAL}(\\d{4})\\s+(?:and|to|until|till)\\s+${QUAL}(\\d{4})|${QUAL}(\\d{4})\\s*年?\\s*${ZQUAL}\\s*(?:-|–|—|~|to|vs\\.?|versus|至|到|与|和)\\s*${QUAL}(\\d{4})\\s*年?\\s*${ZQUAL}`, 'i');
const SEASON_WORD = /\b(?:spring|summer|autumn|fall|winter|growing season)\b|春季|夏季|秋季|冬季|春天|夏天|秋天|冬天|生长季/i;
const SINCE = /\bsince\s+(\d{4})|(?:自|从)\s*(\d{4})\s*年?(?:以来|起|开始)?|(\d{4})\s*年?\s*(?:以来|至今)/i;
const PAST = /\b(?:over |in )?the (?:past|last)\s+(\d{1,2}|ten|five|twenty)\s+years\b|(?:近|过去|最近)\s*(\d{1,2}|十|五|二十|两)\s*年/i;
const NUM: Record<string, number> = { ten: 10, five: 5, twenty: 20, 十: 10, 五: 5, 二十: 20, 两: 2 };

interface Span { from: string; to: string; explicit: boolean; text?: string; /** A season was named with the years: each year is read whole, and the task says so. */ season?: boolean }
function changeSpan(u: string): Span | null {
  const year = (x?: string) => (x && Number(x) >= 1900 && Number(x) <= 2100 ? x : undefined);
  const m = u.match(SPAN);
  if (m) {
    const a = year(m[1] ?? m[3]), b = year(m[2] ?? m[4]);
    if (a && b && a < b) return { from: a, to: b, explicit: true, text: m[0], season: SEASON_WORD.test(m[0]) };
  }
  const since = u.match(SINCE);
  const y = year(since?.[1] ?? since?.[2] ?? since?.[3]);
  if (y) return { from: y, to: 'latest', explicit: true, text: since![0] };
  const past = u.match(PAST);
  if (past) {
    const k = past[1] ?? past[2];
    const nY = NUM[k] ?? Number(k);
    if (nY > 0) return { from: String(new Date().getFullYear() - nY), to: 'latest', explicit: true, text: past[0] };
  }
  return null;
}
/** Goals whose own quantity is already a change (growth rate, forest loss): asked as they are, not differenced. */
const ALREADY_CHANGE = /growth|change|loss|trend|_rate$/;
/** A series, not two periods: "trend", "year by year", "every year", "over time", 趋势, 逐年, 历年. */
const TREND = /\b(trends?|time[- ]series|year[- ]by[- ]year|every year|each year|yearly (?:values|series|figures)|over time|trajector\w*)\b|趋势|逐年|历年|年度变化|时间序列|每年的?变化/i;
const EVERY = /\bevery\s+(\d{1,2}|two|five|ten)\s+years\b|每\s*(\d{1,2}|两|五|十)\s*年/i;
const WORDNUM: Record<string, number> = { two: 2, five: 5, ten: 10, 两: 2, 五: 5, 十: 10 };

type Crit = { id: string; goal: Goal; direction: 'high' | 'low'; explicit: boolean; change?: { from: string; to: string; mode: 'percent' | 'annual_percent' | 'absolute' | 'trend'; every?: number } };

function compositeTask(utterance: string, map: MapContext, lang: string, places: Place[]): TaskSpec | null {
  const per = utterance.match(PER);
  // "per capita" inside an indicator's own name (GDP per capita, 人均碳排放) is not a request to divide.
  const perIsName = !per || utterance.split(CLAUSE).some((c) => PER.test(c) && /per_capita|per_person|density|share|rate/.test(matchGoal(c)?.goal.outputs[0]?.semantic ?? ''));
  const num = !perIsName ? matchGoal(utterance.replace(PER, ' ')) : null;
  if (per && num && zoneGoal(num.id, num.goal) && !/^population\./.test(num.goal.outputs[0].semantic)) {
    const country = !!num.goal.countryLevel;
    return buildComposite(utterance, map, lang, places, 'ratio', [
      { id: num.id, goal: num.goal, direction: 'high', explicit: true },
      { id: country ? 'kg:population.total' : 'indicator.population', goal: (country ? goalById('kg:population.total') : GOALS['indicator.population']) ?? GOALS['indicator.population'], direction: 'high', explicit: true },
    ], perScale(per));
  }
  const span = changeSpan(utterance);
  const rest = span?.text ? utterance.replace(span.text, ' ') : utterance;
  const trend = TREND.test(utterance);
  const mode = trend ? 'trend' : ANNUAL.test(utterance) ? 'annual_percent' : ABSOLUTE.test(utterance) ? 'absolute' : 'percent';
  const ev = utterance.match(EVERY);
  const every = ev ? Number(ev[1] ?? ev[2]) || WORDNUM[(ev[1] ?? ev[2]) as string] : undefined;
  const crits: Crit[] = [];
  for (const clause of rest.split(CLAUSE).map((x) => x.trim()).filter((x) => x.length >= 2)) {
    const m = matchGoal(clause);
    if (!m || !zoneGoal(m.id, m.goal) || crits.some((c) => c.goal.outputs[0].semantic === m.goal.outputs[0].semantic)) continue;
    const changing = (CHANGE.test(clause) || TREND.test(clause)) && !ALREADY_CHANGE.test(m.goal.outputs[0].semantic);
    // "Close to roads" asks for a short distance; "far from" for a long one.
    const near = m.id.startsWith('indicator.distance_');
    const low = near ? !/far from|away from|remote from|远离/i.test(clause) : changing ? DECLINE.test(clause) : LOW.test(clause), high = HIGH.test(clause);
    crits.push({
      id: m.id, goal: m.goal, direction: low ? 'low' : 'high', explicit: near || low || high || changing,
      // No period named: the last ten years to the latest data, stated as an assumption.
      // A trend with no period: the last twenty years.
      ...(changing ? { change: { from: span?.from ?? String(new Date().getFullYear() - (trend ? 20 : 10)), to: span?.to ?? 'latest', mode, ...(trend && every ? { every } : {}) } } : {}),
    });
  }
  // One indicator asked as a change ("population change by county in Kenya 2010–2020").
  if (crits.length === 1 && crits[0].change && (span || !SELECT.test(utterance))) return buildComposite(utterance, map, lang, places, 'change', crits, undefined, span);
  if (!SELECT.test(utterance) || crits.length < 2) return null;
  return buildComposite(utterance, map, lang, places, 'weighted_sum', crits.slice(0, 6), undefined, span);
}

/** A multi-criteria task from criteria someone else (the LLM) named; unknown goal ids are dropped. */
export function compositeFromCriteria(utterance: string, map: MapContext, lang: string, places: Place[], criteria: { goal: string; direction: 'high' | 'low' }[]): TaskSpec | null {
  const crits = criteria
    .map((c) => ({ id: c.goal, goal: goalById(c.goal)!, direction: c.direction, explicit: false }))
    .filter((c, i, all) => c.goal && zoneGoal(c.id, c.goal) && all.findIndex((x) => x.goal?.outputs[0]?.semantic === c.goal.outputs[0].semantic) === i);
  return crits.length >= 2 ? buildComposite(utterance, map, lang, places, 'weighted_sum', crits.slice(0, 6)) : null;
}

function buildComposite(utterance: string, map: MapContext, lang: string, places: Place[], method: 'weighted_sum' | 'ratio' | 'change', crits: Crit[], scale?: number, span?: Span | null): TaskSpec {
  // Area, period and zone level come from one criterion's rules (place lookup, "since 2020", "by county" …).
  // A criterion with only local data (e.g. walking access to stops in the study area) sets the area for all.
  const first = crits.find((c) => !c.goal.indicator) ?? crits[0];
  const base = first.goal.indicator ? indicatorTask(utterance, lang, first.id, first.goal, map, places, false) : parseTaskRules(utterance, map, lang, { places, goal: first.id });
  const country = crits.some((c) => c.goal.countryLevel);
  const level = country ? 'admin.boundary.l0' : base.outputs.value?.find((o) => o.groupBy)?.groupBy ?? 'admin.boundary';
  let time = base.time;
  const changes = crits.filter((c) => c.change);
  if (changes.length) {
    // Each change criterion reads its own two periods; the task period is the later one, for the other criteria.
    const to = changes[0].change!.to;
    time = /^\d{4}$/.test(to)
      ? { value: { start: `${to}-01-01`, end: `${to}-12-31` }, status: 'explicit', source: 'user', blocking: false }
      : { value: null, status: 'assumption', source: 'default', blocking: false, note: t('Latest available data for the other criteria.', '其他准则使用最新可用数据。') };
  }
  if (!time.value && crits.some((c) => c.goal.needsPeriod)) {
    const y = new Date().getFullYear() - 1;
    time = { value: { start: `${y}-01-01`, end: `${y}-12-31` }, status: 'assumption', source: 'default', blocking: false, note: t(`No period given: using the last full year (${y}) for the climate criteria.`, `未指定时段：气候类准则使用最近一个完整年份（${y}）。`) };
  }
  const params: Record<string, string | number | boolean> = {};
  for (const c of crits) {
    if (c.id === 'indicator.landcover') params.class = landcoverClass(utterance) ?? 'built';
    if (c.id === 'accessibility.transit_coverage') params.minutes = Number(utterance.match(/(\d{1,2})\s*(?:-|\s)?(?:min|minute|分钟)/i)?.[1] ?? 10);
  }
  const top = utterance.match(TOP);
  const n = top ? Number(top[1] ?? top[2] ?? top[3]) : 0;
  const label = (c: Crit) => {
    const k = getConcept(c.goal.outputs[0].semantic);
    const base = k ? k.label : c.goal.label;
    if (!c.change) return base;
    if (c.change.mode === 'trend') {
      const sp = `${c.change.from}–${c.change.to === 'latest' ? 'latest' : c.change.to}`, zsp = `${c.change.from}–${c.change.to === 'latest' ? '最新' : c.change.to}`;
      return t(`${base.en} trend (${sp}${c.change.every && c.change.every > 1 ? `, every ${c.change.every} years` : ''})`, `${base['zh-CN']}趋势（${zsp}${c.change.every && c.change.every > 1 ? `，每${c.change.every}年` : ''}）`);
    }
    const span = `${c.change.from} → ${c.change.to === 'latest' ? 'latest' : c.change.to}`, zspan = `${c.change.from} → ${c.change.to === 'latest' ? '最新' : c.change.to}`;
    return t(`${base.en} change (${span})`, `${base['zh-CN']}变化（${zspan}）`);
  };
  const criteria = crits.map((c, i) => ({ id: `c${i + 1}`, semantic: c.goal.outputs[0].semantic, goal: c.id, direction: c.direction, weight: 1, label: label(c), status: c.explicit ? ('explicit' as const) : ('assumption' as const), ...(c.change ? { change: c.change } : {}) }));
  const sep = (lng: 'en' | 'zh-CN') => (method === 'ratio' ? ' ÷ ' : lng === 'en' ? ', ' : '、');
  const words = (lng: 'en' | 'zh-CN') => criteria.map((c) => `${c.label[lng]}${method !== 'weighted_sum' ? '' : lng === 'en' ? ` (${c.direction === 'high' ? 'higher' : 'lower'} first)` : `（${c.direction === 'high' ? '越高越靠前' : '越低越靠前'}）`}`).join(sep(lng));
  const isTrend = method === 'change' && crits[0]?.change?.mode === 'trend';
  const out = isTrend ? 'analysis.trend' : ({ ratio: 'analysis.rate_per_population', change: 'analysis.change', weighted_sum: 'analysis.composite_index' } as const)[method];
  const spanAssumed = changes.length > 0 && !span;
  const crossAcc = crits.flatMap((c, i) => c.goal.acceptance.filter((a) => !['map', 'note', 'range', 'image'].includes(a.id)).map((a) => ({ ...a, id: `c${i + 1}.${a.id}`, text: t(`${label(c).en}: ${a.text.en}`, `${label(c)['zh-CN']}：${a.text['zh-CN']}`) })));
  return {
    ...base,
    id: newId('task'),
    time,
    goal: { value: isTrend ? 'composite.trend' : `composite.${method === 'weighted_sum' ? 'score' : method}`, status: 'explicit', source: 'user', blocking: false, note: t(`${isTrend ? 'Trend' : ({ ratio: 'Rate', change: 'Change', weighted_sum: 'Combines' } as const)[method]}: ${words('en')}`, `${isTrend ? '趋势' : ({ ratio: '比率', change: '变化', weighted_sum: '综合' } as const)[method]}：${words('zh-CN')}`) },
    outputs: { value: [{ semantic: out, form: 'table', groupBy: level }, MAP, { semantic: 'report.uncertainty', form: 'report' }], status: base.outputs.status, source: base.outputs.source, blocking: false, note: country ? t('Every criterion is available per country only, so all are compared by country.', '所有准则都只有国家级数据，因此按国家比较。') : base.outputs.note },
    params: Object.keys(params).length ? { value: params, status: 'assumption', source: 'default', blocking: false, note: t('Criterion settings taken from the question or their defaults.', '准则设置取自问题或默认值。') } : base.params,
    composite: {
      value: { method, criteria, normalize: 'minmax', ...(n ? { select: { rule: 'top_n' as const, value: n } } : {}), ...(scale ? { scale } : {}) },
      status: criteria.every((c) => c.status === 'explicit') && !spanAssumed && !span?.season ? 'explicit' : 'assumption',
      source: 'user',
      blocking: false,
      note: method === 'ratio'
        ? t(`Per ${scale?.toLocaleString('en')} people; both values for the same zones.`, `每 ${scale} 人；两个数值来自同一组分区。`)
        : isTrend
          ? t(`Every year is read from the same dataset; a straight line is fitted per zone (slope as % of the zone's mean per year)${spanAssumed ? '; no period was named, so the last twenty years are used' : ''}.`, `每一年都来自同一数据集；对每个分区拟合直线（斜率为每年占均值的百分比）${spanAssumed ? '；未指定时段，使用最近二十年' : ''}。`)
        : method === 'change'
          ? t(`Both periods are read from the same dataset and compared zone by zone${spanAssumed ? '; no period was named, so the last ten years are used' : ''}.${span?.season ? ` The season named is not applied: ${span.from} and ${span.to} are each read as a whole year.` : ''}`, `两期来自同一数据集，逐分区比较${spanAssumed ? '；未指定时段，使用最近十年' : ''}。${span?.season ? `未按所述季节读取：${span.from} 年与 ${span.to} 年均按全年读取。` : ''}`)
          : t(`Equal weights unless you change them. Each criterion is rescaled to 0–1 across the compared zones, so the score is relative to them.${spanAssumed ? ' No period was named for the change: the last ten years are used.' : ''}`, `除非修改，各准则权重相同。每个准则在参与比较的分区间归一化到 0–1，因此得分是相对的。${spanAssumed ? '变化未指定时段：使用最近十年。' : ''}`),
    },
    acceptance: [
      ...(method === 'ratio'
        ? [{ id: 'join', text: t('Numerator and denominator cover the same zones', '分子与分母覆盖同一组分区'), check: 'checks:join.complete' }, { id: 'den', text: t('Every zone has a positive population', '每个分区人口为正'), check: 'checks:denominator.positive' }]
        : isTrend
          ? [{ id: 'join', text: t('At least 80% of zones have every period (none imputed)', '至少 80% 的分区具备每一期数据（不做插补）'), check: 'checks:join.complete' }, { id: 'count', text: t('At least three periods', '至少三个时期'), check: 'checks:periods.count' }]
        : method === 'change'
          ? [{ id: 'join', text: t('At least 80% of zones have both periods (none imputed)', '至少 80% 的分区具备两期数据（不做插补）'), check: 'checks:join.complete' }]
          : [{ id: 'join', text: t('At least 80% of zones have every criterion (none imputed)', '至少 80% 的分区具备全部准则（不做插补）'), check: 'checks:join.complete' }, { id: 'score', text: t('Scores within [0, 1]', '得分位于 [0, 1]'), check: 'checks:score.bounded' }]),
      ...(changes.length ? [{ id: 'periods', text: isTrend ? t('The periods really differ', '各期确实不同') : t('The two periods really differ', '两期确实不同'), check: 'checks:periods.distinct' }] : []),
      ...crossAcc,
      ...rangeCheck(out),
      mapCheck,
      { id: 'note', text: t('Criteria, weights and data limits stated', '说明准则、权重与数据局限'), check: 'output:report.uncertainty' },
    ],
  };
}
