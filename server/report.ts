import { installedSdk, SDK_BASELINE } from './sdk/cardversion.ts';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { cardIdOf } from '../shared/ref.ts';
import type { GeoCard, Plan, Run, TaskSpec } from '../shared/schema/index.ts';
import { cachedPlaceShape, peerKnowledge } from './peers.ts';
import { DATA_DIR } from './seed.ts';
import { bindingTarget, PEERS, PRIVATE_NODES, COMMUNITY_NODES } from './sdk/geonexus.ts';
import { getCard, state } from './store.ts';
import { runFigures, type ResultFigures } from './report-figures.ts';

/**
 * Reports. One run, or the runs of a shared task's parts merged into one: the question, the method, the results, what
 * each node contributed (steps, data served, compute time, data moved between nodes), the references to cite for every
 * card used, and what to be careful about. Rendered as Markdown, HTML or JSON; saved into workspaces as report.md.
 */
export const APP_VERSION = (() => { try { return JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version as string; } catch { return '?'; } })();
const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

export type NodeKind = 'platform' | 'third_party' | 'local' | 'geoharness';
const OFFICIAL = new Set(['gh-data-01', 'gh-compute-01', 'geoharness-registry']);
/** What kind of node did the work: the platform's own, a third party's, a user's private workspace, or GeoHarness itself. */
export function nodeKind(id: string): NodeKind {
  if (PRIVATE_NODES.has(id) || /^local-[a-z0-9]+$/.test(id)) return 'local';
  if (OFFICIAL.has(id) || state.nodes.some((n) => n.id === id && n.role === 'owner')) return 'platform';
  if (PEERS.some((p) => p.id === id) || COMMUNITY_NODES.has(id) || state.nodes.some((n) => n.id === id)) return 'third_party';
  return 'geoharness';
}
const nodeOf = (c?: GeoCard) => (c ? bindingTarget(c)?.node ?? (c.invocable?.binding.uri.startsWith('upload:') || c.invocable?.binding.uri.startsWith('result:') ? 'geoharness' : c.discoverable.provider.node ?? 'geoharness') : 'geoharness');

/** Everything needed to re-run or audit a run: pinned card versions and digests, data reads, nodes, software. */
export function runManifest(run: Run) {
  const plan = state.plans.find((pl) => pl.id === run.planId);
  const task = state.tasks.find((t) => t.id === run.taskId);
  const cards = [...new Set(run.evidence.map((e) => e.cardId).concat(plan?.steps.flatMap((s) => Object.values(s.inputs).filter((r) => r.startsWith('card:')).map((r) => cardIdOf(r)!)) ?? []))].map((id) => {
    const c = getCard(id);
    const used = run.evidence.find((e) => e.cardId === id)?.version;
    return { id, version: used ?? c?.version, current: c?.version, digest: c ? sha(c) : null, node: c?.discoverable.provider.node, binding: c?.invocable?.binding.uri, license: c?.discoverable.license };
  });
  return {
    manifest: 'geoharness.run/1',
    run: { id: run.id, status: run.status, createdAt: run.createdAt, rerunOf: run.rerunOf, batch: run.batch, label: run.label },
    software: { geoharness: APP_VERSION, sdk: installedSdk() ?? SDK_BASELINE, node: process.version },
    task, plan: plan ? { ...plan, steps: plan.steps.map((s) => ({ ...s, version: run.evidence.find((e) => e.stepId === s.id)?.version ?? s.version })) } : null,
    cards,
    reads: run.evidence.flatMap((e) => e.checks.filter((c) => c.name.startsWith('read:')).map((c) => ({ step: e.stepId, card: c.name.slice(5), detail: c.detail, at: e.startedAt }))),
    steps: run.evidence.map((e) => ({ id: e.stepId, card: `${e.cardId}@${e.version}`, node: e.nodeId, status: e.status, startedAt: e.startedAt, finishedAt: e.finishedAt, cachedFrom: e.cachedFrom, outputs: Object.fromEntries(Object.entries(e.outputs).map(([k, o]) => [k, { uri: o.uri, file: o.file, summary: o.summary }])) })),
    drift: cards.filter((c) => c.version && c.current && c.version !== c.current).map((c) => `${c.id}: run used ${c.version}, now ${c.current}`),
  };
}

