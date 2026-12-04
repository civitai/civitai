import type { Filter } from 'meilisearch';
import { indexBrowsingLevelClause } from '~/components/Search/search-filters';
import { env } from '~/env/server';
import {
  ARTICLES_SEARCH_INDEX,
  BOUNTIES_SEARCH_INDEX,
  COLLECTIONS_SEARCH_INDEX,
  COMICS_SEARCH_INDEX,
  MODELS_SEARCH_INDEX,
  TOOLS_SEARCH_INDEX,
  USERS_SEARCH_INDEX,
} from '~/server/common/constants';
import { logToAxiom } from '~/server/logging/client';
import { siteSearchKeys } from '~/server/meilisearch/search-key-pair';
import { fetchTimeoutsDisabled } from '~/server/utils/fetch-timeout';
import type { SiteSearchBackend } from '~/server/prom/site-search.metrics';
import { searchBackendOutcome, siteSearchBackendCalls } from '~/server/prom/site-search.metrics';
import type {
  SiteFacetSearchInput,
  SiteMultiSearchInput,
  SiteSearchParams,
} from '~/server/schema/site-search.schema';
import { RETIRED_SEARCH_INDEXES } from '~/server/search-index/retired-indexes';
import { isRatingWithinCap } from '~/shared/utils/rating-cap';
import {
  allBrowsingLevelsFlag,
  effectiveBrowsingCeiling,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import { Flags } from '~/shared/utils/flags';
import { Availability } from '~/shared/utils/prisma/enums';

const SITE_SEARCH_TIMEOUT_MS = 5_000;
// The value the breaker-protected search routes send (e.g. /api/v1/models).
const SITE_SEARCH_RETRY_AFTER_SECONDS = 2;

const searchableIndexes = (retired: readonly string[]) =>
  [
    MODELS_SEARCH_INDEX,
    ARTICLES_SEARCH_INDEX,
    USERS_SEARCH_INDEX,
    COLLECTIONS_SEARCH_INDEX,
    BOUNTIES_SEARCH_INDEX,
    TOOLS_SEARCH_INDEX,
    COMICS_SEARCH_INDEX,
  ].filter((index) => !retired.includes(index));

// The indexes the site's search UI may query, less the retired ones. Anything else is refused.
export const SITE_SEARCH_INDEXES: readonly string[] = searchableIndexes(RETIRED_SEARCH_INDEXES);

export type SiteSearchViewer = {
  userId?: number | null;
  isModerator?: boolean | null;
  /** The most this request may be served; `undefined` where the site caps nothing. */
  browsingLevelCap?: number;
  /**
   * Where the site caps nothing: the signed-in viewer's own level, which collection covers and
   * item images are capped to (a collection's level is its items' combined level, so the doc
   * filter does not reach each picture). `undefined` for moderators and under a cap.
   */
  collectionImageLevel?: number;
  /** Model hits carry their civitai.com face instead of the civitai.red title. */
  showSfwFace: boolean;
};

/**
 * `SiteSearchViewer.collectionImageLevel`: the signed-in, non-moderator viewer's own level where the
 * site caps nothing, and `undefined` where it would change nothing (a viewer on every level).
 */
export function collectionImageLevelFor({
  browsingLevelCap,
  signedIn,
  isModerator,
  viewerBrowsingLevel,
}: {
  browsingLevelCap: number | undefined;
  signedIn: boolean;
  isModerator: boolean | null | undefined;
  viewerBrowsingLevel: number;
}) {
  if (browsingLevelCap !== undefined || !signedIn || isModerator) return undefined;
  const level = effectiveBrowsingCeiling(allBrowsingLevelsFlag, viewerBrowsingLevel);
  return Flags.hasFlag(level, allBrowsingLevelsFlag) ? undefined : level;
}

/** A refusal the site-search endpoint sends as-is, so its message must be safe to show. */
export class SiteSearchError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterSeconds?: number
  ) {
    super(message);
    this.name = 'SiteSearchError';
  }

  /** Meilisearch's error shape, which the browser's search client already understands. */
  toResponseBody() {
    return {
      message: this.message,
      code: this.code,
      type: this.status >= 500 ? 'system' : 'invalid_request',
    };
  }
}

