import { describe, it, expect, vi, beforeEach } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { allBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import {
  CREATOR_ANNOUNCEMENT_CONTENT_MAX,
  CREATOR_ANNOUNCEMENT_MAX_ACTIONS,
} from '~/server/schema/announcement.schema';
import {
  ANNOUNCEMENT_CLICK_LINK_MAX,
  ANNOUNCEMENT_CLICK_LINK_TEXT_MAX,
} from '~/shared/constants/announcement.constants';
import {
  CLICK_LINK_MAX as CREATOR_STUDIO_CLICK_LINK_MAX,
  LINK_BUTTONS_MAX as CREATOR_STUDIO_LINK_BUTTONS_MAX,
  LINK_TEXT_MAX as CREATOR_STUDIO_LINK_TEXT_MAX,
} from '../../../../apps/creator-studio/src/lib/announcements';
import type * as BlocklistService from '~/server/services/blocklist.service';

// The property under test is that a creator write cannot reach a sitewide surface, and it
// is enforced structurally rather than by a check: the creator schema has no `metadata.type`
// field, and the creator service pins `userId` itself. Both halves are asserted with a
// positive control beside them, so a schema that rejected everything (or a service that
// wrote nothing) would fail here rather than pass by producing an absence.

vi.mock('~/server/services/cover-image.service', () => ({
  resolveCoverImageId: vi.fn(async () => 555),
}));
vi.mock('~/server/services/util.service', () => ({ isImageOwner: vi.fn(async () => true) }));
vi.mock('~/server/services/blocklist.service', async (importOriginal) => ({
  ...(await importOriginal<typeof BlocklistService>()),
  throwOnBlockedUserContent: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/user.service', () => ({
  amIBlockedByUser: vi.fn(async () => false),
  getProfilePicturesForUsers: vi.fn(async () => ({})),
  getCosmeticsForUsers: vi.fn(async () => ({})),
}));
// The real host list comes from SERVER_DOMAIN_* env, which the test env does not set — an
// empty list would make every link "not ours" and the assertions below vacuous.
vi.mock('~/server/utils/server-domain', () => ({
  getAllServerHosts: () => ['civitai-dev.green', 'civitai-dev.blue', 'civitai-dev.red'],
}));
vi.mock('~/server/services/announcement-allowance.service', () => ({
  getAnnouncementAllowance: vi.fn(async () => ({
    eligible: true,
    tier: 'gold',
    score: 50_000,
    minScore: 10_000,
    used: 0,
    limit: 2,
    windowDays: 7,
    nextAvailableAt: null,
  })),
}));

import { upsertCreatorAnnouncementSchema } from '~/server/schema/announcement.schema';
import {
  toDomainRelativeLink,
  deleteCreatorAnnouncement,
  getCreatorAnnouncements,
  getFollowedAnnouncements,
  upsertCreatorAnnouncement,
  MIN_ANNOUNCEMENT_DURATION_MS,
} from '../creator-announcement.service';
import { getAnnouncementAllowance } from '~/server/services/announcement-allowance.service';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';
import { resolveCoverImageId } from '~/server/services/cover-image.service';
import {
  amIBlockedByUser,
  getCosmeticsForUsers,
  getProfilePicturesForUsers,
} from '~/server/services/user.service';

const AUTHOR = 101;

/**
 * Every value stored under `key` anywhere in a Prisma `where` tree. The live window is composed
 * from a shared helper, so its predicates sit at whatever depth that helper puts them; these
 * tests ask whether a predicate is present, not where.
 */
function valuesAt(where: unknown, key: string): unknown[] {
  const found: unknown[] = [];
  const walk = (node: unknown) => {
    if (Array.isArray(node)) return node.forEach(walk);
    if (!node || typeof node !== 'object') return;
    for (const [k, v] of Object.entries(node)) {
      if (k === key) found.push(v);
      walk(v);
    }
  };
  walk(where);
  return found;
}

type TxMock = {
  $executeRaw: ReturnType<typeof vi.fn>;
  announcement: Record<'create' | 'update' | 'findUnique', ReturnType<typeof vi.fn>>;
  announcementSpend: Record<'count' | 'create', ReturnType<typeof vi.fn>>;
};
let tx: TxMock;

const validInput = {
  title: 'New LoRA is up',
  content: 'Trained on a fresh dataset.',
  domain: ['all'] as ['all'],
  profileOnly: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  // A DISTINCT tx object, not dbWrite itself: handing the callback dbWrite makes
  // inside-the-transaction and outside-it the same observation, so moving a write out of
  // the transaction changes nothing any assertion can see.
  tx = {
    $executeRaw: vi.fn(async () => 1),
    announcement: {
      create: vi.fn(async () => ({ id: 55 })),
      update: vi.fn(async () => ({ id: 9 })),
      findUnique: vi.fn(async () => ({ profileOnly: true, spends: [] })),
    },
    announcementSpend: { count: vi.fn(async () => 0), create: vi.fn(async () => ({ id: 1 })) },
  };
  dbMock.dbWrite.$transaction.mockImplementation(async (fn: unknown) =>
    (fn as (t: unknown) => Promise<unknown>)(tx)
  );
  dbMock.dbWrite.announcement.create.mockResolvedValue({ id: 1 } as never);
  dbMock.dbWrite.announcement.update.mockResolvedValue({ id: 1 } as never);
  dbMock.dbWrite.announcement.delete.mockResolvedValue({ id: 1 } as never);
  dbMock.dbRead.announcement.findMany.mockResolvedValue([] as never);
  vi.mocked(amIBlockedByUser).mockResolvedValue(false as never);
  // `startsAt` and `content` are selected by assertOwnedAnnouncement and drive the reschedule
  // and legacy-length branches. Omitting them left both permanently undefined here — green,
  // and blind to the two guards this file is the only place that drives.
  dbMock.dbRead.announcement.findFirst.mockResolvedValue({
    id: 1,
    coverId: null,
    profileOnly: false,
    startsAt: null,
    content: 'Trained on a fresh dataset.',
  } as never);
});

describe('creator announcement schema is the boundary', () => {
  it('keeps the fields a creator is allowed to set', () => {
    const parsed = upsertCreatorAnnouncementSchema.parse({
      ...validInput,
      domain: ['green'],
    });

    // Positive control: without this, "the sitewide fields are gone" would also pass for
    // a schema that dropped everything.
    expect(parsed.title).toBe(validInput.title);
    expect(parsed.content).toBe(validInput.content);
    expect(parsed.domain).toEqual(['green']);
  });

  it('drops sitewide reach and audience-forging fields instead of accepting them', () => {
    const parsed = upsertCreatorAnnouncementSchema.parse({
      ...validInput,
      metadata: { type: 'site', colSpan: 12 },
      targetUserIds: [1, 2, 3],
      notifyTargetedUsers: true,
      userId: 999,
    }) as Record<string, unknown>;

    expect(parsed.metadata).toBeUndefined();
    expect(parsed.targetUserIds).toBeUndefined();
    expect(parsed.notifyTargetedUsers).toBeUndefined();
    expect(parsed.userId).toBeUndefined();
  });
});

