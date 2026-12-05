import { describe, it, expect, vi, beforeEach } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

// A creator can store an SFW override for their cover image, announcement and bio.
// The override is shown ONLY on the green domain (civitai.com); every other host keeps
// the default profile. These tests pin the two halves that matter:
//
//   1. Resolution — which stored value ends up in `profile.bio`/`message`/`coverImage`
//      for a given domain, including the per-field fallback (an override set for the bio
//      alone must not drag the announcement along) and the deliberate-blank case
//      (an empty override means "show nothing here on .com", not "inherit").
//   2. Containment — a visitor on the green domain must never RECEIVE the mature copy it
//      is being shown instead of. Hiding it in the UI is not enough; it must not be in
//      the payload at all. Only the owner (and moderators), who need both sides to edit
//      them, get the `default*`/`sfw*` pair.

// `getUserWithProfile` reads the user through the WRITE client on purpose — it may have to create
// the profile row, so it must not read a stale replica (`const dbClient = tx ?? dbWrite`,
// user-profile.service.ts:86, used at :93 and :196). The one read that does go to the replica is
// the stat lookup at :110. The mock this replaces aliased dbRead and dbWrite to a single object, so
// it could not have told the two apart; the canonical mock keeps them distinct.
const userFindUniqueOrThrow = dbMock.dbWrite.user.findUniqueOrThrow;
const userProfileUpsert = dbMock.dbWrite.userProfile.upsert;
const userStatFindFirst = dbMock.dbRead.userStat.findFirst;
// Redis-backed; unused on the read path under test.
vi.mock('~/server/redis/caches', () => ({
  getUserContentOverview: vi.fn(async () => ({})),
  getUserContentOverviewPublic: vi.fn(async () => ({})),
  getUserContentOverviewSfw: vi.fn(async () => ({})),
}));
vi.mock('~/server/search-index', () => ({
  usersSearchIndex: { queueUpdate: vi.fn(async () => undefined) },
}));
vi.mock('~/server/services/image.service', () => ({
  enqueueImageIngestion: vi.fn(async () => undefined),
}));

import { getUserWithProfile } from '~/server/services/user-profile.service';

const USER_ID = 77;

const image = (id: number) => ({
  id,
  url: `image-${id}`,
  name: null,
  type: 'image',
  needsReview: null,
  ingestion: 'Scanned',
  meta: null,
  metadata: {},
  tags: [],
});

const MATURE = {
  bio: 'mature bio',
  message: 'mature announcement',
  messageAddedAt: new Date('2026-01-01T00:00:00Z'),
  coverImageId: 1,
  coverImage: image(1),
};

const SFW = {
  sfwBio: 'sfw bio',
  sfwMessage: 'sfw announcement',
  sfwMessageAddedAt: new Date('2026-02-02T00:00:00Z'),
  sfwCoverImageId: 2,
  sfwCoverImage: image(2),
};