/**
 * `raw` is set only on a passthrough: Meilisearch's 200 body, unparsed, to be sent as-is with a
 * JSON content type. `body` is then undefined.
 */
export type SiteSearchResponse = { status: number; body: unknown; raw?: Buffer };

/**
 * A search call and the backend's 200 body, as bytes: what the feed-go shadow sampler mirrors so the
 * Go port can reshape the same answer (apps/feed-go DESIGN.md §18).
 */
export type SiteSearchUpstream = { path: string; request: string; response: Buffer };

/**
 * Passthrough is asked for by the caller (the `site-search-passthrough` switch) and granted only
 * where `hitsNeedShaping` says no hit of the response would be changed for this viewer.
 * `onUpstream`, set only for a request the feed-go shadow sampled, is told the call and the backend's
 * 200 body; the body is then read as bytes and parsed as `res.json()` parses it, so the answer is
 * the same either way.
 */
export type SiteSearchOptions = {
  passthrough?: boolean;
  onUpstream?: (upstream: SiteSearchUpstream) => void;
};

/**
 * The clauses every query on `indexUid` is held to, on top of whatever the client sends.
 * Moderators skip the POI and privacy rules but not the site's browsing-level cap.
 */
export function viewerSearchClauses(indexUid: string, viewer: SiteSearchViewer): string[] {
  const clauses: string[] = [];

  if (!viewer.isModerator) {
    const userId = Number(viewer.userId);
    const own = Number.isInteger(userId) && userId > 0 ? ` OR user.id = ${userId}` : '';
    if (indexUid === MODELS_SEARCH_INDEX)
      clauses.push(`poi != true${own}`, `availability != ${Availability.Private}${own}`);
  }

  if (viewer.browsingLevelCap !== undefined) {
    const clause = indexBrowsingLevelClause(indexUid, viewer.browsingLevelCap);
    if (clause) clauses.push(clause);
  }

  return clauses;
}

/**
 * ANDs the viewer's clauses onto the client's filter. The array form matters: Meilisearch parses
 * each element on its own, so no client string can close a parenthesis and OR its way past them.
 */
export function withViewerClauses(filter: Filter | undefined, clauses: string[]) {
  if (!clauses.length) return filter;
  const clientFilter = filter === undefined ? [] : typeof filter === 'string' ? [filter] : filter;
  return [...clientFilter.filter((part) => part !== ''), ...clauses];
}

type ModelHit = Record<string, unknown> & {
  name?: unknown;
  sfwName?: unknown;
  images?: unknown;
  _formatted?: Record<string, unknown>;
};

type RatedImage = { id?: unknown; nsfwLevel?: unknown };

/**
 * Drops the images the site may not serve; the hit-level cap does not reach them. Under a cap, a
 * value that is not a list is dropped whole, since its ratings cannot be read.
 */
function capImages(images: unknown, browsingLevelCap: number | undefined) {
  if (browsingLevelCap === undefined) return images;
  if (!Array.isArray(images)) return [];
  return images.filter((image: RatedImage) =>
    isRatingWithinCap(image?.nsfwLevel, browsingLevelCap)
  );
}

/**
 * The highlight copy's images that the hit itself kept. The copy's values are shaped by the
 * request's highlight and crop options, so its own ratings are not read; Meilisearch also sends
 * its numbers as strings.
 */
function keepCopiesOf(copies: unknown, kept: unknown) {
  if (!Array.isArray(copies)) return [];
  const keptIds = new Set(
    (Array.isArray(kept) ? (kept as RatedImage[]) : [])
      .filter((image) => image?.id != null)
      .map((image) => String(image.id))
  );
  return (copies as RatedImage[]).filter(
    (image) => image?.id != null && keptIds.has(String(image.id))
  );
}

/**
 * One payload per site: a viewer who gets the civitai.com face receives it as the hit's `name`,
 * nobody receives the other site's title alongside the one they are shown, and a capped site
 * receives no image above its cap.
 */
