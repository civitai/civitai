import { NEUTRAL_MODEL_NAME } from '~/shared/utils/model-sfw-face';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import type * as HotReads3 from '@civitai/db-queries/hot-reads-3';
import type * as Caches from '~/server/redis/caches';
import type * as CoverageSource from '~/server/services/generation/coverage-source';
import type * as GenerationService from '~/server/services/generation/generation.service';
import type * as ModelService from '~/server/services/model.service';
import type * as SystemCache from '~/server/services/system-cache';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { ApiKeyType, ModelStatus } from '~/shared/utils/prisma/enums';
import { installUserCosmeticCacheFake } from '~/test-utils/userCosmeticCacheFake';
import { setProfanityListReaderForTests } from '~/server/services/profanity-list.service';
// A .com title shows only against the managed list version it was stamped under.
const LIST = 'list-v1';
setProfanityListReaderForTests({
  read: async () => ({ blocked: null, allowed: null, source: 'managed', version: LIST }),
});
afterAll(() => setProfanityListReaderForTests());

// As in production: civitai.red is both the blue and the red domain.
vi.stubEnv('SERVER_DOMAIN_GREEN', 'civitai.com');
vi.stubEnv('SERVER_DOMAIN_GREEN_ALIASES', '');
vi.stubEnv('SERVER_DOMAIN_BLUE', 'civitai.red');
vi.stubEnv('SERVER_DOMAIN_BLUE_ALIASES', '');
vi.stubEnv('SERVER_DOMAIN_RED', 'civitai.red');
vi.stubEnv('SERVER_DOMAIN_RED_ALIASES', '');

const { getModel } = vi.hoisted(() => ({ getModel: vi.fn() }));

// The Kysely reads the handler makes after the model row: no posts, no suggested resources, no
// owner settings. Their rows, against a real database, are pinned in
// src/server/services/__tests__/hot-reads-3.kysely-parity.test.ts.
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
  // Every version is public, so no access read reaches the database.
  modelVersionAccessCache: {
    fetch: vi.fn(async (ids: number[]) =>
      Object.fromEntries(
        ids.map((id) => [id, { entityId: id, userId: 10, availability: 'Public' }])
      )
    ),
  },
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

const { getModelHandler } = await import('~/server/controllers/model.controller');

/**
 * On civitai.com the model page shows a model's .com title and description to every viewer, its
 * owner and moderators included. Only the editor's read keeps the stored .red pair, and only for
 * someone allowed to edit.
 */

const OWNER = 10;
const owner = { id: OWNER, isModerator: false };
const moderator = { id: 20, isModerator: true };
const stranger = { id: 30, isModerator: false };
// `canViewNsfw` off is civitai.com.
const COM = { canViewNsfw: false };
const RED = { canViewNsfw: true };

beforeEach(() => {
  vi.clearAllMocks();
  dbMock.dbRead.modelFile.findMany.mockResolvedValue([
    {
      id: 77,
      modelVersionId: 900,
      name: 'red-linked-file.safetensors',
      sizeKB: 1,
      type: 'VAE',
      metadata: null,
    },
  ] as never);
  installUserCosmeticCacheFake({ userCosmetics: [], cosmetics: [], profilePictures: [] });
  getModel.mockResolvedValue({
    id: 1,
    name: 'Red title',
    description: '<p>Red description</p>',
    sfwName: 'Com title',
    sfwDescription: '<p>Com description</p>',
    poi: false,
    minor: false,
    nsfw: false,
    nsfwLevel: 1,
    status: ModelStatus.Published,
    meta: null,
    metrics: [],
    modelVersions: [],
    user: { id: OWNER, image: null, username: 'owner', deletedAt: null },
  });
});

const SCOPED_KEY = {
  apiKeyId: 1,
  apiKeyType: ApiKeyType.User,
  subject: { type: 'apiKey', id: 1 },
  tokenScope: TokenScope.ModelsRead,
};

