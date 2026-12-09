import { NEUTRAL_MODEL_NAME } from '~/shared/utils/model-sfw-face';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { ApiKeyType } from '~/shared/utils/prisma/enums';
import type * as VersionChildrenService from '~/server/services/model-version-generation-children.service';
import type * as PaidAccessService from '~/server/services/paid-access.service';
import { inheritedMetricPrivacy } from '~/components/Resource/Forms/metric-privacy-hints';

/**
 * The version edit page renders `ModelVersionUpsertForm` from `modelVersion.getById`, and the form
 * reads the model's hide/show settings from `model.meta`. The version mock below returns only the
 * fields the handler's `select` asks for, so a select that drops the model's meta reproduces the
 * prod bug: the version form says "Follows the owner's account default" under a model-level hide.
 */

const { mockGetVersionById } = vi.hoisted(() => {
  // As in production: civitai.red is both the blue and the red domain. Read when the modules load.
  Object.assign(process.env, {
    SERVER_DOMAIN_GREEN: 'civitai.com',
    SERVER_DOMAIN_BLUE: 'civitai.red',
    SERVER_DOMAIN_RED: 'civitai.red',
  });
  return { mockGetVersionById: vi.fn() };
});

// The controller reaches the orchestrator caller through training.service, which throws on a
// missing token at import. Nothing on this path calls it.
vi.mock('~/server/services/training.service', () => ({}));
vi.mock('~/server/services/model-version-generation-children.service', async (importOriginal) => ({
  ...(await importOriginal<typeof VersionChildrenService>()),
  getVersionByIdWithGenerationChildren: mockGetVersionById,
}));
vi.mock('~/server/services/generation/generation.service', () => ({
  getResourceData: vi.fn(async () => []),
  resolveCanGenerateForVersions: vi.fn(async () => new Map()),
}));
vi.mock('~/server/services/generation/coverage-source', () => ({
  coverageAudience: vi.fn(async () => ({ next: false, member: false })),
  coveragePairForUser: vi.fn(() => ({})),
}));
vi.mock('~/server/services/paid-access.service', async (importOriginal) => ({
  ...(await importOriginal<typeof PaidAccessService>()),
  getViewerMonetization: vi.fn(async ({ versions }: { versions: { id: number }[] }) =>
    Object.fromEntries(
      versions.map((v) => [v.id, { paidAccess: null, licensingFee: null, sale: null }])
    )
  ),
}));
vi.mock('~/server/services/creator-membership.service', () => ({
  getOwnerMetricPrivacyDefaultsForEditor: vi.fn(async () => null),
}));

import { dbMock } from '~/__tests__/mocks/db.mock';
import { getModelVersionHandler } from '~/server/controllers/model-version.controller';

const OWNER_ID = 7;

const versionRow = {
  id: 3369669,
  name: 'v1',
  baseModel: 'SDXL 1.0',
  status: 'Published',
  meta: {},
  recommendedResources: [],
  model: {
    id: 2973334,
    name: 'Model',
    type: 'LORA',
    status: 'Published',
    user: { id: OWNER_ID },
    meta: { hideBuzz: true, unpublishedReason: 'other', customMessage: 'mod note' },
    modelVersions: [{ id: 3369669, status: 'Published', publishedAt: null }],
  },
};

// Return what Prisma would: only the selected fields, nested selects applied.
function project(row: unknown, select: Record<string, unknown>): unknown {
  if (row == null || typeof row !== 'object') return row;
  const source = row as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, pick] of Object.entries(select)) {
    if (!pick || !(key in source)) continue;
    const nested =
      typeof pick === 'object' ? (pick as { select?: Record<string, unknown> }).select : undefined;
    const value = source[key];
    out[key] = nested
      ? Array.isArray(value)
        ? value.map((v) => project(v, nested))
        : project(value, nested)
      : value;
  }
  return out;
}

