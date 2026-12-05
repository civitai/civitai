import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { NsfwLevel } from '~/server/common/enums';
import { dealCopyCheckFor } from '~/server/services/__tests__/deal-file-copy.fake';

/**
 * The redesign's members-only page customisation: who may set it, what a visitor is shown, and
 * "Set as background". Membership is the owner's hub session tier, so these answer from it.
 * Members-only is the profile redesign's decision (#9693).
 * Who sees an image's review and block state: docs/features/image-rating.md, "Who can see it".
 */

// The hub's by-id read, per user, so a check against the viewer instead of the owner reads the wrong tier.
let tier: string | null;
let visitorTier: string;
vi.mock('@civitai/auth', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  createSessionClient: () => ({
    getSessionUserById: async (id: number) => ({ id, tier: id === OWNER ? tier : visitorTier }),
  }),
}));

const {
  assertPageCustomizationAllowed,
  getProfileAbout,
  getProfileCustomization,
  setProfileBackground,
} = await import('~/server/services/profile-customization.service');

const OWNER = 5;
const VISITOR = 6;

const scannedImage = (nsfwLevel: number, over: Record<string, unknown> = {}) => ({
  id: 70,
  url: 'bg.jpg',
  type: 'image',
  hash: 'h',
  width: 1,
  height: 1,
  nsfwLevel,
  ingestion: 'Scanned',
  needsReview: null,
  modelRestricted: false,
  ...over,
});

beforeEach(() => {
  vi.clearAllMocks();
  tier = null;
  visitorTier = 'free';
  dbMock.dbWrite.userProfile.findUnique.mockResolvedValue({
    backgroundImageId: null,
    sfwBackgroundImageId: null,
    pageTheme: null,
  } as never);
});

describe('assertPageCustomizationAllowed', () => {
  const save = (input: Record<string, unknown>, profileRedesign = true) =>
    assertPageCustomizationAllowed({ userId: OWNER, profileRedesign, ...input });

  it('refuses a non-member setting a colour, opacity or background', async () => {
    await expect(save({ pageTheme: { dark: { color: '#112233' } } })).rejects.toThrow(
      /for members/
    );
    await expect(save({ backgroundImage: { url: 'new.jpg' } })).rejects.toThrow(/for members/);
  });

  it("treats civitai.com's own colours as members-only too", async () => {
    await expect(save({ sfwPageTheme: { dark: { color: '#112233' } } })).rejects.toThrow(
      /for members/
    );
    await expect(save({ sfwPageTheme: null })).resolves.toBeUndefined();
  });

  it('treats the sidebar colour as members-only too', async () => {
    await expect(save({ pageTheme: { sidebar: { color: '#1b2a4a' } } })).rejects.toThrow(
      /for members/
    );
  });

  it('treats the reaction boxes opacity as members-only too, but lets a lapsed member keep theirs', async () => {
    await expect(save({ pageTheme: { reactions: { opacity: 70 } } })).rejects.toThrow(
      /for members/
    );
    dbMock.dbWrite.userProfile.findUnique.mockResolvedValue({
      backgroundImageId: null,
      sfwBackgroundImageId: null,
      pageTheme: { reactions: { opacity: 70 } },
    } as never);
    await expect(save({ pageTheme: { reactions: { opacity: 70 } } })).resolves.toBeUndefined();
    await expect(save({ pageTheme: { reactions: { opacity: 50 } } })).rejects.toThrow(
      /for members/
    );
  });

  it('treats the light-mode colour and opacity as members-only too', async () => {
    await expect(save({ pageTheme: { light: { color: '#f3ead7', opacity: 90 } } })).rejects.toThrow(
      /for members/
    );
  });

  it('lets a member set them', async () => {
    tier = 'silver';
    await expect(
      save({ pageTheme: { dark: { color: '#112233', opacity: 70 } } })
    ).resolves.toBeUndefined();
  });

  it('does not count the free tier as a membership', async () => {
    tier = 'free';
    await expect(save({ pageTheme: { dark: { color: '#112233', opacity: 70 } } })).rejects.toThrow(
      /for members/
    );
  });

  it('lets a lapsed member re-save the values they already have, and clear them', async () => {
    dbMock.dbWrite.userProfile.findUnique.mockResolvedValue({
      backgroundImageId: 70,
      sfwBackgroundImageId: null,
      pageTheme: { dark: { color: '#112233', opacity: 70 } },
    } as never);
    await expect(
      save({
        pageTheme: { dark: { color: '#112233', opacity: 70 } },
        backgroundImage: { id: 70, url: 'bg.jpg' },
      })
    ).resolves.toBeUndefined();
    await expect(save({ pageTheme: null, backgroundImage: null })).resolves.toBeUndefined();
    // Only the opacity changes: still a new setting.
    await expect(save({ pageTheme: { dark: { color: '#112233', opacity: 90 } } })).rejects.toThrow(
      /for members/
    );
    await expect(save({ pageTheme: { dark: { color: '#445566', opacity: 70 } } })).rejects.toThrow(
      /for members/
    );
  });

  it('refuses any redesign field without the flag, and passes a save that touches none', async () => {
    tier = 'gold';
    await expect(save({ about: '<p>hi</p>' }, false)).rejects.toThrow(/not available/);
    await expect(save({}, false)).resolves.toBeUndefined();
  });
});

