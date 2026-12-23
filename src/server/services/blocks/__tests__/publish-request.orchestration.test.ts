import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as ManifestSubmitValidation from '~/server/services/blocks/manifest-submit-validation';
import type * as FliptClient from '~/server/flipt/client';
// Submit-time deep manifest validation is pinned in publish-request.submitValidation.test.ts;
// this file's fixtures are not full manifests, so that seam is a no-op here (approve's own
// validator is untouched).
const { mockRevokeOrchestratorTokens } = vi.hoisted(() => ({
  mockRevokeOrchestratorTokens: vi.fn(async (_a: { userId: number }) => undefined),
}));
// The `app-blocks-artifact-digest` flag, per test (default off); every other flag answers as the
// real client does here (unconfigured: false).
const { artifactDigestFlag } = vi.hoisted(() => ({ artifactDigestFlag: { on: false } }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: async (flag: string) =>
    flag === 'app-blocks-artifact-digest' ? artifactDigestFlag.on : false,
}));
vi.mock('~/server/services/orchestrator/civitai', () => ({
  revokeCivitaiUserTokens: mockRevokeOrchestratorTokens,
}));
vi.mock('~/server/services/blocks/manifest-submit-validation', async (importOriginal) => ({
  ...(await importOriginal<typeof ManifestSubmitValidation>()),
  assertManifestValidAtSubmit: vi.fn(async () => undefined),
}));
import type * as AppListingRating from '~/server/services/blocks/app-listing-rating';
import type * as ForgejoService from '~/server/services/blocks/forgejo.service';
import type * as ReviewAutodeployService from '~/server/services/blocks/review-autodeploy.service';
import type * as PublishRequestFinalise from '~/server/services/blocks/publish-request-finalise.service';
import type * as AppBlockNotify from '~/server/services/blocks/app-block-notify';
import type * as LiveUnpublish from '~/server/services/blocks/live-unpublish.service';
import type * as AppListingService from '~/server/services/blocks/app-listing.service';
import JSZip from 'jszip';

import { BlocklistType, NsfwLevel } from '~/server/common/enums';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import type * as AppDeveloperTermsService from '~/server/services/blocks/app-developer-terms.service';
import { VERIFIED_REVIEW_BUILD } from './review-build-gate.fixture';
import { ReplaceDuringApproveError } from '~/shared/utils/publish-request-replaced';
import {
  MODERATOR_HIDDEN_PENDING_WHERE,
  MODERATOR_VISIBLE_PENDING_WHERE,
} from '~/shared/constants/app-review-build-gate';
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
 * Orchestration coverage for the W1 publish-request service. The existing
 * publish-request.service.test.ts covers the pure helpers (extract / diff);
 * THIS file exercises the DB+S3+Forgejo-coordinating functions:
 *   - submitVersion
 *   - withdrawRequest
 *   - listPendingRequests
 *   - approveRequest
 *   - rejectRequest
 *   - backfillPublishRequest
 *
 * Mocking strategy mirrors the buzz-attribution + checkpoint tests:
 *   - vi.hoisted() carries the mock surfaces so vi.mock factories can refer
 *     to them safely (the factory bodies hoist to the top of the file
 *     before imports run).
 *   - ~/server/db/client is mocked with the dbRead / dbWrite surfaces the
 *     service touches.
 *   - ~/utils/bundle-s3 is mocked to swallow S3 puts and serve a buffer
 *     back on get (the buffer is set per-test).
 *   - ./forgejo.service is mocked at the module boundary (createRepo,
 *     ensurePushWebhook, commitFiles, listRepoTree, getBlobContent, getRepo).
 *   - ~/server/utils/app-block-ids.newUlid is mocked deterministic so
 *     assertions can hit the generated ids by value.
 */

/**
 * The repo-standard signature for a mocked Prisma delegate (see
 * `scope-grant.service.test.ts`): it takes an args object and resolves a row shape.
 *
 * 🔴 Declare it on every delegate that carries a DEFAULT implementation. `vi.fn(async
 * () => null)` infers `() => Promise<null>` — a mock that takes NO argument and can
 * only ever resolve `null` — so a per-test `mockResolvedValue(row)` or
 * `mockImplementation((args) => …)` on the same delegate stops typechecking, even
 * though both are exactly what the real delegate does at runtime.
 */
type DelegateMock = (...args: any[]) => Promise<any>;

const {
  mockDbRead,
  mockDbWrite,
  mockS3Send,
  mockBundleBuffer,
  mockForgejo,
  mockTriggerBuild,
  mockUlidSeq,
  mockNewUlid,
  mockAplSeq,
  mockNewAppListingId,
  mockProvision,
} = vi.hoisted(() => {
  const ulidSeq: { i: number } = { i: 0 };
  // Dedicated counter for AppListing ids so minting a listing id does NOT
  // advance the shared ULID sequence that AppBlock/publish-request ids key off.
  const aplSeq: { i: number } = { i: 0 };
  return {
    mockDbRead: {
      appBlockPublishRequest: {
        findFirst: vi.fn(),
        findUnique: vi.fn(),
        findMany: vi.fn(),
      },
      // `findUnique` added: recordPendingFromPush resolves the app owner's
      // userId via dbRead.appBlock.findUnique({ app: { userId } }).
      appBlock: { findFirst: vi.fn(), findUnique: vi.fn() },
      // submitVersion's owner gate: resolveAppAccess looks an editor's seat up here.
      // `findMany`: /apps/mine (`listMyAppListings`) reads a user's accepted seats here.
      appCollaborator: { findFirst: vi.fn(), findMany: vi.fn<DelegateMock>(async () => []) },
      // /apps/mine's batched asset-scan read (`loadListingAssetScansBatch`).
      appListingScreenshot: { findMany: vi.fn<DelegateMock>(async () => []) },
      image: { findMany: vi.fn<DelegateMock>(async () => []) },
      // Added 2026-05-28 for C-2 fix: approveRequest now reads the
      // OauthClient row after a P2002 collision to recover the existing
      // client on retry.
      oauthClient: { findUnique: vi.fn() },
      // W13 auto-create-on-approve: approveRequest checks for an existing onsite
      // AppListing (idempotency, keyed on appBlockId) before creating one.
      // `findMany` added: the three mod-queue list procs batch-read each page's slugs'
      // store listings for the Plays + icon/cover columns. Defaults to none, which is the
      // "app has no listing yet" case every row then projects as null.
      appListing: {
        findUnique: vi.fn(),
        findFirst: vi.fn<DelegateMock>(async () => null),
        findMany: vi.fn<DelegateMock>(async () => []),
      },
      // Fix #1 (onsite): withdrawRequest probes the listing's latest mod event to
      // decide whether a reset withdraw closes the listing. Null → no reset in flight.
      appListingModerationEvent: { findFirst: vi.fn<DelegateMock>(async () => null) },
      // A `pending` onsite listing is no longer proof that THIS block request is the
      // review open on it — the owner-republish asset-review route parks a listing in
      // `pending` with an `AppListingPublishRequest` and no block request. Null → no
      // listing-side review, i.e. the mod-reset case this suite's assertions describe.
      appListingPublishRequest: { findFirst: vi.fn<DelegateMock>(async () => null) },
      // listApprovedRequests reads each failed row's latest build attempt.
      appBlockBuildAttempt: { findMany: vi.fn<DelegateMock>(async () => []) },
    },
    mockDbWrite: {
      // The push ledger (app-block-push-ledger.service): a row written, no pusher problem found.
      $executeRaw: vi.fn<(...args: unknown[]) => Promise<number>>(async () => 1),
      $queryRaw: vi.fn(async () => []),
      // approveRequest records the run its trigger started (the stale-run guard's key).
      appBlockBuildAttempt: { create: vi.fn<DelegateMock>(async () => ({ id: 1 })) },
      // `updateMany` added (no-trust-on-push fix): approveRequest now supersedes
      // any stray pending review request the git-push webhook may have parked for
      // the slug while racing the approve commit.
      // `findUnique` added (S1 TOCTOU fix): withdrawRequest re-reads the row from
      // the PRIMARY when its status-guarded updateMany matches 0 rows, to resolve
      // a lost race without being fooled by replica lag.
      // `findFirst` added: recordPendingFromPush reads the existing pending row
      // for (slug,sha) off the PRIMARY (existingForSha refresh + the P2002
      // race re-read of the winner) via dbWrite.
      // App release notes: submitVersion stores the developer's notes here.
      appReleaseNote: { upsert: vi.fn<DelegateMock>(async () => ({})) },
      appBlockPublishRequest: {
        create: vi.fn(),
        update: vi.fn(),
        updateMany: vi.fn(),
        findUnique: vi.fn(),
        findFirst: vi.fn(),
        // The storage-migration history (`loadStorageMigrationBaseline`, on the PRIMARY).
        findMany: vi.fn<DelegateMock>(async () => []),
      },
      // `findUnique` added (W13 auto-create-on-approve): approveRequest re-reads
      // the freshly-approved AppBlock's own columns off the PRIMARY to map it into
      // the onsite AppListing (same projection the backfill selects).
      // `updateMany` added (W13 category-on-approve): approveRequest copies a
      // validated manifest `category` onto AppBlock.category via a targeted,
      // no-clobber `updateMany` (gated on category=null) right before the (3b)
      // listing-create re-read.
      appBlock: {
        create: vi.fn(),
        update: vi.fn(),
        updateMany: vi.fn(),
        findUnique: vi.fn(),
        // The enforced manifest (`loadStorageMigrationBaseline`, on the PRIMARY): none.
        findFirst: vi.fn<DelegateMock>(async () => null),
      },
      // `update` added 2026-06-02 (audit A1 fix): approveRequest now re-caps
      // the app-block OauthClient's allowedScopes to the manifest-derived
      // ceiling + forces grants:[] on the subsequent-version + P2002-retry
      // paths.
      oauthClient: {
        create: vi.fn(),
        update: vi.fn(),
        // The ceiling a late hold puts back, read on the primary before step (3).
        findUnique: vi.fn<DelegateMock>(async () => ({ allowedScopes: 33554431n })),
      },
      // W13 auto-create-on-approve: approveRequest mints the onsite AppListing
      // (idempotent skip-if-exists, P2002-tolerant) right after the AppBlock row
      // exists so the app appears on the /apps grid without a manual backfill.
      // `updateMany` (W13 onsite reset re-approve): approveRequest restores a reset
      // (`pending`) onsite listing back to `approved`; default 0-count no-op.
      // `findFirst` + appListingScreenshot/image (Item 1 audit fix): the reset
      // re-approve now re-reads the reset listing's assets on the PRIMARY for the
      // go-live scan-clean gate before restoring visibility. Default findFirst → null
      // (gate skipped; the existing updateMany still runs), image → every id Scanned.
      appListing: {
        create: vi.fn(),
        updateMany: vi.fn<DelegateMock>(async () => ({ count: 0 })),
        findFirst: vi.fn<DelegateMock>(async () => null),
        // The shared assertListingAssetsScanCleanInTx wrapper re-reads the reset
        // listing's icon/cover by id from the PRIMARY.
        findUnique: vi.fn<DelegateMock>(async () => null),
      },
      appListingScreenshot: { findMany: vi.fn<DelegateMock>(async () => []) },
      image: {
        findMany: vi.fn(async (args: { where?: { id?: { in?: number[] } } }) =>
          (args?.where?.id?.in ?? []).map((id) => ({ id, ingestion: 'Scanned' }))
        ),
      },
      // Fix #1 (onsite) withdraw close: the reset-withdraw path flips the listing
      // pending→removed + writes a delist event inside a tx. `$transaction` is wired
      // post-hoist (below) to run its callback against this same write mock.
      appListingModerationEvent: { create: vi.fn<DelegateMock>(async () => ({})) },
      $transaction: vi.fn(),
      $queryRaw: vi.fn(async (..._a: unknown[]): Promise<unknown> => []),
      $executeRaw: vi.fn(async (..._a: unknown[]): Promise<unknown> => 0),
    },
    mockS3Send: vi.fn(),
    mockBundleBuffer: { current: null as Buffer | null },
    mockForgejo: {
      createRepoFromTemplate: vi.fn(),
      ensurePushWebhook: vi.fn(),
      commitFiles: vi.fn(),
      listRepoTree: vi.fn(),
      // listRepoTreeAtRef — used by reconstructBundleFromForgejo (the
      // push-originated approve path + backfill). Resolves a commit SHA / ref
      // directly to its blob tree (no branch→commit lookup).
      listRepoTreeAtRef: vi.fn(),
      getBlobContent: vi.fn(),
      getRepo: vi.fn(),
      ensureReviewRepo: vi.fn(),
      // setCommitStatus added (no-trust-on-push fix): approveRequest now drives
      // the build trigger itself + pends/marks the commit status.
      setCommitStatus: vi.fn(),
      // ensureApprovalTag: approveRequest tags the approved commit (best-effort).
      // The provenance describe at the end of this file swaps in the REAL one.
      ensureApprovalTag: vi.fn(),
      reviewRepoUrl: vi.fn((slug: string) => `https://forgejo.example/civitai-apps-review/${slug}`),
      // repoCommitUrl — used by the list payloads' pushCommitUrl (links a
      // push-originated review to the canonical repo at the pushed sha).
      repoCommitUrl: vi.fn(
        (slug: string, ref: string) =>
          `https://forgejo.example/civitai-apps/${slug}/src/commit/${ref}`
      ),
    },
    // apps-pipeline.service.triggerBuild — approveRequest now triggers the
    // Tekton build directly (the git-push webhook no longer does). Mocked so
    // approve tests don't reach the real cross-cluster HTTP client.
    mockTriggerBuild: vi.fn(async () => ({ name: 'pipelinerun-mock' })),
    mockUlidSeq: ulidSeq,
    mockNewUlid: vi.fn(() => {
      ulidSeq.i += 1;
      // 26-char placeholder ending in a stable counter so tests can match
      return `00000000000000000000000${String(ulidSeq.i).padStart(3, '0')}`;
    }),
    mockAplSeq: aplSeq,
    // The mapper (app-listing-mapper) calls newAppListingId; the module mock
    // below must provide it (deterministic so listing-id assertions can match).
    mockNewAppListingId: vi.fn(() => {
      aplSeq.i += 1;
      return `apl_test_${aplSeq.i}`;
    }),
    // W4 storage-provision-on-approve: approveRequest dynamically imports
    // AppStorageProvisioner and calls provision() for a storage-declaring app so
    // its appsDb schema exists at approve (no manual admin backfill). Mocked so
    // the approve tests never reach the real cnpg-cluster-apps DDL path.
    mockProvision: vi.fn(async () => undefined),
  };
});

// Wire the write mock's interactive transaction to run its callback against the same
// mock (so tx-scoped writes in the withdraw reset-close land on these spies). Done
// post-hoist to avoid referencing `mockDbWrite` inside its own hoisted factory.
(mockDbWrite.$transaction as ReturnType<typeof vi.fn>).mockImplementation(
  async (cb: (tx: unknown) => Promise<unknown>) => cb(mockDbWrite)
);

vi.mock('~/server/notifications/client', () => ({
  notifications: { createNotification: vi.fn(async () => undefined) },
}));

// What follows a NEW pending request (moderator alert + automatic preview) is its own module,
// pinned in review-autodeploy.service.test.ts; here only WHEN it is called, and that a throw from
// it cannot fail the push.
const { mockOnNewPendingSubmission, mockDeleteReviewResources } = vi.hoisted(() => ({
  mockOnNewPendingSubmission: vi.fn(async (..._a: unknown[]): Promise<void> => undefined),
  mockDeleteReviewResources: vi.fn(async (..._a: unknown[]): Promise<void> => undefined),
}));
// Calls through, so every approve here still runs the real final step (holds check included);
// the spy proves approveRequest reaches it.
vi.mock('~/server/services/blocks/publish-request-finalise.service', async (importOriginal) => {
  const actual = await importOriginal<typeof PublishRequestFinalise>();
  return { ...actual, finaliseOnsiteApprove: vi.fn(actual.finaliseOnsiteApprove) };
});
const finaliseMock = async () =>
  vi.mocked(
    (await import('~/server/services/blocks/publish-request-finalise.service'))
      .finaliseOnsiteApprove
  );

vi.mock('~/server/services/blocks/app-listing.service', async (importOriginal) => ({
  ...(await importOriginal<typeof AppListingService>()),
  bustAppListingCatalogCache: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/blocks/live-unpublish.service', async (importOriginal) => ({
  ...(await importOriginal<typeof LiveUnpublish>()),
  takeDownLiveApp: vi.fn(async () => ({})),
}));
// Calls through; the late-hold approve test proves the developer is not told.
vi.mock('~/server/services/blocks/app-block-notify', async (importOriginal) => {
  const actual = await importOriginal<typeof AppBlockNotify>();
  return { ...actual, notifyAppBlockSubmitter: vi.fn(actual.notifyAppBlockSubmitter) };
});

vi.mock('~/server/services/blocks/review-autodeploy.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ReviewAutodeployService>()),
  onNewPendingSubmission: (...a: unknown[]) => mockOnNewPendingSubmission(...a),
}));

vi.mock('~/server/db/client', () => ({
  dbRead: mockDbRead,
  dbWrite: mockDbWrite,
}));

// The post-commit history write is a seam: these suites pin what each go-live HANDS it;
// `app-listing-rating.test.ts` pins that it writes one event only when the value changed.
const { recordRatingChange } = vi.hoisted(() => ({
  recordRatingChange: vi.fn(async (..._a: unknown[]): Promise<void> => undefined),
}));
vi.mock('~/server/services/blocks/app-listing-rating', async (importOriginal) => ({
  ...(await importOriginal<typeof AppListingRating>()),
  recordListingRatingChangeAfterCommit: (...a: unknown[]) => recordRatingChange(...a),
}));

vi.mock('~/utils/bundle-s3', () => ({
  bundleKey: (sha: string) => `bundles/${sha}.zip`,
  getBundleBucket: () => 'app-block-bundles',
  getBundleS3Client: () => ({ send: mockS3Send }),
}));

// publish-request.service does `await import('./forgejo.service')` — vi.mock
// resolves the path relative to the IMPORTING module, so we mock the resolved
// absolute id that the service sees.
vi.mock('~/server/services/blocks/forgejo.service', () => mockForgejo);

// approveRequest does `await import('./apps-pipeline.service')` to trigger the
// Tekton build directly (no-trust-on-push: the git-push webhook no longer
// triggers builds). Mock the resolved absolute id the service sees.
vi.mock('~/server/services/blocks/apps-pipeline.service', () => ({
  triggerBuild: mockTriggerBuild,
  // A superseded request's review preview is torn down by label (teardownReviewForRequest).
  deleteReviewResources: (...a: unknown[]) => mockDeleteReviewResources(...a),
}));

// approveRequest does `await import('~/server/services/apps/storage-provision.service')`
// to provision the app's appsDb schema (W4). Mock the resolved id the service
// sees so the (3c) block never touches the real appsDb/pg module graph.
vi.mock('~/server/services/apps/storage-provision.service', () => ({
  AppStorageProvisioner: { provision: mockProvision },
}));

vi.mock('~/server/utils/app-block-ids', () => ({
  newUlid: mockNewUlid,
  newAppListingId: mockNewAppListingId,
  // Fix #1 (onsite) withdraw close writes a delist moderation event.
  newAppListingModerationEventId: () => 'alme_reset_close',
}));

// Override the global env mock with the keys submitVersion / approveRequest
// read. The setup.ts proxy returns undefined for anything not whitelisted; we
// preserve the proxy fallback for keys we don't explicitly set (e.g. LOGGING is
// an array read at db-client module init).
const _publishEnvOverrides: Record<string, unknown> = {
  NEXTAUTH_URL: 'https://example.test',
  FORGEJO_BASE_URL: 'https://forgejo.example',
  FORGEJO_ADMIN_TOKEN: 'tok-test',
  FORGEJO_WEBHOOK_SECRET: 'sec-test',
  APPS_DOMAIN: 'civit.ai',
  // Read by the REAL forgejo.service the provenance describe at the end of this file runs.
  FORGEJO_API_TIMEOUT_MS: 15000,
  FORGEJO_COMMIT_TIMEOUT_MS: 120000,
  BUNDLE_S3_ENDPOINT: 'http://minio.test',
  BUNDLE_S3_BUCKET: 'app-block-bundles',
  BUNDLE_S3_ACCESS_KEY_ID: 'key',
  BUNDLE_S3_SECRET_ACCESS_KEY: 'sec',
  LOGGING: [], // db-client.ts reads env.LOGGING.filter(); must be an array
};
vi.mock('~/env/server', () => ({
  env: new Proxy(_publishEnvOverrides, {
    get(target, prop: string) {
      if (prop in target) return target[prop];
      return undefined;
    },
  }),
}));

// ---- helpers ---------------------------------------------------------------

/** The request's decision writes: approve and reject are compare-and-set `updateMany`s on `pending`. */
const decisionWrites = (status: 'approved' | 'rejected') =>
  mockDbWrite.appBlockPublishRequest.updateMany.mock.calls.filter(
    (c: unknown[]) => (c[0] as { data?: { status?: string } } | undefined)?.data?.status === status
  ) as unknown as [{ where: Record<string, unknown>; data: Record<string, unknown> }][];

const MANIFEST_PATH = 'block.manifest.json';

async function makeBundle(files: Record<string, string | Buffer>): Promise<Buffer> {
  const zip = new JSZip();
  for (const [path, content] of Object.entries(files)) {
    zip.file(path, content);
  }
  return Buffer.from(await zip.generateAsync({ type: 'nodebuffer' }));
}

function manifest(over: Record<string, unknown> = {}) {
  // Default shape covers the minimum fields BlockManifestValidator requires
  // (so approveRequest's H-4 pre-validation accepts the manifest by default
  // and individual tests opt into invalid shapes via `over`). That includes a
  // surface (`page`), which the submission validator requires.
  return {
    blockId: 'hello',
    version: '0.1.0',
    name: 'Hello World',
    contentRating: 'g',
    scopes: [],
    iframe: {
      src: 'https://hello.civit.ai',
      minHeight: 300,
      maxHeight: 800,
      resizable: true,
      sandbox: 'allow-scripts',
    },
    page: { path: '/', title: 'Hello World' },
    ...over,
  };
}

async function makeValidBundle(over: Record<string, unknown> = {}): Promise<Buffer> {
  return makeBundle({
    [MANIFEST_PATH]: JSON.stringify(manifest(over)),
    'index.html': '<!doctype html><html><body>hi</body></html>',
    Dockerfile: 'FROM node:20',
  });
}

// Max-length tagline and valid repository URL, each wrapped in heavy whitespace.
const TRIM_TAGLINE = 'Pitch: ' + 'abcdefghij'.repeat(13) + 'xyz';
const TRIM_REPO = 'https://github.com/example-org/hello';
const PAD = ` \t\n${' '.repeat(600)}\n\t `;
const paddedStrings = () => ({
  tagline: `${PAD}${TRIM_TAGLINE}${PAD}`,
  repository: `${PAD}${TRIM_REPO}${PAD}`,
});
function expectTrimmedStrings(stored: unknown) {
  expect(TRIM_TAGLINE).toHaveLength(140);
  const m = stored as { tagline?: unknown; repository?: unknown };
  expect(m.tagline).toBe(TRIM_TAGLINE);
  expect(m.repository).toBe(TRIM_REPO);
}

beforeEach(() => {
  // M-2 manifests here: publish-request.service uses raw `process.env.NEXTAUTH_URL`
  // for the git-push webhook callback URL in approveRequest, not the typed `env`
  // import. Inject it so the URL assertions work.
  process.env.NEXTAUTH_URL = 'https://example.test';
  mockUlidSeq.i = 0;
  mockAplSeq.i = 0;
  for (const surface of [mockDbRead, mockDbWrite, mockForgejo]) {
    for (const key of Object.keys(surface)) {
      const grp = (surface as Record<string, Record<string, unknown>>)[key];
      if (typeof grp === 'object' && grp !== null) {
        for (const fnName of Object.keys(grp)) {
          const fn = grp[fnName];
          if (typeof fn === 'function' && 'mockReset' in (fn as any)) {
            (fn as any).mockReset();
          }
        }
      } else if (typeof grp === 'function' && 'mockReset' in (grp as any)) {
        (grp as any).mockReset();
      }
    }
  }
  mockS3Send.mockReset();
  mockBundleBuffer.current = null;
  mockNewUlid.mockClear();

  // Defaults for the no-trust-on-push surfaces approveRequest now drives.
  // (The reset loop above strips implementations, so these would otherwise
  // return undefined and break `await`/`.catch()` chains in the service.)
  mockForgejo.setCommitStatus.mockResolvedValue(undefined);
  mockForgejo.ensureApprovalTag.mockResolvedValue({ status: 'created', tag: 'v0.1.0' });
  mockTriggerBuild.mockClear();
  mockTriggerBuild.mockResolvedValue({ name: 'pipelinerun-mock' });
  // W4 storage-provision-on-approve default: provision() resolves cleanly. Tests
  // that exercise the failure path override with mockRejectedValueOnce.
  mockProvision.mockReset();
  mockProvision.mockResolvedValue(undefined);
  // A decision (approve, reject) is a compare-and-set on the row still `pending`: it matches the
  // pending fixture row. Every other request write matches nothing unless a test says otherwise.
  mockDbWrite.appBlockPublishRequest.updateMany.mockImplementation((async (a: {
    data?: { status?: string };
  }) => ({
    count: a?.data?.status === 'approved' || a?.data?.status === 'rejected' ? 1 : 0,
  })) as never);
  mockDbWrite.appBlock.update.mockResolvedValue(undefined);
  // approveRequest finalises the request and the block in one transaction.
  (mockDbWrite.$transaction as ReturnType<typeof vi.fn>).mockImplementation(
    async (cb: (tx: unknown) => Promise<unknown>) =>
      cb({
        ...mockDbWrite,
        $queryRaw: async () => [],
        $executeRaw: async () => 0,
        $executeRawUnsafe: async () => 0,
      })
  );
  // W13 category-on-approve default: the no-clobber category `updateMany` is a
  // no-op unless a test opts in (the default manifest declares no category).
  mockDbWrite.appBlock.updateMany.mockResolvedValue({ count: 0 });
  // Item 1 audit fix (onsite reset re-approve scan gate) defaults: no reset listing
  // to gate (findFirst → null → gate skipped, the existing restore updateMany still
  // runs), no screenshots, every queried image `Scanned`. A scan-gate test overrides.
  mockDbWrite.appListing.findFirst.mockResolvedValue(null);
  mockDbWrite.appListing.findUnique.mockResolvedValue(null);
  mockDbWrite.appListingScreenshot.findMany.mockResolvedValue([]);
  mockDbWrite.image.findMany.mockImplementation(
    async (args: { where?: { id?: { in?: number[] } } }) =>
      (args?.where?.id?.in ?? []).map((id) => ({ id, ingestion: 'Scanned' }))
  );

  // Default: no pending conflict, no existing app block.
  mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue(null);
  mockDbRead.appBlock.findFirst.mockResolvedValue(null);
  mockDbWrite.appBlockPublishRequest.create.mockResolvedValue({ id: 'will-be-overwritten' });

  // W13 auto-create-on-approve defaults: no pre-existing listing (so the happy
  // path creates one), the freshly-approved AppBlock re-read echoes a hosted
  // (externalUrl=null) row derived from the default manifest, and create() echoes
  // the generated id back.
  mockDbRead.appListing.findUnique.mockResolvedValue(null);
  mockDbWrite.appBlock.findUnique.mockImplementation(async (args: { where: { id: string } }) => ({
    id: args.where.id,
    blockId: 'hello',
    manifest: manifest(),
    contentRating: 'g',
    category: null,
    featured: false,
    featuredOrder: null,
    externalUrl: null,
    app: { userId: 42 },
  }));
  mockDbWrite.appListing.create.mockImplementation(async (args: { data: { id: string } }) => ({
    id: args.data.id,
  }));

  // S3 default no-op for PUT; GET returns whatever mockBundleBuffer.current is set to.
  mockS3Send.mockImplementation(async (cmd: { input?: { Key?: string } }) => {
    const cmdName = cmd.constructor.name;
    if (cmdName === 'GetObjectCommand') {
      if (!mockBundleBuffer.current) {
        throw new Error('mock S3 GET: mockBundleBuffer.current not set');
      }
      const buf = mockBundleBuffer.current;
      return {
        Body: {
          transformToByteArray: async () =>
            new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength),
        },
      };
    }
    return {};
  });
});

// ---- submitVersion ---------------------------------------------------------