describe('creator announcement service pins the author and the surface', () => {
  it('writes the caller as author and a metadata blob with no type', async () => {
    await upsertCreatorAnnouncement({ ...validInput, userId: AUTHOR });

    const args = tx.announcement.create.mock.calls[0][0] as { data: Record<string, unknown> };

    expect(args.data.userId).toBe(AUTHOR);
    expect(args.data.title).toBe(validInput.title);
    expect(args.data.metadata).toBeDefined();
    expect((args.data.metadata as Record<string, unknown>).type).toBeUndefined();
  });

  it('refuses to load, edit or delete a row it does not author', async () => {
    dbMock.dbRead.announcement.findFirst.mockResolvedValue(null as never);

    await expect(
      upsertCreatorAnnouncement({ ...validInput, id: 7, userId: AUTHOR })
    ).rejects.toThrow();
    await expect(deleteCreatorAnnouncement({ id: 7, userId: AUTHOR })).rejects.toThrow();

    // Both lookups scoped to the caller, so a platform row (userId null) is unreachable.
    for (const call of dbMock.dbRead.announcement.findFirst.mock.calls) {
      expect((call[0] as { where: { userId: number } }).where.userId).toBe(AUTHOR);
    }
    expect(dbMock.dbWrite.announcement.delete).not.toHaveBeenCalled();
  });

  it('scopes reads to one author', async () => {
    await getCreatorAnnouncements({ servableLevels: allBrowsingLevelsFlag, userId: AUTHOR });

    const where = (
      dbMock.dbRead.announcement.findMany.mock.calls[0][0] as { where: { userId: number } }
    ).where;
    expect(where.userId).toBe(AUTHOR);
  });
});

// banned-profile policy: see hideForBannedOwner in src/shared/utils/banned-profile.ts (#11725).
describe("a banned author's announcements", () => {
  const whereFor = async (viewer: { viewerId?: number; asModerator?: boolean }) => {
    await getCreatorAnnouncements({
      servableLevels: allBrowsingLevelsFlag,
      userId: AUTHOR,
      ...viewer,
    });
    return dbMock.dbRead.announcement.findMany.mock.calls.at(-1)![0]!.where as {
      user?: unknown;
    };
  };

  it('are withheld from a visitor', async () => {
    expect((await whereFor({})).user).toEqual({ bannedAt: null });
    expect((await whereFor({ viewerId: AUTHOR + 1 })).user).toEqual({ bannedAt: null });
  });

  it("are left out of a follower's feed", async () => {
    await getFollowedAnnouncements({ servableLevels: allBrowsingLevelsFlag, userId: AUTHOR + 1 });
    const where = dbMock.dbRead.announcement.findMany.mock.calls.at(-1)![0]!.where as {
      user: { bannedAt?: unknown };
    };
    expect(where.user.bannedAt).toBeNull();
  });

  it("narrow a visitor's read by the author's ban and nothing else, so an unbanned author's show", async () => {
    // Each read stamps `startsAt.lte` with its own now; freeze it so the two compare equal.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const { user, ...visitor } = await whereFor({ viewerId: AUTHOR + 1 });
      expect(user).toEqual({ bannedAt: null });
      expect(visitor).toEqual(await whereFor({ viewerId: AUTHOR + 1, asModerator: true }));
    } finally {
      vi.useRealTimers();
    }
  });

  it('still reach the author and a moderator', async () => {
    expect((await whereFor({ viewerId: AUTHOR })).user).toBeUndefined();
    expect((await whereFor({ viewerId: AUTHOR + 1, asModerator: true })).user).toBeUndefined();
  });
});

describe('the allowance gates a notifying announcement and not a profile-only one', () => {
  it('rejects a new announcement when the score floor is not met', async () => {
    vi.mocked(getAnnouncementAllowance).mockResolvedValueOnce({
      eligible: false,
      tier: 'free',
      score: 900,
      minScore: 10_000,
      used: 0,
      limit: 1,
      windowDays: 30,
      nextAvailableAt: null,
    });

    await expect(upsertCreatorAnnouncement({ ...validInput, userId: AUTHOR })).rejects.toThrow(
      /creator score/i
    );
    expect(dbMock.dbWrite.announcement.create).not.toHaveBeenCalled();
  });

  it('rejects when the period is spent, and says when it returns', async () => {
    vi.mocked(getAnnouncementAllowance).mockResolvedValueOnce({
      eligible: true,
      tier: 'free',
      score: 50_000,
      minScore: 10_000,
      used: 1,
      limit: 1,
      windowDays: 30,
      nextAvailableAt: new Date('2026-09-01T00:00:00.000Z'),
    });
    // Re-counted inside the transaction rather than trusted from the read above, so two
    // concurrent creates cannot both pass on the same stale count.
    tx.announcementSpend.count.mockResolvedValue(1);

    // Matches the date half of the refusal, which is the part the test is about — the creator is
    // told WHEN it comes back, not merely that it is gone.
    await expect(upsertCreatorAnnouncement({ ...validInput, userId: AUTHOR })).rejects.toThrow(
      /Next one/
    );
    expect(dbMock.dbWrite.announcement.create).not.toHaveBeenCalled();
  });

  it('does not consult the allowance for a profile-only announcement', async () => {
    await upsertCreatorAnnouncement({ ...validInput, profileOnly: true, userId: AUTHOR });

    expect(getAnnouncementAllowance).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.announcement.create).toHaveBeenCalled();
  });
});

describe('a moderator may remove an authored announcement, never a platform one', () => {
  it('widens the lookup to any authored row, and still excludes platform rows', async () => {
    await deleteCreatorAnnouncement({ id: 7, userId: 999, isModerator: true });

    const where = (
      dbMock.dbRead.announcement.findFirst.mock.calls[0][0] as {
        where: { id: number; userId: unknown };
      }
    ).where;

    expect(where.id).toBe(7);
    // Not the caller's id (they don't own it) but not unrestricted either: a platform
    // row has userId null and must stay out of reach of this path.
    expect(where.userId).toEqual({ not: null });
    expect(dbMock.dbWrite.announcement.delete).toHaveBeenCalled();
  });

  it('still scopes a non-moderator delete to the caller', async () => {
    await deleteCreatorAnnouncement({ id: 7, userId: 101 });

    const where = (
      dbMock.dbRead.announcement.findFirst.mock.calls[0][0] as { where: { userId: unknown } }
    ).where;
    expect(where.userId).toBe(101);
  });
});

describe('reads are scoped to the requesting domain', () => {
  it('filters the profile read, so a green visitor cannot see the non-green banner', async () => {
    await getCreatorAnnouncements({
      servableLevels: allBrowsingLevelsFlag,
      userId: AUTHOR,
      domain: 'green' as never,
    });

    const where = (
      dbMock.dbRead.announcement.findMany.mock.calls[0][0] as {
        where: { domain?: { hasSome: string[] }; userId: number };
      }
    ).where;

    expect(where.domain?.hasSome).toEqual(['all', 'green']);
    // Positive control: the author scope is still the primary filter.
    expect(where.userId).toBe(AUTHOR);
  });

  it('does not invent a domain filter when the host supplies none', async () => {
    await getCreatorAnnouncements({ servableLevels: allBrowsingLevelsFlag, userId: AUTHOR });

    const where = (
      dbMock.dbRead.announcement.findMany.mock.calls[0][0] as { where: { domain?: unknown } }
    ).where;
    expect(where.domain).toBeUndefined();
  });
});