const load = (user: { id: number; isModerator?: boolean } | null, credential = {}) =>
  getModelVersionHandler({
    input: { id: versionRow.id },
    ctx: { user, features: {}, domain: 'blue', ...credential },
  } as never);

beforeEach(() => {
  mockGetVersionById.mockImplementation(async ({ select }) => project(versionRow, select));
});

describe('modelVersion.getById: the model-level metric privacy the version editor inherits', () => {
  it.each([
    ['owner', { id: OWNER_ID }],
    ['moderator', { id: 1, isModerator: true }],
  ])('shows the %s a model-level hide as inherited from the model', async (_, user) => {
    const { model } = await load(user);

    const inherited = inheritedMetricPrivacy({
      level: 'version',
      userSettings: {},
      modelMeta: model.meta,
      isOwner: user.id === OWNER_ID,
      ownerDefaults: model.ownerMetricPrivacyDefaults,
    });
    expect(inherited.buzz).toEqual({ hidden: true, source: 'model' });
  });

  it('serves the owner only the metric settings, not the rest of the model meta', async () => {
    const { model } = await load({ id: OWNER_ID });
    expect(model.meta).toEqual({ metricVisibility: { buzz: 'hide' } });
  });

  it('serves the owner on a scoped key no model meta', async () => {
    const scopedKey = {
      apiKeyId: 1,
      apiKeyType: ApiKeyType.User,
      subject: { type: 'apiKey', id: 1 },
      tokenScope: TokenScope.ModelsRead,
    };
    expect((await load({ id: OWNER_ID }, scopedKey)).model.meta).toBeNull();
  });

  it('serves no model meta to anyone else', async () => {
    expect((await load(null)).model.meta).toBeNull();
    expect((await load({ id: 99 })).model.meta).toBeNull();
  });
});

describe('modelVersion.getById: the version files', () => {
  const FILES = [
    { id: 1, name: 'public.safetensors', type: 'Model', visibility: 'Public' },
    { id: 2, name: 'private.safetensors', type: 'Model', visibility: 'Private' },
    { id: 3, name: 'data.zip', type: 'Training Data', visibility: 'Private' },
  ];
  const fileNames = async (user: { id: number; isModerator?: boolean } | null) => {
    mockGetVersionById.mockImplementation(async ({ select }) => ({
      ...(project(versionRow, select) as object),
      files: FILES.map((f) => ({ ...f })),
    }));
    const version = await getModelVersionHandler({
      input: { id: versionRow.id, withFiles: true },
      ctx: { user, features: {}, domain: 'blue' },
    } as never);
    return version.files.map((f: { name: string }) => f.name);
  };

  it.each([
    ['a signed-out visitor', null],
    ['another user', { id: 99 }],
  ])('gives %s the Public files and training data only', async (_, user) => {
    expect(await fileNames(user)).toEqual(['public.safetensors', 'data.zip']);
  });

  it.each([
    ['the owner', { id: OWNER_ID }],
    ['a moderator', { id: 1, isModerator: true }],
  ])('gives %s every file', async (_, user) => {
    expect(await fileNames(user)).toEqual([
      'public.safetensors',
      'private.safetensors',
      'data.zip',
    ]);
  });
});

describe('modelVersion.getById: coverage and recommended resources', () => {
  it('reads them through the one-statement loader, not as nested selects of the version', async () => {
    const generationCoverage = { covered: true, coveredNext: false };
    mockGetVersionById.mockImplementation(async ({ select }) => ({
      ...(project(versionRow, select) as object),
      generationCoverage,
      recommendedResources: [],
    }));

    const result = await load({ id: OWNER_ID });

    const { select } = mockGetVersionById.mock.lastCall![0];
    expect(select).not.toHaveProperty('generationCoverage');
    expect(select).not.toHaveProperty('recommendedResources');
    expect(result.generationCoverage).toEqual(generationCoverage);
  });
});

