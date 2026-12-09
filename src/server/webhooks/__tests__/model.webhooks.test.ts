import { describe, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/logging.mock';
import '~/__tests__/mocks/env.mock';
import { dbMock } from '~/__tests__/mocks/db.mock';

vi.mock('~/server/services/image.service', () => ({
  getImagesForModelVersion: vi.fn(async () => []),
}));
vi.mock('~/server/redis/caches', () => ({
  modelTagCache: { fetch: vi.fn(async () => ({})) },
}));
// The description filter applies (the raw flag is off) and the model has no linked images.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isFlipt: vi.fn(async () => false),
}));

import { modelWebhooks } from '~/server/webhooks/model.webooks';

const EPOCH_URL = 'https://orchestration.example.test/blobs/epoch-3.safetensors';

const model = () => ({
  id: 1,
  name: 'm',
  user: { username: 'u', image: null },
  modelVersions: [
    {
      id: 10,
      files: [
        {
          id: 5,
          type: 'Model',
          visibility: 'Public',
          url: 'https://storage.example.test/model/7/m.safetensors',
          metadata: {
            format: 'SafeTensor',
            size: 'full',
            fp: 'fp16',
            quantType: 'Q4_K_M',
            isRequired: true,
            selectedEpochUrl: EPOCH_URL,
            trainingResults: { epochs: [{ modelUrl: EPOCH_URL }] },
          },
        },
      ],
    },
  ],
});

describe.each(['new-model', 'updated-model'] as const)('%s webhook payload', (event) => {
  it('carries the description a signed-out reader is served', async () => {
    dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
    const described = {
      ...model(),
      userId: 7,
      description:
        '<p>intro</p><p><img src="https://image.civitai.com/x/66666666-6666-4666-8666-666666666666/original=true" /></p>',
    };
    const [payload] = await modelWebhooks[event].getData({
      lastSent: new Date(0),
      prisma: { model: { findMany: vi.fn(async () => [described]) } },
    } as never);

    expect(payload.description).toContain('intro');
    expect(payload.description).not.toContain('<img');
    expect(payload).not.toHaveProperty('userId');
  });

  it("carries a file's metadata without its training epoch URLs", async () => {
    const [payload] = await modelWebhooks[event].getData({
      lastSent: new Date(0),
      prisma: { model: { findMany: vi.fn(async () => [model()]) } },
    } as never);

    expect(payload.modelVersions[0]?.files[0].metadata).toEqual({
      format: 'SafeTensor',
      size: 'full',
      fp: 'fp16',
      quantType: 'Q4_K_M',
      isRequired: true,
    });
  });

  it('sends a file with no metadata', async () => {
    const withoutMetadata = model();
    (withoutMetadata.modelVersions[0].files[0] as { metadata: unknown }).metadata = null;
    const [payload] = await modelWebhooks[event].getData({
      lastSent: new Date(0),
      prisma: { model: { findMany: vi.fn(async () => [withoutMetadata]) } },
    } as never);

    expect(payload.modelVersions[0]?.files[0].metadata).toBeNull();
  });

  it('leaves out training data files and keeps the model files', async () => {
    const withDataset = model();
    withDataset.modelVersions[0].files.push({
      id: 6,
      type: 'Training Data',
      visibility: 'Public',
      url: 'https://storage.example.test/training-images/7/data.zip',
      metadata: { numImages: 12 } as never,
    });
    withDataset.modelVersions[0].files.push({
      id: 7,
      type: 'Training Data',
      visibility: 'Private',
      url: 'https://storage.example.test/training-images/7/private.zip',
      metadata: {} as never,
    });
    const [payload] = await modelWebhooks[event].getData({
      lastSent: new Date(0),
      prisma: { model: { findMany: vi.fn(async () => [withDataset]) } },
    } as never);

    const files = payload.modelVersions[0]?.files ?? [];
    expect(files.map((f: { id: number }) => f.id)).toEqual([5]);
    expect(files[0].url).toBe('https://storage.example.test/model/7/m.safetensors');
    expect(files[0].downloadUrl).toMatch(/\/api\/download\/models\/10/);
    expect(JSON.stringify(payload)).not.toContain('training-images');
  });
});