describe('submitVersion', () => {
  /**
   * 🔴 MODULE-GRAPH LINT at submit: a no-build bundle whose page imports a module the app server
   * would not send as JavaScript is REFUSED before the upload or the insert, naming the file.
   * The same bundle importing a `.mjs` module is accepted (control).
   */
  describe('the module-graph lint', () => {
    const bundleImporting = (target: string) =>
      makeBundle({
        [MANIFEST_PATH]: JSON.stringify(manifest()),
        'index.html': '<!doctype html><script type="module" src="./main.js"></script>',
        'main.js': `import './${target}';`,
        [target]: 'export {}',
      });
    const s3Puts = () =>
      mockS3Send.mock.calls.filter((c) => c[0].constructor.name === 'PutObjectCommand');

    it('🔴 a page importing ./x.ts is refused before the upload, naming the file', async () => {
      const { submitVersion } = await import('../publish-request.service');
      await expect(
        submitVersion({ bundleBuffer: await bundleImporting('x.ts'), submittedByUserId: 42 })
      ).rejects.toThrow(
        'This bundle\'s JavaScript would not load in the browser: main.js imports "./x.ts" (x.ts), but the app server sends only .js and .mjs files as JavaScript, so the browser will not run it.'
      );
      expect(s3Puts()).toHaveLength(0);
      expect(mockDbWrite.appBlockPublishRequest.create).not.toHaveBeenCalled();
    });

    it('🔴 the block starter shape (package.json, no buildCommand, /src/main.ts) is accepted: the platform builds it', async () => {
      const { submitVersion } = await import('../publish-request.service');
      const bundleBuffer = await makeBundle({
        [MANIFEST_PATH]: JSON.stringify(manifest()),
        'package.json': JSON.stringify({
          name: 'starter',
          type: 'module',
          scripts: { build: 'vite build' },
        }),
        'index.html': '<!doctype html><script type="module" src="/src/main.ts"></script>',
        'src/main.ts':
          "import '@civitai/sdk/safe-storage';\nimport { startBlock } from './block.js';",
        'src/block.ts': 'export function startBlock(): void {}',
      });
      await submitVersion({ bundleBuffer, submittedByUserId: 42 });
      expect(mockDbWrite.appBlockPublishRequest.create).toHaveBeenCalledOnce();
    });

    it('control: the same bundle importing ./x.mjs is accepted', async () => {
      const { submitVersion } = await import('../publish-request.service');
      await submitVersion({ bundleBuffer: await bundleImporting('x.mjs'), submittedByUserId: 42 });
      expect(mockDbWrite.appBlockPublishRequest.create).toHaveBeenCalledOnce();
    });
  });

  it('happy path — first version inserts a pending row with computed diffs', async () => {
    const { submitVersion } = await import('../publish-request.service');
    const buf = await makeValidBundle();

    const result = await submitVersion({
      bundleBuffer: buf,
      submittedByUserId: 42,
    });

    expect(result.publishRequestId).toMatch(/^pubreq_/);
    expect(result.slug).toBe('hello');
    expect(result.version).toBe('0.1.0');
    expect(result.bundleSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result.manifestDiffSummary.kind).toBe('first-version');

    // DB write happened with the right shape.
    expect(mockDbWrite.appBlockPublishRequest.create).toHaveBeenCalledOnce();
    const createArg = mockDbWrite.appBlockPublishRequest.create.mock.calls[0][0];
    expect(createArg.data.status).toBe('pending');
    expect(createArg.data.slug).toBe('hello');
    expect(createArg.data.submittedByUserId).toBe(42);
    expect(createArg.data.appBlockId).toBeNull();
    expect(createArg.data.bundleKey).toMatch(/^bundles\/[0-9a-f]{64}\.zip$/);
    expect(typeof createArg.data.bundleSizeBytes).toBe('bigint');

    // S3 PUT happened before the DB insert.
    const putCalls = mockS3Send.mock.calls.filter(
      (c) => c[0].constructor.name === 'PutObjectCommand'
    );
    expect(putCalls).toHaveLength(1);
  });

  describe("release notes (the developer's changelog)", () => {
    const blocklists = (domains: string[]) =>
      redisMock.redis.get.mockImplementation(async (key: string) => {
        if (key.endsWith(`:${BlocklistType.LinkDomain}`))
          return JSON.stringify({ type: BlocklistType.LinkDomain, data: domains });
        if (key.endsWith(`:${BlocklistType.MessagePattern}`))
          return JSON.stringify({ type: BlocklistType.MessagePattern, data: [] });
        return null;
      });

    it('stores the changelog against the new request', async () => {
      blocklists(['blocked-link.example']);
      const { submitVersion } = await import('../publish-request.service');
      const result = await submitVersion({
        bundleBuffer: await makeValidBundle(),
        submittedByUserId: 42,
        submitterIsModerator: false,
        changelog: '  Adds a sticker picker.  ',
      });
      expect(mockDbWrite.appBlockPublishRequest.create).toHaveBeenCalledOnce();
      expect(mockDbWrite.appReleaseNote.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { publishRequestId: result.publishRequestId },
          create: expect.objectContaining({
            developerNotes: 'Adds a sticker picker.',
            submittedByUserId: 42,
          }),
        })
      );
    });

    it('refuses a changelog with blocked content before anything is stored', async () => {
      blocklists(['blocked-link.example']);
      const { submitVersion } = await import('../publish-request.service');
      await expect(
        submitVersion({
          bundleBuffer: await makeValidBundle(),
          submittedByUserId: 42,
          submitterIsModerator: false,
          changelog: 'Details at https://blocked-link.example/promo',
        })
      ).rejects.toThrow(/invalid urls: .*blocked-link\.example/);
      expect(mockDbWrite.appBlockPublishRequest.create).not.toHaveBeenCalled();
      expect(mockDbWrite.appReleaseNote.upsert).not.toHaveBeenCalled();
    });

    it('🔴 before the migration is applied, a submit with a changelog still succeeds, and says the notes were not saved', async () => {
      blocklists([]);
      mockDbWrite.appReleaseNote.upsert.mockRejectedValueOnce(
        Object.assign(new Error('The table `app_release_notes` does not exist'), { code: 'P2021' })
      );
      const { submitVersion } = await import('../publish-request.service');
      const result = await submitVersion({
        bundleBuffer: await makeValidBundle(),
        submittedByUserId: 42,
        submitterIsModerator: false,
        changelog: 'Adds a sticker picker.',
      });
      expect(mockDbWrite.appBlockPublishRequest.create).toHaveBeenCalledOnce();
      expect(result.advisories).toContainEqual({
        code: 'release-notes-not-saved',
        message:
          "Your release notes were not saved: release notes aren't available yet. The version was submitted without them.",
      });
    });

    it('a submit without a changelog stores the request and no notes', async () => {
      const { submitVersion } = await import('../publish-request.service');
      await submitVersion({
        bundleBuffer: await makeValidBundle(),
        submittedByUserId: 42,
        submitterIsModerator: false,
      });
      expect(mockDbWrite.appBlockPublishRequest.create).toHaveBeenCalledOnce();
      expect(mockDbWrite.appReleaseNote.upsert).not.toHaveBeenCalled();
    });
  });

  /**
   * The existing app for the slug, owned (its OauthClient's userId) by `ownerUserId`, with its
   * listing's collaborator rows: the seat lookup answers as the database would, by every field the
   * query names (so a query that stops filtering on status sees a pending seat).
   */
  const existingAppOwnedBy = (
    ownerUserId: number,
    seats: { userId: number; status: string }[] = []
  ) => {
    mockDbRead.appBlock.findFirst.mockResolvedValue({
      id: 'apb_existing',
      appId: 'oc_existing',
      app: { userId: ownerUserId },
    });
    mockDbRead.appBlock.findUnique.mockResolvedValue({
      id: 'apb_existing',
      app: { userId: ownerUserId },
      appListing: { id: 'apl_existing' },
    });
    const rows = seats.map((seat) => ({ appListingId: 'apl_existing', ...seat }));
    mockDbRead.appCollaborator.findFirst.mockImplementation(
      async ({ where }: { where: Record<string, unknown> }) =>
        rows.find((row) =>
          Object.entries(where).every(
            ([key, value]) => (row as Record<string, unknown>)[key] === value
          )
        ) ?? null
    );
  };

  it('lets an ACCEPTED editor of the app queue a version of it', async () => {
    const { submitVersion } = await import('../publish-request.service');
    existingAppOwnedBy(7, [{ userId: 42, status: 'accepted' }]);
    const buf = await makeValidBundle();
    await submitVersion({ bundleBuffer: buf, submittedByUserId: 42, submitterIsModerator: false });
    expect(mockDbWrite.appBlockPublishRequest.create).toHaveBeenCalledOnce();
    expect(mockDbWrite.appBlockPublishRequest.create.mock.calls[0][0].data.appBlockId).toBe(
      'apb_existing'
    );
  });

  it('🔴 refuses an accepted editor while the OWNER has not accepted the App Developer Terms, inserting nothing', async () => {
    const terms = await import('~/server/services/blocks/app-developer-terms.service');
    vi.mocked(terms.hasAcceptedAppDeveloperTerms).mockImplementation(
      async (userId) => userId !== 7
    );
    try {
      const { submitVersion } = await import('../publish-request.service');
      existingAppOwnedBy(7, [{ userId: 42, status: 'accepted' }]);
      const buf = await makeValidBundle();
      await expect(
        submitVersion({ bundleBuffer: buf, submittedByUserId: 42, submitterIsModerator: false })
      ).rejects.toThrow("The app's owner has not accepted the current App Developer Terms yet.");
      expect(mockDbWrite.appBlockPublishRequest.create).not.toHaveBeenCalled();
    } finally {
      vi.mocked(terms.hasAcceptedAppDeveloperTerms).mockImplementation(async () => true);
    }
  });

  it("checks the listing's canonical owner, not the block's, when the two differ", async () => {
    // An off-site listing backed by a block: its owner is the listing column (8), which a
    // transfer moves while the block's OauthClient (7) stays put.
    const terms = await import('~/server/services/blocks/app-developer-terms.service');
    vi.mocked(terms.hasAcceptedAppDeveloperTerms).mockImplementation(
      async (userId) => userId !== 8
    );
    mockDbRead.appListing.findUnique.mockImplementation(async (args: { where: unknown }) =>
      JSON.stringify(args.where) === JSON.stringify({ appBlockId: 'apb_existing' })
        ? { kind: 'offsite', userId: 8 }
        : null
    );
    try {
      const { submitVersion } = await import('../publish-request.service');
      existingAppOwnedBy(7, [{ userId: 42, status: 'accepted' }]);
      const buf = await makeValidBundle();
      await expect(
        submitVersion({ bundleBuffer: buf, submittedByUserId: 42, submitterIsModerator: false })
      ).rejects.toThrow("The app's owner has not accepted the current App Developer Terms yet.");
      expect(mockDbWrite.appBlockPublishRequest.create).not.toHaveBeenCalled();
    } finally {
      vi.mocked(terms.hasAcceptedAppDeveloperTerms).mockImplementation(async () => true);
    }
  });

  it.each(['pending', 'declined'])(
    '🔴 refuses a collaborator whose seat is %s, as any non-owner',
    async (status) => {
      const { submitVersion } = await import('../publish-request.service');
      existingAppOwnedBy(7, [{ userId: 42, status }]);
      const buf = await makeValidBundle();
      await expect(
        submitVersion({ bundleBuffer: buf, submittedByUserId: 42, submitterIsModerator: false })
      ).rejects.toThrow('app hello is owned by another user; choose a different blockId');
      expect(mockDbWrite.appBlockPublishRequest.create).not.toHaveBeenCalled();
    }
  );

  it('🔴 refuses a version of an existing app from a non-owner, inserting nothing and saying nothing of pending state', async () => {
    const { submitVersion } = await import('../publish-request.service');
    existingAppOwnedBy(7);
    const buf = await makeValidBundle();
    await expect(
      submitVersion({ bundleBuffer: buf, submittedByUserId: 42, submitterIsModerator: false })
    ).rejects.toThrow('app hello is owned by another user; choose a different blockId');
    expect(mockDbRead.appBlockPublishRequest.findFirst).not.toHaveBeenCalled();
    expect(mockDbWrite.appBlockPublishRequest.create).not.toHaveBeenCalled();
  });

  it('lets a moderator queue a version of an app someone else owns', async () => {
    const { submitVersion } = await import('../publish-request.service');
    existingAppOwnedBy(7);
    const buf = await makeValidBundle();
    await submitVersion({ bundleBuffer: buf, submittedByUserId: 42, submitterIsModerator: true });
    expect(mockDbWrite.appBlockPublishRequest.create).toHaveBeenCalledOnce();
  });

  it('happy path — subsequent version links to existing AppBlock', async () => {
    const { submitVersion } = await import('../publish-request.service');
    // The submitter owns the app.
    existingAppOwnedBy(42);
    // Pretend prior approved publish_request exists with a stored file map.
    const priorFiles = [
      { path: 'Dockerfile', sha256: 'oldhash', sizeBytes: 100 },
      { path: 'block.manifest.json', sha256: 'oldhash2', sizeBytes: 80 },
      { path: 'index.html', sha256: 'oldhash3', sizeBytes: 50 },
    ];
    // First findFirst is pending check (null). Second is getPreviousApprovedState.
    mockDbRead.appBlockPublishRequest.findFirst
      .mockResolvedValueOnce(null) // pending check
      .mockResolvedValueOnce({
        manifest: manifest({ version: '0.0.9' }),
        fileSummary: { files: priorFiles, added: [], removed: [], changed: [] },
      }); // previous approved

    const buf = await makeValidBundle();
    const result = await submitVersion({
      bundleBuffer: buf,
      submittedByUserId: 42,
    });

    expect(result.manifestDiffSummary.kind).toBe('update');
    const createArg = mockDbWrite.appBlockPublishRequest.create.mock.calls[0][0];
    expect(createArg.data.appBlockId).toBe('apb_existing');
  });

  it('rejects when bundle exceeds 50 MiB', async () => {
    const { submitVersion } = await import('../publish-request.service');
    // 50 MiB + 1 byte
    const oversize = Buffer.alloc(50 * 1024 * 1024 + 1);
    await expect(
      submitVersion({
        bundleBuffer: oversize,
        submittedByUserId: 42,
      })
    ).rejects.toThrow(/bundle is \d+ bytes \(max 52428800\)/);

    expect(mockDbWrite.appBlockPublishRequest.create).not.toHaveBeenCalled();
    expect(mockS3Send).not.toHaveBeenCalled();
  });

  it('rejects when bundle is empty', async () => {
    const { submitVersion } = await import('../publish-request.service');
    await expect(
      submitVersion({
        bundleBuffer: Buffer.alloc(0),
        submittedByUserId: 42,
      })
    ).rejects.toThrow(/empty/);
  });

  it('rejects when manifest.blockId is not a valid slug', async () => {
    const { submitVersion } = await import('../publish-request.service');
    const buf = await makeValidBundle({ blockId: 'NotALowercaseSlug' });
    await expect(
      submitVersion({
        bundleBuffer: buf,
        submittedByUserId: 42,
      })
    ).rejects.toThrow(/manifest\.blockId .* lowercase/);
  });

  it('rejects when manifest.version is not valid semver', async () => {
    const { submitVersion } = await import('../publish-request.service');
    const buf = await makeValidBundle({ version: 'not-semver' });
    await expect(
      submitVersion({
        bundleBuffer: buf,
        submittedByUserId: 42,
      })
    ).rejects.toThrow(/manifest\.version .* semver/);
  });

  it('rejects when manifest.name is missing or empty', async () => {
    const { submitVersion } = await import('../publish-request.service');
    const buf = await makeValidBundle({ name: '' });
    await expect(
      submitVersion({
        bundleBuffer: buf,
        submittedByUserId: 42,
      })
    ).rejects.toThrow(/name must be a non-empty string/);
  });

  // ---- iframe.src is PLATFORM-OWNED: the developer never authors it. submit
  // DERIVES + stamps the canonical per-app subdomain root, overwriting whatever
  // the dev shipped (or omitted). The deep BlockManifestValidator at approve
  // still validates the stamped value against OauthClient.allowedOrigins. (Was:
  // submit hard-rejected a non-canonical iframe.src after the upload.)

  // Pull the manifest that submitVersion persisted into the publish_request row.
  function persistedManifest(): Record<string, any> {
    const call = mockDbWrite.appBlockPublishRequest.create.mock.calls.at(-1);
    return (call?.[0] as any).data.manifest as Record<string, any>;
  }

  it('stamps the canonical iframe.src when the manifest omits it', async () => {
    const { submitVersion } = await import('../publish-request.service');
    // iframe present but no src (dev only set sizing) — and a bundle with no
    // iframe object at all both resolve to the canonical root.
    const buf = await makeValidBundle({ iframe: { minHeight: 300 } });
    const result = await submitVersion({ bundleBuffer: buf, submittedByUserId: 42 });
    expect(result.publishRequestId).toBeDefined();
    expect(persistedManifest().iframe.src).toBe('https://hello.civit.ai/');
    // Other dev-authored iframe fields are preserved.
    expect(persistedManifest().iframe.minHeight).toBe(300);
  });

  it('overwrites a dev-supplied non-canonical iframe.src (http / wrong host / path)', async () => {
    const { submitVersion } = await import('../publish-request.service');
    for (const src of [
      'http://hello.civit.ai/',
      'https://attacker.example/',
      'https://blocks-pr2319.civitaic.com/hello/',
      'https://hello.civit.ai/hello/',
      'not a url',
    ]) {
      mockDbWrite.appBlockPublishRequest.create.mockClear();
      const buf = await makeValidBundle({
        iframe: { src, minHeight: 300, sandbox: 'allow-scripts' },
      });
      const result = await submitVersion({ bundleBuffer: buf, submittedByUserId: 42 });
      expect(result.publishRequestId).toBeDefined();
      // src normalized to canonical; sandbox preserved.
      expect(persistedManifest().iframe.src).toBe('https://hello.civit.ai/');
      expect(persistedManifest().iframe.sandbox).toBe('allow-scripts');
    }
  });

  it('stores a padded tagline/repository trimmed in the publish_request row', async () => {
    const { submitVersion } = await import('../publish-request.service');
    const buf = await makeValidBundle(paddedStrings());
    const result = await submitVersion({
      bundleBuffer: buf,
      submittedByUserId: 42,
      submitterIsModerator: false,
    });
    expect(result.publishRequestId).toBeDefined();
    expect(mockDbWrite.appBlockPublishRequest.create).toHaveBeenCalledTimes(1);
    expectTrimmedStrings(persistedManifest());
  });

  it('leaves an already-canonical iframe.src unchanged', async () => {
    const { submitVersion } = await import('../publish-request.service');
    const buf = await makeValidBundle({
      iframe: { src: 'https://hello.civit.ai/', minHeight: 300 },
    });
    const result = await submitVersion({ bundleBuffer: buf, submittedByUserId: 42 });
    expect(result.publishRequestId).toBeDefined();
    expect(persistedManifest().iframe.src).toBe('https://hello.civit.ai/');
  });

  // RESUBMIT REPLACES: the author's own version waiting for review (whatever its build state) is
  // replaced by their new submit — only once the new one passed every check, right before the
  // review repo moves. The replace is a compare-and-set in a transaction (`replaceOwnPendingRequest`,
  // pinned against real SQL in publish-request-holds.pglite.test.ts); here, where it sits in the
  // submit and what the submit does around it.
  describe("a resubmit over the author's own version in review", () => {
    const ownPending = {
      id: 'pubreq_old',
      submittedByUserId: 42,
      fileSummary: {},
      version: '0.1.0',
      // A version whose review build PASSED: before this change only a build-failed one was
      // replaced, and this one was refused ("withdraw it first").
      deployState: 'preview-live',
      ...VERIFIED_REVIEW_BUILD,
    };
    const sqlOf = (c: unknown[]) => (c[0] as readonly string[]).join('?');
    const txExec = vi.fn<(...a: unknown[]) => Promise<number>>();
    const txQuery = vi.fn<(...a: unknown[]) => Promise<unknown[]>>();
    /** The replace's transaction, as the database answers it. */
    function wireReplaceTx({
      replaced = 1,
      claimRunning = false,
      statusNow = 'pending',
    }: { replaced?: number; claimRunning?: boolean; statusNow?: string } = {}) {
      txExec.mockReset();
      txQuery.mockReset();
      txExec.mockImplementation(async (...a) =>
        sqlOf(a).includes("SET status = 'withdrawn'") ? replaced : 0
      );
      txQuery.mockImplementation(async (...a) => {
        const sql = sqlOf(a);
        if (sql.includes('app_publish_request_approve_claims'))
          return claimRunning ? [{ n: 1 }] : [];
        if (sql.includes('SELECT status FROM app_block_publish_requests'))
          return [{ status: statusNow }];
        return [];
      });
      (mockDbWrite.$transaction as ReturnType<typeof vi.fn>).mockImplementation(
        async (cb: (tx: unknown) => Promise<unknown>) =>
          cb({ ...mockDbWrite, $queryRaw: txQuery, $executeRaw: txExec })
      );
    }
    const replaceWrites = () => txExec.mock.calls.filter((c) => sqlOf(c).includes("'withdrawn'"));
    const markWrites = () =>
      (mockDbWrite.$executeRaw as ReturnType<typeof vi.fn>).mock.calls.filter((c: unknown[]) =>
        sqlOf(c).includes('file_summary ||')
      );
    const submit = async () =>
      (await import('../publish-request.service')).submitVersion({
        bundleBuffer: await makeValidBundle(),
        submittedByUserId: 42,
        submitterIsModerator: false,
      });

    it('🔴 replaces the author’s own version that passed its build: after the checks, before the review repo moves and the request is created', async () => {
      mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue(ownPending);
      wireReplaceTx();
      const result = await submit();
      expect(replaceWrites()).toHaveLength(1);
      // Compare-and-set on the version, the slug and the submitter.
      expect(replaceWrites()[0]!.slice(1)).toEqual(['pubreq_old', 'hello', 42]);
      const replacedAt =
        txExec.mock.invocationCallOrder[txExec.mock.calls.indexOf(replaceWrites()[0]!)]!;
      expect(replacedAt).toBeLessThan(mockForgejo.commitFiles.mock.invocationCallOrder[0]!);
      expect(replacedAt).toBeLessThan(
        mockDbWrite.appBlockPublishRequest.create.mock.invocationCallOrder[0]!
      );
      // The answer names what it replaced, and the replaced row then names the new submission.
      expect(result.replaced).toEqual({ publishRequestId: 'pubreq_old', version: '0.1.0' });
      expect(markWrites()).toHaveLength(1);
      expect(markWrites()[0]).toContain(
        JSON.stringify({ publishRequestId: result.publishRequestId, version: '0.1.0' })
      );
      expect(markWrites()[0]).toContain('pubreq_old');
    });

    it('🔴 a resubmit refused by a check leaves the version in review untouched', async () => {
      mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue(ownPending);
      wireReplaceTx();
      const { assertManifestValidAtSubmit } = await import(
        '~/server/services/blocks/manifest-submit-validation'
      );
      vi.mocked(assertManifestValidAtSubmit).mockRejectedValueOnce(new Error('manifest refused'));
      await expect(submit()).rejects.toThrow('manifest refused');
      expect(replaceWrites()).toHaveLength(0);
      expect(mockDbWrite.appBlockPublishRequest.create).not.toHaveBeenCalled();
      expect(mockForgejo.commitFiles).not.toHaveBeenCalled();
    });

    it('a resubmit refused by the bundle store (the last step before the replace) leaves it untouched too', async () => {
      mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue(ownPending);
      wireReplaceTx();
      mockS3Send.mockRejectedValue(new Error('bundle store unavailable'));
      await expect(submit()).rejects.toThrow();
      expect(replaceWrites()).toHaveLength(0);
      expect(mockDbWrite.appBlockPublishRequest.create).not.toHaveBeenCalled();
    });

    it('🔴 a moderator approving it right now: refused, nothing replaced, the review repo untouched', async () => {
      mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue(ownPending);
      wireReplaceTx({ claimRunning: true });
      await expect(submit()).rejects.toBeInstanceOf(ReplaceDuringApproveError);
      expect(replaceWrites()).toHaveLength(0);
      expect(mockForgejo.commitFiles).not.toHaveBeenCalled();
      expect(mockDbWrite.appBlockPublishRequest.create).not.toHaveBeenCalled();
    });

    it('approved or rejected a moment earlier: nothing replaced, and the submit goes in', async () => {
      mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue(ownPending);
      wireReplaceTx({ replaced: 0, statusNow: 'approved' });
      const result = await submit();
      expect(mockDbWrite.appBlockPublishRequest.create).toHaveBeenCalledTimes(1);
      expect(result.replaced).toBeUndefined();
      expect(markWrites()).toHaveLength(0);
    });

    it("🔴 CONTROL: another author's version in review is never replaced", async () => {
      mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue({
        ...ownPending,
        submittedByUserId: 7,
      });
      wireReplaceTx();
      await expect(submit()).rejects.toThrow(/already has a pending submission from another user/);
      expect(replaceWrites()).toHaveLength(0);
    });

    it("🔴 CONTROL: a staff submit on the owner's behalf in review is never replaced by the owner", async () => {
      mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue({
        ...ownPending,
        submittedByUserId: 7,
        fileSummary: {
          onBehalf: { ownerUserId: 42, platformUpdateId: 'apu_1', staffUserId: 7 },
        },
      });
      wireReplaceTx();
      await expect(submit()).rejects.toThrow();
      expect(replaceWrites()).toHaveLength(0);
      expect(mockDbWrite.appBlockPublishRequest.create).not.toHaveBeenCalled();
    });

    it('🔴 a first version keeps its draft listing: the submit reuses it, deletes nothing and mints no second one', async () => {
      mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue(ownPending);
      // A first version: no app row yet, and the author's own pre-approval draft for the slug.
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockDbRead.appListing.findFirst.mockResolvedValue({
        id: 'apl_draft',
        kind: 'onsite',
        status: 'draft',
        appBlockId: null,
        userId: 42,
      });
      wireReplaceTx();
      const result = await submit();
      expect(result.replaced).toEqual({ publishRequestId: 'pubreq_old', version: '0.1.0' });
      expect(mockDbWrite.appListing.create).not.toHaveBeenCalled();
      // Nothing deletes the draft: no raw supersede DELETE (and the write mock has no
      // `deleteMany`, so a Prisma delete would throw and fail the submit).
      expect(
        (mockDbWrite.$executeRaw as ReturnType<typeof vi.fn>).mock.calls.filter((c: unknown[]) =>
          sqlOf(c).includes('DELETE FROM "app_listings"')
        )
      ).toEqual([]);
      const ownDraft = {
        slug: 'hello',
        kind: 'onsite',
        status: 'draft',
        appBlockId: null,
        revisionOfId: null,
        userId: 42,
      };
      const writes = (mockDbWrite.appListing.updateMany.mock.calls as unknown[][]).map(
        (c) => c[0] as { where: unknown; data: Record<string, unknown> }
      );
      // FIRST, the timestamp touch that keeps the reused draft from being superseded while the
      // submit runs (a withdraw would have deleted it): `updatedAt` only.
      expect(writes[0]!.where).toEqual(ownDraft);
      expect(Object.keys(writes[0]!.data)).toEqual(['updatedAt']);
      // THEN the manifest's source link (this manifest has no `repository`: cleared), scoped to
      // the same own pre-approval draft. Nothing else.
      expect(writes.slice(1)).toEqual([{ where: ownDraft, data: { sourceRepoUrl: null } }]);
    });

    it('🔴 a later version leaves the live listing as it is', async () => {
      existingAppOwnedBy(42);
      mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue(ownPending);
      wireReplaceTx();
      const result = await submit();
      expect(result.replaced).toEqual({ publishRequestId: 'pubreq_old', version: '0.1.0' });
      expect(mockDbWrite.appListing.create).not.toHaveBeenCalled();
      expect(mockDbWrite.appListing.updateMany).not.toHaveBeenCalled();
      // The new request is filed against the existing app.
      expect(mockDbWrite.appBlockPublishRequest.create).toHaveBeenCalledWith(
        expect.objectContaining({ data: expect.objectContaining({ appBlockId: 'apb_existing' }) })
      );
    });
  });

  // -------------------------------------------------------------------------
  // 🔴 The cross-queue submit guard. `one_pending_per_slug` is partial-unique on
  // `AppBlockPublishRequest` only; while that was the sole re-review surface for an
  // on-site app it doubled as a mutual exclusion. The owner-republish asset-review route
  // re-queues on `AppListingPublishRequest`, so the index sits free while a review IS
  // open. Both cases below drive one fake `app_listing_publish_requests` table so the
  // difference between them is the DATA, not the mock.
  // -------------------------------------------------------------------------
  const wireListingReviewTable = (rows: Record<string, unknown>[]) => {
    mockDbRead.appListingPublishRequest.findFirst.mockImplementation(
      async (args: { where?: Record<string, any> }) => {
        const w = args?.where ?? {};
        const hit = rows.find((r) =>
          Object.entries(w).every(([k, v]) => {
            if (k === 'appListing') {
              // Relation predicate — compare each named field on the joined listing.
              const joined = (r.appListing ?? {}) as Record<string, unknown>;
              return Object.entries(v as Record<string, unknown>).every(
                ([jk, jv]) => joined[jk] === jv
              );
            }
            return r[k] === v;
          })
        );
        return hit ? { id: hit.id } : null;
      }
    );
  };

  it('🔴 refuses a new version while a NON-SHADOW on-site listing review is open for the slug', async () => {
    // The state the asset-review route creates: listing `pending`, block `suspended`, a
    // pending listing request, and the block index FREE. Letting a version in here is how
    // a moderator ends up approving a bundle whose approve branch would restore a listing
    // whose imagery nobody has reviewed.
    const { submitVersion } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue(null);
    wireListingReviewTable([
      {
        id: 'alpr_imagery',
        slug: 'hello',
        kind: 'onsite',
        status: 'pending',
        appListing: { revisionOfId: null },
      },
    ]);
    const buf = await makeValidBundle();
    await expect(submitVersion({ bundleBuffer: buf, submittedByUserId: 42 })).rejects.toThrow(
      /has a store-listing review open/
    );
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockDbWrite.appBlockPublishRequest.create).not.toHaveBeenCalled();
  });

  it('🔴 does NOT refuse while only a SHADOW media revision is open — that has always coexisted with a code submit', async () => {
    // The negative control, and the reason the guard is scoped to `revisionOfId: null`.
    // A pending shadow media revision denormalizes the parent slug onto its request row,
    // so a slug-only guard would block every release for the length of an ordinary media
    // review — a regression, not a fix.
    const { submitVersion } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue(null);
    wireListingReviewTable([
      {
        id: 'alpr_shadow',
        slug: 'hello',
        kind: 'onsite',
        status: 'pending',
        appListing: { revisionOfId: 'apl_parent' },
      },
    ]);
    const buf = await makeValidBundle();
    const result = await submitVersion({ bundleBuffer: buf, submittedByUserId: 42 });
    expect(result.publishRequestId).toMatch(/^pubreq_/);
  });

  it('does NOT refuse on a CLOSED listing review — one completed cycle must not block every future version', async () => {
    // The other half of the predicate: `status: 'pending'`. A slug accumulates
    // approved/rejected/withdrawn listing requests forever, so a guard that forgot the
    // status would permanently wedge the app's releases after its first imagery review.
    const { submitVersion } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue(null);
    wireListingReviewTable([
      {
        id: 'alpr_done',
        slug: 'hello',
        kind: 'onsite',
        status: 'approved',
        appListing: { revisionOfId: null },
      },
    ]);
    const buf = await makeValidBundle();
    const result = await submitVersion({ bundleBuffer: buf, submittedByUserId: 42 });
    expect(result.publishRequestId).toMatch(/^pubreq_/);
  });

  it('rejects other-user collision without leaking the existing request id', async () => {
    const { submitVersion } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue({
      id: 'pubreq_existing',
      submittedByUserId: 1,
    });
    const buf = await makeValidBundle();
    await expect(
      submitVersion({
        bundleBuffer: buf,
        submittedByUserId: 42,
      })
    ).rejects.toThrow(/from another user/);
    // The conflicting id is useless to a non-owner — verify the error
    // wording doesn't leak it.
    await expect(
      submitVersion({
        bundleBuffer: buf,
        submittedByUserId: 42,
      })
    ).rejects.not.toThrow(/pubreq_existing/);
    expect(mockS3Send).not.toHaveBeenCalled();
    expect(mockDbWrite.appBlockPublishRequest.create).not.toHaveBeenCalled();
  });

  // C-4 fix verification: the race window between the app-layer "no pending
  // request" check and the INSERT is now closed by a partial unique index
  // (migration 20260528210000_w1_uniqueness_constraints):
  //   CREATE UNIQUE INDEX ... ON app_block_publish_requests (slug)
  //     WHERE status='pending'
  // Two parallel submitVersion calls that both pass the app-layer findFirst
  // (because neither's INSERT is visible to the other yet) collide at the
  // DB. The catch translates the raw P2002 into a human-readable error.
  it('FIX (C-4): second concurrent same-slug submission collides on the partial unique index', async () => {
    const { submitVersion } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue(null); // both see no pending
    const buf = await makeValidBundle();

    // First submission lands cleanly (default mockDbWrite create succeeds).
    const r1 = await submitVersion({
      bundleBuffer: buf,
      submittedByUserId: 42,
    });
    expect(r1.publishRequestId).toBeDefined();

    // Race window: the second findFirst still sees no pending row because
    // the first INSERT hasn't been visible across replicas yet. The second
    // INSERT trips the partial unique index → P2002.
    mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue(null);
    const p2002 = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    mockDbWrite.appBlockPublishRequest.create.mockRejectedValueOnce(p2002);

    await expect(
      submitVersion({
        bundleBuffer: buf,
        submittedByUserId: 43,
      })
    ).rejects.toThrow(/already has a pending publish request/);

    // Both attempted to INSERT; only one succeeded (the race-loser caught
    // P2002 + surfaced the user-readable error).
    expect(mockDbWrite.appBlockPublishRequest.create).toHaveBeenCalledTimes(2);
  });

  // Verify non-P2002 errors aren't silently swallowed by the C-4 catch.
  it('FIX (C-4): non-P2002 errors on publish_request INSERT are surfaced', async () => {
    const { submitVersion } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue(null);
    const buf = await makeValidBundle();
    mockDbWrite.appBlockPublishRequest.create.mockRejectedValueOnce(
      new Error('connection reset by peer')
    );

    await expect(
      submitVersion({
        bundleBuffer: buf,
        submittedByUserId: 42,
      })
    ).rejects.toThrow(/connection reset/);
  });

  // -------------------------------------------------------------------------
  // 🔴 WARN AT SUBMIT (operator ruling 2026-10-30). The submit still succeeds — the
  // developer can add art while it waits — but its result carries the store listing's
  // readiness, so the App Assistant card and the CLI can say what a moderator will refuse on.
  // -------------------------------------------------------------------------
  describe('listing readiness in the submit result', () => {
    /** One listing row, answering only the lookup `which` names. */
    const listingRow = (over: Record<string, unknown> = {}) => ({
      id: 'apl_ready_1',
      kind: 'onsite',
      status: 'draft',
      iconId: null,
      coverId: null,
      description: 'Rolls prompts.',
      tagline: 'Random prompts',
      category: 'utility',
      contentRating: 'g',
      _count: { screenshots: 0 },
      ...over,
    });
    /** Answers with only the columns the lookup SELECTS, so a dropped column is seen. */
    const answer = (which: 'draft' | 'live' | 'reset', row: Record<string, unknown>) =>
      mockDbWrite.appListing.findFirst.mockImplementation(
        async (args: { where?: Record<string, unknown>; select?: Record<string, unknown> }) => {
          const w = args?.where ?? {};
          const hit =
            (which === 'draft' && w.status === 'draft' && w.appBlockId === null) ||
            (which === 'live' && w.appBlockId === 'apb_existing' && w.status === undefined) ||
            (which === 'reset' && w.appBlockId === 'apb_existing' && w.status === 'pending');
          if (!hit) return null;
          const select = args?.select;
          return select ? Object.fromEntries(Object.entries(row).filter(([k]) => select[k])) : row;
        }
      );

    it('🔴 a FIRST version whose draft has no icon or cover: approval blocked, next step in plain words, every problem listed', async () => {
      const { submitVersion } = await import('../publish-request.service');
      answer('draft', listingRow());
      const result = await submitVersion({
        bundleBuffer: await makeValidBundle(),
        submittedByUserId: 42,
      });

      // The submit itself went through.
      expect(mockDbWrite.appBlockPublishRequest.create).toHaveBeenCalledOnce();
      expect(result.listing).toEqual({
        approvalBlocked: true,
        missing: ['icon', 'cover'],
        nextStep:
          "Add an icon and a cover on your listing's Media tab before a moderator can approve it.",
        problems: [
          {
            code: 'missing-icon',
            label: 'Missing icon (required before publishing)',
            severity: 'blocking',
          },
          {
            code: 'missing-cover',
            label: 'Missing cover image (required before publishing)',
            severity: 'blocking',
          },
          {
            code: 'no-screenshots',
            label: 'No screenshots (recommended, optional)',
            severity: 'advisory',
          },
        ],
      });
    });

    it('🔴 names only what is missing: a draft with an icon but no cover', async () => {
      const { submitVersion } = await import('../publish-request.service');
      answer('draft', listingRow({ iconId: 71, _count: { screenshots: 2 } }));
      const result = await submitVersion({
        bundleBuffer: await makeValidBundle(),
        submittedByUserId: 42,
      });
      expect(result.listing).toMatchObject({
        approvalBlocked: true,
        missing: ['cover'],
        nextStep: "Add a cover on your listing's Media tab before a moderator can approve it.",
      });
      expect(result.listing!.problems.map((p) => p.code)).toEqual(['missing-cover']);
    });

    it('a draft with both: not blocked, no next step', async () => {
      const { submitVersion } = await import('../publish-request.service');
      answer('draft', listingRow({ iconId: 71, coverId: 73, _count: { screenshots: 1 } }));
      const result = await submitVersion({
        bundleBuffer: await makeValidBundle(),
        submittedByUserId: 42,
      });
      expect(result.listing).toEqual({
        approvalBlocked: false,
        missing: [],
        nextStep: null,
        problems: [],
      });
    });

    it('an UPDATE to an app with a live listing that has both: not blocked (the normal update path)', async () => {
      const { submitVersion } = await import('../publish-request.service');
      existingAppOwnedBy(42);
      answer('live', listingRow({ status: 'approved', iconId: 81, coverId: 83 }));
      const result = await submitVersion({
        bundleBuffer: await makeValidBundle({ version: '0.2.0' }),
        submittedByUserId: 42,
      });
      expect(result.listing).toMatchObject({ approvalBlocked: false, missing: [], nextStep: null });
    });

    it('an UPDATE to a live listing that went live art-less is reported, but NOT as blocking approval (the version approve does not publish it)', async () => {
      const { submitVersion } = await import('../publish-request.service');
      existingAppOwnedBy(42);
      answer('live', listingRow({ status: 'approved', coverId: 83 }));
      const result = await submitVersion({
        bundleBuffer: await makeValidBundle({ version: '0.2.0' }),
        submittedByUserId: 42,
      });
      expect(result.listing).toMatchObject({
        approvalBlocked: false,
        missing: ['icon'],
        nextStep: null,
      });
      expect(result.listing!.problems.map((p) => p.code)).toContain('missing-icon');
    });

    it('🔴 an UPDATE whose listing a moderator RESET (pending, art-less) is NOT blocked — resets are exempt', async () => {
      const { submitVersion } = await import('../publish-request.service');
      existingAppOwnedBy(42);
      answer('reset', listingRow({ status: 'pending', coverId: 83 }));
      const result = await submitVersion({
        bundleBuffer: await makeValidBundle({ version: '0.2.0' }),
        submittedByUserId: 42,
      });
      expect(result.listing).toMatchObject({
        approvalBlocked: false,
        missing: ['icon'],
        nextStep: null,
      });
    });

    it('🔴 no listing row at all: icon and cover reported missing with a next step, not null', async () => {
      const { submitVersion } = await import('../publish-request.service');
      // Every listing lookup answers nothing: a draft create that failed, or an app whose
      // listing was never minted. The approve's legacy create then mints one with no art.
      const result = await submitVersion({
        bundleBuffer: await makeValidBundle(),
        submittedByUserId: 42,
      });
      expect(result.listing).toEqual({
        approvalBlocked: false,
        missing: ['icon', 'cover'],
        nextStep:
          "Your app has no store listing yet. Once it is approved, add an icon and a cover on its listing's Media tab.",
        problems: [
          {
            code: 'missing-icon',
            label: 'Missing icon (required before publishing)',
            severity: 'blocking',
          },
          {
            code: 'missing-cover',
            label: 'Missing cover image (required before publishing)',
            severity: 'blocking',
          },
        ],
      });
    });

    it('🔴 an UPDATE to an app with no on-site listing row: null, not the first-version "no store listing yet" step', async () => {
      const { submitVersion } = await import('../publish-request.service');
      // The app is already live, so "once it is approved" would be wrong, and listMyPublishRequests
      // reports no problems for a keyed request with no on-site listing.
      existingAppOwnedBy(42);
      const result = await submitVersion({
        bundleBuffer: await makeValidBundle({ version: '0.2.0' }),
        submittedByUserId: 42,
      });
      expect(mockDbWrite.appBlockPublishRequest.create).toHaveBeenCalledOnce();
      expect(result.listing).toBeNull();
    });

    it('🔴 reports the same problems /apps/mine shows for the same listing, blocked and scanning media included', async () => {
      const { submitVersion } = await import('../publish-request.service');
      const { listMyAppListings } = await import('../app-access.service');
      const row = listingRow({ iconId: 7, coverId: 9, _count: { screenshots: 1 } });
      answer('draft', row);
      const shots = async () => [{ appListingId: 'apl_ready_1', imageId: 31 }];
      const images = async (args: { where?: { id?: { in?: number[] } } }) =>
        [
          { id: 7, ingestion: 'Blocked', nsfwLevel: null },
          { id: 9, ingestion: 'Pending', nsfwLevel: null },
          { id: 31, ingestion: 'Scanned', nsfwLevel: null },
        ].filter((i) => args?.where?.id?.in?.includes(i.id) ?? true);
      // Both reads see the same assets: the submit reads the primary, /apps/mine the replica.
      mockDbWrite.appListingScreenshot.findMany.mockImplementation(shots);
      mockDbWrite.image.findMany.mockImplementation(images);
      mockDbRead.appListingScreenshot.findMany.mockImplementation(shots);
      mockDbRead.image.findMany.mockImplementation(images);

      const result = await submitVersion({
        bundleBuffer: await makeValidBundle(),
        submittedByUserId: 42,
      });
      // The same row as /apps/mine reads it: its access probe and its hydrate.
      mockDbRead.appListing.findMany.mockResolvedValue([
        { ...row, slug: 'hello', name: 'Hello World', appBlockId: null, appBlock: null },
      ]);
      const mine = await listMyAppListings({ userId: 42 });

      expect(mine.map((m) => m.appListingId)).toEqual(['apl_ready_1']);
      expect(mine[0].problems).toEqual([
        {
          code: 'blocked-media',
          label: 'Replace the blocked icon before it can publish',
          severity: 'blocking',
        },
        { code: 'scanning-media', label: 'Cover is still being scanned', severity: 'advisory' },
      ]);
      expect(result.listing!.problems).toEqual(mine[0].problems);
    });

    it('a failing readiness read never fails the submit (listing: null)', async () => {
      const { submitVersion } = await import('../publish-request.service');
      mockDbWrite.appListing.findFirst.mockRejectedValue(new Error('replica went away'));
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      try {
        const result = await submitVersion({
          bundleBuffer: await makeValidBundle(),
          submittedByUserId: 42,
        });
        expect(mockDbWrite.appBlockPublishRequest.create).toHaveBeenCalledOnce();
        expect(result.listing).toBeNull();
      } finally {
        warn.mockRestore();
      }
    });
  });
});

