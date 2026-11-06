import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { ModelStatus } from '~/shared/utils/prisma/enums';
import { turboSettingsSchema } from '~/server/schema/model-version.schema';
import {
  getBaseModelConfig,
  getEcosystemTurboSettings,
} from '~/shared/constants/basemodel.constants';

// What upsertModelVersion writes to a LoRA's settings: the previous release reads only the turbo
// block, so a turbo save keeps one, mid-deploy or after a rollback. Scaffold mirrors
// model-version.base-model-attestation.service.test.ts.

const { mockTx, mockPreventReplicationLag } = vi.hoisted(() => ({
  mockTx: {
    modelVersion: { create: vi.fn(), update: vi.fn(), findUniqueOrThrow: vi.fn() },
    $executeRaw: vi.fn(),
    // The name/trained-words row lock; no stored row, so no conflict check.
    $queryRaw: vi.fn(async () => []),
  },
  mockPreventReplicationLag: vi.fn(),
}));

vi.mock('~/server/prom/client', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return { ...actual, dbReadFallbackCounter: { inc: vi.fn() } };
});
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: null }));
vi.mock('~/server/cloudflare/client', () => ({ purgeCache: vi.fn() }));
vi.mock('~/server/redis/caches', () => ({
  modelVersionPublicDonationGoalsCache: { fetch: vi.fn(), bust: vi.fn() },
  dataForModelsCache: { refresh: vi.fn() },
  modelVersionAccessCache: { refresh: vi.fn() },
}));
vi.mock('~/server/redis/resource-data.redis', () => ({ resourceDataCache: { bust: vi.fn() } }));
vi.mock('~/server/search-index', () => ({
  modelsSearchIndex: { queueUpdate: vi.fn() },
  imagesSearchIndex: { queueUpdate: vi.fn() },
  imagesMetricsSearchIndex: { queueUpdate: vi.fn() },
}));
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
vi.mock('~/server/services/buzz.service', () => ({}));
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
vi.mock('~/server/services/orchestrator/models', () => ({ bustOrchestratorModelCache: vi.fn() }));
vi.mock('~/server/services/post.service', () => ({ addPostImage: vi.fn(), createPost: vi.fn() }));
vi.mock('~/server/services/model.service', () => ({ updateModelLastVersionAt: vi.fn() }));
vi.mock('~/server/services/model-file.service', () => ({
  deleteFilesForModelVersionCache: vi.fn(),
  findOfficialFileByHash: vi.fn(),
}));
vi.mock('~/server/services/monetization-rights.service', () => ({
  resolveRightsAffirmation: vi.fn(),
}));
vi.mock('~/server/db/db-lag-helpers', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  preventModelVersionLag: vi.fn(),
  preventReplicationLag: mockPreventReplicationLag,
}));

import { upsertModelVersion } from '~/server/services/model-version.service';

const MODEL_ID = 42;
const OWNER_ID = 7;
const VERSION_ID = 100;
const band = { min: 4, max: 8, default: 6 };

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbWrite.$transaction.mockImplementation((fn: (tx: typeof mockTx) => unknown) =>
    fn(mockTx)
  );
  dbMock.dbWrite.model.findUniqueOrThrow.mockResolvedValue({
    nsfw: false,
    meta: null,
    userId: OWNER_ID,
    poi: false,
    availability: 'Public',
    type: 'LORA',
  });
  dbMock.dbWrite.modelVersion.findUniqueOrThrow.mockResolvedValue({
    id: VERSION_ID,
    status: ModelStatus.Draft,
    trainingStatus: null,
    publishedAt: null,
    baseModel: 'Anima',
    meta: null,
    model: { id: MODEL_ID, meta: null, availability: 'Public', type: 'LORA' },
    monetization: null,
  });
  mockTx.modelVersion.update.mockResolvedValue({ id: VERSION_ID, modelId: MODEL_ID });
});

const save = async (settings: Record<string, unknown>, baseModel = 'Anima') => {
  await upsertModelVersion({
    id: VERSION_ID,
    modelId: MODEL_ID,
    baseModel,
    settings,
    actorUserId: OWNER_ID,
    isModerator: false,
  } as never);
  return mockTx.modelVersion.update.mock.calls[0]?.[0]?.data?.settings;
};

describe('upsertModelVersion: accelerator settings', () => {
  it('writes a full turbo block beside a turbo accelerator, filling the empty band from the preset', async () => {
    const written = await save({
      accelerator: 'turbo',
      sampling: { steps: band, cfgScale: undefined },
    });
    expect(written).toMatchObject({ accelerator: 'turbo', sampling: { steps: band } });
    expect(written.turbo.steps).toEqual(band);
    expect(written.turbo.cfgScale).toEqual(
      getEcosystemTurboSettings(getBaseModelConfig('Anima').ecosystemId)?.cfgScale
    );
    expect(turboSettingsSchema.safeParse(written.turbo).success).toBe(true);
  });

  it('writes no turbo block once the accelerator is switched off', async () => {
    const written = await save({ accelerator: null, turbo: { steps: band, cfgScale: band } });
    expect(written).toEqual({ accelerator: null });
  });

  it('turns a turbo block from a client of the previous release into the accelerator', async () => {
    const block = { steps: band, cfgScale: { min: 1, max: 2, default: 1 } };
    expect(await save({ turbo: block })).toEqual({
      accelerator: 'turbo',
      sampling: block,
      turbo: block,
    });
  });
});
