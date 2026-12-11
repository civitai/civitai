// Generates home-block/: the Node answer to `homeBlock.getHomeBlock` on the shared-cache hit path, for
// the block types feed-go serves (DESIGN.md §21), and the host -> domain table the route reads.
//
// What is real Node code and what is transcribed:
//   - real: msgpackr's module-level `pack` / `unpack` (the cache entry's bytes, as
//     packages/civitai-redis/src/client.ts writes and reads them), the repo's `superjson`, @trpc/server's
//     resolveResponse (fetchRequestHandler shares it with the pages adapter the app mounts) with the
//     app's transformer read half, the route's real input schema (getHomeBlockByIdInputSchema), the
//     real getRequestBoardDomainColor (src/server/utils/server-domain.ts) over SERVER_DOMAIN_* set below,
//     and the real buildTrpcCacheHeaders (src/server/trpc/edge-cache-headers.ts) as responseMeta.
//   - transcribed (each names the line it follows): applyRequestBoardDomainColor (the input's domain from
//     the host), createContext's cache for a signed-out request, edgeCacheIt({ ttl: 60 })'s assignments,
//     homeBlockCacheKey / getHomeBlockIdentifier, and getHomeBlockCached's hit spread
//     `{ ...cachedHomeBlock, ...homeBlock, metadata }` over the row getHomeBlockById reads.
//   - the row's `metadata` is stored as the text Postgres prints for a jsonb (keys by length, then
//     bytewise; `": "` and `", "`), and reaches the answer through JSON.parse, as the pg driver hands it
//     to Kysely.
//
//   TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-home-block.mjs   # from the repo root
//
// Needs the repo's node_modules (from a worktree without one, symlink the clone's in for the run).
// The Go side: internal/server/homeblock_golden_test.go (body and headers byte for byte) and
// internal/homeblock/domain_test.go (the host table).
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep, mark } from './pack.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'home-block');
const REPO = process.cwd();

// The host config every fixture runs under, shaped like production's: blue's primary is the red host
// (so every blue host resolves red, getRequestBoardDomainColor's second pass), red has no alias.
const ENV = {
  SERVER_DOMAIN_GREEN: 'green.example.test',
  SERVER_DOMAIN_GREEN_ALIASES: 'www.green.example.test, Alias.Green.Example.Test',
  SERVER_DOMAIN_BLUE: 'red.example.test',
  SERVER_DOMAIN_BLUE_ALIASES: 'blue-alias.example.test',
  SERVER_DOMAIN_RED: 'red.example.test',
  SERVER_DOMAIN_RED_ALIASES: '',
};
// server-domain.ts reads process.env when it is first imported.
Object.assign(process.env, ENV);

const repo = async (path) => {
  const m = await import(join(REPO, path));
  return { ...(m.default ?? {}), ...m };
};
const msgpackr = await importDep('msgpackr');
const pack = msgpackr.pack ?? msgpackr.default.pack;
const unpack = msgpackr.unpack ?? msgpackr.default.unpack;
const superjson = (await importDep('superjson')).default;
const { initTRPC } = await importDep('@trpc/server');
const { fetchRequestHandler } = await importDep('@trpc/server/adapters/fetch');
const { getRequestBoardDomainColor } = await repo('src/server/utils/server-domain.ts');
const { buildTrpcCacheHeaders } = await repo('src/server/trpc/edge-cache-headers.ts');
const { getHomeBlockByIdInputSchema } = await repo('src/server/schema/home-block.schema.ts');
const { unionDeserialize } = await repo('src/shared/utils/trpc-union-transformer.ts');

/** The text Postgres prints for a jsonb holding v: keys shorter first, then bytewise. */
function jsonbText(v) {
  if (Array.isArray(v)) return '[' + v.map(jsonbText).join(', ') + ']';
  if (v && typeof v === 'object') {
    const keys = Object.keys(v).sort((a, b) => {
      const la = Buffer.byteLength(a);
      const lb = Buffer.byteLength(b);
      return la !== lb ? la - lb : Buffer.compare(Buffer.from(a), Buffer.from(b));
    });
    return '{' + keys.map((k) => JSON.stringify(k) + ': ' + jsonbText(v[k])).join(', ') + '}';
  }
  return JSON.stringify(v);
}

