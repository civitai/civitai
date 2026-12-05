import { readFileSync } from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';

import {
  APP_STORAGE_ACKNOWLEDGEABLE_KEYWORDS,
  APP_STORAGE_BUILTIN_MARKS,
  APP_STORAGE_COLLECTION_NAME_RE,
  APP_STORAGE_ENABLED_FEATURES,
  APP_STORAGE_HOOK_FILE_FORBIDDEN_SEGMENT_PATTERN,
  APP_STORAGE_HOOK_FILE_MAX_LENGTH,
  APP_STORAGE_HOOK_FILE_PATTERN,
  APP_STORAGE_HOOK_SHA256_PATTERN,
  APP_STORAGE_HOOK_TIMEOUT_MAX_MS,
  APP_STORAGE_HOOK_TIMEOUT_MIN_MS,
  APP_STORAGE_IMPORT_ACCESS,
  APP_STORAGE_IMPORT_FROM_RE,
  APP_STORAGE_INDEX_PATH_RE,
  APP_STORAGE_INDEX_TYPES,
  APP_STORAGE_KEYED_BY,
  APP_STORAGE_KINDS,
  APP_STORAGE_LOG_MAX_ENTRIES,
  APP_STORAGE_MAX_COLLECTIONS,
  APP_STORAGE_MAX_COUNTERS,
  APP_STORAGE_MAX_DAILY_WRITES_PER_AUTHOR,
  APP_STORAGE_MAX_IMPORT_COLLECTIONS,
  APP_STORAGE_MAX_IMPORTS,
  APP_STORAGE_MAX_INDEXES,
  APP_STORAGE_MAX_MARKS,
  APP_STORAGE_MAX_MIGRATION_OPS,
  APP_STORAGE_MAX_OWNED_MODEL_VERSIONS,
  APP_STORAGE_MIGRATION_ACK_PATH_PATTERN,
  APP_STORAGE_MIGRATION_OPS,
  APP_STORAGE_MIGRATION_PATH_MAX_LENGTH,
  APP_STORAGE_MIGRATION_PATH_PATTERN,
  APP_STORAGE_OWNED_POINTER_PATTERN,
  APP_STORAGE_READ_HOOK_TIMEOUT_MAX_MS,
  APP_STORAGE_READ_HOOK_TIMEOUT_MIN_MS,
  APP_STORAGE_REGISTRY_AUDIENCES,
  APP_STORAGE_RESERVED_INDEX_NAMES,
  APP_STORAGE_SCHEMA_KEYWORDS,
  APP_STORAGE_SCHEMA_PATTERN_MAX_LENGTH,
  APP_STORAGE_SCHEMA_PATTERNED_MAX_LENGTH,
  APP_STORAGE_SCHEMA_TYPES,
  APP_STORAGE_TALLY_NAME_RE,
  APP_STORAGE_TTL_MAX_SECONDS,
  APP_STORAGE_TTL_MIN_SECONDS,
  APP_STORAGE_VISIBILITIES,
  APP_STORAGE_WRITE_POLICIES,
  parseManifestStorage,
} from '~/shared/constants/block-storage.constants';
import { schemaAccepts } from './json-schema-subset.fixture';

/**
 * Drift guard — manifest `storage`.
 *
 * The canonical published schema `public/schemas/app-block/v1.json` is what the `civitai`
 * CLI and the SDK byte-mirror and what editors validate against; `parseManifestStorage`
 * (reached through `BlockManifestValidator.validate`) is what submit enforces.
 *
 *   1. Structural — every bound in the schema equals the exported constant.
 *   2. Behavioural — one table of `storage` values is evaluated by BOTH the schema and the
 *      parser. With every phased feature switched ON the verdicts must match exactly. With
 *      the production switch, the cases marked `phased` are the ONLY disagreement allowed,
 *      and in one direction: the schema accepts, the server refuses.
 *
 * The repo has no JSON Schema engine as a dependency, so (2) uses the shared evaluator in
 * `json-schema-subset.fixture.ts`, which THROWS on any keyword it does not implement.
 */
const REPO_ROOT = path.resolve(__dirname, '../../../../..');
const SCHEMA_PATH = path.join(REPO_ROOT, 'public/schemas/app-block/v1.json');

type SchemaObject = Record<string, unknown>;
const schema = JSON.parse(readFileSync(SCHEMA_PATH, 'utf8')) as {
  required: string[];
  properties: Record<string, SchemaObject>;
  $defs: Record<string, SchemaObject>;
};
const storageSchema = schema.properties.storage;

// Every key of the switch turned ON, derived so the agreement table runs with a new feature
// enabled too. This does NOT check that each feature has a row here: that each switch key
// has a refused-off / accepted-on control is asserted in `block-storage.constants.test.ts`.
const ALL_ON = Object.fromEntries(
  Object.keys(APP_STORAGE_ENABLED_FEATURES).map((feature) => [feature, true])
) as Record<keyof typeof APP_STORAGE_ENABLED_FEATURES, boolean>;
const parserAccepts = (storage: unknown, features = ALL_ON) =>
  parseManifestStorage({ storage }, features).errors.length === 0;

const one = (decl: unknown) => ({ collections: { c: decl } });
const priv = (extra: Record<string, unknown> = {}) => one({ visibility: 'private', ...extra });
const shared = (extra: Record<string, unknown> = {}) =>
  one({ visibility: 'shared', write: 'own', ...extra });
const names = (n: number, prefix = 'n') => Array.from({ length: n }, (_, i) => `${prefix}${i}`);
const imp = (extra: Record<string, unknown> = {}) => ({
  from: 'notes-app',
  collections: ['notes'],
  access: 'read',
  ...extra,
});
const imports = (...list: unknown[]) => ({ imports: list });
const EXT = { from: 'notes-app', collection: 'notes' };
/** A collection schema nested `levels` deep through `properties` (the schema itself is 1). */
const deepSchema = (levels: number) => {
  let s: Record<string, unknown> = { type: 'number' };
  for (let i = 1; i < levels; i++) s = { properties: { x: s } };
  return s;
};
const CARD = {
  type: 'object',
  required: ['title'],
  additionalProperties: false,
  properties: {
    title: { type: 'string', minLength: 1, maxLength: 60, pattern: '^[^<]*$' },
    stars: { type: 'integer', minimum: 0, maximum: 5, description: 'rating' },
    tags: { type: 'array', minItems: 1, maxItems: 4, items: { enum: ['a', 'b'] } },
    kind: { const: 'card' },
    extra: { type: ['object', 'null'], additionalProperties: { type: 'boolean' } },
  },
};
const SHA = 'd'.repeat(64);
const hook = (extra: Record<string, unknown> = {}) => ({
  hook: { file: 'hooks/cards.js', sha256: SHA, ...extra },
});
const readHook = (extra: Record<string, unknown> = {}) => ({
  readHook: { file: 'hooks/read.js', sha256: SHA, ...extra },
});

/**
 * [label, storage, accepted with every phased feature ON, phased]. `phased` marks the cases
 * the production switch must refuse although the schema accepts them.
 */
