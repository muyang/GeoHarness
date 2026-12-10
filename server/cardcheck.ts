import { GeoCard, descriptionLevel } from '../shared/schema/index.ts';
import { getConcept } from './store.ts';

export interface CardCheck {
  severity: 'pass' | 'warning' | 'error';
  code: string;
  params?: Record<string, string>;
  message: string;
}

/** Contract checks for a card being registered (before sandbox pre-release). */
export function checkCard(input: unknown): { card: GeoCard | null; level: number; checks: CardCheck[] } {
  const parsed = GeoCard.safeParse(input);
  if (!parsed.success) {
    return {
      card: null,
      level: 0,
      checks: parsed.error.issues.map((i) => ({ severity: 'error', code: 'SCHEMA', params: { path: i.path.join('.') }, message: `${i.path.join('.')}: ${i.message}` })),
    };
  }
  const card = parsed.data;
  const checks: CardCheck[] = [{ severity: 'pass', code: 'SCHEMA_OK', message: 'Matches the GeoCard schema' }];
  const inv = card.invocable;
  if (inv) {
    if (inv.binding.protocol === 'geomcp' && !/^geomcp:\/\/[^/]+\/.+/.test(inv.binding.uri)) checks.push({ severity: 'error', code: 'BINDING_URI', message: 'GeoMCP binding must look like geomcp://<node>/<tool>' });
    else checks.push({ severity: 'pass', code: 'BINDING_OK', message: 'Binding is well-formed' });
    const ports = [...inv.inputs, ...inv.outputs];
    for (const p of ports) {
      const sem = p.semantic ?? p.inherit?.semantic;
      if (!sem) checks.push({ severity: 'warning', code: 'NO_SEMANTIC', params: { port: p.name }, message: `Port "${p.name}" has no semantic concept; automatic orchestration cannot use it` });
      else if (p.semantic && p.semantic !== '*' && !getConcept(p.semantic)) checks.push({ severity: 'warning', code: 'UNKNOWN_CONCEPT', params: { port: p.name, concept: p.semantic }, message: `Concept "${p.semantic}" is not in GeoKG yet; it will be proposed for review` });
      if ((p.kind === 'raster' || p.kind === 'vector' || p.kind === 'graph') && !p.crs && !p.inherit?.crs) checks.push({ severity: 'warning', code: 'NO_CRS', params: { port: p.name }, message: `Port "${p.name}" does not declare a CRS ("any" if it accepts every CRS)` });
    }
    for (const prm of inv.params) {
      if ((prm.type === 'int' || prm.type === 'number') && !prm.unit) checks.push({ severity: 'warning', code: 'IMPLICIT_UNIT', params: { param: prm.name }, message: `Parameter "${prm.name}" has an implicit unit` });
    }
  }
  if (inv && !card.composable) checks.push({ severity: 'warning', code: 'NO_OUTPUT_SEMANTICS', message: 'Output semantics not declared: required for automatic orchestration' });
  if (!card.discoverable.license) checks.push({ severity: 'error', code: 'NO_LICENSE', message: 'No license declared for the resource or the data it bundles' });
  const langs = Object.keys(card.discoverable.name);
  if (langs.length < 2) checks.push({ severity: 'warning', code: 'ONE_LANGUAGE', params: { langs: langs.join(',') }, message: 'Name in one language only; cross-lingual search will rely on GeoKG' });
  return { card, level: descriptionLevel(card), checks };
}