// ---- withdrawRequest -------------------------------------------------------

/**
 * The suite's beforeEach strips `$transaction`'s implementation, so a callback would never run.
 * Run it on the write mock, so a write made inside a transaction is recorded like any other.
 */
function runTransactionsOnWriteMock() {
  (mockDbWrite.$transaction as ReturnType<typeof vi.fn>).mockImplementation(async (arg: unknown) =>
    typeof arg === 'function'
      ? (arg as (tx: unknown) => Promise<unknown>)(mockDbWrite)
      : Promise.all(arg as unknown[])
  );
}

/** Raw statements that WRITE the review-holds table, on either client (tx runs on the write mock). */
function holdWrites(): string[] {
  return [mockDbWrite, mockDbRead]
    .flatMap((c) =>
      ['$executeRaw', '$executeRawUnsafe', '$queryRaw', '$queryRawUnsafe'].flatMap((m) => {
        const fn = (c as unknown as Record<string, { mock?: { calls: unknown[][] } } | undefined>)[
          m
        ];
        return (fn?.mock?.calls ?? []).map((call) =>
          Array.isArray(call[0]) ? (call[0] as string[]).join('?') : String(call[0])
        );
      })
    )
    .filter((sql) => /app_publish_request_holds/.test(sql) && /\b(UPDATE|DELETE)\b/i.test(sql));
}

describe('withdrawRequest', () => {
  it('holdWrites sees a hold cleared through a transaction (negative control)', async () => {
    runTransactionsOnWriteMock();
    const { clearHold } = await import('../publish-request-holds.service');
    (mockDbWrite.$executeRaw as ReturnType<typeof vi.fn>).mockResolvedValue(1);
    await (mockDbWrite.$transaction as (cb: (tx: unknown) => Promise<unknown>) => Promise<unknown>)(
      (tx) => clearHold(tx as never, { holdId: 7, actorUserId: 1, reason: 'check finished, clean' })
    ).catch(() => undefined);
    expect(holdWrites()).not.toEqual([]);
  });

  it('🔴 a developer withdrawing their request never lifts a moderator hold on the app', async () => {
    runTransactionsOnWriteMock();
    const { withdrawRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_x',
      slug: 'held-app',
      status: 'pending',
      submittedByUserId: 42,
    });
    mockDbWrite.appBlockPublishRequest.updateMany.mockResolvedValue({ count: 1 });
    await withdrawRequest({ publishRequestId: 'pubreq_x', userId: 42 });
    expect(mockDbWrite.appBlockPublishRequest.updateMany).toHaveBeenCalled();
    expect(holdWrites()).toEqual([]);
  });

  it('moves pending → withdrawn for the owner via a status-guarded updateMany', async () => {
    const { withdrawRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_x',
      status: 'pending',
      submittedByUserId: 42,
    });
    // Guarded write matched the still-pending row.
    mockDbWrite.appBlockPublishRequest.updateMany.mockResolvedValue({ count: 1 });
    await withdrawRequest({ publishRequestId: 'pubreq_x', userId: 42 });
    // S1 fix: the write is keyed on { id, status: 'pending' }, NOT id alone, so
    // a concurrent approve that flipped status can't be clobbered.
    expect(mockDbWrite.appBlockPublishRequest.updateMany).toHaveBeenCalledWith({
      where: { id: 'pubreq_x', status: 'pending' },
      data: { status: 'withdrawn' },
    });
    // The unconditional single-row update path must be gone.
    expect(mockDbWrite.appBlockPublishRequest.update).not.toHaveBeenCalled();
  });

  // A withdraw while a moderator's approve holds the app's claim would leave the approve
  // half-applied (it has written outside its transaction): refused, nothing written.
  it('🔴 refused while a moderator is approving the version, writing nothing', async () => {
    const { withdrawRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_x',
      status: 'pending',
      submittedByUserId: 42,
      slug: 'hello',
    });
    mockDbWrite.appBlockPublishRequest.updateMany.mockResolvedValue({ count: 1 });
    (mockDbWrite.$transaction as ReturnType<typeof vi.fn>).mockImplementation(
      async (cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          ...mockDbWrite,
          $queryRaw: async (strings: readonly string[]) =>
            strings.join('?').includes('app_publish_request_approve_claims') ? [{ n: 1 }] : [],
          $executeRaw: async () => 0,
        })
    );
    await expect(withdrawRequest({ publishRequestId: 'pubreq_x', userId: 42 })).rejects.toThrow(
      /a moderator is approving this version right now/
    );
    expect(mockDbWrite.appBlockPublishRequest.updateMany).not.toHaveBeenCalled();
  });

  it('is idempotent on already-withdrawn (no write at all)', async () => {
    const { withdrawRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_x',
      status: 'withdrawn',
      submittedByUserId: 42,
    });
    await withdrawRequest({ publishRequestId: 'pubreq_x', userId: 42 });
    expect(mockDbWrite.appBlockPublishRequest.updateMany).not.toHaveBeenCalled();
    expect(mockDbWrite.appBlockPublishRequest.update).not.toHaveBeenCalled();
  });

  it('🔴 Fix #1 (onsite): withdrawing a reset (pending onsite listing) closes it REMOVED + a DELIST event (owner canNOT republish)', async () => {
    const { withdrawRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_reset',
      status: 'pending',
      submittedByUserId: 42,
      slug: 'my-app',
    });
    mockDbWrite.appBlockPublishRequest.updateMany.mockResolvedValue({ count: 1 });
    // beforeEach's mockReset strips the tx impl — re-wire it to run the callback.
    mockDbWrite.$transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) =>
      cb(mockDbWrite)
    );
    // The reset target: an onsite listing for this slug is currently `pending`. A pending
    // onsite listing is ALWAYS a mod reset (deterministic — NO most-recent-event probe,
    // which an intervening report event could defeat), so the close writes `delist`.
    mockDbRead.appListing.findFirst.mockResolvedValue({ id: 'apl_1', slug: 'my-app' });
    mockDbWrite.appListing.updateMany.mockResolvedValue({ count: 1 });

    await withdrawRequest({ publishRequestId: 'pubreq_reset', userId: 42 });

    // The request is withdrawn AND the reset listing is closed to `removed`.
    expect(mockDbWrite.appListing.updateMany).toHaveBeenCalledWith({
      where: { id: 'apl_1', kind: 'onsite', status: 'pending' },
      data: { status: 'removed' },
    });
    // 🔴 A `delist` event (owner as actor) → republishOwnListing's guard FORBIDS the
    // owner; a mod must relist (which also un-suspends the block).
    const evtArg = mockDbWrite.appListingModerationEvent.create.mock.calls[0][0].data;
    expect(evtArg).toMatchObject({
      appListingId: 'apl_1',
      action: 'delist',
      actorUserId: 42,
      before: { status: 'pending' },
      after: { status: 'removed' },
    });
  });

  it('🔴 does NOT close a pending onsite listing whose review belongs to the LISTING queue', async () => {
    // The hazard the owner-republish asset-review route introduced. That route parks the
    // listing in `pending` with an `AppListingPublishRequest` and NO block request — so
    // the one-pending-per-slug index is free and the owner can submit an ordinary new app
    // VERSION. Withdrawing that version used to reach here, see `status: 'pending'`, and
    // delist a listing whose image review was sitting untouched in the other queue: the
    // owner goes from "waiting for review" to "removed by a moderator, ask a moderator to
    // relist" for withdrawing something else entirely.
    //
    // This is a DISCRIMINATOR, not a relaxation — the mod-reset case below has no listing
    // request and still closes, and nothing here decides whether an owner may self-restore.
    const { withdrawRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_version',
      status: 'pending',
      submittedByUserId: 42,
      slug: 'my-app',
    });
    mockDbWrite.appBlockPublishRequest.updateMany.mockResolvedValue({ count: 1 });
    mockDbWrite.$transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) =>
      cb(mockDbWrite)
    );
    mockDbRead.appListing.findFirst.mockResolvedValue({ id: 'apl_1', slug: 'my-app' });
    mockDbWrite.appListing.updateMany.mockResolvedValue({ count: 1 });
    // The distinguishing fact, and the ONLY thing that differs from the mod-reset case.
    mockDbRead.appListingPublishRequest.findFirst.mockResolvedValue({ id: 'alpr_open' });

    await withdrawRequest({ publishRequestId: 'pubreq_version', userId: 42 });

    // No listing STATUS write (a close). The withdraw's draft-activity touch (#12500), which
    // writes only `updatedAt`, is not a close.
    expect(
      mockDbWrite.appListing.updateMany.mock.calls.filter(
        (c: unknown[]) => (c[0] as { data?: { status?: unknown } })?.data?.status !== undefined
      )
    ).toEqual([]);
    expect(mockDbWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
    // The version withdraw itself still happened — only the listing close is refused.
    expect(mockDbWrite.appBlockPublishRequest.updateMany).toHaveBeenCalledWith({
      where: { id: 'pubreq_version', status: 'pending' },
      data: { status: 'withdrawn' },
    });
  });

  it('🔴 a CLOSED listing request on the row does NOT stop a mod-reset withdraw from delisting', async () => {
    // The other half of the discriminator's predicate, and the case a shipped survivor
    // exposed: `status: 'pending'`. A listing accumulates approved / rejected / withdrawn
    // request rows forever — one completed imagery-review cycle is the ordinary shape, not
    // an exotic one. A discriminator that only asked "is there ANY listing request on this
    // row" would read a stale row as ownership and silently stop honouring the moderator's
    // mandated re-review from then on, for every future withdraw on that app.
    const { withdrawRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_reset',
      status: 'pending',
      submittedByUserId: 42,
      slug: 'my-app',
    });
    mockDbWrite.appBlockPublishRequest.updateMany.mockResolvedValue({ count: 1 });
    mockDbWrite.$transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) =>
      cb(mockDbWrite)
    );
    mockDbRead.appListing.findFirst.mockResolvedValue({ id: 'apl_1', slug: 'my-app' });
    mockDbWrite.appListing.updateMany.mockResolvedValue({ count: 1 });
    // One fake `app_listing_publish_requests` row: a review that is OVER.
    const rows = [{ id: 'alpr_old', appListingId: 'apl_1', status: 'withdrawn' }];
    mockDbRead.appListingPublishRequest.findFirst.mockImplementation(
      async (args: { where?: Record<string, unknown> }) => {
        const w = args?.where ?? {};
        const hit = rows.find((r) =>
          Object.entries(w).every(([k, v]) => (r as Record<string, unknown>)[k] === v)
        );
        return hit ? { id: hit.id } : null;
      }
    );

    await withdrawRequest({ publishRequestId: 'pubreq_reset', userId: 42 });

    // No PENDING listing request owns the row → this block request IS the open review →
    // the mod reset still closes, exactly as before the discriminator existed.
    expect(mockDbWrite.appListing.updateMany).toHaveBeenCalledWith({
      where: { id: 'apl_1', kind: 'onsite', status: 'pending' },
      data: { status: 'removed' },
    });
    expect(mockDbWrite.appListingModerationEvent.create.mock.calls[0][0].data).toMatchObject({
      action: 'delist',
      actorUserId: 42,
    });
  });

  it('Fix #1 (onsite): a FIRST-TIME submission withdraw (no reset listing) does NOT close any listing', async () => {
    const { withdrawRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_first',
      status: 'pending',
      submittedByUserId: 42,
      slug: 'brand-new',
    });
    mockDbWrite.appBlockPublishRequest.updateMany.mockResolvedValue({ count: 1 });
    // No approved listing yet for a never-approved app → the reset probe finds nothing.
    mockDbRead.appListing.findFirst.mockResolvedValue(null);

    await withdrawRequest({ publishRequestId: 'pubreq_first', userId: 42 });

    // No listing STATUS write (a close). The withdraw's draft-activity touch (#12500), which
    // writes only `updatedAt`, is not a close.
    expect(
      mockDbWrite.appListing.updateMany.mock.calls.filter(
        (c: unknown[]) => (c[0] as { data?: { status?: unknown } })?.data?.status !== undefined
      )
    ).toEqual([]);
    expect(mockDbWrite.appListingModerationEvent.create).not.toHaveBeenCalled();
  });

  it('throws NOT_OWNED for a request owned by a different user', async () => {
    const { withdrawRequest, WithdrawRequestError } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_x',
      status: 'pending',
      submittedByUserId: 1,
    });
    await expect(
      withdrawRequest({ publishRequestId: 'pubreq_x', userId: 42 })
    ).rejects.toMatchObject({
      code: 'NOT_OWNED',
      message: expect.stringMatching(/can only withdraw your own/),
    });
    // No write is attempted on a not-owned row.
    expect(mockDbWrite.appBlockPublishRequest.updateMany).not.toHaveBeenCalled();
    // The thrown value is the typed class.
    await expect(
      withdrawRequest({ publishRequestId: 'pubreq_x', userId: 42 })
    ).rejects.toBeInstanceOf(WithdrawRequestError);
  });

  it('throws NOT_PENDING for already-approved', async () => {
    const { withdrawRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_x',
      status: 'approved',
      submittedByUserId: 42,
    });
    await expect(
      withdrawRequest({ publishRequestId: 'pubreq_x', userId: 42 })
    ).rejects.toMatchObject({
      code: 'NOT_PENDING',
      message: expect.stringMatching(/cannot withdraw a request in status approved/),
    });
    expect(mockDbWrite.appBlockPublishRequest.updateMany).not.toHaveBeenCalled();
  });

  it('throws NOT_PENDING for already-rejected', async () => {
    const { withdrawRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_x',
      status: 'rejected',
      submittedByUserId: 42,
    });
    await expect(
      withdrawRequest({ publishRequestId: 'pubreq_x', userId: 42 })
    ).rejects.toMatchObject({
      code: 'NOT_PENDING',
      message: expect.stringMatching(/cannot withdraw a request in status rejected/),
    });
  });

  it('throws NOT_FOUND when the request is not found', async () => {
    const { withdrawRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(null);
    await expect(
      withdrawRequest({ publishRequestId: 'pubreq_x', userId: 42 })
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: expect.stringMatching(/not found/) });
    expect(mockDbWrite.appBlockPublishRequest.updateMany).not.toHaveBeenCalled();
  });

  // S1 (TOCTOU) — findUnique classified `pending`, but the guarded updateMany
  // matched 0 rows because a concurrent approveRequest flipped status between
  // the read and the write. A re-read showing `approved` MUST surface as
  // NOT_PENDING (the row is NOT clobbered approved→withdrawn).
  it('S1: lost the race to a concurrent approve → updateMany count:0, primary re-read approved → NOT_PENDING', async () => {
    const { withdrawRequest } = await import('../publish-request.service');
    // Classify read (replica): still pending. Re-read (PRIMARY): approved.
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_x',
      status: 'pending',
      submittedByUserId: 42,
    });
    mockDbWrite.appBlockPublishRequest.findUnique.mockResolvedValue({ status: 'approved' });
    // Guarded write matched 0 rows (the row is no longer pending).
    mockDbWrite.appBlockPublishRequest.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      withdrawRequest({ publishRequestId: 'pubreq_x', userId: 42 })
    ).rejects.toMatchObject({
      code: 'NOT_PENDING',
      message: expect.stringMatching(/cannot withdraw a request in status approved/),
    });
    expect(mockDbWrite.appBlockPublishRequest.updateMany).toHaveBeenCalledWith({
      where: { id: 'pubreq_x', status: 'pending' },
      data: { status: 'withdrawn' },
    });
    // The race is resolved against the PRIMARY, not the (lag-prone) replica.
    expect(mockDbWrite.appBlockPublishRequest.findUnique).toHaveBeenCalledWith({
      where: { id: 'pubreq_x' },
      select: { status: true },
    });
  });

  // S1 idempotency under the race — if the row raced into `withdrawn` (a
  // concurrent withdraw won), count:0 + a re-read of `withdrawn` resolves as
  // idempotent SUCCESS, no throw.
  it('S1: lost the race to a concurrent withdraw → updateMany count:0, primary re-read withdrawn → idempotent success', async () => {
    const { withdrawRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_x',
      status: 'pending',
      submittedByUserId: 42,
    });
    mockDbWrite.appBlockPublishRequest.findUnique.mockResolvedValue({ status: 'withdrawn' });
    mockDbWrite.appBlockPublishRequest.updateMany.mockResolvedValue({ count: 0 });
    await expect(
      withdrawRequest({ publishRequestId: 'pubreq_x', userId: 42 })
    ).resolves.toBeUndefined();
  });

  // H-2 regression — withdraw does NOT delete the S3 bundle. Long-tail
  // storage growth; flip this test when a GC job lands.
  it('REGRESSION (H-2): does not touch S3 on withdraw', async () => {
    const { withdrawRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_x',
      status: 'pending',
      submittedByUserId: 42,
    });
    mockDbWrite.appBlockPublishRequest.updateMany.mockResolvedValue({ count: 1 });
    await withdrawRequest({ publishRequestId: 'pubreq_x', userId: 42 });
    expect(mockS3Send).not.toHaveBeenCalled();
  });
});

// ---- getMyPendingForSlug ---------------------------------------------------

describe('getMyPendingForSlug', () => {
  it('returns null when no pending request exists for the slug', async () => {
    const { getMyPendingForSlug } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue(null);
    const result = await getMyPendingForSlug({ slug: 'hello-world', userId: 42 });
    expect(result).toBeNull();
    expect(mockDbRead.appBlockPublishRequest.findFirst).toHaveBeenCalledWith({
      where: { slug: 'hello-world', status: 'pending', submittedByUserId: 42 },
      select: { id: true, version: true, submittedAt: true },
    });
  });

  it("returns the caller's own pending row when one exists", async () => {
    const { getMyPendingForSlug } = await import('../publish-request.service');
    const submittedAt = new Date('2026-05-29T13:48:00Z');
    mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue({
      id: 'pubreq_mine',
      version: '0.1.0',
      submittedAt,
    });
    const result = await getMyPendingForSlug({ slug: 'hello-world', userId: 42 });
    expect(result).toEqual({
      id: 'pubreq_mine',
      version: '0.1.0',
      submittedAt,
    });
  });

  it("does not surface another user's pending request (scoped via where clause)", async () => {
    // The where clause filters by submittedByUserId, so the test must
    // assert the query shape — mocking findFirst can't distinguish
    // "owned by 42" from "owned by 1" by itself. This test guards
    // against accidentally widening the scope.
    const { getMyPendingForSlug } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue(null);
    await getMyPendingForSlug({ slug: 'hello-world', userId: 42 });
    // mockDbRead surfaces are typed as bare vi.fn() with no signature, so
    // their .calls tuple is `[]`. Reach through `unknown` to inspect the
    // captured args.
    const calls = (
      mockDbRead.appBlockPublishRequest.findFirst as unknown as {
        mock: { calls: Array<[{ where: Record<string, unknown> }]> };
      }
    ).mock.calls;
    expect(calls[0]?.[0]?.where).toMatchObject({
      slug: 'hello-world',
      status: 'pending',
      submittedByUserId: 42,
    });
  });
});

// ---- listPendingRequests ---------------------------------------------------

