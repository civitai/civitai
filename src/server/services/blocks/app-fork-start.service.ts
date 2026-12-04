/**
 * App Blocks — FORKABLE APPS, PR 3: starting a fork.
 *
 * `startAppFork` turns "Fork" on a parent's store page into the three things the App Assistant
 * page needs to create the user's copy:
 *
 *   1. a new block slug for the fork (`<parent>-fork-<4 hex>`, unique, a valid blockId);
 *   2. a SEED — the parent's LATEST APPROVED source, zipped with its files at the root, secrets,
 *      dependencies and build output left out, its manifest's `blockId` rewritten to the fork's
 *      slug, `storage.imports` pre-filled to reach the viewer's data in the parent
 *      (`prefillParentStorageImports`), and the parent's `repository` and server-owned
 *      `iframe.src` removed; uploaded to the dedicated seed store and presigned;
 *   3. a server-side FORK SESSION recording who forked what, at which commit.
 *
 * 🔴 THE FORK SESSION IS THE ONLY SOURCE OF A FORK'S PROVENANCE. When the fork's first version is
 * submitted, `submitVersion` calls {@link applyForkSessionToFirstPublishRequest}, which looks the
 * session up by the submitted slug AND the submitter, and only then calls
 * `setPublishRequestForkProvenance`. Nothing a client sends — no request field, no manifest key —
 * can name a parent. The forgery test in `app-fork-start.service.test.ts` pins it.
 *
 * 🔴 ONLY REVIEWED CODE. The seed is built from the parent's latest APPROVED publish request's
 * `forgejoCommitSha`: the commit the platform itself wrote on approve. Never a branch HEAD, which
 * an unreviewed push can move.
 *
 * 🔴 NOTHING ELSE IS INHERITED. This module writes no database row of its own: no approvals, no
 * scopes, no goods catalog, no entitlements, no fee accruals. Paid goods stay in the fork's CODE
 * and can sell only after the fork's own publish review approves them. Pinned by the
 * "no database writes" test. The one row a start leads to is the fork's SOURCE REPO record,
 * written by `app-source-repo.service.ts` (`createForkSourceRepo`): the fork's own git repo,
 * seeded with the same files as the sandbox seed, which builds nothing and grants nothing.
 *
 * The session lives in sysRedis (`REDIS_SYS_KEYS.BLOCKS.FORK_SESSION`) for 30 days — longer than
 * the sandbox service keeps an unused app (14 days) — so a fork published within its life gets
 * its "Forked from" credit. No migration: the provenance columns it feeds are #6637's, and every
 * write to them already tolerates their absence.
 */

import { createHash, randomBytes } from 'crypto';
import type { IncomingMessage } from 'http';
import JSZip from 'jszip';
import type { NextApiRequest } from 'next';
import { TRPCError } from '@trpc/server';

import {
  redis,
  REDIS_KEYS,
  REDIS_SYS_KEYS,
  sysRedis,
  withSysReadDeadline,
} from '~/server/redis/client';
import { throwAppRateLimited } from '~/server/utils/app-rate-limit';
import { resolveUserAppLimit } from '~/server/services/blocks/user-app-caps.service';
import { getUsageLimitDef } from '~/shared/constants/usage-limits';
import type { AppUsageLimitId } from '~/shared/constants/app-usage-limits';
import { boundedClusterCall, takeClusterWindowCount } from '~/server/utils/cluster-window-count';
import { forkSeedExclusionReason } from '~/server/services/blocks/fork-seed-exclusions';
import { MANIFEST_PATH } from '~/server/services/blocks/app-source-repo.plan';
import { latestApprovedCommitSha } from '~/server/services/blocks/latest-approved-build';
import { logToAxiom } from '~/server/logging/client';
import type { StoreVisibilityScope } from '~/shared/utils/store-visibility-scope';
import {
  FORKABLE_OFFSITE_MESSAGE,
  FORK_COMMIT_SHA_RE,
  readListingForkable,
  setPublishRequestForkProvenance,
} from '~/server/services/blocks/app-fork.service';
import { isMissingColumnError } from '~/server/services/blocks/app-listing-source-repo.service';
import {
  FORK_BUSY_MESSAGE,
  FORK_NOT_ALLOWED_MESSAGE,
  FORK_NO_APPROVED_VERSION_MESSAGE,
  FORK_PARENT_UNAVAILABLE_MESSAGE,
  forkRateLimitedMessage,
  FORK_SETTING_DISABLED_MESSAGE,
  FORK_SOURCE_UNREADABLE_MESSAGE,
  FORK_START_LIMIT_IDS,
  FORK_TOO_LARGE_MESSAGE,
  FORK_UNAVAILABLE_HERE_MESSAGE,
} from '~/shared/constants/app-fork.constants';
import type { SessionUser } from '~/types/session';
import {
  APP_STORAGE_BASE_SCOPE,
  APP_STORAGE_COLLECTION_NAME_RE,
  APP_STORAGE_IMPORT_FROM_RE,
  APP_STORAGE_IMPORT_SCOPE,
  APP_STORAGE_MAX_IMPORT_COLLECTIONS,
  APP_STORAGE_MAX_IMPORTS,
  APP_STORAGE_PUBLISH_SCOPE,
  isCollectionExportable,
  type DeclaredStorageCollection,
} from '~/shared/constants/block-storage.constants';

