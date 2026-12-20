import { cardIdOf, cardRef, parsePeriod, toCardRef, type RefPeriod } from '../../shared/ref.ts';
import type { DataKind, GeoCard, Plan, PlanFallback, PlanGroup, PlanStep, Port, TaskSpec, ValidationReport } from '../../shared/schema/index.ts';
import { RULE_CARDS, semanticRelation, stepDeps, validatePlan, type ValidationContext } from '../../shared/validator/contract.ts';
import { visibleCards, newId } from '../store.ts';

interface Want {
  semantic: string;
  kind?: DataKind;
  geometry?: string;
  valueKind?: string;
}

// Workflow cards declare inputs and outputs too (they run as one step), but they are saved solutions, not data or
// operators the planner composes: one without inputs is not a data source.
const isData = (c: GeoCard) => !!c.invocable && c.type !== 'workflow' && c.invocable.binding.protocol !== 'catalog' && c.invocable.inputs.length === 0;
const isOperator = (c: GeoCard) => !!c.invocable && c.type !== 'workflow' && c.invocable.binding.protocol !== 'catalog' && c.invocable.inputs.length > 0 && !!c.composable;

function portSatisfies(p: Port, want: Want, ctx: ValidationContext): boolean {
  if (!p.semantic || p.semantic === '*') return false;
  if (!['same', 'narrower'].includes(semanticRelation(p.semantic, want.semantic, ctx))) return false;
  if (want.kind && p.kind !== want.kind) return false;
  if (want.geometry && want.geometry !== 'any' && p.geometry && p.geometry !== 'any' && p.geometry !== want.geometry) return false;
  if (want.valueKind && p.valueKind && p.valueKind !== want.valueKind) return false;
  return true;
}

/**
 * Which data cards may serve a task, and how well: data that misses the task area is never used; data that contains
 * it wins, the more local the better; open data before data that needs an account; cards the user pinned first, then the assets selected for the session.
 */
export function sourceRanking(task: TaskSpec, ctx?: Pick<ValidationContext, 'getState'>) {
  const pinned = Object.values(task.data.value ?? {});
  // Assets the user selected for the session come right after explicit pins: chosen, but not for a given input.
  const chosen = new Set(task.assets ?? []);
  // An uploaded file is used only where the user chose it (a session asset or a pinned input), never for others' tasks.
  const uploaded = (c: GeoCard) => c.invocable?.binding.uri.startsWith('upload:') ?? false;
  const cards = visibleCards().filter((c) => (c.status === 'public' || c.source === 'local') && (!uploaded(c) || chosen.has(c.id) || pinned.includes(c.id)));
  // Coverage: data that misses the task area is never used; data that contains it wins, the more local the better.
  const area = task.area.value?.bbox;
  const fit = (c: GeoCard): number => {
    const b = c.discoverable.coverage.bbox;
    if (!area || !b || !isData(c)) return 0;
    const [w, s, e, n] = area;
    if (b[2] < w || b[0] > e || b[3] < s || b[1] > n) return -Infinity;
    // A service that refuses requests this large cannot provide it, however well it covers the area.
    if (c.invocable?.maxAreaDeg2 && (e - w) * (n - s) > c.invocable.maxAreaDeg2) return -Infinity;
    const contains = b[0] <= w + 1e-6 && b[1] <= s + 1e-6 && b[2] >= e - 1e-6 && b[3] >= n - 1e-6;
    const deg2 = Math.max((b[2] - b[0]) * (b[3] - b[1]), 1e-6);
    // A source that only takes small requests (a live OpenStreetMap query) is the detailed one: when the area fits,
    // it beats a generalised layer of the whole world (Nairobi's roads from OSM, not Natural Earth 1:10m).
    const detailed = c.invocable?.maxAreaDeg2 ? 1 : 0;
    return (contains ? 5 + Math.max(0, Math.min(6, 3 - Math.log10(deg2))) * 0.5 + detailed : 1) + early(c);
  };
  // A record that starts after the period asked for cannot hold it (Sentinel-2 for 2005): a source that reaches back
  // that far (Landsat) goes first. Not a refusal: where it is the only source, the plan still says what it used.
  const asked = task.time.value as { start?: string; end?: string } | null | undefined;
  const early = (c: GeoCard): number => {
    const from = c.discoverable.coverage.temporal?.start;
    return asked?.end && from && asked.end.slice(0, 10) < from.slice(0, 10) ? -4 : 0;
  };
  // Cards that need access granted (e.g. OGE, which runs only with an account) come after open ones covering the same area.
  const open = (c: GeoCard) => (c.invocable?.auth && c.invocable.auth !== 'public' ? -3 : 0);
  // Zones of a size that suits the area, when any admin level would do: districts for a city, provinces for a
  // country, countries for a continent (a narrower request, e.g. "by county", only matches its own level anyway).
  const deg2 = area ? (area[2] - area[0]) * (area[3] - area[1]) : 0;
  const best = deg2 <= 2 ? [2, 3, 1] : deg2 <= 60 ? [2, 1, 3] : deg2 <= 1500 ? [1, 2, 0] : [0, 1];
  const level = (c: GeoCard) => {
    const m = c.invocable?.outputs[0]?.semantic?.match(/^admin\.boundary\.l(\d)$/);
    if (!m || !area || !isData(c)) return 0;
    const i = best.indexOf(Number(m[1]));
    return i < 0 ? 0 : 1.2 - i * 0.4;
  };
  // A source whose node does not answer now comes after every source that does (a plan with it could not run);
  // what the user pinned stays, and the check says why it cannot run.
  const up = (c: GeoCard) => (ctx?.getState?.(c.id)?.availability === 'offline' ? -40 : 0);
  // A selected asset is preferred only where it can answer: data that covers part of the area does not displace data that covers it all.
  const score = (c: GeoCard) => (pinned.includes(c.id) ? 100 : 0) + (chosen.has(c.id) && (!isData(c) || fit(c) === 0 || fit(c) >= 5) ? 50 : 0) + level(c) + (c.evaluation.platformScore ?? 3) + (c.source === 'public' ? 0.5 : 0) + fit(c) + open(c) + up(c);
  return { cards, fit, open, score };
}

