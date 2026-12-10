import { PGlite } from '@electric-sql/pglite';
import { CopyObjectCommand, DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import client from 'prom-client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import { copyClientUpload, type UploadCopyDeps } from '~/server/services/upload-copy.service';

/**
 * The copy a save makes of a client upload before its row is written: the row is given a new,
 * server-owned key holding the same bytes, never the client's key while the slice's flag is on, and
 * a copy that cannot be made fails the save rather than falling back to the client's key.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const pg = { db: null as unknown as PGlite };
const UPLOADER = 7;
const K = '00000000-0000-4000-8000-000000000001';

type StoredObject = { body: string; etag: string };
let objects: Map<string, StoredObject>;
let copyFails: boolean;
let headFails: boolean;
let copies: number;

const notFound = () => Object.assign(new Error('NotFound'), { name: 'NotFound' });
const bucket = {
  async send(command: unknown) {
    if (command instanceof HeadObjectCommand) {
      if (headFails) throw new Error('timeout');
      const o = objects.get(command.input.Key!);
      if (!o) throw notFound();
      return { ContentLength: o.body.length, ETag: o.etag };
    }
    if (command instanceof DeleteObjectCommand) {
      objects.delete(command.input.Key!);
      return {};
    }
    if (command instanceof CopyObjectCommand) {
      if (copyFails) throw new Error('copy failed');
      copies++;
      const source = decodeURI(command.input.CopySource!).split('/').slice(1).join('/');
      const o = objects.get(source);
      if (!o) throw notFound();
      objects.set(command.input.Key!, { ...o, etag: `"copy-of-${o.etag}"` });
      return {};
    }
    throw new Error('unexpected command');
  },
};

let flag: boolean | null;
const register = vi.fn(async () => undefined);
const deps = (): UploadCopyDeps => ({
  db: pgliteKysely(() => pg.db),
  getStore: async () => ({ s3: bucket, probe: bucket, bucket: 'b', backend: 'b2' as never }),
  readFlag: async () => flag,
  findFlagUser: async (id) => ({ id, isModerator: false }),
  register,
});
const copy = () => copyClientUpload({ key: K, slice: 'a', userId: UPLOADER }, deps());

const queuedKeys = async () =>
  (
    await pg.db.query<{ entityId: number; key: string }>(
      `SELECT "entityId", data->>'key' AS key FROM "JobQueue" ORDER BY "entityId" DESC`
    )
  ).rows;
const flagErrors = async () => {
  const metric = (await client.register.getSingleMetric('image_upload_copy_total')?.get()) as
    | { values: { labels: Record<string, string>; value: number }[] }
    | undefined;
  return metric?.values.find((v) => v.labels.result === 'flag_error')?.value ?? 0;
};

beforeAll(async () => {
  pg.db = await PGlite.create();
  await pg.db.exec(`
    CREATE TYPE "JobQueueType" AS ENUM ('UploadSourceDelete', 'CdnAccessSync');
    CREATE TYPE "EntityType" AS ENUM ('Image');
    CREATE TABLE "JobQueue" (
      type "JobQueueType" NOT NULL, "entityType" "EntityType" NOT NULL, "entityId" int NOT NULL,
      "createdAt" timestamp(3) NOT NULL DEFAULT now(), data jsonb,
      PRIMARY KEY ("entityType", "entityId", type)
    );
    CREATE TABLE "Image" (
      id serial PRIMARY KEY, url text NOT NULL, "sourceKey" text, "userId" int NOT NULL,
      ingestion text NOT NULL DEFAULT 'Scanned'
    );
    CREATE TABLE "UploadSourceBlockHold" (key text, "imageId" int);
    CREATE TABLE "UploadSourceHeld" (key text);
    CREATE TABLE "ImageCdnModeratorDelete" ("imageId" int, url text);
    CREATE SEQUENCE upload_source_orphan_seq;
  `);
});
afterAll(() => pg.db?.close());
beforeEach(async () => {
  await pg.db.exec(
    `TRUNCATE "JobQueue", "Image", "UploadSourceBlockHold", "UploadSourceHeld", "ImageCdnModeratorDelete"`
  );
  objects = new Map([[K, { body: 'original bytes', etag: '"v1"' }]]);
  copyFails = false;
  headFails = false;
  copies = 0;
  flag = true;
  register.mockClear();
});

describe('copyClientUpload', () => {
  it('gives the row a server-owned key holding the same bytes', async () => {
    const copied = await copy();
    expect(copied).toMatchObject({ sourceKey: K, sourceEtag: '"v1"', reused: false });
    expect(copied!.url).not.toBe(K);
    expect(objects.get(copied!.url)?.body).toBe('original bytes');
    // The copy is registered, and queued for the sweep until a row takes it.
    expect(register).toHaveBeenCalledWith(copied!.url, 'b2', 14, UPLOADER, undefined);
    expect(await queuedKeys()).toEqual([{ entityId: copied!.orphanEntityId, key: copied!.url }]);
  });

  it('reuses the copy an earlier row of the same uploader holds', async () => {
    const first = await copy();
    await pg.db.query(`INSERT INTO "Image" (url, "sourceKey", "userId") VALUES ($1, $2, $3)`, [
      first!.url,
      K,
      UPLOADER,
    ]);
    const second = await copy();
    expect(second).toMatchObject({ url: first!.url, reused: true });
    expect(copies).toBe(1);
  });

  it('keeps the upload key when the flag is off, and counts an unreadable flag', async () => {
    flag = false;
    expect(await copy()).toBeNull();
    const before = await flagErrors();
    flag = null;
    expect(await copy()).toBeNull();
    expect(await flagErrors()).toBe(before + 1);
    expect(copies).toBe(0);
  });

  describe('refuses a source key a moderation decision still covers, copying nothing', () => {
    const cases: [string, string][] = [
      ['a block hold', `INSERT INTO "UploadSourceBlockHold" VALUES ('${K}', 1)`],
      ['a held changed source', `INSERT INTO "UploadSourceHeld" VALUES ('${K}')`],
      [
        'a Blocked row copied from it',
        `INSERT INTO "Image" (url, "sourceKey", "userId", ingestion) VALUES ('c1', '${K}', 1, 'Blocked')`,
      ],
      [
        'a Blocked row saved at it without a copy',
        `INSERT INTO "Image" (url, "userId", ingestion) VALUES ('${K}', 1, 'Blocked')`,
      ],
      ["a moderator's delete of it", `INSERT INTO "ImageCdnModeratorDelete" VALUES (1, '${K}')`],
      [
        "a moderator's delete of a row saved without a copy, still queued",
        `INSERT INTO "JobQueue" (type, "entityType", "entityId", data)
         VALUES ('CdnAccessSync', 'Image', 1, '{"url": "${K}", "moderatorDelete": true}')`,
      ],
      [
        "a moderator's delete of a copy, still queued",
        `INSERT INTO "JobQueue" (type, "entityType", "entityId", data)
         VALUES ('CdnAccessSync', 'Image', 1, '{"sourceKey": "${K}", "moderatorDelete": true}')`,
      ],
    ];
    it.each(cases)('%s', async (_, insert) => {
      await pg.db.exec(insert);
      await expect(copy()).rejects.toThrow(/upload a different file/);
      expect(copies).toBe(0);
    });

    it('copies a key no decision covers (control)', async () => {
      await pg.db.exec(`INSERT INTO "JobQueue" (type, "entityType", "entityId", data)
        VALUES ('CdnAccessSync', 'Image', 1, '{"sourceKey": "${K}", "url": "${K}"}');
        INSERT INTO "Image" (url, "userId", ingestion) VALUES ('${K}', 1, 'Scanned')`);
      await expect(copy()).resolves.toMatchObject({ reused: false });
    });
  });

  describe('fails the save, never falling back to the upload key', () => {
    it('when the copy fails, and leaves the copy key queued for the sweep', async () => {
      copyFails = true;
      await expect(copy()).rejects.toThrow(/try again/);
      expect(await queuedKeys()).toHaveLength(1);
    });

    it('when storage cannot say whether the upload exists', async () => {
      headFails = true;
      await expect(copy()).rejects.toThrow(/try again/);
    });

    it('when the upload is missing', async () => {
      objects.delete(K);
      await expect(copy()).rejects.toThrow(/upload it again/);
    });

    it('queues each failed copy under its own id', async () => {
      copyFails = true;
      await expect(copy()).rejects.toThrow();
      await expect(copy()).rejects.toThrow();
      const queued = await queuedKeys();
      expect(new Set(queued.map((q) => q.entityId)).size).toBe(2);
      expect(queued.every((q) => q.entityId < 0)).toBe(true);
    });
  });
});
