import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative, sep } from 'path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as AppListingRating from '~/server/services/blocks/app-listing-rating';

// `test/` lives outside `src`, so the `~` alias doesn't reach it — relative import.
import { stripComments, stripCommentsAndStrings } from '../../../../../test/strip-comments';
import {
  approveExternalRequest,
  rejectExternalRequest,
  submitListingRevision,
  listPendingOffsiteRequests,
  listApprovedOffsiteRequests,
  listRejectedOffsiteRequests,
} from '~/server/services/blocks/offsite-listing.service';
import { bustCacheTag } from '~/server/utils/cache-helpers';
// Type-only, for the partial-mock spread below — a runtime `typeof import(...)` inside
// the factory is an `import()` type annotation, which `consistent-type-imports` forbids.
import type * as CacheHelpers from '~/server/utils/cache-helpers';
import { APP_LISTING_CATALOG_TAG } from '~/server/services/blocks/app-listing-cache.constants';
import type * as AppDeveloperTermsService from '~/server/services/blocks/app-developer-terms.service';
import type * as ListingEditImpersonation from '~/server/services/blocks/app-listing-edit-impersonation.service';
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
 * W13 — ONSITE listing-media revision CONSOLIDATION service tests.
 *
 * The onsite half of the shadow-draft revision flow: an onsite app's `AppListing`
 * is auto-created (`kind:'onsite'`, `status:'approved'`); its media (icon/cover/
 * screenshots) is edited via the SAME begin/upload/submit shadow flow, then the
 * revision is CONSOLIDATED through the (now kind-widened) mod queue + approve/reject.
 *
 * These tests pin the genuinely-new onsite behavior + prove offsite is byte-identical:
 *   1. approve of an onsite media revision is ASSETS-ONLY — it copies the shadow's
 *      icon/cover/screenshots onto the live parent but PRESERVES the parent's
 *      manifest-governed scalars (name/tagline/description/category/contentRating),
 *      and does NOT derive/raise contentRating from the assets (cap-at-app-rating).
 *   2. reject deletes ONLY the onsite draft shadow; the live parent stays approved.
 *   3. the approve supersede scopes by the REQUEST's kind (offsite stays 'offsite';
 *      generalizes to 'onsite' so an onsite sibling is never stranded).
 *   4. the mod queue procs return onsite rows carrying `kind:'onsite'`; offsite rows
 *      are unchanged and the where-clause widens to kind IN ('onsite','offsite').
 *   5. REGRESSION GUARD: an offsite revision approve/reject is byte-identical (full
 *      scalar copy + asset-derived rating on approve; shadow-only delete on reject).
 *   6. INVARIANT: the only producer of a `kind='onsite'` AppListingPublishRequest is
 *      `submitListingRevision` on an onsite shadow (a media revision targeting a
 *      shadow, `revisionOfId != null`) — so widening the queue gates surfaces exactly
 *      media revisions, nothing else.
 *
 * All DB deps mocked in the sibling service-test style (no real Prisma).
 */

const { mockRead, mockWrite, seq } = vi.hoisted(() => {
  const makeClient = () => ({
    $queryRaw: vi.fn(async (..._a: unknown[]): Promise<unknown> => []),
    $executeRaw: vi.fn(async (..._a: unknown[]): Promise<unknown> => 0),
    appListing: {
      findUnique: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
      findFirst: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
      create: vi.fn(async (args: { data: unknown }) => args.data),
      update: vi.fn(async (args: { data: unknown }) => args.data),
      updateMany: vi.fn(async (..._a: unknown[]) => ({ count: 1 })),
      deleteMany: vi.fn(async (..._a: unknown[]) => ({ count: 1 })),
    },
    appListingScreenshot: {
      count: vi.fn(async (..._a: unknown[]) => 1),
      findMany: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
      createMany: vi.fn(async (..._a: unknown[]) => ({ count: 0 })),
      deleteMany: vi.fn(async (..._a: unknown[]) => ({ count: 0 })),
      updateMany: vi.fn(async (..._a: unknown[]) => ({ count: 0 })),
    },
    appListingModerationEvent: {
      create: vi.fn(async (args: { data: unknown }) => args.data),
    },
    image: { findMany: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []) },
    appListingPublishRequest: {
      findUnique: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
      findFirst: vi.fn(async (..._a: unknown[]): Promise<unknown> => null),
      findMany: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
      create: vi.fn(async (args: { data: unknown }) => args.data),
      updateMany: vi.fn(async (..._a: unknown[]) => ({ count: 1 })),
    },
  });
  const mockRead = makeClient();
  const mockWrite = makeClient() as ReturnType<typeof makeClient> & {
    $transaction: ReturnType<typeof vi.fn>;
  };
  mockWrite.$transaction = vi.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(mockWrite));
  return { mockRead, mockWrite, seq: { n: 0 } };
});

const { mockNotify } = vi.hoisted(() => ({ mockNotify: vi.fn(async () => undefined) }));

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
/**
 * 🔴 PARTIAL mock — spread the REAL module and override ONE export.
 *
 * `offsite-listing.service` statically imports `app-listing.service`, which imports
 * `queryCache` + `bustCacheTag` from here. A hand-written factory listing only those two
 * would make this file fail to import the moment any other module in that graph reaches
 * for a third export, and the failure would present as every case in this suite
 * rejecting. Spreading `importOriginal()` cannot go stale that way — and the real module
 * already loads fine in this suite today (it did before this mock existed).
 */
vi.mock('~/server/utils/cache-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof CacheHelpers>()),
  bustCacheTag: vi.fn(async () => undefined),
}));
// The listing-edit impersonation check is its own module (pinned in its own suite); here only
// its two seams: submit STARTS it, and the queue ATTACHES its summary.
const { mockStartEditCheck, mockQueueChecks } = vi.hoisted(() => ({
  mockStartEditCheck: vi.fn(async (_id: string): Promise<string> => 'started'),
  mockQueueChecks: vi.fn(async (_rows: unknown): Promise<Map<string, unknown>> => new Map()),
}));
vi.mock(
  '~/server/services/blocks/app-listing-edit-impersonation.service',
  async (importOriginal) => ({
    ...(await importOriginal<typeof ListingEditImpersonation>()),
    startListingEditImpersonationCheck: (id: string) => mockStartEditCheck(id),
    listingEditQueueChecks: (rows: unknown) => mockQueueChecks(rows),
  })
);
vi.mock('~/server/services/blocks/app-listing-notify', () => ({
  notifyAppListingOwner: mockNotify,
}));
vi.mock('~/server/utils/app-block-ids', () => ({
  newAppListingId: () => `apl_new_${++seq.n}`,
  newAppListingPublishRequestId: () => `alpr_new_${++seq.n}`,
  newAppListingScreenshotId: () => `apls_new_${++seq.n}`,
  newAppListingModerationEventId: () => `alme_new_${++seq.n}`,
  newUlid: () => `ULID${++seq.n}`,
}));

