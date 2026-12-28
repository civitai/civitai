import { TRPCError } from '@trpc/server';
import { requestVerifiedCrawler } from '~/server/utils/browsing-level';
import superjson from 'superjson';
import { isProd } from '~/env/other';
import { purgeCache } from '~/server/cloudflare/client';
import { CacheTTL } from '~/server/common/constants';
import { logToAxiom } from '~/server/logging/client';
import { redis, REDIS_KEYS } from '~/server/redis/client';
import { sAddCappedWithExpireGe, sAddWithExpireGe } from '~/server/redis/atomic';
import { clusterCacheGuard } from '~/server/redis/cluster-cache-guard';
import type { Context } from '~/server/createContext';
import type { UserPreferencesInput } from '~/server/schema/base.schema';
import { ITEM_HOLDER_BUSY_MESSAGE } from '~/server/services/item-holder-lock';
import { getAllHiddenForUser } from '~/server/services/user-preferences.service';
import { isUsageLimitRef, type UsageLimitRef } from '~/shared/constants/usage-limits';
import { middleware } from '~/server/trpc';
import { ownerOrModeratorViewer } from '~/server/auth/full-user-credential';
import { claimRateLimitAttempt } from '~/server/utils/rate-limit-bucket';
import { type InFlightLimit, withInFlightLimit } from '~/server/utils/in-flight-limit';
import type { RateLimit } from '~/server/utils/rate-limit-window';
import { getRequestBoardDomainColor, getRequestDomainColor } from '~/server/utils/server-domain';
import { withSpan } from '~/server/utils/otel-helpers';
import { slugit } from '~/utils/string-helpers';
import { cacheItKeyHash } from '~/server/utils/query-cache-key';
import { booleanString } from '~/utils/zod-helpers';

/** The viewer's hidden tags, images, users and models, as `applyUserPreferences` excludes them. */
export async function resolveHiddenPreferenceExclusions(ctx: Pick<Context, 'user' | 'req'>) {
  // TODO.hiddenPreferences - update this once `disableHidden` comes in with rest of user settings
  const result = booleanString().optional().safeParse(ctx.req.cookies?.['disableHidden']);
  const disableHidden = result.success ? result.data ?? false : false;

  const { hiddenImages, hiddenTags, hiddenModels, hiddenUsers } = await getAllHiddenForUser({
    userId: ctx.user?.id,
  });

  const tagsToHide = hiddenTags.filter((x) => !disableHidden && x.hidden).map((x) => x.id);

  const imagesToHide = hiddenImages
    .filter((x) => !x.tagId || tagsToHide.findIndex((tagId) => tagId === x.tagId) > -1)
    .map((x) => x.id);

  return {
    excludedTagIds: tagsToHide,
    excludedImageIds: imagesToHide,
    excludedUserIds: hiddenUsers.map((x) => x.id),
    excludedModelIds: hiddenModels.map((x) => x.id),
  };
}

export const OWNER_VIEW_REQUIRED =
  'Reading your moderation state needs a signed-in session or a full-access API key';
/** FORBIDDEN unless `ownerOrModeratorViewer` resolves a viewer: a scoped key is refused unless its
 *  caller is a moderator whose rights the key kept. */
export const ownerViewOnly = middleware(({ ctx, next }) => {
  if (!ownerOrModeratorViewer(ctx))
    throw new TRPCError({ code: 'FORBIDDEN', message: OWNER_VIEW_REQUIRED });
  return next();
});

export const applyUserPreferences = middleware(async ({ input, ctx, next }) => {
  return withSpan('trpc:middleware:applyUserPreferences', async () => {
    const _input = input as UserPreferencesInput | undefined;
    if (_input !== undefined && typeof _input === 'object' && !Array.isArray(_input)) {
      // _input.browsingLevel ??= ctx.browsingLevel;
      const hidden = await resolveHiddenPreferenceExclusions(ctx);
      _input.excludedTagIds = [...(_input.excludedTagIds ?? []), ...hidden.excludedTagIds];
      _input.excludedImageIds = [...(_input.excludedImageIds ?? []), ...hidden.excludedImageIds];
      _input.excludedUserIds = [...(_input.excludedUserIds ?? []), ...hidden.excludedUserIds];
      _input.excludedModelIds = [...(_input.excludedModelIds ?? []), ...hidden.excludedModelIds];
    }

    return next({
      ctx: { user: ctx.user },
    });
  });
});

