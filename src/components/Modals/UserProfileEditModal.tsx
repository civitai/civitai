import type { ChipProps } from '@mantine/core';
import {
  Badge,
  SegmentedControl,
  Box,
  Button,
  Center,
  Chip,
  CloseButton,
  Collapse,
  Divider,
  Group,
  Input,
  Loader,
  Paper,
  Slider,
  Stack,
  Switch,
  Text,
  Modal,
  UnstyledButton,
} from '@mantine/core';
import { Popover } from '~/components/MantineOverlays';
import React, { useMemo, useState } from 'react';
import { trpc } from '~/utils/trpc';
import { Form } from '~/libs/form/components/Form';
import { InputInlineSocialLinkInput } from '~/libs/form/inputs/InputInlineSocialLinkInput';
import { InputProfileImageUpload } from '~/libs/form/inputs/InputProfileImageUpload';
import { InputSimpleImageUpload } from '~/libs/form/inputs/InputSimpleImageUpload';
import { InputText } from '~/libs/form/inputs/InputText';
import { InputTextArea } from '~/libs/form/inputs/InputTextArea';
import { useForm } from '~/libs/form/hooks/useForm';
import { InputSelect } from '~/libs/form/inputs/InputSelect';
import { InputCosmeticSelect } from '~/libs/form/inputs/InputCosmeticSelect';
import { InputChipGroup } from '~/libs/form/inputs/InputChipGroup';
import { InputRTE } from '~/libs/form/inputs/InputRTE';
import { useFormContext } from 'react-hook-form';
import { NextLink } from '~/components/NextLink/NextLink';
import { CustomMarkdown } from '~/components/Markdown/CustomMarkdown';
import rehypeRaw from 'rehype-raw';
import remarkGfm from 'remark-gfm';
import { CardColorPicker } from '~/components/Profile/CardColorPicker';
import { SidebarColorPicker } from '~/components/Profile/SidebarColorPicker';
import { ProfileSidebarPreview } from '~/components/Profile/ProfileSidebarPreview';
import {
  findPickedOption,
  previewSidebarColor,
  previewSidebarCosmetics,
} from '~/components/Profile/profile-sidebar-preview';
import { CREATOR_STUDIO_URL } from '~/shared/constants/creator-studio.constants';
import {
  pageThemeColors,
  pageThemeOrNull,
  profileReactionsOpacityMin,
} from '~/server/schema/user-profile.schema';
import type { ProfilePageTheme } from '~/server/schema/user-profile.schema';
import type {
  ProfileSectionSchema,
  PrivacySettingsSchema,
} from '~/server/schema/user-profile.schema';
import { userProfileUpdateSchema } from '~/server/schema/user-profile.schema';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { AlertWithIcon } from '~/components/AlertWithIcon/AlertWithIcon';
import { IconChevronDown, IconExclamationMark, IconInfoCircle } from '@tabler/icons-react';
import {
  constants,
  creatorCardMaxStats,
  creatorCardStats,
  creatorCardStatsDefaults,
} from '~/server/common/constants';
import { CosmeticType, LinkType } from '~/shared/utils/prisma/enums';
import {
  dedupeBadgesByImage,
  getBadgeConflicts,
  getBadgeImageUrl,
  keepOwnedBadgeIds,
  withUnownedBadgeIds,
} from '~/shared/utils/badge-visibility';
import * as z from 'zod';
import { showErrorNotification, showSuccessNotification } from '~/utils/notifications';
import type { UserWithCosmetics } from '~/server/selectors/user.selector';
import { UserAvatar } from '~/components/UserAvatar/UserAvatar';
import { formatDate } from '~/utils/date-helpers';
import type {
  BadgeCosmetic,
  CardDecorationCosmetic,
  ContentDecorationCosmetic,
  NamePlateCosmetic,
  ProfileBackgroundCosmetic,
  SidebarBackgroundCosmetic,
} from '~/server/selectors/cosmetic.selector';
import { changedCosmeticId, withDefaultCosmetics } from '~/components/Modals/profile-cosmetic-ids';
import { useResetBaseline } from '~/components/Modals/useResetBaseline';
import { getDisplayName, titleCase } from '~/utils/string-helpers';
import type { UserWithProfile } from '~/types/router';

// Collapsed-by-default block so optional bulk pickers (badge highlight/hide)
// don't crowd the modal for users who don't need them.
function CollapsibleSection({
  label,
  description,
  count,
  current,
  children,
}: {
  label: string;
  description: string;
  count?: number;
  /** The current choice, so a closed section still says what is set. */
  current?: string;
  children: React.ReactNode;
}) {
  const [opened, setOpened] = useState(false);
  return (
    <Paper withBorder radius="md" p="sm">
      <UnstyledButton onClick={() => setOpened((o) => !o)} className="w-full">
        <Group justify="space-between" wrap="nowrap">
          <Stack gap={0}>
            <Group gap={6}>
              <Text size="sm" fw={500}>
                {label}
              </Text>
              {!!count && (
                <Badge size="xs" variant="light">
                  {count}
                </Badge>
              )}
              {current && (
                <Text size="sm" c="dimmed" lineClamp={1}>
                  {current}
                </Text>
              )}
            </Group>
            <Text size="xs" c="dimmed">
              {description}
            </Text>
          </Stack>
          <IconChevronDown
            size={16}
            style={{
              flexShrink: 0,
              transform: opened ? 'rotate(180deg)' : undefined,
              transition: 'transform 150ms ease',
            }}
          />
        </Group>
      </UnstyledButton>
      <Collapse in={opened}>
        <Box mt="sm">{children}</Box>
      </Collapse>
    </Paper>
  );
}
import type { UserPublicSettingsSchema } from '~/server/schema/user.schema';
import { userUpdateSchema } from '~/server/schema/user.schema';
import { isEqual } from 'lodash-es';
import { ProfilePictureAlert } from '../User/ProfilePictureAlert';
import { cosmeticInputSchema } from '~/server/schema/cosmetic.schema';
import { CreatorCardV2 } from '~/components/CreatorCard/CreatorCard';
import { isDefined } from '~/utils/type-guards';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { HighlightedBadgesInput } from '~/components/Profile/HighlightedBadgesInput';
import { InputProfileSectionsSettingsInput } from '~/components/Profile/ProfileSectionsSettingsInput';
import { InputShowcaseItemsInput } from '~/components/Profile/ShowcaseItemsInput';
import { ProfileCustomizerTabs } from '~/components/Profile/ProfileCustomizerTabs';
import type { ProfileCustomizerPanel } from '~/components/Profile/ProfileCustomizerTabs';