const MOD = 7;
const CALLER = 42;

beforeEach(() => {
  vi.clearAllMocks();
  seq.n = 0;
  for (const c of [mockRead, mockWrite]) {
    c.appListing.findUnique.mockReset().mockResolvedValue(null);
    c.appListing.findFirst.mockReset().mockResolvedValue(null);
    c.appListing.create.mockReset().mockImplementation(async (a: { data: unknown }) => a.data);
    c.appListing.update.mockReset().mockImplementation(async (a: { data: unknown }) => a.data);
    c.appListing.updateMany.mockReset().mockResolvedValue({ count: 1 });
    c.appListing.deleteMany.mockReset().mockResolvedValue({ count: 1 });
    c.appListingScreenshot.count.mockReset().mockResolvedValue(1);
    c.appListingScreenshot.findMany.mockReset().mockResolvedValue([]);
    c.appListingScreenshot.createMany.mockReset().mockResolvedValue({ count: 0 });
    c.appListingScreenshot.deleteMany.mockReset().mockResolvedValue({ count: 0 });
    c.appListingScreenshot.updateMany.mockReset().mockResolvedValue({ count: 0 });
    c.appListingModerationEvent.create
      .mockReset()
      .mockImplementation(async (a: { data: unknown }) => a.data);
    // Default: the go-live scan-clean gate re-reads each asset's `ingestion` — echo
    // every queried id as `Scanned` so a normal approve passes. (The scan gate selects
    // `{ id, ingestion }`; the rating derive selects `{ nsfwLevel }` — tests that need a
    // specific level override this and add `ingestion: 'Scanned'`.)
    c.image.findMany
      .mockReset()
      .mockImplementation(async (args: { where?: { id?: { in?: number[] } } }) =>
        (args?.where?.id?.in ?? []).map((id) => ({ id, ingestion: 'Scanned' }))
      );
    c.appListingPublishRequest.findUnique.mockReset().mockResolvedValue(null);
    c.appListingPublishRequest.findFirst.mockReset().mockResolvedValue(null);
    c.appListingPublishRequest.findMany.mockReset().mockResolvedValue([]);
    c.appListingPublishRequest.create
      .mockReset()
      .mockImplementation(async (a: { data: unknown }) => a.data);
    c.appListingPublishRequest.updateMany.mockReset().mockResolvedValue({ count: 1 });
  }
  mockWrite.$transaction
    .mockReset()
    .mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(mockWrite));
  mockNotify.mockReset().mockResolvedValue(undefined);
  mockStartEditCheck.mockReset().mockResolvedValue('started');
  mockQueueChecks.mockReset().mockResolvedValue(new Map());
});

// ---------------------------------------------------------------------------
// Stagers: an ONSITE and an OFFSITE media-revision approve (revisionOfId set →
// applyApprovedRevision). The onsite parent's scalars MUST NOT be overwritten.
// ---------------------------------------------------------------------------

/** Stage a media-revision approve of the given kind. The shadow carries EDITED
 *  scalars (name/description) to prove they are ignored on the onsite branch. */
function stageRevisionApprove(kind: 'onsite' | 'offsite') {
  mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
    id: 'alpr_r',
    status: 'pending',
    kind,
    slug: 'my-app',
    appListingId: 'apl_shadow',
  });
  // Replica reads: the SHADOW (revisionOfId set → routes to applyApprovedRevision),
  // then the PARENT (still approved, carries `kind`).
  mockRead.appListing.findUnique.mockImplementation(async (args: { where: { id: string } }) => {
    if (args.where.id === 'apl_shadow') {
      return {
        id: 'apl_shadow',
        status: 'draft',
        externalUrl: kind === 'offsite' ? 'https://example.com/' : null,
        iconId: 99,
        coverId: 88,
        revisionOfId: 'apl_parent',
        connectClientId: null,
        connectRequestedScopes: null,
        connectScopeJustifications: null,
        userId: CALLER,
        name: 'Edited Name',
        slug: 'my-app',
      };
    }
    if (args.where.id === 'apl_parent') {
      return { id: 'apl_parent', slug: 'my-app', status: 'approved', kind };
    }
    return null;
  });
  // In-tx (PRIMARY) shadow re-read: the edited scalars + the new assets.
  mockWrite.appListing.findUnique.mockImplementation(async (args: { where: { id: string } }) => {
    if (args.where.id === 'apl_shadow') {
      return {
        id: 'apl_shadow',
        status: 'draft',
        revisionOfId: 'apl_parent',
        name: 'Edited Name',
        tagline: 'Edited tagline',
        description: 'Edited description',
        category: 'games',
        contentRating: 'x', // shadow declares a HIGH rating — must NOT flow onto an onsite parent
        externalUrl: kind === 'offsite' ? 'https://example.com/' : null,
        connectClientId: null,
        connectRequestedScopes: null,
        connectScopeJustifications: null,
        connectClient: null,
        iconId: 99,
        coverId: 88,
      };
    }
    return null;
  });
}

