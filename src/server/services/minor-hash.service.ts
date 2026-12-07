import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import { flagSetAtSql } from '~/server/services/text-scan/flag-sql';
import { LOCK_REVIEW_KIND } from '@civitai/shared/lock-review';
import { uniq } from 'lodash-es';
import { resolutionReasonError } from '@civitai/shared/resolution-reasons';
import { SearchIndexUpdateQueueAction } from '~/server/common/enums';
import { constants } from '~/server/common/constants';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom } from '~/server/logging/client';
import { queueImageSearchIndexUpdate } from '~/server/services/image.service';
import { queueDocumentsForImageMinorChanges } from '~/server/services/image-models-reindex.service';
import {
  MINOR_FLAG_SNAPSHOT_KEY,
  MINOR_LOCKED_PROPERTIES,
  restoreOwnerFlagOverride,
  setModelMinor,
} from '~/server/services/model.service';
import { trackModActivity } from '~/server/services/moderator.service';
import {
  heartbeatMinorRevertClaim,
  holdMinorRevertClaim,
  liveRevertClaimPredicate,
  refuseWhileMinorRevertLive,
  REVERT_CLAIM_KEY,
  revertClaimHeldPredicate,
} from '~/server/services/minor-revert-claim';
import { resolveEntityAppeal } from '~/server/services/report.service';
import { limitConcurrency } from '~/server/utils/concurrency-helpers';
import { throwBadRequestError } from '~/server/utils/errorHandling';
import type { ModelMeta } from '~/server/schema/model.schema';
import {
  loadGrantTextHash,
  settleFlagAppealsAfterModeratorLift,
  stampModeratorTextScanRuling,
} from '~/server/services/text-scan/actions/appeal-text-hash';
import {
  grantModelTextScanPoi,
  POI_LOCKED_PROPERTIES,
  reassertModelPoiRestrictions,
  stampModelTextScanAppeal,
} from '~/server/services/text-scan/actions/model-poi-minor';
import {
  hasOpenTextScanFlag,
  hasTextScanVerdict,
  TEXT_SCAN_FLAGS_KEY,
  type TextScanFlags,
} from '~/server/services/text-scan/flag-snapshot';
import { SYSTEM_NSFW_LOCK_META_KEY } from '@civitai/shared/rating-review';
import { AppealStatus, EntityType } from '~/shared/utils/prisma/enums';
import { asJsonbObjectSql } from '~/server/utils/jsonb-object';
import { bustModelGallerySettings } from '~/server/services/creator-gallery-hidden-users.service';

export type MinorHashMatch = { modelId: number; userId: number };

// Deliberately the main weights only, not the broader `primaryModelFileTypes`
// list: widening adds a single minor-locked model in prod, and this drives an
// irreversible auto-flag. Shared by the scan-hook gate and every query below so
// the three entry points cannot select different populations.
export const MINOR_HASH_FILE_TYPE = 'Model';

// What makes a model's hashes count as "known minor". Only a human decision
// qualifies:
//
//   - `minor AND 'minor' = ANY(lockedProperties)` keeps a creator from
//     self-declaring their way into seeding other people's uploads, and
//   - excluding source='auto' keeps the machine from seeding itself.
//   - 'text-scan' is an unreviewed LLM verdict, excluded for the same reason.
//
// Without that second clause an auto-flagged model becomes a seed, contributing
// EVERY hash on it — including ones no moderator ever tied to minor content — so
// the seed set grows from automated decisions and a dry run can't predict what
// later rounds will match. Measured on the dev clone: dry run said 300, the
// drain wrote 302. It matters more than the count suggests because `minor` lives
// on Model, not ModelVersion: one matching file restricts every version of that
// model, so each extra flag is far wider than the hash that triggered it.
//
// One definition, used by both the scan-time lookup and the CTE below — they
// were duplicated and could silently disagree about what a seed is.
const moderatorMinorSeedPredicate = Prisma.sql`
  m.minor
  AND 'minor' = ANY(m."lockedProperties")
  AND m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'source' IS DISTINCT FROM 'auto'
  AND m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'source' IS DISTINCT FROM 'text-scan'
`;

export const MINOR_HASH_CLEARED_KEY = 'minorHashCleared';

export const MINOR_HASH_ACCEPTED_KEY = 'minorHashAccepted';

// An unreviewed auto-flag is presumed correct once the owner has had a month to
// contest it. Without a bound the queue only grows — one dev-clone sweep alone
// added 290 rows.
export const AUTO_FLAG_REVIEW_WINDOW_DAYS = 30;

// Inlined as a literal: Prisma binds a JS number as int8 and `make_interval`
// only takes int4, so an interpolated parameter fails to resolve the function
// (42883) and every query using it 500s.
const reviewWindowCutoff = Prisma.sql`now() - make_interval(days => ${Prisma.raw(
  String(AUTO_FLAG_REVIEW_WINDOW_DAYS)
)})`;

// A rollback is a human deciding the model is NOT minor, and the rollback deletes
// the snapshot — so without a separate record of it the model drops straight back
// into the candidate set and the next unattended run flags it again. Verified on
// dev: rolled a model back, the scan hook re-flagged it five minutes later.
//
// Scoped by time rather than excluding the model outright: a file uploaded AFTER
// the rollback is a fresh act by the uploader, not the decision that was
// reverted, so it can still be caught. Otherwise one revert would blind the
// automation to that model permanently.
const notMinorHashClearedPredicate = Prisma.sql`
  (
    NOT (m.meta ? ${MINOR_HASH_CLEARED_KEY})
    OR mf."createdAt" > (m.meta->${MINOR_HASH_CLEARED_KEY}->>'at')::timestamptz
  )
`;

export const minorSrcCte = Prisma.sql`
  minor_src AS (
    SELECT DISTINCT mfh.hash, m."userId", m.id AS "minorModelId"
    FROM "Model" m
    JOIN "ModelVersion" mv ON mv."modelId" = m.id
    JOIN "ModelFile" mf ON mf."modelVersionId" = mv.id AND mf.type = ${MINOR_HASH_FILE_TYPE}
    JOIN "ModelFileHash" mfh ON mfh."fileId" = mf.id AND mfh.type = 'SHA256'
    WHERE ${moderatorMinorSeedPredicate}
  )
`;

// Shared by the sweep's count and its limited select so the totals always
// describe the same population the writes are drawn from.
export const minorHashCandidatesCte = Prisma.sql`
  candidates AS (
    SELECT m.id AS "modelId", m."userId",
           bool_or(EXISTS (
             SELECT 1 FROM minor_src s WHERE s.hash = mfh.hash AND s."userId" = m."userId"
           )) AS "sameUploader"
    FROM "ModelFileHash" mfh
    JOIN "ModelFile" mf ON mf.id = mfh."fileId" AND mf.type = ${MINOR_HASH_FILE_TYPE}
    JOIN "ModelVersion" mv ON mv.id = mf."modelVersionId"
    JOIN "Model" m ON m.id = mv."modelId"
    WHERE mfh.type = 'SHA256'
      AND mfh.hash IN (SELECT hash FROM minor_src)
      AND NOT m.minor
      AND m.status <> 'Deleted'
      AND ${notMinorHashClearedPredicate}
    GROUP BY m.id, m."userId"
  )
`;

export async function findMinorHashMatches(sha256: string): Promise<MinorHashMatch[]> {
  if (!sha256) return [];

  const rows = await dbRead.$queryRaw<{ id: number; userId: number }[]>`
    SELECT DISTINCT m.id, m."userId"
    FROM "ModelFileHash" mfh
    JOIN "ModelFile" mf ON mf.id = mfh."fileId" AND mf.type = ${MINOR_HASH_FILE_TYPE}
    JOIN "ModelVersion" mv ON mv.id = mf."modelVersionId"
    JOIN "Model" m ON m.id = mv."modelId"
    WHERE mfh.type = 'SHA256' AND mfh.hash = ${sha256.toUpperCase()}
      AND ${moderatorMinorSeedPredicate}
  `;

  return rows.map(({ id, userId }) => ({ modelId: id, userId }));
}