const schema = z.object({
  ...userProfileUpdateSchema.shape,
  ...userUpdateSchema.pick({
    profilePicture: true,
    nameplateId: true,
    leaderboardShowcase: true,
  }).shape,
  badge: cosmeticInputSchema.nullish(),
  profileImage: z.string().nullish(),
  profileDecoration: cosmeticInputSchema.nullish(),
  profileBackground: cosmeticInputSchema.nullish(),
  cardDecoration: cosmeticInputSchema.nullish(),
  sidebarBackground: cosmeticInputSchema.nullish(),
});

const chipProps: Partial<ChipProps> = {
  size: 'sm',
  radius: 'xl',
  variant: 'filled',
  tt: 'capitalize',
};

type FormDataSchema = z.infer<typeof schema>;

const comFields = ['sfwBio', 'sfwCoverImage', 'sfwMessage', 'sfwBackgroundImage', 'sfwPageTheme'];
// `customizerPanels` is typed against this, so a renamed or unknown tab value fails typecheck.
type CustomizerTab = 'profile' | 'badges' | 'links' | 'page' | 'sidebar' | 'sections' | 'showcase';

export type UserProfileEditModalProps = {
  /** Customizer tab to open on (profile redesign only). */
  initialTab?: CustomizerTab;
};

export default function UserProfileEditModal({
  initialTab = 'profile',
}: UserProfileEditModalProps = {}) {
  const dialog = useDialogContext();

  const utils = trpc.useUtils();
  const currentUser = useCurrentUser();
  const featureFlags = useFeatureFlags();
  const [customizerTab, setCustomizerTab] = useState<string>(initialTab);
  const [pageSite, setPageSite] = useState<'all' | 'com'>('all');

  const { data: leaderboards = [], isLoading: loadingLeaderboards } =
    trpc.leaderboard.getLeaderboards.useQuery(undefined, {
      trpc: { context: { skipBatch: true } },
    });

  const { mutate, isPending: isUpdating } = trpc.userProfile.update.useMutation({
    onSuccess: (data) => {
      if (currentUser) {
        utils.userProfile.customization.invalidate();
        utils.userProfile.about.invalidate();
        // The update returns the profile without the showcase hat, which is read beside it.
        utils.userProfile.get.setData({ username: currentUser.username }, (old) => ({
          ...data,
          showcaseHat: old?.showcaseHat ?? null,
        }));
        utils.userProfile.get.invalidate({ username: currentUser.username });
      }
      showSuccessNotification({ message: 'Profile updated successfully' });
      dialog.onClose();
    },
    onError: async (error) => {
      showErrorNotification({
        title: 'There was an error updating your profile',
        error: new Error(error.message),
      });
    },
  });
  const updateUserMutation = trpc.user.update.useMutation({
    onSuccess: async () => {
      if (currentUser) {
        await currentUser?.refresh();
        // Invalidate all userProfile queries since username may have changed
        await utils.userProfile.get.invalidate();
      }
      dialog.onClose();
    },
    onError: async (error) => {
      showErrorNotification({
        title: 'There was an error updating your profile',
        error: new Error(error.message),
      });
    },
  });

  const { isLoading: loadingProfile, data: user } = trpc.userProfile.get.useQuery(
    { username: currentUser ? currentUser.username : '' },
    { enabled: !!currentUser?.username }
  );
  const redesign = !!featureFlags.profileRedesign;
  const { data: customization, isLoading: loadingCustomization } =
    trpc.userProfile.customization.useQuery(
      { userId: user?.id ?? 0 },
      { enabled: redesign && !!user?.id }
    );
  const { data: aboutData, isLoading: loadingAbout } = trpc.userProfile.about.useQuery(
    { userId: user?.id ?? 0 },
    { enabled: redesign && !!user?.id }
  );
  const { data: defaultSidebarBackgrounds } = trpc.cosmetic.getDefaultSidebarBackgrounds.useQuery(
    undefined,
    { enabled: redesign }
  );
  // claimKey is null on anyone else's profile; this editor only ever loads the owner's.
  const owned = useMemo(
    () =>
      (user?.cosmetics ?? []).flatMap(({ claimKey, ...c }) =>
        claimKey ? [{ ...c, claimKey }] : []
      ),
    [user]
  );

  const allBadges = useMemo(
    () =>
      user
        ? owned
            .filter(({ cosmetic: c }) => c.type === CosmeticType.Badge)
            .map(({ cosmetic, cosmeticId, ...c }) => ({
              ...c,
              ...cosmetic,
              data: cosmetic.data as BadgeCosmetic['data'],
            }))
        : [],
    [user, owned]
  );
  const badges = useMemo(
    () => dedupeBadgesByImage(allBadges, (badge) => getBadgeImageUrl(badge)),
    [allBadges]
  );

  const nameplates = useMemo(
    () =>
      user
        ? owned
            .filter(({ cosmetic: c }) => c.type === CosmeticType.NamePlate && !!c.data)
            .map(({ cosmetic, cosmeticId, ...c }) => ({
              ...c,
              ...cosmetic,
              data: cosmetic.data as NamePlateCosmetic['data'],
            }))
        : [],
    [user, owned]
  );

  const decorations = useMemo(
    () =>
      user
        ? owned
            .filter(({ cosmetic: c }) => c.type === CosmeticType.ProfileDecoration && !!c.data)
            .map(({ cosmetic, cosmeticId, ...c }) => ({
              ...c,
              ...cosmetic,
              data: cosmetic.data as ContentDecorationCosmetic['data'],
            }))
        : [],
    [user, owned]
  );

  const backgrounds = useMemo(
    () =>
      user
        ? owned
            .filter(({ cosmetic: c }) => c.type === CosmeticType.ProfileBackground && !!c.data)
            .map(({ cosmetic, cosmeticId, ...c }) => ({
              ...c,
              ...cosmetic,
              data: cosmetic.data as ProfileBackgroundCosmetic['data'],
            }))
        : [],
    [user, owned]
  );

  const cardDecorations = useMemo(
    () =>
      user
        ? owned
            .filter(({ cosmetic: c }) => c.type === CosmeticType.CardDecoration && !!c.data)
            .map(({ cosmetic, cosmeticId, ...c }) => ({
              ...c,
              ...cosmetic,
              data: cosmetic.data as CardDecorationCosmetic['data'],
            }))
        : [],
    [user, owned]
  );

  const sidebarBackgrounds = useMemo(() => {
    if (!user) return [];
    const ownedSidebarBackgrounds = owned
      .filter(({ cosmetic: c }) => c.type === CosmeticType.SidebarBackground && !!c.data)
      .map(({ cosmetic, cosmeticId, ...c }) => ({
        ...c,
        ...cosmetic,
        data: cosmetic.data as SidebarBackgroundCosmetic['data'],
      }));
    const defaults = (defaultSidebarBackgrounds ?? [])
      .filter((cosmetic) => !!cosmetic.data)
      // `claimed` is the claim key the equip-time grant writes, so the tile still matches once owned.
      .map((cosmetic) => ({
        ...cosmetic,
        claimKey: 'claimed',
        data: cosmetic.data as SidebarBackgroundCosmetic['data'],
      }));
    return withDefaultCosmetics<
      (typeof ownedSidebarBackgrounds)[number] | (typeof defaults)[number]
    >(ownedSidebarBackgrounds, defaults);
  }, [user, owned, defaultSidebarBackgrounds]);

  // `getLeaderboards` is already domain-scoped, so this list is whatever is visible
  // on the current host — no second filter on `domain` belongs here.
  const leaderboardOptions = useMemo(
    () =>
      leaderboards
        .filter((board) => board.public)
        .map(({ title, id }) => ({
          label: titleCase(title),
          value: id,
        })),
    [leaderboards]
  );

  const form = useForm({ schema, shouldUnregister: false });

  const [
    badge,
    nameplateId,
    profileDecoration,
    profileBackground,
    cardDecoration,
    message,
    bio,
    sfwMessage,
    sfwBio,
    location,
    profileImage,
    profilePicture,
    profileSectionsSettings,
    creatorCardStatsPreferences,
    privacySettings,
    sfwBackgroundImage,
  ] = form.watch([
    'badge',
    'nameplateId',
    'profileDecoration',
    'profileBackground',
    'cardDecoration',
    'message',
    'bio',
    'sfwMessage',
    'sfwBio',
    'location',
    'profileImage',
    'profilePicture',
    'profileSectionsSettings',
    'creatorCardStatsPreferences',
    'privacySettings',
    'sfwBackgroundImage',
  ]);
  // Every owned badge, before the one-per-image dedupe: a duplicate-image badge has no tile but is owned.
  const ownedBadgeIds = useMemo(
    () =>
      owned.filter(({ cosmetic: c }) => c.type === CosmeticType.Badge).map((c) => c.cosmetic.id),
    [owned]
  );
  const highlightedBadgeIds = keepOwnedBadgeIds(
    privacySettings?.highlightedBadgeIds,
    ownedBadgeIds
  );
  const hiddenBadgeIds = keepOwnedBadgeIds(privacySettings?.hiddenBadgeIds, ownedBadgeIds);
  const displayShowcase = useMemo(() => {
    const sections = (profileSectionsSettings ?? []) as ProfileSectionSchema[];
    return !!sections.find((s) => s.key === 'showcase' && s.enabled);
  }, [profileSectionsSettings]);

  const publicSettings = user?.publicSettings as UserPublicSettingsSchema;

  // With the redesign, the form waits for its own reads so the first snapshot holds their values.
  const redesignLoaded = !redesign || (!!customization && !!aboutData);
  const formData = useMemo(() => {
    if (!user?.profile || !redesignLoaded) return undefined;
    const equippedCosmetics = owned
      .filter((c) => !!c.equippedAt)
      .map(({ cosmetic, data, ...rest }) => ({ ...rest, ...cosmetic }));
    const selectedBadge = equippedCosmetics.find((c) => c.type === CosmeticType.Badge);
    const selectedNameplate = equippedCosmetics.find((c) => c.type === CosmeticType.NamePlate);
    const selectedProfileDecoration = equippedCosmetics.find(
      (c) => c.type === CosmeticType.ProfileDecoration
    );
    const selectedProfileBackground = equippedCosmetics.find(
      (c) => c.type === CosmeticType.ProfileBackground
    );
    const selectedCardDecoration = equippedCosmetics.find(
      (c) => c.type === CosmeticType.CardDecoration
    );
    const selectedSidebarBackground = equippedCosmetics.find(
      (c) => c.type === CosmeticType.SidebarBackground
    );
    return {
      ...user.profile,
      // `profile.bio`/`message`/`coverImage` are resolved for the current domain, so
      // editing them on civitai.com would write the SFW copy back over the default.
      // The editor always works on the two stored variants.
      bio: user.profile.defaultBio,
      message: user.profile.defaultMessage,
      // TODO: Fix typing at some point :grimacing:.
      coverImage: user.profile.defaultCoverImage as unknown as FormDataSchema['coverImage'],
      sfwCoverImage: user.profile.sfwCoverImage as unknown as FormDataSchema['sfwCoverImage'],
      // A showcase stored before `userProfile.update` was bounded can be longer than the
      // limit; sent back whole it would fail validation on every save, silently when the
      // Showcase section is hidden. Trimmed the way `addEntityToShowcase` trims.
      showcaseItems: user.profile.showcaseItems?.slice(0, constants.profile.showcaseItemsLimit),
      profileImage: user?.image,
      socialLinks: (user?.links ?? [])
        .filter((link) => link.type === LinkType.Social)
        .map((link) => ({
          id: link.id,
          url: link.url,
          type: link.type,
        })),
      sponsorshipLinks: (user?.links ?? [])
        .filter((link) => link.type === LinkType.Sponsorship)
        .map((link) => ({
          id: link.id,
          url: link.url,
          type: link.type,
        })),
      nameplateId: selectedNameplate?.id ?? null,
      badge: selectedBadge ?? null,
      profileDecoration: selectedProfileDecoration ?? null,
      profileBackground: selectedProfileBackground ?? null,
      cardDecoration: selectedCardDecoration ?? null,
      sidebarBackground: selectedSidebarBackground ?? null,
      leaderboardShowcase: user?.leaderboardShowcase ?? null,
      profilePicture: user.profilePicture
        ? (user.profilePicture as FormDataSchema['profilePicture'])
        : user.image
        ? { url: user.image, type: 'image' as const }
        : null,
      creatorCardStatsPreferences:
        publicSettings?.creatorCardStatsPreferences ?? creatorCardStatsDefaults,
      privacySettings: user.profile.privacySettings as PrivacySettingsSchema,
      ...(redesign && {
        backgroundImage: (customization?.stored?.backgroundImage ??
          null) as unknown as FormDataSchema['backgroundImage'],
        sfwBackgroundImage: (customization?.stored?.sfwBackgroundImage ??
          null) as unknown as FormDataSchema['sfwBackgroundImage'],
        pageTheme: customization?.stored?.pageTheme ?? null,
        sfwPageTheme: customization?.stored?.sfwPageTheme ?? null,
        about: aboutData?.about ?? null,
      }),
    };
  }, [user, owned, publicSettings, redesign, redesignLoaded, customization, aboutData]);
  const previousData = useResetBaseline<FormDataSchema>(formData, form.reset);

  const handleClose = () => dialog.onClose();
  const handleSubmit = (data: FormDataSchema) => {
    const {
      profilePicture: prevProfilePicture,
      badge: prevBadgeId,
      nameplateId: prevNameplateId,
      profileDecoration: prevProfileDecorationId,
      profileBackground: prevProfileBackgroundId,
      cardDecoration: prevCardDecoration,
      sidebarBackground: prevSidebarBackground,
      leaderboardShowcase: prevLeaderboardShowcase,
      ...prevProfileData
    } = previousData.current ?? {};
    const {
      profilePicture,
      nameplateId,
      badge,
      profileDecoration,
      profileBackground,
      cardDecoration,
      sidebarBackground,
      leaderboardShowcase,
      creatorCardStatsPreferences,
      ...profileData
    } = data;

    const shouldUpdateUser =
      prevProfilePicture?.url !== profilePicture?.url ||
      badge !== prevBadgeId ||
      nameplateId !== prevNameplateId ||
      profileDecoration !== prevProfileDecorationId ||
      profileBackground !== prevProfileBackgroundId ||
      changedCosmeticId(cardDecoration, prevCardDecoration) !== undefined ||
      changedCosmeticId(sidebarBackground, prevSidebarBackground) !== undefined ||
      leaderboardShowcase !== prevLeaderboardShowcase;
    const shouldUpdateProfile = !isEqual(prevProfileData, profileData);

    if (shouldUpdateProfile) mutate({ creatorCardStatsPreferences, ...profileData });
    if (user && shouldUpdateUser)
      updateUserMutation.mutate({
        id: user.id,
        profilePicture,
        badgeId: badge?.id ?? null,
        nameplateId,
        profileDecorationId: profileDecoration?.id ?? null,
        profileBackgroundId: profileBackground?.id ?? null,
        cardDecorationId: changedCosmeticId(cardDecoration, prevCardDecoration),
        sidebarBackgroundId: changedCosmeticId(sidebarBackground, prevSidebarBackground),
        leaderboardShowcase,
      });
  };

  const isLoading =
    loadingProfile ||
    loadingLeaderboards ||
    (redesign && !!user?.id && (loadingCustomization || loadingAbout));

  if (!user && !isLoading) {
    return (
      <Stack>
        <AlertWithIcon icon={<IconExclamationMark />} color="red">
          Something went wrong. we could not fetch your user.
        </AlertWithIcon>

        <Center>
          <Button variant="default" onClick={handleClose}>
            Close
          </Button>
        </Center>
      </Stack>
    );
  }

  if (isLoading) {
    return (
      <Center>
        <Loader />
      </Center>
    );
  }

  const loading = isUpdating || updateUserMutation.isPending;
  const isPaidMember = !!currentUser?.isPaidMember;

  const templateImage = profilePicture?.url ?? profileImage;
  const userWithCosmetics: UserWithCosmetics | null = user
    ? {
        ...user,
        image: templateImage || user.image,
        cosmetics: [],
        deletedAt: null,
        profilePicture: {
          ...user.profilePicture,
          url: templateImage || user.image,
        } as UserWithCosmetics['profilePicture'],
      }
    : null;

  // console.log(userWithCosmetics);
  const cosmeticOverwrites = [
    badge ? badges.find((c) => c.id === badge.id) : undefined,
    nameplateId ? nameplates.find((c) => c.id === nameplateId) : undefined,
    profileDecoration ? decorations.find((c) => c.id === profileDecoration.id) : undefined,
    profileBackground ? backgrounds.find((c) => c.id === profileBackground.id) : undefined,
    cardDecoration ? cardDecorations.find((c) => c.id === cardDecoration.id) : undefined,
  ].filter(isDefined);

  const setHighlightedBadges = (nextHighlighted: number[]) =>
    form.setValue('privacySettings', {
      ...privacySettings,
      highlightedBadgeIds: withUnownedBadgeIds(
        nextHighlighted,
        privacySettings?.highlightedBadgeIds,
        ownedBadgeIds
      ),
      // A pinned badge can't also be hidden.
      hiddenBadgeIds: withUnownedBadgeIds(
        hiddenBadgeIds.filter((id) => !nextHighlighted.includes(id)),
        privacySettings?.hiddenBadgeIds,
        ownedBadgeIds
      ),
    });
  const setHiddenBadges = (nextHidden: number[]) =>
    form.setValue('privacySettings', {
      ...privacySettings,
      hiddenBadgeIds: withUnownedBadgeIds(
        nextHidden,
        privacySettings?.hiddenBadgeIds,
        ownedBadgeIds
      ),
      // Hiding a badge unpins it.
      highlightedBadgeIds: withUnownedBadgeIds(
        highlightedBadgeIds.filter((id) => !nextHidden.includes(id)),
        privacySettings?.highlightedBadgeIds,
        ownedBadgeIds
      ),
    });

  const showBadgesSwitch = (
    <Switch
      label="Show badges on profile"
      checked={privacySettings?.showBadges !== false}
      onChange={(e) =>
        form.setValue('privacySettings', {
          ...privacySettings,
          showBadges: e.currentTarget.checked,
        })
      }
    />
  );

  const featuredBadge = badge ? allBadges.find((c) => c.id === badge.id) : undefined;
  const badgeConflicts = getBadgeConflicts({
    badges: allBadges,
    hiddenIds: hiddenBadgeIds,
    highlightedIds: highlightedBadgeIds,
    featuredId: featuredBadge?.id,
    getImageUrl: getBadgeImageUrl,
  });
  const badgesGroup = (
    <Stack gap="md">
      {showBadgesSwitch}
      <CollapsibleSection
        label="Featured badge"
        description="The badge shown next to your name."
        current={featuredBadge?.name ?? 'None'}
      >
        <InputCosmeticSelect
          name="badge"
          withNone
          shopUrl={`/shop?cosmeticTypes=${CosmeticType.Badge}`}
          nothingFound={<Text size="xs">You don&rsquo;t have any badges yet</Text>}
          data={badges}
          getBlockedReason={(item) => badgeConflicts.featured(item.id)}
          onShopClick={handleClose}
        />
      </CollapsibleSection>
      <CollapsibleSection
        label="Highlighted badges"
        description="Pin badges to the top of your profile's badge list."
        count={highlightedBadgeIds.length}
      >
        <HighlightedBadgesInput
          badges={allBadges}
          value={highlightedBadgeIds}
          getBlockedReason={badgeConflicts.highlight}
          onChange={setHighlightedBadges}
        />
      </CollapsibleSection>
      <CollapsibleSection
        label="Hidden badges"
        description="Hidden badges won't be shown on your profile."
        count={hiddenBadgeIds.length}
      >
        <HighlightedBadgesInput
          variant="hide"
          badges={allBadges}
          value={hiddenBadgeIds}
          getBlockedReason={badgeConflicts.hide}
          onChange={setHiddenBadges}
        />
      </CollapsibleSection>
    </Stack>
  );

  const profileGroup = (
    <>
      <Stack>
        {userWithCosmetics && (
          <>
            {featureFlags.cosmeticShop ? (
              <Stack align="center">
                <CreatorCardV2
                  user={userWithCosmetics}
                  cosmeticOverwrites={cosmeticOverwrites}
                  useEquippedCosmetics={false}
                  style={{ width: '100%', maxWidth: '450px' }}
                  statDisplayOverwrite={creatorCardStatsPreferences}
                />
              </Stack>
            ) : (
              <ProfilePreview
                user={user}
                badge={badge ? badges.find((c) => c.id === badge.id) : undefined}
                nameplate={nameplateId ? nameplates.find((c) => c.id === nameplateId) : undefined}
                profileImage={profilePicture?.url ?? profileImage}
              />
            )}
          </>
        )}
        <Stack gap="md">
          {featureFlags.cosmeticShop && (
            <>
              <InputProfileImageUpload name="profilePicture" label="Edit avatar" />
              <Divider label="Showcase Stats" />
              <InputChipGroup name="creatorCardStatsPreferences" multiple>
                <Group gap={8}>
                  {Object.values(creatorCardStats).map((type, index) => (
                    <Chip key={index} value={type} {...chipProps}>
                      <span>{getDisplayName(type)}</span>
                    </Chip>
                  ))}
                </Group>
              </InputChipGroup>
              {(creatorCardStatsPreferences?.length ?? 0) > creatorCardMaxStats && (
                <Text c="red" size="xs">
                  A maximum of {creatorCardMaxStats} stats can be displayed
                </Text>
              )}
              <ProfilePictureAlert ingestion={user?.profilePicture?.ingestion} />
              <CollapsibleSection
                label="Avatar decoration"
                description="The frame around your profile picture."
                current={
                  (profileDecoration &&
                    decorations.find((c) => c.id === profileDecoration.id)?.name) ||
                  'None'
                }
              >
                <InputCosmeticSelect
                  name="profileDecoration"
                  withNone
                  shopUrl={`/shop?cosmeticTypes=${CosmeticType.ProfileDecoration}`}
                  data={decorations}
                  nothingFound={
                    <Text size="xs">You don&rsquo;t have any avatar decorations yet</Text>
                  }
                  onShopClick={handleClose}
                />
              </CollapsibleSection>
              <CollapsibleSection
                label="Creator Card Backgrounds"
                description="Shown behind your creator card."
                current={
                  (profileBackground &&
                    backgrounds.find((c) => c.id === profileBackground.id)?.name) ||
                  'None'
                }
              >
                <InputCosmeticSelect
                  name="profileBackground"
                  withNone
                  shopUrl={`/shop?cosmeticTypes=${CosmeticType.ProfileBackground}`}
                  nothingFound={
                    <Text size="xs">You don&rsquo;t have any profile backgrounds yet</Text>
                  }
                  data={backgrounds}
                  onShopClick={handleClose}
                />
              </CollapsibleSection>
              {/* No shop link: card glows are not in the shop yet. */}
              {cardDecorations.length > 0 && (
                <InputCosmeticSelect
                  name="cardDecoration"
                  label="Creator Card Glow"
                  description="Select it again to turn the glow off"
                  data={cardDecorations}
                />
              )}
            </>
          )}

          {!redesign && showBadgesSwitch}
          <Switch
            label="Show what my Creator Score is made of"
            description="Visitors see the share from models, images, articles and followers, never the score"
            checked={privacySettings?.showScoreSplit !== false}
            onChange={(e) =>
              form.setValue('privacySettings', {
                ...privacySettings,
                showScoreSplit: e.currentTarget.checked,
              })
            }
          />
          {!redesign && (
            <>
              <InputCosmeticSelect
                name="badge"
                label="Featured Badge"
                shopUrl={`/shop?cosmeticTypes=${CosmeticType.Badge}`}
                nothingFound={<Text size="xs">You don&rsquo;t have any badges yet</Text>}
                data={badges}
                onShopClick={handleClose}
              />
              <CollapsibleSection
                label="Highlighted badges"
                description="Pin badges to the top of your profile's badge list."
                count={highlightedBadgeIds.length}
              >
                <HighlightedBadgesInput
                  badges={allBadges}
                  value={highlightedBadgeIds}
                  hiddenIds={hiddenBadgeIds}
                  onChange={setHighlightedBadges}
                />
              </CollapsibleSection>
              <CollapsibleSection
                label="Hidden badges"
                description="Hidden badges won't be shown on your profile."
                count={hiddenBadgeIds.length}
              >
                <HighlightedBadgesInput
                  variant="hide"
                  badges={allBadges}
                  value={hiddenBadgeIds}
                  onChange={setHiddenBadges}
                />
              </CollapsibleSection>
            </>
          )}
        </Stack>
        <Stack>
          <InputSelect
            name="nameplateId"
            placeholder="Select style"
            label={
              <Group gap={4} wrap="nowrap">
                <Input.Label>Nameplate Style</Input.Label>
                <Popover withArrow width={300} withinPortal position="top">
                  <Popover.Target>
                    <Box
                      display="inline-block"
                      style={{ lineHeight: 0.8, cursor: 'pointer', opacity: 0.5 }}
                    >
                      <IconInfoCircle size={16} />
                    </Box>
                  </Popover.Target>
                  <Popover.Dropdown>
                    <Text fw={500} size="sm">
                      Nameplates
                    </Text>
                    <Text size="sm">
                      Nameplates change the appearance of your username. They can include special
                      colors or effects. You can earn nameplates by being a subscriber or earning
                      trophies on the site.
                    </Text>
                  </Popover.Dropdown>
                </Popover>
              </Group>
            }
            nothingFoundMessage="Your earned nameplate styles will appear here"
            data={
              nameplates.map((cosmetic) => ({
                label: cosmetic.name,
                value: cosmetic.id,
              })) ?? []
            }
            clearable
          />
          <InputSelect
            label="Showcase Leaderboard"
            placeholder="Select a leaderboard"
            description="Choose which leaderboard badge to display on your profile card"
            name="leaderboardShowcase"
            data={leaderboardOptions}
            disabled={loadingLeaderboards}
            searchable
            clearable
          />
        </Stack>
      </Stack>
    </>
  );
  const linksGroup = (
    <>
      <InputInlineSocialLinkInput name="socialLinks" label="Social Links" type={LinkType.Social} />
      <InputInlineSocialLinkInput
        name="sponsorshipLinks"
        label="Sponsorship Links"
        type={LinkType.Sponsorship}
      />
    </>
  );
  const profilePageGroup = (
    <>
      <InputSimpleImageUpload
        name="coverImage"
        label="Cover Image"
        description={`Suggested resolution: ${constants.profile.coverImageWidth}x${
          constants.profile.coverImageHeight
        }px${
          redesign
            ? '. Phones show a taller crop from the centre, so keep the subject in the middle.'
            : ''
        }`}
        aspectRatio={constants.profile.coverImageAspectRatio}
        // Im aware ideally this should ideally be 450, but images will look better on a higher res here
        previewWidth={constants.profile.coverImageWidth}
      />
      {redesign ? (
        <Stack gap="xs">
          <Text size="sm" c="dimmed">
            Profile announcements are now part of creator announcements.{' '}
            <Text component="a" href={`${CREATOR_STUDIO_URL}/announcements`} c="blue" inherit>
              Manage your announcements
            </Text>
          </Text>
          {/* Still rendered on the profile until migrated, so this is the owner's only way to take it down. */}
          {(!!message || !!sfwMessage) && (
            <AlertWithIcon icon={<IconInfoCircle />} color="gray" size="sm">
              <Stack gap={4}>
                <Text size="sm">
                  Your old profile announcement still shows on your profile while you have no live
                  announcement:
                </Text>
                {[message, sfwMessage].filter(Boolean).map((text, i) => (
                  <Text key={i} component="div" size="sm" c="dimmed" lineClamp={3}>
                    <CustomMarkdown
                      rehypePlugins={[rehypeRaw, remarkGfm]}
                      allowedElements={['a', 'p']}
                      unwrapDisallowed
                    >
                      {text}
                    </CustomMarkdown>
                  </Text>
                ))}
                <Group>
                  <Button
                    size="compact-sm"
                    variant="light"
                    color="red"
                    onClick={() => {
                      form.setValue('message', null, { shouldDirty: true });
                      form.setValue('sfwMessage', null, { shouldDirty: true });
                    }}
                  >
                    Remove old announcement
                  </Button>
                </Group>
              </Stack>
            </AlertWithIcon>
          )}
        </Stack>
      ) : (
        <InputTextArea
          autosize
          name="message"
          description="Have something you want to share with people visiting your profile? Put it here and we'll display it at the top of your page"
          maxLength={constants.profile.messageMaxLength}
          labelProps={{ style: { width: '100%' } }}
          label={
            <Group className="w-full" justify="space-between">
              <Text>Announcement</Text>
              <Text size="xs">
                {message?.length ?? 0}/{constants.profile.messageMaxLength}
              </Text>
            </Group>
          }
        />
      )}
      <InputTextArea
        name="bio"
        labelProps={{ style: { width: '100%' } }}
        label={
          <Group className="w-full" justify="space-between">
            <Text>Bio</Text>
            <Text size="xs">
              {bio?.length ?? 0}/{constants.profile.bioMaxLength}
            </Text>
          </Group>
        }
        autosize
        maxLength={constants.profile.bioMaxLength}
      />
      <InputText
        name="location"
        labelProps={{ style: { width: '100%' } }}
        label={
          <Group className="w-full" justify="space-between">
            <Text>Location</Text>
            <Text size="xs">
              {location?.length ?? 0}/{constants.profile.locationMaxLength}
            </Text>
          </Group>
        }
        maxLength={constants.profile.locationMaxLength}
      />
      {redesign && (
        <InputRTE
          name="about"
          label="About"
          description="A longer introduction, shown on your About tab."
          editorSize="md"
          includeControls={['heading', 'formatting', 'list', 'link']}
          withLinkValidation
        />
      )}
      {redesign && <PageCustomizationFields />}
    </>
  );
  const civitaiComGroup = (
    <>
      <Text size="xs" c="dimmed">
        Show something different to visitors on civitai.com. Anything you leave off here is shown
        the same on every Civitai site.
      </Text>
      <InputSimpleImageUpload
        name="sfwCoverImage"
        label="Cover Image (civitai.com)"
        description="Leave empty to use the cover image above."
        aspectRatio={constants.profile.coverImageAspectRatio}
        previewWidth={constants.profile.coverImageWidth}
      />
      {redesign && isPaidMember && (
        <InputSimpleImageUpload
          name="sfwBackgroundImage"
          label="Page background (civitai.com)"
          description="Leave empty to use the page background above. Only a safe-for-work image shows on civitai.com."
          aspectRatio={previewRatio(sfwBackgroundImage)}
          previewWidth={constants.profile.coverImageWidth}
        />
      )}
      {redesign && <SfwColorFields />}
      {!redesign && (
        <Stack gap="xs">
          <Switch
            label="Different announcement on civitai.com"
            checked={sfwMessage != null}
            onChange={(e) =>
              form.setValue('sfwMessage', e.currentTarget.checked ? '' : null, {
                shouldDirty: true,
              })
            }
          />
          {sfwMessage != null && (
            <InputTextArea
              autosize
              name="sfwMessage"
              description="Leave blank to show no announcement on civitai.com."
              maxLength={constants.profile.messageMaxLength}
              labelProps={{ style: { width: '100%' } }}
              label={
                <Group className="w-full" justify="space-between">
                  <Text>Announcement (civitai.com)</Text>
                  <Text size="xs">
                    {sfwMessage.length}/{constants.profile.messageMaxLength}
                  </Text>
                </Group>
              }
            />
          )}
        </Stack>
      )}
      <Stack gap="xs">
        <Switch
          label="Different bio on civitai.com"
          checked={sfwBio != null}
          onChange={(e) =>
            form.setValue('sfwBio', e.currentTarget.checked ? '' : null, { shouldDirty: true })
          }
        />
        {sfwBio != null && (
          <InputTextArea
            autosize
            name="sfwBio"
            description="Leave blank to show no bio on civitai.com."
            maxLength={constants.profile.bioMaxLength}
            labelProps={{ style: { width: '100%' } }}
            label={
              <Group className="w-full" justify="space-between">
                <Text>Bio (civitai.com)</Text>
                <Text size="xs">
                  {sfwBio.length}/{constants.profile.bioMaxLength}
                </Text>
              </Group>
            }
          />
        )}
      </Stack>
    </>
  );
  const sectionsGroup = (
    <>
      {user?.profile && (
        <InputProfileSectionsSettingsInput
          name="profileSectionsSettings"
          label="Page sections"
          showcaseSections={user.profile.showcaseSections}
          description="Drag diferent sections on your profile in order of your preference"
        />
      )}
    </>
  );
  const showcaseGroup = (
    <>
      {displayShowcase && (
        <InputShowcaseItemsInput
          name="showcaseItems"
          label="Showcase Items"
          limit={constants.profile.showcaseItemsLimit}
          // The search finds the owner's own items; without a username it is not shown.
          username={featureFlags.profileRedesign ? user?.username ?? undefined : undefined}
          ownerId={featureFlags.profileRedesign ? user?.id : undefined}
          description={
            featureFlags.profileRedesign
              ? `Pick up to ${constants.profile.showcaseItemsLimit} of your images and models below, or use "Add to showcase" on them.`
              : `Select up to ${constants.profile.showcaseItemsLimit} items to showcase on your profile. You do this via the "Add to showcase" button on models and images`
          }
        />
      )}
    </>
  );

  const sidebarGroup = (
    <SidebarFields user={user} backgrounds={sidebarBackgrounds} onShopClick={handleClose} />
  );

  const customizerPanels: (ProfileCustomizerPanel & { value: CustomizerTab })[] = [
    {
      value: 'profile',
      label: 'Profile',
      fields: [
        'cardDecoration',
        'creatorCardStatsPreferences',
        'leaderboardShowcase',
        'nameplateId',
        'profileBackground',
        'profileDecoration',
        'profilePicture',
      ],
      content: profileGroup,
    },
    { value: 'badges', label: 'Badges', fields: ['badge'], content: badgesGroup },
    {
      value: 'links',
      label: 'Links',
      fields: ['socialLinks', 'sponsorshipLinks'],
      content: linksGroup,
    },
    {
      value: 'page',
      label: 'Profile page',
      fields: [
        'bio',
        'coverImage',
        'location',
        'message',
        'about',
        'backgroundImage',
        'pageTheme',
        ...comFields,
      ],
      content: (
        <>
          <SegmentedControl
            value={pageSite}
            onChange={(value) => setPageSite(value as 'all' | 'com')}
            data={[
              { value: 'all', label: 'Every site' },
              { value: 'com', label: 'civitai.com' },
            ]}
          />
          {pageSite === 'com' ? civitaiComGroup : profilePageGroup}
        </>
      ),
    },
    ...(redesign
      ? [
          {
            value: 'sidebar' as const,
            label: 'Sidebar',
            fields: ['sidebarBackground'],
            content: sidebarGroup,
          },
        ]
      : []),
    ...(!!user?.profile
      ? [
          {
            value: 'sections' as const,
            label: 'Page sections',
            fields: ['profileSectionsSettings'],
            content: sectionsGroup,
          },
        ]
      : []),
    ...(!!displayShowcase
      ? [
          {
            value: 'showcase' as const,
            label: 'Showcase items',
            fields: ['showcaseItems'],
            content: showcaseGroup,
          },
        ]
      : []),
  ];

  const header = (
    <Group justify="space-between">
      <Text fz={24} fw={590}>
        Customize Profile
      </Text>

      <Group>
        <Button radius="xl" size="md" loading={loading} type="submit">
          Save Changes
        </Button>
        <CloseButton
          size="md"
          radius="xl"
          variant="transparent"
          ml="auto"
          iconSize={20}
          loading={loading}
          onClick={() => {
            dialog.onClose();
          }}
        />
      </Group>
    </Group>
  );

  return (
    <Modal {...dialog} withCloseButton={false} closeOnEscape={false} withinPortal={false} size="xl">
      <Form
        form={form}
        onSubmit={handleSubmit}
        onError={(errors) => {
          // A field with an error may sit on a tab that isn't showing.
          const field = Object.keys(errors)[0];
          const panel = customizerPanels.find((p) => p.fields.includes(field));
          if (panel) setCustomizerTab(panel.value);
          if (panel?.value === 'page') setPageSite(comFields.includes(field) ? 'com' : 'all');
        }}
      >
        <Stack>
          {!featureFlags.profileRedesign && header}
          {featureFlags.profileRedesign ? (
            <ProfileCustomizerTabs
              header={header}
              panels={customizerPanels}
              value={customizerTab}
              onChange={setCustomizerTab}
            />
          ) : (
            <>
              <Divider label="Profile" />
              {profileGroup}
              <Divider label="Links" />
              {linksGroup}
              <Divider label="Profile Page" />
              {profilePageGroup}
              <Divider label="Civitai.com" />
              {civitaiComGroup}
              {sectionsGroup}
              {showcaseGroup}
            </>
          )}
          <Group justify="flex-end" align="flex-end">
            <Button radius="xl" size="md" loading={loading} type="submit">
              Save Changes
            </Button>
          </Group>
        </Stack>
      </Form>
    </Modal>
  );
}

