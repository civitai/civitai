import { PGlite } from '@electric-sql/pglite';
import type { NextApiRequest, NextApiResponse } from 'next';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { IMAGE_WRITE_TABLES_SQL, withholdImageSql } from '~/__tests__/pglite-image-writes';
import { SECOND_REVIEW_KEY } from '@civitai/shared/minor-review-activity';
import { imageMayLeaveSiteSql } from '~/server/common/image-visibility';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const order: string[] = [];
const refresh = vi.fn<(ids: number[]) => Promise<void>>(async () => void order.push('refresh'));

const {
  default: handler,
  holdImages,
  releaseImages,
} = await import('~/server/api-routes/admin/temp/image-review-hold');

let db: PGlite;

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`${IMAGE_WRITE_TABLES_SQL}
    ALTER TABLE "Image" ALTER "updatedAt" TYPE timestamp(3), ADD "tosViolation" boolean NOT NULL DEFAULT false;
    CREATE TABLE "ModActivity" (id serial PRIMARY KEY, "userId" int, "entityType" text,
      activity text, "entityId" int, details jsonb, credential text, "reviewBatchId" text,
      "createdAt" timestamp(3) NOT NULL DEFAULT now());
    CREATE TABLE IF NOT EXISTS "KeyValue" (key text PRIMARY KEY, value jsonb NOT NULL);`);
  const raw = pgliteRaw(db);
  dbMock.dbWrite.$queryRaw.mockImplementation(raw.queryRaw as never);
  dbMock.dbWrite.$executeRaw.mockImplementation(raw.executeRaw as never);
  // A real transaction, so a write that fails takes the others with it.
  dbMock.dbWrite.$transaction.mockImplementation(((run: (tx: unknown) => Promise<unknown>) =>
    db.transaction((tx) => {
      const { queryRaw, executeRaw } = pgliteRaw(tx as unknown as PGlite);
      return run({ $queryRaw: queryRaw, $executeRaw: executeRaw });
    })) as never);
});

beforeEach(async () => {
  vi.clearAllMocks();
  order.length = 0;
  loggingMock.logToAxiom.mockImplementation(async () => void order.push('log'));
  await db.exec(`DELETE FROM "Image"; DELETE FROM "ModActivity"; DELETE FROM "KeyValue";
    INSERT INTO "Image" (id, url, "nsfwLevel", "updatedAt")
    SELECT n, 'u' || n, 4, now() - interval '1 day' FROM generate_series(1, 5) n;`);
});

const write = { dryRun: false, refresh };
const reviewOf = async (id: number) =>
  (await db.query<{ r: string | null }>(`SELECT "needsReview" AS r FROM "Image" WHERE id = ${id}`))
    .rows[0].r;
const markedIds = async () =>
  (
    await db.query<{ id: string }>(
      `SELECT jsonb_object_keys(value) AS id FROM "KeyValue" WHERE key = '${SECOND_REVIEW_KEY}' ORDER BY 1`
    )
  ).rows.map((r) => Number(r.id));
const publicIds = async () => {
  const { text, values } = imageMayLeaveSiteSql('i');
  return (
    await db.query<{ id: number }>(`SELECT i.id FROM "Image" i WHERE ${text} ORDER BY id`, values)
  ).rows.map((r) => r.id);
};
const rule = (activity: string, id = 1, at = 'now()', extra = '') =>
  db.exec(
    `INSERT INTO "ModActivity" ("userId", "entityType", activity, "entityId", "createdAt"${
      extra && ', credential'
    }) VALUES (9, 'image', '${activity}', ${id}, ${at}${extra && `, '${extra}'`})`
  );