type FC = { features?: { properties?: Record<string, unknown> | null }[] };
/** The zones of a run's main result: the last output whose features carry a numeric `value`. */
export function resultZones(run: Run): { name: string; value: number; props: Record<string, unknown> }[] {
  for (const e of [...run.evidence].reverse()) {
    if (e.status !== 'ok' || e.standby) continue;
    for (const o of Object.values(e.outputs)) {
      const fs = (o.geojson as FC | undefined)?.features ?? [];
      const z = fs.filter((f) => typeof f.properties?.value === 'number').map((f) => ({ name: String(f.properties!.name_en ?? f.properties!.name ?? f.properties!.region ?? f.properties!.id ?? '?'), value: f.properties!.value as number, props: f.properties! }));
      if (z.length) return z;
    }
  }
  return [];
}
/** The main result as GeoJSON (for workspaces and published cards): the output the zones come from, else the last one with features. */
export function resultGeojson(run: Run): { geojson: unknown; stepId: string; port: string } | null {
  let any: { geojson: unknown; stepId: string; port: string } | null = null;
  for (const e of [...run.evidence].reverse()) {
    if (e.status !== 'ok' || e.standby) continue;
    for (const [port, o] of Object.entries(e.outputs)) {
      const fs = (o.geojson as FC | undefined)?.features ?? [];
      if (fs.some((f) => typeof f.properties?.value === 'number')) return { geojson: o.geojson, stepId: e.stepId, port };
      if (fs.length && !any) any = { geojson: o.geojson, stepId: e.stepId, port };
    }
  }
  return any;
}

export interface Part { label?: string; run: Run; by?: string }
export interface Contribution {
  node: string; kind: NodeKind; org?: string; owner?: string;
  steps: string[]; cards: string[]; reads: string[]; cached: number; seconds: number; share: number; bytesIn: number; outputs: number;
}
export interface Citation { n: number; cardId: string; name: string; version: string; provider: string; license: string; node: string; kind: NodeKind; uri: string; reports: { title: string; uri: string }[]; doi?: string; paper?: string; privateNote?: string }
export interface Report {
  format: 'geoharness.report/1'; generatedAt: string; title: string; lang: 'en' | 'zh-CN';
  question: string; area?: string; period?: string;
  parts: { label: string; runId: string; status: string; by?: string; createdAt: string; steps: number; ok: number; failed: number }[];
  results: { label: string; summary: string[]; top: { name: string; value: number }[]; bottom: { name: string; value: number }[]; zones: number; unit?: string;
    /** What the Workbench's Story panel shows: story, headline figures, map(s), charts and the zone table (exported reports only). */
    figures?: ResultFigures }[];
  merged?: { version: number; zones: number; conflicts: number; changed?: number; note?: string };
  method: { part: string; step: string; card: string; name: string; node: string; status: string; seconds: number; cites: number[] }[];
  contributions: Contribution[];
  people: { name: string; parts: string[]; runs: number; claimed: string[] }[];
  flows: { from: string; to: string; items: number; what: string[];
    /** Why the move was allowed (movement control): open data, same operator, or the owner's approval. */
    basis?: ('open' | 'grant' | 'same_domain' | 'summary')[]; policy?: string; grants?: string[] }[];
  /** Data that did not move: the operator ran on the node that holds it. */
  inPlace?: { node: string; what: string[]; steps: string[]; insteadOf: string[] }[];
  /** Outputs left on their node: restricted data in another shape. */
  kept?: { node: string; steps: string[] }[];
  citations: Citation[];
  caveats: string[];
  assumptions: string[];
  reproducibility: { runs: { id: string; manifest: string; plan: string; digest: string }[]; software: Record<string, string> };
}

const name = (c: GeoCard | undefined, zh: boolean) => (c ? (zh ? c.discoverable.name['zh-CN'] : undefined) ?? c.discoverable.name.en ?? Object.values(c.discoverable.name)[0] ?? c.id : '?');
const secs = (e: Run['evidence'][number]) => (e.cachedFrom ? 0 : Math.max(0, (Date.parse(e.finishedAt) - Date.parse(e.startedAt)) / 1000));
const userName = (id?: string) => state.users.find((u) => u.id === id)?.name ?? id ?? '?';

/** Find the paper a peer's GeoKG lists for a data card (its DOI and title). */
function paperOf(cardId: string): { doi: string; title?: string } | undefined {
  for (const k of peerKnowledge.values()) {
    const doi = k.data_papers?.[cardId];
    if (doi) { const p = k.papers.find((x) => x.doi === doi); return { doi, title: p ? `${p.authors ? `${p.authors} ` : ''}${p.year ? `(${p.year}) ` : ''}${p.title ?? ''}${p.venue ? `. ${p.venue}` : ''}`.trim() : undefined }; }
  }
  return undefined;
}

