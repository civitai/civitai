import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';

// Correctness tests for the SQL statement `updateUserProfile` emits for
// `creatorCardStatsPreferences`.
//
// The statement built its jsonb payload by splicing `JSON.stringify(creatorCardStatsPreferences)`
// into a single-quoted SQL string literal. `JSON.stringify` escapes `"` and `\` but NOT `'`, so a
// preference value holding an apostrophe closed the literal early and the statement stopped
// meaning what it says — the write failed instead of being stored, and the caller got a 500.
// `creatorCardStatsPreferences` is `z.array(z.string()).max(3)` on `userProfileUpdateSchema`, so
// the strings arrive at the statement exactly as the caller sent them.
//
// The statement is now a parameterised tagged template, so values are bound rather than pasted
// into the statement text. These tests assert both halves of that: the statement TEXT is pinned
// literally (so the function, the path and the `::jsonb` cast can't drift), and the user data
// appears only in the bound values.

const statements: { text: string; values: unknown[] }[] = [];

// Two call shapes reach the capture. The tagged template (`$executeRaw`…``) arrives as
// `(TemplateStringsArray, ...values)` — NOT a `Prisma.Sql` — and is rebuilt here into
// `$N`-placeholder text. A pre-built `Prisma.sql` passed as an argument arrives as an object
// exposing `.sql`/`.values`. The interpolating `$executeRawUnsafe` arrives as one finished
// string. All three reduce to the same {text, values} pair, so a statement can never go
// unrecorded and read as a pass.
const record = (first: any, rest: unknown[]) => {
  if (Array.isArray(first) && Array.isArray((first as { raw?: unknown }).raw)) {
    const text = (first as string[]).reduce(
      (acc: string, chunk: string, i: number) => acc + (i ? `$${i}` : '') + chunk,
      ''
    );
    statements.push({ text, values: rest });
  } else if (first && typeof first === 'object' && typeof first.sql === 'string') {
    statements.push({ text: first.sql, values: Array.isArray(first.values) ? first.values : [] });
  } else {
    statements.push({ text: String(first), values: rest });
  }
};

// The whole path is on the WRITE client: the profile read, the preferences `$executeRaw` and the
// links/profile `$transaction` all go through dbWrite (with `kysely-hot-reads-9` on, the read goes
// through kyselyWrite, also the primary). The one replica read on the path is the userStat lookup.
// The mock this replaces aliased dbRead and dbWrite to a single object, so a mis-attributed call
// could not have shown up.
const profileRow = { userId: 1, coverImage: null };

// 🔴 The transaction client stays a SEPARATE object rather than inheriting the canonical
// `$transaction` default, which hands the callback dbWrite itself. Measured, not assumed:
// switching the callback to `fn(mockDb)` reds all six cases on
// `Cannot read properties of undefined (reading 'coverImage')`, because the canonical mock has no
// default for `update` and the service reads the returned row. Keeping `tx` separate also keeps
// "written inside the transaction" distinguishable from "written directly", which is the reason
// the shared-mock recipe gives for not collapsing them.
const tx = {
  userLink: {
    deleteMany: vi.fn(async () => ({ count: 0 })),
    createMany: vi.fn(async () => ({ count: 0 })),
    updateMany: vi.fn(async () => ({ count: 0 })),
  },
  userProfile: {
    update: vi.fn(async () => profileRow),
    upsert: vi.fn(async () => ({ userId: 1 })),
  },
};

const mockDb = dbMock.dbWrite;

// Cover-image ingestion makes a blocking external call; the profile write doesn't depend on it.
vi.mock('~/server/services/image.service', () => ({
  enqueueImageIngestion: vi.fn(async () => undefined),
}));
// Keep the search-index queue (Redis) out of a unit test.
vi.mock('~/server/search-index', () => ({
  usersSearchIndex: { queueUpdate: vi.fn(async () => undefined) },
}));
// The profile-overview caches are Redis-backed and unused on this path.
vi.mock('~/server/redis/caches', () => ({
  getUserContentOverview: vi.fn(async () => ({})),
  getUserContentOverviewPublic: vi.fn(async () => ({})),
  getUserContentOverviewSfw: vi.fn(async () => ({})),
}));

import { imageUrlOwnersFake } from '~/server/services/__tests__/image-url-ownership.fake';
import { updateUserProfile } from '~/server/services/user-profile.service';

const USER_ID = 4242;

// Collapse the statement's indentation so the pin reads as one line. Whitespace between tokens
// is not what these tests are about; the function, the path, the cast and the placeholders are.
const normalize = (text: string) => text.replace(/\s+/g, ' ').trim();