describe('holding images for review', () => {
  it('takes the image off public reads, and a release puts it back', async () => {
    expect(await publicIds()).toEqual([1, 2, 3, 4, 5]);
    const held = await holdImages([1, 2], write);
    expect(held.images.map((i) => i.id).sort()).toEqual([1, 2]);
    expect(held.skipped).toEqual([]);
    expect(await publicIds()).toEqual([3, 4, 5]);

    const released = await releaseImages(held.images as never, write);
    expect(released.skipped).toEqual([]);
    expect(await publicIds()).toEqual([1, 2, 3, 4, 5]);
    expect((await db.query(`SELECT 1 FROM "ModActivity"`)).rows).toEqual([]);
  });

  it.each([
    ['already held', `UPDATE "Image" SET "needsReview" = 'tag' WHERE id = 1`],
    ['not scanned', `UPDATE "Image" SET ingestion = 'Pending' WHERE id = 1`],
    ['blocked by reason', `UPDATE "Image" SET "blockedFor" = 'tos' WHERE id = 1`],
    ['blocked by level', `UPDATE "Image" SET "nsfwLevel" = 32 WHERE id = 1`],
  ])('skips an image that is %s', async (_name, sql) => {
    await db.exec(sql);
    const before = await reviewOf(1);
    const { images, skipped } = await holdImages([1, 2], write);
    expect(images.map((i) => i.id)).toEqual([2]);
    expect(skipped).toEqual([1]);
    expect(await reviewOf(1)).toBe(before);
  });

  it.each(['clearMinor', 'minor:false', 'minorQueueAccept', 'minor:true'])(
    'skips an image a moderator ruled on with %s',
    async (activity) => {
      await rule(activity);
      expect((await holdImages([1, 2], write)).skipped).toEqual([1]);
      expect(await reviewOf(1)).toBeNull();
    }
  );

  it('holds an image whose only moderator activity is not a ruling', async () => {
    await rule('setNsfwLevel');
    expect((await holdImages([1], write)).skipped).toEqual([]);
  });

  it('writes nothing for the same call sent twice, and the first list still releases', async () => {
    const first = await holdImages([1], write);
    const second = await holdImages([1], write);
    expect(second).toMatchObject({ images: [], skipped: [1] });
    expect((await releaseImages(first.images as never, write)).skipped).toEqual([]);
    expect((await releaseImages(first.images as never, write)).skipped).toEqual([1]);
    expect(await reviewOf(1)).toBeNull();
  });

  it('writes, logs and refreshes nothing on a dry run', async () => {
    expect((await holdImages([1], { dryRun: true, refresh })).images).toEqual([{ id: 1 }]);
    expect(await reviewOf(1)).toBeNull();
    const { images } = await holdImages([1], write);
    vi.clearAllMocks();
    expect((await releaseImages(images as never, { dryRun: true, refresh })).images).toEqual([
      { id: 1 },
    ]);
    expect(await reviewOf(1)).toBe('minor');
    expect(order.length).toBe(2);
    expect(refresh).not.toHaveBeenCalled();
  });

  it('logs what a release needs before it refreshes anything', async () => {
    const { images } = await holdImages([1], write);
    expect(order).toEqual(['log', 'refresh']);
    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ payload: { action: 'hold', images, skipped: [] } })
    );
    expect(images[0]).toEqual({ id: 1, nsfwLevel: 4, heldAt: expect.any(Number) });
    await releaseImages(images as never, write);
    expect(refresh.mock.calls).toEqual([[[1]], [[1]]]);
  });
});

describe('the second reviewer mark', () => {
  it('is added to the ones there by a hold, and only for the images it held', async () => {
    await holdImages([1], write);
    await db.exec(`UPDATE "Image" SET "needsReview" = 'tag' WHERE id = 3`);
    await holdImages([2, 3], write);
    expect(await markedIds()).toEqual([1, 2]);
  });

  it('goes with a release, and stays on an image the release skips', async () => {
    const { images } = await holdImages([1, 2, 3], write);
    await rule('setNsfwLevel', 2);
    await releaseImages(images.slice(0, 2) as never, write);
    expect(await markedIds()).toEqual([2, 3]);
  });

  it('is not written on a dry run', async () => {
    await holdImages([1], { dryRun: true, refresh });
    expect(await markedIds()).toEqual([]);
    const { images } = await holdImages([1], write);
    await releaseImages(images as never, { dryRun: true, refresh });
    expect(await markedIds()).toEqual([1]);
  });

  it('and the hold or release it belongs to are written together or not at all', async () => {
    const { images } = await holdImages([1], write);
    await db.exec(`ALTER TABLE "KeyValue" RENAME TO "KeyValueGone"`);
    try {
      await expect(holdImages([2], write)).rejects.toThrow();
      await expect(releaseImages(images as never, write)).rejects.toThrow();
    } finally {
      await db.exec(`ALTER TABLE "KeyValueGone" RENAME TO "KeyValue"`);
    }
    expect([await reviewOf(1), await reviewOf(2)]).toEqual(['minor', null]);
    expect(await markedIds()).toEqual([1]);
  });
});

