/**
 * App Blocks APP STORAGE — the manifest-declared `storage` contract (the document store
 * that replaces the per-viewer `kv` store and the `shared_kv` feed). Pure and client-safe:
 * no server imports (the manifest validator that imports it is client-bundle-safe).
 *
 * An app declares, in its reviewed manifest, every COLLECTION it stores documents in and,
 * per collection, who can read it (`visibility`), who can write it (`write`), the counters
 * and marks it keeps and the fields it can be filtered or sorted by. Nothing is created
 * implicitly at runtime: the visibility and write policy are what a moderator has to see,
 * and the platform can only enforce what is written down.
 *
 * Every bound below is mirrored in `public/schemas/app-block/v1.json` (the published
 * manifest schema); `manifest-storage.schema-drift.test.ts` pins the two together, both
 * structurally and by evaluating one table of declarations against each.
 *
 * 🔴 THE SCHEMA CARRIES THE WHOLE SHAPE, THIS MODULE ALSO DECIDES WHAT IS SWITCHED ON. The
 * canonical schema is byte-mirrored into the CLI and the SDK, and each mirror can only be
 * synced after the canonical copy is live, so the full shape (including log collections,
 * TTL and owner-written documents) lands in the schema once. Features that are not built
 * yet are refused HERE, by {@link APP_STORAGE_ENABLED_FEATURES}, with a message that says
 * so. Turning one on later is a one-line change to that object and no schema change.
 */

import { boundedManifestParse } from './manifest-bounded-parse';

/** The scope every app that declares a collection must request. Consent-exempt. */
export const APP_STORAGE_BASE_SCOPE = 'apps:storage';
/**
 * The scope that lets a viewer create or edit documents OTHER viewers read, under the
 * viewer's own identity. Sensitive (needs a `scopeJustifications` entry) and consent-gated.
 */
export const APP_STORAGE_PUBLISH_SCOPE = 'apps:storage:publish';
/**
 * The scope that lets an app read (and, with `access: "readwrite"`, write) the viewer's data in
 * ANOTHER app, as that viewer, through the imports it declares in `storage.imports`. Sensitive
 * (needs a `scopeJustifications` entry) and consent-gated; the grant is recorded per (viewer,
 * consumer app, source app) with the collections and access the prompt showed — see
 * `storage-import-grant.service.ts`. It is not publish consent in the source: a write to one of
 * the source's shared collections also needs the viewer's own {@link APP_STORAGE_PUBLISH_SCOPE}
 * there.
 */
export const APP_STORAGE_IMPORT_SCOPE = 'apps:storage:import';

/** Collection names. The length lives in the regex so the schema key equals its `.source`. */
export const APP_STORAGE_COLLECTION_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
/** Most collections one app may declare. */
export const APP_STORAGE_MAX_COLLECTIONS = 16;

/**
 * `storage.imports`: the collections of OTHER apps this app reads or writes as the viewer.
 * `from` is the source app's `blockId` — its slug, the one public app identifier that is unique
 * (`app_blocks_block_id_unique`) and stable across versions (the database id of a block row is
 * not public, and an OAuth client id changes on re-approval). Same rule as the manifest's own
 * `blockId`. At most {@link APP_STORAGE_MAX_IMPORTS} imports, one per source app, each naming 1
 * to {@link APP_STORAGE_MAX_IMPORT_COLLECTIONS} of the source's collections (the most a source
 * can declare, so a fork can import every collection of its parent).
 */
export const APP_STORAGE_MAX_IMPORTS = 8;
export const APP_STORAGE_MAX_IMPORT_COLLECTIONS = 16;
export const APP_STORAGE_IMPORT_FROM_RE = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
export const APP_STORAGE_IMPORT_ACCESS = ['read', 'readwrite'] as const;
export type AppStorageImportAccess = (typeof APP_STORAGE_IMPORT_ACCESS)[number];

/**
 * Counter and mark names — the same rule as a collection name. Counters and marks were REMOVED
 * (docs/app-storage-generic-core.md, rollout step 5): the parser still validates them exactly as
 * before, so every approved manifest parses (and keeps its schema majors) unchanged, but nothing
 * serves them, and submit refuses one a collection did not already declare
 * (`deprecatedPrimitiveErrors`). A declared one is inert.
 */
export const APP_STORAGE_TALLY_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
/** Most counters one collection may declare. */
export const APP_STORAGE_MAX_COUNTERS = 8;
/** Most marks one collection may declare (built-in marks do not count). */
export const APP_STORAGE_MAX_MARKS = 8;

/**
 * Mark names reserved on every shared collection. `report` is the name a moderation report is
 * stored under (the report API), so an app neither declares it nor reads its count. Declaring one is refused, and so is a
 * COUNTER of the same name — a counter and a mark of one name would be two different
 * tallies a reader can confuse.
 */
export const APP_STORAGE_BUILTIN_MARKS: readonly string[] = ['report'];

/**
 * An index name IS the path of the field it indexes inside a document's `data`: up to
 * {@link APP_STORAGE_INDEX_MAX_DEPTH} segments joined by `.`, each a letter followed by up
 * to 31 letters, digits or `_` (so `status`, `datasetId`, `meta.round`). Case is allowed
 * because app data uses camelCase field names. No array indexing, no escaping: a field
 * whose name contains `.` cannot be indexed.
 */
export const APP_STORAGE_INDEX_MAX_DEPTH = 3;
export const APP_STORAGE_INDEX_PATH_RE =
  /^[A-Za-z][A-Za-z0-9_]{0,31}(\.[A-Za-z][A-Za-z0-9_]{0,31}){0,2}$/;
/** Most indexes one collection may declare. */
export const APP_STORAGE_MAX_INDEXES = 4;
export const APP_STORAGE_INDEX_TYPES = ['string', 'number', 'boolean', 'time'] as const;
export type AppStorageIndexType = (typeof APP_STORAGE_INDEX_TYPES)[number];
/**
 * Index names that would collide with a built-in sort key (`sort=key|createdAt|updatedAt`).
 * A query naming one of these sorts by the built-in, so an index of that name could never
 * be used.
 */
export const APP_STORAGE_RESERVED_INDEX_NAMES: readonly string[] = [
  'key',
  'createdAt',
  'updatedAt',
];

export const APP_STORAGE_KINDS = ['docs', 'log'] as const;
export type AppStorageKind = (typeof APP_STORAGE_KINDS)[number];
export const APP_STORAGE_VISIBILITIES = ['private', 'shared'] as const;
export type AppStorageVisibility = (typeof APP_STORAGE_VISIBILITIES)[number];
/**
 * Who may create, update and delete documents in a SHARED collection:
 *   - `own`    — eligible viewers create; only a document's author updates or deletes it.
 *   - `anyone` — eligible viewers may update or delete any document (later phase; see the
 *                feature switch).
 *   - `owner`  — only the app owner writes documents (later phase; see the feature switch).
 *   - `none`   — REMOVED with counters (docs/app-storage-generic-core.md, rollout step 5).
 *                Still parsed, because approved manifests declare it, and served READ-ONLY:
 *                nobody creates, updates or deletes documents (`assertShareWritable`). Never
 *                read as an absent `write` (= `own`). Submit refuses it on a collection that
 *                did not already declare it.
 */
export const APP_STORAGE_WRITE_POLICIES = ['own', 'anyone', 'owner', 'none'] as const;
export type AppStorageWritePolicy = (typeof APP_STORAGE_WRITE_POLICIES)[number];

/**
 * `keyedBy` on a shared `write: "own"` collection: the server derives each document's key from
 * the verified viewer (`viewer`: at most one document per viewer), or from a parent key the
 * client names plus the viewer (`parent+viewer`: at most one per viewer per parent), or from the
 * viewer's app-wide namespace plus a key the client names (`author`: any number per viewer, at
 * `<ns>:<key>`, so no viewer can write under another's namespace). The key is never taken whole
 * from the request (`doc-store-viewer-keyed.ts`; `docs/app-storage-generic-core.md`,
 * "Viewer-keyed documents"). Immutable once approved (`checkStorageMigrations`).
 */
export const APP_STORAGE_KEYED_BY = ['viewer', 'parent+viewer', 'author'] as const;
export type AppStorageKeyedBy = (typeof APP_STORAGE_KEYED_BY)[number];

/** `ttlSeconds` bounds: one minute to 365 days. */
export const APP_STORAGE_TTL_MIN_SECONDS = 60;
export const APP_STORAGE_TTL_MAX_SECONDS = 31_536_000;
/** `maxEntries` (log collections) bounds. */
export const APP_STORAGE_LOG_MAX_ENTRIES = 10_000;
/** `dailyWritesPerAuthor` bounds. */
export const APP_STORAGE_MAX_DAILY_WRITES_PER_AUTHOR = 1_000;

/**
 * `ownedModelVersions` entries: pointers into a document's `data`, checked on every create and
 * update (`doc-store-ownership.ts`). 1 to 4 plain identifier segments, so a pointer names
 * exactly one field: no array indexes (which would check one element and leave the others
 * unchecked), no escapes. A string, not a `RegExp`, because the schema's `pattern` must equal
 * it byte for byte and `RegExp.source` escapes `/`.
 */
export const APP_STORAGE_OWNED_POINTER_PATTERN = '^(/[A-Za-z_][A-Za-z0-9_]{0,63}){1,4}$';
export const APP_STORAGE_OWNED_POINTER_RE = new RegExp(APP_STORAGE_OWNED_POINTER_PATTERN, 'u');
/** Most pointers one collection may declare in `ownedModelVersions`. */
export const APP_STORAGE_MAX_OWNED_MODEL_VERSIONS = 4;
/**
 * The write policies of a SHARED collection under which `ownedModelVersions` may be declared:
 * the ones where the viewer making a write is always the document's author. Under `anyone` a
 * viewer could put their own version into another viewer's document; under `owner` and `none`
 * no viewer writes `data` at all. Private collections have no readers to mislead.
 */
export const APP_STORAGE_OWNED_MODEL_VERSIONS_WRITE_POLICIES: readonly AppStorageWritePolicy[] = [
  'own',
];

/**
 * COLLECTION SCHEMAS (`schema`): an opt-in JSON Schema SUBSET that every document's `data` in
 * the collection must match, checked by the store on every create and update (never on
 * counters or marks; `doc-store-schema.ts`). Only these keywords exist; any other is refused
 * by name, so a keyword the store would silently ignore can never read as enforced.
 *
 * Semantics (shared with every other evaluator of the subset, the CLI's included): keywords
 * that do not apply to a value's type are ignored (draft 2020-12); `integer` is a number with
 * no fraction and `number` includes it; string lengths count code points; `pattern` is an
 * ECMAScript regular expression with the `u` flag, unanchored; `enum` and `const` compare by
 * JSON value; `items` is one schema for every element; `required` and `additionalProperties`
 * use own keys only.
 */
export const APP_STORAGE_SCHEMA_KEYWORDS = [
  'type',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'const',
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
  'description',
] as const;
export const APP_STORAGE_SCHEMA_TYPES = [
  'object',
  'array',
  'string',
  'number',
  'integer',
  'boolean',
  'null',
] as const;
export type AppStorageSchemaType = (typeof APP_STORAGE_SCHEMA_TYPES)[number];
/** A collection schema as declared: a JSON object whose keywords are the subset above. */
export type AppStorageCollectionSchema = { readonly [keyword: string]: unknown };
/**
 * Most schemas nested inside one another, the collection's own schema counting as 1 (each
 * `properties` entry, `items` and `additionalProperties` schema is one level deeper).
 */
export const APP_STORAGE_SCHEMA_MAX_DEPTH = 16;
/** Most bytes of one collection schema, as UTF-8 JSON (`JSON.stringify`, no whitespace). */
export const APP_STORAGE_SCHEMA_MAX_BYTES = 16 * 1024;
/** Longest `pattern` source, in code points (as JSON Schema's `maxLength` counts). */
export const APP_STORAGE_SCHEMA_PATTERN_MAX_LENGTH = 256;
/**
 * A schema with a `pattern` must also declare `maxLength` of at most this, so a stored pattern
 * only ever runs against a bounded string (the store checks `maxLength` before `pattern`). The
 * submit gate also refuses a pattern that can backtrack catastrophically (recheck), which input
 * length alone cannot bound. The same ceiling as a manifest setting's patterned input.
 */
export const APP_STORAGE_SCHEMA_PATTERNED_MAX_LENGTH = 1000;
/** Most `pattern`s one collection schema may declare: each costs a ReDoS analysis at submit. */
export const APP_STORAGE_SCHEMA_MAX_PATTERNS = 16;
/**
 * Most `pattern`s all of a manifest's collection schemas may declare together. Each distinct
 * one costs a ReDoS analysis at submit that blocks the event loop (up to about a second for a
 * long pattern), so without this a manifest could queue 16 collections × 16 patterns.
 */
