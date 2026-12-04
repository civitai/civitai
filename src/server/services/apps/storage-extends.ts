/**
 * App Storage EXTENSIONS (`storage.collections.<c>.extends`) — the checks that need stored
 * manifests, run at SUBMIT and again at APPROVE beside the schema-migration and hook checks.
 *
 * The parser (`parseManifestStorage`) owns the rules a manifest can answer alone: the feature
 * switch (`extends_not_available`), private docs only (`extends_requires_private`), the covering
 * `read` import (`extends_import_missing`, `extends_import_readwrite`) and the limit
 * (`extends_limit`). This module owns the rest, as pure functions over manifests the caller loads:
 *
 *   - `extends_not_in_cohort`      — an `extends` new or changed against the approved version needs
 *                                    the submitter in the `app-blocks-storage-extensions` cohort.
 *   - `extends_base_not_found`     — the source app has no approved version, its approved manifest
 *                                    does not parse, or does not declare the collection.
 *   - `extends_not_exportable`     — the source declares it `exportable: false`.
 *   - `extends_property_collision` — both collection schemas declare a top-level property.
 *   - `extends_chain`              — the source collection itself declares `extends`.
 *   - `extends_immutable`          — an approved version declared the collection with another
 *                                    `extends`, or none, or the submission drops it.
 *
 * Why not in the parser: the runtime re-parses every APPROVED manifest, so a rule that read the
 * SOURCE app's manifest there would stop the extending app's storage the moment its source
 * changed. These run only when a version is submitted or approved.
 *
 * Refusals are a {@link StorageExtendsRefusal} carrying `[{ collection, reason }]`; both submit
 * routes return it as `storageExtendsErrors` beside the message ({@link storageExtendsErrorsOf}).
 */

// Only pure imports at the top: the submit routes load this module for its refusal guard alone.
import {
  APP_STORAGE_ALL_FEATURES_ON,
  APP_STORAGE_ENABLED_FEATURES,
  isCollectionExportable,
  parseManifestStorage,
  type AppStorageExtendsReason,
  type DeclaredStorageCollection,
  type StorageExtendsProblem,
} from '~/shared/constants/block-storage.constants';
import type { SessionUser } from '~/types/session';

const MAX_LISTED = 20;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The submit / approve refusal. `problems` is what the submit routes return. */
export class StorageExtendsRefusal extends Error {
  readonly problems: StorageExtendsProblem[];
  constructor(problems: StorageExtendsProblem[], messages: readonly string[]) {
    const listed = messages.slice(0, MAX_LISTED);
    if (messages.length > MAX_LISTED) listed.push(`…and ${messages.length - MAX_LISTED} more`);
    super(`storage extends: ${listed.join('; ')}`);
    this.name = 'StorageExtendsRefusal';
    this.problems = problems;
  }
}

export function isStorageExtendsRefusal(err: unknown): err is StorageExtendsRefusal {
  return err instanceof StorageExtendsRefusal;
}

/**
 * The `storageExtendsErrors` a submit route returns for `err`, or null for none: this module's
 * refusal, or the manifest validator's when the parser refused an `extends`.
 */
export function storageExtendsErrorsOf(err: unknown): StorageExtendsProblem[] | null {
  if (isStorageExtendsRefusal(err)) return err.problems;
  const carried = (err as { storageExtendsErrors?: unknown } | null)?.storageExtendsErrors;
  return Array.isArray(carried) && carried.length > 0 ? (carried as StorageExtendsProblem[]) : null;
}

/**
 * How a RAW collection declaration names its extension, comparable as text: `from/collection`,
 * the JSON of a malformed one, or null when it declares none. Raw, not parsed: an approved
 * manifest that no longer parses still names what its documents extend.
 */
