import { Prisma } from '@prisma/client';
import { TRPCError } from '@trpc/server';
import { allBrowsingLevelsFlag, browsingLevels } from '~/shared/constants/browsingLevel.constants';
import { NsfwLevel } from '~/server/common/enums';
import { IMAGE_SIMILAR_LIMIT } from '~/server/schema/semantic-image-search.schema';
import type { SemanticImageSearchInput } from '~/server/schema/semantic-image-search.schema';
import { getInfiniteImagesSchema } from '~/server/schema/image.schema';
import { dbRead } from '~/server/db/client';
import { getAllImages } from '~/server/services/image.service';
import { semanticImageCsamFlaggedText } from '~/server/services/semantic-image-flags.sql';
import { getAllHiddenForUser } from '~/server/services/user-preferences.service';
import { getBlockedBrowsingTags, getBrowsingSettingAddons } from '~/server/services/system-cache';
import { stripBlockedTagIds } from '~/server/utils/blocked-browsing-tags';
import { isMoreLikeThisRefused } from '~/shared/utils/more-like-this';
import { ImageSort } from '~/server/common/enums';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import {
  anchorBrowsingLevel,
  beginSemanticAudit,
  isNonModClampOn,
  makeRefusalOf,
  type QueryRefusal,
  type QueryTracker,
  queryVerdictLevel,
  refusedTextCandidates,
  resolveSemanticBrowsingLevel,
  searchViewer,
} from '~/server/services/semantic-query-guard';
import { withCandidateCache } from '~/server/services/semantic-candidate-cache';
import type {
  RefusedCandidates,
  RefusedSearchPath,
} from '~/server/services/semantic-search-audit.service';
import { semanticSearchStage } from '~/server/metrics/semantic-search.metrics';
import { resolveBrowsingSettingsAddons } from '~/shared/constants/browsing-settings-addons';
import { Flags } from '~/shared/utils/flags';
import { MediaType } from '~/shared/utils/prisma/enums';
import type { DomainColor } from '~/shared/utils/prisma/enums';
import type { SessionUser } from '~/types/session';
import {
  collectPage,
  resolveTagIds,
  resolveTags,
  resolveUserIds,
  isSteered,
  searchServiceSource,
  withPreferredTagFirst,
  withTagMatchesFirst,
  type CandidateFilter,
  type CandidateSource,
  type Hydrate,
  type SearchQuery,
  viewerExcludedUserIds,
} from '~/server/services/semantic-search-client';

/** The search service's collections of Image rows: stills and clips are embedded apart. */
type MediaCollection = 'images' | 'videos';
// A song is an Image row (`audio`); image search serves none, even to a viewer who may see songs.
const IMAGE_SEARCH_TYPES = [MediaType.image, MediaType.video];

type HydratedImage = Awaited<ReturnType<typeof getAllImages>>['items'][number];

const searchServiceCandidates: Record<MediaCollection, CandidateSource> = {
  images: searchServiceSource('images', { notFoundMessage: 'Image not found' }),
  videos: searchServiceSource('videos', { notFoundMessage: 'Video not found' }),
};

/** `items` without images under CSAM review or blocked as CSAM, for every viewer, moderators included. */
async function withoutCsamFlaggedImages<T extends { id: number }>(items: T[]) {
  if (!items.length) return items;
  const flagged = await dbRead.$queryRaw<{ id: number }[]>`
    SELECT i.id FROM "Image" i
    WHERE i.id = ANY(${items.map((item) => item.id)}::int[])
      AND ${Prisma.raw(semanticImageCsamFlaggedText('i'))}`;
  if (!flagged.length) return items;
  const flaggedIds = new Set(flagged.map((row) => row.id));
  return items.filter((item) => !flaggedIds.has(item.id));
}

const emptyPage = () => ({
  items: [],
  nextCursor: undefined,
  correctedQuery: undefined,
  refused: false as boolean,
});

