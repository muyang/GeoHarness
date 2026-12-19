import { AreaValue, type GeoCard, type Plan, type Run, type TaskSpec } from '../shared/schema/index.ts';
import type { CaseCheck, CaseInput, CaseParam, CaseStudy } from '../shared/schema/casestudy.ts';
import { cardIdOf } from '../shared/ref.ts';
import { expertiseFor } from './expert/prompt.ts';
import type { PeerCase } from './peers.ts';
import { z } from 'zod';
import { llmAvailable, llmJson } from './planner/llm.ts';
import { buildReport } from './report.ts';
import { canSee, getCard, guestOf, newId, privateOwner, save, state, type User } from './store.ts';

/**
 * Case studies made from accepted runs.
 *
 * Publishing a case keeps the run as it was (TaskSpec, plan, evidence, results, citations), asks the author which
 * values a reader may change, and adds the narrative a request does not have: question, method, findings, limits.
 * The case travels with a workflow card (the method) through the review queue; approved, it is listed under
 * "Cases & solutions" and becomes a CaseStudy in the knowledge graph. A case that rests on cards people outside
 * the project cannot use (a local workspace, a guest node, an unreviewed upload) stays inside its project.
 */

const LICENCES = ['CC-BY-4.0', 'CC-BY-SA-4.0', 'CC0-1.0', 'CC-BY-NC-4.0'];
export const caseLicences = LICENCES;
const fail = (status: number, msg: string) => Object.assign(new Error(msg), { status });
const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
const cases = (): CaseStudy[] => (state.cases ??= []);
const both = (en: string, zh?: string) => ({ en, 'zh-CN': zh || en });
const nameOf = (c: GeoCard | undefined, zh: boolean) => (c ? (zh ? c.discoverable.name['zh-CN'] : undefined) ?? c.discoverable.name.en ?? c.id : '?');
// "NC" as a licence term, not the letters inside "licence".
export const restrictive = (l?: string) => /(^|[^a-z])NC([^a-z]|$)|non-?commercial|proprietary|not stated|private/i.test(String(l ?? 'not stated'));

export const caseById = (id: string) => cases().find((c) => c.id === id);
export const caseOfCard = (cardId: string) => cases().find((c) => c.workflowId === cardId);
export const caseOfRun = (runId: string) => cases().find((c) => c.runId === runId);

/** Who may see a case: everyone once approved; before that its author, its project, and reviewers while in review. */
export function canSeeCase(c: CaseStudy, u?: Pick<User, 'id' | 'role'>): boolean {
  if (!getCard(c.workflowId)) return false; // its method was removed: the case goes with it
  if (c.status === 'public') return true;
  if (!u) return false;
  if (c.userId === u.id) return true;
  if (c.projectId && state.projects.find((p) => p.id === c.projectId)?.members.some((m) => m.userId === u.id)) return true;
  return c.status === 'review' && (u.role === 'reviewer' || u.role === 'admin');
}

/** The cards a plan reads or runs, and whether someone outside the project could use each of them. */
function inputsOf(plan: Plan, zh: boolean): CaseInput[] {
  const ids = [...new Set(plan.steps.flatMap((s) => [s.cardId, ...Object.values(s.inputs).filter((r) => r.startsWith('card:')).map((r) => cardIdOf(r)!)]))];
  return ids.map((id) => {
    const c = getCard(id);
    const why = !c ? 'no longer in the catalogue' : privateOwner(c) ? 'in a local workspace, private to its owner' : guestOf(c) ? 'on a guest node, lent to one project'
      : !canSee(c) ? `the author's own card, not reviewed (${c.status})` : undefined;
    return { id, name: nameOf(c, zh), type: c?.type ?? '?', version: plan.steps.find((s) => s.cardId === id)?.version ?? c?.version, license: c?.discoverable.license, provider: c?.discoverable.provider.name, open: !why, ...(why ? { why } : {}) };
  });
}