describe('the followed feed', () => {
  const feedRows = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      id: 100 - i,
      metadata: {},
      cover: null,
    }));

  it('asks for followers of the author, not the authors they follow', async () => {
    await getFollowedAnnouncements({ servableLevels: allBrowsingLevelsFlag, userId: AUTHOR });

    const where = (
      dbMock.dbRead.announcement.findMany.mock.calls[0][0] as {
        where: {
          user: {
            AND: { engagedUsers?: { some?: unknown; none?: unknown } }[];
            engagingUsers: unknown;
          };
        };
      }
    ).where;

    // engagedUsers = rows where the author is the TARGET. engagingUsers on the `some`
    // side would be "authors this person follows", a plausible and wrong feed.
    expect(where.user.AND[0].engagedUsers?.some).toEqual({ userId: AUTHOR, type: 'Follow' });
  });

  it('excludes profile-only rows, which notify and feed nobody', async () => {
    await getFollowedAnnouncements({ servableLevels: allBrowsingLevelsFlag, userId: AUTHOR });

    const where = (
      dbMock.dbRead.announcement.findMany.mock.calls[0][0] as {
        where: { profileOnly: boolean; userId: unknown };
      }
    ).where;

    expect(where.profileOnly).toBe(false);
    expect(valuesAt(where, 'disabled')).toEqual([false]);
    // Platform rows have a null author and belong to the sitewide banner, not this feed.
    expect(where.userId).toEqual({ not: null });
  });

  it('drops a muted creator and either side of a block', async () => {
    await getFollowedAnnouncements({ servableLevels: allBrowsingLevelsFlag, userId: AUTHOR });

    const user = (
      dbMock.dbRead.announcement.findMany.mock.calls[0][0] as {
        where: {
          user: {
            announcementMutesReceived: { none: unknown };
            engagingUsers: { none: unknown };
            AND: { engagedUsers?: { none?: { type?: { in?: string[] } } } }[];
          };
        };
      }
    ).where.user;

    expect(user.announcementMutesReceived.none).toEqual({ userId: AUTHOR });
    expect(user.engagingUsers.none).toEqual({ targetUserId: AUTHOR, type: 'Block' });
    expect(user.AND[1].engagedUsers?.none?.type?.in).toEqual(['Block', 'Hide']);
  });

  it('pages with a cursor and reports one only when a further page exists', async () => {
    dbMock.dbRead.announcement.findMany.mockResolvedValue(feedRows(3) as never);

    const page = await getFollowedAnnouncements({
      servableLevels: allBrowsingLevelsFlag,
      userId: AUTHOR,
      limit: 2,
    });

    expect(page.items).toHaveLength(2);
    expect(page.nextCursor).toBe(page.items[1].id);

    dbMock.dbRead.announcement.findMany.mockResolvedValue(feedRows(2) as never);
    const last = await getFollowedAnnouncements({
      servableLevels: allBrowsingLevelsFlag,
      userId: AUTHOR,
      limit: 2,
    });
    expect(last.items).toHaveLength(2);
    expect(last.nextCursor).toBeUndefined();
  });

  // The author's picture and cosmetics are not columns on `User`, so no `select` can reach
  // them; they come from the caches instead. A byline that is only a username is what a
  // reader has to tell apart from an official Civitai announcement, which is the point.
  //
  // TWO authors, and the caches hold an entry for only ONE of them. One author would let
  // three separate bugs through: dropping the id dedupe, keying every row off the first
  // author's identity, and dropping the null-author filter. The undecorated author is also
  // this test's own negative control — an author the caches know nothing about must render
  // as a plain name, never a half-built bar or a crash.
  it('attaches each author their own identity, and degrades for one the caches do not know', async () => {
    const OTHER = AUTHOR + 1;
    vi.mocked(getProfilePicturesForUsers).mockResolvedValue({ [AUTHOR]: { id: 7 } } as never);
    vi.mocked(getCosmeticsForUsers).mockResolvedValue({ [AUTHOR]: [{ cosmeticId: 3 }] } as never);
    dbMock.dbRead.announcement.findMany.mockResolvedValue([
      { id: 1, metadata: {}, cover: null, user: { id: AUTHOR, username: 'author' } },
      { id: 2, metadata: {}, cover: null, user: { id: OTHER, username: 'other' } },
      { id: 3, metadata: {}, cover: null, user: { id: AUTHOR, username: 'author' } },
    ] as never);

    const page = await getFollowedAnnouncements({
      servableLevels: allBrowsingLevelsFlag,
      userId: 999,
    });

    expect(page.items[0].user).toMatchObject({
      username: 'author',
      profilePicture: { id: 7 },
      cosmetics: [{ cosmeticId: 3 }],
    });
    expect(page.items[1].user).toMatchObject({
      username: 'other',
      profilePicture: null,
      cosmetics: [],
    });
    expect(page.items[2].user).toMatchObject({ username: 'author', profilePicture: { id: 7 } });

    // Deduped: the repeated author is asked for once, and the order is the first-seen order.
    expect(vi.mocked(getProfilePicturesForUsers).mock.calls[0][0]).toEqual([AUTHOR, OTHER]);
  });

  it('asks the caches nothing when no row has an author', async () => {
    dbMock.dbRead.announcement.findMany.mockResolvedValue([
      { id: 1, metadata: {}, cover: null, user: null },
    ] as never);

    const page = await getFollowedAnnouncements({
      servableLevels: allBrowsingLevelsFlag,
      userId: 999,
    });

    expect(page.items[0].user).toBeNull();
    expect(getProfilePicturesForUsers).not.toHaveBeenCalled();
    expect(getCosmeticsForUsers).not.toHaveBeenCalled();
  });

  it('skips the cursor row itself so a page never repeats its predecessor', async () => {
    await getFollowedAnnouncements({
      servableLevels: allBrowsingLevelsFlag,
      userId: AUTHOR,
      limit: 5,
      cursor: 77,
    });

    const args = dbMock.dbRead.announcement.findMany.mock.calls[0][0] as {
      take: number;
      skip?: number;
      cursor?: { id: number };
    };

    expect(args.cursor).toEqual({ id: 77 });
    expect(args.skip).toBe(1);
    // limit + 1: the extra row is how nextCursor knows there is more, and must not be
    // returned to the caller.
    expect(args.take).toBe(6);
  });
});

