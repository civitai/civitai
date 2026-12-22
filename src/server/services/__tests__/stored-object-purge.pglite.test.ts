import {
  CopyObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
} from '@aws-sdk/client-s3';
import { fakeVersionedBucket } from '@civitai/storage/testing/fake-versioned-bucket';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';

const { stores, flags, located, resolver, trainingQuarantine } = vi.hoisted(() => ({
  resolver: { deregistered: [] as number[], deregisterDown: false },
  stores: { b2: null as unknown, r2: null as unknown },
  flags: {
    locate: true,
    delete: true,
    trainingPurge: true,
    trainingDryRun: false,
    cap: null as string | null,
  },
  trainingQuarantine: { current: undefined as unknown },
  located: new Map<number, { status: number; body?: unknown; raw?: string; timeout?: true }>(),
}));

vi.mock('~/env/server', () => ({
  env: new Proxy({} as Record<string, unknown>, {
    get: (_target, prop: string) =>
      ((
        {
          STORAGE_RESOLVER_INTERNAL_URL: 'http://resolver.test',
          STORAGE_RESOLVER_INTERNAL_TOKEN: 'token',
          IS_BUILD: false,
          S3_UPLOAD_ENDPOINT: 'https://r2.test',
          S3_UPLOAD_B2_ENDPOINT: 'https://s3.us-west-004.backblazeb2.com',
        } as Record<string, unknown>
      )[prop]),
  }),
}));
vi.mock('~/utils/s3-utils', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getB2S3Client: () => stores.b2,
  getS3Client: () => stores.r2,
  getTrainingQuarantine: () => trainingQuarantine.current,
}));
vi.mock('~/server/flipt/client', async (importOriginal) => {
  const actual = await importOriginal<typeof FliptClient>();
  return {
    ...actual,
    isFlipt: async (flag: string) =>
      flag === actual.FLIPT_FEATURE_FLAGS.STORAGE_RESOLVER_LOCATE
        ? flags.locate
        : flag === actual.FLIPT_FEATURE_FLAGS.DELETED_FILE_PURGE_DELETE
        ? flags.delete
        : flag === actual.FLIPT_FEATURE_FLAGS.TRAINING_DATA_PURGE
        ? flags.trainingPurge
        : flag === actual.FLIPT_FEATURE_FLAGS.TRAINING_DATA_PURGE_DRY_RUN
        ? flags.trainingDryRun
        : false,
    getFliptVariant: async (flag: string) =>
      flag === actual.FLIPT_FEATURE_FLAGS.TRAINING_DATA_PURGE_CAP ? flags.cap : null,
  };
});

import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { alertText, processDeletedFiles } from '~/server/jobs/purge-replaced-files';
import { deleteOldTrainingData, runTrainingPurge } from '~/server/jobs/delete-old-training-data';
import {
  COPY_OBJECT_MAX_BYTES,
  purgeStoredObject,
} from '~/server/services/stored-object-purge.service';
import { getUploadBucket, modelFileUrlsFor, resolveModelFileDeleteTarget } from '~/utils/s3-utils';

const SCHEMA = `
  CREATE TABLE "ModelFile" (
    id int PRIMARY KEY, "modelVersionId" int, url text, "deletedAt" timestamp(3),
    "dataPurged" bool DEFAULT false, metadata jsonb, type text DEFAULT 'Model',
    visibility text DEFAULT 'Private'
  );
  CREATE TABLE "File" (id serial PRIMARY KEY, url text);
  CREATE TABLE "ModelVersion" (
    id int PRIMARY KEY, "uploadType" text, "trainingStatus" text,
    "createdAt" timestamp(3) DEFAULT now(), flags int DEFAULT 0
  );
  CREATE TABLE "CsamReport" (
    id serial PRIMARY KEY, "reportSentAt" timestamp(3), "archivedAt" timestamp(3), details jsonb
  );
`;

/** An R2 bucket set without versioning: listings answer 501; HEAD and plain delete work. */
function fakeR2() {
  const objects = new Set<string>();
  let down = false;
  const id = (bucket?: string, key?: string) => `${bucket}/${key}`;
  const pinned = new Set<string>();
  return {
    put: (bucket: string, key: string) => objects.add(id(bucket, key)),
    pin: (bucket: string, key: string) => pinned.add(id(bucket, key)),
    has: (bucket: string, key: string) => objects.has(id(bucket, key)),
    goDown: () => {
      down = true;
    },
    async send(command: unknown) {
      if (down) throw Object.assign(new Error('timeout'), { $metadata: { httpStatusCode: 503 } });
      if (command instanceof HeadObjectCommand) {
        if (objects.has(id(command.input.Bucket, command.input.Key))) return { ContentLength: 1 };
        throw Object.assign(new Error('not found'), { name: 'NotFound' });
      }
      if (command instanceof ListObjectVersionsCommand)
        throw Object.assign(new Error('no versioning'), {
          name: 'NotImplemented',
          $metadata: { httpStatusCode: 501 },
        });
      if (command instanceof DeleteObjectCommand) {
        const target = id(command.input.Bucket, command.input.Key);
        if (!pinned.has(target)) objects.delete(target);
        return {};
      }
      throw new Error(`fake r2: unexpected ${(command as object).constructor.name}`);
    },
  };
}

let h: Awaited<ReturnType<typeof startPglitePrisma>>;
let b2: ReturnType<typeof fakeVersionedBucket>;
let r2: ReturnType<typeof fakeR2>;
const B2 = () => getUploadBucket('b2');
const SETTLED = 'civitai-prod-settled';
const DELIVERY = 'civitai-delivery-worker-prod';
// An allowlisted address that holds nothing, so the resolver's answer says where the object is.
const URL_WITHOUT_PLACE = 'https://civitai-delivery-worker-prod.r2.test/recorded/abc.zip';
const SETTLED_URL = `https://${SETTLED}.r2.test/abc.zip`;

const resolverHas = (
  fileId: number,
  object: {
    backend: string;
    bucket: string | null;
    key: string;
    altKey?: string | null;
    otherFileIds?: number[];
    otherFileCount?: number;
    otherAttachmentCount?: number;
  }
) =>
  located.set(fileId, {
    status: 200,
    body: {
      status: 'found',
      fileId,
      altKey: null,
      otherFileIds: [],
      otherFileCount: object.otherFileIds?.length ?? 0,
      otherAttachmentCount: 0,
      ...object,
    },
  });

const seedFile = (
  id: number,
  deletedDaysAgo: number | null,
  versionId = 10,
  url = URL_WITHOUT_PLACE
) =>
  h.pg.query(
    `INSERT INTO "ModelFile" (id, "modelVersionId", url, "deletedAt")
     VALUES ($1, $2, $3, CASE WHEN $4::int IS NULL THEN NULL ELSE now() - $4::int * interval '1 day' END)`,
    [id, versionId, url, deletedDaysAgo]
  );

const purge = (fileId: number, { url = URL_WITHOUT_PLACE, log = vi.fn() } = {}) =>
  purgeStoredObject({ fileId, url, dataPurged: false, log });

/** Runs `act` when the resolver is asked for the second time: the re-read right before a delete. */
const onSecondLocate = (act: () => unknown) => {
  type Fetch = (url: string, init: { body: string }) => Promise<Response>;
  const answer = vi.mocked(fetch).getMockImplementation() as unknown as Fetch;
  let calls = 0;
  vi.mocked(fetch).mockImplementation((async (url: string, init: { body: string }) => {
    if (!url.endsWith('/deregister') && ++calls === 2) await act();
    return answer(url, init);
  }) as unknown as typeof fetch);
};

