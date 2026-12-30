import { describe, it, expect, vi, beforeEach } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { ModelStatus, ModelUsageControl, TrainingStatus } from '~/shared/utils/prisma/enums';

// `modelVersion.upsert` is reachable by every model owner, so a field only a moderator or a dedicated
// endpoint may change must be refused here too. The mock scaffold mirrors
// model-version.unpublish-refund.service.test.ts (large transitive import graph stubbed out).

const { mockTx } = vi.hoisted(() => ({
  // Separate from the write client on purpose: modelVersion.update is asserted as "inside the
  // transaction", which collapses if $transaction hands back dbWrite itself.
  mockTx: {
    modelVersion: { create: vi.fn(), update: vi.fn(), findUniqueOrThrow: vi.fn() },
    $executeRaw: vi.fn(),
    // The name/trained-words row lock; no stored row, so no conflict check.
    $queryRaw: vi.fn(async () => []),
  },
}));

const {
  mockGetMultiAccountTransactionsByPrefix,
  mockRefundMultiAccountTransaction,
  mockGetUserBuzzAccountByAccountTypes,
} = vi.hoisted(() => ({
  mockGetMultiAccountTransactionsByPrefix: vi.fn(),
  mockRefundMultiAccountTransaction: vi.fn(),
  mockGetUserBuzzAccountByAccountTypes: vi.fn(),
}));

vi.mock('~/server/prom/client', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, dbReadFallbackCounter: { inc: vi.fn() } };
});
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: null }));
vi.mock('~/server/redis/caches', () => ({
  modelVersionPublicDonationGoalsCache: { fetch: vi.fn(), bust: vi.fn() },
  dataForModelsCache: { refresh: vi.fn() },
  modelVersionAccessCache: { refresh: vi.fn() },
}));
vi.mock('~/server/redis/resource-data.redis', () => ({ resourceDataCache: { bust: vi.fn() } }));
vi.mock('~/server/search-index', () => ({
  modelsSearchIndex: { queueUpdate: vi.fn() },
  imagesMetricsSearchIndex: { queueUpdate: vi.fn() },
}));
// Spread the real module rather than listing its exports: a hand-listed mock couples this file to
// model-version.service's whole import graph, and the next export it reaches for fails to LOAD here
// rather than failing an assertion. That is what happened when `bustPaidAccessCache` was added — only a
// full-suite run found it, hours later.
vi.mock('~/server/services/paid-access.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  materializePaidAccessEndsAt: vi.fn(),
  writePaidAccessForModelVersion: vi.fn(),
  getPaidAccess: vi.fn(),
  assertPaidAccessInput: vi.fn(),
  getFreshSalesForPermanentGate: vi.fn().mockResolvedValue([]),
  bustModelSaleCache: vi.fn(),
  bustPaidAccessCache: vi.fn(),
}));
vi.mock('~/server/services/auction.service', () => ({ deleteBidsForModelVersion: vi.fn() }));
vi.mock('~/server/services/blocklist.service', () => ({
  throwOnBlockedLinkDomain: vi.fn(),
  throwOnBlockedUserContent: vi.fn(),
}));
vi.mock('~/server/services/buzz.service', () => ({
  createMultiAccountBuzzTransaction: vi.fn(),
  getMultiAccountTransactionsByPrefix: mockGetMultiAccountTransactionsByPrefix,
  getUserBuzzAccountByAccountTypes: mockGetUserBuzzAccountByAccountTypes,
  refundMultiAccountTransaction: mockRefundMultiAccountTransaction,
}));
vi.mock('~/server/services/common.service', () => ({ hasEntityAccess: vi.fn() }));
vi.mock('~/server/services/donation-goal.service', () => ({
  checkDonationGoalComplete: vi.fn(),
  ensureDonationGoal: vi.fn(),
  getDonationGoals: vi.fn(),
  getOwnerDonationGoals: vi.fn(),
}));
vi.mock('~/server/services/image.service', () => ({
  imagesForModelVersionsCache: { refresh: vi.fn() },
  uploadImageFromUrl: vi.fn(),
}));
vi.mock('~/server/services/notification.service', () => ({ createNotification: vi.fn() }));
vi.mock('~/server/services/orchestrator/models', () => ({
  bustOrchestratorModelCache: vi.fn(),
  getOrchestratorVersionAirs: vi.fn(async () => []),
  bustOrchestratorAirs: vi.fn(),
}));
vi.mock('~/server/services/post.service', () => ({ addPostImage: vi.fn(), createPost: vi.fn() }));
vi.mock('~/server/services/model.service', () => ({
  updateModelLastVersionAt: vi.fn(),
}));
vi.mock('~/server/services/model-file.service', () => ({
  deleteFilesForModelVersionCache: vi.fn(),
  findOfficialFileByHash: vi.fn(),
}));
vi.mock('~/server/services/monetization-rights.service', () => ({
  resolveRightsAffirmation: vi.fn(),
}));
const { mockQueueComFaceRecheck, mockQueueComFaceRestore } = vi.hoisted(() => ({
  mockQueueComFaceRecheck: vi.fn(),
  mockQueueComFaceRestore: vi.fn(),
}));
vi.mock('~/server/services/model-com-face-recheck.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  queueComFaceRecheck: mockQueueComFaceRecheck,
  queueComFaceRestore: mockQueueComFaceRestore,
}));

