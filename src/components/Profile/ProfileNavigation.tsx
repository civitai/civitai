import React from 'react';
import {
  IconApps,
  IconAssembly,
  IconBook,
  IconBook2,
  IconBookmark,
  IconCategory,
  IconCube,
  IconFolder,
  IconId,
  IconLayoutList,
  IconMusic,
  IconPencilMinus,
  IconPhoto,
  IconSettings,
  IconShoppingBag,
  IconSticker,
  IconTrophy,
  IconVideo,
} from '@tabler/icons-react';
import { useRouter } from 'next/router';
import { useProfileAchievements } from '~/components/CreatorJourney/useProfileAchievements';
import { openDialog } from '~/components/Dialog/openDialog';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { useProfileRedesignLayout } from '~/components/Profile/useProfileRedesignLayout';
import { canOpenProfileApps, canShowProfileAppsTab } from '~/components/Profile/profile-apps-tab';
import {
  applyHiddenProfileTabs,
  hideEmptyProfileTabs,
  isProfileHideableTab,
} from '~/components/Profile/profile-hidden-tabs';
import type { ProfileHiddenTabsModalProps } from '~/components/Profile/ProfileHiddenTabsModal';
import { trpc } from '~/utils/trpc';
import type { DataItem } from '~/components/HomeContentToggle/HomeStyleSegmentedControl';
import { HomeStyleSegmentedControl } from '~/components/HomeContentToggle/HomeStyleSegmentedControl';
import homeStyleClasses from '~/components/HomeContentToggle/HomeStyleSegmentedControl.module.css';
import { useCurrentUserSettings } from '~/components/UserSettings/hooks';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import type { PrivacySettingsSchema } from '~/server/schema/user-profile.schema';
import { getDisplayName, postgresSlugify } from '~/utils/string-helpers';

const openProfileHiddenTabs = (props: ProfileHiddenTabsModalProps) =>
  openDialog(() => import('~/components/Profile/ProfileHiddenTabsModal'), props);

type ProfileNavigationProps = {
  username: string;
};

const overviewPath = '[username]';