describe('approveExternalRequest — ONSITE media revision is ASSETS-ONLY (cap-at-app-rating)', () => {
  it('copies icon/cover onto the live parent but PRESERVES the parent scalars (no name/description/category/contentRating write)', async () => {
    stageRevisionApprove('onsite');
    const res = await approveExternalRequest({ publishRequestId: 'alpr_r', reviewerUserId: MOD });
    expect(res).toEqual({ publishRequestId: 'alpr_r', listingId: 'apl_parent', slug: 'my-app' });

    // The parent copy wrote ONLY the asset columns.
    const copy = mockWrite.appListing.update.mock.calls[0][0] as {
      where: { id: string };
      data: Record<string, unknown>;
    };
    expect(copy.where).toEqual({ id: 'apl_parent' });
    expect(copy.data).toEqual({ iconId: 99, coverId: 88 });
    // 🔴 manifest-governed scalars are NOT touched.
    expect(copy.data).not.toHaveProperty('name');
    expect(copy.data).not.toHaveProperty('tagline');
    expect(copy.data).not.toHaveProperty('description');
    expect(copy.data).not.toHaveProperty('category');
    expect(copy.data).not.toHaveProperty('contentRating');
  });

  it('an on-site media revision hands the history nothing — it writes no rating', async () => {
    stageRevisionApprove('onsite');
    await approveExternalRequest({ publishRequestId: 'alpr_r', reviewerUserId: MOD });
    expect(recordRatingChange).not.toHaveBeenCalled();
  });

  it('does NOT derive/raise contentRating from the shadow assets (resolveApprovalContentRating skipped → no nsfwLevel read)', async () => {
    stageRevisionApprove('onsite');
    await approveExternalRequest({ publishRequestId: 'alpr_r', reviewerUserId: MOD });
    // The go-live scan-clean gate DOES read image.findMany now (select {id,ingestion}),
    // but resolveApprovalContentRating (the asset-floor rating derive) — the ONLY reader
    // of Image nsfwLevel — must be skipped on the onsite branch. Assert NO call selected
    // nsfwLevel (which only the derive does).
    const derivedRead = mockWrite.image.findMany.mock.calls.find(
      (c) => (c[0] as { select?: { nsfwLevel?: unknown } })?.select?.nsfwLevel
    );
    expect(derivedRead).toBeUndefined();
    // A mod contentRating override is also ignored for the onsite branch.
  });

  it('an onsite contentRating override is ignored (still assets-only)', async () => {
    stageRevisionApprove('onsite');
    await approveExternalRequest({
      publishRequestId: 'alpr_r',
      reviewerUserId: MOD,
      contentRating: 'r',
    });
    const copy = mockWrite.appListing.update.mock.calls[0][0] as { data: Record<string, unknown> };
    expect(copy.data).toEqual({ iconId: 99, coverId: 88 });
    expect(copy.data).not.toHaveProperty('contentRating');
  });

  it('reparents the shadow screenshots onto the parent + retires the shadow (kind-agnostic reuse)', async () => {
    stageRevisionApprove('onsite');
    await approveExternalRequest({ publishRequestId: 'alpr_r', reviewerUserId: MOD });
    // Parent's old rows dropped, shadow rows moved to the parent, shadow deleted.
    expect(mockWrite.appListingScreenshot.deleteMany).toHaveBeenCalledWith({
      where: { appListingId: 'apl_parent' },
    });
    expect(mockWrite.appListingScreenshot.updateMany).toHaveBeenCalledWith({
      where: { appListingId: 'apl_shadow' },
      data: { appListingId: 'apl_parent' },
    });
    expect(mockWrite.appListing.deleteMany).toHaveBeenCalledWith({
      where: { id: 'apl_shadow', revisionOfId: { not: null } },
    });
    // A revision approve does NOT notify (the parent stayed live).
    expect(mockNotify).not.toHaveBeenCalled();
  });
});

describe('approveExternalRequest — OFFSITE revision approve is BYTE-IDENTICAL (regression guard)', () => {
  it('copies the FULL scalar set onto the parent + DERIVES the rating from assets', async () => {
    stageRevisionApprove('offsite');
    const res = await approveExternalRequest({ publishRequestId: 'alpr_r', reviewerUserId: MOD });
    expect(res).toEqual({ publishRequestId: 'alpr_r', listingId: 'apl_parent', slug: 'my-app' });

    const copy = mockWrite.appListing.update.mock.calls[0][0] as { data: Record<string, unknown> };
    // The offsite branch still copies name/tagline/description/category + assets.
    expect(copy.data).toMatchObject({
      name: 'Edited Name',
      tagline: 'Edited tagline',
      description: 'Edited description',
      category: 'games',
      externalUrl: 'https://example.com/',
      iconId: 99,
      coverId: 88,
    });
    // contentRating is present (asset-DERIVED, floored) — the offsite path stamps it.
    expect(copy.data).toHaveProperty('contentRating');
    // The asset-floor derivation DID read Image levels (proves resolveApprovalContentRating ran).
    expect(mockWrite.image.findMany).toHaveBeenCalled();
  });
});

/**
 * 🔴 REGRESSION: THE REVISION-APPROVE PATH BUSTS THE `/apps` CATALOG CACHE (#529).
 *
 * `approveExternalRequest` `return`s into `applyApprovedRevision` for any listing with
 * `revisionOfId != null` — i.e. EVERY approval of an edit to an already-live listing —
 * and that `return` happens BEFORE the caller's own
 * `await bustAppListingCatalogCache()`. When the cache shipped, the revision path had
 * no bust of its own, so the whole class was uncovered.
 *
 * Its offsite branch writes onto the LIVE parent, and three of the columns it writes are
 * axes of the CACHED keyset statement rather than of the live-hydrated card:
 *   · `contentRating` — via `resolveApprovalContentRating`, which can RAISE it. A
 *     `g`→`r` re-rating left un-busted keeps the newly-`r` cover in the cached SFW page
 *     for the rest of the 180s TTL.
 *   · `category` — the cached query filters `al.category`, so a move leaves the app in
 *     the wrong filtered grid.
 *   · `name` — the `sort='name'` sort key, cached as `sort_key`.
 *
 * Asserted BEHAVIOURALLY (the tag actually reaching `bustCacheTag`, through a real
 * approve) rather than structurally: the sibling ledger suite
 * `app-listing.catalog-bust-ledger.test.ts` pins the call SITE, and a structural check
 * type-checks straight past a bust that passes the wrong tag.
 */
describe('🔴 approveExternalRequest — the REVISION branch busts the catalog cache', () => {
  it('offsite revision approve busts with the catalog tag (the path that writes the parent scalars)', async () => {
    stageRevisionApprove('offsite');
    await approveExternalRequest({ publishRequestId: 'alpr_r', reviewerUserId: MOD });
    expect(
      bustCacheTag,
      'the revision-approve path did not bust the /apps catalog cache. This branch ' +
        'writes contentRating / category / name onto the LIVE parent and `return`s ' +
        'before `approveExternalRequest`s own bust, so a g->r re-rating stays in the ' +
        'cached SFW page for the whole CacheTTL.sm window.'
    ).toHaveBeenCalledWith([APP_LISTING_CATALOG_TAG]);
  });

  // The onsite branch is assets-only and moves no cached axis, so this bust is inert
  // today; `applyApprovedRevision` fires it for both branches rather than gating on
  // `kind`. That is a property of THAT function, not a universal "every mutation busts"
  // rule — see its comment, and the `EXEMPT` list in the ledger suite.
  it('onsite revision approve busts too (unconditional across the two branches)', async () => {
    stageRevisionApprove('onsite');
    await approveExternalRequest({ publishRequestId: 'alpr_r', reviewerUserId: MOD });
    expect(bustCacheTag).toHaveBeenCalledWith([APP_LISTING_CATALOG_TAG]);
  });

  /**
   * 🔴 NEGATIVE CONTROL on the spy itself. `bustCacheTag` is asserted above by the call
   * it receives; if the mock were wired to nothing it would also never be called by a
   * path that legitimately does not bust — and both cases look identical from a passing
   * assertion. Prove the spy starts CLEAN each case, so a hit above is genuinely caused
   * by the approve and not left over from a previous one.
   */
  it('NEGATIVE CONTROL: the bust spy is clean before an approve runs', () => {
    expect(bustCacheTag).not.toHaveBeenCalled();
  });
});

