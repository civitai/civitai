/**
 * The pages a crawler's render may be cached for (`~/server/bot-cache/bot-cache`), keyed
 * by page pattern. A leaf with no imports: the proxy reads it on every request, before deciding to
 * load anything else.
 */
export const BOT_CACHE_ROUTES = {
  '/models/[id]/[[...slug]]': 'models',
  '/images/[imageId]': 'images',
  '/posts/[postId]/[[...postSlug]]': 'posts',
  '/articles/[id]/[[...slug]]': 'articles',
  // The profile and its public tabs. Not `manage-categories` (owner only) or `shop/manage`.
  '/user/[username]': 'user',
  '/user/[username]/[list]': 'user',
  '/user/[username]/3d-models': 'user',
  '/user/[username]/achievements': 'user',
  '/user/[username]/articles': 'user',
  '/user/[username]/collections': 'user',
  '/user/[username]/comics': 'user',
  '/user/[username]/images': 'user',
  '/user/[username]/models': 'user',
  '/user/[username]/posts': 'user',
  '/user/[username]/shop': 'user',
  '/user/[username]/sticker-book': 'user',
  '/user/[username]/storylines': 'user',
  '/user/[username]/videos': 'user',
} as const;

export type BotCacheRoutePattern = keyof typeof BOT_CACHE_ROUTES;
export type BotCacheRouteName = (typeof BOT_CACHE_ROUTES)[BotCacheRoutePattern];

/**
 * A request URL (`req.url`: path and query) as the cache sees it, parsed by the WHATWG URL parser:
 * the query is everything after the FIRST `?`, so a second literal `?` stays inside a value. The
 * one parse behind both the cache key (`botCacheKey`) and every query check in `botCacheRefusal`,
 * so a check can never see less of the query than the key does. Next has already stripped a
 * locale prefix from `req.url` at render; the proxy builds the same string from `nextUrl`.
 */
export function botCacheUrl(url: string | undefined) {
  const { pathname, searchParams } = new URL(url ?? '/', 'http://localhost');
  return { pathname, query: searchParams };
}

/*
 * The query params each cacheable page's server render reads: every one is part of the cache key,
 * so a SELF-DECLARED crawler's request carrying any other (or one of these twice) is refused a
 * cacheable render (`botCacheRefusal`: `query-param`). A verified crawler's query is keyed as it
 * comes. It still gets an ordinary render; it is neither served from
 * nor stored in the cache, so junk params cannot fill it. Next's route params (`id`, `slug`,
 * `username`, …) are the path, not the query, and are not listed.
 *
 * Fail-safe in one direction only: a param missing here costs a cached render for URLs that carry
 * it, never a wrong page. A param listed here that the render does not read costs cache memory.
 * Literal lists, not the schemas themselves: this module is read by the proxy on every request and
 * imports nothing. Where each list comes from is noted beside it.
 */

/*
 * The values a SELF-DECLARED crawler's query may carry (`botCacheRefusal`: `query-value`). Its UA
 * is spoofable, so without this one caller could mint an entry per free-text value. Each value
 * must be a short id (1-12 digits) or one enum-like word (a letter, then up to 23 letters or
 * digits: `Newest`, `AllTime`, `true`), and none of the free-text params below may appear at all.
 * What is left (ids and words) is still unbounded in number; the cluster-wide store budget in
 * `bot-cache-origin` bounds it.
 */
export const SELF_DECLARED_QUERY_VALUE = /^(?:[0-9]{1,12}|[A-Za-z][A-Za-z0-9]{0,23})$/;

/** Allowlisted params whose values are free text: never cached for a self-declared crawler. */
export const SELF_DECLARED_FREE_TEXT_PARAMS: readonly string[] = [
  'query',
  'username',
  'user',
  'tag',
  'tagname',
  'returnUrl',
  'jumpTo',
];

/** Comment deep links: `CommentSectionContext` (`~/components/CommentsV3`). */
const COMMENT_PARAMS = ['highlight', 'commentParentType', 'commentParentId'] as const;

/** The profile layout's milestone share card: `ProfileLayout2` reads `milestone` on every tab. */
const PROFILE_PARAMS = ['milestone'] as const;

/** `imagesQueryParamSchema` (`~/components/Image/image-query-params`): the image feed filters. */
const IMAGE_FEED_PARAMS = [
  'baseModels',
  'collectionId',
  'collectionTagId',
  'hubId',
  'hideAutoResources',
  'hideManualResources',
  'followed',
  'newCreators',
  'fromPlatform',
  'hidden',
  'includeBaseModel',
  'jumpTo',
  'limit',
  'modelId',
  'modelVersionId',
  'notPublished',
  'publishedOnly',
  'pendingReviewOnly',
  'period',
  'periodMode',
  'postId',
  'prioritizedUserIds',
  'query',
  'similarTo',
  'reactions',
  'scheduled',
  'section',
  'sort',
  'tags',
  'techniques',
  'tools',
  'types',
  'userId',
  'username',
  'view',
  'withMeta',
  'requiringMeta',
  'remixOfId',
  'includePG13',
  'poiOnly',
  'minorOnly',
  'disablePoi',
  'disableMinor',
  'remixesOnly',
  'nonRemixesOnly',
  'hideChallenges',
] as const;

