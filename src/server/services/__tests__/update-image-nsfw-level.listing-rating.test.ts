import { globSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';
import type * as Caches from '~/server/redis/caches';
import type * as ReDerive from '~/server/services/blocks/app-listing-rating-rederive.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { NsfwLevel } from '~/server/common/enums';

// Which writes of an image's level reach the store-listing rating re-derive: a moderator's
// own decision does; a user's vote and a Knights consensus do not.

const reDerive = vi.fn<typeof ReDerive.reDeriveListingRatingsForModeratedImage>(async () => []);

// A Knights consensus (`writeKnightsLevel`) and a lower rating write in SQL, run here on PGlite.
const holder = vi.hoisted(() => ({ pg: null as unknown as PGlite }));
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => holder.pg);
  return { kyselyRead: db, kyselyWrite: db };
});

vi.mock('~/server/services/blocks/app-listing-rating-rederive.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ReDerive>()),
  reDeriveListingRatingsForModeratedImage: (
    ...a: Parameters<typeof ReDerive.reDeriveListingRatingsForModeratedImage>
  ) => reDerive(...a),
}));

const bustCachesForPosts = vi.fn(async (_postIds: number | number[]) => undefined);
vi.mock('~/server/services/post.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  bustCachesForPosts: (postIds: number | number[]) => bustCachesForPosts(postIds),
}));

vi.mock('~/server/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof Caches>();
  return {
    ...actual,
    refreshThumbnailCache: vi.fn(() => Promise.resolve()),
    imageMetadataCache: { ...actual.imageMetadataCache, refresh: vi.fn(() => Promise.resolve()) },
  };
});

vi.mock('../../../../event-engine-common/services/metrics', () => ({
  MetricService: class {
    fetch = vi.fn();
  },
}));
vi.mock('../../../../event-engine-common/feeds', () => ({ ImagesFeed: class {} }));
vi.mock('../../../../event-engine-common/services/cache', () => ({ CacheService: class {} }));

vi.mock('~/env/server', () => ({
  env: new Proxy({ LOGGING: [] as string[] } as Record<string, unknown>, {
    get: (target, prop) => {
      if (prop in target) return target[prop as string];
      if (typeof prop === 'string' && (prop.endsWith('_URL') || prop.endsWith('_ENDPOINT')))
        return 'https://test:test@localhost:5432/test';
      if (
        typeof prop === 'string' &&
        /(_CONCURRENCY|_LIMIT|_MS|_PORT|_TIMEOUT|_MAX|_SIZE|_COUNT)$/.test(prop)
      )
        return 1;
      return undefined;
    },
  }),
}));

vi.mock('~/server/search-index', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  imagesMetricsSearchIndex: { queueUpdate: vi.fn() },
}));
vi.mock('~/server/games/new-order/utils', async (importOriginal) => {
  const reset = { reset: vi.fn(() => Promise.resolve()) };
  return {
    ...(await importOriginal<Record<string, unknown>>()),
    poolCounters: {
      Knight: { a: [reset], b: [reset] },
      Templar: { a: [reset], b: [reset] },
    },
  };
});

const { updateImageNsfwLevel, setImagesNsfwLevel } = await import('../image.service');

