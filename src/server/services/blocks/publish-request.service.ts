import { appDisplayName } from '~/shared/utils/app-display-name';
import {
  carriedBuildDigests,
  type BuildDigestEntry,
  type ReviewArtifactDigestView,
} from '~/shared/utils/app-artifact-digest';
import {
  NO_LONGER_PENDING_REFUSAL,
  type ReplacedBy,
} from '~/shared/utils/publish-request-replaced';
import { REMIX_STATUSES } from '~/shared/remix-apps/row.schema';
import {
  agentReviewSummaryFromQueueRow,
  isImpersonationCheckStale,
  type AgentReviewQueueRow,
  type AgentReviewSummary,
} from '~/shared/utils/agent-review-findings';
import {
  BUILDING_REVIEW_PREVIEW_STATES,
  REVIEW_PREVIEW_MAX_AGE_MS,
  STARTED_REVIEW_BUILD_DETAIL_MARK,
  type ReviewPreviewState,
  type StoredReviewPreviewState,
} from '~/shared/constants/app-review-preview.constants';
import {
  isReviewBuildVerified,
  MODERATOR_HIDDEN_PENDING_WHERE,
  MODERATOR_VISIBLE_PENDING_WHERE,
  REVIEW_BUILD_VERIFIED_DETAIL_MARK,
  reviewBuildApproveRefusal,
  reviewBuildGateOfRow,
  type ReviewBuildGate,
} from '~/shared/constants/app-review-build-gate';
import type { RateLimitMeta } from '~/shared/utils/rate-limit-meta';
import type {
  NewPendingSubmission,
  ReviewPreviewActor,
} from '~/server/services/blocks/review-autodeploy.service';
import { sniffImageFormat } from '~/shared/utils/image-magic-bytes';
import { reviewUserChipSelect } from '~/server/selectors/review-user-chip.selector';
import { GetObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import type { Prisma } from '@prisma/client';
import type {
  PriorListing,
  PriorRuntime,
} from '~/server/services/blocks/publish-request-finalise.service';
import { createHash } from 'crypto';
import { structuredPatch } from 'diff';
import JSZip from 'jszip';
import {
  MAX_BUNDLE_SIZE_BYTES,
  MAX_FILES_IN_BUNDLE,
  MAX_FILE_SIZE_BYTES,
  MAX_SCREENSHOT_SIZE_BYTES,
  MAX_SCREENSHOTS,
  MAX_TOTAL_DECOMPRESSED_BYTES,
  PUBLISH_REJECTION_REASON_MAX,
  PUBLISH_REJECTION_REASON_MIN,
  SCREENSHOT_DIR,
  SCREENSHOT_EXTENSIONS,
  type ScreenshotExtension,
} from '~/server/schema/blocks/publish-request.schema';
// Pure shared module (only depends on token-scope.constants) — safe to import
// statically without coupling to env/Prisma, so the pure-helper tests still run.
import {
  appBlockOauthCeiling,
  assertSensitiveScopesJustified,
} from '~/shared/constants/block-scope.constants';
// Pure (no env/Prisma) — stamps the platform-owned iframe.src onto a manifest and trims the
// string fields the validator measures trimmed.
import {
  stampCanonicalIframeSrc,
  trimManifestStringFields,
} from '~/server/services/blocks/manifest-normalize';
import { manifestValidationContext } from '~/server/services/blocks/manifest-submit-validation';
import type {
  RegistryExportDiff,
  StorageExtensionsDiff,
} from '~/shared/constants/block-storage.constants';
import {
  registryExportDiff,
  storageExtensionsDiff,
} from '~/shared/constants/block-storage.constants';
// Zero-runtime-graph helper (its ONLY static import is a type; it DYNAMICALLY imports
// the notifications client in its body). approve/reject call it POST-COMMIT to notify
// the submitting developer of the moderator decision — best-effort, wrapped in a
// try/catch at each call site so a notification failure can never fail the decision.
import { notifyAppBlockSubmitter } from '~/server/services/blocks/app-block-notify';
import type { AppBlockModerationNotificationDetails } from '~/server/notifications/app-block.notifications';
import type { AppReviewAttribution } from '~/server/notifications/app-review-attribution';
import { readOnBehalf } from '~/shared/utils/publish-request-on-behalf';
// The platform-update RECORD module, not app-platform-update.service: that service imports the
// source-repo and access services, which reach back here (an import cycle).
import { supersedePlatformUpdate } from '~/server/services/blocks/app-platform-update.record';
import { MANIFEST_PATH } from '~/server/services/blocks/app-source-repo.plan';
import { deterministicBundleZip } from '~/server/services/blocks/bundle-zip';
import type { ReleaseNotesDiff } from '~/server/services/blocks/app-release-notes.service';
import { isPlatformOwnedPath } from '~/shared/utils/app-bundle-paths';
import type { dbRead as DbReadClient } from '~/server/db/client';
import type { SubmitAuth } from './first-party-autoship.logic';
import { manifestDeclaresPage } from '~/shared/utils/app-manifest-page';
import { isMatureContentRating } from '~/server/utils/server-domain';
// Pure const (no env/Prisma) — the marketplace category taxonomy + type guard.
// approveRequest copies a validated manifest `category` onto AppBlock.category.
import { isMarketplaceCategory } from '~/server/services/blocks/marketplace-categories.constants';
// Type-only (erased at runtime) — the AppBlock projection the shared
// AppBlock→AppListing mapper consumes (see the (3b) auto-create block in
// approveRequest). The mapper VALUE itself is dynamically imported at use.
import type { SourceAppBlock } from '~/server/services/blocks/app-listing-mapper';
import type { SourceRepoReadClient } from '~/server/services/blocks/app-listing-source-repo.service';
import type { SinkCheckSource } from '~/server/services/blocks/shared-html-sink-check.service';
import type { IssueTrackerReadClient } from '~/server/services/blocks/app-listing-issue-tracker.service';
import type {
  ActionsRunSource,
  ReviewSourceProvenance,
} from '~/server/schema/blocks/actions-run-source.schema';
import {
  APP_BLOCKS_AUTHOR_PERSONAL_KEY_REFUSED,
  AppBlocksAuthorCredentialRefusal,
  type AppBlocksAuthorCredential,
} from '~/server/auth/full-user-credential';
import { recordListingRatingChangeAfterCommit } from '~/server/services/blocks/app-listing-rating';
import type { ListingMediaSplitDecision } from '~/shared/utils/listing-media-split';
import {
  checkListingMeetsFloor,
  FLOOR_ASSETS,
  listingFloorApproveRefusal,
  listingFloorNextStep,
  listingFloorNoListingNextStep,
  type FloorAsset,
} from '~/shared/utils/listing-publish-floor';
import {
  bootCheckNotVerified,
  reviewBootCheckSummary,
  type ReviewBootCheckMode,
  type ReviewBootCheckRecord,
} from '~/shared/utils/review-boot-check';
import type { ListingProblem } from '~/server/services/blocks/listing-problems';
import type { Advisory } from '~/server/services/blocks/submit-advisories';
import type {
  MissingPlatformUpdate,
  PlatformUpdatesMissingRecord,
} from '~/server/services/blocks/platform-update-bundle-check';
// Pure util (no env/Prisma) — folds a blockId to the appsDb schema slug. Used by
// the (3c) storage-provision-on-approve block; matches the admin backfill's
// derivation exactly. The provisioner VALUE is dynamically imported at use so
// appsDb/pg stay out of this module's static graph (mirrors the (3b) mapper).
import { newBlockIdError, sanitizeAppSlug } from '~/server/utils/apps-slug';
// Pure const (no env/Prisma). THE SAME threshold the owner-facing UI uses to call
// a deploy "stalled" — shared so the mod retrigger gate and the badge can never
// disagree about whether a build is stuck.
import {
  DEPLOY_PENDING_GRACE_MS,
  DEPLOY_STALE_AFTER_MS,
  RETRIGGER_FAILED_AUTHOR_DETAIL,
} from '~/shared/constants/app-block-deploy.constants';
// Pure, dependency-free sanitizer. Applied to EVERY value written to the
// owner-visible `deploy_detail`, so the "guaranteed printable, bounded text"
// invariant that module documents holds on all write paths — not just the
// build-callback's.
import { sanitizeBuildFailureReason } from './build-failure-reason';
import {
  appOwnerTermsRefusalMessage,
  AppDeveloperTermsNotAcceptedError,
} from '~/shared/constants/app-developer-terms.constants';
import { FORGEJO_REVIEW_ORG } from '~/server/services/blocks/forgejo-orgs';
import {
  buildCallbackUrl,
  gitPushWebhookUrl,
} from '~/server/services/blocks/internal-callback-url';
import type { BuildAttemptSignals } from '~/shared/constants/app-block-build.constants';
import type { ReviewStorageCleanupOutcome } from '~/server/metrics/app-block-runtime.metrics';
import type { ApproveClaim } from '~/server/services/blocks/publish-request-holds.service';
import { APP_PLATFORM_UPDATE_SENDER } from '~/shared/constants/app-assistant.constants';

// dbRead/dbWrite/newUlid/bundle-s3 are dynamically imported inside the
// functions that need them so the pure helpers (extract/diff) can be
// unit-tested without booting the env-coupled Prisma client.

/**
 * App Blocks W1 publish-request service.
 *
 * Pipeline:
 *   1. Decode base64 bundle, enforce size cap.
 *   2. Parse ZIP via jszip; enforce file-count + per-file size caps.
 *   3. Compute SHA256 of each file's contents (path → hash map).
 *   4. Extract block.manifest.json, parse, validate as JSON.
 *   5. Look up previous approved version (if any), pull its file map +
 *      manifest, compute file_summary + manifest_diff_summary.
 *   6. Upload bundle to MinIO at app-block-bundles/bundles/<sha256>.zip.
 *   7. Insert app_block_publish_requests row, status='pending'.
 *
 * Failure semantics: every fatal error throws a Service-level Error with
 * a human-readable message. The router translates these into TRPCErrors.
 * No partial-state leakage — MinIO put happens last, so a validation
 * failure never leaves dangling objects.
 *
 * Deferred to Phase 3+:
 *   - Cross-bundle dedup (the bundleSha256 index already supports this
 *     read-side; deferring the dedup write-path until we see the volume).
 *
 * The moderator alert, the automatic review preview and the submit/push rate limits that Phase 6
 * named live in review-autodeploy.service and submit-rate-limit.
 */

/**
 * Whose terms acceptance an app's publish needs: the listing's canonical owner, resolved as the
 * listing gates resolve it.
 */
async function resolveAppTermsOwner(appBlockId: string, blockOwnerUserId: number | undefined) {
  const { dbRead } = await import('~/server/db/client');
  const listing = await dbRead.appListing.findUnique({
    where: { appBlockId },
    select: { kind: true, userId: true },
  });
  if (!listing) return blockOwnerUserId;
  const { resolveCanonicalListingOwner } = await import('./app-access.service');
  return resolveCanonicalListingOwner({
    kind: listing.kind,
    blockOwnerUserId,
    listingUserId: listing.userId,
  });
}

export type FileMeta = {
  path: string;
  sha256: string;
  sizeBytes: number;
};

export type FileSummary = {
  files: FileMeta[];
  added: string[];
  removed: string[];
  changed: string[];
};

export type ManifestDiffSummary = (
  | { kind: 'first-version'; fields: string[] }
  | {
      kind: 'update';
      added: string[];
      removed: string[];
      changed: Array<{ field: string; from: unknown; to: unknown }>;
    }
) & {
  /**
   * Collections published to registries (`storage.collections.<c>.registry`), for the reviewer.
   * Present only when this version or the previous one publishes any; absent on rows written
   * before it existed.
   */
  registryExports?: RegistryExportDiff;
  /**
   * Collections that extend another app's collection (`storage.collections.<c>.extends`), with the
   * import that covers each, for the reviewer. Present only when this version or the previous one
   * declares any; absent on rows written before it existed.
   */
  storageExtensions?: StorageExtensionsDiff;
};

/** `submitVersion`'s refusal of a version of an existing app the submitter may not ship. */
export const appOwnedByAnotherUser = (slug: string) =>
  `app ${slug} is owned by another user; choose a different blockId`;

export type SubmitVersionParams = {
  bundleBuffer: Buffer;
  submittedByUserId: number;
  /**
   * The submitter is a moderator: may queue a version of any existing app. Everyone else may
   * only queue one of an app they own or are an accepted editor of (`resolveAppAccess`).
   */
  submitterIsModerator: boolean;
  /** Only the app's owner may queue a version of it; an accepted editor and a new slug are refused. */
  ownerOnly?: boolean;
  /**
   * #4059 build provenance — an UNTRUSTED CLIENT CLAIM about the tree the bundle
   * was built from. Shape-validated by `submitVersionSchema` (lowercase 40-hex)
   * and stored verbatim; the server never confirms the bundle was actually built
   * from it, so nothing downstream may present it as a verified fact.
   *
   * 🔴 NOT `forgejoCommitSha`. That is a SERVER-side sha written on approve after
   * the platform's own Forgejo commit succeeds — a fact about a different
   * repository. Never alias, default, or fall back between the two.
   */
  sourceCommit?: string;
  /**
   * The client's claim that its work tree had uncommitted changes. Tri-state:
   * `undefined` = unknown, `false` = client asserted CLEAN, `true` = client
   * asserted DIRTY. `false` and unknown are different answers — never `?? false`.
   */
  sourceDirty?: boolean;
  /**
   * A GitHub Actions OIDC token for the submitting run, ALREADY FILTERED BY THE FLAG: the routes
   * pass it through `actionsOidcTokenForSubmit`, which drops it when
   * `app-blocks-oidc-verified-submit` is off. Present ⇒ verified before any side effect, and a
   * token that fails refuses the submit (`GithubActionsOidcRefusal`). Absent ⇒ today's behaviour.
   * 🔴 A credential: never logged or echoed.
   */
  githubOidcToken?: string;
  /**
   * Set ONLY by `POST /api/v1/blocks/submit-version` for a personal API key, which the App Blocks
   * author credential rule refuses except for a submit from GitHub Actions: the credential, decided
   * HERE once the bundle names its app and `githubOidcToken` is verified, by
   * `authorizeActionsRunSubmit` (the token's repository must be the one the app's owner linked).
   * Without a token it is refused at once. Absent: the route already allowed the credential.
   */
  actionsSubmitCredential?: AppBlocksAuthorCredential;
  /**
   * The packages the client reported submitting below the platform minimum with
   * `--allow-outdated-sdk` (`sdk-floor.ts`). A claim, recorded beside the server's own lockfile
   * reading under `fileSummary.sdkFloor`; it changes nothing else.
   */
  sdkFloorOverride?: { package: string; installed: string; minimum: string }[];
  /**
   * `civitai app submit --allow-unmerged-platform-update`: queue the bundle even when it lacks a
   * staff platform update no approved version has shipped (`platform-update-bundle-check.ts`).
   * What it left out is recorded for the moderator under `fileSummary.platformUpdatesMissing`.
   * Absent or false: such a bundle is refused (`PlatformUpdateMissingRefusal`).
   */
  allowUnmergedPlatformUpdate?: boolean;
  /**
   * A staff submit on the owner's behalf: its bundle is the approved version plus one update, so
   * it is never refused for the app's other unshipped updates (recorded as
   * platformUpdatesMissing with via 'on-behalf'). Its approve ships no update. Moderator only;
   * passed with onBehalf.
   */
  submittedOnBehalf?: boolean;
  /**
   * A STAFF SUBMIT ON THE OWNER'S BEHALF of a recorded platform update
   * (`app-platform-update-submit.service.ts`), the only caller that passes it. The submitter
   * (`submittedByUserId`) is the moderator; this names the update and the owner it was submitted
   * for. Stored under `fileSummary.onBehalf` for the review UI ("submitted by <staff> for
   * <owner>"). Refused unless the submitter is a moderator.
   */
  onBehalf?: OnBehalfSubmission;
  /** The credential the route authenticated (`submitAuthFromCredential`); recorded on the row. */
  submitAuth?: SubmitAuth;
  /**
   * The developer's "What's new" for this version: optional plain text, at most
   * `OFFSITE_CHANGELOG_MAX` characters. Screened like the off-site changelog and stored in
   * `app_release_notes` (`app-release-notes.service.ts`); public once the version is approved.
   */
  changelog?: string;
};

/**
 * The refusal of a submit while a STAFF SUBMISSION of a platform update (`fileSummary.onBehalf`)
 * is pending for the app: the owner cannot withdraw it, so it says what it is and when their own
 * submit can go through.
 */
export function staffPendingSubmitRefusal(slug: string): string {
  // The owner reads it as from the official sender, never the staff member (operator decision).
  return (
    `slug ${slug} has a pending Civitai staff submission of a platform update by ` +
    `${APP_PLATFORM_UPDATE_SENDER}, under review; your submit can go through once it is ` +
    `reviewed`
  );
}

/** An on-behalf submit whose recorded owner is not the app's owner (or whose app is gone). */
export const ON_BEHALF_OWNER_MISMATCH =
  "the app's owner is not the owner this update was submitted for; reload and retry";

export const OWNER_ONLY_NEW_APP = 'a new app cannot be created while viewing as another user';

/** What `fileSummary.onBehalf` records for a staff submit on the owner's behalf. */
export type OnBehalfSubmission = {
  platformUpdateId: string;
  staffUsername: string | null;
  ownerUserId: number;
  ownerUsername: string | null;
};

export type SubmitVersionResult = {
  publishRequestId: string;
  slug: string;
  version: string;
  bundleSha256: string;
  fileSummary: FileSummary;
  manifestDiffSummary: ManifestDiffSummary;
  /**
   * The store listing's readiness for THIS submission, so the submitter is told at submit
   * time what a moderator will refuse on. `null` when it could not be read (best-effort: the
   * submit never fails over it) or for an update to an app with no on-site listing.
   */
  listing: SubmitListingReadiness | null;
  /**
   * App Storage schema-migration notes for this submission: declared migration ops that cover
   * no breaking change since the previous approved version (they will not run), collections no
   * longer declared (their documents are kept), and optional properties newly declared on an open
   * schema (stored documents may hold them with another type). Empty when there is nothing to
   * say. A breaking change that
   * nothing covers is not a warning: the submit is refused (`StorageMigrationRefusal`).
   */
  storageMigrationWarnings?: string[];
  /**
   * Set only when the submit carried a GitHub Actions OIDC token that verified: `true` when the
   * run's repository, tag and commit were stored on the request, `false` when they could not be
   * (the manual-apply columns are not there yet). Absent when no token was verified.
   */
  actionsRunSourceRecorded?: boolean;
  /**
   * Notes that never refuse or delay the submit: `default-theme` (`submitAdvisories`), when the
   * bundle reads as Civitai's stock look, and `sdk-below-floor` (`sdk-floor.ts`), one per package
   * the bundle's lockfile installs below the platform minimum. Empty when there is nothing to
   * say, or when they could not be worked out in time. Part of the submit API's response (both routes).
   */
  advisories: Advisory[];
  /**
   * The submitter's own version that was waiting for review and this submission replaced (it is
   * now `withdrawn`, marked replaced). Absent when nothing was replaced. Part of the submit API's
   * response (both routes).
   */
  replaced?: { publishRequestId: string; version: string };
};

/**
 * What a submit reports about the app's store listing. Part of the submit API's response
 * (both routes), which the App Assistant card and the CLI show.
 */
export type SubmitListingReadiness = {
  /**
   * True when a moderator CANNOT approve this submission until the listing has an icon and a
   * cover — the same predicate {@link approveRequest} refuses on, which gates only a first
   * version's draft. False for every path that floor does not gate (see
   * `listing-publish-floor.ts`) and when there is no listing row yet.
   */
  approvalBlocked: boolean;
  /**
   * The floor assets the listing lacks (icon before cover); empty when it meets the floor.
   * Both when there is no listing row yet.
   */
  missing: FloorAsset[];
  /**
   * Plain-words next step when `approvalBlocked`, or when there is no listing row yet (what to
   * do once it exists); else `null`.
   */
  nextStep: string | null;
  /** Every listing problem, `blocking` and `advisory` (`computeListingProblems`). */
  problems: ListingProblem[];
};

// Diff threshold: fields that exceed N bytes when serialized are summarised
// rather than embedded verbatim in the diff so manifestDiffSummary stays
// scannable in the mod-review UI.
const MAX_FIELD_VALUE_INLINE_BYTES = 2048;

/**
 * Stable JSON-serialisation hash for a manifest field value. Object keys
 * are sorted so { a: 1, b: 2 } and { b: 2, a: 1 } compare equal.
 */
function stableHash(value: unknown): string {
  return createHash('sha256').update(stableJsonStringify(value)).digest('hex');
}

function stableJsonStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableJsonStringify).join(',')}]`;
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return `{${keys
    .map(
      (k) => `${JSON.stringify(k)}:${stableJsonStringify((value as Record<string, unknown>)[k])}`
    )
    .join(',')}}`;
}

/**
 * Truncate a JSON-serialisable value if it exceeds the inline cap. Used
 * by computeManifestDiff to keep large fields out of the queue UI without
 * losing the "this changed" signal.
 */
function summariseValue(value: unknown): unknown {
  const json = stableJsonStringify(value);
  if (json.length <= MAX_FIELD_VALUE_INLINE_BYTES) return value;
  return {
    __summarised: true,
    sha256: stableHash(value),
    sizeBytes: json.length,
    preview: json.slice(0, 200),
  };
}

/**
 * Stream-decompress a single jszip entry to a Buffer while enforcing both
 * a per-file cap AND a running global-budget cap. `entry.async('nodebuffer')`
 * fully materialises the decompressed bytes BEFORE any length check runs, so a
 * single entry that inflates to many GiB OOMs the pod before a post-hoc guard
 * can fire. Streaming via `entry.nodeStream` lets us abort the instant either
 * cap is breached, bounding resident memory to ~one per-file cap.
 *
 * `remainingTotalBytes` is the caller's running global budget (total cap minus
 * what earlier entries already consumed); the entry is rejected if its size
 * passes that too, which is the aggregate zip-bomb defense.
 *
 * Error messages preserve the existing per-file wording (`max <bytes>`) that a
 * test asserts; the aggregate breach uses a distinct, clear message.
 */
function readZipEntryCapped(
  entry: JSZip.JSZipObject,
  opts: {
    maxFileSizeBytes: number;
    remainingTotalBytes: number;
    maxTotalBytes: number;
    path: string;
  }
): Promise<Buffer> {
  const { maxFileSizeBytes, remainingTotalBytes, maxTotalBytes, path } = opts;
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let aborted = false;
    // data events emit Buffer chunks for the 'nodebuffer' type.
    const stream = entry.nodeStream('nodebuffer');
    stream.on('data', (chunk: Buffer) => {
      if (aborted) return; // ignore late chunks after a cap breach
      size += chunk.length;
      if (size > maxFileSizeBytes) {
        aborted = true;
        // pause() halts the jszip/pako worker via upstream backpressure; the
        // `aborted` flag drops any already-in-flight chunk. We deliberately do
        // NOT use destroy(): jszip's NodejsStreamOutputAdapter doesn't override
        // _destroy, so destroy() only push(null)s — it does NOT stop the worker
        // (it keeps inflating) and floods swallowed "push after EOF" errors.
        // pause() is also the only one of the two declared on jszip's
        // NodeJS.ReadableStream type, so destroy() fails the typecheck.
        stream.pause();
        reject(
          new Error(
            `bundle file ${path} is over ${maxFileSizeBytes} bytes (max ${maxFileSizeBytes})`
          )
        );
        return;
      }
      if (size > remainingTotalBytes) {
        aborted = true;
        stream.pause();
        reject(new Error(`bundle decompresses to more than ${maxTotalBytes} bytes (zip bomb?)`));
        return;
      }
      chunks.push(chunk);
    });
    stream.on('error', (err: Error) => {
      if (aborted) return;
      aborted = true;
      reject(err);
    });
    stream.on('end', () => {
      if (aborted) return;
      resolve(Buffer.concat(chunks, size));
    });
  });
}

/**
 * Extract every file in the ZIP as { path, sha256, sizeBytes }. Validates
 * file-count, per-file size, the cumulative decompressed-byte ceiling, and
 * that block.manifest.json is present and parseable. Returns the parsed
 * manifest alongside the file map so the caller doesn't re-scan the ZIP.
 *
 * Each entry is decompressed via a streaming reader (readZipEntryCapped)
 * that aborts the instant the per-file OR running-aggregate cap is exceeded,
 * so a zip bomb can never be fully materialised in memory.
 *
 * Caps are injectable (opts) so unit tests can exercise the aggregate-abort
 * path with tiny ZIPs; every existing call site passes just the buffer and
 * inherits the schema-constant defaults.
 *
 * Throws on: too many files, file too large, cumulative decompressed size
 * over cap, missing manifest, manifest not valid JSON.
 */
export async function extractBundleMetadata(
  bundleBuffer: Buffer,
  opts: { maxFiles?: number; maxFileSizeBytes?: number; maxTotalBytes?: number } = {}
): Promise<{
  files: FileMeta[];
  manifest: unknown;
}> {
  const maxFiles = opts.maxFiles ?? MAX_FILES_IN_BUNDLE;
  const maxFileSizeBytes = opts.maxFileSizeBytes ?? MAX_FILE_SIZE_BYTES;
  const maxTotalBytes = opts.maxTotalBytes ?? MAX_TOTAL_DECOMPRESSED_BYTES;

  const zip = await JSZip.loadAsync(bundleBuffer);
  const entries = Object.entries(zip.files).filter(([, entry]) => !entry.dir);
  if (entries.length === 0) {
    throw new Error('bundle is empty (no files)');
  }
  if (entries.length > maxFiles) {
    throw new Error(`bundle contains ${entries.length} files (max ${maxFiles})`);
  }

  const files: FileMeta[] = [];
  let manifestRaw: string | null = null;
  let totalBytes = 0;

  for (const [rawPath, entry] of entries) {
    // No filesystem-traversal guard needed: jszip normalises `..`
    // segments out of entry paths, and the approve flow uploads files
    // via the Forgejo content API (repo-relative paths, no fs writes).
    const contents = await readZipEntryCapped(entry, {
      maxFileSizeBytes,
      remainingTotalBytes: maxTotalBytes - totalBytes,
      maxTotalBytes,
      path: rawPath,
    });
    totalBytes += contents.length;
    files.push({
      path: rawPath,
      sha256: createHash('sha256').update(contents).digest('hex'),
      sizeBytes: contents.length,
    });
    if (rawPath === MANIFEST_PATH) {
      manifestRaw = contents.toString('utf8');
    }
  }

  if (manifestRaw === null) {
    throw new Error(`bundle is missing required file: ${MANIFEST_PATH}`);
  }

  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestRaw);
  } catch (err) {
    throw new Error(`${MANIFEST_PATH} is not valid JSON: ${(err as Error).message}`);
  }

  // Deterministic ordering so the file list is stable across submissions.
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, manifest };
}

// ---------------------------------------------------------------------------
// F-E E5 — screenshot capture (convention-based bundle discovery).
// ---------------------------------------------------------------------------

/** A validated, magic-byte-checked screenshot extracted from a bundle. */
export type ExtractedScreenshot = {
  /** 0-based gallery position (display order = ascending bundle-path order). */
  index: number;
  /** Normalised extension (jpg, not jpeg) used for the stored object key + content-type. */
  ext: ScreenshotExtension;
  /** MIME type derived from the validated magic bytes (NOT the filename). */
  contentType: string;
  /** Raw decompressed image bytes. */
  content: Buffer;
};

const SCREENSHOT_CONTENT_TYPE: Record<ScreenshotExtension, string> = {
  png: 'image/png',
  webp: 'image/webp',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
};

/**
 * A screenshot filename under `screenshots/` may ONLY be a flat, safe name:
 * no nested dirs, no path-traversal, no leading dot, just `[A-Za-z0-9._-]`
 * before the extension. This rejects `screenshots/../evil`, `screenshots/a/b.png`
 * (sub-dir), `screenshots/.hidden.png`, and odd/encoded names — the entry must
 * be exactly `screenshots/<name>.<ext>` at the top of the screenshots dir.
 */
const SCREENSHOT_NAME_REGEX = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * Validate that `buf` actually IS an image of the claimed extension by its
 * magic bytes — the file EXTENSION is never trusted (a `.png` that is really a
 * script/HTML/SVG payload must be REJECTED). This is the core anti-abuse check
 * for publisher-supplied images: the public gallery only ever serves bytes that
 * passed this gate, with the content-type derived from the bytes, not the name.
 *
 *   - PNG  : 89 50 4E 47 0D 0A 1A 0A   (8-byte signature)
 *   - JPEG : FF D8 FF                   (SOI marker)
 *   - WebP : "RIFF" .... "WEBP"         (RIFF container, WEBP fourCC at byte 8)
 *
 * Returns the normalised extension the bytes match, or null if the bytes don't
 * match the claimed extension's signature (claimed-vs-actual must agree — a real
 * JPEG uploaded as `.png` is rejected too, so the content-type we serve is
 * always correct + consistent with the stored key).
 */
export function detectImageType(
  buf: Buffer,
  claimedExt: ScreenshotExtension
): ScreenshotExtension | null {
  // Shared sniffer ({@link sniffImageFormat}) under this caller's rules: full 8-byte PNG
  // signature, no GIF, no minimum length beyond each signature's own. The WebP markers ignore the
  // high bit only because this function's original `toString('ascii')` comparison did.
  const format = sniffImageFormat(buf, {
    formats: ['png', 'jpeg', 'webp'],
    pngSignature: 'full',
    webpFourCcIgnoresHighBit: true,
  });
  const isPng = format === 'png';
  const isJpeg = format === 'jpeg';
  const isWebp = format === 'webp';

  // The bytes must match the claimed extension's family. `.jpg`/`.jpeg` are the
  // same format → both require the JPEG signature and normalise to `jpg`.
  if (claimedExt === 'png') return isPng ? 'png' : null;
  if (claimedExt === 'webp') return isWebp ? 'webp' : null;
  if (claimedExt === 'jpg' || claimedExt === 'jpeg') return isJpeg ? 'jpg' : null;
  return null;
}

/** Parse + lower-case the extension of a `screenshots/<name>.<ext>` entry. */
function screenshotExt(filename: string): ScreenshotExtension | null {
  const dot = filename.lastIndexOf('.');
  if (dot <= 0) return null; // no extension, or a dotfile with no name
  const ext = filename.slice(dot + 1).toLowerCase();
  return (SCREENSHOT_EXTENSIONS as readonly string[]).includes(ext)
    ? (ext as ScreenshotExtension)
    : null;
}

/**
 * F-E E5 — auto-discover + validate publisher screenshots from a bundle ZIP.
 *
 * Convention-based (decision #2): no SDK manifest field. Any entry directly
 * under the reserved `screenshots/` dir whose name parses to an accepted image
 * extension is a candidate. Each candidate is validated:
 *   - NAME      — flat safe name only (SCREENSHOT_NAME_REGEX); no sub-dirs, no
 *                 `..`, no leading dot, no odd/encoded names. Anything that
 *                 isn't `screenshots/<safe-name>.<ext>` is REJECTED.
 *   - SIZE      — per-screenshot cap (MAX_SCREENSHOT_SIZE_BYTES), tighter than
 *                 the generic per-file cap. Read via the streaming capped reader
 *                 so an oversized entry aborts before fully materialising.
 *   - MAGIC     — the BYTES must match the claimed extension's image signature
 *                 (detectImageType); a `.png` that isn't a real PNG is REJECTED.
 *   - COUNT     — at most MAX_SCREENSHOTS; the (N+1)th is REJECTED (NOT silently
 *                 truncated) so a publisher can't bury non-image payloads past a
 *                 truncation boundary.
 *
 * No `screenshots/` dir (or only the bare dir entry) → returns `[]` (fine).
 *
 * Pure + DB/MinIO-free so it's unit-testable; called at submit (fail-fast
 * validation) AND at approve (materialise to MinIO + the app_blocks row).
 * Index = ascending bundle-path order, so the gallery order is deterministic
 * and stable across re-submits.
 *
 * Throws (with a human-readable message the submit route surfaces inline) on
 * any cap/validation breach — the WHOLE submission is rejected, consistent with
 * the existing bundle-validation failure semantics (no partial capture).
 */
export async function extractScreenshots(
  bundleBuffer: Buffer,
  opts: { maxScreenshots?: number; maxScreenshotSizeBytes?: number } = {}
): Promise<ExtractedScreenshot[]> {
  const maxScreenshots = opts.maxScreenshots ?? MAX_SCREENSHOTS;
  const maxScreenshotSizeBytes = opts.maxScreenshotSizeBytes ?? MAX_SCREENSHOT_SIZE_BYTES;

  const zip = await JSZip.loadAsync(bundleBuffer);

  // Candidate entries: non-dir files whose path begins with `screenshots/`.
  // Sort by path so the gallery index is deterministic regardless of ZIP order.
  const candidates = Object.entries(zip.files)
    .filter(([rawPath, entry]) => !entry.dir && rawPath.startsWith(SCREENSHOT_DIR))
    .sort(([a], [b]) => a.localeCompare(b));

  // COUNT cap — reject (don't truncate) so nothing is silently dropped.
  if (candidates.length > maxScreenshots) {
    throw new Error(
      `bundle has ${candidates.length} files under ${SCREENSHOT_DIR} (max ${maxScreenshots} screenshots)`
    );
  }

  const out: ExtractedScreenshot[] = [];
  for (const [rawPath, entry] of candidates) {
    const filename = rawPath.slice(SCREENSHOT_DIR.length);
    // NAME: must be a flat safe filename — no nested path, no traversal, no
    // leading dot. (jszip already normalises `..`, but reject any residual
    // slash / odd name explicitly rather than rely on that.)
    if (
      filename.includes('/') ||
      filename.includes('\\') ||
      !SCREENSHOT_NAME_REGEX.test(filename)
    ) {
      throw new Error(
        `invalid screenshot filename "${rawPath}" — only flat names like ${SCREENSHOT_DIR}shot-1.png are allowed (no sub-directories, no "..", no leading dot)`
      );
    }
    const claimedExt = screenshotExt(filename);
    if (!claimedExt) {
      throw new Error(
        `screenshot "${rawPath}" must be one of: ${SCREENSHOT_EXTENSIONS.join(', ')}`
      );
    }
    // SIZE: stream with the tighter screenshot cap; aborts mid-stream on breach.
    let content: Buffer;
    try {
      content = await readZipEntryCapped(entry, {
        maxFileSizeBytes: maxScreenshotSizeBytes,
        // Screenshots also count against the generic aggregate budget, but the
        // bundle already passed extractBundleMetadata's aggregate cap; here we
        // only need the per-screenshot bound, so the "remaining" budget is the
        // per-file cap itself (any single screenshot over its own cap aborts).
        remainingTotalBytes: maxScreenshotSizeBytes,
        maxTotalBytes: maxScreenshotSizeBytes,
        path: rawPath,
      });
    } catch (err) {
      // Re-wrap the generic over-cap message into a screenshot-specific one.
      throw new Error(
        `screenshot "${rawPath}" is over ${maxScreenshotSizeBytes} bytes (max ${maxScreenshotSizeBytes} per screenshot)`
      );
    }
    // MAGIC: the bytes must actually be an image of the claimed type.
    const detected = detectImageType(content, claimedExt);
    if (!detected) {
      throw new Error(
        `screenshot "${rawPath}" is not a valid ${claimedExt.toUpperCase()} image (its bytes do not match the expected image signature)`
      );
    }
    out.push({
      index: out.length,
      ext: detected,
      contentType: SCREENSHOT_CONTENT_TYPE[detected],
      content,
    });
  }
  return out;
}

/**
 * F-E E5 — upload validated screenshots to the bundle MinIO under a path scoped
 * by appBlockId (the row that will display them): `screenshots/<appBlockId>/<index>.<ext>`.
 * Content-type is the magic-byte-derived value (never the filename's). Returns
 * the stored-screenshot records persisted to `app_blocks.screenshots`.
 *
 * Called at APPROVE (when appBlockId is known + the bundle has passed review).
 * Idempotent on the key: re-approving the same app overwrites the same objects.
 */
export type StoredScreenshot = {
  key: string;
  index: number;
  ext: ScreenshotExtension;
  contentType: string;
  /**
   * F-E E5 autogen — true when this record was machine-captured (verify-runner
   * screenshot of the running block) rather than publisher-supplied. The public
   * serving route ignores this field; it exists so the deploy/backfill autogen
   * path can detect "this app only has an autogenerated shot" and a later
   * publisher upload (re-approve) is preferred (a dev re-approve overwrites the
   * whole `screenshots` array with the bundle's records, dropping this flag).
   */
  autogenerated?: boolean;
};

export async function storeScreenshots(
  appBlockId: string,
  screenshots: ExtractedScreenshot[]
): Promise<StoredScreenshot[]> {
  if (screenshots.length === 0) return [];
  const { getBundleBucket, getBundleS3Client } = await import('~/utils/bundle-s3');
  const client = getBundleS3Client();
  const bucket = getBundleBucket();
  const stored: StoredScreenshot[] = [];
  for (const s of screenshots) {
    const key = `screenshots/${appBlockId}/${s.index}.${s.ext}`;
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: s.content,
        ContentType: s.contentType,
      })
    );
    stored.push({ key, index: s.index, ext: s.ext, contentType: s.contentType });
  }
  return stored;
}

/**
 * Diff two file lists (by path + sha256). Returns added/removed/changed
 * paths plus the new file list embedded (so the next submission can diff
 * against it without re-fetching the bundle).
 */
export function computeFileDiff(
  currentFiles: FileMeta[],
  previousFiles: FileMeta[] | null
): FileSummary {
  if (previousFiles === null) {
    return {
      files: currentFiles,
      added: currentFiles.map((f) => f.path),
      removed: [],
      changed: [],
    };
  }
  const prevByPath = new Map(previousFiles.map((f) => [f.path, f]));
  const currByPath = new Map(currentFiles.map((f) => [f.path, f]));
  const added: string[] = [];
  const removed: string[] = [];
  const changed: string[] = [];
  for (const [path, file] of currByPath) {
    const prev = prevByPath.get(path);
    if (!prev) {
      added.push(path);
    } else if (prev.sha256 !== file.sha256) {
      changed.push(path);
    }
  }
  for (const path of prevByPath.keys()) {
    if (!currByPath.has(path)) removed.push(path);
  }
  added.sort();
  removed.sort();
  changed.sort();
  return { files: currentFiles, added, removed, changed };
}

// ---------------------------------------------------------------------------
// Per-file LINE-level diff for the moderator review UI.
//
// The file-level summary (computeFileDiff) tells a mod WHICH files changed; this
// computes the unified line diff of WHAT changed inside each changed/added text
// file between the pending bundle and the previous approved version, so the
// reviewer can read the actual code change in the modal instead of clicking out
// to Forgejo for every file.
//
// HARD BOUNDS (the correctness concern — never load unbounded content into the
// response or memory):
//   - TEXT FILES ONLY: a binary file (by extension or a NUL byte in the first
//     few KiB of either side) is reported as `skipped: 'binary'`, never diffed.
//   - PER-FILE BYTE CAP: a file whose current OR previous side exceeds
//     MAX_DIFF_FILE_BYTES is reported `skipped: 'too-large'` (no diff computed).
//   - PER-FILE LINE CAP: a unified diff that produces more than MAX_DIFF_LINES
//     total hunk lines is elided (`skipped: 'diff-too-large'`) and its lines
//     dropped from the payload.
//   - TOTAL FILE CAP: at most MAX_DIFF_FILES files are diffed; the rest are
//     reported `skipped: 'file-cap'` so the UI can point them at Forgejo.
// Every elision is explicitly marked so the UI shows "diff too large / binary —
// view in Forgejo" rather than silently omitting a change.
// ---------------------------------------------------------------------------

/** Why a changed/added file's line diff was NOT inlined (UI shows the Forgejo
 *  fallback for these). `null` ⇒ the diff is present in `hunks`. */
export type DiffSkipReason = 'binary' | 'too-large' | 'diff-too-large' | 'file-cap';

/** One contiguous unified-diff hunk for a file (mirrors `diff`'s Hunk shape,
 *  trimmed to what the UI renders). `lines` are prefixed `+`/`-`/` `. */
export type DiffHunk = {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: string[];
};

export type FileLineDiff = {
  path: string;
  /** 'added' (no previous content) or 'changed' (content differs). Removed +
   *  unchanged files are not emitted — the file-level summary already lists
   *  removals, and unchanged files have no diff. */
  changeKind: 'added' | 'changed';
  /** Present iff skipReason is null. Empty array ⇒ no textual change (e.g. a
   *  trailing-newline-only delta that produced no hunks). */
  hunks: DiffHunk[];
  /** null ⇒ diffed; otherwise the file was elided for this reason. */
  skipReason: DiffSkipReason | null;
  added: number;
  removed: number;
};

export type BundleLineDiff = {
  files: FileLineDiff[];
  /** Files the per-file cap elided (changeKind known, no hunks). */
  truncated: boolean;
};

// Bounds. Tuned for a code review UI, not a data export — a single oversized
// file or a generated lockfile diff must never balloon the tRPC response.
const DEFAULT_BINARY_EXTENSIONS = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'bmp',
  'ico',
  'avif',
  'tiff',
  'woff',
  'woff2',
  'ttf',
  'otf',
  'eot',
  'zip',
  'gz',
  'tar',
  'tgz',
  'br',
  '7z',
  'rar',
  'pdf',
  'mp3',
  'mp4',
  'mov',
  'avi',
  'webm',
  'wav',
  'ogg',
  'flac',
  'wasm',
  'so',
  'dll',
  'dylib',
  'bin',
  'exe',
  'class',
  'node',
  'pyc',
  'jar',
  'icns',
  'psd',
  'sketch',
]);
const MAX_DIFF_FILE_BYTES = 256 * 1024; // 256 KiB per side
const MAX_DIFF_LINES = 2000; // total +/-/context lines across all hunks per file
const MAX_DIFF_FILES = 300; // most files we'll diff in one request
const NUL_SNIFF_BYTES = 8192; // bytes inspected for a NUL byte (binary sniff)

/** Extension-based binary check (lower-cased final extension). */
function isBinaryExtension(path: string): boolean {
  const dot = path.lastIndexOf('.');
  if (dot < 0) return false;
  return DEFAULT_BINARY_EXTENSIONS.has(path.slice(dot + 1).toLowerCase());
}

/** NUL-byte sniff over the first NUL_SNIFF_BYTES — a NUL byte never appears in
 *  UTF-8/ASCII text, so it's a reliable binary signal for files an extension
 *  check misses (e.g. an extension-less compiled artifact). */
function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, NUL_SNIFF_BYTES);
  for (let i = 0; i < n; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/**
 * Pure, IO-free per-file unified line diff between the current bundle's files
 * and the previous approved version's files. Operates on already-extracted
 * `{ path, content }` buffers so it's unit-testable without MinIO/Forgejo.
 *
 * Emits ONE entry per added/changed text file (in sorted path order), each
 * either carrying its unified hunks or a `skipReason` marking why it was elided.
 * Removed + unchanged files are omitted (the file summary covers removals;
 * unchanged files have no diff).
 *
 * `previousFiles === null` ⇒ first version: every file is `changeKind:'added'`
 * and diffed against the empty string (whole-file add), still subject to the
 * same binary/size/line caps.
 *
 * Caps are injectable for tests; production passes the module defaults.
 */
export function computeBundleLineDiff(
  currentFiles: Array<{ path: string; content: Buffer }>,
  previousFiles: Array<{ path: string; content: Buffer }> | null,
  opts: {
    maxFileBytes?: number;
    maxDiffLines?: number;
    maxFiles?: number;
  } = {}
): BundleLineDiff {
  const maxFileBytes = opts.maxFileBytes ?? MAX_DIFF_FILE_BYTES;
  const maxDiffLines = opts.maxDiffLines ?? MAX_DIFF_LINES;
  const maxFiles = opts.maxFiles ?? MAX_DIFF_FILES;

  const prevByPath = new Map((previousFiles ?? []).map((f) => [f.path, f.content]));

  // Determine which files to diff: added (not in prev) or changed (bytes
  // differ). Sorted for a deterministic, scannable UI ordering.
  const candidates: Array<{ path: string; changeKind: 'added' | 'changed' }> = [];
  for (const f of currentFiles) {
    const prev = prevByPath.get(f.path);
    if (prev === undefined) {
      candidates.push({ path: f.path, changeKind: 'added' });
    } else if (!prev.equals(f.content)) {
      candidates.push({ path: f.path, changeKind: 'changed' });
    }
  }
  candidates.sort((a, b) => a.path.localeCompare(b.path));

  const currByPath = new Map(currentFiles.map((f) => [f.path, f.content]));
  const files: FileLineDiff[] = [];
  let truncated = false;

  for (let i = 0; i < candidates.length; i++) {
    const { path, changeKind } = candidates[i];
    const curBuf = currByPath.get(path) as Buffer;
    const prevBuf = prevByPath.get(path) ?? null;

    // TOTAL FILE CAP — beyond maxFiles, emit a marker (no diff) so the UI can
    // say "view in Forgejo" rather than silently dropping the file.
    if (i >= maxFiles) {
      truncated = true;
      files.push({ path, changeKind, hunks: [], skipReason: 'file-cap', added: 0, removed: 0 });
      continue;
    }

    // BINARY — extension OR NUL-byte sniff on either side.
    if (
      isBinaryExtension(path) ||
      looksBinary(curBuf) ||
      (prevBuf !== null && looksBinary(prevBuf))
    ) {
      files.push({ path, changeKind, hunks: [], skipReason: 'binary', added: 0, removed: 0 });
      continue;
    }

    // PER-FILE BYTE CAP — either side over the cap is elided undiffed.
    if (curBuf.length > maxFileBytes || (prevBuf !== null && prevBuf.length > maxFileBytes)) {
      files.push({ path, changeKind, hunks: [], skipReason: 'too-large', added: 0, removed: 0 });
      continue;
    }

    const oldStr = prevBuf !== null ? prevBuf.toString('utf8') : '';
    const newStr = curBuf.toString('utf8');
    const patch = structuredPatch(path, path, oldStr, newStr, '', '', { context: 3 });

    // PER-FILE LINE CAP — count total emitted hunk lines; elide if over cap.
    let totalLines = 0;
    let added = 0;
    let removed = 0;
    for (const h of patch.hunks) {
      totalLines += h.lines.length;
      for (const line of h.lines) {
        if (line.startsWith('+')) added++;
        else if (line.startsWith('-')) removed++;
      }
    }
    if (totalLines > maxDiffLines) {
      files.push({
        path,
        changeKind,
        hunks: [],
        skipReason: 'diff-too-large',
        added,
        removed,
      });
      continue;
    }

    files.push({
      path,
      changeKind,
      hunks: patch.hunks.map((h) => ({
        oldStart: h.oldStart,
        oldLines: h.oldLines,
        newStart: h.newStart,
        newLines: h.newLines,
        lines: h.lines,
      })),
      skipReason: null,
      added,
      removed,
    });
  }

  return { files, truncated };
}

/**
 * Field-level diff between two manifests. v0 only inspects top-level
 * fields (sufficient for the mod-review UI signal). Embedded objects
 * (iframe, targets, scopes) compare by stableHash so any deep change
 * surfaces.
 */
export function computeManifestDiff(
  currentManifest: Record<string, unknown>,
  previousManifest: Record<string, unknown> | null
): ManifestDiffSummary {
  const exports = registryExportDiff(currentManifest, previousManifest);
  const extensions = storageExtensionsDiff(currentManifest, previousManifest);
  const storageNotices = {
    ...(exports.exported.length > 0 || exports.removed.length > 0
      ? { registryExports: exports }
      : {}),
    ...(extensions ? { storageExtensions: extensions } : {}),
  };
  if (previousManifest === null) {
    return {
      kind: 'first-version',
      fields: Object.keys(currentManifest).sort(),
      ...storageNotices,
    };
  }
  const allKeys = new Set([...Object.keys(currentManifest), ...Object.keys(previousManifest)]);
  const added: string[] = [];
  const removed: string[] = [];
  const changed: Array<{ field: string; from: unknown; to: unknown }> = [];
  for (const key of allKeys) {
    const hasCurr = key in currentManifest;
    const hasPrev = key in previousManifest;
    if (hasCurr && !hasPrev) {
      added.push(key);
    } else if (!hasCurr && hasPrev) {
      removed.push(key);
    } else if (hasCurr && hasPrev) {
      const a = currentManifest[key];
      const b = previousManifest[key];
      if (stableHash(a) !== stableHash(b)) {
        changed.push({
          field: key,
          from: summariseValue(b),
          to: summariseValue(a),
        });
      }
    }
  }
  added.sort();
  removed.sort();
  changed.sort((a, b) => a.field.localeCompare(b.field));
  return { kind: 'update', added, removed, changed, ...storageNotices };
}

/**
 * Upload a bundle buffer to MinIO. Idempotent on the SHA — if the same
 * bytes have been uploaded before (e.g. a re-submit) the second put is a
 * no-op overwrite of identical content.
 */
async function storeBundle(bundleBuffer: Buffer, sha256: string): Promise<string> {
  const { bundleKey, getBundleBucket, getBundleS3Client } = await import('~/utils/bundle-s3');
  const key = bundleKey(sha256);
  const client = getBundleS3Client();
  await client.send(
    new PutObjectCommand({
      Bucket: getBundleBucket(),
      Key: key,
      Body: bundleBuffer,
      ContentType: 'application/zip',
      Metadata: { sha256 },
    })
  );
  return key;
}

/**
 * Look up the previous APPROVED publish request for this slug, if any.
 * Returns the stored file map + manifest from that row so we can diff
 * against it without re-fetching the bundle from MinIO.
 *
 * Returns null on first-version submissions.
 */
async function getPreviousApprovedState(
  slug: string,
  excludePublishRequestId?: string
): Promise<{ files: FileMeta[]; manifest: Record<string, unknown> } | null> {
  const { dbRead } = await import('~/server/db/client');
  const prior = await dbRead.appBlockPublishRequest.findFirst({
    where: {
      slug,
      status: 'approved',
      ...(excludePublishRequestId ? { NOT: { id: excludePublishRequestId } } : {}),
    },
    orderBy: { reviewedAt: 'desc' },
    select: { manifest: true, fileSummary: true },
  });
  if (!prior) return null;
  const fileSummary = prior.fileSummary as unknown as FileSummary | null;
  return {
    files: fileSummary?.files ?? [],
    manifest: prior.manifest as Record<string, unknown>,
  };
}

/**
 * Main entry. Orchestrates the full submission pipeline. Returns the
 * inserted row's id + the diff so the UI can render a preview without a
 * second round-trip.
 */
export async function submitVersion(params: SubmitVersionParams): Promise<SubmitVersionResult> {
  const [{ dbRead, dbWrite }, { newUlid, newAppListingId }, { SEMVER_REGEX, SLUG_REGEX }] =
    await Promise.all([
      import('~/server/db/client'),
      import('~/server/utils/app-block-ids'),
      import('~/server/schema/blocks/publish-request.schema'),
    ]);
  const {
    bundleBuffer,
    submittedByUserId,
    submitterIsModerator,
    ownerOnly,
    sourceCommit,
    sourceDirty,
    githubOidcToken,
    sdkFloorOverride,
    onBehalf,
    allowUnmergedPlatformUpdate,
    submittedOnBehalf,
    changelog,
    actionsSubmitCredential,
  } = params;
  // A personal key is allowed only for a submit from GitHub Actions (decided below, after the
  // token is verified); with no token there is nothing to decide, so refuse before any work.
  if (actionsSubmitCredential && !githubOidcToken)
    throw new AppBlocksAuthorCredentialRefusal(APP_BLOCKS_AUTHOR_PERSONAL_KEY_REFUSED);
  if ((onBehalf || submittedOnBehalf) && !submitterIsModerator)
    throw new Error('only a moderator can submit on behalf of an app owner');

  // A staff submit on the owner's behalf ships the OWNER's app in the owner's name: their
  // acceptance is required below (with the editor case), and the moderator's own is not.
  if (!onBehalf) {
    const { assertAcceptedAppDeveloperTerms } = await import('./app-developer-terms.service');
    await assertAcceptedAppDeveloperTerms(submittedByUserId);
  }

  if (bundleBuffer.length > MAX_BUNDLE_SIZE_BYTES) {
    throw new Error(`bundle is ${bundleBuffer.length} bytes (max ${MAX_BUNDLE_SIZE_BYTES})`);
  }
  if (bundleBuffer.length === 0) {
    throw new Error('bundle is empty');
  }

  const bundleSha256 = createHash('sha256').update(bundleBuffer).digest('hex');

  // Extract + validate the bundle FIRST so we have the manifest's
  // blockId / version / name to drive the rest of the pipeline. The
  // manifest is the source of truth — there are no separate form
  // fields the dev could mis-type.
  const { files, manifest: rawManifest } = await extractBundleMetadata(bundleBuffer);
  if (!rawManifest || typeof rawManifest !== 'object') {
    throw new Error(`${MANIFEST_PATH} must contain a JSON object`);
  }
  const manifest = rawManifest as Record<string, unknown>;

  if (typeof manifest.blockId !== 'string') {
    throw new Error('manifest.blockId must be a string');
  }
  if (
    manifest.blockId.length < 3 ||
    manifest.blockId.length > 40 ||
    !SLUG_REGEX.test(manifest.blockId)
  ) {
    throw new Error(
      `manifest.blockId "${manifest.blockId}" must be 3-40 chars, lowercase a-z/0-9/hyphens, start with a letter, end with a letter or digit`
    );
  }
  if (typeof manifest.version !== 'string' || !SEMVER_REGEX.test(manifest.version)) {
    throw new Error(`manifest.version "${manifest.version ?? ''}" must be semver (e.g. 0.1.0)`);
  }
  if (typeof manifest.name !== 'string' || manifest.name.length === 0) {
    throw new Error('manifest.name must be a non-empty string');
  }

  const slug = manifest.blockId;
  const version = manifest.version;

  // Sensitive-scope justification gate — enforced AT SUBMIT (fail-fast, before
  // the MinIO upload + review-repo push). The primary submit path (CLI `app
  // submit` + the web session-submit route) deliberately defers the deep
  // BlockManifestValidator to APPROVE — and approve exempts THIS rule
  // (`enforceSensitiveScopeJustification:false`, to grandfather legacy pending
  // requests) — so without this call the sensitive-scope enforcement shipped in
  // #3451 never fires for a CLI/web-session submit (a live dogfood submitted an
  // `ai:write:budgeted` app with no scopeJustifications and it was accepted).
  // The check needs only the manifest's `scopes` + `scopeJustifications`, both
  // already present in the extracted manifest — no AppContext needed — so we run
  // the targeted rule here via the SAME single-sourced helper the validator
  // uses (DRY; identical message). `assertSensitiveScopesJustified` throws a
  // plain Error, which the CLI route surfaces as a 400 and the web session
  // route surfaces likewise. The deep validation further down runs this rule too; this call
  // keeps its message first.
  assertSensitiveScopesJustified(manifest);

  // F-E E5 — validate publisher screenshots NOW (fail-fast) so a bundle with a
  // too-many / oversized / fake-image / odd-named screenshot is rejected inline
  // in the submit modal rather than silently carried to the mod queue. The
  // bytes themselves are re-extracted + uploaded at APPROVE (when appBlockId is
  // known); here we only assert they pass every cap/magic-byte/name gate.
  await extractScreenshots(bundleBuffer);

  // MODULE-GRAPH LINT — REFUSED HERE, before any upload, build or review: a no-build bundle whose
  // page imports a module the app server would not send as JavaScript (`./main.ts`, `./App.jsx`),
  // or one it never shipped, loads and never starts. The refusal names the importing file and the
  // specifier (`ModuleGraphRefusal`, returned as `moduleGraphErrors`). A bundle the platform
  // builds (a root package.json) ships source and is not linted. See `bundle-module-graph.ts`.
  {
    const { assertBundleModuleGraphLoads } = await import('./bundle-module-graph');
    await assertBundleModuleGraphLoads(bundleBuffer);
  }

  // iframe.src is PLATFORM-OWNED, not developer-authored. The only valid value
  // is the canonical per-app subdomain root (`https://<slug>.<APPS_DOMAIN>/`),
  // so we DERIVE + stamp it here instead of making the developer hand-type a
  // subdomain that doesn't exist until their app is approved (and rejecting them
  // — after a multi-MiB upload — if they get it wrong). Any dev-supplied or
  // missing iframe.src is overwritten. Stamping now means the stored
  // publish-request manifest, the manifest diff, and everything the mod reviews
  // already carry the canonical value; approve re-stamps defensively and the
  // deep BlockManifestValidator there still validates it against
  // OauthClient.allowedOrigins. Mirrors how trustTier is server-owned.
  const { env } = await import('~/env/server');
  stampCanonicalIframeSrc(manifest, slug, env.APPS_DOMAIN);
  trimManifestStringFields(manifest);

  // 🔴 Before the pending-conflict check, so a non-owner learns nothing about pending state. One
  // read: the row gated here is the row the request links to below (`appBlockId`).
  const existingApp = await dbRead.appBlock.findFirst({
    where: { blockId: slug },
    select: {
      id: true,
      appId: true,
      trustTier: true,
      app: { select: { userId: true, allowedOrigins: true } },
    },
  });
  if (existingApp && !submitterIsModerator) {
    const { mayShipAppVersion } = await import('./app-access.service');
    if (!(await mayShipAppVersion(existingApp.id, submittedByUserId, { ownerOnly })))
      throw new Error(appOwnedByAnotherUser(slug));
  }
  if (!existingApp && ownerOnly) throw new Error(OWNER_ONLY_NEW_APP);
  // An editor ships in the owner's name, so the owner must have accepted too.
  const ownerUserId = existingApp
    ? await resolveAppTermsOwner(existingApp.id, existingApp.app?.userId)
    : undefined;
  // On-behalf: the owner the request names must BE the app's owner, whose acceptance is then the
  // one checked (even when that owner is the submitting moderator, whose own check was skipped).
  if (onBehalf && ownerUserId !== onBehalf.ownerUserId) throw new Error(ON_BEHALF_OWNER_MISMATCH);
  if (typeof ownerUserId === 'number' && (ownerUserId !== submittedByUserId || onBehalf)) {
    const { hasAcceptedAppDeveloperTerms } = await import('./app-developer-terms.service');
    if (!(await hasAcceptedAppDeveloperTerms(ownerUserId)))
      throw new AppDeveloperTermsNotAcceptedError(
        appOwnerTermsRefusalMessage((await import('~/server/utils/url-helpers')).getBaseUrl())
      );
  }

  // Only one pending request per slug at a time. The submitter's own pending version is replaced
  // (below); anyone else's refuses the submit. The partial unique index on (slug) WHERE
  // status='pending' (audit C-4) catches the same-instant race.
  //
  // Other-user collision wording avoids leaking the request id (which is useless to a non-owner —
  // only the original submitter or a mod can act on it).
  const conflicting = await dbRead.appBlockPublishRequest.findFirst({
    where: { slug, status: 'pending' },
    // fileSummary: a staff submit on the owner's behalf is named as one in the refusal.
    // version: what the submit's answer says it replaced.
    select: { id: true, submittedByUserId: true, fileSummary: true, version: true },
  });
  // RESUBMIT REPLACES: the submitter's OWN pending version (whatever its build state) is replaced
  // by the new one rather than asking them to withdraw first, which would also delete a first
  // version's draft listing. Only once every check below has passed (see the replace before the
  // review-repo push): a refused resubmit leaves the pending version, its review and its draft
  // listing exactly as they were. Another user's pending version, a staff submit on the owner's
  // behalf included, is never replaced.
  const replacesOwnPendingId =
    conflicting && conflicting.submittedByUserId === submittedByUserId ? conflicting.id : null;
  if (conflicting && !replacesOwnPendingId) {
    // The owner cannot withdraw a staff submission, so say what it is and when theirs can go in.
    const staffPending = readOnBehalf(conflicting.fileSummary);
    if (staffPending) throw new Error(staffPendingSubmitRefusal(slug));
    throw new Error(
      `slug ${slug} already has a pending submission from another user; wait for it to be reviewed before submitting a different bundle`
    );
  }

  // 🔴 THE INDEX ABOVE NO LONGER COVERS EVERY OPEN REVIEW FOR THIS SLUG.
  //
  // `one_pending_per_slug` is partial-unique on `AppBlockPublishRequest`, and while that
  // table was the ONLY place an on-site app could be re-reviewed it was also an implicit
  // MUTUAL EXCLUSION: one open review per slug, full stop. The owner-republish
  // asset-review route re-queues an on-site listing on `AppListingPublishRequest`
  // instead — an imagery review the block-request modal cannot even render — so the index
  // sits free while a review IS open, and the two queues can be occupied at once.
  //
  // Refusing here shrinks that state rather than teaching each consumer about the split.
  // It costs the owner nothing they could have had anyway: the review arm deliberately
  // leaves the backing block `suspended`, and the subsequent-version approve branch
  // refreshes manifest/version WITHOUT setting `AppBlock.status`, so a version submitted
  // in this window could not serve until the imagery review resolved regardless.
  //
  // 🔴 THIS IS A REACHABILITY REDUCTION, NOT THE GUARANTEE. It cannot restore the old
  // invariant and must not be relied on as if it had: `recordPendingFromPush` mints a
  // pending block request straight off a git push without passing here, and the reverse
  // ordering (submit the version FIRST, while the listing is merely `removed`, then
  // republish) never reaches this check at all. What actually holds the line is
  // `approveRequest`'s (3b-reset) relation filter, which asks which queue owns the review
  // at the point of consumption. See the 🔴 block there.
  //
  // Scoped to a NON-SHADOW request (`revisionOfId: null`): a pending SHADOW media
  // revision is a legitimate concurrent review that has always coexisted with a code
  // submit, and blocking releases on one would be a real regression — a shadow's request
  // row denormalizes the PARENT slug, so a slug-only predicate would catch every one.
  // `kind` is deliberately NOT named: `AppListing.slug` is `@unique`, so slug +
  // non-shadow already pins a single row, and a clause that no fixture can make matter is
  // a clause no mutation can test.
  const conflictingListingReview = await dbRead.appListingPublishRequest.findFirst({
    where: { slug, status: 'pending', appListing: { revisionOfId: null } },
    select: { id: true },
  });
  if (conflictingListingReview) {
    throw new Error(
      `slug ${slug} has a store-listing review open — its store card is awaiting moderator review and the app is suspended until that finishes, so a new version could not go live yet; wait for the listing review to be decided before submitting`
    );
  }

  // For subsequent versions, the request links to the existing app row read (and gated) above.

  // (submit-draft pre-check) W13 draft-at-submit — a FIRST-version submit now also
  // mints the on-site store `AppListing` as a pre-approval DRAFT (kind='onsite',
  // status='draft', appBlockId=NULL) so the author can set listing media
  // (icon/cover/screenshots) WHILE the app is still pending review (they carry
  // forward on approve). Mirrors the proven off-site `submitExternalListing` shape (a
  // draft listing minted at submit, deleted on withdraw — NOT on reject, which keeps it
  // so a rejected developer can fix and re-submit; see `rejectRequest`). Only a first-version
  // submit (`existingApp == null`) is meaningful: a subsequent version already has an
  // approved listing whose media edits go through the shadow-revision path.
  //
  // Fail fast (BEFORE the MinIO upload + review-repo push) if the store slug is
  // already taken in `app_listings` by a NON-reusable listing — the draft reserves
  // `AppListing.slug @unique`, and the friendly error mirrors `submitExternalListing`'s
  // slug pre-check. An existing on-site pre-approval DRAFT for this slug (no backing
  // AppBlock) is a REUSABLE orphan — reuse it idempotently rather than error, so a
  // re-submit never duplicates.
  //
  // 🔴 THIS REUSE IS NOW THE LOAD-BEARING HALF OF THE REJECT→RE-SUBMIT LOOP, not just a
  // tidy-up for a cleanup that didn't run. `rejectRequest` deliberately LEAVES the draft
  // standing (clawgate #302), so the ordinary path for a developer rejected over a
  // fixable problem is: fix it, re-submit the same slug, land HERE, and get their own
  // listing back with its media intact. Narrowing this predicate — or restoring the
  // reject-time delete — silently reintroduces "rejected once ⇒ lost your listing".
  //
  // 🔴 Reuse is OWNER-SCOPED (`userId === submittedByUserId`). An orphan draft keeps its
  // original owner, and the approve transition carries that `userId` FORWARD untouched —
  // so reusing ANOTHER user's orphan would hand them ownership of THIS submitter's
  // approved store listing (the listing-media procs gate on `AppListing.userId`, so they
  // would control its media). A same-slug orphan owned by someone else is therefore
  // treated as TAKEN, exactly like any other foreign listing on the slug.
  let createDraftListing = false;
  if (existingApp == null) {
    const blockIdError = newBlockIdError(slug);
    if (blockIdError) throw new Error(blockIdError);

    const existingSlugListing = await dbRead.appListing.findFirst({
      where: { slug },
      select: { id: true, kind: true, status: true, appBlockId: true, userId: true },
    });
    if (!existingSlugListing) {
      createDraftListing = true;
    } else if (
      !(
        existingSlugListing.kind === 'onsite' &&
        existingSlugListing.status === 'draft' &&
        existingSlugListing.appBlockId == null &&
        existingSlugListing.userId === submittedByUserId
      )
    ) {
      throw new Error(
        `store slug "${slug}" is already taken by another store listing; choose a different blockId`
      );
    }
    // else: a reusable on-site pre-approval draft owned by THIS submitter already exists
    // for this slug → reuse it (idempotent re-submit), so createDraftListing stays false.
  }

  // Deep manifest validation (contentRating / scopes / iframe.sandbox / targets / scope subset /
  // iframe.src origin) — the same check, against the same context, that approve runs, so a
  // manifest a moderator could never approve is refused to its author now instead of after review.
  // Approve still runs it again.
  {
    const { assertManifestValidAtSubmit } = await import('./manifest-submit-validation');
    await assertManifestValidAtSubmit({
      slug,
      manifest,
      trustTier: existingApp?.trustTier ?? null,
      existingAllowedOrigins: existingApp ? existingApp.app?.allowedOrigins ?? [] : null,
      appsDomain: env.APPS_DOMAIN,
    });
  }

  // Diff against the previous approved version (if any).
  const previous = await getPreviousApprovedState(slug);
  const fileSummary = computeFileDiff(files, previous?.files ?? null);
  const manifestDiffSummary = computeManifestDiff(manifest, previous?.manifest ?? null);

  // 🔴 APP STORAGE SCHEMA MIGRATIONS — refused HERE, before the upload and the review-repo push:
  // a collection schema this version narrows (against what the store enforces today) can leave
  // documents already stored unwritable, for this app and every fork writing its collections,
  // unless a declared migration op covers each breaking change. Static diff of the manifests; no
  // document is read. Approve runs the same check again (a push-originated request never passes
  // here). See `storage-schema-migrations.ts`.
  const [
    { assertStorageMigrationsCover, checkStorageMigrations },
    { loadStorageMigrationBaseline },
  ] = await Promise.all([
    import('~/server/services/apps/storage-schema-migrations'),
    import('~/server/services/apps/storage-migration-run.service'),
  ]);
  const baseline = existingApp
    ? await loadStorageMigrationBaseline({ slug })
    : { prev: null, history: [], approved: [] };
  const storageMigrations = checkStorageMigrations(
    baseline.prev,
    manifest,
    baseline.history,
    baseline.approved
  );
  assertStorageMigrationsCover(storageMigrations);
  // APP STORAGE ERASE — a manifest declaring any erase op, covering or not, needs erase on for the
  // app (Flipt `app-blocks-storage-erase`). Approve checks it again. See
  // `storage-erase-run.service.ts`.
  {
    const { assertStorageEraseAllowed } = await import(
      '~/server/services/apps/storage-erase-run.service'
    );
    await assertStorageEraseAllowed({ appBlockId: existingApp?.id, manifest });
  }

  // APP STORAGE EXTENSIONS — refused HERE too, before the upload and the review-repo push: an
  // `extends` added, removed or changed against any approved version; one new or changed from a
  // submitter outside the extensions cohort; and one whose source app's CURRENT approved manifest
  // does not declare the collection, declares it unexportable, makes it an extension itself, or
  // declares a property its schema also declares. A no-op for a manifest with no `extends` that
  // no approved version declared either. Approve runs the same check again. See
  // `storage-extends.ts`.
  {
    const { assertStorageExtends } = await import('~/server/services/apps/storage-extends');
    await assertStorageExtends({
      manifest,
      actorUserId: submittedByUserId,
      prev: baseline.prev,
      approved: baseline.approved,
    });
  }

  // 🔴 APP STORAGE PERMISSION HOOKS — refused HERE too, before the upload and the review-repo push:
  // a declared hook needs the hooks feature on, a hook new or changed against the approved manifest
  // (the baseline above) needs the SUBMITTER in the hooks cohort, and every hook file's bytes in
  // THIS bundle must hash to the sha256 the manifest pins (the source is then recorded by that
  // sha). A no-op for a manifest with no hook. Approve and the git-push path run the same pin. See
  // `storage-hooks.ts`.
  {
    const { pinStorageHooks } = await import('~/server/services/apps/storage-hooks');
    await pinStorageHooks({
      manifest,
      actorUserId: submittedByUserId,
      readApprovedManifest: async () => baseline.prev,
      readFiles: (paths) => readBundleFiles(bundleBuffer, paths),
    });
  }

  // STAFF PLATFORM UPDATES — refused HERE too, before the upload and the review-repo push: a bundle
  // of an existing app that lacks a staff update no approved version has shipped, unless the
  // client sent `allowUnmergedPlatformUpdate` (then what it left out is recorded below for the
  // moderator). Reads only the paths the updates touch. Off with the flag, or while the manual
  // migrations are missing. See `platform-update-bundle-check.ts`.
  const {
    assertBundleHasPlatformUpdates,
    platformUpdatesMissingRecord,
    platformUpdateMissingAdvisories,
  } = await import('./platform-update-bundle-check');
  const platformUpdatesVia = submittedOnBehalf === true ? 'on-behalf' : 'override';
  const platformUpdatesMissing = await assertBundleHasPlatformUpdates({
    appBlockId: existingApp?.id ?? null,
    readFiles: (paths) => readBundleFiles(bundleBuffer, paths),
    allow: allowUnmergedPlatformUpdate === true || submittedOnBehalf === true,
  });
  const platformUpdatesRecorded = platformUpdatesMissingRecord(
    platformUpdatesMissing.missing,
    platformUpdatesVia,
    platformUpdatesMissing
  );

  // GITHUB ACTIONS OIDC — verified HERE: after the validation gates above and before the first
  // side effect (the upload), so a refused token leaves nothing behind. The token is present only
  // when the flag is on (the routes filter it). A token that fails refuses the submit: a bad token
  // means a broken pipeline, not something to skip silently.
  //
  // ⚠ THE ONE-USE `jti` IS SPENT HERE, NOT AT THE END. Verification records it, and the steps
  // below can still fail after that: the bundle upload, the review-repo push, the request insert
  // (including the one-pending-per-slug P2002 race) and the repository pin. Each of those leaves
  // the token spent, so retrying needs a fresh token, i.e. a re-run of the workflow, which is
  // what requests one. No failure here can leave a token accepted twice.
  let actionsRunSource: ActionsRunSource | null = null;
  if (githubOidcToken) {
    const [{ verifyGithubActionsOidcToken }, { assertActionsRunRepositoryPinned }] =
      await Promise.all([
        import('./github-actions-oidc.service'),
        import('./actions-run-source.service'),
      ]);
    actionsRunSource = await verifyGithubActionsOidcToken(githubOidcToken, {
      manifestVersion: version,
      sourceCommit,
    });
    if (actionsSubmitCredential) {
      // A personal API key: allowed only when the verified run is from the repository this app's
      // owner linked (`appBlocksAuthorCredentialRefusal`'s GitHub Actions exception). Refused 403
      // otherwise, before any side effect. The owner-confirmed link replaces the first-submit pin.
      const { authorizeActionsRunSubmit } = await import('./actions-repository-link.service');
      await authorizeActionsRunSubmit({
        db: dbRead,
        credential: actionsSubmitCredential,
        appBlockId: existingApp?.id ?? null,
        appOwnerUserId: existingApp?.app?.userId ?? null,
        submittedByUserId,
        run: actionsRunSource,
      });
    } else {
      // The repository this app's verified submits are pinned to (the first one's); a token from
      // another repository is refused 409. No pin is possible while the columns are missing.
      await assertActionsRunRepositoryPinned(dbRead, slug, actionsRunSource);
    }
  }

  // 🔴 THE STORAGE SDK FLOOR: an app that declares storage on `@civitai/sdk` older than 0.33 cannot
  // parse a document reply, so it is refused here, before anything is stored, whatever
  // `sdkFloorOverride` says (that override covers only the advisory below). See
  // `storage-sdk-floor.ts`; approve runs it again.
  await (
    await import('./storage-sdk-floor')
  ).assertStorageSdkFloor(manifest, async () => bundleBuffer);

  const releaseNotes = await import('./app-release-notes.service');
  const developerNotes = await releaseNotes.screenDeveloperNotes(changelog, {
    isModerator: submitterIsModerator,
  });

  // Upload bundle to MinIO. PutObject is idempotent on the SHA, so a
  // retry after an upstream error reuses the same key safely.
  const key = await storeBundle(bundleBuffer, bundleSha256);

  // OUTDATED SDK: the server's own lockfile reading (never throws, time-bounded) and the client's
  // `--allow-outdated-sdk` claim, stored for the moderator under `fileSummary.sdkFloor` (absent
  // when there is nothing to say). Never refuses. The lockfile read is the one the manifest's
  // `buildCommand` installs from, chosen as the CLI chooses it. See `sdk-floor.ts`.
  const { judgeBundleSdkFloor, sdkFloorRecord, sdkFloorAdvisories } = await import('./sdk-floor');
  const sdkFloor = await judgeBundleSdkFloor(bundleBuffer, manifest.buildCommand);
  const sdkFloorRecorded = sdkFloorRecord(sdkFloor, sdkFloorOverride);

  const publishRequestId = `pubreq_${newUlid()}`;

  // RESUBMIT REPLACES: the submitter's own pending version goes now — after every refusal above,
  // and before the review-repo push below, which overwrites the slug's review source (the old
  // version's review builds read it, so it must not change under a version that stays pending).
  // The bundle upload above is content-addressed and changes nothing. Ordered against a moderator's
  // approve of it (`replaceOwnPendingRequest`). Its review preview, agent and data go with it, as on
  // a withdraw; its draft listing stays (this submit reused it above). A failure from here on (the
  // push, the create) leaves the author with no version in review: the error says so, and a
  // resubmit goes straight in. It is not put back, because the push may already have moved the
  // review source to the new code.
  const replaced = replacesOwnPendingId
    ? await replaceOwnPendingVersion({
        slug,
        publishRequestId: replacesOwnPendingId,
        submittedByUserId,
      })
    : false;
  const replacedVersion =
    replaced && conflicting
      ? { publishRequestId: conflicting.id, version: conflicting.version }
      : null;
  if (replacedVersion) retireReplacedReview(replacedVersion.publishRequestId);
  // What a failure after the replace adds to its error.
  const replacedNote = replacedVersion
    ? ` (your version ${replacedVersion.version} in review was already replaced; submit again)`
    : '';

  // Push the bundle's files into the per-slug review repo on Forgejo so
  // mods can see the actual code (not just the manifest diff) at
  // /apps/review. One repo per slug under civitai-apps-review/<slug>;
  // overwritten on each submit. Separate org from civitai-apps so the
  // build webhook + Tekton don't accidentally fire on these commits.
  //
  // Re-decoding the ZIP buffer is cheap (in-memory; ~50ms for a 50 MiB
  // bundle on a modern node). The alternative — threading the per-file
  // contents through extractBundleMetadata's return shape — would bloat
  // the diff-only call sites that don't need bytes.
  try {
    const { commitFiles, ensureReviewRepo } = await import('./forgejo.service');
    const reviewZip = await JSZip.loadAsync(bundleBuffer);
    const reviewFiles: Array<{ path: string; content: Buffer }> = [];
    // Defense-in-depth: this loop materialises every entry buffer into one
    // in-memory array, so re-apply the same per-file + running-aggregate caps
    // (the bundle was already validated by extractBundleMetadata above; this
    // closes the gap if that's ever bypassed and bounds the resident bytes).
    let reviewTotalBytes = 0;
    for (const [path, entry] of Object.entries(reviewZip.files)) {
      if (entry.dir) continue;
      const content = await readZipEntryCapped(entry, {
        maxFileSizeBytes: MAX_FILE_SIZE_BYTES,
        remainingTotalBytes: MAX_TOTAL_DECOMPRESSED_BYTES - reviewTotalBytes,
        maxTotalBytes: MAX_TOTAL_DECOMPRESSED_BYTES,
        path,
      });
      reviewTotalBytes += content.length;
      reviewFiles.push({ path, content });
    }
    await ensureReviewRepo(slug);
    await commitFiles({
      org: FORGEJO_REVIEW_ORG,
      slug,
      files: reviewFiles,
      message: `Publish request ${version} bundle (sha ${bundleSha256.slice(0, 12)})`,
      replaceAllFiles: true,
    });
  } catch (err) {
    throw new Error(
      `could not push bundle to review repo: ${(err as Error).message}${replacedNote}`
    );
  }

  try {
    await dbWrite.appBlockPublishRequest.create({
      data: {
        id: publishRequestId,
        appBlockId: existingApp?.id ?? null,
        slug,
        submittedByUserId,
        version,
        manifest: manifest as object,
        bundleKey: key,
        bundleSha256,
        bundleSizeBytes: BigInt(bundleBuffer.length),
        fileSummary: {
          ...fileSummary,
          ...(sdkFloorRecorded ? { sdkFloor: sdkFloorRecorded } : {}),
          ...(onBehalf ? { onBehalf: { ...onBehalf, staffUserId: submittedByUserId } } : {}),
          ...(params.submitAuth ? { submitAuth: params.submitAuth } : {}),
          ...(platformUpdatesRecorded ? { platformUpdatesMissing: platformUpdatesRecorded } : {}),
        } as object,
        manifestDiffSummary: manifestDiffSummary as object,
        status: 'pending',
        // #4059 — the client's UNVERIFIED provenance claim, stored as a claim.
        // Passing `undefined` leaves the column NULL (Prisma omits an undefined
        // field), which is what an old client sending nothing must produce:
        // NULL means UNKNOWN in both columns, never "clean".
        //
        // 🔴 `sourceCommit` is NOT `forgejoCommitSha` (written on approve, after
        // the platform's own Forgejo commit succeeds — a SERVER fact about a
        // different repo). Different commits, different repositories, different
        // trust. Never alias, default, or fall back between them.
        sourceCommit,
        sourceDirty,
      },
    });
  } catch (err) {
    // C-4 fix: the partial unique index app_block_publish_requests_one_
    // pending_per_slug catches the race window between our findFirst above
    // and this INSERT — two parallel submitVersion calls for the same slug
    // both pass the app-layer check and arrive here. Convert the raw
    // Postgres unique-violation into the same human-readable message the
    // app-layer check would have surfaced.
    const code = (err as { code?: unknown })?.code;
    if (code === 'P2002') {
      throw new Error(
        `slug ${slug} already has a pending publish request (race window); withdraw the other or retry${replacedNote}`
      );
    }
    throw err;
  }
  // The replaced version names this one, now that it exists (history shows it as replaced).
  if (replacedVersion)
    await markReplacedVersion(replacedVersion.publishRequestId, { publishRequestId, version });

  // A failed save of the typed notes never fails the submit; it adds an advisory instead.
  const releaseNotesNotStored =
    !!developerNotes &&
    !(await releaseNotes.saveDeveloperNotes(dbWrite, {
      publishRequestId,
      requestKind: 'block',
      slug,
      submittedByUserId,
      developerNotes,
    }));
  void releaseNotes.startReleaseNotesGeneration({
    db: dbWrite,
    publishRequestId,
    requestKind: 'block',
    slug,
    loadDiff: () => loadBlockReleaseNotesDiff(publishRequestId, { bundleBuffer }),
  });

  // The verified GitHub Actions run, stored on the request it submitted. No-type columns, so a
  // raw UPDATE after the create rather than a field on it; best-effort (never throws), because the
  // request row already exists. `false` = not recorded (the manual-apply columns are missing).
  let actionsRunSourceRecorded: boolean | undefined;
  if (actionsRunSource) {
    const { writeActionsRunSource } = await import('./actions-run-source.service');
    actionsRunSourceRecorded = await writeActionsRunSource(
      dbWrite,
      publishRequestId,
      actionsRunSource
    );
  }

  // FORK PROVENANCE — copy the app's own server-written fork pair (if any) from its block row
  // onto this request, so the approve can link the store listing. Never from `manifest`. A first
  // version has no block yet and carries nothing here; the fork flow records it on the request
  // itself (`setPublishRequestForkProvenance`). Best-effort and never throws — see the helper.
  {
    const { carryForkProvenanceToPublishRequest } = await import('./app-fork.service');
    await carryForkProvenanceToPublishRequest(dbWrite, { publishRequestId, slug });
  }
  // A FIRST version of a fork: its provenance comes from the server-side fork session the Fork
  // action recorded for this slug, and only when that session is the SUBMITTER's. Never from
  // `manifest` or anything else the client sent. Best-effort and never throws.
  if (existingApp == null) {
    const { applyForkSessionToFirstPublishRequest } = await import('./app-fork-start.service');
    await applyForkSessionToFirstPublishRequest({ publishRequestId, slug, submittedByUserId });
  }

  // SHARED-CONTENT HTML SINK CHECK: the review hold, once the request exists (fire-and-forget).
  scheduleSharedHtmlSinkHold({
    publishRequestId,
    manifest,
    readBundle: async () => bundleBuffer,
  });

  // App Assistant session trace: fired, never awaited, never throws, so a trace that fails or
  // hangs can neither fail nor slow a submit.
  void import('~/server/services/app-assistant/submission-trace.service')
    .then(({ recordSubmissionTrace }) =>
      recordSubmissionTrace({ publishRequestId, slug, submittedByUserId, bundleBuffer })
    )
    .catch(() => undefined);

  // (submit-draft) W13 draft-at-submit — mint the pre-approval on-site draft
  // `AppListing` now that the pending request exists. Ordered AFTER the request create
  // so there is never a draft orphaned without a request: a request without a draft
  // simply falls back to the legacy approve-time create path (new-submits-only compat),
  // while a draft can only exist alongside its request.
  //
  // BEST-EFFORT (log-and-continue, same posture as the approve-path listing writes):
  // the store listing is a convenience and must NEVER fail the primary submit. If the
  // draft create loses a rare slug race (P2002) the pre-check above missed, or hits a
  // transient DB error, the submit still succeeds — the author just can't set media
  // until approve mints the listing the legacy way. Only created for a first-version
  // submit that didn't reuse an existing orphan draft.
  if (createDraftListing) {
    try {
      const { buildListingScalarSync, buildListingIssueTrackerSync } = await import(
        './app-listing-mapper'
      );
      // The manifest's `repository` / `bugs` links are manifest-governed like name/tagline/
      // description, so the draft carries them from the start instead of showing both links
      // empty until approve. Both columns are manual-apply, so each is probed first; a probe
      // that cannot answer reads as "absent" and the link is simply left for approve's re-sync
      // to write, rather than failing the draft create.
      const { sourceRepoAvailable, issueTrackerAvailable } = await probeDraftLinkColumns(
        dbWrite,
        slug
      );
      const scalars = buildListingScalarSync({
        manifest,
        blockId: slug,
        category: typeof manifest.category === 'string' ? manifest.category : null,
        sourceRepoAvailable,
      });
      const draftListingId = newAppListingId();
      await dbWrite.appListing.create({
        data: {
          id: draftListingId,
          kind: 'onsite',
          status: 'draft',
          slug,
          name: scalars.name,
          tagline: scalars.tagline,
          description: scalars.description,
          category: scalars.category,
          // Absent (not null) when the column is unavailable — see `buildListingScalarSync`.
          ...(scalars.sourceRepoUrl !== undefined ? { sourceRepoUrl: scalars.sourceRepoUrl } : {}),
          // Seed the maturity rating from the submitted manifest (approve re-syncs it
          // authoritatively from the AppBlock); default SFW so an omitted rating is never
          // mature. Drives the asset NSFW-scan threshold while pending.
          contentRating: typeof manifest.contentRating === 'string' ? manifest.contentRating : 'g',
          // No backing AppBlock until approve — the draft is tied to its pending request
          // purely by the shared, @unique slug.
          appBlockId: null,
          userId: submittedByUserId,
        },
      });
      // `issue_tracker_url` is a no-type column, so it is written by raw SQL after the create,
      // best-effort (a failed write leaves the link for approve's re-sync).
      const tracker = buildListingIssueTrackerSync({ manifest, issueTrackerAvailable });
      if (tracker.write && tracker.value !== null) {
        const { writeIssueTrackerBestEffort, writeListingIssueTrackerUrl } = await import(
          './app-listing-issue-tracker.service'
        );
        const value = tracker.value;
        await writeIssueTrackerBestEffort(`submit draft ${slug}`, () =>
          writeListingIssueTrackerUrl(dbWrite, draftListingId, value)
        );
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[submitVersion] pre-approval draft AppListing create failed (slug=${slug}); submit STANDS — ` +
          `the app is still reviewable and its store listing is minted at approve the legacy way, so the ` +
          `author sets media after approval instead of while pending: ${
            err instanceof Error ? err.message : String(err)
          }`
      );
    }
  }

  // WARN, NEVER BLOCK: never throws; its bundle read is time-bounded (not its scan: `submitAdvisories`).
  const [listing, advisories] = await Promise.all([
    submitListingReadiness({
      slug,
      submittedByUserId,
      existingAppBlockId: existingApp?.id ?? null,
      manifest,
    }),
    import('./submit-advisories')
      .then(({ submitAdvisories }) => submitAdvisories(bundleBuffer))
      .catch(() => []),
  ]);

  announceNewPendingRequest({
    publishRequestId,
    slug,
    version,
    appName: appDisplayName(manifest, slug),
    submittedByUserId,
    origin: 'upload',
  });

  return {
    publishRequestId,
    slug,
    version,
    bundleSha256,
    fileSummary,
    manifestDiffSummary,
    listing,
    storageMigrationWarnings: storageMigrations.warnings,
    ...(actionsRunSourceRecorded === undefined ? {} : { actionsRunSourceRecorded }),
    ...(replacedVersion ? { replaced: replacedVersion } : {}),
    advisories: [
      ...advisories,
      ...(releaseNotesNotStored
        ? [{ code: 'release-notes-not-saved', message: releaseNotes.RELEASE_NOTES_NOT_STORED }]
        : []),
      ...sdkFloorAdvisories(sdkFloor.lockfile, sdkFloor.below),
      ...platformUpdateMissingAdvisories(
        platformUpdatesMissing.missing,
        platformUpdatesVia,
        platformUpdatesMissing
      ),
    ],
  };
}

/**
 * The approve's publish-floor refusal (icon + cover). A distinct class only so the
 * log-and-continue listing block in {@link approveRequest} can let it escape.
 */
class ListingFloorRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ListingFloorRefusal';
  }
}

/**
 * Which manual-apply link columns the submit-time draft may name. Each probe that THROWS (a
 * transient fault, not a missing column) reads as `false`: at draft mint an omitted link is
 * harmless — approve re-syncs both from the manifest — whereas a throw here would cost the
 * author the whole draft.
 */
async function probeDraftLinkColumns(
  db: SourceRepoReadClient & IssueTrackerReadClient,
  slug: string
): Promise<{ sourceRepoAvailable: boolean; issueTrackerAvailable: boolean }> {
  const [{ isSourceRepoColumnAvailable }, { isIssueTrackerColumnAvailable }] = await Promise.all([
    import('./app-listing-source-repo.service'),
    import('./app-listing-issue-tracker.service'),
  ]);
  const probe = async (name: string, run: () => Promise<boolean>) => {
    try {
      return await run();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[submitVersion] ${name} column probe failed (slug=${slug}); the draft is minted without ` +
          `that link and approve writes it: ${err instanceof Error ? err.message : String(err)}`
      );
      return false;
    }
  };
  const [sourceRepoAvailable, issueTrackerAvailable] = await Promise.all([
    probe('source_repo_url', () => isSourceRepoColumnAvailable(db)),
    probe('issue_tracker_url', () => isIssueTrackerColumnAvailable(db)),
  ]);
  return { sourceRepoAvailable, issueTrackerAvailable };
}

/**
 * WARN AT SUBMIT: the store listing's readiness for the submission just queued, so the
 * developer learns NOW, not from a refused approve, that a moderator cannot approve it
 * without an icon and a cover.
 *
 * The listing read is the one `approveRequest` will publish ({@link resolvePublishTarget}),
 * falling back to the app's live listing for an update. `approvalBlocked` is set only for a
 * first go-live, the exact case `approveRequest` refuses. A first version with no listing row
 * reports icon and cover missing with what to do once the listing exists; an update with no
 * on-site listing reports nothing (`null`), as listMyPublishRequests does.
 *
 * BEST-EFFORT: the submit has already been queued, so a failed read yields `null` rather than
 * failing a submission that succeeded.
 */
async function submitListingReadiness(args: {
  slug: string;
  submittedByUserId: number;
  existingAppBlockId: string | null;
  manifest: Record<string, unknown>;
}): Promise<SubmitListingReadiness | null> {
  try {
    const [
      { dbWrite },
      { computeListingProblems, floorProblems, listingProblemInput, listingProblemLinksFrom },
      { loadListingAssetScansBatch },
    ] = await Promise.all([
      import('~/server/db/client'),
      import('./listing-problems'),
      import('./listing-asset-scans'),
    ]);
    const select = {
      id: true,
      kind: true,
      status: true,
      iconId: true,
      coverId: true,
      description: true,
      tagline: true,
      category: true,
      contentRating: true,
      // Only screenshots whose Image is still live, as every other problems read counts them.
      _count: { select: { screenshots: { where: { imageId: { not: null } } } } },
    } as const;
    type Row = {
      id: string;
      kind: string | null;
      status: string;
      iconId: number | null;
      coverId: number | null;
      description: string | null;
      tagline: string | null;
      category: string | null;
      contentRating: string | null;
      _count?: { screenshots?: number };
    };
    // Read on the PRIMARY: the draft may have been created a moment ago.
    const target = await resolvePublishTarget<Row>({
      slug: args.slug,
      submittedByUserId: args.submittedByUserId,
      appBlockId: args.existingAppBlockId,
      select,
    });
    const row =
      target?.listing ??
      ((args.existingAppBlockId
        ? await dbWrite.appListing.findFirst({
            where: { appBlockId: args.existingAppBlockId, kind: 'onsite' },
            select,
          })
        : null) as Row | null);
    if (!row) {
      // An update to an app with no on-site listing: the first-version step below would say
      // "once it is approved" about an app that already is.
      if (args.existingAppBlockId) return null;
      const missing = [...FLOOR_ASSETS];
      return {
        approvalBlocked: false,
        missing,
        nextStep: listingFloorNoListingNextStep(),
        problems: floorProblems(missing),
      };
    }

    const floor = checkListingMeetsFloor(row);
    const missing = floor.ok ? [] : floor.missing;
    const approvalBlocked = !!target?.firstGoLive && missing.length > 0;
    const scans = await loadListingAssetScansBatch(
      [{ id: row.id, iconId: row.iconId, coverId: row.coverId }],
      dbWrite
    );
    // The trust-link nudge. On-site links are manifest-governed: a NEW draft is minted with them,
    // but an existing listing (a reused draft, an update) only takes them at approve, so the
    // SUBMITTED manifest is what this submit is about: its `repository` / `bugs`
    // decide the nudge. The columns are still read, for one thing only — whether each exists
    // here: a link whose column is absent is reported as unknown (no nudge), never as missing.
    const kind = row.kind === 'offsite' ? 'offsite' : 'onsite';
    const [
      { readListingProblemLinkMaps },
      { resolveListingIssueTracker, resolveListingSourceRepo },
      { platformSourceRepoFor },
    ] = await Promise.all([
      import('./app-listing-issue-tracker.service'),
      import('./app-listing-mapper'),
      import('./platform-source-link'),
    ]);
    const linkMaps = await readListingProblemLinkMaps([row.id], dbWrite);
    const links =
      kind === 'onsite'
        ? {
            sourceRepoUrl: linkMaps.sourceRepoUrls.has(row.id)
              ? resolveListingSourceRepo(args.manifest, {
                  current: linkMaps.sourceRepoUrls.get(row.id) ?? null,
                  repo: platformSourceRepoFor(args.slug),
                })
              : undefined,
            issueTrackerUrl: linkMaps.issueTrackerUrls.has(row.id)
              ? resolveListingIssueTracker(args.manifest)
              : undefined,
          }
        : listingProblemLinksFrom(row.id, linkMaps);
    const { problems } = computeListingProblems(
      listingProblemInput(row, {
        kind,
        appRating:
          typeof args.manifest.contentRating === 'string' ? args.manifest.contentRating : null,
        assetScans: scans.get(row.id) ?? [],
        links,
      })
    );
    return {
      approvalBlocked,
      missing,
      nextStep: approvalBlocked ? listingFloorNextStep(missing) : null,
      problems,
    };
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[submitVersion] listing readiness read failed (slug=${args.slug}); submit STANDS, the ` +
        `response carries no listing readiness: ${err instanceof Error ? err.message : String(err)}`
    );
    return null;
  }
}

/**
 * Returns the current user's pending publish_request for `slug`, or null: the version a new
 * submit of `slug` by them would replace (`submitVersion`). Scoped to the caller's own rows
 * so other-user collisions don't leak request ids.
 */
export async function getMyPendingForSlug(opts: {
  slug: string;
  userId: number;
}): Promise<{ id: string; version: string; submittedAt: Date } | null> {
  const { dbRead } = await import('~/server/db/client');
  const { slug, userId } = opts;
  const row = await dbRead.appBlockPublishRequest.findFirst({
    where: { slug, status: 'pending', submittedByUserId: userId },
    select: { id: true, version: true, submittedAt: true },
  });
  return row ?? null;
}

/**
 * Replace the submitter's own pending version with the submission being made (see
 * `replaceOwnPendingRequest`, which orders it against a moderator's approve). Returns whether it was
 * replaced; `false` when it left `pending` meanwhile (withdrawn or decided), and the submit goes in.
 */
async function replaceOwnPendingVersion(input: {
  slug: string;
  publishRequestId: string;
  submittedByUserId: number;
}): Promise<boolean> {
  const [{ dbWrite }, { replaceOwnPendingRequest }] = await Promise.all([
    import('~/server/db/client'),
    import('./publish-request-holds.service'),
  ]);
  return dbWrite.$transaction((tx) => replaceOwnPendingRequest(tx, input));
}

/**
 * Name the submission that replaced `publishRequestId` on it (`markReplacedBy`). Best-effort (never
 * throws): the submit has gone in, and an unmarked replaced version reads as plain `withdrawn`.
 */
async function markReplacedVersion(publishRequestId: string, replacedBy: ReplacedBy) {
  try {
    const [{ dbWrite }, { markReplacedBy }] = await Promise.all([
      import('~/server/db/client'),
      import('./publish-request-holds.service'),
    ]);
    await markReplacedBy(dbWrite, { publishRequestId, replacedBy });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[submitVersion] replaced version ${publishRequestId} not marked replaced: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

/** A replaced version's review preview, agent review and review data go, as on a withdraw. */
function retireReplacedReview(publishRequestId: string) {
  void teardownReviewForRequest(publishRequestId);
  void teardownAgentReviewForRequest(publishRequestId);
  void teardownReviewStorageForRequest(publishRequestId);
  closeStorageMigrationRunsOf(publishRequestId);
}

/**
 * Stable, typed failure modes for {@link withdrawRequest}. Callers (the
 * `POST /api/v1/blocks/withdraw` endpoint, the `withdrawPublishRequest` tRPC
 * procedure) switch on `.code` rather than substring-matching the human
 * `message` — so the HTTP/TRPC status mapping can't silently drift if a
 * message string is reworded (a free-text `.includes('own')` map was an
 * ownership-oracle footgun). The `message` is preserved verbatim for logs +
 * the tRPC BAD_REQUEST passthrough.
 *
 *   - NOT_FOUND   — no such row.
 *   - NOT_OWNED   — the row exists but belongs to another user (the endpoint
 *                   collapses this to the SAME response as NOT_FOUND — never an
 *                   ownership oracle).
 *   - NOT_PENDING — the caller owns the row but it is no longer `pending`
 *                   (approved / rejected), so it cannot be withdrawn.
 */
export type WithdrawRequestErrorCode = 'NOT_FOUND' | 'NOT_OWNED' | 'NOT_PENDING';

export class WithdrawRequestError extends Error {
  readonly code: WithdrawRequestErrorCode;
  constructor(code: WithdrawRequestErrorCode, message: string) {
    super(message);
    this.name = 'WithdrawRequestError';
    this.code = code;
  }
}

/**
 * 🔴 Fix #1 (ONSITE reset coverage) — when an owner withdraws the block publish
 * request that `resetOnsiteListingToPending` re-queued, close the reset listing so the
 * owner can't defeat the mod's mandated re-review. This is the onsite mirror of the
 * offsite `closeTerminalListing` pending→removed+`delist` withdraw path.
 *
 * 🔴 DETERMINISTIC (mirrors the offsite `closeTerminalListing` rule): fires whenever an
 * ONSITE `AppListing` for this slug is currently `pending` — i.e. it is IN REVIEW.
 * Onsite listings are created `approved` on approve, so `pending` always means something
 * bounced it back to the queue. It does NOT probe the most-recent moderation event (an
 * intervening report-resolve/dismiss event on the same listing could shift the newest
 * event off `reset-to-pending` and defeat such a probe).
 *
 * 🔴 THERE ARE NOW TWO WRITERS OF ONSITE `status='pending'`, and this comment used to
 * name only one. Besides `resetOnsiteListingToPending` (the mod reset), the owner-facing
 * `republishOwnListing` routes a republish to `pending` when the listing's assets changed
 * since the last approval. Those two are reviewed on DIFFERENT queues — the mod reset
 * re-queues an `AppBlockPublishRequest`, the owner republish an
 * `AppListingPublishRequest` — so a `pending` on-site listing is no longer proof that
 * THIS block request is the review that is open on it. The in-body check refuses to act
 * when a pending listing request owns the row; read it before changing anything here.
 * Flip the listing `pending → removed` (status-guarded TOCTOU) + write a `delist` audit
 * event with the OWNER as actor: the last event is now a takedown, so
 * `republishOwnListing`'s guard FORBIDS the owner and a mod must `relistListing`
 * (`removed → approved`, which also un-suspends the backing block). The block is left
 * `suspended` (already so from the reset) — correct, relist restores it.
 *
 * A first-time submission withdraw (no approved listing yet → no `pending` onsite
 * listing) is a no-op.
 */
async function closeOnsiteResetListingOnWithdraw(opts: {
  slug: string;
  actorUserId: number;
}): Promise<void> {
  const { dbRead, dbWrite } = await import('~/server/db/client');

  const listing = await dbRead.appListing.findFirst({
    where: { slug: opts.slug, kind: 'onsite', status: 'pending' },
    select: { id: true, slug: true },
  });
  if (!listing) return; // not a reset withdraw (first-time submission, or already closed)

  // 🔴 NOT EVERY `pending` ON-SITE LISTING IS THIS WITHDRAW'S BUSINESS ANY MORE, and
  // acting on one that is not would close a review this request has nothing to do with.
  //
  // This function reasons from a SLUG and a listing STATUS — it never looked at which
  // queue owns the review, because there was only one: a `pending` on-site listing meant a
  // mod reset, and a mod reset always leaves a `pending` `AppBlockPublishRequest`, so the
  // withdrawing request WAS the review. The owner-republish asset-review route breaks that
  // coupling: it parks the listing in `pending` with a pending `AppListingPublishRequest`
  // and NO block request at all, so the one-pending-per-slug index is free. `submitVersion`
  // now refuses in that window, but it is not the only producer — `recordPendingFromPush`
  // mints a pending block request straight off a git push without passing that check, and
  // submitting the version BEFORE the republish never passes it either — and withdrawing
  // that version would, without this check, delist a listing whose image review is sitting
  // untouched in the other queue, taking the owner from "waiting for review" to
  // "removed by a moderator, ask a moderator to relist" for pressing Withdraw on something
  // else entirely.
  //
  // So: if a pending LISTING request points at this row, that request owns the review and
  // this one does not. `withdrawExternalRequest` → `closeTerminalListing` is the path that
  // closes it, and it writes the identical `pending → removed` + `delist`. This is a
  // discriminator, NOT a relaxation: nothing here decides whether an owner may self-restore
  // (that is still `republishOwnListing`'s last-event guard), and the mod-reset case —
  // which has no listing request — is completely unaffected.
  const listingReviewOwnsIt = await dbRead.appListingPublishRequest.findFirst({
    where: { appListingId: listing.id, status: 'pending' },
    select: { id: true },
  });
  if (listingReviewOwnsIt) return;

  // A `pending` onsite listing with no listing-request review is a mod reset → close it.
  // Imported here (only on the rare reset branch) to keep the common no-reset withdraw
  // path free of the id-gen module.
  const { newAppListingModerationEventId } = await import('~/server/utils/app-block-ids');
  await dbWrite.$transaction(async (tx) => {
    const flipped = await tx.appListing.updateMany({
      where: { id: listing.id, kind: 'onsite', status: 'pending' },
      data: { status: 'removed' },
    });
    if (flipped.count === 0) return; // raced (mod re-approved/relisted) → leave as-is
    await tx.appListingModerationEvent.create({
      data: {
        id: newAppListingModerationEventId(),
        appListingId: listing.id,
        slug: listing.slug,
        action: 'delist',
        actorUserId: opts.actorUserId,
        reason: null,
        before: { status: 'pending' },
        after: { status: 'removed' },
      },
    });
  });
}

/**
 * W13 draft-at-submit cleanup — on WITHDRAW of a first-version on-site publish request,
 * delete the pre-approval DRAFT `AppListing` minted at submit so the store slug is
 * released and the unreviewed media is discarded.
 *
 * 🔴 WITHDRAW ONLY. A REJECT no longer calls this — see the 🔴 block in `rejectRequest`
 * (clawgate #302). Withdraw is the DEVELOPER abandoning their own submission, so
 * releasing their slug is what they asked for; a reject is a MODERATOR verdict on a
 * submission the developer still wants, and destroying their listing as a side-effect of
 * "please fix your screenshot" is the harm that change removed. The deliberate,
 * mod-initiated version of this delete is `purgeListing`'s on-site orphan-draft branch.
 *
 * Mirrors the off-site `closeTerminalListing` draft branch: a status-guarded
 * `deleteMany` (`status:'draft'`)
 * can never remove an approved/removed row; `AppListingScreenshot` is
 * `onDelete: Cascade` so screenshots go with it, and the underlying `Image` rows are
 * `onDelete: SetNull` (DETACHED, not hard-deleted — same as off-site). Resolved BY SLUG
 * (no request→listing FK). No-op for a subsequent-version request (no such draft), an
 * already-cleaned draft, or a legacy pre-ship pending request.
 *
 * 🔴 DO NOT "CONSOLIDATE" THIS CLAUSE WITH `getMyListingForApp`'s. They look identical —
 * this one still spells the exact pre-approval-draft shape that one used to — and
 * civitai/civitai#3984 WIDENED that one to `{ slug, revisionOfId: null }` (any top-level
 * listing, either kind, any status) because it is a READ whose access is enforced by the
 * owner gate downstream. THIS is a `deleteMany` with no gate after it and no owner
 * predicate: the same widening here would hard-delete whatever top-level row holds that
 * slug — an off-site listing, an APPROVED listing, another user's listing — and there is
 * nothing downstream to refuse it. The narrowness IS the authorization.
 */
async function deleteOnsiteDraftListingForSlug(opts: { slug: string }): Promise<void> {
  const { dbWrite } = await import('~/server/db/client');
  await dbWrite.appListing.deleteMany({
    // 🔴 NARROW ON PURPOSE — see the 🔴 note above (civitai/civitai#3984). Destructive.
    where: { slug: opts.slug, kind: 'onsite', appBlockId: null, status: 'draft' },
  });
}

/**
 * Close a decided-against request's App Storage migration runs (reserved at a refused or failed
 * approve) at once, so they stop gating the app's next approve. Fire-and-forget and never rejects,
 * like the review teardowns beside its calls; the resume job closes them anyway.
 */
function closeStorageMigrationRunsOf(publishRequestId: string): void {
  void (async () => {
    try {
      const { closeStorageMigrationRunsForRequest } = await import(
        '~/server/services/apps/storage-migration-run.service'
      );
      await closeStorageMigrationRunsForRequest(publishRequestId);
    } catch {
      // The job's `loadTarget` closes a run whose request is no longer pending or approved.
    }
  })();
}

/**
 * Dev-facing withdrawal of their own pending request. Idempotent
 * (re-withdrawing is a no-op if already withdrawn). Throws a typed
 * {@link WithdrawRequestError} on a missing row, another user's row, or a
 * non-`pending` row.
 *
 * CONCURRENCY (audit S1 — TOCTOU): the `findUnique` only CLASSIFIES the
 * outcome; the actual mutation is a status-guarded `updateMany` keyed on
 * `{ id, status: 'pending' }`, so a withdraw that read `pending` can no longer
 * clobber a row a concurrent `approveRequest` flipped to `approved` between the
 * read and the write (which would desync the live block from its request row
 * and silently break the deploy state machine — `markRequestDeployState`
 * filters on `status='approved'`). If the guarded write matches 0 rows despite
 * the earlier pending classification, we re-read and resolve the race: now
 * `withdrawn` → idempotent success; now `approved`/`rejected` → NOT_PENDING.
 * This makes the "refuses to withdraw a non-pending request" guarantee TRUE
 * under concurrency.
 *
 * NOTE: a withdraw landing in the MIDDLE of an in-flight `approveRequest` (the
 * dev withdraws at the exact instant a mod approves) can still leave an
 * approved/withdrawn split — that direction is mod-initiated, lower severity,
 * pre-existing, and NOT worsened here; the dangerous scriptable
 * (dev-self-service) direction is the one closed by the guard above. Tracked as
 * a follow-up to harden `approveRequest` symmetrically.
 */
export async function withdrawRequest(opts: {
  publishRequestId: string;
  userId: number;
}): Promise<void> {
  const { dbRead, dbWrite } = await import('~/server/db/client');
  const { publishRequestId, userId } = opts;
  const row = await dbRead.appBlockPublishRequest.findUnique({
    where: { id: publishRequestId },
    // deployState (#2831): a dev who self-withdraws a request they previewed must
    // also tear down the review env — otherwise the review Deployment/IngressRoute
    // orphans (the apply Job's ttlSecondsAfterFinished only reaps the Job, not the
    // workloads it applied). Captured here so we can fire teardownReviewForRequest
    // after the withdraw lands.
    // `slug` (Fix #1 onsite coverage): a withdraw of a mod-mandated reset re-queue must
    // close the reset listing so the owner can't defeat the re-review — see below.
    select: { id: true, status: true, submittedByUserId: true, deployState: true, slug: true },
  });
  if (!row) {
    throw new WithdrawRequestError('NOT_FOUND', `publish request ${publishRequestId} not found`);
  }
  if (row.submittedByUserId !== userId) {
    throw new WithdrawRequestError('NOT_OWNED', 'you can only withdraw your own publish requests');
  }
  if (row.status === 'withdrawn') return;
  if (row.status !== 'pending') {
    throw new WithdrawRequestError(
      'NOT_PENDING',
      `cannot withdraw a request in status ${row.status}`
    );
  }
  const hadReviewPreview =
    typeof row.deployState === 'string' && row.deployState.startsWith('preview-');

  // Status-guarded write: only flip a STILL-`pending` row. This is the atomic
  // step that closes the TOCTOU window against a concurrent approve. Under the app lock an
  // approve's claim takes, and refused while one runs: the approve has already written outside
  // its transaction (the listing, the block, the commit), and its final compare-and-set on
  // `pending` would then leave the app half-approved.
  const { lockAppAndReadApproveRunning } = await import('./publish-request-holds.service');
  const { count } = await dbWrite.$transaction(async (tx) => {
    if (await lockAppAndReadApproveRunning(tx, row.slug))
      throw new WithdrawRequestError(
        'NOT_PENDING',
        'a moderator is approving this version right now, so it cannot be withdrawn; check it again once that finishes'
      );
    return tx.appBlockPublishRequest.updateMany({
      where: { id: publishRequestId, status: 'pending' },
      data: { status: 'withdrawn' },
    });
  });
  if (count > 0) {
    // 🔴 Fix #1 (ONSITE coverage): if this withdrawn request was a MOD-MANDATED reset
    // re-queue (`resetOnsiteListingToPending` bounced an approved onsite listing to
    // `pending` + suspended the block + cloned this pending request), the owner
    // withdrawing it must NOT leave them able to defeat the re-review. Close the reset
    // listing to `removed` + write a `delist` event (the onsite mirror of the offsite
    // `closeTerminalListing` withdraw path) so `republishOwnListing`'s guard FORBIDS an
    // owner self-restore — a mod must `relistListing` (which also un-suspends the
    // block). A first-time submission withdraw has no `pending` onsite listing → no-op.
    await closeOnsiteResetListingOnWithdraw({ slug: row.slug, actorUserId: userId });
    // W13 draft-at-submit — also delete a FIRST-version pre-approval DRAFT listing
    // (disjoint from the reset case above, which targets a `pending` on-site listing;
    // a first-time draft is `status='draft'`). Release the slug + drop unreviewed
    // media. Best-effort: the withdraw has already committed, so a cleanup failure must
    // never fail the outcome (the slug stays reserved until a later cleanup / mod
    // delete — recoverable).
    try {
      await deleteOnsiteDraftListingForSlug({ slug: row.slug });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[withdrawRequest] pre-approval draft cleanup failed (id=${publishRequestId}, slug=${row.slug}); ` +
          `withdraw STANDS: ${err instanceof Error ? err.message : String(err)}`
      );
    }
    // MOD REVIEW SANDBOX (#2831) — tear down any review env spun up for this
    // request. Best-effort + non-blocking (mirrors approveRequest/rejectRequest):
    // the withdraw has already committed, so a teardown failure must never affect
    // the outcome. Gated on a preview actually having been started so the common
    // no-preview withdraw does zero extra k8s work.
    if (hadReviewPreview) void teardownReviewForRequest(publishRequestId);
    // AGENTIC REVIEW (P1, audit #1) — tear down any review AGENT UNCONDITIONALLY:
    // an agent can run without a sandbox preview, so this must not be gated on
    // hadReviewPreview. Idempotent no-op when no agent was dispatched.
    void teardownAgentReviewForRequest(publishRequestId);
    // Review document-store data — unconditional for the same reason (no preview needed).
    void teardownReviewStorageForRequest(publishRequestId);
    closeStorageMigrationRunsOf(publishRequestId);
    return;
  }
  if (count === 0) {
    // The row changed under us between the classify-read and the guarded write
    // (lost the race). Re-read from the PRIMARY (`dbWrite`) — a replica read
    // could be lag-stale and still report `pending`, which would mis-resolve
    // the race — and decide the authoritative outcome.
    const after = await dbWrite.appBlockPublishRequest.findUnique({
      where: { id: publishRequestId },
      select: { status: true },
    });
    if (!after || after.status === 'withdrawn') {
      // Raced into withdrawn (or vanished) → idempotent success, no throw. Still
      // fire the review teardown (idempotent) in case THIS call observed a
      // preview but a concurrent withdraw committed first without tearing it down.
      if (hadReviewPreview) void teardownReviewForRequest(publishRequestId);
      // AGENTIC REVIEW (P1, audit #1) — unconditional agent teardown (idempotent).
      void teardownAgentReviewForRequest(publishRequestId);
      void teardownReviewStorageForRequest(publishRequestId);
      closeStorageMigrationRunsOf(publishRequestId);
      return;
    }
    // Raced into approved/rejected → the not-pending guarantee, now true under
    // concurrency.
    throw new WithdrawRequestError(
      'NOT_PENDING',
      `cannot withdraw a request in status ${after.status}`
    );
  }
}

/**
 * Re-fetch the bundle from MinIO and extract path → content map. Used
 * during approve to push files to Forgejo. Returns Buffer per file (we
 * need binary fidelity for non-text files).
 */
/** Fetch the raw bundle ZIP bytes from MinIO by key. */
async function fetchBundleBuffer(bundleKey: string): Promise<Buffer> {
  const { getBundleBucket, getBundleS3Client } = await import('~/utils/bundle-s3');
  const client = getBundleS3Client();
  const obj = await client.send(
    new GetObjectCommand({ Bucket: getBundleBucket(), Key: bundleKey })
  );
  if (!obj.Body) throw new Error(`bundle ${bundleKey} not found in S3`);
  const bytes = await obj.Body.transformToByteArray();
  return Buffer.from(bytes);
}

/** Extract every file's bytes from an in-memory bundle ZIP, re-applying the
 *  per-file + running-aggregate caps via the streaming reader. */
async function extractBundleFilesFromBuffer(
  bundleBuffer: Buffer
): Promise<Array<{ path: string; content: Buffer }>> {
  const zip = await JSZip.loadAsync(bundleBuffer);
  const out: Array<{ path: string; content: Buffer }> = [];
  // Defense-in-depth: re-apply per-file + running-aggregate caps via the same
  // streaming reader. This reads our own already-validated stored bundle so
  // it's lower-risk, but it bounds the all-files-in-memory array all the same.
  let totalBytes = 0;
  for (const [path, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const content = await readZipEntryCapped(entry, {
      maxFileSizeBytes: MAX_FILE_SIZE_BYTES,
      remainingTotalBytes: MAX_TOTAL_DECOMPRESSED_BYTES - totalBytes,
      maxTotalBytes: MAX_TOTAL_DECOMPRESSED_BYTES,
      path,
    });
    totalBytes += content.length;
    out.push({ path, content });
  }
  return out;
}

/**
 * The bytes of the named files of an in-memory bundle ZIP (a path the bundle lacks is absent from
 * the map), under the same per-file + aggregate caps. For the permission-hook pin
 * (`storage-hooks.ts`), which reads a handful of files and not the whole bundle.
 */
async function readBundleFiles(
  bundleBuffer: Buffer,
  paths: readonly string[]
): Promise<Map<string, Buffer>> {
  const zip = await JSZip.loadAsync(bundleBuffer);
  const out = new Map<string, Buffer>();
  let totalBytes = 0;
  for (const path of paths) {
    const entry = Object.hasOwn(zip.files, path) ? zip.files[path] : undefined;
    if (!entry || entry.dir) continue;
    const content = await readZipEntryCapped(entry, {
      maxFileSizeBytes: MAX_FILE_SIZE_BYTES,
      remainingTotalBytes: MAX_TOTAL_DECOMPRESSED_BYTES - totalBytes,
      maxTotalBytes: MAX_TOTAL_DECOMPRESSED_BYTES,
      path,
    });
    totalBytes += content.length;
    out.set(path, content);
  }
  return out;
}

/**
 * The files of an in-memory bundle ZIP the shared-content HTML sink check reads, and whether the
 * platform builds the bundle (`sinkCheckSourcePaths`, decided from EVERY file path: a built bundle
 * skips dependencies, build output and tests; an as-shipped one reads every served script and
 * markup file), under the same per-file + aggregate caps. A cap breach throws.
 */
async function readBundleSourceFiles(bundleBuffer: Buffer): Promise<SinkCheckSource> {
  const { sinkCheckSourcePaths } = await import('./shared-html-sink-check');
  const zip = await JSZip.loadAsync(bundleBuffer);
  const entries = new Map(Object.entries(zip.files).filter(([, entry]) => !entry.dir));
  const { built, paths } = sinkCheckSourcePaths(entries.keys());
  const files: Array<{ path: string; content: Buffer }> = [];
  let totalBytes = 0;
  for (const path of paths) {
    const entry = entries.get(path);
    if (!entry) continue;
    const content = await readZipEntryCapped(entry, {
      maxFileSizeBytes: MAX_FILE_SIZE_BYTES,
      remainingTotalBytes: MAX_TOTAL_DECOMPRESSED_BYTES - totalBytes,
      maxTotalBytes: MAX_TOTAL_DECOMPRESSED_BYTES,
      path,
    });
    totalBytes += content.length;
    files.push({ path, content });
  }
  return { built, files };
}

/**
 * The shared-content HTML sink check's hold for a request just recorded: fired, never awaited,
 * never throws (`syncSharedHtmlSinkHold`), so it can neither fail nor slow a submission. The
 * approve runs the check again and places a hold this missed. See `shared-html-sink-check.service.ts`.
 */
function scheduleSharedHtmlSinkHold(input: {
  publishRequestId: string;
  manifest: unknown;
  readBundle: () => Promise<Buffer>;
}): void {
  void (async () => {
    // The pure applicability test first: an app that declares no shared storage loads nothing else.
    const { appRendersSharedContent } = await import('./shared-html-sink-check');
    if (!appRendersSharedContent(input.manifest)) return;
    const [{ dbWrite }, { syncSharedHtmlSinkHold }] = await Promise.all([
      import('~/server/db/client'),
      import('./shared-html-sink-check.service'),
    ]);
    await syncSharedHtmlSinkHold(dbWrite, {
      publishRequestId: input.publishRequestId,
      manifest: input.manifest,
      readSourceFiles: async () => readBundleSourceFiles(await input.readBundle()),
    });
  })().catch(() => undefined);
}

/**
 * The bytes of the named files of the pushed commit `ref` in civitai-apps/<slug> (a path the tree
 * lacks is absent from the map). For the permission-hook pin on the git-push path, which has no
 * bundle: only the hook files are fetched, not the whole tree.
 */
async function readForgejoFilesAtRef(
  slug: string,
  ref: string,
  paths: readonly string[]
): Promise<Map<string, Buffer>> {
  const { listRepoTreeAtRef, getBlobContent } = await import('./forgejo.service');
  const tree = await listRepoTreeAtRef(slug, ref);
  const out = new Map<string, Buffer>();
  for (const path of paths) {
    const blobSha = tree.get(path);
    if (blobSha) out.set(path, await getBlobContent(slug, blobSha));
  }
  return out;
}

async function fetchAndExtractBundleFiles(
  bundleKey: string
): Promise<Array<{ path: string; content: Buffer }>> {
  const bundleBuffer = await fetchBundleBuffer(bundleKey);
  return extractBundleFilesFromBuffer(bundleBuffer);
}

/**
 * Reconstruct a bundle ZIP Buffer from the live Forgejo repo at a given ref.
 *
 * Used by:
 *   - `approveRequest` for a PUSH-ORIGINATED publish request (one the git-push
 *     webhook parked with empty bundle pointers + a real forgejoCommitSha — the
 *     ZIP was never uploaded, so the Forgejo repo at that sha IS the artifact);
 *   - `backfillPublishRequest` to snapshot an existing live app's current HEAD.
 *
 * `ref` is any git ref the Forgejo tree endpoint resolves — a branch name OR a
 * commit SHA. The push path passes the exact pushed sha so the reconstructed
 * bytes match the reviewed commit, not a since-moved branch HEAD.
 *
 * The ZIP is built deterministically (`date: new Date(0)`, entries added in
 * sorted path order) so the same repo state always produces the same bytes →
 * a stable bundleSha256. Blobs are fetched with bounded concurrency (8 in
 * flight) to avoid hammering Forgejo on large repos.
 */
export async function reconstructBundleFromForgejo(slug: string, ref: string): Promise<Buffer> {
  const { listRepoTreeAtRef, getBlobContent } = await import('./forgejo.service');

  // Snapshot the blob tree at the exact ref (commit sha or branch).
  const tree = await listRepoTreeAtRef(slug, ref);
  // Sort by path so the ZIP entry order — and thus the resulting bytes /
  // bundleSha256 — is deterministic regardless of Forgejo's tree ordering.
  const entries = Array.from(tree.entries())
    .map(([path, blobSha]) => ({ path, blobSha }))
    .sort((a, b) => a.path.localeCompare(b.path));

  const CONCURRENCY = 8;
  const files: Array<{ path: string; content: Buffer }> = [];
  for (let i = 0; i < entries.length; i += CONCURRENCY) {
    const batch = entries.slice(i, i + CONCURRENCY);
    const fetched = await Promise.all(
      batch.map(async (e) => ({
        path: e.path,
        content: await getBlobContent(slug, e.blobSha),
      }))
    );
    files.push(...fetched);
  }

  // Build an in-memory ZIP — same shape a developer would have uploaded.
  return deterministicBundleZip(files);
}

/** The publish-request columns that say where a version's bytes live. */
export type RequestBundlePointers = {
  id: string;
  slug: string;
  bundleKey: string | null;
  forgejoCommitSha: string | null;
};

/**
 * A publish request's bundle ZIP, read from whichever of its two origins it has: a ZIP submit
 * (`submitVersion`) stored the upload under `bundleKey`, so that object is the artifact; a
 * git-push or web-editor submit (`recordPendingFromPush`) parked an empty `bundleKey` and the
 * pushed `forgejoCommitSha`, so the repo at that exact sha is the artifact. A ZIP submit wins
 * when a row has both. Never the review repo's HEAD, which a later push can move. Throws for a
 * row with neither pointer; callers that treat that as "nothing to read" check first.
 */
export async function readRequestBundle(request: RequestBundlePointers): Promise<Buffer> {
  if (request.bundleKey) return fetchBundleBuffer(request.bundleKey);
  if (request.forgejoCommitSha) {
    return reconstructBundleFromForgejo(request.slug, request.forgejoCommitSha);
  }
  throw new Error(`publish request ${request.id} has neither a bundle nor a forgejo commit`);
}

export type ListPendingRequestsOptions = {
  limit?: number;
  cursor?: string;
};

/**
 * Compute the file + manifest diff for a PUSH-ORIGINATED publish request from
 * the live Forgejo repo at the pushed ref.
 *
 * The git-push webhook never receives a ZIP, so without this the parked review
 * stores a 0-file summary + a misleading "first-version" manifest diff and the
 * mod approves blind. We reconstruct the bundle from Forgejo (the same bytes
 * approve will build) and run the IDENTICAL extract+diff pipeline submitVersion
 * uses, so the diff is faithful (content-sha256 based) and correctly labelled
 * first-version vs update against the previous approved version.
 */
export async function computePushDiffSummaries(
  slug: string,
  ref: string
): Promise<{
  fileSummary: FileSummary;
  manifestDiffSummary: ManifestDiffSummary;
  bundleSizeBytes: number;
}> {
  const bundleBuffer = await reconstructBundleFromForgejo(slug, ref);
  const { files, manifest } = await extractBundleMetadata(bundleBuffer);
  const previous = await getPreviousApprovedState(slug);
  return {
    fileSummary: computeFileDiff(files, previous?.files ?? null),
    manifestDiffSummary: computeManifestDiff(
      manifest as Record<string, unknown>,
      previous?.manifest ?? null
    ),
    bundleSizeBytes: bundleBuffer.length,
  };
}

/**
 * Best-effort, OFF-the-webhook-response-path enrichment of a parked
 * push-originated review row. The git-push webhook parks the row FAST with an
 * empty summary (so the response isn't blocked on a full Forgejo bundle
 * reconstruct, and the supersede→create window stays tiny), then fires this
 * fire-and-forget to fill in the real file/manifest diff + bundle size.
 *
 * NEVER throws (a failure leaves the empty summary + the working "View code in
 * Forgejo @ sha" link — a re-push re-parks + re-enriches). Scoped to
 * status='pending' so it can't clobber a row a mod approved/rejected — or
 * another push superseded — in the meantime. Deliberately does NOT touch
 * bundleKey / bundleSha256: those stay empty as the push-originated marker.
 */
export async function enrichPushRequestRow(
  publishRequestId: string,
  slug: string,
  ref: string,
  /** Recorded at park time (`recordPendingFromPush`) and kept: the diff replaces the summary. */
  carry: { platformUpdatesMissing?: PlatformUpdatesMissingRecord | null } = {}
): Promise<void> {
  try {
    const { fileSummary, manifestDiffSummary, bundleSizeBytes } = await computePushDiffSummaries(
      slug,
      ref
    );
    const { dbWrite } = await import('~/server/db/client');
    await dbWrite.appBlockPublishRequest.updateMany({
      where: { id: publishRequestId, status: 'pending' },
      data: {
        fileSummary: {
          ...fileSummary,
          ...(carry.platformUpdatesMissing
            ? { platformUpdatesMissing: carry.platformUpdatesMissing }
            : {}),
        } as object,
        manifestDiffSummary: manifestDiffSummary as object,
        bundleSizeBytes: BigInt(bundleSizeBytes),
      },
    });
  } catch (e) {
    console.error(
      `[push-enrich] failed for ${slug}@${ref} (${publishRequestId}), leaving empty summary:`,
      String(e).slice(0, 240)
    );
  }
}

/**
 * Record (or refresh) a `pending` publish request for an UNREVIEWED commit to
 * civitai-apps/<slug>:main. This is the canonical no-trust-on-push gate: a
 * direct git push OR a background commit (e.g. the web manifest editor) cannot
 * auto-approve or deploy, so we capture it as the same kind of review artifact a
 * submitVersion produces and leave it for a moderator.
 *
 * The bundle bytes are NOT available here (the only inputs are the commit sha +
 * the manifest at that sha), so this row's bundle pointers are left empty and a
 * `forgejoCommitSha` is stored instead — a moderator reviews the code in the
 * Forgejo repo directly. `approveRequest` already supports approving a `pending`
 * request against the existing app_blocks row. The empty `bundleKey` is the
 * durable PUSH-ORIGINATED marker (distinguishes a manifest-edit / git-push from
 * a ZIP submitVersion).
 *
 * Idempotent at the (slug, sha) level: a re-delivery of the same commit (e.g.
 * the git-push webhook AND an explicit caller both invoking this for the same
 * sha) refreshes the existing pending row rather than stacking duplicates. Only
 * ONE pending request per slug is allowed (matches the submitVersion invariant +
 * the partial unique index), so a newer unreviewed sha supersedes an older
 * still-pending one. Returns the publish-request id so a UI caller can deep-link
 * the submitter to it.
 *
 * Extracted from the git-push webhook handler so both the webhook and the web
 * manifest editor share ONE recorder (and one gate). The webhook still calls
 * this; the editor calls it explicitly after its commit so it gets a stable
 * publishRequestId back without depending on webhook delivery.
 */
export async function recordPendingFromPush(args: {
  slug: string;
  sha: string;
  appBlockId: string;
  manifest: object;
  version: string;
  /** The civitai user who pushed, when the pushing Forgejo account maps to one. */
  pusherUserId?: number | null;
}): Promise<{ publishRequestId: string; advisories: Advisory[] }> {
  // Single sink for every push-recorded manifest.
  trimManifestStringFields(args.manifest as Record<string, unknown>);
  const [{ dbWrite, dbRead }, { newUlid }] = await Promise.all([
    import('~/server/db/client'),
    import('~/server/utils/app-block-ids'),
  ]);

  // Attribute the row to the app owner (OauthClient.userId). submittedByUserId
  // is required + FK-constrained, and the owner is the most meaningful actor for
  // a commit to their repo.
  const ownerRow = await dbRead.appBlock.findUnique({
    where: { id: args.appBlockId },
    select: { app: { select: { userId: true } } },
  });
  const ownerUserId = ownerRow?.app?.userId;
  if (typeof ownerUserId !== 'number') {
    throw new Error(`could not resolve owner userId for appBlock ${args.appBlockId}`);
  }
  // A push has no checkbox, so the app owner, in whose name the request is filed, must have accepted.
  // Before the refresh and supersede below, so a refused push leaves pending requests untouched.
  const { assertAcceptedAppDeveloperTerms, hasAcceptedAppDeveloperTerms } = await import(
    './app-developer-terms.service'
  );
  if (args.pusherUserId != null && args.pusherUserId !== ownerUserId) {
    // The pusher sees this message, so it names the owner when the owner is the blocker.
    if (!(await hasAcceptedAppDeveloperTerms(ownerUserId)))
      throw new AppDeveloperTermsNotAcceptedError(
        appOwnerTermsRefusalMessage((await import('~/server/utils/url-helpers')).getBaseUrl())
      );
    await assertAcceptedAppDeveloperTerms(args.pusherUserId);
  } else {
    await assertAcceptedAppDeveloperTerms(ownerUserId);
  }
  // A refused push leaves its commit on main, inside this sha's tree: everyone who pushed since the
  // approved commit must have accepted too.
  const { assertPushersSinceApprovalAccepted } = await import('./app-block-push-ledger.service');
  await assertPushersSinceApprovalAccepted({
    slug: args.slug,
    sha: args.sha,
    appBlockId: args.appBlockId,
    readParents: async (sha) => {
      const { getCommitParents, FORGEJO_ORG } = await import('./forgejo.service');
      return getCommitParents(FORGEJO_ORG, args.slug, sha);
    },
  });

  // APP STORAGE PERMISSION HOOKS — a pushed commit never passes `submitVersion`, so the submit pin
  // runs here, against the files of the pushed sha. A hook new or changed against the approved
  // manifest is cohort-gated on the PUSHER, the actor who introduced it (not the owner the row is
  // attributed to); a pusher that maps to no user fails it closed. Refused before anything is
  // recorded or superseded; approve pins again. A no-op for a manifest with no hook. See
  // `storage-hooks.ts`.
  {
    const [{ pinStorageHooks }, { loadStorageMigrationBaseline }] = await Promise.all([
      import('~/server/services/apps/storage-hooks'),
      import('~/server/services/apps/storage-migration-run.service'),
    ]);
    await pinStorageHooks({
      manifest: args.manifest,
      actorUserId: args.pusherUserId ?? null,
      readApprovedManifest: () =>
        loadStorageMigrationBaseline({ slug: args.slug }).then((baseline) => baseline.prev),
      readFiles: (paths) => readForgejoFilesAtRef(args.slug, args.sha, paths),
    });
  }

  // APP STORAGE EXTENSIONS: gate on the PUSHER (who introduced the `extends`), not the row owner;
  // a pusher that maps to no user fails closed. Refused before anything is recorded. A manifest
  // declaring none is left to approve, which runs the full check. See `storage-extends.ts`.
  {
    const { assertStorageExtends, declaredStorageExtendsCollections } = await import(
      '~/server/services/apps/storage-extends'
    );
    if (declaredStorageExtendsCollections(args.manifest).length > 0) {
      const { loadStorageMigrationBaseline } = await import(
        '~/server/services/apps/storage-migration-run.service'
      );
      const baseline = await loadStorageMigrationBaseline({ slug: args.slug });
      await assertStorageExtends({
        manifest: args.manifest,
        actorUserId: args.pusherUserId ?? null,
        prev: baseline.prev,
        approved: baseline.approved,
      });
    }
  }

  // Already captured this exact (slug, sha) as pending? Refresh + done.
  const existingForSha = await dbWrite.appBlockPublishRequest.findFirst({
    where: { slug: args.slug, status: 'pending', forgejoCommitSha: args.sha },
    select: { id: true },
  });
  if (existingForSha) {
    await dbWrite.appBlockPublishRequest.update({
      where: { id: existingForSha.id },
      data: { manifest: args.manifest, version: args.version, appBlockId: args.appBlockId },
    });
    return { publishRequestId: existingForSha.id, advisories: [] };
  }

  // STAFF PLATFORM UPDATES — the commit is checked like a bundle (only the paths the updates
  // touch are read, at the pushed sha) but NEVER refused: it is already in the repo, and a push
  // has no client to send the override, so refusing would only drop the review request. What it
  // left out is recorded for the moderator (`via: 'push'`) and returned as an advisory. A check
  // that fails is logged and records nothing. See `platform-update-bundle-check.ts`.
  const { checkPlatformUpdates, platformUpdatesMissingRecord, platformUpdateMissingAdvisories } =
    await import('./platform-update-bundle-check');
  let pushMissing: MissingPlatformUpdate[] = [];
  let pushTruncated = false;
  try {
    const pushCheck = await checkPlatformUpdates({
      appBlockId: args.appBlockId,
      readFiles: (paths) => readForgejoFilesAtRef(args.slug, args.sha, paths),
    });
    pushMissing = pushCheck?.missing ?? [];
    pushTruncated = pushCheck?.truncated === true;
  } catch (err) {
    console.warn(
      `[recordPendingFromPush] platform-update check failed for ${args.slug}@${
        args.sha
      }; recorded without it: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  const pushPlatformUpdates = platformUpdatesMissingRecord(pushMissing, 'push', {
    truncated: pushTruncated,
  });

  // Supersede any OTHER still-pending request for this slug (older sha or a
  // dev submitVersion) so the partial unique index (one pending per slug)
  // doesn't reject the insert and the queue shows the newest unreviewed sha.
  // The superseded request's review preview and agent go with it, as on a withdraw.
  const superseded = await dbWrite.appBlockPublishRequest.findMany({
    where: { slug: args.slug, status: 'pending' },
    select: { id: true, deployState: true },
  });
  await dbWrite.appBlockPublishRequest.updateMany({
    where: { slug: args.slug, status: 'pending' },
    data: { status: 'withdrawn' },
  });
  for (const old of superseded) {
    if (typeof old.deployState === 'string' && old.deployState.startsWith('preview-')) {
      void teardownReviewForRequest(old.id);
    }
    void teardownAgentReviewForRequest(old.id);
  }

  const publishRequestId = `pubreq_${newUlid()}`;

  // Park the review IMMEDIATELY with an empty summary, then enrich the real
  // file/manifest diff OFF the response path (below). The empty summary is the
  // durable fallback if enrichment never lands.
  //
  // RACE (audit follow-up): `updateManifest` calls this explicitly AND the
  // Forgejo push webhook the same commit fires ALSO calls it for the same
  // (slug, sha). Both can miss the `existingForSha` read above and both reach
  // this create. The partial unique index
  // `app_block_publish_requests_one_pending_per_slug` ((slug) WHERE
  // status='pending') makes the loser's INSERT trip a P2002 — catch it, re-read
  // the winner's pending row, and return it (the loser no-ops gracefully
  // instead of throwing). NOTE: unlike submitVersion's C-4 catch (which THROWS
  // a human-readable conflict error on P2002), this races to record the SAME
  // commit, so the right outcome is to return the winner's id, not to surface a
  // conflict — a same-commit re-delivery must be idempotent, not an error.
  try {
    await dbWrite.appBlockPublishRequest.create({
      data: {
        id: publishRequestId,
        appBlockId: args.appBlockId,
        slug: args.slug,
        submittedByUserId: ownerUserId,
        version: args.version,
        manifest: args.manifest,
        // No bundle: the Forgejo repo at forgejoCommitSha IS the reviewable
        // artifact; mods browse it directly. bundleKey stays empty as the
        // push-originated marker.
        bundleKey: '',
        bundleSha256: '',
        bundleSizeBytes: BigInt(0),
        fileSummary: {
          files: [],
          added: [],
          removed: [],
          changed: [],
          ...(pushPlatformUpdates ? { platformUpdatesMissing: pushPlatformUpdates } : {}),
        },
        manifestDiffSummary: {
          kind: 'first-version' as const,
          fields: Object.keys(args.manifest as Record<string, unknown>).sort(),
        },
        status: 'pending',
        forgejoCommitSha: args.sha,
        // #4059: `sourceCommit` / `sourceDirty` are deliberately NOT set here and
        // stay NULL. This path has no client and no author work tree — the row
        // originates from a Forgejo push, so `args.sha` is a SERVER-side commit in
        // the platform's own repo. Copying it into `sourceCommit` would turn a
        // server fact into a fabricated claim about an author's tree that nobody
        // made. NULL is the correct answer: unknown.
      },
    });
  } catch (err) {
    const code = (err as { code?: unknown })?.code;
    if (code !== 'P2002') throw err;
    // Lost the race: another concurrent recorder for this slug already parked a
    // pending row. Re-read it and return it so this caller no-ops gracefully.
    // Prefer the exact-sha row (this commit), falling back to whatever pending
    // row exists for the slug (the winner may have parked a newer sha).
    const winner =
      (await dbWrite.appBlockPublishRequest.findFirst({
        where: { slug: args.slug, status: 'pending', forgejoCommitSha: args.sha },
        select: { id: true },
      })) ??
      (await dbWrite.appBlockPublishRequest.findFirst({
        where: { slug: args.slug, status: 'pending' },
        select: { id: true },
      }));
    if (!winner) throw err; // index fired but no pending row visible — re-throw
    return { publishRequestId: winner.id, advisories: [] };
  }

  // FORK PROVENANCE — same carry as `submitVersion`: the block's own server-written pair onto the
  // new request. Best-effort, never throws, never reads the manifest.
  {
    const { carryForkProvenanceToPublishRequest } = await import('./app-fork.service');
    await carryForkProvenanceToPublishRequest(dbWrite, {
      publishRequestId,
      slug: args.slug,
    });
  }

  // SHARED-CONTENT HTML SINK CHECK: the review hold, from the pushed sha (fire-and-forget).
  scheduleSharedHtmlSinkHold({
    publishRequestId,
    manifest: args.manifest,
    readBundle: () => reconstructBundleFromForgejo(args.slug, args.sha),
  });

  // Fire-and-forget: fill in the real diff + bundle size. enrichPushRequestRow
  // has its own try/catch + is scoped to status='pending', so it never gates the
  // park and can't clobber a row that was approved/rejected/superseded.
  // Release notes come from the diff, so they wait for it.
  void enrichPushRequestRow(publishRequestId, args.slug, args.sha, {
    platformUpdatesMissing: pushPlatformUpdates,
  })
    .then(async () => {
      const { startReleaseNotesGeneration } = await import('./app-release-notes.service');
      await startReleaseNotesGeneration({
        db: dbWrite,
        publishRequestId,
        requestKind: 'block',
        slug: args.slug,
        loadDiff: () => loadBlockReleaseNotesDiff(publishRequestId),
      });
    })
    .catch(() => undefined);

  announceNewPendingRequest({
    publishRequestId,
    slug: args.slug,
    version: args.version,
    appName: appDisplayName(args.manifest, args.slug),
    submittedByUserId: ownerUserId,
    origin: 'push',
  });

  return {
    publishRequestId,
    advisories: platformUpdateMissingAdvisories(pushMissing, 'push', { truncated: pushTruncated }),
  };
}

// Type-only, so the big store service stays out of this module's runtime graph (the
// projection itself is reached by dynamic import, like every other cross-service call here).
import type { ListingQueueFacts } from './app-listing.service';

/** The request columns the listing join needs to decide whether a listing is THIS app's. */
type ListingJoinSubject = {
  id: string;
  slug: string;
  appBlockId: string | null;
  submittedBy: { id: number } | null;
  manifest?: unknown;
};

/**
 * {@link ListingQueueFacts} plus the joined listing's id and, when approving the request
 * re-rates a listing from its imagery, which listing and from what declared rating.
 */
type RequestListingFacts = ListingQueueFacts & {
  appListingId: string | null;
  approveRating: { listingId: string; declared: string | null } | null;
  /**
   * The publish-floor assets (icon / cover) the first version's draft this approve publishes
   * lacks — the exact set `approveRequest` refuses on, so the review UI disables Approve and
   * says why. Empty when the approve publishes no draft (an update, or a moderator reset's
   * restore, which is exempt) or the draft meets the floor.
   */
  approveFloorMissing: FloorAsset[];
};

/** A slug-resolved listing, reduced to what {@link listingFactsForRequests} reads. */
type JoinedListing = {
  id: string;
  status: string;
  contentRating: string | null;
  slug: string;
  kind: string;
  appBlockId: string | null;
  userId: number;
  icon: { id: number; url: string | null; nsfwLevel: number; type: string } | null;
  cover: { id: number; url: string | null; nsfwLevel: number; type: string } | null;
  metric: { openCount: number } | null;
};

/**
 * Does this slug-matched listing belong to the app this request is for?
 *
 * 🔴 SLUG EQUALITY ALONE IS NOT OWNERSHIP, AND THE RELEASE IS AUTHOR-REACHABLE. A rejected
 * first-version row survives in the Rejected tab forever (that queue filters
 * `status: 'rejected'`, so a later withdrawn row hides while the earlier rejected one
 * stays). The slug is released either by the author withdrawing a LATER submission —
 * `withdrawRequest` → `deleteOnsiteDraftListingForSlug`, which carries no owner predicate —
 * or by a mod `purgeListing` of the orphan draft. A second developer can then claim it, and a slug-only join prints THEIR
 * icon, cover and play count on the first developer's row, under the first developer's
 * name.
 *
 * The off-site queue has no equivalent hole: its rows carry their own `appListingId`, so it
 * reads the relation rather than re-resolving a name.
 */
function listingBelongsToRequest(listing: JoinedListing, req: ListingJoinSubject): boolean {
  // An on-site code request's listing is always `kind: 'onsite'`, and the positive test
  // fails CLOSED for a kind added later.
  if (listing.kind !== 'onsite') return false;
  // 🔴 ONLY WHEN **BOTH** SIDES CARRY A BLOCK ID, and an earlier revision keyed on the
  // REQUEST's alone — which silently blanked the app's own listing in two ordinary
  // sequences, because the two columns are stamped by different writes at different times:
  //   · reject → re-submit → approve. `rejectRequest` deliberately keeps the draft listing,
  //     and the approve stamps `appBlockId` onto the APPROVED request row and the listing —
  //     never the earlier rejected one. So the rejected row has none while the listing has
  //     one, and the Rejected tab lost the app's media under its own developer's name.
  //   · an approve whose draft→approved listing transition did not run (a still-scanning
  //     asset is the designed case, left `draft` for re-review). Request has the id,
  //     listing does not — and that is the moment the moderator most needs to see the media.
  // Disagreeing ids lose outright, so a keyed listing is never adopted by a keyed request
  // for another app.
  //
  // ⚠️ THAT IS NOT THE SAME AS "a listing keyed to a different app is never adopted". In
  // the ASYMMETRIC case — request unkeyed, listing keyed — this falls through to the owner
  // test and WILL adopt a listing whose `appBlockId` is another app's, if the owner matches.
  // What makes that unreachable is UPSTREAM, not here: `submitVersion` stamps
  // `appBlockId: existingApp?.id ?? null` from `appBlock.findFirst({ blockId: slug })`, so a
  // request is unkeyed only while NO `AppBlock` holds its slug — and a keyed on-site listing
  // implies one does (`app-listing-mapper` sets `slug: ab.blockId`). 🔴 If a request can ever
  // be minted unkeyed on a slug an `AppBlock` already holds, this fallback becomes the hole
  // the function was written to close, and nothing in the predicate would notice.
  if (listing.appBlockId != null && req.appBlockId != null) {
    return listing.appBlockId === req.appBlockId;
  }
  // Otherwise the owner decides. A second developer's claimed listing carries THEIR userId,
  // so it fails here; the app's own pre-approval draft carries the submitter's — the
  // `appListing.create` in `submitVersion` sets `userId: submittedByUserId`.
  //
  // ⚠️ IT IS A FALLBACK, NOT THE PRIMARY TEST, because `AppListing.userId` is the APP OWNER
  // (`app-listing-mapper` sets `ab.app.userId`) and a seated collaborator's
  // `submittedByUserId` legitimately is not. Where BOTH sides carry an id that population is
  // served by the comparison above; where neither does, an earlier UNKEYED request (rejected
  // or withdrawn) whose listing has since been transferred to a new owner blanks the media.
  // It fails CLOSED on a mod-only surface, and for an unkeyed request "my app, transferred"
  // and "someone else's app on my released slug" are indistinguishable from the columns this
  // join has.
  return listing.userId === req.submittedBy?.id;
}

/**
 * What approving this pending version does to the rating of its app's existing on-site listing
 * ((3b-sync)), for the approve bar: the listing's rating now (`from`) and after the approve
 * (`to`), from the same `resolveVersionListingRating` the approve writes with. `null` when the
 * approve re-rates no listing this way (no app yet, no on-site listing keyed to it, or a request
 * that is not pending). The app's rating is read as it is now, which is the previous version's
 * declaration until the approve runs.
 *
 * Asked once per opened request, not in `listingFactsForRequests`: the floor reads the
 * listing's media, which is a query per listing, and the queue pages must stay a fixed count.
 */
export async function previewVersionListingRating(
  publishRequestId: string
): Promise<{ listingId: string; from: string | null; to: string | null } | null> {
  const { dbRead } = await import('~/server/db/client');
  const request = await dbRead.appBlockPublishRequest.findUnique({
    where: { id: publishRequestId },
    select: { status: true, appBlockId: true, manifest: true },
  });
  if (!request || request.status !== 'pending' || !request.appBlockId) return null;
  const listing = await dbRead.appListing.findFirst({
    where: { appBlockId: request.appBlockId, kind: 'onsite' },
    select: { id: true, contentRating: true },
  });
  const block = await dbRead.appBlock.findUnique({
    where: { id: request.appBlockId },
    select: { contentRating: true },
  });
  if (!listing || !block) return null;
  const { resolveVersionListingRating } = await import(
    '~/server/services/blocks/app-listing-assets.service'
  );
  const to = await resolveVersionListingRating(dbRead, {
    appListingId: listing.id,
    current: listing.contentRating,
    earlierDeclared: [
      block.contentRating,
      ...(await approvedVersionRatings(dbRead, request.appBlockId)),
    ],
    nextDeclared: manifestRatingOrDefault(request.manifest),
  });
  return { listingId: listing.id, from: listing.contentRating, to };
}

/**
 * The ratings an app's APPROVED versions declared, newest first — the "earlier" declarations
 * `resolveVersionListingRating` tells an approve's rating from a moderator's raise by. Bounded:
 * the newest 200 versions.
 */
async function approvedVersionRatings(
  db: Prisma.TransactionClient,
  appBlockId: string
): Promise<string[]> {
  const rows = await db.appBlockPublishRequest.findMany({
    where: { appBlockId, status: 'approved' },
    orderBy: [{ reviewedAt: 'desc' }, { id: 'desc' }],
    take: 200,
    select: { manifest: true },
  });
  return rows.map((r) => manifestRatingOrDefault(r.manifest));
}

export type ListingRatingResync = { listingId: string; from: string | null; to: string | null };

/** Typed failure from {@link resyncListingRating}; `code` drives the tRPC mapping. */
export class ListingRatingResyncError extends Error {
  constructor(public code: 'NOT_FOUND' | 'CONFLICT', message: string) {
    super(message);
    this.name = 'ListingRatingResyncError';
  }
}

/**
 * The (3b-sync) rating an APPROVED app's approved on-site listing would get if its current
 * version were approved now: `resolveVersionListingRating` with the current version's declared
 * rating as the new one and every approved version's as the earlier ones. `null` when the app is
 * not approved or has no approved on-site listing.
 */
async function resolveListingRatingResync(
  db: Prisma.TransactionClient,
  appBlockId: string
): Promise<(ListingRatingResync & { slug: string }) | null> {
  const block = await db.appBlock.findUnique({
    where: { id: appBlockId },
    select: { status: true, contentRating: true },
  });
  if (!block || block.status !== 'approved') return null;
  const listing = await db.appListing.findFirst({
    where: { appBlockId, kind: 'onsite', status: 'approved' },
    select: { id: true, slug: true, contentRating: true },
  });
  if (!listing) return null;
  const { resolveVersionListingRating } = await import(
    '~/server/services/blocks/app-listing-assets.service'
  );
  const to = await resolveVersionListingRating(db, {
    appListingId: listing.id,
    current: listing.contentRating,
    earlierDeclared: [block.contentRating, ...(await approvedVersionRatings(db, appBlockId))],
    nextDeclared: block.contentRating,
  });
  return { listingId: listing.id, slug: listing.slug, from: listing.contentRating, to };
}

/** MOD: what {@link resyncListingRating} would do to this app's listing (read on the replica). */
export async function previewListingRatingResync(
  appBlockId: string
): Promise<ListingRatingResync | null> {
  const { dbRead } = await import('~/server/db/client');
  const target = await resolveListingRatingResync(dbRead, appBlockId);
  return target ? { listingId: target.listingId, from: target.from, to: target.to } : null;
}

/**
 * MOD: re-run the subsequent-version rating sync for one approved app's on-site listing, without
 * approving anything — for a listing approved before the sync existed. Same rule and helper as
 * the approve ({@link resolveListingRatingResync}). The write is guarded on the rating it was
 * computed from, so a rating that moved in between refuses (CONFLICT) instead of being
 * overwritten. A change is recorded as a `rating-change` event by the acting moderator, and
 * the catalog cache is busted.
 */
export async function resyncListingRating(args: {
  appBlockId: string;
  actorUserId: number;
}): Promise<ListingRatingResync & { changed: boolean }> {
  const { dbWrite } = await import('~/server/db/client');
  const target = await resolveListingRatingResync(dbWrite, args.appBlockId);
  if (!target)
    throw new ListingRatingResyncError(
      'NOT_FOUND',
      'No approved app with an approved on-site listing for that id.'
    );
  const result = { listingId: target.listingId, from: target.from, to: target.to };
  if (target.to === target.from) return { ...result, changed: false };
  const written = await dbWrite.appListing.updateMany({
    where: {
      id: target.listingId,
      appBlockId: args.appBlockId,
      kind: 'onsite',
      status: 'approved',
      contentRating: target.from,
    },
    data: { contentRating: target.to },
  });
  if (written.count === 0)
    throw new ListingRatingResyncError(
      'CONFLICT',
      'The listing changed while it was being re-rated. Check the preview again.'
    );
  await recordListingRatingChangeAfterCommit({
    appListingId: target.listingId,
    slug: target.slug,
    before: target.from,
    after: target.to,
    actorUserId: args.actorUserId,
  });
  try {
    const { bustAppListingCatalogCache } = await import(
      '~/server/services/blocks/app-listing.service'
    );
    await bustAppListingCatalogCache();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[resyncListingRating] catalog cache bust failed (listing=${target.listingId}); ` +
        `the store grid self-corrects within CacheTTL.sm: ${
          err instanceof Error ? err.message : String(err)
        }`
    );
  }
  return { ...result, changed: true };
}

/** The rating a manifest declares; an app that declares none is approved as `g`. */
function manifestRatingOrDefault(manifest: unknown): string {
  const rating = (manifest as { contentRating?: unknown } | null)?.contentRating;
  return typeof rating === 'string' ? rating : 'g';
}

/**
 * The pre-approval draft listing a FIRST approve of `slug` transitions in place and rates
 * from the request's manifest (`approveRequest`, 3b-transition). Owner-scoped: a draft
 * another user holds on the same slug is never adopted.
 */
export function draftTransitionWhere(args: { slug: string; submittedByUserId: number }) {
  return {
    slug: args.slug,
    kind: 'onsite',
    appBlockId: null,
    status: 'draft',
    userId: args.submittedByUserId,
  } satisfies Prisma.AppListingWhereInput;
}

/**
 * The reset-to-pending listing an approve of `appBlockId` restores to `approved` and rates
 * from the rating it already carries (`approveRequest`, 3b-reset) — only while no listing
 * request of its own is pending, since that queue then owns the listing's review.
 */
export function resetRestoreWhere(appBlockId: string) {
  return {
    appBlockId,
    kind: 'onsite',
    status: 'pending',
    publishRequests: { none: { status: 'pending' } },
  } satisfies Prisma.AppListingWhereInput;
}

/**
 * The listing an approve publishes, from the two candidates {@link draftTransitionWhere} and
 * {@link resetRestoreWhere} find: the draft (its first go-live), else the mod-reset listing.
 * `null` when the approve publishes no listing row. The one precedence rule every reader of
 * "which listing goes live" uses, single or batched.
 */
export function pickPublishTarget<T>(
  draft: T | null | undefined,
  reset: T | null | undefined
): { listing: T; firstGoLive: boolean } | null {
  if (draft) return { listing: draft, firstGoLive: true };
  if (reset) return { listing: reset, firstGoLive: false };
  return null;
}

/**
 * {@link pickPublishTarget} for one request, read on the PRIMARY with the caller's `select`.
 * The reset listing is read only when there is no draft and the app already exists.
 */
async function resolvePublishTarget<T>(args: {
  slug: string;
  submittedByUserId: number;
  appBlockId: string | null;
  select: Prisma.AppListingSelect;
}): Promise<{ listing: T; firstGoLive: boolean } | null> {
  const { dbWrite } = await import('~/server/db/client');
  const draft = (await dbWrite.appListing.findFirst({
    where: draftTransitionWhere({ slug: args.slug, submittedByUserId: args.submittedByUserId }),
    select: args.select,
  })) as unknown as T | null;
  const reset =
    !draft && args.appBlockId
      ? ((await dbWrite.appListing.findFirst({
          where: resetRestoreWhere(args.appBlockId),
          select: args.select,
        })) as unknown as T | null)
      : null;
  return pickPublishTarget(draft, reset);
}

/**
 * The store-listing facts a moderator queue shows beside a CODE request — lifetime plays,
 * the listing's media, its id and whether approving re-rates it — for a whole page of
 * requests.
 *
 * 🔴 RESOLVED BY `AppListing.slug`, NOT `appBlockId`, because that FK is NULL while an
 * app's first request is pending and an id-keyed join would blank exactly the rows a
 * moderator reviews most carefully. Slug resolution is then NARROWED by
 * {@link listingBelongsToRequest} — read its note before loosening either.
 *
 * A revision SHADOW needs no guard of its own: `beginListingRevision` gives it a synthetic
 * `rev-<ulid>` slug, so it can never match an app slug. The `revisionOfId: null` term is
 * belt only.
 *
 * 🔴 A FIXED NUMBER OF QUERIES FOR THE WHOLE PAGE, never one per row: the slug join (one
 * parent plus one per relation, since Prisma loads each separately) and one query each
 * for the draft-transition and reset-restore lookups. Keyed on the REQUEST id rather than the
 * slug: two decided requests can share a slug while disagreeing about which listing is
 * theirs, so a slug-keyed result cannot hold both verdicts.
 */
async function listingFactsForRequests(
  requests: ListingJoinSubject[]
): Promise<(requestId: string) => RequestListingFacts> {
  const { NO_LISTING_QUEUE_FACTS, listingQueueFacts } = await import('./app-listing.service');
  const noListing: RequestListingFacts = {
    ...NO_LISTING_QUEUE_FACTS,
    appListingId: null,
    approveRating: null,
    approveFloorMissing: [],
  };
  const slugs = [...new Set(requests.map((r) => r.slug))];
  if (slugs.length === 0) return () => noListing;
  const { dbRead } = await import('~/server/db/client');
  const rows = (await dbRead.appListing.findMany({
    where: { slug: { in: slugs }, kind: 'onsite', revisionOfId: null },
    select: {
      id: true,
      status: true,
      contentRating: true,
      slug: true,
      kind: true,
      appBlockId: true,
      userId: true,
      // `id` + `nsfwLevel` beside the url: the review holds an above-SFW image behind a
      // click-to-reveal on civitai.com (moderator-only).
      icon: { select: { id: true, url: true, nsfwLevel: true, type: true } },
      cover: { select: { id: true, url: true, nsfwLevel: true, type: true } },
      metric: { select: { openCount: true } },
    },
  })) as JoinedListing[];
  // The page's civitai.red overrides, in one batched read (never throws: none on failure).
  const { readListingRedMediaManyForRender } = await import('./listing-media-split.service');
  const redById = await readListingRedMediaManyForRender(
    dbRead,
    rows.map((r) => r.id)
  );

  // Whether an approve re-rates a listing is answered with approveRequest's OWN `where`
  // builders, so this warning and that write cannot disagree about which listing it is.
  const draftWheres = requests.flatMap((r) =>
    r.submittedBy
      ? [draftTransitionWhere({ slug: r.slug, submittedByUserId: r.submittedBy.id })]
      : []
  );
  const resetWheres = requests.flatMap((r) =>
    r.appBlockId ? [resetRestoreWhere(r.appBlockId)] : []
  );
  const [drafts, resets] = await Promise.all([
    draftWheres.length
      ? dbRead.appListing.findMany({
          where: { OR: draftWheres },
          select: { id: true, slug: true, userId: true, iconId: true, coverId: true },
        })
      : [],
    resetWheres.length
      ? dbRead.appListing.findMany({
          where: { OR: resetWheres },
          select: {
            id: true,
            appBlockId: true,
            contentRating: true,
            iconId: true,
            coverId: true,
          },
        })
      : [],
  ]);
  type FloorCols = { iconId?: number | null; coverId?: number | null };
  type Candidate = { id: string; contentRating?: string | null } & FloorCols;
  // The listing approving `req` publishes, by `approveRequest`'s own precedence.
  const publishedBy = (req: ListingJoinSubject) => {
    const draft = (drafts as ({ slug: string; userId: number } & Candidate)[]).find(
      (d) => d.slug === req.slug && d.userId === req.submittedBy?.id
    );
    const reset = (resets as ({ appBlockId: string | null } & Candidate)[]).find(
      (l) => req.appBlockId != null && l.appBlockId === req.appBlockId
    );
    const target = pickPublishTarget<Candidate>(draft, reset);
    if (!target) return null;
    // Both are rated from the request's manifest: a draft by (3b-transition), a reset
    // listing by (3b-sync), which writes it before (3b-reset) floors it again at the media.
    const declared = manifestRatingOrDefault(req.manifest);
    return { ...target, declared };
  };
  const approveRatingFor = (req: ListingJoinSubject): RequestListingFacts['approveRating'] => {
    const target = publishedBy(req);
    return target ? { listingId: target.listing.id, declared: target.declared } : null;
  };
  const approveFloorMissingFor = (req: ListingJoinSubject): FloorAsset[] => {
    const target = publishedBy(req);
    // Only a draft's first go-live is gated (see `listing-publish-floor.ts`).
    if (!target || !target.firstGoLive) return [];
    const floor = checkListingMeetsFloor({
      iconId: target.listing.iconId,
      coverId: target.listing.coverId,
    });
    return floor.ok ? [] : floor.missing;
  };

  const bySlug = new Map(rows.map((r) => [r.slug, r]));
  const out = new Map<string, RequestListingFacts>();
  for (const req of requests) {
    const listing = bySlug.get(req.slug);
    const belongs = listing && listingBelongsToRequest(listing, req);
    out.set(req.id, {
      ...(belongs ? listingQueueFacts(listing, redById.get(listing.id)) : NO_LISTING_QUEUE_FACTS),
      appListingId: belongs ? listing.id : null,
      approveRating: approveRatingFor(req),
      approveFloorMissing: approveFloorMissingFor(req),
    });
  }
  return (requestId: string) => out.get(requestId) ?? noListing;
}

/**
 * The compact agentic-review summary for a PAGE of requests, for the queue's AI chip — the
 * latest report per request, reduced IN SQL to its finding severities and scope-trace counts.
 *
 * 🔴 ONE QUERY FOR THE WHOLE PAGE, AND NONE OF THE REPORT BODIES. The report's JSON columns
 * hold the agent's full findings (tens of KB per row); the queue polls every 15 s, so selecting
 * them for 50 rows to count severities would ship megabytes per tick. `jsonb` is reduced to the
 * handful of fields `agentReviewDisplay` reads, and every path tolerates a malformed body (an
 * `{ error }` section, a non-array `findings`), since these columns hold untrusted model output.
 *
 * FAIL-SOFT: a failed read returns an empty map, and the rows then carry no summary, which the
 * queue renders as "AI: not run". A broken chip must never take the queue down with it.
 */
async function agentReviewSummariesForRequests(
  ids: string[],
  db?: typeof DbReadClient
): Promise<Map<string, AgentReviewSummary>> {
  const out = new Map<string, AgentReviewSummary>();
  if (ids.length === 0) return out;
  try {
    const dbRead = db ?? (await import('~/server/db/client')).dbRead;
    const { agentReportSectionsOkSql } = await import('~/server/services/blocks/agent-report-sql');
    const rows = (await dbRead.$queryRaw`
      SELECT DISTINCT ON (r.publish_request_id)
        r.publish_request_id AS "publishRequestId",
        r.status AS "status",
        ARRAY(
          SELECT lower(f->>'severity')
          FROM jsonb_array_elements(
            (CASE WHEN jsonb_typeof(r.code_review->'findings') = 'array'
                  THEN r.code_review->'findings' ELSE '[]'::jsonb END)
            || (CASE WHEN jsonb_typeof(r.security_audit->'findings') = 'array'
                  THEN r.security_audit->'findings' ELSE '[]'::jsonb END)
          ) AS f
          WHERE jsonb_typeof(f) = 'object'
        ) AS "severities",
        (CASE WHEN jsonb_typeof(r.scope_verdicts->'overBroad') = 'array'
              THEN jsonb_array_length(r.scope_verdicts->'overBroad') ELSE 0 END)::int AS "overBroad",
        (CASE WHEN jsonb_typeof(r.scope_verdicts->'underDeclared') = 'array'
              THEN jsonb_array_length(r.scope_verdicts->'underDeclared') ELSE 0 END)::int AS "underDeclared",
        (SELECT count(*)::int
           FROM jsonb_array_elements(
             CASE WHEN jsonb_typeof(r.scope_verdicts->'scopes') = 'array'
                  THEN r.scope_verdicts->'scopes' ELSE '[]'::jsonb END
           ) AS sv
          WHERE jsonb_typeof(sv) = 'object'
            AND lower(sv->>'justificationAccurate') = 'no') AS "inaccurate",
        ${agentReportSectionsOkSql} AS "sectionsOk",
        (CASE WHEN jsonb_typeof(r.security_audit->'impersonationCheck') = 'object'
              THEN r.security_audit->'impersonationCheck'->>'status' END) AS "impersonationCheck",
        (CASE WHEN jsonb_typeof(r.security_audit->'impersonationCheck') = 'object'
              THEN r.security_audit->'impersonationCheck'->>'fingerprint' END) AS "impersonationFingerprint"
      FROM app_review_agent_reports r
      WHERE r.publish_request_id = ANY(${ids}::text[])
      ORDER BY r.publish_request_id, r.started_at DESC
    `) as Array<AgentReviewQueueRow & { publishRequestId: string }>;
    // A finding with no severity becomes `unrated` here (not dropped), so it still flags.
    for (const r of rows) out.set(r.publishRequestId, agentReviewSummaryFromQueueRow(r));
  } catch (err) {
    console.error(
      `[agentReviewSummariesForRequests] summary read failed: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
  return out;
}

/**
 * The impersonation fingerprint of each request's store listing AS IT IS NOW — the same listing,
 * found the same way, as the check reads (`gatherImpersonationInputs`: the app's on-site listing
 * by slug; one keyed to another app does not count). One query for the page. FAIL-SOFT to an
 * empty map: every check then reads stale, which only keeps rows out of the fast lane.
 */
async function liveListingFingerprints(
  db: { appListing: { findMany(args: unknown): Promise<unknown> } },
  requests: Array<{ id: string; slug: string; appBlockId: string | null }>
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (requests.length === 0) return out;
  try {
    const { impersonationFingerprint } = await import('./app-impersonation.logic');
    const listings = (await db.appListing.findMany({
      where: {
        slug: { in: [...new Set(requests.map((r) => r.slug))] },
        kind: 'onsite',
        revisionOfId: null,
      },
      select: {
        slug: true,
        name: true,
        tagline: true,
        description: true,
        iconId: true,
        coverId: true,
        appBlockId: true,
      },
    })) as Array<{
      slug: string;
      name: string;
      tagline: string | null;
      description: string | null;
      iconId: number | null;
      coverId: number | null;
      appBlockId: string | null;
    }>;
    const bySlug = new Map(listings.map((l) => [l.slug, l]));
    for (const r of requests) {
      const l = bySlug.get(r.slug);
      if (!l || (l.appBlockId && r.appBlockId && l.appBlockId !== r.appBlockId)) continue;
      out.set(r.id, impersonationFingerprint(l));
    }
  } catch (err) {
    console.error(
      `[liveListingFingerprints] read failed: ${
        err instanceof Error ? err.message || err.name : String(err)
      }`
    );
  }
  return out;
}

/** The review boot check's CURRENT rollout mode (off on any read error). */
async function currentBootCheckMode(): Promise<ReviewBootCheckMode> {
  try {
    const { readReviewBootCheckMode } = await import('./review-boot-check.service');
    return await readReviewBootCheckMode();
  } catch {
    return 'off';
  }
}

/**
 * The `where` for the on-site PENDING queue — shared by the list and its count. 🔴 THE BUILD GATE:
 * only requests a moderator can act on (`MODERATOR_VISIBLE_PENDING_WHERE`, the query spelling of
 * `reviewBuildGateOf`): a request whose build is still being checked, or whose own build failed,
 * is not in it and is never counted.
 */
const PENDING_REQUEST_WHERE = { status: 'pending', ...MODERATOR_VISIBLE_PENDING_WHERE };

/** The rest of the pending requests: the queue's deliberate "still checking or failed" view. */
const UNVERIFIED_PENDING_REQUEST_WHERE = { status: 'pending', ...MODERATOR_HIDDEN_PENDING_WHERE };

/** Which part of the pending requests a queue read lists. */
export type PendingQueueView = 'reviewable' | 'unverified';

/** How many on-site publish requests are waiting for review (the Pending tab's badge). */
export async function countPendingRequests(view: PendingQueueView = 'reviewable'): Promise<number> {
  const { dbRead } = await import('~/server/db/client');
  return dbRead.appBlockPublishRequest.count({
    where: view === 'unverified' ? UNVERIFIED_PENDING_REQUEST_WHERE : PENDING_REQUEST_WHERE,
  });
}

/**
 * A pending row's review signals, by the queue's rules: holds, review preview, build gate, boot
 * check and the agent review (with impersonation staleness). Shared by the queue and
 * {@link readPendingReviewSignalsFromPrimary}, so the two cannot drift.
 */
function pendingRowReviewSignals(ctx: {
  agentSummaries: Map<string, AgentReviewSummary> | null;
  liveFingerprints: Map<string, string> | null;
  holdCounts: Map<string, number> | null;
  now: number;
  bootCheckMode: ReviewBootCheckMode;
}) {
  // The impersonation check is STALE when the listing changed after it ran (a new app's draft
  // or pending listing is edited in place); a stale check never fast-lanes the row.
  const withStaleness = (id: string) => {
    const summary = ctx.agentSummaries?.get(id) ?? null;
    if (!summary) return null;
    return {
      ...summary,
      impersonationStale: isImpersonationCheckStale(
        summary.impersonationFingerprint,
        ctx.liveFingerprints?.get(id) ?? null
      ),
    };
  };
  return (r: {
    id: string;
    slug: string;
    deployState: string | null;
    deployDetail: unknown;
    deployUpdatedAt: Date | null;
  }) => {
    const { deployState, deployDetail, deployUpdatedAt } = r;
    return {
      // null: the holds could not be read (shown as unknown, never as clean).
      openHoldCount: ctx.holdCounts ? ctx.holdCounts.get(r.slug) ?? 0 : null,
      // The SAME reported state `getReviewStatus` gives the review page (one rule, including
      // #8240's expiry from the build's start), so the queue chip and the page agree.
      previewState: reportedReviewPreviewState(
        deployState as never,
        deployDetail as never,
        deployUpdatedAt,
        ctx.now
      ),
      // THE BUILD GATE, from the one rule (`reviewBuildGateOf`): Approve is offered only when
      // `verified`, and the server refuses it otherwise.
      buildGate: reviewBuildGateOfRow({
        deployState: deployState as never,
        deployDetail: deployDetail as never,
      }),
      // The review boot check's result + mode (never the rest of the detail), for the action
      // bar's notices and the fast lane. Approve itself is refused by the build gate (an enforced
      // failure is `preview-build-failed`), or by a boot-check hold or recorded failure left
      // from before that (`checkReviewGatesBeforeApprove`).
      previewBootCheck: reviewBootCheckSummary(
        deployState as never,
        parseReviewDetail(deployDetail as never)
      ),
      // Under a current `enforce` flag: no enforced pass yet ("Boot check not run").
      previewBootCheckUnverified: bootCheckNotVerified(
        ctx.bootCheckMode,
        reviewBootCheckSummary(deployState as never, parseReviewDetail(deployDetail as never))
      ),
      // Absent (not null) when the viewer has no agentic surface: the chip is hidden, not
      // "not run". `null` = the surface is on and this request has no report.
      ...(ctx.agentSummaries ? { agentReview: withStaleness(r.id) } : {}),
    };
  };
}

/**
 * ONE pending request's review signals ({@link pendingRowReviewSignals}), read from the PRIMARY:
 * for a decision taken right after the agent's report and its checks were written, where a
 * replica may not have caught up. `null` when the request is not pending.
 */
export async function readPendingReviewSignalsFromPrimary(publishRequestId: string) {
  const { dbWrite } = await import('~/server/db/client');
  // primary: read right after the agent's report and its checks were written.
  const row = await dbWrite.appBlockPublishRequest.findUnique({
    where: { id: publishRequestId },
    select: {
      id: true,
      slug: true,
      appBlockId: true,
      status: true,
      deployState: true,
      deployDetail: true,
      deployUpdatedAt: true,
    },
  });
  if (!row || row.status !== 'pending') return null;
  const { getOpenHoldCountsBySlug } = await import('./publish-request-holds.service');
  const [agentSummaries, liveFingerprints, holdCounts, bootCheckMode] = await Promise.all([
    agentReviewSummariesForRequests([row.id], dbWrite),
    liveListingFingerprints(dbWrite, [row]),
    getOpenHoldCountsBySlug(dbWrite, [row.slug]),
    currentBootCheckMode(),
  ]);
  return pendingRowReviewSignals({
    agentSummaries,
    liveFingerprints,
    holdCounts,
    now: Date.now(),
    bootCheckMode,
  })(row);
}

/**
 * Mod queue: paginated list of publish requests in status='pending',
 * oldest first (FIFO). Includes the submitter's basic profile so the
 * review UI doesn't round-trip per row.
 */
export async function listPendingRequests(
  opts: ListPendingRequestsOptions & {
    /**
     * Attach each row's agentic-review summary (`agentReview`). The router passes the
     * viewer's `app-blocks-agentic-review` flag here, so a reviewer without the agentic
     * surface never receives the field and the queue shows no AI chip for them.
     */
    includeAgentReview?: boolean;
    /**
     * `reviewable` (the default): what a moderator can act on. `unverified`: the requests the
     * build gate keeps out of it (still being checked, or the app's own build failed), for a
     * moderator who looks for one deliberately. Approve stays refused for those.
     */
    view?: PendingQueueView;
  } = {}
) {
  const [{ dbRead }, { reviewRepoUrl, repoCommitUrl }] = await Promise.all([
    import('~/server/db/client'),
    import('./forgejo.service'),
  ]);
  const limit = Math.min(opts.limit ?? 25, 100);
  const rows = await dbRead.appBlockPublishRequest.findMany({
    where: opts.view === 'unverified' ? UNVERIFIED_PENDING_REQUEST_WHERE : PENDING_REQUEST_WHERE,
    orderBy: { submittedAt: 'asc' },
    take: limit + 1,
    ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
    select: {
      id: true,
      appBlockId: true,
      slug: true,
      version: true,
      submittedAt: true,
      bundleSizeBytes: true,
      bundleSha256: true,
      manifest: true,
      fileSummary: true,
      manifestDiffSummary: true,
      forgejoCommitSha: true,
      // The client's provenance CLAIM, shown beside the checked Actions run as "claimed".
      sourceCommit: true,
      sourceDirty: true,
      // The review preview lifecycle (`preview-*`) — projected to `previewState` below and
      // NOT spread as `deployState`, which the queue reads as the APPROVED-row deploy shape.
      // `deployDetail` is read ONLY for the preview's build-start time (the expiry rule) and
      // never returned: on a pending row it is the preview detail, which carries no log, but
      // nothing here needs the rest of it.
      deployState: true,
      deployDetail: true,
      deployUpdatedAt: true,
      submittedBy: { select: reviewUserChipSelect },
    },
  });
  const hasNext = rows.length > limit;
  const items = hasNext ? rows.slice(0, limit) : rows;
  const { getOpenHoldCountsBySlug } = await import('./publish-request-holds.service');
  const { readActionsRunSourcesForRender } = await import('./actions-run-source.service');
  const [listingFacts, agentSummaries, liveFingerprints, holdCounts, actionsRuns] =
    await Promise.all([
      listingFactsForRequests(items as ListingJoinSubject[]),
      opts.includeAgentReview
        ? agentReviewSummariesForRequests(items.map((r) => r.id))
        : Promise.resolve(null),
      opts.includeAgentReview ? liveListingFingerprints(dbRead, items) : Promise.resolve(null),
      getOpenHoldCountsBySlug(
        dbRead,
        items.map((r) => r.slug)
      ),
      readActionsRunSourcesForRender(
        dbRead,
        items.map((r) => r.id)
      ),
    ]);
  const now = Date.now();
  const bootCheckMode = await currentBootCheckMode();
  const signalsFor = pendingRowReviewSignals({
    agentSummaries,
    liveFingerprints,
    holdCounts,
    now,
    bootCheckMode,
  });
  return {
    items: items.map(
      ({
        deployState,
        deployDetail,
        deployUpdatedAt,
        sourceCommit,
        sourceDirty,
        ...r
      }: (typeof rows)[number]) => ({
        ...r,
        ...listingFacts(r.id),
        sourceProvenance: reviewSourceProvenance(
          { sourceCommit, sourceDirty },
          actionsRuns.get(r.id)
        ),
        ...signalsFor({ id: r.id, slug: r.slug, deployState, deployDetail, deployUpdatedAt }),
        // BigInt isn't JSON-serializable through tRPC's default transformer;
        // surface as a string. UI can format with Intl.NumberFormat.
        bundleSizeBytes: r.bundleSizeBytes.toString(),
        // Deep-link into the per-slug Forgejo review repo so mods can
        // browse the actual code from the review modal.
        reviewRepoUrl: reviewRepoUrl(r.slug),
        // PUSH-ORIGINATED requests have no review-org snapshot — link mods to the
        // CANONICAL repo at the exact pushed sha instead, so they can review the
        // real code rather than approve blind. Push rows are marked by empty
        // bundle pointers (recordPendingFromPush writes bundleKey='' AND
        // bundleSha256=''); bundleSha256 is already in this payload + NOT NULL, so
        // it's the discriminator here (the fetch paths key off the equivalent
        // bundleKey since they need the S3 path).
        pushCommitUrl:
          !r.bundleSha256 && r.forgejoCommitSha ? repoCommitUrl(r.slug, r.forgejoCommitSha) : null,
      })
    ),
    nextCursor: hasNext ? items[items.length - 1].id : null,
  };
}

/**
 * Mod history: paginated list of publish requests in status='approved',
 * newest first (most recently reviewed). Includes both the submitter +
 * reviewer profiles plus the inline `approvalNotes` so the /apps/review
 * Approved tab doesn't round-trip per row.
 */
export async function listApprovedRequests(opts: ListPendingRequestsOptions = {}) {
  const [{ dbRead }, { reviewRepoUrl, repoCommitUrl }] = await Promise.all([
    import('~/server/db/client'),
    import('./forgejo.service'),
  ]);
  const limit = Math.min(opts.limit ?? 25, 100);
  const rows = await dbRead.appBlockPublishRequest.findMany({
    where: { status: 'approved' },
    orderBy: { reviewedAt: 'desc' },
    take: limit + 1,
    ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
    select: {
      id: true,
      appBlockId: true,
      slug: true,
      version: true,
      submittedAt: true,
      reviewedAt: true,
      approvalNotes: true,
      bundleSizeBytes: true,
      bundleSha256: true,
      manifest: true,
      fileSummary: true,
      manifestDiffSummary: true,
      forgejoCommitSha: true,
      // Build/deploy lifecycle — additive. The Approved tab is where a moderator
      // sees that an approved app never actually built (deployState null =
      // STRANDED) and can re-trigger it; without these two the queue shows a
      // uniformly-healthy list of approvals regardless of what actually shipped.
      //
      // 🔴 `deployDetail` IS NOT SELECTED. It carries the tenant-influenced build-log
      // excerpt, which only the app's own team may see (the listing's History tab).
      // Moderators get the structured state above, never the excerpt, and leaving it
      // out of the query keeps it out of the payload too.
      deployState: true,
      deployUpdatedAt: true,
      submittedBy: { select: reviewUserChipSelect },
      reviewedBy: { select: reviewUserChipSelect },
    },
  });
  const hasNext = rows.length > limit;
  const items = hasNext ? rows.slice(0, limit) : rows;
  const listingFacts = await listingFactsForRequests(items as ListingJoinSubject[]);
  const buildSignals = await failedBuildSignals(
    items
      .filter((r: (typeof rows)[number]) => r.deployState === 'failed')
      .map((r: (typeof rows)[number]) => ({ id: r.id, deployUpdatedAt: r.deployUpdatedAt }))
  );
  return {
    items: items.map((r: (typeof rows)[number]) => ({
      ...r,
      ...listingFacts(r.id),
      // The latest build attempt's failed step + class, on failed rows: structured values
      // the server derived, the moderator-safe counterpart of the excerpt not selected above.
      buildSignals: buildSignals.get(r.id) ?? null,
      bundleSizeBytes: r.bundleSizeBytes.toString(),
      reviewRepoUrl: reviewRepoUrl(r.slug),
      // Push rows have empty bundle pointers; bundleSha256 (selected, NOT NULL)
      // is the list-display discriminator (see listPendingRequests).
      pushCommitUrl:
        !r.bundleSha256 && r.forgejoCommitSha ? repoCommitUrl(r.slug, r.forgejoCommitSha) : null,
    })),
    nextCursor: hasNext ? items[items.length - 1].id : null,
  };
}

/**
 * Mod history: paginated list of publish requests in status='rejected',
 * newest first. Includes the rejecter profile + the required
 * `rejectionReason` so the /apps/review Rejected tab can show the inline
 * mod feedback without a second round-trip.
 */
export async function listRejectedRequests(opts: ListPendingRequestsOptions = {}) {
  const [{ dbRead }, { reviewRepoUrl, repoCommitUrl }] = await Promise.all([
    import('~/server/db/client'),
    import('./forgejo.service'),
  ]);
  const limit = Math.min(opts.limit ?? 25, 100);
  const rows = await dbRead.appBlockPublishRequest.findMany({
    where: { status: 'rejected' },
    orderBy: { reviewedAt: 'desc' },
    take: limit + 1,
    ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
    select: {
      id: true,
      appBlockId: true,
      slug: true,
      version: true,
      submittedAt: true,
      reviewedAt: true,
      rejectionReason: true,
      bundleSizeBytes: true,
      bundleSha256: true,
      manifest: true,
      fileSummary: true,
      manifestDiffSummary: true,
      forgejoCommitSha: true,
      submittedBy: { select: reviewUserChipSelect },
      reviewedBy: { select: reviewUserChipSelect },
    },
  });
  const hasNext = rows.length > limit;
  const items = hasNext ? rows.slice(0, limit) : rows;
  const listingFacts = await listingFactsForRequests(items as ListingJoinSubject[]);
  return {
    items: items.map((r: (typeof rows)[number]) => ({
      ...r,
      ...listingFacts(r.id),
      bundleSizeBytes: r.bundleSizeBytes.toString(),
      reviewRepoUrl: reviewRepoUrl(r.slug),
      // Push rows have empty bundle pointers; bundleSha256 (selected, NOT NULL)
      // is the list-display discriminator (see listPendingRequests).
      pushCommitUrl:
        !r.bundleSha256 && r.forgejoCommitSha ? repoCommitUrl(r.slug, r.forgejoCommitSha) : null,
    })),
    nextCursor: hasNext ? items[items.length - 1].id : null,
  };
}

/** How many history entries `listVersionHistory` returns. Bounded because an app that has
 *  been iterated on for months has an unbounded request stream and this is a modal. */
export const VERSION_HISTORY_LIMIT = 50;

/**
 * MOD-ONLY: every publish request for ONE app, newest-first.
 *
 * 🔴 `slug`-KEYED, AND THIS IS WHERE THAT RATIONALE LIVES. `appBlockId` is NULL while a
 * first request is pending (`schema.prisma` says so at the field), so an id-keyed read
 * returns nothing for exactly the app a moderator is reviewing for the first time. The
 * slug carries identity across that lifecycle; `app_block_publish_requests_slug_idx` serves
 * the equality, and the `submittedAt` sort is unindexed but bounded by submissions-per-app.
 *
 * The CURRENT request is included rather than excluded, so the modal reads as a full
 * history rather than a gap; which entry is current is decided at render, because this read
 * is not told which row the moderator opened.
 *
 * 🔴 `deployDetail` IS NOT PROJECTED — tenant-influenced build-log bytes no moderator
 * surface renders (`ReviewRowDeploy` in `~/components/Apps/unifiedReviewRow`).
 *
 * 🔴 AND IT IS A SEPARATE PROC RATHER THAN A WIDENING OF `appListings.listingHistory`.
 * That read authorizes through `resolveListingAccess` (owner ∪ accepted seat) and is keyed
 * on an `appListingId` the publish-request row does not carry at all — so admitting
 * moderators there would hand a mod audience to the author path to serve a surface that
 * needs neither its scoping nor its key.
 */
export async function listVersionHistory(opts: { slug: string }) {
  const { dbRead } = await import('~/server/db/client');
  const rows = await dbRead.appBlockPublishRequest.findMany({
    where: { slug: opts.slug },
    orderBy: { submittedAt: 'desc' },
    take: VERSION_HISTORY_LIMIT + 1,
    select: {
      id: true,
      version: true,
      status: true,
      submittedAt: true,
      reviewedAt: true,
      rejectionReason: true,
      deployState: true,
      submittedBy: { select: reviewUserChipSelect },
      reviewedBy: { select: reviewUserChipSelect },
    },
  });
  const truncated = rows.length > VERSION_HISTORY_LIMIT;
  return { items: truncated ? rows.slice(0, VERSION_HISTORY_LIMIT) : rows, truncated };
}

/** Approve refused: the version's review build has not passed (the build gate). */
export class ReviewBuildNotVerifiedError extends Error {
  readonly gate: ReviewBuildGate;
  constructor(gate: ReviewBuildGate) {
    super(reviewBuildApproveRefusal(gate));
    this.name = 'ReviewBuildNotVerifiedError';
    this.gate = gate;
  }
}

/**
 * Throw {@link ReviewBuildNotVerifiedError} unless the pending request's review build passed.
 * The approve-side half of the build gate, exported so its refusal is tested on its own.
 */
export function assertReviewBuildVerified(request: {
  deployState: string | null | undefined;
  deployDetail: string | null | undefined;
}): void {
  if (!isReviewBuildVerified(request)) {
    throw new ReviewBuildNotVerifiedError(reviewBuildGateOfRow(request));
  }
}

export type ApproveRequestParams = {
  publishRequestId: string;
  reviewerUserId: number;
  approvalNotes?: string;
  /** The moderator's media-split decision for the listing this approve publishes; omitted means `rate-mature`. */
  mediaSplit?: ListingMediaSplitDecision | null;
  /** Required to approve while the app has open review holds; recorded on each hold. */
  holdOverrideReason?: string | null;
  /** The open holds the moderator was shown; an open hold not in this list refuses. */
  holdOverrideIds?: number[] | null;
  /**
   * Whether the on-site agentic review lane is on for this reviewer: when it is, the approve needs
   * the request's newest agent review complete, or {@link agentReviewOverrideReason} when it failed
   * or none exists. A review still running refuses, reason or not. The caller reads the lane flag
   * with the session user, which this service does not have.
   */
  agentReviewRequired?: boolean;
  agentReviewOverrideReason?: string | null;
  /** Set only by `maybeAutoApproveFirstParty`, never from a request body. */
  firstPartyAutoship?: { impersonatedBy: number; version: string };
};

export type ApproveRequestResult = {
  publishRequestId: string;
  appBlockId: string;
  forgejoCommitSha: string;
  isFirstVersion: boolean;
  /** Holds placed after the approve claim expired. When set, the block was re-suspended and
   * nothing after the final writes ran: no build, no deploy, no approval notice. */
  lateHoldIds?: number[];
  /** Set when the live takedown for a late hold left the app serving: the shared static server's
   * readiness-probe app is never taken down. */
  liveNote?: string;
};

/**
 * Approve a pending publish request. End-to-end:
 *   1. (first version only) auto-create OauthClient owned by the submitter
 *   2. (first version only) create Forgejo repo from starter + webhook
 *   3. pre-insert app_blocks row (status='approved')
 *   4. fetch bundle from MinIO, extract files
 *   5. commitFiles to Forgejo (single atomic commit, replaceAllFiles=true)
 *   6. stamp app_blocks.current_version_sha = the committed sha + finalise
 *      publish_request → status='approved' (these are the moderator-approval
 *      markers the git-push webhook keys its no-trust-on-push gate off)
 *   7. trigger the Tekton build directly
 *
 * NO TRUST ON PUSH: the git-push webhook fires from step 5 but no longer
 * triggers builds. It only validates the manifest and either (a) no-ops
 * because the sha matches the approval markers we just wrote, or (b) parks
 * an unreviewed direct push as a pending review request. The deploy is owned
 * entirely by this approve path (step 7).
 *
 * Partial-state risk: if step 5 fails after step 1-3 succeeded, the
 * OauthClient + app_blocks rows are orphaned. v0 surfaces this; v1
 * adds a compensation transaction.
 */
export async function approveRequest(params: ApproveRequestParams): Promise<ApproveRequestResult> {
  const held: { claim?: ApproveClaim } = {};
  try {
    return await approveRequestUnderClaim(params, held);
  } finally {
    const { claim } = held;
    if (claim) {
      const [{ dbWrite }, { releaseApproveClaim }] = await Promise.all([
        import('~/server/db/client'),
        import('./publish-request-holds.service'),
      ]);
      await releaseApproveClaim(dbWrite, claim).catch((err) =>
        // eslint-disable-next-line no-console
        console.error('[approveRequest] approve claim release failed; it expires on its own', err)
      );
    }
  }
}

async function approveRequestUnderClaim(
  params: ApproveRequestParams,
  held: { claim?: ApproveClaim }
): Promise<ApproveRequestResult> {
  const [{ dbRead, dbWrite }, { newUlid }, { env }] = await Promise.all([
    import('~/server/db/client'),
    import('~/server/utils/app-block-ids'),
    import('~/env/server'),
  ]);
  const { commitFiles, createRepoFromTemplate, ensurePushWebhook } = await import(
    './forgejo.service'
  );

  if (!env.FORGEJO_BASE_URL || !env.FORGEJO_ADMIN_TOKEN || !env.FORGEJO_WEBHOOK_SECRET) {
    throw new Error('Forgejo not configured');
  }

  const request = await dbRead.appBlockPublishRequest.findUnique({
    where: { id: params.publishRequestId },
    select: {
      id: true,
      status: true,
      slug: true,
      version: true,
      manifest: true,
      bundleKey: true,
      // Push-originated requests (git-push webhook) carry an empty bundleKey
      // and this real sha — approve reconstructs the bundle from Forgejo at it.
      forgejoCommitSha: true,
      // The submitting client's source claim, carried into the approve commit's trailers.
      sourceCommit: true,
      sourceDirty: true,
      submittedByUserId: true,
      appBlockId: true,
      // The reviewed file list, which the permission-hook pin below cross-checks with the bytes.
      fileSummary: true,
      // MOD REVIEW SANDBOX (#2831) — read the current deploy_state so we can tell
      // (synchronously, before this approve flips it to a production value) whether
      // a review preview was ever started for this request. Only then do we fire
      // the teardown at the end. (deploy_state is null for the common no-preview
      // case, so teardown — and its k8s calls — are skipped entirely.)
      deployState: true,
      // The preview's detail (its sha and serving mode) for that teardown, read here because
      // markRequestDeployState below clears it before the teardown runs.
      deployDetail: true,
    },
  });
  if (!request) throw new Error(`publish request ${params.publishRequestId} not found`);
  if (request.status !== 'pending') {
    throw new Error(`cannot approve a request in status ${request.status}`);
  }
  // 🔴 THE BUILD GATE. A version is approvable only once a review build of it has PASSED
  // (`~/shared/constants/app-review-build-gate`): every approve path (the review page, Approve &
  // next, the queue, any API caller) comes through here, so this is the one place it is enforced.
  // Before any other check or write, so a refused approve changes nothing.
  assertReviewBuildVerified(request);
  // 🔴 THE STORAGE SDK FLOOR, again on the bytes this approve ships: a request queued before the
  // submit check existed, or through the git-push path (which never runs it), may still install an
  // `@civitai/sdk` that cannot parse a document reply. Reads the bundle only for a storage app.
  // See `storage-sdk-floor.ts`.
  await (
    await import('./storage-sdk-floor')
  ).assertStorageSdkFloor(request.manifest, () => readRequestBundle(request));
  // 🔴 SHARED-CONTENT HTML SINK CHECK (GATE-2 in `shared-content-safety.ts` rests on it): run
  // again on the bytes this approve ships, BEFORE the hold check. A finding whose hold the submit
  // did not place gets it now, and the hold check below refuses it as placed after the review
  // loaded; a check that cannot run refuses here. A no-op, reading nothing, for an app that
  // declares no shared storage. See `shared-html-sink-check.service.ts`.
  if ((await import('./shared-html-sink-check')).appRendersSharedContent(request.manifest)) {
    const { assertSharedHtmlSinksHeldAtApprove } = await import('./shared-html-sink-check.service');
    await assertSharedHtmlSinksHeldAtApprove(dbWrite, {
      publishRequestId: request.id,
      manifest: request.manifest,
      readSourceFiles: async () => readBundleSourceFiles(await readRequestBundle(request)),
    });
  }
  // The app's review holds: read from the primary, and again under the app lock by claimApprove.
  // An enforced review boot check that fails now is refused by the build gate above (it makes the
  // request `preview-build-failed`); a boot-check hold (`BOOT_CHECK_HOLD_LABEL`) or a recorded
  // failure left from before that is refused here.
  const { checkReviewGatesBeforeApprove, claimApprove } = await import(
    './publish-request-holds.service'
  );
  const holdDecision = {
    slug: request.slug,
    overrideReason: params.holdOverrideReason,
    shownHoldIds: params.holdOverrideIds,
  };
  const { bootCheckOverridden } = await checkReviewGatesBeforeApprove(dbWrite, {
    ...holdDecision,
    publishRequestId: request.id,
  });
  if (bootCheckOverridden) {
    // The audit record of approving past a recorded boot-check failure (a hold override is
    // recorded on the hold itself; this one may have no hold to record it on).
    // Called through the module (not destructured), so the Axiom-field scan reads it as a call.
    (await import('~/server/logging/client')).logToAxiom(
      {
        name: 'app-blocks.review.boot-check-override',
        type: 'info',
        publishRequestId: request.id,
        slug: request.slug,
        reviewerUserId: params.reviewerUserId,
        overrideReason: params.holdOverrideReason ?? null,
      },
      'webhooks'
    );
  }
  // Refuses early; the reason recorded is the one claimApprove's read under the app lock returns.
  if (params.agentReviewRequired)
    await (
      await import('./publish-request-holds.service')
    ).checkAgentReviewBeforeApprove(dbWrite, {
      publishRequestId: request.id,
      overrideReason: params.agentReviewOverrideReason,
    });
  // Captured BEFORE markRequestDeployState below flips deploy_state to a
  // production 'building' value — drives the end-of-flow review teardown.
  const hadReviewPreview =
    typeof request.deployState === 'string' && request.deployState.startsWith('preview-');

  const manifest = request.manifest as Record<string, unknown>;
  // `manifestScopes` is written to `AppBlock.approvedScopes` on the three approve paths
  // below (create / P2002-retry / subsequent-version). 🔴 This mod-approval flow is the
  // ONLY place that writes `approvedScopes` — a load-bearing invariant the dev-tunnel
  // owned-non-approved mint relies on (block-tokens/index.ts): a NEVER-approved app has
  // `approvedScopes = []` ⟹ its dev token is read-only + cannot spend. Writing
  // `approvedScopes` anywhere OUTSIDE this approval flow would break that safety.
  const manifestScopes = Array.isArray(manifest.scopes) ? (manifest.scopes as string[]) : [];
  const manifestContentRating = manifestRatingOrDefault(manifest);
  const manifestRenderMode =
    typeof manifest.renderMode === 'string' ? manifest.renderMode : 'iframe';
  // W13 category-on-approve: the OPTIONAL marketplace `category` the manifest
  // declares (already shape-validated below by BlockManifestValidator — if
  // present it is guaranteed a MARKETPLACE_CATEGORIES member; the guard here
  // narrows the type + is defense-in-depth). `null` when the manifest omits it.
  // Copied onto AppBlock.category ONLY when the row has no curated category yet
  // (no-clobber — see the updateMany just before the (3b) listing-create block).
  const manifestCategory = isMarketplaceCategory(manifest.category) ? manifest.category : null;

  // Determine first-vs-subsequent via the existing app_blocks row.
  // We don't rely on request.appBlockId being null because two requests
  // could land for the same slug before the first is approved.
  //
  // Pull the related OauthClient's allowedScopes + allowedOrigins so we
  // can feed the same AppContext to BlockManifestValidator that the
  // git-push webhook uses (audit H-4 — validate before any state writes
  // so a manifest the webhook would reject doesn't poison the
  // app_blocks row with content the build chain never accepts).
  const existingAppBlock = await dbRead.appBlock.findFirst({
    where: { blockId: request.slug },
    select: {
      id: true,
      currentVersionSha: true,
      appId: true,
      repoUrl: true,
      trustTier: true,
      status: true,
      app: { select: { allowedScopes: true, allowedOrigins: true, userId: true } },
    },
  });
  // A remix app is edited only at /moderator/remix-apps. The update below re-checks status, so no lock.
  if (existingAppBlock && REMIX_STATUSES.includes(existingAppBlock.status))
    throw new Error(`Cannot approve: ${request.slug} is a remix app.`);
  const isFirstVersion = !existingAppBlock;

  // A request filed before the owner accepted must not go live.
  // A first version has no app yet, so its submitter is the owner.
  // The app's owner NOW, which an on-behalf request's owner notification also goes to.
  const currentOwnerUserId = existingAppBlock
    ? await resolveAppTermsOwner(existingAppBlock.id, existingAppBlock.app?.userId)
    : undefined;
  const termsOwnerUserId = currentOwnerUserId ?? request.submittedByUserId;
  {
    const { hasAcceptedAppDeveloperTerms } = await import('./app-developer-terms.service');
    if (!(await hasAcceptedAppDeveloperTerms(termsOwnerUserId)))
      throw new AppDeveloperTermsNotAcceptedError(
        appOwnerTermsRefusalMessage((await import('~/server/utils/url-helpers')).getBaseUrl())
      );
  }

  // SECURITY: trust tier is moderator-controlled, NOT publisher-declared.
  // A manifest must never be able to self-escalate to `internal`/`verified`
  // (those tiers grant `allow-same-origin`, defeating the iframe sandbox).
  // New apps are always `unverified`; an existing app keeps whatever tier
  // is already on its row — raising it is a deliberate out-of-band
  // moderator/DB action, never a manifest field. (Was: defaulted a missing
  // manifest.trustTier to `internal`, the MOST privileged tier.)
  // Normalise the manifest's trustTier to the resolved value so the
  // validator below — which reads `manifest.trustTier` to gate the sandbox
  // allowlist — validates against the tier we'll actually persist, instead
  // of a self-declared one.
  const resolvedTrustTier = existingAppBlock?.trustTier ?? 'unverified';
  manifest.trustTier = resolvedTrustTier;

  // iframe.src is platform-owned (see manifest-normalize.ts). submitVersion
  // already stamped the canonical value, but re-stamp here so approve is also
  // correct for rows created before this change / via the backfill path. This
  // makes the value the validator (below), the app_blocks.manifest write, and
  // the committed block.manifest.json (step 5) all see consistent.
  stampCanonicalIframeSrc(manifest, request.slug, env.APPS_DOMAIN);
  trimManifestStringFields(manifest);

  // H-4 fix — run the same BlockManifestValidator the git-push webhook
  // runs, BEFORE any DB writes or the Forgejo commit. Without this:
  //   - app_blocks.manifest gets updated to the new manifest content
  //   - Forgejo commit fires the webhook
  //   - webhook 400s on the validator
  //   - publish_request is marked 'approved'
  //   - build chain never runs
  //   - row is left pointing at a manifest the live pod never serves
  // (Today's gen-from-model "sandbox token allow-popups-to-escape-
  // sandbox not allowed for trustTier=unverified" incident.)
  //
  // For first-version the OauthClient doesn't exist yet — synthesize
  // the AppContext that the create call (a few lines down) will
  // materialise. allowedScopes default is the Prisma schema default
  // (33554431 — every OAuth bit set on a newly-created client), which
  // matches what the webhook will see when it queries this row in a
  // few seconds. allowedOrigins matches the same per-app subdomain we
  // hardcode in the create.
  const { BlockManifestValidator } = await import(
    '~/server/services/block-manifest-validator.service'
  );
  // The derived OAuth ceiling (see manifestValidationContext) is also what the create below writes
  // to OauthClient.allowedScopes, so the validator enforces the ceiling that is persisted.
  const validationCtx = manifestValidationContext({
    slug: request.slug,
    manifest,
    existingAllowedOrigins: existingAppBlock ? existingAppBlock.app.allowedOrigins ?? [] : null,
    appsDomain: env.APPS_DOMAIN,
  });
  const derivedOauthCeiling = validationCtx.allowedScopes;
  // APPROVE is a re-validation of the ALREADY-SUBMITTED manifest, not a new
  // submit — exempt ONLY the new sensitive-scope-justification enforcement so a
  // LEGACY pending request (submitted before that rule shipped, sensitive scope
  // + no justification) stays approvable. Every OTHER manifest check still runs
  // here (the H-4 invariant). A post-deploy submission already passed this gate
  // at submit time, and nothing reaches the approve queue without the submit
  // gate first, so skipping the re-check creates no bypass.
  //
  // `strictIssueTrackerLink: false` for the same reason: a manifest stored before `bugs` became a
  // string-only rule must stay approvable. A non-conforming `bugs` is a warning, and the approve's
  // listing sync publishes no link for it (`resolveListingIssueTracker`).
  const validation = await BlockManifestValidator.validateSubmission(manifest, validationCtx, {
    enforceSensitiveScopeJustification: false,
    strictIssueTrackerLink: false,
  });
  if (validation.warnings?.length) {
    // eslint-disable-next-line no-console
    console.warn(`[approveRequest] manifest warnings: ${validation.warnings.join('; ')}`);
  }
  if (!validation.valid) {
    throw new Error(
      `Invalid manifest — cannot approve. The git-push webhook would reject this manifest with the same errors and the build chain would not run. ` +
        `Details: ${validation.errors.slice(0, 5).join('; ')}`
    );
  }

  // APP STORAGE SCHEMA MIGRATIONS — the submit gate, again, against what the store enforces now
  // (`app_blocks.manifest`; or, when an earlier failed attempt of THIS approve already wrote this
  // request's storage there, the latest approved request; earlier approvals, this request
  // excluded, for a re-declared collection): a push-originated request never passed
  // `submitVersion`, and this is the comparison the plan below must be computed from. Refused
  // before anything is written. The plan is reserved further down (after every other refusal).
  const [
    { assertStorageMigrationsCover, checkStorageMigrations },
    {
      reserveStorageMigrationRuns,
      loadStorageMigrationBaseline,
      isIndexBackfillOn,
      planIndexRebuilds,
      reindexHistory,
      serveTimeRunPlan,
    },
  ] = await Promise.all([
    import('~/server/services/apps/storage-schema-migrations'),
    import('~/server/services/apps/storage-migration-run.service'),
  ]);
  const baseline = isFirstVersion
    ? { prev: null, history: [], approved: [] }
    : await loadStorageMigrationBaseline({
        slug: request.slug,
        excludePublishRequestId: request.id,
        selfManifest: manifest,
      });
  const storageMigrations = checkStorageMigrations(
    baseline.prev,
    manifest,
    baseline.history,
    baseline.approved
  );
  assertStorageMigrationsCover(storageMigrations);
  // APP STORAGE ERASE — the submit gate, again (the flag may have changed since submit; a
  // push-originated request never passed `submitVersion`). Refused before anything is written.
  const { assertStorageEraseAllowed, reserveStorageEraseRuns } = await import(
    '~/server/services/apps/storage-erase-run.service'
  );
  await assertStorageEraseAllowed({ appBlockId: existingAppBlock?.id, manifest });
  // APP STORAGE EXTENSIONS — the submit check, again, against the source apps' approved manifests
  // as they are NOW (a source may have changed since submit) and the same approval history. A
  // push-originated request never passed `submitVersion`. Refused before anything is written.
  {
    const { assertStorageExtends } = await import('~/server/services/apps/storage-extends');
    await assertStorageExtends({
      manifest,
      actorUserId: request.submittedByUserId,
      prev: baseline.prev,
      approved: baseline.approved,
    });
  }
  // APP STORAGE REINDEX RUNS (flag `app-blocks-storage-index-backfill`, per app): what to rebuild
  // is `planIndexRebuilds`; reserved and started with the migration plan. Off: nothing planned.
  const indexRebuilds =
    existingAppBlock && (await isIndexBackfillOn(existingAppBlock.id))
      ? planIndexRebuilds(
          baseline.prev,
          manifest,
          baseline.approved,
          await reindexHistory(existingAppBlock.id)
        )
      : new Map();
  // APP STORAGE SERVE TIME: the flag is read fail-closed; unreadable refuses a version with a data plan.
  const serveTime = existingAppBlock
    ? await (
        await import('~/server/services/apps/storage-serve-time')
      ).readServeTime(existingAppBlock.id)
    : false;
  if (serveTime === null && storageMigrations.plans.size > 0) {
    throw new Error(
      'App Storage could not decide how to migrate the stored documents of this version (a platform setting could not be read). Nothing was changed; approve again in a minute.'
    );
  }
  // Under serve time a migrating collection must hold no unstamped document (`assertServeTimeStamped`).
  if (serveTime && existingAppBlock) {
    const { assertServeTimeStamped } = await import(
      '~/server/services/apps/storage-stamp-backfill.service'
    );
    await assertServeTimeStamped({
      appBlockId: existingAppBlock.id,
      collections: [...storageMigrations.plans.keys()],
    });
  }
  const storageRuns = serveTime
    ? serveTimeRunPlan({ plans: storageMigrations.plans, reindex: indexRebuilds, next: manifest })
    : { plans: storageMigrations.plans, reindex: indexRebuilds };

  // APP STORAGE PERMISSION HOOKS — the submit pin, again, against the bytes this approve will
  // ship: the stored bundle, or for a push-originated request the repo at the reviewed sha (which
  // never passed `submitVersion`). Also refuses a reviewed file list that disagrees with those
  // bytes, and re-checks the submitter's cohort for a hook new or changed against the approved
  // manifest (the baseline above), so a hook already approved identically is not re-gated.
  // Refused before anything is written; a no-op for a manifest with no hook. See
  // `storage-hooks.ts`.
  {
    const { pinStorageHooks } = await import('~/server/services/apps/storage-hooks');
    const reviewed = request.fileSummary as unknown as FileSummary | null;
    await pinStorageHooks({
      manifest,
      actorUserId: request.submittedByUserId,
      readApprovedManifest: async () => baseline.prev,
      readFiles: async (paths) => {
        if (request.bundleKey) {
          return readBundleFiles(await fetchBundleBuffer(request.bundleKey), paths);
        }
        if (request.forgejoCommitSha) {
          return readForgejoFilesAtRef(request.slug, request.forgejoCommitSha, paths);
        }
        return new Map();
      },
      fileSummary: reviewed && Array.isArray(reviewed.files) ? reviewed.files : [],
    });
  }

  // The listing writes below log and continue on failure, so a split decision they could not
  // write is refused HERE, before anything is written or built — otherwise the app would deploy
  // with its listing left `draft` (or, on a reset re-approve, `pending` with the block still
  // `suspended`) and only a log line saying why. That covers every decision, not just `split`:
  // `rate-mature` CLEARS any earlier split, which needs the table to be writable too, and so does
  // no decision when the write role can read the table and the listing is split. With no
  // decision and a table that role cannot read, nothing is refused and nothing is written to it:
  // the approve goes ahead as it did before the split existed.
  //
  // The gate and the listing writes below must resolve the same row.
  const goLive = await resolvePublishTarget<{
    id: string;
    iconId: number | null;
    coverId: number | null;
  }>({
    slug: request.slug,
    submittedByUserId: request.submittedByUserId,
    appBlockId: existingAppBlock?.id ?? null,
    select: { id: true, iconId: true, coverId: true },
  });
  const publishTarget = goLive?.listing ?? null;

  // 🔴 PUBLISH FLOOR. Refuse before anything is written: the listing writes below are
  // log-and-continue, so a refusal there would deploy the app and leave only a log line.
  // Ungated paths: see listing-publish-floor.ts.
  // A reset listing is exempt (it already went live), except a first version's left by a late
  // hold: it never went live, and the hold doubted its content after the first check ran.
  const lateHeldFirstVersion =
    goLive != null &&
    !goLive.firstGoLive &&
    !existingAppBlock?.currentVersionSha &&
    (await import('./publish-request-holds.service').then((m) =>
      m.hadLateHold(dbWrite, request.slug)
    ));
  if (goLive && (goLive.firstGoLive || lateHeldFirstVersion)) {
    const floor = checkListingMeetsFloor(goLive.listing);
    if (!floor.ok) throw new Error(listingFloorApproveRefusal(floor.missing));
  }

  // With the table absent and no split asked for there is nothing to write.
  {
    const { assertListingMediaSplitDecisionApplicable, probeListingMediaSplitTable } = await import(
      './listing-media-split.service'
    );
    const access = await probeListingMediaSplitTable(dbWrite);
    if (params.mediaSplit === 'split' || access.present) {
      const target = publishTarget;
      if (!target && params.mediaSplit === 'split')
        throw new Error(
          'Cannot approve with a media split: this approve publishes no store listing.'
        );
      if (target)
        await assertListingMediaSplitDecisionApplicable(
          dbWrite,
          { appListingId: target.id, face: target, decision: params.mediaSplit },
          access
        );
    }
  }

  // From here on this approve writes and calls Forgejo, so a hold placed now could not stop it:
  // the claim makes placing one refuse until the approve ends.
  const claim = await dbWrite.$transaction((tx) =>
    claimApprove(tx, {
      ...holdDecision,
      publishRequestId: request.id,
      actorUserId: params.reviewerUserId,
      agentReview: params.agentReviewRequired
        ? { overrideReason: params.agentReviewOverrideReason }
        : undefined,
    })
  );
  held.claim = claim;

  // APP STORAGE SCHEMA MIGRATIONS — the approve gate, LAST among the refusals and still before
  // any schema-migration run is written (so a refused approve reserves no migration run):
  // refused while an earlier run of the app is unfinished on a collection this version touches,
  // or when a plan could not be recorded. The plan is reserved here, under a per-app lock, so it survives a later failure of
  // this approve.
  if (existingAppBlock) {
    // APP STORAGE ERASE — reserved before the migration reservation, which stays the last refusal.
    // A refusal after this leaves the erase rows behind; a retried approve re-reserves them, and the
    // sweep waits while the request is pending. A missing erase-runs table refuses the approve.
    await reserveStorageEraseRuns({
      appBlockId: existingAppBlock.id,
      publishRequestId: request.id,
      plans: storageMigrations.plans,
    });
    await reserveStorageMigrationRuns({
      appBlockId: existingAppBlock.id,
      publishRequestId: request.id,
      manifest,
      plans: storageRuns.plans,
      reindex: storageRuns.reindex,
    });
  }

  let appBlockId: string;
  let repoUrl: string;
  let priorVersion: PriorRuntime | undefined;
  // The on-site listing as it was before (3b) writes it, for a late hold to put back.
  let priorListing: PriorListing | undefined;

  if (isFirstVersion) {
    const blockIdError = newBlockIdError(request.slug);
    if (blockIdError) throw new Error(`Cannot approve: ${blockIdError}`);

    // (1) Auto-create OauthClient — public client scoped to the per-app
    // subdomain so the existing git-push manifest validator passes the
    // H8 origin binding check.
    //
    // **Deterministic id** (`appblk-<slug>`) is load-bearing for retry
    // safety: if approve fails mid-flow and the mod re-clicks Approve,
    // the second oauthClient.create hits the PK unique constraint
    // (P2002) and we fall through to findUnique — no orphan client
    // accumulating across retries. Audit C-2 (claudedocs/app-blocks-
    // w1-v0-audit-2026-05-28.md) tracks the rationale.
    //
    // **Also blunts C-3**: two concurrent first-version approves for
    // the same slug now collide at the OauthClient PK rather than each
    // inserting a distinct OauthClient + AppBlock row.
    const oauthClientId = `appblk-${request.slug}`;
    const oauthClientName =
      typeof manifest.name === 'string' && manifest.name.length > 0
        ? manifest.name.slice(0, 80)
        : `App Block: ${request.slug}`;
    try {
      await dbWrite.oauthClient.create({
        data: {
          id: oauthClientId,
          secret: null,
          name: oauthClientName,
          description: '',
          redirectUris: [],
          allowedOrigins: [`https://${request.slug}.${env.APPS_DOMAIN}`],
          isConfidential: false,
          userId: request.submittedByUserId,
          // A1 fix — structurally non-interactive client.
          //  - grants:[] removes the Prisma default
          //    ["authorization_code","refresh_token"], so this row can never
          //    drive the interactive OAuth flow that mints account Bearer
          //    tokens. (The authorize/device endpoints + oauthClient.router
          //    also hard-reject `appblk-*` ids as defense-in-depth.)
          //  - allowedScopes is the manifest-derived ceiling, NOT
          //    TokenScope.Full. This is the policy ceiling for block-token
          //    minting (block-tokens/index.ts intersects against it).
          grants: [],
          allowedScopes: derivedOauthCeiling,
        },
      });
    } catch (err) {
      // Duck-type on Prisma's error shape rather than instanceof —
      // matches the pattern used by buzz-attribution.service.ts.
      const code = (err as { code?: unknown })?.code;
      if (code !== 'P2002') throw err;
      // primary: the ceiling re-derived below must keep a bit granted just before this approve.
      const existing = await dbWrite.oauthClient.findUnique({
        where: { id: oauthClientId },
        select: { id: true, allowedScopes: true },
      });
      if (!existing) {
        // P2002 without a hit on findUnique would indicate a foreign
        // unique constraint we don't know about; surface the original.
        throw err;
      }
      // A1 fix — converge an already-existing app-block client to the
      // structurally-safe shape on this retry. This also self-heals any row
      // created by an earlier code version with the all-bits Full default and
      // the inherited interactive grants.
      await dbWrite.oauthClient.update({
        where: { id: oauthClientId },
        data: {
          grants: [],
          allowedScopes: appBlockOauthCeiling(derivedOauthCeiling, existing.allowedScopes),
        },
      });
    }

    // (2) Create Forgejo repo seeded from the starter + push webhook.
    // createRepoFromTemplate is idempotent (returns existing on 409);
    // ensurePushWebhook lists + replaces existing hooks so the second
    // call doesn't stack.
    const repo = await createRepoFromTemplate({
      slug: request.slug,
      description: oauthClientName,
      template: 'starter',
    });
    repoUrl = repo.html_url;
    await ensurePushWebhook({
      slug: request.slug,
      callbackUrl: gitPushWebhookUrl(),
      secret: env.FORGEJO_WEBHOOK_SECRET,
    });

    // (3) Insert app_blocks row so the downstream git-push handler finds
    // it. status='approved' + repoUrl populated; currentVersionSha gets
    // filled in by the webhook after the Forgejo commit.
    //
    // Retry-safe via the (appId, blockId) unique constraint: a second
    // approve hits P2002 here and falls through to findFirst.
    appBlockId = `apb_${newUlid()}`;
    try {
      await dbWrite.appBlock.create({
        data: {
          id: appBlockId,
          appId: oauthClientId,
          blockId: request.slug,
          version: request.version,
          manifest: manifest as object,
          status: 'approved',
          contentRating: manifestContentRating,
          renderMode: manifestRenderMode,
          trustTier: resolvedTrustTier,
          approvedScopes: manifestScopes,
          repoUrl,
        },
      });
    } catch (err) {
      const code = (err as { code?: unknown })?.code;
      if (code !== 'P2002') throw err;
      const existing = await dbRead.appBlock.findFirst({
        where: { appId: oauthClientId, blockId: request.slug },
        select: { id: true },
      });
      if (!existing) throw err;
      appBlockId = existing.id;
      // Refresh the manifest + version on the existing row so retries
      // converge to the new state (the failed earlier attempt may have
      // had different content).
      await dbWrite.appBlock.update({
        where: { id: appBlockId },
        data: {
          version: request.version,
          manifest: manifest as object,
          status: 'approved',
          contentRating: manifestContentRating,
          renderMode: manifestRenderMode,
          trustTier: resolvedTrustTier,
          approvedScopes: manifestScopes,
          repoUrl,
        },
      });
    }
  } else {
    appBlockId = existingAppBlock.id;
    repoUrl = existingAppBlock.repoUrl ?? '';
    // What the app runs under now, put back if the final hold check finds a late hold.
    // primary: the rollback snapshot must match the row this approve is about to overwrite.
    const prior = await dbWrite.appBlock.findUnique({
      where: { id: appBlockId },
      select: {
        manifest: true,
        version: true,
        approvedScopes: true,
        contentRating: true,
        renderMode: true,
        trustTier: true,
      },
    });
    // primary: the scope ceiling restored on a late hold must be the one this approve raises.
    const client = await dbWrite.oauthClient.findUnique({
      where: { id: existingAppBlock.appId },
      select: { allowedScopes: true },
    });
    // A late hold must be able to put the ceiling back, so refuse before any write if it can't be
    // read. (A missing block row fails the update below the same way.)
    if (!client) {
      throw new Error(
        `approve refused: could not read the OAuth client of ${request.slug} to restore on a late hold`
      );
    }
    if (prior) {
      priorVersion = {
        block: { ...prior, manifest: prior.manifest as Prisma.InputJsonValue },
        oauthClientId: existingAppBlock.appId,
        allowedScopes: client.allowedScopes,
      };
    }
    // Subsequent version: refresh manifest + version + approvedScopes
    // on the existing row. currentVersionSha is stamped in step (6) below,
    // right after the Forgejo commit returns the approved sha.
    // Throws (P2025) for a row that became a remix app since the guard above.
    await dbWrite.appBlock.update({
      where: { id: appBlockId, status: { notIn: REMIX_STATUSES } },
      data: {
        manifest: manifest as object,
        version: request.version,
        approvedScopes: manifestScopes,
        contentRating: manifestContentRating,
        renderMode: manifestRenderMode,
        trustTier: resolvedTrustTier,
      },
    });
    // A1 fix — keep the OauthClient ceiling in sync with the newly-approved
    // manifest. Re-cap to the derived bitmask (plus any operator-granted bit the
    // client already holds, via appBlockOauthCeiling) so the ceiling does not
    // exceed what this version's manifest declares, and force grants:[] so an
    // older row created before this fix (Full + interactive grants) is
    // self-healed on its next approve. This is byte-for-byte scoped to the
    // app-block client (existingAppBlock.appId is the `appblk-<slug>` id).
    await dbWrite.oauthClient.update({
      where: { id: existingAppBlock.appId },
      data: {
        grants: [],
        allowedScopes: appBlockOauthCeiling(derivedOauthCeiling, client.allowedScopes),
      },
    });
  }

  // (3a) Category-on-approve (W13 follow-up to (3b)) — populate AppBlock.category
  // from the validated manifest `category` so it flows to the auto-created store
  // listing below WITHOUT any change to (3b)/`mapAppBlockToListing` (they already
  // read AppBlock.category). NO-CLOBBER + read-your-writes, done as ONE atomic
  // write across every path (first-version create, P2002-retry, subsequent
  // version): a targeted `updateMany` gated on `category: null` sets it ONLY when
  // no category is present yet. This is immune to replica lag (the gate is
  // evaluated at the PRIMARY, unlike the `dbRead` row read above) and guarantees
  // a moderator's curated category (set via `setMarketplaceMeta`) is never
  // overridden by a re-approve. Skipped entirely when the manifest declares no
  // category (the row keeps whatever it had — null for a fresh app). Runs BEFORE
  // the (3b) block's `dbWrite.appBlock.findUnique` re-read (same PRIMARY), so the
  // listing-create reads the just-written category (read-your-writes). A first-
  // version approve whose manifest declares a category therefore mints a listing
  // already categorised; a manifest with no category leaves it null (mod-curated
  // later). The "category added in a LATER version" case (the listing already
  // exists) is now HANDLED — the (3b-sync) re-sync below propagates this column
  // onto the existing listing on a subsequent-version approve. This null-gate is
  // also what makes sourcing the re-sync's `category` from HERE safe: a curated
  // value is never overwritten above, so propagating it can't undo curation.
  if (manifestCategory !== null) {
    try {
      await dbWrite.appBlock.updateMany({
        where: { id: appBlockId, category: null },
        data: { category: manifestCategory },
      });
    } catch (err) {
      // Same posture as the (3b) listing-create below (and #3085): the category
      // FEEDS the convenience store listing, so it must NEVER gate the
      // approve/deploy. On ANY error (transient DB blip, etc.) log-and-CONTINUE
      // — the app still deploys, the category is simply absent this pass and is
      // recoverable on a re-approve (the null-gate re-applies idempotently) or
      // via mod curation. If we rethrew, a deterministically-failing write here
      // could wedge the app's deploy forever over a mere categorisation miss.
      // eslint-disable-next-line no-console
      console.warn(
        `[approveRequest] category-from-manifest set failed (slug=${request.slug}, appBlockId=${appBlockId}); ` +
          `approve/deploy CONTINUES — AppBlock.category is unset this pass, recoverable on re-approve or via mod curation: ${
            err instanceof Error ? err.message : String(err)
          }`
      );
    }
  }

  // (3b) App Store listing (W13) — auto-create the onsite `AppListing` for this
  // app so an approved+deployed onsite app shows on the `/apps` store grid
  // WITHOUT a manual `backfillAppListings` run. This closes the W13-LOCKED
  // "1:1 slug=blockId auto-create-on-approve" decision that was never wired.
  //
  // TRANSACTION BOUNDARY: approveRequest is NOT a DB transaction — it interleaves
  // durable DB writes with Forgejo/MinIO/Tekton I/O and is made correct by
  // deterministic ids + P2002-fallback so a partial-failure re-approve converges
  // (the OauthClient + AppBlock creates above use exactly this pattern). We slot
  // the listing create into that same model: run it right after the AppBlock row
  // exists, using the same client, WHILE THE PUBLISH_REQUEST IS STILL 'pending'
  // (it is finalised 'approved' only in step 6, after the commit succeeds). So a
  // failure in ANY later step (bundle fetch / commit / build) leaves the request
  // pending → the mod re-approves → this block idempotently SKIPS the existing
  // listing and the flow converges. The listing is never permanently orphaned.
  //
  // IDEMPOTENT on `appBlockId` (the 1:1 unique): first-version approve CREATES it;
  // a subsequent-version approve finds it present and RE-SYNCS only the
  // MANIFEST-GOVERNED scalars (see (3b-sync) below). A concurrent create (a racing
  // approve or the backfill) is absorbed by the P2002 catch.
  //
  // ONSITE ONLY: approveRequest only ever produces hosted (external_url IS NULL)
  // AppBlocks, so `mapAppBlockToListing` yields kind='onsite'. The offsite
  // external-submission flow (`offsite-listing.service`) owns its own listing
  // writes — this path never touches it and never double-creates.
  //
  // We read the freshly-approved AppBlock's OWN columns from the PRIMARY
  // (read-your-writes — it was just created/updated via dbWrite above) and map it
  // through the SAME `mapAppBlockToListing` the backfill uses, over the exact same
  // projection the backfill selects. That way the two paths cannot drift AND any
  // mod curation already on the row (category/featured/featuredOrder) + the real
  // OauthClient owner are mirrored faithfully — important for the transition case
  // where an app approved BEFORE this feature (possibly already curated) has its
  // first listing minted now on a subsequent-version approve.
  const { mapAppBlockToListing, buildListingScalarSync, buildListingIssueTrackerSync } =
    await import('./app-listing-mapper');
  const { readPublishedSourceLink } = await import('./platform-source-link');
  // Is the manual-apply `app_listings.source_repo_url` column there yet? Probed ONCE
  // and threaded into all three write branches below. 🔴 It is deliberately probed
  // rather than assumed: naming a missing column in any of these payloads throws, and
  // this whole block is log-and-continue — so the failure would present as store
  // listings silently not being minted for newly approved apps, with only a warn line
  // to say so. `false` merely omits the new field. See app-listing-source-repo.service.
  try {
    // INSIDE the try on purpose: it is a database round trip, and a transient failure
    // on it must land in this block's log-and-continue rather than abort the approve.
    const { isSourceRepoColumnAvailable } = await import('./app-listing-source-repo.service');
    const sourceRepoAvailable = await isSourceRepoColumnAvailable(dbWrite);
    // The manual-apply `issue_tracker_url` column (manifest `bugs`), probed the same way. It is a
    // no-type column, so it is never part of the Prisma payloads below: each branch writes it by
    // raw SQL right after its own write, and only when this says the column exists.
    const {
      isIssueTrackerColumnAvailable,
      writeIssueTrackerBestEffort,
      writeListingIssueTrackerUrl,
      writeOnsiteListingIssueTrackerUrlByAppBlock,
    } = await import('./app-listing-issue-tracker.service');
    const issueTrackerAvailable = await isIssueTrackerColumnAvailable(dbWrite);
    // Before any listing write below. A throw is caught by this block's catch (the approve goes
    // on) and leaves no snapshot, so a late hold drafts the listing rather than restoring it.
    const { snapshotOnsiteListing } = await import('./publish-request-finalise.service');
    priorListing = await snapshotOnsiteListing(dbWrite, request.slug, {
      sourceRepoAvailable,
      issueTrackerAvailable,
    });
    // (3b-transition) W13 draft-at-submit — an app SUBMITTED after this feature
    // shipped has a pre-approval on-site DRAFT AppListing (kind='onsite',
    // appBlockId=NULL, status='draft', slug=request.slug) minted at submit, carrying
    // any listing media the author set while pending. TRANSITION that draft in place
    // → approved (PRESERVING its icon/cover/screenshots) rather than minting a fresh
    // media-less listing via the mapper. Resolved BY SLUG on the PRIMARY (the
    // `AppBlockPublishRequest` has no appListingId FK; the primary read is
    // read-your-writes-safe + consistent with the (3b-reset) resolve below). If NO
    // draft exists — a request pending BEFORE this shipped (new-submits-only compat,
    // no backfill) or a subsequent-version approve keyed by appBlockId — this no-ops
    // and the UNCHANGED create-or-sync-by-appBlockId path below runs.
    //
    // 🔴 OWNER-SCOPED (`userId: request.submittedByUserId`) — defense-in-depth mirroring
    // the submit-side reuse gate. The transition carries the draft's `userId` forward
    // untouched, so transitioning a draft owned by ANOTHER user would hand them
    // ownership of THIS submitter's approved listing (the listing-media procs gate on
    // `AppListing.userId`). A foreign same-slug draft does NOT match here and falls
    // through to the legacy create path below.
    let handledByDraftTransition = false;
    // Shared with the moderator's pre-approve warning (`listingFactsForRequests`).
    const draftListing = await dbWrite.appListing.findFirst({
      where: draftTransitionWhere({
        slug: request.slug,
        submittedByUserId: request.submittedByUserId,
      }),
      select: { id: true, iconId: true, coverId: true },
    });
    if (draftListing) {
      // A draft existed → this app's listing is handled here; NEVER fall through to
      // the create branch (that would mint a second, media-less listing).
      handledByDraftTransition = true;
      // Scan-clean go-live gate (same invariant + shared helper as the (3b-reset)
      // restore below and the off-site approve flip): the draft was directly
      // asset-editable while pending, so before making it PUBLICLY visible re-assert
      // its media is `Scanned` (never `Pending`/`Blocked`). A throw here is caught by
      // THIS try (log-and-continue) → the draft stays `draft` (re-review), the app
      // still deploys, and a re-approve after the scan lands transitions it. No-op for
      // scan-clean media. Upholds: no approved listing may reference unscanned/Blocked
      // media.
      const { assertListingAssetsScanCleanInTx, resolveListingRatingFloorInTx } = await import(
        '~/server/services/blocks/app-listing-assets.service'
      );
      await assertListingAssetsScanCleanInTx(dbWrite, draftListing.id);
      const abForTransition = await dbWrite.appBlock.findUnique({
        where: { id: appBlockId },
        select: { blockId: true, manifest: true, category: true, contentRating: true },
      });
      if (abForTransition) {
        // 🔴 RATING FLOOR (go-live). The AppBlock's `contentRating` is MANIFEST-declared
        // (author-controlled), but the author attached the icon/cover/screenshots
        // DIRECTLY to this draft while pending, and the attach path never compares an
        // image's `nsfwLevel` against the listing rating (it rejects only
        // `Blocked`/`NotFound`). Stamping the declared rating verbatim would therefore
        // let mature-but-Scanned media go live on a `g`-rated card and pass
        // `listingMatureFilter(redCapable=false)` to SFW-only users. Raise the declared
        // rating to the media-derived one when the media is more mature (RAISE-ONLY — a
        // deliberately higher declaration is never lowered). Same floor the off-site
        // approve applies via `resolveApprovalContentRating`; upholds the
        // "draft/pending listings are rated at approve" invariant.
        const { applyListingMediaSplitDecision } = await import('./listing-media-split.service');
        const flooredRating = await resolveListingRatingFloorInTx(
          dbWrite,
          draftListing.id,
          abForTransition.contentRating,
          await applyListingMediaSplitDecision(dbWrite, {
            appListingId: draftListing.id,
            face: draftListing,
            decision: params.mediaSplit,
            actorUserId: params.reviewerUserId,
          })
        );
        const transitioned = await dbWrite.appListing.updateMany({
          // Status-guarded (draft): a re-approve after a mid-flight failure finds the
          // row already `approved` (0-count, benign) → converges without a duplicate.
          // 🔴 MEDIA-guarded too: the publish floor was checked up front (`publishTarget`),
          // but the owner can still edit this draft until this write. Requiring both
          // columns HERE makes the write itself refuse to publish an art-less listing;
          // a 0-count is then told apart below.
          where: {
            id: draftListing.id,
            status: 'draft',
            iconId: { not: null },
            coverId: { not: null },
          },
          data: {
            // Link the now-existing AppBlock (was NULL) — first writer satisfies @unique.
            appBlockId,
            status: 'approved',
            // The runtime AppBlock rating (single source of truth — same as the mapper's
            // create path), FLOORED at the rating derived from the media the author
            // attached while pending (raise-only; see the comment above).
            contentRating: flooredRating,
            // Manifest-governed scalars ONLY. iconId/coverId/screenshots, featured,
            // slug are NOT touched, so the author's pending media carries forward.
            ...buildListingScalarSync({
              manifest: abForTransition.manifest,
              blockId: abForTransition.blockId,
              category: abForTransition.category,
              sourceRepoAvailable,
              ...(sourceRepoAvailable
                ? {
                    publishedSource: await readPublishedSourceLink(
                      draftListing.id,
                      abForTransition.blockId,
                      dbWrite
                    ),
                  }
                : {}),
            }),
          },
        });
        if (transitioned.count > 0) {
          const tracker = buildListingIssueTrackerSync({
            manifest: abForTransition.manifest,
            issueTrackerAvailable,
          });
          if (tracker.write) {
            await writeIssueTrackerBestEffort(`approve draft ${request.slug}`, () =>
              writeListingIssueTrackerUrl(dbWrite, draftListing.id, tracker.value)
            );
          }
          await recordListingRatingChangeAfterCommit({
            appListingId: draftListing.id,
            slug: request.slug,
            before: abForTransition.contentRating,
            after: flooredRating,
            actorUserId: params.reviewerUserId,
          });
        } else {
          // Did the media guard refuse it (art removed after the up-front check), or was
          // the row already approved / cleaned (the benign re-approve case)?
          const after = await dbWrite.appListing.findFirst({
            where: { id: draftListing.id, status: 'draft' },
            select: { iconId: true, coverId: true },
          });
          const floorAfter = after ? checkListingMeetsFloor(after) : null;
          if (floorAfter && !floorAfter.ok) {
            // Same outcome as the up-front floor refusal: the approve fails with the same
            // message, escaping this log-and-continue block (see the catch). Nothing has
            // been committed or built yet and the request is still `pending`, so the
            // moderator re-approves once the art is back; the block writes above are
            // idempotent and converge, as for any mid-flight failure.
            throw new ListingFloorRefusal(listingFloorApproveRefusal(floorAfter.missing));
          }
          // eslint-disable-next-line no-console
          console.warn(
            `[approveRequest] draft→approved transition matched 0 rows (slug=${request.slug}, appBlockId=${appBlockId}); ` +
              `the draft may have been concurrently cleaned/approved — re-approve or backfill converges`
          );
        }
      } else {
        // Anomalous (the just-approved AppBlock read null) — leave the draft as-is
        // (recoverable via re-approve / backfill) rather than mint a duplicate.
        // eslint-disable-next-line no-console
        console.warn(
          `[approveRequest] draft→approved transition skipped: AppBlock ${appBlockId} not readable ` +
            `(slug=${request.slug}); the draft stays 'draft' until a re-approve/backfill`
        );
      }
    }

    const existingListing = handledByDraftTransition
      ? null
      : await dbRead.appListing.findUnique({
          where: { appBlockId },
          select: { id: true, kind: true },
        });
    if (handledByDraftTransition) {
      // Already transitioned the pre-approval draft above — nothing more to do.
    } else if (!existingListing) {
      const ab = await dbWrite.appBlock.findUnique({
        where: { id: appBlockId },
        select: {
          id: true,
          blockId: true,
          manifest: true,
          contentRating: true,
          category: true,
          featured: true,
          featuredOrder: true,
          externalUrl: true,
          app: { select: { userId: true } },
        },
      });
      // A resolvable owner is required for the listing's userId FK. Every approved
      // AppBlock has an OauthClient owner, so a miss here is anomalous — skip
      // (don't throw into the already-side-effecting approve flow); the backfill
      // remains the recovery path for such an anomaly.
      if (ab && ab.app && typeof ab.app.userId === 'number') {
        const created = await dbWrite.appListing.create({
          data: mapAppBlockToListing(ab as SourceAppBlock, { sourceRepoAvailable }),
          select: { id: true },
        });
        const tracker = buildListingIssueTrackerSync({
          manifest: ab.manifest,
          issueTrackerAvailable,
        });
        if (tracker.write && tracker.value !== null && created?.id) {
          await writeIssueTrackerBestEffort(`approve create ${request.slug}`, () =>
            writeListingIssueTrackerUrl(dbWrite, created.id, tracker.value)
          );
        }
      }
    } else {
      // (3b-sync) MANIFEST-GOVERNED COPY RE-SYNC (subsequent-version approve).
      //
      // WHY: an onsite listing's name / tagline / description / category have NO
      // author surface other than the manifest ("ONSITE = ASSETS-ONLY" — the
      // `/apps/[appBlockId]/edit` Listing tab is media-only, and
      // `applyApprovedRevision`'s onsite branch deliberately copies ONLY assets).
      // Before this, those scalars were snapshotted ONCE at the FIRST approve and
      // never refreshed, so a dev who added/edited a description (or the newly
      // manifest-governed tagline) in a later version kept seeing "Missing
      // description" forever and the store kept serving the v1 copy.
      //
      // WHEN: only on a MODERATOR APPROVE — never on a manifest save. A save
      // parks a pending review; the mod is the gate, so store-visible copy never
      // changes without re-review.
      //
      // WHAT WE DO NOT TOUCH (curated / mod-owned): assets (icon / cover /
      // screenshots), `featured` / `featuredOrder`, `status`, `slug`, `externalUrl`.
      // `contentRating` IS written, by `resolveVersionListingRating` (see 🔴 RATING SYNC
      // below).
      //
      // `category` comes from `AppBlock.category` — NOT the manifest — because
      // step (3a) writes the manifest category onto that column ONLY when it is
      // still null, so a moderator's curated category (via `setMarketplaceMeta`)
      // survives. Reading the manifest here would silently undo mod curation on
      // every version bump. When the column is null we still write null (the
      // "Missing category" advisory stands, and a mod can curate later).
      //
      // Keyed on `appBlockId`, which is `@unique` and NULL on shadow revision
      // rows — so a live media revision in flight cannot be hit by this write.
      //
      // 🔴 The `kind: 'onsite'` scope is LOAD-BEARING, not decorative: an
      // OFF-SITE listing's name/tagline/description are AUTHOR-supplied through
      // the submit wizard, NOT manifest-governed, so syncing manifest copy onto
      // one would clobber the author's edits. approveRequest only ever produces
      // hosted blocks, so a non-onsite row here is anomalous — but a filter that
      // can silently disable the whole feature must never fail QUIETLY, so we
      // log the skip and the zero-row outcome rather than no-op into the void.
      if (existingListing.kind !== 'onsite') {
        // eslint-disable-next-line no-console
        console.warn(
          `[approveRequest] skipping listing copy re-sync (slug=${request.slug}, appBlockId=${appBlockId}): ` +
            `the backing listing is kind='${existingListing.kind}', whose copy is author-supplied, not manifest-governed`
        );
      } else {
        const ab = await dbWrite.appBlock.findUnique({
          where: { id: appBlockId },
          select: { blockId: true, manifest: true, category: true, contentRating: true },
        });
        if (ab) {
          // 🔴 RATING SYNC (`resolveVersionListingRating`): the approved manifest's declared
          // rating (`AppBlock.contentRating`, written from it above), raised to the store
          // media's rating when that is more mature, so it LOWERS as well as raises (an app
          // that drops `x` → `pg13` is re-rated `pg13`). The approve bar shows the moderator
          // the change first (`previewVersionListingRating`). A rating above what every
          // earlier approved version's declaration gives is a moderator's raise and is kept;
          // the last one is `priorVersion`, read before the update above.
          //
          // A missing row leaves the column out of the write.
          // primary: the rating written below must be computed from the row as it is now.
          const ratingListing = await dbWrite.appListing.findFirst({
            where: { appBlockId, kind: 'onsite' },
            select: { id: true, contentRating: true },
          });
          let syncedRating: string | null = null;
          if (ratingListing) {
            const { resolveVersionListingRating } = await import(
              '~/server/services/blocks/app-listing-assets.service'
            );
            syncedRating = await resolveVersionListingRating(dbWrite, {
              appListingId: ratingListing.id,
              current: ratingListing.contentRating,
              earlierDeclared: [
                priorVersion?.block.contentRating ?? null,
                ...(await approvedVersionRatings(dbWrite, appBlockId)),
              ],
              nextDeclared: ab.contentRating,
            });
          }
          const synced = await dbWrite.appListing.updateMany({
            where: { appBlockId, kind: 'onsite' },
            data: {
              ...buildListingScalarSync({
                manifest: ab.manifest,
                blockId: ab.blockId,
                category: ab.category,
                sourceRepoAvailable,
                ...(sourceRepoAvailable
                  ? {
                      publishedSource: await readPublishedSourceLink(
                        existingListing.id,
                        ab.blockId,
                        dbWrite
                      ),
                    }
                  : {}),
              }),
              ...(ratingListing ? { contentRating: syncedRating } : {}),
            },
          });
          if (ratingListing && synced.count > 0 && syncedRating !== ratingListing.contentRating) {
            await recordListingRatingChangeAfterCommit({
              appListingId: ratingListing.id,
              slug: request.slug,
              before: ratingListing.contentRating,
              after: syncedRating,
              actorUserId: params.reviewerUserId,
            });
          }
          // Re-synced from the manifest on every approved version, like `repository`: removing
          // `bugs` clears the link.
          const tracker = buildListingIssueTrackerSync({
            manifest: ab.manifest,
            issueTrackerAvailable,
          });
          if (tracker.write) {
            await writeIssueTrackerBestEffort(`approve re-sync ${request.slug}`, () =>
              writeOnsiteListingIssueTrackerUrlByAppBlock(dbWrite, appBlockId, tracker.value)
            );
          }
          if (synced.count === 0) {
            // The replica said a listing exists but the PRIMARY matched no row —
            // replica lag, or the row changed kind between the two reads. Benign
            // (the next approve converges) but it must be VISIBLE: otherwise the
            // store silently keeps serving the previously-approved copy, which is
            // the exact symptom this re-sync exists to fix.
            // eslint-disable-next-line no-console
            console.warn(
              `[approveRequest] listing copy re-sync matched 0 rows (slug=${request.slug}, appBlockId=${appBlockId}); ` +
                `the store copy stays on the previously-approved version until the next approve`
            );
          }
        }
      }
    }
  } catch (err) {
    // The one deliberate exception: the publish floor, re-checked by the transition's
    // media guard. It refuses the approve exactly as the up-front check does.
    if (err instanceof ListingFloorRefusal) throw err;
    // The store listing is a CONVENIENCE — it must NEVER gate the approve/deploy.
    //   - P2002 = unique violation on appBlockId: a concurrent approve/backfill
    //     created the listing first. The invariant (one listing per app) still
    //     holds → silent no-op skip.
    //   - ANY OTHER error (e.g. the app owner deleted their account → user_id FK
    //     violation, an out-of-domain contentRating hitting the CHECK, a transient
    //     DB error): log-and-CONTINUE. If we rethrew, that failure would abort the
    //     whole approve BEFORE the commit/build — and because it re-fails
    //     deterministically, the app could NEVER be re-approved/deployed over a
    //     mere shelf-listing miss. Instead the approve proceeds, the app deploys,
    //     and the listing is simply absent until a `blocks.backfillAppListings`
    //     run mints it. Duck-type on the Prisma error `code` (matches this file's
    //     OauthClient/AppBlock P2002 handling).
    const code = (err as { code?: unknown })?.code;
    if (code !== 'P2002') {
      // eslint-disable-next-line no-console
      console.warn(
        `[approveRequest] onsite AppListing auto-create/copy-sync failed (slug=${request.slug}, appBlockId=${appBlockId}); ` +
          `approve/deploy CONTINUES — the app will not appear on /apps until a blocks.backfillAppListings run, ` +
          `or (for an existing listing) its store copy stays on the previously-approved version until the next approve: ${
            err instanceof Error ? err.message : String(err)
          }`
      );
    }
  }

  // (3b-reset) W13 ONSITE reset-to-pending re-approve — restore BOTH store visibility
  // AND the block runtime. `resetOnsiteListingToPending` (offsite-moderation.service)
  // bounces an approved onsite listing to `pending` AND suspends the backing block
  // (`app_blocks.status` approved → suspended — the real runtime stop), then re-queues
  // THIS request. Re-approving it must therefore undo BOTH halves:
  //   (a) flip the LISTING `pending → approved` so it re-appears on /apps, AND
  //   (b) un-suspend the BLOCK `suspended → approved` so `<slug>.civit.ai` / the run
  //       page serves again.
  // 🔴 (b) is NOT covered by the `appBlock.update` above: the subsequent-version branch
  // (isFirstVersion=false, the reset case — the block already exists) refreshes
  // manifest/version but NEVER sets `status`, so without this the block stays
  // `suspended` while the listing shows `approved` — store-visible but dead, and NOT
  // self-recoverable (`relistListing` guards `status:'removed'`, not `pending`).
  //
  // GATED on the listing having actually been `pending` (the reset case): the guarded
  // listing flip's `count` tells us. Only THEN do we un-suspend the block — so a
  // normal subsequent-version approve of an already-approved app (listing not pending →
  // count 0) does NOT touch the block, and a delisted-then-resubmitted app is never
  // auto-un-suspended here (its listing is `removed`, not `pending`, so count 0 too).
  // Both flips are status-guarded (never clobber a drifted/curated state) — the listing
  // flip touches `status` and the go-live rating floor (see the 🔴 note at the flip). The
  // floor here is raise-only, but it starts from the rating (3b-sync) above has just
  // written from the manifest, so the restored listing carries this version's declared
  // rating, raised by its media. Same log-and-continue
  // posture: the store listing +
  // block restore are a convenience and must NEVER gate the approve/deploy.
  try {
    // 🔴 Scan-clean go-live gate (same invariant + shared helper as the mod/owner
    // republish/relist paths): a reset onsite listing was directly asset-editable while
    // `pending`, so before restoring store visibility (pending → approved) re-read its
    // assets on the PRIMARY and refuse the restore if any is still scanning or was
    // `Blocked`. Throwing here is caught by THIS try (log-and-continue): the app code
    // still deploys — only the store-listing restore is skipped, so the listing stays
    // `pending` (re-review) instead of going live with unscanned/Blocked media. No-op
    // for scan-clean assets. `dbWrite` is passed where the helper expects a tx client
    // (approveRequest is deliberately non-transactional — see the :2326 comment; a
    // PrismaClient is structurally a TransactionClient for these reads).
    // 🔴 WHICH QUEUE OWNS THE REVIEW — a `pending` on-site listing is NO LONGER proof
    // that THIS block request is the review open on it, and restoring one whose review
    // lives in the other queue publishes never-reviewed store imagery.
    //
    // Until the owner-republish asset-review route existed, "at most one open review per
    // slug" was enforced for free by the partial unique index `one_pending_per_slug` on
    // `AppBlockPublishRequest`: an on-site re-review ALWAYS occupied it, so a `pending`
    // on-site listing implied a mod reset and a mod reset implied a pending block request.
    // That route re-queues on `AppListingPublishRequest` instead, leaving the index FREE —
    // so the owner can submit an ordinary new app VERSION alongside an open imagery review
    // and a moderator approving the VERSION (a bundle/code review whose modal renders
    // ZIP-extracted screenshots and nothing about listing imagery) would land here and flip
    // the listing `pending → approved`, publishing the swapped icon/cover/screenshots that
    // no one has looked at — the exact invariant this feature exists to hold — while
    // stranding the listing request (`approveExternalRequest`'s `{draft,pending}` listing
    // guard would then match 0 rows, and the open-review pre-check would block every future
    // republish).
    //
    // So ASK WHICH QUEUE OWNS IT rather than inferring it from a status. This is the same
    // discriminator `closeOnsiteResetListingOnWithdraw` applies on the withdraw leg, and it
    // is a DISCRIMINATOR, NOT A RELAXATION: the mod-reset case has no listing request and
    // still restores, and nothing here decides whether an owner may self-restore.
    //
    // 🔴 SPELLED ONCE, AS A RELATION FILTER ON BOTH STATEMENTS, so the pre-read and the
    // write cannot disagree — a separate probe would leave a TOCTOU window (the republish
    // tx committing between the two statements) that is precisely the hole being closed.
    // Scoped through the relation (= `appListingId`), NOT by slug: a pending SHADOW media
    // revision denormalizes the parent slug but targets a different row and is a
    // legitimate concurrent review that must not block a reset restore.
    // Shared with the moderator's pre-approve warning (`listingFactsForRequests`).
    const resetListingWhere = resetRestoreWhere(appBlockId);
    const resetListing = await dbWrite.appListing.findFirst({
      where: resetListingWhere,
      select: { id: true, contentRating: true, iconId: true, coverId: true },
    });
    // 🔴 RATING FLOOR (go-live) — this restore is a PUBLISH, and it had no floor.
    //
    // The sibling (3b-transition) branch above floors a draft→approved transition at the
    // media-derived rating for a reason that applies here VERBATIM: while the listing sat
    // `pending` it was DIRECTLY asset-editable by its owner (`assertOwnerAssetEditable`
    // refuses only an `approved` non-shadow row, and `pending` is in
    // `AUTHORABLE_LISTING_STATUSES`, so the Media tab is offered normally), and the attach
    // path rejects only `Blocked`/`NotFound` — it never compares an image's `nsfwLevel`
    // against the listing rating. `reDeriveContentRatingForModLiveEdit` does not cover it
    // either: it no-ops for a non-moderator AND for any status other than `approved`.
    //
    // So without this line, `reset-to-pending → owner swaps in a Scanned-but-mature cover →
    // mod re-approves` restored the listing to `approved` carrying its OLD rating, and a
    // mature store card passed `listingMatureFilter(redCapable=false)` to SFW-only users.
    // Raise-only, so a deliberately higher rating is never lowered — same helper, same
    // discipline as (3b-transition) and the owner-republish path.
    let flooredRating: string | null = null;
    if (resetListing) {
      const { assertListingAssetsScanCleanInTx, resolveListingRatingFloorInTx } = await import(
        '~/server/services/blocks/app-listing-assets.service'
      );
      await assertListingAssetsScanCleanInTx(dbWrite, resetListing.id);
      const { applyListingMediaSplitDecision } = await import('./listing-media-split.service');
      flooredRating = await resolveListingRatingFloorInTx(
        dbWrite,
        resetListing.id,
        resetListing.contentRating,
        await applyListingMediaSplitDecision(dbWrite, {
          appListingId: resetListing.id,
          face: resetListing,
          decision: params.mediaSplit,
          actorUserId: params.reviewerUserId,
        })
      );
    }
    const restored = await dbWrite.appListing.updateMany({
      // Same `resetListingWhere` as the pre-read — including the which-queue-owns-it
      // relation filter, which is what makes the discriminator atomic rather than a
      // check-then-act.
      where: resetListingWhere,
      data: {
        status: 'approved',
        // Only written when the pre-read found the listing — otherwise this `updateMany`
        // matches nothing anyway and naming the column would stamp a `null` rating on a
        // row that raced into `pending` between the two statements.
        ...(resetListing ? { contentRating: flooredRating } : {}),
      },
    });
    if (restored.count > 0) {
      // Reset re-approve confirmed → un-suspend the backing block so it serves again.
      // Guarded to `suspended` (idempotent + drift-safe: an already-approved block is
      // a 0-row no-op).
      await dbWrite.appBlock.updateMany({
        where: { id: appBlockId, status: 'suspended' },
        data: { status: 'approved' },
      });
      if (resetListing) {
        await recordListingRatingChangeAfterCommit({
          appListingId: resetListing.id,
          slug: request.slug,
          before: resetListing.contentRating,
          after: flooredRating,
          actorUserId: params.reviewerUserId,
        });
      }
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[approveRequest] onsite reset-to-pending restore failed (slug=${request.slug}, appBlockId=${appBlockId}); ` +
        `approve/deploy CONTINUES — a reset app may stay hidden/suspended until relisted: ${
          err instanceof Error ? err.message : String(err)
        }`
    );
  }

  // (3c) Per-app storage provisioning (W4) — create the app's appsDb schema +
  // tables (kv / quota / shared_kv / votes / counters / shared_kv_reports + the
  // quota triggers + per-app role) at approve, so a storage-declaring app has its
  // datastore the moment it deploys — WITHOUT a manual
  // `/api/admin/apps-storage-backfill` run. Closes the same "approve silently
  // didn't do X" gap as (3a)/(3b): before this, an approved+deployed app that
  // declared `apps:storage:*` had NO schema until someone hand-ran the backfill,
  // so its FIRST storage call 500'd with `relation "app_<slug>.shared_kv" does not
  // exist` (this bit the live `app-requests` app).
  //
  // GATED ON STORAGE SCOPE (design decision): we provision ONLY when the approved
  // manifest declares any `apps:storage:*` scope (per-user read/write OR shared
  // read/write). A gen-only app (e.g. one declaring just `ai:write:budgeted`)
  // never touches the datastore, so minting an empty 6-table schema + role for it
  // is pure litter. An app that ADDS storage in a LATER version is provisioned on
  // THAT version's approve — a scope change requires a new approved version, and
  // the DDL is idempotent, so there is no "added storage but never provisioned"
  // hole. (The admin backfill still provisions ALL approved apps unconditionally;
  // this go-forward path is deliberately narrower.) The scope snapshot used here
  // is the SAME `manifestScopes` written to `AppBlock.approvedScopes` above, so
  // the provision decision matches what the token-mint path will actually grant.
  //
  // IDEMPOTENT: `AppStorageProvisioner.provision` is `CREATE ... IF NOT EXISTS` /
  // DO-block / ON CONFLICT throughout, so first-version and every subsequent-
  // version approve (a re-approve just re-runs the DDL) are equally safe.
  //
  // LOG-AND-CONTINUE (same posture as (3a)/(3b) + #3085/#3089/#3090): storage
  // provisioning must NEVER block an app's approve/deploy. On ANY error we emit a
  // structured warning and CONTINUE — the app still deploys and the schema is
  // recoverable via `/api/admin/apps-storage-backfill`. If we rethrew, a
  // deterministically-failing appsDb (e.g. cnpg-cluster-apps briefly down) would
  // wedge the app's deploy forever over a datastore miss.
  const declaresStorageScope = manifestScopes.some((s) => s.startsWith('apps:storage:'));
  if (declaresStorageScope) {
    // Same slug derivation the backfill uses: sanitizeAppSlug(blockId). request.slug
    // is the manifest blockId (== AppBlock.blockId), already SLUG_REGEX-validated at
    // submit; sanitizeAppSlug folds it to the appsDb schema slug (hyphens → `_`).
    const storageSlug = sanitizeAppSlug(request.slug);
    if (!storageSlug) {
      // Anomalous — a submit-validated blockId should always normalize. Skip +
      // warn rather than throw into the already-side-effecting approve flow.
      // eslint-disable-next-line no-console
      console.warn(
        `[approveRequest] storage provisioning skipped (slug=${request.slug}, appBlockId=${appBlockId}); ` +
          `blockId does not normalize to a valid appsDb slug — recoverable via /api/admin/apps-storage-backfill`
      );
    } else {
      try {
        const { AppStorageProvisioner } = await import(
          '~/server/services/apps/storage-provision.service'
        );
        await AppStorageProvisioner.provision({ appBlockId, slug: storageSlug });
      } catch (err) {
        // eslint-disable-next-line no-console
        console.warn(
          `[approveRequest] storage provisioning failed (slug=${request.slug}, appBlockId=${appBlockId}, storageSlug=${storageSlug}); ` +
            `approve/deploy CONTINUES — the app's datastore schema is absent this pass, recoverable via /api/admin/apps-storage-backfill: ${
              err instanceof Error ? err.message : String(err)
            }`
        );
      }
    }
  }

  // (4) Obtain the bundle bytes. Two origins:
  //   - ZIP path (submitVersion): the dev uploaded a ZIP → we have a real
  //     bundleKey → GET it from MinIO (single GET; per-file extract in-memory).
  //   - PUSH path (git-push webhook): a direct push to civitai-apps/<slug> was
  //     parked as a `pending` review request with EMPTY bundle pointers
  //     (bundleKey='') and the pushed forgejoCommitSha — the ZIP was never
  //     uploaded, so the Forgejo repo at that sha IS the artifact. Reconstruct
  //     the bundle from the repo at the exact reviewed sha so everything
  //     downstream (extract / platform-owned filter / manifest rewrite /
  //     screenshots / commit / sha stamp / build trigger) is byte-identical to
  //     the ZIP path. (See git-push.ts recordPendingFromPush.)
  // Platform-owned build files (Dockerfile/nginx.conf) are dropped from the
  // commit — the pipeline injects its own recipe + ignores tenant copies, so
  // committing them to the build-source repo is inert + misleading (audit
  // A8/BUILD-1 Phase 2).
  const bundleBuffer = await readRequestBundle(request);
  const files = (await extractBundleFilesFromBuffer(bundleBuffer)).filter(
    (f) => !isPlatformOwnedPath(f.path)
  );

  // Commit the developer's ORIGINAL block.manifest.json with ONLY the
  // platform-owned iframe.src corrected — preserving their field order and NOT
  // injecting server-resolved fields (e.g. trustTier) into the tenant-visible
  // build repo. This keeps civitai-apps/<slug>'s manifest faithful to the upload
  // while its iframe.src agrees with app_blocks.manifest + what the host serves.
  // (The git-push webhook also stamps iframe.src in-memory, and it no-ops on this
  // approved sha BEFORE validating, so this rewrite is for repo fidelity, not
  // validation.) Falls back to the stored manifest only if the bundle's manifest
  // is somehow missing or unparseable (submit requires + parses it, so the
  // fallback is belt-and-suspenders).
  let committedManifestObj: Record<string, unknown> = manifest;
  const originalManifestFile = files.find((f) => f.path === MANIFEST_PATH);
  if (originalManifestFile) {
    try {
      committedManifestObj = JSON.parse(originalManifestFile.content.toString('utf8'));
    } catch {
      committedManifestObj = manifest;
    }
  }
  stampCanonicalIframeSrc(committedManifestObj, request.slug, env.APPS_DOMAIN);
  const canonicalManifestJson = Buffer.from(
    JSON.stringify(committedManifestObj, null, 2) + '\n',
    'utf8'
  );
  let stampedManifestIntoCommit = false;
  const filesForCommit = files.map((f) => {
    if (f.path !== MANIFEST_PATH) return f;
    stampedManifestIntoCommit = true;
    return { ...f, content: canonicalManifestJson };
  });
  if (!stampedManifestIntoCommit) {
    filesForCommit.push({ path: MANIFEST_PATH, content: canonicalManifestJson });
  }

  // (4b) F-E E5 — re-extract + validate the bundle's screenshots (same caps /
  // magic-byte / name gates as submit), then upload them to the bundle MinIO
  // under `screenshots/<appBlockId>/<index>.<ext>`. Persisted to the row in (6).
  // The submit path already rejected a bad bundle, so this re-validation should
  // pass; if a screenshot is somehow invalid here we fail the approve rather
  // than serve unvalidated publisher bytes. Empty bundle dir → [].
  const extractedScreenshots = await extractScreenshots(bundleBuffer);
  const storedScreenshots = await storeScreenshots(appBlockId, extractedScreenshots);

  // (5) Atomic single-commit replacement of the repo contents on
  // civitai-apps/<slug>. This commit fires the git-push webhook.
  // The subject is unchanged; trailers map the snapshot to the request and to the developer's
  // source (approve-provenance.ts). A push-originated request's pushed sha is `Pushed-Commit`,
  // never `Source-Commit`: the latter is only ever the client's own claim.
  //
  // An empty bundleKey is NOT enough to call `forgejoCommitSha` the developer's push: approve
  // overwrites a request's `forgejoCommitSha` with its own snapshot, and reset-to-pending clones
  // that approved row (bundleKey '' included) into a new pending request. A sha some approved
  // request already holds is the platform's own commit, so it is not a `Pushed-Commit`.
  let pushedCommit: string | null = null;
  if (!request.bundleKey && request.forgejoCommitSha) {
    const platformOwn = await dbRead.appBlockPublishRequest.findFirst({
      where: {
        slug: request.slug,
        status: 'approved',
        forgejoCommitSha: request.forgejoCommitSha,
        NOT: { id: request.id },
      },
      select: { id: true },
    });
    if (!platformOwn) pushedCommit = request.forgejoCommitSha;
  }
  const { buildApproveCommitMessage } = await import('./approve-provenance');
  const commitMessage = buildApproveCommitMessage({
    publishRequestId: request.id,
    slug: request.slug,
    version: request.version,
    sourceCommit: request.sourceCommit,
    sourceDirty: request.sourceDirty,
    sourceRepo: (manifest as { repository?: unknown }).repository,
    pushedCommit,
  });
  const { sha: forgejoCommitSha } = await commitFiles({
    slug: request.slug,
    files: filesForCommit,
    message: commitMessage,
    replaceAllFiles: true,
  });
  // The window the next request's pusher check reads starts here. This commit's webhook records it
  // too; this write keeps a lost delivery from reading as an unrecorded gap.
  {
    const { recordAppBlockPush } = await import('./app-block-push-ledger.service');
    await recordAppBlockPush({
      slug: request.slug,
      beforeSha: null,
      afterSha: forgejoCommitSha,
      pusherUserId: null,
    }).catch((err) =>
      // eslint-disable-next-line no-console
      console.warn(
        `[approveRequest] push ledger row for ${request.slug}@${forgejoCommitSha} not written: ${
          err instanceof Error ? err.message : String(err)
        }`
      )
    );
  }

  // (6) Stamp the approved sha onto the app_blocks row and finalise the
  // publish request. These two writes are the durable proof that THIS sha
  // went through moderator review — the git-push webhook keys its
  // no-trust-on-push gate off `current_version_sha` (and, as a race backstop,
  // an `approved` publish request with this `forgejoCommitSha`). The webhook for
  // THIS commit usually arrives before these writes; it recognises the commit
  // from the `Publish-Request` trailer above and the pushing account. Any push
  // whose sha is NOT this approved one is treated as unreviewed and parked in
  // the review queue instead of deploying.
  const { finaliseOnsiteApprove } = await import('./publish-request-finalise.service');
  const { lateHoldIds, revokedTokens } = await dbWrite.$transaction((tx) =>
    finaliseOnsiteApprove(tx, {
      holdDecision,
      reviewerUserId: params.reviewerUserId,
      approvalNotes: params.approvalNotes,
      agentReviewOverrideReason: claim.agentReviewOverrideReason,
      publishRequestId: request.id,
      appBlockId,
      forgejoCommitSha,
      screenshots: storedScreenshots as object,
      priorVersion,
      priorListing,
      firstPartyAutoship: params.firstPartyAutoship,
    })
  );
  // A held version must not build, deploy or be announced; a moderator clears the hold first.
  // The suspended block stops only the on-site runtime, so the live pointer comes down too.
  if (lateHoldIds.length) {
    // The store listing was put back in the same transaction; drop the cached catalog copy.
    try {
      const { bustAppListingCatalogCache } = await import(
        '~/server/services/blocks/app-listing.service'
      );
      await bustAppListingCatalogCache();
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[approveRequest] catalog cache bust failed after a late hold (id=${request.id}); ` +
          `the store self-corrects within CacheTTL.sm: ${
            err instanceof Error ? err.message : String(err)
          }`
      );
    }
    // Before the takedown wait: the orchestrator must stop honouring the revoked tokens at once.
    const { forgetRevokedAppTokens } = await import('./app-block-token-revoke.service');
    await forgetRevokedAppTokens(revokedTokens);
    // Awaited, not fire-and-forget: the moderator must hear if the previous version may still serve.
    const { takeDownLiveApp, LATE_HOLD_TAKEDOWN_WAIT_MS, unconfirmedTakedownNote } = await import(
      './live-unpublish.service'
    );
    const { liveNote } = await takeDownLiveApp(request.slug, {
      awaitMs: LATE_HOLD_TAKEDOWN_WAIT_MS,
    }).catch(() => ({
      liveNote: unconfirmedTakedownNote(request.slug, 'its live takedown could not be started'),
    }));
    return {
      publishRequestId: request.id,
      appBlockId,
      forgejoCommitSha,
      isFirstVersion,
      lateHoldIds,
      liveNote,
    };
  }

  // STAFF PLATFORM UPDATES — this version is going live now (a late hold returned above, leaving
  // it pending; the re-approve after the hold is cleared runs this): every unshipped update the
  // approved bytes contain is marked shipped by it, so no later submit is checked for it.
  // Re-checked here against these bytes; the submit-time answer is not reused. A staff on-behalf
  // request ships nothing: only an owner's build does. Never throws (a failure leaves the updates
  // unshipped). See `platform-update-bundle-check.ts`.
  {
    const { markShippedPlatformUpdates } = await import('./platform-update-bundle-check');
    await markShippedPlatformUpdates({
      appBlockId,
      publishRequestId: request.id,
      fileSummary: request.fileSummary,
      readFiles: (paths) => readBundleFiles(bundleBuffer, paths),
    });
  }

  // (6a) VERSION TAG — an annotated `v<version>` on the approved commit (or, when that tag
  // already names another commit, `approved-<request id>`; see decideVersionTag). Runs after the
  // approval markers are durable and before the build trigger. LOG-AND-CONTINUE: a tag is a
  // pointer for developers, and a Forgejo error here must never fail an approve whose code is
  // committed or keep its build from starting.
  try {
    const { ensureApprovalTag } = await import('./forgejo.service');
    const tagged = await ensureApprovalTag({
      slug: request.slug,
      version: request.version,
      publishRequestId: request.id,
      sha: forgejoCommitSha,
      message: commitMessage,
    });
    if (tagged.status === 'skipped' || tagged.fallbackFrom) {
      // eslint-disable-next-line no-console
      console.warn(
        `[approveRequest] version tag (slug=${request.slug}, id=${request.id}): ${JSON.stringify(
          tagged
        )}`
      );
    }
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[approveRequest] version tag not created (slug=${request.slug}, id=${request.id}); ` +
        `approve/deploy CONTINUES: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  // (6b) FORK PROVENANCE — if this request carries a parent (server-written onto the REQUEST at
  // creation; 🔴 never read from `manifest`), stamp it onto the block and link this app's store
  // listing to the parent's (`AppListing.forkOfListingId`). Runs after the listing writes in (3b),
  // so a first version's freshly minted listing is there to link.
  //
  // LOG-AND-CONTINUE, like (3b) and (3c): attribution must never fail an approve whose code is
  // already committed. A missed link converges on the next approve (every write is guarded on
  // "not yet set").
  try {
    const { applyForkProvenanceOnApprove } = await import('./app-fork.service');
    await applyForkProvenanceOnApprove(dbWrite, { publishRequestId: request.id, appBlockId });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[approveRequest] fork provenance not applied (slug=${request.slug}, appBlockId=${appBlockId}); ` +
        `approve/deploy CONTINUES — the listing shows no "Forked from" until the next approve: ${
          err instanceof Error ? err.message : String(err)
        }`
    );
  }

  // (6b') ARTIFACT DIGEST (flag `app-blocks-artifact-digest`): approve writes NOTHING. The
  // request's reviewed digest stops changing once it is no longer pending
  // (`recordReviewedArtifactDigest` writes pending rows only), so it is the non-binding
  // approved-digest shadow the live comparison reads. 🔴 `approved_artifact_digest` (write-once,
  // binding in a later phase) is left NULL until approve carries the digest the moderator saw.

  // (6c) APP STORAGE SCHEMA MIGRATIONS — the new manifest (and so every collection's new schema)
  // has been live on `app_blocks` since (3); run the plan computed above over the existing
  // production documents. Recorded synchronously, run in the background, resumed by the
  // `run-storage-migrations` job. LOG-AND-CONTINUE: never fails an approve whose code is
  // committed (`startStorageMigrationsOnApprove` never rejects).
  if (storageRuns.plans.size > 0 || storageRuns.reindex.size > 0) {
    try {
      const { startStorageMigrationsOnApprove } = await import(
        '~/server/services/apps/storage-migration-run.service'
      );
      await startStorageMigrationsOnApprove({
        publishRequestId: request.id,
        appBlockId,
        plans: storageRuns.plans,
        reindex: storageRuns.reindex,
      });
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[approveRequest] storage migrations not started (slug=${request.slug}, appBlockId=${appBlockId}); ` +
          `approve/deploy CONTINUES — stored documents keep their old shape: ${
            err instanceof Error ? err.message : String(err)
          }`
      );
    }
  }

  // Review document-store data of this request, started the moment the decision is durable:
  // the supersede below and the build trigger after it can each throw past every later teardown
  // (a build-trigger failure leaves the request approved). Never rejects. The requests this
  // approve supersedes are left to the sweep (`jobs/sweep-review-storage.ts`).
  void teardownReviewStorageForRequest(request.id);

  // (6b) Supersede any OTHER request still 'pending' for this slug so the queue
  // reflects that the slug is now approved. Scoped to NOT touch the row we just
  // approved. This does not stop the webhook from parking this approve's own
  // commit as a second request, because a row the webhook writes after this
  // update survives it. The webhook recognises that commit by its
  // `Publish-Request` trailer and pusher (git-push.ts ownApproveCommitRequest).
  await dbWrite.appBlockPublishRequest.updateMany({
    where: { slug: request.slug, status: 'pending', NOT: { id: request.id } },
    data: { status: 'withdrawn' },
  });

  // (7) Trigger the Tekton build directly from the moderator-approve path.
  // This is the ONLY thing that may ship code to a live block — the webhook
  // no longer triggers builds (no-trust-on-push). triggerBuild creates a
  // PipelineRun named after the sha, which Tekton dedups, so a webhook
  // re-delivery cannot double-build.
  const { triggerBuild } = await import('./apps-pipeline.service');
  const { setCommitStatus } = await import('./forgejo.service');
  const callbackUrl = buildCallbackUrl('build-callback');
  let buildRun: { name: string } | undefined;
  try {
    await setCommitStatus({
      slug: request.slug,
      sha: forgejoCommitSha,
      state: 'pending',
      context: 'civitai/build',
      description: 'Build queued',
    }).catch(() => undefined);
    buildRun = await triggerBuild({
      slug: request.slug,
      sha: forgejoCommitSha,
      appBlockId,
      callbackUrl,
    });
  } catch (err) {
    await setCommitStatus({
      slug: request.slug,
      sha: forgejoCommitSha,
      state: 'failure',
      context: 'civitai/build',
      description: `Trigger failed: ${String(err).slice(0, 80)}`,
    }).catch(() => undefined);
    throw new Error(
      `approved + committed, but the build trigger failed: ${(err as Error).message}. ` +
        `The new version will NOT deploy until the build is re-triggered (re-approve or re-push).`
    );
  }

  // Phase 2 — surface the build/deploy lifecycle to the developer on
  // /apps/my-submissions. triggerBuild succeeded above (the catch re-throws),
  // so the build is now queued: mark the request 'building'. build-callback
  // advances it deploying → live, or flips it to failed.
  await recordRunTriggered('build', request.id, request.slug, forgejoCommitSha, buildRun?.name);
  await markRequestDeployState(request.slug, forgejoCommitSha, 'building');

  // MOD REVIEW SANDBOX (#2831) — tear down any review env the mod spun up while
  // reviewing this request. Best-effort + non-blocking: the decision has already
  // landed (status='approved', build triggered), so a teardown failure must
  // never affect the approve outcome. Gated on `hadReviewPreview` (captured from
  // deploy_state BEFORE markRequestDeployState flipped it to production
  // 'building'), so the common no-preview approve does zero extra DB/k8s work.
  if (hadReviewPreview) {
    void teardownReviewForRequest(request.id, { reviewDetail: request.deployDetail });
  }
  // AGENTIC REVIEW (P1, audit #1) — tear down any review AGENT UNCONDITIONALLY
  // (an agent can run without a sandbox preview). Idempotent no-op otherwise.
  void teardownAgentReviewForRequest(request.id);

  // POST-COMMIT, best-effort — notify the submitting developer their block was
  // approved (and is now building/deploying). This runs AFTER the status flip to
  // 'approved' + the build trigger have both succeeded (a failed approve throws
  // above and never reaches here → no notification for a rolled-back approve). The
  // whole call is wrapped so a notification failure can NEVER fail or roll back the
  // approve — the decision is already durable. Keyed by the request id for
  // idempotency (a re-approve of the same request notifies once).
  await notifyReviewOutcome({
    outcome: 'approved',
    publishRequestId: params.publishRequestId,
    submittedByUserId: request.submittedByUserId,
    fileSummary: request.fileSummary,
    currentOwnerUserId,
    attribution: { kind: 'moderator', requestId: params.publishRequestId },
    details: {
      slug: request.slug,
      name: typeof manifest.name === 'string' ? manifest.name : null,
      version: request.version,
      approvalNote: params.approvalNotes?.trim() || null,
      hasPage: manifestDeclaresPage(manifest),
      mature: isMatureContentRating(
        typeof manifest.contentRating === 'string' ? manifest.contentRating : null
      ),
    },
  });

  // Catalog bust: an onsite approve mints/flips the AppListing to `approved`, i.e. it
  // puts the app INTO the store catalog.
  //
  // 🔴 LAZY IMPORT, DELIBERATELY. This module keeps `~/server/db/client` and `~/env/server`
  // out of its STATIC graph on purpose (see the import header, and its own
  // `await import('~/server/db/client')` at the top of this function) so the pure-helper
  // suites can load it without Prisma. `app-listing.service` imports both statically, so a
  // top-level import here would quietly undo that.
  //
  // 🔴 THE `try` WRAPS THE IMPORT, NOT JUST THE CALL. `.catch()` on the call covers a
  // rejected bust; it does nothing for a THROW out of `await import(...)` — a module-load
  // failure anywhere in `app-listing.service`'s static graph (it pulls in Prisma, env and
  // redis) would propagate out of `approveRequest` here, AFTER the DB writes, the build
  // trigger and the notification have all committed. That is precisely the outcome the
  // comment above forbids, arrived at from the import instead of from the call. Same
  // posture as the notification step at the top of this block.
  try {
    const { bustAppListingCatalogCache } = await import(
      '~/server/services/blocks/app-listing.service'
    );
    await bustAppListingCatalogCache();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[approveRequest] catalog cache bust failed (id=${params.publishRequestId}); ` +
        `approve stands, the store grid self-corrects within CacheTTL.sm: ${
          err instanceof Error ? err.message : String(err)
        }`
    );
  }

  return {
    publishRequestId: request.id,
    appBlockId,
    forgejoCommitSha,
    isFirstVersion,
  };
}

/**
 * The latest build attempt's signals for each of these request ids. Never throws: the
 * import is inside the `try`, and the read itself already degrades to an empty map.
 */
async function failedBuildSignals(
  requests: Array<{ id: string; deployUpdatedAt: Date | null }>
): Promise<Map<string, BuildAttemptSignals>> {
  try {
    const { latestBuildAttemptSignals } = await import('./build-attempts.service');
    return await latestBuildAttemptSignals(requests);
  } catch {
    return new Map();
  }
}

/**
 * Record the run a trigger just started, for the build callbacks' stale-run guard.
 *
 * Best-effort, like every write to the attempts table, AND the import is inside the `try`:
 * by the time this runs the build is already triggered, so nothing here may throw out of
 * the caller. A missing table or a failed import only leaves the
 * guard inactive for this run.
 */
async function recordRunTriggered(
  mode: 'build' | 'review',
  publishRequestId: string,
  slug: string,
  sha: string,
  runName: string | undefined
): Promise<void> {
  try {
    const { recordBuildTriggered } = await import('./build-attempts.service');
    await recordBuildTriggered({ mode, publishRequestId, slug, sha, runName });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[recordRunTriggered] skipped (id=${publishRequestId}): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

/** Build/deploy lifecycle states surfaced on /apps/my-submissions (Phase 2). */
export type DeployState = 'building' | 'deploying' | 'live' | 'failed';

/**
 * Advisory: stamp the build/deploy lifecycle state onto the APPROVED publish
 * request for `(slug, sha)`. Keyed on `forgejo_commit_sha` (unique per approved
 * version; parked unreviewed requests carry an empty sha so they never match)
 * + `status='approved'`. Best-effort — a status-write failure must never break
 * the approve flow or the build-callback, so errors are swallowed. Writers:
 * approveRequest and retriggerBuild set 'building'; build-callback sets
 * 'deploying'/'live'/'failed' (but skips a failure from a superseded run);
 * retriggerBuild also sets 'failed' when its trigger cannot be sent.
 */
export async function markRequestDeployState(
  slug: string,
  sha: string,
  state: DeployState,
  detail?: string | null
): Promise<void> {
  try {
    const { dbWrite } = await import('~/server/db/client');
    const res = await dbWrite.appBlockPublishRequest.updateMany({
      where: { slug, forgejoCommitSha: sha, status: 'approved' },
      data: { deployState: state, deployDetail: detail ?? null, deployUpdatedAt: new Date() },
    });
    if (res.count === 0) {
      // A systemic mis-key would otherwise be invisible (badges silently never
      // advance). Log so a regression is greppable; not fatal.
      // eslint-disable-next-line no-console
      console.warn(
        `[markRequestDeployState] no approved request matched (slug=${slug}, sha=${sha.slice(
          0,
          12
        )}, state=${state})`
      );
    }
  } catch (err) {
    // deploy_state is advisory display data — never let it break the caller,
    // but don't swallow silently either.
    // eslint-disable-next-line no-console
    console.warn(
      `[markRequestDeployState] write failed (slug=${slug}, state=${state}): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

// ---------------------------------------------------------------------------
// MOD-ONLY BUILD RE-TRIGGER — recover an APPROVED request whose build never ran.
// ---------------------------------------------------------------------------

/** Typed failure from {@link retriggerBuild}; `code` drives the tRPC mapping. */
export class RetriggerBuildError extends Error {
  code: string;
  /** On a `RATE_LIMITED` refusal: its meta, which `blocks.retriggerBuild` answers with. */
  readonly rateLimit?: RateLimitMeta;
  constructor(code: string, message: string, rateLimit?: RateLimitMeta) {
    super(message);
    this.name = 'RetriggerBuildError';
    this.code = code;
    this.rateLimit = rateLimit;
  }
}

export type RetriggerBuildParams = {
  publishRequestId: string;
  reviewerUserId: number;
};

export type RetriggerBuildResult = {
  publishRequestId: string;
  appBlockId: string;
  forgejoCommitSha: string;
};

/**
 * No rebuild while the app has an open review hold: after a late hold the app is suspended and
 * taken down, and rebuilding its last approved version would put it back live.
 */
async function assertNoOpenHoldForRetrigger(slug: string): Promise<void> {
  const { dbWrite } = await import('~/server/db/client');
  const { getOpenHoldsBySlug } = await import('./publish-request-holds.service');
  let open: number;
  try {
    open = (await getOpenHoldsBySlug(dbWrite, [slug])).length;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error('[retriggerBuild] hold read failed; refusing to rebuild', err);
    throw new RetriggerBuildError(
      'NOT_RETRIGGERABLE',
      "Could not read this app's review holds, so its build cannot be re-triggered. Try again, or ask an engineer to check the review-holds tables."
    );
  }
  if (open) {
    throw new RetriggerBuildError(
      'NOT_RETRIGGERABLE',
      "This app has an open review hold, and a moderator must clear it before its build can run. Holds are listed on the app's pending review; if nothing is pending, ask an engineer."
    );
  }
}

/**
 * "APPROVED BUT NOT SUCCESSFULLY BUILT" — the precise, documented definition of a
 * request this function will re-fire a build for:
 *
 *   - `deployState === null`      → the STRANDED case. `approveRequest` made the
 *                                   approval durable (status='approved' +
 *                                   forgejo_commit_sha) and then threw inside
 *                                   `triggerBuild`, so `markRequestDeployState`
 *                                   was never reached. Nothing is building and
 *                                   nothing ever will. 🔴 Allowed ONLY once the
 *                                   approval is older than
 *                                   DEPLOY_PENDING_GRACE_MS — see below.
 *   - `deployState === 'failed'`  → the build or the apply ended badly. Re-firing
 *                                   is exactly the intended recovery (e.g. a
 *                                   transient registry/cluster failure).
 *   - `'building' | 'deploying'`  → allowed ONLY once `deployUpdatedAt` is older
 *                                   than DEPLOY_STALE_AFTER_MS, i.e. the same
 *                                   "stalled" threshold the owner-facing UI uses.
 *                                   A genuinely in-flight build is NEVER
 *                                   re-fired — that would race two PipelineRuns.
 *
 * Everything else is refused: `'live'` (already deployed — a rebuild would churn
 * a serving app for no reason) and any `preview-*` value (the mod review-sandbox
 * lane, which has its own build/teardown path and must not be driven from here).
 *
 * 🔴 WHY THE NULL BRANCH IS TIME-BOUNDED. `approveRequest` writes the approval,
 * then `await`s `triggerBuild` (up to a 30s network timeout), and only THEN writes
 * `deploy_state='building'`. In that window the row legitimately reads null on the
 * PRIMARY while a PipelineRun is already being created — reading the primary
 * (which this function's caller now does) cannot close it, because the gap is in
 * WALL TIME, not replica lag. An unbounded null branch therefore let a second
 * moderator race a second PipelineRun onto the same sha. The bound is
 * DEPLOY_PENDING_GRACE_MS — the SHARED constant the owner UI already uses for
 * exactly this approve→mark window, and comfortably above triggerBuild's own
 * timeout. It is deliberately NOT DEPLOY_STALE_AFTER_MS: making a moderator wait
 * 45 minutes to recover a request that is already provably stranded would defeat
 * the recovery this whole procedure exists to provide.
 *
 * With NO anchor at all (`reviewedAt` and `deployUpdatedAt` both null) the window
 * cannot be measured, so the null branch FAILS CLOSED — matching the in-flight
 * branch's "no timestamp → refuse". `approveRequest` always stamps `reviewedAt`,
 * so a real approved row always has an anchor.
 */
function assertRetriggerableDeployState(
  deployState: string | null,
  deployUpdatedAt: Date | null,
  reviewedAt: Date | null,
  now: number
): void {
  if (deployState === null) {
    // Anchor: the approval time (the null case has no transition by definition;
    // deployUpdatedAt is only a fallback for an odd null-state-with-transition row).
    const anchor = reviewedAt?.getTime() ?? deployUpdatedAt?.getTime() ?? null;
    if (anchor == null || now - anchor <= DEPLOY_PENDING_GRACE_MS) {
      throw new RetriggerBuildError(
        'NOT_RETRIGGERABLE',
        'This request was just approved — its first build may still be starting. Wait a moment and retry.'
      );
    }
    return; // stranded — the whole point
  }
  if (deployState === 'failed') return;
  if (deployState === 'live') {
    throw new RetriggerBuildError(
      'NOT_RETRIGGERABLE',
      'This version is already deployed. Submit a new version instead of rebuilding a live one.'
    );
  }
  if (deployState.startsWith('preview-')) {
    throw new RetriggerBuildError(
      'NOT_RETRIGGERABLE',
      `Request is in the review-preview lane (${deployState}); use the review preview controls.`
    );
  }
  if (deployState === 'building' || deployState === 'deploying') {
    const updated = deployUpdatedAt ? deployUpdatedAt.getTime() : null;
    if (updated == null || now - updated <= DEPLOY_STALE_AFTER_MS) {
      throw new RetriggerBuildError(
        'NOT_RETRIGGERABLE',
        `A build is already ${deployState}. Wait for it to finish or stall before re-triggering.`
      );
    }
    return; // stalled past the shared threshold → recovery is legitimate
  }
  throw new RetriggerBuildError(
    'NOT_RETRIGGERABLE',
    `Unexpected deploy state "${deployState}"; not re-triggering.`
  );
}

/**
 * Re-fire the Tekton build for an ALREADY-APPROVED publish request, using the sha
 * that was already committed and reviewed.
 *
 * WHY THIS EXISTS — `approveRequest` is not idempotent (`cannot approve a request
 * in status approved`) and there was no other way to re-run a build, so an
 * approved request whose `triggerBuild` threw was UNRECOVERABLE: the only fix was
 * for the developer to resubmit at a brand-new version number. This is that
 * missing recovery, and nothing more.
 *
 * DELIBERATELY NONE OF `approveRequest`'S SIDE EFFECTS: no Forgejo commit, no
 * AppBlock / OauthClient mutation, no listing / category / storage provisioning,
 * no approval notification, no supersede-others sweep. It re-runs step (7) of the
 * approve flow and only step (7).
 *
 * MODERATION IS NOT BYPASSED. The sha comes from the DB row a moderator already
 * approved; the caller cannot name a sha (see `retriggerBuildSchema`), and the
 * supersede guard below refuses even the stored sha once a NEWER version has been
 * approved for the app.
 */
export async function retriggerBuild(params: RetriggerBuildParams): Promise<RetriggerBuildResult> {
  const [{ dbWrite }, { env }] = await Promise.all([
    import('~/server/db/client'),
    import('~/env/server'),
  ]);

  // (1) The request must exist.
  //
  // 🔴 READ THE PRIMARY (`dbWrite`), NOT the replica. Every value below is a
  // GUARD, and `dbRead` is a separate readonly client that can lag. Concretely:
  // a moderator approves v2 (primary now has AppBlock.currentVersionSha = B) and
  // within the lag window another moderator hits "Retrigger" on v1 — a replica
  // still serving currentVersionSha = A lets the supersede guard (5) pass, and
  // v1's older reviewed sha gets rebuilt and deployed OVER the newer approval.
  // The same lag re-opens the deploy-state gate (6): a fresh `deploy_state =
  // 'building'` can read back as null, so a second PipelineRun races the first.
  // The redis NX lock does not help — `approveRequest` never takes it. This is a
  // once-per-click moderator action, so the primary read costs nothing.
  const request = await dbWrite.appBlockPublishRequest.findUnique({
    where: { id: params.publishRequestId },
    select: {
      id: true,
      status: true,
      slug: true,
      appBlockId: true,
      forgejoCommitSha: true,
      deployState: true,
      deployUpdatedAt: true,
      // Anchor for the null-deploy-state grace window (see
      // assertRetriggerableDeployState).
      reviewedAt: true,
      appBlock: { select: { id: true, currentVersionSha: true } },
    },
  });
  if (!request) {
    throw new RetriggerBuildError(
      'NOT_FOUND',
      `publish request ${params.publishRequestId} not found`
    );
  }

  // (2) Only an APPROVED request has a reviewed, committed sha to rebuild.
  if (request.status !== 'approved') {
    throw new RetriggerBuildError(
      'NOT_RETRIGGERABLE',
      `cannot re-trigger a build for a request in status ${request.status}`
    );
  }

  // (3) The sha comes from the DB and must look like a real commit. The procedure
  //     input carries no sha at all, so there is nothing to smuggle in here — this
  //     is the integrity check on our OWN stored value, not input validation.
  //
  //     🔴 DISTINCT ERROR CODE, deliberately. Sharing NOT_RETRIGGERABLE with the
  //     supersede guard (5) made this guard untestable: the stranded fixture also
  //     trips (5), so a test asserting "malformed sha is refused" passed even with
  //     this check deleted. A code only this guard can produce makes the assertion
  //     load-bearing (see the mutation note in the retriggerBuild test suite).
  const sha = request.forgejoCommitSha;
  if (!sha || !/^[0-9a-f]{40}$/.test(sha)) {
    throw new RetriggerBuildError(
      'INVALID_STORED_SHA',
      'Request has no valid committed sha to rebuild.'
    );
  }

  // (4) An approved request always has a backing block; without it there is
  //     nothing to build an image for.
  const appBlockId = request.appBlockId;
  if (!appBlockId) {
    throw new RetriggerBuildError('NOT_RETRIGGERABLE', 'Request has no backing app block.');
  }

  // (5) SUPERSEDED — a newer version has been approved for this app since. The
  //     app's current sha is what should be serving; rebuilding + deploying this
  //     OLDER sha would roll the live app backwards. Refuse.
  const currentSha = request.appBlock?.currentVersionSha ?? null;
  if (currentSha && currentSha !== sha) {
    throw new RetriggerBuildError(
      'NOT_RETRIGGERABLE',
      'A newer version has since been approved for this app — re-triggering this older version would deploy stale code.'
    );
  }

  await assertNoOpenHoldForRetrigger(request.slug);

  // (6) Deploy-state gate (see assertRetriggerableDeployState for the definition).
  assertRetriggerableDeployState(
    request.deployState,
    request.deployUpdatedAt,
    request.reviewedAt,
    Date.now()
  );

  if (!env.FORGEJO_BASE_URL || !env.FORGEJO_ADMIN_TOKEN) {
    throw new RetriggerBuildError('NOT_RETRIGGERABLE', 'Forgejo not configured');
  }

  // (7) Abuse controls — redis-backed, because the tRPC `rateLimit` middleware
  //     short-circuits for moderators and would be a no-op here.
  const {
    acquireRetriggerLock,
    releaseRetriggerLock,
    checkRetriggerModeratorQuota,
    RETRIGGER_LOCK_TTL_SECONDS,
  } = await import('~/server/utils/blocks-retrigger-rate-limit');
  const { appRateLimitMeta } = await import('~/server/utils/app-rate-limit');
  const quota = await checkRetriggerModeratorQuota(params.reviewerUserId);
  if (!quota.allowed) {
    throw new RetriggerBuildError(
      'RATE_LIMITED',
      `Too many build re-triggers — try again in ${quota.retryAfterSeconds}s.`,
      appRateLimitMeta('apps.build-retrigger', quota.retryAfterSeconds)
    );
  }
  // Single-flight: a double-click must not create two PipelineRuns.
  if (!(await acquireRetriggerLock(request.id))) {
    throw new RetriggerBuildError(
      'RATE_LIMITED',
      'A re-trigger for this request is already in flight.',
      // The lock lapses by its TTL at the latest.
      appRateLimitMeta('apps.build-retrigger', RETRIGGER_LOCK_TTL_SECONDS)
    );
  }

  // (8) Fire it — the same step (7) `approveRequest` runs, nothing else.
  const { triggerBuild } = await import('./apps-pipeline.service');
  const { setCommitStatus } = await import('./forgejo.service');
  const callbackUrl = buildCallbackUrl('build-callback');

  await setCommitStatus({
    slug: request.slug,
    sha,
    state: 'pending',
    context: 'civitai/build',
    description: 'Build re-queued by a moderator',
  }).catch(() => undefined);

  let buildRun: { name: string };
  try {
    buildRun = await triggerBuild({ slug: request.slug, sha, appBlockId, callbackUrl });
  } catch (err) {
    // Free the single-flight slot so the moderator can retry immediately rather
    // than waiting out the TTL after a visible failure.
    await releaseRetriggerLock(request.id);
    const internalDetail = err instanceof Error ? err.message : String(err);
    // 🔴 The INTERNAL detail goes to the server log ONLY. `triggerBuild` throws
    // `trigger <status> <statusText>: <first 240 bytes of the receiver's response
    // body>`, or a message naming the trigger env vars — infrastructure detail
    // that must never reach a third-party app author.
    void import('~/server/logging/client')
      .then(({ logToAxiom }) =>
        logToAxiom(
          {
            type: 'error',
            name: 'app-block-retrigger-failed',
            message: 'retriggerBuild: the build trigger call failed',
            details: {
              publishRequestId: request.id,
              slug: request.slug,
              appBlockId,
              reviewerUserId: params.reviewerUserId,
              error: internalDetail,
            },
          },
          'app-blocks'
        )
      )
      .catch(() => undefined);
    await setCommitStatus({
      slug: request.slug,
      sha,
      state: 'failure',
      context: 'civitai/build',
      // The author can see their own repo's commit statuses, so this stays
      // generic too — the detail is in the server log above.
      description: 'Build re-trigger failed; see Civitai for details',
    }).catch(() => undefined);
    // 🔴 Make the failure VISIBLE — this is the half of the fix that matters most:
    // a stranded request's whole problem is that it looks healthy while nothing is
    // happening. Even when the retrigger ITSELF fails, the row now carries a
    // 'failed' state + a reason instead of reverting to a silent null.
    //
    // 🔴 …but the reason stored here is OWNER-VISIBLE (`deploy_detail` is returned
    // by BOTH `blocks.listMyPublishRequests` and GET /api/v1/blocks/submissions),
    // so it is a FIXED, GENERIC, author-actionable string — never the thrown
    // error. It still goes through `sanitizeBuildFailureReason` so the stored
    // value keeps that module's "guaranteed printable, bounded text" invariant on
    // every write path, not just the build-callback one.
    await markRequestDeployState(
      request.slug,
      sha,
      'failed',
      sanitizeBuildFailureReason(RETRIGGER_FAILED_AUTHOR_DETAIL) ?? null
    );
    throw new RetriggerBuildError(
      'TRIGGER_FAILED',
      // Moderator-facing (a `moderatorProcedure` response), and deliberately also
      // generic: the actionable internal detail is in the server log, keyed by the
      // publish-request id above.
      'The build re-trigger could not be sent to the build service. The request is now marked failed; try again once the build service is reachable.'
    );
  }

  // The run this retrigger started is now the version's CURRENT run, so a late failure
  // callback from the run before it is recognised as stale by the build callback.
  // Recorded BEFORE the 'building' write below, so there is no instant at which the row
  // reads 'building' while the old run still looks current.
  await recordRunTriggered('build', request.id, request.slug, sha, buildRun.name);

  // Build is queued — advance the lifecycle exactly as approveRequest does, with
  // an attributable detail so the mod queue shows who re-fired it and when.
  await markRequestDeployState(
    request.slug,
    sha,
    'building',
    `Build re-triggered by moderator #${params.reviewerUserId} at ${new Date().toISOString()}`
  );

  return { publishRequestId: request.id, appBlockId, forgejoCommitSha: sha };
}

// ---------------------------------------------------------------------------
// MOD REVIEW SANDBOX (#2831) — run a PENDING version in a temporary, mod-gated
// preview before approving.
//
// State is stored on the PENDING request's deploy_state / deploy_detail columns
// (which markRequestDeployState only ever writes for APPROVED rows, so there's
// no collision): deploy_state carries a `preview-*` lifecycle value and
// deploy_detail carries a JSON `ReviewPreviewDetail` blob with the review sha +
// URL + last error. No schema migration — the columns already exist + are
// nullable, and a pending request never uses them otherwise.
// ---------------------------------------------------------------------------

/** Preview lifecycle states (PENDING request's deploy_state). Single-sourced with the review UI
 *  in `app-review-preview.constants`; the `preview-` prefix keeps them apart from the production
 *  DeployState values. */
export type { ReviewPreviewState, StoredReviewPreviewState };

/** deploy_state values that count as an ACTIVE review preview. Excludes
 *  `preview-failed` (dead) and `null` (never started). */
const ACTIVE_REVIEW_PREVIEW_STATES: StoredReviewPreviewState[] = [
  'preview-queued',
  'preview-building',
  'preview-deploying',
  'preview-live',
];

type ActiveReviewPreviewRow = {
  id: string;
  slug: string;
  version: string;
  deployState: string | null;
  deployDetail: string | null;
  deployUpdatedAt: Date | null;
};

/**
 * Fetch the currently-active review-preview rows, oldest-first: `status='pending'` AND
 * `deployState IN (queued|building|deploying|live)` AND `deployUpdatedAt` within the preview max
 * age (`REVIEW_PREVIEW_MAX_AGE_MS`; the exact expiry is {@link isReviewPreviewExpired}). (The
 * BUILD cap counts a narrower set: `buildSlotHolderWhere` in review-autodeploy.service.)
 * The `status='pending'` + `preview-` prefix filter is load-bearing: deploy_state
 * is SHARED with the production build lifecycle, so an approved row's `building`/
 * `live` value must never be counted here.
 */
async function findActiveReviewPreviewRows(): Promise<ActiveReviewPreviewRow[]> {
  const { dbRead } = await import('~/server/db/client');
  const now = Date.now();
  const rows = await dbRead.appBlockPublishRequest.findMany({
    where: {
      status: 'pending',
      OR: [
        // A queued preview holds no resources and never expires (isReviewPreviewExpired).
        { deployState: 'preview-queued' },
        {
          deployState: { in: ACTIVE_REVIEW_PREVIEW_STATES.filter((st) => st !== 'preview-queued') },
          deployUpdatedAt: { gt: new Date(now - REVIEW_PREVIEW_MAX_AGE_MS) },
        },
      ],
    },
    orderBy: { deployUpdatedAt: 'asc' }, // oldest first — the natural teardown-candidate order
    select: {
      id: true,
      slug: true,
      version: true,
      deployState: true,
      deployDetail: true,
      deployUpdatedAt: true,
    },
  });
  // The DB cutoff is the coarse filter; a preview whose BUILD started past the max age is gone too.
  return rows.filter(
    (r) =>
      !isReviewPreviewExpired(
        r.deployState as StoredReviewPreviewState,
        parseReviewDetail(r.deployDetail),
        r.deployUpdatedAt,
        now
      )
  );
}

export type ActiveReviewPreview = {
  publishRequestId: string;
  slug: string;
  version: string;
  state: ReviewPreviewState;
  host: string | null;
  updatedAt: Date | null;
};

/**
 * List the currently-active review previews, oldest-first, for the global "Active
 * previews" mod panel, with the platform BUILD cap and how many slots are held now.
 * Does NOT mint mr access tokens — per-row token minting on a list poll is wasteful;
 * opening a live preview stays in the per-request panel via getReviewStatus.
 */
export async function listActiveReviewPreviews(): Promise<{
  /** Concurrent review builds allowed (automatic starts queue past it). */
  cap: number;
  /** Build slots held right now. */
  building: number;
  active: ActiveReviewPreview[];
}> {
  const [{ dbRead }, { buildSlotHolderWhere, MAX_CONCURRENT_REVIEW_BUILDS }] = await Promise.all([
    import('~/server/db/client'),
    import('./review-autodeploy.service'),
  ]);
  const [rows, building] = await Promise.all([
    findActiveReviewPreviewRows(),
    dbRead.appBlockPublishRequest.count({ where: buildSlotHolderWhere(new Date()) }),
  ]);
  return {
    cap: MAX_CONCURRENT_REVIEW_BUILDS,
    building,
    active: rows.map((r) => ({
      publishRequestId: r.id,
      slug: r.slug,
      version: r.version,
      state: r.deployState as ReviewPreviewState,
      host: parseReviewDetail(r.deployDetail).host ?? null,
      updatedAt: r.deployUpdatedAt ?? null,
    })),
  };
}

export type ReviewPreviewDetail = {
  /** Full review build sha (in-review repo HEAD). */
  sha?: string;
  /** review-<sha[:16]>.<APPS_DOMAIN> host the preview serves at. */
  host?: string;
  /** Full https URL to embed (`https://<host>/<slug>`). */
  url?: string;
  /** Human-readable failure detail when state is preview-failed. */
  error?: string;
  /** Who started the preview (audit): `system` for an automatic start at submit. */
  actor?: 'moderator' | 'system';
  /** Mod who started the preview (audit), when `actor` is `moderator`. */
  modUserId?: number;
  /** When an automatic start was queued for a build slot (ISO). */
  queuedAt?: string;
  /**
   * When this build started (ISO), stamped by startClaimedReviewBuild and carried through the
   * callback's later writes. The preview's resources are created after it (a re-apply recreates
   * them), so a 14-day expiry counted from here is never later than the janitor's reap.
   */
  buildStartedAt?: string;
  /**
   * Whether this build's preview was published to the shared static server, recorded by the
   * build callback when it starts the apply step. The teardown follows it, not the flag's current
   * value.
   */
  sharedServer?: boolean;
  /**
   * Set (with state `preview-failed`) when the review build PASSED in a build-only environment
   * (APPS_REVIEW_BUILD_ONLY, PR previews): the build is recorded and no preview is served.
   */
  buildOnly?: boolean;
  /**
   * The review boot check's result (`~/shared/utils/review-boot-check`), written by the build
   * watcher when the `app-blocks-review-boot-check` flag is not off. A new build's
   * `preview-building` write replaces the detail, so a rebuild never inherits an old result.
   */
  bootCheck?: ReviewBootCheckRecord;
  /**
   * THE BUILD GATE (`~/shared/constants/app-review-build-gate`): the commit a build of this
   * request's exact bytes passed at, and when. Written by the review build callback on the first
   * pass (or, for a reset-to-pending clone, from the approved version's live production build) and
   * carried by the writers a verified request meets (see {@link carriedVerification}), so a
   * rebuild, a teardown or a failed deploy never takes it away.
   */
  verifiedSha?: string;
  verifiedAt?: string;
  /** Which build of this request this is (1 = the first; automatic retries count up). */
  attempt?: number;
  /** `preview-retrying`: when the automatic retry is due (ISO). */
  retryAt?: string;
  /**
   * No preview yet (`deploy_state` null): the automatic build waits for the author's daily
   * automatic-build allowance (`daily-limit`) or a readable counter (`counter-unreadable`) until
   * this time (ISO). See `review-autodeploy.service`.
   */
  deferredUntil?: string;
  deferReason?: 'daily-limit' | 'counter-unreadable';
  /** The classified failure of the latest failed review build (`review-build-failure`). */
  buildFailure?: ReviewBuildFailureRecord;
  /**
   * ARTIFACT DIGEST (flag `app-blocks-artifact-digest`, `~/shared/utils/app-artifact-digest`): the
   * output digests of this request's last passed review builds (newest last, bounded), and whether
   * two builds of one commit produced different output (a warning only). Carried like the build
   * gate (see {@link carriedVerification}), so a rebuild or a teardown keeps them.
   */
  buildDigests?: BuildDigestEntry[];
  nondeterministicBuild?: true;
};

/** The failure of a review build, as stored on the preview detail. */
export type ReviewBuildFailureRecord = {
  cause: 'app' | 'platform' | 'unknown';
  /** The classifier row that decided it. */
  rule: string;
  /** The pipeline step that failed, when the build reported one. */
  failedStep?: string;
  /**
   * The redacted build-log excerpt (`redactBuildFailureExcerpt`): the failing step's last lines.
   * App-produced text: shown as text, never as markup.
   */
  excerpt?: string;
  /** Which build of the request failed. */
  attempt: number;
  at: string;
};

/**
 * The parts of a preview detail that outlive the build they came from: a passed build
 * (`verifiedSha` / `verifiedAt`). Every writer that REPLACES a pending request's detail spreads
 * this from the detail it replaces.
 */
export function carriedVerification(
  previous: ReviewPreviewDetail | string | null | undefined
): Pick<
  ReviewPreviewDetail,
  'verifiedSha' | 'verifiedAt' | 'buildDigests' | 'nondeterministicBuild'
> {
  const prev =
    typeof previous === 'string' || previous == null ? parseReviewDetail(previous) : previous;
  // The artifact-digest history goes with the build gate: it is a fact about this request's passed
  // builds. Absent keys add nothing, so a detail without them is carried exactly as before.
  const digests = carriedBuildDigests(prev as Record<string, unknown>);
  if (typeof prev.verifiedSha !== 'string' || !/^[0-9a-f]{40}$/.test(prev.verifiedSha)) return {};
  return {
    verifiedSha: prev.verifiedSha,
    ...(typeof prev.verifiedAt === 'string' ? { verifiedAt: prev.verifiedAt } : {}),
    ...digests,
  };
}

/** What a build-slot claim carries into the new build's detail. */
export type ReviewBuildCarry = Pick<
  ReviewPreviewDetail,
  'verifiedSha' | 'verifiedAt' | 'attempt' | 'buildDigests' | 'nondeterministicBuild'
>;

/** Pack a ReviewPreviewDetail into the deploy_detail string column. */
function packReviewDetail(detail: ReviewPreviewDetail): string {
  return JSON.stringify(detail);
}

/** Parse a deploy_detail string back into a ReviewPreviewDetail (tolerant of a
 *  legacy plain-string detail — returns {} so polling degrades gracefully). */
export function parseReviewDetail(raw: string | null | undefined): ReviewPreviewDetail {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as ReviewPreviewDetail) : {};
  } catch {
    return {};
  }
}

/**
 * Stamp the review-preview lifecycle state onto the PENDING request. Keyed on
 * `{ id, status:'pending' }` so it can never write a non-pending row. Best-effort
 * (a status write must not break the preview/approve flow) but logged on miss.
 *
 * Pass `requireActivePreview` for the transitions driven by the async build
 * callback / apply watcher (deploying → live / failed): it additionally requires
 * the row's `deployState` to still be a `preview-*` value, so a preview a mod
 * TORE DOWN mid-build (teardownPreview clears deployState to null but leaves
 * status='pending') is NOT resurrected by a late callback write. The initial
 * `preview-building` mark from previewRequest must NOT set this (it transitions
 * from null / preview-failed → preview-building).
 *
 * Pass `expectedSha` for a stale-watcher guard on the apply watcher's advancing
 * writes. `requireActivePreview` proves *some* preview is active, but is sha-
 * BLIND — it can't tell whether the active preview is the one THIS watcher owns.
 * Because the reachability wait keeps a watcher alive for up to a few minutes, a
 * mod can tear down preview A mid-wait and re-preview (build B) within that
 * window; without a sha check, watcher A's late live/failed write matches B's
 * active row and clobbers it (marking a live B failed, or — worse — stamping B
 * `preview-live` with A's host/url so the mod reviews the WRONG code). When set,
 * the write additionally requires the row's CURRENT `deployDetail` to still
 * carry this build's sha, so a superseded watcher's write affects 0 rows.
 * `deployDetail` is a stringified-JSON `String` column (not a Prisma `Json`
 * column), so this matches the serialized `"sha":"<sha>"` fragment via
 * `contains` — a single atomic UPDATE…WHERE, no read-then-write race. The sha is
 * a 40-char hex the callback validates against /^[0-9a-f]{40}$/, so it's a safe,
 * collision-free literal to embed. Only the WATCHER's advancing writes pass this;
 * the initial `previewRequest`/`preview-building` write must NOT (it is
 * establishing the new preview, whose sha isn't yet on the row).
 */
export async function markReviewPreviewState(
  publishRequestId: string,
  state: StoredReviewPreviewState,
  detail: ReviewPreviewDetail,
  opts?: {
    requireActivePreview?: boolean;
    expectedSha?: string;
    /** Only write a row still in exactly this state (the stalled-build sweep's guard). */
    expectedState?: StoredReviewPreviewState;
  }
): Promise<number> {
  try {
    const { dbWrite } = await import('~/server/db/client');
    const res = await dbWrite.appBlockPublishRequest.updateMany({
      where: {
        id: publishRequestId,
        status: 'pending',
        // Only advance a row that is STILL an active preview (torn-down rows have
        // deployState=null → excluded → no resurrection).
        ...(opts?.requireActivePreview ? { deployState: { startsWith: 'preview-' } } : {}),
        // Narrower than requireActivePreview, so it wins when both are given.
        ...(opts?.expectedState ? { deployState: opts.expectedState } : {}),
        // Stale-watcher guard: only advance if the row's current detail still
        // belongs to this build's sha (the serialized `"sha":"<sha>"` fragment).
        ...(opts?.expectedSha ? { deployDetail: { contains: `"sha":"${opts.expectedSha}"` } } : {}),
      },
      data: {
        deployState: state,
        deployDetail: packReviewDetail(detail),
        deployUpdatedAt: new Date(),
      },
    });
    if (res.count === 0) {
      // eslint-disable-next-line no-console
      console.warn(
        `[markReviewPreviewState] no pending request matched (id=${publishRequestId}, state=${state})`
      );
    }
    return res.count;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[markReviewPreviewState] write failed (id=${publishRequestId}, state=${state}): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
    // -1, not 0: the write failed, so whether the row is still this preview is UNKNOWN. A caller
    // that acts on "matched no row" (the watcher unpublishes an orphaned preview) must not act.
    return -1;
  }
}

export type PreviewRequestParams = {
  publishRequestId: string;
  /** Who is starting it, recorded on the preview detail: a moderator, or `system` (automatic). */
  actor: ReviewPreviewActor;
};

export type PreviewRequestResult = {
  publishRequestId: string;
  slug: string;
  sha: string;
  host: string;
  url: string;
  pipelineRun: string;
};

/**
 * Git's object id for a file's BYTES: `sha1("blob " + <byteLength> + "\0" + bytes)`.
 *
 * This is the same id Forgejo reports as a tree entry's `sha`, so computing it
 * locally lets us compare a reconstructed file set against a repo's tree listing
 * WITHOUT fetching a single blob back. Verified against `git hash-object` for
 * text, empty and binary (NUL + high-byte) inputs.
 *
 * `byteLength` — not `.length` — is deliberate: a Buffer's `length` happens to be
 * its byte count today, but the git header is defined in bytes and the explicit
 * property makes that non-accidental.
 */
function gitBlobSha(content: Buffer): string {
  return createHash('sha1').update(`blob ${content.byteLength}\0`).update(content).digest('hex');
}

/**
 * True ONLY when the in-review repo's `main` already holds EXACTLY `files` —
 * the same set of paths in BOTH directions, and identical bytes at every path.
 *
 * Why both directions: the mirror commits with `replaceAllFiles: true`, so a
 * path that exists in the repo but NOT in `files` would be DELETED by mirroring.
 * Treating that as "unchanged" would leave a stale file served in the preview,
 * which is the exact class of bug this whole change exists to remove. The
 * size-equality check plus a per-path hit for every reconstructed file (with a
 * duplicate-path guard) is what makes the comparison symmetric.
 *
 * FAILS TOWARD CORRECTNESS: any error — the repo or branch not existing yet, a
 * truncated tree, a transport failure — returns false, i.e. mirror anyway. A
 * needless mirror costs one commit; a wrong `true` serves a stale preview.
 */
async function reviewRepoAlreadyHoldsTree(
  slug: string,
  files: Array<{ path: string; content: Buffer }>
): Promise<boolean> {
  try {
    const { listRepoTree } = await import('./forgejo.service');
    const tree = await listRepoTree(slug, 'main', FORGEJO_REVIEW_ORG);
    if (tree.size !== files.length) return false;
    const seen = new Set<string>();
    for (const file of files) {
      // A duplicate path makes the count argument unsound — refuse to reason.
      if (seen.has(file.path)) return false;
      seen.add(file.path);
      const existing = tree.get(file.path);
      if (!existing) return false;
      if (existing !== gitBlobSha(file.content)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the in-review repo's HEAD holds exactly a ZIP-submitted request's stored bundle: what
 * the preview and agent review built against is what `approveRequest` ships. `false` on any doubt
 * (no bundle, unreadable bundle, any tree difference or read error).
 */
export async function reviewRepoHoldsRequestBundle(request: {
  slug: string;
  bundleKey: string;
}): Promise<boolean> {
  if (!request.bundleKey) return false;
  try {
    return await reviewRepoAlreadyHoldsTree(
      request.slug,
      await fetchAndExtractBundleFiles(request.bundleKey)
    );
  } catch {
    return false;
  }
}

/**
 * Resolve the sha the review build should clone + tag for a PENDING publish
 * request, and make sure the in-review repo actually holds that tree first.
 *
 * A pending request has exactly one of two origins, and they do NOT share a
 * review source:
 *
 *   - ZIP submission (`submitVersion`): a real `bundleKey`. That call already
 *     pushed the submitted files into the in-review repo (replaceAllFiles), so
 *     its HEAD *is* this version's source. Unchanged behaviour.
 *   - git push (`recordPendingFromPush`): empty `bundleKey` + the pushed
 *     `forgejoCommitSha`. Nothing was ever written to the in-review repo for
 *     this version — the developer's own repo at the pushed commit is the
 *     reviewable artifact. Reading the in-review HEAD here would build whatever
 *     an OLDER ZIP submission left behind (a silently WRONG preview), or 404 on
 *     a slug that has only ever been pushed to. So mirror the reviewed commit's
 *     tree into the in-review repo first, using the same reconstruct → extract
 *     pipeline `approveRequest` uses for this origin, and build the sha that
 *     mirror produced.
 *
 * REPEAT-PREVIEW SHORT-CIRCUIT: on the push path, mirror only when the tree
 * actually differs. `commitFiles` does NOT compare content — for an existing
 * path it always emits an `update` op — so without this guard every "Rebuild
 * preview" click would mint a NEW commit, hence a new sha, a new preview host
 * and a new resource set for an unchanged tree. Three downstream guards are
 * keyed on the sha being stable across rebuilds (the replay-dedup key, the
 * concurrent-preview cap that excludes the current request, and the
 * deploying-state callback write), so a churning sha silently weakens all
 * three. Comparing first also means a byte-identical rebuild never has to rely
 * on the remote accepting a batch of no-op update ops.
 *
 * INVARIANT: neither pointer set means the request cannot be attributed to a
 * source tree at all — throw rather than fall through to the in-review HEAD and
 * preview an unrelated version. (Mirrors `approveRequest`'s two-origin split;
 * what actually SHIPS is still driven by the pinned commit there, untouched.)
 */
async function resolveReviewSourceSha(request: {
  id: string;
  slug: string;
  bundleKey: string;
  forgejoCommitSha: string | null;
}): Promise<string> {
  const { getReviewRepoHeadSha, ensureReviewRepo, commitFiles } = await import('./forgejo.service');

  if (request.bundleKey) return getReviewRepoHeadSha(request.slug);

  if (!request.forgejoCommitSha) {
    throw new Error(`publish request ${request.id} has neither a bundle nor a commit to preview`);
  }

  const bundleBuffer = await reconstructBundleFromForgejo(request.slug, request.forgejoCommitSha);
  const files = await extractBundleFilesFromBuffer(bundleBuffer);
  await ensureReviewRepo(request.slug);

  // Unchanged tree (a repeat "Rebuild preview" on the same commit) → reuse the
  // commit that already holds it, so the preview sha/host stay stable. Compares
  // what would ACTUALLY be committed — the reconstructed file set — rather than
  // the source tree listing, so a divergence introduced by the reconstruct →
  // extract pipeline can never be mistaken for "nothing changed".
  if (await reviewRepoAlreadyHoldsTree(request.slug, files)) {
    return getReviewRepoHeadSha(request.slug);
  }

  const { sha } = await commitFiles({
    org: FORGEJO_REVIEW_ORG,
    slug: request.slug,
    files,
    message: `Review source for pushed commit ${request.forgejoCommitSha.slice(0, 12)}`,
    replaceAllFiles: true,
  });
  return sha;
}

/**
 * A MODERATOR's start of a review preview for a PENDING publish request (the "Start preview" /
 * "Rebuild preview" button). Claims a build slot — a moderator's start is admitted even when every
 * slot is held, so it jumps any automatic queue — then starts the build
 * ({@link startClaimedReviewBuild}). Automatic starts never come through here: they are queued at
 * submit and claimed by the queue drain in review-autodeploy.service.
 *
 * Throws (BAD_REQUEST upstream) if the request isn't pending or the trigger fails — the router
 * maps it. Gated in the router behind the mod-only review-sandbox flag.
 */
export async function previewRequest(params: PreviewRequestParams): Promise<PreviewRequestResult> {
  const { dbRead } = await import('~/server/db/client');
  const request = await dbRead.appBlockPublishRequest.findUnique({
    where: { id: params.publishRequestId },
    select: { id: true, status: true },
  });
  if (!request) throw new Error(`publish request ${params.publishRequestId} not found`);
  if (request.status !== 'pending') {
    throw new Error(`can only preview a pending request (status is ${request.status})`);
  }

  const { claimReviewBuildSlot } = await import('./review-autodeploy.service');
  const claim = await claimReviewBuildSlot({
    kind: 'request',
    publishRequestId: request.id,
    actor: params.actor,
  });
  if (!claim.claimed) {
    throw new Error(`can only preview a pending request (${params.publishRequestId} changed)`);
  }
  return startClaimedReviewBuild(claim.claimed, params.actor, {
    replacedDeployDetail: claim.replacedDeployDetail,
  });
}

/**
 * A rebuild REPLACES the row's deploy detail, the only record that the old build was published to
 * the shared static server's review lane, so unpublish from the detail the claim replaced, in
 * whatever state it was left (a `preview-failed` preview can be published too).
 *
 * Only for a detail that RECORDS `sharedServer: true` and a full sha: a per-preview preview, or
 * one whose serving mode was never recorded (its build never reached the apply step, so nothing
 * was published), has nothing on the shared server. Unpublishing deletes only
 * `review/<sha16>/meta.json` in the bucket; a per-preview route for the same host (a same-sha
 * rebuild with the flag off) is a different backend and outranks the shared review route, so it
 * is unaffected. Best-effort: it never blocks the rebuild.
 *
 * 🔴 NOT FOR THE SAME SHA. Called once the new build's sha is resolved (`newSha`), and skipped when
 * it equals the replaced one: with the flag on the new build republishes that same
 * `review/<sha16>/meta.json`, and an unpublish Job landing after that publish would leave the
 * preview marked live but 404ing, with the callback's replay guard stopping any republish. The
 * cost, accepted: a same-sha rebuild with the flag OFF leaves the old shared meta in place
 * (shadowed by the per-preview route, gated, and expired by the bucket lifecycle). `newSha`
 * undefined (the source could not be resolved, so nothing new will be published) unpublishes.
 */
async function unpublishReplacedSharedPreview(
  request: { id: string; slug: string },
  replacedDeployDetail: string | null | undefined,
  newSha: string | undefined
): Promise<void> {
  const replaced = parseReviewDetail(replacedDeployDetail);
  if (replaced.sharedServer !== true || !/^[0-9a-f]{40}$/.test(replaced.sha ?? '')) return;
  if (newSha !== undefined && replaced.sha === newSha) return;
  try {
    const { triggerReviewUnpublish } = await import('./apps-pipeline.service');
    await triggerReviewUnpublish({
      slug: request.slug,
      sha: replaced.sha as string,
      publishRequestId: request.id,
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[previewRequest] unpublish of the replaced shared-server preview failed (id=${
        request.id
      }): ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

/**
 * Build a review preview for a request that already holds a build slot (its row reads
 * `preview-building`). Resolves the pending version's source tree (see
 * {@link resolveReviewSourceSha} — the in-review repo HEAD for a ZIP submission, the mirrored
 * push commit for a git-push one), triggers a REVIEW build (separate image + host from
 * production), stamps the sha/host/url onto the row, and returns the review URL the UI polls
 * toward. The build-callback (review-build-callback) advances deploying → live, or flips to failed.
 *
 * Any failure flips the row to `preview-failed` (freeing the slot) and throws.
 */
export async function startClaimedReviewBuild(
  request: {
    id: string;
    slug: string;
    bundleKey: string;
    forgejoCommitSha: string | null;
    /** What the claim carried from the detail it replaced (a passed build, the attempt number). */
    carry?: ReviewBuildCarry;
  },
  actor: ReviewPreviewActor,
  /** A rebuild's claim: the deploy detail it replaced (see unpublishReplacedSharedPreview). */
  opts: { replacedDeployDetail?: string | null } = {}
): Promise<PreviewRequestResult> {
  const { env } = await import('~/env/server');
  const [{ triggerReviewBuild, reviewHost }, { reviewActorDetail }] = await Promise.all([
    import('./apps-pipeline.service'),
    import('./review-autodeploy.service'),
  ]);
  const actorDetail = {
    ...reviewActorDetail(actor),
    buildStartedAt: new Date().toISOString(),
    // A passed build of this request stays passed; the attempt number drives the retry bound.
    ...(request.carry ?? {}),
  };
  // Every write after the claim requires the row to still be an active preview, so a moderator's
  // teardown mid-start is not resurrected.
  const guard = { requireActivePreview: true };
  // A build that could not even be started is a platform failure: retried when automatic, shown
  // to moderators when not (review-autodeploy.service).
  const startFailed = async (detail: ReviewPreviewDetail) => {
    const { settleFailedReviewBuild } = await import('./review-autodeploy.service');
    await settleFailedReviewBuild({
      publishRequestId: request.id,
      baseDetail: detail,
      source: { kind: 'start' },
      guard,
    });
  };

  // Resolve the pending version's source tree. ZIP submissions read the
  // in-review repo HEAD (submitVersion pushed it there; one pending per slug);
  // git-push submissions mirror the reviewed commit in first. Build clones +
  // tags at this sha.
  let sha: string;
  try {
    sha = await resolveReviewSourceSha(request);
  } catch (err) {
    await unpublishReplacedSharedPreview(request, opts.replacedDeployDetail, undefined);
    await startFailed({
      ...actorDetail,
      error: `could not resolve the review source: ${(err as Error).message}`.slice(0, 240),
    });
    throw err;
  }
  await unpublishReplacedSharedPreview(request, opts.replacedDeployDetail, sha);
  const host = reviewHost(sha, env.APPS_DOMAIN);
  const url = `https://${host}/${request.slug}`;

  const callbackUrl = buildCallbackUrl('review-build-callback');

  // Stamp the sha/host/url BEFORE the trigger so the UI sees them immediately even if the
  // trigger response is slow; a trigger failure flips it to failed below.
  await markReviewPreviewState(
    request.id,
    'preview-building',
    { sha, host, url, ...actorDetail },
    guard
  );

  let run: { name: string };
  try {
    run = await triggerReviewBuild({
      slug: request.slug,
      sha,
      publishRequestId: request.id,
      modUserId: actor.kind === 'moderator' ? actor.userId : 'system',
      callbackUrl,
    });
  } catch (err) {
    await startFailed({
      sha,
      host,
      url,
      ...actorDetail,
      error: `review build trigger failed: ${(err as Error).message}`.slice(0, 240),
    });
    throw new Error(`could not start review build: ${(err as Error).message}`);
  }
  await recordRunTriggered('review', request.id, request.slug, sha, run.name);

  return {
    publishRequestId: request.id,
    slug: request.slug,
    sha,
    host,
    url,
    pipelineRun: run.name,
  };
}

/**
 * A review build failure as a MODERATOR may read it: the structured fields (cause, step, rule,
 * attempt), never the build-log `excerpt`. Operator decision: the redacted excerpt is the
 * AUTHOR's (their history, the CLI status, App Assistant); the app-caused failures it explains never
 * reach moderators, and platform ones are diagnosed from the platform's own logs.
 */
export type ModeratorBuildFailure = Omit<ReviewBuildFailureRecord, 'excerpt'>;
/**
 * A boot check as a MODERATOR may read it: the result, mode and timing, never what the app's page
 * printed (`firstError`, `messagesSeen`). An enforced failure's browser error is the author's, like
 * a build log's excerpt; a moderator reads the result through `reviewBootCheckSummary`.
 */
export type ModeratorBootCheck = Omit<ReviewBootCheckRecord, 'firstError' | 'messagesSeen'>;
export type ModeratorReviewPreviewDetail = Omit<
  ReviewPreviewDetail,
  'buildFailure' | 'bootCheck'
> & {
  buildFailure?: ModeratorBuildFailure;
  bootCheck?: ModeratorBootCheck;
};

/**
 * The moderator projection of a preview detail: drops the build-log excerpt and the boot check's
 * page output (both author-only).
 */
export function reviewDetailForModerator(
  detail: ReviewPreviewDetail
): ModeratorReviewPreviewDetail {
  const { buildFailure, bootCheck, ...rest } = detail;
  const out: ModeratorReviewPreviewDetail = rest;
  if (buildFailure) {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- dropped on purpose (author-only)
    const { excerpt, ...structured } = buildFailure;
    out.buildFailure = structured;
  }
  if (bootCheck && typeof bootCheck === 'object') {
    // eslint-disable-next-line @typescript-eslint/no-unused-vars -- dropped on purpose (author-only)
    const { firstError, messagesSeen, ...structured } = bootCheck;
    out.bootCheck = structured;
  }
  return out;
}

export type ReviewStatusResult = {
  publishRequestId: string;
  status: string;
  state: ReviewPreviewState | null;
  /**
   * The MODERATOR's view of the detail: never the build-log excerpt or the boot check's page
   * output (reviewDetailForModerator).
   */
  detail: ModeratorReviewPreviewDetail;
  updatedAt: Date | null;
  /**
   * A FRESH, mod-bound, short-TTL tokened URL to embed in the review iframe,
   * present ONLY when the preview is live AND a calling mod id was supplied.
   * `https://<host>/<slug>?mr=<token>`. The parent re-reads this on every poll,
   * so the live iframe never serves a stale (expired) token. The token is the
   * cross-origin access bridge — the `*.civit.ai` mod-gate forwardAuth verifies
   * it on the entry document request (no cross-domain cookie).
   */
  previewUrl?: string;
};

/**
 * Past its maximum age the cluster janitor has reaped the preview's resources, so it is reported
 * `preview-expired` (the UI offers a rebuild). Counted from the build's start
 * (`detail.buildStartedAt`), which precedes the resources' creation, so it never reads live after
 * the janitor's reap; a row written before that field existed falls back to its last state change.
 * A queued preview holds no resources and never expires.
 */
export function isReviewPreviewExpired(
  state: StoredReviewPreviewState,
  detail: ReviewPreviewDetail,
  updatedAt: Date | null,
  now: number = Date.now()
): boolean {
  if (state === 'preview-queued') return false;
  const started = detail.buildStartedAt ? Date.parse(detail.buildStartedAt) : NaN;
  const from = Number.isFinite(started) ? started : updatedAt?.getTime();
  if (from === undefined) return false;
  return now - from > REVIEW_PREVIEW_MAX_AGE_MS;
}

/**
 * The preview state a moderator is SHOWN for a pending request: its stored `preview-*` value, or
 * `preview-expired` past {@link isReviewPreviewExpired}. `null` when it has no preview. Shared
 * by `getReviewStatus` (the review page) and `listPendingRequests` (the queue chip), so the two
 * surfaces cannot disagree about one request.
 */
export function reportedReviewPreviewState(
  deployState: string | null | undefined,
  deployDetail: string | null | undefined,
  updatedAt: Date | null,
  now: number = Date.now()
): ReviewPreviewState | null {
  if (typeof deployState !== 'string' || !deployState.startsWith('preview-')) return null;
  const stored = deployState as StoredReviewPreviewState;
  return isReviewPreviewExpired(stored, parseReviewDetail(deployDetail), updatedAt, now)
    ? 'preview-expired'
    : stored;
}

/**
 * Poll target for the mod-review UI: returns the current preview lifecycle state
 * + detail (sha / host / url / error) for a publish request. Reads the same
 * deploy_state / deploy_detail columns previewRequest + the review-build-callback
 * write. Returns `state:null` when no preview has been started.
 *
 * When `modUserId` is supplied (server-derived from the calling moderator) AND
 * the preview is live with a known host/url, mints a fresh mod-bound access
 * token and returns `previewUrl` = `<detail.url>?mr=<token>`. The token is bound
 * to THIS mod's id + the review host and expires in ~120s, so the parent must
 * read it fresh on each poll (which the UI does). The mint is gated by the
 * router (moderatorProcedure + enforceAppBlocksFlag + the review-sandbox flag),
 * so an unauthenticated / non-mod / flag-off caller never reaches here.
 */
export async function getReviewStatus(opts: {
  publishRequestId: string;
  /** Calling moderator's id — bind the minted preview token to it. Omit to skip
   *  minting (e.g. a non-mod-gated read, which the router does not expose). */
  modUserId?: number;
}): Promise<ReviewStatusResult> {
  const { dbRead } = await import('~/server/db/client');
  const row = await dbRead.appBlockPublishRequest.findUnique({
    where: { id: opts.publishRequestId },
    select: {
      id: true,
      status: true,
      deployState: true,
      deployDetail: true,
      deployUpdatedAt: true,
    },
  });
  if (!row) throw new Error(`publish request ${opts.publishRequestId} not found`);
  const isPreviewState =
    typeof row.deployState === 'string' && row.deployState.startsWith('preview-');
  const detail = isPreviewState ? parseReviewDetail(row.deployDetail) : {};
  const state = reportedReviewPreviewState(row.deployState, row.deployDetail, row.deployUpdatedAt);

  let previewUrl: string | undefined;
  if (state === 'preview-live' && opts.modUserId != null && detail.host && detail.url) {
    const { signReviewAccessToken, withReviewEntryToken } = await import('./review-session');
    const token = signReviewAccessToken({ modUserId: opts.modUserId, host: detail.host });
    previewUrl = withReviewEntryToken(detail.url, token);
  }

  return {
    publishRequestId: row.id,
    status: row.status,
    state,
    // Never the build-log excerpt: that is the author's (operator decision).
    detail: reviewDetailForModerator(detail),
    updatedAt: row.deployUpdatedAt ?? null,
    previewUrl,
  };
}

/**
 * MOD REVIEW SANDBOX (#2831) — resolve the target for a full-page review preview
 * mount (`/apps/review/preview/<publishRequestId>`).
 *
 * The page needs the `slug` to drive `ReviewBlockPreviewHost`, but the shared
 * `getReviewStatus` return shape deliberately does NOT carry it (that shape feeds
 * the modal poll and is kept minimal). This resolves the row by id server-side in
 * the page's `getServerSideProps` instead of widening `getReviewStatus`.
 *
 * Returns `{ id, slug }` ONLY for an EXISTING, PENDING request — the only state a
 * review preview can ever be live against (teardown clears the preview on
 * approve/reject, matching `mintReviewBlockToken`'s pending gate). Returns null
 * for a missing / non-pending request so the page fails closed with a 404 and
 * never leaks which of the two it was.
 *
 * NO AUTHORIZATION is performed here (like `getReviewStatus` / `mintReviewBlockToken`,
 * which rely on their router gate) — this leaks a pending app's slug by id, so
 * EVERY caller MUST already be moderator-gated (today: the page resolver runs the
 * `isAppReviewer` gate before calling). Do not call from a non-mod-gated path.
 */
export async function resolveReviewPreviewTarget(
  publishRequestId: string
): Promise<{ id: string; slug: string } | null> {
  const { dbRead } = await import('~/server/db/client');
  const row = await dbRead.appBlockPublishRequest.findUnique({
    where: { id: publishRequestId },
    select: { id: true, status: true, slug: true },
  });
  if (!row) return null;
  if (row.status !== 'pending') return null;
  return { id: row.id, slug: row.slug };
}

/** The review-page modes a single request can be opened in. Mirrors the modal's
 *  `mode` union minus `reports` (reports are off-site listings, not publish
 *  requests). A row in any OTHER status (`withdrawn`, superseded) is not a
 *  reviewable detail and resolves to `null`. */
export type ReviewRequestMode = 'pending' | 'approved' | 'rejected';

function reviewModeForStatus(status: string): ReviewRequestMode | null {
  if (status === 'pending') return 'pending';
  if (status === 'approved') return 'approved';
  if (status === 'rejected') return 'rejected';
  return null;
}

/**
 * SSR fail-close resolver for the per-submission review PAGE
 * (`/apps/review/<publishRequestId>`) — the page analogue of
 * {@link resolveReviewPreviewTarget}, but valid for pending/approved/rejected
 * (the page shows history too, not only the live-preview-able pending state).
 *
 * Returns `{ id, status }` ONLY for an existing request in a reviewable status;
 * `null` for a missing / withdrawn / superseded row so the page's
 * `getServerSideProps` 404s without leaking which. Cheap (id+status only) so the
 * SSR gate stays light; the full request payload is fetched client-side via
 * {@link getReviewRequestById} (keeps the big manifest/diff blobs off the SSR
 * props, and Dates on the tRPC/superjson path instead of hand-serialized).
 *
 * NO AUTHORIZATION here (like `resolveReviewPreviewTarget`) — leaks a slug/status
 * by id, so EVERY caller MUST already be moderator-gated (the page resolver runs
 * `isAppReviewer` before calling).
 */
export async function resolveReviewRequestTarget(
  publishRequestId: string
): Promise<{ id: string; status: ReviewRequestMode } | null> {
  const { dbRead } = await import('~/server/db/client');
  const row = await dbRead.appBlockPublishRequest.findUnique({
    where: { id: publishRequestId },
    select: { id: true, status: true },
  });
  if (!row) return null;
  const mode = reviewModeForStatus(row.status);
  if (!mode) return null;
  return { id: row.id, status: mode };
}

/**
 * The review's provenance block: the client's CLAIM (`source_commit` / `source_dirty`) and the
 * checked GitHub Actions run, kept as two separate fields so the UI can label them "claimed" and
 * "verified". Neither is derived from the other.
 */
function reviewSourceProvenance(
  claim: { sourceCommit: string | null; sourceDirty: boolean | null },
  actionsRun: ActionsRunSource | undefined
): ReviewSourceProvenance {
  return {
    claimedCommit: claim.sourceCommit,
    claimedDirty: claim.sourceDirty,
    actionsRun: actionsRun ?? null,
  };
}

/**
 * Single-request fetch for the review PAGE. Returns the SAME hydrated shape one
 * item of `listPending/Approved/RejectedRequests` returns (so the extracted
 * `OnsiteReviewModalBody` renders identically to the modal path), plus the
 * derived `mode`. Includes the reviewer profile + approval-notes / rejection-
 * reason so an approved/rejected detail shows the same read-only history the
 * list tabs surface. Returns `null` for a missing / non-reviewable row.
 *
 * MOD-ONLY: like the list builders it performs no authorization — the router
 * (`moderatorProcedure` + `enforceAppBlocksFlag`) gates it.
 */
export async function getReviewRequestById(publishRequestId: string): Promise<{
  mode: ReviewRequestMode;
  request: Record<string, unknown>;
} | null> {
  const [{ dbRead }, { reviewRepoUrl, repoCommitUrl }] = await Promise.all([
    import('~/server/db/client'),
    import('./forgejo.service'),
  ]);
  const r = await dbRead.appBlockPublishRequest.findUnique({
    where: { id: publishRequestId },
    select: {
      id: true,
      appBlockId: true,
      slug: true,
      version: true,
      status: true,
      submittedAt: true,
      reviewedAt: true,
      approvalNotes: true,
      rejectionReason: true,
      bundleSizeBytes: true,
      bundleSha256: true,
      manifest: true,
      fileSummary: true,
      manifestDiffSummary: true,
      forgejoCommitSha: true,
      // The client's provenance CLAIM, shown beside the checked Actions run as "claimed".
      sourceCommit: true,
      sourceDirty: true,
      submittedBy: { select: reviewUserChipSelect },
      reviewedBy: { select: reviewUserChipSelect },
      // Read only for the boot-check projection below; never returned.
      deployState: true,
      deployDetail: true,
    },
  });
  if (!r) return null;
  const mode = reviewModeForStatus(r.status);
  if (!mode) return null;

  // Match the list builders' row mapping exactly (bundle bigint → string,
  // Forgejo review-repo deep link, push-row canonical-commit link, and the
  // slug-joined store-listing facts the review surfaces render).
  const { status, sourceCommit, sourceDirty, deployState, deployDetail, ...rest } = r;
  const { readActionsRunSourcesForRender } = await import('./actions-run-source.service');
  const [listingFacts, actionsRuns, artifactDigest] = await Promise.all([
    listingFactsForRequests([r as ListingJoinSubject]),
    readActionsRunSourcesForRender(dbRead, [r.id]),
    readReviewArtifactDigestView(r.id, deployDetail),
  ]);
  const request = {
    ...rest,
    ...listingFacts(r.id),
    // ARTIFACT DIGEST (flag `app-blocks-artifact-digest`): absent when the flag is off or nothing
    // is recorded, so the response is then exactly what it was before.
    ...(artifactDigest ? { artifactDigest } : {}),
    sourceProvenance: reviewSourceProvenance({ sourceCommit, sourceDirty }, actionsRuns.get(r.id)),
    // Same projections as listPendingRequests.
    previewBootCheck: reviewBootCheckSummary(deployState, parseReviewDetail(deployDetail)),
    previewBootCheckUnverified:
      mode === 'pending' &&
      bootCheckNotVerified(
        await currentBootCheckMode(),
        reviewBootCheckSummary(deployState, parseReviewDetail(deployDetail))
      ),
    // The build gate (same rule as the queue and approveRequest); only a pending row has one.
    buildGate: mode === 'pending' ? reviewBuildGateOfRow({ deployState, deployDetail }) : null,
    bundleSizeBytes: r.bundleSizeBytes.toString(),
    reviewRepoUrl: reviewRepoUrl(r.slug),
    pushCommitUrl:
      !r.bundleSha256 && r.forgejoCommitSha ? repoCommitUrl(r.slug, r.forgejoCommitSha) : null,
  };
  return { mode, request };
}

/**
 * The moderator's artifact-digest view of one request (flag `app-blocks-artifact-digest`): the
 * stored digests plus the non-determinism warning the review detail carries. Null when the flag
 * is off, nothing is recorded, or anything fails: a digest line never takes the review page down.
 */
async function readReviewArtifactDigestView(
  publishRequestId: string,
  deployDetail: string | null
): Promise<ReviewArtifactDigestView | null> {
  try {
    const { isAppBlocksArtifactDigestEnabled } = await import('~/server/services/app-blocks-flag');
    if (!(await isAppBlocksArtifactDigestEnabled())) return null;
    const { readArtifactDigests, toReviewArtifactDigestView } = await import(
      './artifact-digest.service'
    );
    const { dbRead } = await import('~/server/db/client');
    const stored = await readArtifactDigests(dbRead, [publishRequestId]);
    return toReviewArtifactDigestView(
      stored.get(publishRequestId),
      parseReviewDetail(deployDetail).nondeterministicBuild === true
    );
  } catch {
    return null;
  }
}

export type MintReviewBlockTokenResult = {
  /** The signed, self-bound, scope-stripped block JWT for the review preview. */
  token: string;
  expiresAt: string;
  /** The scopes that SURVIVED the render-only clamp (the block's real capability). */
  scopes: string[];
  /** Forced-SFW: the review mint never reads a color domain. */
  domain: null;
  maxBrowsingLevel: number;
  // Render metadata — SERVER-DERIVED so the preview host's PageBlockHost props are
  // guaranteed to match the token claims (no client-side id reconstruction / drift).
  blockId: string;
  /** Synthetic, non-resolving `pending-<pubreq_…>` — matches the token appId claim. */
  appId: string;
  /** The `pubreq_<ULID>` request id — matches the token appBlockId claim. */
  appBlockId: string;
  /** `page_<pubreq_…>` — matches the token blockInstanceId claim + BLOCK_INIT ids. */
  blockInstanceId: string;
  appName: string;
  /** The pending manifest's declared iframe sandbox (render fidelity). trustTier is
   *  forced 'unverified' at the host → allow-same-origin is dropped regardless. */
  sandbox: string;
  /** The pending manifest's `bootSkeleton` (render fidelity, same reason as
   *  `sandbox`): the app paints its own loading state, so the review host must
   *  stand its veil down exactly as the run page will. Without this a moderator
   *  approved against a presentation the shipped app does not have. */
  bootSkeleton: boolean;
  /**
   * MOD REVIEW SANDBOX "run for real" (#2831) — true iff this token was minted
   * with `runForReal:true` (a mod's consent-gated opt-in to run the unapproved app
   * for real against their OWN account). The host uses it to run the REAL
   * side-effect handlers instead of NACKing; default false → render-only sandbox.
   */
  runForReal: boolean;
  /**
   * The AGGREGATE (session) Buzz ceiling the mod's OWN account can spend across
   * all run-for-real generations of THIS request (`REVIEW_RUN_FOR_REAL_BUZZ_CAP`),
   * surfaced so the consent copy + active banner show the exact enforced number.
   * null on a render-only (runForReal:false) mint.
   */
  buzzCap: number | null;
};

/**
 * MOD REVIEW SANDBOX (#2831) — mint the block token the on-site review preview
 * host (`ReviewPreviewPanel` → `PageBlockHost`) handshakes with, so a PENDING,
 * UN-APPROVED block actually renders inside the mod's review modal.
 *
 * SECURITY (this runs UNAPPROVED, untrusted code with a MOD's session — the crux
 * of the whole feature, so the mint is the first defense layer):
 *   - Resolved by `publishRequestId` (NOT ownership — the mod is not the author).
 *     The router gates the call: moderatorProcedure + enforceAppBlocksFlag + the
 *     mod-only `app-blocks-review-sandbox` flag (identical to previewRequest).
 *   - SELF-BOUND: the token `sub` is the calling MOD's id — every self-bound read
 *     (`*:read:self`) can only ever return the MOD's own data, never the author's.
 *   - SCOPE-STRIPPED: the pending manifest's declared `scopes` are the SOURCE, but
 *     they are clamped through the SAME audited belt the dev-tunnel host mint uses
 *     (`clampDevScopes`) with the STRICTEST allowlist (`REVIEW_MINT_SCOPE_ALLOWLIST`
 *     — render-only) and BOTH spend predicates false (belt-and-suspenders strip of the
 *     spend scope). A manifest that declares `ai:write:budgeted` / `apps:storage:*`
 *     / `buzz:read:self` gets NONE of them — the review JWT can carry only the
 *     render-only survivors.
 *   - FORCED-SFW ceiling + `domain:null` (never reads a request host).
 *   - SYNTHETIC, NON-RESOLVING ids: `appBlockId` = the `pubreq_<ULID>` request id
 *     (an already-recognized `SYNTHETIC_APP_BLOCK_ID_PREFIXES` prefix, so the
 *     best-effort scope-invocation FK-fails and no spend attribution row is forged);
 *     `appId` = the non-resolving `pending-<pubreq_…>` (attribution lookup MISSES).
 *     No `review-` prefix is introduced (mirrors the dev-token pending path).
 *   - SHORT TTL: inherits the dev mint's 4h `dev:true` lifetime.
 * Defense-in-depth continues at the host (`reviewMode` read-only NACKs) and the
 * iframe (forced `trustTier:'unverified'` → opaque origin) — no single layer is
 * load-bearing.
 */
export async function mintReviewBlockToken(opts: {
  publishRequestId: string;
  /** The calling moderator's id — the token `sub` is bound to it (self-bound). */
  modUserId: number;
  /**
   * MOD REVIEW SANDBOX "run for real" (#2831). Default false → the render-only
   * sandbox, BYTE-IDENTICAL to the pre-existing behaviour (render-only allowlist,
   * both spend predicates false, no budget, no run-for-real claim). When true (a
   * mod's EXPLICIT, consent-gated opt-in), the SAME audited clamp belt runs with the
   * wider `REVIEW_RUN_FOR_REAL_MINT_SCOPE_ALLOWLIST` and both spend predicates true, a
   * per-call Buzz budget is attached, and a signed `reviewRunForReal` claim
   * selects the tight aggregate session Buzz cap at runtime. STILL: self-bound to
   * the mod, forced-SFW, money-OUT (`social:tip:self`) excluded, and clamped to
   * (declared ∩ allowlist) — a malicious manifest can never exceed either.
   */
  runForReal?: boolean;
}): Promise<MintReviewBlockTokenResult> {
  const runForReal = opts.runForReal === true;
  const { dbRead } = await import('~/server/db/client');
  const row = await dbRead.appBlockPublishRequest.findUnique({
    where: { id: opts.publishRequestId },
    select: { id: true, status: true, slug: true, manifest: true },
  });
  if (!row) throw new Error(`publish request ${opts.publishRequestId} not found`);
  // Only a PENDING request is previewable — an approved/rejected/withdrawn row has
  // no review preview to mint against (fail-closed, matches previewRequest's remit).
  if (row.status !== 'pending') {
    throw new Error(`publish request ${opts.publishRequestId} is not pending`);
  }

  // Scope SOURCE is the pending request's UN-REVIEWED manifest.scopes (author-
  // controlled, NOT trusted) — clamped DOWN by the render-only belt below. The
  // name/sandbox are render metadata only (never security-load-bearing: trustTier
  // is forced 'unverified' at the host and every side-effect NACKs).
  const manifest = (row.manifest ?? {}) as {
    scopes?: unknown;
    name?: unknown;
    iframe?: { sandbox?: unknown } | null;
    page?: unknown;
  };
  const manifestScopes: string[] = Array.isArray(manifest.scopes)
    ? manifest.scopes.filter((s): s is string => typeof s === 'string')
    : [];
  const manifestName = appDisplayName(manifest, row.slug);
  // 🔴 Carried so the MODERATOR reviews the presentation a user will get. The
  // review preview mounts the real PageBlockHost; without this it rendered the
  // host veil while the approved app will not, i.e. the one person deciding
  // whether to ship it saw a different app. `manifest` is already loaded and
  // already projected for name/sandbox/scopes — the key was simply omitted.
  // Same strict `=== true` as every other read: publisher JSON.
  const manifestBootSkeleton = (manifest as { bootSkeleton?: unknown }).bootSkeleton === true;
  const manifestSandbox =
    manifest.iframe && typeof manifest.iframe.sandbox === 'string'
      ? manifest.iframe.sandbox
      : 'allow-scripts';

  const {
    clampDevScopes,
    signDevScopedPageToken,
    REVIEW_MINT_SCOPE_ALLOWLIST,
    REVIEW_RUN_FOR_REAL_MINT_SCOPE_ALLOWLIST,
    resolveDevBuzzBudget,
    parseManifestBuzzBudget,
    FORCED_SFW_CEILING,
  } = await import('./dev-scoped-mint.service');
  const { REVIEW_RUN_FOR_REAL_BUZZ_CAP } = await import('~/shared/constants/block-scope.constants');

  // The AUDITED clamp belt (SAME function both modes — never fork the clamp).
  //   - render-only (default): render-only allowlist + no spend → the spend scope
  //     is stripped even if the manifest declares it. BYTE-IDENTICAL to the
  //     pre-existing sandbox.
  //   - run-for-real (mod opt-in): the WIDER run-for-real allowlist + spend.
  //     Granted = (manifest DECLARED scopes) ∩ allowlist ∩ (page money-out forbid),
  //     so a malicious manifest declaring extra scopes still gets ONLY declared∩allowlist.
  // NO OAuth ceiling in either mode (a pending app has no OauthClient; passing 0
  // would wrongly strip every non-skip scope — see clampDevScopes doc).
  //
  // 🔴 `runForReal` is passed to BOTH spend predicates, and that is CORRECT here —
  // it is NOT the old overloaded `keyCanSpend` re-conflated under two names. On this
  // call site entitlement and intent genuinely COINCIDE, because `runForReal` IS the
  // moderator's explicit, per-preview, loudly-consented opt-in:
  //   - as ENTITLEMENT: only that opt-in authorises spending the reviewing mod's own
  //     Buzz on UNAPPROVED, untrusted code — without it the mod is not entitled at all;
  //   - as INTENT:      the opt-in is itself the request to spend on THIS mint; there
  //                     is no second, narrower "and also actually spend" signal, and
  //                     inventing one would let a mod opt in and still get a token
  //                     that cannot exercise generation — the whole point of the mode.
  // So this is the one call site that already had #3703's semantics; it merely
  // expressed them through a parameter named for entitlement alone. If a separate
  // per-mint spend request is ever added to the review UI, wire it to
  // `spendRequested` and leave `spendEntitled: runForReal` alone.
  const granted = clampDevScopes({
    scopeSource: manifestScopes,
    oauthAllowed: null,
    spendEntitled: runForReal,
    spendRequested: runForReal,
    allowlist: runForReal ? REVIEW_RUN_FOR_REAL_MINT_SCOPE_ALLOWLIST : REVIEW_MINT_SCOPE_ALLOWLIST,
  });

  // Per-call Buzz budget — ONLY for run-for-real AND only if the spend scope
  // survived the clamp. Resolved from the manifest page's declared per-gen budget,
  // hard-clamped to the dev per-call cap (DEV_BUZZ_BUDGET_CAP inside resolveDevBuzzBudget).
  // The AGGREGATE session ceiling (REVIEW_RUN_FOR_REAL_BUZZ_CAP) is enforced
  // separately at runtime — a per-call budget alone can't bound a looping app.
  const buzzBudget = runForReal
    ? resolveDevBuzzBudget(granted, undefined, parseManifestBuzzBudget(manifest.page))
    : undefined;

  // SIGN — self-bound to the MOD, forced-SFW, domain:null, synthetic non-resolving
  // ids (see the fn doc). `signAppBlockId` = the `pubreq_<ULID>` request id (already
  // a recognized SYNTHETIC_APP_BLOCK_ID_PREFIXES prefix); `signAppId` = the
  // non-resolving `pending-<id>` (mirrors the dev-token pending path — the
  // attribution lookup misses so no spend row can be forged). blockInstanceId
  // matches the host's `page_<pubReqId>` prop so BLOCK_INIT ids line up. No spend →
  // no buzzBudget.
  const result = await signDevScopedPageToken({
    userId: opts.modUserId,
    signBlockId: row.slug,
    signAppId: `pending-${row.id}`,
    signAppBlockId: row.id,
    blockInstanceId: `page_${row.id}`,
    granted,
    buzzBudget,
    reviewRunForReal: runForReal,
  });

  // MINT-TIME AUDIT (mirror the `app-blocks.dev-tunnel.mint` structured event):
  // the forensic record of granting a review token over an un-approved app. NEVER
  // log the token. Fire-and-forget — the audit must never fail the mint.
  const { logToAxiom } = await import('~/server/logging/client');
  logToAxiom(
    {
      name: 'app-blocks.review.mint',
      type: 'info',
      modUserId: opts.modUserId,
      publishRequestId: row.id,
      slug: row.slug,
      scopes: granted,
      // Run-for-real is a PRIVILEGED, money-touching action — record the opt-in
      // (and the enforced budgets) distinctly so the forensic trail shows WHEN a
      // mod ran an unapproved app for real against their own account.
      runForReal,
      buzzBudget: buzzBudget ?? null,
      buzzCap: runForReal ? REVIEW_RUN_FOR_REAL_BUZZ_CAP : null,
    },
    'webhooks'
  );

  return {
    token: result.token,
    expiresAt: result.expiresAt,
    scopes: granted,
    domain: null,
    maxBrowsingLevel: FORCED_SFW_CEILING,
    blockId: row.slug,
    appId: `pending-${row.id}`,
    appBlockId: row.id,
    blockInstanceId: `page_${row.id}`,
    appName: manifestName,
    sandbox: manifestSandbox,
    bootSkeleton: manifestBootSkeleton,
    runForReal,
    buzzCap: runForReal ? REVIEW_RUN_FOR_REAL_BUZZ_CAP : null,
  };
}

/**
 * Best-effort teardown of any review env attached to a publish request. Called
 * from approveRequest/rejectRequest after the decision lands. NEVER throws into
 * the decision path: it reads the stored review sha (if any) + deletes the
 * review k8s resources by label selector, swallowing every error.
 */
export async function teardownReviewForRequest(
  publishRequestId: string,
  /**
   * The preview's detail as read before the caller changed the row. approveRequest passes it:
   * by the time it tears down, markRequestDeployState has cleared the row's detail, and without
   * the sha the shared-server preview would never be unpublished.
   */
  opts: { reviewDetail?: string | null } = {}
): Promise<void> {
  // MOD REVIEW SANDBOX "run for real" (#2831) — drop the DISPOSABLE preview
  // storage schema (`apprev_<pubreq>`) a mod may have created by running the app
  // for real. Runs FIRST, in its OWN try/catch, so a downstream failure (the
  // fallible k8s `deleteReviewResources`, or a missing row) can NEVER skip the
  // DROP and leak the mod's preview data in appsDb. Best-effort + idempotent (IF
  // EXISTS): a request that never used preview storage has no schema to drop, and
  // this NEVER touches the approved app's `app_<slug>` schema. Only needs the
  // publishRequestId (not the row), so it's safe to run before the row lookup.
  try {
    const { AppStorageProvisioner } = await import(
      '~/server/services/apps/storage-provision.service'
    );
    await AppStorageProvisioner.deprovisionReviewPreview({ publishRequestId });
  } catch (previewErr) {
    // eslint-disable-next-line no-console
    console.warn(
      `[teardownReviewForRequest] preview-storage teardown failed (id=${publishRequestId}): ${
        previewErr instanceof Error ? previewErr.message : String(previewErr)
      }`
    );
  }
  try {
    const { dbRead } = await import('~/server/db/client');
    const row = await dbRead.appBlockPublishRequest.findUnique({
      where: { id: publishRequestId },
      select: { slug: true, deployState: true, deployDetail: true },
    });
    if (!row) return;
    // Delete by the review LABEL SELECTOR scoped to this publishRequestId. The
    // selector (civitai.com/review-mode=true,publish-request-id=<id>) only ever
    // matches review resources — a live app carries no review-mode label — so
    // this is safe to call unconditionally (idempotent: deletes nothing if no
    // preview was started). We deliberately do NOT gate on deploy_state being a
    // preview-* value: by the time approveRequest calls this, markRequestDeployState
    // has already flipped the (now approved) row's deploy_state to a production
    // 'building' value, so a deploy_state guard would skip the teardown and leak
    // the review env. The label selector is the real safety boundary.
    const detail = parseReviewDetail(
      opts.reviewDetail !== undefined ? opts.reviewDetail : row.deployDetail
    );
    const { deleteReviewResources } = await import('./apps-pipeline.service');
    await deleteReviewResources({
      slug: row.slug,
      sha: detail.sha ?? '',
      publishRequestId,
      sharedServer: detail.sharedServer,
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[teardownReviewForRequest] best-effort teardown failed (id=${publishRequestId}): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

/**
 * AGENTIC MOD CODE-REVIEW (P1) — best-effort teardown of any ephemeral review
 * AGENT for a publish request, DECOUPLED from the sandbox-preview teardown
 * (audit #1). Called UNCONDITIONALLY on every approve/reject/withdraw — a review
 * agent can be dispatched WITHOUT ever starting a sandbox preview, so gating this
 * on `hadReviewPreview` (as the sandbox teardown is) would leak the agent's k8s
 * objects + a `running` report row + the staged bundle whenever a mod ran only
 * the agent. Idempotent + label/id-scoped, so it is a no-op when nothing matches.
 *
 * Three best-effort steps (order-independent; none throws into the decision path):
 *   1. delete the review-agent Deployment(s)/Service(s) by label selector,
 *   2. flip any still-`running` report row → `torn-down` so a late callback can't
 *      resurrect it (the callback's running-only guard then no-ops),
 *   3. delete the per-review staged bundle object(s) so staged ZIPs don't
 *      accumulate (audit #2).
 * NEVER throws — mirrors teardownReviewForRequest's best-effort contract.
 */
export async function teardownAgentReviewForRequest(publishRequestId: string): Promise<void> {
  try {
    const { dbWrite } = await import('~/server/db/client');
    // Cheap indexed gate: only pay the k8s + MinIO teardown I/O when an agent
    // review actually ran for this request. Agent reviews are dark/rare, so for
    // the many mod decisions that never trigger an agent this is a single
    // indexed read (AppReviewAgentReport is indexed on publish_request_id), not
    // two network round-trips (k8s LIST+DELETE + MinIO LIST+DELETE) on the live
    // approve/reject/withdraw path.
    const existing = await dbWrite.appReviewAgentReport.findFirst({
      where: { publishRequestId },
      select: { id: true },
    });
    if (!existing) return;
    // (1) agent k8s objects. deleteAgentReviewResources is itself best-effort +
    // never-throws; its label selector is scoped to publishRequestId + the
    // review-agent role, so it can only match this review's agent. `slug` is not
    // part of that selector, so no publish-request lookup is needed here.
    const { deleteAgentReviewResources } = await import('./agent-review.service');
    await deleteAgentReviewResources({ slug: '', publishRequestId });
    // (2) flip any running report row → torn-down.
    await dbWrite.appReviewAgentReport.updateMany({
      where: { publishRequestId, status: 'running' },
      data: { status: 'torn-down', completedAt: new Date() },
    });
    // (3) staged bundle cleanup (best-effort; also lifecycle-backstopped in infra).
    const { deleteStagedBundle } = await import('~/utils/bundle-s3');
    await deleteStagedBundle(publishRequestId);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[teardownAgentReviewForRequest] best-effort teardown failed (id=${publishRequestId}): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

/**
 * Delete the DOCUMENT-STORE data moderators wrote while running a request for real — every
 * `rev:<publishRequestId>:<moderatorUid>` namespace (`DocStoreMaintenance.purgeReview`), called right after
 * approve, reject and withdraw. Unconditional: an on-site run-for-real review needs no sandbox
 * preview, so gating on `hadReviewPreview` would leak exactly the data this exists to delete.
 * Requests superseded rather than decided, a purge that fails here, and a write that lands after
 * it are all finished by the sweep (`jobs/sweep-review-storage.ts`).
 *
 * NEVER throws into the decision path. Every outcome is counted
 * (`civitai_app_block_review_storage_cleanup_total`); a failure is also logged.
 */
export async function teardownReviewStorageForRequest(publishRequestId: string): Promise<void> {
  const recordReviewStorageCleanup = (outcome: ReviewStorageCleanupOutcome) =>
    import('~/server/metrics/app-block-runtime.metrics')
      .then((m) => m.recordReviewStorageCleanup(outcome))
      .catch(() => undefined);
  try {
    const { getDocStoreMaintenance } = await import(
      '~/server/services/apps/doc-store-maintenance.instance'
    );
    const { rows } = await getDocStoreMaintenance().purgeReview(publishRequestId);
    await recordReviewStorageCleanup(rows > 0 ? 'purged' : 'nothing');
  } catch (err) {
    const { isDocStoreError } = await import('~/server/services/apps/doc-store.types');
    if (isDocStoreError(err, 'storage_disabled')) {
      // No store connection (or one the store refuses): nothing can have been written
      // through it, and nothing can be deleted through it either. Counted, not logged.
      await recordReviewStorageCleanup('disabled');
      return;
    }
    await recordReviewStorageCleanup('failed');
    // eslint-disable-next-line no-console
    console.warn(
      `[teardownReviewStorageForRequest] review storage cleanup failed (id=${publishRequestId}): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

/**
 * A review build finished for a row that is no longer an active preview: release the build slot
 * it still holds, but only the slot of THAT build: the row's detail must still carry the build's
 * sha (and, when the caller knows it, its `buildStartedAt`), so an old build's callback or watcher
 * can never free the slot a newer build of the same request now holds. Two shapes hold one (see buildSlotHolderWhere): a superseded, withdrawn or
 * decided row still in a building state, and a preview torn down mid-build (no preview, its
 * started-build detail kept). An active pending preview is never touched. Never throws.
 */
export async function releaseSettledBuildSlot(
  publishRequestId: string,
  build: { sha: string; buildStartedAt?: string }
): Promise<void> {
  try {
    if (!/^[0-9a-f]{40}$/.test(build.sha)) return;
    const { dbWrite } = await import('~/server/db/client');
    const where = {
      id: publishRequestId,
      OR: [
        { deployState: { in: [...BUILDING_REVIEW_PREVIEW_STATES] }, status: { not: 'pending' } },
        { deployState: null, deployDetail: { contains: STARTED_REVIEW_BUILD_DETAIL_MARK } },
      ],
      AND: [
        { deployDetail: { contains: `"sha":"${build.sha}"` } },
        ...(build.buildStartedAt
          ? [{ deployDetail: { contains: `"buildStartedAt":"${build.buildStartedAt}"` } }]
          : []),
      ],
    };
    // The common case: nothing to keep. (Every matching detail carries this build's sha, so it
    // is never NULL here and the NOT reads plainly.)
    const { count } = await dbWrite.appBlockPublishRequest.updateMany({
      where: {
        ...where,
        AND: [
          ...where.AND,
          { NOT: { deployDetail: { contains: REVIEW_BUILD_VERIFIED_DETAIL_MARK } } },
        ],
      },
      data: { deployState: null, deployDetail: null, deployUpdatedAt: new Date() },
    });
    if (count > 0) return;
    // A request torn down mid-REBUILD may already have a passed build (the build gate): release
    // the slot and keep only that.
    // primary: the detail read here is written straight back, guarded on its exact value.
    const row = await dbWrite.appBlockPublishRequest.findFirst({
      where,
      select: { deployDetail: true },
    });
    if (!row) return;
    const kept = carriedVerification(row.deployDetail);
    await dbWrite.appBlockPublishRequest.updateMany({
      where: { ...where, AND: [...where.AND, { deployDetail: row.deployDetail }] },
      data: {
        deployState: null,
        deployDetail: kept.verifiedSha ? packReviewDetail(kept) : null,
        deployUpdatedAt: new Date(),
      },
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[releaseSettledBuildSlot] failed (id=${publishRequestId}): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }
}

/** Fire-and-forget queue drain (review-autodeploy.service). Never rejects. */
function drainReviewQueueSoon(): Promise<unknown> {
  return import('./review-autodeploy.service')
    .then((m) => m.drainReviewPreviewQueue())
    .catch(() => undefined);
}

/**
 * Everything that follows a NEW pending request — the moderator alert and the automatic review
 * preview (review-autodeploy.service). Fire-and-forget: nothing it does can fail or delay the
 * submit that created the row.
 */
function announceNewPendingRequest(sub: NewPendingSubmission): void {
  void import('./review-autodeploy.service')
    .then((m) => m.onNewPendingSubmission(sub))
    .catch(() => undefined);
}

/**
 * MANUAL teardown of a single review preview (the mod-facing "Tear down"
 * action + the way to free a slot when the concurrency cap is hit). Distinct
 * from teardownReviewForRequest (fired from approve/reject) in that it ALSO
 * clears the DB preview state so the request returns to the "no preview" state
 * (getReviewStatus → state:null, the active count drops, the UI reverts to
 * "Start preview").
 *
 * Idempotent + label-scoped-per-request (never a broad delete). Only acts on an
 * actual preview (a pending row whose deploy_state is a `preview-*` value); a
 * non-preview / already-cleared / non-pending row is a no-op, NOT an error. The
 * k8s delete is best-effort (errors swallowed) but the DB is cleared regardless,
 * so a stuck row can always be cleared.
 */
export async function teardownPreview(opts: {
  publishRequestId: string;
}): Promise<{ publishRequestId: string; tornDown: boolean }> {
  const { dbRead, dbWrite } = await import('~/server/db/client');
  const row = await dbRead.appBlockPublishRequest.findUnique({
    where: { id: opts.publishRequestId },
    select: { id: true, status: true, deployState: true, deployDetail: true, slug: true },
  });
  if (!row) throw new Error(`publish request ${opts.publishRequestId} not found`);

  const isPreview =
    row.status === 'pending' &&
    typeof row.deployState === 'string' &&
    row.deployState.startsWith('preview-');
  if (!isPreview) return { publishRequestId: row.id, tornDown: false };

  // Best-effort k8s delete, scoped to THIS request by label selector (the
  // per-request selector is the safety boundary — never a broad delete). Swallow
  // k8s errors so a stuck row can always be cleared by the DB write below.
  try {
    const detail = parseReviewDetail(row.deployDetail);
    const { deleteReviewResources } = await import('./apps-pipeline.service');
    await deleteReviewResources({
      slug: row.slug,
      sha: detail.sha ?? '',
      publishRequestId: opts.publishRequestId,
      sharedServer: detail.sharedServer,
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[teardownPreview] best-effort k8s delete failed (id=${opts.publishRequestId}): ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  // Clear the DB regardless of the k8s outcome. Only ever runs when the row was
  // a preview-* state (guarded above), so it can't clobber a production
  // building/live deploy_state.
  if (row.deployState === 'preview-building') {
    // No preview any more (deploy_state null: the UI shows none, and the callback's
    // requireActivePreview writes cannot publish or deploy it), but its build is still running.
    // Only `preview-building`: in `preview-deploying` the build's callback has already run, so
    // nothing would ever release a slot kept here before the stale window.
    // The started-build detail is kept, so the row keeps holding its build slot until the build's
    // callback clears it (releaseSettledBuildSlot) or the stale window passes. deployUpdatedAt is
    // kept, so that window still counts from the build's last state change.
    await dbWrite.appBlockPublishRequest.update({
      where: { id: opts.publishRequestId },
      data: { deployState: null },
    });
  } else {
    // A passed build outlives its preview (the build gate): a torn-down verified request stays
    // reviewable and approvable, so only the verification is kept.
    const kept = carriedVerification(row.deployDetail);
    await dbWrite.appBlockPublishRequest.update({
      where: { id: opts.publishRequestId },
      data: {
        deployState: null,
        deployDetail: kept.verifiedSha ? packReviewDetail(kept) : null,
        deployUpdatedAt: new Date(),
      },
    });
    // A torn-down queued or live preview held no running build; the queue may move on.
    void drainReviewQueueSoon();
  }

  return { publishRequestId: row.id, tornDown: true };
}

export type BackfillPublishRequestParams = {
  slug: string;
  reviewerUserId: number;
  approvalNotes?: string;
};

export type BackfillPublishRequestResult = {
  publishRequestId: string;
  appBlockId: string;
  bundleSha256: string;
  bundleSizeBytes: number;
  fileCount: number;
  forgejoCommitSha: string;
};

/**
 * One-shot W1 migration helper: backfill an `app_block_publish_requests`
 * row for an existing live app whose first version predates the
 * publish-request flow. Pulls the current Forgejo state into a fresh
 * ZIP, uploads it to MinIO, and writes an `status='approved'` row
 * pointed at the live app_blocks entry.
 *
 * After this lands, the next real submitVersion call will diff its
 * bundle against the backfilled bundle's file list, so file_summary
 * change counts are accurate from that point forward.
 *
 * Idempotent at the SHA level — re-running with the same Forgejo HEAD
 * will reuse the existing publish_request if one already exists for
 * this (slug, bundleSha256) pair.
 */
export async function backfillPublishRequest(
  params: BackfillPublishRequestParams
): Promise<BackfillPublishRequestResult> {
  const [{ dbRead, dbWrite }, { newUlid }] = await Promise.all([
    import('~/server/db/client'),
    import('~/server/utils/app-block-ids'),
  ]);
  const { getRepo } = await import('./forgejo.service');

  // Identify the live app row.
  const appBlock = await dbRead.appBlock.findFirst({
    where: { blockId: params.slug },
    select: {
      id: true,
      appId: true,
      manifest: true,
      version: true,
      currentVersionSha: true,
      app: { select: { userId: true } },
    },
  });
  if (!appBlock) {
    throw new Error(`app_blocks row for slug=${params.slug} not found; nothing to backfill`);
  }

  // Pull repo metadata to know the default branch we're snapshotting.
  const repo = await getRepo(params.slug);
  const defaultBranch = repo.default_branch ?? 'main';

  // Reconstruct the bundle from the live repo's default-branch HEAD — same
  // deterministic ZIP build the push-approve path uses (sorted entries +
  // date:new Date(0)) so re-runs with identical repo state produce an identical
  // bundleSha256.
  const bundleBuffer = await reconstructBundleFromForgejo(params.slug, defaultBranch);
  const bundleSha256 = createHash('sha256').update(bundleBuffer).digest('hex');

  // Extract once up-front for consistent file_summary semantics AND the
  // fileCount returned on both the idempotent + fresh paths.
  const { files: fileMetas, manifest } = await extractBundleMetadata(bundleBuffer);
  if (!manifest || typeof manifest !== 'object') {
    throw new Error(`backfilled bundle for ${params.slug} has no valid block.manifest.json`);
  }
  // The repo's block.manifest.json keeps the author's padding; the stored row does not.
  trimManifestStringFields(manifest as Record<string, unknown>);

  // Idempotency: if a publish_request for this exact (slug, sha) already
  // exists, return it instead of inserting a duplicate.
  const existing = await dbRead.appBlockPublishRequest.findFirst({
    where: { slug: params.slug, bundleSha256 },
    select: { id: true, appBlockId: true, bundleSizeBytes: true },
  });
  if (existing) {
    return {
      publishRequestId: existing.id,
      appBlockId: existing.appBlockId ?? appBlock.id,
      bundleSha256,
      bundleSizeBytes: Number(existing.bundleSizeBytes),
      fileCount: fileMetas.length,
      forgejoCommitSha: appBlock.currentVersionSha ?? '',
    };
  }

  // Upload to MinIO. Reuses the storeBundle helper via dynamic import.
  const { PutObjectCommand } = await import('@aws-sdk/client-s3');
  const { bundleKey, getBundleBucket, getBundleS3Client } = await import('~/utils/bundle-s3');
  const key = bundleKey(bundleSha256);
  await getBundleS3Client().send(
    new PutObjectCommand({
      Bucket: getBundleBucket(),
      Key: key,
      Body: bundleBuffer,
      ContentType: 'application/zip',
      Metadata: { sha256: bundleSha256, backfilled: 'true' },
    })
  );

  // Synthetic file_summary: first-version style (everything 'added') since
  // there's no prior approved publish_request to diff against.
  const fileSummary: FileSummary = {
    files: fileMetas,
    added: fileMetas.map((f) => f.path).sort(),
    removed: [],
    changed: [],
  };
  const manifestDiffSummary: ManifestDiffSummary = {
    kind: 'first-version',
    fields: Object.keys(manifest as Record<string, unknown>).sort(),
  };

  // Owner attribution from the OauthClient.userId — the original owner of
  // the live app. Reviewer is the mod running the backfill.
  const ownerUserId = appBlock.app.userId;
  const version = appBlock.version ?? '0.0.0-backfill';

  const publishRequestId = `pubreq_${newUlid()}`;
  await dbWrite.appBlockPublishRequest.create({
    data: {
      id: publishRequestId,
      appBlockId: appBlock.id,
      slug: params.slug,
      submittedByUserId: ownerUserId,
      version,
      manifest: manifest as object,
      bundleKey: key,
      bundleSha256,
      bundleSizeBytes: BigInt(bundleBuffer.length),
      fileSummary: fileSummary as object,
      manifestDiffSummary: manifestDiffSummary as object,
      status: 'approved',
      reviewedByUserId: params.reviewerUserId,
      reviewedAt: new Date(),
      approvalNotes:
        params.approvalNotes ??
        `Backfilled W1 migration from existing deployment at ${
          appBlock.currentVersionSha ?? '(unknown sha)'
        }`,
      forgejoCommitSha: appBlock.currentVersionSha ?? bundleSha256,
    },
  });

  return {
    publishRequestId,
    appBlockId: appBlock.id,
    bundleSha256,
    bundleSizeBytes: bundleBuffer.length,
    fileCount: fileMetas.length,
    forgejoCommitSha: appBlock.currentVersionSha ?? '',
  };
}

/**
 * F-E E5 — MOD review: derive the submitted bundle's screenshots for a publish
 * request so the reviewer can SEE the publisher-supplied images before approval
 * (publisher images = an abuse vector → must be reviewed). Re-fetches the stored
 * bundle from MinIO and re-runs `extractScreenshots` (the SAME caps / magic-byte
 * / name validation as submit), returning each as a base64 data URL so the
 * review modal can render plain <img> without a separate public route (the
 * pending app isn't approved → it has no public screenshot URLs yet).
 *
 * Mod-only at the router layer. Returns [] for a request whose bundle has no
 * `screenshots/` dir. The data URLs are bounded by MAX_SCREENSHOT_SIZE_BYTES *
 * MAX_SCREENSHOTS (≈16 MiB worst case) — acceptable for a single mod request.
 */
export type ReviewScreenshot = {
  index: number;
  contentType: string;
  dataUrl: string;
};

export async function getPublishRequestScreenshots(opts: {
  publishRequestId: string;
}): Promise<ReviewScreenshot[]> {
  const { dbRead } = await import('~/server/db/client');
  const row = await dbRead.appBlockPublishRequest.findUnique({
    where: { id: opts.publishRequestId },
    select: { id: true, bundleKey: true, slug: true, forgejoCommitSha: true },
  });
  if (!row) throw new Error(`publish request ${opts.publishRequestId} not found`);
  // PUSH-ORIGINATED requests (git-push webhook) carry an empty bundleKey — the
  // reviewable artifact is the Forgejo repo at forgejoCommitSha. Reconstruct the
  // bundle from there (as approveRequest does) instead of issuing an S3
  // GetObject with an empty Key, which throws "Empty value provided for input
  // HTTP label: Key". A row with neither pointer is unexpected → no screenshots.
  if (!row.bundleKey && !row.forgejoCommitSha) return [];
  const bundleBuffer = await readRequestBundle(row);
  const screenshots = await extractScreenshots(bundleBuffer);
  return screenshots.map((s) => ({
    index: s.index,
    contentType: s.contentType,
    dataUrl: `data:${s.contentType};base64,${s.content.toString('base64')}`,
  }));
}

/**
 * Re-fetch the file CONTENTS of the previous APPROVED version's bundle for a
 * slug, excluding a given publish-request id (so a re-review of an already-
 * approved row diffs against the version BEFORE it, not itself). Returns null on
 * a first version (no prior approved row) or a prior row with no fetchable
 * bundle (empty bundleKey + no forgejoCommitSha — shouldn't happen for an
 * approved row, but handled defensively → treated as first-version).
 *
 * Unlike getPreviousApprovedState (which reads only the stored path+sha
 * fileSummary), the line diff needs the actual bytes, so this GETs the prior
 * bundle from MinIO (ZIP path) or reconstructs it from Forgejo (push path).
 */
export async function getPreviousApprovedFiles(
  slug: string,
  excludePublishRequestId?: string,
  /**
   * The client the approved row is read from: the replica unless given. A caller that builds on
   * the approved version (the staff on-behalf submit) passes the primary, so a version approved a
   * moment ago is not missed.
   */
  db?: Pick<typeof DbReadClient, 'appBlockPublishRequest'>
): Promise<Array<{ path: string; content: Buffer }> | null> {
  const client = db ?? (await import('~/server/db/client')).dbRead;
  const prior = await client.appBlockPublishRequest.findFirst({
    where: {
      slug,
      status: 'approved',
      ...(excludePublishRequestId ? { NOT: { id: excludePublishRequestId } } : {}),
    },
    orderBy: { reviewedAt: 'desc' },
    select: { id: true, bundleKey: true, slug: true, forgejoCommitSha: true },
  });
  if (!prior) return null;
  if (!prior.bundleKey && !prior.forgejoCommitSha) return null;
  return extractBundleFilesFromBuffer(await readRequestBundle(prior));
}

/**
 * MOD review: compute the per-file UNIFIED LINE diff between a publish request's
 * pending bundle and the previous approved version, so the reviewer can read the
 * actual code change in the modal (closing the "see exactly what changed" gap —
 * the file/manifest summaries only show WHICH files changed).
 *
 * Re-fetches the pending bundle (MinIO ZIP path or Forgejo push path, mirroring
 * getPublishRequestScreenshots) + the previous approved bundle's bytes, then
 * runs the pure, bounded computeBundleLineDiff. Binary / oversized / huge-diff
 * files are explicitly marked elided (never inlined) so the UI labels them with
 * the reason instead of rendering them. First version ⇒ every file is a
 * whole-file add.
 *
 * Mod-only at the router layer.
 */
export async function getPublishRequestDiff(opts: {
  publishRequestId: string;
}): Promise<BundleLineDiff> {
  return diffPendingBundle(opts.publishRequestId, await loadPendingBundle(opts.publishRequestId));
}

/**
 * The line diff of a pending bundle already loaded with {@link loadPendingBundle}, so a caller
 * that also reads the files (the review agent chat) extracts the bundle once.
 */
export async function diffPendingBundle(
  publishRequestId: string,
  pending: PendingBundle
): Promise<BundleLineDiff> {
  // A row with neither bundle pointer is unexpected → no diffable artifact.
  if (!pending.files) return { files: [], truncated: false };
  // Diff against the version BEFORE this row (exclude self so re-reviewing an
  // approved row doesn't compare it to itself → an all-empty diff).
  const previousFiles = await getPreviousApprovedFiles(pending.slug, publishRequestId);
  return computeBundleLineDiff(pending.files, previousFiles);
}

/**
 * What a hosted version changed, for its release notes: the stored manifest and file summaries
 * plus the line diff against the previous approved bundle. `null` for a first version, or before
 * a push row's diff has been filled in. `bundleBuffer` saves re-reading a bundle the caller holds.
 */
export async function loadBlockReleaseNotesDiff(
  publishRequestId: string,
  opts: { bundleBuffer?: Buffer } = {}
): Promise<ReleaseNotesDiff | null> {
  const { dbWrite } = await import('~/server/db/client');
  // primary: runs right after the submit (or the push enrichment) wrote the row.
  const row = await dbWrite.appBlockPublishRequest.findUnique({
    where: { id: publishRequestId },
    select: {
      id: true,
      slug: true,
      bundleKey: true,
      forgejoCommitSha: true,
      fileSummary: true,
      manifestDiffSummary: true,
    },
  });
  const manifestDiff = row?.manifestDiffSummary as ManifestDiffSummary | null | undefined;
  if (!row || manifestDiff?.kind !== 'update') return null;
  const fileSummary = row.fileSummary as Partial<FileSummary> | null;
  const bundle =
    opts.bundleBuffer ??
    (row.bundleKey || row.forgejoCommitSha ? await readRequestBundle(row) : null);
  const files = bundle ? await extractBundleFilesFromBuffer(bundle) : null;
  const previous = files ? await getPreviousApprovedFiles(row.slug, row.id, dbWrite) : null;
  return {
    manifest: manifestDiff,
    files: fileSummary
      ? {
          added: fileSummary.added ?? [],
          removed: fileSummary.removed ?? [],
          changed: fileSummary.changed ?? [],
        }
      : null,
    lineDiff: files && previous ? computeBundleLineDiff(files, previous) : null,
  };
}

/** Whether a bundle file is binary, by the same rule the line diff elides binaries with. */
export function isBinaryBundleFile(path: string, content: Buffer): boolean {
  return isBinaryExtension(path) || looksBinary(content);
}

export type PendingBundle = {
  slug: string;
  files: Array<{ path: string; content: Buffer }> | null;
};

/**
 * A publish request's pending bundle, extracted (same caps as the diff, `readZipEntryCapped`).
 * PUSH-ORIGINATED requests carry an empty bundleKey, so they are reconstructed from Forgejo at
 * the pushed sha (as approveRequest does). `files` is null for a row with neither pointer.
 */
export async function loadPendingBundle(publishRequestId: string): Promise<PendingBundle> {
  const { dbRead } = await import('~/server/db/client');
  const row = await dbRead.appBlockPublishRequest.findUnique({
    where: { id: publishRequestId },
    select: { id: true, bundleKey: true, slug: true, forgejoCommitSha: true },
  });
  if (!row) throw new Error(`publish request ${publishRequestId} not found`);
  if (!row.bundleKey && !row.forgejoCommitSha) return { slug: row.slug, files: null };
  return {
    slug: row.slug,
    files: await extractBundleFilesFromBuffer(await readRequestBundle(row)),
  };
}

export type RejectRequestParams = {
  publishRequestId: string;
  reviewerUserId: number;
  rejectionReason: string;
};

/**
 * Reject a pending publish request. Reason is required and shown to the
 * dev inline on /apps/my-submissions.
 */
export async function rejectRequest(params: RejectRequestParams): Promise<void> {
  const { dbRead, dbWrite } = await import('~/server/db/client');
  const reason = params.rejectionReason.trim();
  if (reason.length < PUBLISH_REJECTION_REASON_MIN) {
    throw new Error(`rejection reason must be at least ${PUBLISH_REJECTION_REASON_MIN} characters`);
  }
  if (reason.length > PUBLISH_REJECTION_REASON_MAX) {
    throw new Error(`rejection reason must be at most ${PUBLISH_REJECTION_REASON_MAX} characters`);
  }

  const row = await dbRead.appBlockPublishRequest.findUnique({
    where: { id: params.publishRequestId },
    // deployState (#2831): only fire the review teardown if a preview was started.
    // slug/version/manifest/submittedByUserId feed the POST-COMMIT submitter
    // notification (best-effort; see below).
    select: {
      id: true,
      status: true,
      deployState: true,
      slug: true,
      version: true,
      manifest: true,
      submittedByUserId: true,
      // A staff on-behalf submit (`fileSummary.onBehalf`) also notifies the app's owner.
      fileSummary: true,
    },
  });
  if (!row) throw new Error(`publish request ${params.publishRequestId} not found`);
  if (row.status !== 'pending') {
    throw new Error(`cannot reject a request in status ${row.status}`);
  }
  // A staff on-behalf submit also notifies the app's owner: the owner NOW, read with the decision.
  const currentOwnerUserId = readOnBehalf(row.fileSummary)
    ? await currentAppOwner(row.slug).catch((err: unknown) => {
        // eslint-disable-next-line no-console
        console.warn(
          `[rejectRequest] current owner not read (id=${params.publishRequestId}); the recorded ` +
            `owner is notified: ${err instanceof Error ? err.message : String(err)}`
        );
        return undefined;
      })
    : undefined;
  const hadReviewPreview =
    typeof row.deployState === 'string' && row.deployState.startsWith('preview-');

  // Compare-and-set on `pending`: a version its author replaced with a newer submission (or
  // withdrew) after the read above is never rejected, and nothing below runs for it.
  const { count: rejected } = await dbWrite.appBlockPublishRequest.updateMany({
    where: { id: row.id, status: 'pending' },
    data: {
      status: 'rejected',
      reviewedByUserId: params.reviewerUserId,
      reviewedAt: new Date(),
      rejectionReason: reason,
    },
  });
  if (rejected !== 1) throw new Error(NO_LONGER_PENDING_REFUSAL);

  // 🔴 A REJECT DELIBERATELY DOES **NOT** DELETE THE PRE-APPROVAL DRAFT LISTING.
  //
  // It used to (`deleteOnsiteDraftListingForSlug`, released the slug + dropped the
  // unreviewed media, mirroring the off-site `closeTerminalListing` draft branch). That
  // made a FIRST-version reject destructive in a way reviewers could not see: rejecting a
  // first-time developer for a fixable problem — a missing screenshot was the reported
  // case — deleted the store listing they had built AND released the slug they chose for
  // anyone else to take. Reject is the only "please fix this" signal the review path has
  // (there is no `changes-requested` outcome), so the destructive branch fired precisely
  // on the fixable cases it should not have. See clawgate #302 / ClickUp 868kuam02.
  //
  // Keeping the draft is what makes a re-submit whole: `submitVersion`'s pre-check REUSES
  // an existing on-site pre-approval draft for the slug, OWNER-SCOPED
  // (`userId === submittedByUserId`), so the rejected developer fixes the problem,
  // re-submits, and lands on the same listing with its media intact. Neither submit
  // pre-check blocks them — the rejected request is no longer `pending`, and no listing
  // review is open.
  //
  // The destructive action did not disappear, it became EXPLICIT: `purgeListing` now
  // accepts an on-site ORPHAN DRAFT, so a mod who genuinely wants the slug and media gone
  // ("this app is not welcome") purges it deliberately, with a required reason and an
  // audit event — instead of it happening as an invisible side-effect of every reject.
  //
  // `withdrawRequest` KEEPS its delete: that is the developer's own act of abandoning the
  // submission, so releasing their slug is what they asked for.
  //
  // ⚠ KNOWN AND NOT FIXED HERE: the OFF-SITE reject still deletes its draft
  // (`offsite-listing.service.ts` → `closeTerminalListing`'s `draft` branch). Every word of
  // the argument above applies there verbatim — `rejectExternalRequest` is that reviewer's
  // only rejection verb too — so an off-site developer rejected over a fixable problem still
  // loses their listing and their slug. That is scope, not a justification for the
  // divergence, and it is the obvious follow-up.
  //
  // ⚠ ALSO KNOWN: a reused draft keeps the scalars minted from the REJECTED manifest until the
  // re-submit is approved. `submitVersion`'s reuse branch writes nothing, so if name/tagline/
  // description/category/contentRating changed between the two submits, `/apps/mine` shows the
  // old copy for the re-review window. Bounded and cosmetic — `approveRequest`'s draft→approved
  // transition re-syncs every manifest-governed scalar and re-floors the rating, so the
  // APPROVED card is correct, and the asset-attach path does not gate on the listing's
  // `contentRating`, so a stale rating is NOT an NSFW-gate bypass.

  // MOD REVIEW SANDBOX (#2831) — tear down any review env the mod spun up.
  // Best-effort + non-blocking: the reject has landed, so a teardown failure
  // must never affect the outcome. Gated on a preview actually having been
  // started so the common no-preview reject does zero extra work.
  if (hadReviewPreview) void teardownReviewForRequest(row.id);
  // AGENTIC REVIEW (P1, audit #1) — tear down any review AGENT UNCONDITIONALLY
  // (an agent can run without a sandbox preview). Idempotent no-op otherwise.
  void teardownAgentReviewForRequest(row.id);
  // Review document-store data — unconditional too (an on-site run needs no preview).
  void teardownReviewStorageForRequest(row.id);
  closeStorageMigrationRunsOf(row.id);

  // POST-COMMIT, best-effort — notify the submitting developer their block was NOT
  // approved, carrying the (already-trimmed) moderator reason so it shows inline on
  // /apps/my-submissions. Runs AFTER the status flip to 'rejected' commits (a reject
  // that throws above — bad reason length, non-pending row — never reaches here → no
  // notification). Wrapped so a notification failure can NEVER fail the reject.
  // Keyed by the request id for idempotency.
  const rejectManifest =
    row.manifest && typeof row.manifest === 'object'
      ? (row.manifest as Record<string, unknown>)
      : {};
  // A rejected STAFF SUBMIT ON THE OWNER'S BEHALF withdraws the platform update it carried, so
  // the owner's checkout is no longer offered it. Before the notifications, which say whether it
  // was withdrawn.
  const onBehalf = readOnBehalf(row.fileSummary);
  const updateWithdrawn = onBehalf
    ? await withdrawRejectedPlatformUpdate({
        platformUpdateId: onBehalf.platformUpdateId,
        reviewerUserId: params.reviewerUserId,
        publishRequestId: params.publishRequestId,
      })
    : false;
  await notifyReviewOutcome({
    outcome: 'rejected',
    publishRequestId: params.publishRequestId,
    submittedByUserId: row.submittedByUserId,
    fileSummary: row.fileSummary,
    currentOwnerUserId,
    updateWithdrawn,
    attribution: { kind: 'moderator', requestId: params.publishRequestId },
    details: {
      slug: row.slug,
      name: typeof rejectManifest.name === 'string' ? rejectManifest.name : null,
      version: row.version,
      reason,
    },
  });
}

/**
 * Withdraws the platform update a rejected on-behalf request carried. `true` when it is withdrawn
 * (now or already); `false` when it could not be (an approved version shipped it already, or the
 * table is unavailable).
 */
async function withdrawRejectedPlatformUpdate(args: {
  platformUpdateId: string;
  reviewerUserId: number;
  publishRequestId: string;
}): Promise<boolean> {
  try {
    await supersedePlatformUpdate({ staffUserId: args.reviewerUserId, id: args.platformUpdateId });
    return true;
  } catch (err) {
    // eslint-disable-next-line no-console
    console.warn(
      `[rejectRequest] platform update ${args.platformUpdateId} not withdrawn ` +
        `(id=${args.publishRequestId}); reject stands: ` +
        (err instanceof Error ? err.message : String(err))
    );
    return false;
  }
}

/**
 * The app's owner now, resolved as `submitVersion` and `approveRequest` resolve it
 * (`AppBlock.app.userId`, through the listing's canonical owner); `undefined` when the app or its
 * owner is not found.
 */
async function currentAppOwner(slug: string): Promise<number | undefined> {
  const { dbRead } = await import('~/server/db/client');
  const block = await dbRead.appBlock.findFirst({
    where: { blockId: slug },
    select: { id: true, app: { select: { userId: true } } },
  });
  if (!block) return undefined;
  return resolveAppTermsOwner(block.id, block.app?.userId);
}

/**
 * Notifies the submitter and, for an on-behalf request, the owner as of the decision, not the one
 * recorded at submit (ownership may have transferred; the recorded one only when the current was
 * not read). Best-effort.
 */
async function notifyReviewOutcome(args: {
  outcome: 'approved' | 'rejected';
  publishRequestId: string;
  submittedByUserId: number;
  fileSummary: unknown;
  /** The app's owner at the decision; `undefined` when it was not read. */
  currentOwnerUserId: number | undefined;
  /** A reject only: the platform update the on-behalf request carried was withdrawn. */
  updateWithdrawn?: boolean;
  attribution: AppReviewAttribution;
  details: AppBlockModerationNotificationDetails;
}): Promise<void> {
  const fn = args.outcome === 'approved' ? 'approveRequest' : 'rejectRequest';
  const verb = args.outcome === 'approved' ? 'approve' : 'reject';
  const send = async (
    who: string,
    opts: Parameters<typeof notifyAppBlockSubmitter>[0]
  ): Promise<void> => {
    try {
      await notifyAppBlockSubmitter(opts);
    } catch (err) {
      // eslint-disable-next-line no-console
      console.warn(
        `[${fn}] ${who} notification failed (id=${args.publishRequestId}); ` +
          `${verb} stands: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  };

  const submitterType = args.outcome === 'approved' ? 'app-block-approved' : 'app-block-rejected';
  await send('submitter', {
    type: submitterType,
    userId: args.submittedByUserId,
    key: `${submitterType}:${args.publishRequestId}`,
    attribution: args.attribution,
    details: args.details,
  });

  const onBehalf = readOnBehalf(args.fileSummary);
  if (!onBehalf) return;
  // After an ownership transfer the recorded owner is the former one: only the current is told.
  const ownerUserId = args.currentOwnerUserId ?? onBehalf.ownerUserId;
  if (ownerUserId === args.submittedByUserId) return;
  const ownerType =
    args.outcome === 'approved' ? 'app-platform-update-approved' : 'app-platform-update-rejected';
  await send('owner', {
    type: ownerType,
    userId: ownerUserId,
    key: `${ownerType}:${args.publishRequestId}`,
    attribution: args.attribution,
    details: {
      ...args.details,
      updateId: onBehalf.platformUpdateId,
      byUsername: onBehalf.staffUsername ?? 'Civitai staff',
      ...(args.updateWithdrawn ? { updateWithdrawn: true } : {}),
    },
  });
}