/** `modelQueryParamSchema` (`~/components/Model/model.utils`, `useModelQueryParams`). */
const MODEL_FEED_PARAMS = [
  'period',
  'periodMode',
  'publishedFrom',
  'publishedTo',
  'sort',
  'query',
  'user',
  'username',
  'tagname',
  'tag',
  'favorites',
  'hidden',
  'archived',
  'followed',
  'newCreators',
  'view',
  'section',
  'collectionId',
  'excludedTagIds',
  'excludedImageTagIds',
  'baseModels',
  'collectionTagId',
  'earlyAccess',
  'paidAccess',
  'hidePaid',
  'onSale',
  'priceMin',
  'priceMax',
  'allowCommercialUse',
  'allowDerivatives',
  'allowNoCredit',
  'types',
  'checkpointType',
  'supportsGeneration',
  'downloadable',
  'status',
  'fileFormats',
  'fromPlatform',
  'availability',
  'disablePoi',
  'disableMinor',
  'isFeatured',
] as const;

/** `postQueryParamSchema` (`~/components/Post/post.utils`, `usePostQueryParams`). */
const POST_FEED_PARAMS = [
  'tags',
  'modelId',
  'modelVersionId',
  'username',
  'view',
  'period',
  'sort',
  'collectionId',
  'section',
  'followed',
  'scheduled',
  'jumpTo',
] as const;

/** `articleQueryParamSchema` (`~/components/Article/article.utils`, `useArticleQueryParams`). */
const ARTICLE_FEED_PARAMS = [
  'tags',
  'view',
  'period',
  'sort',
  'section',
  'favorites',
  'hidden',
  'username',
  'collectionId',
  'followed',
] as const;

export const BOT_CACHE_QUERY_PARAMS: Record<BotCacheRoutePattern, readonly string[]> = {
  // `modelVersionId`: `resolveModelDetailPageData` (`~/server/page-data/model-detail`) and the page
  // pick the shown version from it. (`view` is moderator-only, so not in an anonymous render.)
  '/models/[id]/[[...slug]]': ['modelVersionId', ...COMMENT_PARAMS],
  // The detail view over a filtered feed (`ImageDetailPage` → `parseImageQueryParams`), the
  // storyline chapter (`~/components/Storyline/storyline-mode.utils`), the text slide
  // (`TEXT_SLIDE_PARAM`), `active` and `comments` (`ImageDetailProvider`), the sticker reveal and
  // highlight (`STICKER_REVEAL_PARAM`, `STICKER_HIGHLIGHT_PARAM`, read by `ImageDetail2`).
  '/images/[imageId]': [
    ...IMAGE_FEED_PARAMS,
    'storylineChapter',
    'storylineVia',
    'text',
    'active',
    'comments',
    'stickers',
    'placements',
    ...COMMENT_PARAMS,
  ],
  // `PostDetail`: `text` (the linked text slide) and `dialog` / `returnUrl` (the back link).
  '/posts/[postId]/[[...postSlug]]': ['text', 'dialog', 'returnUrl', ...COMMENT_PARAMS],
  // The article page reads no query of its own for a 200 (`imageId` and a non-canonical slug
  // redirect, and a redirect is never stored).
  '/articles/[id]/[[...slug]]': [...COMMENT_PARAMS],
  '/user/[username]': [...PROFILE_PARAMS],
  // `page`: the follower / following list's page (`[list].tsx`).
  '/user/[username]/[list]': [...PROFILE_PARAMS, 'page'],
  '/user/[username]/3d-models': [...PROFILE_PARAMS],
  '/user/[username]/achievements': [...PROFILE_PARAMS],
  '/user/[username]/articles': [...PROFILE_PARAMS, ...ARTICLE_FEED_PARAMS],
  // `useCollectionQueryParams` (`~/components/Collections/collection.utils`).
  '/user/[username]/collections': [...PROFILE_PARAMS, 'collectionId', 'sort', 'userId'],
  '/user/[username]/comics': [...PROFILE_PARAMS],
  // `UserMediaInfinite` → `useImageQueryParams`.
  '/user/[username]/images': [...PROFILE_PARAMS, ...IMAGE_FEED_PARAMS],
  '/user/[username]/models': [...PROFILE_PARAMS, ...MODEL_FEED_PARAMS],
  '/user/[username]/posts': [...PROFILE_PARAMS, ...POST_FEED_PARAMS],
  '/user/[username]/shop': [...PROFILE_PARAMS],
  // `view`: `sticker-book.tsx`.
  '/user/[username]/sticker-book': [...PROFILE_PARAMS, 'view'],
  '/user/[username]/storylines': [...PROFILE_PARAMS],
  '/user/[username]/videos': [...PROFILE_PARAMS, ...IMAGE_FEED_PARAMS],
};

const staticSegments = (segments: string[]) => segments.filter((s) => !s.startsWith('[')).length;

// Most static segments first, as Next prefers `/user/[username]/models` over `[list]`.
const CANDIDATES = (Object.keys(BOT_CACHE_ROUTES) as BotCacheRoutePattern[])
  .map((pattern) => ({ pattern, segments: pattern.split('/').filter(Boolean) }))
  .sort((a, b) => staticSegments(b.segments) - staticSegments(a.segments));

function matchesPattern(segments: string[], parts: string[]) {
  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (segment.startsWith('[[...')) return true;
    if (i >= parts.length) return false;
    if (!segment.startsWith('[') && segment !== parts[i]) return false;
  }
  return parts.length === segments.length;
}

/**
 * The allowlisted page pattern a URL path most likely renders as, or `null` when it can be none of
 * them: lets the proxy skip the lookup for every other path. Only a guess — it does not know the
 * app's other static pages (`/user/[username]/manage-categories` reads as `[list]`) — so the
 * pattern a stored entry was RENDERED as is what a hit is checked against.
 */
export function botCacheCandidatePattern(pathname: string): BotCacheRoutePattern | null {
  const parts = pathname.split('/').filter(Boolean);
  return CANDIDATES.find(({ segments }) => matchesPattern(segments, parts))?.pattern ?? null;
}
