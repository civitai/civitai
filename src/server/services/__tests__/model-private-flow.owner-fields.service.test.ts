import type * as ModelNsfw from '~/server/services/text-scan/actions/model-nsfw';
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, it, expect, vi, beforeEach } from 'vitest';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';
import type * as ModeModule from '~/server/services/text-scan/mode';

// Unit tests for the private-model flow (privateModelFromTraining / publishPrivateModel): it must
// not let an owner change moderation-owned meta, skip the publish gates, or reset cannotPromote.
// Scaffold mirrors model-locked-properties.service.test.ts.

const { mockEvaluateContent, mockThrowOnBlockedLinkDomain, mockGetHighestTierSubscription } =
  vi.hoisted(() => ({
    mockEvaluateContent: vi.fn(),
    mockThrowOnBlockedLinkDomain: vi.fn(),
    mockGetHighestTierSubscription: vi.fn(),
  }));

vi.mock('~/libs/profanity-simple', () => ({
  createProfanityFilter: () => ({ evaluateContent: mockEvaluateContent }),
}));

vi.mock('~/server/db/db-lag-helpers', () => ({
  preventReplicationLag: vi.fn(),
  getDbWithoutLag: vi.fn(async () => mockDbRead),
  preventModelVersionLagBatch: vi.fn(),
}));
const { syncReviewsOfMovedPosts } = vi.hoisted(() => ({ syncReviewsOfMovedPosts: vi.fn() }));
vi.mock('~/server/services/resourceReview.visibility', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  syncReviewsOfMovedPosts,
}));
vi.mock('~/server/db/pgDb', () => ({ pgDbRead: {}, pgDbWrite: {}, pgDbReadLong: {} }));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: null, Tracker: class {} }));
vi.mock('~/server/flipt/client', () => ({ isFlipt: vi.fn(() => false), FLIPT_FEATURE_FLAGS: {} }));
vi.mock('~/server/metrics', () => ({ modelMetrics: {} }));
vi.mock('~/server/redis/caches', () => ({
  dataForModelsCache: { refresh: vi.fn() },
  modelTagCache: { refresh: vi.fn() },
  modelVotableTagsCache: { bust: vi.fn() },
  userBasicCache: {},
  userModelCountCache: { refresh: vi.fn() },
}));

vi.mock('~/server/search-index', () => ({
  collectionsSearchIndex: { queueUpdate: vi.fn() },
  imagesMetricsSearchIndex: { queueUpdate: vi.fn() },
  modelsSearchIndex: { queueUpdate: vi.fn() },
}));
vi.mock('~/server/services/auction.service', () => ({
  deleteBidsForModel: vi.fn(),
  getLastAuctionReset: vi.fn(),
}));
vi.mock('~/server/services/buzz.service', () => ({
  getMultiAccountTransactionsByPrefix: vi.fn(),
  getUserBuzzAccountByAccountTypes: vi.fn(),
  refundMultiAccountTransaction: vi.fn(),
}));
vi.mock('~/server/services/blocked-browsing-tags.service', () => ({
  enforceBlockedBrowsingTagsForModels: vi.fn(),
}));
vi.mock('~/server/services/blocklist.service', () => ({
  throwOnBlockedLinkDomain: mockThrowOnBlockedLinkDomain,
  throwOnBlockedUserContent: vi.fn(),
}));
vi.mock('~/server/services/collection.service', () => ({
  getAvailableCollectionItemsFilterForUser: vi.fn(),
  getUserCollectionPermissionsById: vi.fn(),
  saveItemInCollections: vi.fn(),
}));
vi.mock('~/server/services/cosmetic.service', () => ({ getCosmeticsForEntity: vi.fn() }));
vi.mock('~/server/services/creator-program.service', () => ({
  getValidCreatorMembershipMap: vi.fn(),
}));
vi.mock('~/server/services/generation/generation.service', () => ({
  getUnavailableResources: vi.fn(),
}));
vi.mock('~/server/services/image.service', () => ({
  enqueueImageIngestion: vi.fn(),
  getImagesForModelVersion: vi.fn(),
  getImagesForModelVersionCache: {},
  queueImageSearchIndexUpdate: vi.fn(),
}));
// The Knights reads, recorded at the database boundary: `postWritesBefore` is how many availability
// writes on the posts had run when each statement was sent.
const { knightsStatements } = vi.hoisted(() => ({
  knightsStatements: [] as { sql: string; values: unknown[]; postWritesBefore: number }[],
}));
vi.mock('~/server/db/kyselyDb', async () => {
  const { fakeKysely } = await import('~/test-utils/kysely-raw-fake');
  const { dbMock: db } = await import('~/__tests__/mocks/db.mock');
  const kysely = fakeKysely((strings, ...values) => {
    knightsStatements.push({
      sql: strings.join('?'),
      values,
      postWritesBefore: db.dbWrite.post.updateMany.mock.calls.length,
    });
    const sql = strings.join('?');
    // The published versions' posts: one, so the image reads that follow run.
    return sql.includes('from "Post"') && sql.includes('"modelVersionId" in') ? [{ id: 40 }] : [];
  });
  return { kyselyWrite: kysely, kyselyRead: kysely };
});
vi.mock('~/server/services/model-file.service', () => ({ getFilesForModelVersionCache: {} }));
vi.mock('~/server/services/model-version.service', () => ({
  bustMvCache: vi.fn(),
  createModelVersionPostFromTraining: vi.fn(),
  publishModelVersionsWithEarlyAccess: vi.fn(),
}));
vi.mock('~/server/services/moderator.service', () => ({ trackModActivity: vi.fn() }));
vi.mock('~/server/services/subscriptions.service', () => ({
  getHighestTierSubscription: mockGetHighestTierSubscription,
}));
vi.mock('~/server/services/system-cache', () => ({ getCategoryTags: vi.fn() }));
vi.mock('~/server/services/user.service', () => ({
  deleteBasicDataForUser: vi.fn(),
  getCosmeticsForUsers: vi.fn(),
  getProfilePicturesForUsers: vi.fn(),
}));
vi.mock('~/server/utils/cache-helpers', () => ({
  bustFetchThroughCache: vi.fn(),
  fetchThroughCache: vi.fn(),
}));
vi.mock('~/utils/s3-utils', () => ({ deleteModelFileObjects: vi.fn() }));
vi.mock('~/utils/storage-resolver', () => ({ deregisterFileLocationsBatch: vi.fn() }));
// Pinned per test: 'off' by default keeps the profanity tests about the path they were written for.
vi.mock('~/server/services/text-scan/mode', async (importOriginal) => ({
  ...(await importOriginal<typeof ModeModule>()),
  getTextScanMode: vi.fn(),
}));

