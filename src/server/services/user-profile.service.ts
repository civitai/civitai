import { Prisma } from '@prisma/client';
import { dbRead, dbWrite } from '~/server/db/client';
import { imageForViewer } from '~/shared/utils/image-blocked';
import { assertNotDealFileImages } from '~/server/services/deal-file-image';
import type { EventViewer } from '~/server/events/event-access';
import { withoutHiddenEventDecorations } from '~/server/events/event-decoration-access';
import { getDbWithoutLag, kyselyMatching } from '~/server/db/db-lag-helpers';
import { FLIPT_FEATURE_FLAGS, isFlipt } from '~/server/flipt/client';
import {
  readUserWithProfileAndPictureGateViaKysely,
  readUserWithProfileViaPrisma,
} from '~/server/services/hot-reads-9.reads';
import type {
  AddToShowcaseSectionSchema,
  GetUserProfileSchema,
  PrivacySettingsSchema,
  ProfileSectionSchema,
  ProfileSectionType,
  SetPinnedItemSchema,
  SetShowcaseSectionsSchema,
  ShowcaseItemSchema,
  ShowcaseSectionSchema,
  UserProfileUpdateSchema,
} from '~/server/schema/user-profile.schema';
import {
  customShowcaseKey,
  customShowcaseKeyPrefix,
  pageThemeColors,
  profilePinnedItemsLimit,
  showcaseSectionLimits,
  showcaseSectionTypes,
} from '~/server/schema/user-profile.schema';
import { publishedImageWhere } from '~/server/selectors/image.selector';
import type { ImageMetaProps } from '~/server/schema/image.schema';
import {
  ArticleIngestionStatus,
  ArticleStatus,
  Availability,
  ImageIngestionStatus,
  ModelModifier,
  ModelStatus,
} from '~/shared/utils/prisma/enums';
import { isDefined } from '~/utils/type-guards';
import { servableProfilePicture } from '~/server/services/profile-picture.servable';
import {
  listableFoldersWhere,
  seesAllFolders,
} from '~/server/services/profile-folder-reads.service';
import { servableArticleImage } from '~/shared/utils/article-card-image';
import { ownerMediaAllowed } from '~/server/common/image-block-marker';
import { isRestrictedImage } from '~/shared/utils/restricted-image';
import { hideForBannedOwner } from '~/shared/utils/banned-profile';
import { nsfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { getProfilePictureOfUser } from '~/server/services/profile-picture.sql';
import { enqueueImageIngestion } from '~/server/services/image.service';
import type { UserMeta } from '~/server/schema/user.schema';
import { getUserBanDetails } from '~/utils/user-helpers';
import { publicMemorial } from '~/server/services/memorial.service';
import { sanitizeProvenance } from '~/server/services/orchestrator/remix-provenance';
import { pickClientStillImageColumns } from '~/server/utils/image-columns';
import {
  assertClientImageUrlsUsable,
  assertClientKeysIssuedToCaller,
} from '~/server/services/image-url-ownership';
import {
  throwAuthorizationError,
  throwBadRequestError,
  throwConflictError,
  throwNotFoundError,
} from '~/server/utils/errorHandling';
import {
  getUserContentOverview as getUserContentOverviewFromCache,
  getUserContentOverviewPublic as getUserContentOverviewPublicFromCache,
  getUserContentOverviewSfw as getUserContentOverviewSfwFromCache,
} from '~/server/redis/caches';
import { userUpdateCounter } from '~/server/prom/client';
import { getAllAvailableProfileSections } from '~/components/Profile/profile.utils';
import { usersSearchIndex } from '~/server/search-index';
import { SearchIndexUpdateQueueAction } from '~/server/common/enums';
import type { ColorDomain } from '~/shared/constants/domain.constants';
import { isShowcaseHiddenOn } from '~/shared/constants/profile-showcase.constants';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';
import { queueScamScan } from '~/server/services/text-scan/scam-scan-queue';
import {
  assertPageCustomizationAllowed,
  imagesHiddenFromModerator,
  parsePinnedItems,
} from '~/server/services/profile-customization.service';

export type UserContentOverviewVariant = 'public' | 'sfw' | 'all';

export const getUserContentOverview = async ({
  username,
  userId,
  variant = 'all',
  viewerId,
  isModerator,
}: {
  username?: string;
  userId?: number;
  variant?: UserContentOverviewVariant;
  viewerId?: number;
  isModerator?: boolean;
}) => {
  if (!username && !userId) {
    throwBadRequestError('Either username or id must be provided');
  }

  if (!userId) {
    const user = await dbRead.user.findUnique({
      where: { username },
      select: { id: true },
    });

    if (!user) {
      throw throwNotFoundError('User not found');
    }

    userId = user.id;
  }

  const fetchFn =
    variant === 'public'
      ? getUserContentOverviewPublicFromCache
      : variant === 'sfw'
      ? getUserContentOverviewSfwFromCache
      : getUserContentOverviewFromCache;
  const data = await fetchFn([userId]);
  const overview = data[userId];
  // The cached count is what a visitor's Folders tab lists; the owner and moderators list them all.
  if (!overview || !seesAllFolders({ userId, viewerId, isModerator })) return overview;
  const folderCount = await dbRead.collection.count({
    where: listableFoldersWhere({ userId, seesAll: true }),
  });
  return { ...overview, folderCount };
};

/**
 * `domain` selects which stored variant of the split profile fields (cover image /
 * announcement / bio) the caller sees. The check must stay green vs. not-green:
 * `civitai.red` is configured as blue's primary too, so the request's resolved color
 * is `blue` there and a `domain === 'red'` check would never fire in production.
 */
export const getUserWithProfile = async ({
  username,
  id,
  isModerator,
  sessionUserId,
  eventViewer = { id: sessionUserId },
  domain,
  sessionUsername,
  fromReplica = false,
}: GetUserProfileSchema & {
  isModerator?: boolean;
  sessionUserId?: number;
  sessionUsername?: string | null;
  /**
   * A visitor's page view, served from the replica (unless high-replication-lag mode is on). The
   * owner and moderators read the primary, so their own edits show at once.
   */
  fromReplica?: boolean;
  /**
   * Who the event preview gate is asked about: the request's `eventViewerOf`. Without one it is the
   * session user as a non-moderator, never `isModerator`, which a scoped token may carry.
   */
  eventViewer?: EventViewer;
  domain?: ColorDomain;
}) => {
  if (!username && !id) {
    throwBadRequestError('Either username or id must be provided');
  }
  const viaKysely = await isFlipt(FLIPT_FEATURE_FLAGS.KYSELY_HOT_READS_9);
  const readRow = (db: typeof dbRead | typeof dbWrite) =>
    viaKysely
      ? readUserWithProfileAndPictureGateViaKysely(kyselyMatching(db), { id, username })
      : // No gate fields on the Prisma read: the servable-profile-picture extension already gated it.
        readUserWithProfileViaPrisma(db, { id, username }).then((user) => ({
          user,
          pictureBlockedFor: null,
          pictureNeedsReview: null,
        }));

  const ownView =
    (id !== undefined && id === sessionUserId) ||
    (!!username && username.toLowerCase() === sessionUsername?.toLowerCase());
  const visitorDb = fromReplica && !isModerator && !ownView ? await getDbWithoutLag() : dbWrite;
  const readVisitorRow = async () => {
    if (visitorDb === dbWrite) return readRow(dbWrite);
    let row;
    try {
      row = await readRow(visitorDb);
    } catch (error) {
      // A signed-in viewer missing from the replica may be the owner just renamed or created.
      const notFound =
        error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2025';
      if (notFound && sessionUserId !== undefined) return readRow(dbWrite);
      throw error;
    }
    // A stale session username can hide an own view; a missing profile may only be lagging, and
    // the primary decides whether to create it.
    if (row.user.id === sessionUserId || !row.user.profile?.userId) return readRow(dbWrite);
    return row;
  };

  const getUser = async ({
    user,
    pictureBlockedFor,
    pictureNeedsReview,
  }: Awaited<ReturnType<typeof readRow>>) => {
    // Becuase this is a view, it might be slow and we prefer to get the stats in a separate query
    // Ideally, using dbRead.
    const stats = await dbRead.userStat.findFirst({
      where: {
        userId: user.id,
      },
      select: {
        downloadCountAllTime: true,
        thumbsUpCountAllTime: true,
        followerCountAllTime: true,
        reactionCountAllTime: true,
        uploadCountAllTime: true,
        generationCountAllTime: true,
      },
    });

    const { profile } = user;
    const userMeta = (user.meta ?? {}) as UserMeta;
    const sameUser = sessionUserId === user.id;
    const canEdit = !!isModerator || sameUser;

    const shapeCoverImage = (coverImage: NonNullable<typeof profile>['coverImage']) => {
      if (!coverImage) return null;
      const hidden = isModerator
        ? isRestrictedImage(coverImage)
        : !servableArticleImage(coverImage);
      if (!sameUser && hidden) return null;
      if (sameUser && !isModerator && !ownerMediaAllowed(coverImage)) return null;

      // The header's review badge moderates from the raw state.
      return imageForViewer(
        {
          ...coverImage,
          meta: coverImage.meta as ImageMetaProps | null,
          metadata: coverImage.metadata as MixedObject,
          tags: coverImage.tags.map((t) => t.tag),
        },
        !!isModerator
      );
    };

    const defaultCoverImage = shapeCoverImage(profile?.coverImage ?? null);
    const sfwCoverImage = shapeCoverImage(profile?.sfwCoverImage ?? null);

    const hideBannedProfile = hideForBannedOwner({
      bannedAt: user.bannedAt,
      isOwner: sameUser,
      isModerator,
    });
    const green = domain === 'green';
    const useSfwBio = green && profile?.sfwBio != null;
    const useSfwMessage = green && profile?.sfwMessage != null;
    const useSfwCoverImage = green && profile?.sfwCoverImageId != null;

    const creatorShopEnabled =
      (user.settings as { creatorShop?: { enabled?: boolean } } | null)?.creatorShop?.enabled ===
      true;

    // Only the fact, never the settings blob. The tab is hidden from visitors
    // when it is set — the book's own payload refuses the content separately, so
    // this decides a nav item and nothing else.
    const stickerBookHidden =
      (user.settings as { hideStickerBook?: boolean } | null)?.hideStickerBook === true;

    // The owner and moderators edit every section, so only other viewers lose the ones hidden on
    // this site, and with them the rows that place them.
    const showcaseSections = (profile?.showcaseSections ?? []) as ShowcaseSectionSchema[];
    const hiddenSectionKeys = new Set<string>(
      canEdit
        ? []
        : showcaseSections
            .filter((section) => isShowcaseHiddenOn(section.hiddenOn, domain))
            .map((section) => customShowcaseKey(section.id))
    );

    const profilePicture = canEdit
      ? await withoutRestrictedPictureFor(
          sameUser,
          user.profilePicture ??
            (viaKysely ? null : await getProfilePictureOfUser(dbWrite, user.id))
        )
      : servableProfilePicture(
          user.profilePicture,
          pictureNeedsReview,
          await isPictureModelRestricted(user.profilePicture),
          pictureBlockedFor
        );
    return {
      ...user,
      profilePicture: profilePicture && imageForViewer(profilePicture, false),
      // Claim keys are owner-only; withheld from every other viewer, moderators included.
      cosmetics: (await withoutHiddenEventDecorations(user.cosmetics, eventViewer)).map((c) => ({
        ...c,
        claimKey: sameUser ? c.claimKey : null,
      })),
      meta: undefined,
      memorial: publicMemorial(userMeta),
      // Never leak the private settings blob; expose only whether the shop is public.
      settings: undefined,
      creatorShopEnabled,
      stickerBookHidden,
      ...getUserBanDetails({
        meta: userMeta,
        isModerator: isModerator ?? false,
      }),
      stats: stats,
      profile: {
        ...profile,
        privacySettings: (profile?.privacySettings ?? {}) as PrivacySettingsSchema,
        profileSectionsSettings: (
          (profile?.profileSectionsSettings ?? []) as ProfileSectionSchema[]
        ).filter(({ key }) => !hiddenSectionKeys.has(key)),
        showcaseItems: (profile?.showcaseItems ?? []) as ShowcaseItemSchema[],
        showcaseSections: showcaseSections.filter(
          (section) => !hiddenSectionKeys.has(customShowcaseKey(section.id))
        ),
        location: hideBannedProfile ? null : profile?.location ?? null,
        bio: hideBannedProfile ? null : (useSfwBio ? profile?.sfwBio : profile?.bio) ?? null,
        message: hideBannedProfile
          ? null
          : (useSfwMessage ? profile?.sfwMessage : profile?.message) ?? null,
        messageAddedAt: hideBannedProfile
          ? null
          : (useSfwMessage ? profile?.sfwMessageAddedAt : profile?.messageAddedAt) ?? null,
        coverImageId: hideBannedProfile
          ? null
          : (useSfwCoverImage ? profile?.sfwCoverImageId : profile?.coverImageId) ?? null,
        coverImage: hideBannedProfile ? null : useSfwCoverImage ? sfwCoverImage : defaultCoverImage,
        // Both stored variants, for the profile editor only. A visitor on the green
        // domain must never receive the mature copy it is being shown instead of.
        defaultBio: canEdit ? profile?.bio ?? null : null,
        defaultMessage: canEdit ? profile?.message ?? null : null,
        defaultMessageAddedAt: canEdit ? profile?.messageAddedAt ?? null : null,
        defaultCoverImage: canEdit ? defaultCoverImage : null,
        sfwBio: canEdit ? profile?.sfwBio ?? null : null,
        sfwMessage: canEdit ? profile?.sfwMessage ?? null : null,
        sfwMessageAddedAt: canEdit ? profile?.sfwMessageAddedAt ?? null : null,
        sfwCoverImageId: canEdit ? profile?.sfwCoverImageId ?? null : null,
        sfwCoverImage: canEdit ? sfwCoverImage : null,
      },
    };
  };

  const user = await getUser(await readVisitorRow());

  if (!user.profile?.userId) {
    // First time visit to this user's profile. Create base profile:
    await dbWrite.userProfile.upsert({
      where: { userId: user.id },
      create: {
        userId: user.id,
      },
      // Basically we wanna avoid a
      // racing condition where 2 users landed here and trigger
      // this at the same time.
      update: {},
      select: { userId: true },
    });

    return getUser(await readRow(dbWrite));
  }

  return user;
};

const isSameShowcaseItem = (a: ShowcaseItemSchema, b: ShowcaseItemSchema) =>
  a.entityType === b.entityType && a.entityId === b.entityId;

// Items already on the stored showcase are not re-checked: a model can be transferred away after
// it was showcased, and refusing it would make the whole profile form unsaveable.
export const assertShowcaseItemsOwned = async ({
  userId,
  isModerator,
  showcaseItems,
  currentShowcaseItems,
  allowedTypes = ['Model', 'Image'],
}: {
  userId: number;
  isModerator?: boolean;
  showcaseItems: ShowcaseItemSchema[];
  currentShowcaseItems: ShowcaseItemSchema[];
  allowedTypes?: ShowcaseItemSchema['entityType'][];
}) => {
  const addedItems = showcaseItems.filter(
    (item) => !currentShowcaseItems.some((current) => isSameShowcaseItem(current, item))
  );
  if (!addedItems.length) return;

  if (addedItems.some((item) => !allowedTypes.includes(item.entityType)))
    throw throwBadRequestError(`Only ${allowedTypes.join(', ')} items can be added to a showcase`);

  const idsOf = (entityType: ShowcaseItemSchema['entityType']) => [
    ...new Set(
      addedItems.filter((item) => item.entityType === entityType).map((item) => item.entityId)
    ),
  ];
  const imageIds = idsOf('Image');
  const modelIds = idsOf('Model');
  const articleIds = idsOf('Article');

  // Moderators included: a taken-down model is shown to no visitor, so it never joins a showcase.
  if (
    modelIds.length &&
    // primary: a takedown moments ago must already be refused.
    (await dbWrite.model.count({
      where: { id: { in: modelIds }, mode: ModelModifier.TakenDown },
    }))
  )
    throw throwBadRequestError('A taken-down model cannot be showcased');

  if (isModerator) return assertNotDealFileImages(imageIds, 'used here');

  // Primary, not replica: an image posted moments ago is the one most likely to be showcased.
  const [ownedImages, ownedModels, ownedArticles] = await Promise.all([
    imageIds.length
      ? dbWrite.image.findMany({
          where: { id: { in: imageIds }, userId },
          select: { id: true, ingestion: true, blockedFor: true },
        })
      : [],
    modelIds.length
      ? dbWrite.model.findMany({ where: { id: { in: modelIds }, userId }, select: { id: true } })
      : [],
    articleIds.length
      ? dbWrite.article.findMany({
          where: { id: { in: articleIds }, userId },
          select: { id: true },
        })
      : [],
  ]);

  if (
    ownedImages.length !== imageIds.length ||
    ownedModels.length !== modelIds.length ||
    ownedArticles.length !== articleIds.length
  )
    throw throwAuthorizationError('You can only add your own content to your showcase');
  if (ownedImages.some((image) => !ownerMediaAllowed(image)))
    throw throwBadRequestError('A blocked image cannot be added to your showcase');
  await assertNotDealFileImages(imageIds, 'used here');
};

const toShowcaseItems = (sections: ShowcaseSectionSchema[]): ShowcaseItemSchema[] =>
  sections.flatMap(({ type, items }) => items.map((entityId) => ({ entityType: type, entityId })));

export const setShowcaseSections = async ({
  userId,
  sections,
  ifUnchangedFrom,
}: SetShowcaseSectionsSchema & {
  userId: number;
  /** Save only if the stored sections still equal these; refused as a conflict otherwise. */
  ifUnchangedFrom?: ShowcaseSectionSchema[];
}) => {
  await throwOnBlockedUserContent(
    sections.flatMap(({ title, button }) => [title, button?.label, button?.url]),
    { surface: 'userProfile', entityType: 'UserProfile', entityId: userId, userId }
  );

  const current = await dbWrite.userProfile.upsert({
    where: { userId },
    create: { userId },
    update: {},
    select: { showcaseSections: true },
  });

  // No moderator exemption: every item a save adds must be the saver's own. An item already
  // stored stays even if it has since changed owner.
  await assertShowcaseItemsOwned({
    userId,
    showcaseItems: toShowcaseItems(sections),
    currentShowcaseItems: toShowcaseItems(
      (current.showcaseSections ?? []) as ShowcaseSectionSchema[]
    ),
    allowedTypes: [...showcaseSectionTypes],
  });

  let saved: ShowcaseSectionSchema[];
  if (ifUnchangedFrom) {
    const { count } = await dbWrite.userProfile.updateMany({
      where: { userId, showcaseSections: { equals: ifUnchangedFrom } },
      data: { showcaseSections: sections },
    });
    if (!count) throw throwConflictError('Your showcase changed while saving. Try again.');
    saved = sections;
  } else {
    const updated = await dbWrite.userProfile.update({
      where: { userId },
      data: { showcaseSections: sections },
      select: { showcaseSections: true },
    });
    saved = updated.showcaseSections as ShowcaseSectionSchema[];
  }
  // Every save. scanEntity skips the submit when the profile's combined text hashes the same as
  // its last successful scan, or as one still in flight.
  queueScamScan({ entityType: 'UserProfile', entityId: userId });

  return saved;
};

// One answer for "not yours" and "can't be shown", so the reply says nothing about another user's
// item.
const isOwnServableItem = async ({
  userId,
  entityType,
  entityId,
}: Pick<AddToShowcaseSectionSchema, 'entityType' | 'entityId'> & { userId: number }) => {
  const select = { id: true } as const;
  switch (entityType) {
    case 'Image':
      // primary: an item published moments ago is the likeliest to be added.
      return !!(await dbWrite.image.findFirst({
        where: {
          id: entityId,
          userId,
          ...publishedImageWhere(),
          ingestion: { notIn: [ImageIngestionStatus.Blocked, ImageIngestionStatus.NotFound] },
        },
        select,
      }));
    case 'Model':
      // primary: an item published moments ago is the likeliest to be added.
      return !!(await dbWrite.model.findFirst({
        where: {
          id: entityId,
          userId,
          status: ModelStatus.Published,
          deletedAt: null,
          tosViolation: false,
          availability: { not: Availability.Private },
          // No modifier: the section feed drops Archived, so one would take a slot and never show.
          mode: null,
        },
        select,
      }));
    case 'Article':
      // Pending/Rescan pass: the section's feed shows other viewers only Scanned articles.
      // primary: an item published moments ago is the likeliest to be added.
      return !!(await dbWrite.article.findFirst({
        where: {
          id: entityId,
          userId,
          status: ArticleStatus.Published,
          publishedAt: { lte: new Date() },
          tosViolation: false,
          ingestion: { not: ArticleIngestionStatus.Blocked },
          availability: { not: Availability.Private },
        },
        select,
      }));
  }
};

const notShowableMessage: Record<AddToShowcaseSectionSchema['entityType'], string> = {
  Image: 'Only your own images in a published post can be showcased',
  Model: 'Only your own published models can be showcased',
  Article: 'Only your own published articles can be showcased',
};

/** Adds one of the caller's items to the front of one of their sections of its type. */
export const addToShowcaseSection = async ({
  userId,
  sectionId,
  entityType,
  entityId,
}: AddToShowcaseSectionSchema & { userId: number }) => {
  // primary: the sections read here are written back whole below.
  const profile = await dbWrite.userProfile.findUnique({
    where: { userId },
    select: { showcaseSections: true },
  });
  const sections = (profile?.showcaseSections ?? []) as ShowcaseSectionSchema[];
  const section = sections.find((s) => s.id === sectionId && s.type === entityType);
  if (!section) throw throwNotFoundError('Showcase section not found');
  if (section.items.includes(entityId)) return { added: false, sections };
  if (section.items.length >= showcaseSectionLimits.items)
    throw throwBadRequestError(
      `This section is full: it holds up to ${showcaseSectionLimits.items} items`
    );

  if (!(await isOwnServableItem({ userId, entityType, entityId })))
    throw throwBadRequestError(notShowableMessage[entityType]);

  const updated = await setShowcaseSections({
    userId,
    sections: sections.map((s) => (s === section ? { ...s, items: [entityId, ...s.items] } : s)),
    ifUnchangedFrom: sections,
  });
  return { added: true, sections: updated };
};

type ProfileImageField = 'coverImage' | 'sfwCoverImage' | 'backgroundImage' | 'sfwBackgroundImage';

export const updateUserProfile = async ({
  // profileImage,
  isModerator,
  socialLinks,
  sponsorshipLinks,
  // badgeId,
  // nameplateId,
  userId,
  coverImage,
  sfwCoverImage,
  backgroundImage,
  sfwBackgroundImage,
  pageTheme,
  sfwPageTheme: sfwPageThemeInput,
  // leaderboardShowcase,
  // profilePicture,
  creatorCardStatsPreferences,
  domain,
  sessionUserId,
  profileRedesign = false,
  asModerator = false,
  ...profile
}: UserProfileUpdateSchema & {
  userId: number;
  isModerator?: boolean;
  /** The moderator view the editor's profile read had (`actsAsModerator`). */
  asModerator?: boolean;
  domain?: ColorDomain;
  /** Without it a save touching the redesign's page fields is refused, and hidden tabs and section widths stay as stored. */
  profileRedesign?: boolean;
  /** Who saved it: a moderator may save another user's profile, and is answered as a viewer. */
  sessionUserId: number;
}) => {
  // Both domain variants, not just the field being edited: the SFW override and the field it
  // overrides are independently writable and independently rendered, so checking one leaves the
  // other as an unchecked way to put the same text on a profile page.
  //
  // 🔴 `isModerator` is load-bearing here, not decoration. `updateUserProfileHandler` routes a
  // moderator to ANOTHER user's profile, and this form round-trips every stored field — so
  // without it, a moderator clearing a spam bio is refused over a field they were not editing,
  // and no path through this service can clear it. The guard would block the cleanup it exists
  // to prompt.
  await throwOnBlockedUserContent(
    [
      profile.bio,
      profile.sfwBio,
      profile.message,
      profile.sfwMessage,
      profile.location,
      profile.about,
      ...(socialLinks?.map((link) => link.url) ?? []),
      ...(sponsorshipLinks?.map((link) => link.url) ?? []),
    ],
    { isModerator, surface: 'userProfile', entityType: 'UserProfile', entityId: userId, userId }
  );

  // `sessionUserId` is what populates the `default*`/`sfw*` fields compared below — they are
  // withheld from anyone who can't edit the profile. Drop it and both read back null, so every
  // save looks like a changed announcement and re-stamps `messageAddedAt`.
  const current = await getUserWithProfile({ id: userId, sessionUserId: userId }); // Ensures user exists && has a profile record.
  const sfwPageTheme = sfwPageThemeInput && pageThemeColors(sfwPageThemeInput);

  await assertPageCustomizationAllowed({
    userId,
    profileRedesign,
    backgroundImage,
    sfwBackgroundImage,
    pageTheme,
    sfwPageTheme,
    about: profile.about,
  });

  if (profile.privacySettings && !profileRedesign) {
    const stored = current.profile?.privacySettings as PrivacySettingsSchema | undefined;
    profile.privacySettings = { ...profile.privacySettings, hiddenTabs: stored?.hiddenTabs };
  }

  // A `custom:<id>` row only places a section that exists. A user who never had the flag has
  // none, so none of their rows survive.
  if (profile.profileSectionsSettings) {
    // Section widths are the redesign's: without the flag each section keeps the width it has.
    if (!profileRedesign) {
      const storedWidths = new Map(
        ((current.profile?.profileSectionsSettings ?? []) as ProfileSectionSchema[]).map(
          (section) => [section.key, section.width]
        )
      );
      profile.profileSectionsSettings = profile.profileSectionsSettings.map(
        ({ width: _width, ...section }) => {
          const width = storedWidths.get(section.key);
          return width ? { ...section, width } : section;
        }
      );
    }
    // The holiday section opens a private tree to strangers' hangs. Only setProfileSectionEnabled
    // (the Tree Farm toggle, flag-gated and compare-and-set) changes it; this save puts back the
    // stored row, read under a lock in the transaction below.
    profile.profileSectionsSettings = profile.profileSectionsSettings.filter(
      (section) => section.key !== 'holiday'
    );
    const sectionKeys = new Set(
      ((current.profile?.showcaseSections ?? []) as ShowcaseSectionSchema[]).map((s) =>
        customShowcaseKey(s.id)
      )
    );
    profile.profileSectionsSettings = profile.profileSectionsSettings.filter(
      ({ key }) => !key.startsWith(customShowcaseKeyPrefix) || sectionKeys.has(key as never)
    );
  }

  if (profile.showcaseItems)
    await assertShowcaseItemsOwned({
      userId,
      // A moderator may curate another user's showcase, never fill their own with others' items.
      isModerator: asModerator && sessionUserId !== userId,
      showcaseItems: profile.showcaseItems,
      currentShowcaseItems: (current.profile?.showcaseItems ?? []) as ShowcaseItemSchema[],
    });

  // A cover with no `id` is created from its client url below. Checked before any write, so a
  // refused cover leaves the whole save unapplied.
  const newCoverUrls = [coverImage, sfwCoverImage, backgroundImage, sfwBackgroundImage].map(
    (image) => (image && !image.id ? image.url : null)
  );
  await assertClientImageUrlsUsable({ urls: newCoverUrls, userId, site: 'profile-cover' });
  await assertClientKeysIssuedToCaller({
    site: 'profile-cover',
    urls: newCoverUrls,
    userId,
    alsoIssuedTo: sessionUserId,
  });

  // We can safely update creatorCardStatsPreferences out of the transaction as it's not critical
  if (creatorCardStatsPreferences) {
    // Parameterised: the payload is bound, not spliced into a string literal.
    // `JSON.stringify` escapes `"` and `\` but not `'`, so a preference value holding an
    // apostrophe used to close the literal early and corrupt the statement — the write
    // then failed instead of being stored. `creatorCardStatsPreferences` is
    // `z.array(z.string()).max(3)` on `userProfileUpdateSchema`, so the strings arrive
    // here exactly as the caller sent them.
    await dbWrite.$executeRaw`
        UPDATE "User"
        SET "publicSettings" = jsonb_set(
          "publicSettings",
          '{creatorCardStatsPreferences}',
          ${JSON.stringify(creatorCardStatsPreferences)}::jsonb
        )
        WHERE "id" = ${userId}`;

    userUpdateCounter?.inc({ location: 'user-profile.service:updateProfile' });
  }

  // A stored image the editor's read withheld never reached the form, so the null it sends back
  // keeps it: for the owner, a cover or background `ownerMediaAllowed` refuses; for a moderator
  // editing someone else's profile, a restricted image.
  const withheld: Partial<Record<ProfileImageField, boolean>> = {};
  const sentNull = (
    [
      ['coverImage', coverImage],
      ['sfwCoverImage', sfwCoverImage],
      ['backgroundImage', backgroundImage],
      ['sfwBackgroundImage', sfwBackgroundImage],
    ] as const
  ).filter(([, image]) => image === null);
  if (!asModerator && sentNull.length) {
    const block = { select: { ingestion: true, blockedFor: true } };
    // primary: it decides what this save keeps.
    const stored = await dbWrite.userProfile.findUnique({
      where: { userId },
      select: {
        coverImage: block,
        sfwCoverImage: block,
        backgroundImage: block,
        sfwBackgroundImage: block,
      },
    });
    for (const [field] of sentNull) {
      const image = stored?.[field];
      withheld[field] = !!image && !ownerMediaAllowed(image);
    }
  }
  const hiddenFromEditor =
    isModerator && sessionUserId !== userId ? await imagesHiddenFromModerator(userId) : null;
  const asEdited = (image: UserProfileUpdateSchema['coverImage'], field: ProfileImageField) =>
    image === null && (withheld[field] || hiddenFromEditor?.[field]) ? undefined : image;

  const buildCoverImageUpdate = (
    image: UserProfileUpdateSchema['coverImage'],
    purpose: 'coverImage' | 'profileBackground' = 'coverImage'
  ) =>
    image !== undefined && !image?.id
      ? image === null
        ? { disconnect: true }
        : {
            connectOrCreate: {
              where: { id: image.id ?? -1 },
              create: {
                ...pickClientStillImageColumns(image),
                meta:
                  (sanitizeProvenance(image?.meta as Record<string, unknown> | null | undefined) as
                    | Prisma.JsonObject
                    | undefined) ?? Prisma.JsonNull,
                metadata: { [purpose]: true, userId },
                userId,
                resources: undefined,
              },
            },
          }
      : undefined;

  const updatedCoverImages = await dbWrite.$transaction(
    async (tx) => {
      // const shouldUpdateCosmetics = badgeId !== undefined || nameplateId !== undefined;
      // const payloadCosmeticIds: number[] = [];

      // if (badgeId) payloadCosmeticIds.push(badgeId);
      // if (nameplateId) payloadCosmeticIds.push(nameplateId);

      // const shouldUpdateUser = shouldUpdateCosmetics || profileImage || leaderboardShowcase;

      // if (shouldUpdateUser) {
      //   await tx.user.update({
      //     where: {
      //       id: userId,
      //     },
      //     data: {
      //       image: profileImage,
      //       leaderboardShowcase,
      //       profilePicture:
      //         profilePicture === null
      //           ? { delete: true }
      //           : profilePicture
      //           ? {
      //               delete: true,
      //               upsert: {
      //                 where: { id: profilePicture.id },
      //                 update: {
      //                   ...profilePicture,
      //                   userId,
      //                 },
      //                 create: {
      //                   ...profilePicture,
      //                   userId,
      //                 },
      //               },
      //             }
      //           : undefined,
      //     },
      //   });

      //   if (shouldUpdateCosmetics) await equipCosmetic({ userId, cosmeticId: payloadCosmeticIds });

      //   if (leaderboardShowcase !== undefined) {
      //     await updateLeaderboardRank({ userIds: userId });
      //   }
      // }

      const links = [...(socialLinks ?? []), ...(sponsorshipLinks ?? [])];

      if (socialLinks !== undefined || sponsorshipLinks !== undefined) {
        await tx.userLink.deleteMany({
          where: {
            userId,
            id: {
              not: {
                in: links.map((l) => l.id).filter(isDefined),
              },
            },
          },
        });

        const parsed = links.map(({ url, id, type }) => ({
          type,
          url,
          userId,
          id,
        }));

        const toCreate = parsed.filter((x) => !x.id);
        const toUpdate = parsed.filter((x) => !!x.id);

        if (toCreate.length) {
          await tx.userLink.createMany({ data: toCreate });
        }

        if (toUpdate.length) {
          await Promise.all(
            toUpdate.map(
              async (userLink) =>
                await tx.userLink.updateMany({
                  where: { id: userLink.id, userId },
                  data: userLink,
                })
            )
          );
        }
      }

      if (profile.profileSectionsSettings) {
        // Locked, so a Tree Farm toggle committed during this save is the row kept, and one made
        // after it fails its compare-and-set instead of being overwritten.
        const [locked] = await tx.$queryRaw<{ sections: ProfileSectionSchema[] | null }[]>`
          SELECT "profileSectionsSettings" AS sections FROM "UserProfile"
          WHERE "userId" = ${userId} FOR UPDATE
        `;
        const storedHoliday = locked?.sections?.find((section) => section.key === 'holiday');
        if (storedHoliday) profile.profileSectionsSettings.push(storedHoliday);
      }

      const updatedProfile = await tx.userProfile.update({
        select: {
          userId: true,
          coverImage: { select: { id: true, url: true, ingestion: true, type: true } },
          sfwCoverImage: { select: { id: true, url: true, ingestion: true, type: true } },
          backgroundImage: { select: { id: true, url: true, ingestion: true, type: true } },
          sfwBackgroundImage: { select: { id: true, url: true, ingestion: true, type: true } },
        },
        where: { userId },
        data: {
          ...profile,
          // A Json column is cleared with DbNull; a plain null is not a JSON value to Prisma.
          pageTheme: pageTheme === null ? Prisma.DbNull : pageTheme,
          sfwPageTheme: sfwPageTheme === null ? Prisma.DbNull : sfwPageTheme,
          messageAddedAt:
            profile.message === undefined || profile.message === current?.profile?.defaultMessage
              ? undefined
              : profile.message
              ? new Date()
              : null,
          sfwMessageAddedAt:
            profile.sfwMessage === undefined || profile.sfwMessage === current?.profile?.sfwMessage
              ? undefined
              : profile.sfwMessage
              ? new Date()
              : null,
          coverImage: buildCoverImageUpdate(asEdited(coverImage, 'coverImage')),
          sfwCoverImage: buildCoverImageUpdate(asEdited(sfwCoverImage, 'sfwCoverImage')),
          backgroundImage: buildCoverImageUpdate(
            asEdited(backgroundImage, 'backgroundImage'),
            'profileBackground'
          ),
          sfwBackgroundImage: buildCoverImageUpdate(
            asEdited(sfwBackgroundImage, 'sfwBackgroundImage'),
            'profileBackground'
          ),
        },
      });

      return updatedProfile;
    },
    {
      timeout: 15000,
    }
  );

  // Ingest the cover image AFTER the transaction commits. ingestImage makes a
  // blocking external HTTP call to the image scanner; keeping it inside the
  // interactive transaction held the txn open past its 15s timeout whenever the
  // scanner was slow ("Transaction already closed: a commit cannot be executed
  // on an expired transaction"). Ingestion only needs the committed Image row,
  // not transactional atomicity with the profile write.
  //
  // Fire-and-forget on purpose: the profile is already saved, so a scanner
  // outage must NOT bubble up as "error updating your profile" on a successful
  // save. Recovery is guaranteed independently — the `trg_image_scan_queue`
  // trigger enqueues an ImageScan JobQueue row on the Pending insert, which the
  // `ingest-images` sweeper drains, so the cover image still gets scanned even
  // if this inline enqueue fails.
  const pendingCoverImages = [
    updatedCoverImages.coverImage,
    updatedCoverImages.sfwCoverImage,
    updatedCoverImages.backgroundImage,
    updatedCoverImages.sfwBackgroundImage,
  ]
    .filter(isDefined)
    .filter((image) => image.ingestion === ImageIngestionStatus.Pending);
  if (pendingCoverImages.length) {
    enqueueImageIngestion({
      images: pendingCoverImages,
      name: 'user-profile-cover-ingest',
      userId,
    });
  }

  await usersSearchIndex.queueUpdate([{ id: userId, action: SearchIndexUpdateQueueAction.Update }]);
  if (
    [profile.bio, profile.message, profile.sfwBio, profile.sfwMessage, profile.about].some(
      (v) => v !== undefined
    )
  )
    queueScamScan({ entityType: 'UserProfile', entityId: userId });

  return getUserWithProfile({ id: userId, sessionUserId, domain });
};

/**
 * A profile picture's `modelRestricted`, read only for a mature one: `profilePictureOf` drops the
 * flag the Kysely row selects.
 */
async function isPictureModelRestricted(picture: { id: number; nsfwLevel: number } | null) {
  if (!picture || (picture.nsfwLevel & nsfwBrowsingLevelsFlag) === 0) return false;
  const image = await dbRead.image.findUnique({
    where: { id: picture.id },
    select: { modelRestricted: true },
  });
  return image?.modelRestricted ?? true;
}

/** Null for a restricted picture unless `sameUser`: a moderator never sees one. */
async function withoutRestrictedPictureFor<T extends { id: number; nsfwLevel: number }>(
  sameUser: boolean,
  picture: T | null
) {
  if (sameUser || !(await isPictureModelRestricted(picture))) return picture;
  return null;
}

/**
 * Pins one of the owner's own images or models to their About tab, or unpins it. At most
 * `profilePinnedItemsLimit`; a pin past that is refused rather than dropping an older one.
 */
export async function setPinnedItem({
  userId,
  entityType,
  entityId,
  pinned,
}: SetPinnedItemSchema & { userId: number }) {
  // A profile row is created on first visit; pinning from a menu may come first.
  const profile = await dbWrite.userProfile.upsert({
    where: { userId },
    create: { userId },
    update: {},
    select: { pinnedItems: true },
  });
  // Pins whose item was deleted no longer show and could not be unpinned, so they free their slot.
  const current = await withoutGonePins(userId, parsePinnedItems(profile.pinnedItems));
  const item = { entityType, entityId } as ShowcaseItemSchema;
  const isPinned = current.some((pin) => isSameShowcaseItem(pin, item));
  if (pinned === isPinned) return current;

  if (pinned) {
    if (current.length >= profilePinnedItemsLimit)
      throw throwBadRequestError(
        `You can pin up to ${profilePinnedItemsLimit} items. Unpin one first.`
      );
    await assertShowcaseItemsOwned({
      userId,
      showcaseItems: [item],
      currentShowcaseItems: [],
      allowedTypes: ['Model', 'Image'],
    });
  }
  const next = pinned
    ? [...current, item]
    : current.filter((pin) => !isSameShowcaseItem(pin, item));

  // Only over the list just read, so two pins at once cannot push it past the limit.
  const { count } = await dbWrite.userProfile.updateMany({
    where: { userId, pinnedItems: { equals: profile.pinnedItems ?? [] } },
    data: { pinnedItems: next },
  });
  if (!count) throw throwConflictError('Your pinned items changed while saving. Try again.');
  return next;
}

/**
 * Turns one profile section on or off, leaving the rest as saved. A profile with no saved order is
 * given the default one first, or the new row alone would end its "Most recent first" default.
 */
export async function setProfileSectionEnabled({
  userId,
  key,
  enabled,
}: {
  userId: number;
  key: ProfileSectionType;
  enabled: boolean;
}) {
  const profile = await dbWrite.userProfile.upsert({
    where: { userId },
    create: { userId },
    update: {},
    select: { profileSectionsSettings: true },
  });
  const stored = (profile.profileSectionsSettings ?? []) as ProfileSectionSchema[];
  const current = stored.length ? stored : getAllAvailableProfileSections();
  const next = current.some((s) => s.key === key)
    ? current.map((s) => (s.key === key ? { ...s, enabled } : s))
    : [...current, { key, enabled }];
  // Only over the list just read, so a Customize profile save in between is not overwritten.
  const { count } = await dbWrite.userProfile.updateMany({
    where: { userId, profileSectionsSettings: { equals: profile.profileSectionsSettings ?? [] } },
    data: { profileSectionsSettings: next },
  });
  if (!count) throw throwConflictError('Your profile changed while saving. Try again.');
  return next;
}

/** The pins whose image or model still exists and is still the owner's. */
async function withoutGonePins(userId: number, pins: ShowcaseItemSchema[]) {
  if (!pins.length) return pins;
  const idsOf = (type: ShowcaseItemSchema['entityType']) =>
    pins.filter((pin) => pin.entityType === type).map((pin) => pin.entityId);
  const [images, models] = await Promise.all([
    // primary: decides what the write that follows keeps.
    dbWrite.image.findMany({ where: { id: { in: idsOf('Image') }, userId }, select: { id: true } }),
    // primary: as above.
    dbWrite.model.findMany({
      where: { id: { in: idsOf('Model') }, userId, status: { not: ModelStatus.Deleted } },
      select: { id: true },
    }),
  ]);
  const live = { Image: new Set(images.map((i) => i.id)), Model: new Set(models.map((m) => m.id)) };
  return pins.filter((pin) => live[pin.entityType as 'Image' | 'Model']?.has(pin.entityId));
}
