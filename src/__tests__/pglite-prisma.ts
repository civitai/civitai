import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import { PrismaClient } from '@prisma/client';
import type { AddressInfo } from 'node:net';

// Taken before any test fakes timers: recover() runs under vi.useFakeTimers(), and a faked clock
// or setTimeout freezes its wait.
const realNow = performance.now.bind(performance);
const realSetTimeout = globalThis.setTimeout;

/**
 * The pglite-prisma harness: an in-memory PGlite behind its wire-protocol socket, driven by the
 * generated Prisma client. Prisma's engine cannot use PGlite directly (that needs a driver adapter
 * this client is not built with), but it speaks to the socket like any Postgres, so a test runs
 * the app's own Prisma `where` objects and raw SQL against the same tables, with real transaction
 * semantics. Nothing is skipped: if PGlite or the socket cannot start, the test fails.
 *
 * The socket serves one connection, so the client is limited to one. Give `schema` only the
 * types, tables and columns the test touches (Prisma reads every scalar column of a row it
 * returns unless the query has a `select`).
 *
 * Not faithful on errors: after any failed statement the socket (0.1.6) drops Prisma's connection
 * and can leave PGlite in an aborted transaction. Call `recover()` after an expected failure, and
 * test what a failure does inside a transaction through `pg` directly.
 */
export async function startPglitePrisma(schema: string) {
  const pg = await PGlite.create();
  await pg.exec(schema);
  const server = new PGLiteSocketServer({
    db: pg,
    host: '127.0.0.1',
    port: 0,
    debug: !!process.env.PGLITE_DEBUG,
  });
  await server.start();
  // The socket server keeps its listener private; port 0 is only known from it.
  const { port } = (server as unknown as { server: { address(): AddressInfo } }).server.address();
  const { handlers } = server as unknown as { handlers: Set<{ isAttached: boolean }> };
  const prisma = new PrismaClient({
    datasources: {
      db: {
        url: `postgresql://postgres@127.0.0.1:${port}/postgres?connection_limit=1&sslmode=disable`,
      },
    },
  });
  await prisma.$connect();

  return {
    pg,
    prisma,
    port,
    async recover() {
      await pg.exec('ROLLBACK');
      await prisma.$disconnect();
      // The socket frees its one slot a few ticks after the client hangs up; a connect before
      // then is refused ("Can't reach database server"). A loaded CI runner took over 1 s.
      const deadline = realNow() + 10_000;
      while (server.getStats().activeConnections > 0) {
        // Socket 0.1.6 frees a slot only on a clean close. After a socket error (a client reset,
        // say) the handler detaches but stays counted, and every later connect is refused.
        for (const handler of handlers) if (!handler.isAttached) handlers.delete(handler);
        if (server.getStats().activeConnections === 0) break;
        if (realNow() > deadline)
          throw new Error('pglite socket never released the previous connection');
        await new Promise((r) => realSetTimeout(r, 5));
      }
      await prisma.$connect();
    },
    async stop() {
      await prisma.$disconnect();
      await server.stop();
      await pg.close();
    },
  };
}
