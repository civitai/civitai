import { getWorkflow, submitWorkflow } from '@civitai/orchestration-client';
import type { ImageBlob, WorkflowStep } from '@civitai/orchestration-client';
import { Prisma } from '@prisma/client';
import { constants } from '~/server/common/constants';
import { dbRead, dbWrite } from '~/server/db/client';
import { logToAxiom, safeError } from '~/server/logging/client';
import { getLineSlots, getLoadInMs } from '~/server/events/tree-farm/tuning';
import { redis } from '~/server/redis/client';
import { claimOnce } from '~/server/redis/claim-once';
import { fetchThroughCache, refreshFetchThroughCache } from '~/server/utils/cache-helpers';
import { publishedPlacementImageWhere } from '~/server/selectors/placement-image.selector';
import { getFeatureFlagsAsync } from '~/server/services/feature-flags.service';
import { uploadImageFromUrl } from '~/server/services/image.service';
import { internalOrchestratorClient } from '~/server/services/orchestrator/client';
import { setPlacementSpace } from '~/server/services/placement-space.service';
import { addPostImage, afterPostPublish, createPost } from '~/server/services/post.service';
import type { SessionUser } from '~/types/session';
import {
  BUFFER_LOW_AT,
  TREE_CAPACITY,
  TREE_FARM_2026_ENDS_AT,
  TREE_FARM_2026_STARTS_AT,
  TREE_FARM_2026_EVENT,
} from '~/shared/constants/treefarm2026.constants';
import { areOrnamentNotesOn, countOrnaments, isTreeLineOn, shipsAt } from './tree-farm.service';
import { treeFarmLineTopic } from '~/shared/utils/tree-farm-live';
import { lineTopicId, sendLineChanged } from './live';
import { isTreeFarmPreview, openRungsIfReached, treesShippedSql } from './boards.service';
import { ornamentOnImageSql, utcDayStartSql } from './ornament-row';
import { getOrnamentScale } from './ornament-scale';
import { ACTIVE_TREE_RECIPE, recipeLabel } from './recipes';
import { countShippedTree } from './trees-per-hour';
import { refundPrivatePlants } from './private-tree.service';
import { moveOwnerStatements } from '~/server/services/content-owner';
import type { SkyBand } from '~/shared/utils/north-pole-time';
import {
  bandsNearest,
  NORTH_POLE_TIME_ZONE,
  northPoleClock,
  skyBandAt,
} from '~/shared/utils/north-pole-time';

/**
 * How far ahead a tree is generated for: generation plus the scan takes minutes and the buffer
 * turns over in minutes, so a tree is drawn for the band it will most likely be staged in.
 */
const GENERATE_AHEAD_MS = 5 * 60 * 1000;

const EVENT = TREE_FARM_2026_EVENT;
const OFFICIAL = constants.system.officialUserId;
const FRESH_TREES_NAME = 'Fresh Trees';

/** Generation limits. Constants until a budget is set (each tree is one real orchestrator job). */
export const TREE_BUFFER_TARGET = 15;
const MAX_SUBMIT_PER_RUN = 5;
const BREAKER_FAILURES = 5;
const BREAKER_PAUSE_S = 30 * 60;
/** Scan-gate failures in an hour that alert. Alert only: a gated image is a rating, not an outage. */
const GATE_ALERT_FAILURES = 15;
const ALERT_EVERY_S = 15 * 60;
const HOUR_MS = 60 * 60 * 1000;
const STUCK_AFTER_MS = HOUR_MS;
const TERMINAL_WORKFLOW = new Set(['succeeded', 'failed', 'expired', 'canceled']);
/** Advisory-lock class for one tree's publish, so the job's repair and a ship cannot both add it. */
const TREE_PUBLISH_LOCK = 0x74ee0011;

/** Takes one tree's publish lock for the rest of `tx`: the line's publish and the preview reset. */
export const lockTreePublish = (
  tx: Pick<Prisma.TransactionClient, '$executeRaw'>,
  treeId: number
) => tx.$executeRaw`SELECT pg_advisory_xact_lock(${TREE_PUBLISH_LOCK}::int, ${treeId}::int)`;

const keys = {
  breaker: `${EVENT}:line:breaker`,
  breakerFailures: `${EVENT}:line:breaker-failures`,
  gateFailures: `${EVENT}:line:gate-failures`,
  heartbeat: `${EVENT}:line:heartbeat`,
  alert: (type: string) => `${EVENT}:line:alert:${type}`,
  freshTrees: `${EVENT}:line:fresh-trees`,
  shipOnRead: `${EVENT}:line:ship-on-read`,
} as const;

type AlertType =
  | 'bufferLow'
  | 'breaker'
  | 'breakerWindowError'
  | 'generationFailed'
  | 'gateFailures';

