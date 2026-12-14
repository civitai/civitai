import { Button, Divider, Group, Modal, Paper, Stack, Switch, Text } from '@mantine/core';
import { useSeededState } from '~/components/CreatorShop/useSeededState';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import type { LandingSettingKey } from '~/components/Landing/useHiddenPageSections';
import {
  useCurrentUserSettingsState,
  useMutateUserSettings,
} from '~/components/UserSettings/hooks';
import type { SetUserSettingsInput } from '~/server/schema/user.schema';

/** A landing page's "Customize this page" modal: each section on or off, or all of them. */
export function LandingSectionsSettingsModal<S extends string>({
  settingKey,
  sections,
  labels,
  allDescription,
}: {
  settingKey: LandingSettingKey;
  /** In page order, which is the order they are saved in. */
  sections: readonly S[];
  labels: Record<S, string>;
  allDescription: string;
}) {
  const dialog = useDialogContext();
  const { settings, isResolved } = useCurrentUserSettingsState();
  const mutate = useMutateUserSettings({ onSuccess: () => dialog.onClose() });
  // `undefined` while loading, so a still-loading `{}` is never saved over the user's choice.
  const [hidden, setHidden] = useSeededState(
    isResolved ? settings ?? null : undefined,
    (s): S[] => (s?.[settingKey]?.hidden ?? []) as S[]
  );

  const allShown = hidden.length === 0;
  const toggle = (section: S, show: boolean) =>
    setHidden((prev) =>
      show
        ? prev.filter((key) => key !== section)
        : sections.filter((key) => key === section || prev.includes(key))
    );

  return (
    <Modal {...dialog} title="Customize this page" size="sm">
      <Stack gap="lg">
        <Paper withBorder radius="md" p="md">
          <Stack gap="sm">
            <SectionSwitch
              label="All sections"
              description={allDescription}
              checked={allShown}
              onChange={(show) => setHidden(show ? [] : [...sections])}
              bold
            />
            <Divider />
            {sections.map((section) => (
              <SectionSwitch
                key={section}
                label={labels[section]}
                checked={!hidden.includes(section)}
                onChange={(show) => toggle(section, show)}
              />
            ))}
          </Stack>
        </Paper>
        <Group justify="flex-end">
          <Button
            onClick={() =>
              mutate.mutate({ [settingKey]: { hidden } } as Pick<
                SetUserSettingsInput,
                LandingSettingKey
              >)
            }
            loading={mutate.isPending}
            disabled={!isResolved}
          >
            Save
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

function SectionSwitch({
  label,
  description,
  checked,
  onChange,
  bold,
}: {
  label: string;
  description?: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
  bold?: boolean;
}) {
  return (
    <Group justify="space-between" wrap="nowrap" gap="sm">
      <Stack gap={0} style={{ minWidth: 0 }}>
        <Text size="sm" fw={bold ? 600 : undefined}>
          {label}
        </Text>
        {description && (
          <Text size="xs" c="dimmed">
            {description}
          </Text>
        )}
      </Stack>
      <Switch
        checked={checked}
        onChange={(e) => onChange(e.currentTarget.checked)}
        aria-label={label}
      />
    </Group>
  );
}