type ProfilePreviewProps = {
  user?: UserWithProfile;
  badge?: BadgeCosmetic;
  nameplate?: NamePlateCosmetic;
  profileImage?: string | null;
  profileDecoration?: ContentDecorationCosmetic | null;
  profileBackground?: ProfileBackgroundCosmetic | null;
};

export function ProfilePreview({
  // deprecated
  user,
  badge,
  nameplate,
  profileImage,
  profileBackground,
}: ProfilePreviewProps) {
  if (!user) return null;

  const userWithCosmetics: UserWithCosmetics = {
    ...user,
    image: profileImage || user.image,
    cosmetics: [],
    deletedAt: null,
    profilePicture: {
      ...user.profilePicture,
      url: profileImage || user.image,
    } as UserWithCosmetics['profilePicture'],
  };
  if (badge)
    userWithCosmetics.cosmetics.push({ cosmetic: { ...badge, type: 'Badge' }, data: null });
  if (nameplate)
    userWithCosmetics.cosmetics.push({
      cosmetic: { ...nameplate, type: 'NamePlate' },
      data: null,
    });

  return (
    <Stack gap={4}>
      <Input.Label>Preview</Input.Label>
      <Paper p="sm" withBorder>
        <UserAvatar
          user={userWithCosmetics}
          size="lg"
          subText={user.createdAt ? `Member since ${formatDate(user.createdAt)}` : ''}
          withOverlay={!!profileBackground}
          withUsername
        />
      </Paper>
    </Stack>
  );
}

