import { AsyncLocalStorage } from 'node:async_hooks';
import { error } from '@sveltejs/kit';
import { isSessionUserFor } from '@civitai/auth';
import { sessionIdMismatchTotal, type SessionIdMismatchSource } from '../metrics';

/** Marks a 503 answered because a session-user record could not be confirmed, so callers can tell it from an outage. */
export const SESSION_UNCONFIRMED_HEADER = 'x-session-unconfirmed';

// SvelteKit's error() carries no headers, so the request's hook adds the header to the response it returns.
const requestMark = new AsyncLocalStorage<{ unconfirmed: boolean }>();

/** Run one request in a scope that `markSessionUnconfirmed` can mark. */
export function withSessionUnconfirmedScope<T>(run: () => T): T {
  return requestMark.run({ unconfirmed: false }, run);
}

/** Record that this request is answering the session-unconfirmed 503. */
export function markSessionUnconfirmed(): void {
  const mark = requestMark.getStore();
  if (mark) mark.unconfirmed = true;
}

/** Add the header when this request marked itself and is answering 503; any other response is left alone. */
export function applySessionUnconfirmedHeader(response: Response): Response {
  if (response.status === 503 && requestMark.getStore()?.unconfirmed) {
    response.headers.set(SESSION_UNCONFIRMED_HEADER, '1');
  }
  return response;
}

/** A session-user record was found for an id other than the one asked for. Never read as "no user". */
export class SessionUserMismatchError extends Error {
  constructor() {
    super('session user record does not match the requested id');
    this.name = 'SessionUserMismatchError';
  }
}

/** Count and throw unless `user` is the record for `userId`. A null user is left to the caller. */
export function assertSessionUserFor<
  U extends { id?: number | string | null; isModerator?: boolean | null }
>(user: U | null | undefined, userId: number, source: SessionIdMismatchSource): void {
  if (user == null || isSessionUserFor(user, userId)) return;
  countSessionUserMismatch(source, user);
  throw new SessionUserMismatchError();
}

/** As `assertSessionUserFor`, answering the 503 itself. */
export function requireSessionUserFor<
  U extends { id?: number | string | null; isModerator?: boolean | null }
>(user: U | null | undefined, userId: number, source: SessionIdMismatchSource): void {
  if (user == null || isSessionUserFor(user, userId)) return;
  countSessionUserMismatch(source, user);
  sessionUserUnavailable();
}

export function countSessionUserMismatch(
  source: SessionIdMismatchSource,
  user: { isModerator?: boolean | null } | null | undefined
): void {
  sessionIdMismatchTotal.inc({ source, moderator: user?.isModerator === true ? 'true' : 'false' });
}

const UNAVAILABLE = 'session unavailable, try again';

/** The 503 every hub route answers when the account it looked up could not be confirmed. */
export function sessionUserUnavailable(): never {
  markSessionUnconfirmed();
  error(503, UNAVAILABLE);
}

/** Await a session-user lookup, turning a mismatch into the 503. Other failures pass through unchanged. */
export async function orUnavailable<T>(lookup: Promise<T>): Promise<T> {
  try {
    return await lookup;
  } catch (err) {
    if (err instanceof SessionUserMismatchError) sessionUserUnavailable();
    throw err;
  }
}

/**
 * For lookups whose failures read as "no such user" (`.catch(nullUnlessMismatch)`): any other failure is
 * still null, but a mismatch answers 503.
 */
export function nullUnlessMismatch(err: unknown): null {
  if (err instanceof SessionUserMismatchError) sessionUserUnavailable();
  return null;
}

/** Await `p`, returning a mismatch instead of throwing it. Other failures pass through unchanged. */
export async function mismatchOr<T>(p: Promise<T>): Promise<T | SessionUserMismatchError> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof SessionUserMismatchError) return err;
    throw err;
  }
}

/** As `nullUnlessMismatch`, for callers that answer in their own format: the mismatch is returned, not thrown. */
export function nullOrMismatch(err: unknown): SessionUserMismatchError | null {
  return err instanceof SessionUserMismatchError ? err : null;
}
