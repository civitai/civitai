import { beforeEach, describe, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/logging.mock';
import { dbMock } from '~/__tests__/mocks/db.mock';
import dayjs from '~/shared/utils/dayjs';
import { TransactionType } from '~/shared/constants/buzz.constants';

// Promoting a version on the FLUX non-commercial license (Flux.2 Klein 9B) takes Buzz for a
// model that can't be sold, so a new bid is refused and a standing recurring bid isn't charged.
const { getUserBuzzAccount, createMultiAccountBuzzTransaction } = vi.hoisted(() => ({
  getUserBuzzAccount: vi.fn(),
  createMultiAccountBuzzTransaction: vi.fn(),
}));

vi.mock('~/server/services/buzz.service', () => ({
  getUserBuzzAccount,
  createMultiAccountBuzzTransaction,
  refundMultiAccountTransaction: vi.fn(),
  getMultiAccountTransactionsByPrefix: vi.fn(),
  refundTransaction: vi.fn(),
  getTransactionByExternalId: vi.fn(),
}));
vi.mock('~/server/services/image.service', () => ({
  imagesForModelVersionsCache: { fetch: vi.fn(async () => ({})) },
}));
vi.mock('~/server/services/notification.service', () => ({ createNotification: vi.fn() }));
vi.mock('~/utils/signal-client', () => ({ signalClient: { send: vi.fn(), topicSend: vi.fn() } }));
vi.mock('~/components/Auction/auction.utils', () => ({
  getModelTypesForAuction: vi.fn(() => [{ type: 'LORA', baseModels: [] }]),
  miscAuctionName: 'Misc',
}));
vi.mock('~/server/jobs/job', () => ({
  createJob: (name: string, cron: string, fn: unknown) => ({ name, cron, run: fn }),
  getJobDate: vi.fn(),
}));
vi.mock('~/server/services/model.service', () => ({
  bustFeaturedModelsCache: vi.fn(),
  getTopWeeklyEarners: vi.fn(),
}));
vi.mock('~/server/search-index', () => ({ modelsSearchIndex: { updateSync: vi.fn() } }));
vi.mock('~/server/services/home-block-cache.service', () => ({
  bustFeaturedModelsHomeBlockCache: vi.fn(),
}));

import { getModelTypesForAuction } from '~/components/Auction/auction.utils';
import { createBid } from '~/server/services/auction.service';
import { _createRecurringBids, _ineligibleModelVersionIds } from '~/server/jobs/handle-auctions';

const VERSION_ID = 5;
const version = (baseModel: string) => ({
  baseModel,
  availability: 'Public',
  nsfwLevel: 1,
  status: 'Published',
  model: {
    type: 'LORA',
    meta: null,
    poi: false,
    minor: false,
    status: 'Published',
    nsfwLevel: 1,
    nsfw: false,
    availability: 'Public',
  },
});

beforeEach(() => {
  vi.clearAllMocks();
  getUserBuzzAccount.mockResolvedValue([{ balance: 0 }]);
  createMultiAccountBuzzTransaction.mockResolvedValue({ transactionIds: ['tx'] });
});

describe('createBid on a model auction', () => {
  const bid = () =>
    createBid({
      userId: 1,
      auctionId: 20,
      entityId: VERSION_ID,
      amount: 100,
      accountTypes: ['yellow'],
    } as Parameters<typeof createBid>[0]);

  beforeEach(() => {
    dbMock.dbWrite.auction.findFirst.mockResolvedValue({
      id: 20,
      startAt: dayjs().subtract(1, 'hour').toDate(),
      endAt: dayjs().add(1, 'hour').toDate(),
      auctionBase: { id: 10, type: 'Model', ecosystem: 'Misc' },
      bids: [],
    } as never);
  });

  it.each([
    'Flux.2 Klein 9B',
    'Flux.2 Klein 9B-base',
    'Flux.3 Klein',
    'Flux.3 Klein-base',
    'Ideogram 4.0',
    'Flux.1 Krea',
    'Flux.1 Kontext',
    'Flux.2 D',
    'Stable Cascade',
  ])('refuses a bid on a %s version before reading the bidder balance', async (baseModel) => {
    dbMock.dbWrite.modelVersion.findFirst.mockResolvedValue(version(baseModel) as never);
    await expect(bid()).rejects.toThrow(
      `This model isn't commercially available at the moment. Its base model, ${baseModel}, is licensed for non-commercial use only.`
    );
    expect(getUserBuzzAccount).not.toHaveBeenCalled();
    expect(createMultiAccountBuzzTransaction).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.modelVersion.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: VERSION_ID },
        select: expect.objectContaining({ baseModel: true }),
      })
    );
  });

  it.each(['Flux.2 Klein 4B', 'SDXL 1.0', 'Flux.1 D'])(
    'a %s version passes the gate and reaches the balance check',
    async (baseModel) => {
      dbMock.dbWrite.modelVersion.findFirst.mockResolvedValue(version(baseModel) as never);
      await expect(bid()).rejects.toThrow(/don't have/);
      expect(getUserBuzzAccount).toHaveBeenCalledTimes(1);
    }
  );
});