describe('modelVersion.getById: the download name of a trainer-published file', () => {
  const trainerFile = {
    id: 11,
    name: 'X40F7C8WA9TN0XW80MTTCT2TT0.safetensors',
    overrideName: null,
    type: 'Model',
    visibility: 'Public',
    metadata: {},
  };
  const loadWithFiles = (user: { id: number; isModerator?: boolean } | null) =>
    getModelVersionHandler({
      input: { id: versionRow.id, withFiles: true },
      ctx: { user, features: {}, domain: 'blue' },
    } as never);

  beforeEach(() => {
    mockGetVersionById.mockImplementation(async ({ select }) =>
      project({ ...versionRow, files: [trainerFile], posts: [] }, select)
    );
  });

  it.each([
    ['owner', { id: OWNER_ID }],
    ['moderator', { id: 1, isModerator: true }],
  ])('gives the %s the readable name the download uses', async (_, user) => {
    const { files } = await loadWithFiles(user);
    expect(files[0].downloadName).toBe('model_v1.safetensors');
  });

  // Built from the real model name, which a .com face hides from everyone else.
  it('gives nobody else a download name', async () => {
    expect((await loadWithFiles(null)).files[0].downloadName).toBeUndefined();
    expect((await loadWithFiles({ id: 99 })).files[0].downloadName).toBeUndefined();
  });
});