/** Values of the task and of the plan's steps a reader could be allowed to change. */
function paramCandidates(task: TaskSpec, plan: Plan, zh: boolean): CaseParam[] {
  const out: CaseParam[] = [];
  const a = task.area.value;
  if (a) out.push({ key: 'area', type: 'area', default: a.name ?? a.place ?? (a.bbox ? a.bbox.map((v) => v.toFixed(3)).join(', ') : ''), label: both('Study area', '研究区域') });
  for (const [k, v] of Object.entries(task.params.value ?? {})) {
    out.push({ key: `task.${k}`, type: typeof v === 'number' ? 'number' : typeof v === 'boolean' ? 'boolean' : 'string', default: v, label: both(k.replace(/_/g, ' ')) });
  }
  for (const s of plan.steps) {
    const card = getCard(s.cardId);
    for (const [k, v] of Object.entries(s.params)) {
      const def = card?.invocable?.params.find((p) => p.name === k);
      if (!def || v === '$each') continue;
      const label = (z: boolean) => `${s.id} · ${nameOf(card, z)}: ${k.replace(/_/g, ' ')}`;
      out.push({ key: `step.${s.id}.${k}`, type: def.type, default: v, ...(def.enum?.length ? { options: def.enum } : {}), ...(def.min !== undefined ? { min: def.min } : {}), ...(def.max !== undefined ? { max: def.max } : {}), ...(def.unit ? { unit: def.unit } : {}), label: { en: label(false), 'zh-CN': label(true) } });
    }
  }
  return out.slice(0, 60);
}

function parts(run: Run) {
  const plan = state.plans.find((p) => p.id === run.planId);
  const task = state.tasks.find((t) => t.id === run.taskId);
  if (!plan || !task) throw fail(404, 'the plan or the task of this run is missing');
  return { plan, task };
}

/** What the publish form starts from: the narrative drafted from the run's report, and what the author decides. */
/** Whole sentences from the start of a text, up to about `max` characters. */
function lead(text: string, max: number): string {
  const parts = text.replace(/\s+/g, ' ').trim().split(/(?<=[.!?])\s+|(?<=[。！？])\s*(?=\S)/);
  let out = '';
  for (const p of parts) {
    if (out && out.length + p.length > max) break;
    out += (out && !/[。！？]$/.test(out) ? ' ' : '') + p;
  }
  if (out.length <= max * 1.5) return out;
  const cut = out.slice(0, max);
  return `${cut.slice(0, cut.lastIndexOf(' ') > max / 2 ? cut.lastIndexOf(' ') : max)}…`;
}

/** A title to start from: the question in the author's language, without coordinates or the planner's elaboration. */
function draftTitle(task: TaskSpec, zh: boolean): string {
  const said = task.utterance ?? '';
  const src = (zh && said) || task.interpretation?.canonical || said || String(task.goal.value ?? '');
  const first = src.replace(/\s+/g, ' ').replace(/\s*[（(][^（()）]*\d[^（()）]*[)）]/g, '').split(/(?<=[.!?])\s+|(?<=[。！？])\s*/)[0]?.trim() ?? '';
  return lead(first, 90);
}

/** Findings to start from: the last product's own statement. The case page lists the top zones itself. */
function draftFindings(r: ReturnType<typeof buildReport>['results'][number] | undefined): string {
  return r ? lead(r.summary.at(-1) ?? '', 260) : '';
}

/** The same caveat on several steps, said once: "s3, s4: …". */
function grouped(caveats: string[]): string[] {
  const by = new Map<string, string[]>();
  for (const c of caveats) {
    const m = /^(\S+): (.*)$/s.exec(c);
    const [step, text] = m ? [m[1], m[2]] : ['', c];
    by.set(text, [...(by.get(text) ?? []), ...(step ? [step] : [])]);
  }
  return [...by].map(([text, steps]) => (steps.length ? `${steps.join(', ')}: ${text}` : text));
}

