import { describe, expect, it, vi } from 'vitest';

// Each list belongs to reader 2 alone, so a lookup made for the wrong viewer finds nothing.
const { listOf } = vi.hoisted(() => ({
  listOf: (ids: number[]) => ({
    getCached: async ({ userId }: { userId?: number }) =>
      userId === 2 ? ids.map((id) => ({ id })) : [],
  }),
}));
vi.mock('~/server/services/user-preferences.service', () => ({
  HiddenUsers: listOf([21]),
  BlockedByUsers: listOf([22]),
  BlockedUsers: listOf([23]),
}));

const { isComicProjectHidden, isPanelTainted, withholdRestrictedPanelImages, withServableCover } =
  await import('~/server/services/comics/chapter-visibility');

const OWNER = 5;
const project = (over: Record<string, unknown> = {}) => ({
  userId: OWNER,
  status: 'Active',
  tosViolation: false,
  publishedAt: new Date(),
  user: { bannedAt: null },
  ...over,
});
const reader = { id: 2 };
const owner = { id: OWNER };
const moderator = { id: 9, isModerator: true };

describe('a comic project', () => {
  it('is shown to a reader when nothing holds it back (control)', async () => {
    expect(await isComicProjectHidden(project(), reader)).toBe(false);
    expect(await isComicProjectHidden(project(), undefined)).toBe(false);
  });

  const held: [string, Record<string, unknown>][] = [
    ['taken down for ToS', { tosViolation: true }],
    ['by a banned author', { user: { bannedAt: new Date() } }],
    ['never published', { publishedAt: null }],
    ['by a creator the reader hid', { userId: 21 }],
    ['by a creator who blocked the reader', { userId: 22 }],
    ['by a creator the reader blocked', { userId: 23 }],
  ];

  it.each(held)('is hidden from a reader when %s', async (_, over) => {
    expect(await isComicProjectHidden(project(over), reader)).toBe(true);
  });

  it.each([21, 22, 23])(
    "applies reader 2's hide and block lists to reader 2 only (creator %s)",
    async (userId) => {
      expect(await isComicProjectHidden(project({ userId }), { id: 3 })).toBe(false);
      expect(await isComicProjectHidden(project({ userId }), undefined)).toBe(false);
    }
  );

  it.each(held)('is still shown to its owner and a moderator when %s', async (_, over) => {
    const p = project(over);
    expect(await isComicProjectHidden(p, { id: p.userId as number })).toBe(false);
    expect(await isComicProjectHidden(p, moderator)).toBe(false);
  });

  it('is hidden from everyone once deleted', async () => {
    const deleted = project({ status: 'Deleted' });
    for (const viewer of [reader, owner, moderator])
      expect(await isComicProjectHidden(deleted, viewer)).toBe(true);
  });
});

describe('a panel', () => {
  const clean = { tosViolation: false, needsReview: null, ingestion: 'Scanned' };
  it.each([
    ['with no image yet', null, true],
    ['removed for ToS', { ...clean, tosViolation: true }, true],
    ['in review', { ...clean, needsReview: 'poi' }, true],
    ['not yet scanned', { ...clean, ingestion: 'Pending' }, true],
    ['with a clean image', clean, false],
  ])('%s holds its chapter back: %s', (_, image, tainted) => {
    expect(isPanelTainted({ image })).toBe(tainted);
  });
});