describe('modelVersion.getById: a Private version read by a user holding a grant', () => {
  const trainerFile = {
    id: 11,
    name: 'X40F7C8WA9TN0XW80MTTCT2TT0.safetensors',
    overrideName: null,
    type: 'Model',
    visibility: 'Public',
    metadata: {},
  };
  const load = (granted: boolean) => {
    mockGetVersionById.mockImplementation(async ({ select }) =>
      project({ ...versionRow, availability: 'Private', files: [trainerFile], posts: [] }, select)
    );
    // The availability read behind the grant check, then the viewer's grants.
    dbMock.dbRead.$queryRaw.mockResolvedValue([
      {
        entityId: versionRow.id,
        userId: OWNER_ID,
        availability: 'Private',
        publishedAt: new Date(0),
        status: 'Published',
      },
    ]);
    dbMock.dbWrite.$queryRaw.mockResolvedValue(
      granted ? [{ entityId: versionRow.id, hasAccess: true, permissions: 1, meta: {} }] : []
    );
    return getModelVersionHandler({
      input: { id: versionRow.id, withFiles: true },
      ctx: { user: { id: 99 }, features: {}, domain: 'blue' },
    } as never);
  };

  it('serves the public file list without the download name the owner gets', async () => {
    const { files } = await load(true);
    expect(files.map((f: { name: string }) => f.name)).toEqual([trainerFile.name]);
    expect(files[0].downloadName).toBeUndefined();
  });

  it('control: without the grant the version is not found', async () => {
    await expect(load(false)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

// The model page's version data makes the model page's call (`servedModelFace`), so the version
// name and notes agree with model.getById for the same viewer and host
// (model.get-model-sfw-face-owner.test.ts pins the page side with the same fixture).
describe('modelVersion.getById: the model face the model page shows', () => {
  const NOTES = '<p>Red version notes</p>';
  const matureModel = {
    ...versionRow.model,
    name: 'Red title',
    sfwName: 'Com title',
    nsfw: true,
    nsfwLevel: 29,
    sfwCoverImageId: 5,
    meta: { systemNsfwLock: { source: 'com-face-intent', at: '2026-01-01T00:00:00Z' } },
  };
  const loadOn = (host: string, user: object | null, model: object = matureModel) => {
    mockGetVersionById.mockImplementation(async ({ select }) =>
      project({ ...versionRow, description: NOTES, model }, select)
    );
    return getModelVersionHandler({
      input: { id: versionRow.id },
      ctx: { user, features: { canViewNsfw: host === 'civitai.red' }, req: { headers: { host } } },
    } as never);
  };

  it('civitai.red gives a signed-out viewer the .com name and no version notes', async () => {
    const version = await loadOn('civitai.red', null);
    expect(version.model.name).toBe('Com title');
    expect(version.description).toBeNull();
    // Read only to decide the face, not served.
    expect(version.model).not.toHaveProperty('nsfwLevel');
    expect(version.model).not.toHaveProperty('sfwCoverImageId');
  });

  it('civitai.red gives a viewer browsing mature content the .red name and the notes', async () => {
    const version = await loadOn('civitai.red', { id: 30, showNsfw: true, browsingLevel: 31 });
    expect(version.model.name).toBe('Red title');
    expect(version.description).toBe(NOTES);
  });

  it('the owner keeps the .red name, since this seeds the editor', async () => {
    const version = await loadOn('civitai.red', { id: OWNER_ID });
    expect(version.model.name).toBe('Red title');
  });

  it('civitai.com names a mature model not listed there neutrally', async () => {
    const version = await loadOn('civitai.com', null, { ...matureModel, sfwCoverImageId: null });
    expect(version.model.name).toBe(NEUTRAL_MODEL_NAME);
    expect(version.description).toBeNull();
  });

  describe('the version text under a neutral name, as the model page numbers it', () => {
    const PUBLISHED = { status: 'Published', publishedAt: null };
    const unlisted = {
      ...matureModel,
      sfwCoverImageId: null,
      // Display order: the newest first. The draft is not on the page, so this version is V2.
      modelVersions: [
        { id: 3369670, ...PUBLISHED },
        { id: versionRow.id, ...PUBLISHED },
        { id: 3369671, status: 'Draft', publishedAt: null },
        { id: 3369668, ...PUBLISHED },
      ],
    };
    const redVersion = {
      ...versionRow,
      name: 'Red version',
      trainedWords: ['red trigger'],
      trainingDetails: {
        type: 'Character',
        samplePrompts: ['red sample prompt'],
        negativePrompt: 'red negative',
      },
      files: [
        {
          id: 1,
          name: 'red-file.safetensors',
          overrideName: 'red-override.safetensors',
          type: 'Model',
          visibility: 'Public',
        },
      ],
    };
    const loadVersion = (host: string, user: object | null, model: object) => {
      mockGetVersionById.mockImplementation(async ({ select }) =>
        project({ ...redVersion, model }, select)
      );
      return getModelVersionHandler({
        input: { id: versionRow.id, withFiles: true },
        ctx: { user, features: {}, req: { headers: { host } } },
      } as never);
    };

    it('civitai.com serves it as the model page does', async () => {
      const version = await loadVersion('civitai.com', null, unlisted);
      expect(version.name).toBe('V2');
      expect(version.trainedWords).toEqual([]);
      expect(version.trainingDetails).toMatchObject({
        type: 'Character',
        samplePrompts: [],
        negativePrompt: undefined,
      });
      expect(version.files).toEqual([
        expect.objectContaining({ name: 'LoRA.safetensors', overrideName: null }),
      ]);
    });

    it('a viewer the model is listed for gets the version text as stored, without the custom file name', async () => {
      const version = await loadVersion('civitai.com', null, {
        ...unlisted,
        sfwCoverImageId: 5,
      });
      expect(version.name).toBe('Red version');
      expect(version.trainedWords).toEqual(['red trigger']);
      expect(version.files[0]).toMatchObject({
        name: 'red-file.safetensors',
        overrideName: null,
      });
    });

    it('control: the owner keeps the stored text, since this seeds the editor', async () => {
      const version = await loadVersion('civitai.com', { id: OWNER_ID }, unlisted);
      expect(version.name).toBe('Red version');
      expect(version.trainingDetails).toMatchObject({ samplePrompts: ['red sample prompt'] });
      expect(version.files[0].overrideName).toBe('red-override.safetensors');
    });
  });
});