// ---------------------------------------------------------------------------
// Limits
// ---------------------------------------------------------------------------

/** How long a fork session (and so a fork's claim to its parent) is kept. */
export const FORK_SESSION_TTL_SECONDS = 30 * 24 * 60 * 60;

/** The longest a fork start waits for the fork's source repo to be created. */
export const FORK_SOURCE_REPO_WAIT_MS = 5_000;
let forkSourceRepoWaitMs = FORK_SOURCE_REPO_WAIT_MS;
/** Tests only: a shorter wait, so the bound is exercised with real timers. */
export function __setForkSourceRepoWaitMsForTests(ms: number = FORK_SOURCE_REPO_WAIT_MS) {
  forkSourceRepoWaitMs = ms;
}

/** The sandbox service's own seed caps (`SEED_MAX_BYTES`, `SEED_MAX_ENTRIES`). */
export const FORK_SEED_MAX_BYTES = 25 * 1024 * 1024;
export const FORK_SEED_MAX_FILES = 5000;

/** The sandbox service's rule for a seeded app (3–40 chars), which is also a blockId. */
export const FORK_SLUG_RE = /^[a-z][a-z0-9-]{1,38}[a-z0-9]$/;
const FORK_SUFFIX_LENGTH = '-fork-'.length + 4;
const SLUG_MAX = 40;
const SLUG_ATTEMPTS = 6;

// ---------------------------------------------------------------------------
// The seed's contents
// ---------------------------------------------------------------------------

// The exclusion list lives in its own module (no I/O) so the source-repo writer applies the same
// one; re-exported here for this module's existing callers and tests.
export { forkSeedExclusionReason };

export type ForkSeedZip = {
  buffer: Buffer;
  sha256: string;
  /** Paths kept, in archive order. */
  files: string[];
  /** Paths left out. */
  excluded: string[];
  /** The kept files themselves, in archive order: what the fork's source repo is seeded with. */
  entries: Array<{ path: string; content: Buffer }>;
};

/**
 * Build a sandbox seed archive from an app's files: files at the archive ROOT (no wrapper
 * directory — the sandbox service extracts as-is into `/workspace/<slug>`), exclusions
 * ({@link forkSeedExclusionReason}) dropped, and `block.manifest.json` parsed, handed to
 * `rewriteManifest` to edit in place, and written back. Deterministic (sorted, zero timestamps).
 * The one seed builder: a fork ({@link buildForkSeedZip}) and "Work on this app" differ only in
 * their manifest rewrite.
 *
 * Throws {@link TRPCError} PRECONDITION_FAILED (`unreadableMessage`) when there is no manifest to
 * rewrite.
 */
export async function buildSeedZip(
  entries: Array<{ path: string; content: Buffer }>,
  rewriteManifest: (manifest: Record<string, unknown>) => void,
  unreadableMessage: string = FORK_SOURCE_UNREADABLE_MESSAGE
): Promise<ForkSeedZip> {
  const kept: Array<{ path: string; content: Buffer }> = [];
  const excluded: string[] = [];
  for (const entry of entries) {
    const path = entry.path.replace(/^\/+/, '');
    if (!path || path.endsWith('/')) continue;
    if (forkSeedExclusionReason(path)) excluded.push(path);
    else kept.push({ path, content: entry.content });
  }
  const manifestIndex = kept.findIndex((f) => f.path === MANIFEST_PATH);
  if (manifestIndex < 0) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: unreadableMessage });
  }
  let manifest: Record<string, unknown>;
  try {
    const parsed = JSON.parse(kept[manifestIndex].content.toString('utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('shape');
    manifest = parsed as Record<string, unknown>;
  } catch {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: unreadableMessage });
  }
  rewriteManifest(manifest);
  kept[manifestIndex] = {
    path: MANIFEST_PATH,
    content: Buffer.from(JSON.stringify(manifest, null, 2) + '\n', 'utf8'),
  };
  kept.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  // Not `deterministicBundleZip` (bundle-zip.ts): its `localeCompare` order and folder entries give
  // other bytes, so another seed sha256, for nested or mixed-case paths.
  const zip = new JSZip();
  for (const f of kept) zip.file(f.path, f.content, { date: new Date(0), createFolders: false });
  const buffer = Buffer.from(
    await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' })
  );
  return {
    buffer,
    sha256: createHash('sha256').update(buffer).digest('hex'),
    files: kept.map((f) => f.path),
    excluded,
    entries: kept,
  };
}

