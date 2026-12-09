import {
  Accordion,
  ActionIcon,
  Alert,
  Anchor,
  Badge,
  Button,
  Card,
  Code,
  Group,
  Loader,
  Modal,
  NumberInput,
  ScrollArea,
  Select,
  SimpleGrid,
  Stack,
  Switch,
  Text,
  ThemeIcon,
} from '@mantine/core';
import { Menu, Tooltip } from '~/components/MantineOverlays';
import type { ListingReviewMedia } from '~/server/services/blocks/app-listing.service';
import { ReviewActionBar } from '~/components/Apps/ReviewActionBar';
import {
  IconAdjustmentsAlt,
  IconAlertTriangle,
  IconChartBar,
  IconCheck,
  IconCoin,
  IconDots,
  IconExternalLink,
  IconInfoCircle,
  IconKey,
  IconLayoutGrid,
  IconLock,
  IconRefresh,
  IconShieldLock,
  IconWindow,
  IconX,
} from '@tabler/icons-react';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import { AgentReviewPanel, isOnsiteReviewRequest } from '~/components/Apps/AgentReviewPanel';
import { AgentFindingsCard } from '~/components/Apps/AgentFindingsCard';
import { ReviewBlockPreviewHost } from '~/components/Apps/ReviewBlockPreviewHost';
import { groupBlockScopes, PERMISSION_GROUP_LABELS } from '~/components/Apps/listingPermissions';
import { SensitiveScopeBadge } from '~/components/Apps/SensitiveScopeBadge';
import type { ReviewSubmitterChip, ReviewUserChip } from '~/components/Apps/unifiedReviewRow';
import {
  compactRelativeTime,
  REVIEW_RELATIVE_TICK_MS,
  useNowTick,
} from '~/components/Apps/reviewRelativeTime';
import { useReviewPreview } from '~/components/Apps/useReviewPreview';
import type { ReviewBuildGate } from '~/shared/constants/app-review-build-gate';
import { reviewProvenanceLines } from '~/components/Apps/reviewSourceProvenance';
import { reviewOnBehalfLine } from '~/components/Apps/reviewOnBehalf';
import { reviewSdkFloorLines } from '~/components/Apps/reviewSdkFloor';
import { reviewPlatformUpdatesLines } from '~/components/Apps/reviewPlatformUpdates';
import type { ReviewSourceProvenance } from '~/server/schema/blocks/actions-run-source.schema';
import { PREVIEW_CHIP_COLORS, previewChipState } from '~/components/Apps/reviewQueueSignals';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import {
  FileDiffEntry,
  FileListPreview,
  ManifestDiffPreview,
  type FileLineDiff,
} from '~/components/Apps/reviewDiffPanels';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type {
  RegistryExportDiff,
  StorageExtensionsDiff,
} from '~/shared/constants/block-storage.constants';
import {
  parseManifestAnalytics,
  type DeclaredEventProperty,
} from '~/shared/constants/block-analytics.constants';
import { parseManifestGoods } from '~/shared/constants/block-goods.constants';
import { numberWithCommas } from '~/utils/number-helpers';
import {
  isSensitiveBlockScope,
  resolvePerCallBuzzBudget,
} from '~/shared/constants/block-scope.constants';
import { PASS_THROUGH_MAX_BUZZ } from '~/server/schema/blocks/workflow.schema';
import {
  MARKETPLACE_CATEGORIES,
  MARKETPLACE_CATEGORY_LABELS,
  marketplaceCategoryLabel,
  type MarketplaceCategory,
} from '~/server/services/blocks/marketplace-categories.constants';
import { offsiteContentRatingLabel } from '~/shared/constants/browsingLevel.constants';
import type { FloorAsset } from '~/shared/utils/listing-publish-floor';
import {
  bootCheckUnavailable,
  BOOT_CHECK_UNAVAILABLE_NOTICE,
  reviewBootCheckSummary,
  type ReviewBootCheckSummary,
} from '~/shared/utils/review-boot-check';
import {
  SCOPE_DESCRIPTIONS,
  SLOT_DESCRIPTIONS,
} from '~/server/services/blocks/scope-descriptions.constants';
import { ReleaseNotesReviewCard } from '~/components/Apps/ReleaseNotesReviewCard';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

/**
 * On-site (App Block) moderator review modal — extracted from `src/pages/apps/review.tsx`
 * so it (and its manifest/diff/preview sub-panels) can be imported into a browser
 * (jsdom) test WITHOUT pulling the page's `getServerSideProps`/`createServerSideProps`
 * tRPC-server graph. This mirrors the #3154 extraction of the diff panels to
 * `reviewDiffPanels.tsx` for the same reason. The sibling off-site modal is
 * `OffsiteReviewModal` in `OffsiteReviewQueue.tsx`.
 *
 * Everything here is server-graph-free: the only `~/server/...` imports are pure
 * constant tables (`scope-descriptions.constants`, `marketplace-categories.constants`)
 * and a zod-only schema (`offsite-moderation.schema`) — none touch Prisma/tRPC server
 * code. `review.tsx` imports these types/helpers + `OnsiteReviewModal` back and mounts
 * it exactly as before (zero behaviour change).
 */

export type ManifestDiffSummary = (
  | { kind: 'first-version'; fields: string[] }
  | {
      kind: 'update';
      added: string[];
      removed: string[];
      changed: Array<{ field: string; from: unknown; to: unknown }>;
    }
) & { registryExports?: RegistryExportDiff; storageExtensions?: StorageExtensionsDiff };

export type FileSummary = {
  files: Array<{ path: string; sha256: string; sizeBytes: number }>;
  added: string[];
  removed: string[];
  changed: string[];
};

export type ReviewedRequestCommon = {
  id: string;
  appBlockId: string | null;
  slug: string;
  /** Pending rows: open review holds on the app (`listPendingRequests`); null = unreadable. */
  openHoldCount?: number | null;
  version: string;
  submittedAt: string | Date;
  bundleSizeBytes: string;
  bundleSha256: string;
  manifest: unknown;
  fileSummary: unknown;
  manifestDiffSummary: unknown;
  reviewRepoUrl: string;
  // PUSH-ORIGINATED requests (git-push, empty bundle) have no review-org
  // snapshot — this links the mod to the canonical repo at the exact pushed sha.
  pushCommitUrl?: string | null;
  /** The client's claimed commit and the checked GitHub Actions run, as two separate facts.
   *  Set by the pending list and the single-request read; absent elsewhere (renders nothing). */
  sourceProvenance?: ReviewSourceProvenance | null;
  submittedBy: ReviewUserChip;
  /** Lifetime store opens for this app's listing, joined on slug by the list/detail
   *  reads. Optional so a fixture need not spell it; `undefined` is "unknown", which the
   *  queue renders identically to a null listing. */
  playCount?: number | null;
  /** CDN URLs for the app's store listing media, joined on slug by the same reads. */
  iconUrl?: string | null;
  coverUrl?: string | null;
  /** The same media with levels, plus the civitai.red overrides, for the review's reveal. */
  reviewMedia?: ListingReviewMedia | null;
  /** Id of the slug-joined store listing; `null` when the request has none of its own. */
  appListingId?: string | null;
  /** Set when approving re-rates a listing from its imagery, starting from `declared`. */
  approveRating?: { listingId: string; declared: string | null } | null;
  /** Icon / cover the listing this approve publishes lacks; non-empty ⇒ the server refuses Approve. */
  approveFloorMissing?: FloorAsset[];
  /** The review boot check's result + mode (pending list + single read); null = no check
   *  recorded. Approve is refused on the app's boot-check hold or on a recorded enforced failure
   *  (`bootCheckOverrideMissing`); one written override reason passes both. */
  previewBootCheck?: ReviewBootCheckSummary | null;
  /** Under a current `enforce` flag, a pending request with no enforced pass ("not run"). */
  previewBootCheckUnverified?: boolean;
  /**
   * The build gate (pending list + single read): Approve is offered only when `verified`, and the
   * server refuses it otherwise. Absent on decided rows and in older payloads.
   */
  buildGate?: ReviewBuildGate | null;
};

export type PendingRequest = ReviewedRequestCommon;

export type ApprovedRequest = ReviewedRequestCommon & {
  reviewedAt: string | Date | null;
  approvalNotes: string | null;
  reviewedBy: ReviewSubmitterChip;
  /** Build/deploy lifecycle for the approved version — `null` means either a
   *  legacy pre-feature row OR the STRANDED case (approved, but the build never
   *  started). Selected by `listApprovedRequests`; optional so older callers /
   *  fixtures that omit it still typecheck. `deployDetail` is deliberately absent:
   *  it carries the app's build-log excerpt, which moderator reads never select. */
  deployState?: string | null;
  deployUpdatedAt?: string | Date | null;
};

export type RejectedRequest = ReviewedRequestCommon & {
  reviewedAt: string | Date | null;
  rejectionReason: string | null;
  reviewedBy: ReviewSubmitterChip;
};

export type AnyRequest = PendingRequest | ApprovedRequest | RejectedRequest;

/** The review-modal display mode. Structurally identical to the review page's
 *  `TabValue` (they share the same literal union), so the page's `selected.mode`
 *  is assignable to this without importing from the page module. */
export type OnsiteReviewMode = 'pending' | 'approved' | 'rejected' | 'reports';

export type OnsiteReviewSelection = { request: AnyRequest; mode: OnsiteReviewMode } | null;

