import { TokenScope } from '~/shared/constants/token-scope.constants';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `generation.getGenerationData` is a publicProcedure keyed on an image id, so an
 * image with `hideMeta` set is only protected if the READ refuses. `hasMeta`
 * (`meta IS NOT NULL AND NOT hideMeta`) decides whether a remix button renders and
 * nothing more — a caller that skips the listing still gets a payload.
 *
 * This pins the refusal on the read: hidden prompt text is absent from the remix
 * params for everyone except the uploader and moderators, while the rest of the
 * payload (resources, seed, dimensions) still seeds a remix.
 */

import type * as ImageMediaVisibility from '~/server/utils/image-media-visibility';

vi.mock('~/server/redis/client', () => {
  const make = (): any => new Proxy(() => 'k', { get: () => make() });
  const keyProxy = make();
  return {
    redis: { packed: { get: vi.fn(), set: vi.fn(), mGet: vi.fn() }, get: vi.fn(), set: vi.fn() },
    sysRedis: { hGet: vi.fn() },
    REDIS_KEYS: keyProxy,
    REDIS_SYS_KEYS: keyProxy,
    REDIS_SUB_KEYS: keyProxy,
    withSysReadDeadline: vi.fn((p: Promise<unknown>) => p),
  };
});
vi.mock('~/server/redis/fail-open-log', () => ({ logSysRedisFailOpen: vi.fn() }));
vi.mock('~/server/clickhouse/client', () => ({ clickhouse: {} }));
vi.mock('~/server/db/db-lag-helpers', () => ({
  getDbWithoutLag: vi.fn(),
  getDbWithoutLagBatch: vi.fn(),
}));
vi.mock('~/server/search-index', () => ({ modelsSearchIndex: {} }));
vi.mock('~/server/services/common.service', () => ({ hasEntityAccess: vi.fn() }));
vi.mock('~/server/services/model-file.service', () => ({ getFilesForModelVersionCache: vi.fn() }));
vi.mock('~/server/redis/resource-data.redis', () => ({ resourceDataCache: {} }));
vi.mock('~/server/services/model.service', () => ({ getFeaturedModels: vi.fn() }));
vi.mock('~/server/services/model-version.service', () => ({
  getLinkedVaeIds: vi.fn(),
  bustMvCache: vi.fn(),
}));
vi.mock('~/server/services/image.service', () => ({ imagesForModelVersionsCache: {} }));
// Visibility is covered by image-generation-data-visibility.behavior.test.ts.
vi.mock('~/server/services/image-visibility.service', () => ({
  assertImageVisibleToViewer: vi.fn(async () => ({ userId: 555, nsfwLevel: 1, postId: null })),
}));
vi.mock('~/server/utils/image-media-visibility', async (importOriginal) => ({
  ...(await importOriginal<typeof ImageMediaVisibility>()),
  viewerCanSeeImageMedia: vi.fn(async () => true),
  viewerCanSeeSourceMedia: vi.fn(async () => true),
}));
vi.mock('~/server/services/generation/version-generation-state.service', () => ({
  getVisibleSystemWildcardSetIdsByVersionId: vi.fn(),
}));
vi.mock('~/server/utils/otel-helpers', () => ({
  withSpan: (_name: string, fn: () => unknown) => fn(),
}));

const findUnique = dbMock.dbRead.image.findUnique;
import { getGenerationData } from '~/server/services/generation/generation.service';
import type { SessionUser } from '~/types/session';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { assertImageVisibleToViewer } from '~/server/services/image-visibility.service';
import { throwNotFoundError } from '~/server/utils/errorHandling';
import { viewerCanSeeImageMedia } from '~/server/utils/image-media-visibility';

const OWNER_ID = 555;

const PROMPT = 'a very secret prompt';
const NEGATIVE_PROMPT = 'a very secret negative prompt';

const baseMeta = {
  prompt: PROMPT,
  negativePrompt: NEGATIVE_PROMPT,
  steps: 30,
  cfgScale: 7,
  seed: 12345,
  sampler: 'Euler a',
};

