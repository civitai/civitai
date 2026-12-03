# App Blocks: delegate mint

Lets an agent with no browser act inside exactly one App Block for a user. Ships dark behind the
`block-delegate-mint` Flipt flag.

## Flow

1. A Civitai-owned OAuth client is bound to one app block (`block_delegate_bindings`). The client
   has the shape of a recipe-runner client (`isRunnerClient`) but a client bound as both a runner
   and a delegate gets nothing beyond UserRead, so one consent's offline cap is never metered by
   two ledgers.
2. The user consents once on the auth hub, with an offline grant and a Buzz cap per period. The
   access token carries exactly `BlockDelegate | UserRead`.
3. The agent calls `POST /api/v1/block-tokens` with `{ "delegate": {} }`. The app is never named in
   the body; it comes from the binding. The mint shares its admission (rate limits, exact scope,
   restricted users, flags) with the runner mint (`offline-mint-admission.ts`).
4. The block token reaches only the seams that admit delegate tokens, and each re-checks the grant
   per request (`checkDelegateGrantLive`): binding, app block, consent and cap headroom.

## Spend

Every delegate submit reserves a row in `block_delegate_attempts` against the consent's offline
cap; spend is counted by the same reader as the runner ledger (`readOfflineCapUsed`). The
reconcile job settles `submitted` rows to the workflow's actual charge.

A `reserved` row whose submit never moved it becomes `unknown` after 30 minutes: the submit may
have reached the orchestrator, so it is never refunded automatically. An `unknown` row keeps
counting its full reservation against the cap (over-counting, never under-counting). An ambiguous
submit failure also leaves the attempt `unknown`, with its external id. The submit requires an
idempotency key and the orchestrator dedupes on it, so the agent retries with the same key: when the
retry is submitted, the earlier `unknown` attempts under that external id are refunded and the one
workflow is counted once. An `unknown` attempt nothing retries alarms once it is an hour old and
every six hours after, and is resolved by hand.
