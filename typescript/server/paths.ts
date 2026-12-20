import { fileURLToPath } from 'node:url';

/** Folders of cloud workspaces (GH_WORKSPACE_DIR for tests and second instances). */
export const WS_DIR = (process.env.GH_WORKSPACE_DIR ?? fileURLToPath(new URL('../data/workspaces', import.meta.url))).replace(/\/$/, '');
/** Results published as data cards: kept apart from run folders, which may expire. */
export const PUBLISHED_DIR = (process.env.GH_PUBLISHED_DIR ?? fileURLToPath(new URL('../data/published', import.meta.url))).replace(/\/$/, '');
/** Merged versions of shared tasks. */
export const MERGES_DIR = (process.env.GH_MERGES_DIR ?? fileURLToPath(new URL('../data/merges', import.meta.url))).replace(/\/$/, '');