const {
  mockApplyHeldVerdict,
  mockLeavingPrivate,
  mockFinishApply,
  mockDropLiftedBy,
  mockHoldLead,
} = vi.hoisted(() => ({
  mockDropLiftedBy: vi.fn(async (..._args: unknown[]) => undefined),
  mockHoldLead: vi.fn(async (..._args: unknown[]) => undefined),
  mockApplyHeldVerdict: vi.fn(async (): Promise<null> => null),
  mockLeavingPrivate: vi.fn(async (_db: unknown, _id: number) => false),
  mockFinishApply: vi.fn(async (_id: number) => undefined),
}));
vi.mock('~/server/services/text-scan/actions/model-nsfw', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelNsfw>()),
  applyHeldRestrictedVerdict: mockApplyHeldVerdict,
  applyHeldVerdictLeavingPrivate: mockLeavingPrivate,
  finishHeldVerdictApply: mockFinishApply,
  dropLiftedBy: mockDropLiftedBy,
  holdLeadAfterFlagLift: mockHoldLead,
}));

import {
  privateModelFromTraining,
  publishPrivateModel,
  toggleCannotPromote,
} from '~/server/services/model.service';
import type { ModelUpsertInput } from '~/server/schema/model.schema';
import { comFaceIntentTextHash } from '~/server/services/model-com-face-intent.service';
import { Availability, ModelStatus, ModelType, ModelUploadType } from '~/shared/utils/prisma/enums';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { redisMock } from '~/__tests__/mocks/redis.mock';
import { loggingMock } from '~/__tests__/mocks/logging.mock';
import { getTextScanMode } from '~/server/services/text-scan/mode';
import { deleteBidsForModel } from '~/server/services/auction.service';
import { REDIS_SYS_KEYS } from '~/server/redis/client';
import { clearKnightsSourcesConfigCache } from '~/server/services/knights/sources';
import { trackModActivity } from '~/server/services/moderator.service';
const mockDbRead = dbMock.dbRead;
const mockDbWrite = dbMock.dbWrite;

const OWNER_ID = 101;
const MODERATOR_ID = 7;
const MODEL_ID = 42;

const cleanEvaluation = {
  shouldMarkNSFW: false,
  reason: 'No profanity detected',
  suggestedLevel: 1,
  metrics: { matchCount: 0, uniqueWords: 0, totalWords: 2, density: 0 },
  matchedWords: [] as string[],
};

const storedModel = {
  name: 'Test Model',
  description: 'A description',
  poi: false,
  userId: OWNER_ID,
  minor: false,
  sfwOnly: false,
  nsfw: false,
  lockedProperties: [] as string[],
  gallerySettings: { level: 1, users: [] as number[], tags: [] as number[] },
  meta: null as Record<string, unknown> | null,
  availability: 'Public' as string,
  status: 'Draft' as string,
};

// The row the flow's transaction locks: the same as the first read unless a test says otherwise.
let lockedRow: Partial<typeof storedModel> | null = null;
let lockHeld = false;
const isModelLock = (strings: TemplateStringsArray, values: unknown[]) =>
  Array.isArray(strings) &&
  /FROM "Model"\s+WHERE id = \?\s+FOR NO KEY UPDATE/.test(strings.join('?')) &&
  values[0] === MODEL_ID;

function mockStored(overrides: Partial<typeof storedModel> = {}) {
  const firstRow = { ...storedModel, ...overrides };
  lockedRow = firstRow;
  mockDbWrite.model.findUnique.mockImplementation((async ({ where }: { where: { id: number } }) =>
    where.id === MODEL_ID ? (lockHeld ? lockedRow : firstRow) : null) as never);
}

/** What a write that landed after the flow's first read left in the row it then locks. */
function mockLocked(overrides: Partial<typeof storedModel>) {
  lockedRow = { ...lockedRow, ...overrides };
}

const baseInput = {
  name: 'Test Model',
  description: 'A description',
  type: ModelType.Checkpoint,
  uploadType: ModelUploadType.Created,
  status: ModelStatus.Draft,
} satisfies Partial<ModelUpsertInput>;

function privateFromTraining(
  input: Partial<ModelUpsertInput> & {
    user: { id: number; isModerator: boolean };
    impersonatedBy?: number;
    tracker?: unknown;
  }
) {
  return privateModelFromTraining({
    ...baseInput,
    id: MODEL_ID,
    sfwOnly: true,
    ...input,
  } as Parameters<typeof privateModelFromTraining>[0]);
}

function updateData() {
  return mockDbWrite.model.update.mock.calls[0][0].data as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  lockHeld = false;
  // clearAllMocks keeps a one-shot transaction a test queued but never reached; drop it.
  mockDbWrite.$transaction.mockReset();
  mockDbWrite.$transaction.mockImplementation((async (arg: unknown) =>
    typeof arg === 'function' ? arg(mockDbWrite) : Promise.all(arg as unknown[])) as never);
  vi.mocked(getTextScanMode).mockResolvedValue('off');
  mockEvaluateContent.mockReturnValue(cleanEvaluation);
  mockStored();
  mockDbRead.model.count.mockResolvedValue(0);
  mockGetHighestTierSubscription.mockResolvedValue({ tier: 'gold' });
  mockDbWrite.modelVersion.findMany.mockResolvedValue([]);
  mockDbWrite.$queryRaw.mockImplementation((async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ) => {
    if (isModelLock(strings, values)) lockHeld = true;
    return [];
  }) as never);
  mockDbWrite.model.create.mockResolvedValue({
    id: MODEL_ID,
    nsfwLevel: 1,
    meta: null,
    availability: 'Public',
  });
  mockDbWrite.model.update.mockImplementation(({ data }: { data: Record<string, unknown> }) =>
    Promise.resolve({
      id: MODEL_ID,
      name: 'Test Model',
      description: 'A description',
      nsfwLevel: 1,
      poi: false,
      minor: false,
      sfwOnly: false,
      nsfw: false,
      gallerySettings: { level: 1, users: [], tags: [] },
      status: ModelStatus.Draft,
      meta: null,
      availability: 'Public',
      ...data,
      modelVersions: [],
    })
  );
});

