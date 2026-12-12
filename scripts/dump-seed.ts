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

const out = new URL('../rust/crates/gh-store/seed/seed.json', import.meta.url).pathname;
const payload = {
  studyArea: STUDY_AREA,
  cards: CARDS,
  concepts: CONCEPTS,
  nodes: NODES,
  geo: GEO,
};
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify(payload));
const kb = (JSON.stringify(payload).length / 1024).toFixed(1);
console.log(`seed: ${CARDS.length} cards, ${CONCEPTS.length} concepts, ${NODES.length} nodes -> ${out} (${kb} KB)`);
