import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as FliptClient from '~/server/flipt/client';
import type * as LoggingClient from '~/server/logging/client';
import type * as AppListingRating from '~/server/services/blocks/app-listing-rating';
import { TRPCError } from '@trpc/server';

import { NsfwLevel } from '~/server/common/enums';

import {
  OffsiteModerationError,
  claimListing,
  delistListing,
  dismissReport,
  listModerationEvents,
  listMyListingModerationEvents,
  purgeListing,
  relistListing,
  republishOwnListing,
  resetListingToPending,
  resolveReport,
  retryConnectOfflineCut,
  unpublishOwnListing,
} from '~/server/services/blocks/offsite-moderation.service';
import type * as AppDeveloperTermsService from '~/server/services/blocks/app-developer-terms.service';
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
 * W13 P3b PR3 — off-site moderation ACTION service tests (delist / relist / purge
 * / resolve / dismiss + the moderation-history read). All DB deps are mocked — no
 * real Prisma. `dbWrite.$transaction` runs its callback against the SAME `dbWrite`
 * mock (the tx client), so a test asserts the exact status-guarded writes + that a
 * guarded 0-count throws BEFORE any audit event is written (zero events on a
 * guarded mutation), and that purge writes its event BEFORE the delete.
 */

type WriteMock = {
  $transaction: ReturnType<typeof vi.fn>;
  $queryRaw: ReturnType<typeof vi.fn>;
  $executeRaw: ReturnType<typeof vi.fn>;
  appListing: {
    updateMany: ReturnType<typeof vi.fn>;
    deleteMany: ReturnType<typeof vi.fn>;
    // purge + claim + reset + owner actions re-read the snapshot on the PRIMARY in-tx.
    findUnique: ReturnType<typeof vi.fn>;
    // retryConnectOfflineCut reads the client's other listings on the PRIMARY.
    findMany: ReturnType<typeof vi.fn>;
  };
  // On-site delist/relist flip the backing AppBlock's status in the same tx.
  appBlock: {
    updateMany: ReturnType<typeof vi.fn>;
    findUnique: ReturnType<typeof vi.fn>;
    count: ReturnType<typeof vi.fn>;
  };
  // Suspending a block deletes its OAuth client's app tokens in the same tx.
  apiKey: { findMany: ReturnType<typeof vi.fn>; deleteMany: ReturnType<typeof vi.fn> };
  appListingModerationEvent: {
    create: ReturnType<typeof vi.fn>;
    // republish reads the LATEST event on the primary inside the tx.
    findFirst: ReturnType<typeof vi.fn>;
  };
  appListingReport: {
    updateMany: ReturnType<typeof vi.fn>;
    // Spied ONLY so the removal guard can assert republish files no advisory report —
    // an earlier revision of the rating change queued one for over-rated on-site media.
    create: ReturnType<typeof vi.fn>;
  };
  // claim validates the target owner on the primary inside the tx.
  user: { findUnique: ReturnType<typeof vi.fn> };
  // claim NEVER writes this (submitter preserved); reset CREATES a fresh pending request.
  appListingPublishRequest: {
    updateMany: ReturnType<typeof vi.fn>;
    create: ReturnType<typeof vi.fn>;
    // purge reads whether an approved request ever pointed at the listing.
    findFirst: ReturnType<typeof vi.fn>;
  };
  // relist/republish now re-read attached assets on the primary for the go-live
  // scan-clean gate (assertAssetsScanClean).
  appListingScreenshot: { findMany: ReturnType<typeof vi.fn> };
  image: { findMany: ReturnType<typeof vi.fn> };
  // 🔴 claim's SEAT REMEDIATION, in the same tx as the reassign: the impersonator's
  // seats/invites are deleted and their pending transfer is cancelled, each recorded as
  // an AppOwnershipEvent.
  appCollaborator: { findMany: ReturnType<typeof vi.fn>; deleteMany: ReturnType<typeof vi.fn> };
  appOwnershipTransfer: { updateMany: ReturnType<typeof vi.fn> };
  appOwnershipEvent: { create: ReturnType<typeof vi.fn> };
};
type ReadMock = {
  // findMany: a takedown checks the client's OTHER approved listings for a declaration.
  appListing: { findUnique: ReturnType<typeof vi.fn>; findMany: ReturnType<typeof vi.fn> };
  appListingReport: { findUnique: ReturnType<typeof vi.fn> };
  appListingModerationEvent: { findMany: ReturnType<typeof vi.fn> };
  // The OUT-OF-TX table-presence probe. A missing-table error here means the
  // manual-apply migration has not landed, and the remediation is skipped entirely.
  appCollaborator: { count: ReturnType<typeof vi.fn> };
};

const { mockRead, mockWrite, mockNotify, ids } = vi.hoisted(() => {
  const write: WriteMock = {
    $transaction: vi.fn(),
    $queryRaw: vi.fn(async (..._a: unknown[]): Promise<unknown> => []),
    $executeRaw: vi.fn(async (..._a: unknown[]): Promise<unknown> => 0),
    appListing: {
      updateMany: vi.fn(async () => ({ count: 1 })),
      deleteMany: vi.fn(async () => ({ count: 1 })),
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async (): Promise<unknown[]> => []),
    },
    appBlock: {
      updateMany: vi.fn(async () => ({ count: 1 })),
      // Restoring a block reads its slug to check the app's open review holds.
      findUnique: vi.fn(async () => ({
        blockId: 'held-app',
        appId: 'appblk-held-app',
        status: 'suspended',
      })),
      count: vi.fn(async () => 0),
    },
    apiKey: {
      findMany: vi.fn(async () => [{ userId: 7 }, { userId: 7 }, { userId: 8 }]),
      deleteMany: vi.fn(async () => ({ count: 3 })),
    },
    appListingModerationEvent: {
      create: vi.fn(async (a: { data: unknown }) => a.data),
      findFirst: vi.fn(async () => null),
    },
    appListingReport: {
      updateMany: vi.fn(async () => ({ count: 1 })),
      create: vi.fn(async (a: { data: unknown }) => a.data),
    },
    user: { findUnique: vi.fn(async () => ({ id: 1 })) },
    appListingPublishRequest: {
      updateMany: vi.fn(async () => ({ count: 1 })),
      create: vi.fn(async (a: { data: unknown }) => a.data),
      findFirst: vi.fn(async (): Promise<unknown> => null),
    },
    // Default: no screenshots + every queried image `Scanned` → the go-live scan-clean
    // gate is a no-op for a normally-scanned listing. A scan-gate test overrides these.
    appListingScreenshot: { findMany: vi.fn(async () => []) },
    image: {
      findMany: vi.fn(async (args: { where?: { id?: { in?: number[] } } }) =>
        (args?.where?.id?.in ?? []).map((id) => ({ id, ingestion: 'Scanned' }))
      ),
    },
    // claim's seat remediation, in the same tx as the reassign.
    appCollaborator: {
      findMany: vi.fn(async (..._a: unknown[]): Promise<unknown[]> => []),
      deleteMany: vi.fn(async () => ({ count: 0 })),
    },
    appOwnershipTransfer: { updateMany: vi.fn(async () => ({ count: 0 })) },
    appOwnershipEvent: { create: vi.fn(async (a: { data: unknown }) => a.data) },
  };
  // The tx client is the write mock itself, so tx.* calls land on the same spies.
  write.$transaction.mockImplementation(async (cb: (tx: WriteMock) => Promise<unknown>) =>
    cb(write)
  );
  const read: ReadMock = {
    appListing: { findUnique: vi.fn(async () => null), findMany: vi.fn(async () => []) },
    appListingReport: { findUnique: vi.fn(async () => null) },
    appListingModerationEvent: { findMany: vi.fn(async () => []) },
    appCollaborator: { count: vi.fn(async () => 0) },
  };
  return {
    mockRead: read,
    mockWrite: write,
    mockNotify: vi.fn(async () => undefined),
    ids: { n: 0 },
  };
});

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
const { mockRevokeOrchestratorTokens, mockDeleteAuthSubject } = vi.hoisted(() => ({
  mockRevokeOrchestratorTokens: vi.fn(async (_a: { userId: number }) => undefined),
  mockDeleteAuthSubject: vi.fn(async (_a: unknown) => undefined),
}));
// Flipt (a process boundary): every flag off unless a test turns one on, as the real client reads
// an unconfigured Flipt.
// `failing` makes evaluating that one flag reject, as an unreachable Flipt would.
const flipt = vi.hoisted(() => ({ on: new Set<string>(), failing: new Set<string>() }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: async (key: string) => {
    if (flipt.failing.has(key)) throw new Error(`flipt unreachable: ${key}`);
    return flipt.on.has(key);
  },
}));
// Axiom (a process boundary): spied so a test can read which events were logged.
const { mockLogToAxiom } = vi.hoisted(() => ({
  mockLogToAxiom: vi.fn(async (..._a: unknown[]): Promise<void> => undefined),
}));
vi.mock('~/server/logging/client', async (importOriginal) => ({
  ...(await importOriginal<typeof LoggingClient>()),
  logToAxiom: (...a: unknown[]) => mockLogToAxiom(...a),
}));
vi.mock('~/server/services/orchestrator/civitai', () => ({
  revokeCivitaiUserTokens: mockRevokeOrchestratorTokens,
}));
vi.mock('~/server/http/orchestrator/api-key-spend', () => ({
  deleteAuthSubject: mockDeleteAuthSubject,
}));
vi.mock('~/server/utils/app-block-ids', () => ({
  newAppListingReportId: () => `alrp_test_${++ids.n}`,
  newAppListingModerationEventId: () => `alme_test_${++ids.n}`,
  newAppListingPublishRequestId: () => `alpr_test_${++ids.n}`,
  // claim's seat remediation writes AppOwnershipEvents through `recordOwnershipEvent`.
  newAppOwnershipEventId: () => `aoe_test_${++ids.n}`,
}));
// LIVE UNPUBLISH (`app-blocks-live-unpublish`): what the takedown and relist paths hand the shared
// static server. Its own behaviour (flag, Jobs, readiness list) is pinned in
// live-unpublish.service.test.ts.
const live = vi.hoisted(() => ({
  takeDown: vi.fn(async (_slug: string): Promise<{ liveNote?: string }> => ({})),
  restore: vi.fn(async (_input: { slug: string; appBlockId: string }) => 'restored' as const),
}));
vi.mock('~/server/services/blocks/live-unpublish.service', () => ({
  takeDownLiveApp: async (slug: string) => (await live.takeDown(slug)) ?? {},
  restoreLiveAppSoon: (input: { slug: string; appBlockId: string }) => {
    void Promise.resolve(live.restore(input)).catch(() => undefined);
  },
}));
// Assert owner-notification emission without pulling the notifications client graph.
vi.mock('~/server/services/blocks/app-listing-notify', () => ({
  notifyAppListingOwner: mockNotify,
}));

const REVIEWER = 1001;
const APP_ID = 'apl_target';
const SLUG = 'cool-app';
const REPORT_ID = 'alrp_r1';
const GOOD_REASON = 'impersonates a real vendor';

const OWNER = 500;
const BLOCK_ID = 'blk_backing';
/** A valid https destination — what makes an off-site listing publishable. */
const EXTERNAL_URL = 'https://cool.app';

/**
 * Replica classify shape — carries userId + name + appBlockId (dual-action classify).
 *
 * 🔴 `externalUrl` is part of the fixture because relist/republish are GO-LIVE
 * transitions and now run the off-site actionability gate: an off-site listing with
 * no https destination would render a store button with nothing to click and is
 * refused. A fixture without a URL does not represent a publishable off-site
 * listing at all, so the default carries one; the tests that exercise the gate
 * override it explicitly.
 */
function offsiteListing(status: string, kind = 'offsite') {
  return {
    id: APP_ID,
    kind,
    status,
    slug: SLUG,
    name: 'Cool App',
    userId: OWNER,
    appBlockId: null,
    // Purge's predicate reads `revisionOfId` (a shadow revision must never be purgeable
    // through the on-site arm) — a fixture that left it `undefined` would be asserting
    // against a shape the DB cannot produce.
    revisionOfId: null,
    externalUrl: EXTERNAL_URL,
    connectClientId: null,
  };
}
/** An on-site listing carries a backing AppBlock id (dual-table flip target). */
function onsiteListing(status: string) {
  return {
    id: APP_ID,
    kind: 'onsite',
    status,
    slug: SLUG,
    name: 'Cool App',
    userId: OWNER,
    appBlockId: BLOCK_ID,
    // On-site listings never carry an off-site destination; the gate skips them.
    externalUrl: null,
    connectClientId: null,
  };
}

beforeEach(() => {
  ids.n = 0;
  vi.clearAllMocks();
  mockWrite.$transaction.mockImplementation(async (cb: (tx: WriteMock) => Promise<unknown>) =>
    cb(mockWrite)
  );
  mockWrite.appListing.updateMany.mockResolvedValue({ count: 1 });
  mockWrite.appListing.deleteMany.mockResolvedValue({ count: 1 });
  mockWrite.appBlock.updateMany.mockResolvedValue({ count: 1 });
  mockWrite.appBlock.findUnique.mockResolvedValue({
    blockId: 'held-app',
    appId: 'appblk-held-app',
    status: 'suspended',
  });
  mockWrite.appBlock.count.mockResolvedValue(0);
  mockWrite.apiKey.findMany.mockResolvedValue([{ userId: 7 }, { userId: 7 }, { userId: 8 }]);
  mockWrite.apiKey.deleteMany.mockResolvedValue({ count: 3 });
  mockWrite.$queryRaw.mockImplementation(async () => []);
  // Default the in-tx purge primary read to a valid offsite listing (overridden
  // per-test where the snapshot status is load-bearing).
  mockWrite.appListing.findUnique.mockResolvedValue(offsiteListing('removed'));
  mockWrite.appListing.findMany.mockResolvedValue([]);
  mockWrite.appListingModerationEvent.create.mockImplementation(
    async (a: { data: unknown }) => a.data
  );
  mockWrite.appListingModerationEvent.findFirst.mockResolvedValue(null);
  mockWrite.appListingReport.updateMany.mockResolvedValue({ count: 1 });
  // claim: default the target-owner lookup to a real user + the reassign to 1 row.
  mockWrite.user.findUnique.mockResolvedValue({ id: 42 });
  mockWrite.appListingPublishRequest.updateMany.mockResolvedValue({ count: 1 });
  mockWrite.appListingPublishRequest.create.mockImplementation(
    async (a: { data: unknown }) => a.data
  );
  mockWrite.appListingPublishRequest.findFirst.mockResolvedValue(null);
  mockRead.appListing.findUnique.mockResolvedValue(null);
  mockRead.appListingReport.findUnique.mockResolvedValue(null);
  mockRead.appListingModerationEvent.findMany.mockResolvedValue([]);
  // Default: the collaborator tables EXIST (post-migration) and hold nothing.
  mockRead.appCollaborator.count.mockResolvedValue(0);
  mockWrite.appCollaborator.findMany.mockResolvedValue([]);
  mockWrite.appCollaborator.deleteMany.mockResolvedValue({ count: 0 });
  mockWrite.appOwnershipTransfer.updateMany.mockResolvedValue({ count: 0 });
  mockWrite.appOwnershipEvent.create.mockImplementation(async (a: { data: unknown }) => a.data);
  mockNotify.mockResolvedValue(undefined);
});

// ---------------------------------------------------------------------------
// delistListing
// ---------------------------------------------------------------------------

