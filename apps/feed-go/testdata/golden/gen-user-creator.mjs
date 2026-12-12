// Writes testdata/golden/user-creator/cases.json: what the REAL `user.getCreator` handler
// (src/server/controllers/user.controller.ts, getUserCreatorHandler) answers, and the creator-card
// cache entry (`packed:caches:user-creator:<id>`) feed-go reads to answer the same request.
//
//   TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-user-creator.mjs
//
// (from the repo root, with the repo's node_modules and the event-engine-common submodule.) The input
// schema (getUserByUsernameSchema), the handler, getUserCreator, fetchUserCreator and its Kysely read
// (readUserCreatorViaKysely: getUserCreatorRow, getUserStatRow, the picture rules) and the showcase
// hat (outside its window) run as they are. Only the process boundaries are replaced, each from the
// case:
//   - the creator read (loadKyselyDb's kyselyRead): a Kysely whose connection records each statement
//     and its parameters and answers with the case's rows (the user row, then its stats row);
//   - the cache cluster, for the creator-card cache (`userCreatorCache`, a createCachedObject): its
//     `fetch` is the builder's own path for this cache (no L1, no stale-while-revalidate, no negative
//     entries), transcribed: an entry is unpacked with msgpackr and served with `cachedAt` removed; a
//     missing one is looked up (the real lookupFn) and written as the builder writes it, packed with
//     msgpackr as `{ ...record, cachedAt }`.
// Every case is run twice: once on an empty cache (the fill: the statements, the entry written as
// `fill.packed` at CACHED_AT, and Node's answer to that miss), then once on the entry it wrote (the hit:
// Node's answer, which is the one feed-go must give from the entry). A case with `entry` changes the
// written record before the hit is run. feed-go's own fill (DESIGN.md §26.6) is held to the fill's
// statements, answer and bytes; the file's `cache` is the real createUserCreatorCache's options.
// The answer is then written as both wire formats with the repo's superjson and devalue.
//
// src/server/__tests__/feed-go-user-creator.test.ts runs both again in the app's tests, through the
// REAL createCachedObject over the shared redis mock; internal/server/usercreator_golden_test.go holds
// the Go route to this file.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { importDep, mark } from './pack.mjs';
import { devalueBody } from './devalue-body.mjs';

const REPO = process.cwd();
const OUT = join(REPO, 'apps/feed-go/testdata/golden/user-creator');
const require = createRequire(import.meta.url);
const Module = require('node:module');

// Required by the db and redis packages' own env checks at import; nothing connects.
for (const [k, v] of Object.entries({
  DATABASE_URL: 'postgres://golden@127.0.0.1:1/golden',
  DATABASE_REPLICA_URL: 'postgres://golden@127.0.0.1:1/golden',
  REDIS_URL: 'redis://127.0.0.1:1',
  REDIS_SYS_URL: 'redis://127.0.0.1:1',
  NEXT_PUBLIC_CIVITAI_LINK: 'https://civitai.com',
}))
  process.env[k] ??= v;
// A background client reaching for a server that is not there must not end the run.
process.on('unhandledRejection', () => undefined);

const msgpackr = await importDep('msgpackr');
const pack = msgpackr.pack ?? msgpackr.default.pack;
const unpack = msgpackr.unpack ?? msgpackr.default.unpack;

/** The case being run: every stub answers from it. */
let current = null;
const statements = [];
const envValues = {
  LOGGING: [],
  NEXT_PUBLIC_CIVITAI_LINK: 'https://civitai.com',
  S3_UPLOAD_ENDPOINT: 'https://s3.example.test',
  // A module the handler imports builds an orchestrator client at load; nothing calls it.
  ORCHESTRATOR_ENDPOINT: 'https://orchestrator.example.test',
};

const USER_CREATOR_KEY = 'packed:caches:user-creator';
const CACHED_AT = new Date('2026-12-04T10:00:00.000Z');

