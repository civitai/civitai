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
      imageFade: 'both',
      href: `/events/${treefarm2026.name}`,
    });
    // The last day shown is the last day inside the window, not the exclusive end.
    expect(banners[0].text).toContain('Dec 31');
    expect(banners[0].text).not.toContain('Jan');
    expect(eventMenuEntries(eventPromosFrom(banners))).toEqual([
      expect.objectContaining({ label: treefarm2026.promo?.menuLabel }),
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