const nodeOf = (c: GeoCard) => c.invocable?.binding.uri.match(/^[a-z]+:\/\/([^/]+)/)?.[1] ?? '';

/**
 * Another source for a step: each data card it reads (not zones: other inputs are joined to them) swapped for an
 * open card with the same meaning and kind that covers the area. Used for planned fallbacks and, at run time, to
 * replan a step whose source failed (`avoid`: cards that must not be used again).
 */
export function alternativeStep(step: PlanStep, task: TaskSpec, ctx: ValidationContext, opts: { avoid?: Set<string>; otherNode?: boolean } = {}):
  { inputs: Record<string, string>; swaps: { port: string; from: GeoCard; to: GeoCard }[] } | null {
  const { cards, fit, open, score } = sourceRanking(task, ctx);
  const swaps: { port: string; from: GeoCard; to: GeoCard }[] = [];
  for (const [k, r] of Object.entries(step.inputs)) {
    const c = cardRef(r);
    const card = c && !c.period ? ctx.getCard(c.id) : undefined;
    const sem = card?.invocable?.outputs[0]?.semantic;
    if (!card || !sem || sem.startsWith('admin.boundary') || !isData(card)) continue;
    const alt = cards.filter((x) => x.id !== card.id && !opts.avoid?.has(x.id) && isData(x) && x.invocable!.outputs[0].semantic === sem && x.invocable!.outputs[0].kind === card.invocable!.outputs[0].kind
      && fit(x) > -Infinity && open(x) === 0 && (!opts.otherNode || nodeOf(x) !== nodeOf(card)))
      // Another node first: a failed source often means its node is down.
      .sort((a, b) => Number(nodeOf(b) !== nodeOf(card)) - Number(nodeOf(a) !== nodeOf(card)) || score(b) - score(a))[0];
    if (alt) swaps.push({ port: k, from: card, to: alt });
  }
  return swaps.length ? { inputs: { ...step.inputs, ...Object.fromEntries(swaps.map((x) => [x.port, toCardRef(x.to.id)])) }, swaps } : null;
}

/**
 * Deterministic planner: backward chaining from required outputs over GeoCard contracts.
 * It only composes cards whose contracts fit, so its plans are explainable step by step.
 */