export function shapeModelHit(
  hit: ModelHit,
  viewer: Pick<SiteSearchViewer, 'showSfwFace' | 'browsingLevelCap'>
) {
  const { sfwName, ...rest } = hit;
  const useFace = viewer.showSfwFace && typeof sfwName === 'string' && sfwName.length > 0;
  // Only where the caller asked for the title: `sfwName` is fetched for every models query, so
  // its presence says nothing about whether `name` was wanted.
  if (useFace && 'name' in rest) rest.name = sfwName;
  if ('images' in rest) rest.images = capImages(rest.images, viewer.browsingLevelCap);

  if (rest._formatted) {
    const { sfwName: formattedSfwName, ...formatted } = rest._formatted;
    if (useFace && 'name' in formatted) formatted.name = formattedSfwName ?? sfwName;
    if ('images' in formatted && viewer.browsingLevelCap !== undefined)
      formatted.images = keepCopiesOf(formatted.images, rest.images);
    rest._formatted = formatted;
  }
  return rest;
}

export type ComicHit = Record<string, unknown> & {
  coverImageNsfwLevel?: unknown;
  _formatted?: Record<string, unknown>;
};

/**
 * A capped site gets a cover only when every level it carries is inside the cap, stricter than
 * model images (any overlap). An unrated cover counts as outside.
 */
export function shapeComicHit(hit: ComicHit, browsingLevelCap: number | undefined) {
  if (browsingLevelCap === undefined) return hit;
  const level = Number(hit.coverImageNsfwLevel) || 0;
  if (level > 0 && (level & ~browsingLevelCap) === 0) return hit;

  const { coverImageUrl: _url, ...rest } = hit;
  if (rest._formatted) {
    const { coverImageUrl: _formattedUrl, ...formatted } = rest._formatted;
    rest._formatted = formatted;
  }
  return rest;
}

type BountyHit = Record<string, unknown> & { _formatted?: Record<string, unknown> };

/**
 * A bounty's own level is its images' combined level, which passes the cap when any one image
 * does, so each image is capped here.
 */
function shapeBountyHit(hit: BountyHit, browsingLevelCap: number | undefined): BountyHit {
  if (browsingLevelCap === undefined) return hit;
  const shaped: BountyHit = { ...hit };
  if ('images' in shaped) shaped.images = capImages(shaped.images, browsingLevelCap);
  if (shaped._formatted && 'images' in shaped._formatted)
    shaped._formatted = {
      ...shaped._formatted,
      images: keepCopiesOf(shaped._formatted.images, shaped.images),
    };
  return shaped;
}

type CollectionHit = Record<string, unknown> & { _formatted?: Record<string, unknown> };

/**
 * A collection's own level is its items' combined level, which passes the cap when any one item
 * does, so its cover and item images are capped here. `srcs` carry no rating, so a capped site
 * gets none.
 */
function shapeCollectionHit(
  hit: CollectionHit,
  browsingLevelCap: number | undefined,
  { keepSrcs = false }: { keepSrcs?: boolean } = {}
): CollectionHit {
  if (browsingLevelCap === undefined) return hit;
  const { srcs, ...shaped }: CollectionHit = { ...hit };
  if (keepSrcs && srcs !== undefined) shaped.srcs = srcs;
  if ('images' in shaped) shaped.images = capImages(shaped.images, browsingLevelCap);
  const cover = shaped.image as RatedImage | null | undefined;
  const coverKept = !!cover && isRatingWithinCap(cover.nsfwLevel, browsingLevelCap);
  if ('image' in shaped && cover) shaped.image = coverKept ? cover : null;
  if (shaped._formatted) {
    const { srcs: formattedSrcs, ...formatted } = shaped._formatted;
    if (keepSrcs && formattedSrcs !== undefined) formatted.srcs = formattedSrcs;
    if ('images' in formatted) formatted.images = keepCopiesOf(formatted.images, shaped.images);
    if ('image' in formatted && formatted.image && !coverKept) formatted.image = null;
    shaped._formatted = formatted;
  }
  return shaped;
}

