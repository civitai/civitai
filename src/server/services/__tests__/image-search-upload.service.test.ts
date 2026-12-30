import { PGlite } from '@electric-sql/pglite';
import { TRPCError } from '@trpc/server';
import { readFileSync } from 'fs';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import type * as RateLimitBucket from '~/server/utils/rate-limit-bucket';
import { isFailClosedRateLimitScope } from '~/server/utils/rate-limit-bucket';
import { rateLimitMetaOf } from '~/server/utils/rate-limit-error';
import { parseRateLimitMeta } from '~/shared/utils/rate-limit-meta';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as BlobRatings from '~/server/services/orchestrator/blobRatings';
import type * as OrchestratorService from '~/server/services/orchestrator/orchestrator.service';
import type * as Workflows from '~/server/services/orchestrator/workflows';

const blob = vi.hoisted(() => ({ readBlobState: vi.fn() }));
const orch = vi.hoisted(() => ({ submitSearchUploadScan: vi.fn() }));
const wf = vi.hoisted(() => ({ getWorkflow: vi.fn() }));
const h = vi.hoisted(() => ({ claim: vi.fn() }));
/** The blocklist query: the entry an upload matches, if any. */
const { $query } = vi.hoisted(() => ({ $query: vi.fn() }));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: { $query } }));
vi.mock('~/server/services/orchestrator/blobRatings', async (importOriginal) => ({
  ...(await importOriginal<typeof BlobRatings>()),
  ...blob,
}));
vi.mock('~/server/services/orchestrator/orchestrator.service', async (importOriginal) => ({
  ...(await importOriginal<typeof OrchestratorService>()),
  ...orch,
}));
vi.mock('~/server/services/orchestrator/workflows', async (importOriginal) => ({
  ...(await importOriginal<typeof Workflows>()),
  ...wf,
}));
/** The kept alerts live in a real table, made by the migration that creates it. */
const ALERT_MIGRATION_SQL = readFileSync(
  `${__dirname}/../../../../packages/civitai-db-schema/prisma/migrations/20280104130000_search_upload_alert/migration.sql`,
  'utf8'
);
const MATCH_MIGRATION_SQL = readFileSync(
  `${__dirname}/../../../../packages/civitai-db-schema/prisma/migrations/20280203120000_search_upload_alert_match/migration.sql`,
  'utf8'
);
let pg: PGlite;
vi.mock('~/server/db/kyselyDb', () => {
  const db = pgliteKysely(() => pg);
  return { kyselyRead: db, kyselyWrite: db };
});
beforeAll(async () => {
  pg = new PGlite();
  await pg.exec(ALERT_MIGRATION_SQL);
  await pg.exec(MATCH_MIGRATION_SQL);
  await pg.exec('CREATE TABLE "Image" (id INTEGER, "pHash" BIGINT, ingestion TEXT)');
}, 60_000);
vi.mock('~/server/utils/rate-limit-bucket', async (importOriginal) => ({
  ...(await importOriginal<typeof RateLimitBucket>()),
  claimRateLimitAttempt: h.claim,
}));

import {
  claimSearchUploadSearchSlot,
  claimSearchUploadSlot,
  claimSearchUploadUserDay,
  withSearchUploadSearch,
  getSearchUploadStatus,
  prepareSearchUpload,
  resolveSearchUploadAnchor,
  getNoSourceRefusalAlerts,
  NO_SOURCE_ALERT_TITLE,
  NO_SOURCE_SWEEP_BATCH,
  NO_SOURCE_SWEEP_DEADLINE_MS,
  NO_SOURCE_SWEEP_GRACE_MS,
  sweepNoSourceUploads,
  purgeNoSourceRefusalAlerts,
  KNOWN_MATCH_RETENTION_DAYS,
  SEARCH_UPLOAD_MATCH_DEADLINE_MS,
  SEARCH_UPLOAD_REFUSED_MESSAGE,
  SEARCH_UPLOAD_SCAN_FAILED_MESSAGE,
  SEARCH_UPLOAD_SCAN_TIMEOUT_MS,
  SEARCH_UPLOAD_SOURCE_MESSAGE,
  SEARCH_UPLOAD_STORE_DEADLINE_MS,
  SEARCH_UPLOAD_TTL_MS,
  SEARCH_UPLOAD_USER_DAILY_LIMITS,
} from '~/server/services/image-search-upload.service';

