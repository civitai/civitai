import { describe, it, expect, vi, beforeEach } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as HotReads6 from '@civitai/db-queries/hot-reads-6';

/**
 * Regression coverage for POST /api/v1/model-versions/by-hash — the batch
 * lookup must build its `downloadUrl`s from the REQUEST's host.
 *
 * The handler built its base URL from `req.headers.posthost`, which is not an
 * HTTP header and is set by nothing. `IncomingHttpHeaders` carries an index
 * signature (`NodeJS.Dict<string | string[]>`), so the misspelling is a legal
 * property access and typechecks; at runtime it is `undefined`, and
 * `new URL('https://undefined')` PARSES — origin `https://undefined` — rather
 * than throwing. Every `downloadUrl` in the response therefore pointed at
 * `https://undefined/...` in production, silently.
 *
 * The sibling `[id].ts` (whose `prepareModelVersionResponse` this endpoint
 * calls) and `by-hash/[hash].ts` (which reaches the same shaper through
 * `resModelVersionDetails`) both derive the base URL from `req.headers.host`
 * and fall back to localhost when it is absent. This suite pins that this
 * endpoint agrees with them.
 *
 * 🔴 `isProd` is mocked rather than inherited, and it is what gives this suite
 * any discriminating power at all. It is `NODE_ENV === 'production'` evaluated
 * at module load, so under Vitest it is really FALSE and the handler always
 * takes its `'http://localhost:3000'` branch — the production expression that
 * carried the defect never executes.
 *
 * Measured with the mock removed, on both trees:
 *
 *   pre-fix (`req.headers.posthost`)  2 failed / 2 passed
 *   post-fix (`req.headers.host`)     2 failed / 2 passed   — IDENTICAL
 *
 * So without it the suite does not go vacuously green; it goes red on both
 * trees and tells them apart on nothing. The two production-host cases fail
 * whatever the source says, and the two that survive (`hostname` is never
 * `undefined`, and the no-Host fallback) pass whatever the source says. The
 * mock is what makes the pre-fix and post-fix trees produce different results.
 *
 * `isProd` is a mutable holder rather than a literal so the `isProd &&` operand
 * of the expression under test is itself reachable — see the development case
 * at the bottom of this file. Pinned to a constant, dropping `isProd &&` from
 * the source is a mutation no test in this file can see.
 */
const envState = vi.hoisted(() => ({ isProd: true }));

vi.mock('~/env/other', () => ({
  get isProd() {
    return envState.isProd;
  },
  isDev: false,
  isTest: false,
  isPreview: false,
}));

/**
 * `~/env/client-schema` reads the SAME `isProd` and tightens itself when it is
 * true (`NEXT_PUBLIC_CIVITAI_LINK` goes from optional to required). Vitest does
 * not load `.env` into `process.env`, so without this the mock above turns a
 * client-env validation throw into a COLLECTION failure — which reports as
 * "no tests" rather than as a red assertion. Hoisted so it lands before the
 * module graph is imported.
 */
vi.hoisted(() => {
  process.env.NEXT_PUBLIC_CIVITAI_LINK ??= 'https://link.example.test';
});

// Unwrap PublicEndpoint so the raw handler is invoked directly (no CORS/cache side effects).
vi.mock('~/server/utils/endpoint-helpers', () => ({
  PublicEndpoint: (handler: unknown) => handler,
  MixedAuthEndpoint: (handler: unknown) => handler,
}));

// I/O behind the real `prepareModelVersionResponse`. The URL construction
// itself (`createSerializedFileDownloadUrl`, `getPrimaryFile`) stays REAL — the
// emitted string is the contract under test.
// The metric-privacy read (`prepareModelVersionResponse`) is a Kysely statement; no row is a version
// with no privacy inputs, as the Prisma `null` was.
vi.mock('@civitai/db-queries/hot-reads-6', async (importOriginal) => ({
  ...(await importOriginal<typeof HotReads6>()),
  getModelVersionPrivacyRow: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/model.service', () => ({
  getVaeFiles: vi.fn(async () => []),
  holdShowcaseImages: async (byVersion: unknown) => byVersion,
}));
vi.mock('~/server/services/image.service', () => ({
  getImagesForModelVersion: vi.fn(async () => []),
}));
vi.mock('~/server/services/paid-access.service', () => ({
  getPaidAccess: vi.fn(async () => ({})),
  getPublicPaidAccessForModelVersions: vi.fn(async () => ({})),
  toPublicPaidAccessDto: () => null,
  bustModelSaleCache: vi.fn(),
}));
vi.mock('~/server/services/creator-program.service', () => ({
  hasValidCreatorMembershipCached: async () => false,
}));
vi.mock('~/server/services/file.service', () => ({
  getDownloadFilename: ({ file }: any) => `${file.id}.safetensors`,
}));
vi.mock('~/client-utils/edge-url', () => ({ getEdgeUrl: (url: string) => url }));
vi.mock('~/server/utils/region-blocking', () => ({
  getRegion: () => 'US',
  isRegionRestricted: () => false,
}));

import handler from '~/pages/api/v1/model-versions/by-hash/index';

const HASH = 'A'.repeat(64);

/**
 * Two Public files on one version, pairwise distinct on every axis the
 * serializer could key off, so an assertion cannot pass by coincidence.
 */
const FILES = [
  {
    id: 21,
    type: 'Model',
    visibility: 'Public',
    sizeKB: 1111,
    modelVersionId: 4242,
    url: 's3://a',
    name: 'a.safetensors',
    hashes: [{ type: 'SHA256', hash: 'aaaa1111' }],
    metadata: { format: 'SafeTensor', size: 'pruned', fp: 'fp16' },
  },
  {
    id: 22,
    type: 'Model',
    visibility: 'Public',
    sizeKB: 2222,
    modelVersionId: 4242,
    url: 's3://b',
    name: 'b.ckpt',
    hashes: [{ type: 'SHA256', hash: 'bbbb2222' }],
    metadata: { format: 'PickleTensor', size: 'full', fp: 'fp32' },
  },
];

