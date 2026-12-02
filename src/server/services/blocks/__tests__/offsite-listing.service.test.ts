import { createHash } from 'crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AppListingRating from '~/server/services/blocks/app-listing-rating';
import { TRPCError } from '@trpc/server';
import sharp from 'sharp';

import {
  LISTING_ASSET_MAX_DIMENSION_PX,
  MAX_LISTING_ASSET_SIZE_BYTES,
  validateListingImage,
} from '~/server/schema/blocks/app-listing.schema';
import {
  MAX_PENDING_OFFSITE_SUBMISSIONS,
  OffsiteRequestError,
  approveExternalRequest,
  persistListingAssetImage,
  rejectExternalRequest,
  submitExternalListing,
  withdrawExternalRequest,
} from '~/server/services/blocks/offsite-listing.service';
import type {
  PersistListingAssetImageInput,
  SubmitExternalListingInput,
} from '~/server/schema/blocks/offsite-listing.schema';
import type * as S3Utils from '~/utils/s3-utils';
import type * as AppDeveloperTermsService from '~/server/services/blocks/app-developer-terms.service';
import { rateLimitMetaOf } from '~/server/utils/rate-limit-error';
// Publish paths here run as a developer who accepted the App Developer Terms; a test that needs the
// refusal overrides the stub.
vi.mock('~/server/services/blocks/app-developer-terms.service', async (importOriginal) => ({
  ...(await importOriginal<typeof AppDeveloperTermsService>()),
  hasAcceptedAppDeveloperTerms: vi.fn(async () => true),
  assertAcceptedAppDeveloperTerms: vi.fn(async () => undefined),
  assertAcceptedAppDeveloperTermsTrpc: vi.fn(async () => undefined),
  assertOwnerAcceptedAppDeveloperTerms: vi.fn(async () => undefined),
  assertListingOwnerAcceptedAppDeveloperTerms: vi.fn(async () => undefined),
}));

/**
 * App Store Listings (W13 P3a) — off-site submission SERVICE tests (design B1).
 *
 * Covers submit (draft AppListing + pending request in one tx; owner-binding;
 * slug-collision pre-check AND P2002-race branch; cross-kind block-id collision;
 * URL re-validation; unknown category), withdraw (own-pending → withdrawn + draft
 * deletion; NOT_OWNED / NOT_PENDING / idempotent-withdrawn; the status-guarded
 * TOCTOU re-read), approve (mandatory-asset gate re-asserted on the PRIMARY inside
 * the tx; TOCTOU; self-approve) and reject (atomic flip+delete in one tx). All DB
 * deps are mocked — no real Prisma.
 *
 * REPLICA vs PRIMARY: `dbRead` and `dbWrite` are DISTINCT mocks (`mockRead` /
 * `mockWrite`) so a test can prove which client a read went through — notably that
 * the approve asset gate re-reads the PRIMARY (`mockWrite`/`tx`), not the replica
 * (`mockRead`), so it can't pass on stale-complete replica state under lag.
 */

type Client = {
  appListing: {
    findUnique: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
  };
  appListingScreenshot: {
    count: ReturnType<typeof vi.fn>;
    findMany: ReturnType<typeof vi.fn>;
  };
  image: { findMany: ReturnType<typeof vi.fn> };
  appBlock: { findFirst: ReturnType<typeof vi.fn> };
  appListingPublishRequest: {
    findUnique: ReturnType<typeof vi.fn>;
    count: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    updateMany: ReturnType<typeof vi.fn>;
  };
  // reject/withdraw close a reset-to-pending listing by writing a moderation event.
  // `findFirst` (Fix #1): the withdraw close reads the listing's latest mod event to
  // decide owner-unpublish vs delist (a mod-mandated reset withdraw becomes a delist).
  appListingModerationEvent: {
    create: ReturnType<typeof vi.fn>;
    findFirst: ReturnType<typeof vi.fn>;
  };
  // Merged model: submit REQUIRES an OAuth client (ownership + scope-ceiling checks).
  oauthClient: { findUnique: ReturnType<typeof vi.fn> };
};

// `persistListingAssetImage` dynamically imports `createImage` from the image
// service. Mock it so the scan-invariant test can assert HOW it is called (owner +
// no `skipIngestion`) without pulling the heavy image.service graph.
const { mockCreateImage } = vi.hoisted(() => ({
  mockCreateImage: vi.fn(async (..._a: unknown[]) => ({ id: 12345 })),
}));

const { mockRead, mockWrite, ids } = vi.hoisted(() => {
  const makeClient = () => ({
    $queryRaw: vi.fn(async (..._a: unknown[]): Promise<unknown> => []),
    $executeRaw: vi.fn(async (..._a: unknown[]): Promise<unknown> => 0),
    appListing: {
      findUnique: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
      create: vi.fn(async (args: { data: unknown }) => args.data),
      updateMany: vi.fn(async (..._a: unknown[]) => ({ count: 1 })),
      deleteMany: vi.fn(async (..._a: unknown[]) => ({ count: 1 })),
    },
    appListingScreenshot: {
      count: vi.fn(async (..._a: unknown[]) => 0),
      findMany: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
    },
    image: {
      findMany: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
    },
    appBlock: {
      findFirst: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
    },
    appListingPublishRequest: {
      findUnique: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
      count: vi.fn(async (..._a: unknown[]) => 0),
      create: vi.fn(async (args: { data: unknown }) => args.data),
      updateMany: vi.fn(async (..._a: unknown[]) => ({ count: 1 })),
    },
    appListingModerationEvent: {
      create: vi.fn(async (args: { data: unknown }) => args.data),
      findFirst: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
    },
    oauthClient: {
      findUnique: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
    },
  });
  const mockRead = makeClient();
  // The PRIMARY client also owns `$transaction`; the interactive tx runs the
  // callback with `mockWrite` itself as `tx` (so tx-scoped reads/writes hit the
  // primary mock, exactly like a real interactive transaction).
  const mockWrite = makeClient() as ReturnType<typeof makeClient> & {
    $transaction: ReturnType<typeof vi.fn>;
  };
  mockWrite.$transaction = vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(mockWrite));
  return { mockRead, mockWrite, ids: { n: 0 } };
});

const { mockNotify } = vi.hoisted(() => ({ mockNotify: vi.fn(async () => undefined) }));

// `persistListingAssetImage` measures the uploaded bytes by reading the object
// back out of the image store. Only the backend accessor is replaced — the probe
// itself, and the sharp decode inside it, run for real against real bytes.
const { mockS3Send } = vi.hoisted(() => ({ mockS3Send: vi.fn() }));

// The guard reads the blocklist table, which this file's db fake does not model.
vi.mock('~/server/services/blocklist.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  throwOnBlockedUserContent: vi.fn(async () => undefined),
}));

vi.mock('~/server/db/client', () => ({ dbRead: mockRead, dbWrite: mockWrite }));

// The post-commit history write is a seam: these suites pin what each go-live HANDS it;
// `app-listing-rating.test.ts` pins that it writes one event only when the value changed.
const { recordRatingChange } = vi.hoisted(() => ({
  recordRatingChange: vi.fn(async (..._a: unknown[]): Promise<void> => undefined),
}));
vi.mock('~/server/services/blocks/app-listing-rating', async (importOriginal) => ({
  ...(await importOriginal<typeof AppListingRating>()),
  recordListingRatingChangeAfterCommit: (...a: unknown[]) => recordRatingChange(...a),
}));
vi.mock('~/server/services/image.service', () => ({ createImage: mockCreateImage }));
vi.mock('~/server/utils/app-block-ids', () => ({
  newAppListingId: () => `apl_test_${++ids.n}`,
  newAppListingPublishRequestId: () => `alpr_test_${++ids.n}`,
  newAppListingModerationEventId: () => `alme_test_${++ids.n}`,
}));
// approve/reject emit an owner notification post-commit; assert it without pulling
// the notifications client graph.
vi.mock('~/server/services/blocks/app-listing-notify', () => ({
  notifyAppListingOwner: mockNotify,
}));
vi.mock('~/utils/s3-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof S3Utils>()),
  getImageUploadBackend: async () => ({
    s3: { send: mockS3Send },
    bucket: 'test-image-bucket',
    backend: 'backblaze' as const,
  }),
}));

const fixtureCache = new Map<string, Buffer>();
async function cachedFixture(key: string, make: () => Promise<Buffer>) {
  const hit = fixtureCache.get(key);
  if (hit) return hit;
  const made = await make();
  fixtureCache.set(key, made);
  return made;
}

/** Real, decodable image bytes — the whole point is that nothing here is declared. */
function flatPng(width: number, height: number) {
  return cachedFixture(`png:${width}x${height}`, () =>
    sharp({ create: { width, height, channels: 3, background: { r: 8, g: 8, b: 8 } } })
      .png()
      .toBuffer()
  );
}
function flatGif(width: number, height: number) {
  return cachedFixture(`gif:${width}x${height}`, () =>
    sharp({ create: { width, height, channels: 3, background: { r: 8, g: 8, b: 8 } } })
      .gif()
      .toBuffer()
  );
}

/** The entity tag a real store derives for these bytes — quoted, as on the wire. */
function etagOf(bytes: Buffer) {
  return `"${createHash('md5').update(bytes).digest('hex')}"`;
}

/**
 * Put `bytes` at the key the probe will read, answering its ranged GET.
 *
 * 🔴 The response carries an `ETag`, because the real one does. A fake that omits
 * it does not merely under-test the tag — it makes every assertion about the
 * persisted metadata hold for the WRONG reason (the absent-tag branch), so the
 * recorded-tag path would look covered while never running. `etag: null` is
 * available for the case that genuinely needs a backend that reports none.
 */