/** An in-memory stand-in for the cache the upload record lives in. */
const store = new Map<string, unknown>();
/** The no-source sweep's sorted set: member -> score. */
const sweepSet = new Map<string, number>();
beforeEach(() => {
  $query.mockReset().mockResolvedValue([]);
  setEnv({ BLOCKED_IMAGE_HASH_CHECK: true });
  store.clear();
  sweepSet.clear();
  redisMock.sysRedis.zAdd.mockImplementation(
    async (_key: string, { score, value }: { score: number; value: string }) => {
      sweepSet.set(value, score);
      return 1;
    }
  );
  const due = (min: number, max: number) =>
    [...sweepSet].filter(([, score]) => score >= min && score <= max).sort((a, b) => a[1] - b[1]);
  redisMock.sysRedis.zRange.mockImplementation(
    async (_key: string, min: number, max: number, opts?: { LIMIT?: { count: number } }) =>
      due(min, max)
        .slice(0, opts?.LIMIT?.count)
        // The HA client hands back members as Buffers.
        .map(([member]) => Buffer.from(member))
  );
  redisMock.sysRedis.zCount.mockImplementation(
    async (_key: string, min: number, max: number) => due(min, max).length
  );
  redisMock.sysRedis.zRem.mockImplementation(async (_key: string, member: string) =>
    sweepSet.delete(member) ? 1 : 0
  );
  redisMock.redis.packed.get.mockImplementation(async (key: string) => store.get(key) ?? null);
  redisMock.redis.packed.set.mockImplementation(
    async (key: string, value: unknown, opts?: { NX?: boolean }) => {
      if (opts?.NX && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }
  );
  dbMock.dbRead.image.findUnique.mockResolvedValue({ id: 9 } as never);
  redisMock.redis.exists.mockImplementation(async (key: string) => (store.has(key) ? 1 : 0));
  redisMock.redis.get.mockImplementation(async (key: string) => store.get(key) ?? null);
  redisMock.redis.set.mockImplementation(
    async (key: string, value: unknown, opts?: { NX?: boolean }) => {
      if (opts?.NX && store.has(key)) return null;
      store.set(key, value);
      return 'OK';
    }
  );
  redisMock.redis.del.mockImplementation(async (key: string) => (store.delete(key) ? 1 : 0));
  redisMock.redis.eval.mockImplementation(
    async (_script: string, { keys, arguments: args }: { keys: string[]; arguments: string[] }) =>
      store.get(keys[0]) === args[0] && store.delete(keys[0]) ? 1 : 0
  );
});

describe('the global daily upload cap', () => {
  const req = { headers: {} } as never;
  beforeEach(() => {
    h.claim.mockReset().mockResolvedValue(async () => undefined);
  });

  it('draws every viewer from one bucket, counted by its registry entry', async () => {
    await claimSearchUploadSlot(req);
    expect(h.claim).toHaveBeenCalledWith(
      expect.objectContaining({
        keyName: 'imageSearchUpload:global',
        scope: 'imageSearchUpload.prepare',
        user: { id: 0 },
        rules: { usageLimitIds: ['search.image-uploads-site-daily'] },
      })
    );
  });

  it('draws search pages from their own site-wide bucket, in a fail-closed scope', async () => {
    await claimSearchUploadSearchSlot(req);
    expect(h.claim).toHaveBeenCalledWith(
      expect.objectContaining({
        keyName: 'imageSearchUpload:global-search',
        scope: 'imageSearchUpload.search',
        user: { id: 0 },
        rules: { usageLimitIds: ['search.image-searches-site-daily'] },
      })
    );
    expect(isFailClosedRateLimitScope('imageSearchUpload.search')).toBe(true);
  });

  it('counts the upload against the bucket once admitted', async () => {
    const record = vi.fn(async () => undefined);
    h.claim.mockResolvedValue(record);
    await claimSearchUploadSlot(req);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it('refuses when the bucket is full', async () => {
    h.claim.mockRejectedValue(Object.assign(new Error('full'), { code: 'TOO_MANY_REQUESTS' }));
    await expect(claimSearchUploadSlot(req)).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
  });

  it('is in a fail-closed scope, so an unreadable store refuses', () => {
    expect(isFailClosedRateLimitScope('imageSearchUpload.prepare')).toBe(true);
  });
});

const BLOB_URL = 'https://orchestration.civitai.com/v2/consumer/blobs/blob-1';
const SOURCE = { kind: 'image' as const, id: 9 };
const HASH = '50c5edb30c928ca5';
const scanned = (over: Record<string, unknown> = {}) => ({
  status: 'succeeded',
  steps: [
    {
      $type: 'imageScanning',
      completedAt: new Date().toISOString(),
      output: {
        nsfwLevel: 'pg',
        blockedReason: null,
        jointAgeClassification: { ran: true, detections: [] },
        ...over,
      },
    },
    { $type: 'mediaHash', output: { hashes: { perceptual: HASH } } },
  ],
});

describe("the viewer's daily limit", () => {
  const req = { headers: {} } as never;
  beforeEach(() => {
    h.claim.mockReset().mockResolvedValue(async () => undefined);
  });

  it('counts a moderator by id only, so the moderator exemption does not apply', async () => {
    const record = vi.fn(async () => undefined);
    h.claim.mockResolvedValue(record);
    await claimSearchUploadUserDay({ userId: 5, action: 'search', req });
    expect(record).toHaveBeenCalledTimes(1);
    expect(h.claim).toHaveBeenCalledWith(
      expect.objectContaining({
        user: { id: 5 },
        scope: 'imageSearchUpload.search',
        rules: SEARCH_UPLOAD_USER_DAILY_LIMITS.search,
      })
    );
    expect(isFailClosedRateLimitScope('imageSearchUpload.search')).toBe(true);
  });
});

describe("one of the viewer's upload searches at a time", () => {
  it('refuses a second while the first runs, and frees the viewer after', async () => {
    let release!: () => void;
    const first = withSearchUploadSearch(5, () => new Promise<void>((r) => (release = r)));
    await Promise.resolve();
    const second = await withSearchUploadSearch(5, async () => 'second').catch((e: unknown) => e);
    expect(second).toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    // The toast's "Try again at" is the hold's own 60 s expiry: a bound, since it frees on finish.
    const meta = parseRateLimitMeta(rateLimitMetaOf(second));
    expect(meta).toBeDefined();
    expect(meta?.retryAfterSeconds).toBe(60);
    await expect(withSearchUploadSearch(6, async () => 'other viewer')).resolves.toBe(
      'other viewer'
    );
    await expect(withSearchUploadSearch(5, async () => 'third')).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    release();
    await first;
    await expect(withSearchUploadSearch(5, async () => 'after')).resolves.toBe('after');
  });

  const holdKey = () => [...store.keys()].find((k) => k.includes('search-upload-searching'));

  it('takes the hold with an expiry, so a crashed search cannot lock the viewer out', async () => {
    await withSearchUploadSearch(5, async () => undefined);
    expect(redisMock.redis.set).toHaveBeenCalledWith(
      expect.stringContaining('search-upload-searching'),
      expect.any(String),
      { NX: true, EX: 60 }
    );
  });

  it("does not free a newer search's hold when the first outlives its own", async () => {
    let release!: () => void;
    const first = withSearchUploadSearch(5, () => new Promise<void>((r) => (release = r)));
    await vi.waitFor(() => expect(release).toBeDefined());
    const key = holdKey()!;
    store.set(key, 'newer-request-token');
    release();
    await first;
    expect(store.get(key)).toBe('newer-request-token');
  });

  it('frees the viewer when the search throws, and the error still surfaces', async () => {
    await expect(
      withSearchUploadSearch(5, async () => {
        throw new Error('search failed');
      })
    ).rejects.toThrow('search failed');
    expect(holdKey()).toBeUndefined();
  });

  it('refuses without searching when the hold cannot be taken', async () => {
    const run = vi.fn(async () => 'ran');
    redisMock.redis.set.mockRejectedValueOnce(new Error('redis down'));
    await expect(withSearchUploadSearch(5, run)).rejects.toThrow();
    redisMock.redis.set.mockResolvedValueOnce(undefined as never);
    await expect(withSearchUploadSearch(5, run)).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("keeps the search's result and refusal when the release fails", async () => {
    redisMock.redis.eval.mockRejectedValue(new Error('redis down'));
    await expect(withSearchUploadSearch(5, async () => 'result')).resolves.toBe('result');
    store.clear();
    const refusal = new TRPCError({ code: 'FORBIDDEN', message: 'no' });
    await expect(
      withSearchUploadSearch(5, async () => {
        throw refusal;
      })
    ).rejects.toBe(refusal);
  });
});

describe('a store that stops answering', () => {
  const never = () => new Promise<never>(() => undefined);
  const refusal = new TRPCError({ code: 'TOO_MANY_REQUESTS', message: 'cap' });
  const prepare = () =>
    prepareSearchUpload({ userId: 5, url: BLOB_URL, source: SOURCE, req: {} as never });
  /** How `run` settled by the store deadline, or 'still waiting'. */
  const settledByDeadline = async (run: Promise<unknown>) => {
    let outcome: unknown = 'still waiting';
    run.then(
      () => (outcome = 'resolved'),
      (error) => (outcome = error)
    );
    await vi.advanceTimersByTimeAsync(SEARCH_UPLOAD_STORE_DEADLINE_MS + 1);
    return outcome;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    h.claim.mockReset().mockResolvedValue(async () => undefined);
    orch.submitSearchUploadScan.mockReset().mockResolvedValue('wf-1');
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuses a search whose hold gets no answer, without running it', async () => {
    const run = vi.fn();
    redisMock.redis.set.mockImplementation(never);
    expect(await settledByDeadline(withSearchUploadSearch(5, run))).toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
    expect(run).not.toHaveBeenCalled();
  });

  it("does not keep a search's refusal waiting on the release", async () => {
    redisMock.redis.eval.mockImplementation(never);
    const search = withSearchUploadSearch(5, async () => {
      throw refusal;
    });
    expect(await settledByDeadline(search)).toBe(refusal);
  });

  it.each([
    ['the read for an earlier upload', () => redisMock.redis.packed.get.mockImplementation(never)],
    ['the hold', () => redisMock.redis.set.mockImplementation(never)],
  ])('refuses an upload when %s gets no answer, without a scan', async (_name, stall) => {
    stall();
    expect(await settledByDeadline(prepare())).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(orch.submitSearchUploadScan).not.toHaveBeenCalled();
  });

  it("does not keep an upload's refusal waiting on the release", async () => {
    h.claim.mockReset().mockRejectedValue(refusal);
    redisMock.redis.eval.mockImplementation(never);
    redisMock.redis.del.mockImplementation(never);
    expect(await settledByDeadline(prepare())).toBe(refusal);
  });

  it('frees a hold whose write landed after the deadline', async () => {
    redisMock.redis.set.mockImplementation(async (key: string, value: unknown) => {
      store.set(key, value);
      return never();
    });
    await settledByDeadline(withSearchUploadSearch(5, vi.fn()));
    expect([...store.keys()]).toEqual([]);
  });
});

describe('preparing a search upload', () => {
  const prepare = (url = BLOB_URL, userId = 5) =>
    prepareSearchUpload({ userId, url, source: SOURCE, req: {} as never });

  beforeEach(() => {
    h.claim.mockReset().mockResolvedValue(async () => undefined);
    orch.submitSearchUploadScan.mockReset().mockResolvedValue('wf-1');
  });

  it('refuses an upload with no source, or a source that does not exist, before anything else', async () => {
    await expect(
      prepareSearchUpload({ userId: 5, url: BLOB_URL, source: undefined, req: {} as never })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: SEARCH_UPLOAD_SOURCE_MESSAGE });
    dbMock.dbRead.image.findUnique.mockResolvedValue(null);
    await expect(prepare()).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(dbMock.dbRead.image.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 9 } })
    );
    expect(h.claim).not.toHaveBeenCalled();
    expect(orch.submitSearchUploadScan).not.toHaveBeenCalled();
  });

  it('records the source on the upload; a case is taken by its reference', async () => {
    const { uploadId } = await prepareSearchUpload({
      userId: 5,
      url: BLOB_URL,
      source: { kind: 'case', id: 'TD-26-ABC123' },
      req: {} as never,
    });
    const record = [...store.entries()].find(([key]) => key.endsWith(`:${uploadId}`))?.[1];
    expect(record).toMatchObject({ source: { kind: 'case', id: 'TD-26-ABC123' } });
  });

  it('keeps the record of a no-source upload whose sweep entry cannot be queued', async () => {
    redisMock.sysRedis.zAdd.mockRejectedValueOnce(new Error('sys redis down'));
    await expect(
      prepareSearchUpload({ userId: 5, url: BLOB_URL, source: { kind: 'none' }, req: {} as never })
    ).rejects.toThrow('sys redis down');
    const records = [...store.entries()].filter(([key]) =>
      /^packed:caches:search-upload:[^:]+$/.test(key)
    );
    expect(records).toEqual([
      [
        expect.any(String),
        expect.objectContaining({ workflowId: 'wf-1', source: { kind: 'none', id: 5 } }),
      ],
    ]);
  });

  it('refuses a url that is not an uploaded blob before taking a slot', async () => {
    await expect(prepare('https://evil.test/v2/consumer/blobs/x')).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(h.claim).not.toHaveBeenCalled();
    expect(orch.submitSearchUploadScan).not.toHaveBeenCalled();
  });

  it('scans the blob and keeps only ids, writing no row', async () => {
    const { uploadId } = await prepare();
    expect(orch.submitSearchUploadScan).toHaveBeenCalledWith({ blobUrl: BLOB_URL });
    const record = [...store.entries()].find(([key]) => key.endsWith(`:${uploadId}`))?.[1];
    expect(record).toMatchObject({ userId: 5, blobId: 'blob-1', workflowId: 'wf-1' });
    expect((record as { urlHash: string }).urlHash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify([...store.values()])).not.toContain('https://');
    // Expiring with the upload.
    expect(redisMock.redis.packed.set).toHaveBeenCalledWith(
      expect.stringContaining(uploadId),
      expect.anything(),
      { EX: SEARCH_UPLOAD_TTL_MS / 1000 }
    );
  });

  it("reuses the viewer's upload of the same blob without a slot or a scan", async () => {
    const first = await prepare();
    h.claim.mockClear();
    orch.submitSearchUploadScan.mockClear();
    await expect(prepare()).resolves.toEqual(first);
    expect(h.claim).not.toHaveBeenCalled();
    expect(orch.submitSearchUploadScan).not.toHaveBeenCalled();
  });

  it('reuses an upload only for the same source', async () => {
    const first = await prepare();
    store.forEach((_v, k) => k.includes('search-upload-pending') && store.delete(k));
    dbMock.dbRead.post.findUnique.mockResolvedValue({ id: 3 } as never);
    const other = await prepareSearchUpload({
      userId: 5,
      url: BLOB_URL,
      source: { kind: 'post', id: 3 },
      req: {} as never,
    });
    expect(other.uploadId).not.toBe(first.uploadId);
  });

  it('refuses while the viewer has an upload still being scanned, without taking a slot', async () => {
    await prepare();
    h.claim.mockClear();
    const refusal = await prepare(
      'https://orchestration.civitai.com/v2/consumer/blobs/blob-2'
    ).catch((e: unknown) => e);
    expect(refusal).toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    const meta = parseRateLimitMeta(rateLimitMetaOf(refusal));
    expect(meta).toBeDefined();
    expect(meta?.retryAfterSeconds).toBe(Math.ceil(SEARCH_UPLOAD_SCAN_TIMEOUT_MS / 1000));
    expect(h.claim).not.toHaveBeenCalled();
  });

  it("counts the upload against the viewer's daily uploads before the site-wide cap", async () => {
    await prepare();
    expect(h.claim.mock.calls.map(([a]) => a.keyName)).toEqual([
      'imageSearchUpload:user-prepare',
      'imageSearchUpload:global',
    ]);
  });

  it('takes a slot before scanning, and scans nothing once the cap is reached', async () => {
    h.claim.mockRejectedValue(Object.assign(new Error('full'), { code: 'TOO_MANY_REQUESTS' }));
    await expect(prepare()).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(orch.submitSearchUploadScan).not.toHaveBeenCalled();
  });

  it('fails, keeping nothing and leaving the viewer free, when the scan cannot be submitted', async () => {
    orch.submitSearchUploadScan.mockResolvedValue(undefined);
    await expect(prepare()).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(store.size).toBe(0);
  });

  it('leaves the viewer free when the cap refuses', async () => {
    h.claim.mockRejectedValue(Object.assign(new Error('full'), { code: 'TOO_MANY_REQUESTS' }));
    await expect(prepare()).rejects.toMatchObject({ code: 'TOO_MANY_REQUESTS' });
    expect(store.size).toBe(0);
  });

  it('lets only one of two uploads at once through', async () => {
    const results = await Promise.allSettled([
      prepare(),
      prepare('https://orchestration.civitai.com/v2/consumer/blobs/blob-2'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(orch.submitSearchUploadScan).toHaveBeenCalledTimes(1);
  });
});

describe('search upload status and search anchor', () => {
  let uploadId: string;
  const status = (userId = 5) => getSearchUploadStatus({ userId, uploadId });
  const anchor = (url = BLOB_URL) => resolveSearchUploadAnchor({ userId: 5, uploadId, url });

  beforeEach(async () => {
    vi.useRealTimers();
    h.claim.mockReset().mockResolvedValue(async () => undefined);
    orch.submitSearchUploadScan.mockReset().mockResolvedValue('wf-1');
    wf.getWorkflow.mockReset().mockResolvedValue(scanned());
    blob.readBlobState.mockReset().mockResolvedValue({
      verdict: 'rated',
      nsfwLevel: 'pg',
      blockedReason: null,
      location: null,
    });
    ({ uploadId } = await prepareSearchUpload({
      userId: 5,
      url: BLOB_URL,
      source: SOURCE,
      req: {} as never,
    }));
  });

  it("gives a passed upload's level and its own blob url, read from its workflow", async () => {
    await expect(anchor()).resolves.toEqual({ nsfwLevel: 1, imageUrl: BLOB_URL });
    expect(wf.getWorkflow).toHaveBeenCalledWith(
      expect.objectContaining({ path: { workflowId: 'wf-1' } })
    );
    expect(blob.readBlobState).toHaveBeenCalledWith('blob-1');
  });

  describe('an upload the age check skipped because the recognizer found no person', () => {
    // The no-person rule was decided in civitai/civitai#11556.
    const noPerson = (label = 'no_human') =>
      wf.getWorkflow.mockResolvedValue(
        scanned({
          jointAgeClassification: {
            ran: false,
            status: 'skipped',
            skipReason: 'no_human_detection',
            detections: [],
          },
          humanRecognition: { ran: true, label },
        })
      );

    it('passes it, at its scanned level', async () => {
      noPerson();
      await expect(status()).resolves.toEqual({ status: 'ready' });
      await expect(anchor()).resolves.toEqual({ nsfwLevel: 1, imageUrl: BLOB_URL });
    });

    it('refuses it as a failed scan when the recognizer saw a person', async () => {
      noPerson('human');
      await expect(status()).resolves.toMatchObject({ status: 'failed' });
      await expect(anchor()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });
  });

  it('reads the workflow once it has ended, not again on later pages', async () => {
    await anchor();
    await anchor();
    expect(wf.getWorkflow).toHaveBeenCalledTimes(1);
  });

  it('is not found for another viewer, or once the upload has expired', async () => {
    await expect(status(6)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    vi.useFakeTimers({ now: Date.now() + SEARCH_UPLOAD_TTL_MS + 1000 });
    await expect(status()).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('refuses an anchor whose url is not the uploaded blob, or not the url that was scanned', async () => {
    await expect(
      anchor('https://orchestration.civitai.com/v2/consumer/blobs/blob-2')
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(anchor(`${BLOB_URL}?v=2`)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  describe('a later upload of the same blob, which comes back with a new signed url', () => {
    const signed = (sig: string, host = 'orchestration.civitai.com', extra = '') =>
      `https://${host}/v2/consumer/blobs/blob-1?sig=${sig}${extra}`;
    const prep = (url: string) =>
      prepareSearchUpload({ userId: 5, url, source: SOURCE, req: {} as never });

    beforeEach(async () => {
      store.clear();
      ({ uploadId } = await prep(signed('a')));
      await expect(status()).resolves.toMatchObject({ status: 'ready' });
    });

    it('reuses the upload when only the values differ, and searches from the new url', async () => {
      await expect(prep(signed('b'))).resolves.toEqual({ uploadId });
      await expect(anchor(signed('b'))).resolves.toMatchObject({ imageUrl: signed('b') });
      await expect(anchor(signed('a'))).resolves.toMatchObject({ imageUrl: signed('a') });
      await expect(anchor(signed('c'))).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('keeps the new url no longer than the upload itself', async () => {
      await prep(signed('b'));
      const urlKeySet = vi
        .mocked(redisMock.redis.set)
        .mock.calls.find(([key]) => String(key).includes(`search-upload:${uploadId}:url:`));
      const ex = (urlKeySet?.[2] as { EX?: number } | undefined)?.EX;
      expect(ex).toBeGreaterThan(0);
      expect(ex).toBeLessThanOrEqual(SEARCH_UPLOAD_TTL_MS / 1000);
    });

    it('reuses the upload when the same parameters come back in another order', async () => {
      store.clear();
      ({ uploadId } = await prep(signed('a', undefined, '&se=1')));
      await expect(status()).resolves.toMatchObject({ status: 'ready' });
      const reordered = 'https://orchestration.civitai.com/v2/consumer/blobs/blob-1?se=2&sig=b';
      await expect(prep(reordered)).resolves.toEqual({ uploadId });
      await expect(anchor(reordered)).resolves.toMatchObject({ imageUrl: reordered });
    });

    it('scans it afresh when it adds a query parameter', async () => {
      const extra = signed('b', undefined, '&w=64');
      await expect(prep(extra)).resolves.not.toEqual({ uploadId });
      await expect(anchor(extra)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('scans it afresh on another trusted host', async () => {
      const other = signed('b', 'orchestration-new.civitai.com');
      await expect(prep(other)).resolves.not.toEqual({ uploadId });
      await expect(anchor(other)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('scans it afresh when the upload was kept before its url shape was', async () => {
      const key = [...store.keys()].find((k) => k.endsWith(`search-upload:${uploadId}`))!;
      const { urlShape: _, ...older } = store.get(key) as Record<string, unknown>;
      store.set(key, older);
      await expect(prep(signed('b'))).resolves.not.toEqual({ uploadId });
    });

    it('keeps a refused upload refused', async () => {
      store.set(`packed:caches:search-upload:${uploadId}:refused`, 'blocked');
      await expect(prep(signed('b'))).resolves.toEqual({ uploadId });
      await expect(anchor(signed('b'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('scans it afresh when its scan failed, so trying again can pass', async () => {
      store.set(`packed:caches:search-upload:${uploadId}:refused`, 'scan-failed');
      const again = await prep(signed('b'));
      expect(again).not.toEqual({ uploadId });
      uploadId = again.uploadId;
      await expect(status()).resolves.toEqual({ status: 'ready' });
    });
  });

  it('refuses a scan that finished after the timeout, read for the first time later', async () => {
    const late = scanned();
    (late.steps[0] as { completedAt: string }).completedAt = new Date(
      Date.now() + SEARCH_UPLOAD_SCAN_TIMEOUT_MS + 60_000
    ).toISOString();
    wf.getWorkflow.mockResolvedValue(late);
    await expect(anchor()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('refuses a scan with no completion time', async () => {
    const unknown = scanned();
    delete (unknown.steps[0] as { completedAt?: string }).completedAt;
    wf.getWorkflow.mockResolvedValue(unknown);
    await expect(anchor()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('keeps a refusal for a blob verdict that never came, even once it does', async () => {
    blob.readBlobState.mockResolvedValue({ verdict: 'pending' });
    await expect(status()).resolves.toEqual({ status: 'pending' });
    vi.useFakeTimers({ now: Date.now() + SEARCH_UPLOAD_SCAN_TIMEOUT_MS + 1000 });
    await expect(status()).resolves.toMatchObject({ status: 'refused' });
    blob.readBlobState.mockResolvedValue({
      verdict: 'rated',
      nsfwLevel: 'pg',
      blockedReason: null,
      location: null,
    });
    await expect(anchor()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('refuses a blob verdict that first came in after the timeout, without the kept refusal', async () => {
    blob.readBlobState.mockResolvedValue({ verdict: 'pending' });
    await status();
    vi.useFakeTimers({ now: Date.now() + SEARCH_UPLOAD_SCAN_TIMEOUT_MS + 1000 });
    blob.readBlobState.mockResolvedValue({
      verdict: 'rated',
      nsfwLevel: 'pg',
      blockedReason: null,
      location: null,
    });
    await expect(anchor()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    store.forEach((_v, k) => k.endsWith(':refused') && store.delete(k));
    await expect(anchor()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('refuses an upload whose refusal was kept, whatever the scan now says', async () => {
    store.set(`packed:caches:search-upload:${uploadId}:refused`, 'blocked');
    await expect(anchor()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(wf.getWorkflow).not.toHaveBeenCalled();
  });

  it('keeps a timed-out refusal even when the scan later succeeds', async () => {
    // Finished inside the window, so only the kept refusal can refuse it below.
    const inTime = scanned();
    wf.getWorkflow.mockResolvedValue({ status: 'processing', steps: [] });
    vi.useFakeTimers({ now: Date.now() + SEARCH_UPLOAD_SCAN_TIMEOUT_MS + 1000 });
    await expect(status()).resolves.toMatchObject({ status: 'refused' });
    // The refusal is kept under its own key, which every later read checks first.
    const kept = [...store.entries()].find(([k]) => k.endsWith(':refused'));
    expect(kept?.[1]).toBe('timed-out');
    wf.getWorkflow.mockResolvedValue(inTime);
    await expect(anchor()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('keeps a passed blob verdict, so a later failed read does not stop the search', async () => {
    await anchor();
    blob.readBlobState.mockResolvedValue({ verdict: 'pending' });
    await expect(anchor()).resolves.toMatchObject({ nsfwLevel: 1 });
    expect(blob.readBlobState).toHaveBeenCalledTimes(1);
  });

  it("does not free a newer upload's busy hold when an older scan ends", async () => {
    const busyKey = [...store.keys()].find((k) => k.includes('search-upload-pending'))!;
    store.set(busyKey, 'a-newer-upload');
    await status();
    expect(store.get(busyKey)).toBe('a-newer-upload');
  });

  it('waits while the scan is running', async () => {
    wf.getWorkflow.mockResolvedValue({ status: 'processing', steps: [] });
    await expect(status()).resolves.toEqual({ status: 'pending' });
    await expect(anchor()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('refuses a scan that has not answered by the timeout, for a moderator too', async () => {
    wf.getWorkflow.mockResolvedValue({ status: 'processing', steps: [] });
    vi.useFakeTimers({ now: Date.now() + SEARCH_UPLOAD_SCAN_TIMEOUT_MS + 1000 });
    await expect(status()).resolves.toEqual({
      status: 'refused',
      message: SEARCH_UPLOAD_REFUSED_MESSAGE,
    });
  });

  it.each(['failed', 'expired', 'canceled'])(
    'tells the uploader a scan that %s could not check the image, apart from a refusal',
    async (wfStatus) => {
      wf.getWorkflow.mockResolvedValue({ status: wfStatus, steps: [] });
      await expect(status()).resolves.toEqual({
        status: 'failed',
        message: SEARCH_UPLOAD_SCAN_FAILED_MESSAGE,
      });
      await expect(anchor()).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: SEARCH_UPLOAD_SCAN_FAILED_MESSAGE,
      });
    }
  );

  it('refuses a blob the orchestrator refused, for a moderator too', async () => {
    blob.readBlobState.mockResolvedValue({
      verdict: 'rated',
      nsfwLevel: 'pg',
      blockedReason: 'refused',
      location: null,
    });
    await expect(anchor()).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('refuses a moderator a minor flag, with only the generic message', async () => {
    wf.getWorkflow.mockResolvedValue(
      scanned({ jointAgeClassification: { ran: true, minorDetected: true, detections: [] } })
    );
    await expect(status()).resolves.toEqual({
      status: 'refused',
      message: SEARCH_UPLOAD_REFUSED_MESSAGE,
    });
  });

  it('passes an image with faces in it', async () => {
    wf.getWorkflow.mockResolvedValue(
      scanned({
        jointAgeClassification: { ran: true, detections: [{ animeProbability: 0.1 }] },
      })
    );
    await expect(status()).resolves.toEqual({ status: 'ready' });
    await expect(anchor()).resolves.toMatchObject({ nsfwLevel: 1 });
  });

  it('logs a refusal with ids and the reason, never the url', async () => {
    const { logToAxiom } = await import('~/server/logging/client');
    wf.getWorkflow.mockResolvedValue({ status: 'failed', steps: [] });
    await status();
    expect(logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'search-upload-refused',
        userId: 5,
        workflowId: 'wf-1',
        reason: 'scan-failed',
        payload: { sourceKind: 'image', sourceId: '9' },
      })
    );
    expect(JSON.stringify(vi.mocked(logToAxiom).mock.calls)).not.toContain('blobs/');
  });

  it('frees the viewer for a new upload once the scan has ended', async () => {
    await status();
    await expect(
      prepareSearchUpload({
        userId: 5,
        url: 'https://orchestration.civitai.com/v2/consumer/blobs/blob-2',
        source: SOURCE,
        req: {} as never,
      })
    ).resolves.toMatchObject({ uploadId: expect.any(String) });
  });
});

describe('an upload checked against the blocked images', () => {
  let uploadId: string;
  const prepare = (source: Parameters<typeof prepareSearchUpload>[0]['source'] = SOURCE) =>
    prepareSearchUpload({ userId: 5, url: BLOB_URL, source, req: {} as never });
  const status = () => getSearchUploadStatus({ userId: 5, uploadId });
  const anchor = () => resolveSearchUploadAnchor({ userId: 5, uploadId, url: BLOB_URL });
  const rows = async () => (await pg.query('SELECT * FROM "SearchUploadAlert"')).rows;
  const ENTRY = { entryHash: '5496341233849798471', reason: 'TOS' };

  beforeEach(async () => {
    vi.useRealTimers();
    h.claim.mockReset().mockResolvedValue(async () => undefined);
    orch.submitSearchUploadScan.mockReset().mockResolvedValue('wf-1');
    wf.getWorkflow.mockReset().mockResolvedValue(scanned());
    blob.readBlobState
      .mockReset()
      .mockResolvedValue({ verdict: 'rated', nsfwLevel: 'pg', blockedReason: null });
    await pg.exec('TRUNCATE "SearchUploadAlert"; TRUNCATE "Image"');
    ({ uploadId } = await prepare());
  });

  it('passes one that matches nothing, keeping no row and checking once', async () => {
    await expect(status()).resolves.toEqual({ status: 'ready' });
    $query.mockRejectedValue(new Error('down'));
    await expect(anchor()).resolves.toMatchObject({ imageUrl: BLOB_URL });
    expect($query).toHaveBeenCalledTimes(1);
    expect(await rows()).toEqual([]);
  });

  it('looks up the signed form of a hash whose top bit is set', async () => {
    const { status: ended, steps } = scanned();
    const hash = { $type: 'mediaHash', output: { hashes: { perceptual: '9d47f6c6b85be943' } } };
    wf.getWorkflow.mockResolvedValue({ status: ended, steps: [steps[0], hash] });
    await status();
    const [strings, ...values] = $query.mock.calls[0];
    expect(String.raw({ raw: strings }, ...values)).toMatch(
      /WHERE bitCount\(bitXor\(hash, -7113445753051420349\)\)/
    );
  });

  it('refuses a match with only the generic message, and keeps one row naming the entry', async () => {
    const { logToAxiom } = await import('~/server/logging/client');
    vi.mocked(logToAxiom).mockClear();
    $query.mockResolvedValue([ENTRY]);
    await pg.query('INSERT INTO "Image" (id, "pHash", ingestion) VALUES (77, $1, $2)', [
      ENTRY.entryHash,
      'Blocked',
    ]);
    const refused = { status: 'refused', message: SEARCH_UPLOAD_REFUSED_MESSAGE };
    await expect(status()).resolves.toEqual(refused);
    await expect(status()).resolves.toEqual(refused);
    await expect(anchor()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: SEARCH_UPLOAD_REFUSED_MESSAGE,
    });
    expect(await rows()).toEqual([
      {
        id: expect.any(Number),
        userId: 5,
        reason: 'known-match',
        workflowId: 'wf-1',
        createdAt: expect.any(Date),
        matchedHash: ENTRY.entryHash,
        matchedReason: 'TOS',
        matchedImageId: '77',
      },
    ]);
    const logged = JSON.stringify(vi.mocked(logToAxiom).mock.calls);
    expect(logged).toContain('known-match');
    expect(logged).not.toContain(ENTRY.entryHash);
  });

  it('says so when the entry has no reason and no blocked image has its hash', async () => {
    $query.mockResolvedValue([{ ...ENTRY, reason: null }]);
    await pg.query('INSERT INTO "Image" (id, "pHash", ingestion) VALUES (78, $1, $2)', [
      ENTRY.entryHash,
      'Scanned',
    ]);
    await status();
    expect(await rows()).toMatchObject([
      { matchedHash: ENTRY.entryHash, matchedReason: 'unknown', matchedImageId: 'not found' },
    ]);
  });

  it('still refuses when the row cannot be kept, and keeps it on the next read', async () => {
    $query.mockResolvedValue([ENTRY]);
    await pg.exec('ALTER TABLE "SearchUploadAlert" RENAME TO "SearchUploadAlertAway"');
    try {
      await expect(status()).resolves.toMatchObject({ status: 'refused' });
    } finally {
      await pg.exec('ALTER TABLE "SearchUploadAlertAway" RENAME TO "SearchUploadAlert"');
    }
    await expect(status()).resolves.toMatchObject({ status: 'refused' });
    expect(await rows()).toHaveLength(1);
  });

  const failed = { status: 'failed', message: SEARCH_UPLOAD_SCAN_FAILED_MESSAGE };
  it('refuses when the check is down, as no match, and lets the image be tried again', async () => {
    $query.mockRejectedValue(new Error('down'));
    await expect(status()).resolves.toEqual(failed);
    await expect(anchor()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await rows()).toEqual([]);
    expect((await prepare()).uploadId).not.toBe(uploadId);
  });

  it('refuses when the check is switched off, as no match', async () => {
    setEnv({ BLOCKED_IMAGE_HASH_CHECK: false });
    await expect(status()).resolves.toEqual(failed);
    expect(await rows()).toEqual([]);
  });

  it('refuses when the check does not answer in time, as no match', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      $query.mockReturnValue(new Promise(() => undefined));
      const answer = status();
      await vi.advanceTimersByTimeAsync(SEARCH_UPLOAD_MATCH_DEADLINE_MS);
      await expect(answer).resolves.toEqual(failed);
    } finally {
      vi.useRealTimers();
    }
    expect(await rows()).toEqual([]);
  });

  it('refuses when the hash is missing, as no match', async () => {
    const { status: ended, steps } = scanned();
    wf.getWorkflow.mockResolvedValue({ status: ended, steps: [steps[0]] });
    await expect(status()).resolves.toEqual(failed);
    expect($query).not.toHaveBeenCalled();
    expect(await rows()).toEqual([]);
  });

  it.each(['succeeded', 'failed'])(
    'alerts on a flagged upload with no source and no hash, from a workflow that %s',
    async (ended) => {
      store.clear();
      const { steps } = scanned({
        jointAgeClassification: { ran: true, detections: [], minorDetected: true },
      });
      wf.getWorkflow.mockResolvedValue({ status: ended, steps: [steps[0]] });
      ({ uploadId } = await prepare({ kind: 'none' }));
      await expect(status()).resolves.toEqual({
        status: 'refused',
        message: SEARCH_UPLOAD_REFUSED_MESSAGE,
      });
      expect(await rows()).toMatchObject([{ reason: 'minor', matchedHash: null }]);
    }
  );

  it.each<[string, () => void]>([
    ['is down', () => $query.mockRejectedValue(new Error('down'))],
    ['does not answer', () => $query.mockReturnValue(new Promise(() => undefined))],
    ['is switched off', () => setEnv({ BLOCKED_IMAGE_HASH_CHECK: false })],
  ])('alerts on a flagged upload with no source when the check %s', async (_, arrange) => {
    store.clear();
    arrange();
    wf.getWorkflow.mockResolvedValue(
      scanned({ jointAgeClassification: { ran: true, detections: [], minorDetected: true } })
    );
    ({ uploadId } = await prepare({ kind: 'none' }));
    await expect(status()).resolves.toMatchObject({ status: 'refused' });
    expect(await rows()).toMatchObject([{ reason: 'minor', matchedHash: null }]);
  });

  it('has the sweep keep a match row that could not be written at first', async () => {
    store.clear();
    $query.mockResolvedValue([ENTRY]);
    ({ uploadId } = await prepare({ kind: 'none' }));
    const sweep = () => sweepNoSourceUploads(Date.now() + NO_SOURCE_SWEEP_GRACE_MS);
    await pg.exec('ALTER TABLE "SearchUploadAlert" RENAME TO "SearchUploadAlertAway"');
    try {
      await expect(status()).resolves.toMatchObject({ status: 'refused' });
      await sweep();
    } finally {
      await pg.exec('ALTER TABLE "SearchUploadAlertAway" RENAME TO "SearchUploadAlert"');
    }
    await sweep();
    expect(await rows()).toMatchObject([{ reason: 'known-match' }]);
  });

  describe('keeps one row for one refusal', () => {
    const sweep = (after = NO_SOURCE_SWEEP_GRACE_MS) => sweepNoSourceUploads(Date.now() + after);
    const flagged = () =>
      scanned({ jointAgeClassification: { ran: true, detections: [], minorDetected: true } });
    /** Runs the insert, then fails as a dropped connection would. */
    const failAfterInsert = () => {
      const query = pg.query.bind(pg);
      let fails = 1;
      return vi.spyOn(pg, 'query').mockImplementation(async (text, ...rest) => {
        const result = await query(text, ...rest);
        if (/^insert into "SearchUploadAlert"/i.test(text) && fails-- > 0)
          throw new Error('connection terminated');
        return result as never;
      });
    };
    const refusals: [string, () => void][] = [
      ['known-match', () => $query.mockResolvedValue([ENTRY])],
      ['minor', () => wf.getWorkflow.mockResolvedValue(flagged())],
    ];
    const start = async (arrange: () => void) => {
      store.clear();
      arrange();
      ({ uploadId } = await prepare({ kind: 'none' }));
    };

    it.each(refusals)('on two sweeps at once (%s)', async (reason, arrange) => {
      await start(arrange);
      await Promise.all([sweep(), sweep()]);
      expect(await rows()).toMatchObject([{ reason }]);
    });

    it.each(refusals)('on a sweep beside the uploader (%s)', async (reason, arrange) => {
      await start(arrange);
      await Promise.all([status(), sweep(), status()]);
      expect(await rows()).toMatchObject([{ reason }]);
    });

    it.each(refusals)(
      'when the insert lands but reports an error (%s)',
      async (reason, arrange) => {
        await start(arrange);
        const spy = failAfterInsert();
        try {
          await status();
          expect(await rows()).toHaveLength(1);
          await sweep();
          await status();
        } finally {
          spy.mockRestore();
        }
        const kept = await rows();
        expect(kept).toMatchObject([{ reason }]);
        expect((kept[0] as { createdAt: Date }).createdAt.getTime()).toBeLessThanOrEqual(
          Date.now()
        );
      }
    );

    it('and takes the lock for the upload before looking for its row', async () => {
      await start(refusals[0][1]);
      const spy = vi.spyOn(pg, 'query');
      try {
        await status();
        const at = (part: RegExp) => spy.mock.calls.findIndex(([text]) => part.test(text));
        expect(at(/pg_advisory_xact_lock/)).toBeGreaterThanOrEqual(0);
        expect(at(/pg_advisory_xact_lock/)).toBeLessThan(at(/from "SearchUploadAlert"/));
      } finally {
        spy.mockRestore();
      }
    });
  });

  it('raises no alert for a match whose row was never written by the deadline', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    setEnv({ DISCORD_WEBHOOK_MOD_ALERTS: 'https://discord.test/mod-alerts' });
    store.clear();
    $query.mockResolvedValue([ENTRY]);
    ({ uploadId } = await prepare({ kind: 'none' }));
    await pg.exec('ALTER TABLE "SearchUploadAlert" RENAME TO "SearchUploadAlertAway"');
    try {
      const swept = await sweepNoSourceUploads(Date.now() + NO_SOURCE_SWEEP_DEADLINE_MS);
      expect(swept).toMatchObject({ incomplete: 0, waiting: 0 });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      await pg.exec('ALTER TABLE "SearchUploadAlertAway" RENAME TO "SearchUploadAlert"');
      vi.unstubAllGlobals();
      setEnv({ DISCORD_WEBHOOK_MOD_ALERTS: undefined });
    }
  });

  it('keeps a match apart from the no-source alerts', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    setEnv({ DISCORD_WEBHOOK_MOD_ALERTS: 'https://discord.test/mod-alerts' });
    try {
      store.clear();
      $query.mockResolvedValue([ENTRY]);
      ({ uploadId } = await prepare({ kind: 'none' }));
      await expect(status()).resolves.toMatchObject({ status: 'refused' });
      await sweepNoSourceUploads(Date.now() + NO_SOURCE_SWEEP_DEADLINE_MS);
      expect(await rows()).toHaveLength(1);
      expect(await getNoSourceRefusalAlerts()).toEqual([]);
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
      setEnv({ DISCORD_WEBHOOK_MOD_ALERTS: undefined });
    }
  });

  it('deletes a match row by its own retention', async () => {
    const keep = (workflowId: string, days: number) =>
      pg.query(
        'INSERT INTO "SearchUploadAlert" ("userId", reason, "workflowId", "createdAt") VALUES (5, $1, $2, $3)',
        ['known-match', workflowId, new Date(Date.now() - days * 24 * 60 * 60 * 1000)]
      );
    await keep('wf-past', KNOWN_MATCH_RETENTION_DAYS + 1);
    await keep('wf-within', KNOWN_MATCH_RETENTION_DAYS - 1);
    expect(await purgeNoSourceRefusalAlerts()).toBe(1);
    expect(await rows()).toMatchObject([{ workflowId: 'wf-within' }]);
  });
});

describe('a refused upload with no source', () => {
  const HOOK = 'https://discord.test/mod-alerts';
  const fetchMock = vi.fn();
  let uploadId: string;
  const status = () => getSearchUploadStatus({ userId: 5, uploadId });
  const prepare = (source: Parameters<typeof prepareSearchUpload>[0]['source']) =>
    prepareSearchUpload({ userId: 5, url: BLOB_URL, source, req: {} as never });
  const keptAlerts = async () =>
    (
      await pg.query<{ userId: number; reason: string; workflowId: string }>(
        'SELECT "userId", reason, "workflowId" FROM "SearchUploadAlert"'
      )
    ).rows;
  const alertBodies = () =>
    fetchMock.mock.calls
      .filter(([url]) => url === HOOK)
      .map(([, init]) => JSON.parse(String((init as RequestInit).body)));
  const ownKept = async () => (await keptAlerts()).filter((row) => row.workflowId !== 'wf-barrier');
  // The status call does not wait for the alert; waiting on a second alert (alerts land in order)
  // proves the test's own one has landed.
  const barrier = async () => {
    const before = alertBodies().length;
    store.clear();
    orch.submitSearchUploadScan.mockResolvedValueOnce('wf-barrier');
    const { uploadId: id } = await prepare({ kind: 'none' });
    minor();
    await getSearchUploadStatus({ userId: 5, uploadId: id });
    await vi.waitFor(async () => {
      expect(alertBodies()).toHaveLength(before + 1);
      expect(await keptAlerts()).toContainEqual(
        expect.objectContaining({ workflowId: 'wf-barrier' })
      );
    });
  };

  const minor = () =>
    wf.getWorkflow.mockResolvedValue(
      scanned({ jointAgeClassification: { ran: true, minorDetected: true, detections: [] } })
    );
  type Trigger = { label: string; reason: string; set: () => void };
  const TRIGGERS: Trigger[] = [
    { label: 'minor', reason: 'minor', set: minor },
    {
      label: 'blocked',
      reason: 'blocked',
      set: () => wf.getWorkflow.mockResolvedValue(scanned({ blockedReason: 'refused' })),
    },
    {
      label: 'blob-blocked',
      reason: 'blob-blocked',
      set: () =>
        blob.readBlobState.mockResolvedValue({
          verdict: 'rated',
          nsfwLevel: 'pg',
          blockedReason: 'refused',
          location: null,
        }),
    },
  ];

  beforeEach(async () => {
    vi.useRealTimers();
    setEnv({ DISCORD_WEBHOOK_MOD_ALERTS: HOOK });
    fetchMock.mockReset().mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetchMock);
    h.claim.mockReset().mockResolvedValue(async () => undefined);
    orch.submitSearchUploadScan.mockReset().mockResolvedValue('wf-1');
    wf.getWorkflow.mockReset().mockResolvedValue(scanned());
    blob.readBlobState.mockReset().mockResolvedValue({
      verdict: 'rated',
      nsfwLevel: 'pg',
      blockedReason: null,
      location: null,
    });
    await pg.exec('TRUNCATE "SearchUploadAlert"');
    ({ uploadId } = await prepare({ kind: 'none' }));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    setEnv({ DISCORD_WEBHOOK_MOD_ALERTS: undefined });
  });

  it('is recorded against the uploader, needing no site item', async () => {
    store.clear();
    dbMock.dbRead.image.findUnique.mockClear();
    ({ uploadId } = await prepare({ kind: 'none' }));
    expect(dbMock.dbRead.image.findUnique).not.toHaveBeenCalled();
    expect(store.get(`packed:caches:search-upload:${uploadId}`)).toMatchObject({
      userId: 5,
      source: { kind: 'none', id: 5 },
    });
  });

  it.each(TRIGGERS)(
    'keeps a $label refusal once and alerts moderators without the workflow',
    async ({ reason, set }) => {
      set();
      await expect(status()).resolves.toMatchObject({ status: 'refused' });
      await vi.waitFor(() => expect(alertBodies()).toHaveLength(1));
      await barrier();
      expect(alertBodies()).toHaveLength(2);
      const [embed] = alertBodies()[0].embeds;
      expect(embed.title).toBe(NO_SOURCE_ALERT_TITLE);
      expect(embed.description).toContain(`Reason: ${reason}`);
      expect(embed.description).toContain('User: 5');
      expect(embed.description).toContain('See imageSearchUpload.noSourceRefusalAlerts');
      expect(embed.description).toMatch(/At: \d{4}-\d\d-\d\dT/);
      expect(JSON.stringify(alertBodies())).not.toMatch(/blob-1|blobs\/|wf-1/);
      expect(await ownKept()).toEqual([{ userId: 5, reason, workflowId: 'wf-1' }]);
    }
  );

  it('keeps and alerts once when two status reads decide at the same time', async () => {
    minor();
    await Promise.all([status(), status()]);
    await vi.waitFor(() => expect(alertBodies()).toHaveLength(1));
    await barrier();
    expect(alertBodies()).toHaveLength(2);
    expect(await ownKept()).toHaveLength(1);
  });

  it('does not alert for an upload with a source', async () => {
    store.clear();
    ({ uploadId } = await prepare(SOURCE));
    minor();
    await expect(status()).resolves.toMatchObject({ status: 'refused' });
    await barrier();
    expect(alertBodies()).toHaveLength(1);
    expect(await ownKept()).toEqual([]);
  });

  it.each<[string, string, () => void]>([
    [
      'timed-out',
      'refused',
      () => {
        const late = scanned();
        (late.steps[0] as { completedAt: string }).completedAt = new Date(
          Date.now() + SEARCH_UPLOAD_SCAN_TIMEOUT_MS + 60_000
        ).toISOString();
        wf.getWorkflow.mockResolvedValue(late);
      },
    ],
    ...['failed', 'expired', 'canceled'].map((ended): [string, string, () => void] => [
      `scan-failed (${ended})`,
      'failed',
      () => wf.getWorkflow.mockResolvedValue({ status: ended, steps: [] }),
    ]),
  ])('does not alert for a %s refusal', async (_reason, shown, set) => {
    const { logToAxiom } = await import('~/server/logging/client');
    set();
    await expect(status()).resolves.toMatchObject({ status: shown });
    // Still logged.
    expect(logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'search-upload-refused', workflowId: 'wf-1' })
    );
    await barrier();
    expect(alertBodies()).toHaveLength(1);
    expect(await ownKept()).toEqual([]);
  });

  describe('refused timed-out', () => {
    const sweep = (at = Date.now() + NO_SOURCE_SWEEP_GRACE_MS) => sweepNoSourceUploads(at);
    const queued = () => [...sweepSet.keys()].filter((m) => m.includes(uploadId));
    const pastTimeout = () =>
      vi.useFakeTimers({
        now: Date.now() + SEARCH_UPLOAD_SCAN_TIMEOUT_MS + 1000,
        toFake: ['Date'],
      });
    const running = () => wf.getWorkflow.mockResolvedValue({ status: 'processing', steps: [] });
    const refusedTimedOut = async () => {
      await expect(status()).resolves.toMatchObject({ status: 'refused' });
      expect(store.get(`packed:caches:search-upload:${uploadId}:refused`)).toBe('timed-out');
    };
    const FLAGS: [string, Parameters<typeof scanned>[0]][] = [
      ['minor', { jointAgeClassification: { ran: true, minorDetected: true, detections: [] } }],
      ['blocked', { blockedReason: 'refused' }],
    ];

    it.each(FLAGS)(
      'with its scan still running is alerted once when the scan later shows %s',
      async (reason, flags) => {
        running();
        pastTimeout();
        await refusedTimedOut();
        await expect(sweep()).resolves.toMatchObject({ decided: 0, waiting: 1 });
        expect(alertBodies()).toEqual([]);
        wf.getWorkflow.mockResolvedValue(scanned(flags));
        await expect(sweep()).resolves.toMatchObject({ decided: 1, incomplete: 0 });
        await expect(sweep()).resolves.toMatchObject({ decided: 0 });
        vi.useRealTimers();
        await barrier();
        expect(alertBodies()).toHaveLength(2);
        expect(alertBodies()[0].embeds[0].description).toContain(`Reason: ${reason}`);
        expect(await ownKept()).toEqual([{ userId: 5, reason, workflowId: 'wf-1' }]);
      }
    );

    it.each(['failed', 'expired', 'canceled'])(
      'with its scan still running is dropped without an alert when the scan ends %s',
      async (ended) => {
        running();
        pastTimeout();
        await refusedTimedOut();
        await expect(sweep()).resolves.toMatchObject({ decided: 0, waiting: 1 });
        wf.getWorkflow.mockResolvedValue({ status: ended, steps: [] });
        await expect(sweep()).resolves.toMatchObject({ decided: 1, incomplete: 0 });
        expect(queued()).toEqual([]);
        vi.useRealTimers();
        await barrier();
        expect(alertBodies()).toHaveLength(1);
        expect(await ownKept()).toEqual([]);
      }
    );

    it.each(FLAGS)(
      'with a scan that finished late is alerted once by the sweep for %s',
      async (reason, flags) => {
        pastTimeout();
        const late = scanned(flags);
        (late.steps[0] as { completedAt: string }).completedAt = new Date().toISOString();
        vi.useRealTimers();
        wf.getWorkflow.mockResolvedValue(late);
        pastTimeout();
        await refusedTimedOut();
        await expect(sweep()).resolves.toMatchObject({ decided: 1 });
        vi.useRealTimers();
        await barrier();
        expect(alertBodies()).toHaveLength(2);
        expect(await ownKept()).toEqual([{ userId: 5, reason, workflowId: 'wf-1' }]);
      }
    );

    it('with a clean scan and the blob verdict still to come is alerted when the blob is blocked', async () => {
      blob.readBlobState.mockResolvedValue({ verdict: 'pending' });
      pastTimeout();
      await refusedTimedOut();
      await expect(sweep()).resolves.toMatchObject({ decided: 0, waiting: 1 });
      TRIGGERS[2].set();
      await expect(sweep()).resolves.toMatchObject({ decided: 1 });
      vi.useRealTimers();
      await barrier();
      expect(alertBodies()).toHaveLength(2);
      expect(await ownKept()).toEqual([{ userId: 5, reason: 'blob-blocked', workflowId: 'wf-1' }]);
    });

    it('whose scan never finishes is alerted scan-incomplete once at the deadline', async () => {
      running();
      pastTimeout();
      await refusedTimedOut();
      const deadline = Date.now() - SEARCH_UPLOAD_SCAN_TIMEOUT_MS + NO_SOURCE_SWEEP_DEADLINE_MS;
      await expect(sweep()).resolves.toMatchObject({ waiting: 1 });
      await expect(sweep(deadline)).resolves.toMatchObject({ incomplete: 1 });
      await expect(sweep(deadline)).resolves.toMatchObject({ incomplete: 0 });
      expect(await ownKept()).toEqual([
        { userId: 5, reason: 'scan-incomplete', workflowId: 'wf-1' },
      ]);
      expect(queued()).toEqual([]);
    });

    it('is not alerted when the late scan and blob verdict are both clean', async () => {
      running();
      blob.readBlobState.mockResolvedValue({ verdict: 'pending' });
      pastTimeout();
      await refusedTimedOut();
      await expect(sweep()).resolves.toMatchObject({ waiting: 1 });
      wf.getWorkflow.mockResolvedValue(scanned());
      await expect(sweep()).resolves.toMatchObject({ waiting: 1 });
      blob.readBlobState.mockResolvedValue({
        verdict: 'rated',
        nsfwLevel: 'pg',
        blockedReason: null,
        location: null,
      });
      await expect(sweep()).resolves.toMatchObject({ decided: 1, incomplete: 0 });
      vi.useRealTimers();
      await barrier();
      expect(alertBodies()).toHaveLength(1);
      expect(await ownKept()).toEqual([]);
      expect(queued()).toEqual([]);
    });
  });

  it.each<[string, () => void]>([
    ['unconfigured', () => setEnv({ DISCORD_WEBHOOK_MOD_ALERTS: undefined })],
    ['rejected', () => fetchMock.mockResolvedValue(new Response(null, { status: 500 }))],
  ])('keeps the alert for the moderator read when it is %s, and logs it', async (outcome, set) => {
    const { logToAxiom } = await import('~/server/logging/client');
    set();
    minor();
    await status();
    await vi.waitFor(async () => expect(await keptAlerts()).toHaveLength(1));
    expect(await keptAlerts()).toEqual([{ userId: 5, reason: 'minor', workflowId: 'wf-1' }]);
    expect(await getNoSourceRefusalAlerts()).toEqual([
      { reason: 'minor', userId: 5, workflowId: 'wf-1', at: expect.any(String) },
    ]);
    expect(logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        name: 'search-upload-no-source-alert-undelivered',
        outcome,
        userId: 5,
        workflowId: 'wf-1',
      })
    );
  });

  describe('that the uploader never polls', () => {
    const sweep = (at = Date.now() + NO_SOURCE_SWEEP_GRACE_MS) => sweepNoSourceUploads(at);
    const queued = () => [...sweepSet.keys()].filter((m) => m.includes(uploadId));

    it.each(TRIGGERS)(
      'is decided by the sweep, kept and alerted for $label',
      async ({ reason, set }) => {
        set();
        await expect(sweep()).resolves.toMatchObject({ decided: 1, incomplete: 0, left: 0 });
        await vi.waitFor(() => expect(alertBodies()).toHaveLength(1));
        await barrier();
        expect(alertBodies()).toHaveLength(2);
        expect(alertBodies()[0].embeds[0].description).toContain(`Reason: ${reason}`);
        expect(await ownKept()).toEqual([{ userId: 5, reason, workflowId: 'wf-1' }]);
        expect(queued()).toEqual([]);
      }
    );

    it('is left to the uploader for the grace period', async () => {
      minor();
      await expect(sweep(Date.now())).resolves.toMatchObject({ decided: 0, waiting: 0 });
      expect(wf.getWorkflow).not.toHaveBeenCalled();
      expect(queued()).toHaveLength(1);
    });

    it('alerts once when the uploader polled first', async () => {
      minor();
      await status();
      await expect(sweep()).resolves.toMatchObject({ decided: 1 });
      await barrier();
      expect(alertBodies()).toHaveLength(2);
      expect(await ownKept()).toHaveLength(1);
      expect(queued()).toEqual([]);
    });

    it('is dropped without an alert once it passes', async () => {
      await expect(sweep()).resolves.toMatchObject({ decided: 1 });
      await barrier();
      expect(alertBodies()).toHaveLength(1);
      expect(queued()).toEqual([]);
    });

    it('alerts scan-incomplete once when no verdict comes by the deadline', async () => {
      wf.getWorkflow.mockRejectedValue(new Error('orchestrator down'));
      await expect(sweep()).resolves.toMatchObject({ waiting: 1, incomplete: 0 });
      expect(alertBodies()).toEqual([]);
      const late = Date.now() + NO_SOURCE_SWEEP_DEADLINE_MS;
      const runs = await Promise.all([sweep(late), sweep(late)]);
      expect(runs.map((r) => r.incomplete).sort()).toEqual([0, 1]);
      await expect(sweep(late)).resolves.toMatchObject({ incomplete: 0 });
      expect(alertBodies()).toHaveLength(1);
      expect(alertBodies()[0].embeds[0].description).toContain('Reason: scan-incomplete');
      expect(await ownKept()).toEqual([
        { userId: 5, reason: 'scan-incomplete', workflowId: 'wf-1' },
      ]);
      expect(queued()).toEqual([]);
    });

    it('alerts scan-incomplete when its record is gone', async () => {
      store.delete(`packed:caches:search-upload:${uploadId}`);
      await expect(sweep()).resolves.toMatchObject({ incomplete: 1 });
      expect(await ownKept()).toEqual([
        { userId: 5, reason: 'scan-incomplete', workflowId: 'wf-1' },
      ]);
    });

    it('is not queued for an upload with a source', async () => {
      sweepSet.clear();
      store.clear();
      await prepare(SOURCE);
      expect(sweepSet.size).toBe(0);
    });

    it('takes one batch a run, oldest first, and logs what is left', async () => {
      const { logToAxiom } = await import('~/server/logging/client');
      wf.getWorkflow.mockRejectedValue(new Error('orchestrator down'));
      const record = store.get(`packed:caches:search-upload:${uploadId}`) as { createdAt: number };
      for (let i = 0; i < NO_SOURCE_SWEEP_BATCH; i++) {
        const id = `later-${i}`;
        store.set(`packed:caches:search-upload:${id}`, record);
        const createdAt = record.createdAt + 1 + i;
        sweepSet.set(
          JSON.stringify({ uploadId: id, userId: 5, workflowId: `wf-${id}`, createdAt }),
          createdAt
        );
      }
      await expect(
        sweep(record.createdAt + NO_SOURCE_SWEEP_BATCH + NO_SOURCE_SWEEP_GRACE_MS)
      ).resolves.toMatchObject({ waiting: NO_SOURCE_SWEEP_BATCH, left: 1 });
      expect(wf.getWorkflow).toHaveBeenCalledTimes(NO_SOURCE_SWEEP_BATCH);
      expect(logToAxiom).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'search-upload-no-source-sweep-backlog',
          payload: { left: 1 },
        })
      );
    });
  });

  it('is alerted by the next sweep when its alert row could not be kept on the poll', async () => {
    const { logToAxiom } = await import('~/server/logging/client');
    minor();
    await pg.exec('ALTER TABLE "SearchUploadAlert" RENAME TO "SearchUploadAlertAway"');
    try {
      await expect(status()).resolves.toMatchObject({ status: 'refused' });
      expect(logToAxiom).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'search-upload-no-source-alert-failed',
          reason: 'minor',
          userId: 5,
          workflowId: 'wf-1',
        })
      );
    } finally {
      await pg.exec('ALTER TABLE "SearchUploadAlertAway" RENAME TO "SearchUploadAlert"');
    }
    await expect(
      sweepNoSourceUploads(Date.now() + NO_SOURCE_SWEEP_GRACE_MS)
    ).resolves.toMatchObject({ decided: 1, incomplete: 0 });
    await barrier();
    expect(alertBodies()).toHaveLength(2);
    expect(alertBodies()[0].embeds[0].description).toContain('Reason: minor');
    expect(await ownKept()).toEqual([{ userId: 5, reason: 'minor', workflowId: 'wf-1' }]);
  });
  describe('whose alert row cannot be kept', () => {
    const sweep = () => sweepNoSourceUploads(Date.now() + NO_SOURCE_SWEEP_GRACE_MS);
    const queued = () => [...sweepSet.keys()].filter((m) => m.includes(uploadId));
    const claimKey = () => `packed:caches:search-upload:${uploadId}:alerting`;
    const refusedStamp = () => store.get(`packed:caches:search-upload:${uploadId}:refused`);

    it('stays queued for the sweep until the row is kept, then is alerted once', async () => {
      minor();
      await pg.exec('ALTER TABLE "SearchUploadAlert" RENAME TO "SearchUploadAlertAway"');
      try {
        await expect(sweep()).resolves.toMatchObject({ decided: 0, waiting: 1 });
        expect(queued()).toHaveLength(1);
        expect(refusedStamp()).toBeUndefined();
        expect(store.has(claimKey())).toBe(false);
      } finally {
        await pg.exec('ALTER TABLE "SearchUploadAlertAway" RENAME TO "SearchUploadAlert"');
      }
      await expect(sweep()).resolves.toMatchObject({ decided: 1 });
      expect(queued()).toEqual([]);
      expect(refusedStamp()).toBe('minor');
      await barrier();
      expect(alertBodies()).toHaveLength(2);
      expect(await ownKept()).toEqual([{ userId: 5, reason: 'minor', workflowId: 'wf-1' }]);
    });

    it('is left to the decide holding the claim: no alert, no kept refusal', async () => {
      minor();
      store.set(claimKey(), '1');
      await expect(status()).resolves.toMatchObject({ status: 'refused' });
      await expect(sweep()).resolves.toMatchObject({ decided: 0, waiting: 1 });
      expect(refusedStamp()).toBeUndefined();
      expect(await ownKept()).toEqual([]);
      expect(alertBodies()).toEqual([]);
    });
  });
});

describe('the kept no-source refusal alerts', () => {
  const DAY = 24 * 60 * 60 * 1000;
  const keep = (workflowId: string, ageMs: number) =>
    pg.query(
      'INSERT INTO "SearchUploadAlert" ("userId", reason, "workflowId", "createdAt") VALUES (5, $1, $2, $3)',
      ['blocked', workflowId, new Date(Date.now() - ageMs).toISOString()]
    );
  const kept = async () =>
    (await pg.query<{ workflowId: string }>('SELECT "workflowId" FROM "SearchUploadAlert"')).rows
      .map((r) => r.workflowId)
      .sort();

  beforeEach(async () => {
    await pg.exec('TRUNCATE "SearchUploadAlert"');
  });

  // The 7-day read and the 1-year retention were chosen in civitai/civitai#11557.
  it('are read from the last 7 days, newest first', async () => {
    await keep('wf-old', 8 * DAY);
    await keep('wf-older-recent', 3 * DAY);
    await keep('wf-newest', 60_000);
    expect((await getNoSourceRefusalAlerts()).map((a) => a.workflowId)).toEqual([
      'wf-newest',
      'wf-older-recent',
    ]);
  });

  it('are deleted once older than a year, and kept until then', async () => {
    await keep('wf-367d', 367 * DAY);
    await keep('wf-363d', 363 * DAY);
    await keep('wf-new', 0);
    expect(await purgeNoSourceRefusalAlerts()).toBe(1);
    expect(await kept()).toEqual(['wf-363d', 'wf-new']);
  });

  it('are purged by a job that succeeds, deleting nothing, before the table is applied', async () => {
    const { searchUploadAlertPurge } = await import('~/server/jobs/search-upload-alert-purge');
    const run = () =>
      (searchUploadAlertPurge.run({}) as unknown as { result: Promise<Record<string, unknown>> })
        .result;
    await keep('wf-367d', 367 * DAY);
    await expect(run()).resolves.toEqual({ deleted: 1 });
    await pg.exec('ALTER TABLE "SearchUploadAlert" RENAME TO "SearchUploadAlertAway"');
    try {
      await expect(run()).resolves.toEqual({ deleted: 0, tableMissing: true });
    } finally {
      await pg.exec('ALTER TABLE "SearchUploadAlertAway" RENAME TO "SearchUploadAlert"');
    }
  });
});
