import { z } from 'zod';
import { publicProcedure, router } from '~/server/trpc';
import {
  getBrowsingSettingAddons,
  getCreationBlockedTags,
  getLiveFeatureFlags,
  getLiveNow,
} from '~/server/services/system-cache';
import { edgeCacheIt } from '~/server/middleware.trpc';
import { CacheTTL, KEY_VALUE_KEYS } from '~/server/common/constants';
import { dbKV } from '~/server/db/db-helpers';
import { getClientBenignLists } from '~/server/services/blocklist.service';
import { isCivBotOpenTo } from '~/server/services/assistant/civbot-access';
import { getCivBotSettings } from '~/server/services/assistant/civbot-settings';
import { getSiteStatus } from '~/server/services/site-status.service';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { parseUserMenuDefaultPins } from '~/shared/constants/user-menu.constants';

/**
 * `KeyValue` is a general-purpose store: alongside job cursors it holds OAuth codes, scoring
 * multipliers and other operational config. This procedure is unauthenticated, so it may only
 * ever serve keys that are already public through a dedicated endpoint of their own —
 * `modelFileOptions` via `modelFile.getOptions`, `training-announcement-2` via
 * `training.getStatus`. Anything else needs its own procedure with its own gate.
 */
const PUBLIC_DB_KV_KEYS = ['modelFileOptions', 'training-announcement-2'] as const;

export const systemRouter = router({
  getLiveNow: publicProcedure
    .meta({ requiredScope: TokenScope.Full })
    .use(edgeCacheIt({ ttl: CacheTTL.xs }))
    .query(() => getLiveNow()),
  getSiteStatus: publicProcedure
    .meta({ requiredScope: TokenScope.Full })
    .use(edgeCacheIt({ ttl: CacheTTL.xs }))
    .query(() => getSiteStatus()),
  getBrowsingSettingAddons: publicProcedure.meta({ requiredScope: TokenScope.Full }).query(() => {
    return getBrowsingSettingAddons();
  }),
  getLiveFeatureFlags: publicProcedure.meta({ requiredScope: TokenScope.Full }).query(() => {
    return getLiveFeatureFlags();
  }),
  // `available`: whether the viewer is still in CivBot's audience, so an open chat closes when not.
  getCivBotSettings: publicProcedure
    .meta({ requiredScope: TokenScope.Full })
    .query(async ({ ctx }) => ({
      ...(await getCivBotSettings()),
      available: ctx.user ? await isCivBotOpenTo(ctx.user, ctx.req.headers.host) : false,
    })),
  getCreationBlockedTags: publicProcedure
    .meta({ requiredScope: TokenScope.Full })
    .use(edgeCacheIt({ ttl: CacheTTL.hour }))
    .query(() => getCreationBlockedTags()),
  // Moderator benign lists, shipped to the browser because the search gates run
  // client-side against Meili and have no server hop to strip on.
  getBenignPhrases: publicProcedure
    .meta({ requiredScope: TokenScope.Full })
    // Short, because it also bounds how long a moderator edit or a flag-off takes to reach users.
    .use(edgeCacheIt({ ttl: CacheTTL.md }))
    .query(async ({ ctx }) => {
      const lists = await getClientBenignLists();
      // A fail-open result is a 200 the edge would otherwise hold for its TTL, pinning empty
      // whitelists site-wide off one transient error.
      //
      // `ctx.cache.skip = true` would now also work from here — `edgeCacheIt` re-reads it
      // after the resolver returns. `canCache: false` is kept because it is the stronger
      // statement: it is the one flag that also suppresses the sibling `cacheIt`
      // middleware's Redis write, so a resolver marking its own result uncacheable does not
      // have to know which cache middlewares its procedure happens to carry.
      //
      // All three, not just `canCache`: with `canCache: false` the middleware skips the block
      // that assigns the TTLs, so they keep the context defaults — which for an ANONYMOUS
      // caller are 60, not 0, and `s-maxage=60` would still go out.
      if (!lists.available && ctx.cache) {
        ctx.cache.canCache = false;
        ctx.cache.edgeTTL = 0;
        ctx.cache.browserTTL = 0;
      }
      return lists;
    }),
  // Edited by hand in SQL, so a change shows once this edge TTL runs out; there is no purge.
  getUserMenuDefaultPins: publicProcedure
    .meta({ requiredScope: TokenScope.Full })
    .use(edgeCacheIt({ ttl: CacheTTL.sm }))
    .query(async () =>
      parseUserMenuDefaultPins(await dbKV.get(KEY_VALUE_KEYS.USER_MENU_DEFAULT_PINS))
    ),
  getDbKV: publicProcedure
    .meta({ requiredScope: TokenScope.Full })
    .input(z.object({ key: z.enum(PUBLIC_DB_KV_KEYS) }))
    .use(edgeCacheIt({ ttl: CacheTTL.sm }))
    .query(async ({ input }) => {
      return dbKV.get(input.key);
    }),
});