describe('getProfileCustomization', () => {
  // Visitors read the replica, the owner the primary; both answer from the same row here.
  const stored = (over: Record<string, unknown> = {}) => {
    const row = {
      backgroundImageId: 70,
      sfwBackgroundImageId: null,
      pageTheme: { dark: { color: '#112233', opacity: 70 } },
      backgroundImage: scannedImage(NsfwLevel.PG),
      sfwBackgroundImage: null,
      ...over,
    };
    dbMock.dbRead.userProfile.findUnique.mockResolvedValue(row as never);
    dbMock.dbWrite.userProfile.findUnique.mockResolvedValue(row as never);
  };

  it("shows a member's background and colours to a visitor", async () => {
    tier = 'gold';
    stored();
    const result = await getProfileCustomization({ userId: OWNER, viewerId: VISITOR });
    expect(result).toMatchObject({
      background: { id: 70 },
      pageTheme: { dark: { color: '#112233', opacity: 70 } },
    });
    expect(result.stored).toBeNull();
  });

  it("gates on the owner's membership, not the visitor's: hides a free owner's values from a member visitor", async () => {
    tier = 'free';
    visitorTier = 'gold';
    stored();
    const result = await getProfileCustomization({ userId: OWNER, viewerId: VISITOR });
    expect(result).toMatchObject({ background: null, pageTheme: null });
  });

  it('returns the light-mode pair beside the dark one', async () => {
    tier = 'gold';
    stored({
      pageTheme: {
        dark: { color: '#112233', opacity: 70 },
        light: { color: '#f3ead7', opacity: 90 },
      },
    });
    const result = await getProfileCustomization({ userId: OWNER, viewerId: VISITOR });
    expect(result.pageTheme).toEqual({
      dark: { color: '#112233', opacity: 70 },
      light: { color: '#f3ead7', opacity: 90 },
    });
  });

  it('returns a sidebar colour set on its own, to visitors and to the owner to edit', async () => {
    tier = 'gold';
    stored({
      backgroundImageId: null,
      backgroundImage: null,
      pageTheme: { sidebar: { color: '#1b2a4a' } },
    });
    const visitor = await getProfileCustomization({ userId: OWNER, viewerId: VISITOR });
    expect(visitor.pageTheme).toEqual({ sidebar: { color: '#1b2a4a' } });
    const owner = await getProfileCustomization({ userId: OWNER, viewerId: OWNER });
    expect(owner.stored?.pageTheme).toEqual({ sidebar: { color: '#1b2a4a' } });
  });

  it('returns a reaction boxes opacity set on its own, to visitors and to the owner to edit', async () => {
    tier = 'gold';
    stored({
      backgroundImageId: null,
      backgroundImage: null,
      pageTheme: { reactions: { opacity: 60 } },
    });
    const visitor = await getProfileCustomization({ userId: OWNER, viewerId: VISITOR });
    expect(visitor.pageTheme).toEqual({ reactions: { opacity: 60 } });
    const owner = await getProfileCustomization({ userId: OWNER, viewerId: OWNER });
    expect(owner.stored?.pageTheme).toEqual({ reactions: { opacity: 60 } });
  });

  it("keeps the every-site reaction boxes opacity under civitai.com's own colours", async () => {
    tier = 'gold';
    stored({
      pageTheme: { dark: { color: '#112233' }, reactions: { opacity: 60 } },
      sfwPageTheme: { dark: { color: '#445566' }, reactions: { opacity: 90 } },
    });
    expect((await getProfileCustomization({ userId: OWNER, domain: 'green' })).pageTheme).toEqual({
      dark: { color: '#445566' },
      reactions: { opacity: 60 },
    });

    stored({
      pageTheme: { dark: { color: '#112233' } },
      sfwPageTheme: { dark: { color: '#445566' }, reactions: { opacity: 90 } },
    });
    expect((await getProfileCustomization({ userId: OWNER, domain: 'green' })).pageTheme).toEqual({
      dark: { color: '#445566' },
    });
  });

  it('ignores a stored theme that is not the allowed shape', async () => {
    tier = 'gold';
    stored({
      backgroundImageId: null,
      backgroundImage: null,
      pageTheme: { dark: { color: 'red' } },
    });
    const result = await getProfileCustomization({ userId: OWNER, viewerId: VISITOR });
    expect(result.pageTheme).toBeNull();
  });

  it('hides them while the owner is not a member, but keeps them for the owner to edit', async () => {
    stored();
    const visitor = await getProfileCustomization({ userId: OWNER, viewerId: VISITOR });
    expect(visitor).toMatchObject({ background: null, pageTheme: null });
    const owner = await getProfileCustomization({ userId: OWNER, viewerId: OWNER });
    expect(owner.background).toBeNull();
    expect(owner.stored).toMatchObject({ pageTheme: { dark: { color: '#112233', opacity: 70 } } });
  });

  it('hides them when the membership lookup fails', async () => {
    stored();
    dbMock.dbWrite.customerSubscription.findMany.mockRejectedValue(new Error('down'));
    const result = await getProfileCustomization({ userId: OWNER, viewerId: VISITOR });
    expect(result.pageTheme).toBeNull();
  });

  it('never sends a mature background on civitai.com, even to its owner', async () => {
    tier = 'gold';
    stored({ backgroundImage: scannedImage(NsfwLevel.R) });
    for (const viewerId of [VISITOR, OWNER]) {
      const result = await getProfileCustomization({ userId: OWNER, viewerId, domain: 'green' });
      expect(result.background).toBeNull();
    }
    const red = await getProfileCustomization({
      userId: OWNER,
      viewerId: VISITOR,
      domain: 'red',
      browsingLevel: NsfwLevel.PG | NsfwLevel.R,
    });
    expect(red.background).toMatchObject({ id: 70 });
  });

  it("does not send a background outside the visitor's browsing level", async () => {
    tier = 'gold';
    stored({ backgroundImage: scannedImage(NsfwLevel.R) });
    const sfwVisitor = await getProfileCustomization({
      userId: OWNER,
      viewerId: VISITOR,
      domain: 'red',
      browsingLevel: NsfwLevel.PG,
    });
    expect(sfwVisitor.background).toBeNull();
    // Logged out, with no level sent, it is the public level.
    expect((await getProfileCustomization({ userId: OWNER, domain: 'red' })).background).toBeNull();
    const owner = await getProfileCustomization({
      userId: OWNER,
      viewerId: OWNER,
      domain: 'red',
      browsingLevel: NsfwLevel.PG,
    });
    expect(owner.background).toMatchObject({ id: 70 });
  });

  it('uses the civitai.com override there', async () => {
    tier = 'gold';
    stored({
      sfwBackgroundImageId: 71,
      sfwBackgroundImage: scannedImage(NsfwLevel.PG, { id: 71 }),
    });
    const result = await getProfileCustomization({ userId: OWNER, domain: 'green' });
    expect(result.background).toMatchObject({ id: 71 });
  });

  it("uses civitai.com's own colours there and the main ones elsewhere, falling back when unset", async () => {
    tier = 'gold';
    stored({ sfwPageTheme: { dark: { color: '#445566' }, sidebar: { color: '#1b2a4a' } } });
    expect((await getProfileCustomization({ userId: OWNER, domain: 'green' })).pageTheme).toEqual({
      dark: { color: '#445566' },
      sidebar: { color: '#1b2a4a' },
    });
    expect((await getProfileCustomization({ userId: OWNER, domain: 'red' })).pageTheme).toEqual({
      dark: { color: '#112233', opacity: 70 },
    });
    const owner = await getProfileCustomization({ userId: OWNER, viewerId: OWNER, domain: 'red' });
    expect(owner.stored?.sfwPageTheme).toEqual({
      dark: { color: '#445566' },
      sidebar: { color: '#1b2a4a' },
    });

    stored();
    expect((await getProfileCustomization({ userId: OWNER, domain: 'green' })).pageTheme).toEqual({
      dark: { color: '#112233', opacity: 70 },
    });
  });

  it('does not serve its owner a background under a safety block, on the page or in the editor', async () => {
    tier = 'gold';
    stored({
      backgroundImage: scannedImage(NsfwLevel.PG, { ingestion: 'Blocked', blockedFor: 'tos' }),
    });
    const owner = await getProfileCustomization({ userId: OWNER, viewerId: OWNER });
    expect(owner.background).toBeNull();
    expect(owner.stored?.backgroundImage).toBeNull();
    const moderator = await getProfileCustomization({
      userId: OWNER,
      viewerId: OWNER,
      isModerator: true,
    });
    expect(moderator.background).toMatchObject({ id: 70 });
  });

  it('🔴 tells its owner only that a background is held for review, not why', async () => {
    tier = 'gold';
    stored({ backgroundImage: scannedImage(NsfwLevel.PG, { needsReview: 'poi' }) });
    const owner = await getProfileCustomization({ userId: OWNER, viewerId: OWNER });
    expect(owner.background).toMatchObject({ id: 70, needsReview: 'review' });
    expect(owner.stored?.backgroundImage).toMatchObject({ id: 70, needsReview: 'review' });
    const moderator = await getProfileCustomization({
      userId: OWNER,
      viewerId: OWNER,
      isModerator: true,
    });
    expect(moderator.background).toMatchObject({ id: 70, needsReview: 'poi' });
  });

  it('withholds an unscanned background from visitors but not from its owner', async () => {
    tier = 'gold';
    stored({ backgroundImage: scannedImage(NsfwLevel.PG, { ingestion: 'Pending' }) });
    expect(
      (await getProfileCustomization({ userId: OWNER, viewerId: VISITOR })).background
    ).toBeNull();
    expect(
      (await getProfileCustomization({ userId: OWNER, viewerId: OWNER })).background
    ).toMatchObject({ id: 70 });
  });
});

