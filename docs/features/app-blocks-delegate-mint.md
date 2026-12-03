# App Blocks: delegate mint

Lets an agent with no browser act inside exactly one App Block for a user. Ships dark behind the
`block-delegate-mint` Flipt flag.

## Flow

1. A Civitai-owned OAuth client is bound to one app block (`block_delegate_bindings`). The client
   has the shape of a recipe-runner client (`isRunnerClient`) but a client bound as both a runner
   and a delegate gets nothing beyond UserRead, so one consent's offline cap is never metered by
   two ledgers.
2. The user consents on the auth hub, with an offline grant and a Buzz cap per period. The
   access token carries exactly `BlockDelegate | UserRead`. The app's own spend consent is the one
   the user gives when they use the app on civitai.com (the App Block consent prompt): the delegate
   path never creates or widens it, and without it the mint refuses `app_consent`.
3. The agent calls `POST /api/v1/block-tokens` with `{ "delegate": {} }`. The app is never named in
   the body; it comes from the binding. The mint shares its admission (rate limits, exact scope,
   restricted users, flags) with the runner mint (`offline-mint-admission.ts`).
4. The block token reaches only the seams that admit delegate tokens, and each re-checks the grant
   per request (`checkDelegateGrantLive`): the flag, the binding and the consent. Cap headroom is
   checked when a submit reserves its attempt, under the consent row lock.

## Spend

Every delegate submit reserves a row in `block_delegate_attempts` against the consent's offline
cap; spend is counted by the same reader as the runner ledger (`readOfflineCapUsed`). The
reconcile job settles `submitted` rows to the workflow's actual charge.

A `reserved` row whose submit never moved it becomes `unknown` after 30 minutes: the submit may
have reached the orchestrator, so it is refunded only as below. An `unknown` row keeps
counting its full reservation against the cap (over-counting, never under-counting). An ambiguous
submit failure also leaves the attempt `unknown`, with its external id. The submit requires an
idempotency key and the orchestrator dedupes on it, but that dedupe is not verified atomic against a
first submit still in flight, so a same-key retry is trusted to be the same workflow only once the
`unknown` attempt is ten minutes old. A retry reserved from then on may use the headroom that attempt
holds while it is still inside the cap's period, and once the retry is submitted the `unknown` attempt
is refunded (by the sweep, if the submit could not), so the one workflow is counted once. A retry
inside the ten minutes may be a second workflow, so both keep counting. Two attempts recorded with the same workflow id keep only the older. An
`unknown` attempt nothing retries alarms once it is an hour old and every six hours after, and is resolved by hand.
