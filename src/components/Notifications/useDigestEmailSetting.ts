import {
  useEmailNotificationSettings,
  useToggleEmailSetting,
} from '~/components/Notifications/useNotificationSettings';
import { MISSED_DIGEST_EMAIL_TYPE } from '~/server/notifications/missed-digest.constants';

/**
 * State and setter for the weekly missed-notification digest email. The state is the server's
 * `isMissedDigestOn` for this user (the rule the digest job sends by: older accounts are off until
 * they opt in, newer ones on until they opt out); the setter writes through the same service as the
 * email's one-click unsubscribe.
 */
export function useDigestEmailSetting() {
  const { emailTypes, isLoading } = useEmailNotificationSettings();
  const emailMutation = useToggleEmailSetting();
  return {
    enabled: emailTypes.includes(MISSED_DIGEST_EMAIL_TYPE),
    isLoading,
    setEnabled: (enabled: boolean) =>
      emailMutation.mutate({ type: [MISSED_DIGEST_EMAIL_TYPE], enabled }),
  };
}
