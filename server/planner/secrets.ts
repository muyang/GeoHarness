import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { ctxProject } from '../context.ts';

/**
 * LLM API keys saved from the settings page. They live outside the repository
 * (~/.config/geoharness/llm-keys.json, mode 0600, or GH_SECRETS_DIR) and never reach the browser:
 * the API only reports where a key came from and its last four characters.
 */
const DIR = process.env.GH_SECRETS_DIR ?? join(homedir(), '.config', 'geoharness');
const FILE = join(DIR, 'llm-keys.json');

let keys: Record<string, string> = {};
try {
  if (existsSync(FILE)) keys = JSON.parse(readFileSync(FILE, 'utf8'));
} catch (e) {
  console.warn(`[llm] could not read ${FILE}: ${(e as Error).message}`);
}

// Project keys: a project can bring its own LLM key; it wins over the server's key for that project's requests.
const PFILE = join(DIR, 'project-llm-keys.json');
let pkeys: Record<string, Record<string, string>> = {};
try { if (existsSync(PFILE)) pkeys = JSON.parse(readFileSync(PFILE, 'utf8')); } catch (e) { console.warn(`[llm] could not read ${PFILE}: ${(e as Error).message}`); }

export const projectKey = (projectId: string | undefined, id: string): string | undefined => (projectId ? pkeys[projectId]?.[id] : undefined) || undefined;
export const savedKey = (id: string): string | undefined => projectKey(ctxProject(), id) || keys[id] || undefined;
/** Which providers have a project key, with the last four characters only. */
export const projectKeyHints = (projectId: string) => Object.fromEntries(Object.entries(pkeys[projectId] ?? {}).map(([k, v]) => [k, `…${v.slice(-4)}`]));
export function setProjectKey(projectId: string, id: string, key: string | null) {
  const m = { ...(pkeys[projectId] ?? {}) };
  if (key) m[id] = key; else delete m[id];
  pkeys = { ...pkeys, [projectId]: m };
  if (!Object.keys(m).length) delete pkeys[projectId];
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  writeFileSync(PFILE, JSON.stringify(pkeys, null, 2), { mode: 0o600 });
  chmodSync(PFILE, 0o600);
}

export function setSavedKey(id: string, key: string | null) {
  if (key) keys[id] = key;
  else delete keys[id];
  mkdirSync(DIR, { recursive: true, mode: 0o700 });
  writeFileSync(FILE, JSON.stringify(keys, null, 2), { mode: 0o600 });
  chmodSync(FILE, 0o600);
}

export const secretsFile = FILE;
