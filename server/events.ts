import { EventEmitter } from 'node:events';

/**
 * In-process events between modules that must not import each other: the executor announces finished runs, jobs
 * their progress, workspaces their nodes coming and going; workspaces and the task board listen.
 *   run      (run: Run)                                  a run finished (any status)
 *   job      (job: Job, kind: 'start' | 'item' | 'end')  a job started, an item finished, the job ended
 *   node     (e: { workspaceId, nodeId, online, projectId, ownerId })   a local workspace node connected or went quiet
 */
export const bus = new EventEmitter();
bus.setMaxListeners(50);
