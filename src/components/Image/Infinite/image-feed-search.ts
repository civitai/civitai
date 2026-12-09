import type { ManipulateType } from 'dayjs';
import dayjs from '~/shared/utils/dayjs';
import type { MediaFilterKey } from '~/components/Image/Filters/media-filter-keys';
import type { ImagesQueryParamSchema } from '~/components/Image/image-query-params';
import { ImageSort } from '~/server/common/enums';
import type {
  ImageSearchUploadSearchInput,
  SemanticImageSearchInput,
} from '~/server/schema/semantic-image-search.schema';
import {
  MAX_SEARCH_MODEL_VERSIONS,
  SEMANTIC_QUERY_MAX_LENGTH,
  SEMANTIC_STEER_MAX_LENGTH,
} from '~/server/schema/semantic-image-search.schema';
import { MetricTimeframe } from '~/shared/utils/prisma/enums';
import { QS } from '~/utils/qs';

// React-free: the /search/images redirect reads it on the server.

// The feed filters the search index cannot apply. While a query is set they are shown greyed and
// ignored, never sent: the index ranks by meaning and carries no tools, techniques, remix or meta
// fields, and the viewer-only views (hidden, followed, own drafts) are not in it. Made on-site and
// Metadata only are applied when hydrating instead.
export const imageFeedSearchUnavailableKeys = [
  'requiringMeta',
  'hidden',
  'scheduled',
  'remixesOnly',
  'nonRemixesOnly',
  'hideChallenges',
  'hideManualResources',
  'hideAutoResources',
  'poiOnly',
  'minorOnly',
  'disablePoi',
  'disableMinor',
  'notPublished',
  'tools',
  'techniques',
  'hatTeams',
  'hatTurfMine',
  'hatTurfExpired',
  'hideTurfHats',
  'hideWornHats',
] as const satisfies readonly MediaFilterKey[];

export const IMAGE_FEED_SEARCH_UNAVAILABLE_REASON =
  'Search ranks images by what they show, so these filters only work on the feed without a query.';

export const imageFeedFilterLabels: Record<
  | (typeof imageFeedSearchUnavailableKeys)[number]
  | 'followed'
  | 'newCreators'
  | 'modelId'
  | 'modelVersionId',
  string
> = {
  // As the Filters menu and the Followed button word them, so a greyed control reads the same.
  requiringMeta: 'Requiring Metadata',
  hidden: 'Hidden',
  scheduled: 'Scheduled',
  remixesOnly: 'Remixes Only',
  nonRemixesOnly: 'Originals Only',
  hideChallenges: 'Hide challenge entries',
  hideManualResources: 'Hide manually-added',
  hideAutoResources: 'Hide auto-detected',
  poiOnly: 'POI',
  minorOnly: 'Minor',
  disablePoi: 'Disable POI',
  disableMinor: 'Disable Minor',
  notPublished: 'Not Published',
  tools: 'Tools',
  techniques: 'Techniques',
  hatTeams: 'Teams',
  hatTurfMine: 'My live hats',
  hatTurfExpired: 'My expired hats',
  hideTurfHats: 'Turf hats',
  hideWornHats: 'Worn hats',
  followed: 'Followed',
  newCreators: 'New & Upcoming',
  // URL-only, from a model page's "view all images" link.
  modelId: 'Model',
  modelVersionId: 'Model version',
};

type FeedFilters = Partial<
  Omit<ImagesQueryParamSchema, 'tools' | 'techniques'> & {
    tools: number[];
    techniques: number[];
    excludedTagIds: number[];
    hatTeams: unknown[];
    hatTurfMine: boolean;
    hatTurfExpired: boolean;
    hideTurfHats: boolean;
    hideWornHats: boolean;
  }
>;

const isActive = (value: unknown) =>
  Array.isArray(value) ? value.length > 0 : value !== undefined && value !== false;

/**
 * The unavailable filters that are switched on, so the feed can say they are being ignored. The
 * index carries the versions an image used but not their model, so `?modelVersionId=` is applied
 * when resource search is on (`resources`) and `?modelId=` never is.
 */
export function ignoredWhileSearching(filters: FeedFilters, { resources = false } = {}) {
  const keys = [
    ...imageFeedSearchUnavailableKeys,
    'followed',
    'newCreators',
    'modelId',
    ...(resources ? [] : (['modelVersionId'] as const)),
  ] as const;
  return keys.filter((key) => isActive(filters[key]));
}

export type ImageFeedSearchSort = 'newest';

export function normalizeFeedQuery(query: string | undefined) {
  const text = query?.replace(/\s+/g, ' ').trim().slice(0, SEMANTIC_QUERY_MAX_LENGTH);
  return text || undefined;
}

