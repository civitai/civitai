import { Prisma } from '@prisma/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { modelFlagsFindMany } from '~/server/services/__tests__/fixtures/model-flags-find-many';
import { CrucibleStatus, MediaType } from '~/shared/utils/prisma/enums';
import { dbMock, loggingMock } from '~/__tests__/mocks';
import {
  CRUCIBLE_ENTRY_WINDOW_ORDER_MESSAGE,
  CRUCIBLE_DURATION_COSTS,
  CRUCIBLE_PRIZE_CUSTOMIZATION_COST,
  CRUCIBLE_RESOURCE_REQUIREMENTS_COST,
} from '~/shared/constants/crucible.constants';
import type * as BlocklistService from '~/server/services/blocklist.service';
import type * as BuzzService from '~/server/services/buzz.service';
import type * as CoverImageService from '~/server/services/cover-image.service';
import type * as TextModerationService from '~/server/services/text-moderation.service';
import type * as ModeModule from '~/server/services/text-scan/mode';
import type * as NotificationService from '~/server/services/notification.service';

const throwOnBlockedUserContent = vi.fn();
const resolveCoverImageId = vi.fn();
const getUserBuzzAccount = vi.fn();
const createMultiAccountBuzzTransaction = vi.fn();
const refundMultiAccountTransaction = vi.fn();
const submitTextModeration = vi.fn();
const createNotification = vi.fn();

vi.mock('~/server/services/notification.service', async (importOriginal) => ({
  ...(await importOriginal<typeof NotificationService>()),
  createNotification,
}));

vi.mock('~/server/services/text-moderation.service', async (importOriginal) => ({
  ...(await importOriginal<typeof TextModerationService>()),
  submitTextModeration,
}));

vi.mock('~/server/services/text-scan/mode', async (importOriginal) => ({
  ...(await importOriginal<typeof ModeModule>()),
  getTextScanMode: vi.fn(async () => 'off'),
}));

vi.mock('~/server/services/blocklist.service', async (importOriginal) => ({
  ...(await importOriginal<typeof BlocklistService>()),
  throwOnBlockedUserContent,
}));

vi.mock('~/server/services/cover-image.service', async (importOriginal) => ({
  ...(await importOriginal<typeof CoverImageService>()),
  resolveCoverImageId,
}));

vi.mock('~/server/services/buzz.service', async (importOriginal) => ({
  ...(await importOriginal<typeof BuzzService>()),
  getUserBuzzAccount,
  createMultiAccountBuzzTransaction,
  refundMultiAccountTransaction,
}));

const { activateScheduledCrucibles, updateCrucible } = await import(
  '~/server/services/crucible.service'
);
const { isCrucibleAwaitingReviewToStart } = await import('~/utils/crucible-helpers');

const OWNER = 4;
const HOUR = 60 * 60 * 1000;
const findUnique = dbMock.dbRead.crucible.findUnique;
const update = dbMock.dbWrite.crucible.update;
const modelVersionCount = dbMock.dbRead.modelVersion.count;
const modelVersionFindMany = dbMock.dbRead.modelVersion.findMany;

/** Every id the service asks about counts as a published, public model version. */
const allPublished = async ({ where }: { where: { id: { in: number[] } } }) => where.id.in.length;

const crucible = (overrides: Record<string, unknown> = {}) => ({
  id: 1,
  userId: OWNER,
  status: CrucibleStatus.Active,
  startAt: new Date(Date.now() - HOUR),
  endAt: new Date(Date.now() + HOUR),
  imageId: 50,
  heroImageId: null,
  buzzType: 'yellow',
  nsfwLevel: 1,
  name: 'Old name',
  description: 'Old description',
  contentType: MediaType.image,
  entryFee: 100,
  entryLimit: 1,
  freeEntriesPerUser: 0,
  maxTotalEntries: null,
  entryWarningPercent: 20,
  entryCutoffPercent: 0,
  minViewSeconds: null,
  maxClipSeconds: null,
  prizePositions: { '1': 50, '2': 30, '3': 20 },
  allowedResources: null,
  allowedBaseModels: [],
  duration: 24 * 60,
  seededPrizePool: 0,
  buzzTransactionId: null,
  seedTransactionId: null,
  ingestion: 'Scanned',
  image: { ingestion: 'Scanned' },
  ...overrides,
});
const upcoming = (overrides: Record<string, unknown> = {}) =>
  crucible({
    status: CrucibleStatus.Pending,
    startAt: new Date(Date.now() + 24 * HOUR),
    endAt: new Date(Date.now() + 48 * HOUR),
    ...overrides,
  });

const edit = (input: Record<string, unknown>, userId = OWNER, isModerator = false) =>
  updateCrucible({ id: 1, ...input, userId, isModerator } as Parameters<typeof updateCrucible>[0]);
const written = () => update.mock.calls[0][0].data as Record<string, unknown>;
const charged = () => createMultiAccountBuzzTransaction.mock.calls.map(([c]) => c.amount);
const refunded = () =>
  refundMultiAccountTransaction.mock.calls.map(([c]) => c.externalTransactionIdPrefix);

beforeEach(() => {
  vi.clearAllMocks();
  findUnique.mockResolvedValue(crucible());
  update.mockImplementation(async ({ data }: { data: object }) => ({ id: 1, ...data }));
  throwOnBlockedUserContent.mockResolvedValue(undefined);
  resolveCoverImageId.mockResolvedValue(77);
  getUserBuzzAccount.mockResolvedValue([{ balance: 1_000_000, type: 'yellow' }]);
  createMultiAccountBuzzTransaction.mockResolvedValue({ transactions: [] });
  refundMultiAccountTransaction.mockResolvedValue(undefined);
  modelVersionCount.mockImplementation(allPublished);
  modelVersionFindMany.mockResolvedValue([]);
  // clearAllMocks keeps implementations, so a test's throwing $executeRaw would outlive it.
  dbMock.dbWrite.$executeRaw.mockResolvedValue(0);
});

