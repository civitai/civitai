import { describe, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/logging.mock';
import '~/__tests__/mocks/env.mock';

const withheld = vi.hoisted(() => ({ ids: new Set<number>() }));
vi.mock('~/server/services/collection-cover-visibility', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getModelWithheldImageIds: vi.fn(async () => withheld.ids),
}));
vi.mock('~/server/services/system-cache', () => ({
  getCategoryTags: vi.fn(async () => []),
}));

import { articleWebhooks } from '~/server/webhooks/article.webhooks';

const AUTHOR_ID = 5;
const image = (id: number, extra: Record<string, unknown> = {}) => ({
  id,
  url: `key-${id}`,
  nsfwLevel: 1,
  ingestion: 'Scanned',
  needsReview: null,
  blockedFor: null,
  // The column's default: the image's base model does not restrict it.
  modelRestricted: false,
  userId: AUTHOR_ID,
  ...extra,
});

const article = (coverImage: unknown, cover: string | null = 'cover-key') => ({
  id: 1,
  title: 't',
  cover,
  coverImage,
  user: { id: AUTHOR_ID, username: 'u', image: null },
  tags: [],
});

async function send(
  articles: unknown[],
  ids: number[] = [],
  listedIds: number[] = [],
  connections: { entityId: number; image: Record<string, unknown> }[] = [],
  /** Every image row's url, linked or not. */
  rowUrls: string[] = []
) {
  withheld.ids = new Set(ids);
  // The report-listed lookup: the only raw read here.
  const $queryRaw = vi.fn(async () => listedIds.map((id) => ({ id })));
  // A cover read without `minor` comes back without it, so a select that drops the flag fails here.
  const findMany = vi.fn(
    async (args: { select?: { coverImage?: { select?: { minor?: boolean } } } }) =>
      articles.map((row) => {
        const { coverImage } = row as { coverImage?: Record<string, unknown> | null };
        if (!coverImage || args?.select?.coverImage?.select?.minor) return row;
        const { minor: _minor, ...unflagged } = coverImage;
        return { ...(row as object), coverImage: unflagged };
      })
  );
  const payload = await articleWebhooks['new-article'].getData({
    lastSent: new Date(0),
    prisma: {
      article: { findMany },
      imageConnection: { findMany: vi.fn(async () => connections) },
      image: {
        findMany: vi.fn(async ({ where }: { where: { url: { in: string[] } } }) =>
          rowUrls.filter((url) => where.url.in.includes(url)).map((url) => ({ url }))
        ),
      },
      $queryRaw,
    },
  } as never);
  return { payload, findMany };
}