describe('listPendingRequests', () => {
  function row(over: Record<string, unknown> = {}) {
    return {
      id: 'pubreq_1',
      appBlockId: null,
      submittedAt: new Date('2026-05-28T12:00:00Z'),
      bundleSizeBytes: 12345n,
      bundleSha256: 'abc',
      manifest: {},
      fileSummary: {},
      manifestDiffSummary: {},
      submittedBy: { id: 1, username: 'dev', deletedAt: null, image: null },
      ...over,
    };
  }

  it('returns oldest-first (FIFO) without cursor', async () => {
    const { listPendingRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([
      row({ id: 'pubreq_1', submittedAt: new Date('2026-05-28T11:00:00Z') }),
      row({ id: 'pubreq_2', submittedAt: new Date('2026-05-28T12:00:00Z') }),
    ]);
    const result = await listPendingRequests({});
    expect(result.items.map((r: { id: string }) => r.id)).toEqual(['pubreq_1', 'pubreq_2']);
    expect(result.nextCursor).toBeNull();
    // findMany should have been called with orderBy submittedAt asc.
    const arg = mockDbRead.appBlockPublishRequest.findMany.mock.calls[0][0];
    expect(arg.orderBy).toEqual({ submittedAt: 'asc' });
    // Pending, AND what the build gate lets moderators see (its own suite pins which rows).
    expect(arg.where).toEqual({ status: 'pending', ...MODERATOR_VISIBLE_PENDING_WHERE });
  });

  it("the 'unverified' view lists what the build gate keeps out of the queue", async () => {
    const { listPendingRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([]);
    await listPendingRequests({ view: 'unverified' });
    const arg = mockDbRead.appBlockPublishRequest.findMany.mock.calls[0][0];
    expect(arg.where).toEqual({ status: 'pending', ...MODERATOR_HIDDEN_PENDING_WHERE });
  });

  it('each row carries its build gate, from the stored preview columns', async () => {
    const { listPendingRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([
      row({ id: 'pubreq_live', deployState: 'preview-live', deployDetail: null }),
      row({ id: 'pubreq_none', deployState: null, deployDetail: null }),
      row({ id: 'pubreq_old', deployState: 'preview-failed', deployDetail: '{}' }),
    ]);
    const result = await listPendingRequests({});
    expect(result.items.map((r: { id: string; buildGate: string }) => [r.id, r.buildGate])).toEqual(
      [
        ['pubreq_live', 'verified'],
        ['pubreq_none', 'awaiting-build'],
        ['pubreq_old', 'needs-attention'],
      ]
    );
  });

  it('paginates using cursor', async () => {
    const { listPendingRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([row({ id: 'pubreq_3' })]);
    await listPendingRequests({ cursor: 'pubreq_2', limit: 1 });
    const arg = mockDbRead.appBlockPublishRequest.findMany.mock.calls[0][0];
    expect(arg.cursor).toEqual({ id: 'pubreq_2' });
    expect(arg.skip).toBe(1);
    expect(arg.take).toBe(2); // limit + 1
  });

  it('signals more pages when result is exactly limit+1', async () => {
    const { listPendingRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([
      row({ id: 'pubreq_1' }),
      row({ id: 'pubreq_2' }),
      row({ id: 'pubreq_3' }), // third row is the "has next" indicator
    ]);
    const result = await listPendingRequests({ limit: 2 });
    expect(result.items.map((r: { id: string }) => r.id)).toEqual(['pubreq_1', 'pubreq_2']);
    expect(result.nextCursor).toBe('pubreq_2');
  });

  it('converts BigInt bundleSizeBytes → string for JSON serialisation', async () => {
    const { listPendingRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([
      row({ bundleSizeBytes: 1234567890n }),
    ]);
    const result = await listPendingRequests({});
    expect(result.items[0].bundleSizeBytes).toBe('1234567890');
    expect(typeof result.items[0].bundleSizeBytes).toBe('string');
  });

  it('caps limit to 100 even when caller asks for more', async () => {
    const { listPendingRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([]);
    await listPendingRequests({ limit: 1000 });
    const arg = mockDbRead.appBlockPublishRequest.findMany.mock.calls[0][0];
    expect(arg.take).toBe(101); // 100 cap + 1
  });
});

// ---- listApprovedRequests --------------------------------------------------

describe('listApprovedRequests — build signals on failed rows', () => {
  it('attaches the latest attempt’s step + class to a FAILED row only, never the excerpt', async () => {
    const { listApprovedRequests } = await import('../publish-request.service');
    const updated = new Date('2026-10-08T19:00:00Z');
    const base = {
      appBlockId: 'apb_1',
      slug: 'hello',
      version: '0.1.0',
      submittedAt: new Date('2026-05-27T10:00:00Z'),
      reviewedAt: new Date('2026-05-28T12:00:00Z'),
      approvalNotes: null,
      bundleSizeBytes: 1n,
      bundleSha256: 'abc',
      manifest: {},
      fileSummary: {},
      manifestDiffSummary: {},
      submittedBy: { id: 1, username: 'dev', deletedAt: null, image: null },
      reviewedBy: { id: 999, username: 'mod', deletedAt: null, image: null },
      deployUpdatedAt: updated,
    };
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([
      { ...base, id: 'pubreq_failed', deployState: 'failed' },
      { ...base, id: 'pubreq_live', deployState: 'live' },
    ]);
    mockDbRead.appBlockBuildAttempt.findMany.mockResolvedValueOnce([
      {
        publishRequestId: 'pubreq_failed',
        failedStep: 'scan',
        failureClass: 'unknown',
        createdAt: new Date(updated.getTime() + 5),
      },
    ]);
    const result = await listApprovedRequests({});
    expect(
      result.items.map((r: { id: string; buildSignals: unknown }) => [r.id, r.buildSignals])
    ).toEqual([
      ['pubreq_failed', { failedStep: 'scan', failureClass: 'unknown' }],
      ['pubreq_live', null],
    ]);
    expect(
      mockDbRead.appBlockBuildAttempt.findMany.mock.calls.at(-1)?.[0].where.publishRequestId
    ).toEqual({ in: ['pubreq_failed'] });
    for (const item of result.items) expect(item).not.toHaveProperty('deployDetail');
  });
});

describe('listApprovedRequests', () => {
  function row(over: Record<string, unknown> = {}) {
    return {
      id: 'pubreq_1',
      appBlockId: 'apb_1',
      slug: 'hello',
      version: '0.1.0',
      submittedAt: new Date('2026-05-27T10:00:00Z'),
      reviewedAt: new Date('2026-05-28T12:00:00Z'),
      approvalNotes: 'lgtm',
      bundleSizeBytes: 12345n,
      bundleSha256: 'abc',
      manifest: {},
      fileSummary: {},
      manifestDiffSummary: {},
      submittedBy: { id: 1, username: 'dev', deletedAt: null, image: null },
      reviewedBy: { id: 999, username: 'mod', deletedAt: null, image: null },
      ...over,
    };
  }

  it('returns empty list with nextCursor=null when there are no approved requests', async () => {
    const { listApprovedRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([]);
    const result = await listApprovedRequests({});
    expect(result.items).toEqual([]);
    expect(result.nextCursor).toBeNull();
  });

  it('filters by status=approved and orders by reviewedAt desc', async () => {
    const { listApprovedRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([
      row({ id: 'pubreq_a', reviewedAt: new Date('2026-05-28T15:00:00Z') }),
      row({ id: 'pubreq_b', reviewedAt: new Date('2026-05-28T10:00:00Z') }),
    ]);
    const result = await listApprovedRequests({});
    expect(result.items.map((r: { id: string }) => r.id)).toEqual(['pubreq_a', 'pubreq_b']);
    const arg = mockDbRead.appBlockPublishRequest.findMany.mock.calls[0][0];
    expect(arg.orderBy).toEqual({ reviewedAt: 'desc' });
    expect(arg.where).toEqual({ status: 'approved' });
  });

  it('surfaces approvalNotes + reviewedBy on each item', async () => {
    const { listApprovedRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([
      row({
        approvalNotes: 'reviewed the iframe sandbox flags, looks good',
        reviewedBy: { id: 999, username: 'modzilla', deletedAt: null, image: null },
      }),
    ]);
    const result = await listApprovedRequests({});
    expect(result.items[0].approvalNotes).toBe('reviewed the iframe sandbox flags, looks good');
    expect(result.items[0].reviewedBy).toEqual({
      id: 999,
      username: 'modzilla',
      deletedAt: null,
      image: null,
    });
  });

  it('🔴 does NOT select deployDetail — moderators get the structured state, never the excerpt', async () => {
    const { listApprovedRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([]);
    await listApprovedRequests({});
    const select = mockDbRead.appBlockPublishRequest.findMany.mock.calls[0][0].select;
    expect(select.deployDetail).toBeUndefined();
    // Positive control: the lifecycle fields the Approved tab DOES render are still selected,
    // so the assertion above is about deployDetail rather than an empty select.
    expect(select.deployState).toBe(true);
    expect(select.deployUpdatedAt).toBe(true);
  });

  it('paginates with cursor — uses cursor + skip:1 + take=limit+1', async () => {
    const { listApprovedRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([row({ id: 'pubreq_z' })]);
    await listApprovedRequests({ cursor: 'pubreq_y', limit: 1 });
    const arg = mockDbRead.appBlockPublishRequest.findMany.mock.calls[0][0];
    expect(arg.cursor).toEqual({ id: 'pubreq_y' });
    expect(arg.skip).toBe(1);
    expect(arg.take).toBe(2);
  });

  it('signals more pages when result is exactly limit+1', async () => {
    const { listApprovedRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([
      row({ id: 'pubreq_1' }),
      row({ id: 'pubreq_2' }),
      row({ id: 'pubreq_3' }), // limit+1 — the trailing "has next" indicator
    ]);
    const result = await listApprovedRequests({ limit: 2 });
    expect(result.items.map((r: { id: string }) => r.id)).toEqual(['pubreq_1', 'pubreq_2']);
    expect(result.nextCursor).toBe('pubreq_2');
  });

  it('attaches reviewRepoUrl per row so the read-only modal can link to Forgejo', async () => {
    const { listApprovedRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([row({ slug: 'hello-world' })]);
    const result = await listApprovedRequests({});
    expect(result.items[0].reviewRepoUrl).toBe(
      'https://forgejo.example/civitai-apps-review/hello-world'
    );
  });
});

// ---- listRejectedRequests --------------------------------------------------

describe('listRejectedRequests', () => {
  function row(over: Record<string, unknown> = {}) {
    return {
      id: 'pubreq_1',
      appBlockId: null,
      slug: 'spammy',
      version: '0.1.0',
      submittedAt: new Date('2026-05-27T10:00:00Z'),
      reviewedAt: new Date('2026-05-28T12:00:00Z'),
      rejectionReason: 'manifest contentRating mismatch — please file as adult content',
      bundleSizeBytes: 12345n,
      bundleSha256: 'abc',
      manifest: {},
      fileSummary: {},
      manifestDiffSummary: {},
      submittedBy: { id: 1, username: 'dev', deletedAt: null, image: null },
      reviewedBy: { id: 999, username: 'mod', deletedAt: null, image: null },
      ...over,
    };
  }

  it('returns empty list with nextCursor=null when there are no rejected requests', async () => {
    const { listRejectedRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([]);
    const result = await listRejectedRequests({});
    expect(result.items).toEqual([]);
    expect(result.nextCursor).toBeNull();
  });

  it('filters by status=rejected and orders by reviewedAt desc', async () => {
    const { listRejectedRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([
      row({ id: 'pubreq_a', reviewedAt: new Date('2026-05-28T15:00:00Z') }),
      row({ id: 'pubreq_b', reviewedAt: new Date('2026-05-28T10:00:00Z') }),
    ]);
    const result = await listRejectedRequests({});
    expect(result.items.map((r: { id: string }) => r.id)).toEqual(['pubreq_a', 'pubreq_b']);
    const arg = mockDbRead.appBlockPublishRequest.findMany.mock.calls[0][0];
    expect(arg.orderBy).toEqual({ reviewedAt: 'desc' });
    expect(arg.where).toEqual({ status: 'rejected' });
  });

  it('surfaces rejectionReason + reviewedBy on each item', async () => {
    const { listRejectedRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([
      row({
        rejectionReason: 'iframe.src origin must match the OauthClient allowedOrigin',
        reviewedBy: { id: 999, username: 'modzilla', deletedAt: null, image: null },
      }),
    ]);
    const result = await listRejectedRequests({});
    expect(result.items[0].rejectionReason).toBe(
      'iframe.src origin must match the OauthClient allowedOrigin'
    );
    expect(result.items[0].reviewedBy).toEqual({
      id: 999,
      username: 'modzilla',
      deletedAt: null,
      image: null,
    });
  });

  it('paginates with cursor — uses cursor + skip:1 + take=limit+1', async () => {
    const { listRejectedRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([row({ id: 'pubreq_z' })]);
    await listRejectedRequests({ cursor: 'pubreq_y', limit: 1 });
    const arg = mockDbRead.appBlockPublishRequest.findMany.mock.calls[0][0];
    expect(arg.cursor).toEqual({ id: 'pubreq_y' });
    expect(arg.skip).toBe(1);
    expect(arg.take).toBe(2);
  });

  it('signals more pages when result is exactly limit+1', async () => {
    const { listRejectedRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([
      row({ id: 'pubreq_1' }),
      row({ id: 'pubreq_2' }),
      row({ id: 'pubreq_3' }), // trailing has-next indicator
    ]);
    const result = await listRejectedRequests({ limit: 2 });
    expect(result.items.map((r: { id: string }) => r.id)).toEqual(['pubreq_1', 'pubreq_2']);
    expect(result.nextCursor).toBe('pubreq_2');
  });

  it('attaches reviewRepoUrl per row so the read-only modal can link to Forgejo', async () => {
    const { listRejectedRequests } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findMany.mockResolvedValue([row({ slug: 'spammy' })]);
    const result = await listRejectedRequests({});
    expect(result.items[0].reviewRepoUrl).toBe(
      'https://forgejo.example/civitai-apps-review/spammy'
    );
  });
});

// ---- approveRequest --------------------------------------------------------

const claimReleases = () =>
  mockDbWrite.$executeRaw.mock.calls.filter(
    (c: unknown[]) =>
      Array.isArray(c[0]) &&
      (c[0] as string[]).join('?').includes('DELETE FROM app_publish_request_approve_claims')
  ).length;

describe('approveRequest', () => {
  function pendingRequest(over: Record<string, unknown> = {}) {
    return {
      id: 'pubreq_1',
      status: 'pending',
      slug: 'hello',
      version: '0.1.0',
      manifest: manifest(),
      bundleKey: 'bundles/sha.zip',
      submittedByUserId: 42,
      appBlockId: null,
      // The build gate: its review build passed (approveRequest refuses otherwise).
      ...VERIFIED_REVIEW_BUILD,
      ...over,
    };
  }

  beforeEach(() => {
    // Defaults for the bundle the approver fetches from S3.
    mockBundleBuffer.current = null; // tests set this
    mockForgejo.createRepoFromTemplate.mockResolvedValue({
      id: 1,
      name: 'hello',
      full_name: 'civitai-apps/hello',
      html_url: 'https://forgejo.example/civitai-apps/hello',
      clone_url: 'https://forgejo.example/civitai-apps/hello.git',
      ssh_url: 'git@forgejo.example:civitai-apps/hello.git',
      default_branch: 'main',
    });
    mockForgejo.ensurePushWebhook.mockResolvedValue(undefined);
    mockForgejo.commitFiles.mockResolvedValue({ sha: 'commit_sha_abc' });
  });

  it.each(['my--app', 'a---b'])(
    'refuses a first version of %s before creating the OAuth client, repo or app block',
    async (slug) => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest({ slug }));
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle();

      await expect(
        approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
      ).rejects.toThrow(
        `Cannot approve: blockId "${slug}" must not contain consecutive hyphens ("--"): app storage treats a run of hyphens as a single separator, so it could share storage with another app. Use single hyphens.`
      );
      expect(mockDbWrite.oauthClient.create).not.toHaveBeenCalled();
      expect(mockForgejo.createRepoFromTemplate).not.toHaveBeenCalled();
      expect(mockDbWrite.appBlock.create).not.toHaveBeenCalled();
    }
  );

  it('refuses a first version with a reserved blockId before creating the OAuth client, repo or app block', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
      pendingRequest({ slug: 'review-0123456789abcdef' })
    );
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);
    mockBundleBuffer.current = await makeValidBundle();

    await expect(
      approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
    ).rejects.toThrow(
      'Cannot approve: blockId "review-0123456789abcdef" is reserved: ids starting with "review-"'
    );
    expect(mockDbWrite.oauthClient.create).not.toHaveBeenCalled();
    expect(mockForgejo.createRepoFromTemplate).not.toHaveBeenCalled();
    expect(mockDbWrite.appBlock.create).not.toHaveBeenCalled();
  });

  describe('the approved artifact digest (flag app-blocks-artifact-digest)', () => {
    // Slice 1 never writes the write-once, later-binding `approved_artifact_digest`: approve does
    // not carry the digest the moderator saw yet. The non-binding shadow is the frozen reviewed
    // digest (artifact-digest.service), so approve writes no digest statement at all.
    const digestStatements = () =>
      (mockDbWrite.$queryRaw.mock.calls as unknown as [TemplateStringsArray, ...unknown[]][])
        .filter(([sql]) => Array.isArray(sql) && sql.join('?').includes('_artifact_'))
        .map(([sql]) => sql.join('?'));
    const approve = async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle();
      return approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });
    };
    afterEach(() => {
      artifactDigestFlag.on = false;
    });

    it('flag on: approve leaves approved_artifact_digest unwritten and still builds', async () => {
      artifactDigestFlag.on = true;
      mockDbWrite.$queryRaw.mockClear();
      await expect(approve()).resolves.toMatchObject({ isFirstVersion: true });
      expect(digestStatements()).toEqual([]);
      expect(mockTriggerBuild).toHaveBeenCalled();
    });

    it('flag off: approve writes no digest', async () => {
      mockDbWrite.$queryRaw.mockClear();
      await expect(approve()).resolves.toMatchObject({ isFirstVersion: true });
      expect(digestStatements()).toEqual([]);
    });
  });

  it.each(['my-app', 'ab-c-d', 'plainapp'])('approves a first version of %s', async (slug) => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest({ slug }));
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);
    mockBundleBuffer.current = await makeValidBundle();

    await expect(
      approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
    ).resolves.toMatchObject({ isFirstVersion: true });
    expect(mockDbWrite.appBlock.create).toHaveBeenCalledOnce();
  });

  it('sends the build callback to the internal base URL and keeps the push webhook on the public one', async () => {
    vi.stubEnv('APP_BLOCKS_BUILD_CALLBACK_BASE_URL', 'http://web.internal.example:3000');
    try {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle();

      await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      expect(mockForgejo.ensurePushWebhook).toHaveBeenCalledWith(
        expect.objectContaining({
          callbackUrl: 'https://example.test/api/internal/blocks/git-push',
        })
      );
      expect(mockTriggerBuild).toHaveBeenCalledWith(
        expect.objectContaining({
          callbackUrl: 'http://web.internal.example:3000/api/internal/blocks/build-callback',
        })
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // approveRequest resets the request's deploy state (clearing its detail) before it tears the
  // preview down, so the teardown must use the detail read before that write: the preview's sha
  // and serving mode. The DB fake below clears the detail once the 'building' write lands, as the
  // real row does.
  it('approving a request with a shared-server preview unpublishes THAT preview', async () => {
    const { approveRequest } = await import('../publish-request.service');
    const PREVIEW_SHA = 'b'.repeat(40);
    let reset = false;
    mockDbWrite.appBlockPublishRequest.updateMany.mockImplementation((async (a: {
      data?: { deployState?: string };
    }) => {
      if (a?.data?.deployState === 'building') reset = true;
      return { count: 1 };
    }) as never);
    mockDbRead.appBlockPublishRequest.findUnique.mockImplementation((async () =>
      pendingRequest(
        reset
          ? { deployState: 'building', deployDetail: null }
          : {
              deployState: 'preview-live',
              deployDetail: JSON.stringify({ sha: PREVIEW_SHA, sharedServer: true }),
            }
      )) as never);
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);
    mockBundleBuffer.current = await makeValidBundle();
    mockDeleteReviewResources.mockClear();

    await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });
    await vi.waitFor(() => expect(mockDeleteReviewResources).toHaveBeenCalled(), {
      timeout: 15_000,
    });
    expect(reset).toBe(true);
    expect(mockDeleteReviewResources).toHaveBeenCalledWith({
      slug: 'hello',
      sha: PREVIEW_SHA,
      publishRequestId: 'pubreq_1',
      sharedServer: true,
    });
  });

  it('approves a new version of an EXISTING app whose blockId contains consecutive hyphens', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
      pendingRequest({ slug: 'old--name' })
    );
    mockDbRead.appBlock.findFirst.mockResolvedValue({
      id: 'apb_legacy',
      appId: 'oc_legacy',
      repoUrl: 'https://forgejo.example/civitai-apps/old--name',
      app: { allowedScopes: 33554431n, allowedOrigins: ['https://old--name.civit.ai'] },
    });
    mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0' });

    await expect(
      approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
    ).resolves.toMatchObject({ isFirstVersion: false, appBlockId: 'apb_legacy' });
  });

  it('🔴 a hold placed after the claim expired leaves the held version unbuilt and unannounced', async () => {
    const { approveRequest } = await import('../publish-request.service');
    const finalise = await finaliseMock();
    const notify = vi.mocked(
      (await import('~/server/services/blocks/app-block-notify')).notifyAppBlockSubmitter
    );
    const takeDown = vi.mocked(
      (await import('~/server/services/blocks/live-unpublish.service')).takeDownLiveApp
    );
    takeDown.mockClear();
    const bust = vi.mocked(
      (await import('~/server/services/blocks/app-listing.service')).bustAppListingCatalogCache
    );
    bust.mockClear();
    finalise.mockClear();
    notify.mockClear();
    mockTriggerBuild.mockClear();
    finalise.mockImplementationOnce(async () => ({
      lateHoldIds: [7],
      revokedTokens: { clientId: 'appblk-hello', userIds: [5] },
    }));
    mockRevokeOrchestratorTokens.mockClear();
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);
    mockBundleBuffer.current = await makeValidBundle();

    const result = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

    expect(finalise).toHaveBeenCalledTimes(1);
    expect(notify).not.toHaveBeenCalled();
    expect(mockTriggerBuild).not.toHaveBeenCalled();
    expect(result.lateHoldIds).toEqual([7]);
    // The previous version stops serving on the subdomain too.
    expect(takeDown).toHaveBeenCalledWith('hello', { awaitMs: 20_000 });
    // The put-back listing is not served from a stale catalog cache.
    expect(bust).toHaveBeenCalled();
    // The tokens the late hold revoked are dropped from the orchestrator's auth cache too.
    expect(mockRevokeOrchestratorTokens).toHaveBeenCalledWith({ userId: 5 });
    // ...before the takedown wait, not after it.
    expect(mockRevokeOrchestratorTokens.mock.invocationCallOrder[0]).toBeLessThan(
      takeDown.mock.invocationCallOrder[0]
    );
  });

  it('a late hold whose takedown is unconfirmed hands the moderator the note', async () => {
    const { approveRequest } = await import('../publish-request.service');
    const finalise = await finaliseMock();
    const takeDown = vi.mocked(
      (await import('~/server/services/blocks/live-unpublish.service')).takeDownLiveApp
    );
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);
    mockBundleBuffer.current = await makeValidBundle();

    finalise.mockImplementationOnce(async () => ({ lateHoldIds: [7], revokedTokens: null }));
    takeDown.mockResolvedValueOnce({ liveNote: 'hello may still be served on its subdomain: x' });
    const noted = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });
    expect(noted.liveNote).toBe('hello may still be served on its subdomain: x');

    finalise.mockImplementationOnce(async () => ({ lateHoldIds: [7], revokedTokens: null }));
    takeDown.mockRejectedValueOnce(new Error('boom'));
    const thrown = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });
    expect(thrown.liveNote).toBe(
      'hello may still be served on its subdomain: its live takedown could not be started'
    );
  });

  it('first-version happy path wires the 4 external systems in order', async () => {
    const { approveRequest } = await import('../publish-request.service');
    const finalise = await finaliseMock();
    finalise.mockClear();
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);
    mockBundleBuffer.current = await makeValidBundle();

    const result = await approveRequest({
      publishRequestId: 'pubreq_1',
      reviewerUserId: 999,
      approvalNotes: 'lgtm',
    });

    expect(result.isFirstVersion).toBe(true);
    expect(result.forgejoCommitSha).toBe('commit_sha_abc');

    // 🔴 The approved flip goes through the final hold check, never around it.
    expect(finalise).toHaveBeenCalledTimes(1);
    expect(finalise).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        publishRequestId: 'pubreq_1',
        reviewerUserId: 999,
        forgejoCommitSha: 'commit_sha_abc',
        holdDecision: expect.objectContaining({ slug: 'hello' }),
      })
    );

    // Order of operations checks
    expect(mockDbWrite.oauthClient.create).toHaveBeenCalledOnce();
    expect(mockForgejo.createRepoFromTemplate).toHaveBeenCalledOnce();
    expect(mockForgejo.ensurePushWebhook).toHaveBeenCalledOnce();
    expect(mockDbWrite.appBlock.create).toHaveBeenCalledOnce();
    expect(mockForgejo.commitFiles).toHaveBeenCalledOnce();
    expect(decisionWrites('approved')).toHaveLength(1);

    // no-trust-on-push: the FIRST DEPLOY is unaffected, but the build is now
    // triggered by approveRequest itself (the git-push webhook no longer
    // triggers builds). The committed sha is stamped onto current_version_sha
    // (the webhook's approval marker) and the Tekton build is kicked.
    // F-E E5: step-6 also persists the validated screenshot set. This bundle
    // has no `screenshots/` dir, so the gallery is the empty array (a re-approve
    // that removed screenshots would clear the column the same way).
    expect(mockDbWrite.appBlock.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { currentVersionSha: 'commit_sha_abc', screenshots: [] } })
    );
    expect(mockTriggerBuild).toHaveBeenCalledTimes(1);
    expect(mockTriggerBuild).toHaveBeenCalledWith(
      expect.objectContaining({ slug: 'hello', sha: 'commit_sha_abc' })
    );
    // The approve commit is on the push ledger as a platform push, so the next request's pusher
    // check starts its window here.
    const ledgerRows = mockDbWrite.$executeRaw.mock.calls.filter(([strings]) =>
      String((strings as TemplateStringsArray).join('?')).includes('app_block_pushes')
    );
    expect(ledgerRows.map(([, ...values]) => values)).toEqual([
      ['hello', null, 'commit_sha_abc', null],
    ]);
    // Any stray pending review request the webhook may have parked for the slug
    // while racing this approve is superseded (withdrawn).
    expect(mockDbWrite.appBlockPublishRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ slug: 'hello', status: 'pending' }),
        data: { status: 'withdrawn' },
      })
    );

    // The run the trigger started is recorded (the stale-run guard's key) BEFORE the
    // 'building' write, under the run name the trigger returned.
    expect(mockDbWrite.appBlockBuildAttempt.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        publishRequestId: 'pubreq_1',
        slug: 'hello',
        sha: 'commit_sha_abc',
        runId: 'pipelinerun-mock',
        mode: 'build',
        status: 'triggered',
      }),
      select: { id: true },
    });
    const buildingWrite = mockDbWrite.appBlockPublishRequest.updateMany.mock.calls.findIndex(
      (c: unknown[]) =>
        (c[0] as { data?: { deployState?: string } }).data?.deployState === 'building'
    );
    expect(mockDbWrite.appBlockBuildAttempt.create.mock.invocationCallOrder[0]).toBeLessThan(
      mockDbWrite.appBlockPublishRequest.updateMany.mock.invocationCallOrder[buildingWrite]
    );

    // Phase 2: after triggerBuild succeeds, the approved request is marked
    // 'building' so the developer sees the lifecycle on /apps/my-submissions.
    expect(mockDbWrite.appBlockPublishRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { slug: 'hello', forgejoCommitSha: 'commit_sha_abc', status: 'approved' },
        data: expect.objectContaining({ deployState: 'building' }),
      })
    );

    // OauthClient gets the slug-scoped allowedOrigins + a deterministic id
    // (post C-2 fix). The deterministic id is what makes retries idempotent.
    const ocArg = mockDbWrite.oauthClient.create.mock.calls[0][0].data;
    expect(ocArg.id).toBe('appblk-hello');
    expect(ocArg.allowedOrigins).toEqual(['https://hello.civit.ai']);
    expect(ocArg.userId).toBe(42);
    expect(ocArg.isConfidential).toBe(false);

    // A1 fix: app-block client is structurally non-interactive. grants:[]
    // removes the Prisma default ["authorization_code","refresh_token"] so it
    // can never drive the OAuth code/device flow that mints account tokens.
    // allowedScopes is the manifest-derived ceiling — for the default
    // zero-scope manifest that's 0, NOT TokenScope.Full (33554431).
    expect(ocArg.grants).toEqual([]);
    expect(ocArg.allowedScopes).toBe(0n);

    // commitFiles received the bundle contents with replaceAllFiles=true.
    const commitArg = mockForgejo.commitFiles.mock.calls[0][0];
    expect(commitArg.slug).toBe('hello');
    expect(commitArg.replaceAllFiles).toBe(true);
    // A8/BUILD-1 Phase 2: the platform-owned Dockerfile (and nginx.conf) are
    // NOT committed to the canonical build-source repo — the pipeline injects
    // its own recipe + ignores tenant copies. makeValidBundle ships a
    // Dockerfile; it is dropped from the commit.
    expect(commitArg.files.map((f: { path: string }) => f.path).sort()).toEqual([
      'block.manifest.json',
      'index.html',
    ]);

    // iframe.src is platform-owned: the committed block.manifest.json carries
    // the canonical per-app subdomain root (the default test manifest ships
    // `https://hello.civit.ai` with no trailing slash → normalized to `.../`),
    // so civitai-apps/<slug> stays byte-consistent with app_blocks.manifest and
    // the git-push webhook re-validates the canonical value.
    const committedManifest = JSON.parse(
      commitArg.files
        .find((f: { path: string }) => f.path === 'block.manifest.json')
        .content.toString('utf8')
    );
    expect(committedManifest.iframe.src).toBe('https://hello.civit.ai/');
    // ...and the app_blocks row stores the same canonical value.
    const abArg = mockDbWrite.appBlock.create.mock.calls[0][0].data;
    expect((abArg.manifest as any).iframe.src).toBe('https://hello.civit.ai/');
  });

  it('🔴 refuses to approve while the app owner has not accepted the App Developer Terms; nothing ships', async () => {
    const terms = await import('~/server/services/blocks/app-developer-terms.service');
    vi.mocked(terms.hasAcceptedAppDeveloperTerms).mockImplementation(
      async (userId) => userId !== 7
    );
    try {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
      mockDbRead.appBlock.findFirst.mockResolvedValue({
        id: 'apb_existing',
        appId: 'oc_existing',
        repoUrl: 'https://forgejo.example/civitai-apps/hello',
        app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'], userId: 7 },
      });
      await expect(
        approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
      ).rejects.toThrow("The app's owner has not accepted the current App Developer Terms yet.");
      expect(mockForgejo.commitFiles).not.toHaveBeenCalled();
      expect(mockDbWrite.appBlock.update).not.toHaveBeenCalled();
      expect(mockDbWrite.oauthClient.update).not.toHaveBeenCalled();
    } finally {
      vi.mocked(terms.hasAcceptedAppDeveloperTerms).mockImplementation(async () => true);
    }
  });

  it("approve checks the listing's canonical owner, not the block's, when the two differ", async () => {
    const terms = await import('~/server/services/blocks/app-developer-terms.service');
    vi.mocked(terms.hasAcceptedAppDeveloperTerms).mockImplementation(
      async (userId) => userId !== 8
    );
    mockDbRead.appListing.findUnique.mockImplementation(async (args: { where: unknown }) =>
      JSON.stringify(args.where) === JSON.stringify({ appBlockId: 'apb_existing' })
        ? { kind: 'offsite', userId: 8 }
        : null
    );
    try {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
      mockDbRead.appBlock.findFirst.mockResolvedValue({
        id: 'apb_existing',
        appId: 'oc_existing',
        repoUrl: 'https://forgejo.example/civitai-apps/hello',
        app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'], userId: 7 },
      });
      await expect(
        approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
      ).rejects.toThrow("The app's owner has not accepted the current App Developer Terms yet.");
      expect(mockForgejo.commitFiles).not.toHaveBeenCalled();
    } finally {
      vi.mocked(terms.hasAcceptedAppDeveloperTerms).mockImplementation(async () => true);
    }
  });

  it('a first version, with no app yet, checks the submitter; nothing ships', async () => {
    const terms = await import('~/server/services/blocks/app-developer-terms.service');
    vi.mocked(terms.hasAcceptedAppDeveloperTerms)
      .mockClear()
      .mockImplementation(async (userId) => userId !== 42);
    try {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
      await expect(
        approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
      ).rejects.toThrow("The app's owner has not accepted the current App Developer Terms yet.");
      expect(terms.hasAcceptedAppDeveloperTerms).toHaveBeenCalledWith(42);
      expect(mockForgejo.commitFiles).not.toHaveBeenCalled();
      expect(mockDbWrite.appBlock.create).not.toHaveBeenCalled();
    } finally {
      vi.mocked(terms.hasAcceptedAppDeveloperTerms).mockImplementation(async () => true);
    }
  });

  it('🔴 W13 onsite reset re-approve (SUBSEQUENT-version): restores the listing AND UN-SUSPENDS the block', async () => {
    // The real reset scenario: the block ALREADY exists (isFirstVersion=false), so the
    // approve takes the subsequent-version `appBlock.update` branch — which refreshes
    // manifest/version but does NOT set status. `resetOnsiteListingToPending` left the
    // block `suspended`, so the re-approve must un-suspend it explicitly, else the app
    // is store-visible (listing approved) but dead (block suspended, run page 404s).
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue({
      id: 'apb_existing',
      appId: 'oc_existing',
      repoUrl: 'https://forgejo.example/civitai-apps/hello',
      app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'] },
    });
    mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0' });
    // The reset listing flip matches one row (listing WAS pending) → reset re-approve.
    mockDbWrite.appListing.updateMany.mockResolvedValue({ count: 1 });

    const result = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });
    expect(result.isFirstVersion).toBe(false);

    // (a) listing restored pending → approved (guarded to `pending`; status-only).
    expect(mockDbWrite.appListing.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          appBlockId: 'apb_existing',
          kind: 'onsite',
          status: 'pending',
        }),
        data: { status: 'approved' },
      })
    );
    // 🔴 (b) block un-suspended suspended → approved (guarded to `suspended`) — the fix
    // for the "store-visible but dead" bug. Gated on the listing flip having matched.
    expect(mockDbWrite.appBlock.updateMany).toHaveBeenCalledWith({
      where: { id: 'apb_existing', status: 'suspended' },
      data: { status: 'approved' },
    });
  });

  it('🔴 Item 1 audit fix: reset re-approve SKIPS the store-visibility restore when the reset listing has scan-dirty media (deploy still continues)', async () => {
    // A reset (`pending`) onsite listing was directly asset-editable, so its owner could
    // attach a still-scanning / Blocked image. The re-approve must NOT flip it back to
    // `approved` (store-visible) while its media is scan-dirty. This is a log-and-continue
    // path: the app CODE still deploys — only the store-listing restore is skipped, leaving
    // the listing `pending` (re-review).
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue({
      id: 'apb_existing',
      appId: 'oc_existing',
      repoUrl: 'https://forgejo.example/civitai-apps/hello',
      app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'] },
    });
    mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0' });
    // The reset listing exists + is pending (found by id), but its icon is still
    // scanning (the shared wrapper re-reads icon/cover by id, then the scan gate).
    // icon + cover set: the publish floor every go-live checks up front.
    mockDbWrite.appListing.findFirst.mockResolvedValue({ id: 'apl_reset', iconId: 1, coverId: 2 });
    mockDbWrite.appListing.findUnique.mockResolvedValue({ iconId: 1, coverId: 2 });
    mockDbWrite.image.findMany.mockImplementation(
      async (args: { where?: { id?: { in?: number[] } } }) =>
        (args?.where?.id?.in ?? []).map((id) => ({
          id,
          ingestion: id === 1 ? 'Pending' : 'Scanned',
        }))
    );
    mockDbWrite.appListing.updateMany.mockResolvedValue({ count: 1 });

    // The deploy still completes (the restore is best-effort / log-and-continue).
    const result = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });
    expect(result.isFirstVersion).toBe(false);

    // 🔴 The store-visibility restore (pending → approved) was NOT performed — the
    // scan gate threw before the flip and the catch swallowed it.
    const restoreFlip = mockDbWrite.appListing.updateMany.mock.calls.find(
      (c: any[]) =>
        c[0]?.where?.status === 'pending' &&
        c[0]?.data?.status === 'approved' &&
        c[0]?.where?.kind === 'onsite'
    );
    expect(restoreFlip).toBeUndefined();
    // …and the block was not un-suspended (that only fires when the restore matched).
    const unsuspend = mockDbWrite.appBlock.updateMany.mock.calls.find(
      (c: any[]) => c[0]?.data?.status === 'approved' && c[0]?.where?.status === 'suspended'
    );
    expect(unsuspend).toBeUndefined();
  });

  it('🔴 Item 1 audit fix: reset re-approve PROCEEDS (restore + un-suspend) when the reset listing is all-Scanned — the inline scan gate PASSES', async () => {
    // The other side of the inline scan gate: a reset (`pending`) onsite listing whose
    // icon + cover are all-`Scanned` passes the gate, so the store-visibility restore
    // proceeds end-to-end (listing pending→approved AND block suspended→approved). This
    // exercises the gate-PASSES branch of the inline copy (the default-null test above
    // only exercises the gate-SKIPPED branch).
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue({
      id: 'apb_existing',
      appId: 'oc_existing',
      repoUrl: 'https://forgejo.example/civitai-apps/hello',
      app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'] },
    });
    mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0' });
    // The reset listing exists (found by id) with all-Scanned icon+cover → gate passes.
    // icon + cover set: the publish floor every go-live checks up front.
    mockDbWrite.appListing.findFirst.mockResolvedValue({ id: 'apl_reset', iconId: 1, coverId: 2 });
    mockDbWrite.appListing.findUnique.mockResolvedValue({ iconId: 1, coverId: 2 });
    // Re-stage the clean image impl (clearAllMocks doesn't reset a prior test's impl).
    mockDbWrite.image.findMany.mockImplementation(
      async (args: { where?: { id?: { in?: number[] } } }) =>
        (args?.where?.id?.in ?? []).map((id) => ({ id, ingestion: 'Scanned' }))
    );
    // The reset listing flip matches one row (listing WAS pending) → reset re-approve.
    mockDbWrite.appListing.updateMany.mockResolvedValue({ count: 1 });

    const result = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });
    expect(result.isFirstVersion).toBe(false);

    // (a) The store-visibility restore (pending → approved) PROCEEDED (gate passed).
    expect(mockDbWrite.appListing.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          appBlockId: 'apb_existing',
          kind: 'onsite',
          status: 'pending',
        }),
        data: { status: 'approved' },
      })
    );
    // (b) …and because the restore matched, the block was un-suspended too.
    expect(mockDbWrite.appBlock.updateMany).toHaveBeenCalledWith({
      where: { id: 'apb_existing', status: 'suspended' },
      data: { status: 'approved' },
    });
  });

  // -------------------------------------------------------------------------
  // 🔴 WHICH QUEUE OWNS THE REVIEW — the (3b-reset) discriminator.
  //
  // `one_pending_per_slug` (partial-unique on AppBlockPublishRequest) used to be an
  // implicit MUTUAL EXCLUSION: an on-site re-review always occupied it, so a `pending`
  // on-site listing implied a mod reset and a mod reset implied a pending block request.
  // The owner-republish asset-review route re-queues on `AppListingPublishRequest`
  // instead, leaving the index free — so a slug can carry an open IMAGERY review and an
  // open CODE review at once, and approving the code one must not publish the imagery.
  //
  // Both arms below drive the SAME simulation: a one-row fake `app_listings` table whose
  // `publishRequests` relation really is evaluated (`none` / `some` / `every`, field by
  // field), rather than a mock that pattern-matches the filter this code happens to write.
  // The two arms differ ONLY in that relation's contents, and the "no open review" arm
  // carries an APPROVED request — a completed prior review cycle, the realistic shape —
  // so a filter that forgot to say `status: 'pending'` refuses the legitimate restore and
  // fails the control rather than passing it.
  // -------------------------------------------------------------------------
  const wireResetListingLookup = (opts: { openListingReview: boolean }) => {
    const row = { id: 'apl_reset', contentRating: 'g', iconId: 1, coverId: 2 };
    // What sits on `AppListing.publishRequests` for the fake row.
    const requests: Record<string, unknown>[] = opts.openListingReview
      ? [{ status: 'pending', kind: 'onsite' }]
      : [{ status: 'approved', kind: 'onsite' }];
    /** Every `updateMany` that actually MATCHED the fake row — i.e. really flipped it. */
    const flippedRows: unknown[] = [];
    const relationMatches = (rel: Record<string, any> | undefined) => {
      if (!rel) return true;
      const spec = rel.none ?? rel.some ?? rel.every;
      const pred = (r: Record<string, unknown>) =>
        Object.entries(spec ?? {}).every(([k, v]) => r[k] === v);
      if (rel.none) return !requests.some(pred);
      if (rel.some) return requests.some(pred);
      if (rel.every) return requests.every(pred);
      return true;
    };
    const matches = (where: Record<string, any> | undefined) => {
      if (where?.appBlockId !== 'apb_existing') return false;
      if (where?.kind !== 'onsite') return false;
      if (where?.status !== 'pending') return false;
      return relationMatches(where?.publishRequests);
    };
    mockDbWrite.appListing.findFirst.mockImplementation(async (args: { where?: any }) =>
      matches(args?.where) ? row : null
    );
    mockDbWrite.appListing.updateMany.mockImplementation(async (args: { where?: any }) => {
      const hit = matches(args?.where);
      if (hit) flippedRows.push(args);
      return { count: hit ? 1 : 0 };
    });
    // Scan-clean + rating-floor reads for the arm where the lookup DOES find the row.
    mockDbWrite.appListing.findUnique.mockResolvedValue({
      iconId: 1,
      coverId: 2,
      contentRating: 'g',
    });
    mockDbWrite.appListingScreenshot.findMany.mockResolvedValue([]);
    mockDbWrite.image.findMany.mockImplementation(
      async (args: { where?: { id?: { in?: number[] } } }) =>
        (args?.where?.id?.in ?? []).map((id) => ({
          id,
          ingestion: 'Scanned',
          nsfwLevel: NsfwLevel.PG,
        }))
    );
    return { flippedRows };
  };

  const wireSubsequentVersionApprove = async () => {
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue({
      id: 'apb_existing',
      appId: 'oc_existing',
      repoUrl: 'https://forgejo.example/civitai-apps/hello',
      app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'] },
    });
    mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0' });
  };

  const unsuspendCall = () =>
    mockDbWrite.appBlock.updateMany.mock.calls.find(
      (c: any[]) => c[0]?.where?.status === 'suspended' && c[0]?.data?.status === 'approved'
    );

  it('🔴 (3b-reset) does NOT restore a pending on-site listing whose review belongs to the LISTING queue', async () => {
    // The chain: owner unpublishes (listing `removed`, block `suspended`, asset baseline
    // recorded) → owner swaps the icon/cover/screenshots and republishes → the assets
    // differ, so the listing goes to `pending` with a pending `AppListingPublishRequest`
    // and NO block request → a new app VERSION is submitted → a moderator approves THAT
    // (a bundle review whose modal renders ZIP-extracted screenshots and nothing about
    // listing imagery). Without the discriminator this branch flips the listing back to
    // `approved` and un-suspends the block, putting never-reviewed store imagery live and
    // stranding the listing request in a queue whose approve path can no longer match it.
    const { approveRequest } = await import('../publish-request.service');
    await wireSubsequentVersionApprove();
    const { flippedRows } = wireResetListingLookup({ openListingReview: true });

    const result = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });
    // The CODE approve still lands — the listing restore is the only thing refused.
    expect(result.isFirstVersion).toBe(false);

    // The listing row was never matched, so it is still `pending` (in review) and its
    // swapped imagery is still not public.
    expect(flippedRows).toEqual([]);
    // …and the block stays `suspended`: an app whose store card is awaiting review must
    // not be serving. (The un-suspend is gated on the restore having matched.)
    expect(unsuspendCall()).toBeUndefined();
  });

  it('🔴 (3b-reset) DOES restore a mod-reset listing — no listing request owns it (the discriminator is not a blanket refusal)', async () => {
    // The negative control for the test above, run through the identical simulation. A
    // mod reset (`resetOnsiteListingToPending`) re-queues on the BLOCK surface and leaves
    // no listing request, so this approve IS the review that is open on the row and the
    // restore must proceed end-to-end.
    const { approveRequest } = await import('../publish-request.service');
    await wireSubsequentVersionApprove();
    const { flippedRows } = wireResetListingLookup({ openListingReview: false });

    await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

    expect(flippedRows).toHaveLength(1);
    expect(flippedRows[0]).toMatchObject({ data: { status: 'approved' } });
    expect(unsuspendCall()).toEqual([
      { where: { id: 'apb_existing', status: 'suspended' }, data: { status: 'approved' } },
    ]);
  });

  it('🔴 the reset restore FLOORS contentRating at the media-derived rating (raise-only)', async () => {
    // 🔴 THE HOLE THIS CLOSES. `(3b-reset)` used to write `{ status: 'approved' }` and
    // NOTHING ELSE, while its sibling `(3b-transition)` floored — and a `pending` listing
    // is DIRECTLY owner-asset-editable (`assertOwnerAssetEditable` refuses only `approved`,
    // and `pending` is authorable, so the Media tab is offered normally). The attach path
    // rejects `Blocked`/`NotFound` but never compares an image's `nsfwLevel` against the
    // listing rating, and `reDeriveContentRatingForModLiveEdit` no-ops for a non-moderator
    // AND for any status other than `approved`. So: reset → owner swaps in a
    // Scanned-but-MATURE cover → mod re-approves → live under the stale `g`, visible to
    // SFW-only users.
    //
    // Fixture note: the declared rating and the two image levels are pairwise distinct, so
    // a mutant that echoed the declared value, or read the icon instead of the cover,
    // produces a different answer than the one asserted.
    const { approveRequest } = await import('../publish-request.service');
    recordRatingChange.mockClear();
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue({
      id: 'apb_existing',
      appId: 'oc_existing',
      repoUrl: 'https://forgejo.example/civitai-apps/hello',
      app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'] },
    });
    mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0' });
    // Answer ONLY the (3b-reset) probe. Answering the (3b-transition) draft probe as well
    // would run that branch too, and its hand-off to the history would stand in for this one.
    mockDbWrite.appListing.findFirst.mockImplementation(
      async (args: { where?: { status?: string } }) =>
        args?.where?.status === 'pending'
          ? { id: 'apl_reset', contentRating: 'g', iconId: 1, coverId: 2 }
          : null
    );
    mockDbWrite.appListing.findUnique.mockResolvedValue({
      iconId: 1,
      coverId: 2,
      contentRating: 'g',
    });
    mockDbWrite.appListingScreenshot.findMany.mockResolvedValue([]);
    mockDbWrite.image.findMany.mockImplementation(
      async (args: { where?: { id?: { in?: number[] } } }) =>
        (args?.where?.id?.in ?? []).map((id) => ({
          id,
          ingestion: 'Scanned',
          // The COVER is the mature one; the icon stays tame.
          nsfwLevel: id === 2 ? NsfwLevel.X : NsfwLevel.PG,
        }))
    );
    mockDbWrite.appListing.updateMany.mockResolvedValue({ count: 1 });

    await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

    expect(mockDbWrite.appListing.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          appBlockId: 'apb_existing',
          kind: 'onsite',
          status: 'pending',
        }),
        data: { status: 'approved', contentRating: 'x' },
      })
    );
    expect(recordRatingChange).toHaveBeenCalledTimes(1);
    expect(recordRatingChange).toHaveBeenCalledWith({
      appListingId: 'apl_reset',
      slug: 'hello',
      before: 'g',
      after: 'x',
      actorUserId: 999,
    });
  });

  it('the reset restore floor is RAISE-ONLY — tame media never lowers a mature rating', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue({
      id: 'apb_existing',
      appId: 'oc_existing',
      repoUrl: 'https://forgejo.example/civitai-apps/hello',
      app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'] },
    });
    mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0' });
    mockDbWrite.appListing.findFirst.mockResolvedValue({
      id: 'apl_reset',
      contentRating: 'r',
      iconId: 1,
      coverId: 2,
    });
    mockDbWrite.appListing.findUnique.mockResolvedValue({
      iconId: 1,
      coverId: 2,
      contentRating: 'r',
    });
    mockDbWrite.appListingScreenshot.findMany.mockResolvedValue([]);
    mockDbWrite.image.findMany.mockImplementation(
      async (args: { where?: { id?: { in?: number[] } } }) =>
        (args?.where?.id?.in ?? []).map((id) => ({
          id,
          ingestion: 'Scanned',
          nsfwLevel: NsfwLevel.PG,
        }))
    );
    mockDbWrite.appListing.updateMany.mockResolvedValue({ count: 1 });

    await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

    expect(mockDbWrite.appListing.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { status: 'approved', contentRating: 'r' },
      })
    );
  });

  it('normal subsequent-version approve (listing NOT pending) does NOT un-suspend the block', async () => {
    // Guard the gate: when the listing flip matches 0 rows (a normal approve of an
    // already-approved app, NOT a reset), the block un-suspend must NOT fire — so a
    // delisted-then-resubmitted app is never auto-un-suspended here.
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue({
      id: 'apb_existing',
      appId: 'oc_existing',
      repoUrl: 'https://forgejo.example/civitai-apps/hello',
      app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'] },
    });
    mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0' });
    // Listing flip matches 0 rows (not a reset) → the block un-suspend is skipped.
    mockDbWrite.appListing.updateMany.mockResolvedValue({ count: 0 });

    await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

    const unsuspend = mockDbWrite.appBlock.updateMany.mock.calls.find(
      (c: any[]) => c[0]?.data?.status === 'approved' && c[0]?.where?.status === 'suspended'
    );
    expect(unsuspend).toBeUndefined();
  });

  // PUSH-ORIGINATED approve (Phase 3 git-push authoring). The git-push webhook
  // parks an unreviewed direct push as a `pending` request with EMPTY bundle
  // pointers (bundleKey='', bundleSha256='') + the pushed forgejoCommitSha — the
  // ZIP was never uploaded, so the Forgejo repo at that sha IS the artifact.
  // approveRequest must reconstruct the bundle from Forgejo (NOT GET a bundleKey
  // from S3), then drive the identical downstream: commit, sha stamp, build
  // trigger, deployState='building'.
  it('PUSH path: reconstructs the bundle from Forgejo when bundleKey is empty', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
      pendingRequest({
        bundleKey: '',
        bundleSha256: '',
        forgejoCommitSha: 'pushsha123',
      })
    );
    // First version (no existing app block) — exercises the full create path.
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);
    // The repo @ pushsha123 has a manifest + index.html (no Dockerfile this
    // time, so nothing is filtered as platform-owned).
    mockForgejo.listRepoTreeAtRef.mockResolvedValue(
      new Map([
        ['block.manifest.json', 'blobM'],
        ['index.html', 'blobH'],
      ])
    );
    mockForgejo.getBlobContent.mockImplementation(async (_slug: string, sha: string) => {
      if (sha === 'blobM') return Buffer.from(JSON.stringify(manifest()));
      return Buffer.from('<!doctype html><html><body>pushed</body></html>');
    });
    // mockBundleBuffer.current stays null — if the code ever fell back to the S3
    // GET path the mock S3 GET throws ("mockBundleBuffer.current not set"),
    // which would fail this test. That's the regression guard.

    const result = await approveRequest({
      publishRequestId: 'pubreq_1',
      reviewerUserId: 999,
      approvalNotes: 'reviewed the pushed code',
    });

    // Reconstructed from Forgejo at the EXACT pushed sha.
    expect(mockForgejo.listRepoTreeAtRef).toHaveBeenCalledWith('hello', 'pushsha123');
    // NO S3 GET on a bundleKey (the push request has none). storeScreenshots /
    // storeBundle PUTs are fine; assert specifically no GetObjectCommand fired.
    const gets = mockS3Send.mock.calls.filter(
      (c) => c[0]?.constructor?.name === 'GetObjectCommand'
    );
    expect(gets).toHaveLength(0);

    expect(result.isFirstVersion).toBe(true);
    expect(result.forgejoCommitSha).toBe('commit_sha_abc');

    // Committed the reconstructed files (manifest gets the canonical iframe.src
    // rewrite; index.html passes through).
    const commitArg = mockForgejo.commitFiles.mock.calls[0][0];
    expect(commitArg.replaceAllFiles).toBe(true);
    expect(commitArg.files.map((f: { path: string }) => f.path).sort()).toEqual([
      'block.manifest.json',
      'index.html',
    ]);

    // current_version_sha stamped to the new committed sha.
    expect(mockDbWrite.appBlock.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: { currentVersionSha: 'commit_sha_abc', screenshots: [] } })
    );
    // Build triggered with the committed sha.
    expect(mockTriggerBuild).toHaveBeenCalledWith(
      expect.objectContaining({ slug: 'hello', sha: 'commit_sha_abc' })
    );
    // Phase 2: marked 'building' after the trigger succeeds.
    expect(mockDbWrite.appBlockPublishRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { slug: 'hello', forgejoCommitSha: 'commit_sha_abc', status: 'approved' },
        data: expect.objectContaining({ deployState: 'building' }),
      })
    );
    // The publish_request is finalised approved.
    const reqUpdate = mockDbWrite.appBlockPublishRequest.updateMany.mock.calls.find(
      (c: any[]) => c[0]?.where?.id === 'pubreq_1'
    );
    expect(reqUpdate?.[0]?.where?.status).toBe('pending');
    expect(reqUpdate?.[0]?.data?.status).toBe('approved');
  });

  // ZIP-path regression: a request WITH a bundleKey still GETs from S3 and never
  // touches the Forgejo-reconstruct path.
  it('ZIP path: still GETs the bundle from S3 (no Forgejo reconstruct) when bundleKey is set', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
      pendingRequest({ bundleKey: 'bundles/sha.zip' })
    );
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);
    mockBundleBuffer.current = await makeValidBundle();

    await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

    // S3 GET happened on the bundleKey path.
    const gets = mockS3Send.mock.calls.filter(
      (c) => c[0]?.constructor?.name === 'GetObjectCommand'
    );
    expect(gets).toHaveLength(1);
    // Forgejo reconstruct path was NOT taken.
    expect(mockForgejo.listRepoTreeAtRef).not.toHaveBeenCalled();
  });

  // Defensive: a malformed request with neither a bundle nor a sha throws clearly.
  it('throws clearly when a request has neither a bundle nor a forgejo commit', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
      pendingRequest({ bundleKey: '', bundleSha256: '', forgejoCommitSha: '' })
    );
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);

    await expect(
      approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
    ).rejects.toThrow(/neither a bundle nor a forgejo commit/);
  });

  it('A1: caps OauthClient.allowedScopes to the manifest-derived bitmask (not Full)', async () => {
    const { approveRequest } = await import('../publish-request.service');
    // models:read:self (bit 1<<2 = 4) + user:read:self (1<<0 = 1) +
    // apps:storage:write (SKIP_OAUTH_CHECK → contributes 0). Derived OAuth
    // ceiling must be 4|1 = 5, never 33554431 (Full). approveRequest reads the
    // scopes from request.manifest (the publish_request row), not the bundle.
    const scopedManifest = manifest({
      scopes: ['models:read:self', 'user:read:self', 'apps:storage:write'],
    });
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
      pendingRequest({ manifest: scopedManifest })
    );
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);
    mockBundleBuffer.current = await makeValidBundle({
      scopes: ['models:read:self', 'user:read:self', 'apps:storage:write'],
    });

    await approveRequest({
      publishRequestId: 'pubreq_1',
      reviewerUserId: 999,
      approvalNotes: 'lgtm',
    });

    const ocArg = mockDbWrite.oauthClient.create.mock.calls[0][0].data;
    expect(ocArg.allowedScopes).toBe(5n);
    expect(ocArg.allowedScopes).not.toBe(33554431n);
    expect(ocArg.grants).toEqual([]);
  });

  it('🔴 a review hold that appears after the first check refuses at the approve claim: nothing is written and no build starts', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue({
      id: 'apb_existing',
      appId: 'oc_existing',
      repoUrl: 'https://forgejo.example/civitai-apps/hello',
      app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'] },
    });
    mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0' });
    const hold = {
      id: 7,
      slug: 'hello',
      placedByUserId: 1,
      placedByUsername: 'mod',
      placedByLabel: 'code-check',
      reason: 'security check still running',
    };
    // The early check (on dbWrite) sees no hold; the final one, inside the transaction, does.
    (mockDbWrite.$transaction as ReturnType<typeof vi.fn>).mockImplementation(
      async (cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          ...mockDbWrite,
          $queryRaw: async (strings: unknown) =>
            Array.isArray(strings) && strings.join('?').includes('FROM app_publish_request_holds')
              ? [hold]
              : [],
          $executeRaw: async () => 0,
          $executeRawUnsafe: async () => 0,
        })
    );

    await expect(
      approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
    ).rejects.toThrow(/open review hold/);
    // Refused at the claim, before the approve's first write.
    expect(mockDbWrite.appBlock.create).not.toHaveBeenCalled();
    expect(mockDbWrite.appBlock.update).not.toHaveBeenCalled();
    expect(mockDbWrite.oauthClient.update).not.toHaveBeenCalled();
    expect(mockForgejo.commitFiles).not.toHaveBeenCalled();
    expect(decisionWrites('approved')).toEqual([]);
    expect(mockTriggerBuild).not.toHaveBeenCalled();
  });

  it('an override approves, and its reason is never written to the developer-visible approval notes', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue({
      id: 'apb_existing',
      appId: 'oc_existing',
      repoUrl: 'https://forgejo.example/civitai-apps/hello',
      app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'] },
    });
    mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0' });
    const hold = {
      id: 7,
      slug: 'hello',
      placedByUserId: 1,
      placedByUsername: 'mod',
      placedByLabel: 'code-check',
      reason: 'security check still running',
    };
    const holdsRead = async (strings: unknown) =>
      Array.isArray(strings) && strings.join('?').includes('FROM app_publish_request_holds')
        ? [hold]
        : [];
    mockDbWrite.$queryRaw.mockImplementation(holdsRead as never);
    const executed: string[] = [];
    (mockDbWrite.$transaction as ReturnType<typeof vi.fn>).mockImplementation(
      async (cb: (tx: unknown) => Promise<unknown>) =>
        cb({
          ...mockDbWrite,
          $queryRaw: holdsRead,
          $executeRaw: async (strings: unknown) => {
            if (Array.isArray(strings)) executed.push(strings.join('?'));
            return 1;
          },
          $executeRawUnsafe: async () => 0,
        })
    );
    const OVERRIDE = 'override text the developer must not see';

    await approveRequest({
      publishRequestId: 'pubreq_1',
      reviewerUserId: 999,
      approvalNotes: 'Reviewed.',
      holdOverrideReason: OVERRIDE,
      holdOverrideIds: [7],
    });

    expect(mockDbWrite.appBlockPublishRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ approvalNotes: 'Reviewed.' }) })
    );
    expect(JSON.stringify(mockDbWrite.appBlockPublishRequest.updateMany.mock.calls)).not.toContain(
      OVERRIDE
    );
    expect(executed.some((sql) => sql.includes("cleared_kind = 'overridden'"))).toBe(true);
    expect(executed.some((sql) => sql.includes('INSERT INTO "ModActivity"'))).toBe(true);
    expect(claimReleases()).toBe(1);
  });

  it('🔴 an approve that fails after taking its claim releases it', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue({
      id: 'apb_existing',
      appId: 'oc_existing',
      repoUrl: 'https://forgejo.example/civitai-apps/hello',
      app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'] },
    });
    mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0' });
    mockForgejo.commitFiles.mockRejectedValueOnce(new Error('forgejo down'));

    await expect(
      approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
    ).rejects.toThrow(/forgejo down/);
    expect(claimReleases()).toBe(1);
  });

  it('🔴 refuses a subsequent version before any write when its OAuth ceiling cannot be read', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue({
      id: 'apb_existing',
      appId: 'oc_existing',
      repoUrl: 'https://forgejo.example/civitai-apps/hello',
      app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'] },
    });
    mockDbWrite.oauthClient.findUnique.mockResolvedValueOnce(null);
    mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0' });
    mockForgejo.commitFiles.mockClear();
    mockDbWrite.appBlock.update.mockClear();

    await expect(
      approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
    ).rejects.toThrow(/could not read the OAuth client/);
    expect(mockDbWrite.appBlock.update).not.toHaveBeenCalled();
    expect(mockForgejo.commitFiles).not.toHaveBeenCalled();
  });

  it('subsequent-version happy path skips OauthClient + repo create', async () => {
    const { approveRequest } = await import('../publish-request.service');
    const finalise = await finaliseMock();
    finalise.mockClear();
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue({
      id: 'apb_existing',
      appId: 'oc_existing',
      repoUrl: 'https://forgejo.example/civitai-apps/hello',
      // H-4 fix path: approveRequest's pre-validation reads the
      // existing OauthClient context off this relation.
      app: {
        allowedScopes: 33554431n,
        allowedOrigins: ['https://hello.civit.ai'],
      },
    });
    mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0' });
    const prior = {
      manifest: { blockId: 'hello', version: '0.1.0' },
      version: '0.1.0',
      approvedScopes: ['old:scope'],
      contentRating: 'pg',
      renderMode: 'iframe',
      trustTier: 'unverified',
    };
    mockDbWrite.appBlock.findUnique.mockResolvedValueOnce(prior);
    const listingBefore = {
      id: 'al_hello',
      kind: 'onsite',
      status: 'approved',
      contentRating: 'pg',
      name: 'Hello',
      tagline: null,
      description: null,
      category: null,
      sourceRepoUrl: null,
      appBlockId: 'apb_existing',
    };
    mockDbWrite.appListing.findUnique.mockImplementation(async (args: unknown) =>
      (args as { where: { slug?: string } }).where.slug === 'hello' ? listingBefore : null
    );

    const result = await approveRequest({
      publishRequestId: 'pubreq_1',
      reviewerUserId: 999,
    });

    expect(result.isFirstVersion).toBe(false);
    expect(result.appBlockId).toBe('apb_existing');
    // 🔴 What the app ran under before this approve reaches the final step, for a late hold.
    expect(finalise).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        priorVersion: { block: prior, oauthClientId: 'oc_existing', allowedScopes: 33554431n },
      })
    );
    // 🔴 The store listing as it was before the approve reaches it too.
    expect(finalise).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        priorListing: expect.objectContaining({
          id: 'al_hello',
          name: 'Hello',
          status: 'approved',
        }),
      })
    );
    mockDbWrite.appListing.findUnique.mockImplementation(async () => null);

    // 🔴 The approved flip goes through the final hold check, never around it.
    expect(finalise).toHaveBeenCalledTimes(1);
    expect(finalise).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        publishRequestId: 'pubreq_1',
        reviewerUserId: 999,
        forgejoCommitSha: 'commit_sha_abc',
        holdDecision: expect.objectContaining({ slug: 'hello' }),
      })
    );

    expect(mockDbWrite.oauthClient.create).not.toHaveBeenCalled();
    expect(mockForgejo.createRepoFromTemplate).not.toHaveBeenCalled();
    expect(mockForgejo.ensurePushWebhook).not.toHaveBeenCalled();
    // Two appBlock.update calls now: (1) refresh manifest/version/scopes, then
    // (2) stamp current_version_sha = the committed sha (no-trust-on-push: this
    // is the moderator-approval marker the git-push webhook keys its gate off).
    expect(mockDbWrite.appBlock.update).toHaveBeenCalledTimes(2);
    const shaStamp = mockDbWrite.appBlock.update.mock.calls.find(
      (c: any[]) => c[0]?.data?.currentVersionSha !== undefined
    );
    expect(shaStamp?.[0]).toMatchObject({
      where: { id: 'apb_existing' },
      data: { currentVersionSha: 'commit_sha_abc' },
    });
    expect(mockForgejo.commitFiles).toHaveBeenCalledOnce();
    // approveRequest now triggers the Tekton build itself (the webhook no
    // longer does) with the committed sha + the existing app block id.
    expect(mockTriggerBuild).toHaveBeenCalledWith(
      expect.objectContaining({ slug: 'hello', sha: 'commit_sha_abc', appBlockId: 'apb_existing' })
    );

    // A1 fix: the existing OauthClient's ceiling is re-capped to the derived
    // bitmask + forced to grants:[] on every subsequent approve — self-heals
    // a row that was created as Full (33554431) + interactive grants before
    // this fix. Default manifest has no scopes → ceiling 0.
    expect(mockDbWrite.oauthClient.update).toHaveBeenCalledOnce();
    const ocUpdateArg = mockDbWrite.oauthClient.update.mock.calls[0][0];
    expect(ocUpdateArg.where).toEqual({ id: 'oc_existing' });
    expect(ocUpdateArg.data.grants).toEqual([]);
    expect(ocUpdateArg.data.allowedScopes).toBe(0n);
  });

  // An operator-granted AppDataRead bit (1n << 32n) maps to no manifest scope, so re-deriving the
  // ceiling from the manifest alone would drop it on every approve. Fixture bits are pairwise
  // distinct: the manifest derives 4n (models:read:self) | 1n (user:read:self) = 5n; the client also
  // holds 8n (a bit the manifest no longer declares) and AppsRead 2147483648n (an opt-in bit that is
  // NOT operator-preserved), both of which must still be dropped.
  describe('re-deriving an existing app-block client keeps an operator-granted AppDataRead bit', () => {
    const scopes = ['models:read:self', 'user:read:self'];

    async function approveSubsequentWithClientScopes(allowedScopes: bigint) {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        pendingRequest({ manifest: manifest({ version: '0.2.0', scopes }) })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue({
        id: 'apb_existing',
        appId: 'appblk-hello',
        repoUrl: 'https://forgejo.example/civitai-apps/hello',
        // The replica copy never holds bit 32, so only the primary read below can keep it:
        // 2147483648n (AppsRead) | 8n | 1n.
        app: { allowedScopes: 2147483657n, allowedOrigins: ['https://hello.civit.ai'] },
      });
      // The ceiling approve reads on the primary before re-capping it.
      mockDbWrite.oauthClient.findUnique.mockResolvedValueOnce({ allowedScopes });
      mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0', scopes });

      await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      expect(mockDbWrite.oauthClient.update).toHaveBeenCalledOnce();
      const arg = mockDbWrite.oauthClient.update.mock.calls[0][0];
      expect(arg.where).toEqual({ id: 'appblk-hello' });
      expect(arg.data.grants).toEqual([]);
      return arg.data.allowedScopes;
    }

    it('a subsequent version keeps the bit the client holds; stale bits still follow the manifest', async () => {
      // 4294967296n (AppDataRead) | 2147483648n (AppsRead) | 8n
      expect(await approveSubsequentWithClientScopes(6442450952n)).toBe(4294967301n);
    });

    it('a subsequent version does not grant the bit to a client without it', async () => {
      // 2147483648n (AppsRead) | 8n | 1n
      expect(await approveSubsequentWithClientScopes(2147483657n)).toBe(5n);
    });

    async function approveFirstVersionRetryWithClientScopes(allowedScopes: bigint) {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        pendingRequest({ manifest: manifest({ scopes }) })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle({ scopes });
      // The deterministic client id already exists (an earlier attempt created it).
      const p2002 = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
      mockDbWrite.oauthClient.create.mockRejectedValueOnce(p2002);
      mockDbWrite.oauthClient.findUnique.mockResolvedValueOnce({
        id: 'appblk-hello',
        allowedScopes,
      });

      await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      expect(mockDbWrite.oauthClient.update).toHaveBeenCalledOnce();
      const arg = mockDbWrite.oauthClient.update.mock.calls[0][0];
      expect(arg.where).toEqual({ id: 'appblk-hello' });
      expect(arg.data.grants).toEqual([]);
      return arg.data.allowedScopes;
    }

    it('a first-version retry onto an existing client keeps the bit it holds', async () => {
      expect(await approveFirstVersionRetryWithClientScopes(6442450952n)).toBe(4294967301n);
    });

    it('a first-version retry onto an existing client without the bit does not grant it', async () => {
      expect(await approveFirstVersionRetryWithClientScopes(2147483657n)).toBe(5n);
    });
  });

  // The validator here is the real one, so the padded manifest is accepted, not refused.
  it('writes a padded tagline/repository trimmed into app_blocks.manifest', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
      pendingRequest({ manifest: manifest(paddedStrings()) })
    );
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);
    mockBundleBuffer.current = await makeValidBundle(paddedStrings());

    await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

    expect(mockDbWrite.appBlock.create).toHaveBeenCalledTimes(1);
    expectTrimmedStrings(mockDbWrite.appBlock.create.mock.calls[0][0].data.manifest);
  });

  // ---- C1: trust-tier self-escalation (the most security-critical contract) ----
  //
  // The fix at publish-request.service.ts:1050-1062: trust tier is
  // moderator-controlled, NEVER publisher-declared. `internal`/`verified`
  // grant `allow-same-origin`, which defeats the iframe sandbox. A manifest
  // that declares a raised trustTier must be IGNORED:
  //   - new app  → always persisted as `unverified`
  //   - existing → keeps whatever tier is on the DB row
  // and the normalised manifest (which the sandbox-allowlist validator reads)
  // must carry the resolved tier too, so the validator can't be tricked.
  describe('C1: trust-tier is resolved from DB, never raised by the manifest', () => {
    it('NEW app: a manifest declaring trustTier:internal is persisted as unverified', async () => {
      const { approveRequest } = await import('../publish-request.service');
      const evilManifest = manifest({ trustTier: 'internal' });
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        pendingRequest({ manifest: evilManifest })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle({ trustTier: 'internal' });

      await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      const createArg = mockDbWrite.appBlock.create.mock.calls[0][0].data;
      // The column the live host reads to decide the sandbox allowlist.
      expect(createArg.trustTier).toBe('unverified');
      expect(createArg.trustTier).not.toBe('internal');
      // The normalised manifest persisted on the row must ALSO be downgraded,
      // so a later reader keying off manifest.trustTier can't be escalated.
      expect((createArg.manifest as { trustTier?: string }).trustTier).toBe('unverified');
    });

    it('NEW app: a manifest declaring trustTier:verified is persisted as unverified', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        pendingRequest({ manifest: manifest({ trustTier: 'verified' }) })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle({ trustTier: 'verified' });

      await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      const createArg = mockDbWrite.appBlock.create.mock.calls[0][0].data;
      expect(createArg.trustTier).toBe('unverified');
      expect((createArg.manifest as { trustTier?: string }).trustTier).toBe('unverified');
    });

    it('NEW app: a manifest with NO trustTier field still resolves to unverified (no default-to-internal regression)', async () => {
      const { approveRequest } = await import('../publish-request.service');
      // The pre-fix bug DEFAULTED a missing manifest.trustTier to `internal`.
      const noTierManifest = manifest();
      delete (noTierManifest as Record<string, unknown>).trustTier;
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        pendingRequest({ manifest: noTierManifest })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle();

      await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      const createArg = mockDbWrite.appBlock.create.mock.calls[0][0].data;
      expect(createArg.trustTier).toBe('unverified');
    });

    it('EXISTING app: keeps the DB trust tier even when the new manifest declares internal', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        pendingRequest({ manifest: manifest({ version: '0.2.0', trustTier: 'internal' }) })
      );
      // Existing row is `verified` (a deliberate out-of-band moderator action).
      // The manifest declaring `internal` must NOT change it (neither up nor down).
      mockDbRead.appBlock.findFirst.mockResolvedValue({
        id: 'apb_existing',
        appId: 'oc_existing',
        repoUrl: 'https://forgejo.example/civitai-apps/hello',
        trustTier: 'verified',
        app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'] },
      });
      mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0', trustTier: 'internal' });

      await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      // The manifest-refresh update (NOT the currentVersionSha stamp) carries
      // the trust tier. It must equal the DB tier, not the manifest's claim.
      const tierUpdate = mockDbWrite.appBlock.update.mock.calls.find(
        (c: any[]) => c[0]?.data?.trustTier !== undefined
      );
      expect(tierUpdate?.[0]?.data?.trustTier).toBe('verified');
      expect((tierUpdate?.[0]?.data?.manifest as { trustTier?: string }).trustTier).toBe(
        'verified'
      );
    });

    it('EXISTING unverified app: a manifest declaring internal stays unverified', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        pendingRequest({ manifest: manifest({ version: '0.2.0', trustTier: 'internal' }) })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue({
        id: 'apb_existing',
        appId: 'oc_existing',
        repoUrl: 'https://forgejo.example/civitai-apps/hello',
        trustTier: 'unverified',
        app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'] },
      });
      mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0', trustTier: 'internal' });

      await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      const tierUpdate = mockDbWrite.appBlock.update.mock.calls.find(
        (c: any[]) => c[0]?.data?.trustTier !== undefined
      );
      expect(tierUpdate?.[0]?.data?.trustTier).toBe('unverified');
    });
  });

  // C-2 regression — failure at step 2 (Forgejo repo create) leaves the
  // OauthClient INSERT in place with no compensation.
  it('REGRESSION (C-2): Forgejo repo create failure leaves orphaned OauthClient', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);
    mockForgejo.createRepoFromTemplate.mockRejectedValue(
      new Error('Forgejo 500 Internal Server Error')
    );

    await expect(
      approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
    ).rejects.toThrow(/Forgejo 500/);

    // OauthClient INSERT succeeded; AppBlock + publishRequest update did NOT.
    expect(mockDbWrite.oauthClient.create).toHaveBeenCalledOnce();
    expect(mockDbWrite.appBlock.create).not.toHaveBeenCalled();
    expect(decisionWrites('approved')).toEqual([]);
  });

  // C-2 regression — failure at step 4 (AppBlock INSERT) leaves OC + repo + webhook orphaned.
  it('REGRESSION (C-2): AppBlock INSERT failure leaves orphaned OauthClient + Forgejo repo', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);
    mockDbWrite.appBlock.create.mockRejectedValue(new Error('AppBlock INSERT failed'));

    await expect(
      approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
    ).rejects.toThrow(/AppBlock INSERT failed/);

    expect(mockDbWrite.oauthClient.create).toHaveBeenCalledOnce();
    expect(mockForgejo.createRepoFromTemplate).toHaveBeenCalledOnce();
    expect(mockForgejo.ensurePushWebhook).toHaveBeenCalledOnce();
    expect(mockForgejo.commitFiles).not.toHaveBeenCalled();
    expect(decisionWrites('approved')).toEqual([]);
  });

  // C-2 regression — failure at step 6 (commitFiles) leaves the AppBlock with
  // a Forgejo repo URL but no commit content; webhook never fires.
  it('REGRESSION (C-2): commitFiles failure leaves AppBlock row pointing at empty repo', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);
    mockBundleBuffer.current = await makeValidBundle();
    mockForgejo.commitFiles.mockRejectedValue(new Error('Forgejo conflict on commit'));

    await expect(
      approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
    ).rejects.toThrow(/Forgejo conflict/);

    // AppBlock was created BEFORE commitFiles; the publish_request update did NOT happen.
    expect(mockDbWrite.appBlock.create).toHaveBeenCalledOnce();
    expect(decisionWrites('approved')).toEqual([]);
  });

  // H-3 regression — Forgejo 404 on multi-file commit (the route may not be
  // registered on older Forgejo versions) surfaces as a clean error.
  it('REGRESSION (H-3): Forgejo 404 on commitFiles bubbles up readably', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);
    mockBundleBuffer.current = await makeValidBundle();
    mockForgejo.commitFiles.mockRejectedValue(
      new Error('Forgejo 404 Not Found: route not registered')
    );

    await expect(
      approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
    ).rejects.toThrow(/404/);
  });

  it('rejects when the request is not pending', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
      pendingRequest({ status: 'approved' })
    );
    await expect(
      approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
    ).rejects.toThrow(/cannot approve a request in status approved/);
    expect(mockDbWrite.oauthClient.create).not.toHaveBeenCalled();
  });

  /**
   * 🔴 THE REVIEW BOOT CHECK at approve (`checkReviewGatesBeforeApprove`, read on the primary):
   * refused on the app's boot-check HOLD (survives teardown and rebuild; end to end in
   * review-boot-check-hold.pglite.test.ts) OR on an enforced failure RECORDED on the request's
   * current preview detail (covers a hold write that failed). One written override reason passes
   * both, so neither is a hard block.
   */
  describe('the review boot check at approve', () => {
    const bootHold = {
      id: 11,
      slug: 'hello',
      publishRequestId: 'pubreq_1',
      requestKind: 'onsite',
      placedByUserId: -1,
      placedByUsername: 'civitai',
      placedByLabel: 'Boot check',
      reason:
        'The app loaded but never sent BLOCK_READY within 10s (first error: TypeError: boom). A build of this app that passes the boot check clears this hold',
    };
    const DETAIL_REFUSAL =
      'The boot check found that this build never finishes loading (no BLOCK_READY). To approve anyway, give an override reason.';
    /** The primary's answers: the app's open holds, and the request's current preview columns. */
    const primary = (
      holds: unknown[],
      preview: { deployState: string | null; bootCheck?: unknown }
    ) =>
      mockDbWrite.$queryRaw.mockImplementation((async (strings: unknown) => {
        const sql = Array.isArray(strings) ? strings.join('?') : '';
        if (sql.includes('FROM app_publish_request_holds')) return holds;
        if (sql.includes('FROM app_block_publish_requests'))
          return [
            {
              deployState: preview.deployState,
              deployDetail:
                preview.bootCheck === undefined
                  ? null
                  : JSON.stringify({ sha: 'b'.repeat(40), bootCheck: preview.bootCheck }),
            },
          ];
        return [];
      }) as never);
    const approveFixture = async () => {
      // The replica row carries nothing: the gate must read the primary.
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        // A verified build, no preview: the boot check's own gate is what these cases exercise.
        pendingRequest({ deployState: null })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle();
      mockForgejo.commitFiles.mockRejectedValue(new Error('SENTINEL: past the gate'));
    };

    it('🔴 an open boot-check hold refuses approve, before anything is committed', async () => {
      const { approveRequest } = await import('../publish-request.service');
      await approveFixture();
      primary([bootHold], { deployState: null });
      await expect(
        approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
      ).rejects.toThrow(
        'This app has 1 open review hold: Boot check (civitai): The app loaded but never sent BLOCK_READY within 10s (first error: TypeError: boom). A build of this app that passes the boot check clears this hold. Clear them, or approve with an override reason.'
      );
      expect(mockForgejo.commitFiles).not.toHaveBeenCalled();
      expect(mockDbWrite.oauthClient.create).not.toHaveBeenCalled();
    });

    it('🔴 no hold (its write failed) but an enforced failure recorded on the primary: refused', async () => {
      const { approveRequest } = await import('../publish-request.service');
      await approveFixture();
      primary([], {
        deployState: 'preview-failed',
        bootCheck: { result: 'failed', mode: 'enforce' },
      });
      await expect(
        approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
      ).rejects.toThrow(DETAIL_REFUSAL);
      expect(mockForgejo.commitFiles).not.toHaveBeenCalled();
    });

    it('🔴 the same recorded failure WITH an override reason passes (never a hard block)', async () => {
      const { approveRequest } = await import('../publish-request.service');
      await approveFixture();
      primary([], {
        deployState: 'preview-failed',
        bootCheck: { result: 'failed', mode: 'enforce' },
      });
      await expect(
        approveRequest({
          publishRequestId: 'pubreq_1',
          reviewerUserId: 999,
          holdOverrideReason: 'checked by hand, the app loads fine',
          holdOverrideIds: [],
        })
      ).rejects.toThrow('SENTINEL: past the gate');
    });

    it.each([
      ['shadow + failed', 'preview-failed', { result: 'failed', mode: 'shadow' }],
      ['enforce + unavailable', 'preview-live', { result: 'unavailable', mode: 'enforce' }],
      ['enforce + passed', 'preview-live', { result: 'passed', mode: 'enforce' }],
      ['a torn-down preview (no detail)', null, undefined],
    ])('%s, no hold: not refused (reaches the commit)', async (_label, deployState, bootCheck) => {
      const { approveRequest } = await import('../publish-request.service');
      await approveFixture();
      primary([], { deployState, bootCheck });
      await expect(
        approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
      ).rejects.toThrow('SENTINEL: past the gate');
    });
  });

  describe('the agentic review gate at approve', () => {
    const OVERRIDE_REFUSAL =
      'The newest agentic review of this version did not complete. Re-run it, or approve anyway with a reason.';
    const REASON = 'reviewed the bundle by hand; the agent run hit a provider outage';
    /** The primary's answers: the newest agent report, and whether the override column exists. */
    type Newest = string | { status: string; sectionsOk: boolean; severities?: string[] } | null;
    const primaryRead =
      (newest: Newest, columnPresent = true) =>
      async (strings: unknown) => {
        const sql = Array.isArray(strings) ? strings.join('?') : '';
        if (sql.includes('FROM app_review_agent_reports'))
          return newest == null
            ? []
            : [
                typeof newest === 'string'
                  ? { status: newest, sectionsOk: true, impersonation: 'complete' }
                  : newest,
              ];
        if (sql.includes('information_schema.columns')) return [{ present: columnPresent }];
        if (sql.includes('FROM app_block_publish_requests'))
          return [{ status: 'pending', deployState: null, deployDetail: null }];
        return [];
      };
    /** `atClaim`: the newest report as the claim's transaction reads it, if it moved since. */
    const gateFixture = async (newest: Newest, columnPresent = true, atClaim: Newest = newest) => {
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        pendingRequest({ deployState: null })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle();
      mockForgejo.commitFiles.mockRejectedValue(new Error('SENTINEL: past the gate'));
      mockDbWrite.$queryRaw.mockImplementation(primaryRead(newest, columnPresent) as never);
      (mockDbWrite.$transaction as ReturnType<typeof vi.fn>).mockImplementation(
        async (cb: (tx: unknown) => Promise<unknown>) =>
          cb({
            ...mockDbWrite,
            $queryRaw: primaryRead(atClaim, columnPresent),
            $executeRaw: async () => 0,
            $executeRawUnsafe: async () => 0,
          })
      );
    };

    it('🔴 a run started after the first gate read refuses at the claim, before anything is committed', async () => {
      const { approveRequest } = await import('../publish-request.service');
      await gateFixture('complete', true, 'running');
      await expect(
        approveRequest({
          publishRequestId: 'pubreq_1',
          reviewerUserId: 999,
          agentReviewRequired: true,
        })
      ).rejects.toThrow(
        'The agentic review is still running. Wait for it to finish, then approve.'
      );
      expect(mockForgejo.commitFiles).not.toHaveBeenCalled();
      expect(mockDbWrite.oauthClient.create).not.toHaveBeenCalled();
    });

    it('🔴 a finding that lands after the first gate read refuses at the claim, before anything is committed', async () => {
      const { approveRequest } = await import('../publish-request.service');
      await gateFixture('complete', true, {
        status: 'complete',
        sectionsOk: true,
        severities: ['high'],
      });
      await expect(
        approveRequest({
          publishRequestId: 'pubreq_1',
          reviewerUserId: 999,
          agentReviewRequired: true,
        })
      ).rejects.toThrow('has findings rated medium or worse');
      expect(mockForgejo.commitFiles).not.toHaveBeenCalled();
    });

    it.each<[string, Newest]>([
      ['a failed review', 'failed'],
      ['a review stopped at its cost cap', 'cost-capped'],
      ['no review at all', null],
      ['a complete review whose analysis errored', { status: 'complete', sectionsOk: false }],
    ])('🔴 %s with no reason: refused before anything is committed', async (_l, newest) => {
      const { approveRequest } = await import('../publish-request.service');
      await gateFixture(newest);
      await expect(
        approveRequest({
          publishRequestId: 'pubreq_1',
          reviewerUserId: 999,
          agentReviewRequired: true,
        })
      ).rejects.toThrow(OVERRIDE_REFUSAL);
      expect(mockForgejo.commitFiles).not.toHaveBeenCalled();
      expect(mockDbWrite.oauthClient.create).not.toHaveBeenCalled();
    });

    it.each([
      ['one character', 'x'],
      ['under the minimum once trimmed, padded past it', '     too short     '],
      ['whitespace only', '            '],
    ])(
      '🔴 a failed review with a reason that is %s: refused before anything is committed',
      async (_l, reason) => {
        const { approveRequest } = await import('../publish-request.service');
        await gateFixture('failed');
        await expect(
          approveRequest({
            publishRequestId: 'pubreq_1',
            reviewerUserId: 999,
            agentReviewRequired: true,
            agentReviewOverrideReason: reason,
          })
        ).rejects.toThrow(OVERRIDE_REFUSAL);
        expect(mockForgejo.commitFiles).not.toHaveBeenCalled();
      }
    );

    it('🔴 a running review is refused even with a reason', async () => {
      const { approveRequest } = await import('../publish-request.service');
      await gateFixture('running');
      await expect(
        approveRequest({
          publishRequestId: 'pubreq_1',
          reviewerUserId: 999,
          agentReviewRequired: true,
          agentReviewOverrideReason: REASON,
        })
      ).rejects.toThrow(
        'The agentic review is still running. Wait for it to finish, then approve.'
      );
      expect(mockForgejo.commitFiles).not.toHaveBeenCalled();
    });

    it('🔴 a failed review with a reason is refused while the override column is absent', async () => {
      const { approveRequest } = await import('../publish-request.service');
      await gateFixture('failed', false);
      await expect(
        approveRequest({
          publishRequestId: 'pubreq_1',
          reviewerUserId: 999,
          agentReviewRequired: true,
          agentReviewOverrideReason: REASON,
        })
      ).rejects.toThrow('unavailable until a database update is applied');
      expect(mockForgejo.commitFiles).not.toHaveBeenCalled();
    });

    it.each([
      ['a complete review', 'complete', true, undefined],
      ['a failed review with a reason', 'failed', true, REASON],
      ['a failed review where the lane is off', 'failed', false, undefined],
    ])('%s: not refused (reaches the commit)', async (_l, newest, required, reason) => {
      const { approveRequest } = await import('../publish-request.service');
      await gateFixture(newest);
      await expect(
        approveRequest({
          publishRequestId: 'pubreq_1',
          reviewerUserId: 999,
          agentReviewRequired: required,
          agentReviewOverrideReason: reason,
        })
      ).rejects.toThrow('SENTINEL: past the gate');
    });

    /** A full approve through finalise; returns the raw statements the transaction ran. */
    const fullApprove = async (
      newest: Newest,
      agentReviewOverrideReason?: string,
      atClaim: Newest = newest
    ) => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
      mockDbRead.appBlock.findFirst.mockResolvedValue({
        id: 'apb_existing',
        appId: 'oc_existing',
        repoUrl: 'https://forgejo.example/civitai-apps/hello',
        app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'] },
      });
      mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0' });
      mockDbWrite.$queryRaw.mockImplementation(primaryRead(newest) as never);
      const read = primaryRead(atClaim);
      const executed: { sql: string; values: unknown[] }[] = [];
      (mockDbWrite.$transaction as ReturnType<typeof vi.fn>).mockImplementation(
        async (cb: (tx: unknown) => Promise<unknown>) =>
          cb({
            ...mockDbWrite,
            $queryRaw: read,
            $executeRaw: async (strings: unknown, ...values: unknown[]) => {
              if (Array.isArray(strings)) executed.push({ sql: strings.join('?'), values });
              return 1;
            },
            $executeRawUnsafe: async () => 0,
          })
      );

      await approveRequest({
        publishRequestId: 'pubreq_1',
        reviewerUserId: 999,
        approvalNotes: 'Reviewed.',
        agentReviewRequired: true,
        agentReviewOverrideReason,
      });
      return executed;
    };

    it('an override approves, records its reason on the request (never in the approval notes) and logs a ModActivity row', async () => {
      const executed = await fullApprove('failed', `  ${REASON}  `);

      expect(mockDbWrite.appBlockPublishRequest.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ status: 'pending' }),
          data: expect.objectContaining({
            status: 'approved',
            approvalNotes: 'Reviewed.',
            agentReviewOverrideReason: REASON,
          }),
        })
      );
      const modActivity = executed.find((e) => e.sql.includes('INSERT INTO "ModActivity"'));
      expect(modActivity?.values).toEqual(
        expect.arrayContaining([999, 'publishRequest', 'publishRequestAgentReviewOverride'])
      );
      const details = modActivity?.values.find(
        (v): v is string => typeof v === 'string' && v.startsWith('{')
      );
      expect(JSON.parse(details ?? 'null')).toEqual({
        publishRequestId: 'pubreq_1',
        slug: expect.any(String),
      });
      expect(claimReleases()).toBe(1);
    });

    // The reason recorded is the one the claim's read accepted, not the earlier precheck's.
    it('🔴 records the override when the review failed only by the time of the claim', async () => {
      const executed = await fullApprove('complete', REASON, 'failed');
      expect(mockDbWrite.appBlockPublishRequest.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ agentReviewOverrideReason: REASON }),
        })
      );
      expect(executed.some((e) => e.values.includes('publishRequestAgentReviewOverride'))).toBe(
        true
      );
    });

    it('🔴 records no override when the review completed by the time of the claim', async () => {
      const executed = await fullApprove('failed', REASON, 'complete');
      const update = mockDbWrite.appBlockPublishRequest.updateMany.mock.calls.find(
        (c) => (c[0] as { data?: { status?: string } }).data?.status === 'approved'
      );
      expect(update).toBeDefined();
      expect(Object.keys((update![0] as { data: object }).data)).not.toContain(
        'agentReviewOverrideReason'
      );
      expect(executed.some((e) => e.values.includes('publishRequestAgentReviewOverride'))).toBe(
        false
      );
    });

    it('🔴 a complete review approves without naming the override column or logging an override', async () => {
      const executed = await fullApprove('complete');
      const update = mockDbWrite.appBlockPublishRequest.updateMany.mock.calls.find(
        (c) => (c[0] as { data?: { status?: string } }).data?.status === 'approved'
      );
      expect(update).toBeDefined();
      // Naming the column fails every approve while its hand-applied migration is unapplied.
      expect(Object.keys((update![0] as { data: object }).data)).not.toContain(
        'agentReviewOverrideReason'
      );
      expect(executed.some((e) => e.values.includes('publishRequestAgentReviewOverride'))).toBe(
        false
      );
    });
  });

  it('rejects when the request id does not exist', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(null);
    await expect(
      approveRequest({ publishRequestId: 'pubreq_missing', reviewerUserId: 999 })
    ).rejects.toThrow(/not found/);
  });

  // C-3 fix verification — two parallel first-version approves for the same
  // slug. Pre-fix, both would create distinct OauthClient + AppBlock rows
  // because the appId was freshly generated each call. Post-fix, the
  // deterministic OauthClient.id (`appblk-<slug>`) means the second create
  // hits a unique constraint (P2002); we catch and fall through to the
  // existing row. Net: one OauthClient + one AppBlock for one slug, even
  // under racing approvers.
  it('FIX (C-3): second concurrent approve dedupes on the deterministic OauthClient id', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue(null); // both observe no existing
    mockBundleBuffer.current = await makeValidBundle();

    // First approve succeeds end-to-end.
    await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

    // Re-arm DB reads for the second approver. appBlock.findFirst is
    // called twice in the first-version path: once for the isFirstVersion
    // check (race-window null), and once inside the appBlock.create
    // P2002-catch (returns the row approver-1 inserted). Order matters —
    // mockResolvedValueOnce queue is consumed in registration order.
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst
      .mockResolvedValueOnce(null) // isFirstVersion check: still race-window null
      .mockResolvedValueOnce({ id: 'apb_first' }); // catch recovery: approver-1's row

    // Simulate the unique-constraint violation that Postgres would raise
    // on the second OauthClient.create with the same deterministic id.
    const p2002 = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    mockDbWrite.oauthClient.create.mockRejectedValueOnce(p2002);
    // The post-P2002 lookup returns the row from approver-1.
    mockDbWrite.oauthClient.findUnique.mockResolvedValueOnce({ id: 'appblk-hello' });
    // AppBlock.create for the second approver also hits the (appId,blockId)
    // unique constraint and falls through to findFirst.
    mockDbWrite.appBlock.create.mockRejectedValueOnce(p2002);

    await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 998 });

    // Both creates were ATTEMPTED twice (call count), but only one of each
    // materialized (the second was caught + recovered).
    expect(mockDbWrite.oauthClient.create).toHaveBeenCalledTimes(2);
    expect(mockDbWrite.appBlock.create).toHaveBeenCalledTimes(2);
    expect(mockDbWrite.oauthClient.findUnique).toHaveBeenCalled();
    // The second approver UPDATEs the existing AppBlock (refreshes manifest)
    // instead of inserting a new one — converges to a consistent state.
    expect(mockDbWrite.appBlock.update).toHaveBeenCalled();
  });

  // C-2 fix verification — retry safety. A failed first attempt followed by
  // a second attempt converges to a single OauthClient + AppBlock, instead
  // of accumulating orphans.
  it('FIX (C-2): retry after Forgejo failure dedupes via deterministic OauthClient id', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);
    mockBundleBuffer.current = await makeValidBundle();

    // Attempt 1: OauthClient.create succeeds, then Forgejo blows up.
    mockForgejo.createRepoFromTemplate.mockRejectedValueOnce(new Error('Forgejo 503'));
    await expect(
      approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
    ).rejects.toThrow(/Forgejo 503/);
    expect(mockDbWrite.oauthClient.create).toHaveBeenCalledTimes(1);

    // Attempt 2: same request, Forgejo now healthy. The second
    // OauthClient.create hits the (deterministic) id again → P2002 →
    // catch → findUnique returns the orphan → continue.
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);
    const p2002 = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    mockDbWrite.oauthClient.create.mockRejectedValueOnce(p2002);
    mockDbWrite.oauthClient.findUnique.mockResolvedValueOnce({ id: 'appblk-hello' });

    const result = await approveRequest({
      publishRequestId: 'pubreq_1',
      reviewerUserId: 999,
    });

    expect(result.isFirstVersion).toBe(true);
    expect(result.forgejoCommitSha).toBe('commit_sha_abc');
    // No orphan accumulation: only one OauthClient materialized despite two
    // calls, and one AppBlock from the second attempt.
    expect(mockDbWrite.oauthClient.create).toHaveBeenCalledTimes(2);
    expect(mockDbWrite.appBlock.create).toHaveBeenCalledTimes(1);
    expect(mockForgejo.commitFiles).toHaveBeenCalledTimes(1);
    expect(decisionWrites('approved')).toHaveLength(1);
  });

  // C-3 fix verification — the DB-level UNIQUE on app_blocks(block_id)
  // (migration 20260528210000_w1_uniqueness_constraints) is the
  // belt-and-suspenders layer beneath the C-2 deterministic-id dedup.
  // Models the scenario where the OauthClient layer is somehow bypassed
  // (e.g. legacy data path with a non-deterministic appId) but block_id
  // is still already taken: the AppBlock INSERT trips P2002 and the
  // recovery path falls through to the existing row.
  it('FIX (C-3): AppBlock create with block_id collision falls through to existing row', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    // appBlock.findFirst is called twice in the first-version path: once
    // for isFirstVersion (returns null = first version), then again inside
    // the AppBlock.create P2002 catch (returns the colliding row).
    mockDbRead.appBlock.findFirst
      .mockResolvedValueOnce(null) // isFirstVersion check
      .mockResolvedValueOnce({ id: 'apb_collision' }); // catch recovery
    mockBundleBuffer.current = await makeValidBundle();

    // OauthClient.create succeeds (test isolates the block_id constraint).
    // AppBlock.create trips the new DB constraint on its first try.
    const p2002 = Object.assign(new Error('app_blocks_block_id_unique violation'), {
      code: 'P2002',
    });
    mockDbWrite.appBlock.create.mockRejectedValueOnce(p2002);

    const result = await approveRequest({
      publishRequestId: 'pubreq_1',
      reviewerUserId: 999,
    });

    expect(result.isFirstVersion).toBe(true);
    expect(result.appBlockId).toBe('apb_collision');
    // Two appBlock.update calls: (1) the P2002 recovery path refreshes the
    // existing AppBlock's manifest so the row converges to the new content,
    // then (2) step 6 stamps current_version_sha = the committed sha.
    expect(mockDbWrite.appBlock.update).toHaveBeenCalledTimes(2);
    const shaStamp = mockDbWrite.appBlock.update.mock.calls.find(
      (c: any[]) => c[0]?.data?.currentVersionSha !== undefined
    );
    expect(shaStamp?.[0]).toMatchObject({
      where: { id: 'apb_collision' },
      data: { currentVersionSha: 'commit_sha_abc' },
    });
    expect(mockForgejo.commitFiles).toHaveBeenCalledOnce();
    expect(mockTriggerBuild).toHaveBeenCalledWith(
      expect.objectContaining({ sha: 'commit_sha_abc', appBlockId: 'apb_collision' })
    );
  });

  // C-2 fix verification — non-P2002 errors are NOT swallowed. If the
  // OauthClient create fails with anything else, we surface the error so
  // ops sees the real failure rather than silently continuing past a bug.
  it('FIX (C-2): non-P2002 errors on OauthClient.create are surfaced', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);

    mockDbWrite.oauthClient.create.mockRejectedValueOnce(new Error('connection refused'));

    await expect(
      approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
    ).rejects.toThrow(/connection refused/);
    expect(mockForgejo.createRepoFromTemplate).not.toHaveBeenCalled();
  });

  // H-4 fix — approveRequest now runs the same BlockManifestValidator the
  // git-push webhook runs, BEFORE any DB writes or Forgejo commit. A
  // manifest with a mismatched origin (or other webhook-rejectable shape)
  // is refused at approve time instead of leaving AppBlock.manifest
  // pointing at content the build chain will never accept.
  it('FIX (H-4): subsequent-version approve rejects when manifest fails validation', async () => {
    const { approveRequest } = await import('../publish-request.service');
    // iframe.src is platform-stamped before validation, so it can't be the
    // failure trigger anymore. Use a sandbox token disallowed for the
    // unverified trust tier (the gen-from-model 2026-05-29 incident shape) —
    // a webhook-rejectable manifest that survives canonical-src stamping.
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
      pendingRequest({
        manifest: manifest({
          iframe: { minHeight: 300, sandbox: 'allow-scripts allow-same-origin' },
        }),
      })
    );
    mockDbRead.appBlock.findFirst.mockResolvedValue({
      id: 'apb_existing',
      appId: 'oc_existing',
      repoUrl: 'https://forgejo.example/civitai-apps/hello',
      app: {
        allowedScopes: 33554431n,
        allowedOrigins: ['https://hello.civit.ai'],
      },
    });

    await expect(
      approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
    ).rejects.toThrow(/Invalid manifest — cannot approve/);

    // Defense in depth: NO writes to any of the four external systems.
    expect(mockDbWrite.appBlock.update).not.toHaveBeenCalled();
    expect(decisionWrites('approved')).toEqual([]);
    expect(mockForgejo.commitFiles).not.toHaveBeenCalled();
    expect(mockS3Send).not.toHaveBeenCalled();
  });

  // First-version variant: the OauthClient + AppBlock don't exist yet;
  // approveRequest must synthesise the AppContext using the values it
  // WOULD create (per-app subdomain + default allowedScopes) and run the
  // validator against that. Catches the gen-from-model 2026-05-29
  // incident shape (sandbox flag not allowed for trustTier=unverified)
  // before the OauthClient is even created.
  it('FIX (H-4): first-version approve rejects when manifest fails validation', async () => {
    const { approveRequest } = await import('../publish-request.service');
    // iframe.src is platform-stamped before validation; trigger the H-4 refusal
    // via a sandbox token disallowed for the unverified tier instead (a real
    // webhook-rejectable shape that canonical-src stamping does not fix).
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
      pendingRequest({
        manifest: manifest({
          iframe: { minHeight: 300, sandbox: 'allow-scripts allow-same-origin' },
        }),
      })
    );
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);

    await expect(
      approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
    ).rejects.toThrow(/Invalid manifest — cannot approve/);

    // No OauthClient, no Forgejo repo, no AppBlock row created.
    expect(mockDbWrite.oauthClient.create).not.toHaveBeenCalled();
    expect(mockForgejo.createRepoFromTemplate).not.toHaveBeenCalled();
    expect(mockForgejo.ensurePushWebhook).not.toHaveBeenCalled();
    expect(mockDbWrite.appBlock.create).not.toHaveBeenCalled();
    expect(mockForgejo.commitFiles).not.toHaveBeenCalled();
    expect(decisionWrites('approved')).toEqual([]);
  });

  // The oauth baseline-scope rule is NOT relaxed at approve (unlike the sensitive-scope and
  // `bugs` rules): a pending request with `auth: "oauth"` and no `user:read:self` is refused.
  it('approve refuses a pending auth "oauth" request that lacks user:read:self', async () => {
    const { approveRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
      pendingRequest({ manifest: manifest({ auth: 'oauth', scopes: ['models:read:self'] }) })
    );
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);

    await expect(
      approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
    ).rejects.toThrow(
      /Invalid manifest — cannot approve\..*auth "oauth" requires the user:read:self scope/
    );
    expect(mockDbWrite.oauthClient.create).not.toHaveBeenCalled();
    expect(decisionWrites('approved')).toEqual([]);
  });

  // ---- W13: onsite AppListing auto-create-on-approve ----------------------
  //
  // approveRequest now mints the store-facing onsite `AppListing` (idempotent,
  // keyed on appBlockId) right after the AppBlock row exists, so an approved app
  // shows on the `/apps` grid without a manual `backfillAppListings` run. It
  // reuses the SAME `mapAppBlockToListing` shape the backfill uses.
  describe('W13: onsite AppListing auto-create', () => {
    it('first-version approve creates the onsite listing with the correct fields', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle();

      const result = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      // Idempotency guard: checked for an existing listing by appBlockId first.
      expect(mockDbRead.appListing.findUnique).toHaveBeenCalledWith({
        where: { appBlockId: result.appBlockId },
        // `kind` is selected so the (3b-sync) re-sync can refuse to write
        // manifest copy onto an off-site listing (whose copy is author-supplied).
        select: { id: true, kind: true },
      });
      // Exactly one listing minted — onsite, approved, slug=blockId, appBlockId
      // set, name/contentRating derived from the manifest, owner = submitter.
      // A first-version AppBlock has no curation, so category/featured default.
      expect(mockDbWrite.appListing.create).toHaveBeenCalledTimes(1);
      const data = mockDbWrite.appListing.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        kind: 'onsite',
        slug: 'hello',
        name: 'Hello World',
        status: 'approved',
        contentRating: 'g',
        appBlockId: result.appBlockId,
        externalUrl: null,
        connectClientId: null,
        userId: 42,
        category: null,
        featured: false,
        featuredOrder: null,
        iconId: null,
        coverId: null,
      });
    });

    it('always mints an ONSITE listing (never offsite — the offsite flow is a separate service)', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle();

      await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      const data = mockDbWrite.appListing.create.mock.calls[0][0].data;
      expect(data.kind).toBe('onsite');
      expect(data.externalUrl).toBeNull();
      expect(data.connectClientId).toBeNull();
    });

    it('subsequent-version approve does NOT duplicate the listing, and re-syncs ONLY the manifest-governed scalars', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        pendingRequest({ manifest: manifest({ version: '0.2.0' }) })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue({
        id: 'apb_existing',
        appId: 'oc_existing',
        repoUrl: 'https://forgejo.example/civitai-apps/hello',
        app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'] },
      });
      // A listing already exists (minted on the first approve; a mod may since
      // have set category/featured). The guard must never CREATE a second one —
      // and the (3b-sync) re-sync must touch ONLY the manifest-governed scalars.
      mockDbRead.appListing.findUnique.mockResolvedValue({ id: 'apl_existing', kind: 'onsite' });
      // The (3b-sync) re-sync runs FIRST and matches the row; the later
      // (3b-reset) restore keeps the default 0 (no reset is in flight here).
      mockDbWrite.appListing.updateMany.mockResolvedValueOnce({ count: 1 });
      mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0' });

      const result = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      expect(result.appBlockId).toBe('apb_existing');
      expect(mockDbRead.appListing.findUnique).toHaveBeenCalledWith({
        where: { appBlockId: 'apb_existing' },
        select: { id: true, kind: true },
      });
      // Never a second listing for the same app.
      expect(mockDbWrite.appListing.create).not.toHaveBeenCalled();
      // The approve DOES update the existing listing — but ONLY the
      // manifest-governed scalars. Curated / mod-owned columns
      // (iconId/coverId/featured/featuredOrder/contentRating/status/slug) must
      // never appear in the payload; asserting the exact key set is what stops a
      // future edit from widening this write into a clobber.
      // `sourceRepoUrl` joined the set with the source-repository feature: it is
      // manifest-governed on exactly the same terms, so it MUST re-sync (this
      // fixture's manifest declares none, so it re-syncs as null).
      const syncCalls = mockDbWrite.appListing.updateMany.mock.calls.filter(
        (c: { data?: Record<string, unknown> }[]) => c[0]?.data != null && !('status' in c[0].data) // exclude the (3b-reset) status flip
      );
      expect(syncCalls).toHaveLength(1);
      expect(Object.keys(syncCalls[0][0].data).sort()).toEqual([
        'category',
        'description',
        'name',
        'sourceRepoUrl',
        'tagline',
      ]);
      // The approve itself still completes (build triggered, request finalised).
      expect(mockForgejo.commitFiles).toHaveBeenCalledOnce();
      expect(mockTriggerBuild).toHaveBeenCalledOnce();
    });

    it('transition case: subsequent-version approve with NO prior listing mints one mirroring the AppBlock curation + owner (not the current submitter)', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        // This version submitted by user 42…
        pendingRequest({ manifest: manifest({ version: '0.2.0' }), submittedByUserId: 42 })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue({
        id: 'apb_existing',
        appId: 'oc_existing',
        repoUrl: 'https://forgejo.example/civitai-apps/hello',
        app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'] },
      });
      // No listing yet (app approved BEFORE this feature; never backfilled).
      mockDbRead.appListing.findUnique.mockResolvedValue(null);
      // …but the AppBlock carries mod curation + its ORIGINAL owner (7 ≠ 42).
      mockDbWrite.appBlock.findUnique.mockImplementation(
        async (args: { where: { id: string } }) => ({
          id: args.where.id,
          blockId: 'hello',
          manifest: manifest({ version: '0.2.0' }),
          contentRating: 'g',
          category: 'productivity',
          featured: true,
          featuredOrder: 3,
          externalUrl: null,
          app: { userId: 7 },
        })
      );
      mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0' });

      await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      expect(mockDbWrite.appListing.create).toHaveBeenCalledTimes(1);
      const data = mockDbWrite.appListing.create.mock.calls[0][0].data;
      expect(data).toMatchObject({
        kind: 'onsite',
        appBlockId: 'apb_existing',
        category: 'productivity',
        featured: true,
        featuredOrder: 3,
        userId: 7, // the app owner, faithfully mirrored — NOT the submitter (42)
      });
    });

    it('absorbs a concurrent create (P2002) — approve still succeeds end-to-end', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle();
      // Race: findUnique saw no listing, but the create loses to a concurrent
      // approve/backfill → P2002. Treated as a no-op skip, not a failure.
      mockDbRead.appListing.findUnique.mockResolvedValue(null);
      const p2002 = Object.assign(new Error('Unique constraint failed on appBlockId'), {
        code: 'P2002',
      });
      mockDbWrite.appListing.create.mockRejectedValueOnce(p2002);

      const result = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      // The P2002 did NOT abort the approve — commit, request-finalise, and build
      // all still ran.
      expect(result.forgejoCommitSha).toBe('commit_sha_abc');
      expect(mockForgejo.commitFiles).toHaveBeenCalledOnce();
      expect(decisionWrites('approved')).toHaveLength(1);
      expect(mockTriggerBuild).toHaveBeenCalledOnce();
    });

    // TRANSACTION-BOUNDARY coverage. approveRequest is NOT a DB transaction (it
    // interleaves Forgejo/MinIO/Tekton I/O), so there is no literal rollback. The
    // listing is a CONVENIENCE and must NEVER gate the approve/deploy: a non-P2002
    // listing-create failure is logged and the approve CONTINUES. Idempotency
    // (skip-if-exists + P2002-absorb) means a retry never duplicates it.
    it('tx-boundary: a non-P2002 listing-create error does NOT abort the approve — commit/finalise/build still run, listing simply absent (backfill-recoverable)', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle();
      mockDbWrite.appListing.create.mockRejectedValueOnce(
        new Error('app_listings content_rating check violation')
      );

      const result = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      // The listing create was attempted and failed…
      expect(mockDbWrite.appListing.create).toHaveBeenCalledTimes(1);
      // …but the approve proceeded end-to-end: commit, request-finalise, build.
      expect(result.forgejoCommitSha).toBe('commit_sha_abc');
      expect(mockDbWrite.appBlock.create).toHaveBeenCalledOnce();
      expect(mockForgejo.commitFiles).toHaveBeenCalledOnce();
      expect(decisionWrites('approved')).toHaveLength(1);
      expect(mockTriggerBuild).toHaveBeenCalledOnce();
    });

    // The specific owner-deleted class the audit flagged: the AppBlock's owner
    // (OauthClient userId, which can differ from the submitter) deleted their
    // account → user_id FK violation on the listing insert. This must NOT wedge
    // the app's deploy forever — approve still succeeds, no listing minted.
    it('owner-deleted class: a user_id FK violation on the listing insert never blocks the deploy (approve succeeds, no listing)', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle();
      // Prisma P2003 = FK constraint failed (the deleted-owner user_id FK).
      const fkErr = Object.assign(new Error('Foreign key constraint failed on user_id'), {
        code: 'P2003',
      });
      mockDbWrite.appListing.create.mockRejectedValueOnce(fkErr);

      const result = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      expect(result.isFirstVersion).toBe(true);
      expect(result.forgejoCommitSha).toBe('commit_sha_abc');
      expect(mockTriggerBuild).toHaveBeenCalledOnce();
      expect(decisionWrites('approved')).toHaveLength(1);
    });

    it('tx-boundary: listing is created once and survives a mid-flow commit failure without duplication on re-approve (retry convergence)', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle();

      // Attempt 1: listing IS created (no existing), THEN commitFiles fails, so
      // the approve throws with the request still 'pending' (never finalised).
      mockForgejo.commitFiles.mockRejectedValueOnce(new Error('Forgejo 503 on commit'));
      await expect(
        approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
      ).rejects.toThrow(/Forgejo 503/);
      expect(mockDbWrite.appListing.create).toHaveBeenCalledTimes(1);

      // Attempt 2: the SAME still-pending request. OauthClient + AppBlock creates
      // P2002-recover to the existing rows (deterministic-id retry model), and the
      // listing now exists so the idempotency guard SKIPS it.
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
      mockDbRead.appBlock.findFirst
        .mockResolvedValueOnce(null) // isFirstVersion check (race-window null)
        .mockResolvedValueOnce({ id: 'apb_first' }); // AppBlock.create P2002 recovery
      const p2002 = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
      mockDbWrite.oauthClient.create.mockRejectedValueOnce(p2002);
      mockDbWrite.oauthClient.findUnique.mockResolvedValueOnce({ id: 'appblk-hello' });
      mockDbWrite.appBlock.create.mockRejectedValueOnce(p2002);
      mockDbRead.appListing.findUnique.mockResolvedValue({ id: 'apl_test_1' }); // now exists

      const result = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 998 });
      expect(result.forgejoCommitSha).toBe('commit_sha_abc');
      // Still exactly ONE listing create across BOTH approves — no duplicate.
      expect(mockDbWrite.appListing.create).toHaveBeenCalledTimes(1);
    });
  });

  // ---- W13: category-on-approve ------------------------------------------
  //
  // approveRequest now copies a VALIDATED manifest `category` onto
  // AppBlock.category so it flows to the auto-created (3b) store listing —
  // WITHOUT touching (3b) or the mapper (they already read AppBlock.category).
  // It's a targeted, NO-CLOBBER `updateMany` gated on `category: null`, run at
  // the PRIMARY right before the (3b) re-read (read-your-writes), so a mod's
  // curated category is never overridden and a manifest with no category leaves
  // the column null.
  describe('W13: category-on-approve (manifest category → AppBlock.category → listing)', () => {
    // Simulate the DB row's category column with no-clobber `updateMany`
    // (category set ONLY when currently null) feeding the (3b) findUnique
    // re-read — so the listing-create assertion is genuinely end-to-end, not a
    // tautology. `initial` is whatever category the row already carries.
    function simulateCategoryPersistence(initial: string | null) {
      const state: { category: string | null } = { category: initial };
      mockDbWrite.appBlock.updateMany.mockImplementation(
        async (args: { where: { category: unknown }; data: { category?: string } }) => {
          // Mirror the SQL `WHERE category IS NULL` gate: only set when null.
          if (state.category === null && typeof args.data.category === 'string') {
            state.category = args.data.category;
            return { count: 1 };
          }
          return { count: 0 };
        }
      );
      mockDbWrite.appBlock.findUnique.mockImplementation(
        async (args: { where: { id: string } }) => ({
          id: args.where.id,
          blockId: 'hello',
          manifest: manifest(),
          contentRating: 'g',
          category: state.category,
          featured: false,
          featuredOrder: null,
          externalUrl: null,
          app: { userId: 42 },
        })
      );
      return state;
    }

    it('first-version approve with a manifest category sets AppBlock.category (no-clobber gate) and the listing mirrors it', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        pendingRequest({ manifest: manifest({ category: 'generation' }) })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle({ category: 'generation' });
      const state = simulateCategoryPersistence(null);

      const result = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      // The category-set is a targeted, no-clobber updateMany gated on category=null.
      expect(mockDbWrite.appBlock.updateMany).toHaveBeenCalledWith({
        where: { id: result.appBlockId, category: null },
        data: { category: 'generation' },
      });
      expect(state.category).toBe('generation');
      // End-to-end: the auto-created onsite listing is categorised from the manifest.
      expect(mockDbWrite.appListing.create).toHaveBeenCalledTimes(1);
      const data = mockDbWrite.appListing.create.mock.calls[0][0].data;
      expect(data.category).toBe('generation');
    });

    it('no-clobber: a moderator-curated category is NOT overridden by a re-approve whose manifest declares a different one', async () => {
      const { approveRequest } = await import('../publish-request.service');
      // Subsequent-version approve; the manifest declares 'games'…
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        pendingRequest({ manifest: manifest({ version: '0.2.0', category: 'games' }) })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue({
        id: 'apb_existing',
        appId: 'oc_existing',
        repoUrl: 'https://forgejo.example/civitai-apps/hello',
        app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'] },
      });
      // …but the row already carries the moderator's curated 'utility'. Use the
      // transition case (no prior listing) so a listing IS minted and we can
      // assert its category faithfully mirrors the curated value, not 'games'.
      mockDbRead.appListing.findUnique.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle({ version: '0.2.0', category: 'games' });
      const state = simulateCategoryPersistence('utility');

      await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      // The updateMany still runs (manifest has a category) but its null-gate
      // matches 0 rows, so the curated value survives.
      expect(mockDbWrite.appBlock.updateMany).toHaveBeenCalledWith({
        where: { id: 'apb_existing', category: null },
        data: { category: 'games' },
      });
      expect(state.category).toBe('utility');
      const data = mockDbWrite.appListing.create.mock.calls[0][0].data;
      expect(data.category).toBe('utility');
    });

    it('manifest with NO category leaves AppBlock.category null (no updateMany, listing uncategorised)', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle();
      const state = simulateCategoryPersistence(null);

      await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      // No manifest category ⇒ the category-set is skipped entirely.
      expect(mockDbWrite.appBlock.updateMany).not.toHaveBeenCalled();
      expect(state.category).toBeNull();
      const data = mockDbWrite.appListing.create.mock.calls[0][0].data;
      expect(data.category).toBeNull();
    });

    it('tx-boundary: a transient category updateMany error does NOT abort the approve — commit/finalise/build still run, category simply unset (mirrors #3085 listing posture)', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        pendingRequest({ manifest: manifest({ category: 'generation' }) })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle({ category: 'generation' });
      // The (3a) category-set hits a transient DB error. It FEEDS the convenience
      // listing, so — like the (3b) listing-create — it must log-and-continue,
      // never gate the approve/deploy.
      mockDbWrite.appBlock.updateMany.mockRejectedValueOnce(
        new Error('deadlock detected on app_blocks update')
      );
      // The (3b) re-read still returns a null category (the set never landed).
      mockDbWrite.appBlock.findUnique.mockImplementation(
        async (args: { where: { id: string } }) => ({
          id: args.where.id,
          blockId: 'hello',
          manifest: manifest(),
          contentRating: 'g',
          category: null,
          featured: false,
          featuredOrder: null,
          externalUrl: null,
          app: { userId: 42 },
        })
      );

      const result = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      // The category write was attempted and failed…
      expect(mockDbWrite.appBlock.updateMany).toHaveBeenCalledTimes(1);
      // …but the approve still COMPLETED end-to-end: commit + build + finalise.
      expect(result.forgejoCommitSha).toBe('commit_sha_abc');
      expect(mockForgejo.commitFiles).toHaveBeenCalledOnce();
      expect(mockTriggerBuild).toHaveBeenCalledOnce();
      // The listing is still minted (its own create didn't fail), just uncategorised.
      expect(mockDbWrite.appListing.create).toHaveBeenCalledTimes(1);
      const data = mockDbWrite.appListing.create.mock.calls[0][0].data;
      expect(data.category).toBeNull();
    });

    it('rejects an approve whose manifest declares an unknown category (validator gate)', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        pendingRequest({ manifest: manifest({ category: 'not-a-category' }) })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle({ category: 'not-a-category' });

      await expect(
        approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 })
      ).rejects.toThrow(/Invalid manifest — cannot approve/);
      // Pre-validation fails before any category write or listing-create.
      expect(mockDbWrite.appBlock.updateMany).not.toHaveBeenCalled();
      expect(mockDbWrite.appListing.create).not.toHaveBeenCalled();
    });
  });

  // ---- W4: per-app storage provisioning-on-approve -----------------------
  //
  // approveRequest now provisions the app's appsDb schema (kv / quota /
  // shared_kv / votes / counters / shared_kv_reports + triggers + role) at
  // approve — but ONLY when the approved manifest declares any `apps:storage:*`
  // scope — so a storage-declaring app has its datastore the moment it deploys,
  // without a manual `/api/admin/apps-storage-backfill` run. It reuses the SAME
  // `sanitizeAppSlug(blockId)` derivation the backfill uses, is idempotent
  // (CREATE ... IF NOT EXISTS DDL), and — like (3a)/(3b)/#3085/#3089 — it
  // log-and-continues on ANY error so provisioning can NEVER gate the deploy.
  describe('W4: storage provisioning-on-approve', () => {
    it('provisions the appsDb schema ONCE for a storage-declaring app with slug = sanitized blockId', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        pendingRequest({
          manifest: manifest({ scopes: ['apps:storage:read', 'apps:storage:write'] }),
        })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle({
        scopes: ['apps:storage:read', 'apps:storage:write'],
      });

      const result = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      // Provisioned exactly once, with the appBlockId of the freshly-created row
      // and the sanitized slug (blockId 'hello' → schema slug 'hello').
      expect(mockProvision).toHaveBeenCalledTimes(1);
      expect(mockProvision).toHaveBeenCalledWith({ appBlockId: result.appBlockId, slug: 'hello' });
      // The approve itself completed end-to-end.
      expect(result.forgejoCommitSha).toBe('commit_sha_abc');
      expect(mockTriggerBuild).toHaveBeenCalledOnce();
    });

    it('provisions for a SHARED-storage-only app (apps:storage:shared:*)', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        pendingRequest({ manifest: manifest({ scopes: ['apps:storage:shared:read'] }) })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle({ scopes: ['apps:storage:shared:read'] });

      const result = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      expect(mockProvision).toHaveBeenCalledTimes(1);
      expect(mockProvision).toHaveBeenCalledWith({ appBlockId: result.appBlockId, slug: 'hello' });
    });

    it('derives the schema slug from the blockId via sanitizeAppSlug (hyphens → underscores)', async () => {
      const { approveRequest } = await import('../publish-request.service');
      // blockId 'my-cool-app' → appsDb schema slug 'my_cool_app' (hyphens folded).
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        pendingRequest({
          slug: 'my-cool-app',
          manifest: manifest({ blockId: 'my-cool-app', scopes: ['apps:storage:write'] }),
        })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle({
        blockId: 'my-cool-app',
        scopes: ['apps:storage:write'],
      });

      const result = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      expect(mockProvision).toHaveBeenCalledWith({
        appBlockId: result.appBlockId,
        slug: 'my_cool_app',
      });
    });

    it('does NOT provision a non-storage app (declares only ai:write:budgeted)', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        pendingRequest({ manifest: manifest({ scopes: ['ai:write:budgeted'] }) })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle({ scopes: ['ai:write:budgeted'] });

      const result = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      // Gen-only app never touches the datastore → no empty 6-table schema minted.
      expect(mockProvision).not.toHaveBeenCalled();
      // …and the approve still completes normally.
      expect(result.forgejoCommitSha).toBe('commit_sha_abc');
      expect(mockTriggerBuild).toHaveBeenCalledOnce();
    });

    it('does NOT provision an app with no scopes at all (default manifest)', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pendingRequest());
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle();

      await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      expect(mockProvision).not.toHaveBeenCalled();
    });

    // TRANSACTION-BOUNDARY / log-and-continue coverage (mirrors the (3b)/(3a)
    // tx-boundary tests): provisioning is a side effect that must NEVER gate the
    // approve/deploy. A provision() throw is logged and the approve CONTINUES.
    it('tx-boundary: a provision() error does NOT abort the approve — commit/finalise/build still run (backfill-recoverable)', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        pendingRequest({ manifest: manifest({ scopes: ['apps:storage:read'] }) })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue(null);
      mockBundleBuffer.current = await makeValidBundle({ scopes: ['apps:storage:read'] });
      // The appsDb DDL fails (e.g. cnpg-cluster-apps briefly unavailable).
      mockProvision.mockRejectedValueOnce(new Error('cnpg-cluster-apps: connection refused'));

      const result = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      // The provision was attempted and failed…
      expect(mockProvision).toHaveBeenCalledTimes(1);
      // …but the approve proceeded end-to-end: AppBlock create, commit, finalise, build.
      expect(result.forgejoCommitSha).toBe('commit_sha_abc');
      expect(mockDbWrite.appBlock.create).toHaveBeenCalledOnce();
      expect(mockForgejo.commitFiles).toHaveBeenCalledOnce();
      expect(decisionWrites('approved')).toHaveLength(1);
      expect(mockTriggerBuild).toHaveBeenCalledOnce();
    });

    it('idempotency: a subsequent-version re-approve provisions again (safe — CREATE ... IF NOT EXISTS)', async () => {
      const { approveRequest } = await import('../publish-request.service');
      mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
        pendingRequest({
          manifest: manifest({ version: '0.2.0', scopes: ['apps:storage:read'] }),
        })
      );
      mockDbRead.appBlock.findFirst.mockResolvedValue({
        id: 'apb_existing',
        appId: 'oc_existing',
        repoUrl: 'https://forgejo.example/civitai-apps/hello',
        app: { allowedScopes: 33554431n, allowedOrigins: ['https://hello.civit.ai'] },
      });
      mockBundleBuffer.current = await makeValidBundle({
        version: '0.2.0',
        scopes: ['apps:storage:read'],
      });

      const result = await approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });

      // Re-runs the idempotent DDL against the EXISTING app block's id + slug.
      expect(result.appBlockId).toBe('apb_existing');
      expect(mockProvision).toHaveBeenCalledTimes(1);
      expect(mockProvision).toHaveBeenCalledWith({ appBlockId: 'apb_existing', slug: 'hello' });
    });
  });
});