const SYSTEM_USER_ID = constants.system.user.id;

export type MinorHashOutcome = 'flagged' | 'queued' | 'skipped';

// The sweep gets this via `notMinorHashClearedPredicate` inside its candidate CTE,
// but the scan path can't: the match query's `m` is the SEED side, while the model
// a clear applies to is the one being scanned.
async function isMinorHashClearedForFile({
  modelId,
  fileId,
}: {
  modelId: number;
  fileId: number;
}): Promise<boolean> {
  const rows = await dbRead.$queryRaw<{ cleared: boolean }[]>`
    SELECT mf."createdAt" <= (m.meta->${MINOR_HASH_CLEARED_KEY}->>'at')::timestamptz AS cleared
    FROM "Model" m
    JOIN "ModelFile" mf ON mf.id = ${fileId}
    WHERE m.id = ${modelId}
      AND m.meta ? ${MINOR_HASH_CLEARED_KEY}
  `;

  return rows[0]?.cleared === true;
}

export async function applyMinorHashMatch({
  modelId,
  userId,
  fileId,
  matches,
}: {
  modelId: number;
  userId: number;
  fileId: number;
  matches: MinorHashMatch[];
}): Promise<MinorHashOutcome> {
  if (matches.some((match) => match.modelId === modelId)) return 'skipped';

  const others = matches.filter((match) => match.modelId !== modelId);
  if (!others.length) return 'skipped';
  if (!others.some((match) => match.userId === userId)) return 'queued';

  // Only the write path pays for the clear lookup — nearly every scan has already
  // returned above.
  if (await isMinorHashClearedForFile({ modelId, fileId })) return 'skipped';

  // setModelMinor snapshots pre-state itself (source 'auto' for this activity).
  await setModelMinor({
    id: modelId,
    minor: true,
    userId: SYSTEM_USER_ID,
    activity: 'setMinorAutoHash',
  });

  return 'flagged';
}

export async function checkMinorHashOnScan({
  modelId,
  userId,
  fileId,
  sha256,
}: {
  modelId: number;
  userId: number;
  fileId: number;
  sha256: string;
}): Promise<MinorHashOutcome> {
  try {
    const matches = await findMinorHashMatches(sha256);
    const outcome = await applyMinorHashMatch({ modelId, userId, fileId, matches });

    if (outcome === 'flagged') {
      logToAxiom(
        {
          type: 'info',
          name: 'minor-hash-scan-check',
          message: 'flagged',
          modelId,
          userId,
          sha256,
        },
        'webhooks'
      );
    }

    return outcome;
  } catch (error) {
    logToAxiom(
      {
        type: 'warning',
        name: 'minor-hash-scan-check',
        message: error instanceof Error ? error.message : String(error),
        modelId,
        userId,
        sha256,
      },
      'webhooks'
    );
    return 'skipped';
  }
}

// Each task awaits ~6-8 sequential round trips, so throughput is bounded by DB
// latency; capping simultaneous models is the only lever needed. `limit` is the
// per-call batch size, and both actions are resumable, so a large backfill is
// drained by repeated small calls rather than one long-running request.
export const DEFAULT_SWEEP_CONCURRENCY = 5;

export type SweepCandidate = { modelId: number; userId: number; sameUploader: boolean };

export type SweepReport = {
  candidates: number;
  sameUploader: number;
  differentUploader: number;
  flagged: number;
  failed: number;
  sample: SweepCandidate[];
};

export async function sweepMinorHashMatches({
  dryRun,
  limit,
  concurrency = DEFAULT_SWEEP_CONCURRENCY,
}: {
  dryRun: boolean;
  limit: number;
  concurrency?: number;
}): Promise<SweepReport> {
  // `limit` caps writes, so the returned slice is same-uploader rows only. The
  // report's totals therefore come from a separate uncapped count — otherwise a
  // dry run would describe its own window instead of the real population.
  const [totals] = await dbRead.$queryRaw<{ candidates: number; sameUploader: number }[]>`
    WITH ${minorSrcCte},
    ${minorHashCandidatesCte}
    SELECT count(*)::int AS "candidates",
           count(*) FILTER (WHERE c."sameUploader")::int AS "sameUploader"
    FROM candidates c
  `;

  const rows = await dbRead.$queryRaw<SweepCandidate[]>`
    WITH ${minorSrcCte},
    ${minorHashCandidatesCte}
    SELECT c."modelId", c."userId", c."sameUploader"
    FROM candidates c
    WHERE c."sameUploader"
    ORDER BY c."modelId"
    LIMIT ${limit}
  `;

  const report: SweepReport = {
    candidates: totals?.candidates ?? 0,
    sameUploader: totals?.sameUploader ?? 0,
    differentUploader: (totals?.candidates ?? 0) - (totals?.sameUploader ?? 0),
    flagged: 0,
    failed: 0,
    sample: rows.slice(0, 20),
  };

  if (dryRun) return report;

  const tasks = rows.map((row) => async () => {
    try {
      await setModelMinor({
        id: row.modelId,
        minor: true,
        userId: SYSTEM_USER_ID,
        activity: 'setMinorAutoHash',
      });
      report.flagged++;
    } catch (error) {
      report.failed++;
      logToAxiom(
        {
          type: 'error',
          name: 'minor-hash-sweep',
          message: error instanceof Error ? error.message : String(error),
          modelId: row.modelId,
        },
        'webhooks'
      );
    }
  });

  await limitConcurrency(tasks, concurrency);

  // Logged here rather than by the caller so an HTTP timeout on a long backfill
  // cannot lose the record of writes that already committed.
  logToAxiom(
    {
      type: 'info',
      name: 'minor-hash-sweep',
      message: 'sweep complete',
      candidates: report.candidates,
      sameUploader: report.sameUploader,
      differentUploader: report.differentUploader,
      flagged: report.flagged,
      failed: report.failed,
    },
    'webhooks'
  );

  return report;
}

export type MinorHashReviewRow = {
  modelId: number;
  modelName: string;
  userId: number;
  username: string | null;
  status: string;
  hash: string;
  createdAt: Date;
  modelVersionId: number | null;
  minorModelId: number;
  minorModelName: string | null;
  minorUserId: number;
  minorModelVersionId: number | null;
};

// The review queue's matches, one row per matching file hash. Shared with the lock-review approval
// check, so a model that is on the queue is exactly a model that check refuses.
const reviewMatchFrom = Prisma.sql`
  FROM "ModelFileHash" mfh
  JOIN "ModelFile" mf ON mf.id = mfh."fileId" AND mf.type = ${MINOR_HASH_FILE_TYPE}
  JOIN "ModelVersion" mv ON mv.id = mf."modelVersionId"
  JOIN "Model" m ON m.id = mv."modelId"
  WHERE mfh.type = 'SHA256'
    AND mfh.hash IN (SELECT hash FROM minor_src)
    AND NOT m.minor
    AND m.status <> 'Deleted'
    AND NOT (m.meta ? 'minorHashDismissed')
    -- A targeted rollback of a manual flag applied from this very queue would
    -- otherwise put the model straight back on it.
    AND ${notMinorHashClearedPredicate}
`;
// A same-uploader match is flagged by the sweep rather than queued.
const reviewMatchSameUploader = Prisma.sql`bool_or(EXISTS (
  SELECT 1 FROM minor_src s WHERE s.hash = mfh.hash AND s."userId" = m."userId"
))`;

/**
 * The ids of the models on the minor file-match review queue, as a query; `where` (over `m`)
 * narrows the models it reads. Shared with the nsfw lock backfill, which skips these models.
 */
