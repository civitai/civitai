import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import {
  getMyServiceOfferings,
  getShopServiceOfferings,
  hasOpenServiceDeal,
  removeServiceOffering,
  setServiceOfferingStatus,
  upsertServiceOffering,
} from '~/server/services/creator-service.service';
import {
  SERVICE_MAX_ACTIVE_OFFERINGS,
  SERVICES_MIN_CREATOR_SCORE,
} from '~/shared/constants/creator-service.constants';
import { upsertServiceOfferingSchema } from '~/server/schema/creator-service.schema';
import {
  SELLER_AFFIRMATION_STATEMENT,
  SERVICES_TERMS_VERSION,
} from '~/shared/constants/creator-service-terms.constants';
import { MUTE_POINTS } from '~/shared/constants/strike.constants';
import {
  ImageIngestionStatus,
  ServiceOfferingIngestionStatus,
  ServiceOfferingStatus,
} from '~/shared/utils/prisma/enums';
import { NsfwLevel } from '~/server/common/enums';
import {
  allBrowsingLevelsFlag,
  publicBrowsingLevelsFlag,
  sfwBrowsingLevelsFlag,
} from '~/shared/constants/browsingLevel.constants';
import { visibleMatureServiceRatings } from '~/shared/constants/creator-service.constants';
import { isMatureServiceLevel } from '~/shared/constants/creator-services.constants';
import { throwOnBlockedUserContent } from '~/server/services/blocklist.service';

vi.mock('~/server/services/blocklist.service', () => ({
  throwOnBlockedUserContent: vi.fn(async () => undefined),
}));
const checks = vi.hoisted(() => ({
  scanServiceOffering: vi.fn(async () => undefined),
  requeueBlockedServiceOffering: vi.fn(async () => undefined),
  updateServiceOfferingNsfwLevels: vi.fn(async () => undefined),
  isImageOwner: vi.fn(async () => true),
}));
vi.mock('~/server/services/service-offering-moderation.adapter', () => ({
  scanServiceOffering: checks.scanServiceOffering,
  requeueBlockedServiceOffering: checks.requeueBlockedServiceOffering,
}));
vi.mock('~/server/services/nsfwLevels.service', () => ({
  updateServiceOfferingNsfwLevels: checks.updateServiceOfferingNsfwLevels,
}));
vi.mock('~/server/services/util.service', () => ({ isImageOwner: checks.isImageOwner }));

const SELLER = 7;
const fields = {
  title: 'Custom badge',
  description: 'One animated badge.',
  price: 4000,
  deliveryDays: 5,
  revisionsIncluded: 2,
  maxOpenDeals: 3,
  previewKind: 'Image' as const,
};

const seller = ({ score = SERVICES_MIN_CREATOR_SCORE, muted = false, strikePoints = 0 } = {}) => {
  dbMock.dbRead.user.findUnique.mockResolvedValue({
    meta: { scores: { total: score } },
    bannedAt: null,
    muted,
    deletedAt: null,
  } as never);
  dbMock.dbRead.userStrike.aggregate.mockResolvedValue({ _sum: { points: strikePoints } } as never);
};

const rejects = (p: Promise<unknown>) =>
  p.then(
    () => 'resolved',
    (e: Error) => e.message
  );

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbWrite.serviceOffering.count.mockResolvedValue(0 as never);
  dbMock.dbWrite.serviceOffering.create.mockResolvedValue({ id: 1 } as never);
  dbMock.dbWrite.serviceOffering.updateMany.mockResolvedValue({ count: 1 } as never);
});

describe('sell gate', () => {
  it('refuses to publish an existing draft below Beacon and writes nothing', async () => {
    seller({ score: SERVICES_MIN_CREATOR_SCORE - 1 });
    dbMock.dbWrite.serviceOffering.findFirst.mockResolvedValue({
      status: ServiceOfferingStatus.Draft,
    } as never);
    expect(
      await rejects(
        upsertServiceOffering({ sellerId: SELLER, input: { ...fields, id: 5, publish: true } })
      )
    ).toMatch(/unlocks at a Creator Score/);
    expect(dbMock.dbWrite.serviceOffering.updateMany).not.toHaveBeenCalled();
  });

  it('refuses a seller whose active strikes reach the mute threshold', async () => {
    seller({ score: SERVICES_MIN_CREATOR_SCORE * 2, strikePoints: MUTE_POINTS });
    expect(
      await rejects(
        upsertServiceOffering({ sellerId: SELLER, input: { ...fields, publish: true } })
      )
    ).toMatch(/active strikes/);
    expect(dbMock.dbWrite.serviceOffering.create).not.toHaveBeenCalled();
  });

  it('refuses to create below Beacon and writes nothing', async () => {
    seller({ score: SERVICES_MIN_CREATOR_SCORE - 1 });
    expect(
      await rejects(
        upsertServiceOffering({ sellerId: SELLER, input: { ...fields, publish: false } })
      )
    ).toMatch(/unlocks at a Creator Score/);
    expect(dbMock.dbWrite.serviceOffering.create).not.toHaveBeenCalled();
  });

  it('refuses a muted seller at any score', async () => {
    seller({ score: SERVICES_MIN_CREATOR_SCORE * 2, muted: true });
    expect(
      await rejects(
        upsertServiceOffering({ sellerId: SELLER, input: { ...fields, publish: true } })
      )
    ).toMatch(/Muted/);
    expect(dbMock.dbWrite.serviceOffering.create).not.toHaveBeenCalled();
  });

  it('refuses to activate below Beacon, but still lets the seller pause', async () => {
    seller({ score: SERVICES_MIN_CREATOR_SCORE - 1 });
    expect(
      await rejects(
        setServiceOfferingStatus({ sellerId: SELLER, input: { id: 3, status: 'Active' } })
      )
    ).toMatch(/unlocks at a Creator Score/);
    expect(dbMock.dbWrite.serviceOffering.updateMany).not.toHaveBeenCalled();

    await setServiceOfferingStatus({ sellerId: SELLER, input: { id: 3, status: 'Paused' } });
    expect(dbMock.dbWrite.serviceOffering.updateMany).toHaveBeenCalledWith({
      where: { id: 3, sellerId: SELLER, status: { in: [ServiceOfferingStatus.Active] } },
      data: { status: ServiceOfferingStatus.Paused },
    });
  });
});