/**
 * Remove the platform-owned `iframe.src` from a manifest, in place. The server stamps it on
 * submit, and `civitai app validate` refuses an authored one. Only `src` goes; the rest of
 * `iframe` (heights, resizable, sandbox) is the author's to keep.
 */
export function deleteIframeSrc(manifest: Record<string, unknown>): void {
  const iframe = manifest.iframe;
  if (iframe && typeof iframe === 'object' && !Array.isArray(iframe)) {
    delete (iframe as Record<string, unknown>).src;
  }
}

/**
 * Build a FORK's seed archive from the parent's files ({@link buildSeedZip}), with
 * `block.manifest.json`'s `blockId` set to the fork's slug so the copy publishes as a NEW app
 * rather than as an update of the parent; `storage.imports` pre-filled to reach the parent's
 * data; the deprecated tally primitives stripped; and the parent's `repository`, `bugs` and
 * `iframe.src` removed.
 */
export async function buildForkSeedZip(
  entries: Array<{ path: string; content: Buffer }>,
  forkSlug: string
): Promise<ForkSeedZip> {
  return buildSeedZip(entries, (manifest) => {
    prefillParentStorageImports(manifest);
    // After the prefill: the import still reaches every exportable PARENT collection, tallies included.
    stripDeprecatedStoragePrimitives(manifest);
    manifest.blockId = forkSlug;
    // The parent's source-repository link is the PARENT's, not the fork's: left in, the fork's store
    // page would show the parent author's repository as its "Source".
    delete manifest.repository;
    // Same for the issue-tracker / support link: the parent author's tracker is not the fork's.
    delete manifest.bugs;
    // `iframe.src` is the parent's own stamped URL; the server re-stamps the fork's on submit.
    deleteIframeSrc(manifest);
  });
}

export function defaultForkImportJustification(parentName: string): string {
  return `This app is a fork of ${parentName}. It reads and updates the data you already keep in ${parentName}, so your entries carry over instead of starting empty.`;
}

/**
 * Pre-fill a fork's manifest so it can reach the viewer's data in its PARENT, in place (the
 * manifest still carries the parent's `blockId` when this runs):
 *   - `storage.imports` gains `{ from: <parent blockId>, collections: <every exportable parent
 *     collection>, access: "readwrite" }` (an existing import from the parent is replaced, and
 *     nothing is added when the manifest already holds the most imports allowed);
 *   - `scopes` gains `apps:storage` and `apps:storage:import`;
 *   - `scopeJustifications` gains a default entry for `apps:storage:import`, unless one is set.
 * The fork author can edit or remove all of it before publishing; the fork's own review then
 * decides it. A parent with no exportable collection gets nothing. Only the manifest's SHAPE is
 * read here; the parent's declaration was validated when it was approved.
 */
export function prefillParentStorageImports(manifest: Record<string, unknown>): void {
  const parentBlockId = manifest.blockId;
  if (typeof parentBlockId !== 'string' || !APP_STORAGE_IMPORT_FROM_RE.test(parentBlockId)) return;
  const storage = manifest.storage;
  if (!storage || typeof storage !== 'object' || Array.isArray(storage)) return;
  const store = storage as Record<string, unknown>;
  const collections = store.collections;
  if (!collections || typeof collections !== 'object' || Array.isArray(collections)) return;
  const exportable = Object.entries(collections as Record<string, unknown>)
    .filter(
      ([name, decl]) =>
        APP_STORAGE_COLLECTION_NAME_RE.test(name) &&
        // Only the shape is read here (see above); the opt-out rule is the parser's own.
        !(
          decl &&
          typeof decl === 'object' &&
          !isCollectionExportable(decl as DeclaredStorageCollection)
        )
    )
    .map(([name]) => name)
    .slice(0, APP_STORAGE_MAX_IMPORT_COLLECTIONS);
  if (exportable.length === 0) return;

  const existing = Array.isArray(store.imports)
    ? (store.imports as unknown[]).filter(
        (i) => !(i && typeof i === 'object' && (i as { from?: unknown }).from === parentBlockId)
      )
    : [];
  if (existing.length >= APP_STORAGE_MAX_IMPORTS) return;
  store.imports = [
    ...existing,
    { from: parentBlockId, collections: exportable, access: 'readwrite' },
  ];

  const scopes = Array.isArray(manifest.scopes) ? [...(manifest.scopes as unknown[])] : [];
  for (const scope of [APP_STORAGE_BASE_SCOPE, APP_STORAGE_IMPORT_SCOPE]) {
    if (!scopes.includes(scope)) scopes.push(scope);
  }
  manifest.scopes = scopes;
  const justifications =
    manifest.scopeJustifications &&
    typeof manifest.scopeJustifications === 'object' &&
    !Array.isArray(manifest.scopeJustifications)
      ? { ...(manifest.scopeJustifications as Record<string, unknown>) }
      : {};
  const current = justifications[APP_STORAGE_IMPORT_SCOPE];
  if (!(typeof current === 'string' && current.trim().length > 0)) {
    const parentName =
      typeof manifest.name === 'string' && manifest.name ? manifest.name : parentBlockId;
    justifications[APP_STORAGE_IMPORT_SCOPE] = defaultForkImportJustification(parentName);
  }
  manifest.scopeJustifications = justifications;
}