// REDIS_KEYS.HOMEBLOCKS.BASE (packages/civitai-redis/src/client.ts).
const BASE = 'packed:home-blocks';
// The entry getHomeBlockCached (home-block-cache.service.ts) stores for a CosmeticShop section that
// builds to null: `{ ...(homeBlockWithData || {}), ...homeBlock, metadata }` with homeBlockWithData null,
// homeBlock the row getHomeBlockById passes and metadata the resolved one (JSON.parse of the jsonb).
function emptyShopEntry(row) {
  return { ...(null || {}), ...row, metadata: JSON.parse(jsonbText(row.metadata)) };
}

// getHomeBlockIdentifier (home-block-cache.service.ts), for a row with no sourceId.
function identifier(row, metadata) {
  switch (row.type) {
    case 'Collection':
      return metadata.collection?.id;
    case 'Leaderboard':
    case 'Announcement':
      return row.sourceId ?? row.id;
    case 'CosmeticShop':
      return metadata.cosmeticShopSection?.id;
    case 'FeaturedModelVersion':
      return 'pg';
    case 'FeaturedCollections':
    case 'Feed':
      return row.sourceId ?? row.id;
  }
}
// homeBlockCacheKey, domainSegment.
const cacheKey = (type, id, domain) => `${BASE}:${type}:${id}:${domain ?? 'unscoped'}`;

const d = (iso) => new Date(iso);
const user = (id, username, extra = {}) => ({
  id,
  username,
  deletedAt: null,
  image: null,
  profilePicture: undefined,
  cosmetics: [],
  ...extra,
});

