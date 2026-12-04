// Writes testdata/golden/comment-section-route/cases.json: what the REAL `commentv3.getSection`
// handler (src/server/controllers/commentv3.controller.ts, getCommentSectionHandler) answers on the
// image and model sections for signed-in sessions, and every statement it sends to get there.
//
//   TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-comment-section-route.mjs
//
// (from the repo root, with the repo's node_modules and the event-engine-common submodule.) The
// handler and everything it calls run as they are: the section visibility (commentSurfaces' image
// and model rules, assertImageVisibleToViewer's statement, the owner block check), the excluded
// authors (getCommentExcludedUserIds, isViewerContentOwner, boundExcludedUserIds), the read core
// over PGlite (the comment-section seed), the authors' pictures and cosmetics
// (getCosmeticsAndProfilePicturesForUsers, the showcase hat outside its window) and the answer's
// shape. Only the process boundaries are replaced, each from the case:
//   - the CommentV3 reads (kyselyV3Read): a Kysely over PGlite holding the comment-section seed,
//     recording each statement, its parameters and its rows;
//   - the image visibility read (loadKyselyDb's kyselyRead): recorded, answered with the case's row;
//   - Prisma (dbRead): the model and image reads, answered from the case and recorded;
//   - the hidden, blocked and blocked-by caches (user-preferences.service's getCached): the case's lists;
//   - every createCachedObject cache's fetch: the case's records for that cache's key;
//   - the profanity mask: off (every `maskedContent` undefined), or on over text it leaves clean (null).
// The answer is then written as both wire formats with the repo's superjson and devalue.
//
// For feed-go, each case also carries the cache-cluster entries the same records are in Redis as
// (msgpackr-packed, pack.mjs): the hidden-preferences hash and the three user caches, every author
// without a record holding a notFound marker. src/server/__tests__/feed-go-comment-section-route.test.ts
// runs the real handler again in the app's tests; internal/server/commentv3_golden_test.go holds the
// Go route to this file.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { packMarked } from './pack.mjs';
import { devalueBody } from './devalue-body.mjs';

const REPO = process.cwd();
const OUT = join(REPO, 'apps/feed-go/testdata/golden/comment-section-route');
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

/** The case being run: every stub answers from it. */
let current = null;
const statements = [];
const envValues = {
  LOGGING: [],
  NEXT_PUBLIC_CIVITAI_LINK: 'https://civitai.com',
  S3_UPLOAD_ENDPOINT: 'https://s3.example.test',
};

const load = Module._load;
let realCacheHelpers = null;
Module._load = function (request, ...rest) {
  if (/(^|\/)env\/server(\.ts)?$/.test(request))
    return {
      env: new Proxy(envValues, { get: (t, k) => t[k] }),
      isProd: false,
      isDev: false,
      isTest: true,
    };
  if (/server\/db\/client(\.ts)?$/.test(request)) {
    const db = new Proxy(
      {},
      {
        get: (_, model) =>
          new Proxy(
            {},
            { get: (_, op) => async (args) => prismaCall(String(model), String(op), args) }
          ),
      }
    );
    return { dbRead: db, dbWrite: db };
  }
  if (/server\/db\/kyselyDb(\.ts)?$/.test(request)) {
    const real = load.call(this, request, ...rest);
    // Read at each call (the modules access the export, never a copy), so each case gets its own.
    const stub = { ...real };
    for (const name of ['kyselyV3Read', 'kyselyRead'])
      Object.defineProperty(stub, name, { get: () => current.v3Db, enumerable: true });
    return stub;
  }
  if (/server\/db\/kyselyDb\.lazy(\.ts)?$/.test(request))
    return { loadKyselyDb: async () => ({ kyselyRead: current.visibilityDb }) };
  if (/profanity-mask\.service(\.ts)?$/.test(request))
    return {
      maskProfanityInHtml: async (htmls) =>
        htmls.map(() => (current.spec.masking === 'on-clean' ? null : undefined)),
      maskProfanityInChat: async (texts) => texts.map(() => undefined),
    };
  if (/server\/utils\/cache-helpers(\.ts)?$/.test(request)) {
    realCacheHelpers ??= load.call(this, request, ...rest);
    return {
      ...realCacheHelpers,
      createCachedObject: (opts) => ({
        ...realCacheHelpers.createCachedObject(opts),
        fetch: async (ids) => cacheFetch(opts.key, ids),
      }),
    };
  }
  return load.call(this, request, ...rest);
};