type CacheItProps<TInput extends object> = {
  key?: string;
  ttl?: number;
  excludeKeys?: (keyof TInput)[];
  // Response dimensions that live on ctx rather than on the input — the `Vary`
  // header's job. A procedure whose output varies on something the input never
  // carries has to declare it here or the key cannot tell two callers apart.
  varyBy?: (ctx: Context, input: TInput | undefined) => Record<string, unknown>;
  tags?: (input: TInput) => string[];
};
export function cacheIt<TInput extends object>({
  key,
  ttl,
  excludeKeys,
  varyBy,
  tags,
}: CacheItProps<TInput> = {}) {
  ttl ??= 60 * 3;

  return middleware(async ({ input, ctx, next, path }) => {
    const _input = input as TInput;
    const cacheKeyObj: Record<string, any> = {};
    if (_input) {
      for (const [key, value] of Object.entries(_input)) {
        if (excludeKeys?.includes(key as keyof TInput)) continue;
        if (Array.isArray(value)) cacheKeyObj[key] = [...new Set(value)].sort();
        else if (value !== undefined) cacheKeyObj[key] = value;
      }
    }
    for (const [varyKey, varyValue] of Object.entries(varyBy?.(ctx, _input) ?? {})) {
      if (_input && Object.prototype.hasOwnProperty.call(_input, varyKey))
        throw new Error(`cacheIt: varyBy key "${varyKey}" collides with an input key on ${path}`);
      cacheKeyObj[varyKey] = varyValue;
    }
    const hash = withSpan('trpc:middleware:cacheIt:hash', () => cacheItKeyHash(cacheKeyObj));
    const cacheKey = `${REDIS_KEYS.TRPC.BASE}:${key ?? path.replace('.', ':')}:${hash}` as const;
    // A read the cluster cache cannot answer in time (or at all) is a miss: the procedure runs.
    const cached = await clusterCacheGuard.readOr(
      'middleware.trpc.cacheIt get',
      () => redis.packed.get(cacheKey),
      null,
      { logExtra: { path } }
    );
    if (cached) {
      return { ok: true, data: cached, marker: 'fromCache' as any, ctx };
    }

    const result = await next({ ctx });
    if (result.ok && result.data && ctx.cache?.canCache) {
      // Fail-open: the query already succeeded — a Redis blip while WRITING the
      // cache (the value `set` or the tag `sAddWithExpireGe`) must never turn a
      // successful response into a 500 on this shared hot path. On failure we
      // log the degraded write and return the computed result uncached (it
      // simply misses next time). The guard also bounds the write, so a cache that
      // accepts the command and never answers cannot hold the response either.
      await clusterCacheGuard.writeBestEffort(
        'middleware.trpc.cacheIt',
        async () => {
          const cacheTags = tags?.(_input).map((x) => slugit(x));
          await redis.packed.set(cacheKey, result.data, {
            EX: ttl,
          });

          if (cacheTags) {
            await Promise.all(
              cacheTags.map((tag) => {
                const key = `${REDIS_KEYS.CACHES.TAGGED_CACHE}:${tag}` as const;
                // One atomic EVAL per tag: SADD the member AND floor the set's TTL to
                // `ttl` only when it's below it — replaces the racy `sAdd` + always-on
                // `expire` pair, dropping the separate per-write EXPIRE command while
                // preserving the "tag-set outlives its members" invariant (never
                // shortens a longer-TTL set). See sAddWithExpireGe.
                return sAddWithExpireGe(redis, key, cacheKey, ttl);
              })
            );
          }
        },
        { logExtra: { cacheKey, path } }
      );
    }

    return result;
  });
}

