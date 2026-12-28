import * as z from 'zod';
import { dbRead } from '~/server/db/client';
import {
  getFreshTreesCollectionId,
  getShippedTreeNumbers,
  getLine,
  getLineHealth,
} from '~/server/events/tree-farm/line.service';
import { setTreeFarmRosterOptIn } from '~/server/events/tree-farm/boards.service';
import {
  canHangTreeFarm,
  getMyReadyCount,
  getMyShowcaseOrnaments,
} from '~/server/events/tree-farm/tree-farm.service';
import {
  assertCanTurnOnAutoHang,
  getMyCivchanHangsToday,
  getMyTreeFarmWithAutoHang,
  setAutoHang,
  setOrnamentAutoHang,
} from '~/server/events/tree-farm/auto-hang.service';
import {
  getPrivateTreePrice,
  getPrivateFarmFull,
  joinPrivateTree,
  plantPrivateTree,
} from '~/server/events/tree-farm/private-tree.service';
import {
  getMyPrivateTrees,
  getPrivateTree,
  getProfileTree,
} from '~/server/events/tree-farm/private-tree.read';
import { setProfileSectionEnabled } from '~/server/services/user-profile.service';
import { throwAuthorizationError } from '~/server/utils/errorHandling';
import { getTreeCards } from '~/server/events/tree-farm/tree-card';
import { CacheTTL } from '~/server/common/constants';
import { edgeCacheIt, rateLimit } from '~/server/middleware.trpc';
import { middleware, protectedProcedure, publicProcedure, router } from '~/server/trpc';
import { domainServableLevels, viewerBrowsingLevel } from '~/server/utils/browsing-level';
import {
  assertLiveReadable,
  assertTreeFarmReadable,
  treeFarmBoardProcedures,
} from '~/server/routers/tree-farm-board.procedures';
import { toQueueImage } from '~/server/utils/queue-image';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import {
  PRIVATE_TREE_ACCOUNT_TYPES,
  TREE_FARM_SHIPPED_NUMBERS_MAX,
  TREE_FARM_TREE_CARDS_MAX,
} from '~/shared/constants/treefarm2026.constants';
import type { BuzzSpendType } from '~/shared/constants/buzz.constants';
import { usageLimits } from '~/shared/constants/usage-limits';

/**
 * Repeats assertLiveReadable's skip where trpc-batching.test.ts can see it: it reads only a
 * middleware spelled `skip: ...ctx.user`, never a skip set in the resolver.
 */
const skipEdgeCacheSignedIn = middleware(async ({ ctx, next }) => {
  // In place: the response headers are read from this same cache object.
  if (ctx.cache && ctx.user) Object.assign(ctx.cache, { skip: !!ctx.user });
  return next();
});