describe('the daily recurring-bid charge', () => {
  beforeEach(() => {
    dbMock.dbWrite.bidRecurring.findMany.mockResolvedValue([
      {
        id: 100,
        userId: 1,
        entityId: VERSION_ID,
        amount: 100,
        accountType: 'yellow',
        auctionBase: { id: 10, type: 'Model' },
      },
    ] as never);
    dbMock.dbWrite.auction.findMany.mockResolvedValue([
      { id: 20, auctionBase: { id: 10, name: 'Misc' } },
    ] as never);
    dbMock.dbWrite.bid.findFirst.mockResolvedValue(null as never);
  });

  it.each([
    'Flux.2 Klein 9B',
    'Flux.2 Klein 9B-base',
    'Flux.3 Klein',
    'Flux.3 Klein-base',
    'Ideogram 4.0',
    'Flux.1 Krea',
    'Flux.1 Kontext',
    'Flux.2 D',
    'Stable Cascade',
  ])('does not charge a recurring bid on a %s version', async (baseModel) => {
    dbMock.dbWrite.modelVersion.findFirst.mockResolvedValue(version(baseModel) as never);
    await _createRecurringBids(dayjs());
    expect(createMultiAccountBuzzTransaction).not.toHaveBeenCalled();
    expect(dbMock.dbWrite.modelVersion.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: VERSION_ID },
        select: expect.objectContaining({ baseModel: true }),
      })
    );
  });

  it.each(['Flux.2 Klein 4B', 'SDXL 1.0', 'Flux.1 D'])(
    'still charges a recurring bid on a %s version',
    async (baseModel) => {
      dbMock.dbWrite.modelVersion.findFirst.mockResolvedValue(version(baseModel) as never);
      await _createRecurringBids(dayjs());
      expect(createMultiAccountBuzzTransaction).toHaveBeenCalledTimes(1);
      expect(createMultiAccountBuzzTransaction).toHaveBeenCalledWith(
        expect.objectContaining({ fromAccountId: 1, amount: 100, type: TransactionType.Bid })
      );
    }
  );
});

