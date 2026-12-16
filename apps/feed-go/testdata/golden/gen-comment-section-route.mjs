// Writes testdata/golden/comment-section-route/cases.json: what the REAL `commentv3.getSection`
// handler (src/server/controllers/commentv3.controller.ts, getCommentSectionHandler) answers on the
// image, model, post and article sections for signed-in sessions, and every statement it sends to get
// there.
//
// A post's visibility is a Prisma `where` (getPostCommentsVisibility), so it is not answered from the
// case: the real Prisma client runs it over PGlite (src/__tests__/pglite-prisma.ts) holding POST_SEED,
// and the case records the call and what the database answered. `postSeed` in the output is that SQL,
// so feed-go's integration test runs its own statement over the same rows.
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
//   - Prisma (dbRead): the model, image and article reads, answered from the case and recorded; the
//     post reads run on the post database (above) and are recorded;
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
  // The orchestrator caller module builds its default client at import; nothing calls it.
  ORCHESTRATOR_ENDPOINT: 'https://orchestrator.example.test',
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
      maskProfanityInHtml: async (htmls) => htmls.map(() => null),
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
const { startPglitePrisma } = await import(join(REPO, 'src/__tests__/pglite-prisma.ts'));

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

/**
 * A Prisma call's arguments as the case records them: a Date within a minute of the clock (the
 * `new Date()` getPostDetailVisibility builds) is `"<now>"`, so the recorded call does not move from
 * run to run and a fixed date would not pass for it.
 */
function recordedArgs(v) {
  if (v instanceof Date) {
    if (Math.abs(v.getTime() - Date.now()) > 60_000)
      throw new Error(`a fixed date in a call: ${v}`);
    return '<now>';
  }
  if (Array.isArray(v)) return v.map(recordedArgs);
  if (v && typeof v === 'object')
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, recordedArgs(x)]));
  return v;
}

async function prismaCall(model, op, args) {
  if (model === 'post') {
    if (op !== 'findFirst' && op !== 'findUnique')
      throw new Error(`${current.spec.name}: unexpected prisma post.${op}`);
    const result = await postDb.prisma.post[op](args);
    current.prisma.push({ call: `post.${op}`, args: recordedArgs(args), result });
    return result;
  }
  // The image's own row answers its owner read (getThreadEntityOwnerId).
  const image = current.spec.image?.visible ? { userId: current.spec.image.ownerId } : null;
  const answer = { 'image.findUnique': image, ...current.spec.prisma }[`${model}.${op}`];
  if (answer === undefined)
    throw new Error(`${current.spec.name}: unexpected prisma ${model}.${op}`);
  const select = Object.keys(args.select ?? {});
  const result = answer === null ? null : Object.fromEntries(select.map((k) => [k, answer[k]]));
  current.prisma.push({ call: `${model}.${op}`, args: recordedArgs(args), result });
  return result;
}

// ---- the post database: the tables getPostCommentsVisibility reads, with their production types ----

const POST_OWNER = 7;
/** Post rows: id, userId, modelVersionId, publishedAt, nsfwLevel, collectionId, tosViolation,
 * availability, and unlisted (which the rule does not read, set where a case shows it is not read). */
