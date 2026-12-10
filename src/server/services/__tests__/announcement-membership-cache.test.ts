import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installFakeCacheRedis } from '~/__tests__/mocks/fake-cache-redis';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { REDIS_KEYS } from '~/server/redis/client';

/**
 * A signed-in request runs an AnnouncementUser membership query while a targeted announcement is
 * live, and nearly every user is a member of none. ANNOUNCEMENT_MEMBERSHIP_CACHE caches that
 * answer (the empty one included) under a key naming every live targeted announcement by id and
 * `updatedAt`, so a target change — which always saves the announcement row — reads fresh with no
 * per-user bust. The cache cluster is faked as a store; each `loadService()` is a fresh process
 * (empty in-proc memo of the per-domain list), as after the list is cleared and refilled.
 */

const { isFliptMock } = vi.hoisted(() => ({ isFliptMock: vi.fn() }));
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isFlipt: isFliptMock,
}));

async function loadService() {
  vi.resetModules();
  return import('../announcement.service');
}

const USER = 31_337;
const TARGETED = 2;
const SECOND_TARGETED = 3;
const membershipFindMany = dbMock.dbRead.announcementUser.findMany;
let flagOn = false;

const minutesAgo = (n: number) => new Date(Date.now() - n * 60_000).toISOString();

function list(targeted: { id: number; updatedAt: string | undefined }[]) {
  const base = {
    title: 't',
    content: 'c',
    color: 'blue',
    emoji: null,
    createdAt: new Date('2000-01-01').toISOString(),
    startsAt: new Date('2000-01-01').toISOString(),
    endsAt: new Date('2100-01-01').toISOString(),
    metadata: {},
  };
  return [
    { ...base, id: 1, updatedAt: minutesAgo(600), targeted: false },
    ...targeted.map(({ id, updatedAt }) => ({ ...base, id, updatedAt, targeted: true })),
  ];
}

// The per-domain list as the fill stores it (JSON under the no-domain key).
async function seedList(targeted: { id: number; updatedAt: string | undefined }[]) {
  await redisMock.redis.set(REDIS_KEYS.CACHES.ANNOUNCEMENTS, JSON.stringify(list(targeted)));
}

const ids = (xs: { id: number }[]) => xs.map((x) => x.id);

beforeEach(() => {
  vi.clearAllMocks();
  membershipFindMany.mockClear();
  installFakeCacheRedis();
  flagOn = false;
  isFliptMock.mockImplementation(async (flag: string) =>
    flag === 'announcement-membership-cache' ? flagOn : false
  );
  membershipFindMany.mockResolvedValue([]);
});