export type { RateLimit } from '~/server/utils/rate-limit-window';
export type RateLimitOptions = {
  // When true, an attempt is only counted toward the limit after the procedure
  // succeeds. Failed calls (validation errors, server hiccups, etc.) won't burn
  // a slot. Off by default so abuse-prevention limits still count failed tries.
  onlyCountSuccess?: boolean;
  // Override the cache key (defaults to the tRPC path). Use the SAME sharedKey on
  // multiple procedures to make them share one quota — e.g. post.create and
  // post.createWithImages both posting against a single per-user post ceiling.
  sharedKey?: string;
};
/**
 * `rateLimits` is a fixed rule list, or `usageLimits(...ids)`: registry entries whose numbers are
 * resolved per request from the KeyValue-backed usage-limit config.
 */
export function rateLimit<TInput = any>(
  rateLimits?: RateLimit | RateLimit[] | UsageLimitRef,
  condition?: (input: TInput, ctx: Context) => boolean,
  options?: RateLimitOptions
) {
  const rules: RateLimit[] | UsageLimitRef = isUsageLimitRef(rateLimits)
    ? rateLimits
    : !rateLimits
    ? [{ limit: 10, period: CacheTTL.md }]
    : Array.isArray(rateLimits)
    ? rateLimits
    : [rateLimits];
  // An entry with its own bucket is listed on /api/v1/me/limits from that bucket, so every
  // procedure using it must count there.
  const bucketKey = isUsageLimitRef(rules) ? rules.bucketKey : undefined;
  if (bucketKey && options?.sharedKey && options.sharedKey !== bucketKey)
    throw new Error(`rateLimit(): sharedKey ${options.sharedKey} is not the entries' ${bucketKey}`);

  return middleware(async ({ ctx, input, next, path }) => {
    if (condition && !condition(input as TInput, ctx)) return await next();

    // options.sharedKey lets multiple procedures share one quota; otherwise key on the tRPC path.
    const recordAttempt = await claimRateLimitAttempt({
      rules,
      keyName: options?.sharedKey ?? bucketKey ?? path.replace('.', ':'),
      // The procedure's own router decides fail-closed vs fallback, whatever bucket it shares.
      scope: path,
      user: ctx.user,
      req: ctx.req,
    });

    // When onlyCountSuccess is set, a call that does not succeed releases its slot. The slot is
    // held while the procedure runs, so a concurrent call at the limit is refused meanwhile.
    if (options?.onlyCountSuccess) {
      let succeeded = false;
      try {
        const result = await next();
        succeeded = result.ok;
        if (succeeded) await recordAttempt();
        return result;
      } finally {
        if (!succeeded) await recordAttempt.refund();
      }
    }

    await recordAttempt();
    return await next();
  });
}

export type { InFlightLimit } from '~/server/utils/in-flight-limit';

/**
 * Caps a user's concurrent requests (`rateLimit` caps rate). Admits when the store fails or takes
 * longer than `acquireTimeoutMs`. The body is `withInFlightLimit`.
 */
export function inFlightLimit(options: InFlightLimit) {
  return middleware(async ({ ctx, next }) => {
    if (!ctx.user) throw new TRPCError({ code: 'UNAUTHORIZED' });
    return await withInFlightLimit({ ...options, userId: ctx.user.id }, () => next());
  });
}

/**
 * Purchases and box opens each hold a pooled connection while waiting on the buyer's
 * `lockItemHolder` (at most `ITEM_HOLDER_LOCK_TIMEOUT`), so they share one bucket.
 */
export const itemHolderInFlightLimit = inFlightLimit({
  bucket: 'item-holder',
  limit: 2,
  ttlMs: 60_000,
  acquireTimeoutMs: 500,
  errorMessage: ITEM_HOLDER_BUSY_MESSAGE,
});

const EDGE_TAG_SET_CAP = 100;
// Per-tag caps, matched by tag prefix, for a tag whose legitimate URL count approaches the default.
const EDGE_TAG_SET_CAPS: Record<string, number> = {};
export function edgeTagSetCap(tag: string) {
  for (const [prefix, cap] of Object.entries(EDGE_TAG_SET_CAPS))
    if (tag.startsWith(prefix)) return cap;
  return EDGE_TAG_SET_CAP;
}

const encodeTrpcQuery = (input: unknown) =>
  `input=${encodeURIComponent(JSON.stringify(superjson.serialize(input)))}`;

