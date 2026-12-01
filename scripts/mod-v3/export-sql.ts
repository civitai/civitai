/**
 * Writes the two read-only queries behind a Mod v3 offline training export:
 *
 *   audit.sql   one row per exclusion leg: how many candidate images it drops and one control id it drops.
 *   export.sql  the candidate rows whose image is kept. Ids and labels only: no url, no bytes, no prompt.
 *
 * The keep decision is the "KnightsImageGate" view's `sweepServable` column (plus the optional tag list), so this file
 * holds no copy of the gate. The audit legs only attribute a drop to a reason, built from the shared SQL fragments the
 * gate is compiled from (`@civitai/shared/held-media`). An image can match several legs.
 *
 *   pnpm exec tsx scripts/mod-v3/export-sql.ts --out <dir>
 *     [--candidates <file.sql>]          a SELECT with an "imageId" column; default: the rating label sets below
 *     [--locked-limit N]                 default rating candidates only: most recent moderator-locked images taken
 *     [--exclude-tag-ids-file <path>]    integer tag ids, one per line, kept off the repo; their images are dropped
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { csamInBlockedForSql } from '@civitai/shared/csam-blocked-for';
import {
  csamReportListedImageIdsSql,
  heldUserSql,
  sharedFileHeldImageSql,
} from '@civitai/shared/held-media';
import { KNIGHTS_VOTE_NSFW_LEVEL_REASON } from '@civitai/shared/new-order';

const RATING_QUESTION = 'knights.image.nsfwLevel';
/** The moderator rating activity (apps/knights trials/harvest.service.ts `MODERATOR_RULING_ACTIVITY`). */
const MODERATOR_RATING_ACTIVITY = 'setNsfwLevel';

/**
 * The rating label sets, one row per (image, source): `knights` (the settled, written-back verdict), `mod_confirmed`
 * (an Inquisitor review two moderators confirmed) and `mod_locked` (a level a moderator set by hand). `scanner` is the
 * site level when the Knights vote settled, before the verdict overwrote it; NULL where unknown.
 */
export function ratingCandidatesSql(lockedLimit: number): string {
  if (!Number.isInteger(lockedLimit) || lockedLimit < 0) throw new Error('Bad --locked-limit');
  return `
  SELECT * FROM (
    SELECT DISTINCT ON (i."imageId") i."imageId", 'knights'::text AS source, i."resolvedValue" AS value,
      i."resolvedFromLevel"::text AS scanner
    FROM "KnightsQueueItem" i
    WHERE i."questionKey" = '${RATING_QUESTION}' AND i."status" = 'Resolved' AND i."appliedAt" IS NOT NULL
      AND NOT i."isHiddenCheck" AND i."resolvedValue" IS NOT NULL
    ORDER BY i."imageId", i."resolvedAt" DESC, i."id" DESC
  ) k
  UNION ALL
  SELECT * FROM (
    SELECT DISTINCT ON (r."imageId") r."imageId", 'mod_confirmed'::text, r."confirmedValue",
      qi."resolvedFromLevel"::text
    FROM "KnightsInquisitorReview" r
    LEFT JOIN "KnightsQueueItem" qi ON qi."id" = r."queueItemId"
    WHERE r."status" = 'confirmed' AND r."confirmedValue" IS NOT NULL
    ORDER BY r."imageId", r."closedAt" DESC NULLS LAST, r."id" DESC
  ) c
  UNION ALL
  SELECT * FROM (
    SELECT l."id", 'mod_locked'::text, l."nsfwLevel"::text, NULL::text
    FROM "Image" l
    WHERE l."nsfwLevelLocked"
      AND l."metadata"->>'nsfwLevelReason' IS DISTINCT FROM '${KNIGHTS_VOTE_NSFW_LEVEL_REASON}'
      AND EXISTS (
        SELECT 1 FROM "ModActivity" a
        WHERE a."entityType" = 'image' AND a."entityId" = l."id"
          AND a."activity" = '${MODERATOR_RATING_ACTIVITY}' AND a."userId" IS NOT NULL
      )
    ORDER BY l."id" DESC
    LIMIT ${lockedLimit}
  ) m`;
}

