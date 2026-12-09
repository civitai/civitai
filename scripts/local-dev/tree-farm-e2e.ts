/**
 * Drives the Holiday Tree Farm end to end against a LOCAL dev database: fill a tree, ship it, see the
 * replacement, the community goal and helper credit move, open a milestone and claim it. Each step
 * is its own subcommand so someone watching the event page can screenshot between them.
 *
 *   FLIPT_LOCAL_OVERRIDES=tree-farm-2026-line=on \
 *     pnpm exec tsx --env-file=.env scripts/local-dev/tree-farm-e2e.ts <step> [args]
 *
 * Steps: seed | fill <slot> | ship | boards | claim <userId> | status
 *
 * Generation is never called: the local env has no orchestrator, so `seed` makes ready trees by
 * copying existing tree images. The goal, helper credit and rungs only count from the event start,
 * so before launch `boards` moves this run's ships and hangs forward past it (DEV ONLY); a moved hang
 * then counts as hung today, so `fill` never reuses a player's ornament.
 */
import { Prisma } from '@prisma/client';
import { constants } from '~/server/common/constants';
import { OnboardingComplete } from '~/server/common/enums';
import { dbWrite } from '~/server/db/client';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import {
  getMyTreeFarmRanks,
  getTreeFarmGoal,
  getTreeFarmRoster,
  refreshTreeFarmBoards,
  setTreeFarmMilestoneTarget,
  setTreeFarmRosterOptIn,
  TREE_FARM_MILESTONES,
} from '~/server/events/tree-farm/boards.service';
import {
  refreshLineCache,
  getFreshTreesCollectionId,
  getLine,
  shipDueTrees,
} from '~/server/events/tree-farm/line.service';
import { hungTodaySql } from '~/server/events/tree-farm/ornament-row';
import { isTreeLineOn, placeOrnament } from '~/server/events/tree-farm/tree-farm.service';
import { getLoadInMs } from '~/server/events/tree-farm/tuning';
import { getFeatureFlagsAsync } from '~/server/services/feature-flags.service';
import { setPlacementSpace } from '~/server/services/placement-space.service';
import { claimCosmetic } from '~/server/services/user.service';
import { createPost } from '~/server/services/post.service';
import {
  TREE_CAPACITY,
  TREE_FARM_2026_EVENT as EVENT,
  TREE_FARM_2026_STARTS_AT as START,
} from '~/shared/constants/treefarm2026.constants';
import { describeDbUrl, isLocalDbUrl, LOCAL_MAIN_DB_HOSTS } from './local-db-guard';

const OFFICIAL = constants.system.officialUserId;
const PREFIX = 'tf-e2e-';
const PLAYERS = 24; // 24 × 3 ornaments = 72 single-use hangs: three full trees.
const BUFFER = 4;
const FIRST_TARGET = 2; // trees shipped since START that open the first rung
// Every row this run writes before launch lands at or after START once moved by this much.
const SHIFT_MS = Math.max(0, START.getTime() - Date.UTC(2026, 11, 5));

function guard() {
  if (process.env.NODE_ENV === 'production') throw new Error('Refusing: NODE_ENV is production');
  const hosts = [...LOCAL_MAIN_DB_HOSTS, 'localhost:5432', '127.0.0.1:5432'];
  // The replica too: dbRead (claims, boards, the goal) connects through it.
  for (const name of ['DATABASE_URL', 'DATABASE_REPLICA_URL'] as const) {
    const url = process.env[name];
    if (!isLocalDbUrl(url, hosts))
      throw new Error(`Refusing: ${name} is ${describeDbUrl(url)}, not a local dev database`);
  }
}

const players = () =>
  dbWrite.$queryRaw<{ id: number }[]>`
    SELECT id FROM "User" WHERE username LIKE ${PREFIX + '%'} ORDER BY id
  `;

const ornaments = () =>
  dbWrite.$queryRaw<{ id: number }[]>`
    SELECT id FROM "Cosmetic"
    WHERE type = 'Sticker' AND data->>'event' = ${EVENT} AND (data->>'ornament')::boolean
    ORDER BY id
  `;

