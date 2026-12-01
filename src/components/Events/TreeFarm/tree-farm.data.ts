import { useEffect, useState } from 'react';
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

// Stubbed against the treeFarm contract until its router lands; each hook becomes a
// trpc.treeFarm.* query with the same return shape.
const minutesFromNow = (m: number) => new Date(Date.now() + m * 60_000);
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

const line: TreeFarmLine = {
  capacity: 20,
  treesShipped: 37,
  trees: [
    {
      treeId: 1,
      slot: 0,
      imageId: 1,
      postId: 1,
      image: image(1),
      ornaments: 14,
      status: 'line',
      shipsAt: null,
    },
    {
      treeId: 2,
      slot: 1,
      imageId: 2,
      postId: 2,
      image: image(2),
      ornaments: 20,
      status: 'full',
      shipsAt: minutesFromNow(1),
    },
    {
      treeId: 3,
      slot: 2,
      imageId: 3,
      postId: 3,
      image: image(3),
      ornaments: 3,
      status: 'line',
      shipsAt: null,
    },
  ],
};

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

const mine: TreeFarmMine = {
  starterCosmeticId: 21,
  ornaments: [
    { cosmeticId: 21, hungToday: true },
    { cosmeticId: 22, hungToday: false },
    { cosmeticId: 23, hungToday: false },
  ],
  readyToday: 2,
  nextResetAt: new Date(new Date().setUTCHours(24, 0, 0, 0)),
};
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

export const useTreeFarmLine = () => ({ data: line, isLoading: false });
export const useTreeFarmGoal = () => ({ data: goal, isLoading: false });
export const useTreeFarmMyMilestones = () => ({ data: myMilestones, isLoading: false });
export const useTreeFarmMyRanks = () => ({ data: myRanks, isLoading: false });
export const useTreeFarmMine = (_enabled = true) => ({ data: mine, isLoading: false });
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

// Becomes skyBlendAt(new Date()) from north-pole-time.ts. Neutral until mounted so the server and
// the first client render agree; then re-read every minute. `?sky=dawn|day|dusk|night|day-dusk`
// previews a band or the midpoint of a blend while the real clock is stubbed.
const PREVIEW: Record<string, SkyBlend> = {
  dawn: { from: 'dawn', to: 'dawn', blend: 0 },
  day: { from: 'day', to: 'day', blend: 0 },
  dusk: { from: 'dusk', to: 'dusk', blend: 0 },
  'night-dawn': { from: 'night', to: 'dawn', blend: 0.5 },
  'day-dusk': { from: 'day', to: 'dusk', blend: 0.5 },
};
export function useSkyBlend(): SkyBlend {
  const [sky, setSky] = useState<SkyBlend>(NEUTRAL_SKY);
  useEffect(() => {
    const read = () =>
      setSky(PREVIEW[new URLSearchParams(window.location.search).get('sky') ?? ''] ?? NEUTRAL_SKY);
    read();
    const id = setInterval(read, 60_000);
    return () => clearInterval(id);
  }, []);
  return sky;
}