const load = Module._load;
let realCacheHelpers = null;
let cacheOptions = null;
Module._load = function (request, ...rest) {
  if (/(^|\/)env\/server(\.ts)?$/.test(request))
    return {
      env: new Proxy(envValues, { get: (t, k) => t[k] }),
      isProd: false,
      isDev: false,
      isTest: true,
    };
  if (/server\/db\/kyselyDb\.lazy(\.ts)?$/.test(request))
    return { loadKyselyDb: async () => ({ kyselyRead: current.db }) };
  if (/server\/utils\/cache-helpers(\.ts)?$/.test(request)) {
    realCacheHelpers ??= load.call(this, request, ...rest);
    return {
      ...realCacheHelpers,
      createCachedObject: (opts) => {
        if (opts.key !== USER_CREATOR_KEY)
          return {
            ...realCacheHelpers.createCachedObject(opts),
            fetch: async () => {
              throw new Error(`unexpected cache ${opts.key}`);
            },
          };
        // The options the REAL createUserCreatorCache passes (feed-go's write-back holds its EX to
        // `ttl`, and its fill to this cache's no-SWR, no-negative, plain-SET shape).
        cacheOptions = {
          key: opts.key,
          idKey: opts.idKey,
          ttl: opts.ttl,
          debounceTime: opts.debounceTime,
          staleWhileRevalidate: opts.staleWhileRevalidate,
          cacheNotFound: opts.cacheNotFound,
          fillIfAbsent: opts.fillIfAbsent ?? false,
        };
        return {
          ...realCacheHelpers.createCachedObject(opts),
          fetch: (ids) => cacheFetch(opts, ids),
        };
      },
    };
  }
  return load.call(this, request, ...rest);
};

/**
 * createCachedObject's fetch for this cache (packages/civitai-redis/src/cached-array.ts), transcribed:
 * no L1, `staleWhileRevalidate: false` (an entry is served whatever its age), `cacheNotFound: false`
 * (a notFound marker is never written; one in Redis is skipped). Entries are keyed by their `id`.
 */
async function cacheFetch(opts, idOrIds) {
  const ids = [idOrIds].flat();
  const out = {};
  for (const id of ids) {
    const bytes = current.store[`${opts.key}:${id}`];
    current.cacheReads.push(`${opts.key}:${id}`);
    const cached = bytes ? unpack(bytes) : null;
    if (cached && !cached.notFound && !cached.debounce && cached.id === id) {
      if ('cachedAt' in cached) delete cached.cachedAt;
      out[id] = cached;
      continue;
    }
    if (cached?.notFound) continue;
    const found = await opts.lookupFn([id]);
    const result = found[id];
    if (!result) continue;
    if (!cached?.debounce)
      current.store[`${opts.key}:${id}`] = Buffer.from(pack({ ...result, cachedAt: CACHED_AT }));
    out[id] = result;
  }
  return out;
}

const { serverSchema } = await import(join(REPO, 'src/env/server-schema.ts'));
for (const [key, field] of Object.entries(serverSchema.shape)) {
  try {
    const parsed = field.parse(undefined);
    if (parsed !== undefined && !(key in envValues)) envValues[key] = parsed;
  } catch {
    // no default
  }
}

const { getUserCreatorHandler } = await import(
  join(REPO, 'src/server/controllers/user.controller.ts')
);
const { getUserByUsernameSchema } = await import(join(REPO, 'src/server/schema/user.schema.ts'));
const { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } = await import(
  join(REPO, 'node_modules/kysely/dist/esm/index.js')
);
const superjson = (await import(join(REPO, 'node_modules/superjson/dist/index.js'))).default;

/** A row value as JSON carries it (`{ $date }` for a Date). */
const plain = (v) => mark(v);