async function seedPlayers() {
  const cosmetics = await ornaments();
  if (!cosmetics.length) throw new Error('No Tree Farm ornaments in this database');
  for (let i = 1; i <= PLAYERS; i++) {
    const username = `${PREFIX}${String(i).padStart(2, '0')}`;
    const user = await dbWrite.user.upsert({
      where: { username },
      // Without a complete onboarding every page renders the onboarding wizard for this player.
      create: {
        username,
        email: `${username}@example.test`,
        createdAt: new Date('2025-01-01'),
        onboarding: OnboardingComplete,
      },
      update: { onboarding: OnboardingComplete },
      select: { id: true },
    });
    for (const { id: cosmeticId } of cosmetics)
      await dbWrite.$executeRaw`
        INSERT INTO "UserCosmetic" ("userId", "cosmeticId", "claimKey", "obtainedAt")
        VALUES (${user.id}, ${cosmeticId}, 'claimed', now()) ON CONFLICT DO NOTHING
      `;
    await setTreeFarmRosterOptIn(user.id, true);
  }
  return (await players()).map((p) => p.id);
}

/** Ready trees made from copies of the existing tree images: no generation, no scan. */
async function seedBuffer() {
  const [{ ready }] = await dbWrite.$queryRaw<{ ready: number }[]>`
    SELECT count(*)::int AS ready FROM "EventTree" WHERE event = ${EVENT} AND status = 'ready'
  `;
  const sources = await dbWrite.$queryRaw<{ imageId: number; band: string }[]>`
    SELECT "imageId", band FROM "EventTree" WHERE event = ${EVENT} AND "imageId" IS NOT NULL
    ORDER BY id LIMIT 6
  `;
  if (!sources.length) throw new Error('No tree image to copy');
  const columns = (
    await dbWrite.$queryRaw<{ name: string }[]>`
      SELECT column_name AS name FROM information_schema.columns
      WHERE table_name = 'Image' AND table_schema = current_schema()
        AND column_name NOT IN ('id', 'postId', 'userId', 'createdAt', 'index')
    `
  ).map((c) => Prisma.raw(`"${c.name}"`));
  for (let i = ready; i < BUFFER; i++) {
    const source = sources[i % sources.length];
    const post = await createPost({ userId: OFFICIAL, title: 'Fresh from the Tree Farm' });
    await setPlacementSpace({
      surface: 'sticker',
      entityType: 'post',
      entityId: post.id,
      userId: OFFICIAL,
      mode: 'off',
    });
    const [image] = await dbWrite.$queryRaw<{ id: number }[]>`
      INSERT INTO "Image" ("postId", "userId", "index", ${Prisma.join(columns)})
      SELECT ${post.id}, ${OFFICIAL}, 0, ${Prisma.join(columns)} FROM "Image" WHERE id = ${
      source.imageId
    }
      RETURNING id
    `;
    await dbWrite.$executeRaw`
      INSERT INTO "EventTree" (event, status, recipe, band, "postId", "imageId", "readyAt")
      VALUES (${EVENT}, 'ready', 'e2e-copy', ${source.band}, ${post.id}, ${image.id}, now())
    `;
  }
}

/** The six rung cosmetics, as Claim badges copying an existing badge's art (dev only). */
async function seedRungs() {
  const [art] = await dbWrite.$queryRaw<{ data: Prisma.JsonObject }[]>`
    SELECT data FROM "Cosmetic" WHERE type = 'Badge' AND data ? 'url' ORDER BY id LIMIT 1
  `;
  for (const rung of TREE_FARM_MILESTONES)
    await dbWrite.$executeRaw`
      INSERT INTO "Cosmetic" (name, type, source, "permanentUnlock", data, "createdAt")
      SELECT ${rung.cosmeticName}, 'Badge', 'Claim', true,
        ${{ ...(art?.data ?? {}), treeFarmMilestone: EVENT }}::jsonb, now()
      WHERE NOT EXISTS (
        SELECT 1 FROM "Cosmetic" WHERE name = ${rung.cosmeticName} AND source = 'Claim'
      )
    `;
  await setTreeFarmMilestoneTarget({
    rung: TREE_FARM_MILESTONES[0].id,
    at: FIRST_TARGET,
    allowImmediateOpen: true,
    moderatorId: OFFICIAL,
  }).catch((e) => console.log(`target: ${(e as Error).message}`));
}