describe('writes', () => {
  it('creates a draft unless published, owned by the caller', async () => {
    seller();
    await upsertServiceOffering({ sellerId: SELLER, input: { ...fields, publish: false } });
    await upsertServiceOffering({
      sellerId: SELLER,
      input: { ...fields, publish: true, affirmedTermsVersion: SERVICES_TERMS_VERSION },
    });
    const statuses = dbMock.dbWrite.serviceOffering.create.mock.calls.map(
      ([args]) => (args as { data: { status: string; sellerId: number } }).data
    );
    expect(statuses).toEqual([
      expect.objectContaining({ status: ServiceOfferingStatus.Draft, sellerId: SELLER }),
      expect.objectContaining({ status: ServiceOfferingStatus.Active, sellerId: SELLER }),
    ]);
  });

  it('refuses to publish past the active cap', async () => {
    seller();
    dbMock.dbWrite.serviceOffering.count.mockResolvedValue(SERVICE_MAX_ACTIVE_OFFERINGS as never);
    expect(
      await rejects(
        upsertServiceOffering({
          sellerId: SELLER,
          input: { ...fields, publish: true, affirmedTermsVersion: SERVICES_TERMS_VERSION },
        })
      )
    ).toMatch(/at most/);
    expect(dbMock.dbWrite.serviceOffering.create).not.toHaveBeenCalled();
  });

  it("only edits the caller's own, non-removed offering", async () => {
    seller();
    dbMock.dbWrite.serviceOffering.findFirst.mockResolvedValue(null as never);
    expect(
      await rejects(
        upsertServiceOffering({ sellerId: SELLER, input: { ...fields, id: 9, publish: false } })
      )
    ).toMatch(/not found/i);
    expect(dbMock.dbWrite.serviceOffering.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 9, sellerId: SELLER, status: { not: ServiceOfferingStatus.Removed } },
      })
    );
    expect(dbMock.dbWrite.serviceOffering.updateMany).not.toHaveBeenCalled();
  });

  it("saves the seller's choice to allow review work, and leaves it alone when omitted", async () => {
    seller();
    dbMock.dbWrite.serviceOffering.findFirst.mockResolvedValue({
      status: ServiceOfferingStatus.Active,
      sellerAffirmation: null,
      title: fields.title,
      description: fields.description,
      ingestion: 'Scanned',
      coverImageId: null,
    } as never);
    const data = () =>
      (dbMock.dbWrite.serviceOffering.updateMany.mock.calls.at(-1)?.[0] as { data: object }).data;
    await upsertServiceOffering({
      sellerId: SELLER,
      // Through the router's schema, which drops a key it does not declare.
      input: upsertServiceOfferingSchema.parse({ ...fields, id: 9, allowReviewWork: true }),
    });
    expect(data()).toMatchObject({ allowReviewWork: true });
    await upsertServiceOffering({ sellerId: SELLER, input: { ...fields, id: 9, publish: false } });
    expect(data()).not.toHaveProperty('allowReviewWork');
  });

  it('removes by status, scoped to the caller', async () => {
    await removeServiceOffering({ sellerId: SELLER, id: 4 });
    expect(dbMock.dbWrite.serviceOffering.updateMany).toHaveBeenCalledWith({
      where: { id: 4, sellerId: SELLER, status: { not: ServiceOfferingStatus.Removed } },
      data: { status: ServiceOfferingStatus.Removed },
    });
  });
});