const cases = [
  {
    name: 'feed-green',
    description:
      'A Feed block (images) on the green host: domain green. The cached entry carries a stale metadata and the row\'s values replace it in place; an item member is undefined (msgpackr fixext1 0) and the items hold Dates with and without milliseconds.',
    host: 'green.example.test',
    row: {
      id: 101,
      metadata: {
        title: 'Trending images',
        link: '/images',
        linkText: 'Browse all',
        feed: { entity: 'images', limit: 28, rows: 2, sort: 'Most Reactions', period: 'Week' },
        description: 'What people liked this week',
      },
      type: 'Feed',
      userId: -1,
      sourceId: null,
    },
    cached: (row) => ({
      id: row.id,
      metadata: { title: 'An older title' },
      type: 'Feed',
      userId: -1,
      sourceId: null,
      feedItems: {
        entity: 'images',
        items: [
          {
            id: 8001,
            url: '00000000-0000-4000-8000-000000000001',
            type: 'image',
            nsfwLevel: 1,
            createdAt: d('2026-11-30T10:00:00.123Z'),
            publishedAt: d('2026-11-30T10:05:00.000Z'),
            meta: undefined,
            hasMeta: true,
            stats: { likeCountAllTime: 12, heartCountAllTime: 3, commentCountAllTime: 0 },
            user: user(1001, 'alpha', { cosmetics: [{ data: { lights: 3 }, cosmetic: { id: 5, type: 'Badge' } }] }),
            tagIds: [11, 12, 13],
          },
          {
            id: 8002,
            url: '00000000-0000-4000-8000-000000000002',
            type: 'video',
            nsfwLevel: 2,
            createdAt: d('2026-11-29T23:59:59.999Z'),
            publishedAt: null,
            meta: null,
            hasMeta: false,
            stats: { likeCountAllTime: 0, heartCountAllTime: 0, commentCountAllTime: 1 },
            user: user(1002, 'beta'),
            tagIds: [],
          },
        ],
      },
    }),
  },
  {
    name: 'leaderboard-red',
    description:
      'A Leaderboard block on the red host: domain red. The cached entry predates the sourceId column (no `sourceId` key), so the row\'s sourceId is appended last; its userId (a clone\'s) is replaced by the row\'s in place.',
    host: 'red.example.test',
    row: {
      id: 102,
      metadata: {
        title: 'Leaderboards',
        withIcon: true,
        leaderboards: [
          { id: 'overall', index: 0 },
          { id: 'new-creators', index: 1, moreHref: '/models?sort=Newest' },
        ],
      },
      type: 'Leaderboard',
      userId: -1,
      sourceId: null,
    },
    cached: (row) => ({
      id: row.id,
      type: 'Leaderboard',
      metadata: {},
      userId: 2002,
      leaderboards: [
        {
          id: 'overall',
          title: 'Overall',
          description: 'Top creators',
          scoringDescription: undefined,
          index: 0,
          results: [
            {
              position: 1,
              score: 1234.5,
              metrics: [{ type: 'likes', value: 10 }],
              createdAt: d('2026-12-01T00:00:00.000Z'),
              user: user(1001, 'alpha', { createdAt: d('2024-02-29T12:34:56.789Z') }),
            },
            {
              position: 2,
              score: 99,
              metrics: [],
              createdAt: d('2026-12-01T00:00:00.000Z'),
              user: user(1003, 'gamma', { image: '00000000-0000-4000-8000-000000000003' }),
            },
          ],
          moreHref: undefined,
        },
      ],
    }),
  },
  {
    name: 'featured-model-version-unscoped',
    description:
      'A FeaturedModelVersion block on a host no color names: no domain, the `unscoped` key segment, and the block\'s fixed `pg` identifier.',
    host: 'unknown.example.test',
    row: {
      id: 103,
      metadata: { title: 'Featured models', link: '/models', linkText: 'More models' },
      type: 'FeaturedModelVersion',
      userId: -1,
      sourceId: null,
    },
    cached: (row) => ({
      id: row.id,
      metadata: { title: 'Featured models', link: '/models', linkText: 'More models' },
      type: 'FeaturedModelVersion',
      userId: -1,
      sourceId: null,
      featuredModels: [
        {
          id: 2001,
          name: 'A checkpoint',
          type: 'Checkpoint',
          nsfw: false,
          lastVersionAt: d('2026-11-28T08:00:00.500Z'),
          publishedAt: d('2026-01-01T00:00:00.000Z'),
          rank: { downloadCountAllTime: 10, thumbsUpCountAllTime: 4 },
          user: user(1002, 'beta'),
          images: [{ id: 8101, url: '00000000-0000-4000-8000-000000000101', createdAt: d('2026-11-28T08:01:00.000Z'), metadata: { width: 512, height: 768 } }],
          version: { id: 3001, createdAt: d('2026-11-28T08:00:00.000Z'), baseModel: 'SDXL 1.0', trainingStatus: null },
        },
      ],
    }),
  },
  {
    name: 'featured-collections-green-alias',
    description:
      'A FeaturedCollections block on a green alias, written mixed-case in the config: domain green. Its metadata holds an integer-like key that Postgres prints after a shorter one and JSON.parse moves first.',
    host: 'alias.green.example.test',
    row: {
      id: 104,
      metadata: {
        title: 'Featured collections',
        featuredCollections: {
          collectionIds: [11, 12],
          renderCount: 2,
          nameSnapshots: { b: 'Bees', 10: 'Ten' },
        },
      },
      type: 'FeaturedCollections',
      userId: -1,
      sourceId: null,
    },
    cached: (row) => ({
      id: row.id,
      metadata: { title: 'Featured collections' },
      type: 'FeaturedCollections',
      userId: -1,
      sourceId: null,
      pickedCollections: [
        {
          collection: {
            id: 11,
            name: 'Sunsets',
            description: null,
            read: 'Public',
            createdAt: d('2025-06-15T11:55:00.000Z'),
            user: user(1004, 'delta'),
            image: { id: 8201, url: '00000000-0000-4000-8000-000000000201', createdAt: d('2025-06-15T11:56:00.010Z') },
          },
          items: [
            { id: 1, type: 'image', createdAt: d('2026-11-30T00:00:00.001Z'), data: { id: 8202, postedToId: undefined } },
            { id: 2, type: 'image', createdAt: d('2026-11-30T00:00:01.000Z'), data: { id: 8203, postedToId: 77 } },
          ],
          rows: 2,
          limit: 100,
          maxPerUser: 2,
        },
      ],
    }),
  },
  {
    name: 'collection-system-www',
    description:
      'A system (userId -1) Collection block on the www green alias: domain green, keyed by the collection id. The shared audience needs no viewer (getCollectionBlockAudience: blockUserId -1).',
    host: 'www.green.example.test',
    row: {
      id: 105,
      metadata: { title: 'Featured images', link: '/collections/42', collection: { id: 42, limit: 8, rows: 2 } },
      type: 'Collection',
      userId: -1,
      sourceId: null,
    },
    cached: (row) => ({
      id: row.id,
      metadata: { title: 'Featured images', collection: { id: 42 } },
      type: 'Collection',
      userId: -1,
      sourceId: null,
      collection: {
        id: 42,
        name: 'Featured',
        read: 'Public',
        type: 'Image',
        createdAt: d('2023-03-03T03:03:03.003Z'),
        user: user(-1, 'civitai'),
        items: [
          { id: 9001, type: 'image', data: { id: 8301, createdAt: d('2026-12-02T12:00:00.000Z'), stats: undefined } },
        ],
      },
    }),
  },
  // CosmeticShop blocks, served with FEED_GO_HOME_BLOCK_SERVE_COSMETIC_SHOP (DESIGN.md §21.6). Keyed by
  // the metadata's section id, which differs from the row id in each.
  {
    name: 'cosmetic-shop-empty-green',
    description:
      'A system CosmeticShop block on the green host whose section has nothing to show: the entry is what getHomeBlockCached stores for a null build, `{ ...(null || {}), ...homeBlock, metadata }` (the row and its metadata, no cosmeticShopSection). Keyed by the section id (23), not the row id.',
    host: 'green.example.test',
    row: {
      id: 107,
      metadata: { title: 'Shop', cosmeticShopSection: { id: 23, maxItems: 6 } },
      type: 'CosmeticShop',
      userId: -1,
      sourceId: null,
    },
    cached: emptyShopEntry,
  },
  {
    name: 'cosmetic-shop-empty-random-unscoped',
    description:
      "An empty CosmeticShop section whose block is marked `random`, on a host with no board color (the key's `unscoped` segment): getHomeBlockById rotates only a block holding a section, so it returns this one as it is.",
    host: 'unknown.example.test',
    row: {
      id: 108,
      metadata: { title: 'Shop', cosmeticShopSection: { id: 24, random: true, rotateHours: 3 } },
      type: 'CosmeticShop',
      userId: -1,
      sourceId: null,
    },
    cached: emptyShopEntry,
  },
  {
    name: 'cosmetic-shop-section-red',
    description:
      "A CosmeticShop block on the red host whose section holds items and does not rotate (no `random`): getHomeBlockData's `{ ...homeBlock, metadata, cosmeticShopSection }` through the same spread. The items hold Dates, nulls and a cosmetic's data; the entry's userId (the block that filled it) is replaced by the row's in place.",
    host: 'red.example.test',
    row: {
      id: 109,
      metadata: { title: 'New in the shop', link: '/shop', cosmeticShopSection: { id: 25, maxItems: 8 } },
      type: 'CosmeticShop',
      userId: -1,
      sourceId: null,
    },
    cached: (row) => ({
      ...row,
      metadata: JSON.parse(jsonbText(row.metadata)),
      userId: 3003,
      cosmeticShopSection: {
        id: 25,
        title: 'New in the shop',
        description: 'Fresh this week',
        placement: 2,
        published: true,
        meta: { hideTitle: false },
        image: null,
        _count: { items: 2 },
        items: [
          {
            index: 0,
            createdAt: d('2026-11-28T08:00:00.000Z'),
            shopItem: {
              id: 501,
              title: 'Aurora frame',
              description: null,
              unitAmount: 500,
              availableFrom: d('2026-11-28T00:00:00.000Z'),
              availableTo: null,
              availableQuantity: null,
              addedById: null,
              meta: { purchases: 12 },
              cosmetic: {
                id: 701,
                name: 'Aurora frame',
                type: 'ProfileDecoration',
                data: { url: '00000000-0000-4000-8000-000000000701', animated: true },
                creator: null,
              },
            },
          },
          {
            index: 1,
            createdAt: d('2026-11-29T09:30:15.250Z'),
            shopItem: {
              id: 502,
              title: 'Starter pack',
              description: 'Three badges',
              unitAmount: 1200,
              availableFrom: null,
              availableTo: d('2026-12-31T23:59:59.999Z'),
              availableQuantity: 100,
              addedById: 1001,
              meta: {},
              cosmetic: null,
            },
          },
        ],
      },
    }),
  },
];

