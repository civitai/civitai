import { PGlite } from '@electric-sql/pglite';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as DbLagHelpers from '~/server/db/db-lag-helpers';
import type * as SystemCache from '~/server/services/system-cache';
import type * as UserPreferencesService from '~/server/services/user-preferences.service';
import type * as FileService from '~/server/services/file.service';
import type * as CollectionCoverVisibility from '~/server/services/collection-cover-visibility';
import { applyCsamReportListing } from '@civitai/shared/csam-report-listing-harness';

/**
 * An article's cover that is minor-flagged and rated R or above reaches only the image's owner and
 * moderators, on the article page and in article lists.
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

vi.mock('~/server/services/collection-cover-visibility', async (importOriginal) => ({
  ...(await importOriginal<typeof CollectionCoverVisibility>()),
  getModelWithheldImageIds: vi.fn(async () => new Set<number>()),
}));

import { getArticleById, getArticles, getCivitaiNews } from '~/server/services/article.service';
import { getModelWithheldImageIds } from '~/server/services/collection-cover-visibility';
import { ArticleSort } from '~/server/common/enums';
import {
  ArticleIngestionStatus,
  ArticleStatus,
  Availability,
  MetricTimeframe,
} from '~/shared/utils/prisma/enums';

const OWNER = 10;
const STRANGER = 20;
const MOD = 30;
const COVER = 500;
const OTHER_IMAGE_OWNER = 40;

type Viewer = { id: number; isModerator?: boolean } | undefined;
const viewers: Record<string, Viewer> = {
  'a signed-out viewer': undefined,
  'a stranger': { id: STRANGER },
  'the owner': { id: OWNER },
  'a moderator': { id: MOD, isModerator: true },
};

const cover = (
  nsfwLevel: number,
  minor: boolean | null,
  imageOwner = OWNER,
  modelRestricted = false
) => ({
  id: COVER,
  userId: imageOwner,
  url: 'u',
  nsfwLevel,
  minor,
  modelRestricted,
  ingestion: 'Scanned' as string,
  needsReview: null as string | null,
  meta: null,
  metadata: null,
  tags: [],
});

async function detailArticle(
  image: ReturnType<typeof cover>,
  viewer: Viewer,
  field: 'coverImage' | 'bannerImage'
) {
  // Answers only what the query selects, so an image read without `minor` comes back without it.
  dbMock.dbRead.article.findFirst.mockImplementation((async (args: {
    select?: Record<string, { select?: { minor?: boolean } } | undefined>;
  }) => {
    const { minor, ...unflagged } = image;
    return {
      id: 1,
      userId: OWNER,
      nsfwLevel: image.nsfwLevel,
      status: ArticleStatus.Published,
      ingestion: ArticleIngestionStatus.Scanned,
      tags: [],
      content: '',
      metadata: null,
      lockedProperties: ['userNsfwLevel', 'systemCategoryId'],
      cover: 'cover-key',
      coverImage: null,
      bannerImage: null,
      [field]: args.select?.[field]?.select?.minor ? image : unflagged,
    };
  }) as never);
  dbMock.dbRead.imageConnection.findMany.mockResolvedValue([] as never);
  return getArticleById({
    id: 1,
    userId: viewer?.id,
    isModerator: viewer?.isModerator,
  });
}

const detailImage = async (
  image: ReturnType<typeof cover>,
  viewer: Viewer,
  field: 'coverImage' | 'bannerImage'
) => (await detailArticle(image, viewer, field))[field];

const detailCover = (image: ReturnType<typeof cover>, viewer: Viewer) =>
  detailImage(image, viewer, 'coverImage');
const detailBanner = (image: ReturnType<typeof cover>, viewer: Viewer) =>
  detailImage(image, viewer, 'bannerImage');

async function listArticle(image: ReturnType<typeof cover>, viewer: Viewer) {
  (dbMock.dbRead.$queryRaw as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
    {
      id: 1,
      userId: OWNER,
      coverId: COVER,
      nsfwLevel: image.nsfwLevel,
      availability: 'Public',
      tags: [],
      user: { id: OWNER, profilePictureId: null },
      userCosmetics: [],
      cursorV: 1,
      cover: 'cover-key',
    },
  ]);
  dbMock.dbRead.image.findMany.mockImplementation((async (args: { select?: { minor?: boolean } }) =>
    args.select?.minor ? [image] : []) as never);
  const { items } = await getArticles({
    limit: 10,
    browsingLevel: 31,
    period: MetricTimeframe.AllTime,
    sort: ArticleSort.Newest,
    sessionUser: viewer,
    asModerator: !!viewer?.isModerator,
  } as Parameters<typeof getArticles>[0]);
  return items[0];
}
const listCover = async (image: ReturnType<typeof cover>, viewer: Viewer) =>
  (await listArticle(image, viewer))?.coverImage;

beforeEach(() => {
  vi.clearAllMocks();
});

describe.each([
  ['getArticleById', detailCover],
  ['getArticleById banner', detailBanner],
  ['getArticles', listCover],
] as const)('%s', (_label, coverFor) => {
  it.each([['a signed-out viewer'], ['a stranger']] as const)(
    'leaves out a minor-flagged cover rated R or above for %s',
    async (who) => {
      expect(await coverFor(cover(4, true), viewers[who])).toBeUndefined();
      expect(await coverFor(cover(16, true), viewers[who])).toBeUndefined();
    }
  );

  it.each([['the owner'], ['a moderator']] as const)('keeps it for %s', async (who) => {
    expect((await coverFor(cover(4, true), viewers[who]))?.id).toBe(COVER);
  });

  it('keeps a minor-flagged cover rated PG-13, and an R cover with the flag unset, for a stranger', async () => {
    expect((await coverFor(cover(2, true), viewers['a stranger']))?.id).toBe(COVER);
    expect((await coverFor(cover(4, null), viewers['a stranger']))?.id).toBe(COVER);
  });

  it('does not add the flag to the cover it returns', async () => {
    expect(await coverFor(cover(2, true), viewers['a stranger'])).not.toHaveProperty('minor');
  });

  it("leaves it out for the article's owner when someone else owns the image, and keeps it for that image's owner", async () => {
    const image = cover(4, true, OTHER_IMAGE_OWNER);
    expect(await coverFor(image, viewers['the owner'])).toBeUndefined();
    expect((await coverFor(image, { id: OTHER_IMAGE_OWNER }))?.id).toBe(COVER);
  });
});

describe('getArticleById and the moderator category lock', () => {
  it.each([
    ['a signed-out viewer', ['userNsfwLevel']],
    ['the owner', ['userNsfwLevel']],
    ['a moderator', ['userNsfwLevel', 'systemCategoryId']],
  ] as const)('returns the right locks to %s', async (who, locks) => {
    const { lockedProperties } = await detailArticle(cover(1, null), viewers[who], 'coverImage');
    expect(lockedProperties).toEqual(locks);
  });
});

describe("getArticleById and a withheld cover's legacy key", () => {
  const legacyCover = async (image: ReturnType<typeof cover>, viewer: Viewer) =>
    (await detailArticle(image, viewer, 'coverImage')).cover;
  const withheldByItsModel = () =>
    vi.mocked(getModelWithheldImageIds).mockResolvedValue(new Set([COVER]));

  beforeEach(() => {
    vi.mocked(getModelWithheldImageIds).mockResolvedValue(new Set());
  });

  it.each(['a signed-out viewer', 'a stranger'])(
    '🔴 clears it for %s when the cover is a restricted minor image',
    async (who) => {
      expect(await legacyCover(cover(4, true), viewers[who])).toBeNull();
    }
  );

  it.each(['a signed-out viewer', 'a stranger'])(
    '🔴 clears it for %s when its model withholds the cover',
    async (who) => {
      withheldByItsModel();
      expect(await legacyCover(cover(1, null), viewers[who])).toBeNull();
    }
  );

  it.each(['a signed-out viewer', 'a stranger'])(
    '🔴 clears it for %s when the cover is restricted by its base model',
    async (who) => {
      expect(await legacyCover(cover(4, false, OWNER, true), viewers[who])).toBeNull();
    }
  );

  it.each(['the owner', 'a moderator'])('keeps it for %s (control)', async (who) => {
    expect(await legacyCover(cover(4, false, OWNER, true), viewers[who])).toBe('cover-key');
    expect(await legacyCover(cover(4, true), viewers[who])).toBe('cover-key');
    withheldByItsModel();
    expect(await legacyCover(cover(1, null), viewers[who])).toBe('cover-key');
  });

  it.each(Object.keys(viewers))(
    'keeps it for %s when the cover is not withheld (control)',
    async (who) => {
      expect(await legacyCover(cover(4, null), viewers[who])).toBe('cover-key');
    }
  );
});

describe('getCivitaiNews, a public list with no viewer', () => {
  async function newsCover(image: ReturnType<typeof cover>) {
    (dbMock.dbRead.$queryRaw as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { collection: 'Newsroom', id: 1, coverId: COVER, content: '', userId: OWNER, summary: 's' },
    ]);
    dbMock.dbRead.user.findMany.mockResolvedValue([] as never);
    dbMock.dbRead.image.findMany.mockImplementation((async (args: {
      select?: { minor?: boolean };
    }) => (args.select?.minor ? [image] : [])) as never);
    dbMock.dbRead.pressMention.findMany.mockResolvedValue([] as never);
    const { articles } = await getCivitaiNews();
    return articles[0]?.coverImage;
  }

  it('leaves out a minor-flagged cover rated R or above', async () => {
    expect(await newsCover(cover(4, true))).toBeUndefined();
  });

  it('keeps a minor-flagged cover rated PG-13, without the flag', async () => {
    const shown = await newsCover(cover(2, true));
    expect(shown?.id).toBe(COVER);
    expect(shown).not.toHaveProperty('minor');
  });
});

describe('getArticleById body images', () => {
  const BODY_UUID = '0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b';
  const bodyImage = (nsfwLevel: number, minor: boolean | null) => ({
    id: 600,
    url: BODY_UUID,
    nsfwLevel,
    minor,
    modelRestricted: false,
    userId: OWNER,
    ingestion: 'Scanned',
    needsReview: null,
    tosViolation: false,
    hash: null,
    width: 10,
    height: 10,
  });

  async function bodyFor(image: ReturnType<typeof bodyImage>, viewer: Viewer) {
    dbMock.dbRead.article.findFirst.mockResolvedValue({
      id: 1,
      userId: OWNER,
      nsfwLevel: 1,
      status: ArticleStatus.Published,
      ingestion: ArticleIngestionStatus.Scanned,
      tags: [],
      content: `<p>x</p><img src="https://image.civitai.com/abc/${BODY_UUID}/width=450">`,
      metadata: null,
      coverImage: null,
      bannerImage: null,
    } as never);
    // Answers only what the query selects, so a body image read without `minor` comes back without it.
    dbMock.dbRead.imageConnection.findMany.mockImplementation((async (args: {
      include?: { image?: { select?: { minor?: boolean } } };
    }) => {
      const { minor, ...unflagged } = image;
      return [{ image: args.include?.image?.select?.minor ? image : unflagged }];
    }) as never);
    const article = await getArticleById({
      id: 1,
      userId: viewer?.id,
      isModerator: viewer?.isModerator,
    });
    return {
      ids: article.contentImages.map((i) => i.id),
      inBody: !!article.content?.includes(BODY_UUID),
      images: article.contentImages,
    };
  }

  it.each([['a signed-out viewer'], ['a stranger']] as const)(
    'withholds a minor-flagged body image rated R or above from %s, list and body',
    async (who) => {
      expect(await bodyFor(bodyImage(4, true), viewers[who])).toMatchObject({
        ids: [],
        inBody: false,
      });
    }
  );

  it('serves an unflagged R body image to a stranger (control)', async () => {
    expect(await bodyFor(bodyImage(4, false), viewers['a stranger'])).toMatchObject({
      ids: [600],
      inBody: true,
    });
  });

  it.each([['the owner'], ['a moderator']] as const)(
    'keeps the restricted body image for %s (control)',
    async (who) => {
      expect(await bodyFor(bodyImage(4, true), viewers[who])).toMatchObject({
        ids: [600],
        inBody: true,
      });
    }
  );

  it('does not add the flag to the body images it returns', async () => {
    const { images } = await bodyFor(bodyImage(2, true), viewers['a stranger']);
    expect(images).toHaveLength(1);
    expect(images[0]).not.toHaveProperty('minor');
  });
});

// Changed in civitai/civitai#11366.
describe('getArticleById and a body site image linked to nothing', () => {
  const LINKED = '0f8e2a4c-1b3d-4e5f-8a9b-0c1d2e3f4a5b';
  const ROWLESS = '7a7a7a7a-1b3d-4e5f-8a9b-0c1d2e3f4a5b';
  const site = (uuid: string) => `<img src="https://image.civitai.com/abc/${uuid}/width=450">`;
  const EXTERNAL = '<img src="https://example.com/pic.png">';
  const linked = {
    id: 600,
    url: LINKED,
    nsfwLevel: 1,
    minor: false,
    modelRestricted: false,
    userId: OWNER,
    ingestion: 'Scanned',
    needsReview: null,
    tosViolation: false,
    hash: null,
    width: 10,
    height: 10,
  };

  async function read(viewer: Viewer, edit = false) {
    dbMock.dbRead.article.findFirst.mockResolvedValue({
      id: 1,
      userId: OWNER,
      nsfwLevel: 1,
      status: ArticleStatus.Published,
      ingestion: ArticleIngestionStatus.Scanned,
      tags: [],
      content: `<p>x</p>${site(LINKED)}${site(ROWLESS)}${EXTERNAL}`,
      metadata: null,
      coverImage: null,
      bannerImage: null,
    } as never);
    dbMock.dbRead.imageConnection.findMany.mockResolvedValue([{ image: linked }] as never);
    // No body uuid outside the links has a row.
    dbMock.dbRead.image.findMany.mockResolvedValue([] as never);
    const { content } = await getArticleById({
      id: 1,
      userId: viewer?.id,
      isModerator: viewer?.isModerator,
      edit,
    });
    return {
      linked: !!content?.includes(LINKED),
      rowless: !!content?.includes(ROWLESS),
      external: !!content?.includes('example.com/pic.png'),
    };
  }

  it.each(Object.keys(viewers))('🔴 leaves it out of the page for %s', async (who) => {
    expect(await read(viewers[who])).toEqual({ linked: true, rowless: false, external: true });
  });

  it("keeps it on the owner's edit form", async () => {
    expect(await read(viewers['the owner'], true)).toEqual({
      linked: true,
      rowless: true,
      external: true,
    });
  });

  it.each([['a stranger'], ['a moderator']] as const)(
    '🔴 leaves it out of the edit form read by %s',
    async (who) => {
      expect((await read(viewers[who], true)).rowless).toBe(false);
    }
  );
});

// Article reads follow the article availability rule: the owner and moderators read, any other
// viewer gets the not-found answer.
describe('getArticleById follows the article availability rule', () => {
  const read = (availability: Availability, viewer: Viewer) => {
    dbMock.dbRead.article.findFirst.mockResolvedValue({
      id: 1,
      userId: OWNER,
      availability,
      nsfwLevel: 1,
      status: ArticleStatus.Published,
      ingestion: ArticleIngestionStatus.Scanned,
      tags: [],
      content: '',
      metadata: null,
      cover: null,
      coverImage: null,
      bannerImage: null,
    } as never);
    dbMock.dbRead.imageConnection.findMany.mockResolvedValue([] as never);
    return getArticleById({ id: 1, userId: viewer?.id, isModerator: viewer?.isModerator });
  };

  it.each(['a signed-out viewer', 'a stranger'] as const)(
    'follows the article availability rule for %s: not found',
    async (who) => {
      await expect(read(Availability.Private, viewers[who])).rejects.toMatchObject({
        code: 'NOT_FOUND',
      });
    }
  );

  it.each(['the owner', 'a moderator'] as const)(
    'follows the article availability rule for %s: readable',
    async (who) => {
      await expect(read(Availability.Private, viewers[who])).resolves.toMatchObject({ id: 1 });
    }
  );

  it('follows the article availability rule for a public article, signed out', async () => {
    await expect(read(Availability.Public, undefined)).resolves.toMatchObject({ id: 1 });
  });
});

// civitai/civitai#10514: article images follow the report-listed rule.
describe('the article page under the report-listed rule', () => {
  // The rule's per-viewer answer is pinned on real SQL in article-card-cover.behavior.test.ts;
  // here the database names the image as hidden, and the page must drop it.
  beforeEach(() => {
    (dbMock.dbRead.$queryRaw as unknown as ReturnType<typeof vi.fn>).mockResolvedValue([
      { id: COVER },
    ]);
  });

  async function detail(field: 'coverImage' | 'bannerImage', seesReportListed: boolean) {
    dbMock.dbRead.article.findFirst.mockResolvedValue({
      id: 1,
      userId: OWNER,
      nsfwLevel: 1,
      status: ArticleStatus.Published,
      ingestion: ArticleIngestionStatus.Scanned,
      tags: [],
      content: '',
      metadata: null,
      cover: 'cover-key',
      coverImage: null,
      bannerImage: null,
      [field]: cover(1, false),
    } as never);
    dbMock.dbRead.imageConnection.findMany.mockResolvedValue([] as never);
    return getArticleById({
      id: 1,
      userId: STRANGER,
      reportListedViewer: { seesReportListed },
    });
  }

  it.each(['coverImage', 'bannerImage'] as const)('drops a hidden %s', async (field) => {
    expect((await detail(field, false))[field]).toBeUndefined();
  });

  it('drops the legacy cover key with a hidden cover', async () => {
    expect((await detail('coverImage', false)).cover).toBeNull();
  });

  it.each(['coverImage', 'bannerImage'] as const)(
    'keeps the %s for a viewer who sees report-listed images',
    async (field) => {
      expect((await detail(field, true))[field]).toMatchObject({ id: COVER });
    }
  );
});

describe('the legacy cover key of a cover a reader cannot see', () => {
  const unseen: [string, ReturnType<typeof cover>][] = [
    ['NotFound', { ...cover(1, false), ingestion: 'NotFound' }],
    ['Pending', { ...cover(1, false), ingestion: 'Pending' }],
    ['awaiting review', { ...cover(1, false), needsReview: 'tag' }],
  ];

  it.each(unseen)('🔴 is dropped for a stranger when the cover is %s', async (_, image) => {
    expect((await detailArticle(image, viewers['a stranger'], 'coverImage')).cover).toBeNull();
    expect(await listArticle(image, viewers['a stranger'])).toHaveProperty('cover', null);
  });

  it.each(unseen)('is kept for the owner when the cover is %s', async (_, image) => {
    expect((await detailArticle(image, viewers['the owner'], 'coverImage')).cover).toBe(
      'cover-key'
    );
  });

  it('is kept for a stranger when the cover is shown (control)', async () => {
    expect((await detailArticle(cover(1, false), viewers['a stranger'], 'coverImage')).cover).toBe(
      'cover-key'
    );
    expect(await listArticle(cover(1, false), viewers['a stranger'])).toHaveProperty(
      'cover',
      'cover-key'
    );
  });
});

// civitai/civitai#10514: article images follow the report-listed rule.
describe('the article page body under the report-listed rule', () => {
  // Body image ids, each listed on a report: one the article's owner uploaded, one someone else did.
  const OWN_BODY = 601;
  const OTHERS_BODY = 602;
  const CLEAN_BODY = 603;
  const uuid = (id: number) => `${id}${id}${id}aaaa-bbbb-4ccc-8ddd-${String(id).repeat(4)}`;
  const body = (id: number, userId: number) => ({
    id,
    url: uuid(id),
    nsfwLevel: 1,
    minor: false,
    modelRestricted: false,
    userId,
    ingestion: 'Scanned',
    needsReview: null,
    tosViolation: false,
    hash: null,
    width: 10,
    height: 10,
  });
  const images = [
    body(OWN_BODY, OWNER),
    body(OTHERS_BODY, OTHER_IMAGE_OWNER),
    body(CLEAN_BODY, OWNER),
  ];

  let pg: PGlite;
  beforeAll(async () => {
    pg = new PGlite();
    await pg.exec(`
      CREATE TABLE "Image" (id int PRIMARY KEY, "userId" int NOT NULL);
      CREATE TABLE "CsamReport" (id serial PRIMARY KEY, "userId" int, images jsonb);
      INSERT INTO "Image" (id, "userId") VALUES
        (${OWN_BODY}, ${OWNER}), (${OTHERS_BODY}, ${OTHER_IMAGE_OWNER}), (${CLEAN_BODY}, ${OWNER}),
        (${COVER}, ${OWNER});
      INSERT INTO "CsamReport" (images) VALUES ('[${OWN_BODY}, {"id": ${OTHERS_BODY}}, ${COVER}]');
    `);
    await applyCsamReportListing((sql) => pg.exec(sql));
  });
  afterAll(() => pg?.close());

  beforeEach(() => {
    dbMock.dbRead.$queryRaw.mockImplementation((async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) => {
      const sql = Prisma.sql(strings, ...(values as never[]));
      return /"CsamReport(ListedImage)?"/.test(sql.text)
        ? (await pg.query(sql.text, sql.values)).rows
        : [];
    }) as never);
    dbMock.dbRead.article.findFirst.mockResolvedValue({
      id: 1,
      userId: OWNER,
      nsfwLevel: 1,
      status: ArticleStatus.Published,
      ingestion: ArticleIngestionStatus.Scanned,
      tags: [],
      content: images
        .map((i) => `<img src="https://image.civitai.com/abc/${i.url}/width=450">`)
        .join(''),
      metadata: null,
      coverImage: null,
      bannerImage: null,
    } as never);
    dbMock.dbRead.imageConnection.findMany.mockResolvedValue(
      images.map((image) => ({ image })) as never
    );
  });

  const shownTo = async (
    viewer: Viewer,
    reportListedViewer: { seesReportListed: boolean; ownerSeesReportListed?: boolean }
  ) => {
    const article = await getArticleById({
      id: 1,
      userId: viewer?.id,
      isModerator: viewer?.isModerator,
      reportListedViewer,
    });
    const ids = article.contentImages.map((i) => i.id);
    for (const image of images)
      expect(article.content?.includes(image.url), `image ${image.id} in the body`).toBe(
        ids.includes(image.id)
      );
    return ids;
  };
  const SESSION = { seesReportListed: false, ownerSeesReportListed: true };

  it.each<[string, Viewer]>([
    ['a signed-out viewer', undefined],
    ['a stranger', { id: STRANGER }],
    ['a moderator without the grant', { id: MOD, isModerator: true }],
  ])('🔴 withholds every listed body image from %s', async (_, viewer) => {
    expect(await shownTo(viewer, SESSION)).toEqual([CLEAN_BODY]);
  });

  it("🔴 withholds from the article's owner a listed body image someone else uploaded", async () => {
    expect(await shownTo({ id: OWNER }, SESSION)).toEqual([OWN_BODY, CLEAN_BODY]);
  });

  it('🔴 withholds from the uploader on a scoped key', async () => {
    expect(
      await shownTo({ id: OWNER }, { seesReportListed: false, ownerSeesReportListed: false })
    ).toEqual([CLEAN_BODY]);
  });

  it('keeps every body image for a held-media viewer (control)', async () => {
    expect(
      await shownTo(
        { id: MOD, isModerator: true },
        { seesReportListed: true, ownerSeesReportListed: true }
      )
    ).toEqual([OWN_BODY, OTHERS_BODY, CLEAN_BODY]);
  });

  it.each<[string, Viewer, typeof SESSION, boolean]>([
    ['its uploader', { id: OWNER }, SESSION, true],
    ['a stranger', { id: STRANGER }, SESSION, false],
    [
      'its uploader on a scoped key',
      { id: OWNER },
      { ...SESSION, ownerSeesReportListed: false },
      false,
    ],
  ])('a listed cover and %s', async (_, viewer, reportListedViewer, shown) => {
    dbMock.dbRead.article.findFirst.mockResolvedValue({
      id: 1,
      userId: OWNER,
      nsfwLevel: 1,
      status: ArticleStatus.Published,
      ingestion: ArticleIngestionStatus.Scanned,
      tags: [],
      content: '',
      metadata: null,
      cover: 'cover-key',
      coverImage: cover(1, false),
      bannerImage: null,
    } as never);
    dbMock.dbRead.imageConnection.findMany.mockResolvedValue([] as never);
    const article = await getArticleById({
      id: 1,
      userId: viewer?.id,
      isModerator: viewer?.isModerator,
      reportListedViewer,
    });
    expect(article.coverImage?.id).toBe(shown ? COVER : undefined);
  });

  describe('the edit form read', () => {
    const editRead = async (
      viewer: Viewer,
      reportListedViewer: { seesReportListed: boolean; ownerSeesReportListed?: boolean },
      edit = true
    ) =>
      (
        await getArticleById({
          id: 1,
          userId: viewer?.id,
          isModerator: viewer?.isModerator,
          reportListedViewer,
          edit,
        })
      ).content ?? '';
    const placeholders = (content: string) =>
      [...content.matchAll(/data-type="withheldMedia" data-id="(\d+)"/g)].map((m) => Number(m[1]));

    it("🔴 keeps the place of a listed image the owner didn't upload, without its source", async () => {
      const content = await editRead({ id: OWNER }, SESSION);
      expect(placeholders(content)).toEqual([1]);
      expect(content).not.toContain(uuid(OTHERS_BODY));
      expect(content).toContain(uuid(OWN_BODY));
    });

    it('🔴 keeps the place of every listed image for a moderator without the grant', async () => {
      const content = await editRead({ id: MOD, isModerator: true }, SESSION);
      expect(placeholders(content)).toEqual([0, 1]);
      expect(content).not.toContain(uuid(OWN_BODY));
      expect(content).not.toContain(uuid(OTHERS_BODY));
    });

    // Each listed image, as a link and as an upper-case source besides its plain image.
    const spelledEveryWay = (id: number) =>
      `<p><img src="https://image.civitai.com/abc/${uuid(id)}/width=450"></p>` +
      `<p><a href="https://image.civitai.com/abc/${uuid(id)}/original=true">src</a></p>` +
      `<p><img src="https://image.civitai.com/abc/${uuid(id).toUpperCase()}/width=450"></p>`;
    const editReadOf = async (body: string, viewer: Viewer, reportListedViewer: typeof SESSION) => {
      dbMock.dbRead.article.findFirst.mockResolvedValue({
        id: 1,
        userId: OWNER,
        nsfwLevel: 1,
        status: ArticleStatus.Published,
        ingestion: ArticleIngestionStatus.Scanned,
        tags: [],
        content: body,
        metadata: null,
        coverImage: null,
        bannerImage: null,
      } as never);
      return (await editRead(viewer, reportListedViewer)).toLowerCase();
    };

    it.each<[string, number, Viewer, typeof SESSION]>([
      ['a moderator without the grant', OWN_BODY, { id: MOD, isModerator: true }, SESSION],
      [
        'the owner on a scoped key',
        OWN_BODY,
        { id: OWNER },
        { ...SESSION, ownerSeesReportListed: false },
      ],
      ["the owner, for someone else's upload", OTHERS_BODY, { id: OWNER }, SESSION],
    ])('🔴 gives %s no form of a listed image', async (_, id, viewer, reportListedViewer) => {
      expect(await editReadOf(spelledEveryWay(id), viewer, reportListedViewer)).not.toContain(
        uuid(id)
      );
    });

    it.each<[string, Viewer, typeof SESSION]>([
      ['its uploader', { id: OWNER }, SESSION],
      [
        'a held-media viewer',
        { id: MOD, isModerator: true },
        { ...SESSION, seesReportListed: true },
      ],
    ])('gives %s the listed image (control)', async (_, viewer, reportListedViewer) => {
      expect(await editReadOf(spelledEveryWay(OWN_BODY), viewer, reportListedViewer)).toContain(
        uuid(OWN_BODY)
      );
    });

    it('🔴 keeps a link to a listed image for a moderator without the grant, without its href', async () => {
      const content = await editReadOf(
        spelledEveryWay(OWN_BODY),
        { id: MOD, isModerator: true },
        SESSION
      );
      expect(content).toContain('<a data-withheld-href="0">src</a>');
    });

    it("leaves the uploader's link to their listed image as stored (control)", async () => {
      const content = await editReadOf(spelledEveryWay(OWN_BODY), { id: OWNER }, SESSION);
      expect(content).toContain(
        `<a href="https://image.civitai.com/abc/${uuid(OWN_BODY)}/original=true">src</a>`
      );
      expect(content).not.toContain('data-withheld-href');
    });

    it('gives no placeholder to a reader who cannot edit', async () => {
      const content = await editRead({ id: STRANGER }, SESSION);
      expect(placeholders(content)).toEqual([]);
      expect(content).not.toContain(uuid(OWN_BODY));
    });

    it('is the page read for a held-media viewer (control)', async () => {
      const viewer = { id: MOD, isModerator: true };
      const reportListedViewer = { ...SESSION, seesReportListed: true };
      const page = await editRead(viewer, reportListedViewer, false);
      expect(await editRead(viewer, reportListedViewer)).toBe(page);
      expect(placeholders(page)).toEqual([]);
    });

    it("gives no placeholder on the owner's page read (control)", async () => {
      expect(placeholders(await editRead({ id: OWNER }, SESSION, false))).toEqual([]);
    });
  });
});