const owner = { id: OWNER_ID, isModerator: false };
const moderator = { id: MODERATOR_ID, isModerator: true };

const STORED_MODERATION_META = {
  cannotPromote: false,
  unpublishedReason: 'other',
  unpublishedAt: '2026-01-01T00:00:00.000Z',
  unpublishedBy: 9,
  declinedReason: 'duplicate',
  declinedAt: '2026-01-02T00:00:00.000Z',
  takenDownAt: '2026-01-03T00:00:00.000Z',
  takenDownBy: 9,
  archivedAt: '2026-01-04T00:00:00.000Z',
  archivedBy: 9,
  minorFlagSnapshot: { source: 'auto', prevMinorImageIds: [1] },
  textScanFlags: { minor: { open: true } },
  textModeration: { policy: 'x' },
  trainingStudioWorkflowId: 'wf-1',
};

function writtenMeta() {
  return updateData().meta as Record<string, unknown>;
}

describe('privateModelFromTraining — description images', () => {
  const KEY = '66666666-6666-4666-8666-666666666666';
  const description = `<p><img src="https://image.civitai.com/x/${KEY}/original=true" /></p>`;

  it('links an image the owner uploaded as a Pending row', async () => {
    // The key's issue record names the owner.
    redisMock.redis.mGet.mockImplementation((async (keys: string[]) =>
      keys.map((key) => (key.endsWith(KEY) ? String(OWNER_ID) : null))) as never);
    mockDbWrite.image.createManyAndReturn.mockImplementation((async ({
      data,
    }: {
      data: { url: string }[];
    }) => data.map((row, i) => ({ id: 500 + i, url: row.url }))) as never);
    mockStored({});

    await privateFromTraining({ user: owner, description });

    expect(mockDbWrite.image.createManyAndReturn).toHaveBeenCalledTimes(1);
    expect(mockDbWrite.imageConnection.upsert).toHaveBeenCalledTimes(1);
    expect(mockDbWrite.image.createManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        data: [expect.objectContaining({ url: KEY, userId: OWNER_ID, ingestion: 'Pending' })],
      })
    );
    expect(mockDbWrite.imageConnection.upsert).toHaveBeenCalledWith(
      expect.objectContaining({ create: { imageId: 500, entityType: 'Model', entityId: MODEL_ID } })
    );
  });
});

// A private model is SFW-only, which holds the level its gallery serves.
describe('privateModelFromTraining — gallery settings cache', () => {
  it("drops the model's cached gallery settings once it is published private", async () => {
    mockStored({});
    redisMock.redis.del.mockClear();

    await privateFromTraining({ user: owner });

    expect(mockDbWrite.model.update).toHaveBeenCalled();
    expect(redisMock.redis.del).toHaveBeenCalledWith([`model:gallery-settings:${MODEL_ID}`]);
  });
});

describe('privateModelFromTraining — a held scan verdict', () => {
  const lifted = {
    restrictedNsfwVerdict: {
      source: 'text-scan',
      at: 'x',
      restriction: 'minor',
      liftedBy: 'moderator',
    },
  };

  it('a save that keeps the flag forgets an earlier lift', async () => {
    mockStored({ minor: true, sfwOnly: true, meta: lifted });
    await privateFromTraining({ user: owner, minor: true });
    expect(mockDropLiftedBy.mock.calls.map((c) => c.slice(1))).toEqual([
      [MODEL_ID, { flagged: true }],
    ]);
  });

  it('leaves the lead alone when no lift is recorded (control)', async () => {
    mockStored({ minor: true, sfwOnly: true });
    await privateFromTraining({ user: owner, minor: true });
    expect(mockDropLiftedBy).not.toHaveBeenCalled();
  });

  it('a moderator untick is a moderator lift: the lead waits', async () => {
    mockStored({ minor: true, sfwOnly: true });
    await privateFromTraining({ user: moderator, minor: false });
    expect(mockHoldLead.mock.calls.map((c) => c.slice(1))).toEqual([[MODEL_ID, 'moderator']]);
    expect(mockApplyHeldVerdict).toHaveBeenCalledWith(MODEL_ID, { ownerCleared: false });
  });

  it.each(['minor', 'poi'] as const)('is applied when the owner unticks %s', async (flag) => {
    mockStored({ [flag]: true, sfwOnly: true });
    await privateFromTraining({ user: owner, [flag]: false });
    expect(mockApplyHeldVerdict).toHaveBeenCalledTimes(1);
    expect(mockApplyHeldVerdict).toHaveBeenCalledWith(MODEL_ID, { ownerCleared: true });
    expect(mockHoldLead).not.toHaveBeenCalled();
  });

  it('is left held while the flag stays ticked (control)', async () => {
    mockStored({ minor: true, sfwOnly: true });
    await privateFromTraining({ user: owner, minor: true });
    expect(mockApplyHeldVerdict).not.toHaveBeenCalled();
  });

  it('is applied when a failed flow puts the model back out of Private', async () => {
    mockStored({});
    mockDbWrite.model.update.mockRejectedValueOnce(new Error('write failed'));
    await expect(privateFromTraining({ user: owner })).rejects.toThrow();
    expect(mockDbWrite.model.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ availability: 'Public' }) })
    );
    expect(mockLeavingPrivate).toHaveBeenCalledTimes(1);
    expect(mockLeavingPrivate).toHaveBeenCalledWith(expect.anything(), MODEL_ID);
  });

  it('puts the model back out of Private only together with the apply', async () => {
    mockStored({});
    let inTransaction = false;
    const writesInTransaction: boolean[] = [];
    mockDbWrite.$transaction.mockImplementation((async (arg: unknown) => {
      if (typeof arg !== 'function') return Promise.all(arg as unknown[]);
      inTransaction = true;
      try {
        return await arg(mockDbWrite);
      } finally {
        inTransaction = false;
      }
    }) as never);
    mockDbWrite.model.updateMany.mockImplementation((async () => {
      writesInTransaction.push(inTransaction);
      return { count: 1 };
    }) as never);
    mockDbWrite.model.update.mockRejectedValueOnce(new Error('write failed'));
    mockLeavingPrivate.mockImplementationOnce(async () => {
      writesInTransaction.push(inTransaction);
      throw new Error('apply failed');
    });

    // The apply's failure rolls the revert back with it: the model stays Private, its versions stay
    // with it, and the caller sees the flow's own error.
    await expect(privateFromTraining({ user: owner })).rejects.toThrow('write failed');
    expect(writesInTransaction).toEqual([true, true]);
    expect(mockDbWrite.modelVersion.updateMany).not.toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ availability: 'Public' }) })
    );
    expect(mockFinishApply).not.toHaveBeenCalled();
  });

  it.each([
    ['the revert write', 'revert write failed: the model stayed Private'],
    ['the held-verdict apply', 'revert left the model Private: held scan verdict not applied'],
  ])('logs a failure of %s as its own', async (failing, message) => {
    mockStored({});
    mockDbWrite.model.update.mockRejectedValueOnce(new Error('write failed'));
    if (failing === 'the revert write')
      mockDbWrite.model.updateMany.mockRejectedValueOnce(new Error('revert failed'));
    else mockLeavingPrivate.mockRejectedValueOnce(new Error('apply failed'));

    await expect(privateFromTraining({ user: owner })).rejects.toThrow();

    const logged = loggingMock.logToAxiom.mock.calls
      .map(([entry]) => entry as { name?: string; message?: string })
      .filter((entry) => entry.name === 'private-model-from-training');
    expect(logged.map((entry) => entry.message)).toEqual([message]);
  });
});