describe('releasing only what the hold still owns', () => {
  it.each([
    ['accepted by a moderator', `UPDATE "Image" SET "needsReview" = NULL WHERE id = 1`, null],
    ['moved to another queue', `UPDATE "Image" SET "needsReview" = 'csam' WHERE id = 1`, 'csam'],
    ['blocked since', `UPDATE "Image" SET "blockedFor" = 'tos' WHERE id = 1`, 'minor'],
    ['being rescanned', `UPDATE "Image" SET ingestion = 'Rescan' WHERE id = 1`, 'minor'],
    [
      'held again for the same review',
      `UPDATE "Image" SET "updatedAt" = "updatedAt" + interval '1 second' WHERE id = 1`,
      'minor',
    ],
    ['re-rated since', `UPDATE "Image" SET "nsfwLevel" = 8 WHERE id = 1`, 'minor'],
    ['withheld by a copy of its file', withholdImageSql(1), 'minor'],
  ])('leaves an image %s', async (_name, sql, expected) => {
    const { images } = await holdImages([1, 2], write);
    await db.exec(sql);
    const released = await releaseImages(images as never, write);
    expect(released.images).toEqual([{ id: 2 }]);
    expect(released.skipped).toEqual([1]);
    expect(await reviewOf(1)).toBe(expected);
  });

  it('leaves an image with a moderator action since, but not one only viewed', async () => {
    const { images } = await holdImages([1, 2], write);
    await rule('setNsfwLevel', 1);
    await rule('view', 2, 'now()', 'web');
    const released = await releaseImages(images as never, write);
    expect(released).toMatchObject({ images: [{ id: 2 }], skipped: [1] });
  });

  it('releases an image whose moderator action came before the hold', async () => {
    await rule('setNsfwLevel', 1, `now() - interval '1 hour'`);
    const { images } = await holdImages([1], write);
    expect((await releaseImages(images as never, write)).skipped).toEqual([]);
  });
});

describe('the request', () => {
  const TEST_TOKEN = 'test-webhook-token';
  const call = async (req: Partial<NextApiRequest>) => {
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn().mockReturnThis(),
      on: vi.fn(),
      once: vi.fn(),
      setHeader: vi.fn(),
    };
    await (handler as (q: NextApiRequest, s: NextApiResponse) => Promise<void>)(
      {
        method: 'POST',
        url: '/api/admin/temp/image-review-hold',
        headers: { authorization: `Bearer ${TEST_TOKEN}` },
        query: {},
        ...req,
      } as unknown as NextApiRequest,
      res as unknown as NextApiResponse
    );
    return res.status.mock.calls[0][0] as number;
  };
  const body = { action: 'hold', ids: [1], dryRun: false };

  it.each([
    ['a call without the token', { headers: {}, body }, 401],
    ['a GET', { method: 'GET', body }, 405],
    ['a query string', { url: '/api/admin/temp/image-review-hold?token=x', body }, 400],
    [
      'more than 50 ids',
      { body: { ...body, ids: Array.from({ length: 51 }, (_, i) => i + 1) } },
      400,
    ],
  ])('refuses %s', async (_name, req, status) => {
    expect(await call(req as never)).toBe(status);
    expect(await reviewOf(1)).toBeNull();
  });

  it('writes only when dryRun is false', async () => {
    expect(await call({ body: { action: 'hold', ids: [1] } })).toBe(200);
    expect(await reviewOf(1)).toBeNull();
    dbMock.dbWrite.$queryRaw.mockClear();
    expect(await call({ body })).toBe(200);
    expect(await reviewOf(1)).toBe('minor');
    // The post caches are refreshed too: the default refresh looks up the image's post.
    const sql = dbMock.dbWrite.$queryRaw.mock.calls.map(([q]) =>
      String((q as string[]).join?.(''))
    );
    expect(sql.some((q) => q.includes('SELECT DISTINCT "postId"'))).toBe(true);
  });
});