describe('an image made with a base model that restricts mature images', () => {
  const R = 4;
  const PG = 1;
  const image = (nsfwLevel: number, modelRestricted = true) => ({
    id: 1,
    url: 'u',
    nsfwLevel,
    modelRestricted,
    userId: OWNER,
    ingestion: 'Scanned',
    blockedFor: null as string | null,
    needsReview: null as string | null,
  });
  const servedPanel = (img: ReturnType<typeof image>, viewerId?: number) => {
    const chapter = {
      panels: [{ imageUrl: 'u' as string | null, image: img as typeof img | null }],
    };
    withholdRestrictedPanelImages([chapter], viewerId);
    return chapter.panels[0];
  };

  it('is withheld as a panel from a stranger, a moderator and a signed-out reader', () => {
    for (const viewerId of [reader.id, moderator.id, undefined])
      expect(servedPanel(image(R), viewerId)).toEqual({ imageUrl: null, image: null });
  });

  it('is served to its uploader', () => {
    expect(servedPanel(image(R), OWNER).imageUrl).toBe('u');
  });

  it.each([
    ['SFW with the flag', image(PG)],
    ['mature without the flag', image(R, false)],
    ['XXX without the flag', image(16, false)],
  ])('is served to anyone when %s', (_, img) => {
    expect(servedPanel(img, undefined).imageUrl).toBe('u');
  });

  it('is withheld when rated Blocked, from anyone but its uploader', () => {
    for (const viewerId of [reader.id, undefined])
      expect(servedPanel(image(32, false), viewerId).imageUrl).toBeNull();
    expect(servedPanel(image(32, false), OWNER).imageUrl).toBe('u');
  });
});

// civitai/civitai#11411.
describe('a panel whose image is under a review hold', () => {
  const held = (needsReview: string) => ({
    id: 1,
    url: 'u',
    nsfwLevel: 1,
    modelRestricted: false,
    userId: OWNER,
    ingestion: 'Scanned',
    blockedFor: null as string | null,
    needsReview: needsReview as string | null,
  });
  const servedUrl = (
    img: ReturnType<typeof held>,
    viewerId?: number,
    asModerator = false,
    ownerSeesHeld = false
  ) => {
    const chapter = {
      panels: [{ imageUrl: 'u' as string | null, image: img as typeof img | null }],
    };
    withholdRestrictedPanelImages([chapter], viewerId, asModerator, ownerSeesHeld);
    return chapter.panels[0].imageUrl;
  };
  const servedCover = (
    img: ReturnType<typeof held>,
    viewerId?: number,
    asModerator = false,
    ownerSeesHeld = false
  ) => withServableCover({ cover: img }, 'cover', viewerId, asModerator, ownerSeesHeld).cover;

  it.each(['csam', 'minor'])('is withheld from a stranger and a signed-out reader (%s)', (hold) => {
    for (const viewerId of [reader.id, undefined])
      expect(servedUrl(held(hold), viewerId)).toBeNull();
  });

  it('is never served to its uploader under a csam hold, on any credential', () => {
    expect(servedUrl(held('csam'), OWNER, false, true)).toBeNull();
    expect(servedCover(held('csam'), OWNER, false, true)).toBeNull();
  });

  it.each(['minor'])(
    'is served to its uploader on a session or full key, not on a scoped key (%s)',
    (hold) => {
      expect(servedUrl(held(hold), OWNER, false, true)).toBe('u');
      expect(servedUrl(held(hold), OWNER)).toBeNull();
      expect(servedCover(held(hold), OWNER, false, true)).not.toBeNull();
      expect(servedCover(held(hold), OWNER)).toBeNull();
    }
  );

  it('keeps a minor hold, not a csam hold, for a moderator', () => {
    expect(servedUrl(held('minor'), moderator.id, true)).toBe('u');
    expect(servedUrl(held('csam'), moderator.id, true)).toBeNull();
  });

  it('keeps a minor hold as a cover for a moderator only', () => {
    expect(servedCover(held('minor'), moderator.id, true)).not.toBeNull();
    expect(servedCover(held('minor'), moderator.id)).toBeNull();
    expect(servedCover(held('csam'), moderator.id, true)).toBeNull();
  });

  it('is served to anyone for a review that is not a hold (control)', () => {
    expect(servedUrl(held('appeal'), reader.id)).toBe('u');
  });

  it('carries a review that is not a hold to its uploader and a moderator, and to no one else', () => {
    const servedImage = (viewerId?: number, asModerator = false) => {
      const chapter = {
        panels: [{ imageUrl: 'u' as string | null, image: held('poi') as object | null }],
      };
      withholdRestrictedPanelImages(
        [chapter as Parameters<typeof withholdRestrictedPanelImages>[0][number]],
        viewerId,
        asModerator
      );
      return chapter.panels[0].image;
    };
    for (const viewerId of [reader.id, undefined]) {
      expect(servedImage(viewerId)).toMatchObject({ id: 1 });
      expect(servedImage(viewerId)).not.toHaveProperty('needsReview');
    }
    expect(servedImage(OWNER)).toMatchObject({ needsReview: 'review' });
    expect(servedImage(moderator.id, true)).toMatchObject({ needsReview: 'poi' });
  });
});

