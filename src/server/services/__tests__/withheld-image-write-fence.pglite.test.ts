import { PGlite } from '@electric-sql/pglite';
import { TRPCError } from '@trpc/server';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { IMAGE_WRITE_TABLES_SQL, withholdImageSql } from '~/__tests__/pglite-image-writes';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { NsfwLevel } from '~/server/common/enums';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import type * as Caches from '~/server/redis/caches';

/**
 * Each loosening moderator write to an image checks that it is not withheld from the moderator, then
 * writes in another statement. Here the image is clean at the check and withheld just before the
 * `UPDATE "Image"` runs (`flagBefore`), so only the write's own re-check can leave the row as it was.
 * A raise loosens nothing and goes through the same race, unless the row has meanwhile moved above
 * it, so that the write would now lower it (`moveTo`).
 *
 * On a row that stays clean, each write sets exactly the columns it set before it was fenced.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const holder = vi.hoisted(() => ({
  db: null as unknown as PGlite,
  flagBefore: null as RegExp | null,
  moveTo: null as number | null,
}));

const IMAGE = 1;
const OWNER = 99;
const WRITE = /update "Image"/i;

/** Withholds IMAGE when a statement matching `holder.flagBefore` is about to run. */
async function flagIfWrite(text: string) {
  if (holder.flagBefore?.test(text)) {
    holder.flagBefore = null;
    await holder.db.exec(withholdImageSql(IMAGE));
    if (holder.moveTo !== null)
      await holder.db.exec(`UPDATE "Image" SET "nsfwLevel" = ${holder.moveTo} WHERE id = ${IMAGE}`);
  }
}

// What a caller notices after a flag toggle: the image's cached metadata is refreshed.
const refresh = vi.hoisted(() => vi.fn());
vi.mock('~/server/redis/caches', async (importOriginal) => {
  const actual = await importOriginal<typeof Caches>();
  return { ...actual, imageMetadataCache: { ...actual.imageMetadataCache, refresh } };
});

vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(
    () =>
      new Proxy(holder.db, {
        get(target, key, receiver) {
          if (key !== 'query') return Reflect.get(target, key, receiver);
          return async (text: string, params?: unknown[]) => {
            await flagIfWrite(text);
            return target.query(text, params);
          };
        },
      })
  );
  return { kyselyRead: db, kyselyWrite: db };
});

beforeAll(async () => {
  holder.db = new PGlite();
  // The block-marker predicate casts to the enum, which the shared tables keep as text.
  await holder.db.exec(`CREATE DOMAIN "ImageIngestionStatus" AS text;`);
  await holder.db.exec(IMAGE_WRITE_TABLES_SQL);
  await holder.db.exec(`INSERT INTO "User" (id) VALUES (${OWNER});
    CREATE TABLE "ModActivity" (id serial PRIMARY KEY, "userId" int, "entityType" text,
      activity text, "entityId" int, details jsonb);`);
  const raw = pgliteRaw(holder.db);
  const text = (strings: unknown) =>
    Array.isArray(strings) ? strings.join('?') : (strings as { text: string }).text;
  dbMock.dbWrite.$executeRaw.mockImplementation((async (strings: never, ...values: never[]) => {
    await flagIfWrite(text(strings));
    return raw.executeRaw(strings, ...values);
  }) as never);
});

afterAll(async () => {
  await holder.db?.close();
});

const CREATED = new Date('2026-01-02T03:04:05Z');

beforeEach(async () => {
  holder.flagBefore = null;
  holder.moveTo = null;
  await holder.db.exec(`
    DELETE FROM "Image";
    INSERT INTO "Image" (id, url, ingestion, "userId", "nsfwLevel", minor, metadata, "createdAt")
    VALUES (${IMAGE}, 'https://example.com/legacy.jpeg', 'Scanned', ${OWNER}, 8, true,
      '{"width": 512}', '${CREATED.toISOString()}');
  `);
});

const {
  updateImageNsfwLevel,
  updateImageAcceptableMinor,
  toggleImageFlag,
  updateImagesFlag,
  resolveIngestionError,
} = await import('~/server/services/image.service');

type Row = Record<string, unknown>;
const row = async (): Promise<Row> =>
  (await holder.db.query<Row>(`SELECT * FROM "Image" WHERE id = ${IMAGE}`)).rows[0];
/** The columns that differ between two reads of the row, with their new values. */
const changed = (before: Row, after: Row) =>
  Object.fromEntries(
    Object.keys(after)
      .filter((k) => JSON.stringify(before[k]) !== JSON.stringify(after[k]))
      .map((k) => [k, after[k]])
  );

const settle = (p: Promise<unknown>) =>
  p.then(
    () => null,
    (e: unknown) => e
  );
const isForbidden = (e: unknown) => e instanceof TRPCError && e.code === 'FORBIDDEN';

