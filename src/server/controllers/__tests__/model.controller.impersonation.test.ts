import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';

// An impersonated save logs the impersonating moderator only if the handler hands the service
// `ctx.impersonatedBy`; the service tests call the service directly and cannot see a dropped line.

const { mockUpsertModel, mockPrivateModelFromTraining } = vi.hoisted(() => ({
  mockUpsertModel: vi.fn(),
  mockPrivateModelFromTraining: vi.fn(),
}));

vi.mock('~/server/services/model.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  upsertModel: mockUpsertModel,
  privateModelFromTraining: mockPrivateModelFromTraining,
  getPrivateModelCount: vi.fn().mockResolvedValue(0),
}));
vi.mock('~/server/services/user.service', () => ({
  getUserSettings: vi.fn().mockResolvedValue({}),
}));
vi.mock('~/server/services/subscriptions.service', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getHighestTierSubscription: vi
    .fn()
    .mockResolvedValue({ tier: 'gold', productMeta: { maxPrivateModels: 5 } }),
}));
vi.mock('~/server/services/orchestrator/training/publish-from-workflow', () => ({
  assertTrainingSourcePublishable: vi.fn(),
}));
// Reached at import through the orchestrator caller, which throws without a token.
vi.mock('~/server/services/training.service', () => ({}));
vi.mock('~/server/redis/caches', () => ({
  dataForModelsCache: { refresh: vi.fn() },
  modelTagCache: { bust: vi.fn() },
}));

import {
  privateModelFromTrainingHandler,
  upsertModelHandler,
} from '~/server/controllers/model.controller';

const OWNER_ID = 7;
const MODERATOR_ID = 9;
const ctx = {
  user: { id: OWNER_ID, isModerator: false },
  impersonatedBy: MODERATOR_ID,
  track: { modelEvent: vi.fn().mockResolvedValue(undefined) },
};
const input = { id: 42, name: 'Renamed', type: 'LORA', uploadType: 'Created', status: 'Draft' };

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbRead.model.findUnique.mockResolvedValue(null as never);
  mockUpsertModel.mockResolvedValue({ id: 42, nsfwLevel: 1 });
  mockPrivateModelFromTraining.mockResolvedValue({ id: 42, modelVersions: [] });
});

describe('model handlers — an impersonated save', () => {
  it('upsertModelHandler hands the service the impersonating moderator', async () => {
    await upsertModelHandler({ input, ctx } as never);

    expect(mockUpsertModel).toHaveBeenCalledWith(
      expect.objectContaining({ userId: OWNER_ID, impersonatedBy: MODERATOR_ID })
    );
  });

  it('privateModelFromTrainingHandler hands the service the impersonating moderator', async () => {
    await privateModelFromTrainingHandler({ input: { ...input, sfwOnly: true }, ctx } as never);

    expect(mockPrivateModelFromTraining).toHaveBeenCalledWith(
      expect.objectContaining({ impersonatedBy: MODERATOR_ID, tracker: ctx.track })
    );
  });
});