describe('privateModelFromTraining — moderation-owned meta', () => {
  it('keeps every stored moderation-owned and flow key when a non-moderator sends none', async () => {
    mockStored({ meta: STORED_MODERATION_META });

    await privateFromTraining({ user: owner, meta: { commentsLocked: true } });

    expect(writtenMeta()).toMatchObject({
      ...STORED_MODERATION_META,
      commentsLocked: true,
      cannotPromote: true,
    });
  });

  it('ignores moderation-owned and flow keys the client sends', async () => {
    mockStored({ meta: { declinedReason: 'duplicate', minorFlagSnapshot: { source: 'auto' } } });

    await privateFromTraining({
      user: owner,
      meta: {
        declinedReason: 'forged',
        unpublishedReason: 'forged',
        archivedAt: 'forged',
        takenDownAt: 'forged',
        textScanFlags: { forged: true },
        minorFlagSnapshot: { source: 'forged' },
      } as never,
    });

    const meta = writtenMeta();
    expect(meta.declinedReason).toBe('duplicate');
    expect(meta.minorFlagSnapshot).toEqual({ source: 'auto' });
    expect(meta).not.toHaveProperty('unpublishedReason');
    expect(meta).not.toHaveProperty('archivedAt');
    expect(meta).not.toHaveProperty('takenDownAt');
    expect(meta).not.toHaveProperty('textScanFlags');
  });

  it('keeps passing client meta through for a moderator', async () => {
    mockStored({ meta: null });

    await privateFromTraining({
      user: moderator,
      meta: { declinedReason: 'by mod', commentsLocked: true } as never,
    });

    expect(writtenMeta()).toMatchObject({
      declinedReason: 'by mod',
      commentsLocked: true,
      cannotPromote: true,
    });
  });

  // The form hides these keys from moderators too, so their save never echoes them back.
  it('keeps the hidden moderation-owned keys a moderator cannot see', async () => {
    mockStored({ meta: STORED_MODERATION_META });

    await privateFromTraining({ user: moderator, meta: { declinedReason: 'by mod' } as never });

    const meta = writtenMeta();
    expect(meta.minorFlagSnapshot).toEqual(STORED_MODERATION_META.minorFlagSnapshot);
    expect(meta.textScanFlags).toEqual(STORED_MODERATION_META.textScanFlags);
    expect(meta.textModeration).toEqual(STORED_MODERATION_META.textModeration);
    expect(meta.declinedReason).toBe('by mod');
    expect(meta).not.toHaveProperty('takenDownAt');
  });
});

// The same ruling the model form records: a moderator's unlock here must not be re-locked either.
describe('privateModelFromTraining — a moderator lifting the nsfw lock', () => {
  const listingHash = comFaceIntentTextHash({
    name: storedModel.name,
    description: storedModel.description,
    triggerWords: [],
  });
  const detection = { detected: true, textHash: listingHash, at: '2026-11-01T00:00:00.000Z' };

  it("overturns the stored detection when the lock lifted is the intent check's own", async () => {
    mockStored({
      nsfw: true,
      lockedProperties: ['nsfw'],
      meta: { systemNsfwLock: { source: 'com-face-intent', at: 'x' }, comFaceIntent: detection },
    });

    await privateFromTraining({ user: moderator, nsfw: false, lockedProperties: [] });

    expect(writtenMeta().comFaceIntent).toEqual({
      ...detection,
      overturnedAt: expect.any(String),
    });
  });

  it('keeps the detection and suppresses only the re-lock when lifting another lock', async () => {
    mockStored({ nsfw: true, lockedProperties: ['nsfw'], meta: { comFaceIntent: detection } });

    await privateFromTraining({ user: moderator, nsfw: false, lockedProperties: [] });

    expect(writtenMeta().comFaceIntent).toEqual(detection);
    expect(writtenMeta().comFaceIntentRelockSuppressed).toEqual({
      textHash: listingHash,
      at: expect.any(String),
    });
  });

  // The private flow refuses a mature save, so the owner's only reach is a lock on a SFW listing.
  it('neither overturns nor suppresses when the owner sends the lock lifted', async () => {
    mockStored({ nsfw: false, lockedProperties: ['nsfw'], meta: { comFaceIntent: detection } });

    await privateFromTraining({ user: owner, nsfw: false, lockedProperties: [] });

    expect(writtenMeta().comFaceIntent).toEqual(detection);
    expect(writtenMeta()).not.toHaveProperty('comFaceIntentRelockSuppressed');
  });

  it('leaves the verdict alone when the lock stays (control)', async () => {
    mockStored({ nsfw: true, lockedProperties: ['nsfw'], meta: { comFaceIntent: detection } });

    await privateFromTraining({ user: moderator, nsfw: false, lockedProperties: ['nsfw'] });

    expect(writtenMeta().comFaceIntent).toEqual(detection);
  });
});