export const APP_STORAGE_MANIFEST_MAX_PATTERNS = 32;
/**
 * The flags a collection schema's `pattern` is compiled with, by the store and the parser,
 * and analysed with by the submit-time ReDoS gate. One constant, so the gate can never read a
 * pattern differently from how it runs.
 */
export const APP_STORAGE_SCHEMA_PATTERN_FLAGS = 'u';

/**
 * SCHEMA MIGRATIONS — what a new version declares about the documents an earlier approved
 * version left in its collections, when it narrows a collection's `schema`.
 *
 * Submit compares every collection schema of the app's previous APPROVED version with the
 * submitted one (a static diff, `storage-schema-migrations.ts`; stored documents are never
 * read) and refuses a BREAKING change — one that can leave a stored document unwritable — unless
 * a migration op covers it. A collection's `migrations` is a list of DECLARATIVE ops (no author
 * code runs on the server), applied to the collection's existing production documents when the
 * version is approved:
 *
 *   - `{ op: "default", path, value }` — set the field when it is missing (its parent object
 *     exists). Covers a newly required property; `value` must match the new schema there.
 *   - `{ op: "rename", from, to }` — move the field when `from` is present and `to` absent
 *     (`to`'s parent object exists). Covers a removed property.
 *   - `{ op: "remove", path }` — delete the field. Covers a removed property, and any narrowing
 *     at or under a field the new schema does not require.
 *   - `{ op: "erase", path }` — a `remove` whose stored values are also PURGED: it covers what
 *     `remove` covers and runs exactly as `remove` does, and
 *     {@link APP_STORAGE_ERASE_RETENTION_DAYS} days after the version is approved the platform
 *     deletes the field from the production documents still stored as they were written before
 *     that approve, except those it cannot place exactly, which it skips and reports
 *     (`storage-erase-run.service.ts`). A `remove` keeps those values, unserved; an `erase` is for
 *     a field the author must not keep. Any `erase`, covering or not, is refused at submit and
 *     approve unless the app is in the erase cohort (Flipt `app-blocks-storage-erase`).
 *   - `{ op: "acknowledge", path, keyword }` — the author accepts that stored documents may
 *     violate this ONE narrowing and are refused on their next write until reshaped. Changes
 *     nothing. ITEMISED: it covers exactly the ONE breaking change whose pointer equals `path`
 *     and whose keyword equals `keyword` (required) — never a prefix, never a child. `path` may
 *     be `""` (a change at the document root) or contain the `*` segment (a change inside
 *     `items` or an `additionalProperties` schema), matched literally. Never a newly `required`
 *     field — that one needs a `default`.
 *
 * Every op is IDEMPOTENT, and the mutation ops must touch disjoint fields (no path equal to or
 * inside another's), so the whole list is too: applying it twice is applying it once, and a
 * re-run is safe. Each op also acts only on a document still in the OLD shape, so it never undoes
 * a write made under the new schema while the run had not reached that document yet: `default`
 * fills only a missing field, `rename` moves only a key the new schema refuses, and `remove` (and
 * `erase`) deletes only a value the new schema refuses there
 * (`applyMigrationOps`).
 *
 * SCOPED TO ONE TRANSITION. Only the ops that cover a breaking change of THIS transition (the
 * previous approved version → this one) run; an op that covers nothing is a submit WARNING and
 * never runs. So a `migrations` list left in a later manifest re-triggers no refusal and never
 * re-runs — a stale `remove` cannot delete a field a later version declares again.
 *
 * A collection REMOVED from the manifest is not refused: its documents are kept and become
 * reachable again if it is declared again. Submit reports it as a warning.
 */
export const APP_STORAGE_MIGRATION_OPS = [
  'default',
  'rename',
  'remove',
  'erase',
  'acknowledge',
] as const;
export type AppStorageMigrationOpName = (typeof APP_STORAGE_MIGRATION_OPS)[number];
/**
 * Days after approve before an `erase` op's stored values are purged: the retention period in which
 * the values are kept, unserved, before the sweep deletes them.
 */
export const APP_STORAGE_ERASE_RETENTION_DAYS = 30;
/** Most ops one collection's `migrations` may declare. */
export const APP_STORAGE_MAX_MIGRATION_OPS = 32;
/**
 * Most segments of a migration path: a field `n` segments deep sits in a schema nested `n + 1`
 * deep, so this is the deepest field a collection schema can describe.
 */
export const APP_STORAGE_MIGRATION_PATH_MAX_SEGMENTS = APP_STORAGE_SCHEMA_MAX_DEPTH - 1;
/** Longest migration path, in UTF-16 code units (as the schema's `maxLength` would count ASCII). */
export const APP_STORAGE_MIGRATION_PATH_MAX_LENGTH = 512;
/** Most bytes of one `default` value, as UTF-8 JSON. */
export const APP_STORAGE_MIGRATION_VALUE_MAX_BYTES = 4096;
/**
 * In a breaking change's pointer, the segment that stands for EVERY array element (`items`) or
 * every undeclared property (`additionalProperties` as a schema). The mutation ops name one object
 * field, so they refuse it; an `acknowledge` path may contain it, matched literally.
 */
export const APP_STORAGE_MIGRATION_ANY_SEGMENT = '*';
/**
 * A JSON Pointer (RFC 6901) of 1 to {@link APP_STORAGE_MIGRATION_PATH_MAX_SEGMENTS} non-empty
 * segments, `~0` and `~1` the only escapes. A string, not a `RegExp`, so the published schema's
 * `pattern` can equal it byte for byte.
 */
export const APP_STORAGE_MIGRATION_PATH_PATTERN = `^(/([^/~]|~[01])+){1,${APP_STORAGE_MIGRATION_PATH_MAX_SEGMENTS}}$`;
/**
 * An `acknowledge` path: the same, but also `""` (the document root), and `*` is an ordinary
 * segment. It is compared for EQUALITY with a breaking change's pointer, never as a prefix.
 */
export const APP_STORAGE_MIGRATION_ACK_PATH_PATTERN = `^(/([^/~]|~[01])+){0,${APP_STORAGE_MIGRATION_PATH_MAX_SEGMENTS}}$`;
const MIGRATION_PATH_RE = new RegExp(APP_STORAGE_MIGRATION_PATH_PATTERN, 'u');
const MIGRATION_ACK_PATH_RE = new RegExp(APP_STORAGE_MIGRATION_ACK_PATH_PATTERN, 'u');
/** The keywords a breaking change can name. */
export const APP_STORAGE_BREAKING_KEYWORDS = [
  'type',
  'const',
  'enum',
  'minimum',
  'maximum',
  'minLength',
  'maxLength',
  'minItems',
  'maxItems',
  'pattern',
  'required',
  'additionalProperties',
  'properties',
] as const;
export type AppStorageBreakingKeyword = (typeof APP_STORAGE_BREAKING_KEYWORDS)[number];
/**
 * The keywords an `acknowledge` op may name: every breaking keyword but `required`. A newly
 * required field cannot be waived — stored documents without it could never be written again —
 * so it is covered only by a `default` that fills it.
 */
export const APP_STORAGE_ACKNOWLEDGEABLE_KEYWORDS = APP_STORAGE_BREAKING_KEYWORDS.filter(
  (k): k is Exclude<AppStorageBreakingKeyword, 'required'> => k !== 'required'
);
export type AppStorageAcknowledgeableKeyword = Exclude<AppStorageBreakingKeyword, 'required'>;

/** One declared migration op, as validated by {@link parseManifestStorage}. */
export type StorageMigrationOp =
  | { op: 'default'; path: string; value: unknown }
  | { op: 'rename'; from: string; to: string }
  | { op: 'remove'; path: string }
  | { op: 'erase'; path: string }
  | { op: 'acknowledge'; path: string; keyword: AppStorageAcknowledgeableKeyword };