/** One stable Axiom event per alert type, at most once per ALERT_EVERY_S. */
async function alert(type: AlertType, details: Record<string, unknown>) {
  // Redis down: alert anyway, a duplicate beats a silent outage.
  const fresh = await claimOnce(keys.alert(type) as never, ALERT_EVERY_S).catch(() => true);
  if (!fresh) return;
  logToAxiom({
    name: 'treefarm.alert',
    type: 'error',
    message: `tree farm ${type}`,
    payload: { alertType: type, event: EVENT, ...details },
  });
}

/** The machinery switch, read the slow-but-sure way for a job (Flipt initialised first). */
async function lineOn() {
  return !!(await getFeatureFlagsAsync({})).treeFarm2026Line;
}

/**
 * Whether an image may be on the line or ship: scanned, PG, and every clause of the placement image
 * rule except its published-post arm (a tree is a draft until it ships).
 */
export async function treeImagePasses(imageId: number) {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { post: _post, ...gate } = publishedPlacementImageWhere();
  // primary: decides whether a tree goes on the line or ships; a just-applied moderation flag must refuse.
  const image = await dbWrite.image.findFirst({
    where: { id: imageId, nsfwLevel: 1, ...gate },
    select: { id: true },
  });
  return !!image;
}

/** treeImagePasses over many images in one read: the ids among `imageIds` that pass. */
export async function treeImagesPassing(imageIds: number[]) {
  if (!imageIds.length) return new Set<number>();
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { post: _post, ...gate } = publishedPlacementImageWhere();
  // primary: as treeImagePasses.
  const images = await dbWrite.image.findMany({
    where: { id: { in: imageIds }, nsfwLevel: 1, ...gate },
    select: { id: true },
  });
  return new Set(images.map((i) => i.id));
}

/**
 * CivitaiOfficial as the post services expect a signed-in author. No helper builds a session for a
 * system account; the post services read `id` (and `isModerator`) from it.
 */
const officialUser = {
  id: OFFICIAL,
  username: 'CivitaiOfficial',
  isModerator: false,
} as SessionUser;

async function submitTrees(now: Date) {
  if (await redis.get(keys.breaker as never)) return { submitted: 0, paused: true };

  const band = skyBandAt(new Date(now.getTime() + GENERATE_AHEAD_MS));
  // Only trees for the band being generated fill the buffer. Ready trees of other bands stay as
  // fallbacks and are staged first when their band comes round again, so nothing is wasted.
  const [counts] = await dbWrite.$queryRaw<{ ready: number; generating: number }[]>`
    SELECT
      COUNT(*) FILTER (WHERE status = 'ready' AND band = ${band})::int AS ready,
      COUNT(*) FILTER (WHERE status = 'generating')::int AS generating
    FROM "EventTree" WHERE event = ${EVENT}
  `;
  const { ready = 0, generating = 0 } = counts ?? {};
  if (ready < BUFFER_LOW_AT) await alert('bufferLow', { ready, generating, band });

  const wanted = Math.min(TREE_BUFFER_TARGET - ready - generating, MAX_SUBMIT_PER_RUN);
  let submitted = 0;
  for (let i = 0; i < wanted; i++) {
    const step = ACTIVE_TREE_RECIPE.buildStep(Math.random, band);
    const { data, error } = await submitWorkflow({
      client: internalOrchestratorClient,
      body: { tags: ['tree-farm', EVENT], steps: [step] },
    });
    if (!data?.id) {
      await alert('generationFailed', {
        error: String((error as { detail?: unknown } | undefined)?.detail ?? error),
      });
      break;
    }
    await dbWrite.$executeRaw`
      INSERT INTO "EventTree" (event, status, recipe, band, "workflowId", "createdAt")
      VALUES (${EVENT}, 'generating', ${recipeLabel(ACTIVE_TREE_RECIPE)}, ${band}, ${
      data.id
    }, ${now})
    `;
    submitted++;
  }
  return { submitted, paused: false };
}

/**
 * Why collect failed a draft whose image did not pass. A scan that never finished, errored or found
 * no file is an infrastructure failure, not a rating: no `gate` prefix, so it counts toward the
 * breaker and an outage still pauses.
 */
export function collectFailReason(image: { ingestion: string; nsfwLevel: number } | undefined) {
  if (!image) return 'no image';
  if (image.ingestion === 'Pending') return 'scan stale';
  if (image.ingestion === 'Error') return 'scan error';
  if (image.ingestion === 'NotFound') return 'scan not found';
  return `gate: ${image.ingestion}/${image.nsfwLevel}`;
}

/**
 * Failures in the last hour, counted by when each tree failed: a stale scan, stuck workflow or gate
 * on the line fails a tree that is usually over an hour old. A Redis error counts 0 and alerts.
 */
async function failuresLastHour(window: 'breakerFailures' | 'gateFailures', id: number) {
  const key = keys[window] as never;
  const now = Date.now();
  try {
    await redis.zAdd(key, { score: now, value: String(id) });
    await redis.zRemRangeByScore(key, '-inf', now - HOUR_MS);
    await redis.expire(key, HOUR_MS / 1000);
    return Number(await redis.zCard(key));
  } catch (error) {
    await alert('breakerWindowError', { error: String(error) });
    return 0;
  }
}

