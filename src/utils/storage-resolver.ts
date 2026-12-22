import * as z from 'zod';
import { env } from '~/env/server';
import { logToAxiom } from '~/server/logging/client';

/**
 * Shorter than the 30s the deregister calls use: this is one small write on the upload path, which a
 * caller awaits before responding, while those are bulk post-commit cleanups nobody waits on.
 */
const REGISTER_TIMEOUT_MS = 10_000;

export async function registerFileLocation(params: {
  fileId: number;
  modelVersionId: number;
  modelId: number;
  backend: string;
  path: string;
  sizeKb: number;
}) {
  if (!env.STORAGE_RESOLVER_INTERNAL_URL || !env.STORAGE_RESOLVER_INTERNAL_TOKEN) {
    // Surface misconfig to Axiom — silently skipping here breaks downloads
    // just as surely as a thrown error, and callers' catch blocks never fire.
    logToAxiom({
      type: 'warning',
      name: 'register-file-location-skipped',
      reason: 'storage-resolver-not-configured',
      ...params,
    });
    return;
  }

  const response = await fetch(`${env.STORAGE_RESOLVER_INTERNAL_URL}/register`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${env.STORAGE_RESOLVER_INTERNAL_TOKEN}`,
    },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(REGISTER_TIMEOUT_MS),
  });

  if (!response.ok) {
    const text = await response.text().catch(() => 'unknown error');
    throw new Error(`Failed to register file location: ${response.status} ${text}`);
  }

  return response.json();
}

type DeregisterFileLocationsResult = { deleted: number };

/**
 * Deregister ALL storage-resolver `file_locations` rows for a deleted model
 * version. Best-effort by design: this runs post-commit in the version-delete
 * path and must never throw into (or block) the delete — every failure is
 * caught and logged, and the function resolves to `null`.
 *
 * Why this exists: for a tiered file, `ModelFile.url` is a known-stale pointer
 * (the tiering jobs move bytes between backends and update
 * `file_locations.path`/`backend` without rewriting `ModelFile.url`), so the
 * `ModelFile.url`-keyed S3 cleanup misses the real object AND the surviving
 * `file_locations` row keeps that object whitelisted against the dereference-
 * quarantine sweep — a permanent leak. Removing the row here turns the object
 * into a true storage orphan the existing sweep reclaims (reversibly) on its
 * next cycle. No bytes are deleted from civitai; deregistration is the whole fix.
 */
export async function deregisterFileLocations(
  modelVersionId: number
): Promise<DeregisterFileLocationsResult | null> {
  if (!env.STORAGE_RESOLVER_INTERNAL_URL || !env.STORAGE_RESOLVER_INTERNAL_TOKEN) {
    // Not configured in this pod — nothing to deregister. Surface once to Axiom
    // (a silently-skipped deregister re-grows the orphan backlog just like a
    // thrown error would), then return.
    logToAxiom({
      type: 'warning',
      name: 'deregister-file-locations-skipped',
      reason: 'storage-resolver-not-configured',
      modelVersionId,
    });
    return null;
  }

  try {
    const response = await fetch(`${env.STORAGE_RESOLVER_INTERNAL_URL}/deregister`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.STORAGE_RESOLVER_INTERNAL_TOKEN}`,
      },
      body: JSON.stringify({ modelVersionId }),
      // Unconditional timeout (NOT the flag-gated hot-path helper): deleteVersionById
      // is awaited on the tRPC request path, and a hung resolver — one that accepts
      // the socket but never replies — would otherwise block a user's delete
      // indefinitely. Version-delete is a rare owner/mod action, so a fixed 30s cap
      // is safe; best-effort semantics are unchanged (an abort is caught below).
      signal: AbortSignal.timeout(30_000),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => 'unknown error');
      logToAxiom({
        type: 'error',
        name: 'deregister-file-locations-failed',
        modelVersionId,
        status: response.status,
        message: text,
      });
      return null;
    }

    const result = (await response.json().catch(() => null)) as {
      deleted?: number;
    } | null;
    return { deleted: result?.deleted ?? 0 };
  } catch (error) {
    logToAxiom({
      type: 'error',
      name: 'deregister-file-locations-error',
      modelVersionId,
      error,
    });
    return null;
  }
}

// Cap per request well under the resolver's own limit — one bulk delete (a
// nightly draft-reap batch, a perma-delete) can carry far more ids than
// a single request should. 500 keeps each POST small while collapsing thousands
// of ids into a handful of round-trips.
const DEREGISTER_BATCH_CHUNK_SIZE = 500;

/**
 * Batch variant of {@link deregisterFileLocations} for the BULK delete paths
 * (remove-old-drafts cron, permaDeleteModelById) that reap many
 * versions at once. Same purpose and best-effort contract: it runs post-commit,
 * NEVER throws into (or blocks) the delete, and returns `null` on a config skip.
 *
 * Semantics: de-dupes and drops non-positive ids, then POSTs the surviving ids
 * in chunks of {@link DEREGISTER_BATCH_CHUNK_SIZE} to the same `/deregister`
 * endpoint (which also accepts `{ modelVersionIds }`), summing `deleted` across
 * chunks. A failed chunk is logged and skipped — it does NOT abort the rest, so
 * one bad chunk can't leave the remaining versions' rows leaked.
 */