export const ProfileNavigation = ({ username }: ProfileNavigationProps) => {
  const router = useRouter();
  const features = useFeatureFlags();
  const currentUser = useCurrentUser();
  const settings = useCurrentUserSettings();
  const isProfileOwner =
    !!currentUser && postgresSlugify(currentUser.username) === postgresSlugify(username);
  const isModerator = currentUser?.isModerator ?? false;

  const {
    data: userOverview,
    isInitialLoading,
    isRefetching,
  } = trpc.userProfile.overview.useQuery({ username });
  const { data: user, isLoading: userLoading } = trpc.userProfile.get.useQuery({ username });
  const { count: achievementCount } = useProfileAchievements(user?.id);
  // The Apps tab shows only on a profile with an app this viewer could find in the store. The
  // count is the listing page's track-record read (cached server-side, shared React Query key),
  // and it is asked only when the tab could show at all: store access and an unbanned profile.
  const { data: appsTrackRecord } = trpc.appListings.getDeveloperTrackRecord.useQuery(
    { userId: user?.id ?? 0 },
    { enabled: !!user?.id && canOpenProfileApps(features, user) }
  );

  // A folder's own page sits under the Folders tab.
  const activePath = router.pathname.includes('/folders')
    ? 'folders'
    : router.pathname.split('/').pop() || overviewPath;
  const baseUrl = `/user/${username}`;

  const opts: Record<string, DataItem> = {
    [overviewPath]: {
      url: `${baseUrl}/`,
      icon: (props) => <IconAssembly {...props} />,
      label: 'Overview',
    },
    folders: {
      url: `${baseUrl}/folders`,
      icon: (props) => <IconFolder {...props} />,
      label: 'Folders',
      count: userOverview?.folderCount ?? 0,
      disabled: !features.profileRedesign || !features.profileFolders,
    },
    about: {
      url: `${baseUrl}/about`,
      icon: (props) => <IconId {...props} />,
      label: 'About',
      disabled: !features.profileRedesign,
    },
    models: {
      url: `${baseUrl}/models`,
      icon: (props) => <IconCategory {...props} />,
      count: userOverview?.modelCount ?? 0,
      disabled: !!user?.bannedAt,
    },
    posts: {
      url: `${baseUrl}/posts`,
      icon: (props) => <IconLayoutList {...props} />,
      count: userOverview?.postCount ?? 0,
      disabled: !!user?.bannedAt,
    },
    images: {
      url: `${baseUrl}/images`,
      icon: (props) => <IconPhoto {...props} />,
      count: userOverview?.imageCount ?? 0,
      disabled: !!user?.bannedAt,
    },
    videos: {
      url: `${baseUrl}/videos`,
      icon: (props) => <IconVideo {...props} />,
      count: userOverview?.videoCount ?? 0,
      disabled: !!user?.bannedAt,
    },
    music: {
      url: `${baseUrl}/music`,
      icon: (props) => <IconMusic {...props} />,
      count: userOverview?.audioCount ?? 0,
      disabled: !features.music || !!user?.bannedAt,
    },
    '3d-models': {
      url: `${baseUrl}/3d-models`,
      icon: (props) => <IconCube {...props} />,
      label: getDisplayName('3d-models'),
      count: userOverview?.model3dCount ?? 0,
      disabled: !features.model3dFeed || !!user?.bannedAt,
    },
    articles: {
      url: `${baseUrl}/articles`,
      icon: (props) => <IconPencilMinus {...props} />,
      count: userOverview?.articleCount ?? 0,
      disabled: !features.articles || !!user?.bannedAt,
    },
    comics: {
      url: `${baseUrl}/comics`,
      icon: (props) => <IconBook {...props} />,
      count: userOverview?.comicCount ?? 0,
      disabled: !features.comicCreator || !!user?.bannedAt,
    },
    storylines: {
      url: `${baseUrl}/storylines`,
      icon: (props) => <IconBook2 {...props} />,
      disabled: !features.storylines || !!user?.bannedAt,
    },
    apps: {
      url: `${baseUrl}/apps`,
      icon: (props) => <IconApps {...props} />,
      label: 'Apps',
      // Only on a profile with an app this viewer could find in the store. No count is rendered:
      // the store-visible set depends on the viewer.
      disabled: !canShowProfileAppsTab(features, user, appsTrackRecord?.appCount),
    },
    achievements: {
      url: `${baseUrl}/achievements`,
      icon: (props) => <IconTrophy {...props} />,
      label: 'Achievements',
      count: achievementCount,
      // Zero when the flag is off for the viewer, so this also hides it then.
      disabled: achievementCount === 0 || !!user?.bannedAt,
    },
    collections: {
      url: `${baseUrl}/collections`,
      icon: (props) => <IconBookmark {...props} />,
      count: userOverview?.collectionCount ?? 0,
      disabled: !!user?.bannedAt,
    },
    'sticker-book': {
      url: `${baseUrl}/sticker-book`,
      icon: (props) => <IconSticker {...props} />,
      label: 'Sticker Book',
      // Hidden from visitors when the creator hid it, the same way a disabled
      // shop is — the owner and moderators keep the tab. The book's own payload
      // withholds the content independently; this only decides the nav item.
      disabled:
        !features.stickerBook ||
        !!user?.bannedAt ||
        (!isProfileOwner && !isModerator && !!user?.stickerBookHidden),
    },
    shop: {
      url: `${baseUrl}/shop`,
      icon: (props) => <IconShoppingBag {...props} />,
      label: 'Shop',
      className: homeStyleClasses.tabHighlight,
      // A disabled shop is hidden from everyone but its owner (and moderators,
      // who need to review/fix shops regardless of publish state).
      disabled:
        !features.creatorShop ||
        !!user?.bannedAt ||
        (!isProfileOwner && !isModerator && !user?.creatorShopEnabled),
    },
  };

  const privacySettings = user?.profile?.privacySettings as
    | PrivacySettingsSchema
    | null
    | undefined;
  const withoutEmpty = hideEmptyProfileTabs(opts, {
    viewerSeesAll: !!isProfileOwner || !!isModerator,
    enabled: !!features.profileRedesign && !!userOverview,
  });
  const tabs = applyHiddenProfileTabs(withoutEmpty, {
    hiddenTabs: privacySettings?.hiddenTabs,
    // The owner sees their tabs as visitors do, and unhides them from the gear.
    viewerSeesAll: !!isModerator,
    enabled: !!features.profileRedesign,
  });

  const segmentedControl = (
    <HomeStyleSegmentedControl
      data={tabs}
      value={activePath}
      // The user decides which tabs exist, so the row waits for it too before picking its density.
      loading={isInitialLoading || isRefetching || userLoading}
      keepLabels={settings.navigation?.keepProfileLabels}
    />
  );

  if (!features.profileRedesign || !isProfileOwner || !user) return segmentedControl;

  // Only the tabs this profile shows for other reasons; hiding one that never renders means nothing.
  const hideableTabs = Object.entries(opts).flatMap(([key, tab]) =>
    isProfileHideableTab(key) && !tab.disabled
      ? [{ key, label: tab.label ?? getDisplayName(key) }]
      : []
  );

  return (
    <div className="flex items-start gap-1 pr-2">
      <div className="min-w-0 flex-1">{segmentedControl}</div>
      <LegacyActionIcon
        size={32}
        radius="xl"
        variant="subtle"
        // The main nav gear's colour (SubNavSettingsButton), level with the pills' top padding.
        c="var(--mantine-color-bright)"
        className="mt-1 shrink-0"
        aria-label="Choose profile tabs"
        onClick={() =>
          openProfileHiddenTabs({
            userId: user.id,
            username,
            privacySettings,
            tabs: hideableTabs,
          })
        }
      >
        <IconSettings size={16} />
      </LegacyActionIcon>
    </div>
  );
};

/** The tabs in the site's sub-navigation; the redesign moves them under the banner except on phones. */
export const SubnavProfileNavigation = ({ username }: ProfileNavigationProps) => {
  const { wideRedesign } = useProfileRedesignLayout();
  return wideRedesign ? null : <ProfileNavigation username={username} />;
};