export async function searchSemanticImages({
  input,
  user: sessionUser,
  asModerator = false,
  asOwner = false,
  domain,
  track,
  collection = 'images',
  candidateSource = searchServiceCandidates[collection],
  refuseNarrowing = false,
  tagMatchesFirst = false,
  uploadAnchor,
  servableBrowsingLevels = allBrowsingLevelsFlag,
}: {
  input: SemanticImageSearchInput;
  // Signed out: the site defaults for hidden tags and browsing add-ons.
  user?: SessionUser;
  /** The request's views (`credentialViews`): without them the search reads as a plain viewer. */
  asModerator?: boolean;
  asOwner?: boolean;
  domain?: DomainColor;
  track?: QueryTracker;
  /** `videos`: the clip index; hydration then returns videos only. */
  collection?: MediaCollection;
  candidateSource?: CandidateSource;
  /** A verdict that would narrow the level refuses instead (the showcase picker's own images). */
  refuseNarrowing?: boolean;
  /** A query that names a tag ranks the images carrying it first (the showcase picker). */
  tagMatchesFirst?: boolean;
  /**
   * Search by uploaded image: the upload's scanned level and the URL to embed, from an upload that
   * passed the scan gate. Replaces `imageId` and `query`.
   */
  uploadAnchor?: { nsfwLevel: number; imageUrl: string };
  /** Every level this request may be served (`requestServableLevels`). */
  servableBrowsingLevels?: number;
}) {
  const user = searchViewer(sessionUser, asModerator);
  const clamp = await isNonModClampOn(user);
  let browsingLevel = resolveSemanticBrowsingLevel(input.browsingLevel, user, clamp);
  // Image hydration serves no Blocked level to anyone, so in the index gate it only wastes slots.
  if (collection !== 'videos' || !user?.isModerator) {
    browsingLevel = Flags.removeFlag(browsingLevel, NsfwLevel.Blocked);
    if (!browsingLevel) return emptyPage();
  }

  const [hidden, addonData, blockedTags, namedUserIds, namedTagIds] = await Promise.all([
    getAllHiddenForUser({ userId: user?.id }),
    getBrowsingSettingAddons(),
    getBlockedBrowsingTags(),
    input.usernames?.length ? resolveUserIds(input.usernames) : undefined,
    input.tagNames?.length ? resolveTagIds(input.tagNames) : undefined,
  ]);
  // The feed's user and a typed @user are two filters, so both must hold.
  const userIds =
    namedUserIds && input.userIds?.length
      ? namedUserIds.filter((id) => input.userIds?.includes(id))
      : namedUserIds ?? (input.userIds?.length ? input.userIds : undefined);
  if (userIds && !userIds.length) return emptyPage();
  // As the image feed: a tag that cannot be browsed is dropped, and a filter of only such tags is empty.
  // A named tag that does not exist can match nothing.
  if (namedTagIds && namedTagIds.length < new Set(input.tagNames).size) return emptyPage();
  const strip = stripBlockedTagIds(
    [...new Set([...(input.tagIds ?? []), ...(namedTagIds ?? [])])],
    blockedTags.map((t) => t.id)
  );
  if (strip.emptyResult) return emptyPage();
  const tagIds = strip.tagIds;
  // The feed applies these in the browser; here they are applied server-side.
  const addonsFor = (level: number) =>
    resolveBrowsingSettingsAddons(addonData, level, { isModerator: user?.isModerator });
  let addons = addonsFor(browsingLevel);
  const audit = beginSemanticAudit({
    index: collection,
    viewer: user,
    query: input.query ?? input.steerText,
    negativeQuery: input.steerNotText,
    firstPage: !input.cursor,
  });
  const refusalOf = makeRefusalOf({
    index: `${collection}_semantic`,
    track,
    context: () => ({
      // With refuseNarrowing the verdict is taken at one level, whatever level is asked for.
      browsingLevel: refuseNarrowing ? allBrowsingLevelsFlag : browsingLevel,
      disablePoi: addons.disablePoi,
      isModerator: user?.isModerator,
    }),
    audit,
  });
  const refusal = input.query ? await refusalOf(input.query, 'query') : false;
  // Steer texts are searched text: judged as a query is, and a refused "less of" refuses too.
  const steerRefusals = [
    input.steerText ? await refusalOf(input.steerText, 'steer') : false,
    input.steerNotText ? await refusalOf(input.steerNotText, 'steer_not') : false,
  ];
  const wordVerdicts = [refusal, ...steerRefusals];
  const levelOf = (verdict: QueryRefusal) =>
    queryVerdictLevel(verdict, browsingLevel, user?.isModerator);
  const steerRefused = steerRefusals.some((verdict) => levelOf(verdict) === 'refuse');
  // The strictest verdict wins: a refusal, else a narrowing (every narrowing is the same level).
  const verdictLevel = wordVerdicts
    .map(levelOf)
    .reduce((strictest, next) =>
      strictest === 'refuse' || next === 'refuse'
        ? 'refuse'
        : strictest !== browsingLevel
        ? strictest
        : next
    );
  const queryRefused = verdictLevel === 'refuse' || (refuseNarrowing && wordVerdicts.some(Boolean));
  const refusedPath: RefusedSearchPath =
    verdictLevel !== 'refuse'
      ? 'refused_own_images'
      : steerRefused
      ? 'refused_steer'
      : 'refused_query';
  if (!queryRefused && verdictLevel !== browsingLevel) {
    browsingLevel = verdictLevel;
    addons = addonsFor(browsingLevel);
  }
  const excludedUserIds = viewerExcludedUserIds(hidden);
  const hiddenTagIds = hidden.hiddenTags.filter((x) => x.hidden).map((x) => x.id);
  const viewerExcludedTagIds = [...new Set([...addons.excludedTagIds, ...hiddenTagIds])];
  const excludedTagIds = [...new Set([...(input.excludedTagIds ?? []), ...viewerExcludedTagIds])];
  // As applyUserPreferences: an image hidden through a tag vote counts only while that tag is hidden.
  const excludedImageIds = hidden.hiddenImages
    .filter((x) => !x.tagId || hiddenTagIds.includes(x.tagId))
    .map((x) => x.id);

  // The feed's own fetch path decides visibility (publish state, privacy, blocks, moderation,
  // browsing level, hidden users and tags); Qdrant only proposes candidates.
  const fetchVisible = async (
    ids: number[],
    level: number,
    filters: {
      tags?: number[];
      excludedTagIds: number[];
      fromPlatform?: boolean;
      withMeta?: boolean;
      // Users left out of these results only.
      alsoExcludedUserIds?: number[];
    }
  ) => {
    const { alsoExcludedUserIds = [], ...feedFilters } = filters;
    const { items } = await getAllImages({
      ...getInfiniteImagesSchema.parse({
        ids,
        limit: ids.length,
        sort: ImageSort.Newest,
        browsingLevel: level,
        ...feedFilters,
        types: collection === 'videos' ? [MediaType.video] : IMAGE_SEARCH_TYPES,
        excludedUserIds: [...excludedUserIds, ...alsoExcludedUserIds],
        disablePoi: addons.disablePoi,
        disableMinor: addons.disableMinor,
        include: input.includeProfilePictures
          ? ['cosmetics', 'tagIds', 'profilePictures']
          : ['cosmetics', 'tagIds'],
      }),
      user,
      asModerator,
      asOwner,
      domain,
      headers: { src: 'semanticImageSearch' },
    });
    return withoutCsamFlaggedImages(items);
  };

  // "More like this" from an image the viewer cannot see would reveal what it resembles.
  let level = browsingLevel;
  if (input.imageId && !queryRefused) {
    const [anchor] = await fetchVisible([input.imageId], browsingLevel, {
      excludedTagIds: viewerExcludedTagIds,
    });
    // Refused the same way as an image the viewer cannot see, whatever their level.
    if (!anchor || isMoreLikeThisRefused(anchor))
      throw new TRPCError({ code: 'NOT_FOUND', message: 'Image not found' });
    if (!user?.isModerator && !(await isFlipt(FLIPT_FEATURE_FLAGS.SEMANTIC_SIMILAR_ANCHOR_CAP_OFF)))
      level = anchorBrowsingLevel(browsingLevel, anchor.nsfwLevel);
  }
  // An upload is embedded as a still, which is not comparable with clip vectors.
  if (uploadAnchor && collection === 'videos')
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Search by upload covers images only' });
  if (uploadAnchor) {
    // An upload is never served, so no visibility check refuses it: refuse a level the viewer
    // (already capped to the domain) may not see here.
    if (!Flags.intersects(level, uploadAnchor.nsfwLevel)) {
      const page = audit.done(emptyPage(), level, 'refused_upload_level');
      // Its level is named only when the viewer's filters alone refused it: adding it would serve it.
      const filterable =
        (browsingLevels as readonly number[]).includes(uploadAnchor.nsfwLevel) &&
        Flags.intersects(
          resolveSemanticBrowsingLevel(uploadAnchor.nsfwLevel, user, clamp),
          uploadAnchor.nsfwLevel
        ) &&
        Flags.intersects(servableBrowsingLevels, uploadAnchor.nsfwLevel);
      return filterable
        ? {
            ...page,
            uploadRefusal: {
              code: 'refused_upload_level' as const,
              nsfwLevel: uploadAnchor.nsfwLevel,
            },
          }
        : page;
    }
    if (!user?.isModerator && !(await isFlipt(FLIPT_FEATURE_FLAGS.SEMANTIC_SIMILAR_ANCHOR_CAP_OFF)))
      level = anchorBrowsingLevel(level, uploadAnchor.nsfwLevel);
  }
  const timed = <T>(stage: 'candidates' | 'hydrate', work: Promise<T>) => {
    const end = semanticSearchStage().startTimer({ index: collection, stage });
    return work.finally(() => end());
  };
  // Made On-site and Metadata only are judged from the image's meta, so only hydration applies them.
  const hydrate: Hydrate<HydratedImage> = (ids) =>
    timed(
      'hydrate',
      fetchVisible(ids, level, {
        tags: tagIds,
        excludedTagIds,
        fromPlatform: input.fromPlatform,
        withMeta: input.withMeta,
        // "More like this" without the viewer's own images; the source check above still sees them.
        alsoExcludedUserIds: input.excludeOwn && user ? [user.id] : undefined,
      })
    );
  // The candidate cache holds nothing per user, and an upload is one user's.
  const cachedSource = uploadAnchor
    ? candidateSource
    : withCandidateCache(
        collection,
        candidateSource,
        user?.isModerator ? 'mod' : 'user',
        undefined,
        input.source
      );

  // Hidden tags, users and images are left to hydration and `excluded` below: as Qdrant must_nots
  // they cost over a second per search on the on-disk payload, and hydration enforces them anyway.
  const filter: CandidateFilter = {
    // With refuseNarrowing, candidates are not pre-narrowed to the viewer's level.
    gate: {
      kind: 'level',
      nsfwLevels: Flags.instanceToArray(refuseNarrowing ? allBrowsingLevelsFlag : level),
    },
    tagIds,
    // Every point of the video index is a video.
    anyOf: {
      baseModels: input.baseModels,
      type: collection === 'videos' ? undefined : input.types,
      modelVersionIds: input.modelVersionIds,
    },
    userIds,
    range: {
      key: 'sortAt',
      gte: input.postedAfter?.toISOString(),
      lte: input.postedBefore?.toISOString(),
    },
  };

  const viewer = { isModerator: !!user?.isModerator };
  // Refused before any search: the audit may run it after the response, for its row only.
  if (queryRefused)
    return input.query && !input.imageId
      ? audit.refused(
          refusedPath,
          emptyPage(),
          browsingLevel,
          refusedTextCandidates(cachedSource, { text: input.query, filter, viewer })
        )
      : audit.done(emptyPage(), browsingLevel, refusedPath);
  const query: SearchQuery = uploadAnchor
    ? { imageUrl: uploadAnchor.imageUrl }
    : input.imageId
    ? {
        similarTo: input.imageId,
        ...(input.steerText && { steer: input.steerText }),
        ...(input.steerNotText && { steerNot: input.steerNotText }),
      }
    : input.spellcheck === false
    ? { text: input.query ?? '', spellcheck: false }
    : { text: input.query ?? '' };

  const queryTag =
    tagMatchesFirst && 'text' in query && query.text.trim()
      ? (await resolveTags([query.text.trim()])).find(
          (t) => !blockedTags.some((b) => b.id === t.id)
        )
      : undefined;
  // A blocked or viewer-hidden tag is not boosted: hydration would drop every image it ranks first.
  const preferTagId =
    'similarTo' in query && !isSteered(query) && collection === 'images'
      ? input.preferTagIds?.find(
          (id) => !blockedTags.some((b) => b.id === id) && !viewerExcludedTagIds.includes(id)
        )
      : undefined;
  const ranked = queryTag
    ? withTagMatchesFirst(cachedSource, queryTag.id)
    : preferTagId
    ? withPreferredTagFirst(cachedSource, preferTagId)
    : cachedSource;

  let correctedQuery: string | undefined;
  // Every correction is audited, not only the first: rounds of one page can come from cached blocks
  // of different ages.
  const corrections = new Map<string, ReturnType<typeof refusalOf>>();
  let correctedRefusal: QueryRefusal | undefined;
  let first: RefusedCandidates | undefined;
  const page = await collectPage({
    candidates: async (offset, limit) => {
      const result = await timed(
        'candidates',
        ranked({ query, filter, offset, limit, viewer, sort: input.sort })
      );
      audit.candidates(result);
      first ??= result;
      // The service embeds its spelling correction, not the text audited above.
      const corrected = result.correctedQuery;
      if (!correctedRefusal && corrected !== undefined && corrected !== input.query) {
        if (!corrections.has(corrected))
          corrections.set(corrected, refusalOf(corrected, 'correction'));
        correctedRefusal = (await corrections.get(corrected)) || undefined;
      }
      if (correctedRefusal) return [];
      correctedQuery ??= result.correctedQuery;
      return result.ids;
    },
    hydrate,
    offset: input.cursor ?? 0,
    limit: input.limit,
    excluded: new Set([...excludedImageIds, ...(input.imageId ? [input.imageId] : [])]),
  });
  if (correctedRefusal)
    return audit.refused(
      'refused_correction',
      emptyPage(),
      level,
      async () => first ?? { ids: [] }
    );
  return audit.done(
    { ...page, correctedQuery },
    level,
    // A narrowed steered search stays `narrowed`.
    isSteered(query) && !wordVerdicts.some(Boolean) ? 'steered' : undefined
  );
}

/** The image page's Similar tab: a fixed page of the search, on the tab's own cache-counter series. */
export async function searchSimilarImages({
  imageId,
  browsingLevel,
  ...viewer
}: { imageId: number; browsingLevel: number } & Pick<
  Parameters<typeof searchSemanticImages>[0],
  'user' | 'asModerator' | 'asOwner' | 'domain' | 'candidateSource'
>) {
  const { items } = await searchSemanticImages({
    input: { imageId, browsingLevel, limit: IMAGE_SIMILAR_LIMIT, source: 'similar-tab' },
    ...viewer,
  });
  return items;
}