const { serverSchema } = await import(join(REPO, 'src/env/server-schema.ts'));
for (const [key, field] of Object.entries(serverSchema.shape)) {
  try {
    const parsed = field.parse(undefined);
    if (parsed !== undefined && !(key in envValues)) envValues[key] = parsed;
  } catch {
    // no default
  }
}

const golden = await import(
  join(REPO, 'src/server/services/commentv3/__tests__/feed-go-section-golden.ts')
);
const { getCommentSectionHandler } = await import(
  join(REPO, 'src/server/controllers/commentv3.controller.ts')
);
const prefs = await import(join(REPO, 'src/server/services/user-preferences.service.ts'));
const { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } = await import(
  join(REPO, 'node_modules/kysely/dist/esm/index.js')
);
const { PGlite } = await import(join(REPO, 'node_modules/@electric-sql/pglite/dist/index.js'));
const { ltree } = await import(
  join(REPO, 'node_modules/@electric-sql/pglite/dist/contrib/ltree.js')
);
const superjson = (await import(join(REPO, 'node_modules/superjson/dist/index.js'))).default;

const list = (ids) => ids.map((id) => ({ id, username: `user${id}` }));
for (const [cache, field] of [
  [prefs.HiddenUsers, 'hidden'],
  [prefs.BlockedByUsers, 'blockedBy'],
  [prefs.BlockedUsers, 'blocked'],
])
  cache.getCached = async ({ userId }) => {
    if (userId !== current.spec.viewer.id) throw new Error(`prefs read for ${userId}`);
    return list(current.spec.prefs[field]);
  };

function prismaCall(model, op, args) {
  // The image's own row answers its owner read (getThreadEntityOwnerId).
  const image = current.spec.image?.visible ? { userId: current.spec.image.ownerId } : null;
  const answer = { 'image.findUnique': image, ...current.spec.prisma }[`${model}.${op}`];
  if (answer === undefined)
    throw new Error(`${current.spec.name}: unexpected prisma ${model}.${op}`);
  const select = Object.keys(args.select ?? {});
  const result = answer === null ? null : Object.fromEntries(select.map((k) => [k, answer[k]]));
  current.prisma.push({ call: `${model}.${op}`, args, result });
  return result;
}

const CACHE_KEYS = {
  'packed:caches:profile-pictures:v5': 'profilePictures',
  'packed:caches:user-cosmetics': 'userCosmetics',
  'packed:caches:cosmetics2': 'cosmetics',
};
function cacheFetch(key, ids) {
  const name = CACHE_KEYS[key];
  if (!name) throw new Error(`${current.spec.name}: unexpected cache ${key}`);
  current.cacheReads.push({ cache: name, ids: [...ids] });
  const table = CACHES[name];
  return Object.fromEntries(ids.filter((id) => table[id]).map((id) => [id, table[id]]));
}

/** A row value as JSON carries it (as feed-go-section-golden's recorder writes them). */
const plain = (v) => (v instanceof Date ? v.toISOString() : typeof v === 'bigint' ? Number(v) : v);