/**
 * Fails a tree. Every failure but a `gate…` one (the scan rated the image above PG) counts toward
 * the breaker; a rating is not an outage, so gate failures only alert, at GATE_ALERT_FAILURES.
 */
export async function failTree(id: number, reason: string) {
  const failed = await dbWrite.$executeRaw`
    UPDATE "EventTree" SET status = 'failed', slot = NULL, "failReason" = ${reason}
    WHERE id = ${id}
      AND status IN ('generating', 'ready', 'line', 'full', 'private_open', 'private_full')
  `;
  if (!failed) return;
  if (!reason.startsWith('gate')) {
    const n = await failuresLastHour('breakerFailures', id);
    if (n >= BREAKER_FAILURES) {
      await redis.set(keys.breaker as never, '1', { EX: BREAKER_PAUSE_S });
      await alert('breaker', { failedLastHour: n, lastReason: reason });
    }
    return;
  }
  await countGateFailure(id, reason);
}

/** Every gate failure feeds the gateFailures alert: failTree's, and failAtGate's once its transaction commits. */
async function countGateFailure(id: number, reason: string) {
  const gate = await failuresLastHour('gateFailures', id);
  if (gate >= GATE_ALERT_FAILURES)
    await alert('gateFailures', { gateFailedLastHour: gate, lastReason: reason });
}

/** Turns finished workflows into draft posts, and scanned drafts into ready trees. */
async function collectTrees() {
  const pending = await dbWrite.$queryRaw<
    { id: number; workflowId: string | null; imageId: number | null; createdAt: Date }[]
  >`
    SELECT id, "workflowId", "imageId", "createdAt" FROM "EventTree"
    WHERE event = ${EVENT} AND status = 'generating'
    ORDER BY id LIMIT 20
  `;

  for (const tree of pending) {
    try {
      if (tree.imageId) {
        // Posted; waiting on the scan.
        if (await treeImagePasses(tree.imageId)) {
          await dbWrite.$executeRaw`
            UPDATE "EventTree" SET status = 'ready', "readyAt" = now()
            WHERE id = ${tree.id} AND status = 'generating'
          `;
        } else {
          const [image] = await dbWrite.$queryRaw<{ ingestion: string; nsfwLevel: number }[]>`
            SELECT ingestion::text, "nsfwLevel" FROM "Image" WHERE id = ${tree.imageId}
          `;
          const scanned = image && image.ingestion !== 'Pending';
          const stale = Date.now() - tree.createdAt.getTime() > STUCK_AFTER_MS;
          if (!image || scanned || stale) await failTree(tree.id, collectFailReason(image));
        }
        continue;
      }

      if (!tree.workflowId) {
        await failTree(tree.id, 'no workflow');
        continue;
      }
      const { data: workflow } = await getWorkflow({
        client: internalOrchestratorClient,
        path: { workflowId: tree.workflowId },
      });
      const status = workflow?.status;
      if (!workflow || !TERMINAL_WORKFLOW.has(status ?? '')) {
        // Still queued or running (any non-terminal status, `unassigned` included). One that never
        // finishes would hold a buffer place forever, so it is dropped after an hour.
        if (Date.now() - tree.createdAt.getTime() > STUCK_AFTER_MS)
          await failTree(tree.id, `workflow stuck: ${status ?? 'unreadable'}`);
        continue;
      }
      const step = workflow.steps?.[0] as
        | (WorkflowStep & { output?: { images?: ImageBlob[] } })
        | undefined;
      const blob = step?.output?.images?.find((x) => x?.available && x.url);
      if (status !== 'succeeded' || !blob?.url) {
        await failTree(tree.id, `workflow ${status ?? 'missing'}`);
        continue;
      }

      const uploaded = await uploadImageFromUrl({ imageUrl: blob.url });
      const post = await createPost({ userId: OFFICIAL, title: 'Fresh from the Tree Farm' });
      // A tree takes ornaments by its own rule only: should anything bypass that branch, the
      // normal sticker paths find this post closed.
      await setPlacementSpace({
        surface: 'sticker',
        entityType: 'post',
        entityId: post.id,
        userId: OFFICIAL,
        mode: 'off',
      });
      const image = await addPostImage({
        type: uploaded.type,
        postId: post.id,
        index: 0,
        // uploadImageFromUrl reports 512×512 for any image; the step knows the real size.
        width: blob.width ?? ACTIVE_TREE_RECIPE.width,
        height: blob.height ?? ACTIVE_TREE_RECIPE.height,
        metadata: {
          ...uploaded.metadata,
          width: blob.width ?? ACTIVE_TREE_RECIPE.width,
          height: blob.height ?? ACTIVE_TREE_RECIPE.height,
        },
        url: uploaded.url as string,
        user: officialUser,
        serverMintedUrl: true,
      } as Parameters<typeof addPostImage>[0]);
      await dbWrite.$executeRaw`
        UPDATE "EventTree" SET "postId" = ${post.id}, "imageId" = ${image.id}
        WHERE id = ${tree.id} AND status = 'generating'
      `;
    } catch (error) {
      logToAxiom({
        name: 'treefarm.collect',
        type: 'error',
        message: (error as Error).message,
        payload: { treeId: tree.id },
      });
      await failTree(tree.id, `collect: ${(error as Error).message}`.slice(0, 500));
    }
  }
}

