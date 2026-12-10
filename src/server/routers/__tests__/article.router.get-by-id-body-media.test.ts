import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { NsfwLevel } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import type * as DbLagHelpers from '~/server/db/db-lag-helpers';
import type * as SystemCache from '~/server/services/system-cache';
import type * as UserPreferencesService from '~/server/services/user-preferences.service';
import type * as FileService from '~/server/services/file.service';

/**
 * article.getById body media: whoever is not the owner or a moderator gets no uuid of a body image
 * that is unscanned, blocked, awaiting review or a violation, nor of a video with no linked row; csam-held media is withheld from its
 * owner too, and media with no row linked to the article from the owner and moderators as well. A
 * servable image above the viewer's level still comes back, for the page to blur.
 */

vi.mock('~/server/db/db-lag-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof DbLagHelpers>()),
  getDbWithoutLag: vi.fn(async () => dbMock.dbRead),
}));
vi.mock('~/server/services/system-cache', async (importOriginal) => ({
  ...(await importOriginal<typeof SystemCache>()),
  getCategoryTags: vi.fn(async () => []),
}));
vi.mock('~/server/services/user-preferences.service', async (importOriginal) => ({
  ...(await importOriginal<typeof UserPreferencesService>()),
  getUsersBlockingViewer: vi.fn(async () => new Set<number>()),
}));
vi.mock('~/server/services/file.service', async (importOriginal) => ({
  ...(await importOriginal<typeof FileService>()),
  getFilesByEntity: vi.fn(async () => []),
}));
vi.mock('~/server/services/cosmetic.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getEventDecorationsForEntity: async () => ({}),
}));
vi.mock('~/server/utils/region-blocking', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getRegion: () => ({ countryCode: 'XX' }),
  isRegionRestricted: () => false,
}));

const { articleRouter } = await import('../article.router');

const { PG, R } = NsfwLevel;
const OWNER_ID = 42;
const uuid = (n: number) =>
  `${n}${n}${n}${n}${n}${n}${n}${n}-${n}${n}${n}${n}-4${n}${n}${n}-8${n}${n}${n}-${String(n).repeat(
    12
  )}`;
const SERVABLE = uuid(1);
const ABOVE_LEVEL = uuid(2);
const PENDING = uuid(3);
const BLOCKED = uuid(4);
const VIOLATION = uuid(5);
const CSAM_HELD = uuid(6);
const ALL = [SERVABLE, ABOVE_LEVEL, PENDING, BLOCKED, VIOLATION, CSAM_HELD];
/** In the body as a video, with no image row connected to the article. */
const UNLINKED = uuid(7);
/** In the body as an `img`: another user's row, rated above the article, not linked to it. */
const OTHERS_ROW = uuid(8);
/** In the body as an `img`, with no image row anywhere. */
const ROWLESS = uuid(9);
/** Another user's row, linked to the article. */
const OTHERS_LINKED = 'aaaaaaaa-0000-4000-8000-00000000000a';
/** Another user's row, in the body split by a newline a url parser drops. */
const OTHERS_SPLIT = 'bbbbbbbb-0000-4000-8000-00000000000b';
/** Another user's row, linked to the article and held for review. */
const OTHERS_HELD = 'cccccccc-0000-4000-8000-00000000000c';
/** Blocked for csam, and a row listed on a CsamReport: neither may reach the page as a url. */
const CSAM_BLOCKED = 'dddddddd-0000-4000-8000-00000000000d';
const REPORT_LISTED = 'eeeeeeee-0000-4000-8000-00000000000e';

const imageUrl = (id: string) => `https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/${id}/x.jpeg`;

function image(id: number, url: string, extra: Record<string, unknown> = {}) {
  return {
    image: {
      id,
      url,
      nsfwLevel: PG,
      ingestion: 'Scanned',
      needsReview: null,
      tosViolation: false,
      modelRestricted: false,
      userId: OWNER_ID,
      hash: null,
      width: 1,
      height: 1,
      ...extra,
    },
  };
}

const member = { id: 2, isModerator: false, tier: 'free', muted: false, bannedAt: null };
const moderator = { id: 1, isModerator: true, tier: 'free', muted: false, bannedAt: null };
const owner = { id: OWNER_ID, isModerator: false, tier: 'free', muted: false, bannedAt: null };

let lastContentImages: Array<{ url: string; needsReview: string | null }> = [];

let lastModeratorImages: Array<{ id: number; url: string | null; ingestion: string }> | undefined;