/** The creator read's Kysely: records each statement, answers with the case's rows. */
function recordingDb(log) {
  const connection = {
    async executeQuery(compiled) {
      let statement = statements.indexOf(compiled.sql);
      if (statement < 0) statement = statements.push(compiled.sql) - 1;
      const stats = compiled.sql.includes('"UserStat"');
      const row = stats ? current.spec.rows.stats : current.spec.rows.user;
      const rows = row ? [row] : [];
      log.push({ statement, parameters: compiled.parameters.map(plain), rows: rows.map(plain) });
      return { rows };
    },
    // eslint-disable-next-line require-yield
    async *streamQuery() {
      throw new Error('not used');
    },
  };
  const noop = async () => undefined;
  return new Kysely({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => ({
        init: noop,
        acquireConnection: async () => connection,
        beginTransaction: noop,
        commitTransaction: noop,
        rollbackTransaction: noop,
        releaseConnection: noop,
        destroy: noop,
      }),
      createIntrospector: (k) => new PostgresIntrospector(k),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  });
}

// ---- the rows (as node-postgres hands them over: timestamps as Dates, json/jsonb parsed) -------------

const userRow = (over) => ({
  id: 101,
  image: null,
  username: 'creator101',
  muted: false,
  bannedAt: null,
  deletedAt: null,
  createdAt: new Date('2023-04-05T06:07:08.123Z'),
  publicSettings: {},
  settings: {},
  excludeFromLeaderboards: false,
  flags: 0,
  rankUserId: null,
  leaderboardRank: null,
  leaderboardId: null,
  leaderboardTitle: null,
  leaderboardCosmetic: null,
  profilePictureId: null,
  profilePictureName: null,
  profilePictureUrl: null,
  profilePictureNsfwLevel: null,
  profilePictureHash: null,
  profilePictureUserId: null,
  profilePictureIngestion: null,
  profilePictureNeedsReview: null,
  profilePictureModelRestricted: null,
  profilePictureBlockedFor: null,
  profilePictureType: null,
  profilePictureWidth: null,
  profilePictureHeight: null,
  profilePictureMetadata: null,
  links: [],
  cosmetics: [],
  modelCount: 0,
  ...over,
});

const FULL = userRow({
  id: 101,
  image: 'https://img.example.test/avatar-101.png',
  username: 'creator101',
  createdAt: new Date('2023-04-05T06:07:08.123Z'),
  publicSettings: { leaderboardShowcase: 'overall', creatorCard: { theme: 'dark' } },
  settings: { creatorShop: { enabled: true, fee: 5 }, tourSettings: { seen: ['a'] } },
  // Moderator-only, both set: masked to false for everyone else.
  excludeFromLeaderboards: true,
  flags: 2,
  rankUserId: 101,
  leaderboardRank: 3,
  leaderboardId: 'overall',
  leaderboardTitle: 'Overall',
  leaderboardCosmetic: '00000000-0000-4000-8000-000000000301',
  profilePictureId: 9101,
  profilePictureName: 'avatar.png',
  profilePictureUrl: '00000000-0000-4000-8000-000000009101',
  profilePictureNsfwLevel: 1,
  profilePictureHash: 'U00000fQfQfQfQfQfQfQfQfQfQfQ',
  profilePictureUserId: 101,
  profilePictureIngestion: 'Scanned',
  profilePictureNeedsReview: null,
  profilePictureModelRestricted: false,
  profilePictureBlockedFor: null,
  profilePictureType: 'image',
  profilePictureWidth: 512,
  profilePictureHeight: 512,
  // A server-owned key: imageForViewer strips it.
  profilePictureMetadata: {
    hash: 'U00000fQfQfQfQfQfQfQfQfQfQfQ',
    width: 512,
    ruleId: 'r-1',
    height: 512,
    size: 1234,
  },
  links: [
    { url: 'https://social.example.test/creator101', type: 'Social' },
    { url: 'https://shop.example.test/creator101', type: 'Sponsorship' },
  ],
  cosmetics: [
    {
      data: { variant: 'gold', lights: 3 },
      cosmeticId: 501,
      cosmeticName: 'Gold Badge',
      cosmeticDescription: 'For "gold" creators',
      cosmeticType: 'Badge',
      cosmeticSource: 'Trophy',
      cosmeticData: { url: '00000000-0000-4000-8000-000000009501', animated: false },
    },
    {
      data: null,
      cosmeticId: 503,
      cosmeticName: 'Frame',
      cosmeticDescription: null,
      cosmeticType: 'ProfileDecoration',
      cosmeticSource: 'Event',
      cosmeticData: { url: '00000000-0000-4000-8000-000000009503', offset: '10%', 2: 'x' },
    },
  ],
  modelCount: 12,
});

