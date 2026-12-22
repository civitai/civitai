import type {
  CustomShowcaseKey,
  ProfileSectionSchema,
  ProfileSectionType,
  ShowcaseItemSchema,
  ShowcaseSectionSchema,
} from '~/server/schema/user-profile.schema';
import { customShowcaseKey, customShowcaseKeyPrefix } from '~/server/schema/user-profile.schema';
import type { UserOverview, UserWithProfile } from '~/types/router';
import { MediaType } from '~/shared/utils/prisma/enums';

/** Media the image sections show; songs have the Music section. */
export const PROFILE_IMAGE_MEDIA_TYPES = [MediaType.image, MediaType.video];

// Used to determine which sections are enabled by default when the user does not have them
// on the profile items' list. This is used such that when we add a new section, if we want to enforce
// all users to have it before they update their profile, we can.
export const defaultProfileSectionStatus: Record<ProfileSectionType, boolean> = {
  showcase: false,
  popularModels: true,
  popularArticles: false,
  modelsOverview: true,
  imagesOverview: true,
  recentReviews: true,
  shop: false,
  // Off by default: a creator running no sales should not get an empty section they never asked for.
  onSale: false,
  // Renders nothing until the creator has earned something, so it can be on for everyone.
  creatorJourney: true,
  recent: true,
  // Renders nothing for a creator with no songs.
  music: true,
  // Turned on from the player's own personal tree; drawn in the sidebar, not the main column.
  holiday: false,
  folders: false,
} as const;

export const profileSectionLabels: Record<ProfileSectionType, string> = {
  showcase: 'Showcase',
  popularModels: 'Most popular models',
  popularArticles: 'Most popular articles',
  modelsOverview: 'Models overview',
  imagesOverview: 'Images overview',
  recentReviews: 'Recent reviews',
  shop: 'Shop',
  onSale: 'On sale',
  creatorJourney: 'Creator Journey',
  recent: 'Most recent',
  music: 'Music',
  holiday: 'Holiday Tree Farm',
  folders: 'Folders',
} as const;
export const isCustomShowcaseKey = (key: string): key is CustomShowcaseKey =>
  key.startsWith(customShowcaseKeyPrefix);

export const getShowcaseSectionByKey = (
  key: string,
  showcaseSections: ShowcaseSectionSchema[] = []
) =>
  isCustomShowcaseKey(key)
    ? showcaseSections.find((s) => customShowcaseKey(s.id) === key)
    : undefined;

// A creator who never saved an order opens on "Most recent"; a saved order keeps its place and
// gets new sections at the end.
const defaultSectionOrder = (unsaved: boolean) => {
  const keys = Object.keys(defaultProfileSectionStatus) as ProfileSectionType[];
  return unsaved ? ['recent' as const, ...keys.filter((k) => k !== 'recent')] : keys;
};

/** Whether the user's saved settings turn this section on; a section with no row is off. */
export const isProfileSectionEnabled = (sections: unknown, key: ProfileSectionType) =>
  ((sections ?? []) as ProfileSectionSchema[]).some((s) => s.key === key && s.enabled);

/** Placed by its `custom:<id>` row; a row with no section is dropped and a section with no row goes last, enabled, so create/delete never rewrites `profileSectionsSettings`. */
export const getAllAvailableProfileSections = (
  userSections: ProfileSectionSchema[] = [],
  showcaseSections: ShowcaseSectionSchema[] = []
) => {
  const customKeys = showcaseSections.map((s) => customShowcaseKey(s.id));
  const sections: ProfileSectionSchema[] = [
    // Allows to filter items we've removed from available sections.
    ...userSections.filter(
      ({ key }) =>
        Object.keys(profileSectionLabels).includes(key) ||
        customKeys.includes(key as CustomShowcaseKey)
    ),
    ...defaultSectionOrder(userSections.length === 0)
      .filter((k) => !userSections.find((u) => u.key === k))
      .map((k) => ({
        key: k as ProfileSectionType,
        enabled: defaultProfileSectionStatus[k as ProfileSectionType],
      })),
    ...customKeys
      .filter((k) => !userSections.find((u) => u.key === k))
      .map((key) => ({ key, enabled: true })),
  ];

  return sections;
};

