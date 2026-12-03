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
cap; spend is counted by the same reader as the runner ledger (`readOfflineCapUsed`). A delegate
submit makes one orchestrator attempt, so each call can create at most the one workflow it returns.

An attempt's count drops below its reservation only when the reconcile job reads that attempt's own
workflow, finds it ended, and records its charge: the larger of the workflow's cost and its net
Buzz movement (debits minus credits), so a canceled or partly run workflow never settles below what
moved. Nothing else releases a reservation: not a retry, not an age, not another attempt's success.

A `reserved` row whose submit never moved it becomes `unknown` after 30 minutes, and an ambiguous
submit failure (including a 408) leaves the attempt `unknown` with its external id. An `unknown`
attempt keeps counting its full reservation (over-counting, never under-counting) for the rest of
its cap period, unless it is resolved by hand sooner: the App Blocks owner looks up the user's
workflows for its external id and moves it to `submitted` (the reconciler then settles it) or
`refunded`. It alarms once it is an hour old and every five hours after, until it is older than the
longest cap period and counts against nothing. A same-key retry gets no credit for it
and is refused `cap` while it holds the headroom. Two attempts that get back the same workflow id
(a retry the orchestrator deduped) both count it, and an alarm asks for the duplicate to be
resolved by hand.
