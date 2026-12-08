import { keepPreviousData } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { useHiddenPreferencesContext } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
import { Flags } from '~/shared/utils/flags';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { canPlayEvent, canReadEvent } from '~/shared/constants/event-access.constants';
import {
  TREE_FARM_SHIPPED_NUMBERS_MAX,
  TREE_ORNAMENT_SCALE,
} from '~/shared/constants/treefarm2026.constants';
import { imageWithStickersUrl } from '~/components/Placement/queue-routes';
import { skyBlendAt } from '~/shared/utils/north-pole-time';
import { useQueryImages } from '~/components/Image/image.utils';
import { ImageSort } from '~/server/common/enums';
import { showErrorNotification } from '~/utils/notifications';
import { refreshHeldCosmetics } from '~/components/Cosmetics/cosmetics.util';
import { trpc } from '~/utils/trpc';
import type {
  SkyBlend,
  TreeFarmBoard,
  TreeFarmMine,
  TreeFarmStarter,
  TreeFarmGoal,
  TreeFarmLeaderboard,
  TreeFarmLine,
  TreeFarmMyMilestone,
  TreeFarmMyRanks,
} from './tree-farm.types';
import { TREE_FARM_EVENT } from './tree-farm.types';
import { usePushedShippedTrees, useTreeFarmLineIsLive } from './tree-farm-live';

/** Read/play access for the viewer; both false until the query resolves. */
export function useTreeFarmAccess({ enabled = true } = {}) {
  const { data: access, isLoading } = trpc.event.getAccess.useQuery(
    { event: TREE_FARM_EVENT },
    { enabled, staleTime: 5 * 60 * 1000 }
  );
  return {
    isLoading: enabled && isLoading,
    canRead: !!access && canReadEvent(access),
    canPlay: !!access && canPlayEvent(access),
  };
}

const EMPTY_LINE: TreeFarmLine = {
  capacity: 20,
  liveTopic: null,
  treesShipped: 0,
  trees: [],
  ornamentScale: TREE_ORNAMENT_SCALE,
};
export function useTreeFarmLine() {
  const browsingLevel = useBrowsingLevelDebounced();
  const currentUser = useCurrentUser();
  // Live, the poll is only a backstop: pushes are fire-and-forget, and pulling a tree for
  // moderation sends none. Signed out, the answer is edge-cached, so a faster poll buys nothing.
  const live = useTreeFarmLineIsLive();
  const query = trpc.treeFarm.getLine.useQuery(
    { browsingLevel },
    { refetchInterval: live ? 60_000 : currentUser ? 15_000 : 30_000 }
  );
  return {
    data: query.data ?? EMPTY_LINE,
    isLoading: query.isLoading,
  };
}
const EMPTY_GOAL: TreeFarmGoal = {
  treesShipped: 0,
  claimsCloseAt: new Date(0),
  milestones: [],
  lockedMilestones: [],
};
export function useTreeFarmGoal() {
  // Live, a line push re-reads it: one is sent on each ship and when the job opens a rung.
  const live = useTreeFarmLineIsLive();
  const query = trpc.treeFarm.getGoal.useQuery(undefined, {
    refetchInterval: live ? false : 60_000,
  });
  const { data: line } = useTreeFarmLine();
  const goal = query.data ?? EMPTY_GOAL;
  // The goal's count is rebuilt by a job every 2 minutes; the line's is pushed on every ship.
  const treesShipped = Math.max(goal.treesShipped, line.treesShipped);
  return {
    data: treesShipped === goal.treesShipped ? goal : { ...goal, treesShipped },
    isLoading: query.isLoading,
  };
}
export function useTreeFarmMyMilestones() {
  const currentUser = useCurrentUser();
  const query = trpc.treeFarm.getMyMilestones.useQuery(undefined, { enabled: !!currentUser });
  return { data: (query.data ?? []) as TreeFarmMyMilestone[], isLoading: query.isLoading };
}
const NO_RANK = { rank: null, count: 0 };
const EMPTY_RANKS: TreeFarmMyRanks = { ornaments: NO_RANK, trees: NO_RANK };
export function useTreeFarmMyRanks() {
  const currentUser = useCurrentUser();
  const query = trpc.treeFarm.getMyRanks.useQuery(undefined, { enabled: !!currentUser });
  return { data: query.data ?? EMPTY_RANKS, isLoading: query.isLoading };
}