/** loadKyselyDb's kyselyRead: records the statement and answers with the case's image row. */
function visibilityDb(log) {
  const connection = {
    async executeQuery(compiled) {
      let statement = statements.indexOf(compiled.sql);
      if (statement < 0) statement = statements.push(compiled.sql) - 1;
      const rows = current.spec.image.visible
        ? [{ ...IMAGE_ROW, userId: current.spec.image.ownerId }]
        : [];
      const columns = Object.keys(IMAGE_ROW);
      log.push({
        statement,
        parameters: compiled.parameters.map(plain),
        columns,
        rows: rows.map((r) => columns.map((c) => plain(r[c]))),
      });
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

const IMAGE_ROW = {
  id: 12,
  userId: 0,
  nsfwLevel: 1,
  postId: 40,
  ingestion: 'Scanned',
  blockedFor: null,
  visibleSignedOut: null,
};

// ---- the user caches every case reads (the same records in Node and, packed, in Redis) ----------

const CACHED_AT = '2026-12-03T10:00:00.000Z';
const CACHES = {
  profilePictures: {
    2: {
      id: 9102,
      name: 'avatar.png',
      url: '00000000-0000-4000-8000-000000009102',
      nsfwLevel: 1,
      hash: 'U00000fQfQfQfQfQfQfQfQfQfQfQ',
      userId: 2,
      ingestion: 'Scanned',
      type: 'image',
      width: 512,
      height: 512,
      metadata: { hash: 'U00000fQfQfQfQfQfQfQfQfQfQfQ', width: 512, height: 512, size: 1234 },
    },
    // A server-owned key in the metadata: imageForViewer strips it.
    3: {
      id: 9103,
      name: null,
      url: '00000000-0000-4000-8000-000000009103',
      nsfwLevel: 2,
      hash: null,
      userId: 3,
      ingestion: 'Scanned',
      type: 'image',
      width: 640,
      height: 480,
      metadata: { width: 640, ruleId: 'r-1', height: 480, ruleReason: 'held' },
    },
    7: {
      id: 9107,
      name: 'seven.webp',
      url: '00000000-0000-4000-8000-000000009107',
      nsfwLevel: 1,
      hash: 'U11111fQfQfQfQfQfQfQfQfQfQfQ',
      userId: 7,
      ingestion: 'Scanned',
      type: 'image',
      width: 100,
      height: 100,
      metadata: null,
    },
  },
  userCosmetics: {
    // A badge with its own data, a sidebar background (left out of every comment), and an id the
    // cosmetics cache does not hold (left out too).
    2: {
      userId: 2,
      cosmetics: [
        { cosmeticId: 501, data: { variant: 'gold', lights: 3 } },
        { cosmeticId: 502, data: null },
        { cosmeticId: 599, data: null },
        { cosmeticId: 503, data: { url: '00000000-0000-4000-8000-000000009503' } },
      ],
    },
    // The same badge as user 2 (one cosmetic record for both), its own data an empty object: one
    // instance in every comment of theirs.
    7: { userId: 7, cosmetics: [{ cosmeticId: 501, data: {} }] },
    // A badge whose data is an empty object, worn by two users (one instance for both), and a record
    // missing its `source` (undefined in the answer).
    4: { userId: 4, cosmetics: [{ cosmeticId: 504, data: null }] },
    9: {
      userId: 9,
      cosmetics: [
        { cosmeticId: 504, data: [] },
        { cosmeticId: 505, data: null },
      ],
    },
    3: { userId: 3, cosmetics: [] },
  },
  cosmetics: {
    501: {
      id: 501,
      name: 'Gold Badge',
      type: 'Badge',
      data: { url: '00000000-0000-4000-8000-000000009501', animated: false },
      source: 'Trophy',
      flags: 0,
    },
    502: {
      id: 502,
      name: 'Sidebar',
      type: 'SidebarBackground',
      data: { url: '00000000-0000-4000-8000-000000009502' },
      source: 'Purchase',
      flags: 0,
    },
    503: {
      id: 503,
      name: 'Frame "One"',
      type: 'ProfileDecoration',
      data: { url: '00000000-0000-4000-8000-000000009503', offset: '10%' },
      source: 'Event',
      flags: 2,
    },
    504: { id: 504, name: 'Plain', type: 'Badge', data: {}, source: 'Claim', flags: 0 },
    505: { id: 505, name: 'No source', type: 'NamePlate', data: { color: 'red' }, flags: 0 },
  },
};

// ---- the cases ------------------------------------------------------------------------------------

const input = (json) => JSON.stringify({ json });
const IMAGE = { entityType: 'image', entityId: 12 };
const MODEL = { entityType: 'model', entityId: 3 };
const noPrefs = { hidden: [], blockedBy: [], blocked: [] };
const model = (status, userId, poi = false) => ({
  'model.findUnique': { status, userId, poi },
});

const SPECS = [
  {
    // The sort left to the schema's default (Oldest); a hidden and a blocked author.
    name: 'image-music-on',
    input: { ...IMAGE },
    viewer: { id: 1 },
    music: true,
    prefs: { hidden: [6], blockedBy: [], blocked: [8] },
    image: { visible: true, ownerId: 50 },
    masking: 'off',
  },
  {
    // The next page, with the transport key an infinite query adds; songs off for the viewer, and
    // a user who blocked the viewer (the viewer does not own the image, so they stay excluded).
    name: 'image-music-off-page-2',
    input: { ...IMAGE, sort: 'Oldest', direction: 'forward' },
    cursorFrom: 'image-music-on',
    viewer: { id: 1 },
    music: false,
    prefs: { hidden: [], blockedBy: [4], blocked: [] },
    image: { visible: true, ownerId: 50 },
    masking: 'off',
  },
  {
    // The viewer owns the image: users who blocked them are not excluded on it (the owner read runs
    // because the blocked-by list is not empty). Masking on, over text it leaves clean.
    name: 'image-owner-newest-masking-on',
    input: { ...IMAGE, sort: 'Newest' },
    viewer: { id: 1 },
    music: true,
    prefs: { hidden: [6], blockedBy: [4, 9], blocked: [] },
    image: { visible: true, ownerId: 1 },
    masking: 'on-clean',
  },
  {
    // Not the viewer's image: users who blocked them stay excluded. Masking on, over clean text.
    name: 'image-newest-masking-on',
    input: { ...IMAGE, sort: 'Newest' },
    viewer: { id: 1 },
    music: true,
    prefs: { hidden: [6], blockedBy: [4, 9], blocked: [] },
    image: { visible: true, ownerId: 50 },
    masking: 'on-clean',
  },
  {
    // `hidden` means nothing on an image section: hidden comments stay folded in; no counts.
    name: 'image-reactions-hidden-ignored',
    input: { ...IMAGE, sort: 'Most Reactions', hidden: true },
    viewer: { id: 2 },
    music: true,
    prefs: noPrefs,
    image: { visible: true, ownerId: 50 },
    masking: 'off',
  },
  {
    name: 'image-not-visible',
    input: { ...IMAGE },
    viewer: { id: 1 },
    music: true,
    prefs: noPrefs,
    image: { visible: false },
    masking: 'off',
  },
  {
    // The image's owner blocked the viewer: not found.
    name: 'image-owner-blocked-viewer',
    input: { ...IMAGE },
    viewer: { id: 1 },
    music: false,
    prefs: { hidden: [], blockedBy: [70], blocked: [] },
    image: { visible: true, ownerId: 70 },
    masking: 'off',
  },
  {
    // A published model: hidden comments left out, counted on the first page.
    name: 'model-first-page',
    input: { ...MODEL, sort: 'Oldest' },
    viewer: { id: 1 },
    music: true,
    prefs: { hidden: [6], blockedBy: [], blocked: [] },
    prisma: model('Published', 50),
    masking: 'off',
  },
  {
    name: 'model-hidden-only',
    input: { ...MODEL, hidden: true },
    viewer: { id: 1 },
    music: false,
    prefs: noPrefs,
    prisma: model('Published', 50),
    masking: 'off',
  },
  {
    // The owner's draft, past a cursor (no counts), with a user who blocked them (not excluded on
    // their own model: the owner read runs).
    name: 'model-owner-draft-cursor',
    input: { ...MODEL, cursor: 'start' },
    viewer: { id: 1 },
    music: true,
    prefs: { hidden: [], blockedBy: [2], blocked: [] },
    prisma: model('Draft', 1),
    masking: 'on-clean',
  },
  {
    // A published model past a cursor (no counts), masking on.
    name: 'model-cursor-masking-on',
    input: { ...MODEL, cursor: 'start' },
    viewer: { id: 1 },
    music: true,
    prefs: { hidden: [], blockedBy: [2], blocked: [] },
    prisma: model('Published', 50),
    masking: 'on-clean',
  },
  {
    name: 'model-poi-not-owner',
    input: { ...MODEL },
    viewer: { id: 1 },
    music: true,
    prefs: noPrefs,
    prisma: model('Published', 50, true),
    masking: 'off',
  },
  {
    name: 'model-draft-not-owner',
    input: { ...MODEL },
    viewer: { id: 1 },
    music: true,
    prefs: noPrefs,
    prisma: model('Draft', 50),
    masking: 'off',
  },
  {
    name: 'model-missing',
    input: { entityType: 'model', entityId: 4 },
    viewer: { id: 1 },
    music: true,
    prefs: noPrefs,
    prisma: { 'model.findUnique': null },
    masking: 'off',
  },
];

// ---- run ------------------------------------------------------------------------------------------

/** The Redis entries feed-go reads for the authors and the viewer: records, else notFound markers. */
function redisFor(spec, authorIds) {
  const packed = {};
  const put = (prefix, id, value) => {
    packed[`${prefix}:${id}`] = { value, packed: packMarked(value) };
  };
  const cachedAt = { $date: CACHED_AT };
  for (const id of authorIds) {
    const pp = CACHES.profilePictures[id];
    put(
      'packed:caches:profile-pictures:v5',
      id,
      pp ? { ...pp, cachedAt } : { userId: id, notFound: true, cachedAt }
    );
    const uc = CACHES.userCosmetics[id];
    put(
      'packed:caches:user-cosmetics',
      id,
      uc ? { ...uc, cachedAt } : { userId: id, notFound: true, cachedAt }
    );
  }
  for (const [id, c] of Object.entries(CACHES.cosmetics))
    put('packed:caches:cosmetics2', id, { ...c, cachedAt });
  // An equipped cosmetic with no record: its notFound marker (the lookup found none).
  for (const uc of Object.values(CACHES.userCosmetics))
    for (const { cosmeticId } of uc.cosmetics)
      if (!CACHES.cosmetics[cosmeticId])
        put('packed:caches:cosmetics2', cosmeticId, { id: cosmeticId, notFound: true, cachedAt });
  const fields = {
    'hidden-users-5': packMarked(list(spec.prefs.hidden)),
    'blocked-by-users-2': packMarked(list(spec.prefs.blockedBy)),
    'blocked-users-2': packMarked(list(spec.prefs.blocked)),
  };
  return { packed, hiddenPrefs: { key: `packed:user:${spec.viewer.id}:hidden-prefs`, fields } };
}

const pg = new PGlite({ extensions: { ltree } });
await pg.exec(golden.goldenSeed());
const cases = [];
const nextCursorOf = new Map();
for (const spec of SPECS) {
  const queries = [];
  const json = { ...spec.input };
  if (spec.cursorFrom) {
    const cursor = nextCursorOf.get(spec.cursorFrom);
    if (!cursor) throw new Error(`${spec.name}: ${spec.cursorFrom} has no next page`);
    json.cursor = cursor;
  }
  current = {
    spec,
    prisma: [],
    cacheReads: [],
    v3Db: golden.recordingDb(pg, queries, statements),
    visibilityDb: visibilityDb(queries),
  };
  const ctx = {
    user: { id: spec.viewer.id, username: `user${spec.viewer.id}`, isModerator: false },
    features: { music: spec.music },
  };
  // The router's input: the schema's parse (default sort, transport keys stripped).
  const parsed = {
    entityType: json.entityType,
    entityId: json.entityId,
    sort: json.sort ?? 'Oldest',
    ...(json.cursor !== undefined && { cursor: json.cursor }),
    ...(json.hidden !== undefined && { hidden: json.hidden }),
  };
  const record = {
    name: spec.name,
    input: input(json),
    viewer: spec.viewer,
    music: spec.music,
    masking: spec.masking,
    prefs: spec.prefs,
  };
  let value;
  try {
    value = await getCommentSectionHandler({ ctx, input: parsed });
  } catch (e) {
    record.error = e.code ?? e.message;
  }
  record.queries = queries;
  record.prisma = current.prisma;
  record.cacheReads = current.cacheReads;
  const authorIds = value
    ? [...new Set(value.comments.flatMap((c) => (c.user ? [c.user.id] : [])))]
    : [];
  record.redis = redisFor(spec, authorIds);
  if (value) {
    nextCursorOf.set(spec.name, value.nextCursor);
    record.superjsonBody = JSON.stringify({ result: { data: superjson.serialize(value) } });
    record.devalueBody = devalueBody(value);
  }
  cases.push(record);
}
await pg.close();

mkdirSync(OUT, { recursive: true });
const lines = [
  '{"statements": [',
  statements.map((sql) => ` ${JSON.stringify(sql)}`).join(',\n'),
  '], "cases": [',
  cases.map((c) => ` ${JSON.stringify(c)}`).join(',\n'),
  ']}',
];
writeFileSync(join(OUT, 'cases.json'), lines.join('\n') + '\n');
console.log(`wrote ${cases.length} cases to ${OUT}`);
// The app's clients (redis, Flipt) hold the loop open.
process.exit(0);