describe('rejectExternalRequest — ONSITE revision deletes ONLY the shadow (parent stays live)', () => {
  it('deletes the draft shadow, never flips the parent, writes no delist event, sends no owner notice', async () => {
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
      id: 'alpr_r',
      status: 'pending',
      kind: 'onsite',
      appListingId: 'apl_shadow',
    });
    // Snapshot read (owner/name/slug/revisionOfId) — revisionOfId set ⇒ a revision reject.
    mockRead.appListing.findUnique.mockResolvedValue({
      userId: CALLER,
      name: 'My App',
      slug: 'rev-abc',
      revisionOfId: 'apl_parent',
    });
    // closeTerminalListing reads the listing status via the tx (write) client.
    mockWrite.appListing.findUnique.mockResolvedValue({ status: 'draft', slug: 'rev-abc' });

    await rejectExternalRequest({
      publishRequestId: 'alpr_r',
      reviewerUserId: MOD,
      rejectionReason: 'blurry screenshots',
    });

    // The request flipped to rejected …
    expect(mockWrite.appListingPublishRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'alpr_r', status: 'pending' },
        data: expect.objectContaining({ status: 'rejected' }),
      })
    );
    // … and ONLY the draft shadow was deleted (status-guarded).
    expect(mockWrite.appListing.deleteMany).toHaveBeenCalledWith({
      where: { id: 'apl_shadow', status: 'draft' },
    });
    // The parent was never flipped (no pending→removed) and no delist event written
    // (that's the reset-to-pending branch, not a draft shadow).
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
    // A revision reject sends NO "your app was not approved" notice (parent still live).
    expect(mockNotify).not.toHaveBeenCalled();
  });
});

describe('approveExternalRequest — supersede scopes by the REQUEST kind (no onsite sibling stranded)', () => {
  /**
   * Stage a FIRST-TIME (non-revision) approve of the given kind so the main-body
   * supersede runs. Offsite is the real production path; the onsite case pins the
   * generalization defensively — the invariant means onsite normally routes to the
   * revision-apply path, but IF the main-body supersede is reached its kind filter
   * must follow `request.kind`, never a hard-coded 'offsite' (else an onsite sibling
   * on the same listing would be left pending / stranded).
   */
  function stageFirstTimeApprove(kind: 'onsite' | 'offsite') {
    mockRead.appListingPublishRequest.findUnique.mockResolvedValue({
      id: 'alpr_ft',
      status: 'pending',
      kind,
      slug: 'app',
      appListingId: 'apl_ft',
    });
    mockRead.appListing.findUnique.mockResolvedValue({
      id: 'apl_ft',
      status: 'draft',
      kind,
      externalUrl: kind === 'offsite' ? 'https://example.com/' : null,
      iconId: 1,
      coverId: 2,
      revisionOfId: null, // NON-revision → main-body flip + supersede
      connectClientId: null,
      connectRequestedScopes: null,
      connectScopeJustifications: null,
      userId: CALLER,
      name: 'App',
      slug: 'app',
    });
    mockWrite.appListing.findUnique.mockResolvedValue({
      externalUrl: kind === 'offsite' ? 'https://example.com/' : null,
      iconId: 1,
      coverId: 2,
      connectClientId: null,
      connectRequestedScopes: null,
      connectScopeJustifications: null,
      connectClient: null,
    });
  }

  it('offsite first-time approve supersedes siblings scoped kind:offsite (byte-identical)', async () => {
    stageFirstTimeApprove('offsite');
    await approveExternalRequest({ publishRequestId: 'alpr_ft', reviewerUserId: MOD });
    // Two publishRequest.updateMany calls: [0] the status flip, [1] the supersede.
    const supersede = mockWrite.appListingPublishRequest.updateMany.mock.calls[1][0] as {
      where: Record<string, unknown>;
    };
    expect(supersede.where).toMatchObject({
      appListingId: 'apl_ft',
      status: 'pending',
      kind: 'offsite',
      NOT: { id: 'alpr_ft' },
    });
  });

  it('onsite (defensive main-body) approve supersedes siblings scoped kind:onsite — not hard-coded offsite', async () => {
    stageFirstTimeApprove('onsite');
    await approveExternalRequest({ publishRequestId: 'alpr_ft', reviewerUserId: MOD });
    const supersede = mockWrite.appListingPublishRequest.updateMany.mock.calls[1][0] as {
      where: Record<string, unknown>;
    };
    expect(supersede.where).toMatchObject({
      appListingId: 'apl_ft',
      status: 'pending',
      kind: 'onsite',
      NOT: { id: 'alpr_ft' },
    });
  });
});