describe('the allowance cannot be walked around', () => {
  it('charges an update that turns a free profile-only row into a notifying one', async () => {
    dbMock.dbRead.announcement.findFirst.mockResolvedValue({
      id: 9,
      coverId: null,
      profileOnly: true,
      startsAt: null,
      content: validInput.content,
    } as never);

    await upsertCreatorAnnouncement({ ...validInput, id: 9, profileOnly: false, userId: AUTHOR });

    // The flip is the moment it gains an audience, so it pays here. Checking only for a
    // new row let a creator mint free profile-only rows and flip them into fan-outs.
    expect(getAnnouncementAllowance).toHaveBeenCalledWith(AUTHOR);
    expect(tx.announcementSpend.create).toHaveBeenCalled();
  });

  it('does not charge twice for editing an announcement that already notified', async () => {
    dbMock.dbRead.announcement.findFirst.mockResolvedValue({
      id: 9,
      coverId: null,
      profileOnly: false,
    } as never);

    await upsertCreatorAnnouncement({ ...validInput, id: 9, userId: AUTHOR });

    expect(getAnnouncementAllowance).not.toHaveBeenCalled();
    expect(tx.announcementSpend.create).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.announcement.update).toHaveBeenCalled();
  });

  it('records the spend against the row it paid for', async () => {
    await upsertCreatorAnnouncement({ ...validInput, userId: AUTHOR });

    expect(tx.announcementSpend.create).toHaveBeenCalledWith({
      data: { userId: AUTHOR, announcementId: 55 },
    });
  });

  it('locks on THIS creator, before the count, inside the transaction', async () => {
    await upsertCreatorAnnouncement({ ...validInput, userId: AUTHOR });

    expect(dbMock.dbWrite.$transaction).toHaveBeenCalled();
    expect(tx.$executeRaw).toHaveBeenCalled();

    const [strings, ...values] = tx.$executeRaw.mock.calls[0] as [
      TemplateStringsArray,
      ...number[]
    ];
    expect(strings.join('')).toContain('pg_advisory_xact_lock');
    // The key is an interpolation, so joining the strings alone cannot see it — a lock on
    // a constant would look identical.
    expect(values).toContain(AUTHOR);

    // Ordering, not mere presence: a lock taken after the count serialises nothing.
    const lockOrder = tx.$executeRaw.mock.invocationCallOrder[0];
    const countOrder = tx.announcementSpend.count.mock.invocationCallOrder[0];
    expect(lockOrder).toBeLessThan(countOrder);
  });

  it('refuses on the transactional re-count even when the earlier read said a slot was free', async () => {
    // The pre-read is outside the lock and can be stale. Only the in-transaction count can
    // stop the second of two concurrent creates, so this is the assertion that proves the
    // re-count is load-bearing rather than decorative.
    vi.mocked(getAnnouncementAllowance).mockResolvedValueOnce({
      eligible: true,
      tier: 'free',
      score: 50_000,
      minScore: 10_000,
      used: 0,
      limit: 1,
      windowDays: 30,
      nextAvailableAt: null,
    });
    tx.announcementSpend.count.mockResolvedValue(1);

    await expect(upsertCreatorAnnouncement({ ...validInput, userId: AUTHOR })).rejects.toThrow();
    expect(tx.announcement.create).not.toHaveBeenCalled();
  });

  it('charges once when a stale replica read still calls the row profile-only', async () => {
    dbMock.dbRead.announcement.findFirst.mockResolvedValue({
      id: 9,
      coverId: null,
      profileOnly: true,
      startsAt: null,
      content: validInput.content,
    } as never);
    // The writer knows better: this row already flipped and already paid.
    tx.announcement.findUnique.mockResolvedValue({ profileOnly: false, spends: [{ id: 1 }] });

    await upsertCreatorAnnouncement({ ...validInput, id: 9, profileOnly: false, userId: AUTHOR });

    expect(tx.announcementSpend.create).not.toHaveBeenCalled();
    expect(tx.announcement.update).toHaveBeenCalled();
  });
});

describe('an omitted field means leave it alone', () => {
  it('does not clear `disabled` on an update that never mentions it', async () => {
    dbMock.dbRead.announcement.findFirst.mockResolvedValue({
      id: 9,
      coverId: null,
      profileOnly: false,
    } as never);

    await upsertCreatorAnnouncement({ ...validInput, id: 9, userId: AUTHOR });

    const data = (
      dbMock.dbWrite.announcement.update.mock.calls[0][0] as { data: Record<string, unknown> }
    ).data;

    // A row a moderator disabled would otherwise go live again the moment its author
    // fixed a typo — and that path spends no slot, so the restore would be free.
    expect('disabled' in data).toBe(false);
    // Positive control: the edit still writes the fields it did send.
    expect(data.title).toBe(validInput.title);
  });

  it('ignores a disabled the caller tries to send, so a moderated row stays down', async () => {
    dbMock.dbRead.announcement.findFirst.mockResolvedValue({
      id: 9,
      coverId: null,
      profileOnly: false,
    } as never);

    await upsertCreatorAnnouncement({ ...validInput, id: 9, disabled: true, userId: AUTHOR });

    const data = (
      dbMock.dbWrite.announcement.update.mock.calls[0][0] as { data: Record<string, unknown> }
    ).data;
    expect(data.disabled).toBeUndefined();
  });

  it('defaults a new announcement to enabled', async () => {
    await upsertCreatorAnnouncement({ ...validInput, userId: AUTHOR });

    const data = (tx.announcement.create.mock.calls[0][0] as { data: Record<string, unknown> })
      .data;
    expect(data.disabled).toBe(false);
  });
});

describe('the profile query deliberately does NOT fetch author identity', () => {
  // The profile carousel renders no byline (`CreatorAnnouncement`'s `withAuthor` defaults
  // off), so hydrating there is two cache fan-outs and several KB per row for fields nothing
  // reads — and every row on that surface shares one author, so it is duplicated too.
  //
  // 🔴 If you are here because you added a byline to the profile, the fix is to flip
  // `hydrate` to true in `getCreatorAnnouncements`, NOT to delete this test.
  it('returns the identity fields empty without asking the caches', async () => {
    dbMock.dbRead.announcement.findMany.mockResolvedValue([
      { id: 1, metadata: {}, cover: null, user: { id: AUTHOR, username: 'author' } },
    ] as never);

    const rows = await getCreatorAnnouncements({
      servableLevels: allBrowsingLevelsFlag,
      userId: AUTHOR,
    });

    expect(rows[0].user).toMatchObject({ profilePicture: null, cosmetics: [] });
    expect(getProfilePicturesForUsers).not.toHaveBeenCalled();
    expect(getCosmeticsForUsers).not.toHaveBeenCalled();
  });
});

