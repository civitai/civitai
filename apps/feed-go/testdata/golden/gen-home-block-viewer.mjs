// Generates home-block-viewer/: the Node answer to `homeBlock.getHomeBlock` for the shapes whose answer
// or cache policy could depend on the caller (DESIGN.md §21.5): a signed-in caller on an ungated block,
// and a user's own Collection block whose collection every viewer may read (for a signed-in and a
// signed-out caller).
//
// Real Node code: msgpackr, superjson, tRPC's resolveResponse, getHomeBlockByIdInputSchema,
// getRequestBoardDomainColor, buildTrpcCacheHeaders, PRIVATE_CACHE_CONTROL. Transcribed (each naming
// its source): createContext's cache for a signed-in and a signed-out request, edgeCacheIt({ ttl: 60 }),
// getCollectionBlockAudience's shared cases over the fixture's Collection row, responseMeta's private
// default, and the hit spread.
//
//   TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-home-block-viewer.mjs   # from the repo root
//
// Needs the repo's node_modules (from a worktree without one, symlink the clone's in for the run).
// The Go side: internal/server/homeblock_viewer_golden_test.go.
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { importDep, mark } from './pack.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const OUT = join(HERE, 'home-block-viewer');
const REPO = process.cwd();

const ENV = {
  SERVER_DOMAIN_GREEN: 'green.example.test',
  SERVER_DOMAIN_GREEN_ALIASES: 'www.green.example.test, Alias.Green.Example.Test',
  SERVER_DOMAIN_BLUE: 'red.example.test',
  SERVER_DOMAIN_BLUE_ALIASES: 'blue-alias.example.test',
  SERVER_DOMAIN_RED: 'red.example.test',
  SERVER_DOMAIN_RED_ALIASES: '',
};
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
const { PRIVATE_CACHE_CONTROL } = await repo('src/server/middleware/middleware-utils.ts');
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

// homeBlockCacheKey / getHomeBlockIdentifier (home-block-cache.service.ts), rows with no source.
const cacheKey = (row, metadata, domain) => {
  const id = row.type === 'Collection' ? metadata.collection?.id : row.id;
  return `packed:home-blocks:${row.type}:${id}:${domain ?? 'unscoped'}`;
};

const d = (iso) => new Date(iso);
const feedEntry = (id) => ({
  id,
  metadata: { title: 'old' },
  type: 'Feed',
  userId: -1,
  sourceId: null,
  feedItems: {
    entity: 'images',
    items: [
      {
        id: 8401,
        url: '00000000-0000-4000-8000-000000000401',
        createdAt: d('2026-12-01T09:30:00.250Z'),
        meta: undefined,
        user: { id: 1001, username: 'alpha', deletedAt: null },
      },
    ],
  },
});
const cases = [
  {
    name: 'signed-in-ungated',
    description:
      "A signed-in caller on an ungated system Feed block: the same body as signed out, and the public 60 s TTL, which edgeCacheIt sets over createContext's signed-in zero TTLs (canCache is always true).",
    viewer: { id: 1001, isModerator: false },
    row: {
      id: 101,
      metadata: { title: 'Trending', feed: { entity: 'images' } },
      type: 'Feed',
      userId: -1,
      sourceId: null,
    },
    entry: feedEntry(101),
  },
  {
    name: 'user-collection-public',
    description:
      "A user's own Collection block on a Public collection someone else owns: getCollectionBlockAudience answers shared without the viewer, so the shared entry is answered with the public TTL.",
    viewer: { id: 1004, isModerator: false },
    row: {
      id: 108,
      metadata: { title: 'My picks', collection: { id: 77, limit: 8 } },
      type: 'Collection',
      userId: 1001,
      sourceId: null,
    },
    collection: { id: 77, read: 'Public', userId: 1003 },
    entry: {
      id: 108,
      metadata: {},
      type: 'Collection',
      userId: 1001,
      sourceId: null,
      collection: {
        id: 77,
        name: 'Picks',
        read: 'Public',
        createdAt: d('2025-01-02T03:04:05.006Z'),
        items: [],
      },
    },
  },
  {
    name: 'user-collection-unlisted-own',
    description:
      "A user's own Collection block on an Unlisted collection the block's owner owns: shared whoever asks, so served signed out with the public TTL.",
    viewer: null,
    row: {
      id: 109,
      metadata: { title: 'Mine', collection: { id: 78 } },
      type: 'Collection',
      userId: 1001,
      sourceId: null,
    },
    collection: { id: 78, read: 'Unlisted', userId: 1001 },
    entry: {
      id: 109,
      metadata: {},
      type: 'Collection',
      userId: 1001,
      sourceId: null,
      collection: {
        id: 78,
        name: 'Mine',
        read: 'Unlisted',
        createdAt: d('2025-02-03T04:05:06.000Z'),
        items: [],
      },
    },
  },
];