export function pendingMinorHashMatchIdsSql(where: Prisma.Sql = Prisma.sql`TRUE`): Prisma.Sql {
  return Prisma.sql`
    WITH ${minorSrcCte}
    SELECT m.id ${reviewMatchFrom} AND ${where}
    GROUP BY m.id
    HAVING NOT ${reviewMatchSameUploader}
  `;
}

/** Whether the model is on the minor file-match review queue, waiting for a moderator. */
export async function hasPendingMinorHashMatch(
  modelId: number,
  db: Pick<typeof dbRead, '$queryRaw'> = dbRead
): Promise<boolean> {
  const [row] = await db.$queryRaw<{ pending: boolean }[]>`
    SELECT EXISTS (${pendingMinorHashMatchIdsSql(Prisma.sql`m.id = ${modelId}`)}) AS pending
  `;
  return row?.pending === true;
}

export async function getMinorHashMatchesForReview({ limit }: { limit: number }) {
  // One extra row tells us the cap truncated the queue, so the UI can say so
  // rather than silently presenting a partial list as the whole thing.
  const take = limit + 1;

  const rows = await dbRead.$queryRaw<MinorHashReviewRow[]>`
    WITH ${minorSrcCte},
    candidates AS (
      SELECT m.id AS "modelId", m.name AS "modelName", m."userId", m.status::text AS status,
             m."createdAt",
             ${reviewMatchSameUploader} AS "sameUploader",
             -- Same ORDER BY in both aggregates so element [1] of each comes from
             -- the same row: the reported version is the one carrying the
             -- reported hash, not just any version of the model.
             (array_agg(mfh.hash ORDER BY mfh.hash, mv.id))[1] AS hash,
             (array_agg(mv.id ORDER BY mfh.hash, mv.id))[1] AS "modelVersionId"
      ${reviewMatchFrom}
      GROUP BY m.id, m.name, m."userId", m.status, m."createdAt"
    )
    SELECT c."modelId", c."modelName", c."userId", u.username, c.status, c.hash, c."createdAt",
           c."modelVersionId",
           s."minorModelId", mm.name AS "minorModelName", s."userId" AS "minorUserId",
           -- Resolved here rather than carried through minor_src: that CTE is shared
           -- with the sweep, and widening its DISTINCT would change its cardinality.
           (SELECT mv2.id
            FROM "ModelFileHash" h2
            JOIN "ModelFile" f2 ON f2.id = h2."fileId" AND f2.type = ${MINOR_HASH_FILE_TYPE}
            JOIN "ModelVersion" mv2 ON mv2.id = f2."modelVersionId"
            WHERE h2.type = 'SHA256' AND h2.hash = c.hash AND mv2."modelId" = s."minorModelId"
            ORDER BY mv2.id
            LIMIT 1) AS "minorModelVersionId"
    FROM candidates c
    JOIN LATERAL (
      SELECT s2."minorModelId", s2."userId"
      FROM minor_src s2
      WHERE s2.hash = c.hash AND s2."userId" <> c."userId"
      ORDER BY s2."minorModelId"
      LIMIT 1
    ) s ON TRUE
    LEFT JOIN "Model" mm ON mm.id = s."minorModelId"
    LEFT JOIN "User" u ON u.id = c."userId"
    WHERE NOT c."sameUploader"
    ORDER BY c."modelId"
    LIMIT ${take}
  `;

  // The client sorts and filters this set, so the server order is just a stable
  // default.
  return { items: rows.slice(0, limit), truncated: rows.length > limit };
}

export type MinorHashMatchDetail = {
  modelCoverUrl: string | null;
  modelCoverType: string | null;
  modelCreatedAt: Date | null;
  uploaderModelCount: number;
  uploaderJoinedAt: Date | null;
  minorModelCoverUrl: string | null;
  minorModelCoverType: string | null;
  minorModelStatus: string | null;
  minorModelDeletedAt: Date | null;
  minorUsername: string | null;
  minorFlaggedAt: Date | null;
  minorFlaggedByUsername: string | null;
};

// Fetched per-row on expand rather than joined into the list query: covers,
// uploader counts and flag provenance are all per-model lookups that would turn
// a 25-row page into 25x that work for detail most rows never show.
export async function getMinorHashMatchDetail({
  modelId,
  minorModelId,
}: {
  modelId: number;
  /** Null when nothing seeded the flag — a manual Set-as-Minor. Every seed-side
   * column then comes back null while the model's own half still loads. */
  minorModelId: number | null;
}) {
  // Every seed-side id is cast rather than left to inference: a null bind reaches
  // Postgres untyped, and `col = $1` with no type to resolve against fails.
  const coverSql = (id: number | null, field: 'url' | 'type') => Prisma.sql`
    (SELECT i.${Prisma.raw(`"${field}"`)}::text
     FROM "ModelVersion" mv
     JOIN "Post" p ON p."modelVersionId" = mv.id
     JOIN "Image" i ON i."postId" = p.id
     WHERE mv."modelId" = ${id}::int
     ORDER BY i.index NULLS LAST, i.id
     LIMIT 1)
  `;

  const [detail] = await dbRead.$queryRaw<MinorHashMatchDetail[]>`
    SELECT
      ${coverSql(modelId, 'url')} AS "modelCoverUrl",
      ${coverSql(modelId, 'type')} AS "modelCoverType",
      m."createdAt" AS "modelCreatedAt",
      (SELECT count(*)::int FROM "Model" om WHERE om."userId" = m."userId" AND om.status <> 'Deleted')
        AS "uploaderModelCount",
      u."createdAt" AS "uploaderJoinedAt",
      ${coverSql(minorModelId, 'url')} AS "minorModelCoverUrl",
      ${coverSql(minorModelId, 'type')} AS "minorModelCoverType",
      mm.status::text AS "minorModelStatus",
      mm."deletedAt" AS "minorModelDeletedAt",
      mu.username AS "minorUsername",
      ma."createdAt" AS "minorFlaggedAt",
      fu.username AS "minorFlaggedByUsername"
    FROM "Model" m
    LEFT JOIN "User" u ON u.id = m."userId"
    LEFT JOIN "Model" mm ON mm.id = ${minorModelId}::int
    LEFT JOIN "User" mu ON mu.id = mm."userId"
    -- The latest flag only: the log is append-only, so a re-flagged seed has one row per flag.
    LEFT JOIN LATERAL (
      SELECT "createdAt", "userId" FROM "ModActivity"
      WHERE "entityType" = 'model' AND "entityId" = ${minorModelId}::int AND activity = 'setMinor'
      ORDER BY "createdAt" DESC, id DESC
      LIMIT 1
    ) ma ON true
    LEFT JOIN "User" fu ON fu.id = ma."userId"
    WHERE m.id = ${modelId}
  `;

  return detail ?? null;
}

export type AutoFlaggedMinorMatch = {
  minorModelId: number;
  minorModelName: string | null;
  minorModelVersionId: number | null;
  minorModelDeletedAt: Date | null;
  hash: string;
  modelVersionId: number | null;
};

