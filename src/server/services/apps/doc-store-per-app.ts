// App Blocks document store: one read per app, for server surfaces that report across
// several apps (the moderator report queue, an owner's storage usage).
//
// The store connects as a least-privilege role that row-level security binds, and every
// transaction is bound to ONE (app, namespace), so nothing spans apps in SQL. A cross-app
// read is one store call per app, each in its own transaction bound to that app, with at
// most `DOC_STORE_APP_CONCURRENCY` in flight.
//
// DB SAFETY. The store's pool is small, so a cross-app read takes at most
// `DOC_STORE_APP_CONCURRENCY` connections (half the default pool), leaving the rest for every
// other storage request. Each per-app transaction runs under `DOC_STORE_APP_STATEMENT_TIMEOUT_MS`: `readEachApp` holds no connection
// itself, it hands the timeout to `read`, which passes it to the store call, whose transaction
// sets it with `SET LOCAL` (`withTx`). A read that times out fails that app only. A caller can
// also give an overall `deadlineAt`: an app whose read has not STARTED by then is not read and
// comes back failed (`skipped: 'deadline'`), so the request answers with what it has.
import pLimit from 'p-limit';
import { logToAxiom } from '~/server/logging/client';
import { isDocStoreError } from '~/server/services/apps/doc-store.types';

/**
 * Per-app store transactions in flight at once during a cross-app read. Sized for the default
 * `APPDATA_POOL_MAX` (4): half of it, so one cross-app read never holds every connection.
 */
export const DOC_STORE_APP_CONCURRENCY = 2;

/** `statement_timeout` of each per-app transaction of a cross-app read. */
export const DOC_STORE_APP_STATEMENT_TIMEOUT_MS = 5_000;

export type PerAppRead<A, R> =
  | { app: A; ok: true; value: R }
  | { app: A; ok: false; skipped?: 'deadline' };

/** What `read` must pass on to the store call it makes. */
export type PerAppReadOptions = { statementTimeoutMs: number };

/**
 * Run `read` once per app, in input order, at most `DOC_STORE_APP_CONCURRENCY` at once. If one
 * app's read fails (a statement timeout included), that app comes back `ok: false` (logged as
 * `failureEvent`) and the others still return. `storage_disabled` means storage as a whole is
 * off (no pool, or a role RLS does not bind), not that one app failed, so it is rethrown. With
 * `deadlineAt` (epoch ms), an app not yet started by then comes back `ok: false,
 * skipped: 'deadline'` without a read.
 */
export async function readEachApp<A extends { appBlockId: string }, R>(
  apps: A[],
  read: (app: A, opts: PerAppReadOptions) => Promise<R>,
  failureEvent: string,
  opts: { deadlineAt?: number } = {}
): Promise<PerAppRead<A, R>[]> {
  const limit = pLimit(DOC_STORE_APP_CONCURRENCY);
  return Promise.all(
    apps.map((app) =>
      limit(async (): Promise<PerAppRead<A, R>> => {
        if (opts.deadlineAt !== undefined && Date.now() >= opts.deadlineAt) {
          return { app, ok: false, skipped: 'deadline' };
        }
        try {
          return {
            app,
            ok: true,
            value: await read(app, { statementTimeoutMs: DOC_STORE_APP_STATEMENT_TIMEOUT_MS }),
          };
        } catch (err) {
          if (isDocStoreError(err, 'storage_disabled')) throw err;
          logToAxiom(
            {
              type: 'error',
              event: failureEvent,
              appBlockId: app.appBlockId,
              error: err instanceof Error ? err.message : String(err),
            },
            'app-blocks'
          );
          return { app, ok: false };
        }
      })
    )
  );
}