describe('updateCrucible — text scan', () => {
  it('puts it back under review and rescans the new text, read from the primary', async () => {
    dbMock.dbWrite.crucible.findUnique.mockResolvedValue({ name: 'New name', description: null });

    await edit({ name: 'New name' });

    expect(written()).toMatchObject({ ingestion: 'Pending', scannedAt: null });
    expect(submitTextModeration).toHaveBeenCalledWith(
      expect.objectContaining({ entityType: 'Crucible', entityId: 1, content: 'New name' })
    );
  });

  it('clears the description and rescans what is left', async () => {
    dbMock.dbWrite.crucible.findUnique.mockResolvedValue({ name: 'Old name', description: null });

    await edit({ description: null });

    expect(written()).toMatchObject({ description: null, ingestion: 'Pending' });
    expect(throwOnBlockedUserContent).toHaveBeenCalledWith(
      ['Old name', null],
      expect.objectContaining({ surface: 'crucible' })
    );
  });

  it('lets a non-moderator rename a PG crucible to a word the profanity dictionary only half-matches', async () => {
    dbMock.dbWrite.crucible.findUnique.mockResolvedValue({ name: 'Fukushima', description: null });

    await edit({ name: 'Fukushima' });

    expect(written()).toMatchObject({ name: 'Fukushima', ingestion: 'Pending' });
  });

  it('leaves the verdict alone when the text is unchanged', async () => {
    await edit({ name: 'Old name', description: 'Old description', coverImage: { url: 'x' } });

    expect(written()).not.toHaveProperty('ingestion');
    expect(submitTextModeration).not.toHaveBeenCalled();
  });
});

describe('updateCrucible — who may edit', () => {
  it('lets the owner rename a running crucible', async () => {
    await edit({ name: 'New name' });
    expect(written()).toMatchObject({ name: 'New name' });
  });

  it('refuses someone who neither owns nor moderates it', async () => {
    await expect(edit({ name: 'x' }, 99)).rejects.toThrow(/your own crucible/);
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses the owner once the end time has passed, even before finalization', async () => {
    findUnique.mockResolvedValue(crucible({ endAt: new Date(Date.now() - 1000) }));
    await expect(edit({ name: 'x' })).rejects.toThrow(/has ended/);
  });

  it('lets a moderator edit an ended crucible', async () => {
    findUnique.mockResolvedValue(crucible({ status: CrucibleStatus.Completed }));
    await edit({ name: 'Cleaned up' }, 1, true);
    expect(update).toHaveBeenCalled();
  });
});

