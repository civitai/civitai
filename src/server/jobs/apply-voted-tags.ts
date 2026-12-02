import { Prisma } from '@prisma/client';
import { partition, uniqBy } from 'lodash-es';
import { constants } from '~/server/common/constants';
import { dbWrite } from '~/server/db/client';
import { isScannerRatingRow } from './appeal-decision-records';
import { createJob, getJobDate } from './job';
import { withheldImageIds } from '~/server/services/moderator-withheld.service';
import {
  deleteTagsOnImageNew,
  insertTagsOnImageNew,
  upsertTagsOnImageNew,
} from '~/server/services/tagsOnImageNew.service';
import { notSongGenreTagVote } from '~/shared/constants/song-genres';

const UPVOTE_TAG_THRESHOLD = constants.tagVoting.upvoteThreshold;
const DOWNVOTE_TAG_THRESHOLD = 0;
export const applyVotedTags = createJob('apply-voted-tags', '*/2 * * * *', async () => {
  await applyUpvotes();
  await applyDownvotes();
});

async function applyUpvotes() {
  // Get the last sent time
  // --------------------------------------------
  const [lastApplied, setLastApplied] = await getJobDate('last-tags-applied');

  // Apply tags over the threshold
  // --------------------------------------------
  const toAdd = await dbWrite.$queryRaw<{ imageId: number; tagId: number }[]>`
    -- Apply voted tags
    WITH affected AS (
      SELECT DISTINCT vote."imageId", vote."tagId"
      FROM "TagsOnImageVote" vote
      LEFT JOIN "TagsOnImageDetails" applied ON applied."imageId" = vote."imageId" AND applied."tagId" = vote."tagId"
      WHERE
          vote.vote > 0
        AND vote."createdAt" > ${lastApplied}
        AND applied."tagId" IS NULL
        AND ${notSongGenreTagVote(
          Prisma.sql,
          Prisma.raw('vote."imageId"'),
          Prisma.raw('vote."tagId"')
        )}
    ), over_threshold AS (
      SELECT
        a."imageId",
        a."tagId"
      FROM affected a
      JOIN "TagsOnImageVote" votes ON votes."tagId" = a."tagId" AND votes."imageId" = a."imageId"
      GROUP BY a."imageId", a."tagId"
      HAVING SUM(votes.vote) >= ${UPVOTE_TAG_THRESHOLD}
    )
    SELECT "imageId", "tagId"
    FROM over_threshold;
  `;
  await insertTagsOnImageNew(
    toAdd.map(({ imageId, tagId }) => ({ imageId, tagId, source: 'User' }))
  );

  // Bring back disabled tag where voted by moderator
  // --------------------------------------------
  const toRestore = await dbWrite.$queryRaw<{ imageId: number; tagId: number }[]>`
    -- Enable upvoted moderation tags if voted by mod
    WITH affected AS (
      SELECT DISTINCT vote."imageId", vote."tagId"
      FROM "TagsOnImageVote" vote
      JOIN "TagsOnImageDetails" applied ON applied."imageId" = vote."imageId" AND applied."tagId" = vote."tagId"
      WHERE vote."createdAt" > ${lastApplied}
        AND applied."disabled"
        AND vote.vote > 5
    )
    SELECT "imageId", "tagId"
    FROM affected;
  `;

  await upsertTagsOnImageNew(
    toRestore.map(({ imageId, tagId }) => ({ imageId, tagId, disabled: false }))
  );

  // Get affected images to update search index, cache, and votes
  // --------------------------------------------
  const affectedImageTags = uniqBy(
    [...toAdd, ...toRestore],
    ({ imageId, tagId }) => `${imageId}-${tagId}`
  );

  // Update votes
  await dbWrite.$queryRaw`
    -- Update image tag votes
    WITH affected AS (
      SELECT
        (value ->> 'imageId')::int as "imageId",
        (value ->> 'tagId')::int as "tagId"
      FROM json_array_elements(${JSON.stringify(affectedImageTags)}::json)
    )
    UPDATE "TagsOnImageVote" SET "applied" = true
    WHERE ("imageId", "tagId") IN (SELECT "imageId", "tagId" FROM affected)
      AND vote > 0;
  `;

  // Update the last sent time
  // --------------------------------------------
  await setLastApplied();
}