// The auto-flag path stores no pointer to what it matched — captureMinorFlagSnapshot
// records pre-state only — so the seed is re-derived from the hash on demand. That
// also means this reports the seed's CURRENT state: if the seed has since been
// unflagged nothing comes back, which is the signal a moderator weighing Revert
// wants, not a defect.
//
// Deliberately not `minorSrcCte`: that materializes every seed (~17k models, ~0.5s)
// and this runs per expanded row. Starting from the one model's hashes keeps it on
// `modelFileHash_hash_cs` in both directions.
export async function getAutoFlaggedMinorMatch({ modelId }: { modelId: number }) {
  const [match] = await dbRead.$queryRaw<AutoFlaggedMinorMatch[]>`
    SELECT m.id AS "minorModelId", m.name AS "minorModelName",
           smv.id AS "minorModelVersionId", m."deletedAt" AS "minorModelDeletedAt",
           mfh.hash, mv.id AS "modelVersionId"
    FROM "ModelFileHash" mfh
    JOIN "ModelFile" mf ON mf.id = mfh."fileId" AND mf.type = ${MINOR_HASH_FILE_TYPE}
    JOIN "ModelVersion" mv ON mv.id = mf."modelVersionId" AND mv."modelId" = ${modelId}
    JOIN "ModelFileHash" smfh ON smfh.hash = mfh.hash AND smfh.type = 'SHA256'
    JOIN "ModelFile" smf ON smf.id = smfh."fileId" AND smf.type = ${MINOR_HASH_FILE_TYPE}
    JOIN "ModelVersion" smv ON smv.id = smf."modelVersionId"
    JOIN "Model" m ON m.id = smv."modelId"
    WHERE mfh.type = 'SHA256'
      AND m.id <> ${modelId}
      AND ${moderatorMinorSeedPredicate}
    ORDER BY mfh.hash, m.id, smv.id
    LIMIT 1
  `;

  return match ?? null;
}

// The Auto-flagged tab's detail panel. Two queries rather than one join so the
// second is the exact same `getMinorHashMatchDetail` the review queue expands
// with — the panels stay identical by construction, not by being kept in step.
//
// The detail query runs even with no seed. A manual Set-as-Minor has no hash
// match by definition, and that is most of what the appeals tab reviews — short
// -circuiting here left those panels with no cover, no upload date and "0 models"
// for the uploader.
export async function getAutoFlaggedMinorDetail({ modelId }: { modelId: number }) {
  const match = await getAutoFlaggedMinorMatch({ modelId });
  const detail = await getMinorHashMatchDetail({
    modelId,
    minorModelId: match?.minorModelId ?? null,
  });

  return { match, detail };
}

export type AutoFlaggedMinorModel = {
  modelId: number;
  modelName: string;
  userId: number;
  username: string | null;
  status: string;
  flaggedAt: Date;
  prevNsfw: boolean | null;
  prevGalleryLevel: number | null;
};

// The scan hook flags same-uploader re-uploads with no human in the loop, so
// this is the queue that makes those decisions reviewable. Confirmed ones drop
// out: a later `setMinor` is the moderator signing off, and it also protects the
// model from a bulk rollback.
export async function getAutoFlaggedMinorModels({ limit }: { limit: number }) {
  const rows = await dbRead.$queryRaw<AutoFlaggedMinorModel[]>`
    SELECT m.id AS "modelId", m.name AS "modelName", m."userId", u.username,
           m.status::text AS status,
           (m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'at')::timestamptz AS "flaggedAt",
           (m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'prevNsfw')::boolean AS "prevNsfw",
           (m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'prevGalleryLevel')::int AS "prevGalleryLevel"
    FROM "Model" m
    LEFT JOIN "User" u ON u.id = m."userId"
    WHERE m.meta ? ${MINOR_FLAG_SNAPSHOT_KEY}
      AND m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'source' = 'auto'
      AND NOT ${humanConfirmedPredicate}
      AND NOT (m.meta ? ${MINOR_HASH_ACCEPTED_KEY})
      AND (m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'at')::timestamptz > ${reviewWindowCutoff}
    ORDER BY (m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'at')::timestamptz DESC, m.id DESC
    LIMIT ${limit + 1}
  `;

  return { items: rows.slice(0, limit), truncated: rows.length > limit };
}

// Sign-off. Promoting the snapshot to source='manual' is what carries the whole
// decision: the model leaves this queue, a blanket rollback can no longer revert
// it, and — the part the ModActivity row alone never did — its hashes start
// seeding future matches, which is the point of a moderator affirming the flag.
// `confirmedFrom` keeps the record that it began as an automated flag, and is
// COALESCEd so a second confirm reads the already-promoted 'manual' without
// erasing that origin — the owner alert and notification both key off it.
//
// The ModActivity row is still written: it is the audit trail of who signed off,
// and it remains the only protection from a blanket rollback for a model whose
// snapshot capture failed (best-effort) and therefore can't be promoted.
export async function confirmMinorHashAutoFlag({
  modelId,
  userId,
  reason,
  note,
  textHash,
  recordTextScanRuling = true,
}: {
  modelId: number;
  userId: number;
  reason?: string;
  note?: string;
  /** Stamp the ruling only while the flag still carries the text the moderator saw. */
  textHash?: string;
  /** False when the caller has already recorded the ruling and only wants the sign-off. */
  recordTextScanRuling?: boolean;
}) {
  const promoted = await dbWrite.$executeRaw`
    UPDATE "Model" m
    SET meta = jsonb_set(
      m.meta,
      ARRAY[${MINOR_FLAG_SNAPSHOT_KEY}],
      m.meta->${MINOR_FLAG_SNAPSHOT_KEY} || jsonb_build_object(
        'source', 'manual',
        'confirmedFrom', COALESCE(
          m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->'confirmedFrom',
          m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->'source'
        ),
        'confirmedAt', now(),
        'confirmedBy', ${userId}
      )
    )
    WHERE m.id = ${modelId}
      AND m.meta ? ${MINOR_FLAG_SNAPSHOT_KEY}
      AND NOT ${liveRevertClaimPredicate}
  `;
  if (!promoted) await refuseWhileMinorRevertLive(dbWrite, modelId);

  await trackModActivity(userId, {
    entityType: 'model',
    entityId: modelId,
    activity: 'setMinor',
  });

  if (!recordTextScanRuling) return { hadVerdict: true, stamped: true };

  // Affirming the flag is a ruling on the text-scan verdict too. A hash-only flag has no verdict to
  // rule on, and the sign-off above has already happened, so a failed stamp is only logged.
  let hadVerdict = false;
  try {
    const model = await dbWrite.model.findUnique({
      where: { id: modelId },
      select: { meta: true },
    });
    hadVerdict = hasTextScanVerdict(model?.meta, 'minor');
    let stamped = hadVerdict;
    if (hadVerdict) {
      const changed = await stampModelTextScanAppeal({
        modelId,
        userId,
        decision: 'appealUpheld',
        labels: ['minor'],
        via: 'moderator',
        reason,
        note,
        expectTextHash: textHash,
      });
      if (textHash) stamped = changed > 0;
    }
    return { hadVerdict, stamped };
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'text-scan',
      message: 'moderator minor ruling not recorded on confirm',
      modelId,
      error: error instanceof Error ? error.message : String(error),
    });
    return { hadVerdict, stamped: false };
  }
}

export async function revertMinorHashAutoFlag({
  modelId,
  userId,
  recordTextScanRuling,
  reason,
  note,
  textHash,
  skipRefusal,
  keepWhenRefused,
}: {
  modelId: number;
  userId: number;
  reason?: string;
  note?: string;
  /** A moderator's direct revert; an appeal records its own grant instead. */
  recordTextScanRuling?: boolean;
  /** The flagged text the moderator ruled on; stamped instead of the model's current text. */
  textHash?: string;
  /** A granted appeal, which has already decided the flag is the automation's. */
  skipRefusal?: boolean;
  /** Leave a flag the revert may not undo in place and report it in `keptMinor`, instead of refusing. */
  keepWhenRefused?: boolean;
}): Promise<RollbackReport> {
  const refuse = (refusal: string) => {
    if (keepWhenRefused)
      return { candidates: 1, rolledBack: 0, skipped: 0, failed: 0, keptMinor: 1, sample: [] };
    throw throwBadRequestError(refusal);
  };
  let claim: string | undefined;
  if (!skipRefusal) {
    const refusal = await minorRevertRefusal(modelId);
    if (refusal) return refuse(refusal);
    // A confirm can land between this check and the first write, so the claim re-applies the check
    // in its WHERE and confirms refuse while it is live.
    claim = await claimMinorRevert(modelId);
    if (!claim) {
      const since = await minorRevertRefusal(modelId);
      if (since) return refuse(since);
    }
  }
  // setModelMinor's fan-out can outlast the claim's expiry, so it is renewed for as long as this runs.
  const stopHeartbeat = claim ? heartbeatMinorRevertClaim(dbWrite, modelId, claim) : undefined;
  try {
    return await revertClaimed({
      modelId,
      userId,
      recordTextScanRuling,
      reason,
      note,
      textHash,
      claim,
    });
  } finally {
    stopHeartbeat?.();
    if (claim) await releaseMinorRevertClaim(modelId, claim);
  }
}