describe('updateImageNsfwLevel, a moderator lowering the level', () => {
  beforeEach(() => {
    dbMock.dbWrite.image.findUnique.mockResolvedValue({
      type: 'image',
      metadata: { width: 512 },
      postId: null,
      nsfwLevel: 8,
      ingestion: 'Scanned',
      blockedFor: null,
    } as never);
  });
  const lower = (csamReview: boolean) =>
    updateImageNsfwLevel({ id: IMAGE, nsfwLevel: 1, userId: 5, isModerator: true, csamReview });

  it('leaves the level when the image is withheld before the UPDATE', async () => {
    const before = await row();
    holder.flagBefore = WRITE;
    expect(isForbidden(await settle(lower(false)))).toBe(true);
    expect(holder.flagBefore).toBeNull();
    expect(changed(before, await row())).toEqual({});
  });

  it('lowers it for a moderator with the grant, under the same race', async () => {
    holder.flagBefore = WRITE;
    await settle(lower(true));
    expect(holder.flagBefore).toBeNull();
    expect((await row()).nsfwLevel).toBe(1);
  });

  it('on a clean image, writes the level, the lock and the reason, as before', async () => {
    const before = await row();
    await settle(lower(false));
    const { updatedAt, ...rest } = changed(before, await row());
    expect(updatedAt).toBeInstanceOf(Date);
    expect(rest).toEqual({
      nsfwLevel: 1,
      nsfwLevelLocked: true,
      metadata: { width: 512, nsfwLevelReason: null },
    });
  });

  // Above the requested 16 and not Blocked: a level the raise would now lower.
  const MOVED_ABOVE = NsfwLevel.XXX | NsfwLevel.X | NsfwLevel.R;
  const raise = (csamReview: boolean) =>
    updateImageNsfwLevel({ id: IMAGE, nsfwLevel: 16, userId: 5, isModerator: true, csamReview });

  it('control: a raise writes under the same race, since it loosens nothing', async () => {
    holder.flagBefore = WRITE;
    expect(await raise(false)).toBe(16);
    expect(holder.flagBefore).toBeNull();
    expect((await row()).nsfwLevel).toBe(16);
  });

  it('leaves the level when a raise would now lower a withheld image moved above it', async () => {
    holder.flagBefore = WRITE;
    holder.moveTo = MOVED_ABOVE;
    expect(isForbidden(await settle(raise(false)))).toBe(true);
    expect(holder.flagBefore).toBeNull();
    expect((await row()).nsfwLevel).toBe(MOVED_ABOVE);
  });

  it('writes that raise for a moderator with the grant, under the same race', async () => {
    holder.flagBefore = WRITE;
    holder.moveTo = MOVED_ABOVE;
    await settle(raise(true));
    expect(holder.flagBefore).toBeNull();
    expect((await row()).nsfwLevel).toBe(16);
  });

  it('refuses a raise as blocked, not withheld, when the image is withheld and blocked before it lands', async () => {
    holder.flagBefore = WRITE;
    holder.moveTo = NsfwLevel.Blocked;
    const error = await settle(raise(false));
    expect(error instanceof TRPCError && error.code).toBe('BAD_REQUEST');
    expect(holder.flagBefore).toBeNull();
    expect((await row()).nsfwLevel).toBe(NsfwLevel.Blocked);
  });

  it('skips that raise for a caller that skips blocked images', async () => {
    holder.flagBefore = WRITE;
    holder.moveTo = NsfwLevel.Blocked;
    const result = await updateImageNsfwLevel({
      id: IMAGE,
      nsfwLevel: 16,
      userId: 5,
      isModerator: true,
      csamReview: false,
      skipBlocked: true,
    });
    expect(result).toBe(8);
    expect((await row()).nsfwLevel).toBe(NsfwLevel.Blocked);
  });

  it('on a clean image, writes the raise, the lock and the reason, as before', async () => {
    const before = await row();
    await raise(false);
    const { updatedAt, ...rest } = changed(before, await row());
    expect(updatedAt).toBeInstanceOf(Date);
    expect(rest).toEqual({
      nsfwLevel: 16,
      nsfwLevelLocked: true,
      metadata: { width: 512, nsfwLevelReason: null },
    });
  });
});

describe('updateImageAcceptableMinor, accepting', () => {
  beforeEach(() => {
    dbMock.dbWrite.image.findUnique.mockResolvedValue({ acceptableMinor: false } as never);
  });
  const accept = (csamReview: boolean, isModerator = true) =>
    updateImageAcceptableMinor({
      id: IMAGE,
      acceptableMinor: true,
      collectionId: 1,
      csamReview,
      isModerator,
    });

  it('leaves it unaccepted for a non-moderator, whatever grant is passed, under the same race', async () => {
    const before = await row();
    holder.flagBefore = WRITE;
    const error = await settle(accept(true, false));
    expect(error).toBeInstanceOf(TRPCError);
    expect(holder.flagBefore).toBeNull();
    expect(changed(before, await row())).toEqual({});
  });

  it('leaves it unaccepted when the image is withheld before the UPDATE', async () => {
    const before = await row();
    holder.flagBefore = WRITE;
    expect(isForbidden(await settle(accept(false)))).toBe(true);
    expect(holder.flagBefore).toBeNull();
    expect(changed(before, await row())).toEqual({});
  });

  it('accepts it for a moderator with the grant, under the same race', async () => {
    holder.flagBefore = WRITE;
    await settle(accept(true));
    expect(holder.flagBefore).toBeNull();
    expect((await row()).acceptableMinor).toBe(true);
  });

  it('on a clean image, writes the flag and returns the id and flag, as before', async () => {
    const before = await row();
    expect(await accept(false)).toEqual({ id: IMAGE, acceptableMinor: true });
    const { updatedAt, ...rest } = changed(before, await row());
    expect(updatedAt).toBeInstanceOf(Date);
    expect(rest).toEqual({ acceptableMinor: true });
  });
});

