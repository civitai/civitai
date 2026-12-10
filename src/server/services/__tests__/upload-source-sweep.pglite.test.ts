import { CopyObjectCommand, DeleteObjectCommand, HeadObjectCommand } from '@aws-sdk/client-s3';
import type { PrismaClient } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { JOB_QUEUE_OVERDUE_MINUTES } from '@civitai/shared/job-queue';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import {
  sweepUploadSources,
  UPLOAD_SOURCE_MAX_ATTEMPTS,
  type UploadSourceEntry,
  type UploadSourceSweepDeps,
  type UploadSourceSweepMode,
} from '~/server/services/upload-source-sweep.service';

/**
 * The upload-source sweep against real tables: which queued source keys it deletes, which it leaves
 * to the stores that still read them, and how a key that changed after its copy is signalled and
 * ingested before it goes. Storage is an in-memory bucket behind the S3 commands the sweep sends.
 */

vi.setConfig({ hookTimeout: 60_000, testTimeout: 60_000 });

const SCHEMA = `
  CREATE TYPE "JobQueueType" AS ENUM ('ReplacedImageDelete', 'UploadSourceDelete', 'CdnAccessSync');
  CREATE TYPE "EntityType" AS ENUM ('Image', 'Post');
  CREATE TABLE "JobQueue" (
    type "JobQueueType" NOT NULL, "entityType" "EntityType" NOT NULL, "entityId" int NOT NULL,
    "createdAt" timestamp(3) NOT NULL DEFAULT now(), data jsonb,
    PRIMARY KEY ("entityType", "entityId", type)
  );
  CREATE TABLE "Image" (
    id serial PRIMARY KEY, url text NOT NULL, "sourceKey" text, "userId" int NOT NULL, metadata jsonb,
    "createdAt" timestamp(3) NOT NULL DEFAULT now()
  );
  CREATE TABLE "ComicPanel" (id serial PRIMARY KEY, "imageUrl" varchar(500), metadata jsonb);
  CREATE TABLE "Feedback" (id serial PRIMARY KEY, context jsonb NOT NULL DEFAULT '{}');
  CREATE TABLE "ArticleContentLinkHold" ("articleId" int PRIMARY KEY, deferred text[] NOT NULL DEFAULT '{}');
  CREATE TABLE "Cosmetic" (id serial PRIMARY KEY, data jsonb);
  CREATE TABLE "CosmeticShopItem" (id serial PRIMARY KEY, "cosmeticId" int, meta jsonb);
  CREATE TABLE "ItemDefinition" (id serial PRIMARY KEY, "imageUrl" text);
  CREATE TABLE "ImageCdnShopTakedown" (url text);
  CREATE TABLE "UploadSourceHeld" (key text PRIMARY KEY, "uploaderId" int NOT NULL);
  CREATE TABLE "UploadSourceBlockHold" (key text NOT NULL, "imageId" int NOT NULL, PRIMARY KEY (key, "imageId"));
  CREATE TABLE "CdnSyncQueued" ("entityId" int, payload jsonb);
  CREATE TABLE "ImageConnection" ("imageId" int, "entityId" int, "entityType" text);
  CREATE TABLE "Article" (id int PRIMARY KEY, content text);
  CREATE TABLE "Model" (id int PRIMARY KEY, description text, "sfwDescription" text);
  -- Stands in for the cdn-access migration's function: records what the sweep queued.
  CREATE FUNCTION queue_cdn_access_sync(entity_id integer, entity_type text, payload jsonb)
  RETURNS void AS $$ INSERT INTO "CdnSyncQueued" VALUES (entity_id, payload) $$ LANGUAGE sql;
  CREATE TABLE "ModActivity" (
    id serial PRIMARY KEY, "userId" int, activity text NOT NULL, "entityType" text, "entityId" int,
    details jsonb, "createdAt" timestamp(3) NOT NULL DEFAULT now()
  );
`;
const TABLES = [
  'JobQueue',
  'UploadSourceBlockHold',
  'Image',
  'ComicPanel',
  'Feedback',
  'ArticleContentLinkHold',
  'Cosmetic',
  'CosmeticShopItem',
  'ItemDefinition',
  'ImageCdnShopTakedown',
  'ModActivity',
  'UploadSourceHeld',
  'CdnSyncQueued',
  'ImageConnection',
  'Article',
  'Model',
];

