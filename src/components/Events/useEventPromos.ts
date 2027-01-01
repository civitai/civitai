import { useMemo } from 'react';
import { eventPromosFrom } from '~/components/Events/event-promos';
import { useShellSeedsPending } from '~/components/Shell/shell-bootstrap-context';
import { NAV_BANNERS_STALE_TIME } from '~/providers/AppProvider';
import type { EventPromo } from '~/shared/constants/nav-banner.constants';
import { trpc } from '~/utils/trpc';

/**
 * `event.getNavBanners` as its readers ask for it. Seeded by the settings bootstrap on every page
 * (on a shell boot, by its page data), so reading it costs no request.
 */
export function useNavBanners() {
  return trpc.event.getNavBanners.useQuery(undefined, {
    staleTime: NAV_BANNERS_STALE_TIME,
    enabled: !useShellSeedsPending(),
  });
}

export function useEventPromos(): EventPromo[] {
  const { data } = useNavBanners();
  return useMemo(() => eventPromosFrom(data), [data]);
}
