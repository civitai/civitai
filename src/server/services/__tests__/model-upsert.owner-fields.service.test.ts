import { PGlite } from '@electric-sql/pglite';
import { afterAll, describe, it, expect, vi, beforeEach } from 'vitest';
import { Prisma } from '@prisma/client';
import type * as ModeModule from '~/server/services/text-scan/mode';
import type * as AppealTextHash from '~/server/services/text-scan/actions/appeal-text-hash';
import type * as ModelNsfw from '~/server/services/text-scan/actions/model-nsfw';
import type * as ModelCoverService from '~/server/services/model-cover.service';
import type * as ComFaceRecheck from '~/server/services/model-com-face-recheck.service';
import type * as TextScanPreview from '~/server/services/text-scan/preview';
import type { TextScanField } from '~/server/services/text-scan/types';
import {
  setProfanityListReaderForTests,
  type ProfanityListSource,
} from '~/server/services/profanity-list.service';
import { sfwFaceStampHash } from '~/server/services/model-sfw-face-stamp';
import { sfwBrowsingLevelsFlag } from '~/shared/constants/browsingLevel.constants';
import { minorContentBrowsingLevelsFlag } from '@civitai/shared/minor-content-gate';

// Unit tests for upsertModel's owner-writable fields: moderation-owned meta and availability.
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
vi.mock('~/server/db/pgDb', () => ({ pgDbRead: {}, pgDbWrite: {}, pgDbReadLong: {} }));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: null, Tracker: class {} }));
vi.mock('~/server/flipt/client', () => ({ isFlipt: vi.fn(() => false), FLIPT_FEATURE_FLAGS: {} }));
// The title stamp needs the managed list; the real service answers 'shipped' with the flag mocked off.
const listSource = { value: 'managed' as ProfanityListSource };
setProfanityListReaderForTests({
  read: async () => ({
    blocked: null,
    allowed: null,
    source: listSource.value,
    version: listSource.value === 'managed' ? 'list-v1' : undefined,
  }),
});
afterAll(() => setProfanityListReaderForTests());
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
  getImagesForModelVersion: vi.fn(),
  getImagesForModelVersionCache: {},
  queueImageSearchIndexUpdate: vi.fn(),
}));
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
  bustUserSettings: vi.fn(),
  patchUserSettings: vi.fn(),
  deleteBasicDataForUser: vi.fn(),
  getCosmeticsForUsers: vi.fn(),
  getProfilePicturesForUsers: vi.fn(),
}));
vi.mock('~/server/utils/cache-helpers', () => ({
  bustFetchThroughCache: vi.fn(),
  fetchThroughCache: vi.fn(),
}));
vi.mock('~/server/redis/resource-data.redis', () => ({ resourceDataCache: { bust: vi.fn() } }));
vi.mock('~/utils/s3-utils', () => ({ deleteModelFileObjects: vi.fn() }));
vi.mock('~/utils/storage-resolver', () => ({ deregisterFileLocationsBatch: vi.fn() }));
// Pinned per test: 'off' by default keeps the profanity tests about the path they were written for.
vi.mock('~/server/services/text-scan/mode', async (importOriginal) => ({
  ...(await importOriginal<typeof ModeModule>()),
  getTextScanMode: vi.fn(),
}));
const { mockAssertCoverImagesValid } = vi.hoisted(() => ({
  mockAssertCoverImagesValid: vi.fn(),
}));
vi.mock('~/server/services/model-cover.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelCoverService>()),
  assertCoverImagesValid: mockAssertCoverImagesValid,
}));
const { mockQueueComFaceRecheck, mockQueueComFaceRestore, mockRescanTextAfterFaceLoss } =
  vi.hoisted(() => ({
    mockQueueComFaceRecheck: vi.fn(),
    mockQueueComFaceRestore: vi.fn(),
    mockRescanTextAfterFaceLoss: vi.fn(),
  }));
vi.mock('~/server/services/model-com-face-recheck.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ComFaceRecheck>()),
  queueComFaceRecheck: mockQueueComFaceRecheck,
  queueComFaceRestore: mockQueueComFaceRestore,
  rescanTextAfterFaceLoss: mockRescanTextAfterFaceLoss,
}));
const { mockPreviewComFaceIntent, mockPreviewTextScanNsfw } = vi.hoisted(() => ({
  mockPreviewComFaceIntent: vi.fn(),
  mockPreviewTextScanNsfw: vi.fn(),
}));
vi.mock('~/server/services/text-scan/preview', async (importOriginal) => ({
  ...(await importOriginal<typeof TextScanPreview>()),
  previewComFaceIntent: mockPreviewComFaceIntent,
  previewTextScanNsfw: mockPreviewTextScanNsfw,
}));
const { mockSettleAppeals } = vi.hoisted(() => ({ mockSettleAppeals: vi.fn() }));
vi.mock('~/server/services/text-scan/actions/appeal-text-hash', async (importOriginal) => ({
  ...(await importOriginal<typeof AppealTextHash>()),
  settleFlagAppealsAfterModeratorLift: mockSettleAppeals,
}));
const {
  mockApplyHeldVerdict,
  mockLeavingPrivate,
  mockFinishApply,
  mockDropLiftedBy,
  mockHoldLead,
  mockHoldLeadAfterSfwOnlyLift,
  mockNotifyHeld,
} = vi.hoisted(() => ({
  mockHoldLeadAfterSfwOnlyLift: vi.fn(async (..._args: unknown[]) => undefined),
  mockDropLiftedBy: vi.fn(async (..._args: unknown[]) => undefined),
  mockHoldLead: vi.fn(async (..._args: unknown[]) => undefined),
  mockApplyHeldVerdict: vi.fn(async (): Promise<null> => null),
  mockLeavingPrivate: vi.fn(async (_db: unknown, _id: number) => false),
  mockFinishApply: vi.fn(async (_id: number) => undefined),
  mockNotifyHeld: vi.fn(async (_notices: unknown[]) => undefined),
}));
vi.mock('~/server/services/text-scan/actions/model-nsfw', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelNsfw>()),
  applyHeldRestrictedVerdict: mockApplyHeldVerdict,
  applyHeldVerdictLeavingPrivate: mockLeavingPrivate,
  finishHeldVerdictApply: mockFinishApply,
  notifyComFaceHeldVerdictApplied: mockNotifyHeld,
  dropLiftedBy: mockDropLiftedBy,
  holdLeadAfterFlagLift: mockHoldLead,
  holdLeadAfterSfwOnlyLift: mockHoldLeadAfterSfwOnlyLift,
}));
import { MODERATION_FLOW_META_KEYS } from '~/server/utils/minor-flag-meta';
import { ModelStatus, ModelType, ModelUploadType } from '~/shared/utils/prisma/enums';
import { Availability } from '~/shared/utils/prisma/enums';
import type { ModelMeta, ModelUpsertInput } from '~/server/schema/model.schema';
import {
  comFaceIntentTextHash,
  reusableComFaceIntent,
} from '~/server/services/model-com-face-intent.service';
import {
  copyGallerySettingsToAllModelsByUser,
  heldGalleryLevel,
  upsertModel,
} from '~/server/services/model.service';
import { dbMock } from '~/__tests__/mocks/db.mock';
import '~/__tests__/mocks/redis.mock';
import { getTextScanMode } from '~/server/services/text-scan/mode';
import { trackModActivity } from '~/server/services/moderator.service';
import { recordedOwnership } from './model-ownership-db';
import { pgliteRaw } from '~/server/events/__tests__/pglite-prisma';

const mockDbRead = dbMock.dbRead;
const mockDbWrite = dbMock.dbWrite;

const OWNER_ID = 101;
const MODERATOR_ID = 7;
const MODEL_ID = 42;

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
  availability: Availability.Public as Availability,
  status: ModelStatus.Published as ModelStatus,
  createdAt: new Date('2025-01-01T00:00:00Z'),
  allowNoCredit: true,
  allowCommercialUse: ['Image'] as string[],
  allowDerivatives: true,
  allowDifferentLicense: false,
  coverImageId: null as number | null,
  sfwName: null as string | null,
  sfwDescription: null as string | null,
  sfwCoverImageId: null as number | null,
};

// The row the save's transaction locks: the same as the first read unless a test says otherwise.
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

/** What a write that landed after the save's first read left in the row it then locks. */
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

function upsert(
  input: Partial<ModelUpsertInput> & {
    userId: number;
    isModerator?: boolean;
    impersonatedBy?: number;
  }
) {
  return upsertModel({ ...baseInput, ...input } as Parameters<typeof upsertModel>[0]);
}

function updateData() {
  return mockDbWrite.model.update.mock.calls[0][0].data as Record<string, unknown>;
}

function createData() {
  return mockDbWrite.model.create.mock.calls[0][0].data as Record<string, unknown>;
}

beforeEach(() => {
  vi.clearAllMocks();
  lockHeld = false;
  vi.mocked(getTextScanMode).mockResolvedValue('off');
  mockEvaluateContent.mockReturnValue({
    shouldMarkNSFW: false,
    reason: 'No profanity detected',
    suggestedLevel: 1,
    metrics: { matchCount: 0, uniqueWords: 0, totalWords: 2, density: 0 },
    matchedWords: [],
  });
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
      status: ModelStatus.Published,
      meta: null,
      availability: 'Public',
      ...data,
      modelVersions: [],
    })
  );
});

const FLOW_KEYS = [
  'cannotPublish',
  'cannotPromote',
  'unpublishedReason',
  'unpublishedAt',
  'unpublishedBy',
  'customMessage',
  'needsReview',
  'declinedReason',
  'declinedAt',
  'takenDownAt',
  'takenDownBy',
  'archivedAt',
  'archivedBy',
] as const;

const FORGED = {
  cannotPublish: false,
  cannotPromote: false,
  unpublishedReason: 'forged',
  unpublishedAt: '2000-01-01T00:00:00.000Z',
  unpublishedBy: 999,
  customMessage: 'forged',
  needsReview: false,
  declinedReason: 'forged',
  declinedAt: '2000-01-01T00:00:00.000Z',
  takenDownAt: '2000-01-01T00:00:00.000Z',
  takenDownBy: 999,
  archivedAt: '2000-01-01T00:00:00.000Z',
  archivedBy: 999,
};

const STORED_FLOW_META = {
  cannotPublish: true,
  cannotPromote: true,
  unpublishedReason: 'violation',
  unpublishedAt: '2026-01-01T00:00:00.000Z',
  unpublishedBy: MODERATOR_ID,
  customMessage: 'stored',
  needsReview: true,
  declinedReason: 'stored',
  declinedAt: '2026-01-01T00:00:00.000Z',
  takenDownAt: '2026-01-01T00:00:00.000Z',
  takenDownBy: MODERATOR_ID,
  archivedAt: '2026-01-01T00:00:00.000Z',
  archivedBy: MODERATOR_ID,
};

describe('moderation-flow meta keys', () => {
  it('covers every key a moderation flow writes', () => {
    expect([...MODERATION_FLOW_META_KEYS].sort()).toEqual([...FLOW_KEYS].sort());
  });

  it('preserves stored values when a non-moderator update sends them back changed', async () => {
    mockStored({ meta: { ...STORED_FLOW_META, hideBuzz: false } });

    await upsert({
      id: MODEL_ID,
      userId: OWNER_ID,
      meta: { ...FORGED, hideBuzz: true } as ModelUpsertInput['meta'],
    });

    expect(updateData().meta).toEqual({ ...STORED_FLOW_META, hideBuzz: true });
  });

  it('does not let a non-moderator update add a flow key the model never had', async () => {
    mockStored({ meta: null });

    await upsert({
      id: MODEL_ID,
      userId: OWNER_ID,
      meta: { ...FORGED, hideBuzz: true } as ModelUpsertInput['meta'],
    });

    expect(updateData().meta).toEqual({ hideBuzz: true });
  });

  it('drops flow keys from a non-moderator create and keeps owner keys', async () => {
    await upsert({
      userId: OWNER_ID,
      meta: { ...FORGED, hideBuzz: true } as ModelUpsertInput['meta'],
    });

    expect(createData().meta).toEqual({ hideBuzz: true, bountyId: undefined });
  });

  it('lets a moderator write flow keys through upsert as before', async () => {
    mockStored({ meta: STORED_FLOW_META });

    await upsert({
      id: MODEL_ID,
      userId: MODERATOR_ID,
      isModerator: true,
      meta: { cannotPublish: false } as ModelUpsertInput['meta'],
    });

    expect(updateData().meta).toEqual({ ...STORED_FLOW_META, cannotPublish: false });
  });
});

