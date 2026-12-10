import { createHmac } from 'crypto';
import { describe, expect, it } from 'vitest';
import { env } from '~/env/server';
import { hungPush, lineTopicId } from '~/server/events/tree-farm/live';
import { TREE_FARM_2026_EVENT } from '~/shared/constants/treefarm2026.constants';
import { LIVE_LINE_TOPIC_ID, readHungPush, readLinePush } from '~/shared/utils/tree-farm-live';

// The placement as toStickerPlacementViews builds it for a non-party viewer.
const placement = {
  id: 700,
  imageId: 70,
  placerId: 5,
  ownerId: 1,
  status: 'approved',
  amount: 0,
  free: true,
  placedAt: new Date('2026-12-10T00:00:00.000Z'),
  data: { cosmeticId: 9, x: 0.5, y: 0.4, scale: 0.1, rotation: 0, flip: false, opacity: 1 },
  isPending: false,
  hasComment: true,
};

const hang = {
  treeId: 7,
  ornaments: 20,
  full: true,
  shipsAt: new Date('2026-12-10T00:00:30.000Z'),
  placement,
};

// Through JSON, as signals delivers it.
const delivered = () => JSON.parse(JSON.stringify(hungPush(hang)));

describe('the hung push', () => {
  it('reaches a reader as the placement the listing shows, with the tree fill', () => {
    expect(readHungPush(delivered(), TREE_FARM_2026_EVENT)).toEqual({
      event: TREE_FARM_2026_EVENT,
      treeId: 7,
      ornaments: 20,
      full: true,
      shipsAt: '2026-12-10T00:00:30.000Z',
      placement: { ...placement, placedAt: '2026-12-10T00:00:00.000Z' },
    });
  });

  it('is ignored for another event, a broken placement, or one not approved', () => {
    const sent = delivered();
    expect(readHungPush(sent, 'birthday2026')).toBeNull();
    expect(
      readHungPush({ ...sent, placement: { ...sent.placement, data: {} } }, sent.event)
    ).toBeNull();
    expect(
      readHungPush({ ...sent, placement: { ...sent.placement, status: 'pending' } }, sent.event)
    ).toBeNull();
    expect(readHungPush(null, sent.event)).toBeNull();
  });
});

describe('the line push', () => {
  it('is read for this event only, with the shipped count it carries', () => {
    expect(
      readLinePush(
        { event: TREE_FARM_2026_EVENT, treesShipped: 42, rungOpened: false, shipped: [7, -1, 8] },
        TREE_FARM_2026_EVENT
      )
    ).toEqual({
      event: TREE_FARM_2026_EVENT,
      treesShipped: 42,
      rungOpened: false,
      shipped: [7, 8],
    });
    expect(readLinePush({ event: 'other', treesShipped: 42 }, TREE_FARM_2026_EVENT)).toBeNull();
  });

  // A push from a server that predates the count, or a bad one, still triggers the re-read.
  it('reads a missing or malformed count as none', () => {
    for (const treesShipped of [undefined, null, -1, 1.5, '42'])
      expect(
        readLinePush({ event: TREE_FARM_2026_EVENT, treesShipped }, TREE_FARM_2026_EVENT)
      ).toEqual({
        event: TREE_FARM_2026_EVENT,
        treesShipped: null,
        rungOpened: true,
        // No list of shipped trees: the shipped list is re-read.
        shipped: null,
      });
  });
});

// Until launch only testers may read the line, so its topic must not be guessable.
describe('the line topic', () => {
  it('is keyed until the event is launched, and public once it is', async () => {
    const keyed = await lineTopicId(async () => false);
    expect(keyed).toBe(
      createHmac('sha256', env.NEXTAUTH_SECRET)
        .update(`event-points:preview:${TREE_FARM_2026_EVENT}:tree-farm:line`)
        .digest('hex')
        .slice(0, 32)
    );
    expect(keyed).not.toBe(LIVE_LINE_TOPIC_ID);
    expect(await lineTopicId(async () => true)).toBe(LIVE_LINE_TOPIC_ID);
  });
});