const CASES: Array<[string, unknown, boolean, boolean?]> = [
  // accept
  ['private, minimal', priv(), true],
  ['shared own', shared(), true],
  ['shared anyone', shared({ write: 'anyone' }), true, true],
  [
    'design example',
    {
      collections: {
        prefs: { visibility: 'private' },
        requests: {
          visibility: 'shared',
          write: 'own',
          marks: ['vote'],
          indexes: { status: 'string' },
          showAuthor: true,
        },
      },
    },
    true,
  ],
  ['kind docs', priv({ kind: 'docs' }), true],
  ['private with indexes', priv({ indexes: { status: 'string', 'meta.a.b': 'time' } }), true],
  [
    '32-char collection name',
    { collections: { ['a'.repeat(32)]: { visibility: 'private' } } },
    true,
  ],
  [
    '16 collections',
    { collections: Object.fromEntries(names(16, 'c').map((n) => [n, { visibility: 'private' }])) },
    true,
  ],
  ['8 counters, 8 marks', shared({ counters: names(8, 'c'), marks: names(8, 'm') }), true],
  ['32-char segment index path', priv({ indexes: { ['A'.repeat(32)]: 'number' } }), true],
  ['showAuthor false on shared', shared({ showAuthor: false }), true],
  // `constructor` is the Object.prototype member the name pattern admits.
  ['`constructor` collection', { collections: { constructor: { visibility: 'private' } } }, true],
  ['write none with counters', shared({ write: 'none', counters: ['plays'] }), true],
  ['write none with marks only', shared({ write: 'none', marks: ['vote'] }), true],
  [
    'ownedModelVersions on shared own',
    shared({ ownedModelVersions: ['/workflow/modelVersionId'] }),
    true,
  ],
  [
    '4 ownedModelVersions pointers, 4 segments, 64-char segment',
    shared({ ownedModelVersions: ['/a', '/_b/c9', '/c/d/e/f', `/${'x'.repeat(64)}`] }),
    true,
  ],
  ['exportable false', priv({ exportable: false }), true],
  ['exportable true on shared', shared({ exportable: true }), true],
  // Viewer-keyed documents (docs/app-storage-generic-core.md): shared `own` only. Not phased:
  // `viewerKeyedDocs` is on in production.
  ['keyedBy viewer on shared own', shared({ keyedBy: 'viewer' }), true],
  ['keyedBy parent+viewer on shared own', shared({ keyedBy: 'parent+viewer' }), true],
  ['keyedBy unknown mode', shared({ keyedBy: 'parent' }), false],
  ['keyedBy not a string', shared({ keyedBy: true }), false],
  ['keyedBy on private', priv({ keyedBy: 'viewer' }), false],
  ['keyedBy with write none', shared({ write: 'none', marks: ['vote'], keyedBy: 'viewer' }), false],
  ['keyedBy with write anyone', shared({ write: 'anyone', keyedBy: 'viewer' }), false],
  [
    'keyedBy with write owner',
    shared({ write: 'owner', counters: ['plays'], keyedBy: 'viewer' }),
    false,
  ],
  ['keyedBy on a log collection', shared({ kind: 'log', keyedBy: 'viewer' }), false],
  ['keyedBy with marks', shared({ keyedBy: 'parent+viewer', marks: ['vote'] }), false],
  ['keyedBy with counters', shared({ keyedBy: 'viewer', counters: ['plays'] }), false],
  ['keyedBy with an empty marks list', shared({ keyedBy: 'viewer', marks: [] }), false],
  ['imports only', imports(imp()), true],
  // Extensions: private docs only; the covering import and the limit are parser-only (below). Not
  // phased: `extensions` is on in production.
  ['extends with a read import', { ...priv({ extends: EXT }), ...imports(imp()) }, true],
  ['extends on a shared collection', { ...shared({ extends: EXT }), ...imports(imp()) }, false],
  [
    'extends on a log collection',
    { ...priv({ kind: 'log', extends: EXT }), ...imports(imp()) },
    false,
  ],
  [
    'extends without collection',
    { ...priv({ extends: { from: 'notes-app' } }), ...imports(imp()) },
    false,
  ],
  [
    'extends with an unknown key',
    { ...priv({ extends: { ...EXT, via: 'x' } }), ...imports(imp()) },
    false,
  ],
  [
    'extends from with uppercase',
    { ...priv({ extends: { ...EXT, from: 'Notes-app' } }), ...imports(imp()) },
    false,
  ],
  ['extends not an object', { ...priv({ extends: 'notes-app' }), ...imports(imp()) }, false],
  ['imports beside collections', { ...priv(), ...imports(imp({ access: 'readwrite' })) }, true],
  [
    '8 imports, 16 collections, 40-char from',
    imports(
      ...names(7, 'source-app-').map((from) => imp({ from })),
      imp({ from: `a${'b'.repeat(38)}c`, collections: names(16, 'c') })
    ),
    true,
  ],
  ['3-char from', imports(imp({ from: 'abc' })), true],
  ['private with a schema using every keyword', priv({ schema: CARD }), true],
  ['shared own with a schema', shared({ schema: { type: 'object' } }), true],
  ['empty schema', priv({ schema: {} }), true],
  ['schema nested 16 deep', priv({ schema: deepSchema(16) }), true],
  ['pattern with maxLength 1000', priv({ schema: { pattern: 'x', maxLength: 1000 } }), true],
  ['256-char pattern', priv({ schema: { pattern: 'p'.repeat(256), maxLength: 1 } }), true],
  // accept — schema migrations
  [
    'one op of every kind',
    priv({
      migrations: [
        { op: 'default', path: '/status', value: 'draft' },
        { op: 'rename', from: '/name', to: '/title' },
        { op: 'remove', path: '/legacy' },
        { op: 'erase', path: '/secret' },
        { op: 'acknowledge', path: '/stars', keyword: 'maximum' },
        { op: 'acknowledge', path: '/tags', keyword: 'maxItems' },
        { op: 'acknowledge', path: '', keyword: 'additionalProperties' },
        { op: 'acknowledge', path: '/tags/*', keyword: 'maxLength' },
      ],
    }),
    true,
  ],
  [
    'default value of any JSON type',
    priv({ migrations: [{ op: 'default', path: '/a', value: null }] }),
    true,
  ],
  ['escaped path segments', priv({ migrations: [{ op: 'remove', path: '/a~1b/c~0d' }] }), true],
  ['15-segment path', priv({ migrations: [{ op: 'remove', path: '/a'.repeat(15) }] }), true],
  ['32 ops', priv({ migrations: names(32, '/p').map((path) => ({ op: 'remove', path })) }), true],
  ['migrations on shared own', shared({ migrations: [{ op: 'remove', path: '/x' }] }), true],
  // accept, but phased
  ['dailyWritesPerAuthor 1', shared({ dailyWritesPerAuthor: 1 }), true, true],
  ['dailyWritesPerAuthor 1000', shared({ dailyWritesPerAuthor: 1000 }), true, true],
  ['kind log', priv({ kind: 'log' }), true, true],
  ['kind log with maxEntries 1', priv({ kind: 'log', maxEntries: 1 }), true, true],
  ['kind log with maxEntries 10000', priv({ kind: 'log', maxEntries: 10000 }), true, true],
  ['ttlSeconds 60', priv({ ttlSeconds: 60 }), true, true],
  ['ttlSeconds 31536000', priv({ ttlSeconds: 31536000 }), true, true],
  ['registry public on shared', shared({ registry: 'public' }), true, true],
  ['write owner', shared({ write: 'owner', counters: ['plays'] }), true, true],
  // accept — permission hooks (the `hooks` feature is on in production)
  ['hook on a private collection', priv(hook()), true],
  ['hook on shared own, with a schema', shared({ schema: CARD, ...hook() }), true],
  ['hook on write none', shared({ write: 'none', counters: ['plays'], ...hook() }), true],
  ['hook .mjs, timeoutMs 1', priv(hook({ file: 'a.mjs', timeoutMs: 1 })), true],
  ['hook timeoutMs 500', priv(hook({ timeoutMs: 500 })), true],
  ['hook file of 200 chars', priv(hook({ file: `${'a'.repeat(197)}.js` })), true],
  ['hook file with dots and dashes', priv(hook({ file: 'src/a.b/c-d_e.js' })), true],
  // accept — read hooks. Not phased: `readHooks` is on in production.
  ['readHook on a private collection', priv(readHook()), true],
  ['readHook beside a write hook', priv({ ...hook(), ...readHook() }), true],
  ['readHook on shared own', shared(readHook()), true],
  ['readHook on a viewer-keyed collection', shared({ keyedBy: 'viewer', ...readHook() }), true],
  // Indexed where/sort is refused at READ time (400 not_supported_here), not at submit.
  ['readHook with indexes', priv({ indexes: { status: 'string' }, ...readHook() }), true],
  ['readHook .mjs, timeoutMs 1', priv(readHook({ file: 'a.mjs', timeoutMs: 1 })), true],
  ['readHook timeoutMs 500', priv(readHook({ timeoutMs: 500 })), true],
  // reject — containers
  ['storage null', null, false],
  ['storage array', [], false],
  ['no collections key', {}, false],
  ['empty collections', { collections: {} }, false],
  ['unknown storage key', { collections: { c: { visibility: 'private' } }, quota: 1 }, false],
  [
    '17 collections',
    { collections: Object.fromEntries(names(17, 'c').map((n) => [n, { visibility: 'private' }])) },
    false,
  ],
  ['collection null', one(null), false],
  ['unknown collection key', priv({ label: 'x' }), false],
  ['`constructor` as an unknown collection key', priv({ constructor: 1 }), false],
  // reject — imports
  ['imports empty', imports(), false],
  ['imports an object', { imports: imp() }, false],
  ['9 imports', imports(...names(9, 'source-app-').map((from) => imp({ from }))), false],
  ['from with uppercase', imports(imp({ from: 'Notes-app' })), false],
  ['from with underscore', imports(imp({ from: 'notes_app' })), false],
  ['from of 2 chars', imports(imp({ from: 'ab' })), false],
  ['from of 41 chars', imports(imp({ from: `a${'b'.repeat(39)}c` })), false],
  ['from ending in -', imports(imp({ from: 'notes-' })), false],
  ['from missing', imports({ collections: ['notes'], access: 'read' }), false],
  ['access write', imports(imp({ access: 'write' })), false],
  ['access missing', imports({ from: 'notes-app', collections: ['notes'] }), false],
  ['import collections empty', imports(imp({ collections: [] })), false],
  ['import of 17 collections', imports(imp({ collections: names(17, 'c') })), false],
  ['import collections duplicated', imports(imp({ collections: ['a', 'a'] })), false],
  ['import collection uppercase', imports(imp({ collections: ['Notes'] })), false],
  ['unknown import key', imports(imp({ mode: 'x' })), false],
  ['imports beside empty collections', { collections: {}, ...imports(imp()) }, false],
  ['exportable string', priv({ exportable: 'no' }), false],
  ['registry on private', priv({ registry: 'public' }), false],
  ['registry with an unknown audience', shared({ registry: 'everyone' }), false],
  ['registry boolean', shared({ registry: true }), false],
  // reject — names
  ['uppercase collection', { collections: { Prefs: { visibility: 'private' } } }, false],
  ['leading digit collection', { collections: { '1x': { visibility: 'private' } } }, false],
  ['hyphen collection', { collections: { 'a-b': { visibility: 'private' } } }, false],
  [
    '33-char collection name',
    { collections: { ['a'.repeat(33)]: { visibility: 'private' } } },
    false,
  ],
  // reject — visibility / kind / write
  ['no visibility', one({}), false],
  ['visibility public', one({ visibility: 'public' }), false],
  ['kind table', priv({ kind: 'table' }), false],
  ['shared without write', one({ visibility: 'shared' }), false],
  ['write everyone', shared({ write: 'everyone' }), false],
  ['write on private', priv({ write: 'own' }), false],
  // reject — shared-only fields on a private collection
  ['counters on private', priv({ counters: ['plays'] }), false],
  ['marks on private', priv({ marks: ['vote'] }), false],
  ['showAuthor on private', priv({ showAuthor: true }), false],
  ['dailyWritesPerAuthor on private', priv({ dailyWritesPerAuthor: 5 }), false],
  // reject — tallies
  ['9 counters', shared({ counters: names(9, 'c') }), false],
  ['9 marks', shared({ marks: names(9, 'm') }), false],
  ['duplicate mark', shared({ marks: ['vote', 'vote'] }), false],
  ['report mark', shared({ marks: ['report'] }), false],
  ['report counter', shared({ counters: ['report'] }), false],
  ['uppercase mark', shared({ marks: ['Vote'] }), false],
  ['33-char counter', shared({ counters: ['c'.repeat(33)] }), false],
  ['counters not an array', shared({ counters: 'plays' }), false],
  // reject — indexes
  [
    '5 indexes',
    priv({ indexes: Object.fromEntries(names(5, 'i').map((n) => [n, 'string'])) }),
    false,
  ],
  ['4-segment path', priv({ indexes: { 'a.b.c.d': 'string' } }), false],
  ['empty segment', priv({ indexes: { 'a..b': 'string' } }), false],
  ['trailing dot', priv({ indexes: { 'a.': 'string' } }), false],
  ['33-char segment', priv({ indexes: { ['a'.repeat(33)]: 'string' } }), false],
  ['segment with hyphen', priv({ indexes: { 'a-b': 'string' } }), false],
  ['reserved key', priv({ indexes: { key: 'string' } }), false],
  ['reserved createdAt', priv({ indexes: { createdAt: 'time' } }), false],
  ['reserved updatedAt', priv({ indexes: { updatedAt: 'time' } }), false],
  ['type text', priv({ indexes: { a: 'text' } }), false],
  ['indexes array', priv({ indexes: ['a'] }), false],
  // reject — numbers
  ['ttlSeconds 59', priv({ ttlSeconds: 59 }), false],
  ['ttlSeconds 31536001', priv({ ttlSeconds: 31536001 }), false],
  ['ttlSeconds fractional', priv({ ttlSeconds: 60.5 }), false],
  ['maxEntries on docs', priv({ maxEntries: 5 }), false],
  ['maxEntries 10001', priv({ kind: 'log', maxEntries: 10001 }), false],
  ['maxEntries 0', priv({ kind: 'log', maxEntries: 0 }), false],
  ['dailyWritesPerAuthor 0', shared({ dailyWritesPerAuthor: 0 }), false],
  ['dailyWritesPerAuthor 1001', shared({ dailyWritesPerAuthor: 1001 }), false],
  [
    'dailyWritesPerAuthor with write owner',
    shared({ write: 'owner', dailyWritesPerAuthor: 5 }),
    false,
  ],
  // `write: "none"` is written only through tallies, so it must declare one (schema: anyOf).
  ['write none with neither', shared({ write: 'none' }), false],
  ['write none with empty lists', shared({ write: 'none', counters: [], marks: [] }), false],
  [
    'dailyWritesPerAuthor with write none',
    shared({ write: 'none', counters: ['plays'], dailyWritesPerAuthor: 5 }),
    false,
  ],
  ['showAuthor string', shared({ showAuthor: 'yes' }), false],
  // reject — collection schemas
  ['schema not an object', priv({ schema: [] }), false],
  ['schema keyword outside the subset', priv({ schema: { format: 'date' } }), false],
  ['nested keyword outside the subset', priv({ schema: { items: { oneOf: [] } } }), false],
  ['$ref in a collection schema', priv({ schema: { $ref: '#/x' } }), false],
  ['boolean items schema', priv({ schema: { items: true } }), false],
  ['unknown type name', priv({ schema: { type: 'date' } }), false],
  ['empty type list', priv({ schema: { type: [] } }), false],
  ['repeated type', priv({ schema: { type: ['string', 'string'] } }), false],
  ['repeated required name', priv({ schema: { required: ['a', 'a'] } }), false],
  ['non-string required name', priv({ schema: { required: [1] } }), false],
  ['empty enum', priv({ schema: { enum: [] } }), false],
  ['negative minLength', priv({ schema: { minLength: -1 } }), false],
  ['fractional maxItems', priv({ schema: { maxItems: 1.5 } }), false],
  ['string minimum', priv({ schema: { minimum: '1' } }), false],
  ['additionalProperties not a schema', priv({ schema: { additionalProperties: 'no' } }), false],
  ['pattern without maxLength', priv({ schema: { pattern: 'x' } }), false],
  ['pattern with maxLength 1001', priv({ schema: { pattern: 'x', maxLength: 1001 } }), false],
  ['257-char pattern', priv({ schema: { pattern: 'p'.repeat(257), maxLength: 1 } }), false],
  ['description not a string', priv({ schema: { description: 1 } }), false],
  [
    'schema on write none',
    shared({ write: 'none', counters: ['plays'], schema: { type: 'object' } }),
    false,
  ],
  // reject — schema migrations
  ['migrations not an array', priv({ migrations: { op: 'remove', path: '/a' } }), false],
  ['migrations empty', priv({ migrations: [] }), false],
  ['33 ops', priv({ migrations: names(33, '/p').map((path) => ({ op: 'remove', path })) }), false],
  ['unknown op', priv({ migrations: [{ op: 'copy', path: '/a' }] }), false],
  ['op missing', priv({ migrations: [{ path: '/a' }] }), false],
  ['default without value', priv({ migrations: [{ op: 'default', path: '/a' }] }), false],
  ['rename without to', priv({ migrations: [{ op: 'rename', from: '/a' }] }), false],
  ['unknown op key', priv({ migrations: [{ op: 'remove', path: '/a', value: 1 }] }), false],
  ['root path on remove', priv({ migrations: [{ op: 'remove', path: '' }] }), false],
  ['"*" segment on remove', priv({ migrations: [{ op: 'remove', path: '/tags/*' }] }), false],
  [
    '"*" segment on default',
    priv({ migrations: [{ op: 'default', path: '/*', value: 1 }] }),
    false,
  ],
  ['path without leading slash', priv({ migrations: [{ op: 'remove', path: 'a' }] }), false],
  ['empty path segment', priv({ migrations: [{ op: 'remove', path: '/a//b' }] }), false],
  ['bad escape', priv({ migrations: [{ op: 'remove', path: '/a~2' }] }), false],
  ['16-segment path', priv({ migrations: [{ op: 'remove', path: '/a'.repeat(16) }] }), false],
  ['513-char path', priv({ migrations: [{ op: 'remove', path: `/${'x'.repeat(512)}` }] }), false],
  [
    'unknown acknowledge keyword',
    priv({ migrations: [{ op: 'acknowledge', path: '/a', keyword: 'format' }] }),
    false,
  ],
  [
    'migrations on write none',
    shared({ write: 'none', counters: ['plays'], migrations: [{ op: 'remove', path: '/x' }] }),
    false,
  ],
  // `acknowledge` is itemised: one field and one keyword, never `required`.
  ['acknowledge without keyword', priv({ migrations: [{ op: 'acknowledge', path: '/a' }] }), false],
  [
    'acknowledge of a required field',
    priv({ migrations: [{ op: 'acknowledge', path: '/a', keyword: 'required' }] }),
    false,
  ],
  [
    'acknowledge with a 16-segment path',
    priv({ migrations: [{ op: 'acknowledge', path: '/a'.repeat(16), keyword: 'type' }] }),
    false,
  ],
  [
    'acknowledge path without leading slash',
    priv({ migrations: [{ op: 'acknowledge', path: 'tags/*', keyword: 'type' }] }),
    false,
  ],
  ['retiredCollections (no such key)', { ...priv(), retiredCollections: ['old_notes'] }, false],
  // reject — permission hooks
  ['hook not an object', priv({ hook: 'hooks/cards.js' }), false],
  ['hook without sha256', priv({ hook: { file: 'h.js' } }), false],
  ['hook without file', priv({ hook: { sha256: SHA } }), false],
  ['hook sha256 uppercase', priv(hook({ sha256: 'D'.repeat(64) })), false],
  ['hook sha256 of 65 chars', priv(hook({ sha256: 'd'.repeat(65) })), false],
  ['hook file with a leading slash', priv(hook({ file: '/hooks/cards.js' })), false],
  ['hook file with a ".." segment', priv(hook({ file: 'a/../cards.js' })), false],
  ['hook file with a "." segment', priv(hook({ file: './cards.js' })), false],
  ['hook file hidden', priv(hook({ file: '.cards.js' })), false],
  ['hook file .ts', priv(hook({ file: 'cards.ts' })), false],
  ['hook file of 201 chars', priv(hook({ file: `${'a'.repeat(198)}.js` })), false],
  ['hook file in node_modules', priv(hook({ file: 'node_modules/x/i.js' })), false],
  ['hook file in a nested node_modules', priv(hook({ file: 'a/node_modules/i.js' })), false],
  ['hook timeoutMs 0', priv(hook({ timeoutMs: 0 })), false],
  ['hook timeoutMs 501', priv(hook({ timeoutMs: 501 })), false],
  ['hook timeoutMs fractional', priv(hook({ timeoutMs: 1.5 })), false],
  ['hook decide (v2)', priv(hook({ decide: { allow: true } })), false],
  ['hook unknown key', priv(hook({ source: 'x' })), false],
  // reject — read hooks
  ['readHook not an object', priv({ readHook: 'hooks/read.js' }), false],
  ['readHook without sha256', priv({ readHook: { file: 'r.js' } }), false],
  ['readHook without file', priv({ readHook: { sha256: SHA } }), false],
  ['readHook sha256 uppercase', priv(readHook({ sha256: 'D'.repeat(64) })), false],
  ['readHook file with a leading slash', priv(readHook({ file: '/hooks/read.js' })), false],
  ['readHook file with a ".." segment', priv(readHook({ file: 'a/../read.js' })), false],
  ['readHook file .ts', priv(readHook({ file: 'read.ts' })), false],
  ['readHook file of 201 chars', priv(readHook({ file: `${'a'.repeat(198)}.js` })), false],
  ['readHook file in node_modules', priv(readHook({ file: 'node_modules/x/r.js' })), false],
  ['readHook timeoutMs 0', priv(readHook({ timeoutMs: 0 })), false],
  ['readHook timeoutMs 501', priv(readHook({ timeoutMs: 501 })), false],
  ['readHook timeoutMs fractional', priv(readHook({ timeoutMs: 1.5 })), false],
  ['readHook unknown key', priv(readHook({ decide: { allow: true } })), false],
  // The registry export reads with no viewer, so a read hook could not run for it.
  ['readHook with registry public', shared({ registry: 'public', ...readHook() }), false],
  // reject — ownedModelVersions
  ['ownedModelVersions not an array', shared({ ownedModelVersions: '/v' }), false],
  ['ownedModelVersions empty', shared({ ownedModelVersions: [] }), false],
  ['5 ownedModelVersions pointers', shared({ ownedModelVersions: names(5, '/p') }), false],
  ['duplicate pointer', shared({ ownedModelVersions: ['/v', '/v'] }), false],
  ['root pointer ""', shared({ ownedModelVersions: [''] }), false],
  ['pointer without leading slash', shared({ ownedModelVersions: ['workflow/id'] }), false],
  ['pointer "/"', shared({ ownedModelVersions: ['/'] }), false],
  ['empty segment', shared({ ownedModelVersions: ['/a//b'] }), false],
  ['trailing slash', shared({ ownedModelVersions: ['/a/'] }), false],
  ['ownedModelVersions on private', priv({ ownedModelVersions: ['/v'] }), false],
  ['escape ~0', shared({ ownedModelVersions: ['/a~0b'] }), false],
  ['escape ~1', shared({ ownedModelVersions: ['/a~1b'] }), false],
  ['bare ~', shared({ ownedModelVersions: ['/a~'] }), false],
  ['array index segment', shared({ ownedModelVersions: ['/picks/0/id'] }), false],
  ['digit-leading segment', shared({ ownedModelVersions: ['/a/1b'] }), false],
  ['non-ASCII segment', shared({ ownedModelVersions: ['/ワーク'] }), false],
  ['hyphen in segment', shared({ ownedModelVersions: ['/model-version'] }), false],
  ['dash segment', shared({ ownedModelVersions: ['/picks/-'] }), false],
  ['65-char segment', shared({ ownedModelVersions: [`/${'x'.repeat(65)}`] }), false],
  ['5 segments', shared({ ownedModelVersions: ['/a/b/c/d/e'] }), false],
  ['non-string pointer', shared({ ownedModelVersions: [1] }), false],
  [
    'ownedModelVersions with write none',
    shared({ write: 'none', counters: ['plays'], ownedModelVersions: ['/v'] }),
    false,
  ],
  [
    'ownedModelVersions with write owner',
    shared({ write: 'owner', counters: ['plays'], ownedModelVersions: ['/v'] }),
    false,
  ],
  [
    'ownedModelVersions with write anyone',
    shared({ write: 'anyone', ownedModelVersions: ['/v'] }),
    false,
  ],
];

