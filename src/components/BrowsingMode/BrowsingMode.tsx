import { Group, Text, Stack, Checkbox, Button, Anchor, Indicator } from '@mantine/core';
import { Popover, Tooltip } from '~/components/MantineOverlays';
import { NextLink as Link } from '~/components/NextLink/NextLink';
import type { IconProps } from '@tabler/icons-react';
import { IconAlertTriangle, IconEye, IconSword } from '@tabler/icons-react';
import { BrowsingLevelsGrouped } from '~/components/BrowsingLevel/BrowsingLevelsGrouped';
import { useBrowsingSettings, useShowGalleryCreators } from '~/providers/BrowserSettingsProvider';
// import { constants } from '~/server/common/constants';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import { LegacyActionIcon } from '~/components/LegacyActionIcon/LegacyActionIcon';
import { useIsRegionRestricted } from '~/hooks/useIsRegionRestricted';
import { openDialog } from '~/components/Dialog/openDialog';
import { getKnightsLink } from '~/shared/constants/knights.constants';
import { nsfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { Flags } from '~/shared/utils/flags';
import { EventPointPopsSetting } from '~/components/HatTurf/EventPointPopsSetting';

export function BrowsingModeIcon({ iconProps = {} }: BrowsingModeIconProps) {
  const { isRestricted } = useIsRegionRestricted();

  return (
    <BrowsingModePopover
      target={
        <Indicator className="flex items-center" color="red" disabled={!isRestricted}>
          <LegacyActionIcon variant="subtle" color="gray" aria-label="Browsing mode">
            <IconEye {...iconProps} />
          </LegacyActionIcon>
        </Indicator>
      }
    >
      <BrowsingModeMenu />
    </BrowsingModePopover>
  );
}

export function BrowsingModePopover({
  target,
  children,
}: {
  target: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <Popover zIndex={301 + 1} withArrow withinPortal>
      <Popover.Target>{target}</Popover.Target>
      <Popover.Dropdown p="md">{children}</Popover.Dropdown>
    </Popover>
  );
}
type BrowsingModeIconProps = {
  iconProps?: IconProps;
  closeMenu?: () => void;
};

export function BrowsingModeMenu({
  closeMenu,
  compact = false,
}: {
  closeMenu?: () => void;
  /** Type at the size of the rows around it, for the account menu on a phone. */
  compact?: boolean;
}) {
  const showNsfw = useBrowsingSettings((x) => x.showNsfw);
  const blurNsfw = useBrowsingSettings((x) => x.blurNsfw);
  const disableHidden = useBrowsingSettings((x) => x.disableHidden);
  const showEventCosmetics = useBrowsingSettings((x) => x.showEventCosmetics);
  const showGalleryCreators = useShowGalleryCreators();
  const setState = useBrowsingSettings((x) => x.setState);
  const userBrowsingLevel = useBrowsingSettings((x) => x.browsingLevel);
  const features = useFeatureFlags();
  const knightsLink = getKnightsLink(features);
  const { isRestricted } = useIsRegionRestricted();
  const hasMatureLevelSelected = Flags.intersects(userBrowsingLevel, nsfwBrowsingLevelsFlag);

  const toggleBlurNsfw = () => setState((state) => ({ blurNsfw: !state.blurNsfw }));
  const toggleDisableHidden = () => setState((state) => ({ disableHidden: !state.disableHidden }));
  const toggleEventCosmetics = () =>
    setState((state) => ({ showEventCosmetics: !state.showEventCosmetics }));

  return (
    <div id="browsing-mode">
      <Stack gap="md" className="sm:min-w-96">
        {showNsfw && features.canViewNsfw && (
          <Stack gap="lg">
            <Stack gap={4}>
              <Stack gap={0}>
                <Group align="flex-start">
                  <Text style={{ lineHeight: 1 }}>Browsing Level</Text>
                  {knightsLink.visible && (
                    <Tooltip label="Help us improve by playing!" withArrow>
                      <Button
                        onClick={closeMenu}
                        component={Link}
                        href={knightsLink.href}
                        size="compact-xs"
                        ml="auto"
                        variant="outline"
                        color="orange.5"
                      >
                        <Group gap={4}>
                          Join the Knights Order
                          <IconSword size={14} />
                        </Group>
                      </Button>
                    </Tooltip>
                  )}
                </Group>
                <Text c="dimmed">Select the levels of content you want to see</Text>
              </Stack>
              <BrowsingLevelsGrouped />
              {hasMatureLevelSelected && (
                <Group gap="sm" mt={4}>
                  <IconAlertTriangle size={16} />
                  <Text c="dimmed" size="xs">
                    With mature content enabled, some content may be hidden.{' '}
                    <Anchor href="/articles/13632">Learn more</Anchor>
                  </Text>
                </Group>
              )}
            </Stack>
          </Stack>
        )}

        {/*
          Outside the gate on purpose. `blurNsfw` is read straight from the store
          by `BlurText` and `RenderHtml`'s profanity filter, neither of which goes
          through the domain-forced level — so it still does something where the
          level picker does not, and this menu is its only reachable toggle once
          the account page and onboarding are gated.
        */}
        {showNsfw && (
          <Checkbox
            checked={blurNsfw}
            onChange={toggleBlurNsfw}
            label="Blur mature content (R+)"
            size={compact ? 'sm' : 'md'}
          />
        )}

        {showNsfw && !features.canViewNsfw && (
          <Text c="red" size="xs" inline>
            {isRestricted
              ? 'Your content levels are limited by restrictions in your region'
              : 'Mature content levels are not available on this site'}
          </Text>
        )}

        <Group justify="space-between">
          <Checkbox
            checked={!disableHidden}
            onChange={toggleDisableHidden}
            label={
              <Text size={compact ? 'sm' : undefined}>
                Apply{' '}
                <Anchor
                  onClick={(e: React.MouseEvent) => {
                    e.preventDefault();
                    e.stopPropagation();
                    openDialog(() => import('~/components/Tags/HiddenTagsModal'), undefined, {
                      target: '#browsing-mode',
                    });
                  }}
                  span
                >
                  my filters
                </Anchor>
              </Text>
            }
            size={compact ? 'sm' : 'md'}
          />
        </Group>

        <Checkbox
          checked={showGalleryCreators}
          onChange={(event) => setState({ showGalleryCreators: event.currentTarget.checked })}
          label="Show creators"
          description="Creator names and avatars on image feed and search cards"
          size={compact ? 'sm' : 'md'}
        />
        <Checkbox
          checked={showEventCosmetics}
          onChange={toggleEventCosmetics}
          label="Show event cosmetics"
          description="Event hats on content and avatars, and Hat Turf"
          size={compact ? 'sm' : 'md'}
          data-testid="browsing-show-event-cosmetics"
        />
        <EventPointPopsSetting size={compact ? 'sm' : 'md'} />
      </Stack>
    </div>
  );
}