async function getById(user?: unknown, features: Record<string, boolean> = {}) {
  dbMock.dbRead.article.findFirst.mockResolvedValue({
    id: 7,
    userId: OWNER_ID,
    nsfwLevel: PG,
    content:
      ALL.map((id) => `<p>${id.slice(0, 1)}</p><img src="${imageUrl(id)}">`).join('') +
      `<edge-media url="${UNLINKED}" type="video"></edge-media>` +
      `<edge-media url="legacy-key" type="video"></edge-media>` +
      `<img src="${imageUrl(OTHERS_ROW)}"><img src="${imageUrl(ROWLESS)}">` +
      `<img src="${imageUrl(OTHERS_LINKED)}">` +
      `<img src="${imageUrl(`${OTHERS_SPLIT.slice(0, 20)}\n${OTHERS_SPLIT.slice(20)}`)}">`,
    tags: [],
    metadata: null,
    coverImage: null,
    bannerImage: null,
  } as never);
  const rows = [
    image(1, SERVABLE),
    image(2, ABOVE_LEVEL, { nsfwLevel: R }),
    image(3, PENDING, { ingestion: 'Pending' }),
    image(4, BLOCKED, { ingestion: 'Blocked' }),
    image(5, VIOLATION, { tosViolation: true }),
    image(6, CSAM_HELD, { needsReview: 'csam' }),
    image(10, OTHERS_LINKED, { userId: OWNER_ID + 1 }),
    image(11, OTHERS_HELD, { userId: OWNER_ID + 1, needsReview: 'poi' }),
    image(12, CSAM_BLOCKED, { ingestion: 'Blocked', blockedFor: 'TOS, CSAM' }),
    image(13, REPORT_LISTED),
  ];
  dbMock.dbRead.$queryRaw.mockResolvedValue([{ id: 13 }] as never);
  // Every image row by url, whoever owns it.
  const rowUrls = [...rows.map(({ image }) => image.url), OTHERS_ROW, OTHERS_SPLIT];
  dbMock.dbRead.image.findMany.mockImplementation((async ({ where }: any) =>
    rowUrls.filter((url) => where.OR[0].url.in.includes(url)).map((url) => ({ url }))) as never);
  // Only the fields the service selects come back, as from Prisma.
  dbMock.dbRead.imageConnection.findMany.mockImplementation((async (args: any) => {
    const fields = Object.keys(args.include.image.select);
    return rows.map(({ image }) => ({
      image: Object.fromEntries(fields.map((field) => [field, (image as any)[field]])),
    }));
  }) as never);
  const ctx = {
    acceptableOrigin: true,
    user,
    apiKeyId: null,
    tokenScope: TokenScope.Full,
    req: { headers: {} } as never,
    res: { setHeader: () => undefined } as never,
    cache: null,
    features: features as never,
    track: undefined,
  };
  const article = await articleRouter.createCaller(ctx as never).getById({ id: 7 });
  lastContentImages = article.contentImages;
  lastModeratorImages = article.moderatorContentImages;
  const sent = JSON.stringify({
    content: article.content,
    contentJson: article.contentJson,
    contentImages: article.contentImages,
  });
  return (id: string) => sent.includes(id);
}

describe('article.getById body media', () => {
  beforeEach(() => vi.clearAllMocks());

  it.each([
    ['a signed-out reader', undefined],
    ['a signed-in reader', member],
  ])('🔴 %s gets no uuid of unservable media', async (_, user) => {
    const sent = await getById(user);

    for (const id of [PENDING, BLOCKED, VIOLATION, CSAM_HELD, UNLINKED, 'legacy-key'])
      expect(sent(id)).toBe(false);
  });

  it.each([
    ['a signed-out reader', undefined],
    ['a signed-in reader', member],
  ])('%s still gets servable images, above-level ones included', async (_, user) => {
    const sent = await getById(user);

    expect(sent(SERVABLE)).toBe(true);
    expect(sent(ABOVE_LEVEL)).toBe(true);
  });

  it.each([
    ['a signed-out reader', undefined],
    ['a signed-in reader', member],
  ])(
    "🔴 %s gets no image row the article isn't linked to, at any article level",
    async (_, user) => {
      const sent = await getById(user);

      // Changed in civitai/civitai#11366.
      for (const id of [OTHERS_ROW, OTHERS_LINKED, OTHERS_SPLIT.slice(20), ROWLESS])
        expect(sent(id)).toBe(false);
    }
  );

  it('🔴 the owner gets their own unscanned and violation media, but not blocked, csam-held or unlinked', async () => {
    const sent = await getById(owner);

    for (const id of [SERVABLE, ABOVE_LEVEL, PENDING, VIOLATION]) expect(sent(id)).toBe(true);
    // A block refuses its owner the media (`ownerMediaAllowed`).
    expect(sent(BLOCKED)).toBe(false);
    expect(sent(CSAM_HELD)).toBe(false);
    // Changed in civitai/civitai#11366.
    for (const id of [UNLINKED, OTHERS_ROW, ROWLESS]) expect(sent(id)).toBe(false);
  });

  it('🔴 the owner gets only that a body image is held for review, not why', async () => {
    await getById(owner);

    const held = lastContentImages.find((image) => image.url === OTHERS_HELD);
    expect(held?.needsReview).toBe('review');
  });

  it('a moderator gets the review reason (control)', async () => {
    await getById(moderator);

    const held = lastContentImages.find((image) => image.url === OTHERS_HELD);
    expect(held?.needsReview).toBe('poi');
  });

  it('a moderator gets every linked medium, and nothing unlinked', async () => {
    const sent = await getById(moderator);

    for (const id of ALL) expect(sent(id)).toBe(true);
    // Changed in civitai/civitai#11366.
    for (const id of [UNLINKED, 'legacy-key', OTHERS_ROW, ROWLESS]) expect(sent(id)).toBe(false);
  });

  it('a moderator with the csamReports grant gets csam-marked media by id with no url, and a normal image with one (control)', async () => {
    await getById(moderator, { csamReports: true });

    const byId = new Map(lastModeratorImages!.map((image) => [image.id, image]));
    for (const id of [6, 12, 13]) expect(byId.get(id)).toMatchObject({ id, url: null });
    expect(byId.get(1)).toMatchObject({ url: SERVABLE, ingestion: 'Scanned' });
    expect(byId.get(4)?.url).toBe(BLOCKED);
  });

  it('a moderator without the grant gets no row for a report-listed image, and the rest as before (control)', async () => {
    await getById(moderator);

    const ids = lastModeratorImages!.map((image) => image.id);
    expect(ids).not.toContain(13);
    expect(ids).toEqual(expect.arrayContaining([1, 6, 12]));
    expect(lastModeratorImages!.find((image) => image.id === 6)?.url).toBeNull();
  });

  it.each([
    ['a signed-out reader', undefined],
    ['a signed-in reader', member],
    ['the owner', owner],
  ])('%s gets no moderator image list (control)', async (_, user) => {
    await getById(user);

    expect(lastModeratorImages).toBeUndefined();
  });
});