export function buildReport(parts: Part[], opts: { lang?: string; title?: string; merged?: Report['merged']; claims?: Record<string, string[]>; plans?: Map<string, Plan>; tasks?: Map<string, TaskSpec>;
  /** Draw the Story panel's figures, maps and tables into the report (exports; not needed for citations or cards). */
  figures?: boolean;
  /** Pictures of grids in the figures: 'embed' (default) puts each image inside its figure, so an exported report
   *  is one file; 'link' keeps its address (the report shown inside the app, which never draws them). */
  images?: 'embed' | 'link' } = {}): Report {
  const zh = opts.lang === 'zh-CN';
  const planOf = (r: Run) => opts.plans?.get(r.planId) ?? state.plans.find((p) => p.id === r.planId);
  const taskOf = (r: Run) => opts.tasks?.get(r.taskId) ?? state.tasks.find((t) => t.id === r.taskId);
  const first = parts[0]?.run;
  const t0 = first ? taskOf(first) : undefined;
  const question = String(t0?.utterance || t0?.goal.value || '');
  const area = t0?.area.value?.name ?? t0?.area.value?.place ?? (t0?.area.value?.bbox ? t0.area.value.bbox.map((v: number) => v.toFixed(2)).join(', ') : undefined);
  const tv = t0?.time.value as { start?: string; end?: string } | null | undefined;
  const period = tv?.start ? `${tv.start.slice(0, 10)} – ${tv.end?.slice(0, 10) ?? ''}` : undefined;

  // Citations: every card a run executed or read, numbered in order of first use.
  const citations: Citation[] = [];
  const cite = (id: string): number => {
    const have = citations.find((c) => c.cardId === id);
    if (have) return have.n;
    const c = getCard(id);
    const node = nodeOf(c);
    const kind = nodeKind(node);
    const ws = (c?.extensions as { workspace?: { owner?: string; path?: string; sha256?: string } } | undefined)?.workspace;
    const paper = paperOf(id);
    citations.push({
      n: citations.length + 1, cardId: id, name: name(c, zh), version: c?.version ?? '?', provider: c?.discoverable.provider.name ?? '?', license: c?.discoverable.license ?? (zh ? '未说明' : 'not stated'),
      node, kind, uri: c?.invocable?.binding.uri ?? '', reports: c?.verifiable?.reports ?? [], ...(paper ? { doi: paper.doi, paper: paper.title } : {}),
      ...(ws ? { privateNote: zh ? `${userName(ws.owner)} 的本地工作区私有数据（${ws.path ?? ''}，sha256 ${ws.sha256?.slice(0, 12) ?? '?'}…），未发布` : `private data from ${userName(ws.owner)}'s local workspace (${ws.path ?? ''}, sha256 ${ws.sha256?.slice(0, 12) ?? '?'}…), not published` } : {}),
    });
    return citations.length;
  };

  const contrib = new Map<string, Contribution>();
  const add = (node: string) => {
    let c = contrib.get(node);
    if (!c) {
      const n = PRIVATE_NODES.get(node);
      c = { node, kind: nodeKind(node), org: state.nodeAdmin?.[node]?.org ?? state.nodes.find((x) => x.id === node)?.org, ...(n ? { owner: userName(n.ownerId) } : {}), steps: [], cards: [], reads: [], cached: 0, seconds: 0, share: 0, bytesIn: 0, outputs: 0 };
      contrib.set(node, c);
    }
    return c;
  };
  const flows = new Map<string, { from: string; to: string; items: number; what: Set<string>; basis: Set<'open' | 'grant' | 'same_domain' | 'summary'>; policy?: string; grants: Set<string> }>();
  const flow = (from: string, to: string, what: string, m?: { basis: 'open' | 'grant' | 'same_domain' | 'summary'; policy: string; grant?: string }) => {
    if (from === to) return;
    const k = `${from}→${to}${m ? `|${m.basis}|${m.policy}` : ''}`;
    const f = flows.get(k) ?? { from, to, items: 0, what: new Set<string>(), basis: new Set(), grants: new Set<string>() };
    f.items++; f.what.add(what);
    if (m) { f.basis.add(m.basis); f.policy = m.policy; if (m.grant) f.grants.add(m.grant); }
    flows.set(k, f);
  };
  const inPlace = new Map<string, { node: string; what: Set<string>; steps: Set<string>; insteadOf: Set<string> }>();
  const kept = new Map<string, Set<string>>();

  const method: Report['method'] = [];
  const results: Report['results'] = [];
  const caveats = new Set<string>(), assumptions = new Set<string>();
  const people = new Map<string, { parts: Set<string>; runs: number }>();
  for (const [i, part] of parts.entries()) {
    const run = part.run, plan = planOf(run);
    const label = part.label ?? run.label ?? (parts.length > 1 ? `#${i + 1}` : '');
    const who = userName(part.by ?? run.userId);
    const p = people.get(who) ?? { parts: new Set<string>(), runs: 0 };
    p.runs++; if (label) p.parts.add(label); people.set(who, p);
    const nodeOfStep = new Map(run.evidence.map((e) => [e.stepId, e.nodeId]));
    // Runs made under movement control say what moved and why; older runs only say which node read what.
    const tracked = run.evidence.some((e) => e.movement);
    for (const e of run.evidence) {
      if (e.standby) continue;
      const card = getCard(e.cardId);
      const c = add(e.nodeId);
      c.steps.push(parts.length > 1 ? `${label}:${e.stepId}` : e.stepId);
      if (!c.cards.includes(e.cardId)) c.cards.push(e.cardId);
      if (e.cachedFrom) c.cached++;
      c.seconds += secs(e);
      c.outputs += Object.keys(e.outputs).length;
      for (const ch of e.checks) {
        if (ch.name === 'transfer') { const mb = Number(ch.detail?.match(/\(([\d.]+) MB\)/)?.[1] ?? 0); c.bytesIn += mb * 1e6; }
        if (!ch.ok) caveats.add(`${label ? `${label} · ` : ''}${e.stepId}: ${ch.name}${ch.detail ? ` — ${ch.detail}` : ''}`);
        else if (ch.name.startsWith('warning:')) caveats.add(`${label ? `${label} · ` : ''}${e.stepId}: ${ch.detail ?? ch.name.slice(8)}`);
      }
      if (e.status === 'failed' && e.error) caveats.add(`${label ? `${label} · ` : ''}${e.stepId} ${zh ? '失败' : 'failed'}: ${e.error.slice(0, 200)}`);
      for (const a of e.assumptions) assumptions.add(a);
      const cites = [cite(e.cardId)];
      const step = plan?.steps.find((s) => s.id === e.stepId);
      const sid = parts.length > 1 ? `${label}:${e.stepId}` : e.stepId;
      const mv = e.movement;
      if (mv && !e.cachedFrom) {
        for (const m of mv.moves ?? []) flow(m.from, m.to, m.cardId ? name(getCard(m.cardId), zh) : m.what, m);
        if (mv.inPlace?.length) {
          const x = inPlace.get(e.nodeId) ?? { node: e.nodeId, what: new Set<string>(), steps: new Set<string>(), insteadOf: new Set<string>() };
          for (const id of mv.inPlace) x.what.add(name(getCard(id), zh));
          x.steps.add(sid); if (mv.planned) x.insteadOf.add(mv.planned);
          inPlace.set(e.nodeId, x);
        }
        if (mv.kept) kept.set(e.nodeId, (kept.get(e.nodeId) ?? new Set<string>()).add(sid));
      }
      for (const ref of Object.values(step?.inputs ?? {})) {
        if (ref.startsWith('card:')) {
          const id = cardIdOf(ref)!;
          cites.push(cite(id));
          const dn = nodeOf(getCard(id));
          const d = add(dn);
          if (!d.reads.includes(id)) d.reads.push(id);
          if (!d.cards.includes(id)) d.cards.push(id);
          if (!tracked) flow(dn, e.nodeId, name(getCard(id), zh));
        } else if (ref.startsWith('step:')) {
          const from = nodeOfStep.get(ref.slice(5).split('.')[0]);
          if (from && !tracked) flow(from, e.nodeId, `${ref.slice(5)}`);
        }
      }
      method.push({ part: label, step: e.stepId, card: `${e.cardId}@${e.version}`, name: name(card, zh), node: e.nodeId, status: e.cachedFrom ? 'cached' : e.status, seconds: Math.round(secs(e) * 10) / 10, cites: [...new Set(cites)] });
    }
    // Results: the sinks' summaries and the zones.
    const read = new Set((plan?.steps ?? []).flatMap((s) => Object.values(s.inputs)).filter((r) => r.startsWith('step:')).map((r) => r.slice(5).split('.')[0]));
    const summary = run.evidence.filter((e) => e.status === 'ok' && !e.standby && !read.has(e.stepId)).flatMap((e) => Object.values(e.outputs).map((o) => o.summary)).filter(Boolean).slice(0, 6);
    const zones = resultZones(run).sort((a, b) => b.value - a.value);
    let figures: ResultFigures | undefined;
    if (opts.figures) {
      const checks = run.evidence.flatMap((e) => e.checks).filter((c) => !c.name.startsWith('warning:'));
      const task = taskOf(run);
      const met = task?.acceptance.length ? (zh ? `满足 ${task.acceptance.filter((c) => run.acceptance[c.id]).length}/${task.acceptance.length} 条验收标准` : `${task.acceptance.filter((c) => run.acceptance[c.id]).length}/${task.acceptance.length} criteria met`) : undefined;
      try {
        const area = task?.area.value;
        const shape = area?.geojson ?? (area?.place ? cachedPlaceShape(area.place) : null);
        figures = runFigures(run, plan, { lang: opts.lang, cardName: (id) => name(getCard(id), zh), image: opts.images === 'link' ? (u) => u : embedImage,
          outline: shape ? { geojson: shape, name: area?.name ?? area?.place ?? '' } : null, checks: { ok: checks.filter((c) => c.ok).length, total: checks.length, criteria: met } }) ?? undefined;
      } catch (e) { caveats.add(`${label ? `${label} · ` : ''}${zh ? '未能绘制图表' : 'figures could not be drawn'}: ${(e as Error).message}`); }
    }
    results.push({ label, summary, top: zones.slice(0, 5).map(({ name: n, value }) => ({ name: n, value })), bottom: zones.length > 5 ? zones.slice(-3).map(({ name: n, value }) => ({ name: n, value })) : [], zones: zones.length, unit: typeof zones[0]?.props.unit === 'string' ? zones[0].props.unit : undefined, ...(figures ? { figures } : {}) });
  }
  // Share of the work: by compute time; when everything was near-instant (or reused), by steps.
  const total = [...contrib.values()].reduce((s, c) => s + c.seconds, 0);
  const steps = [...contrib.values()].reduce((s, c) => s + c.steps.length, 0) || 1;
  for (const c of contrib.values()) {
    c.share = Math.round((total >= 1 ? c.seconds / total : c.steps.length / steps) * 1000) / 10;
    c.seconds = Math.round(c.seconds * 10) / 10;
  }
  const order: NodeKind[] = ['local', 'platform', 'third_party', 'geoharness'];
  const claimed = opts.claims ?? {};
  for (const who of Object.keys(claimed)) if (!people.has(who)) people.set(who, { parts: new Set(), runs: 0 });
  return {
    format: 'geoharness.report/1', generatedAt: new Date().toISOString(), lang: zh ? 'zh-CN' : 'en',
    title: opts.title ?? (question || (zh ? 'GeoHarness 报告' : 'GeoHarness report')),
    question, area, period,
    parts: parts.map((p, i) => ({ label: p.label ?? p.run.label ?? (parts.length > 1 ? `#${i + 1}` : ''), runId: p.run.id, status: p.run.status, by: userName(p.by ?? p.run.userId), createdAt: p.run.createdAt, steps: p.run.evidence.length, ok: p.run.evidence.filter((e) => e.status === 'ok').length, failed: p.run.evidence.filter((e) => e.status === 'failed').length })),
    results, merged: opts.merged, method,
    contributions: [...contrib.values()].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind) || b.seconds - a.seconds),
    people: [...people].map(([n, p]) => ({ name: n, parts: [...p.parts], runs: p.runs, claimed: claimed[n] ?? [] })),
    flows: [...flows.values()].map((f) => ({ from: f.from, to: f.to, items: f.items, what: [...f.what].slice(0, 6), ...(f.basis.size ? { basis: [...f.basis], policy: f.policy, ...(f.grants.size ? { grants: [...f.grants] } : {}) } : {}) })),
    ...(inPlace.size ? { inPlace: [...inPlace.values()].map((x) => ({ node: x.node, what: [...x.what], steps: [...x.steps], insteadOf: [...x.insteadOf] })) } : {}),
    ...(kept.size ? { kept: [...kept].map(([node, steps]) => ({ node, steps: [...steps] })) } : {}),
    citations, caveats: [...caveats].slice(0, 40), assumptions: [...assumptions].slice(0, 20),
    reproducibility: { runs: parts.map((p) => ({ id: p.run.id, manifest: `/api/runs/${p.run.id}/manifest`, plan: p.run.planId, digest: sha(runManifest(p.run)).slice(0, 16) })), software: { geoharness: APP_VERSION, 'geonexus-sdk': installedSdk() ?? SDK_BASELINE } },
  };
}