export function caseDraft(run: Run, lang = 'en') {
  const { plan, task } = parts(run);
  const zh = lang === 'zh-CN';
  const rep = buildReport([{ run }], { lang });
  const inputs = inputsOf(plan, zh);
  const closed = inputs.filter((i) => !i.open);
  const field = expertiseFor(task)[0];
  const existing = caseOfRun(run.id);
  const tx = (t: CaseStudy['title'] | undefined) => (t ? t[lang] ?? t.en ?? Object.values(t)[0] : undefined);
  const params = paramCandidates(task, plan, zh);
  const openKeys = existing ? existing.params.map((p) => p.key) : params.filter((p) => p.key === 'area' || p.key.startsWith('task.')).map((p) => p.key);
  const draft = {
    publishable: run.status === 'accepted',
    existing: existing ? { id: existing.id, status: existing.status, workflowId: existing.workflowId, review: existing.review } : undefined,
    title: tx(existing?.title) ?? draftTitle(task, zh),
    question: tx(existing?.question) ?? rep.question,
    method: tx(existing?.method) ?? rep.method.map((m, i) => {
      const data = m.cites.map((n) => rep.citations.find((c) => c.n === n)).filter((c) => c?.cardId.startsWith('gc:data/')).map((c) => c!.name);
      return `${i + 1}. ${m.name}${data.length ? ` — ${data.join(zh ? '、' : ', ')}` : ''}`;
    }).join('\n'),
    findings: tx(existing?.findings) ?? draftFindings(rep.results[0]),
    limits: tx(existing?.limits) ?? [...grouped(rep.caveats).slice(0, 8), ...[...new Set([...plan.assumptions, ...rep.assumptions])].slice(0, 8).map((a) => `${zh ? '假设' : 'Assumed'}: ${a}`)].join('\n'),
    references: existing?.references ?? rep.citations.filter((c) => c.doi).map((c) => `https://doi.org/${c.doi}`),
    license: existing?.license ?? 'CC-BY-4.0',
    licences: LICENCES,
    field,
    area: rep.area,
    period: rep.period,
    params: params.map((p) => ({ ...p, open: openKeys.includes(p.key) })),
    inputs,
    /** public: goes to review, then to everyone. project: stays in the project, and says why. */
    visibility: closed.length ? 'project' as const : 'public' as const,
    blockers: closed.map((i) => `${i.id}: ${i.why}`),
    warnings: inputs.filter((i) => i.open && i.type === 'data' && restrictive(i.license)).map((i) => `${i.id}: licence ${i.license ?? 'not stated'}`),
  };
  // A run's own words (the question, the planner's assumptions, a node's summary) are in whatever language they were
  // written in, so a draft can mix languages. Say so, and whether the configured model can put it into one.
  return { ...draft, mixed: TEXT_FIELDS.some((k) => foreign(draft[k], lang)), canTranslate: llmAvailable() };
}

const TEXT_FIELDS = ['title', 'question', 'findings', 'limits', 'method'] as const;
export type CaseText = Record<(typeof TEXT_FIELDS)[number], string>;

/** Does a text hold prose in the other language? Identifiers, numbers and names of cards do not count. */
export function foreign(text: string, lang: string): boolean {
  if (lang !== 'zh-CN') return /[\u3400-\u9fff]/.test(text);
  return /(?:\b[A-Za-z][a-z]+\b[ ,;:]+){4,}[A-Za-z][a-z]+/.test(text.replace(/\S*[:/@.]\S*/g, ' '));
}

/**
 * Put a draft into one language with the configured model. Only wording changes: identifiers, numbers, units, zone
 * names and line structure stay, so the text still matches the frozen run. Fields already in the language are skipped.
 */
export async function translateDraft(text: Partial<CaseText>, lang: string, ask: typeof llmJson = llmJson): Promise<CaseText> {
  const target = lang === 'zh-CN' ? 'zh-CN' : 'en';
  const all = Object.fromEntries(TEXT_FIELDS.map((k) => [k, String(text[k] ?? '').slice(0, 12000)])) as CaseText;
  const todo = TEXT_FIELDS.filter((k) => all[k].trim() && foreign(all[k], target));
  if (!todo.length) return all;
  if (ask === llmJson && !llmAvailable()) throw new Error('No language model is configured, so the draft cannot be translated here');
  const schema = z.object(Object.fromEntries(todo.map((k) => [k, z.string()])) as Record<string, z.ZodString>);
  const out = await ask(
    `You translate the text of a geospatial case study into ${target === 'zh-CN' ? 'Simplified Chinese' : 'English'}. `
    + 'Translate every part that is in another language; leave parts already in the target language as they are. '
    + 'Keep unchanged: identifiers (gc:data/…, gc:operator/…, card:…, step ids such as s3, concept names such as landcover.class), '
    + 'numbers, coordinates, units, URLs, DOIs and the names of zones. Keep every line break and the order of lines. '
    + 'Do not add, drop, soften or strengthen any statement. Return each field under its own key.',
    JSON.stringify(Object.fromEntries(todo.map((k) => [k, all[k]]))),
    schema,
  );
  if (!out) throw new Error('The model returned no translation; the draft is unchanged');
  for (const k of todo) if (typeof out[k] === 'string' && out[k].trim()) all[k] = out[k].trim();
  return all;
}

