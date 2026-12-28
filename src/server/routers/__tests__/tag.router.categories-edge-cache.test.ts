import { beforeEach, describe, expect, it, vi } from 'vitest';

// `edgeCacheIt` returns early when `!isProd`, so the TTL-assigning block only runs with this
// mocked true. Same shape as user.router.get-creator-edge-cache.test.ts.
vi.mock('~/env/other', () => ({
  isDev: false,
  isProd: true,
  isTest: false,
  isPreview: false,
}));

// `~/env/client` validates its schema at module load and throws on a miss; the router's import
// graph reaches it.
vi.mock('~/env/client', () => ({
  env: {
    NEXT_PUBLIC_BASE_URL: 'http://localhost:3000',
    NEXT_PUBLIC_CIVITAI_LINK: 'http://localhost:3000',
  },
  formatErrors: () => [],
}));

// The chain ends with the real resolver (getCategoryTagsForTarget → getTags). The database and
// the cache cluster are the shared boundary mocks, so the SQL each viewer's request would run is
// observable.
import { dbMock } from '~/__tests__/mocks/db.mock';
import { tagRouter } from '~/server/routers/tag.router';
import { buildTrpcCacheHeaders } from '~/server/trpc/edge-cache-headers';
import { TokenScope } from '~/shared/constants/token-scope.constants';
import { TagTarget } from '~/shared/utils/prisma/enums';

/**
 * `tag.getCategories` is edge-cached for EVERY caller, signed-in included (it is in
 * SHARED_EDGE_CACHE_PROCEDURES, so a signed-in browser requests the signed-out URL). That is only
 * safe if neither the response nor the query behind it depends on who is asking. This drives the
 * procedure's whole middleware chain and the real header builder for several viewer shapes, and
 * compares what reaches the database and the response.
 *
 * `tag.getAll` — the per-viewer procedure `useCategoryTags` used before — is the positive control:
 * the same harness must see ITS query change with the viewer, or "no change" below means nothing.
 */
type Ctx = {
  user?: { id: number; isModerator?: boolean };
  acceptableOrigin: boolean;
  tokenScope: bigint;
  req: { headers: Record<string, string>; cookies: Record<string, string>; query: object };
  cache: {
    browserTTL: number;
    edgeTTL: number;
    staleWhileRevalidate: number;
    canCache: boolean;
    skip: boolean;
    tags?: string[];
  };
  features: Record<string, boolean>;
};

type Middleware = (opts: {
  input?: unknown;
  ctx: Ctx;
  next: (opts?: { ctx?: Partial<Ctx> }) => unknown;
  path: string;
  getRawInput: () => Promise<unknown>;
  type: string;
}) => Promise<unknown>;

type Procedure = {
  _def: { middlewares: Middleware[]; resolver?: (opts: { input: unknown; ctx: Ctx }) => unknown };
};
const procedures = (tagRouter as unknown as { _def: { procedures: Record<string, Procedure> } })
  ._def.procedures;

/** What `createContext` builds for each caller shape (src/server/createContext.ts). */
const PROD_DEFAULTS = {
  anonymous: { browserTTL: 60, edgeTTL: 60, staleWhileRevalidate: 30 },
  authenticated: { browserTTL: 0, edgeTTL: 0, staleWhileRevalidate: 0 },
};

/** `edgeCacheIt({ ttl: CacheTTL.md })`. */
const EDGE_TTL = 600;

type Viewer = { user?: Ctx['user']; features?: Record<string, boolean> };
const VIEWERS: Record<string, Viewer> = {
  'signed out': {},
  'signed in': { user: { id: 7 } },
  'signed in with adminTags': { user: { id: 8 }, features: { adminTags: true } },
  moderator: { user: { id: 9, isModerator: true }, features: { adminTags: true } },
};

const TAG_ROWS = [
  { id: 1, name: 'character', nsfwLevel: 1 },
  { id: 2, name: 'style', nsfwLevel: 1 },
];
const PARENT_EDGES = [{ fromTagId: 50, toTagId: 2 }];