describe('privateModelFromTraining — the returned model', () => {
  // The write keeps the stored moderation records; the row handed back to the caller must not carry them.
  it.each([
    ['an owner', owner],
    ['a moderator', moderator],
  ])('leaves moderator-only meta out of the response to %s', async (_, user) => {
    mockStored({
      meta: { ...STORED_MODERATION_META, profanityMatches: ['x'], systemNsfwLock: { source: 's' } },
    });

    const result = (await privateFromTraining({ user, meta: { commentsLocked: true } })) as {
      meta: object;
    };

    expect(writtenMeta()).toHaveProperty('minorFlagSnapshot');
    for (const key of [
      'minorFlagSnapshot',
      'textScanFlags',
      'textModeration',
      'profanityMatches',
      'systemNsfwLock',
    ])
      expect(result.meta).not.toHaveProperty(key);
    expect(result.meta).toHaveProperty('commentsLocked', true);
  });
});

describe('privateModelFromTraining — publish gates', () => {
  it.each(['UnpublishedViolation', 'Deleted'])(
    'refuses a non-moderator when the stored status is %s',
    async (status) => {
      mockStored({ status });

      await expect(privateFromTraining({ user: owner })).rejects.toThrow();
      expect(mockDbWrite.model.update).not.toHaveBeenCalled();
    }
  );

  it('refuses a non-moderator when the stored meta says cannotPublish', async () => {
    mockStored({ meta: { cannotPublish: true } });

    await expect(privateFromTraining({ user: owner })).rejects.toThrow();
    expect(mockDbWrite.model.update).not.toHaveBeenCalled();
  });

  it('lets a moderator through the cannotPublish gate', async () => {
    mockStored({ meta: { cannotPublish: true } });

    await expect(privateFromTraining({ user: moderator })).resolves.toBeTruthy();
    expect(mockDbWrite.model.update).toHaveBeenCalledTimes(1);
  });

  // Ruled by the Moderation Lead (hq:ky1cf68gw8ec): this flow does not restore a taken-down model,
  // whoever runs it. Restoring one is its own moderator action.
  it.each(['UnpublishedViolation', 'Deleted'])(
    'refuses a moderator too when the stored status is %s',
    async (status) => {
      mockStored({ status });

      await expect(privateFromTraining({ user: moderator })).rejects.toThrow();
      expect(mockDbWrite.model.update).not.toHaveBeenCalled();
    }
  );

  it.each(['Draft', 'Unpublished'])('still lets an owner through from %s', async (status) => {
    mockStored({ status });

    await expect(privateFromTraining({ user: owner })).resolves.toBeTruthy();
  });
});

describe('cannotPromote across a private cycle', () => {
  it('records a moderator-set cannotPromote before forcing it', async () => {
    mockStored({ meta: { cannotPromote: true } });

    await privateFromTraining({ user: owner });

    expect(writtenMeta()).toMatchObject({ cannotPromote: true, restoreCannotPromote: true });
  });

  it('records nothing when the model was promotable', async () => {
    mockStored({ meta: { cannotPromote: false } });

    await privateFromTraining({ user: owner });

    const meta = writtenMeta();
    expect(meta.cannotPromote).toBe(true);
    expect(meta).not.toHaveProperty('restoreCannotPromote');
  });

  it('does not mistake the forced value for a moderator ban when re-run on a private model', async () => {
    mockStored({ availability: Availability.Private, meta: { cannotPromote: true } });

    await privateFromTraining({ user: owner });

    expect(writtenMeta()).not.toHaveProperty('restoreCannotPromote');
  });

  it('never accepts the restore marker from the client', async () => {
    mockStored({ meta: null });

    await privateFromTraining({ user: owner, meta: { restoreCannotPromote: true } as never });

    expect(writtenMeta()).not.toHaveProperty('restoreCannotPromote');
  });
});

describe('privateModelFromTraining — the locked row', () => {
  it('refuses the owner when publishing was blocked after it was read, writing nothing', async () => {
    mockStored({});
    mockLocked({ meta: { cannotPublish: true } });

    await expect(privateFromTraining({ user: owner })).rejects.toThrow(/cannot be published/);
    expect(mockDbWrite.model.update).not.toHaveBeenCalled();
    expect(mockDbWrite.model.updateMany).not.toHaveBeenCalled();
  });

  it('keeps a moderation-owned key written after it was read', async () => {
    mockStored({ meta: { trainingStudioWorkflowId: 'wf-1' } });
    mockLocked({
      meta: { trainingStudioWorkflowId: 'wf-1', minorFlagSnapshot: { source: 'auto' } },
    });

    await privateFromTraining({ user: owner });

    expect(writtenMeta()).toMatchObject({
      trainingStudioWorkflowId: 'wf-1',
      minorFlagSnapshot: { source: 'auto' },
    });
  });

  it("records a moderator's cannotPromote set after it was read", async () => {
    mockStored({});
    mockLocked({ meta: { cannotPromote: true } });

    await privateFromTraining({ user: owner });

    expect(writtenMeta()).toMatchObject({ cannotPromote: true, restoreCannotPromote: true });
  });

  it('writes the meta it was sent when the locked row is the one it read (control)', async () => {
    mockStored({ meta: { trainingStudioWorkflowId: 'wf-1' } });

    await privateFromTraining({ user: owner, meta: { commentsLocked: true } });

    expect(writtenMeta()).toEqual({
      commentsLocked: true,
      trainingStudioWorkflowId: 'wf-1',
      cannotPromote: true,
    });
  });
});

describe('privateModelFromTraining — stored snapshot', () => {
  it('reads the stored row from the primary, never the replica', async () => {
    await privateFromTraining({ user: owner });

    expect(mockDbRead.model.findUnique).not.toHaveBeenCalled();
    expect(mockDbWrite.model.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: MODEL_ID } })
    );
  });
});

