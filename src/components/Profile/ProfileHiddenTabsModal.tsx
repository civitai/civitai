import { Button, Divider, Group, Modal, Paper, Stack, Switch, Text } from '@mantine/core';
import { useState } from 'react';
import { useDialogContext } from '~/components/Dialog/DialogProvider';
import { navigationWithKeepProfileLabels } from '~/components/HomeContentToggle/nav-rows';
import {
  useCurrentUserSettingsState,
  useMutateUserSettings,
} from '~/components/UserSettings/hooks';
import type {
  PrivacySettingsSchema,
  ProfileHideableTab,
} from '~/server/schema/user-profile.schema';
import { showErrorNotification } from '~/utils/notifications';
import { trpc } from '~/utils/trpc';

export type ProfileHiddenTabsModalProps = {
  userId: number;
  username: string;
  privacySettings: PrivacySettingsSchema | null | undefined;
  /** The hideable tabs this profile shows, in nav order. */
  tabs: { key: ProfileHideableTab; label: string }[];
};

export default function ProfileHiddenTabsModal({
  userId,
  username,
  privacySettings,
  tabs,
}: ProfileHiddenTabsModalProps) {
  const dialog = useDialogContext();
  const utils = trpc.useUtils();
  const storedHidden = privacySettings?.hiddenTabs ?? [];
  const [hidden, setHidden] = useState(() => new Set<ProfileHideableTab>(storedHidden));
  // Unresolved, `settings` would rebuild `navigation` from the defaults and overwrite a saved bar.
  const { settings, isResolved } = useCurrentUserSettingsState();
  const storedKeepLabels = settings?.navigation?.keepProfileLabels ?? false;
  const [keepLabels, setKeepLabels] = useState<boolean>();
  const settingsMutation = useMutateUserSettings();

  const mutation = trpc.userProfile.update.useMutation({
    onSuccess: () => utils.userProfile.get.invalidate({ username }),
    onError: (error) =>
      showErrorNotification({
        title: 'Could not save your profile tabs',
        error: new Error(error.message),
      }),
  });

  const toggle = (key: ProfileHideableTab, visible: boolean) =>
    setHidden((prev) => {
      const next = new Set(prev);
      if (visible) next.delete(key);
      else next.add(key);
      return next;
    });

  const handleSave = () => {
    const listed = new Set(tabs.map((tab) => tab.key));
    // A tab missing from the list today (say, achievements while the count is 0) keeps its choice.
    const hiddenTabs = [
      ...storedHidden.filter((key) => !listed.has(key)),
      ...tabs.filter((tab) => hidden.has(tab.key)).map((tab) => tab.key),
    ];
    const saves: Promise<unknown>[] = [
      mutation.mutateAsync({ userId, privacySettings: { ...privacySettings, hiddenTabs } }),
    ];
    if (isResolved && keepLabels !== undefined && keepLabels !== storedKeepLabels)
      saves.push(
        settingsMutation.mutateAsync({
          navigation: navigationWithKeepProfileLabels(settings, keepLabels),
        })
      );
    // Each mutation reports its own failure; the window stays open so nothing is lost.
    Promise.all(saves).then(dialog.onClose, () => undefined);
  };

  return (
    <Modal {...dialog} title="Profile tabs">
      <Stack gap="md">
        <Text size="sm" c="dimmed">
          Hidden tabs are taken out of your profile&apos;s navigation, for you as well as visitors.
          They are not private: anyone with the link can still open them. Overview and Shop always
          show.
        </Text>
        <Stack gap="xs">
          {tabs.map((tab) => (
            <Paper key={tab.key} withBorder radius="md" p="sm">
              <Group justify="space-between" wrap="nowrap" gap="sm">
                <Text size="sm" fw={600} className="capitalize">
                  {tab.label}
                </Text>
                <Switch
                  checked={!hidden.has(tab.key)}
                  onChange={(e) => toggle(tab.key, e.currentTarget.checked)}
                  aria-label={`Show ${tab.label}`}
                />
              </Group>
            </Paper>
          ))}
        </Stack>
        <Divider label="For you only" labelPosition="left" />
        <Paper withBorder radius="md" p="sm">
          <Group justify="space-between" wrap="nowrap" gap="sm">
            <Stack gap={0} style={{ minWidth: 0 }}>
              <Text size="sm" fw={600}>
                Keep profile tab labels
              </Text>
              <Text size="xs" c="dimmed">
                On every profile you visit, scroll the tabs on narrow screens instead of shrinking
                them to icons. Your visitors keep their own setting.
              </Text>
            </Stack>
            <Switch
              checked={keepLabels ?? storedKeepLabels}
              onChange={(e) => setKeepLabels(e.currentTarget.checked)}
              disabled={!isResolved}
              aria-label="Keep profile tab labels"
            />
          </Group>
        </Paper>
        <Group justify="flex-end">
          <Button variant="default" onClick={dialog.onClose}>
            Cancel
          </Button>
          <Button onClick={handleSave} loading={mutation.isPending || settingsMutation.isPending}>
            Save
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}