/**
 * Cases ONLY the imperative parser can refuse: the schema accepts them, by design, because
 * the rule spans two fields of a shape JSON Schema does not compare. Kept apart so the
 * agreement table above stays exact, and so this list is the visible register of what the
 * schema under-states.
 */
const PARSER_ONLY: Array<[string, unknown]> = [
  ['one name as counter and mark', shared({ counters: ['vote'], marks: ['vote'] })],
  // `uniqueItems` compares whole entries, not one field of them.
  ['two imports from one app', imports(imp(), imp({ collections: ['other'] }))],
  // Collection schemas: bounds on the schema as a whole, and what a pattern compiles to.
  ['schema nested 17 deep', priv({ schema: deepSchema(17) })],
  ['schema over 16384 bytes', priv({ schema: { description: 'd'.repeat(16_400) } })],
  [
    '17 patterns in one schema',
    priv({
      schema: {
        properties: Object.fromEntries(
          names(17, 'p').map((n) => [n, { pattern: 'x', maxLength: 3 }])
        ),
      },
    }),
  ],
  [
    '33 patterns across the manifest, at most 16 in any one schema',
    {
      collections: Object.fromEntries(
        [16, 16, 1].map((n, c) => [
          `c${c}`,
          {
            visibility: 'private',
            schema: {
              properties: Object.fromEntries(
                names(n, 'p').map((p) => [p, { pattern: `x${c}`, maxLength: 3 }])
              ),
            },
          },
        ])
      ),
    },
  ],
  ['minLength above maxLength', priv({ schema: { minLength: 3, maxLength: 2 } })],
  ['minimum above maximum', priv({ schema: { minimum: 3, maximum: 2 } })],
  ['a pattern that does not compile', priv({ schema: { pattern: '(', maxLength: 3 } })],
  // Migrations: ops are compared with each other, and a default's size is measured as JSON.
  [
    'two ops touching one field',
    priv({
      migrations: [
        { op: 'remove', path: '/b' },
        { op: 'rename', from: '/a', to: '/b' },
      ],
    }),
  ],
  [
    "an op inside another op's field",
    priv({
      migrations: [
        { op: 'remove', path: '/meta' },
        { op: 'default', path: '/meta/x', value: 1 },
      ],
    }),
  ],
  ['a rename onto itself', priv({ migrations: [{ op: 'rename', from: '/a', to: '/a' }] })],
  [
    'a default value over 4096 bytes',
    priv({ migrations: [{ op: 'default', path: '/a', value: 'v'.repeat(4096) }] }),
  ],
  // Extensions: the import that covers one is another field of the manifest, and the limit
  // counts across collections.
  ['extends with no covering import', priv({ extends: EXT })],
  [
    'extends through a readwrite import',
    { ...priv({ extends: EXT }), ...imports(imp({ access: 'readwrite' })) },
  ],
  [
    '5 collections extending',
    {
      collections: Object.fromEntries(
        names(5, 'e').map((n, i) => [
          n,
          { visibility: 'private', extends: { from: 'notes-app', collection: `r${i}` } },
        ])
      ),
      ...imports(imp({ collections: names(5, 'r') })),
    },
  ],
  // Hooks: one file is compared across collections.
  [
    'one hook file pinned with two sha256s',
    {
      collections: {
        a: { visibility: 'private', ...hook() },
        b: { visibility: 'private', ...hook({ sha256: 'e'.repeat(64) }) },
      },
    },
  ],
  [
    'one file pinned by a write hook and a read hook with two sha256s',
    {
      collections: {
        a: { visibility: 'private', ...hook() },
        b: {
          visibility: 'private',
          ...readHook({ file: 'hooks/cards.js', sha256: 'e'.repeat(64) }),
        },
      },
    },
  ],
];