/**
 * Whether `shapeHits` can change a hit of `indexUid` for this viewer. Model hits always can (their
 * `sfwName` is never sent); comic, bounty, collection, article and user hits only under a
 * browsing-level cap; every other index never. `shapeHits` itself returns early on `false`, so this is the one rule
 * both it and the passthrough decision read: a response is passed through unparsed only where
 * shaping it would have been a no-op.
 */
export function hitsNeedShaping(
  indexUid: string | undefined,
  viewer: Pick<SiteSearchViewer, 'browsingLevelCap' | 'collectionImageLevel'>
) {
  if (indexUid === MODELS_SEARCH_INDEX) return true;
  if (indexUid === COLLECTIONS_SEARCH_INDEX)
    return viewer.browsingLevelCap !== undefined || viewer.collectionImageLevel !== undefined;
  if (
    indexUid === COMICS_SEARCH_INDEX ||
    indexUid === BOUNTIES_SEARCH_INDEX ||
    indexUid === ARTICLES_SEARCH_INDEX ||
    indexUid === USERS_SEARCH_INDEX
  )
    return viewer.browsingLevelCap !== undefined;
  return false;
}

type AvatarHit = Record<string, unknown> & { _formatted?: Record<string, unknown> };

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * The caller shapes what a hit carries (`attributesToRetrieve`, highlight and crop), so the
 * picture's rating is read from the hit itself, never the copy, and a missing or unreadable one
 * fails closed. `image` has no rating and is never sent. A users hit is the user itself.
 */
function capHitAvatar(indexUid: string | undefined, hit: AvatarHit, cap: number): AvatarHit {
  const userOf = (doc: Record<string, unknown>) =>
    indexUid === USERS_SEARCH_INDEX ? doc : doc.user;
  const picture = (holder: unknown) => (isRecord(holder) ? holder.profilePicture : undefined);
  const raw = picture(userOf(hit));
  const kept = isRecord(raw) && isRatingWithinCap(raw.nsfwLevel, cap);
  const capHolder = (holder: unknown) =>
    isRecord(holder)
      ? { ...holder, image: null, profilePicture: kept ? holder.profilePicture : null }
      : holder;
  const capDoc = (doc: Record<string, unknown>) =>
    indexUid === USERS_SEARCH_INDEX
      ? (capHolder(doc) as Record<string, unknown>)
      : 'user' in doc
      ? { ...doc, user: capHolder(doc.user) }
      : doc;
  const shaped = capDoc(hit) as AvatarHit;
  if (isRecord(hit._formatted)) shaped._formatted = capDoc(hit._formatted);
  return shaped;
}

const AVATAR_INDEXES = [
  MODELS_SEARCH_INDEX,
  ARTICLES_SEARCH_INDEX,
  BOUNTIES_SEARCH_INDEX,
  COLLECTIONS_SEARCH_INDEX,
  COMICS_SEARCH_INDEX,
  USERS_SEARCH_INDEX,
];

function shapeHits(indexUid: string | undefined, hits: unknown, viewer: SiteSearchViewer) {
  if (!hitsNeedShaping(indexUid, viewer)) return hits;
  const cap = viewer.browsingLevelCap;
  const capped =
    cap !== undefined ||
    (indexUid === COLLECTIONS_SEARCH_INDEX && viewer.collectionImageLevel !== undefined);
  if (!Array.isArray(hits)) return capped ? [] : hits;
  if (cap === undefined || !indexUid || !AVATAR_INDEXES.includes(indexUid))
    return shapeIndexHits(indexUid, hits, viewer);
  const shaped = shapeIndexHits(indexUid, hits, viewer);
  if (!Array.isArray(shaped)) return shaped;
  return shaped.map((hit: AvatarHit) => (isRecord(hit) ? capHitAvatar(indexUid, hit, cap) : hit));
}