describe("the customizer's stored values", () => {
  it("withhold a restricted background from a moderator editing someone else's profile", async () => {
    const restricted = scannedImage(NsfwLevel.R, { modelRestricted: true });
    const row = {
      backgroundImageId: 70,
      sfwBackgroundImageId: null,
      pageTheme: null,
      backgroundImage: restricted,
      sfwBackgroundImage: null,
    };
    dbMock.dbRead.userProfile.findUnique.mockResolvedValue(row as never);
    dbMock.dbWrite.userProfile.findUnique.mockResolvedValue(row as never);
    const moderator = await getProfileCustomization({
      userId: OWNER,
      viewerId: VISITOR,
      isModerator: true,
    });
    expect(moderator.stored?.backgroundImage).toBeNull();
    const owner = await getProfileCustomization({ userId: OWNER, viewerId: OWNER });
    expect(owner.stored?.backgroundImage).toMatchObject({ id: 70 });
  });
});

describe('setProfileBackground', () => {
  it("refuses another user's image, also for a moderator, and writes nothing", async () => {
    tier = 'gold';
    dbMock.dbRead.user.findUnique.mockResolvedValue({ isModerator: true } as never);
    dbMock.dbRead.image.findUnique.mockResolvedValue({ userId: VISITOR } as never);
    await expect(setProfileBackground({ userId: OWNER, imageId: 70 })).rejects.toThrow(
      /not found/i
    );
    expect(dbMock.dbWrite.userProfile.upsert).not.toHaveBeenCalled();
  });

  it("sets the owner's own image, as the civitai.com override on civitai.com", async () => {
    tier = 'gold';
    dbMock.dbRead.image.findUnique.mockResolvedValue({ userId: OWNER } as never);
    await setProfileBackground({ userId: OWNER, imageId: 70, domain: 'green' });
    expect(dbMock.dbWrite.userProfile.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { sfwBackgroundImageId: 70 } })
    );
  });

  it("refuses the owner's own image when it is a service review's copy, and writes nothing", async () => {
    const REVIEW_COPY = 71;
    tier = 'gold';
    dbMock.dbRead.image.findUnique.mockResolvedValue({ userId: OWNER } as never);
    dbMock.dbWrite.$queryRaw.mockImplementationOnce(dealCopyCheckFor(REVIEW_COPY));
    await expect(setProfileBackground({ userId: OWNER, imageId: REVIEW_COPY })).rejects.toThrow(
      /delivery file/
    );
    expect(dbMock.dbWrite.userProfile.upsert).not.toHaveBeenCalled();

    await setProfileBackground({ userId: OWNER, imageId: 70 });
    expect(dbMock.dbWrite.userProfile.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ update: { backgroundImageId: 70 } })
    );
  });

  it('refuses a non-member', async () => {
    dbMock.dbRead.image.findUnique.mockResolvedValue({ userId: OWNER } as never);
    await expect(setProfileBackground({ userId: OWNER, imageId: 70 })).rejects.toThrow(
      /for members/
    );
  });
});