const UPLOADER = 7;
const HOUR = 3600 * 1000;

type StoredObject = { etag: string; size: number; contentType: string };
let objects: Map<string, StoredObject>;
let failDeletes: boolean;
let failCopies: boolean;
let onDelete: null | (() => Promise<unknown>) = null;
let heads = 0;
let failHeads: boolean;

const notFound = () => Object.assign(new Error('NotFound'), { name: 'NotFound' });
const bucket = {
  async send(command: unknown) {
    if (command instanceof HeadObjectCommand) {
      heads++;
      if (failHeads) throw new Error('storage down');
      const o = objects.get(command.input.Key!);
      if (!o) throw notFound();
      return { ContentLength: o.size, ETag: o.etag, ContentType: o.contentType };
    }
    if (command instanceof DeleteObjectCommand) {
      if (failDeletes) throw new Error('storage down');
      const hook = onDelete;
      onDelete = null;
      await hook?.();
      objects.delete(command.input.Key!);
      return {};
    }
    if (command instanceof CopyObjectCommand) {
      if (failCopies) throw new Error('storage down');
      const source = decodeURI(command.input.CopySource!).split('/').slice(1).join('/');
      const o = objects.get(source);
      if (!o) throw notFound();
      if (command.input.CopySourceIfMatch && command.input.CopySourceIfMatch !== o.etag)
        throw new Error('PreconditionFailed');
      objects.set(command.input.Key!, { ...o, etag: `"${randomUUID()}"` });
      return {};
    }
    throw new Error(`unexpected command ${(command as object).constructor.name}`);
  },
};

let db: Awaited<ReturnType<typeof startPglitePrisma>>;
let prisma: PrismaClient;

function deps(mode: UploadSourceSweepMode | (() => UploadSourceSweepMode), over = {}) {
  return {
    db: prisma,
    getStore: async () => ({ s3: bucket, probe: bucket, bucket: 'b', backend: 'b2' }),
    readMode: async () => (typeof mode === 'function' ? mode() : mode),
    createChangedSourceImage: async ({
      userId,
      url,
      sourceKey,
    }: {
      userId: number;
      url: string;
      sourceKey: string;
    }) => {
      const [row] = await prisma.$queryRaw<{ id: number }[]>`
        INSERT INTO "Image" (url, "userId", "sourceKey", metadata)
        VALUES (${url}, ${userId}, ${sourceKey}, ${JSON.stringify({
        rewrittenFrom: sourceKey,
      })}::jsonb)
        RETURNING id
      `;
      return row;
    },
    mayDelete: () => true,
    onAllowed: () => true,
    now: () => Date.now(),
    ...over,
  } as unknown as UploadSourceSweepDeps;
}

/** A client upload copied away from, queued `ageHours` ago. Returns its key. */
async function queued({
  imageId,
  ageHours = 25,
  etag = '"v1"',
  data = {},
}: {
  imageId: number;
  ageHours?: number;
  etag?: string;
  data?: object;
}) {
  const key = randomUUID();
  objects.set(key, { etag: '"v1"', size: 10, contentType: 'image/png' });
  await prisma.$executeRaw`
    INSERT INTO "JobQueue" (type, "entityType", "entityId", "createdAt", data)
    VALUES ('UploadSourceDelete', 'Image', ${imageId}, ${new Date(Date.now() - ageHours * HOUR)},
            ${JSON.stringify({
              key,
              slice: 'a',
              uploaderId: UPLOADER,
              sourceEtag: etag,
              ...data,
            })}::jsonb)
  `;
  return key;
}