const FULL_STATS = {
  // Past 2^32: msgpackr packs it as a float64.
  downloadCountAllTime: 12345678901,
  thumbsUpCountAllTime: 789,
  followerCountAllTime: 4321,
  reactionCountAllTime: 98765,
  uploadCountAllTime: 55,
  generationCountAllTime: 3000000000,
};

// Banned, memorialized, no picture (its `image` kept), no stats row, no rank, nothing equipped.
const MINIMAL = userRow({
  id: 202,
  image: 'https://img.example.test/old-avatar-202.jpg',
  username: 'quiet202',
  muted: true,
  bannedAt: new Date('2026-01-02T03:04:05.006Z'),
  createdAt: new Date('2020-02-29T00:00:00.000Z'),
  publicSettings: null,
  settings: null,
  flags: 4,
});

// A picture under review: not served, and the `image` naming it is dropped.
const HELD = userRow({
  id: 303,
  image: 'https://img.example.test/00000000-0000-4000-8000-000000009303/original=true',
  username: 'held303',
  profilePictureId: 9303,
  profilePictureName: null,
  profilePictureUrl: '00000000-0000-4000-8000-000000009303',
  profilePictureNsfwLevel: 1,
  profilePictureHash: null,
  profilePictureUserId: 303,
  profilePictureIngestion: 'Scanned',
  profilePictureNeedsReview: 'minor',
  profilePictureModelRestricted: false,
  profilePictureBlockedFor: null,
  profilePictureType: 'image',
  profilePictureWidth: 100,
  profilePictureHeight: 100,
  profilePictureMetadata: null,
  modelCount: 1,
});

const HELD_STATS = {
  downloadCountAllTime: 0,
  thumbsUpCountAllTime: 0,
  followerCountAllTime: 1,
  reactionCountAllTime: 0,
  uploadCountAllTime: 2,
  generationCountAllTime: 0,
};

// ---- the cases ------------------------------------------------------------------------------------

const input = (json) => JSON.stringify({ json });
const signedIn = (id, isModerator = false) => ({ id, isModerator });