function shapeIndexHits(indexUid: string | undefined, hits: unknown, viewer: SiteSearchViewer) {
  if (!Array.isArray(hits)) return hits;
  if (indexUid === MODELS_SEARCH_INDEX)
    return hits.map((hit: ModelHit) => shapeModelHit(hit, viewer));
  if (indexUid === COMICS_SEARCH_INDEX)
    return hits.map((hit: ComicHit) => shapeComicHit(hit, viewer.browsingLevelCap));
  if (indexUid === BOUNTIES_SEARCH_INDEX)
    return hits.map((hit: BountyHit) => shapeBountyHit(hit, viewer.browsingLevelCap));
  if (indexUid === COLLECTIONS_SEARCH_INDEX)
    return hits.map((hit: CollectionHit) =>
      viewer.browsingLevelCap !== undefined
        ? shapeCollectionHit(hit, viewer.browsingLevelCap)
        : shapeCollectionHit(hit, viewer.collectionImageLevel, {
            // The index keeps a src only for an SFW article cover (collectionItemCoversSql's
            // srcImageLevels), so a viewer on every SFW level may have it.
            keepSrcs:
              viewer.collectionImageLevel !== undefined &&
              Flags.hasFlag(viewer.collectionImageLevel, sfwBrowsingLevelsFlag),
          })
    );
  return hits;
}

function assertSiteSearchIndex(indexUid: string) {
  if (!SITE_SEARCH_INDEXES.includes(indexUid))
    throw new SiteSearchError(
      403,
      'index_not_accessible',
      `Index \`${indexUid}\` is not searchable`
    );
}

/**
 * The attributes a hit is fetched with. A model hit can only be shown under its civitai.com face if
 * it arrives with `sfwName`, and the caller chooses what a hit carries, so a models query that lists
 * its attributes always gets `sfwName` added. `shapeModelHit` removes it again, so the caller's
 * response holds exactly the attributes it listed.
 */
function attributesToFetch(indexUid: string, attributes: string[] | undefined) {
  if (indexUid !== MODELS_SEARCH_INDEX || attributes === undefined) return attributes;
  if (attributes.includes('sfwName') || attributes.includes('*')) return attributes;
  return [...attributes, 'sfwName'];
}

function withViewer<T extends { filter?: Filter; attributesToRetrieve?: string[] }>(
  indexUid: string,
  params: T,
  viewer: SiteSearchViewer
): T {
  const shaped: T = {
    ...params,
    filter: withViewerClauses(params.filter, viewerSearchClauses(indexUid, viewer)),
  };
  if (params.attributesToRetrieve !== undefined)
    shaped.attributesToRetrieve = attributesToFetch(indexUid, params.attributesToRetrieve);
  return shaped;
}

const searchUnavailable = () =>
  new SiteSearchError(
    503,
    'search_unavailable',
    'Search is temporarily unavailable',
    SITE_SEARCH_RETRY_AFTER_SECONDS
  );

const isJsonWhitespace = (byte: number) =>
  byte === 0x20 || byte === 0x09 || byte === 0x0a || byte === 0x0d;

/**
 * The body as bytes, or undefined if unreadable or not `{...}`. The bracket check only catches an
 * empty or cut-off body; a cut after an inner `}` relies on arrayBuffer() rejecting.
 */
async function readJsonObjectBytes(res: Response): Promise<Buffer | undefined> {
  let bytes: Buffer;
  try {
    bytes = Buffer.from(await res.arrayBuffer());
  } catch {
    return undefined;
  }
  let start = 0;
  let end = bytes.length - 1;
  while (start <= end && isJsonWhitespace(bytes[start])) start++;
  while (end >= start && isJsonWhitespace(bytes[end])) end--;
  if (start >= end || bytes[start] !== 0x7b || bytes[end] !== 0x7d) return undefined;
  return bytes;
}

/** `res.json()`'s parse of bytes already read: UTF-8 (a BOM dropped), JSON.parse; undefined on failure. */
function parseJsonBytes(bytes: Buffer): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return undefined;
  }
}

/**
 * The bound on the internal address's time to response headers. Not a connect timeout (fetch has
 * none): it covers connecting plus the backend's own work up to its first byte, so a query that
 * slow is retried on the public host, and the backend runs it twice. Cleared once headers arrive,
 * so it never cuts a body read. Dropped, with the retry it triggers, by the
 * `outbound-fetch-timeouts-off` switch (fetchTimeoutsDisabled), for a backend slow enough to make
 * those retries costly.
 */