const findFreshTrees = (db: typeof dbRead) =>
  db.collection.findFirst({
    where: { userId: OFFICIAL, name: FRESH_TREES_NAME },
    select: { id: true },
  });

/**
 * The Fresh Trees collection id for readers, or null before the first tree ships. Never creates
 * it and never writes the cache: the ship path trusts that key as read from the primary.
 */
export async function getFreshTreesCollectionId() {
  const cached = await redis.get(keys.freshTrees as never).catch(() => null);
  if (cached) return Number(cached);
  return (await findFreshTrees(dbRead))?.id ?? null;
}

/** Tree N (treeNumberSql) of each shipped tree among `imageIds`, keyed by image id. */
export async function getShippedTreeNumbers(imageIds: number[]) {
  if (!imageIds.length) return {};
  const rows = await dbRead.$queryRaw<{ imageId: number; number: number }[]>`
    SELECT t."imageId", ${treeNumberSql()} AS number FROM "EventTree" t
    WHERE t.event = ${EVENT} AND t.status = 'shipped' AND t."imageId" = ANY(${imageIds}::int[])
  `;
  return Object.fromEntries(rows.map((row) => [row.imageId, row.number])) as Record<number, number>;
}

/** The CivitaiOfficial "Fresh Trees" collection, created on first use. */
async function freshTreesCollectionId() {
  const cached = await redis.get(keys.freshTrees as never).catch(() => null);
  if (cached) return Number(cached);
  // primary: create-if-missing; a replica miss right after the create would make a second collection.
  const existing = await findFreshTrees(dbWrite);
  const id =
    existing?.id ??
    (
      await dbWrite.collection.create({
        data: {
          userId: OFFICIAL,
          name: FRESH_TREES_NAME,
          description: 'Trees the community decorated on the Holiday Tree Farm.',
          read: 'Public',
          write: 'Private',
          type: 'Image',
        },
        select: { id: true },
      })
    ).id;
  await redis.set(keys.freshTrees as never, String(id), { EX: 24 * 60 * 60 }).catch(() => null);
  return id;
}

/**
 * Ships one full tree whose load-in is over. The status moves to `shipped` under the row lock first
 * (re-counting, so a takedown during load-in sends it back to the line), and the publish side
 * effects run after, so a job and a poll can never both publish. A shipped tree whose post is still
 * a draft is repaired by `repairShipped`.
 */
async function shipTree(
  treeId: number,
  { endOfEvent = false, loadInMs }: { endOfEvent?: boolean; loadInMs: number }
) {
  const shipped = await dbWrite.$transaction(async (tx) => {
    const [tree] = await tx.$queryRaw<
      {
        id: number;
        status: string;
        imageId: number | null;
        postId: number | null;
        fullAt: Date | null;
        sponsorId: number | null;
      }[]
    >`
      SELECT id, status, "imageId", "postId", "fullAt", "sponsorId" FROM "EventTree"
      WHERE id = ${treeId}
      FOR UPDATE SKIP LOCKED
    `;
    if (!tree?.imageId) return null;
    const isPrivate = tree.status === 'private_full';
    if (tree.status !== 'full' && !isPrivate && !(endOfEvent && tree.status === 'line'))
      return null;
    if (!endOfEvent && (!tree.fullAt || tree.fullAt.getTime() + loadInMs > Date.now())) return null;

    const ornaments = await countOrnaments(tx, tree.imageId);
    if (!endOfEvent && ornaments < TREE_CAPACITY) {
      await tx.$executeRaw`
        UPDATE "EventTree" SET status = ${isPrivate ? 'private_open' : 'line'}, "fullAt" = NULL
        WHERE id = ${tree.id}
      `;
      return null;
    }
    if (ornaments < 1) return null;

    await tx.$executeRaw`
      UPDATE "EventTree" SET status = 'shipped', slot = NULL, "shippedAt" = now() WHERE id = ${tree.id}
    `;
    // A private tree is its sponsor's from the ship on: the post and image move with the status.
    if (isPrivate && tree.sponsorId && tree.postId)
      await Promise.all(
        moveOwnerStatements(tx, {
          postIds: [tree.postId],
          imageIds: [tree.imageId],
          userId: tree.sponsorId,
        })
      );
    return tree;
  });
  if (!shipped?.imageId) return false;

  if (!(await treeImagePasses(shipped.imageId))) {
    // Pulled between the claim and the publish: never publish it.
    const { id, imageId, postId, sponsorId, status } = shipped;
    const owner = status === 'private_full' && sponsorId ? sponsorId : OFFICIAL;
    await dbWrite.$transaction((tx) =>
      failAtGate(tx, { id, imageId, postId, owner }, 'gate at ship')
    );
    await countGateFailure(id, 'gate at ship');
    return false;
  }
  await countShippedTree();
  // Shipped either way: a side effect that fails is finished by repairShipped on a later run.
  const published = await publishTree(shipped.id).catch((error) => {
    logToAxiom({
      name: 'treefarm.publish',
      type: 'error',
      message: (error as Error).message,
      payload: { treeId: shipped.id },
    });
    return false;
  });
  return { published };
}