/** Node's answer to one case, through resolveResponse. */
async function nodeAnswer(c, host, input, rowText, packed) {
  const t = initTRPC.context().create({
    isDev: false,
    transformer: {
      input: { serialize: superjson.serialize, deserialize: unionDeserialize },
      // An edge-cached answer is always superjson (responseMeta's pinResponseWriteToSuperjson).
      output: { serialize: superjson.serialize, deserialize: unionDeserialize },
    },
  });
  const boardDomain = t.middleware(async (opts) => {
    if (opts.input)
      opts.input.domain = getRequestBoardDomainColor({ headers: { host: opts.ctx.host } });
    return opts.next();
  });
  // edgeCacheIt({ ttl: 60 }): `skip` is read before the resolver and again after it.
  const edgeCacheIt = t.middleware(async ({ ctx, next }) => {
    let reqTTL = ctx.cache.skip ? 0 : 60;
    const result = await next();
    if (ctx.cache.skip) reqTTL = 0;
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
          const row = { ...rowText, metadata: JSON.parse(rowText.metadata) };
          const metadata = row.metadata || {};
          if (metadata.featureFlag !== undefined || row.type === 'Event')
            throw new Error(`${c.name}: gated`);
          if (row.type === 'Collection' && row.userId !== -1) {
            const col = c.collection;
            const shared =
              col.read === 'Public' || (col.read === 'Unlisted' && col.userId === row.userId);
            if (!shared) throw new Error(`${c.name}: not shared`);
          }
          const key = cacheKey(row, metadata, input.domain);
          if (key !== c.key) throw new Error(`${c.name}: key ${key}, recorded ${c.key}`);
          const block = { ...unpack(Buffer.from(packed, 'base64')), ...row, metadata };
          return block;
        }),
    }),
  });
  const res = await fetchRequestHandler({
    endpoint: '/api/trpc',
    req: new Request(
      `http://${host}/api/trpc/homeBlock.getHomeBlock?input=${encodeURIComponent(input)}`,
      {
        headers: c.headers ?? {},
      }
    ),
    router,
    // createContext: cacheable only signed out.
    createContext: () => {
      const cacheable = !c.viewer;
      return {
        host,
        cache: {
          browserTTL: cacheable ? 60 : 0,
          edgeTTL: cacheable ? 60 : 0,
          staleWhileRevalidate: cacheable ? 30 : 0,
          canCache: true,
          skip: false,
        },
      };
    },
    responseMeta: ({ ctx, type, errors, info, paths }) => {
      const { headers, edgeCached } = buildTrpcCacheHeaders({
        cache: ctx?.cache,
        type,
        errorCount: errors.length,
        paths: info?.calls.map((call) => call.path) ?? paths,
      });
      // applyApiRequestPolicy's default, which every answer carries unless responseMeta sets one.
      if (!edgeCached && !headers['Cache-Control'])
        headers['Cache-Control'] = PRIVATE_CACHE_CONTROL;
      return { headers };
    },
  });
  const headers = {};
  for (const [k, v] of res.headers.entries()) headers[k.toLowerCase()] = v;
  return { status: res.status, headers, body: await res.text() };
}

// The signed-in cases also asked with `authed: true`, the key the site's tRPC client adds to a
// signed-in browser's object input (authedCacheBypassLink, src/utils/trpc.ts) and the schema strips:
// the input every signed-in browser sends. Each is written as `<name>-authed`, and only after Node's
// answer to it is checked to be the same bytes (status, headers, body) as its answer without the key.
const AUTHED = new Set(['signed-in-ungated', 'user-collection-public']);
const authedNote =
  " Asked with the `authed: true` the site's tRPC client adds to a signed-in browser's input (authedCacheBypassLink): the schema strips it, and the generator checks Node's answer is the same bytes as without it.";

mkdirSync(OUT, { recursive: true });
const host = 'green.example.test';
for (const c of cases) {
  const rowText = { ...c.row, metadata: jsonbText(c.row.metadata) };
  const metadata = JSON.parse(rowText.metadata);
  c.key = cacheKey(c.row, metadata, getRequestBoardDomainColor({ headers: { host } }));
  const packed = Buffer.from(pack(c.entry)).toString('base64');
  const input = JSON.stringify({ json: { id: c.row.id } });
  const answer = await nodeAnswer(c, host, input, rowText, packed);
  if (answer.status !== 200)
    throw new Error(`${c.name}: Node answered ${answer.status}: ${answer.body}`);
  const variants = [{ name: c.name, description: c.description, input, answer }];
  if (AUTHED.has(c.name)) {
    if (!c.viewer) throw new Error(`${c.name}: an authed variant of a signed-out case`);
    const authedInput = JSON.stringify({ json: { id: c.row.id, authed: true } });
    const authed = await nodeAnswer(c, host, authedInput, rowText, packed);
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
    const fixture = {
      name: v.name,
      description: v.description,
      viewer: c.viewer,
      request: { host, input: v.input, headers: c.headers ?? {} },
      db: { homeBlock: rowText, ...(c.collection ? { collection: c.collection } : {}) },
      redis: { key: c.key, packed, value: mark(c.entry) },
      expect: v.answer,
    };
    writeFileSync(join(OUT, `${v.name}.json`), JSON.stringify(fixture, null, 2) + '\n');
    console.log('wrote', v.name, c.key, v.answer.headers['cache-control']);
  }
}
