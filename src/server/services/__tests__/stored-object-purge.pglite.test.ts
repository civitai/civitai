import {
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectVersionsCommand,
} from '@aws-sdk/client-s3';
import { fakeVersionedBucket } from '@civitai/storage/testing/fake-versioned-bucket';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';

const { stores, flags, located, resolver } = vi.hoisted(() => ({
  resolver: { deregistered: [] as number[], deregisterDown: false },
  stores: { b2: null as unknown, r2: null as unknown },
  flags: { locate: true, delete: true },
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
        : false,
  };
});

import { dbMock } from '~/__tests__/mocks/db.mock';
import { startPglitePrisma } from '~/__tests__/pglite-prisma';
import { alertText, processDeletedFiles } from '~/server/jobs/purge-replaced-files';
import { purgeStoredObject } from '~/server/services/stored-object-purge.service';
import { getUploadBucket, modelFileUrlsFor, resolveModelFileDeleteTarget } from '~/utils/s3-utils';

const SCHEMA = `
  CREATE TABLE "ModelFile" (
    id int PRIMARY KEY, "modelVersionId" int, url text, "deletedAt" timestamp(3),
    "dataPurged" bool DEFAULT false, metadata jsonb
  );
  CREATE TABLE "File" (id serial PRIMARY KEY, url text);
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
  await h.pg.exec('DELETE FROM "ModelFile"; DELETE FROM "CsamReport"; DELETE FROM "File";');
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

    expect(await purge(1, { log })).toEqual({ outcome: 'purged', locate: 'found' });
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

    expect(await purge(1)).toEqual({ outcome: 'purged', locate: 'found' });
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

    expect(await purge(1)).toEqual({ outcome: 'marked', reason: 'shared' });
    expect(b2.entriesFor('abc.zip')).toHaveLength(1);
  });

  it('keeps an object an attachment the resolver does not know records', async () => {
    resolverHas(1, { backend: 'cloudflare', bucket: SETTLED, key: 'm/abc.zip' });
    r2.put(SETTLED, 'm/abc.zip');
    await h.pg.query('INSERT INTO "File" (url) VALUES ($1)', [
      `https://${DELIVERY}.r2.test/m/abc.zip`,
    ]);

    expect(await purge(1)).toEqual({ outcome: 'marked', reason: 'shared' });
    expect(r2.has(SETTLED, 'm/abc.zip')).toBe(true);
  });

  it('keeps an object a live file records at the same key in another bucket', async () => {
    resolverHas(1, { backend: 'cloudflare', bucket: SETTLED, key: 'm/abc.zip' });
    r2.put(SETTLED, 'm/abc.zip');
    await seedFile(2, null, 11, `https://${DELIVERY}.r2.test/m/abc.zip`);

    expect(await purge(1)).toEqual({ outcome: 'marked', reason: 'shared' });
    expect(r2.has(SETTLED, 'm/abc.zip')).toBe(true);
  });

  it('deletes the object at the undecoded key when only that one exists', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'a b.zip', altKey: 'a%20b.zip' });
    b2.putVersion('a%20b.zip');

    expect(await purge(1)).toEqual({ outcome: 'purged', locate: 'found' });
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

    expect(await purge(1)).toEqual({ outcome: 'marked', reason: 'shared' });
    expect(b2.entriesFor('abc.zip')).toHaveLength(1);
  });

  it('keeps an object a sharer the main database does not know is registered at', async () => {
    resolverHas(1, { backend: 'backblaze', bucket: B2(), key: 'abc.zip', otherFileIds: [999] });
    b2.putVersion('abc.zip');

    expect(await purge(1)).toEqual({ outcome: 'marked', reason: 'shared' });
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

      expect(await purge(1)).toEqual({ outcome: 'marked', reason: 'shared' });
      expect(r2.has(SETTLED, 'm/abc.zip')).toBe(true);
    });

    it('keeps the object for a sharer deleted within its 30 days', async () => {
      locatedInR2();
      await seedFile(2, 10, 11, sharerUrls['the R2 path form']);

      expect(await purge(1)).toEqual({ outcome: 'marked', reason: 'shared' });
    });

    it('deletes the object once the sharer is past its 30 days', async () => {
      locatedInR2();
      await seedFile(2, 40, 11, sharerUrls['the R2 path form']);

      expect(await purge(1)).toEqual({ outcome: 'purged', locate: 'found' });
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
