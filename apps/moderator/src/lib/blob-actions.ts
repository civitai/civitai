import {
  ORCHESTRATOR_NSFW_LEVELS,
  orchestratorNsfwSeverity,
  type OrchestratorNsfwLevel,
} from '@civitai/shared/orchestrator-nsfw-level';

/**
 * The write actions on a withheld output, in ONE place so turning them on is a small change.
 *
 * All three are the orchestrator's manager blob routes, made with the moderator's own (exchanged)
 * token so the orchestrator can attribute them to the caller. The shapes below were read from the
 * API's own validation errors (no manager spec is published). Release is
 * `PATCH /v1/manager/blobs/{id}` with `UpdateBlobRequest { nsfwCeiling: NSFWLevel | null }`. Review
 * is `PUT …/review` with `SetReviewRequest { verdict: BlobReviewVerdict }`, verdicts unreviewed,
 * csam, notCsam, flagged; no note field exists. Rerate is `PUT …/nsfw-level` with `{ nsfwLevel }` in
 * lowercase; it records the caller as the blob's `nsfw-level-rated-by` and leaves the ceiling and
 * any child-safety block alone. Each action is off until its own `ready` is set.
 */
export const BLOB_ACTIONS: Record<
  'release' | 'review' | 'rerate',
  { ready: boolean; note: string }
> = {
  release: { ready: false, note: 'Waiting on a first live test' },
  // On since its first live test (a moderator re-rate on prod).
  rerate: { ready: true, note: 'Re-rating is off' },
  // `flagged` and `notCsam` are child-safety review verdicts: what each triggers downstream is the
  // orchestrator owner's to confirm before any of them is sent from here.
  review: { ready: false, note: 'Waiting on the orchestrator owner: what each verdict triggers' },
};

export type BlobAction = keyof typeof BLOB_ACTIONS;

/**
 * The review verdicts offered here. `csam` is deliberately not one: confirming CSAM goes through the
 * child-safety report flow, not a button on a generation tile.
 */
export const REVIEW_VERDICTS = ['notCsam', 'flagged'] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];

export const REVIEW_VERDICT_LABELS: Record<ReviewVerdict, string> = {
  notCsam: 'Not CSAM',
  flagged: 'Flag',
};

export const isReviewVerdict = (v: unknown): v is ReviewVerdict =>
  (REVIEW_VERDICTS as readonly unknown[]).includes(v);

/** The body of `PUT /v1/manager/blobs/{id}/review`. */
export const reviewBody = (verdict: ReviewVerdict) => ({ verdict });

export const isRerateLevel = (v: unknown): v is OrchestratorNsfwLevel =>
  (ORCHESTRATOR_NSFW_LEVELS as readonly unknown[]).includes(v);

/** The body of `PUT /v1/manager/blobs/{id}/nsfw-level`. */
export const rerateBody = (nsfwLevel: OrchestratorNsfwLevel) => ({ nsfwLevel });

/** The body of `PATCH /v1/manager/blobs/{id}` that releases a ceiling block. */
export const RELEASE_BODY = { nsfwCeiling: null } as const;

/** A blob is held back by its inherited ceiling when its rating is above it (both blob metadata:
 *  `nsfw-level`, `nsfw-ceiling`). Release clears the ceiling. */
export const blockedByCeiling = (nsfwLevel: string | null, nsfwCeiling: string | null): boolean => {
  const ceiling = orchestratorNsfwSeverity(nsfwCeiling);
  return ceiling >= 0 && orchestratorNsfwSeverity(nsfwLevel) > ceiling;
};
