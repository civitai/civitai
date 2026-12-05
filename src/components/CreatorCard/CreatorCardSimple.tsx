import clsx from 'clsx';
import { creatorCardSectionStyle } from '~/components/CreatorCard/section-style';
import { uniqBy } from 'lodash-es';
import { memo } from 'react';
import type { CardProps } from '@mantine/core';
import {
  Box,
  Card,
  Group,
  Stack,
  Text,
  Image,
  useMantineTheme,
  useComputedColorScheme,
} from '@mantine/core';
import { DomainLinkIcons } from '~/components/DomainIcon/DomainLinkIcons';
import { RankBadge } from '~/components/Leaderboard/RankBadge';
import { UserAvatarBase, UserProfileLink } from '~/components/UserAvatar/UserAvatarBase';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { constants, creatorCardStatsDefaults } from '~/server/common/constants';
import type { UserWithCosmetics } from '~/server/selectors/user.selector';
import { formatDate } from '~/utils/date-helpers';
import { trpc } from '~/utils/trpc';
import type { UserStats } from '../UserStatBadges/UserStatBadges';
import { UserStatBadgesV2 } from '../UserStatBadges/UserStatBadges';
import type {
  BadgeCosmetic,
  ProfileBackgroundCosmetic,
  SimpleCosmetic,
} from '~/server/selectors/cosmetic.selector';
import { CosmeticType } from '~/shared/utils/prisma/enums';
import { BadgeDisplay, Username } from '../User/Username';
import type { UserPublicSettingsSchema } from '~/server/schema/user.schema';
import { EdgeMedia2 } from '~/components/EdgeMedia/EdgeMedia';
import { useBrowsingSettings } from '~/providers/BrowserSettingsProvider';
import { ElementInView, useElementInView } from '~/components/IntersectionObserver/ElementInView';
import { Metrics } from '~/components/Metrics';
import classes from './CreatorCard.module.css';
import { cardGlowOf } from './card-glow';
import type { UserCreator } from '~/server/services/user.service';

/** The 70px avatar offset plus about 100px of name. */
const NAME_SIDE_MIN_WIDTH = 170;

export const CreatorCardSimple = memo((props: CreatorCardSimpleProps) => (
  <CreatorCardSimpleContent {...props} />
));
CreatorCardSimple.displayName = 'CreatorCardSimple';

