import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { imageRouter } from '~/server/routers/image.router';
import { setProfanityListReaderForTests } from '~/server/services/profanity-list.service';
import { NsfwLevel } from '~/server/common/enums';
import { TokenScope } from '~/shared/constants/token-scope.constants';

vi.mock('~/server/meilisearch/client', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  searchClient: {
    index: () => ({
      search: async () => ({ hits: [{ id: 1, title: 'Night Drive', user: { id: 7 } }] }),
    }),
  },
  withMeili: (_backend: string, fn: () => unknown) => fn(),
}));

// A synthetic token on no real list: this file is public.
const PROFANE = 'zqvoxprofanitytoken';

beforeEach(() => {
  setProfanityListReaderForTests({
    read: async () => ({ blocked: [PROFANE], allowed: null, source: 'managed' as const }),
  });
  dbMock.dbRead.$queryRaw.mockReset().mockResolvedValue([{ id: 1, userId: 7 }] as never);
  // The image rows the text-only hits read their current level from.
  dbMock.dbRead.image.findMany.mockImplementation((async (args: {
    where: { id: { in: number[] } };
  }) =>
    args.where.id.in.map((id) => ({
      id,
      poi: false,
      minor: false,
      nsfwLevel: NsfwLevel.PG,
    }))) as never);
});

const ctx = (isGreen: boolean) =>
  ({
    acceptableOrigin: true,
    // The owner, without the music flag: their own songs, and no cover read.
    user: { id: 7 },
    tokenScope: TokenScope.Full,
    req: { headers: {}, socket: { remoteAddress: '10.0.0.9' } },
    features: { trpcFlagGuardPerRequest: true, isGreen },
    track: { search: async () => undefined },
    cache: {},
  } as never);

const procedures = {
  'image.searchSongs': (green: boolean) => imageRouter.createCaller(ctx(green)).searchSongs,
  'image.searchSongsAsYouType': (green: boolean) =>
    imageRouter.createCaller(ctx(green)).searchSongsAsYouType,
};

// The refusal rule: docs/features/profanity-filter.md, Managed blocked list.
describe('song search refuses a profane query on civitai.com', () => {
  it.each(Object.entries(procedures))(
    '%s refuses it on green and searches it elsewhere',
    async (_, procedure) => {
      const onGreen = procedure(true) as (input: { query: string }) => Promise<unknown>;
      await expect(onGreen({ query: `a ${PROFANE} b` })).rejects.toMatchObject({
        code: 'UNPROCESSABLE_CONTENT',
        message: 'search_refused',
      });
      const offGreen = procedure(false) as (input: { query: string }) => Promise<{ ids: number[] }>;
      expect((await offGreen({ query: `a ${PROFANE} b` })).ids).toEqual([1]);
    }
  );
});
