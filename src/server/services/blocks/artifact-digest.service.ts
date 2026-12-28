/**
 * Storage for the App Blocks artifact digests (`~/shared/utils/app-artifact-digest`): the four
 * manual-apply, no-type `app_block_publish_requests.*_artifact_*` columns and
 * `app_blocks.current_artifact_digest` (migration `20280120120000_app_block_artifact_digest`).
 *
 * 🔴 RAW SQL ONLY, AND ONLY HERE. The columns are `@no-type` in `schema.full.prisma`, so the Prisma
 * client never names them in a default select and this code can deploy before the migration is
 * applied. Every function here is BEST-EFFORT and NEVER THROWS: a missing column (the migration
 * not applied yet) is the expected "nothing recorded" answer, and any other error is logged and
 * answered the same way. These are records for a later phase, so a failure here must never fail a
 * build callback, an approve or a review page.
 *
 * Callers gate every call on `isAppBlocksArtifactDigestEnabled()`.
 */

import { Prisma } from '@prisma/client';

import { noteDegradedRead } from '~/server/services/blocks/degraded-read-log';
import { isMissingColumnError } from '~/server/services/blocks/missing-table-error';
import {
  ARTIFACT_DIGEST_RE,
  compareArtifactDigests,
  type ReviewArtifactDigestView,
} from '~/shared/utils/app-artifact-digest';

/** Raw surfaces: a replica, the primary, a transaction client or a test double. */
export type ArtifactDigestReadClient = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  $queryRaw: (query: any, ...values: any[]) => Promise<any>;
};

export const ARTIFACT_DIGEST_DEGRADED_EVENT = 'app-block-artifact-digest-degraded';

const SHA_RE = /^[0-9a-f]{40}$/;

function digestOrNull(v: unknown): string | null {
  return typeof v === 'string' && ARTIFACT_DIGEST_RE.test(v) ? v : null;
}
function shaOrNull(v: unknown): string | null {
  return typeof v === 'string' && SHA_RE.test(v) ? v : null;
}
function firstRow(rows: unknown): Record<string, unknown> | undefined {
  return Array.isArray(rows) ? (rows[0] as Record<string, unknown> | undefined) : undefined;
}
function degraded(err: unknown): void {
  if (!isMissingColumnError(err)) noteDegradedRead(ARTIFACT_DIGEST_DEGRADED_EVENT, err);
}

/**
 * A PASSED review build's output digest: becomes the request's reviewed digest, built from review
 * commit `sha`. Only a PENDING request of the callback's own `slug` is written (a signed callback
 * naming another app's request records nothing). Once the request is decided it is never written
 * again, so for an approved request the reviewed digest is exactly the one approve saw: the
 * APPROVED-DIGEST SHADOW the live comparison uses. Returns the pair that was stored BEFORE this
 * write (for the non-determinism check), `null` when there was none, or `'not-recorded'` when
 * nothing was written (columns missing, not pending, or an error).
 */
export async function recordReviewedArtifactDigest(
  db: ArtifactDigestReadClient,
  args: { publishRequestId: string; slug: string; sha: string; digest: string }
): Promise<{ sha: string | null; digest: string | null } | null | 'not-recorded'> {
  if (!ARTIFACT_DIGEST_RE.test(args.digest) || !SHA_RE.test(args.sha)) return 'not-recorded';
  try {
    // One statement: the old pair is read under the row lock the UPDATE takes.
    const rows = await db.$queryRaw`WITH old AS (
          SELECT "id", "reviewed_artifact_digest" AS "digest", "reviewed_artifact_source_sha" AS "sha"
          FROM "app_block_publish_requests"
          WHERE "id" = ${args.publishRequestId}
            AND "slug" = ${args.slug}
            AND "status" = 'pending'
          FOR UPDATE
        )
        UPDATE "app_block_publish_requests" pr SET
          "reviewed_artifact_digest" = ${args.digest},
          "reviewed_artifact_source_sha" = ${args.sha}
        FROM old
        WHERE pr."id" = old."id"
        RETURNING old."digest" AS "digest", old."sha" AS "sha"`;
    const row = firstRow(rows);
    if (!row) return 'not-recorded';
    const digest = digestOrNull(row.digest);
    const sha = shaOrNull(row.sha);
    return digest === null && sha === null ? null : { sha, digest };
  } catch (err) {
    degraded(err);
    return 'not-recorded';
  }
}