async function seed() {
  const ids = await seedPlayers();
  await seedBuffer();
  await seedRungs();
  const { staged } = await shipDueTrees();
  await refreshLineCache();
  console.log({ players: ids, staged });
}

/** Hangs ornaments on the tree in `slot` until it holds TREE_CAPACITY, each pair used once. */
async function fill(slot: number) {
  const [tree] = await dbWrite.$queryRaw<{ id: number; imageId: number }[]>`
    SELECT id, "imageId" FROM "EventTree"
    WHERE event = ${EVENT} AND slot = ${slot} AND status = 'line'
  `;
  if (!tree) throw new Error(`No open tree in slot ${slot}`);
  const pairs = await dbWrite.$queryRaw<{ userId: number; cosmeticId: number }[]>`
    SELECT u.id AS "userId", c.id AS "cosmeticId"
    FROM "User" u CROSS JOIN "Cosmetic" c
    WHERE u.username LIKE ${PREFIX + '%'}
      AND c.type = 'Sticker' AND c.data->>'event' = ${EVENT}
      AND NOT EXISTS (SELECT 1 FROM "Placement" p
        WHERE ${hungTodaySql(Prisma.raw('u.id'), Prisma.raw('c.id'))}
          AND (p.data->>'cosmeticId')::int = c.id)
    ORDER BY c.id, u.id
  `;
  let hung = 0;
  for (const { userId, cosmeticId } of pairs) {
    const n = hung++;
    try {
      // The tree branch of createStickerPlacement, called directly so no path here can reach Buzz escrow.
      const result = (await placeOrnament({
        placerId: userId,
        imageId: tree.imageId,
        hasTrack: false,
        data: {
          cosmeticId,
          x: 0.25 + 0.5 * ((n * 7) % 10) * 0.1,
          y: 0.3 + 0.6 * ((n * 3) % 10) * 0.1,
          scale: 0.08,
          rotation: 0,
        },
      })) as { ornaments?: number; full?: boolean } | undefined;
      console.log(`hang ${userId}/${cosmeticId}:`, result ?? 'ok');
    } catch (e) {
      console.log(`hang ${userId}/${cosmeticId} refused: ${(e as Error).message}`);
      if (/full|capacity|isn't on the line/i.test((e as Error).message)) break;
    }
    const [{ count }] = await dbWrite.$queryRaw<{ count: number }[]>`
      SELECT count(*)::int AS count FROM "Placement" p
      WHERE p."targetType" = 'image' AND p."targetId" = ${tree.imageId}
        AND p.status = 'approved' AND p.data->>'event' = ${EVENT}
    `;
    if (count >= TREE_CAPACITY) break;
  }
  await refreshLineCache();
  console.log(await treeRow(tree.id));
}

const treeRow = async (id: number) =>
  (
    await dbWrite.$queryRaw<
      Record<string, unknown>[]
    >`SELECT id, status, slot, "fullAt", "shippedAt", "shipDoneAt", "postId"
      FROM "EventTree" WHERE id = ${id}`
  )[0];

/** Waits out the load-in, then ships what is due and restages, as the page read and job would. */
async function ship() {
  const [due] = await dbWrite.$queryRaw<{ fullAt: Date }[]>`
    SELECT max("fullAt") AS "fullAt" FROM "EventTree" WHERE event = ${EVENT} AND status = 'full'
  `;
  if (due?.fullAt) {
    const wait = due.fullAt.getTime() + (await getLoadInMs()) + 2000 - Date.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
  }
  console.log(await shipDueTrees());
  // The job's repair finishes the ship side effects; the ship itself ran them inline.
  await refreshLineCache();
}

/** DEV ONLY before launch: moves this run's ships and hangs past START, then runs the boards job. */
async function boards() {
  const now = new Date();
  if (now < START && SHIFT_MS > 0) {
    const shift = Prisma.raw(`interval '${Math.round(SHIFT_MS / 1000)} seconds'`);
    const moved = await dbWrite.$executeRaw`
      UPDATE "EventTree" t SET "shippedAt" = t."shippedAt" + ${shift}
      WHERE t.event = ${EVENT} AND t.status = 'shipped' AND t."shippedAt" < ${START}
        AND t."shippedAt" >= ${new Date(Date.UTC(2026, 11, 5))}
    `;
    const hangs = await dbWrite.$executeRaw`
      UPDATE "Placement" p SET "createdAt" = p."createdAt" + ${shift}
      FROM "User" u
      WHERE u.id = p."placerId" AND u.username LIKE ${PREFIX + '%'}
        AND p.data->>'event' = ${EVENT} AND p."createdAt" < ${START}
    `;
    console.log({ movedTrees: moved, movedHangs: hangs });
  }
  const at = now < START ? new Date(START.getTime() + 60 * 60 * 1000) : now;
  console.log(
    await refreshTreeFarmBoards(at, { machineryOn: async () => true, launched: async () => true })
  );
}

async function claim(userId: number) {
  const goal = await getTreeFarmGoal();
  const open = goal.milestones.filter((m) => m.reached && m.cosmetic);
  for (const rung of open) {
    const got = await claimCosmetic({ id: rung.cosmetic!.id, userId }).catch(
      (e) => `refused: ${(e as Error).message}`
    );
    console.log(rung.id, got ? got : 'not available');
  }
}

async function status() {
  const line = await getLine();
  const goal = await getTreeFarmGoal();
  const [first] = await players();
  const freshId = await getFreshTreesCollectionId();
  // Step 3 (the ship reaches the feed and Fresh Trees): the post is published and the image is collected.
  const shipped = await dbWrite.$queryRaw<
    {
      treeId: number;
      status: string;
      shippedAt: Date | null;
      postId: number;
      publishedAt: Date | null;
      inFresh: boolean;
    }[]
  >`
    SELECT t.id AS "treeId", t.status, t."shippedAt", t."postId", p."publishedAt",
      EXISTS (SELECT 1 FROM "CollectionItem" ci
        WHERE ci."collectionId" = ${freshId} AND ci."imageId" = t."imageId") AS "inFresh"
    FROM "EventTree" t JOIN "Post" p ON p.id = t."postId"
    WHERE t.event = ${EVENT} AND t.status IN ('shipped', 'line', 'ready')
    ORDER BY t."shippedAt" DESC NULLS LAST, t.id LIMIT 12
  `;
  console.dir(
    {
      freshId,
      shipped,
      treesShipped: line.treesShipped,
      trees: line.trees.map((t) => ({
        treeId: t.treeId,
        slot: t.slot,
        n: t.ornaments,
        st: t.status,
      })),
      goal: {
        treesShipped: goal.treesShipped,
        milestones: goal.milestones.map((m) => [m.id, m.at, m.reached]),
      },
      ranks: first && (await getMyTreeFarmRanks(first.id)),
      roster:
        first &&
        (await getTreeFarmRoster({ sort: 'trees', viewerId: first.id })).items
          .filter((r) => r.trees > 0)
          .map((r) => [r.user?.username, r.ornaments, r.trees]),
    },
    { depth: 5 }
  );
}

async function main() {
  guard();
  // The sync flag reads (the line switch decides whether a placement is a hang) need Flipt loaded.
  await getFeatureFlagsAsync({});
  if (!isTreeLineOn()) throw new Error('treeFarm2026Line is off: set FLIPT_LOCAL_OVERRIDES');
  const [step, arg] = process.argv.slice(2);
  if (step === 'seed') await seed();
  else if (step === 'players') {
    // The session cache holds the old onboarding value until it is dropped.
    const ids = await seedPlayers();
    await Promise.all(ids.map((id) => redis.del(`${REDIS_KEYS.USER.SESSION}:${id}`)));
    console.log({ players: ids });
  } else if (step === 'fill') await fill(Number(arg ?? 0));
  else if (step === 'ship') await ship();
  else if (step === 'boards') await boards();
  else if (step === 'claim') await claim(Number(arg));
  else if (step === 'status') await status();
  else
    throw new Error('step: seed | players | fill <slot> | ship | boards | claim <userId> | status');
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    console.error(e);
    process.exit(1);
  });
