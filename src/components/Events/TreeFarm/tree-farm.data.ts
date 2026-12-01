import { useEffect, useState } from 'react';
import { useBrowsingLevelDebounced } from '~/components/BrowsingLevel/BrowsingLevelProvider';
import { useCurrentUser } from '~/hooks/useCurrentUser';
import { canPlayEvent, canReadEvent } from '~/shared/constants/event-access.constants';
import { skyBlendAt } from '~/shared/utils/north-pole-time';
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

// getLine and getMine are real. Goal, starters, claiming, boards and shipped trees are still stubs
// against the contract until their routers land.
const art = (n: number) =>
  `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 768"><rect width="512" height="768" fill="#14264f"/><polygon points="256,120 396,420 116,420" fill="#2f9e44"/><polygon points="256,260 436,600 76,600" fill="#2b8a3e"/><rect x="236" y="600" width="40" height="80" fill="#5c3b1e"/><text x="256" y="730" font-size="40" fill="#fff" text-anchor="middle">Tree ${n}</text></svg>`
  )}`;
const image = (n: number) => ({
  url: art(n),
  width: 512,
  height: 768,
  nsfwLevel: 1,
  type: 'image' as const,
});

const RUNGS = [
  ['Tree Farm Badge', 50],
  ['Snowy Farm Background', 150],
  ['Tinsel Frame', 400],
  ['Tree Farm Badge (Animated)', 1000],
  ['Snowy Farm (Animated)', 2500],
  ['Twinkle Frame (Animated)', 5000],
] as const;
const goal: TreeFarmGoal = {
  treesShipped: 180,
  claimsCloseAt: new Date('2027-01-08T00:00:00Z'),
  milestones: RUNGS.map(([name, at], i) => ({
    id: `m${i + 1}`,
    at,
    reached: at <= 180,
    cosmetic: { id: i + 1, name, type: 'Badge', data: {} },
    claimUrl: `/claim/cosmetic/${i + 1}`,
  })),
};
const myMilestones: TreeFarmMyMilestone[] = goal.milestones.map((m, i) => ({
  id: m.id,
  cosmeticId: m.cosmetic?.id ?? null,
  claimable: m.reached && i === 0,
  claimed: m.reached && i === 1,
}));
const myRanks: TreeFarmMyRanks = {
  ornaments: { rank: 12, count: 4 },
  trees: { rank: 9, count: 2 },
};

const board = (label: string, limit: number): TreeFarmLeaderboard => ({
  rows: Array.from({ length: limit }, (_, i) => ({
    rank: i + 1,
    count: 200 - i * 2,
    user: { id: i + 1, username: `${label}${i + 1}`, image: null } as never,
  })),
  updatedAt: new Date(),
});

const starters: TreeFarmStarter[] = [
  'Round',
  'Star',
  'Bell',
  'Candy cane',
  'Snowflake',
  'Gift',
].flatMap((shape, s) =>
  ['Red', 'Gold', 'Green', 'Blue', 'Silver', 'Purple'].map((color, c) => ({
    id: 200 + s * 6 + c,
    name: `${color} ${shape}`,
    type: 'Sticker',
    data: { shape, color },
  }))
);

/** What the viewer may do with the event, per the server's window and preview rules; `undefined` while loading. */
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

const EMPTY_LINE: TreeFarmLine = { capacity: 20, treesShipped: 0, trees: [] };
export function useTreeFarmLine() {
  const browsingLevel = useBrowsingLevelDebounced();
  const query = trpc.treeFarm.getLine.useQuery({ browsingLevel }, { refetchInterval: 15_000 });
  return {
    data: (query.data as TreeFarmLine | undefined) ?? EMPTY_LINE,
    isLoading: query.isLoading,
  };
}
export const useTreeFarmGoal = () => ({ data: goal, isLoading: false });
export const useTreeFarmMyMilestones = () => ({ data: myMilestones, isLoading: false });
export const useTreeFarmMyRanks = () => ({ data: myRanks, isLoading: false });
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
export const useTreeFarmStarters = () => ({ data: starters, isLoading: false });
export const useTreeFarmLeaderboard = (b: TreeFarmBoard, limit = 10) => ({
  data: board(b === 'ornaments' ? 'hanger' : 'helper', limit),
  isLoading: false,
});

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

// Shipped trees are the "Fresh Trees" collection; its id arrives with the backend.
export const useTreeFarmShipped = () => ({
  data: Array.from({ length: 6 }, (_, i) => ({
    id: 100 + i,
    url: image(i + 4).url,
    href: `/images/${100 + i}`,
  })),
  isLoading: false,
});

// Becomes trpc.treeFarm.claimStarter.useMutation.
export function useClaimStarter() {
  const [pending, setPending] = useState(false);
  const claim = async (_cosmeticId: number) => {
    setPending(true);
    await new Promise((r) => setTimeout(r, 400));
    setPending(false);
  };
  return { claim, pending };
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