describe('mod queue procs — widened to kind IN (onsite, offsite), each row carries kind', () => {
  it('listPendingOffsiteRequests: where widens to both kinds, select carries kind, onsite rows surface with kind:onsite', async () => {
    mockRead.appListingPublishRequest.findMany.mockResolvedValue([
      {
        id: 'a',
        kind: 'onsite',
        slug: 'x',
        status: 'pending',
        appListingId: 'apl_s',
        appListing: {},
      },
      {
        id: 'b',
        kind: 'offsite',
        slug: 'y',
        status: 'pending',
        appListingId: 'apl_o',
        appListing: {},
      },
    ]);
    const res = await listPendingOffsiteRequests({});
    const call = mockRead.appListingPublishRequest.findMany.mock.calls[0][0] as {
      where: Record<string, unknown>;
      select: Record<string, unknown>;
    };
    expect(call.where).toMatchObject({ status: 'pending', kind: { in: ['onsite', 'offsite'] } });
    // The request kind is selected so PR-2 can badge the row.
    expect(call.select.kind).toBe(true);
    expect(res.items.map((r: { kind: string }) => r.kind)).toEqual(['onsite', 'offsite']);
  });

  it('🔴 every mod queue projects appListing.revisionOfId — the review drift panel’s only handle on the LIVE parent', async () => {
    // A revision request's `appListingId` IS the shadow id, so `revisionOfId` is the
    // ONLY way the review surface can reach the listing that is currently being
    // served. Drop it and `RevisionDriftSection` silently renders nothing: the mod is
    // back to approving a destructive screenshot replace with no before/after — the
    // gap this projection exists to close. Guarded on all three queues because the
    // history tabs render the same modal body.
    await listPendingOffsiteRequests({});
    await listApprovedOffsiteRequests({});
    await listRejectedOffsiteRequests({});
    const selects = mockRead.appListingPublishRequest.findMany.mock.calls.map(
      (c) =>
        (c[0] as { select: { appListing: { select: Record<string, unknown> } } }).select.appListing
          .select
    );
    expect(selects).toHaveLength(3);
    for (const select of selects) expect(select.revisionOfId).toBe(true);
  });

  it('🔴 every mod queue projects the listing MEDIA + METRIC and the row carries them', async () => {
    // The Plays and icon columns exist on all three tabs, so the projection has to be on
    // all three procs: a field present in one payload and absent in another renders an em
    // dash that reads as data rather than as a missing join.
    mockRead.appListingPublishRequest.findMany.mockResolvedValue([
      {
        id: 'a',
        kind: 'onsite',
        slug: 'x',
        status: 'pending',
        appListingId: 'apl_s',
        appListing: {
          kind: 'onsite',
          icon: { url: 'icon-uuid' },
          cover: { url: 'cover-uuid' },
          metric: { openCount: 318 },
        },
      },
    ]);
    for (const proc of [
      listPendingOffsiteRequests,
      listApprovedOffsiteRequests,
      listRejectedOffsiteRequests,
    ]) {
      const res = await proc({});
      const row = res.items[0] as {
        playCount: number | null;
        iconUrl: string | null;
        coverUrl: string | null;
        appListing: Record<string, unknown> | null;
      };
      expect(row.playCount).toBe(318);
      // CDN-transformed, not the raw `Image.url`.
      expect(row.iconUrl).toContain('icon-uuid');
      expect(row.coverUrl).toContain('cover-uuid');
      // The three derived relations are stripped. ⚠️ A DENYLIST, so these assertions cannot
      // see another key added to the select — that is what the exact select key-set
      // assertion below is for.
      for (const stripped of ['icon', 'cover', 'metric']) {
        expect(row.appListing, `appListing.${stripped} must not ship`).not.toHaveProperty(stripped);
      }
    }
    const selects = mockRead.appListingPublishRequest.findMany.mock.calls.map(
      (c) =>
        (c[0] as { select: { appListing: { select: Record<string, unknown> } } }).select.appListing
          .select
    );
    expect(selects).toHaveLength(3);
    for (const select of selects) {
      // `id` + `nsfwLevel` for the review's click-to-reveal (`reviewMedia`) — moderator-only.
      expect(select.icon).toEqual({
        select: { id: true, url: true, nsfwLevel: true, type: true },
      });
      expect(select.cover).toEqual({
        select: { id: true, url: true, nsfwLevel: true, type: true },
      });
      expect(select.metric).toEqual({ select: { openCount: true } });
      // The LISTING's kind — what `cardOpenCount` discriminates on.
      expect(select.kind).toBe(true);
      /**
       * 🔴 THE EXACT KEY SET, BECAUSE THE PAYLOAD STRIP IS A DENYLIST. The row-level
       * assertions above name the three relations that are removed, which a select gaining
       * another key satisfies — that key would then ship to the browser with nothing
       * reading on it. Pinning the
       * select is what turns a widening into a decision. This queue adds `kind`, `icon`,
       * `cover` and `metric`; the rest is `submissionSelect`'s.
       *
       * ⚠️ SCOPED TO THE NESTED `appListing` SELECT. A column added to `submissionSelect`'s
       * TOP level (beside `id`, `slug`, `changelog`) also ships with nothing reading on it,
       * and no arm here sees that half.
       */
      expect(Object.keys(select).sort()).toEqual([
        'category',
        'connectClient',
        'connectClientId',
        'connectRequestedScopes',
        'connectScopeJustifications',
        'contentRating',
        'cover',
        'externalUrl',
        'icon',
        'kind',
        'metric',
        'name',
        'revisionOfId',
        'status',
      ]);
    }
  });

  it('🔴 an OFF-SITE listing reads NULL plays, not the literal 0 its column carries', async () => {
    /**
     * 🔴 THE CANONICAL RULE, AND THIS QUEUE IS THE ONE PLACE BOTH KINDS MEET.
     * `app_listing_metrics.open_count` is `NOT NULL DEFAULT 0`, so an off-site listing
     * carries a literal `0` — and rendering it would claim "nobody has ever used this app"
     * about an app whose CTA is an external anchor nothing on-platform can count.
     * `cardOpenCount` returns `null` there.
     */
    mockRead.appListingPublishRequest.findMany.mockResolvedValue([
      {
        id: 'off',
        kind: 'offsite',
        slug: 'ext',
        status: 'pending',
        appListingId: 'apl_o',
        appListing: { kind: 'offsite', metric: { openCount: 0 } },
      },
      {
        id: 'on',
        kind: 'onsite',
        slug: 'hosted',
        status: 'pending',
        appListingId: 'apl_h',
        appListing: { kind: 'onsite', metric: { openCount: 0 } },
      },
    ]);
    const res = await listPendingOffsiteRequests({});
    expect(res.items[0].playCount, 'an off-site count is UNMEASURABLE, not zero').toBeNull();
    // POSITIVE CONTROL on the same page: an on-site listing nobody has opened is a real 0.
    expect(res.items[1].playCount, 'an on-site zero is a genuine zero').toBe(0);
  });

  it('a row with NO backing listing projects nulls rather than throwing', async () => {
    // A rejected/withdrawn row whose listing was deleted has `appListing: null`, and that
    // is the shape a naive `listing.metric.openCount` would 500 on.
    mockRead.appListingPublishRequest.findMany.mockResolvedValue([
      {
        id: 'a',
        kind: 'offsite',
        slug: 'x',
        status: 'rejected',
        appListingId: null,
        appListing: null,
      },
    ]);
    const res = await listRejectedOffsiteRequests({});
    expect(res.items[0]).toMatchObject({ playCount: null, iconUrl: null, coverUrl: null });
    expect(res.items[0].appListing).toBeNull();
  });

  it('an on-site listing with no METRIC ROW is a genuine zero, not unknown', async () => {
    // The other half of the canonical rule: a missing metric row means "no plays recorded
    // yet" ⇒ 0. Over-nulling here is what `cardOpenCount` warns about in capitals.
    mockRead.appListingPublishRequest.findMany.mockResolvedValue([
      {
        id: 'a',
        kind: 'onsite',
        slug: 'x',
        status: 'pending',
        appListingId: 'apl_a',
        appListing: { kind: 'onsite', metric: null },
      },
    ]);
    const res = await listPendingOffsiteRequests({});
    expect(res.items[0].playCount).toBe(0);
  });

  it('listApprovedOffsiteRequests + listRejectedOffsiteRequests both widen the kind filter', async () => {
    await listApprovedOffsiteRequests({});
    await listRejectedOffsiteRequests({});
    const approvedWhere = (
      mockRead.appListingPublishRequest.findMany.mock.calls[0][0] as {
        where: Record<string, unknown>;
      }
    ).where;
    const rejectedWhere = (
      mockRead.appListingPublishRequest.findMany.mock.calls[1][0] as {
        where: Record<string, unknown>;
      }
    ).where;
    expect(approvedWhere).toMatchObject({
      status: 'approved',
      kind: { in: ['onsite', 'offsite'] },
    });
    expect(rejectedWhere).toMatchObject({
      status: 'rejected',
      kind: { in: ['onsite', 'offsite'] },
    });
  });
});

