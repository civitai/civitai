import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { pgliteKysely } from '~/__tests__/pglite-kysely';
import type * as KyselyDb from '~/server/db/kyselyDb';
import { NsfwLevel } from '~/server/common/enums';
import type { ServiceOfferingFeedSort } from '~/server/schema/creator-service.schema';
import { getServiceOfferingFeedSchema } from '~/server/schema/creator-service.schema';
import {
  assertServiceOfferingViewable,
  getServiceOfferingById,
  getServiceOfferingFeed,
} from '~/server/services/creator-service.service';
import {
  BlockedByUsers,
  BlockedUsers,
  HiddenUsers,
} from '~/server/services/user-preferences.service';
import {
  allBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import {
  ImageIngestionStatus,
  ServiceOfferingIngestionStatus,
  ServiceOfferingStatus,
} from '~/shared/utils/prisma/enums';

// The deal record is Kysely SQL; it runs against real tables.
const pg = { db: null as unknown as PGlite };
vi.mock('~/server/db/kyselyDb', async (importOriginal) => ({
  ...(await importOriginal<typeof KyselyDb>()),
  kyselyRead: pgliteKysely(() => pg.db),
}));
vi.setConfig({ hookTimeout: 60_000 });
beforeAll(async () => {
  pg.db = new PGlite();
  await pg.db.exec(`
    CREATE TABLE "ServiceDeal" (
      id int PRIMARY KEY, "offeringId" int NOT NULL, "sellerId" int NOT NULL,
      status text NOT NULL, "dueAt" timestamp(3)
    );
    CREATE TABLE "ServiceDealEvent" (
      "dealId" int NOT NULL, type text NOT NULL, "createdAt" timestamp(3) NOT NULL
    );
  `);
});
afterAll(() => pg.db.close());

/**
 * The cross-seller services feed against a fixture table: `findMany` applies the `where`,
 * `orderBy`, `cursor`, `skip` and `take` the feed sends the way Prisma would, so a gate the feed
 * drops lets a row through and a paging slip repeats or skips one.
 */

type Row = {
  id: number;
  title: string;
  description: string;
  status: ServiceOfferingStatus;
  maxNsfwLevel: number;
  price: number;
  fromPrice: number | null;
  maxOpenDeals: number | null;
  createdAt: Date;
  sellerId: number;
  ingestion: ServiceOfferingIngestionStatus;
  coverImageId: number | null;
  happySortKey: number;
  coverImage: {
    ingestion: ImageIngestionStatus;
    needsReview: string | null;
    tosViolation: boolean;
    nsfwLevel: number;
    modelRestricted?: boolean;
    userId?: number;
  } | null;
  seller: {
    username: string | null;
    bannedAt: Date | null;
    deletedAt: Date | null;
    muted: boolean;
    settings: Record<string, unknown>;
  };
};

// The operators the feed's `where` uses. Anything else throws, so a new clause can't pass unread.
function matches(value: unknown, filter: unknown): boolean {
  if (filter === null || typeof filter !== 'object' || filter instanceof Date)
    return value === filter;
  return Object.entries(filter as Record<string, unknown>).every(([key, arg]) => {
    switch (key) {
      case 'OR':
        return (arg as unknown[]).some((clause) => matches(value, clause));
      case 'AND':
        return (arg as unknown[]).every((clause) => matches(value, clause));
      case 'contains': {
        // As Postgres runs Prisma's `contains`: a LIKE where an unescaped `%` or `_` is a
        // wildcard, case-sensitive unless the clause asks otherwise.
        const flags = (filter as { mode?: string }).mode === 'insensitive' ? 'i' : '';
        const pattern = (arg as string).replace(
          /\\(.)|([%_])|([^\\%_])/g,
          (_, escaped, wild, char) =>
            wild
              ? wild === '%'
                ? '.*'
                : '.'
              : (escaped ?? char).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        );
        return new RegExp(pattern, flags).test(value as string);
      }
      case 'mode':
        return true;
      case 'lte':
        return (value as number) <= (arg as number);
      // As SQL compares: NULL on either side is never greater or less.
      case 'gt':
        return value !== null && arg !== null && (value as number) > (arg as number);
      case 'lt':
        return value !== null && arg !== null && (value as number) < (arg as number);
      case 'in':
        return (arg as unknown[]).includes(value);
      case 'notIn':
        return !(arg as unknown[]).includes(value);
      case 'not':
        return !matches(value, arg);
      case 'path': {
        const { equals } = filter as { equals: unknown };
        const at = (arg as string[]).reduce<unknown>(
          (obj, step) => (obj as Record<string, unknown> | undefined)?.[step],
          value
        );
        return at === equals;
      }
      case 'equals':
        return 'path' in (filter as object) || value === arg;
      default:
        // An absent relation (`coverImage: null`) matches no filter on it.
        if (value === null && key !== 'equals') return false;
        if (typeof value !== 'object' || value === null) throw new Error(`unread operator ${key}`);
        return matches((value as Record<string, unknown>)[key], arg);
    }
  });
}

type Direction = 'asc' | 'desc' | { sort: 'asc' | 'desc'; nulls: 'first' | 'last' };
type OrderBy = Partial<Record<keyof Row, Direction>>[];
const clauses = (orderBy: OrderBy) =>
  orderBy.map((clause) => {
    const [[field, dir]] = Object.entries(clause) as [keyof Row, Direction][];
    const sort = typeof dir === 'string' ? dir : dir.sort;
    // Postgres puts NULLs last ascending and first descending, unless told.
    const nullsLast = typeof dir === 'string' ? sort === 'asc' : dir.nulls === 'last';
    return { field, sort, nullsLast };
  });
const compare = (orderBy: OrderBy) => (a: Row, b: Row) => {
  for (const { field, sort, nullsLast } of clauses(orderBy)) {
    const [x, y] = [a[field], b[field]] as [number | Date | null, number | Date | null];
    if (x === null || y === null) {
      if (x === y) continue;
      return (x === null) === nullsLast ? 1 : -1;
    }
    if (+x !== +y) return (+x < +y ? -1 : 1) * (sort === 'asc' ? 1 : -1);
  }
  return 0;
};
/**
 * Prisma's cursor: a keyset on the cursor row's values, compared in SQL, so a NULL on either side
 * is never past it. The cursor row itself is included; `skip` drops it.
 */
const fromCursor = (orderBy: OrderBy, anchor: Row) => (r: Row) => {
  for (const { field, sort } of clauses(orderBy)) {
    const [x, y] = [r[field], anchor[field]] as [number | Date | null, number | Date | null];
    if (x === null || y === null) return false;
    if (+x !== +y) return sort === 'asc' ? +x > +y : +x < +y;
  }
  return true;
};

const SELLER = 7;
const VISITOR = 99;
let nextId = 1;
const row = (patch: Partial<Omit<Row, 'seller'>> & { seller?: Partial<Row['seller']> } = {}) => {
  const { seller, ...rest } = patch;
  const id = nextId++;
  return {
    id,
    title: `Offering ${id}`,
    description: 'Custom work.',
    status: ServiceOfferingStatus.Active,
    maxNsfwLevel: NsfwLevel.PG13,
    price: 1000,
    maxOpenDeals: null,
    createdAt: new Date(Date.UTC(2026, 10, id)),
    sellerId: SELLER,
    ingestion: ServiceOfferingIngestionStatus.Scanned,
    coverImageId: null,
    happySortKey: -1,
    fromPrice: null,
    coverImage: null,
    ...rest,
    seller: {
      username: 'seller',
      bannedAt: null,
      deletedAt: null,
      muted: false,
      settings: { creatorShop: { enabled: true } },
      ...seller,
    },
  } satisfies Row;
};

let table: Row[] = [];
const feedIds = async (
  opts: {
    browsingLevel?: number;
    servable?: number;
    viewerId?: number;
    query?: string;
    sort?: ServiceOfferingFeedSort;
  } = {}
) => {
  const { items } = await getServiceOfferingFeed({
    sort: 'newest',
    limit: 50,
    servable: allBrowsingLevelsFlag,
    viewerId: VISITOR,
    ...opts,
  });
  return items.map((item) => item.id);
};

const hidden = vi.spyOn(HiddenUsers, 'getCached');
const blockedBy = vi.spyOn(BlockedByUsers, 'getCached');
const blocked = vi.spyOn(BlockedUsers, 'getCached');
const users = (...ids: number[]) => ids.map((id) => ({ id, username: `u${id}` })) as never;

beforeEach(() => {
  vi.clearAllMocks();
  nextId = 1;
  hidden.mockResolvedValue(users());
  blockedBy.mockResolvedValue(users());
  blocked.mockResolvedValue(users());
  dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
  dbMock.dbRead.serviceOffering.findFirst.mockImplementation((async (args: { where: unknown }) => {
    const found = table.find((r) => matches(r, args.where));
    return found ? { ...found, seller: { ...found.seller, id: found.sellerId } } : null;
  }) as never);
  dbMock.dbRead.user.findUnique.mockImplementation((async (args: { where: { id: number } }) => ({
    settings: table.find((r) => r.sellerId === args.where.id)?.seller.settings ?? {},
  })) as never);
  dbMock.dbRead.serviceOffering.findMany.mockImplementation((async (args: {
    where: unknown;
    orderBy: OrderBy;
    cursor?: { id: number };
    skip?: number;
    take: number;
  }) => {
    const anchor = args.cursor ? table.find((r) => r.id === args.cursor?.id) : undefined;
    const sorted = table
      .filter((r) => matches(r, args.where))
      .filter((r) => !anchor || fromCursor(args.orderBy, anchor)(r))
      .sort(compare(args.orderBy));
    return sorted.slice(args.skip ?? 0, (args.skip ?? 0) + args.take);
  }) as never);
});

describe('services feed', () => {
  it("selects the seller with their equipped cosmetics, so the card's avatar shows frame and nameplate", async () => {
    table = [row()];
    await feedIds({});
    const [args] = dbMock.dbRead.serviceOffering.findMany.mock.calls.at(-1) as [
      { select: { seller: { select: { cosmetics?: unknown } } } }
    ];
    expect(args.select.seller.select.cosmetics).toBeDefined();
  });

  it('hides an X-rated offering from an SFW viewer and shows it to one who browses X', async () => {
    const pg13 = row();
    const x = row({ maxNsfwLevel: NsfwLevel.X });
    table = [pg13, x];
    // Signed out: no level, so nothing mature.
    expect(await feedIds({ viewerId: undefined })).toEqual([pg13.id]);
    expect(await feedIds({ browsingLevel: sfwBrowsingLevelsFlag })).toEqual([pg13.id]);
    expect(await feedIds({ browsingLevel: allBrowsingLevelsFlag })).toEqual([x.id, pg13.id]);
    // A domain that serves nothing mature hides it whatever the viewer browses at.
    expect(
      await feedIds({ browsingLevel: allBrowsingLevelsFlag, servable: sfwBrowsingLevelsFlag })
    ).toEqual([pg13.id]);
  });

  it("hides an offering until its content checks, and its cover's, are done", async () => {
    const shown = row();
    const cover = (ingestion: ImageIngestionStatus) => ({
      coverImageId: 1,
      coverImage: { ingestion, needsReview: null, tosViolation: false, nsfwLevel: NsfwLevel.PG },
    });
    const withCover = row(cover(ImageIngestionStatus.Scanned));
    table = [
      shown,
      withCover,
      row({ ingestion: ServiceOfferingIngestionStatus.Pending }),
      row({ ingestion: ServiceOfferingIngestionStatus.Blocked }),
      row(cover(ImageIngestionStatus.Pending)),
    ];
    expect(await feedIds()).toEqual([withCover.id, shown.id]);
  });

  it('hides paused, draft and removed offerings', async () => {
    const active = row();
    table = [
      active,
      row({ status: ServiceOfferingStatus.Paused }),
      row({ status: ServiceOfferingStatus.Draft }),
      row({ status: ServiceOfferingStatus.Removed }),
    ];
    expect(await feedIds()).toEqual([active.id]);
  });

  it('hides offerings of banned, muted and deleted sellers, and of sellers with no username', async () => {
    const good = row();
    table = [
      good,
      row({ seller: { bannedAt: new Date() } }),
      row({ seller: { muted: true } }),
      row({ seller: { deletedAt: new Date() } }),
      row({ seller: { username: null } }),
    ];
    expect(await feedIds()).toEqual([good.id]);
  });

  it("hides a seller whose shop isn't published", async () => {
    const shown = row();
    table = [
      shown,
      row({ sellerId: 9, seller: { settings: { creatorShop: { enabled: false } } } }),
      row({ sellerId: 10, seller: { settings: {} } }),
    ];
    expect(await feedIds()).toEqual([shown.id]);
  });

  it('hides sellers the viewer hid, blocked, or was blocked by', async () => {
    const shown = row();
    table = [shown, row({ sellerId: 8 }), row({ sellerId: 11 }), row({ sellerId: 12 })];
    hidden.mockResolvedValue(users(8));
    blocked.mockResolvedValue(users(11));
    blockedBy.mockResolvedValue(users(12));
    expect(await feedIds()).toEqual([shown.id]);
    for (const cache of [hidden, blocked, blockedBy])
      expect(cache).toHaveBeenCalledWith({ userId: VISITOR });
  });

  const pageAll = async (sort: 'newest' | 'price_asc' | 'price_desc') => {
    const seen: number[] = [];
    let cursor: number | undefined;
    for (let page = 0; page < 10; page++) {
      const result = await getServiceOfferingFeed({
        sort,
        limit: 2,
        cursor,
        servable: allBrowsingLevelsFlag,
      });
      seen.push(...result.items.map((item) => item.id));
      cursor = result.nextCursor;
      if (!cursor) break;
    }
    return seen;
  };

  it.each([
    ['newest', [5, 4, 3, 2, 1]],
    ['price_asc', [3, 1, 2, 4, 5]],
    ['price_desc', [5, 4, 2, 1, 3]],
  ] as const)(
    'pages through every %s offering once, in order, as saved rows carry it',
    async (sort, expected) => {
      // Ids 2 and 4 share a price, so the id tiebreak decides their order.
      table = [300, 500, 100, 500, 900].map((price) => row({ price, fromPrice: price }));
      expect(await pageAll(sort)).toEqual(expected);
    }
  );

  // Rows saved before request forms have no fromPrice until the backfill runs.
  it.each([
    ['price_asc', [1, 2, 3, 4, 5]],
    ['price_desc', [5, 4, 3, 2, 1]],
  ] as const)(
    'pages through every %s offering once while none has a from price',
    async (sort, expected) => {
      table = [300, 500, 100, 500, 900].map((price) => row({ price }));
      expect(await pageAll(sort)).toEqual(expected);
    }
  );

  it.each([
    ['price_asc', [3, 1, 6, 2, 4, 5]],
    ['price_desc', [6, 1, 3, 5, 4, 2]],
  ] as const)(
    'pages through every %s offering once when some have a from price and some not',
    async (sort, expected) => {
      table = [
        row({ fromPrice: 300 }),
        row(),
        row({ fromPrice: 100 }),
        row(),
        row(),
        row({ fromPrice: 300 }),
      ];
      expect(await pageAll(sort)).toEqual(expected);
    }
  );

  it('sorts by the happy share, unscored offerings last, ties newest first, and pages without repeats', async () => {
    const half = row({ happySortKey: 0.5 });
    const all = row({ happySortKey: 1 });
    const unscored = row();
    const allToo = row({ happySortKey: 1 });
    table = [half, all, unscored, allToo];
    expect(await feedIds({ sort: 'happy' })).toEqual([allToo.id, all.id, half.id, unscored.id]);
    const first = await getServiceOfferingFeed({
      sort: 'happy',
      limit: 2,
      servable: allBrowsingLevelsFlag,
      viewerId: VISITOR,
    });
    const second = await getServiceOfferingFeed({
      sort: 'happy',
      limit: 2,
      cursor: first.nextCursor,
      servable: allBrowsingLevelsFlag,
      viewerId: VISITOR,
    });
    expect([...first.items, ...second.items].map((o) => o.id)).toEqual([
      allToo.id,
      all.id,
      half.id,
      unscored.id,
    ]);
  });

  describe('with a search query', () => {
    it('keeps only offerings whose title or description matches, ignoring case', async () => {
      const byTitle = row({ title: 'Anime LoRA training' });
      const byDescription = row({ description: 'I train a LoRA on your character.' });
      const other = row({ title: 'Logo design', description: 'Vector logos.' });
      table = [byTitle, byDescription, other];
      expect(await feedIds({ query: 'lora' })).toEqual([byDescription.id, byTitle.id]);
      expect(await feedIds({})).toEqual([other.id, byDescription.id, byTitle.id]);
    });

    it('never returns a mature match on civitai.com, and does on civitai.red', async () => {
      const pg = row({ title: 'Portrait commission' });
      const x = row({ title: 'Portrait commission, mature', maxNsfwLevel: NsfwLevel.X });
      table = [pg, x];
      const query = 'portrait';
      // civitai.com serves nothing mature, whatever the viewer browses at.
      expect(
        await feedIds({
          query,
          browsingLevel: allBrowsingLevelsFlag,
          servable: sfwBrowsingLevelsFlag,
        })
      ).toEqual([pg.id]);
      // civitai.red, browsing X: the same query finds it.
      expect(
        await feedIds({
          query,
          browsingLevel: allBrowsingLevelsFlag,
          servable: allBrowsingLevelsFlag,
        })
      ).toEqual([x.id, pg.id]);
    });

    it('matches `%` and `_` literally, not as wildcards', async () => {
      const discount = row({ title: '50% off portraits' });
      const other = row({ title: 'Logo design' });
      table = [discount, other];
      expect(await feedIds({ query: '%' })).toEqual([discount.id]);
      expect(await feedIds({ query: '_' })).toEqual([]);
    });

    it("on civitai.red, still hides a mature match above the viewer's browsing level", async () => {
      const r = row({ title: 'Portrait commission', maxNsfwLevel: NsfwLevel.R });
      const x = row({ title: 'Portrait commission, mature', maxNsfwLevel: NsfwLevel.X });
      table = [r, x];
      expect(
        await feedIds({
          query: 'portrait',
          browsingLevel: sfwBrowsingLevelsFlag | NsfwLevel.R,
          servable: allBrowsingLevelsFlag,
        })
      ).toEqual([r.id]);
    });

    it("never returns a muted seller's matching offering", async () => {
      const unmuted = row({ title: 'Portrait commission' });
      const muted = row({ title: 'Portrait commission', sellerId: 8, seller: { muted: true } });
      table = [unmuted, muted];
      expect(await feedIds({ query: 'portrait' })).toEqual([unmuted.id]);
    });

    it('keeps the listing rule for a match whose cover is still being checked', async () => {
      const pending = row({
        title: 'Portrait commission',
        coverImageId: 1,
        coverImage: {
          ingestion: ImageIngestionStatus.Pending,
          needsReview: null,
          tosViolation: false,
          nsfwLevel: NsfwLevel.PG,
        },
      });
      table = [pending];
      expect(await feedIds({ query: 'portrait' })).toEqual([]);
    });
  });
});

describe('the feed query input', () => {
  const parse = (query?: string) => getServiceOfferingFeedSchema.parse({ query }).query;

  it('treats a blank query as no filter, and searches on at most 100 characters', () => {
    expect(parse('   ')).toBeUndefined();
    expect(parse('  lora  ')).toBe('lora');
    expect(parse('a'.repeat(300))).toHaveLength(100);
  });
});

describe('services feed covers restricted by their base model', () => {
  const cover = (nsfwLevel: number, modelRestricted: boolean) => ({
    coverImageId: 1,
    coverImage: {
      ingestion: ImageIngestionStatus.Scanned,
      needsReview: null,
      tosViolation: false,
      nsfwLevel,
      modelRestricted,
    },
  });

  it('keeps the offering listed but withholds a mature restricted cover, even from its seller', async () => {
    const restricted = row({ maxNsfwLevel: NsfwLevel.R, ...cover(NsfwLevel.R, true) });
    const sfw = row(cover(NsfwLevel.PG, true));
    const clean = row({ maxNsfwLevel: NsfwLevel.R, ...cover(NsfwLevel.R, false) });
    table = [restricted, sfw, clean];
    for (const viewerId of [VISITOR, SELLER]) {
      const { items } = await getServiceOfferingFeed({
        sort: 'newest',
        limit: 50,
        servable: allBrowsingLevelsFlag,
        browsingLevel: allBrowsingLevelsFlag,
        viewerId,
      });
      const covers = Object.fromEntries(items.map((i) => [i.id, i.coverImage]));
      expect(covers[restricted.id]).toBeNull();
      expect(covers[sfw.id]).toMatchObject({ nsfwLevel: NsfwLevel.PG });
      expect(covers[clean.id]).toMatchObject({ nsfwLevel: NsfwLevel.R });
    }
  });
});

describe("an offering cover's review state", () => {
  const cover = (needsReview: string | null) => ({
    coverImageId: 1,
    coverImage: {
      ingestion: ImageIngestionStatus.Scanned,
      needsReview,
      tosViolation: false,
      nsfwLevel: NsfwLevel.PG,
      userId: SELLER,
    },
  });
  const feedCover = async (viewerId: number) => {
    const { items } = await getServiceOfferingFeed({
      sort: 'newest',
      limit: 50,
      servable: allBrowsingLevelsFlag,
      browsingLevel: allBrowsingLevelsFlag,
      viewerId,
    });
    return items[0]?.coverImage;
  };
  const pageCover = async (offering: Row, viewerId: number) =>
    (await getServiceOfferingById({ id: offering.id, servable: allBrowsingLevelsFlag, viewerId }))
      .coverImage;

  it('goes on the feed and the page to its uploader only', async () => {
    const listed = row(cover(null));
    table = [listed];
    expect(await feedCover(VISITOR)).not.toHaveProperty('needsReview');
    expect(await feedCover(SELLER)).toHaveProperty('needsReview', null);
    expect(await pageCover(listed, VISITOR)).not.toHaveProperty('needsReview');
    expect(await pageCover(listed, SELLER)).toHaveProperty('needsReview', null);
  });

  // The feed and a visitor's page leave out an offering under review; its seller and a moderator
  // still open its page.
  it('is withheld under a csam hold from its seller and a moderator on its page', async () => {
    const held = row({ status: ServiceOfferingStatus.Draft, ...cover('csam') });
    table = [held];
    expect(await pageCover(held, SELLER)).toBeNull();
    const asModerator = await getServiceOfferingById({
      id: held.id,
      servable: allBrowsingLevelsFlag,
      viewerId: 5,
      isModerator: true,
    });
    expect(asModerator.coverImage).toBeNull();
  });

  it("reaches its uploader on their unlisted offering's page as the owner-visible state", async () => {
    const draft = row({ status: ServiceOfferingStatus.Draft, ...cover('poi') });
    table = [draft];
    expect(await pageCover(draft, SELLER)).toHaveProperty('needsReview', 'review');
  });
});

describe('one service page', () => {
  const MOD = 5;
  const open = (
    offering: Row,
    opts: {
      viewerId?: number;
      isModerator?: boolean;
      servable?: number;
      browsingLevel?: number;
    } = {}
  ) =>
    getServiceOfferingById({
      id: offering.id,
      servable: allBrowsingLevelsFlag,
      viewerId: VISITOR,
      ...opts,
    });
  const notFound = { code: 'NOT_FOUND' };

  beforeEach(() => pg.db.exec(`DELETE FROM "ServiceDeal"; DELETE FROM "ServiceDealEvent";`));

  it('shows a listed offering to a visitor, with its open slots', async () => {
    const offering = row({ maxOpenDeals: 3 });
    table = [offering];
    dbMock.dbRead.$queryRaw.mockResolvedValue([{ offeringId: offering.id, open: 1 }] as never);
    expect(await open(offering)).toMatchObject({ id: offering.id, slotsOpen: 2 });
  });

  it('never sends an X offering to civitai.com, and does to a viewer who browses X on civitai.red', async () => {
    const x = row({ maxNsfwLevel: NsfwLevel.X });
    table = [x];
    await expect(
      open(x, { servable: sfwBrowsingLevelsFlag, browsingLevel: allBrowsingLevelsFlag })
    ).rejects.toMatchObject(notFound);
    await expect(
      open(x, { servable: sfwBrowsingLevelsFlag, viewerId: SELLER })
    ).rejects.toMatchObject(notFound);
    await expect(
      open(x, { servable: sfwBrowsingLevelsFlag, viewerId: MOD, isModerator: true })
    ).rejects.toMatchObject(notFound);
    await expect(open(x, { browsingLevel: sfwBrowsingLevelsFlag })).rejects.toMatchObject(notFound);
    expect(await open(x, { browsingLevel: allBrowsingLevelsFlag })).toMatchObject({ id: x.id });
  });

  it("hides an unpublished shop's offering from visitors, not from its seller", async () => {
    const offering = row({ seller: { settings: { creatorShop: { enabled: false } } } });
    table = [offering];
    await expect(open(offering)).rejects.toMatchObject(notFound);
    expect(await open(offering, { viewerId: SELLER })).toMatchObject({ id: offering.id });
  });

  it.each([
    ['hid', () => hidden],
    ['blocked', () => blocked],
    ['was blocked by', () => blockedBy],
  ] as const)('hides the offering of a seller the viewer %s', async (_, cache) => {
    const offering = row();
    table = [offering];
    cache().mockResolvedValue(users(SELLER));
    await expect(open(offering)).rejects.toMatchObject(notFound);
  });

  it("answers the reviews' viewer check by the same rule as the page", async () => {
    const draft = row({ status: ServiceOfferingStatus.Draft });
    const x = row({ maxNsfwLevel: NsfwLevel.X });
    const listed = row();
    table = [draft, x, listed];
    const viewable = (offering: Row, opts: { viewerId?: number; servable?: number } = {}) =>
      assertServiceOfferingViewable({
        id: offering.id,
        servable: allBrowsingLevelsFlag,
        browsingLevel: allBrowsingLevelsFlag,
        viewerId: VISITOR,
        ...opts,
      });
    await expect(viewable(draft)).rejects.toMatchObject(notFound);
    await expect(viewable(draft, { viewerId: SELLER })).resolves.toBeUndefined();
    await expect(viewable(x, { servable: sfwBrowsingLevelsFlag })).rejects.toMatchObject(notFound);
    await expect(viewable(listed)).resolves.toBeUndefined();
    hidden.mockResolvedValue(users(SELLER));
    await expect(viewable(listed)).rejects.toMatchObject(notFound);
  });

  it('shows an unlisted offering to its seller and moderators only, and a removed one to moderators only', async () => {
    const draft = row({ status: ServiceOfferingStatus.Draft });
    const paused = row({ status: ServiceOfferingStatus.Paused });
    const checking = row({ ingestion: ServiceOfferingIngestionStatus.Pending });
    const removed = row({ status: ServiceOfferingStatus.Removed });
    const banned = row({ seller: { bannedAt: new Date() } });
    table = [draft, paused, checking, removed, banned];
    for (const offering of [draft, paused, checking, removed, banned])
      await expect(open(offering)).rejects.toMatchObject(notFound);
    for (const offering of [draft, paused, checking])
      expect(await open(offering, { viewerId: SELLER })).toMatchObject({ id: offering.id });
    await expect(open(removed, { viewerId: SELLER })).rejects.toMatchObject(notFound);
    for (const offering of [draft, removed, banned])
      expect(await open(offering, { viewerId: MOD, isModerator: true })).toMatchObject({
        id: offering.id,
      });
  });

  it("counts the seller's completed deals, this offering's, and those first delivered by the due date", async () => {
    const offering = row();
    table = [offering];
    await pg.db.exec(`
      INSERT INTO "ServiceDeal" (id, "offeringId", "sellerId", status, "dueAt") VALUES
        (1, ${offering.id}, ${SELLER}, 'Completed', '2026-11-10'),
        (2, ${offering.id}, ${SELLER}, 'Completed', '2026-11-10'),
        (3, 999, ${SELLER}, 'Completed', '2026-11-10'),
        (4, ${offering.id}, ${SELLER}, 'Accepted', '2026-11-10'),
        (5, ${offering.id}, 8, 'Completed', '2026-11-10');
      INSERT INTO "ServiceDealEvent" ("dealId", type, "createdAt") VALUES
        -- On time, then redelivered after the due date for a revision: still on time.
        (1, 'Delivered', '2026-11-09'),
        (1, 'Delivered', '2026-11-12'),
        -- First delivered late.
        (2, 'Delivered', '2026-11-11'),
        (3, 'Delivered', '2026-11-08'),
        (4, 'Delivered', '2026-11-08'),
        (5, 'Delivered', '2026-11-08');
    `);
    expect((await open(offering)).record).toEqual({
      completed: 3,
      offeringCompleted: 2,
      onTime: 2,
    });
  });
});