describe('the civitai.com title stamp at save', () => {
  const stamp = (name: string) => ({ name, list: 'list-v1', at: expect.any(String) });
  const hit = {
    shouldMarkNSFW: true,
    reason: 'x',
    suggestedLevel: 4,
    metrics: { matchCount: 1, uniqueWords: 1, totalWords: 2, density: 0.5 },
    matchedWords: ['x'],
  };

  it('stamps a clean title of a mature model', async () => {
    mockStored({ nsfw: true });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, name: 'Clean title', nsfw: true });
    expect((updateData().meta as ModelMeta).comTitleChecked).toEqual(stamp('Clean title'));
  });

  it.each(['shipped', 'fallback', 'stale'] as const)(
    'leaves a clean title unstamped when the list read is %s',
    async (source) => {
      listSource.value = source;
      try {
        mockStored({ nsfw: true });
        await upsert({ id: MODEL_ID, userId: OWNER_ID, name: 'Clean title', nsfw: true });
        expect(updateData().meta ?? {}).not.toHaveProperty('comTitleChecked');
      } finally {
        listSource.value = 'managed';
      }
    }
  );

  it('leaves a title the filter matches unstamped', async () => {
    mockStored({ nsfw: true });
    mockEvaluateContent.mockReturnValue(hit);
    await upsert({ id: MODEL_ID, userId: OWNER_ID, name: 'Held title', nsfw: true });
    expect(updateData().meta ?? {}).not.toHaveProperty('comTitleChecked');
  });

  it('a retitle to a title the filter matches drops the old stamp', async () => {
    mockStored({ nsfw: true, meta: { comTitleChecked: stamp('Old title') } });
    mockEvaluateContent.mockReturnValue(hit);
    await upsert({ id: MODEL_ID, userId: OWNER_ID, name: 'New held title', nsfw: true });
    expect(updateData().meta ?? {}).not.toHaveProperty('comTitleChecked');
  });

  it('a clean retitle records the new title in place of the old', async () => {
    mockStored({ nsfw: true, meta: { comTitleChecked: stamp('Old title') } });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, name: 'New clean title', nsfw: true });
    expect((updateData().meta as ModelMeta).comTitleChecked).toEqual(stamp('New clean title'));
  });

  it('a filter that throws leaves the title unstamped and the save succeeds', async () => {
    mockStored({ nsfw: true, meta: { comTitleChecked: stamp('Old title') } });
    mockEvaluateContent.mockImplementation(() => {
      throw new Error('list unavailable');
    });
    await expect(
      upsert({ id: MODEL_ID, userId: OWNER_ID, name: 'Any title', nsfw: true })
    ).resolves.toBeDefined();
    expect(updateData().meta ?? {}).not.toHaveProperty('comTitleChecked');
  });

  it('an owner cannot send the stamp for a title that was never checked', async () => {
    mockStored({ nsfw: true });
    mockEvaluateContent.mockReturnValue(hit);
    await upsert({
      id: MODEL_ID,
      userId: OWNER_ID,
      name: 'Held title',
      nsfw: true,
      meta: { comTitleChecked: stamp('Held title') } as ModelUpsertInput['meta'],
    });
    expect(updateData().meta ?? {}).not.toHaveProperty('comTitleChecked');
  });

  it('an owner cannot send the stamp on a save that reads no verdict', async () => {
    mockStored({ nsfw: false });
    await upsert({
      id: MODEL_ID,
      userId: OWNER_ID,
      name: undefined,
      nsfw: false,
      meta: { comTitleChecked: stamp('Never checked') } as ModelUpsertInput['meta'],
    });
    expect(updateData().meta ?? {}).not.toHaveProperty('comTitleChecked');
  });

  it('a retitle of a model that is not mature drops the old stamp without reading the filter', async () => {
    mockStored({ nsfw: false, meta: { comTitleChecked: stamp('Old title') } });
    mockEvaluateContent.mockClear();
    await upsert({ id: MODEL_ID, userId: OWNER_ID, name: 'Other title', nsfw: false });
    expect(updateData().meta ?? {}).not.toHaveProperty('comTitleChecked');
    expect(mockEvaluateContent).not.toHaveBeenCalledWith('Other title');
  });

  it('does not check the title of a model that is not mature', async () => {
    mockStored({ nsfw: false });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, name: 'Plain', nsfw: false });
    expect(updateData().meta ?? {}).not.toHaveProperty('comTitleChecked');
  });
});

// The nsfw lock backfill's record decides what a revert touches: an owner's save cannot change it.
describe('nsfwLockBackfill', () => {
  const STORED_BACKFILL = {
    at: '2026-11-25T00:00:00.000Z',
    bucket: 'scan-locks',
    priorLockedProperties: ['nsfw', 'tags'],
    revertedAt: '2026-11-26T00:00:00.000Z',
  };

  it.each([
    ['leaves it out', {}],
    [
      'sends a stale copy without revertedAt',
      { nsfwLockBackfill: { ...STORED_BACKFILL, revertedAt: undefined } },
    ],
    [
      'sends a forged one',
      { nsfwLockBackfill: { at: 'x', bucket: 'other', priorLockedProperties: [] } },
    ],
  ])('keeps the stored record when an owner save %s', async (_case, sent) => {
    mockStored({ meta: { nsfwLockBackfill: STORED_BACKFILL } });

    await upsert({
      id: MODEL_ID,
      userId: OWNER_ID,
      meta: { ...sent, hideBuzz: true } as ModelUpsertInput['meta'],
    });

    expect(updateData().meta).toEqual({ nsfwLockBackfill: STORED_BACKFILL, hideBuzz: true });
  });

  it('does not let an owner save add one the model never had', async () => {
    mockStored({ meta: null });

    await upsert({
      id: MODEL_ID,
      userId: OWNER_ID,
      meta: { nsfwLockBackfill: STORED_BACKFILL, hideBuzz: true } as ModelUpsertInput['meta'],
    });

    expect(updateData().meta).toEqual({ hideBuzz: true });
  });
});

// The .com re-check's record that it took the model off civitai.com. If client meta could clear it,
// the owner would lose the notice; if it could forge one, the owner would see a removal that never happened.
describe('comFaceRemoved', () => {
  const MARKER = { at: '2026-11-05T00:00:00.000Z', sfwCoverImageId: 5, reason: 'detected' };

  it.each([
    ['an owner', OWNER_ID, false],
    ['a moderator', MODERATOR_ID, true],
  ])('is dropped from %s’s meta on a model without it', async (_, userId, isModerator) => {
    mockStored({ meta: {} });
    await upsert({
      id: MODEL_ID,
      userId,
      isModerator,
      meta: { comFaceRemoved: MARKER, hideBuzz: true } as ModelUpsertInput['meta'],
    });
    expect(updateData().meta).toEqual({ hideBuzz: true });
  });

  it.each([
    ['an owner clears', OWNER_ID, false, null],
    ['a moderator clears', MODERATOR_ID, true, null],
    ['an owner rewrites', OWNER_ID, false, { ...MARKER, sfwCoverImageId: 999 }],
  ])('keeps the stored marker when %s it', async (_, userId, isModerator, sent) => {
    mockStored({ meta: { comFaceRemoved: MARKER } });
    await upsert({
      id: MODEL_ID,
      userId,
      isModerator,
      meta: { comFaceRemoved: sent, hideBuzz: true } as ModelUpsertInput['meta'],
    });
    expect(updateData().meta).toEqual({ comFaceRemoved: MARKER, hideBuzz: true });
  });
});

// Lifting the intent check's own lock is a ruling on the intent; lifting any other lock is a ruling on
// the rating only, which must not clear the face but must not be undone by a re-lock either.
describe('a moderator lifting the nsfw lock', () => {
  const words = ['trigger'];
  const listingHash = comFaceIntentTextHash({
    name: storedModel.name,
    description: storedModel.description,
    triggerWords: words,
  });
  const detection = {
    detected: true,
    reason: 'r',
    textHash: listingHash,
    promptId: 77,
    at: '2026-11-01T00:00:00.000Z',
    priorSystemNsfwLock: { source: 'text-scan', at: '2026-10-01T00:00:00.000Z' },
    laterVerdict: { source: 'xguard-text-moderation', at: '2026-11-02T00:00:00.000Z' },
  };
  const intentLock = { source: 'com-face-intent', at: '2026-11-01T00:00:00.000Z' };

  beforeEach(() => {
    mockDbWrite.modelVersion.findMany.mockImplementation((async (args: {
      select?: { trainedWords?: boolean };
    }) => (args.select?.trainedWords ? [{ trainedWords: words }] : [])) as never);
  });

  const unlock = (edit: { name?: string; description?: string } = {}) =>
    upsert({
      id: MODEL_ID,
      userId: MODERATOR_ID,
      isModerator: true,
      lockedProperties: [],
      ...edit,
    });

  it("overturns the stored detection when the lock lifted is the intent check's own", async () => {
    mockStored({
      nsfw: true,
      lockedProperties: ['nsfw'],
      meta: { systemNsfwLock: intentLock, comFaceIntent: detection },
    });
    await unlock();
    const meta = updateData().meta as ModelMeta;
    expect(meta.comFaceIntent).toMatchObject({ detected: true, textHash: listingHash });
    expect(meta.comFaceIntent?.overturnedAt).toEqual(expect.any(String));
    expect(meta.comFaceIntent).not.toHaveProperty('priorSystemNsfwLock');
    expect(meta.comFaceIntent).not.toHaveProperty('laterVerdict');
    expect(reusableComFaceIntent(meta, listingHash, 77)).toEqual({
      detected: false,
      reason: 'r',
      promptId: 77,
    });
    expect(meta).not.toHaveProperty('comFaceIntentRelockSuppressed');
  });

  it.each([
    ['a text-scan lock', { systemNsfwLock: { source: 'text-scan', at: 'x' } }],
    ['a lock with no system marker', {}],
  ])('keeps the detection and only suppresses the re-lock when lifting %s', async (_, marker) => {
    mockStored({
      nsfw: true,
      lockedProperties: ['nsfw'],
      meta: { ...marker, comFaceIntent: detection },
    });
    await unlock();
    const meta = updateData().meta as ModelMeta;
    expect(meta.comFaceIntent).toEqual(detection);
    expect(reusableComFaceIntent(meta, listingHash, 77)).toEqual({
      detected: true,
      reason: 'r',
      promptId: 77,
    });
    expect(meta.comFaceIntentRelockSuppressed).toEqual({
      textHash: listingHash,
      at: expect.any(String),
    });
  });

  // Text the same save writes has never been read by the check: it must be judged, not allowed.
  it('stores no verdict for text the unlock save also edits', async () => {
    mockStored({
      nsfw: true,
      lockedProperties: ['nsfw'],
      meta: { systemNsfwLock: intentLock, comFaceIntent: detection },
    });
    const edited = { name: 'Renamed', description: 'Rewritten' };
    await unlock(edited);
    const editedHash = comFaceIntentTextHash({ ...edited, triggerWords: words });
    const meta = updateData().meta as ModelMeta;
    expect(meta.comFaceIntent).toEqual(detection);
    expect(reusableComFaceIntent(meta, editedHash, 77)).toBeNull();
  });

  it('keys the re-lock suppression to the text the save leaves', async () => {
    mockStored({ nsfw: true, lockedProperties: ['nsfw'], meta: { comFaceIntent: detection } });
    const edited = { name: 'Renamed', description: 'Rewritten' };
    await unlock(edited);
    expect((updateData().meta as ModelMeta).comFaceIntentRelockSuppressed?.textHash).toBe(
      comFaceIntentTextHash({ ...edited, triggerWords: words })
    );
  });

  it("writes nothing on an owner's save (control)", async () => {
    mockStored({ nsfw: true, lockedProperties: ['nsfw'], meta: { comFaceIntent: detection } });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, lockedProperties: [] });
    const meta = updateData().meta as ModelMeta;
    expect(meta.comFaceIntent).toEqual(detection);
    expect(meta).not.toHaveProperty('comFaceIntentRelockSuppressed');
  });

  it('writes nothing when the save keeps the lock (control)', async () => {
    mockStored({ nsfw: true, lockedProperties: ['nsfw'], meta: { comFaceIntent: detection } });
    await upsert({
      id: MODEL_ID,
      userId: MODERATOR_ID,
      isModerator: true,
      lockedProperties: ['nsfw'],
    });
    const meta = updateData().meta as ModelMeta;
    expect(meta.comFaceIntent).toEqual(detection);
    expect(meta).not.toHaveProperty('comFaceIntentRelockSuppressed');
  });
});

