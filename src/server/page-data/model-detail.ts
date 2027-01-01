import type { GetServerSidePropsContext } from 'next';
import { isPaidAccessActive } from '@civitai/buzz';
import { getBaseModelMediaType } from '@civitai/shared/basemodel';
import { decideGatedState } from '~/components/Gated/gated-state';
import { filterPreferences } from '~/components/HiddenPreferences/filter-preferences';
import { buildHiddenPreferencesState } from '~/components/HiddenPreferences/hidden-preferences-state';
import {
  modelCarouselPreloadRequest,
  type ImageRequest,
  type ModelCarouselImage,
  type ModelCarouselPreload,
} from '~/components/Model/ModelCarousel/model-carousel-main-media';
import {
  modelPageAccess,
  modelPageGate,
  modelPageVersionId,
  modelPageVersions,
  selectModelPageVersion,
} from '~/components/Model/model-page-view';
import { modelVersionAccessInput } from '~/components/Model/ModelVersions/model-version.utils';
import { CAROUSEL_LIMIT } from '~/server/common/constants';
import { ImageSort } from '~/server/common/enums';
import { hasEntityAccess } from '~/server/services/common.service';
import type { FeatureAccess } from '~/server/services/feature-flags.service';
import { getDefaultModelVersion } from '~/server/services/model-version.service';
import {
  prefetchHiddenPreferencesForSsr,
  prefetchImageInfiniteForSsr,
  prefetchUserCreatorForSsr,
} from '~/server/trpc/feed-go-ssr-prefetch';
import { isAutomatedUserAgent } from '~/server/utils/bot-detection/automated-agent';
import { parseVerifiedBotHeader, VERIFIED_BOT_HEADER } from '~/server/utils/bot-detection/header';
import { getServerBrowsingLevel, getServerImageQueryFilters } from '~/server/utils/browsing-level';
import type { getServerProxySSGHelpers } from '~/server/utils/server-side-helpers';
import { resolveSsrPrefetchCohort } from '~/server/utils/ssr-skip-prefetch';
import { withSsrServiceSpan } from '~/server/utils/ssr-prefetch-spans';
import { isNotFoundError, isPageId, nullIfNotFound } from '~/server/utils/ssr-not-found';
import { BOT_CACHE_REQ_KEY } from '~/shared/constants/bot-cache.constants';
import { forcedMinorModelBrowsingLevel } from '~/shared/constants/browsingLevel.constants';
import { SHOWCASE_VISUAL_TYPES } from '~/shared/constants/version-showcase.constants';
import { isMobileUserAgent } from '~/shared/utils/mobile-user-agent';
import { expandHiddenPreferences } from '~/shared/hidden-preferences/compact';
import { isModelWithheld } from '~/shared/utils/model-withhold';
import { Availability, ModelStatus } from '~/shared/utils/prisma/enums';
import type { Session } from '~/types/session';
import { buildPassthroughQuery } from '~/utils/query-string-helpers';
import { slugit } from '~/utils/string-helpers';

const NOT_FOUND = Symbol('model-not-found');
/** The model page's pattern (`ctx.pathname` in `_document`), the route label of its SSR metrics. */
export const MODEL_PAGE_ROUTE = '/models/[id]/[[...slug]]';

type Ssg = Awaited<ReturnType<typeof getServerProxySSGHelpers>>;

export type ModelDetailResolverArgs = {
  ctx: Pick<GetServerSidePropsContext, 'params' | 'query' | 'req' | 'res'>;
  ssg?: Ssg;
  session?: Session | null;
  features?: FeatureAccess;
  /**
   * Set only by `GET /api/page-data/models/[id]/[[...slug]]` (the static shell's page data):
   * prefetch exactly the `ssrSignedInSkipPrefetch` `skip` arm's set — `model.getById` and the
   * hidden preferences — without entering that trial, so no cohort is marked on a request that
   * renders no page. The page never sets it.
   */
  pageData?: boolean;
};

/**
 * `modelBareUrlInPlace`: does this bare-id request (`/models/<id>`, any query) render the page in
 * place rather than redirect to `/models/<id>/<slug>`? Only for a person: a verified crawler, a
 * bot-cache candidate and any automated User-Agent keep the redirect, so what search engines and
 * the bot cache see does not change with the flag. The static shell's page data (`pageData`) keeps
 * its redirect answer too; the full render it falls back to decides for itself. The page's
 * `<link rel="canonical">` is built from the model alone, so it is the slug URL either way.
 */