export async function deregisterFileLocationsBatch(
  modelVersionIds: number[]
): Promise<DeregisterFileLocationsResult | null> {
  if (!env.STORAGE_RESOLVER_INTERNAL_URL || !env.STORAGE_RESOLVER_INTERNAL_TOKEN) {
    // Not configured in this pod — nothing to deregister. Surface once to Axiom
    // (a silently-skipped deregister re-grows the orphan backlog just like a
    // thrown error would), then return.
    logToAxiom({
      type: 'warning',
      name: 'deregister-file-locations-skipped',
      reason: 'storage-resolver-not-configured',
      count: modelVersionIds.length,
    });
    return null;
  }

  // De-dupe + drop non-positive ids. If nothing survives, there's no work — skip
  // the network round-trip entirely and report a clean zero.
  const ids = Array.from(new Set(modelVersionIds)).filter((id) => Number.isInteger(id) && id > 0);
  if (ids.length === 0) return { deleted: 0 };

  let deleted = 0;
  for (let i = 0; i < ids.length; i += DEREGISTER_BATCH_CHUNK_SIZE) {
    const chunkIds = ids.slice(i, i + DEREGISTER_BATCH_CHUNK_SIZE);
    try {
      const response = await fetch(`${env.STORAGE_RESOLVER_INTERNAL_URL}/deregister`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.STORAGE_RESOLVER_INTERNAL_TOKEN}`,
        },
        body: JSON.stringify({ modelVersionIds: chunkIds }),
        // Per-chunk unconditional timeout — a hung resolver (accepts the socket,
        // never replies) must not stall a bulk delete's post-commit cleanup.
        signal: AbortSignal.timeout(30_000),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => 'unknown error');
        logToAxiom({
          type: 'error',
          name: 'deregister-file-locations-failed',
          count: chunkIds.length,
          status: response.status,
          message: text,
        });
        // Best-effort: skip this chunk, keep going with the rest.
        continue;
      }

      const result = (await response.json().catch(() => null)) as {
        deleted?: number;
      } | null;
      deleted += result?.deleted ?? 0;
    } catch (error) {
      logToAxiom({
        type: 'error',
        name: 'deregister-file-locations-error',
        count: chunkIds.length,
        error,
      });
      // Best-effort: a failed chunk is logged and skipped, never aborts the loop.
    }
  }

  return { deleted };
}

/**
 * File-keyed variant of {@link deregisterFileLocationsBatch}, for deleting an
 * INDIVIDUAL file rather than a whole model version.
 *
 * Why it has to exist: the version-keyed endpoint can only clean up when the
 * version itself goes away. Deleting a single file leaves the version alive, so
 * nothing version-keyed ever removes that file's registry row — the entry
 * outlives the file it describes, and (for a tiered file, whose `ModelFile.url`
 * is a known-stale pointer) keeps the real backend object whitelisted against
 * the dereference-quarantine sweep. Deregistering by file id is what closes it.
 *
 * Contract is identical to {@link deregisterFileLocationsBatch}: best-effort,
 * runs post-commit, NEVER throws into (or blocks) the delete, returns `null` on
 * a config skip, de-dupes and drops non-positive ids, chunks at
 * {@link DEREGISTER_BATCH_CHUNK_SIZE}, and sums `deleted` across chunks with a
 * failed chunk logged + skipped rather than aborting the rest.
 *
 * Takes an array so the bulk shape is available; a single-file delete passes one
 * id. `fileIds` and the version-keyed fields are mutually exclusive server-side
 * (sending both is rejected), so this request carries `fileIds` ONLY.
 */
// 🔴 `key: 'file'` on every Axiom event below discriminates this per-FILE path
// from the version-keyed batch, which emits the IDENTICAL event name and payload
// shape — without it a wholly-inert deploy is indistinguishable from a failing
// bulk version deregister. Mirrors the resolver's key="file" metric label.
// Success is deliberately NOT logged (per-delete hot path); confirm it
// server-side via storage_resolver_deregister_rows_deleted_total{key="file"},
// read with sum() — the counter is created lazily, so only pods that have
// handled one emit the series and avg() understates it.
export async function deregisterFileLocationsByFile(
  fileIds: number[]
): Promise<DeregisterFileLocationsResult | null> {
  if (!env.STORAGE_RESOLVER_INTERNAL_URL || !env.STORAGE_RESOLVER_INTERNAL_TOKEN) {
    // Not configured in this pod — nothing to deregister. Surface once to Axiom
    // (a silently-skipped deregister re-grows the orphan backlog just like a
    // thrown error would), then return.
    logToAxiom({
      type: 'warning',
      name: 'deregister-file-locations-skipped',
      // key: see the note above the function — discriminates this path.
      key: 'file',
      reason: 'storage-resolver-not-configured',
      count: fileIds.length,
    });
    return null;
  }

  // De-dupe + drop non-positive ids. If nothing survives, there's no work — skip
  // the network round-trip entirely and report a clean zero.
  const ids = Array.from(new Set(fileIds)).filter((id) => Number.isInteger(id) && id > 0);
  if (ids.length === 0) return { deleted: 0 };

  let deleted = 0;
  for (let i = 0; i < ids.length; i += DEREGISTER_BATCH_CHUNK_SIZE) {
    const chunkIds = ids.slice(i, i + DEREGISTER_BATCH_CHUNK_SIZE);
    try {
      const response = await fetch(`${env.STORAGE_RESOLVER_INTERNAL_URL}/deregister`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${env.STORAGE_RESOLVER_INTERNAL_TOKEN}`,
        },
        body: JSON.stringify({ fileIds: chunkIds }),
        // Per-chunk unconditional timeout — a hung resolver (accepts the socket,
        // never replies) must not stall a delete's post-commit cleanup.
        signal: AbortSignal.timeout(30_000),
      });

      if (!response.ok) {
        const text = await response.text().catch(() => 'unknown error');
        logToAxiom({
          type: 'error',
          name: 'deregister-file-locations-failed',
          // key: see the note above the function — discriminates this path.
          key: 'file',
          count: chunkIds.length,
          status: response.status,
          message: text,
        });
        // Best-effort: skip this chunk, keep going with the rest.
        continue;
      }

      const result = (await response.json().catch(() => null)) as {
        deleted?: number;
      } | null;
      deleted += result?.deleted ?? 0;
    } catch (error) {
      logToAxiom({
        type: 'error',
        name: 'deregister-file-locations-error',
        // key: see the note above the function — discriminates this path.
        key: 'file',
        count: chunkIds.length,
        error,
      });
      // Best-effort: a failed chunk is logged and skipped, never aborts the loop.
    }
  }

  return { deleted };
}