/** Members-only page background, card colour and opacity (profile redesign). */
function PageCustomizationFields() {
  const currentUser = useCurrentUser();
  const form = useFormContext<FormDataSchema>();
  const [cover, background, pageTheme] = form.watch(['coverImage', 'backgroundImage', 'pageTheme']);

  if (!currentUser?.isPaidMember)
    return (
      <Paper withBorder radius="md" p="sm">
        <Text size="sm" fw={500}>
          Page background and card colour
        </Text>
        <Text size="xs" c="dimmed">
          Members can set a background for their whole profile page and tint its cards.{' '}
          <Text component={NextLink} href="/pricing" c="blue" inherit>
            Become a member
          </Text>
        </Text>
      </Paper>
    );

  return (
    <Stack gap="sm">
      <Divider label="Members" labelPosition="left" />
      <InputSimpleImageUpload
        name="backgroundImage"
        label="Page background"
        description={`Fills the screen behind your profile and is cropped to fit, so phones show less of the sides than wide screens; a taller image scrolls with the page. Suggested resolution: ${constants.profile.pageBackgroundWidth}x${constants.profile.pageBackgroundHeight}px, with the subject in the middle. A new upload appears once it has been scanned.`}
        aspectRatio={previewRatio(background)}
        previewWidth={constants.profile.coverImageWidth}
      />
      <CardColorPicker
        value={pageTheme ?? null}
        cover={cover as { hash?: string | null } | null}
        background={background as { hash?: string | null } | null}
        onChange={(next) => form.setValue('pageTheme', next, { shouldDirty: true })}
      />
      <ReactionsOpacityField />
    </Stack>
  );
}