// ---- rejectRequest ---------------------------------------------------------

describe('rejectRequest', () => {
  it('🔴 rejecting a request leaves the app review holds open', async () => {
    runTransactionsOnWriteMock();
    const { rejectRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_x',
      slug: 'held-app',
      status: 'pending',
    });
    await rejectRequest({
      publishRequestId: 'pubreq_x',
      reviewerUserId: 999,
      rejectionReason: 'manifest contentRating mismatch',
    });
    expect(decisionWrites('rejected')).toHaveLength(1);
    expect(holdWrites()).toEqual([]);
  });

  // RESUBMIT REPLACES: its author replaced (or withdrew) the version after the moderator's page
  // read it. The reject's write is a compare-and-set on `pending`: nothing follows it.
  it('🔴 a version no longer pending (replaced meanwhile) is not rejected: refused, no notice, no teardown', async () => {
    const { rejectRequest } = await import('../publish-request.service');
    const { notifications } = await import('~/server/notifications/client');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_x',
      status: 'pending',
      deployState: 'preview-live',
      slug: 'hello',
      version: '0.1.0',
      manifest: { name: 'Hello' },
      submittedByUserId: 42,
      fileSummary: {},
    });
    mockDbWrite.appBlockPublishRequest.updateMany.mockResolvedValue({ count: 0 });
    mockDeleteReviewResources.mockClear();
    vi.mocked(notifications.createNotification).mockClear();
    await expect(
      rejectRequest({
        publishRequestId: 'pubreq_x',
        reviewerUserId: 999,
        rejectionReason: 'manifest contentRating mismatch',
      })
    ).rejects.toThrow(/no longer waiting for review/);
    expect(decisionWrites('rejected')[0]![0].where).toEqual({ id: 'pubreq_x', status: 'pending' });
    await new Promise((r) => setTimeout(r, 0));
    expect(vi.mocked(notifications.createNotification)).not.toHaveBeenCalled();
    expect(mockDeleteReviewResources).not.toHaveBeenCalled();
  });

  it('happy path moves pending → rejected with reason', async () => {
    const { rejectRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_x',
      status: 'pending',
    });
    await rejectRequest({
      publishRequestId: 'pubreq_x',
      reviewerUserId: 999,
      rejectionReason: 'manifest contentRating mismatch — please file as adult',
    });
    const updateArg = decisionWrites('rejected')[0]![0];
    expect(updateArg.data.status).toBe('rejected');
    expect(updateArg.data.reviewedByUserId).toBe(999);
    expect(updateArg.data.rejectionReason).toBe(
      'manifest contentRating mismatch — please file as adult'
    );
    expect(updateArg.data.reviewedAt).toBeInstanceOf(Date);
  });

  it('trims the rejection reason', async () => {
    const { rejectRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_x',
      status: 'pending',
    });
    await rejectRequest({
      publishRequestId: 'pubreq_x',
      reviewerUserId: 999,
      rejectionReason: '   short but valid here   ',
    });
    const updateArg = decisionWrites('rejected')[0]![0];
    expect(updateArg.data.rejectionReason).toBe('short but valid here');
  });

  it('rejects reasons shorter than the shared min (3) after trim', async () => {
    const { rejectRequest } = await import('../publish-request.service');
    await expect(
      rejectRequest({
        publishRequestId: 'pubreq_x',
        reviewerUserId: 999,
        rejectionReason: '  no  ',
      })
    ).rejects.toThrow(/at least 3 characters/);
  });

  it('rejects reasons longer than 2000 characters', async () => {
    const { rejectRequest } = await import('../publish-request.service');
    await expect(
      rejectRequest({
        publishRequestId: 'pubreq_x',
        reviewerUserId: 999,
        rejectionReason: 'x'.repeat(2001),
      })
    ).rejects.toThrow(/at most 2000/);
  });

  it('rejects when request is not pending', async () => {
    const { rejectRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue({
      id: 'pubreq_x',
      status: 'approved',
    });
    await expect(
      rejectRequest({
        publishRequestId: 'pubreq_x',
        reviewerUserId: 999,
        rejectionReason: 'manifest contentRating mismatch — adult content not labeled',
      })
    ).rejects.toThrow(/cannot reject a request in status approved/);
  });

  it('rejects when request not found', async () => {
    const { rejectRequest } = await import('../publish-request.service');
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(null);
    await expect(
      rejectRequest({
        publishRequestId: 'pubreq_x',
        reviewerUserId: 999,
        rejectionReason: 'manifest contentRating mismatch — adult content not labeled',
      })
    ).rejects.toThrow(/not found/);
  });
});

