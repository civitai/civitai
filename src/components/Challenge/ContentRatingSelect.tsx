import type { InputWrapperProps } from '@mantine/core';
import { Badge, Card, Checkbox, Group, Input, Stack, Text } from '@mantine/core';
import { Tooltip } from '~/components/MantineOverlays';
import { NsfwLevel } from '~/server/common/enums';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';
import {
  browsingLevelLabels,
  browsingLevelDescriptions,
  flagifyBrowsingLevel,
  parseBitwiseBrowsingLevel,
} from '~/shared/constants/browsingLevel.constants';

type Props = Omit<InputWrapperProps, 'children' | 'onChange'> & {
  value?: number;
  onChange?: (value: number) => void;
  disabled?: boolean;
  sfwOnly?: boolean;
};

// Levels that can be selected (excluding Blocked)
const selectableLevels = [
  NsfwLevel.PG,
  NsfwLevel.PG13,
  NsfwLevel.R,
  NsfwLevel.X,
  NsfwLevel.XXX,
] as const;

// The SFW domain rejects any non-SFW challenge server-side, so only these are offered there.
const sfwOnlyLevels = [NsfwLevel.PG, NsfwLevel.PG13] as const;

// Color mapping for each level
const levelColors: Record<number, string> = {
  [NsfwLevel.PG]: 'green',
  [NsfwLevel.PG13]: 'yellow',
  [NsfwLevel.R]: 'orange',
  [NsfwLevel.X]: 'red',
  [NsfwLevel.XXX]: 'grape',
};

// Preset options for quick selection
const presets = [
  { label: 'SFW Only', value: flagifyBrowsingLevel([NsfwLevel.PG, NsfwLevel.PG13]) },
  {
    label: 'Include Mature',
    value: flagifyBrowsingLevel([NsfwLevel.PG, NsfwLevel.PG13, NsfwLevel.R]),
  },
  { label: 'All Content', value: flagifyBrowsingLevel([...selectableLevels]) },
];

/**
 * Content rating selector for challenges.
 * Allows selecting which NSFW levels are allowed for entries.
 * Compatible with withController HOC for form integration.
 */
export function ContentRatingSelect({
  value = 1,
  onChange,
  disabled,
  sfwOnly,
  ...inputWrapperProps
}: Props) {
  const { isGreen } = useFeatureFlags();
  const selectedLevels = parseBitwiseBrowsingLevel(value);

  // SFW-only when the caller forces it (green Buzz selected) or on the SFW (green) domain — the
  // server rejects anything higher in both cases.
  const restrictToSfw = sfwOnly ?? isGreen;
  const availableLevels: readonly (typeof selectableLevels)[number][] = restrictToSfw
    ? sfwOnlyLevels
    : selectableLevels;
  const availablePresets = restrictToSfw ? presets.slice(0, 1) : presets;

  const handleLevelToggle = (level: (typeof selectableLevels)[number], checked: boolean) => {
    // Only offered levels survive an edit: a mask saved before the level cap can carry Blocked.
    let newLevels = selectedLevels.filter((l) =>
      (selectableLevels as readonly number[]).includes(l)
    );

    if (checked) {
      if (!newLevels.includes(level)) {
        newLevels.push(level);
      }
    } else {
      newLevels = newLevels.filter((l) => l !== level);
    }

    // Ensure at least one level remains selected
    if (newLevels.length === 0) return;

    onChange?.(flagifyBrowsingLevel(newLevels));
  };

  const handlePreset = (presetValue: number) => {
    onChange?.(presetValue);
  };

  return (
    <Input.Wrapper
      label="Allowed Content Ratings"
      description="Select which content ratings are allowed for challenge entries"
      {...inputWrapperProps}
    >
      <Stack gap="xs" mt={5}>
        {/* Quick presets */}
        <Group gap="xs">
          {availablePresets.map((preset) => (
            <Badge
              key={preset.label}
              variant={value === preset.value ? 'filled' : 'light'}
              color={value === preset.value ? 'blue' : 'gray'}
              style={{ cursor: disabled ? 'default' : 'pointer', opacity: disabled ? 0.6 : 1 }}
              onClick={disabled ? undefined : () => handlePreset(preset.value)}
            >
              {preset.label}
            </Badge>
          ))}
        </Group>

        {/* Individual level selection */}
        <Card withBorder p="sm">
          <Stack gap="xs">
            {availableLevels.map((level) => {
              const isChecked = selectedLevels.includes(level);
              const label = browsingLevelLabels[level];
              const description = browsingLevelDescriptions[level];
              const color = levelColors[level];

              return (
                <Group key={level} justify="space-between" wrap="nowrap">
                  <Group gap="sm" wrap="nowrap">
                    <Checkbox
                      checked={isChecked}
                      onChange={(e) => handleLevelToggle(level, e.currentTarget.checked)}
                      disabled={disabled}
                    />
                    <Badge color={color} variant="light" size="sm" w={55}>
                      {label}
                    </Badge>
                    <Tooltip label={description} multiline w={300}>
                      <Text size="sm" c="dimmed" style={{ cursor: 'help' }} lineClamp={1}>
                        {description}
                      </Text>
                    </Tooltip>
                  </Group>
                </Group>
              );
            })}
          </Stack>
        </Card>

        {/* Summary */}
        <Group gap="xs">
          <Text size="xs" c="dimmed">
            Allowed:
          </Text>
          {availableLevels
            .filter((level) => selectedLevels.includes(level))
            .map((level) => (
              <Badge key={level} size="xs" color={levelColors[level]} variant="filled">
                {browsingLevelLabels[level]}
              </Badge>
            ))}
        </Group>
      </Stack>
    </Input.Wrapper>
  );
}