function storeObject(bytes: Buffer, opts: { totalSize?: number; etag?: string | null } = {}) {
  const totalSize = opts.totalSize ?? bytes.byteLength;
  mockS3Send.mockResolvedValue({
    Body: { transformToByteArray: async () => new Uint8Array(bytes) },
    ContentRange: `bytes 0-${bytes.byteLength - 1}/${totalSize}`,
    ETag: opts.etag === undefined ? etagOf(bytes) : opts.etag,
  });
}

const CALLER = 42;
const OTHER = 99;
const CLIENT_ID = 'oauth-client-1';
// Ceiling generous enough for the tests' requestedScopes (0 by default → subset of any).
const CEILING = 0xffffn;

function ownedClient(
  overrides: Partial<{ id: string; userId: number; allowedScopes: bigint }> = {}
) {
  return { id: CLIENT_ID, userId: CALLER, allowedScopes: CEILING, ...overrides };
}

const validInput: SubmitExternalListingInput = {
  slug: 'cool-app',
  name: 'Cool App',
  externalUrl: 'https://cool.example.com/app',
  contentRating: 'g',
  // Merged model: every external app links its own OAuth client. A zero requested-scope
  // mask + empty justifications is the minimal valid disclosure.
  connectClientId: CLIENT_ID,
  requestedScopes: 0n,
  scopeJustifications: {},
};

function resetClient(c: Client) {
  c.appListing.findUnique.mockReset().mockResolvedValue(null);
  c.appListing.create.mockReset().mockImplementation(async (a: { data: unknown }) => a.data);
  c.appListing.updateMany.mockReset().mockResolvedValue({ count: 1 });
  c.appListing.deleteMany.mockReset().mockResolvedValue({ count: 1 });
  c.appListingScreenshot.count.mockReset().mockResolvedValue(0);
  c.appListingScreenshot.findMany.mockReset().mockResolvedValue([]);
  c.image.findMany.mockReset().mockResolvedValue([]);
  c.appBlock.findFirst.mockReset().mockResolvedValue(null);
  c.appListingPublishRequest.findUnique.mockReset().mockResolvedValue(null);
  c.appListingPublishRequest.count.mockReset().mockResolvedValue(0);
  c.appListingPublishRequest.create
    .mockReset()
    .mockImplementation(async (a: { data: unknown }) => a.data);
  c.appListingPublishRequest.updateMany.mockReset().mockResolvedValue({ count: 1 });
  c.appListingModerationEvent.create
    .mockReset()
    .mockImplementation(async (a: { data: unknown }) => a.data);
  c.appListingModerationEvent.findFirst.mockReset().mockResolvedValue(null);
  c.oauthClient.findUnique.mockReset().mockResolvedValue(null);
}

beforeEach(() => {
  ids.n = 0;
  resetClient(mockRead as unknown as Client);
  resetClient(mockWrite as unknown as Client);
  // Merged model: submit loads the caller's OAuth client from the REPLICA. Default to
  // an owned client with a generous ceiling so the submit path proceeds; individual
  // tests override for the ownership/not-found cases.
  mockRead.oauthClient.findUnique.mockResolvedValue(ownedClient());
  mockWrite.$transaction
    .mockReset()
    .mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(mockWrite));
  mockCreateImage.mockReset().mockResolvedValue({ id: 12345 });
  mockNotify.mockReset().mockResolvedValue(undefined);
  mockS3Send.mockReset();
});

// ---------------------------------------------------------------------------
// submitExternalListing
// ---------------------------------------------------------------------------