// ---- backfillPublishRequest -----------------------------------------------

describe('backfillPublishRequest', () => {
  beforeEach(() => {
    mockForgejo.getRepo.mockResolvedValue({
      id: 1,
      name: 'hello',
      full_name: 'civitai-apps/hello',
      html_url: 'https://forgejo.example/civitai-apps/hello',
      clone_url: '',
      ssh_url: '',
      default_branch: 'main',
    });
  });

  it('happy path: pulls Forgejo state into a fresh bundle and inserts an approved row', async () => {
    const { backfillPublishRequest } = await import('../publish-request.service');
    mockDbRead.appBlock.findFirst.mockResolvedValue({
      id: 'apb_existing',
      appId: 'oc_existing',
      manifest: manifest(),
      version: '0.1.0',
      currentVersionSha: 'sha_in_repo',
      app: { userId: 42 },
    });
    mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue(null); // not already backfilled
    mockForgejo.listRepoTreeAtRef.mockResolvedValue(
      new Map([
        ['block.manifest.json', 'blob1'],
        ['index.html', 'blob2'],
      ])
    );
    mockForgejo.getBlobContent.mockImplementation(async (_slug: string, sha: string) => {
      if (sha === 'blob1') return Buffer.from(JSON.stringify(manifest()));
      return Buffer.from('<!doctype html>');
    });

    const result = await backfillPublishRequest({
      slug: 'hello',
      reviewerUserId: 999,
    });

    expect(result.fileCount).toBe(2);
    expect(result.appBlockId).toBe('apb_existing');
    expect(result.forgejoCommitSha).toBe('sha_in_repo');

    // A row was inserted with status='approved' and ownership attribution to the
    // original app owner (not the mod running the backfill).
    const createArg = mockDbWrite.appBlockPublishRequest.create.mock.calls[0][0].data;
    expect(createArg.status).toBe('approved');
    expect(createArg.submittedByUserId).toBe(42);
    expect(createArg.reviewedByUserId).toBe(999);
    expect(createArg.forgejoCommitSha).toBe('sha_in_repo');
  });

  it('stores a padded tagline/repository from the repo manifest trimmed', async () => {
    const { backfillPublishRequest } = await import('../publish-request.service');
    mockDbRead.appBlock.findFirst.mockResolvedValue({
      id: 'apb_existing',
      appId: 'oc_existing',
      manifest: manifest(),
      version: '0.1.0',
      currentVersionSha: 'sha_in_repo',
      app: { userId: 42 },
    });
    mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue(null);
    mockForgejo.listRepoTreeAtRef.mockResolvedValue(
      new Map([
        ['block.manifest.json', 'blob1'],
        ['index.html', 'blob2'],
      ])
    );
    mockForgejo.getBlobContent.mockImplementation(async (_slug: string, sha: string) => {
      if (sha === 'blob1') return Buffer.from(JSON.stringify(manifest(paddedStrings())));
      return Buffer.from('<!doctype html>');
    });

    await backfillPublishRequest({ slug: 'hello', reviewerUserId: 999 });

    expect(mockDbWrite.appBlockPublishRequest.create).toHaveBeenCalledTimes(1);
    expectTrimmedStrings(mockDbWrite.appBlockPublishRequest.create.mock.calls[0][0].data.manifest);
  });

  it('idempotent: re-running with the same Forgejo HEAD returns the existing row', async () => {
    const { backfillPublishRequest } = await import('../publish-request.service');
    mockDbRead.appBlock.findFirst.mockResolvedValue({
      id: 'apb_existing',
      appId: 'oc_existing',
      manifest: manifest(),
      version: '0.1.0',
      currentVersionSha: 'sha_in_repo',
      app: { userId: 42 },
    });
    mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue({
      id: 'pubreq_already_backfilled',
      appBlockId: 'apb_existing',
      bundleSizeBytes: 12345n,
    });
    mockForgejo.listRepoTreeAtRef.mockResolvedValue(new Map([['block.manifest.json', 'blob1']]));
    mockForgejo.getBlobContent.mockResolvedValue(Buffer.from(JSON.stringify(manifest())));

    const result = await backfillPublishRequest({
      slug: 'hello',
      reviewerUserId: 999,
    });

    expect(result.publishRequestId).toBe('pubreq_already_backfilled');
    expect(mockDbWrite.appBlockPublishRequest.create).not.toHaveBeenCalled();
  });

  it('throws when the AppBlock row is missing', async () => {
    const { backfillPublishRequest } = await import('../publish-request.service');
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);
    await expect(backfillPublishRequest({ slug: 'hello', reviewerUserId: 999 })).rejects.toThrow(
      /nothing to backfill/
    );
  });

  // M-4 regression — empty Forgejo repo throws the opaque "bundle is empty"
  // error from extractBundleMetadata; should be flipped when a friendlier
  // error message is added.
  it('REGRESSION (M-4): empty Forgejo repo throws opaque "empty bundle" error', async () => {
    const { backfillPublishRequest } = await import('../publish-request.service');
    mockDbRead.appBlock.findFirst.mockResolvedValue({
      id: 'apb_existing',
      appId: 'oc_existing',
      manifest: manifest(),
      version: '0.1.0',
      currentVersionSha: 'sha_in_repo',
      app: { userId: 42 },
    });
    mockDbRead.appBlockPublishRequest.findFirst.mockResolvedValue(null);
    mockForgejo.listRepoTreeAtRef.mockResolvedValue(new Map());

    await expect(backfillPublishRequest({ slug: 'hello', reviewerUserId: 999 })).rejects.toThrow(
      /empty/
    );
  });
});