/**
 * 🔴 PRODUCER LEDGER for `AppListingPublishRequest`.
 *
 * `offsite-listing.service` used to carry a one-sentence INVARIANT above
 * `REVIEWABLE_LISTING_KINDS`: *"the ONLY producer of a `kind='onsite'`
 * `AppListingPublishRequest` is `submitListingRevision` on an onsite SHADOW"*. Six
 * consumers of that constant reason from it, and it is what justifies
 * `listMySubmissions`'s unconditional `{ kind: 'onsite' }` OR-branch.
 *
 * It went FALSE — the owner-republish asset-review route mints a NON-SHADOW onsite
 * request — and the test named for it stayed green the whole time, because it asserted
 * only that `submitListingRevision` produces a well-shaped row. Proving one member of a
 * set is in it says nothing about whether the set has grown. So the shape assertion is
 * kept below (it pins the VALUES) and this ledger is added beside it to pin the
 * POPULATION: it enumerates every production site that creates a row in that table and
 * FAILS when the set GROWS (a producer added without a decision recorded) **or** SHRINKS
 * (one removed or renamed and the reasoning here went stale).
 *
 * ## 🔴 WHAT "CREATES A ROW" MEANS HERE, STATED SO THE SCAN CAN BE CHECKED AGAINST IT
 *
 * This sentence is the whole point of the guard, so the scan has to be as wide as the
 * sentence rather than as wide as whichever syntax the producers happened to use on the
 * day it was written. It first matched `appListingPublishRequest.create(` and nothing
 * else — which left it blind to two of the three ways this codebase can insert a row.
 * Demonstrated by execution: a file doing `…createMany({…})` and another doing
 * ``$executeRaw`INSERT INTO app_listing_publish_requests …` `` left the suite fully
 * green. A ledger that cannot see a new producer is worse than no ledger, because it
 * reads as coverage while providing none. So all three write routes are scanned
 * (`PRODUCER_PATTERNS`):
 *
 *   1. **Prisma client** — `appListingPublishRequest.{create,createMany,upsert}(`.
 *      `upsert` counts: its `create` branch mints a row. Matched against source with
 *      comments AND string literals stripped, because this codebase discusses these
 *      tables at length in prose and only real code is a producer.
 *   2. **Raw SQL** — `INSERT INTO [public.]app_listing_publish_requests`, case- and
 *      whitespace-insensitive, which covers `$executeRaw` / `$queryRaw` /
 *      `$executeRawUnsafe` and any other tagged-template or string SQL path.
 *   3. **Kysely** — `.insertInto('app_listing_publish_requests')`. Not hypothetical:
 *      `apps/auth`, `apps/creator-studio` and `apps/moderator` reach Postgres through
 *      Kysely and insert that way throughout, so a producer added in one of them would
 *      be written in this syntax rather than Prisma's.
 *
 * 🔴 Routes 2 and 3 are matched with string literals KEPT (`stripComments`, not
 * `stripCommentsAndStrings`) — the table name IS the string literal being looked for, so
 * the stronger stripper would blank the very thing under test. Comments are still
 * removed, so the long prose passages naming this table (e.g. the header of
 * `app-listing-history.service.ts`) cannot satisfy the scan.
 *
 * ## SCOPE, STATED AS LIMITS RATHER THAN LEFT IMPLIED
 *
 * - **Roots walked: `src/`, `apps/`, `packages/`, `scripts/`** — every repo root that
 *   holds non-test TypeScript, so a producer added outside `src/` is visible. (It used
 *   to scan `src/` only; nothing would have flagged an `apps/` producer.)
 * - **Test files are out of scope** — a test may construct any row for any reason. That
 *   is the `__tests__` / `__mocks__` / `test(s)/` / `*.test.*` / `*.spec.*` filter, and
 *   it is why the repo's `tests/` and `test/` roots are not walked at all.
 * - **This is a lexical scan, not a parser.** A model accessed through a computed key
 *   (`db[name].create(…)`) or SQL assembled from fragments would not be seen. Nothing in
 *   this table's write path does that today; if one starts, this comment is the warning
 *   that the ledger cannot follow it.
 */
const LISTING_REQUEST_PRODUCERS: Record<string, string> = {
  'src/server/services/blocks/offsite-listing.service.ts::submitExternalListing':
    "OFF-SITE only (`kind: 'offsite'`), NON-shadow — a first-time off-site store " +
    'submission, minted alongside the draft listing it targets.',
  'src/server/services/blocks/offsite-listing.service.ts::submitListingRevision':
    'BOTH kinds, always SHADOW (`revisionOfId` set on the target listing; the PARENT ' +
    'slug is denormalized onto the request). This is the producer the old invariant ' +
    'sentence named, and for on-site it was once the only one.',
  'src/server/services/blocks/offsite-moderation.service.ts::resetListingToPending':
    'OFF-SITE only, NON-shadow — the moderator reset. The ON-SITE reset is a different ' +
    'function (`resetOnsiteListingToPending`) and re-queues on `AppBlockPublishRequest`, ' +
    'which is why the on-site half of this table was shadow-only.',
  'src/server/services/blocks/offsite-moderation.service.ts::routeRepublishToReviewInTx':
    '🔴 THE SECOND ON-SITE PRODUCER, and the one that falsified the invariant. BOTH ' +
    'kinds (`kind: listing.kind`), NON-shadow — an owner republish whose assets differ ' +
    'from the recorded approval baseline. Any consumer that reads `kind:onsite` as ' +
    '"therefore a shadow revision" is wrong about this row; discriminate on ' +
    '`revisionOfId`, never on `kind`.',
};

/**
 * One WRITE ROUTE into `app_listing_publish_requests`. See the ledger header for why
 * there are three and why `keepStrings` differs between them.
 */
type ProducerPattern = { label: string; keepStrings: boolean; re: RegExp };