describe('submitExternalListing', () => {
  it('happy path: creates a DRAFT offsite AppListing + a pending publish request', async () => {
    const res = await submitExternalListing({ input: validInput, userId: CALLER });

    expect(res.slug).toBe('cool-app');
    expect(res.listingId).toMatch(/^apl_test_/);
    expect(res.publishRequestId).toMatch(/^alpr_test_/);

    // Rows are created on the PRIMARY (inside the tx).
    const listingData = mockWrite.appListing.create.mock.calls[0][0].data as Record<
      string,
      unknown
    >;
    expect(listingData).toMatchObject({
      kind: 'offsite',
      status: 'draft',
      slug: 'cool-app',
      externalUrl: 'https://cool.example.com/app',
      // Merged model: the linked OAuth client + the (empty) disclosed scope set.
      connectClientId: CLIENT_ID,
      // SERVER-DERIVED from the client's allowedScopes (CEILING), not the input's
      // requestedScopes:0. The disclosed set is always the client's allowed set.
      // The int4 column holds it as a number.
      connectRequestedScopes: Number(CEILING),
      connectScopeJustifications: {},
      appBlockId: null,
      contentRating: 'g',
      userId: CALLER,
    });

    const reqData = mockWrite.appListingPublishRequest.create.mock.calls[0][0].data as Record<
      string,
      unknown
    >;
    expect(reqData).toMatchObject({
      kind: 'offsite',
      status: 'pending',
      slug: 'cool-app',
      appListingId: res.listingId,
      submittedByUserId: CALLER,
    });
    // Both writes happened inside the transaction on the primary.
    expect(mockWrite.$transaction).toHaveBeenCalledTimes(1);
  });

  it('externalUrl is OPTIONAL: an omitted homepage URL stores null (connect-only listing)', async () => {
    const { externalUrl, ...noUrl } = validInput;
    await submitExternalListing({ input: noUrl, userId: CALLER });
    const listingData = mockWrite.appListing.create.mock.calls[0][0].data as {
      externalUrl: string | null;
      connectClientId: string;
    };
    expect(listingData.externalUrl).toBeNull();
    expect(listingData.connectClientId).toBe(CLIENT_ID);
  });

  it('App Developer Terms not accepted: refused before any write', async () => {
    const terms = await import('~/server/services/blocks/app-developer-terms.service');
    vi.mocked(terms.assertAcceptedAppDeveloperTermsTrpc).mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Accept the App Developer Terms' })
    );
    await expect(
      submitExternalListing({ input: validInput, userId: CALLER })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
  });

  it('REQUIRES an OAuth client: a missing client → NOT_FOUND, no write', async () => {
    mockRead.oauthClient.findUnique.mockResolvedValue(null);
    await expect(
      submitExternalListing({ input: validInput, userId: CALLER })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
  });

  it('IDOR: the created rows always carry the AUTHENTICATED caller as owner/submitter', async () => {
    // Even if the input somehow carried a foreign userId-like field, the service
    // reads only `userId` (the authenticated caller) — there is no owner input.
    // The linked client must be owned by the acting caller (OTHER) to pass the gate.
    mockRead.oauthClient.findUnique.mockResolvedValue(ownedClient({ userId: OTHER }));
    await submitExternalListing({ input: validInput, userId: OTHER });
    const listingData = mockWrite.appListing.create.mock.calls[0][0].data as { userId: number };
    const reqData = mockWrite.appListingPublishRequest.create.mock.calls[0][0].data as {
      submittedByUserId: number;
    };
    expect(listingData.userId).toBe(OTHER);
    expect(reqData.submittedByUserId).toBe(OTHER);
  });

  it('slug already taken (existing AppListing pre-check on the replica) → friendly BAD_REQUEST, no write', async () => {
    mockRead.appListing.findUnique.mockResolvedValue({ id: 'apl_existing' });
    await expect(
      submitExternalListing({ input: validInput, userId: CALLER })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('already taken'),
    });
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
  });

  it('slug taken via the P2002 create RACE → same friendly error', async () => {
    // Pre-checks pass (null), but the unique constraint fires inside the tx.
    mockWrite.$transaction.mockRejectedValue({ code: 'P2002' });
    await expect(
      submitExternalListing({ input: validInput, userId: CALLER })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('already taken'),
    });
  });

  it('a non-P2002 tx error is NOT masked as a slug collision', async () => {
    mockWrite.$transaction.mockRejectedValue(new Error('db down'));
    await expect(submitExternalListing({ input: validInput, userId: CALLER })).rejects.toThrow(
      'db down'
    );
  });

  it('cross-kind: a slug equal to an existing AppBlock.block_id (replica pre-check) is rejected', async () => {
    mockRead.appBlock.findFirst.mockResolvedValue({ id: 'block_x' });
    await expect(
      submitExternalListing({ input: validInput, userId: CALLER })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('already taken'),
    });
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
  });

  it('cross-kind: block_id collision missed by the replica pre-check is caught by the PRIMARY re-check inside the tx (no draft created)', async () => {
    // Replica pre-check (mockRead) is lag-stale → null; the PRIMARY re-read inside
    // the tx (mockWrite) sees the block → same friendly error, and the draft
    // AppListing is never created.
    mockRead.appBlock.findFirst.mockResolvedValue(null);
    mockWrite.appBlock.findFirst.mockResolvedValue({ id: 'block_lagged' });
    await expect(
      submitExternalListing({ input: validInput, userId: CALLER })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('already taken'),
    });
    // The tx opened (primary re-check runs inside it) but no rows were created.
    expect(mockWrite.$transaction).toHaveBeenCalledTimes(1);
    expect(mockWrite.appListing.create).not.toHaveBeenCalled();
    expect(mockWrite.appListingPublishRequest.create).not.toHaveBeenCalled();
  });

  it('per-user pending cap: AT the cap → TOO_MANY_REQUESTS, no write', async () => {
    mockRead.appListingPublishRequest.count.mockResolvedValue(MAX_PENDING_OFFSITE_SUBMISSIONS);
    const refused = await submitExternalListing({ input: validInput, userId: CALLER }).catch(
      (e: unknown) => e
    );
    expect(refused).toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      message: expect.stringContaining('pending'),
    });
    // A standing product allowance: its counts, and no window or reset time.
    expect(rateLimitMetaOf(refused)).toEqual({
      retryAfterSeconds: 3600,
      retryAt: expect.any(String),
      id: 'apps.offsite-pending',
      kind: 'product',
      limit: 10,
      used: 10,
      remaining: 0,
    });
    // The count is scoped to the caller's pending offsite requests (on the replica).
    expect(mockRead.appListingPublishRequest.count).toHaveBeenCalledWith({
      where: { submittedByUserId: CALLER, kind: 'offsite', status: 'pending' },
    });
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
  });

  it('per-user pending cap: UNDER the cap → allowed (draft created)', async () => {
    mockRead.appListingPublishRequest.count.mockResolvedValue(MAX_PENDING_OFFSITE_SUBMISSIONS - 1);
    const res = await submitExternalListing({ input: validInput, userId: CALLER });
    expect(res.slug).toBe('cool-app');
    expect(mockWrite.$transaction).toHaveBeenCalledTimes(1);
  });

  it('re-asserts contentRating against the offsite enum (an out-of-set value is rejected before any write)', async () => {
    await expect(
      submitExternalListing({
        input: { ...validInput, contentRating: 'xxx' as never },
        userId: CALLER,
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('content rating'),
    });
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
  });

  it('re-validates externalUrl (a non-https URL is rejected before any write)', async () => {
    await expect(
      submitExternalListing({
        input: { ...validInput, externalUrl: 'http://insecure.example.com' },
        userId: CALLER,
      })
    ).rejects.toBeInstanceOf(TRPCError);
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
  });

  it('rejects an unknown category (service re-checks the taxonomy)', async () => {
    await expect(
      submitExternalListing({
        input: { ...validInput, category: 'bogus' as never },
        userId: CALLER,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining('category') });
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
  });

  it('rejects a submission declaring an on-platform surface (defense-in-depth)', async () => {
    await expect(
      submitExternalListing({
        input: { ...validInput, iframe: { src: 'https://x.civit.ai' } } as never,
        userId: CALLER,
      })
    ).rejects.toBeInstanceOf(TRPCError);
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// withdrawExternalRequest
// ---------------------------------------------------------------------------

describe('withdrawExternalRequest', () => {
  it('own pending → withdrawn + the first-time DRAFT listing is deleted (slug released), in one tx', async () => {
    // Classify read is on the replica; the guarded flip + close are on the primary (tx).
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
      id: 'alpr_1',
      status: 'pending',
      submittedByUserId: CALLER,
      appListingId: 'apl_1',
    });
    // The in-tx close reads the listing status → a first-time DRAFT is deleted.
    mockWrite.appListing.findUnique.mockResolvedValue({ status: 'draft', slug: 'cool-app' });
    await withdrawExternalRequest({ publishRequestId: 'alpr_1', userId: CALLER });

    expect(mockWrite.$transaction).toHaveBeenCalledTimes(1);
    expect(mockWrite.appListingPublishRequest.updateMany).toHaveBeenCalledWith({
      where: { id: 'alpr_1', status: 'pending' },
      data: { status: 'withdrawn' },
    });
    // Draft deletion is status-guarded (never removes an approved listing).
    expect(mockWrite.appListing.deleteMany).toHaveBeenCalledWith({
      where: { id: 'apl_1', status: 'draft' },
    });
    // A draft close writes NO moderation event.
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
  });

  it('🔴 Fix #1: a formerly-live PENDING (reset) withdraw → REMOVED + a DELIST event (owner canNOT republish)', async () => {
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
      id: 'alpr_1',
      status: 'pending',
      submittedByUserId: CALLER,
      appListingId: 'apl_1',
    });
    // The in-tx close reads status → `pending` = a reset-to-pending, formerly-live listing.
    // A formerly-live pending listing is ALWAYS mod-mandated → the close writes `delist`
    // UNCONDITIONALLY (no most-recent-event probe).
    mockWrite.appListing.findUnique.mockResolvedValue({ status: 'pending', slug: 'cool-app' });
    await withdrawExternalRequest({ publishRequestId: 'alpr_1', userId: CALLER });

    // NOT deleted — transitioned to `removed`.
    expect(mockWrite.appListing.deleteMany).not.toHaveBeenCalled();
    expect(mockWrite.appListing.updateMany).toHaveBeenCalledWith({
      where: { id: 'apl_1', status: 'pending' },
      data: { status: 'removed' },
    });
    // 🔴 A `delist` event (NOT owner-unpublish): the last event is now a takedown, so
    // `republishOwnListing`'s guard FORBIDS the owner — a mod must relist.
    expect(mockWrite.appListingModerationEvent.create).toHaveBeenCalledTimes(1);
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data).toMatchObject({
      action: 'delist',
      actorUserId: CALLER,
      before: { status: 'pending' },
      after: { status: 'removed' },
    });
  });

  it('🔴 REPORTS WHICH CLOSE HAPPENED, so the UI can stop calling both "Submission withdrawn."', async () => {
    // The two outcomes are not equally reversible. `'deleted'` throws away a draft;
    // `'removed'` leaves a formerly-live listing delisted behind a `delist` event, which
    // `republishOwnListing`'s guard reads as a moderator takedown — the owner cannot put
    // it back and a moderator must relist. Announcing both with one sentence left an owner
    // looking at a "removed by a moderator" state they had caused themselves, with nothing
    // having warned them. Asserted as a PAIR so a mutant returning one constant fails.
    async function withdrawWithListingStatus(status: string) {
      vi.clearAllMocks();
      mockWrite.$transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) =>
        cb(mockWrite)
      );
      mockWrite.appListingPublishRequest.updateMany.mockResolvedValue({ count: 1 });
      mockWrite.appListing.updateMany.mockResolvedValue({ count: 1 });
      mockWrite.appListing.deleteMany.mockResolvedValue({ count: 1 });
      mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
        id: 'alpr_1',
        status: 'pending',
        submittedByUserId: CALLER,
        appListingId: 'apl_1',
      });
      mockWrite.appListing.findUnique.mockResolvedValue({ status, slug: 'cool-app' });
      return withdrawExternalRequest({ publishRequestId: 'alpr_1', userId: CALLER });
    }

    expect(await withdrawWithListingStatus('pending')).toEqual({ outcome: 'removed' });
    expect(await withdrawWithListingStatus('draft')).toEqual({ outcome: 'deleted' });
  });

  it('🔴 Fix #1 regression: an intervening report-resolve event does NOT downgrade the close to owner-unpublish (still DELIST)', async () => {
    // The exploit closed: mod resets (report-driven) → mod resolves the triggering
    // report → the listing's NEWEST moderation event is now `report-resolve`, NOT
    // `reset-to-pending`. A most-recent-event probe would have fallen through to
    // `owner-unpublish` here (letting the owner republish the pre-reset content). The
    // DETERMINISTIC rule ignores event history: a formerly-live `pending` listing is
    // ALWAYS mod-mandated → the withdraw close STILL writes `delist`.
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
      id: 'alpr_1',
      status: 'pending',
      submittedByUserId: CALLER,
      appListingId: 'apl_1',
    });
    mockWrite.appListing.findUnique.mockResolvedValue({ status: 'pending', slug: 'cool-app' });
    // Even with the newest event being a report closure (would defeat a probe):
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValue({ action: 'report-resolve' });
    await withdrawExternalRequest({ publishRequestId: 'alpr_1', userId: CALLER });

    expect(mockWrite.appListingModerationEvent.create).toHaveBeenCalledTimes(1);
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data).toMatchObject({
      action: 'delist',
      actorUserId: CALLER,
      before: { status: 'pending' },
      after: { status: 'removed' },
    });
  });

  it('NOT_OWNED when the request belongs to another user (no write)', async () => {
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
      id: 'alpr_1',
      status: 'pending',
      submittedByUserId: OTHER,
      appListingId: 'apl_1',
    });
    await expect(
      withdrawExternalRequest({ publishRequestId: 'alpr_1', userId: CALLER })
    ).rejects.toMatchObject({ code: 'NOT_OWNED' });
    expect(mockWrite.appListingPublishRequest.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appListing.deleteMany).not.toHaveBeenCalled();
  });

  it('NOT_FOUND when the request does not exist', async () => {
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue(null);
    await expect(
      withdrawExternalRequest({ publishRequestId: 'nope', userId: CALLER })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('NOT_PENDING when the request is already approved (no write)', async () => {
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
      id: 'alpr_1',
      status: 'approved',
      submittedByUserId: CALLER,
      appListingId: 'apl_1',
    });
    await expect(
      withdrawExternalRequest({ publishRequestId: 'alpr_1', userId: CALLER })
    ).rejects.toMatchObject({ code: 'NOT_PENDING' });
    expect(mockWrite.appListingPublishRequest.updateMany).not.toHaveBeenCalled();
  });

  it('idempotent: an already-withdrawn request is a no-op success (no delete)', async () => {
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
      id: 'alpr_1',
      status: 'withdrawn',
      submittedByUserId: CALLER,
      appListingId: 'apl_1',
    });
    // 🔴 `'none'` rather than the outcome of whoever DID close it: this call did
    // nothing, and the UI must not narrate someone else's close as its own.
    await expect(
      withdrawExternalRequest({ publishRequestId: 'alpr_1', userId: CALLER })
    ).resolves.toEqual({ outcome: 'none' });
    expect(mockWrite.appListingPublishRequest.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appListing.deleteMany).not.toHaveBeenCalled();
  });

  it('TOCTOU: guarded write matches 0 rows, PRIMARY re-read shows withdrawn → idempotent success', async () => {
    // Classify (replica) = pending; the guarded flip (primary) matches 0; the
    // re-read is done on the PRIMARY (mockWrite) and shows withdrawn.
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
      id: 'alpr_1',
      status: 'pending',
      submittedByUserId: CALLER,
      appListingId: 'apl_1',
    });
    mockWrite.appListingPublishRequest.updateMany.mockResolvedValue({ count: 0 });
    mockWrite.appListingPublishRequest.findUnique.mockResolvedValue({ status: 'withdrawn' });

    // Lost the race → `'none'`: the concurrent withdraw owns both the close and the
    // description of it.
    await expect(
      withdrawExternalRequest({ publishRequestId: 'alpr_1', userId: CALLER })
    ).resolves.toEqual({ outcome: 'none' });
    // We did not perform the withdraw → we do NOT re-delete the draft.
    expect(mockWrite.appListing.deleteMany).not.toHaveBeenCalled();
  });

  it('TOCTOU: guarded write matches 0 rows, PRIMARY re-read shows approved → NOT_PENDING', async () => {
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
      id: 'alpr_1',
      status: 'pending',
      submittedByUserId: CALLER,
      appListingId: 'apl_1',
    });
    mockWrite.appListingPublishRequest.updateMany.mockResolvedValue({ count: 0 });
    mockWrite.appListingPublishRequest.findUnique.mockResolvedValue({ status: 'approved' });

    await expect(
      withdrawExternalRequest({ publishRequestId: 'alpr_1', userId: CALLER })
    ).rejects.toMatchObject({ code: 'NOT_PENDING' });
    expect(mockWrite.appListing.deleteMany).not.toHaveBeenCalled();
  });

  it('the thrown error is an OffsiteRequestError with a typed code', async () => {
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
      id: 'alpr_1',
      status: 'pending',
      submittedByUserId: OTHER,
      appListingId: 'apl_1',
    });
    await expect(
      withdrawExternalRequest({ publishRequestId: 'alpr_1', userId: CALLER })
    ).rejects.toBeInstanceOf(OffsiteRequestError);
  });
});