export interface CaseBody { title?: string; question?: string; method?: string; findings?: string; limits?: string; references?: string[] | string; license?: string; params?: string[]; lang?: string }

/**
 * Publish an accepted run as a case study. `workflowCard` builds the method card from the run (server/index.ts
 * owns the workflow form); the case and its card are stored together and wait for review, or stay in the project.
 */
export function publishCase(run: Run, u: User, body: CaseBody, workflowCard: (name: string, status: GeoCard['status']) => GeoCard): { case: CaseStudy; card: GeoCard; submit: boolean } {
  if (run.status !== 'accepted') throw fail(409, `only an accepted run can become a case study (this one is ${run.status})`);
  const { plan, task } = parts(run);
  const lang = body.lang === 'zh-CN' ? 'zh-CN' : 'en';
  const zh = lang === 'zh-CN';
  const text = (k: 'title' | 'question' | 'method' | 'findings' | 'limits', max: number) => String(body[k] ?? '').trim().slice(0, max);
  const title = text('title', 120), question = text('question', 1200), findings = text('findings', 6000), limits = text('limits', 4000);
  const draft = caseDraft(run, lang);
  const method = text('method', 6000) || draft.method;
  const missing = [!title && 'a title', !question && 'the question', !findings && 'the findings', !limits && 'the limits'].filter(Boolean);
  if (missing.length) throw fail(400, `a case study needs ${missing.join(', ')}: readers and reviewers judge it by what it found and where it stops holding`);
  const license = String(body.license ?? 'CC-BY-4.0');
  if (!LICENCES.includes(license)) throw fail(400, `choose a licence for the case text (${LICENCES.join(', ')})`);
  const refs = (Array.isArray(body.references) ? body.references : String(body.references ?? '').split('\n')).map((r) => String(r).trim()).filter(Boolean).slice(0, 30);

  const existing = caseOfRun(run.id);
  if (existing && existing.userId !== u.id && u.role !== 'admin') throw fail(403, 'this run already has a case study by someone else');
  if (existing?.status === 'review') throw fail(409, 'this case study is waiting for review; it can be changed once a reviewer has decided');

  const inputs = inputsOf(plan, zh);
  const status: CaseStudy['status'] = inputs.some((i) => !i.open) ? 'project' : 'review';
  const candidates = paramCandidates(task, plan, zh);
  const wanted = new Set(body.params ?? draft.params.filter((p) => p.open).map((p) => p.key));
  const params = candidates.filter((p) => wanted.has(p.key));

  const card = workflowCard(title, status === 'review' ? 'review' : 'draft');
  if (existing && existing.workflowId !== card.id && state.ownership[existing.workflowId]?.userId === u.id) {
    // Renamed: the method card of the earlier version goes; a case has one.
    state.userCards = state.userCards.filter((c) => c.id !== existing.workflowId);
    delete state.ownership[existing.workflowId];
  }
  const rep = buildReport([{ run }], { lang });
  const frozenTask = structuredClone(task);
  delete frozenTask.assets; delete frozenTask.relation; delete frozenTask.scope;
  // A drawn outline can be megabytes; its box is enough to say where the study was.
  if (frozenTask.area.value?.geojson && JSON.stringify(frozenTask.area.value.geojson).length > 60_000) delete frozenTask.area.value.geojson;
  const concept = task.outputs.value?.find((o) => !/^(cartography|report)\./.test(o.semantic))?.semantic;
  const published = state.userCards.find((c) => (c.extensions as { published?: { run?: string } } | undefined)?.published?.run === run.id);
  const now = new Date().toISOString();
  const cs: CaseStudy = {
    id: existing?.id ?? `case-${slug(title) || 'study'}-${run.id.slice(-6).toLowerCase().replace(/[^a-z0-9]/g, '')}`,
    workflowId: card.id, runId: run.id, projectId: run.projectId, userId: u.id, author: u.name, status,
    field: expertiseFor(task)[0], goal: task.goal.value ?? undefined, concept, lang,
    title: { [lang]: title }, question: { [lang]: question }, method: { [lang]: method }, findings: { [lang]: findings }, limits: { [lang]: limits },
    references: refs, license, area: rep.area, period: rep.period,
    params,
    chapters: plan.steps.map((s) => ({ id: s.id, title: { en: s.title || nameOf(getCard(s.cardId), false), 'zh-CN': s.title || nameOf(getCard(s.cardId), true) }, steps: [s.id], reruns: true })),
    inputs,
    frozen: {
      task: frozenTask,
      plan: { steps: plan.steps.map(({ position: _p, ...s }) => s), assumptions: plan.assumptions, ...(plan.groups?.length ? { groups: plan.groups } : {}), ...(plan.fallbacks?.length ? { fallbacks: plan.fallbacks } : {}) },
      run: { id: run.id, createdAt: run.createdAt, digest: rep.reproducibility.runs[0]?.digest },
      evidence: run.evidence.filter((e) => !e.standby).map((e) => ({ step: e.stepId, card: `${e.cardId}@${e.version}`, node: e.nodeId, status: e.status, checks: e.checks.length, passed: e.checks.filter((k) => k.ok).length, seconds: Math.max(0, Math.round((Date.parse(e.finishedAt) - Date.parse(e.startedAt)) / 100) / 10) })),
      results: rep.results.map((r) => ({ summary: r.summary, top: r.top.slice(0, 5), bottom: r.bottom.slice(0, 5), zones: r.zones, unit: r.unit })),
      acceptance: task.acceptance.map((a) => ({ text: a.text, ok: !!run.acceptance[a.id] })),
      caveats: rep.caveats, assumptions: rep.assumptions,
      citations: rep.citations.map((c) => ({ name: c.name, version: c.version, provider: c.provider, license: c.license, uri: c.uri, ...(c.doi ? { doi: c.doi } : {}) })),
    },
    ...(published ? { resultCard: published.id } : {}),
    createdAt: existing?.createdAt ?? now, updatedAt: now,
  };
  card.extensions = { ...card.extensions, case: { id: cs.id } };
  card.discoverable.summary = { en: `Case study: ${question.slice(0, 200)}`, 'zh-CN': `案例研究：${question.slice(0, 200)}` };
  card.discoverable.keywords = [...new Set([...card.discoverable.keywords, 'case study', '案例研究', ...(cs.field ? [cs.field] : [])])];
  card.discoverable.license = license;
  const all = cases();
  const i = all.findIndex((c) => c.id === cs.id);
  if (i >= 0) all[i] = cs; else all.push(cs);
  run.publishedCase = cs.id;
  run.publishedWorkflow = card.id;
  return { case: cs, card, submit: status === 'review' };
}