describe('seller affirmation', () => {
  const NOT_AFFIRMED = /Confirm the seller terms/;

  it('refuses to publish a new service without the affirmation, and creates nothing', async () => {
    seller();
    expect(
      await rejects(
        upsertServiceOffering({ sellerId: SELLER, input: { ...fields, publish: true } })
      )
    ).toMatch(NOT_AFFIRMED);
    expect(
      await rejects(
        upsertServiceOffering({
          sellerId: SELLER,
          input: { ...fields, publish: true, affirmedTermsVersion: 'services-terms-1999-01-01' },
        })
      )
    ).toMatch(NOT_AFFIRMED);
    expect(dbMock.dbWrite.serviceOffering.create).not.toHaveBeenCalled();
  });

  it('refuses to publish a saved draft without it, and writes nothing', async () => {
    seller();
    dbMock.dbWrite.serviceOffering.findFirst.mockResolvedValue({
      status: ServiceOfferingStatus.Draft,
      sellerAffirmation: null,
    } as never);
    expect(
      await rejects(
        upsertServiceOffering({ sellerId: SELLER, input: { ...fields, id: 5, publish: true } })
      )
    ).toMatch(NOT_AFFIRMED);
    expect(dbMock.dbWrite.serviceOffering.updateMany).not.toHaveBeenCalled();
  });

  it('refuses to activate through setStatus without it, and writes nothing', async () => {
    seller();
    dbMock.dbWrite.serviceOffering.findFirst.mockResolvedValue({
      sellerAffirmation: null,
    } as never);
    expect(
      await rejects(
        setServiceOfferingStatus({ sellerId: SELLER, input: { id: 3, status: 'Active' } })
      )
    ).toMatch(NOT_AFFIRMED);
    expect(dbMock.dbWrite.serviceOffering.updateMany).not.toHaveBeenCalled();
  });

  it('records the agreement against the real id when a saved offering is published with the tick', async () => {
    seller();
    dbMock.dbWrite.serviceOffering.findFirst.mockResolvedValue({
      status: ServiceOfferingStatus.Paused,
      sellerAffirmation: null,
    } as never);
    await upsertServiceOffering({
      sellerId: SELLER,
      input: { ...fields, id: 8, publish: true, affirmedTermsVersion: SERVICES_TERMS_VERSION },
    });
    expect(dbMock.dbWrite.serviceOffering.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          status: ServiceOfferingStatus.Active,
          sellerAffirmation: expect.objectContaining({ userId: SELLER, offeringId: 8 }),
        }),
      })
    );
  });

  it('publishes a saved offering with the current terms on file without a tick, writing no new record', async () => {
    seller();
    dbMock.dbWrite.serviceOffering.findFirst.mockResolvedValue({
      status: ServiceOfferingStatus.Paused,
      sellerAffirmation: { version: SERVICES_TERMS_VERSION },
    } as never);
    await upsertServiceOffering({ sellerId: SELLER, input: { ...fields, id: 8, publish: true } });
    const [args] = dbMock.dbWrite.serviceOffering.updateMany.mock.calls.at(-1) as [
      { data: object }
    ];
    expect(args.data).not.toHaveProperty('sellerAffirmation');
  });

  it('answers not found, not a crash, when setStatus meets a missing offering', async () => {
    seller();
    dbMock.dbWrite.serviceOffering.findFirst.mockResolvedValue(null as never);
    expect(
      await rejects(
        setServiceOfferingStatus({ sellerId: SELLER, input: { id: 3, status: 'Active' } })
      )
    ).toMatch(/not found/i);
  });

  it('records who agreed to what, and when, against the new offering', async () => {
    seller();
    dbMock.dbWrite.serviceOffering.create.mockResolvedValue({ id: 42 } as never);
    await upsertServiceOffering({
      sellerId: SELLER,
      input: { ...fields, publish: true, affirmedTermsVersion: SERVICES_TERMS_VERSION },
    });
    expect(dbMock.dbWrite.serviceOffering.update).toHaveBeenCalledWith({
      where: { id: 42 },
      data: {
        sellerAffirmation: {
          userId: SELLER,
          offeringId: 42,
          affirmedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
          version: SERVICES_TERMS_VERSION,
          statement: SELLER_AFFIRMATION_STATEMENT,
        },
      },
    });
  });

  it('records it on a re-publish with a new tick, but not when the current one is on file', async () => {
    seller();
    const onFile = { version: SERVICES_TERMS_VERSION };
    dbMock.dbWrite.serviceOffering.findFirst.mockResolvedValue({
      sellerAffirmation: onFile,
    } as never);
    await setServiceOfferingStatus({
      sellerId: SELLER,
      input: { id: 3, status: 'Active', affirmedTermsVersion: SERVICES_TERMS_VERSION },
    });
    expect(dbMock.dbWrite.serviceOffering.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ data: { status: ServiceOfferingStatus.Active } })
    );

    dbMock.dbWrite.serviceOffering.findFirst.mockResolvedValue({
      sellerAffirmation: { version: 'services-terms-1999-01-01' },
    } as never);
    await setServiceOfferingStatus({
      sellerId: SELLER,
      input: { id: 3, status: 'Active', affirmedTermsVersion: SERVICES_TERMS_VERSION },
    });
    expect(dbMock.dbWrite.serviceOffering.updateMany).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: {
          status: ServiceOfferingStatus.Active,
          sellerAffirmation: expect.objectContaining({ userId: SELLER, offeringId: 3 }),
        },
      })
    );
  });
});

// Launch blocker (briony, 2026-10-15): offering text goes through the same blocklist guard as
// bounties, articles, posts and models, and a block refuses the write.
describe('text check', () => {
  const blocked = () =>
    vi.mocked(throwOnBlockedUserContent).mockImplementationOnce(async () => {
      throw new Error('Content blocked by content filter');
    });

  it('checks the title and description of a new offering under its own surface', async () => {
    seller();
    await upsertServiceOffering({ sellerId: SELLER, input: { ...fields, publish: false } });
    expect(throwOnBlockedUserContent).toHaveBeenCalledWith([fields.title, fields.description], {
      surface: 'creator-service-offering',
    });
  });

  it('refuses a blocked new offering and creates nothing', async () => {
    seller();
    blocked();
    expect(
      await rejects(
        upsertServiceOffering({ sellerId: SELLER, input: { ...fields, publish: true } })
      )
    ).toBe('Content blocked by content filter');
    expect(dbMock.dbWrite.serviceOffering.create).not.toHaveBeenCalled();
  });

  it('refuses a blocked edit and updates nothing', async () => {
    seller();
    dbMock.dbWrite.serviceOffering.findFirst.mockResolvedValue({
      status: ServiceOfferingStatus.Active,
    } as never);
    blocked();
    const edit = { ...fields, title: 'Edited title', description: 'Edited body', id: 5 };
    expect(
      await rejects(upsertServiceOffering({ sellerId: SELLER, input: { ...edit, publish: false } }))
    ).toBe('Content blocked by content filter');
    expect(throwOnBlockedUserContent).toHaveBeenCalledWith(['Edited title', 'Edited body'], {
      surface: 'creator-service-offering',
    });
    expect(dbMock.dbWrite.serviceOffering.updateMany).not.toHaveBeenCalled();
  });
});