/**
 * Remove the deprecated tally primitives from a fork's OWN collections, in place
 * (docs/app-storage-generic-core.md, rollout step 3). A fork's first submit has no previous approved
 * version, so submit refuses any `marks`, `counters` or `write: "none"` it declares
 * (`deprecatedPrimitiveErrors`); a seed copied as-is from a parent that still declares them could
 * never be submitted unedited. So: `marks` and `counters` go from every collection, and a collection
 * with `write: "none"` goes whole (it held nothing but counters and marks). Everything else (schemas,
 * indexes, the imports prefill) is kept. A `collections` left empty is removed, and a `storage` left
 * with neither collections nor imports too, since the schema requires at least one of them.
 * When `storage` goes, so do the storage scopes and their `scopeJustifications` entries:
 * `appStorageScopeErrors` refuses each of them with nothing in `storage` for it to reach, and the
 * manifest validator refuses a justification for a scope that is not requested.
 */
export function stripDeprecatedStoragePrimitives(manifest: Record<string, unknown>): void {
  const storage = manifest.storage;
  if (!storage || typeof storage !== 'object' || Array.isArray(storage)) return;
  const store = storage as Record<string, unknown>;
  const collections = store.collections;
  if (!collections || typeof collections !== 'object' || Array.isArray(collections)) return;
  const kept: Record<string, unknown> = {};
  for (const [name, decl] of Object.entries(collections as Record<string, unknown>)) {
    if (!decl || typeof decl !== 'object' || Array.isArray(decl)) {
      kept[name] = decl;
      continue;
    }
    const { marks: _marks, counters: _counters, ...rest } = decl as Record<string, unknown>;
    if (rest.write === 'none') continue;
    kept[name] = rest;
  }
  if (Object.keys(kept).length > 0) store.collections = kept;
  else delete store.collections;
  if (store.collections !== undefined || store.imports !== undefined) return;
  delete manifest.storage;
  const storageScopes = [
    APP_STORAGE_BASE_SCOPE,
    APP_STORAGE_PUBLISH_SCOPE,
    APP_STORAGE_IMPORT_SCOPE,
  ];
  if (Array.isArray(manifest.scopes)) {
    manifest.scopes = (manifest.scopes as unknown[]).filter(
      (s) => !(storageScopes as unknown[]).includes(s)
    );
  }
  const justifications = manifest.scopeJustifications;
  if (justifications && typeof justifications === 'object' && !Array.isArray(justifications)) {
    for (const scope of storageScopes) delete (justifications as Record<string, unknown>)[scope];
  }
}

/** The sandbox service's cap on a seed's uncompressed size (`SEED_MAX_UNCOMPRESSED_BYTES`). */
export const FORK_SEED_MAX_UNCOMPRESSED_BYTES = 100 * 1024 * 1024;

/**
 * Read every file out of the parent's bundle. The bundle is the platform's own reconstruction of
 * an approved commit, so it already passed the publish caps; the running total here only stops a
 * copy the sandbox service would refuse from being built at all.
 */
export async function readSeedSourceFiles(
  buffer: Buffer,
  tooLargeMessage: string = FORK_TOO_LARGE_MESSAGE
): Promise<Array<{ path: string; content: Buffer }>> {
  const zip = await JSZip.loadAsync(buffer);
  const out: Array<{ path: string; content: Buffer }> = [];
  let total = 0;
  for (const [path, entry] of Object.entries(zip.files)) {
    if (entry.dir) continue;
    const content = await entry.async('nodebuffer');
    total += content.length;
    if (total > FORK_SEED_MAX_UNCOMPRESSED_BYTES) {
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: tooLargeMessage });
    }
    out.push({ path, content });
  }
  return out;
}

// ---------------------------------------------------------------------------
// The fork's slug
// ---------------------------------------------------------------------------

