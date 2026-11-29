import { PGlite } from '@electric-sql/pglite';
import { readFileSync } from 'fs';
import path from 'path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as FliptClient from '~/server/flipt/client';

/**
 * `addOnce` on the real idempotency keys: the Postgres path against the real migration in PGlite,
 * and the sysRedis path the flag leaves in place (an in-memory map). Only the boundaries are fakes:
 * Flipt, sysRedis, the database.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const h = vi.hoisted(() => ({ isFlipt: vi.fn(async () => false) }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: h.isFlipt,
}));

const { addOnce } = await import('~/server/services/idempotent-add');

const MIGRATION = readFileSync(
  path.resolve(
    __dirname,
    '../../../../packages/civitai-db-schema/prisma/migrations/20271119120000_idempotency_key/migration.sql'
  ),
  'utf8'
);

let pg: PGlite;
const db = pgliteKysely(() => pg);
const sys = new Map<string, string>();

beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(MIGRATION);
});
afterAll(async () => {
  await pg?.close();
});

beforeEach(async () => {
  vi.clearAllMocks();
  sys.clear();
  await pg.exec('DELETE FROM "IdempotencyKey"');
  redisMock.sysRedis.set.mockReset().mockImplementation((async (
    key: string,
    value: string,
    opts?: { NX?: boolean }
  ) => {
    if (opts?.NX && sys.has(key)) return null;
    sys.set(key, value);
    return 'OK';
  }) as never);
  redisMock.sysRedis.get
    .mockReset()
    .mockImplementation((async (key: string) => sys.get(key) ?? null) as never);
  redisMock.sysRedis.del
    .mockReset()
    .mockImplementation((async (key: string) => Number(sys.delete(key))) as never);
  // DEL_IF_VALUE_SCRIPT
  redisMock.sysRedis.eval
    .mockReset()
    .mockImplementation((async (
      _script: string,
      { keys: [key], arguments: [value] }: { keys: string[]; arguments: string[] }
    ) => (sys.get(key) === value ? Number(sys.delete(key)) : 0)) as never);
});

/** A post's images, as the rows `find` checks a stored result against. */
function postRows() {
  const rows = new Set<number>();
  let next = 100;
  return {
    rows,
    find: async (result: string) => (rows.has(Number(result)) ? Number(result) : undefined),
    add: vi.fn(async () => {
      const id = next++;
      rows.add(id);
      return { store: String(id), value: id };
    }),
  };
}

describe.each([
  ['flag off (sysRedis)', false],
  ['flag on (Postgres)', true],
])('addOnce, %s', (_, flagOn) => {
  beforeEach(() => {
    h.isFlipt.mockResolvedValue(flagOn);
  });
  const run = (
    post: ReturnType<typeof postRows>,
    act: () => Promise<{ store: string | null; value: number }> = post.add
  ) =>
    addOnce({ scope: 'post-generated-media', key: '1:2:wf:b', find: post.find, act, deps: { db } });

  it('acts once; a repeat finds the same row', async () => {
    const post = postRows();
    expect(await run(post)).toEqual({ status: 'acted', value: 100 });
    expect(await run(post)).toEqual({ status: 'found', value: 100 });
    expect(post.add).toHaveBeenCalledTimes(1);
  });

  it('acts again once the row it stored is gone, and only once across concurrent repeats', async () => {
    const post = postRows();
    await run(post);
    post.rows.delete(100);
    const [a, b] = await Promise.all([run(post), run(post)]);
    expect([a.status, b.status].sort()).toEqual(['acted', 'pending']);
    expect(post.add).toHaveBeenCalledTimes(2);
    expect(await run(post)).toEqual({ status: 'found', value: 101 });
  });

  it('answers pending while another call is acting', async () => {
    const post = postRows();
    let finish!: () => void;
    const slow = vi.fn(
      () =>
        new Promise<{ store: string; value: number }>((resolve) => {
          finish = () => resolve({ store: '7', value: 7 });
        })
    );
    const first = run(post, slow);
    await vi.waitFor(() => expect(slow).toHaveBeenCalled());
    expect(await run(post)).toEqual({ status: 'pending' });
    finish();
    expect(await first).toEqual({ status: 'acted', value: 7 });
  });

  it('frees the key when the act hands off (store null) or throws', async () => {
    const post = postRows();
    await run(post, async () => ({ store: null, value: 0 }));
    await expect(
      run(post, async () => {
        throw new Error('refused');
      })
    ).rejects.toThrow('refused');
    expect(await run(post)).toEqual({ status: 'acted', value: 100 });
  });
});

describe('addOnce, flag on with the table missing', () => {
  it('answers unavailable and never acts', async () => {
    h.isFlipt.mockResolvedValue(true);
    const missing = new PGlite();
    const act = vi.fn();
    const outcome = await addOnce({
      scope: 'post-generated-media',
      key: 'k',
      find: async () => undefined,
      act,
      deps: { db: pgliteKysely(() => missing) },
    });
    await missing.close();
    expect(outcome).toEqual({ status: 'unavailable' });
    expect(act).not.toHaveBeenCalled();
  });
});
