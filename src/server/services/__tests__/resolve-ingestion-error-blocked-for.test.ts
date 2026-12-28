import { PGlite } from '@electric-sql/pglite';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { IMAGE_WRITE_TABLES_SQL } from '~/__tests__/pglite-image-writes';
import { resolveIngestionError } from '~/server/services/image.service';
import { setSongReRater } from '~/server/services/audio-scan/song-rating';

vi.setConfig({ hookTimeout: 60_000 });

// The resolving UPDATE runs on PGlite.
const holder = vi.hoisted(() => ({ db: null as unknown as PGlite }));
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => holder.db);
  return { kyselyRead: db, kyselyWrite: db };
});

const IMAGE_ID = 4242;
// Not a bare-uuid key, so the missing-media probe is skipped and never reaches storage.
const UNPROBEABLE_URL = 'https://example.com/legacy.jpeg';

const resolve = () =>
  resolveIngestionError({ csamReview: true, id: IMAGE_ID, nsfwLevel: 1, userId: 7 });

type Columns = {
  blockedFor?: string | null;
  needsReview?: string | null;
  user?: { bannedAt: Date | null; deletedAt: Date | null };
  type?: string;
  scannedAt?: Date | null;
};

/** The replica read the resolve starts from, and the primary row it writes (`row` overrides it). */
async function armImage(columns: Columns, row: Columns = columns) {
  const primary = { blockedFor: null, needsReview: null, scannedAt: null, ...row };
  await holder.db.query(
    `INSERT INTO "Image" (id, url, ingestion, "userId", "blockedFor", "needsReview", "scannedAt", "createdAt")
     VALUES ($1, $2, 'Error', 99, $3, $4, $5, $6)`,
    [
      IMAGE_ID,
      UNPROBEABLE_URL,
      primary.blockedFor,
      primary.needsReview,
      primary.scannedAt,
      UPLOADED,
    ]
  );
  await holder.db.query(`UPDATE "User" SET "bannedAt" = $1, "deletedAt" = $2 WHERE id = 99`, [
    row.user?.bannedAt ?? null,
    row.user?.deletedAt ?? null,
  ]);
  dbMock.dbRead.image.findUnique.mockResolvedValue({
    ingestion: 'Error',
    type: 'image',
    postId: null,
    userId: 99,
    metadata: {},
    url: UNPROBEABLE_URL,
    blockedFor: null,
    needsReview: null,
    createdAt: UPLOADED,
    scannedAt: null,
    user: { bannedAt: null, deletedAt: null },
    ...columns,
  } as never);
}

const UPLOADED = new Date('2026-01-01T00:00:00Z');

/** The DELETE of this image's pending blocked-image purge row, if one ran. */
const purgeRowDrops = () =>
  vi
    .mocked(dbMock.dbWrite.$queryRaw)
    .mock.calls.filter(([strings]) =>
      /DELETE FROM "JobQueue"\s+WHERE type = 'BlockedImageDelete'/.test(
        (strings as TemplateStringsArray).join('?')
      )
    );

/** The image row as the resolve left it. */
const written = async () =>
  (
    await holder.db.query<{
      ingestion: string;
      blockedFor: string | null;
      nsfwLevel: number;
      nsfwLevelLocked: boolean;
      scannedAt: Date | null;
      updatedAt: Date | null;
    }>(
      `SELECT ingestion, "blockedFor", "nsfwLevel", "nsfwLevelLocked", "scannedAt", "updatedAt"
       FROM "Image" WHERE id = ${IMAGE_ID}`
    )
  ).rows[0];

beforeAll(async () => {
  holder.db = new PGlite();
  await holder.db.exec(IMAGE_WRITE_TABLES_SQL);
  await holder.db.exec(`INSERT INTO "User" (id) VALUES (99)`);
});

beforeEach(async () => {
  vi.clearAllMocks();
  await holder.db.exec(`DELETE FROM "Image"`);
});

