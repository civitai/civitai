// Writes testdata/golden/hidden-prefs/cases.json: what the REAL `hiddenPreferences.getHidden` query
// (src/server/routers/hidden-preferences.router.ts: `getAllHiddenForUser({ userId: ctx.user?.id,
// compact: !!ctx.features?.hiddenPrefsCompact })`, src/server/services/user-preferences.service.ts)
// answers, and the cache entries feed-go reads to answer the same request (DESIGN.md §27).
//
//   TZ=UTC node --import tsx apps/feed-go/testdata/golden/gen-hidden-prefs.mjs
//
// (from the repo root, with the repo's node_modules and the event-engine-common submodule.) The
// service runs as it is: getAllHiddenForUsersCached (its guarded HGETALL of the viewer's
// `packed:user:<id>:hidden-prefs` hash and GET of `packed:system:moderated_tags`, each field's
// fallback to its createUserCache fill) and, for every spec, both wire shapes (legacy, and the compact
// shape `toCompactHiddenPreferences` writes with `hiddenPrefsCompact` on). Only the process boundaries are
// replaced, each from the case:
//   - the cache cluster (`redis` from src/server/redis/client): an in-memory store of the case's
//     bytes, packed with msgpackr's module-level `pack` as the client's hSet / set write them, and
//     read back as the client's packed.hGetAll / packed.get read them (a field that is empty or does
//     not unpack is skipped; a missing key is null);
//   - the database (dbRead / dbWrite): a case that reaches it (a field the hash does not hold) is
//     answered from the case's `db` rows, and every query it sends is recorded.
// Each case's answer is written as the superjson tRPC body with the repo's superjson.
import { mkdirSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { importDep, mark } from './pack.mjs';

const REPO = process.cwd();
const OUT = join(REPO, 'apps/feed-go/testdata/golden/hidden-prefs');
const require = createRequire(import.meta.url);
const Module = require('node:module');

for (const [k, v] of Object.entries({
  DATABASE_URL: 'postgres://golden@127.0.0.1:1/golden',
  DATABASE_REPLICA_URL: 'postgres://golden@127.0.0.1:1/golden',
  REDIS_URL: 'redis://127.0.0.1:1',
  REDIS_SYS_URL: 'redis://127.0.0.1:1',
  NEXT_PUBLIC_CIVITAI_LINK: 'https://civitai.com',
}))
  process.env[k] ??= v;
process.on('unhandledRejection', () => undefined);

const msgpackr = await importDep('msgpackr');
const pack = msgpackr.pack ?? msgpackr.default.pack;
const unpack = msgpackr.unpack ?? msgpackr.default.unpack;

/** The case being run: every stub answers from it. */
let current = null;
const envValues = {
  LOGGING: [],
  NEXT_PUBLIC_CIVITAI_LINK: 'https://civitai.com',
  S3_UPLOAD_ENDPOINT: 'https://s3.example.test',
};

/** The cache cluster as the service reads and writes it (packages/civitai-redis/src/client.ts). */
function decodeOrNull(buf) {
  if (!buf) return null;
  try {
    return unpack(buf);
  } catch {
    return null;
  }
}
const fakeRedis = {
  packed: {
    async hGetAll(key) {
      current.reads.push(`HGETALL ${key}`);
      const out = {};
      for (const [field, buf] of Object.entries(current.hashes[key] ?? {})) {
        const v = decodeOrNull(buf);
        if (v !== null) out[field] = v;
      }
      return out;
    },
    async hGet(key, field) {
      current.reads.push(`HGET ${key} ${field}`);
      return decodeOrNull(current.hashes[key]?.[field]);
    },
    async get(key) {
      current.reads.push(`GET ${key}`);
      return decodeOrNull(current.strings[key]);
    },
    async hSet(key, field, value) {
      current.writes.push(`HSET ${key} ${field}`);
      (current.hashes[key] ??= {})[field] = Buffer.from(pack(value));
    },
    async set(key, value) {
      current.writes.push(`SET ${key}`);
      current.strings[key] = Buffer.from(pack(value));
    },
  },
  async expire(key) {
    current.writes.push(`EXPIRE ${key}`);
    return true;
  },
  async hDel(key, field) {
    current.writes.push(`HDEL ${key} ${field}`);
    if (current.hashes[key]) delete current.hashes[key][field];
    return 1;
  },
};

/** The database: each model's findMany / $queryRaw answers with the case's rows, recorded. */
function fakeDb(name) {
  return new Proxy(
    {},
    {
      get(_, model) {
        if (model === '$queryRaw')
          return async (strings, ...values) => {
            const sql = strings.join('?');
            current.queries.push({ db: name, sql: sql.replace(/\s+/g, ' ').trim(), values });
            const rows = Object.entries(current.spec.db ?? {}).find(([k]) => sql.includes(k));
            return rows ? rows[1] : [];
          };
        return new Proxy(
          {},
          {
            get(_, method) {
              return async (args) => {
                current.queries.push({ db: name, model, method, args: mark(args) });
                return current.spec.db?.[model] ?? [];
              };
            },
          }
        );
      },
    }
  );
}

const load = Module._load;
let realRedisClient = null;
Module._load = function (request, ...rest) {
  if (/(^|\/)env\/server(\.ts)?$/.test(request))
    return {
      env: new Proxy(envValues, { get: (t, k) => t[k] }),
      isProd: false,
      isDev: false,
      isTest: true,
    };
  if (/server\/redis\/client(\.ts)?$/.test(request)) {
    realRedisClient ??= load.call(this, request, ...rest);
    return { ...realRedisClient, redis: fakeRedis };
  }
  if (/server\/db\/client(\.ts)?$/.test(request))
    return { dbRead: fakeDb('read'), dbWrite: fakeDb('write') };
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

const { getAllHiddenForUser } = await import(
  join(REPO, 'src/server/services/user-preferences.service.ts')
);
const superjson = (await import(join(REPO, 'node_modules/superjson/dist/index.js'))).default;

// ---- the entries -----------------------------------------------------------------------------------

const MODERATED = 'packed:system:moderated_tags';
const hashKey = (id) => `packed:user:${id}:hidden-prefs`;

// What getModeratedTags writes: the tags past PG, then each tag's Parent rules (`parentId`).
const MODERATED_TAGS = [
  { id: 5, name: 'nudity', nsfwLevel: 4 },
  { id: 9, name: 'violence "graphic"', nsfwLevel: 8 },
  { id: 112, name: 'ñandú', nsfwLevel: 16, parentId: 5 },
];

/** Every field the hash holds for a user, as each cache's callback writes it. */
const fullFields = (over = {}) => ({
  'hidden-tags-4': [
    { id: 301, name: 'anime' },
    { id: 302, name: 'tag with "quotes" & 漢字' },
  ],
  'hidden-images-3': [8001, 8002, 4294967296],
  'hidden-models-3': [7001],
  'hidden-model3ds-1': [],
  'hidden-users-5': [
    { id: 1201, username: 'quiet' },
    { id: 1202, username: null },
  ],
  'blocked-users-2': [{ id: 1301, username: 'blocked' }],
  'blocked-by-users-2': [],
  'hidden-images-implicit': [
    { id: 8101, tagId: 301 },
    { id: 8102, tagId: 5 },
  ],
  ...over,
});

const ANON_FIELDS = {
  'hidden-tags-4': [],
  'hidden-images-3': [],
  'hidden-models-3': [],
  'hidden-model3ds-1': [],
  'hidden-users-5': [],
  'blocked-users-2': [],
  'blocked-by-users-2': [],
  'hidden-images-implicit': [],
};

// The wide-values lists: ids past 65535, names at msgpack's str8 / str16 boundaries, unicode and emoji.
const WIDE = {
  tags: [
    { id: 65536, name: 'a'.repeat(31) },
    { id: 70000, name: 'b'.repeat(32) },
    { id: 2147483647, name: '🦊 ñandú 漢字 '.repeat(20) },
  ],
  users: [
    { id: 65535, username: 'ünïcødé_用户_🐉' },
    { id: 65536, username: 'c'.repeat(32) },
    { id: 1000000, username: '😀'.repeat(75) },
  ],
  blocked: [{ id: 2147483647, username: 'd'.repeat(300) }],
  blockedBy: [{ id: 131072, username: 'Zoë 🏳️‍🌈' }],
};

// ---- the cases ---------------------------------------------------------------------------------------

const SPECS = [
  // A signed-out page: the civitai account's hash (userId -1) and the moderated tags.
  { name: 'signed-out', viewer: null, fields: ANON_FIELDS, moderated: MODERATED_TAGS },
  // A signed-in viewer with every list populated.
  { name: 'full', viewer: { id: 101 }, fields: fullFields(), moderated: MODERATED_TAGS },
  // A moderator: getHidden has no moderator branch.
  {
    name: 'moderator',
    viewer: { id: 102, isModerator: true },
    fields: fullFields({ 'hidden-images-3': [8003] }),
    moderated: MODERATED_TAGS,
  },
  // Nothing hidden and no moderated tags past PG.
  { name: 'empty', viewer: { id: 103 }, fields: ANON_FIELDS, moderated: [] },
  // An entry that already carries `hidden` (spread, then assigned in place).
  {
    name: 'hidden-key-in-entry',
    viewer: { id: 104 },
    fields: fullFields({ 'hidden-users-5': [{ hidden: false, id: 1401, username: 'x' }] }),
    moderated: MODERATED_TAGS,
  },
  // Implicit entries the compact split (`img.tagId != null`) reads each way: a tagId of 0 is implicit,
  // a null or absent one is filed with the explicit ids (its `id`).
  {
    name: 'implicit-tag-id-edges',
    viewer: { id: 105 },
    fields: fullFields({
      'hidden-images-implicit': [
        { id: 8201, tagId: 0 },
        { id: 8202, tagId: null },
        { id: 8203 },
        { id: 8204, tagId: 301 },
      ],
    }),
    moderated: MODERATED_TAGS,
  },
  // What feed-go hands back (its tests assert the reason): a field the hash does not hold (Node reads
  // the database for it and fills the field).
  {
    name: 'field-miss',
    viewer: { id: 106 },
    fields: (() => {
      const f = fullFields();
      delete f['hidden-model3ds-1'];
      return f;
    })(),
    moderated: MODERATED_TAGS,
    db: { model3DEngagement: [] },
  },
  // Served with FEED_GO_HIDDEN_PREFS_SERVE_FIELD_MISS (feed-go reads the same rows; its tests assert
  // the queries): no hash at all (every field read from the database, the implicit images last, from
  // the filled hidden tags and the moderated ids; a vote on a tag both hidden and moderated is listed
  // twice, one on neither dropped), only the implicit images missing, and a null field.
  {
    name: 'all-fields-miss',
    viewer: { id: 107 },
    fields: {},
    moderated: MODERATED_TAGS,
    db: {
      '"TagEngagement"': [
        { id: 301, name: 'anime' },
        { id: 5, name: 'nudity' },
      ],
      imageEngagement: [{ imageId: 8001 }, { imageId: 8002 }],
      modelEngagement: [{ modelId: 7001 }, { modelId: 7002 }],
      model3DEngagement: [{ model3dId: 9001 }],
      'ORDER BY ue."createdAt" DESC': [
        { id: 1201, username: 'quiet' },
        { id: 1202, username: null },
      ],
      'ue."targetUserId" = ': [{ id: 1401, username: 'blocker' }],
      'u."id" = ue."targetUserId"': [{ id: 1301, username: 'blocked' }],
      tagsOnImageVote: [
        { imageId: 8101, tagId: 5 },
        { imageId: 8102, tagId: 301 },
        { imageId: 8103, tagId: 999 },
        { imageId: 8104, tagId: 9 },
      ],
    },
  },
  {
    name: 'implicit-miss',
    viewer: { id: 108 },
    fields: (() => {
      const f = fullFields();
      delete f['hidden-images-implicit'];
      return f;
    })(),
    moderated: MODERATED_TAGS,
    db: {
      tagsOnImageVote: [
        { imageId: 8301, tagId: 302 },
        { imageId: 8302, tagId: 112 },
        { imageId: 8303, tagId: 301 },
      ],
    },
  },
  {
    name: 'null-field',
    viewer: { id: 109 },
    fields: fullFields({ 'hidden-users-5': null }),
    moderated: MODERATED_TAGS,
    db: { 'ORDER BY ue."createdAt" DESC': [{ id: 1501, username: 'filled' }] },
  },
  // Byte parity at msgpack's size boundaries, read from the hash (wide-values) and filled from the
  // database and written back (wide-values-miss, Node's HSET bytes): ids either side of 65536 (uint16 /
  // uint32) and at the Int column's top, strings of 31, 32 (str8) and 300 (str16) bytes, and unicode
  // and emoji (4-byte UTF-8, a surrogate pair in JS) names.
  {
    name: 'wide-values',
    viewer: { id: 70001 },
    fields: fullFields({
      'hidden-tags-4': WIDE.tags,
      'hidden-images-3': [65535, 65536, 2147483647],
      'hidden-users-5': WIDE.users,
      'blocked-users-2': WIDE.blocked,
      'blocked-by-users-2': WIDE.blockedBy,
      'hidden-images-implicit': [{ id: 65536, tagId: 70000 }],
    }),
    moderated: MODERATED_TAGS,
  },
  {
    name: 'wide-values-miss',
    viewer: { id: 70002 },
    fields: {},
    moderated: MODERATED_TAGS,
    db: {
      '"TagEngagement"': WIDE.tags,
      imageEngagement: [{ imageId: 65535 }, { imageId: 65536 }, { imageId: 2147483647 }],
      modelEngagement: [{ modelId: 65536 }, { modelId: 1000000 }],
      model3DEngagement: [{ model3dId: 70000 }],
      'ORDER BY ue."createdAt" DESC': WIDE.users,
      'ue."targetUserId" = ': WIDE.blockedBy,
      'u."id" = ue."targetUserId"': WIDE.blocked,
      tagsOnImageVote: [
        { imageId: 65536, tagId: 70000 },
        { imageId: 2147483647, tagId: 65536 },
      ],
    },
  },
];

// Every spec in both wire shapes: `compact` is the request's `hiddenPrefsCompact` feature (the
// router's `compact: !!ctx.features?.hiddenPrefsCompact`), a case named `<spec>/compact`.
const RUNS = SPECS.flatMap((spec) => [
  { ...spec, compact: false },
  { ...spec, name: `${spec.name}/compact`, compact: true },
]);

const cases = [];
for (const spec of RUNS) {
  const key = hashKey(spec.viewer?.id ?? -1);
  const packedFields = Object.fromEntries(
    Object.entries(spec.fields).map(([f, v]) => [f, Buffer.from(pack(v))])
  );
  current = {
    spec,
    hashes: { [key]: { ...packedFields } },
    strings: { [MODERATED]: Buffer.from(pack(spec.moderated)) },
    reads: [],
    writes: [],
    queries: [],
  };
  const value = await getAllHiddenForUser({ userId: spec.viewer?.id, compact: !!spec.compact });
  cases.push({
    name: spec.name,
    viewer: spec.viewer,
    compact: !!spec.compact,
    hash: {
      key,
      fields: Object.fromEntries(
        Object.entries(packedFields).map(([f, b]) => [f, b.toString('base64')])
      ),
      values: mark(spec.fields),
    },
    moderatedTags: {
      key: MODERATED,
      packed: Buffer.from(pack(spec.moderated)).toString('base64'),
      value: mark(spec.moderated),
    },
    db: spec.db ?? null,
    // The bytes each field Node filled was written with (its HSET), for feed-go's write-back.
    written: Object.fromEntries(
      current.writes
        .filter((w) => w.startsWith('HSET '))
        .map((w) => w.split(' ')[2])
        .map((f) => [f, current.hashes[key][f].toString('base64')])
    ),
    reads: current.reads,
    writes: current.writes,
    queries: current.queries,
    superjsonBody: JSON.stringify({ result: { data: superjson.serialize(value) } }),
  });
}

mkdirSync(OUT, { recursive: true });
writeFileSync(
  join(OUT, 'cases.json'),
  '{"cases": [\n' + cases.map((c) => ` ${JSON.stringify(c)}`).join(',\n') + '\n]}\n'
);
console.log(`wrote ${cases.length} cases to ${OUT}`);
process.exit(0);