import { upsertModelVersion } from '~/server/services/model-version.service';

const MODEL_ID = 42;
const OTHER_MODEL_ID = 43;
const OWNER_ID = 7;
const VERSION_ID = 100;

function seedExisting({
  status = ModelStatus.Draft,
  trainingStatus = null,
  usageControl = ModelUsageControl.Download,
}: {
  status?: ModelStatus;
  trainingStatus?: TrainingStatus | null;
  usageControl?: ModelUsageControl;
} = {}) {
  dbMock.dbWrite.model.findUniqueOrThrow.mockResolvedValue({
    nsfw: false,
    meta: null,
    userId: OWNER_ID,
    poi: false,
    availability: 'Public',
  });
  dbMock.dbWrite.modelVersion.findUniqueOrThrow.mockResolvedValue({
    id: VERSION_ID,
    status,
    trainingStatus,
    usageControl,
    meta: null,
    model: { id: MODEL_ID, userId: OWNER_ID, meta: null, availability: 'Public' },
    monetization: null,
  });
  mockTx.modelVersion.update.mockResolvedValue({ id: VERSION_ID, modelId: MODEL_ID });
}

const edit = (input: Record<string, unknown>, isModerator = false) =>
  upsertModelVersion({ id: VERSION_ID, modelId: MODEL_ID, ...input, isModerator } as never);

const written = () => mockTx.modelVersion.update.mock.calls[0]?.[0]?.data;

beforeEach(() => {
  vi.clearAllMocks();
  // `storedWords` sets a stored row; without this it leaks into later tests.
  dbMock.dbWrite.modelVersion.findUnique.mockReset().mockResolvedValue(null as never);
  dbMock.dbWrite.$transaction.mockImplementation((fn: (tx: typeof mockTx) => unknown) =>
    fn(mockTx)
  );
});