describe('the locked row', () => {
  it('keeps a moderation key written after an owner’s save read the model', async () => {
    mockStored({ meta: {} });
    mockLocked({ meta: { cannotPublish: true } });
    await upsert({
      id: MODEL_ID,
      userId: OWNER_ID,
      meta: { hideBuzz: true } as ModelUpsertInput['meta'],
    });
    expect(updateData().meta).toEqual({ cannotPublish: true, hideBuzz: true });
  });

  it('refuses an owner’s stale availability once the model was made private after the read', async () => {
    mockStored({ availability: Availability.Public });
    mockLocked({ availability: Availability.Private });
    await expect(
      upsert({ id: MODEL_ID, userId: OWNER_ID, availability: Availability.Public })
    ).rejects.toThrow(/availability/);
    expect(mockDbWrite.model.update).not.toHaveBeenCalled();
  });

  it('writes the owner’s meta over the row it read (control)', async () => {
    mockStored({ meta: { hideDownloads: true } });
    await upsert({
      id: MODEL_ID,
      userId: OWNER_ID,
      meta: { hideBuzz: true } as ModelUpsertInput['meta'],
    });
    expect(updateData().meta).toEqual({ hideDownloads: true, hideBuzz: true });
  });
});

describe('stored snapshot', () => {
  it('reads the stored row from the primary, never the replica', async () => {
    await upsert({ id: MODEL_ID, userId: OWNER_ID });

    expect(mockDbRead.model.findUnique).not.toHaveBeenCalled();
    expect(mockDbWrite.model.findUnique).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: MODEL_ID } })
    );
  });
});

describe('cannotPromote on a private model', () => {
  const privateStored = (meta: Record<string, unknown>) =>
    mockStored({ availability: Availability.Private, meta });

  it('keeps cannotPromote forced on and records a moderator ban for publish', async () => {
    privateStored({ cannotPromote: true });

    await upsert({
      id: MODEL_ID,
      userId: MODERATOR_ID,
      isModerator: true,
      meta: { cannotPromote: true } as ModelUpsertInput['meta'],
    });

    expect(updateData().meta).toEqual({ cannotPromote: true, restoreCannotPromote: true });
  });

  it('records a moderator ban set after the save read the model', async () => {
    privateStored({ cannotPromote: true });
    mockLocked({ meta: { cannotPromote: true, restoreCannotPromote: true } });

    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true });

    expect(updateData().meta).toEqual({ cannotPromote: true, restoreCannotPromote: true });
  });

  it('keeps cannotPromote forced on for a model made private after the save read it', async () => {
    mockStored({ availability: Availability.Public, meta: {} });
    mockLocked({ availability: Availability.Private, meta: { cannotPromote: true } });

    await upsert({
      id: MODEL_ID,
      userId: MODERATOR_ID,
      isModerator: true,
      meta: { cannotPromote: false } as ModelUpsertInput['meta'],
    });

    expect(updateData().meta).toEqual({ cannotPromote: true });
  });

  it('keeps cannotPromote forced on and drops the marker on a moderator unban', async () => {
    privateStored({ cannotPromote: true, restoreCannotPromote: true });

    await upsert({
      id: MODEL_ID,
      userId: MODERATOR_ID,
      isModerator: true,
      meta: { cannotPromote: false } as ModelUpsertInput['meta'],
    });

    const meta = updateData().meta as Record<string, unknown>;
    expect(meta.cannotPromote).toBe(true);
    expect(meta).not.toHaveProperty('restoreCannotPromote');
  });

  it('leaves the marker alone when the moderator does not send cannotPromote', async () => {
    privateStored({ cannotPromote: true, restoreCannotPromote: true });

    await upsert({
      id: MODEL_ID,
      userId: MODERATOR_ID,
      isModerator: true,
      meta: { hideBuzz: true } as ModelUpsertInput['meta'],
    });

    expect(updateData().meta).toEqual({
      cannotPromote: true,
      restoreCannotPromote: true,
      hideBuzz: true,
    });
  });

  it('never lets the client author the marker', async () => {
    privateStored({ cannotPromote: true });

    await upsert({
      id: MODEL_ID,
      userId: OWNER_ID,
      meta: { restoreCannotPromote: true } as ModelUpsertInput['meta'],
    });

    expect(updateData().meta).toEqual({ cannotPromote: true });
  });
});

describe('availability', () => {
  it('refuses a non-moderator Private to Public change on a published model', async () => {
    mockStored({ availability: Availability.Private });

    await expect(
      upsert({ id: MODEL_ID, userId: OWNER_ID, availability: Availability.Public })
    ).rejects.toThrow(/publish/i);
    expect(mockDbWrite.model.update).not.toHaveBeenCalled();
  });

  it('refuses a non-moderator Public to Private change on a published model', async () => {
    mockStored({ availability: Availability.Public });

    await expect(
      upsert({ id: MODEL_ID, userId: OWNER_ID, availability: Availability.Private, sfwOnly: true })
    ).rejects.toThrow(/private/i);
    expect(mockDbWrite.model.update).not.toHaveBeenCalled();
  });

  it('accepts replaying the stored availability on a published model', async () => {
    mockStored({ availability: Availability.Private });

    await upsert({ id: MODEL_ID, userId: OWNER_ID, availability: Availability.Private });

    expect(mockDbWrite.model.update).toHaveBeenCalledTimes(1);
  });

  it('lets a moderator change availability on a published model', async () => {
    mockStored({ availability: Availability.Private });

    await upsert({
      id: MODEL_ID,
      userId: MODERATOR_ID,
      isModerator: true,
      availability: Availability.Public,
    });

    expect(updateData().availability).toBe(Availability.Public);
  });

  it('refuses a non-moderator availability change on a Draft model too', async () => {
    mockStored({ availability: Availability.Public, status: ModelStatus.Draft });

    await expect(
      upsert({ id: MODEL_ID, userId: OWNER_ID, availability: Availability.Private, sfwOnly: true })
    ).rejects.toThrow(/private/i);

    mockStored({ availability: Availability.Private, status: ModelStatus.Draft });

    await expect(
      upsert({ id: MODEL_ID, userId: OWNER_ID, availability: Availability.Public })
    ).rejects.toThrow(/private/i);
    expect(mockDbWrite.model.update).not.toHaveBeenCalled();
  });

  it('refuses a non-moderator Private create', async () => {
    await expect(
      upsert({ userId: OWNER_ID, availability: Availability.Private, sfwOnly: true })
    ).rejects.toThrow(/private/i);
    expect(mockDbWrite.model.create).not.toHaveBeenCalled();
  });

  it('lets a moderator create a Private model', async () => {
    mockGetHighestTierSubscription.mockResolvedValue(null);

    await upsert({
      userId: MODERATOR_ID,
      isModerator: true,
      availability: Availability.Private,
      sfwOnly: true,
    });

    expect(createData().availability).toBe(Availability.Private);
  });

  it('leaves a Public create alone', async () => {
    mockGetHighestTierSubscription.mockResolvedValue(null);

    await upsert({ userId: OWNER_ID, availability: Availability.Public });

    expect(createData().availability).toBe(Availability.Public);
  });

  it('records the creator as the first owner of the new model, in the create transaction', async () => {
    mockGetHighestTierSubscription.mockResolvedValue(null);
    mockDbWrite.model.create.mockResolvedValueOnce({
      id: 4242,
      nsfwLevel: 0,
      meta: null,
      availability: Availability.Public,
    } as never);
    // A distinct client with its own raw writer, so a write on dbWrite would not pass for one on it.
    const txExecuteRaw = vi.fn(async () => 1);
    const tx = new Proxy(mockDbWrite, {
      get: (target, key) =>
        key === '$executeRaw' ? txExecuteRaw : (target as Record<string | symbol, unknown>)[key],
    });
    mockDbWrite.$transaction.mockImplementationOnce(async (fn: (client: unknown) => unknown) =>
      fn(tx)
    );

    await upsert({ userId: OWNER_ID, availability: Availability.Public });

    const ownership = (txExecuteRaw.mock.calls as unknown as [Prisma.Sql][])
      .map(([sql]) => sql)
      .find((sql) => sql.sql.includes('"ModelOwnership"'));
    expect(ownership, 'no ownership row written in the transaction').toBeDefined();
    expect(
      await recordedOwnership(
        [
          [4242, OWNER_ID],
          [4243, OWNER_ID],
        ],
        [ownership!]
      )
    ).toEqual([{ modelId: 4242, userId: OWNER_ID, reason: 'create', actorId: OWNER_ID }]);
  });
});

describe('flag appeals settled by a moderator save', () => {
  it('settles the poi appeal when a moderator turns poi off', async () => {
    mockStored({ poi: true });

    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, poi: false });

    expect(mockSettleAppeals).toHaveBeenCalledWith({
      modelId: MODEL_ID,
      userId: MODERATOR_ID,
      liftedLabels: ['poi'],
    });
    expect(mockSettleAppeals.mock.invocationCallOrder[0]).toBeGreaterThan(
      mockDbWrite.model.update.mock.invocationCallOrder[0]
    );
  });

  it('names every label the save lifted', async () => {
    mockStored({ poi: true, minor: true });

    await upsert({
      id: MODEL_ID,
      userId: MODERATOR_ID,
      isModerator: true,
      poi: false,
      minor: false,
    });

    expect(mockSettleAppeals).toHaveBeenCalledWith(
      expect.objectContaining({ liftedLabels: ['minor', 'poi'] })
    );
  });

  it('settles nothing when no flag went from set to unset', async () => {
    mockStored({ poi: true });
    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, poi: true });
    mockStored({ poi: false });
    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, poi: false });

    expect(mockSettleAppeals).not.toHaveBeenCalled();
  });

  it('settles nothing for a flag the moderator did not set, even if another path cleared it', async () => {
    mockStored({ poi: true });

    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true });

    expect(mockSettleAppeals).not.toHaveBeenCalled();
  });

  it('never settles for the owner, whose locks keep the flag in force', async () => {
    mockStored({ poi: true, lockedProperties: ['poi'] });

    await upsert({ id: MODEL_ID, userId: OWNER_ID, poi: false });

    expect(mockSettleAppeals).not.toHaveBeenCalled();
  });
});