describe('getCurrentAnnouncements: ANNOUNCEMENT_MEMBERSHIP_CACHE', () => {
  it('reads the flag by its flag-state key', async () => {
    const { FLIPT_FEATURE_FLAGS } = await import('~/server/flipt/client');
    expect(FLIPT_FEATURE_FLAGS.ANNOUNCEMENT_MEMBERSHIP_CACHE).toBe('announcement-membership-cache');
  });

  it('on: a non-member is looked up once across two requests and never sees it', async () => {
    flagOn = true;
    await seedList([{ id: TARGETED, updatedAt: minutesAgo(60) }]);
    const { getCurrentAnnouncements } = await loadService();
    expect(ids(await getCurrentAnnouncements({ userId: USER }))).toEqual([1]);
    expect(ids(await getCurrentAnnouncements({ userId: USER }))).toEqual([1]);
    expect(membershipFindMany).toHaveBeenCalledTimes(1);
    expect(membershipFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: USER, announcementId: { in: [TARGETED] } } })
    );
  });

  it('off (control): the membership is queried on every request', async () => {
    await seedList([{ id: TARGETED, updatedAt: minutesAgo(60) }]);
    const { getCurrentAnnouncements } = await loadService();
    expect(ids(await getCurrentAnnouncements({ userId: USER }))).toEqual([1]);
    expect(ids(await getCurrentAnnouncements({ userId: USER }))).toEqual([1]);
    expect(membershipFindMany).toHaveBeenCalledTimes(2);
  });

  it('on: a member is looked up once and sees it on both requests', async () => {
    flagOn = true;
    membershipFindMany.mockResolvedValue([{ announcementId: TARGETED }]);
    await seedList([{ id: TARGETED, updatedAt: minutesAgo(60) }]);
    const { getCurrentAnnouncements } = await loadService();
    expect(ids(await getCurrentAnnouncements({ userId: USER }))).toEqual([1, TARGETED]);
    expect(ids(await getCurrentAnnouncements({ userId: USER }))).toEqual([1, TARGETED]);
    expect(membershipFindMany).toHaveBeenCalledTimes(1);
  });

  it('on: re-targeting the announcement (a new updatedAt) reads the new membership', async () => {
    flagOn = true;
    await seedList([{ id: TARGETED, updatedAt: minutesAgo(60) }]);
    const first = await loadService();
    expect(ids(await first.getCurrentAnnouncements({ userId: USER }))).toEqual([1]);

    // upsertAnnouncement saved the row, replaced the targets (now including USER) and cleared the list.
    membershipFindMany.mockResolvedValue([{ announcementId: TARGETED }]);
    await seedList([{ id: TARGETED, updatedAt: minutesAgo(30) }]);
    const refilled = await loadService();
    expect(ids(await refilled.getCurrentAnnouncements({ userId: USER }))).toEqual([1, TARGETED]);
    expect(membershipFindMany).toHaveBeenCalledTimes(2);
  });

  it('on: a newly live targeted announcement reads the membership again', async () => {
    flagOn = true;
    await seedList([{ id: TARGETED, updatedAt: minutesAgo(60) }]);
    const first = await loadService();
    await first.getCurrentAnnouncements({ userId: USER });

    membershipFindMany.mockResolvedValue([{ announcementId: SECOND_TARGETED }]);
    await seedList([
      { id: TARGETED, updatedAt: minutesAgo(60) },
      { id: SECOND_TARGETED, updatedAt: minutesAgo(20) },
    ]);
    const refilled = await loadService();
    expect(ids(await refilled.getCurrentAnnouncements({ userId: USER }))).toEqual([
      1,
      SECOND_TARGETED,
    ]);
    expect(membershipFindMany).toHaveBeenCalledTimes(2);
  });

  it('on: within the settle window after a save the answer is not cached', async () => {
    flagOn = true;
    await seedList([{ id: TARGETED, updatedAt: minutesAgo(1) }]);
    const { getCurrentAnnouncements } = await loadService();
    await getCurrentAnnouncements({ userId: USER });
    await getCurrentAnnouncements({ userId: USER });
    expect(membershipFindMany).toHaveBeenCalledTimes(2);
  });

  it('on: an entry without updatedAt is not cached', async () => {
    flagOn = true;
    await seedList([{ id: TARGETED, updatedAt: undefined }]);
    const { getCurrentAnnouncements } = await loadService();
    await getCurrentAnnouncements({ userId: USER });
    await getCurrentAnnouncements({ userId: USER });
    expect(membershipFindMany).toHaveBeenCalledTimes(2);
  });

  it('on: a cache read failure falls back to the query', async () => {
    flagOn = true;
    await seedList([{ id: TARGETED, updatedAt: minutesAgo(60) }]);
    const { getCurrentAnnouncements } = await loadService();
    const getMock = redisMock.redis.get as unknown as Mock;
    const realGet = getMock.getMockImplementation();
    const down = new Error('down');
    getMock.mockImplementation(async (key: string) => {
      if (key.startsWith(REDIS_KEYS.CACHES.ANNOUNCEMENT_MEMBERSHIP)) throw down;
      return realGet?.(key);
    });
    membershipFindMany.mockResolvedValue([{ announcementId: TARGETED }]);
    expect(ids(await getCurrentAnnouncements({ userId: USER }))).toEqual([1, TARGETED]);
    // The fake fired: the membership read was attempted and rejected, and the query answered.
    const membershipReads = getMock.mock.calls
      .map(([key], i) => ({ key: key as string, result: getMock.mock.settledResults[i] }))
      .filter(({ key }) => key.startsWith(`${REDIS_KEYS.CACHES.ANNOUNCEMENT_MEMBERSHIP}:${USER}:`));
    expect(membershipReads).toHaveLength(1);
    expect(membershipReads[0].result).toEqual({ type: 'rejected', value: down });
    expect(membershipFindMany).toHaveBeenCalledTimes(1);
  });

  it('anonymous requests never reach the flag or the membership', async () => {
    flagOn = true;
    await seedList([{ id: TARGETED, updatedAt: minutesAgo(60) }]);
    const { getCurrentAnnouncements } = await loadService();
    expect(ids(await getCurrentAnnouncements({}))).toEqual([1]);
    expect(membershipFindMany).not.toHaveBeenCalled();
    expect(isFliptMock).not.toHaveBeenCalledWith('announcement-membership-cache');
  });
});