describe('branches the fix round added and left uncovered', () => {
  it('returns nothing to a viewer the author has blocked', async () => {
    vi.mocked(amIBlockedByUser).mockResolvedValue(true as never);

    const rows = await getCreatorAnnouncements({
      servableLevels: allBrowsingLevelsFlag,
      userId: AUTHOR,
      viewerId: 999,
    });

    expect(rows).toEqual([]);
    // Not merely filtered afterwards — the query is never issued.
    expect(dbMock.dbRead.announcement.findMany).not.toHaveBeenCalled();
  });

  it('does not ask about a block when the author is looking at their own profile', async () => {
    await getCreatorAnnouncements({
      servableLevels: allBrowsingLevelsFlag,
      userId: AUTHOR,
      viewerId: AUTHOR,
    });

    expect(amIBlockedByUser).not.toHaveBeenCalled();
    expect(dbMock.dbRead.announcement.findMany).toHaveBeenCalled();
  });

  it('hides disabled and out-of-window rows from a public read', async () => {
    await getCreatorAnnouncements({ servableLevels: allBrowsingLevelsFlag, userId: AUTHOR });

    const where = (dbMock.dbRead.announcement.findMany.mock.calls[0][0] as { where: unknown })
      .where;

    // Without these an announcement a moderator disabled, or one scheduled for next week,
    // renders publicly and nothing goes red.
    expect(valuesAt(where, 'disabled')).toEqual([false]);
    expect(valuesAt(where, 'startsAt')).toContainEqual({ lte: expect.any(Date) });
    expect(valuesAt(where, 'endsAt')).toContainEqual({ gte: expect.any(Date) });
  });

  it('shows the author their own hidden rows when asked', async () => {
    await getCreatorAnnouncements({
      servableLevels: allBrowsingLevelsFlag,
      userId: AUTHOR,
      includeHidden: true,
    });

    const where = (dbMock.dbRead.announcement.findMany.mock.calls[0][0] as { where: unknown })
      .where;
    expect(valuesAt(where, 'disabled')).toEqual([]);
    expect(valuesAt(where, 'startsAt')).toEqual([]);
  });
});

describe('a row crossing into notifying starts its life then', () => {
  it('stamps startsAt when the creator gave none', async () => {
    dbMock.dbRead.announcement.findFirst.mockResolvedValue({
      id: 9,
      coverId: null,
      profileOnly: true,
      startsAt: null,
      content: validInput.content,
    } as never);

    const before = Date.now();
    await upsertCreatorAnnouncement({ ...validInput, id: 9, profileOnly: false, userId: AUTHOR });

    const data = (tx.announcement.update.mock.calls[0][0] as { data: { startsAt: Date } }).data;

    // `getFollowedAnnouncements` orders by startsAt desc NULLS LAST, so a draft that keeps its
    // old timestamp is charged a slot and then sits at the bottom of every follower's feed.
    expect(data.startsAt).toBeInstanceOf(Date);
    expect(data.startsAt.getTime()).toBeGreaterThanOrEqual(before);
  });

  it('keeps a schedule the creator did choose', async () => {
    dbMock.dbRead.announcement.findFirst.mockResolvedValue({
      id: 9,
      coverId: null,
      profileOnly: true,
      startsAt: null,
      content: validInput.content,
    } as never);
    // Relative, not a literal: wiring clampAnnouncementWindow into the write path made this date
    // live, and a fixed one silently becomes a past date that the clamp slides forward.
    const scheduled = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);

    await upsertCreatorAnnouncement({
      ...validInput,
      id: 9,
      profileOnly: false,
      startsAt: scheduled,
      userId: AUTHOR,
    });

    const data = (tx.announcement.update.mock.calls[0][0] as { data: { startsAt: Date } }).data;
    expect(data.startsAt).toEqual(scheduled);
  });
});

describe('the action link accepts a path without accepting an escape', () => {
  const link = (value: string) =>
    upsertCreatorAnnouncementSchema.safeParse({
      ...validInput,
      action: { link: value, linkText: 'Go' },
    }).success;

  it('accepts a site-relative path, so one announcement works on both domains', () => {
    expect(link('/models/123')).toBe(true);
    expect(link('/user/someone?tab=models')).toBe(true);
  });

  it('accepts an absolute http(s) url', () => {
    expect(link('https://civitai.com/models/123')).toBe(true);
  });

  it('rejects a scheme-relative url, which is external while looking relative', () => {
    // //evil.com is the one that matters: it starts with / and leaves the site.
    expect(link('//evil.com/phish')).toBe(false);
  });

  it('rejects script and data URIs', () => {
    expect(link('javascript:alert(1)')).toBe(false);
    expect(link('data:text/html,<script>alert(1)</script>')).toBe(false);
  });

  it('rejects a bare word that is neither', () => {
    expect(link('models/123')).toBe(false);
  });
});

describe('a link to one of our own domains becomes a path', () => {
  it('strips the domain so the button resolves where the reader is', () => {
    expect(toDomainRelativeLink('https://civitai-dev.green/models/123')).toBe('/models/123');
    expect(toDomainRelativeLink('https://civitai-dev.blue/models/123?tab=gallery#top')).toBe(
      '/models/123?tab=gallery#top'
    );
  });

  it('keeps a path as a path', () => {
    expect(toDomainRelativeLink('/models/123')).toBe('/models/123');
  });

  it('leaves someone else’s domain completely alone', () => {
    // Rewriting an external link to a path would silently point it at our own site.
    expect(toDomainRelativeLink('https://example.com/models/123')).toBe(
      'https://example.com/models/123'
    );
    expect(toDomainRelativeLink('https://notcivitai-dev.green/x')).toBe(
      'https://notcivitai-dev.green/x'
    );
  });

  it('turns our bare domain into the site root rather than an empty string', () => {
    expect(toDomainRelativeLink('https://civitai-dev.green')).toBe('/');
  });
});

