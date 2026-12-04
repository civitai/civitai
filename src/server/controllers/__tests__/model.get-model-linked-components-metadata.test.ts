import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as HotReads3 from '@civitai/db-queries/hot-reads-3';
import type * as Caches from '~/server/redis/caches';
import type * as CoverageSource from '~/server/services/generation/coverage-source';
import type * as GenerationService from '~/server/services/generation/generation.service';
import type * as ModelService from '~/server/services/model.service';
import type * as SystemCache from '~/server/services/system-cache';
import { ModelVersionFlag } from '~/shared/constants/model-version-flags.constants';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { ApiKeyType, ModelStatus } from '~/shared/utils/prisma/enums';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { installUserCosmeticCacheFake } from '~/test-utils/userCosmeticCacheFake';

const { getModel } = vi.hoisted(() => ({ getModel: vi.fn() }));

vi.mock('@civitai/db-queries/hot-reads-3', async (importOriginal) => ({
  ...(await importOriginal<typeof HotReads3>()),
  listModelPagePosts: vi.fn(async () => []),
  countSuggestedResources: vi.fn(async () => 0),
  getUserSettings: vi.fn(async () => undefined),
}));
vi.mock('~/server/services/model.service', async (importOriginal) => ({
  ...(await importOriginal<typeof ModelService>()),
  getModel,
}));
vi.mock('~/server/redis/caches', async (importOriginal) => ({
  ...(await importOriginal<typeof Caches>()),
  modelTagCache: { fetch: vi.fn(async () => ({})) },
}));
vi.mock('~/server/services/system-cache', async (importOriginal) => ({
  ...(await importOriginal<typeof SystemCache>()),
  getCategoryTags: vi.fn(async () => []),
}));
vi.mock('~/server/services/generation/coverage-source', async (importOriginal) => ({
  ...(await importOriginal<typeof CoverageSource>()),
  coverageAudience: vi.fn(async () => ({ next: false, member: false })),
}));
vi.mock('~/server/services/generation/generation.service', async (importOriginal) => ({
  ...(await importOriginal<typeof GenerationService>()),
  getResourceData: vi.fn(async () => []),
  resolveCanGenerateForVersions: vi.fn(async () => new Map()),
}));

const { hasEntityAccess } = vi.hoisted(() => ({ hasEntityAccess: vi.fn() }));
vi.mock('~/server/services/common.service', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  hasEntityAccess,
}));

const { getModelHandler } = await import('~/server/controllers/model.controller');

/**
 * The model page's linked components name files of other models. Their metadata reaches any viewer,
 * so it carries only the basic fields, never the linked file's training epoch URLs.
 */

const EPOCH_URL = 'https://orchestration.example.test/blobs/epoch-3.safetensors';
const LINKED_FILE = 55;