/** `<parent>-fork-<hex4>`, the parent part cut so the whole is at most 40 characters. */
export function forkSlugFor(parentSlug: string, hex4: string): string {
  let base = parentSlug
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[^a-z]+/, '')
    .slice(0, SLUG_MAX - FORK_SUFFIX_LENGTH)
    .replace(/-+$/, '');
  if (!base) base = 'app';
  return `${base}-fork-${hex4}`;
}

/** Whether `slug` is valid for both the sandbox service and a block (no `--` runs). */
export function isValidForkSlug(slug: string): boolean {
  return FORK_SLUG_RE.test(slug) && !slug.includes('--');
}

function forkSessionKey(forkSlug: string) {
  return `${REDIS_SYS_KEYS.BLOCKS.FORK_SESSION}:${forkSlug}` as const;
}

/** Whether any app, store listing or publish request already holds `slug`. */
async function slugTakenInDb(slug: string): Promise<boolean> {
  const { dbRead } = await import('~/server/db/client');
  const [block, listing, request] = await Promise.all([
    dbRead.appBlock.findFirst({ where: { blockId: slug }, select: { id: true } }),
    dbRead.appListing.findFirst({ where: { slug }, select: { id: true } }),
    dbRead.appBlockPublishRequest.findFirst({ where: { slug }, select: { id: true } }),
  ]);
  return !!(block || listing || request);
}

// ---------------------------------------------------------------------------
// The fork session
// ---------------------------------------------------------------------------

export type ForkSeed = { url: string; sha256: string; bytes: number };

export type ForkSession = {
  forkSlug: string;
  userId: number;
  parentAppBlockId: string;
  parentCommitSha: string;
  parentListingId: string;
  parentName: string;
  /** `null` while the seed is still being built (the record is the slug's reservation). */
  seed: ForkSeed | null;
  /** When the seed URL stops working. */
  seedExpiresAt: string | null;
  createdAt: string;
};

function parseSession(raw: string | null | undefined): ForkSession | null {
  if (!raw) return null;
  try {
    const s = JSON.parse(raw) as Partial<ForkSession>;
    if (
      typeof s.forkSlug !== 'string' ||
      typeof s.userId !== 'number' ||
      typeof s.parentAppBlockId !== 'string' ||
      typeof s.parentCommitSha !== 'string' ||
      !FORK_COMMIT_SHA_RE.test(s.parentCommitSha) ||
      typeof s.parentListingId !== 'string' ||
      typeof s.parentName !== 'string'
    )
      return null;
    return {
      forkSlug: s.forkSlug,
      userId: s.userId,
      parentAppBlockId: s.parentAppBlockId,
      parentCommitSha: s.parentCommitSha,
      parentListingId: s.parentListingId,
      parentName: s.parentName,
      seed: s.seed ?? null,
      seedExpiresAt: s.seedExpiresAt ?? null,
      createdAt: typeof s.createdAt === 'string' ? s.createdAt : '',
    };
  } catch {
    return null;
  }
}

/** Read the fork session for `forkSlug`, whoever it belongs to. */
export async function readForkSession(forkSlug: string): Promise<ForkSession | null> {
  if (!isValidForkSlug(forkSlug)) return null;
  const raw = await withSysReadDeadline(sysRedis.get(forkSessionKey(forkSlug)));
  return parseSession(raw);
}

// ---------------------------------------------------------------------------
// Rate limit
// ---------------------------------------------------------------------------

/** The rolling windows one kind of start is counted in, and what its refusals say. */
export type StartWindows = {
  /** Two usage-limit registry ids, hourly then daily, each a rolling window. */
  limitIds: readonly [AppUsageLimitId, AppUsageLimitId];
  /** The cache-guard label the counter reads are logged and measured under, one per kind. */
  label: 'consumeForkStart' | 'consumeWorkStart';
  /** The Redis key prefix the per-user, per-window counters live under. */
  keyBase: typeof REDIS_KEYS.BLOCKS.FORK_RATE_LIMIT | typeof REDIS_KEYS.BLOCKS.WORK_RATE_LIMIT;
  /** The refusal past a cap, naming the user's resolved hourly and daily limits. */
  rateLimitedMessage: (hourly: number, daily: number) => string;
  /** The refusal when the counter cannot be read. */
  busyMessage: string;
};

/**
 * Count one start against each of the user's windows. Refuses with TOO_MANY_REQUESTS past any
 * cap, and FAILS CLOSED (SERVICE_UNAVAILABLE) when the counter cannot be read: every start builds
 * and uploads a copy of an app's source. Shared by a fork start and a "Work on this app" start,
 * each with its own ids and counters.
 */