const CreatorCardSimpleContent = ({
  user,
  cosmeticOverwrites,
  useEquippedCosmetics = true,
  statDisplayOverwrite,
  subText,
  actions,
  footer,
  ...cardProps
}: CreatorCardSimpleProps) => {
  const theme = useMantineTheme();
  const colorScheme = useComputedColorScheme('dark');
  const autoplayGifs = useBrowsingSettings((x) => x.autoplayGifs);
  const { data } = trpc.user.getCreator.useQuery(
    { id: user.id },
    { enabled: user.id !== constants.system.user.id }
  );

  const defaultData = {
    ...user,
    createdAt: null,
    _count: { models: 0 },
    rank: null,
    links: [],
    stats: {
      downloadCountAllTime: 0,
      thumbsUpCountAllTime: 0,
      followerCountAllTime: 0,
      reactionCountAllTime: 0,
      generationCountAllTime: 0,
      uploadCountAllTime: 0,
    },
    publicSettings: {
      creatorCardStatsPreferences: [],
    },
  } as unknown as UserCreator;

  const creator = data || defaultData;
  const currentUser = useCurrentUser();

  if (!creator || user.id === -1) return null;

  // A mod's click on the avatar opens the profile picture, so only the name links to the profile.
  const modPicture = !!currentUser?.isModerator && !!creator.profilePicture?.id;

  // Not compatible with multiple badges, but should work fine for our use-case
  const cosmetics = uniqBy(
    [
      ...(cosmeticOverwrites ?? []).map((c) => ({ cosmetic: c, data: {} })),
      ...(useEquippedCosmetics
        ? (creator?.cosmetics ?? []).filter(({ cosmetic }) => !!cosmetic)
        : []),
    ],
    'cosmetic.type'
  );

  const creatorWithCosmetics = {
    ...creator,
    cosmetics,
  };

  const backgroundImage = cosmetics.find(
    ({ cosmetic }) => cosmetic?.type === CosmeticType.ProfileBackground
  )?.cosmetic as Omit<ProfileBackgroundCosmetic, 'description' | 'obtainedAt'> | undefined;
  const isVideo = backgroundImage?.data?.type === 'video';

  const badge = cosmetics.find(({ cosmetic }) => cosmetic?.type === CosmeticType.Badge)?.cosmetic;
  const glow = cardGlowOf(
    cosmetics.find(({ cosmetic }) => cosmetic?.type === CosmeticType.CardDecoration)?.cosmetic?.data
  );
  const glowProps: Pick<CardProps, 'className' | 'style'> = glow
    ? {
        className: clsx(cardProps.className, classes.glow, glow.animated && classes.glowAnimated),
        style: [glow.style, cardProps.style],
      }
    : {};
  const stats = creator?.stats;

  const displayStats = data
    ? statDisplayOverwrite ??
      ((data.publicSettings ?? {}) as UserPublicSettingsSchema)?.creatorCardStatsPreferences ??
      creatorCardStatsDefaults
    : // Avoid displaying stats until we load the data
      [];
  return (
    <ElementInView component={Card} p="md" withBorder {...cardProps} {...glowProps}>
      <Card.Section style={{ position: 'relative' }}>
        {/* Default background as a base layer so the card always shows an image
            (no blank flash) while a custom cosmetic loads on top of it. */}
        <Image
          src="/images/civitai-default-account-bg.png"
          alt="default creator card background decoration"
          pos="absolute"
          top={0}
          left={0}
          w="100%"
          h="100%"
          styles={{
            root: { objectFit: 'cover', height: '100% !important' },
          }}
        />
        {backgroundImage && backgroundImage.data.url && (
          <EdgeMedia2
            src={backgroundImage.data.url}
            type={backgroundImage.data.type ?? 'image'}
            width={450}
            // Animated image backgrounds always play; video follows the setting (it lags weak GPUs).
            anim={isVideo ? autoplayGifs : true}
            wrapperProps={{
              style: {
                position: 'absolute',
                top: 0,
                left: 0,
                width: '100%',
                height: '100%',
                // Decorative: out of hit-testing so no <video> sits under the name or buttons.
                pointerEvents: 'none',
              },
            }}
            contain
            // maxWidth overrides the 450px cap both media paths derive from the source width
            // (EdgeImage's maxWidth, EdgeVideo's `.responsive`), so the background fills a frame
            // wider than 450 instead of pillarboxing over the default layer.
            style={
              isVideo
                ? { width: '100%', height: '100%', maxWidth: '100%', objectFit: 'cover' }
                : {
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    maxWidth: '100%',
                    height: '100%',
                    objectFit: 'cover',
                  }
            }
            optimized
          />
        )}
        <Stack p="md">
          <Group justify="space-between" align="flex-start" mih={60} style={{ zIndex: 1 }}>
            <Group>
              <Group gap={4}>
                <RankBadge size="md" rank={creator.rank} />
                {stats && displayStats.length > 0 && (
                  <CreatorStatBadges userId={user.id} stats={stats} displayStats={displayStats} />
                )}
              </Group>
            </Group>
            <BadgeDisplay
              badge={badge ? (badge as BadgeCosmetic) : undefined}
              badgeSize={60}
              zIndex={1}
            />
          </Group>
          <Box className={classes.profileDetailsContainer}>
            <Stack gap="xs" className={classes.profileDetails} py={8} h="100%">
              <Group align="center" justify="space-between" wrap="wrap" gap="xs">
                {/* The name keeps NAME_SIDE_MIN_WIDTH; actions that would squeeze it wrap under it. */}
                <Box
                  style={{ minWidth: 0, flex: `1 1 ${NAME_SIDE_MIN_WIDTH}px`, overflow: 'hidden' }}
                >
                  <UserProfileLink user={creator} linkToProfile={!modPicture}>
                    <Group wrap="nowrap">
                      <Box className={classes.avatar}>
                        <UserAvatarBase
                          size="lg"
                          avatarProps={{
                            size: 60,
                            style: {
                              minHeight: '100%',
                              objectFit: 'cover',
                            },
                          }}
                          user={creatorWithCosmetics}
                          withShowcaseHat
                          modPictureLink
                        />
                      </Box>
                      <Stack gap={0} ml={70} style={{ minWidth: 0 }}>
                        <UserProfileLink user={creator} linkToProfile={modPicture}>
                          <Username
                            username={creator?.username}
                            deletedAt={creator?.deletedAt}
                            cosmetics={cosmetics ?? []}
                            size="md"
                            badgeSize={0}
                          />
                        </UserProfileLink>
                        {!!subText ? (
                          <>{subText}</>
                        ) : (
                          <>
                            {creator.createdAt && (
                              <Text size="xs" lh={1} lineClamp={1} className="text-white/75">
                                Joined {formatDate(creator.createdAt)}
                              </Text>
                            )}
                          </>
                        )}
                      </Stack>
                    </Group>
                  </UserProfileLink>
                </Box>
                {actions ? (
                  <Box style={{ flexShrink: 0, marginLeft: 'auto' }}>{actions(creator)}</Box>
                ) : null}
              </Group>
            </Stack>
          </Box>
        </Stack>
      </Card.Section>
      {creator.links && creator.links.length > 0 ? (
        <Card.Section
          withBorder
          inheritPadding
          style={creatorCardSectionStyle(theme, colorScheme)}
          py={5}
        >
          <Group gap={4}>
            <DomainLinkIcons links={creator.links} size={32} iconSize={20} />
          </Group>
        </Card.Section>
      ) : null}
      {footer ? (
        <Card.Section
          withBorder
          inheritPadding
          style={creatorCardSectionStyle(theme, colorScheme)}
          py="xs"
        >
          {footer}
        </Card.Section>
      ) : null}
    </ElementInView>
  );
};

