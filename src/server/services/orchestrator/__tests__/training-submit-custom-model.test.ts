import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as TrainingConstants from '~/shared/constants/training.constants';

vi.mock('~/shared/constants/training.constants', async (importOriginal) => ({
  ...(await importOriginal<typeof TrainingConstants>()),
  isClassicTrainerRetired: () => false,
}));
vi.mock('~/server/services/orchestrator/workflows', () => ({ submitWorkflow: vi.fn() }));
vi.mock('~/server/services/training.service', () => ({
  getTrainingServiceStatus: vi.fn(async () => ({ available: true, blockedModels: [] })),
}));

import { createTrainingWorkflow } from '~/server/services/orchestrator/training/training.orch';
import { submitWorkflow } from '~/server/services/orchestrator/workflows';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';

const AIR = 'urn:air:sdxl:checkpoint:civitai:133005@782602';

describe('createTrainingWorkflow on a custom base that does not resolve', () => {
  beforeEach(() => {
    setEnv({ WEBHOOK_URL: 'https://webhook.test', WEBHOOK_TOKEN: 't' });
    vi.mocked(submitWorkflow).mockClear();
  });

  const submitWithVersion = (versionRows: unknown[]) => {
    dbMock.dbWrite.$queryRaw
      .mockResolvedValueOnce([
        {
          trainingDetails: { baseModel: AIR, params: { engine: 'ai-toolkit' } },
          userId: 7,
          modelVersionId: 55,
        },
      ])
      .mockResolvedValueOnce(versionRows);
    return createTrainingWorkflow({
      modelVersionId: 55,
      token: 'tok',
      user: { id: 7, isModerator: false } as never,
      features: {} as never,
      domain: 'green',
    } as never);
  };

  it.each([
    { case: 'no version', rows: [], message: /could not be found/ },
    {
      case: 'a version of another model',
      rows: [{ fmt: 'SafeTensor', modelId: 699409, modelType: 'LORA' }],
      message: /could not be found/,
    },
    {
      case: 'a version that is not a checkpoint',
      rows: [{ fmt: 'SafeTensor', modelId: 133005, modelType: 'LORA' }],
      message: /not a checkpoint/,
    },
  ])('refuses $case before submitting', async ({ rows, message }) => {
    await expect(submitWithVersion(rows)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringMatching(message),
    });
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  it('lets a SafeTensor checkpoint of the named model through to the next gate', async () => {
    // The next check after the custom-model gate is the AI Toolkit flag (off in `features`).
    await expect(
      submitWithVersion([{ fmt: 'SafeTensor', modelId: 133005, modelType: 'Checkpoint' }])
    ).rejects.toThrow('AI Toolkit training is not currently enabled');
  });
});
