/**
 * Expert skills: what a specialist of one field of GIS application knows about reading a request and doing the work.
 * One Markdown file per field in `server/expert/skills/` (front matter: names, the words that signal the field, the
 * goals and operators of the platform the field uses; body: how an expert reads requests, the method, defaults,
 * cautions, when to ask). The field of a message is chosen here by its words (and by the model, which is shown the
 * list); the skill's text then goes to the task interpreter, the planner, chat answers and failure diagnosis.
 *
 * To add a field or change one, edit the files: they are read when the server starts.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface ExpertSkill {
  id: string;
  name: { en: string; 'zh-CN': string };
  keywords: string[];
  keywordsZh: string[];
  /** Goal ids of the platform this field uses (only those that exist now are shown to the model). */
  goals: string[];
  /** Operator card ids this field's methods use. */
  operators: string[];
  /** The Markdown body. */
  body: string;
}

const DIR = join(dirname(fileURLToPath(import.meta.url)), 'skills');
const list = (s: string | undefined) => (s ?? '').split(',').map((x) => x.trim()).filter(Boolean);

export function parseSkill(text: string): ExpertSkill {
  const m = text.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/);
  if (!m) throw new Error('an expert skill needs front matter between --- lines');
  const meta: Record<string, string> = {};
  for (const line of m[1].split('\n')) { const i = line.indexOf(':'); if (i > 0) meta[line.slice(0, i).trim()] = line.slice(i + 1).trim(); }
  if (!meta.id || !meta.name) throw new Error('an expert skill needs an id and a name');
  return {
    id: meta.id, name: { en: meta.name, 'zh-CN': meta.name_zh || meta.name },
    keywords: list(meta.keywords).map((k) => k.toLowerCase()), keywordsZh: list(meta.keywords_zh),
    goals: list(meta.goals), operators: list(meta.operators), body: m[2].trim(),
  };
}

let cache: ExpertSkill[] | null = null;
export function expertSkills(): ExpertSkill[] {
  cache ??= readdirSync(DIR).filter((f) => f.endsWith('.md')).sort().map((f) => parseSkill(readFileSync(join(DIR, f), 'utf8')));
  return cache;
}
export const expertSkill = (id: string) => expertSkills().find((s) => s.id === id);

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const patterns = new Map<string, RegExp>();
/** An English keyword as a whole word or phrase, with a plural allowed. */
const word = (k: string) => {
  let r = patterns.get(k);
  if (!r) patterns.set(k, r = new RegExp(`(?<![a-z0-9])${esc(k).replace(/\\ /g, '[\\s-]+').replace(/ /g, '[\\s-]+')}(?:e?s)?(?![a-z0-9])`, 'i'));
  return r;
};

export interface SkillMatch { skill: ExpertSkill; score: number; hits: string[] }

/**
 * The fields a text belongs to, best first. A phrase counts more than a single word (it is more specific); a goal
 * the task already has counts when no other field uses it. At most two fields: a second one only when it is nearly as
 * strong as the first.
 */
export function matchSkills(text: string, opts: { goals?: string[]; max?: number } = {}): SkillMatch[] {
  const t = text.toLowerCase();
  const all = expertSkills();
  const out: SkillMatch[] = [];
  for (const skill of all) {
    const hits: string[] = [];
    let score = 0;
    for (const k of skill.keywords) if (word(k).test(t)) { hits.push(k); score += k.includes(' ') || k.includes('-') ? 2 : 1; }
    for (const k of skill.keywordsZh) if (text.includes(k)) { hits.push(k); score += k.length >= 4 ? 2 : 1; }
    for (const g of opts.goals ?? []) {
      if (!skill.goals.includes(g) || g.startsWith('composite.')) continue;
      const users = all.filter((s) => s.goals.includes(g)).length;
      // A goal only this field uses names the field by itself; one shared with another field only adds to words.
      if (users === 1) { hits.push(g); score += 1.5; } else if (users === 2 && score > 0) { hits.push(g); score += 0.75; }
    }
    if (score > 0) out.push({ skill, score, hits });
  }
  out.sort((a, b) => b.score - a.score || a.skill.id.localeCompare(b.skill.id));
  const top = out[0]?.score ?? 0;
  return out.filter((m, i) => i === 0 || m.score >= Math.max(2, top * 0.6)).slice(0, opts.max ?? 2);
}

/** One line per field: what the model is shown so it can name the field of a message itself. */
export function skillIndex(): string {
  return expertSkills().map((s) => `${s.id}: ${s.name.en} / ${s.name['zh-CN']}`).join('\n');
}

/**
 * A skill as prompt text. `known` narrows the goals and operators to those the platform has now, with their names,
 * so the model is never pointed at something that does not exist here.
 */
export function skillText(s: ExpertSkill, known: { goal?: (id: string) => string | undefined; operator?: (id: string) => string | undefined } = {}): string {
  const goals = known.goal ? s.goals.flatMap((g) => { const n = known.goal!(g); return n ? [`${g} (${n})`] : []; }) : [];
  const ops = known.operator ? s.operators.flatMap((o) => { const n = known.operator!(o); return n ? [`${o} (${n})`] : []; }) : [];
  return [
    `### Expert skill: ${s.name.en} / ${s.name['zh-CN']} [${s.id}]`,
    s.body,
    goals.length ? `## Goals of this field the platform has now\n${goals.join('; ')}` : '',
    ops.length ? `## Operators this field's methods use\n${ops.join('; ')}` : '',
  ].filter(Boolean).join('\n\n');
}

/** Only the parts of a skill that matter once something has gone wrong: its defaults and cautions. */
export function skillCautions(s: ExpertSkill): string {
  const part = (h: string) => s.body.match(new RegExp(`## ${h}\\n([\\s\\S]*?)(?=\\n## |$)`))?.[1].trim() ?? '';
  return [`Field: ${s.name.en}`, part('Defaults'), part('Cautions')].filter(Boolean).join('\n');
}
