import net from 'node:net';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';

/**
 * recover() after a client resets its connection instead of closing it. pglite-socket 0.1.6 then
 * keeps the dead connection counted against its one slot, and with timers faked recover() waited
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

/**
 * Takes the socket's one slot with a raw client and resets it. Prisma's slot frees a few ticks
 * after it hangs up, and until then a connect is refused or dropped; only a client the server
 * authenticated held the slot.
 */
async function resetAClientHoldingTheSlot() {
  await h.prisma.$disconnect();
  for (let attempt = 0; attempt < 50; attempt++) {
    const client = net.connect(h.port, '127.0.0.1');
    client.on('error', () => undefined);
    client.write(startupMessage());
    const held = await new Promise<boolean>((resolve) => {
      client.on('data', (data) => resolve(data[0] === 'R'.charCodeAt(0)));
      client.on('close', () => resolve(false));
      setTimeout(() => resolve(false), 1_000);
    });
    if (held) return client.resetAndDestroy();
    client.destroy();
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error('a raw client never got the socket slot');
}

it.each([
  ['Date', { toFake: ['Date'] }],
  [
    'setTimeout, Date and performance',
    { toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] },
  ],
] as const)(
  'reconnects after a client reset, with %s faked',
  async (_, fakes) => {
    await resetAClientHoldingTheSlot();
    vi.useFakeTimers({ toFake: [...fakes.toFake] });
    await h.recover();
    vi.useRealTimers();
    expect(await h.prisma.$queryRaw`SELECT 1 AS one`).toEqual([{ one: 1 }]);
  },
  // Past recover()'s 10 s deadline, so a slot that is never freed fails with its error.
  20_000
);

// Last: it leaves the socket unusable. vitest's default fakes setImmediate, which the socket runs
// on, so the reset is never processed and nothing can free the slot. What is pinned is that
// recover() then fails at its deadline instead of hanging, whatever clock the test fakes.
it('fails at its deadline, not never, when the slot cannot be freed', async () => {
  await resetAClientHoldingTheSlot();
  vi.useFakeTimers();
  await expect(h.recover()).rejects.toThrow('pglite socket never released the previous connection');
}, 20_000);
