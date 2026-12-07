import { beforeEach, describe, expect, it, vi } from 'vitest';

import type * as ModelService from '~/server/services/model.service';
import type * as Caches from '~/server/redis/caches';

// The moderation limits on the private flow live in the service; the handler's job is to tell it
// whether the caller is a moderator, and to let its refusal through unchanged.

const { mockPublishPrivateModel, mockGetModel, mockUpsertModel, mockPrivateModelFromTraining } =
  vi.hoisted(() => ({
    mockPublishPrivateModel: vi.fn(),
    mockGetModel: vi.fn(),
    mockUpsertModel: vi.fn(),
    mockPrivateModelFromTraining: vi.fn(),
  }));

vi.mock('~/server/services/model.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelService>()),
  publishPrivateModel: mockPublishPrivateModel,
  getModel: mockGetModel,
  upsertModel: mockUpsertModel,
  privateModelFromTraining: mockPrivateModelFromTraining,
}));
vi.mock('~/server/redis/caches', async (importOriginal) => ({
  ...(await importOriginal<typeof Caches>()),
  dataForModelsCache: { refresh: vi.fn() },
}));
vi.mock('~/server/events', () => ({
  eventEngine: { processEngagement: vi.fn() },
}));

import { TRPCError } from '@trpc/server';
import {
  privateModelFromTrainingHandler,
  publishPrivateModelHandler,
  upsertModelHandler,
} from '~/server/controllers/model.controller';

const MODEL_ID = 42;
const OWNER_ID = 7;

const publish = (isModerator: boolean) =>
  publishPrivateModelHandler({
    input: { modelId: MODEL_ID, publishVersions: true },
    ctx: { user: { id: OWNER_ID, isModerator } },
  } as never);

beforeEach(() => {
  vi.clearAllMocks();
  mockGetModel.mockResolvedValue({
    id: MODEL_ID,
    userId: OWNER_ID,
    status: 'Published',
    availability: 'Private',
    meta: null,
  });
  mockPublishPrivateModel.mockResolvedValue({ versionIds: [43] });
});

describe('publishPrivateModelHandler', () => {
  it.each([false, true])(
    'tells the service whether the caller is a moderator (%s)',
    async (isMod) => {
      await publish(isMod);

      expect(mockPublishPrivateModel).toHaveBeenCalledWith(
        expect.objectContaining({ modelId: MODEL_ID, isModerator: isMod }),
        { enforceModelRules: !isMod }
      );
    }
  );

  it('lets the service refusal through as a TRPCError', async () => {
    mockPublishPrivateModel.mockRejectedValue(new TRPCError({ code: 'UNAUTHORIZED' }));

    await expect(publish(false)).rejects.toBeInstanceOf(TRPCError);
  });
});

describe('an impersonated model save', () => {
  const MODERATOR_ID = 9;
  const ctx = {
    user: { id: OWNER_ID, isModerator: false },
    impersonatedBy: MODERATOR_ID,
    track: { modelEvent: vi.fn().mockResolvedValue(undefined), post: vi.fn() },
  };

  it('upsertModelHandler hands the service the impersonating moderator, for the moderation log', async () => {
    mockUpsertModel.mockResolvedValue({ id: MODEL_ID, nsfwLevel: 1 });

    await upsertModelHandler({ input: { id: MODEL_ID, name: 'Renamed' }, ctx } as never);

    expect(mockUpsertModel).toHaveBeenCalledWith(
      expect.objectContaining({ impersonatedBy: MODERATOR_ID, tracker: ctx.track })
    );
  });

  it('privateModelFromTrainingHandler hands the service the impersonating moderator and the tracker', async () => {
    mockPrivateModelFromTraining.mockResolvedValue({ id: MODEL_ID, modelVersions: [] });

    await privateModelFromTrainingHandler({
      input: { id: MODEL_ID, name: 'Renamed', sfwOnly: true },
      // A moderator session skips the subscription check, which reads the database.
      ctx: { ...ctx, user: { id: OWNER_ID, isModerator: true } },
    } as never);

    expect(mockPrivateModelFromTraining).toHaveBeenCalledWith(
      expect.objectContaining({ impersonatedBy: MODERATOR_ID, tracker: ctx.track })
    );
  });
});