describe('delistListing — a moderator takedown of a CONNECT listing cuts offline access', () => {
  const connectListing = () => ({ ...offsiteListing('approved'), connectClientId: 'oc_connect' });
  /** A row of the client's listings as the sibling read selects it. */
  const clientListing = (r: {
    id: string;
    status: string;
    connectScopeJustifications?: unknown;
  }) => ({
    kind: 'offsite',
    revisionOfId: null,
    connectScopeJustifications: null,
    ...r,
  });
  // Through `deleteApiKeys`: its delete is `{ AND: [where, { id: { in } }] }`.
  const refreshDeletes = () =>
    mockWrite.apiKey.deleteMany.mock.calls.filter((c) =>
      JSON.stringify(c[0]).includes('"type":"Refresh"')
    );
  beforeEach(() => {
    flipt.on.clear();
    flipt.failing.clear();
    mockRead.appListing.findMany.mockResolvedValue([]);
    mockWrite.apiKey.findMany.mockResolvedValue([
      { id: 501, key: 'h1', userId: 11 },
      { id: 502, key: 'h2', userId: 12 },
      { id: 503, key: 'h3', userId: 11 },
    ]);
  });

  it('🔴 flag on: deletes the client’s Refresh rows through deleteApiKeys, expiring each holder’s orchestrator auth once, after the commit', async () => {
    flipt.on.add('oauth-offline-grant');
    mockRead.appListing.findUnique.mockResolvedValueOnce(connectListing());
    const order: string[] = [];
    mockWrite.$transaction.mockImplementationOnce(
      async (cb: (tx: WriteMock) => Promise<unknown>) => {
        const out = await cb(mockWrite);
        order.push('commit');
        return out;
      }
    );
    mockWrite.apiKey.deleteMany.mockImplementation(async () => {
      order.push('delete-refresh');
      return { count: 3 };
    });
    mockRevokeOrchestratorTokens.mockImplementation(async ({ userId }: { userId: number }) => {
      order.push(`orchestrator:${userId}`);
    });
    await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(refreshDeletes().map((c) => c[0])).toEqual([
      {
        where: {
          AND: [{ type: 'Refresh', clientId: 'oc_connect' }, { id: { in: [501, 502, 503] } }],
        },
      },
    ]);
    // One expiry per distinct holder (11 held two tokens), after the delete.
    expect(order[0]).toBe('commit');
    expect(order[1]).toBe('delete-refresh');
    expect(order.slice(2).sort()).toEqual(['orchestrator:11', 'orchestrator:12']);
  });

  it('🔴 NOT cut when another approved listing on the same client still declares offline access', async () => {
    flipt.on.add('oauth-offline-grant');
    mockRead.appListing.findUnique.mockResolvedValueOnce(connectListing());
    mockRead.appListing.findMany.mockResolvedValue([
      clientListing({ id: APP_ID, status: 'approved' }),
      clientListing({
        id: 'apl_other',
        status: 'approved',
        connectScopeJustifications: { offline_access: 'the other listing syncs nightly' },
      }),
    ]);
    await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(refreshDeletes()).toEqual([]);
    expect(mockRevokeOrchestratorTokens).not.toHaveBeenCalled();
  });

  it('cut when the other approved listings do NOT declare it', async () => {
    flipt.on.add('oauth-offline-grant');
    mockRead.appListing.findUnique.mockResolvedValueOnce(connectListing());
    mockRead.appListing.findMany.mockResolvedValue([
      clientListing({
        id: 'apl_other',
        status: 'approved',
        connectScopeJustifications: { ModelsWrite: 'uploads' },
      }),
    ]);
    await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(refreshDeletes()).toHaveLength(1);
  });

  // The cut runs after the takedown commits and must never throw: whatever fails in it, the delist
  // stands and the failure is logged.
  describe('🔴 a failing cut never undoes or fails the takedown', () => {
    const delistWithCommitOrder = async () => {
      const order: string[] = [];
      mockWrite.$transaction.mockImplementationOnce(
        async (cb: (tx: WriteMock) => Promise<unknown>) => {
          const out = await cb(mockWrite);
          order.push('commit');
          return out;
        }
      );
      mockLogToAxiom.mockImplementation(async (...a: unknown[]) => {
        const name = (a[0] as { name?: string } | undefined)?.name;
        if (name) order.push(name);
      });
      const res = await delistListing({
        input: { appListingId: APP_ID, reason: GOOD_REASON },
        reviewerUserId: REVIEWER,
      });
      return { res, order };
    };

    it.each([
      [
        'the sibling read rejects',
        () => mockRead.appListing.findMany.mockRejectedValue(new Error('replica down')),
        'replica down',
        { offlineCut: { outcome: 'failed' } },
      ],
      [
        'the refresh-key delete rejects',
        () => mockWrite.apiKey.deleteMany.mockRejectedValue(new Error('delete failed')),
        'delete failed',
        { offlineCut: { outcome: 'failed' } },
      ],
      // An unreadable flag is NOT a failed cut: whether the feature is on is unknown, so the
      // result carries nothing and no history row is written (see the event tests below).
      [
        'the flag evaluation rejects',
        () => flipt.failing.add('oauth-offline-grant'),
        'flipt unreachable: oauth-offline-grant',
        {},
      ],
    ])(
      '%s → the delist still resolves as removed, committed, then the failure is logged',
      async (_l, fail, message, extra) => {
        flipt.on.add('oauth-offline-grant');
        mockRead.appListing.findUnique.mockResolvedValueOnce(connectListing());
        fail();
        const { res, order } = await delistWithCommitOrder();
        expect(res).toEqual({ appListingId: APP_ID, status: 'removed', ...extra });
        expect(mockWrite.appListing.updateMany).toHaveBeenCalledWith(
          expect.objectContaining({ data: { status: 'removed' } })
        );
        const failedLogs = mockLogToAxiom.mock.calls.filter(
          (c) => (c[0] as { name?: string }).name === 'app-listing.takedown.offline-cut-failed'
        );
        expect(failedLogs).toHaveLength(1);
        expect(failedLogs[0][0]).toMatchObject({
          payload: { clientId: 'oc_connect', message },
        });
        expect(order.indexOf('commit')).toBeGreaterThanOrEqual(0);
        expect(order.indexOf('commit')).toBeLessThan(
          order.indexOf('app-listing.takedown.offline-cut-failed')
        );
      }
    );
  });

  it('flag off: a takedown is unchanged — no refresh token is touched', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(connectListing());
    await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(refreshDeletes()).toEqual([]);
  });

  it('an external-link listing (no OAuth client) has nothing to cut', async () => {
    flipt.on.add('oauth-offline-grant');
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
    await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(refreshDeletes()).toEqual([]);
  });

  it('🔴 an OWNER unpublish of the same connect listing does NOT cut (its chains only stop sliding)', async () => {
    flipt.on.add('oauth-offline-grant');
    mockWrite.appListing.findUnique.mockResolvedValueOnce({
      userId: OWNER,
      status: 'approved',
      kind: 'offsite',
      slug: SLUG,
      name: 'Cool App',
      appBlockId: null,
      externalUrl: EXTERNAL_URL,
      connectClientId: 'oc_connect',
    });
    const res = await unpublishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
    expect(res).toEqual({ appListingId: APP_ID, status: 'removed' });
    expect(refreshDeletes()).toEqual([]);
    expect(mockRevokeOrchestratorTokens).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// The offline-access cut, recorded in the moderation history, and its retry
// ---------------------------------------------------------------------------

/** The `offline-cut*` rows written, by their `data`. */
const cutEvents = () =>
  mockWrite.appListingModerationEvent.create.mock.calls
    .map((c) => (c[0] as { data: Record<string, unknown> }).data)
    .filter((d) => String(d.action).startsWith('offline-cut'));
const refreshDeleteCalls = () =>
  mockWrite.apiKey.deleteMany.mock.calls.filter((c) =>
    JSON.stringify(c[0]).includes('"type":"Refresh"')
  );
const CLIENT = 'oc_connect_7';
const RETRY_MOD = 2002;

describe('delistListing — the offline-access cut is recorded in the moderation history', () => {
  const connectListing = () => ({ ...offsiteListing('approved'), connectClientId: CLIENT });
  beforeEach(() => {
    flipt.on.clear();
    flipt.failing.clear();
    mockRead.appListing.findMany.mockResolvedValue([]);
    mockWrite.apiKey.findMany.mockResolvedValue([
      { id: 601, key: 'k1', userId: 21 },
      { id: 602, key: 'k2', userId: 22 },
    ]);
    mockWrite.apiKey.deleteMany.mockResolvedValue({ count: 7 });
  });

  it('🔴 a FAILED cut writes one offline-cut-failed row AFTER the commit, with the client and the error', async () => {
    flipt.on.add('oauth-offline-grant');
    mockRead.appListing.findUnique.mockResolvedValueOnce(connectListing());
    const order: string[] = [];
    mockWrite.$transaction.mockImplementationOnce(
      async (cb: (tx: WriteMock) => Promise<unknown>) => {
        const out = await cb(mockWrite);
        order.push('commit');
        return out;
      }
    );
    mockWrite.apiKey.deleteMany.mockRejectedValue(new Error('refresh delete exploded'));
    mockWrite.appListingModerationEvent.create.mockImplementation(
      async (a: { data: { action: string } }) => {
        order.push(`event:${a.data.action}`);
        return a.data;
      }
    );
    const res = await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({
      appListingId: APP_ID,
      status: 'removed',
      offlineCut: { outcome: 'failed' },
    });
    expect(cutEvents()).toEqual([
      {
        id: expect.stringMatching(/^alme_test_/),
        appListingId: APP_ID,
        slug: SLUG,
        actorUserId: REVIEWER,
        action: 'offline-cut-failed',
        reason: null,
        detail: 'refresh delete exploded',
        after: { clientId: CLIENT },
      },
    ]);
    expect(order).toEqual(['event:delist', 'commit', 'event:offline-cut-failed']);
  });

  it('a failed SIBLING READ is a failed cut too: one offline-cut-failed row, nothing deleted', async () => {
    flipt.on.add('oauth-offline-grant');
    mockRead.appListing.findUnique.mockResolvedValueOnce(connectListing());
    mockRead.appListing.findMany.mockRejectedValue(new Error('sibling read down'));
    await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(cutEvents().map((d) => [d.action, d.detail])).toEqual([
      ['offline-cut-failed', 'sibling read down'],
    ]);
    expect(refreshDeleteCalls()).toEqual([]);
  });

  it('a SUCCESSFUL cut records offline-cut with the deleted count and returns it', async () => {
    flipt.on.add('oauth-offline-grant');
    mockRead.appListing.findUnique.mockResolvedValueOnce(connectListing());
    const res = await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({
      appListingId: APP_ID,
      status: 'removed',
      offlineCut: { outcome: 'cut', deleted: 7 },
    });
    expect(cutEvents()).toEqual([
      expect.objectContaining({
        action: 'offline-cut',
        actorUserId: REVIEWER,
        detail: null,
        after: { clientId: CLIENT, deleted: 7 },
      }),
    ]);
  });

  it('🔴 DARK: flag off → no cut row, and the result is exactly the pre-feature shape', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(connectListing());
    const res = await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({ appListingId: APP_ID, status: 'removed' });
    expect(cutEvents()).toEqual([]);
    // Exactly the delist row.
    expect(mockWrite.appListingModerationEvent.create).toHaveBeenCalledTimes(1);
  });

  it('an unreadable flag records nothing (it may be off) and returns no offlineCut', async () => {
    flipt.failing.add('oauth-offline-grant');
    mockRead.appListing.findUnique.mockResolvedValueOnce(connectListing());
    const res = await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({ appListingId: APP_ID, status: 'removed' });
    expect(cutEvents()).toEqual([]);
  });

  it('another approved listing declaring offline access → nothing attempted, nothing recorded', async () => {
    flipt.on.add('oauth-offline-grant');
    mockRead.appListing.findUnique.mockResolvedValueOnce(connectListing());
    mockRead.appListing.findMany.mockResolvedValue([
      {
        id: 'apl_sibling',
        kind: 'offsite',
        status: 'approved',
        revisionOfId: null,
        connectScopeJustifications: { offline_access: 'keeps syncing' },
      },
    ]);
    const res = await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({ appListingId: APP_ID, status: 'removed' });
    expect(cutEvents()).toEqual([]);
  });

  it('🔴 the cut-row write failing does not break the takedown: still removed, still returns the cut result', async () => {
    flipt.on.add('oauth-offline-grant');
    mockRead.appListing.findUnique.mockResolvedValueOnce(connectListing());
    mockWrite.apiKey.deleteMany.mockRejectedValue(new Error('refresh delete exploded'));
    mockWrite.appListingModerationEvent.create.mockImplementation(
      async (a: { data: { action: string } }) => {
        if (a.data.action.startsWith('offline-cut'))
          throw new Error('new row violates check constraint');
        return a.data;
      }
    );
    const res = await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({
      appListingId: APP_ID,
      status: 'removed',
      offlineCut: { outcome: 'failed' },
    });
    const eventFailedLogs = mockLogToAxiom.mock.calls.filter(
      (c) => (c[0] as { name?: string }).name === 'app-listing.takedown.offline-cut-event-failed'
    );
    expect(eventFailedLogs).toHaveLength(1);
    expect(eventFailedLogs[0][0]).toMatchObject({
      payload: {
        appListingId: APP_ID,
        outcome: 'failed',
        message: 'new row violates check constraint',
      },
    });
  });
});

describe('retryConnectOfflineCut', () => {
  /** The listing as the retry reads it on the primary. */
  const takenDown = (over: Record<string, unknown> = {}) => ({
    id: APP_ID,
    kind: 'offsite',
    status: 'removed',
    slug: SLUG,
    connectClientId: CLIENT,
    ...over,
  });
  beforeEach(() => {
    flipt.on.clear();
    flipt.failing.clear();
    flipt.on.add('oauth-offline-grant');
    mockWrite.appListing.findUnique.mockResolvedValue(takenDown());
    // The newest status-changing event is the moderator's delist.
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValue({
      action: 'delist',
      before: { status: 'approved' },
    });
    mockWrite.appListing.findMany.mockResolvedValue([]);
    mockWrite.apiKey.findMany.mockResolvedValue([{ id: 701, key: 'r1', userId: 31 }]);
    mockWrite.apiKey.deleteMany.mockResolvedValue({ count: 5 });
  });

  const retry = () => retryConnectOfflineCut({ appListingId: APP_ID, moderatorUserId: RETRY_MOD });

  it('🔴 success: deletes the client’s Refresh keys and records offline-cut by the RETRYING moderator', async () => {
    await expect(retry()).resolves.toEqual({ appListingId: APP_ID, outcome: 'cut', deleted: 5 });
    expect(refreshDeleteCalls()).toHaveLength(1);
    expect(JSON.stringify(refreshDeleteCalls()[0][0])).toContain(`"clientId":"${CLIENT}"`);
    expect(cutEvents()).toEqual([
      {
        id: expect.stringMatching(/^alme_test_/),
        appListingId: APP_ID,
        slug: SLUG,
        actorUserId: RETRY_MOD,
        action: 'offline-cut',
        reason: null,
        detail: null,
        after: { clientId: CLIENT, deleted: 5 },
      },
    ]);
  });

  it('🔴 failure: records offline-cut-failed with the error and RETURNS failed (does not throw)', async () => {
    mockWrite.apiKey.deleteMany.mockRejectedValue(new Error('still broken'));
    await expect(retry()).resolves.toEqual({ appListingId: APP_ID, outcome: 'failed' });
    expect(cutEvents()).toEqual([
      expect.objectContaining({
        action: 'offline-cut-failed',
        actorUserId: RETRY_MOD,
        detail: 'still broken',
        after: { clientId: CLIENT },
      }),
    ]);
  });

  it('idempotent: a second retry after a success deletes what is left (0) and records that', async () => {
    mockWrite.apiKey.findMany.mockResolvedValue([]);
    mockWrite.apiKey.deleteMany.mockResolvedValue({ count: 0 });
    await expect(retry()).resolves.toEqual({ appListingId: APP_ID, outcome: 'cut', deleted: 0 });
    expect(cutEvents().map((d) => d.after)).toEqual([{ clientId: CLIENT, deleted: 0 }]);
  });

  it('🔴 refuses with the flag OFF: FORBIDDEN, nothing read, deleted or recorded', async () => {
    flipt.on.clear();
    await expect(retry()).rejects.toMatchObject({
      name: 'OffsiteModerationError',
      code: 'FORBIDDEN',
    });
    expect(mockWrite.appListing.findUnique).not.toHaveBeenCalled();
    expect(refreshDeleteCalls()).toEqual([]);
    expect(cutEvents()).toEqual([]);
  });

  it.each([
    ['relisted (approved)', { status: 'approved' }, 'delist'],
    ['back in review (pending)', { status: 'pending' }, 'reset-to-pending'],
    // `removed`, but by the OWNER's own unpublish after the takedown was undone.
    ['removed by the owner’s own unpublish', {}, 'owner-unpublish'],
  ])(
    '🔴 refuses a listing no longer taken down — %s: NOT_TRANSITIONABLE, nothing deleted or recorded',
    async (_l, over, lastAction) => {
      mockWrite.appListing.findUnique.mockResolvedValue(takenDown(over));
      mockWrite.appListingModerationEvent.findFirst.mockResolvedValue({
        action: lastAction,
        before: null,
      });
      await expect(retry()).rejects.toMatchObject({
        name: 'OffsiteModerationError',
        code: 'NOT_TRANSITIONABLE',
        message: expect.stringContaining('no longer taken down'),
      });
      expect(refreshDeleteCalls()).toEqual([]);
      expect(cutEvents()).toEqual([]);
    }
  );

  it('reads the last status-changing event on the PRIMARY, filtered to the status set', async () => {
    await retry();
    const args = mockWrite.appListingModerationEvent.findFirst.mock.calls[0][0] as {
      where: { appListingId: string; action: { in: string[] } };
    };
    expect(args.where.appListingId).toBe(APP_ID);
    expect(args.where.action.in).toContain('delist');
    expect(args.where.action.in).not.toContain('offline-cut-failed');
  });

  it('🔴 refuses when ANOTHER approved listing on the client declares offline access', async () => {
    mockWrite.appListing.findMany.mockResolvedValue([
      {
        id: 'apl_sibling',
        kind: 'offsite',
        status: 'approved',
        revisionOfId: null,
        connectScopeJustifications: { offline_access: 'keeps syncing' },
      },
    ]);
    await expect(retry()).rejects.toMatchObject({
      code: 'NOT_TRANSITIONABLE',
      message: expect.stringContaining('Another approved listing'),
    });
    expect(mockWrite.appListing.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { connectClientId: CLIENT } })
    );
    expect(refreshDeleteCalls()).toEqual([]);
    expect(cutEvents()).toEqual([]);
  });

  it('the listing itself is excluded from the sibling check (its own declaration does not block)', async () => {
    mockWrite.appListing.findMany.mockResolvedValue([
      {
        id: APP_ID,
        kind: 'offsite',
        status: 'approved',
        revisionOfId: null,
        connectScopeJustifications: { offline_access: 'its own' },
      },
    ]);
    await expect(retry()).resolves.toMatchObject({ outcome: 'cut' });
  });

  it('NOT_FOUND on a missing listing; NOT_TRANSITIONABLE on one with no OAuth client or on-site', async () => {
    mockWrite.appListing.findUnique.mockResolvedValueOnce(null);
    await expect(retry()).rejects.toMatchObject({ code: 'NOT_FOUND' });
    mockWrite.appListing.findUnique.mockResolvedValueOnce(takenDown({ connectClientId: null }));
    await expect(retry()).rejects.toMatchObject({ code: 'NOT_TRANSITIONABLE' });
    mockWrite.appListing.findUnique.mockResolvedValueOnce(takenDown({ kind: 'onsite' }));
    await expect(retry()).rejects.toMatchObject({ code: 'NOT_TRANSITIONABLE' });
    expect(refreshDeleteCalls()).toEqual([]);
    expect(cutEvents()).toEqual([]);
  });
});

