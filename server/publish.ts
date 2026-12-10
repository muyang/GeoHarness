import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import type { GeoCard, Run } from '../shared/schema/index.ts';
import { cardIdOf } from '../shared/ref.ts';
import { PUBLISHED_DIR } from './paths.ts';
import { buildReport, resultGeojson, type Report } from './report.ts';
import { geonexus, sdkId } from './sdk/geonexus.ts';
import { getCard, getConcept, save, state, upsertUserCard, type User } from './store.ts';
import { contentHooks, deliver, workspacesFor } from './workspaces.ts';

/**
 * Publishing a run's result as data: a GeoHarness data card (status review: the review queue decides) whose file is
 * kept apart from run folders, with the run's provenance (cards, versions, nodes, report), and the same card in
 * GeoNexus-SDK form (GeoCard 1.1 JSON) for the registry and for the workspace's cards/ folder.
 */
const LICENCES = ['CC-BY-4.0', 'CC-BY-SA-4.0', 'CC0-1.0', 'ODbL-1.0', 'CC-BY-NC-4.0', 'proprietary'];
export const publishLicences = LICENCES;
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
type FC = { type: 'FeatureCollection'; features: { geometry: { type: string; coordinates: unknown } | null; properties: Record<string, unknown> | null }[] };

/** The inputs a result was made from (data cards read, operators run), with versions. */
function lineage(run: Run) {
  const plan = state.plans.find((p) => p.id === run.planId);
  const data = [...new Set(plan?.steps.flatMap((s) => Object.values(s.inputs).filter((r) => r.startsWith('card:')).map((r) => cardIdOf(r)!)) ?? [])];
  return {
    data: data.map((id) => ({ id, version: getCard(id)?.version, license: getCard(id)?.discoverable.license, provider: getCard(id)?.discoverable.provider.name })),
    steps: run.evidence.filter((e) => !e.standby).map((e) => ({ step: e.stepId, card: `${e.cardId}@${e.version}`, node: e.nodeId, status: e.status })),
  };
}

