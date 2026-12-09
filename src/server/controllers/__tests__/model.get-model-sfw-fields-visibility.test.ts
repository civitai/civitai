import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as HotReads3 from '@civitai/db-queries/hot-reads-3';
import type * as FliptClient from '~/server/flipt/client';
import type * as Caches from '~/server/redis/caches';
import type * as CoverageSource from '~/server/services/generation/coverage-source';
import type * as GenerationService from '~/server/services/generation/generation.service';
import type * as ModelService from '~/server/services/model.service';
import type * as SystemCache from '~/server/services/system-cache';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { ModelStatus } from '~/shared/utils/prisma/enums';
import { installUserCosmeticCacheFake } from '~/test-utils/userCosmeticCacheFake';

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
// The description filter applies: the raw flag is off.
vi.mock('~/server/flipt/client', async (importOriginal) => ({
  ...(await importOriginal<typeof FliptClient>()),
  isFlipt: vi.fn(async () => false),
}));

const { getModelHandler } = await import('~/server/controllers/model.controller');

const OWNER = 10;
const owner = { id: OWNER, isModerator: false, showNsfw: true, browsingLevel: 31 };
const moderator = { id: 20, isModerator: true, showNsfw: true, browsingLevel: 31 };
const stranger = { id: 30, isModerator: false, showNsfw: true, browsingLevel: 31 };

const storedModel = () => ({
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

beforeEach(() => {
  vi.clearAllMocks();
  installUserCosmeticCacheFake({ userCosmetics: [], cosmetics: [], profilePictures: [] });
  getModel.mockResolvedValue(storedModel());
});

const get = (user: object | undefined, canViewNsfw: boolean) =>
  getModelHandler({ input: { id: 1 }, ctx: { user, features: { canViewNsfw } } } as never);

describe('model.getById stored .com pair', () => {
  it.each([
    ['non-owner', stranger],
    ['signed-out viewer', undefined],
  ])('is never sent to a %s, on either site', async (_, user) => {
    for (const canViewNsfw of [true, false]) {
      const model = await get(user, canViewNsfw);
      expect(model.sfwName).toBeNull();
      expect(model.sfwDescription).toBeNull();
    }
  });

  it.each([
    ['owner', owner],
    ['moderator', moderator],
  ])('is sent to the %s on either site', async (_, user) => {
    for (const canViewNsfw of [true, false]) {
      const model = await get(user, canViewNsfw);
      expect(model.sfwName).toBe('Com title');
      expect(model.sfwDescription).toBe('<p>Com description</p>');
    }
  });
});

/**
 * The description's moderator view comes from the credential (`actsAsModerator`), never from
 * `ctx.user.isModerator`: a moderator on a scoped key is served what a reader is.
 */
describe('model.getById description for a moderator', () => {
  const getAs = (subject?: unknown) => {
    dbMock.dbRead.$queryRaw.mockResolvedValue([] as never);
    getModel.mockResolvedValue({
      ...storedModel(),
      sfwName: null,
      sfwDescription: null,
      description: '<p>Text</p><p><img src="https://example.com/cat.png"></p>',
    });
    return getModelHandler({
      input: { id: 1 },
      ctx: { user: moderator, subject, features: { canViewNsfw: true } },
    } as never);
  };

  it('🔴 on a scoped key is filtered as for a reader', async () => {
    const model = await getAs({ type: 'oauth' });
    expect(model.description).toContain('Text');
    expect(model.description).not.toContain('example.com');
  });

  it('on a session is the whole text (control)', async () => {
    expect((await getAs()).description).toContain('example.com');
  });
});