/** A reviewer decided on the method card: the case goes with it. */
export function caseReviewed(cardId: string, decision: 'approve' | 'reject', note: string, by: string) {
  const c = caseOfCard(cardId);
  if (!c || c.status !== 'review') return;
  c.status = decision === 'approve' ? 'public' : 'draft';
  c.review = { decision, note, by, at: new Date().toISOString() };
  c.updatedAt = c.review.at;
}

/** What a reviewer checks on a case beyond its method card: is it complete, can it be repeated, may it be shared. */
export function caseChecks(c: CaseStudy): CaseCheck[] {
  const f = c.frozen;
  const failed = f.evidence.filter((e) => e.status !== 'ok');
  const unpassed = f.evidence.reduce((n, e) => n + (e.checks - e.passed), 0);
  const unmet = f.acceptance.filter((a) => !a.ok);
  const gone = c.inputs.filter((i) => !getCard(i.id));
  const closed = c.inputs.filter((i) => !i.open);
  const lic = c.inputs.filter((i) => i.type === 'data' && restrictive(i.license));
  const run = state.runs.find((r) => r.id === c.runId);
  return [
    { id: 'accepted', ok: run?.status === 'accepted', severity: 'error', text: run ? `run ${c.runId} is ${run.status}` : `run ${c.runId} is no longer stored` },
    { id: 'steps', ok: !failed.length, severity: 'error', text: failed.length ? `${failed.length} of ${f.evidence.length} steps did not finish ok (${failed.map((e) => e.step).join(', ')})` : `all ${f.evidence.length} steps finished ok` },
    { id: 'checks', ok: !unpassed, severity: 'warning', text: unpassed ? `${unpassed} step checks did not pass` : 'every step check passed' },
    { id: 'acceptance', ok: !unmet.length, severity: 'warning', text: unmet.length ? `${unmet.length} of ${f.acceptance.length} acceptance criteria were not ticked` : `${f.acceptance.length} acceptance criteria met` },
    { id: 'inputs', ok: !closed.length && !gone.length, severity: 'error', text: closed.length || gone.length ? `readers cannot use ${[...closed, ...gone].map((i) => i.id).join(', ')}` : `all ${c.inputs.length} cards are open to readers` },
    { id: 'licences', ok: !lic.length, severity: 'warning', text: lic.length ? `inputs under restrictive or unstated licences: ${lic.map((i) => `${i.id} (${i.license ?? 'not stated'})`).join('; ')}` : 'input licences allow reuse' },
    { id: 'params', ok: c.params.length > 0, severity: 'info', text: c.params.length ? `readers may change: ${c.params.map((p) => p.label.en).join('; ')}` : 'nothing can be changed: the case repeats exactly as it ran' },
    { id: 'results', ok: f.results.some((r) => r.summary.length > 0), severity: 'warning', text: f.results.some((r) => r.summary.length) ? `results recorded (${f.results.map((r) => `${r.zones} zones`).join(', ')})` : 'no result summary was recorded with the case' },
  ];
}