function mockImage(meta: Record<string, unknown>, hideMeta: boolean) {
  findUnique.mockResolvedValue({
    id: 1,
    type: 'image',
    url: 'some-url',
    meta,
    hideMeta,
    userId: OWNER_ID,
    height: 1024,
    width: 1024,
    createdAt: new Date('2026-01-01'),
  });
}

const getParams = async (user?: { id: number; isModerator: boolean }) => {
  const data = await getGenerationData({
    query: { type: 'image', id: 1, generation: false },
    site: 'com',
    user: user as SessionUser | undefined,
    mediaViewer: { user, features: {}, req: { headers: {} } } as never,
  });
  return data.params;
};

const owner = { id: OWNER_ID, isModerator: false };
const moderator = { id: 999, isModerator: true };
const otherUser = { id: 999, isModerator: false };

describe('getGenerationData - hidden prompt', () => {
  beforeEach(() => {
    findUnique.mockReset();
  });

  it('strips prompt and negativePrompt for an anonymous caller when hideMeta is set', async () => {
    mockImage(baseMeta, true);

    const params = await getParams();

    expect(params.prompt).toBeUndefined();
    expect(params.negativePrompt).toBeUndefined();
    expect(JSON.stringify(params)).not.toContain(PROMPT);
    expect(JSON.stringify(params)).not.toContain(NEGATIVE_PROMPT);
  });

  it('strips prompt and negativePrompt for a signed-in non-owner when hideMeta is set', async () => {
    mockImage(baseMeta, true);

    const params = await getParams(otherUser);

    expect(params.prompt).toBeUndefined();
    expect(params.negativePrompt).toBeUndefined();
  });

  it.each([
    ['its owner on a session', owner, {}, true],
    [
      'its owner on a full-access key',
      owner,
      {
        apiKeyId: 7,
        apiKeyType: 'User',
        subject: { type: 'apiKey', id: 7 },
        tokenScope: TokenScope.Full,
      },
      true,
    ],
    [
      'its owner on a scoped AI-services key',
      owner,
      {
        apiKeyId: 7,
        apiKeyType: 'User',
        subject: { type: 'apiKey', id: 7 },
        tokenScope: TokenScope.AIServicesRead,
      },
      false,
    ],
    ['a moderator', { id: 999, isModerator: true }, {}, true],
  ] as const)('a hideMeta prompt reaches %s', async (_, user, credential, sees) => {
    mockImage(baseMeta, true);
    const data = await getGenerationData({
      query: { type: 'image', id: 1, generation: false, withPreview: false },
      site: 'com',
      user: user as SessionUser,
      mediaViewer: { user, features: {}, req: { headers: {} }, ...credential } as never,
    });
    expect(data.params.prompt).toBe(sees ? PROMPT : undefined);
  });

  it('keeps the non-prompt params so the remix is still seeded', async () => {
    mockImage(baseMeta, true);

    const params = await getParams();

    expect(params.steps).toBe(30);
    expect(params.cfgScale).toBe(7);
    expect(params.seed).toBe(12345);
    expect(params.sampler).toBe('Euler a');
  });

  it('drops the raw comfy blob, which carries the prompt in its nodes', async () => {
    mockImage({ ...baseMeta, comfy: `{"prompt": {"6": {"inputs": {"text": "${PROMPT}"}}}}` }, true);

    const params = await getParams();

    expect(params.comfy).toBeUndefined();
    expect(JSON.stringify(params)).not.toContain(PROMPT);
  });

  it('drops unknown string fields whose key mentions prompt, but keeps non-string settings', async () => {
    mockImage(
      { ...baseMeta, positivePrompt: PROMPT, enablePromptEnhancer: true, promptStrength: 0.8 },
      true
    );

    const params = await getParams();

    expect(params.positivePrompt).toBeUndefined();
    expect(params.enablePromptEnhancer).toBe(true);
    expect(params.promptStrength).toBe(0.8);
  });

  it('returns the prompt to the uploader', async () => {
    mockImage(baseMeta, true);

    const params = await getParams(owner);

    expect(params.prompt).toBe(PROMPT);
    expect(params.negativePrompt).toBe(NEGATIVE_PROMPT);
  });

  it('returns the prompt to a moderator', async () => {
    mockImage(baseMeta, true);

    const params = await getParams(moderator);

    expect(params.prompt).toBe(PROMPT);
    expect(params.negativePrompt).toBe(NEGATIVE_PROMPT);
  });

  it('returns the prompt to anyone when hideMeta is not set', async () => {
    mockImage(baseMeta, false);

    const params = await getParams();

    expect(params.prompt).toBe(PROMPT);
    expect(params.negativePrompt).toBe(NEGATIVE_PROMPT);
  });
});