describe('real-person hash state on a save', () => {
  const wroteKey = (key: string) =>
    mockDbWrite.$executeRaw.mock.calls.some(([strings, ...values]) =>
      Prisma.sql(strings as TemplateStringsArray, ...(values as never[])).values.includes(key)
    );

  // Otherwise the nightly sweep puts back a flag the moderator just lifted in the edit form.
  it('a moderator lifting poi stamps the model cleared', async () => {
    mockStored({ poi: true });
    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, poi: false });
    expect(wroteKey('poiHashCleared')).toBe(true);
  });

  it('a moderator setting poi takes the model off the match queue', async () => {
    mockStored({ poi: false });
    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, poi: true });
    expect(wroteKey('poiHashMatch')).toBe(true);
    expect(wroteKey('poiHashCleared')).toBe(false);
  });

  it('an owner turning a self-declared poi off does not clear the model for the match', async () => {
    mockStored({ poi: true, lockedProperties: [] });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, poi: false });
    expect(wroteKey('poiHashCleared')).toBe(false);
  });

  it('an owner ticking poi does not take the model off the match queue', async () => {
    mockStored({ poi: false, lockedProperties: [] });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, poi: true });
    expect(wroteKey('poiHashMatch')).toBe(false);
  });

  it('a save that leaves poi alone touches neither', async () => {
    mockStored({ poi: true });
    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true });
    expect(wroteKey('poiHashCleared')).toBe(false);
    expect(wroteKey('poiHashMatch')).toBe(false);
  });
});

describe('merge permissions on save', () => {
  it('stores "different permissions" off when the owner saves with merges off', async () => {
    mockStored({ allowDerivatives: true, allowDifferentLicense: true } as Partial<
      typeof storedModel
    >);

    await upsert({
      id: MODEL_ID,
      userId: OWNER_ID,
      allowDerivatives: false,
      allowDifferentLicense: true,
    });

    expect(updateData()).toMatchObject({ allowDerivatives: false, allowDifferentLicense: false });
  });

  it('does the same on create', async () => {
    await upsert({ userId: OWNER_ID, allowDerivatives: false, allowDifferentLicense: true });

    expect(createData()).toMatchObject({ allowDerivatives: false, allowDifferentLicense: false });
  });

  it('control: keeps it on while merges are allowed', async () => {
    mockStored({ allowDerivatives: false, allowDifferentLicense: false } as Partial<
      typeof storedModel
    >);

    await upsert({
      id: MODEL_ID,
      userId: OWNER_ID,
      allowDerivatives: true,
      allowDifferentLicense: true,
    });

    expect(updateData()).toMatchObject({ allowDerivatives: true, allowDifferentLicense: true });
  });
});

describe('permission snapshots', () => {
  it('records a permission change in the save transaction', async () => {
    mockStored();
    mockDbWrite.modelPermissionSnapshot.findFirst.mockResolvedValue(null);

    await upsert({ id: MODEL_ID, userId: OWNER_ID, allowDerivatives: false });

    expect(mockDbWrite.modelPermissionSnapshot.createMany).toHaveBeenCalledTimes(1);
    const { data } = mockDbWrite.modelPermissionSnapshot.createMany.mock.calls[0][0] as {
      data: Record<string, unknown>[];
    };
    expect(data).toEqual([
      expect.objectContaining({ modelId: MODEL_ID, source: 'baseline', allowDerivatives: true }),
      expect.objectContaining({
        modelId: MODEL_ID,
        source: 'live',
        allowDerivatives: false,
        actorUserId: OWNER_ID,
        actorRole: 'owner',
      }),
    ]);
  });

  it('control: a save that leaves permissions alone writes and reads nothing', async () => {
    mockStored();

    await upsert({ id: MODEL_ID, userId: OWNER_ID, allowDerivatives: true, name: 'Renamed' });

    expect(mockDbWrite.modelPermissionSnapshot.findFirst).not.toHaveBeenCalled();
    expect(mockDbWrite.modelPermissionSnapshot.createMany).not.toHaveBeenCalled();
  });
});

describe('moderation log for flag edits', () => {
  const logged = () => vi.mocked(trackModActivity).mock.calls.map(([, input]) => input.activity);

  it.each([
    ['poi', false, true, 'setPoi'],
    ['poi', true, false, 'unsetPoi'],
    ['minor', false, true, 'setMinor'],
    ['minor', true, false, 'unsetMinor'],
    ['sfwOnly', false, true, 'setSfwOnly'],
    ['sfwOnly', true, false, 'unsetSfwOnly'],
  ] as const)('logs %s %s -> %s as %s', async (field, before, after, activity) => {
    mockStored({ [field]: before });

    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, [field]: after });

    expect(trackModActivity).toHaveBeenCalledTimes(1);
    expect(trackModActivity).toHaveBeenCalledWith(
      MODERATOR_ID,
      { entityType: 'model', entityId: MODEL_ID, activity },
      expect.anything()
    );
  });

  it('writes the row inside the save transaction', async () => {
    mockStored({ poi: false });
    // The shared mock hands dbWrite itself to the callback, so a write on dbWrite after commit
    // would pass for one on the transaction. A distinct client tells them apart.
    const tx = new Proxy(mockDbWrite, {});
    mockDbWrite.$transaction.mockImplementationOnce(async (fn: (client: unknown) => unknown) =>
      fn(tx)
    );

    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, poi: true });

    expect(vi.mocked(trackModActivity).mock.calls[0][2]).toBe(tx);
  });

  it('fails the save when the row cannot be written', async () => {
    mockStored({ poi: false });
    vi.mocked(trackModActivity).mockRejectedValueOnce(new Error('insert failed'));

    await expect(
      upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, poi: true })
    ).rejects.toThrow('insert failed');
  });

  it('logs each property locked or unlocked, compared as a set', async () => {
    mockStored({ lockedProperties: ['category', 'minor'] });

    await upsert({
      id: MODEL_ID,
      userId: MODERATOR_ID,
      isModerator: true,
      lockedProperties: ['poi', 'category', 'nsfw'],
    });

    expect(logged().sort()).toEqual([
      'lockProperty:nsfw',
      'lockProperty:poi',
      'unlockProperty:minor',
    ]);
  });

  it('logs a moderator editing their own model', async () => {
    mockStored({ userId: MODERATOR_ID, poi: false });

    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, poi: true });

    expect(logged()).toEqual(['setPoi']);
  });

  it('compares against the row the transaction replaced, not the earlier read', async () => {
    // The earlier read still shows poi; by the time the transaction reads, something else lifted it.
    mockDbWrite.model.findUnique
      .mockResolvedValueOnce({ ...storedModel, poi: true })
      .mockResolvedValueOnce({ ...storedModel, poi: false });

    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, poi: false });

    expect(trackModActivity).not.toHaveBeenCalled();
  });

  it('logs nothing for a moderator save that changes no flag', async () => {
    mockStored({ poi: true, lockedProperties: ['nsfw', 'poi'] });

    // minor and sfwOnly default to false in the schema, so a form save always sends them.
    await upsert({
      id: MODEL_ID,
      userId: MODERATOR_ID,
      isModerator: true,
      poi: true,
      minor: false,
      sfwOnly: false,
      lockedProperties: ['poi', 'nsfw'],
    });

    expect(trackModActivity).not.toHaveBeenCalled();
  });

  it('logs nothing for an owner changing an unlocked flag', async () => {
    mockStored({ poi: false });

    await upsert({ id: MODEL_ID, userId: OWNER_ID, poi: true });

    expect(updateData()).toMatchObject({ poi: true });
    expect(trackModActivity).not.toHaveBeenCalled();
  });

  it('logs nothing for a moderator create', async () => {
    await upsert({ userId: MODERATOR_ID, isModerator: true, poi: true, minor: true });

    expect(trackModActivity).not.toHaveBeenCalled();
  });
});

describe('moderation log for text edits', () => {
  const logged = () =>
    vi.mocked(trackModActivity).mock.calls.map(([userId, input]) => [userId, input.activity]);

  it('logs a moderator renaming someone else’s model, inside the save transaction', async () => {
    const tx = new Proxy(mockDbWrite, {});
    mockDbWrite.$transaction.mockImplementationOnce(async (fn: (client: unknown) => unknown) =>
      fn(tx)
    );

    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, name: 'Renamed' });

    expect(logged()).toEqual([[MODERATOR_ID, 'editName']]);
    expect(vi.mocked(trackModActivity).mock.calls[0][2]).toBe(tx);
  });

  it('logs each face and listing text field a moderator changed', async () => {
    mockStored({ sfwName: 'Face', sfwDescription: '<p>face</p>' });

    await upsert({
      id: MODEL_ID,
      userId: MODERATOR_ID,
      isModerator: true,
      description: '<p>A new description</p>',
      sfwName: 'New face',
      sfwDescription: '<p>new face</p>',
    });

    expect(logged().map(([, activity]) => activity)).toEqual([
      'editDescription',
      'editSfwName',
      'editSfwDescription',
    ]);
  });

  it('logs nothing for a moderator save that resends the stored text', async () => {
    const description =
      '<p>a&nbsp;b &amp; <a href="https://civitai.com/models/1" target="_blank" rel="nofollow">l</a></p>';
    mockStored({ description, sfwName: 'Face', sfwDescription: '<p>face</p>' });

    await upsert({
      id: MODEL_ID,
      userId: MODERATOR_ID,
      isModerator: true,
      name: ' Test Model ',
      description,
      sfwName: 'Face',
      sfwDescription: '<p>face</p>',
    });

    expect(mockDbWrite.model.update).toHaveBeenCalled();
    expect(trackModActivity).not.toHaveBeenCalled();
  });

  // Decided for #11866: every moderator edit is logged, their own models included. Only a version
  // create skips the owner. Don't add an owner check here without a new ruling.
  it('logs a moderator renaming their own model: edits are not owner-filtered', async () => {
    mockStored({ userId: MODERATOR_ID });

    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, name: 'Renamed' });

    expect(logged()).toEqual([[MODERATOR_ID, 'editName']]);
  });

  it('logs nothing for an owner renaming their model', async () => {
    await upsert({ id: MODEL_ID, userId: OWNER_ID, name: 'Renamed' });

    expect(updateData()).toMatchObject({ name: 'Renamed' });
    expect(trackModActivity).not.toHaveBeenCalled();
  });

  it('compares against the row the transaction locked, not the earlier read', async () => {
    mockStored({ name: 'Old name' });
    mockLocked({ name: 'Renamed' });

    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, name: 'Renamed' });

    expect(trackModActivity).not.toHaveBeenCalled();
  });

  it('audits a face name and description change as one change each', async () => {
    mockStored({ sfwName: 'Face', sfwDescription: '<p>face</p>' });
    const entityChanges = vi.fn().mockResolvedValue(undefined);

    await upsert({
      id: MODEL_ID,
      userId: MODERATOR_ID,
      isModerator: true,
      sfwName: 'New face',
      sfwDescription: '<p>new face</p>',
      tracker: { entityChanges },
    } as never);

    const fields = (entityChanges.mock.calls[0][0] as { field: string }[]).map((row) => row.field);
    expect(fields.filter((field) => field.startsWith('sfw')).sort()).toEqual([
      'sfwDescription',
      'sfwName',
    ]);
  });

  // Decided for #11866: an impersonated save logs the moderator, though the session user is not one.
  it('logs the impersonating moderator for a rename and a flag change', async () => {
    await upsert({
      id: MODEL_ID,
      userId: OWNER_ID,
      impersonatedBy: MODERATOR_ID,
      name: 'Renamed',
      sfwOnly: true,
    });

    expect(logged()).toEqual([
      [MODERATOR_ID, 'setSfwOnly'],
      [MODERATOR_ID, 'editName'],
    ]);
  });
});