/** Runs the whole chain with tRPC's context merge, `{ ...opts.ctx, ...nextOpts.ctx }`. */
async function runChain(name: string, viewer: Viewer, input: Record<string, unknown>) {
  const { middlewares } = procedures[name]._def;
  const root: Ctx = {
    user: viewer.user,
    acceptableOrigin: true,
    tokenScope: TokenScope.Full,
    req: { headers: {}, cookies: {}, query: {} },
    cache: {
      ...(viewer.user ? PROD_DEFAULTS.authenticated : PROD_DEFAULTS.anonymous),
      canCache: true,
      skip: false,
    },
    features: viewer.features ?? {},
  };
  let i = 0;
  const step = async (ctx: Ctx): Promise<unknown> => {
    const mw = middlewares[i++];
    return mw({
      input,
      ctx,
      path: `tag.${name}`,
      getRawInput: async () => input,
      type: 'query',
      next: (nextOpts?: { ctx?: Partial<Ctx> }) =>
        step(nextOpts?.ctx ? ({ ...ctx, ...nextOpts.ctx } as Ctx) : ctx),
    });
  };
  const result = (await step(root)) as { ok?: boolean; data?: unknown };
  const { headers } = buildTrpcCacheHeaders({
    cache: root.cache,
    type: 'query',
    errorCount: 0,
    paths: [`tag.${name}`],
  });
  return { root, result, headers };
}

/** The SQL text and values of every raw read the request made, in order. */
function sqlSent() {
  return dbMock.dbRead.$queryRaw.mock.calls.map(([sql]) => {
    const q = sql as { sql?: string; strings?: string[]; values?: unknown[] };
    return { text: q.sql ?? q.strings?.join('?'), values: q.values };
  });
}

beforeEach(() => {
  dbMock.dbRead.$queryRaw.mockReset();
  dbMock.dbRead.$queryRaw.mockImplementation(async (sql: { sql?: string }) =>
    /SELECT tot\."fromTagId", tot\."toTagId"/.test(sql.sql ?? '') ? PARENT_EDGES : TAG_ROWS
  );
});

describe('tag.getCategories: one answer for every viewer, edge-cached for all of them', () => {
  it.each(Object.keys(VIEWERS))('%s: public edge Cache-Control', async (label) => {
    const { result, headers, root } = await runChain('getCategories', VIEWERS[label], {
      entityType: TagTarget.Model,
    });

    expect(result.ok).toBe(true);
    expect(root.cache.skip).toBe(false);
    expect(root.cache.edgeTTL).toBe(EDGE_TTL);
    expect(headers['Cache-Control']).toBe(
      `public, max-age=60, s-maxage=${EDGE_TTL}, stale-while-revalidate=30`
    );
  });

  it('runs the same queries and returns the same body whoever asks', async () => {
    const seen: { label: string; sql: ReturnType<typeof sqlSent>; data: unknown }[] = [];
    for (const [label, viewer] of Object.entries(VIEWERS)) {
      dbMock.dbRead.$queryRaw.mockClear();
      const { result } = await runChain('getCategories', viewer, { entityType: TagTarget.Model });
      seen.push({ label, sql: sqlSent(), data: result.data });
    }

    // Positive content checks, so an empty query list cannot pass the equality below.
    const [first] = seen;
    expect(first.sql).toHaveLength(2);
    expect(first.sql[0].text).toContain('t."adminOnly" = false');
    expect(first.data).toEqual({
      items: [
        { id: 1, name: 'character', nsfwLevel: 1 },
        { id: 2, name: 'style', nsfwLevel: 1, parentIds: [50] },
      ],
    });
    for (const s of seen.slice(1)) {
      expect(s.sql, s.label).toEqual(first.sql);
      expect(s.data, s.label).toEqual(first.data);
    }
  });
});

describe('instrument control: tag.getAll (the old path) does vary by viewer', () => {
  it('its tag query changes with the adminTags flag, where tag.getCategories does not', async () => {
    const input = () => ({
      entityType: [TagTarget.Model],
      unlisted: false,
      categories: true,
      limit: 100,
      include: ['nsfwLevel'],
    });
    dbMock.dbRead.$queryRaw.mockClear();
    await runChain('getAll', VIEWERS['signed in'], input());
    const plain = sqlSent().find((s) => s.text?.includes('FROM "Tag" t'));
    dbMock.dbRead.$queryRaw.mockClear();
    await runChain('getAll', VIEWERS['signed in with adminTags'], input());
    const admin = sqlSent().find((s) => s.text?.includes('FROM "Tag" t'));

    expect(plain?.text).toContain('t."adminOnly" = false');
    expect(admin?.text).toBeDefined();
    expect(admin?.text).not.toContain('t."adminOnly" = false');
  });
});
