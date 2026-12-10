import { Alert } from '@mantine/core';
import { IconEyeOff } from '@tabler/icons-react';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useSession } from '~/providers/SessionProvider';

export function impersonationRunNotice(username: string | null | undefined): string {
  return `Viewing as ${
    username ?? 'this user'
  } — read-only. The app cannot write, spend or post for them.`;
}

/** The app run page's notice while a moderator is viewing the site as another user. */
export function ImpersonationRunNotice() {
  const { data: session } = useSession();
  const currentUser = useCurrentUser();
  if (session?.impersonatedBy == null) return null;
  return (
    <Alert
      variant="light"
      color="orange"
      icon={<IconEyeOff size={16} />}
      radius={0}
      py="xs"
      data-testid="apps-run-impersonation-notice"
    >
      {impersonationRunNotice(currentUser?.username)}
    </Alert>
  );
}