// The instant every fixture runs at (`now`): the system-metadata entry's freshness is read against it.
const NOW = '2026-12-03T12:00:00.000Z';
// REDIS_KEYS.CACHES.HOME_BLOCKS_SYSTEM, and getSystemBlockMetadata's fetchThroughCache ttl (CacheTTL.sm).
const SYSTEM_KEY = 'packed:caches:home-blocks-system';
const SYSTEM_TTL = 60 * 3;

// getSystemBlockMetadata's map: every system block's id -> its metadata as Prisma hands it (JSON.parse of
// the jsonb text), as fetchThroughCache stores it: `{ data, cachedAt }`, filled a minute before NOW.
const systemMap = Object.fromEntries([
  ...cases.map((c) => [c.row.id, JSON.parse(jsonbText(c.row.metadata))]),
  [106, JSON.parse(jsonbText({ title: 'Members only', featureFlag: 'someFlag', feed: { entity: 'images' } }))],
]);
const systemEntry = { data: systemMap, cachedAt: Date.parse(NOW) - 60_000 };

// Clones (sourceId set) of the system blocks above: each has its own row (its own id, owner and an
// emptied metadata column) and resolves its metadata, and its cache entry, from its source.
const clones = [
  {
    name: 'clone-feed-green',
    description:
      "A user's clone of the system Feed block (feed-green): its metadata is the source's, read from the system-metadata cache; its entry is the source's (keyed by sourceId); the answer carries the clone's id, userId and sourceId.",
    host: 'green.example.test',
    source: 'feed-green',
    row: { id: 201, metadata: {}, type: 'Feed', userId: 1001, sourceId: 101 },
  },
  {
    name: 'clone-collection-www',
    description:
      "A user's clone of the system Collection block (collection-system-www): resolved from the system map, so getCollectionBlockAudience runs with blockUserId -1 (fromSystem) and the audience is shared; the entry is keyed by the resolved collection id.",
    host: 'www.green.example.test',
    source: 'collection-system-www',
    row: { id: 205, metadata: {}, type: 'Collection', userId: 1002, sourceId: 105 },
  },
];

