import {
  STORED_OBJECT_ANIMATED_META_KEY,
  STORED_OBJECT_ETAG_META_KEY,
} from '~/shared/utils/block-provenance-metadata';
import type { StoredImageHead } from '~/server/utils/stored-image-probe';

/**
 * The measurement a persist proc takes of an uploaded object describes the bytes
 * that were there AT PROBE TIME — the upload grant outlives the probe, so the
 * object at that key can differ later while the row still describes the old bytes
 * (see the header of `~/server/utils/stored-image-probe`). Every consumer that
 * makes a DECISION from those persisted columns is therefore trusting a claim
 * about a moment that has passed.
 *
 * This module is the pure half of closing that gap: the persist procs record the
 * store's entity tag next to the measurement, and a consumer re-reads the tag and
 * compares. No db, no network, no `sharp` — so the RULE that decides whether an
 * attach may proceed is unit-testable on its own, and lives in exactly one place
 * rather than being re-derived at each of the three attach procs.
 */

/**
 * Key under `Image.metadata` holding the entity tag of the object the row's
 * dimensions / MIME / byte size were measured from.
 *
 * 🔴 Additive and OPTIONAL by construction. Rows written before this existed, and
 * rows created by paths that never measure an uploaded object, simply do not carry
 * it — {@link classifyStoredObjectIntegrity} reports those `unverifiable`, never
 * `mismatch`. Absence is the absence of EVIDENCE, and must never be read as
 * evidence of tampering.
 */
export { STORED_OBJECT_ETAG_META_KEY };

/**
 * Why a comparison could not be made. Kept distinct rather than collapsed into one
 * `unverifiable`, because they are operationally different signals: a store that
 * cannot be reached is an infrastructure event, while a row with no recorded tag is
 * just an older row.
 */
export type StoredObjectIntegrityUnverifiableReason =
  /** The row carries no recorded tag — created before this existed, or by a path that does not measure. */
  | 'no-recorded-etag'
  /** The store answered that the key is gone. Nothing to compare against. */
  | 'object-absent'
  /** The store could not be consulted at all. */
  | 'store-unreachable'
  /** The object is there, but the store returned no tag for it. */
  | 'no-current-etag';

export type StoredObjectIntegrity =
  | { status: 'match' }
  | { status: 'mismatch' }
  | { status: 'unverifiable'; reason: StoredObjectIntegrityUnverifiableReason };

/**
 * Entity tags are quoted by the S3 wire format (`"d41d8…"`), and a backend may or
 * may not preserve the quoting across a `GetObject` vs a `HeadObject`. Compare the
 * token, not its punctuation: strip surrounding whitespace and at most one layer of
 * double quotes.
 *
 * Returns `null` for anything that is not a non-empty token afterwards, so an empty
 * or whitespace-only tag can never compare equal to another empty one and be read
 * as agreement.
 */
export function normalizeEtag(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  let value = raw.trim();
  // Weak-validator prefix (`W/"…"`) — a byte-for-byte comparison is what we want,
  // so a weak tag is deliberately NOT accepted as a strong one.
  if (value.startsWith('W/')) return null;
  if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) {
    value = value.slice(1, -1).trim();
  }
  return value.length > 0 ? value : null;
}

/**
 * Read the recorded entity tag out of an `Image.metadata` blob. `metadata` is an
 * untyped JSON column, so every shape that is not a usable tag — `null`, a number,
 * an object, an empty string — returns `null` ("nothing recorded").
 */
export function readRecordedEtag(metadata: unknown): string | null {
  if (typeof metadata !== 'object' || metadata === null) return null;
  return normalizeEtag((metadata as Record<string, unknown>)[STORED_OBJECT_ETAG_META_KEY]);
}

/**
 * The `Image.metadata` fragment a persist proc merges in to record the tag it
 * measured from. An unusable tag contributes NOTHING rather than a `null` entry, so
 * "no evidence" has one representation on the read side.
 *
 * Shared by every persist path rather than open-coded at each, so the key and the
 * omit-when-absent rule cannot drift between them.
 */