/**
 * A shipped tree the gate refused: failed, never published. A private tree's post and image moved to
 * its sponsor at the ship; they go back to CivitaiOfficial, so no sponsor owns a blocked draft.
 */
async function failAtGate(
  tx: Prisma.TransactionClient,
  tree: { id: number; imageId: number; postId: number | null; owner: number },
  reason: string
) {
  await tx.$executeRaw`
    UPDATE "EventTree" SET status = 'failed', "failReason" = ${reason} WHERE id = ${tree.id}
  `;
  if (tree.owner !== OFFICIAL && tree.postId)
    await Promise.all(
      moveOwnerStatements(tx, {
        postIds: [tree.postId],
        imageIds: [tree.imageId],
        userId: OFFICIAL,
      })
    );
}

/**
 * A shipped tree stamped done without its post published or collected, never retried: left
 * unstamped, ten such trees would fill every repair batch.
 */
async function settleUnpublished(
  tx: Prisma.TransactionClient,
  treeId: number,
  postId: number,
  reason: string
) {
  await tx.$executeRaw`UPDATE "EventTree" SET "shipDoneAt" = now() WHERE id = ${treeId}`;
  return { settled: reason, postId };
}

/**
 * The side effects of a ship, each idempotent, under a per-tree lock so the job's repair and a ship
 * on read never run them at once. Order: published, then into Fresh Trees, then `afterPostPublish`,
 * then `shipDoneAt`. Repair keys off that stamp alone, never off the collection's contents, so a
 * moderator taking a tree out of Fresh Trees is not undone; and a failed `afterPostPublish` (search
 * index, counts) is retried until it succeeds.
 */
export async function publishTree(treeId: number) {
  // Resolved before the transaction: it may read Redis and create the collection on another
  // connection, which must not happen while this one holds the lock.
  const collectionId = await freshTreesCollectionId();
  const published = await dbWrite
    .$transaction(
      async (tx) => {
        await lockTreePublish(tx, treeId);
        const [tree] = await tx.$queryRaw<
          { postId: number; imageId: number; userId: number | null; deleteHeld: boolean | null }[]
        >`
        SELECT t."postId", t."imageId", p."userId",
          p.metadata ->> 'unpublishedReason' = 'pending-delete' AS "deleteHeld"
        FROM "EventTree" t
        LEFT JOIN "Post" p ON p.id = t."postId"
        WHERE t.id = ${treeId} AND t.status = 'shipped' AND t."shipDoneAt" IS NULL
      `;
        if (!tree) return null;
        // Its post was deleted after the ship: nothing left to publish. Before the image gate: a
        // sponsor deleting their post deletes its image, and failing the gate would refund their plant.
        if (tree.userId === null) return settleUnpublished(tx, treeId, tree.postId, 'post gone');
        // Re-checked here, not only at ship: a repair minutes later must not publish an image a
        // moderator blocked in between.
        if (!(await treeImagePasses(tree.imageId))) {
          await failAtGate(tx, { id: treeId, ...tree, owner: tree.userId }, 'gate at publish');
          return { gated: true as const };
        }
        // A delete's stamp outlives its queue row when the release keeps the post hidden
        // (liftKeptHides); the publish guard no longer stops it then, so this does.
        if (tree.deleteHeld) throw new Error(`Tree post ${tree.postId} is held for a delete`);
        const [written] = await tx.$queryRaw<
          { publishedAt: Date | null; takenDown: boolean; deleteQueued: boolean }[]
        >`
        UPDATE "Post" p SET "publishedAt" = now() WHERE id = ${tree.postId} AND "publishedAt" IS NULL
        RETURNING "publishedAt", metadata ? 'takedown' AS "takenDown", EXISTS (
          SELECT 1 FROM "JobQueue" j
          WHERE j."entityType" = 'Post' AND j."entityId" = p.id AND j.type = 'PendingDelete'
        ) AS "deleteQueued"
      `;
        // A guard kept the post down, and with it the Fresh Trees item. A takedown or a queued delete
        // is left unstamped for shippedToRepair to skip while it lasts. Any other guard settles, so it
        // cannot fill the repair batch.
        if (written && !written.publishedAt) {
          if (written.takenDown) throw new Error(`Tree post ${tree.postId} is taken down`);
          if (written.deleteQueued) throw new Error(`Tree post ${tree.postId} has a queued delete`);
          return settleUnpublished(tx, treeId, tree.postId, 'kept down');
        }
        await tx.$executeRaw`
        INSERT INTO "CollectionItem" ("collectionId", "imageId", "addedById", status)
        SELECT ${collectionId}, ${tree.imageId}, ${OFFICIAL}, 'ACCEPTED'::"CollectionItemStatus"
        WHERE NOT EXISTS (
          SELECT 1 FROM "CollectionItem"
          WHERE "collectionId" = ${collectionId} AND "imageId" = ${tree.imageId}
        )
      `;
        return { postId: tree.postId, userId: tree.userId };
      },
      { timeout: 30_000 }
    )
    .catch(async (error) => {
      // A stale cached collection id fails the insert's foreign key; drop it so the next try looks again.
      await redis.del(keys.freshTrees as never).catch(() => null);
      throw error;
    });
  if (!published) return false;
  if ('gated' in published) {
    await countGateFailure(treeId, 'gate at publish');
    return false;
  }
  if ('settled' in published) {
    logToAxiom({
      name: 'treefarm.settled-unpublished',
      type: 'warning',
      message: `Tree settled without publishing: ${published.settled}`,
      payload: { treeId, postId: published.postId },
    });
    return false;
  }
  // Safe to repeat: the search queue and the count refreshes it runs are idempotent. As the post's
  // owner: OFFICIAL, or the sponsor of a private tree.
  await afterPostPublish(published);
  await dbWrite.$executeRaw`UPDATE "EventTree" SET "shipDoneAt" = now() WHERE id = ${treeId}`;
  return true;
}

