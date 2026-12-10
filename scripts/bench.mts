/**
 * Complex-task benchmark against a running GeoHarness API.
 *
 *   GH_BENCH_URL=http://127.0.0.1:8787 GH_BENCH_USER=… GH_BENCH_PASSWORD=… npx tsx scripts/bench.mts [--run] [case-id …]
 *
 * Reports the four rates separately (a blended score would hide where the system fails):
 *   discovery      the task was understood and the expected cards were found
 *   composability  every plan validated
 *   execution      every run succeeded            (--run)
 *   acceptance     every automatic acceptance check passed (--run)
 * Writes data/bench/<timestamp>.json.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';

const BASE = (process.env.GH_BENCH_URL ?? 'http://127.0.0.1:8787').replace(/\/$/, '');
const args = process.argv.slice(2);
const RUN = args.includes('--run');
const only = args.filter((a) => !a.startsWith('--'));
const suite = JSON.parse(readFileSync(new URL('../bench/complex-tasks.json', import.meta.url), 'utf8')) as { cases: Case[] };
interface Case { id: string; ask: string; then?: string; lang: string; sweep?: { vary: string; values: (string | number)[] }; expect: { goal?: string; cards?: string[]; parts?: number; followUp?: boolean; /** Expected honest refusal: the plan must report this concept as not found, not invent a chain. */ gap?: string; /** Plan v2: a loop over at least this many values; a fallback kept ready. */ loop?: number; fallback?: boolean } }