// The statement this service must emit, pinned literally. Written from what the fix produces,
// not derived from it at runtime: `jsonb_set` (not a `||` merge), the `{creatorCardStatsPreferences}`
// path, `$1` cast to `::jsonb` (not `::text[]`), and `$2` for the id.
const EXPECTED_SQL =
  'UPDATE "User" SET "publicSettings" = jsonb_set( "publicSettings", ' +
  '\'{creatorCardStatsPreferences}\', $1::jsonb ) WHERE "id" = $2';

beforeEach(() => {
  vi.clearAllMocks();
  statements.length = 0;

  // Restated, not inherited. The canonical mock has no default for `$transaction`'s separate-tx
  // shape, none for `findUniqueOrThrow` beyond null (which `getUserWithProfile` would throw on),
  // and none for the raw-SQL capture — the seam these tests are entirely built out of.
  mockDb.$executeRaw.mockImplementation(async (first: any, ...rest: unknown[]) => {
    record(first, rest);
    return 1;
  });
  mockDb.$executeRawUnsafe.mockImplementation(async (first: any, ...rest: unknown[]) => {
    record(first, rest);
    return 1;
  });
  mockDb.$queryRaw.mockResolvedValue([]);
  mockDb.$transaction.mockImplementation(async (fn: (client: unknown) => Promise<unknown>) =>
    fn(tx)
  );
  mockDb.user.findUniqueOrThrow.mockResolvedValue({
    id: 1,
    meta: {},
    settings: {},
    publicSettings: {},
    cosmetics: [],
    profile: { userId: 1, message: null, coverImage: null },
  });
  mockDb.user.findUnique.mockResolvedValue({ id: 1 });
  dbMock.dbRead.userStat.findFirst.mockResolvedValue(null);
});

describe('updateUserProfile — the creator-card stats preferences statement', () => {
  it('preserves an apostrophe in a preference value', async () => {
    // A label a user can legitimately store through the profile edit modal.
    const preferences = ["Côte d'Ivoire downloads", 'thumbsUpCount'];

    await updateUserProfile({ userId: USER_ID, creatorCardStatsPreferences: preferences });

    expect(statements).toHaveLength(1);
    const [update] = statements;

    // The value must not appear in the statement text, where an apostrophe would close the
    // surrounding string literal and leave the statement unparseable.
    expect(update.text).not.toContain("d'Ivoire");
    // It must reach the database as a bound parameter instead, byte for byte.
    expect(update.values[0]).toBe(JSON.stringify(preferences));
  });

  it('emits the payload as a bound parameter cast to jsonb', async () => {
    await updateUserProfile({
      userId: USER_ID,
      creatorCardStatsPreferences: ['downloadCount'],
    });

    expect(statements).toHaveLength(1);
    // The whole statement, pinned: nothing user-supplied is inside it, the payload is `$1::jsonb`
    // rather than a quoted literal or another cast, and the target is still a `jsonb_set` of the
    // `{creatorCardStatsPreferences}` key rather than a wholesale column assignment.
    expect(normalize(statements[0].text)).toBe(EXPECTED_SQL);
  });

  it('binds the user id rather than pasting it into the statement', async () => {
    await updateUserProfile({ userId: USER_ID, creatorCardStatsPreferences: ['downloadCount'] });

    const [update] = statements;
    expect(update.values[1]).toBe(USER_ID);
    expect(update.text).not.toContain(String(USER_ID));
  });

  it('binds a value holding a quote, a backslash and a brace without altering it', async () => {
    const preferences = [`a'b"c\\d}e`];

    await updateUserProfile({ userId: USER_ID, creatorCardStatsPreferences: preferences });

    expect(statements).toHaveLength(1);
    const [update] = statements;
    expect(update.values[0]).toBe(JSON.stringify(preferences));
    expect(normalize(update.text)).toBe(EXPECTED_SQL);
  });

  it('sends all three preference entries in one bound payload', async () => {
    // `creatorCardStatsPreferences` is capped at 3 entries; each one must survive intact,
    // in order, including the apostrophe.
    const preferences = ["one's", 'two', 'three'];

    await updateUserProfile({ userId: USER_ID, creatorCardStatsPreferences: preferences });

    const [update] = statements;
    expect(update.values[0]).toBe('["one\'s","two","three"]');
    expect(update.values).toHaveLength(2);
  });

  it('emits no statement when no preferences are given', async () => {
    // Invariant guard, not a regression guard: this branch is unchanged by the fix.
    await updateUserProfile({ userId: USER_ID });

    expect(statements).toHaveLength(0);
  });
});