async function revertClaimed({
  modelId,
  userId,
  recordTextScanRuling,
  reason,
  note,
  textHash,
  claim,
}: {
  modelId: number;
  userId: number;
  recordTextScanRuling?: boolean;
  reason?: string;
  note?: string;
  textHash?: string;
  claim?: string;
}): Promise<RollbackReport> {
  // Before the revert drops the minor lock, so a rescan landing in between sees the ruling.
  if (
    recordTextScanRuling &&
    !(await stampModeratorTextScanRuling({
      modelId,
      userId,
      label: 'minor',
      reason,
      note,
      textHash,
    }))
  )
    logToAxiom({
      type: 'error',
      name: 'text-scan',
      message: 'moderator minor ruling not recorded: model text unreadable',
      modelId,
    });

  const report = await rollbackMinorHashAutoFlags({
    dryRun: false,
    limit: 1,
    modelIds: [modelId],
    revertClaim: claim,
  });

  await trackModActivity(userId, {
    entityType: 'model',
    entityId: modelId,
    activity: 'rollbackMinorAutoHash',
  });

  // After the lift, and only for a moderator's own revert: an appeal's revert is followed by its
  // own resolution, which must not be pre-empted.
  if (recordTextScanRuling)
    await settleFlagAppealsAfterModeratorLift({
      modelId,
      userId,
      liftedLabels: ['minor'],
      recordRulings: false,
    });

  return report;
}

// Human sign-off the setMinor audit row does not show yet: a text-scan keep stamps its ruling before
// it confirms, and a manual set stamps manualSetAt in its transaction but audits after the commit.
const affirmedSinceSnapshotPredicate = Prisma.sql`
  COALESCE(
    GREATEST(
      (m.meta->${TEXT_SCAN_FLAGS_KEY}->'minor'->'appealUpheld'->>'at')::timestamptz,
      (m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'manualSetAt')::timestamptz
    ) > (m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'at')::timestamptz,
    false
  )
`;

/** The claim's token, or undefined when the flag is not one a revert may undo. */
export async function claimMinorRevert(modelId: number): Promise<string | undefined> {
  const token = randomUUID();
  const claimed = await dbWrite.$executeRaw`
    UPDATE "Model" m
    SET meta = jsonb_set(
      m.meta,
      ARRAY[${MINOR_FLAG_SNAPSHOT_KEY}, ${REVERT_CLAIM_KEY}],
      jsonb_build_object('token', ${token}::text, 'at', now())
    )
    WHERE m.id = ${modelId}
      AND m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'source' IN ('auto', 'text-scan')
      AND NOT ${humanConfirmedPredicate}
      AND NOT ${affirmedSinceSnapshotPredicate}
  `;
  return claimed ? token : undefined;
}

// Usually a no-op: a completed rollback has already dropped the snapshot the claim lives in.
async function releaseMinorRevertClaim(modelId: number, token: string) {
  await dbWrite.$executeRaw`
    UPDATE "Model" m
    SET meta = jsonb_set(
      m.meta,
      ARRAY[${MINOR_FLAG_SNAPSHOT_KEY}],
      (m.meta->${MINOR_FLAG_SNAPSHOT_KEY}) - ${REVERT_CLAIM_KEY}::text
    )
    WHERE m.id = ${modelId}
      AND m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->${REVERT_CLAIM_KEY}->>'token' = ${token}::text
  `;
}

/**
 * Whether a moderator set or confirmed minor at or after the model's text-scan minor flag. A flag
 * with no recorded time counts every such ruling.
 */
export async function moderatorSetMinorSinceTextScanFlag(modelId: number): Promise<boolean> {
  const [row] = await dbWrite.$queryRaw<{ since: boolean }[]>`
    SELECT ${moderatorSetMinorSince(flagSetAtSql('minor'), { orAt: true })} AS since
    FROM "Model" m
    WHERE m.id = ${modelId}
  `;
  return !!row?.since;
}

/**
 * Why a revert may not undo this model's flag: it undoes automation only, never a moderator's flag
 * or one a moderator set or confirmed since the automation's snapshot. The admin rollback with
 * explicit model ids stays the way to undo those.
 */
export async function minorRevertRefusal(modelId: number): Promise<string | undefined> {
  const [row] = await dbWrite.$queryRaw<{ source: string | null; humanSince: boolean }[]>`
    SELECT m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'source' AS source,
           (${humanConfirmedPredicate} OR ${affirmedSinceSnapshotPredicate}) AS "humanSince"
    FROM "Model" m
    WHERE m.id = ${modelId}
  `;
  if (!row?.source) return;
  if (row.source !== 'auto' && row.source !== 'text-scan')
    return 'This minor flag was set by a moderator, not by automation, so it cannot be reverted. Unset it by hand.';
  if (row.humanSince)
    return 'A moderator has set, confirmed or kept this minor flag since it was applied, so it cannot be reverted. Unset it by hand.';
}

export type MinorFlagAppealRow = {
  appealId: number;
  appealMessage: string;
  appealCreatedAt: Date;
  modelId: number;
  modelName: string;
  userId: number;
  username: string | null;
  status: string;
  minor: boolean;
  poi: boolean;
  textScanFlags: TextScanFlags | null;
  flaggedAt: Date | null;
  flagSource: string | null;
  flagConfirmedFrom: string | null;
  prevNsfw: boolean | null;
  prevGalleryLevel: number | null;
};

// Deliberately not the Auto-flagged tab's population narrowed by an appeal: that
// tab filters source='auto' inside a 30-day window and drops accepted flags, so
// an appeal against a moderator's own Set-as-Minor — or against a flag that has
// since aged out — would surface nowhere. An appeal is a human asking for review,
// which outranks every one of those bounds.
//
// No gate on the model still being minor either. Reverting from the Auto-flagged
// tab leaves the appeal Pending, and hiding it here would strand it with nowhere
// left to close it; `minor` is returned instead so the row shows that state.
export async function getMinorFlagAppealsForReview({ limit }: { limit: number }) {
  const rows = await dbRead.$queryRaw<MinorFlagAppealRow[]>`
    SELECT a.id AS "appealId", a."appealMessage", a."createdAt" AS "appealCreatedAt",
           m.id AS "modelId", m.name AS "modelName", m."userId", u.username,
           m.status::text AS status, m.minor, m.poi,
           m.meta->${TEXT_SCAN_FLAGS_KEY} AS "textScanFlags",
           (m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'at')::timestamptz AS "flaggedAt",
           m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'source' AS "flagSource",
           -- A moderator affirming an auto-flag rewrites source to 'manual', so this
           -- is the only surviving record that a hash match started it. Consumers
           -- COALESCE the two, same as the model-flagged-minor notification query.
           m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'confirmedFrom' AS "flagConfirmedFrom",
           (m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'prevNsfw')::boolean AS "prevNsfw",
           (m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'prevGalleryLevel')::int AS "prevGalleryLevel"
    FROM "Appeal" a
    JOIN "Model" m ON m.id = a."entityId"
    LEFT JOIN "User" u ON u.id = m."userId"
    WHERE a."entityType" = 'Model' AND a.category IS NULL
      AND COALESCE(a.context->>'kind', '') <> ${LOCK_REVIEW_KIND}
      -- Cast rather than parameterize the enum: Prisma sends the value as text and
      -- Postgres has no AppealStatus = text operator.
      AND a.status::text = ${AppealStatus.Pending}
    ORDER BY a."createdAt", a.id
    LIMIT ${limit + 1}
  `;

  return { items: rows.slice(0, limit), truncated: rows.length > limit };
}