export function templatePlan(task: TaskSpec, ctx: ValidationContext, opts: { fallbacks?: boolean } = {}): { plan: Plan; notes: string[] } {
  const steps: PlanStep[] = [];
  const notes: string[] = [];
  const deferred: { stepId: string; port: Port }[] = [];
  /** Loops over periods (a change, a trend), and which loop each body step is in. */
  const groups: PlanGroup[] = [];
  const loopOf = new Map<string, string>();
  const { cards, fit, open, score } = sourceRanking(task, ctx);
  let n = 0;

  // The search is exponential in the number of operators that pass their input's meaning through (OGE adds ~100):
  // remember what could not be produced from a given depth, and stop after a fixed number of attempts.
  const failed = new Map<string, number>();
  /**
   * While planning a change between periods: the data for the changing quantity must state, and cover, both periods.
   * Data without stated periods (boundaries, networks) is unaffected.
   */
  let change: { semantic: string; periods: RefPeriod[] } | null = null;
  const periodsOk = (c: GeoCard): boolean => {
    if (!change) return true;
    const have = c.discoverable.coverage.temporal;
    const sem = c.invocable?.outputs[0]?.semantic;
    const isQuantity = !!sem && ['same', 'narrower'].includes(semanticRelation(sem, change.semantic, ctx));
    if (!have?.start || !have?.end) return !isQuantity;
    return change.periods.every((p) => p === 'latest' || (p.end >= have.start! && p.start <= have.end!));
  };
  /** Take back what an attempt added: its steps, the inputs it left for later, and the loops it opened. */
  const undo = (to: { steps: number; deferred: number; groups: number }) => {
    for (const st of steps.splice(to.steps)) loopOf.delete(st.id);
    deferred.splice(to.deferred);
    groups.splice(to.groups);
  };
  /** The two inputs of a card that compares a quantity before and after (`extensions.pair`), when it names its quantity. */
  const pairOf = (c: GeoCard): { before: string; after: string; quantity: string } | null => {
    const x = (c.extensions as Record<string, Record<string, unknown>> | undefined)?.pair;
    return x && typeof x.before === 'string' && typeof x.after === 'string' && typeof x.quantity === 'string' ? { before: x.before, after: x.after, quantity: x.quantity } : null;
  };
  /** A card that also takes the same image at another season (`extensions.seasons`): which input, and how many months away. */
  const seasonsOf = (c: GeoCard): { input: string; of: string; months: number } | null => {
    const x = (c.extensions as Record<string, Record<string, unknown>> | undefined)?.seasons;
    return x && typeof x.input === 'string' && typeof x.of === 'string' && typeof x.months === 'number' ? { input: x.input, of: x.of, months: x.months } : null;
  };
  /**
   * The same data card at the task's period moved by some months, when the task's period is a season (six months at
   * most) and the data holds the other one. A whole year has no other season.
   */
  function otherSeason(ref: string | undefined, months: number): string | null {
    const cr = ref ? cardRef(ref) : null;
    const have = cr && !cr.period ? ctx.getCard(cr.id)?.discoverable.coverage.temporal : undefined;
    const p = task.time.value;
    if (!cr || !have?.start || !p?.start || !p?.end) return null;
    if (Date.parse(p.end) - Date.parse(p.start) > 186 * 86_400_000) return null;
    const move = (iso: string, end: boolean) => {
      const d = new Date(`${iso.slice(0, 10)}T00:00:00Z`);
      const y = d.getUTCFullYear(), mo = d.getUTCMonth() + months;
      const last = (yy: number, mm: number) => new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate();
      const monthEnd = end && d.getUTCDate() === last(y, d.getUTCMonth());
      return new Date(Date.UTC(y, mo, monthEnd ? last(y, mo) : Math.min(d.getUTCDate(), last(y, mo)))).toISOString().slice(0, 10);
    };
    const start = move(p.start, false), end = move(p.end, true);
    if (start < have.start || (have.end && end > have.end) || Date.parse(end) > Date.now()) return null;
    return toCardRef(cr.id, `${start}/${end}`);
  }
  /** The two periods a before/after task compares, as period texts. */
  const pairPeriods = (): [string, string] | null => {
    const b = task.params.value?.before, a = task.params.value?.after;
    return typeof b === 'string' && typeof a === 'string' && parsePeriod(b) && parsePeriod(a) ? [b, a] : null;
  };
  function pairRefs(c: GeoCard, pair: { before: string; after: string; quantity: string }, self: string, exclude: Set<string>): [string, string] | null {
    const periods = pairPeriods();
    const port = c.invocable!.inputs.find((p) => p.name === pair.before);
    if (!periods || !port) return null;
    const sr = seriesOf({ semantic: pair.quantity, kind: port.kind, valueKind: port.valueKind }, periods[0], periods[1], () => periods, new Set([...exclude, self]));
    if (!sr) return null;
    return sr.kind === 'cards' ? [sr.refs[0], sr.refs[1]] : [`step:${sr.step}.${sr.port}[0]`, `step:${sr.step}.${sr.port}[-1]`];
  }
  /** Results a data card supplies as is (e.g. GDP per country): the map and note steps read them. */
  const direct: string[] = [];
  let budget = 4000;
  function produce(want: Want, depth: number, exclude: Set<string>): string | null {
    if (want.semantic === 'area.of_interest' && task.area.value) return 'task:area';
    const wk = `${want.semantic}|${want.kind ?? ''}|${want.geometry ?? ''}|${want.valueKind ?? ''}`;
    if ((failed.get(wk) ?? Infinity) <= depth) return null;
    const ref = produceUncached(want, depth, exclude);
    if (!ref) failed.set(wk, Math.min(depth, failed.get(wk) ?? Infinity));
    return ref;
  }
  function produceUncached(want: Want, depth: number, exclude: Set<string>): string | null {
    // 1. An existing step already makes it.
    for (const s of steps) {
      const c = ctx.getCard(s.cardId);
      const out = c?.invocable?.outputs.find((o) => portSatisfies(o, want, ctx));
      if (out && !exclude.has(s.id)) return `step:${s.id}.${out.name}`;
    }
    // 2. A data card provides it directly. A map or a report is made from this task's result by a step, never taken
    // from data: a result someone published must not stand in for it.
    const made = /^(cartography|report)\./.test(want.semantic);
    const data = made ? [] : cards.filter((c) => isData(c) && portSatisfies(c.invocable!.outputs[0], want, ctx) && fit(c) > -Infinity && periodsOk(c)).sort((a, b) => score(b) - score(a));
    if (data.length) return `card:${data[0].id}`;
    if (depth > 4) return null;
    // 3. An operator produces it (fixed output semantics, or inherited from one of its inputs).
    const ops = cards
      .filter(isOperator)
      .flatMap((c) =>
        c.invocable!.outputs
          .filter((o) => (o.semantic ? portSatisfies(o, want, ctx) : !!o.inherit?.semantic && (!want.kind || o.kind === want.kind)))
          .map((o) => ({ c, o })),
      )
      .sort((a, b) => Number(!!b.o.semantic) - Number(!!a.o.semantic) || score(b.c) - score(a.c));
    // Try every candidate and keep the one that needs the fewest steps (a direct fit beats a chain of conversions).
    const attempt = ({ c, o }: (typeof ops)[number]): string | null => {
      if (--budget < 0) return null;
      const snapshot = { steps: steps.length, deferred: deferred.length, groups: groups.length };
      const id = `s${++n}`;
      const step: PlanStep = { id, cardId: c.id, version: c.version, title: c.discoverable.name.en, inputs: {}, params: {} };
      steps.push(step);
      let ok = true;
      // A card that compares one quantity before and after (burn severity from NBR): both inputs are the same chain,
      // read at the two periods the task names.
      const pair = pairOf(c);
      const twice = pair ? pairRefs(c, pair, id, exclude) : null;
      if (pair && !twice) ok = false;
      if (pair && twice) { step.inputs[pair.before] = twice[0]; step.inputs[pair.after] = twice[1]; }
      const seasons = seasonsOf(c);
      for (const p of c.invocable!.inputs) {
        if (!ok) break;
        if (pair && (p.name === pair.before || p.name === pair.after)) continue;
        if (seasons && p.name === seasons.input) continue; // filled below, with another period of the same data
        const inheritedFrom = o.inherit?.semantic === p.name;
        if (inheritedFrom) {
          const ref = produce({ semantic: want.semantic, kind: p.kind, valueKind: p.valueKind }, depth + 1, new Set([...exclude, id]));
          if (ref) step.inputs[p.name] = ref;
          else ok = false;
        } else if (p.semantic === '*') {
          deferred.push({ stepId: id, port: p });
        } else {
          const ref = produce({ semantic: p.semantic!, kind: p.kind, geometry: p.geometry, valueKind: p.valueKind }, depth + 1, new Set([...exclude, id]));
          if (ref) step.inputs[p.name] = ref;
          else if (p.required !== false) ok = false;
        }
        if (!ok) break;
      }
      if (ok && seasons) {
        const other = otherSeason(step.inputs[seasons.of], seasons.months);
        if (other) step.inputs[seasons.input] = other;
      }
      if (ok) {
        for (const prm of c.invocable!.params) {
          const v = task.params.value?.[prm.name];
          if (v !== undefined) step.params[prm.name] = v;
          else if (prm.default !== undefined) step.params[prm.name] = prm.default;
        }
        step.rationale = `${c.id} produces ${want.semantic}${o.inherit?.semantic ? ` (carried from its "${o.inherit.semantic}" input)` : ''}.`;
        return `step:${id}.${o.name}`;
      }
      undo(snapshot);
      return null;
    };
    let best: { cand: (typeof ops)[number]; added: number } | null = null;
    for (const cand of ops) {
      // A pass-through operator (output meaning carried from its input) needs that same meaning produced upstream,
      // so it can never be shorter than a direct producer already found: stop searching there.
      if (best && !cand.o.semantic && best.cand.o.semantic) break;
      const snap = { steps: steps.length, deferred: deferred.length, groups: groups.length, n };
      const ref = attempt(cand);
      if (ref) {
        const added = steps.length - snap.steps;
        if (!best || added < best.added) best = { cand, added };
      }
      undo(snap);
      n = snap.n;
      if (best?.added === 1) break; // cannot do better than one step
    }
    if (best) {
      // Rebuilding the chosen chain repeats a search that already succeeded: it must not fail on the spent budget.
      const left = budget;
      budget = Math.max(budget, 2000);
      const ref = attempt(best.cand);
      budget = Math.min(left, budget);
      return ref;
    }
    return null;
  }

  /**
   * One quantity over several periods: the chain is planned once, with data whose stated coverage includes the first
   * and last period, and its time-indexed reads become a loop (`card:<id>@each`) over the periods. Same source, same
   * method, same zones for every period, so differences are changes in the quantity and not in how it was obtained.
   * `periodsFor(lastYear)` gives the periods once the data is known ("latest" resolves to the data's last year).
   */
  type Series = { kind: 'loop'; step: string; port: string; periods: string[] } | { kind: 'cards'; refs: string[]; periods: string[] };
  function seriesOf(what: string | Want, first: string, last: string, periodsFor: (lastYear?: number) => string[], outside?: Set<string>): Series | null {
    const want: Want = typeof what === 'string' ? { semantic: what, kind: 'vector', geometry: 'polygon' } : what;
    const semantic = want.semantic;
    const p0 = parsePeriod(first), p1 = parsePeriod(last);
    if (!p0 || !p1) return null;
    // A loop over the same periods already makes it (the zone table and the change map of one quantity): read that.
    for (const g of groups) {
      if (g.values.length !== 2 || g.values[0] !== first || g.values[1] !== last) continue;
      for (const id of g.steps) {
        const st = steps.find((x) => x.id === id);
        const out = st && !outside?.has(id) ? ctx.getCard(st.cardId)?.invocable?.outputs.find((o) => portSatisfies(o, want, ctx)) : undefined;
        if (st && out) return { kind: 'loop', step: st.id, port: out.name, periods: [first, last] };
      }
    }
    // Planned on its own, whatever is being searched around it: what fails for these periods says nothing about the
    // task's own period, and the other way round.
    const outer = { change, failed: new Map(failed) };
    change = { semantic, periods: [p0, p1] };
    failed.clear();
    const before = steps.length;
    const exclude = new Set([...steps.map((x) => x.id), ...(outside ?? [])]);
    const ref0 = produce(want, 0, exclude);
    change = outer.change;
    failed.clear();
    for (const [k, v] of outer.failed) failed.set(k, v);
    if (!ref0) return null;
    const timed = (r: string) => { const c = cardRef(r); return !!c && !c.period && !!ctx.getCard(c.id)?.discoverable.coverage.temporal; };
    const chain = steps.slice(before);
    const timedCards = [...new Set([ref0, ...chain.flatMap((x) => Object.values(x.inputs))].filter(timed).map((r) => cardRef(r)!.id))];
    const lastYear = Math.min(...timedCards.map((id) => Number(ctx.getCard(id)!.discoverable.coverage.temporal!.end?.slice(0, 4) ?? 9999)));
    const periods = periodsFor(Number.isFinite(lastYear) && lastYear < 9999 ? lastYear : undefined);
    if (periods.length < 2) return null;
    if (ref0.startsWith('card:')) return timed(ref0) ? { kind: 'cards', refs: periods.map((p) => toCardRef(cardRef(ref0)!.id, p)), periods } : null;
    // The loop body: every step of the chain that reads time-indexed data, directly or through another body step.
    const body = new Set<string>();
    for (let grew = true; grew;) {
      grew = false;
      for (const st of chain) if (!body.has(st.id) && Object.values(st.inputs).some((r) => timed(r) || (r.startsWith('step:') && body.has(r.slice(5).split('.')[0])))) { body.add(st.id); grew = true; }
    }
    const [sid, port] = ref0.slice(5).split('.');
    if (!body.has(sid)) return null; // nothing in the chain is time-indexed: there is no second period to compare
    for (const st of chain) if (body.has(st.id)) for (const [k, r] of Object.entries(st.inputs)) if (timed(r)) st.inputs[k] = `card:${cardRef(r)!.id}@each`;
    const g = { id: `g${groups.length + 1}`, steps: chain.filter((x) => body.has(x.id)).map((x) => x.id), over: 'period' as const, values: periods };
    groups.push(g);
    for (const id of g.steps) loopOf.set(id, g.id);
    return { kind: 'loop', step: sid, port, periods };
  }

  /** Change between two periods: the series of two, compared by zone-change. */
  function changeOf(semantic: string, ch: { from: string; to: string; mode: string; every?: number }, label: string, labelZh?: string): string | null {
    if (ch.mode === 'trend') return trendOf(semantic, ch, label);
    const zc = ctx.getCard('gc:operator/zone-change');
    if (!zc) return null;
    const sr = seriesOf(semantic, ch.from, ch.to, () => [ch.from, ch.to]);
    if (!sr) return null;
    const [a, b] = sr.kind === 'cards' ? sr.refs : [`step:${sr.step}.${sr.port}[0]`, `step:${sr.step}.${sr.port}[-1]`];
    const p0 = parsePeriod(ch.from)!, p1 = parsePeriod(ch.to)!;
    const y0 = p0 === 'latest' ? null : Number(p0.end.slice(0, 4)), y1 = p1 === 'latest' ? null : Number(p1.end.slice(0, 4));
    const years = y0 && y1 ? Math.max(0, y1 - y0) : 0;
    const mode = ch.mode === 'annual_percent' && !years ? 'percent' : ch.mode;
    const id = `s${++n}`;
    steps.push({ id, cardId: zc.id, version: zc.version, title: `Change of ${label}, ${ch.from} → ${ch.to}`, inputs: { before: a, after: b },
      params: { mode, ...(years ? { years } : {}), from: ch.from, to: ch.to },
      rationale: `gc:operator/zone-change compares ${label} at ${ch.from} and ${ch.to}, read from the same data for both.` });
    if (sr.kind === 'loop') pixelChange(sr.step, label, ch);
    assumptions.push(`Change of ${label}: ${mode === 'absolute' ? 'difference' : mode === 'annual_percent' ? `compound annual % over ${years} years` : '% change'} from ${ch.from} to ${ch.to}${ch.to === 'latest' ? ' (the latest year each source has)' : ''}; both periods come from the same dataset and method, and zones missing in either period are left out.`);
    return `step:${id}.table`;
  }

  /**
   * Where inside the zones it changed: when the zone values were read from a raster made in the loop (an index, an
   * extracted extent), the same two rasters are also compared cell by cell. Lost/kept/gained for a yes/no raster,
   * decrease/increase against the scene's own median change for a continuous one.
   */
  function pixelChange(zoneStep: string, label: string, ch: { from: string; to: string }) {
    const zs = steps.find((x) => x.id === zoneStep);
    const g = groups.find((x) => x.steps.includes(zoneStep));
    if (!zs || !g) return;
    for (const r of Object.values(zs.inputs)) {
      // The raster the zone values were read from: made by a step of the loop, or read as it is at each period.
      const each = r.startsWith('card:') && r.endsWith('@each') ? r.slice(5, -5) : undefined;
      const [sid, pn] = r.startsWith('step:') ? r.slice(5).split('.') : [];
      const src = sid ? steps.find((x) => x.id === sid) : undefined;
      const port = each ? ctx.getCard(each)?.invocable?.outputs[0] : src && g.steps.includes(sid) ? ctx.getCard(src.cardId)?.invocable?.outputs.find((o) => o.name === pn) : undefined;
      if (!port || port.kind !== 'raster') continue;
      // Read as it is: only a continuous quantity is differenced (counts on grids that moved between editions are not).
      if (each && port.valueKind !== 'continuous') continue;
      const yesNo = port.valueKind === 'categorical';
      const card = ctx.getCard(yesNo ? 'gc:operator/extent-change' : 'gc:operator/change-map');
      if (!card?.invocable) return;
      const sem = port.semantic ?? '';
      // A spectral index moves by a few hundredths between any two images: less than 0.05 is not called a change.
      const index = port.unit === 'index' || /^(vegetation|water|builtup|moisture|fire)\./.test(sem);
      const id = `s${++n}`;
      // Named after what the two rasters show (the label their step gives them: "water"), else the node reads it
      // from the rasters themselves (the band's name, the class of a yes/no raster).
      const named: { label?: string; label_zh?: string } = typeof src?.params.label === 'string' && src.params.label ? { label: src.params.label, ...(typeof src.params.label_zh === 'string' ? { label_zh: src.params.label_zh } : {}) } : {};
      const of = ctx.getCard(each ?? src!.cardId)?.discoverable.name.en ?? label;
      steps.push({ id, cardId: card.id, version: card.version, title: `${of}: ${yesNo ? 'gained and lost' : 'change map'}, ${ch.from} → ${ch.to}`,
        inputs: each ? { before: toCardRef(each, ch.from), after: toCardRef(each, ch.to) } : { before: `step:${sid}.${pn}[0]`, after: `step:${sid}.${pn}[-1]` },
        params: { ...Object.fromEntries(card.invocable.params.filter((x) => x.default !== undefined).map((x) => [x.name, x.default])), ...(yesNo ? {} : { min_change: index ? 0.05 : 0, mask_of: 'any' }), ...named },
        rationale: `${card.id} compares, cell by cell, the two rasters the zone values were read from: where inside the zones it changed.` });
      const what = named.label ?? of;
      assumptions.push(yesNo
        ? `The map of ${what} gained and lost (${ch.from} → ${ch.to}) compares the two extents cell by cell; each carries the errors of its own extraction, so scattered cells along edges are mostly noise.`
        : `The change map of ${what} (${ch.from} → ${ch.to}) marks cells whose change differs from the scene's median change by more than 3 robust standard deviations${index ? ' and by at least 0.05' : ''}: a shift of the whole image (season, haze) is not counted as change.`);
      return;
    }
  }

  /** Trend over a series of years (every `every` years, at most 40 periods), fitted by zone-trend. */
  function trendOf(semantic: string, ch: { from: string; to: string; every?: number }, label: string): string | null {
    const zt = ctx.getCard('gc:operator/zone-trend');
    const y0 = Number(ch.from.slice(0, 4));
    if (!zt || !Number.isInteger(y0)) return null;
    const years = (lastYear?: number): string[] => {
      const y1 = ch.to === 'latest' ? lastYear : Number(ch.to.slice(0, 4));
      if (!y1 || y1 <= y0) return [];
      let every = Math.max(1, ch.every ?? 1);
      every = Math.max(every, Math.ceil((y1 - y0) / 39));
      const out: string[] = [];
      for (let y = y0; y <= y1; y += every) out.push(String(y));
      if (out.at(-1) !== String(y1)) out.push(String(y1));
      return out;
    };
    const sr = seriesOf(semantic, ch.from, ch.to, years);
    if (!sr || sr.periods.length < 3) return null;
    const id = `s${++n}`;
    const inputs = sr.kind === 'cards' ? Object.fromEntries(sr.refs.map((r, i) => [`series#${i}`, r])) : { series: `step:${sr.step}.${sr.port}[]` };
    steps.push({ id, cardId: zt.id, version: zt.version, title: `Trend of ${label}, ${sr.periods[0]}–${sr.periods.at(-1)}`, inputs,
      params: { mode: 'percent_per_year', ...(sr.kind === 'cards' ? { labels: sr.periods.join(',') } : {}) },
      rationale: `gc:operator/zone-trend fits a line to ${label} over ${sr.periods.length} periods (${sr.periods[0]}–${sr.periods.at(-1)}), all read from the same data.` });
    assumptions.push(`Trend of ${label}: least-squares slope per year as % of each zone's mean, over ${sr.periods.length} periods ${sr.periods[0]}–${sr.periods.at(-1)}${ch.to === 'latest' ? ' (to the last year the data has)' : ''}; every period comes from the same dataset and method, and zones missing in any period are left out.`);
    return `step:${id}.table`;
  }

  // Multi-criteria tasks: one chain per criterion on the same zones, then the step that combines them.
  const comp = task.composite?.value;
  const assumptions: string[] = [];
  if (comp) {
    const refs: string[] = [];
    for (const c of comp.criteria) {
      budget = 4000;
      const ref = c.change ? changeOf(c.semantic, c.change, c.label?.en ?? c.semantic, c.label?.['zh-CN']) : produce({ semantic: c.semantic, kind: 'vector', geometry: 'polygon' }, 0, new Set());
      if (!ref) { notes.push(`missing_resource:${c.semantic}${c.change ? `@${c.change.from}/${c.change.to}` : ''}`); continue; }
      if (ref.startsWith('card:')) direct.push(ref);
      refs.push(ref);
    }
    if (refs.length === comp.criteria.length) {
      const names = comp.criteria.map((c) => c.label?.en ?? c.semantic);
      if (comp.method === 'change') {
        // The change step built above is the answer itself.
      } else if (comp.method === 'ratio' && ctx.getCard('gc:operator/zone-ratio')) {
        const id = `s${++n}`;
        steps.push({ id, cardId: 'gc:operator/zone-ratio', version: ctx.getCard('gc:operator/zone-ratio')!.version, title: 'Rate per population by zone', inputs: { numerator: refs[0], denominator: refs[1] }, params: { scale: comp.scale ?? 1 }, rationale: `gc:operator/zone-ratio produces analysis.rate_per_population (${names[0]} per ${comp.scale ?? 1} of ${names[1]}).` });
        assumptions.push(`Rate: ${names[0]} ÷ ${names[1]} × ${comp.scale ?? 1}; both are matched by zone code or name, zones without a value are left out.`);
      } else if (ctx.getCard('gc:operator/zone-score')) {
        const id = `s${++n}`;
        const inputs = Object.fromEntries(refs.map((r, i) => [`c${i + 1}`, r]));
        const top = comp.select?.rule === 'top_n' ? comp.select.value : 0;
        steps.push({ id, cardId: 'gc:operator/zone-score', version: ctx.getCard('gc:operator/zone-score')!.version, title: 'Multi-criteria score by zone', inputs,
          params: { directions: comp.criteria.map((c) => c.direction).join(','), weights: comp.criteria.map((c) => c.weight).join(','), labels: names.join('|'), normalize: comp.normalize, top },
          rationale: `gc:operator/zone-score produces analysis.composite_index from ${comp.criteria.length} criteria.` });
        assumptions.push(`Criteria: ${comp.criteria.map((c) => `${c.label?.en ?? c.semantic} (${c.direction === 'high' ? 'higher' : 'lower'} ranks first, weight ${c.weight}${c.status === 'assumption' ? ', direction assumed' : ''})`).join('; ')}.`);
        assumptions.push(`Each criterion is rescaled ${comp.normalize === 'rank' ? 'by rank' : 'min–max'} to 0–1 across the compared zones, so the score ranks these zones relative to each other; it is not an absolute measure.`);
        if (top && ctx.getCard('gc:operator/zone-select')) {
          const sid = `s${++n}`;
          steps.push({ id: sid, cardId: 'gc:operator/zone-select', version: ctx.getCard('gc:operator/zone-select')!.version, title: 'Select zones by value', inputs: { zones: `step:${id}.table` }, params: { rule: 'top_n', value: top }, rationale: `Keep the ${top} best-scoring zones.` });
        }
      }
    }
  }

  const combined = comp ? ({ ratio: 'analysis.rate_per_population', change: comp.criteria[0]?.change?.mode === 'trend' ? 'analysis.trend' : 'analysis.change', weighted_sum: 'analysis.composite_index' } as const)[comp.method] : undefined;
  let zoneRef: string | undefined;
  for (const out of task.outputs.value ?? []) {
    budget = 4000;
    // The combining step is built from the criteria above or not at all: never with guessed inputs.
    if (out.semantic === combined && !steps.some((s) => ['gc:operator/zone-score', 'gc:operator/zone-ratio', 'gc:operator/zone-change', 'gc:operator/zone-trend'].includes(s.cardId))) {
      // Report the combined result as missing only when it is not just a consequence of a missing criterion.
      if (!notes.some((x) => x.startsWith('missing_resource:'))) notes.push(`missing_resource:${out.semantic}`);
      continue;
    }
    const kind: DataKind | undefined = out.form === 'table' || out.form === 'vector' ? 'vector' : out.form === 'raster' ? 'raster' : undefined;
    const ref = produce({ semantic: out.semantic, kind, ...(out.groupBy && kind === 'vector' ? { geometry: 'polygon' } : {}) }, 0, new Set());
    if (!ref) notes.push(`missing_resource:${out.semantic}`);
    else if (ref.startsWith('card:')) direct.push(ref);
    if (ref && out.groupBy && kind === 'vector') zoneRef ??= ref;
  }
  for (const st of steps) {
    const c = ctx.getCard(st.cardId);
    const se = c ? seasonsOf(c) : null;
    const other = se ? cardRef(st.inputs[se.input] ?? '')?.raw : undefined;
    if (other) assumptions.push(`${c!.discoverable.name.en} also reads the image of the opposite season (${other}): what looks alike in one season often differs in the other. Remove that input to classify from one season only.`);
  }
  // A single-indicator answer that keeps some zones ("the 10 lowest"): select them before the map and the note read
  // the table, so both show the selection.
  const sel = task.select;
  if (sel && !comp && zoneRef && ctx.getCard('gc:operator/zone-select')) {
    const sid = `s${++n}`;
    const at = steps.findIndex((s) => s.cardId === 'gc:operator/choropleth' || s.cardId === 'gc:skill/uncertainty-note');
    const step: PlanStep = { id: sid, cardId: 'gc:operator/zone-select', version: ctx.getCard('gc:operator/zone-select')!.version, title: 'Select zones by value', inputs: { zones: zoneRef }, params: { rule: sel.rule, value: sel.value }, rationale: `Keep the ${sel.value} ${sel.rule === 'bottom_n' ? 'lowest' : 'highest'} zones.` };
    if (at >= 0) steps.splice(at, 0, step); else steps.push(step);
    assumptions.push(`Only the ${sel.value} zones with the ${sel.rule === 'bottom_n' ? 'lowest' : 'highest'} values are kept; zones with no value are left out.`);
  }

  // Fill "any concept" inputs from what the plan already uses: upstream step outputs first, then its data cards.
  const descendants = (id: string): Set<string> => {
    const out = new Set<string>();
    let grew = true;
    while (grew) {
      grew = false;
      for (const s of steps) if (!out.has(s.id) && stepDeps(s).some((d) => d === id || out.has(d))) { out.add(s.id); grew = true; }
    }
    return out;
  };
  for (const d of deferred) {
    const step = steps.find((s) => s.id === d.stepId);
    if (!step || step.inputs[d.port.name]) continue;
    const below = descendants(step.id);
    const kindOk = (p: Port) => p.kind === d.port.kind && (!d.port.geometry || d.port.geometry === 'any' || !p.geometry || p.geometry === d.port.geometry);
    let ref: string | undefined;
    // A step that combines values with polygons groups by the task's grouping concept (e.g. districts).
    const groupBy = (task.outputs.value ?? []).find((o) => o.groupBy)?.groupBy;
    const otherInputs = ctx.getCard(step.cardId)?.invocable?.inputs.filter((i) => i.name !== d.port.name && i.semantic !== undefined) ?? [];
    if (groupBy && d.port.geometry === 'polygon' && otherInputs.length > 0) {
      ref = produce({ semantic: groupBy, kind: d.port.kind, geometry: 'polygon' }, 1, new Set([step.id, ...below])) ?? undefined;
    }
    // Otherwise prefer upstream outputs that are task results, then any upstream output of the right kind.
    const wanted = (task.outputs.value ?? []).map((o) => o.semantic);
    const effSemantic = (s: PlanStep, o: Port): string | undefined => (o.semantic ?? (o.inherit?.semantic ? refSemantic(s.inputs[o.inherit.semantic]) : undefined));
    const refSemantic = (r?: string): string | undefined => {
      if (!r) return undefined;
      if (r.startsWith('card:')) return ctx.getCard(cardIdOf(r)!)?.invocable?.outputs[0].semantic;
      const [sid, pn] = r.slice(5).split('.');
      const s = steps.find((x) => x.id === sid);
      const o = s && ctx.getCard(s.cardId)?.invocable?.outputs.find((x) => x.name === pn);
      return s && o ? effSemantic(s, o) : undefined;
    };
    // Never wire a step to one iteration of a loop it is not in (that needs an explicit [i] or [] gather).
    const upstream = [...steps].reverse().filter((s) => s.id !== step.id && !below.has(s.id) && (!loopOf.has(s.id) || loopOf.get(s.id) === loopOf.get(step.id)));
    const ranked = upstream
      .flatMap((s) => (ctx.getCard(s.cardId)?.invocable?.outputs ?? []).filter(kindOk).map((o) => ({ s, o, sem: effSemantic(s, o) })))
      .sort((a, b) => Number(wanted.some((w) => a.sem && semanticRelation(a.sem, w, ctx) !== 'unrelated' && semanticRelation(a.sem, w, ctx) !== 'related')) * -1 + Number(wanted.some((w) => b.sem && semanticRelation(b.sem, w, ctx) !== 'unrelated' && semanticRelation(b.sem, w, ctx) !== 'related')));
    if (!ref && ranked.length) ref = `step:${ranked[0].s.id}.${ranked[0].o.name}`;
    if (!ref) {
      const used = new Set(Object.values(step.inputs));
      const planData = [...new Set([...direct, ...steps.flatMap((s) => Object.values(s.inputs))].filter((r) => r.startsWith('card:') && !used.has(r)))];
      ref = planData.find((r) => { const c = ctx.getCard(cardIdOf(r)!); return !r.endsWith('@each') && c?.invocable && kindOk(c.invocable.outputs[0]); });
    }
    if (ref) step.inputs[d.port.name] = ref;
  }

  // Fallbacks: where another open source of the same data covers the area, keep a step ready that reads it instead.
  const fallbacks: PlanFallback[] = [];
  if (opts.fallbacks !== false) {
    for (const st of [...steps]) {
      if (fallbacks.length >= 3) break;
      if (loopOf.has(st.id) || !isOperator(ctx.getCard(st.cardId) ?? ({} as GeoCard))) continue;
      const alt = alternativeStep(st, task, ctx, { otherNode: true });
      if (!alt) continue;
      const id = `s${++n}`;
      steps.push({ ...st, id, title: `${st.title ?? st.id} (fallback: ${alt.swaps.map((x) => x.to.discoverable.name.en).join(', ')})`, inputs: alt.inputs,
        rationale: `Ready if ${st.id} fails: ${alt.swaps.map((x) => `${x.to.id} instead of ${x.from.id}`).join('; ')}.` });
      fallbacks.push({ step: st.id, use: id, when: ['failed'], note: alt.swaps.map((x) => `${x.to.discoverable.name.en} instead of ${x.from.discoverable.name.en}`).join('; ') });
    }
  }

  let plan: Plan = { id: newId('plan'), taskId: task.id, origin: 'template', attempt: 1, steps, assumptions, ...(groups.length ? { groups } : {}), ...(fallbacks.length ? { fallbacks } : {}) };
  plan = repairPlan(plan, ctx).plan;
  // A fallback that would not pass the contracts itself is dropped, never kept as a broken promise.
  for (let round = 0; round < 3 && plan.fallbacks?.length; round++) {
    const r = validatePlan(plan, ctx);
    const fbs = plan.fallbacks ?? [];
    const broken = fbs.filter((f) => r.issues.some((i) => i.severity === 'error' && (i.stepId === f.use || (i.code === 'FALLBACK_INVALID' && i.stepId === f.step))));
    if (!broken.length) break;
    const drop = new Set(broken.map((f) => f.use));
    // Steps only the dropped fallbacks needed go too.
    const keep = plan.steps.filter((x) => !drop.has(x.id));
    const used = new Set(keep.flatMap((x) => stepDeps(x)));
    const orphan = new Set(plan.steps.filter((x) => !drop.has(x.id) && !used.has(x.id) && x.rationale?.startsWith('Inserted:') && plan.steps.some((y) => drop.has(y.id) && stepDeps(y).includes(x.id))).map((x) => x.id));
    plan = { ...plan, steps: keep.filter((x) => !orphan.has(x.id)), fallbacks: fbs.filter((f) => !drop.has(f.use)) };
    if (!plan.fallbacks?.length) delete plan.fallbacks;
  }
  return { plan, notes };
}

