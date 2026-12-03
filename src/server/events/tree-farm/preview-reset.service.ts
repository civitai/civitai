import { Prisma } from '@prisma/client';
import { constants } from '~/server/common/constants';
import { dbWrite } from '~/server/db/client';
import { onPlacementsTakenDown } from '~/server/events/points/hooks';
import { logToAxiom } from '~/server/logging/client';
import { removeCollectionItems } from '~/server/services/collection.service';
import { getFeatureFlagsAsync } from '~/server/services/feature-flags.service';
import { unpublishPostAsModerator } from '~/server/services/post.service';
import { throwBadRequestError } from '~/server/utils/errorHandling';
import {
  TREE_FARM_2026_EVENT,
  TREE_FARM_2026_STARTS_AT,
} from '~/shared/constants/treefarm2026.constants';
import { getTreeFarmRungState } from './boards.service';
import { bustLineCache, getFreshTreesCollectionId, TREE_PUBLISH_LOCK } from './line.service';
import { ornamentOnImageSql } from './ornament-row';

const EVENT = TREE_FARM_2026_EVENT;
const START = TREE_FARM_2026_STARTS_AT;
const OFFICIAL = constants.system.officialUserId;
const REASON = 'Tree Farm preview reset before launch';

const MAX_PASSES = 3;

/**
 * What a reset before launch would touch, read from the primary: trees shipped during the preview
 * that are still public, and the ornaments on them and on trees still on the line (all of them, so
 * every preview hang gives the tester their launch day back alike). Kept: the ready buffer
 * (drafts, never public) and the leaderboard/goal (they only count from START). Shipped trees are
 * found by `shippedAt`, not status: a published tree the repair later marked failed is still public.
 */
async function readPreview(now: Date) {
  const shipped = await dbWrite.$queryRaw<
    { treeId: number; postId: number; imageId: number; published: boolean; stamped: boolean }[]
  >`
    SELECT t.id AS "treeId", t."postId", t."imageId", p."publishedAt" IS NOT NULL AS published,
      t."shipDoneAt" IS NOT NULL AS stamped
    FROM "EventTree" t JOIN "Post" p ON p.id = t."postId"
    WHERE t.event = ${EVENT} AND t."shippedAt" < ${START}
  `;
  const collectionId = await getFreshTreesCollectionId();
  const imageIds = shipped.map((t) => t.imageId);
  const collected =
    collectionId && imageIds.length
      ? await dbWrite.$queryRaw<{ imageId: number }[]>`
          SELECT "imageId" FROM "CollectionItem"
          WHERE "collectionId" = ${collectionId} AND "imageId" IN (${Prisma.join(imageIds)})
        `
      : [];
  const ornaments = await dbWrite.$queryRaw<{ placementId: number; treeId: number }[]>`
    SELECT p.id AS "placementId", t.id AS "treeId"
    FROM "EventTree" t JOIN "Placement" p ON ${ornamentOnImageSql(Prisma.raw('t."imageId"'))}
    WHERE t.event = ${EVENT} AND (t.status IN ('line', 'full') OR t."shippedAt" < ${START})
  `;
  const [full] = await dbWrite.$queryRaw<{ n: number }[]>`
    SELECT COUNT(*)::int AS n FROM "EventTree" WHERE event = ${EVENT} AND status = 'full'
  `;
  const rungs = await getTreeFarmRungState();
  return {
    collectionId,
    publishedPosts: shipped.filter((t) => t.published).map((t) => t.postId),
    collectedImages: collected.map((c) => c.imageId),
    ornaments: ornaments.map((o) => o.placementId),
    fullTrees: full?.n ?? 0,
    rungs,
    openedRungs: rungs
      .filter((r) => r.availableStart && r.availableStart <= now)
      .map((r) => r.rung),
    shippedTreeIds: shipped.map((t) => t.treeId),
    // Not done publishing: the line's repair would publish it, so it counts as left until stamped.
    unstampedTrees: shipped.filter((t) => !t.stamped).length,
  };
}

type Preview = Awaited<ReturnType<typeof readPreview>>;

const leftovers = (p: Preview) =>
  Object.entries({
    publishedPosts: p.publishedPosts.length,
    collectedImages: p.collectedImages.length,
    ornaments: p.ornaments.length,
    fullTrees: p.fullTrees,
    unstampedTrees: p.unstampedTrees,
  }).filter(([, n]) => n > 0);

/**
 * Takes ornaments off as the tree's owner, CivitaiOfficial: no "a moderator removed your sticker"
 * notice (that branch is moderator modes only) and no staff takedown in the tester's export. Not
 * `removeApprovedSticker`: its week-long owner lock (free rows included) refuses an ornament hung this
 * week. `removedBy = 'owner'` on
 * a pre-START ornament is also what lets `hungTodaySql` give the tester their day back.
 */