describe('updateUserProfile — a new cover image', () => {
  it('creates the cover row from client columns only', async () => {
    redisMock.redis.mGet.mockResolvedValue([String(USER_ID)] as never);
    await updateUserProfile({
      userId: USER_ID,
      coverImage: {
        url: '3f6c2b91-0d84-4a15-9e70-c2b8a4d15e33',
        type: 'image',
        width: 640,
        postId: 9_001,
        index: 2,
      } as never,
    });

    const { coverImage } = (tx.userProfile.update.mock.calls[0] as any[])[0].data;
    expect(coverImage.connectOrCreate.create).toMatchObject({
      url: '3f6c2b91-0d84-4a15-9e70-c2b8a4d15e33',
      width: 640,
      userId: USER_ID,
    });
    expect(coverImage.connectOrCreate.create).not.toHaveProperty('postId');
    expect(coverImage.connectOrCreate.create).not.toHaveProperty('index');
  });

  describe('whose url is owned by another user', () => {
    const KEY = '3f6c2b91-0d84-4a15-9e70-c2b8a4d15e33';
    const OTHER = 77;
    const cover = { url: KEY, type: 'image' } as never;

    for (const slot of ['coverImage', 'sfwCoverImage'] as const) {
      it(`refuses ${slot} before writing`, async () => {
        mockDb.$queryRaw.mockImplementation(imageUrlOwnersFake([{ url: KEY, userId: OTHER }]));

        await expect(
          updateUserProfile({
            userId: USER_ID,
            [slot]: cover,
            creatorCardStatsPreferences: ['downloadCount'],
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
        expect(tx.userProfile.update).not.toHaveBeenCalled();
        expect(statements).toHaveLength(0);
      });

      it(`leaves ${slot} unchecked when it names an existing image by id`, async () => {
        mockDb.$queryRaw.mockImplementation(imageUrlOwnersFake([{ url: KEY, userId: OTHER }]));

        await updateUserProfile({ userId: USER_ID, [slot]: { id: 5, url: KEY, type: 'image' } });
        expect(tx.userProfile.update).toHaveBeenCalled();
      });

      it(`writes ${slot} when the caller owns the url`, async () => {
        mockDb.$queryRaw.mockImplementation(imageUrlOwnersFake([{ url: KEY, userId: USER_ID }]));

        await updateUserProfile({ userId: USER_ID, [slot]: cover });
        expect(tx.userProfile.update).toHaveBeenCalled();
      });
    }
  });

  describe('whose key was issued to another user', () => {
    const KEY = '3f6c2b91-0d84-4a15-9e70-c2b8a4d15e33';
    const OTHER = 77;
    const cover = { url: KEY, type: 'image' } as never;
    beforeEach(() => {
      mockDb.$queryRaw.mockImplementation(imageUrlOwnersFake([]));
    });
    afterEach(() => redisMock.redis.mGet.mockReset());

    for (const slot of ['coverImage', 'sfwCoverImage'] as const) {
      it(`refuses ${slot} before writing`, async () => {
        redisMock.redis.mGet.mockResolvedValue([String(OTHER)] as never);

        await expect(
          updateUserProfile({
            userId: USER_ID,
            sessionUserId: USER_ID,
            [slot]: cover,
            creatorCardStatsPreferences: ['downloadCount'],
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
        expect(tx.userProfile.update).not.toHaveBeenCalled();
        expect(statements).toHaveLength(0);
      });

      it(`writes ${slot} when that user saved it for the profile`, async () => {
        redisMock.redis.mGet.mockResolvedValue([String(OTHER)] as never);

        await updateUserProfile({ userId: USER_ID, sessionUserId: OTHER, [slot]: cover });
        expect(tx.userProfile.update).toHaveBeenCalled();
      });
    }
  });
});

describe('updateUserProfile — a stored cover whose block refuses its owner the media', () => {
  const save = (asModerator = false) =>
    updateUserProfile({
      userId: USER_ID,
      sessionUserId: USER_ID,
      asModerator,
      bio: 'new bio',
      // What the edit form sends back for a cover its read withheld.
      coverImage: null,
      sfwCoverImage: null,
    } as never);
  const written = () => (tx.userProfile.update.mock.calls[0] as any[])[0].data;

  it.each(['tos', 'moderated'])('is kept by a bio-only save (blocked for %s)', async (reason) => {
    mockDb.userProfile.findUnique.mockResolvedValue({
      coverImage: { ingestion: 'Blocked', blockedFor: reason },
      sfwCoverImage: { ingestion: 'Blocked', blockedFor: reason },
    } as never);
    await save();

    expect(written().coverImage).toBeUndefined();
    expect(written().sfwCoverImage).toBeUndefined();
    expect(written().bio).toBe('new bio');
  });

  it('is cleared by a moderator, whose read showed it', async () => {
    mockDb.userProfile.findUnique.mockResolvedValue({
      coverImage: { ingestion: 'Blocked', blockedFor: 'tos' },
      sfwCoverImage: null,
    } as never);
    await save(true);

    expect(written().coverImage).toEqual({ disconnect: true });
  });

  it('is cleared when the cover was one the owner could see (control)', async () => {
    mockDb.userProfile.findUnique.mockResolvedValue({
      coverImage: { ingestion: 'Scanned', blockedFor: null },
      sfwCoverImage: { ingestion: 'Blocked', blockedFor: 'AiNotVerified' },
    } as never);
    await save();

    expect(written().coverImage).toEqual({ disconnect: true });
    expect(written().sfwCoverImage).toEqual({ disconnect: true });
  });
});

describe('updateUserProfile — a stored page background whose block refuses its owner the media', () => {
  const save = () =>
    updateUserProfile({
      userId: USER_ID,
      sessionUserId: USER_ID,
      profileRedesign: true,
      bio: 'new bio',
      // What the redesign's form sends back for a background its read withheld.
      backgroundImage: null,
      sfwBackgroundImage: null,
    } as never);
  const written = () => (tx.userProfile.update.mock.calls[0] as any[])[0].data;

  it('is kept by a bio-only save', async () => {
    mockDb.userProfile.findUnique.mockResolvedValue({
      backgroundImage: { ingestion: 'Blocked', blockedFor: 'tos' },
      sfwBackgroundImage: { ingestion: 'Blocked', blockedFor: 'moderated' },
    } as never);
    await save();

    expect(written().backgroundImage).toBeUndefined();
    expect(written().sfwBackgroundImage).toBeUndefined();
    expect(written().bio).toBe('new bio');
  });

  it('is cleared when it was one the owner could see (control)', async () => {
    mockDb.userProfile.findUnique.mockResolvedValue({
      backgroundImage: { ingestion: 'Scanned', blockedFor: null },
      sfwBackgroundImage: null,
    } as never);
    await save();

    expect(written().backgroundImage).toEqual({ disconnect: true });
  });
});

describe('updateUserProfile — links', () => {
  it('updates an existing link only on the profile being saved', async () => {
    await updateUserProfile({
      userId: USER_ID,
      socialLinks: [{ id: 990300001, url: 'https://example.invalid/a', type: 'Social' }],
    } as never);

    expect(tx.userLink.updateMany).toHaveBeenCalledTimes(1);
    expect(tx.userLink.updateMany).toHaveBeenCalledWith({
      where: { id: 990300001, userId: USER_ID },
      data: expect.objectContaining({ userId: USER_ID, url: 'https://example.invalid/a' }),
    });
  });
});

// The redesigned customizer can no longer edit the legacy announcement, only remove it, and the
// profile keeps rendering it until it is migrated: this save is the owner's only way to take it down.
describe('updateUserProfile — removing the legacy profile announcement', () => {
  const addedAt = new Date('2026-01-01T00:00:00Z');
  const written = () => (tx.userProfile.update.mock.calls[0] as any[])[0].data;

  beforeEach(() => {
    mockDb.user.findUniqueOrThrow.mockResolvedValue({
      id: USER_ID,
      meta: {},
      settings: {},
      publicSettings: {},
      cosmetics: [],
      profile: {
        userId: USER_ID,
        message: 'old banner',
        messageAddedAt: addedAt,
        sfwMessage: 'old sfw banner',
        sfwMessageAddedAt: addedAt,
        coverImage: null,
      },
    });
  });

  it('nulls both variants and both stamps', async () => {
    await updateUserProfile({
      userId: USER_ID,
      sessionUserId: USER_ID,
      message: null,
      sfwMessage: null,
    } as never);

    expect(written()).toMatchObject({
      message: null,
      messageAddedAt: null,
      sfwMessage: null,
      sfwMessageAddedAt: null,
    });
  });

  it('leaves the announcement and its stamps alone when the save omits it (control)', async () => {
    await updateUserProfile({ userId: USER_ID, sessionUserId: USER_ID, bio: 'b' } as never);

    expect(written().message).toBeUndefined();
    expect(written().messageAddedAt).toBeUndefined();
    expect(written().sfwMessage).toBeUndefined();
    expect(written().sfwMessageAddedAt).toBeUndefined();
  });
});

describe("updateUserProfile — civitai.com's own colours", () => {
  const written = () => (tx.userProfile.update.mock.calls[0] as any[])[0].data;

  it('stores colours only, dropping a reaction boxes opacity a pre-fix row round-trips', async () => {
    const sfwPageTheme = { dark: { color: '#445566' }, reactions: { opacity: 90 } };
    mockDb.userProfile.findUnique.mockResolvedValue({
      backgroundImageId: null,
      sfwBackgroundImageId: null,
      pageTheme: null,
      sfwPageTheme,
    });

    await updateUserProfile({
      userId: USER_ID,
      sessionUserId: USER_ID,
      profileRedesign: true,
      sfwPageTheme,
    } as never);

    expect(written().sfwPageTheme).toEqual({ dark: { color: '#445566' } });
  });
});