function modelVersion() {
  return {
    id: 4242,
    modelId: 77,
    name: 'v1',
    baseModel: 'SD 1.5',
    status: 'Published',
    availability: 'Public',
    nsfwLevel: 1,
    licensingFee: null,
    files: FILES.map((f) => ({ ...f })),
    metrics: [{ downloadCount: 5, thumbsUpCount: 2 }],
    model: {
      name: 'Model 77',
      type: 'Checkpoint',
      nsfw: false,
      poi: false,
      mode: null,
      availability: 'Public',
      userId: 7,
    },
  } as any;
}

async function invokeByHash(headers: Record<string, unknown>) {
  const res: any = {
    setHeader() {
      return this;
    },
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    json(body: unknown) {
      this.body = body;
      return this;
    },
  };
  await (handler as unknown as (req: any, res: any) => Promise<void>)(
    { method: 'POST', body: [HASH], headers },
    res
  );
  return res;
}

/** Every absolute URL the response advertises, across all versions and files. */
function downloadUrls(res: any): string[] {
  const versions = res.body as any[];
  return versions.flatMap((v) => [
    v.downloadUrl,
    ...(v.files as any[]).map((f: any) => f.downloadUrl),
  ]);
}

describe('POST /api/v1/model-versions/by-hash — downloadUrl host', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    // Restored per test so the development case below cannot leak into the rest.
    envState.isProd = true;
    dbMock.dbRead.modelFile.findMany.mockResolvedValue([{ modelVersion: modelVersion() }]);
    dbMock.dbRead.modelVersion.findUnique.mockResolvedValue(null);
  });

  it('builds every downloadUrl from the request host', async () => {
    const res = await invokeByHash({ host: 'models.example.test' });
    expect(res.statusCode).toBe(200);

    const urls = downloadUrls(res);
    // Positive control: the assertions below are claims about a non-empty set.
    expect(urls).toHaveLength(3);

    for (const url of urls) {
      expect(new URL(url).origin, `downloadUrl ${url}`).toBe('https://models.example.test');
    }
  });

  /**
   * The control that separates "reads the request host" from "happens to emit
   * the constant the previous test names". A hardcoded origin — including the
   * broken `https://undefined` — cannot satisfy both hosts.
   */
  it('tracks the host per request rather than emitting a fixed origin', async () => {
    const first = downloadUrls(await invokeByHash({ host: 'first.example.test' }));
    dbMock.dbRead.modelFile.findMany.mockResolvedValue([{ modelVersion: modelVersion() }]);
    const second = downloadUrls(await invokeByHash({ host: 'second.example.test' }));

    expect(new Set(first.map((u) => new URL(u).origin))).toEqual(
      new Set(['https://first.example.test'])
    );
    expect(new Set(second.map((u) => new URL(u).origin))).toEqual(
      new Set(['https://second.example.test'])
    );
  });

  it('never emits the literal host "undefined"', async () => {
    const urls = downloadUrls(await invokeByHash({ host: 'models.example.test' }));
    expect(urls).not.toHaveLength(0);
    for (const url of urls) expect(new URL(url).hostname).not.toBe('undefined');
  });

  /**
   * The second half of the defect: the broken expression had no guard, so a
   * request arriving without a Host header produced `https://undefined` too.
   * The siblings fall back to localhost; this pins that behaviour.
   */
  it('falls back to localhost when the request carries no host header', async () => {
    const urls = downloadUrls(await invokeByHash({}));
    expect(urls).toHaveLength(3);
    for (const url of urls) {
      expect(new URL(url).origin, `downloadUrl ${url}`).toBe('http://localhost:3000');
    }
  });

  /**
   * Covers the `isProd &&` operand, which every case above leaves unreachable
   * because they all pin `isProd` true.
   *
   * A Host header IS present here, so the only thing that can send the result
   * to localhost is `isProd` being false. Dropping `isProd &&` from the source
   * leaves `req.headers.host ? … : …`, which would emit
   * `https://models.example.test` and break local development — a mutation no
   * other test in this file can observe.
   */
  it('ignores the request host outside production', async () => {
    envState.isProd = false;

    const urls = downloadUrls(await invokeByHash({ host: 'models.example.test' }));
    expect(urls).toHaveLength(3);
    for (const url of urls) {
      expect(new URL(url).origin, `downloadUrl ${url}`).toBe('http://localhost:3000');
    }
  });
});

describe('POST /api/v1/model-versions/by-hash — served model names', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    envState.isProd = true;
  });

  it('reads the served names once per request, not once per matched file', async () => {
    const rows = [1, 2, 3].map((n) => {
      const row = modelVersion();
      return {
        modelVersion: {
          ...row,
          id: 4240 + n,
          modelId: 70 + n,
          files: row.files.map((f: (typeof FILES)[number]) => ({ ...f, modelVersionId: 4240 + n })),
        },
      };
    });
    dbMock.dbRead.modelFile.findMany.mockResolvedValue(rows as never);
    dbMock.dbRead.model.findMany.mockResolvedValue([] as never);

    const res = await invokeByHash({ host: 'civitai.com' });

    expect(res.body).toHaveLength(3);
    expect(dbMock.dbRead.model.findMany).toHaveBeenCalledTimes(1);
    expect(dbMock.dbRead.model.findMany.mock.calls[0][0]).toMatchObject({
      where: { id: { in: [71, 72, 73] } },
    });
  });
});
