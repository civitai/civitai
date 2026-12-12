import { orchestratorNsfwSeverity } from '@civitai/shared/orchestrator-nsfw-level';

/**
 * The write actions on a withheld output, in ONE place so turning them on is a small change.
 *
 * Both are the orchestrator's manager blob routes, made with the moderator's own (exchanged) token so
 * the orchestrator can attribute them to the caller. The shapes below were read from the API's own
 * validation errors (no manager spec is published): `PATCH /v1/manager/blobs/{id}` takes
 * `UpdateBlobRequest { nsfwCeiling: NSFWLevel | null }`, and `PUT …/review` takes
 * `SetReviewRequest { verdict: BlobReviewVerdict }` with verdicts unreviewed, csam, notCsam, flagged.
 * No note field exists. Each action is off until its own `ready` is set.
 */
export const BLOB_ACTIONS: Record<'release' | 'review', { ready: boolean; note: string }> = {
  release: { ready: false, note: 'Waiting on a first live test' },
  // `flagged` and `notCsam` are child-safety review verdicts: what each triggers downstream is the
  // orchestrator owner's to confirm before any of them is sent from here.
  review: { ready: false, note: 'Waiting on the orchestrator owner: what each verdict triggers' },
};

export type BlobAction = keyof typeof BLOB_ACTIONS;

/** Changing an output's rating has no orchestrator route (`UpdateBlobRequest` has no level field). */
export const RERATE_NOTE = 'Needs orchestrator support';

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

/** The body of `PATCH /v1/manager/blobs/{id}` that releases a ceiling block. */
export const RELEASE_BODY = { nsfwCeiling: null } as const;

/** A blob is held back by its inherited ceiling when its rating is above it (both blob metadata:
 *  `nsfw-level`, `nsfw-ceiling`). Release clears the ceiling. */
export const blockedByCeiling = (nsfwLevel: string | null, nsfwCeiling: string | null): boolean => {
  const ceiling = orchestratorNsfwSeverity(nsfwCeiling);
  return ceiling >= 0 && orchestratorNsfwSeverity(nsfwLevel) > ceiling;
};
