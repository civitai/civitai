import type { REDIS_KEYS } from '~/server/redis/client';
import {
  TREE_FARM_2026_ENDS_AT,
  TREE_FARM_2026_EVENT,
  TREE_FARM_2026_PREVIEW_FROM,
  TREE_FARM_2026_STARTS_AT,
} from '~/shared/constants/treefarm2026.constants';
import { createEvent } from './base.event';

const name: (typeof REDIS_KEYS)['TREE_FARM']['2026']['BASE'] = TREE_FARM_2026_EVENT;

// The banner's dates read the window, so they cannot drift from it; ENDS_AT is exclusive.
const day = (d: Date) =>
  d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'UTC' });
const dates = `${day(TREE_FARM_2026_STARTS_AT)} to ${day(
  new Date(TREE_FARM_2026_ENDS_AT.getTime() - 1)
)}`;

// No teams, no scoring and no bank: registered for the window, the flag and preview (event-access.ts)
// that the ornament shop and the Tree Farm itself gate on. The game lives in events/tree-farm.
export const treefarm2026 = createEvent(name, {
  title: 'Holiday Tree Farm',
  startDate: new Date(TREE_FARM_2026_STARTS_AT.getTime()),
  endDate: new Date(TREE_FARM_2026_ENDS_AT.getTime()),
  featureFlag: 'treeFarm2026',
  previewFrom: new Date(TREE_FARM_2026_PREVIEW_FROM.getTime()),
  teams: [],
  cosmeticName: 'Ornament',
  badgePrefix: 'Tree Farm 2026',
  // No `image` yet: it takes the banner art's CDN id once uploaded.
  banner: {
    accent: 'Hang an ornament.',
    text: `Fill the trees together, ${dates}.`,
    cta: 'Hang yours',
    // The art's backdrop colour, so the strip runs on seamlessly beside the faded image.
    background: '#14183a',
    imageFade: 'both',
  },
  promo: { menuLabel: 'Holiday Tree Farm', menuIcon: 'sparkles' },
});