export async function publishResult(run: Run, u: User, body: { name?: string; nameZh?: string; description?: string; license?: string; concept?: string }): Promise<{ card: GeoCard; sdk: Record<string, unknown>; registry: string; warnings: string[] }> {
  if (run.status !== 'accepted' && run.status !== 'succeeded') throw Object.assign(new Error(`only a finished run can be published (this one is ${run.status})`), { status: 409 });
  const lic = String(body.license ?? '');
  if (!LICENCES.includes(lic)) throw Object.assign(new Error(`choose a licence for the result (${LICENCES.join(', ')}): reviewers and users need to know what they may do with it`), { status: 400 });
  const res = resultGeojson(run);
  if (!res) throw Object.assign(new Error('this run has no map result to publish (no output with features)'), { status: 409 });
  const fc = res.geojson as FC;
  const task = state.tasks.find((t) => t.id === run.taskId);
  const name = (body.name ?? '').trim().slice(0, 100);
  if (!name) throw Object.assign(new Error('a name is required'), { status: 400 });
  const lin = lineage(run);
  // Inputs under a non-commercial or closed licence pass their terms on.
  const warnings: string[] = [];
  const restricted = lin.data.filter((d) => /NC|proprietary|not stated|private/i.test(String(d.license ?? 'not stated')));
  if (restricted.length && /^CC0|^CC-BY-4|^CC-BY-SA|^ODbL/.test(lic)) warnings.push(`inputs with restrictive or unknown licences (${restricted.map((d) => `${d.id}: ${d.license ?? 'not stated'}`).join('; ')}) may not allow ${lic}; reviewers will check`);
  const privateInputs = lin.data.filter((d) => (getCard(d.id)?.extensions as { workspace?: unknown } | undefined)?.workspace);
  if (privateInputs.length) warnings.push(`made with private data from a local workspace (${privateInputs.map((d) => d.id).join(', ')}): publishing shares the derived result, not those files`);
  const concept = body.concept && getConcept(body.concept) ? body.concept : (task?.goal.value && getConcept(String(task.goal.value)) ? String(task.goal.value) : (run.evidence.find((e) => e.stepId === res.stepId) && getCard(run.evidence.find((e) => e.stepId === res.stepId)!.cardId)?.invocable?.outputs.find((o) => o.name === res.port)?.semantic) ?? 'indicator.value');
  // What is published is data: it carries what its values mean, never "a map" or "a report" (the planner would take it for one).
  const meaning = /^(cartography|report)\./.test(concept) ? (task?.outputs.value?.find((o) => !/^(cartography|report)\./.test(o.semantic))?.semantic ?? 'indicator.value') : concept;
  const id = `gc:data/result.${slug(name) || 'result'}-${run.id.slice(-6)}`;
  if (getCard(id) && state.ownership[id]?.userId !== u.id) throw Object.assign(new Error(`${id} exists; choose another name`), { status: 409 });
  mkdirSync(PUBLISHED_DIR, { recursive: true });
  const file = `${slug(name) || 'result'}-${run.id.slice(-6).toLowerCase().replace(/[^a-z0-9]/g, '')}.geojson`;
  writeFileSync(`${PUBLISHED_DIR}/${file}`, JSON.stringify(fc));
  let w = 180, s = 90, e = -180, n = -90;
  const walk = (c: unknown) => { if (Array.isArray(c) && typeof c[0] === 'number') { w = Math.min(w, c[0] as number); s = Math.min(s, c[1] as number); e = Math.max(e, c[0] as number); n = Math.max(n, c[1] as number); } else if (Array.isArray(c)) c.forEach(walk); };
  for (const f of fc.features) walk(f.geometry?.coordinates);
  const fam = fc.features.find((f) => f.geometry)?.geometry?.type ?? 'Polygon';
  const geometry = /Point/.test(fam) ? 'point' : /Line/.test(fam) ? 'line' : 'polygon';
  const tv = task?.time.value as { start?: string; end?: string } | null | undefined;
  const report = `/api/runs/${run.id}/report?format=html`;
  const card = {
    id, version: '1.0.0', type: 'data', source: 'local', status: 'review',
    extensions: {
      published: { file, run: run.id, step: res.stepId, port: res.port, by: u.id, at: new Date().toISOString() },
      provenance: { run: run.id, plan: run.planId, task: run.taskId, report, manifest: `/api/runs/${run.id}/manifest`, ...lin },
    },
    evaluation: { ratings: 0, runs: 0 },
    discoverable: {
      name: { en: name, 'zh-CN': (body.nameZh ?? '').trim() || name },
      summary: {
        en: `${body.description ? `${body.description.trim()} ` : ''}Result of GeoHarness run ${run.id}: ${fc.features.length} ${geometry} features, made with ${lin.steps.length} steps from ${lin.data.length} data sources.`,
        'zh-CN': `${body.description ? `${body.description.trim()} ` : ''}GeoHarness 运行 ${run.id} 的结果：${fc.features.length} 个要素，由 ${lin.steps.length} 个步骤、${lin.data.length} 个数据源生成。`,
      },
      topics: ['result'], concepts: [meaning], keywords: ['result', '成果', ...(task?.area.value?.place ? [task.area.value.place] : [])],
      coverage: { bbox: [w, s, e, n], ...(tv?.start ? { temporal: { start: tv.start, end: tv.end ?? tv.start } } : {}) },
      provider: { id: u.id, name: u.name, node: 'geoharness' },
      license: lic,
    },
    invocable: {
      binding: { protocol: 'local', uri: `result:${file}` }, auth: 'public', inputs: [], params: [],
      outputs: [{ required: true, name: 'features', kind: 'vector', geometry, crs: 'EPSG:4326', semantic: meaning, valueKind: fc.features.some((f) => typeof f.properties?.value === 'number') ? 'continuous' : 'none' }],
    },
    composable: { outputSemantics: meaning, crsBehavior: 'preserve', preconditions: [], postconditions: [] },
    verifiable: {
      applicability: { en: 'As made by the run; see its report for the method, inputs and caveats', 'zh-CN': '由运行生成；方法、输入与注意事项见报告' },
      qualityCriteria: [], referenceCases: [],
      reports: [{ title: `GeoHarness run report ${run.id}`, uri: report }],
    },
    level: 2,
  } as unknown as GeoCard;
  upsertUserCard(card);
  state.ownership[id] = { userId: u.id, projectId: run.projectId, submittedAt: new Date().toISOString() };
  let registry = 'pending review in the GeoNexus registry';
  try { await geonexus.submitForReview(card); } catch (err) { registry = `registry not reachable (${(err as Error).message}); the card waits in GeoHarness's review queue`; }
  const sdk = toSdkGeoCard(card, buildReport([{ run }]));
  if (run.projectId) for (const ws of workspacesFor(run.projectId, u.id)) deliver(ws, `cards/${sdkId(id)}.geocard.json`, { kind: 'card', id });
  save();
  return { card, sdk, registry, warnings };
}