describe('storefront read', () => {
  const VISITOR = 99;
  const ALL = allBrowsingLevelsFlag;
  const shopEnabled = (enabled: boolean) =>
    dbMock.dbRead.user.findUnique.mockResolvedValue({
      settings: { creatorShop: { enabled } },
    } as never);

  it('shows only Active offerings of a seller in good standing', async () => {
    shopEnabled(true);
    dbMock.dbRead.serviceOffering.findMany.mockResolvedValue([] as never);
    await getShopServiceOfferings({ userId: SELLER, viewerId: VISITOR, servable: ALL });
    expect(dbMock.dbRead.serviceOffering.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          sellerId: SELLER,
          status: ServiceOfferingStatus.Active,
          seller: { bannedAt: null, deletedAt: null, muted: false },
          maxNsfwLevel: { lte: NsfwLevel.PG13 },
          ingestion: ServiceOfferingIngestionStatus.Scanned,
          AND: [
            {
              OR: [
                { coverImageId: null },
                {
                  coverImage: {
                    ingestion: ImageIngestionStatus.Scanned,
                    needsReview: null,
                    tosViolation: false,
                    nsfwLevel: { in: [NsfwLevel.PG, NsfwLevel.PG13] },
                  },
                },
              ],
            },
          ],
        },
      })
    );
  });

  it('shows open slots as the cap minus open deals, and none for an uncapped offering', async () => {
    shopEnabled(true);
    dbMock.dbRead.serviceOffering.findMany.mockResolvedValue([
      { id: 1, maxOpenDeals: 3 },
      { id: 2, maxOpenDeals: null },
      { id: 3, maxOpenDeals: 1 },
    ] as never);
    dbMock.dbRead.$queryRaw.mockResolvedValue([
      { offeringId: 1, open: 2 },
      { offeringId: 3, open: 4 },
    ] as never);
    const offerings = await getShopServiceOfferings({
      userId: SELLER,
      viewerId: VISITOR,
      servable: ALL,
    });
    expect(offerings.map((o) => [o.id, o.slotsOpen])).toEqual([
      [1, 1],
      [2, null],
      [3, 0],
    ]);
  });

  it('lists an offering without its cover when the cover is mature and restricted, even for its seller', async () => {
    shopEnabled(true);
    const cover = (nsfwLevel: number, modelRestricted: boolean) => ({
      id: 9,
      url: 'u',
      nsfwLevel,
      modelRestricted,
    });
    dbMock.dbRead.serviceOffering.findMany.mockResolvedValue([
      { id: 1, maxOpenDeals: null, coverImage: cover(4, true) },
      { id: 2, maxOpenDeals: null, coverImage: cover(1, true) },
      { id: 3, maxOpenDeals: null, coverImage: cover(4, false) },
    ] as never);
    dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
    for (const viewerId of [VISITOR, SELLER]) {
      const offerings = await getShopServiceOfferings({ userId: SELLER, viewerId, servable: ALL });
      expect(offerings.map((o) => o.coverImage?.nsfwLevel ?? null)).toEqual([null, 1, 4]);
    }
  });

  it("hides a private shop's offerings from visitors, not from its owner", async () => {
    shopEnabled(false);
    expect(
      await rejects(getShopServiceOfferings({ userId: SELLER, viewerId: VISITOR, servable: ALL }))
    ).toBe('Shop not found');
    expect(dbMock.dbRead.serviceOffering.findMany).not.toHaveBeenCalled();

    await getShopServiceOfferings({ userId: SELLER, viewerId: SELLER, servable: ALL });
    expect(dbMock.dbRead.serviceOffering.findMany).toHaveBeenCalledTimes(1);
  });
});

// Decision (Justin, 2026-10-14): no Blue Buzz for services in v1. `acceptsBlue` keeps its column
// default of false; nothing a client sends can set it. Remove this only when Blue ships with a fee.
it('drops a client-sent acceptsBlue before it reaches the write', async () => {
  seller();
  const input = upsertServiceOfferingSchema.parse({
    ...fields,
    acceptsBlue: true,
    publish: true,
    affirmedTermsVersion: SERVICES_TERMS_VERSION,
  });
  expect(input).not.toHaveProperty('acceptsBlue');
  await upsertServiceOffering({ sellerId: SELLER, input });
  const [args] = dbMock.dbWrite.serviceOffering.create.mock.calls[0] as [{ data: object }];
  expect(args.data).not.toHaveProperty('acceptsBlue');
});

// A user whose deals are all closed has nothing to get back to, so the dark list 404s for them.
it('finds only OPEN deals on either side when deciding whether the dark list serves a user', async () => {
  dbMock.dbRead.serviceDeal.findFirst.mockResolvedValue(null as never);
  expect(await hasOpenServiceDeal(SELLER)).toBe(false);
  const [args] = dbMock.dbRead.serviceDeal.findFirst.mock.calls[0] as [
    { where: { OR: unknown; status: { in: string[] } } }
  ];
  expect(args.where.OR).toEqual([{ buyerId: SELLER }, { sellerId: SELLER }]);
  expect([...args.where.status.in].sort()).toEqual(
    ['Accepted', 'CancellationRequested', 'Delivered', 'Disputed', 'InRevision', 'Requested'].sort()
  );
  dbMock.dbRead.serviceDeal.findFirst.mockResolvedValue({ id: 1 } as never);
  expect(await hasOpenServiceDeal(SELLER)).toBe(true);
});

