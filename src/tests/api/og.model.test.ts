import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextApiRequest, NextApiResponse } from 'next';
import type * as OgImageHelpers from '~/server/utils/og-image-helpers';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as LagHelpers from '~/server/db/db-lag-helpers';
import { answerShowcaseQueries } from '~/__tests__/mocks/showcase-queries';

const { fetchImageAsDataUri } = vi.hoisted(() => ({ fetchImageAsDataUri: vi.fn() }));
vi.mock('~/server/utils/og-image-helpers', async (importOriginal) => ({
  ...(await importOriginal<typeof OgImageHelpers>()),
  fetchImageAsDataUri,
}));
// Models a recent write flagged: getDbWithoutLag routes their reads to the primary.
const { laggedModels } = vi.hoisted(() => ({ laggedModels: new Set<number>() }));
vi.mock('~/server/db/db-lag-helpers', async (importOriginal) => {
  const actual = await importOriginal<typeof LagHelpers>();
  const { dbMock } = await import('~/__tests__/mocks/db.mock');
  return {
    ...actual,
    getDbWithoutLag: async (...args: Parameters<typeof actual.getDbWithoutLag>) =>
      args[0] === 'model' && laggedModels.has(Number(args[1]))
        ? dbMock.dbWrite
        : actual.getDbWithoutLag(...args),
  };
});

import handler from '~/pages/api/og';

const OWNER_ID = 10;
const VERSION_ID = 20;

type Row = {
  id: number;
  postId: number;
  index: number;
  url: string;
  post: { userId: number; availability: string };
  nsfwLevel?: number;
  acceptableMinor?: boolean;
  minor?: boolean;
};

type MinorRule = { OR: Array<{ minor?: boolean; nsfwLevel?: { gt: number; lt: number } }> };
// The minor content rule as the card queries pass it (`minorContentNotRestrictedWhere`).
const passesMinorRule = (r: Row, and: MinorRule[] = []) =>
  and.every(({ OR }) =>
    OR.some((w) =>
      w.minor !== undefined
        ? (r.minor ?? false) === w.minor
        : (r.nsfwLevel ?? 1) > (w.nsfwLevel?.gt ?? -Infinity) &&
          (r.nsfwLevel ?? 1) < (w.nsfwLevel?.lt ?? Infinity)
    )
  );

// Evaluates the parts of the query that decide WHICH image is picked: the mocked client
// ignores `where` and `orderBy`, so without this any query would return the first row.
function fakeFindFirst(rows: Row[]) {
  return async ({ where, orderBy }: any) => {
    const p = where.post ?? {};
    const keys: Array<Record<string, 'asc' | 'desc'>> = Array.isArray(orderBy)
      ? orderBy
      : [orderBy];
    const hit = rows
      .filter((r) => where.id === undefined || r.id === where.id)
      .filter((r) => p.userId === undefined || r.post.userId === p.userId)
      .filter((r) => p.availability === undefined || r.post.availability === p.availability)
      .filter(
        (r) => where.nsfwLevel?.in === undefined || where.nsfwLevel.in.includes(r.nsfwLevel ?? 1)
      )
      .filter(
        (r) =>
          where.acceptableMinor === undefined ||
          (r.acceptableMinor ?? false) === where.acceptableMinor
      )
      .filter((r) => passesMinorRule(r, where.AND))
      .sort((a, b) => {
        for (const key of keys) {
          const [field, dir] = Object.entries(key)[0] as [keyof Row, 'asc' | 'desc'];
          const d = (a[field] as number) - (b[field] as number);
          if (d) return dir === 'asc' ? d : -d;
        }
        return 0;
      })[0];
    return hit
      ? { url: hit.url, nsfwLevel: hit.nsfwLevel ?? 1, type: 'image', width: 100, height: 100 }
      : null;
  };
}

const render = async (type = 'model') => {
  const res = {
    status: vi.fn(() => res),
    setHeader: vi.fn(() => res),
    send: vi.fn(() => res),
    json: vi.fn(() => res),
    end: vi.fn(() => res),
  } as unknown as NextApiResponse;
  await handler(
    { method: 'GET', query: { type, id: '1' }, headers: {} } as unknown as NextApiRequest,
    res
  );
};

const pickedUrl = () => {
  const url = String(fetchImageAsDataUri.mock.calls[0]?.[0] ?? '');
  return url.match(/(owner|other)-[a-z0-9-]+/)?.[0] ?? null;
};