/**
 * The LIVE build's output digest for the approved request that build deploys (`slug` at platform
 * commit `sha`). Returns that request's APPROVED-DIGEST SHADOW (its reviewed digest, frozen when
 * approve decided it; see {@link recordReviewedArtifactDigest}) for the shadow comparison, or
 * `'not-recorded'` when no approved request matched or nothing could be written.
 *
 * 🔴 `approved_artifact_digest` is deliberately NOT read or written in this phase. It is write-once
 * and a later phase makes it binding, so it may only be set from the digest the moderator was
 * shown, which approve does not carry yet.
 */
export async function recordShippedArtifactDigest(
  db: ArtifactDigestReadClient,
  args: { slug: string; sha: string; digest: string }
): Promise<{ approvedShadow: string | null } | 'not-recorded'> {
  if (!ARTIFACT_DIGEST_RE.test(args.digest)) return 'not-recorded';
  try {
    const rows = await db.$queryRaw`UPDATE "app_block_publish_requests"
        SET "shipped_artifact_digest" = ${args.digest}
        WHERE "slug" = ${args.slug}
          AND "forgejo_commit_sha" = ${args.sha}
          AND "status" = 'approved'
        RETURNING "reviewed_artifact_digest" AS "approvedShadow"`;
    const row = firstRow(rows);
    if (!row) return 'not-recorded';
    return { approvedShadow: digestOrNull(row.approvedShadow) };
  } catch (err) {
    degraded(err);
    return 'not-recorded';
  }
}

/**
 * The digest an app is now serving, once its live deploy succeeded: the live build's digest, or
 * NULL when that build reported none (so a previous version's digest is never left standing for
 * the new one). Best-effort.
 */
export async function recordCurrentArtifactDigest(
  db: ArtifactDigestReadClient,
  appBlockId: string,
  digest: string | null
): Promise<boolean> {
  if (digest !== null && !ARTIFACT_DIGEST_RE.test(digest)) return false;
  try {
    const rows = await db.$queryRaw`UPDATE "app_blocks"
        SET "current_artifact_digest" = ${digest}
        WHERE "id" = ${appBlockId}
        RETURNING "id"`;
    return firstRow(rows) !== undefined;
  } catch (err) {
    degraded(err);
    return false;
  }
}

/**
 * A request's stored digests. `approvedShadow` is the reviewed digest of an APPROVED request (frozen
 * when approve decided it): non-binding, and distinct from the write-once
 * `approved_artifact_digest`, which this phase never writes.
 */
export type StoredArtifactDigests = {
  reviewed: string | null;
  reviewedSourceSha: string | null;
  approvedShadow: string | null;
  shipped: string | null;
};

/**
 * The stored digests of many requests: id → digests, only for requests with at least one. ANY
 * error (a missing column included) yields an empty map: a digest line must never take a page down.
 */