// These drive `upsertCreatorAnnouncement` itself rather than the two guard functions, because the
// unit tests beside them pass with the guards UNWIRED: deleting both calls from the service left
// 347 files / 4814 tests green. Testing a pure function says nothing about whether anything calls it.
describe('the write path actually applies the guards', () => {
  const overLimit = 'x'.repeat(CREATOR_ANNOUNCEMENT_CONTENT_MAX + 1);

  it('clamps a past start forward on the way to the database', async () => {
    dbMock.dbRead.announcement.findFirst.mockResolvedValue(null as never);
    const before = Date.now();

    await upsertCreatorAnnouncement({
      ...validInput,
      profileOnly: true,
      startsAt: new Date('2020-01-01T00:00:00.000Z'),
      userId: AUTHOR,
    });

    const data = (
      dbMock.dbWrite.announcement.create.mock.calls[0][0] as { data: { startsAt: Date } }
    ).data;
    expect(data.startsAt.getTime()).toBeGreaterThanOrEqual(before);
  });

  it('pushes an end that does not clear the start by the minimum', async () => {
    dbMock.dbRead.announcement.findFirst.mockResolvedValue(null as never);
    const start = new Date(Date.now() + 24 * 60 * 60 * 1000);

    await upsertCreatorAnnouncement({
      ...validInput,
      profileOnly: true,
      startsAt: start,
      endsAt: new Date(start.getTime() + 60_000),
      userId: AUTHOR,
    });

    const data = (dbMock.dbWrite.announcement.create.mock.calls[0][0] as { data: { endsAt: Date } })
      .data;
    expect(data.endsAt.getTime()).toBe(start.getTime() + MIN_ANNOUNCEMENT_DURATION_MS);
  });

  it('refuses over-limit content instead of writing it', async () => {
    dbMock.dbRead.announcement.findFirst.mockResolvedValue(null as never);

    await expect(
      upsertCreatorAnnouncement({
        ...validInput,
        content: overLimit,
        profileOnly: true,
        userId: AUTHOR,
      })
    ).rejects.toThrow();

    expect(dbMock.dbWrite.announcement.create).not.toHaveBeenCalled();
  });

  it('lets a row that was already over the limit be saved unchanged', async () => {
    const legacy = 'y'.repeat(900);
    dbMock.dbRead.announcement.findFirst.mockResolvedValue({
      id: 9,
      coverId: null,
      profileOnly: false,
      startsAt: null,
      content: legacy,
    } as never);

    await upsertCreatorAnnouncement({ ...validInput, id: 9, content: legacy, userId: AUTHOR });

    const data = (
      dbMock.dbWrite.announcement.update.mock.calls[0][0] as { data: { content: string } }
    ).data;
    expect(data.content).toBe(legacy);
  });

  // The regression the unit test could not see: the composer round-trips a stored start through a
  // `datetime-local`, which truncates to the minute. Passing the SAME Date object on both sides
  // (as creator-announcement-window.test.ts does) never exercises that.
  //
  // This one pins the COMPARISON, not the wiring — with the clamp call deleted it still passes,
  // because the unclamped value is the same. The three above are what catch an unwired guard.
  it('does not reschedule a running announcement the creator did not touch', async () => {
    const stored = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
    stored.setSeconds(37, 123);
    dbMock.dbRead.announcement.findFirst.mockResolvedValue({
      id: 9,
      coverId: null,
      profileOnly: false,
      startsAt: stored,
      content: validInput.content,
    } as never);

    // Exactly what the picker hands back: same minute, seconds and milliseconds gone.
    const roundTripped = new Date(stored);
    roundTripped.setSeconds(0, 0);

    await upsertCreatorAnnouncement({
      ...validInput,
      id: 9,
      startsAt: roundTripped,
      userId: AUTHOR,
    });

    const data = (
      dbMock.dbWrite.announcement.update.mock.calls[0][0] as { data: { startsAt: Date } }
    ).data;
    expect(data.startsAt).toEqual(roundTripped);
    expect(data.startsAt.getTime()).toBeLessThan(Date.now() - 60_000);
  });
});

describe('link buttons: up to three, more than one for members only', () => {
  const button = (n: number) => ({ link: `/models/${n}`, linkText: `Button ${n}` });
  const buttons = (count: number) => Array.from({ length: count }, (_, i) => button(i + 1));

  const writtenActions = () =>
    (
      dbMock.dbWrite.announcement.create.mock.calls[0][0] as {
        data: { metadata: { actions?: { link: string; linkText: string }[] } };
      }
    ).data.metadata.actions;

  const asStored = (count: number) => ({
    id: 9,
    coverId: null,
    profileOnly: true,
    startsAt: null,
    content: validInput.content,
    metadata: { actions: buttons(count).map((b) => ({ type: 'button', ...b })) },
  });

  it('lets a member save three buttons, in order', async () => {
    dbMock.dbRead.announcement.findFirst.mockResolvedValue(null as never);

    await upsertCreatorAnnouncement({
      ...validInput,
      profileOnly: true,
      actions: buttons(3),
      isMember: true,
      userId: AUTHOR,
    });

    expect(writtenActions()).toEqual(buttons(3).map((b) => ({ type: 'button', ...b })));
  });

  it('refuses a second button from a non-member and writes nothing', async () => {
    dbMock.dbRead.announcement.findFirst.mockResolvedValue(null as never);

    await expect(
      upsertCreatorAnnouncement({
        ...validInput,
        profileOnly: true,
        actions: buttons(2),
        isMember: false,
        userId: AUTHOR,
      })
    ).rejects.toThrow('More than one link button is a membership feature.');
    expect(dbMock.dbWrite.announcement.create).not.toHaveBeenCalled();
  });

  // The cover is minted as an `Image` row before the write; refusing after that leaves an orphan.
  it('refuses before minting the cover image', async () => {
    dbMock.dbRead.announcement.findFirst.mockResolvedValue(null as never);

    await expect(
      upsertCreatorAnnouncement({
        ...validInput,
        profileOnly: true,
        actions: buttons(2),
        coverImage: { url: 'cover-key' } as never,
        isMember: false,
        userId: AUTHOR,
      })
    ).rejects.toThrow('More than one link button is a membership feature.');
    expect(resolveCoverImageId).not.toHaveBeenCalled();
  });

  // Fail closed: a caller that forgets to pass membership must land on the single-button side.
  it('treats a caller that does not say as a non-member', async () => {
    dbMock.dbRead.announcement.findFirst.mockResolvedValue(null as never);

    await expect(
      upsertCreatorAnnouncement({
        ...validInput,
        profileOnly: true,
        actions: buttons(2),
        userId: AUTHOR,
      })
    ).rejects.toThrow('More than one link button is a membership feature.');
  });

  it('still gives a non-member their one button', async () => {
    dbMock.dbRead.announcement.findFirst.mockResolvedValue(null as never);

    await upsertCreatorAnnouncement({
      ...validInput,
      profileOnly: true,
      actions: buttons(1),
      isMember: false,
      userId: AUTHOR,
    });

    expect(writtenActions()).toEqual([{ type: 'button', ...button(1) }]);
  });

  // Creator Studio restates the cap to decide when to stop offering "Add button". Lowered here alone,
  // it would offer a button this schema then refuses with a 400.
  it('matches the cap Creator Studio offers', () => {
    expect(CREATOR_STUDIO_LINK_BUTTONS_MAX).toBe(CREATOR_ANNOUNCEMENT_MAX_ACTIONS);
  });

  // Creator Studio cuts a stored button to these lengths to find its clicks. Cut differently, a long link
  // would show none.
  it('cuts a tracked link where Creator Studio does', () => {
    expect(CREATOR_STUDIO_CLICK_LINK_MAX).toBe(ANNOUNCEMENT_CLICK_LINK_MAX);
    expect(CREATOR_STUDIO_LINK_TEXT_MAX).toBe(ANNOUNCEMENT_CLICK_LINK_TEXT_MAX);
  });

  it('refuses a fourth button at the schema, for anyone, members included', () => {
    const parse = (count: number) =>
      upsertCreatorAnnouncementSchema.safeParse({ ...validInput, actions: buttons(count) }).success;

    expect(parse(3)).toBe(true);
    expect(parse(4)).toBe(false);
  });

  // Creator Studio sends both on every save; `action` is only for a main app that predates `actions`.
  it('saves `actions` and ignores `action` when a client sends both', async () => {
    dbMock.dbRead.announcement.findFirst.mockResolvedValue(null as never);
    const parsed = upsertCreatorAnnouncementSchema.parse({
      ...validInput,
      action: button(9),
      actions: buttons(3),
    });

    await upsertCreatorAnnouncement({
      ...parsed,
      profileOnly: true,
      isMember: true,
      userId: AUTHOR,
    });

    expect(writtenActions()).toEqual(buttons(3).map((b) => ({ type: 'button', ...b })));
  });

  it('still accepts the single `action` an older client sends', async () => {
    dbMock.dbRead.announcement.findFirst.mockResolvedValue(null as never);
    const parsed = upsertCreatorAnnouncementSchema.parse({ ...validInput, action: button(1) });

    await upsertCreatorAnnouncement({ ...parsed, profileOnly: true, userId: AUTHOR });

    expect(writtenActions()).toEqual([{ type: 'button', ...button(1) }]);
  });

  it('runs every button through the domain rewrite and the blocklist, not just the first', async () => {
    dbMock.dbRead.announcement.findFirst.mockResolvedValue(null as never);

    await upsertCreatorAnnouncement({
      ...validInput,
      profileOnly: true,
      actions: [button(1), { link: 'https://civitai-dev.blue/models/3', linkText: 'Third' }],
      isMember: true,
      userId: AUTHOR,
    });

    expect(writtenActions()?.[1].link).toBe('/models/3');
    expect(vi.mocked(throwOnBlockedUserContent).mock.calls[0][0]).toEqual(
      expect.arrayContaining(['Third', 'https://civitai-dev.blue/models/3'])
    );
  });

  // Justin's call (2026-10-03): a lapsed member keeps the buttons they already have and can edit
  // the announcement, but can never add one. Do not tighten this into "trim to one before saving".
  describe('a lapsed member is grandfathered, not locked out', () => {
    const updatedActions = () =>
      (
        dbMock.dbWrite.announcement.update.mock.calls[0][0] as {
          data: { metadata: { actions?: unknown[] } };
        }
      ).data.metadata.actions;

    it('can save an announcement with the three buttons it already has', async () => {
      dbMock.dbRead.announcement.findFirst.mockResolvedValue(asStored(3) as never);

      await upsertCreatorAnnouncement({
        ...validInput,
        id: 9,
        profileOnly: true,
        actions: buttons(3),
        isMember: false,
        userId: AUTHOR,
      });

      expect(updatedActions()).toHaveLength(3);
      // The previous count is read off `metadata`; the mock returns it whether or not the query
      // asks, so without this a dropped select reads as "no buttons before" only in production.
      expect(
        (
          dbMock.dbRead.announcement.findFirst.mock.calls[0][0] as {
            select: { metadata?: boolean };
          }
        ).select.metadata
      ).toBe(true);
    });

    // Metadata is rebuilt on every save rather than merged, which is the only thing that lets a
    // creator take their buttons off.
    it('clears every stored button when a save sends none', async () => {
      dbMock.dbRead.announcement.findFirst.mockResolvedValue(asStored(2) as never);

      await upsertCreatorAnnouncement({
        ...validInput,
        id: 9,
        profileOnly: true,
        isMember: false,
        userId: AUTHOR,
      });

      expect(updatedActions()).toBeUndefined();
    });

    it('cannot add a button beyond what the row already has', async () => {
      dbMock.dbRead.announcement.findFirst.mockResolvedValue(asStored(2) as never);

      await expect(
        upsertCreatorAnnouncement({
          ...validInput,
          id: 9,
          profileOnly: true,
          actions: buttons(3),
          isMember: false,
          userId: AUTHOR,
        })
      ).rejects.toThrow('More than one link button is a membership feature.');
      expect(dbMock.dbWrite.announcement.update).not.toHaveBeenCalled();
    });
  });
});