export type CreatorCardSimpleProps = {
  user: { id: number } & Partial<UserWithCosmetics>;
  subText?: React.ReactNode;
  cosmeticOverwrites?: SimpleCosmetic[];
  useEquippedCosmetics?: boolean;
  statDisplayOverwrite?: string[];
  actions?: (creator: UserCreator) => React.ReactElement;
  /** Extra content in its own section under a divider, below the links. Nothing renders without it. */
  footer?: React.ReactNode;
} & Omit<CardProps, 'children'>;

type CreatorStats = NonNullable<UserCreator['stats']>;

/**
 * Subscribes to live user metrics when the enclosing `ElementInView` reports
 * visible; renders the passed-in stats unchanged when explicitly off-screen.
 */
function CreatorStatBadges({
  userId,
  stats,
  displayStats,
}: {
  userId: number;
  stats: CreatorStats;
  displayStats: string[];
}) {
  const inView = useElementInView();
  return (
    <Metrics
      entityType="User"
      entityId={userId}
      initial={{
        uploadCount: stats.uploadCountAllTime ?? 0,
        followerCount: stats.followerCountAllTime ?? 0,
        thumbsUpCount: stats.thumbsUpCountAllTime ?? 0,
        downloadCount: stats.downloadCountAllTime ?? 0,
        reactionCount: stats.reactionCountAllTime ?? 0,
        generationCount: stats.generationCountAllTime ?? 0,
      }}
      useLive={inView !== false}
    >
      {(m) => (
        <UserStatBadgesV2
          stats={{
            uploads: m.uploadCount,
            followers: m.followerCount,
            likes: m.thumbsUpCount,
            downloads: m.downloadCount,
            reactions: m.reactionCount,
            generations: m.generationCount,
          }}
          displayStats={displayStats}
        />
      )}
    </Metrics>
  );
}
