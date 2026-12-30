import { Box, Checkbox, Group, SegmentedControl, Text } from '@mantine/core';
import {
  useEmailNotificationSettings,
  useToggleEmailSetting,
  useToggleNotificationSetting,
  useTogglePushSetting,
} from '~/components/Notifications/useNotificationSettings';
import {
  isEmailNotificationType,
  isPushableNotificationType,
} from '~/server/notifications/utils.notifications';

type ControlValue = 'off' | 'on' | 'push';

/**
 * The per-type control both settings surfaces render. Until push permission exists in this browser
 * (`pushAvailable`), it stays the familiar two-way checkbox; after that it becomes Off / On / Push.
 * Kept in one component so the two surfaces can't drift on the three-state transition logic.
 */
export function NotificationTypeControl({
  type,
  displayName,
  checked,
  pushOn,
  pushAvailable,
  disabled,
}: {
  type: string;
  displayName: string;
  /** In-app notifications enabled for this type. */
  checked: boolean;
  /** A UserPushSetting row exists for this type. */
  pushOn: boolean;
  /** Push permission granted + subscription live in this browser. */
  pushAvailable: boolean;
  disabled?: boolean;
}) {
  const emailable = isEmailNotificationType(type);
  const channels = (
    <ChannelControl
      type={type}
      displayName={displayName}
      checked={checked}
      pushOn={pushOn}
      pushAvailable={pushAvailable && isPushableNotificationType(type)}
      disabled={disabled}
    />
  );
  if (!emailable) return channels;

  return (
    <Group justify="space-between" wrap="nowrap" gap="xs">
      <Box style={{ flex: 1 }}>{channels}</Box>
      <EmailToggle type={type} disabled={disabled || !checked} />
    </Group>
  );
}

/**
 * The one email opt-out checkbox: it reads and writes the same opt-out row as the email's one-click
 * unsubscribe. Bell-off users are never fanned out to, so callers disable it while the type is Off.
 */
export function EmailToggle({
  type,
  disabled,
  label = 'Email',
  size = 'xs',
}: {
  type: string;
  disabled?: boolean;
  label?: string;
  size?: 'xs' | 'sm';
}) {
  const { emailTypes, isLoading } = useEmailNotificationSettings();
  const emailMutation = useToggleEmailSetting();
  return (
    <Checkbox
      size={size}
      label={label}
      checked={!disabled && emailTypes.includes(type)}
      disabled={disabled || isLoading}
      onChange={(e) => emailMutation.mutate({ type: [type], enabled: e.target.checked })}
    />
  );
}

function ChannelControl({
  type,
  displayName,
  checked,
  pushOn,
  pushAvailable,
  disabled,
}: {
  type: string;
  displayName: string;
  checked: boolean;
  pushOn: boolean;
  pushAvailable: boolean;
  disabled?: boolean;
}) {
  const toggleMutation = useToggleNotificationSetting();
  const pushMutation = useTogglePushSetting();

  if (!pushAvailable) {
    return (
      <Checkbox
        label={displayName}
        checked={checked}
        disabled={disabled}
        onChange={(e) => toggleMutation.mutate({ toggle: e.target.checked, type: [type] })}
      />
    );
  }

  const value: ControlValue = !checked ? 'off' : pushOn ? 'push' : 'on';
  const setValue = (next: string) => {
    if (next === value) return;
    if (next === 'off') {
      toggleMutation.mutate({ toggle: false, type: [type] });
      if (pushOn) pushMutation.mutate({ type: [type], enabled: false });
    } else if (next === 'on') {
      if (!checked) toggleMutation.mutate({ toggle: true, type: [type] });
      if (pushOn) pushMutation.mutate({ type: [type], enabled: false });
    } else {
      if (!checked) toggleMutation.mutate({ toggle: true, type: [type] });
      if (!pushOn) pushMutation.mutate({ type: [type], enabled: true });
    }
  };

  return (
    <Group justify="space-between" wrap="nowrap" gap="xs">
      <Text size="sm">{displayName}</Text>
      <SegmentedControl
        size="xs"
        value={value}
        onChange={setValue}
        disabled={disabled}
        data={[
          { label: 'Off', value: 'off' },
          { label: 'On', value: 'on' },
          { label: 'Push', value: 'push' },
        ]}
      />
    </Group>
  );
}