const locateResponse = z.object({
  status: z.literal('found'),
  fileId: z.number().int(),
  backend: z.string(),
  bucket: z.string().min(1).nullable(),
  key: z.string().min(1),
  altKey: z.string().min(1).nullable(),
  otherFileIds: z.array(z.number().int()),
  otherFileCount: z.number().int().nonnegative(),
  /** Article and bounty attachments stored at that key, which are not model files. */
  otherAttachmentCount: z.number().int().nonnegative(),
});

export type LocatedObject = {
  backend: 'b2' | 'default';
  /** Null when the resolver does not know it (a plain key on R2). */
  bucket: string | null;
  key: string;
  /** The undecoded key, when decoding may have changed it. */
  altKey: string | null;
  otherFileIds: number[];
  otherAttachmentCount: number;
};
export type LocateResult =
  | { status: 'found'; object: LocatedObject }
  | { status: 'none' }
  | { status: 'failed'; timedOut?: boolean };

const BACKENDS: Record<string, LocatedObject['backend']> = {
  backblaze: 'b2',
  cloudflare: 'default',
};

const locateNone = z.object({ status: z.literal('none'), fileId: z.number().int() });

/**
 * Where the resolver holds `fileId`'s object, and every other file id registered at that key. `none`
 * only from a 404 whose body says `none` for this file id, since a missing route also answers 404;
 * every other answer, including an unknown store or a partial sharer list, is `failed`.
 */
export async function locateStoredObject(fileId: number): Promise<LocateResult> {
  if (!env.STORAGE_RESOLVER_INTERNAL_URL || !env.STORAGE_RESOLVER_INTERNAL_TOKEN)
    return { status: 'failed' };
  try {
    const response = await fetch(`${env.STORAGE_RESOLVER_INTERNAL_URL}/locate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${env.STORAGE_RESOLVER_INTERNAL_TOKEN}`,
      },
      body: JSON.stringify({ fileId }),
      signal: AbortSignal.timeout(5_000),
    });
    if (response.status === 404) {
      const none = locateNone.safeParse(await response.json().catch(() => null));
      return none.success && none.data.fileId === fileId
        ? { status: 'none' }
        : { status: 'failed' };
    }
    if (response.status !== 200) return { status: 'failed' };
    const parsed = locateResponse.safeParse(await response.json());
    if (!parsed.success || parsed.data.fileId !== fileId) return { status: 'failed' };
    const { backend, bucket, key, altKey, otherFileIds, otherFileCount, otherAttachmentCount } =
      parsed.data;
    const store = Object.hasOwn(BACKENDS, backend) ? BACKENDS[backend] : undefined;
    if (!store || otherFileIds.length !== otherFileCount) return { status: 'failed' };
    if (store === 'b2' && !bucket) return { status: 'failed' };
    return {
      status: 'found',
      object: { backend: store, bucket, key, altKey, otherFileIds, otherAttachmentCount },
    };
  } catch (e) {
    return { status: 'failed', timedOut: (e as Error)?.name === 'TimeoutError' };
  }
}