// ---- reconstructBundleFromForgejo ------------------------------------------

describe('reconstructBundleFromForgejo', () => {
  it('builds a non-empty ZIP Buffer from the repo tree + blobs at the ref', async () => {
    const { reconstructBundleFromForgejo } = await import('../publish-request.service');
    mockForgejo.listRepoTreeAtRef.mockResolvedValue(
      new Map([
        ['block.manifest.json', 'blobM'],
        ['index.html', 'blobH'],
      ])
    );
    mockForgejo.getBlobContent.mockImplementation(async (_slug: string, sha: string) => {
      if (sha === 'blobM') return Buffer.from(JSON.stringify(manifest()));
      return Buffer.from('<!doctype html>');
    });

    const buf = await reconstructBundleFromForgejo('hello', 'pushsha123');

    // Resolved the tree at the exact ref (sha), not a branch.
    expect(mockForgejo.listRepoTreeAtRef).toHaveBeenCalledWith('hello', 'pushsha123');
    expect(Buffer.isBuffer(buf)).toBe(true);
    expect(buf.length).toBeGreaterThan(0);

    // The reconstructed ZIP round-trips to the expected file set.
    const zip = await JSZip.loadAsync(buf);
    expect(Object.keys(zip.files).sort()).toEqual(['block.manifest.json', 'index.html']);
  });

  it('is deterministic — identical repo state yields byte-identical bytes', async () => {
    const { reconstructBundleFromForgejo } = await import('../publish-request.service');
    // Tree entry order is reversed between the two runs to prove the helper
    // sorts entries (so Forgejo ordering can't change the resulting bytes).
    mockForgejo.getBlobContent.mockImplementation(async (_slug: string, sha: string) => {
      if (sha === 'blobM') return Buffer.from(JSON.stringify(manifest()));
      return Buffer.from('<!doctype html>');
    });

    mockForgejo.listRepoTreeAtRef.mockResolvedValueOnce(
      new Map([
        ['block.manifest.json', 'blobM'],
        ['index.html', 'blobH'],
      ])
    );
    const a = await reconstructBundleFromForgejo('hello', 'pushsha123');

    mockForgejo.listRepoTreeAtRef.mockResolvedValueOnce(
      new Map([
        ['index.html', 'blobH'],
        ['block.manifest.json', 'blobM'],
      ])
    );
    const b = await reconstructBundleFromForgejo('hello', 'pushsha123');

    expect(a.equals(b)).toBe(true);
  });
});