const EMPTY_MINE: TreeFarmMine = {
  starterCosmeticId: null,
  ornaments: [],
  readyToday: 0,
  nextResetAt: new Date(0),
};
export function useTreeFarmMine(enabled = true) {
  const currentUser = useCurrentUser();
  const query = trpc.treeFarm.getMine.useQuery(undefined, { enabled: enabled && !!currentUser });
  return { data: query.data ?? EMPTY_MINE, isLoading: query.isLoading };
}
const NO_STARTERS: TreeFarmStarter[] = [];
export function useTreeFarmStarters() {
  const query = trpc.treeFarm.getStarters.useQuery();
  return { data: query.data ?? NO_STARTERS, isLoading: query.isLoading };
}
const EMPTY_BOARD: TreeFarmLeaderboard = { rows: [], updatedAt: null };
export function useTreeFarmLeaderboard(board: TreeFarmBoard, limit = 10) {
  const query = trpc.treeFarm.getLeaderboard.useQuery({ board, limit });
  return {
    data: (query.data as TreeFarmLeaderboard | undefined) ?? EMPTY_BOARD,
    isLoading: query.isLoading,
  };
}

/** Ticks once a second so countdowns move; null until mounted, so server and client agree. */
export function useNow(active: boolean) {
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    if (!active) return;
    setNow(new Date());
    const id = setInterval(() => setNow(new Date()), 1000);
    return () => clearInterval(id);
  }, [active]);
  return now;
}

const SHIPPED_PAGE = 24;
/** The finished trees, newest first: the "Fresh Trees" collection read through the ordinary image feed. */
export function useTreeFarmShipped() {
  const { data: shipped } = trpc.treeFarm.getShipped.useQuery();
  const collectionId = shipped?.collectionId ?? undefined;
  const { images, isLoading, fetchNextPage, hasNextPage, isFetchingNextPage } = useQueryImages(
    { collectionId, limit: SHIPPED_PAGE, sort: ImageSort.Newest },
    { enabled: !!collectionId }
  );
  const imageIds = images.slice(0, TREE_FARM_SHIPPED_NUMBERS_MAX).map((image) => image.id);
  const { data: numbers } = trpc.treeFarm.getShippedNumbers.useQuery(
    { imageIds },
    { enabled: imageIds.length > 0, placeholderData: keepPreviousData }
  );
  // Shipped since the feed was read: the live push added them from the line. Filtered again here,
  // since the viewer can lower their level or hide an image before the feed's re-read drops them.
  const pushed = usePushedShippedTrees();
  const browsingLevel = useBrowsingLevelDebounced();
  const { hiddenImages } = useHiddenPreferencesContext();
  const read = new Set(images.map((image) => image.id));
  return {
    data: [
      ...pushed
        .filter(
          (tree) =>
            !read.has(tree.id) &&
            !hiddenImages.get(tree.id) &&
            Flags.intersects(tree.nsfwLevel, browsingLevel)
        )
        .map(({ id, url, number }) => ({ id, url, number })),
      ...images.map((image) => ({
        id: image.id,
        url: image.url,
        number: numbers?.[image.id] ?? null,
      })),
    ].map((tree) => ({
      ...tree,
      // Ornaments are the point of a shipped tree: open it with stickers showing.
      href: imageWithStickersUrl(tree.id),
    })),
    isLoading,
    fetchNextPage,
    hasNextPage: !!hasNextPage,
    isFetchingNextPage,
  };
}

export function useClaimStarter() {
  const utils = trpc.useUtils();
  const mutation = trpc.treeFarm.claimStarter.useMutation({
    // The hang draft draws the ornament's art from user.getCosmetics.
    onSuccess: () => refreshHeldCosmetics(utils),
    onError: (error) =>
      showErrorNotification({
        title: 'Unable to keep that ornament',
        error: new Error(error.message),
      }),
  });
  return {
    claim: (cosmeticId: number) => mutation.mutate({ cosmeticId }),
    pending: mutation.isPending,
  };
}

const NEUTRAL_SKY: SkyBlend = { from: 'night', to: 'night', blend: 0 };

/** The North Pole sky. Neutral until mounted so the server and first client render agree, then re-read every minute. */
export function useSkyBlend(): SkyBlend {
  const [sky, setSky] = useState<SkyBlend>(NEUTRAL_SKY);
  useEffect(() => {
    const read = () => setSky(skyBlendAt(new Date()));
    read();
    const id = setInterval(read, 60_000);
    return () => clearInterval(id);
  }, []);
  return sky;
}

export function useNameplateSampleName() {
  return useCurrentUser()?.username || 'Your name';
}