const get = (user: object | undefined, features: object, forEditor?: boolean, credential = {}) =>
  getModelHandler({
    input: { id: 1, forEditor },
    ctx: { user, features, req: { headers: { host: 'example.test' } }, ...credential },
  } as never);

describe('model.getById .com face', () => {
  it.each([
    ['owner', owner],
    ['moderator', moderator],
    ['non-owner', stranger],
    ['signed-out viewer', undefined],
  ])('the .com page shows the .com face to the %s', async (_, user) => {
    const model = await get(user, COM);
    expect(model.name).toBe('Com title');
    expect(model.description).toBe('<p>Com description</p>');
  });

  it.each([
    ['owner', owner],
    ['moderator', moderator],
  ])('the editor read gives the %s the stored .red pair and the .com pair', async (_, user) => {
    const model = await get(user, COM, true);
    expect(model.name).toBe('Red title');
    expect(model.description).toBe('<p>Red description</p>');
    expect(model.sfwName).toBe('Com title');
    expect(model.sfwDescription).toBe('<p>Com description</p>');
  });

  it('the editor read gives the owner on a scoped key nothing new', async () => {
    const model = await get(owner, COM, true, SCOPED_KEY);
    expect(model.name).toBe('Com title');
    expect(model.sfwName).toBeNull();
  });

  it('the editor read gives a non-owner nothing new', async () => {
    const model = await get(stranger, COM, true);
    expect(model.name).toBe('Com title');
    expect(model.description).toBe('<p>Com description</p>');
    expect(model.sfwName).toBeNull();
    expect(model.sfwDescription).toBeNull();
  });

  it.each([
    ['owner', owner, 'detected', false],
    ['moderator', moderator, 'detected', true],
    ['non-owner', stranger, null, false],
    ['signed-out viewer', undefined, null, false],
  ])(
    'the listing re-check removal reaches the %s only as it should',
    async (_, user, told, seesRecord) => {
      const comFaceRemoved = {
        at: '2026-11-05T00:00:00.000Z',
        sfwCoverImageId: 5,
        reason: 'detected',
        detail: 'CHECK-REASON-TEXT',
      };
      const stored = await getModel();
      getModel.mockResolvedValue({ ...stored, meta: { comFaceRemoved } });

      const model = await get(user, COM);

      expect(model.comFaceRemoved).toBe(told);
      // The check's reason is for moderators only; the owner is told which fields were read.
      if (!seesRecord) expect(JSON.stringify(model)).not.toContain('CHECK-REASON-TEXT');
      expect((model.meta as Record<string, unknown> | null)?.comFaceRemoved).toEqual(
        seesRecord ? comFaceRemoved : undefined
      );
    }
  );

  it('civitai.red keeps the .red face for an owner who browses mature content', async () => {
    const model = await get({ ...owner, showNsfw: true, browsingLevel: 31 }, RED);
    expect(model.name).toBe('Red title');
  });
});

/**
 * The model page's title and description by host (docs/features/model-com-face.md). On .com a
 * mature model shows only its .com pair while that pair lists it there, else a neutral name, never
 * the .red text. On .red a viewer with no mature levels (signed out included) gets a mature model's
 * .com pair, or the neutral name when it has none. Only a signed-out page keeps the .red pair in its
 * link-preview tags.
 */

const RED_TITLE = 'Red title';
const RED_DESCRIPTION = '<p>Red description</p>';
const COM_TITLE = 'Com title';
const NEUTRAL = NEUTRAL_MODEL_NAME;