// Decision (Creator Services, briony 2026-10-15): SFW-always. An offering rated PG or PG-13 shows
// to everyone, everywhere, as before ratings existed; only a mature one (R and up) is held to the
// viewer's browsing level and the domain. Signed-out viewers browse at PG, so filtering every
// offering by level would hide every default (PG-13) offering from them.
describe('storefront ratings', () => {
  const VISITOR = 99;
  const shown = (browsingLevel: number | undefined, servable: number) =>
    visibleMatureServiceRatings({ browsingLevel, servable });
  const where = async (browsingLevel: number | undefined, servable: number) => {
    dbMock.dbRead.serviceOffering.findMany.mockResolvedValue([] as never);
    await getShopServiceOfferings({ userId: SELLER, viewerId: VISITOR, browsingLevel, servable });
    return dbMock.dbRead.serviceOffering.findMany.mock.calls.at(-1)?.[0]?.where;
  };
  // A row passes the read's rating filter as Prisma would apply it.
  const passes = (filter: Record<string, unknown>, rating: number) => {
    const test = (clause: { maxNsfwLevel: { lte?: number; in?: number[] } }) =>
      clause.maxNsfwLevel.lte !== undefined
        ? rating <= clause.maxNsfwLevel.lte
        : !!clause.maxNsfwLevel.in?.includes(rating);
    return 'OR' in filter
      ? (filter.OR as never[]).some(test)
      : test(filter as { maxNsfwLevel: { lte?: number } });
  };

  beforeEach(() => {
    dbMock.dbRead.user.findUnique.mockResolvedValue({
      settings: { creatorShop: { enabled: true } },
    } as never);
    dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
  });

  it('shows a PG-13 offering and hides an R one from a signed-out (PG-only) viewer', async () => {
    const filter = (await where(publicBrowsingLevelsFlag, allBrowsingLevelsFlag)) as never;
    expect(passes(filter, NsfwLevel.PG13)).toBe(true);
    expect(passes(filter, NsfwLevel.PG)).toBe(true);
    expect(passes(filter, NsfwLevel.R)).toBe(false);
  });

  it('shows mature offerings only at levels the viewer browses and the domain serves', async () => {
    const red = (await where(NsfwLevel.PG | NsfwLevel.R, allBrowsingLevelsFlag)) as never;
    expect(passes(red, NsfwLevel.R)).toBe(true);
    expect(passes(red, NsfwLevel.XXX)).toBe(false);
    expect(passes(red, NsfwLevel.PG13)).toBe(true);
    // Green serves nothing mature, whatever the viewer browses at.
    const green = (await where(allBrowsingLevelsFlag, sfwBrowsingLevelsFlag)) as never;
    expect(passes(green, NsfwLevel.R)).toBe(false);
    expect(passes(green, NsfwLevel.PG13)).toBe(true);
  });

  it('treats no level as nothing mature, never as everything', () => {
    expect(shown(undefined, allBrowsingLevelsFlag)).toEqual([]);
    expect(shown(allBrowsingLevelsFlag, allBrowsingLevelsFlag)).toEqual([
      NsfwLevel.R,
      NsfwLevel.X,
      NsfwLevel.XXX,
    ]);
    expect(isMatureServiceLevel(NsfwLevel.PG13)).toBe(false);
    expect(isMatureServiceLevel(NsfwLevel.R)).toBe(true);
  });

  it("stores the seller's rating on create, PG-13 by default, and leaves it alone on an update without one", async () => {
    seller();
    const input = upsertServiceOfferingSchema.parse({ ...fields });
    await upsertServiceOffering({ sellerId: SELLER, input });
    expect(dbMock.dbWrite.serviceOffering.create.mock.calls.at(-1)?.[0]?.data).toMatchObject({
      declaredNsfwLevel: NsfwLevel.PG13,
    });
    await upsertServiceOffering({
      sellerId: SELLER,
      input: { ...input, declaredNsfwLevel: NsfwLevel.X },
    });
    expect(dbMock.dbWrite.serviceOffering.create.mock.calls.at(-1)?.[0]?.data).toMatchObject({
      declaredNsfwLevel: NsfwLevel.X,
    });

    dbMock.dbWrite.serviceOffering.findFirst.mockResolvedValue({
      ...fields,
      status: ServiceOfferingStatus.Active,
      ingestion: ServiceOfferingIngestionStatus.Scanned,
      coverImageId: null,
    } as never);
    await upsertServiceOffering({ sellerId: SELLER, input: { ...input, id: 3 } });
    const data = dbMock.dbWrite.serviceOffering.updateMany.mock.calls.at(-1)?.[0]?.data;
    expect(data?.declaredNsfwLevel).toBeUndefined();
    expect(data?.maxNsfwLevel).toBeUndefined();
  });

  it('accepts one rating bit and refuses Blocked or a mask with a 400', () => {
    const base = { ...fields };
    // Omitted stays omitted: an update must not reset a mature offering to PG-13.
    expect(upsertServiceOfferingSchema.parse(base).declaredNsfwLevel).toBeUndefined();
    expect(
      upsertServiceOfferingSchema.safeParse({ ...base, declaredNsfwLevel: NsfwLevel.X }).success
    ).toBe(true);
    for (const bad of [NsfwLevel.Blocked, NsfwLevel.PG | NsfwLevel.R, 0, 3])
      expect(
        upsertServiceOfferingSchema.safeParse({ ...base, declaredNsfwLevel: bad }).success
      ).toBe(false);
  });
});