/**
 * Shipped trees whose ship side effects have not all finished, oldest first. A tree whose post a
 * moderator took down, or a delete keeps hidden, is left out rather than settled: lifting the hide
 * lets the next repair publish it, and a carried-out delete settles it as its post gone.
 */
export const shippedToRepair = () => dbWrite.$queryRaw<{ id: number }[]>`
  SELECT t.id FROM "EventTree" t
  LEFT JOIN "Post" p ON p.id = t."postId"
  WHERE t.event = ${EVENT} AND t.status = 'shipped' AND t."shipDoneAt" IS NULL
    AND t."shippedAt" < now() - interval '2 minutes'
    AND NOT (COALESCE(p.metadata, '{}'::jsonb) ? 'takedown')
    AND COALESCE(p.metadata ->> 'unpublishedReason', '') <> 'pending-delete'
    AND NOT EXISTS (
      SELECT 1 FROM "JobQueue" j
      WHERE j."entityType" = 'Post' AND j."entityId" = t."postId" AND j.type = 'PendingDelete'
    )
  ORDER BY t."shippedAt" LIMIT 10
`;

export async function repairShipped() {
  const broken = await shippedToRepair();
  for (const { id } of broken)
    await publishTree(id).catch((error) =>
      logToAxiom({
        name: 'treefarm.repair',
        type: 'error',
        message: (error as Error).message,
        payload: { treeId: id },
      })
    );
}

/**
 * A line or private tree whose image no longer passes (a report, a rescan) fails: off the line, and
 * a private one is refunded by refundPrivatePlants.
 */
async function unstageBadTrees() {
  const live = await dbWrite.$queryRaw<{ id: number; imageId: number }[]>`
    SELECT id, "imageId" FROM "EventTree"
    WHERE event = ${EVENT} AND status IN ('line', 'full', 'private_open', 'private_full')
  `;
  for (const tree of live)
    if (!(await treeImagePasses(tree.imageId))) await failTree(tree.id, 'gate on the line');
}

/**
 * Fills empty slots from the buffer: a tree for the current North Pole band first, else the nearest
 * band, so a dry band never leaves a slot empty while any ready tree exists. Oldest first within a band.
 */
async function stageTrees(now = new Date()) {
  const order: SkyBand[] = bandsNearest(skyBandAt(now));
  let staged = 0;
  const slots = await getLineSlots();
  for (let slot = 0; slot < slots; slot++) {
    const moved = await dbWrite.$executeRaw`
      UPDATE "EventTree" SET status = 'line', slot = ${slot}, "stagedAt" = now()
      WHERE id = (
        SELECT id FROM "EventTree"
        WHERE event = ${EVENT} AND status = 'ready'
        ORDER BY COALESCE(array_position(${order}::text[], band), 99), "readyAt", id
        LIMIT 1
        FOR UPDATE SKIP LOCKED
      )
      AND NOT EXISTS (
        SELECT 1 FROM "EventTree"
        WHERE event = ${EVENT} AND slot = ${slot} AND status IN ('line', 'full')
      )
    `.catch((error) => {
      // A concurrent stage took the slot first; the partial unique index refused this one.
      if (String(error?.message).includes('EventTree_event_slot_live_key')) return 0;
      // Line size set past the CHECK's ceiling before the widening migration was applied.
      if (String(error?.message).includes('EventTree_slot_check')) {
        logToAxiom({
          type: 'warning',
          name: 'treefarm.slot-over-ceiling',
          payload: { slot, slots },
        });
        return -1;
      }
      throw error;
    });
    if (moved < 0) break;
    staged += moved;
  }
  return staged;
}