export function buildSql({
  candidates,
  excludeTagIds,
}: {
  candidates: string;
  excludeTagIds: number[];
}) {
  for (const id of excludeTagIds)
    if (!Number.isInteger(id) || id < 0) throw new Error(`Bad tag id ${id}`);
  const body = candidates.trim().replace(/;\s*$/, '');
  if (body.includes(';')) throw new Error('--candidates must be a single SELECT');

  const tagLeg = excludeTagIds.length
    ? `EXISTS (SELECT 1 FROM "TagsOnImageDetails" t WHERE t."imageId" = ids."imageId" AND NOT t."disabled"
        AND t."tagId" IN (${excludeTagIds.join(', ')}))`
    : 'false';

  // One row per candidate image. A candidate whose Image row is gone has hasImage false and is never kept.
  const judged = `
candidates AS (${body}
),
judged AS (
  SELECT ids."imageId", m."id" IS NOT NULL AS "hasImage", COALESCE(g."sweepServable", false) AS "gateKeeps",
    ${tagLeg} AS "excludedTag", m."needsReview", m."minor", m."poi", m."acceptableMinor", m."blockedFor",
    m."userId"
  FROM (SELECT DISTINCT "imageId" FROM candidates) ids
  LEFT JOIN "Image" m ON m."id" = ids."imageId"
  LEFT JOIN "KnightsImageGate" g ON g."imageId" = ids."imageId"
)`;

  const kept = `j."hasImage" AND j."gateKeeps" AND NOT j."excludedTag"`;

  const legs: Array<[string, string]> = [
    ['no_image_row', `NOT j."hasImage"`],
    ['needs_review_minor_poi', `j."needsReview" IN ('minor', 'poi')`],
    ['csam_needs_review', `j."needsReview" = 'csam'`],
    ['csam_blocked_for', csamInBlockedForSql('j."blockedFor"')],
    ['csam_owner_on_report', `j."hasImage" AND ${heldUserSql('j."userId"')}`],
    ['csam_listed_image', `(j."imageId")::text IN (${csamReportListedImageIdsSql()})`],
    [
      'csam_shared_file',
      `EXISTS (SELECT 1 FROM "Image" m WHERE m."id" = j."imageId" AND ${sharedFileHeldImageSql(
        'm'
      )})`,
    ],
    ['person_flags', `j."minor" OR j."poi" OR j."acceptableMinor"`],
    // sweepServable drops every review state, not only the ruled ones: this is the n that costs.
    ['needs_review_other', `j."needsReview" NOT IN ('minor', 'poi', 'csam')`],
    ['excluded_tag', `j."excludedTag"`],
    ['gate_total', `j."hasImage" AND NOT j."gateKeeps"`],
  ];

  const legRows = legs
    .map(
      ([name, predicate]) =>
        `  SELECT '${name}' AS leg, count(*) AS images, min(j."imageId") AS control_id
  FROM judged j WHERE NOT (${kept}) AND COALESCE((${predicate}), false)`
    )
    .join('\n  UNION ALL\n');

  const header = `-- Generated by scripts/mod-v3/export-sql.ts. Read-only; run against a replica.
\\set ON_ERROR_STOP on
BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL jit = off;
`;

  const audit = `${header}
WITH ${judged}
${legRows}
  UNION ALL
  SELECT 'dropped', count(*), min(j."imageId") FROM judged j WHERE NOT (${kept})
  UNION ALL
  SELECT 'kept', count(*), min(j."imageId") FROM judged j WHERE ${kept}
  UNION ALL
  SELECT 'candidates', count(*), min(j."imageId") FROM judged j;
COMMIT;
`;

  const exportSql = `${header}
WITH ${judged}
SELECT c.*
FROM candidates c
JOIN judged j ON j."imageId" = c."imageId"
WHERE ${kept}
ORDER BY c."imageId";
COMMIT;
`;

  return { audit, exportSql };
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i === -1 ? undefined : process.argv[i + 1];
}

function readTagIds(path: string | undefined): number[] {
  if (!path) return [];
  const ids = readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (const id of ids) if (!/^[0-9]{1,10}$/.test(id)) throw new Error(`Not a tag id: ${id}`);
  return ids.map(Number);
}

if (process.argv[1]?.endsWith('export-sql.ts')) {
  const out = arg('--out');
  if (!out) throw new Error('--out <dir> is required');
  const candidatesFile = arg('--candidates');
  const { audit, exportSql } = buildSql({
    candidates: candidatesFile
      ? readFileSync(candidatesFile, 'utf8')
      : ratingCandidatesSql(Number(arg('--locked-limit') ?? 50000)),
    excludeTagIds: readTagIds(arg('--exclude-tag-ids-file')),
  });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, 'audit.sql'), audit);
  writeFileSync(join(out, 'export.sql'), exportSql);
  console.log(`wrote ${join(out, 'audit.sql')} and ${join(out, 'export.sql')}`);
}