describe("a seller's own offerings", () => {
  it('tells which offerings have the current terms on file, and never sends the record itself', async () => {
    const row = (id: number, sellerAffirmation: unknown) =>
      ({ id, sellerAffirmation, maxNsfwLevel: NsfwLevel.PG13 } as never);
    dbMock.dbRead.serviceOffering.findMany.mockResolvedValue([
      row(1, { userId: SELLER, version: SERVICES_TERMS_VERSION }),
      row(2, null),
      row(3, { userId: SELLER, version: 'services-terms-1999-01-01' }),
    ] as never);
    const { items } = await getMyServiceOfferings({
      sellerId: SELLER,
      servable: allBrowsingLevelsFlag,
    });
    expect(items.map((i) => i.termsAffirmed)).toEqual([true, false, false]);
    for (const item of items) expect(item).not.toHaveProperty('sellerAffirmation');
  });

  it('sends a held cover with only that it is held', async () => {
    dbMock.dbRead.serviceOffering.findMany.mockResolvedValue([
      {
        id: 1,
        sellerAffirmation: null,
        maxNsfwLevel: NsfwLevel.PG13,
        coverImage: {
          id: 2,
          url: 'cover',
          userId: SELLER,
          nsfwLevel: NsfwLevel.PG,
          ingestion: 'Scanned',
          needsReview: 'minor',
          tosViolation: false,
          metadata: {
            width: 1,
            ruleId: 'rule-csam-1',
            ruleReason: 'csam hold',
            blockPublishedAppId: 7,
          },
        },
      },
    ] as never);
    const { items } = await getMyServiceOfferings({
      sellerId: SELLER,
      servable: allBrowsingLevelsFlag,
      ownerView: true,
    });

    expect(items[0].coverImage).toMatchObject({ needsReview: 'review', metadata: { width: 1 } });
    expect(JSON.stringify(items[0].coverImage)).not.toMatch(
      /csam|ruleId|ruleReason|blockPublishedAppId/i
    );
  });

  const heldOffering = () => ({
    id: 1,
    sellerAffirmation: null,
    maxNsfwLevel: NsfwLevel.PG13,
    ingestion: 'Scanned',
    coverImage: {
      id: 990_830_001,
      url: 'cover',
      userId: SELLER,
      nsfwLevel: NsfwLevel.PG,
      ingestion: 'Scanned',
      needsReview: 'minor',
      tosViolation: false,
      metadata: null,
    },
  });

  it("lists a held cover only with the owner's view", async () => {
    dbMock.dbRead.serviceOffering.findMany.mockResolvedValue([heldOffering()] as never);
    const cover = async (ownerView: boolean) =>
      (
        await getMyServiceOfferings({
          sellerId: SELLER,
          servable: allBrowsingLevelsFlag,
          ownerView,
        })
      ).items[0].coverImage;
    expect(await cover(true)).toMatchObject({ id: 990_830_001 });
    expect(await cover(false)).toBe(null);
  });

  it("returns a write's held cover only with the owner's view", async () => {
    seller();
    dbMock.dbWrite.serviceOffering.findUniqueOrThrow.mockResolvedValue(heldOffering() as never);
    const cover = async (ownerView: boolean) =>
      (
        await upsertServiceOffering({
          sellerId: SELLER,
          input: { ...fields, publish: false },
          ownerView,
        })
      )?.coverImage;
    expect(await cover(true)).toMatchObject({ id: 990_830_001 });
    expect(await cover(false)).toBe(null);
  });

  const ratingsIn = (call: unknown) =>
    (call as { where: { maxNsfwLevel: { in?: number[]; notIn?: number[] } } }).where.maxNsfwLevel;

  it('on the SFW domain, lists only PG/PG-13 and counts the mature ones, never listing them', async () => {
    dbMock.dbRead.serviceOffering.findMany.mockResolvedValue([] as never);
    dbMock.dbRead.serviceOffering.count.mockResolvedValue(3 as never);
    const mine = await getMyServiceOfferings({ sellerId: SELLER, servable: sfwBrowsingLevelsFlag });
    expect(ratingsIn(dbMock.dbRead.serviceOffering.findMany.mock.calls[0][0])).toEqual({
      in: [NsfwLevel.PG, NsfwLevel.PG13],
    });
    expect(ratingsIn(dbMock.dbRead.serviceOffering.count.mock.calls[0][0])).toEqual({
      notIn: [NsfwLevel.PG, NsfwLevel.PG13],
    });
    expect(mine.hiddenOffDomain).toBe(3);
  });

  it('where everything is served, lists every rating and counts nothing', async () => {
    dbMock.dbRead.serviceOffering.findMany.mockResolvedValue([] as never);
    const mine = await getMyServiceOfferings({ sellerId: SELLER, servable: allBrowsingLevelsFlag });
    expect(ratingsIn(dbMock.dbRead.serviceOffering.findMany.mock.calls[0][0])).toEqual({
      in: [NsfwLevel.PG, NsfwLevel.PG13, NsfwLevel.R, NsfwLevel.X, NsfwLevel.XXX],
    });
    expect(dbMock.dbRead.serviceOffering.count).not.toHaveBeenCalled();
    expect(mine.hiddenOffDomain).toBe(0);
  });

  it('keeps Removed offerings out of both the list and the count', async () => {
    dbMock.dbRead.serviceOffering.findMany.mockResolvedValue([] as never);
    dbMock.dbRead.serviceOffering.count.mockResolvedValue(0 as never);
    await getMyServiceOfferings({ sellerId: SELLER, servable: sfwBrowsingLevelsFlag });
    for (const call of [
      dbMock.dbRead.serviceOffering.findMany.mock.calls[0][0],
      dbMock.dbRead.serviceOffering.count.mock.calls[0][0],
    ])
      expect((call as { where: object }).where).toMatchObject({
        sellerId: SELLER,
        status: { not: ServiceOfferingStatus.Removed },
      });
  });
});

