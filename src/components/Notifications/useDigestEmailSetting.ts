import {
  useEmailNotificationSettings,
  useToggleEmailSetting,
} from '~/components/Notifications/useNotificationSettings';
import { MISSED_DIGEST_EMAIL_TYPE } from '~/server/notifications/missed-digest.constants';

/**
 * State and setter for the weekly missed-notification digest email. The state is the server's
 * `isMissedDigestOn` for this user (the rule the digest job sends by: older accounts are off until
 * they opt in, newer ones on until they opt out). The setter calls `notification.updateEmailSettings`,
 * whose digest write is `setMissedDigestEmail`, the same function the email's one-click unsubscribe
 * uses to turn it off.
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