function rawExtendsKey(decl: unknown): string | null {
  if (!isObj(decl) || !Object.hasOwn(decl, 'extends')) return null;
  const ext = decl.extends;
  if (isObj(ext) && typeof ext.from === 'string' && typeof ext.collection === 'string') {
    return `${ext.from}/${ext.collection}`;
  }
  return JSON.stringify(ext) ?? 'null';
}

function rawCollections(manifest: unknown): Record<string, unknown> {
  const raw = (manifest as { storage?: { collections?: unknown } } | null)?.storage?.collections;
  return isObj(raw) ? raw : {};
}

/** The collections whose RAW declaration in `manifest` has an `extends` key, valid or not. */
export function declaredStorageExtendsCollections(manifest: unknown): string[] {
  return Object.entries(rawCollections(manifest))
    .filter(([, decl]) => rawExtendsKey(decl) !== null)
    .map(([name]) => name);
}

const label = (k: string | null) => (k === null ? 'no extends' : `extends ${k}`);

/**
 * 🔴 `extends` IS IMMUTABLE ONCE APPROVED (as `keyedBy` is): adding, removing or changing it on a
 * collection that ANY approved manifest declared changes what every stored key means. A
 * collection no approved manifest declared is new and may declare one.
 */
export function extendsImmutableProblems(
  manifest: unknown,
  approved: readonly unknown[]
): { problems: StorageExtendsProblem[]; messages: string[] } {
  const declared = new Map<string, Set<string | null>>();
  for (const m of approved) {
    for (const [name, decl] of Object.entries(rawCollections(m))) {
      let seen = declared.get(name);
      if (!seen) declared.set(name, (seen = new Set()));
      seen.add(rawExtendsKey(decl));
    }
  }
  const problems: StorageExtendsProblem[] = [];
  const messages: string[] = [];
  for (const [name, decl] of Object.entries(rawCollections(manifest))) {
    const want = rawExtendsKey(decl);
    const was = [...(declared.get(name) ?? [])].find((k) => k !== want);
    if (was === undefined) continue;
    problems.push({ collection: name, reason: 'extends_immutable' });
    messages.push(
      `storage.collections.${name}: an approved version declared it with ${label(
        was
      )}, and extends cannot be added, removed or changed on a collection once approved (it changes what every stored key means) — declare a new collection instead`
    );
  }
  return { problems, messages };
}

/** The top-level property names a collection schema declares. */
function topLevelProperties(schema: unknown): string[] {
  const props = isObj(schema) ? schema.properties : undefined;
  return isObj(props) ? Object.keys(props) : [];
}

/**
 * The checks against each source app's CURRENT APPROVED manifest, for the extensions a version
 * introduces (the caller passes only those). `sources` maps a source blockId
 * to that manifest, or to null when the app has no approved version. `collections` is the
 * submission's parse (every phased feature on, as the parser has already refused what is off).
 */
export function extendsSourceProblems(
  collections: ReadonlyMap<string, DeclaredStorageCollection>,
  sources: ReadonlyMap<string, unknown>
): { problems: StorageExtendsProblem[]; messages: string[] } {
  const problems: StorageExtendsProblem[] = [];
  const messages: string[] = [];
  const refuse = (collection: string, reason: AppStorageExtendsReason, message: string) => {
    problems.push({ collection, reason });
    messages.push(`storage.collections.${collection}.extends ${message}`);
  };
  const parsedSources = new Map<string, ReadonlyMap<string, DeclaredStorageCollection> | null>();
  const sourceCollections = (from: string) => {
    if (!parsedSources.has(from)) {
      const manifest = sources.get(from) ?? null;
      const parsed =
        manifest === null ? null : parseManifestStorage(manifest, APP_STORAGE_ALL_FEATURES_ON);
      parsedSources.set(from, parsed && parsed.errors.length === 0 ? parsed.collections : null);
    }
    return parsedSources.get(from) ?? null;
  };

  for (const [name, collection] of collections) {
    const ext = collection.extends;
    if (!ext) continue;
    const where = `${JSON.stringify(ext.from)} collection ${JSON.stringify(ext.collection)}`;
    const base = sourceCollections(ext.from)?.get(ext.collection);
    if (!base) {
      refuse(
        name,
        'extends_base_not_found',
        `names ${where}, which no approved version of that app declares — an extension needs its base approved first`
      );
      continue;
    }
    if (!isCollectionExportable(base)) {
      refuse(
        name,
        'extends_not_exportable',
        `names ${where}, which that app declares exportable: false — no other app may reach it`
      );
    }
    if (base.extends) {
      refuse(
        name,
        'extends_chain',
        `names ${where}, which itself extends another collection — extend the collection it extends instead`
      );
    }
    const baseProps = new Set(topLevelProperties(base.schema));
    const shared = topLevelProperties(collection.schema).filter((p) => baseProps.has(p));
    if (shared.length > 0) {
      refuse(
        name,
        'extends_property_collision',
        `declares ${shared
          .map((p) => JSON.stringify(p))
          .join(
            ', '
          )} in its schema, which ${where} also declares — an extension adds only properties its base does not have`
      );
    }
  }
  return { problems, messages };
}