describe('upsertModelVersion — Denied and Paused training status is moderator-only', () => {
  const refused = [
    [TrainingStatus.Denied, TrainingStatus.Approved],
    [TrainingStatus.Denied, TrainingStatus.Pending],
    [TrainingStatus.Paused, TrainingStatus.Approved],
    [TrainingStatus.Paused, TrainingStatus.Pending],
    [TrainingStatus.Denied, TrainingStatus.Submitted],
    [TrainingStatus.Paused, TrainingStatus.Processing],
    [TrainingStatus.Submitted, TrainingStatus.Denied],
    [TrainingStatus.Approved, TrainingStatus.Paused],
    [null, TrainingStatus.Denied],
  ] as const;

  it.each(refused)('refuses a non-moderator moving %s to %s', async (from, to) => {
    seedExisting({ trainingStatus: from });

    await expect(edit({ trainingStatus: to })).rejects.toThrowError(/training status/i);

    expect(mockTx.modelVersion.update).not.toHaveBeenCalled();
  });

  it.each([
    [TrainingStatus.InReview, TrainingStatus.Approved],
    [TrainingStatus.Failed, TrainingStatus.Approved],
    // A retry after a failed run; the basic-info step always sends Pending.
    [TrainingStatus.Failed, TrainingStatus.Pending],
    [TrainingStatus.Pending, TrainingStatus.Pending],
    [null, TrainingStatus.Pending],
    [TrainingStatus.Denied, TrainingStatus.Denied],
    [TrainingStatus.Paused, TrainingStatus.Paused],
    [TrainingStatus.Processing, TrainingStatus.Approved],
    [TrainingStatus.Submitted, TrainingStatus.Approved],
    [TrainingStatus.Expired, TrainingStatus.Pending],
    // A stale form re-sending InReview after the run moved to Approved.
    [TrainingStatus.Approved, TrainingStatus.InReview],
  ] as const)('lets an owner move %s to %s', async (from, to) => {
    seedExisting({ trainingStatus: from });

    await edit({ trainingStatus: to });

    expect(written().trainingStatus).toBe(to);
  });

  it('lets a save that omits trainingStatus through, whatever is stored', async () => {
    seedExisting({ trainingStatus: TrainingStatus.Denied });

    await edit({ name: 'renamed' });

    expect(mockTx.modelVersion.update).toHaveBeenCalled();
  });

  it('leaves a moderator free to change it', async () => {
    seedExisting({ trainingStatus: TrainingStatus.Denied });

    await edit({ trainingStatus: TrainingStatus.Approved }, true);

    expect(written().trainingStatus).toBe(TrainingStatus.Approved);
  });
});

describe('upsertModelVersion — an owner cannot reopen a started run for a new dataset', () => {
  const refused = [
    [TrainingStatus.InReview, TrainingStatus.Pending],
    [TrainingStatus.Approved, TrainingStatus.Pending],
    [TrainingStatus.Submitted, TrainingStatus.Pending],
    [TrainingStatus.Processing, TrainingStatus.Failed],
    [TrainingStatus.Approved, TrainingStatus.Expired],
    [TrainingStatus.InReview, null],
  ] as const;

  it.each(refused)('refuses a non-moderator moving %s to %s', async (from, to) => {
    seedExisting({ trainingStatus: from });

    await expect(edit({ trainingStatus: to })).rejects.toThrowError(/training status/i);

    expect(mockTx.modelVersion.update).not.toHaveBeenCalled();
  });

  it('leaves a moderator free to reopen it', async () => {
    seedExisting({ trainingStatus: TrainingStatus.InReview });

    await edit({ trainingStatus: TrainingStatus.Pending }, true);

    expect(written().trainingStatus).toBe(TrainingStatus.Pending);
  });

  it('judges the move against the locked row, not the earlier read', async () => {
    seedExisting({ trainingStatus: TrainingStatus.Pending });
    mockTx.$queryRaw.mockResolvedValueOnce([
      { name: 'v1', trainedWords: [], trainingStatus: TrainingStatus.Submitted },
    ] as never);

    await expect(edit({ trainingStatus: TrainingStatus.Pending })).rejects.toThrowError(
      /training status/i
    );

    expect(mockTx.modelVersion.update).not.toHaveBeenCalled();
  });

  it('saves when the locked row still allows the move', async () => {
    seedExisting({ trainingStatus: TrainingStatus.Pending });
    mockTx.$queryRaw.mockResolvedValueOnce([
      { name: 'v1', trainedWords: [], trainingStatus: TrainingStatus.Pending },
    ] as never);

    await edit({ trainingStatus: TrainingStatus.Pending });

    expect(written().trainingStatus).toBe(TrainingStatus.Pending);
  });
});

