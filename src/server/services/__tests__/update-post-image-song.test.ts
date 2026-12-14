import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { POST_TITLE_MAX_LENGTH } from '~/server/common/constants';
import type * as Caches from '~/server/redis/caches';
import { updatePostImageSchema } from '~/server/schema/post.schema';
import type * as Blocklist from '~/server/services/blocklist.service';
import type * as HiddenMetaInvalidation from '~/server/services/hidden-meta-invalidation.service';

/**
 * A song's title and remix setting, with the `Image` row in PGlite: each test reads back the
 * metadata as stored, including what another save wrote while this one was in flight.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const mocks = vi.hoisted(() => ({
  throwOnBlockedUserContent: vi.fn(),
  invalidateHiddenImageMetadata: vi.fn(async () => undefined),
  /** Runs once, right after `updatePostImage` reads the row. */
  afterRead: undefined as undefined | (() => Promise<unknown>),
}));

vi.mock('~/server/services/blocklist.service', async (importOriginal) => ({
  ...(await importOriginal<typeof Blocklist>()),
  throwOnBlockedUserContent: mocks.throwOnBlockedUserContent,
}));
vi.mock('~/server/services/hidden-meta-invalidation.service', async (importOriginal) => ({
  ...(await importOriginal<typeof HiddenMetaInvalidation>()),
  invalidateHiddenImageMetadata: mocks.invalidateHiddenImageMetadata,
}));
vi.mock('~/server/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof Caches>();
  const refresh = vi.fn(async () => undefined);
  return {
    ...actual,
    imageMetadataCache: { ...actual.imageMetadataCache, refresh },
    imageMetaCache: { ...actual.imageMetaCache, refresh },
    userPostCountCache: { ...actual.userPostCountCache, refresh },
  };
});

import { afterPostsPublish, updatePostImage } from '~/server/services/post.service';

const SONG = 9;
const IMAGE = 10;
const VIDEO = 11;
const stored = { duration: 120, bpm: 90, title: 'Old title' };

let db: PGlite;

async function insert(id: number, type: string, metadata: object | null) {
  await db.query(`INSERT INTO "Image" (id, type, metadata) VALUES ($1, $2, $3)`, [
    id,
    type,
    metadata,
  ]);
}
async function storedRow(id: number) {
  return (
    await db.query<{ metadata: Record<string, unknown> | null; hideMeta: boolean }>(
      `SELECT metadata, "hideMeta" FROM "Image" WHERE id = $1`,
      [id]
    )
  ).rows[0];
}
const storedMetadata = async (id = SONG) => (await storedRow(id)).metadata;

/**
 * An arbitrary metadata key another writer sets on the song meanwhile, merged into the stored
 * metadata the way any concurrent metadata write is. No song writer owns `otherKey`.
 */
const writeOtherKey = (value: number) =>
  db.query(
    `UPDATE "Image" SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('otherKey', $1::int) WHERE id = $2`,
    [value, SONG]
  );