describe("an offering's content checks on save", () => {
  const saved = (over: Record<string, unknown> = {}) =>
    dbMock.dbWrite.serviceOffering.findFirst.mockResolvedValue({
      ...fields,
      status: ServiceOfferingStatus.Active,
      sellerAffirmation: null,
      ingestion: ServiceOfferingIngestionStatus.Scanned,
      coverImageId: null,
      ...over,
    } as never);
  const update = (input: Record<string, unknown> = {}) =>
    upsertServiceOffering({
      sellerId: SELLER,
      input: { ...fields, id: 3, publish: false, ...input },
    });
  const lastData = () => dbMock.dbWrite.serviceOffering.updateMany.mock.calls.at(-1)?.[0]?.data;

  beforeEach(() => seller());

  it('checks a new offering and recomputes its rating', async () => {
    await upsertServiceOffering({ sellerId: SELLER, input: { ...fields, publish: false } });
    expect(checks.updateServiceOfferingNsfwLevels).toHaveBeenCalledWith([1]);
    expect(checks.scanServiceOffering).toHaveBeenCalledWith(1);
    expect(checks.updateServiceOfferingNsfwLevels).toHaveBeenCalledTimes(1);
    expect(checks.scanServiceOffering).toHaveBeenCalledTimes(1);
  });

  it('sends edited text back to its check, and leaves unchanged text as it was', async () => {
    saved();
    await update({ price: 5000 });
    expect(lastData()?.ingestion).toBeUndefined();
    expect(checks.scanServiceOffering).not.toHaveBeenCalled();
    expect(checks.updateServiceOfferingNsfwLevels).toHaveBeenCalledWith([3]);

    await update({ description: 'Two animated badges.' });
    expect(lastData()).toMatchObject({
      ingestion: ServiceOfferingIngestionStatus.Pending,
      scanWorkflowId: null,
    });
    expect(checks.scanServiceOffering).toHaveBeenCalledWith(3);
    expect(checks.scanServiceOffering).toHaveBeenCalledTimes(1);
  });

  it('does not undo a block that landed while new text was being saved', async () => {
    saved();
    // The row is Blocked by now; the write only matches the state it was read in.
    dbMock.dbWrite.serviceOffering.updateMany.mockImplementationOnce((async ({
      where,
    }: {
      where: { ingestion?: string };
    }) => ({
      count: where.ingestion === undefined || where.ingestion === 'Blocked' ? 1 : 0,
    })) as never);
    await expect(update({ description: 'Two animated badges.' })).rejects.toThrow(
      'This service changed while you were editing it. Reload and try again.'
    );
    expect(checks.scanServiceOffering).not.toHaveBeenCalled();
  });

  it('hands a held offering with new text to the guarded requeue, then checks the text', async () => {
    saved({ ingestion: ServiceOfferingIngestionStatus.Blocked });
    await update({ price: 5000 });
    expect(checks.requeueBlockedServiceOffering).not.toHaveBeenCalled();
    await update({ title: 'Custom badges' });
    expect(lastData()?.ingestion).toBeUndefined();
    expect(checks.requeueBlockedServiceOffering).toHaveBeenCalledWith(3);
    expect(checks.scanServiceOffering).toHaveBeenCalledWith(3);
  });

  it("refuses another user's image as the cover, and keeps the current cover without asking", async () => {
    saved({ coverImageId: 55 });
    const image = { id: 99, url: 'k', type: 'image' as const };
    checks.isImageOwner.mockResolvedValueOnce(false);
    expect(await rejects(update({ coverImage: image }))).toBe('Invalid cover image');
    expect(checks.isImageOwner).toHaveBeenCalledWith({
      userId: SELLER,
      imageId: 99,
      allowMods: false,
    });

    checks.isImageOwner.mockClear();
    await update({ coverImage: { ...image, id: 55 } });
    expect(checks.isImageOwner).not.toHaveBeenCalled();
    expect(lastData()?.coverImageId).toBe(55);

    await update({ coverImage: null });
    expect(lastData()?.coverImageId).toBeNull();
  });
});

describe('license terms', () => {
  const NO_LICENSE = /Pick license terms/;
  const affirmed = { version: SERVICES_TERMS_VERSION };
  const draft = (extra: object = {}) =>
    dbMock.dbWrite.serviceOffering.findFirst.mockResolvedValue({
      status: ServiceOfferingStatus.Draft,
      sellerAffirmation: affirmed,
      title: fields.title,
      description: fields.description,
      licensePreset: null,
      licenseCustomText: null,
      ...extra,
    } as never);
  const written = () =>
    (dbMock.dbWrite.serviceOffering.updateMany.mock.calls.at(-1) as [{ data: object }])[0].data;

  it('refuses a seller in the rollout who publishes without picking one, and writes nothing', async () => {
    seller();
    draft();
    expect(
      await rejects(
        upsertServiceOffering({
          sellerId: SELLER,
          input: { ...fields, id: 5, publish: true },
          licenseEditor: true,
        })
      )
    ).toMatch(NO_LICENSE);
    expect(
      await rejects(
        upsertServiceOffering({
          sellerId: SELLER,
          input: { ...fields, publish: true, affirmedTermsVersion: SERVICES_TERMS_VERSION },
          licenseEditor: true,
        })
      )
    ).toMatch(NO_LICENSE);
    expect(dbMock.dbWrite.serviceOffering.updateMany).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.serviceOffering.create).not.toHaveBeenCalled();
  });

  it('publishes with a preset and stores it', async () => {
    seller();
    draft();
    await upsertServiceOffering({
      sellerId: SELLER,
      input: {
        ...fields,
        id: 5,
        publish: true,
        licensePreset: 'CommercialCredit',
        licenseAllowResale: true,
      },
      licenseEditor: true,
    });
    expect(written()).toMatchObject({
      status: ServiceOfferingStatus.Active,
      licensePreset: 'CommercialCredit',
      licenseCustomText: null,
      licenseAllowResale: true,
    });
  });

  it('never stores resale with Personal use, or custom text with a preset', async () => {
    seller();
    draft();
    await upsertServiceOffering({
      sellerId: SELLER,
      input: {
        ...fields,
        id: 5,
        publish: false,
        licensePreset: 'Personal',
        licenseAllowResale: true,
        licenseCustomText: 'left over from Custom',
      },
      licenseEditor: true,
    });
    expect(written()).toMatchObject({
      licensePreset: 'Personal',
      licenseCustomText: null,
      licenseAllowResale: false,
    });
  });

  it('refuses to clear the license of a published service, and writes nothing', async () => {
    seller();
    draft({ status: ServiceOfferingStatus.Active, licensePreset: 'Personal' });
    expect(
      await rejects(
        upsertServiceOffering({
          sellerId: SELLER,
          input: { ...fields, id: 5, publish: false, licensePreset: null },
          licenseEditor: true,
        })
      )
    ).toMatch(/keeps license terms/);
    expect(dbMock.dbWrite.serviceOffering.updateMany).not.toHaveBeenCalled();
  });

  it('refuses Custom without text', async () => {
    seller();
    draft();
    expect(
      await rejects(
        upsertServiceOffering({
          sellerId: SELLER,
          input: {
            ...fields,
            id: 5,
            publish: false,
            licensePreset: 'Custom',
            licenseCustomText: '  ',
          },
          licenseEditor: true,
        })
      )
    ).toMatch(/Write your license terms/);
    expect(dbMock.dbWrite.serviceOffering.updateMany).not.toHaveBeenCalled();
  });

  it('sends new custom text to the content check and the blocklist', async () => {
    seller();
    draft({ licensePreset: 'Custom', licenseCustomText: 'Old terms.' });
    await upsertServiceOffering({
      sellerId: SELLER,
      input: {
        ...fields,
        id: 5,
        publish: false,
        licensePreset: 'Custom',
        licenseCustomText: 'New terms.',
      },
      licenseEditor: true,
    });
    expect(written()).toMatchObject({ ingestion: ServiceOfferingIngestionStatus.Pending });
    expect(checks.scanServiceOffering).toHaveBeenCalledWith(5);
    expect(vi.mocked(throwOnBlockedUserContent).mock.calls.at(-1)?.[0]).toContain('New terms.');
  });

  it('outside the rollout, neither requires a license nor writes one sent anyway', async () => {
    seller();
    draft();
    await upsertServiceOffering({
      sellerId: SELLER,
      input: { ...fields, id: 5, publish: true, licensePreset: 'CommercialNoCredit' },
    });
    expect(written()).toMatchObject({ status: ServiceOfferingStatus.Active });
    expect(written()).not.toHaveProperty('licensePreset');
  });

  it('refuses activation through setStatus in the rollout until a license is set', async () => {
    seller();
    dbMock.dbWrite.serviceOffering.findFirst.mockResolvedValue({
      sellerAffirmation: affirmed,
      licensePreset: null,
    } as never);
    expect(
      await rejects(
        setServiceOfferingStatus({
          sellerId: SELLER,
          input: { id: 3, status: 'Active' },
          licenseRequired: true,
        })
      )
    ).toMatch(NO_LICENSE);
    expect(dbMock.dbWrite.serviceOffering.updateMany).not.toHaveBeenCalled();

    dbMock.dbWrite.serviceOffering.findFirst.mockResolvedValue({
      sellerAffirmation: affirmed,
      licensePreset: 'Personal',
    } as never);
    await setServiceOfferingStatus({
      sellerId: SELLER,
      input: { id: 3, status: 'Active' },
      licenseRequired: true,
    });
    expect(written()).toMatchObject({ status: ServiceOfferingStatus.Active });
  });
});