const POSTS = [
  // A public post: published, rated.
  { id: 40 },
  // Unpublished.
  { id: 41, publishedAt: null },
  // Published but unrated (nsfwLevel 0: not yet scanned, or reset by a moderator).
  { id: 42, nsfwLevel: 0 },
  // Removed for a ToS violation, Private and unlisted: its owner's only.
  { id: 43, tosViolation: true, availability: 'Private', unlisted: true },
  // A public post whose thread is locked (the comment seed's topic).
  { id: 44 },
  // Scheduled: published in the future.
  { id: 45, publishedAt: '2099-01-01 00:00:00' },
  // Each browsing level past PG: none is read.
  { id: 46, nsfwLevel: 2 },
  { id: 47, nsfwLevel: 4 },
  { id: 48, nsfwLevel: 8 },
  { id: 49, nsfwLevel: 16 },
  { id: 50, nsfwLevel: 32 },
  // On a version of an NSFW model (not poi): the model's rating is not read.
  { id: 51, nsfwLevel: 16, modelVersionId: 162 },
  // On a poi model someone else owns.
  { id: 52, modelVersionId: 160 },
  // On a poi model the viewer owns.
  { id: 53, modelVersionId: 161 },
  // Unpublished, in a collection the viewer manages.
  { id: 54, publishedAt: null, collectionId: 70 },
  // Unpublished, in a collection the viewer contributes to without MANAGE (another user manages it).
  { id: 55, publishedAt: null, collectionId: 71 },
  // Unpublished, in a collection the viewer manages, on a poi model someone else owns.
  { id: 56, publishedAt: null, collectionId: 70, modelVersionId: 160 },
  // The viewer's own unpublished post on a poi model someone else owns.
  { id: 58, userId: 1, publishedAt: null, modelVersionId: 160 },
  // Removed for a ToS violation (public otherwise): its owner's only.
  { id: 59, tosViolation: true },
  // Private (public otherwise): its owner's only.
  { id: 60, availability: 'Private' },
  // Private, in a collection the viewer manages: a manager is refused it.
  { id: 61, availability: 'Private', collectionId: 70 },
  // Removed for a ToS violation, in a collection the viewer manages: a manager is refused it.
  { id: 62, tosViolation: true, collectionId: 70 },
  // Each other availability, and unlisted: open.
  { id: 63, availability: 'Unsearchable' },
  { id: 64, availability: 'EarlyAccess' },
  { id: 65, unlisted: true },
].map((p) => ({
  userId: POST_OWNER,
  modelVersionId: null,
  publishedAt: '2021-02-01 00:00:00',
  nsfwLevel: 1,
  collectionId: null,
  tosViolation: false,
  availability: 'Public',
  unlisted: false,
  ...p,
}));
const sqlValue = (v) =>
  v === null ? 'NULL' : typeof v === 'string' ? `'${v.replaceAll("'", "''")}'` : String(v);
const POST_SEED = [
  `CREATE TYPE "Availability" AS ENUM ('Public', 'Unsearchable', 'Private', 'EarlyAccess');`,
  `CREATE TYPE "CollectionContributorPermission" AS ENUM ('VIEW', 'ADD', 'ADD_REVIEW', 'MANAGE');`,
  `CREATE TABLE "Model" (id integer PRIMARY KEY, "userId" integer NOT NULL, poi boolean NOT NULL DEFAULT false, nsfw boolean NOT NULL DEFAULT false);`,
  `CREATE TABLE "ModelVersion" (id integer PRIMARY KEY, "modelId" integer NOT NULL REFERENCES "Model"(id));`,
  `CREATE TABLE "Collection" (id integer PRIMARY KEY, "userId" integer NOT NULL);`,
  `CREATE TABLE "CollectionContributor" ("userId" integer NOT NULL, "collectionId" integer NOT NULL REFERENCES "Collection"(id), permissions "CollectionContributorPermission"[] NOT NULL, PRIMARY KEY ("userId", "collectionId"));`,
  `CREATE TABLE "Post" (id integer PRIMARY KEY, "userId" integer NOT NULL, "modelVersionId" integer REFERENCES "ModelVersion"(id), "publishedAt" timestamp(3), "nsfwLevel" integer NOT NULL DEFAULT 0, "collectionId" integer REFERENCES "Collection"(id), "tosViolation" boolean NOT NULL DEFAULT false, availability "Availability" NOT NULL DEFAULT 'Public', unlisted boolean NOT NULL DEFAULT false);`,
  `INSERT INTO "Model" (id, "userId", poi, nsfw) VALUES (60, 50, true, false), (61, 1, true, false), (62, 50, false, true);`,
  `INSERT INTO "ModelVersion" (id, "modelId") VALUES (160, 60), (161, 61), (162, 62);`,
  `INSERT INTO "Collection" (id, "userId") VALUES (70, 50), (71, 50);`,
  `INSERT INTO "CollectionContributor" ("userId", "collectionId", permissions) VALUES (1, 70, '{ADD,MANAGE}'), (1, 71, '{VIEW,ADD}'), (2, 71, '{MANAGE}');`,
  `INSERT INTO "Post" (id, "userId", "modelVersionId", "publishedAt", "nsfwLevel", "collectionId", "tosViolation", availability, unlisted) VALUES`,
  POSTS.map(
    (p) =>
      `  (${[
        p.id,
        p.userId,
        p.modelVersionId,
        p.publishedAt,
        p.nsfwLevel,
        p.collectionId,
        p.tosViolation,
        p.availability,
        p.unlisted,
      ]
        .map(sqlValue)
        .join(', ')})`
  ).join(',\n') + ';',
].join('\n');
const postOwner = (id) => POSTS.find((p) => p.id === id)?.userId ?? null;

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
  },
  {
    // Not the viewer's image: users who blocked them stay excluded. Masking on, over clean text.
    name: 'image-newest-masking-on',
    input: { ...IMAGE, sort: 'Newest' },
    viewer: { id: 1 },
    music: true,
    prefs: { hidden: [6], blockedBy: [4, 9], blocked: [] },
    image: { visible: true, ownerId: 50 },
  },
  {
    // `hidden` means nothing on an image section: hidden comments stay folded in; no counts.
    name: 'image-reactions-hidden-ignored',
    input: { ...IMAGE, sort: 'Most Reactions', hidden: true },
    viewer: { id: 2 },
    music: true,
    prefs: noPrefs,
    image: { visible: true, ownerId: 50 },
  },
  {
    name: 'image-not-visible',
    input: { ...IMAGE },
    viewer: { id: 1 },
    music: true,
    prefs: noPrefs,
    image: { visible: false },
  },
  {
    // The image's owner blocked the viewer: not found.
    name: 'image-owner-blocked-viewer',
    input: { ...IMAGE },
    viewer: { id: 1 },
    music: false,
    prefs: { hidden: [], blockedBy: [70], blocked: [] },
    image: { visible: true, ownerId: 70 },
  },
  {
    // A published model: hidden comments left out, counted on the first page.
    name: 'model-first-page',
    input: { ...MODEL, sort: 'Oldest' },
    viewer: { id: 1 },
    music: true,
    prefs: { hidden: [6], blockedBy: [], blocked: [] },
    prisma: model('Published', 50),
  },
  {
    name: 'model-hidden-only',
    input: { ...MODEL, hidden: true },
    viewer: { id: 1 },
    music: false,
    prefs: noPrefs,
    prisma: model('Published', 50),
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
  },
  {
    // A published model past a cursor (no counts), masking on.
    name: 'model-cursor-masking-on',
    input: { ...MODEL, cursor: 'start' },
    viewer: { id: 1 },
    music: true,
    prefs: { hidden: [], blockedBy: [2], blocked: [] },
    prisma: model('Published', 50),
  },
  {
    name: 'model-poi-not-owner',
    input: { ...MODEL },
    viewer: { id: 1 },
    music: true,
    prefs: noPrefs,
    prisma: model('Published', 50, true),
  },
  {
    name: 'model-draft-not-owner',
    input: { ...MODEL },
    viewer: { id: 1 },
    music: true,
    prefs: noPrefs,
    prisma: model('Draft', 50),
  },
  {
    name: 'model-missing',
    input: { entityType: 'model', entityId: 4 },
    viewer: { id: 1 },
    music: true,
    prefs: noPrefs,
    prisma: { 'model.findUnique': null },
  },
  ...POST_SPECS(),
  ...ARTICLE_SPECS(),
];