function ReactionsOpacityField() {
  const form = useFormContext<FormDataSchema>();
  const pageTheme = form.watch('pageTheme');
  const opacity = pageTheme?.reactions?.opacity ?? 100;
  return (
    <div>
      <Group justify="space-between" mb={4}>
        <Text size="sm">Reactions box opacity</Text>
        <Text size="sm" c="dimmed">
          {opacity}%
        </Text>
      </Group>
      <Slider
        min={profileReactionsOpacityMin}
        max={100}
        step={5}
        value={opacity}
        onChange={(next) => {
          const { reactions: _reactions, ...rest } = pageTheme ?? {};
          // Fully opaque is the default, so it is stored as nothing.
          const theme: ProfilePageTheme =
            next < 100 ? { ...rest, reactions: { opacity: next } } : rest;
          form.setValue('pageTheme', pageThemeOrNull(theme), { shouldDirty: true });
        }}
        marks={[{ value: profileReactionsOpacityMin }, { value: 70 }, { value: 100 }]}
        label={null}
        aria-label="Reactions box opacity"
      />
      <Text size="xs" c="dimmed" mt={4}>
        The box with the reactions under each image on your Images and Videos tabs.
      </Text>
    </div>
  );
}

/** The preview's height over width: the picture's own shape, or 16:9 until a new upload's size is known. */
function previewRatio(image: unknown) {
  const { width, height } = (image ?? {}) as { width?: number | null; height?: number | null };
  return width && height ? height / width : 9 / 16;
}

