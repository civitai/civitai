/**
 * A pending request whose review build PASSED (the build gate,
 * `~/shared/constants/app-review-build-gate`), for approve fixtures. Spread into the request row
 * `approveRequest` reads; without it the gate refuses the approve before anything else runs.
 *
 * `deployState` is left to the fixture: the verification rides on the detail alone, so a row with
 * no preview (`deployState: null`) stays verified and triggers no preview teardown.
 */
export const VERIFIED_REVIEW_BUILD_SHA = 'f'.repeat(40);

export const VERIFIED_REVIEW_BUILD = {
  deployDetail: JSON.stringify({
    verifiedSha: VERIFIED_REVIEW_BUILD_SHA,
    verifiedAt: '2026-11-30T00:00:00.000Z',
  }),
} as const;
