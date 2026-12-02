import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as HotReads3 from '@civitai/db-queries/hot-reads-3';
import type * as Caches from '~/server/redis/caches';
import type * as CoverageSource from '~/server/services/generation/coverage-source';
import type * as GenerationService from '~/server/services/generation/generation.service';
import type * as ModelService from '~/server/services/model.service';
import type * as SystemCache from '~/server/services/system-cache';
import { ModelStatus } from '~/shared/utils/prisma/enums';
import { installUserCosmeticCacheFake } from '~/test-utils/userCosmeticCacheFake';

// As in production: civitai.red is both the blue and the red domain.
vi.stubEnv('SERVER_DOMAIN_GREEN', 'civitai.com');
vi.stubEnv('SERVER_DOMAIN_GREEN_ALIASES', '');
vi.stubEnv('SERVER_DOMAIN_BLUE', 'civitai.red');
vi.stubEnv('SERVER_DOMAIN_BLUE_ALIASES', '');
vi.stubEnv('SERVER_DOMAIN_RED', 'civitai.red');
vi.stubEnv('SERVER_DOMAIN_RED_ALIASES', '');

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

const { getModelHandler } = await import('~/server/controllers/model.controller');

/**
 * The model page's title and description (and so its `<head>`) by host, for a signed-out
 * visitor. A mature model shows its own .red pair on .red, and on .com only its .com pair while
 * that pair lists it there; otherwise .com gets a neutral name, never the .red text.
 */

const OWNER = 10;
const RED_TITLE = 'Red title';
const RED_DESCRIPTION = '<p>Red description</p>';
const COM_TITLE = 'Com title';
const NEUTRAL = 'LoRA on Civitai';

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
const matureNoCover = { ...base, nsfw: true, nsfwLevel: 28 };
// Mature and listed on .com: a .com cover, and the safe bit it puts in the level.
const matureListed = { ...matureNoCover, nsfwLevel: 29, sfwCoverImageId: 5 };
const matureRemoved = {
  ...matureNoCover,
  meta: {
    comFaceRemoved: { at: '2026-11-05T00:00:00.000Z', sfwCoverImageId: 5, reason: 'detected' },
  },
};
const matureNoComText = { ...matureNoCover, sfwName: null, sfwDescription: null };

const COM = { canViewNsfw: false };
const RED = { canViewNsfw: true };

const get = (model: object, host: string, features: object, user?: object, forEditor?: boolean) => {
  getModel.mockResolvedValue(model);
  return getModelHandler({
    input: { id: 1, forEditor },
    ctx: { user, features, req: { headers: { host } } },
  } as never);
};

beforeEach(() => {
  vi.clearAllMocks();
  installUserCosmeticCacheFake({ userCosmetics: [], cosmetics: [], profilePictures: [] });
});

describe('model.getById face by host, signed out', () => {
  it.each([
    ['without a .com cover', matureNoCover],
    ['with a .com cover', matureListed],
    ['taken off .com by the re-check', matureRemoved],
  ])('civitai.red shows a mature model %s its own .red pair', async (_, model) => {
    const shown = await get(model, 'civitai.red', RED);
    expect(shown.name).toBe(RED_TITLE);
    expect(shown.description).toBe(RED_DESCRIPTION);
  });

  it.each([
    ['without a .com cover', matureNoCover],
    ['taken off .com by the re-check', matureRemoved],
    ['without any .com text', matureNoComText],
  ])('civitai.com shows a mature model %s a neutral name only', async (_, model) => {
    const shown = await get(model, 'civitai.com', COM);
    expect(shown.name).toBe(NEUTRAL);
    expect(shown.description).toBeNull();
    expect(JSON.stringify(shown)).not.toContain(RED_TITLE);
    expect(JSON.stringify(shown)).not.toContain('Red description');
  });

  it('civitai.com shows a mature model listed there its .com pair', async () => {
    const shown = await get(matureListed, 'civitai.com', COM);
    expect(shown.name).toBe(COM_TITLE);
    expect(shown.description).toBe('<p>Com description</p>');
  });

  it('an unknown host gets the .com answer for a mature model', async () => {
    const shown = await get(matureNoCover, 'example.test', RED);
    expect(shown.name).toBe(NEUTRAL);
  });

  it.each([
    ['civitai.com', COM],
    ['civitai.red', RED],
  ])('a non-mature model with a .com pair shows it on %s, as before', async (host, features) => {
    const shown = await get(base, host, features);
    expect(shown.name).toBe(COM_TITLE);
  });

  it('a non-mature model with no .com pair shows its own on civitai.com, as before', async () => {
    const shown = await get({ ...base, sfwName: null, sfwDescription: null }, 'civitai.com', COM);
    expect(shown.name).toBe(RED_TITLE);
  });

  it("the owner's editor read on civitai.com keeps the stored .red pair", async () => {
    const owner = { id: OWNER, isModerator: false };
    const shown = await get(matureNoCover, 'civitai.com', COM, owner, true);
    expect(shown.name).toBe(RED_TITLE);
    expect(shown.sfwName).toBe(COM_TITLE);
  });
});