export function storedObjectEtagMetadata(
  etag: string | null
): Record<string, string> | Record<string, never> {
  const normalized = normalizeEtag(etag);
  return normalized === null ? {} : { [STORED_OBJECT_ETAG_META_KEY]: normalized };
}

/**
 * Compare a recorded tag against a fresh head of the same key.
 *
 * 🔴 `mismatch` is the ONLY verdict that asserts anything. It requires two tags
 * that both exist and disagree — i.e. the store is holding an object that is
 * demonstrably not the one that was measured. Every other combination is
 * `unverifiable`: a missing tag on either side, an absent object, an unreachable
 * store. A consumer must fail CLOSED on `mismatch` and must NOT fail closed on
 * `unverifiable`, or an unrelated store hiccup becomes a user-facing rejection —
 * the same posture `headObject`'s three-state result documents in `~/utils/s3-utils`.
 */
export function classifyStoredObjectIntegrity(
  recordedEtag: string | null,
  head: StoredImageHead
): StoredObjectIntegrity {
  const recorded = normalizeEtag(recordedEtag);
  if (recorded === null) return { status: 'unverifiable', reason: 'no-recorded-etag' };
  if (head.status === 'absent') return { status: 'unverifiable', reason: 'object-absent' };
  if (head.status === 'unknown') return { status: 'unverifiable', reason: 'store-unreachable' };
  const current = normalizeEtag(head.etag);
  if (current === null) return { status: 'unverifiable', reason: 'no-current-etag' };
  return current === recorded ? { status: 'match' } : { status: 'mismatch' };
}

/**
 * `Image.metadata` key recording whether the stored object measured ANIMATED (more
 * than one frame) at persist time: `true` or `false`, written by the measuring
 * persist paths (listing uploads, which refuse `true`, and block uploads, which keep
 * it).
 *
 * What the attach gate does with it: `true` is refused; `false` is trusted unless the
 * entity-tag re-check reports a MISMATCH (which refuses the row anyway). That re-check
 * fails OPEN — no recorded tag, an absent object, an unreachable store or a missing
 * current tag all let the row through — so a `false` reading is only as fresh as that
 * check can prove. A row with NO reading (written before this existed, or by a path
 * that never measured it) is measured at attach instead, and refused when its bytes
 * cannot be read.
 */
export { STORED_OBJECT_ANIMATED_META_KEY };

/** The metadata fragment for {@link STORED_OBJECT_ANIMATED_META_KEY}: the measured reading. */
export function storedObjectAnimatedMetadata(animated: boolean): Record<string, boolean> {
  return { [STORED_OBJECT_ANIMATED_META_KEY]: animated };
}

/**
 * The animation reading an `Image.metadata` blob recorded: `true`, `false`, or `null`
 * when it recorded none (anything but a literal boolean is no reading).
 */
export function readRecordedAnimated(metadata: unknown): boolean | null {
  if (typeof metadata !== 'object' || metadata === null) return null;
  const value = (metadata as Record<string, unknown>)[STORED_OBJECT_ANIMATED_META_KEY];
  return typeof value === 'boolean' ? value : null;
}

/** What a measuring persist path read off the stored object, for `createImage`'s `storedObjectReading`. */
export type StoredObjectReading = { etag: string | null; animated: boolean };

/**
 * The `Image.metadata` keys a {@link StoredObjectReading} writes. Both are server-owned
 * (`OTHER_SERVER_OWNED_IMAGE_METADATA_KEYS`), so `createImage` drops any copy that arrives in
 * `metadata` and merges these from its `storedObjectReading` argument instead.
 */
export function storedObjectReadingMetadata(reading: StoredObjectReading) {
  return {
    ...storedObjectEtagMetadata(reading.etag),
    ...storedObjectAnimatedMetadata(reading.animated),
  };
}

/**
 * The `Image.metadata` `createImage` writes: the caller's (already stripped of server-owned keys),
 * plus the reading when there is one. One function so the seam tests build a row exactly as
 * `createImage` does.
 */
export function withStoredObjectReading<T extends Record<string, unknown> | null | undefined>(
  metadata: T,
  reading: StoredObjectReading | null | undefined
) {
  return reading ? { ...(metadata ?? {}), ...storedObjectReadingMetadata(reading) } : metadata;
}
