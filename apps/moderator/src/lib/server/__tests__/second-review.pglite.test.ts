import type { PGlite } from '@electric-sql/pglite';
import { Kysely } from 'kysely';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { SECOND_REVIEW_KEY } from '@civitai/shared/minor-review-activity';
import { freshPglite } from '../../../test/pglite';
import { pgliteDialect } from './abuse-detection-pglite.harness';
import { HELD_TAB_TABLE_SQL } from '../../../test/held-image-tables';
import {
  CSAM_LINK_TABLES_SQL,
  WITHHELD_TABLES_SQL,
} from '../../../../../../packages/civitai-shared/src/__tests__/csam-restriction-cases';

/** Marked images against the minor queue's own load and its bulk actions. */

vi.setConfig({ hookTimeout: 60_000 });

const { dbHandle, writes } = vi.hoisted(() => ({
  dbHandle: { current: null as unknown },
  writes: { acceptImage: vi.fn(), blockImage: vi.fn(), setImageFlag: vi.fn(), rateImages: vi.fn() },
}));

vi.mock('../db', () => ({
  get dbRead() {
    return dbHandle.current;
  },
  get dbWrite() {
    return dbHandle.current;
  },
}));
vi.mock('../notifications', () => ({ getNotifications: () => ({ createNotification: vi.fn() }) }));
vi.mock('../search-index', () => ({ syncSearchIndex: vi.fn(), syncSearchIndexBulk: vi.fn() }));
vi.mock('../redis', () => ({ getRedis: () => ({ get: async () => '[]' }) }));
vi.mock('$env/dynamic/private', () => ({ env: {} }));
vi.mock('$app/server', () => ({ getRequestEvent: vi.fn() }));
// What a bulk action would write with, and the card extras this queue load has no tables for here.
vi.mock('../user-actions.service', () => ({ setImageFlag: writes.setImageFlag }));
vi.mock('../image-rate', () => ({ rateImages: writes.rateImages }));
vi.mock('../image-moderation.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  acceptImage: writes.acceptImage,
  blockImage: writes.blockImage,
}));
vi.mock('../model3d.service', () => ({ getModel3DsByThumbnailImageIds: async () => ({}) }));
vi.mock('../song-links.service', () => ({
  NO_SONG_LINKS: {},
  visibleSongLinks: async () => new Map(),
}));
vi.mock('../retracted-media', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listWithheldIds: async () => new Set(),
  withheldRefusal: async () => null,
}));
vi.mock('@civitai/db-queries/image-removal-confirmation', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getLatestApprovedImageAppeals: async () => new Map(),
}));

const { loadImageQueue, imageQueueActions } = await import('../image-queue');
const { secondReviewMarks } = await import('../second-review');

let pg: PGlite;

beforeAll(async () => {
  pg = await freshPglite();
  await pg.exec(CSAM_LINK_TABLES_SQL);
  await pg.exec(WITHHELD_TABLES_SQL);
  await pg.exec(HELD_TAB_TABLE_SQL);
  await pg.exec(`
    ALTER TABLE "User" ADD username TEXT, ADD "deletedAt" TIMESTAMP;
    ALTER TABLE "Post" ADD title TEXT;
    CREATE TABLE "Image" (
      id INTEGER PRIMARY KEY, url TEXT NOT NULL DEFAULT 'u', type TEXT NOT NULL DEFAULT 'image',
      "nsfwLevel" INTEGER NOT NULL DEFAULT 4, width INTEGER, height INTEGER, "mimeType" TEXT,
      "needsReview" TEXT, minor BOOLEAN NOT NULL DEFAULT false, poi BOOLEAN NOT NULL DEFAULT false,
      "modelRestricted" BOOLEAN NOT NULL DEFAULT false, "acceptableMinor" BOOLEAN NOT NULL DEFAULT false,
      "blockedFor" TEXT, ingestion TEXT NOT NULL DEFAULT 'Scanned', metadata JSONB, meta JSONB,
      "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now(), "postId" INTEGER, "userId" INTEGER NOT NULL DEFAULT 7,
      "pHash" BIGINT
    );
    CREATE TABLE "ImageTagForReview" ("imageId" INTEGER, "tagId" INTEGER);
    CREATE TABLE "Tag" (id INTEGER PRIMARY KEY, name TEXT, "nsfwLevel" INTEGER, type TEXT);
    CREATE TABLE "ModActivity" (
      id SERIAL PRIMARY KEY, "userId" INTEGER, "entityType" TEXT, "entityId" INTEGER, activity TEXT NOT NULL,
      details JSONB, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT now()
    );
    CREATE TABLE "KeyValue" (key TEXT PRIMARY KEY, value JSONB NOT NULL);
    INSERT INTO "User" (id, username) VALUES (7, 'uploader');
  `);
  dbHandle.current = new Kysely({ dialect: pgliteDialect(pg) });
});