describe('upsertModelVersion — Internal and External generation are moderator-managed', () => {
  const { Download, Generation, InternalGeneration, ExternalGeneration } = ModelUsageControl;

  it.each([
    [ExternalGeneration, Download],
    [ExternalGeneration, Generation],
    [InternalGeneration, Download],
    [InternalGeneration, ExternalGeneration],
    [Download, ExternalGeneration],
    [Generation, InternalGeneration],
  ] as const)('refuses a non-moderator moving %s to %s', async (from, to) => {
    seedExisting({ usageControl: from });

    await expect(edit({ usageControl: to })).rejects.toThrowError(/managed by moderators/i);

    expect(mockTx.modelVersion.update).not.toHaveBeenCalled();
  });

  it('lets an owner resubmit the stored External control with another edit', async () => {
    seedExisting({ usageControl: ExternalGeneration });

    await edit({ usageControl: ExternalGeneration, name: 'renamed' });

    expect(written().usageControl).toBe(ExternalGeneration);
    expect(written().name).toBe('renamed');
  });

  it('lets an owner edit that omits usageControl through on an External version', async () => {
    seedExisting({ usageControl: ExternalGeneration });

    await edit({ name: 'renamed' });

    expect(written().name).toBe('renamed');
    expect(written().usageControl).toBeUndefined();
  });

  it('lets an owner move between Download and Generation', async () => {
    seedExisting({ usageControl: Download });

    await edit({ usageControl: Generation });

    expect(written().usageControl).toBe(Generation);
  });

  it('leaves a moderator free to move External to Download', async () => {
    seedExisting({ usageControl: ExternalGeneration });

    await edit({ usageControl: Download }, true);

    expect(written().usageControl).toBe(Download);
  });

  it('judges the change against the locked row, not the earlier read', async () => {
    seedExisting({ usageControl: Download });
    mockTx.$queryRaw.mockResolvedValueOnce([
      { name: 'v1', trainedWords: [], trainingStatus: null, usageControl: ExternalGeneration },
    ] as never);

    await expect(edit({ usageControl: Generation })).rejects.toThrowError(/managed by moderators/i);

    expect(mockTx.modelVersion.update).not.toHaveBeenCalled();
  });
});

describe('upsertModelVersion — a version cannot be moved to another model', () => {
  it('refuses a non-moderator naming a different modelId on update', async () => {
    seedExisting();

    await expect(edit({ modelId: OTHER_MODEL_ID })).rejects.toThrowError(
      /cannot be moved to another model/i
    );

    expect(mockTx.modelVersion.update).not.toHaveBeenCalled();
  });

  it('lets a save naming the stored modelId through', async () => {
    seedExisting();

    await edit({ name: 'renamed' });

    expect(mockTx.modelVersion.update).toHaveBeenCalled();
  });

  it('lets a save that omits modelId through (review handlers replay without moving)', async () => {
    seedExisting();

    await upsertModelVersion({ id: VERSION_ID, name: 'renamed' } as never);

    expect(mockTx.modelVersion.update).toHaveBeenCalled();
  });

  it('leaves a moderator free to re-parent', async () => {
    seedExisting();

    await edit({ modelId: OTHER_MODEL_ID }, true);

    expect(written().modelId).toBe(OTHER_MODEL_ID);
  });
});