const mockModel = (
  userId: number,
  extra: { mode?: string; coverImageId?: number; minor?: boolean; gallerySettings?: unknown } = {}
) => {
  const row = {
    name: 'M',
    description: '',
    meta: null,
    minor: false,
    sfwOnly: false,
    ...extra,
    userId,
    user: { username: 'creator', settings: null },
    modelVersions: [{ id: VERSION_ID, description: '' }],
  };
  dbMock.dbRead.model.findFirst.mockResolvedValue(row);
  // The gallery settings are rebuilt from the primary.
  dbMock.dbWrite.model.findFirst.mockResolvedValue(row);
  return row;
};

beforeEach(() => {
  vi.clearAllMocks();
  fetchImageAsDataUri.mockResolvedValue(null);
  dbMock.dbRead.modelMetric.findUnique.mockResolvedValue(null);
  mockModel(OWNER_ID);
});

describe('/api/og?type=model cover image', () => {
  it("shows the creator's image over another user's earlier-indexed one", async () => {
    dbMock.dbRead.image.findFirst.mockImplementation(
      fakeFindFirst([
        {
          id: 1,
          postId: 5,
          index: 0,
          url: 'other-first',
          post: { userId: 99, availability: 'Public' },
        },
        {
          id: 2,
          postId: 6,
          index: 1,
          url: 'owner-cover',
          post: { userId: OWNER_ID, availability: 'Public' },
        },
      ])
    );
    await render();
    expect(pickedUrl()).toBe('owner-cover');
  });

  it('skips a post that is not public', async () => {
    dbMock.dbRead.image.findFirst.mockImplementation(
      fakeFindFirst([
        {
          id: 1,
          postId: 5,
          index: 0,
          url: 'owner-hidden',
          post: { userId: OWNER_ID, availability: 'Private' },
        },
        {
          id: 2,
          postId: 6,
          index: 0,
          url: 'owner-cover',
          post: { userId: OWNER_ID, availability: 'Public' },
        },
      ])
    );
    await render();
    expect(pickedUrl()).toBe('owner-cover');
  });

  it('takes the earliest post, not the lowest index across posts, like the model page', async () => {
    dbMock.dbRead.image.findFirst.mockImplementation(
      fakeFindFirst([
        {
          id: 3,
          postId: 8,
          index: 0,
          url: 'owner-later-post',
          post: { userId: OWNER_ID, availability: 'Public' },
        },
        {
          id: 2,
          postId: 6,
          index: 1,
          url: 'owner-cover',
          post: { userId: OWNER_ID, availability: 'Public' },
        },
      ])
    );
    await render();
    expect(pickedUrl()).toBe('owner-cover');
  });

  it('renders no cover when only other users have posted', async () => {
    dbMock.dbRead.image.findFirst.mockImplementation(
      fakeFindFirst([
        {
          id: 1,
          postId: 5,
          index: 0,
          url: 'other-first',
          post: { userId: 99, availability: 'Public' },
        },
      ])
    );
    await render();
    expect(fetchImageAsDataUri).not.toHaveBeenCalled();
  });

  it("uses any user's image for a system-account model, like the model page", async () => {
    mockModel(-1);
    dbMock.dbRead.image.findFirst.mockImplementation(
      fakeFindFirst([
        {
          id: 1,
          postId: 5,
          index: 0,
          url: 'other-first',
          post: { userId: 99, availability: 'Public' },
        },
      ])
    );
    await render();
    expect(pickedUrl()).toBe('other-first');
  });

  it('renders no image of a taken-down model, neither its cover nor a showcase image', async () => {
    mockModel(OWNER_ID, { mode: 'TakenDown', coverImageId: 2 });
    dbMock.dbRead.image.findFirst.mockImplementation(
      fakeFindFirst([
        {
          id: 2,
          postId: 6,
          index: 0,
          url: 'owner-cover',
          post: { userId: OWNER_ID, availability: 'Public' },
        },
      ])
    );
    await render();
    expect(fetchImageAsDataUri).not.toHaveBeenCalled();
  });
});