afterAll(async () => {
  dbHandle.current = null;
  await pg?.close();
});

const setRow = (value: string) =>
  pg.exec(
    `DELETE FROM "KeyValue"; INSERT INTO "KeyValue" VALUES ('${SECOND_REVIEW_KEY}', '${value}')`
  );

beforeEach(async () => {
  vi.clearAllMocks();
  writes.acceptImage.mockResolvedValue(undefined);
  await pg.exec(`DELETE FROM "Image"; DELETE FROM "KeyValue";
    INSERT INTO "Image" (id, "needsReview") SELECT n, 'minor' FROM generate_series(1, 5) n;`);
  await setRow('{"2": true, "4": true}');
});

const load = async (search = '') => {
  const data = await loadImageQueue('minor', new URL(`https://mod.test/images/minor${search}`));
  return { ids: data.items.map((i) => i.id), items: data.items, data };
};

describe('the minor queue', () => {
  it('leaves marked images out, and its filter lists only them, badged', async () => {
    const normal = await load();
    expect(normal.ids).toEqual([5, 3, 1]);
    expect(normal.items.some((i) => 'secondReview' in i && i.secondReview)).toBe(false);
    const second = await load('?second=1');
    expect(second.ids).toEqual([4, 2]);
    expect(second.items.every((i) => 'secondReview' in i && i.secondReview)).toBe(true);
  });

  it('lists everything while nothing was ever marked', async () => {
    await pg.exec(`DELETE FROM "KeyValue"`);
    expect((await load()).ids).toEqual([5, 4, 3, 2, 1]);
    expect((await load()).data.marksUnread).toBe(false);
  });

  it.each(['[2, 4]', '"x"', 'null'])(
    'lists nothing, and says so, when the row holds %s',
    async (v) => {
      await setRow(v);
      const { ids, data } = await load();
      expect(ids).toEqual([]);
      expect(data.marksUnread).toBe(true);
    }
  );
});

describe('an outage', () => {
  it('ends by itself once the marks can be read again', async () => {
    await pg.exec(`ALTER TABLE "KeyValue" RENAME TO "KeyValueGone"`);
    const down = await load();
    await pg.exec(`ALTER TABLE "KeyValueGone" RENAME TO "KeyValue"`);
    expect(down.data.marksUnread).toBe(true);
    expect(down.ids).toEqual([]);
    const up = await load();
    expect(up.data.marksUnread).toBe(false);
    expect(up.ids).toEqual([5, 3, 1]);
  });
});

describe('secondReviewMarks', () => {
  it('drops an image once it is decided', async () => {
    await pg.exec(`UPDATE "Image" SET "needsReview" = NULL WHERE id = 2`);
    expect(await secondReviewMarks(dbHandle.current as never, [1, 2, 4])).toEqual(new Set([4]));
  });
});

describe('bulk actions', () => {
  const act = (name: 'bulkAccept' | 'bulkBlock' | 'setFlag' | 'setRating', imageIds: string) => {
    const form = new FormData();
    for (const [k, v] of Object.entries({
      imageIds,
      flagValue: 'minor:true',
      nsfwLevel: '4',
      violationType: 'other',
    }))
      form.set(k, v);
    return imageQueueActions[name]!({
      request: { formData: async () => form, headers: new Headers() },
      getClientAddress: () => '127.0.0.1',
      locals: { user: { id: 9 }, grants: {} },
      params: { slug: 'minor' },
    } as never);
  };
  const nothingWritten = () => {
    for (const write of Object.values(writes)) expect(write).not.toHaveBeenCalled();
  };
  const ALL = ['bulkAccept', 'bulkBlock', 'setFlag', 'setRating'] as const;

  it.each(ALL)('%s refuses a selection with a marked image, and names it', async (name) => {
    const result = await act(name, '1,2,3');
    expect(result).toMatchObject({
      status: 409,
      data: { error: expect.stringContaining('only: 2.') },
    });
    nothingWritten();
  });

  it.each(ALL)('%s refuses while the marks cannot be read', async (name) => {
    await setRow('[]');
    expect(await act(name, '1,3')).toMatchObject({ status: 409 });
    nothingWritten();
  });

  it('runs on a selection with no marked image', async () => {
    await act('bulkAccept', '1,3');
    expect(writes.acceptImage).toHaveBeenCalledTimes(2);
    writes.blockImage.mockResolvedValue({});
    await act('bulkBlock', '1,3');
    expect(writes.blockImage).toHaveBeenCalledTimes(2);
    writes.setImageFlag.mockResolvedValue({ ok: true });
    await act('setFlag', '1,3');
    expect(writes.setImageFlag).toHaveBeenCalledTimes(1);
    await act('setRating', '1,3');
    expect(writes.rateImages).toHaveBeenCalledTimes(1);
  });

  it('still rates a marked image from its own card', async () => {
    await act('setRating', '2');
    expect(writes.rateImages).toHaveBeenCalledTimes(1);
  });
});