/** The answer Node writes for the request, through resolveResponse. */
async function nodeAnswer(host, input, entries, rows) {
  const t = initTRPC.context().create({
    isDev: false,
    transformer: {
      input: { serialize: superjson.serialize, deserialize: unionDeserialize },
      // An edge-cached answer is always superjson (responseMeta's pinResponseWriteToSuperjson).
      output: { serialize: superjson.serialize, deserialize: unionDeserialize },
    },
  });
  // applyRequestBoardDomainColor (src/server/middleware.trpc.ts).
  const boardDomain = t.middleware(async (opts) => {
    if (opts.input) opts.input.domain = getRequestBoardDomainColor({ headers: { host: opts.ctx.host } });
    return opts.next();
  });
  // edgeCacheIt({ ttl: 60 }) (src/server/middleware.trpc.ts), production build, no tags, no expireAt,
  // not a batch, no verified crawler; the resolver sets no skip on these block types.
  const edgeCacheIt = t.middleware(async ({ ctx, next }) => {
    const reqTTL = ctx.cache.skip ? 0 : 60;
    const result = await next();
    if (result.ok && ctx.cache.canCache) {
      ctx.cache.browserTTL = Math.min(60, reqTTL);
      ctx.cache.edgeTTL = reqTTL;
      ctx.cache.staleWhileRevalidate = 30;
    }
    return result;
  });
  const router = t.router({
    homeBlock: t.router({
      getHomeBlock: t.procedure
        .input(getHomeBlockByIdInputSchema)
        .use(boardDomain)
        .use(edgeCacheIt)
        .query(({ input }) => {
          // getHomeBlockById: the row (Kysely, metadata through JSON.parse), ungated.
          const text = rows[input.id];
          const homeBlock = { ...text, metadata: JSON.parse(text.metadata) };
          const row = { ...homeBlock, metadata: homeBlock.metadata };
          // resolveHomeBlockSource: a clone's metadata is its source's, from getSystemBlockMetadata
          // (fetchThroughCache's hit: an entry no older than its ttl is returned as it is).
          let metadata = row.metadata || {};
          if (row.sourceId) {
            const sys = unpack(Buffer.from(entries[SYSTEM_KEY], 'base64'));
            if (Date.parse(NOW) - SYSTEM_TTL * 1000 > sys.cachedAt) throw new Error('system entry expired');
            const source = sys.data[row.sourceId];
            if (!source) throw new Error(`no system metadata for ${row.sourceId}`);
            metadata = source;
          }
          // getHomeBlockCached's hit.
          const key = cacheKey(row.type, identifier(row, metadata), input.domain);
          const packed = entries[key];
          if (!packed) throw new Error(`no cache entry ${key}`);
          const cachedHomeBlock = unpack(Buffer.from(packed, 'base64'));
          const block = { ...cachedHomeBlock, ...row, metadata };
          // getHomeBlockById's rotation (home-block.service.ts): a block holding a section whose
          // metadata section is `random` is rotated per request, which feed-go hands back; no fixture
          // here may reach it.
          const rotation = metadata.cosmeticShopSection;
          if (!block?.cosmeticShopSection || !rotation?.random) return block;
          throw new Error(`a rotating shop section (${key}): handed back, not a golden`);
        }),
    }),
  });
  const res = await fetchRequestHandler({
    endpoint: '/api/trpc',
    req: new Request(`http://${host}/api/trpc/homeBlock.getHomeBlock?input=${encodeURIComponent(input)}`),
    router,
    // createContext (src/server/createContext.ts), a signed-out request.
    createContext: () => ({
      host,
      cache: { browserTTL: 60, edgeTTL: 60, staleWhileRevalidate: 30, canCache: true, skip: false },
    }),
    responseMeta: ({ ctx, type, errors, info, paths }) => ({
      headers: buildTrpcCacheHeaders({
        cache: ctx?.cache,
        type,
        errorCount: errors.length,
        paths: info?.calls.map((call) => call.path) ?? paths,
      }).headers,
    }),
  });
  const headers = {};
  for (const [k, v] of res.headers.entries()) headers[k.toLowerCase()] = v;
  return { status: res.status, headers, body: await res.text() };
}