const SPECS = [
  // The web client's call for a signed-in browser: `{ id, authed: true }` (authedCacheBypassLink).
  {
    name: 'full',
    input: { id: 101, authed: true },
    viewer: signedIn(7),
    rows: { user: FULL, stats: FULL_STATS },
  },
  {
    name: 'minimal',
    input: { id: 202, authed: true },
    viewer: signedIn(7),
    rows: { user: MINIMAL },
  },
  {
    name: 'held-picture',
    input: { id: 303, authed: true },
    viewer: signedIn(7),
    rows: { user: HELD, stats: HELD_STATS },
  },
  // The creator's own card: no owner exception (the entry is shared by every viewer).
  {
    name: 'own',
    input: { id: 101, authed: true },
    viewer: signedIn(101),
    rows: { user: FULL, stats: FULL_STATS },
  },
  // `leaderboardId` is in the schema; getUserCreator destructures it and never reads it.
  {
    name: 'leaderboard-id',
    input: { id: 202, leaderboardId: 'overall' },
    viewer: signedIn(7),
    rows: { user: MINIMAL },
  },
  // An entry written before `excludeFromEventPoints` was in the record: the handler's mask assigns
  // it, after `showcaseHat` (JS appends a new own key).
  {
    name: 'entry-without-event-points',
    input: { id: 101, authed: true },
    viewer: signedIn(7),
    rows: { user: FULL, stats: FULL_STATS },
    entry: (record) => {
      delete record.excludeFromEventPoints;
      return record;
    },
  },
  // A page's in-process prefetch for a signed-out visitor (the model page's creator card, input
  // `{ id }`): no session, so no moderator: the same entry, the same mask. feed-go's public route hands
  // it back (signed-out answers are edge-cached in Node); its SSR serve endpoint serves it (§26.5).
  {
    name: 'signed-out',
    input: { id: 101 },
    viewer: null,
    rows: { user: FULL, stats: FULL_STATS },
  },
  // The system user: null, before anything is read.
  { name: 'system-user', input: { id: -1, authed: true }, viewer: signedIn(7), rows: {} },
  // What feed-go hands back (its tests assert the reason): a moderator sees both moderator-only
  // fields as they are; a username lookup reads the database, uncached.
  {
    name: 'moderator',
    input: { id: 101, authed: true },
    viewer: signedIn(9, true),
    rows: { user: FULL, stats: FULL_STATS },
  },
  {
    name: 'username',
    input: { username: 'Creator101', authed: true },
    viewer: signedIn(7),
    rows: { user: FULL, stats: FULL_STATS },
  },

  // ---- the fill's edge cases (feed-go fills a missing entry with these statements and this record,
  // and writes it back as `fill.packed`; each is also served from the entry it wrote) ---------------

  // The largest int4 ids, and stats past 2^53 (the INT8 parser's parseFloat already rounded them).
  {
    name: 'large-ids',
    input: { id: 2147483647, authed: true },
    viewer: signedIn(7),
    rows: {
      user: userRow({
        ...FULL,
        id: 2147483647,
        username: 'big',
        rankUserId: 2147483647,
        leaderboardRank: 2147483647,
        profilePictureId: 2147483646,
        profilePictureUserId: 2147483647,
        profilePictureWidth: 65536,
        profilePictureHeight: 4294967296,
        cosmetics: [{ ...FULL.cosmetics[0], cosmeticId: 2147483645 }],
        modelCount: 2147483647,
      }),
      stats: {
        downloadCountAllTime: 9007199254740992,
        thumbsUpCountAllTime: 18446744073709552000,
        followerCountAllTime: 4294967295,
        reactionCountAllTime: 4294967296,
        uploadCountAllTime: 127,
        generationCountAllTime: 128,
      },
    },
  },
  // Non-ASCII text everywhere a string reaches the record (a legacy username, settings, a link, a
  // cosmetic, the picture's name), integer-like keys in a JSON column (JS orders them first), an empty
  // key, and escapes. (A string holding U+2028 is one feed-go hands back after writing the entry: its
  // superjson writer escapes it, JSON.stringify does not; usercreator's own tests hold that.)
  {
    name: 'unicode',
    input: { id: 404, authed: true },
    viewer: signedIn(7),
    rows: {
      user: userRow({
        ...FULL,
        id: 404,
        username: 'créateur_ü',
        image: 'https://img.example.test/ünïcode-404.png',
        publicSettings: { b: '日本語 🎨', 10: 'ten', 2: 'two', a: 'tab\tnew\nline "q" \u00a0', '': 'empty' },
        settings: { creatorShop: { enabled: true } },
        links: [{ url: 'https://social.example.test/créateur', type: 'Social' }],
        cosmetics: [
          {
            ...FULL.cosmetics[0],
            cosmeticName: 'Médaille 🏅',
            cosmeticDescription: 'für Künstler',
            data: { label: '✨' },
          },
        ],
        profilePictureName: 'portrait-é.png',
        profilePictureUserId: 404,
        modelCount: 3,
      }),
      stats: FULL_STATS,
    },
  },
  // A picture blocked at ingestion that `image` names (any case, `%2D` for a dash): neither is served.
  {
    name: 'blocked-picture',
    input: { id: 505, authed: true },
    viewer: signedIn(7),
    rows: {
      user: userRow({
        ...FULL,
        id: 505,
        username: 'blocked505',
        image: 'https://img.example.test/00000000%2D0000%2D4000%2D8000%2D00000000950A/x.png',
        profilePictureUrl: '00000000-0000-4000-8000-00000000950a',
        profilePictureUserId: 505,
        profilePictureIngestion: 'Blocked',
      }),
      stats: FULL_STATS,
    },
  },
  // A block reason on a Scanned picture that `image` does not name: the picture is withheld, `image`
  // kept.
  {
    name: 'blocked-for-picture',
    input: { id: 506, authed: true },
    viewer: signedIn(7),
    rows: {
      user: userRow({
        ...FULL,
        id: 506,
        username: 'blockedfor506',
        profilePictureUserId: 506,
        profilePictureBlockedFor: 'AiNotVerified',
      }),
    },
  },
  // A mature picture made with a restricted model, a Blocked rating, an unrated one, one still
  // pending, one under appeal (not an owner-hidden hold, but under review): each withheld.
  {
    name: 'restricted-picture',
    input: { id: 507, authed: true },
    viewer: signedIn(7),
    rows: {
      user: userRow({
        ...FULL,
        id: 507,
        username: 'restricted507',
        profilePictureUserId: 507,
        profilePictureNsfwLevel: 8,
        profilePictureModelRestricted: true,
      }),
    },
  },
  {
    name: 'blocked-level-picture',
    input: { id: 508, authed: true },
    viewer: signedIn(7),
    rows: {
      user: userRow({
        ...FULL,
        id: 508,
        username: 'level508',
        image: 'https://img.example.test/00000000-0000-4000-8000-000000009101/original=true',
        profilePictureNsfwLevel: 32,
      }),
    },
  },
  {
    name: 'unrated-picture',
    input: { id: 509, authed: true },
    viewer: signedIn(7),
    rows: { user: userRow({ ...FULL, id: 509, username: 'unrated509', profilePictureNsfwLevel: 0 }) },
  },
  {
    name: 'pending-picture',
    input: { id: 510, authed: true },
    viewer: signedIn(7),
    rows: {
      user: userRow({ ...FULL, id: 510, username: 'pending510', profilePictureIngestion: 'Pending' }),
    },
  },
  {
    name: 'appeal-picture',
    input: { id: 511, authed: true },
    viewer: signedIn(7),
    rows: {
      user: userRow({
        ...FULL,
        id: 511,
        username: 'appeal511',
        image: 'https://img.example.test/00000000-0000-4000-8000-000000009101/original=true',
        profilePictureNeedsReview: 'appeal',
      }),
    },
  },
  // Optional values missing: a stats row of NULL sums, a rank row of NULLs, a picture with no name,
  // hash or size and a non-object metadata, settings that are not an object, a rated mature picture
  // made with an unrestricted model (served), an empty `image`, a NULL model count.
  {
    name: 'missing-optionals',
    input: { id: 606, authed: true },
    viewer: signedIn(7),
    rows: {
      user: userRow({
        id: 606,
        image: '',
        username: null,
        publicSettings: ['not', 'an', 'object'],
        settings: 'not an object',
        rankUserId: 606,
        profilePictureId: 9606,
        profilePictureName: null,
        profilePictureUrl: '00000000-0000-4000-8000-000000009606',
        profilePictureNsfwLevel: 4,
        profilePictureHash: null,
        profilePictureUserId: 606,
        profilePictureIngestion: 'Scanned',
        profilePictureModelRestricted: false,
        profilePictureType: 'video',
        profilePictureMetadata: [1, 'two'],
        cosmetics: [
          {
            data: null,
            cosmeticId: 1,
            cosmeticName: 'n',
            cosmeticDescription: null,
            cosmeticType: 'NamePlate',
            cosmeticSource: 'Claim',
            cosmeticData: null,
          },
        ],
        modelCount: null,
      }),
      stats: {
        downloadCountAllTime: null,
        thumbsUpCountAllTime: null,
        followerCountAllTime: 0,
        reactionCountAllTime: null,
        uploadCountAllTime: null,
        generationCountAllTime: null,
      },
    },
  },
  // `creatorShop.enabled` that is truthy but not `true`: not enabled; a picture's metadata of
  // server-owned keys only: `{}`.
  {
    name: 'shop-not-true',
    input: { id: 607, authed: true },
    viewer: signedIn(7),
    rows: {
      user: userRow({
        ...FULL,
        id: 607,
        username: 'shop607',
        settings: { creatorShop: { enabled: 'true' } },
        profilePictureMetadata: { ruleId: 'r', csamHold: true },
      }),
    },
  },
  // A deleted (or missing) creator: no row, NOT_FOUND, nothing written. feed-go hands it back.
  { name: 'deleted', input: { id: 707, authed: true }, viewer: signedIn(7), rows: {} },
  // The username lookups (uncached: no entry read or written): with an id too, the system user's name
  // in any case (null, before anything is read), and a name no user has (NOT_FOUND).
  {
    name: 'username-and-id',
    input: { username: 'creator101', id: 101, authed: true },
    viewer: signedIn(7),
    rows: { user: FULL, stats: FULL_STATS },
  },
  {
    name: 'username-system',
    input: { username: 'CivitAI', authed: true },
    viewer: signedIn(7),
    rows: {},
  },
  {
    name: 'username-unknown',
    input: { username: 'nobody_here', authed: true },
    viewer: signedIn(7),
    rows: {},
  },
];