describe('upsertModelVersion — trigger-word edits queue the .com face re-check', () => {
  const storedWords = (trainedWords: string[]) =>
    dbMock.dbWrite.modelVersion.findUnique.mockResolvedValue({ name: 'v1', trainedWords } as never);

  it('queues it when an owner changes the trigger-word set', async () => {
    seedExisting();
    storedWords(['alpha', 'beta']);

    await edit({ trainedWords: ['alpha', 'gamma'] });

    expect(mockQueueComFaceRecheck).toHaveBeenCalledWith(MODEL_ID);
    expect(mockQueueComFaceRestore).toHaveBeenCalledWith(MODEL_ID);
  });

  it('does not queue it when an owner only reorders or repeats the same words', async () => {
    seedExisting();
    storedWords(['alpha', 'beta']);

    await edit({ trainedWords: ['beta', 'alpha', 'beta'] });

    expect(mockTx.modelVersion.update).toHaveBeenCalled();
    expect(mockQueueComFaceRecheck).not.toHaveBeenCalled();
  });

  it('does not queue it for an edit that leaves the trigger words out', async () => {
    seedExisting();
    storedWords(['alpha']);

    await edit({ trainedWords: undefined });

    expect(mockTx.modelVersion.update).toHaveBeenCalled();
    expect(mockQueueComFaceRecheck).not.toHaveBeenCalled();
  });

  it('does not queue it for a save that sends the stored name', async () => {
    seedExisting();
    storedWords(['alpha']);

    await edit({ name: 'v1' });

    expect(mockTx.modelVersion.update).toHaveBeenCalled();
    expect(mockQueueComFaceRecheck).not.toHaveBeenCalled();
  });

  it('queues it when an owner renames a version', async () => {
    seedExisting();
    storedWords(['alpha']);

    await edit({ name: 'renamed' });

    expect(mockQueueComFaceRecheck).toHaveBeenCalledWith(MODEL_ID);
  });

  it('queues it when an owner adds a version without trigger words', async () => {
    seedExisting();
    dbMock.dbWrite.modelVersion.findMany.mockResolvedValue([] as never);
    mockTx.modelVersion.create.mockResolvedValue({ id: VERSION_ID + 1, modelId: MODEL_ID });

    await upsertModelVersion({
      modelId: MODEL_ID,
      name: 'v2',
      baseModel: 'SD 1.5',
      trainedWords: [],
      isModerator: false,
    } as never);

    expect(mockTx.modelVersion.create).toHaveBeenCalled();
    expect(mockQueueComFaceRecheck).toHaveBeenCalledWith(MODEL_ID);
  });

  it('queues it when an owner adds a version with trigger words', async () => {
    seedExisting();
    dbMock.dbWrite.modelVersion.findMany.mockResolvedValue([] as never);
    mockTx.modelVersion.create.mockResolvedValue({ id: VERSION_ID + 1, modelId: MODEL_ID });

    await upsertModelVersion({
      modelId: MODEL_ID,
      name: 'v2',
      baseModel: 'SD 1.5',
      trainedWords: ['alpha'],
      isModerator: false,
    } as never);

    expect(mockTx.modelVersion.create).toHaveBeenCalled();
    expect(mockQueueComFaceRecheck).toHaveBeenCalledWith(MODEL_ID);
  });

  it('does not queue it for a moderator’s change', async () => {
    seedExisting();
    storedWords(['alpha']);

    await edit({ trainedWords: ['gamma'] }, true);

    expect(mockTx.modelVersion.update).toHaveBeenCalled();
    expect(mockQueueComFaceRecheck).not.toHaveBeenCalled();
  });
});