describe('resolveIngestionError and blockedFor', () => {
  it('clears a block the scan set, and drops its pending purge row', async () => {
    await armImage({ blockedFor: 'a prompt audit reason' });

    await resolve();

    expect(await written()).toMatchObject({
      ingestion: 'Scanned',
      blockedFor: null,
      nsfwLevel: 1,
      nsfwLevelLocked: true,
      updatedAt: expect.any(Date),
    });
    const drops = purgeRowDrops();
    expect(drops).toHaveLength(1);
    expect(drops[0]).toContainEqual([IMAGE_ID]);
  });

  it('leaves the purge queue alone when there was no block to clear', async () => {
    await armImage({});

    await resolve();

    expect(await written()).toMatchObject({ ingestion: 'Scanned' });
    expect(purgeRowDrops()).toHaveLength(0);
  });

  it.each([
    ['a CSAM block', { blockedFor: 'CSAM' }],
    ['a moderator block', { blockedFor: 'moderated' }],
    ['a moderator block in legacy casing', { blockedFor: ' Moderated ' }],
    ['a ToS block', { blockedFor: 'tos' }],
    ['an unverified-AI block', { blockedFor: 'AiNotVerified' }],
    ['a csam review hold with no block reason', { needsReview: 'csam' }],
    [
      'a csam review hold over a scan block',
      { blockedFor: 'a prompt audit reason', needsReview: 'csam' },
    ],
  ])('refuses %s and writes nothing', async (_label, columns) => {
    await armImage(columns);

    await expect(resolve()).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'This image has a moderation block; resolve it from block review.',
    });

    expect(await written()).toMatchObject({ ingestion: 'Error', updatedAt: null });
    expect(purgeRowDrops()).toHaveLength(0);
  });

  it('refuses a song and writes nothing: only its own scan publishes it, and the cron retries that', async () => {
    await armImage({ type: 'audio' });

    await expect(resolve()).rejects.toMatchObject({ code: 'BAD_REQUEST', message: /song/ });

    expect(await written()).toMatchObject({ ingestion: 'Error', updatedAt: null });
  });

  it.each([
    ['banned', { bannedAt: new Date(), deletedAt: null }],
    ['deleted', { bannedAt: null, deletedAt: new Date() }],
  ])('refuses an image whose owner is %s and writes nothing', async (_label, user) => {
    await armImage({ blockedFor: 'a prompt audit reason', user });

    await expect(resolve()).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: "This image's owner account is banned or deleted; it can't be published from here.",
    });

    expect(await written()).toMatchObject({ ingestion: 'Error', updatedAt: null });
    expect(purgeRowDrops()).toHaveLength(0);
  });

  it('refuses without dropping the purge row when the block changed after it was read', async () => {
    await armImage({ blockedFor: 'a prompt audit reason' }, { blockedFor: 'moderated' });

    await expect(resolve()).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'This image changed; reload and try again.',
    });

    expect(await written()).toMatchObject({ ingestion: 'Error', blockedFor: 'moderated' });
    expect(purgeRowDrops()).toHaveLength(0);
  });

  // A song's level includes its own cover's (docs/features/music.md "A song's rating").
  it('re-rates the song whose own cover, a postless image, it publishes', async () => {
    const rerate = vi.fn<(songId: number) => Promise<void>>(async () => undefined);
    setSongReRater(rerate);
    await armImage({});
    dbMock.dbWrite.track.findUnique.mockResolvedValue({ imageId: 4243 } as never);

    await resolve();

    expect(rerate).toHaveBeenCalledTimes(1);
    expect(rerate).toHaveBeenCalledWith(4243);
  });

  // sortAt reads scannedAt uncapped, so stamping now() would list the image as new.
  it.each([
    ['a scan that never finished takes the upload time', null, UPLOADED],
    [
      'an earlier scan time stays',
      new Date('2026-01-02T00:00:00Z'),
      new Date('2026-01-02T00:00:00Z'),
    ],
  ])('%s', async (_label, scannedAt, expected) => {
    await armImage({ scannedAt });

    await resolve();

    expect((await written()).scannedAt).toEqual(expected);
  });
});