/** The case in the form the case page reads (the same as the built-in ENSO case, plus the narrative). */
export function caseInfo(c: CaseStudy) {
  const zh = (t: CaseStudy['title']) => ({ en: t.en ?? Object.values(t)[0] ?? '', 'zh-CN': t['zh-CN'] ?? t.en ?? Object.values(t)[0] ?? '' });
  const nodes = [...new Set(c.frozen.evidence.map((e) => e.node))];
  return {
    id: c.id, workflowId: c.workflowId, kind: 'published' as const, status: c.status, author: c.author, field: c.field, lang: c.lang, license: c.license,
    title: zh(c.title), subtitle: both([c.area, c.period].filter(Boolean).join(' · ')), question: zh(c.question),
    method: zh(c.method), findings: zh(c.findings), limits: zh(c.limits), references: c.references,
    source: `run ${c.runId}`, params: c.params, chapters: c.chapters, inputs: c.inputs,
    results: c.frozen.results, citations: c.frozen.citations, acceptance: c.frozen.acceptance, evidence: c.frozen.evidence, digest: c.frozen.run.digest, ranAt: c.frozen.run.createdAt,
    resultCard: c.resultCard && getCard(c.resultCard) ? c.resultCard : undefined,
    review: c.review ? { decision: c.review.decision, note: c.review.note, at: c.review.at } : undefined,
    node: { id: nodes.join(', '), url: '', status: 'online', cards: c.inputs.length }, loaded: true, panels: [],
    updatedAt: c.updatedAt,
  };
}
export const casesFor = (u?: Pick<User, 'id' | 'role'>) => cases().filter((c) => canSeeCase(c, u)).map(caseInfo);

/**
 * Reproduce: the frozen TaskSpec with the reader's values in the places the author opened, and the plan that ran.
 * Values the author did not open are refused, so a reproduction is the published method and nothing else.
 */