const INTERNAL_HEADERS_TIMEOUT_MS = 1_000;

/** One call to one backend, counted in siteSearchBackendCalls. Throws when no response came. */
async function fetchSearchBackend(
  url: string,
  request: string,
  apiKey: string | undefined,
  backend: SiteSearchBackend,
  headersTimeoutMs?: number
): Promise<Response> {
  const headersDeadline = new AbortController();
  const timer =
    headersTimeoutMs === undefined || fetchTimeoutsDisabled()
      ? undefined
      : setTimeout(
          () => headersDeadline.abort(new DOMException('No response headers', 'TimeoutError')),
          headersTimeoutMs
        );
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: request,
      signal: AbortSignal.any([
        AbortSignal.timeout(SITE_SEARCH_TIMEOUT_MS),
        headersDeadline.signal,
      ]),
    });
    siteSearchBackendCalls.inc({ backend, outcome: searchBackendOutcome(res.status) });
    return res;
  } catch (error) {
    const timedOut = (error as Error)?.name === 'TimeoutError';
    siteSearchBackendCalls.inc({ backend, outcome: timedOut ? 'timeout' : 'error' });
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * POSTs to Meilisearch with the server's search key. A 4xx that rejects the query is returned
 * as-is so the client can tell a bad filter from an outage. An unreachable, timed-out or 5xx
 * backend is a retryable 503. A refused key (401/403) is a 502 with no Retry-After: retrying
 * cannot fix our own credentials. With `passthrough`, a 200 comes back as `raw` bytes, unparsed
 * (`readJsonObjectBytes`); every other status is parsed exactly as without it.
 */
async function postToSearch(
  path: string,
  body: unknown,
  { passthrough = false, onUpstream }: SiteSearchOptions = {}
): Promise<SiteSearchResponse> {
  const internalHost = env.SEARCH_INTERNAL_HOST;
  const publicHost = env.NEXT_PUBLIC_SEARCH_HOST;
  const keys = siteSearchKeys();
  if (!internalHost && !publicHost)
    throw new SiteSearchError(503, 'search_unavailable', 'Search is not configured');

  const request = JSON.stringify(body);
  const send = async (apiKey: string | undefined): Promise<Response> => {
    const call = (host: string, backend: SiteSearchBackend, headersTimeoutMs?: number) =>
      fetchSearchBackend(`${host}${path}`, request, apiKey, backend, headersTimeoutMs);
    try {
      if (!internalHost) return await call(publicHost as string, 'public');
      if (!publicHost) return await call(internalHost, 'internal');
      // SEARCH_INTERNAL_HOST is the same backend by a server-only address (browsers keep the public
      // one). With no response from it inside INTERNAL_HEADERS_TIMEOUT_MS, or any error before one,
      // the call is retried once on the public host. A response of any status is final: both
      // addresses reach the same backend, so the public one would answer the same.
      try {
        return await call(internalHost, 'internal', INTERNAL_HEADERS_TIMEOUT_MS);
      } catch {
        return await call(publicHost, 'public');
      }
    } catch (error) {
      // The cause can name the search host, so it is logged, never sent.
      logToAxiom({
        type: 'error',
        name: 'site-search',
        message: 'Search backend unreachable',
        cause: (error as Error).message,
        path,
      });
      throw searchUnavailable();
    }
  };

  const apiKey = keys.key;
  let res = await send(apiKey);
  // Every 401/403 is skipped, even one without invalid_api_key, so the body is not parsed here: such
  // an answer just does not re-arm the both-refused log.
  if (res.status < 500 && res.status !== 401 && res.status !== 403) keys.accepted(apiKey);
  if (keys.rotating && (res.status === 401 || res.status === 403)) {
    // A key the backend no longer knows: resent once with the other one (search-key-pair.ts).
    const refusalCode = (r: Response) =>
      r
        .clone()
        .json()
        .then((refusal: { code?: unknown } | undefined) => refusal?.code)
        .catch(() => undefined);
    const retry = keys.retryKey(apiKey, res.status, await refusalCode(res));
    if (retry !== undefined) {
      res = await send(retry);
      // Only a refusal's code matters, so a 2xx body is not parsed twice.
      const code = res.status === 401 || res.status === 403 ? await refusalCode(res) : undefined;
      keys.resent(retry, res.status, code);
    }
  }

  let responseBody: unknown;
  if (passthrough && res.status === 200) {
    const raw = await readJsonObjectBytes(res);
    if (raw) {
      onUpstream?.({ path, request, response: raw });
      return { status: 200, body: undefined, raw };
    }
    // not a JSON object: falls through to the failure handling below
  } else if (onUpstream && res.status === 200) {
    const bytes = await res.arrayBuffer().then(
      (buffer) => Buffer.from(buffer),
      () => undefined
    );
    responseBody = bytes ? parseJsonBytes(bytes) : undefined;
    if (bytes && responseBody !== undefined) onUpstream({ path, request, response: bytes });
  } else {
    responseBody = await res.json().catch(() => undefined);
  }
  if (
    (res.ok && responseBody !== undefined) ||
    (res.status >= 400 && res.status < 500 && ![401, 403].includes(res.status))
  )
    return { status: res.status, body: responseBody };

  logToAxiom({
    type: 'error',
    name: 'site-search',
    message: 'Search backend refused or failed a site search',
    status: res.status,
    code: (responseBody as { code?: string } | undefined)?.code,
    path,
  });
  if (res.status >= 500) throw searchUnavailable();
  throw new SiteSearchError(502, 'search_unavailable', 'Search is temporarily unavailable');
}

export async function siteMultiSearch(
  input: SiteMultiSearchInput,
  viewer: SiteSearchViewer,
  options: SiteSearchOptions = {}
): Promise<SiteSearchResponse> {
  for (const query of input.queries) assertSiteSearchIndex(query.indexUid);

  // Each result answers the query at its position, so the queries say which hits get shaped.
  const passthrough =
    !!options.passthrough &&
    !input.queries.some((query) => hitsNeedShaping(query.indexUid, viewer));
  const response = await postToSearch(
    '/multi-search',
    { queries: input.queries.map((query) => withViewer(query.indexUid, query, viewer)) },
    { passthrough, onUpstream: options.onUpstream }
  );
  if (response.status !== 200 || response.raw) return response;

  const body = response.body as { results?: { indexUid?: string; hits?: unknown }[] };
  return {
    status: 200,
    body: {
      ...body,
      results: body.results?.map((result, i) => ({
        ...result,
        hits: shapeHits(result.indexUid ?? input.queries[i]?.indexUid, result.hits, viewer),
      })),
    },
  };
}

export async function siteIndexSearch(
  indexUid: string,
  params: SiteSearchParams,
  viewer: SiteSearchViewer,
  options: SiteSearchOptions = {}
): Promise<SiteSearchResponse> {
  assertSiteSearchIndex(indexUid);

  const response = await postToSearch(
    `/indexes/${indexUid}/search`,
    withViewer(indexUid, params, viewer),
    {
      passthrough: !!options.passthrough && !hitsNeedShaping(indexUid, viewer),
      onUpstream: options.onUpstream,
    }
  );
  if (response.status !== 200 || response.raw) return response;

  const body = response.body as { hits?: unknown };
  return { status: 200, body: { ...body, hits: shapeHits(indexUid, body.hits, viewer) } };
}

export async function siteFacetSearch(
  indexUid: string,
  params: SiteFacetSearchInput,
  viewer: SiteSearchViewer,
  options: SiteSearchOptions = {}
): Promise<SiteSearchResponse> {
  assertSiteSearchIndex(indexUid);
  // Facet values carry no hits, so nothing in this response is ever shaped.
  return postToSearch(`/indexes/${indexUid}/facet-search`, withViewer(indexUid, params, viewer), {
    passthrough: !!options.passthrough,
    onUpstream: options.onUpstream,
  });
}