beforeAll(async () => {
  holder.pg = new PGlite();
  await holder.pg.exec(CSAM_LINK_TABLES_SQL);
  await holder.pg.exec(`
    CREATE TYPE "ImageIngestionStatus" AS ENUM
      ('Pending', 'Scanned', 'Error', 'Blocked', 'NotFound', 'PendingManualAssignment', 'Rescan');
    CREATE TYPE "MediaType" AS ENUM ('image', 'video', 'audio');
    CREATE TABLE "Image" (
      id int PRIMARY KEY, url text NOT NULL DEFAULT 'key', type "MediaType" NOT NULL DEFAULT 'image',
      "mimeType" text, ingestion "ImageIngestionStatus" NOT NULL, "needsReview" text,
      "blockedFor" text, minor boolean NOT NULL DEFAULT false, "nsfwLevel" int NOT NULL,
      "userId" int NOT NULL DEFAULT 7, "acceptableMinor" boolean NOT NULL DEFAULT false,
      "pHash" bigint, "postId" int, metadata jsonb, "nsfwLevelLocked" boolean NOT NULL DEFAULT false,
      "updatedAt" timestamp, "modelRestricted" boolean NOT NULL DEFAULT false,
      poi boolean NOT NULL DEFAULT false, "tosViolation" boolean NOT NULL DEFAULT false
    );
    ${WITHHELD_TABLES_SQL}
    ALTER TABLE "User" ADD COLUMN "deletedAt" timestamp;
    ALTER TABLE "Model" ADD COLUMN status text, ADD COLUMN "deletedAt" timestamp;
    ALTER TABLE "ModelVersion" ADD COLUMN status text;
    CREATE TABLE "KnightsQueueItem" (id int PRIMARY KEY, "imageId" int, status text, "minRank" text,
      "resolvedValue" text, reason text,
        "questionKey" text NOT NULL DEFAULT 'knights.image.nsfwLevel');
    CREATE TABLE "KnightsVote" ("itemId" int, stage text, answer text, weight float, "blockReason" text);
    CREATE TABLE "ModActivity" (id serial PRIMARY KEY, "userId" int, "entityType" text, activity text,
      "entityId" int, details jsonb);
  `);
});
afterAll(() => holder.pg.close());

/** An unmarked, unlocked R image on no post: what a Knights consensus may write. */
const seedKnightsRow = async () => {
  await holder.pg.exec(`TRUNCATE "Image"; TRUNCATE "ModActivity";`);
  await holder.pg.query(
    `INSERT INTO "Image" (id, ingestion, "nsfwLevel") VALUES ($1, 'Scanned', ${NsfwLevel.R})`,
    [IMAGE_ID]
  );
};
const { setSongReRater } = await import('../audio-scan/song-rating');

const IMAGE_ID = 7301;
const MOD = 9001;
const USER = 4242;

type Row = { ingestion: string; nsfwLevel: number; blockedFor: string | null };

/** The primary row a lower rating writes. */
const seedRow = (row: Row, id = IMAGE_ID) =>
  holder.pg.query(
    `INSERT INTO "Image" (id, ingestion, "nsfwLevel", "blockedFor") VALUES ($1, $2, $3, $4)
     ON CONFLICT (id) DO UPDATE SET ingestion = $2, "nsfwLevel" = $3, "blockedFor" = $4`,
    [id, row.ingestion, row.nsfwLevel, row.blockedFor]
  );
const levelOf = async (id = IMAGE_ID) =>
  (
    await holder.pg.query<{ nsfwLevel: number }>(`SELECT "nsfwLevel" FROM "Image" WHERE id = $1`, [
      id,
    ])
  ).rows[0]?.nsfwLevel;

beforeEach(async () => {
  vi.clearAllMocks();
  await holder.pg.exec(`DELETE FROM "Image"`);
  await seedRow({ ingestion: 'Scanned', nsfwLevel: NsfwLevel.R, blockedFor: null });
  dbMock.dbWrite.image.findUnique.mockResolvedValue({
    metadata: {},
    postId: null,
    nsfwLevel: NsfwLevel.R,
  } as never);
  // A replica that has not caught up still holds an older level: reading it would be wrong.
  dbMock.dbRead.image.findUnique.mockResolvedValue({
    metadata: {},
    postId: null,
    nsfwLevel: NsfwLevel.X,
  } as never);
});

