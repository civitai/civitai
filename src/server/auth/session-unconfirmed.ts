import { TRPCError } from '@trpc/server';

/**
 * The user behind a credential could not be confirmed right now: the hub gave no usable answer. The credential may
 * be fine, so this answers a retryable 503, never 401.
 *
 * It must stay without a `code`: several routes read any error with a string `code` as a refusal.
 */
export class SessionUnconfirmedError extends Error {
  constructor() {
    super('Could not confirm the signed-in user. Please retry.');
    this.name = 'SessionUnconfirmedError';
  }
}

/** By name, not `instanceof`: an API-route bundle can hold its own copy of the class. */
const isUnconfirmed = (err: unknown): err is Error =>
  err instanceof Error && err.name === 'SessionUnconfirmedError';

/** The 503 for a `SessionUnconfirmedError`, bare or wrapped by tRPC; `undefined` for any other error. */
export function toSessionUnconfirmedTrpcError(err: unknown): TRPCError | undefined {
  const found = isUnconfirmed(err)
    ? err
    : err instanceof TRPCError && isUnconfirmed(err.cause)
    ? err.cause
    : undefined;
  return (
    found && new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: found.message, cause: found })
  );
}

/** For a `.catch`: rethrows, as the 503 when it is one. */
export function rethrowSessionUnconfirmed(err: unknown): never {
  throw toSessionUnconfirmedTrpcError(err) ?? err;
}