// Holiday Tree Farm (events/tree-farm). Hanging an ornament is the sticker placement mutation.
export const treeFarmRouter = router({
  ...treeFarmBoardProcedures,
  // protectedProcedure, not guardedProcedure: anyone must be able to take themself off. Who may be
  // listed is the board's own player filter.
  setRosterOptIn: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(z.object({ optIn: z.boolean() }))
    .use(rateLimit(usageLimits('events.settings')))
    .mutation(async ({ ctx, input }) => {
      await assertTreeFarmReadable(ctx);
      return setTreeFarmRosterOptIn(ctx.user.id, input.optIn);
    }),
  // Civchan. protectedProcedure for the same reason as setRosterOptIn: "off" must always work.
  setAutoHang: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(z.object({ on: z.boolean() }))
    .use(rateLimit(usageLimits('events.settings')))
    .mutation(async ({ ctx, input }) => {
      if (input.on) {
        await assertTreeFarmReadable(ctx);
        await assertCanTurnOnAutoHang(ctx.user.id, !!ctx.features.treeFarm2026AutoHang);
      }
      return setAutoHang(ctx.user.id, input.on);
    }),
  setOrnamentAutoHang: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(z.object({ cosmeticId: z.number().int().positive(), on: z.boolean() }))
    .use(rateLimit(usageLimits('events.settings')))
    .mutation(async ({ ctx, input }) => {
      if (input.on) {
        await assertTreeFarmReadable(ctx);
        await assertCanTurnOnAutoHang(ctx.user.id, !!ctx.features.treeFarm2026AutoHang);
      }
      return setOrnamentAutoHang(ctx.user.id, input.cosmeticId, input.on);
    }),
  // The trees on the line, masked per viewer; moderators also get the line job's health.
  getLine: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(z.object({ browsingLevel: z.number().int() }))
    .use(skipEdgeCacheSignedIn)
    // Short: a signed-out viewer only polls it, and each ship changes it.
    .use(edgeCacheIt({ ttl: 10 }))
    .query(async ({ ctx, input }) => {
      const { isModerator } = await assertLiveReadable(ctx);
      const line = await getLine();
      const domainLevels = domainServableLevels(ctx);
      const viewerLevels = viewerBrowsingLevel(ctx, input.browsingLevel);
      return {
        ...line,
        trees: line.trees.map((tree) => ({
          ...tree,
          image: toQueueImage(tree.image, domainLevels, viewerLevels),
        })),
        health: isModerator ? await getLineHealth() : undefined,
      };
    }),
  getShipped: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .use(skipEdgeCacheSignedIn)
    .use(edgeCacheIt({ ttl: CacheTTL.xs }))
    .query(async ({ ctx }) => {
      await assertLiveReadable(ctx);
      return { collectionId: await getFreshTreesCollectionId() };
    }),
  // Tree N under each shipped tree the list has loaded.
  getShippedNumbers: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(z.object({ imageIds: z.number().int().array().max(TREE_FARM_SHIPPED_NUMBERS_MAX) }))
    .use(rateLimit(usageLimits('events.tree-farm-reads')))
    .query(async ({ ctx, input }) => {
      await assertTreeFarmReadable(ctx);
      return getShippedTreeNumbers(input.imageIds);
    }),
  // The dressed feed card of each shipped tree among the official account's images in a feed.
  getTreeCards: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(z.object({ imageIds: z.number().int().array().max(TREE_FARM_TREE_CARDS_MAX) }))
    .use(rateLimit(usageLimits('events.tree-farm-reads')))
    .query(async ({ ctx, input }) => {
      await assertTreeFarmReadable(ctx);
      return getTreeCards(input.imageIds);
    }),
  // `attemptId` is the client's key for this plant, sent again on a retry so it is charged once.
  plantPrivate: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(
      z.object({
        attemptId: z.string().uuid(),
        accountType: z
          .enum(PRIVATE_TREE_ACCOUNT_TYPES as [BuzzSpendType, ...BuzzSpendType[]])
          .optional(),
        expectedPrice: z.number().int().min(0).optional(),
      })
    )
    .use(rateLimit(usageLimits('events.settings')))
    .mutation(async ({ ctx, input }) => {
      if (!ctx.features.treeFarm2026Private) throw throwAuthorizationError('Not available yet');
      return plantPrivateTree({
        userId: ctx.user.id,
        isModerator: ctx.user.isModerator,
        attemptId: input.attemptId,
        accountType: input.accountType,
        expectedPrice: input.expectedPrice,
      });
    }),
  joinPrivate: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(z.object({ code: z.string().min(1).max(32) }))
    .use(rateLimit(usageLimits('events.settings')))
    .mutation(async ({ ctx, input }) => {
      if (!ctx.features.treeFarm2026Private) throw throwAuthorizationError('Not available yet');
      return joinPrivateTree({
        userId: ctx.user.id,
        isModerator: ctx.user.isModerator,
        code: input.code,
      });
    }),
  /**
   * What this viewer's next private tree costs (0 for their first, PRIVATE_TREE_PRICE after), and
   * whether the farm has planted all it can today.
   */
  getPrivatePlantPrice: protectedProcedure
    .meta({ requiredScope: TokenScope.UserRead })
    .use(rateLimit(usageLimits('events.tree-farm-reads')))
    .query(async ({ ctx }) => {
      if (!ctx.features.treeFarm2026Private) throw throwAuthorizationError('Not available yet');
      // Replica and memo: plantPrivate refuses a stale price (expectedPrice) and re-checks a farm
      // shown open; a farm shown full after a raised cap opens on the dialog's next poll.
      const [price, farmFull] = await Promise.all([
        getPrivateTreePrice(ctx.user.id, dbRead),
        getPrivateFarmFull(),
      ]);
      return { price, farmFull };
    }),
  getMyPrivate: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(z.object({ browsingLevel: z.number().int() }))
    .use(rateLimit(usageLimits('events.tree-farm-reads')))
    .query(async ({ ctx, input }) => {
      await assertTreeFarmReadable(ctx);
      if (!ctx.features.treeFarm2026Private) throw throwAuthorizationError('Not available yet');
      const trees = await getMyPrivateTrees({ viewerId: ctx.user.id });
      return trees.map((t) => ({
        ...t,
        tree: {
          ...t.tree,
          image: toQueueImage(
            t.tree.image,
            domainServableLevels(ctx),
            viewerBrowsingLevel(ctx, input.browsingLevel)
          ),
        },
      }));
    }),
  getPrivate: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(z.object({ code: z.string().min(1).max(32), browsingLevel: z.number().int() }))
    .use(rateLimit(usageLimits('events.tree-farm-reads')))
    .query(async ({ ctx, input }) => {
      await assertTreeFarmReadable(ctx);
      if (!ctx.features.treeFarm2026Private) throw throwAuthorizationError('Not available yet');
      const read = await getPrivateTree({ code: input.code, viewerId: ctx.user.id });
      return {
        ...read,
        tree: read.tree && {
          ...read.tree,
          image: toQueueImage(
            read.tree.image,
            domainServableLevels(ctx),
            viewerBrowsingLevel(ctx, input.browsingLevel)
          ),
        },
      };
    }),
  // A player's personal tree on their profile; null without treeFarm2026Profile.
  getProfileTree: publicProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .input(z.object({ userId: z.number().int().positive(), browsingLevel: z.number().int() }))
    .use(rateLimit(usageLimits('events.tree-farm-reads')))
    .query(async ({ ctx, input }) => {
      await assertTreeFarmReadable(ctx);
      if (!ctx.features.treeFarm2026Profile) return null;
      const read = await getProfileTree(input.userId);
      return (
        read && {
          ...read,
          tree: {
            ...read.tree,
            image: toQueueImage(
              read.tree.image,
              domainServableLevels(ctx),
              viewerBrowsingLevel(ctx, input.browsingLevel)
            ),
          },
        }
      );
    }),
  // Shows or hides the caller's personal tree on their profile (the profile's Holiday section).
  setProfileTree: protectedProcedure
    .meta({ requiredScope: TokenScope.UserWrite })
    .input(z.object({ on: z.boolean() }))
    .use(rateLimit(usageLimits('events.settings')))
    .mutation(async ({ ctx, input }) => {
      if (input.on) {
        await assertTreeFarmReadable(ctx);
        if (!ctx.features.treeFarm2026Profile) throw throwAuthorizationError('Not available yet');
      }
      await setProfileSectionEnabled({ userId: ctx.user.id, key: 'holiday', enabled: input.on });
      return { on: input.on };
    }),
  // The viewer's ornaments of this event and which already hung today.
  getMine: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .query(async ({ ctx }) => {
      await assertTreeFarmReadable(ctx);
      return getMyTreeFarmWithAutoHang(ctx.user.id, !!ctx.features.treeFarm2026AutoHang);
    }),
  // The showcase picker's ornaments, retired ones included: the picker outlives the event.
  getMyShowcaseOrnaments: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .query(async ({ ctx }) => {
      await assertTreeFarmReadable(ctx);
      return getMyShowcaseOrnaments(ctx.user.id);
    }),
  getMyCivchanHangs: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .use(rateLimit(usageLimits('events.tree-farm-reads')))
    .query(async ({ ctx }) => {
      await assertTreeFarmReadable(ctx);
      return getMyCivchanHangsToday(ctx.user.id);
    }),
  // The shop's notice to a buyer who could not hang what they buy.
  getCanHang: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .query(async ({ ctx }) => {
      await assertTreeFarmReadable(ctx);
      return { canHang: await canHangTreeFarm(ctx.user.id) };
    }),
  // getMine's readyToday alone, cached: the site-wide event strip reads it on every page.
  getReadyCount: protectedProcedure
    .meta({ requiredScope: TokenScope.MediaRead })
    .query(async ({ ctx }) => {
      await assertTreeFarmReadable(ctx);
      return getMyReadyCount(ctx.user.id);
    }),
});