describe('cover gate', () => {
  // The create form sends both covers as explicit nulls. Comparing them to a missing stored row
  // read as a cover change and refused every new model; keep null-vs-no-row equal.
  it('lets a create with null covers through', async () => {
    await upsert({ userId: OWNER_ID, coverImageId: null, sfwCoverImageId: null, sfwName: null });

    expect(mockDbWrite.model.create).toHaveBeenCalledTimes(1);
    expect(mockAssertCoverImagesValid).not.toHaveBeenCalled();
  });

  it.each(['coverImageId', 'sfwCoverImageId'] as const)(
    'refuses a create that picks %s',
    async (field) => {
      await expect(upsert({ userId: OWNER_ID, [field]: 9 })).rejects.toThrow(
        'Covers can be picked once the model has published images.'
      );
      expect(mockDbWrite.model.create).not.toHaveBeenCalled();
    }
  );

  it('validates a cover changed on update', async () => {
    mockStored({ coverImageId: null });

    await upsert({ id: MODEL_ID, userId: OWNER_ID, coverImageId: 9 });

    expect(mockAssertCoverImagesValid).toHaveBeenCalledWith(
      expect.objectContaining({ modelId: MODEL_ID, ownerId: OWNER_ID, coverImageId: 9 })
    );
  });

  // The form sends both covers; an unchanged featured one a reader skips for now must not refuse
  // the edit to the other.
  it('validates only the cover the save changes', async () => {
    mockStored({ coverImageId: null, sfwCoverImageId: 7 });

    await upsert({ id: MODEL_ID, userId: OWNER_ID, coverImageId: 9, sfwCoverImageId: 7 });

    expect(mockAssertCoverImagesValid).toHaveBeenCalledWith(
      expect.objectContaining({ coverImageId: 9, sfwCoverImageId: undefined })
    );
  });
});

describe('a change in maturity', () => {
  // `updateModelNsfwLevels` recomputes the level; it is seen here as its UPDATE.
  const recomputed = () =>
    mockDbWrite.$queryRaw.mock.calls.some(([query]) =>
      ((query as { strings?: string[] })?.strings ?? []).join('').includes('SET "nsfwLevel" = (')
    );

  it('recomputes the model level when the owner marks the model mature', async () => {
    mockStored({ nsfw: false });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, nsfw: true });
    expect(recomputed()).toBe(true);
  });

  it('does not recompute it when maturity, the face and the covers are unchanged', async () => {
    mockStored({ nsfw: false });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, nsfw: false });
    expect(recomputed()).toBe(false);
  });
});

describe('.com face re-check after a listing edit', () => {
  const withFace = { sfwName: 'Retro Style', sfwCoverImageId: 5 };

  it('queues it for an owner who renames a model that has a .com face', async () => {
    mockStored(withFace);
    await upsert({ id: MODEL_ID, userId: OWNER_ID, name: 'Renamed' });
    expect(mockQueueComFaceRecheck).toHaveBeenCalledTimes(1);
    expect(mockQueueComFaceRecheck).toHaveBeenCalledWith(MODEL_ID);
  });

  it('queues it for an owner who edits the description', async () => {
    mockStored(withFace);
    await upsert({ id: MODEL_ID, userId: OWNER_ID, description: 'New description' });
    expect(mockQueueComFaceRecheck).toHaveBeenCalledTimes(1);
    expect(mockQueueComFaceRecheck).toHaveBeenCalledWith(MODEL_ID);
  });

  it('does not queue it for a moderator’s edit', async () => {
    mockStored(withFace);
    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, name: 'Renamed' });
    expect(mockQueueComFaceRecheck).not.toHaveBeenCalled();
  });

  it('arms the restore check on a .red listing edit only, not on a .com edit', async () => {
    mockStored({ sfwName: 'Retro Style', sfwCoverImageId: null });
    mockPreviewComFaceIntent.mockResolvedValue({
      status: 'ok',
      output: { detected: false, reason: 'stub' },
    });
    mockPreviewTextScanNsfw.mockResolvedValue({ status: 'ok', level: 1, reason: 'stub' });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwName: 'Retro Style 2' });
    expect(mockQueueComFaceRestore).not.toHaveBeenCalled();

    await upsert({ id: MODEL_ID, userId: OWNER_ID, description: 'New description' });
    expect(mockQueueComFaceRestore).toHaveBeenCalledWith(MODEL_ID);
  });

  it('does not queue it for a model without a .com face', async () => {
    await upsert({ id: MODEL_ID, userId: OWNER_ID, name: 'Renamed' });
    expect(mockQueueComFaceRecheck).not.toHaveBeenCalled();
  });

  describe('with the stored title and description sent back unchanged', () => {
    // The save repeats the stored listing, so only the field under test can trigger the queue.
    const unchanged = { name: baseInput.name, description: baseInput.description };
    beforeEach(() => {
      mockPreviewComFaceIntent.mockResolvedValue({
        status: 'ok',
        output: { detected: false, reason: 'stub' },
      });
      mockPreviewTextScanNsfw.mockResolvedValue({ status: 'ok', level: 1, reason: 'stub' });
    });

    it('does not queue it when nothing in the listing changed', async () => {
      mockStored({ ...withFace, ...unchanged });
      await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwName: withFace.sfwName });
      expect(mockQueueComFaceRecheck).not.toHaveBeenCalled();
    });

    it('queues it when the owner retitles the .com face', async () => {
      mockStored({ ...withFace, ...unchanged });
      await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwName: 'Retro Style Two' });
      expect(mockQueueComFaceRecheck).toHaveBeenCalledWith(MODEL_ID);
    });

    it('queues it when the owner picks another .com cover', async () => {
      mockStored({ ...withFace, ...unchanged });
      await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwCoverImageId: 6 });
      expect(mockQueueComFaceRecheck).toHaveBeenCalledWith(MODEL_ID);
    });

    it('does not queue it when the owner clears the .com face', async () => {
      mockStored({ ...withFace, ...unchanged });
      await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwName: '' });
      expect(mockQueueComFaceRecheck).not.toHaveBeenCalled();
    });
  });

  it('checks the stored title, description and the owner’s trigger words when an owner sets a face', async () => {
    mockStored({ name: 'Stored Title', description: '<p>Stored description</p>' });
    mockDbRead.modelVersion.findMany.mockResolvedValue([
      { trainedWords: ['stored-trigger'] },
    ] as never);
    mockPreviewComFaceIntent.mockResolvedValue({
      status: 'ok',
      output: { detected: false, reason: 'stub' },
    });
    mockPreviewTextScanNsfw.mockResolvedValue({ status: 'ok', level: 1, reason: 'stub' });

    // Neither listing field is in the save, so both come from the stored row.
    await upsert({
      id: MODEL_ID,
      userId: OWNER_ID,
      sfwName: 'Retro Style',
      name: undefined,
      description: undefined,
    });

    expect(mockDbRead.modelVersion.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { modelId: MODEL_ID, model: { userId: OWNER_ID } } })
    );
    expect(mockPreviewComFaceIntent).toHaveBeenCalledTimes(1);
    const text = (mockPreviewComFaceIntent.mock.calls[0][0] as { fields: TextScanField[] }).fields
      .map((field) => field.text)
      .join(' ');
    expect(text).toContain('Stored Title');
    expect(text).toContain('Stored description');
    expect(text).toContain('stored-trigger');
  });

  it('refuses an owner’s save whose .com cover was cleared after the save read it', async () => {
    mockStored(withFace);
    mockLocked({ sfwCoverImageId: null });
    await expect(upsert({ id: MODEL_ID, userId: OWNER_ID, sfwCoverImageId: 5 })).rejects.toThrow(
      'civitai.com card changed while you were editing'
    );
    expect(mockDbWrite.model.update).not.toHaveBeenCalled();
  });

  it('refuses an owner’s save whose .red cover changed after the save read it', async () => {
    // The version showcase writes this cover too.
    mockStored({ coverImageId: 4 });
    mockLocked({ coverImageId: 9 });
    await expect(upsert({ id: MODEL_ID, userId: OWNER_ID, coverImageId: 7 })).rejects.toThrow(
      'cover changed while you were editing'
    );
    expect(mockDbWrite.model.update).not.toHaveBeenCalled();
  });

  it('drops the removal marker when a save sets a .com cover again', async () => {
    mockStored({
      sfwName: 'Retro Style',
      sfwCoverImageId: null,
      meta: {
        comFaceRemoved: { at: '2026-11-05T00:00:00.000Z', sfwCoverImageId: 5, reason: 'detected' },
      },
    });
    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, sfwCoverImageId: 6 });
    expect(updateData().meta).not.toHaveProperty('comFaceRemoved');
  });

  it('drops the removal marker when the owner turns the face off', async () => {
    mockStored({
      sfwName: 'Retro Style',
      sfwCoverImageId: null,
      meta: {
        comFaceRemoved: { at: '2026-11-05T00:00:00.000Z', sfwCoverImageId: 5, reason: 'detected' },
      },
    });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwName: null });
    expect(updateData().meta).not.toHaveProperty('comFaceRemoved');
  });
});

describe('name length cap', () => {
  const name = (n: number) => 'n'.repeat(n);

  it('refuses a new model named over 150 characters', async () => {
    await expect(upsert({ userId: OWNER_ID, name: name(151) })).rejects.toThrow(
      'Model name must be 150 characters or fewer.'
    );
    expect(mockDbWrite.model.create).not.toHaveBeenCalled();
  });

  it('creates a model named exactly 150 characters', async () => {
    await upsert({ userId: OWNER_ID, name: name(150) });
    expect(createData().name).toBe(name(150));
  });

  it('saves an existing over-limit model whose name is re-sent unchanged', async () => {
    mockStored({ name: name(200) });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, name: name(200) });
    expect(mockDbWrite.model.update).toHaveBeenCalled();
  });

  it('saves an existing over-limit name stored with whitespace the schema trims off', async () => {
    mockStored({ name: `${name(200)} ` });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, name: name(200) });
    expect(mockDbWrite.model.update).toHaveBeenCalled();
  });

  it('refuses renaming a model to over 150 characters', async () => {
    await expect(upsert({ id: MODEL_ID, userId: OWNER_ID, name: name(151) })).rejects.toThrow(
      'Model name must be 150 characters or fewer.'
    );
    expect(mockDbWrite.model.update).not.toHaveBeenCalled();
  });

  it('refuses an edit that shortens an over-limit name but leaves it over 150', async () => {
    mockStored({ name: name(200) });
    await expect(upsert({ id: MODEL_ID, userId: OWNER_ID, name: name(170) })).rejects.toThrow(
      'Model name must be 150 characters or fewer.'
    );
  });

  it('accepts renaming an over-limit model down to 150 characters', async () => {
    mockStored({ name: name(200) });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, name: name(150) });
    expect(updateData().name).toBe(name(150));
  });
});