export function formatBytes(s: string): string {
  const n = Number(s);
  if (!Number.isFinite(n)) return s;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KiB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MiB`;
}

/** `1:05` / `0:42` — the building counter. */
export function formatElapsed(totalSeconds: number): string {
  const m = Math.floor(totalSeconds / 60);
  const sec = totalSeconds % 60;
  return `${m}:${sec.toString().padStart(2, '0')}`;
}

/*
  🔴 `formatDate` IS GONE, NOT MOVED. Its only two callers were the submitter line and the
  decision alert's "· {date}", and both now render `ReviewRelativeTime` — a compact age with
  the exact instant kept on `title` + `<time datetime>`. Leaving an exported formatter with
  no callers is an invitation to re-introduce an absolute timestamp on one of these surfaces
  and not the other. `~/utils/date-helpers` has the app-wide one if a caller genuinely needs
  it.
*/

/**
 * A timestamp shown as a COMPACT RELATIVE AGE with the exact instant kept on hover and
 * exposed to a screen reader via `<time dateTime>`/`title`.
 *
 * 🔴 ONE LADDER FOR THE WHOLE `~/components/Apps` TREE — `compactRelativeTime`, whose own
 * docstring records that a SECOND ladder in this directory was deleted for drifting (it
 * stopped at days where this reads `1w`, and read the clock itself, so it needed faked
 * timers to test). Do not write a third, and do not reach for `DaysFromNow`: that renders
 * dayjs's long phrase, which is the width these surfaces exist to give back.
 *
 * 🔴 THE ABSOLUTE TIME IS KEPT, NOT REPLACED. "3h ago" is what a mod triaging a queue
 * needs; the exact instant is what a moderation DECISION RECORD needs, and a review page is
 * both. `UnifiedReviewList`'s age cell does exactly this, so the two surfaces agree.
 */
export function ReviewRelativeTime({
  value,
  now,
  testId,
}: {
  value: string | Date | null | undefined;
  /** Injected so every rung is reachable in a test without faking timers. */
  now: Date;
  testId?: string;
}) {
  if (!value) {
    return (
      <Text span size="xs" c="dimmed" data-testid={testId}>
        —
      </Text>
    );
  }
  const date = typeof value === 'string' ? new Date(value) : value;
  const valid = Number.isFinite(date.getTime());
  return (
    <Text span size="xs" c="dimmed">
      <time
        dateTime={valid ? date.toISOString() : undefined}
        title={valid ? date.toLocaleString() : undefined}
        data-testid={testId}
      >
        {compactRelativeTime(date, now)}
      </time>
    </Text>
  );
}

/**
 * Submitter identity + age + bundle size for one review — the line directly under the
 * page/modal title.
 *
 * 🔴 THE SAME `UserAvatar` THE QUEUE RENDERS, with the same props
 * (`size="sm" withUsername linkToProfile`), so the submitter reads identically on the list
 * and on the submission. The queue's cell is `UnifiedReviewList.tsx`'s Submitter column;
 * the two now differ in nothing but their surrounding layout.
 *
 * 🔴 `user=`, NOT `userId=`. The request already carries `{ id, username, image }`, so the
 * `userId` form's `trpc.user.getById` per render is pure waste — and it buys nothing,
 * because that path hardcodes `cosmetics: []` so neither form renders a decoration frame.
 * (Same note as the queue cell's, for the same reason.)
 *
 * 🔴 A SUBMITTER WITH NO USERNAME STILL RENDERS AS `#<id>`, because they are still an
 * identity a moderator acts on and an empty cell is the one outcome that is not a decision.
 *
 * ⚠️ THE COMPONENT IS SHARED WITH THE QUEUE; THIS BRANCH IS NOT — `UnifiedReviewList`'s
 * Submitter cell still spells its own `username ? <UserAvatar/> : #id` inline, because it
 * needs a `stopPropagation` wrapper this line does not. So the predicate exists at two
 * sites: tighten it here (render a deleted submitter as "deleted user", say) and the queue
 * and the submission disagree about the same person, with both surfaces' tests green. The
 * fix is for the queue cell to consume THIS component; it is not done here only because
 * that file is a table cell with different layout needs, and this note is the handle for
 * whoever does it.
 */
export function ReviewSubmitterMeta({
  request,
  now,
}: {
  request: Pick<ReviewedRequestCommon, 'submittedBy' | 'submittedAt' | 'bundleSizeBytes'>;
  /** Injected so the age ladder is testable without faking timers. */
  now: Date;
}) {
  const submitter = request.submittedBy;
  return (
    <Group gap="xs" align="center" wrap="wrap" data-testid="apps-review-submitter-meta">
      {submitter?.username ? (
        <UserAvatar user={submitter} size="sm" withUsername linkToProfile />
      ) : (
        <Text size="xs" c="dimmed" data-testid="apps-review-submitter-fallback">
          {submitter ? `#${submitter.id}` : '—'}
        </Text>
      )}
      <Text span size="xs" c="dimmed">
        ·
      </Text>
      <ReviewRelativeTime
        value={request.submittedAt}
        now={now}
        testId="apps-review-submitted-age"
      />
      <Text span size="xs" c="dimmed">
        · {formatBytes(request.bundleSizeBytes)}
      </Text>
    </Group>
  );
}

/**
 * Where the submitted bundle came from, on two labelled lines: the commit the CLIENT claimed
 * (unchecked) and the GitHub Actions run the server VERIFIED from a GitHub-signed token. Built by
 * the pure `reviewProvenanceLines`; renders nothing when the request carries no provenance block.
 * The run line's note says what verification does not cover (the bundle itself).
 */
export function ReviewSourceProvenanceMeta({
  provenance,
}: {
  provenance: ReviewSourceProvenance | null | undefined;
}) {
  const lines = reviewProvenanceLines(provenance);
  if (lines.length === 0) return null;
  return (
    <Stack gap={2} data-testid="apps-review-source-provenance">
      {lines.map((line) => (
        <div key={line.key} data-review-provenance-line={line.key}>
          <Text size="xs">
            <Text span size="xs" c="dimmed">
              {line.heading}:{' '}
            </Text>
            <Text span size="xs" ff="monospace">
              {line.value}
            </Text>
            {line.links.map((link) => (
              <Text span size="xs" key={link.label}>
                {' · '}
                <Anchor
                  size="xs"
                  href={link.href}
                  target="_blank"
                  rel="noopener noreferrer"
                  data-review-provenance-link={`${line.key}-${link.label}`}
                >
                  {link.label}
                </Anchor>
              </Text>
            ))}
          </Text>
          {line.note ? (
            <Text size="xs" c="dimmed">
              {line.note}
            </Text>
          ) : null}
        </div>
      ))}
    </Stack>
  );
}

/**
 * "Submitted by <staff> for <owner>" when Civitai staff filed this request on the owner's behalf
 * (`reviewOnBehalfLine`). Renders nothing for any other request.
 */
export function ReviewOnBehalfMeta({ fileSummary }: { fileSummary: unknown }) {
  const line = reviewOnBehalfLine(fileSummary);
  if (!line) return null;
  return (
    <Text size="xs" data-testid="apps-review-on-behalf">
      <Text span size="xs" c="blue">
        {line.heading}:{' '}
      </Text>
      <Text span size="xs">
        {line.value}
      </Text>
    </Text>
  );
}

/**
 * The OUTDATED-SDK lines a submit recorded (`reviewSdkFloorLines`): the bundle lockfile's packages
 * below the platform minimum, and whether the client submitted past its own check with
 * `--allow-outdated-sdk`. Renders nothing when the request records neither.
 */
export function ReviewSdkFloorMeta({ fileSummary }: { fileSummary: unknown }) {
  const lines = reviewSdkFloorLines(fileSummary);
  if (lines.length === 0) return null;
  return (
    <Stack gap={2} data-testid="apps-review-sdk-floor">
      {lines.map((line) => (
        <Text size="xs" key={line.key} data-review-sdk-floor-line={line.key}>
          <Text span size="xs" c="orange">
            {line.heading}:{' '}
          </Text>
          <Text span size="xs" ff="monospace">
            {line.value}
          </Text>
        </Text>
      ))}
    </Stack>
  );
}

/**
 * The MISSING PLATFORM UPDATES line a submit or push recorded (`reviewPlatformUpdatesLines`): the
 * staff platform updates, not yet shipped, that this version's files do not contain, and why it was
 * queued anyway (the submit override, or a git push). Renders nothing when none are recorded.
 */
export function ReviewPlatformUpdatesMeta({ fileSummary }: { fileSummary: unknown }) {
  const lines = reviewPlatformUpdatesLines(fileSummary);
  if (lines.length === 0) return null;
  return (
    <Stack gap={2} data-testid="apps-review-platform-updates">
      {lines.map((line) => (
        <Text size="xs" key={line.key} data-review-platform-updates-line={line.key}>
          <Text span size="xs" c="orange">
            {line.heading}:{' '}
          </Text>
          <Text span size="xs" ff="monospace">
            {line.value}
          </Text>
        </Text>
      ))}
    </Stack>
  );
}

/**
 * The read-only APPROVED / REJECTED banner for a decided submission — who decided, when,
 * and the notes or reason they left.
 *
 * Renders `null` for a pending request, so a caller can mount it unconditionally. Extracted
 * from `OnsiteReviewModalBody` so the review PAGE can render it OUTSIDE its tabs (a
 * decision is a fact about the whole submission, not about one section) while the modal
 * keeps it inline — ONE implementation, two placements.
 */
export function ReviewDecisionAlert({
  selection,
  now,
}: {
  selection: NonNullable<OnsiteReviewSelection>;
  now: Date;
}) {
  const { request, mode } = selection;
  const approved = mode === 'approved' ? (request as ApprovedRequest) : null;
  const rejected = mode === 'rejected' ? (request as RejectedRequest) : null;
  if (!approved && !rejected) return null;
  const decided = (approved ?? rejected)!;
  return (
    <Alert
      color={approved ? 'green' : 'red'}
      variant="light"
      icon={approved ? <IconCheck size={16} /> : <IconX size={16} />}
      title={
        <Group gap={6}>
          <Text size="sm" fw={600}>
            {approved ? 'Approved by' : 'Rejected by'}{' '}
            {decided.reviewedBy
              ? decided.reviewedBy.username
                ? `@${decided.reviewedBy.username}`
                : `#${decided.reviewedBy.id}`
              : 'unknown'}
          </Text>
          <Text span size="xs" c="dimmed">
            ·
          </Text>
          <ReviewRelativeTime
            value={decided.reviewedAt}
            now={now}
            testId="apps-review-decided-age"
          />
        </Group>
      }
    >
      {approved && approved.approvalNotes && (
        <Stack gap={2}>
          <Text size="xs" c="dimmed">
            Approval notes
          </Text>
          <Text size="sm" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
            {approved.approvalNotes}
          </Text>
        </Stack>
      )}
      {approved && !approved.approvalNotes && (
        <Text size="xs" c="dimmed" fs="italic">
          No approval notes were recorded.
        </Text>
      )}
      {rejected && rejected.rejectionReason && (
        <Stack gap={2}>
          <Text size="xs" c="dimmed">
            Rejection reason
          </Text>
          <Text size="sm" style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
            {rejected.rejectionReason}
          </Text>
        </Stack>
      )}
    </Alert>
  );
}

/**
 * The FILES section — the per-kind counts, the file-level add/change/remove list, and the
 * lazy line-level code diff.
 *
 * 🔴 NO RAW-SOURCE DEEP-LINK HERE, and that is a fixed defect rather than an omission. The
 * link that used to sit beside the counts was retired in #3498: in-review snapshots are
 * private now, so an anonymous click 404s and a dead link is worse than no link.
 * `request.reviewRepoUrl` / `request.pushCommitUrl` are intentionally still carried on the
 * payload — a richer in-app file browser is being designed separately and will reuse them.
 */
export function ReviewFilesSection({
  request,
  autoLoadDiff = false,
}: {
  request: Pick<ReviewedRequestCommon, 'id' | 'fileSummary' | 'manifestDiffSummary'>;
  /**
   * Load the per-file diff list on arrival instead of behind the "Show code diff" switch.
   * The review PAGE's Code tab passes it: arriving on that tab IS the request to see the
   * code, and the per-file bodies stay collapsed (their rows are only built when opened).
   * The modal keeps the switch — it renders every section in one scroll, so mounting it is
   * not a request to read code.
   */
  autoLoadDiff?: boolean;
}) {
  const fs = (request.fileSummary ?? {}) as FileSummary;
  const mds = (request.manifestDiffSummary ?? {}) as ManifestDiffSummary;
  return (
    <Stack gap={4}>
      <Text size="sm" fw={600}>
        Files
      </Text>
      <Group gap={6}>
        <Text size="sm">{fs.files?.length ?? 0} total</Text>
        {(fs.added?.length ?? 0) > 0 && (
          <Badge color="green" variant="light">
            +{fs.added.length} added
          </Badge>
        )}
        {(fs.changed?.length ?? 0) > 0 && (
          <Badge color="yellow" variant="light">
            ~{fs.changed.length} changed
          </Badge>
        )}
        {(fs.removed?.length ?? 0) > 0 && (
          <Badge color="red" variant="light">
            −{fs.removed.length} removed
          </Badge>
        )}
      </Group>
      {mds.kind === 'update' && (
        <FileListPreview added={fs.added} removed={fs.removed} changed={fs.changed} />
      )}
      {/* Line-level code diff — LAZY, on BOTH surfaces. It stays behind its own switch
          rather than opening with the Code tab: the diff response has no total-bytes cap
          (300 files × 256 KiB/side), so a mod who opened this tab only to read the file
          counts would pay for the whole fetch. One click is the right price for that. */}
      <CodeDiffPanel publishRequestId={request.id} autoLoad={autoLoadDiff} />
    </Stack>
  );
}

/** The manifest FIELD-LEVEL diff against the previously approved version. */
export function ReviewManifestDiffSection({
  request,
}: {
  request: Pick<ReviewedRequestCommon, 'manifestDiffSummary'>;
}) {
  const mds = (request.manifestDiffSummary ?? {}) as ManifestDiffSummary;
  return (
    <Stack gap={4}>
      <Text size="sm" fw={600}>
        Manifest diff
      </Text>
      {mds.kind === 'first-version' ? (
        <Text size="xs" c="dimmed">
          First version — full manifest below.
        </Text>
      ) : (
        <ManifestDiffPreview diff={mds} />
      )}
      {mds.registryExports && <RegistryExportsNotice exports={mds.registryExports} />}
      {mds.storageExtensions && <StorageExtensionsNotice diff={mds.storageExtensions} />}
    </Stack>
  );
}

/**
 * The collections this version publishes to registries — outside Civitai, to anyone who
 * follows them — shown on its own because the generic diff only says `storage` changed.
 */
export function RegistryExportsNotice({ exports }: { exports: RegistryExportDiff }) {
  return (
    <Alert color="orange" variant="light" p="xs" title="Published to registries">
      <Stack gap={4}>
        {exports.exported.map((name) => (
          <Group key={`e:${name}`} gap={6}>
            <Code style={{ fontSize: 11 }}>{name}</Code>
            {exports.added.includes(name) && (
              <Badge size="xs" color="orange">
                new in this version
              </Badge>
            )}
          </Group>
        ))}
        {exports.removed.map((name) => (
          <Group key={`r:${name}`} gap={6}>
            <Code style={{ fontSize: 11 }}>{name}</Code>
            <Badge size="xs" color="gray">
              no longer published
            </Badge>
          </Group>
        ))}
        <Text size="xs" c="dimmed">
          Visible shared documents of these collections become readable by anyone through a
          registry. Private and hidden documents never leave.
        </Text>
      </Stack>
    </Alert>
  );
}

/**
 * The collections this version declares as EXTENSIONS of another app's collection, each beside
 * the import that covers it — shown on its own because the generic diff only says `storage`
 * changed, and an extension reads the viewer's data in another app.
 */
export function StorageExtensionsNotice({ diff }: { diff: StorageExtensionsDiff }) {
  return (
    <Alert color="blue" variant="light" p="xs" title="Extends other apps' data">
      <Stack gap={4}>
        {diff.extensions.map((e) => (
          <Group key={`e:${e.collection}`} gap={6} data-testid="storage-extension">
            <Code style={{ fontSize: 11 }}>{e.collection}</Code>
            <Text size="xs">extends</Text>
            <Code style={{ fontSize: 11 }}>{`${e.from} / ${e.base}`}</Code>
            <Badge size="xs" color={e.access === 'read' ? 'gray' : 'red'}>
              {`import: ${e.access ?? 'missing'}`}
            </Badge>
            {diff.added.includes(e.collection) && (
              <Badge size="xs" color="blue">
                new in this version
              </Badge>
            )}
          </Group>
        ))}
        {diff.removed.map((name) => (
          <Group key={`r:${name}`} gap={6} data-testid="storage-extension-removed">
            <Code style={{ fontSize: 11 }}>{name}</Code>
            <Badge size="xs" color="gray">
              no longer an extension
            </Badge>
          </Group>
        ))}
        <Text size="xs" c="dimmed">
          Each is a private collection keyed by the other app&apos;s documents: the app reads the
          viewer&apos;s documents there through the import, with their consent, and never writes
          them.
        </Text>
      </Stack>
    </Alert>
  );
}

/**
 * The AGENTIC MOD CODE-REVIEW section, with its full gate.
 *
 * 🔴 THE GATE IS THE COMPONENT, so no caller can re-spell it. On-site pending or approved (a
 * moderator can re-run the review after the decision; rejected stays hidden), and
 * DARK unless the mod-only `app-blocks-agentic-review` CLIENT flag resolves — fail-closed,
 * so an absent Flipt flag means this renders nothing. External/connect requests are hidden
 * here; the off-site modal mounts the connect lane behind `app-listings-agentic-review`. Two surfaces mount it now (the modal body and the page's Agent report
 * tab); a copied `mode === 'pending' && !!features?.… && isOnsiteReviewRequest(…)` at each
 * would be the same predicate twice, wrong at one of them eventually.
 */
export function ReviewAgentSection({
  selection,
  fallback = null,
  variant = 'full',
  onOpenReport,
}: {
  selection: NonNullable<OnsiteReviewSelection>;
  /**
   * `full` — the whole report panel (the AI report tab, the modal).
   * `summary` — the finding-counts card the Overview leads with. Same gate, so the Overview cannot
   * show AI findings to a reviewer the report itself is hidden from.
   */
  variant?: 'full' | 'summary';
  /** `summary` only: opens the full report (the page switches to its AI report tab). */
  onOpenReport?: () => void;
  /**
   * Rendered INSTEAD when the gate declines.
   *
   * 🔴 ONE PLACE KNOWS THE GATE, INCLUDING ITS NEGATIVE BRANCH. The review page puts this
   * section behind a TAB, and a selected tab whose content is `null` paints a blank panel —
   * which reads as a broken page rather than as "there is nothing here". The obvious fix (a
   * second predicate at the tab, deciding whether to show a note) would be the same gate
   * spelled twice, and one of the two copies would be wrong about the FLAG — a client
   * feature flag the tab would have to re-read. So the caller hands the note DOWN and this
   * component, which already holds every clause, chooses. The modal passes nothing: an
   * absent section in a long scroll needs no explanation.
   */
  fallback?: ReactNode;
}) {
  const features = useFeatureFlags();
  const { request, mode } = selection;
  if (mode !== 'pending' && mode !== 'approved') return <>{fallback}</>;
  if (!features?.appBlocksAgenticReview) return <>{fallback}</>;
  if (!isOnsiteReviewRequest(request)) return <>{fallback}</>;
  if (variant === 'summary') {
    return (
      <AgentFindingsCard
        publishRequestId={request.id}
        slug={request.slug}
        onOpenReport={onOpenReport}
      />
    );
  }
  return <AgentReviewPanel publishRequestId={request.id} slug={request.slug} />;
}

// ---------------------------------------------------------------------------
// Review modal — pending requests get the interactive approve/reject UI;
// history requests get a read-only view with the mod feedback surfaced
// prominently.
// ---------------------------------------------------------------------------

/**
 * Thin outer shell. Owns the Mantine `<Modal>` (kept mounted + `opened`-toggled
 * so open/close still animates and doesn't flash) and derives only the static,
 * per-request title from `selection`. The interactive body — which holds the
 * transient approve/reject UI state — is rendered as a SEPARATE component keyed
 * on `selection.request.id` so it REMOUNTS whenever a different request is
 * selected. That remount is what deterministically resets `approvalNotes` /
 * `rejectionReason` / `actionMode` per request: previously this state lived on
 * one long-lived component that only swapped its `selection` prop, so switching
 * from one app to another leaked the prior app's reject-mode + reason text (a
 * mod who clicked "Reject…" on app A then opened app B saw B stuck in reject
 * mode with A's reason). Keying here means no caller has to remember to key it.
 */
export function OnsiteReviewModal({
  selection,
  onClose,
  onActioned,
}: {
  selection: OnsiteReviewSelection;
  onClose: () => void;
  /** Fired after a successful approve/reject, forwarded to the inline
   *  `ReviewActionBar`. The unified review page passes the tab's `resetPaging` so a
   *  decided item leaves the accumulated list (mirrors the off-site modal). Optional
   *  + additive — no approve/reject logic change. */
  onActioned?: () => void | Promise<void>;
}) {
  // Set by the body while an approve/reject mutation is in flight so this shell's
  // onClose (Escape / overlay click / the X) refuses to close mid-action — the
  // same guard the pre-split modal had inline. Written by the body during its
  // render; only read here in the (post-commit) close handler, so the value is
  // always current by the time a close is triggered.
  const busyRef = useRef(false);

  return (
    <Modal
      opened={!!selection}
      onClose={() => {
        if (busyRef.current) return;
        onClose();
      }}
      title={selection ? <OnsiteReviewModalTitle selection={selection} /> : null}
      size="xl"
      centered
    >
      {selection && (
        <OnsiteReviewModalBody
          key={selection.request.id}
          selection={selection}
          onClose={onClose}
          onActioned={onActioned}
          busyRef={busyRef}
        />
      )}
    </Modal>
  );
}

/** Static, per-request modal title (slug + version + a mode/first-version badge).
 *  Derived purely from `selection` — no transient state — so it lives on the
 *  stable shell, not the keyed body. */
export function OnsiteReviewModalTitle({
  selection,
}: {
  selection: NonNullable<OnsiteReviewSelection>;
}) {
  const { request, mode } = selection;
  const mds = (request.manifestDiffSummary ?? {}) as ManifestDiffSummary;
  return (
    <Group gap={6}>
      <Text fw={600}>{request.slug}</Text>
      <Code>{request.version}</Code>
      {mds.kind === 'first-version' && (
        <Badge color="violet" size="sm">
          first version
        </Badge>
      )}
      {mode === 'approved' && (
        <Badge color="green" size="sm">
          approved
        </Badge>
      )}
      {mode === 'rejected' && (
        <Badge color="red" size="sm">
          rejected
        </Badge>
      )}
    </Group>
  );
}

/**
 * ⚠️ THE SECTION ORDER BELOW WAS VERIFIED ONCE AGAINST `origin/main`, AND NOTHING PINS IT.
 *
 * Measured by reading both: at the base this function rendered an inline submitter line, an
 * inline decision alert, then `ReviewPreviewPanel` → `AgentReviewPanel` →
 * `ScreenshotsReviewPanel` → `CurationPanel` → `FileListPreview` → `ManifestDiffPreview` →
 * `ManifestView` → `ReviewActionBar`. Every one of those is now an extracted component
 * sitting in the same position, so the arrangement is unchanged while the leaves are shared
 * with the review PAGE.
 *
 * 🔴 SO DO NOT FORK A PANEL FOR ONE SURFACE. Every panel here has ONE implementation,
 * rendered by both the modal and the review page; what differs is the ARRANGEMENT, and the
 * page's memoisation of its tab subtree. A
 * per-surface copy would drift, and the drift would be invisible because each surface's own
 * tests would stay green. This is the contract `ReviewDetailView` and the review page point
 * at; it was deleted once by a commit that meant only to withdraw the ordering claim below,
 * which left three live cross-references aimed at nothing.
 *
 * The parent keys this on `selection.request.id`; why that matters is written on the shell
 * that sets it, above.
 *
 * 🔴 THAT IS A ONE-TIME MEASUREMENT, NOT A GUARANTEE, and saying so is the point. No test
 * asserts this sequence, so reordering these is not covered. What IS covered is the leaves,
 * which both surfaces render for real in their own suites.
 */
export function OnsiteReviewModalBody({
  selection,
  onClose,
  busyRef,
  onActioned,
}: {
  selection: NonNullable<OnsiteReviewSelection>;
  onClose: () => void;
  /** Modal shell close-guard ref, passed through to the inline action bar. */
  busyRef?: { current: boolean };
  /** Forwarded to the inline `ReviewActionBar` — fired after a successful
   *  approve/reject (e.g. the queue page's tab paging reset). Optional + additive. */
  onActioned?: () => void | Promise<void>;
}) {
  const { request } = selection;
  const manifest = request.manifest as Record<string, unknown>;
  const now = useNowTick(REVIEW_RELATIVE_TICK_MS);

  return (
    <Stack gap="md">
      <ReviewSubmitterMeta request={request} now={now} />
      <ReviewOnBehalfMeta fileSummary={request.fileSummary} />
      <ReviewSourceProvenanceMeta provenance={request.sourceProvenance} />
      <ReviewSdkFloorMeta fileSummary={request.fileSummary} />
      <ReviewPlatformUpdatesMeta fileSummary={request.fileSummary} />

      <ReviewDecisionAlert selection={selection} now={now} />

      <ReleaseNotesReviewCard
        publishRequestId={request.id}
        editable={selection.mode === 'pending'}
      />

      {/* MOD REVIEW SANDBOX (#2831) — run the PENDING version in a temporary,
            mod-gated preview before approving. The whole gate lives in
            `ReviewPreviewSection`. */}
      <ReviewPreviewSection selection={selection} />

      {/* AGENTIC MOD CODE-REVIEW (App Blocks P2) — dispatch + poll + render an
            agent code-review/security-audit report before approving. The whole
            gate lives in `ReviewAgentSection`. */}
      <ReviewAgentSection selection={selection} />

      {/* F-E E5 — publisher screenshot gallery review. Publisher-supplied
            images are an abuse vector → the mod sees them (here, derived from
            the submitted bundle) before approving. Renders for every mode so an
            approved app's screenshots can be re-checked too. */}
      <ScreenshotsReviewPanel publishRequestId={request.id} />

      {/* F-E E4 curation — marketplace metadata (category / featured / order).
            The whole gate lives in `ReviewCurationSection`. */}
      <ReviewCurationSection selection={selection} />

      <ReviewFilesSection request={request} />

      <ReviewManifestDiffSection request={request} />

      <Stack gap={4}>
        <Text size="sm" fw={600}>
          Manifest
        </Text>
        <ManifestView manifest={manifest} />
      </Stack>

      {/* Approve/reject controls — the modal's footer, inline. The bar
            self-suppresses for read-only approved/rejected history. */}
      <ReviewActionBar
        selection={selection}
        onClose={onClose}
        onActioned={onActioned}
        busyRef={busyRef}
      />
    </Stack>
  );
}

// ---------------------------------------------------------------------------
// MOD REVIEW SANDBOX (#2831) — run a PENDING version in a temporary, mod-gated
// preview before approving. The Preview button starts a review build via
// blocks.previewRequest, then polls blocks.getReviewStatus (preview-building →
// deploying → live | failed) and, once live, embeds the review host in an
// iframe + offers a deep-link. The whole feature is dark behind the mod-only
// `app-blocks-review-sandbox` flag — when it's off, previewRequest throws
// UNAUTHORIZED and the panel surfaces a "not enabled" message instead.
// ---------------------------------------------------------------------------

export function ReviewPreviewSection({
  selection,
  frameHeight = 420,
}: {
  selection: NonNullable<OnsiteReviewSelection>;
  /**
   * The embedded app's height. The modal keeps the compact 420px panel, since it shares its
   * height with every other section; the review page sizes it for JUDGING the app rather than
   * glimpsing it (`REVIEW_PREVIEW_TALL_HEIGHT` on the Preview tab, a fold-bounded height on the
   * Overview).
   */
  frameHeight?: number | string;
}) {
  /*
    🔴 THE GATE IS THE COMPONENT, so no caller can re-spell it — the same rule
    `ReviewAgentSection` already states, applied to its two siblings. Two surfaces mount this
    now (the modal body and the page's Preview tab); a copied `mode === 'pending' &&` at each
    is one predicate twice, and `OnsiteReviewMode` carries a fourth value (`reports`) that
    neither copy mentioned — so a decision about it had to be made in two places.
  */
  if (selection.mode !== 'pending') return null;
  return (
    <ReviewPreviewPanel
      publishRequestId={selection.request.id}
      slug={selection.request.slug}
      frameHeight={frameHeight}
    />
  );
}

/** The review page's Preview-tab height: most of the viewport, capped where more stops helping. */
export const REVIEW_PREVIEW_TALL_HEIGHT = 'min(75vh, 900px)';

/** The Overview's height: bounded so the app, the AI findings and the actions share one fold. */
export const REVIEW_PREVIEW_OVERVIEW_HEIGHT = 'min(60vh, 720px)';

function ReviewPreviewPanel({
  publishRequestId,
  slug,
  frameHeight,
}: {
  publishRequestId: string;
  slug: string;
  frameHeight: number | string;
}) {
  const utils = trpc.useUtils();

  // Shared live-preview poll + iframe-src stabilization (extracted verbatim to
  // `useReviewPreview` so this in-modal preview and the full-page preview route
  // stay behaviourally identical).
  const { state, updatedAt, detail, isLive, inProgress, isFailed, stableIframeSrc, error } =
    useReviewPreview(publishRequestId);
  const chip = previewChipState(state);
  // A second-resolution tick only while building, for the elapsed counter.
  const now = useNowTick(inProgress ? 1000 : REVIEW_RELATIVE_TICK_MS);
  const elapsedS =
    inProgress && updatedAt
      ? Math.max(0, Math.round((now.getTime() - updatedAt.getTime()) / 1000))
      : null;

  const previewMut = trpc.blocks.previewRequest.useMutation({
    onSuccess: async () => {
      showSuccessNotification({ message: `Review build started for ${slug}.` });
      await utils.blocks.getReviewStatus.invalidate({ publishRequestId });
    },
    onError: (e) => {
      showErrorNotification({ title: 'Could not start preview', error: new Error(e.message) });
    },
  });

  const teardownMut = trpc.blocks.teardownPreview.useMutation({
    onSuccess: async () => {
      showSuccessNotification({ message: `Review preview torn down for ${slug}.` });
      // Clears the DB preview state → getReviewStatus returns state:null and the
      // panel reverts to "Start preview". Also refresh the global panel's count.
      await Promise.all([
        utils.blocks.getReviewStatus.invalidate({ publishRequestId }),
        utils.blocks.listActivePreviews.invalidate(),
      ]);
    },
    onError: (e) => {
      showErrorNotification({ title: 'Could not tear down preview', error: new Error(e.message) });
    },
  });

  return (
    <Stack gap={4}>
      <Group gap={6}>
        <IconWindow size={14} />
        <Text size="sm" fw={600}>
          Review preview
        </Text>
        {state && (
          <Badge
            size="sm"
            variant="light"
            color={PREVIEW_CHIP_COLORS[chip]}
            data-testid="apps-review-preview-state"
          >
            {chip}
          </Badge>
        )}
        {bootCheckUnavailable(reviewBootCheckSummary(state, detail)) && (
          <Badge
            size="sm"
            variant="light"
            color="yellow"
            title={BOOT_CHECK_UNAVAILABLE_NOTICE}
            data-testid="apps-review-boot-check-unavailable-badge"
          >
            Boot check couldn&apos;t run
          </Badge>
        )}
      </Group>
      <Text size="xs" c="dimmed">
        Run this pending version in a temporary, mod-only preview before approving. Torn down
        automatically when you approve or reject.
      </Text>

      <Group gap="xs">
        {/* The primary action is the one that moves the preview forward: Start when there is
            none, Open full-page when it is live. Rebuild / Tear down are maintenance, so they
            live in the ⋯ menu rather than competing with it. */}
        {!state && (
          <Button
            size="xs"
            variant="light"
            leftSection={<IconWindow size={14} />}
            loading={previewMut.isPending}
            disabled={previewMut.isPending || inProgress}
            onClick={() => previewMut.mutate({ publishRequestId })}
          >
            Start preview
          </Button>
        )}
        {isLive && (
          // Full-page preview on a SAME-ORIGIN internal route that mounts the same
          // review host bridge at full viewport — opened top-level, so the mod
          // reviews the app "as the user would see it" while keeping this modal
          // open. It links by publishRequestId (NOT the raw `?mr=` host URL): that
          // raw URL is broken opened top-level — it has no host bridge, so the SDK
          // block hangs on "Connecting to host" (the bug #3172 fixed for the iframe).
          <Button
            size="xs"
            variant="default"
            component="a"
            href={`/apps/review/preview/${publishRequestId}`}
            target="_blank"
            rel="noopener"
            rightSection={<IconExternalLink size={12} />}
          >
            Open full-page preview
          </Button>
        )}
        {state && (
          /*
            Shown for every non-null preview state INCLUDING preview-failed:
            teardownPreview clears any deploy_state that starts with `preview-`
            back to null, so a FAILED preview can be dismissed to "Start preview"
            (not just rebuilt). Label reflects that a failed row has nothing live
            to tear down — it's a dismiss.
          */
          <Menu position="bottom-end" withinPortal>
            <Menu.Target>
              <ActionIcon
                variant="default"
                size="md"
                aria-label="More preview actions"
                loading={previewMut.isPending || teardownMut.isPending}
                data-testid="apps-review-preview-menu"
              >
                <IconDots size={14} />
              </ActionIcon>
            </Menu.Target>
            <Menu.Dropdown>
              <Menu.Item
                leftSection={<IconRefresh size={14} />}
                disabled={previewMut.isPending || inProgress}
                onClick={() => previewMut.mutate({ publishRequestId })}
              >
                Rebuild preview
              </Menu.Item>
              <Menu.Item
                color="red"
                leftSection={<IconX size={14} />}
                disabled={teardownMut.isPending}
                onClick={() => teardownMut.mutate({ publishRequestId })}
              >
                {isFailed ? 'Dismiss failed preview' : 'Tear down preview'}
              </Menu.Item>
            </Menu.Dropdown>
          </Menu>
        )}
      </Group>

      {inProgress && (
        <Group gap={6} data-testid="apps-review-preview-building">
          <Loader size="xs" />
          <Text size="xs" c="dimmed">
            Building — usually ~2 min
            {elapsedS != null ? ` · ${formatElapsed(elapsedS)} elapsed` : ''}
            {detail?.sha ? ` (sha ${detail.sha.slice(0, 12)})` : ''}
          </Text>
        </Group>
      )}
      {chip === 'queued' && (
        <Text size="xs" c="dimmed" data-testid="apps-review-preview-queued">
          Queued — the build starts when a preview slot frees up.
        </Text>
      )}
      {chip === 'expired' && (
        <Text size="xs" c="dimmed" data-testid="apps-review-preview-expired">
          This preview expired and was torn down. Rebuild it from the ⋯ menu.
        </Text>
      )}
      {chip === 'retrying' && (
        <Text size="xs" c="dimmed" data-testid="apps-review-preview-retrying">
          {detail?.error ??
            "The build failed for a reason that is not the app's; retrying automatically."}
        </Text>
      )}
      {isFailed && (
        <Alert
          color="red"
          variant="light"
          icon={<IconX size={14} />}
          data-testid="apps-review-preview-failed"
        >
          <Stack gap={6}>
            <Text size="sm">{detail?.error ?? 'Review preview failed.'}</Text>
            {/* Structured fields only: the build-log excerpt is the author's, never returned here. */}
            {detail?.buildFailure && (
              <Text size="xs" c="dimmed" data-testid="apps-review-preview-failure-cause">
                Cause: {detail.buildFailure.cause}
                {detail.buildFailure.failedStep ? ` · step: ${detail.buildFailure.failedStep}` : ''}
                {` · attempt ${detail.buildFailure.attempt}`}
              </Text>
            )}
          </Stack>
        </Alert>
      )}
      {isLive && stableIframeSrc && (
        // Mount the REAL PageBlockHost (via ReviewBlockPreviewHost) instead of a
        // raw <iframe>: the bug was that a raw iframe had NO host bridge, so
        // nothing posted BLOCK_INIT and the SDK block hung on "Connecting to host".
        // The host mints a self-bound, scope-stripped block token, forces
        // trustTier:'unverified' (opaque origin — drops allow-same-origin), and
        // runs reviewMode (read-only NACKs). The `?mr=` entry-token URL keeps its
        // pickReviewIframeSrc stabilization here; PageBlockHost's own iframe sets
        // referrerPolicy="no-referrer" so the entry token never leaks via Referer.
        // 🔴 THE FLEX COLUMN IS LOAD-BEARING, not styling. This panel is the only
        // thing that bounds the preview's height, and `ReviewBlockPreviewHost`
        // now passes `fit="fill"` to `PageBlockHost` — which resolves against
        // this box. As a plain block container it bounded the height for
        // `overflow: hidden` (i.e. it CLIPPED) without giving the host anything
        // to fill, so the host sat at its `FILL_MIN_HEIGHT_PX` floor and left the
        // rest of the panel empty. Drop `display: flex` and that is what comes
        // back — a short preview in a tall box, which reads as a styling nit
        // rather than a regression.
        <div
          data-testid="apps-review-preview-frame"
          style={{
            width: '100%',
            height: frameHeight,
            display: 'flex',
            flexDirection: 'column',
            border: '1px solid var(--mantine-color-default-border)',
            borderRadius: 6,
            // 🔴 `auto`, NOT `hidden` — the scroll container of last resort.
            // `fit="fill"` floors the host at `FILL_MIN_HEIGHT_PX`, so on a
            // narrow window (where the read-only banner above it wraps to two or
            // three rows) the host can still be a few px taller than the panel.
            // Under `overflow: hidden` that residue was unreachable, which is the
            // same class of defect as the original bug in a much narrower window
            // — and the reason the run page's wrapper carries this too. It does
            // not fire at ordinary modal widths: 420 minus a one-row banner
            // leaves ~382, comfortably above the floor. Still clips to the
            // rounded border, which is what `hidden` was here for.
            overflow: 'auto',
          }}
        >
          <ReviewBlockPreviewHost
            publishRequestId={publishRequestId}
            slug={slug}
            iframeSrc={stableIframeSrc}
          />
        </div>
      )}
      {error && (
        <Text size="xs" c="dimmed">
          {error.message}
        </Text>
      )}
    </Stack>
  );
}

// ---------------------------------------------------------------------------
// F-E E5 screenshot review panel — surfaces the publisher-supplied screenshots
// auto-discovered from the submitted bundle so the mod reviews them before
// approval (publisher images = abuse vector). Renders <img> from base64 data
// URLs returned by the mod-only blocks.getPublishRequestScreenshots query (the
// pending app has no public screenshot URL yet — it isn't approved).
// ---------------------------------------------------------------------------

/**
 * 🔴 `size` IS THE WHOLE POINT OF THIS PANEL, NOT A STYLE KNOB. The comment above records why
 * the panel exists: publisher-supplied images are an abuse vector and the moderator has to
 * actually SEE them before approving. A gallery too small to assess is the same as not
 * showing them — so the review PAGE, which has one submission and the whole screen, renders
 * one image per row up to a tablet width instead of two.
 *
 * The modal keeps `'compact'`: it is a dialog sharing its width with a scrolling body, and
 * two columns there is the readable arrangement. Same component, same lazy query, same
 * `max-width: 100%` bound — only the column count differs.
 */
export function ScreenshotsReviewPanel({
  publishRequestId,
  size = 'compact',
}: {
  publishRequestId: string;
  size?: 'compact' | 'review';
}) {
  const features = useFeatureFlags();
  const { data, isLoading, error } = trpc.blocks.getPublishRequestScreenshots.useQuery(
    { publishRequestId },
    { enabled: !!features?.appBlocks, retry: false }
  );
  const items = data?.items ?? [];

  return (
    <Stack gap={4}>
      <Group gap={6}>
        <IconLayoutGrid size={14} />
        <Text size="sm" fw={600}>
          Screenshots
        </Text>
        {!isLoading && !error && (
          <Badge size="sm" variant="light" color={items.length > 0 ? 'blue' : 'gray'}>
            {items.length}
          </Badge>
        )}
      </Group>
      {isLoading ? (
        <Text size="xs" c="dimmed">
          Loading screenshots from the submitted bundle…
        </Text>
      ) : error ? (
        <Text size="xs" c="red">
          Could not load screenshots: {error.message}
        </Text>
      ) : items.length === 0 ? (
        <Text size="xs" c="dimmed">
          This bundle includes no `screenshots/` directory.
        </Text>
      ) : (
        <>
          <Text size="xs" c="dimmed">
            Publisher-supplied images from the bundle — review before approving.
          </Text>
          {/*
            🔴 ONE COLUMN ON THE REVIEW PAGE, AT EVERY WIDTH — not a different breakpoint.
            The modal goes two-up at `sm` (768) because it is a dialog sharing its width with
            a scrolling body. The page has one submission and the moderator's whole screen,
            and the thing being judged is whether publisher-supplied art is acceptable: a
            half-width thumbnail is the defect this panel's own header describes. A single
            column makes each shot the full container width, which is roughly twice the
            modal's at the same viewport.
          */}
          <SimpleGrid cols={size === 'review' ? 1 : { base: 1, sm: 2 }} spacing="sm">
            {items.map((shot) => (
              <Card
                key={shot.index}
                withBorder
                padding={0}
                radius="md"
                style={{ overflow: 'hidden' }}
              >
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={shot.dataUrl}
                  alt={`Screenshot ${shot.index + 1}`}
                  // 🔴 `loading="lazy"` STAYS. Bigger must not mean eagerly fetched: these are
                  // base64 data URLs inlined in the query payload, and the panel only mounts
                  // once the Preview tab is visited. Widening the column changes the layout,
                  // not when the bytes are decoded.
                  loading="lazy"
                  data-testid={`apps-review-screenshot-${shot.index}`}
                  style={{ width: '100%', maxWidth: '100%', height: 'auto', display: 'block' }}
                />
              </Card>
            ))}
          </SimpleGrid>
        </>
      )}
    </Stack>
  );
}

// ---------------------------------------------------------------------------
// F-E E4 curation panel — mod controls to set the marketplace category +
// featured/order on an approved app_block (calls blocks.setMarketplaceMeta).
// Mod-only (the trPC procedures are moderatorProcedure-gated; the whole review
// page already requires isModerator).
// ---------------------------------------------------------------------------

const CATEGORY_SELECT_DATA = MARKETPLACE_CATEGORIES.map((c) => ({
  value: c,
  label: MARKETPLACE_CATEGORY_LABELS[c],
}));

export function ReviewCurationSection({
  selection,
}: {
  selection: NonNullable<OnsiteReviewSelection>;
}) {
  /*
    🔴 SAME RULE AS `ReviewPreviewSection` ABOVE. Featuring is approved-only and the meta
    lives on the `app_block` row, so BOTH clauses are required — and if an approved request
    ever resolves its `appBlockId` later, one surface would render the panel and the other
    silently would not.
  */
  const { request, mode } = selection;
  if (mode !== 'approved' || !request.appBlockId) return null;
  // Keyed so the form's seeded local state resets when a different app's meta arrives.
  return <CurationPanel key={request.appBlockId} appBlockId={request.appBlockId} />;
}

function CurationPanel({ appBlockId }: { appBlockId: string }) {
  const features = useFeatureFlags();
  const utils = trpc.useUtils();
  const metaQuery = trpc.blocks.getMarketplaceMeta.useQuery(
    { appBlockId },
    { enabled: !!features?.appBlocks }
  );

  // Local form state, seeded from the fetched meta. `dirty` becomes true once
  // the mod edits a field so Save is only enabled when there's a change.
  const [category, setCategory] = useState<MarketplaceCategory | null>(null);
  const [featured, setFeatured] = useState(false);
  const [featuredOrder, setFeaturedOrder] = useState<number | null>(null);
  const [seeded, setSeeded] = useState(false);

  const meta = metaQuery.data;
  // Seed once when the query first resolves (and re-seed if a different app's
  // meta arrives — keyed on appBlockId via the parent remount, but guard here
  // too in case the panel is reused).
  if (meta && !seeded) {
    setCategory(
      meta.category && (MARKETPLACE_CATEGORIES as readonly string[]).includes(meta.category)
        ? (meta.category as MarketplaceCategory)
        : null
    );
    setFeatured(meta.featured);
    setFeaturedOrder(meta.featuredOrder);
    setSeeded(true);
  }

  const saveMut = trpc.blocks.setMarketplaceMeta.useMutation({
    onSuccess: async () => {
      showSuccessNotification({ message: 'Marketplace metadata saved.' });
      await utils.blocks.getMarketplaceMeta.invalidate({ appBlockId });
      await utils.blocks.getFeaturedBlocks.invalidate();
      await utils.blocks.listAvailable.invalidate();
    },
    onError: (e) => {
      showErrorNotification({ title: 'Save failed', error: new Error(e.message) });
    },
  });

  const isApproved = meta?.status === 'approved';
  const busy = saveMut.isPending;

  const dirty =
    !!meta &&
    ((category ?? null) !== (meta.category ?? null) ||
      featured !== meta.featured ||
      (featuredOrder ?? null) !== (meta.featuredOrder ?? null));

  return (
    <Card withBorder p="sm">
      <Stack gap="sm">
        <Group gap={6}>
          <IconLayoutGrid size={14} />
          <Text size="sm" fw={600}>
            Marketplace curation
          </Text>
        </Group>

        {metaQuery.isLoading ? (
          <Text size="xs" c="dimmed">
            Loading…
          </Text>
        ) : metaQuery.isError ? (
          <Alert color="red" icon={<IconAlertTriangle size={16} />}>
            {metaQuery.error.message}
          </Alert>
        ) : (
          <>
            {!isApproved && (
              <Alert color="yellow" variant="light" icon={<IconAlertTriangle size={16} />}>
                This app is <Code>{meta?.status ?? 'unknown'}</Code> — only an approved app can be
                featured. Category/order can still be set.
              </Alert>
            )}
            <Select
              label="Category"
              data={CATEGORY_SELECT_DATA}
              value={category}
              onChange={(v) => setCategory((v as MarketplaceCategory) || null)}
              placeholder="No category"
              clearable
              disabled={busy}
              w={240}
            />
            <Switch
              label="Featured (staff pick rail)"
              checked={featured}
              onChange={(e) => setFeatured(e.currentTarget.checked)}
              disabled={busy || !isApproved}
            />
            <NumberInput
              label="Featured order (lower = earlier)"
              value={featuredOrder ?? ''}
              onChange={(v) =>
                setFeaturedOrder(typeof v === 'number' ? v : v === '' ? null : Number(v))
              }
              min={0}
              max={100000}
              allowDecimal={false}
              placeholder="unset"
              disabled={busy}
              w={240}
            />
            <Group justify="flex-end">
              <Button
                size="xs"
                leftSection={<IconCheck size={14} />}
                disabled={!dirty || busy}
                loading={busy}
                onClick={() =>
                  saveMut.mutate({
                    appBlockId,
                    category: category ?? null,
                    featured,
                    featuredOrder: featuredOrder ?? null,
                  })
                }
              >
                Save curation
              </Button>
            </Group>
          </>
        )}
      </Stack>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// Line-level code diff — expands the file-level summary with the actual unified
// line diff per changed/added text file. Lazy: the query only fires once the mod
// toggles "Show code diff" on, so the modal default stays light. Bounded
// server-side (text-only, byte/line/file caps); elided files are labelled with
// WHY they were skipped rather than inlining unbounded content.
//
// The presentational panels (FileListPreview / FileDiffEntry / ManifestDiffPreview)
// + the FileLineDiff type live in the server-free
// `~/components/Apps/reviewDiffPanels` module so they can be unit tested in
// browser mode without importing this page's tRPC server graph.
// ---------------------------------------------------------------------------

export function CodeDiffPanel({
  publishRequestId,
  autoLoad = false,
}: {
  publishRequestId: string;
  /** Fetch + show the file list immediately, with no switch (the review page's Code tab). */
  autoLoad?: boolean;
}) {
  const features = useFeatureFlags();
  const [toggled, setShow] = useState(false);
  const show = autoLoad || toggled;

  const { data, isLoading, error } = trpc.blocks.getPublishRequestDiff.useQuery(
    { publishRequestId },
    // Only fetch once toggled on (lazy). retry:false keeps a failed fetch from
    // hammering MinIO/Forgejo for a request with no diffable artifact.
    { enabled: !!features?.appBlocks && show, retry: false }
  );

  const files = (data?.files ?? []) as FileLineDiff[];

  return (
    <Stack gap={4}>
      <Group gap={8}>
        {!autoLoad && (
          <Switch
            size="sm"
            label="Show code diff"
            checked={show}
            onChange={(e) => setShow(e.currentTarget.checked)}
          />
        )}
        {show && !isLoading && !error && (
          <Text size="xs" c="dimmed">
            {files.length} file{files.length === 1 ? '' : 's'} changed
            {data?.truncated ? ' (some elided)' : ''}
          </Text>
        )}
      </Group>

      {show &&
        (isLoading ? (
          <Text size="xs" c="dimmed">
            Computing line diff from the submitted bundle…
          </Text>
        ) : error ? (
          <Text size="xs" c="red">
            Could not load code diff: {error.message}
          </Text>
        ) : files.length === 0 ? (
          <Text size="xs" c="dimmed">
            No textual file changes to show.
          </Text>
        ) : (
          <Stack gap={6}>
            {files.map((f) => (
              <FileDiffEntry key={f.path} file={f} />
            ))}
          </Stack>
        ))}
    </Stack>
  );
}

// ---------------------------------------------------------------------------
// Structured manifest renderer (replaces the raw JSON dump)
// ---------------------------------------------------------------------------

/** Manifest top-level keys this renderer handles inline. Anything else falls
 * into the "Other manifest fields" disclosure as raw JSON so reviewers can
 * still see unexpected payloads. */
const HANDLED_MANIFEST_KEYS = new Set([
  '$schema',
  'appId',
  'blockId',
  'version',
  'name',
  'description',
  // Store-visible copy: both are MANIFEST-GOVERNED and flow to the app's `/apps`
  // listing on approve, so the reviewer must see them INLINE next to name +
  // description — not buried in the "Other manifest fields" raw-JSON disclosure.
  // The mod is the only gate on store-visible copy changing.
  'tagline',
  // Store-visible OUTBOUND LINK, manifest-governed, published on approve — so it must
  // be visible INLINE to the reviewer, not folded into the raw-JSON disclosure. A link
  // the mod never actually looked at is the one thing this whole surface exists to stop.
  'repository',
  // The issue-tracker / Support link: the same kind of store-visible outbound link as
  // `repository`, published on approve, so it is shown inline beside Source for the same reason.
  'bugs',
  'category',
  'type',
  'minApiVersion',
  'contentRating',
  'renderMode',
  'trustTier',
  'scopes',
  'targets',
  'iframe',
  'settings',
  // `ManifestAnalytics` renders a valid declaration completely (the parser rejects
  // unknown keys). If the contract gains a field, render it there or remove this.
  'analytics',
]);

export function ManifestView({
  manifest,
  includeScopes = true,
}: {
  manifest: Record<string, unknown>;
  /**
   * Render the PERMISSIONS card inline, as part of the manifest view.
   *
   * 🔴 THE REVIEW PAGE PASSES `false`, AND THE CARD IS NOT LOST — it is HOISTED. Permissions
   * are the page's DEFAULT tab (`ManifestScopes`, rendered directly), so leaving it here too
   * would show the same card twice on one page, in two tabs, with no way to tell which one a
   * mod was looking at. The modal keeps the default `true`: it has one scroll and no tabs,
   * so the card's only home is here.
   *
   * 🔴 IT IS A BRANCH, NOT A DOCUMENTED FIELD. The page's Permissions tab and this flag are
   * two halves of one move; flipping this to `true` without deleting the page's own card
   * re-creates the duplicate, which is why the page's tab test asserts exactly ONE
   * permissions card in the document.
   */
  includeScopes?: boolean;
}) {
  const otherKeys = useMemo(
    () =>
      Object.keys(manifest)
        .filter((k) => !HANDLED_MANIFEST_KEYS.has(k))
        .sort(),
    [manifest]
  );

  const hasIframe = !!(manifest.iframe && typeof manifest.iframe === 'object');
  const hasOther = otherKeys.length > 0;

  return (
    <Stack gap="sm">
      <ManifestIdentity manifest={manifest} />
      {/* ABOVE the permissions panel deliberately. "This app now charges for
          access" is a product decision the moderator is the only gate on, and the
          permissions panel cannot show it for an app that already sells goods —
          adding an unlock changes no scopes (see ManifestGoods' docblock). Renders
          nothing at all when the manifest declares no `goods`, which is every app
          approved to date. */}
      <ManifestGoods manifest={manifest} />
      <ManifestAnalytics manifest={manifest} />
      {includeScopes && <ManifestScopes manifest={manifest} />}
      <ManifestTargets manifest={manifest} />
      <ManifestSettings manifest={manifest} />
      {/* Iframe + other-manifest-fields are collapsed-by-default disclosures:
          the default view stays trimmed, but the moderator security signal
          (risky iframe sandbox flags; unexpected/novel manifest keys) is one
          click away. No defaultValue → every item starts closed. */}
      {(hasIframe || hasOther) && (
        <Accordion variant="contained" multiple={false}>
          {hasIframe && (
            <Accordion.Item value="iframe">
              <Accordion.Control>
                <Text size="sm" fw={500}>
                  Iframe
                </Text>
              </Accordion.Control>
              <Accordion.Panel>
                <ManifestIframe manifest={manifest} />
              </Accordion.Panel>
            </Accordion.Item>
          )}
          {hasOther && (
            <Accordion.Item value="other">
              <Accordion.Control>
                <Text size="sm" fw={500}>
                  Other manifest fields ({otherKeys.length})
                </Text>
              </Accordion.Control>
              <Accordion.Panel>
                <ScrollArea h={200}>
                  <Code block style={{ fontSize: 11, padding: 8 }}>
                    {JSON.stringify(
                      Object.fromEntries(otherKeys.map((k) => [k, manifest[k]])),
                      null,
                      2
                    )}
                  </Code>
                </ScrollArea>
              </Accordion.Panel>
            </Accordion.Item>
          )}
        </Accordion>
      )}
    </Stack>
  );
}

function ManifestIdentity({ manifest }: { manifest: Record<string, unknown> }) {
  const name = typeof manifest.name === 'string' ? manifest.name : null;
  const description = typeof manifest.description === 'string' ? manifest.description : null;
  const tagline = typeof manifest.tagline === 'string' ? manifest.tagline : null;
  const repository = typeof manifest.repository === 'string' ? manifest.repository : null;
  // Shown whatever its shape: a string is the link the approve publishes; anything else (a
  // manifest stored before `bugs` was string-only) publishes NO link, and the reviewer is told so
  // rather than having it silently disappear.
  const bugsRaw = manifest.bugs;
  const bugs =
    bugsRaw === undefined
      ? null
      : typeof bugsRaw === 'string'
      ? { text: bugsRaw, valid: true }
      : { text: JSON.stringify(bugsRaw) ?? String(bugsRaw), valid: false };
  const category = typeof manifest.category === 'string' ? manifest.category : null;
  const blockId = typeof manifest.blockId === 'string' ? manifest.blockId : null;
  const version = typeof manifest.version === 'string' ? manifest.version : null;
  const contentRating = typeof manifest.contentRating === 'string' ? manifest.contentRating : null;
  const trustTier = typeof manifest.trustTier === 'string' ? manifest.trustTier : null;
  const renderMode = typeof manifest.renderMode === 'string' ? manifest.renderMode : null;

  return (
    <Card withBorder p="sm">
      <Stack gap="xs">
        <Group justify="space-between" align="flex-start">
          <Stack gap={2}>
            {name && (
              <Text size="md" fw={600}>
                {name}
              </Text>
            )}
            {/* Store-visible one-liner (manifest-governed — goes live on approve). */}
            {tagline && (
              <Text size="sm" c="dimmed">
                {tagline}
              </Text>
            )}
            <Group gap={6}>
              {blockId && <Code>{blockId}</Code>}
              {version && (
                <Badge color="gray" variant="light">
                  v{version}
                </Badge>
              )}
              {category && (
                <Tooltip label="Marketplace category">
                  <Badge color="gray" variant="light">
                    {marketplaceCategoryLabel(category)}
                  </Badge>
                </Tooltip>
              )}
            </Group>
          </Stack>
          <Group gap={6}>
            {contentRating && (
              <Tooltip label="Content rating">
                <Badge color={ratingColor(contentRating)} variant="filled">
                  {offsiteContentRatingLabel(contentRating)}
                </Badge>
              </Tooltip>
            )}
            {trustTier && (
              <Tooltip label="Trust tier">
                <Badge color={trustColor(trustTier)} variant="light">
                  {trustTier}
                </Badge>
              </Tooltip>
            )}
            {renderMode && (
              <Tooltip label="Render mode">
                <Badge color="gray" variant="outline">
                  {renderMode}
                </Badge>
              </Tooltip>
            )}
          </Group>
        </Group>
        {/* Store-visible source-repository link (manifest-governed — goes live on
            approve). PLAIN TEXT, deliberately NOT an anchor: a reviewer must be able to
            READ the destination before deciding, and a one-click link out of a review
            modal is exactly the affordance a hostile submission would want. Shown
            VERBATIM (not normalised) so the mod sees what the author actually wrote. */}
        {repository && (
          <Text size="xs" c="dimmed" data-testid="apps-onsite-review-source-repo">
            Source: <Code>{repository}</Code>
          </Text>
        )}
        {/* Store-visible issue-tracker / Support link (manifest `bugs`), on the same terms as
            Source: plain text, verbatim, never an anchor. */}
        {bugs && (
          <Text size="xs" c="dimmed" data-testid="apps-onsite-review-support">
            Support: <Code>{bugs.text}</Code>
            {!bugs.valid && ' (not a URL string — approving shows no Support link)'}
          </Text>
        )}
        {description && (
          <Text size="sm" c="dimmed" style={{ whiteSpace: 'pre-wrap' }}>
            {description}
          </Text>
        )}
      </Stack>
    </Card>
  );
}

function ratingColor(rating: string): string {
  switch (rating.toLowerCase()) {
    case 'g':
      return 'green';
    case 'pg':
      return 'lime';
    case 'pg13':
      return 'yellow';
    case 'r':
      return 'orange';
    case 'x':
    case 'xxx':
      return 'red';
    default:
      return 'gray';
  }
}

function trustColor(tier: string): string {
  switch (tier.toLowerCase()) {
    case 'internal':
      return 'blue';
    case 'verified':
      return 'green';
    case 'unverified':
      return 'orange';
    default:
      return 'gray';
  }
}

export function ManifestScopeRow({
  scope,
  justifications,
}: {
  scope: string;
  justifications: Record<string, unknown>;
}) {
  const desc = SCOPE_DESCRIPTIONS[scope];
  const known = !!desc;
  const sensitive = isSensitiveBlockScope(scope);
  const rawJustification = justifications[scope];
  const justification =
    typeof rawJustification === 'string' && rawJustification.trim().length > 0
      ? rawJustification.trim()
      : null;
  return (
    /*
      🔴 THE SENSITIVITY IS ON THE ROW AS STATE, NOT ONLY AS A WORD. A guard that looks for
      the string "Sensitive" is walkable by a REWORD — and worse, by any other feature that
      happens to spell it (the consent prompt and the granted-permissions panels both render
      the same `SensitiveScopeBadge`, so a document-wide text match cannot say WHICH scope it
      belongs to). `data-scope` + `data-sensitive` pin the id and the attribute together, so
      a test can assert "THIS scope is flagged and THAT one is not" against the DOM rather
      than against copy, and the assertion survives a rewrite of the badge's label.
    */
    <Stack
      gap={2}
      data-testid="apps-review-scope-row"
      data-scope={scope}
      data-sensitive={sensitive ? 'true' : 'false'}
      data-known={known ? 'true' : 'false'}
    >
      <Group gap={8} align="flex-start" wrap="nowrap">
        <Badge
          variant={known ? 'light' : 'outline'}
          color={known ? (sensitive ? 'orange' : 'blue') : 'red'}
          style={{ fontFamily: 'ui-monospace, monospace' }}
        >
          {scope}
        </Badge>
        {sensitive && <SensitiveScopeBadge />}
        <Text size="xs" c={known ? 'dimmed' : 'red'}>
          {desc ?? 'Unknown scope — would fail at token issuance.'}
        </Text>
      </Group>
      {justification ? (
        <Text size="xs" c="dimmed" style={{ whiteSpace: 'pre-wrap' }}>
          <Text span fw={600} c="dimmed">
            Why:{' '}
          </Text>
          {justification}
        </Text>
      ) : (
        <Text size="xs" c="dimmed" fs="italic">
          No justification provided
        </Text>
      )}
    </Stack>
  );
}

function ManifestPerJobBudget({ manifest }: { manifest: Record<string, unknown> }) {
  const declared = (manifest.page as { buzzBudgetPerGen?: unknown } | undefined)?.buzzBudgetPerGen;
  const budget = resolvePerCallBuzzBudget(declared);
  const usesDefault = !(typeof declared === 'number' && Number.isInteger(declared));
  const overPassThroughMax = budget > PASS_THROUGH_MAX_BUZZ;
  return (
    <Group gap={6} data-testid="apps-review-per-job-budget">
      <IconCoin size={14} />
      <Text size="sm">
        Per-job Buzz budget: <b>{budget}</b>
        {usesDefault && ' (default)'}
      </Text>
      {overPassThroughMax && (
        <Badge
          color="orange"
          variant="light"
          size="sm"
          data-testid="apps-review-per-job-budget-over"
        >
          Over {PASS_THROUGH_MAX_BUZZ}: approve only if intended
        </Badge>
      )}
    </Group>
  );
}

export function ManifestScopes({ manifest }: { manifest: Record<string, unknown> }) {
  const scopes = Array.isArray(manifest.scopes)
    ? (manifest.scopes as unknown[]).filter((s): s is string => typeof s === 'string')
    : [];
  // Optional dev-supplied per-scope justification (scope-id → rationale). Shown
  // to the moderator so they can weigh WHY the app requested each permission.
  // NOTE: these are the developer's STATED rationale — the platform does not (yet)
  // verify the claims; this surface only DISPLAYS them.
  const justifications =
    manifest.scopeJustifications &&
    typeof manifest.scopeJustifications === 'object' &&
    !Array.isArray(manifest.scopeJustifications)
      ? (manifest.scopeJustifications as Record<string, unknown>)
      : {};
  // Same groups and order as the store listing the viewer will see.
  const { sensitive: sensitiveScopes, other: normalScopes } = groupBlockScopes(scopes);
  return (
    <Card withBorder p="sm" data-testid="apps-review-permissions">
      <Stack gap="xs">
        {scopes.length === 0 ? (
          <>
            <Group gap={6}>
              <IconKey size={14} />
              <Text size="sm" fw={600}>
                Permissions (0)
              </Text>
              <Tooltip
                multiline
                w={280}
                label="Permissions the block requests. They are encoded as scopes in the app's signed block-token JWT (distinct from OAuth scopes) and enforced per-operation server-side: every capability re-verifies the token and checks the required scope before it runs."
              >
                <ThemeIcon size="xs" variant="subtle" color="gray">
                  <IconInfoCircle size={13} />
                </ThemeIcon>
              </Tooltip>
            </Group>
            <Text size="xs" c="dimmed" fs="italic">
              No permissions requested — block can only consume host postMessage data, no
              scope-gated platform APIs.
            </Text>
          </>
        ) : (
          <>
            {sensitiveScopes.length > 0 && (
              <Stack gap={8}>
                <Group gap={6}>
                  <IconAlertTriangle size={14} color="var(--mantine-color-orange-6)" />
                  <Text size="sm" fw={600} c="orange">
                    {PERMISSION_GROUP_LABELS.sensitive} ({sensitiveScopes.length})
                  </Text>
                  <Tooltip
                    multiline
                    w={280}
                    label="Elevated-risk permissions — these let the app spend the viewer's Buzz, read the viewer's Buzz balance or private data, or write data other users see. Review the justification for each carefully."
                  >
                    <ThemeIcon size="xs" variant="subtle" color="orange">
                      <IconInfoCircle size={13} />
                    </ThemeIcon>
                  </Tooltip>
                </Group>
                {sensitiveScopes.map((s) => (
                  <ManifestScopeRow key={s} scope={s} justifications={justifications} />
                ))}
                {scopes.includes('ai:write:budgeted') && (
                  <ManifestPerJobBudget manifest={manifest} />
                )}
              </Stack>
            )}
            <Group gap={6}>
              <IconKey size={14} />
              <Text size="sm" fw={600}>
                {PERMISSION_GROUP_LABELS.other} ({normalScopes.length})
              </Text>
              <Tooltip
                multiline
                w={280}
                label="Permissions the block requests. They are encoded as scopes in the app's signed block-token JWT (distinct from OAuth scopes) and enforced per-operation server-side: every capability re-verifies the token and checks the required scope before it runs."
              >
                <ThemeIcon size="xs" variant="subtle" color="gray">
                  <IconInfoCircle size={13} />
                </ThemeIcon>
              </Tooltip>
            </Group>
            {normalScopes.length === 0 ? (
              <Text size="xs" c="dimmed" fs="italic">
                No non-sensitive permissions requested.
              </Text>
            ) : (
              <Stack gap={8}>
                {normalScopes.map((s) => (
                  <ManifestScopeRow key={s} scope={s} justifications={justifications} />
                ))}
              </Stack>
            )}
          </>
        )}
      </Stack>
    </Card>
  );
}

/**
 * THE "THIS APP IS BECOMING PAID" PANEL.
 *
 * 🔴 IT IS INLINE, NOT IN THE "Other manifest fields" DISCLOSURE, AND THAT IS THE
 * WHOLE POINT. `goods` used to land in that collapsed raw-JSON block, which is
 * the same mistake `tagline` and `repository` above record: a manifest-governed
 * fact the moderator is the only gate on, rendered somewhere nobody opens.
 *
 * What the sensitive-permissions panel above already covers, and what it does not:
 * a FREE app declaring its first catalog must add `goods:purchase:self`, which IS
 * a sensitive scope and so already demands a justification the mod reads. The case
 * that panel CANNOT show is an app that ALREADY SELLS ordinary goods and adds an
 * access unlock in v2 — its scope set does not change, so nothing new is justified
 * and nothing new is flagged, while the product goes from "sells an item" to
 * "charges for admission". That is the gap this card closes today. (It is EXPECTED
 * that the scope requirement will later be relaxed for an unlock, which would widen
 * the gap to the free-app case as well — stated as an expectation rather than as a
 * cited design, and deliberately not the argument. This card keys on the KIND, so it
 * holds either way.)
 *
 * 🔴 `goods` IS DELIBERATELY *NOT* ADDED TO `HANDLED_MANIFEST_KEYS`, so it still
 * appears in the raw disclosure as well. That differs from how `tagline` and
 * `repository` were handled, and the reason is fidelity: those are scalars this
 * view renders completely, whereas a good carries an opaque `payload` that this
 * card does NOT render (the platform never interprets it, but a moderator may
 * well want to read it). Suppressing the raw copy would trade a complete view for
 * a partial one. The duplication is the cheaper mistake.
 *
 * Renders the parser's ERRORS too, so an invalid catalog is reported in words
 * rather than leaving the moderator to infer it from JSON that merely looks odd.
 */
function ManifestGoods({ manifest }: { manifest: Record<string, unknown> }) {
  const { goods, errors } = parseManifestGoods(manifest as { goods?: unknown });
  // Nothing declared and nothing malformed ⇒ no card. Every app approved to date
  // is in this state, so an empty panel on every review would be pure noise.
  if (manifest.goods === undefined || manifest.goods === null) return null;
  if (goods.length === 0 && errors.length === 0) return null;

  const unlocks = goods.filter((good) => good.kind === 'app_unlock');
  const items = goods.filter((good) => good.kind !== 'app_unlock');

  return (
    <Card withBorder p="sm">
      <Stack gap="xs">
        {unlocks.length > 0 && (
          <Alert
            icon={<IconLock size={16} />}
            color="red"
            variant="light"
            title="This app is becoming PAID"
          >
            <Stack gap={4}>
              <Text size="xs">
                It declares an <Code>app_unlock</Code> good, so a viewer must buy access before
                using it. Approving this version is what makes that true — check the price and the
                stated reason below against the listing the viewer will see.
              </Text>
              {unlocks.map((unlock) => (
                <Stack key={unlock.id} gap={2}>
                  <Group gap={8} wrap="nowrap">
                    {/* `numberWithCommas`, not `toLocaleString()`: this is MONEY, and
                        the repo's money formatter is regex-based and therefore
                        locale-STABLE. `toLocaleString()` renders 3100 as "3.100"
                        under de-DE, which would also make the browser test's literal
                        assertion depend on the runner's locale. */}
                    <Badge color="red" variant="filled">
                      {numberWithCommas(unlock.priceBuzz)} Buzz
                    </Badge>
                    <Text size="xs" fw={600}>
                      {unlock.title}
                    </Text>
                    <Code>{unlock.id}</Code>
                  </Group>
                  {unlock.description && (
                    <Text size="xs" c="dimmed">
                      {unlock.description}
                    </Text>
                  )}
                  <Text size="xs" style={{ whiteSpace: 'pre-wrap' }}>
                    <Text span fw={600}>
                      Why this app charges:{' '}
                    </Text>
                    {/* 🔴 THE FALLBACK IS UNREACHABLE BY CONSTRUCTION, and is kept only
                        so a missing rationale can never render as the literal
                        "undefined" to a moderator. `unlocks` is derived from the
                        ACCEPTED goods, and the parser rejects an `app_unlock` with no
                        justification — so an unlock that reaches this line always has
                        one, including on the arity-error path. Do not "fix" this by
                        asserting the fallback in a test; it cannot be reached.
                        ⚠️ Narrowly: it is the UNJUSTIFIED catalog that produces zero
                        accepted unlocks and renders only the errors card. An
                        ARITY-violating catalog is also invalid and DOES reach here —
                        two accepted unlocks plus an error — so "invalid ⇒ no alert" is
                        not true in general. */}
                    {unlock.justification ?? '— none provided —'}
                  </Text>
                </Stack>
              ))}
            </Stack>
          </Alert>
        )}

        <Group gap={6}>
          <IconCoin size={14} />
          <Text size="sm" fw={600}>
            Digital goods ({goods.length})
          </Text>
          <Tooltip
            multiline
            w={280}
            label="Entitlements the platform sells to a viewer for Buzz on this app's behalf. The catalog you approve is the catalog that can be sold — a price change needs a new version and another review. Sales split platform 30% / app owner 70%."
          >
            <ThemeIcon size="xs" variant="subtle" color="gray">
              <IconInfoCircle size={13} />
            </ThemeIcon>
          </Tooltip>
        </Group>

        {items.length > 0 && (
          <Stack gap={6}>
            {items.map((good) => (
              <Group key={good.id} gap={8} align="flex-start" wrap="nowrap">
                <Badge variant="light" color="yellow">
                  {numberWithCommas(good.priceBuzz)} Buzz
                </Badge>
                <Stack gap={0}>
                  <Group gap={6} wrap="nowrap">
                    <Text size="xs" fw={600}>
                      {good.title}
                    </Text>
                    <Code>{good.id}</Code>
                  </Group>
                  {good.description && (
                    <Text size="xs" c="dimmed">
                      {good.description}
                    </Text>
                  )}
                  {good.justification && (
                    <Text size="xs" c="dimmed" style={{ whiteSpace: 'pre-wrap' }}>
                      <Text span fw={600} c="dimmed">
                        Why:{' '}
                      </Text>
                      {good.justification}
                    </Text>
                  )}
                </Stack>
              </Group>
            ))}
          </Stack>
        )}

        {errors.length > 0 && (
          <Alert
            icon={<IconAlertTriangle size={16} />}
            color="orange"
            variant="light"
            title={`Goods catalog does not validate (${errors.length})`}
          >
            <Stack gap={2}>
              <Text size="xs">
                Nothing in this catalog can be sold while any entry is invalid — the purchase path
                refuses the whole catalog, not just the bad entry.
              </Text>
              {errors.map((error) => (
                <Text key={error} size="xs" c="orange" style={{ whiteSpace: 'pre-wrap' }}>
                  {error}
                </Text>
              ))}
            </Stack>
          </Alert>
        )}
      </Stack>
    </Card>
  );
}

/**
 * Read only through `parseManifestAnalytics`, the parser submit and the ingest cache
 * use, so the card cannot list an event ingest would refuse.
 */
function ManifestAnalytics({ manifest }: { manifest: Record<string, unknown> }) {
  // `undefined` only: the parser rejects `analytics: null`, so it must show as an error.
  if (manifest.analytics === undefined) return null;
  const { events, errors } = parseManifestAnalytics(manifest);
  const entries = [...events.entries()];

  return (
    <Card withBorder p="sm" data-testid="apps-review-analytics">
      <Stack gap="xs">
        <Group gap={6}>
          <IconChartBar size={14} />
          <Text size="sm" fw={600}>
            Analytics events
          </Text>
          <Tooltip
            multiline
            w={280}
            label="Custom events the app may send about how viewers use it. Only the event names, properties and enum values declared here are recorded: an undeclared property or value is dropped, and an undeclared event is counted without its name. A change needs a new version and another review."
          >
            <ThemeIcon size="xs" variant="subtle" color="gray">
              <IconInfoCircle size={13} />
            </ThemeIcon>
          </Tooltip>
        </Group>

        {errors.length > 0 ? (
          <Alert
            icon={<IconAlertTriangle size={16} />}
            color="orange"
            variant="light"
            // No count: past the cap the parser appends a summary line, so `errors.length`
            // would be wrong.
            title="Analytics declaration does not validate"
          >
            <Stack gap={2}>
              <Text size="xs">
                This declaration is invalid, so the submission can&apos;t be approved until the
                author fixes it.
              </Text>
              {errors.map((error) => (
                <Text
                  key={error}
                  size="xs"
                  c="orange"
                  style={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}
                >
                  {error}
                </Text>
              ))}
            </Stack>
          </Alert>
        ) : entries.length === 0 ? (
          <Text size="xs" c="dimmed">
            Declares analytics but no events.
          </Text>
        ) : (
          <>
            <Text size="xs" c="dimmed">
              {entries.length === 1 ? '1 event declared' : `${entries.length} events declared`}. The
              app can record only these names and enum values — no free text — but number properties
              are unbounded.
            </Text>
            <Stack gap={8}>
              {entries.map(([name, event]) => (
                <Stack key={name} gap={2} data-testid="apps-review-analytics-event">
                  <Code fw={600} style={{ alignSelf: 'flex-start', wordBreak: 'break-all' }}>
                    {name}
                  </Code>
                  {event.description && (
                    <Text size="xs" c="dimmed" style={{ overflowWrap: 'anywhere' }}>
                      {event.description}
                    </Text>
                  )}
                  {event.properties.size === 0 ? (
                    <Text size="xs" c="dimmed" fs="italic">
                      No properties
                    </Text>
                  ) : (
                    <Stack gap={2} pl="sm">
                      {[...event.properties.entries()].map(([propName, prop]) => (
                        <AnalyticsPropertyRow key={propName} name={propName} property={prop} />
                      ))}
                    </Stack>
                  )}
                </Stack>
              ))}
            </Stack>
          </>
        )}
      </Stack>
    </Card>
  );
}

function AnalyticsPropertyRow({
  name,
  property,
}: {
  name: string;
  property: DeclaredEventProperty;
}) {
  return (
    <Group gap={6} wrap="wrap" align="center" data-testid="apps-review-analytics-property">
      <Code style={{ wordBreak: 'break-all' }}>{name}</Code>
      <Badge size="xs" variant="light" color="gray">
        {property.type}
      </Badge>
      {property.type === 'enum' &&
        property.values.map((value) => (
          // Quoted and `pre-wrap`, so whitespace is visible: "a", "a " and "a  b" are
          // distinct declared values.
          <Code key={value} c="blue" style={{ wordBreak: 'break-all', whiteSpace: 'pre-wrap' }}>
            {JSON.stringify(value)}
          </Code>
        ))}
    </Group>
  );
}

function ManifestTargets({ manifest }: { manifest: Record<string, unknown> }) {
  const targets = Array.isArray(manifest.targets)
    ? (manifest.targets as Array<Record<string, unknown>>)
    : [];
  if (targets.length === 0) return null;
  return (
    <Card withBorder p="sm">
      <Stack gap="xs">
        <Group gap={6}>
          <IconLayoutGrid size={14} />
          <Text size="sm" fw={600}>
            Slot targets ({targets.length})
          </Text>
        </Group>
        <Stack gap={6}>
          {targets.map((t, i) => {
            const slotId = typeof t.slotId === 'string' ? t.slotId : '?';
            const priority = typeof t.priority === 'number' ? t.priority : null;
            const requiredContext = Array.isArray(t.requiredContext)
              ? (t.requiredContext as unknown[]).filter((c): c is string => typeof c === 'string')
              : [];
            const slotDesc = SLOT_DESCRIPTIONS[slotId];
            return (
              <Stack key={i} gap={2}>
                <Group gap={6}>
                  <Code>{slotId}</Code>
                  {priority !== null && (
                    <Badge size="xs" color="gray" variant="light">
                      priority {priority}
                    </Badge>
                  )}
                </Group>
                {slotDesc && (
                  <Text size="xs" c="dimmed" pl={4}>
                    {slotDesc}
                  </Text>
                )}
                {requiredContext.length > 0 && (
                  <Group gap={4} pl={4}>
                    <Text size="xs" c="dimmed">
                      requires:
                    </Text>
                    {requiredContext.map((c) => (
                      <Code key={c} style={{ fontSize: 10 }}>
                        {c}
                      </Code>
                    ))}
                  </Group>
                )}
              </Stack>
            );
          })}
        </Stack>
      </Stack>
    </Card>
  );
}

function ManifestIframe({ manifest }: { manifest: Record<string, unknown> }) {
  const iframe =
    manifest.iframe && typeof manifest.iframe === 'object'
      ? (manifest.iframe as Record<string, unknown>)
      : null;
  if (!iframe) return null;
  const src = typeof iframe.src === 'string' ? iframe.src : null;
  const sandbox = typeof iframe.sandbox === 'string' ? iframe.sandbox : null;
  const minHeight = typeof iframe.minHeight === 'number' ? iframe.minHeight : null;
  const maxHeight = typeof iframe.maxHeight === 'number' ? iframe.maxHeight : null;
  const resizable = typeof iframe.resizable === 'boolean' ? iframe.resizable : null;

  const sandboxFlags = sandbox ? sandbox.split(/\s+/).filter(Boolean) : [];

  return (
    <Card withBorder p="sm">
      <Stack gap="xs">
        <Group gap={6}>
          <IconWindow size={14} />
          <Text size="sm" fw={600}>
            Iframe
          </Text>
        </Group>
        {src && (
          <Group gap={6} align="baseline">
            <Text size="xs" c="dimmed" style={{ minWidth: 60 }}>
              src
            </Text>
            <a href={src} target="_blank" rel="noopener" style={{ fontSize: 12 }}>
              {src}
            </a>
          </Group>
        )}
        {sandboxFlags.length > 0 && (
          <Group gap={6} align="baseline">
            <Text size="xs" c="dimmed" style={{ minWidth: 60 }}>
              sandbox
            </Text>
            <Group gap={4}>
              {sandboxFlags.map((flag) => {
                const risky =
                  flag === 'allow-same-origin' ||
                  flag === 'allow-top-navigation' ||
                  flag === 'allow-popups-to-escape-sandbox';
                return (
                  <Tooltip
                    key={flag}
                    label={
                      risky
                        ? 'Higher-risk sandbox flag — review carefully.'
                        : 'Standard sandbox flag.'
                    }
                  >
                    <Badge
                      size="xs"
                      color={risky ? 'orange' : 'gray'}
                      variant="light"
                      leftSection={risky ? <IconShieldLock size={10} /> : undefined}
                    >
                      {flag}
                    </Badge>
                  </Tooltip>
                );
              })}
            </Group>
          </Group>
        )}
        {(minHeight !== null || maxHeight !== null || resizable !== null) && (
          <Group gap={12}>
            {minHeight !== null && (
              <Text size="xs">
                <Text component="span" size="xs" c="dimmed">
                  min height:
                </Text>{' '}
                {minHeight}px
              </Text>
            )}
            {maxHeight !== null && (
              <Text size="xs">
                <Text component="span" size="xs" c="dimmed">
                  max height:
                </Text>{' '}
                {maxHeight}px
              </Text>
            )}
            {resizable !== null && (
              <Text size="xs">
                <Text component="span" size="xs" c="dimmed">
                  resizable:
                </Text>{' '}
                {resizable ? 'yes' : 'no'}
              </Text>
            )}
          </Group>
        )}
      </Stack>
    </Card>
  );
}

function ManifestSettings({ manifest }: { manifest: Record<string, unknown> }) {
  const settings =
    manifest.settings && typeof manifest.settings === 'object'
      ? (manifest.settings as Record<string, unknown>)
      : null;
  const entries = settings ? Object.entries(settings) : [];
  if (entries.length === 0) return null;
  return (
    <Card withBorder p="sm">
      <Stack gap="xs">
        <Group gap={6}>
          <IconAdjustmentsAlt size={14} />
          <Text size="sm" fw={600}>
            Settings ({entries.length})
          </Text>
        </Group>
        <Stack gap={8}>
          {entries.map(([key, raw]) => {
            const def = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
            const type = typeof def.type === 'string' ? def.type : '?';
            const widget = typeof def.widget === 'string' ? def.widget : null;
            const label = typeof def.label === 'string' ? def.label : null;
            const description = typeof def.description === 'string' ? def.description : null;
            const scope = typeof def.scope === 'string' ? def.scope : null;
            const defaultVal = def.default;
            const min = typeof def.min === 'number' ? def.min : null;
            const max = typeof def.max === 'number' ? def.max : null;
            const requiresScope =
              typeof def.requires_scope === 'string' ? def.requires_scope : null;
            return (
              <Stack key={key} gap={2}>
                <Group gap={6} wrap="nowrap" align="baseline">
                  <Code style={{ fontSize: 11 }}>{key}</Code>
                  <Badge size="xs" variant="light">
                    {type}
                    {widget && widget !== type ? `/${widget}` : ''}
                  </Badge>
                  {scope && (
                    <Badge size="xs" color="gray" variant="outline">
                      {scope}
                    </Badge>
                  )}
                  {requiresScope && (
                    <Badge size="xs" color="blue" variant="outline">
                      needs {requiresScope}
                    </Badge>
                  )}
                </Group>
                {label && (
                  <Text size="xs" pl={4}>
                    {label}
                  </Text>
                )}
                {description && (
                  <Text size="xs" c="dimmed" pl={4}>
                    {description}
                  </Text>
                )}
                <Group gap={8} pl={4}>
                  {defaultVal !== undefined && (
                    <Text size="xs" c="dimmed">
                      default: <Code style={{ fontSize: 10 }}>{JSON.stringify(defaultVal)}</Code>
                    </Text>
                  )}
                  {(min !== null || max !== null) && (
                    <Text size="xs" c="dimmed">
                      range: {min ?? '−∞'} – {max ?? '+∞'}
                    </Text>
                  )}
                </Group>
              </Stack>
            );
          })}
        </Stack>
      </Stack>
    </Card>
  );
}