/**
 * The `extends` declarations of `manifest` that are new or changed against `prev` (the approved
 * manifest; null for none): the ones the author cohort gates and the source checks judge. In
 * practice only NEW ones get that far: a changed one is refused `extends_immutable` first. The
 * comparison stays so neither can be skipped if that order ever changes.
 */
function introducedExtends(manifest: unknown, prev: unknown): string[] {
  const before = rawCollections(prev);
  return Object.entries(rawCollections(manifest))
    .filter(([name, decl]) => {
      const want = rawExtendsKey(decl);
      if (want === null) return false;
      return !Object.hasOwn(before, name) || rawExtendsKey(before[name]) !== want;
    })
    .map(([name]) => name);
}

/** Each source app's current approved manifest, or null when it has none. */
async function loadApprovedSourceManifests(froms: string[]): Promise<Map<string, unknown>> {
  const out = new Map<string, unknown>(froms.map((f) => [f, null]));
  if (froms.length === 0) return out;
  const { dbRead } = await import('~/server/db/client');
  const rows = await dbRead.appBlock.findMany({
    where: { blockId: { in: froms }, status: 'approved' },
    select: { blockId: true, manifest: true },
  });
  for (const row of rows) out.set(row.blockId, row.manifest);
  return out;
}

const NOT_AVAILABLE = (c: string) =>
  `storage.collections.${c}.extends is not available yet — extensions of another app's collection arrive in a later phase of App Storage; remove extends for now`;
const NOT_IN_COHORT = (c: string) =>
  `storage.collections.${c}.extends is new or changed since the approved version, and adding or changing an extension is not enabled for this account yet — extensions are in a limited rollout; remove extends`;

/**
 * THE check, at submit and at approve. Throws {@link StorageExtendsRefusal} on any problem.
 *
 *   1. Immutability against every approved manifest (`[prev, ...approved]`) — always, so a version
 *      that DROPS an approved `extends` is refused too.
 *   2. With no `extends` declared, done. With the `extensions` feature off, every one is refused
 *      not available (the parser refuses the same; this keeps the gate closed on its own).
 *   3. A manifest whose `storage` does not parse is left to the manifest validator.
 *   4. A new or changed `extends` needs `actorUserId` in the cohort (fails closed).
 *   5. The checks against each source app's current approved manifest, for a new or changed
 *      `extends` only (an approved one kept as is is not re-judged against its source).
 */