describe('upsertModelVersion — moderation log for text edits', () => {
  const MODERATOR_ID = 9;
  const stored = {
    name: 'v1',
    description: '<p>About&nbsp;it &amp; more</p>',
    trainedWords: ['alpha', 'beta'],
  };

  const modRows = () =>
    mockTx.$executeRaw.mock.calls
      .filter(([strings]) => (strings as string[]).join('?').includes('INSERT INTO "ModActivity"'))
      .map(([, userId, , activity, entityIds]) => [userId, activity, entityIds]);

  const save = (
    input: Record<string, unknown>,
    actor: { actorUserId: number; isModerator?: boolean; impersonatedBy?: number }
  ) => upsertModelVersion({ id: VERSION_ID, modelId: MODEL_ID, ...input, ...actor } as never);

  beforeEach(() => {
    seedExisting();
    mockTx.$queryRaw.mockResolvedValueOnce([{ ...stored, availability: 'Public' }] as never);
  });

  it('logs a moderator renaming a version and changing its trigger words, in the transaction', async () => {
    await save(
      { name: 'v1 renamed', trainedWords: ['alpha', 'gamma'] },
      { actorUserId: MODERATOR_ID, isModerator: true }
    );

    expect(modRows()).toEqual([
      [MODERATOR_ID, 'editName', [VERSION_ID]],
      [MODERATOR_ID, 'editTrainedWords', [VERSION_ID]],
    ]);
  });

  it('logs a moderator changing the description', async () => {
    await save(
      { description: '<p>Rewritten</p>' },
      { actorUserId: MODERATOR_ID, isModerator: true }
    );

    expect(modRows()).toEqual([[MODERATOR_ID, 'editDescription', [VERSION_ID]]]);
  });

  it('logs nothing for a moderator resave with reordered trigger words', async () => {
    await save(
      { name: ' v1 ', description: stored.description, trainedWords: ['beta', 'alpha'] },
      { actorUserId: MODERATOR_ID, isModerator: true }
    );

    expect(mockTx.modelVersion.update).toHaveBeenCalled();
    expect(modRows()).toEqual([]);
  });

  it('logs nothing for an owner’s edit', async () => {
    await save({ name: 'v1 renamed', trainedWords: ['gamma'] }, { actorUserId: OWNER_ID });

    expect(mockTx.modelVersion.update).toHaveBeenCalled();
    expect(modRows()).toEqual([]);
  });

  it('logs the impersonating moderator', async () => {
    await save({ name: 'v1 renamed' }, { actorUserId: OWNER_ID, impersonatedBy: MODERATOR_ID });

    expect(modRows()).toEqual([[MODERATOR_ID, 'editName', [VERSION_ID]]]);
  });

  describe('a new version', () => {
    const create = (actor: { actorUserId: number; isModerator?: boolean }) => {
      dbMock.dbWrite.modelVersion.findMany.mockResolvedValue([] as never);
      mockTx.modelVersion.create.mockResolvedValue({ id: VERSION_ID + 1, modelId: MODEL_ID });
      return upsertModelVersion({
        modelId: MODEL_ID,
        name: 'v2',
        baseModel: 'SD 1.5',
        trainedWords: [],
        ...actor,
      } as never);
    };

    // Decided for #11866: a create is logged only when the moderator is not the model's owner.
    it('logs a moderator adding one to someone else’s model', async () => {
      await create({ actorUserId: MODERATOR_ID, isModerator: true });

      expect(modRows()).toEqual([[MODERATOR_ID, 'createVersion', [VERSION_ID + 1]]]);
    });

    it('logs nothing for the owner adding one', async () => {
      await create({ actorUserId: OWNER_ID, isModerator: true });

      expect(mockTx.modelVersion.create).toHaveBeenCalled();
      expect(modRows()).toEqual([]);
    });
  });

  it('audits a rename as one name change, and a resave of the name as none', async () => {
    const storedRow = {
      id: VERSION_ID,
      name: 'v1',
      status: ModelStatus.Draft,
      trainingStatus: null,
      usageControl: ModelUsageControl.Download,
      meta: null,
      model: { id: MODEL_ID, userId: OWNER_ID, meta: null, availability: 'Public' },
      monetization: null,
    };
    // Returns only the selected columns, so a column missing from the select reads as unset.
    dbMock.dbWrite.modelVersion.findUniqueOrThrow.mockImplementation((async ({
      select,
    }: {
      select: Record<string, unknown>;
    }) => Object.fromEntries(Object.entries(storedRow).filter(([key]) => key in select))) as never);
    const names = (entityChanges: ReturnType<typeof vi.fn>) =>
      (entityChanges.mock.calls[0][0] as { field: string }[]).filter((row) => row.field === 'name');

    const renamed = vi.fn().mockResolvedValue(undefined);
    await upsertModelVersion({
      id: VERSION_ID,
      modelId: MODEL_ID,
      name: 'v2',
      actorUserId: MODERATOR_ID,
      isModerator: true,
      tracker: { entityChanges: renamed },
    } as never);
    const resaved = vi.fn().mockResolvedValue(undefined);
    await upsertModelVersion({
      id: VERSION_ID,
      modelId: MODEL_ID,
      name: 'v1',
      actorUserId: OWNER_ID,
      tracker: { entityChanges: resaved },
    } as never);

    expect(names(renamed)).toHaveLength(1);
    expect(names(resaved)).toHaveLength(0);
  });
});

describe('upsertModelVersion — a new version stores its trained words, never NULL', () => {
  const created = async (input: Record<string, unknown>) => {
    seedExisting();
    dbMock.dbWrite.modelVersion.findMany.mockResolvedValue([] as never);
    mockTx.modelVersion.create.mockResolvedValue({ id: VERSION_ID + 1, modelId: MODEL_ID });
    await upsertModelVersion({
      modelId: MODEL_ID,
      name: 'v2',
      baseModel: 'SD 1.5',
      isModerator: false,
      ...input,
    } as never);
    return mockTx.modelVersion.create.mock.calls[0]?.[0]?.data;
  };

  // The input field is optional and the column has no default, so leaving it out stored NULL.
  it('stores an empty list for a create that leaves trainedWords out', async () => {
    expect((await created({})).trainedWords).toEqual([]);
  });

  it('stores the words a create sends', async () => {
    expect((await created({ trainedWords: ['alpha', 'beta'] })).trainedWords).toEqual([
      'alpha',
      'beta',
    ]);
  });
});
