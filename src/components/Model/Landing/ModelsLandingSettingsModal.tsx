import { Button, Divider, Group, Modal, Paper, Stack, Switch, Text } from '@mantine/core';
import { useSeededState } from '~/components/CreatorShop/useSeededState';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import {
  useCurrentUserSettingsState,
  useMutateUserSettings,
} from '~/components/UserSettings/hooks';
import {
  MODELS_LANDING_SECTION_LABELS,
  MODELS_LANDING_SECTIONS,
} from '~/shared/constants/models-landing.constants';
import type { ModelsLandingSection } from '~/shared/constants/models-landing.constants';

export default function ModelsLandingSettingsModal() {
  const dialog = useDialogContext();
  const { settings, isResolved } = useCurrentUserSettingsState();
  const mutate = useMutateUserSettings({ onSuccess: () => dialog.onClose() });
  // `undefined` while loading, so a still-loading `{}` is never saved over the user's choice.
  const [hidden, setHidden] = useSeededState(
    isResolved ? settings ?? null : undefined,
    (s): ModelsLandingSection[] => s?.modelsLanding?.hidden ?? []
  );

  const allShown = hidden.length === 0;
  const toggle = (section: ModelsLandingSection, show: boolean) =>
    setHidden((prev) =>
      show
        ? prev.filter((key) => key !== section)
        : MODELS_LANDING_SECTIONS.filter((key) => key === section || prev.includes(key))
    );

  return (
    <Modal {...dialog} title="Customize this page" size="sm">
      <Stack gap="lg">
        <Paper withBorder radius="md" p="md">
          <Stack gap="sm">
            <SectionSwitch
              label="All sections"
              description="The rows above All models."
              checked={allShown}
              onChange={(show) => setHidden(show ? [] : [...MODELS_LANDING_SECTIONS])}
              bold
            />
            <Divider />
            {MODELS_LANDING_SECTIONS.map((section) => (
              <SectionSwitch
                key={section}
                label={MODELS_LANDING_SECTION_LABELS[section]}
                checked={!hidden.includes(section)}
                onChange={(show) => toggle(section, show)}
              />
            ))}
          </Stack>
        </Paper>
        <Group justify="flex-end">
          <Button
            onClick={() => mutate.mutate({ modelsLanding: { hidden } })}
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