beforeAll(async () => {
  h = await startPglitePrisma(SCHEMA);
  dbMock.dbWrite.$queryRaw.mockImplementation((...a: Parameters<typeof h.prisma.$queryRaw>) =>
    h.prisma.$queryRaw(...a)
  );
  dbMock.dbWrite.$executeRaw.mockImplementation((...a: Parameters<typeof h.prisma.$executeRaw>) =>
    h.prisma.$executeRaw(...a)
  );
});
afterAll(() => h.stop());
beforeEach(async () => {
  b2 = fakeVersionedBucket();
  r2 = fakeR2();
  stores.b2 = b2;
  stores.r2 = r2;
  flags.locate = true;
  flags.delete = true;
  located.clear();
  resolver.deregistered = [];
  resolver.deregisterDown = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: { body: string }) => {
      if (url.endsWith('/deregister')) {
        if (resolver.deregisterDown) return new Response('down', { status: 503 });
        const { fileIds } = JSON.parse(init.body) as { fileIds: number[] };
        resolver.deregistered.push(...fileIds);
        return new Response(JSON.stringify({ deleted: fileIds.length }), { status: 200 });
      }
      const { fileId } = JSON.parse(init.body) as { fileId: number };
      const answer = located.get(fileId) ?? { status: 404, body: { status: 'none', fileId } };
      if (answer.timeout) throw new DOMException('The operation timed out.', 'TimeoutError');
      return new Response(answer.raw ?? JSON.stringify(answer.body ?? {}), {
        status: answer.status,
      });
    })
  );
  await h.pg.exec(
    'DELETE FROM "ModelFile"; DELETE FROM "CsamReport"; DELETE FROM "File"; DELETE FROM "ModelVersion";'
  );
  await seedFile(1, 31);
});