/**
 * Exactly a URL the site's tRPC client sends for this parsed input, and no other form of it. The
 * client spreads every object input (an absent one becomes `{}`) and adds `authed: true` when
 * signed in, except on `SHARED_EDGE_CACHE_PROCEDURES` paths, where a signed-in request is the
 * signed-out URL (see `authedCacheBypassLink` in `src/utils/trpc.ts`). Both forms are accepted.
 */
export function isCanonicalTrpcGetUrl(url: string, input: unknown) {
  const q = url.indexOf('?');
  if (q === -1) return false;
  const query = url.slice(q + 1);
  const sent = input === undefined ? {} : input;
  if (query === encodeTrpcQuery(sent)) return true;
  return (
    typeof sent === 'object' &&
    sent !== null &&
    !Array.isArray(sent) &&
    query === encodeTrpcQuery({ ...sent, authed: true })
  );
}

const capLoggedTags = new Set<string>();

/**
 * A purge can only refresh URLs recorded under the tag, so a tagged response is edge-cached only
 * when its URL was recorded. Bounded per tag; past the bound the response is served uncached.
 */
/** @returns how long the response may be cached (seconds), 0 when it must not be. */
async function recordTaggedUrl(
  url: string,
  input: unknown,
  tags: string[],
  ttl: number,
  path: string
) {
  if (!isCanonicalTrpcGetUrl(url, input)) return 0;
  try {
    const recorded = await Promise.all(
      tags.map((tag) =>
        sAddCappedWithExpireGe(
          redis,
          `${REDIS_KEYS.CACHES.EDGE_CACHED}:${tag}`,
          url,
          ttl,
          edgeTagSetCap(tag)
        )
      )
    );
    tags.forEach((tag, i) => {
      if (recorded[i] > 0 || capLoggedTags.has(tag) || capLoggedTags.size >= 1000) return;
      capLoggedTags.add(tag);
      logToAxiom(
        // Only a URL in the client's own form reaches this point, so `url` is one the site requests.
        { name: 'edge-cache-tag-cap', type: 'warn', tag, cap: edgeTagSetCap(tag), path, url },
        'civitai-prod'
      );
    });
    return Math.min(...recorded);
  } catch (error) {
    logToAxiom(
      { name: 'edge-cache-record-failed', type: 'error', message: (error as Error).message, tags },
      'civitai-prod'
    );
    return 0;
  }
}

// Edge-caches signed-out callers only. Mutates the root `ctx.cache` in place, upstream of
// `edgeCacheIt`, so its TTL reaches the header; a middleware that replaces `ctx.cache`
// (model.router's `skipEdgeCache`) would lose it.
export const edgeCacheSignedOutOnly = middleware(async ({ ctx, next }) => {
  if (ctx.cache) Object.assign(ctx.cache, { skip: !!ctx.user });
  return next();
});