describe('delistListing', () => {
  it('flips approved → removed (status+kind-guarded) and writes exactly ONE delist event', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
    const res = await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({ appListingId: APP_ID, status: 'removed' });

    // The mutate is status+kind-guarded (approved OR removed → removed, offsite-only).
    expect(mockWrite.appListing.updateMany).toHaveBeenCalledWith({
      where: { id: APP_ID, kind: 'offsite', status: { in: ['approved', 'removed'] } },
      data: { status: 'removed' },
    });
    // Exactly ONE audit event, with the correct action/actor/reason/slug/before/after.
    expect(mockWrite.appListingModerationEvent.create).toHaveBeenCalledTimes(1);
    const data = mockWrite.appListingModerationEvent.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      appListingId: APP_ID,
      slug: SLUG,
      action: 'delist',
      actorUserId: REVIEWER,
      reason: GOOD_REASON,
      before: { status: 'approved' },
      after: { status: 'removed' },
      reportId: null,
    });
    // No linked report → the report table is untouched.
    expect(mockWrite.appListingReport.updateMany).not.toHaveBeenCalled();
    // No backing block → no token revoke.
    expect(mockWrite.appBlock.findUnique).not.toHaveBeenCalled();
    expect(mockWrite.apiKey.deleteMany).not.toHaveBeenCalled();
    // OFF-SITE hide → the owner is notified (post-commit), carrying the reason.
    expect(mockNotify).toHaveBeenCalledTimes(1);
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'app-listing-hidden',
        userId: OWNER,
        // A takedown names the team, never the moderator.
        attribution: { kind: 'team' },
        details: expect.objectContaining({ slug: SLUG, reason: GOOD_REASON }),
      })
    );
    // OFF-SITE has no backing block to suspend.
    expect(mockWrite.appBlock.updateMany).not.toHaveBeenCalled();
  });

  it('ON-SITE delist flips BOTH app_listings AND the backing app_blocks in one tx (+ notifies the owner)', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(onsiteListing('approved'));
    const res = await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({ appListingId: APP_ID, status: 'removed' });
    // The listing flip is kind-scoped to onsite (approved OR removed → removed).
    expect(mockWrite.appListing.updateMany).toHaveBeenCalledWith({
      where: { id: APP_ID, kind: 'onsite', status: { in: ['approved', 'removed'] } },
      data: { status: 'removed' },
    });
    // The backing AppBlock is ALSO suspended (guarded approved→suspended) in the tx.
    expect(mockWrite.appBlock.updateMany).toHaveBeenCalledWith({
      where: { id: BLOCK_ID, status: 'approved' },
      data: { status: 'suspended' },
    });
    expect(mockWrite.apiKey.deleteMany).toHaveBeenCalledWith({
      where: { clientId: 'appblk-held-app', type: { in: ['Access', 'Refresh'] } },
    });
    // Still exactly one audit event.
    expect(mockWrite.appListingModerationEvent.create).toHaveBeenCalledTimes(1);
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data.action).toBe('delist');
    // ON-SITE hide → the owner is notified too (the block was just suspended, so the
    // hosted app went dark — that is the case that most needs a signal).
    expect(mockNotify).toHaveBeenCalledTimes(1);
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'app-listing-hidden',
        userId: OWNER,
        details: expect.objectContaining({ slug: SLUG, reason: GOOD_REASON }),
      })
    );
  });

  it('🔴 ON-SITE delist revokes the app tokens through the transaction, not outside it', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(onsiteListing('approved'));
    const txApiKey = {
      findMany: vi.fn(async () => [{ userId: 7 }]),
      deleteMany: vi.fn(async () => ({ count: 1 })),
    };
    mockWrite.$transaction.mockImplementationOnce(async (cb: (tx: WriteMock) => Promise<unknown>) =>
      cb({ ...mockWrite, apiKey: txApiKey })
    );
    await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(txApiKey.deleteMany).toHaveBeenCalledTimes(1);
    expect(mockWrite.apiKey.deleteMany).not.toHaveBeenCalled();
  });

  it('ON-SITE delist of an already-suspended block (0-count flip) still revokes its tokens', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(onsiteListing('approved'));
    mockWrite.appBlock.updateMany.mockResolvedValueOnce({ count: 0 });
    await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(mockWrite.apiKey.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('🔴 ON-SITE delist drops the orchestrator auth of each token holder, after the commit', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(onsiteListing('approved'));
    const order: string[] = [];
    mockWrite.$transaction.mockImplementationOnce(
      async (cb: (tx: WriteMock) => Promise<unknown>) => {
        const out = await cb(mockWrite);
        order.push('commit');
        return out;
      }
    );
    mockRevokeOrchestratorTokens.mockImplementation(async ({ userId }: { userId: number }) => {
      order.push(`orchestrator:${userId}`);
    });
    await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(order).toEqual(['commit', 'orchestrator:7', 'orchestrator:8']);
    // The consent survives a suspension, so its orchestrator subject (and spend window) stays.
    expect(mockDeleteAuthSubject).not.toHaveBeenCalled();
  });

  it('a relist drops no orchestrator auth', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(onsiteListing('removed'));
    await relistListing({
      input: { appListingId: APP_ID, reason: 'appeal upheld' },
      reviewerUserId: REVIEWER,
    });
    expect(mockRevokeOrchestratorTokens).not.toHaveBeenCalled();
  });

  /**
   * 🔴 REGRESSION (owner-notified-on-delist, both kinds).
   *
   * A mod delist used to notify the OFF-SITE owner only; an on-site delist fired zero
   * notifications while ALSO suspending the backing block, so the author's hosted app
   * went dark with no signal. Both kinds now notify.
   *
   * The two cases carry pairwise-DISTINCT listing ids, slugs, owners and reasons so a
   * mutant that hardcodes either kind's payload (or re-notifies the wrong owner) cannot
   * satisfy both assertions.
   */
  describe('🔴 the owner is notified on delist — for BOTH kinds', () => {
    const ONSITE_ID = 'apl_onsite_target';
    const ONSITE_SLUG = 'hosted-widget';
    const ONSITE_OWNER = 611;
    const ONSITE_REASON = 'ships an unreviewed third-party payload';

    const OFFSITE_ID = 'apl_offsite_target';
    const OFFSITE_SLUG = 'external-tool';
    const OFFSITE_OWNER = 722;
    const OFFSITE_REASON = 'destination page collects card details';

    const LOCKED_ID = 'apl_locked_target';
    const LOCKED_SLUG = 'self-pulled-widget';
    const LOCKED_OWNER = 833;
    const LOCKED_REASON = 'confirmed trademark impersonation';

    it('ON-SITE: notifies the owner with app-listing-hidden carrying the mod reason', async () => {
      mockRead.appListing.findUnique.mockResolvedValueOnce({
        ...onsiteListing('approved'),
        id: ONSITE_ID,
        slug: ONSITE_SLUG,
        name: 'Hosted Widget',
        userId: ONSITE_OWNER,
      });

      await delistListing({
        input: { appListingId: ONSITE_ID, reason: ONSITE_REASON },
        reviewerUserId: REVIEWER,
      });

      expect(mockNotify).toHaveBeenCalledTimes(1);
      expect(mockNotify).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'app-listing-hidden',
          userId: ONSITE_OWNER,
          details: expect.objectContaining({
            slug: ONSITE_SLUG,
            name: 'Hosted Widget',
            listingId: ONSITE_ID,
            reason: ONSITE_REASON,
          }),
        })
      );
      // Same-event idempotency key, so a repeat of the SAME hide notifies once.
      const { key } = mockNotify.mock.calls[0][0];
      expect(key).toMatch(/^app-listing-hidden:/);
      // The key is bound to the audit event this delist wrote, not to a fresh nonce.
      expect(key).toBe(
        `app-listing-hidden:${mockWrite.appListingModerationEvent.create.mock.calls[0][0].data.id}`
      );
      // The backing block really was suspended in the same action (this is WHY the
      // on-site owner needs the notification).
      expect(mockWrite.appBlock.updateMany).toHaveBeenCalledWith({
        where: { id: BLOCK_ID, status: 'approved' },
        data: { status: 'suspended' },
      });
    });

    /**
     * 🔴 The pre-state is `removed`, NOT `approved` — this is the ENFORCED-TAKEDOWN
     * variant: the owner had self-unpublished, and this delist makes the last event a
     * mod takedown, which is what permanently forbids `republishOwnListing`. It is the
     * delist the owner most needs told about, and it is the case a status-gated notify
     * would silently skip while every `approved`-pre-state test stayed green.
     */
    it('ON-SITE, already REMOVED: the enforced-takedown delist still notifies the owner', async () => {
      mockRead.appListing.findUnique.mockResolvedValueOnce({
        ...onsiteListing('removed'),
        id: LOCKED_ID,
        slug: LOCKED_SLUG,
        name: 'Self Pulled Widget',
        userId: LOCKED_OWNER,
      });

      await delistListing({
        input: { appListingId: LOCKED_ID, reason: LOCKED_REASON },
        reviewerUserId: REVIEWER,
      });

      expect(mockNotify).toHaveBeenCalledTimes(1);
      expect(mockNotify).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'app-listing-hidden',
          userId: LOCKED_OWNER,
          details: expect.objectContaining({
            slug: LOCKED_SLUG,
            name: 'Self Pulled Widget',
            listingId: LOCKED_ID,
            reason: LOCKED_REASON,
          }),
        })
      );
    });

    it('OFF-SITE: still notifies its own owner with its own reason (pinned, not dropped)', async () => {
      mockRead.appListing.findUnique.mockResolvedValueOnce({
        ...offsiteListing('approved'),
        id: OFFSITE_ID,
        slug: OFFSITE_SLUG,
        name: 'External Tool',
        userId: OFFSITE_OWNER,
      });

      await delistListing({
        input: { appListingId: OFFSITE_ID, reason: OFFSITE_REASON },
        reviewerUserId: REVIEWER,
      });

      expect(mockNotify).toHaveBeenCalledTimes(1);
      expect(mockNotify).toHaveBeenCalledWith(
        expect.objectContaining({
          type: 'app-listing-hidden',
          userId: OFFSITE_OWNER,
          details: expect.objectContaining({
            slug: OFFSITE_SLUG,
            name: 'External Tool',
            listingId: OFFSITE_ID,
            reason: OFFSITE_REASON,
          }),
        })
      );
      // No backing block on the off-site path.
      expect(mockWrite.appBlock.updateMany).not.toHaveBeenCalled();
    });

    it('a guarded (0-count) ON-SITE delist notifies NOBODY — the rollback covers the notification', async () => {
      mockRead.appListing.findUnique.mockResolvedValueOnce({
        ...onsiteListing('approved'),
        id: ONSITE_ID,
        slug: ONSITE_SLUG,
        userId: ONSITE_OWNER,
      });
      mockWrite.appListing.updateMany.mockResolvedValueOnce({ count: 0 });

      await expect(
        delistListing({
          input: { appListingId: ONSITE_ID, reason: ONSITE_REASON },
          reviewerUserId: REVIEWER,
        })
      ).rejects.toMatchObject({ name: 'OffsiteModerationError', code: 'NOT_TRANSITIONABLE' });

      expect(mockNotify).not.toHaveBeenCalled();
    });
  });

  it('a status-guarded 0-count (concurrently moved out of {approved,removed}, e.g. to draft/pending) → NOT_TRANSITIONABLE, ZERO events', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
    mockWrite.appListing.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      delistListing({
        input: { appListingId: APP_ID, reason: GOOD_REASON },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toMatchObject({ name: 'OffsiteModerationError', code: 'NOT_TRANSITIONABLE' });
    // Guard threw BEFORE the audit write — no event on a rolled-back mutation.
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
    // Rolled back → no owner notification.
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('🔴 ENFORCED-TAKEDOWN LOCK: delist on an already-REMOVED (owner-unpublished) listing succeeds + writes a delist event (before status removed)', async () => {
    // The owner previously self-unpublished (status removed). A mod delist is idempotent
    // (stays removed) but ALWAYS writes a `delist` event → the LAST event is now a mod
    // takedown, so republishOwnListing's guard forbids the owner re-exposing it.
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
    const res = await delistListing({
      input: { appListingId: APP_ID, reason: 'confirmed impersonation' },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({ appListingId: APP_ID, status: 'removed' });
    expect(mockWrite.appListing.updateMany).toHaveBeenCalledWith({
      where: { id: APP_ID, kind: 'offsite', status: { in: ['approved', 'removed'] } },
      data: { status: 'removed' },
    });
    expect(mockWrite.appListingModerationEvent.create).toHaveBeenCalledTimes(1);
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data).toMatchObject({
      action: 'delist',
      // The pre-state is reflected accurately (removed, not a hardcoded approved).
      before: { status: 'removed' },
      after: { status: 'removed' },
    });
  });

  it('a missing listing → generic NOT_FOUND (indistinguishable from on-site)', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(null);
    await expect(
      delistListing({
        input: { appListingId: APP_ID, reason: GOOD_REASON },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('with a reportId, resolves that report in the SAME tx (status+listing-scoped)', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
    await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON, reportId: REPORT_ID },
      reviewerUserId: REVIEWER,
    });
    // The resolve is scoped to THIS listing (appListingId) AND the pending status —
    // so a reportId for another listing can't be closed by this delist.
    expect(mockWrite.appListingReport.updateMany).toHaveBeenCalledWith({
      where: { id: REPORT_ID, appListingId: APP_ID, status: 'pending' },
      data: { status: 'resolved', resolvedByUserId: REVIEWER, resolvedAt: expect.any(Date) },
    });
    // The event carries the reportId link.
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data.reportId).toBe(
      REPORT_ID
    );
  });

  it('a reportId belonging to a DIFFERENT listing is NOT resolved (0-row no-op); the delist still succeeds', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
    // The listing-scoped, status-guarded updateMany matches 0 rows (the report is
    // for another listing) — the delist must still succeed (silent no-op).
    mockWrite.appListingReport.updateMany.mockResolvedValueOnce({ count: 0 });
    const res = await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON, reportId: REPORT_ID },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({ appListingId: APP_ID, status: 'removed' });
    // The WHERE is scoped to THIS listing, so a cross-listing report can never match.
    expect(mockWrite.appListingReport.updateMany).toHaveBeenCalledWith({
      where: { id: REPORT_ID, appListingId: APP_ID, status: 'pending' },
      data: { status: 'resolved', resolvedByUserId: REVIEWER, resolvedAt: expect.any(Date) },
    });
    // The delist event still stands + still links the supplied reportId.
    expect(mockWrite.appListingModerationEvent.create).toHaveBeenCalledTimes(1);
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data.action).toBe('delist');
  });

  it('a too-short reason is a BAD_REQUEST (defense-in-depth) with no DB touch', async () => {
    await expect(
      delistListing({ input: { appListingId: APP_ID, reason: 'x' }, reviewerUserId: REVIEWER })
    ).rejects.toBeInstanceOf(TRPCError);
    expect(mockRead.appListing.findUnique).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// relistListing
// ---------------------------------------------------------------------------

describe('relistListing', () => {
  it('flips removed → approved (guarded) + one relist event with swapped before/after', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
    const res = await relistListing({
      input: { appListingId: APP_ID, reason: 'appeal upheld' },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({ appListingId: APP_ID, status: 'approved' });
    expect(mockWrite.appListing.updateMany).toHaveBeenCalledWith({
      where: { id: APP_ID, kind: 'offsite', status: 'removed' },
      data: { status: 'approved' },
    });
    const data = mockWrite.appListingModerationEvent.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      action: 'relist',
      before: { status: 'removed' },
      after: { status: 'approved' },
    });
  });

  it('relisting a non-removed row → NOT_TRANSITIONABLE, ZERO events', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
    mockWrite.appListing.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      relistListing({
        input: { appListingId: APP_ID, reason: 'appeal upheld' },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toMatchObject({ code: 'NOT_TRANSITIONABLE' });
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
  });

  it('ON-SITE relist restores BOTH app_listings AND the backing app_blocks in one tx', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(onsiteListing('removed'));
    const res = await relistListing({
      input: { appListingId: APP_ID, reason: 'appeal upheld' },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({ appListingId: APP_ID, status: 'approved' });
    expect(mockWrite.appListing.updateMany).toHaveBeenCalledWith({
      where: { id: APP_ID, kind: 'onsite', status: 'removed' },
      data: { status: 'approved' },
    });
    // The backing AppBlock is restored (guarded suspended→approved).
    expect(mockWrite.appBlock.updateMany).toHaveBeenCalledWith({
      where: { id: BLOCK_ID, status: 'suspended' },
      data: { status: 'approved' },
    });
    // Restoring revokes nothing.
    expect(mockWrite.apiKey.deleteMany).not.toHaveBeenCalled();
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data.action).toBe('relist');
  });

  it("refused while the listing's owner has not accepted the App Developer Terms; nothing flips", async () => {
    const terms = await import('~/server/services/blocks/app-developer-terms.service');
    vi.mocked(terms.assertListingOwnerAcceptedAppDeveloperTerms).mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'The app owner must accept the terms' })
    );
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
    await expect(
      relistListing({
        input: { appListingId: APP_ID, reason: 'appeal upheld' },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'The app owner must accept the terms' });
    expect(terms.assertListingOwnerAcceptedAppDeveloperTerms).toHaveBeenCalledWith(APP_ID);
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
  });

  it('OFF-SITE relist does NOT touch app_blocks', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
    await relistListing({
      input: { appListingId: APP_ID, reason: 'appeal upheld' },
      reviewerUserId: REVIEWER,
    });
    expect(mockWrite.appBlock.updateMany).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// 🔴 Item 1 audit fix — the go-live scan-clean gate on relist / republish. A
// `removed` listing is still directly asset-editable (allow-pending attach), so
// relist/republish must refuse to make it live while any asset is pending/Blocked.
// The gate re-reads assets on the PRIMARY (tx) BEFORE the removed → approved flip.
// ---------------------------------------------------------------------------

const withAssets = <T extends object>(listing: T): T & { iconId: number; coverId: number } => ({
  ...listing,
  iconId: 1,
  coverId: 2,
});

/**
 * The asset snapshot `unpublishOwnListing` records into the `owner-unpublish` event's
 * `before.assets` — the baseline `republishOwnListing`'s ASSET-CHANGE REVIEW GATE compares
 * the live listing against.
 *
 * 🔴 EVERY republish fixture in this file must state one, and the reason is the OPPOSITE
 * of what this docstring used to give. It claimed the gate FAILS CLOSED on an absent
 * baseline via `reviewReason: 'no-recorded-assets'`. Both halves are false: there is no
 * such reason (`RepublishReviewReason` is `'assets-changed' | 'unreadable-baseline'`), and
 * `resolveRepublishReviewReason` returns `null` for the `absent` kind — an event mocked as
 * a bare `{ action: 'owner-unpublish' }` takes the **IMMEDIATE** arm and goes straight to
 * `approved`. Only `unreadable` (an `assets` KEY that is present and does not parse) fails
 * closed. See `app-listing-approved-assets.ts` for why the two absences go opposite ways.
 *
 * 🔴 So the failure mode a forgotten baseline produces is a SILENT PASS, not a loud
 * re-route: a spec meaning to exercise the review arm, or meaning to prove that MATCHING
 * assets republish immediately, gets `approved` either way — the second one while
 * measuring nothing, because it never compared anything. Stating a baseline that MATCHES
 * the live assets is what keeps an immediate-arm fixture on the equality path rather than
 * on the never-recorded path. The review arm has its own dedicated file
 * (`offsite-moderation.service.republish-asset-review.test.ts`), which owns both absences.
 *
 * Audited at the time of writing: every `republishOwnListing` fixture in this file stages
 * an `assets` key (the rating-floor `wire()` derives one from its own live ids), and the
 * ones that stage no event at all are refused earlier by the last-event guard — so none is
 * currently passing vacuously. The hazard is for the next fixture, not this batch.
 */
const approvedAssets = (
  over: {
    iconId?: number | null;
    coverId?: number | null;
    screenshots?: { imageId: number; caption: string | null }[];
  } = {}
) => ({
  v: 1,
  iconId: over.iconId ?? null,
  coverId: over.coverId ?? null,
  screenshots: over.screenshots ?? [],
});
const ownerUnpublishEvent = (assets: unknown = approvedAssets()) => ({
  action: 'owner-unpublish',
  before: { status: 'approved', assets },
});
const injectIngestion = (byId: Record<number, string>) =>
  (async (args: { where?: { id?: { in?: number[] } } }) =>
    (args?.where?.id?.in ?? []).map((id) => ({ id, ingestion: byId[id] ?? 'Scanned' }))) as never;

describe('relistListing / republishOwnListing — go-live ACTIONABILITY gate', () => {
  /** An off-site listing whose store CTA would have nothing to click. */
  const deadCta = (over: Record<string, unknown> = {}) => ({
    ...offsiteListing('removed'),
    externalUrl: null,
    ...over,
  });

  it('🔴 MOD relist REFUSES an off-site listing with no https destination — no flip, no event', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
    mockWrite.appListing.findUnique.mockResolvedValue(deadCta());
    await expect(
      relistListing({
        input: { appListingId: APP_ID, reason: 'appeal upheld' },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('needs a working link before it can go live'),
    });
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
  });

  it('🔴 MOD relist REFUSES a CONNECT listing whose CTA is the dead stub (the shipped bug)', async () => {
    // The exact shape of the three listings that went live with a disabled
    // "Connecting this app will be available soon." button. Pre-#3585 the connect
    // arm is non-actionable regardless of the URL, so the gate refuses; post-#3585
    // a connect listing WITH an https URL becomes navigable and this case moves to
    // the allowed set — which is why the URL is null here, a shape that is
    // non-actionable under BOTH versions of the view-model.
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
    mockWrite.appListing.findUnique.mockResolvedValue(deadCta({ connectClientId: 'client-123' }));
    await expect(
      relistListing({
        input: { appListingId: APP_ID, reason: 'appeal upheld' },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
  });

  it('MOD relist ALLOWS an off-site listing with a valid https destination', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
    mockWrite.appListing.findUnique.mockResolvedValue(offsiteListing('removed'));
    await expect(
      relistListing({
        input: { appListingId: APP_ID, reason: 'appeal upheld' },
        reviewerUserId: REVIEWER,
      })
    ).resolves.toEqual({ appListingId: APP_ID, status: 'approved' });
    expect(mockWrite.appListing.updateMany).toHaveBeenCalled();
  });

  it('MOD relist does NOT gate an ON-SITE listing (a model-slot app is legitimately non-navigable)', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(onsiteListing('removed'));
    // No destination at all — an on-site listing never has one, and must still relist.
    mockWrite.appListing.findUnique.mockResolvedValue(onsiteListing('removed'));
    await expect(
      relistListing({
        input: { appListingId: APP_ID, reason: 'appeal upheld' },
        reviewerUserId: REVIEWER,
      })
    ).resolves.toEqual({ appListingId: APP_ID, status: 'approved' });
    expect(mockWrite.appListing.updateMany).toHaveBeenCalled();
  });

  it('🔴 OWNER republish REFUSES an off-site listing with no https destination — no flip', async () => {
    // The owner-driven half of the same hazard: a removed listing stays directly
    // editable, so an owner can clear the URL and then self-restore.
    mockWrite.appListing.findUnique.mockResolvedValue(deadCta());
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValueOnce(ownerUnpublishEvent());
    await expect(
      republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('needs a working link before it can go live'),
    });
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
  });
});

describe('relistListing — go-live scan-clean gate', () => {
  it('REFUSES a listing whose icon is still scanning (no flip, no event)', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
    mockWrite.appListing.findUnique.mockResolvedValue(withAssets(offsiteListing('removed')));
    mockWrite.image.findMany.mockImplementation(injectIngestion({ 1: 'Pending' }));
    await expect(
      relistListing({
        input: { appListingId: APP_ID, reason: 'appeal upheld' },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('still scanning'),
    });
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
  });

  it('REFUSES a Blocked asset (no flip)', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
    mockWrite.appListing.findUnique.mockResolvedValue(withAssets(offsiteListing('removed')));
    mockWrite.image.findMany.mockImplementation(injectIngestion({ 2: 'Blocked' }));
    await expect(
      relistListing({
        input: { appListingId: APP_ID, reason: 'appeal upheld' },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining('blocked') });
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
  });

  it('SUCCEEDS when every asset is Scanned (the normal relist path is unaffected)', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
    mockWrite.appListing.findUnique.mockResolvedValue(withAssets(offsiteListing('removed')));
    // Explicitly stage all-Scanned (clearAllMocks doesn't reset a prior test's
    // mockImplementation, so an empty injectIngestion map = every id Scanned).
    mockWrite.image.findMany.mockImplementation(injectIngestion({}));
    const res = await relistListing({
      input: { appListingId: APP_ID, reason: 'appeal upheld' },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({ appListingId: APP_ID, status: 'approved' });
    expect(mockWrite.appListing.updateMany).toHaveBeenCalledWith({
      where: { id: APP_ID, kind: 'offsite', status: 'removed' },
      data: { status: 'approved' },
    });
  });
});

// ---------------------------------------------------------------------------
// claimListing
// ---------------------------------------------------------------------------

describe('claimListing', () => {
  const OLD_OWNER = 500;
  const TARGET = 42;

  /** The in-tx PRIMARY snapshot shape claim reads (userId + status + slug + kind). */
  function primarySnapshot(status: string, kind = 'offsite', userId = OLD_OWNER) {
    return { userId, status, slug: SLUG, kind };
  }

  it('reassigns userId on an APPROVED listing + writes exactly ONE claim event (before/after userId)', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
    mockWrite.appListing.findUnique.mockResolvedValueOnce(primarySnapshot('approved'));
    const res = await claimListing({
      input: { appListingId: APP_ID, targetUserId: TARGET, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({ appListingId: APP_ID, userId: TARGET });

    // The reassign is status+kind-guarded (approved|removed, offsite-only).
    expect(mockWrite.appListing.updateMany).toHaveBeenCalledWith({
      where: { id: APP_ID, kind: 'offsite', status: { in: ['approved', 'removed'] } },
      data: { userId: TARGET },
    });
    // Exactly ONE audit event, capturing the ownership transfer.
    expect(mockWrite.appListingModerationEvent.create).toHaveBeenCalledTimes(1);
    const data = mockWrite.appListingModerationEvent.create.mock.calls[0][0].data;
    expect(data).toMatchObject({
      appListingId: APP_ID,
      slug: SLUG,
      action: 'claim',
      actorUserId: REVIEWER,
      reason: GOOD_REASON,
      before: { userId: OLD_OWNER },
      after: { userId: TARGET },
      reportId: null,
    });
    // No linked report → the report table is untouched.
    expect(mockWrite.appListingReport.updateMany).not.toHaveBeenCalled();
  });

  it('with a reportId, resolves that report in the SAME tx (status+listing-scoped) + links it on the event', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
    mockWrite.appListing.findUnique.mockResolvedValueOnce(primarySnapshot('approved'));
    await claimListing({
      input: {
        appListingId: APP_ID,
        targetUserId: TARGET,
        reason: GOOD_REASON,
        reportId: REPORT_ID,
      },
      reviewerUserId: REVIEWER,
    });
    // Scoped to THIS listing (appListingId) AND pending — a reportId for another
    // listing can't be closed by this claim (mirrors delist EXACTLY).
    expect(mockWrite.appListingReport.updateMany).toHaveBeenCalledWith({
      where: { id: REPORT_ID, appListingId: APP_ID, status: 'pending' },
      data: { status: 'resolved', resolvedByUserId: REVIEWER, resolvedAt: expect.any(Date) },
    });
    // The claim event carries the reportId link.
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data.reportId).toBe(
      REPORT_ID
    );
  });

  it('a reportId belonging to a DIFFERENT listing is NOT resolved (0-row no-op); the claim still succeeds', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
    mockWrite.appListing.findUnique.mockResolvedValueOnce(primarySnapshot('approved'));
    // The listing-scoped, status-guarded updateMany matches 0 rows (report is for
    // another listing) — the claim must still succeed (silent no-op).
    mockWrite.appListingReport.updateMany.mockResolvedValueOnce({ count: 0 });
    const res = await claimListing({
      input: {
        appListingId: APP_ID,
        targetUserId: TARGET,
        reason: GOOD_REASON,
        reportId: REPORT_ID,
      },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({ appListingId: APP_ID, userId: TARGET });
    // The WHERE is scoped to THIS listing, so a cross-listing report can never match.
    expect(mockWrite.appListingReport.updateMany).toHaveBeenCalledWith({
      where: { id: REPORT_ID, appListingId: APP_ID, status: 'pending' },
      data: { status: 'resolved', resolvedByUserId: REVIEWER, resolvedAt: expect.any(Date) },
    });
    // The claim event still stands + still links the supplied reportId.
    expect(mockWrite.appListingModerationEvent.create).toHaveBeenCalledTimes(1);
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data.action).toBe('claim');
  });

  it('reassigns userId on a REMOVED (delisted) listing too', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
    mockWrite.appListing.findUnique.mockResolvedValueOnce(primarySnapshot('removed'));
    const res = await claimListing({
      input: { appListingId: APP_ID, targetUserId: TARGET, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({ appListingId: APP_ID, userId: TARGET });
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data.after).toEqual({
      userId: TARGET,
    });
  });

  it('leaves AppListingPublishRequest.submittedByUserId INTACT (never touches the publish request)', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
    mockWrite.appListing.findUnique.mockResolvedValueOnce(primarySnapshot('approved'));
    await claimListing({
      input: { appListingId: APP_ID, targetUserId: TARGET, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    // The locked decision: claim reassigns AppListing.userId only — the historical
    // submission record is preserved. The publish-request table is NEVER written.
    expect(mockWrite.appListingPublishRequest.updateMany).not.toHaveBeenCalled();
  });

  it('a draft/pending/rejected status → NOT_TRANSITIONABLE, ZERO events, no reassign', async () => {
    for (const status of ['draft', 'pending', 'rejected']) {
      vi.clearAllMocks();
      mockWrite.$transaction.mockImplementation(async (cb: (tx: WriteMock) => Promise<unknown>) =>
        cb(mockWrite)
      );
      mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing(status));
      mockWrite.appListing.findUnique.mockResolvedValueOnce(primarySnapshot(status));
      await expect(
        claimListing({
          input: { appListingId: APP_ID, targetUserId: TARGET, reason: GOOD_REASON },
          reviewerUserId: REVIEWER,
        })
      ).rejects.toMatchObject({ name: 'OffsiteModerationError', code: 'NOT_TRANSITIONABLE' });
      expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
      expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
    }
  });

  it('an ON-SITE listing is rejected by the kind guard (generic NOT_FOUND, no tx)', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved', 'onsite'));
    await expect(
      claimListing({
        input: { appListingId: APP_ID, targetUserId: TARGET, reason: GOOD_REASON },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toMatchObject({ name: 'OffsiteModerationError', code: 'NOT_FOUND' });
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
  });

  it('a nonexistent targetUserId → friendly INVALID_TARGET_USER, no reassign, ZERO events', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
    mockWrite.appListing.findUnique.mockResolvedValueOnce(primarySnapshot('approved'));
    // The target-owner lookup finds no user.
    mockWrite.user.findUnique.mockResolvedValueOnce(null);
    await expect(
      claimListing({
        input: { appListingId: APP_ID, targetUserId: 990100026, reason: GOOD_REASON },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toMatchObject({ name: 'OffsiteModerationError', code: 'INVALID_TARGET_USER' });
    // Guarded before the reassign + the event write.
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
  });

  it('a status-guarded updateMany 0-count (TOCTOU) → NOT_TRANSITIONABLE, ZERO events', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
    mockWrite.appListing.findUnique.mockResolvedValueOnce(primarySnapshot('approved'));
    // The row was moved out of {approved,removed} between the snapshot and the write.
    mockWrite.appListing.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      claimListing({
        input: { appListingId: APP_ID, targetUserId: TARGET, reason: GOOD_REASON },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toMatchObject({ code: 'NOT_TRANSITIONABLE' });
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
  });

  it('snapshots before.userId from the in-tx PRIMARY read, not the (lagging) replica classify', async () => {
    // The replica classify sees a stale row; the primary tx read sees the TRUE owner.
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
    mockWrite.appListing.findUnique.mockResolvedValueOnce(
      primarySnapshot('approved', 'offsite', 777)
    );
    await claimListing({
      input: { appListingId: APP_ID, targetUserId: TARGET, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(mockWrite.appListing.findUnique).toHaveBeenCalledWith({
      where: { id: APP_ID },
      select: { userId: true, status: true, slug: true, kind: true },
    });
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data.before).toEqual({
      userId: 777,
    });
  });

  it('a too-short reason is a BAD_REQUEST (defense-in-depth) with no DB touch', async () => {
    await expect(
      claimListing({
        input: { appListingId: APP_ID, targetUserId: TARGET, reason: 'x' },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toBeInstanceOf(TRPCError);
    expect(mockRead.appListing.findUnique).not.toHaveBeenCalled();
  });

  // -------------------------------------------------------------------------
  // 🔴 SEAT REMEDIATION — new, and only necessary since seats became listing-keyed.
  // -------------------------------------------------------------------------

  /**
   * 🔴 WHY THIS EXISTS AT ALL. Before the block→listing re-key an OFF-SITE listing could
   * hold NO collaborator seats — `app_collaborators` was keyed on `app_blocks(id)` and an
   * off-site listing has no AppBlock — so "reassign `AppListing.userId`" WAS the complete
   * remediation and this gap did not exist. It does now.
   *
   * claim is the IMPERSONATION remedy (report → delist → claim → ban). Everything the
   * impersonator attached to the listing is part of what is being taken away. Left
   * behind, their seats survive as live editor capability on the REAL owner's listing,
   * their pending invites stay acceptable, their accepted-and-displayed seats keep
   * appearing in the PUBLIC BYLINE under the new owner's name, and a pending ownership
   * TRANSFER they had already offered stays acceptable — handing the listing straight
   * back out.
   */
  describe('🔴 claim clears the impersonator’s seats, invites and pending transfer', () => {
    /** Two seats: one accepted-and-displayed (the byline), one still pending. */
    const SEATS = [
      { userId: 901, status: 'accepted' },
      { userId: 902, status: 'pending' },
    ];

    function armClaim() {
      mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
      mockWrite.appListing.findUnique.mockResolvedValueOnce(primarySnapshot('approved'));
    }

    it('POSITIVE CONTROL: with no seats and no transfer, nothing is deleted or cancelled', async () => {
      // The baseline. If this failed, every "was deleted" assertion below could be
      // satisfied by a fixture that deletes unconditionally.
      armClaim();
      await claimListing({
        input: { appListingId: APP_ID, targetUserId: TARGET, reason: GOOD_REASON },
        reviewerUserId: REVIEWER,
      });
      expect(mockWrite.appCollaborator.deleteMany).not.toHaveBeenCalled();
      expect(mockWrite.appOwnershipEvent.create).not.toHaveBeenCalled();
      // The transfer sweep is unconditional (a status-guarded updateMany is cheap and
      // cannot damage a terminal row), but it must record NOTHING when it matches none.
      expect(mockWrite.appOwnershipTransfer.updateMany).toHaveBeenCalledTimes(1);
    });

    it('🔴 every seat on the listing is DELETED — scoped to this listing', async () => {
      armClaim();
      mockWrite.appCollaborator.findMany.mockResolvedValue(SEATS);
      mockWrite.appCollaborator.deleteMany.mockResolvedValue({ count: 2 });
      await claimListing({
        input: { appListingId: APP_ID, targetUserId: TARGET, reason: GOOD_REASON },
        reviewerUserId: REVIEWER,
      });
      expect(mockWrite.appCollaborator.deleteMany).toHaveBeenCalledWith({
        where: { appListingId: APP_ID },
      });
      // 🔴 No `status` filter: a PENDING invite is exactly as much of the impersonator's
      // residue as an accepted seat, and leaving it would let them re-enter by having
      // their invitee simply accept afterwards.
      const where = mockWrite.appCollaborator.deleteMany.mock.calls[0][0].where;
      expect(where).not.toHaveProperty('status');
    });

    it('🔴 each removed seat is AUDITED by user id — a count cannot name who lost access', async () => {
      armClaim();
      mockWrite.appCollaborator.findMany.mockResolvedValue(SEATS);
      mockWrite.appCollaborator.deleteMany.mockResolvedValue({ count: 2 });
      await claimListing({
        input: { appListingId: APP_ID, targetUserId: TARGET, reason: GOOD_REASON },
        reviewerUserId: REVIEWER,
      });
      const events = (
        mockWrite.appOwnershipEvent.create.mock.calls as Array<[{ data: Record<string, unknown> }]>
      ).map((c) => c[0].data);
      expect(events).toHaveLength(2);
      expect(events.map((e) => e.targetUserId).sort()).toEqual([901, 902]);
      for (const e of events) {
        expect(e.action).toBe('remove');
        expect(e.actorUserId).toBe(REVIEWER);
        expect(e.appListingId).toBe(APP_ID);
        expect(e.slug).toBe(SLUG);
      }
      // The ids must be READ BEFORE the delete, or they cannot be recorded at all.
      expect(mockWrite.appCollaborator.findMany).toHaveBeenCalledWith({
        where: { appListingId: APP_ID },
        select: { userId: true, status: true },
      });
    });

    it('🔴 a PENDING ownership transfer is CANCELLED (guarded on pending) and audited', async () => {
      armClaim();
      mockWrite.appOwnershipTransfer.updateMany.mockResolvedValue({ count: 1 });
      await claimListing({
        input: { appListingId: APP_ID, targetUserId: TARGET, reason: GOOD_REASON },
        reviewerUserId: REVIEWER,
      });
      const call = mockWrite.appOwnershipTransfer.updateMany.mock.calls[0][0];
      expect(call.where).toMatchObject({ appListingId: APP_ID, status: 'pending' });
      expect(call.data.status).toBe('cancelled');
      const events = (
        mockWrite.appOwnershipEvent.create.mock.calls as Array<[{ data: Record<string, unknown> }]>
      ).map((c) => c[0].data);
      expect(events).toHaveLength(1);
      expect(events[0].action).toBe('transfer_cancelled');
      expect(events[0].actorUserId).toBe(REVIEWER);
    });

    it('🔴 the cleanup happens INSIDE the claim transaction', async () => {
      // A cleanup issued outside the tx would survive a rolled-back claim — the listing
      // would keep its impersonating owner AND lose its seats. Same discipline the
      // "zero events on a guarded claim" tests already hold for the audit write.
      const order: string[] = [];
      mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
      mockWrite.appListing.findUnique.mockResolvedValueOnce(primarySnapshot('approved'));
      mockWrite.appCollaborator.findMany.mockResolvedValue(SEATS);
      mockWrite.appCollaborator.deleteMany.mockImplementation(async () => {
        order.push('delete');
        return { count: 2 };
      });
      mockWrite.$transaction.mockImplementation(async (cb: (tx: WriteMock) => Promise<unknown>) => {
        order.push('tx:begin');
        const r = await cb(mockWrite);
        order.push('tx:commit');
        return r;
      });
      await claimListing({
        input: { appListingId: APP_ID, targetUserId: TARGET, reason: GOOD_REASON },
        reviewerUserId: REVIEWER,
      });
      expect(order).toEqual(['tx:begin', 'delete', 'tx:commit']);
    });

    it('🔴 a GUARDED (0-row) claim deletes NOTHING — the rollback covers the seats too', async () => {
      // The reassign matches 0 rows (a concurrent action moved the listing), so the whole
      // tx throws before any cleanup. The seats belong to a listing that was not claimed.
      mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
      mockWrite.appListing.findUnique.mockResolvedValueOnce(primarySnapshot('approved'));
      mockWrite.appListing.updateMany.mockResolvedValue({ count: 0 });
      mockWrite.appCollaborator.findMany.mockResolvedValue(SEATS);
      await expect(
        claimListing({
          input: { appListingId: APP_ID, targetUserId: TARGET, reason: GOOD_REASON },
          reviewerUserId: REVIEWER,
        })
      ).rejects.toMatchObject({ code: 'NOT_TRANSITIONABLE' });
      expect(mockWrite.appCollaborator.deleteMany).not.toHaveBeenCalled();
      expect(mockWrite.appOwnershipTransfer.updateMany).not.toHaveBeenCalled();
    });

    /**
     * 🔴 THE PRE-MIGRATION WINDOW. These tables are manual-apply (DB rule #8). A
     * statement against a missing relation ABORTS the surrounding Postgres transaction
     * and no `catch` can undo that — every later statement fails 25P02 — so the
     * degrade-to-fallback CANNOT live inside the tx. It is a probe issued BEFORE one is
     * opened, and a missing table must leave the claim behaving exactly as it did before
     * this feature existed.
     */
    describe('the tables may not exist yet', () => {
      /** What Prisma raises for a missing relation. */
      const MISSING = Object.assign(new Error('relation "app_collaborators" does not exist'), {
        code: 'P2021',
      });

      it('🔴 a missing table SKIPS the remediation and the claim still succeeds', async () => {
        armClaim();
        mockRead.appCollaborator.count.mockRejectedValue(MISSING);
        const res = await claimListing({
          input: { appListingId: APP_ID, targetUserId: TARGET, reason: GOOD_REASON },
          reviewerUserId: REVIEWER,
        });
        expect(res).toEqual({ appListingId: APP_ID, userId: TARGET });
        // Nothing collaborator-shaped is issued INSIDE the tx — which is the point: any
        // one of these would have aborted it.
        expect(mockWrite.appCollaborator.findMany).not.toHaveBeenCalled();
        expect(mockWrite.appCollaborator.deleteMany).not.toHaveBeenCalled();
        expect(mockWrite.appOwnershipTransfer.updateMany).not.toHaveBeenCalled();
        // …and the claim's own audit event is still written.
        expect(mockWrite.appListingModerationEvent.create).toHaveBeenCalledTimes(1);
      });

      it('🔴 the probe is issued BEFORE the transaction opens', async () => {
        // If it ran inside, the missing-table error would abort the tx and the `catch`
        // would be decorative — the whole reason it is out here.
        const order: string[] = [];
        mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
        mockWrite.appListing.findUnique.mockResolvedValueOnce(primarySnapshot('approved'));
        mockRead.appCollaborator.count.mockImplementation(async () => {
          order.push('probe');
          return 0;
        });
        mockWrite.$transaction.mockImplementation(
          async (cb: (tx: WriteMock) => Promise<unknown>) => {
            order.push('tx:begin');
            return cb(mockWrite);
          }
        );
        await claimListing({
          input: { appListingId: APP_ID, targetUserId: TARGET, reason: GOOD_REASON },
          reviewerUserId: REVIEWER,
        });
        expect(order).toEqual(['probe', 'tx:begin']);
      });

      it('🔴 a NON-missing-table error still propagates — this is not a blanket swallow', async () => {
        // The degrade is narrow by design. A connection failure or a genuine query bug
        // must not be turned into "no seats to clean", which would silently skip the
        // remediation on every claim.
        //
        // 🔴 Only the REPLICA read is armed here, deliberately: this call throws at the
        // probe, BEFORE the transaction opens, so an `armClaim()` would leave an
        // unconsumed `mockResolvedValueOnce` on `mockWrite.appListing.findUnique`.
        // `vi.clearAllMocks()` clears recorded calls but NOT the once-queue, so that
        // value would be handed to the NEXT suite's first in-tx primary read — which is
        // how one leaked `Once` cascaded into 14 unrelated failures while this file was
        // being written.
        mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
        mockRead.appCollaborator.count.mockRejectedValue(new Error('connection reset'));
        await expect(
          claimListing({
            input: { appListingId: APP_ID, targetUserId: TARGET, reason: GOOD_REASON },
            reviewerUserId: REVIEWER,
          })
        ).rejects.toThrow('connection reset');
      });
    });
  });
});

// ---------------------------------------------------------------------------
// purgeListing
// ---------------------------------------------------------------------------

describe('purgeListing', () => {
  it('writes the audit event BEFORE the hard delete (so the event captures the snapshot)', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
    mockWrite.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
    const res = await purgeListing({
      input: { appListingId: APP_ID, reason: 'confirmed impersonation' },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({ appListingId: APP_ID, purged: true });

    // ORDER: event.create must be invoked before appListing.deleteMany.
    const createOrder = mockWrite.appListingModerationEvent.create.mock.invocationCallOrder[0];
    const deleteOrder = mockWrite.appListing.deleteMany.mock.invocationCallOrder[0];
    expect(createOrder).toBeLessThan(deleteOrder);

    // The event snapshots the pre-delete status + slug; the delete targets the id
    // (kind-guarded — offsite-only, defense-in-depth on the destructive op).
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data).toMatchObject({
      action: 'purge',
      slug: SLUG,
      before: { status: 'removed' },
    });
    expect(mockWrite.appListing.deleteMany).toHaveBeenCalledWith({
      where: {
        id: APP_ID,
        // 🔴 LITERAL, not the service's own exported constant — an assertion built from
        // the implementation cannot notice the implementation changing. The delete is
        // guarded to the two purgeable shapes: any off-site row, or an on-site ORPHAN
        // PRE-APPROVAL DRAFT. `revisionOfId: null` is the term that keeps a shadow media
        // revision of a LIVE app out of it (a shadow is also kind-of-parent + draft +
        // appBlockId:null); see offsite-moderation.service.purge-onsite-draft.test.ts.
        OR: [
          { kind: 'offsite' },
          { kind: 'onsite', status: 'draft', appBlockId: null, revisionOfId: null },
        ],
        // A connect listing that went live in between is not deleted.
        NOT: { connectClientId: { not: null }, status: { in: ['approved', 'removed'] } },
      },
    });
  });

  it('purges regardless of the source status (approved allowed), snapshotting it', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
    mockWrite.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
    await purgeListing({
      input: { appListingId: APP_ID, reason: 'spam expunge' },
      reviewerUserId: REVIEWER,
    });
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data.before).toEqual({
      status: 'approved',
    });
  });

  it('snapshots before.status + slug from the in-tx PRIMARY read, not the (lagging) replica classify', async () => {
    // Replica classify sees a STALE `approved`/old-slug; the primary tx read sees the
    // true current `removed`/new-slug. The audit `before` must reflect the PRIMARY.
    mockRead.appListing.findUnique.mockResolvedValueOnce({
      id: APP_ID,
      kind: 'offsite',
      status: 'approved',
      slug: 'stale-slug',
      appBlockId: null,
      revisionOfId: null,
    });
    mockWrite.appListing.findUnique.mockResolvedValueOnce({
      status: 'removed',
      slug: 'fresh-slug',
      kind: 'offsite',
      name: null,
      appBlockId: null,
      revisionOfId: null,
    });
    await purgeListing({
      input: { appListingId: APP_ID, reason: 'confirmed impersonation' },
      reviewerUserId: REVIEWER,
    });
    // The in-tx primary read is what feeds the snapshot. It must SELECT every field the
    // purgeability predicate reads — a select that omitted `appBlockId`/`revisionOfId`
    // would hand `isPurgeableListing` `undefined` for them, so an on-site row would fail
    // the guard for the wrong reason (or pass it, if the terms were ever inverted).
    expect(mockWrite.appListing.findUnique).toHaveBeenCalledWith({
      where: { id: APP_ID },
      select: {
        status: true,
        slug: true,
        kind: true,
        userId: true,
        name: true,
        appBlockId: true,
        revisionOfId: true,
        connectClientId: true,
        // The relation term's projection. Without it `isPurgeableListing` would read
        // `undefined` for the pending-request count — which THROWS rather than defaulting
        // to "not under review", so the destructive op refuses instead of proceeding.
      },
    });
    const data = mockWrite.appListingModerationEvent.create.mock.calls[0][0].data;
    expect(data.before).toEqual({ status: 'removed' });
    expect(data.slug).toBe('fresh-slug');
  });

  // An `approved`/`removed` on-site listing has a backing AppBlock whose runtime serving
  // gate reads `app_blocks.status` — deleting the listing row would hide the store card
  // while leaving the hosted app serving. `delistListing` is the correct action for those.
  // Only an on-site ORPHAN PRE-APPROVAL DRAFT is purgeable; that arm is covered in
  // offsite-moderation.service.purge-onsite-draft.test.ts.
  it('rejects a NON-DRAFT on-site listing at the replica classify (no tx)', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed', 'onsite'));
    await expect(
      purgeListing({
        input: { appListingId: APP_ID, reason: 'spam expunge' },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
  });

  it('a row that vanished/turned non-offsite between classify and the in-tx primary read → NOT_FOUND, ZERO events', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
    // Passed the replica classify, but the primary tx read finds it gone.
    mockWrite.appListing.findUnique.mockResolvedValueOnce(null);
    await expect(
      purgeListing({
        input: { appListingId: APP_ID, reason: 'spam expunge' },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    // Guard threw before the event write.
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
    expect(mockWrite.appListing.deleteMany).not.toHaveBeenCalled();
  });

  it('a raced delete (0-count) → NOT_FOUND', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
    mockWrite.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
    mockWrite.appListing.deleteMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      purgeListing({
        input: { appListingId: APP_ID, reason: 'spam expunge' },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  // The removed row is what keeps a delisted connect app "listed but undeclared" at the auth hub;
  // with no row left the app reads as unlisted and gets offline access back.
  describe('an off-site CONNECT listing that was ever live is refused', () => {
    const connect = (status: string) => ({
      ...offsiteListing(status),
      connectClientId: 'oc_connect',
    });
    const purge = () =>
      purgeListing({
        input: { appListingId: APP_ID, reason: 'spam expunge' },
        reviewerUserId: REVIEWER,
      });
    const expectNothingDeleted = () => {
      expect(mockWrite.appListing.deleteMany).not.toHaveBeenCalled();
      expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
    };

    it.each(['removed', 'approved'])('status %s → refused, nothing deleted', async (status) => {
      mockRead.appListing.findUnique.mockResolvedValueOnce(connect(status));
      mockWrite.appListing.findUnique.mockResolvedValueOnce(connect(status));
      await expect(purge()).rejects.toMatchObject({
        code: 'NOT_TRANSITIONABLE',
        message: expect.stringContaining('Delist it instead'),
      });
      expectNothingDeleted();
    });

    it('a pending listing an approved publish request points at → refused', async () => {
      mockRead.appListing.findUnique.mockResolvedValueOnce(connect('pending'));
      mockWrite.appListing.findUnique.mockResolvedValueOnce(connect('pending'));
      mockWrite.appListingPublishRequest.findFirst.mockImplementation(
        async (a: { where: { appListingId: string; status: string } }) =>
          a.where.appListingId === APP_ID && a.where.status === 'approved' ? { id: 'alpr_1' } : null
      );
      await expect(purge()).rejects.toMatchObject({ code: 'NOT_TRANSITIONABLE' });
      expectNothingDeleted();
    });

    it('a pending listing with a moderation event → refused', async () => {
      mockRead.appListing.findUnique.mockResolvedValueOnce(connect('pending'));
      mockWrite.appListing.findUnique.mockResolvedValueOnce(connect('pending'));
      mockWrite.appListingModerationEvent.findFirst.mockImplementation(
        async (a: { where: { appListingId?: string } }) =>
          a.where.appListingId === APP_ID ? { id: 'alme_old' } : null
      );
      await expect(purge()).rejects.toMatchObject({ code: 'NOT_TRANSITIONABLE' });
      expectNothingDeleted();
    });

    it.each(['draft', 'pending', 'rejected'])(
      'a never-live connect listing (%s) is still purged',
      async (status) => {
        mockRead.appListing.findUnique.mockResolvedValueOnce(connect(status));
        mockWrite.appListing.findUnique.mockResolvedValueOnce(connect(status));
        await expect(purge()).resolves.toEqual({ appListingId: APP_ID, purged: true });
        expect(mockWrite.appListing.deleteMany).toHaveBeenCalledTimes(1);
      }
    );

    it('a removed off-site listing with no connect client is still purged', async () => {
      mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
      mockWrite.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
      mockWrite.appListingModerationEvent.findFirst.mockResolvedValue({ id: 'alme_old' });
      await expect(purge()).resolves.toEqual({ appListingId: APP_ID, purged: true });
      expect(mockWrite.appListing.deleteMany).toHaveBeenCalledTimes(1);
    });
  });
});

// ---------------------------------------------------------------------------
// resolveReport / dismissReport
// ---------------------------------------------------------------------------

describe('resolveReport / dismissReport', () => {
  const report = {
    id: REPORT_ID,
    status: 'pending',
    appListingId: APP_ID,
    appListing: { slug: SLUG },
  };

  it('resolveReport flips pending → resolved (guarded) + a report-resolve event with the note', async () => {
    mockRead.appListingReport.findUnique.mockResolvedValueOnce(report);
    await resolveReport({
      input: { reportId: REPORT_ID, note: '  handled  ' },
      reviewerUserId: REVIEWER,
    });
    expect(mockWrite.appListingReport.updateMany).toHaveBeenCalledWith({
      where: { id: REPORT_ID, status: 'pending' },
      data: { status: 'resolved', resolvedByUserId: REVIEWER, resolvedAt: expect.any(Date) },
    });
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data).toMatchObject({
      action: 'report-resolve',
      reportId: REPORT_ID,
      slug: SLUG,
      reason: 'handled', // trimmed note
      before: { status: 'pending' },
      after: { status: 'resolved' },
    });
  });

  it('dismissReport flips pending → dismissed + a report-dismiss event; empty note → null reason', async () => {
    mockRead.appListingReport.findUnique.mockResolvedValueOnce(report);
    await dismissReport({ input: { reportId: REPORT_ID }, reviewerUserId: REVIEWER });
    expect(mockWrite.appListingReport.updateMany).toHaveBeenCalledWith({
      where: { id: REPORT_ID, status: 'pending' },
      data: { status: 'dismissed', resolvedByUserId: REVIEWER, resolvedAt: expect.any(Date) },
    });
    const data = mockWrite.appListingModerationEvent.create.mock.calls[0][0].data;
    expect(data.action).toBe('report-dismiss');
    expect(data.reason).toBeNull();
  });

  it('a non-pending report → REPORT_NOT_PENDING, ZERO events', async () => {
    mockRead.appListingReport.findUnique.mockResolvedValueOnce({ ...report, status: 'resolved' });
    mockWrite.appListingReport.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      resolveReport({ input: { reportId: REPORT_ID }, reviewerUserId: REVIEWER })
    ).rejects.toMatchObject({ code: 'REPORT_NOT_PENDING' });
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
  });

  it('a missing report → NOT_FOUND (no tx)', async () => {
    mockRead.appListingReport.findUnique.mockResolvedValueOnce(null);
    await expect(
      dismissReport({ input: { reportId: REPORT_ID }, reviewerUserId: REVIEWER })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// listModerationEvents
// ---------------------------------------------------------------------------

describe('listModerationEvents', () => {
  const evt = (id: string) => ({
    id,
    appListingId: APP_ID,
    slug: SLUG,
    action: 'delist',
    reason: 'r',
    detail: null,
    before: { status: 'approved' },
    after: { status: 'removed' },
    reportId: null,
    createdAt: new Date(),
    actor: { id: REVIEWER, username: 'mod', image: null },
  });

  it('is newest-first with an id tie-break, capped at 50, keyset-paginated', async () => {
    mockRead.appListingModerationEvent.findMany.mockResolvedValueOnce([
      evt('alme_3'),
      evt('alme_2'),
      evt('alme_1'),
    ]);
    const res = await listModerationEvents({ appListingId: APP_ID, limit: 2 });
    expect(res.items).toHaveLength(2);
    expect(res.nextCursor).toBe('alme_2');

    const args = mockRead.appListingModerationEvent.findMany.mock.calls[0][0];
    expect(args.where).toEqual({ appListingId: APP_ID });
    expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
    expect(args.take).toBe(3); // 2 + 1
  });

  it('caps limit at 50 and projects a PII-safe shape (actor chip, no raw actorUserId FK)', async () => {
    mockRead.appListingModerationEvent.findMany.mockResolvedValueOnce([]);
    await listModerationEvents({ appListingId: APP_ID, limit: 999 });
    const args = mockRead.appListingModerationEvent.findMany.mock.calls[0][0];
    expect(args.take).toBe(51);
    expect(args.select.actor).toEqual({ select: { id: true, username: true, image: true } });
    expect(args.select.actorUserId).toBeUndefined();
  });

  it('nextCursor is null on the last page', async () => {
    mockRead.appListingModerationEvent.findMany.mockResolvedValueOnce([evt('alme_1')]);
    const res = await listModerationEvents({ appListingId: APP_ID });
    expect(res.nextCursor).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// resetListingToPending (W13 post-approval mgmt) — MOD bounce back to review.
// ---------------------------------------------------------------------------

describe('resetListingToPending', () => {
  /** The in-tx PRIMARY snapshot shape reset reads (userId + status + kind + slug + name). */
  function primary(status: string, kind = 'offsite') {
    return { userId: OWNER, status, kind, slug: SLUG, name: 'Cool App' };
  }

  it('flips approved → pending, mints a fresh pending request owned by the OWNER, writes ONE reset event + notifies', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
    mockWrite.appListing.findUnique.mockResolvedValueOnce(primary('approved'));
    const res = await resetListingToPending({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(res).toMatchObject({ appListingId: APP_ID, status: 'pending' });
    expect(res.publishRequestId).toMatch(/^alpr_test_/);

    // Guarded flip approved → pending (offsite).
    expect(mockWrite.appListing.updateMany).toHaveBeenCalledWith({
      where: { id: APP_ID, kind: 'offsite', status: 'approved' },
      data: { status: 'pending' },
    });
    // A fresh pending request re-enters the queue, SUBMITTED-BY THE OWNER (not the mod).
    expect(mockWrite.appListingPublishRequest.create).toHaveBeenCalledTimes(1);
    expect(mockWrite.appListingPublishRequest.create.mock.calls[0][0].data).toMatchObject({
      appListingId: APP_ID,
      kind: 'offsite',
      slug: SLUG,
      submittedByUserId: OWNER,
      status: 'pending',
    });
    // Exactly one reset-to-pending audit event.
    expect(mockWrite.appListingModerationEvent.create).toHaveBeenCalledTimes(1);
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data).toMatchObject({
      action: 'reset-to-pending',
      actorUserId: REVIEWER,
      reason: GOOD_REASON,
      before: { status: 'approved' },
      after: { status: 'pending' },
    });
    // Owner notified their app needs re-review.
    expect(mockNotify).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'app-listing-reset-to-pending',
        userId: OWNER,
        details: expect.objectContaining({ slug: SLUG, reason: GOOD_REASON }),
      })
    );
  });

  it('a non-approved (guard 0-count) listing → NOT_TRANSITIONABLE, ZERO events/requests/notif', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
    mockWrite.appListing.findUnique.mockResolvedValueOnce(primary('removed'));
    mockWrite.appListing.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      resetListingToPending({
        input: { appListingId: APP_ID, reason: GOOD_REASON },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toMatchObject({ code: 'NOT_TRANSITIONABLE' });
    expect(mockWrite.appListingPublishRequest.create).not.toHaveBeenCalled();
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('a missing / on-site listing → generic NOT_FOUND (offsite-only), no tx', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved', 'onsite'));
    await expect(
      resetListingToPending({
        input: { appListingId: APP_ID, reason: GOOD_REASON },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(mockWrite.$transaction).not.toHaveBeenCalled();
  });

  it('a too-short reason is a BAD_REQUEST with no DB touch', async () => {
    await expect(
      resetListingToPending({
        input: { appListingId: APP_ID, reason: 'x' },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toBeInstanceOf(TRPCError);
    expect(mockRead.appListing.findUnique).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// unpublishOwnListing / republishOwnListing (owner) — the safety guard is load-bearing.
// ---------------------------------------------------------------------------

describe('unpublishOwnListing', () => {
  function ownerPrimary(
    status: string,
    kind = 'offsite',
    userId = OWNER,
    appBlockId: string | null = null
  ) {
    // `externalUrl` present for the same reason as `offsiteListing` above: republish
    // is a go-live and runs the off-site actionability gate.
    return {
      userId,
      status,
      kind,
      slug: SLUG,
      name: 'Cool App',
      appBlockId,
      externalUrl: kind === 'offsite' ? EXTERNAL_URL : null,
      connectClientId: null,
    };
  }

  it('OWNER hides their approved OFF-SITE listing (approved → removed) + one owner-unpublish event, no notif/publish-request/block-flip', async () => {
    mockWrite.appListing.findUnique.mockResolvedValueOnce(ownerPrimary('approved'));
    const res = await unpublishOwnListing({
      input: { appListingId: APP_ID },
      userId: OWNER,
    });
    expect(res).toEqual({ appListingId: APP_ID, status: 'removed' });
    expect(mockWrite.appListing.updateMany).toHaveBeenCalledWith({
      where: { id: APP_ID, kind: 'offsite', status: 'approved' },
      data: { status: 'removed' },
    });
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data).toMatchObject({
      action: 'owner-unpublish',
      actorUserId: OWNER,
      before: { status: 'approved' },
      after: { status: 'removed' },
    });
    // OFF-SITE: no backing block to suspend.
    expect(mockWrite.appBlock.updateMany).not.toHaveBeenCalled();
    // Pure visibility toggle — no re-review artifact, no owner self-notification.
    expect(mockWrite.appListingPublishRequest.create).not.toHaveBeenCalled();
    expect(mockNotify).not.toHaveBeenCalled();
  });

  it('🔴 ON-SITE full takedown: flips BOTH app_listings AND the backing app_blocks (approved → suspended) in ONE tx + owner-unpublish event', async () => {
    mockWrite.appListing.findUnique.mockResolvedValueOnce(
      ownerPrimary('approved', 'onsite', OWNER, BLOCK_ID)
    );
    const res = await unpublishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
    expect(res).toEqual({ appListingId: APP_ID, status: 'removed' });
    // The listing flip is kind-scoped to onsite.
    expect(mockWrite.appListing.updateMany).toHaveBeenCalledWith({
      where: { id: APP_ID, kind: 'onsite', status: 'approved' },
      data: { status: 'removed' },
    });
    // The backing block is suspended (guarded to approved) so the runtime stops serving.
    expect(mockWrite.appBlock.updateMany).toHaveBeenCalledWith({
      where: { id: BLOCK_ID, status: 'approved' },
      data: { status: 'suspended' },
    });
    expect(mockWrite.apiKey.deleteMany).toHaveBeenCalledWith({
      where: { clientId: 'appblk-held-app', type: { in: ['Access', 'Refresh'] } },
    });
    expect(mockRevokeOrchestratorTokens).toHaveBeenCalledWith({ userId: 8 });
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data).toMatchObject({
      action: 'owner-unpublish',
      before: { status: 'approved' },
      after: { status: 'removed' },
    });
  });

  it('a NON-owner caller → NOT_OWNED (FORBIDDEN), no flip/event', async () => {
    mockWrite.appListing.findUnique.mockResolvedValueOnce(
      ownerPrimary('approved', 'offsite', OWNER)
    );
    await expect(
      unpublishOwnListing({ input: { appListingId: APP_ID }, userId: 999 })
    ).rejects.toMatchObject({ name: 'OffsiteModerationError', code: 'NOT_OWNED' });
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appBlock.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
  });

  it('a non-approved owned listing → NOT_TRANSITIONABLE', async () => {
    mockWrite.appListing.findUnique.mockResolvedValueOnce(ownerPrimary('removed'));
    await expect(
      unpublishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER })
    ).rejects.toMatchObject({ code: 'NOT_TRANSITIONABLE' });
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
  });

  it('a missing listing → generic NOT_FOUND', async () => {
    mockWrite.appListing.findUnique.mockResolvedValueOnce(null);
    await expect(
      unpublishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('republishOwnListing (🔴 the last-event safety guard)', () => {
  function ownerPrimary(
    status: string,
    kind = 'offsite',
    userId = OWNER,
    appBlockId: string | null = null
  ) {
    // `externalUrl` present for the same reason as `offsiteListing` above: republish
    // is a go-live and runs the off-site actionability gate.
    return {
      userId,
      status,
      kind,
      slug: SLUG,
      name: 'Cool App',
      appBlockId,
      externalUrl: kind === 'offsite' ? EXTERNAL_URL : null,
      connectClientId: null,
    };
  }

  it('OWNER restores their OWN owner-unpublished OFF-SITE listing (removed → approved) + owner-republish event, no block-flip', async () => {
    mockWrite.appListing.findUnique.mockResolvedValueOnce(ownerPrimary('removed'));
    // The most-recent event is the owner's own unpublish → restore allowed.
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValueOnce(ownerUnpublishEvent());
    const res = await republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
    expect(res).toEqual({ appListingId: APP_ID, status: 'approved' });
    expect(mockWrite.appListing.updateMany).toHaveBeenCalledWith({
      where: { id: APP_ID, kind: 'offsite', status: 'removed' },
      data: { status: 'approved' },
    });
    expect(mockWrite.appBlock.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data).toMatchObject({
      action: 'owner-republish',
      before: { status: 'removed' },
      after: { status: 'approved' },
    });
  });

  it('🔴 ON-SITE republish restores BOTH app_listings AND the backing app_blocks (suspended → approved) in ONE tx + owner-republish event', async () => {
    mockWrite.appListing.findUnique.mockResolvedValueOnce(
      ownerPrimary('removed', 'onsite', OWNER, BLOCK_ID)
    );
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValueOnce(ownerUnpublishEvent());
    const res = await republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
    expect(res).toEqual({ appListingId: APP_ID, status: 'approved' });
    expect(mockWrite.appListing.updateMany).toHaveBeenCalledWith({
      where: { id: APP_ID, kind: 'onsite', status: 'removed' },
      data: { status: 'approved' },
    });
    expect(mockWrite.appBlock.updateMany).toHaveBeenCalledWith({
      where: { id: BLOCK_ID, status: 'suspended' },
      data: { status: 'approved' },
    });
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data).toMatchObject({
      action: 'owner-republish',
    });
  });

  function openHoldForRepublish() {
    mockWrite.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join('?').includes('app_publish_request_holds') ? [{ id: 12, slug: 'held-app' }] : []
    );
  }

  it('🔴 the owner republishing an on-site app is refused, and the block stays suspended', async () => {
    openHoldForRepublish();
    mockWrite.appListing.findUnique.mockResolvedValueOnce(
      ownerPrimary('removed', 'onsite', OWNER, BLOCK_ID)
    );
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValueOnce(ownerUnpublishEvent());
    const err = await republishOwnListing({
      input: { appListingId: APP_ID },
      userId: OWNER,
    }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'NOT_TRANSITIONABLE' });
    // 🔴 The owner is told plainly that a moderator hold is on the app, and nothing more.
    expect((err as Error).message).toBe(
      "A moderator hold is on this app, so it can't be republished right now. Contact support."
    );
    expect((err as Error).message).not.toContain('held-app');
    expect(mockWrite.appBlock.updateMany).not.toHaveBeenCalled();
  });

  it('once a moderator clears the hold, the same republish restores the app', async () => {
    mockWrite.$queryRaw.mockImplementation(async () => []);
    mockWrite.appListing.findUnique.mockResolvedValueOnce(
      ownerPrimary('removed', 'onsite', OWNER, BLOCK_ID)
    );
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValueOnce(ownerUnpublishEvent());
    await expect(
      republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER })
    ).resolves.toEqual({ appListingId: APP_ID, status: 'approved' });
    expect(mockWrite.appBlock.updateMany).toHaveBeenCalledWith({
      where: { id: BLOCK_ID, status: 'suspended' },
      data: { status: 'approved' },
    });
  });

  it('fails closed when the holds cannot be read', async () => {
    mockWrite.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      if (strings.join('?').includes('app_publish_request_holds'))
        throw new Error('relation "app_publish_request_holds" does not exist');
      return [];
    });
    mockWrite.appListing.findUnique.mockResolvedValueOnce(
      ownerPrimary('removed', 'onsite', OWNER, BLOCK_ID)
    );
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValueOnce(ownerUnpublishEvent());
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const err = await republishOwnListing({
        input: { appListingId: APP_ID },
        userId: OWNER,
      }).catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'NOT_TRANSITIONABLE' });
      expect((err as Error).message).not.toMatch(/hold|review|moderat/i);
      expect(mockWrite.appBlock.updateMany).not.toHaveBeenCalled();
    } finally {
      quiet.mockRestore();
    }
  });

  it('🔴 ON-SITE republish FORBIDDEN when the last event is a MOD delist — no listing flip AND no block flip', async () => {
    mockWrite.appListing.findUnique.mockResolvedValueOnce(
      ownerPrimary('removed', 'onsite', OWNER, BLOCK_ID)
    );
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValueOnce({ action: 'delist' });
    await expect(
      republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appBlock.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
  });

  it('ON-SITE republish whose block-restore flip is a 0-count (drift) still restores the listing', async () => {
    mockWrite.appListing.findUnique.mockResolvedValueOnce(
      ownerPrimary('removed', 'onsite', OWNER, BLOCK_ID)
    );
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValueOnce(ownerUnpublishEvent());
    // The backing block wasn't `suspended` → the guarded block flip matches 0 rows.
    mockWrite.appBlock.updateMany.mockResolvedValueOnce({ count: 0 });
    const res = await republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
    // The listing is still restored (non-fatal) — visibility IS back.
    expect(res).toEqual({ appListingId: APP_ID, status: 'approved' });
  });

  it('🔴 FORBIDDEN when the last event is a MOD delist (takedown-for-cause) — no flip, no event', async () => {
    mockWrite.appListing.findUnique.mockResolvedValueOnce(ownerPrimary('removed'));
    // The most-recent event is a moderator delist → owner may NOT self-restore.
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValueOnce({ action: 'delist' });
    await expect(
      republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER })
    ).rejects.toMatchObject({ name: 'OffsiteModerationError', code: 'FORBIDDEN' });
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
  });

  it('🔴 FORBIDDEN when the last event is a MOD purge', async () => {
    mockWrite.appListing.findUnique.mockResolvedValueOnce(ownerPrimary('removed'));
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValueOnce({ action: 'purge' });
    await expect(
      republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('FORBIDDEN when there is NO prior event (cannot prove owner-initiated removal)', async () => {
    mockWrite.appListing.findUnique.mockResolvedValueOnce(ownerPrimary('removed'));
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValueOnce(null);
    await expect(
      republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('a NON-owner caller → NOT_OWNED (FORBIDDEN)', async () => {
    mockWrite.appListing.findUnique.mockResolvedValueOnce(
      ownerPrimary('removed', 'offsite', OWNER)
    );
    await expect(
      republishOwnListing({ input: { appListingId: APP_ID }, userId: 999 })
    ).rejects.toMatchObject({ code: 'NOT_OWNED' });
    // Ownership fails before the last-event check + the flip.
    expect(mockWrite.appListingModerationEvent.findFirst).not.toHaveBeenCalled();
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
  });

  it('a non-removed owned listing → NOT_TRANSITIONABLE (before the last-event check)', async () => {
    mockWrite.appListing.findUnique.mockResolvedValueOnce(ownerPrimary('approved'));
    await expect(
      republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER })
    ).rejects.toMatchObject({ code: 'NOT_TRANSITIONABLE' });
    expect(mockWrite.appListingModerationEvent.findFirst).not.toHaveBeenCalled();
  });

  // 🔴 Item 1 audit fix — the go-live scan-clean gate on the OWNER republish path
  // (the primary exploit: owner-unpublish leaves iconId/coverId set + the removed
  // listing stays directly asset-editable, so an owner could attach a still-scanning
  // / later-Blocked image then self-restore). Runs AFTER the last-event guard, BEFORE
  // the flip.
  it('go-live scan gate: REFUSES republish when an asset is still scanning (no flip)', async () => {
    mockWrite.appListing.findUnique.mockResolvedValue(withAssets(ownerPrimary('removed')));
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValueOnce(
      ownerUnpublishEvent(approvedAssets({ iconId: 1, coverId: 2 }))
    );
    mockWrite.image.findMany.mockImplementation(injectIngestion({ 1: 'Pending' }));
    await expect(
      republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('still scanning'),
    });
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
  });

  it('go-live scan gate: REFUSES republish when an asset was Blocked (no flip)', async () => {
    mockWrite.appListing.findUnique.mockResolvedValue(withAssets(ownerPrimary('removed')));
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValueOnce(
      ownerUnpublishEvent(approvedAssets({ iconId: 1, coverId: 2 }))
    );
    mockWrite.image.findMany.mockImplementation(injectIngestion({ 2: 'Blocked' }));
    await expect(
      republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining('blocked') });
    expect(mockWrite.appListing.updateMany).not.toHaveBeenCalled();
  });

  it('go-live scan gate: SUCCEEDS when every asset is Scanned (normal republish unaffected)', async () => {
    mockWrite.appListing.findUnique.mockResolvedValue(withAssets(ownerPrimary('removed')));
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValueOnce(
      ownerUnpublishEvent(approvedAssets({ iconId: 1, coverId: 2 }))
    );
    // Explicitly stage all-Scanned (clearAllMocks doesn't reset a prior test's impl).
    mockWrite.image.findMany.mockImplementation(injectIngestion({}));
    const res = await republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
    expect(res).toEqual({ appListingId: APP_ID, status: 'approved' });
    expect(mockWrite.appListing.updateMany).toHaveBeenCalledWith({
      where: { id: APP_ID, kind: 'offsite', status: 'removed' },
      data: { status: 'approved' },
    });
  });
});

// ---------------------------------------------------------------------------
// listMyListingModerationEvents (owner-scoped history).
// ---------------------------------------------------------------------------

describe('listMyListingModerationEvents', () => {
  const evt = (id: string) => ({
    id,
    appListingId: APP_ID,
    slug: SLUG,
    action: 'owner-unpublish',
    reason: null,
    detail: null,
    before: { status: 'approved' },
    after: { status: 'removed' },
    reportId: null,
    createdAt: new Date(),
    actor: { id: OWNER, username: 'dev', image: null },
  });

  it('returns the OWN-listing events (owner-authz) with the same newest-first keyset shape', async () => {
    // Ownership check reads the listing owner...
    mockRead.appListing.findUnique.mockResolvedValueOnce({ userId: OWNER });
    // ...then the events query returns the page.
    mockRead.appListingModerationEvent.findMany.mockResolvedValueOnce([
      evt('alme_2'),
      evt('alme_1'),
    ]);
    const res = await listMyListingModerationEvents({
      input: { appListingId: APP_ID, limit: 1 },
      userId: OWNER,
    });
    expect(res.items).toHaveLength(1);
    expect(res.nextCursor).toBe('alme_2');
    const args = mockRead.appListingModerationEvent.findMany.mock.calls[0][0];
    expect(args.where).toEqual({
      appListingId: APP_ID,
      action: {
        notIn: [
          'purge-user-storage',
          'storage-doc-hide',
          'storage-doc-unhide',
          'storage-doc-delete',
          'storage-doc-dismiss',
          'storage-doc-release',
          'storage-mark-migration',
          'storage-collection-purge',
          'offline-cut',
          'offline-cut-failed',
        ],
      },
    });
    expect(args.orderBy).toEqual([{ createdAt: 'desc' }, { id: 'desc' }]);
  });

  it('🔴 WITHHOLDS actions about a THIRD PARTY — the projection alone is not enough', async () => {
    // `purge-user-storage` is an act against ANOTHER USER's stored data that merely
    // sits inside this app. The owner projection drops before/after (where the target
    // user id lives) but KEEPS `reason` verbatim, and a purge rationale routinely names
    // the user or their report. So the ROW is excluded, not merely projected down.
    //
    // Asserted on the `where` the proc hands Prisma — the only place that decides which
    // rows leave the DB. The MOD-facing read below must NOT carry the same filter.
    mockRead.appListing.findUnique.mockResolvedValueOnce({ userId: OWNER });
    mockRead.appListingModerationEvent.findMany.mockResolvedValueOnce([]);
    await listMyListingModerationEvents({ input: { appListingId: APP_ID }, userId: OWNER });
    const ownerWhere = mockRead.appListingModerationEvent.findMany.mock.calls[0][0].where;
    expect(ownerWhere.action).toEqual({
      notIn: [
        'purge-user-storage',
        'storage-doc-hide',
        'storage-doc-unhide',
        'storage-doc-delete',
        'storage-doc-dismiss',
        'storage-doc-release',
        'storage-mark-migration',
        'storage-collection-purge',
        'offline-cut',
        'offline-cut-failed',
      ],
    });

    mockRead.appListingModerationEvent.findMany.mockResolvedValueOnce([]);
    await listModerationEvents({ appListingId: APP_ID });
    const modWhere = mockRead.appListingModerationEvent.findMany.mock.calls[1][0].where;
    expect(modWhere).toEqual({ appListingId: APP_ID });
    expect(modWhere.action).toBeUndefined();
  });

  it('🔴 uses the OWNER-scoped projection — NO acting-mod identity / reportId / detail / snapshots', async () => {
    // Privacy guard: a taken-down app's owner must not learn WHICH moderator acted
    // (harassment vector) nor read internal report/detail fields. The owner read must
    // request ONLY {id, action, reason, createdAt} — dropping actor/reportId/detail/
    // before/after (which the MOD-facing read keeps). Asserted on the `select` the proc
    // passes to Prisma (the source of truth for what leaves the DB).
    mockRead.appListing.findUnique.mockResolvedValueOnce({ userId: OWNER });
    mockRead.appListingModerationEvent.findMany.mockResolvedValueOnce([evt('alme_1')]);
    await listMyListingModerationEvents({ input: { appListingId: APP_ID }, userId: OWNER });
    const select = mockRead.appListingModerationEvent.findMany.mock.calls[0][0].select as Record<
      string,
      unknown
    >;
    expect(select).toEqual({ id: true, action: true, reason: true, createdAt: true });
    for (const dropped of [
      'actor',
      'reportId',
      'detail',
      'before',
      'after',
      'appListingId',
      'slug',
    ]) {
      expect(select).not.toHaveProperty(dropped);
    }
  });

  it('FORBIDDEN (NOT_OWNED) on a listing the caller does NOT own — no events read', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce({ userId: 12345 });
    await expect(
      listMyListingModerationEvents({ input: { appListingId: APP_ID }, userId: OWNER })
    ).rejects.toMatchObject({ name: 'OffsiteModerationError', code: 'NOT_OWNED' });
    expect(mockRead.appListingModerationEvent.findMany).not.toHaveBeenCalled();
  });

  it('NOT_FOUND on a missing listing', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(null);
    await expect(
      listMyListingModerationEvents({ input: { appListingId: APP_ID }, userId: OWNER })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('OffsiteModerationError (PR3/PR4 + W13 codes)', () => {
  it('carries the NOT_TRANSITIONABLE / REPORT_NOT_PENDING / INVALID_TARGET_USER / NOT_OWNED / FORBIDDEN codes', () => {
    expect(new OffsiteModerationError('NOT_TRANSITIONABLE', 'x').code).toBe('NOT_TRANSITIONABLE');
    expect(new OffsiteModerationError('REPORT_NOT_PENDING', 'x').code).toBe('REPORT_NOT_PENDING');
    expect(new OffsiteModerationError('INVALID_TARGET_USER', 'x').code).toBe('INVALID_TARGET_USER');
    expect(new OffsiteModerationError('NOT_OWNED', 'x').code).toBe('NOT_OWNED');
    expect(new OffsiteModerationError('FORBIDDEN', 'x').code).toBe('FORBIDDEN');
  });
});

// ---------------------------------------------------------------------------
// 🔴 republishOwnListing — GO-LIVE RATING FLOOR (UNIFORM, both kinds).
//
// The hole this closes: republish is an OWNER-driven go-live with NO human in the
// loop, and a `removed` listing is directly asset-editable. The attach path rejects
// only `Blocked`/`NotFound` images, never a `Scanned` MATURE one, and neither
// pre-existing gate inspects maturity — so `unpublish → attach mature media →
// republish` put mature store art back under an unchanged declared rating, which
// passes `listingMatureFilter(redCapable=false)` (`content_rating NOT IN ('r','x')`).
//
// UNIFORM BY DESIGN — the floor is applied identically to BOTH kinds, matching the
// on-site draft go-live (`publish-request.service.ts`, "🔴 RATING FLOOR (go-live)")
// which already runs the manifest-declared rating through THIS SAME helper. The raise
// targets `AppListing.contentRating` (the store card); the runtime serving gate reads
// `AppBlock.contentRating`, a separate column.
//
// 🔴 COVERAGE HONESTY. Cases labelled `[INVARIANT GUARD]` are green at `origin/main`
// too — they pin behaviour this change must NOT alter and are deliberately NOT counted
// as regression coverage. Everything else is RED at `origin/main`.
//
// Levels are the REAL enum (`src/server/common/enums.ts`): PG=1, PG13=2, R=4, X=8.
// The ladder is `['g','pg','pg13','r','x']`; `deriveContentRatingFromAssets` picks the
// minimal rating covering the MAX asset level, so R(4)→'r' and X(8)→'x' — those are
// exactly the two values `listingMatureFilter` hides, which is why the fixtures use
// them rather than the level-2 art that happens to be live today.
// ---------------------------------------------------------------------------
describe('republishOwnListing — go-live RATING FLOOR (uniform, both kinds)', () => {
  /** Pairwise-distinct asset ids, so a wrong-bind mutant cannot alias two of them. */
  const ICON_ID = 101;
  const COVER_ID = 202;
  const SHOT_ID = 303;
  /**
   * DERIVED from the enum, not hand-typed. A local `const LVL_R = 4` is a guard spelled
   * rather than structural: it keeps passing after the enum's bits move, and the test
   * would then be asserting a ladder position that no longer exists.
   * `~/server/common/enums` has ZERO imports of its own, so this pulls no module graph.
   */
  const LVL_NONE = 0;
  const LVL_PG = NsfwLevel.PG;
  const LVL_PG13 = NsfwLevel.PG13;
  const LVL_R = NsfwLevel.R;
  const LVL_X = NsfwLevel.X;

  function ownerPrimary(opts: { kind: string; contentRating: string | null }) {
    return {
      userId: OWNER,
      status: 'removed',
      kind: opts.kind,
      slug: SLUG,
      name: 'Cool App',
      appBlockId: opts.kind === 'onsite' ? BLOCK_ID : null,
      contentRating: opts.contentRating,
      externalUrl: opts.kind === 'offsite' ? EXTERNAL_URL : null,
      connectClientId: null,
    };
  }

  /**
   * Wire the FOUR `appListing.findUnique` reads republish performs, in order:
   *   1. `loadOwnedListingInTx`             → the owned-listing snapshot (+ contentRating)
   *   2. `assertListingAssetsScanCleanInTx` → the asset ids for the scan gate
   *   3. `assertOffsiteListingActionableInTx` → kind/slug/externalUrl/connectClientId
   *   4. `resolveListingRatingFloorInTx`    → the asset ids for the maturity derive
   * plus the screenshot + image reads (2) and (4) share.
   *
   * 🔴 The blanket shape carries `kind`/`slug`/`externalUrl`/`connectClientId` as well
   * as the asset ids. Without them read (3) sees `kind: undefined`, and
   * `checkOffsiteListingActionable` returns `skipped` on `kind !== 'offsite'` — i.e. a
   * thinner fixture SILENTLY DISARMS the actionability gate and the floor would only
   * ever be reached past a gate that never ran. Carrying them makes the floor reachable
   * on an input no earlier check rejects, which is the point.
   *
   * `levels` maps image id → nsfwLevel; every image also carries `ingestion` so the
   * pre-existing scan gate is satisfied.
   */
  function wire(opts: {
    kind: string;
    contentRating: string | null;
    icon?: number | null;
    cover?: number | null;
    shots?: number[];
    levels?: Record<number, number>;
    ingestion?: string;
  }) {
    const icon = opts.icon === undefined ? ICON_ID : opts.icon;
    const cover = opts.cover === undefined ? COVER_ID : opts.cover;
    const shots = opts.shots ?? [SHOT_ID];
    const levels = opts.levels ?? {};
    const ingestion = opts.ingestion ?? 'Scanned';

    // 🔴 Re-established on EVERY wire(), not left to `beforeEach`: `vi.clearAllMocks()`
    // clears call history but NOT implementations, so a `mockResolvedValue` /
    // `mockImplementation` set by an earlier test leaks forward and can silently disarm
    // a later one (green for the wrong reason).
    mockWrite.appListingReport.create.mockImplementation(async (a: { data: unknown }) => a.data);
    mockWrite.appListing.findUnique.mockResolvedValue({
      iconId: icon,
      coverId: cover,
      kind: opts.kind,
      slug: SLUG,
      externalUrl: opts.kind === 'offsite' ? EXTERNAL_URL : null,
      connectClientId: null,
    });
    mockWrite.appListing.findUnique.mockResolvedValueOnce({
      // `loadOwnedListingInTx` now also selects the asset ids (the scalar half of the
      // snapshot the review gate compares), so the FIRST read has to carry them.
      ...ownerPrimary({ kind: opts.kind, contentRating: opts.contentRating }),
      iconId: icon,
      coverId: cover,
    });
    mockWrite.appListingScreenshot.findMany.mockResolvedValue(
      shots.map((imageId) => ({ imageId }))
    );
    mockWrite.image.findMany.mockImplementation(
      async (args: { where?: { id?: { in?: number[] } } }) =>
        (args?.where?.id?.in ?? []).map((id) => ({ id, ingestion, nsfwLevel: levels[id] ?? 0 }))
    );
    // Baseline == live assets, so these tests stay on the IMMEDIATE arm and keep
    // measuring the rating floor rather than the (separately tested) review route.
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValueOnce(
      ownerUnpublishEvent(
        approvedAssets({
          iconId: icon,
          coverId: cover,
          screenshots: shots.map((imageId) => ({ imageId, caption: null })),
        })
      )
    );
  }

  /** `APP_ID` is split; the face read answers `faceLevels` by image id. */
  function splitFake(faceLevels: Record<number, number> = {}) {
    mockWrite.$queryRaw.mockImplementation(
      async (strings: TemplateStringsArray, ...v: unknown[]) => {
        const text = strings.join('?');
        if (text.includes('to_regclass'))
          return [{ present: true, can_select: true, can_insert: true, can_update: true }];
        if (text.includes('FROM app_listing_red_media')) return [{ split: v[0] === APP_ID }];
        if (text.includes('FROM "Image"')) {
          const ids = (v[0] as { values: number[] }).values;
          return ids.map((id) => ({ nsfwLevel: faceLevels[id] ?? 0 }));
        }
        return [];
      }
    );
  }

  /** The `data` payload of the listing status flip. */
  function flipData() {
    const call = mockWrite.appListing.updateMany.mock.calls.find(
      (c: [{ where?: { status?: string } }]) => c[0]?.where?.status === 'removed'
    );
    return call?.[0]?.data;
  }

  const KINDS = ['offsite', 'onsite'] as const;

  // ---- The floor, applied IDENTICALLY to both kinds ---------------------------------

  it.each(KINDS)(
    '%s: media BELOW declared → floored value is the DECLARED rating (raise-only never lowers)',
    async (kind) => {
      // Max asset level R(4) → derived 'r'; declared 'x' (level 8) is HIGHER, so the
      // raise-only floor must return 'x'. A lower-vs-raise inversion would write 'r'
      // here and silently drop a deliberately mature rating; a wrong-bind that passed
      // anything other than the declared rating as the floor's third argument would
      // also land on 'r'.
      wire({
        kind,
        contentRating: 'x',
        levels: { [ICON_ID]: LVL_PG13, [COVER_ID]: LVL_R, [SHOT_ID]: LVL_PG },
      });
      const res = await republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
      expect(res).toEqual({ appListingId: APP_ID, status: 'approved' });
      expect(flipData()).toEqual({ status: 'approved', contentRating: 'x' });
    }
  );

  it.each(KINDS)('%s: media EQUAL to declared → floored value is unchanged', async (kind) => {
    // Max R(4) → derived 'r' === declared 'r'. Pins the strict-inequality boundary from
    // the equal side: the value written is still 'r', never a neighbour.
    wire({
      kind,
      contentRating: 'r',
      levels: { [ICON_ID]: LVL_PG, [COVER_ID]: LVL_R, [SHOT_ID]: LVL_PG13 },
    });
    await republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
    expect(flipData()).toEqual({ status: 'approved', contentRating: 'r' });
    // Handed an unchanged pair, which the recorder writes nothing for.
    expect(recordRatingChange).toHaveBeenCalledTimes(1);
    expect(recordRatingChange).toHaveBeenCalledWith({
      appListingId: APP_ID,
      slug: SLUG,
      before: 'r',
      after: 'r',
      actorUserId: OWNER,
    });
  });

  it.each(KINDS)('%s: media ABOVE declared → rating RAISED to the derived value', async (kind) => {
    // THE DEFECT. Declared 'g' with X(8) cover art: pre-fix this went live as 'g' and
    // `content_rating NOT IN ('r','x')` showed it to SFW-only users.
    wire({
      kind,
      contentRating: 'g',
      levels: { [ICON_ID]: LVL_PG13, [COVER_ID]: LVL_X, [SHOT_ID]: LVL_R },
    });
    await republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
    expect(flipData()).toEqual({ status: 'approved', contentRating: 'x' });
    expect(recordRatingChange).toHaveBeenCalledTimes(1);
    expect(recordRatingChange).toHaveBeenCalledWith({
      appListingId: APP_ID,
      slug: SLUG,
      before: 'g',
      after: 'x',
      actorUserId: OWNER,
    });
    // 🔴 The derive is scoped to THIS listing. Asserted over EVERY screenshot read, not
    // via `toHaveBeenCalledWith` — the scan gate makes the same call with the same id
    // one step earlier, so a "was it ever called with APP_ID" matcher is satisfied by
    // the NEIGHBOURING call and an id wrong-bind in the floor survives it. (Measured: it
    // did survive, as a mutant passing `listing.slug`.)
    const shotCalls = mockWrite.appListingScreenshot.findMany.mock.calls;
    expect(shotCalls.length).toBeGreaterThan(1);
    for (const [args] of shotCalls) expect(args?.where?.appListingId).toBe(APP_ID);
  });

  it('🔴 PARITY: the two kinds produce a BYTE-IDENTICAL flip payload for the same media', async () => {
    // The kind axis is GONE. This is the case a re-introduced `kind`/`isOnsite` branch
    // in the rating path dies on — the per-kind cases above would each still pass if
    // one kind silently stopped being floored only when read in isolation, so compare
    // the two payloads directly.
    const payloads: Record<string, unknown> = {};
    for (const kind of KINDS) {
      vi.clearAllMocks();
      mockWrite.appListing.updateMany.mockResolvedValue({ count: 1 });
      mockWrite.appBlock.updateMany.mockResolvedValue({ count: 1 });
      mockWrite.appListingModerationEvent.create.mockImplementation(
        async (a: { data: unknown }) => a.data
      );
      wire({
        kind,
        contentRating: 'g',
        levels: { [ICON_ID]: LVL_PG13, [COVER_ID]: LVL_X, [SHOT_ID]: LVL_R },
      });
      await republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
      payloads[kind] = flipData();
    }
    expect(payloads.onsite).toEqual(payloads.offsite);
    expect(payloads.onsite).toEqual({ status: 'approved', contentRating: 'x' });
  });

  it.each(KINDS)(
    '%s: a deliberately HIGHER declared rating is never lowered by TAME media',
    async (kind) => {
      // Every asset is SFW (max PG13(2) → derived 'pg13'); the declaration is 'x'. This
      // is the strongest form of the raise-only contract — the gap is three ladder rungs,
      // so a comparison-direction flip cannot land back on 'x' by coincidence.
      wire({
        kind,
        contentRating: 'x',
        levels: { [ICON_ID]: LVL_PG, [COVER_ID]: LVL_PG13, [SHOT_ID]: LVL_NONE },
      });
      await republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
      expect(flipData()).toEqual({ status: 'approved', contentRating: 'x' });
    }
  );

  it.each(KINDS)(
    '%s: a NULL declared rating with tame media stays NULL (never stamped `g`)',
    async (kind) => {
      // 🔴 The strict-inequality boundary, from the only side that can observe it.
      // `nsfwLevelFromContentRating` maps BOTH `null` and `'g'` to the SFW floor PG(1),
      // so with tame media `derived === 'g'` ties the declared `null` on level. A
      // `>` → `>=` mutant then returns `'g'` and silently stamps a rating onto a listing
      // that had none. Every OTHER case in this block ties nowhere and cannot see it —
      // measured: without this case that mutant was killed only by a PRE-EXISTING test
      // elsewhere in the file, i.e. it survived this PR's own coverage.
      wire({
        kind,
        contentRating: null,
        levels: { [ICON_ID]: LVL_PG, [COVER_ID]: LVL_NONE, [SHOT_ID]: LVL_PG },
      });
      await republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
      expect(flipData()).toEqual({ status: 'approved', contentRating: null });
    }
  );

  // ---- Edge cases -------------------------------------------------------------------

  it('listing with NO attached assets → declared rating preserved, no crash', async () => {
    wire({ kind: 'offsite', contentRating: 'g', icon: null, cover: null, shots: [] });
    const res = await republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
    expect(res).toEqual({ appListingId: APP_ID, status: 'approved' });
    expect(flipData()).toEqual({ status: 'approved', contentRating: 'g' });
    // The helper short-circuits before the image read — a mutant that dropped that
    // guard would derive 'g' from an empty set and coincidentally agree, so pin the
    // read count too.
    expect(mockWrite.image.findMany).not.toHaveBeenCalled();
  });

  it('absent listing row on the FLOOR read → declared rating preserved, republish still succeeds', async () => {
    // The floor helper returns `declaredRating` when its own findUnique misses (a race
    // with a concurrent purge). Pre-existing helper behaviour must survive the new call.
    mockWrite.appListing.findUnique.mockResolvedValue(null);
    mockWrite.appListing.findUnique.mockResolvedValueOnce(
      ownerPrimary({ kind: 'offsite', contentRating: 'pg13' })
    );
    // Staged explicitly, not inherited: `vi.clearAllMocks()` clears call history but not
    // implementations, so a previous `wire()`'s screenshot rows would otherwise leak in
    // and make the live snapshot differ from the baseline below for the wrong reason.
    mockWrite.appListingScreenshot.findMany.mockResolvedValue([]);
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValueOnce(ownerUnpublishEvent());
    const res = await republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
    expect(res).toEqual({ appListingId: APP_ID, status: 'approved' });
    expect(flipData()).toEqual({ status: 'approved', contentRating: 'pg13' });
  });

  it('🔴 SCREENSHOTS contribute to the derived max, not just icon/cover', async () => {
    // Icon and cover are both tame; the ONLY mature asset is a screenshot. A mutant
    // that derives from `[iconId, coverId]` and drops the screenshot spread survives
    // every icon/cover-driven case above and dies here ('pg13' instead of 'x').
    wire({
      kind: 'offsite',
      contentRating: 'g',
      levels: { [ICON_ID]: LVL_PG, [COVER_ID]: LVL_PG13, [SHOT_ID]: LVL_X },
    });
    await republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
    expect(flipData()).toEqual({ status: 'approved', contentRating: 'x' });
  });

  it('🔴 a split a moderator granted is kept: the mature screenshot does not floor the republish', async () => {
    wire({
      kind: 'offsite',
      contentRating: 'g',
      levels: { [ICON_ID]: LVL_PG, [COVER_ID]: LVL_PG13, [SHOT_ID]: LVL_X },
    });
    splitFake();
    try {
      await republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
      expect(flipData()).toEqual({ status: 'approved', contentRating: 'pg13' });
    } finally {
      mockWrite.$queryRaw.mockReset().mockImplementation(async () => []);
    }
  });

  // The same rule as an image re-rate: an icon raised above SFW since the grant does not end
  // the split. civitai.com shows the placeholder, and the state this leaves (SFW rating, R
  // icon) is the one the T8 seam (`listing-media-split.seam.test.ts`) pins `sfw-slot-mature`
  // on. The face read still answers R, so a republish that re-checked the face would floor
  // by all media ('r') and fail here.
  it('🔴 …and kept when its icon is above SFW: the listing stays on civitai.com, floored by its civitai.com media', async () => {
    wire({
      kind: 'offsite',
      contentRating: 'g',
      levels: { [ICON_ID]: LVL_R, [COVER_ID]: LVL_PG13, [SHOT_ID]: LVL_PG },
    });
    splitFake({ [ICON_ID]: LVL_R, [COVER_ID]: LVL_PG13 });
    try {
      await republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
      expect(flipData()).toEqual({ status: 'approved', contentRating: 'pg13' });
    } finally {
      mockWrite.$queryRaw.mockReset().mockImplementation(async () => []);
    }
  });

  it('[INVARIANT GUARD — green at origin/main] 🔴 a BLOCKED asset still refuses via the PRE-EXISTING scan gate (the floor did not displace it)', async () => {
    // Reachability/attribution: the media is ALSO over-rated (X), so both the scan gate
    // and the floor would have something to say. The scan gate runs FIRST, so the
    // listing must not flip — and the assertion names the SCAN gate's own error, not
    // merely "something threw", which is the exact displacement it rules out.
    wire({
      kind: 'onsite',
      contentRating: 'g',
      levels: { [ICON_ID]: LVL_PG13, [COVER_ID]: LVL_X, [SHOT_ID]: LVL_R },
      ingestion: 'Blocked',
    });
    await expect(
      republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('blocked'),
    });
    expect(flipData()).toBeUndefined();
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
  });

  it('🔴 FAIL-CLOSED: a throwing rating derivation leaves the listing NOT live', async () => {
    wire({
      kind: 'offsite',
      contentRating: 'g',
      levels: { [ICON_ID]: LVL_PG13, [COVER_ID]: LVL_X, [SHOT_ID]: LVL_R },
    });
    // The FIRST image.findMany (the scan gate) succeeds; the SECOND (the floor's own
    // read) throws — so the failure is attributable to the derive, not the scan gate.
    let call = 0;
    mockWrite.image.findMany.mockImplementation(
      async (args: { where?: { id?: { in?: number[] } } }) => {
        if (++call >= 2) throw new Error('nsfwLevel read failed');
        return (args?.where?.id?.in ?? []).map((id) => ({
          id,
          ingestion: 'Scanned',
          nsfwLevel: 0,
        }));
      }
    );
    await expect(
      republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER })
    ).rejects.toThrow('nsfwLevel read failed');
    // NOT live, and no audit event claiming it was.
    expect(flipData()).toBeUndefined();
    expect(mockWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
  });

  // ---- REMOVAL COVERAGE: the on-site moderator queue is GONE -------------------------

  it.each(KINDS)(
    '%s: republish files NO AppListingReport, even when the media is over-rated',
    async (kind) => {
      // 🔴 REMOVAL GUARD, not decoration. An earlier revision of this change queued an
      // advisory `AppListingReport` for over-rated ON-SITE media instead of raising the
      // rating. The uniform floor makes that queue entry meaningless — the card is no
      // longer under-rated — so it was removed, and without this assertion its return
      // would be untested. `create` is still a spy for exactly this reason.
      wire({
        kind,
        contentRating: 'g',
        levels: { [ICON_ID]: LVL_PG13, [COVER_ID]: LVL_X, [SHOT_ID]: LVL_R },
      });
      await republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
      // 🔴 ASSERTED FIRST, deliberately. Behind the payload assertion this test would go
      // red at the pre-change tip for the WRONG reason (the missing raise), and the
      // removal itself would still be unmeasured. First position makes the red
      // attributable to the queue write and nothing else.
      expect(mockWrite.appListingReport.create).not.toHaveBeenCalled();
      expect(flipData()).toEqual({ status: 'approved', contentRating: 'x' });
    }
  );

  // ---- Regression: the sibling flips are untouched -----------------------------------

  it('[INVARIANT GUARD — green at origin/main] relistListing (mod, human in the loop) applies NO floor', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
    mockWrite.appListing.findUnique.mockResolvedValue({
      iconId: ICON_ID,
      coverId: COVER_ID,
      kind: 'offsite',
      slug: SLUG,
      externalUrl: EXTERNAL_URL,
      connectClientId: null,
    });
    mockWrite.appListingScreenshot.findMany.mockResolvedValue([{ imageId: SHOT_ID }]);
    // Deliberately over-rated media — the mod path must still not auto-raise.
    mockWrite.image.findMany.mockImplementation(
      async (args: { where?: { id?: { in?: number[] } } }) =>
        (args?.where?.id?.in ?? []).map((id) => ({
          id,
          ingestion: 'Scanned',
          nsfwLevel: id === COVER_ID ? LVL_X : LVL_PG,
        }))
    );
    await relistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      userId: REVIEWER,
    });
    const relistCall = mockWrite.appListing.updateMany.mock.calls.find(
      (c: [{ data?: Record<string, unknown> }]) => c[0]?.data?.status === 'approved'
    );
    expect(relistCall?.[0]?.data).not.toHaveProperty('contentRating');
    expect(mockWrite.appListingReport.create).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// LIVE UNPUBLISH: every path that suspends a live on-site block also removes it from the shared
// static server after the takedown commits, and every relist that approves the block again puts it
// back. The readiness app's store takedown is never refused: only its server-side step is skipped.
// ---------------------------------------------------------------------------
const READINESS_NOTE = `${SLUG} keeps serving: it is the static server's readiness app`;

describe('live unpublish on takedown', () => {
  beforeEach(() => {
    live.takeDown.mockResolvedValue({});
  });

  it('ON-SITE mod delist: takes the app down after the delist commits', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(onsiteListing('approved'));
    const res = await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({ appListingId: APP_ID, status: 'removed' });
    expect(live.takeDown).toHaveBeenCalledWith(SLUG);
    expect(live.takeDown.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockWrite.appBlock.updateMany.mock.invocationCallOrder[0]
    );
  });

  it('OFF-SITE mod delist: nothing to take down (no hosted app)', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('approved'));
    await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(live.takeDown).not.toHaveBeenCalled();
  });

  it('the readiness app: the delist SUCCEEDS as a store delist (no FORBIDDEN) and says it keeps serving', async () => {
    live.takeDown.mockResolvedValue({ liveNote: READINESS_NOTE });
    mockRead.appListing.findUnique.mockResolvedValueOnce(onsiteListing('approved'));
    const res = await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({ appListingId: APP_ID, status: 'removed', liveNote: READINESS_NOTE });
    // The store takedown went through in full.
    expect(mockWrite.appListing.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: { status: 'removed' } })
    );
    expect(mockWrite.appBlock.updateMany).toHaveBeenCalledWith({
      where: { id: BLOCK_ID, status: 'approved' },
      data: { status: 'suspended' },
    });
    expect(mockWrite.appListingModerationEvent.create.mock.calls[0][0].data.action).toBe('delist');
  });

  it('a failing live step never fails the delist', async () => {
    live.takeDown.mockRejectedValue(new Error('k8s down'));
    mockRead.appListing.findUnique.mockResolvedValueOnce(onsiteListing('approved'));
    const res = await delistListing({
      input: { appListingId: APP_ID, reason: GOOD_REASON },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({ appListingId: APP_ID, status: 'removed' });
    expect(live.takeDown).toHaveBeenCalledWith(SLUG);
  });

  it('ON-SITE owner unpublish: takes the app down after the takedown commits', async () => {
    mockWrite.appListing.findUnique.mockResolvedValueOnce({
      userId: OWNER,
      status: 'approved',
      kind: 'onsite',
      slug: SLUG,
      name: 'Cool App',
      appBlockId: BLOCK_ID,
      externalUrl: null,
      connectClientId: null,
    });
    const res = await unpublishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
    expect(res).toEqual({ appListingId: APP_ID, status: 'removed' });
    expect(live.takeDown).toHaveBeenCalledWith(SLUG);
  });

  it('owner unpublish of the readiness app: unpublished from the store, with the note', async () => {
    live.takeDown.mockResolvedValue({ liveNote: READINESS_NOTE });
    mockWrite.appListing.findUnique.mockResolvedValueOnce({
      userId: OWNER,
      status: 'approved',
      kind: 'onsite',
      slug: SLUG,
      name: 'Cool App',
      appBlockId: BLOCK_ID,
      externalUrl: null,
      connectClientId: null,
    });
    const res = await unpublishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
    expect(res).toEqual({ appListingId: APP_ID, status: 'removed', liveNote: READINESS_NOTE });
  });

  it('owner unpublish of someone else’s listing: nothing is taken down', async () => {
    mockWrite.appListing.findUnique.mockResolvedValueOnce({
      userId: OWNER + 1,
      status: 'approved',
      kind: 'onsite',
      slug: SLUG,
      name: 'Cool App',
      appBlockId: BLOCK_ID,
      externalUrl: null,
      connectClientId: null,
    });
    await expect(
      unpublishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER })
    ).rejects.toMatchObject({ code: 'NOT_OWNED' });
    expect(live.takeDown).not.toHaveBeenCalled();
  });
});

describe('live restore on relist', () => {
  it('ON-SITE mod relist: re-publishes the app after the relist commits', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(onsiteListing('removed'));
    await relistListing({
      input: { appListingId: APP_ID, reason: 'appeal upheld' },
      reviewerUserId: REVIEWER,
    });
    expect(live.restore).toHaveBeenCalledTimes(1);
    expect(live.restore).toHaveBeenCalledWith({ slug: SLUG, appBlockId: BLOCK_ID });
    expect(live.restore.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockWrite.appBlock.updateMany.mock.invocationCallOrder[0]
    );
  });

  it('a failing live restore never fails the relist', async () => {
    live.restore.mockRejectedValueOnce(new Error('k8s down'));
    mockRead.appListing.findUnique.mockResolvedValueOnce(onsiteListing('removed'));
    const res = await relistListing({
      input: { appListingId: APP_ID, reason: 'appeal upheld' },
      reviewerUserId: REVIEWER,
    });
    expect(res).toEqual({ appListingId: APP_ID, status: 'approved' });
    expect(live.restore).toHaveBeenCalledWith({ slug: SLUG, appBlockId: BLOCK_ID });
    // The rejection is handled where the restore is started: nothing is left unhandled.
    await new Promise((r) => setTimeout(r, 0));
  });

  it('OFF-SITE mod relist: nothing to restore', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(offsiteListing('removed'));
    await relistListing({
      input: { appListingId: APP_ID, reason: 'appeal upheld' },
      reviewerUserId: REVIEWER,
    });
    expect(live.restore).not.toHaveBeenCalled();
  });

  it('ON-SITE relist whose block was not suspended (drift): the block is not approved, nothing restored', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(onsiteListing('removed'));
    mockWrite.appBlock.updateMany.mockResolvedValueOnce({ count: 0 });
    await relistListing({
      input: { appListingId: APP_ID, reason: 'appeal upheld' },
      reviewerUserId: REVIEWER,
    });
    expect(live.restore).not.toHaveBeenCalled();
  });

  it('a relist that fails its guard restores nothing', async () => {
    mockRead.appListing.findUnique.mockResolvedValueOnce(onsiteListing('approved'));
    mockWrite.appListing.updateMany.mockResolvedValueOnce({ count: 0 });
    await expect(
      relistListing({
        input: { appListingId: APP_ID, reason: 'appeal upheld' },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toMatchObject({ code: 'NOT_TRANSITIONABLE' });
    expect(live.restore).not.toHaveBeenCalled();
  });

  function ownerRemovedOnsite() {
    return {
      userId: OWNER,
      status: 'removed',
      kind: 'onsite',
      slug: SLUG,
      name: 'Cool App',
      appBlockId: BLOCK_ID,
      externalUrl: null,
      connectClientId: null,
    };
  }

  // Icon + cover set and matching the recorded baseline, so the republish takes the IMMEDIATE arm
  // (the same fixture shape as the republish scan-gate tests).
  // Every mock it reads is re-established here: earlier suites (the rating floor's wire())
  // leave screenshot and image implementations behind, which would make the live assets
  // differ from this baseline and route the republish to review.
  function republishImmediately() {
    mockWrite.appListing.findUnique.mockResolvedValue(withAssets(ownerRemovedOnsite()));
    mockWrite.appListingScreenshot.findMany.mockResolvedValue([]);
    mockWrite.image.findMany.mockImplementation(injectIngestion({}));
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValue(
      ownerUnpublishEvent(approvedAssets({ iconId: 1, coverId: 2 }))
    );
  }

  it('ON-SITE owner republish (immediate): re-publishes the app', async () => {
    republishImmediately();
    const res = await republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
    expect(res).toEqual({ appListingId: APP_ID, status: 'approved' });
    expect(live.restore).toHaveBeenCalledWith({ slug: SLUG, appBlockId: BLOCK_ID });
  });

  it('ON-SITE owner republish whose block was not suspended (drift): nothing restored', async () => {
    republishImmediately();
    mockWrite.appBlock.updateMany.mockResolvedValueOnce({ count: 0 });
    await republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER });
    expect(live.restore).not.toHaveBeenCalled();
  });

  it('owner republish FORBIDDEN after a mod delist: nothing restored', async () => {
    mockWrite.appListing.findUnique.mockResolvedValueOnce(ownerRemovedOnsite());
    mockWrite.appListingModerationEvent.findFirst.mockResolvedValueOnce({ action: 'delist' });
    await expect(
      republishOwnListing({ input: { appListingId: APP_ID }, userId: OWNER })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(live.restore).not.toHaveBeenCalled();
  });
});

describe('restoring a block refuses while the app has an open review hold', () => {
  // Every hold read answers one open hold; every other raw read answers nothing.
  function openHold() {
    mockWrite.$queryRaw.mockImplementation(async (strings: TemplateStringsArray) =>
      strings.join('?').includes('app_publish_request_holds') ? [{ id: 12, slug: 'held-app' }] : []
    );
  }

  it('🔴 a moderator relist of an on-site app is refused, and the block stays suspended', async () => {
    openHold();
    mockRead.appListing.findUnique.mockResolvedValueOnce(onsiteListing('removed'));
    await expect(
      relistListing({
        input: { appListingId: APP_ID, reason: 'appeal upheld' },
        reviewerUserId: REVIEWER,
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: expect.stringMatching(/open review hold/),
    });
    expect(mockWrite.appBlock.updateMany).not.toHaveBeenCalled();
    expect(mockWrite.appBlock.findUnique).toHaveBeenCalledWith({
      where: { id: BLOCK_ID },
      select: { blockId: true },
    });
  });
});
