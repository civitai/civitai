import { useShowEventCosmetics } from '~/providers/BrowserSettingsProvider';
import dynamic from 'next/dynamic';
import type { MantineSize } from '@mantine/core';
import {
  Anchor,
  Box,
  Button,
  Divider,
  Group,
  Stack,
  Text,
  Badge,
  UnstyledButton,
  useComputedColorScheme,
} from '@mantine/core';
import { Popover } from '~/components/MantineOverlays';
import { CosmeticType } from '~/shared/utils/prisma/enums';
import {
  IconAlertCircle,
  IconMapPin,
  IconExternalLink,
  IconPencilMinus,
  IconRss,
  IconShare3,
  IconInfoCircle,
  IconShoppingBag,
} from '@tabler/icons-react';
import { useRouter } from 'next/router';
import clsx from 'clsx';
import { useElementSize } from '@mantine/hooks';
import React, { useMemo, useState } from 'react';
import { TipBuzzButton } from '~/components/Buzz/TipBuzzButton';
import { ChatUserButton } from '~/components/Chat/ChatUserButton';
import { useChatEnabled } from '~/components/Chat/useChatEnabled';
import { ContentClamp } from '~/components/ContentClamp/ContentClamp';
import { DomainLinkIcons } from '~/components/DomainIcon/DomainLinkIcons';
import { EdgeMedia } from '~/components/EdgeMedia/EdgeMedia';
import { FollowUserButton } from '~/components/FollowUserButton/FollowUserButton';
import { AnnouncementMuteToggle } from '~/components/Announcements/AnnouncementMuteToggle';
import { NextLink } from '~/components/NextLink/NextLink';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';

import { RankBadge } from '~/components/Leaderboard/RankBadge';
import { UserContextMenu } from '~/components/Profile/UserContextMenu';
import { useProfileRedesignLayout } from '~/components/Profile/useProfileRedesignLayout';
import {
  ProfileSidebarAvatar,
  ProfileSidebarName,
  sidebarArtTop,
  sidebarAvatarPaddingTop,
} from '~/components/Profile/ProfileSidebarHead';
import { withEquippedCosmetics } from '~/components/Profile/profile-sidebar-preview';
import { SidebarBackgroundLayer } from '~/components/Profile/SidebarBackgroundArt';
import { UserStats } from '~/components/Profile/UserStats';
import { ShareButton } from '~/components/ShareButton/ShareButton';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { constants } from '~/server/common/constants';
import { trpc } from '~/utils/trpc';
import { CopyButton } from '~/components/CopyButton/CopyButton';
import { AlertWithIcon } from '../AlertWithIcon/AlertWithIcon';
import type { PrivacySettingsSchema } from '~/server/schema/user-profile.schema';
import { isProfileSectionEnabled } from '~/components/Profile/profile.utils';
import type { SidebarBackgroundCosmetic } from '~/server/selectors/cosmetic.selector';
import { RenderHtml } from '~/components/RenderHtml/RenderHtml';
import { openUserProfileEditModal } from '~/components/Dialog/triggers/user-profile-edit';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { useBuzzCurrencyConfig } from '../Currency/useCurrencyConfig';
import { LegendStatusLine } from '~/components/CreatorJourney/LegendStatusLine';
import { MemorialBadge, MemorialBanner } from '~/components/Profile/MemorialBanner';
import { getBadgeImageUrl, splitProfileBadges } from '~/shared/utils/badge-visibility';
import { useAvailableBuzz } from '../Buzz/useAvailableBuzz';
import { useQueryCreatorShop } from '~/components/CreatorShop/creator-shop.util';
import { useQueryShopServices } from '~/components/CreatorShop/Services/creator-service.util';
import {
  sectionIcons,
  storefrontSectionId,
  storefrontShowsServices,
} from '~/components/CreatorShop/section-meta';

// Loaded only for a profile showing one: the tree card brings the sticker overlay with it.
const ProfileHolidayTree = dynamic(() =>
  import('~/components/Events/TreeFarm/ProfileHolidayTree').then((m) => m.ProfileHolidayTree)
);

const mapSize: Record<
  'mobile' | 'desktop',
  {
    avatar: number;
    username: MantineSize;
    text: MantineSize;
    spacing: MantineSize | number;
    button: MantineSize;
    rankBadge: MantineSize;
    icons: number;
    badges: number;
    bio: number;
    badgeCount: number;
  }