describe('purgeStoredObject', () => {
  it('deletes every version at the located B2 key and leaves a prefix neighbour', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
    b2.putVersion('abc.zip');
    b2.putVersion('abc.zip');
    b2.putDeleteMarker('abc.zip');
    b2.putVersion('abc.zip.bak');
    const log = vi.fn();

    expect(await purge(1, { log })).toMatchObject({ outcome: 'purged', locate: 'found' });
    expect(b2.entriesFor('abc.zip')).toEqual([]);
    expect(b2.entriesFor('abc.zip.bak')).toHaveLength(1);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ fileId: 1, backend: 'b2', key: 'abc.zip' })
    );
  });

  it('deletes a file moved from R2 at its key in B2 and the copy left in R2', async () => {
    resolverHas(1, { backend: 'cloudflare', bucket: SETTLED, key: 'm/abc.zip' });
    r2.put(SETTLED, 'm/abc.zip');
    b2.putVersion('m/abc.zip');

    expect(await purge(1)).toMatchObject({ outcome: 'purged', locate: 'found' });
    expect(r2.has(SETTLED, 'm/abc.zip')).toBe(false);
    expect(b2.entriesFor('m/abc.zip')).toEqual([]);
  });

  it('deletes nothing for an R2 key the resolver holds without a bucket', async () => {
    resolverHas(1, { backend: 'cloudflare', bucket: null, key: 'm/abc.zip' });
    r2.put(DELIVERY, 'm/abc.zip');

    expect(await purge(1)).toEqual({ outcome: 'marked', reason: 'bucket-unknown' });
    expect(r2.has(DELIVERY, 'm/abc.zip')).toBe(true);
  });

  it('deletes nothing when the resolver leaves out the attachment count', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
    const answer = located.get(1)!;
    const { otherAttachmentCount: _, ...rest } = answer.body as Record<string, unknown>;
    located.set(1, { ...answer, body: rest });
    b2.putVersion('abc.zip');

    expect(await purge(1)).toEqual({ outcome: 'marked', reason: 'locate-failed' });
    expect(b2.entriesFor('abc.zip')).toHaveLength(1);
  });

  it('keeps an object an attachment is stored at', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip', otherAttachmentCount: 1 });
    b2.putVersion('abc.zip');

    expect(await purge(1)).toMatchObject({ outcome: 'marked', reason: 'shared' });
    expect(b2.entriesFor('abc.zip')).toHaveLength(1);
  });

  it('keeps an object an attachment the resolver does not know records', async () => {
    resolverHas(1, { backend: 'cloudflare', bucket: SETTLED, key: 'm/abc.zip' });
    r2.put(SETTLED, 'm/abc.zip');
    await h.pg.query('INSERT INTO "File" (url) VALUES ($1)', [
      `https://${DELIVERY}.r2.test/m/abc.zip`,
    ]);

    expect(await purge(1)).toMatchObject({ outcome: 'marked', reason: 'shared' });
    expect(r2.has(SETTLED, 'm/abc.zip')).toBe(true);
  });

  it('keeps an object a live file records at the same key in another bucket', async () => {
    resolverHas(1, { backend: 'cloudflare', bucket: SETTLED, key: 'm/abc.zip' });
    r2.put(SETTLED, 'm/abc.zip');
    await seedFile(2, null, 11, `https://${DELIVERY}.r2.test/m/abc.zip`);

    expect(await purge(1)).toMatchObject({ outcome: 'marked', reason: 'shared' });
    expect(r2.has(SETTLED, 'm/abc.zip')).toBe(true);
  });

  it('deletes the object at the undecoded key when only that one exists', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'a b.zip', altKey: 'a%20b.zip' });
    b2.putVersion('a%20b.zip');

    expect(await purge(1)).toMatchObject({ outcome: 'purged', locate: 'found' });
    expect(b2.entriesFor('a%20b.zip')).toEqual([]);
  });

  it('deletes nothing when both the key and the undecoded key exist', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'a b.zip', altKey: 'a%20b.zip' });
    b2.putVersion('a b.zip');
    b2.putVersion('a%20b.zip');

    expect(await purge(1)).toEqual({ outcome: 'marked', reason: 'location-ambiguous' });
    expect(b2.entriesFor('a b.zip')).toHaveLength(1);
    expect(b2.entriesFor('a%20b.zip')).toHaveLength(1);
  });

  it('keeps an object another live file is registered at', async () => {
    await seedFile(2, null, 11);
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip', otherFileIds: [2] });
    b2.putVersion('abc.zip');

    expect(await purge(1)).toMatchObject({ outcome: 'marked', reason: 'shared', sharer: 2 });
    expect(b2.entriesFor('abc.zip')).toHaveLength(1);
  });

  it('keeps an object a sharer the main database does not know is registered at', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip', otherFileIds: [999] });
    b2.putVersion('abc.zip');

    expect(await purge(1)).toMatchObject({ outcome: 'marked', reason: 'shared' });
    expect(b2.entriesFor('abc.zip')).toHaveLength(1);
  });

  it('holds an object whose version is on an open report', async () => {
    await h.pg.exec(`INSERT INTO "CsamReport" (details) VALUES ('{"modelVersionIds":[10]}')`);
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
    b2.putVersion('abc.zip');

    expect(await purge(1)).toEqual({ outcome: 'held' });
    expect(b2.entriesFor('abc.zip')).toHaveLength(1);
  });

  it('only reports what it would delete while the delete switch is off', async () => {
    flags.delete = false;
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
    b2.putVersion('abc.zip');

    expect(await purge(1)).toEqual({
      outcome: 'report-only',
      wouldDelete: [{ backend: 'b2', bucket: B2(), key: 'abc.zip' }],
    });
    expect(b2.entriesFor('abc.zip')).toHaveLength(1);
  });

  it('asks for the resolver before anything else while the locate switch is off', async () => {
    flags.locate = false;
    b2.putVersion('abc.zip');

    expect(await purge(1)).toEqual({ outcome: 'marked', reason: 'needs-locate' });
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it.each([
    ['an unknown store', { backend: 'wasabi', bucket: 'x', key: 'abc.zip' }],
    ['a B2 answer with no bucket', { backend: 'backblaze', bucket: null, key: 'abc.zip' }],
    [
      'a partial sharer list',
      { backend: 'backblaze', bucket: 'x', key: 'abc.zip', otherFileIds: [2], otherFileCount: 3 },
    ],
  ])('deletes nothing on %s from the resolver', async (_name, object) => {
    resolverHas(1, object);
    b2.putVersion('abc.zip');

    expect(await purge(1)).toEqual({ outcome: 'marked', reason: 'locate-failed' });
    expect(b2.entriesFor('abc.zip')).toHaveLength(1);
  });

  it('deletes nothing when R2 cannot answer', async () => {
    resolverHas(1, { backend: 'cloudflare', bucket: SETTLED, key: 'm/abc.zip' });
    b2.putVersion('m/abc.zip');
    r2.goDown();

    expect(await purge(1)).toEqual({ outcome: 'marked', reason: 'r2-failed' });
    expect(b2.entriesFor('m/abc.zip')).toHaveLength(1);
  });

  it('marks a version that survives the delete', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
    b2.putVersion('abc.zip');
    b2.pinVersions('abc.zip');

    expect(await purge(1)).toEqual({ outcome: 'marked', reason: 'version-remains' });
  });
  it('holds an object a report opened on right before the delete', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
    b2.putVersion('abc.zip');
    onSecondLocate(() =>
      h.pg.exec(`INSERT INTO "CsamReport" (details) VALUES ('{"modelVersionIds":[10]}')`)
    );

    expect(await purge(1)).toEqual({ outcome: 'held' });
    expect(b2.entriesFor('abc.zip')).toHaveLength(1);
  });

  it('deletes nothing when the resolver moves the object mid-purge', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
    b2.putVersion('abc.zip');
    onSecondLocate(() => resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'moved.zip' }));

    expect(await purge(1)).toEqual({ outcome: 'marked', reason: 'moved-during-purge' });
    expect(b2.entriesFor('abc.zip')).toHaveLength(1);
  });

  it('marks an R2 object that survives the delete', async () => {
    resolverHas(1, { backend: 'cloudflare', bucket: SETTLED, key: 'm/abc.zip' });
    r2.put(SETTLED, 'm/abc.zip');
    r2.pin(SETTLED, 'm/abc.zip');

    expect(await purge(1)).toEqual({ outcome: 'marked', reason: 'version-remains' });
  });

  it('keeps an object the resolver has no record of, for a person', async () => {
    await h.pg.query('UPDATE "ModelFile" SET url = $1 WHERE id = 1', [SETTLED_URL]);
    r2.put(SETTLED, 'abc.zip');

    expect(await purge(1, { url: SETTLED_URL })).toEqual({
      outcome: 'marked',
      reason: 'no-record',
    });
    expect(r2.has(SETTLED, 'abc.zip')).toBe(true);
  });

  it('keeps a purged-flagged row whose R2 key has no bucket', async () => {
    resolverHas(1, { backend: 'cloudflare', bucket: null, key: 'abc.zip' });

    expect(
      await purgeStoredObject({ fileId: 1, url: URL_WITHOUT_PLACE, dataPurged: true, log: vi.fn() })
    ).toEqual({ outcome: 'marked', reason: 'bucket-unknown' });
  });

  it('deletes nothing in a bucket outside the allowlist', async () => {
    resolverHas(1, { backend: 'cloudflare', bucket: 'someone-elses-bucket', key: 'abc.zip' });
    r2.put('someone-elses-bucket', 'abc.zip');

    expect(await purge(1)).toEqual({ outcome: 'marked', reason: 'not-allowed' });
    expect(r2.has('someone-elses-bucket', 'abc.zip')).toBe(true);
  });

  it.each([
    ['a 404 with no body', { status: 404, raw: '' }],
    ['an HTML 404', { status: 404, raw: '<html><body>Not Found</body></html>' }],
    ['a 404 for another file', { status: 404, body: { status: 'none', fileId: 2 } }],
    [
      'an answer for another file',
      {
        status: 200,
        body: {
          status: 'found',
          fileId: 2,
          backend: 'cloudflare',
          bucket: SETTLED,
          key: 'abc.zip',
          altKey: null,
          otherFileIds: [],
          otherFileCount: 0,
        },
      },
    ],
  ])('deletes and drops nothing on %s from the resolver', async (_name, answer) => {
    located.set(1, answer);
    r2.put(SETTLED, 'abc.zip');

    expect(
      await purgeStoredObject({ fileId: 1, url: SETTLED_URL, dataPurged: true, log: vi.fn() })
    ).toEqual({ outcome: 'marked', reason: 'locate-failed' });
    expect(r2.has(SETTLED, 'abc.zip')).toBe(true);
  });

  it('names a resolver timeout apart from other lookup failures', async () => {
    located.set(1, { status: 0, timeout: true });

    expect(await purge(1)).toEqual({ outcome: 'marked', reason: 'locate-timeout' });
  });

  it('deletes nothing when the row is restored before the delete', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
    b2.putVersion('abc.zip');
    onSecondLocate(() => h.pg.exec('UPDATE "ModelFile" SET "deletedAt" = NULL WHERE id = 1'));

    expect(await purge(1)).toEqual({ outcome: 'row-changed' });
    expect(b2.entriesFor('abc.zip')).toHaveLength(1);
  });

  it('deletes nothing when the row now records another url', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
    b2.putVersion('abc.zip');

    expect(await purge(1, { url: SETTLED_URL })).toEqual({ outcome: 'row-changed' });
    expect(b2.entriesFor('abc.zip')).toHaveLength(1);
  });

  describe('a sharer recorded under another url for the same object', () => {
    const sharerUrls = {
      'the R2 virtual-host form': `https://${SETTLED}.r2.test/m/abc.zip`,
      'the R2 path form': `https://r2.test/${SETTLED}/m/abc.zip`,
      'the B2 path form': `https://s3.us-west-004.backblazeb2.com/${B2()}/m/abc.zip`,
      'the B2 virtual-host form': `https://${B2()}.s3.us-west-004.backblazeb2.com/m/abc.zip`,
    };
    const locatedInR2 = () => {
      resolverHas(1, { backend: 'cloudflare', bucket: SETTLED, key: 'm/abc.zip' });
      r2.put(SETTLED, 'm/abc.zip');
    };

    it('builds every form a row may record, each parsing back to its place', () => {
      const r2Place = { backend: 'default' as const, bucket: SETTLED, key: 'm/abc.zip' };
      const b2Place = { backend: 'b2' as const, bucket: B2(), key: 'm/abc.zip' };
      const urls = [...modelFileUrlsFor(r2Place), ...modelFileUrlsFor(b2Place)];

      expect(new Set(urls)).toEqual(new Set(Object.values(sharerUrls)));
      expect(urls.map(resolveModelFileDeleteTarget)).toEqual(
        [r2Place, r2Place, b2Place, b2Place].map((p) => ({ ok: true, ...p }))
      );
    });

    it.each(Object.entries(sharerUrls))('keeps the object for %s', async (_form, url) => {
      locatedInR2();
      await seedFile(2, null, 11, url);

      expect(await purge(1)).toMatchObject({ outcome: 'marked', reason: 'shared' });
      expect(r2.has(SETTLED, 'm/abc.zip')).toBe(true);
    });

    it('keeps the object for a sharer deleted within its 30 days', async () => {
      locatedInR2();
      await seedFile(2, 10, 11, sharerUrls['the R2 path form']);

      expect(await purge(1)).toMatchObject({ outcome: 'marked', reason: 'shared' });
    });

    it('deletes the object once the sharer is past its 30 days', async () => {
      locatedInR2();
      await seedFile(2, 40, 11, sharerUrls['the R2 path form']);

      expect(await purge(1)).toMatchObject({ outcome: 'purged', locate: 'found' });
      expect(r2.has(SETTLED, 'm/abc.zip')).toBe(false);
    });
  });
});