/** Post sections: every branch of getPostCommentsVisibility, read on the post database. */
function POST_SPECS() {
  const post = (entityId, extra = {}) => ({ entityType: 'post', entityId, ...extra });
  const spec = (name, input, extra = {}) => ({
    name,
    input,
    viewer: { id: 1 },
    music: true,
    prefs: noPrefs,
    ...extra,
  });
  return [
    // A hidden and a blocked author left out; hidden comments folded in (as on an image).
    spec('post-public', post(40), { prefs: { hidden: [6], blockedBy: [], blocked: [8] } }),
    spec('post-public-page-2', post(40, { sort: 'Oldest', direction: 'forward' }), {
      cursorFrom: 'post-public',
      music: false,
      prefs: { hidden: [6], blockedBy: [], blocked: [8] },
    }),
    spec('post-public-newest', post(40, { sort: 'Newest' })),
    // `hidden` means nothing on a post section; no counts.
    spec('post-hidden-input-ignored', post(40, { sort: 'Most Reactions', hidden: true })),
    // The post's owner blocked the viewer: no owner block check on a post, their comments left out.
    spec('post-owner-blocked-viewer', post(40), {
      prefs: { hidden: [], blockedBy: [7], blocked: [] },
    }),
    // The owner's view: users who blocked them are not excluded on their own post (the owner read runs).
    spec('post-owner-view', post(40), {
      viewer: { id: POST_OWNER },
      prefs: { hidden: [], blockedBy: [4], blocked: [] },
    }),
    spec('post-unpublished-not-owner', post(41)),
    spec('post-unpublished-owner', post(41), { viewer: { id: POST_OWNER } }),
    spec('post-unrated-not-owner', post(42)),
    spec('post-unrated-owner', post(42), { viewer: { id: POST_OWNER } }),
    spec('post-tos-private-unlisted', post(43)),
    spec('post-tos-private-unlisted-owner', post(43), { viewer: { id: POST_OWNER } }),
    spec('post-tos-not-owner', post(59)),
    spec('post-tos-owner', post(59), { viewer: { id: POST_OWNER } }),
    spec('post-private-not-owner', post(60)),
    spec('post-private-owner', post(60), { viewer: { id: POST_OWNER } }),
    spec('post-private-collection-manager', post(61)),
    spec('post-tos-collection-manager', post(62)),
    spec('post-unsearchable', post(63)),
    spec('post-early-access', post(64)),
    spec('post-unlisted', post(65)),
    spec('post-locked', post(44)),
    spec('post-scheduled-not-owner', post(45)),
    // Empty threads, one per browsing level past PG.
    spec('post-level-2-empty', post(46)),
    spec('post-level-4-empty', post(47)),
    spec('post-level-8-empty', post(48)),
    spec('post-level-16-empty', post(49)),
    spec('post-level-32-empty', post(50)),
    spec('post-nsfw-model', post(51)),
    spec('post-poi-model-not-owner', post(52)),
    spec('post-poi-model-viewer-owns-model', post(53)),
    spec('post-collection-manager', post(54)),
    spec('post-collection-not-manager', post(55)),
    spec('post-collection-manager-poi-model', post(56)),
    spec('post-own-on-poi-model', post(58)),
    // Deleted (Post rows are hard-deleted): no row.
    spec('post-deleted', post(99)),
  ].map((s) => ({ ...s, entityOwner: postOwner(s.input.entityId) }));
}