// A mature cover made with a base model that restricts mature images is its uploader's alone: a
// stranger gets the announcement without it, and the row's rating drops with the cover.
describe('a model-restricted mature cover', () => {
  const STRANGER = 999;
  const R = 4;
  const row = (id: number, cover: { nsfwLevel: number; modelRestricted: boolean }) => ({
    id,
    metadata: {},
    cover: { id: 500 + id, url: `cover-${id}`, userId: AUTHOR, ...cover },
    user: { id: AUTHOR, username: 'author' },
  });
  const RESTRICTED = 1;
  const UNRESTRICTED = 2;
  const RESTRICTED_SFW = 3;

  beforeEach(() => {
    dbMock.dbRead.announcement.findMany.mockResolvedValue([
      row(RESTRICTED, { nsfwLevel: R, modelRestricted: true }),
      row(UNRESTRICTED, { nsfwLevel: R, modelRestricted: false }),
      row(RESTRICTED_SFW, { nsfwLevel: 1, modelRestricted: true }),
    ] as never);
  });

  const shape = (rows: { id: number; cover: { url: string } | null; nsfwLevel: number }[]) =>
    rows.map(({ id, cover, nsfwLevel }) => ({ id, cover: cover?.url ?? null, nsfwLevel }));

  it('is dropped from the profile read for a stranger; the controls keep theirs', async () => {
    const rows = await getCreatorAnnouncements({
      servableLevels: allBrowsingLevelsFlag,
      userId: AUTHOR,
      viewerId: STRANGER,
    });

    expect(shape(rows)).toEqual([
      { id: RESTRICTED, cover: null, nsfwLevel: 0 },
      { id: UNRESTRICTED, cover: 'cover-2', nsfwLevel: R },
      { id: RESTRICTED_SFW, cover: 'cover-3', nsfwLevel: 1 },
    ]);
  });

  it('is dropped from a signed-out profile read', async () => {
    const rows = await getCreatorAnnouncements({
      servableLevels: allBrowsingLevelsFlag,
      userId: AUTHOR,
    });

    expect(shape(rows)[0]).toEqual({ id: RESTRICTED, cover: null, nsfwLevel: 0 });
  });

  it('is kept for its uploader', async () => {
    const rows = await getCreatorAnnouncements({
      servableLevels: allBrowsingLevelsFlag,
      userId: AUTHOR,
      viewerId: AUTHOR,
    });

    expect(shape(rows)[0]).toEqual({ id: RESTRICTED, cover: 'cover-1', nsfwLevel: R });
  });

  it('is dropped from a follower’s feed; the controls keep theirs', async () => {
    const { items } = await getFollowedAnnouncements({
      servableLevels: allBrowsingLevelsFlag,
      userId: STRANGER,
    });

    expect(shape(items)).toEqual([
      { id: RESTRICTED, cover: null, nsfwLevel: 0 },
      { id: UNRESTRICTED, cover: 'cover-2', nsfwLevel: R },
      { id: RESTRICTED_SFW, cover: 'cover-3', nsfwLevel: 1 },
    ]);
  });
});