export async function consumeStartWindows(user: SessionUser, windows: StartWindows): Promise<void> {
  // The user's limits, from the registry (a KeyValue override, else the code defaults).
  const limits = await Promise.all(
    windows.limitIds.map(async (id) => {
      const { window } = getUsageLimitDef(id);
      if (window.type !== 'rolling') throw new Error(`${id} is not a rolling window`);
      return { id, windowSeconds: window.seconds, max: await resolveUserAppLimit(id, user) };
    })
  );
  const message = windows.rateLimitedMessage(limits[0].max, limits[1].max);
  const userId = user.id;
  for (const { id, windowSeconds, max } of limits) {
    const key = `${windows.keyBase}:${userId}:${windowSeconds}` as const;
    let count: number;
    try {
      count = await takeClusterWindowCount(windows.label, key, windowSeconds);
    } catch {
      throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: windows.busyMessage });
    }
    if (!Number.isFinite(count)) {
      throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: windows.busyMessage });
    }
    if (count > max) {
      // A failed TTL read falls back to the whole window: the wait is at most that.
      const ttl = await boundedClusterCall(windows.label, () => redis.ttl(key)).catch(
        () => windowSeconds
      );
      throwAppRateLimited(id, ttl > 0 ? ttl : windowSeconds, message, {
        limit: max,
        used: count,
        windowSeconds,
        resetAt: new Date(Date.now() + (ttl > 0 ? ttl : windowSeconds) * 1000),
      });
    }
  }
}

/** A fork start's windows ({@link FORK_START_LIMIT_IDS}). */
const FORK_START_WINDOWS: StartWindows = {
  limitIds: FORK_START_LIMIT_IDS,
  label: 'consumeForkStart',
  keyBase: REDIS_KEYS.BLOCKS.FORK_RATE_LIMIT,
  rateLimitedMessage: forkRateLimitedMessage,
  busyMessage: FORK_BUSY_MESSAGE,
};

// ---------------------------------------------------------------------------
// startAppFork
// ---------------------------------------------------------------------------

export type ForkStartResult = {
  forkSlug: string;
  parentName: string;
  parentListingId: string;
  seed: ForkSeed;
};

export type StartAppForkInput = {
  user: SessionUser;
  listingId: string;
  /** The viewer's store scope; the parent must be a listing this viewer could open. */
  scope: StoreVisibilityScope;
  /** Whether this request may see mature listings (a red-capable host). */
  redCapable: boolean;
  /**
   * The viewer's browsing level: an R/X parent must be visible to them. Required (nullable;
   * `null`/`undefined` read as PG).
   */
  viewerBrowsingLevel: number | null | undefined;
  /** The request, for the App Assistant feature gate. */
  req?: NextApiRequest | IncomingMessage;
};

/**
 * Start a fork of the listing `listingId` for `user`.
 *
 * Refuses, in order (each with its exact message, pinned by the tests):
 *   - an account App Assistant refuses (banned, muted, not onboarded, unverified email) or a
 *     user without App Assistant → FORBIDDEN, App Assistant's own message;
 *   - the `app-blocks-fork` rollout flag off → FORBIDDEN;
 *   - no seed store in this environment → PRECONDITION_FAILED;
 *   - a parent that is not PUBLICLY visible in the store (missing, unapproved, moderator-removed,
 *     restricted to a cohort, private, mature on this host), or whose app is not running approved
 *     (a suspended block behind a still-approved listing) → NOT_FOUND, indistinguishable from a
 *     missing one;
 *   - a parent whose author has not opted in → FORBIDDEN;
 *   - an off-site parent (no source here) → PRECONDITION_FAILED;
 *   - a parent with no approved commit → PRECONDITION_FAILED;
 *   - over the per-user rate limit → TOO_MANY_REQUESTS.
 */