/** Apply the validator's machine-applicable fixes (insert reprojection / alignment steps). */
export function repairPlan(plan: Plan, ctx: ValidationContext, maxRounds = 3): { plan: Plan; applied: string[]; report: ValidationReport } {
  let p: Plan = structuredClone(plan);
  const applied: string[] = [];
  let report = validatePlan(p, ctx);
  for (let round = 0; round < maxRounds; round++) {
    let changed = false;
    for (const issue of report.issues) {
      if (issue.fix?.kind !== 'insert_step' || !issue.stepId) continue;
      const step = p.steps.find((s) => s.id === issue.stepId);
      if (!step) continue;
      if (issue.code === 'CRS_MISMATCH' && issue.input && ctx.getCard(RULE_CARDS.reproject)) {
        const id = uniqueId(p, 'reproject');
        p.steps.splice(p.steps.indexOf(step), 0, { id, cardId: RULE_CARDS.reproject, inputs: { features: step.inputs[issue.input] }, params: { to: issue.fix.detail ?? 'EPSG:4326' }, rationale: `Inserted: ${issue.message}` });
        step.inputs[issue.input] = `step:${id}.features`;
        joinLoop(p, step.id, id);
        applied.push(`${issue.code}@${step.id}.${issue.input}`);
        changed = true;
        break;
      }
      if (issue.code === 'RESOLUTION_MISMATCH' && ctx.getCard(RULE_CARDS.align)) {
        const card = ctx.getCard(step.cardId);
        const rasterInputs = (card?.invocable?.inputs ?? []).filter((i) => i.kind === 'raster' && step.inputs[i.name]);
        const res = rasterInputs.map((i) => ({ name: i.name, ref: step.inputs[i.name], m: resolutionMeters(step.inputs[i.name], p, ctx), vk: sourceValueKind(step.inputs[i.name], ctx) }));
        if (res.length < 2) continue;
        res.sort((a, b) => a.m - b.m);
        const fine = res[0];
        const coarse = res[res.length - 1];
        const id = uniqueId(p, 'align');
        const method = fine.vk === 'boolean' ? 'fraction' : fine.vk === 'count' ? 'sum' : 'bilinear';
        p.steps.splice(p.steps.indexOf(step), 0, { id, cardId: RULE_CARDS.align, inputs: { source: fine.ref, reference: coarse.ref }, params: { method }, rationale: `Inserted: align ${fine.name} onto the ${coarse.m} m grid (${method}).` });
        step.inputs[fine.name] = `step:${id}.aligned`;
        joinLoop(p, step.id, id);
        applied.push(`${issue.code}@${step.id}`);
        changed = true;
        break;
      }
    }
    if (!changed) break;
    report = validatePlan(p, ctx);
  }
  return { plan: p, applied, report };
}