const base = {
  id: 1,
  name: RED_TITLE,
  description: RED_DESCRIPTION,
  type: 'LORA',
  sfwName: COM_TITLE,
  sfwDescription: '<p>Com description</p>',
  sfwCoverImageId: null as number | null,
  poi: false,
  minor: false,
  nsfw: false,
  nsfwLevel: 1,
  status: ModelStatus.Published,
  meta: null as unknown,
  metrics: [],
  modelVersions: [],
  user: { id: OWNER, image: null, username: 'owner', deletedAt: null },
};
// Mature, its .com pair set but no .com cover: not listed on .com.
// Mature and held by the listing intent check's lock, so it keeps the neutral name.
const matureNoCover = {
  ...base,
  nsfw: true,
  nsfwLevel: 28,
  meta: { systemNsfwLock: { source: 'com-face-intent', at: '2026-01-01T00:00:00Z' } } as unknown,
};
// Mature with nothing holding its title back.
const matureClean = {
  ...base,
  nsfw: true,
  nsfwLevel: 28,
  meta: { comTitleChecked: { name: RED_TITLE, list: LIST } },
};
// Mature and listed on .com: a .com cover, and the safe bit it puts in the level.
const matureListed = { ...matureNoCover, nsfwLevel: 29, sfwCoverImageId: 5 };
const matureRemoved = {
  ...matureNoCover,
  meta: {
    comFaceRemoved: { at: '2026-11-05T00:00:00.000Z', sfwCoverImageId: 5, reason: 'detected' },
  },
};
const matureNoComText = { ...matureNoCover, sfwName: null, sfwDescription: null };

const getByHost = (
  model: object,
  host: string,
  features: object,
  user?: object,
  forEditor?: boolean
) => {
  getModel.mockResolvedValue(model);
  return getModelHandler({
    input: { id: 1, forEditor },
    ctx: { user, features, req: { headers: { host } } },
  } as never);
};

// Signed in on .red, browsing mature content.
const matureViewer = { ...stranger, showNsfw: true, browsingLevel: 31 };