/** The sidebar's own colour, members only; it lives in pageTheme beside the card colours. */
function SidebarColorField() {
  const currentUser = useCurrentUser();
  const form = useFormContext<FormDataSchema>();
  const [cover, background, pageTheme] = form.watch(['coverImage', 'backgroundImage', 'pageTheme']);
  if (!currentUser?.isPaidMember) return null;
  return (
    <SidebarColorPicker
      value={pageTheme?.sidebar?.color ?? null}
      cover={cover as { hash?: string | null } | null}
      background={background as { hash?: string | null } | null}
      onChange={(color) => {
        const { sidebar: _sidebar, ...rest } = pageTheme ?? {};
        const next: ProfilePageTheme = color ? { ...rest, sidebar: { color } } : rest;
        form.setValue('pageTheme', pageThemeOrNull(next), { shouldDirty: true });
      }}
    />
  );
}

/**
 * The sidebar background picker, colour and preview. Hover state lives here so that moving across
 * the tiles re-renders this and not the whole customizer.
 */
function SidebarFields({
  user,
  backgrounds,
  onShopClick,
}: {
  user: UserWithProfile | undefined;
  backgrounds: React.ComponentProps<typeof InputCosmeticSelect>['data'];
  onShopClick: () => void;
}) {
  const [hovered, setHovered] = useState<SidebarBackgroundCosmetic['data'] | null>(null);
  return (
    <div className="flex flex-col-reverse gap-4 sm:flex-row sm:items-start">
      <Stack gap="md" className="min-w-0 flex-1">
        <SidebarColorField />
        <InputCosmeticSelect
          name="sidebarBackground"
          label="Sidebar background"
          description="Shown behind your profile picture, fading into the sidebar below"
          withNone
          shopUrl={`/shop?cosmeticTypes=${CosmeticType.SidebarBackground}`}
          nothingFound={<Text size="xs">You don&rsquo;t have any sidebar backgrounds yet</Text>}
          data={backgrounds}
          onShopClick={onShopClick}
          onItemHover={(item) =>
            setHovered(item ? (item.data as SidebarBackgroundCosmetic['data']) : null)
          }
          // Two or three across, beside the preview.
          gridProps={{ cols: { base: 2, xs: 3 } }}
        />
      </Stack>
      {user && (
        <SidebarPreviewField user={user} backgrounds={backgrounds} hoveredBackground={hovered} />
      )}
    </div>
  );
}