describe('toggleCannotPromote', () => {
  const toggle = () => toggleCannotPromote({ id: MODEL_ID, isModerator: true });
  let pg: PGlite;

  beforeAll(async () => {
    pg = new PGlite();
    await pg.exec(
      `CREATE TABLE "Model" (id int PRIMARY KEY, availability text NOT NULL, meta jsonb)`
    );
  });
  afterAll(() => pg.close());
  beforeEach(async () => {
    await pg.exec(`TRUNCATE "Model"`);
    mockDbWrite.$queryRaw.mockImplementation(pgliteRaw(pg).queryRaw as never);
    // What a read-then-write-back toggle would see and do: the row as it was before a scan's hold.
    mockDbWrite.model.findUnique.mockImplementation((async () => {
      const [row] = (
        await pg.query<{ meta: Record<string, unknown> | null }>(
          `SELECT id, availability, meta FROM "Model" WHERE id = $1`,
          [MODEL_ID]
        )
      ).rows;
      if (!row) return null;
      const { restrictedNsfwVerdict: _lead, ...stale } = row.meta ?? {};
      return { ...row, meta: stale };
    }) as never);
    mockDbWrite.model.update.mockImplementation((async ({ data }: { data: { meta: unknown } }) => {
      await pg.query(`UPDATE "Model" SET meta = $1 WHERE id = $2`, [
        JSON.stringify(data.meta),
        MODEL_ID,
      ]);
      return { id: MODEL_ID, meta: data.meta };
    }) as never);
  });

  const seed = (availability: string, meta: Record<string, unknown> | null) =>
    pg.query(`INSERT INTO "Model" (id, availability, meta) VALUES ($1, $2, $3)`, [
      MODEL_ID,
      availability,
      meta === null ? null : JSON.stringify(meta),
    ]);
  const stored = async () =>
    (await pg.query<{ meta: Record<string, unknown> }>(`SELECT meta FROM "Model"`)).rows[0].meta;

  const lead = { source: 'text-scan', at: '2026-11-01T00:00:00.000Z', restriction: 'sfwOnly' };

  it('keeps a scan hold that landed after the toggle could have read the row', async () => {
    await seed(Availability.Public, { cannotPromote: false, restrictedNsfwVerdict: lead });

    await toggle();

    expect(await stored()).toEqual({ cannotPromote: true, restrictedNsfwVerdict: lead });
  });

  it('records a ban for publish on a private model while keeping cannotPromote forced on', async () => {
    await seed(Availability.Private, { cannotPromote: true, restrictedNsfwVerdict: lead });

    const result = await toggle();

    const meta = { cannotPromote: true, restoreCannotPromote: true, restrictedNsfwVerdict: lead };
    expect(await stored()).toEqual(meta);
    expect(result).toEqual({ id: MODEL_ID, meta });
    expect(deleteBidsForModel).toHaveBeenCalledWith({ modelId: MODEL_ID });
  });

  it('drops the recorded ban on an unban while keeping cannotPromote forced on', async () => {
    await seed(Availability.Private, { cannotPromote: true, restoreCannotPromote: true });

    await toggle();

    expect(await stored()).toEqual({ cannotPromote: true });
    expect(deleteBidsForModel).not.toHaveBeenCalled();
  });

  it('toggles a public model directly, from a JSON-null meta too', async () => {
    await seed(Availability.Public, null);
    await pg.exec(`UPDATE "Model" SET meta = 'null'::jsonb`);

    await toggle();
    expect(await stored()).toEqual({ cannotPromote: true });

    await toggle();
    expect(await stored()).toEqual({ cannotPromote: false });
  });

  it('refuses a model that does not exist', async () => {
    await expect(toggle()).rejects.toThrow(/No model/);
  });
});