beforeAll(async () => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE "Image" (
      id int PRIMARY KEY, type text NOT NULL, metadata jsonb,
      "hideMeta" boolean NOT NULL DEFAULT false, "postId" int NOT NULL DEFAULT 1
    );
    CREATE TABLE "Post" (id int PRIMARY KEY, "publishedAt" timestamp);
  `);
});
afterAll(() => db.close());

beforeEach(async () => {
  vi.clearAllMocks();
  mocks.afterRead = undefined;
  mocks.throwOnBlockedUserContent.mockResolvedValue(undefined);
  await db.exec(`DELETE FROM "Image"; DELETE FROM "Post"; INSERT INTO "Post" VALUES (1, NULL);`);
  await insert(SONG, 'audio', stored);
  await insert(IMAGE, 'image', { width: 1, height: 1, title: 'kept' });
  await insert(VIDEO, 'video', { width: 1, height: 1 });

  dbMock.dbWrite.image.findUniqueOrThrow.mockImplementation((async ({
    where,
  }: {
    where: { id: number };
  }) => {
    const { rows } = await db.query<{ type: string; hideMeta: boolean; metadata: unknown }>(
      `SELECT type, "hideMeta", metadata FROM "Image" WHERE id = $1`,
      [where.id]
    );
    if (!rows[0]) throw new Error('not found');
    const hook = mocks.afterRead;
    mocks.afterRead = undefined;
    await hook?.();
    return {
      ...rows[0],
      ingestion: 'Scanned',
      blockedFor: null,
      nsfwLevel: 1,
      meta: null,
    };
  }) as never);
  // Applies the columns these tests read, as Prisma would.
  dbMock.dbWrite.image.update.mockImplementation((async ({
    where,
    data,
  }: {
    where: { id: number };
    data: { hideMeta?: boolean; metadata?: object };
  }) => {
    if (data.hideMeta !== undefined)
      await db.query(`UPDATE "Image" SET "hideMeta" = $1 WHERE id = $2`, [data.hideMeta, where.id]);
    if (data.metadata !== undefined)
      await db.query(`UPDATE "Image" SET metadata = $1 WHERE id = $2`, [data.metadata, where.id]);
    return { id: where.id, url: 'u', userId: 5, name: null, type: 'audio' };
  }) as never);
  const INT4_OID = 23;
  dbMock.dbWrite.$executeRaw.mockImplementation((async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const sql = Prisma.sql(strings, ...values);
    const paramTypes = sql.values.map((v) => (Number.isInteger(v) ? INT4_OID : 0));
    return (await db.query(sql.text, sql.values, { paramTypes })).affectedRows ?? 0;
  }) as never);
  dbMock.dbWrite.$queryRaw.mockImplementation((async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    const sql = Prisma.sql(strings, ...values);
    return (await db.query(sql.text, sql.values)).rows;
  }) as never);
  // The post's images, for a publish.
  dbMock.dbWrite.image.findMany.mockImplementation(
    (async () => (await db.query<{ id: number }>(`SELECT id FROM "Image"`)).rows) as never
  );
});

/** Through the procedure's own input schema, as the router hands it over. */
const update = (input: Record<string, unknown>, id = SONG) =>
  updatePostImage(updatePostImageSchema.parse({ id, ...input }));

describe("updatePostImage — a song's title and remix setting", () => {
  it('stores the trimmed title in the song metadata, keeping its other fields', async () => {
    await update({ title: '  Night Drive  ' });

    expect(await storedMetadata()).toEqual({ ...stored, title: 'Night Drive' });
    // Not an Image column: Prisma rejects an update that names one.
    expect(dbMock.dbWrite.image.update.mock.calls[0][0].data).not.toHaveProperty('title');
  });

  // The title is scanned with the song's lyrics (TrackLyrics), so a committed one is scanned again.
  it("sends the song's lyrics and committed title to be scanned again", async () => {
    dbMock.dbWrite.trackLyrics.findUnique.mockResolvedValue({ text: 'la la' } as never);

    await update({ title: 'Night Drive', scanTitle: true });

    await vi.waitFor(() =>
      expect(dbMock.dbWrite.entityModeration.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { entityType_entityId: { entityType: 'TrackLyrics', entityId: SONG } },
        })
      )
    );
  });

  // The editor saves a draft's title as it is typed; the server scans a title once per change, when
  // it is committed (blur), at publish, or on any save once the song is public.
  describe('when the title is scanned', () => {
    const scans = () =>
      dbMock.dbWrite.entityModeration.upsert.mock.calls.filter(
        ([args]) =>
          (args as { where: { entityType_entityId: { entityType: string } } }).where
            .entityType_entityId.entityType === 'TrackLyrics'
      );
    // The scan is not awaited: let a submitted one land before counting.
    const settled = async (count: number) => {
      await vi.waitFor(() => expect(scans()).toHaveLength(count));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(scans()).toHaveLength(count);
    };
    const publish = async () => {
      await db.exec(`UPDATE "Post" SET "publishedAt" = '2026-12-01' WHERE id = 1`);
      await afterPostsPublish([{ postId: 1, userId: 5 }]);
    };

    beforeEach(() => {
      dbMock.dbWrite.trackLyrics.findUnique.mockResolvedValue({ text: 'la la' } as never);
      // The submit's pending row, written as Prisma answers it.
      dbMock.dbWrite.entityModeration.upsert.mockResolvedValue({} as never);
    });

    it('does not scan a draft title saved while typing', async () => {
      await update({ title: 'Night' });
      await update({ title: 'Night Dr' });
      await settled(0);
      expect(await storedMetadata()).toEqual({ ...stored, title: 'Night Dr' });
    });

    it('scans a draft title once when it is committed', async () => {
      await update({ title: 'Night' });
      await update({ title: 'Night Drive', scanTitle: true });
      await update({ title: 'Night Drive', scanTitle: true });
      await settled(1);
    });

    it('scans a title never committed once, at publish', async () => {
      await update({ title: 'Night Drive' });
      await publish();
      await settled(1);
    });

    it('does not scan again at publish a title already scanned', async () => {
      await update({ title: 'Night Drive', scanTitle: true });
      await settled(1);
      await publish();
      await settled(1);
    });

    it('scans a title saved on a published song, once per change', async () => {
      await db.exec(`UPDATE "Post" SET "publishedAt" = '2026-12-01' WHERE id = 1`);
      await update({ title: 'Night Drive' });
      await update({ title: 'Night Drive' });
      await settled(1);
    });

    // A save that read the post as a draft, whose title lands after a publish scanned the old one.
    it('scans a title whose save read the post before a publish that landed first', async () => {
      mocks.afterRead = publish;
      await update({ title: 'Night Drive' });
      await settled(2);
      expect(await storedMetadata()).toMatchObject({ scannedTitle: 'Night Drive' });
    });

    // Nothing records a submit that threw, so the title is left for the next save or publish.
    it('leaves a title whose scan submit threw unclaimed, so the publish scans it', async () => {
      dbMock.dbWrite.trackLyrics.findUnique.mockRejectedValueOnce(new Error('connection reset'));
      await update({ title: 'Night Drive', scanTitle: true });
      await vi.waitFor(async () =>
        expect(await storedMetadata()).not.toHaveProperty('scannedTitle')
      );
      await publish();
      await settled(1);
    });
  });

  // Before the handler's re-rate: a song with no lyrics loses the title's verdict with its title.
  it('drops the title verdict of a song without lyrics when its title is cleared', async () => {
    dbMock.dbWrite.trackLyrics.findUnique.mockResolvedValue(null);

    await update({ title: '   ' });

    expect(dbMock.dbWrite.entityModeration.deleteMany).toHaveBeenCalledWith({
      where: { entityType: 'TrackLyrics', entityId: SONG },
    });
  });

  it('keeps the verdict of a song with lyrics, which still rates them', async () => {
    dbMock.dbWrite.trackLyrics.findUnique.mockResolvedValue({ imageId: SONG } as never);

    await update({ title: '   ' });

    expect(dbMock.dbWrite.entityModeration.deleteMany).not.toHaveBeenCalled();
  });

  it('clears the title when it is emptied', async () => {
    await update({ title: '   ' });

    expect(await storedMetadata()).toEqual({ duration: 120, bpm: 90 });
  });

  it('refuses a title longer than a post title', () => {
    expect(() => update({ title: 'x'.repeat(POST_TITLE_MAX_LENGTH + 1) })).toThrow();
  });

  it('refuses a title the blocked-content check rejects, writing nothing', async () => {
    mocks.throwOnBlockedUserContent.mockRejectedValue(new Error('blocked'));

    await expect(update({ title: 'bad words' })).rejects.toThrow('blocked');
    expect(mocks.throwOnBlockedUserContent).toHaveBeenCalledWith('bad words', expect.anything());
    expect(dbMock.dbWrite.image.update).not.toHaveBeenCalled();
    expect(await storedMetadata()).toEqual(stored);
  });

  it('stores allowRemix: false in the song metadata', async () => {
    await update({ allowRemix: false });

    expect(await storedMetadata()).toEqual({ ...stored, allowRemix: false });
    expect(dbMock.dbWrite.image.update.mock.calls[0][0].data).not.toHaveProperty('allowRemix');
  });

  it.each([
    ['image', IMAGE],
    ['video', VIDEO],
  ])('refuses a title or remix setting on an %s', async (_, id) => {
    const before = await storedMetadata(id);

    await expect(update({ title: 'x' }, id)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(update({ allowRemix: false }, id)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(dbMock.dbWrite.image.update).not.toHaveBeenCalled();
    expect(await storedMetadata(id)).toEqual(before);
  });

  it('updates an image as before when neither field is sent', async () => {
    await update({ hideMeta: true }, IMAGE);

    expect(await storedRow(IMAGE)).toEqual({
      metadata: { width: 1, height: 1, title: 'kept' },
      hideMeta: true,
    });
    expect(mocks.throwOnBlockedUserContent).not.toHaveBeenCalled();
  });

  it('never writes metadata carried in the input, even past the input schema', async () => {
    await updatePostImage({
      id: IMAGE,
      hideMeta: true,
      metadata: { blockProvenance: { forged: true } },
    } as never);

    expect(await storedRow(IMAGE)).toEqual({
      metadata: { width: 1, height: 1, title: 'kept' },
      hideMeta: true,
    });
  });
});

describe('updatePostImage — overlapping saves on one song', () => {
  it('keeps a remix setting saved while a title save waits on its content check', async () => {
    mocks.throwOnBlockedUserContent.mockImplementationOnce(async () => {
      await update({ allowRemix: false });
    });

    await update({ title: 'Night Drive' });

    expect(await storedMetadata()).toEqual({
      ...stored,
      title: 'Night Drive',
      allowRemix: false,
    });
  });

  it('keeps a metadata key written between a title save reading the row and writing it', async () => {
    mocks.afterRead = () => writeOtherKey(42);

    await update({ title: 'Night Drive' });

    expect(await storedMetadata()).toEqual({ ...stored, title: 'Night Drive', otherKey: 42 });
  });

  it('keeps a title cleared and a metadata key written while a remix save is in flight', async () => {
    mocks.afterRead = async () => {
      await writeOtherKey(43);
      await update({ title: '' });
    };

    await update({ allowRemix: true });

    expect(await storedMetadata()).toEqual({
      duration: 120,
      bpm: 90,
      allowRemix: true,
      otherKey: 43,
    });
  });

  it('keeps a title and a metadata key written while a hide-prompt toggle is in flight', async () => {
    mocks.afterRead = async () => {
      await writeOtherKey(44);
      await update({ title: 'Night Drive' });
    };

    await update({ hideMeta: true });

    expect(await storedRow(SONG)).toEqual({
      metadata: { ...stored, title: 'Night Drive', otherKey: 44 },
      hideMeta: true,
    });
  });
});
