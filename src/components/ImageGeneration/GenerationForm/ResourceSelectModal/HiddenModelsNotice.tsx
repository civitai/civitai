import { Anchor, Group, Text } from '@mantine/core';
import { BrowsingModeMenu, BrowsingModePopover } from '~/components/BrowsingMode/BrowsingMode';
import { useIsRegionRestricted } from '~/hooks/useIsRegionRestricted';
import { useBrowsingSettings } from '~/providers/BrowserSettingsProvider';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';

/**
 * Says how many picker results the viewer's settings hid. The browsing-level count and its
 * "Change" control only appear for an account that can raise its own level; for any other
 * account the level-hidden models stay uncounted, so the notice never hints at content they
 * can't enable.
 */
export function HiddenModelsNotice({
  hiddenByBrowsingLevel,
  hiddenByPreferences,
}: {
  hiddenByBrowsingLevel: number;
  hiddenByPreferences: number;
}) {
  const showNsfw = useBrowsingSettings((x) => x.showNsfw);
  const { canViewNsfw } = useFeatureFlags();
  const { isRestricted } = useIsRegionRestricted();
  const canChangeLevel = showNsfw && canViewNsfw && !isRestricted;
  const levelCount = canChangeLevel ? hiddenByBrowsingLevel : 0;

  if (levelCount === 0 && hiddenByPreferences === 0) return null;

  return (
    <Group gap="xs" justify="center">
      {levelCount > 0 && (
        <Text c="dimmed">
          {levelCount} {levelCount === 1 ? 'model' : 'models'} hidden by your browsing level.{' '}
          <BrowsingModePopover
            target={
              <Anchor component="button" type="button">
                Change
              </Anchor>
            }
          >
            <BrowsingModeMenu />
          </BrowsingModePopover>
        </Text>
      )}
      {hiddenByPreferences > 0 && (
        <Text c="dimmed">
          {hiddenByPreferences} {hiddenByPreferences === 1 ? 'model' : 'models'} hidden by your
          other settings.
        </Text>
      )}
    </Group>
  );
}
