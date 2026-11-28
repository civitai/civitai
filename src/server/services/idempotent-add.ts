import {
  claimIdempotencyKey,
  forgetIdempotencyResult,
  type IdempotencyScope,
  IdempotencyUnavailableError,
} from '~/server/services/idempotency-key.service';

export type AddOnceOutcome<TFound, TActed> =
  /** Done before: `find` turned the stored result back into the thing it names. */
  | { status: 'found'; value: TFound }
  /** This call acted; `value` is what `act` returned. */
  | { status: 'acted'; value: TActed }
  /** Another call holds the key. */
  | { status: 'pending' }
  /** The key store refused (see `IdempotencyUnavailableError`); nothing was claimed. */
  | { status: 'unavailable' };

/**
 * Runs `act` at most once per key, for an action whose result can be undone later (an image added
 * to a post and then deleted from it). A stored result counts only while `find` still resolves it;
 * one that no longer does is forgotten and the key claimed again, so exactly one caller acts again.
 *
 * `act` returns `{ store, value }`: `store` is the result to keep for repeats, or null to free the
 * key (the action did not happen, e.g. it was handed to another path). A throw frees it too.
 */
export async function addOnce<TFound, TActed>({
  scope,
  key,
  find,
  act,
  deps,
}: {
  scope: IdempotencyScope;
  key: string;
  find: (result: string) => Promise<TFound | undefined>;
  act: () => Promise<{ store: string | null; value: TActed }>;
  deps?: Parameters<typeof claimIdempotencyKey>[2];
}): Promise<AddOnceOutcome<TFound, TActed>> {
  try {
    let claim = await claimIdempotencyKey(scope, key, deps);
    if (claim.status === 'pending' || claim.status === 'taken') return { status: 'pending' };
    if (claim.status === 'done') {
      const found = claim.result != null ? await find(claim.result) : undefined;
      if (found !== undefined) return { status: 'found', value: found };
      if (claim.result != null) await forgetIdempotencyResult(scope, key, claim.result, deps);
      claim = await claimIdempotencyKey(scope, key, deps);
      if (claim.status !== 'claimed') return { status: 'pending' };
    }

    let outcome: { store: string | null; value: TActed };
    try {
      outcome = await act();
    } catch (error) {
      await claim.release().catch(() => undefined);
      throw error;
    }
    if (outcome.store === null) await claim.release().catch(() => undefined);
    // A result that could not be recorded only loses the dedupe for a repeat; the act happened.
    else await claim.store(outcome.store).catch(() => undefined);
    return { status: 'acted', value: outcome.value };
  } catch (error) {
    if (error instanceof IdempotencyUnavailableError) return { status: 'unavailable' };
    throw error;
  }
}