describe('updateCrucible — once running', () => {
  it('refuses anything but the presentation from the owner, naming what is locked', async () => {
    await expect(edit({ entryFee: 200, nsfwLevel: 3 })).rejects.toThrow(
      /entry fee, content levels/
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses content-level changes from a moderator too', async () => {
    await expect(edit({ nsfwLevel: 3 }, 1, true)).rejects.toThrow(/content levels/);
    expect(update).not.toHaveBeenCalled();
  });

  it('counts a scheduled crucible whose start has passed as running, before the job flips it', async () => {
    findUnique.mockResolvedValue(upcoming({ startAt: new Date(Date.now() - 60_000) }));

    await expect(edit({ nsfwLevel: 3 })).rejects.toThrow(/content levels/);
    await expect(edit({ nsfwLevel: 3 }, 1, true)).rejects.toThrow(/content levels/);
    expect(update).not.toHaveBeenCalled();
  });

  it('never moves Buzz', async () => {
    await edit({ name: 'x', description: 'y' });
    expect(createMultiAccountBuzzTransaction).not.toHaveBeenCalled();
    expect(refundMultiAccountTransaction).not.toHaveBeenCalled();
  });
});

describe('updateCrucible — a moderator fixing a running crucible', () => {
  const MOD = 77;
  const queryRaw = dbMock.dbWrite.$queryRaw;
  const executeRaw = dbMock.dbWrite.$executeRaw;
  /** The entry-cap check reads the row lock, then the live entries. */
  const liveEntries = (total: number, perUser: number) =>
    queryRaw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ total, perUser }]);
  const sql = (call: unknown[]) => (call[0] as TemplateStringsArray).join('?');
  const modActivity = () =>
    executeRaw.mock.calls.filter((call) => sql(call).includes('"ModActivity"'));

  beforeEach(() => {
    findUnique.mockResolvedValue(crucible({ maxTotalEntries: 10, entryLimit: 3 }));
  });

  it('raises the entry cap without moving Buzz', async () => {
    await edit({ maxTotalEntries: 50 }, MOD, true);

    expect(written()).toMatchObject({ maxTotalEntries: 50 });
    expect(createMultiAccountBuzzTransaction).not.toHaveBeenCalled();
    expect(refundMultiAccountTransaction).not.toHaveBeenCalled();
  });

  it('checks a raise under the lock too, since the cap it read may be stale', async () => {
    // Another edit already raised it to 50 and 20 entries came in; this read still shows 10.
    liveEntries(20, 2);

    await expect(edit({ maxTotalEntries: 12 }, MOD, true)).rejects.toThrow(
      /can't go below the 20 entries already in/
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('removes the entry cap', async () => {
    await edit({ maxTotalEntries: null }, MOD, true);
    expect(written()).toMatchObject({ maxTotalEntries: null });
    expect(queryRaw).not.toHaveBeenCalled();
  });

  it('records the edit as moderator activity', async () => {
    await edit({ maxTotalEntries: 50 }, MOD, true);

    expect(modActivity()).toHaveLength(1);
    expect(modActivity()[0].slice(1)).toEqual([MOD, 'crucible', 'updateSettings', [1]]);
  });

  it('records no moderator activity for a presentation-only edit', async () => {
    await edit({ name: 'New name' }, MOD, true);
    expect(modActivity()).toHaveLength(0);
  });

  it('keeps the edit when the activity row fails to write', async () => {
    executeRaw.mockImplementation(async (strings: TemplateStringsArray) => {
      if (strings.join('?').includes('"ModActivity"')) throw new Error('db blip');
      return 0;
    });

    await expect(edit({ maxTotalEntries: 50 }, MOD, true)).resolves.toBeDefined();
    expect(written()).toMatchObject({ maxTotalEntries: 50 });
  });

  it('lowers the cap to exactly the live entries, reading and writing inside one transaction', async () => {
    const tx = {
      $queryRaw: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ total: 6, perUser: 2 }]),
      crucible: { update: vi.fn(async ({ data }: { data: object }) => ({ id: 1, ...data })) },
    };
    dbMock.dbWrite.$transaction.mockImplementationOnce(async (run: (client: unknown) => unknown) =>
      run(tx)
    );

    await edit({ maxTotalEntries: 6 }, MOD, true);

    expect(sql(tx.$queryRaw.mock.calls[0])).toMatch(/FOR UPDATE/);
    expect(tx.crucible.update.mock.calls[0][0].data).toMatchObject({ maxTotalEntries: 6 });
    expect(tx.$queryRaw.mock.invocationCallOrder[1]).toBeLessThan(
      tx.crucible.update.mock.invocationCallOrder[0]
    );
    expect(queryRaw).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('lowers entries per user to exactly what one entrant already has', async () => {
    findUnique.mockResolvedValue(crucible({ maxTotalEntries: 10, entryLimit: 4 }));
    liveEntries(5, 3);

    await edit({ entryLimit: 3 }, MOD, true);

    expect(written()).toMatchObject({ entryLimit: 3 });
  });

  it('refuses a cap below the entries already in, naming the count', async () => {
    liveEntries(8, 3);

    await expect(edit({ maxTotalEntries: 6 }, MOD, true)).rejects.toThrow(
      /While it's running.*maximum total entries can't go below the 8 entries already in/
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses entries per user below what one entrant already has', async () => {
    liveEntries(5, 3);

    await expect(edit({ entryLimit: 2 }, MOD, true)).rejects.toThrow(
      /entries per user can't go below 3/
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('moves the entry window', async () => {
    await edit({ entryWarningPercent: 30, entryCutoffPercent: 10 }, MOD, true);
    expect(written()).toMatchObject({ entryWarningPercent: 30, entryCutoffPercent: 10 });
  });

  it.each([
    ['entry fee', { entryFee: 200 }],
    ['seeded prize pool', { seededPrizePool: 5000 }],
    ['prize places', { prizePositions: { '1': 100 } }],
    ['free entries', { freeEntriesPerUser: 1 }],
    ['duration', { duration: 72 }],
    ['content type', { contentType: MediaType.video }],
    ['content levels', { nsfwLevel: 3 }],
  ])('refuses a change to the %s while it is running', async (label, input) => {
    await expect(edit(input, MOD, true)).rejects.toThrow(
      new RegExp(`While it's running, a crucible's ${label} can't change`)
    );
    expect(update).not.toHaveBeenCalled();
    expect(createMultiAccountBuzzTransaction).not.toHaveBeenCalled();
  });

  it('adds a required model to a list it already has', async () => {
    findUnique.mockResolvedValue(crucible({ allowedResources: [5] }));

    await edit({ allowedResources: [5, 6] }, MOD, true);

    expect(written()).toMatchObject({ allowedResources: [5, 6] });
    expect(createMultiAccountBuzzTransaction).not.toHaveBeenCalled();
  });

  it.each([
    ['adds a first one', null, [6]],
    ['swaps one out', [5], [6]],
    ['clears them', [5], []],
  ])('refuses required models when it %s', async (_, allowedResources, next) => {
    findUnique.mockResolvedValue(crucible({ allowedResources }));

    await expect(edit({ allowedResources: next }, MOD, true)).rejects.toThrow(
      /required models can only be added/
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('clears the base models but refuses a first one', async () => {
    findUnique.mockResolvedValue(crucible({ allowedBaseModels: ['SDXL 1.0'] }));
    await edit({ allowedBaseModels: [] }, MOD, true);
    expect(written()).toMatchObject({ allowedBaseModels: [] });

    update.mockClear();
    findUnique.mockResolvedValue(crucible());
    await expect(edit({ allowedBaseModels: ['SDXL 1.0'] }, MOD, true)).rejects.toThrow(
      /base models can only be added/
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('applies the moderator rules to a moderator editing their own crucible', async () => {
    await edit({ maxTotalEntries: 50 }, OWNER, true);
    expect(written()).toMatchObject({ maxTotalEntries: 50 });

    await expect(edit({ entryFee: 200 }, OWNER, true)).rejects.toThrow(
      /While it's running, a crucible's entry fee can't change/
    );
  });

  it('still refuses the creator who is not a moderator', async () => {
    await expect(edit({ maxTotalEntries: 50 })).rejects.toThrow(
      /While it's running, only a crucible's name, description and images can change \(not maximum total entries\)/
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses settings once it has ended', async () => {
    findUnique.mockResolvedValue(crucible({ status: CrucibleStatus.Completed }));

    await expect(edit({ maxTotalEntries: 50 }, MOD, true)).rejects.toThrow(/has ended/);
    expect(update).not.toHaveBeenCalled();
  });
});

describe('updateCrucible — while upcoming', () => {
  it('lets the owner change any setting', async () => {
    findUnique.mockResolvedValue(upcoming());
    await edit({ entryFee: 200, nsfwLevel: 3, entryLimit: 3 });
    expect(written()).toMatchObject({ entryFee: 200, nsfwLevel: 3, entryLimit: 3 });
  });

  it('refunds the old setup fee before charging the new one', async () => {
    findUnique.mockResolvedValue(upcoming({ buzzTransactionId: 'crucible-setup-4-old' }));

    await edit({ allowedResources: [10] });

    expect(refunded()).toEqual(['crucible-setup-4-old']);
    expect(charged()).toEqual([CRUCIBLE_RESOURCE_REQUIREMENTS_COST]);
    expect(refundMultiAccountTransaction.mock.invocationCallOrder[0]).toBeLessThan(
      createMultiAccountBuzzTransaction.mock.invocationCallOrder[0]
    );
    expect(written().buzzTransactionId).toMatch(/^crucible-setup-4-(?!old)/);
  });

  it('restricts by base model for free', async () => {
    findUnique.mockResolvedValue(upcoming());

    await edit({ allowedBaseModels: ['SDXL 1.0'] });

    expect(written()).toMatchObject({ allowedBaseModels: ['SDXL 1.0'] });
    expect(charged()).toEqual([]);
  });

  it('locks the base models once the crucible has started', async () => {
    await expect(edit({ allowedBaseModels: ['SDXL 1.0'] })).rejects.toThrow(
      /While it's running, only a crucible's name, description and images can change/
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('re-checks every allowed base model against a new content type', async () => {
    findUnique.mockResolvedValue(upcoming({ allowedBaseModels: ['SDXL 1.0'] }));

    await expect(edit({ contentType: MediaType.video })).rejects.toThrow(
      /allowed base model must make videos/
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('keeps a crucible with a starting-image check an image crucible', async () => {
    findUnique.mockResolvedValue(upcoming({ startingImageMode: 'flag' }));

    await expect(edit({ contentType: MediaType.video })).rejects.toThrow(/image crucibles only/);
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses adding a base model that makes the other media type', async () => {
    findUnique.mockResolvedValue(upcoming());

    await expect(edit({ allowedBaseModels: ['MiniMax H3'] })).rejects.toThrow(
      /allowed base model must make images/
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses swapping in a model that is not published and public', async () => {
    findUnique.mockResolvedValue(upcoming({ allowedResources: [10] }));
    modelVersionCount.mockResolvedValue(0);

    await expect(edit({ allowedResources: [11] })).rejects.toThrow(/published, public model/);
    expect(modelVersionCount).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: { in: [11] } }),
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('re-checks every required model against a new content type', async () => {
    findUnique.mockResolvedValue(upcoming({ allowedResources: [10] }));
    modelVersionFindMany.mockResolvedValue([{ baseModel: 'SDXL 1.0' }]);

    await expect(edit({ contentType: MediaType.video })).rejects.toThrow(/must make videos/);
    expect(modelVersionFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: [10] } } })
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('checks only newly added models when the content type stays', async () => {
    findUnique.mockResolvedValue(upcoming({ allowedResources: [10] }));
    modelVersionFindMany.mockImplementation(
      async ({ where }: { where: { id: { in: number[] } } }) =>
        where.id.in.map((id) => ({ baseModel: id === 10 ? 'MiniMax H3' : 'SDXL 1.0' }))
    );

    await edit({ name: 'Renamed' });
    expect(written()).toMatchObject({ name: 'Renamed' });

    await expect(edit({ allowedResources: [10, 12] })).resolves.toBeDefined();
    expect(modelVersionFindMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: { id: { in: [12] } } })
    );
  });

  it("doesn't re-check the requirements of a crucible that has started", async () => {
    findUnique.mockResolvedValue(crucible({ allowedResources: [10] }));
    modelVersionFindMany.mockResolvedValue([{ baseModel: 'MiniMax H3' }]);

    await edit({ name: 'Renamed' });

    expect(modelVersionFindMany).not.toHaveBeenCalled();
    expect(written()).toMatchObject({ name: 'Renamed' });
  });

  it('does not re-check a required model the crucible already had', async () => {
    findUnique.mockResolvedValue(upcoming({ allowedResources: [10] }));
    modelVersionCount.mockResolvedValue(0);

    await edit({ entryFee: 200 });

    expect(written()).toMatchObject({ entryFee: 200 });
  });

  it('asks the creator only for the difference', async () => {
    findUnique.mockResolvedValue(
      upcoming({ seededPrizePool: 1_000, seedTransactionId: 'crucible-seed-4-old' })
    );
    getUserBuzzAccount.mockResolvedValue([{ balance: 100, type: 'yellow' }]);

    await edit({ seededPrizePool: 1_100 });

    expect(charged()).toEqual([1_100]);
  });

  it('lets a moderator change the content levels before it starts', async () => {
    findUnique.mockResolvedValue(upcoming());
    await edit({ nsfwLevel: 3 }, 1, true);
    expect(written()).toMatchObject({ nsfwLevel: 3 });
  });

  it("keeps an upcoming crucible's settings with its owner, not a moderator", async () => {
    findUnique.mockResolvedValue(upcoming());
    await expect(edit({ entryFee: 300 }, 1, true)).rejects.toThrow(/entry fee/);
    expect(createMultiAccountBuzzTransaction).not.toHaveBeenCalled();
  });

  it('re-charges only the seed when only the seed changes', async () => {
    findUnique.mockResolvedValue(
      upcoming({ seededPrizePool: 1_000, seedTransactionId: 'crucible-seed-4-old' })
    );

    await edit({ seededPrizePool: 3_000 });

    expect(charged()).toEqual([3_000]);
    expect(written()).toMatchObject({ seededPrizePool: 3_000 });
    expect(refunded()).toEqual(['crucible-seed-4-old']);
  });

  it('charges nothing when no paid option changes', async () => {
    findUnique.mockResolvedValue(upcoming());
    await edit({ name: 'Renamed', entryFee: 300 });
    expect(createMultiAccountBuzzTransaction).not.toHaveBeenCalled();
  });

  it('charges the original amount back and keeps the settings when the new charge fails', async () => {
    findUnique.mockResolvedValue(
      upcoming({ buzzTransactionId: 'crucible-setup-4-old', prizePositions: { '1': 70, '2': 30 } })
    );
    createMultiAccountBuzzTransaction.mockRejectedValueOnce(new Error('buzz down'));

    await expect(edit({ duration: 168 })).rejects.toThrow('buzz down');

    expect(refunded()).toEqual(['crucible-setup-4-old']);
    expect(charged()).toEqual([
      CRUCIBLE_DURATION_COSTS[168] + CRUCIBLE_PRIZE_CUSTOMIZATION_COST,
      CRUCIBLE_PRIZE_CUSTOMIZATION_COST,
    ]);
    const restoreWrite = dbMock.dbWrite.crucible.updateMany.mock.calls[0][0];
    expect(restoreWrite.where).toEqual({ id: 1, status: { not: CrucibleStatus.Cancelled } });
    expect(Object.keys(restoreWrite.data)).toEqual(['buzzTransactionId']);
    expect(update).not.toHaveBeenCalled();
  });

  it('refunds the restored charge when a cancel landed mid-edit', async () => {
    findUnique.mockResolvedValue(
      upcoming({ seededPrizePool: 1_000, seedTransactionId: 'crucible-seed-4-old' })
    );
    update.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('No record was found for an update.', {
        code: 'P2025',
        clientVersion: 'test',
      })
    );
    dbMock.dbWrite.crucible.updateMany.mockResolvedValueOnce({ count: 0 });

    await expect(edit({ seededPrizePool: 2_000 })).rejects.toThrow(
      /changed while you were editing/
    );

    // Old seed refunded, new one charged, new one refunded, old one charged back, then refunded.
    expect(charged()).toEqual([2_000, 1_000]);
    expect(refunded()).toHaveLength(3);
    expect(refunded()[2]).toBe(
      createMultiAccountBuzzTransaction.mock.calls[1][0].externalTransactionIdPrefix
    );
  });

  it('refunds the new charge and charges the original back when the write fails', async () => {
    findUnique.mockResolvedValue(
      upcoming({ seededPrizePool: 1_000, seedTransactionId: 'crucible-seed-4-old' })
    );
    update.mockRejectedValueOnce(new Error('db down'));

    await expect(edit({ seededPrizePool: 2_000 })).rejects.toThrow('db down');

    expect(charged()).toEqual([2_000, 1_000]);
    expect(refunded()).toEqual([
      'crucible-seed-4-old',
      expect.stringMatching(/^crucible-seed-4-(?!old)/),
    ]);
  });

  it('logs an original charge it could not put back', async () => {
    findUnique.mockResolvedValue(
      upcoming({ seededPrizePool: 1_000, seedTransactionId: 'crucible-seed-4-old' })
    );
    createMultiAccountBuzzTransaction.mockRejectedValue(new Error('buzz down'));

    await expect(edit({ seededPrizePool: 2_000 })).rejects.toThrow('buzz down');

    expect(loggingMock.logToAxiom).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'error',
        name: 'crucible-edit-restore-failed',
        refunded: ['seed'],
      })
    );
  });

  it('writes only over the status it read, so a cancel since then is not revived', async () => {
    findUnique.mockResolvedValue(upcoming());

    await edit({ name: 'Renamed' });

    expect(update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 1, status: CrucibleStatus.Pending } })
    );
  });

  it('puts the charges back and says so when the crucible changed mid-edit', async () => {
    findUnique.mockResolvedValue(
      upcoming({ seededPrizePool: 1_000, seedTransactionId: 'crucible-seed-4-old' })
    );
    update.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('No record was found for an update.', {
        code: 'P2025',
        clientVersion: 'test',
      })
    );

    await expect(edit({ seededPrizePool: 2_000 })).rejects.toThrow(
      /changed while you were editing/
    );
    expect(charged()).toEqual([2_000, 1_000]);
  });

  it('keeps the stored prize pool equal to a changed seed, since nobody has paid in yet', async () => {
    findUnique.mockResolvedValue(
      upcoming({ seededPrizePool: 1_000, seedTransactionId: 'crucible-seed-4-old' })
    );

    await edit({ seededPrizePool: 2_000 });

    expect(written()).toMatchObject({ seededPrizePool: 2_000, prizePool: 2_000 });
  });

  it('moves the end with the start', async () => {
    findUnique.mockResolvedValue(upcoming());
    const startAt = new Date(Date.now() + 72 * HOUR);

    await edit({ startAt });

    expect(written()).toMatchObject({
      startAt,
      endAt: new Date(startAt.getTime() + 24 * HOUR),
      status: CrucibleStatus.Pending,
    });
  });

  it('refuses more prize places than the new entry cap allows', async () => {
    findUnique.mockResolvedValue(upcoming());
    await expect(edit({ maxTotalEntries: 2 })).rejects.toThrow(/more prize places/);
  });
});

describe('updateCrucible — starting it now', () => {
  const startingSends = () =>
    createNotification.mock.calls.map(([n]) => n).filter((n) => n.type === 'crucible-starting');

  beforeEach(() => {
    findUnique.mockResolvedValue(upcoming());
    dbMock.dbWrite.crucible.findUnique.mockResolvedValue({
      id: 1,
      userId: OWNER,
      name: 'Old name',
      textNsfw: false,
      ingestion: 'Scanned',
      image: { ingestion: 'Scanned' },
    });
    dbMock.dbWrite.crucibleEngagement.findMany.mockResolvedValue([
      { userId: OWNER },
      { userId: 9 },
    ]);
    dbMock.dbWrite.userEngagement.findMany.mockResolvedValue([]);
    createNotification.mockResolvedValue(undefined);
  });

  it('tells its followers, not the host, when the owner moves the start to now', async () => {
    await edit({ startAt: new Date(Date.now() - 1000) });

    expect(written()).toMatchObject({ status: CrucibleStatus.Active });
    expect(startingSends()).toEqual([
      expect.objectContaining({ key: 'crucible-starting:1', userIds: [9] }),
    ]);
  });

  it('keeps the saved edit when the read for the notification fails', async () => {
    dbMock.dbWrite.crucible.findUnique.mockRejectedValue(new Error('db hiccup'));

    await expect(edit({ startAt: new Date(Date.now() - 1000) })).resolves.toBeDefined();
  });

  it('sends nothing for an edit to one already running', async () => {
    findUnique.mockResolvedValue(crucible());
    update.mockImplementation(async ({ data }: { data: object }) => ({ ...crucible(), ...data }));

    await edit({ coverImage: { url: 'x' } });

    expect(startingSends()).toEqual([]);
  });

  it('sends nothing when the new start is still ahead', async () => {
    await edit({ startAt: new Date(Date.now() + 72 * HOUR) });

    expect(written()).toMatchObject({ status: CrucibleStatus.Pending });
    expect(startingSends()).toEqual([]);
  });
});

describe('updateCrucible — starting it now before its review finishes', () => {
  const past = () => new Date(Date.now() - 1000);
  const startingSends = () =>
    createNotification.mock.calls.map(([n]) => n).filter((n) => n.type === 'crucible-starting');

  beforeEach(() => {
    dbMock.dbWrite.crucible.findUnique.mockResolvedValue({
      id: 1,
      userId: OWNER,
      name: 'Old name',
      description: 'Old description',
      textNsfw: false,
      ingestion: 'Pending',
      image: { ingestion: 'Scanned' },
    });
    dbMock.dbWrite.crucibleEngagement.findMany.mockResolvedValue([{ userId: 9 }]);
    dbMock.dbWrite.userEngagement.findMany.mockResolvedValue([]);
    createNotification.mockResolvedValue(undefined);
  });

  it('stays upcoming while its text is under review, and tells the host it starts after review', async () => {
    findUnique.mockResolvedValue(upcoming({ ingestion: 'Pending' }));

    const result = await edit({ startAt: past() });

    expect(written()).toMatchObject({ status: CrucibleStatus.Pending });
    expect((written().startAt as Date).getTime()).toBeLessThanOrEqual(Date.now());
    expect(isCrucibleAwaitingReviewToStart(result)).toBe(true);
    expect(startingSends()).toEqual([]);
  });

  it('stays upcoming while its cover is under review', async () => {
    findUnique.mockResolvedValue(upcoming({ image: { ingestion: 'Pending' } }));

    await edit({ startAt: past() });

    expect(written()).toMatchObject({ status: CrucibleStatus.Pending });
  });

  it('stays upcoming when the same save changes its text, which goes back under review', async () => {
    findUnique.mockResolvedValue(upcoming());

    await edit({ startAt: past(), name: 'New name' });

    expect(written()).toMatchObject({ status: CrucibleStatus.Pending, ingestion: 'Pending' });
  });

  it('stays upcoming when the same save swaps in a cover still under review', async () => {
    findUnique.mockResolvedValue(upcoming());
    dbMock.dbRead.image.findUnique.mockResolvedValue({ ingestion: 'Pending' });

    await edit({ startAt: past(), coverImage: { url: 'new-cover' } });

    expect(written()).toMatchObject({ status: CrucibleStatus.Pending });
  });

  it('stays upcoming when its new cover cannot be read yet', async () => {
    findUnique.mockResolvedValue(upcoming());
    dbMock.dbRead.image.findUnique.mockResolvedValue(null);

    await edit({ startAt: past(), coverImage: { url: 'new-cover' } });

    expect(written()).toMatchObject({ status: CrucibleStatus.Pending });
  });

  it('opens at once with a new cover that has already passed', async () => {
    findUnique.mockResolvedValue(upcoming());
    dbMock.dbRead.image.findUnique.mockResolvedValue({ ingestion: 'Scanned' });

    await edit({ startAt: past(), coverImage: { url: 'new-cover' } });

    expect(written()).toMatchObject({ status: CrucibleStatus.Active });
  });

  it('stays upcoming when another edit put it back under review before this one saved', async () => {
    findUnique.mockResolvedValue(upcoming());
    // The row only matches without the scan check, as after a concurrent rename.
    update.mockImplementation(async ({ where, data }: { where: object; data: object }) => {
      if ('ingestion' in where)
        throw new Prisma.PrismaClientKnownRequestError('No record', {
          code: 'P2025',
          clientVersion: 'test',
        });
      return { id: 1, ...data };
    });

    const result = await edit({ startAt: past() });

    expect(result).toMatchObject({ status: CrucibleStatus.Pending });
    expect(isCrucibleAwaitingReviewToStart(result)).toBe(true);
  });

  it('still refuses an edit that lost the race to a status change', async () => {
    findUnique.mockResolvedValue(upcoming());
    update.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('No record', {
        code: 'P2025',
        clientVersion: 'test',
      })
    );

    await expect(edit({ startAt: past() })).rejects.toThrow(/changed while you were editing/);
  });

  it('opens at once when both have passed and the save changes neither', async () => {
    findUnique.mockResolvedValue(upcoming());

    const result = await edit({ startAt: past() });

    expect(written()).toMatchObject({ status: CrucibleStatus.Active });
    expect(isCrucibleAwaitingReviewToStart(result)).toBe(false);
  });

  it('does not say it starts after review when its start is still ahead', async () => {
    findUnique.mockResolvedValue(upcoming({ ingestion: 'Pending' }));

    const result = await edit({ startAt: new Date(Date.now() + 72 * HOUR) });

    expect(isCrucibleAwaitingReviewToStart(result)).toBe(false);
  });

  it('is opened by the job once its review passes, which tells followers once', async () => {
    findUnique.mockResolvedValue(upcoming({ ingestion: 'Pending' }));
    await edit({ startAt: past() });
    const held = written();
    expect(held).toMatchObject({ status: CrucibleStatus.Pending });

    dbMock.dbWrite.crucible.findMany.mockResolvedValue([
      {
        id: 1,
        userId: OWNER,
        name: 'Old name',
        textNsfw: false,
        ingestion: 'Scanned',
        image: { ingestion: 'Scanned' },
      },
    ]);
    dbMock.dbWrite.crucible.updateMany.mockResolvedValue({ count: 1 });
    await expect(activateScheduledCrucibles()).resolves.toBe(1);

    const { where } = dbMock.dbWrite.crucible.findMany.mock.calls[0][0];
    expect(where.startAt.lte.getTime()).toBeGreaterThanOrEqual((held.startAt as Date).getTime());
    expect(startingSends()).toEqual([
      expect.objectContaining({ key: 'crucible-starting:1', userIds: [9] }),
    ]);
  });
});

describe('updateCrucible — required models unsuitable for mature content', () => {
  const R = 1 | 2 | 4;
  /** Version 12 is flagged; the media-type check's query gets nothing back. */
  const withFlaggedVersion12 = () =>
    modelVersionFindMany.mockImplementation(
      modelFlagsFindMany((id) => ({ minor: id === 12, sfwOnly: false }))
    );

  it('refuses raising the content level to R+ while a flagged model is required', async () => {
    findUnique.mockResolvedValue(upcoming({ allowedResources: [10, 12] }));
    withFlaggedVersion12();

    await expect(edit({ nsfwLevel: R })).rejects.toThrow(/PG and PG-13/);
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses adding a flagged model to an R+ crucible', async () => {
    findUnique.mockResolvedValue(upcoming({ nsfwLevel: R, allowedResources: [10] }));
    withFlaggedVersion12();

    await expect(edit({ allowedResources: [10, 12] })).rejects.toThrow(/PG and PG-13/);
    expect(update).not.toHaveBeenCalled();
  });

  it('still lets an R+ crucible that already requires one take an edit that changes neither', async () => {
    findUnique.mockResolvedValue(upcoming({ nsfwLevel: R, allowedResources: [12] }));
    withFlaggedVersion12();

    await expect(edit({ name: 'Renamed' })).resolves.toBeDefined();
    expect(update).toHaveBeenCalled();
  });

  it('lets a moderator lower it to PG-13 even though a flagged model is required', async () => {
    findUnique.mockResolvedValue(upcoming({ nsfwLevel: R, allowedResources: [12] }));
    withFlaggedVersion12();

    await expect(edit({ nsfwLevel: 1 | 2 }, 1, true)).resolves.toBeDefined();
  });
});

describe('updateCrucible — free entries', () => {
  // Deliberately not moderator-only.
  it('lets an owner who is not a moderator set them on an upcoming crucible', async () => {
    findUnique.mockResolvedValue(upcoming({ entryLimit: 3 }));

    await edit({ freeEntriesPerUser: 2 });

    expect(written().freeEntriesPerUser).toBe(2);
  });

  it('keeps the free entries an edit leaves out', async () => {
    findUnique.mockResolvedValue(upcoming({ entryLimit: 3, freeEntriesPerUser: 1 }));

    await edit({ entryFee: 200 });

    expect(written()).toMatchObject({ entryFee: 200, freeEntriesPerUser: 1 });
  });

  it('refuses more free entries than the entry limit', async () => {
    findUnique.mockResolvedValue(upcoming({ entryLimit: 3 }));

    await expect(edit({ freeEntriesPerUser: 4 })).rejects.toThrow(
      'Free entries cannot exceed the entry limit per user'
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses an entry limit lowered below the free entries already set', async () => {
    findUnique.mockResolvedValue(upcoming({ entryLimit: 3, freeEntriesPerUser: 2 }));

    await expect(edit({ entryLimit: 1 })).rejects.toThrow(
      'Free entries cannot exceed the entry limit per user'
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('locks them once the crucible has started', async () => {
    findUnique.mockResolvedValue(crucible({ entryLimit: 3 }));

    await expect(edit({ freeEntriesPerUser: 1 })).rejects.toThrow(
      /While it's running, only a crucible's name, description and images can change/
    );
    expect(update).not.toHaveBeenCalled();
  });
});

describe('updateCrucible — late entries', () => {
  it('lets the owner set when entrants are warned and entries close', async () => {
    findUnique.mockResolvedValue(upcoming());

    await edit({ entryWarningPercent: 30, entryCutoffPercent: 15 });

    expect(written()).toMatchObject({ entryWarningPercent: 30, entryCutoffPercent: 15 });
  });

  it('refuses entries closing before the warning starts, against the stored warning', async () => {
    findUnique.mockResolvedValue(upcoming({ entryWarningPercent: 20 }));

    await expect(edit({ entryCutoffPercent: 25 })).rejects.toThrow(
      CRUCIBLE_ENTRY_WINDOW_ORDER_MESSAGE
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses a warning lowered to or below the stored cutoff', async () => {
    findUnique.mockResolvedValue(upcoming({ entryWarningPercent: 30, entryCutoffPercent: 15 }));

    await expect(edit({ entryWarningPercent: 15 })).rejects.toThrow(
      CRUCIBLE_ENTRY_WINDOW_ORDER_MESSAGE
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('reads the stored shares it checks an edit against', async () => {
    findUnique.mockResolvedValue(upcoming());

    await edit({ entryCutoffPercent: 15 });

    expect(findUnique).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ entryWarningPercent: true, entryCutoffPercent: true }),
      })
    );
  });

  it('locks them once the crucible has started', async () => {
    findUnique.mockResolvedValue(crucible());

    await expect(edit({ entryCutoffPercent: 15 })).rejects.toThrow(
      /While it's running, only a crucible's name, description and images can change/
    );
    expect(update).not.toHaveBeenCalled();
  });
});

describe('updateCrucible — content and images', () => {
  it('keeps a green crucible SFW', async () => {
    findUnique.mockResolvedValue(upcoming({ buzzType: 'green' }));
    await expect(edit({ nsfwLevel: 1 | 4 })).rejects.toThrow(/green Buzz crucible/);
  });

  it('lets a green crucible whose stored mask carries R still edit its description', async () => {
    findUnique.mockResolvedValue(crucible({ buzzType: 'green', nsfwLevel: 7 }));
    await edit({ description: 'Fresh description' });
    expect(written()).toMatchObject({ description: 'Fresh description' });
  });

  it('still refuses a green crucible update that sets the mask to include R', async () => {
    findUnique.mockResolvedValue(upcoming({ buzzType: 'green', nsfwLevel: 7 }));
    await expect(edit({ nsfwLevel: 7 })).rejects.toThrow(/green Buzz crucible/);
  });

  it('runs the blocked-content guard on the text it will store', async () => {
    await edit({ description: 'Fresh description' });
    expect(throwOnBlockedUserContent).toHaveBeenCalledWith(
      ['Old name', 'Fresh description'],
      expect.objectContaining({ surface: 'crucible' })
    );
  });

  it('stores a new cover through the scanned cover path', async () => {
    await edit({
      coverImage: { url: '6a1c3f3d-29e5-49c1-816f-bfc0f7c5c900', width: 1, height: 1 },
    });
    expect(resolveCoverImageId).toHaveBeenCalledWith(
      expect.objectContaining({ userId: OWNER, currentCoverId: 50 })
    );
    expect(written()).toMatchObject({ image: { connect: { id: 77 } } });
  });

  it("resolves a moderator's new cover and hero for the owner, uploaded by the moderator", async () => {
    const MODERATOR = OWNER + 1000;
    const image = { url: '6a1c3f3d-29e5-49c1-816f-bfc0f7c5c900', width: 1, height: 1 };
    await edit({ coverImage: image, heroImage: image }, MODERATOR, true);

    expect(resolveCoverImageId).toHaveBeenCalledTimes(2);
    for (const [args] of resolveCoverImageId.mock.calls) {
      expect(args).toMatchObject({ userId: OWNER, uploaderId: MODERATOR });
    }
  });

  it('removes the hero image when sent null', async () => {
    await edit({ heroImage: null });
    expect(written()).toMatchObject({ heroImage: { disconnect: true } });
  });

  it("lets the owner change the banner layout while it's running, but not a setting alongside it", async () => {
    await edit({ bannerAbove: true });
    expect(written()).toMatchObject({ bannerAbove: true });

    update.mockClear();
    await expect(edit({ bannerAbove: false, entryFee: 200 })).rejects.toThrow(/entry fee/);
    expect(update).not.toHaveBeenCalled();
  });
});

// The edited row goes back to the creator, and event tags are moderator data. Prisma returns every
// scalar column unless told otherwise, so the write has to leave them out.
describe('updateCrucible — event tags', () => {
  it('returns the edited crucible without its event tags', async () => {
    update.mockImplementation(
      async ({ data, omit }: { data: object; omit?: Record<string, boolean> }) => {
        const row: Record<string, unknown> = { ...crucible(), ...data, eventTags: ['halloween'] };
        for (const [key, omitted] of Object.entries(omit ?? {})) if (omitted) delete row[key];
        return row;
      }
    );

    const updated = await edit({ name: 'New name' });

    expect(updated).toMatchObject({ id: 1, name: 'New name' });
    expect(updated).not.toHaveProperty('eventTags');
  });
});