async function applyDownvotes() {
  // Get the last sent time
  // --------------------------------------------
  const [lastApplied, setLastApplied] = await getJobDate('last-tags-disabled');

  // Delete tags under the threshold (not moderation)
  // --------------------------------------------
  // A rated tag of any type counts toward the image's level, so deleting one can lower it. The job
  // holds no grant: on an image withheld from a moderator without one the tag stays.
  const toDeleteAny = await downvotedTagsToDelete(lastApplied);
  const withheldDelete = await withheldImageIds(
    toDeleteAny.map(({ imageId }) => imageId),
    { csamReview: false }
  );
  const toDelete = toDeleteAny.filter(({ imageId }) => !withheldDelete.has(imageId));
  await deleteTagsOnImageNew(toDelete, undefined, { withheld: { csamReview: false } });

  // Disable tags under the threshold (moderation) where voted by moderator
  // --------------------------------------------
  const toDisable = await dbWrite.$queryRaw<{ imageId: number; tagId: number }[]>`
    -- Disable downvoted moderation tags if voted by mod
    WITH affected AS (
      SELECT DISTINCT vote."imageId", vote."tagId"
      FROM "TagsOnImageVote" vote
      JOIN "TagsOnImageDetails" applied ON applied."imageId" = vote."imageId" AND applied."tagId" = vote."tagId"
      WHERE
          vote.vote < 0
        AND vote."createdAt" > (${lastApplied} - INTERVAL '1 minute')
        AND applied."disabled" = FALSE
    ), under_threshold AS (
      SELECT
        a."imageId",
        a."tagId",
        SUM(votes.vote) "votes",
        SUM(IIF(votes.vote < -5, 1, 0)) "heavyVotes"
      FROM affected a
      JOIN "TagsOnImageVote" votes ON votes."tagId" = a."tagId" AND votes."imageId" = a."imageId"
      GROUP BY a."imageId", a."tagId"
      HAVING SUM(votes.vote) <= 0
    )
    SELECT ut."imageId", ut."tagId"
    FROM under_threshold ut
    JOIN "Tag" t ON t.id = ut."tagId"
    WHERE t.type = 'Moderation' AND ut."heavyVotes" > 0;
  `;

  // Add "Needs Review" to tags under the threshold (moderation)
  // --------------------------------------------
  const toReview = await dbWrite.$queryRaw<{ imageId: number; tagId: number }[]>`
    -- Send downvoted tags for review (moderation)
    WITH affected AS (
      SELECT DISTINCT vote."imageId", vote."tagId"
      FROM "TagsOnImageVote" vote
      JOIN "TagsOnImageDetails" applied ON applied."imageId" = vote."imageId" AND applied."tagId" = vote."tagId"
      WHERE
          vote.vote < 0
        AND vote."createdAt" > (${lastApplied} - INTERVAL '1 minute')
        AND applied."disabled" = FALSE
        AND applied."needsReview" = FALSE
    ), under_threshold AS (
      SELECT
        a."imageId",
        a."tagId"
      FROM affected a
      JOIN "TagsOnImageVote" votes ON votes."tagId" = a."tagId" AND votes."imageId" = a."imageId"
      GROUP BY a."imageId", a."tagId"
      HAVING SUM(votes.vote) <= ${UPVOTE_TAG_THRESHOLD}
    )
    SELECT "imageId", "tagId"
    FROM under_threshold ut
    JOIN "Tag" t ON t.id = ut."tagId"
    WHERE t.type = 'Moderation';
  `;

  // Disabling a moderation tag can lower the level too: on a withheld image it goes to review instead.
  const withheld = await withheldImageIds(
    toDisable.map(({ imageId }) => imageId),
    { csamReview: false }
  );
  const [heldDisable, disable] = partition(toDisable, ({ imageId }) => withheld.has(imageId));

  await upsertTagsOnImageNew(
    [
      ...disable.map(({ imageId, tagId }) => ({
        imageId,
        tagId,
        disabled: true,
        needsReview: false,
      })),
      ...uniqBy([...heldDisable, ...toReview], ({ imageId, tagId }) => `${imageId}-${tagId}`).map(
        ({ imageId, tagId }) => ({
          imageId,
          tagId,
          needsReview: true,
        })
      ),
    ],
    { withheld: { csamReview: false, then: 'review' } }
  );

  const affectedImageTags = uniqBy(
    [...toDelete, ...disable],
    ({ imageId, tagId }) => `${imageId}-${tagId}`
  );

  // Update votes
  await dbWrite.$executeRaw`
    WITH affected AS (
      SELECT
        (value ->> 'imageId')::int as "imageId",
        (value ->> 'tagId')::int as "tagId"
      FROM json_array_elements(${JSON.stringify(affectedImageTags)}::json)
    )
    UPDATE "TagsOnImageVote" SET "applied" = true
    WHERE ("imageId", "tagId") IN (SELECT "imageId", "tagId" FROM affected)
      AND vote > 0;
  `;

  // Update the last sent time
  // --------------------------------------------
  await setLastApplied();
}

/** The automated tags whose downvotes since `lastApplied` put them under the threshold. */
export function downvotedTagsToDelete(lastApplied: Date) {
  return dbWrite.$queryRaw<{ imageId: number; tagId: number }[]>`
    -- Delete downvoted tags (not moderation, never a scan rating: the appeal training copy reads it)
    WITH affected AS (
      SELECT DISTINCT vote."imageId", vote."tagId"
      FROM "TagsOnImageVote" vote
      JOIN "TagsOnImageDetails" applied ON applied."imageId" = vote."imageId" AND applied."tagId" = vote."tagId"
      WHERE
          vote.vote < 0
        AND vote."createdAt" > (${lastApplied} - INTERVAL '1 minute')
        AND applied."disabled" = FALSE
        AND applied."needsReview" = FALSE
        AND applied."automated" = TRUE
    ), under_threshold AS (
      SELECT
        a."imageId",
        a."tagId"
      FROM affected a
      JOIN "TagsOnImageVote" votes ON votes."tagId" = a."tagId" AND votes."imageId" = a."imageId"
      GROUP BY a."imageId", a."tagId"
      HAVING SUM(votes.vote) <= ${DOWNVOTE_TAG_THRESHOLD}
    )
    SELECT
        "tagId",
        "imageId"
      FROM under_threshold ut
      JOIN "Tag" t ON t.id = ut."tagId"
      WHERE t.type != 'Moderation'
        AND NOT EXISTS (
          SELECT 1 FROM "TagsOnImageNew" st
          WHERE st."imageId" = ut."imageId" AND st."tagId" = ut."tagId"
            AND ${isScannerRatingRow(Prisma.sql`st`)}
        );
  `;
}