/** The sidebar with what's picked in the form, saved or not; a hovered option replaces the picked one. */
function SidebarPreviewField({
  user,
  backgrounds,
  hoveredBackground,
}: {
  user: NonNullable<UserWithProfile>;
  backgrounds: React.ComponentProps<typeof InputCosmeticSelect>['data'];
  hoveredBackground: SidebarBackgroundCosmetic['data'] | null;
}) {
  const currentUser = useCurrentUser();
  const form = useFormContext<FormDataSchema>();
  const features = useFeatureFlags();
  const [sidebarBackground, profileDecoration, badge, nameplateId, pageTheme, sfwPageTheme] =
    form.watch([
      'sidebarBackground',
      'profileDecoration',
      'badge',
      'nameplateId',
      'pageTheme',
      'sfwPageTheme',
    ]);
  const background =
    hoveredBackground ??
    (findPickedOption(backgrounds, sidebarBackground)?.data as
      | SidebarBackgroundCosmetic['data']
      | undefined) ??
    null;

  return (
    <Stack gap={4} align="center" className="sm:sticky sm:top-0">
      <Text size="sm" fw={500}>
        Preview
      </Text>
      <ProfileSidebarPreview
        user={{
          ...user,
          cosmetics: previewSidebarCosmetics(user.cosmetics, {
            profileDecoration,
            badge,
            nameplateId,
          }),
        }}
        background={background}
        sidebarColor={previewSidebarColor({
          // The editor only opens on your own profile, so the viewer's membership is the owner's.
          isMember: !!currentUser?.isPaidMember,
          green: !!features.isGreen,
          pageTheme,
          sfwPageTheme,
        })}
        width={240}
      />
    </Stack>
  );
}

