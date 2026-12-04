import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dbMock } from '~/__tests__/mocks/db.mock';
import { imageRouter } from '~/server/routers/image.router';
import { setProfanityListReaderForTests } from '~/server/services/profanity-list.service';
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

// The keystroke search takes only what the bar sends: a query, a page of up to 20, a level.
describe('image.searchSongsAsYouType input', () => {
  const call = () =>
    imageRouter.createCaller(ctx(false)).searchSongsAsYouType as unknown as (
      input: Record<string, unknown>
    ) => Promise<{ ids: number[]; hits?: { id: number }[] }>;

  it('refuses an empty query and a page larger than the dropdown', async () => {
    await expect(call()({ query: '  ' })).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(call()({ query: 'night drive', limit: 100 })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    // Control: a query the bar sends returns hits.
    expect((await call()({ query: 'night drive', limit: 6 })).hits?.map((h) => h.id)).toEqual([1]);
  });
});
