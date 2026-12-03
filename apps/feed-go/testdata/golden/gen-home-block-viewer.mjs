// Generates home-block-viewer/: the Node answer to `homeBlock.getHomeBlock` for the shapes whose
// answer or cache policy depends on the caller (DESIGN.md §21.5): a signed-in caller on an ungated
// block, a block with a `featureFlag` decided for the viewer (signed in, a moderator, signed out on a
// public flag), in both response write formats, and a user's own Collection block whose collection
// every viewer may read. Also writes internal/homeblock/flipt_keys.json, the FeatureFlagKey -> Flipt
// key table, from the real registry.
//
// Real Node code: msgpackr, superjson, the devalue writer the transformer picks for a non-edge-cached
// web-bundle answer (writeSerializeWithFallback), tRPC's resolveResponse, getHomeBlockByIdInputSchema,
// getRequestBoardDomainColor, buildTrpcCacheHeaders, canDecodeDevalueResponse, PRIVATE_CACHE_CONTROL,
// featureFlags' Flipt keys. Transcribed (each naming its source): createContext's cache for a signed-in
// and a signed-out request, edgeCacheIt({ ttl: 60 }), getHomeBlocksByIdHandler's `ctx.cache.skip` for
// a gated block, isHomeBlockGated / canViewHomeBlock / isFlagOnFor / isFliptOnForTesters /
// isFliptPublic over the fixture's recorded Flipt answers (`flags`), getCollectionBlockAudience's
// shared cases over the fixture's Collection row, responseMeta's private default, and the hit spread.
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
const { unionDeserialize, writeSerializeWithFallback } = await repo(
  'src/shared/utils/trpc-union-transformer.ts'
);
const { canDecodeDevalueResponse, PHASE1_CLIENT_VERSION } = await repo(
  'src/server/utils/client-version-saturation.ts'
);
const { PRIVATE_CACHE_CONTROL } = await repo('src/server/middleware/middleware-utils.ts');
const { featureFlagKeys, getFeatureFliptKey } = await repo(
  'src/server/services/feature-flags.service.ts'
);