// ── Rendering ──────────────────────────────────────────────────────────
const KIND: Record<NodeKind, { en: string; zh: string }> = {
  platform: { en: 'platform (official)', zh: '平台官方' },
  third_party: { en: 'third-party node', zh: '第三方节点' },
  local: { en: 'local workspace (private)', zh: '本地工作区（私有）' },
  geoharness: { en: 'GeoHarness (coordination)', zh: 'GeoHarness（协调）' },
};
const cell = (s: unknown) => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ');
const fmt = (v: number) => (Math.abs(v) >= 1000 ? Math.round(v).toLocaleString('en') : Math.abs(v) >= 10 ? v.toFixed(1) : v.toPrecision(3));

export function reportMarkdown(r: Report): string {
  const zh = r.lang === 'zh-CN';
  const T = (en: string, z: string) => (zh ? z : en);
  const L: string[] = [];
  L.push(`# ${r.title}`, '');
  L.push(`${T('Generated', '生成于')} ${r.generatedAt.slice(0, 16).replace('T', ' ')} UTC · GeoHarness ${r.reproducibility.software.geoharness} · GeoNexus-SDK ${r.reproducibility.software['geonexus-sdk']}`, '');
  if (r.question) L.push(`**${T('Question', '问题')}:** ${r.question}  `);
  if (r.area) L.push(`**${T('Area', '区域')}:** ${r.area}  `);
  if (r.period) L.push(`**${T('Period', '时段')}:** ${r.period}  `);
  L.push('');
  if (r.parts.length > 1) {
    L.push(`## ${T('Parts', '子任务')}`, '', `| ${T('Part', '子任务')} | ${T('Run', '运行')} | ${T('By', '执行人')} | ${T('Status', '状态')} | ${T('Steps', '步骤')} |`, '|---|---|---|---|---|');
    for (const p of r.parts) L.push(`| ${cell(p.label)} | ${p.runId} | ${cell(p.by)} | ${p.status} | ${p.ok}/${p.steps}${p.failed ? ` (${p.failed} ${T('failed', '失败')})` : ''} |`);
    L.push('');
  }
  L.push(`## ${T('Results', '结果')}`, '');
  if (r.merged) L.push(`${T('Merged version', '合并版本')} v${r.merged.version}: ${r.merged.zones} ${T('zones', '个区域')}, ${r.merged.conflicts} ${T('conflicts', '处冲突')}${r.merged.changed != null ? `, ${r.merged.changed} ${T('changed since the previous version', '个区域较上一版本有变化')}` : ''}.${r.merged.note ? ` ${r.merged.note}` : ''}`, '');
  let figN = 0;
  for (const x of r.results) {
    if (r.results.length > 1) L.push(`### ${x.label}`, '');
    for (const s of x.summary) L.push(`- ${s}`);
    if (x.top.length && !x.figures) {
      L.push('', `${T('Highest', '最高')} (${x.zones} ${T('zones', '个区域')}): ${x.top.map((z) => `${z.name} ${fmt(z.value)}${x.unit ? ` ${x.unit}` : ''}`).join('; ')}`);
      if (x.bottom.length) L.push(`${T('Lowest', '最低')}: ${x.bottom.map((z) => `${z.name} ${fmt(z.value)}`).join('; ')}`);
    }
    L.push('');
    if (x.figures) figN = storyMarkdown(L, x.figures, r.results.length > 1 ? '####' : '###', T, figN);
  }
  L.push(`## ${T('Contributions', '各节点贡献')}`, '');
  L.push(`| ${T('Node', '节点')} | ${T('Kind', '类型')} | ${T('Steps', '步骤')} | ${T('Data served', '提供数据')} | ${T('Compute', '计算')} | ${T('Share', '占比')} | ${T('Cited as', '引用')} |`, '|---|---|---|---|---|---|---|');
  for (const c of r.contributions) {
    const refs = r.citations.filter((x) => x.node === c.node).map((x) => `[${x.n}]`).join(' ');
    L.push(`| ${cell(c.node)}${c.owner ? ` (${cell(c.owner)})` : c.org ? ` (${cell(c.org)})` : ''} | ${zh ? KIND[c.kind].zh : KIND[c.kind].en} | ${c.steps.length}${c.cached ? ` (${c.cached} ${T('reused', '复用')})` : ''} | ${c.reads.length} | ${c.seconds} s | ${c.share}% | ${refs} |`);
  }
  L.push('');
  if (r.people.length > 1 || r.people.some((p) => p.claimed.length)) {
    L.push(`### ${T('People', '成员')}`, '');
    for (const p of r.people) L.push(`- **${p.name}**: ${p.runs} ${T('run(s)', '次运行')}${p.parts.length ? ` — ${p.parts.join(', ')}` : ''}${p.claimed.length ? `; ${T('claimed', '认领')} ${p.claimed.join(', ')}` : ''}`);
    L.push('');
  }
  if (r.flows.length || r.inPlace?.length || r.kept?.length) {
    L.push(`### ${T('Between nodes', '节点间数据流')}`, '');
    const POLICY: Record<string, string> = { open: T('may be copied', '可复制'), ask: T('with the owner\'s approval', '需所有者批准'), stay: T('stays on its node', '不离开节点') };
    const BASIS: Record<string, string> = { open: T('open data', '开放数据'), same_domain: T('same operator, no boundary crossed', '同一运营方，未跨越边界'), grant: T('approved by the owner', '所有者已批准'), summary: T('figures per zone only; the data itself did not move', '仅分区统计结果；数据本身未移动') };
    if (r.flows.some((f) => f.basis)) {
      L.push(`| ${T('From', '从')} | ${T('To', '到')} | ${T('What moved', '移动的内容')} | ${T('Policy', '策略')} | ${T('Allowed because', '允许的依据')} |`, '|---|---|---|---|---|');
      for (const f of r.flows) L.push(`| ${f.from} | ${f.to} | ${cell(f.what.join(', '))}${f.items > f.what.length ? ` (+${f.items - f.what.length})` : ''} | ${f.policy ? POLICY[f.policy] ?? f.policy : ''} | ${(f.basis ?? []).map((b) => BASIS[b] ?? b).join('; ')}${f.grants?.length ? ` (${f.grants.join(', ')})` : ''} |`);
      L.push('');
    } else {
      for (const f of r.flows) L.push(`- ${f.from} → ${f.to}: ${f.items} ${T('value(s)', '项')} (${f.what.join(', ')})`);
      L.push('');
    }
    for (const x of r.inPlace ?? []) L.push(`- **${T('Did not move', '未移动')}** — ${x.what.join(', ')}: ${T(`read where it is, on ${x.node}`, `在 ${x.node} 上就地读取`)}${x.insteadOf.length ? T(`; the operator ran there instead of on ${x.insteadOf.join(', ')}`, `；算子改在该节点运行（原为 ${x.insteadOf.join('、')}）`) : ''} (${T('steps', '步骤')} ${x.steps.join(', ')}).`);
    for (const x of r.kept ?? []) L.push(`- **${T('Kept on its node', '保留在节点上')}** — ${T(`the output of ${x.steps.join(', ')} is restricted data in another shape: it stayed on ${x.node} and is not in this report`, `${x.steps.join('、')} 的输出是受限数据的另一种形式：保留在 ${x.node}，未进入本报告`)}.`);
    if (r.inPlace?.length || r.kept?.length) L.push('');
    if (r.flows.some((f) => f.basis)) L.push(`${T('GeoHarness relays every transfer; nodes do not call each other. Data whose policy does not allow a move is not moved: the operator runs on the node that holds it, and only figures per zone come back.', 'GeoHarness 中转每一次传输，节点之间不直接调用。策略不允许移动的数据不会被移动：算子在数据所在节点运行，只有分区统计结果返回。')}`, '');
  }
  L.push(`## ${T('Method', '方法')}`, '', `| ${r.parts.length > 1 ? `${T('Part', '子任务')} | ` : ''}${T('Step', '步骤')} | ${T('Card', '卡片')} | ${T('Node', '节点')} | ${T('Status', '状态')} | s | ${T('Refs', '引用')} |`, `|${r.parts.length > 1 ? '---|' : ''}---|---|---|---|---|---|`);
  for (const m of r.method) L.push(`| ${r.parts.length > 1 ? `${cell(m.part)} | ` : ''}${m.step} | ${cell(m.name)} (${m.card}) | ${m.node} | ${m.status} | ${m.seconds} | ${m.cites.map((n) => `[${n}]`).join(' ')} |`);
  L.push('');
  if (r.caveats.length || r.assumptions.length) {
    L.push(`## ${T('Caveats and assumptions', '注意事项与假设')}`, '');
    for (const a of r.assumptions) L.push(`- ${T('Assumed', '假设')}: ${a}`);
    for (const c of r.caveats) L.push(`- ${c}`);
    L.push('');
  }
  L.push(`## ${T('References', '参考文献')}`, '');
  for (const c of r.citations) {
    const bits = [`[${c.n}] ${c.provider}. *${c.name}* (${c.cardId}@${c.version}). ${T('Licence', '许可')}: ${c.license}. ${T('Node', '节点')}: ${c.node} (${zh ? KIND[c.kind].zh : KIND[c.kind].en}).`];
    if (c.privateNote) bits.push(c.privateNote + '.');
    if (c.paper || c.doi) bits.push(`${c.paper ?? ''} https://doi.org/${c.doi}`.trim());
    for (const rep of c.reports.slice(0, 2)) bits.push(`${rep.title}: ${rep.uri}`);
    L.push(`${bits.join(' ')}  `);
  }
  L.push('', `## ${T('Reproduce', '复现')}`, '');
  for (const x of r.reproducibility.runs) L.push(`- ${x.id}: ${T('manifest', '清单')} ${x.manifest} (digest ${x.digest})`);
  L.push('');
  return L.join('\n');
}