// ---------------------------------------------------------------------------
// approveExternalRequest
// ---------------------------------------------------------------------------

const MOD = 7; // reviewer

/**
 * Stage a pending offsite request + a draft listing with the given asset state.
 * Sets the state on BOTH the replica (mockRead — the pre-tx fail-fast reads) and
 * the primary (mockWrite — the authoritative in-tx gate reads) so a normal
 * (non-lagged) scenario passes both. A replica-vs-primary DIVERGENCE test overrides
 * one client afterwards.
 */
function stageApproveScenario(listing: {
  iconId?: number | null;
  coverId?: number | null;
  screenshotCount?: number;
  externalUrl?: string | null;
  status?: string;
  submittedByUserId?: number;
  /** Off-site sub-kind discriminator — non-null routes the CTA to the connect arm. */
  connectClientId?: string | null;
}) {
  mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
    id: 'alpr_1',
    status: 'pending',
    kind: 'offsite',
    slug: 'cool-app',
    appListingId: 'apl_1',
    submittedByUserId: listing.submittedByUserId ?? CALLER,
  });
  const listingRow = {
    id: 'apl_1',
    status: listing.status ?? 'draft',
    externalUrl:
      listing.externalUrl === undefined ? 'https://cool.example.com/app' : listing.externalUrl,
    iconId: listing.iconId === undefined ? 1 : listing.iconId,
    coverId: listing.coverId === undefined ? 2 : listing.coverId,
    // Owner fields the approve path reads for the post-commit owner notification.
    userId: listing.submittedByUserId ?? CALLER,
    name: 'Cool App',
    slug: 'cool-app',
    revisionOfId: null,
    // What the author declared; the approve replaces it with the derived rating.
    contentRating: 'pg',
    // 🔴 `kind` is REQUIRED in this fixture, not decoration. The go-live actionability
    // gate is off-site-only, so a row without a `kind` makes that gate a silent no-op
    // and every approve test would pass with the guard deleted. Off-site is what this
    // suite exercises.
    kind: 'offsite',
    connectClientId: listing.connectClientId ?? null,
  };
  const count = listing.screenshotCount === undefined ? 1 : listing.screenshotCount;
  const screenshotRows = Array.from({ length: count }, (_, i) => ({ imageId: 1000 + i }));
  mockRead.appListing.findUnique.mockResolvedValue(listingRow);
  mockRead.appListingScreenshot.count.mockResolvedValue(count);
  mockRead.appListingScreenshot.findMany.mockResolvedValue(screenshotRows);
  mockWrite.appListing.findUnique.mockResolvedValue(listingRow);
  mockWrite.appListingScreenshot.count.mockResolvedValue(count);
  mockWrite.appListingScreenshot.findMany.mockResolvedValue(screenshotRows);
  // Item 1: the go-live scan-clean gate re-reads each attached asset's `ingestion`.
  // Stage every queried image id as `Scanned` on BOTH clients so a normal scenario
  // passes; a scan-gate test overrides one client to inject a pending/blocked asset.
  const scanned = async (args: { where: { id: { in: number[] } } }) =>
    (args?.where?.id?.in ?? []).map((id) => ({ id, ingestion: 'Scanned' }));
  mockRead.image.findMany.mockImplementation(scanned as never);
  mockWrite.image.findMany.mockImplementation(scanned as never);
}

describe('approveExternalRequest — go-live ACTIONABILITY gate', () => {
  /**
   * 🔴 The gate that was MISSING when three connect listings were approved onto a
   * dead CTA (07-24 → 07-28). An off-site listing may not be flipped live while the
   * store would render it a primary button with nothing to click.
   */
  it('REFUSES approve when the off-site listing has NO destination — no flip at all', async () => {
    stageApproveScenario({ externalUrl: null });
    await expect(
      approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('needs a working link before it can go live'),
    });
    // Fails CLOSED: neither the request nor the listing is flipped.
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appListingPublishRequest.updateMany).not.toHaveBeenCalled();
  });

  it('the pre-tx fail-fast rejects BEFORE any transaction is opened', async () => {
    // 🔴 The observable that distinguishes the (4c) REPLICA fail-fast from the (5)
    // in-tx authoritative re-assert: with only the in-tx gate the transaction still
    // opens and rolls back, so `rejects` alone cannot tell the two apart and the
    // pre-tx guard would be untested. `$transaction` never being called is the only
    // signal that proves this specific guard ran.
    stageApproveScenario({ externalUrl: null });
    await expect(
      approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
  });

  it('REFUSES approve when the destination is not https (http:// is not a destination)', async () => {
    stageApproveScenario({ externalUrl: 'http://insecure.example.com/app' });
    await expect(
      approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
  });

  it('🔴 REFUSES a CONNECT listing whose CTA would be the dead stub', async () => {
    // A linked OAuth client with no reachable address — non-actionable under both
    // the current view-model and #3585's, so this pin is stable across that merge.
    stageApproveScenario({ externalUrl: null, connectClientId: 'client-123' });
    await expect(
      approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
  });

  it('the gate is AUTHORITATIVE on the primary: replica has a URL, primary does not → BLOCKED', async () => {
    // TOCTOU — `externalUrl` is owner-editable in place while the request sits
    // pending, so the replica fail-fast can pass on a stale row. The in-tx re-read
    // must catch it and roll the whole tx back before anything is approved.
    stageApproveScenario({ iconId: 1, coverId: 2, screenshotCount: 1 });
    mockWrite.appListing.findUnique.mockResolvedValue({
      id: 'apl_1',
      status: 'draft',
      externalUrl: null, // primary: the owner cleared it after the replica read
      connectClientId: null,
      iconId: 1,
      coverId: 2,
      kind: 'offsite',
      slug: 'cool-app',
    });
    await expect(
      approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('needs a working link before it can go live'),
    });
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
  });
});