async function takeDownOrnaments(placementIds: number[]) {
  if (!placementIds.length) return;
  await dbWrite.$executeRaw`
    UPDATE "Placement"
    SET status = 'removed', "removedBy" = 'owner', "takenDownAt" = now(), "takenDownById" = ${OFFICIAL}
    WHERE id IN (${Prisma.join(placementIds)}) AND status = 'approved'
  `;
  void onPlacementsTakenDown(placementIds);
}

/**
 * Marks preview trees' ship done under the line's per-tree publish lock: a publish already running
 * finishes first (and is then unpublished), and one not yet started finds nothing to do. Without
 * it the line's repair could re-publish a tree after the reset unpublished it.
 */
async function stampShipDone(treeIds: number[]) {
  for (const treeId of treeIds)
    await dbWrite.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${TREE_PUBLISH_LOCK}::int, ${treeId}::int)`;
      await tx.$executeRaw`
        UPDATE "EventTree" SET "shipDoneAt" = COALESCE("shipDoneAt", now()) WHERE id = ${treeId}
      `;
    });
}

/** The writes: unpublish and uncollect are the app's services, so their search and count side effects run. */
export const resetSteps = {
  lineOn: async () => !!(await getFeatureFlagsAsync({})).treeFarm2026Line,
  unpublish: (postId: number, moderatorId: number) =>
    unpublishPostAsModerator({ id: postId, userId: moderatorId, reason: REASON }),
  uncollect: (collectionId: number, imageIds: number[]) =>
    removeCollectionItems({
      collectionId,
      itemIds: imageIds,
      userId: OFFICIAL,
      isModerator: true,
      type: 'Image',
    }),
  takeDown: takeDownOrnaments,
};

async function resetPass(p: Preview, moderatorId: number, steps: typeof resetSteps) {
  // Ornaments first, so a tree the line has not shipped yet can no longer fill and ship.
  await steps.takeDown(p.ornaments);
  // Every full tree is a preview tree here (now < START). One still carrying an ornament stays
  // full, so the read-back reports it.
  await dbWrite.$executeRaw`
    UPDATE "EventTree" t SET status = 'line', "fullAt" = NULL
    WHERE t.event = ${EVENT} AND t.status = 'full'
      AND NOT EXISTS (SELECT 1 FROM "Placement" p WHERE ${ornamentOnImageSql(
        Prisma.raw('t."imageId"')
      )})
  `;
  await stampShipDone(p.shippedTreeIds);
  for (const postId of p.publishedPosts) await steps.unpublish(postId, moderatorId);
  if (p.collectionId && p.collectedImages.length)
    await steps.uncollect(p.collectionId, p.collectedImages);
}

/**
 * Clears what the tester preview left before the event opens: unpublishes the trees it shipped (the
 * post keeps its unpublish stamps, so it can be republished) and takes them out of Fresh Trees, and
 * takes every ornament off the trees still on the line, so launch starts on empty trees and no
 * preview ornament can fill a tree that counts toward the first milestone. A dry run unless told
 * otherwise. Milestone targets (KeyValue) and any rung already opened are reported, never written.
 */
export async function resetTreeFarmPreview({
  moderatorId,
  dryRun = true,
  now = new Date(),
  steps = resetSteps,
}: {
  moderatorId: number;
  dryRun?: boolean;
  now?: Date;
  steps?: typeof resetSteps;
}) {
  if (now >= START)
    throw throwBadRequestError('The Tree Farm has opened: the preview reset is closed');
  // A ship or a hang racing the reset would leave a public tree or an ornament behind it.
  if (!dryRun && (await steps.lineOn()))
    throw throwBadRequestError('Turn the tree-farm-2026-line switch off before a real reset');

  const before = await readPreview(now);
  if (dryRun) return { dryRun, before, after: null };

  // Repeated until a read finds nothing, so a ship that was already running when the switch went
  // off is caught by the next pass rather than left public.
  let after = before;
  for (let pass = 0; pass < MAX_PASSES && leftovers(after).length; pass++) {
    await resetPass(after, moderatorId, steps);
    after = await readPreview(now);
  }
  await bustLineCache();

  const left = leftovers(after);
  logToAxiom({
    name: 'tree-farm-preview-reset',
    type: left.length ? 'error' : 'info',
    payload: {
      moderatorId,
      unpublished: before.publishedPosts.length,
      uncollected: before.collectedImages.length,
      ornaments: before.ornaments.length,
      openedRungs: after.openedRungs,
      left: Object.fromEntries(left),
    },
  });
  if (left.length)
    throw throwBadRequestError(
      `The preview reset left: ${left.map(([k, n]) => `${k} ${n}`).join(', ')}`
    );
  return { dryRun, before, after };
}
