/**
 * Serialise the server's seed (cards, concepts, nodes, study area) to JSON.
 *
 * Why: the Rust port must ship the *same* catalogue the TypeScript server
 * serves. Re-typing 400 lines of card definitions would drift on the first
 * edit, so the seed keeps one definition (server/seed.ts) and the Rust side
 * loads this dump. Regenerate after changing the seed:
 *
 *     npx tsx scripts/dump-seed.ts
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { CARDS, CONCEPTS, GEO, NODES, STUDY_AREA } from '../server/seed.ts';
import { GOALS } from '../server/planner/taskparse.ts';
import { RESOURCES } from '../server/resources.ts';
import { expertSkills } from '../server/expert/index.ts';

const out = new URL('../rust/crates/gh-store/seed/seed.json', import.meta.url).pathname;
const payload = {
  studyArea: STUDY_AREA,
  cards: CARDS,
  concepts: CONCEPTS,
  nodes: NODES,
  geo: GEO,
  // The static goal templates: the Rust port computes the open ones from the
  // catalogue, but these labels are prose and belong to one definition.
  goals: Object.entries(GOALS).map(([id, g]) => ({
    id,
    label: g.label,
    indicator: !!g.indicator,
    composite: id.startsWith('composite.'),
    semantic: g.outputs[0]?.semantic ?? null,
    timeBlocking: !!g.timeBlocking,
    needsPeriod: !!g.needsPeriod,
    countryLevel: !!g.countryLevel,
    method: !!g.method,
    imagery: !!g.imagery,
    raster: !!g.raster,
    vector: !!g.vector,
    // The matchers are regexes: dump their source and flags so the Rust side
    // compiles the same patterns instead of translating them by hand.
    match: g.match.map((r) => ({ source: r.source, flags: r.flags })),
    outputs: g.outputs,
    acceptance: g.acceptance,
  })),
  // The resource directory and the expert skills are prose tables too: one
  // definition in TypeScript, dumped for the Rust port to serve unchanged.
  resources: RESOURCES,
  expertSkills: expertSkills(),
};
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(payload));
const kb = (JSON.stringify(payload).length / 1024).toFixed(1);
console.log(`seed: ${CARDS.length} cards, ${CONCEPTS.length} concepts, ${NODES.length} nodes, ${payload.goals.length} goals, ${payload.resources.length} resources, ${payload.expertSkills.length} expert skills -> ${out} (${kb} KB)`);