describe('a held scan verdict', () => {
  it.each(['minor', 'poi'] as const)(
    'is applied when the owner’s save unticks %s',
    async (flag) => {
      mockStored({ [flag]: true });
      await upsert({ id: MODEL_ID, userId: OWNER_ID, [flag]: false });
      expect(mockApplyHeldVerdict).toHaveBeenCalledTimes(1);
      expect(mockApplyHeldVerdict).toHaveBeenCalledWith(MODEL_ID, { ownerCleared: true });
    }
  );

  it('is retried by a later save while it is still held on an unrestricted model', async () => {
    mockStored({
      meta: { restrictedNsfwVerdict: { source: 'text-scan', at: 'x', restriction: 'poi' } },
    });
    await upsert({ id: MODEL_ID, userId: OWNER_ID });
    expect(mockApplyHeldVerdict).toHaveBeenCalledTimes(1);
    expect(mockApplyHeldVerdict).toHaveBeenCalledWith(MODEL_ID, { ownerCleared: false });
  });

  it('is not retried once applied', async () => {
    mockStored({
      meta: {
        restrictedNsfwVerdict: { source: 'text-scan', at: 'x', restriction: 'poi', applied: {} },
      },
    });
    await upsert({ id: MODEL_ID, userId: OWNER_ID });
    expect(mockApplyHeldVerdict).not.toHaveBeenCalled();
  });

  it.each(['minor', 'poi'] as const)(
    'is left held while the save keeps %s (control)',
    async (flag) => {
      mockStored({ [flag]: true });
      await upsert({ id: MODEL_ID, userId: OWNER_ID, [flag]: true });
      expect(mockApplyHeldVerdict).not.toHaveBeenCalled();
    }
  );

  it('is revived by a later save while a kept verdict waits on an unrestricted model', async () => {
    mockStored({
      meta: {
        restrictedNsfwVerdictDormant: { source: 'text-scan', at: 'x', restriction: 'minor' },
      },
    });
    await upsert({ id: MODEL_ID, userId: OWNER_ID });
    expect(mockApplyHeldVerdict).toHaveBeenCalledTimes(1);
  });

  it('does not fail the save when applying it fails', async () => {
    mockStored({ poi: true });
    mockApplyHeldVerdict.mockRejectedValueOnce(new Error('boom'));
    await expect(upsert({ id: MODEL_ID, userId: OWNER_ID, poi: false })).resolves.toBeTruthy();
  });
});

describe('a held scan verdict on a model leaving Private', () => {
  it('is applied in the save when a moderator makes a Private model public', async () => {
    mockStored({ availability: Availability.Private, sfwOnly: true });
    mockLeavingPrivate.mockResolvedValueOnce(true);
    // Each transaction gets a client of its own, so the apply is seen to share the save's.
    const clients: unknown[] = [];
    const previous = mockDbWrite.$transaction.getMockImplementation();
    mockDbWrite.$transaction.mockImplementation((async (arg: unknown, ...rest: unknown[]) => {
      if (typeof arg !== 'function') return previous?.(arg as never, ...(rest as []));
      const tx = Object.create(mockDbWrite);
      clients.push(tx);
      return arg(tx);
    }) as never);
    await upsert({
      id: MODEL_ID,
      userId: MODERATOR_ID,
      isModerator: true,
      availability: Availability.Public,
    });
    expect(mockLeavingPrivate).toHaveBeenCalledTimes(1);
    const [db, id] = mockLeavingPrivate.mock.calls[0];
    expect(id).toBe(MODEL_ID);
    expect(clients).toContain(db);
    expect(mockDbWrite.model.update.mock.invocationCallOrder[0]).toBeLessThan(
      mockLeavingPrivate.mock.invocationCallOrder[0]
    );
    expect(mockFinishApply).toHaveBeenCalledWith(MODEL_ID);
  });

  it('is not applied while the model stays Private (control)', async () => {
    mockStored({ availability: Availability.Private, sfwOnly: true });
    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, name: 'Renamed' });
    expect(mockLeavingPrivate).not.toHaveBeenCalled();
  });
});

describe('ownerDeclaredFlags is server-owned', () => {
  const STORED = { ownerDeclaredFlags: { at: '2026-11-01T00:00:00.000Z', flags: ['minor'] } };

  it('cannot be added by an owner save', async () => {
    mockStored({ meta: null });
    await upsert({
      id: MODEL_ID,
      userId: OWNER_ID,
      meta: { ownerDeclaredFlags: { at: 'x', flags: ['minor'] }, hideBuzz: true } as never,
    });
    expect(updateData().meta).toEqual({ hideBuzz: true });
  });

  it('cannot be cleared or changed by an owner or a moderator save', async () => {
    for (const isModerator of [false, true]) {
      vi.clearAllMocks();
      mockStored({ meta: STORED });
      await upsert({
        id: MODEL_ID,
        userId: isModerator ? MODERATOR_ID : OWNER_ID,
        isModerator,
        meta: { ownerDeclaredFlags: { at: 'x', flags: [] }, hideBuzz: true } as never,
      });
      expect(updateData().meta).toEqual({ ...STORED, hideBuzz: true });
    }
  });
});

describe('who lifted a held lead, on a save', () => {
  const lifted = {
    restrictedNsfwVerdict: {
      source: 'text-scan',
      at: 'x',
      restriction: 'minor',
      liftedBy: 'moderator',
    },
  };

  it.each(['minor', 'poi'] as const)(
    'a save that keeps %s forgets the earlier lift',
    async (flag) => {
      mockStored({ [flag]: true, sfwOnly: true, meta: lifted });
      await upsert({ id: MODEL_ID, userId: OWNER_ID, [flag]: true });
      expect(mockDropLiftedBy.mock.calls.map((c) => c.slice(1))).toEqual([
        [MODEL_ID, { flagged: true }],
      ]);
    }
  );

  it('leaves the lead alone when no lift is recorded (control)', async () => {
    mockStored({ minor: true, sfwOnly: true });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, minor: true });
    expect(mockDropLiftedBy).not.toHaveBeenCalled();
  });

  it.each(['minor', 'poi'] as const)(
    'a moderator untick of %s is a moderator lift: the lead waits, never applied by the save',
    async (flag) => {
      mockStored({ [flag]: true, sfwOnly: true });
      await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, [flag]: false });
      expect(mockHoldLead.mock.calls.map((c) => c.slice(1))).toEqual([[MODEL_ID, 'moderator']]);
      expect(mockApplyHeldVerdict).toHaveBeenCalledWith(MODEL_ID, { ownerCleared: false });
    }
  );

  it('a moderator lifting the SFW-only lock is a moderator lift: the lead waits', async () => {
    mockStored({ sfwOnly: true, lockedProperties: ['nsfw', 'sfwOnly'] });
    await upsert({
      id: MODEL_ID,
      userId: MODERATOR_ID,
      isModerator: true,
      sfwOnly: false,
      lockedProperties: [],
    });
    expect(mockHoldLeadAfterSfwOnlyLift.mock.calls.map((c) => c.slice(1))).toEqual([[MODEL_ID]]);
  });

  it("an owner's save never records a moderator's lift", async () => {
    mockStored({ sfwOnly: true, lockedProperties: ['nsfw', 'sfwOnly'] });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, lockedProperties: [] });
    expect(mockHoldLeadAfterSfwOnlyLift).not.toHaveBeenCalled();
  });

  it('a moderator save that keeps the SFW-only lock records no lift (control)', async () => {
    mockStored({ sfwOnly: true, lockedProperties: ['nsfw', 'sfwOnly'] });
    await upsert({
      id: MODEL_ID,
      userId: MODERATOR_ID,
      isModerator: true,
      lockedProperties: ['nsfw', 'sfwOnly'],
    });
    expect(mockHoldLeadAfterSfwOnlyLift).not.toHaveBeenCalled();
  });

  it("the owner's untick is the owner's (control)", async () => {
    mockStored({ minor: true, sfwOnly: true });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, minor: false });
    expect(mockHoldLead).not.toHaveBeenCalled();
    expect(mockApplyHeldVerdict).toHaveBeenCalledWith(MODEL_ID, { ownerCleared: true });
  });
});

describe("a moderator's untick of a text-scan POI flag", () => {
  const scanFlagged = (prevLocks: string[]) => ({
    poi: true,
    sfwOnly: true,
    lockedProperties: ['poi', 'nsfw', 'sfwOnly'],
    meta: {
      textScanFlags: {
        poi: { workflowId: 'wf', textHash: 'h', prev: { lockedProperties: prevLocks } },
      },
    },
  });
  // What the model form sends: the loaded locks, less the poi lock if the moderator removed it.
  const formLift = (extra: Partial<ModelUpsertInput> = {}) =>
    upsert({
      id: MODEL_ID,
      userId: MODERATOR_ID,
      isModerator: true,
      poi: false,
      sfwOnly: false,
      lockedProperties: ['nsfw', 'sfwOnly'],
      ...extra,
    });

  it('drops the nsfw and SFW-only locks the flag added, as the grant does', async () => {
    mockStored(scanFlagged([]));
    await formLift();
    expect(updateData().lockedProperties).toEqual([]);
  });

  it('keeps a lock the model had before the flag', async () => {
    mockStored(scanFlagged(['nsfw']));
    await formLift();
    expect(updateData().lockedProperties).toEqual(['nsfw']);
  });

  it('keeps them while the model is still minor', async () => {
    mockStored({ ...scanFlagged([]), minor: true });
    await formLift();
    expect(updateData().lockedProperties).toEqual(['nsfw', 'sfwOnly']);
  });

  it('keeps the SFW-only lock when the save leaves SFW-only on', async () => {
    mockStored(scanFlagged([]));
    await formLift({ sfwOnly: true });
    expect(updateData().lockedProperties).toEqual(['sfwOnly']);
  });

  it('keeps the nsfw lock when the save rates the model nsfw', async () => {
    mockStored(scanFlagged([]));
    await formLift({ nsfw: true });
    expect(updateData().lockedProperties).toEqual(['nsfw']);
  });

  it('strips nothing from a flag that recorded no prior locks', async () => {
    mockStored({ ...scanFlagged([]), meta: { textScanFlags: { poi: { textHash: 'h' } } } });
    await formLift();
    expect(updateData().lockedProperties).toEqual(['nsfw', 'sfwOnly']);
  });

  // An appeal grant, or a moderator's lift, stamps `appealGranted`; a POI set by hand after it is
  // not the scan's, and the old snapshot does not describe its locks.
  it('strips nothing once the scan flag was ruled on and POI was set again by hand', async () => {
    const flagged = scanFlagged([]);
    const appealGranted = { at: '2026-11-01T00:00:00Z', by: MODERATOR_ID, via: 'moderator' };
    const poi = { ...flagged.meta.textScanFlags.poi, appealGranted };
    mockStored({ ...flagged, meta: { textScanFlags: { poi } } });
    await formLift();
    expect(updateData().lockedProperties).toEqual(['nsfw', 'sfwOnly']);
  });

  it('keeps them on a save that leaves POI set (control)', async () => {
    mockStored(scanFlagged([]));
    await formLift({ poi: true, sfwOnly: true });
    expect(updateData().lockedProperties).toEqual(['nsfw', 'sfwOnly']);
  });
});