// civitai/civitai#9809
describe('announcement covers follow the shared blocked-image rule', () => {
  const STRANGER = 999;
  const BLOCKED = 32;
  const XXX = 16;
  const row = (id: number, nsfwLevel: number) => ({
    id,
    metadata: {},
    content: 'kept',
    cover: { id: 500 + id, url: `cover-${id}`, userId: AUTHOR, nsfwLevel, modelRestricted: false },
    user: { id: AUTHOR, username: 'author' },
  });
  const AT_BLOCKED = 1;
  const AT_XXX = 2;

  beforeEach(() => {
    dbMock.dbRead.announcement.findMany.mockResolvedValue([
      row(AT_BLOCKED, BLOCKED),
      row(AT_XXX, XXX),
    ] as never);
  });

  const shape = (
    rows: { id: number; content?: string; cover: { url: string } | null; nsfwLevel: number }[]
  ) =>
    rows.map(({ id, content, cover, nsfwLevel }) => ({
      id,
      content,
      cover: cover?.url ?? null,
      nsfwLevel,
    }));

  it('leaves the cover out of the profile read for another viewer and keeps the text', async () => {
    expect(
      shape(
        await getCreatorAnnouncements({
          servableLevels: allBrowsingLevelsFlag,
          userId: AUTHOR,
          viewerId: STRANGER,
        })
      )
    ).toEqual([
      { id: AT_BLOCKED, content: 'kept', cover: null, nsfwLevel: 0 },
      { id: AT_XXX, content: 'kept', cover: 'cover-2', nsfwLevel: XXX },
    ]);
  });

  it('leaves the cover out of a signed-out profile read', async () => {
    expect(
      shape(
        await getCreatorAnnouncements({ servableLevels: allBrowsingLevelsFlag, userId: AUTHOR })
      )[0]
    ).toEqual({
      id: AT_BLOCKED,
      content: 'kept',
      cover: null,
      nsfwLevel: 0,
    });
  });

  it('keeps the cover for its author', async () => {
    expect(
      shape(
        await getCreatorAnnouncements({
          servableLevels: allBrowsingLevelsFlag,
          userId: AUTHOR,
          viewerId: AUTHOR,
        })
      )[0]
    ).toEqual({
      id: AT_BLOCKED,
      content: 'kept',
      cover: 'cover-1',
      nsfwLevel: BLOCKED,
    });
  });

  it('leaves the cover out of a follower\u2019s feed', async () => {
    const { items } = await getFollowedAnnouncements({
      servableLevels: allBrowsingLevelsFlag,
      userId: STRANGER,
    });
    expect(shape(items)).toEqual([
      { id: AT_BLOCKED, content: 'kept', cover: null, nsfwLevel: 0 },
      { id: AT_XXX, content: 'kept', cover: 'cover-2', nsfwLevel: XXX },
    ]);
  });
});

// A cover is shown to others only when the shared image rule allows it; its uploader always sees it.
describe('announcement cover fields and scan state', () => {
  const STRANGER = 999;
  const SCANNED = { ingestion: 'Scanned', nsfwLevel: 1, blockedFor: null };
  const row = (
    id: number,
    cover: { ingestion: string; nsfwLevel: number; blockedFor: string | null }
  ) => ({
    id,
    metadata: {},
    cover: { id: 500 + id, url: `cover-${id}`, userId: AUTHOR, modelRestricted: false, ...cover },
    user: { id: AUTHOR, username: 'author' },
  });
  const CONTROL = 1;
  const LEVEL_32 = 2;
  const INGESTION = 3;
  const REASON = 4;

  beforeEach(() => {
    dbMock.dbRead.announcement.findMany.mockResolvedValue([
      row(CONTROL, SCANNED),
      row(LEVEL_32, { ...SCANNED, nsfwLevel: 32 }),
      row(INGESTION, { ...SCANNED, ingestion: 'Blocked' }),
      row(REASON, { ...SCANNED, ingestion: 'Error', blockedFor: 'moderated' }),
    ] as never);
  });

  const covers = (rows: { id: number; cover: { url: string } | null; nsfwLevel: number }[]) =>
    rows.map(({ id, cover, nsfwLevel }) => ({ id, cover: cover?.url ?? null, nsfwLevel }));

  it('is left out for another viewer on the profile read and the feed; the control keeps its cover', async () => {
    const expected = [
      { id: CONTROL, cover: 'cover-1', nsfwLevel: 1 },
      { id: LEVEL_32, cover: null, nsfwLevel: 0 },
      { id: INGESTION, cover: null, nsfwLevel: 0 },
      { id: REASON, cover: null, nsfwLevel: 0 },
    ];
    expect(
      covers(
        await getCreatorAnnouncements({
          servableLevels: allBrowsingLevelsFlag,
          userId: AUTHOR,
          viewerId: STRANGER,
        })
      )
    ).toEqual(expected);
    expect(
      covers(
        await getCreatorAnnouncements({ servableLevels: allBrowsingLevelsFlag, userId: AUTHOR })
      )
    ).toEqual(expected);
    expect(
      covers(
        (
          await getFollowedAnnouncements({
            servableLevels: allBrowsingLevelsFlag,
            userId: STRANGER,
          })
        ).items
      )
    ).toEqual(expected);
  });

  it('is kept for its uploader at a Blocked rating, not under a block, without the fields only the check reads', async () => {
    const rows = await getCreatorAnnouncements({
      servableLevels: allBrowsingLevelsFlag,
      userId: AUTHOR,
      viewerId: AUTHOR,
    });

    expect(covers(rows).map((r) => r.cover)).toEqual(['cover-1', 'cover-2', null, null]);
    for (const { cover } of rows.filter((r) => r.cover)) {
      expect(cover).not.toHaveProperty('ingestion');
      expect(cover).not.toHaveProperty('blockedFor');
    }
  });
});

// civitai/civitai#11411: a save hands the cover back as the read DTO does.
describe("a saved announcement's cover", () => {
  const MODERATOR = 7;
  const saved = async (
    needsReview: string,
    viewer: { userId: number; asOwner?: boolean; asModerator?: boolean }
  ) => {
    tx.announcement.create.mockResolvedValue({
      id: 55,
      cover: { id: 3, url: 'c', userId: AUTHOR, nsfwLevel: 1, blockedFor: null, needsReview },
    });
    return (await upsertCreatorAnnouncement({ ...validInput, ...viewer })).cover;
  };

  it('reaches its author on a session only as the owner-visible state', async () => {
    expect(await saved('minor', { userId: AUTHOR, asOwner: true })).toMatchObject({
      url: 'c',
      needsReview: 'review',
    });
    // Decision (civitai/civitai#12610): a csam hold is never handed back to its own author.
    expect(await saved('csam', { userId: AUTHOR, asOwner: true })).toBeNull();
  });

  it('is withheld from its author on a scoped key or app token while held', async () => {
    expect(await saved('csam', { userId: AUTHOR })).toBeNull();
  });

  it('reaches a moderator under a minor hold, raw, and never under a csam hold', async () => {
    const asModerator = { userId: MODERATOR, asModerator: true };
    expect(await saved('minor', asModerator)).toMatchObject({ url: 'c', needsReview: 'minor' });
    expect(await saved('csam', asModerator)).toBeNull();
  });

  it("refuses a moderator another user's image under a csam hold as their cover", async () => {
    vi.mocked(resolveCoverImageId).mockImplementationOnce(
      async ({ coverImage, assertOwnership }) => {
        await assertOwnership!((coverImage as { id: number }).id);
        return (coverImage as { id: number }).id;
      }
    );
    dbMock.dbRead.image.findUnique.mockResolvedValue({
      userId: AUTHOR,
      needsReview: 'csam',
    } as never);
    await expect(
      upsertCreatorAnnouncement({
        ...validInput,
        coverImage: { id: 3 } as never,
        userId: MODERATOR,
        isModerator: true,
        asModerator: true,
      })
    ).rejects.toThrow('Invalid cover image');
    expect(tx.announcement.create).not.toHaveBeenCalled();
  });
});