// A disabled base model has no auction row, so the featured-checkpoints auction must refuse it on
// the server too, not only in the bid button.
describe('the featured-checkpoints auction', () => {
  const checkpoint = (baseModel: string) => {
    const v = version(baseModel);
    return { ...v, model: { ...v.model, type: 'Checkpoint' } };
  };

  // The real list, built from the catalogue's auction rows.
  beforeEach(async () => {
    const actual = await vi.importActual<typeof import('~/components/Auction/auction.utils')>(
      '~/components/Auction/auction.utils'
    );
    vi.mocked(getModelTypesForAuction).mockImplementation(actual.getModelTypesForAuction);
  });

  it('refuses a bid on a checkpoint whose base model it does not list', async () => {
    dbMock.dbWrite.auction.findFirst.mockResolvedValue({
      id: 21,
      startAt: dayjs().subtract(1, 'hour').toDate(),
      endAt: dayjs().add(1, 'hour').toDate(),
      auctionBase: { id: 1, type: 'Model', ecosystem: null },
      bids: [],
    } as never);
    dbMock.dbWrite.modelVersion.findFirst.mockResolvedValue(checkpoint('SDXL Turbo') as never);
    await expect(
      createBid({
        userId: 1,
        auctionId: 21,
        entityId: VERSION_ID,
        amount: 100,
        accountTypes: ['yellow'],
      } as Parameters<typeof createBid>[0])
    ).rejects.toThrow('Invalid base model for this auction.');
    expect(getUserBuzzAccount).not.toHaveBeenCalled();
  });

  it('takes a hidden base model that can be auctioned', async () => {
    dbMock.dbWrite.auction.findFirst.mockResolvedValue({
      id: 21,
      startAt: dayjs().subtract(1, 'hour').toDate(),
      endAt: dayjs().add(1, 'hour').toDate(),
      auctionBase: { id: 1, type: 'Model', ecosystem: null },
      bids: [],
    } as never);
    dbMock.dbWrite.modelVersion.findFirst.mockResolvedValue(checkpoint('SDXL 1.0 LCM') as never);
    await expect(
      createBid({
        userId: 1,
        auctionId: 21,
        entityId: VERSION_ID,
        amount: 100,
        accountTypes: ['yellow'],
      } as Parameters<typeof createBid>[0])
    ).rejects.toThrow(/don't have/);
    expect(getUserBuzzAccount).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['SDXL Turbo', 0],
    ['SDXL 1.0', 1],
  ])('charges a recurring bid on a %s checkpoint %i times', async (baseModel, charges) => {
    dbMock.dbWrite.bidRecurring.findMany.mockResolvedValue([
      {
        id: 101,
        userId: 1,
        entityId: VERSION_ID,
        amount: 100,
        accountType: 'yellow',
        auctionBase: { id: 1, type: 'Model', ecosystem: null },
      },
    ] as never);
    dbMock.dbWrite.auction.findMany.mockResolvedValue([
      { id: 21, auctionBase: { id: 1, name: 'Featured Checkpoints' } },
    ] as never);
    dbMock.dbWrite.bid.findFirst.mockResolvedValue(null as never);
    dbMock.dbWrite.modelVersion.findFirst.mockResolvedValue(checkpoint(baseModel) as never);
    await _createRecurringBids(dayjs());
    expect(createMultiAccountBuzzTransaction).toHaveBeenCalledTimes(charges);
  });
});

describe('which bids can win when an auction settles', () => {
  it('in the featured-checkpoints auction, also disqualifies a base model that cannot be auctioned', async () => {
    dbMock.dbWrite.modelVersion.findMany.mockResolvedValue([
      { id: 1, status: 'Published', baseModel: 'SDXL Turbo' },
      { id: 2, status: 'Published', baseModel: 'SDXL 1.0' },
    ] as never);
    expect([...(await _ineligibleModelVersionIds([1, 2], { featuredCheckpoints: true }))]).toEqual([
      1,
    ]);
    expect([...(await _ineligibleModelVersionIds([1, 2]))]).toEqual([]);
  });

  it('disqualifies an unpublished version and any non-commercial version, so their bids are refunded', async () => {
    dbMock.dbWrite.modelVersion.findMany.mockResolvedValue([
      { id: 1, status: 'Published', baseModel: 'Flux.2 Klein 4B' },
      { id: 2, status: 'Published', baseModel: 'Flux.2 Klein 9B' },
      { id: 3, status: 'Published', baseModel: 'Flux.2 Klein 9B-base' },
      { id: 4, status: 'Unpublished', baseModel: 'SDXL 1.0' },
      { id: 5, status: 'Published', baseModel: 'Flux.3 Klein' },
      { id: 6, status: 'Published', baseModel: 'SDXL 1.0' },
    ] as never);
    expect([...(await _ineligibleModelVersionIds([1, 2, 3, 4, 5, 6]))].sort()).toEqual([
      2, 3, 4, 5,
    ]);
    expect(dbMock.dbWrite.modelVersion.findMany).toHaveBeenCalledWith({
      where: { id: { in: [1, 2, 3, 4, 5, 6] } },
      select: { id: true, status: true, baseModel: true },
    });
  });
});