describe('processDeletedFiles', () => {
  const fileRow = async (id: number) =>
    (
      await h.pg.query<{ dataPurged: boolean; metadata: Record<string, unknown> | null }>(
        'SELECT "dataPurged", metadata FROM "ModelFile" WHERE id = $1',
        [id]
      )
    ).rows[0];
  const run = () => processDeletedFiles({ startedAt: Date.now() });
  const setMetadata = (id: number, metadata: object) =>
    h.pg.query('UPDATE "ModelFile" SET metadata = $2 WHERE id = $1', [
      id,
      JSON.stringify(metadata),
    ]);
  const unknownStore = { backend: 'wasabi', bucket: 'x', key: 'abc.zip' };

  it('drops the row and its resolver entry once the object is gone', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
    b2.putVersion('abc.zip');

    expect((await run()).counts).toEqual({ purged: 1 });
    expect(await fileRow(1)).toBeUndefined();
    expect(resolver.deregistered).toEqual([1]);
  });

  it('keeps an object a live dataset shares and names it, while purging another row', async () => {
    const urlOf = (name: string) => URL_WITHOUT_PLACE.replace('abc.zip', name);
    await seedFile(2, null, 11, urlOf('partner.zip'));
    await seedFile(3, 31, 12, urlOf('own.zip'));
    await h.pg.exec(`UPDATE "ModelFile" SET type = 'Training Data'`);
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip', otherFileIds: [2] });
    resolverHas(3, { backend: 'backblaze', bucket: B2(), key: 'own.zip' });
    b2.putVersion('abc.zip');
    b2.putVersion('own.zip');

    expect((await run()).counts).toEqual({ purged: 1, 'marked:shared': 1 });
    expect((await fileRow(1)).metadata).toMatchObject({
      purgeSkipReason: 'shared',
      purgeMarkSharer: 2,
    });
    expect(b2.entriesFor('abc.zip')).toHaveLength(1);
    expect(await fileRow(3)).toBeUndefined();
    expect(b2.entriesFor('own.zip')).toHaveLength(0);
  });

  it('names the sharer in the report while deletes are off', async () => {
    await seedFile(2, null, 11);
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip', otherFileIds: [2] });
    flags.delete = false;

    expect((await run()).counts).toEqual({ 'report:shared': 1 });
    expect((await fileRow(1)).metadata).toMatchObject({
      lastPurgeReport: { outcome: 'marked', reason: 'shared', sharer: 2 },
    });
  });

  it("clears an earlier mark's sharer when the main database knows none", async () => {
    await setMetadata(1, { purgeMarkSharer: 5, purgeSkipSharer: 9 });
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip', otherFileIds: [999] });

    expect((await run()).counts).toEqual({ 'marked:shared': 1 });
    const { metadata } = await fileRow(1);
    expect(metadata).toHaveProperty('purgeMarkSharer', null);
    expect(metadata).toHaveProperty('purgeSkipSharer', 9);
  });

  it('keeps a row it could not purge, marked, and retries it outside the main queue', async () => {
    resolverHas(1, unknownStore);

    expect((await run()).counts).toEqual({ 'marked:locate-failed': 1 });
    expect((await fileRow(1)).metadata).toMatchObject({
      purgeSkipReason: 'locate-failed',
      purgeAttempts: 1,
    });

    expect((await run()).counts).toEqual({ 'marked:locate-failed': 1 });
    expect((await fileRow(1)).metadata).toMatchObject({ purgeAttempts: 2 });
  });

  it('starts its own count on a row the training purge marked for want of a quarantine', async () => {
    resolverHas(1, unknownStore);
    await setMetadata(1, {
      purgeSkippedAt: '2026-01-01T00:00:00.000Z',
      purgeSkipReason: 'quarantine-copy-failed',
      purgeAttempts: 5,
    });

    expect((await run()).counts).toEqual({ 'marked:locate-failed': 1 });
    expect((await fileRow(1)).metadata).toMatchObject({ purgeAttempts: 1 });
  });

  it('stops retrying after five attempts and names the row for a person', async () => {
    resolverHas(1, unknownStore);
    await setMetadata(1, {
      purgeSkippedAt: '2026-01-01T00:00:00.000Z',
      purgeSkipReason: 'locate-failed',
      purgeAttempts: 5,
    });

    const state = await run();

    expect(state.counts).toEqual({ 'marked:retries-exhausted': 1 });
    expect(state.needsPerson).toEqual([1]);
    expect((await run()).counts).toEqual({});
  });

  it('marks nothing and keeps the row queued while deletes are off', async () => {
    flags.delete = false;
    resolverHas(1, unknownStore);

    expect((await run()).counts).toEqual({ 'report:locate-failed': 1 });
    const { metadata } = await fileRow(1);
    expect(metadata).not.toHaveProperty('purgeSkipReason');
    expect(metadata).toMatchObject({ lastPurgeReport: { reason: 'locate-failed' } });
    expect((await run()).counts).toEqual({ 'report:locate-failed': 1 });
  });

  it('counts a row waiting for the lookup more than 3 days past due, and only that one', async () => {
    flags.locate = false;
    await seedFile(2, 32);
    await seedFile(3, 34);

    expect((await run()).needsLocateOverdue).toBe(1);
  });

  it('returns rows that waited for the lookup to the main queue once it is on', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
    b2.putVersion('abc.zip');
    await setMetadata(1, {
      purgeSkippedAt: '2026-01-01T00:00:00.000Z',
      purgeSkipReason: 'needs-locate',
      purgeAttempts: 1,
    });

    expect((await run()).counts).toEqual({ purged: 1 });
  });

  it('takes a row the training purge marked for want of a quarantine', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
    b2.putVersion('abc.zip');
    await setMetadata(1, {
      purgeSkippedAt: '2026-01-01T00:00:00.000Z',
      purgeSkipReason: 'r2-no-quarantine',
      purgeAttempts: 1,
    });

    expect((await run()).counts).toEqual({ purged: 1 });
  });

  it('CONTROL: leaves a row with any other final mark', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
    b2.putVersion('abc.zip');
    await setMetadata(1, {
      purgeSkippedAt: '2026-01-01T00:00:00.000Z',
      purgeSkipReason: 'object-not-found',
      purgeAttempts: 1,
    });

    expect((await run()).counts).toEqual({});
  });

  it('keeps the row, purged, until its resolver entry is removed', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
    b2.putVersion('abc.zip');
    resolver.deregisterDown = true;

    expect((await run()).counts).toEqual({ purged: 1, 'marked:deregister-failed': 1 });
    expect(await fileRow(1)).toMatchObject({
      dataPurged: true,
      metadata: { purgeSkipReason: 'deregister-failed' },
    });

    resolver.deregisterDown = false;
    expect((await run()).counts).toEqual({ 'already-gone': 1 });
    expect(await fileRow(1)).toBeUndefined();
  });

  it('stops after five dependency errors in a row and leaves the rest queued', async () => {
    for (const id of [2, 3, 4, 5, 6, 7]) await seedFile(id, 31);
    for (const id of [1, 2, 3, 4, 5, 6, 7]) resolverHas(id, unknownStore);

    const { counts } = await run();

    expect(counts['marked:locate-failed']).toBe(5);
    expect(counts['stopped:dependency-errors']).toBe(1);
    expect((await fileRow(7)).metadata).toBeNull();
  });

  it('keeps a row restored while its object was being deleted', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
    b2.putVersion('abc.zip');
    type Fetch = (url: string, init: { body: string }) => Promise<Response>;
    const answer = vi.mocked(fetch).getMockImplementation() as unknown as Fetch;
    vi.mocked(fetch).mockImplementation((async (url: string, init: { body: string }) => {
      if (url.endsWith('/deregister'))
        await h.pg.exec('UPDATE "ModelFile" SET "deletedAt" = NULL WHERE id = 1');
      return answer(url, init);
    }) as unknown as typeof fetch);

    expect((await run()).counts).toEqual({ purged: 1, 'row-changed': 1 });
    expect(await fileRow(1)).toBeDefined();
  });

  it('clears the hold note once a run is no longer held', async () => {
    flags.delete = false;
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
    b2.putVersion('abc.zip');
    await setMetadata(1, { heldAsOf: '2026-01-01T00:00:00.000Z' });

    expect((await run()).counts).toEqual({ 'report-only': 1 });
    expect((await fileRow(1)).metadata).not.toHaveProperty('heldAsOf');
  });

  it('drops no purged-flagged row while deletes are off', async () => {
    flags.delete = false;
    await h.pg.query('UPDATE "ModelFile" SET "dataPurged" = true WHERE id = 1');
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });

    expect((await run()).counts).toEqual({ 'report-only': 1 });
    expect(await fileRow(1)).toBeDefined();
    expect(resolver.deregistered).toEqual([]);
  });

  it('keeps a row it purged that the resolver lost track of while deletes are off', async () => {
    flags.delete = false;
    await h.pg.query('UPDATE "ModelFile" SET "dataPurged" = true WHERE id = 1');
    await setMetadata(1, {
      purgeSkippedAt: '2026-01-01T00:00:00.000Z',
      purgeSkipReason: 'deregister-failed',
      purgeAttempts: 1,
    });

    expect((await run()).counts).toEqual({ 'report-only': 1 });
    expect(await fileRow(1)).toBeDefined();
  });

  it('keeps the row and the object when the recorded address is outside the allowlist', async () => {
    await h.pg.query('UPDATE "ModelFile" SET url = $1 WHERE id = 1', [
      'https://orchestration.example.test/v2/abc.zip',
    ]);
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
    b2.putVersion('abc.zip');

    const state = await run();

    expect(state.counts).toEqual({ 'marked:not-allowed': 1 });
    expect(await fileRow(1)).toBeDefined();
    expect(b2.entriesFor('abc.zip')).toHaveLength(1);
  });

  it('keeps a purged-flagged row the resolver has no record of, for a person', async () => {
    await h.pg.query('UPDATE "ModelFile" SET "dataPurged" = true WHERE id = 1');

    const state = await run();

    expect(state.counts).toEqual({ 'marked:no-record': 1 });
    expect(state.needsPerson).toEqual([1]);
    expect(await fileRow(1)).toMatchObject({ metadata: { purgeSkipReason: 'no-record' } });
    expect((await run()).counts).toEqual({});
  });

  it('drops a row it purged once the resolver no longer has its record', async () => {
    await h.pg.query('UPDATE "ModelFile" SET "dataPurged" = true WHERE id = 1');
    await setMetadata(1, {
      purgeSkippedAt: '2026-01-01T00:00:00.000Z',
      purgeSkipReason: 'deregister-failed',
      purgeAttempts: 1,
    });

    expect((await run()).counts).toEqual({ 'already-gone': 1 });
    expect(await fileRow(1)).toBeUndefined();
  });

  it('notes a held row and leaves it and its object', async () => {
    await seedFile(2, null, 11);
    await h.pg.exec(`INSERT INTO "CsamReport" (details) VALUES ('{"modelVersionIds":[11]}')`);
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip', otherFileIds: [2] });
    b2.putVersion('abc.zip');

    expect((await run()).counts).toEqual({ held: 1 });
    expect((await fileRow(1)).metadata).toHaveProperty('heldAsOf');
    expect(b2.entriesFor('abc.zip')).toHaveLength(1);
  });

  it('marks a row normally on its fifth attempt', async () => {
    resolverHas(1, unknownStore);
    await setMetadata(1, {
      purgeSkippedAt: '2026-01-01T00:00:00.000Z',
      purgeSkipReason: 'locate-failed',
      purgeAttempts: 4,
    });

    const state = await run();

    expect(state.counts).toEqual({ 'marked:locate-failed': 1 });
    expect(state.needsPerson).toEqual([]);
    expect((await fileRow(1)).metadata).toMatchObject({ purgeAttempts: 5 });
  });

  it('starts nothing once the run is past its time budget', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
    b2.putVersion('abc.zip');

    const { counts } = await processDeletedFiles({ startedAt: Date.now() - 60 * 60_000 });

    expect(counts).toEqual({ 'stopped:budget': 1 });
    expect(b2.entriesFor('abc.zip')).toHaveLength(1);
  });

  it('stops when the job is canceled', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
    b2.putVersion('abc.zip');
    const checkIfCanceled = () => {
      throw new Error('canceled');
    };

    await expect(processDeletedFiles({ startedAt: Date.now(), checkIfCanceled })).rejects.toThrow(
      'canceled'
    );
    expect(b2.entriesFor('abc.zip')).toHaveLength(1);
    expect(await fileRow(1)).toMatchObject({ metadata: null });
  });

  it('writes the alert as counts, overdue lookups, then the rows for a person', () => {
    const text = alertText({
      counts: { purged: 2, 'marked:shared': 1 },
      needsPerson: [7, 9],
      needsLocateOverdue: 3,
    });

    expect(text).toBe(
      [
        'marked:shared: 1',
        'purged: 2',
        '3 file(s) waiting for the storage lookup more than 3 days past due',
        'Needs a person: 7, 9',
      ].join('\n')
    );
  });

  it("keeps the alert within Discord's embed limit however many rows need a person", () => {
    const ids = Array.from({ length: 1200 }, (_, i) => 1_000_000 + i);
    const text = alertText({
      counts: { 'marked:object-not-found': 1200 },
      needsPerson: ids,
      needsLocateOverdue: 0,
    });

    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toContain('marked:object-not-found: 1200');
    expect(text).toMatch(/and 1150 more$/);
  });

  describe('a file a person reports deleting by hand', () => {
    const entered = () => ({ backend: 'b2', bucket: B2(), key: 'abc.zip' });
    beforeEach(() => h.pg.query('UPDATE "ModelFile" SET url = $1 WHERE id = 1', [SETTLED_URL]));

    it('drops the row once the entered place is empty, with the delete switch off', async () => {
      flags.delete = false;
      await setMetadata(1, { confirmDeleted: entered() });

      expect((await run()).counts).toEqual({ 'confirm:dropped': 1 });
      expect(await fileRow(1)).toBeUndefined();
    });

    it('keeps the row and its resolver entry while the lookup is off', async () => {
      flags.locate = false;
      await setMetadata(1, { confirmDeleted: entered() });

      const state = await run();

      expect(state.counts).toEqual({ 'confirm:waiting-for-lookup': 1 });
      expect(state.needsPerson).toEqual([]);
      expect(await fileRow(1)).toBeDefined();
      expect(resolver.deregistered).toEqual([]);
    });

    it('keeps the row while the decoded form of its key is still stored', async () => {
      await h.pg.query('UPDATE "ModelFile" SET url = $1 WHERE id = 1', [
        `https://${SETTLED}.r2.test/a%20b.zip`,
      ]);
      await setMetadata(1, { confirmDeleted: { ...entered(), key: 'a%20b.zip' } });
      b2.putVersion('a b.zip');

      expect((await run()).counts).toEqual({ 'confirm:not-empty': 1 });
      expect(await fileRow(1)).toBeDefined();
    });

    it('keeps the row, for a person, when a live file uses the same object', async () => {
      await seedFile(2, null, 11, SETTLED_URL);
      await setMetadata(1, { confirmDeleted: entered() });

      const state = await run();

      expect(state.counts).toEqual({ 'confirm:shared': 1 });
      expect(state.needsPerson).toEqual([1]);
      expect(await fileRow(1)).toBeDefined();
    });

    it('clears the hold note when the resolver entry cannot be removed', async () => {
      resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip' });
      resolver.deregisterDown = true;
      await setMetadata(1, { confirmDeleted: entered(), heldAsOf: '2026-01-01T00:00:00.000Z' });

      expect((await run()).counts).toEqual({ 'confirm:deregister-failed': 1 });
      expect((await fileRow(1)).metadata).not.toHaveProperty('heldAsOf');
    });

    it('keeps the row while the entered place still holds a version or a marker', async () => {
      await setMetadata(1, { confirmDeleted: entered() });
      b2.putDeleteMarker('abc.zip');

      const state = await run();

      expect(state.counts).toEqual({ 'confirm:not-empty': 1 });
      expect(state.needsPerson).toEqual([1]);
      expect(await fileRow(1)).toBeDefined();
    });

    it('keeps the row while its version is on an open report', async () => {
      await setMetadata(1, { confirmDeleted: entered() });
      await h.pg.exec(`INSERT INTO "CsamReport" (details) VALUES ('{"modelVersionIds":[10]}')`);

      expect((await run()).counts).toEqual({ held: 1 });
      expect(await fileRow(1)).toBeDefined();
    });

    it('names a place outside the delete allowlist rather than calling it not empty', async () => {
      await setMetadata(1, {
        confirmDeleted: { backend: 'default', bucket: 'someone-elses-bucket', key: 'abc.zip' },
      });

      const state = await run();

      expect(state.counts).toEqual({ 'confirm:not-allowed': 1 });
      expect(state.needsPerson).toEqual([1]);
      expect((await fileRow(1)).metadata).toMatchObject({
        lastPurgeReport: { outcome: 'confirm', reason: 'not-allowed' },
      });
    });

    it('drops the row when the resolver has no record and every bucket is empty', async () => {
      await setMetadata(1, { confirmDeleted: entered() });

      expect((await run()).counts).toEqual({ 'confirm:dropped': 1 });
      expect(await fileRow(1)).toBeUndefined();
    });

    it('keeps the row when the resolver has no record and one bucket holds the key', async () => {
      await setMetadata(1, { confirmDeleted: entered() });
      r2.put('civitai-prod', 'abc.zip');

      expect((await run()).counts).toEqual({ 'confirm:not-empty': 1 });
      expect(await fileRow(1)).toBeDefined();
    });

    it('keeps the row when the entered key is not the recorded key', async () => {
      await setMetadata(1, { confirmDeleted: { ...entered(), key: 'abd.zip' } });

      const state = await run();

      expect(state.counts).toEqual({ 'confirm:key-mismatch': 1 });
      expect(state.needsPerson).toEqual([1]);
      expect(await fileRow(1)).toBeDefined();
    });

    it('keeps the row while a bare key is still in a bucket the job does not search', async () => {
      resolverHas(1, { backend: 'cloudflare', bucket: null, key: 'abc.zip' });
      await setMetadata(1, {
        confirmDeleted: { ...entered(), backend: 'default', bucket: SETTLED },
      });
      r2.put('civitai-prod', 'abc.zip');

      expect((await run()).counts).toEqual({ 'confirm:not-empty': 1 });
      expect(await fileRow(1)).toBeDefined();
    });

    it('keeps the row when a store cannot answer', async () => {
      await setMetadata(1, { confirmDeleted: entered() });
      b2.failListings(new Error('timeout'));

      expect((await run()).counts).toEqual({ 'confirm:not-checked': 1 });
      expect(await fileRow(1)).toBeDefined();
    });
  });
});