/** A step inserted for a step in a loop runs in the same loop (it may read "@each" data). */
function joinLoop(p: Plan, of: string, id: string) {
  const g = p.groups?.find((x) => x.steps.includes(of));
  if (g) g.steps.push(id);
}

function uniqueId(p: Plan, base: string) {
  let i = 1;
  while (p.steps.some((s) => s.id === `${base}${i}`)) i++;
  return `${base}${i}`;
}

function resolutionMeters(ref: string, p: Plan, ctx: ValidationContext): number {
  const port = refPort(ref, p, ctx);
  if (!port?.resolution) return 0;
  return port.resolution.unit === 'km' ? port.resolution.value * 1000 : port.resolution.value;
}
function sourceValueKind(ref: string, ctx: ValidationContext) {
  return ref.startsWith('card:') ? ctx.getCard(cardIdOf(ref)!)?.invocable?.outputs[0].valueKind : undefined;
}
function refPort(ref: string, p: Plan, ctx: ValidationContext): Port | undefined {
  if (ref.startsWith('card:')) return ctx.getCard(cardIdOf(ref)!)?.invocable?.outputs[0];
  if (ref.startsWith('step:')) {
    const [sid, port] = ref.slice(5).split('.');
    const s = p.steps.find((x) => x.id === sid);
    const out = s && ctx.getCard(s.cardId)?.invocable?.outputs.find((o) => o.name === port);
    if (out?.inherit?.resolution && s) return refPort(s.inputs[out.inherit.resolution], p, ctx);
    return out;
  }
  return undefined;
}