describe('approveExternalRequest', () => {
  it('happy path: pending + assets-complete → listing draft→approved + request approved w/ reviewedBy*/approvalNotes', async () => {
    stageApproveScenario({ iconId: 1, coverId: 2, screenshotCount: 1 });
    const res = await approveExternalRequest({
      publishRequestId: 'alpr_1',
      reviewerUserId: MOD,
      approvalNotes: 'looks good',
    });
    expect(res).toEqual({ publishRequestId: 'alpr_1', listingId: 'apl_1', slug: 'cool-app' });

    // Request flip (status-guarded) is the FIRST updateMany call on the primary.
    const reqCall = mockWrite.appListingPublishRequest.updateMany.mock.calls[0][0] as {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    };
    expect(reqCall.where).toEqual({ id: 'alpr_1', status: 'pending' });
    expect(reqCall.data).toMatchObject({
      status: 'approved',
      reviewedByUserId: MOD,
      approvalNotes: 'looks good',
    });
    expect(reqCall.data.reviewedAt).toBeInstanceOf(Date);

    // Listing flip (status-guarded so an approved listing is never re-flipped). The
    // guard now accepts draft OR pending (the W13 reset-to-pending reopen path). The
    // derived content rating is stamped alongside the status; with no asset levels
    // staged the derive fails safe to 'g'.
    expect(mockWrite.appListing.updateMany).toHaveBeenCalledWith({
      where: { id: 'apl_1', status: { in: ['draft', 'pending'] } },
      data: { status: 'approved', contentRating: 'g' },
    });
    expect(mockWrite.$transaction).toHaveBeenCalledTimes(1);

    // Post-commit: the OWNER is notified their app went live.
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'app-listing-approved',
        userId: CALLER,
        // The approved request (its reviewer is the byline) and the note; never the reviewer id.
        attribution: { kind: 'moderator', requestId: 'alpr_1' },
        details: expect.objectContaining({
          slug: 'cool-app',
          listingId: 'apl_1',
          approvalNote: 'looks good',
        }),
      })
    );
  });

  it('W13 REOPEN round-trip: a reset-to-pending listing (status pending) re-approves via the widened {draft,pending} guard', async () => {
    // After resetListingToPending the listing is `pending` with a fresh pending
    // request. Re-approving must succeed — proving the widened guard accepts pending.
    stageApproveScenario({ iconId: 1, coverId: 2, screenshotCount: 1, status: 'pending' });
    const res = await approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD });
    expect(res).toEqual({ publishRequestId: 'alpr_1', listingId: 'apl_1', slug: 'cool-app' });
    // The listing flip fired with the widened guard (pending row matched → approved).
    expect(mockWrite.appListing.updateMany).toHaveBeenCalledWith({
      where: { id: 'apl_1', status: { in: ['draft', 'pending'] } },
      data: { status: 'approved', contentRating: 'g' },
    });
    // Owner re-notified their app is live again.
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'app-listing-approved', userId: CALLER })
    );
  });

  it('🟡 Fix #2: supersede is scoped by appListingId (NOT slug) so a concurrent REVISION survives an approve-of-reset', async () => {
    // Approving a reset request for the PARENT listing (apl_1) must not sweep the
    // owner's in-flight REVISION request — a revision denormalizes the PARENT slug but
    // targets a DISTINCT shadow (a different appListingId). Scoping the supersede by
    // appListingId leaves the revision (different id) pending.
    stageApproveScenario({ iconId: 1, coverId: 2, screenshotCount: 1, status: 'pending' });
    await approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD });

    // updateMany call[0] = the guarded request flip; call[1] = the supersede.
    const supersede = mockWrite.appListingPublishRequest.updateMany.mock.calls[1][0] as {
      where: Record<string, unknown>;
    };
    expect(supersede.where).toMatchObject({
      appListingId: 'apl_1',
      status: 'pending',
      kind: 'offsite',
      NOT: { id: 'alpr_1' },
    });
    // 🔴 It must NOT scope by slug (which would sweep the same-slug revision request).
    expect(supersede.where).not.toHaveProperty('slug');
  });

  it('the AUTHORITATIVE asset gate reads the PRIMARY (tx), not the replica', async () => {
    stageApproveScenario({ iconId: 1, coverId: 2, screenshotCount: 1 });
    await approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD });
    // The gate's icon/cover read + the imageId-bearing screenshot count both go
    // through the PRIMARY client (`tx` === mockWrite) inside the transaction.
    expect(mockWrite.appListing.findUnique).toHaveBeenCalledWith({
      where: { id: 'apl_1' },
      // `connectClientId` was added to the in-tx re-read so the URL gate can be
      // skipped for a connect listing (PR3); external-link listings still validate.
      // The reviewed scope disclosure + client ceiling are ALSO re-read on the primary
      // so the sensitive-must-justify + subset-of-ceiling gates are authoritative
      // (race-safe) rather than pre-tx-replica-only.
      select: {
        externalUrl: true,
        iconId: true,
        coverId: true,
        connectClientId: true,
        connectRequestedScopes: true,
        connectScopeJustifications: true,
        connectClient: { select: { allowedScopes: true } },
        // `kind` + `slug` feed the AUTHORITATIVE go-live actionability gate, which is
        // off-site-only and names the listing in its moderator-facing error.
        kind: true,
        slug: true,
        // The two ON-SITE approve inputs, read on the PRIMARY with everything else so
        // they are row-consistent with the flip: the app's DECLARED rating (the
        // raise-only floor) and the backing block to un-suspend.
        contentRating: true,
        appBlockId: true,
      },
    });
    // The screenshot imageIds (for the floor count + the scan gate) are read from
    // the PRIMARY via findMany inside the tx, filtered to imageId != null.
    expect(mockWrite.appListingScreenshot.findMany).toHaveBeenCalledWith({
      where: { appListingId: 'apl_1', imageId: { not: null } },
      select: { imageId: true },
    });
  });

  it('REPLICA-LAG: replica reports COMPLETE but the PRIMARY is INCOMPLETE → approve BLOCKED (no flip)', async () => {
    // The pre-tx fail-fast reads the (lag-stale) replica, which still shows a cover
    // — so it passes. The AUTHORITATIVE in-tx gate reads the primary, where a
    // concurrent owner edit removed the cover → the gate must FAIL and roll back.
    stageApproveScenario({ iconId: 1, coverId: 2, screenshotCount: 1 });
    mockWrite.appListing.findUnique.mockResolvedValue({
      id: 'apl_1',
      status: 'draft',
      externalUrl: 'https://cool.example.com/app',
      iconId: 1,
      coverId: null, // primary: cover was concurrently removed
    });
    await expect(
      approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('missing: cover'),
    });
    // We DID open the tx (the authoritative gate runs inside it) but bailed BEFORE
    // any flip — neither the request nor the listing status changed.
    expect(mockWrite.$transaction).toHaveBeenCalledTimes(1);
    expect(mockWrite.appListingPublishRequest.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
  });

  it('FLIPPED (partial-media): PRIMARY screenshot count 0 with icon+cover still APPROVES (screenshots optional)', async () => {
    // The floor gate ignores the screenshot count entirely, so a primary count of 0
    // (icon+cover present) is no longer a block — the approve proceeds and flips.
    stageApproveScenario({ iconId: 1, coverId: 2, screenshotCount: 1 });
    mockWrite.appListingScreenshot.findMany.mockResolvedValue([]); // primary: no real screenshot
    await expect(
      approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD })
    ).resolves.toMatchObject({ listingId: 'apl_1' });
    expect(mockWrite.$transaction).toHaveBeenCalled();
  });

  // Item 1 — the go-live SCAN-CLEAN gate. A listing may be SUBMITTED with a still-
  // scanning image, but it can never be APPROVED until every asset is `Scanned`
  // (none pending, none `Blocked`). Two catch sites: the pre-tx replica fail-fast
  // AND the authoritative in-tx primary re-read (TOCTOU).
  const injectIngestion = (ingestionById: Record<number, string>) => {
    const impl = async (args: { where: { id: { in: number[] } } }) =>
      (args?.where?.id?.in ?? []).map((id) => ({
        id,
        ingestion: ingestionById[id] ?? 'Scanned',
      }));
    return impl as never;
  };

  it('SCAN GATE (pre-tx fail-fast): icon still Pending on the replica → BAD_REQUEST, tx never opened', async () => {
    stageApproveScenario({ iconId: 1, coverId: 2, screenshotCount: 1 });
    // Replica shows the icon still scanning → the pre-tx gate rejects before the tx.
    mockRead.image.findMany.mockImplementation(injectIngestion({ 1: 'Pending' }));
    await expect(
      approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('still scanning: icon'),
    });
    // Fail-fast BEFORE the transaction — nothing mutated.
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
    expect(mockWrite.appListingPublishRequest.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
  });

  it('SCAN GATE (in-tx TOCTOU): replica reads Scanned but the PRIMARY reads Pending → BAD_REQUEST, no flip', async () => {
    stageApproveScenario({ iconId: 1, coverId: 2, screenshotCount: 1 });
    // Replica: all Scanned (pre-tx passes). Primary: the icon flipped to Pending
    // between the two reads → the authoritative in-tx gate must catch it and roll back.
    mockWrite.image.findMany.mockImplementation(injectIngestion({ 1: 'Pending' }));
    await expect(
      approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('still scanning: icon'),
    });
    // We DID open the tx (the authoritative gate runs inside it) but bailed BEFORE any flip.
    expect(mockWrite.$transaction).toHaveBeenCalledTimes(1);
    expect(mockWrite.appListingPublishRequest.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
  });

  it('SCAN GATE: a BLOCKED asset → BAD_REQUEST naming it, no mutation', async () => {
    stageApproveScenario({ iconId: 1, coverId: 2, screenshotCount: 1 });
    // The screenshot (imageId 1000) came back Blocked from scanning.
    mockRead.image.findMany.mockImplementation(injectIngestion({ 1000: 'Blocked' }));
    await expect(
      approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('blocked: screenshot'),
    });
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
  });

  it('supersedes any SIBLING pending request for the SAME LISTING (appListingId-scoped, Fix #2)', async () => {
    stageApproveScenario({ iconId: 1, coverId: 2, screenshotCount: 1 });
    await approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD });
    // The 2nd request updateMany is the supersede: same LISTING (appListingId), pending,
    // NOT this row. Scoped by appListingId (not slug) so a same-slug REVISION request
    // (different appListingId / shadow) is left pending — see the dedicated Fix #2 test.
    const supersede = mockWrite.appListingPublishRequest.updateMany.mock.calls[1][0] as {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    };
    expect(supersede.where).toMatchObject({
      appListingId: 'apl_1',
      status: 'pending',
      kind: 'offsite',
      NOT: { id: 'alpr_1' },
    });
    expect(supersede.where).not.toHaveProperty('slug');
    expect(supersede.data).toEqual({ status: 'withdrawn' });
  });

  it('BELOW FLOOR by assertListingMeetsFloor — missing ICON → BAD_REQUEST, no mutation', async () => {
    stageApproveScenario({ iconId: null, coverId: 2, screenshotCount: 1 });
    await expect(
      approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('missing: icon'),
    });
    // Missing on the replica too → fail-fast before the tx even opens.
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
  });

  it('BELOW FLOOR by assertListingMeetsFloor — missing COVER → BAD_REQUEST, no mutation', async () => {
    stageApproveScenario({ iconId: 1, coverId: null, screenshotCount: 1 });
    await expect(
      approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('missing: cover'),
    });
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
  });

  it('FLIPPED (partial-media): missing SCREENSHOT is now OPTIONAL — icon+cover, 0 screenshots APPROVES', async () => {
    // Was previously BLOCKED by the full-completeness gate; the floor gate
    // (icon+cover) lets a screenshot-less listing publish. This is the whole point.
    stageApproveScenario({ iconId: 1, coverId: 2, screenshotCount: 0 });
    await expect(
      approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD })
    ).resolves.toMatchObject({ listingId: 'apl_1' });
    // The approve proceeded into the transaction (the flip happened).
    expect(mockWrite.$transaction).toHaveBeenCalled();
  });

  it('all assets present → the gate PASSES (approve proceeds); the count query excludes imageId-null rows', async () => {
    stageApproveScenario({ iconId: 9, coverId: 8, screenshotCount: 3 });
    await expect(
      approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD })
    ).resolves.toMatchObject({ listingId: 'apl_1' });
    // A screenshot whose Image was deleted (imageId null) is excluded by the count
    // query — assert we filter on imageId != null on the primary.
    // The screenshot imageIds (for the floor count + the scan gate) are read from
    // the PRIMARY via findMany inside the tx, filtered to imageId != null.
    expect(mockWrite.appListingScreenshot.findMany).toHaveBeenCalledWith({
      where: { appListingId: 'apl_1', imageId: { not: null } },
      select: { imageId: true },
    });
  });

  it('rejects a NON-PENDING request (already approved) → NOT_PENDING, no listing load', async () => {
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
      id: 'alpr_1',
      status: 'approved',
      kind: 'offsite',
      slug: 'cool-app',
      appListingId: 'apl_1',
    });
    await expect(
      approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD })
    ).rejects.toMatchObject({ code: 'NOT_PENDING' });
    expect(mockRead.appListing.findUnique).not.toHaveBeenCalled();
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
  });

  it('NOT_FOUND when the request does not exist', async () => {
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue(null);
    await expect(
      approveExternalRequest({ publishRequestId: 'nope', reviewerUserId: MOD })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('re-validates the STORED externalUrl — a non-https stored value BLOCKS approve', async () => {
    stageApproveScenario({
      iconId: 1,
      coverId: 2,
      screenshotCount: 1,
      externalUrl: 'http://insecure.example.com',
    });
    await expect(
      approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('externalUrl'),
    });
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
  });

  it('TOCTOU: the guarded request flip matches 0 rows (concurrent withdraw) → NOT_PENDING, listing NOT flipped', async () => {
    recordRatingChange.mockClear();
    stageApproveScenario({ iconId: 1, coverId: 2, screenshotCount: 1 });
    // Inside the tx, the request updateMany loses the race → count 0.
    mockWrite.appListingPublishRequest.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD })
    ).rejects.toMatchObject({ code: 'NOT_PENDING' });
    // The tx opened + the request flip ran, but we bailed BEFORE the listing flip.
    expect(mockWrite.$transaction).toHaveBeenCalledTimes(1);
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
    expect(recordRatingChange).not.toHaveBeenCalled();
  });

  it('mod SELF-APPROVE is ALLOWED (v1): reviewer == submitter succeeds (no self-approve block)', async () => {
    // The request was submitted by the SAME mod who now approves it. The service
    // does not compare reviewer to submitter, so this is allowed by design.
    stageApproveScenario({ iconId: 1, coverId: 2, screenshotCount: 1, submittedByUserId: MOD });
    await expect(
      approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD })
    ).resolves.toMatchObject({ publishRequestId: 'alpr_1', listingId: 'apl_1' });
  });

  // -------------------------------------------------------------------------
  // Content-rating derive + mod override (floored). The author is never blocked on
  // the scanner's rating; the authoritative rating is DERIVED from the assets' max
  // detected nsfwLevel at approve, with an optional mod override that is FLOORED at
  // the derived value (never publishes mature assets under a too-low rating).
  // -------------------------------------------------------------------------

  /** Stage the PRIMARY (tx) asset-level reads used by resolveApprovalContentRating. */
  function stagePrimaryAssetLevels(levels: { id: number; nsfwLevel: number }[]) {
    // The screenshot ids the derive gathers (icon/cover come from the listing row).
    mockWrite.appListingScreenshot.findMany.mockResolvedValue(
      levels.filter((l) => l.id >= 10).map((l) => ({ imageId: l.id }))
    );
    // Rows carry `id` + `ingestion` (for the in-tx scan-clean gate) alongside
    // `nsfwLevel` (for the rating derive) — both go through this same image.findMany.
    mockWrite.image.findMany.mockResolvedValue(
      levels.map((l) => ({ id: l.id, nsfwLevel: l.nsfwLevel, ingestion: 'Scanned' }))
    );
  }

  function ratingStampedOnFlip(): unknown {
    // The status flip is the updateMany that stamps `contentRating` (the widened
    // reopen guard is `where.status = { in: ['draft','pending'] }`, no longer a
    // plain 'draft' string — match on the data shape instead).
    const flip = mockWrite.appListing.updateMany.mock.calls.find(
      (c) => (c[0] as { data?: { contentRating?: unknown } }).data?.contentRating !== undefined
    );
    return (flip?.[0] as { data: { contentRating?: unknown } }).data.contentRating;
  }

  it('DERIVES the rating from the assets max nsfwLevel (icon PG, cover PG13, screenshot R → r)', async () => {
    recordRatingChange.mockClear();
    stageApproveScenario({ iconId: 1, coverId: 2, screenshotCount: 1 });
    stagePrimaryAssetLevels([
      { id: 1, nsfwLevel: 1 }, // icon PG
      { id: 2, nsfwLevel: 2 }, // cover PG13
      { id: 10, nsfwLevel: 4 }, // screenshot R
    ]);
    await approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD });
    expect(ratingStampedOnFlip()).toBe('r');
    expect(recordRatingChange).toHaveBeenCalledTimes(1);
    expect(recordRatingChange).toHaveBeenCalledWith({
      appListingId: 'apl_1',
      slug: 'cool-app',
      before: 'pg',
      after: 'r',
      actorUserId: MOD,
    });
  });

  it('a mod override ABOVE the derived rating is HONOURED (derived r, override x → x)', async () => {
    stageApproveScenario({ iconId: 1, coverId: 2, screenshotCount: 1 });
    stagePrimaryAssetLevels([
      { id: 1, nsfwLevel: 1 },
      { id: 2, nsfwLevel: 2 },
      { id: 10, nsfwLevel: 4 }, // derived r
    ]);
    await approveExternalRequest({
      publishRequestId: 'alpr_1',
      reviewerUserId: MOD,
      contentRating: 'x',
    });
    expect(ratingStampedOnFlip()).toBe('x');
  });

  it('🔴 an UNDER-rating override is FLOORED to the derived value (derived r, override g → r)', async () => {
    stageApproveScenario({ iconId: 1, coverId: 2, screenshotCount: 1 });
    stagePrimaryAssetLevels([
      { id: 1, nsfwLevel: 1 },
      { id: 2, nsfwLevel: 2 },
      { id: 10, nsfwLevel: 4 }, // derived r
    ]);
    await approveExternalRequest({
      publishRequestId: 'alpr_1',
      reviewerUserId: MOD,
      contentRating: 'g', // BELOW derived → must NOT publish mature assets as 'g'
    });
    // Floored UP to the derived rating — never silently under-rated.
    expect(ratingStampedOnFlip()).toBe('r');
  });

  it('with no override, the DERIVED rating is stamped (all-PG assets → g)', async () => {
    stageApproveScenario({ iconId: 1, coverId: 2, screenshotCount: 1 });
    stagePrimaryAssetLevels([
      { id: 1, nsfwLevel: 1 },
      { id: 2, nsfwLevel: 1 },
      { id: 10, nsfwLevel: 1 },
    ]);
    await approveExternalRequest({ publishRequestId: 'alpr_1', reviewerUserId: MOD });
    expect(ratingStampedOnFlip()).toBe('g');
  });
});

