import net from 'node:net';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';

/**
 * recover() after a client resets its connection instead of closing it. pglite-socket 0.1.6 then
 * keeps the dead connection counted against its one slot, and with Date faked recover() waited
 * forever: boards-job.pglite.test.ts hung its whole roster block in CI that way.
 */

let h: Awaited<ReturnType<typeof startPglitePrisma>>;

beforeAll(async () => {
  h = await startPglitePrisma('CREATE TABLE t (id int)');
});
afterAll(async () => {
  await h?.stop();
});
afterEach(() => {
  vi.useRealTimers();
});

/** A Postgres protocol 3.0 startup message for user postgres. */
function startupMessage() {
  const params = Buffer.from('user\0postgres\0database\0postgres\0\0');
  const header = Buffer.alloc(8);
  header.writeInt32BE(8 + params.length, 0);
  header.writeInt32BE(196608, 4);
  return Buffer.concat([header, params]);
}

it('reconnects after a client reset, with Date frozen', async () => {
  await h.prisma.$disconnect();
  // Prisma's slot frees a few ticks after it hangs up, and until then a connect is refused or
  // dropped. Only a client that held the slot proves anything: one the server authenticated.
  let held = false;
  for (let attempt = 0; attempt < 50 && !held; attempt++) {
    const client = net.connect(h.port, '127.0.0.1');
    client.on('error', () => undefined);
    client.write(startupMessage());
    held = await new Promise<boolean>((resolve) => {
      client.on('data', (data) => resolve(data[0] === 'R'.charCodeAt(0)));
      client.on('close', () => resolve(false));
      setTimeout(() => resolve(false), 1_000);
    });
    if (held) client.resetAndDestroy();
    else {
      client.destroy();
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
  }
  expect(held, 'a raw client never got the socket slot').toBe(true);

  vi.useFakeTimers({ toFake: ['Date'] });
  await h.recover();
  expect(await h.prisma.$queryRaw`SELECT 1 AS one`).toEqual([{ one: 1 }]);
  // Past recover()'s 10 s deadline, so a slot that is never freed fails with its error, not this.
}, 20_000);