describe('toggleImageFlag, a moderator clearing minor', () => {
  beforeEach(() => {
    dbMock.dbWrite.image.findUnique.mockResolvedValue({ minor: true } as never);
  });
  const clear = (csamReview: boolean) => toggleImageFlag({ id: IMAGE, flag: 'minor', csamReview });

  it('leaves the flag when the image is withheld before the UPDATE', async () => {
    const before = await row();
    holder.flagBefore = WRITE;
    expect(isForbidden(await settle(clear(false)))).toBe(true);
    expect(holder.flagBefore).toBeNull();
    expect(changed(before, await row())).toEqual({});
  });

  it('clears it for a moderator with the grant, under the same race', async () => {
    holder.flagBefore = WRITE;
    await settle(clear(true));
    expect(holder.flagBefore).toBeNull();
    expect((await row()).minor).toBe(false);
  });

  it('reports not found when the image is gone before the UPDATE', async () => {
    await holder.db.exec(`DELETE FROM "Image"`);
    const error = await settle(clear(true));
    expect(error instanceof TRPCError && error.code).toBe('NOT_FOUND');
  });

  it('reports not found when setting a flag on an image gone before the write', async () => {
    dbMock.dbWrite.image.findUnique.mockResolvedValue({ minor: false } as never);
    await holder.db.exec(`DELETE FROM "Image"`);
    const error = await settle(clear(false));
    expect(error instanceof TRPCError && error.code).toBe('NOT_FOUND');
  });

  it('reports only the images a flag set wrote, not a gone one', async () => {
    expect(await updateImagesFlag({ ids: [IMAGE, 404], flag: 'minor', value: true })).toEqual([
      IMAGE,
    ]);
  });

  it("on a clean image, refreshes the image's cached metadata", async () => {
    refresh.mockClear();
    await clear(false);
    expect(refresh).toHaveBeenCalledWith([IMAGE]);
  });

  it('on a clean image, writes only the flag, as before', async () => {
    const before = await row();
    await settle(clear(false));
    const { updatedAt, ...rest } = changed(before, await row());
    expect(updatedAt).toBeInstanceOf(Date);
    expect(rest).toEqual({ minor: false });
  });
});

describe('resolveIngestionError, a moderator publishing an errored image', () => {
  beforeEach(async () => {
    await holder.db.exec(
      `UPDATE "Image" SET ingestion = 'Error', "nsfwLevel" = 0 WHERE id = ${IMAGE}`
    );
    dbMock.dbRead.image.findUnique.mockResolvedValue({
      ingestion: 'Error',
      type: 'image',
      postId: null,
      userId: OWNER,
      metadata: { width: 512 },
      url: 'https://example.com/legacy.jpeg',
      blockedFor: null,
      needsReview: null,
      scannedAt: null,
      createdAt: CREATED,
      user: { bannedAt: null, deletedAt: null },
    } as never);
  });
  const publish = (csamReview: boolean) =>
    resolveIngestionError({ id: IMAGE, nsfwLevel: 4, userId: 5, csamReview });

  it('leaves it unpublished when the image is withheld before the UPDATE', async () => {
    const before = await row();
    holder.flagBefore = WRITE;
    expect(isForbidden(await settle(publish(false)))).toBe(true);
    expect(holder.flagBefore).toBeNull();
    expect(changed(before, await row())).toEqual({});
  });

  it('publishes it for a moderator with the grant, under the same race', async () => {
    holder.flagBefore = WRITE;
    await settle(publish(true));
    expect(holder.flagBefore).toBeNull();
    expect((await row()).ingestion).toBe('Scanned');
  });

  it('on a clean image, writes the level, the lock, the status and the reason, as before', async () => {
    const before = await row();
    await settle(publish(false));
    const { updatedAt, ...rest } = changed(before, await row());
    expect(updatedAt).toBeInstanceOf(Date);
    expect(rest).toEqual({
      nsfwLevel: 4,
      nsfwLevelLocked: true,
      ingestion: 'Scanned',
      scannedAt: CREATED,
      metadata: { width: 512, nsfwLevelReason: 'Moderator ingestion error review' },
    });
  });
});