export async function startAppFork(input: StartAppForkInput): Promise<ForkStartResult> {
  const { user } = input;

  const { getAppAssistantRefusal } = await import(
    '~/server/services/app-assistant/app-assistant.service'
  );
  const refusal = await getAppAssistantRefusal({ user, req: input.req });
  if (refusal) throw new TRPCError({ code: 'FORBIDDEN', message: refusal.error });

  const { isAppBlocksForkEnabled } = await import('~/server/services/app-blocks-flag');
  if (!(await isAppBlocksForkEnabled({ user }))) {
    throw new TRPCError({ code: 'FORBIDDEN', message: FORK_SETTING_DISABLED_MESSAGE });
  }

  const {
    forkSeedStoreConfig,
    forkSeedKey,
    stageForkSeed,
    deleteForkSeed,
    isAcceptableSeedUrl,
    FORK_SEED_PRESIGN_TTL_SECONDS,
  } = await import('~/utils/fork-seed-s3');
  const store = forkSeedStoreConfig();
  if (!store) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: FORK_UNAVAILABLE_HERE_MESSAGE });
  }

  // 🔴 PUBLICLY VISIBLE, not merely visible to this viewer: floor `public` whoever asks, so a
  // moderator cannot fork a listing restricted to moderators or testers, and a moderator-removed
  // or unapproved listing reads as missing. The viewer's own scope still applies on top.
  const { getStoreVisibleListingSummary } = await import(
    '~/server/services/blocks/app-listing.service'
  );
  const parent = await getStoreVisibleListingSummary(
    { id: input.listingId },
    {
      redCapable: input.redCapable,
      scope: input.scope,
      floor: 'public',
      viewerBrowsingLevel: input.viewerBrowsingLevel,
    }
  );
  if (!parent) {
    throw new TRPCError({ code: 'NOT_FOUND', message: FORK_PARENT_UNAVAILABLE_MESSAGE });
  }

  const { dbRead } = await import('~/server/db/client');
  const forkable = await readListingForkable(parent.id, dbRead);
  if (!forkable.forkable) {
    throw new TRPCError({ code: 'FORBIDDEN', message: FORK_NOT_ALLOWED_MESSAGE });
  }

  const listing = await dbRead.appListing.findFirst({
    where: { id: parent.id },
    select: { kind: true, appBlock: { select: { id: true, blockId: true, status: true } } },
  });
  const parentBlock = listing?.appBlock ?? null;
  if (listing?.kind !== 'onsite' || !parentBlock) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: FORKABLE_OFFSITE_MESSAGE });
  }
  // A listing can stay approved while its block is not (a suspended app: "store-visible but
  // dead"). Only a running, approved app is publicly available to fork; anything else reads like
  // a hidden parent.
  if (parentBlock.status !== 'approved') {
    throw new TRPCError({ code: 'NOT_FOUND', message: FORK_PARENT_UNAVAILABLE_MESSAGE });
  }

  // The latest APPROVED commit — the sha the platform wrote on approve. Never a branch HEAD.
  const parentCommitSha = await latestApprovedCommitSha(parentBlock.id);
  if (!parentCommitSha || !FORK_COMMIT_SHA_RE.test(parentCommitSha)) {
    throw new TRPCError({ code: 'PRECONDITION_FAILED', message: FORK_NO_APPROVED_VERSION_MESSAGE });
  }

  await consumeStartWindows(user, FORK_START_WINDOWS);

  // Reserve a slug: free in the database, then claimed atomically by the session's SET NX.
  const now = new Date();
  const base: Omit<ForkSession, 'forkSlug'> = {
    userId: user.id,
    parentAppBlockId: parentBlock.id,
    parentCommitSha,
    parentListingId: parent.id,
    parentName: parent.name,
    seed: null,
    seedExpiresAt: null,
    createdAt: now.toISOString(),
  };
  let forkSlug: string | null = null;
  for (let attempt = 0; attempt < SLUG_ATTEMPTS && !forkSlug; attempt++) {
    const candidate = forkSlugFor(parentBlock.blockId, randomBytes(2).toString('hex'));
    if (!isValidForkSlug(candidate) || (await slugTakenInDb(candidate))) continue;
    const claimed = await withSysReadDeadline(
      sysRedis.set(forkSessionKey(candidate), JSON.stringify({ ...base, forkSlug: candidate }), {
        NX: true,
        EX: FORK_SESSION_TTL_SECONDS,
      })
    ).catch(() => null);
    if (claimed) forkSlug = candidate;
  }
  if (!forkSlug) {
    throw new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: FORK_BUSY_MESSAGE });
  }

  let uploadedKey: string | null = null;
  try {
    const { reconstructBundleFromForgejo } = await import('./publish-request.service');
    const bundle = await reconstructBundleFromForgejo(parentBlock.blockId, parentCommitSha);
    const seedZip = await buildForkSeedZip(await readSeedSourceFiles(bundle), forkSlug);
    if (seedZip.buffer.length > FORK_SEED_MAX_BYTES || seedZip.files.length > FORK_SEED_MAX_FILES) {
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: FORK_TOO_LARGE_MESSAGE });
    }

    const key = forkSeedKey(forkSlug, seedZip.sha256);
    uploadedKey = key;
    const url = await stageForkSeed(key, seedZip.buffer);
    if (!isAcceptableSeedUrl(url, store.endpoint)) {
      // The presigner produced a URL the sandbox service would refuse (an http endpoint or one
      // with a port is already refused up front, as unconfigured, so this is the case it cannot
      // see: a URL on another host). Refused here rather than handed to the page to fail there.
      throw new TRPCError({ code: 'PRECONDITION_FAILED', message: FORK_UNAVAILABLE_HERE_MESSAGE });
    }
    const seed: ForkSeed = { url, sha256: seedZip.sha256, bytes: seedZip.buffer.length };
    const session: ForkSession = {
      ...base,
      forkSlug,
      seed,
      seedExpiresAt: new Date(now.getTime() + FORK_SEED_PRESIGN_TTL_SECONDS * 1000).toISOString(),
    };
    await withSysReadDeadline(
      sysRedis.set(forkSessionKey(forkSlug), JSON.stringify(session), {
        EX: FORK_SESSION_TTL_SECONDS,
      })
    );
    // The fork's own git repo, seeded with exactly the files its sandbox starts from. The parent
    // named in its trailers is THIS session's (server-resolved), never anything in the manifest.
    // Best-effort and never throws: the fork starts whether or not the repo could be made, and
    // the source-repo backfill makes one that is missing.
    // Waited on for at most FORK_SOURCE_REPO_WAIT_MS: a slow git host must not hold the start (the
    // creation carries on, and the backfill covers one that never finishes).
    const sourceRepo = import('~/server/services/blocks/app-source-repo.service')
      .then(({ createForkSourceRepo }) =>
        createForkSourceRepo({
          forkSlug,
          userId: user.id,
          files: seedZip.entries,
          lineage: {
            parentSlug: parentBlock.blockId,
            parentCommitSha,
            parentAppBlockId: parentBlock.id,
          },
        })
      )
      .catch(() => undefined);
    await Promise.race([
      sourceRepo,
      new Promise((resolve) => setTimeout(resolve, forkSourceRepoWaitMs).unref?.()),
    ]);
    return { forkSlug, parentName: parent.name, parentListingId: parent.id, seed };
  } catch (err) {
    // Release the reservation: nothing will ever be created under it. And the seed object, if it
    // was uploaded: nothing will ever download it.
    await withSysReadDeadline(sysRedis.del(forkSessionKey(forkSlug))).catch(() => undefined);
    if (uploadedKey) await deleteForkSeed(uploadedKey);
    if (err instanceof TRPCError) throw err;
    logToAxiom({
      name: 'app-fork-start-failed',
      type: 'error',
      message: err instanceof Error ? err.message : String(err),
    });
    throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: FORK_SOURCE_UNREADABLE_MESSAGE });
  }
}