/** Every sweep entry, made due again as if a day had passed. */
const ageEntries = () =>
  prisma.$executeRaw`
    UPDATE "JobQueue" SET "createdAt" = ${new Date(Date.now() - 25 * HOUR)}
    WHERE type = 'UploadSourceDelete'
  `;

async function entry(imageId: number) {
  const [row] = await prisma.$queryRaw<{ data: UploadSourceEntry['data'] }[]>`
    SELECT data FROM "JobQueue" WHERE type = 'UploadSourceDelete' AND "entityId" = ${imageId}
  `;
  return row?.data;
}

const signals = () =>
  prisma.$queryRaw<{ entityId: number; details: Record<string, unknown> }[]>`
    SELECT "entityId", details FROM "ModActivity" WHERE activity = 'upload-source-changed'
  `;
const changedSourceRows = (key: string) =>
  prisma.$queryRaw<{ id: number; url: string }[]>`
    SELECT id, url FROM "Image" WHERE metadata->>'rewrittenFrom' = ${key}
  `;
const heldKeys = async () =>
  (await prisma.$queryRaw<{ key: string }[]>`SELECT key FROM "UploadSourceHeld"`).map((r) => r.key);
/** Rewrites a stored upload, as a client holding its upload grant could. */
const rewrite = (key: string) =>
  objects.set(key, { etag: '"v2"', size: 12, contentType: 'image/png' });

beforeAll(async () => {
  db = await startPglitePrisma(SCHEMA);
  prisma = db.prisma;
});
afterAll(() => db?.stop());
beforeEach(async () => {
  objects = new Map();
  failDeletes = false;
  onDelete = null;
  heads = 0;
  failCopies = false;
  failHeads = false;
  await prisma.$executeRawUnsafe(
    `TRUNCATE ${TABLES.map((t) => `"${t}"`).join(', ')} RESTART IDENTITY`
  );
});

