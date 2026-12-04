import { canPlayEvent, canWearEventDecorations } from '~/shared/constants/event-access.constants';
import { getReleasedEventDecoration } from '~/shared/constants/event-decoration.constants';
import type { CosmeticEntity } from '~/shared/utils/prisma/enums';
import { trpc } from '~/utils/trpc';

/**
 * The event decoration this viewer may put on this kind of content now, if any. The dates come from
 * the shared definitions; whether this viewer is in (flag, preview, launch) is the server's call, so
 * nothing here re-derives it. Asks nothing before a decoration is released.
 *
 * `use` is what the caller needs it for: 'wear' (the default) outlasts the event, since owned hats
 * stay on content and can be moved; 'play' (Hat Turf, which scores and takes stickers) ends at close.
 */
export function usePlayableEventDecoration(
  entityType: CosmeticEntity,
  enabled = true,
  use: 'wear' | 'play' = 'wear'
) {
  const definition = getReleasedEventDecoration(entityType);
  const { data: access } = trpc.event.getAccess.useQuery(
    { event: definition?.event ?? '' },
    { enabled: enabled && !!definition, staleTime: 5 * 60 * 1000 }
  );
  const allowed = use === 'play' ? canPlayEvent : canWearEventDecorations;
  return enabled && definition && access && allowed(access) ? definition : undefined;
}
