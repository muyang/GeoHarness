/**
 * Concurrency limits shared by every run in the process: per node (a node serves several requests at once, not
 * unlimited), and per source group a card names (e.g. all OpenStreetMap cards share the public Overpass servers,
 * whose fair-use policy asks for one request at a time). A call takes a slot in each of its keys.
 */
class Semaphore {
  private active = 0;
  private waiting: (() => void)[] = [];
  constructor(public max: number) {}
  async acquire(): Promise<() => void> {
    if (this.active >= this.max) await new Promise<void>((r) => this.waiting.push(r));
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.active--;
      this.waiting.shift()?.();
    };
  }
  get load() { return { active: this.active, waiting: this.waiting.length, max: this.max }; }
}

const sems = new Map<string, Semaphore>();
/** Default slots per node (GH_NODE_CONCURRENCY), and per-node overrides (GH_NODE_CONCURRENCY_<NODE>). */
const NODE_DEFAULT = Number(process.env.GH_NODE_CONCURRENCY ?? 4);
const declared = new Map<string, number>();
/** A node that says how many calls it takes at once (a community node's capacity); the environment still overrides it. */
export function setNodeMax(node: string, max: number) { declared.set(node, Math.max(1, Math.round(max))); }
function nodeMax(node: string): number {
  const env = process.env[`GH_NODE_CONCURRENCY_${node.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}`];
  return Math.max(1, Number(env ?? declared.get(node) ?? NODE_DEFAULT));
}

function sem(key: string, max: number): Semaphore {
  let s = sems.get(key);
  if (!s) sems.set(key, (s = new Semaphore(max)));
  else if (s.max !== max && s.load.active === 0) s.max = max;
  return s;
}

export interface Limit { key: string; max: number }
export const nodeLimit = (node: string): Limit => ({ key: `node:${node}`, max: nodeMax(node) });

/** Run fn holding one slot of every limit (taken in a fixed order, so two calls never wait on each other crosswise). */
export async function limited<T>(limits: Limit[], fn: () => Promise<T>): Promise<T> {
  const ordered = [...new Map(limits.map((l) => [l.key, l])).values()].sort((a, b) => a.key.localeCompare(b.key));
  const releases: (() => void)[] = [];
  try {
    for (const l of ordered) releases.push(await sem(l.key, Math.max(1, l.max)).acquire());
    return await fn();
  } finally {
    for (const r of releases.reverse()) r();
  }
}

/** Current load, for diagnostics. */
export const limitsLoad = () => Object.fromEntries([...sems].map(([k, s]) => [k, s.load]));