describe('sweepUploadSources', () => {
  it('deletes a due source key no store reads and drops its entry', async () => {
    const key = await queued({ imageId: 1 });
    await sweepUploadSources(deps('on'));
    expect(objects.has(key)).toBe(false);
    expect(await entry(1)).toBeUndefined();
  });

  it('leaves a key inside its 24 h window alone', async () => {
    const key = await queued({ imageId: 1, ageHours: 23 });
    await sweepUploadSources(deps('on'));
    expect(objects.has(key)).toBe(true);
    expect(await entry(1)).toBeDefined();
  });

  it("runs 'on' as a dry run until changed-source rows are hidden in every reader", async () => {
    const key = await queued({ imageId: 1 });
    const result = await sweepUploadSources(deps('on', { onAllowed: () => false }));
    expect(result).toMatchObject({ mode: 'dry-run', would_delete: 1 });
    expect(objects.has(key)).toBe(true);
  });

  it('deletes nothing outside production, whatever the mode', async () => {
    const key = await queued({ imageId: 1 });
    const result = await sweepUploadSources(deps('on', { mayDelete: () => false }));
    expect(result).toMatchObject({ would_delete: 1 });
    expect(objects.has(key)).toBe(true);
    expect(await entry(1)).toBeDefined();
  });

  it('reads nothing while the flag is off', async () => {
    await queued({ imageId: 1 });
    const spy = vi.spyOn(prisma, '$queryRaw');
    const result = await sweepUploadSources(deps('off'));
    expect(spy).not.toHaveBeenCalled();
    expect(result.mode).toBe('off');
    spy.mockRestore();
  });

  it('dry-run counts the key, deletes nothing and moves on to the next entries', async () => {
    const key = await queued({ imageId: 1 });
    const first = await sweepUploadSources(deps('dry-run'));
    expect(first.would_delete).toBe(1);
    expect(objects.has(key)).toBe(true);
    expect((await entry(1)).dryRunAt).toBeTruthy();
    // A second dry run skips what the first counted.
    expect((await sweepUploadSources(deps('dry-run'))).would_delete).toBeUndefined();
    // `on` ignores the stamp.
    await sweepUploadSources(deps('on'));
    expect(objects.has(key)).toBe(false);
  });

  it.each([
    [
      'image',
      (k: string) => prisma.$executeRaw`INSERT INTO "Image" (url, "userId") VALUES (${k}, 1)`,
    ],
    [
      'comic-panel',
      (k: string) =>
        prisma.$executeRaw`INSERT INTO "ComicPanel" ("imageUrl") VALUES (${`https://img.example/${k}`})`,
    ],
    [
      'comic-panel-source',
      (k: string) =>
        prisma.$executeRaw`INSERT INTO "ComicPanel" (metadata) VALUES (${JSON.stringify({
          sourceImageUrl: k,
        })}::jsonb)`,
    ],
    [
      'feedback',
      (k: string) =>
        prisma.$executeRaw`INSERT INTO "Feedback" (context) VALUES (${JSON.stringify({
          screenshotId: k,
        })}::jsonb)`,
    ],
    [
      'article-hold',
      (k: string) =>
        prisma.$executeRaw`INSERT INTO "ArticleContentLinkHold" ("articleId", deferred) VALUES (1, ${[
          k,
        ]})`,
    ],
    [
      'shop',
      (k: string) => prisma.$executeRaw`INSERT INTO "ItemDefinition" ("imageUrl") VALUES (${k})`,
    ],
  ])('keeps a key %s still reads', async (store, seed) => {
    const key = await queued({ imageId: 1 });
    await seed(key);
    const result = await sweepUploadSources(deps('on'));
    expect(objects.has(key)).toBe(true);
    expect(result.heldBy).toEqual({ [store]: 1 });
    // Only an image row's own delete takes the key over; for any other store the entry stays.
    expect(await entry(1)).toEqual(store === 'image' ? undefined : expect.anything());
  });

  it('re-dates kept entries: none reads overdue, and the next run reads only newer entries', async () => {
    const kept: string[] = [];
    for (let id = 1; id <= 3; id++) {
      const key = await queued({ imageId: id, ageHours: 8 * 24 });
      await prisma.$executeRaw`INSERT INTO "Feedback" (context) VALUES (${JSON.stringify({
        screenshotId: key,
      })}::jsonb)`;
      kept.push(key);
    }
    await sweepUploadSources(deps('on'));
    const [{ oldest }] = await prisma.$queryRaw<{ oldest: Date }[]>`
      SELECT min("createdAt") AS oldest FROM "JobQueue" WHERE type = 'UploadSourceDelete'
    `;
    expect((Date.now() - oldest.getTime()) / 60_000).toBeLessThan(
      JOB_QUEUE_OVERDUE_MINUTES.UploadSourceDelete
    );
    expect(oldest.getTime()).toBeGreaterThan(Date.now() - HOUR);

    const fresh = await queued({ imageId: 4 });
    heads = 0;
    await sweepUploadSources(deps('on'));
    expect(objects.has(fresh)).toBe(false);
    expect(heads).toBe(1);
    expect(kept.every((k) => objects.has(k))).toBe(true);
  });

  it('deletes a key once the store that named it lets go of it', async () => {
    const key = await queued({ imageId: 1 });
    await prisma.$executeRaw`INSERT INTO "Feedback" (context) VALUES (${JSON.stringify({
      screenshotId: key,
    })}::jsonb)`;
    await sweepUploadSources(deps('on'));
    expect(objects.has(key)).toBe(true);

    await prisma.$executeRaw`DELETE FROM "Feedback"`;
    // The kept entry was re-dated: it is next read a day later, not on every run.
    await sweepUploadSources(deps('on'));
    expect(objects.has(key)).toBe(true);

    await ageEntries();
    await sweepUploadSources(deps('on'));
    expect(objects.has(key)).toBe(false);
    expect(await entry(1)).toBeUndefined();
  });

  it("keeps a blocked copy's kept entry due, so the next run after its holder lets go deletes it", async () => {
    const key = await queued({ imageId: 1 });
    await prisma.$executeRaw`INSERT INTO "UploadSourceBlockHold" (key, "imageId") VALUES (${key}, 1)`;
    await prisma.$executeRaw`INSERT INTO "Feedback" (context) VALUES (${JSON.stringify({
      screenshotId: key,
    })}::jsonb)`;
    await sweepUploadSources(deps('on'));
    expect(objects.has(key)).toBe(true);

    await prisma.$executeRaw`DELETE FROM "Feedback"`;
    await sweepUploadSources(deps('on'));
    expect(objects.has(key)).toBe(false);
    expect(await entry(1)).toBeUndefined();
  });

  // A block hold and a takedown govern serving only; the key goes by the holders rule like any other.
  it('deletes a key under a block hold that no store reads, and drops its entry', async () => {
    const key = await queued({ imageId: 1 });
    await prisma.$executeRaw`INSERT INTO "Image" (id, url, "userId", "sourceKey") VALUES (1, 'copy', 1, ${key})`;
    await prisma.$executeRaw`INSERT INTO "UploadSourceBlockHold" (key, "imageId") VALUES (${key}, 1)`;
    await sweepUploadSources(deps('on'));
    expect(objects.has(key)).toBe(false);
    expect(await entry(1)).toBeUndefined();
  });

  it('deletes a taken-down key no other store reads, and drops its entry', async () => {
    const key = await queued({ imageId: 1 });
    await prisma.$executeRaw`INSERT INTO "UploadSourceBlockHold" (key, "imageId") VALUES (${key}, 1)`;
    await sweepUploadSources(deps('on'));
    expect(objects.has(key)).toBe(false);
    expect(await entry(1)).toBeUndefined();
  });

  it('keeps a key that content linked to its copy still names', async () => {
    const key = await queued({ imageId: 1 });
    await prisma.$executeRaw`INSERT INTO "Image" (id, url, "sourceKey", "userId") VALUES (1, 'copy', ${key}, ${UPLOADER})`;
    await prisma.$executeRaw`INSERT INTO "ImageConnection" VALUES (1, 5, 'Article')`;
    await prisma.$executeRaw`INSERT INTO "Article" VALUES (5, ${`<img src="https://image.civitai.com/x/${key}/original=true">`})`;
    await sweepUploadSources(deps('on'));
    expect(objects.has(key)).toBe(true);

    expect(await entry(1)).toBeDefined();

    await prisma.$executeRaw`UPDATE "Article" SET content = '<p>edited</p>'`;
    await ageEntries();
    await sweepUploadSources(deps('on'));
    expect(objects.has(key)).toBe(false);
  });

  it('deletes a key whose takedown the CDN sync has not run yet', async () => {
    const key = await queued({ imageId: 1 });
    await prisma.$executeRaw`
      INSERT INTO "JobQueue" (type, "entityType", "entityId", data)
      VALUES ('CdnAccessSync', 'Image', 9, ${JSON.stringify({
        url: 'copy',
        sourceKey: key,
        moderatorDelete: true,
      })}::jsonb)
    `;
    await sweepUploadSources(deps('on'));
    expect(objects.has(key)).toBe(false);
    expect(await entry(1)).toBeUndefined();
  });

  it('keeps a key a save names after the holder read, re-reading just before its group goes', async () => {
    // One group more than the delete concurrency: the second group goes after the first deletes.
    const keys: string[] = [];
    for (let id = 1; id <= 17; id++) keys.push(await queued({ imageId: id, ageHours: 42 - id }));
    const late = keys[16];
    onDelete = async () => {
      await prisma.$executeRaw`INSERT INTO "Image" (url, "userId") VALUES (${late}, 1)`;
    };
    await sweepUploadSources(deps('on'));
    expect(keys.slice(0, 16).filter((k) => objects.has(k))).toEqual([]);
    expect(objects.has(late)).toBe(true);
  });

  it("does not count another row's sourceKey as a holder", async () => {
    const key = await queued({ imageId: 1 });
    await prisma.$executeRaw`INSERT INTO "Image" (url, "userId", "sourceKey") VALUES (${randomUUID()}, 1, ${key})`;
    await sweepUploadSources(deps('on'));
    expect(objects.has(key)).toBe(false);
  });

  it('deletes an orphan copy unless a row holds it', async () => {
    const free = randomUUID();
    const taken = randomUUID();
    for (const [id, key] of [
      [-1, free],
      [-2, taken],
    ] as const) {
      objects.set(key, { etag: '"c"', size: 10, contentType: 'image/png' });
      await prisma.$executeRaw`
        INSERT INTO "JobQueue" (type, "entityType", "entityId", "createdAt", data)
        VALUES ('UploadSourceDelete', 'Image', ${id}, ${new Date(Date.now() - 25 * HOUR)},
                ${JSON.stringify({ key, orphan: true })}::jsonb)
      `;
    }
    await prisma.$executeRaw`INSERT INTO "Image" (url, "userId") VALUES (${taken}, 1)`;
    await sweepUploadSources(deps('on'));
    expect(objects.has(free)).toBe(false);
    expect(objects.has(taken)).toBe(true);
    expect(await entry(-1)).toBeUndefined();
    expect(await entry(-2)).toBeUndefined();
  });

  it('drops the entry of a key that is already gone', async () => {
    const key = await queued({ imageId: 1 });
    objects.delete(key);
    expect((await sweepUploadSources(deps('on'))).gone).toBe(1);
    expect(await entry(1)).toBeUndefined();
  });

  it('counts a failed delete on the entry and keeps it', async () => {
    const key = await queued({ imageId: 1 });
    failDeletes = true;
    await sweepUploadSources(deps('on'));
    expect(objects.has(key)).toBe(true);
    expect((await entry(1)).attempts).toBe(1);
    // Nothing else is queued for the key.
    const [{ count }] = await prisma.$queryRaw<
      { count: number }[]
    >`SELECT count(*)::int AS count FROM "JobQueue"`;
    expect(count).toBe(1);
  });

  it('keeps a key whose state cannot be read, and its entry', async () => {
    const key = await queued({ imageId: 1 });
    failHeads = true;
    const result = await sweepUploadSources(deps('on'));
    expect(result).toMatchObject({ unknown: 1 });
    failHeads = false;
    expect(objects.has(key)).toBe(true);
    expect(await entry(1)).toBeDefined();
  });

  it('skips an entry that has used up its attempts', async () => {
    const key = await queued({ imageId: 1, data: { attempts: UPLOAD_SOURCE_MAX_ATTEMPTS } });
    const result = await sweepUploadSources(deps('on'));
    expect(result).not.toHaveProperty('deleted');
    expect(objects.has(key)).toBe(true);
    expect((await entry(1)).attempts).toBe(UPLOAD_SOURCE_MAX_ATTEMPTS);
  });

  it('reads the flag per batch: a brake mid-run stops the next batch', async () => {
    await prisma.$executeRaw`
      INSERT INTO "JobQueue" (type, "entityType", "entityId", "createdAt", data)
      SELECT 'UploadSourceDelete', 'Image', i, now() - interval '25 hours',
             jsonb_build_object('key', gen_random_uuid()::text, 'orphan', true)
      FROM generate_series(1, 1001) i
    `;
    let reads = 0;
    await sweepUploadSources(deps(() => (reads++ === 0 ? 'on' : 'off')));
    const [{ count }] = await prisma.$queryRaw<
      { count: number }[]
    >`SELECT count(*)::int AS count FROM "JobQueue"`;
    expect(count).toBe(1);
    expect(reads).toBe(2);
  });

  describe('a key changed after its copy', () => {
    it('is signalled on the uploader, ingested once as a normal upload, then deleted', async () => {
      const key = await queued({ imageId: 1 });
      rewrite(key);
      await sweepUploadSources(deps('on'));

      const [signal] = await signals();
      expect(signal).toMatchObject({
        entityId: UPLOADER,
        details: { imageId: 1, slice: 'a', sourceEtag: '"v1"', currentEtag: '"v2"' },
      });
      const [changedRow] = await changedSourceRows(key);
      expect(changedRow.url).not.toBe(key);
      expect(objects.get(changedRow.url)?.size).toBe(12);
      expect(objects.has(key)).toBe(false);
    });

    it('dry-run writes only the signal, and a later `on` run neither signals nor ingests twice', async () => {
      const key = await queued({ imageId: 1 });
      rewrite(key);
      await sweepUploadSources(deps('dry-run'));
      expect(await signals()).toHaveLength(1);
      expect(await changedSourceRows(key)).toHaveLength(0);
      expect(objects.has(key)).toBe(true);

      await sweepUploadSources(deps('on'));
      expect(await signals()).toHaveLength(1);
      expect(await changedSourceRows(key)).toHaveLength(1);
    });

    it('keeps the key and its entry when the copy fails, and ingests on a later run', async () => {
      const key = await queued({ imageId: 1 });
      rewrite(key);
      failCopies = true;
      const result = await sweepUploadSources(deps('on'));
      expect(result).toMatchObject({ unknown: 1 });
      expect(objects.has(key)).toBe(true);
      expect(objects.size).toBe(1);
      expect(await entry(1)).toBeDefined();
      expect(await changedSourceRows(key)).toHaveLength(0);

      failCopies = false;
      await sweepUploadSources(deps('on'));
      expect(await changedSourceRows(key)).toHaveLength(1);
      expect(objects.has(key)).toBe(false);
    });

    it('reuses a changed-source row an interrupted run already wrote', async () => {
      const key = await queued({ imageId: 1 });
      rewrite(key);
      await prisma.$executeRaw`
        INSERT INTO "Image" (url, "userId", "sourceKey", metadata)
        VALUES (${randomUUID()}, ${UPLOADER}, ${key}, ${JSON.stringify({
        rewrittenFrom: key,
      })}::jsonb)
      `;
      await sweepUploadSources(deps('on'));
      expect(await changedSourceRows(key)).toHaveLength(1);
      expect(objects.has(key)).toBe(false);
    });

    it('does not take a row whose metadata alone names the key as already ingested', async () => {
      const key = await queued({ imageId: 1 });
      rewrite(key);
      await prisma.$executeRaw`
        INSERT INTO "Image" (url, "userId", metadata)
        VALUES (${randomUUID()}, ${UPLOADER}, ${JSON.stringify({ rewrittenFrom: key })}::jsonb)
      `;
      await sweepUploadSources(deps('on'));
      expect(
        await prisma.$queryRaw`SELECT 1 FROM "Image" WHERE "sourceKey" = ${key} AND metadata ? 'rewrittenFrom'`
      ).toHaveLength(1);
    });

    it('past the daily cap is held: kept, marked, not ingested, and ingested once the cap allows', async () => {
      for (let i = 0; i < 3; i++)
        await prisma.$executeRaw`
          INSERT INTO "Image" (url, "userId", metadata)
          VALUES (${randomUUID()}, ${UPLOADER}, ${JSON.stringify({
          rewrittenFrom: randomUUID(),
        })}::jsonb)
        `;
      const key = await queued({ imageId: 1 });
      rewrite(key);
      expect((await sweepUploadSources(deps('on'))).capped).toBe(1);
      expect(objects.has(key)).toBe(true);
      expect((await entry(1)).changed).toMatchObject({ held: true });
      expect(await changedSourceRows(key)).toHaveLength(0);
      // Listed for the CDN sync to deny, and a sync of the key queued.
      expect(await heldKeys()).toEqual([key]);
      expect(await prisma.$queryRaw`SELECT "entityId", payload FROM "CdnSyncQueued"`).toEqual([
        { entityId: 1, payload: { sourceKey: key } },
      ]);

      const tomorrow = Date.now() + 25 * HOUR;
      await sweepUploadSources(deps('on', { now: () => tomorrow }));
      expect(await changedSourceRows(key)).toHaveLength(1);
      expect(objects.has(key)).toBe(false);
      expect(await signals()).toHaveLength(1);
      expect(await heldKeys()).toEqual([]);
    });
  });
});