describe('/api/og?type=model on a minor or SFW-only model', () => {
  // PG = 1, PG13 = 2. The gallery settings read shares the model mock, so its row carries both.
  const rows: Row[] = [
    {
      id: 1,
      postId: 5,
      index: 0,
      url: 'owner-pg13',
      nsfwLevel: 2,
      post: { userId: OWNER_ID, availability: 'Public' },
    },
    {
      id: 2,
      postId: 6,
      index: 0,
      url: 'owner-pg',
      nsfwLevel: 1,
      post: { userId: OWNER_ID, availability: 'Public' },
    },
  ];

  beforeEach(() => {
    dbMock.dbRead.image.findFirst.mockImplementation(fakeFindFirst(rows));
  });

  it('picks the image within the gallery level the owner stored', async () => {
    mockModel(OWNER_ID, { minor: true, gallerySettings: { level: 1 } });
    await render();
    expect(pickedUrl()).toBe('owner-pg');
  });

  // The replica has not seen the minor flag yet; the primary has, and the write flagged the model.
  it('reads a just-flagged hold from the primary', async () => {
    const replicaRow = mockModel(OWNER_ID, { gallerySettings: { level: 1 } });
    dbMock.dbWrite.model.findFirst.mockResolvedValue({ ...replicaRow, minor: true } as never);
    await render();
    expect(pickedUrl()).toBe('owner-pg13');

    fetchImageAsDataUri.mockClear();
    laggedModels.add(1);
    try {
      await render();
    } finally {
      laggedModels.delete(1);
    }
    expect(pickedUrl()).toBe('owner-pg');
  });

  it('picks the earliest image of an unflagged model whatever its stored level', async () => {
    mockModel(OWNER_ID, { gallerySettings: { level: 1 } });
    await render();
    expect(pickedUrl()).toBe('owner-pg13');
  });

  describe("with someone else's image featured as the cover", () => {
    const COVER = 90;
    // Featured in the model's civitai.red showcase, rated PG-13.
    beforeEach(() => {
      answerShowcaseQueries(dbMock.dbRead.$queryRaw, {
        rows: [
          { modelVersionId: 500, modelId: 1, imageId: COVER, site: 'red', source: 'Community' },
        ],
        community: [
          { id: COVER, modelVersionId: 500, site: 'red', nsfwLevel: 2, url: 'other-community' },
        ],
      });
    });

    it('skips it when it is above the gallery level', async () => {
      mockModel(OWNER_ID, { minor: true, gallerySettings: { level: 1 }, coverImageId: COVER });
      await render();
      expect(pickedUrl()).toBe('owner-pg');
    });

    it('uses it on an unflagged model', async () => {
      mockModel(OWNER_ID, { coverImageId: COVER });
      await render();
      expect(pickedUrl()).toBe('other-community');
    });
  });
});

describe('/api/og image picks for a link preview', () => {
  const ownImage = (id: number, url: string, over: Partial<Row> = {}): Row => ({
    id,
    postId: 5,
    index: id,
    url,
    post: { userId: OWNER_ID, availability: 'Public' },
    ...over,
  });

  it.each([
    ['acceptable-minor', { acceptableMinor: true }],
    ['minor-flagged and rated past the minor content limit', { minor: true, nsfwLevel: 4 }],
  ])(
    'pass over an earlier %s image to the next one, for the cover and showcase',
    async (_, over) => {
      mockModel(OWNER_ID, { coverImageId: 1 });
      dbMock.dbRead.image.findFirst.mockImplementation(
        fakeFindFirst([ownImage(1, 'owner-flagged', over), ownImage(2, 'owner-clean')])
      );
      await render();
      expect(dbMock.dbRead.image.findFirst).toHaveBeenCalledTimes(2);
      expect(pickedUrl()).toBe('owner-clean');
    }
  );

  it("pass over a post's earlier acceptable-minor image to the next one", async () => {
    dbMock.dbRead.post.findFirst.mockResolvedValue({
      title: 'P',
      detail: '',
      user: { username: 'u' },
      _count: { images: 2 },
    } as never);
    dbMock.dbRead.image.findFirst.mockImplementation(
      fakeFindFirst([
        ownImage(1, 'owner-flagged', { acceptableMinor: true }),
        ownImage(2, 'owner-clean'),
      ])
    );
    await render('post');
    expect(pickedUrl()).toBe('owner-clean');
  });

  it("show a post's first image when it is not flagged (control)", async () => {
    dbMock.dbRead.post.findFirst.mockResolvedValue({
      title: 'P',
      detail: '',
      user: { username: 'u' },
      _count: { images: 2 },
    } as never);
    dbMock.dbRead.image.findFirst.mockImplementation(
      fakeFindFirst([ownImage(1, 'owner-first'), ownImage(2, 'owner-second')])
    );
    await render('post');
    expect(pickedUrl()).toBe('owner-first');
  });
});