// The fixtures also asked with `authed: true`, the key the site's tRPC client adds to a signed-in
// browser's object input (authedCacheBypassLink, src/utils/trpc.ts) and the schema strips. Each is
// written as `<name>-authed`, and only after Node's answer to it is checked to be the same bytes
// (status, headers, body) as its answer without the key.
const AUTHED = new Set(['feed-green', 'clone-collection-www']);
const inputOf = (id, authed) => JSON.stringify({ json: authed ? { id, authed: true } : { id } });
const authedNote =
  " Asked with the `authed: true` the site's tRPC client adds to a signed-in browser's input (authedCacheBypassLink): the schema strips it, and the generator checks Node's answer is the same bytes as without it.";

/**
 * Writes c's fixture, and its `-authed` twin when c is in AUTHED. fixture.head is laid in before the
 * request and fixture.tail after it (the field order every fixture was written in); ask is Node's
 * answer to an input.
 */
async function writeFixture(c, fixture, ask) {
  const input = inputOf(c.row.id, false);
  const answer = await ask(input);
  if (answer.status !== 200)
    throw new Error(`${c.name}: Node answered ${answer.status}: ${answer.body}`);
  const variants = [{ name: c.name, description: c.description, input, answer }];
  if (AUTHED.has(c.name)) {
    const authedInput = inputOf(c.row.id, true);
    const authed = await ask(authedInput);
    if (JSON.stringify(authed) !== JSON.stringify(answer))
      throw new Error(
        `${c.name}: Node's answer with authed differs:\n${JSON.stringify(authed)}\n${JSON.stringify(
          answer
        )}`
      );
    variants.push({
      name: `${c.name}-authed`,
      description: c.description + authedNote,
      input: authedInput,
      answer: authed,
    });
  }
  for (const v of variants) {
    const out = {
      name: v.name,
      description: v.description,
      ...fixture.head,
      request: { host: c.host, input: v.input },
      ...fixture.tail,
      expect: v.answer,
    };
    writeFileSync(join(OUT, `${v.name}.json`), JSON.stringify(out, null, 2) + '\n');
    console.log('wrote', v.name, fixture.tail.redis.key);
  }
}

