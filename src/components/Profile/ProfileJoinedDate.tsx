import { useIsClient } from '~/providers/IsClientProvider';
import { formatDate } from '~/utils/date-helpers';

/**
 * The day an account was created, as the profile sidebar prints it after "Joined".
 *
 * `hydrationSafe` (`profileJoinedDateHydrationSafe`): the server render and the hydrating render
 * both print the UTC day, so they agree wherever the viewer is; the viewer's own day replaces it
 * once mounted. Without it both print the local day: the server's is UTC, so for a viewer whose day
 * differs (an account created at 03:00 UTC reads as the day before in the Americas) the text does
 * not match, React throws away the whole server render and renders the page again on the client.
 */
export function ProfileJoinedDate({
  createdAt,
  hydrationSafe,
}: {
  createdAt: Date;
  hydrationSafe?: boolean;
}) {
  const isClient = useIsClient();
  return <>{formatDate(createdAt, undefined, !!hydrationSafe && !isClient)}</>;
}