describe('new-article webhook payload', () => {
  it('sends only articles anyone may read', async () => {
    const { findMany } = await send([]);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          status: 'Published',
          tosViolation: false,
          availability: 'Public',
          unlisted: false,
        }),
      })
    );
  });

  it('sends no part of the unpublish record', async () => {
    const { payload } = await send([
      {
        ...article(image(10)),
        metadata: {
          theme: 'x',
          unpublishedReason: 'made-up-reason',
          customMessage: 'note',
          unpublishedBy: 99,
          unpublishedAt: '2026-01-01T00:00:00.000Z',
        },
      },
    ]);
    expect(payload[0].metadata).toEqual({ theme: 'x' });
  });

  it('does not reveal that a moderator set the category', async () => {
    const { payload } = await send([
      { ...article(image(10)), lockedProperties: ['userNsfwLevel', 'systemCategoryId'] },
    ]);
    expect(payload[0].lockedProperties).toEqual(['userNsfwLevel']);
  });

  it('sends a servable cover', async () => {
    const { payload } = await send([article(image(10))]);
    expect(payload[0].coverImage).toMatchObject({ id: 10 });
    expect(payload[0].cover).toEqual(expect.stringContaining('cover-key'));
  });

  it('sends a servable cover without the rule keys in its metadata', async () => {
    const ruled = {
      width: 1,
      ruleId: 'rule-csam-1',
      ruleReason: 'csam hold',
      blockPublishedAppId: 7,
    };
    const { payload } = await send([article(image(10, { metadata: ruled }))]);
    expect(payload[0].coverImage).toMatchObject({ id: 10, metadata: { width: 1 } });
    expect(JSON.stringify(payload[0].coverImage)).not.toMatch(
      /csam|ruleId|ruleReason|blockPublishedAppId/i
    );
  });

  it.each([
    ['its model withholds', image(10), [10]],
    ['is blocked', image(10, { ingestion: 'Blocked' }), []],
    ['awaits review', image(10, { needsReview: 'minor' }), []],
    ['is not scanned yet', image(10, { ingestion: 'Pending' }), []],
    ['is a restricted minor image', image(10, { minor: true, nsfwLevel: 4 }), []],
  ])('🔴 sends no cover, as image or URL, that %s', async (_, cover, ids) => {
    const { payload } = await send([article(cover)], ids);
    expect(payload[0].coverImage).toBeNull();
    expect(payload[0].cover).toBeNull();
  });

  it('🔴 sends no cover, as image or URL, that is listed on a report', async () => {
    const { payload } = await send([article(image(10))], [], [10]);
    expect(payload[0].coverImage).toBeNull();
    expect(payload[0].cover).toBeNull();
  });

  it('sends a minor-flagged PG-13 cover and an unflagged R cover, without the flag (control)', async () => {
    for (const extra of [
      { minor: true, nsfwLevel: 2 },
      { minor: false, nsfwLevel: 4 },
    ]) {
      const { payload } = await send([article(image(10, extra))]);
      expect(payload[0].coverImage).toMatchObject({ id: 10 });
      expect(payload[0].coverImage).not.toHaveProperty('minor');
    }
  });

  it('keeps the cover URL of an article with no cover image', async () => {
    const { payload } = await send([article(null)]);
    expect(payload[0].cover).toEqual(expect.stringContaining('cover-key'));
  });

  it('🔴 sends the body as a signed-out reader is served it', async () => {
    const uuids = {
      listed: '66666666-aaaa-4bbb-8ccc-666666666666',
      blocked: '88888888-aaaa-4bbb-8ccc-888888888888',
      shown: '77777777-aaaa-4bbb-8ccc-777777777777',
      unlinkedRow: '99999999-aaaa-4bbb-8ccc-999999999999',
      othersLinked: '33333333-aaaa-4bbb-8ccc-333333333333',
      rowless: '55555555-aaaa-4bbb-8ccc-555555555555',
    };
    const src = (uuid: string) => `https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/${uuid}/w`;
    const body =
      Object.values(uuids)
        .map((uuid) => `<img src="${src(uuid)}">`)
        .join('') + '<img src="https://example.com/pic.png">';
    const row = (id: number, url: string, extra: Record<string, unknown> = {}) => ({
      entityId: 1,
      image: { ...image(id), url, minor: false, tosViolation: false, ...extra },
    });
    const { payload } = await send(
      [{ ...article(null), content: body }],
      [],
      [20],
      [
        row(20, uuids.listed),
        row(21, uuids.blocked, { ingestion: 'Blocked' }),
        row(22, uuids.shown),
        // Another user's row, linked to the article.
        row(23, uuids.othersLinked, { userId: AUTHOR_ID + 1 }),
      ] as never,
      [uuids.listed, uuids.blocked, uuids.shown, uuids.unlinkedRow, uuids.othersLinked]
    );
    expect(payload[0].content).not.toContain(uuids.listed);
    expect(payload[0].content).not.toContain(uuids.blocked);
    expect(payload[0].content).not.toContain(uuids.unlinkedRow);
    expect(payload[0].content).not.toContain(uuids.othersLinked);
    expect(payload[0].content).toContain(uuids.shown);
    // Changed in civitai/civitai#11366.
    expect(payload[0].content).not.toContain(uuids.rowless);
    expect(payload[0].content).toContain('example.com/pic.png');
  });

  it('🔴 withholds a row from an article that only names it, not from the one it is linked to', async () => {
    const shared = '44444444-aaaa-4bbb-8ccc-444444444444';
    const body = `<img src="https://image.civitai.com/xG1nkqKTMzGDvpLrqFT7WA/${shared}/w">`;
    const { payload } = await send(
      [
        { ...article(null), id: 1, content: body },
        { ...article(null), id: 2, content: body },
      ],
      [],
      [],
      [
        {
          entityId: 1,
          image: { ...image(30), url: shared, minor: false, tosViolation: false },
        },
      ] as never,
      [shared]
    );
    const content = (id: number) => payload.find((item) => item.id === id)?.content;
    expect(content(1)).toContain(shared);
    expect(content(2)).not.toContain(shared);
  });
});