export type EdgeCacheItProps = {
  ttl?: number;
  expireAt?: () => Date;
  tags?: (input: any) => string[];
};
export function edgeCacheIt({ ttl = 60 * 3, expireAt, tags }: EdgeCacheItProps = {}) {
  return middleware(async ({ next, ctx, input, path }) => {
    // SSG prefetch path: no HTTP response to decorate with cache headers.
    // ctx.cache is null when the call comes through createServerSideHelpers.
    if (!ctx.cache) return await next();
    if (!!ctx.req?.query?.batch) {
      // Batched calls never reach the edge by design.
      if (!isProd) console.log(`Content not cached: ${path}`);
      return await next();
    }
    if (!isProd) return await next();
    // A verified crawler's answer can differ from a signed-out visitor's at the same URL.
    const crawler = requestVerifiedCrawler(ctx.req) !== null;
    let reqTTL = ctx.cache.skip || crawler ? 0 : (ttl as number);
    if (expireAt) reqTTL = Math.floor((expireAt().getTime() - Date.now()) / 1000);

    const result = await next();
    // Re-read `skip` now that the resolver has run. The read above happens before
    // `next()`, so a resolver that only knows its response is uncacheable once it has
    // produced it (e.g. `home-block.getHomeBlock` on an Announcement block) sets a flag
    // nothing looks at again. `canCache` is already read on the line below, after the
    // resolver, and this puts `skip` on the same footing.
    //
    // PRECEDENCE, deliberate and now pinned by test: `skip` BEATS `expireAt`. Sitting
    // after the `expireAt` assignment above, this line overrides a scheduled expiry
    // rather than being overridden by it. That is the intended ordering — `expireAt`
    // says "this content goes stale at time T", which is a statement about content that
    // IS cacheable, whereas `skip` says "this particular response must not be cached at
    // all". A response the resolver has declared uncacheable does not become cacheable
    // because someone also scheduled when it should expire; the stronger claim wins.
    // (Before this line existed the ordering was the other way round and nothing said
    // so, so it was accidental rather than chosen.) Reintroducing an `expireAt` guard
    // here — `if (ctx.cache?.skip && !expireAt)` — is caught by
    // `middleware.trpc.edge-cache-precedence.test.ts`.
    if (ctx.cache?.skip || crawler) reqTTL = 0;
    if (result.ok && ctx.cache?.canCache) {
      const cacheTags = tags?.(input).map((x) => slugit(x));
      if (cacheTags && ctx.req?.url && reqTTL > 0) {
        const recordedFor = await recordTaggedUrl(ctx.req.url, input, cacheTags, ttl, path);
        if (!recordedFor) {
          ctx.cache.canCache = false;
          ctx.cache.edgeTTL = 0;
          ctx.cache.browserTTL = 0;
          return result;
        }
        reqTTL = Math.min(reqTTL, recordedFor);
      }
      ctx.cache.browserTTL = isProd ? Math.min(60, reqTTL) : 0;
      ctx.cache.edgeTTL = reqTTL;
      ctx.cache.staleWhileRevalidate = 30;
      if (cacheTags) ctx.cache.tags = cacheTags;
    }

    return result;
  });
}

export function purgeOnSuccess(tags: string[]) {
  return middleware(async ({ next, path }) => {
    const result = await next();
    // Not awaited: the save returns while the edge refresh runs. If the refresh fails, the
    // cached response stays until its TTL runs out.
    if (result.ok)
      purgeCache({ tags }).catch((error: Error) =>
        logToAxiom(
          { name: 'edge-purge-failed', type: 'error', message: error.message, tags, path },
          'civitai-prod'
        )
      );

    return result;
  });
}

/** `noEdgeCache` for the inputs `when` matches. It mutates `ctx.cache` in place, which the response headers read. */
export function noEdgeCacheWhen(when: (input: Record<string, unknown>) => boolean) {
  return middleware(async ({ next, ctx, getRawInput }) => {
    const input = await getRawInput();
    if (ctx.cache && input && typeof input === 'object' && when(input as Record<string, unknown>)) {
      ctx.cache.edgeTTL = 0;
      ctx.cache.browserTTL = 0;
    }
    return next();
  });
}

export function noEdgeCache(opts?: { authedOnly?: boolean }) {
  const { authedOnly } = opts ?? {};

  return middleware(({ next, ctx }) => {
    if (authedOnly && !ctx.user) return next();

    if (ctx.cache) {
      ctx.cache.edgeTTL = 0;
      ctx.cache.browserTTL = 0;
    }

    return next();
  });
}

export const prodOnly = middleware(({ next }) => {
  if (!isProd) throw new TRPCError({ code: 'FORBIDDEN', message: 'Not available in development' });
  return next();
});

export const applyRequestDomainColor = middleware(async (options) => {
  const { next, ctx } = options;
  // Procedures with a fully-optional input must use `.default({})` (not `.optional()`)
  // so there's an object to stamp the domain onto when the caller sends no input.
  const input = options.input as { domain?: string } | undefined;
  if (input) input.domain = getRequestDomainColor(ctx.req);

  return next();
});

/**
 * Same contract as `applyRequestDomainColor`, but resolves `red` for red-capable
 * hosts — see `getRequestBoardDomainColor`. Use this for anything that has SFW and
 * mature variants of the same content; the plain color walk never yields `red`.
 *
 * Must be `.use()`d BEFORE `cacheIt`, which keys on a hash of the input: a domain
 * stamped afterwards would leave one cache entry shared across every color.
 */
export const applyRequestBoardDomainColor = middleware(async (options) => {
  const { next, ctx } = options;
  const input = options.input as { domain?: string } | undefined;
  if (input) input.domain = getRequestBoardDomainColor(ctx.req);

  return next();
});
