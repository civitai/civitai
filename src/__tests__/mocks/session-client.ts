import type { SessionUserByIdResolution } from '@civitai/auth';

/**
 * Both by-id reads of the session client, answered by one stub, for a `vi.mock('~/server/auth/session-client')`
 * factory. A null from `read` is "no such user"; stub `resolveSessionUserById` itself to say it could not be read.
 */
export function byIdReads<A extends unknown[]>(read: (...args: A) => unknown) {
  return {
    getSessionUserById: read,
    resolveSessionUserById: async (...args: A) => {
      const user = await read(...args);
      return (user ? { user } : { user: null, reason: 'none' }) as SessionUserByIdResolution;
    },
  };
}