// ---- run ------------------------------------------------------------------------------------------

async function run(spec, store, queries) {
  current = { spec, store, cacheReads: [], db: recordingDb(queries) };
  const ctx = spec.viewer
    ? {
        user: {
          id: spec.viewer.id,
          username: `user${spec.viewer.id}`,
          isModerator: spec.viewer.isModerator,
        },
      }
    : {};
  const parsed = getUserByUsernameSchema.parse(spec.input);
  try {
    return {
      value: await getUserCreatorHandler({ ctx, input: parsed }),
      cacheReads: current.cacheReads,
    };
  } catch (e) {
    return { error: e.code ?? e.message, cacheReads: current.cacheReads };
  }
}

const cases = [];
for (const spec of SPECS) {
  const store = {};
  const fillQueries = [];
  const fill = await run(spec, store, fillQueries);
  if (fill.error && fill.error !== 'NOT_FOUND')
    throw new Error(`${spec.name}: the fill failed: ${fill.error}`);
  const key = `${USER_CREATOR_KEY}:${spec.input.id}`;
  let entry = null;
  let written = null;
  let packed = null;
  if (store[key]) {
    let record = unpack(store[key]);
    written = mark(record);
    // The bytes the fill wrote, `cachedAt` = CACHED_AT: what feed-go's write-back must write.
    packed = store[key].toString('base64');
    if (spec.entry) {
      record = spec.entry(record);
      store[key] = Buffer.from(pack(record));
    }
    entry = { key, value: mark(record), packed: store[key].toString('base64') };
  }
  const hitQueries = [];
  const hit = await run(spec, store, hitQueries);
  const record = {
    name: spec.name,
    input: input(spec.input),
    viewer: spec.viewer,
    fill: { queries: fillQueries, cacheReads: fill.cacheReads, written, packed },
    entry,
    hit: { queries: hitQueries, cacheReads: hit.cacheReads },
  };
  // The fill's own answer (the lookup's record, never read back from the cache): what feed-go answers
  // on a miss it fills.
  if (fill.error) record.fill.error = fill.error;
  else {
    record.fill.superjsonBody = JSON.stringify({
      result: { data: superjson.serialize(fill.value) },
    });
    record.fill.devalueBody = devalueBody(fill.value);
  }
  if (hit.error) record.error = hit.error;
  else {
    record.superjsonBody = JSON.stringify({ result: { data: superjson.serialize(hit.value) } });
    record.devalueBody = devalueBody(hit.value);
  }
  cases.push(record);
}

mkdirSync(OUT, { recursive: true });
const lines = [
  `{"cache": ${JSON.stringify(cacheOptions)}, "cachedAt": ${JSON.stringify(CACHED_AT.toISOString())},`,
  '"statements": [',
  statements.map((sql) => ` ${JSON.stringify(sql)}`).join(',\n'),
  '], "cases": [',
  cases.map((c) => ` ${JSON.stringify(c)}`).join(',\n'),
  ']}',
];
writeFileSync(join(OUT, 'cases.json'), lines.join('\n') + '\n');
console.log(`wrote ${cases.length} cases to ${OUT}`);
// The app's clients (redis, Flipt) hold the loop open.
process.exit(0);