// The tRPC procedure and /api/generation/data both reach media through getGenerationData.
describe('getGenerationData - image visibility', () => {
  beforeEach(() => {
    findUnique.mockReset();
    vi.mocked(assertImageVisibleToViewer).mockReset();
  });

  it.each(['image', 'video'] as const)('checks the %s against the caller', async (type) => {
    mockImage(baseMeta, false);
    await getGenerationData({
      query: { type, id: 1, generation: false },
      site: 'com',
      user: otherUser as SessionUser,
      mediaViewer: { user: otherUser } as never,
    });
    expect(assertImageVisibleToViewer).toHaveBeenCalledTimes(1);
    expect(assertImageVisibleToViewer).toHaveBeenCalledWith({
      id: 1,
      userId: otherUser.id,
      isModerator: false,
      music: false,
    });
  });

  it('checks a signed-out caller as signed out', async () => {
    mockImage(baseMeta, false);
    await getParams();
    expect(assertImageVisibleToViewer).toHaveBeenCalledWith({
      id: 1,
      userId: undefined,
      isModerator: false,
      music: false,
    });
  });

  it('reads nothing when the caller may not see the image', async () => {
    mockImage(baseMeta, false);
    vi.mocked(assertImageVisibleToViewer).mockImplementation(async () => throwNotFoundError());
    await expect(getParams(otherUser)).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect(findUnique).not.toHaveBeenCalled();
  });
});

describe('getGenerationData - source media', () => {
  // On an orchestration host, so the remix mapper keeps it when it is allowed through.
  const SOURCE = 'https://orchestration-new.civitai.com/source.png';
  const mediaViewer = { user: undefined, features: {}, req: { headers: {} } } as never;
  const sourceMeta = {
    ...baseMeta,
    sourceImage: { url: SOURCE, width: 512, height: 512 },
    images: [{ url: SOURCE, width: 512, height: 512 }],
  };

  beforeEach(() => {
    findUnique.mockReset();
    vi.mocked(viewerCanSeeImageMedia).mockReset();
    vi.mocked(assertImageVisibleToViewer).mockReset();
    vi.mocked(assertImageVisibleToViewer).mockResolvedValue({
      userId: OWNER_ID,
      nsfwLevel: 4,
      postId: 3,
    });
  });

  const fetchData = () =>
    getGenerationData({
      query: { type: 'image', id: 1, generation: false },
      site: 'com',
      mediaViewer,
    });

  it('asks about the image it found, for the viewer it was given', async () => {
    mockImage(sourceMeta, false);
    vi.mocked(viewerCanSeeImageMedia).mockResolvedValue(true);
    await fetchData();
    expect(viewerCanSeeImageMedia).toHaveBeenCalledTimes(1);
    expect(viewerCanSeeImageMedia).toHaveBeenCalledWith(mediaViewer, {
      userId: OWNER_ID,
      nsfwLevel: 4,
      postId: 3,
    });
  });

  it('withholds the image and its source media from a viewer who may not see them', async () => {
    mockImage(sourceMeta, false);
    vi.mocked(viewerCanSeeImageMedia).mockResolvedValue(false);
    const data = await fetchData();
    expect(data.remixOf?.url).toBeUndefined();
    expect(JSON.stringify(data)).not.toContain('some-url');
    expect(JSON.stringify(data)).not.toContain(SOURCE);
    expect(data.params.prompt).toBe(PROMPT);
  });

  it('returns them to a viewer who may', async () => {
    mockImage(sourceMeta, false);
    vi.mocked(viewerCanSeeImageMedia).mockResolvedValue(true);
    const data = await fetchData();
    expect(data.remixOf?.url).toBe('some-url');
    expect(JSON.stringify(data.params)).toContain(SOURCE);
  });
});

