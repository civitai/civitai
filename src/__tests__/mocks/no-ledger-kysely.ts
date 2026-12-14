import { pgliteKysely } from '~/__tests__/pglite-kysely';

/**
 * A `~/server/db/kyselyDb` whose every query throws: for suites that reach the ban leg (which
 * revokes recipe-runner authorizations through kyselyDb) but never read them.
 */
export function noLedgerKyselyDb() {
  return {
    kyselyWrite: pgliteKysely(() => {
      throw new Error('no ledger database in this suite');
    }),
  };
}

/**
 * A `~/server/db/kyselyDb` where every query finds no rows: for suites whose CommentV3 verdicts reach
 * the Feature Pages scan clear, which must not throw on a comment that has no mirror row.
 */
export function emptyKyselyDb() {
  return {
    kyselyWrite: pgliteKysely(() => ({ query: async () => ({ rows: [] }) } as never)),
  };
}