/**
 * civitai.com's own card and sidebar colours, members only. Off, civitai.com shows the colours
 * set for every site.
 */
function SfwColorFields() {
  const currentUser = useCurrentUser();
  const form = useFormContext<FormDataSchema>();
  const [cover, background, sfwPageTheme] = form.watch([
    'sfwCoverImage',
    'sfwBackgroundImage',
    'sfwPageTheme',
  ]);
  if (!currentUser?.isPaidMember) return null;
  const set = (next: ProfilePageTheme | null) =>
    form.setValue('sfwPageTheme', next && (next.dark || next.light || next.sidebar) ? next : null, {
      shouldDirty: true,
    });
  const images = {
    cover: cover as { hash?: string | null } | null,
    background: background as { hash?: string | null } | null,
  };

  return (
    <Stack gap="xs">
      <Switch
        label="Different colours on civitai.com"
        checked={sfwPageTheme != null}
        onChange={(e) =>
          set(e.currentTarget.checked ? pageThemeColors(form.getValues('pageTheme') ?? {}) : null)
        }
      />
      {sfwPageTheme != null && (
        <>
          <CardColorPicker
            value={sfwPageTheme}
            {...images}
            onChange={(next) => set({ ...next, sidebar: sfwPageTheme.sidebar })}
          />
          <SidebarColorPicker
            value={sfwPageTheme.sidebar?.color ?? null}
            {...images}
            onChange={(color) => {
              const { sidebar: _sidebar, ...rest } = sfwPageTheme;
              set(color ? { ...rest, sidebar: { color } } : rest);
            }}
          />
        </>
      )}
    </Stack>
  );
}