// RESTRICT sites of the minor content rule in its ceiling form: the gallery level a flagged model
// is written and served at. Expected values are the levels as they stood before the gates shared
// the rule (PG and PG-13, flag 3).
describe('flagged model gallery level', () => {
  const SFW = 3;
  const FLAGS = [
    ['minor', { minor: true }, SFW],
    ['SFW-only', { sfwOnly: true }, SFW],
    ['minor and SFW-only', { minor: true, sfwOnly: true }, SFW],
  ] as const;

  it.each(FLAGS)('a new %s model is written at safe for work', async (_, flags, level) => {
    await upsert({ userId: MODERATOR_ID, isModerator: true, ...flags });
    expect((createData().gallerySettings as { level: number }).level).toBe(level);
  });

  it.each(FLAGS)('a save flagging the model %s writes safe for work', async (_, flags, level) => {
    mockStored();
    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, ...flags });
    expect((updateData().gallerySettings as { level: number }).level).toBe(level);
  });

  it.each([
    [{ minor: true, sfwOnly: false }, undefined, SFW],
    [{ minor: true, sfwOnly: false }, 0, SFW],
    [{ minor: true, sfwOnly: false }, 1, 1],
    [{ minor: true, sfwOnly: false }, 31, SFW],
    [{ minor: true, sfwOnly: false }, 28, SFW],
    [{ minor: false, sfwOnly: true }, 2, 2],
    [{ minor: false, sfwOnly: true }, 28, SFW],
  ])('a %o model with stored level %s serves %i', (model, stored, served) => {
    expect(heldGalleryLevel(stored, model)).toBe(served);
  });

  it('copying gallery settings to every model keeps each flagged model at safe for work', async () => {
    const pg = new PGlite();
    await pg.exec(`CREATE TABLE "Model" (id int PRIMARY KEY, "userId" int, minor boolean NOT NULL,
      "sfwOnly" boolean NOT NULL, "gallerySettings" jsonb)`);
    const rows = [
      [1, false, false],
      [2, true, false],
      [3, false, true],
      [4, true, true],
    ] as const;
    for (const [id, minor, sfwOnly] of rows)
      await pg.query(
        `INSERT INTO "Model" VALUES ($1, ${OWNER_ID}, $2, $3, '{"level": 31}'::jsonb)`,
        [id, minor, sfwOnly]
      );
    const raw = pgliteRaw(pg);
    mockDbWrite.user.findUnique.mockResolvedValue({ settings: {} } as never);
    mockDbWrite.model.findMany.mockResolvedValue([] as never);
    mockDbWrite.$executeRaw.mockImplementation(raw.executeRaw as never);

    try {
      await copyGallerySettingsToAllModelsByUser({
        settings: { level: 28, users: [], tags: [] },
        userId: OWNER_ID,
      });

      const { rows: levels } = await pg.query<{ id: number; level: number }>(
        `SELECT id, ("gallerySettings"->>'level')::int AS level FROM "Model" ORDER BY id`
      );
      expect(levels).toEqual([
        { id: 1, level: 28 },
        { id: 2, level: SFW },
        { id: 3, level: SFW },
        { id: 4, level: SFW },
      ]);
    } finally {
      mockDbWrite.$executeRaw.mockReset();
      mockDbWrite.user.findUnique.mockReset();
      mockDbWrite.model.findMany.mockReset();
      await pg.close();
    }
  });
});

describe('the .com face stamp at save', () => {
  const storedFace = {
    name: baseInput.name,
    description: baseInput.description,
    sfwName: 'Retro Style',
    sfwCoverImageId: 5,
  };
  const passes = () => {
    mockPreviewComFaceIntent.mockResolvedValue({
      status: 'ok',
      output: { detected: false, reason: 'stub' },
    });
    mockPreviewTextScanNsfw.mockResolvedValue({
      status: 'ok',
      level: 1,
      reason: 'stub',
      promptId: 31,
    });
  };
  const savedStamp = () =>
    (updateData().meta as Record<string, unknown> | undefined)?.sfwFaceCheckedAt;
  beforeEach(() => {
    // The intent check records its verdict on the row before the save writes.
    mockDbWrite.$executeRaw.mockResolvedValue(1 as never);
    mockDbRead.modelVersion.findMany.mockResolvedValue([] as never);
  });

  it('stamps the face it checked when an owner saves one that passes', async () => {
    passes();
    mockStored(storedFace);
    await upsert({
      id: MODEL_ID,
      userId: OWNER_ID,
      sfwName: 'Retro Style Two',
      sfwDescription: '<p>A retro poster style.</p>',
    });
    expect(savedStamp()).toEqual({
      at: expect.any(String),
      promptId: 31,
      hash: sfwFaceStampHash({
        sfwName: 'Retro Style Two',
        sfwDescription: '<p>A retro poster style.</p>',
        sfwCoverImageId: 5,
        versionFields: [],
      }),
    });
  });

  it("covers the model's version names and trigger words, which it checks too", async () => {
    passes();
    mockStored(storedFace);
    mockDbRead.modelVersion.findMany.mockResolvedValue([
      { name: 'v1', trainedWords: ['retro'] },
    ] as never);
    await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwName: 'Retro Style Two' });
    const checked = mockPreviewTextScanNsfw.mock.calls.flatMap((call) =>
      (call[0] as { fields: TextScanField[] }).fields.map((field) => field.text)
    );
    expect(checked).toContain('v1');
    expect(savedStamp()).toMatchObject({
      hash: sfwFaceStampHash({
        sfwName: 'Retro Style Two',
        sfwDescription: null,
        sfwCoverImageId: 5,
        versionFields: [
          { heading: 'Version name', text: 'v1' },
          { heading: 'Trained words', text: 'retro' },
        ],
      }),
    });
  });

  it('saves a face whose version text the check flags, but stamps nothing', async () => {
    passes();
    mockStored(storedFace);
    mockDbRead.modelVersion.findMany.mockResolvedValue([
      { name: 'v1 explicit', trainedWords: [] },
    ] as never);
    mockPreviewTextScanNsfw.mockImplementation(async ({ fields }: { fields: TextScanField[] }) =>
      fields.some((field) => field.text?.includes('explicit'))
        ? { status: 'ok', level: 16, reason: 'stub' }
        : { status: 'ok', level: 1, reason: 'stub', promptId: 31 }
    );
    await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwName: 'Retro Style Two' });
    expect(mockDbWrite.model.update).toHaveBeenCalledTimes(1);
    expect(savedStamp()).toBeUndefined();
  });

  it('stamps the cover the save picks, with the stored title', async () => {
    passes();
    mockStored(storedFace);
    await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwCoverImageId: 6 });
    expect(savedStamp()).toMatchObject({
      hash: sfwFaceStampHash({
        sfwName: 'Retro Style',
        sfwDescription: null,
        sfwCoverImageId: 6,
        versionFields: [],
      }),
    });
  });

  it('saves nothing when the check refuses the face', async () => {
    passes();
    mockPreviewTextScanNsfw.mockResolvedValue({ status: 'ok', level: 16, reason: 'stub' });
    mockStored(storedFace);
    await expect(
      upsert({ id: MODEL_ID, userId: OWNER_ID, sfwName: 'Nude Pack' })
    ).rejects.toThrow();
    expect(mockDbWrite.model.update).not.toHaveBeenCalled();
  });

  it("writes no stamp on a moderator's save, which runs no check", async () => {
    mockStored(storedFace);
    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, sfwName: 'Retro Two' });
    expect(savedStamp()).toBeUndefined();
  });

  it('never lets the client author the stamp', async () => {
    mockStored(storedFace);
    await upsert({
      id: MODEL_ID,
      userId: OWNER_ID,
      name: baseInput.name,
      meta: {
        sfwFaceCheckedAt: { at: 'x', promptId: 1, hash: 'forged' },
        hideBuzz: true,
      } as ModelUpsertInput['meta'],
    });
    expect(savedStamp()).toBeUndefined();
  });
});

describe('a save that only removes from the .com face', () => {
  // A stored face the check would now refuse, on a mature model.
  const storedFace = {
    name: baseInput.name,
    description: baseInput.description,
    nsfw: true,
    sfwName: 'Stored title',
    sfwDescription: '<p>Stored description.</p>',
    sfwCoverImageId: 5,
  };
  const refuses = () => {
    mockPreviewComFaceIntent.mockResolvedValue({
      status: 'ok',
      output: { detected: true, reason: 'stub' },
    });
    mockPreviewTextScanNsfw.mockResolvedValue({ status: 'ok', level: 16, reason: 'stub' });
  };
  beforeEach(() => {
    mockDbWrite.$executeRaw.mockResolvedValue(1 as never);
    mockDbRead.modelVersion.findMany.mockResolvedValue([] as never);
    refuses();
    mockStored(storedFace);
  });

  it.each([
    ['empties the .com description', { sfwDescription: '' }, { sfwDescription: null }],
    ['drops the .com cover', { sfwCoverImageId: null }, { sfwCoverImageId: null }],
    ['clears the .com title', { sfwName: '' }, { sfwName: null, sfwDescription: null }],
  ])('is saved unchecked when it %s', async (_, change, stored) => {
    await upsert({ id: MODEL_ID, userId: OWNER_ID, ...change });
    expect(updateData()).toMatchObject(stored);
    expect(mockPreviewTextScanNsfw).not.toHaveBeenCalled();
    expect(mockPreviewComFaceIntent).not.toHaveBeenCalled();
  });

  it.each([
    ['new .com description text', { sfwDescription: '<p>Other words.</p>' }],
    ['a new .com title', { sfwName: 'Other title' }],
    ['a new .com cover', { sfwCoverImageId: 6 }],
    ['a new main cover', { coverImageId: 6 }],
  ])('is still checked, and refused, when it carries %s', async (_, change) => {
    await expect(upsert({ id: MODEL_ID, userId: OWNER_ID, ...change })).rejects.toThrow();
    // The refusal came from the check, not some other throw.
    expect(
      mockPreviewComFaceIntent.mock.calls.length + mockPreviewTextScanNsfw.mock.calls.length
    ).toBeGreaterThan(0);
    expect(mockDbWrite.model.update).not.toHaveBeenCalled();
  });
});