export type AppealLabel = 'minor' | 'poi';
export type AppealLabelDecision = 'uphold' | 'overturn';

const LABEL_NOUN: Record<AppealLabel, string> = { minor: 'a minor', poi: 'a real person' };

// The flag decision is written first and the appeal resolved last, so a failure
// between them leaves the appeal open and visibly unactioned rather than closed
// against a model nothing happened to.
export async function resolveMinorFlagAppeal({
  modelId,
  uphold,
  userId,
  labels,
  resolvedReason,
  internalNotes,
}: {
  modelId: number;
  uphold: boolean;
  userId: number;
  labels?: Partial<Record<AppealLabel, AppealLabelDecision>>;
  resolvedReason?: string;
  internalNotes?: string;
}) {
  // Read from the primary: a revert inside replication lag is exactly the race the uphold
  // guard exists for, and the replica would still answer "flagged". One PK lookup.
  const model = await dbWrite.model.findUnique({
    where: { id: modelId },
    select: { minor: true, poi: true, meta: true },
  });
  const meta = (model?.meta ?? null) as ModelMeta | null;
  const flagged: AppealLabel[] = [];
  if (model?.minor) flagged.push('minor');
  const poiTextScan = !!model?.poi && hasOpenTextScanFlag(meta, 'poi');
  const poiHash = !!model?.poi && !!meta?.poiFlagSnapshot;
  if (poiTextScan || poiHash) flagged.push('poi');

  for (const label of Object.keys(labels ?? {}) as AppealLabel[])
    if (!flagged.includes(label))
      throw throwBadRequestError(
        `This model is no longer flagged as depicting ${LABEL_NOUN[label]}`
      );
  // Upholding a lifted flag writes nothing but still tells the owner their request was denied.
  if (uphold && !labels && !flagged.length)
    throw throwBadRequestError('This model is no longer flagged');

  const decide = (label: AppealLabel) => labels?.[label] ?? (uphold ? 'uphold' : 'overturn');
  const upheld = flagged.filter((label) => decide(label) === 'uphold');
  const overturned = flagged.filter((label) => decide(label) === 'overturn');
  const approved = labels ? overturned.length > 0 : !uphold;

  // Checked against the verdict this ruling writes: a per-label ruling also decides flagged labels it
  // does not name.
  if (resolvedReason) {
    const ruledOn = approved ? overturned : flagged;
    const invalid = resolutionReasonError(
      'flagAppeal',
      approved ? 'Approved' : 'Rejected',
      resolvedReason,
      internalNotes,
      ruledOn.length ? ruledOn : undefined
    );
    if (invalid) throw throwBadRequestError(invalid);
  }

  const grantHashes: Record<string, string> = {};
  for (const label of overturned) {
    // A hash-only real-person flag has no text verdict to grant against.
    if (label === 'poi' && !poiTextScan) continue;
    const hash = await loadGrantTextHash('Model', modelId, label);
    if (!hash)
      throw throwBadRequestError(
        "Could not read this model's text, so the grant cannot record what it covers. The appeal is still open."
      );
    grantHashes[label] = hash;
  }

  // The sign-off only: the appeal's own upheld stamp below is the ruling.
  if (upheld.includes('minor'))
    await confirmMinorHashAutoFlag({ modelId, userId, recordTextScanRuling: false });
  // Call-site import: poi-hash.service imports this module.
  const loadPoiHash = () => import('~/server/services/poi-hash.service');
  if (upheld.includes('poi') && poiHash)
    await (await loadPoiHash()).confirmPoiHashAutoFlag({ modelId, userId, fromAppeal: true });
  const upheldVerdicts = upheld.filter((label) => hasTextScanVerdict(meta, label));
  if (upheldVerdicts.length)
    await stampModelTextScanAppeal({
      modelId,
      userId,
      decision: 'appealUpheld',
      labels: upheldVerdicts,
    });

  // Before the lift, so a rescan landing in between sees the grant. The poi grant is stamped by the
  // same statement that lifts it, so a failed lift leaves the appeal retryable.
  if (overturned.includes('minor')) {
    await stampModelTextScanAppeal({
      modelId,
      userId,
      decision: 'appealGranted',
      labels: ['minor'],
      grantHashes,
    });
    const snapshot = meta?.minorFlagSnapshot;
    const origin = snapshot?.confirmedFrom ?? snapshot?.source;
    // A moderator's own flag is unset, never rolled back to a pre-state they did not choose. A
    // confirmed automated flag is still rolled back: the owner's appeal is against the automation.
    const report =
      origin === 'auto' || origin === 'text-scan'
        ? await revertMinorHashAutoFlag({ modelId, userId, skipRefusal: true })
        : undefined;
    if (report?.failed)
      logToAxiom({
        type: 'error',
        name: 'minor-hash-rollback',
        message: 'appeal overturn: the flag rollback failed, unsetting minor instead',
        modelId,
      });
    // The owner asked and a moderator agreed, so a minor flag from before the automation goes too.
    if (!report?.rolledBack) await setModelMinor({ id: modelId, minor: false, userId });
  }
  // With both flags, the text-scan grant lifts the flag, restores its own pre-state and drops the
  // hash snapshot.
  if (overturned.includes('poi') && poiTextScan)
    await grantModelTextScanPoi({ modelId, userId, grantHash: grantHashes.poi });
  else if (overturned.includes('poi'))
    await (await loadPoiHash()).revertPoiHashAutoFlag({ modelId, userId, fromAppeal: true });

  await resolveEntityAppeal({
    ids: [modelId],
    entityType: EntityType.Model,
    status: approved ? AppealStatus.Approved : AppealStatus.Rejected,
    resolvedReason,
    internalNotes,
    userId,
    modelAppealKind: 'flag',
  });

  // The grants cover the current text, so there is nothing to rescan. The moderator app still reads
  // the flag.
  return { rescanQueued: false };
}

export async function dismissMinorHashMatch({
  modelId,
  userId,
}: {
  modelId: number;
  userId: number;
}) {
  await dbWrite.$executeRaw`
    UPDATE "Model"
    SET meta = ${asJsonbObjectSql('meta')}
      || jsonb_build_object('minorHashDismissed', jsonb_build_object('at', now(), 'by', ${userId}))
    WHERE id = ${modelId}
  `;

  await trackModActivity(userId, {
    entityType: 'model',
    entityId: modelId,
    activity: 'dismissMinorHashMatch',
  });
}

type RollbackCandidateRow = {
  modelId: number;
  /** Null on a snapshot written before it was kept. */
  prevMinor: boolean | null;
  ownerDeclaredMinor: boolean;
  prevNsfw: boolean;
  prevSfwOnly: boolean;
  prevGalleryLevel: number | null;
  prevLockedProperties: string[];
  prevMinorImageIds: number[];
};

/**
 * Why the model was minor before the flag being rolled back, if it was: the rollback undoes that
 * flag, never an earlier one. A snapshot from before `prevMinor` was kept has to be read from what
 * it did record, and doubt keeps the flag: a wrongly kept one costs a moderator a click.
 */
function minorBeforeFlag(
  row: Pick<
    RollbackCandidateRow,
    'prevMinor' | 'ownerDeclaredMinor' | 'prevNsfw' | 'prevSfwOnly' | 'prevLockedProperties'
  >
): 'recorded' | 'declared' | 'locked' | 'sfwOnly' | undefined {
  if (typeof row.prevMinor === 'boolean') return row.prevMinor ? 'recorded' : undefined;
  if (row.ownerDeclaredMinor) return 'declared';
  if (row.prevLockedProperties.includes('minor')) return 'locked';
  // The state a minor flag leaves; nothing recorded says whether one did.
  if (row.prevSfwOnly && !row.prevNsfw) return 'sfwOnly';
}