describe('publishPrivateModel', () => {
  function mockPrivateModel(overrides: { status?: string; meta?: Record<string, unknown> | null }) {
    mockDbWrite.model.findUnique.mockResolvedValue({
      id: MODEL_ID,
      userId: OWNER_ID,
      availability: Availability.Private,
      status: ModelStatus.Published,
      meta: null,
      ...overrides,
    });
    mockDbWrite.modelVersion.findMany.mockResolvedValue([{ id: 1 }]);
    // The in-transaction re-read: the version is still Published, the model is not taken down.
    mockDbWrite.$queryRaw.mockImplementation((async (strings: string[]) =>
      strings.join('').includes('FROM "ModelVersion"') ? [{ id: 1 }] : []) as never);
    mockDbWrite.post.findMany.mockResolvedValue([{ modelVersionId: 1 }]);
    mockDbRead.image.findMany.mockResolvedValue([]);
  }

  const publish = (isModerator: boolean, publishVersions = true) =>
    publishPrivateModel({ modelId: MODEL_ID, publishVersions, isModerator });

  it('applies a held scan verdict in the publish transaction, after the availability write', async () => {
    mockPrivateModel({});
    // The transaction's own model.update, so a write on the global client cannot satisfy it.
    const txModelUpdate = vi.fn();
    const tx = Object.create(mockDbWrite);
    Object.defineProperty(tx, 'model', {
      value: { findUnique: mockDbWrite.model.findUnique, update: txModelUpdate },
    });
    mockDbWrite.$transaction.mockImplementationOnce((async (fn: (t: unknown) => unknown) =>
      fn(tx)) as never);
    mockLeavingPrivate.mockResolvedValueOnce(true);
    await publish(false);
    expect(txModelUpdate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ availability: Availability.Public }),
      })
    );
    expect(mockDbWrite.model.update).not.toHaveBeenCalled();
    expect(mockLeavingPrivate).toHaveBeenCalledTimes(1);
    expect(mockLeavingPrivate.mock.calls[0][0]).toBe(tx);
    expect(mockLeavingPrivate.mock.calls[0][1]).toBe(MODEL_ID);
    expect(mockLeavingPrivate.mock.invocationCallOrder[0]).toBeGreaterThan(
      txModelUpdate.mock.invocationCallOrder[0]
    );
    expect(mockFinishApply).toHaveBeenCalledWith(MODEL_ID);
  });

  it('finishes nothing when there was no lead to apply (control)', async () => {
    mockPrivateModel({});
    await publish(false);
    expect(mockLeavingPrivate).toHaveBeenCalledTimes(1);
    expect(mockFinishApply).not.toHaveBeenCalled();
  });

  it('restores a moderator-set cannotPromote and drops the marker', async () => {
    mockPrivateModel({ meta: { cannotPromote: true, restoreCannotPromote: true } });

    await publish(false);

    const meta = updateData().meta as Record<string, unknown>;
    expect(meta.cannotPromote).toBe(true);
    expect(meta).not.toHaveProperty('restoreCannotPromote');
  });

  // The transaction's locked re-read of the model, through a client of its own so a read that
  // skips the transaction is not satisfied by the first read's mock. mockPrivateModel is the first
  // read; this is the row a moderator's write left by the time the lock is held.
  const lockedRow = (row: { status?: string; meta?: Record<string, unknown> } | null) => {
    const findUnique = vi
      .fn()
      .mockResolvedValue(
        row && { id: MODEL_ID, userId: OWNER_ID, status: ModelStatus.Published, meta: null, ...row }
      );
    mockDbWrite.$transaction.mockImplementationOnce((async (fn: (tx: unknown) => unknown) =>
      fn({
        $queryRaw: mockDbWrite.$queryRaw,
        $executeRaw: mockDbWrite.$executeRaw,
        post: { updateMany: mockDbWrite.post.updateMany },
        modelVersion: { updateMany: mockDbWrite.modelVersion.updateMany },
        model: { update: mockDbWrite.model.update, findUnique },
      })) as never);
    return findUnique;
  };

  const expectNothingWritten = () => {
    expect(mockDbWrite.model.update).not.toHaveBeenCalled();
    expect(mockDbWrite.modelVersion.updateMany).not.toHaveBeenCalled();
    expect(mockDbWrite.post.updateMany).not.toHaveBeenCalled();
    expect(
      mockDbWrite.$executeRaw.mock.calls.some(([strings]) =>
        (strings as string[]).join('?').includes('UPDATE "Post"')
      )
    ).toBe(false);
  };

  it("keeps a moderator's meta change made after it was read", async () => {
    mockPrivateModel({ meta: { cannotPromote: true, restoreCannotPromote: true } });
    lockedRow({ meta: { cannotPromote: true, restoreCannotPromote: true, minor: true } });

    await publish(false);

    expect(updateData().meta).toEqual({ cannotPromote: true, minor: true });
  });

  it('re-reads the model only once it holds the lock', async () => {
    mockPrivateModel({});
    const reread = lockedRow({});

    await publish(false);

    const lock = mockDbWrite.$queryRaw.mock.calls.findIndex(([strings]) =>
      (strings as string[]).join('').includes('FROM "Model"')
    );
    expect(lock).toBeGreaterThanOrEqual(0);
    expect(reread).toHaveBeenCalledTimes(1);
    expect(mockDbWrite.$queryRaw.mock.invocationCallOrder[lock]).toBeLessThan(
      reread.mock.invocationCallOrder[0]
    );
  });

  it('refuses the owner when publishing was blocked after it was read, and writes nothing', async () => {
    mockPrivateModel({});
    lockedRow({ meta: { cannotPublish: true } });

    await expect(publish(false)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expectNothingWritten();
  });

  it.each([ModelStatus.UnpublishedViolation, ModelStatus.Deleted])(
    'refuses the owner when the model became %s after it was read, and writes nothing',
    async (status) => {
      mockPrivateModel({});
      lockedRow({ status });

      await expect(publish(false)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      expectNothingWritten();
    }
  );

  it('lets a moderator publish when publishing was blocked after it was read, keeping the block', async () => {
    mockPrivateModel({});
    lockedRow({ meta: { cannotPublish: true } });

    await publish(true);

    expect(updateData().meta).toMatchObject({ cannotPublish: true });
  });

  it('refuses, and writes nothing, when the model was deleted after it was read', async () => {
    mockPrivateModel({});
    lockedRow(null);

    await expect(publish(false)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expectNothingWritten();
  });

  // The checks above run before the write transaction; a takedown can land in between.
  const takenDownMeanwhile = ({ model = false, versions = [{ id: 1 }] }) =>
    mockDbWrite.$queryRaw.mockImplementation((async (strings: string[]) =>
      strings.join('').includes('FROM "ModelVersion"') ? versions : [{ downed: model }]) as never);

  it('refuses a version taken down after it was read, and writes nothing', async () => {
    mockPrivateModel({});
    takenDownMeanwhile({ versions: [] });

    await expect(publish(false)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockDbWrite.model.update).not.toHaveBeenCalled();
  });

  it('refuses the owner when the model was taken down after it was read', async () => {
    mockPrivateModel({});
    takenDownMeanwhile({ model: true });

    await expect(publish(false)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockDbWrite.model.update).not.toHaveBeenCalled();
  });

  it('still lets a moderator publish a model taken down after it was read', async () => {
    mockPrivateModel({});
    takenDownMeanwhile({ model: true });

    await expect(publish(true)).resolves.toEqual({ versionIds: [1], held: false });
  });

  describe('offering its images to Knights', () => {
    const knightsImageReads = () =>
      knightsStatements.filter((st) => st.sql.includes('from "Image"'));
    beforeEach(() => {
      knightsStatements.length = 0;
      clearKnightsSourcesConfigCache();
      redisMock.sysRedis.get.mockImplementation(async (key: string) =>
        key === REDIS_SYS_KEYS.SYSTEM.KNIGHTS_V2_SOURCES ? JSON.stringify({ enabled: true }) : null
      );
    });

    it('offers the images of every post on the published versions once the publish has written them', async () => {
      mockPrivateModel({});

      await publish(false);

      await vi.waitFor(() => expect(knightsImageReads().length).toBeGreaterThan(0));
      const postReads = knightsStatements.filter((st) => st.sql.includes('from "Post" where'));
      expect(postReads).toHaveLength(1);
      expect(postReads[0].sql).toContain('"modelVersionId" in');
      expect(postReads[0].values).toContain(1);
      for (const read of [...postReads, ...knightsImageReads()]) {
        expect(read.postWritesBefore).toBeGreaterThan(0);
      }
      for (const read of knightsImageReads()) {
        expect(read.sql).toContain('"img"."postId" in');
        expect(read.values.filter((v) => typeof v === 'number')).toContain(40);
      }
    });

    it('offers nothing when the versions go back to drafts (control)', async () => {
      mockPrivateModel({});

      await publish(false, false);
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(redisMock.sysRedis.get).not.toHaveBeenCalledWith(
        REDIS_SYS_KEYS.SYSTEM.KNIGHTS_V2_SOURCES
      );
      expect(knightsImageReads()).toEqual([]);
    });
  });

  it("republishes only the owner's posts", async () => {
    mockPrivateModel({});

    await publish(false);
    const republish = mockDbWrite.$queryRaw.mock.calls.find(([strings]) =>
      (strings as string[]).join('?').includes('UPDATE "Post"')
    );
    expect(republish).toBeDefined();
    expect((republish![0] as string[]).join('?')).toMatch(/"userId" = \?/);
    expect(republish!.slice(1)).toContain(OWNER_ID);
  });

  // Post 7 is the one a takedown or a queued delete kept down: its trigger nulled the publish.
  it('releases the reviews of only the posts the publish moved and put up', async () => {
    mockPrivateModel({});
    const base = mockDbWrite.$queryRaw.getMockImplementation()!;
    mockDbWrite.$queryRaw.mockImplementation(((
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) =>
      Array.isArray(strings) && strings.join('?').includes('UPDATE "Post"')
        ? Promise.resolve([
            { id: 5, publishedAt: new Date('2026-01-01') },
            { id: 7, publishedAt: null },
          ])
        : base(strings, ...values)) as never);

    await publish(false);

    expect(syncReviewsOfMovedPosts).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ change: 'publish', postIds: [5] })
    );
  });

  it('refuses when one of several versions was taken down after it was read', async () => {
    mockPrivateModel({});
    mockDbWrite.modelVersion.findMany.mockResolvedValue([{ id: 1 }, { id: 2 }]);
    mockDbWrite.post.findMany.mockResolvedValue([{ modelVersionId: 1 }, { modelVersionId: 2 }]);
    takenDownMeanwhile({ versions: [{ id: 1 }] });

    await expect(publish(false)).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockDbWrite.model.update).not.toHaveBeenCalled();
  });

  it('reads the versions from the primary, never the replica', async () => {
    mockPrivateModel({});

    await publish(false);
    expect(mockDbRead.modelVersion.findMany).not.toHaveBeenCalled();
    expect(mockDbWrite.modelVersion.findMany).toHaveBeenCalled();
  });

  it('reads the stored row from the primary, never the replica', async () => {
    mockPrivateModel({});

    await publish(false);

    expect(mockDbRead.model.findUnique).not.toHaveBeenCalled();
    expect(mockDbWrite.model.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: MODEL_ID } })
    );
  });

  it('publishes with the moderator ban recorded while private', async () => {
    mockPrivateModel({ meta: { cannotPromote: true, restoreCannotPromote: true } });

    await publish(false);

    expect((updateData().meta as Record<string, unknown>).cannotPromote).toBe(true);
  });

  it('makes the model promotable again when nothing was recorded', async () => {
    mockPrivateModel({ meta: { cannotPromote: true } });

    await publish(false);

    const meta = updateData().meta as Record<string, unknown>;
    expect(meta.cannotPromote).toBe(false);
    expect(meta).not.toHaveProperty('restoreCannotPromote');
  });

  it.each([ModelStatus.UnpublishedViolation, ModelStatus.Deleted])(
    'refuses a non-moderator when the stored status is %s, with or without publishing versions',
    async (status) => {
      mockPrivateModel({ status });

      await expect(publish(false)).rejects.toThrow();
      await expect(publish(false, false)).rejects.toThrow();
      expect(mockDbWrite.model.update).not.toHaveBeenCalled();
    }
  );

  it('refuses a non-moderator when the stored meta says cannotPublish', async () => {
    mockPrivateModel({ meta: { cannotPublish: true } });

    await expect(publish(false)).rejects.toThrow();
    expect(mockDbWrite.model.update).not.toHaveBeenCalled();
  });

  it('lets a moderator through both gates', async () => {
    mockPrivateModel({ status: ModelStatus.UnpublishedViolation, meta: { cannotPublish: true } });

    await expect(publish(true)).resolves.toEqual({ versionIds: [1], held: false });
    expect(mockDbWrite.model.update).toHaveBeenCalledTimes(1);
  });

  it('publishes a clean private model for its owner', async () => {
    mockPrivateModel({});

    await expect(publish(false)).resolves.toEqual({ versionIds: [1], held: false });
  });
});

