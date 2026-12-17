/** Expert skills as prompt sections, with their goals and operators narrowed to what the platform has now. */
import type { TaskSpec } from '../../shared/schema/index.ts';
import { getCard } from '../store.ts';
import { goalById } from '../planner/taskparse.ts';
import { expertSkill, matchSkills, skillCautions, skillIndex, skillText, type ExpertSkill } from './index.ts';

const known = {
  goal: (id: string) => goalById(id)?.label.en,
  operator: (id: string) => getCard(id)?.discoverable.name.en,
};
const full = (s: ExpertSkill) => skillText(s, known);

/** The goals a task names: its own and those of its criteria. */
const taskGoals = (task: TaskSpec) => [task.goal.value, ...(task.composite?.value?.criteria.map((c) => c.goal) ?? [])].filter((g): g is string => !!g);

/** The fields of a task: those recorded on it, else those its words and goals point to. */
export function skillsOfTask(task: TaskSpec): ExpertSkill[] {
  const had = (task.expertise ?? []).flatMap((id) => expertSkill(id) ?? []);
  if (had.length) return had;
  return matchSkills(`${task.utterance} ${task.interpretation?.canonical ?? ''}`, { goals: taskGoals(task) }).map((m) => m.skill);
}

/** For the task interpreter: every field in one line, and the skills the message's words point to in full. */
export function interpreterSkills(utterance: string, context = ''): string {
  // The message decides; the conversation only helps when the message alone says nothing ("and for Asia?").
  let found = matchSkills(utterance);
  if (!found.length && context) found = matchSkills(context, { max: 1 });
  return [
    '## Fields of GIS application (expert skills). Name the one the task belongs to in "field", or "none".',
    'Administrative geography rule: a study area of China includes mainland China, Hong Kong, Macao and Taiwan. Use the gazetteer group iso:CHN,TWN,HKG,MAC (countries CHN, HKG, MAC, TWN) for ADM and boundary data; never omit or exclude the four parts.',
    skillIndex(),
    found.length
      ? `## Expert skills the message's words point to. Read the request as a specialist of this field would: its vague words, its defaults, what to assume and what to ask. Use only goal ids from the catalogue.\n\n${found.map((m) => full(m.skill)).join('\n\n')}`
      : '',
  ].filter(Boolean).join('\n\n');
}

/** For the planner: how a specialist of the task's field does the work, and what must not be claimed. */
export function plannerSkills(task: TaskSpec): string {
  const s = skillsOfTask(task);
  return s.length ? `Expert skills for this task's field (follow the method and defaults where the catalogue allows; put the cautions that apply into the plan's assumptions):\n\n${s.map(full).join('\n\n')}\n\n` : '';
}

/** For chat answers: the field's knowledge, so an answer explains as a specialist would and stays inside what exists. */
export function answerSkills(utterance: string): string {
  const found = matchSkills(utterance, { max: 1 });
  return found.length ? `## Expert skill for the field of this question (use its reading, methods and cautions; do not promise data it says the platform lacks)\n\n${full(found[0].skill)}` : '';
}

/** For failure diagnosis: the defaults and cautions of the task's field. */
export function diagnosisSkills(task: TaskSpec): string {
  const s = skillsOfTask(task);
  return s.length ? `Expert knowledge of the task's field (corrections should respect it):\n${s.map(skillCautions).join('\n')}` : '';
}

/** The fields to record on a task: the model's choice when it names a known field, else the words' and goals'. */
export function expertiseFor(task: TaskSpec, named?: string | null): string[] {
  if (named && expertSkill(named)) return [named];
  if (task.expertise?.length) return task.expertise.filter((id) => expertSkill(id));
  return matchSkills(`${task.utterance} ${task.interpretation?.canonical ?? ''}`, { goals: taskGoals(task) }).map((m) => m.skill.id);
}
