import type { REDIS_KEYS } from '~/server/redis/client';
import {
  TREE_FARM_2026_ENDS_AT,
  TREE_FARM_2026_EVENT,
  TREE_FARM_2026_PREVIEW_FROM,
  TREE_FARM_2026_STARTS_AT,
} from '~/shared/constants/treefarm2026.constants';
import { formatDate } from '~/utils/date-helpers';
import { createEvent } from './base.event';

const name: (typeof REDIS_KEYS)['TREE_FARM']['2026']['BASE'] = TREE_FARM_2026_EVENT;

// ENDS_AT is exclusive.
const dates = `${formatDate(TREE_FARM_2026_STARTS_AT, 'MMM D', true)} to ${formatDate(
  TREE_FARM_2026_ENDS_AT.getTime() - 1,
  'MMM D',
  true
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
  banner: {
    image: '0095fcab-db78-467b-b047-b3cd833f3cbb',
    accent: 'Add your ornament.',
    text: `Fill the trees together, ${dates}.`,
    cta: 'Hang yours',
    background: '#14183a',
    imageFade: 'both',
  },
  promo: { menuLabel: 'Holiday Tree Farm', menuIcon: 'sparkles' },
});
