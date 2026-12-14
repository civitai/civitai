import { useCurrentUser } from '~/hooks/useCurrentUser';
import { trpc } from '~/utils/trpc';

// The server's cache TTL (getMyReadyCount): sooner would read the same entry. The strip stays
// mounted across navigation, so it re-reads on this interval to pick up new ornaments and the
// UTC reset.
const READY_COUNT_STALE_MS = 5 * 60 * 1000;

/** On the Tree Farm event strip: how many of the viewer's ornaments can still hang today. */
export function TreeFarmReadyBadge() {
  const currentUser = useCurrentUser();
  const { data: ready = 0 } = trpc.treeFarm.getReadyCount.useQuery(undefined, {
    enabled: !!currentUser,
    staleTime: READY_COUNT_STALE_MS,
    refetchInterval: READY_COUNT_STALE_MS,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  if (!currentUser || ready <= 0) return null;

  return (
    <span
      className="shrink-0 rounded-full bg-green-7 px-2.5 py-0.5 text-xs font-bold text-white"
      data-testid="tree-farm-ready-count"
    >
      {ready} ready to hang
    </span>
  );
}