/** Article sections: assertArticleCommentsVisible over the case's row (Prisma, answered from it). */
function ARTICLE_SPECS() {
  const article = (status, availability, userId) => ({
    'article.findUnique': { status, availability, userId },
  });
  const spec = (name, entityId, prisma, { input, ...extra } = {}) => ({
    name,
    input: { entityType: 'article', entityId, ...input },
    viewer: { id: 1 },
    music: true,
    prefs: noPrefs,
    prisma,
    ...extra,
  });
  return [
    // Deep replies (a wide surface), a hidden author left out.
    spec('article-published', 10, article('Published', 'Public', 50), {
      prefs: { hidden: [6], blockedBy: [], blocked: [] },
    }),
    spec('article-published-unsearchable-newest', 10, article('Published', 'Unsearchable', 50), {
      input: { sort: 'Newest' },
    }),
    spec('article-private-not-owner', 10, article('Published', 'Private', 50)),
    spec('article-private-owner', 10, article('Published', 'Private', 1)),
    // A draft: Node then looks for a share-link cookie (none here).
    spec('article-draft-not-owner', 10, article('Draft', 'Public', 50)),
    // The owner's draft, with a user who blocked them (not excluded on their own article).
    spec('article-draft-owner', 11, article('Draft', 'Public', 1), {
      prefs: { hidden: [], blockedBy: [4], blocked: [] },
    }),
    spec('article-unpublished-not-owner', 10, article('Unpublished', 'Public', 50)),
    spec('article-violation-not-owner', 10, article('UnpublishedViolation', 'Public', 50)),
    spec('article-missing', 12, { 'article.findUnique': null }),
    spec('article-empty', 3, article('Published', 'Public', 50)),
  ];
}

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
const postDb = await startPglitePrisma(POST_SEED);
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
    prefs: spec.prefs,
    ...(spec.entityOwner !== undefined && { entityOwner: spec.entityOwner }),
  };
  let value;
  try {
    value = await getCommentSectionHandler({ ctx, input: parsed });
  } catch (e) {
    record.error = e.code ?? e.message;
  }
  record.queries = queries;
  // By call (a stable sort): the visibility read and the owner read run concurrently, and either may
  // finish first.
  record.prisma = [...current.prisma].sort((x, y) => (x.call < y.call ? -1 : x.call > y.call ? 1 : 0));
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
await postDb.stop();

mkdirSync(OUT, { recursive: true });
const lines = [
  '{"statements": [',
  statements.map((sql) => ` ${JSON.stringify(sql)}`).join(',\n'),
  '], "cases": [',
  cases.map((c) => ` ${JSON.stringify(c)}`).join(',\n'),
  '], "postSeed": ' + JSON.stringify(POST_SEED) + '}',
];
writeFileSync(join(OUT, 'cases.json'), lines.join('\n') + '\n');
console.log(`wrote ${cases.length} cases to ${OUT}`);
// The app's clients (redis, Flipt) hold the loop open.
process.exit(0);