// ---------------------------------------------------------------------------
// Reading a session back (the App Assistant page)
// ---------------------------------------------------------------------------

export type ForkSessionView = {
  forkSlug: string;
  parentName: string;
  parentListingId: string;
  /** `null` once the seed URL has expired: the page offers a fresh fork instead. */
  seed: ForkSeed | null;
};

/**
 * The fork session `forkSlug`, for its OWNER only — anyone else (and a missing or malformed
 * session) gets `null`, so a slug cannot be used to read another user's seed URL.
 */
export async function getForkSessionForUser(args: {
  userId: number;
  forkSlug: string;
  now?: Date;
}): Promise<ForkSessionView | null> {
  const session = await readForkSession(args.forkSlug);
  if (!session || session.userId !== args.userId) return null;
  const now = (args.now ?? new Date()).getTime();
  const live =
    session.seed && session.seedExpiresAt && Date.parse(session.seedExpiresAt) > now
      ? session.seed
      : null;
  return {
    forkSlug: session.forkSlug,
    parentName: session.parentName,
    parentListingId: session.parentListingId,
    seed: live,
  };
}

// ---------------------------------------------------------------------------
// Provenance on the fork's first publish request
// ---------------------------------------------------------------------------

/**
 * Called by `submitVersion` for a FIRST version (no block yet holds `slug`): when a fork session
 * for `slug` exists AND belongs to the submitter, record its parent on the new request.
 *
 * 🔴 THE SESSION IS THE ONLY INPUT. The request's manifest is never read here, and there is no
 * parameter a client could fill: a slug with no session, or another user's session, records
 * nothing.
 *
 * BEST-EFFORT, NEVER THROWS: provenance is attribution and must not fail a submit. A missing
 * column (the #6637 migration not applied) is silent; anything else is logged.
 */
export async function applyForkSessionToFirstPublishRequest(args: {
  publishRequestId: string;
  slug: string;
  submittedByUserId: number;
}): Promise<boolean> {
  try {
    const session = await readForkSession(args.slug);
    if (!session || session.userId !== args.submittedByUserId) return false;
    const { dbWrite } = await import('~/server/db/client');
    return await setPublishRequestForkProvenance(dbWrite, {
      publishRequestId: args.publishRequestId,
      forkOfAppBlockId: session.parentAppBlockId,
      forkOfCommitSha: session.parentCommitSha,
    });
  } catch (err) {
    if (!isMissingColumnError(err)) {
      logToAxiom({
        name: 'app-fork-session-provenance-failed',
        type: 'error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
    return false;
  }
}
