import { keepPreviousData, useQueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useState } from 'react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { useHiddenPreferencesContext } from '~/components/HiddenPreferences/HiddenPreferencesProvider';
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
import type { RouterOutput } from '~/types/router';
import type {
  SkyBlend,
  TreeFarmAutoHang,
  TreeFarmBoard,
  TreeFarmMine,
  TreeFarmStarter,
  TreeFarmGoal,
  TreeFarmLeaderboard,
  TreeFarmLine,
  TreeFarmMyMilestone,
  TreeFarmMyRanks,
} from './tree-farm.types';
import { TREE_FARM_ACCESS_INPUT } from './tree-farm.types';
import { isLineTreeOwner } from './tree-farm.utils';
import {
  goalPollMs,
  linePollMs,
  milestonePollMs,
  pushedShippedToShow,
  refreshShippedList,
  usePushedShippedTrees,
  useRefetchOnScreen,
  useRereadShippedOnCountRise,
  useTreeFarmLineIsLive,
  useTreeFarmOnScreen,
} from './tree-farm-live';

/** Read/play access for the viewer; both false until the query resolves. */
export function useTreeFarmAccess({ enabled = true } = {}) {
  const { data: access, isLoading } = trpc.event.getAccess.useQuery(TREE_FARM_ACCESS_INPUT, {
    enabled,
    staleTime: 5 * 60 * 1000,
  });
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
type LineData = RouterOutput['treeFarm']['getLine'];

function useLineQuery<T>(select: (line: LineData) => T, empty: T) {
  const browsingLevel = useBrowsingLevelDebounced();
  const signedIn = !!useCurrentUser();
  const live = useTreeFarmLineIsLive();
  const onScreen = useTreeFarmOnScreen();
  const query = trpc.treeFarm.getLine.useQuery(
    { browsingLevel },
    { refetchInterval: linePollMs({ onScreen, live, signedIn }), select }
  );
  useRefetchOnScreen(useCallback(() => query.refetch({ cancelRefetch: false }), [query]));
  return { data: query.data ?? empty, isLoading: query.isLoading };
}

const wholeLine = (line: LineData): LineData | TreeFarmLine => line;

/** The whole line: re-renders on every hang pushed to it. */
export function useTreeFarmLine() {
  return useLineQuery(wholeLine, EMPTY_LINE);
}

/**
 * One value read off the line, re-rendering only when that value changes, not on every hang pushed
 * to it. Pass a module-level `select`, and the value to use before the line loads.
 */
export function useTreeFarmLineValue<T>(select: (line: LineData) => T, empty: T) {
  return useLineQuery(select, empty).data;
}

export const selectLineShipped = (line: LineData) => line.treesShipped;
export const selectLineTopic = (line: LineData) => line.liveTopic;
const EMPTY_GOAL: TreeFarmGoal = {
  treesShipped: 0,
  claimsCloseAt: new Date(0),
  milestones: [],
  lockedMilestones: [],
};
export function useTreeFarmGoal() {
  const signedIn = !!useCurrentUser();
  const live = useTreeFarmLineIsLive();
  const onScreen = useTreeFarmOnScreen();
  const query = trpc.treeFarm.getGoal.useQuery(live ? { live } : undefined, {
    refetchInterval: goalPollMs({ onScreen, live, signedIn }),
    placeholderData: keepPreviousData,
  });
  useRefetchOnScreen(useCallback(() => query.refetch({ cancelRefetch: false }), [query]));
  const lineShipped = useTreeFarmLineValue(selectLineShipped, 0);
  const goal = query.data ?? EMPTY_GOAL;
  // The line's count can be fresher than the boards job's.
  const treesShipped = Math.max(goal.treesShipped, lineShipped);
  return {
    data: treesShipped === goal.treesShipped ? goal : { ...goal, treesShipped },
    isLoading: query.isLoading,
  };
}
/**
 * Trees shipped per UTC hour since the start. Line pushes bump the current hour between polls; the
 * minute poll settles a bump the read already held, or one an older edge copy dropped.
 */
export function useTreeFarmTreesPerHour() {
  const onScreen = useTreeFarmOnScreen();
  const query = trpc.treeFarm.getTreesPerHour.useQuery(undefined, {
    refetchInterval: onScreen ? 60_000 : false,
    placeholderData: keepPreviousData,
  });
  useRefetchOnScreen(useCallback(() => query.refetch({ cancelRefetch: false }), [query]));
  return query.data;
}
export function useTreeFarmMyMilestones() {
  const currentUser = useCurrentUser();
  const onScreen = useTreeFarmOnScreen();
  const query = trpc.treeFarm.getMyMilestones.useQuery(undefined, {
    enabled: !!currentUser,
    refetchInterval: milestonePollMs({ onScreen }),
    // Claiming happens on the claim page; coming back must show the rung as claimed.
    refetchOnMount: 'always',
  });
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
  autoHang: null,
  starterCosmeticId: null,
  ornaments: [],
  readyToday: 0,
  nextReadyAt: null,
};
export function useTreeFarmMine(enabled = true) {
  const currentUser = useCurrentUser();
  const query = trpc.treeFarm.getMine.useQuery(undefined, { enabled: enabled && !!currentUser });
  // Queries never go stale here, so re-read when the soonest recharging ornament is ready.
  const nextReadyAt = query.data?.nextReadyAt?.getTime();
  const { refetch } = query;
  useEffect(() => {
    if (!nextReadyAt) return;
    const timer = setTimeout(() => void refetch(), Math.max(0, nextReadyAt - Date.now()) + 1000);
    return () => clearTimeout(timer);
  }, [nextReadyAt, refetch]);
  return { data: query.data ?? EMPTY_MINE, isLoading: query.isLoading };
}
export function useTreeFarmAutoHangToggles() {
  const utils = trpc.useUtils();
  const patch = (fn: (a: TreeFarmAutoHang) => TreeFarmAutoHang) => {
    void utils.treeFarm.getMine.cancel();
    const before = utils.treeFarm.getMine.getData();
    utils.treeFarm.getMine.setData(undefined, (old) =>
      old?.autoHang ? { ...old, autoHang: fn(old.autoHang) } : old
    );
    return { before };
  };
  const settle = {
    onError: (error: { message: string }, _: unknown, ctx?: { before: unknown }) => {
      if (ctx) utils.treeFarm.getMine.setData(undefined, ctx.before as never);
      showErrorNotification({
        title: 'Civchan could not do that',
        error: new Error(error.message),
      });
    },
    onSettled: () => utils.treeFarm.getMine.invalidate(),
  };
  const master = trpc.treeFarm.setAutoHang.useMutation({
    onMutate: ({ on }) => patch((a) => ({ ...a, on })),
    ...settle,
  });
  const ornament = trpc.treeFarm.setOrnamentAutoHang.useMutation({
    onMutate: ({ cosmeticId, on }) =>
      patch((a) => ({
        ...a,
        optedOut: on
          ? a.optedOut.filter((id) => id !== cosmeticId)
          : [...new Set([...a.optedOut, cosmeticId])],
      })),
    ...settle,
  });
  return {
    setOn: (on: boolean, onSuccess?: () => void) => master.mutate({ on }, { onSuccess }),
    setOrnament: (cosmeticId: number, on: boolean) => ornament.mutate({ cosmeticId, on }),
    pending: master.isPending,
    ornamentPending: ornament.isPending,
  };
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
  // No push reached the list while every surface was off screen.
  const queryClient = useQueryClient();
  const reread = useCallback(() => refreshShippedList(queryClient), [queryClient]);
  useRefetchOnScreen(reread);
  useRereadShippedOnCountRise(useTreeFarmLineValue<number | null>(selectLineShipped, null), reread);
  const collectionId = shipped?.collectionId ?? undefined;
  const { images, isLoading, fetchNextPage, hasNextPage, isFetchingNextPage } = useQueryImages(
    { collectionId, limit: SHIPPED_PAGE, sort: ImageSort.RecentlyAdded },
    { enabled: !!collectionId }
  );
  const imageIds = images.slice(0, TREE_FARM_SHIPPED_NUMBERS_MAX).map((image) => image.id);
  const { data: numbers } = trpc.treeFarm.getShippedNumbers.useQuery(
    { imageIds },
    { enabled: imageIds.length > 0, placeholderData: keepPreviousData }
  );
  const pushed = usePushedShippedTrees();
  const browsingLevel = useBrowsingLevelDebounced();
  const { hiddenImages } = useHiddenPreferencesContext();
  return {
    data: [
      // Pushed trees come from the line, which never holds a private tree.
      ...pushedShippedToShow(pushed, { images, hiddenImages, browsingLevel }).map((tree) => ({
        ...tree,
        sponsor: null,
      })),
      ...images.map((image) => ({
        id: image.id,
        url: image.url,
        number: numbers?.[image.id] ?? null,
        sponsor: isLineTreeOwner(image.user.id) ? null : image.user,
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