describe('a request form', () => {
  const FORM = {
    questions: [
      {
        type: 'pickOne' as const,
        id: 'style',
        label: 'Style',
        options: [
          { id: 'sketch', label: 'Sketch', price: 0, days: 0 },
          { id: 'color', label: 'Full color', price: 2_000, days: 1 },
        ],
      },
    ],
  };
  const saved = (extra: object = {}) =>
    dbMock.dbWrite.serviceOffering.findFirst.mockResolvedValue({
      status: ServiceOfferingStatus.Draft,
      sellerAffirmation: { version: SERVICES_TERMS_VERSION },
      title: fields.title,
      description: fields.description,
      ingestion: 'Scanned',
      licensePreset: null,
      licenseCustomText: null,
      requestForm: null,
      requestFormVersion: 2,
      ...extra,
    } as never);
  const written = () =>
    (dbMock.dbWrite.serviceOffering.updateMany.mock.calls.at(-1) as [{ data: object }])[0].data;
  const save = (input: object, licenseEditor = true) =>
    upsertServiceOffering({
      sellerId: SELLER,
      input: { ...fields, id: 5, publish: false, ...input },
      licenseEditor,
    });

  it('stores the form, its cheapest total as the "from" price, and a new version', async () => {
    seller();
    saved();
    await save({ requestForm: FORM });
    expect(written()).toMatchObject({ requestForm: FORM, fromPrice: 4_000, requestFormVersion: 3 });
  });

  it('refuses a form whose dearest answers pass the price cap, and writes nothing', async () => {
    seller();
    saved();
    const dear = structuredClone(FORM);
    dear.questions[0].options[1].price = 999_000;
    expect(await rejects(save({ requestForm: dear }))).toMatch(/at most/);
    expect(dbMock.dbWrite.serviceOffering.updateMany).not.toHaveBeenCalled();
  });

  it('checks a form left as it is again when the base price moves', async () => {
    seller();
    saved({ requestForm: FORM });
    await save({ price: 5_000 });
    expect(written()).toMatchObject({ fromPrice: 5_000, requestFormVersion: 2 });
    expect(await rejects(save({ price: 999_000 }))).toMatch(/at most/);
  });

  it('is left as it is for a seller outside the rollout', async () => {
    seller();
    saved({ requestForm: FORM });
    await save({ requestForm: null }, false);
    expect(written()).toMatchObject({ requestForm: FORM, requestFormVersion: 2 });
  });

  it('sends its labels through the text check, and a new label to the content check', async () => {
    seller();
    saved({ requestForm: FORM });
    const renamed = structuredClone(FORM);
    renamed.questions[0].options[1].label = 'Painted';
    await save({ requestForm: renamed });
    expect(vi.mocked(throwOnBlockedUserContent).mock.calls.at(-1)?.[0]).toContain('Painted');
    expect(written()).toMatchObject({ ingestion: 'Pending' });
  });

  it('writes the price as the least a buyer pays on a new service without a form', async () => {
    seller();
    await upsertServiceOffering({ sellerId: SELLER, input: { ...fields, publish: false } });
    expect(dbMock.dbWrite.serviceOffering.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ fromPrice: fields.price, requestFormVersion: 0 }),
      })
    );
  });

  it('removes the form when cleared, leaving the price as the least a buyer pays', async () => {
    seller();
    saved({ requestForm: FORM });
    await save({ requestForm: null });
    expect(written()).toMatchObject({ fromPrice: fields.price, requestFormVersion: 3 });
  });
});