const PRODUCER_PATTERNS: ProducerPattern[] = [
  {
    label: 'prisma',
    keepStrings: false,
    re: /appListingPublishRequest\.(?:create|createMany|upsert)\(/g,
  },
  {
    label: 'raw-sql',
    keepStrings: true,
    re: /insert\s+into\s+(?:["'`]?public["'`]?\s*\.\s*)?["'`]?app_listing_publish_requests\b/gi,
  },
  {
    label: 'kysely',
    keepStrings: true,
    re: /\.insertInto\(\s*['"`]app_listing_publish_requests['"`]/g,
  },
];

describe('🔴 AppListingPublishRequest PRODUCER LEDGER — fails when the set grows or shrinks', () => {
  const ROOT = process.cwd();
  const walk = (dir: string, out: string[] = []): string[] => {
    for (const entry of readdirSync(dir)) {
      // Dot-dirs cover `.git`, `.next`, `.svelte-kit`, `.turbo` in one rule.
      if (entry === 'node_modules' || entry === 'dist' || entry.startsWith('.')) continue;
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full, out);
      else if (/\.tsx?$/.test(entry)) out.push(full);
    }
    return out;
  };
  /** Every repo root holding non-test TypeScript — see the header's SCOPE section. */
  const ROOTS = ['src', 'apps', 'packages', 'scripts'];
  const FILES = ROOTS.flatMap((r) => walk(join(ROOT, r)))
    .map((f) => relative(ROOT, f).split(sep).join('/'))
    .filter((f) => !/(^|\/)(__tests__|__mocks__|tests?)\/|\.(test|spec)\.tsx?$/.test(f));

  /** The enclosing top-level declaration for a match at `index` WITHIN `haystack`. */
  const enclosingFn = (haystack: string, index: number) => {
    const decls = [
      ...haystack
        .slice(0, index)
        .matchAll(/^(?:export )?(?:async )?function (\w+)|^(?:export )?const (\w+) = /gm),
    ];
    const last = decls[decls.length - 1];
    return last ? last[1] ?? last[2] : '<module scope>';
  };

  /**
   * `<file>::<enclosing top-level function>` for every producer site, over all three
   * write routes.
   *
   * 🔴 The two strippers return DIFFERENT-LENGTH text, so a match index is only
   * meaningful against the haystack it came from — `enclosingFn` is handed that same
   * haystack rather than a canonical one.
   */
  const scanSource = (file: string, source: string, patterns: ProducerPattern[]) => {
    // Comments AND string literals stripped: this codebase discusses these tables at
    // length in prose, and only real code is a producer.
    const codeOnly = stripCommentsAndStrings(source);
    // Comments only — for routes whose subject IS a string literal (a SQL table name).
    const stringsKept = stripComments(source);
    const found: string[] = [];
    for (const p of patterns) {
      const text = p.keepStrings ? stringsKept : codeOnly;
      for (const m of text.matchAll(p.re)) found.push(`${file}::${enclosingFn(text, m.index)}`);
    }
    return found;
  };

  const findProducers = (patterns: ProducerPattern[]) => {
    const found: string[] = [];
    for (const file of FILES) {
      found.push(...scanSource(file, readFileSync(join(ROOT, file), 'utf8'), patterns));
    }
    return [...new Set(found)].sort();
  };

  const PRODUCERS = findProducers(PRODUCER_PATTERNS);

  it('POSITIVE CONTROL: the scan enumerates a real population and can match', () => {
    // A broken walk, a wrong regex or a stripper that ate the file would make the ledger
    // assertion vacuously true. Prove the instrument works before reading its verdict.
    expect(FILES.length).toBeGreaterThan(500);
    expect(FILES).toContain('src/server/services/blocks/offsite-listing.service.ts');
    expect(PRODUCERS.length).toBeGreaterThan(1);
    // 🔴 The widened roots must actually be WALKED, or widening them is decorative and
    // the header's scope claim is false. `src/` alone would satisfy every line above.
    for (const root of ROOTS) {
      expect(FILES.some((f) => f.startsWith(`${root}/`))).toBe(true);
    }
  });

  it('POSITIVE CONTROL: each write route can match the syntax it claims to cover', () => {
    // 🔴 Routes 2 and 3 have ZERO hits in the real tree, and a route wired to nothing is
    // indistinguishable from a route that is merely unused. Feed each one source it MUST
    // match, through the same code path the file scan uses.
    const samples: Record<string, string> = {
      prisma: 'await dbWrite.appListingPublishRequest.createMany({ data: [] });',
      'raw-sql': 'await dbWrite.$executeRaw`\n  INSERT INTO app_listing_publish_requests (id)\n`;',
      kysely: "await db.insertInto('app_listing_publish_requests').values(row).execute();",
    };
    for (const p of PRODUCER_PATTERNS) {
      expect(scanSource('f.ts', samples[p.label], [p])).toHaveLength(1);
    }
    // …and the union really is wider than the original single-syntax scan: the two
    // routes that were blind spots are matched by NEITHER of the other two patterns.
    const prismaOnly = PRODUCER_PATTERNS.filter((p) => p.label === 'prisma');
    expect(scanSource('f.ts', samples['raw-sql'], prismaOnly)).toEqual([]);
    expect(scanSource('f.ts', samples.kysely, prismaOnly)).toEqual([]);
    expect(scanSource('f.ts', samples.prisma, [PRODUCER_PATTERNS[1]])).toEqual([]);
  });

  it('NEGATIVE CONTROL: prose about these tables is not a producer, on any route', () => {
    // The false-positive direction of the widening. The `keepStrings` routes deliberately
    // scan string literals, so the ONLY thing keeping the many paragraphs that discuss
    // this table out of the ledger is comment-stripping. Prove that for all three routes
    // — and prove the sample is discriminating by running the SAME three lines as bare
    // code, where all three must match. A control that matches nothing in both arms
    // would attribute nothing.
    const lines = [
      'await dbWrite.appListingPublishRequest.upsert({ where: w, create: c, update: u });',
      'await dbWrite.$executeRawUnsafe("INSERT INTO app_listing_publish_requests (id) …");',
      "await db.insertInto('app_listing_publish_requests').values(row).execute();",
    ];
    expect(scanSource('bare.ts', lines.join('\n'), PRODUCER_PATTERNS)).toHaveLength(3);

    const asBlockComment = ['/**', ...lines.map((l) => ` * ${l}`), ' */'].join('\n');
    const asLineComments = lines.map((l) => `// ${l}`).join('\n');
    expect(scanSource('doc.ts', asBlockComment, PRODUCER_PATTERNS)).toEqual([]);
    expect(scanSource('doc.ts', asLineComments, PRODUCER_PATTERNS)).toEqual([]);
  });

  it('NEGATIVE CONTROL: a definitely-absent producer matches nothing', () => {
    expect(
      findProducers([
        {
          label: 'absent',
          keepStrings: false,
          re: /appListingPublishRequestNoSuchTable\.create\(/g,
        },
        {
          label: 'absent-raw',
          keepStrings: true,
          re: /insert\s+into\s+app_listing_publish_requests_no_such_table\b/gi,
        },
      ])
    ).toEqual([]);
  });

  it('🔴 the producer set is EXACTLY the ledger', () => {
    expect(PRODUCERS).toEqual(Object.keys(LISTING_REQUEST_PRODUCERS).sort());
  });

  it('🔴 the on-site half is NO LONGER shadow-only — at least two producers can emit kind:onsite', () => {
    // The claim the stale sentence made, stated so it can be checked: a producer emits
    // on-site rows when it writes `kind: 'onsite'` or forwards a listing's own kind.
    const onsiteCapable = Object.keys(LISTING_REQUEST_PRODUCERS).filter((k) =>
      /BOTH kinds/.test(LISTING_REQUEST_PRODUCERS[k])
    );
    expect(onsiteCapable.sort()).toEqual([
      'src/server/services/blocks/offsite-listing.service.ts::submitListingRevision',
      'src/server/services/blocks/offsite-moderation.service.ts::routeRepublishToReviewInTx',
    ]);
  });

  it('🔴 `routeRepublishToReviewInTx` really does forward the listing kind (not a hardcoded offsite)', () => {
    // The ledger entry above is prose; this is the code it describes. Without it the
    // ledger could record a producer that does not actually reach the on-site half.
    const code = stripCommentsAndStrings(
      readFileSync(join(ROOT, 'src/server/services/blocks/offsite-moderation.service.ts'), 'utf8')
    );
    const fnStart = code.indexOf('function routeRepublishToReviewInTx');
    expect(fnStart).toBeGreaterThan(-1); // the ledger key must still name a real function
    const body = code.slice(fnStart);
    const create = body.slice(body.indexOf('appListingPublishRequest.create('));
    expect(create.slice(0, 400)).toContain('kind: listing.kind');
    // …and the sibling that is genuinely off-site-only still hardcodes it, so the
    // assertion above is discriminating rather than matching any create in the file.
    // 🔴 Read from the RAW source here, not the stripped copy: the value under test IS a
    // string literal, and `stripCommentsAndStrings` blanks it to `kind:  ,` — asserting
    // against the stripped text would be asserting the stripper's output.
    const raw = readFileSync(
      join(ROOT, 'src/server/services/blocks/offsite-moderation.service.ts'),
      'utf8'
    );
    const reset = raw.slice(raw.indexOf('async function resetListingToPending'));
    const resetCreate = reset.slice(reset.indexOf('appListingPublishRequest.create('));
    expect(resetCreate.slice(0, 400)).toContain("kind: 'offsite'");
  });
});

describe('the shape of a kind:onsite AppListingPublishRequest minted by submitListingRevision', () => {
  it('submitListingRevision on an onsite shadow mints a kind:onsite request targeting the shadow (revisionOfId set)', async () => {
    // The shadow: a draft revision of an approved onsite parent (revisionOfId set).
    mockRead.appListing.findUnique.mockResolvedValue({
      id: 'apl_shadow',
      kind: 'onsite',
      status: 'draft',
      userId: CALLER,
      revisionOfId: 'apl_parent', // ⇐ a SHADOW, never a top-level listing
      externalUrl: null,
      iconId: 99,
      coverId: 88,
      revisionOf: { slug: 'my-app', status: 'approved' },
    });
    // Asset-complete (dbWrite screenshot count) + no open request yet.
    mockWrite.appListingScreenshot.count.mockResolvedValue(1);
    mockRead.appListingPublishRequest.findFirst.mockResolvedValue(null);

    const res = await submitListingRevision({ shadowId: 'apl_shadow', userId: CALLER });
    expect(res).toMatchObject({ shadowId: 'apl_shadow', slug: 'my-app' });

    const created = mockWrite.appListingPublishRequest.create.mock.calls[0][0].data as Record<
      string,
      unknown
    >;
    // 🔴 the request is kind:onsite AND points at the SHADOW — so widening the queue
    // gates to include onsite surfaces exactly media revisions, nothing else.
    expect(created.kind).toBe('onsite');
    expect(created.appListingId).toBe('apl_shadow');
    // The public PARENT slug is denormalized so the queue reads the live slug.
    expect(created.slug).toBe('my-app');
    expect(created.status).toBe('pending');
    // 🔴 …and the listing-edit impersonation check is started for exactly that request.
    expect(mockStartEditCheck).toHaveBeenCalledTimes(1);
    expect(mockStartEditCheck).toHaveBeenCalledWith(created.id);
  });

  it('a failing impersonation-check start never fails the submit', async () => {
    mockRead.appListing.findUnique.mockResolvedValue({
      id: 'apl_shadow',
      kind: 'onsite',
      status: 'draft',
      userId: CALLER,
      revisionOfId: 'apl_parent',
      externalUrl: null,
      iconId: 99,
      coverId: 88,
      revisionOf: { slug: 'my-app', status: 'approved' },
    });
    mockWrite.appListingScreenshot.count.mockResolvedValue(1);
    mockStartEditCheck.mockRejectedValue(new Error('boom'));
    await expect(
      submitListingRevision({ shadowId: 'apl_shadow', userId: CALLER })
    ).resolves.toMatchObject({ shadowId: 'apl_shadow' });
  });
});

describe('listPendingOffsiteRequests — the listing-edit impersonation summary', () => {
  const rows = [
    {
      id: 'a',
      kind: 'onsite',
      slug: 'x',
      status: 'pending',
      appListingId: 'apl_s',
      appListing: {},
    },
    {
      id: 'b',
      kind: 'offsite',
      slug: 'y',
      status: 'pending',
      appListingId: 'apl_o',
      appListing: {},
    },
  ];

  it('🔴 attaches each row its summary (null where there is none)', async () => {
    mockRead.appListingPublishRequest.findMany.mockResolvedValue(rows);
    const summary = { status: 'complete', flagging: 1, titles: ['t'] };
    mockQueueChecks.mockResolvedValue(new Map([['a', summary]]));
    const res = await listPendingOffsiteRequests({});
    expect(mockQueueChecks).toHaveBeenCalledWith([
      expect.objectContaining({ id: 'a', appListingId: 'apl_s' }),
      expect.objectContaining({ id: 'b', appListingId: 'apl_o' }),
    ]);
    expect(
      res.items.map((r: { id: string; listingEditCheck?: unknown }) => [r.id, r.listingEditCheck])
    ).toEqual([
      ['a', summary],
      ['b', null],
    ]);
  });

  it('🔴 a failed summary read leaves the queue items intact', async () => {
    mockRead.appListingPublishRequest.findMany.mockResolvedValue(rows);
    mockQueueChecks.mockRejectedValue(new Error('kv down'));
    const res = await listPendingOffsiteRequests({});
    expect(res.items.map((r: { id: string; kind: string }) => [r.id, r.kind])).toEqual([
      ['a', 'onsite'],
      ['b', 'offsite'],
    ]);
    expect(
      res.items.every((r: { listingEditCheck?: unknown }) => r.listingEditCheck === null)
    ).toBe(true);
  });
});