// The FeatureFlagKey -> Flipt key table (fliptKeyOfHomeBlockFlag's lookup), keys sorted.
const fliptKeys = {};
for (const k of [...featureFlagKeys].sort()) {
  const f = getFeatureFliptKey(k);
  if (f) fliptKeys[k] = f;
}
writeFileSync(
  join(HERE, '..', '..', 'internal', 'homeblock', 'flipt_keys.json'),
  JSON.stringify(fliptKeys, null, 2) + '\n'
);
console.log('wrote flipt_keys.json', Object.keys(fliptKeys).length);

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
// A real FeatureFlagKey with a Flipt key, so the table lookup is exercised.
const FLAG = 'feedGoTransportInfinite';
const FLIPT_KEY = fliptKeys[FLAG];
if (!FLIPT_KEY) throw new Error(`${FLAG} has no Flipt key`);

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
const gatedRow = {
  id: 107,
  metadata: { title: 'Testers only', featureFlag: FLAG, feed: { entity: 'images' } },
  type: 'Feed',
  userId: -1,
  sourceId: null,
};
const webClient = { 'x-client': 'web', 'x-client-version': PHASE1_CLIENT_VERSION };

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
    name: 'gated-signed-in-on',
    description:
      'A flagged block, the flag on for the signed-in viewer (isFliptOnForTesters: entity and userId the user id, isModerator "false"): served, the controller sets ctx.cache.skip, so no TTL and the private default.',
    viewer: { id: 1001, isModerator: false },
    flags: [{ fliptKey: FLIPT_KEY, entity: '1001', on: true }],
    row: gatedRow,
    entry: feedEntry(107),
  },
  {
    name: 'gated-signed-in-on-devalue',
    description:
      'The same, for a web bundle that reads devalue, on a pool that writes it (TRPC_WRITE_DEVALUE): a non-edge-cached answer is written as devalue, with the private Cache-Control responseMeta adds.',
    viewer: { id: 1001, isModerator: false },
    flags: [{ fliptKey: FLIPT_KEY, entity: '1001', on: true }],
    headers: webClient,
    writeDevalue: true,
    row: gatedRow,
    entry: feedEntry(107),
  },
  {
    name: 'gated-moderator',
    description:
      'A flagged block for a moderator: on without asking Flipt (isFliptOnForTesters), private.',
    viewer: { id: 1002, isModerator: true },
    flags: [],
    row: gatedRow,
    entry: feedEntry(107),
  },
  {
    name: 'gated-signed-out-public',
    description:
      "A flagged block for a signed-out caller, the flag public (isFliptPublic: entity and userId '0'): served, private.",
    viewer: null,
    flags: [{ fliptKey: FLIPT_KEY, entity: '0', on: true }],
    row: gatedRow,
    entry: feedEntry(107),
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
  const serialize =
    c.writeDevalue && canDecodeDevalueResponse(c.headers ?? {})
      ? writeSerializeWithFallback
      : superjson.serialize;
  const t = initTRPC.context().create({
    isDev: false,
    transformer: {
      input: { serialize: superjson.serialize, deserialize: unionDeserialize },
      output: { serialize, deserialize: unionDeserialize },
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
  // isFlagOnFor over the recorded answers (an unrecorded evaluation is an error here: the fixture must
  // name every one the viewer needs).
  const isFlipt = (key, entity) => {
    const f = (c.flags ?? []).find((x) => x.fliptKey === key && x.entity === entity);
    if (!f) throw new Error(`${c.name}: no recorded Flipt answer for ${key}/${entity}`);
    return f.on;
  };
  const viewer = c.viewer
    ? { id: c.viewer.id, isModerator: c.viewer.isModerator }
    : { id: undefined, isModerator: false };
  const canView = (row, metadata) => {
    const gated = metadata.featureFlag !== undefined || row.type === 'Event';
    if (!gated) return true;
    const key = fliptKeys[metadata.featureFlag];
    if (!key) return false;
    if (viewer.id || viewer.isModerator) {
      if (viewer.isModerator) return true;
      return isFlipt(key, String(viewer.id));
    }
    return isFlipt(key, '0');
  };
  const router = t.router({
    homeBlock: t.router({
      getHomeBlock: t.procedure
        .input(getHomeBlockByIdInputSchema)
        .use(boardDomain)
        .use(edgeCacheIt)
        .query(({ input, ctx }) => {
          const row = { ...rowText, metadata: JSON.parse(rowText.metadata) };
          const metadata = row.metadata || {};
          if (!canView(row, metadata)) throw new Error(`${c.name}: denied`);
          if (row.type === 'Collection' && row.userId !== -1) {
            const col = c.collection;
            const shared =
              col.read === 'Public' || (col.read === 'Unlisted' && col.userId === row.userId);
            if (!shared) throw new Error(`${c.name}: not shared`);
          }
          const key = cacheKey(row, metadata, input.domain);
          if (key !== c.key) throw new Error(`${c.name}: key ${key}, recorded ${c.key}`);
          const block = { ...unpack(Buffer.from(packed, 'base64')), ...row, metadata };
          // getHomeBlocksByIdHandler: a gated block's answer is kept off the edge.
          if (metadata.featureFlag !== undefined || row.type === 'Event') ctx.cache.skip = true;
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
      // applyApiRequestPolicy's default, which every answer carries unless responseMeta sets one (and
      // responseMeta's own for a devalue answer): the same value.
      if (!edgeCached && !headers['Cache-Control'])
        headers['Cache-Control'] = PRIVATE_CACHE_CONTROL;
      return { headers };
    },
  });
  const headers = {};
  for (const [k, v] of res.headers.entries()) headers[k.toLowerCase()] = v;
  return { status: res.status, headers, body: await res.text() };
}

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
  const fixture = {
    name: c.name,
    description: c.description,
    viewer: c.viewer,
    flags: c.flags ?? [],
    writeDevalue: !!c.writeDevalue,
    request: { host, input, headers: c.headers ?? {} },
    db: { homeBlock: rowText, ...(c.collection ? { collection: c.collection } : {}) },
    redis: { key: c.key, packed, value: mark(c.entry) },
    expect: answer,
  };
  writeFileSync(join(OUT, `${c.name}.json`), JSON.stringify(fixture, null, 2) + '\n');
  console.log('wrote', c.name, c.key, answer.headers['cache-control']);
}