function fakeQuarantine() {
  const QBUCKET = 'training-quarantine';
  const sources = new Map<string, number>();
  const copies = new Map<string, number>();
  let copyShort = false;
  let onCopy: (() => Promise<unknown>) | undefined;
  const notFound = () => Object.assign(new Error('not found'), { name: 'NotFound' });
  return {
    bucket: QBUCKET,
    copies,
    source: (bucket: string, key: string, size = 1) => sources.set(`${bucket}/${key}`, size),
    shortCopies: () => {
      copyShort = true;
    },
    onCopy: (run: () => Promise<unknown>) => {
      onCopy = run;
    },
    client: {
      async send(command: unknown) {
        if (command instanceof HeadObjectCommand) {
          const { Bucket, Key } = command.input;
          const size = Bucket === QBUCKET ? copies.get(Key!) : sources.get(`${Bucket}/${Key}`);
          if (size === undefined) throw notFound();
          return { ContentLength: size };
        }
        if (command instanceof CopyObjectCommand) {
          const from = command.input.CopySource!.split('/').map(decodeURIComponent).join('/');
          const size = sources.get(from);
          if (size === undefined) throw notFound();
          copies.set(command.input.Key!, copyShort ? size - 1 : size);
          await onCopy?.();
          return {};
        }
        throw new Error(`fake quarantine: unexpected ${(command as object).constructor.name}`);
      },
    },
  };
}