function rendersBareUrlInPlace({
  ctx,
  features,
  pageData,
}: Pick<ModelDetailResolverArgs, 'ctx' | 'features'> & { pageData: boolean }) {
  if (!features?.modelBareUrlInPlace || pageData) return false;
  const req = ctx.req as typeof ctx.req & { [BOT_CACHE_REQ_KEY]?: string };
  const headers = req.headers ?? {};
  if (parseVerifiedBotHeader(headers[VERIFIED_BOT_HEADER])) return false;
  if (req[BOT_CACHE_REQ_KEY]) return false;
  return !isAutomatedUserAgent(headers['user-agent']);
}

type ModelById = Awaited<ReturnType<Ssg['model']['getById']['fetch']>>;
type CarouselFilters = NonNullable<Awaited<ReturnType<typeof getServerImageQueryFilters>>>;

/** The version the page shows this viewer for the URL's query (`~/components/Model/model-page-view`). */
function modelPageSelectedVersion(
  model: ModelById,
  query: ModelDetailResolverArgs['ctx']['query'],
  session: Session | null | undefined
) {
  const viewer = session?.user;
  const isOwner = (!!viewer && model.user.id === viewer.id) || !!viewer?.isModerator;
  return selectModelPageVersion(
    modelPageVersions(model.modelVersions, { isOwner }),
    modelPageVersionId(query.modelVersionId, model.modelVersions)
  );
}

/*
 * Read back from the helpers' cache, where the prefetches above put them, under the query key the
 * prefetch stored them under. Fail-soft: anything but an answer there is `null` — no main image
 * named, and `readFailed` on the page data, which the endpoint counts as `read_failed`.
 */
function readCarouselImages(ssg: Ssg, input: unknown): ModelCarouselPage | null {
  try {
    const { queryKey } = ssg.image.getInfinite.infiniteQueryOptions(input as never);
    const data = ssg.queryClient.getQueryData(queryKey) as
      | { pages?: { items?: ModelCarouselPage }[] }
      | undefined;
    return data?.pages?.[0]?.items ?? null;
  } catch {
    return null;
  }
}

function readHiddenPreferences(ssg: Ssg) {
  try {
    const { queryKey } = ssg.hiddenPreferences.getHidden.queryOptions();
    return (ssg.queryClient.getQueryData(queryKey) ?? null) as Parameters<
      typeof expandHiddenPreferences
    >[0];
  } catch {
    return null;
  }
}

type ModelCarouselPage = (ModelCarouselImage & {
  user: { id: number };
  userId?: number;
  poi?: boolean | null;
  minor?: boolean | null;
  tagIds?: number[];
})[];

/**
 * What the model page's main image is decided from, for the static shell's page data: the model,
 * the version the page shows, the first page of that version's carousel (as the page will read it
 * from `trpcState`) with the level and addon filters it was asked at, and the viewer's hidden
 * preferences. Any member is `null` when the page data has none.
 */
export type ModelDetailMainImage = {
  model: ModelById | null;
  version: ModelById['modelVersions'][number] | null;
  browsingLevel: number | null;
  filters: CarouselFilters | null;
  images: ModelCarouselPage | null;
  hiddenPreferences: Parameters<typeof expandHiddenPreferences>[0];
  /**
   * A prefetch ran but nothing was found under its key on reading it back (a failed query, or a
   * read-back key that is not the stored one). Told apart from the conservative "none" outcomes.
   */
  readFailed: boolean;
};

/**
 * Why the page data names the main image or does not: `sent`, or the reason there is none. A fixed
 * set, the `outcome` label of `civitai_app_shell_main_image_total`.
 */
export type ModelDetailMainImageOutcome =
  | 'sent'
  | 'read_failed'
  | 'no_carousel'
  | 'not_shown'
  | 'poi'
  | 'gated'
  | 'withheld'
  | 'audio'
  | 'hidden_setting'
  | ModelCarouselPreload['outcome'];

export type ModelDetailMainImageResult =
  | { outcome: 'sent'; request: ImageRequest }
  | { outcome: Exclude<ModelDetailMainImageOutcome, 'sent'> };

