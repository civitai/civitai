/**
 * The App Blocks ARTIFACT DIGEST: a content digest of the built file tree a build produced
 * (`sha256:` + 64 lowercase hex). The build pipeline computes it and reports it on the signed build
 * callbacks as `artifactDigest`; the platform records it per publish request:
 *
 *   reviewed         the latest PASSED review build's output (what a moderator is shown)
 *   approved shadow  the reviewed digest of an approved request, frozen when approve decided it.
 *                    NON-BINDING: approve does not yet carry the digest the moderator saw, so the
 *                    write-once `approved_artifact_digest` column is left NULL in this phase
 *   shipped          the live build's output (the build that actually deploys)
 *
 * In this phase nothing is enforced: the live lane still rebuilds, and comparing `approved` with
 * `shipped` only MEASURES whether the live build reproduced the reviewed bytes.
 *
 * Pure and client-safe: no server imports. The database half is `artifact-digest.service.ts`.
 */

export const ARTIFACT_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const SHA_RE = /^[0-9a-f]{40}$/;

/** At most this many review builds are remembered per request. */
export const BUILD_DIGESTS_MAX = 5;

/** A callback's `artifactDigest`, or null when absent or malformed (never an error). */
export function parseArtifactDigest(value: unknown): string | null {
  return typeof value === 'string' && ARTIFACT_DIGEST_RE.test(value) ? value : null;
}

/** One passed review build's output digest, kept on the review detail. */
export type BuildDigestEntry = { sha: string; digest: string; at: string };

function isEntry(v: unknown): v is BuildDigestEntry {
  if (!v || typeof v !== 'object') return false;
  const e = v as Record<string, unknown>;
  return (
    typeof e.sha === 'string' &&
    SHA_RE.test(e.sha) &&
    typeof e.digest === 'string' &&
    ARTIFACT_DIGEST_RE.test(e.digest) &&
    typeof e.at === 'string'
  );
}

/** The well-formed entries of a stored list (anything else is dropped). */
export function parseBuildDigests(value: unknown): BuildDigestEntry[] {
  return Array.isArray(value) ? value.filter(isEntry) : [];
}

/**
 * Two builds of the SAME source commit produced DIFFERENT output. A warning only: an honest build
 * can be non-deterministic (timestamps, nonces), so nothing is blocked on it.
 */
export function isNondeterministicBuild(entries: readonly BuildDigestEntry[]): boolean {
  const bySha = new Map<string, string>();
  for (const e of entries) {
    const seen = bySha.get(e.sha);
    if (seen !== undefined && seen !== e.digest) return true;
    bySha.set(e.sha, e.digest);
  }
  return false;
}

/**
 * Append a passed build to the remembered list, keeping the newest {@link BUILD_DIGESTS_MAX}.
 * `nondeterministicBuild` is sticky: once two builds of one commit differed, it stays set even
 * after the older entry rotates out.
 *
 * `previousRecorded` is the request's stored reviewed digest and its source commit before this
 * build. It is compared too, because the list lives on the review detail, which a teardown may
 * reset, while the stored pair survives it.
 */
export function appendBuildDigest(
  previous: { buildDigests?: unknown; nondeterministicBuild?: unknown },
  entry: BuildDigestEntry,
  previousRecorded: { sha: string | null; digest: string | null } | null = null
): { buildDigests: BuildDigestEntry[]; nondeterministicBuild?: true } {
  const all = [...parseBuildDigests(previous.buildDigests), entry];
  const differsFromRecorded =
    previousRecorded !== null &&
    previousRecorded.sha === entry.sha &&
    typeof previousRecorded.digest === 'string' &&
    previousRecorded.digest !== entry.digest;
  const nondeterministic =
    previous.nondeterministicBuild === true || differsFromRecorded || isNondeterministicBuild(all);
  return {
    buildDigests: all.slice(-BUILD_DIGESTS_MAX),
    ...(nondeterministic ? { nondeterministicBuild: true as const } : {}),
  };
}

/**
 * What a rebuild, a teardown or a slot release keeps of the digest history from the detail it
 * replaces. Empty when there is none, so a detail without these keys is carried unchanged.
 */
export function carriedBuildDigests(prev: Record<string, unknown>): {
  buildDigests?: BuildDigestEntry[];
  nondeterministicBuild?: true;
} {
  const list = parseBuildDigests(prev.buildDigests);
  return {
    ...(list.length > 0 ? { buildDigests: list } : {}),
    ...(prev.nondeterministicBuild === true ? { nondeterministicBuild: true as const } : {}),
  };
}

/** Shadow comparison of the approved-digest shadow with the live build's digest. */
export type ArtifactDigestComparison = 'match' | 'mismatch' | 'no_reviewed_digest';

export function compareArtifactDigests(
  approved: string | null | undefined,
  live: string
): ArtifactDigestComparison {
  if (!approved || !ARTIFACT_DIGEST_RE.test(approved)) return 'no_reviewed_digest';
  return approved === live ? 'match' : 'mismatch';
}

/** `sha256:3f9a1c…c21e` for display; the full value is offered for copying. */
export function shortArtifactDigest(digest: string): string {
  if (!ARTIFACT_DIGEST_RE.test(digest)) return digest;
  const hex = digest.slice('sha256:'.length);
  return `sha256:${hex.slice(0, 6)}…${hex.slice(-4)}`;
}

/** The digests a moderator's review page shows for one request. */
export type ReviewArtifactDigestView = {
  reviewed: string | null;
  reviewedSourceSha: string | null;
  /** The non-binding approved-digest shadow (see the header). */
  approvedShadow: string | null;
  shipped: string | null;
  /** approved shadow vs shipped, once shipped exists; null before the live build reported. */
  comparison: ArtifactDigestComparison | null;
  nondeterministicBuild: boolean;
};

export const ARTIFACT_NONDETERMINISTIC_WARNING =
  'This build is non-deterministic: rebuilds of the same source produced different output.';