const TYPE: Record<string, string> = { operator: 'skill', data: 'data', model: 'model', skill: 'skill', agent: 'agent', workflow: 'workflow', knowledge: 'knowledge' };
/** A GeoHarness card as a GeoNexus-SDK GeoCard 1.1 (schemas/geocard.schema.json): discovery, access, provenance, citation. */
export function toSdkGeoCard(card: GeoCard, report?: Report): Record<string, unknown> {
  const d = card.discoverable;
  const ext = card.extensions as { provenance?: { run?: string; data?: { id: string; version?: string; license?: string; provider?: string }[]; steps?: { card: string; node: string }[]; report?: string } } | undefined;
  const prov = ext?.provenance;
  const lineageText = prov ? `Made by GeoHarness run ${prov.run} with ${prov.steps?.length ?? 0} steps (${[...new Set(prov.steps?.map((s) => s.node))].join(', ')}) from ${prov.data?.map((x) => `${x.id}@${x.version ?? '?'}`).join(', ') || 'no catalogued data'}.` : undefined;
  const iso = (v?: string) => (v ? (v.length === 10 ? `${v}T00:00:00Z` : v) : undefined);
  const out = card.invocable?.outputs ?? [];
  const at = (card.extensions as { published?: { at?: string } } | undefined)?.published?.at ?? new Date().toISOString();
  return {
    geocard_version: '1.1',
    id: sdkId(card.id),
    type: TYPE[card.type] ?? 'skill',
    name: d.name.en ?? Object.values(d.name)[0],
    description: d.summary.en ?? Object.values(d.summary)[0] ?? '',
    ...(d.concepts.length ? { knowledge_refs: [...new Set(d.concepts)] } : {}),
    tags: [...new Set(d.keywords.filter(Boolean))],
    ...(d.coverage.bbox ? { spatial: { bbox: d.coverage.bbox, crs: 'EPSG:4326' } } : {}),
    ...((d.coverage as { temporal?: { start?: string; end?: string } }).temporal?.start ? { temporal: { start: iso((d.coverage as { temporal: { start: string } }).temporal.start), end: iso((d.coverage as { temporal: { end?: string } }).temporal.end) } } : {}),
    outputs: out.map((o) => ({ name: o.name, type: o.kind, description: `${o.semantic}${o.geometry ? ` (${o.geometry})` : ''}`, format: o.kind === 'vector' ? 'application/geo+json' : o.kind === 'table' ? 'application/json' : o.kind === 'raster' ? 'image/tiff; application=geotiff' : 'application/json' })),
    access: { protocol: card.invocable?.binding.protocol === 'geomcp' ? 'geomcp' : 'https', endpoint: card.invocable?.binding.uri ?? '', auth: card.status === 'public' ? 'none' : 'apikey', format: out[0]?.kind === 'vector' ? 'GeoJSON' : out[0]?.kind ?? 'JSON' },
    provenance: { provider: d.provider.name, ...(prov?.report ? { source: prov.report } : {}), ...(lineageText ? { lineage: lineageText } : {}) },
    ...(d.license ? { license: /^[A-Za-z0-9.+-]+$/.test(d.license) ? d.license : { name: d.license } } : {}),
    compliance: { sensitivity: card.status === 'public' ? 'public' : 'restricted' },
    citation: {
      identifiers: [{ code: card.id, codespace: 'geoharness' }, ...(prov?.run ? [{ code: prov.run, codespace: 'geoharness:run' }] : [])],
      edition: card.version,
      dates: [{ type: 'creation', date: at }],
      responsible: [{ role: 'originator', name: d.provider.name }],
      references: [
        ...(report?.citations ?? []).map((c) => `[${c.n}] ${c.provider}. ${c.name} (${c.cardId}@${c.version}). ${c.license}.${c.doi ? ` https://doi.org/${c.doi}` : ''}`),
        ...(card.verifiable?.reports ?? []).map((r) => `${r.title}: ${r.uri}`),
      ],
    },
    metadata: { created: at, revised: at, standard: 'ISO 19115-1:2014 / GeoCard 1.1', provider: { role: 'pointOfContact', name: d.provider.name } },
    extensions: { 'x-geoharness': { card: card.id, version: card.version, status: card.status, source: card.source, ...(prov ? { provenance: prov } : {}), ...(report ? { contributions: report.contributions.map((c) => ({ node: c.node, kind: c.kind, steps: c.steps.length, data: c.reads.length, share: c.share })) } : {}) } },
  };
}

contentHooks.card = (id) => {
  const c = getCard(id);
  if (!c) return null;
  const run = state.runs.find((r) => r.id === (c.extensions as { provenance?: { run?: string } } | undefined)?.provenance?.run);
  return JSON.stringify(toSdkGeoCard(c, run ? buildReport([{ run }]) : undefined), null, 2);
};
export const publishedFile = (file: string) => (existsSync(`${PUBLISHED_DIR}/${file}`) ? `${PUBLISHED_DIR}/${file}` : null);
