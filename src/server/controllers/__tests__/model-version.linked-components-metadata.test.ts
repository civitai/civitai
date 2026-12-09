import { NEUTRAL_MODEL_NAME } from '~/shared/utils/model-sfw-face';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import '~/__tests__/mocks/logging.mock';
import '~/__tests__/mocks/env.mock';
import { dbMock } from '~/__tests__/mocks/db.mock';

/**
 * A version's linked components name files of other models. Their metadata comes back with the
 * version to any viewer, so it carries only the basic fields, never the linked file's training
 * epoch URLs.
 */

const { getVersionByIdWithGenerationChildren } = vi.hoisted(() => ({
  getVersionByIdWithGenerationChildren: vi.fn(),
}));

vi.mock('~/server/services/model-version-generation-children.service', () => ({
  getVersionByIdWithGenerationChildren,
}));
vi.mock('~/server/services/generation/generation.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getResourceData: vi.fn(async () => []),
  resolveCanGenerateForVersions: vi.fn(async () => new Map()),
}));
vi.mock('~/server/services/generation/coverage-source', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  coverageAudience: vi.fn(async () => ({ next: false, member: false })),
  coveragePairForUser: vi.fn(() => ({})),
}));
vi.mock('~/server/services/paid-access.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getViewerMonetization: vi.fn(async () => ({
    10: { paidAccess: null, licensingFee: null, sale: null },
  })),
}));
vi.mock('~/server/services/creator-membership.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getOwnerMetricPrivacyDefaultsForEditor: vi.fn(async () => null),
}));

import { getModelVersionHandler } from '~/server/controllers/model-version.controller';
import { setProfanityListReaderForTests } from '~/server/services/profanity-list.service';
// A .com title shows only against the managed list version it was stamped under.
const LIST = 'list-v1';
setProfanityListReaderForTests({
  read: async () => ({ blocked: null, allowed: null, source: 'managed', version: LIST }),
});
afterAll(() => setProfanityListReaderForTests());

const EPOCH_URL = 'https://orchestration.example.test/blobs/epoch-3.safetensors';
const LINKED_FILE = 55;

beforeEach(() => {
  vi.clearAllMocks();
  getVersionByIdWithGenerationChildren.mockResolvedValue({
    id: 10,
    status: 'Published',
    availability: 'Public',
    baseModel: 'Flux.1 D',
    flags: 0,
    meta: null,
    model: {
      id: 1,
      name: 'm',
      sfwName: null,
      type: 'Checkpoint',
      status: 'Published',
      mode: null,
      poi: false,
      user: { id: 7 },
      meta: null,
    },
    recommendedResources: [
      {
        id: 3,
        resource: { id: 20 },
        settings: { isLinkedComponent: true, fileId: LINKED_FILE, componentType: 'VAE' },
      },
    ],
  });
  dbMock.dbRead.modelFile.findMany.mockResolvedValue([
    {
      id: LINKED_FILE,
      modelVersionId: 20,
      name: 'vae.safetensors',
      sizeKB: 1,
      type: 'VAE',
      metadata: {
        format: 'SafeTensor',
        size: 'full',
        fp: 'fp16',
        quantType: 'Q4_K_M',
        selectedEpochUrl: EPOCH_URL,
        trainingResults: { epochs: [{ modelUrl: EPOCH_URL }] },
      },
    },
  ] as never);
});

describe('getModelVersionHandler linked components', () => {
  it('returns only the basic metadata of a linked file to an anonymous caller', async () => {
    const version = await getModelVersionHandler({
      input: { id: 10 } as never,
      ctx: { user: undefined, features: {} } as never,
    });

    expect(version.linkedComponents).toHaveLength(1);
    expect(version.linkedComponents[0].fileMetadata).toEqual({
      format: 'SafeTensor',
      size: 'full',
      fp: 'fp16',
      quantType: 'Q4_K_M',
    });
  });

  it('reads nothing about a named file that is not on the linked version', async () => {
    dbMock.dbRead.modelFile.findMany.mockResolvedValue([
      {
        id: LINKED_FILE,
        modelVersionId: 99,
        name: 'elsewhere.safetensors',
        sizeKB: 1,
        type: 'Model',
        metadata: { format: 'SafeTensor' },
      },
    ] as never);

    const version = await getModelVersionHandler({
      input: { id: 10 } as never,
      ctx: { user: undefined, features: {} } as never,
    });

    expect(JSON.stringify(version.linkedComponents)).not.toContain('elsewhere.safetensors');
  });
});

describe('getModelVersionHandler linked component names', () => {
  // The names stored when the component was linked; the linked model is mature, with no .com cover.
  const linkedTo = (user: object | undefined, host: string, ownModel: object = {}) => {
    getVersionByIdWithGenerationChildren.mockResolvedValue({
      id: 10,
      status: 'Published',
      availability: 'Public',
      baseModel: 'Flux.1 D',
      flags: 0,
      meta: null,
      model: {
        id: 1,
        name: 'm',
        sfwName: null,
        type: 'Checkpoint',
        status: 'Published',
        mode: null,
        poi: false,
        user: { id: 7 },
        meta: null,
        ...ownModel,
      },
      recommendedResources: [
        {
          id: 3,
          resource: { id: 20 },
          settings: {
            isLinkedComponent: true,
            fileId: LINKED_FILE,
            componentType: 'VAE',
            modelId: 900,
            modelName: 'Red other model',
            versionName: 'Red other version',
            fileName: 'red-settings-file.safetensors',
          },
        },
      ],
    });
    dbMock.dbRead.model.findMany.mockResolvedValueOnce([
      {
        id: 900,
        name: 'Red other model',
        type: 'VAE',
        nsfw: true,
        nsfwLevel: 28,
        sfwName: null,
        sfwCoverImageId: null,
        meta: { systemNsfwLock: { source: 'com-face-intent', at: '2026-01-01T00:00:00Z' } },
      },
    ] as never);
    dbMock.dbRead.modelVersion.findMany.mockResolvedValueOnce([{ id: 20, modelId: 900 }] as never);
    return getModelVersionHandler({
      input: { id: 10 } as never,
      ctx: { user, features: {}, req: { headers: { host } } } as never,
    });
  };

  it('names a component as its own model is served to this viewer', async () => {
    const version = await linkedTo(undefined, 'civitai.com');
    expect(version.linkedComponents).toEqual([
      expect.objectContaining({
        modelId: 900,
        modelName: NEUTRAL_MODEL_NAME,
        versionName: 'V1',
        fileName: 'VAE.safetensors',
      }),
    ]);
  });

  // A mature model shown by its title only (a clean check, nothing holding it) is served as the
  // neutral name serves it: its version text is withheld, not shown with the title.
  it('withholds the version text of a model served by its title alone', async () => {
    const version = await linkedTo(undefined, 'civitai.com', {
      nsfw: true,
      nsfwLevel: 28,
      meta: { comTitleChecked: { name: 'm', list: LIST } },
      modelVersions: [{ id: 10, status: 'Published', publishedAt: new Date(0) }],
    });
    expect(version.name).toBe('V1');
    expect(version.linkedComponents[0]).toMatchObject({ modelName: 'VAE', versionName: 'VAE' });
  });

  it('control: the owner keeps the names linked, since this seeds the editor', async () => {
    const version = await linkedTo({ id: 7, isModerator: false }, 'civitai.com');
    expect(version.linkedComponents[0]).toMatchObject({
      modelName: 'Red other model',
      versionName: 'Red other version',
    });
  });
});