/** One JSON Pointer segment, escaped (RFC 6901): `~` as `~0`, then `/` as `~1`. */
export function escapeJsonPointerSegment(segment: string): string {
  return segment.replace(/~/g, '~0').replace(/\//g, '~1');
}

/** The segments of a JSON Pointer, unescaped; `[]` for the root `""`. */
export function jsonPointerSegments(pointer: string): string[] {
  if (pointer === '') return [];
  return pointer
    .slice(1)
    .split('/')
    .map((s) => s.replace(/~1/g, '/').replace(/~0/g, '~'));
}

/** Whether pointer `a` is `b` or names an ancestor of it, segment by segment. */
export function jsonPointerCovers(a: string, b: string): boolean {
  const as = jsonPointerSegments(a);
  const bs = jsonPointerSegments(b);
  return as.length <= bs.length && as.every((s, i) => s === bs[i]);
}

/**
 * PERMISSION HOOKS (`hook`) — a collection may name one author-written ES module that decides,
 * per write, whether the write is allowed (v1: write ops only; the schema stays the floor and runs
 * first). The hook is a file of the SUBMITTED BUNDLE, shipped verbatim — never a build output, so
 * the sha256 the manifest pins can be checked against the bytes at submit and a fork's copy of the
 * source carries it. Submit, the git-push path and approve each verify the file's bytes against
 * `sha256` (`storage-hooks.ts`); the runtime that calls the hook loads it by that sha only.
 *
 * `file` is a relative bundle path of `/`-separated segments, each starting with a letter, digit,
 * `_` or `-` (so no `.`/`..` segment, no hidden file, no leading `/`) and then letters, digits, `_`,
 * `.` or `-`; it ends `.js` or `.mjs`, is at most {@link APP_STORAGE_HOOK_FILE_MAX_LENGTH}
 * characters, has no `node_modules` segment, and is not inside the manifest's `outputDir`. The
 * patterns are strings, not `RegExp`s, so the published schema's `pattern` equals them byte for
 * byte, and they use no lookaround so an RE2 engine (the CLI) reads them the same way.
 */
export const APP_STORAGE_HOOK_FILE_PATTERN =
  '^([A-Za-z0-9_-][A-Za-z0-9_.-]*/)*[A-Za-z0-9_-][A-Za-z0-9_.-]*\\.m?js$';
const HOOK_FILE_RE = new RegExp(APP_STORAGE_HOOK_FILE_PATTERN, 'u');
/** A `node_modules` segment anywhere in `file`. The schema refuses it with `not: { pattern }`. */
export const APP_STORAGE_HOOK_FILE_FORBIDDEN_SEGMENT_PATTERN = '(^|/)node_modules(/|$)';
const HOOK_FILE_FORBIDDEN_SEGMENT_RE = new RegExp(
  APP_STORAGE_HOOK_FILE_FORBIDDEN_SEGMENT_PATTERN,
  'u'
);
export const APP_STORAGE_HOOK_FILE_MAX_LENGTH = 200;
/** A SHA-256 digest as lowercase hex. */
export const APP_STORAGE_HOOK_SHA256_PATTERN = '^[0-9a-f]{64}$';
const HOOK_SHA256_RE = new RegExp(APP_STORAGE_HOOK_SHA256_PATTERN, 'u');
/** `timeoutMs` bounds and the value an absent `timeoutMs` means. */
export const APP_STORAGE_HOOK_TIMEOUT_MIN_MS = 1;
export const APP_STORAGE_HOOK_TIMEOUT_MAX_MS = 500;
export const APP_STORAGE_HOOK_TIMEOUT_DEFAULT_MS = 50;
/** Most bytes of one hook file. Checked against the bundle, not by the manifest parser. */
export const APP_STORAGE_HOOK_MAX_BYTES = 64 * 1024;
const HOOK_KEYS = new Set(['file', 'sha256', 'timeoutMs']);

/** One declared permission hook, as validated by {@link parseManifestStorage}. */
export type DeclaredStorageHook = {
  file: string;
  sha256: string;
  /** Default-filled: {@link APP_STORAGE_HOOK_TIMEOUT_DEFAULT_MS} when the manifest omits it. */
  timeoutMs: number;
};

/**
 * Read-hook `timeoutMs` bounds and default (see {@link DeclaredStorageReadHook}): the write-hook
 * values today, but a read hook's budget covers a whole page, so these may diverge.
 */
export const APP_STORAGE_READ_HOOK_TIMEOUT_MIN_MS = APP_STORAGE_HOOK_TIMEOUT_MIN_MS;
export const APP_STORAGE_READ_HOOK_TIMEOUT_MAX_MS = APP_STORAGE_HOOK_TIMEOUT_MAX_MS;
export const APP_STORAGE_READ_HOOK_TIMEOUT_DEFAULT_MS = APP_STORAGE_HOOK_TIMEOUT_DEFAULT_MS;

/**
 * READ HOOKS (`readHook`) — a collection may name one author-written ES module whose default export
 * `read(input)` shapes what a viewer is served when they read the collection. A SEPARATE key from
 * the write `hook`, with the same shape `{ file, sha256, timeoutMs? }` and the same file rules
 * (pattern, no `node_modules`, not inside `outputDir`, at most {@link APP_STORAGE_HOOK_MAX_BYTES}
 * bytes, pinned by sha256 at submit, push and approve — `storage-hooks.ts`, `kind: 'read'`).
 *
 * `timeoutMs` is the budget for the WHOLE PAGE of one read, not one document: from
 * {@link APP_STORAGE_READ_HOOK_TIMEOUT_MIN_MS} to {@link APP_STORAGE_READ_HOOK_TIMEOUT_MAX_MS},
 * {@link APP_STORAGE_READ_HOOK_TIMEOUT_DEFAULT_MS} when omitted.
 *
 * Refused with `registry: "public"`: the public registry export reads with no viewer, so there is
 * no one to run a read hook for. Allowed with `indexes` (a read whose `where`/`sort` uses an index
 * is refused at read time with 400 `not_supported_here`, since the hook could hide documents an
 * index would count), and on viewer-keyed (`keyedBy`) collections.
 *
 * Declaring one is behind the `readHooks` switch ({@link APP_STORAGE_ENABLED_FEATURES}), which
 * is ON; who may add or change one is the `app-blocks-storage-hooks` cohort's to decide
 * (`storage-hooks.ts`).
 */
export type DeclaredStorageReadHook = DeclaredStorageHook;

/** Which of a collection's two hook keys a declaration is: `hook` (write) or `readHook` (read). */
export type StorageHookKind = 'write' | 'read';
/** The manifest key of each hook kind. */
export const STORAGE_HOOK_KEY_OF: Readonly<Record<StorageHookKind, 'hook' | 'readHook'>> =
  Object.freeze({ write: 'hook', read: 'readHook' });

/**
 * THE READ-HOOKED RULE for every reader that serves an app's documents WITHOUT the site (the
 * registry adapter's private, import, level and per-viewer feeds and its registry export; the
 * app-data mint gate; the site's app-data shadow): whether `manifest` names a `readHook` key on
 * `collection`, or on ANY collection when `collection` is omitted. Only the site's REST read runs a
 * read hook, so a collection this answers true for must never be served by any of them.
 *
 * Read from the RAW manifest, by the key alone, never from {@link parseManifestStorage}: the parser
 * drops a `readHook` it refuses (the `readHooks` switch off, beside `registry`, a bad file) and is
 * all-or-nothing, so a parsed declaration can read as unhooked while the author declared a hook.
 * Fails closed: any `readHook` value, valid or not, counts.
 */
export function manifestDeclaresReadHook(manifest: unknown, collection?: string): boolean {
  if (!isPlainObject(manifest) || !isPlainObject(manifest.storage)) return false;
  const collections = manifest.storage.collections;
  if (!isPlainObject(collections)) return false;
  const hooked = (name: string) => {
    if (!Object.prototype.hasOwnProperty.call(collections, name)) return false;
    const decl = collections[name];
    return isPlainObject(decl) && decl[STORAGE_HOOK_KEY_OF.read] !== undefined;
  };
  return collection === undefined ? Object.keys(collections).some(hooked) : hooked(collection);
}

/**
 * Whether a RAW manifest declares a `keyedBy: "author"` collection (read as
 * {@link manifestDeclaresReadHook} reads hooks). The app-data service does not serve author keys
 * yet, so such an app is never routed to it.
 */
export function manifestDeclaresAuthorKeyed(manifest: unknown, collection?: string): boolean {
  if (!isPlainObject(manifest) || !isPlainObject(manifest.storage)) return false;
  const collections = manifest.storage.collections;
  if (!isPlainObject(collections)) return false;
  const keyed = (name: string) => {
    if (!Object.prototype.hasOwnProperty.call(collections, name)) return false;
    const decl = collections[name];
    return isPlainObject(decl) && decl.keyedBy === 'author';
  };
  return collection === undefined ? Object.keys(collections).some(keyed) : keyed(collection);
}

/**
 * `storage.imports` of a RAW manifest, by key (as {@link manifestDeclaresReadHook} reads it, and
 * for the same reason: never from the all-or-nothing parser): each entry's source blockId and the
 * collections it names, `null` when the entry's collection list is not a list of strings (read as
 * any collection, failing closed). An entry with no string `from` is skipped.
 */
export function manifestDeclaresImportedCollections(
  manifest: unknown
): { from: string; collections: string[] | null }[] {
  if (!isPlainObject(manifest) || !isPlainObject(manifest.storage)) return [];
  const imports = manifest.storage.imports;
  if (!Array.isArray(imports)) return [];
  const out: { from: string; collections: string[] | null }[] = [];
  for (const entry of imports) {
    if (!isPlainObject(entry) || typeof entry.from !== 'string') continue;
    const names = entry.collections;
    const collections =
      Array.isArray(names) && names.every((n): n is string => typeof n === 'string') ? names : null;
    out.push({ from: entry.from, collections });
  }
  return out;
}

/**
 * The manifest's `outputDir` as a bundle-path prefix: `""` when it names the project root (every
 * file is inside it), `null` when the manifest has none (or one the validator refuses anyway).
 */
function outputDirPrefix(outputDir: unknown): string | null {
  if (typeof outputDir !== 'string') return null;
  let dir = outputDir.trim();
  while (dir.startsWith('./')) dir = dir.slice(2);
  while (dir.endsWith('/')) dir = dir.slice(0, -1);
  return dir === '.' ? '' : dir;
}

/** Whether a hook `file` lies inside the manifest's `outputDir` (the build's output). */
export function isStorageHookFileUnderOutputDir(file: string, outputDir: unknown): boolean {
  const dir = outputDirPrefix(outputDir);
  if (dir === null) return false;
  return dir === '' || file === dir || file.startsWith(`${dir}/`);
}

/**
 * EXTENSIONS (`extends`) — a PRIVATE collection of this app whose documents extend another app's
 * collection key for key: the document under key `k` here extends the source's document under
 * the same key `k`, both read as the same viewer. The join is key identity, so there is no field
 * to validate or index, and one key gives at most one extension. A reader merges the two on read
 * (the base wins a property both declare); nothing is merged or stored at rest, and the source is
 * never written. `from` is the source's blockId and must be covered by a `read` import.
 *
 * Every refusal has its own reason ({@link APP_STORAGE_EXTENDS_REASONS}), returned by the submit
 * routes as `storageExtendsErrors: [{ collection, reason }]` beside the message:
 *
 *   - `extends_not_available`      — the `extensions` feature is switched off.
 *   - `extends_requires_private`   — the collection is not private `docs` without `keyedBy`.
 *   - `extends_import_missing`     — no import of this manifest covers `(from, collection)`.
 *   - `extends_import_readwrite`   — the covering import is `readwrite`: an extension never
 *                                    writes its base, so the import must be `read`.
 *   - `extends_limit`              — more than {@link APP_STORAGE_MAX_EXTENDS} collections extend.
 *
 * and, at submit and approve against the stored manifests (`storage-extends.ts`):
 *
 *   - `extends_not_in_cohort`      — the submitter may not add or change an `extends` yet.
 *   - `extends_base_not_found`     — the source app has no approved version, or its approved
 *                                    manifest does not declare the collection.
 *   - `extends_not_exportable`     — the source declares the collection `exportable: false`.
 *   - `extends_property_collision` — the two schemas declare a top-level property in common.
 *   - `extends_chain`              — the source collection itself extends another.
 *   - `extends_immutable`          — an approved version declared this collection with another
 *                                    `extends`, or none (or this one, and it is now removed).
 */
export const APP_STORAGE_EXTENDS_REASONS = [
  'extends_not_available',
  'extends_requires_private',
  'extends_import_missing',
  'extends_import_readwrite',
  'extends_limit',
  'extends_not_in_cohort',
  'extends_base_not_found',
  'extends_not_exportable',
  'extends_property_collision',
  'extends_chain',
  'extends_immutable',
] as const;
export type AppStorageExtendsReason = (typeof APP_STORAGE_EXTENDS_REASONS)[number];
/** Most collections of one app that may declare `extends`: a merged read holds 2 streams. */
export const APP_STORAGE_MAX_EXTENDS = 4;
const EXTENDS_KEYS = new Set(['from', 'collection']);

/** One declared extension: the source app's blockId and the collection there it extends. */
export type DeclaredStorageExtends = { from: string; collection: string };

/** One refused `extends`, as the submit routes return it. */
export type StorageExtendsProblem = { collection: string; reason: AppStorageExtendsReason };

/**
 * Most errors one parse reports; the rest are summarised in one final line. The errors are
 * joined into the submit response, so without a cap a crafted manifest can turn into a
 * multi-megabyte error message.
 */
export const APP_STORAGE_MAX_ERRORS = 20;

/** The storage features that ship in later phases than the declaration itself. */
export type AppStorageFeature =
  | 'anyoneWrites'
  | 'ownerWrites'
  | 'logCollections'
  | 'ttl'
  | 'perAuthorWriteBudget'
  | 'hooks'
  | 'registryExport'
  | 'viewerKeyedDocs'
  | 'extensions'
  | 'readHooks';

/**
 * 🔴 THE ONE SWITCH for which declared storage features the platform accepts. Everything
 * in the `storage` schema that is not listed here is available now. Each entry is refused
 * by {@link parseManifestStorage} while it is `false`:
 *
 *   - `anyoneWrites`   — `write: "anyone"` (any eligible viewer edits or deletes any document).
 *   - `ownerWrites`    — `write: "owner"` (documents written by the app owner, not viewers).
 *   - `logCollections` — `kind: "log"` (append-only, trimmed to `maxEntries`).
 *   - `ttl`            — `ttlSeconds` (documents that expire).
 *   - `perAuthorWriteBudget` — `dailyWritesPerAuthor` (a per-collection daily write budget
 *                      in place of the platform default; the storage routes do not read it
 *                      yet, so a declared limit must not read as working).
 *   - `hooks`          — `hook` (a permission hook on a collection's writes). ON: the write
 *                      path calls the hook on every write to the collection
 *                      (`doc-store-hook.ts`, through the storage-hook-runner service), failing
 *                      closed when it cannot. Who may ADD or CHANGE a hook is still gated per
 *                      author by the Flipt cohort `app-blocks-storage-hooks` (`storage-hooks.ts`),
 *                      default-off: that cohort is the rollout lever. Needs the hand-applied
 *                      migration `20261224120000_app_storage_hook_sources` (submit refuses a hook
 *                      with a message naming it while the table is missing).
 *   - `registryExport` — `registry: "public"` (the collection's shared documents published to
 *                      registries by the registry adapter).
 *   - `viewerKeyedDocs` — `keyedBy` (viewer-keyed documents, served at `/:c/@me[/:parent]`).
 *                      ON: the runtime shipped in #10216 (`doc-store-viewer-keyed.ts`,
 *                      `viewerKeyedRoute` in `doc-store-api.ts`). In production each collection's
 *                      writes still wait on its own Flipt switch
 *                      (`app-blocks-storage-viewer-keyed-open`, per app with context
 *                      `{ collection }`: default on, closed for the migration-targets segment,
 *                      and closed when the flag is absent or Flipt cannot be read), and every
 *                      `@me` op needs the derivation secret `APP_STORAGE_VIEWER_KEY_SECRET`
 *                      (`503` while it is unset).
 *   - `extensions`     — `extends` (a private collection whose documents extend another app's
 *                      collection, key for key; see {@link APP_STORAGE_EXTENDS_REASONS}). ON: the
 *                      storage info route names each extension's base (`doc-store-api.ts`), for
 *                      `@civitai/sdk`'s `extended()`. Who may ADD or CHANGE an `extends` is still
 *                      gated per author by the Flipt cohort `app-blocks-storage-extensions`
 *                      (`storage-extends.ts`), default-off and failing closed: that cohort is the
 *                      rollout lever, and switching this back off is the rollback (submit refuses
 *                      every `extends` as not available, and info stops naming bases).
 *   - `readHooks`      — `readHook` (a read hook shaping what a viewer is served; see
 *                      {@link APP_STORAGE_READ_HOOK_TIMEOUT_DEFAULT_MS}). ON: who may ADD or CHANGE
 *                      one is gated per author by the same `app-blocks-storage-hooks` cohort as
 *                      `hook` (`storage-hooks.ts`), default-off and failing closed: that cohort is
 *                      the rollout lever. Switching this back off is the rollback for NEW
 *                      declarations (submit refuses every `readHook` as not available,
 *                      `not_available`, `kind: 'read'`). The switch gates DECLARING only:
 *                      the site applies a `readHook` already stored in an approved manifest
 *                      regardless of it (`doc-store-read-hook.ts`), failing closed (503
 *                      `hook_unavailable`) when no read runner is configured.
 *
 * Flip one only in the same change that ships the runtime behind it: an accepted
 * declaration with nothing behind it reads as a working feature to the author and the
 * reviewer alike.
 */
export const APP_STORAGE_ENABLED_FEATURES: Readonly<Record<AppStorageFeature, boolean>> =
  Object.freeze({
    anyoneWrites: false,
    ownerWrites: false,
    logCollections: false,
    ttl: false,
    perAuthorWriteBudget: false,
    hooks: true,
    registryExport: false,
    viewerKeyedDocs: true,
    extensions: true,
    readHooks: true,
  });

/**
 * Every phased feature ON — for reading an APPROVED manifest for its SHAPE (the store, imports,
 * schema migrations): what was approved stays declared even when a feature it uses is switched
 * off today, and each consumer refuses an unsupported collection at use. Never for submit.
 */
export const APP_STORAGE_ALL_FEATURES_ON: Readonly<Record<AppStorageFeature, boolean>> =
  Object.freeze(
    Object.fromEntries(Object.keys(APP_STORAGE_ENABLED_FEATURES).map((f) => [f, true])) as Record<
      AppStorageFeature,
      boolean
    >
  );

export type DeclaredStorageCollection = {
  kind: AppStorageKind;
  visibility: AppStorageVisibility;
  /** Present on shared collections only. */
  write?: AppStorageWritePolicy;
  counters: readonly string[];
  marks: readonly string[];
  indexes: ReadonlyMap<string, AppStorageIndexType>;
  showAuthor: boolean;
  /**
   * A top-level document field the host sets on every write: `'red'` when the writer's token was
   * minted on civitai.red or is a hub OAuth bearer, or when the client sent `'red'`; else `'com'`
   * (a signed block token without a domain included). A client can move it to `'red'` but never
   * off it.
   */
  stampOrigin?: string;
  ttlSeconds?: number;
  maxEntries?: number;
  dailyWritesPerAuthor?: number;
  /** JSON Pointers into `data` that must name the author's own model versions. */
  ownedModelVersions?: readonly string[];
  /**
   * Whether another app may reach this collection through `storage.imports`. Default true (opt
   * out); absent reads as exportable ({@link isCollectionExportable}).
   */
  exportable?: boolean;
  /**
   * Which registries this collection's shared documents are published to. Absent: none — the
   * default, so nothing leaves the platform without an approved opt-in. Shared collections only.
   */
  registry?: AppStorageRegistryAudience;
  /**
   * The schema every document's `data` must match, exactly as declared (validated by
   * {@link parseCollectionSchema}). Absent: documents are not checked.
   */
  schema?: AppStorageCollectionSchema;
  /**
   * The migration ops this version declares for the collection's existing documents (see
   * {@link APP_STORAGE_MIGRATION_OPS}). Absent: none.
   */
  migrations?: readonly StorageMigrationOp[];
  /** The permission hook that decides this collection's writes. Absent: none. */
  hook?: DeclaredStorageHook;
  /** The read hook that shapes what a viewer is served from this collection. Absent: none. */
  readHook?: DeclaredStorageReadHook;
  /**
   * How the server derives a document's key ({@link APP_STORAGE_KEYED_BY}). Absent: keys are the
   * client's or the server's ULID, as on any collection. Shared `write: "own"` only.
   */
  keyedBy?: AppStorageKeyedBy;
  /**
   * The other app's collection this private collection extends, key for key (see
   * {@link APP_STORAGE_EXTENDS_REASONS}). Absent: none. Immutable once approved.
   */
  extends?: DeclaredStorageExtends;
};

/** Who a collection may be published to beyond its app: `public` is every registry. */
export const APP_STORAGE_REGISTRY_AUDIENCES = ['public'] as const;
export type AppStorageRegistryAudience = (typeof APP_STORAGE_REGISTRY_AUDIENCES)[number];

/** Whether the registry adapter may publish this collection's shared documents. */
export function isCollectionRegistryPublic(collection: DeclaredStorageCollection): boolean {
  return collection.visibility === 'shared' && collection.registry === 'public';
}

/** The collections a version publishes to registries, against the previous approved version. */
export type RegistryExportDiff = {
  /** Published by this version, sorted. */
  exported: string[];
  /** Published now and not by the previous version. */
  added: string[];
  /** Published by the previous version and not now. */
  removed: string[];
};

/**
 * Which collections `current` publishes to registries, and how that differs from `previous`
 * (`null` for a first version). Read with every phased feature on, as an approved manifest is,
 * so a moderator is shown the declaration whether or not the feature is enabled yet.
 */
export function registryExportDiff(current: unknown, previous: unknown | null): RegistryExportDiff {
  const exportedBy = (manifest: unknown) =>
    [...parseManifestStorage(manifest, APP_STORAGE_ALL_FEATURES_ON).collections]
      .filter(([, c]) => isCollectionRegistryPublic(c))
      .map(([name]) => name)
      .sort();
  const now = exportedBy(current);
  const before = previous === null ? [] : exportedBy(previous);
  return {
    exported: now,
    added: now.filter((n) => !before.includes(n)),
    removed: before.filter((n) => !now.includes(n)),
  };
}

/** One extension a version declares, as the moderator is shown it. */
export type StorageExtensionSummary = {
  /** This app's collection. */
  collection: string;
  /** The source app's blockId. */
  from: string;
  /** The source collection it extends. */
  base: string;
  /** The access of the import that covers it (`read`; anything else is refused at submit). */
  access: AppStorageImportAccess | null;
};

/** The extensions a version declares, against the previous approved version. */
export type StorageExtensionsDiff = {
  /** Declared by this version, in manifest order. */
  extensions: StorageExtensionSummary[];
  /** Collections extending in this version and not in the previous one. */
  added: string[];
  /** Collections extending in the previous version and not in this one. */
  removed: string[];
};

/**
 * Which collections `current` declares as extensions, beside the imports that cover them, and how
 * that differs from `previous` (`null` for a first version). Read with every phased feature on,
 * as an approved manifest is, so a moderator is shown the declaration whether or not the feature
 * is enabled yet. `null` when neither version declares one.
 */
export function storageExtensionsDiff(
  current: unknown,
  previous: unknown | null
): StorageExtensionsDiff | null {
  const of = (manifest: unknown): StorageExtensionSummary[] => {
    const parsed = parseManifestStorage(manifest, APP_STORAGE_ALL_FEATURES_ON);
    return [...parsed.collections].flatMap(([collection, c]) =>
      c.extends
        ? [
            {
              collection,
              from: c.extends.from,
              base: c.extends.collection,
              access: parsed.imports.get(c.extends.from)?.access ?? null,
            },
          ]
        : []
    );
  };
  const now = of(current);
  const before = previous === null ? [] : of(previous).map((e) => e.collection);
  const names = now.map((e) => e.collection);
  const removed = before.filter((n) => !names.includes(n));
  if (now.length === 0 && removed.length === 0) return null;
  return { extensions: now, added: names.filter((n) => !before.includes(n)), removed };
}

/** Whether another app may reach this collection through an import. */
export function isCollectionExportable(collection: DeclaredStorageCollection): boolean {
  return collection.exportable !== false;
}

/** One declared import: which of the source app's collections, and how. */
export type DeclaredStorageImport = {
  /** The source app's blockId. */
  from: string;
  collections: ReadonlySet<string>;
  access: AppStorageImportAccess;
};

/** Source blockId → its import. A `Map` for the same reason as the collections map. */
export type DeclaredStorageImports = ReadonlyMap<string, DeclaredStorageImport>;

/**
 * Collection name → declaration.
 *
 * 🔴 A `Map`, NOT A PLAIN OBJECT, for the same reason as `DeclaredEvents` in
 * `block-analytics.constants.ts`: the name pattern admits `constructor`, and a plain-object
 * lookup of an undeclared `constructor` returns `Object.prototype.constructor`.
 */
export type DeclaredStorageCollections = ReadonlyMap<string, DeclaredStorageCollection>;

export type ParsedManifestStorage = {
  /** True when the manifest has a `storage` key at all, valid or not. */
  declared: boolean;
  collections: DeclaredStorageCollections;
  imports: DeclaredStorageImports;
  errors: string[];
  /**
   * The `extends` refusals among `errors`, one per refused collection, with their reasons. Kept
   * on failure (it is what the submit routes return as `storageExtendsErrors`).
   */
  extendsProblems: StorageExtendsProblem[];
};

const STORAGE_KEYS = new Set(['collections', 'imports']);
const MIGRATION_OP_KEYS: Record<AppStorageMigrationOpName, ReadonlySet<string>> = {
  default: new Set(['op', 'path', 'value']),
  rename: new Set(['op', 'from', 'to']),
  remove: new Set(['op', 'path']),
  erase: new Set(['op', 'path']),
  acknowledge: new Set(['op', 'path', 'keyword']),
};
const IMPORT_KEYS = new Set(['from', 'collections', 'access']);
const STAMP_ORIGIN_FIELD_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** The value a `stampOrigin` field holds after a write (see `DeclaredStorageCollection`). */
export function stampedOrigin(
  writerOrigin: 'com' | 'red' | undefined,
  sent: unknown
): 'com' | 'red' {
  return writerOrigin === 'red' || sent === 'red' ? 'red' : 'com';
}

/** `data` with its `stampOrigin` field set to `stampedOrigin`; `data` itself when there is none. */
export function stampOriginField<T extends Record<string, unknown>>(
  field: string | undefined,
  writerOrigin: 'com' | 'red' | undefined,
  data: T
): T {
  return field === undefined
    ? data
    : { ...data, [field]: stampedOrigin(writerOrigin, data[field]) };
}

/**
 * `next`, a migration's rewrite of `before`, with the `stampOrigin` field as `before` held it,
 * absent when it was absent. A migration has no writer, so it never sets, moves or clears a stamp.
 */
export function keepOriginStamp(
  field: string | undefined,
  before: Record<string, unknown>,
  next: Record<string, unknown>
): Record<string, unknown> {
  if (field === undefined) return next;
  const { [field]: _rewritten, ...rest } = next;
  return Object.hasOwn(before, field) ? { ...rest, [field]: before[field] } : rest;
}

const COLLECTION_KEYS = new Set([
  'kind',
  'visibility',
  'write',
  'counters',
  'marks',
  'indexes',
  'showAuthor',
  'stampOrigin',
  'ttlSeconds',
  'maxEntries',
  'dailyWritesPerAuthor',
  'ownedModelVersions',
  'exportable',
  'registry',
  'schema',
  'migrations',
  'hook',
  'readHook',
  'keyedBy',
  'extends',
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A key as it appears in an error, bounded so a huge key cannot bloat the message. */
function boundKey(key: string): string {
  return key.length > 80 ? `${key.slice(0, 80)}…` : key;
}

function quoteName(name: string): string {
  return JSON.stringify(boundKey(name));
}

function isIntegerIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

/** `subject` is the field, plus its value when the value is what is gated. */
function notYet(subject: string, feature: string, instead: string): string {
  return `${subject} is not available yet — ${feature} arrive in a later phase of App Storage; ${instead}`;
}

/** Parses `counters` or `marks`. Returns the names, or null when the list is unusable. */
function parseTallyNames(
  at: string,
  raw: unknown,
  max: number,
  kind: 'counter' | 'mark',
  errors: string[]
): string[] | null {
  if (!Array.isArray(raw)) {
    errors.push(`${at} must be an array of names`);
    return null;
  }
  if (raw.length > max) {
    errors.push(`${at} may declare at most ${max} ${kind}s (found ${raw.length})`);
    return null;
  }
  const seen: string[] = [];
  for (const [index, name] of raw.entries()) {
    if (typeof name !== 'string' || !APP_STORAGE_TALLY_NAME_RE.test(name)) {
      errors.push(
        `${at}[${index}] must be lowercase snake_case: a letter, then up to 31 of a-z, 0-9 or _`
      );
      return null;
    }
    if (APP_STORAGE_BUILTIN_MARKS.includes(name)) {
      errors.push(
        kind === 'mark'
          ? `${at}[${index}] "${name}" is a built-in mark on every shared collection — do not declare it`
          : `${at}[${index}] "${name}" is the name of a built-in mark — choose another counter name`
      );
      return null;
    }
    if (seen.includes(name)) {
      errors.push(`${at}[${index}] duplicates an earlier ${kind} (${quoteName(name)})`);
      return null;
    }
    seen.push(name);
  }
  return seen;
}

function parseIndexes(
  at: string,
  raw: unknown,
  errors: string[]
): Map<string, AppStorageIndexType> | null {
  if (!isPlainObject(raw)) {
    errors.push(`${at} must be an object mapping a field path to its type`);
    return null;
  }
  const paths = Object.keys(raw);
  if (paths.length > APP_STORAGE_MAX_INDEXES) {
    errors.push(
      `${at} may declare at most ${APP_STORAGE_MAX_INDEXES} indexes (found ${paths.length})`
    );
    return null;
  }
  const indexes = new Map<string, AppStorageIndexType>();
  for (const path of paths) {
    if (!APP_STORAGE_INDEX_PATH_RE.test(path)) {
      errors.push(
        `${at} key ${quoteName(
          path
        )} must be a field path of 1 to ${APP_STORAGE_INDEX_MAX_DEPTH} segments joined by ".", each a letter then up to 31 letters, digits or _`
      );
      continue;
    }
    if (APP_STORAGE_RESERVED_INDEX_NAMES.includes(path)) {
      errors.push(
        `${at} key ${quoteName(
          path
        )} is a built-in sort key (${APP_STORAGE_RESERVED_INDEX_NAMES.join(
          ', '
        )}) and cannot be an index`
      );
      continue;
    }
    const type = raw[path];
    if (
      typeof type !== 'string' ||
      !(APP_STORAGE_INDEX_TYPES as readonly string[]).includes(type)
    ) {
      errors.push(`${at}.${path} must be one of ${APP_STORAGE_INDEX_TYPES.join(', ')}`);
      continue;
    }
    indexes.set(path, type as AppStorageIndexType);
  }
  return indexes;
}

function parseCollection(
  at: string,
  raw: unknown,
  features: Readonly<Record<AppStorageFeature, boolean>>,
  errors: string[],
  outputDir: unknown,
  extendsProblem: (reason: AppStorageExtendsReason, message: string) => void
): DeclaredStorageCollection | null {
  if (!isPlainObject(raw)) {
    errors.push(`${at} must be an object`);
    return null;
  }
  const before = errors.length;
  for (const key of Object.keys(raw)) {
    if (!COLLECTION_KEYS.has(key)) errors.push(`${at}.${boundKey(key)} is not allowed`);
  }

  const { visibility } = raw;
  if (
    typeof visibility !== 'string' ||
    !(APP_STORAGE_VISIBILITIES as readonly string[]).includes(visibility)
  ) {
    errors.push(`${at}.visibility is required and must be one of private, shared`);
    // Every other rule depends on the visibility, so nothing more can be said usefully.
    return null;
  }
  const vis = visibility as AppStorageVisibility;
  const shared = vis === 'shared';

  let kind: AppStorageKind = 'docs';
  if (raw.kind !== undefined) {
    if (
      typeof raw.kind !== 'string' ||
      !(APP_STORAGE_KINDS as readonly string[]).includes(raw.kind)
    ) {
      errors.push(`${at}.kind must be one of ${APP_STORAGE_KINDS.join(', ')}`);
    } else {
      kind = raw.kind as AppStorageKind;
      if (kind === 'log' && !features.logCollections) {
        errors.push(
          notYet(
            `${at}.kind "log"`,
            'append-only log collections',
            'declare kind "docs" (or omit kind) for now'
          )
        );
      }
    }
  }

  let write: AppStorageWritePolicy | undefined;
  if (!shared) {
    if (raw.write !== undefined) {
      errors.push(
        `${at}.write applies only to shared collections — a private collection is written only by its viewer`
      );
    }
  } else if (raw.write === undefined) {
    errors.push(
      `${at}.write is required on a shared collection and must be one of ${APP_STORAGE_WRITE_POLICIES.join(
        ', '
      )}`
    );
  } else if (
    typeof raw.write !== 'string' ||
    !(APP_STORAGE_WRITE_POLICIES as readonly string[]).includes(raw.write)
  ) {
    errors.push(`${at}.write must be one of ${APP_STORAGE_WRITE_POLICIES.join(', ')}`);
  } else {
    write = raw.write as AppStorageWritePolicy;
    if (write === 'anyone' && !features.anyoneWrites) {
      errors.push(
        notYet(`${at}.write "anyone"`, 'documents any viewer may edit', 'use "own" for now')
      );
    }
    if (write === 'owner' && !features.ownerWrites) {
      errors.push(notYet(`${at}.write "owner"`, 'owner-written documents', 'use "own" for now'));
    }
  }

  const sharedOnly = (field: string) =>
    errors.push(`${at}.${field} applies only to shared collections`);

  // Counters and marks were removed (rollout step 5) and are inert, but their parse is kept
  // exactly as it was, cross-field rules included: approved manifests are replayed through it
  // (`deriveCollectionMajors` skips a manifest that does not parse, which would shift every
  // later major), and a manifest that parsed before must parse now.
  const beforeTallies = errors.length;
  let counters: string[] = [];
  if (raw.counters !== undefined) {
    if (!shared) sharedOnly('counters');
    else
      counters =
        parseTallyNames(
          `${at}.counters`,
          raw.counters,
          APP_STORAGE_MAX_COUNTERS,
          'counter',
          errors
        ) ?? [];
  }
  let marks: string[] = [];
  if (raw.marks !== undefined) {
    if (!shared) sharedOnly('marks');
    else
      marks =
        parseTallyNames(`${at}.marks`, raw.marks, APP_STORAGE_MAX_MARKS, 'mark', errors) ?? [];
  }
  // CROSS-FIELD: a `write: "none"` collection is written ONLY through its counters and
  // marks, so with neither it could never hold anything. Skipped when the tally lists are
  // themselves invalid, which already has its own error.
  if (
    write === 'none' &&
    counters.length === 0 &&
    marks.length === 0 &&
    errors.length === beforeTallies
  ) {
    errors.push(
      `${at} has write "none" but declares no counters or marks, so nothing could ever be written to it — declare at least one counter or mark, or choose another write policy`
    );
  }
  // CROSS-FIELD: one name may not be both a counter and a mark. The two are separate
  // tallies, and `sort=counter:<n>` / `sort=mark:<n>` would then name two different
  // numbers by one word in the review table and in the app's own code.
  for (const name of counters) {
    if (marks.includes(name)) {
      errors.push(
        `${at} declares ${quoteName(name)} as both a counter and a mark — use different names`
      );
    }
  }

  let indexes = new Map<string, AppStorageIndexType>();
  if (raw.indexes !== undefined) {
    indexes = parseIndexes(`${at}.indexes`, raw.indexes, errors) ?? indexes;
  }

  let showAuthor = false;
  if (raw.showAuthor !== undefined) {
    if (!shared) sharedOnly('showAuthor');
    else if (typeof raw.showAuthor !== 'boolean') errors.push(`${at}.showAuthor must be a boolean`);
    else showAuthor = raw.showAuthor;
  }

  if (
    raw.stampOrigin !== undefined &&
    (typeof raw.stampOrigin !== 'string' || !STAMP_ORIGIN_FIELD_RE.test(raw.stampOrigin))
  ) {
    errors.push(`${at}.stampOrigin must be a field name (letters, digits, _; at most 64)`);
  }

  if (raw.ttlSeconds !== undefined) {
    if (!isIntegerIn(raw.ttlSeconds, APP_STORAGE_TTL_MIN_SECONDS, APP_STORAGE_TTL_MAX_SECONDS)) {
      errors.push(
        `${at}.ttlSeconds must be a whole number of seconds from ${APP_STORAGE_TTL_MIN_SECONDS} to ${APP_STORAGE_TTL_MAX_SECONDS}`
      );
    } else if (!features.ttl) {
      errors.push(notYet(`${at}.ttlSeconds`, 'expiring documents', 'remove ttlSeconds for now'));
    }
  }

  if (raw.maxEntries !== undefined) {
    if (kind !== 'log') {
      errors.push(`${at}.maxEntries applies only to kind "log"`);
    } else if (!isIntegerIn(raw.maxEntries, 1, APP_STORAGE_LOG_MAX_ENTRIES)) {
      errors.push(
        `${at}.maxEntries must be a whole number from 1 to ${APP_STORAGE_LOG_MAX_ENTRIES}`
      );
    }
  }

  if (raw.dailyWritesPerAuthor !== undefined) {
    if (!shared) {
      sharedOnly('dailyWritesPerAuthor');
    } else if (write === 'owner') {
      errors.push(
        `${at}.dailyWritesPerAuthor does not apply to write "owner" — only the app owner writes that collection`
      );
    } else if (write === 'none') {
      errors.push(
        `${at}.dailyWritesPerAuthor does not apply to write "none" — viewers do not create or edit documents in that collection`
      );
    } else if (!isIntegerIn(raw.dailyWritesPerAuthor, 1, APP_STORAGE_MAX_DAILY_WRITES_PER_AUTHOR)) {
      errors.push(
        `${at}.dailyWritesPerAuthor must be a whole number from 1 to ${APP_STORAGE_MAX_DAILY_WRITES_PER_AUTHOR}`
      );
    } else if (!features.perAuthorWriteBudget) {
      errors.push(
        notYet(
          `${at}.dailyWritesPerAuthor`,
          'per-collection write budgets',
          'remove dailyWritesPerAuthor for now (the platform default applies)'
        )
      );
    }
  }

  let ownedModelVersions: string[] | null = null;
  if (raw.ownedModelVersions !== undefined) {
    if (!shared) {
      sharedOnly('ownedModelVersions');
    } else if (
      !(write === undefined || APP_STORAGE_OWNED_MODEL_VERSIONS_WRITE_POLICIES.includes(write))
    ) {
      errors.push(
        `${at}.ownedModelVersions applies only to shared collections with write "own" — the viewer writing a document must be its author`
      );
    } else {
      ownedModelVersions = parseOwnedPointers(
        `${at}.ownedModelVersions`,
        raw.ownedModelVersions,
        errors
      );
    }
  }

  if (raw.exportable !== undefined && typeof raw.exportable !== 'boolean') {
    errors.push(`${at}.exportable must be a boolean`);
  }

  if (raw.registry !== undefined) {
    if (!features.registryExport) {
      errors.push(
        notYet(
          `${at}.registry`,
          'collections published to registries',
          'remove it to keep the collection on Civitai only'
        )
      );
    } else if (
      typeof raw.registry !== 'string' ||
      !(APP_STORAGE_REGISTRY_AUDIENCES as readonly string[]).includes(raw.registry)
    ) {
      errors.push(`${at}.registry must be one of ${APP_STORAGE_REGISTRY_AUDIENCES.join(', ')}`);
    } else if (!shared) {
      errors.push(`${at}.registry applies to shared collections only`);
    }
  }

  let schema: AppStorageCollectionSchema | null = null;
  if (raw.schema !== undefined) {
    if (write === 'none') {
      errors.push(
        `${at}.schema does not apply to write "none" — no document body is ever written to that collection, so a schema would check nothing`
      );
    } else {
      schema = parseCollectionSchema(`${at}.schema`, raw.schema, errors);
    }
  }

  let migrations: StorageMigrationOp[] | null = null;
  if (raw.migrations !== undefined) {
    if (write === 'none') {
      errors.push(
        `${at}.migrations does not apply to write "none" — no document body is ever written to that collection, so there is nothing to migrate`
      );
    } else {
      migrations = parseMigrations(`${at}.migrations`, raw.migrations, errors);
    }
  }

  let hook: DeclaredStorageHook | null = null;
  if (raw.hook !== undefined) {
    hook = parseHook(`${at}.hook`, raw.hook, outputDir, errors);
    if (hook && !features.hooks) {
      errors.push(
        notYet(
          `${at}.hook`,
          'permission hooks',
          'remove hook (the collection schema still applies)'
        )
      );
      hook = null;
    }
  }

  let readHook: DeclaredStorageReadHook | null = null;
  if (raw.readHook !== undefined) {
    readHook = parseHook(`${at}.readHook`, raw.readHook, outputDir, errors, 'read');
    if (readHook && !features.readHooks) {
      errors.push(notYet(`${at}.readHook`, 'read hooks', 'remove readHook'));
      readHook = null;
    } else if (readHook && raw.registry !== undefined) {
      errors.push(
        `${at}.readHook cannot be combined with registry — the registry export is read with no viewer, so a read hook could not run for it; remove readHook or registry`
      );
      readHook = null;
    }
  }

  // VIEWER-KEYED: only where one viewer is the author of every key they address (shared, `own`),
  // and only on a collection whose keys are not the server's own (`docs`).
  let keyedBy: AppStorageKeyedBy | undefined;
  if (raw.keyedBy !== undefined) {
    if (
      typeof raw.keyedBy !== 'string' ||
      !(APP_STORAGE_KEYED_BY as readonly string[]).includes(raw.keyedBy)
    ) {
      errors.push(`${at}.keyedBy must be one of ${APP_STORAGE_KEYED_BY.join(', ')}`);
    } else if (!shared) {
      errors.push(
        `${at}.keyedBy applies only to shared collections — a private collection already has one key space per viewer`
      );
    } else if (write !== undefined && write !== 'own') {
      errors.push(
        `${at}.keyedBy applies only to write "own" — the viewer must be the author of the document their key names`
      );
    } else if (kind === 'log') {
      errors.push(`${at}.keyedBy does not apply to kind "log" — log entries have server keys`);
    } else if (raw.counters !== undefined || raw.marks !== undefined) {
      errors.push(
        `${at}.keyedBy cannot be combined with counters or marks — each viewer's document is itself their vote or entry`
      );
    } else if (raw.keyedBy === 'author' && !showAuthor) {
      // The namespace in every key groups one author's documents, so it may only be served where
      // the author is shown anyway.
      errors.push(
        `${at}.keyedBy "author" needs showAuthor: true — every key names its author's namespace`
      );
    } else if (!features.viewerKeyedDocs) {
      errors.push(notYet(`${at}.keyedBy`, 'viewer-keyed documents', 'remove keyedBy for now'));
    } else {
      keyedBy = raw.keyedBy as AppStorageKeyedBy;
    }
  }

  // EXTENSIONS: a private collection of docs, keyed as the base is (so never `keyedBy`). The
  // import that must cover it is checked across the manifest, in `parse`.
  let ext: DeclaredStorageExtends | undefined;
  if (raw.extends !== undefined) {
    const shape = parseExtendsShape(`${at}.extends`, raw.extends, errors);
    if (shape) {
      if (vis !== 'private' || kind === 'log' || raw.keyedBy !== undefined) {
        extendsProblem(
          'extends_requires_private',
          `${at}.extends applies only to a private collection of kind "docs" without keyedBy — an extension holds the viewer's own documents under the base collection's keys`
        );
      } else if (!features.extensions) {
        extendsProblem(
          'extends_not_available',
          notYet(
            `${at}.extends`,
            "extensions of another app's collection",
            'remove extends for now'
          )
        );
      } else {
        ext = shape;
      }
    }
  }

  // A migration keeps each document's stamp (`keepOriginStamp`), so an op on the stamp field
  // would do nothing, or leave a copy of the stamp under a rename's new name.
  if (typeof raw.stampOrigin === 'string' && migrations) {
    const stampPath = `/${escapeJsonPointerSegment(raw.stampOrigin)}`;
    for (const [index, op] of migrations.entries()) {
      const paths =
        op.op === 'acknowledge' ? [] : op.op === 'rename' ? [op.from, op.to] : [op.path];
      if (paths.some((p) => jsonPointerCovers(p, stampPath) || jsonPointerCovers(stampPath, p))) {
        errors.push(
          `${at}.migrations[${index}] touches ${stampPath}, the stampOrigin field — the host sets it on every write and a migration keeps it as stored`
        );
      }
    }
  }

  if (errors.length > before) return null;
  const collection: DeclaredStorageCollection = {
    kind,
    visibility: vis,
    counters,
    marks,
    indexes,
    showAuthor,
  };
  if (write !== undefined) collection.write = write;
  if (raw.stampOrigin !== undefined) collection.stampOrigin = raw.stampOrigin as string;
  if (raw.ttlSeconds !== undefined) collection.ttlSeconds = raw.ttlSeconds as number;
  if (raw.maxEntries !== undefined) collection.maxEntries = raw.maxEntries as number;
  if (raw.dailyWritesPerAuthor !== undefined)
    collection.dailyWritesPerAuthor = raw.dailyWritesPerAuthor as number;
  if (ownedModelVersions) collection.ownedModelVersions = ownedModelVersions;
  if (raw.exportable !== undefined) collection.exportable = raw.exportable as boolean;
  if (raw.registry !== undefined) collection.registry = raw.registry as AppStorageRegistryAudience;
  if (schema) collection.schema = schema;
  if (migrations) collection.migrations = migrations;
  if (hook) collection.hook = hook;
  if (readHook) collection.readHook = readHook;
  if (keyedBy) collection.keyedBy = keyedBy;
  if (ext) collection.extends = ext;
  return collection;
}

/** Parses one collection's `extends` shape: `{ from, collection }`, nothing else. */
function parseExtendsShape(
  at: string,
  raw: unknown,
  errors: string[]
): DeclaredStorageExtends | null {
  if (!isPlainObject(raw)) {
    errors.push(`${at} must be an object { from, collection }`);
    return null;
  }
  const before = errors.length;
  for (const key of Object.keys(raw)) {
    if (!EXTENDS_KEYS.has(key)) {
      errors.push(`${at}.${boundKey(key)} is not allowed (extends takes only from, collection)`);
    }
  }
  const { from, collection } = raw;
  if (typeof from !== 'string' || !APP_STORAGE_IMPORT_FROM_RE.test(from)) {
    errors.push(
      `${at}.from must be the source app's blockId: 3 to 40 of a-z, 0-9 or -, starting with a letter`
    );
  }
  if (typeof collection !== 'string' || !APP_STORAGE_COLLECTION_NAME_RE.test(collection)) {
    errors.push(
      `${at}.collection must be the source collection's name: a letter, then up to 31 of a-z, 0-9 or _`
    );
  }
  if (errors.length > before) return null;
  return { from: from as string, collection: collection as string };
}

/**
 * Parses one collection's `hook` (see {@link APP_STORAGE_HOOK_FILE_PATTERN}). Shape only: whether
 * the file exists in the bundle with that sha256, and its size, need the bundle and are checked
 * server-side (`storage-hooks.ts`).
 */
function parseHook(
  at: string,
  raw: unknown,
  outputDir: unknown,
  errors: string[],
  kind: StorageHookKind = 'write'
): DeclaredStorageHook | null {
  if (!isPlainObject(raw)) {
    errors.push(`${at} must be an object { file, sha256, timeoutMs? }`);
    return null;
  }
  const before = errors.length;
  for (const key of Object.keys(raw)) {
    if (key === 'decide' && kind === 'write') {
      errors.push(
        `${at}.decide is not supported — a v1 permission hook is code only (its file's default export decides each write); remove decide`
      );
    } else if (!HOOK_KEYS.has(key)) {
      errors.push(
        `${at}.${boundKey(key)} is not allowed (${
          STORAGE_HOOK_KEY_OF[kind]
        } takes only file, sha256, timeoutMs)`
      );
    }
  }
  const { file, sha256, timeoutMs } = raw;
  if (
    typeof file !== 'string' ||
    file.length > APP_STORAGE_HOOK_FILE_MAX_LENGTH ||
    !HOOK_FILE_RE.test(file)
  ) {
    errors.push(
      `${at}.file is required and must be the relative path of a .js or .mjs file in the bundle: "/"-separated segments, each starting with a letter, digit, _ or - (no "." or ".." segment, no leading "/"), at most ${APP_STORAGE_HOOK_FILE_MAX_LENGTH} characters`
    );
  } else if (HOOK_FILE_FORBIDDEN_SEGMENT_RE.test(file)) {
    errors.push(
      `${at}.file must not be inside node_modules — a hook is one self-contained module the app ships itself`
    );
  } else if (isStorageHookFileUnderOutputDir(file, outputDir)) {
    errors.push(
      `${at}.file ${quoteName(
        file
      )} is inside the build output (outputDir) — a hook must be a committed source file of the bundle, shipped verbatim, so its sha256 can be checked at submit`
    );
  }
  if (typeof sha256 !== 'string' || !HOOK_SHA256_RE.test(sha256)) {
    errors.push(
      `${at}.sha256 is required and must be the SHA-256 of the file as 64 lowercase hex characters`
    );
  }
  const [minMs, maxMs, defaultMs, per] =
    kind === 'read'
      ? [
          APP_STORAGE_READ_HOOK_TIMEOUT_MIN_MS,
          APP_STORAGE_READ_HOOK_TIMEOUT_MAX_MS,
          APP_STORAGE_READ_HOOK_TIMEOUT_DEFAULT_MS,
          ' for the whole page of one read',
        ]
      : [
          APP_STORAGE_HOOK_TIMEOUT_MIN_MS,
          APP_STORAGE_HOOK_TIMEOUT_MAX_MS,
          APP_STORAGE_HOOK_TIMEOUT_DEFAULT_MS,
          '',
        ];
  if (timeoutMs !== undefined && !isIntegerIn(timeoutMs, minMs, maxMs)) {
    errors.push(
      `${at}.timeoutMs must be a whole number of milliseconds from ${minMs} to ${maxMs}${per} (omitted means ${defaultMs})`
    );
  }
  if (errors.length > before) return null;
  return {
    file: file as string,
    sha256: sha256 as string,
    timeoutMs: (timeoutMs as number | undefined) ?? defaultMs,
  };
}

/**
 * Whether `pointer` is a valid migration path. A mutation op's: one object field, never the root
 * or `*`. An acknowledge's (`ack`): also `""` and `*` segments, since it names a breaking change's
 * pointer exactly.
 */
function isMigrationPath(pointer: unknown, ack = false): pointer is string {
  if (typeof pointer !== 'string' || pointer.length > APP_STORAGE_MIGRATION_PATH_MAX_LENGTH) {
    return false;
  }
  if (ack) return MIGRATION_ACK_PATH_RE.test(pointer);
  if (!MIGRATION_PATH_RE.test(pointer)) return false;
  return !jsonPointerSegments(pointer).includes(APP_STORAGE_MIGRATION_ANY_SEGMENT);
}

function migrationPathError(at: string, ack = false): string {
  return ack
    ? `${at} must be the JSON pointer of one breaking change: "" for the document root, or up to ${APP_STORAGE_MIGRATION_PATH_MAX_SEGMENTS} non-empty segments such as "/meta/title" or "/tags/*" (~0 and ~1 escape ~ and /), at most ${APP_STORAGE_MIGRATION_PATH_MAX_LENGTH} characters`
    : `${at} must be a JSON pointer to one field of the document's data: 1 to ${APP_STORAGE_MIGRATION_PATH_MAX_SEGMENTS} non-empty segments such as "/meta/title", no "*" segment (~0 and ~1 escape ~ and /), at most ${APP_STORAGE_MIGRATION_PATH_MAX_LENGTH} characters`;
}

/**
 * Parses one collection's `migrations` (see {@link APP_STORAGE_MIGRATION_OPS}). Shape only:
 * whether each op covers a breaking change, and whether a `default` value matches the new
 * schema, need the previous version and are checked at submit (`storage-schema-migrations.ts`).
 */
function parseMigrations(at: string, raw: unknown, errors: string[]): StorageMigrationOp[] | null {
  if (!Array.isArray(raw)) {
    errors.push(`${at} must be an array of migration ops`);
    return null;
  }
  // An empty list would read as a declared migration that does nothing.
  if (raw.length === 0 || raw.length > APP_STORAGE_MAX_MIGRATION_OPS) {
    errors.push(
      `${at} must declare 1 to ${APP_STORAGE_MAX_MIGRATION_OPS} ops (found ${raw.length}) — omit it when there is nothing to migrate`
    );
    return null;
  }
  const before = errors.length;
  const ops: StorageMigrationOp[] = [];
  // Every field a mutation op touches, with the op that touches it.
  const touched: { path: string; index: number }[] = [];
  for (const [index, entry] of raw.entries()) {
    const where = `${at}[${index}]`;
    if (!isPlainObject(entry)) {
      errors.push(`${where} must be an object`);
      continue;
    }
    const name = entry.op;
    if (
      typeof name !== 'string' ||
      !(APP_STORAGE_MIGRATION_OPS as readonly string[]).includes(name)
    ) {
      errors.push(`${where}.op must be one of ${APP_STORAGE_MIGRATION_OPS.join(', ')}`);
      continue;
    }
    const op = name as AppStorageMigrationOpName;
    const opBefore = errors.length;
    for (const key of Object.keys(entry)) {
      if (!MIGRATION_OP_KEYS[op].has(key)) {
        errors.push(`${where}.${boundKey(key)} is not allowed on a "${op}" op`);
      }
    }
    const pathOf = (field: 'path' | 'from' | 'to', ack = false): string | null => {
      const value = entry[field];
      if (!isMigrationPath(value, ack)) {
        errors.push(migrationPathError(`${where}.${field}`, ack));
        return null;
      }
      return value;
    };
    if (op === 'default') {
      const path = pathOf('path');
      if (!Object.hasOwn(entry, 'value')) {
        errors.push(`${where}.value is required on a "default" op`);
      } else {
        const bytes = utf8Bytes(JSON.stringify(entry.value) ?? '');
        if (bytes > APP_STORAGE_MIGRATION_VALUE_MAX_BYTES) {
          errors.push(
            `${where}.value is ${bytes} bytes of JSON — a default may be at most ${APP_STORAGE_MIGRATION_VALUE_MAX_BYTES} bytes`
          );
        }
      }
      if (errors.length === opBefore && path !== null) {
        ops.push({ op, path, value: entry.value });
        touched.push({ path, index });
      }
    } else if (op === 'rename') {
      const from = pathOf('from');
      const to = pathOf('to');
      if (errors.length === opBefore && from !== null && to !== null) {
        ops.push({ op, from, to });
        touched.push({ path: from, index }, { path: to, index });
      }
    } else if (op === 'remove' || op === 'erase') {
      const path = pathOf('path');
      if (errors.length === opBefore && path !== null) {
        ops.push({ op, path });
        touched.push({ path, index });
      }
    } else {
      const path = pathOf('path', true);
      const keyword = entry.keyword;
      if (keyword === 'required') {
        errors.push(
          `${where} acknowledges a newly required field, which cannot be waived — documents already stored without it could never be written again; cover it with { "op": "default", "path": ${JSON.stringify(
            typeof entry.path === 'string' ? entry.path : '/field'
          )}, "value": … } instead`
        );
      } else if (
        typeof keyword !== 'string' ||
        !(APP_STORAGE_ACKNOWLEDGEABLE_KEYWORDS as readonly string[]).includes(keyword)
      ) {
        errors.push(
          `${where}.keyword is required and must be one of ${APP_STORAGE_ACKNOWLEDGEABLE_KEYWORDS.join(
            ', '
          )} — an acknowledge covers exactly one breaking change, named by its path and keyword`
        );
      }
      if (errors.length === opBefore && path !== null) {
        ops.push({ op, path, keyword: keyword as AppStorageAcknowledgeableKeyword });
      }
    }
  }
  // CROSS-OP: the mutation ops touch disjoint fields. Each op alone is idempotent; two that
  // touch the same field (or one inside the other) are not together — `remove /b` before
  // `rename /a → /b` deletes on a re-run the value the first run moved there.
  for (let i = 0; i < touched.length; i++) {
    for (let j = i + 1; j < touched.length; j++) {
      const a = touched[i];
      const b = touched[j];
      if (jsonPointerCovers(a.path, b.path) || jsonPointerCovers(b.path, a.path)) {
        errors.push(
          a.index === b.index
            ? `${at}[${a.index}] renames ${quoteName(a.path)} onto ${quoteName(
                b.path
              )}, which overlap — rename a field to a place outside itself`
            : `${at}[${b.index}] touches ${quoteName(b.path)}, which overlaps ${quoteName(
                a.path
              )} touched by ${at}[${
                a.index
              }] — default, rename, remove and erase ops must touch disjoint fields, so re-running them changes nothing`
        );
      }
    }
  }
  return errors.length > before ? null : ops;
}

function parseOwnedPointers(at: string, raw: unknown, errors: string[]): string[] | null {
  if (!Array.isArray(raw)) {
    errors.push(`${at} must be an array of pointers`);
    return null;
  }
  // An empty list would read as a declared ownership rule that checks nothing.
  if (raw.length === 0 || raw.length > APP_STORAGE_MAX_OWNED_MODEL_VERSIONS) {
    errors.push(
      `${at} must declare 1 to ${APP_STORAGE_MAX_OWNED_MODEL_VERSIONS} pointers (found ${raw.length})`
    );
    return null;
  }
  const seen: string[] = [];
  for (const [index, pointer] of raw.entries()) {
    if (typeof pointer !== 'string' || !APP_STORAGE_OWNED_POINTER_RE.test(pointer)) {
      errors.push(
        `${at}[${index}] must be a pointer into the document's data, such as "/workflow/modelVersionId": 1 to 4 segments, each "/" then a letter or _ followed by up to 63 letters, digits or _`
      );
      return null;
    }
    if (seen.includes(pointer)) {
      errors.push(`${at}[${index}] duplicates an earlier pointer (${quoteName(pointer)})`);
      return null;
    }
    seen.push(pointer);
  }
  return seen;
}

function parseImports(
  raw: unknown,
  ownBlockId: unknown,
  errors: string[]
): Map<string, DeclaredStorageImport> {
  const imports = new Map<string, DeclaredStorageImport>();
  if (!Array.isArray(raw)) {
    errors.push('storage.imports must be an array of { from, collections, access }');
    return imports;
  }
  if (raw.length === 0) {
    errors.push('storage.imports must declare at least one import (or omit it)');
    return imports;
  }
  if (raw.length > APP_STORAGE_MAX_IMPORTS) {
    errors.push(
      `storage.imports may declare at most ${APP_STORAGE_MAX_IMPORTS} imports (found ${raw.length})`
    );
    return imports;
  }
  for (const [index, entry] of raw.entries()) {
    const at = `storage.imports[${index}]`;
    if (!isPlainObject(entry)) {
      errors.push(`${at} must be an object`);
      continue;
    }
    const before = errors.length;
    for (const key of Object.keys(entry)) {
      if (!IMPORT_KEYS.has(key)) errors.push(`${at}.${boundKey(key)} is not allowed`);
    }
    const { from, access } = entry;
    if (typeof from !== 'string' || !APP_STORAGE_IMPORT_FROM_RE.test(from)) {
      errors.push(
        `${at}.from must be the source app's blockId: 3 to 40 of a-z, 0-9 or -, starting with a letter`
      );
    } else if (from === ownBlockId) {
      errors.push(`${at}.from names this app itself — declare its collections instead`);
    } else if (imports.has(from)) {
      errors.push(`${at} imports from ${quoteName(from)} again — declare one import per app`);
    }
    if (
      typeof access !== 'string' ||
      !(APP_STORAGE_IMPORT_ACCESS as readonly string[]).includes(access)
    ) {
      errors.push(
        `${at}.access is required and must be one of ${APP_STORAGE_IMPORT_ACCESS.join(', ')}`
      );
    }
    const names = entry.collections;
    const seen = new Set<string>();
    if (!Array.isArray(names) || names.length === 0) {
      errors.push(`${at}.collections must be a non-empty array of collection names`);
    } else if (names.length > APP_STORAGE_MAX_IMPORT_COLLECTIONS) {
      errors.push(
        `${at}.collections may name at most ${APP_STORAGE_MAX_IMPORT_COLLECTIONS} collections (found ${names.length})`
      );
    } else {
      for (const [i, name] of names.entries()) {
        if (typeof name !== 'string' || !APP_STORAGE_COLLECTION_NAME_RE.test(name)) {
          errors.push(
            `${at}.collections[${i}] must be lowercase snake_case: a letter, then up to 31 of a-z, 0-9 or _`
          );
        } else if (seen.has(name)) {
          errors.push(
            `${at}.collections[${i}] duplicates an earlier collection (${quoteName(name)})`
          );
        } else {
          seen.add(name);
        }
      }
    }
    if (errors.length > before) continue;
    imports.set(from as string, {
      from: from as string,
      collections: seen,
      access: access as AppStorageImportAccess,
    });
  }
  return imports;
}

const SCHEMA_KEYWORDS = new Set<string>(APP_STORAGE_SCHEMA_KEYWORDS);
const SCHEMA_TYPES = new Set<string>(APP_STORAGE_SCHEMA_TYPES);
const SCHEMA_COUNT_KEYWORDS = ['minLength', 'maxLength', 'minItems', 'maxItems'] as const;
const SCHEMA_BOUND_PAIRS = [
  ['minLength', 'maxLength'],
  ['minItems', 'maxItems'],
  ['minimum', 'maximum'],
] as const;

function utf8Bytes(s: string): number {
  return new TextEncoder().encode(s).length;
}

/**
 * Parses one collection's `schema` (see {@link APP_STORAGE_SCHEMA_KEYWORDS}). Returns the
 * schema as declared, or null after pushing one error per problem found. The size is checked
 * first, so the walk below only ever sees at most {@link APP_STORAGE_SCHEMA_MAX_BYTES}; the
 * walk stops descending at the depth limit, so its recursion is bounded too.
 */
export function parseCollectionSchema(
  at: string,
  raw: unknown,
  errors: string[]
): AppStorageCollectionSchema | null {
  if (!isPlainObject(raw)) {
    errors.push(`${at} must be a schema object`);
    return null;
  }
  const bytes = utf8Bytes(JSON.stringify(raw));
  if (bytes > APP_STORAGE_SCHEMA_MAX_BYTES) {
    errors.push(
      `${at} is ${bytes} bytes of JSON — a collection schema may be at most ${APP_STORAGE_SCHEMA_MAX_BYTES} bytes`
    );
    return null;
  }
  const before = errors.length;
  const state = { patterns: 0 };
  parseSchemaNode(at, raw, 1, errors, state);
  if (state.patterns > APP_STORAGE_SCHEMA_MAX_PATTERNS) {
    errors.push(
      `${at} declares ${state.patterns} patterns — a collection schema may declare at most ${APP_STORAGE_SCHEMA_MAX_PATTERNS}`
    );
  }
  return errors.length > before ? null : raw;
}

function parseSchemaNode(
  at: string,
  node: unknown,
  depth: number,
  errors: string[],
  state: { patterns: number }
): void {
  if (depth > APP_STORAGE_SCHEMA_MAX_DEPTH) {
    errors.push(
      `${at} is nested too deeply — a collection schema may nest at most ${APP_STORAGE_SCHEMA_MAX_DEPTH} schemas`
    );
    return;
  }
  if (!isPlainObject(node)) {
    errors.push(`${at} must be a schema object`);
    return;
  }
  for (const key of Object.keys(node)) {
    if (!SCHEMA_KEYWORDS.has(key)) {
      errors.push(
        `${at} uses the schema keyword ${quoteName(
          key
        )}, which is not supported — the supported keywords are ${APP_STORAGE_SCHEMA_KEYWORDS.join(
          ', '
        )}`
      );
    }
  }
  const child = (path: string, sub: unknown) =>
    parseSchemaNode(path, sub, depth + 1, errors, state);

  if (node.type !== undefined) {
    const list = Array.isArray(node.type) ? node.type : [node.type];
    const valid =
      list.length > 0 &&
      list.every((t) => typeof t === 'string' && SCHEMA_TYPES.has(t)) &&
      new Set(list).size === list.length;
    if (!valid) {
      errors.push(
        `${at}.type must be one of ${APP_STORAGE_SCHEMA_TYPES.join(
          ', '
        )}, or a non-empty array of them without repeats`
      );
    }
  }
  if (node.properties !== undefined) {
    if (!isPlainObject(node.properties)) {
      errors.push(`${at}.properties must be an object mapping a property name to its schema`);
    } else {
      for (const [name, sub] of Object.entries(node.properties)) {
        child(`${at}.properties.${boundKey(name)}`, sub);
      }
    }
  }
  if (node.required !== undefined) {
    const list = node.required;
    if (
      !Array.isArray(list) ||
      !list.every((k) => typeof k === 'string') ||
      new Set(list).size !== list.length
    ) {
      errors.push(`${at}.required must be an array of distinct property names`);
    }
  }
  if (node.additionalProperties !== undefined && typeof node.additionalProperties !== 'boolean') {
    child(`${at}.additionalProperties`, node.additionalProperties);
  }
  if (node.items !== undefined) child(`${at}.items`, node.items);
  if (node.enum !== undefined && !(Array.isArray(node.enum) && node.enum.length > 0)) {
    errors.push(`${at}.enum must be a non-empty array of values`);
  }
  for (const keyword of SCHEMA_COUNT_KEYWORDS) {
    const value = node[keyword];
    if (value !== undefined && !isIntegerIn(value, 0, Number.MAX_SAFE_INTEGER)) {
      errors.push(`${at}.${keyword} must be a whole number of 0 or more`);
    }
  }
  for (const keyword of ['minimum', 'maximum'] as const) {
    const value = node[keyword];
    if (value !== undefined && !(typeof value === 'number' && Number.isFinite(value))) {
      errors.push(`${at}.${keyword} must be a number`);
    }
  }
  for (const [low, high] of SCHEMA_BOUND_PAIRS) {
    const a = node[low];
    const b = node[high];
    if (typeof a === 'number' && typeof b === 'number' && a > b) {
      errors.push(`${at}.${low} (${a}) is greater than ${high} (${b}), so nothing could match`);
    }
  }
  if (node.pattern !== undefined) {
    state.patterns++;
    const pattern = node.pattern;
    if (
      typeof pattern !== 'string' ||
      Array.from(pattern).length > APP_STORAGE_SCHEMA_PATTERN_MAX_LENGTH
    ) {
      errors.push(
        `${at}.pattern must be a string of at most ${APP_STORAGE_SCHEMA_PATTERN_MAX_LENGTH} characters`
      );
    } else {
      try {
        new RegExp(pattern, APP_STORAGE_SCHEMA_PATTERN_FLAGS);
      } catch {
        errors.push(
          `${at}.pattern is not a valid regular expression (JavaScript syntax with the "u" flag)`
        );
      }
    }
    if (
      !isIntegerIn(node.maxLength, 0, APP_STORAGE_SCHEMA_PATTERNED_MAX_LENGTH) &&
      // A malformed maxLength already has its own error.
      (node.maxLength === undefined || isIntegerIn(node.maxLength, 0, Number.MAX_SAFE_INTEGER))
    ) {
      errors.push(
        `${at}.pattern needs a maxLength of at most ${APP_STORAGE_SCHEMA_PATTERNED_MAX_LENGTH} on the same schema — a pattern only ever runs against a bounded string`
      );
    }
  }
  if (node.description !== undefined && typeof node.description !== 'string') {
    errors.push(`${at}.description must be a string`);
  }
}

/**
 * Every `pattern` in the declared collection schemas, with where it is and the flags it is
 * compiled with — for the submit-time ReDoS gate (`BlockManifestValidator.validateSubmission`),
 * which needs a server-only analyser. Empty when `storage` does not parse (its errors are
 * reported anyway), so a manifest over {@link APP_STORAGE_MANIFEST_MAX_PATTERNS} is never
 * analysed.
 */
export function collectionSchemaPatterns(
  parsed: ParsedManifestStorage
): { at: string; pattern: string; flags: string }[] {
  if (parsed.errors.length > 0) return [];
  return schemaPatternSites(parsed.collections).map(({ at, pattern }) => ({
    at,
    pattern,
    flags: APP_STORAGE_SCHEMA_PATTERN_FLAGS,
  }));
}

/** Every `pattern` in the collections' schemas, in declaration order, with where it is. */
function schemaPatternSites(
  collections: ReadonlyMap<string, DeclaredStorageCollection>
): { at: string; pattern: string }[] {
  const out: { at: string; pattern: string }[] = [];
  const walk = (at: string, node: unknown) => {
    if (!isPlainObject(node)) return;
    if (typeof node.pattern === 'string') out.push({ at: `${at}.pattern`, pattern: node.pattern });
    if (isPlainObject(node.properties)) {
      for (const [name, sub] of Object.entries(node.properties)) {
        walk(`${at}.properties.${boundKey(name)}`, sub);
      }
    }
    walk(`${at}.items`, node.items);
    walk(`${at}.additionalProperties`, node.additionalProperties);
  };
  for (const [name, collection] of collections) {
    if (collection.schema) walk(`storage.collections.${name}.schema`, collection.schema);
  }
  return out;
}

function parse(
  manifest: unknown,
  features: Readonly<Record<AppStorageFeature, boolean>>
): ParsedManifestStorage {
  const collections = new Map<string, DeclaredStorageCollection>();
  const noImports = new Map<string, DeclaredStorageImport>();
  const extendsProblems: StorageExtendsProblem[] = [];
  if (!isPlainObject(manifest) || manifest.storage === undefined) {
    return { declared: false, collections, imports: noImports, errors: [], extendsProblems };
  }
  const storage = manifest.storage;
  if (!isPlainObject(storage)) {
    return {
      declared: true,
      collections,
      imports: noImports,
      errors: ['storage must be an object'],
      extendsProblems,
    };
  }
  const errors: string[] = [];
  const problemFor = (collection: string) => (reason: AppStorageExtendsReason, message: string) => {
    errors.push(message);
    extendsProblems.push({ collection, reason });
  };
  for (const key of Object.keys(storage)) {
    if (!STORAGE_KEYS.has(key)) {
      errors.push(
        `storage.${boundKey(key)} is not allowed (storage takes only collections and imports)`
      );
    }
  }
  const beforeImports = errors.length;
  const imports =
    storage.imports === undefined
      ? noImports
      : parseImports(storage.imports, manifest.blockId, errors);
  const importsParsed = errors.length === beforeImports;
  const done = (): ParsedManifestStorage => ({
    declared: true,
    collections,
    imports,
    errors,
    extendsProblems,
  });
  const raw = storage.collections;
  // An app that only reads other apps' data declares no collections of its own.
  if (raw === undefined && storage.imports !== undefined) return done();
  if (!isPlainObject(raw)) {
    errors.push('storage.collections must be an object mapping collection name to declaration');
    return done();
  }
  const names = Object.keys(raw);
  if (names.length === 0) {
    errors.push('storage.collections must declare at least one collection (or omit storage)');
    return done();
  }
  if (names.length > APP_STORAGE_MAX_COLLECTIONS) {
    errors.push(
      `storage.collections may declare at most ${APP_STORAGE_MAX_COLLECTIONS} collections (found ${names.length})`
    );
    return done();
  }
  for (const name of names) {
    if (!APP_STORAGE_COLLECTION_NAME_RE.test(name)) {
      errors.push(
        `storage.collections key ${quoteName(
          name
        )} must be lowercase snake_case: a letter, then up to 31 of a-z, 0-9 or _`
      );
      continue;
    }
    const collection = parseCollection(
      `storage.collections.${name}`,
      raw[name],
      features,
      errors,
      manifest.outputDir,
      problemFor(name)
    );
    if (collection) collections.set(name, collection);
  }
  // CROSS-FIELD: an extension reads its base through a declared `read` import of exactly that
  // collection. Skipped when the imports are themselves invalid (they have their own errors, and
  // a refused import is missing from the map).
  let extending = 0;
  for (const [name, collection] of collections) {
    const ext = collection.extends;
    if (!ext) continue;
    const at = `storage.collections.${name}.extends`;
    const problem = problemFor(name);
    extending++;
    if (extending > APP_STORAGE_MAX_EXTENDS) {
      problem(
        'extends_limit',
        `${at}: at most ${APP_STORAGE_MAX_EXTENDS} collections may declare extends`
      );
    }
    if (!importsParsed) continue;
    const covering = imports.get(ext.from);
    if (!covering || !covering.collections.has(ext.collection)) {
      problem(
        'extends_import_missing',
        `${at} names ${quoteName(ext.from)} collection ${quoteName(
          ext.collection
        )}, which no entry of storage.imports covers — import it with access "read"`
      );
    } else if (covering.access !== 'read') {
      problem(
        'extends_import_readwrite',
        `${at} names ${quoteName(ext.from)}, which storage.imports declares with access ${quoteName(
          covering.access
        )} — an extension never writes its base, so import it with access "read"`
      );
    }
  }
  // CROSS-COLLECTION: one hook file may serve several collections, but it has one content, so it
  // has one sha256. Two different pins of one file mean one of them can never verify. Read hooks
  // pin files the same way (and into the same content-addressed store), so they count too.
  const pinned = new Map<string, { sha256: string; at: string }>();
  for (const [name, collection] of collections) {
    for (const key of ['hook', 'readHook'] as const) {
      const declared = collection[key];
      if (!declared) continue;
      const at = `storage.collections.${name}.${key}`;
      const seen = pinned.get(declared.file);
      if (!seen) pinned.set(declared.file, { sha256: declared.sha256, at });
      else if (seen.sha256 !== declared.sha256) {
        errors.push(
          `${at} pins ${quoteName(declared.file)} with a different sha256 than ${
            seen.at
          } — one file has one sha256`
        );
      }
    }
  }
  // Counted over the collections that parsed: one over its own cap is already refused.
  const patterns = schemaPatternSites(collections).length;
  if (patterns > APP_STORAGE_MANIFEST_MAX_PATTERNS) {
    errors.push(
      `storage.collections declare ${patterns} patterns across their schemas — a manifest may declare at most ${APP_STORAGE_MANIFEST_MAX_PATTERNS} in all`
    );
  }
  return done();
}

/**
 * THE `storage` parser. The submit-time manifest validator reads its `errors`; a consumer
 * that needs the declaration (the storage routes, the review table) reads `collections`.
 *
 * - **Total.** Never throws. A manifest with no `storage` key is valid and declares nothing.
 * - **All or nothing.** If there is ANY error, `collections` and `imports` are empty.
 * - **Bounded errors.** At most {@link APP_STORAGE_MAX_ERRORS} messages plus one summary.
 * - **Phase-gated.** Features switched off in `features` (default
 *   {@link APP_STORAGE_ENABLED_FEATURES}) are refused even though the schema admits them.
 *   The parameter exists so a test can show a refusal is the gate's and not a shape error;
 *   production callers never pass it.
 */
export function parseManifestStorage(
  manifest: unknown,
  features: Readonly<Record<AppStorageFeature, boolean>> = APP_STORAGE_ENABLED_FEATURES
): ParsedManifestStorage {
  return boundedManifestParse<ParsedManifestStorage>({
    noun: 'storage',
    maxErrors: APP_STORAGE_MAX_ERRORS,
    parse: () => parse(manifest, features),
    // A throw can only come from reading a present `storage` value, so it was declared.
    invalid: (errors, parsed) => ({
      declared: parsed?.declared ?? true,
      collections: new Map(),
      imports: new Map(),
      errors,
      extendsProblems: parsed?.extendsProblems ?? [],
    }),
  });
}

/** Does this declared collection let viewers write documents other viewers read? */
export function collectionNeedsPublishScope(collection: DeclaredStorageCollection): boolean {
  // An allowlist of the policies under which a VIEWER authors documents, not "anything but
  // owner": a new policy must be classified here deliberately, and `none` (counters and
  // marks only) must never require the consent-gated publish scope. `anyone` stays listed
  // although the feature switch refuses it today, so enabling it needs no change here.
  return (
    collection.visibility === 'shared' &&
    collection.write !== undefined &&
    (VIEWER_AUTHORED_WRITE_POLICIES as readonly string[]).includes(collection.write)
  );
}

/** The write policies under which a viewer authors documents other viewers read. */
const VIEWER_AUTHORED_WRITE_POLICIES = [
  'own',
  'anyone',
] as const satisfies readonly AppStorageWritePolicy[];

/**
 * The viewer-authored policies an author can declare TODAY, for error text: `anyone` only
 * while its feature is switched on, so a message never suggests a value submit refuses.
 */
function availableViewerAuthoredPolicies(): string[] {
  return VIEWER_AUTHORED_WRITE_POLICIES.filter(
    (policy) => policy !== 'anyone' || APP_STORAGE_ENABLED_FEATURES.anyoneWrites
  ).map((policy) => `"${policy}"`);
}

/**
 * The CROSS-FIELD rules between `storage` and `scopes`. Returns no errors when `storage`
 * itself has errors: the author fixes the declaration first, and an invalid declaration
 * declares nothing, so a scope rule evaluated against it would report a second, misleading
 * problem.
 *
 * - Declaring any collection requires {@link APP_STORAGE_BASE_SCOPE}.
 * - Declaring a shared collection whose `write` is `own` or `anyone` requires
 *   {@link APP_STORAGE_PUBLISH_SCOPE}. `owner` and `none` do not: no viewer authors a
 *   document in them.
 * - Declaring any import requires {@link APP_STORAGE_IMPORT_SCOPE} (and the base scope:
 *   the storage route requires it on every call).
 * - REFUSED, not warned: requesting any of these scopes with nothing in `storage` for it to
 *   reach. The validator has no warning channel, and a permission that can reach nothing
 *   is over-asking at review and, for the consent-gated scopes, a prompt about nothing.
 */
export function appStorageScopeErrors(scopes: unknown, parsed: ParsedManifestStorage): string[] {
  if (parsed.errors.length > 0) return [];
  const declared = new Set(
    Array.isArray(scopes) ? scopes.filter((s): s is string => typeof s === 'string') : []
  );
  const errors: string[] = [];
  const names = [...parsed.collections.keys()];
  const sources = [...parsed.imports.keys()];
  const publishing = [...parsed.collections.entries()]
    .filter(([, c]) => collectionNeedsPublishScope(c))
    .map(([name]) => name);

  if (names.length === 0 && sources.length > 0 && !declared.has(APP_STORAGE_BASE_SCOPE)) {
    errors.push(
      `storage imports from ${sources.join(
        ', '
      )} but scopes does not include ${APP_STORAGE_BASE_SCOPE} — add it, or remove storage`
    );
  }
  if (sources.length > 0 && !declared.has(APP_STORAGE_IMPORT_SCOPE)) {
    errors.push(
      `storage imports from ${sources.join(
        ', '
      )}, which requires the ${APP_STORAGE_IMPORT_SCOPE} scope — add it to scopes with a scopeJustifications entry`
    );
  }
  if (sources.length === 0 && declared.has(APP_STORAGE_IMPORT_SCOPE)) {
    errors.push(
      `scopes includes ${APP_STORAGE_IMPORT_SCOPE} but storage declares no imports — declare them under storage.imports, or remove the scope`
    );
  }
  if (names.length > 0 && !declared.has(APP_STORAGE_BASE_SCOPE)) {
    errors.push(
      `storage declares ${names.join(
        ', '
      )} but scopes does not include ${APP_STORAGE_BASE_SCOPE} — add it, or remove storage`
    );
  }
  if (publishing.length > 0 && !declared.has(APP_STORAGE_PUBLISH_SCOPE)) {
    errors.push(
      `storage collection ${publishing.join(
        ', '
      )} lets viewers write documents other users read, which requires the ${APP_STORAGE_PUBLISH_SCOPE} scope — add it to scopes with a scopeJustifications entry`
    );
  }
  if (names.length === 0 && sources.length === 0 && declared.has(APP_STORAGE_BASE_SCOPE)) {
    errors.push(
      `scopes includes ${APP_STORAGE_BASE_SCOPE} but storage declares no collections — declare them under storage.collections, or remove the scope`
    );
  }
  if (publishing.length === 0 && declared.has(APP_STORAGE_PUBLISH_SCOPE)) {
    errors.push(
      `scopes includes ${APP_STORAGE_PUBLISH_SCOPE} but no storage collection is shared with write ${availableViewerAuthoredPolicies().join(
        ' or '
      )} — remove the scope, or declare the collection it is for`
    );
  }
  return errors;
}