/**
 * The request (`src` and `srcset`) the model page's main `<img>` — its carousel's first slide —
 * makes for THIS viewer, for the shell to preload (`sent`); otherwise the reason there is none: the
 * page's first render makes no such request, or which one it makes depends on what the server does
 * not know about the viewer, or the data it is decided from could not be read back. Step for step what the page decides, with the page's own functions:
 *
 *  - the page shows the model (`modelPageAccess`; a POI model is left out, as the viewer's POI
 *    setting could make it a NotFound), behind a gate that shows the page (`modelPageGate`,
 *    `decideGatedState`), with a carousel (not a taken-down model's; not an audio version's, whose
 *    showcase can open on its songs);
 *  - the carousel's first slide is the first of the version's images the viewer's hidden
 *    preferences keep (`filterPreferences`) — the same one whether or not the viewer has turned
 *    their hidden tags off (`disableHidden`, a browsing setting);
 *  - that slide's `<img>` (`modelCarouselPreloadRequest`: none for an NSFW rating, which the
 *    viewer's blur settings decide).
 *
 * The same on every layout: the carousel asks for the same width on a phone, a tablet and a
 * desktop, and the browser picks from the same `srcset` for the preload as for the `<img>`.
 */
export function modelDetailMainImageFor({
  mainImage,
  viewer,
  canViewNsfw,
  hiDpi,
  modRetractedMedia,
}: {
  mainImage: ModelDetailMainImage;
  viewer: Session['user'] | null | undefined;
  canViewNsfw: boolean;
  /** `features.hiDpiPreviews`. */
  hiDpi: boolean | undefined;
  /** `features.modRetractedMedia`. */
  modRetractedMedia: boolean | undefined;
}): ModelDetailMainImageResult {
  const { model, version, images, filters, browsingLevel } = mainImage;
  if (mainImage.readFailed || mainImage.hiddenPreferences == null) {
    return { outcome: 'read_failed' };
  }
  if (!model || !version || !images || !filters || browsingLevel === null) {
    return { outcome: 'no_carousel' };
  }

  const isModerator = !!viewer?.isModerator;
  const isCreator = !!viewer && model.user.id === viewer.id;
  const isOwner = isCreator || isModerator;
  const hidden = expandHiddenPreferences(mainImage.hiddenPreferences);
  const access = modelPageAccess({
    model,
    isOwner,
    isModerator,
    blockedUserIds: hidden.blockedUsers.map((u) => u.id),
  });
  if (access !== 'shown') return { outcome: 'not_shown' };
  if (model.poi && !isCreator) return { outcome: 'poi' };
  const { state } = decideGatedState({
    ...modelPageGate(model, { isOwner }),
    canViewNsfw,
    signedIn: !!viewer,
    // A shell renders the page only once its page data, session included, is adopted.
    sessionLoading: false,
    // Crawlers never get the shell; for one, `false` can only withhold a preload.
    verifiedBot: false,
  });
  if (state !== 'page') return { outcome: 'gated' };
  if (isModelWithheld(model)) return { outcome: 'withheld' };
  if (getBaseModelMediaType(version.baseModel) === 'audio') return { outcome: 'audio' };

  const firstShown = (disableHidden: boolean) =>
    filterPreferences({
      type: 'images',
      data: images as never,
      hiddenPreferences: buildHiddenPreferencesState(hidden, {
        isModerator,
        disableHidden,
        excludedTagIds: filters.excludedTagIds,
        hiddenLoading: false,
      }),
      browsingLevel,
      currentUser: (viewer ?? null) as never,
      canViewNsfw,
      poiDisabled: filters.disablePoi,
      minorDisabled: filters.disableMinor,
    }).items[0] as ModelCarouselPage[number] | undefined;
  const first = firstShown(false);
  if (first && firstShown(true)?.id !== first.id) return { outcome: 'hidden_setting' };

  return modelCarouselPreloadRequest({
    image: first,
    hiDpi,
    retractedMediaViewer: modRetractedMedia ? viewer : null,
  });
}

/**
 * The server data for `/models/[id]/[[...slug]]`: its 404, access and slug-redirect decisions, what
 * it prefetches into `trpcState`, and the ad gating. The page's `getServerSideProps` and the static
 * shell's page-data endpoint both call this, so they cannot decide or prefetch differently for the
 * same viewer.
 *
 * Every prefetch is viewer-dependent (`model.getById` checks ownership, moderation and access), so
 * the result is never shareable between viewers.
 */