describe('runTrainingPurge', () => {
  let q: ReturnType<typeof fakeQuarantine>;
  const daysAgo = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
  const quarantine = () => ({ client: q.client as never, bucket: q.bucket });
  const run = (dryRun = false) => runTrainingPurge({ dryRun, quarantine: quarantine() });
  const row = async (id: number) =>
    (
      await h.pg.query<{ dataPurged: boolean; metadata: Record<string, unknown> | null }>(
        'SELECT "dataPurged", metadata FROM "ModelFile" WHERE id = $1',
        [id]
      )
    ).rows[0];

  const seedVersion = (id: number, status = 'Approved', createdDaysAgo = 100) =>
    h.pg.query(
      `INSERT INTO "ModelVersion" (id, "uploadType", "trainingStatus", "createdAt")
       VALUES ($1, 'Trained', $2, now() - $3::int * interval '1 day')`,
      [id, status, createdDaysAgo]
    );
  const seedRow = (
    id: number,
    versionId: number,
    {
      trainingResults = { completedAt: daysAgo(40) } as Record<string, unknown>,
      type = 'Training Data',
      visibility = 'Private',
      deletedDaysAgo = null as number | null,
      dataPurged = false,
      url = URL_WITHOUT_PLACE,
    } = {}
  ) =>
    h.pg.query(
      `INSERT INTO "ModelFile" (id, "modelVersionId", url, type, visibility, "dataPurged", metadata, "deletedAt")
       VALUES ($1, $2, $3, $4, $5, $6, $7,
         CASE WHEN $8::int IS NULL THEN NULL ELSE now() - $8::int * interval '1 day' END)`,
      [
        id,
        versionId,
        url,
        type,
        visibility,
        dataPurged,
        JSON.stringify({ trainingResults }),
        deletedDaysAgo,
      ]
    );
  const dueDataset = async (id: number, versionId = 20, otherFileIds: number[] = [], size = 1) => {
    await seedRow(id, versionId);
    resolverHas(id, { backend: 'backblaze', bucket: B2(), key: 'ds.zip', otherFileIds });
    b2.putVersion('ds.zip');
    q.source(B2(), 'ds.zip', size);
  };

  beforeEach(async () => {
    q = fakeQuarantine();
    await h.pg.exec('DELETE FROM "ModelFile";');
    await seedVersion(20);
  });

  it('deletes nothing when a hold appears while the copy runs', async () => {
    await dueDataset(1);
    q.onCopy(() =>
      h.pg.exec(`INSERT INTO "CsamReport" (details) VALUES ('{"modelVersionIds":[20]}')`)
    );

    expect((await run()).counts).toEqual({ held: 1 });
    expect(b2.entriesFor('ds.zip')).toHaveLength(1);
  });

  it('copies the object to quarantine, deletes it and marks the row purged', async () => {
    await dueDataset(1);

    const { counts } = await run();

    expect(counts).toEqual({ purged: 1 });
    expect(q.copies.get(`${B2()}/ds.zip`)).toBe(1);
    expect(b2.entriesFor('ds.zip')).toEqual([]);
    expect((await row(1)).dataPurged).toBe(true);
    expect((await run()).drawn).toBe(0);
  });

  it('deletes nothing when the copy does not match the source', async () => {
    await dueDataset(1);
    q.shortCopies();

    expect((await run()).counts).toEqual({ 'marked:quarantine-verify-failed': 1 });
    expect(b2.entriesFor('ds.zip')).toHaveLength(1);
    expect((await row(1)).dataPurged).toBe(false);
  });

  it('keeps an object over the copy limit and marks it instead of deleting it uncopied', async () => {
    await dueDataset(1, 20, [], COPY_OBJECT_MAX_BYTES + 1);

    expect((await run()).counts).toEqual({
      'marked:skipped-oversize-no-copy': 1,
      'marked:oversize-bytes': COPY_OBJECT_MAX_BYTES + 1,
    });
    expect(q.copies.size).toBe(0);
    expect(b2.entriesFor('ds.zip')).toHaveLength(1);
    expect((await row(1)).dataPurged).toBe(false);
  });

  it('counts an object over the copy limit and its bytes in a dry run', async () => {
    await dueDataset(1, 20, [], COPY_OBJECT_MAX_BYTES + 1);

    expect((await run(true)).counts).toEqual({
      'report-only': 1,
      'report:skipped-oversize-no-copy': 1,
      'report:oversize-bytes': COPY_OBJECT_MAX_BYTES + 1,
    });
  });
  it('marks a dataset on the orchestrator without a lookup; a dry run counts it', async () => {
    await seedRow(1, 20, { url: 'https://orchestration-new.civitai.com/v2/consumer/blobs/ds.zip' });

    expect((await run(true)).counts).toEqual({ 'report:orchestrator-hosted': 1 });
    expect((await run()).counts).toEqual({ 'marked:orchestrator-hosted': 1 });
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });

  it('marks an object held in R2 and keeps it; a dry run counts it', async () => {
    await seedRow(1, 20, { url: SETTLED_URL });
    resolverHas(1, { backend: 'cloudflare', bucket: SETTLED, key: 'abc.zip' });
    r2.put(SETTLED, 'abc.zip');

    expect((await run(true)).counts).toEqual({
      'report-only': 1,
      'report:r2-no-quarantine': 1,
    });
    expect((await row(1)).metadata).not.toHaveProperty('purgeSkipReason');
    expect((await run()).counts).toEqual({ 'marked:r2-no-quarantine': 1 });
    expect(r2.has(SETTLED, 'abc.zip')).toBe(true);
  });

  it('copies, deletes and marks nothing in a dry run', async () => {
    await dueDataset(1);

    expect((await run(true)).counts).toEqual({ 'report-only': 1 });
    expect(q.copies.size).toBe(0);
    expect(b2.entriesFor('ds.zip')).toHaveLength(1);
    expect((await row(1)).dataPurged).toBe(false);
  });

  describe('which rows are due', () => {
    const drawnIds = async () => (await run(true)).total;

    it.each([
      ['a completedAt 40 days ago', 1, { completedAt: daysAgo(40) }],
      ['a completedAt 20 days ago', 0, { completedAt: daysAgo(20) }],
      [
        'an unreadable completedAt and a job end 40 days ago',
        1,
        { completedAt: 'soon', end_time: daysAgo(40) },
      ],
      [
        'an unreadable completedAt and a last event 40 days ago',
        1,
        { completedAt: 'soon', history: [{ time: daysAgo(60) }, { time: daysAgo(40) }] },
      ],
      [
        'a last event 20 days ago and an older one',
        0,
        { history: [{ time: daysAgo(60) }, { time: daysAgo(20) }] },
      ],
    ])('%s: drawn %i', async (_name, expected, trainingResults) => {
      await seedRow(1, 20, { trainingResults });
      expect(await drawnIds()).toBe(expected);
    });

    it.each(['not a date', '2026-02-30', '0000-01-01', '2026-01-01T00:00+99', 'epoch'])(
      'falls back to the version creation date for completedAt %s',
      async (completedAt) => {
        await seedVersion(21, 'Approved', 10);
        await seedRow(1, 20, { trainingResults: { completedAt } });
        await seedRow(2, 21, { trainingResults: {} });

        expect((await run(true)).total).toBe(1);
      }
    );

    it.each([
      ['Failed', 1],
      ['Paused', 0],
      ['Denied', 1],
      ['InReview', 1],
      ['Processing', 0],
      ['Pending', 0],
    ])('a %s version: drawn %i', async (status, expected) => {
      await seedVersion(21, status);
      await seedRow(1, 21);
      expect((await run(true)).total).toBe(expected);
    });

    it('keeps a held (Paused) dataset and counts the hold once it is past due', async () => {
      await seedVersion(21, 'Paused');
      await seedVersion(22, 'Paused');
      await seedRow(1, 21);
      await seedRow(2, 22, { trainingResults: { completedAt: daysAgo(10) } });

      const result = await run();
      expect(result.drawn).toBe(0);
      expect(result.counts).toEqual({ 'paused-past-due': 1 });
      expect(await row(1)).toMatchObject({ dataPurged: false });
    });

    // The lock guards a model's weights, not its training data: docs/features/weights-lock.md.
    it('draws a weights-locked version: the lock does not keep training data', async () => {
      await h.pg.query('UPDATE "ModelVersion" SET flags = 1 WHERE id = 20');
      await seedRow(1, 20);
      expect((await run(true)).total).toBe(1);
    });

    it('leaves out a public dataset, a version on an open report and a marked row', async () => {
      await seedVersion(21);
      await seedVersion(22);
      await seedRow(1, 20, { visibility: 'Public' });
      await seedRow(2, 21);
      await h.pg.query(`INSERT INTO "CsamReport" (details) VALUES ('{"modelVersionIds":[21]}')`);
      await seedRow(3, 22);
      await h.pg.query(
        `UPDATE "ModelFile" SET metadata = metadata || '{"purgeSkip":"shares-live-file"}' WHERE id = 3`
      );
      expect((await run(true)).total).toBe(0);
    });

    it('draws at most the cap, and counts every due row', async () => {
      await seedRow(1, 20);
      await seedRow(2, 20);
      await seedRow(3, 20);
      const result = await runTrainingPurge({ dryRun: true, cap: 2 });
      expect(result).toMatchObject({ total: 3, drawn: 2 });
    });

    it('draws a retryable mark again after a day, and a final mark never', async () => {
      await seedRow(1, 20);
      await seedRow(2, 20);
      await seedRow(3, 20);
      const mark = (id: number, reason: string, at: string) =>
        h.pg.query(
          `UPDATE "ModelFile" SET metadata = metadata || jsonb_build_object(
             'purgeSkipReason', $2::text, 'purgeSkippedAt', $3::text) WHERE id = $1`,
          [id, reason, at]
        );
      await mark(1, 'quarantine-copy-failed', daysAgo(2));
      await mark(2, 'quarantine-copy-failed', daysAgo(0));
      await mark(3, 'quarantine-verify-failed', daysAgo(2));

      expect((await run(true)).total).toBe(1);
    });
  });

  describe('the nightly job', () => {
    const job = () => deleteOldTrainingData.run({}).result;
    beforeEach(() => {
      flags.trainingPurge = true;
      flags.trainingDryRun = false;
      flags.cap = null;
      trainingQuarantine.current = undefined;
    });

    it('does nothing while its switch is off', async () => {
      await dueDataset(1);
      flags.trainingPurge = false;

      expect(await job()).toMatchObject({ skipped: 'disabled' });
      expect(b2.entriesFor('ds.zip')).toHaveLength(1);
    });

    it('deletes nothing and marks nothing with no training quarantine configured', async () => {
      await dueDataset(1);

      expect(await job()).toMatchObject({ skipped: 'quarantine-not-configured' });
      expect(b2.entriesFor('ds.zip')).toHaveLength(1);
      expect(await row(1)).toMatchObject({ dataPurged: false, metadata: { trainingResults: {} } });
      expect((await row(1)).metadata).not.toHaveProperty('purgeSkipReason');
    });

    it('still runs a dry run with no quarantine configured', async () => {
      await dueDataset(1);
      flags.trainingDryRun = true;

      expect(await job()).not.toHaveProperty('skipped');
      expect((await row(1)).metadata).toHaveProperty('trainingResults');
      expect(b2.entriesFor('ds.zip')).toHaveLength(1);
    });

    it('CONTROL: with the quarantine configured, the same setup deletes', async () => {
      await dueDataset(1);
      trainingQuarantine.current = quarantine();

      await job();
      expect((await row(1)).dataPurged).toBe(true);
    });

    it('deletes and marks nothing while deleted-file-purge-delete is off', async () => {
      await dueDataset(1);
      trainingQuarantine.current = quarantine();
      flags.delete = false;

      expect(await job()).toMatchObject({ dryRun: true, drawn: 1 });
      expect(b2.entriesFor('ds.zip')).toHaveLength(1);
      expect(await row(1)).toMatchObject({ dataPurged: false });
      expect((await row(1)).metadata).not.toHaveProperty('purgeSkipReason');
    });

    it('draws no more rows than training-data-purge-cap', async () => {
      await seedRow(1, 20);
      await seedRow(2, 20);
      await seedRow(3, 20);
      flags.trainingDryRun = true;

      flags.cap = '2';
      expect(await job()).toMatchObject({ drawn: 2 });
      for (const bad of ['0', '-1', 'abc', '2.5', null]) {
        flags.cap = bad;
        expect(await job()).toMatchObject({ drawn: 3 });
      }
    });
  });

  describe('a group sharing one object', () => {
    it('purges two due datasets once and marks both', async () => {
      await dueDataset(1, 20, [2]);
      await seedRow(2, 20);
      resolverHas(2, { backend: 'backblaze', bucket: B2(), key: 'ds.zip', otherFileIds: [1] });

      const { counts } = await run();

      expect(counts).toEqual({ purged: 1, 'row-changed': 1 });
      expect(q.copies.size).toBe(1);
      expect((await row(1)).dataPurged).toBe(true);
      expect((await row(2)).dataPurged).toBe(true);
    });

    it.each([
      ['a dataset not yet due', { trainingResults: { completedAt: daysAgo(10) } }],
      ['a public dataset', { visibility: 'Public' }],
      [
        'a dataset deleted 10 days ago',
        { deletedDaysAgo: 10, trainingResults: { completedAt: daysAgo(10) } },
      ],
    ])('keeps the object for %s, unmarked', async (_name, sharer) => {
      await dueDataset(1, 20, [2]);
      await seedRow(2, 20, sharer);

      expect((await run()).counts).toEqual({ shared: 1 });
      expect(b2.entriesFor('ds.zip')).toHaveLength(1);
      expect((await row(1)).metadata).not.toHaveProperty('purgeSkip');
      expect((await row(1)).dataPurged).toBe(false);
    });

    it('keeps the object when a sharer stops being due while the copy runs', async () => {
      await dueDataset(1, 20, [2]);
      await seedRow(2, 20);
      resolverHas(2, { backend: 'backblaze', bucket: B2(), key: 'ds.zip', otherFileIds: [1] });
      q.onCopy(() => h.pg.exec(`UPDATE "ModelFile" SET visibility = 'Public' WHERE id = 2`));

      expect((await run()).counts).toEqual({ shared: 1, 'row-changed': 1 });
      expect(b2.entriesFor('ds.zip')).toHaveLength(1);
      expect((await row(1)).dataPurged).toBe(false);
      expect((await row(2)).dataPurged).toBe(false);
    });

    it('marks a dataset a live Model file shares, and draws it no more', async () => {
      await dueDataset(1, 20, [2]);
      await seedRow(2, 20, { type: 'Model', dataPurged: true });

      expect((await run()).counts).toEqual({ 'marked:shares-live-file': 1 });
      expect((await row(1)).metadata).toMatchObject({
        purgeSkip: 'shares-live-file',
        purgeSkipSharer: 2,
      });
      expect(b2.entriesFor('ds.zip')).toHaveLength(1);
      expect((await run()).drawn).toBe(0);
    });

    it('names the live Model file when a younger dataset also shares', async () => {
      await dueDataset(1, 20, [2, 3]);
      await seedRow(2, 20, { trainingResults: { completedAt: daysAgo(10) } });
      await seedRow(3, 20, { type: 'Model' });

      await run();

      expect((await row(1)).metadata).toMatchObject({ purgeSkipSharer: 3 });
    });

    it('leaves a dataset unmarked while the locate switch is off', async () => {
      flags.locate = false;
      await dueDataset(1);

      expect((await run()).counts).toMatchObject({ 'needs-locate': 1 });
      expect((await row(1)).metadata).not.toHaveProperty('purgeSkipReason');
    });

    it('marks no row of the group when the delete fails', async () => {
      await dueDataset(1, 20, [2, 3]);
      await seedRow(2, 20, { type: 'Model', deletedDaysAgo: 40 });
      await seedRow(3, 20);
      resolverHas(3, { backend: 'backblaze', bucket: B2(), key: 'ds.zip', otherFileIds: [1, 2] });
      b2.pinVersions('ds.zip');

      expect((await run()).counts).toMatchObject({ 'marked:version-remains': 1 });
      expect(await row(2)).toMatchObject({ dataPurged: false });
      expect((await row(2)).metadata).not.toHaveProperty('purgedWithFile');
      expect((await row(1)).dataPurged).toBe(false);
      expect((await row(3)).dataPurged).toBe(false);
    });

    it('purges with a Model file deleted over 30 days ago, which its own pass then drops', async () => {
      await dueDataset(1, 20, [2]);
      await seedRow(2, 20, { type: 'Model', deletedDaysAgo: 40 });
      resolverHas(2, { backend: 'backblaze', bucket: B2(), key: 'ds.zip', otherFileIds: [1] });

      expect((await run()).counts).toEqual({ purged: 1 });
      expect(await row(2)).toMatchObject({ dataPurged: false, metadata: { purgedWithFile: 1 } });

      expect((await processDeletedFiles({ startedAt: Date.now() })).counts).toEqual({
        'already-gone': 1,
      });
      expect(await row(2)).toBeUndefined();
      expect((await row(1)).dataPurged).toBe(true);
    });
  });
});