export function caseTask(c: CaseStudy, body: { params?: Record<string, unknown>; area?: unknown }): { task: TaskSpec; plan: Plan } {
  const task = structuredClone(c.frozen.task);
  task.id = newId('task');
  task.createdAt = new Date().toISOString();
  const steps = structuredClone(c.frozen.plan.steps);
  const open = new Map(c.params.map((p) => [p.key, p]));
  const changed: string[] = [];
  if (body.area !== undefined && body.area !== null) {
    if (!open.has('area')) throw fail(400, 'this case study does not let the study area change');
    const a = AreaValue.safeParse(body.area);
    if (!a.success || (!a.data.bbox && !a.data.place && !a.data.geojson)) throw fail(400, 'the study area needs a box, a place or an outline');
    task.area = { value: a.data, status: 'explicit', source: 'user', blocking: false };
    changed.push(`area = ${a.data.name ?? a.data.place ?? a.data.bbox?.join(',')}`);
  }
  for (const [k, raw] of Object.entries(body.params ?? {})) {
    if (k === 'area') continue;
    const p = open.get(k);
    if (!p) throw fail(400, `"${k}" is not a parameter of this case study`);
    let v: string | number | boolean;
    if (p.type === 'int' || p.type === 'number') {
      v = Number(raw);
      if (!Number.isFinite(v) || (p.type === 'int' && !Number.isInteger(v))) throw fail(400, `${k} must be ${p.type === 'int' ? 'a whole number' : 'a number'}`);
      if ((p.min !== undefined && v < p.min) || (p.max !== undefined && v > p.max)) throw fail(400, `${k} must be between ${p.min ?? '−∞'} and ${p.max ?? '∞'}`);
    } else if (p.type === 'boolean') v = raw === true || raw === 'true';
    else {
      v = String(raw).slice(0, 400);
      if (p.options?.length && !p.options.map(String).includes(v)) throw fail(400, `${k} must be one of ${p.options.join(', ')}`);
    }
    if (v === p.default) continue;
    if (k.startsWith('task.')) {
      task.params = { value: { ...(task.params.value ?? {}), [k.slice(5)]: v }, status: 'explicit', source: 'user', blocking: false };
    } else {
      const [, sid, ...rest] = k.split('.');
      const s = steps.find((x) => x.id === sid);
      if (!s) throw fail(409, `step ${sid} is not in the published plan`);
      s.params[rest.join('.')] = v;
    }
    changed.push(`${k} = ${v}`);
  }
  const plan: Plan = {
    id: `plan_${Date.now().toString(36)}`, taskId: task.id, origin: 'template', attempt: 1, steps,
    assumptions: [`Reproduces case study ${c.id} (run ${c.runId})${changed.length ? `, with ${changed.join('; ')}` : ', as published'}`, ...c.frozen.plan.assumptions],
    ...(c.frozen.plan.groups ? { groups: c.frozen.plan.groups } : {}), ...(c.frozen.plan.fallbacks ? { fallbacks: c.frozen.plan.fallbacks } : {}),
  };
  return { task, plan };
}

/** Approved cases as the knowledge graph reads case studies (the form peers publish theirs in). */
export function publicCases(): PeerCase[] {
  return cases().filter((c) => c.status === 'public' && getCard(c.workflowId)).map((c) => {
    const l = (t: CaseStudy['title']) => ({ en: t.en ?? Object.values(t)[0] ?? '', ...(t['zh-CN'] ? { 'zh-CN': t['zh-CN'] } : {}) });
    const q = l(c.question), f = l(c.findings);
    return {
      id: c.id, concept: c.concept ?? 'indicator.value', goal: c.goal, name: l(c.title),
      summary: { en: `${q.en} ${f.en}`.slice(0, 600), ...(q['zh-CN'] ? { 'zh-CN': `${q['zh-CN']} ${f['zh-CN'] ?? ''}`.slice(0, 600) } : {}) },
      steps: c.chapters.map((ch) => ch.title),
      papers: c.references.map((r) => r.match(/10\.\d{4,9}\/[^\s"<>]+/)?.[0]?.replace(/[.)]+$/, '')).filter((d): d is string => !!d),
      reports: c.references.filter((r) => /^https?:/.test(r) && !/10\.\d{4,9}\//.test(r)).map((r) => ({ title: r, uri: r })),
      data: c.inputs.filter((i) => i.type === 'data').map((i) => i.id),
      operators: [c.workflowId, ...c.inputs.filter((i) => i.type !== 'data').map((i) => i.id)],
      example: q, caveats: l(c.limits),
    };
  });
}
/** Changes whenever the set of approved cases or their text does (the graph's cache key). */
export const casesVersion = () => cases().filter((c) => c.status === 'public').map((c) => `${c.id}:${c.updatedAt}`).join('|');

/** The author withdraws a case: it and its place in the lists go; the method card stays as a plain solution. */
export function removeCase(id: string, u: User) {
  const c = caseById(id);
  if (!c) throw fail(404, 'unknown case study');
  if (c.userId !== u.id && u.role !== 'admin') throw fail(403, 'only the author can withdraw a case study');
  state.cases = cases().filter((x) => x.id !== id);
  const card = getCard(c.workflowId);
  if (card?.extensions) delete (card.extensions as Record<string, unknown>).case;
  const run = state.runs.find((r) => r.id === c.runId);
  if (run) delete run.publishedCase;
  save();
}