/** Ship what is due and refill the slots. Safe to run from any number of callers at once. */
export async function shipDueTrees({ endOfEvent = false } = {}) {
  const loadInMs = await getLoadInMs();
  const due = endOfEvent
    ? await dbWrite.$queryRaw<{ id: number }[]>`
        SELECT id FROM "EventTree" WHERE event = ${EVENT}
          AND status IN ('line', 'full', 'private_full')
      `
    : await dbWrite.$queryRaw<{ id: number }[]>`
        SELECT id FROM "EventTree"
        WHERE event = ${EVENT} AND status IN ('full', 'private_full')
          AND "fullAt" <= now() - make_interval(secs => ${Prisma.raw(String(loadInMs / 1000))})
      `;
  let shipped = 0;
  const ids: number[] = [];
  for (const { id } of due) {
    const result = await shipTree(id, { endOfEvent, loadInMs });
    if (!result) continue;
    shipped++;
    if (result.published) ids.push(id);
  }
  const staged = endOfEvent ? 0 : await stageTrees();
  // The trees now in the shipped list, which viewers add without re-reading it; null when a publish
  // did not finish (blocked, or failed partway), so they re-read it.
  const published = ids.length === shipped ? ids : null;
  return { shipped, staged, published };
}

/** The `tree-farm-line` job's body. */
export async function runTreeFarmLine(now = new Date()) {
  // Before the switch check throws or returns, so refunds still run with the line off; never throws.
  const switchRead = lineOn();
  const on = await switchRead.catch(() => undefined);
  const { refunded } = await refundPrivatePlants(now, { lineOn: on !== false }).catch((error) => {
    logToAxiom({
      name: 'treefarm.private-refund',
      type: 'error',
      message: (error as Error).message,
    });
    return { refunded: 0 };
  });
  if (on === undefined) await switchRead;
  if (!on) return { skipped: 'switch off', refunded };

  if (now >= TREE_FARM_2026_ENDS_AT) {
    const result = await shipDueTrees({ endOfEvent: true });
    await repairShipped();
    return { ended: true, ...result };
  }

  await unstageBadTrees();
  const { published, ...ship } = await shipDueTrees();
  if (ship.shipped || ship.staged) await refreshLineCache({ shipped: published });
  await repairShipped();
  await collectTrees();
  const generation = await submitTrees(now);

  const [state] = await dbWrite.$queryRaw<Record<string, number>[]>`
    SELECT
      COUNT(*) FILTER (WHERE status IN ('line', 'full'))::int AS line,
      COUNT(*) FILTER (WHERE status = 'ready')::int AS ready,
      COUNT(*) FILTER (WHERE status = 'generating')::int AS generating,
      COUNT(*) FILTER (WHERE "createdAt" >= ${utcDayStartSql})::int AS today,
      COUNT(*) FILTER (WHERE status = 'failed' AND "createdAt" > now() - interval '1 hour')::int AS "failedLastHour"
    FROM "EventTree" WHERE event = ${EVENT}
  `;
  const heartbeat = { at: now.toISOString(), ...state, breaker: generation.paused };
  await redis
    .set(keys.heartbeat as never, JSON.stringify(heartbeat), { EX: 60 * 60 })
    .catch(() => null);
  return { ...heartbeat, ...ship, submitted: generation.submitted };
}

/** The last job run's state, for the moderator health read. */
export async function getLineHealth() {
  const raw = await redis.get(keys.heartbeat as never).catch(() => null);
  return raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
}

const LINE_CACHE_KEY = `${EVENT}:line:view` as const;
const LINE_CACHE_OPTIONS = { ttl: 5 };

type LineTreeRow = {
  treeId: number;
  slot: number;
  imageId: number;
  postId: number;
  status: 'line' | 'full';
  fullAt: Date | null;
  number: number;
  url: string;
  width: number | null;
  height: number | null;
  nsfwLevel: number;
  type: string;
  ornaments: number;
};

/**
 * Tree N for the line tree aliased `t`: its place among every tree ever staged, so a replacement
 * continues the count. Stable by the event lead's call: a tree that fails after it was shown (pulled,
 * gate at ship or publish) keeps its number and leaves a gap; a tree never staged takes none. From the
 * start a preview tree counts only if it was still on the line then, so launch day reads Tree 1 to 3
 * however many the preview shipped or pulled. Shortcut: a pull stores no time, so a launch tree pulled
 * before it ships also leaves the count and the trees after it shift down one (accepted by the event
 * lead over a failedAt migration this close to launch).
 */
export const treeNumberSql = (now = new Date()) => Prisma.sql`(
  SELECT COUNT(*)::int FROM "EventTree" s
  WHERE s.event = t.event
    ${
      now >= TREE_FARM_2026_STARTS_AT
        ? Prisma.sql`AND (s."stagedAt" >= ${TREE_FARM_2026_STARTS_AT}
            OR s.status IN ('line', 'full') OR s."shippedAt" >= ${TREE_FARM_2026_STARTS_AT})`
        : Prisma.empty
    }
    AND (s."stagedAt", s.id) <= (t."stagedAt", t.id)
)`;