// A tie on the text-scan clock counts as after (as poi-hash's seed rule does); the snapshot clock
// keeps its strict comparison.
function moderatorSetMinorSince(since: Prisma.Sql, { orAt = false } = {}) {
  return Prisma.sql`
    EXISTS (
      SELECT 1 FROM "ModActivity" ma
      WHERE ma."entityType" = 'model'
        AND ma."entityId" = m.id
        AND ma.activity = 'setMinor'
        AND ma."createdAt" ${orAt ? Prisma.sql`>=` : Prisma.sql`>`} ${since}
    )
  `;
}

// A moderator has since reviewed and affirmed the flag by hand (a later
// `ModActivity` row with activity = 'setMinor') — their decision must stand.
// Excluded in SQL rather than filtered after the fact: these rows keep their
// meta key forever, so leaving them inside the `ORDER BY id LIMIT n` window
// would let them permanently occupy slots and stall the drain once enough of
// them accumulate below the limit.
const humanConfirmedPredicate = moderatorSetMinorSince(
  Prisma.sql`(m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'at')::timestamptz`
);

// A blanket rollback undoes the hash automation's decisions only. Manual flags are snapshotted too
// (so they CAN be undone), and text-scan flags carry their own appeal path; both are only ever
// reverted by an explicit `modelIds` request.
const autoFlaggedPredicate = Prisma.sql`
  m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'source' = 'auto'
`;

// Aging out of the review window is itself a decision that the flag stands, so a
// blanket rollback must leave it alone for the same reason it leaves a moderator's
// confirmation alone. A targeted `modelIds` request still overrides — naming the
// model IS the deliberate decision.
const notAcceptedPredicate = Prisma.sql`
  NOT (m.meta ? ${MINOR_HASH_ACCEPTED_KEY})
`;

export type RollbackOutcome = 'rolledBack' | 'keptMinor' | 'skipped' | 'failed';
export type RollbackSample = { modelId: number; outcome: RollbackOutcome };

export type RollbackReport = {
  candidates: number;
  rolledBack: number;
  skipped: number;
  failed: number;
  /** Models left minor: minor before the flag, or a flag a revert may not undo. Not in `rolledBack`. */
  keptMinor: number;
  sample: RollbackSample[];
};

// In the restore's own statement, so a failure before the reassert cannot leave a real-person model
// without its locks.
const withPoiLocksSql = (locks: string[]) => Prisma.sql`CASE
  WHEN poi THEN ARRAY(SELECT DISTINCT unnest(${locks}::text[] || ${POI_LOCKED_PROPERTIES}::text[]))
  ELSE ${locks}::text[]
END`;

// A revert whose claim lapsed (a confirm may have landed since) stops before it clears anything more.
const REVERT_CLAIM_LOST = 'minor revert claim lapsed before its write';
const revertClaimHeld = (token?: string) =>
  token ? Prisma.sql`AND ${revertClaimHeldPredicate(token)}` : Prisma.empty;

/**
 * Rolls back a flag on a model that was minor before it: the locks it added go, and the snapshot
 * with them, while the earlier minor flag and everything it holds stay.
 */
async function rollBackFlagOnMinorModel(
  row: RollbackCandidateRow,
  keptBy: NonNullable<ReturnType<typeof minorBeforeFlag>>,
  revertClaim?: string
) {
  // A keep resting on an earlier minor lock keeps the flag's locks too, so only a moderator can
  // clear it. The others put back the locks from before: a minor lock would make the model a
  // seed for automated repeat-uploader flags, and nobody confirmed it.
  const locks =
    keptBy === 'locked'
      ? uniq([...row.prevLockedProperties, ...MINOR_LOCKED_PROPERTIES])
      : row.prevLockedProperties;
  const written = await dbWrite.$executeRaw`
    UPDATE "Model" m
    SET "lockedProperties" = ${withPoiLocksSql(locks)},
        meta = (COALESCE(meta, '{}'::jsonb) - ${MINOR_FLAG_SNAPSHOT_KEY} - ${SYSTEM_NSFW_LOCK_META_KEY}::text)
          || jsonb_build_object(${MINOR_HASH_CLEARED_KEY}, jsonb_build_object('at', now()))
    WHERE m.id = ${row.modelId}
      ${revertClaimHeld(revertClaim)}
  `;
  if (revertClaim && !written) throw new Error(REVERT_CLAIM_LOST);
  await trackModActivity(SYSTEM_USER_ID, {
    entityType: 'model',
    entityId: row.modelId,
    activity: 'rollbackMinorAutoHash',
  }).catch(() => null);
  await reassertModelPoiRestrictions(row.modelId);
  if (keptBy === 'sfwOnly')
    logToAxiom(
      {
        type: 'info',
        name: 'minor-hash-rollback',
        message: 'kept minor: an older snapshot recorded an SFW-only model, and no prior flag',
        modelId: row.modelId,
      },
      'webhooks'
    );
}