describe('updateImageNsfwLevel → listing rating re-derive', () => {
  it('a moderator’s re-rate hands the hook the image, its PREVIOUS level and the moderator', async () => {
    let levelAtHook: number | undefined;
    reDerive.mockImplementationOnce(async () => {
      levelAtHook = await levelOf();
      return [];
    });
    const level = await updateImageNsfwLevel({
      csamReview: true,
      id: IMAGE_ID,
      nsfwLevel: NsfwLevel.PG13,
      userId: MOD,
      isModerator: true,
    } as never);

    expect(level).toBe(NsfwLevel.PG13);
    expect(reDerive).toHaveBeenCalledTimes(1);
    expect(reDerive).toHaveBeenCalledWith({
      imageId: IMAGE_ID,
      previousNsfwLevel: NsfwLevel.R,
      actorUserId: MOD,
    });
    // After the image write, so the hook reads the new level.
    expect(levelAtHook).toBe(NsfwLevel.PG13);
  });

  it('a Knights consensus locks through the moderator branch but does not reach the hook', async () => {
    await seedKnightsRow();
    await updateImageNsfwLevel({
      csamReview: true,
      id: IMAGE_ID,
      nsfwLevel: NsfwLevel.PG13,
      userId: MOD,
      isModerator: true,
      activity: 'setNsfwLevelKono',
    } as never);

    const written = await holder.pg.query<{ nsfwLevel: number; nsfwLevelLocked: boolean }>(
      `SELECT "nsfwLevel", "nsfwLevelLocked" FROM "Image" WHERE id = $1`,
      [IMAGE_ID]
    );
    expect(written.rows).toEqual([{ nsfwLevel: NsfwLevel.PG13, nsfwLevelLocked: true }]);
    expect((await holder.pg.query(`SELECT 1 FROM "ModActivity"`)).rows).toHaveLength(1);
    expect(reDerive).not.toHaveBeenCalled();
  });

  it('a user’s rating vote does not reach the hook', async () => {
    dbMock.dbWrite.image.findFirst.mockResolvedValue({
      nsfwLevel: NsfwLevel.R,
      userId: USER,
      nsfwLevelLocked: true,
    } as never);

    await updateImageNsfwLevel({
      csamReview: true,
      id: IMAGE_ID,
      nsfwLevel: NsfwLevel.PG13,
      userId: USER,
      isModerator: false,
    } as never);

    expect(reDerive).not.toHaveBeenCalled();
  });
});

describe('updateImageNsfwLevel → version showcase cache', () => {
  it('a moderator’s re-rate refreshes the caches of the image’s post, after the write', async () => {
    dbMock.dbWrite.image.findUnique.mockResolvedValue({
      metadata: {},
      postId: 55,
      nsfwLevel: NsfwLevel.PG,
    } as never);
    let levelAtBust: number | undefined;
    bustCachesForPosts.mockImplementationOnce((async () => {
      levelAtBust = await levelOf();
    }) as never);

    await updateImageNsfwLevel({
      csamReview: true,
      id: IMAGE_ID,
      nsfwLevel: NsfwLevel.X,
      userId: MOD,
      isModerator: true,
    } as never);

    expect(bustCachesForPosts).toHaveBeenCalledWith(55);
    expect(levelAtBust).toBe(NsfwLevel.X);
  });

  it('an image with no post has no showcase to refresh', async () => {
    await updateImageNsfwLevel({
      csamReview: true,
      id: IMAGE_ID,
      nsfwLevel: NsfwLevel.X,
      userId: MOD,
      isModerator: true,
    } as never);

    expect(bustCachesForPosts).not.toHaveBeenCalled();
  });
});

// A song's level includes its own cover's (docs/features/music.md "A song's rating").
describe('updateImageNsfwLevel → the song a cover belongs to', () => {
  const rerate = vi.fn<(songId: number, options?: { lower?: boolean }) => Promise<void>>(
    async () => undefined
  );
  const SONG = 7302;

  beforeEach(async () => {
    await seedKnightsRow();
    setSongReRater(rerate);
    dbMock.dbWrite.track.findUnique.mockResolvedValue({ imageId: SONG } as never);
  });

  // A moderator's rating can bring the song down with its cover; a Knights vote only raises it.
  it.each([
    ['a moderator', undefined, [SONG, { lower: true }]],
    ['a Knights consensus', 'setNsfwLevelKono', [SONG]],
  ])('re-rates the song when %s rates its own cover', async (_, activity, args) => {
    await updateImageNsfwLevel({
      csamReview: true,
      id: IMAGE_ID,
      nsfwLevel: NsfwLevel.X,
      userId: MOD,
      isModerator: true,
      activity,
    } as never);

    expect(dbMock.dbWrite.track.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { coverImageId: IMAGE_ID } })
    );
    expect(rerate).toHaveBeenCalledTimes(1);
    expect(rerate).toHaveBeenCalledWith(...args);
  });

  it('re-rates the song only upward when a moderator blocks its cover', async () => {
    await updateImageNsfwLevel({
      csamReview: true,
      id: IMAGE_ID,
      nsfwLevel: NsfwLevel.Blocked,
      userId: MOD,
      isModerator: true,
    } as never);

    expect(rerate).toHaveBeenCalledExactlyOnceWith(SONG);
  });

  it('leaves songs alone for an image in a post, which is no song cover', async () => {
    dbMock.dbWrite.image.findUnique.mockResolvedValue({
      metadata: {},
      postId: 55,
      nsfwLevel: NsfwLevel.PG,
    } as never);

    await updateImageNsfwLevel({
      csamReview: true,
      id: IMAGE_ID,
      nsfwLevel: NsfwLevel.X,
      userId: MOD,
      isModerator: true,
    } as never);

    expect(rerate).not.toHaveBeenCalled();
  });
});