// ---- readRequestBundle -----------------------------------------------------
//
// The one reader of a publish request's bytes (approve, the review screenshots and diff, the
// pending-bundle load). A wrong branch here ships or shows the wrong version's code.

describe('readRequestBundle', () => {
  const s3Gets = () =>
    mockS3Send.mock.calls
      .map((c) => c[0])
      .filter((cmd) => cmd?.constructor?.name === 'GetObjectCommand')
      .map((cmd) => (cmd as { input: { Key?: string } }).input.Key);

  it('a ZIP submit reads its stored object, even when the row also carries a sha', async () => {
    const { readRequestBundle } = await import('../publish-request.service');
    const stored = Buffer.from('stored-zip-bytes');
    mockBundleBuffer.current = stored;

    const buf = await readRequestBundle({
      id: 'pubreq_zip',
      slug: 'zip-app',
      bundleKey: 'bundles/abc.zip',
      forgejoCommitSha: 'sha-should-not-be-read',
    });

    expect(buf.equals(stored)).toBe(true);
    expect(s3Gets()).toEqual(['bundles/abc.zip']);
    expect(mockForgejo.listRepoTreeAtRef).not.toHaveBeenCalled();
  });

  it('a push submit rebuilds the repo at its exact sha', async () => {
    const { readRequestBundle } = await import('../publish-request.service');
    mockForgejo.listRepoTreeAtRef.mockResolvedValue(new Map([['index.html', 'blobH']]));
    mockForgejo.getBlobContent.mockResolvedValue(Buffer.from('<p>pushed</p>'));

    const buf = await readRequestBundle({
      id: 'pubreq_push',
      slug: 'push-app',
      bundleKey: '',
      forgejoCommitSha: 'pushsha456',
    });

    expect(mockForgejo.listRepoTreeAtRef).toHaveBeenCalledWith('push-app', 'pushsha456');
    const zip = await JSZip.loadAsync(buf);
    expect(await zip.file('index.html')?.async('string')).toBe('<p>pushed</p>');
    expect(s3Gets()).toEqual([]);
  });

  it('a row with neither pointer throws and reads nothing', async () => {
    const { readRequestBundle } = await import('../publish-request.service');

    await expect(
      readRequestBundle({
        id: 'pubreq_none',
        slug: 'none-app',
        bundleKey: '',
        forgejoCommitSha: null,
      })
    ).rejects.toThrow('publish request pubreq_none has neither a bundle nor a forgejo commit');
    expect(s3Gets()).toEqual([]);
    expect(mockForgejo.listRepoTreeAtRef).not.toHaveBeenCalled();
  });
});

// ---- recordPendingFromPush -------------------------------------------------
//
// The no-trust-on-push recorder: a direct git push OR the web manifest editor
// parks a `pending` review row for an UNREVIEWED (slug, sha) commit. The
// riskiest branch is the P2002 same-commit race catch (the fix this PR adds):
// the loser of a concurrent create re-reads the winner's pending row and
// returns its id instead of throwing. The router tests mock this function at
// the module boundary, so these are its only direct tests.
//
// P2002 is faked with the file-local idiom (`Object.assign(new Error(), { code:
// 'P2002' })`) — the service only inspects `err.code === 'P2002'`, matching the
// spend-attribution.service.test.ts FakePrismaKnownError pattern.
describe('recordPendingFromPush', () => {
  const pushArgs = {
    slug: 'hello',
    sha: 'pushsha-abc',
    appBlockId: 'apb_hello',
    manifest: manifest(),
    version: '0.1.0',
  };

  // The supersede→create happy path fires `enrichPushRequestRow` fire-and-forget
  // (void + .catch). Point its Forgejo tree at an empty Map so the async enrich
  // resolves harmlessly off the response path and never leaks an unhandled
  // rejection into the assertions (it has its own try/catch + is .catch()'d).
  function stubEnrichForgejoNoop() {
    mockForgejo.listRepoTreeAtRef.mockResolvedValue(new Map());
    mockForgejo.getBlobContent.mockResolvedValue(Buffer.from(''));
    mockDbWrite.appBlockPublishRequest.updateMany.mockResolvedValue({ count: 0 });
    // The supersede read: no other pending request for the slug.
    mockDbWrite.appBlockPublishRequest.findMany.mockResolvedValue([]);
    mockOnNewPendingSubmission.mockReset();
    mockOnNewPendingSubmission.mockResolvedValue(undefined);
    mockDeleteReviewResources.mockClear();
  }

  /** Let the fire-and-forget follow-ups (dynamic import → call) settle. */
  const flush = () => new Promise((r) => setTimeout(r, 0));

  it('a NEW pending request announces itself once (moderator alert + automatic preview), attributed to the owner', async () => {
    const { recordPendingFromPush } = await import('../publish-request.service');
    stubEnrichForgejoNoop();
    mockDbWrite.appBlockPublishRequest.findFirst.mockResolvedValueOnce(null);
    mockDbRead.appBlock.findUnique.mockResolvedValue({ app: { userId: 777 } });
    mockDbWrite.appBlockPublishRequest.create.mockResolvedValue(undefined);

    const res = await recordPendingFromPush(pushArgs);
    await flush();

    expect(mockOnNewPendingSubmission).toHaveBeenCalledTimes(1);
    expect(mockOnNewPendingSubmission).toHaveBeenCalledWith({
      publishRequestId: res.publishRequestId,
      slug: 'hello',
      version: '0.1.0',
      appName: 'Hello World',
      submittedByUserId: 777,
      origin: 'push',
    });
  });

  it('stores a padded tagline/repository trimmed on a new pending request', async () => {
    const { recordPendingFromPush } = await import('../publish-request.service');
    stubEnrichForgejoNoop();
    mockDbWrite.appBlockPublishRequest.findFirst.mockResolvedValueOnce(null);
    mockDbRead.appBlock.findUnique.mockResolvedValue({ app: { userId: 777 } });
    mockDbWrite.appBlockPublishRequest.create.mockResolvedValue(undefined);

    await recordPendingFromPush({ ...pushArgs, manifest: manifest(paddedStrings()) });
    await flush();

    expect(mockDbWrite.appBlockPublishRequest.create).toHaveBeenCalledTimes(1);
    expectTrimmedStrings(mockDbWrite.appBlockPublishRequest.create.mock.calls[0][0].data.manifest);
  });

  it('stores a padded tagline/repository trimmed on a same-sha refresh', async () => {
    const { recordPendingFromPush } = await import('../publish-request.service');
    stubEnrichForgejoNoop();
    mockDbRead.appBlock.findUnique.mockResolvedValueOnce({ app: { userId: 7 } });
    mockDbWrite.appBlockPublishRequest.findFirst.mockResolvedValueOnce({
      id: 'pubreq_existing_sha',
    });
    mockDbWrite.appBlockPublishRequest.update.mockResolvedValue(undefined);

    await recordPendingFromPush({ ...pushArgs, manifest: manifest(paddedStrings()) });
    await flush();

    expect(mockDbWrite.appBlockPublishRequest.update).toHaveBeenCalledTimes(1);
    expectTrimmedStrings(mockDbWrite.appBlockPublishRequest.update.mock.calls[0][0].data.manifest);
  });

  it('a refresh of an already-pending sha announces nothing (one alert per new request)', async () => {
    const { recordPendingFromPush } = await import('../publish-request.service');
    stubEnrichForgejoNoop();
    mockDbRead.appBlock.findUnique.mockResolvedValueOnce({ app: { userId: 7 } });
    mockDbWrite.appBlockPublishRequest.findFirst.mockResolvedValueOnce({
      id: 'pubreq_existing_sha',
    });
    mockDbWrite.appBlockPublishRequest.update.mockResolvedValue(undefined);

    await recordPendingFromPush(pushArgs);
    await flush();

    expect(mockOnNewPendingSubmission).not.toHaveBeenCalled();
  });

  it('a throw from the follow-ups cannot fail the push', async () => {
    const { recordPendingFromPush } = await import('../publish-request.service');
    stubEnrichForgejoNoop();
    mockOnNewPendingSubmission.mockImplementation(() => {
      throw new Error('discord down');
    });
    mockDbWrite.appBlockPublishRequest.findFirst.mockResolvedValueOnce(null);
    mockDbRead.appBlock.findUnique.mockResolvedValue({ app: { userId: 777 } });
    mockDbWrite.appBlockPublishRequest.create.mockResolvedValue(undefined);

    await expect(recordPendingFromPush(pushArgs)).resolves.toMatchObject({
      publishRequestId: expect.stringMatching(/^pubreq_/),
    });
    await flush();
    expect(mockOnNewPendingSubmission).toHaveBeenCalledTimes(1);
  });

  it('superseding a pending request tears down ITS review preview (and only a request that had one)', async () => {
    const { recordPendingFromPush } = await import('../publish-request.service');
    stubEnrichForgejoNoop();
    const OLD_SHA = 'f'.repeat(40);
    mockDbWrite.appBlockPublishRequest.findFirst.mockResolvedValueOnce(null);
    mockDbWrite.appBlockPublishRequest.findMany.mockResolvedValue([
      { id: 'pubreq_old_preview', deployState: 'preview-live' },
      { id: 'pubreq_old_none', deployState: null },
    ]);
    // teardownReviewForRequest re-reads each request it tears down.
    mockDbRead.appBlockPublishRequest.findUnique.mockImplementation(
      async (args: { where: { id: string } }) =>
        args.where.id === 'pubreq_old_preview'
          ? {
              slug: 'hello',
              deployState: 'preview-live',
              deployDetail: JSON.stringify({ sha: OLD_SHA }),
            }
          : { slug: 'hello', deployState: null, deployDetail: null }
    );
    mockDbRead.appBlock.findUnique.mockResolvedValue({ app: { userId: 777 } });
    mockDbWrite.appBlockPublishRequest.create.mockResolvedValue(undefined);

    await recordPendingFromPush(pushArgs);
    await vi.waitFor(() => expect(mockDeleteReviewResources).toHaveBeenCalled(), {
      timeout: 15_000,
    });
    await flush();

    expect(mockDeleteReviewResources).toHaveBeenCalledTimes(1);
    expect(mockDeleteReviewResources).toHaveBeenCalledWith({
      slug: 'hello',
      sha: OLD_SHA,
      publishRequestId: 'pubreq_old_preview',
    });
  });

  it('(a) existingForSha refresh path — updates the existing (slug,sha) pending row, no create', async () => {
    const { recordPendingFromPush } = await import('../publish-request.service');
    mockDbRead.appBlock.findUnique.mockResolvedValueOnce({ app: { userId: 7 } });
    // A pending row for THIS exact (slug, sha) already exists → refresh + done.
    mockDbWrite.appBlockPublishRequest.findFirst.mockResolvedValueOnce({
      id: 'pubreq_existing_sha',
    });
    mockDbWrite.appBlockPublishRequest.update.mockResolvedValue(undefined);

    const res = await recordPendingFromPush(pushArgs);

    expect(res.publishRequestId).toBe('pubreq_existing_sha');
    // Refreshed the existing row's manifest/version/appBlockId, no new create.
    expect(mockDbWrite.appBlockPublishRequest.update).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'pubreq_existing_sha' },
        data: expect.objectContaining({
          manifest: pushArgs.manifest,
          version: pushArgs.version,
          appBlockId: pushArgs.appBlockId,
        }),
      })
    );
    expect(mockDbWrite.appBlockPublishRequest.create).not.toHaveBeenCalled();
    // No supersede: the early-return short-circuits it. The owner IS looked up first, because the
    // App Developer Terms gate (keyed on the owner) must cover a refresh too.
    expect(mockDbWrite.appBlockPublishRequest.updateMany).not.toHaveBeenCalled();
  });

  it('(b) supersede-then-create happy path — no existing row → supersedes other pending, then creates', async () => {
    const { recordPendingFromPush } = await import('../publish-request.service');
    stubEnrichForgejoNoop();
    // No existing (slug,sha) pending row.
    mockDbWrite.appBlockPublishRequest.findFirst.mockResolvedValueOnce(null);
    mockDbWrite.appBlockPublishRequest.updateMany.mockResolvedValueOnce({ count: 1 }); // supersede
    mockDbRead.appBlock.findUnique.mockResolvedValue({ app: { userId: 777 } });
    mockDbWrite.appBlockPublishRequest.create.mockResolvedValue(undefined);

    const res = await recordPendingFromPush(pushArgs);

    // newUlid() runs once in beforeEach reset → first id is ...001.
    expect(res.publishRequestId).toBe('pubreq_00000000000000000000000001');

    // Superseded any OTHER still-pending request for the slug, THEN created.
    expect(mockDbWrite.appBlockPublishRequest.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { slug: pushArgs.slug, status: 'pending' },
        data: { status: 'withdrawn' },
      })
    );
    expect(mockDbWrite.appBlockPublishRequest.create).toHaveBeenCalledOnce();
    const createArg = mockDbWrite.appBlockPublishRequest.create.mock.calls[0][0];
    expect(createArg.data.status).toBe('pending');
    expect(createArg.data.slug).toBe(pushArgs.slug);
    expect(createArg.data.forgejoCommitSha).toBe(pushArgs.sha);
    expect(createArg.data.submittedByUserId).toBe(777); // resolved owner userId
    // Push-originated marker: empty bundle pointers.
    expect(createArg.data.bundleKey).toBe('');
    expect(createArg.data.bundleSha256).toBe('');
    // 🔴 #4059 — INVARIANT GUARD, NOT REGRESSION COVERAGE. Say so plainly: this
    // block was MEASURED to stay green when both provenance fields were deleted
    // from the `submitVersion` INSERT (only publish-request.service.test.ts went
    // red), because `recordPendingFromPush` never wrote them in the first place
    // and the bug it would have to catch has never existed on this path. It
    // pins an invariant; it does not cover the submit path. Do not count it.
    //
    // The invariant: this path has NO client and NO author work tree, so it sets
    // NEITHER provenance column — they stay NULL (unknown). `forgejoCommitSha`
    // above is a SERVER-side commit in the platform's own repo; copying it into
    // `sourceCommit` would manufacture a claim about an author's tree that
    // nobody made.
    expect(createArg.data.sourceCommit).toBeUndefined();
    expect(createArg.data.sourceDirty).toBeUndefined();
    // The key must be ABSENT, not merely `undefined`-valued. This CAN fail while
    // the two `toBeUndefined()`s above pass — an explicit `sourceCommit:
    // undefined` in the create data satisfies them and fails this — which the
    // old `expect(...).not.toBe(pushArgs.sha)` could not do: that one was
    // strictly implied by `toBeUndefined()` and could never fail on its own.
    // Absence is also the load-bearing property: Prisma OMITS an absent field
    // from the INSERT but names the column for an explicit `null`, so absence is
    // what keeps this path's SQL byte-for-byte what it was before #4059.
    expect(Object.keys(createArg.data)).not.toContain('sourceCommit');
    expect(Object.keys(createArg.data)).not.toContain('sourceDirty');
  });

  it('(c) create throws P2002 → re-reads the EXACT-sha winner and returns its id', async () => {
    const { recordPendingFromPush } = await import('../publish-request.service');
    stubEnrichForgejoNoop();
    const p2002 = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    // findFirst calls in order: (1) existingForSha (null) → falls through to
    // create; create P2002s; (2) re-read exact-sha winner → found.
    mockDbWrite.appBlockPublishRequest.findFirst
      .mockResolvedValueOnce(null) // existingForSha miss
      .mockResolvedValueOnce({ id: 'pubreq_winner_sha' }); // exact-sha winner on re-read
    mockDbRead.appBlock.findUnique.mockResolvedValue({ app: { userId: 777 } });
    mockDbWrite.appBlockPublishRequest.create.mockRejectedValueOnce(p2002);

    const res = await recordPendingFromPush(pushArgs);

    expect(res.publishRequestId).toBe('pubreq_winner_sha');
    // Re-read was keyed on the exact (slug, sha).
    expect(mockDbWrite.appBlockPublishRequest.findFirst).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: { slug: pushArgs.slug, status: 'pending', forgejoCommitSha: pushArgs.sha },
      })
    );
  });

  it('(d) P2002 + only a DIFFERENT-sha pending row exists → returns that fallback row id', async () => {
    const { recordPendingFromPush } = await import('../publish-request.service');
    stubEnrichForgejoNoop();
    const p2002 = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    // findFirst: (1) existingForSha miss; (2) exact-sha winner miss (null);
    // (3) any-pending-for-slug fallback → the winner parked a NEWER sha.
    mockDbWrite.appBlockPublishRequest.findFirst
      .mockResolvedValueOnce(null) // existingForSha miss
      .mockResolvedValueOnce(null) // exact-sha re-read miss
      .mockResolvedValueOnce({ id: 'pubreq_newer_sha' }); // any-pending fallback
    mockDbRead.appBlock.findUnique.mockResolvedValue({ app: { userId: 777 } });
    mockDbWrite.appBlockPublishRequest.create.mockRejectedValueOnce(p2002);

    const res = await recordPendingFromPush(pushArgs);

    expect(res.publishRequestId).toBe('pubreq_newer_sha');
    // Third findFirst is the slug-only fallback (no forgejoCommitSha filter).
    expect(mockDbWrite.appBlockPublishRequest.findFirst).toHaveBeenNthCalledWith(
      3,
      expect.objectContaining({ where: { slug: pushArgs.slug, status: 'pending' } })
    );
  });

  it('(e) P2002 but NO pending row visible on re-read → re-throws', async () => {
    const { recordPendingFromPush } = await import('../publish-request.service');
    stubEnrichForgejoNoop();
    const p2002 = Object.assign(new Error('Unique constraint failed'), { code: 'P2002' });
    // Both re-reads miss → the index fired but no pending row is visible.
    mockDbWrite.appBlockPublishRequest.findFirst
      .mockResolvedValueOnce(null) // existingForSha miss
      .mockResolvedValueOnce(null) // exact-sha re-read miss
      .mockResolvedValueOnce(null); // any-pending fallback miss
    mockDbRead.appBlock.findUnique.mockResolvedValue({ app: { userId: 777 } });
    mockDbWrite.appBlockPublishRequest.create.mockRejectedValueOnce(p2002);

    await expect(recordPendingFromPush(pushArgs)).rejects.toMatchObject({ code: 'P2002' });
  });

  it('a non-P2002 create error is re-thrown unchanged (real failures are not swallowed)', async () => {
    const { recordPendingFromPush } = await import('../publish-request.service');
    stubEnrichForgejoNoop();
    const dbErr = Object.assign(new Error('connection lost'), { code: 'P1001' });
    mockDbWrite.appBlockPublishRequest.findFirst.mockResolvedValueOnce(null); // existingForSha miss
    mockDbRead.appBlock.findUnique.mockResolvedValue({ app: { userId: 777 } });
    mockDbWrite.appBlockPublishRequest.create.mockRejectedValueOnce(dbErr);

    await expect(recordPendingFromPush(pushArgs)).rejects.toMatchObject({ code: 'P1001' });
    // Did NOT fall through to the P2002 winner re-read (only the existingForSha
    // findFirst ran).
    expect(mockDbWrite.appBlockPublishRequest.findFirst).toHaveBeenCalledOnce();
  });
});

// ---------------------------------------------------------------------------
// P1-A provenance: the approve commit's trailers and its version tag, with
// Forgejo mocked at the HTTP BOUNDARY. `commitFiles` and `ensureApprovalTag`
// are the real implementations here (the rest of the harness above is
// unchanged), so the assertions read the exact request bodies Forgejo receives.
// ---------------------------------------------------------------------------
describe('approveRequest — provenance trailers and version tag (Forgejo over HTTP)', () => {
  const SOURCE = 'c'.repeat(40);
  const PUSHED = 'd'.repeat(40);
  const NEW_SHA = 'e'.repeat(40);
  const OTHER_SHA = 'f'.repeat(40);

  type Call = { method: string; path: string; body: any };
  let calls: Call[];
  let tags: Map<string, string>;
  let failContents: boolean;
  let failTags: boolean;

  /** A Forgejo that models one empty-tree repo, the contents API and tags (409 on an existing name). */
  function forgejoFetch() {
    return vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = new URL(String(input));
      const method = (init?.method ?? 'GET').toUpperCase();
      const path = url.pathname;
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, path, body });
      const json = (status: number, payload: unknown) =>
        new Response(JSON.stringify(payload), {
          status,
          headers: { 'Content-Type': 'application/json' },
        });
      const repo = '/api/v1/repos/civitai-apps/hello';
      if (method === 'GET' && path === `${repo}/branches/main`)
        return json(200, { commit: { id: 'head_sha' } });
      if (method === 'GET' && path.startsWith(`${repo}/git/trees/`))
        return json(200, { tree: [], truncated: false, total_count: 0 });
      if (method === 'POST' && path === `${repo}/contents`) {
        if (failContents) return json(500, { message: 'boom' });
        return json(201, { commit: { sha: NEW_SHA } });
      }
      if (path.startsWith(`${repo}/tags`)) {
        if (failTags) return json(503, { message: 'tags down' });
        if (method === 'GET') {
          const name = decodeURIComponent(path.slice(`${repo}/tags/`.length));
          const sha = tags.get(name);
          return sha
            ? json(200, { name, id: 'tagobj', commit: { sha } })
            : json(404, { message: 'not found' });
        }
        if (method === 'POST') {
          if (tags.has(body.tag_name)) return json(409, { message: 'exists' });
          tags.set(body.tag_name, body.target);
          return json(201, { name: body.tag_name, commit: { sha: body.target } });
        }
      }
      throw new Error(`unmodelled Forgejo call ${method} ${path}`);
    });
  }

  const posts = (suffix: string) =>
    calls.filter((c) => c.method === 'POST' && c.path.endsWith(suffix));

  function pending(over: Record<string, unknown> = {}) {
    return {
      id: 'pubreq_1',
      status: 'pending',
      slug: 'hello',
      version: '0.1.0',
      manifest: manifest({ repository: 'https://github.com/someone/hello' }),
      bundleKey: 'bundles/sha.zip',
      forgejoCommitSha: null,
      sourceCommit: SOURCE,
      sourceDirty: false,
      submittedByUserId: 42,
      appBlockId: null,
      ...VERIFIED_REVIEW_BUILD,
      ...over,
    };
  }

  beforeEach(async () => {
    calls = [];
    tags = new Map();
    failContents = false;
    failTags = false;
    vi.stubGlobal('fetch', forgejoFetch());
    const real = await vi.importActual<typeof ForgejoService>('../forgejo.service');
    mockForgejo.commitFiles.mockImplementation(real.commitFiles);
    mockForgejo.ensureApprovalTag.mockImplementation(real.ensureApprovalTag);
    mockForgejo.createRepoFromTemplate.mockResolvedValue({
      id: 1,
      name: 'hello',
      full_name: 'civitai-apps/hello',
      html_url: 'https://forgejo.example/civitai-apps/hello',
      clone_url: 'https://forgejo.example/civitai-apps/hello.git',
      ssh_url: 'git@forgejo.example:civitai-apps/hello.git',
      default_branch: 'main',
    });
    mockForgejo.ensurePushWebhook.mockResolvedValue(undefined);
    mockDbRead.appBlock.findFirst.mockResolvedValue(null);
    mockBundleBuffer.current = await makeValidBundle({
      repository: 'https://github.com/someone/hello',
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const approve = async () => {
    const { approveRequest } = await import('../publish-request.service');
    return approveRequest({ publishRequestId: 'pubreq_1', reviewerUserId: 999 });
  };

  it('🔴 zip approve: the commit carries the trailers, then v<version> is tagged on the returned sha', async () => {
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pending());
    await expect(approve()).resolves.toMatchObject({ forgejoCommitSha: NEW_SHA });

    const message =
      'Approved publish request pubreq_1 — hello v0.1.0\n\n' +
      'Publish-Request: pubreq_1\n' +
      'App-Version: 0.1.0\n' +
      `Source-Commit: ${SOURCE}\n` +
      'Source-Dirty: false\n' +
      'Source-Repo: https://github.com/someone/hello\n';
    const [commit] = posts('/contents');
    expect(commit.body.message).toBe(message);

    const tagPosts = posts('/tags');
    expect(tagPosts.map((c) => c.body)).toEqual([{ tag_name: 'v0.1.0', target: NEW_SHA, message }]);
    // Commit first, then the tag (the tag targets the sha the commit returned).
    expect(calls.indexOf(commit)).toBeLessThan(calls.indexOf(tagPosts[0]));
    expect(tags.get('v0.1.0')).toBe(NEW_SHA);
  });

  it('🔴 push-path approve: Pushed-Commit (never Source-Commit) and the tag targets the NEW snapshot', async () => {
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
      pending({ bundleKey: '', forgejoCommitSha: PUSHED, sourceCommit: null, sourceDirty: null })
    );
    mockBundleBuffer.current = null;
    mockForgejo.listRepoTreeAtRef.mockResolvedValue(
      new Map([
        ['block.manifest.json', 'blobM'],
        ['index.html', 'blobH'],
      ])
    );
    mockForgejo.getBlobContent.mockImplementation(async (_slug: string, sha: string) =>
      sha === 'blobM'
        ? Buffer.from(JSON.stringify(manifest({ repository: 'https://github.com/someone/hello' })))
        : Buffer.from('<!doctype html><html><body>pushed</body></html>')
    );

    await expect(approve()).resolves.toMatchObject({ forgejoCommitSha: NEW_SHA });
    const [commit] = posts('/contents');
    expect(commit.body.message).toBe(
      'Approved publish request pubreq_1 — hello v0.1.0\n\n' +
        'Publish-Request: pubreq_1\n' +
        'App-Version: 0.1.0\n' +
        `Pushed-Commit: ${PUSHED}\n` +
        'Source-Repo: https://github.com/someone/hello\n'
    );
    expect(posts('/tags').map((c) => [c.body.tag_name, c.body.target])).toEqual([
      ['v0.1.0', NEW_SHA],
    ]);
  });

  it("🔴 a reset-to-pending clone of a push-approved request does NOT call the platform's own commit Pushed-Commit", async () => {
    // reset-to-pending copies the approved row (bundleKey '', forgejoCommitSha = the previous
    // APPROVE snapshot) into a new pending request; another approved request holds that sha.
    const PREV_SNAPSHOT = PUSHED;
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(
      pending({
        id: 'pubreq_1',
        bundleKey: '',
        forgejoCommitSha: PREV_SNAPSHOT,
        sourceCommit: null,
        sourceDirty: null,
      })
    );
    mockDbRead.appBlockPublishRequest.findFirst.mockImplementation((async (a: {
      where?: Record<string, unknown>;
    }) =>
      a?.where?.status === 'approved' && a?.where?.forgejoCommitSha === PREV_SNAPSHOT
        ? { id: 'pubreq_prev' }
        : null) as never);
    mockBundleBuffer.current = null;
    mockForgejo.listRepoTreeAtRef.mockResolvedValue(new Map([['block.manifest.json', 'blobM']]));
    mockForgejo.getBlobContent.mockResolvedValue(Buffer.from(JSON.stringify(manifest())));

    await expect(approve()).resolves.toMatchObject({ forgejoCommitSha: NEW_SHA });
    const [commit] = posts('/contents');
    expect(commit.body.message).toBe(
      'Approved publish request pubreq_1 — hello v0.1.0\n\n' +
        'Publish-Request: pubreq_1\n' +
        'App-Version: 0.1.0\n' +
        'Source-Repo: https://github.com/someone/hello\n'
    );
  });

  it('invariant guard: a tag already on the approved sha is left alone (re-delivery), approve succeeds', async () => {
    tags.set('v0.1.0', NEW_SHA);
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pending());
    await expect(approve()).resolves.toMatchObject({ forgejoCommitSha: NEW_SHA });
    expect(posts('/tags')).toEqual([]);
  });

  it('invariant guard: v<version> on ANOTHER sha (same-version re-submit) is not moved; the approval gets approved-<id>', async () => {
    tags.set('v0.1.0', OTHER_SHA);
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pending());
    await expect(approve()).resolves.toMatchObject({ forgejoCommitSha: NEW_SHA });
    expect(posts('/tags').map((c) => [c.body.tag_name, c.body.target])).toEqual([
      ['approved-pubreq_1', NEW_SHA],
    ]);
    expect(tags.get('v0.1.0')).toBe(OTHER_SHA);
  });

  it('invariant guard: a tag API outage never fails the approve or keeps the build from starting', async () => {
    failTags = true;
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pending());
    await expect(approve()).resolves.toMatchObject({ forgejoCommitSha: NEW_SHA });
    expect(mockDbWrite.appBlock.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ currentVersionSha: NEW_SHA }) })
    );
    expect(decisionWrites('approved')).toHaveLength(1);
    expect(mockTriggerBuild).toHaveBeenCalledWith(
      expect.objectContaining({ slug: 'hello', sha: NEW_SHA })
    );
  });

  it('invariant guard: when the commit fails no tag is attempted', async () => {
    failContents = true;
    mockDbRead.appBlockPublishRequest.findUnique.mockResolvedValue(pending());
    await expect(approve()).rejects.toThrow(/Forgejo 500/);
    expect(calls.filter((c) => c.path.includes('/tags'))).toEqual([]);
    expect(mockTriggerBuild).not.toHaveBeenCalled();
  });
});