describe('getProfileAbout', () => {
  const pinned = [{ entityType: 'Model', entityId: 7 }];
  const aboutRow = (bannedAt: Date | null) => {
    const row = { about: 'my bio link', pinnedItems: pinned, user: { bannedAt } };
    dbMock.dbRead.userProfile.findUnique.mockResolvedValue(row as never);
    dbMock.dbWrite.userProfile.findUnique.mockResolvedValue(row as never);
  };

  // banned-profile policy: see hideForBannedOwner in src/shared/utils/banned-profile.ts (#11725).
  it("hides a banned user's About text from visitors and signed-out viewers", async () => {
    aboutRow(new Date());
    expect((await getProfileAbout({ userId: OWNER, viewerId: VISITOR })).about).toBeNull();
    expect((await getProfileAbout({ userId: OWNER })).about).toBeNull();
  });

  // Deliberate (#11725 policy): a ban hides a profile's text, not its media. Pinned items stay.
  it("keeps a banned user's pinned items visible to visitors and signed-out viewers", async () => {
    aboutRow(new Date());
    expect((await getProfileAbout({ userId: OWNER, viewerId: VISITOR })).pinnedItems).toEqual(
      pinned
    );
    expect((await getProfileAbout({ userId: OWNER })).pinnedItems).toEqual(pinned);
  });

  it('still shows it to the banned owner and to moderators', async () => {
    aboutRow(new Date());
    expect((await getProfileAbout({ userId: OWNER, viewerId: OWNER })).about).toBe('my bio link');
    expect(
      (await getProfileAbout({ userId: OWNER, viewerId: VISITOR, isModerator: true })).about
    ).toBe('my bio link');
  });

  it("shows an unbanned user's About text to visitors", async () => {
    aboutRow(null);
    expect((await getProfileAbout({ userId: OWNER, viewerId: VISITOR })).about).toBe('my bio link');
  });
});