describe('who can move a listing rating by re-rating an image', () => {
  it('the hook has exactly one caller: the moderator branch above', () => {
    const root = path.resolve(__dirname, '../../../..');
    const callers = globSync('src/**/*.{ts,tsx}', { cwd: root })
      .map((f) => f.split(path.sep).join('/'))
      .filter((f) => !/\.test\.tsx?$/.test(f))
      .filter((f) => statSync(path.join(root, f)).isFile())
      .filter((f) =>
        readFileSync(path.join(root, f), 'utf8').includes('reDeriveListingRatingsForModeratedImage')
      )
      .sort();

    // The scan pipeline, user votes and owner raises write `Image.nsfwLevel` elsewhere and
    // must not appear here; neither may a second call site appear unreviewed.
    expect(callers).toEqual([
      'src/server/services/blocks/app-listing-rating-rederive.service.ts',
      'src/server/services/image.service.ts',
    ]);
  });
});

describe("policy: a rating write doesn't move a blocked row's level; re-blocking to 32 is allowed", () => {
  const MARKED: [string, Row][] = [
    ['ingestion Blocked', { ingestion: 'Blocked', nsfwLevel: NsfwLevel.R, blockedFor: null }],
    ['the Blocked level', { ingestion: 'Scanned', nsfwLevel: NsfwLevel.Blocked, blockedFor: null }],
    ['a block reason', { ingestion: 'Error', nsfwLevel: NsfwLevel.R, blockedFor: 'moderated' }],
  ];
  const CLEAN: Row = { ingestion: 'Scanned', nsfwLevel: NsfwLevel.R, blockedFor: null };

  describe('a moderator rating (the mod api-route and image.controller)', () => {
    const seed = async (row: Row) => {
      await seedRow(row);
      dbMock.dbWrite.image.findUnique.mockResolvedValue({
        metadata: {},
        postId: null,
        nsfwLevel: row.nsfwLevel,
      } as never);
    };
    const rate = (nsfwLevel: number, skipBlocked?: boolean) =>
      updateImageNsfwLevel({
        csamReview: true,
        id: IMAGE_ID,
        nsfwLevel,
        userId: MOD,
        isModerator: true,
        skipBlocked,
      } as never);

    it.each(MARKED)('is refused when the row carries %s', async (_, row) => {
      await seed(row);

      await expect(rate(NsfwLevel.PG13)).rejects.toThrow('This image is blocked');
      expect(reDerive).not.toHaveBeenCalled();
    });

    it.each(MARKED)(
      "is skipped for a moderator's Knights vote when the row carries %s",
      async (_, row) => {
        await seed(row);

        await expect(rate(NsfwLevel.PG13, true)).resolves.toBe(row.nsfwLevel);
        expect(reDerive).not.toHaveBeenCalled();
      }
    );

    it('re-blocking it to 32 is written', async () => {
      await seed(MARKED[0][1]);

      await expect(rate(NsfwLevel.Blocked)).resolves.toBe(NsfwLevel.Blocked);
    });

    it('control: an unmarked row takes the rating', async () => {
      await seed(CLEAN);

      await expect(rate(NsfwLevel.PG13)).resolves.toBe(NsfwLevel.PG13);
      expect(await levelOf()).toBe(NsfwLevel.PG13);
    });
  });

  describe('a batch of moderator ratings (the image.setNsfwLevel endpoint)', () => {
    const BLOCKED_ID = IMAGE_ID + 1;
    const rows = [
      { id: IMAGE_ID, ...CLEAN },
      { id: BLOCKED_ID, ...MARKED[1][1] },
      { id: IMAGE_ID + 2, ...CLEAN },
    ];
    beforeEach(async () => {
      dbMock.dbWrite.image.findMany.mockResolvedValue(rows as never);
      for (const { id, ...row } of rows) await seedRow(row, id);
    });
    const rateAll = (nsfwLevel: number) =>
      setImagesNsfwLevel({
        items: rows.map((row) => ({ imageId: row.id, nsfwLevel })),
        userId: MOD,
        csamReview: true,
      });

    it('refuses the whole batch before any write, naming the blocked image', async () => {
      await expect(rateAll(NsfwLevel.PG13)).rejects.toThrow(`Nothing was changed: ${BLOCKED_ID}.`);
      expect(await levelOf(IMAGE_ID)).toBe(NsfwLevel.R);
      expect(await levelOf(IMAGE_ID + 2)).toBe(NsfwLevel.R);
      expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
    });

    // A block that lands after the batch's check: the write's own guard refuses that item.
    it('a block landing mid-batch names the refused image and the ones already written', async () => {
      // The batch read sees every row clean; the primary row of the second carries the block.
      dbMock.dbWrite.image.findMany.mockResolvedValue(
        rows.map((row) => ({ ...row, ...CLEAN })) as never
      );

      await expect(rateAll(NsfwLevel.PG13)).rejects.toThrow(
        `Image ${BLOCKED_ID} is blocked: lift the block before rating it. Already rated: ${IMAGE_ID}.`
      );
      expect(await levelOf(IMAGE_ID)).toBe(NsfwLevel.PG13);
      expect(await levelOf(BLOCKED_ID)).toBe(NsfwLevel.Blocked);
      expect(await levelOf(IMAGE_ID + 2)).toBe(NsfwLevel.R);
    });

    // An exchanged token names an image the hub never looks up, so this is what it gets for one that is gone.
    it('refuses an image that does not exist, writing nothing and naming only the id it was sent', async () => {
      const missing = IMAGE_ID + 50;
      dbMock.dbWrite.image.findMany.mockResolvedValue([] as never);
      await expect(
        setImagesNsfwLevel({
          items: [{ imageId: missing, nsfwLevel: NsfwLevel.PG13 }],
          userId: MOD,
          csamReview: true,
        })
      ).rejects.toThrow(
        new RegExp(
          `^Image ${missing} is blocked: lift the block before rating it\\. Already rated: none\\.$`
        )
      );
      expect(dbMock.dbWrite.$executeRaw).not.toHaveBeenCalled();
    });

    it('re-blocking the batch to 32 is not refused', async () => {
      await expect(rateAll(NsfwLevel.Blocked)).resolves.toEqual(rows.map((row) => row.id));
    });
  });

  // The consensus guard is raw SQL, run here on PGlite.
  describe('a Knights consensus', () => {
    beforeEach(async () => {
      await holder.pg.exec(`TRUNCATE "Image"`);
      const raw = pgliteRaw(holder.pg);
      dbMock.dbWrite.$executeRaw.mockImplementation(raw.executeRaw as never);
      dbMock.dbWrite.$queryRaw.mockImplementation(raw.queryRaw as never);
    });
    const seed = async (row: Row) => {
      await holder.pg.query(
        `INSERT INTO "Image" (id, ingestion, "nsfwLevel", "blockedFor") VALUES ($1, $2, $3, $4)`,
        [IMAGE_ID, row.ingestion, row.nsfwLevel, row.blockedFor]
      );
      dbMock.dbWrite.image.findUnique.mockResolvedValue({
        metadata: {},
        postId: null,
        ...row,
      } as never);
    };
    const level = async () =>
      (
        await holder.pg.query<{ nsfwLevel: number }>(
          `SELECT "nsfwLevel" FROM "Image" WHERE id = $1`,
          [IMAGE_ID]
        )
      ).rows[0].nsfwLevel;
    const consensus = (nsfwLevel: number) =>
      updateImageNsfwLevel({
        id: IMAGE_ID,
        nsfwLevel,
        userId: MOD,
        isModerator: true,
        activity: 'setNsfwLevelKono',
      } as never);

    it.each(MARKED)(
      'is skipped without throwing when the row carries %s, and reports the refusal',
      async (_, row) => {
        await seed(row);

        await expect(consensus(NsfwLevel.PG13)).resolves.toBeUndefined();
        expect(await level()).toBe(row.nsfwLevel);
        expect(
          loggingMock.logToAxiom.mock.calls.filter(
            ([e]) => (e as { name?: string })?.name === 'rating-write-skipped-blocked'
          )
        ).toEqual([
          [
            {
              type: 'info',
              name: 'rating-write-skipped-blocked',
              imageId: IMAGE_ID,
              source: 'kono-consensus',
            },
          ],
        ]);
      }
    );

    it('re-blocking it to 32 is written', async () => {
      await seed(MARKED[0][1]);

      await consensus(NsfwLevel.Blocked);

      expect(await level()).toBe(NsfwLevel.Blocked);
    });

    it('control: an unmarked row takes the consensus', async () => {
      await seed(CLEAN);

      await consensus(NsfwLevel.PG13);

      expect(await level()).toBe(NsfwLevel.PG13);
    });
  });
});

