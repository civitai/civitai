import { beforeEach, describe, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/db.mock';
import {
  TREE_FARM_2026_ENDS_AT,
  TREE_FARM_2026_STARTS_AT,
} from '~/shared/constants/treefarm2026.constants';
import { testerFlag } from '~/test-utils/testerFlagFake';

vi.mock('~/server/flipt/tester-segment', async () => {
  return (await import('~/test-utils/testerFlagFake')).testerFlagModule;
});

const { getNavBanners } = await import('~/server/services/nav-banner.service');
const { eventMenuEntries, eventPromosFrom } = await import('~/components/Events/event-promos');
const { treefarm2026 } = await import('~/server/events/treefarm2026.event');

const PUBLIC_USER = { id: 30 };
const DURING = new Date(TREE_FARM_2026_STARTS_AT.getTime() + 60 * 60 * 1000);

beforeEach(() => testerFlag.reset({ public: true }));

describe('Tree Farm banner and menu entry', () => {
  it('shows the banner with its window to a viewer during the event once the flag is public, and the menu entry', async () => {
    const banners = await getNavBanners({
      viewer: PUBLIC_USER,
      now: DURING,
      eventDefs: [treefarm2026],
    });
    expect(banners).toHaveLength(1);
    expect(banners[0]).toMatchObject({
      title: 'Holiday Tree Farm',
      accent: 'Hang an ornament.',
      cta: 'Hang yours',
      imageFade: 'both',
      image: '0095fcab-db78-467b-b047-b3cd833f3cbb',
      href: `/events/${treefarm2026.name}`,
    });
    expect(banners[0].text).toBe('Fill the trees together, Dec 9 to Dec 31.');
    expect(eventMenuEntries(eventPromosFrom(banners))).toEqual([
      expect.objectContaining({ label: 'Holiday Tree Farm' }),
    ]);
  });

  it('shows nothing while the flag is off', async () => {
    testerFlag.reset({ public: false });
    expect(
      await getNavBanners({ viewer: PUBLIC_USER, now: DURING, eventDefs: [treefarm2026] })
    ).toEqual([]);
  });

  it('shows nothing once the window has closed', async () => {
    const banners = await getNavBanners({
      viewer: PUBLIC_USER,
      now: TREE_FARM_2026_ENDS_AT,
      eventDefs: [treefarm2026],
    });
    expect(banners).toEqual([]);
  });
});