// Remix on a song opens the generator with `{ type: 'audio', id }`.
describe('getGenerationData - songs', () => {
  const minimaxCustom = {
    workflow: 'txt2music',
    ecosystem: 'MiniMaxMusic3',
    seed: 1945495925,
    duration: 60,
    minimaxMusicMode: 'custom',
    musicDescription: 'synthwave, female vocals, driving bass',
    lyrics: '[Verse 1] City lights are fading on the water',
  };
  const aceSimple = {
    workflow: 'txt2music',
    ecosystem: 'Ace',
    seed: 42,
    duration: 30,
    aceAudioMode: 'simple',
    generateCover: true,
    prompt: 'an upbeat folk song about the sea',
  };
  const seedAudio = {
    workflow: 'txt2music',
    ecosystem: 'SeedAudio',
    seed: 309164513,
    prompt: 'Podcast interview, 20 seconds. Lo-fi hip-hop under two voices.',
  };

  // Answers only the selected columns, as Prisma does, so a refusal that reads an unselected
  // column sees undefined here too.
  function mockSong(meta: Record<string, unknown>, { hideMeta = false, metadata = {} } = {}) {
    const row: Record<string, unknown> = {
      id: 1,
      type: 'audio',
      url: 'song-url',
      meta,
      metadata,
      hideMeta,
      userId: OWNER_ID,
      height: 1024,
      width: 1024,
      createdAt: new Date('2026-01-01'),
    };
    findUnique.mockImplementation((async (args: { select: Record<string, boolean> }) =>
      Object.fromEntries(Object.keys(args.select).map((key) => [key, row[key]]))) as never);
  }

  const fetchSong = (user?: { id: number; isModerator: boolean }, type = 'audio' as const) =>
    getGenerationData({
      query: { type, id: 1, generation: false },
      site: 'com',
      user: user as SessionUser | undefined,
      mediaViewer: { user, features: {}, req: { headers: {} } } as never,
    });

  beforeEach(() => {
    findUnique.mockReset();
  });

  it.each([
    ['MiniMax', minimaxCustom],
    ['ACE', aceSimple],
    ['Seed Audio', seedAudio],
  ])("seeds the audio generator with a %s song's ecosystem and prompt", async (_, meta) => {
    mockSong(meta);

    const data = await fetchSong(otherUser);

    expect(data.type).toBe('audio');
    expect(data.remixOf).toMatchObject({ id: 1, type: 'audio' });
    expect(data.params).toMatchObject(meta);
    expect(data.params.aspectRatio).toBeUndefined();
  });

  it('serves a song asked for as an image the same way', async () => {
    mockSong(minimaxCustom);

    const data = await fetchSong(otherUser, 'image' as never);

    expect(data.params).toMatchObject(minimaxCustom);
  });

  // Hide prompt promises to hide the seed and remove the remix too, so non-owners get nothing (PR #11929).
  it('refuses a hidden song to everyone but its owner and moderators', async () => {
    mockSong(minimaxCustom, { hideMeta: true });
    for (const type of ['audio', 'image'] as const) {
      await expect(fetchSong(otherUser, type as never)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      await expect(fetchSong(undefined, type as never)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
    }

    for (const viewer of [owner, moderator]) {
      const params = (await fetchSong(viewer)).params;
      expect(params.musicDescription).toBe(minimaxCustom.musicDescription);
      expect(params.lyrics).toBe(minimaxCustom.lyrics);
      expect(params.seed).toBe(minimaxCustom.seed);
    }
    mockSong(seedAudio, { hideMeta: true });
    expect((await fetchSong(owner)).params.prompt).toBe(seedAudio.prompt);
  });

  // The owner decides who may remix their song (PR #11929).
  it('refuses a song whose owner turned remixing off, except to its owner and moderators', async () => {
    mockSong(minimaxCustom, { metadata: { allowRemix: false } });
    for (const type of ['audio', 'image'] as const) {
      await expect(fetchSong(otherUser, type as never)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      await expect(fetchSong(undefined, type as never)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
    }
    expect((await fetchSong(owner)).params.ecosystem).toBe('MiniMaxMusic3');
    expect((await fetchSong(moderator)).params.ecosystem).toBe('MiniMaxMusic3');
  });
});
