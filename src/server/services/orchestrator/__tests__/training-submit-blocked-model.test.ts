import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const status = vi.hoisted(() => ({ value: {} as Record<string, unknown> }));
vi.mock('~/server/services/orchestrator/workflows', () => ({ submitWorkflow: vi.fn() }));
vi.mock('~/server/services/training.service', () => ({
  getTrainingServiceStatus: vi.fn(async () => status.value),
}));

import { createTrainingWorkflow } from '~/server/services/orchestrator/training/training.orch';
import { submitWorkflow } from '~/server/services/orchestrator/workflows';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { setEnv } from '~/__tests__/mocks/env.mock';
import { CLASSIC_TRAINER_RETIRES_AT } from '~/shared/constants/training.constants';

describe('createTrainingWorkflow on a blocked base model', () => {
  beforeEach(() => {
    setEnv({ WEBHOOK_URL: 'https://webhook.test', WEBHOOK_TOKEN: 't' });
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(CLASSIC_TRAINER_RETIRES_AT.getTime() - 86_400_000);
    dbMock.dbWrite.$queryRaw.mockResolvedValue([
      {
        trainingDetails: { baseModel: 'krea2', params: { engine: 'ai-toolkit' } },
        userId: 7,
        modelVersionId: 55,
      },
    ]);
  });
  afterEach(() => vi.useRealTimers());

  const submit = () =>
    createTrainingWorkflow({
      modelVersionId: 55,
      token: 'tok',
      user: { id: 7, isModerator: false } as never,
      features: {} as never,
      domain: 'green',
    } as never);

  it('refuses it with the model name and the note', async () => {
    status.value = {
      available: true,
      blockedModels: ['krea2'],
      blockedModelReasons: { krea2: 'Provider outage.' },
    };
    await expect(submit()).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Krea 2 is temporarily unavailable for training. Provider outage.',
    });
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  it('refuses it without a note when none is set', async () => {
    status.value = { available: true, blockedModels: ['krea2'] };
    await expect(submit()).rejects.toMatchObject({
      message: 'Krea 2 is temporarily unavailable for training.',
    });
    expect(submitWorkflow).not.toHaveBeenCalled();
  });

  it('passes the gate when nothing is blocked', async () => {
    status.value = { available: true, blockedModels: [] };
    // The next check after the blocked-model gate is the AI Toolkit flag (off in `features`).
    await expect(submit()).rejects.toThrow('AI Toolkit training is not currently enabled');
  });

  describe('on a custom base blocked in code', () => {
    const customVersion = (baseModel: string, resolvedModelId: number) => {
      dbMock.dbWrite.$queryRaw
        .mockResolvedValueOnce([
          {
            trainingDetails: { baseModel, params: { engine: 'ai-toolkit' } },
            userId: 7,
            modelVersionId: 55,
          },
        ])
        .mockResolvedValueOnce([{ fmt: 'SafeTensor', modelId: resolvedModelId }]);
    };
    const message = 'This custom model is blocked from training. Pick another.';

    it('refuses it with the ops list empty', async () => {
      status.value = { available: true, blockedModels: [] };
      customVersion('urn:air:anima:checkpoint:civitai:2855007@3224434', 2855007);
      await expect(submit()).rejects.toMatchObject({ code: 'BAD_REQUEST', message });
      expect(submitWorkflow).not.toHaveBeenCalled();
    });

    it('refuses it by the model the version belongs to, not the AIR it was sent under', async () => {
      status.value = { available: true, blockedModels: [] };
      customVersion('urn:air:anima:checkpoint:civitai:1@3224434', 2855007);
      await expect(submit()).rejects.toMatchObject({ code: 'BAD_REQUEST', message });
      expect(submitWorkflow).not.toHaveBeenCalled();
    });
  });

  // Checkpoint-only custom bases and the AIR/version model match were decided in PR #11873.
  describe('on a custom base that does not resolve', () => {
    const AIR = 'urn:air:sdxl:checkpoint:civitai:133005@782602';
    const submitWithVersion = (versionRows: unknown[]) => {
      status.value = { available: true, blockedModels: [] };
      dbMock.dbWrite.$queryRaw
        .mockResolvedValueOnce([
          {
            trainingDetails: { baseModel: AIR, params: { engine: 'ai-toolkit' } },
            userId: 7,
            modelVersionId: 55,
          },
        ])
        .mockResolvedValueOnce(versionRows);
      return submit();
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
      await expect(
        submitWithVersion([{ fmt: 'SafeTensor', modelId: 133005, modelType: 'Checkpoint' }])
      ).rejects.toThrow('AI Toolkit training is not currently enabled');
    });
  });
});