mkdirSync(OUT, { recursive: true });
for (const c of cases) {
  const rowText = { ...c.row, metadata: jsonbText(c.row.metadata) };
  const metadata = JSON.parse(rowText.metadata);
  const domain = getRequestBoardDomainColor({ headers: { host: c.host } });
  const key = cacheKey(c.row.type, identifier(c.row, metadata), domain);
  const value = c.cached(c.row);
  const packed = Buffer.from(pack(value)).toString('base64');
  await writeFixture(
    c,
    { head: {}, tail: { db: { homeBlock: rowText }, redis: { key, packed, value: mark(value) } } },
    (input) => nodeAnswer(c.host, input, { [key]: packed }, { [c.row.id]: rowText })
  );
}

const systemPacked = Buffer.from(pack(systemEntry)).toString('base64');
for (const c of clones) {
  const src = cases.find((x) => x.name === c.source);
  const rowText = { ...c.row, metadata: jsonbText(c.row.metadata) };
  const metadata = systemMap[c.row.sourceId];
  const domain = getRequestBoardDomainColor({ headers: { host: c.host } });
  const key = cacheKey(c.row.type, identifier(c.row, metadata), domain);
  // The shared entry the source's own request filled (one entry serves every clone).
  const value = src.cached(src.row);
  const packed = Buffer.from(pack(value)).toString('base64');
  await writeFixture(
    c,
    {
      head: { now: NOW },
      tail: {
        db: { homeBlock: rowText },
        redis: { key, packed, value: mark(value) },
        systemRedis: { key: SYSTEM_KEY, packed: systemPacked, value: mark(systemEntry) },
      },
    },
    (input) =>
      nodeAnswer(
        c.host,
        input,
        { [key]: packed, [SYSTEM_KEY]: systemPacked },
        { [c.row.id]: rowText }
      )
  );
}

// The host -> domain table: getRequestBoardDomainColor's answer for each host under ENV. `null` is
// undefined (the key's `unscoped` segment).
const hosts = [
  'green.example.test',
  'GREEN.Example.TEST',
  'www.green.example.test',
  'alias.green.example.test',
  'red.example.test',
  'Red.Example.Test',
  'blue-alias.example.test',
  'unknown.example.test',
  'example.test',
  '',
  'green.example.test:443',
  'red.example.test:8080',
  'localhost:3000',
  '[::1]:3000',
];
const table = {
  $comment:
    'getRequestBoardDomainColor (src/server/utils/server-domain.ts) for each host, under env (SERVER_DOMAIN_*). Written by gen-home-block.mjs from the real function; null is undefined (the cache key\'s `unscoped` segment). internal/homeblock/domain_test.go holds feed-go\'s mapping to it, and hands back every host with a port.',
  env: ENV,
  hosts: hosts.map((host) => ({ host, domain: getRequestBoardDomainColor({ headers: { host } }) ?? null })),
};
writeFileSync(join(OUT, 'hosts.json'), JSON.stringify(table, null, 2) + '\n');
console.log('wrote hosts');
