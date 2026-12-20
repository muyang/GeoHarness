/** Export the zod specs as JSON Schema (draft 2020-12) so non-TypeScript nodes and SDKs can validate the same contracts. */
import { writeFileSync, mkdirSync } from 'node:fs';
import { z } from 'zod';
import * as S from '../shared/schema/index.ts';

const out = new URL('../schemas/', import.meta.url);
mkdirSync(out, { recursive: true });
const roots = { GeoCard: S.GeoCard, TaskSpec: S.TaskSpec, Plan: S.Plan, ValidationReport: S.ValidationReport, LiveState: S.LiveState, GeoNode: S.GeoNode, Run: S.Run, Metrics: S.Metrics, KgConcept: S.KgConcept };
for (const [name, schema] of Object.entries(roots)) {
  const json = z.toJSONSchema(schema, { target: 'draft-2020-12', io: 'input', unrepresentable: 'any' });
  (json as Record<string, unknown>).$id = `https://geoharness.dev/schemas/${name}.schema.json`;
  writeFileSync(new URL(`${name}.schema.json`, out), JSON.stringify(json, null, 2) + '\n');
  console.log(`schemas/${name}.schema.json`);
}