export async function resolveModelDetailPageData({
  ssg,
  ctx,
  session,
  features,
  pageData = false,
}: ModelDetailResolverArgs) {
  const params = (ctx.params ?? {}) as {
    id: string;
    slug: string[];
  };
  const query = ctx.query as {
    modelVersionId: string;
  };
  const id = Number(params.id);
  const modelVersionId = query.modelVersionId ? Number(query.modelVersionId) : undefined;
  if (!isPageId(id)) return { notFound: true as const };
  if (modelVersionId !== undefined && !isPageId(modelVersionId)) return { notFound: true as const };
  // Only a missing model reads as "no version": a failed lookup must not become a 404.
  const version = await withSsrServiceSpan('getDefaultModelVersion', () =>
    getDefaultModelVersion({
      modelId: id,
      modelVersionId,
      userId: session?.user?.id,
      isModerator: session?.user?.isModerator,
    }).catch(nullIfNotFound(ctx.res))
  );
  const modelVersionIdParsed = modelVersionId ?? version?.id;

  if (!modelVersionIdParsed && !session?.user?.isModerator) {
    return { notFound: true as const };
  }

  if (version?.model?.availability === Availability.Private) {
    // We'll do a explicit check if we know it's a private model
    if (!session?.user) {
      return {
        notFound: true as const,
      };
    }

    const user = session.user;
    const [access] = await withSsrServiceSpan('hasEntityAccess', () =>
      hasEntityAccess({
        entityIds: [version?.model.id],
        entityType: 'Model',
        userId: user.id,
        isModerator: user.isModerator,
      })
    );

    if (!access.hasAccess) {
      return {
        notFound: true as const,
      };
    }
  }

  if (version?.availability === Availability.Private) {
    // We'll do a explicit check if we know it's a private model
    if (!session?.user) {
      return {
        notFound: true as const,
      };
    }

    const user = session.user;
    const [access] = await withSsrServiceSpan('hasEntityAccess', () =>
      hasEntityAccess({
        entityIds: [version.id],
        entityType: 'ModelVersion',
        userId: user.id,
        isModerator: user.isModerator,
      })
    );

    if (!access.hasAccess) {
      return {
        notFound: true as const,
      };
    }
  }

  const isTraining = !!version?.trainingStatus;
  const draft = version?.status === 'Draft';
  const isOwner = version?.model.userId === session?.user?.id;
  // TODO: Commenting cause @ally found it's ideal to be able to enter a models' page even if it's unpublished.
  // if (isTraining && isOwner) {
  //   // Start checking whether to redirect:
  //   if (draft) {
  //     return {
  //       redirect: {
  //         destination: `/models/${version.model.id}/model-versions/${version.id}/wizard?step=1`,
  //         permanent: false,
  //       },
  //     };
  //   }
  // }

  let gating: { contentNsfwLevel: number; nsfw?: boolean } | undefined;
  let suppressAds = false;
  // `deferredSsr` (the `ssrSignedInSkipPrefetch` trial): the content renders as a loading shell
  // on the server and on the hydrating render, and fills in once the client has mounted.
  // `shellHero` (`ssrModelShellHero`, `skip` arm only): the shell renders the page above the fold
  // with the carousel rather than a loader. Absent otherwise, so the props are as before.
  const pageResult = (deferredSsr: boolean, shellHero = false) => ({
    props: {
      id,
      initialMobile: isMobileUserAgent(ctx.req.headers['user-agent']),
      deferredSsr,
      ...(shellHero ? { shellHero: true as const } : {}),
    },
    gating,
    suppressAds,
  });

  if (ssg) {
    // Fetch the model first so we can short-circuit on slug mismatch before
    // doing any other prefetch work. Stale links from search results /
    // bookmarks land here often; bailing early saves ~5 DB roundtrips.
    const fetched = await ssg.model.getById
      .fetch({ id, excludeTrainingData: true })
      .catch((error) => (isNotFoundError(error) ? NOT_FOUND : null));
    // `getById` is viewer-scoped, so this is a 404 for exactly the viewers it refuses; any
    // other failure still renders and lets the client retry.
    if (fetched === NOT_FOUND) return { notFound: true as const };
    const model = fetched;

    // Carousel CLS fix: SSR-prefetch the images query the ModelCarousel runs
    // client-side, so it hydrates with isLoading already false — the carousel
    // reserves the right height from real image dimensions instead of a fixed
    // 600px placeholder that rarely matches (layout shift). The input MUST
    // match useQueryImages exactly — browsingLevel and the addon-derived
    // excludedTagIds/disablePoi/disableMinor all key the query — or the React
    // Query key won't line up and the client refetches. Fail-soft on any miss.
    // A taken-down model's images are withheld; its owner's carousel fetches them client-side.
    // Resolves to the input it prefetched with (for `pageData` to read the answer back), or `null`.
    const prefetchCarouselImages = (carouselVersionId = modelVersionIdParsed) =>
      ssg && model && carouselVersionId && !isModelWithheld(model)
        ? (async () => {
            // Mirror ModelCarousel: a minor model forces its carousel to SFW for
            // non-moderators, so SSR must resolve at that same forced level. Using
            // the viewer's own level here would key on a different disableMinor
            // (and browsingLevel) than the client, orphaning the prefetch on
            // exactly the models this matters for.
            const forceMinorLevel = !!model.minor && !session?.user?.isModerator;
            const browsingLevel = forceMinorLevel
              ? forcedMinorModelBrowsingLevel(!!session?.user)
              : getServerBrowsingLevel({
                  canViewNsfw: features?.canViewNsfw ?? false,
                  user: session?.user,
                });
            const filters = await withSsrServiceSpan('getServerImageQueryFilters', () =>
              getServerImageQueryFilters(browsingLevel, {
                isModerator: session?.user?.isModerator,
              })
            );
            if (!filters) return null;
            const baseModel = model.modelVersions.find(
              (v) => v.id === carouselVersionId
            )?.baseModel;
            const input = {
              modelVersionId: carouselVersionId as number,
              prioritizedUserIds: [model.user.id],
              period: 'AllTime' as const,
              sort: ImageSort.MostReactions,
              limit: CAROUSEL_LIMIT,
              pending: true,
              include: [],
              withMeta: false,
              ...(baseModel &&
                getBaseModelMediaType(baseModel) === 'audio' && {
                  types: SHOWCASE_VISUAL_TYPES,
                }),
              ...filters,
            };
            // Node's resolver, or the same query answered by feed-go behind
            // `feed-go-ssr-prefetch-infinite` (default off: exactly `prefetchInfinite`).
            await prefetchImageInfiniteForSsr({ ssg, req: ctx.req, session, input });
            return { input, filters };
          })()
            // Fail soft for the whole block (filters import, addons lookup), or a throw rejects the
            // caller's Promise.all.
            .catch(() => null)
        : null;

    if (model) {
      gating = {
        contentNsfwLevel: model.nsfwLevel,
        // A complete .com face is what civitai.com shows; it is not the mature listing.
        nsfw: model.nsfw && !model.hasSfwFace,
      };
      suppressAds = model.status !== ModelStatus.Published;
    }

    // Redirect to canonical slug URL if slug is missing or incorrect. Under
    // `modelBareUrlInPlace` a person's missing slug renders in place instead (see
    // `rendersBareUrlInPlace`); a wrong slug always redirects.
    if (model) {
      const correctSlug = slugit(model.name);
      const currentSlug = params.slug?.join('/');
      const inPlace = !currentSlug && rendersBareUrlInPlace({ ctx, features, pageData });
      if (correctSlug && currentSlug !== correctSlug && !inPlace) {
        const queryString = buildPassthroughQuery(ctx.query);
        // 308 only for bare-id → slug canonical mapping with no query string.
        // Some browsers cache 308 by path alone and drop the query on
        // subsequent hits, which strands deep-link params (highlight=,
        // commentParentType=, etc.). 307 anywhere a query is involved or the
        // slug differs — request-specific, should not be cached.
        const permanent = !currentSlug && !queryString;
        return {
          redirect: {
            destination: `/models/${id}/${correctSlug}${queryString}`,
            permanent,
          },
        };
      }
    }

    // Every 404, access and redirect decision above is made in both arms of the trial. `skip`
    // keeps `model.getById` — those decisions, the ad gating and the page's `<head>` read it,
    // and its dehydrated copy saves the client a refetch — and `hiddenPreferences.getHidden`,
    // whose blocked-users list the page reads to render NotFound for a creator the viewer
    // blocked, so that page is decided on the server in both arms rather than flashing the
    // blocked creator's model after mount. Everything else renders as a loading shell that the
    // client fills with its own queries after hydration.
    if (
      pageData ||
      resolveSsrPrefetchCohort({ ctx, session, features, route: MODEL_PAGE_ROUTE }) === 'skip'
    ) {
      // The static shell's page data renders no HTML, but the shell renders the carousel as soon
      // as it adopts the data: the carousel's images for the version the PAGE shows, so the page
      // renders from them without asking again, and the page data can name the first slide's
      // request for the shell to preload (`modelDetailMainImageFor`).
      if (pageData) {
        const version = model ? modelPageSelectedVersion(model, ctx.query, session) : null;
        const [, carousel] = await Promise.all([
          prefetchHiddenPreferencesForSsr({ ssg, req: ctx.req, session, features }),
          version ? prefetchCarouselImages(version.id) : null,
        ]);
        const images = carousel ? readCarouselImages(ssg, carousel.input) : null;
        const hiddenPreferences = readHiddenPreferences(ssg);
        return {
          ...pageResult(true),
          mainImage: {
            model,
            version,
            browsingLevel: carousel?.filters.browsingLevel ?? null,
            filters: carousel?.filters ?? null,
            images,
            hiddenPreferences,
            readFailed: (!!carousel && images === null) || hiddenPreferences === null,
          } satisfies ModelDetailMainImage,
        };
      }
      if (features?.ssrModelShellHero) {
        await Promise.all([
          prefetchHiddenPreferencesForSsr({ ssg, req: ctx.req, session, features }),
          prefetchCarouselImages(),
        ]);
        return pageResult(true, true);
      }
      await prefetchHiddenPreferencesForSsr({ ssg, req: ctx.req, session, features });
      return pageResult(true);
    }

    // Prefetched only when the client would ask (useModelVersionPermission, ModelVersionDetails).
    const prefetchedVersion = model?.modelVersions?.find((v) => v.id === modelVersionIdParsed);

    // No redirect — fire the remaining prefetches in parallel. They have no
    // mutual dependencies, so SSR latency drops from sum(latencies) to
    // max(latency).
    await Promise.all(
      [
        prefetchHiddenPreferencesForSsr({ ssg, req: ctx.req, session, features }),
        modelVersionIdParsed &&
        !!prefetchedVersion?.paidAccess &&
        isPaidAccessActive(prefetchedVersion.paidAccess)
          ? ssg.common.getEntityAccess.prefetch(
              modelVersionAccessInput(modelVersionIdParsed as number)
            )
          : null,
        model?.meta?.showcaseCollectionId ? ssg.model.getCollectionShowcase.prefetch({ id }) : null,
        // Creator-card CLS fix: SSR-prefetch user.getCreator (the SmartCreatorCard
        // query, keyed by `{ id }`) so it hydrates with the real creator — stats,
        // rank, links, badges — instead of rendering the zeroed fallback and
        // growing once the client fetch lands. Simple key, no middleware to
        // mismatch; fail-soft on miss.
        // Kept under `modelPageDeferBelowFold` too: there the card renders client-side only
        // (see ModelVersionDetails), and this prefetch lets it mount from the dehydrated
        // cache with the real creator, so the page shifts once (placeholder → card) rather
        // than twice (placeholder → zeroed fallback → card).
        // Node's resolver, or the same query answered by feed-go behind
        // `feed-go-ssr-prefetch-user-creator` (default off: exactly `prefetch`).
        model?.user?.id
          ? prefetchUserCreatorForSsr({
              ssg,
              req: ctx.req,
              session,
              input: { id: model.user.id },
            }).catch(() => null)
          : null,
        session ? ssg.user.getEngagedModelVersions.prefetch({ id }) : null,
        session ? ssg.resourceReview.getUserResourceReview.prefetch({ modelId: id }) : null,
        // App Blocks CLS fix: SSR-prefetch the slot's listForModel query so
        // the client `useBlockSlot` useQuery hydrates with isLoading already
        // false on first render — the slot reserves the right height from
        // real data instead of flashing 0px → full frame (layout shift).
        // The input MUST match useBlockSlot's exactly (slotId, modelId,
        // modelType, modelNsfwLevel) or the React Query cache keys won't
        // line up and hydration won't apply. Cheap: the blocks router gates
        // on the model-slot flags (`canMountModelSlot`) and returns [] when dark, and listForModel
        // itself is the 60s-cached, indexed path. Fail-soft — a prefetch
        // miss just falls back to the (now reserved-height) loading path.
        model
          ? ssg.blocks.listForModel
              .prefetch({
                slotId: 'model.sidebar_top',
                modelId: id,
                modelType: model.type,
                modelNsfwLevel: model.nsfwLevel ?? undefined,
              })
              .catch(() => null)
          : null,
        prefetchCarouselImages(),
      ].filter(Boolean)
    );
  }

  return pageResult(false);
}