/**
 * Rules that span `storage` and a manifest field OUTSIDE it (`outputDir`): the storage schema
 * cannot see that field, so these are evaluated against whole manifests.
 */
const PARSER_ONLY_MANIFESTS: Array<[string, Record<string, unknown>]> = [
  ['hook file inside outputDir', { outputDir: 'dist', storage: priv(hook({ file: 'dist/h.js' })) }],
  ['hook file with outputDir "."', { outputDir: '.', storage: priv(hook()) }],
  [
    'readHook file inside outputDir',
    { outputDir: 'dist', storage: priv(readHook({ file: 'dist/r.js' })) },
  ],
];

describe('app-block v1 schema ⇄ storage parser drift guard', () => {
  it('declares storage as an OPTIONAL closed object', () => {
    expect(schema.required).not.toContain('storage');
    expect(storageSchema.type).toBe('object');
    expect(storageSchema.additionalProperties).toBe(false);
    // At least one of the two: an app may only import, and declare no collection of its own.
    expect(storageSchema.required).toBeUndefined();
    expect(storageSchema.anyOf).toEqual([{ required: ['collections'] }, { required: ['imports'] }]);
  });

  it('pins every imports bound to the exported constants', () => {
    const imports = (storageSchema.properties as Record<string, SchemaObject>).imports;
    expect([imports.type, imports.minItems, imports.maxItems]).toEqual([
      'array',
      1,
      APP_STORAGE_MAX_IMPORTS,
    ]);
    const item = imports.items as SchemaObject;
    expect(item.additionalProperties).toBe(false);
    expect(item.required).toEqual(['from', 'collections', 'access']);
    const p = item.properties as Record<string, SchemaObject>;
    expect(p.from.pattern).toBe(APP_STORAGE_IMPORT_FROM_RE.source);
    expect([p.collections.minItems, p.collections.maxItems, p.collections.uniqueItems]).toEqual([
      1,
      APP_STORAGE_MAX_IMPORT_COLLECTIONS,
      true,
    ]);
    expect((p.collections.items as SchemaObject).pattern).toBe(
      APP_STORAGE_COLLECTION_NAME_RE.source
    );
    expect(p.access.enum).toEqual([...APP_STORAGE_IMPORT_ACCESS]);
    // The whole string, because it is the published claim of which writes need the source's
    // publish grant (`resolveImportAccess`: every op but read and delete). A reword fails here.
    expect(p.access.description).toBe(
      '"read": reads only; every write is refused. "readwrite": reads and writes, under the source collection\'s own write policy. A create, update, counter, mark or unmark in one of the source\'s SHARED collections also needs the viewer\'s own `apps:storage:publish` grant in the source app, which the app asks the host to prompt for; a document delete, and any write to a private collection, needs only the import grant.'
    );
  });

  it('pins every bound to the exported constants', () => {
    const collections = (storageSchema.properties as Record<string, SchemaObject>).collections;
    expect(collections.minProperties).toBe(1);
    expect(collections.maxProperties).toBe(APP_STORAGE_MAX_COLLECTIONS);
    expect(collections.additionalProperties).toBe(false);
    expect(collections.propertyNames).toBeUndefined();
    const entries = Object.entries(collections.patternProperties as Record<string, SchemaObject>);
    expect(entries.map(([re]) => re)).toEqual([APP_STORAGE_COLLECTION_NAME_RE.source]);
    const collection = entries[0][1];
    expect(collection.additionalProperties).toBe(false);
    expect(collection.required).toEqual(['visibility']);
    const p = collection.properties as Record<string, SchemaObject>;

    expect(p.kind.enum).toEqual([...APP_STORAGE_KINDS]);
    expect(p.exportable.type).toBe('boolean');
    expect(p.registry.enum).toEqual([...APP_STORAGE_REGISTRY_AUDIENCES]);
    expect(p.visibility.enum).toEqual([...APP_STORAGE_VISIBILITIES]);
    expect(p.write.enum).toEqual([...APP_STORAGE_WRITE_POLICIES]);
    expect(p.keyedBy.enum).toEqual([...APP_STORAGE_KEYED_BY]);

    for (const [field, max] of [
      ['counters', APP_STORAGE_MAX_COUNTERS],
      ['marks', APP_STORAGE_MAX_MARKS],
    ] as const) {
      expect(p[field].maxItems).toBe(max);
      expect(p[field].uniqueItems).toBe(true);
      const items = p[field].items as SchemaObject;
      expect(items.pattern).toBe(APP_STORAGE_TALLY_NAME_RE.source);
      expect((items.not as SchemaObject).enum).toEqual([...APP_STORAGE_BUILTIN_MARKS]);
    }

    expect(p.indexes.maxProperties).toBe(APP_STORAGE_MAX_INDEXES);
    expect(p.indexes.additionalProperties).toBe(false);
    const indexEntries = Object.entries(
      p.indexes.patternProperties as Record<string, SchemaObject>
    );
    expect(indexEntries.map(([re]) => re)).toEqual([APP_STORAGE_INDEX_PATH_RE.source]);
    expect(indexEntries[0][1].enum).toEqual([...APP_STORAGE_INDEX_TYPES]);
    expect(p.indexes.properties).toEqual(
      Object.fromEntries(APP_STORAGE_RESERVED_INDEX_NAMES.map((n) => [n, false]))
    );

    expect([p.ttlSeconds.minimum, p.ttlSeconds.maximum]).toEqual([
      APP_STORAGE_TTL_MIN_SECONDS,
      APP_STORAGE_TTL_MAX_SECONDS,
    ]);
    expect([p.maxEntries.minimum, p.maxEntries.maximum]).toEqual([1, APP_STORAGE_LOG_MAX_ENTRIES]);
    expect([p.dailyWritesPerAuthor.minimum, p.dailyWritesPerAuthor.maximum]).toEqual([
      1,
      APP_STORAGE_MAX_DAILY_WRITES_PER_AUTHOR,
    ]);
    expect(p.ownedModelVersions.type).toBe('array');
    expect([p.ownedModelVersions.minItems, p.ownedModelVersions.maxItems]).toEqual([
      1,
      APP_STORAGE_MAX_OWNED_MODEL_VERSIONS,
    ]);
    expect(p.ownedModelVersions.uniqueItems).toBe(true);
    expect((p.ownedModelVersions.items as SchemaObject).pattern).toBe(
      APP_STORAGE_OWNED_POINTER_PATTERN
    );
  });

  it('declares the collection schema subset as one recursive $defs entry, pinned to the constants', () => {
    const collections = (storageSchema.properties as Record<string, SchemaObject>).collections;
    const collection = Object.values(
      collections.patternProperties as Record<string, SchemaObject>
    )[0];
    const declared = (collection.properties as Record<string, SchemaObject>).schema;
    expect(declared.$ref).toBe('#/$defs/storageCollectionSchema');
    const subset = schema.$defs.storageCollectionSchema;
    expect(subset.type).toBe('object');
    expect(subset.additionalProperties).toBe(false);
    const keywords = subset.properties as Record<string, SchemaObject>;
    expect(Object.keys(keywords)).toEqual([...APP_STORAGE_SCHEMA_KEYWORDS]);
    expect(schema.$defs.storageCollectionSchemaType.enum).toEqual([...APP_STORAGE_SCHEMA_TYPES]);
    expect(keywords.pattern.maxLength).toBe(APP_STORAGE_SCHEMA_PATTERN_MAX_LENGTH);
    const then = subset.then as SchemaObject;
    expect(then.required).toEqual(['maxLength']);
    expect(
      ((then.properties as Record<string, SchemaObject>).maxLength as SchemaObject).maximum
    ).toBe(APP_STORAGE_SCHEMA_PATTERNED_MAX_LENGTH);
  });

  it('pins the schema-migration declaration to the exported constants', () => {
    const storageProps = storageSchema.properties as Record<string, SchemaObject>;

    const collection = Object.values(
      (storageProps.collections as SchemaObject).patternProperties as Record<string, SchemaObject>
    )[0];
    const migrations = (collection.properties as Record<string, SchemaObject>).migrations;
    expect([migrations.type, migrations.minItems, migrations.maxItems]).toEqual([
      'array',
      1,
      APP_STORAGE_MAX_MIGRATION_OPS,
    ]);
    expect((migrations.items as SchemaObject).$ref).toBe('#/$defs/storageMigrationOp');

    const path = schema.$defs.storageMigrationPath;
    expect([path.pattern, path.maxLength]).toEqual([
      APP_STORAGE_MIGRATION_PATH_PATTERN,
      APP_STORAGE_MIGRATION_PATH_MAX_LENGTH,
    ]);
    const variants = schema.$defs.storageMigrationOp.oneOf as SchemaObject[];
    const opOf = (v: SchemaObject) =>
      ((v.properties as Record<string, SchemaObject>).op as SchemaObject).const;
    expect(variants.map(opOf)).toEqual([...APP_STORAGE_MIGRATION_OPS]);
    const ackVariant = variants[variants.length - 1];
    expect(ackVariant.required).toEqual(['op', 'path', 'keyword']);
    const ack = ackVariant.properties as Record<string, SchemaObject>;
    expect([ack.path.pattern, ack.path.maxLength]).toEqual([
      APP_STORAGE_MIGRATION_ACK_PATH_PATTERN,
      APP_STORAGE_MIGRATION_PATH_MAX_LENGTH,
    ]);
    expect(ack.keyword.enum).toEqual([...APP_STORAGE_ACKNOWLEDGEABLE_KEYWORDS]);
    expect(ack.keyword.enum).not.toContain('required');
  });

  it('pins the permission-hook declaration to the exported constants', () => {
    const collections = (storageSchema.properties as Record<string, SchemaObject>).collections;
    const collection = Object.values(
      collections.patternProperties as Record<string, SchemaObject>
    )[0];
    const declared = (collection.properties as Record<string, SchemaObject>).hook;
    expect(declared.$ref).toBe('#/$defs/storageCollectionHook');
    expect(String(declared.description)).toMatch(
      /^Optional, in a limited rollout: a new or changed hook is refused at submit, on the git-push path and at approve unless the platform has enabled hooks for the account that submitted the version; a hook kept exactly as approved is accepted\. /
    );
    const def = schema.$defs.storageCollectionHook;
    expect(def.type).toBe('object');
    expect(def.additionalProperties).toBe(false);
    expect(def.required).toEqual(['file', 'sha256']);
    const p = def.properties as Record<string, SchemaObject>;
    expect(Object.keys(p)).toEqual(['file', 'sha256', 'timeoutMs']);
    expect([p.file.type, p.file.pattern, p.file.maxLength]).toEqual([
      'string',
      APP_STORAGE_HOOK_FILE_PATTERN,
      APP_STORAGE_HOOK_FILE_MAX_LENGTH,
    ]);
    expect((p.file.not as SchemaObject).pattern).toBe(
      APP_STORAGE_HOOK_FILE_FORBIDDEN_SEGMENT_PATTERN
    );
    expect([p.sha256.type, p.sha256.pattern]).toEqual(['string', APP_STORAGE_HOOK_SHA256_PATTERN]);
    expect([p.timeoutMs.type, p.timeoutMs.minimum, p.timeoutMs.maximum]).toEqual([
      'integer',
      APP_STORAGE_HOOK_TIMEOUT_MIN_MS,
      APP_STORAGE_HOOK_TIMEOUT_MAX_MS,
    ]);
  });

  it('pins the read-hook declaration to the exported constants, as its own key', () => {
    const collections = (storageSchema.properties as Record<string, SchemaObject>).collections;
    const collection = Object.values(
      collections.patternProperties as Record<string, SchemaObject>
    )[0];
    const declared = (collection.properties as Record<string, SchemaObject>).readHook;
    expect(declared.$ref).toBe('#/$defs/storageCollectionReadHook');
    // In a limited rollout (the `readHooks` switch on, a new or changed one gated per account by
    // the hooks cohort, storage-hooks.ts), never RESERVED.
    expect(String(declared.description)).toMatch(
      /^Optional, in a limited rollout: a new or changed read hook is refused at submit, on the git-push path and at approve unless the platform has enabled read hooks for the account that submitted the version; a read hook kept exactly as approved is accepted\. /
    );
    expect(String(declared.description)).not.toMatch(/RESERVED|do not declare it yet/);
    const def = schema.$defs.storageCollectionReadHook;
    expect([def.type, def.additionalProperties, def.required]).toEqual([
      'object',
      false,
      ['file', 'sha256'],
    ]);
    const p = def.properties as Record<string, SchemaObject>;
    expect(Object.keys(p)).toEqual(['file', 'sha256', 'timeoutMs']);
    expect([p.file.type, p.file.pattern, p.file.maxLength]).toEqual([
      'string',
      APP_STORAGE_HOOK_FILE_PATTERN,
      APP_STORAGE_HOOK_FILE_MAX_LENGTH,
    ]);
    expect((p.file.not as SchemaObject).pattern).toBe(
      APP_STORAGE_HOOK_FILE_FORBIDDEN_SEGMENT_PATTERN
    );
    expect([p.sha256.type, p.sha256.pattern]).toEqual(['string', APP_STORAGE_HOOK_SHA256_PATTERN]);
    expect([p.timeoutMs.type, p.timeoutMs.minimum, p.timeoutMs.maximum]).toEqual([
      'integer',
      APP_STORAGE_READ_HOOK_TIMEOUT_MIN_MS,
      APP_STORAGE_READ_HOOK_TIMEOUT_MAX_MS,
    ]);
  });

  it('pins the extends declaration to the exported constants', () => {
    const collections = (storageSchema.properties as Record<string, SchemaObject>).collections;
    const collection = Object.values(
      collections.patternProperties as Record<string, SchemaObject>
    )[0];
    const declared = (collection.properties as Record<string, SchemaObject>).extends;
    expect(declared.$ref).toBe('#/$defs/storageCollectionExtends');
    const def = schema.$defs.storageCollectionExtends;
    expect([def.type, def.additionalProperties, def.required]).toEqual([
      'object',
      false,
      ['from', 'collection'],
    ]);
    const p = def.properties as Record<string, SchemaObject>;
    expect(Object.keys(p)).toEqual(['from', 'collection']);
    expect([p.from.type, p.from.pattern]).toEqual(['string', APP_STORAGE_IMPORT_FROM_RE.source]);
    expect([p.collection.type, p.collection.pattern]).toEqual([
      'string',
      APP_STORAGE_COLLECTION_NAME_RE.source,
    ]);
    // In a limited rollout (the `extensions` switch on, a new one gated per account by the
    // extensions cohort, storage-extends.ts), never RESERVED.
    expect(String(declared.description)).toMatch(
      /^Optional, in a limited rollout: a new `extends` is refused at submit, on the git-push path and at approve unless the platform has enabled extensions for the account that submitted the version\. /
    );
    expect(String(declared.description)).not.toMatch(/RESERVED|do not declare it yet/);
  });

  it('states, in the storage description, exactly what submit refuses and what is in a limited rollout', () => {
    // The switches that are OFF are refused for every account ("not available yet"); hook,
    // readHook and extends are ON and gated per account by a Flipt cohort (storage-hooks.ts,
    // storage-extends.ts). Flipping any switch must fail here until the sentences below move.
    const off = Object.entries(APP_STORAGE_ENABLED_FEATURES)
      .filter(([, on]) => !on)
      .map(([f]) => f)
      .sort();
    expect(off).toEqual([
      'anyoneWrites',
      'logCollections',
      'ownerWrites',
      'perAuthorWriteBudget',
      'registryExport',
      'ttl',
    ]);
    expect([
      APP_STORAGE_ENABLED_FEATURES.hooks,
      APP_STORAGE_ENABLED_FEATURES.readHooks,
      APP_STORAGE_ENABLED_FEATURES.extensions,
    ]).toEqual([true, true, true]);

    const description = String(storageSchema.description).replace(/\s+/g, ' ');
    const sentences = description.match(
      /This schema describes the WHOLE declaration[^]*?(?=Kept in lockstep with )/
    );
    expect(sentences?.[0].trim()).toBe(
      'This schema describes the WHOLE declaration, including features the platform does not accept yet: today the server\'s manifest validation refuses `kind` "log", `ttlSeconds`, `dailyWritesPerAuthor`, `registry`, `write` "anyone" and `write` "owner" with a message saying they are not available yet, so those validate offline and are rejected at submit. `hook`, `readHook` and `extends` are in a limited rollout: a new or changed one is refused unless the platform has enabled that feature for the account that submitted the version (see each one\'s own description).'
    );
  });

  it('the evaluator resolves a local $ref and refuses one it cannot resolve', () => {
    const doc = { $defs: { s: { type: 'string' } }, properties: { a: { $ref: '#/$defs/s' } } };
    expect(schemaAccepts(doc, { a: 'x' })).toBe(true);
    expect(schemaAccepts(doc, { a: 1 })).toBe(false);
    expect(() => schemaAccepts({ $ref: '#/$defs/missing' }, 1)).toThrow(/cannot resolve/);
  });

  // docs/app-storage-generic-core.md, rollout step 5: the tally primitives are removed, and the
  // published schema says so WITHOUT changing what validates (approved manifests keep them, inert;
  // submit refuses a new one, `deprecatedPrimitiveErrors`).
  it('marks counters and marks removed (and write "none" in its description), as annotations only', () => {
    const collections = (storageSchema.properties as Record<string, SchemaObject>).collections;
    const collection = Object.values(
      collections.patternProperties as Record<string, SchemaObject>
    )[0];
    const p = collection.properties as Record<string, SchemaObject>;
    for (const field of ['counters', 'marks'] as const) {
      expect(p[field].deprecated, field).toBe(true);
      expect(String(p[field].description), field).toMatch(/^REMOVED — use a viewer-keyed/);
    }
    // Not the whole `write` property: "own" is not deprecated, so `none` is deprecated in the
    // description only (`deprecated` cannot sit on one enum value), and the description must not
    // also offer it as available.
    expect(p.write.deprecated).toBeUndefined();
    const write = String(p.write.description);
    expect(write).toContain('"none" is REMOVED');
    expect(write).toContain('READ-ONLY');
    expect(write).toContain('Use "own" with `keyedBy` (a viewer-keyed collection) instead.');
    expect(write).not.toContain('Available today: "own" and "none".');
    // Still accepted by the schema (and the parser, with every feature on, as on replay).
    for (const storage of [
      one({ visibility: 'shared', write: 'none', counters: ['plays'] }),
      shared({ marks: ['vote'], counters: ['views'] }),
    ]) {
      expect(schemaAccepts(storageSchema, storage, schema)).toBe(true);
      expect(parserAccepts(storage)).toBe(true);
    }
  });

  it('the evaluator refuses a keyword it does not implement', () => {
    expect(() => schemaAccepts({ exclusiveMinimum: 1 }, 2)).toThrow(
      /does not implement "exclusiveMinimum"/
    );
  });

  it.each(CASES)('%s → schema and parser agree (accept=%s)', (_label, storage, expected) => {
    expect(schemaAccepts(storageSchema, storage, schema)).toBe(expected);
    expect(parserAccepts(storage)).toBe(expected);
  });

  // The production switch: the phased cases above are refused, and nothing else changes.
  it.each(CASES.filter(([, , accepted]) => accepted))(
    '%s → under the production feature switch',
    (_label, storage, _accepted, phased) => {
      expect(parseManifestStorage({ storage }).errors.length === 0).toBe(!phased);
    }
  );

  it.each(PARSER_ONLY)('%s → schema accepts, parser refuses (parser-only rule)', (_l, storage) => {
    expect(schemaAccepts(storageSchema, storage, schema)).toBe(true);
    expect(parserAccepts(storage)).toBe(false);
  });

  it.each(PARSER_ONLY_MANIFESTS)(
    '%s → schema accepts, parser refuses (rule across storage and the manifest)',
    (_l, manifest) => {
      expect(schemaAccepts(storageSchema, manifest.storage, schema)).toBe(true);
      expect(parseManifestStorage(manifest, ALL_ON).errors.length).toBeGreaterThan(0);
      // Positive control: the same storage with no outputDir is accepted.
      expect(parserAccepts(manifest.storage)).toBe(true);
    }
  );
});