function setProfile(
  overrides: Record<string, unknown> = {},
  userOverrides: Record<string, unknown> = {}
) {
  userFindUniqueOrThrow.mockResolvedValue({
    ...userOverrides,
    id: USER_ID,
    username: 'creator',
    meta: {},
    settings: {},
    publicSettings: {},
    cosmetics: [],
    profile: {
      userId: USER_ID,
      privacySettings: {},
      profileSectionsSettings: [],
      showcaseItems: [],
      location: null,
      nsfw: false,
      ...MATURE,
      ...SFW,
      ...overrides,
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  // Restated rather than inherited. `findFirst` happens to share the canonical null default, but
  // `upsert` has none — it returns undefined — and the profile-creation branch reads what it
  // returns. This path does not enter that branch (the fixture already carries a profile row), so
  // pinning both here keeps the file honest about what it hands the service either way.
  userStatFindFirst.mockResolvedValue(null);
  userProfileUpsert.mockResolvedValue({ userId: 1 });
  setProfile();
});

describe('getUserWithProfile — SFW (civitai.com) profile overrides', () => {
  it('serves the override on the green domain', async () => {
    const { profile } = await getUserWithProfile({ id: USER_ID, domain: 'green' });

    expect(profile.bio).toBe('sfw bio');
    expect(profile.message).toBe('sfw announcement');
    expect(profile.messageAddedAt).toEqual(SFW.sfwMessageAddedAt);
    expect(profile.coverImageId).toBe(2);
    expect(profile.coverImage?.id).toBe(2);
  });

  it.each(['blue', 'red'] as const)(
    'serves the default profile on the %s domain',
    async (color) => {
      const { profile } = await getUserWithProfile({ id: USER_ID, domain: color });

      expect(profile.bio).toBe('mature bio');
      expect(profile.message).toBe('mature announcement');
      expect(profile.messageAddedAt).toEqual(MATURE.messageAddedAt);
      expect(profile.coverImageId).toBe(1);
      expect(profile.coverImage?.id).toBe(1);
    }
  );

  it('serves the default profile when the domain is unknown', async () => {
    // Fail toward the creator's own profile rather than an override they may not have set.
    const { profile } = await getUserWithProfile({ id: USER_ID });

    expect(profile.bio).toBe('mature bio');
    expect(profile.coverImage?.id).toBe(1);
  });

  it('falls back per field — an override on one field leaves the others alone', async () => {
    setProfile({ sfwMessage: null, sfwMessageAddedAt: null, sfwCoverImageId: null });

    const { profile } = await getUserWithProfile({ id: USER_ID, domain: 'green' });

    expect(profile.bio).toBe('sfw bio');
    expect(profile.message).toBe('mature announcement');
    expect(profile.messageAddedAt).toEqual(MATURE.messageAddedAt);
    expect(profile.coverImage?.id).toBe(1);
  });

  it('treats an empty override as a deliberate blank, not as "inherit"', async () => {
    // The only way to say "no announcement/bio at all on .com" — `null` already means inherit.
    setProfile({ sfwMessage: '', sfwBio: '' });

    const { profile } = await getUserWithProfile({ id: USER_ID, domain: 'green' });

    expect(profile.message).toBe('');
    expect(profile.bio).toBe('');
  });

  it('never sends the mature copy to a visitor on the green domain', async () => {
    const { profile } = await getUserWithProfile({ id: USER_ID, domain: 'green' });

    // Not merely unrendered — absent. Anything else leaks the bio the creator split out.
    expect(JSON.stringify(profile)).not.toContain('mature');
    expect(profile.defaultBio).toBeNull();
    expect(profile.defaultMessage).toBeNull();
    expect(profile.defaultCoverImage).toBeNull();
  });

  it('never sends the override to a visitor on a non-green domain', async () => {
    const { profile } = await getUserWithProfile({ id: USER_ID, domain: 'red' });

    // Key names carry the `sfw` prefix; the VALUES are what must be absent.
    const serialized = JSON.stringify(profile);
    expect(serialized).not.toContain('sfw bio');
    expect(serialized).not.toContain('sfw announcement');
    expect(serialized).not.toContain('image-2');
    expect(profile.sfwBio).toBeNull();
    expect(profile.sfwMessage).toBeNull();
    expect(profile.sfwCoverImage).toBeNull();
  });

  it.each([
    ['the owner', { sessionUserId: USER_ID }],
    ['a moderator', { isModerator: true }],
  ])('gives %s both stored variants so the editor can write either one', async (_label, actor) => {
    const { profile } = await getUserWithProfile({ id: USER_ID, domain: 'green', ...actor });

    // Display still resolves to the override…
    expect(profile.bio).toBe('sfw bio');
    // …but both sides are addressable, and `default*` is the unresolved copy — the editor
    // binds to it, so saving on .com cannot write the override back over the default.
    expect(profile.defaultBio).toBe('mature bio');
    expect(profile.defaultMessage).toBe('mature announcement');
    expect(profile.defaultCoverImage?.id).toBe(1);
    expect(profile.sfwBio).toBe('sfw bio');
    expect(profile.sfwMessage).toBe('sfw announcement');
    expect(profile.sfwCoverImage?.id).toBe(2);
  });

  it('withholds an override cover image that is pending moderation from visitors', async () => {
    setProfile({ sfwCoverImage: { ...image(2), needsReview: 'minor' } });

    const visitor = await getUserWithProfile({ id: USER_ID, domain: 'green' });
    expect(visitor.profile.coverImage).toBeNull();

    // The owner still sees their own, exactly as with the default cover image.
    const owner = await getUserWithProfile({
      id: USER_ID,
      domain: 'green',
      sessionUserId: USER_ID,
    });
    expect(owner.profile.coverImage?.id).toBe(2);
  });
});

describe('getUserWithProfile — showcase sections hidden on a site', () => {
  const section = (id: string, hiddenOn?: number) => ({
    id,
    type: 'Model',
    title: id,
    items: [1],
    ...(hiddenOn !== undefined && { hiddenOn }),
  });
  beforeEach(() =>
    setProfile({
      showcaseSections: [
        section('everywhere'),
        section('notRed', 2),
        section('notCom', 1),
        section('nowhere', 3),
      ],
    })
  );
  const ids = async (args: Parameters<typeof getUserWithProfile>[0]) =>
    (await getUserWithProfile(args)).profile.showcaseSections.map((s) => s.id);

  // civitai.red resolves to blue: it is blue's primary host.
  it.each(['blue', 'red'] as const)(
    'drops a section hidden on .red for a visitor on %s',
    async (color) => {
      expect(await ids({ id: USER_ID, domain: color, sessionUserId: 5 })).toEqual([
        'everywhere',
        'notCom',
      ]);
    }
  );

  it("drops a hidden section's placement row too", async () => {
    setProfile({
      showcaseSections: [section('notRed', 2)],
      profileSectionsSettings: [
        { key: 'custom:notRed', enabled: true },
        { key: 'showcase', enabled: true },
      ],
    });
    const { profile } = await getUserWithProfile({ id: USER_ID, domain: 'blue', sessionUserId: 5 });
    expect(profile.profileSectionsSettings.map((s) => s.key)).toEqual(['showcase']);
  });

  it('drops a section hidden on .com for a visitor on green', async () => {
    expect(await ids({ id: USER_ID, domain: 'green', sessionUserId: 5 })).toEqual([
      'everywhere',
      'notRed',
    ]);
  });

  it('keeps every section for the owner and for a moderator', async () => {
    const all = ['everywhere', 'notRed', 'notCom', 'nowhere'];
    expect(await ids({ id: USER_ID, domain: 'red', sessionUserId: USER_ID })).toEqual(all);
    expect(await ids({ id: USER_ID, domain: 'red', sessionUserId: 5, isModerator: true })).toEqual(
      all
    );
  });
});

describe('getUserWithProfile — an unbanned user', () => {
  it('serves the announcement, bio, location and cover image to a visitor', async () => {
    setProfile({ location: 'somewhere' }, { bannedAt: null });
    const { profile } = await getUserWithProfile({ id: USER_ID, domain: 'blue', sessionUserId: 5 });

    expect(profile.message).toBe('mature announcement');
    expect(profile.bio).toBe('mature bio');
    expect(profile.location).toBe('somewhere');
    expect(profile.coverImage?.id).toBe(1);
  });
});

// banned-profile policy: a banned account's profile text and announcements are hidden from everyone but the owner and moderators; their media stays.
describe('getUserWithProfile — a banned user', () => {
  beforeEach(() =>
    setProfile({ location: 'somewhere' }, { bannedAt: new Date('2026-03-03T00:00:00Z') })
  );

  it.each(['green', 'blue'] as const)(
    'withholds the announcement, bio, location and cover image from a visitor on %s',
    async (domain) => {
      const { profile } = await getUserWithProfile({ id: USER_ID, domain, sessionUserId: 5 });

      expect(profile.message).toBeNull();
      expect(profile.messageAddedAt).toBeNull();
      expect(profile.location).toBeNull();
      expect(profile.bio).toBeNull();
      expect(profile.coverImageId).toBeNull();
      expect(profile.coverImage).toBeNull();
    }
  );

  it.each([
    ['the owner', { sessionUserId: USER_ID }],
    ['a moderator', { sessionUserId: 5, isModerator: true }],
  ])('still serves them to %s', async (_label, actor) => {
    const { profile } = await getUserWithProfile({ id: USER_ID, domain: 'blue', ...actor });

    expect(profile.message).toBe('mature announcement');
    expect(profile.bio).toBe('mature bio');
    expect(profile.location).toBe('somewhere');
    expect(profile.coverImage?.id).toBe(1);
  });
});