> = {
  mobile: {
    avatar: 72,
    icons: 24,
    username: 'sm',
    text: 'sm',
    spacing: 4,
    button: 'sm',
    rankBadge: 'md',
    badges: 40,
    bio: 24,
    badgeCount: 7,
  },
  desktop: {
    // The legacy sidebar; the redesign uses constants.profile.sidebarAvatarSize.
    avatar: 144,
    icons: 24,
    username: 'xl',
    text: 'md',
    spacing: 'md',
    button: 'md',
    rankBadge: 'xl',
    badges: 56,
    bio: 48,
    badgeCount: 4 * 4,
  },
};

export function ProfileSidebar({ username, className }: { username: string; className?: string }) {
  const router = useRouter();
  const colorScheme = useComputedColorScheme('dark');
  const { isMobile, redesign: redesignFlag, wideRedesign: redesign } = useProfileRedesignLayout();
  const phoneRedesign = redesignFlag && isMobile;
  const centered = redesign || phoneRedesign;
  const legacyMobile = isMobile && !phoneRedesign;
  const { ref: sizeRef, width: contentWidth } = useElementSize();
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const chatEnabled = useChatEnabled();
  const showEventCosmetics = useShowEventCosmetics();
  const { data: user } = trpc.userProfile.get.useQuery({
    username,
  });
  const isCurrentUser = currentUser?.id === user?.id;
  const muted = !!user?.muted;
  const memorial = user?.memorial ?? null;
  const [showAllBadges, setShowAllBadges] = useState<boolean>(false);
  const [enlargedBadge, setEnlargedBadge] = useState<number | null>(null);
  const sizeOpts = mapSize[legacyMobile ? 'mobile' : 'desktop'];
  // The art spans the padding, which `contentWidth` (the content box) excludes; `contentWidth` only
  // holds the read until the first measure and re-renders on a resize.
  const phoneWidth =
    (phoneRedesign && contentWidth && sizeRef.current?.offsetWidth) ||
    constants.profile.sidebarWidth;
  const avatarSize = phoneRedesign
    ? Math.round(
        (phoneWidth * constants.profile.sidebarAvatarSize) / constants.profile.sidebarWidth
      )
    : redesign
    ? constants.profile.sidebarAvatarSize
    : sizeOpts.avatar;
  const badgeSize = phoneRedesign ? 40 : sizeOpts.badges;
  const [mainBuzzColor] = useAvailableBuzz();
  const buzzColorConfig = useBuzzCurrencyConfig(mainBuzzColor);

  const hasPublicShop = !!features.creatorShop && !!user?.creatorShopEnabled;
  const { offerings: services } = useQueryShopServices(
    user?.id ?? 0,
    redesign && hasPublicShop && !!features.creatorServices
  );
  const { shop } = useQueryCreatorShop(redesign && services.length > 0 ? user?.id : undefined);
  const showServicesBtn = storefrontShowsServices(shop, services.length, features);

  const badges = useMemo(
    () =>
      !user
        ? []
        : user.cosmetics
            .map((c) => c.cosmetic)
            .filter((c) => c.type === CosmeticType.Badge && !!getBadgeImageUrl(c))
            .reverse(),
    [user]
  );

  if (!user) {
    return null;
  }

  const { profile, stats } = user;
  const holidayOn = isProfileSectionEnabled(profile?.profileSectionsSettings, 'holiday');
  const shouldDisplayStats = stats && !!Object.values(stats).find((stat) => stat !== 0);
  const avatarUser = withEquippedCosmetics(user);
  const equippedCosmetics = avatarUser.cosmetics;
  // The art follows the redesign flag, not the wide layout: on phones this sidebar renders inline at
  // the top of the profile, and the art belongs there too.
  const sidebarBackground = redesignFlag
    ? equippedCosmetics.find((c) => c.cosmetic.type === CosmeticType.SidebarBackground)?.cosmetic
    : undefined;

  const privacy = profile.privacySettings as PrivacySettingsSchema | null | undefined;
  const { highlightedBadges, otherBadges } = splitProfileBadges(badges, privacy, getBadgeImageUrl);

  // A phone shows the pressed badge enlarged in its popover: scaled in place, the sideways-scrolling
  // badge row clips it.
  const renderBadge = (award: (typeof badges)[number], highlighted = false) => {
    const url = getBadgeImageUrl(award);
    if (!url) return null;
    const isEnlarged = !phoneRedesign && enlargedBadge === award.id;
    const style: React.CSSProperties = {
      transition: 'transform 0.1s',
      cursor: 'pointer',
      width: badgeSize,
      transform: isEnlarged ? 'scale(2)' : undefined,
      position: isEnlarged ? 'relative' : undefined,
      zIndex: isEnlarged ? 100 : undefined,
      // Drawn from the badge's own alpha, so the gold edge follows its hexagon.
      filter: isEnlarged
        ? 'drop-shadow(0px 0px 3px #000000)'
        : highlighted
        ? 'drop-shadow(0 0 1px var(--mantine-color-yellow-5)) drop-shadow(0 0 1px var(--mantine-color-yellow-5)) drop-shadow(0 0 1px var(--mantine-color-yellow-5))'
        : undefined,
    };
    return (
      <Popover
        key={award.id}
        withArrow
        // The phone badge row scrolls sideways, which would clip an in-place dropdown.
        withinPortal={phoneRedesign}
        width={200}
        position="top"
        onChange={(opened) =>
          setEnlargedBadge((curr) => (opened ? award.id : curr === award.id ? null : curr))
        }
      >
        <Popover.Target>
          <Box style={style} data-badge-highlighted={highlighted || undefined}>
            <EdgeMedia src={url} alt={award.name} optimized />
          </Box>
        </Popover.Target>
        <Popover.Dropdown>
          <Stack gap={0} align="center">
            {phoneRedesign && (
              <Box w={badgeSize * 2} mb={4}>
                <EdgeMedia src={url} alt="" optimized />
              </Box>
            )}
            <Text size="sm" align="center" fw={500}>
              {award.name}
            </Text>
            {award.videoUrl && (
              <Anchor href={award.videoUrl} size="xs" opacity={0.9} mt={4} target="_blank">
                <span style={{ display: 'flex', alignItems: 'center' }}>
                  How it was made <IconExternalLink size={14} style={{ marginLeft: 4 }} />
                </span>
              </Anchor>
            )}
          </Stack>
        </Popover.Dropdown>
      </Popover>
    );
  };
  const editProfileBtn = isCurrentUser && (
    <Button
      leftSection={legacyMobile ? undefined : <IconPencilMinus size={16} />}
      size={sizeOpts.button}
      onClick={() => openUserProfileEditModal()}
      style={{ fontSize: 14, fontWeight: 600, lineHeight: 1.5 }}
      radius="xl"
      fullWidth
    >
      Customize profile
    </Button>
  );
  const followUserBtn = !isCurrentUser && (
    <Group gap={4} wrap="nowrap" className="flex-1">
      <FollowUserButton
        userId={user.id}
        checkFollowsYou
        leftSection={legacyMobile ? undefined : <IconRss size={16} />}
        size={sizeOpts.button}
        style={{ fontSize: 14, fontWeight: 600, lineHeight: 1.5, flex: 1 }}
        variant={legacyMobile ? 'filled' : undefined}
      />
      <AnnouncementMuteToggle creatorId={user.id} creatorName={user.username} solid={centered} />
    </Group>
  );

  const TipBuzzBtn = ({ label }: { label?: string }) => (
    <TipBuzzButton
      toUserId={user.id}
      size={sizeOpts.button}
      variant={legacyMobile ? 'filled' : 'light'}
      color={buzzColorConfig.color}
      label={label}
      style={{ fontSize: '14px', fontWeight: 590 }}
    />
  );

  const ChatBtn = ({ label }: { label?: string }) => (
    <ChatUserButton
      user={avatarUser}
      label={label}
      size={sizeOpts.button}
      color="success.9"
      style={{ fontSize: '14px', fontWeight: 590, lineHeight: 1.5 }}
    />
  );

  const shareBtn = (
    <ShareButton url={router.asPath} title={user.username ? `${user.username} Profile` : undefined}>
      <LegacyActionIcon
        size={30}
        radius="xl"
        color="gray"
        variant={colorScheme === 'dark' ? 'filled' : 'light'}
        ml="auto"
      >
        <IconShare3 size={16} />
      </LegacyActionIcon>
    </ShareButton>
  );

  // Shown when the user has a live, public Creator Shop.
  const shopBtn = features.creatorShop && user.creatorShopEnabled && (
    <Button
      component={NextLink}
      href={`/user/${username}/shop`}
      variant={legacyMobile ? 'filled' : 'light'}
      color="yellow"
      size={sizeOpts.button}
      radius="xl"
      leftSection={<IconShoppingBag size={16} />}
      style={{ fontSize: 14, fontWeight: 590, lineHeight: 1.5 }}
      fullWidth
    >
      {phoneRedesign ? 'Shop' : 'Visit shop'}
    </Button>
  );

  // Only the buttons that render: `Group grow` gives every child, even an empty one, an equal share.
  const visitorActions = [
    !memorial && features.buzz && <TipBuzzBtn key="tip" />,
    !memorial && chatEnabled && <ChatBtn key="chat" />,
    phoneRedesign && shopBtn && <React.Fragment key="shop">{shopBtn}</React.Fragment>,
  ].filter(Boolean);

  const ServicesIcon = sectionIcons.services;
  const servicesBtn = showServicesBtn && (
    <Button
      component={NextLink}
      href={`/user/${username}/shop#${storefrontSectionId('services')}`}
      variant="light"
      color="yellow"
      size={sizeOpts.button}
      radius="xl"
      leftSection={<ServicesIcon size={16} />}
      style={{ fontSize: 14, fontWeight: 590, lineHeight: 1.5 }}
    >
      Services
    </Button>
  );

  const mutedAlert = isCurrentUser && muted && (
    <AlertWithIcon icon={<IconAlertCircle />} iconSize="sm">
      You cannot edit your profile because your account has been restricted
    </AlertWithIcon>
  );

  const avatarRoomInput = { user: avatarUser, avatarSize, redesign: centered, showEventCosmetics };
  const phoneBaseTop = Math.round(
    (phoneWidth * constants.profile.sidebarAvatarTop) / constants.profile.sidebarWidth
  );
  const artTop = centered
    ? sidebarArtTop(avatarRoomInput, phoneRedesign ? phoneBaseTop : undefined)
    : 0;
  const avatarPaddingTop = phoneRedesign
    ? `${phoneBaseTop + artTop}px`
    : sidebarAvatarPaddingTop(avatarRoomInput);

  const avatar = (
    <ProfileSidebarAvatar
      user={avatarUser}
      avatarSize={avatarSize}
      size={sizeOpts.username}
      modPictureLink
    />
  );
  const rankBadge = <RankBadge rank={user.rank} size={sizeOpts.rankBadge} withTitle />;
  const identity = (
    <Stack
      gap={0}
      align={centered ? 'center' : undefined}
      maw={centered ? '100%' : undefined}
      ta={centered ? 'center' : undefined}
      className={clsx(
        phoneRedesign &&
          sidebarBackground &&
          (colorScheme === 'dark'
            ? '[text-shadow:0_1px_2px_#000,0_0_8px_rgba(0,0,0,0.9)] [&_[data-variant=gradient]]:drop-shadow-[0_1px_2px_#000]'
            : '[text-shadow:0_0_6px_rgba(255,255,255,0.9)] [&_[data-variant=gradient]]:drop-shadow-[0_0_6px_rgba(255,255,255,0.9)]'),
        // A gradient nameplate's glyphs are transparent over a clipped background, so an inherited
        // text-shadow shows through them and muddies the colour; a drop-shadow filter sits behind.
        '[&_[data-variant=gradient]]:[text-shadow:none]'
      )}
    >
      <ProfileSidebarName user={avatarUser} />
      {memorial && (
        <Group mt={4}>
          <MemorialBadge />
        </Group>
      )}
      {features.creatorJourney && <LegendStatusLine userId={user.id} />}
      {currentUser?.isModerator && (
        <CopyButton value={String(user.id)}>
          {({ copied, copy, color }) => (
            <Text c={copied ? color : 'dimmed'} size="sm" className="cursor-pointer" onClick={copy}>
              {copied ? 'Copied!' : `User ID: ${user.id}`}
            </Text>
          )}
        </CopyButton>
      )}
      {user?.bannedAt && (
        <Group>
          <Popover withArrow>
            <Popover.Target>
              <UnstyledButton>
                <Badge
                  color="red"
                  style={{
                    height: 'auto',
                    whiteSpace: 'normal',
                    padding: '4px 8px',
                  }}
                >
                  <Group gap={4} wrap="nowrap" align="flex-start">
                    <Text style={{ whiteSpace: 'normal', lineHeight: 1.3, textAlign: 'left' }}>
                      {user?.banReason ? `Banned: ${user?.banReason}` : 'Banned'}
                    </Text>
                    {user?.bannedReasonDetails && (
                      <IconInfoCircle size={16} style={{ flexShrink: 0 }} />
                    )}
                  </Group>
                </Badge>
              </UnstyledButton>
            </Popover.Target>
            <Popover.Dropdown maw={350}>
              {user?.bannedReasonDetails ? (
                <RenderHtml html={user?.bannedReasonDetails} style={{ fontSize: '14px' }} />
              ) : (
                <Text>This user has been banned from the site.</Text>
              )}
            </Popover.Dropdown>
          </Popover>
        </Group>
      )}
    </Stack>
  );

  return (
    <Stack
      ref={sizeRef}
      // Isolated so the sidebar art can sit behind the header without leaving the sidebar.
      className={clsx(className, (centered || sidebarBackground) && 'isolate')}
      gap={sizeOpts.spacing}
      p="md"
      px={phoneRedesign ? 'sm' : undefined}
      pt={avatarPaddingTop ?? constants.profile.sidebarAvatarTop}
      pos={centered || sidebarBackground ? 'relative' : undefined}
      data-profile-redesign={redesign || undefined}
      data-profile-phone-redesign={phoneRedesign || undefined}
    >
      {sidebarBackground && (
        <SidebarBackgroundLayer
          data={sidebarBackground.data as SidebarBackgroundCosmetic['data']}
          top={artTop}
          phoneWidth={phoneRedesign ? phoneWidth : undefined}
        />
      )}
      {centered ? (
        <>
          <Group
            gap="xs"
            wrap="nowrap"
            pos="absolute"
            top="var(--mantine-spacing-md)"
            right={phoneRedesign ? 'var(--mantine-spacing-sm)' : 'var(--mantine-spacing-md)'}
            className="z-10"
          >
            {shareBtn}
            <UserContextMenu username={username} />
          </Group>
          <Stack gap={sizeOpts.spacing} align="center">
            {avatar}
            {rankBadge}
            {identity}
          </Stack>
        </>
      ) : (
        <>
          <Group wrap="nowrap" justify="space-between">
            <Group align="flex-start" justify="space-between" w={!isMobile ? '100%' : undefined}>
              {avatar}

              {!isMobile && (
                <Group>
                  {shareBtn}
                  <UserContextMenu username={username} />
                </Group>
              )}
            </Group>
            {isMobile && (
              <Group wrap="nowrap" gap={4}>
                {muted ? mutedAlert : editProfileBtn}
                {!user?.bannedAt && (
                  <>
                    {followUserBtn}
                    {!memorial && <TipBuzzBtn label="" />}
                    {!memorial && <ChatBtn label="" />}
                  </>
                )}
                {shareBtn}
                <UserContextMenu username={username} />
              </Group>
            )}
          </Group>
          {rankBadge}
          {identity}
        </>
      )}

      {profile.location && !muted && (
        <Group gap="sm" wrap="nowrap" justify={phoneRedesign ? 'center' : undefined}>
          <IconMapPin size={16} style={{ flexShrink: 0 }} />
          <Text c="dimmed" truncate size={sizeOpts.text}>
            {profile.location}
          </Text>
        </Group>
      )}
      {profile?.bio && !muted && (
        <ContentClamp
          maxHeight={sizeOpts.bio}
          style={{
            wordWrap: 'break-word',
            whiteSpace: 'pre-line',
            textAlign: phoneRedesign ? 'center' : undefined,
          }}
        >
          {profile.bio}
        </ContentClamp>
      )}
      {!muted && (
        <Group gap={4} justify={phoneRedesign ? 'center' : undefined}>
          <DomainLinkIcons links={user.links} size={24} iconSize={sizeOpts.icons} />
        </Group>
      )}
      {memorial && user.username && (
        <MemorialBanner username={user.username} tributes={memorial.tributes} />
      )}
      {centered && !user?.bannedAt && (
        <Stack gap="xs">
          {isCurrentUser ? (
            muted ? (
              mutedAlert
            ) : phoneRedesign ? (
              <Group grow wrap="nowrap" gap="xs">
                {editProfileBtn}
                {shopBtn}
              </Group>
            ) : (
              editProfileBtn
            )
          ) : (
            <>
              {followUserBtn}
              {visitorActions.length > 0 && (
                <Group grow wrap="nowrap" gap="xs">
                  {visitorActions}
                </Group>
              )}
            </>
          )}
          {phoneRedesign
            ? servicesBtn
            : shopBtn && (
                <Group grow wrap="nowrap" gap="xs">
                  {shopBtn}
                  {servicesBtn}
                </Group>
              )}
        </Stack>
      )}
      {!isMobile && !redesign && !user?.bannedAt && (
        <>
          <Group grow>
            {muted ? mutedAlert : editProfileBtn}
            {followUserBtn}
          </Group>
          {!memorial && <TipBuzzBtn />}
          {!memorial && <ChatBtn />}
          {shopBtn}
        </>
      )}

      <Divider my={sizeOpts.spacing} />

      {shouldDisplayStats && (
        <UserStats
          followers={stats.followerCountAllTime}
          favorites={stats.thumbsUpCountAllTime}
          downloads={stats.downloadCountAllTime}
          generations={stats.generationCountAllTime}
        />
      )}

      {(!isCurrentUser || shouldDisplayStats) && <Divider my={sizeOpts.spacing} />}

      {features.treeFarm2026Profile && holidayOn && (
        <ProfileHolidayTree userId={user.id} username={user.username} isOwner={isCurrentUser} />
      )}

      {phoneRedesign && badges.length > 0 && profile.privacySettings?.showBadges !== false && (
        <Stack gap={4}>
          <Group justify="space-between" wrap="nowrap">
            <Text size="sm" c="dimmed" fw={590}>
              Badges
            </Text>
            <Button
              color="gray"
              variant="light"
              size="compact-xs"
              onClick={() => setShowAllBadges((prev) => !prev)}
              style={{ fontSize: 12, fontWeight: 600 }}
            >
              {showAllBadges ? 'Show less' : `Show all (${badges.length})`}
            </Button>
          </Group>
          <div
            className={clsx(
              'flex gap-2 py-1',
              showAllBadges ? 'flex-wrap' : 'overflow-x-auto [scrollbar-width:none]'
            )}
          >
            {highlightedBadges.map((award) => (
              <div key={award.id} className="shrink-0">
                {renderBadge(award, true)}
              </div>
            ))}
            {highlightedBadges.length > 0 && otherBadges.length > 0 && (
              <div className="mx-0.5 my-1 w-px shrink-0 bg-gray-4 dark:bg-dark-3" />
            )}
            {otherBadges.map((award) => (
              <div key={award.id} className="shrink-0">
                {renderBadge(award)}
              </div>
            ))}
          </div>
        </Stack>
      )}
      {!phoneRedesign && badges.length > 0 && profile.privacySettings?.showBadges !== false && (
        <Stack gap={sizeOpts.spacing}>
          {highlightedBadges.length > 0 && (
            <Stack gap={sizeOpts.spacing}>
              <Text size={sizeOpts.text} c="dimmed" fw={590}>
                Highlighted
              </Text>
              <Group gap="xs">{highlightedBadges.map((award) => renderBadge(award))}</Group>
            </Stack>
          )}
          {otherBadges.length > 0 && (
            <Stack gap={sizeOpts.spacing}>
              <Text size={sizeOpts.text} c="dimmed" fw={590}>
                {highlightedBadges.length > 0 ? 'More badges' : 'Badges'}
              </Text>
              <Group gap="xs">
                {(showAllBadges ? otherBadges : otherBadges.slice(0, sizeOpts.badgeCount)).map(
                  (award) => renderBadge(award)
                )}
                {otherBadges.length > sizeOpts.badgeCount && (
                  <Button
                    color="gray"
                    variant="light"
                    onClick={() => setShowAllBadges((prev) => !prev)}
                    size="xs"
                    style={{ fontSize: 12, fontWeight: 600 }}
                    fullWidth
                  >
                    {showAllBadges ? 'Show less' : `Show all (${otherBadges.length})`}
                  </Button>
                )}
              </Group>
            </Stack>
          )}
        </Stack>
      )}
    </Stack>
  );
}