let cookie = '';
let project = '';
async function api<T = any>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(`${BASE}/api${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', cookie, 'x-gh-project': project }, body: body === undefined ? undefined : JSON.stringify(body) });
  const set = r.headers.get('set-cookie');
  if (set) cookie = set.split(';')[0];
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(`${path}: ${r.status} ${data.error ?? ''}`);
  return data as T;
}
async function waitJob(id: string) {
  for (;;) {
    await new Promise((r) => setTimeout(r, 1500));
    const j = await api<{ job: { status: string; items: { runId?: string; status?: string }[] } }>(`/jobs/${id}`);
    if (j.job.status !== 'running' && j.job.status !== 'queued') return j.job;
  }
}

const user = process.env.GH_BENCH_USER, password = process.env.GH_BENCH_PASSWORD;
if (!user || !password) { console.error('set GH_BENCH_USER and GH_BENCH_PASSWORD (an editor of some project)'); process.exit(2); }
await api('/auth/login', { name: user, password });
project = (await api<{ projects: { id: string }[] }>('/auth/me')).projects?.[0]?.id ?? '';

type Row = { id: string; discovery: boolean; composability: boolean; execution?: boolean; acceptance?: boolean; ms: number; note: string; plans: string[][] };
const rows: Row[] = [];
for (const c of suite.cases.filter((x) => !only.length || only.includes(x.id))) {
  const t0 = Date.now();
  const row: Row = { id: c.id, discovery: false, composability: false, ms: 0, note: '', plans: [] };
  try {
    let r = await api<{ task: any; parts?: any[]; followUp?: boolean }>('/tasks/parse', { utterance: c.ask, lang: c.lang });
    let tasks = r.parts ?? [r.task];
    let plans = await Promise.all(tasks.map((t) => api<{ status: string; plan: any; report: any; gaps?: { semantic: string }[] }>('/plan', { task: t })));
    if (c.then) {
      const f = await api<{ task: any; followUp?: boolean }>('/tasks/parse', { utterance: c.then, lang: c.lang, prev: tasks[0] });
      if (c.expect.followUp && !f.followUp) row.note += 'follow-up not recognised; ';
      tasks = [f.task];
      plans = [await api('/plan', { task: f.task })];
    }
    row.plans = plans.map((p) => p.plan?.steps.map((s: any) => s.cardId.replace(/^gc:/, '')) ?? []);
    // A read in a loop (card:x@each) counts as one read per value of the loop: card:x@2000, card:x@2005 …
    const used = plans.flatMap((p) => p.plan?.steps.flatMap((s: any) => {
      const g = p.plan.groups?.find((x: any) => x.steps.includes(s.id));
      return [s.cardId, ...Object.values(s.inputs as Record<string, string>).flatMap((r) => (r.endsWith('@each') && g ? g.values.map((v: unknown) => r.replace(/@each$/, `@${v}`)) : [r]))];
    }) ?? []).join(' ');
    if (c.expect.loop && !plans.some((p) => p.plan?.groups?.some((g: any) => g.values.length >= c.expect.loop!))) row.note += `no loop of ${c.expect.loop}+ values; `;
    if (c.expect.fallback && !plans.some((p) => p.plan?.fallbacks?.length)) row.note += 'no fallback; ';
    const goalOk = !c.expect.goal || tasks.some((t) => t.goal.value === c.expect.goal);
    const cardsOk = (c.expect.cards ?? []).every((x) => used.includes(x));
    const partsOk = (!c.expect.parts || tasks.length === c.expect.parts) && !/no loop|no fallback/.test(row.note);
    row.discovery = goalOk && cardsOk && partsOk;
    if (!goalOk) row.note += `goal ${tasks.map((t) => t.goal.value).join('/')}; `;
    if (!cardsOk) row.note += `missing ${(c.expect.cards ?? []).filter((x) => !used.includes(x)).join(', ')}; `;
    if (!partsOk) row.note += `${tasks.length} parts; `;
    if (c.expect.gap) {
      // A correct refusal: no valid plan, and the missing concept reported as not found among known resources.
      row.composability = plans.every((p) => !p.report?.ok) && plans.some((p) => p.gaps?.some((g) => g.semantic === c.expect.gap));
      if (!row.composability) row.note += `expected gap ${c.expect.gap}; got ${plans.map((p) => p.status).join(',')}; `;
      row.ms = Date.now() - t0;
      rows.push(row);
      console.log(`${row.discovery ? '✓' : '✗'} ${row.composability ? '✓' : '✗'} · ·  ${c.id.padEnd(16)} ${(row.ms / 1000).toFixed(1).padStart(6)}s  (refusal) ${row.note}`);
      continue;
    }
    row.composability = plans.every((p) => p.report?.ok);
    if (!row.composability) row.note += plans.flatMap((p) => p.report?.issues?.filter((i: any) => i.severity === 'error').map((i: any) => i.code) ?? [p.status]).join(',') + '; ';
    if (RUN && row.composability) {
      const job = c.sweep
        ? (await api<{ job: { id: string } }>('/runs/sweep', { plan: plans[0].plan, task: tasks[0], ...c.sweep })).job
        : (await api<{ job: { id: string } }>('/runs/batch', { items: tasks.map((t, i) => ({ label: t.utterance, plan: plans[i].plan, task: t })) })).job;
      const done = await waitJob(job.id);
      const runs = await Promise.all(done.items.filter((i) => i.runId).map((i) => api<{ run: any }>(`/runs/${i.runId}`).then((x) => x.run)));
      row.execution = runs.length > 0 && runs.every((x) => x.status === 'succeeded');
      row.acceptance = row.execution && runs.every((x) => Object.values(x.acceptance ?? {}).every(Boolean));
      if (!row.execution) row.note += runs.map((x) => x.evidence.find((e: any) => e.status === 'failed')?.error?.slice(0, 120)).filter(Boolean).join(' | ');
    }
  } catch (e) { row.note += (e as Error).message.slice(0, 200); }
  row.ms = Date.now() - t0;
  rows.push(row);
  const mark = (v?: boolean) => (v === undefined ? '·' : v ? '✓' : '✗');
  console.log(`${mark(row.discovery)} ${mark(row.composability)} ${mark(row.execution)} ${mark(row.acceptance)}  ${c.id.padEnd(16)} ${(row.ms / 1000).toFixed(1).padStart(6)}s  ${row.note}`);
}
const rate = (k: keyof Row) => { const xs = rows.filter((r) => r[k] !== undefined); return xs.length ? `${xs.filter((r) => r[k]).length}/${xs.length}` : '—'; };
const summary = { at: new Date().toISOString(), base: BASE, run: RUN, discovery: rate('discovery'), composability: rate('composability'), execution: rate('execution'), acceptance: rate('acceptance') };
console.log(`\ndiscovery ${summary.discovery} · composability ${summary.composability} · execution ${summary.execution} · acceptance ${summary.acceptance}`);
mkdirSync(new URL('../data/bench/', import.meta.url), { recursive: true });
writeFileSync(new URL(`../data/bench/${summary.at.replace(/[:.]/g, '-')}.json`, import.meta.url), JSON.stringify({ summary, rows }, null, 2));