beforeEach(() => {
  vi.clearAllMocks();
  hasEntityAccess.mockResolvedValue([]);
  installUserCosmeticCacheFake({ userCosmetics: [], cosmetics: [], profilePictures: [] });
  getModel.mockResolvedValue({
    id: 1,
    name: 'm',
    description: null,
    sfwName: null,
    sfwDescription: null,
    poi: false,
    minor: false,
    nsfw: false,
    nsfwLevel: 1,
    status: ModelStatus.Published,
    meta: null,
    metrics: [],
    user: { id: 10, image: null, username: 'owner', deletedAt: null },
    modelVersions: [
      {
        id: 10,
        status: ModelStatus.Published,
        publishedAt: new Date(0),
        files: [],
        metrics: [],
        meta: null,
        recommendedResources: [
          {
            id: 3,
            resource: { id: 20 },
            settings: { isLinkedComponent: true, fileId: LINKED_FILE, componentType: 'VAE' },
          },
        ],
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

describe('model.getById private files', () => {
  const SCOPED_KEY = {
    apiKeyId: 1,
    apiKeyType: ApiKeyType.User,
    subject: { type: 'apiKey', id: 1 },
    tokenScope: TokenScope.ModelsRead,
  };
  it.each([
    ['on a session', {}, ['public.safetensors', 'private.safetensors']],
    ['on a scoped key', SCOPED_KEY, ['public.safetensors']],
  ])('the owner %s gets the files the owner view allows', async (_, credential, names) => {
    const stored = await getModel();
    getModel.mockResolvedValue({
      ...stored,
      modelVersions: [
        {
          ...stored.modelVersions[0],
          usageControl: 'Download',
          recommendedResources: [],
          files: [
            {
              id: 1,
              name: 'public.safetensors',
              type: 'Model',
              visibility: 'Public',
              metadata: {},
              hashes: [],
            },
            {
              id: 2,
              name: 'private.safetensors',
              type: 'Model',
              visibility: 'Private',
              metadata: {},
              hashes: [],
            },
          ],
        },
      ],
    });
    const model = await getModelHandler({
      input: { id: 1 },
      ctx: { user: { id: 10, isModerator: false }, features: {}, ...credential },
    } as never);
    expect(model.modelVersions[0].files.map((f: { name: string }) => f.name)).toEqual(names);
  });
});

describe('model.getById linked components', () => {
  it('returns only the basic metadata of a linked file to an anonymous caller', async () => {
    const model = await getModelHandler({
      input: { id: 1 },
      ctx: { user: undefined, features: {} },
    } as never);

    expect(model.modelVersions[0].linkedComponents).toHaveLength(1);
    expect(model.modelVersions[0].linkedComponents[0].fileMetadata).toEqual({
      format: 'SafeTensor',
      size: 'full',
      fp: 'fp16',
      quantType: 'Q4_K_M',
    });
  });
});

describe('model.getById on a weights-locked version', () => {
  async function servedFiles(flags: number, user: { id: number; isModerator: boolean }) {
    const stored = await getModel();
    getModel.mockResolvedValue({
      ...stored,
      modelVersions: [
        {
          ...stored.modelVersions[0],
          flags,
          recommendedResources: [],
          files: [
            {
              id: 1,
              name: 'training.zip',
              type: 'Training Data',
              visibility: 'Public',
              metadata: {
                selectedEpochUrl: EPOCH_URL,
                trainingResults: { epochs: [{ epochNumber: 3, modelUrl: EPOCH_URL }] },
              },
              hashes: [],
            },
          ],
        },
      ],
    });
    const model = await getModelHandler({
      input: { id: 1 },
      ctx: { user, features: {} },
    } as never);
    return JSON.stringify(model.modelVersions[0].files);
  }

  it.each([
    ['the owner', { id: 10, isModerator: false }],
    ['a moderator', { id: 30, isModerator: true }],
  ])('withholds the epoch urls from %s', async (_, user) => {
    expect(await servedFiles(0, user)).toContain(EPOCH_URL);
    expect(await servedFiles(ModelVersionFlag.WeightsLocked, user)).not.toContain(EPOCH_URL);
  });
});

describe('model.getById tells the owner a version is weights-locked', () => {
  // Any other flag bit: it carries state that is not public.
  const OTHER_BIT = 1;

  async function ownerView(flags: number) {
    const stored = await getModel();
    getModel.mockResolvedValue({
      ...stored,
      modelVersions: [
        { ...stored.modelVersions[0], flags, usageControl: 'Download', recommendedResources: [] },
      ],
    });
    hasEntityAccess.mockResolvedValue([{ entityId: 10, hasAccess: true, permissions: 0 }]);
    const model = await getModelHandler({
      input: { id: 1 },
      ctx: { user: { id: 10, isModerator: false }, features: {} },
    } as never);
    const { canDownload, flags: served } = model.modelVersions[0];
    return { canDownload, flags: served };
  }

  it('with the lock bit alone, and no download', async () => {
    expect(await ownerView(OTHER_BIT)).toEqual({ canDownload: true, flags: 0 });
    expect(await ownerView(OTHER_BIT | ModelVersionFlag.WeightsLocked)).toEqual({
      canDownload: false,
      flags: ModelVersionFlag.WeightsLocked,
    });
  });
});

/**
 * A version switched to Generation-only after people bought download access. On an ungated version
 * hasEntityAccess grants every viewer, so the page must decide from the viewer's own grant row.
 * Policy: civitai/civitai#11653.
 */

const GEN_ONLY_OWNER_ID = 10;
const VIEWER = { id: 42, isModerator: false };
const GEN_ONLY_FILE = {
  id: 1,
  name: 'model.safetensors',
  type: 'Model',
  visibility: 'Public',
  metadata: {},
  hashes: [],
};

function arrangeGenerationOnly() {
  getModel.mockResolvedValue({
    id: 1,
    name: 'm',
    description: null,
    sfwName: null,
    sfwDescription: null,
    poi: false,
    minor: false,
    nsfw: false,
    nsfwLevel: 1,
    status: ModelStatus.Published,
    meta: null,
    metrics: [],
    user: { id: GEN_ONLY_OWNER_ID, image: null, username: 'owner', deletedAt: null },
    modelVersions: [
      {
        id: 10,
        status: ModelStatus.Published,
        publishedAt: new Date(0),
        usageControl: 'Generation',
        files: [GEN_ONLY_FILE],
        metrics: [],
        meta: null,
        recommendedResources: [],
      },
    ],
  });
  vi.mocked(hasEntityAccess).mockResolvedValue([
    { entityId: 10, entityType: 'ModelVersion', hasAccess: true, permissions: 3 },
  ] as never);
}

async function versionFor(user: { id: number; isModerator: boolean }) {
  const model = await getModelHandler({
    input: { id: 1 },
    ctx: { user, features: {} },
  } as never);
  return model.modelVersions[0];
}

describe('model.getById on a Generation-only version', () => {
  beforeEach(arrangeGenerationOnly);

  it("gives a past buyer the download: the flag, canDownload and the version's files", async () => {
    dbMock.dbRead.entityAccess.findMany.mockResolvedValue([
      { accessToId: 10, permissions: 3 },
    ] as never);

    const version = await versionFor(VIEWER);

    expect(version).toMatchObject({ viewerHoldsDownload: true, canDownload: true });
    expect(version.files.map((f: { id: number }) => f.id)).toEqual([GEN_ONLY_FILE.id]);
    expect(dbMock.dbRead.entityAccess.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ accessorId: VIEWER.id, accessToId: { in: [10] } }),
      })
    );
  });

  it.each([
    ['no grant row', []],
    ['a generation-only grant', [{ accessToId: 10, permissions: 1 }]],
  ])('refuses a viewer with %s', async (_label, rows) => {
    dbMock.dbRead.entityAccess.findMany.mockResolvedValue(rows as never);

    const version = await versionFor(VIEWER);

    expect(version).toMatchObject({ viewerHoldsDownload: false, canDownload: false });
    expect(version.files).toEqual([]);
  });

  it('keeps the owner as before, without reading grants', async () => {
    const version = await versionFor({ id: GEN_ONLY_OWNER_ID, isModerator: false });

    expect(version.files.map((f: { id: number }) => f.id)).toEqual([GEN_ONLY_FILE.id]);
    expect(dbMock.dbRead.entityAccess.findMany).not.toHaveBeenCalled();
  });
});