// ---------------------------------------------------------------------------
// rejectExternalRequest
// ---------------------------------------------------------------------------

describe('rejectExternalRequest', () => {
  const REASON = 'not a real app, looks like spam';

  it('reason shorter than the shared min (3) → BAD_REQUEST, no DB read/write', async () => {
    await expect(
      rejectExternalRequest({
        publishRequestId: 'alpr_1',
        reviewerUserId: MOD,
        rejectionReason: 'no',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining('at least') });
    expect(mockRead.appListingPublishRequest.findUnique).not.toHaveBeenCalled();
    expect(mockWrite.appListingPublishRequest.updateMany).not.toHaveBeenCalled();
  });

  it('pending → rejected + reviewedBy*/rejectionReason set + first-time DRAFT listing DELETED, ATOMICALLY in one tx', async () => {
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
      id: 'alpr_1',
      status: 'pending',
      kind: 'offsite',
      appListingId: 'apl_1',
    });
    // The in-tx close reads the listing status → a first-time DRAFT is deleted (regression).
    mockWrite.appListing.findUnique.mockResolvedValue({ status: 'draft', slug: 'cool-app' });
    await rejectExternalRequest({
      publishRequestId: 'alpr_1',
      reviewerUserId: MOD,
      rejectionReason: REASON,
    });

    // The flip + close run inside ONE transaction on the primary (tx client).
    expect(mockWrite.$transaction).toHaveBeenCalledTimes(1);
    const call = mockWrite.appListingPublishRequest.updateMany.mock.calls[0][0] as {
      where: Record<string, unknown>;
      data: Record<string, unknown>;
    };
    expect(call.where).toEqual({ id: 'alpr_1', status: 'pending' });
    expect(call.data).toMatchObject({
      status: 'rejected',
      reviewedByUserId: MOD,
      rejectionReason: REASON,
    });
    expect(call.data.reviewedAt).toBeInstanceOf(Date);
    // The first-time draft listing is DELETED (status-guarded — never removes an approved one).
    expect(mockWrite.appListing.deleteMany).toHaveBeenCalledWith({
      where: { id: 'apl_1', status: 'draft' },
    });
    // A draft close writes NO moderation event (only the reset-to-pending path does).
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
  });

  it('🔴 reset-originated (PENDING, formerly-live) reject → listing set REMOVED (not deleted/stranded) + a DELIST mod event', async () => {
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
      id: 'alpr_1',
      status: 'pending',
      kind: 'offsite',
      appListingId: 'apl_1',
    });
    // The in-tx close reads status → `pending` = a reset-to-pending, formerly-live listing.
    mockWrite.appListing.findUnique.mockResolvedValue({ status: 'pending', slug: 'cool-app' });
    await rejectExternalRequest({
      publishRequestId: 'alpr_1',
      reviewerUserId: MOD,
      rejectionReason: REASON,
    });

    // NOT hard-deleted — transitioned to `removed` (recoverable via mod relist).
    expect(mockWrite.appListing.deleteMany).not.toHaveBeenCalled();
    expect(mockWrite.appListing.updateMany).toHaveBeenCalledWith({
      where: { id: 'apl_1', status: 'pending' },
      data: { status: 'removed' },
    });
    // A `delist` moderation event (mod re-review takedown) — so the owner-republish
    // guard treats it as a mod takedown and FORBIDS owner self-restore.
    expect(mockWrite.appListingModerationEvent.create).toHaveBeenCalledTimes(1);
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data).toMatchObject({
      action: 'delist',
      actorUserId: MOD,
      reason: REASON,
      before: { status: 'pending' },
      after: { status: 'removed' },
    });
  });

  it('notifies the OWNER their first-time submission was NOT approved (carrying the reason)', async () => {
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
      id: 'alpr_1',
      status: 'pending',
      kind: 'offsite',
      appListingId: 'apl_1',
    });
    // The pre-tx listing read (for the notification target) returns a first-time draft.
    mockRead.appListing.findUnique.mockResolvedValue({
      userId: CALLER,
      name: 'Cool App',
      slug: 'cool-app',
      revisionOfId: null,
    });
    await rejectExternalRequest({
      publishRequestId: 'alpr_1',
      reviewerUserId: MOD,
      rejectionReason: REASON,
    });
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'app-listing-rejected',
        userId: CALLER,
        attribution: { kind: 'moderator', requestId: 'alpr_1' },
        details: expect.objectContaining({ slug: 'cool-app', reason: REASON }),
      })
    );
  });

  it('does NOT notify on a REVISION reject (parent stays live)', async () => {
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
      id: 'alpr_1',
      status: 'pending',
      kind: 'offsite',
      appListingId: 'apl_shadow',
    });
    // The rejected listing is a shadow revision (revisionOfId set) → no owner notice.
    mockRead.appListing.findUnique.mockResolvedValue({
      userId: CALLER,
      name: 'Cool App',
      slug: 'cool-app',
      revisionOfId: 'apl_parent',
    });
    await rejectExternalRequest({
      publishRequestId: 'alpr_1',
      reviewerUserId: MOD,
      rejectionReason: REASON,
    });
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('a NON-PENDING request → NOT_PENDING, no write', async () => {
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
      id: 'alpr_1',
      status: 'approved',
      kind: 'offsite',
      appListingId: 'apl_1',
    });
    await expect(
      rejectExternalRequest({
        publishRequestId: 'alpr_1',
        reviewerUserId: MOD,
        rejectionReason: REASON,
      })
    ).rejects.toMatchObject({ code: 'NOT_PENDING' });
    expect(mockWrite.appListingPublishRequest.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appListing.deleteMany).not.toHaveBeenCalled();
  });

  it('NOT_FOUND when the request does not exist', async () => {
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue(null);
    await expect(
      rejectExternalRequest({
        publishRequestId: 'nope',
        reviewerUserId: MOD,
        rejectionReason: REASON,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('TOCTOU: the guarded flip matches 0 rows (concurrent approve) → NOT_PENDING, draft NOT deleted', async () => {
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
      id: 'alpr_1',
      status: 'pending',
      kind: 'offsite',
      appListingId: 'apl_1',
    });
    mockWrite.appListingPublishRequest.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      rejectExternalRequest({
        publishRequestId: 'alpr_1',
        reviewerUserId: MOD,
        rejectionReason: REASON,
      })
    ).rejects.toMatchObject({ code: 'NOT_PENDING' });
    // Lost the flip → the tx rolls back and we never delete the draft.
    expect(mockWrite.appListing.deleteMany).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// persistListingAssetImage — SCAN-INVARIANT regression guard
// ---------------------------------------------------------------------------

/**
 * SECURITY INVARIANT (the exact property the pre-merge audit turned on): a listing
 * asset image is created OWNED BY THE CALLER and goes through the standard
 * ingestion/scan pipeline — it is NEVER created with `skipIngestion`. `skipIngestion`
 * would create the Image already-Scanned (PendingManualAssignment), letting an
 * author inject an UNSCANNED, publicly-rendered listing asset. A future edit that
 * adds `skipIngestion: true` here MUST fail this test.
 */
describe('persistListingAssetImage (scan invariant)', () => {
  const persistInput: PersistListingAssetImageInput = {
    url: '11111111-1111-4111-8111-111111111111',
    name: 'icon.png',
    width: 512,
    height: 512,
    mimeType: 'image/png',
    sizeBytes: 4096,
  };

  beforeEach(async () => storeObject(await flatPng(512, 512)));

  it('creates the image OWNED BY THE CALLER and WITHOUT skipIngestion (Pending → ingestImage)', async () => {
    const res = await persistListingAssetImage({ input: persistInput, userId: CALLER });
    expect(res).toEqual({ imageId: 12345 });

    expect(mockCreateImage).toHaveBeenCalledTimes(1);
    const arg = mockCreateImage.mock.calls[0][0] as Record<string, unknown>;
    // Owner is the AUTHENTICATED caller — never a value from input.
    expect(arg.userId).toBe(CALLER);
    // The scan-bypass flag must be absent/falsy so the standard ingestion runs.
    expect(arg.skipIngestion).toBeFalsy();
    expect('skipIngestion' in arg && arg.skipIngestion === true).toBe(false);
    // Sanity: the persisted row carries the byte size the P1 validator reads.
    expect(arg).toMatchObject({ url: persistInput.url, type: 'image', userId: CALLER });
    // Sanity: the persisted row carries the byte size the P1 validator reads, and — through
    // createImage's server-owned `storedObjectReading`, never `metadata` — the store's tag for
    // the object those measurements came from plus its animation reading: the evidence the
    // attach gate re-checks so a row cannot outlive the bytes it describes.
    const bytes = await flatPng(512, 512);
    expect(arg.metadata).toEqual({ size: bytes.byteLength });
    expect(arg.storedObjectReading).toEqual({ etag: etagOf(bytes), animated: false });
  });

  it('binds the owner to the caller even for a different user id', async () => {
    await persistListingAssetImage({ input: persistInput, userId: OTHER });
    const arg = mockCreateImage.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.userId).toBe(OTHER);
    expect(arg.skipIngestion).toBeFalsy();
  });

  /**
   * A backend that reports no tag passes a null etag, which records NOTHING rather than a
   * null entry (`storedObjectEtagMetadata`), so the attach gate reads one representation of
   * "no evidence". The persist itself is
   * unaffected — an unverifiable row is still a perfectly good row.
   */
  it('records no tag at all when the store returns none', async () => {
    storeObject(await flatPng(512, 512), { etag: null });

    await expect(
      persistListingAssetImage({ input: persistInput, userId: CALLER })
    ).resolves.toEqual({ imageId: 12345 });

    const arg = mockCreateImage.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.metadata).toEqual({ size: (await flatPng(512, 512)).byteLength });
    expect(arg.storedObjectReading).toEqual({ etag: null, animated: false });
  });
});

// ---------------------------------------------------------------------------
// persistListingAssetImage — DECLARED-vs-ACTUAL geometry
// ---------------------------------------------------------------------------

/**
 * The attach procs' per-kind rules (`validateListingImage`) read `Image.width` /
 * `height` / `mimeType` / `metadata.size`. If those columns carry what the
 * uploader SAID about the file, every one of those rules is self-reported: a
 * client can declare a shape that clears the bounds for bytes that do not. These
 * pin that the columns describe the stored bytes instead — including the
 * end-to-end consequence, that the gate now rejects the mismatched upload.
 */
describe('persistListingAssetImage (measures the uploaded bytes)', () => {
  const KEY = '22222222-2222-4222-8222-222222222222';

  /** A cover that clears every bound: aspect 1.78, 800px wide. */
  const HONEST_COVER = { url: KEY, width: 800, height: 450, mimeType: 'image/png' as const };

  function persistedRow() {
    const arg = mockCreateImage.mock.calls[0][0] as {
      width?: number;
      height?: number;
      mimeType?: string;
      type: string;
      metadata?: { size?: number };
    };
    return {
      type: arg.type,
      width: arg.width,
      height: arg.height,
      mimeType: arg.mimeType,
      sizeBytes: arg.metadata?.size ?? null,
    };
  }

  it('persists the ACTUAL dimensions, so the cover gate rejects a mismatched upload', async () => {
    // 200×200 bytes behind a 800×450 declaration: square, and 600px short of the
    // 640px cover floor, but the declared pair satisfies both.
    storeObject(await flatPng(200, 200));

    await persistListingAssetImage({ input: HONEST_COVER, userId: CALLER });

    expect(persistedRow()).toMatchObject({ width: 200, height: 200 });
    expect(validateListingImage(persistedRow(), 'cover')).toMatchObject({ ok: false });
  });

  it('NEGATIVE CONTROL: an honest upload still persists and still passes the gate', async () => {
    storeObject(await flatPng(800, 450));

    await persistListingAssetImage({ input: HONEST_COVER, userId: CALLER });

    expect(persistedRow()).toMatchObject({ width: 800, height: 450, mimeType: 'image/png' });
    expect(validateListingImage(persistedRow(), 'cover')).toEqual({ ok: true });
  });

  it('persists the ACTUAL byte size, not the declared one', async () => {
    const bytes = await flatPng(800, 450);
    storeObject(bytes);

    await persistListingAssetImage({ input: { ...HONEST_COVER, sizeBytes: 1 }, userId: CALLER });

    expect(persistedRow().sizeBytes).toBe(bytes.byteLength);
  });

  it('derives the MIME from the bytes, not the declared content type', async () => {
    storeObject(await flatPng(800, 450));

    await persistListingAssetImage({
      input: { ...HONEST_COVER, mimeType: 'image/webp' },
      userId: CALLER,
    });

    expect(persistedRow().mimeType).toBe('image/png');
  });

  it('rejects a format outside the allowlist however it is declared', async () => {
    storeObject(await flatGif(800, 450));

    await expect(
      persistListingAssetImage({ input: HONEST_COVER, userId: CALLER })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining('"gif"') });
    expect(mockCreateImage).not.toHaveBeenCalled();
  });

  it('reports a quarter-turned JPEG the way a renderer shows it', async () => {
    // Stored 450×800 with EXIF orientation 6 — every viewer draws it 800×450, and
    // that is the shape the cover rules are about.
    storeObject(
      await sharp({
        create: { width: 450, height: 800, channels: 3, background: { r: 8, g: 8, b: 8 } },
      })
        .withMetadata({ orientation: 6 })
        .jpeg()
        .toBuffer()
    );

    await persistListingAssetImage({ input: HONEST_COVER, userId: CALLER });

    expect(persistedRow()).toMatchObject({ width: 800, height: 450, mimeType: 'image/jpeg' });
    expect(validateListingImage(persistedRow(), 'cover')).toEqual({ ok: true });
  });

  it('reports a quarter-turned WEBP the way a renderer shows it', async () => {
    // 🔴 The container the whole client-side skip exists for, EXECUTED rather than
    // restated. The JPEG case above and this one differ in exactly one variable —
    // `.jpeg()` vs `.webp()` — so this pins that the server transposes for WebP too.
    //
    // That is the half of the disagreement this side owns: Chromium does NOT apply
    // EXIF orientation to WebP (asserted against the browser in
    // `src/components/Apps/ListingAssetStep.browser.test.tsx`), while the server
    // does — which is precisely why the axis-naming bounds cannot be prechecked for
    // this container. If sharp ever stopped honouring orientation on WebP, the two
    // sides would agree again and the skip would become unnecessary; this test is
    // what would notice.
    storeObject(
      await sharp({
        create: { width: 450, height: 800, channels: 3, background: { r: 8, g: 8, b: 8 } },
      })
        .withMetadata({ orientation: 6 })
        .webp()
        .toBuffer()
    );

    await persistListingAssetImage({ input: HONEST_COVER, userId: CALLER });

    expect(persistedRow()).toMatchObject({ width: 800, height: 450, mimeType: 'image/webp' });
    expect(validateListingImage(persistedRow(), 'cover')).toEqual({ ok: true });
  });

  it('leaves an upright JPEG alone — the transpose is conditional, not per-format', async () => {
    storeObject(
      await sharp({
        create: { width: 800, height: 450, channels: 3, background: { r: 8, g: 8, b: 8 } },
      })
        .withMetadata({ orientation: 1 })
        .jpeg()
        .toBuffer()
    );

    await persistListingAssetImage({ input: HONEST_COVER, userId: CALLER });

    expect(persistedRow()).toMatchObject({ width: 800, height: 450 });
  });

  it('rejects an upload whose bytes are not there', async () => {
    mockS3Send.mockRejectedValue(
      Object.assign(new Error('NoSuchKey'), {
        name: 'NoSuchKey',
        $metadata: { httpStatusCode: 404 },
      })
    );

    await expect(
      persistListingAssetImage({ input: HONEST_COVER, userId: CALLER })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockCreateImage).not.toHaveBeenCalled();
  });

  it('rejects an object above the loosest per-kind byte cap without downloading it', async () => {
    const oversize = MAX_LISTING_ASSET_SIZE_BYTES + 1;
    // A ranged read: the store reports the true total, we only hold the prefix.
    storeObject(await flatPng(800, 450), { totalSize: oversize });

    await expect(
      persistListingAssetImage({ input: HONEST_COVER, userId: CALLER })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const command = mockS3Send.mock.calls[0][0] as { input: { Range?: string } };
    expect(command.input.Range).toBe(`bytes=0-${MAX_LISTING_ASSET_SIZE_BYTES}`);
    expect(mockCreateImage).not.toHaveBeenCalled();
  });

  it('rejects bytes that are not a decodable image', async () => {
    storeObject(Buffer.from('<!doctype html><html>not an image</html>'));

    await expect(
      persistListingAssetImage({ input: HONEST_COVER, userId: CALLER })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockCreateImage).not.toHaveBeenCalled();
  });

  it('a store outage is an INTERNAL error, not the uploader being blamed', async () => {
    mockS3Send.mockRejectedValue(
      Object.assign(new Error('boom'), { $metadata: { httpStatusCode: 503 } })
    );

    await expect(
      persistListingAssetImage({ input: HONEST_COVER, userId: CALLER })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    expect(mockCreateImage).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// persistListingAssetImage — the per-side DIMENSION CEILING
// ---------------------------------------------------------------------------

/**
 * The presigned full-resolution upload path (`/api/v1/image-upload` PUT →
 * `persistAssetImage`) — the one the CLI's `set-cover` / `add-screenshot` and the
 * web uploader use — enforced NO maximum on either side, while the other two
 * ingest paths did. A 9000×4000 cover was accepted in production and stored at
 * full dimensions.
 *
 * These vary DIMENSIONS ONLY. Both fixtures are flat PNGs of a few tens of KB —
 * orders of magnitude under the 4 MiB byte cap — so the byte rule cannot be what
 * separates the accepted case from the rejected one, and the accepted case proves
 * the guard is a CEILING rather than a blanket reject.
 */
describe('persistListingAssetImage (per-side dimension ceiling)', () => {
  const KEY = '33333333-3333-4333-8333-333333333333';
  const COVER = { url: KEY, width: 800, height: 450, mimeType: 'image/png' as const };

  it('rejects the 9000×4000 upload before it reaches the scan pipeline', async () => {
    storeObject(await flatPng(9000, 4000));

    await expect(persistListingAssetImage({ input: COVER, userId: CALLER })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: `That image is too large (max ${LISTING_ASSET_MAX_DIMENSION_PX}px per side, got 9000px).`,
    });
    // No `Image` row, so nothing is scanned, stored or attachable.
    expect(mockCreateImage).not.toHaveBeenCalled();
  });

  it('rejects an upload one pixel over the ceiling on its TALLER side', async () => {
    storeObject(await flatPng(4000, LISTING_ASSET_MAX_DIMENSION_PX + 1));

    await expect(persistListingAssetImage({ input: COVER, userId: CALLER })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: `That image is too large (max ${LISTING_ASSET_MAX_DIMENSION_PX}px per side, got ${
        LISTING_ASSET_MAX_DIMENSION_PX + 1
      }px).`,
    });
    expect(mockCreateImage).not.toHaveBeenCalled();
  });

  it('NEGATIVE CONTROL: an upload AT the ceiling still persists at full size', async () => {
    const bytes = await flatPng(LISTING_ASSET_MAX_DIMENSION_PX, 4096);
    storeObject(bytes);

    await expect(persistListingAssetImage({ input: COVER, userId: CALLER })).resolves.toEqual({
      imageId: 12345,
    });

    const arg = mockCreateImage.mock.calls[0][0] as {
      width?: number;
      height?: number;
      metadata?: { size?: number };
    };
    expect(arg).toMatchObject({ width: LISTING_ASSET_MAX_DIMENSION_PX, height: 4096 });
    // The rejected fixtures above are the same KIND of object as this accepted
    // one — a flat PNG well inside the byte cap. Only the dimensions differ.
    expect(arg.metadata?.size).toBeLessThan(MAX_LISTING_ASSET_SIZE_BYTES);
  });
});