// A moderator rates a song as they do an article (the user's "same as articles" decision, PR #11931):
// their rating is set and locked, and a locked level is one the song's own re-rates and scans leave
// alone (`rateSong`, `loadImageForScan`).
describe("a moderator's rating of a song", () => {
  const seedSong = async (ingestion: string) => {
    await holder.pg.exec(`DELETE FROM "Image"`);
    await holder.pg.query(
      `INSERT INTO "Image" (id, type, ingestion, "nsfwLevel", "postId")
       VALUES ($1, 'audio', $2, ${NsfwLevel.PG13}, 50)`,
      [IMAGE_ID, ingestion]
    );
    dbMock.dbWrite.image.findUnique.mockResolvedValue({
      type: 'audio',
      metadata: {},
      postId: 50,
      nsfwLevel: NsfwLevel.PG13,
      ingestion,
      blockedFor: null,
      modelRestricted: false,
    } as never);
  };
  const songRow = async () =>
    (
      await holder.pg.query<{ nsfwLevel: number; nsfwLevelLocked: boolean }>(
        `SELECT "nsfwLevel", "nsfwLevelLocked" FROM "Image" WHERE id = $1`,
        [IMAGE_ID]
      )
    ).rows[0];
  const loggedActivities = () =>
    dbMock.dbWrite.$executeRaw.mock.calls
      .flatMap((call) => call.slice(1))
      .filter((value) => value === 'setNsfwLevel');
  const rate = (nsfwLevel: NsfwLevel) =>
    updateImageNsfwLevel({
      csamReview: true,
      id: IMAGE_ID,
      nsfwLevel,
      userId: MOD,
      isModerator: true,
    } as never);

  it("sets and locks a reviewed song's rating, even below its own, and logs it", async () => {
    await seedSong('Scanned');
    expect(await rate(NsfwLevel.PG)).toBe(NsfwLevel.PG);
    expect(await songRow()).toEqual({ nsfwLevel: NsfwLevel.PG, nsfwLevelLocked: true });
    expect(loggedActivities()).toHaveLength(1);
  });

  it('refuses a song its own scans have not reviewed yet, writing nothing', async () => {
    await seedSong('Pending');
    await expect(rate(NsfwLevel.PG)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await songRow()).toEqual({ nsfwLevel: NsfwLevel.PG13, nsfwLevelLocked: false });
    expect(loggedActivities()).toHaveLength(0);
  });

  // A rescan started after the read: the write itself refuses the unreviewed song.
  it('refuses a song that went back to its scan since the read, writing nothing', async () => {
    await seedSong('Pending');
    dbMock.dbWrite.image.findUnique.mockResolvedValue({
      type: 'audio',
      metadata: {},
      postId: 50,
      nsfwLevel: NsfwLevel.PG13,
      ingestion: 'Scanned',
      blockedFor: null,
      modelRestricted: false,
    } as never);
    await expect(rate(NsfwLevel.PG)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('This song has not been reviewed yet'),
    });
    expect(await songRow()).toEqual({ nsfwLevel: NsfwLevel.PG13, nsfwLevelLocked: false });
    expect(loggedActivities()).toHaveLength(0);
  });
});