/** A picture a run made (served under /api/files/…), as a data URI; null when it is not here or too large to carry. */
function embedImage(url: string): string | null {
  if (!url.startsWith('/api/files/')) return null;
  const root = resolve(DATA_DIR), file = resolve(root, ...url.slice('/api/files/'.length).split('/').map(decodeURIComponent));
  if (!file.startsWith(root + sep) || !/\.png$/i.test(file)) return null;
  try { const b = readFileSync(file); return b.length > 12_000_000 ? null : `data:image/png;base64,${b.toString('base64')}`; } catch { return null; }
}

/** The Story panel in Markdown: headline figures, the story, the figures (SVG as data-URI images, so report.md stays
 * one self-contained file) and every zone in a table. Returns the last figure number used. */
const MAX_ROWS = 300;
function storyMarkdown(L: string[], F: ResultFigures, h: string, T: (en: string, zh: string) => string, n: number): number {
  if (F.tiles.length) {
    L.push(`| ${F.tiles.map((x) => cell(x.label)).join(' | ')} |`, `|${F.tiles.map(() => '---').join('|')}|`, `| ${F.tiles.map((x) => `**${cell(x.value)}**${x.sub ? ` ${cell(x.sub)}` : ''}`).join(' | ')} |`, '');
  }
  if (F.story.length) {
    L.push(`${h} ${T('Story', '故事')}`, '');
    F.story.forEach((p, i) => L.push(`- **${i + 1} · ${p.title}** — ${p.caption}`));
    L.push('');
  }
  if (F.figures.length) {
    L.push(`${h} ${T('Figures', '图表')}`, '');
    for (const f of F.figures) {
      n++;
      L.push(`![${T('Figure', '图')} ${n}. ${f.title.replace(/[[\]]/g, '')}${f.sub ? ` — ${f.sub.replace(/[[\]]/g, '')}` : ''}](data:image/svg+xml;base64,${Buffer.from(f.svg, 'utf8').toString('base64')})`, '');
    }
  }
  if (F.table.rows.length) {
    L.push(`${h} ${T('All zones', '全部区域')} (${F.table.total})`, '');
    L.push(`| ${F.table.columns.map(cell).join(' | ')} |`, `|${F.table.numeric.map((x) => (x ? '---:' : '---')).join('|')}|`);
    for (const row of F.table.rows.slice(0, MAX_ROWS)) L.push(`| ${row.map(cell).join(' | ')} |`);
    if (F.table.total > MAX_ROWS) L.push('', T(`First ${MAX_ROWS} of ${F.table.total} zones; the run's GeoJSON has them all.`, `显示前 ${MAX_ROWS} 个区域（共 ${F.table.total} 个）；全部区域见运行的 GeoJSON。`));
    L.push('');
  }
  return n;
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
/** A self-contained HTML page of the Markdown report (tables, lists, headings). */
export function reportHtml(r: Report): string {
  const md = reportMarkdown(r);
  const out: string[] = [];
  let table: string[][] | null = null, list = false;
  const inline = (s: string) => esc(s).replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>').replace(/\*(.+?)\*/g, '<em>$1</em>').replace(/(https?:\/\/[^\s<)]+)/g, '<a href="$1">$1</a>').replace(/ {2}$/, '<br>');
  const flush = () => {
    if (table) {
      const [h, align, ...rows] = table;
      const num = (i: number) => (/^-+:$/.test(align?.[i] ?? '') ? ' class="num"' : '');
      out.push(`<table><thead><tr>${h.map((c, i) => `<th${num(i)}>${inline(c)}</th>`).join('')}</tr></thead><tbody>${rows.map((r2) => `<tr>${r2.map((c, i) => `<td${num(i)}>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table>`);
      table = null;
    }
    if (list) { out.push('</ul>'); list = false; }
  };
  for (const line of md.split('\n')) {
    // A figure (our own SVG, carried as a data-URI image in the Markdown): drawn inline, with its caption.
    const fig = line.match(/^!\[(.*)\]\(data:image\/svg\+xml;base64,([A-Za-z0-9+/=]+)\)$/);
    if (fig) { flush(); out.push(`<figure>${Buffer.from(fig[2], 'base64').toString('utf8')}<figcaption>${inline(fig[1])}</figcaption></figure>`); continue; }
    if (line.startsWith('|')) { if (!table) { flush(); table = []; } table.push(line.slice(1, -1).split(/(?<!\\)\|/).map((c) => c.trim().replace(/\\\|/g, '|'))); continue; }
    if (line.startsWith('- ')) { if (!list) { flush(); out.push('<ul>'); list = true; } out.push(`<li>${inline(line.slice(2))}</li>`); continue; }
    flush();
    const h = line.match(/^(#{1,4}) (.*)$/);
    if (h) out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`);
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  flush();
  return `<!DOCTYPE html><html lang="${r.lang}"><head><meta charset="utf-8"><title>${esc(r.title)}</title><style>
body{font:15px/1.55 system-ui,-apple-system,"PingFang SC",sans-serif;max-width:960px;margin:32px auto;padding:0 20px;color:#1f2933}
h1{font-size:24px;margin:0 0 8px}h2{font-size:18px;margin:28px 0 8px;border-bottom:1px solid #e3e8e6;padding-bottom:4px}h3{font-size:15px;margin:18px 0 6px}
table{border-collapse:collapse;width:100%;margin:6px 0 12px;font-size:13px}th,td{border-bottom:1px solid #e3e8e6;padding:5px 8px;text-align:left;vertical-align:top}th{background:#f4f7f6;font-weight:600}
a{color:#0f766e}p{margin:4px 0}ul{margin:4px 0 10px;padding-left:22px}h4{font-size:14px;margin:16px 0 6px}
td.num,th.num{text-align:right;font-variant-numeric:tabular-nums}
figure{margin:12px 0 18px;padding:12px;border:1px solid #e3e8e6;border-radius:8px;background:#fff}figure svg{display:block;max-width:100%;height:auto}
figcaption{margin-top:8px;font-size:12.5px;color:#52606d}
.bar{position:sticky;top:0;display:flex;justify-content:flex-end;padding:8px 0;background:#fff}.bar button{font:inherit;font-size:13px;padding:5px 12px;border:1px solid #cfd8d5;border-radius:7px;background:#fff;cursor:pointer}
@media print{.bar{display:none}body{margin:0;max-width:none}figure,tr{break-inside:avoid}h2,h3,h4{break-after:avoid}}
</style></head><body><div class="bar"><button onclick="window.print()">${r.lang === 'zh-CN' ? '打印 / 存为 PDF' : 'Print / save as PDF'}</button></div>${out.join('\n')}</body></html>`;
}