describe('model.getById face by host, signed out', () => {
  it.each([
    ['without a .com cover', matureNoCover],
    ['with a .com cover', matureListed],
  ])(
    'civitai.red shows a mature model %s its .com pair, and its .red pair to link previews',
    async (_, model) => {
      const shown = await getByHost(model, 'civitai.red', RED);
      expect(shown.name).toBe(COM_TITLE);
      expect(shown.description).toBe('<p>Com description</p>');
      // The preview pair is meta text only: the raw .red description never reaches this viewer.
      expect(shown.linkPreview).toEqual({
        face: 'own',
        name: RED_TITLE,
        description: 'Red description',
      });
      expect(JSON.stringify(shown)).not.toContain(RED_DESCRIPTION);
    }
  );

  it('civitai.red cuts a long .red description to meta length, with no HTML', async () => {
    const long = `<p>${'<b>word</b> '.repeat(80)}</p>`;
    const shown = await getByHost({ ...matureNoCover, description: long }, 'civitai.red', RED);
    expect(shown.linkPreview?.description).toBe(`${Array(30).fill('word').join(' ')}...`);
    expect(JSON.stringify(shown)).not.toContain('<b>word</b>');
  });

  it('civitai.red gives a signed-in viewer with mature content off the .com pair, with no .red preview', async () => {
    const sfwViewer = { ...stranger, showNsfw: false, browsingLevel: 1 };
    const shown = await getByHost(matureListed, 'civitai.red', RED, sfwViewer);
    expect(shown.name).toBe(COM_TITLE);
    expect(shown.description).toBe('<p>Com description</p>');
    expect(shown.linkPreview).toBeNull();
    expect(JSON.stringify(shown)).not.toContain(RED_TITLE);
  });

  it.each([
    ['signed out', undefined],
    ['signed in with mature content off', { ...stranger, showNsfw: false, browsingLevel: 1 }],
  ])(
    'civitai.red names a mature model the re-check took off .com neutrally to a viewer %s',
    async (_, user) => {
      const shown = await getByHost(matureRemoved, 'civitai.red', RED, user);
      expect(shown.name).toBe(NEUTRAL);
      expect(shown.description).toBeNull();
      expect(shown.servedFace).toBe('neutral');
    }
  );

  it('civitai.red shows a mature model the re-check took off .com its .red pair to a viewer browsing mature content', async () => {
    const shown = await getByHost(matureRemoved, 'civitai.red', RED, matureViewer);
    expect(shown.name).toBe(RED_TITLE);
    expect(shown.servedFace).toBe('own');
  });

  it('civitai.red shows a mature model its .red pair to a viewer browsing mature content', async () => {
    const shown = await getByHost(matureListed, 'civitai.red', RED, matureViewer);
    expect(shown.name).toBe(RED_TITLE);
    expect(shown.description).toBe(RED_DESCRIPTION);
    expect(shown.linkPreview).toBeNull();
  });

  it('civitai.red names a mature model without .com text neutrally to a signed-out viewer, and its link previews keep the .red pair', async () => {
    const shown = await getByHost(matureNoComText, 'civitai.red', RED);
    expect(shown.name).toBe(NEUTRAL);
    expect(shown.description).toBeNull();
    expect(shown.linkPreview).toEqual({
      face: 'own',
      name: RED_TITLE,
      description: 'Red description',
    });
    expect(JSON.stringify(shown)).not.toContain(RED_DESCRIPTION);
  });

  it('civitai.red names a mature model without .com text neutrally to a signed-in viewer with mature content off, with no .red text anywhere', async () => {
    const sfwViewer = { ...stranger, showNsfw: false, browsingLevel: 1 };
    const shown = await getByHost(matureNoComText, 'civitai.red', RED, sfwViewer);
    expect(shown.name).toBe(NEUTRAL);
    expect(shown.linkPreview).toBeNull();
    expect(JSON.stringify(shown)).not.toContain(RED_TITLE);
    expect(JSON.stringify(shown)).not.toContain('Red description');
  });

  it('civitai.red shows a mature model without .com text its .red pair to a viewer browsing mature content', async () => {
    const shown = await getByHost(matureNoComText, 'civitai.red', RED, matureViewer);
    expect(shown.name).toBe(RED_TITLE);
    expect(shown.description).toBe(RED_DESCRIPTION);
    expect(shown.linkPreview).toBeNull();
  });

  it("the owner's editor read on civitai.red keeps the stored .red pair", async () => {
    const shown = await getByHost(matureListed, 'civitai.red', RED, owner, true);
    expect(shown.name).toBe(RED_TITLE);
  });

  describe('titleHidden (the model page tells the viewer why the title is neutral)', () => {
    const sfwViewer = { ...stranger, showNsfw: false, browsingLevel: 1 };

    it.each([
      ['signed out', undefined],
      ['signed in with mature content off', sfwViewer],
    ])('is true when a %s viewer is served the neutral name', async (_, user) => {
      const shown = await getByHost(matureNoComText, 'civitai.red', RED, user);
      expect(shown.servedFace).toBe('neutral');
      expect(shown.titleHidden).toBe(true);
    });

    it.each([
      ['the .com face', matureListed, undefined],
      ['the own face (viewer browses mature)', matureListed, matureViewer],
      ['the own face of a non-mature model', base, undefined],
    ])('is false on civitai.red when the viewer is served %s', async (_, model, user) => {
      const shown = await getByHost(model, 'civitai.red', RED, user);
      expect(shown.titleHidden).toBe(false);
    });

    it("is false on the owner's editor read", async () => {
      const shown = await getByHost(matureNoComText, 'civitai.red', RED, owner, true);
      expect(shown.titleHidden).toBe(false);
    });

    it('is true on civitai.com too, but the viewer cannot reveal the title there', async () => {
      const shown = await getByHost(matureNoCover, 'civitai.com', COM);
      expect(shown.servedFace).toBe('neutral');
      expect(shown.titleHidden).toBe(true);
      expect(shown.titleHiddenCanReveal).toBe(false);
    });

    it('control: civitai.red viewers can reveal it', async () => {
      const shown = await getByHost(matureNoComText, 'civitai.red', RED);
      expect(shown.titleHiddenCanReveal).toBe(true);
    });

    it('is false on civitai.com when the .com face is served', async () => {
      const shown = await getByHost(matureListed, 'civitai.com', COM);
      expect(shown.titleHidden).toBe(false);
    });
  });

  it('civitai.com link previews never get the .red pair', async () => {
    for (const model of [matureNoCover, matureListed, matureRemoved, matureNoComText]) {
      const shown = await getByHost(model, 'civitai.com', COM);
      expect(shown.linkPreview).toBeNull();
      expect(JSON.stringify(shown)).not.toContain(RED_TITLE);
    }
  });

  it.each([
    ['without a .com cover', matureNoCover],
    ['taken off .com by the re-check', matureRemoved],
    ['without any .com text', matureNoComText],
  ])('civitai.com shows a mature model %s a neutral name only', async (_, model) => {
    const shown = await getByHost(model, 'civitai.com', COM);
    expect(shown.name).toBe(NEUTRAL);
    expect(shown.description).toBeNull();
    expect(JSON.stringify(shown)).not.toContain(RED_TITLE);
    expect(JSON.stringify(shown)).not.toContain('Red description');
  });

  // Policy: docs/features/model-com-face.md.
  it('civitai.com shows the stored title, and no description, of a mature model nothing holds back', async () => {
    const shown = await getByHost(matureClean, 'civitai.com', COM);
    expect(shown.name).toBe(RED_TITLE);
    expect(shown.description).toBeNull();
    expect(shown.titleHidden).toBe(false);
    expect(JSON.stringify(shown)).not.toContain('Red description');
  });

  it('civitai.com shows a mature model listed there its .com pair', async () => {
    const shown = await getByHost(matureListed, 'civitai.com', COM);
    expect(shown.name).toBe(COM_TITLE);
    expect(shown.description).toBe('<p>Com description</p>');
  });

  it('an unknown host gets the .com answer for a mature model', async () => {
    const shown = await getByHost(matureNoCover, 'example.test', RED);
    expect(shown.name).toBe(NEUTRAL);
  });

  it.each([
    ['civitai.com', COM],
    ['civitai.red', RED],
  ])('a non-mature model with a .com pair shows it on %s, as before', async (host, features) => {
    const shown = await getByHost(base, host, features);
    expect(shown.name).toBe(COM_TITLE);
  });

  it('a non-mature model with no .com pair shows its own on civitai.com, as before', async () => {
    const shown = await getByHost(
      { ...base, sfwName: null, sfwDescription: null },
      'civitai.com',
      COM
    );
    expect(shown.name).toBe(RED_TITLE);
  });

  it("the owner's editor read on civitai.com keeps the stored .red pair", async () => {
    const shown = await getByHost(matureNoCover, 'civitai.com', COM, owner, true);
    expect(shown.name).toBe(RED_TITLE);
    expect(shown.sfwName).toBe(COM_TITLE);
  });

  describe('version notes', () => {
    const VERSION_NOTES = '<p>Red version notes</p>';
    const withVersion = (model: typeof base) => ({
      ...model,
      modelVersions: [
        {
          id: 2,
          name: 'v1',
          description: VERSION_NOTES,
          status: ModelStatus.Published,
          availability: 'Public',
          files: [],
          recommendedResources: [],
          metrics: [],
          meta: null,
        },
      ],
    });
    const notes = async (model: typeof base, host: string, features: object, user?: object) =>
      (await getByHost(withVersion(model), host, features, user)).modelVersions[0]?.description;

    it('are kept on civitai.red for a viewer browsing mature content', async () => {
      expect(await notes(matureNoCover, 'civitai.red', RED, matureViewer)).toBe(VERSION_NOTES);
    });

    it('are dropped on civitai.red for a signed-out viewer, who gets the .com pair', async () => {
      expect(await notes(matureNoCover, 'civitai.red', RED)).toBeNull();
    });

    it('are dropped on civitai.com for a mature model named neutrally', async () => {
      expect(await notes(matureNoCover, 'civitai.com', COM)).toBeNull();
    });
  });

  describe('version text under a neutral name', () => {
    const version = (id: number, name: string) => ({
      id,
      name,
      description: null,
      trainedWords: ['red trigger word'],
      trainingDetails: {
        type: 'Character',
        samplePrompts: ['red sample prompt'],
        samplesOverrides: [{ lyrics: 'red sample lyrics', duration: 30 }],
        negativePrompt: 'red negative prompt',
        continueFromEpoch: {
          air: 'urn:air:x',
          epochNumber: 2,
          sourceModelVersionId: 1,
          sourceVersionName: 'red source version',
        },
      },
      status: ModelStatus.Published,
      availability: 'Public',
      usageControl: 'Download',
      publishedAt: new Date('2026-01-01'),
      files: [
        {
          id: id * 10,
          name: 'red-file-name.safetensors',
          overrideName: 'red-override-name.safetensors',
          type: 'Model',
          visibility: 'Public',
          metadata: {},
          hashes: [],
        },
        {
          id: id * 10 + 1,
          name: 'red-vae-file.pt',
          overrideName: null,
          type: 'VAE',
          visibility: 'Public',
          metadata: {},
          hashes: [],
        },
        {
          id: id * 10 + 2,
          name: 'red-config-file',
          overrideName: null,
          type: 'Config',
          visibility: 'Public',
          metadata: {},
          hashes: [],
        },
      ],
      recommendedResources: [
        {
          id: id * 100,
          resource: { id: 900 },
          settings: {
            isLinkedComponent: true,
            componentType: 'VAE',
            modelId: 900,
            modelName: 'Red other model',
            versionName: 'Red other version',
            fileId: 77,
            fileName: 'red-settings-file.safetensors',
            isRequired: false,
          },
        },
      ],
      metrics: [],
      meta: null,
    });
    // In display order, as the model select orders them.
    const withVersions = (model: typeof base | typeof matureNoComText) => ({
      ...model,
      modelVersions: [version(3, 'Red newest version'), version(2, 'Red oldest version')],
    });
    const versionsOf = async (model: typeof base, host: string, features: object, user?: object) =>
      (await getByHost(withVersions(model), host, features, user)).modelVersions;

    it('numbers the versions from the last shown, keeping their ids and order', async () => {
      const versions = await versionsOf(matureNoCover, 'civitai.com', COM);
      expect(versions.map((v) => [v.id, v.name])).toEqual([
        [3, 'V2'],
        [2, 'V1'],
      ]);
    });

    it('drops the trigger words', async () => {
      const versions = await versionsOf(matureNoCover, 'civitai.com', COM);
      expect(versions.map((v) => v.trainedWords)).toEqual([[], []]);
    });

    it('names files by type and extension only, keeping what a download resolves by', async () => {
      const [neutral] = await versionsOf(matureNoCover, 'civitai.com', COM);
      const [own] = await versionsOf(matureNoCover, 'civitai.red', RED, matureViewer);
      expect(neutral.files.map((file) => [file.id, file.name, file.overrideName])).toEqual(
        own.files.map((file) => [
          file.id,
          { Model: 'LoRA.safetensors', VAE: 'LoRA VAE.pt', Config: 'LoRA Config' }[file.type],
          null,
        ])
      );
      // Downloads resolve by version and file id; everything but the names is as stored.
      neutral.files.forEach((file, i) =>
        expect({
          ...file,
          name: own.files[i].name,
          overrideName: own.files[i].overrideName,
        }).toEqual(own.files[i])
      );
    });

    it('drops the sample prompts', async () => {
      const [neutral] = await versionsOf(matureNoCover, 'civitai.com', COM);
      expect(neutral.trainingDetails).toMatchObject({ type: 'Character', samplePrompts: [] });
      expect(neutral.trainingDetails?.negativePrompt).toBeUndefined();
    });

    it('names every linked component neutrally, whichever model it points at', async () => {
      const [neutral] = await versionsOf(matureNoCover, 'civitai.com', COM);
      expect(neutral.linkedComponents).toEqual([
        expect.objectContaining({
          modelId: 900,
          modelName: 'VAE',
          versionName: 'VAE',
          fileId: 77,
          fileName: 'VAE.safetensors',
        }),
      ]);
    });

    // The title face shows the stored title and serves the rest as the neutral one does.
    it('serves the same version text under the title face as under the neutral name', async () => {
      const title = await versionsOf(matureClean, 'civitai.com', COM);
      const neutral = await versionsOf(matureNoCover, 'civitai.com', COM);
      expect(title.map((v) => v.name)).toEqual(neutral.map((v) => v.name));
      expect(title.map((v) => v.trainedWords)).toEqual([[], []]);
      expect(title.map((v) => v.description ?? null)).toEqual(
        neutral.map((v) => v.description ?? null)
      );
      expect(title[0].files.map((f) => f.name)).toEqual(neutral[0].files.map((f) => f.name));
      expect(title[0].trainingDetails).toMatchObject({ samplePrompts: [] });
      expect(title[0].linkedComponents).toEqual(neutral[0].linkedComponents);
      expect(JSON.stringify(title)).not.toContain('red trigger word');
    });

    it('names a linked component as its own model is served, under any face of this one', async () => {
      // The linked model is mature, with no .com cover.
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
      dbMock.dbRead.modelVersion.findMany.mockResolvedValueOnce([
        { id: 900, modelId: 900 },
      ] as never);
      const [version] = await versionsOf(matureListed, 'civitai.com', COM);
      expect(version.name).toBe('Red newest version');
      expect(version.linkedComponents).toEqual([
        expect.objectContaining({
          modelId: 900,
          modelName: NEUTRAL_MODEL_NAME,
          versionName: 'V1',
          fileName: 'VAE.safetensors',
        }),
      ]);
    });

    it('leaves no stored version text anywhere in the payload', async () => {
      for (const [model, host, features, user] of [
        [matureNoCover, 'civitai.com', COM, undefined],
        [matureNoComText, 'civitai.red', RED, undefined],
      ] as const) {
        const shown = JSON.stringify(await getByHost(withVersions(model), host, features, user));
        for (const stored of [
          'Red newest version',
          'Red oldest version',
          'red trigger word',
          'red-file-name',
          'red-override-name',
          'red-vae-file',
          'red-config-file',
          'red sample prompt',
          'red sample lyrics',
          'red negative prompt',
          'red source version',
          'Red other model',
          'Red other version',
          'red-linked-file',
          'red-settings-file',
        ])
          expect(shown).not.toContain(stored);
      }
    });

    it.each([
      ['the .com pair on civitai.com', matureListed, 'civitai.com', COM, undefined, null],
      ['the .com pair on civitai.red', matureNoCover, 'civitai.red', RED, undefined, null],
      [
        'the .red pair',
        matureNoCover,
        'civitai.red',
        RED,
        matureViewer,
        'red-override-name.safetensors',
      ],
    ])(
      'keeps every stored version field for a viewer shown %s, and the custom file name with the .red pair only',
      async (_, model, host, features, user, overrideName) => {
        const versions = await versionsOf(model, host, features, user);
        expect(versions.map((v) => v.name)).toEqual(['Red newest version', 'Red oldest version']);
        expect(versions[0].trainedWords).toEqual(['red trigger word']);
        expect(versions[0].files[0].name).toBe('red-file-name.safetensors');
        expect(versions.flatMap((v) => v.files.map((file) => file.overrideName))).toEqual([
          overrideName,
          null,
          null,
          overrideName,
          null,
          null,
        ]);
        expect(versions[0].trainingDetails).toMatchObject({
          samplePrompts: ['red sample prompt'],
          samplesOverrides: [{ lyrics: 'red sample lyrics', duration: 30 }],
          negativePrompt: 'red negative prompt',
        });
        expect(versions[0].linkedComponents[0]).toMatchObject({
          modelName: 'Red other model',
          versionName: 'Red other version',
          fileName: 'red-linked-file.safetensors',
        });
      }
    );
  });
});
