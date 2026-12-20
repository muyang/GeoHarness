/**
 * Backups of the store: a copy next to it, once a day by default, the newest fourteen kept.
 *
 * The store is one file holding accounts, sessions, tasks, runs and settings (results on disk and uploaded files
 * are not in it). A backup is a plain copy made after the pending change is written; restoring is done by hand
 * with the server stopped (docs/deployment.md), on purpose: no button replaces a live store.
 *
 *   GH_BACKUP_HOURS   hours between backups (default 24; 0 turns them off)
 *   GH_BACKUP_KEEP    how many to keep (default 14)
 *   GH_BACKUP_DIR     where (default: the store's folder)
 */
import { copyFileSync, chmodSync, existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { flush, STORE_FILE } from './store.ts';

export interface Backup { name: string; at: string; bytes: number }

const num = (v: string | undefined, d: number, lo: number, hi: number) => { const n = Number(v); return v !== undefined && v !== '' && Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
export const backupSettings = () => ({
  hours: num(process.env.GH_BACKUP_HOURS, 24, 0, 24 * 30),
  keep: Math.round(num(process.env.GH_BACKUP_KEEP, 14, 1, 365)),
  dir: process.env.GH_BACKUP_DIR || dirname(STORE_FILE),
});

/** "store.json" → "store-backup-" : the names of its backups start with this. */
const prefixOf = (file: string) => `${basename(file).replace(/\.json$/, '')}-backup-`;
const stampOf = (d: Date) => d.toISOString().replace(/\.\d+Z$/, 'Z').replace(/[-:]/g, '');

export function listBackupsOf(file: string, dir: string): Backup[] {
  if (!existsSync(dir)) return [];
  const pre = prefixOf(file);
  return readdirSync(dir).filter((f) => f.startsWith(pre) && f.endsWith('.json')).map((name) => {
    const st = statSync(join(dir, name));
    const m = name.slice(pre.length).match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z/);
    return { name, at: m ? `${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}Z` : st.mtime.toISOString(), bytes: st.size };
  }).sort((a, b) => b.at.localeCompare(a.at));
}

/** Copy the file as it is now and drop the oldest copies beyond `keep`. Returns the copy, or null when there is no store yet. */
export function backupFile(file: string, dir: string, keep: number, now = new Date()): Backup | null {
  if (!existsSync(file)) return null;
  mkdirSync(dir, { recursive: true });
  const name = `${prefixOf(file)}${stampOf(now)}.json`;
  copyFileSync(file, join(dir, name));
  try { chmodSync(join(dir, name), 0o600); } catch { /* a file system without modes */ }
  const all = listBackupsOf(file, dir);
  for (const old of all.slice(Math.max(1, keep))) { try { unlinkSync(join(dir, old.name)); } catch { /* next time */ } }
  return all.find((b) => b.name === name) ?? null;
}

const testing = () => !!process.env.NODE_TEST_CONTEXT; // tests never touch the real store
export const listBackups = (): Backup[] => (testing() ? [] : listBackupsOf(STORE_FILE, backupSettings().dir));
export function backupNow(): Backup | null {
  if (testing()) return null;
  flush();
  const s = backupSettings();
  return backupFile(STORE_FILE, s.dir, s.keep);
}

let timer: NodeJS.Timeout | undefined;
/** A backup when the newest is older than the interval, checked at start and every half hour after. */
export function startBackups() {
  const { hours } = backupSettings();
  if (testing() || !hours || timer) return;
  const due = () => {
    try {
      const last = listBackups()[0];
      if (last && Date.now() - Date.parse(last.at) < hours * 3600_000) return;
      const b = backupNow();
      if (b) console.log(`[backup] ${b.name} (${(b.bytes / 1e6).toFixed(1)} MB)`);
    } catch (err) { console.error('[backup] failed:', (err as Error).message); }
  };
  setTimeout(due, 20_000).unref();
  timer = setInterval(due, 30 * 60_000);
  timer.unref();
}

export function storeInfo(): { file: string; bytes: number; savedAt: string | null } {
  try { const st = statSync(STORE_FILE); return { file: basename(STORE_FILE), bytes: st.size, savedAt: st.mtime.toISOString() }; }
  catch { return { file: basename(STORE_FILE), bytes: 0, savedAt: null }; }
}
