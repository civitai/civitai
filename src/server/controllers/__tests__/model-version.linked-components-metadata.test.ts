import { beforeEach, describe, expect, it, vi } from 'vitest';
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
// The download rule's reads find no rows: the linked version does not exist for a signed-in viewer.
vi.mock('~/server/db/kyselyDb', async () => {
  const { pgliteKysely } = await import('~/__tests__/pglite-kysely');
  const empty = pgliteKysely(() => ({ query: async () => ({ rows: [] }) } as never));
  return { kyselyRead: empty, kyselyWrite: empty };
});
vi.mock('~/server/services/creator-membership.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getOwnerMetricPrivacyDefaultsForEditor: vi.fn(async () => null),
}));

import { getModelVersionHandler } from '~/server/controllers/model-version.controller';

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
  // The linked version is publicly listable (linked-component-listable.pglite.test.ts runs that SQL).
  dbMock.dbRead.$queryRaw.mockResolvedValue([{ id: 20 }] as never);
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

describe('getModelVersionHandler linked components whose version is not publicly listable', () => {
  beforeEach(() => {
    dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
  });
  const linkedFor = (user: object | undefined) =>
    getModelVersionHandler({
      input: { id: 10 } as never,
      ctx: { user, features: {} } as never,
    }).then((v) => v.linkedComponents);

  it('are left out for an anonymous caller', async () => {
    expect(await linkedFor(undefined)).toEqual([]);
  });

  it('are left out for a signed-in viewer who may not download the linked version (it does not exist for them)', async () => {
    expect(await linkedFor({ id: 8 })).toEqual([]);
  });
});

describe('getModelVersionHandler linked component names', () => {
  // The names stored when the component was linked; the linked model is mature, with a .com face.
  const linkedTo = (user: object | undefined, host: string) => {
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
        nsfwLevel: 29,
        sfwName: 'Com other model',
        sfwCoverImageId: 5,
        meta: null,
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
        modelName: 'Com other model',
      }),
    ]);
  });

  it('control: the owner keeps the names linked, since this seeds the editor', async () => {
    const version = await linkedTo({ id: 7, isModerator: false }, 'civitai.com');
    expect(version.linkedComponents[0]).toMatchObject({
      modelName: 'Red other model',
      versionName: 'Red other version',
    });
  });
});