export async function assertStorageExtends(args: {
  manifest: unknown;
  /** The submitter. `null` / `undefined` fails a new or changed `extends`. */
  actorUserId: number | null | undefined;
  /** The approved manifest the store enforces now (null for a first version). */
  prev: unknown;
  /** Every earlier approved manifest. */
  approved: readonly unknown[];
  /** Overridable for tests; defaults to the database read. */
  loadSources?: (froms: string[]) => Promise<ReadonlyMap<string, unknown>>;
  /** Overridable for tests; defaults to the `app-blocks-storage-extensions` cohort. */
  inCohort?: (userId: number | null | undefined) => Promise<boolean>;
  /** The `extensions` storage feature; defaults to the compile-time switch. */
  extensionsEnabled?: boolean;
}): Promise<void> {
  const immutable = extendsImmutableProblems(args.manifest, [args.prev, ...args.approved]);
  if (immutable.problems.length > 0) {
    throw new StorageExtendsRefusal(immutable.problems, immutable.messages);
  }
  const declared = declaredStorageExtendsCollections(args.manifest);
  if (declared.length === 0) return;

  if (!(args.extensionsEnabled ?? APP_STORAGE_ENABLED_FEATURES.extensions)) {
    throw new StorageExtendsRefusal(
      declared.map((collection) => ({ collection, reason: 'extends_not_available' })),
      declared.map(NOT_AVAILABLE)
    );
  }

  const parsed = parseManifestStorage(args.manifest, APP_STORAGE_ALL_FEATURES_ON);
  if (parsed.errors.length > 0) return;

  const introduced = introducedExtends(args.manifest, args.prev);
  if (introduced.length > 0) {
    const inCohort = args.inCohort ?? isInStorageExtensionsCohort;
    if (!(await inCohort(args.actorUserId))) {
      throw new StorageExtendsRefusal(
        introduced.map((collection) => ({ collection, reason: 'extends_not_in_cohort' })),
        introduced.map(NOT_IN_COHORT)
      );
    }
  }

  // The source checks judge an extension when it is INTRODUCED, never again: a source that later
  // stops being approved, makes the collection unexportable or adds a property the extension also
  // declares is resolved when the two are read together (the merged read refuses or the base
  // wins), not by blocking the extending app. Re-checking a kept extension would lock that app out
  // of every later version, since dropping the extends is refused as immutable.
  const checked = new Map(
    [...parsed.collections].filter(([name, c]) => c.extends && introduced.includes(name))
  );
  if (checked.size === 0) return;
  const froms = [
    ...new Set([...checked.values()].map((c) => (c.extends as { from: string }).from)),
  ];
  const sources = await (args.loadSources ?? loadApprovedSourceManifests)(froms);
  const found = extendsSourceProblems(checked, sources);
  if (found.problems.length > 0) throw new StorageExtendsRefusal(found.problems, found.messages);
}

/**
 * Whether this actor may add or change an `extends`: they are in the
 * `app-blocks-storage-extensions` cohort (per-user eval, the same entityId and context as the
 * hooks cohort, `isInStorageHookCohort`). Every failure — no actor, the actor not resolving, Flipt
 * down or throwing, the flag absent — answers false. The `extensions` switch is checked first.
 */
export async function isInStorageExtensionsCohort(
  userId: number | null | undefined,
  /** The session lookup; defaults to the session client. Overridable for tests. */
  getSessionUserById?: (id: number) => Promise<unknown>
): Promise<boolean> {
  if (typeof userId !== 'number') return false;
  const [{ FLIPT_FEATURE_FLAGS, isFlipt }, { buildFliptContext }] = await Promise.all([
    import('~/server/flipt/client'),
    import('~/server/services/feature-flags.service'),
  ]);
  const lookup =
    getSessionUserById ??
    (async (id: number) =>
      (await import('~/server/auth/session-client')).sessionClient.getSessionUserById(id));
  let user: SessionUser | null;
  try {
    user = (await lookup(userId)) as SessionUser | null;
  } catch {
    return false;
  }
  if (!user) return false;
  try {
    return (
      (await isFlipt(
        FLIPT_FEATURE_FLAGS.APP_BLOCKS_STORAGE_EXTENSIONS,
        String(user.id),
        buildFliptContext(user)
      )) === true
    );
  } catch {
    return false;
  }
}