export const shouldDisplayUserNullState = ({
  overview,
  userWithProfile,
  showcaseSections = [],
  withRecentSection = false,
  withMusicSection = false,
  withFoldersSection = false,
  folderCount,
}: {
  overview?: Partial<UserOverview>;
  userWithProfile: UserWithProfile;
  /** Only when the viewer has the `profileShowcases` flag: otherwise they render nothing. */
  showcaseSections?: ShowcaseSectionSchema[];
  /** Only when the viewer has the `profileRedesign` flag: otherwise it renders nothing. */
  withRecentSection?: boolean;
  /** Only when the viewer has the `music` flag: otherwise it renders nothing. */
  withMusicSection?: boolean;
  /** Only when the viewer has the `profileRedesign` and `profileFolders` flags. */
  withFoldersSection?: boolean;
  /** The folders the Folders section would show; undefined until they load, like `overview`. */
  folderCount?: number;
}) => {
  if (userWithProfile.bannedAt) return true;
  const userSections = (userWithProfile?.profile?.profileSectionsSettings ??
    []) as ProfileSectionSchema[];

  const sections = getAllAvailableProfileSections(userSections, showcaseSections).filter(
    (s) =>
      (withRecentSection || s.key !== 'recent') &&
      (withMusicSection || s.key !== 'music') &&
      (withFoldersSection || s.key !== 'folders')
  );
  const sectionEnabled = sections.find((s) => s.enabled);

  if (!sectionEnabled) return true;

  const showcaseItems = (userWithProfile?.profile?.showcaseItems ?? []) as ShowcaseItemSchema[];

  const someSectionEnabled = (keys: ProfileSectionSchema['key'][]) => {
    return sections.find((s) => keys.includes(s.key) && s.enabled);
  };

  const hasCustomShowcase = showcaseSections.some(
    (s) => s.items.length > 0 && someSectionEnabled([customShowcaseKey(s.id)])
  );

  return (
    (folderCount === 0 || !someSectionEnabled(['folders'])) &&
    !hasCustomShowcase &&
    (showcaseItems.length === 0 || !someSectionEnabled(['showcase'])) &&
    (overview?.modelCount === 0 || !someSectionEnabled(['modelsOverview', 'popularModels'])) &&
    (overview?.imageCount === 0 || !someSectionEnabled(['imagesOverview'])) &&
    (overview?.articleCount === 0 || !someSectionEnabled(['popularArticles'])) &&
    ((overview?.imageCount === 0 && overview?.videoCount === 0 && overview?.articleCount === 0) ||
      !someSectionEnabled(['recent'])) &&
    (!overview?.hasReceivedReviews || !someSectionEnabled(['recentReviews'])) &&
    (!overview?.audioCount || !someSectionEnabled(['music']))
  );
};

/**
 * The legacy `UserProfile.message` banner is superseded by a live announcement, not replaced
 * by the feature flag: the `message` columns stay populated until the migration retires them,
 * so a creator with no announcement yet must keep the banner they have.
 */
export const shouldShowProfileMessage = ({
  message,
  userMuted,
  userBanned,
  announcementCount,
}: {
  message?: string | null;
  userMuted?: boolean;
  userBanned?: boolean;
  announcementCount: number;
}) => !!message && !userMuted && !userBanned && announcementCount === 0;

/** Recorded at upload as `Image.metadata.animated`, the way a cosmetic records `data.animated`. */
export const isAnimatedProfileImage = (image: { metadata?: unknown }) =>
  (image.metadata as { animated?: unknown } | null | undefined)?.animated === true;

/**
 * An animated banner is served as uploaded: the CDN's resized variant re-encodes every frame
 * lossily. A still one keeps the resized variant at `width`.
 */
export const profileBannerEdgeOptions = (image: { metadata?: unknown }, width: number) =>
  isAnimatedProfileImage(image) ? { original: true } : { width };
