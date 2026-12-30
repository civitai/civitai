import { useCurrentUserSettings } from '~/components/UserSettings/hooks';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useFeatureFlags } from '~/providers/FeatureFlagsProvider';

/** Whether CivBot is offered to this viewer, and as which persona: for the button that shows it and the menu item that opens it. */
export function useAssistantAvailable() {
  const currentUser = useCurrentUser();
  const features = useFeatureFlags();
  const { assistantPersonality } = useCurrentUserSettings();

  if (!currentUser || !features.assistant) return null;

  return { personality: assistantPersonality ?? 'civbot' };
}