export async function rollbackMinorHashAutoFlags({
  dryRun,
  limit,
  concurrency = DEFAULT_SWEEP_CONCURRENCY,
  modelIds,
  revertClaim,
}: {
  dryRun: boolean;
  limit: number;
  concurrency?: number;
  /** A moderator's revert: every write that clears the flag first checks this claim is still held. */
  revertClaim?: string;
  /**
   * Targeted mode. Rolls back exactly these models regardless of flag source,
   * and without the human-confirmation skip — naming a model IS the deliberate
   * decision that skip exists to protect.
   */
  modelIds?: number[];
}): Promise<RollbackReport> {
  const targeted = Boolean(modelIds?.length);

  // Counted uncapped and separately from the candidate window: `skipped` must be the
  // complement of `scope` (auto-flagged AND (confirmed OR accepted)), so an operator
  // draining in batches can tell "nothing left to undo" (candidates 0, skipped 0) from
  // "everything left is protected" (candidates 0, skipped > 0). Targeted runs skip
  // nothing, so the count is moot there.
  const [confirmed] = targeted
    ? [{ total: 0, ids: [] as number[] }]
    : await dbRead.$queryRaw<{ total: number; ids: number[] }[]>`
        WITH confirmed AS (
          SELECT m.id
          FROM "Model" m
          WHERE m.meta ? ${MINOR_FLAG_SNAPSHOT_KEY}
            AND ${autoFlaggedPredicate}
            AND (${humanConfirmedPredicate} OR (m.meta ? ${MINOR_HASH_ACCEPTED_KEY}))
        )
        SELECT (SELECT count(*)::int FROM confirmed) AS total,
               COALESCE(
                 (SELECT array_agg(id ORDER BY id) FROM (SELECT id FROM confirmed ORDER BY id LIMIT 20) t),
                 ARRAY[]::int[]
               ) AS ids
      `;

  const scope = targeted
    ? Prisma.sql`m.id = ANY(${modelIds}::int[])`
    : Prisma.sql`${autoFlaggedPredicate} AND NOT ${humanConfirmedPredicate} AND ${notAcceptedPredicate}`;

  const rows = await dbRead.$queryRaw<RollbackCandidateRow[]>`
    SELECT m.id AS "modelId",
           (m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'prevMinor')::boolean AS "prevMinor",
           COALESCE(m.meta->'ownerFlagOverride'->'flags' ? 'minor', false)
             OR COALESCE(m.meta->'ownerDeclaredFlags'->'flags' ? 'minor', false) AS "ownerDeclaredMinor",
           (m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'prevNsfw')::boolean AS "prevNsfw",
           (m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'prevSfwOnly')::boolean AS "prevSfwOnly",
           (m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'prevGalleryLevel')::int AS "prevGalleryLevel",
           ARRAY(
             SELECT jsonb_array_elements_text(m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->'prevLockedProperties')
           ) AS "prevLockedProperties",
           ARRAY(
             SELECT (jsonb_array_elements_text(m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->'prevMinorImageIds'))::int
           ) AS "prevMinorImageIds"
    FROM "Model" m
    WHERE m.meta ? ${MINOR_FLAG_SNAPSHOT_KEY}
      AND ${scope}
    ORDER BY m.id
    LIMIT ${limit}
  `;

  const report: RollbackReport = {
    candidates: rows.length,
    rolledBack: 0,
    skipped: confirmed?.total ?? 0,
    failed: 0,
    keptMinor: 0,
    sample: [],
  };

  const addSample = (modelId: number, outcome: RollbackOutcome) => {
    if (report.sample.length < 20) report.sample.push({ modelId, outcome });
  };

  // Appended last so processed models keep priority on the 20 sample slots.
  const addConfirmedSamples = () => {
    for (const modelId of confirmed?.ids ?? []) addSample(modelId, 'skipped');
  };

  if (dryRun) {
    for (const row of rows) {
      const outcome = minorBeforeFlag(row) ? 'keptMinor' : 'rolledBack';
      report[outcome]++;
      addSample(row.modelId, outcome);
    }
    addConfirmedSamples();
    return report;
  }

  const tasks = rows.map((row) => async () => {
    try {
      const keptBy = minorBeforeFlag(row);
      if (keptBy) {
        await rollBackFlagOnMinorModel(row, keptBy, revertClaim);
        report.keptMinor++;
        addSample(row.modelId, 'keptMinor');
        return;
      }

      if (revertClaim && !(await holdMinorRevertClaim(dbWrite, row.modelId, revertClaim)))
        throw new Error(REVERT_CLAIM_LOST);
      // Reuses setModelMinor's own machinery (search index, caches, image
      // propagation) instead of hand-rolling the unset — it also clears every
      // image's `minor`, including ones legitimately minor beforehand, which is
      // why prevMinorImageIds gets re-marked afterward.
      await setModelMinor({
        id: row.modelId,
        minor: false,
        userId: SYSTEM_USER_ID,
        activity: 'rollbackMinorAutoHash',
      });

      // A real-person or private model stays SFW-only as the flag left it, so no read sees it mature.
      const restored = await dbWrite.$executeRaw`
        UPDATE "Model" m
        SET nsfw = CASE WHEN poi OR availability = 'Private' THEN false ELSE ${row.prevNsfw} END,
            "sfwOnly" = CASE WHEN poi OR availability = 'Private' THEN true ELSE ${
              row.prevSfwOnly
            } END,
            "gallerySettings" = CASE
              WHEN poi OR availability = 'Private' THEN "gallerySettings"
              WHEN ${row.prevGalleryLevel}::int IS NULL
                THEN COALESCE("gallerySettings", '{}'::jsonb) - 'level'
              ELSE COALESCE("gallerySettings", '{}'::jsonb)
                || jsonb_build_object('level', ${row.prevGalleryLevel}::int)
            END,
            "lockedProperties" = ${withPoiLocksSql(row.prevLockedProperties)},
            -- The snapshot goes, so the clear stamp is the only surviving record
            -- that a human said "not minor" — see notMinorHashClearedPredicate.
            meta = (COALESCE(meta, '{}'::jsonb) - ${MINOR_FLAG_SNAPSHOT_KEY} - ${SYSTEM_NSFW_LOCK_META_KEY}::text)
              || jsonb_build_object(
                   ${MINOR_HASH_CLEARED_KEY}, jsonb_build_object('at', now())
                 )
        WHERE m.id = ${row.modelId}
          ${revertClaimHeld(revertClaim)}
      `;
      if (revertClaim && !restored) throw new Error(REVERT_CLAIM_LOST);
      await restoreOwnerFlagOverride(row.modelId, { revertedFlag: 'minor' });
      // The restore above moves sfwOnly and the gallery level after setModelMinor's own bust.
      await bustModelGallerySettings([row.modelId]);
      // Before the image re-mark: the reassert's side effects rewrite every image's minor flag.
      await reassertModelPoiRestrictions(row.modelId);

      if (row.prevMinorImageIds.length) {
        await dbWrite.$executeRaw`
          UPDATE "Image" SET minor = true WHERE id = ANY(${row.prevMinorImageIds}::int[])
        `;
        await queueImageSearchIndexUpdate({
          ids: row.prevMinorImageIds,
          action: SearchIndexUpdateQueueAction.Update,
        });
        await queueDocumentsForImageMinorChanges({ minorImageIds: row.prevMinorImageIds });
      }

      report.rolledBack++;
      addSample(row.modelId, 'rolledBack');
    } catch (error) {
      report.failed++;
      addSample(row.modelId, 'failed');
      logToAxiom(
        {
          type: 'error',
          name: 'minor-hash-rollback',
          message: error instanceof Error ? error.message : String(error),
          modelId: row.modelId,
        },
        'webhooks'
      );
    }
  });

  await limitConcurrency(tasks, concurrency);
  addConfirmedSamples();

  logToAxiom(
    {
      type: 'info',
      name: 'minor-hash-rollback',
      message: 'rollback complete',
      candidates: report.candidates,
      rolledBack: report.rolledBack,
      keptMinor: report.keptMinor,
      skipped: report.skipped,
      failed: report.failed,
    },
    'webhooks'
  );

  return report;
}

// The 30-day window hides an unreviewed flag from the queue; this makes that
// durable. Kept as `source: 'auto'` on purpose — moderatorMinorSeedPredicate
// excludes 'auto', so a flag no human ever looked at never becomes the seed for
// further automated flags. No status filter for an in-app appeal: any one at all
// means a human already looked, so sweeping it up as "nobody objected" would
// overwrite that decision with a presumption. A site-form appeal (category set) is
// decided in a queue that rules on the unpublish, not the flag, so it holds the
// sweep only while Pending.
export async function acceptExpiredMinorAutoFlags({
  dryRun,
  limit,
}: {
  dryRun: boolean;
  limit: number;
}): Promise<{ accepted: number }> {
  if (dryRun) {
    const [row] = await dbRead.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count
      FROM "Model" m
      WHERE m.meta ? ${MINOR_FLAG_SNAPSHOT_KEY}
        AND m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'source' = 'auto'
        AND NOT (m.meta ? ${MINOR_HASH_ACCEPTED_KEY})
        AND m.minor
        AND (m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'at')::timestamptz <= ${reviewWindowCutoff}
        AND NOT EXISTS (
          SELECT 1 FROM "Appeal" a
          WHERE a."entityType" = 'Model' AND a."entityId" = m.id
            AND (a.category IS NULL OR a.status = 'Pending')
            AND COALESCE(a.context->>'kind', '') <> ${LOCK_REVIEW_KIND}
        )
    `;
    return { accepted: row?.count ?? 0 };
  }

  const accepted = await dbWrite.$executeRaw`
    UPDATE "Model" SET meta = ${asJsonbObjectSql('meta')}
      || jsonb_build_object(${MINOR_HASH_ACCEPTED_KEY}, jsonb_build_object('at', now()))
    WHERE id IN (
      SELECT m.id
      FROM "Model" m
      WHERE m.meta ? ${MINOR_FLAG_SNAPSHOT_KEY}
        AND m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'source' = 'auto'
        AND NOT (m.meta ? ${MINOR_HASH_ACCEPTED_KEY})
        AND m.minor
        AND (m.meta->${MINOR_FLAG_SNAPSHOT_KEY}->>'at')::timestamptz <= ${reviewWindowCutoff}
        AND NOT EXISTS (
          SELECT 1 FROM "Appeal" a
          WHERE a."entityType" = 'Model' AND a."entityId" = m.id
            AND (a.category IS NULL OR a.status = 'Pending')
            AND COALESCE(a.context->>'kind', '') <> ${LOCK_REVIEW_KIND}
        )
      ORDER BY m.id
      LIMIT ${limit}
    )
  `;

  return { accepted };
}