// Truncated to the hour so the search's query key, which carries it, holds still between renders.
export function periodStart(period: MetricTimeframe | undefined, now = new Date()) {
  if (!period || period === MetricTimeframe.AllTime) return undefined;
  return dayjs(now)
    .startOf('hour')
    .subtract(1, period.toLowerCase() as ManipulateType)
    .toDate();
}

/**
 * A search starts over all time rather than the feed's saved period (Week by default), which would
 * hide most matches. A period picked during the search stays; the feed gets its saved period back
 * the next time it renders without a search (cleared, or a later visit after leaving mid-search),
 * unless one was picked meanwhile. `savedPeriod` is persisted, so a reload mid-search neither resets
 * a picked period nor loses the one to give back. `write` is what the store's period becomes;
 * null when nothing changes.
 */
export function searchPeriodChange({
  searching,
  wasSearching,
  period,
  savedPeriod,
}: {
  searching: boolean;
  wasSearching: boolean;
  period: MetricTimeframe | undefined;
  savedPeriod: MetricTimeframe | undefined;
}): { write?: MetricTimeframe; savedPeriod: MetricTimeframe | undefined } | null {
  if (searching) {
    if (wasSearching || savedPeriod || !period || period === MetricTimeframe.AllTime) return null;
    return { write: MetricTimeframe.AllTime, savedPeriod: period };
  }
  if (!savedPeriod) return null;
  return (period ?? MetricTimeframe.AllTime) === MetricTimeframe.AllTime
    ? { write: savedPeriod, savedPeriod: undefined }
    : { savedPeriod: undefined };
}

/** The `?excludeOwn=` toggle of a "more like this" search. */
export const parseExcludeOwn = (value: unknown) => value === 'true';

/** The `?modelVersionIds=` the search narrows to: positive ids, distinct, at most the input takes. */
export function parseModelVersionIds(value: unknown) {
  const raw = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : [];
  const ids = raw.map(Number).filter((id) => Number.isInteger(id) && id > 0);
  return [...new Set(ids)].slice(0, MAX_SEARCH_MODEL_VERSIONS);
}

/**
 * The versions a search narrows to: the feed's own `?modelVersionId=` (a model page's "view all
 * images" link), then the picked `?modelVersionIds=`. The feed's comes first so the cap never drops it.
 */
export const searchModelVersionIds = (picked: unknown, feedVersionId: unknown) =>
  parseModelVersionIds([
    ...(feedVersionId ? [feedVersionId] : []),
    ...parseModelVersionIds(picked),
  ]);

/**
 * The route query once the "Made with" picker settles on `ids`: the feed's own version stays in
 * `?modelVersionId=` while it is kept, so the feed still has it once the search is cleared; the rest
 * go to `?modelVersionIds=`.
 */
export function searchResourceQuery<T extends Record<string, unknown>>(
  query: T,
  ids: number[],
  feedVersionId: number | undefined
) {
  const keepsFeedVersion = !!feedVersionId && ids.includes(feedVersionId);
  const picked = ids.filter((id) => id !== feedVersionId);
  return {
    ...query,
    modelVersionId: keepsFeedVersion ? String(feedVersionId) : undefined,
    modelVersionIds: picked.join(',') || undefined,
  };
}

/** The `?similarTo=` image id, when it is one. */
export function parseSimilarTo(value: unknown) {
  const id = Number(first(value as string | string[] | undefined));
  return Number.isInteger(id) && id > 0 ? id : undefined;
}

/** The `?prefer=` tag id ("more like this" steering), when it is one. */
export const parsePrefer = parseSimilarTo;

/** A `?steer=` / `?steerNot=` text, when it is one the search takes. */
export function parseSteerText(value: unknown) {
  const text = first(value as string | string[] | undefined)?.trim();
  return text && text.length <= SEMANTIC_STEER_MAX_LENGTH ? text : undefined;
}

/**
 * The feed's filters as a semantic image search: only what the index can apply. A query searches by
 * text; without one, `imageId` searches for images like that one ("more like this").
 */