describe('a .com face going away', () => {
  /** The held-verdict flip: the scan's flip statement, guarded on the held verdict. */
  const heldFlip = () =>
    mockDbWrite.$executeRaw.mock.calls.find(
      ([strings, ...values]) =>
        Array.isArray(strings) &&
        (strings as readonly string[]).join('?').includes('SET nsfw = TRUE') &&
        values.some((v) =>
          String((v as { sql?: string })?.sql ?? '').includes('comFaceHeldVerdict')
        )
    );
  const complete = {
    name: baseInput.name,
    description: baseInput.description,
    sfwName: 'Retro Style',
    sfwDescription: '<p>A retro poster style.</p>',
    sfwCoverImageId: 5,
  };
  beforeEach(() => {
    mockDbWrite.$executeRaw.mockResolvedValue(1 as never);
    mockDbRead.modelVersion.findMany.mockResolvedValue([] as never);
    mockPreviewComFaceIntent.mockResolvedValue({
      status: 'ok',
      output: { detected: false, reason: 'stub' },
    });
    mockPreviewTextScanNsfw.mockResolvedValue({ status: 'ok', level: 1, reason: 'stub' });
  });

  it.each([
    ['turns the face off', { sfwName: '' }],
    ['clears the .com description', { sfwDescription: '<p></p>' }],
    ['clears the .com cover', { sfwCoverImageId: null }],
  ])('rescans the text when an owner %s', async (_, change) => {
    mockStored(complete);
    await upsert({ id: MODEL_ID, userId: OWNER_ID, ...change });
    expect(mockRescanTextAfterFaceLoss).toHaveBeenCalledTimes(1);
    expect(mockRescanTextAfterFaceLoss).toHaveBeenCalledWith(MODEL_ID);
  });

  it('rates the model in the save transaction when the scan held a verdict for that face', async () => {
    mockStored({ ...complete, meta: { comFaceHeldVerdict: { at: 'x', level: 16 } } });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwName: '' });
    const flip = heldFlip();
    expect(flip).toBeDefined();
    expect(flip).toContain(MODEL_ID);
  });

  /** The held verdict as the save transaction reads it before spending it. */
  const heldRow = () => {
    const original = mockDbWrite.$queryRaw.getMockImplementation();
    mockDbWrite.$queryRaw.mockImplementation((async (
      strings: TemplateStringsArray,
      ...values: unknown[]
    ) =>
      Array.isArray(strings) && strings.join('?').includes('SELECT m.name, m."userId", m.meta')
        ? [
            {
              name: 'Test Model',
              userId: OWNER_ID,
              meta: { comFaceHeldVerdict: { at: '2026-11-20T00:00:00.000Z', level: 16 } },
            },
          ]
        : original?.(strings, ...values)) as never);
  };
  it('tells the owner, after the save, when the held verdict rates the model', async () => {
    heldRow();
    let levelRefreshedWhenSent: boolean | undefined;
    mockNotifyHeld.mockImplementationOnce(async () => {
      levelRefreshedWhenSent = mockFinishApply.mock.calls.length > 0;
    });
    mockStored({ ...complete, meta: { comFaceHeldVerdict: { at: 'x', level: 16 } } });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwName: '' });
    expect(mockFinishApply).toHaveBeenCalledWith(MODEL_ID);
    expect(mockNotifyHeld).toHaveBeenCalledWith([
      expect.objectContaining({
        entityType: 'Model',
        entityId: MODEL_ID,
        userId: OWNER_ID,
        level: 16,
        workflowId: 'com-face-held-2026-11-20T00:00:00.000Z',
      }),
    ]);
    expect(mockNotifyHeld).toHaveBeenCalledTimes(1);
    // After the level refresh: a slow notice must not keep the old level listed.
    expect(levelRefreshedWhenSent).toBe(true);
  });

  it('still tells the owner when a post-save step throws', async () => {
    heldRow();
    mockFinishApply.mockRejectedValueOnce(new Error('level refresh failed'));
    mockStored({ ...complete, meta: { comFaceHeldVerdict: { at: 'x', level: 16 } } });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwName: '' }).catch(() => undefined);
    expect(mockFinishApply).toHaveBeenCalled();
    expect(mockNotifyHeld).toHaveBeenCalledTimes(1);
  });

  // The rescan is fire-and-forget: a submit that fails only logs. The save must not rely on it.
  it('rates it in the save when the same save also edits the listing text, even if the rescan never runs', async () => {
    heldRow();
    mockRescanTextAfterFaceLoss.mockImplementation(async () => undefined);
    mockStored({ ...complete, meta: { comFaceHeldVerdict: { at: 'x', level: 16 } } });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwName: '', name: 'A Different Name' });
    expect(heldFlip()).toBeDefined();
    expect(mockFinishApply).toHaveBeenCalledWith(MODEL_ID);
    expect(mockNotifyHeld).toHaveBeenCalledWith([expect.objectContaining({ entityId: MODEL_ID })]);
    expect(mockNotifyHeld).toHaveBeenCalledTimes(1);
  });

  it('does not try it when the face stays (control)', async () => {
    mockStored({ ...complete, meta: { comFaceHeldVerdict: { at: 'x', level: 16 } } });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwName: 'Retro Style Two' });
    const flip = heldFlip();
    expect(flip).toBeUndefined();
  });

  it('rescans when a moderator turns it off too', async () => {
    mockStored(complete);
    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, sfwName: '' });
    expect(mockRescanTextAfterFaceLoss).toHaveBeenCalledTimes(1);
    expect(mockRescanTextAfterFaceLoss).toHaveBeenCalledWith(MODEL_ID);
  });

  it.each([
    ['the face stays complete', complete, { sfwName: 'Retro Style Two' }],
    ['there was no complete face', { ...complete, sfwDescription: null }, { sfwName: '' }],
  ])('does not rescan when %s', async (_, stored, change) => {
    mockStored(stored);
    await upsert({ id: MODEL_ID, userId: OWNER_ID, ...change });
    expect(mockRescanTextAfterFaceLoss).not.toHaveBeenCalled();
  });
});

// docs/features/model-com-face.md: the held verdict, its hand-off and the face loss that applies it.
describe('a mature rating the text scan held back for a clean .com face', () => {
  const face = {
    sfwName: 'Retro Style',
    sfwDescription: '<p>A retro poster style.</p>',
    sfwCoverImageId: 5,
  };
  const held = { comFaceHeldVerdict: { at: '2026-11-20T00:00:00.000Z', level: 16 } };
  const untick = () => upsert({ id: MODEL_ID, userId: OWNER_ID, nsfw: false });
  // No moderator ruling unless a test adds one; the guard asks on both reads of the row.
  beforeEach(() => {
    mockDbWrite.modActivity.findFirst.mockReset();
  });

  // The held verdict is the scan's own mature reading: the owner may not lower it while it stands.
  it("refuses the owner's untick of mature while the held verdict stands", async () => {
    mockStored({ nsfw: true, ...face, meta: held });
    await expect(untick()).rejects.toThrow(/marked mature because of/);
    expect(mockDbWrite.model.update).not.toHaveBeenCalled();
  });

  it('refuses it when the held verdict has no readable time or level', async () => {
    mockStored({ nsfw: true, ...face, meta: { comFaceHeldVerdict: { at: 'x', level: 'R' } } });
    await expect(untick()).rejects.toThrow(/marked mature because of/);
  });

  it('refuses it when the held verdict is not even an object', async () => {
    mockStored({ nsfw: true, ...face, meta: { comFaceHeldVerdict: null } });
    await expect(untick()).rejects.toThrow(/marked mature because of/);
  });

  it('lets the owner untick when nothing is held (control)', async () => {
    mockStored({ nsfw: true, ...face, meta: {} });
    await untick();
    expect(updateData()).toMatchObject({ nsfw: false });
  });

  // The owner's way out is the same as for the scan's marker: a rescan that reads the edited text
  // as not mature drops the held verdict, and the untick then saves.
  it('lets the untick save once a clean rescan has dropped the held verdict', async () => {
    mockStored({ nsfw: true, ...face, meta: held });
    await expect(untick()).rejects.toThrow(/marked mature because of/);
    vi.mocked(mockDbWrite.model.update).mockClear();
    const { comFaceHeldVerdict: _spent, ...afterCleanRescan } = held;
    mockStored({ nsfw: true, ...face, meta: afterCleanRescan });
    await untick();
    expect(updateData()).toMatchObject({ nsfw: false });
  });

  it('lets the untick save once a moderator has ruled on the rating since the verdict was held', async () => {
    mockStored({ nsfw: true, ...face, meta: held });
    mockDbWrite.modActivity.findFirst.mockResolvedValue({ id: 1 } as never);
    await untick();
    expect(updateData()).toMatchObject({ nsfw: false });
  });

  // An owner marking their own model minor is never refused: the scan's reading goes to a moderator
  // as a lead, with the locks the flag brings, so a later save cannot quietly lower it.
  it('hands the held verdict to a moderator as a lead when the same save marks the model minor', async () => {
    mockStored({ nsfw: true, ...face, meta: held });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, nsfw: false, minor: true });
    const data = updateData();
    expect(data.lockedProperties).toEqual(expect.arrayContaining(['minor', 'nsfw', 'sfwOnly']));
    expect((data.meta as ModelMeta).restrictedNsfwVerdict).toEqual({
      source: 'text-scan',
      at: '2026-11-20T00:00:00.000Z',
      restriction: 'minor',
      level: 16,
    });
    expect((data.meta as ModelMeta).ownerFlagOverride).toMatchObject({
      flags: ['minor'],
      prevNsfw: true,
    });
  });

  it('hands it to a moderator when the same save marks the model a real person', async () => {
    mockStored({ nsfw: true, ...face, meta: held });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, nsfw: false, poi: true });
    expect((updateData().meta as ModelMeta).restrictedNsfwVerdict).toMatchObject({
      restriction: 'poi',
      level: 16,
    });
  });

  // A waiting lead is the moderator's to rule on, so a later hand-off never rewrites it.
  it('leaves a lead already waiting as it is when a later save marks the model a real person', async () => {
    const waiting = { source: 'text-scan', at: '2026-11-19T00:00:00.000Z', restriction: 'minor' };
    mockStored({ nsfw: true, ...face, meta: { ...held, restrictedNsfwVerdict: waiting } });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, nsfw: false, poi: true });
    expect((updateData().meta as ModelMeta).restrictedNsfwVerdict).toEqual(waiting);
  });

  it('leaves a moderator-locked rating to the lock (control)', async () => {
    mockStored({ nsfw: true, ...face, lockedProperties: ['nsfw'], meta: held });
    await untick();
    expect(updateData()).not.toHaveProperty('nsfw', false);
  });

  // A model the scan left unrated holds nothing to lower; removing its face is how the verdict
  // applies, in the same save.
  it('lets the owner remove the face from a model that is not mature', async () => {
    mockStored({ nsfw: false, ...face, meta: held });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwName: '' });
    expect(updateData()).toMatchObject({ sfwName: null });
  });

  it('lets the owner make an unrelated edit to a model that is not mature, keeping its face', async () => {
    mockStored({ nsfw: false, ...face, meta: held });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, name: 'Retro Style Two' });
    expect(updateData()).toMatchObject({ name: 'Retro Style Two' });
  });

  it('lets the owner keep mature and edit the face', async () => {
    mockStored({ nsfw: true, ...face, meta: held });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwName: 'Retro Style Two' });
    expect(updateData()).toMatchObject({ sfwName: 'Retro Style Two' });
    expect(updateData()).not.toHaveProperty('nsfw', false);
  });
});

// Setting SFW-only stores its PG/PG-13 cap as the gallery level; left there once the flag is lifted,
// it went on hiding R and X from the model's gallery (#11861).
describe('gallery level when the owner lifts SFW-only', () => {
  const galleryLevel = () =>
    (updateData().gallerySettings as { level?: number } | undefined)?.level;

  it('drops the PG/PG-13 cap the flag stored, so R and X show again', async () => {
    mockStored({
      sfwOnly: true,
      gallerySettings: { level: sfwBrowsingLevelsFlag, users: [], tags: [] },
    });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwOnly: false });
    expect(galleryLevel()).toBeUndefined();
  });

  it('keeps a level the owner chose that is not the flag’s cap', async () => {
    mockStored({ sfwOnly: true, gallerySettings: { level: 1, users: [], tags: [] } });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwOnly: false });
    expect(galleryLevel()).toBe(1);
  });

  it('keeps a PG/PG-13 level on a model that was never SFW-only (control)', async () => {
    mockStored({ gallerySettings: { level: sfwBrowsingLevelsFlag, users: [], tags: [] } });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, name: 'Renamed' });
    expect(galleryLevel()).toBe(sfwBrowsingLevelsFlag);
  });

  it('stores the cap when the owner ticks SFW-only (control)', async () => {
    await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwOnly: true });
    expect(galleryLevel()).toBe(sfwBrowsingLevelsFlag);
  });

  it('reads the flag off the locked row, not the first read', async () => {
    mockStored({ sfwOnly: false, gallerySettings: { level: 1, users: [], tags: [] } });
    mockLocked({
      sfwOnly: true,
      gallerySettings: { level: sfwBrowsingLevelsFlag, users: [], tags: [] },
    });
    await upsert({ id: MODEL_ID, userId: OWNER_ID, sfwOnly: false });
    expect(galleryLevel()).toBeUndefined();
  });

  it('keeps the cap when a moderator lifts SFW-only on a model still marked a real person', async () => {
    mockStored({
      sfwOnly: true,
      poi: true,
      gallerySettings: { level: sfwBrowsingLevelsFlag, users: [], tags: [] },
    });
    await upsert({ id: MODEL_ID, userId: MODERATOR_ID, isModerator: true, sfwOnly: false });
    expect(galleryLevel()).toBe(sfwBrowsingLevelsFlag);
  });

  it('keeps the minor cap when a moderator lifts minor through the form', async () => {
    mockStored({
      minor: true,
      sfwOnly: true,
      gallerySettings: { level: minorContentBrowsingLevelsFlag, users: [], tags: [] },
    });
    await upsert({
      id: MODEL_ID,
      userId: MODERATOR_ID,
      isModerator: true,
      minor: false,
      sfwOnly: false,
    });
    expect(galleryLevel()).toBe(minorContentBrowsingLevelsFlag);
  });
});
