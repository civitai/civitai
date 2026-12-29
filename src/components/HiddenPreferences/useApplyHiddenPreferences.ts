import { useEffect, useMemo, useRef } from 'react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import type { HiddenPreferencesState } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { useHiddenPreferencesContext } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useBrowsingSettingsAddons } from '~/providers/BrowsingSettingsAddonsProvider';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { NsfwLevel } from '~/server/common/enums';
import { parseBitwiseBrowsingLevel } from '~/shared/constants/browsingLevel.constants';
import { showsSfwFace } from '~/shared/utils/model-sfw-face';
import { Flags } from '~/shared/utils/flags';
import { emitFeedNoImagesDrop } from '~/utils/faro/feedDrop';
import { getBlockedNsfwWords, hasNsfwWords } from '~/utils/metadata/audit-base';
import { isDefined, paired } from '~/utils/type-guards';
import { isViewer } from '~/utils/is-viewer';

export function useApplyHiddenPreferences<
  T extends keyof BaseDataTypeMap,
  TData extends BaseDataTypeMap[T]
>({
  type,
  data,
  showHidden,
  showImageless,
  disabled,
  isRefetching,
  hiddenImages = [],
  hiddenUsers = [],
  hiddenTags = [],
  browsingLevel: browsingLevelOverride,
  allowLowerLevels,
  ignoreViewerHidden,
}: {
  type: T;
  data?: TData;
  showHidden?: boolean;
  showImageless?: boolean;
  disabled?: boolean;
  isRefetching?: boolean;
  hiddenImages?: number[];
  hiddenUsers?: number[];
  hiddenTags?: number[];
  browsingLevel?: number;
  allowLowerLevels?: boolean;
  /** Set aside the users, images and tags the viewer hid; see `withoutViewerHidden`. */
  ignoreViewerHidden?: boolean;
}) {
  const currentUser = useCurrentUser();
  const previousItemsRef = useRef<any[]>([]);
  const systemBrowsingLevel = useBrowsingLevelDebounced();
  const browsingLevel = browsingLevelOverride ?? systemBrowsingLevel;
  const browsingSettingsAddons = useBrowsingSettingsAddons();
  const features = useFeatureFlags();

  const hiddenPreferences = useHiddenPreferencesContext();

  // We need to stringify the hidden preferences to trigger a re-render when they change.
  const stringified = JSON.stringify([...hiddenImages, ...hiddenUsers, ...hiddenTags]);
  const { items, hidden, feedDrop } = useMemo(() => {
    const preferences = ignoreViewerHidden
      ? withoutViewerHidden(hiddenPreferences, { signedIn: !!currentUser })
      : { ...hiddenPreferences };
    if (hiddenImages.length > 0)
      preferences.hiddenImages = new Map([
        ...preferences.hiddenImages,
        ...hiddenImages.map((id): [number, boolean] => [id, true]),
      ]);
    if (hiddenUsers.length > 0)
      preferences.hiddenUsers = new Map([
        ...preferences.hiddenUsers,
        ...hiddenUsers.map((id): [number, boolean] => [id, true]),
      ]);
    if (hiddenTags.length > 0) {
      preferences.hiddenTags = new Map([
        ...preferences.hiddenTags,
        ...hiddenTags.map((id): [number, boolean] => [id, true]),
      ]);
    }

    const result = filterPreferences({
      type,
      data,
      showHidden,
      showImageless,
      disabled,
      browsingLevel,
      hiddenPreferences: preferences,
      currentUser,
      allowLowerLevels,
      canViewNsfw: features.canViewNsfw,
      poiDisabled: browsingSettingsAddons.settings.disablePoi,
      minorDisabled: browsingSettingsAddons.settings.disableMinor,
    });

    return {
      items: result.items,
      hidden: result.hidden,
      // `filterPreferences` is now PURE — it returns the browsing-level feed-drop metadata
      // for the `case 'models'` path instead of emitting telemetry during render. The emit
      // happens in the effect below (once per commit), not here. Only the models branch
      // carries `feedDrop`; every other branch leaves it undefined.
      feedDrop: 'feedDrop' in result ? result.feedDrop : undefined,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    data,
    hiddenPreferences,
    stringified,
    showHidden,
    disabled,
    browsingLevel,
    ignoreViewerHidden,
  ]);

  // Emit the SILENT browsing-level feed-drop telemetry from a COMMIT effect, not from the
  // render-phase memo above — emitting during render violates React purity (double-fires under
  // StrictMode, fires on discarded concurrent renders). Keyed on the primitive drop-metadata so
  // it fires once per commit when the drop changes, not on every render and never per-model.
  // Gating (`droppedNoImages > 0`), the 0.05 sampling, the event shape, and the never-throws all
  // still live in `emitFeedNoImagesDrop` (feedDrop.ts) — unchanged; only the call site moved.
  const feedDropCount = feedDrop?.droppedNoImages ?? 0;
  const feedDropTotal = feedDrop?.total ?? 0;
  const feedDropBrowsingLevel = feedDrop?.browsingLevel ?? 0;
  useEffect(() => {
    if (feedDropCount > 0) {
      emitFeedNoImagesDrop({
        droppedNoImages: feedDropCount,
        total: feedDropTotal,
        browsingLevel: feedDropBrowsingLevel,
      });
    }
  }, [feedDropCount, feedDropTotal, feedDropBrowsingLevel]);

  // Store current items as previous when not refetching
  // This avoids state updates and potential infinite loops
  useEffect(() => {
    if (!isRefetching) {
      previousItemsRef.current = items;
    }
  }, [items, isRefetching]);

  // We will not be counting `noImages` because the user can't do anything about these.
  const hiddenCount =
    hidden.browsingLevel + hidden.models + hidden.images + hidden.tags + hidden.users;

  return {
    loadingPreferences: hiddenPreferences.hiddenLoading,
    items: (isRefetching ? previousItemsRef.current : items) as TData,
    hiddenCount,
    /** Models the viewer's browsing level hides: the level check on the model plus models left with no image at that level. */
    hiddenByBrowsingLevel: hidden.browsingLevel + hidden.noImagesByLevel,
    /** `hiddenCount` without the level check, so a caller can show the two causes separately. */
    hiddenByPreferences: hiddenCount - hidden.browsingLevel,
  };
}

/**
 * The preferences left once the users, images and tags the viewer chose to hide are set aside: what
 * still hides an item anyway (a creator who blocked the viewer, the browsing level, site filters).
 * Without `blockedByUsers` every block, either way, stays in force. A signed-out viewer's hidden
 * tags are the site's defaults, not their choice, so for them nothing is set aside.
 */
export function withoutViewerHidden(
  preferences: HiddenPreferencesState,
  { signedIn }: { signedIn: boolean }
): HiddenPreferencesState {
  if (!signedIn) return { ...preferences };
  const moderatedIds = new Set(preferences.moderatedTags.map((tag) => tag.id));
  return {
    ...preferences,
    hiddenUsers: new Map(preferences.blockedByUsers ?? preferences.blockRelations),
    // An image hidden by the viewer's vote on a moderated tag stays hidden, like the tag itself.
    hiddenImages: new Map(preferences.moderatedHiddenImages),
    // A hidden tag that is also a moderated (mature) tag stays in force.
    hiddenTags: new Map([...preferences.hiddenTags].filter(([id]) => moderatedIds.has(id))),
  };
}

type FilterPreferencesProps<TKey, TData> = {
  type: TKey;
  data?: TData;
  hiddenPreferences: HiddenPreferencesState;
  browsingLevel: number;
  showHidden?: boolean;
  showImageless?: boolean;
  disabled?: boolean;
  currentUser: ReturnType<typeof useCurrentUser>;
  allowLowerLevels?: boolean;
  canViewNsfw: boolean;
  poiDisabled?: boolean;
  minorDisabled?: boolean;
};

// Exported for unit tests (the `case 'models'` browsing-level drop counting + the single
// aggregate `emitFeedNoImagesDrop` call). Pure aside from that best-effort telemetry emit.
export function filterPreferences<
  TKey extends keyof BaseDataTypeMap,
  TData extends BaseDataTypeMap[TKey]
>({
  type,
  data,
  hiddenPreferences,
  browsingLevel,
  showHidden,
  showImageless,
  disabled,
  currentUser,
  allowLowerLevels,
  canViewNsfw,
  poiDisabled,
  minorDisabled,
}: FilterPreferencesProps<TKey, TData>) {
  const hidden = {
    unprocessed: 0,
    browsingLevel: 0,
    models: 0,
    images: 0,
    tags: 0,
    users: 0,
    noImages: 0,
    // Models left with no image after at least one image was dropped for being above the viewer's
    // level (a subset of `noImages`). Not part of `hiddenCount`.
    noImagesByLevel: 0,
    poi: 0,
    minor: 0,
  };

  if (!data || hiddenPreferences.hiddenLoading)
    return {
      items: [],
      hidden,
    };

  if (disabled) {
    hidden.unprocessed = data.length;
    return {
      items: data,
      hidden,
    };
  }

  const isModerator = !!currentUser?.isModerator;
  const ownedByViewer = (userId: number | null | undefined) => isViewer(currentUser, userId);
  const { key, value } = paired<BaseDataTypeMap>(type, data);
  const {
    hiddenModels,
    hiddenModel3Ds,
    hiddenImages,
    hiddenTags,
    hiddenUsers,
    moderatedTags,
    systemHiddenTags,
  } = hiddenPreferences;
  const maxSelectedLevel = Math.max(...parseBitwiseBrowsingLevel(browsingLevel));
  const showSfwFace = showsSfwFace(browsingLevel);
  const maxBrowsingLevel = Flags.maxValue(browsingLevel);

  switch (key) {
    case 'models':
      const models = value
        .filter((model) => {
          const userId = model.user.id;
          const isOwner = ownedByViewer(userId);
          const shownName = (showSfwFace && model.sfwName) || model.name;
          const matureListing = model.nsfw === true && !model.hasSfwFace;
          if (!canViewNsfw && (hasNsfwWords(shownName) || matureListing)) return false;
          if ((isOwner || isModerator) && model.nsfwLevel === 0) return true;
          if (showHidden && !hiddenModels.get(model.id)) return false;
          if (!Flags.intersects(model.nsfwLevel, browsingLevel)) {
            hidden.browsingLevel++;
            return false;
          }
          if (userId && hiddenUsers.get(userId)) {
            hidden.users++;
            return false;
          }
          if (hiddenModels.get(model.id) && !showHidden) {
            hidden.models++;
            return false;
          }
          for (const tag of model.tags ?? []) {
            if (hiddenTags.get(tag)) {
              hidden.tags++;
              return false;
            }

            if (systemHiddenTags.get(tag) && !isOwner) {
              hidden.tags++;
              return false;
            }
          }

          if (model.minor && minorDisabled && !ownedByViewer(userId)) {
            hidden.minor++;
            return false;
          }
          return true;
        })
        .map(({ images, ...x }) => {
          const isModelOwner = ownedByViewer(x.user.id);
          let imagesDroppedByLevel = 0;
          const filteredImages =
            images?.filter((i) => {
              const userId = i.userId;
              const isOwner = ownedByViewer(userId);
              if ((isOwner || isModerator) && i.nsfwLevel === 0) return true;
              // A cover the creator featured from someone else's post: that author is hidden here.
              if (userId && userId !== x.user.id && hiddenUsers.get(userId)) return false;
              if (x.nsfw) {
                if (i.nsfwLevel > maxSelectedLevel) {
                  imagesDroppedByLevel++;
                  return false;
                }
              } else if (!Flags.intersects(i.nsfwLevel, browsingLevel)) {
                imagesDroppedByLevel++;
                return false;
              }
              if (hiddenImages.get(i.id)) return false;
              for (const tag of i.tags ?? []) {
                if (hiddenTags.get(tag)) return false;

                if (systemHiddenTags.get(tag) && !isOwner) {
                  return false;
                }
              }
              if (i.poi && poiDisabled && !isOwner) {
                hidden.poi++;
                return false;
              }

              if (i.minor && minorDisabled && !ownedByViewer(userId)) {
                hidden.minor++;
                return false;
              }

              return true;
            }) ?? [];

          const sortedImages = x.nsfw
            ? filteredImages.sort((a, b) => {
                const aIntersects = Flags.intersects(a.nsfwLevel, browsingLevel);
                const bIntersects = Flags.intersects(b.nsfwLevel, browsingLevel);
                return aIntersects === bIntersects ? 0 : aIntersects ? -1 : 1;
              })
            : filteredImages;

          if (sortedImages.length === 0) {
            hidden.noImages++;
            if (imagesDroppedByLevel > 0) hidden.noImagesByLevel++;
          }

          return sortedImages.length || (showImageless && (isModelOwner || isModerator))
            ? {
                ...x,
                images: sortedImages,
              }
            : null;
        })
        .filter(isDefined);

      // PURE: return the aggregate browsing-level feed-drop metadata for the caller's commit
      // effect to emit — one event per commit (NOT per dropped model), carrying the per-page
      // drop count, gated + sampled downstream in `emitFeedNoImagesDrop`. `hidden.noImages` is
      // excluded from `hiddenCount`, so this is the only way the drop rate is measurable. See
      // feedDrop.ts for what it measures, its limitation (can't isolate the getAll cap's
      // contribution), the sampling, and the Loki watch query.
      return {
        items: models,
        hidden,
        feedDrop: {
          droppedNoImages: hidden.noImages,
          total: value.length,
          browsingLevel,
        },
      };
    case 'songs':
    case 'images':
      const images = value.filter((image) => {
        const userId = image.userId ?? image.user?.id;
        const isOwner = ownedByViewer(userId);
        if ((isOwner || isModerator) && image.nsfwLevel === 0) return true;
        if (
          allowLowerLevels
            ? image.nsfwLevel > maxBrowsingLevel
            : !Flags.intersects(image.nsfwLevel, browsingLevel)
        ) {
          hidden.browsingLevel++;
          return false;
        }

        if (image.poi && poiDisabled && !isOwner) {
          hidden.poi++;
          return false;
        }

        if (image.minor && minorDisabled && !ownedByViewer(userId)) {
          hidden.minor++;
          return false;
        }

        if (userId && hiddenUsers.get(userId)) {
          hidden.users++;
          return false;
        }
        if (hiddenImages.get(image.id) && !showHidden) {
          hidden.images++;
          return false;
        }
        for (const tag of image.tagIds ?? []) {
          if (hiddenTags.get(tag)) {
            hidden.tags++;
            return false;
          }

          if (systemHiddenTags.get(tag) && !isOwner) {
            hidden.tags++;
            return false;
          }
        }

        if (!currentUser?.isModerator && !!getBlockedNsfwWords(image.prompt).length) return false;

        return true;
      });

      return { hidden, items: images };
    case 'articles':
      const articles = value.filter((article) => {
        const userId = article.user.id;
        const isOwner = ownedByViewer(userId);
        if (!canViewNsfw && hasNsfwWords(article.title)) return false;
        if ((isOwner || isModerator) && article.nsfwLevel === 0) return true;
        if (!Flags.intersects(article.nsfwLevel, browsingLevel)) {
          hidden.browsingLevel++;
          return false;
        }
        if (article.userNsfwLevel && !Flags.intersects(article.userNsfwLevel, browsingLevel)) {
          hidden.browsingLevel++;
          return false;
        }
        if (article.user && hiddenUsers.get(article.user.id)) {
          hidden.users++;
          return false;
        }
        for (const tag of article.tags ?? []) {
          if (hiddenTags.get(tag.id)) {
            hidden.tags++;
            return false;
          }

          if (systemHiddenTags.get(tag.id) && !isOwner) {
            hidden.tags++;
            return false;
          }
        }
        if (article.coverImage) {
          if (hiddenImages.get(article.coverImage.id)) {
            hidden.images++;
            return false;
          }

          // Blocked covers violate ToS regardless of the article's own rating —
          // never serve them, even to the owner.
          if (article.coverImage.blockedFor) {
            hidden.browsingLevel++;
            return false;
          }

          // Defense-in-depth against Article.nsfwLevel drift: the cover may be
          // rated higher than the article when `updateArticleNsfwLevels` hasn't
          // caught up with the cover scan. The service layer already lifts
          // coverImage.nsfwLevel to max(article, cover), so checking it here
          // catches stale article-level ratings without relying on the DB value.
          if (!Flags.intersects(article.coverImage.nsfwLevel, browsingLevel)) {
            hidden.browsingLevel++;
            return false;
          }

          if (article.coverImage.poi && poiDisabled && !isOwner) {
            hidden.poi++;
            return false;
          }

          if (article.coverImage.minor && minorDisabled) {
            hidden.minor++;
            return false;
          }

          for (const tag of article.coverImage.tags) {
            if (hiddenTags.get(tag)) {
              hidden.tags++;
              return false;
            }

            if (systemHiddenTags.get(tag) && !isOwner) {
              hidden.tags++;
              return false;
            }
          }
        }
        return true;
      });

      return { hidden, items: articles };
    case 'users':
      const users = value.filter((user) => {
        if (ownedByViewer(user.id)) return true;
        if (hiddenUsers.get(user.id)) {
          hidden.users++;
          return false;
        }
        return true;
      });

      return {
        hidden,
        items: users,
      };
    case 'collections':
      const collections = value
        .filter((collection) => {
          const userId = collection.userId ?? collection.user?.id;
          const isOwner = ownedByViewer(userId);
          if ((isOwner || isModerator) && collection.nsfwLevel === 0) return true;
          if (!Flags.intersects(collection.nsfwLevel, browsingLevel)) {
            hidden.browsingLevel++;
            return false;
          }
          if (userId && hiddenUsers.get(userId)) {
            hidden.users++;
            return false;
          }
          if (collection.image) {
            if (hiddenImages.get(collection.image.id)) {
              hidden.images++;
              return false;
            }
            for (const tag of collection.image.tagIds ?? []) {
              if (hiddenTags.get(tag)) {
                hidden.images++;
              }

              if (systemHiddenTags.get(tag) && !isOwner) {
                hidden.images++;
              }
            }

            if (collection.image.poi && poiDisabled && !isOwner) {
              hidden.poi++;
              return false;
            }

            if (
              collection.image.minor &&
              minorDisabled &&
              !ownedByViewer(collection.image.userId)
            ) {
              hidden.minor++;
              return false;
            }
          }
          return true;
        })
        .map(({ images = [], image, ...x }) => {
          const mergedImages = image ? [...images, image] : images;
          const filteredImages =
            mergedImages.filter((i) => {
              const userId = i.userId;
              const isOwner = ownedByViewer(userId);
              if ((isOwner || isModerator) && i.nsfwLevel === 0) return true;
              if (!Flags.intersects(i.nsfwLevel, browsingLevel)) return false;
              if (hiddenImages.get(i.id)) return false;
              for (const tag of i.tagIds ?? []) {
                if (hiddenTags.get(tag)) return false;
                if (systemHiddenTags.get(tag) && !isOwner) {
                  return false;
                }
              }
              if (i.poi && poiDisabled && !isOwner) {
                hidden.poi++;
                return false;
              }
              if (i.minor && minorDisabled && !ownedByViewer(userId)) {
                hidden.minor++;
                return false;
              }
              return true;
            }) ?? [];

          if (filteredImages.length === 0) {
            hidden.noImages++;
          }

          // `srcs` carry no rating, so they go too once any image is dropped.
          const dropped = filteredImages.length < mergedImages.length;
          return filteredImages.length || showImageless
            ? {
                ...x,
                images: filteredImages,
                ...(dropped && 'srcs' in x ? { srcs: [] } : {}),
              }
            : null;
        })
        .filter(isDefined);

      return { items: collections, hidden };
    case 'bounties':
      const bounties = value
        .filter((bounty) => {
          const userId = bounty.user.id;
          const isOwner = ownedByViewer(userId);
          if (!canViewNsfw && hasNsfwWords(bounty.name)) return false;
          if ((isOwner || isModerator) && bounty.nsfwLevel === 0) return true;
          if (!Flags.intersects(bounty.nsfwLevel, browsingLevel)) {
            hidden.browsingLevel++;
            return false;
          }
          if (hiddenUsers.get(bounty.user.id)) {
            hidden.users++;
            return false;
          }
          for (const image of bounty.images ?? [])
            if (hiddenImages.get(image.id)) {
              hidden.images++;
              return false;
            }
          for (const tag of bounty.tags ?? []) {
            if (hiddenTags.get(tag)) {
              hidden.tags++;
              return false;
            }

            if (systemHiddenTags.get(tag) && !isOwner) {
              hidden.tags++;
              return false;
            }
          }
          return true;
        })
        .map(({ images, ...x }) => {
          const filteredImages = images?.filter((i) => {
            const userId = i.userId;
            const isOwner = ownedByViewer(userId);
            if ((isOwner || isModerator) && i.nsfwLevel === 0) return true;
            if (!Flags.intersects(i.nsfwLevel, browsingLevel)) return false;
            if (hiddenImages.get(i.id)) return false;
            for (const tag of i.tagIds ?? []) {
              if (hiddenTags.get(tag)) return false;
              if (systemHiddenTags.get(tag) && !isOwner) {
                return false;
              }
            }
            if (i.poi && poiDisabled && !isOwner) {
              hidden.poi++;
              return false;
            }
            if (i.minor && minorDisabled && !ownedByViewer(userId)) {
              hidden.minor++;
              return false;
            }
            return true;
          });

          if (filteredImages?.length === 0) {
            hidden.noImages++;
          }

          return filteredImages.length
            ? {
                ...x,
                images: filteredImages,
              }
            : null;
        })
        .filter(isDefined);

      return { items: bounties, hidden };
    case 'crucibles':
      const crucibles = value
        .filter((crucible) => {
          const userId = crucible.user.id;
          const isOwner = ownedByViewer(userId);
          if (!canViewNsfw && hasNsfwWords(crucible.name)) return false;
          if ((isOwner || isModerator) && crucible.nsfwLevel === 0) return true;
          if (!Flags.intersects(crucible.nsfwLevel, browsingLevel)) {
            hidden.browsingLevel++;
            return false;
          }
          if (hiddenUsers.get(crucible.user.id)) {
            hidden.users++;
            return false;
          }
          for (const tag of crucible.tags ?? []) {
            if (hiddenTags.get(tag)) {
              hidden.tags++;
              return false;
            }
            if (systemHiddenTags.get(tag) && !isOwner) {
              hidden.tags++;
              return false;
            }
          }

          const image = crucible.image;
          if (image) {
            if (!Flags.intersects(image.nsfwLevel, browsingLevel)) {
              hidden.browsingLevel++;
              return false;
            }
            if (hiddenImages.get(image.id)) {
              hidden.images++;
              return false;
            }
            for (const tag of image.tagIds ?? []) {
              if (hiddenTags.get(tag)) {
                hidden.tags++;
                return false;
              }
              if (systemHiddenTags.get(tag) && !isOwner) {
                hidden.tags++;
                return false;
              }
            }
          }

          return true;
        })
        .filter(isDefined);

      return { items: crucibles, hidden };
    case 'posts':
      const posts = value
        .filter((post) => {
          const userId = post.userId ?? post.user?.id;
          const isOwner = ownedByViewer(userId);
          if (!canViewNsfw && hasNsfwWords(post.title)) return false;
          if ((isOwner || isModerator) && post.nsfwLevel === 0) return true;
          if (!Flags.intersects(post.nsfwLevel, browsingLevel)) {
            hidden.browsingLevel++;
            return false;
          }
          if (userId && hiddenUsers.get(userId)) {
            hidden.users++;
            return false;
          }
          return true;
        })
        .map((post) => {
          const images = post.images;
          if (!images) return post;
          const filteredImages = images.filter((image) => {
            const userId = image.userId ?? image.user?.id;
            const isOwner = ownedByViewer(userId);
            if ((isOwner || isModerator) && image.nsfwLevel === 0) return true;
            if (!Flags.intersects(image.nsfwLevel, browsingLevel)) return false;
            if (hiddenImages.get(image.id)) return false;
            for (const tag of image.tagIds ?? []) {
              if (hiddenTags.get(tag)) return false;
              if (systemHiddenTags.get(tag) && !isOwner) {
                return false;
              }
            }
            if (image.poi && poiDisabled && !isOwner) {
              hidden.poi++;
              return false;
            }
            if (image.minor && minorDisabled && !ownedByViewer(userId)) {
              hidden.minor++;
              return false;
            }
            return true;
          });

          if (filteredImages.length === 0) {
            hidden.noImages++;
          }

          return filteredImages.length || showImageless
            ? { ...post, images: filteredImages }
            : null;
        })
        .filter(isDefined);

      return { items: posts, hidden };
    case 'tags': {
      const moderatedTagIds = moderatedTags
        .filter((x) => !!x.nsfwLevel && Flags.intersects(x.nsfwLevel, browsingLevel))
        .map((x) => x.id);
      const tags = value.filter((tag) => {
        if (!canViewNsfw && hasNsfwWords(tag.name)) return false;
        // A tag whose `Parent` the viewer hid goes with it — the rule `getTags` applies to
        // `excludedTagIds` on the server, which viewer-independent listings
        // (`tag.getCategories`) leave to the client by sending `parentIds`.
        if (hiddenTags.get(tag.id) || tag.parentIds?.some((id) => hiddenTags.get(id))) {
          hidden.tags++;
          return false;
        }

        if (systemHiddenTags.get(tag.id)) {
          hidden.tags++;
          return false;
        }

        if (
          !!tag.nsfwLevel &&
          tag.nsfwLevel > NsfwLevel.PG13 &&
          !moderatedTagIds.includes(tag.id)
        ) {
          hidden.browsingLevel++;
          return false;
        }
        return true;
      });

      return {
        items: tags,
        hidden,
      };
    }
    case 'tools':
      // No need to apply hidden preferences to tools
      return { items: value, hidden };
    case 'comics':
      // Comic nsfwLevel is a bit_or aggregate — ALL bits must fall within browsingLevel
      const comics = value.filter((comic) => {
        if (!canViewNsfw && comic.name && hasNsfwWords(comic.name)) return false;
        if (comic.nsfwLevel !== 0 && (comic.nsfwLevel & ~browsingLevel) !== 0) {
          hidden.browsingLevel++;
          return false;
        }
        const isOwner = ownedByViewer(comic.userId);
        for (const tag of comic.coverImageTagIds ?? []) {
          if (hiddenTags.get(tag)) {
            hidden.tags++;
            return false;
          }

          if (systemHiddenTags.get(tag) && !isOwner) {
            hidden.tags++;
            return false;
          }
        }
        return true;
      });
      return { items: comics, hidden };
    case 'challenges':
      const challenges = value.filter((challenge) => {
        // createdById is the real creator now (the judge is a separate field), so this correctly
        // exempts the owner from their own challenge's browsing-level hide.
        const isOwner = ownedByViewer(challenge.createdById);
        if (isOwner || isModerator) return true;

        // The challenge's own rating — the highest level its `allowedNsfwLevel` permits — must
        // intersect the user's browsing level. Intersecting `allowedNsfwLevel` itself is too loose:
        // it's a multi-bit mask, so an R challenge that also allows PG would pass for a PG viewer.
        if (!Flags.intersects(challenge.nsfwLevel, browsingLevel)) {
          hidden.browsingLevel++;
          return false;
        }

        // Must have a cover image whose own nsfwLevel is visible at this browsing level
        if (
          !challenge.coverImage ||
          !Flags.intersects(challenge.coverImage.nsfwLevel, browsingLevel)
        ) {
          hidden.browsingLevel++;
          return false;
        }

        return true;
      });
      return { items: challenges, hidden };
    case 'model3d': {
      // Model3D feed gate. Mirrors the `'models'` branch but without a child
      // image gallery (the card surfaces a single thumbnail blurred client-side
      // via `ImageGuard2`, see `Model3DCard`) — so there's no `images`
      // sub-filter to apply here, just the per-row checks.
      const model3ds = value.filter((m) => {
        const userId = m.user.id;
        const isOwner = ownedByViewer(userId);
        if (!canViewNsfw && (hasNsfwWords(m.name ?? '') || m.nsfw === true)) return false;
        if (hiddenModel3Ds.get(m.id)) {
          hidden.models++;
          return false;
        }
        if ((isOwner || isModerator) && m.nsfwLevel === 0) return true;
        if (!Flags.intersects(m.nsfwLevel, browsingLevel)) {
          hidden.browsingLevel++;
          return false;
        }
        if (userId && hiddenUsers.get(userId)) {
          hidden.users++;
          return false;
        }
        for (const tag of m.tags ?? []) {
          if (hiddenTags.get(tag)) {
            hidden.tags++;
            return false;
          }
          if (systemHiddenTags.get(tag) && !isOwner) {
            hidden.tags++;
            return false;
          }
        }
        if (m.minor && minorDisabled && !ownedByViewer(userId)) {
          hidden.minor++;
          return false;
        }
        if (m.poi && poiDisabled && !isOwner) {
          hidden.poi++;
          return false;
        }
        return true;
      });
      return { items: model3ds, hidden };
    }
    default:
      throw new Error('unhandled hidden user preferences filter type');
  }
}

type BaseImage = {
  id: number;
  userId?: number | null;
  user?: { id: number };
  tagIds?: number[];
  nsfwLevel: number;
  poi?: boolean;
  minor?: boolean;
  prompt?: string;
};

type BaseModel = {
  id: number;
  user: { id: number };
  images: {
    id: number;
    tags?: number[];
    nsfwLevel: number;
    userId?: number;
    poi?: boolean;
    minor?: boolean;
  }[];
  tags?: number[];
  nsfwLevel: number;
  nsfw?: boolean;
  name?: string | null;
  sfwName?: string | null;
  hasSfwFace?: boolean;
  minor?: boolean;
  poi?: boolean;
};

type BaseArticle = {
  id: number;
  user: { id: number };
  nsfwLevel: number;
  userNsfwLevel: number;
  tags?: {
    id: number;
  }[];
  title?: string | null;
  coverImage?: {
    id: number;
    tags: number[];
    nsfwLevel: number;
    blockedFor?: string | null;
    poi?: boolean;
    minor?: boolean;
  };
};

type BaseUser = {
  id: number;
};

type BaseCollection = {
  id: number;
  userId?: number | null;
  user?: { id: number };
  nsfwLevel: number;
  image: {
    id: number;
    tagIds?: number[];
    nsfwLevel: number;
    userId: number;
    poi?: boolean;
    minor?: boolean;
  } | null;
  images: {
    id: number;
    tagIds?: number[];
    nsfwLevel: number;
    userId: number;
    poi?: boolean;
    minor?: boolean;
  }[];
};

type BaseBounty = {
  id: number;
  user: { id: number };
  tags?: number[];
  nsfwLevel: number;
  nsfw?: boolean;
  name?: string | null;
  images: {
    id: number;
    tagIds?: number[];
    nsfwLevel: number;
    userId: number;
    poi?: boolean;
    minor?: boolean;
  }[];
};

type BasePost = {
  // id: number;
  userId?: number;
  user?: { id: number };
  nsfwLevel: number;
  title?: string | null;
  images?: {
    id: number;
    tagIds?: number[];
    nsfwLevel: number;
    userId?: number;
    user?: { id: number };
    poi?: boolean;
    minor?: boolean;
  }[];
};

type BaseTag = {
  id: number;
  nsfwLevel?: number;
  name?: string | null;
  /** `Parent` tags (TagsOnTags); hiding one hides this tag too. */
  parentIds?: number[];
};

type BaseTool = {
  id: number;
};

type BaseComic = {
  id: number;
  nsfwLevel: number;
  name?: string;
  userId?: number;
  coverImageTagIds?: number[] | null;
};

type BaseChallenge = {
  id: number;
  nsfwLevel: number;
  allowedNsfwLevel: number;
  coverImage: { id: number; nsfwLevel: number } | null;
  createdById: number;
};

type BaseModel3D = {
  id: number;
  user: { id: number };
  tags?: number[];
  nsfwLevel: number;
  nsfw?: boolean;
  name?: string | null;
  minor?: boolean;
  poi?: boolean;
};

type BaseCrucible = {
  id: number;
  user: { id: number };
  tags?: number[];
  nsfwLevel: number;
  nsfw?: boolean;
  name?: string | null;
  image?: {
    id: number;
    tagIds?: number[];
    nsfwLevel: number;
    nsfw?: boolean;
    userId?: number;
  } | null;
};

export type BaseDataTypeMap = {
  images: BaseImage[];
  songs: BaseImage[];
  models: BaseModel[];
  articles: BaseArticle[];
  users: BaseUser[];
  collections: BaseCollection[];
  bounties: BaseBounty[];
  crucibles: BaseCrucible[];
  posts: BasePost[];
  tags: BaseTag[];
  tools: BaseTool[];
  comics: BaseComic[];
  challenges: BaseChallenge[];
  model3d: BaseModel3D[];
};