describe('a panel image the owner keeps', () => {
  const row = () => ({
    id: 1,
    url: 'u',
    hash: 'blur-hash' as string | null,
    nsfwLevel: 1,
    modelRestricted: false,
    userId: OWNER,
    ingestion: 'Blocked',
    blockedFor: 'tos' as string | null,
    needsReview: null as string | null,
    metadata: { width: 512, ruleReason: 'rule text' } as Record<string, unknown> | null,
  });
  const served = (viewerId: number, asModerator = false) => {
    const chapter = {
      panels: [{ imageUrl: 'u' as string | null, image: row() as ReturnType<typeof row> | null }],
    };
    withholdRestrictedPanelImages([chapter], viewerId, asModerator, true);
    return chapter.panels[0];
  };

  it('carries the non-moderator view of its block reason and metadata, decided on the raw row', () => {
    const panel = served(OWNER);
    expect(panel.imageUrl).toBeNull();
    expect(panel.image).toMatchObject({ id: 1, hash: null, blockedFor: null });
    expect(panel.image?.metadata).toEqual({ width: 512 });
  });

  it('carries the raw row to a moderator', () => {
    const panel = served(moderator.id, true);
    expect(panel.image).toMatchObject({ blockedFor: 'tos' });
    expect(panel.image?.metadata).toEqual({ width: 512, ruleReason: 'rule text' });
  });
});

describe('a cover image served to a reader', () => {
  const row = () => ({
    id: 1,
    url: 'u',
    nsfwLevel: 1,
    modelRestricted: false,
    userId: OWNER,
    ingestion: 'Scanned',
    blockedFor: null as string | null,
    needsReview: null as string | null,
    metadata: { width: 512, ruleReason: 'rule text' } as Record<string, unknown> | null,
  });
  const cover = (viewerId?: number, asModerator = false) =>
    withServableCover({ cover: row() }, 'cover', viewerId, asModerator).cover;

  it('carries no server-owned metadata to a signed-out reader or a stranger', () => {
    for (const viewerId of [undefined, reader.id])
      expect(cover(viewerId)?.metadata).toEqual({ width: 512 });
  });

  it('carries the raw metadata to a moderator', () => {
    expect(cover(moderator.id, true)?.metadata).toEqual({ width: 512, ruleReason: 'rule text' });
  });
});

describe('a panel whose image is blocked', () => {
  const blocked = (blockedFor: string) => ({
    id: 1,
    url: 'u',
    hash: 'blur-hash' as string | null,
    nsfwLevel: 1,
    modelRestricted: false,
    userId: OWNER,
    ingestion: 'Blocked',
    blockedFor: blockedFor as string | null,
    needsReview: null as string | null,
  });

  it.each(['tos', 'moderated'])(
    'keeps its row for its owner with no media, blur hash or block reason (%s)',
    (blockedFor) => {
      const panel = {
        imageUrl: 'u' as string | null,
        image: blocked(blockedFor) as ReturnType<typeof blocked> | null,
      };
      withholdRestrictedPanelImages([{ panels: [panel] }], OWNER);
      expect(panel).toMatchObject({
        imageUrl: null,
        image: { id: 1, blockedFor: null, hash: null },
      });
    }
  );

  it('keeps the blur hash for a moderator on a session or full-access key', () => {
    const panel = {
      imageUrl: 'u' as string | null,
      image: blocked('tos') as ReturnType<typeof blocked> | null,
    };
    withholdRestrictedPanelImages([{ panels: [panel] }], moderator.id, true);
    expect(panel).toMatchObject({ imageUrl: 'u', image: { hash: 'blur-hash' } });
  });
});