export async function readArtifactDigests(
  db: ArtifactDigestReadClient,
  publishRequestIds: readonly string[]
): Promise<Map<string, StoredArtifactDigests>> {
  const out = new Map<string, StoredArtifactDigests>();
  if (publishRequestIds.length === 0) return out;
  try {
    const rows = await db.$queryRaw`SELECT "id", "status",
          "reviewed_artifact_digest" AS "reviewed",
          "reviewed_artifact_source_sha" AS "reviewedSourceSha",
          "shipped_artifact_digest" AS "shipped"
        FROM "app_block_publish_requests"
        WHERE "id" IN (${Prisma.join([...publishRequestIds])})`;
    for (const row of Array.isArray(rows) ? (rows as Record<string, unknown>[]) : []) {
      if (typeof row.id !== 'string') continue;
      const reviewed = digestOrNull(row.reviewed);
      const d: StoredArtifactDigests = {
        reviewed,
        reviewedSourceSha: shaOrNull(row.reviewedSourceSha),
        approvedShadow: row.status === 'approved' ? reviewed : null,
        shipped: digestOrNull(row.shipped),
      };
      if (d.reviewed || d.shipped) out.set(row.id, d);
    }
    return out;
  } catch (err) {
    degraded(err);
    return new Map();
  }
}

/** The moderator's view of one request's digests, or null when there is nothing to show. */
export function toReviewArtifactDigestView(
  stored: StoredArtifactDigests | undefined,
  nondeterministicBuild: boolean
): ReviewArtifactDigestView | null {
  if (!stored && !nondeterministicBuild) return null;
  const s = stored ?? {
    reviewed: null,
    reviewedSourceSha: null,
    approvedShadow: null,
    shipped: null,
  };
  return {
    ...s,
    comparison: s.shipped ? compareArtifactDigests(s.approvedShadow, s.shipped) : null,
    nondeterministicBuild,
  };
}

/** What an app's author is shown: the approved-digest shadow of the version it serves. */
export type AppArtifactDigests = { approvedShadow: string };

/**
 * Per app: the approved-digest shadow of the version it serves (the reviewed digest of the
 * approved request whose platform commit is the block's current one). Only apps with one. ANY
 * error (a missing column included) yields an empty map.
 */
export async function readAppArtifactDigests(
  db: ArtifactDigestReadClient,
  appBlockIds: readonly string[]
): Promise<Map<string, AppArtifactDigests>> {
  const out = new Map<string, AppArtifactDigests>();
  if (appBlockIds.length === 0) return out;
  try {
    const rows = await db.$queryRaw`SELECT ab."id" AS "id",
          (SELECT pr."reviewed_artifact_digest"
             FROM "app_block_publish_requests" pr
             WHERE pr."app_block_id" = ab."id"
               AND pr."status" = 'approved'
               AND pr."forgejo_commit_sha" = ab."current_version_sha"
             ORDER BY pr."reviewed_at" DESC NULLS LAST
             LIMIT 1) AS "approvedShadow"
        FROM "app_blocks" ab
        WHERE ab."id" IN (${Prisma.join([...appBlockIds])})`;
    for (const row of Array.isArray(rows) ? (rows as Record<string, unknown>[]) : []) {
      const approvedShadow = digestOrNull(row.approvedShadow);
      if (typeof row.id === 'string' && approvedShadow) out.set(row.id, { approvedShadow });
    }
    return out;
  } catch (err) {
    degraded(err);
    return new Map();
  }
}
/**
 * The caller's app rows with `artifactDigest` attached where one is recorded (flag
 * `app-blocks-artifact-digest`). Rows come back as given when the flag is off, when nothing is
 * recorded, or on any error.
 */
export async function withAppArtifactDigests<T extends { appBlockId: string | null }>(
  rows: T[]
): Promise<Array<T & { artifactDigest?: AppArtifactDigests }>> {
  try {
    const ids = rows.map((r) => r.appBlockId).filter((id): id is string => typeof id === 'string');
    if (ids.length === 0) return rows;
    const { isAppBlocksArtifactDigestEnabled } = await import('~/server/services/app-blocks-flag');
    if (!(await isAppBlocksArtifactDigestEnabled())) return rows;
    const { dbRead } = await import('~/server/db/client');
    const digests = await readAppArtifactDigests(dbRead, ids);
    if (digests.size === 0) return rows;
    return rows.map((r) => {
      const d = r.appBlockId ? digests.get(r.appBlockId) : undefined;
      return d ? { ...r, artifactDigest: d } : r;
    });
  } catch {
    return rows;
  }
}
