import { useMemo } from 'react';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { useAppContext } from '~/providers/AppProvider';
import {
  isRegionPendingRestriction,
  isViewerRegionRestricted,
} from '~/server/utils/region-blocking';

export function useIsRegionRestricted() {
  const isModerator = useCurrentUser()?.isModerator;
  const { region } = useAppContext();

  return useMemo(
    () => ({
      isRestricted: isViewerRegionRestricted(region, { isModerator }),
      // Moderators are exempt from the pending-restriction notice too.
      isPendingRestriction: !!region && !isModerator && isRegionPendingRestriction(region),
    }),
    [isModerator, region]
  );
}