describe('privateModelFromTraining — name length cap', () => {
  it('refuses renaming the model to over 150 characters', async () => {
    await expect(privateFromTraining({ user: owner, name: 'n'.repeat(151) })).rejects.toThrow(
      'Model name must be 150 characters or fewer.'
    );
    expect(mockDbWrite.model.update).not.toHaveBeenCalled();
  });

  it('saves a model whose over-limit stored name is re-sent unchanged', async () => {
    mockStored({ name: 'n'.repeat(200) });
    await privateFromTraining({ user: owner, name: 'n'.repeat(200) });
    expect(updateData().name).toBe('n'.repeat(200));
  });
});

describe('privateModelFromTraining — moderation log for text edits', () => {
  const logged = () =>
    vi.mocked(trackModActivity).mock.calls.map(([userId, input]) => [userId, input.activity]);

  it('logs a moderator renaming someone else’s model, and records the old and new name', async () => {
    const entityChanges = vi.fn().mockResolvedValue(undefined);

    await privateFromTraining({
      user: moderator,
      name: 'Renamed',
      tracker: { entityChanges },
    });

    expect(logged()).toEqual([[MODERATOR_ID, 'editName']]);
    expect(entityChanges.mock.calls[0][0]).toEqual([
      expect.objectContaining({ field: 'name', oldValue: '"Test Model"', newValue: '"Renamed"' }),
    ]);
  });

  it('logs the impersonating moderator', async () => {
    await privateFromTraining({ user: owner, impersonatedBy: MODERATOR_ID, name: 'Renamed' });

    expect(logged()).toEqual([[MODERATOR_ID, 'editName']]);
  });

  it('logs nothing for an owner rename or a moderator resave', async () => {
    await privateFromTraining({ user: owner, name: 'Renamed' });
    await privateFromTraining({ user: moderator });

    expect(trackModActivity).not.toHaveBeenCalled();
  });

  it('logs nothing when a moderator resends the stored name, padded or not', async () => {
    await privateFromTraining({ user: moderator, name: 'Test Model' });
    await privateFromTraining({ user: moderator, name: '  Test Model ' });

    expect(trackModActivity).not.toHaveBeenCalled();
  });
});