/**
 * The line, viewer-free so it can be shared: the browsing-level mask and the moderator health are
 * applied per viewer by the router after this read.
 */
async function readLine() {
  const trees = await dbWrite.$queryRaw<LineTreeRow[]>`
    SELECT t.id AS "treeId", t.slot, t."imageId", t."postId", t.status, t."fullAt",
      ${treeNumberSql()} AS number,
      i.url, i.width, i.height, i."nsfwLevel", i.type::text AS type,
      (SELECT COUNT(*)::int FROM "Placement" p
       WHERE ${ornamentOnImageSql(Prisma.raw('t."imageId"'))}) AS ornaments
    FROM "EventTree" t JOIN "Image" i ON i.id = t."imageId"
    WHERE t.event = ${EVENT} AND t.status IN ('line', 'full')
    ORDER BY t.slot
  `;
  const treesShipped = await readTreesShipped();
  // A tree pulled for moderation since the job last ran is left off rather than shown.
  const passing = await Promise.all(trees.map((t) => treeImagePasses(t.imageId)));
  return { trees: trees.filter((_, i) => passing[i]), treesShipped };
}

/** The goal's count, live: the page shows the larger of this and the job's. */
async function readTreesShipped() {
  const [shipped] = await dbWrite.$queryRaw<{ shipped: number }[]>(
    treesShippedSql(isTreeFarmPreview(new Date()))
  );
  return shipped?.shipped ?? 0;
}

/**
 * Rewrites the shared read before the push, so viewers re-read the new line; a bust would leave lock
 * losers the old one.
 */
export async function refreshLineCache({
  shipped = null as number[] | null,
  read = readLine,
  send = sendLineChanged,
  openRungs = openRungsIfReached,
} = {}) {
  // Taken before the read: a count read just before the start includes preview play, so its rung gate
  // must judge it as preview too.
  const readAt = new Date();
  const line = await refreshFetchThroughCache(LINE_CACHE_KEY, read, LINE_CACHE_OPTIONS);
  send(line?.treesShipped ?? null, false, shipped);
  // Not awaited: a cold rung cache can wait on its refill lock, which must not hold up the line job.
  if (line)
    void openRungs(line.treesShipped, readAt).catch((e) =>
      logToAxiom({ type: 'error', name: 'tree-farm-rung-on-ship', error: safeError(e) })
    );
}

export async function liveLineTopic() {
  try {
    return treeFarmLineTopic(EVENT, await lineTopicId());
  } catch {
    return null; // No server secret to key the preview topic: the line still polls.
  }
}

/** Fleet-wide, so ship-on-read costs the primary one pass per window, not one per poll. */
const SHIP_ON_READ_EVERY_S = 3;

async function shipOnRead() {
  if (!(await claimOnce(keys.shipOnRead as never, SHIP_ON_READ_EVERY_S))) return;
  const { shipped, staged, published } = await shipDueTrees();
  if (shipped || staged) await refreshLineCache({ shipped: published });
}

/**
 * The line as the event page polls it. Also ships what is due (fire-and-forget, at most once per
 * SHIP_ON_READ_EVERY_S across all readers), so a watched tree ships within seconds of its load-in
 * (getLoadInMs) ending rather than at the next job tick. Never generates: only the job submits.
 */
export async function getLine() {
  if (isTreeLineOn() && Date.now() < TREE_FARM_2026_ENDS_AT.getTime())
    void shipOnRead().catch((error) =>
      logToAxiom({
        name: 'treefarm.ship-on-read',
        type: 'error',
        message: (error as Error).message,
      })
    );

  // Switch off: no line to show, and no read of EventTree at all.
  const line: Awaited<ReturnType<typeof readLine>> = isTreeLineOn()
    ? await fetchThroughCache(LINE_CACHE_KEY, readLine, LINE_CACHE_OPTIONS)
    : { trees: [], treesShipped: 0 };
  const loadInMs = await getLoadInMs();
  return {
    capacity: TREE_CAPACITY,
    liveTopic: await liveLineTopic(),
    notesEnabled: areOrnamentNotesOn(),
    ornamentScale: await getOrnamentScale(),
    northPole: { ...northPoleClock(), band: skyBandAt(), timeZone: NORTH_POLE_TIME_ZONE },
    treesShipped: line.treesShipped,
    trees: line.trees.map((t) => ({
      treeId: t.treeId,
      slot: t.slot,
      number: t.number,
      imageId: t.imageId,
      postId: t.postId,
      status: t.status,
      ornaments: t.ornaments,
      shipsAt: shipsAt(t.fullAt, loadInMs),
      image: {
        id: t.imageId,
        url: t.url,
        width: t.width,
        height: t.height,
        nsfwLevel: t.nsfwLevel,
        type: t.type,
      },
    })),
  };
}
