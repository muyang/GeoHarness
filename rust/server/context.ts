import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Per-request context: the project the signed-in user is working in (membership checked).
 * Lets project credentials (LLM keys) apply without threading the project through every call.
 */
export const reqCtx = new AsyncLocalStorage<{ projectId?: string; sessionId?: string; userId?: string }>();
export const ctxProject = (): string | undefined => reqCtx.getStore()?.projectId;
/** Chat session the request came from (runs started there are listed in its history). */
export const ctxSession = (): string | undefined => reqCtx.getStore()?.sessionId;
/** The signed-in user of the request (or of the job it started): private cards are listed for them only. */
export const ctxUser = (): string | undefined => reqCtx.getStore()?.userId;