export function toSemanticImageSearchInput({
  query,
  imageId,
  filters,
  browsingLevel,
  sort,
  excludeOwn,
  preferTagId,
  steer,
  steerNot,
  modelVersionIds,
  now,
}: {
  query?: string;
  imageId?: number;
  /** "More like this" steering (behind `moreLikeThisSteer`, decided by the caller). */
  preferTagId?: number;
  /** "More like this" steered by text (behind `moreLikeThisText`, decided by the caller). */
  steer?: string;
  steerNot?: string;
  /** Images made with any of these versions (behind `imageSearchResources`, decided by the caller). */
  modelVersionIds?: number[];
  /** "More like this" without the viewer's own images. */
  excludeOwn?: boolean;
  filters: FeedFilters;
  browsingLevel: number;
  sort?: ImageFeedSearchSort;
  now?: Date;
}): SemanticImageSearchInput {
  return {
    query: query || undefined,
    imageId: query ? undefined : imageId,
    excludeOwn: !query && imageId && excludeOwn ? true : undefined,
    preferTagIds: !query && imageId && preferTagId ? [preferTagId] : undefined,
    steerText: !query && imageId && steer ? steer : undefined,
    steerNotText: !query && imageId && steerNot ? steerNot : undefined,
    browsingLevel,
    tagIds: filters.tags?.length ? filters.tags : undefined,
    excludedTagIds: filters.excludedTagIds?.length ? filters.excludedTagIds : undefined,
    baseModels: filters.baseModels?.length ? filters.baseModels : undefined,
    modelVersionIds: modelVersionIds?.length ? modelVersionIds : undefined,
    types: filters.types?.length ? filters.types : undefined,
    usernames: filters.username ? [filters.username] : undefined,
    userIds: filters.userId ? [filters.userId] : undefined,
    postedAfter: periodStart(filters.period, now),
    // "More like this" is always in similarity order.
    sort: query ? sort : undefined,
    fromPlatform: filters.fromPlatform || undefined,
    withMeta: filters.withMeta || undefined,
    limit: 50,
  };
}

/**
 * The upload search's input: the feed's filters as `toSemanticImageSearchInput` gives them, around
 * the dropped image. The upload is the whole query and stays in similarity order, so no text, anchor
 * image, sort or steering goes with it.
 */
export function toSearchUploadSearchInput(
  upload: { uploadId: string; url: string },
  args: Pick<
    Parameters<typeof toSemanticImageSearchInput>[0],
    'filters' | 'browsingLevel' | 'modelVersionIds' | 'now'
  >
): ImageSearchUploadSearchInput {
  const {
    query: _query,
    imageId: _imageId,
    sort: _sort,
    excludeOwn: _excludeOwn,
    preferTagIds: _preferTagIds,
    steerText: _steerText,
    steerNotText: _steerNotText,
    spellcheck: _spellcheck,
    ...filters
  } = toSemanticImageSearchInput(args);
  return { ...filters, uploadId: upload.uploadId, uploadUrl: upload.url };
}

// The `sortBy` values the retired image search page wrote, by the metric each one ranked on.
const legacyImageSorts: [RegExp, ImageSort][] = [
  [/createdAt:asc/i, ImageSort.Oldest],
  [/createdAt/i, ImageSort.Newest],
  [/reactionCount/i, ImageSort.MostReactions],
  [/commentCount/i, ImageSort.MostComments],
  [/collectedCount/i, ImageSort.MostCollected],
];

export const first = (value: string | string[] | undefined) =>
  Array.isArray(value) ? value[0] : value;
export const all = (value: string | string[] | undefined) =>
  value === undefined ? [] : Array.isArray(value) ? value : [value];

/**
 * Where an old `/search/images` URL lands now: the images feed with the query applied. Tag names are
 * resolved by `resolveTags` (at most 20, the search's own cap); a name that matches no tag stays in
 * the query as a word, as `#tag` words do in the search bar, so the redirect never widens the search
 * by dropping it. A sort only survives without a query; with one the feed ranks by match. A
 * `similarTo` ("more like this") is carried over; the feed ignores it once a query is typed.
 */
export async function imageFeedUrlFromLegacySearch(
  params: Record<string, string | string[] | undefined>,
  resolveTags: (names: string[]) => Promise<{ id: number; name: string }[]>
) {
  const tagNames = all(params.tags).filter(Boolean).slice(0, 20);
  const tags = tagNames.length ? await resolveTags(tagNames) : [];
  const known = new Set(tags.map((tag) => tag.name.toLowerCase()));
  const unknownNames = tagNames.filter((name) => !known.has(name.toLowerCase()));
  const query = normalizeFeedQuery(
    [first(params.query), ...unknownNames].filter(Boolean).join(' ')
  );
  const sortBy = first(params.sortBy);
  const similarTo = parseSimilarTo(params.similarTo);
  const sort =
    !query && !similarTo && sortBy
      ? legacyImageSorts.find(([re]) => re.test(sortBy))?.[1]
      : undefined;
  const queryString = QS.stringify({
    query,
    similarTo,
    username: first(params.users),
    baseModels: all(params.baseModel ?? params.baseModels),
    tags: tags.map((tag) => tag.id),
    sort,
  });
  return queryString ? `/images?${queryString}` : '/images';
}
