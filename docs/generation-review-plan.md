# Generation review in Mods Studio, and disputing a block from the generator

**Status:** Step 0 approved by the mod team; (a) built on #11970 (originals shown, write actions off
behind their switches); (b) next, waiting on the product-owner answers

Plan v5. It updates v4 for the manager blob routes the orchestrator owner shipped in December 2026:
the original read, the re-rate, the ceiling release and the review verdict. It also records what is
still missing on the orchestrator side. v4 folded in two rounds of plan review.

## Goal

Moderators can open any generation request in Mods Studio (`apps/moderator`) and see its prompt,
settings and every output, blocked and unblocked, without the orchestration dashboard. They can change
an output's rating and so unlock it. A user who thinks a block is wrong disputes it from the generator.
Disputes land in a Mods Studio queue that shows the whole request. Re-rating releases the output under
the Buzz-type rules. An overturned dispute refunds the Buzz, and the user is told the outcome and the
reason.

**Done when**, on prod: a user disputes a blocked generation from the generator; a moderator sees it in
Mods Studio with every output of that request; and changing its rating there unlocks it under the
Buzz-type rules. The moderation lead checks it.

The work splits into three slices:

- **(a) Request view.** A moderator opens any request by id and sees all of its outputs.
- **(b) Dispute from the generator.** "Dispute this block" on a blocked output. It is capped per user
  per day, and a moderator can revoke it.
- **(c) Dispute queue and re-rating.** A moderator clears a dispute, and the user sees the output
  unlocked, or still blocked with the reason. An overturned dispute refunds the Buzz and tells the user
  why. The dispute path stays open for at least 6 months after a block.

## Existing systems

Searches run: `orchestrator`, `getManagerWorkflow`, `manager/workflows`, `blockedReason`,
`BLOCKED_REASONS`, `WithheldOutput`, `SubmitBlockedImagesForReviewButton`, `refundTransaction`,
`transactions.list`, `getPostedOutputs`, `UserRestriction`, `RatingReview`, `usageLimitDefs`,
`rateLimit(`, `withDistributedLock`, `createNotificationProcessor`, and `dispute`. These ran across
`src/`, `apps/moderator/src/`, `packages/civitai-db-schema/` and `node_modules/@civitai/orchestration-client`.
I also ran `git branch -a` and `gh pr list --search dispute`, and found no prior generation-dispute work.

| Part                                             | What already does some of it                                                                                                                                                                                                                                                                                                                                                                                                                               | Extend or new                                                           |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Read any workflow by id                          | `getManagerWorkflow` (`apps/moderator/src/lib/server/orchestrator.ts:116`), the manager API with Mods Studio's server-side client                                                                                                                                                                                                                                                                                                                          | Extend                                                                  |
| Normalise a workflow's outputs, blocked included | `readWorkflow` (`apps/moderator/src/lib/server/user-workflows.service.ts:365`), with `readBlob` (`:187`) keeping withheld outputs as `WithheldOutput` (`:109`) with their `blockedReason`                                                                                                                                                                                                                                                                  | Extend: add the request header fields (resources, settings, debit legs) |
| Open workflows by id                             | `getUserWorkflowsByIds` (`user-workflows.service.ts:557`) and the single-request `getUserWorkflowById` (`:602`) read the owner from the id (`workflow-id.ts`). `UserWorkflowCard.svelte` renders one workflow, including a link to the orchestration dashboard that the request view replaces for moderators                                                                                                                                               | Extend the endpoint and the card                                        |
| Serve an orchestrator blob to a moderator        | `probeOrchestratorBlob` / `fetchOrchestratorBlobContent` (`apps/moderator/src/lib/server/orchestrator.ts:171, 197`) and the route `src/routes/api/training-workflow-blob/[workflowId]/[index]/+server.ts`. Through the workflow's own url, a blocked blob redirects to the orchestrator's placeholder image. The main app's `preserveBlob` (`src/server/services/generator-evidence/preserve-blob.ts:87`) reports `blocked-unreadable` for the same reason | Reuse the route shape. Blocked originals come from item 1 (shipped)     |
| A withheld output's original and metadata        | `getBlobViews` / `resolveBlobOriginal` (`apps/moderator/src/lib/server/manager-blobs.ts`), on item 1's `GET /v1/manager/blobs/{id}`, streamed through `src/routes/api/generation-original/[workflowId]/[blobId]/+server.ts` with the shared `media-response.ts`                                                                                                                                                                                            | Built in (a)                                                            |
| Calls made as the moderator                      | `apps/moderator/src/lib/server/moderator-orchestrator.ts`: the moderator signs in to the orchestrator once, and the exchanged token reads the workflow and makes every blob write, so the orchestrator attributes the write to the caller                                                                                                                                                                                                                  | Built in (a)                                                            |
| Writes on a withheld output                      | `apps/moderator/src/lib/blob-actions.ts` (bodies, one switch per action in `BLOB_ACTIONS`), `src/lib/server/blob-actions.ts` (the calls), `src/lib/server/blob-action-requests.ts` (confirm, permission and re-checks), `routes/generation/[workflowId]/OutputActions.svelte`                                                                                                                                                                              | Built in (a), off. (c)'s overturn reuses the re-rate                    |
| A user's generations grid                        | `UserWorkflowsPanel.svelte`, served by `src/routes/api/user-workflows/[userId]/+server.ts:21`                                                                                                                                                                                                                                                                                                                                                              | Reuse, linked from the request view                                     |
| View and write permissions                       | `user.generations.view` (`apps/moderator/src/lib/permissions.ts:118`); `generation.output.moderate` (`:121`) for release, review and, until (c), re-rate                                                                                                                                                                                                                                                                                                   | Reuse                                                                   |
| Open-one-workflow page shape                     | `apps/moderator/src/routes/audit/training-data/workflow/[workflowId]/`                                                                                                                                                                                                                                                                                                                                                                                     | Copy the shape                                                          |
| Main-app moderator reads                         | `queryUserGeneratedImages` / `getWorkflowForModeration` (`src/server/routers/orchestrator.router.ts:861, 883`)                                                                                                                                                                                                                                                                                                                                             | Not used: Mods Studio already reads the orchestrator directly           |
| Who sees a blocked output                        | `BlobData` (`src/shared/orchestrator/workflow-data.ts:427`, block logic roughly `:460-495`) and `BLOCKED_REASONS` (`:64`)                                                                                                                                                                                                                                                                                                                                  | Reuse: a re-rate changes the inputs, and this decides the result        |
| Owner's yellow unlock                            | `assertUnlockReleasesOutput` / `assertUnlockAllowed` (`src/server/services/orchestrator/orchestration-new.service.ts:3306, 3363`)                                                                                                                                                                                                                                                                                                                          | Unchanged                                                               |
| Today's dispute path                             | `SubmitBlockedImagesForReviewButton` (`src/components/ImageGeneration/QueueItem.tsx:863`) links to an external form, and nothing in the repo reads those submissions. Blocked outputs show as "N Items Hidden" cards grouped by reason (`BlockedBlocks`, `:939`)                                                                                                                                                                                           | Replace behind the flag                                                 |
| Dispute state per output in the generator        | `getPostedOutputs` (`src/server/routers/orchestrator.router.ts:476`, read by `usePostedOutputIds`): an id-capped read kept out of the cached queue response                                                                                                                                                                                                                                                                                                | Copy the shape                                                          |
| Queue cache                                      | `bustQueriedWorkflowsCache` (`orchestration-new.service.ts:3664`)                                                                                                                                                                                                                                                                                                                                                                                          | Not needed if the dispute state stays out of the queue response         |
| What was charged                                 | `getOrchestratorWorkflowCharges` (`src/server/services/blocks/app-workflow-refund.data.ts:169`): `transactions.list[]` by colour, read with the system client                                                                                                                                                                                                                                                                                              | Reuse at resolve time                                                   |
| A mod refund of generation Buzz                  | `src/server/api-routes/mod/apps/refund-workflows.ts` (separate money permission, per-call cap `APP_REFUND_CAP_BUZZ`, rate limit, dry run by default) → `app-workflow-refund.service.ts` (per-leg refund in its own colour, distributed lock, notification)                                                                                                                                                                                                 | Copy the guards. The refund primitive differs; see slice (c)            |
| Credit from the bank                             | `createBuzzTransaction` (`src/server/services/buzz.service.ts:722`), idempotent on a deterministic `externalTransactionId`                                                                                                                                                                                                                                                                                                                                 | Reuse                                                                   |
| Triage queue layout                              | `docs/moderator-app/triage-layout.md`, `apps/moderator/src/lib/components/triage/`. Generator Restrictions (`src/routes/audit/generator-restrictions/`, `src/lib/server/restriction-queue.ts`) is already generation-related and resolves Upheld/Overturned with a reason                                                                                                                                                                                  | Copy                                                                    |
| Rating disputes                                  | `RatingReview` (`schema.full.prisma:2556`), `@civitai/shared/rating-review`, and `apps/moderator/src/routes/ratings/` (`rating-dispute-queue.ts`). The owner suggests a level and a moderator applies one, with type tabs and notifications                                                                                                                                                                                                                | Weighed below. Reuse its decision form and level chips                  |
| Appeals                                          | `Appeal` (`schema.full.prisma:8661`): reason, message, internal notes, `buzzTransactionId`, `context`, keyed on the `EntityType` enum and an `Int` id, with one Pending per entity                                                                                                                                                                                                                                                                         | Weighed below                                                           |
| Rating control                                   | `apps/moderator/src/routes/images/ratings/+page.svelte:64-115`                                                                                                                                                                                                                                                                                                                                                                                             | Reuse                                                                   |
| User restriction                                 | `UserRestriction` (`schema.full.prisma:11048`) is the generation **mute** queue. Pending means muted, and some readers don't filter by type                                                                                                                                                                                                                                                                                                                | **Not reused for revocation** (see slice (b))                           |
| Daily cap                                        | `usageLimitDefs` (`src/shared/constants/usage-limits.ts:148`), with `utc-day` windows and no-deploy overrides                                                                                                                                                                                                                                                                                                                                              | Extend: one entry                                                       |
| Per-user atomic section                          | `withDistributedLock` (`src/server/utils/distributed-lock.ts:121`)                                                                                                                                                                                                                                                                                                                                                                                         | Reuse                                                                   |
| Outcome notification                             | `generation-restriction-upheld`/`-overturned` (`src/server/notifications/generation-mute.notifications.ts`)                                                                                                                                                                                                                                                                                                                                                | Copy                                                                    |
| Copy an output before it expires                 | `preserveBlob` (`preserve-blob.ts:87`), used for generator evidence. It can now read a withheld original through item 1, but is not wired to it                                                                                                                                                                                                                                                                                                            | Candidate for retention option (b)                                      |
| Retention                                        | Generator creations are kept 30 days (`src/components/ImageGeneration/Queue.tsx:90`)                                                                                                                                                                                                                                                                                                                                                                       | Conflicts with the 6-month window (open question 1)                     |

## Who sees a blocked output today, and what a re-rate changes

A re-rate does not unblock anything directly. It changes the output's rating, and the existing
`BlobData` logic then decides what the owner sees. That logic keys on the **domain being viewed** and the
workflow's `allowMatureContent`. It does not key on the Buzz colour that paid. On the green site, a
generation pays blue then green and is submitted with `allowMatureContent: false`
(`orchestrator.router.ts:154`). On civitai.red, it pays blue then yellow. The orchestrator is described
as setting `allowMatureContent: false` at charge time when blue pays for a non-member. That comes from a
code comment (`src/server/services/blocks/block-output-restriction.ts:22-31`) and is not verified here;
the row that depends on it is confirmed with the orchestrator owner (question 11).

| Paid with (where made)                   | Viewed on                                      | Re-rated to PG/PG-13 | Re-rated R or above                                         |
| ---------------------------------------- | ---------------------------------------------- | -------------------- | ----------------------------------------------------------- |
| green (green site)                       | green site                                     | shown                | blocked ("not available on this site")                      |
| green (green site)                       | civitai.red                                    | shown                | "unlock with yellow Buzz"                                   |
| blue, non-member (unverified, see above) | either                                         | shown                | green site: blocked. civitai.red: "unlock with yellow Buzz" |
| blue, member, or yellow                  | civitai.red                                    | shown                | shown                                                       |
| any                                      | any, with a workflow cap or private generation | shown up to the cap  | blocked (cap)                                               |

The rule as asked is that green-Buzz generations rated above the green limit stay blocked. The first row
already does this. The second row lets a green-paid output become unlockable on civitai.red for yellow
Buzz. Whether that is acceptable is open question 5. Each row becomes a test in slice (c).

**One rule, one place.** Today the rule lives in `BlobData`, and the yellow unlock reasons about it again
in `assertUnlockReleasesOutput`. The queue's "what the user will get" preview must not become a third
copy. This consolidation is a refactor that came out of plan review, not from the request. Slice (c)
moves the decision into one predicate in `packages/civitai-shared`:
`outputVisibility({ nsfwLevel, blockedReason, domain, allowMatureContent, cap, paidColours })`. It is
imported by `BlobData`, by the unlock check, and by the Mods Studio preview. `paidColours` is only read if
the answer to open question 5 is that green-paid outputs stay blocked everywhere.

**What can be disputed:** any block that depends on the output's rating (`MatureContent`, `NsfwLevel`,
`siteRestricted`, `canUpgrade`, `nsfwCapped`, `privateGen`, and so on), because the user's claim is "the
rating is wrong" and a lower rating lifts it. **Excluded:** child-safety categories. They are not shown,
proxied or disputable in this flow, and stay on the existing CSAM review path (open question 4).
`membershipRequired` and `pendingRating` are excluded too: the first is not about the rating, and the
second is not final yet.

## Orchestrator routes: shipped, and still open

The orchestrator owner added items 1 and 2 and the two extra writes below. Item 3 is still to confirm.
Item 4 is a product decision they cost. No manager API spec is published; the write bodies were read
from the routes' own validation errors.

1. **A withheld output's original for moderators. Shipped** as `GET /v1/manager/blobs/{id}`, called with
   Mods Studio's own credential. It returns the blob's metadata (`nsfw-level`, `nsfw-ceiling`,
   `blocked-reason`, `review`, `nsfw-level-rated-by`, `Content-Type`, scan results) and a presigned `url`
   that lasts 15 minutes. The `url` is null for a moderation-blocked or CSAM-reviewed blob, and Mods
   Studio never asks for a prohibited block. The page carries only a status per output (original,
   withheld, gone, unreadable). The image streams through `/api/generation-original/…`, which re-reads
   the workflow as the moderator, resolves a fresh link per view, sends it `private, no-store`, and logs
   who looked.
2. **A write that re-rates one output. Shipped** as `PUT /v1/manager/blobs/{id}/nsfw-level`
   (`{ nsfwLevel }`, lowercase). It records the calling moderator as `nsfw-level-rated-by`, keeps the hand
   rating across rescans, and treats the same level sent twice as a no-op. It leaves child-safety blocks,
   the ceiling and the request's other outputs alone. A link the orchestrator cached for the old rating
   stays, so the caller re-reads the workflow afterwards. The request view's rating picker calls it.
3. **`transactions` on the moderator's workflow read. To confirm.** `readWorkflow` reads them when
   present and shows the charges as unknown when not. The App Block refund already reads them with the
   system client, which is what (c)'s resolve step uses.
4. **Retention.** Workflows and blobs expire after about 30 days, but the dispute window is 6 months.
   Keeping only already-disputed outputs would **narrow** (c)'s condition: a block nobody disputed in its
   first 30 days could never be disputed. So the real choice is between (a) keeping every blocked output
   (and its workflow record) for 6 months, and (b) copying an output when it is disputed, with
   `preserveBlob` reading the original through item 1, and the product owner narrowing the window to
   match. See open question 1. Volume of blocked outputs per day by reason is **unmeasured**. That number
   sets the cost of item 4, the cap, and queue depth.

**Also shipped, used by the request view only:**

- **Release a ceiling block:** `PATCH /v1/manager/blobs/{id}` with `{ nsfwCeiling: null }`. An output is
  held by its ceiling when its `nsfw-level` is above its inherited `nsfw-ceiling`. A dispute overturn
  does not use it: clearing a ceiling lifts the cap for that output whatever Buzz paid, so the overturn
  re-rates instead (open question 13).
- **Record a review verdict:** `PUT /v1/manager/blobs/{id}/review` with
  `{ verdict: unreviewed | csam | notCsam | flagged }`, no note. These are child-safety verdicts. The
  request view offers only Not CSAM and Flag, and stays off until the orchestrator owner confirms what
  each verdict triggers. They are never sent in a test.

All three writes are made with the moderator's exchanged token, behind a confirm and
`generation.output.moderate` (re-rate moves to its own permission in (c), see Permissions). Each has
its own switch in `BLOB_ACTIONS`: Release and re-rate are off until a first live test, Review until
question 13 is answered.

**Still missing on the orchestrator side:**

- **No per-request `MatureContent` reason in the workflow JSON.** It can be derived: in read-only
  checks, a request with `allowMatureContent: false` and an output rated X is blocked as mature content,
  and PG/PG-13 outputs are served. Asked as part of question 11.
- **No original for a moderation-blocked output.** Such an output shows as withheld in the request view,
  so a moderator rules on it from its metadata alone.
- **Whether a hand rating feeds back to the classifier.** The moderation lead asked; still open.

## Slice (a): request view

As built on #11970:

- **Routes:** `/generation/[workflowId]`, and a lookup box at `/generation` that takes a workflow id or
  any link carrying one. One `NAVIGATION` entry, "Generation Requests", grants both. Viewing also needs
  `user.generations.view`.
- **Reading:** the page load reads the workflow once, as the signed-in moderator, through the owner's
  own listing (`getUserWorkflowById`, the owner taken from the id). A moderator without an orchestrator
  sign-in is sent to sign in. `readWorkflow` also returns:
  - the scalar params as settings (capped);
  - the charges per Buzz account, with refunds already credited shown apart. These are null when the
    read carries no transactions;
  - each output's `blockedReason` and scanner rating.
- **Owner:** the name and ban/mute/deleted state come from the main database.
- **Blocked outputs:**
  - An output the orchestrator withheld reaches the page without a url. Its original is asked for
    through item 1 with Mods Studio's own credential, and shown through the
    `/api/generation-original` proxy when there is one.
  - A prohibited block is never asked for, and the proxy checks the reason before and after the read,
    so child-safety outputs are never loaded. Withheld, gone and unreadable outputs render as labelled
    placeholders with their reason and rating.
  - Shown outputs use the orchestrator's signed urls, as the per-account history already does.
- **Writes, each off behind its own switch:** a rating picker (item 2), Release when the ceiling holds
  the output back, and the review verdicts. Each needs `generation.output.moderate` for now, re-checks
  the output on the server before the write, and reloads the page afterwards. "Rated by" names the moderator in
  `nsfw-level-rated-by`.
- **Card link:** the per-account history card links each workflow id to this view, for moderators who
  can open it. It replaces the orchestration-dashboard link.

**Not in (a):** the user's disputes and the queue.

**Closes when** a moderator on prod sees the original of every withheld output that item 1 serves, and
the re-rate has passed its first live test on an output the operator owns. Until then (a) is open, even
once its code has merged.

## Slice (b): dispute a block from the generator

**Unit:** one dispute per request. It covers that request's disputable blocked outputs. The user cannot
see a blocked output, so they dispute the hidden group shown on the "N Items Hidden" card. Moderators
still rule per output. One dispute counts once against the cap.

**Why a new table, after weighing the two existing stores:**

- `RatingReview` is the closest shape (owner suggests, moderator applies). But every rating-dispute query
  hydrates the subject by joining an `Int` `entityId` to a site table in raw SQL
  (`apps/moderator/src/lib/server/rating-reviews.service.ts`, `rating-dispute-queue.ts`). A generation
  output has no site row, has a string id, and comes in a group. It also needs a refund and revocation,
  which `RatingReview` lacks. It does have a daily cap, `rating-disputes.daily`, and the new cap sits
  beside it. Extending it would put a nullable key and a special case in every existing query of a live
  queue.
- `Appeal` has the refund and message columns, but it appeals a site moderation action on an
  `EntityType` enum row. Adding a value is an enum migration, and its one-Pending-per-entity rule is per
  output, not per request.
- So the dispute gets its own small table, and reuses `RatingReview`'s decision form, level chips and
  notification style. Whether the queue is its own page or a "Generator" tab in Rating Disputes is open
  question 10.

**Table `GenerationDispute`** (main Postgres):

- `id`, `userId`, `workflowId`, `outputIds` (the disputed outputs), and each output's `blockedReason`
  and `nsfwLevel` at filing (for display only);
- `userNote`: optional, length-capped, sanitised. It is proposed in the mock-ups and confirmed in their
  review (question 7);
- `status`: `Pending` | `Upheld` | `Overturned`;
- `rulings` (per output: applied level, re-rate done at, refund external ids);
- `resolvedBy`, `resolvedAt`, `resolvedReason` (from a fixed list), `settledAt`, `createdAt`.

Indexes: unique `(workflowId)` (one dispute per request, ever), `(userId, createdAt)` for the cap, and
`(status, createdAt)` for the queue.

**Filing (tRPC `protectedProcedure`, flag-checked on the server):**

1. Read the workflow with the user's own token. This proves ownership and gives the current reasons.
2. Refuse if no output is disputable, the request already has a dispute, or the user's dispute right is
   revoked.
3. Under `withDistributedLock` keyed on the user, count today's rows (every status) against a new entry,
   `generation-disputes.daily`. It goes beside `rating-disputes.daily`
   (`src/shared/constants/site-usage-limits.ts:736`), in the same shape (`area: 'reports'`,
   `countedBy: 'owner'`, `reportsCounts: true`), so `/api/v1/me/limits` lists it and it can be tuned
   without a deploy. Insert only if under the cap. It is separate from the rating-dispute cap because the
   two cost different moderator time and are tuned apart.

**Dispute state in the generator:** a separate id-capped read shaped like `getPostedOutputs`, scoped to
`userId` and the visible workflow ids. It reads the replica through
`getKyselyWithoutLag('userGenerationDisputes', userId)` (a new `LaggingType`), and filing calls
`preventReplicationLag` for the same key, exactly as `getPostedOutputs` does. It stays outside the cached
queue response, so a just-filed dispute is never offered again. It is flag-checked on the server and
returns nothing when the flag is off.

**Revocation:** stored on the user's `meta` as `generationDisputes: { revokedAt, revokedBy }` (a duration
is added only if the mod team asks for one, question 8). The write merges into `meta` in SQL
(`asJsonbObjectSql(meta) || …`, as `user.service.ts` does), never read-modify-write. Each change gets a
ModActivity row. It is set from the queue or from the user's page in Mods Studio
under its own permission. It is not a `UserRestriction`, because that table is the mute queue.

**What the user sees on the "N Items Hidden" card:**

- blocked, with "Dispute this block" and today's remaining disputes (proposed in the mock-ups, question
  7);
- pending;
- overturned (released or still blocked under the Buzz rule, with the refund shown);
- upheld, with the reason;
- at cap or revoked, with the action disabled and the reason why.

## Slice (c): dispute queue and re-rating

**Queue route:** `/generation/disputes`, a `TriageShell` page per `docs/moderator-app/triage-layout.md`,
modelled on Generator Restrictions.

- Filters: status, age, and block reason. Buzz-colour and repeat-disputer filters wait until the mod
  team asks for them in the mock-up review.
- The open item embeds (a)'s view, with the disputed outputs first and the user's note beside them.

**Re-rating outside disputes:** the product owner asked that moderators can change ratings and unlock
generations in general. The rating control is already built on (a)'s request view, off behind
`BLOB_ACTIONS.rerate`; (c) does not rebuild it. Whether a re-rate outside a dispute refunds anything is
open question 2.

**Audit:** every re-rate, in or out of a dispute, and every Uphold or Overturn writes a ModActivity row
with the moderator, workflow id, output id, old and new level, and the dispute id or none. The
orchestrator records only the latest rater (`nsfw-level-rated-by`, read through item 1), with no old
level and no dispute, so this row is the trail. The brakes for re-rating outside disputes are
`BLOB_ACTIONS.rerate` and un-ticking `generation.output.rerate` on `/admin`, because the Flipt flag
covers only the dispute paths.

**Overturn:** the moderator picks the correct level for each disputed output. Before submitting, the
moderator sees what the user will get, from the case table above. Steps, in order, all retry-safe:

1. Mods Studio records the ruling on the row (`rulings`, `resolvedBy`, `resolvedReason`), with `status`
   still `Pending` and `settledAt` null.
2. Mods Studio calls `PUT /v1/manager/blobs/{id}/nsfw-level` (item 2) for each output, with the
   moderator's exchanged token, through the existing `rerateBlob`. The route is idempotent, and each
   success is stamped in `rulings`. Mods Studio re-reads the workflow afterwards, because the
   orchestrator keeps the link it cached for the old rating. A re-rate does not clear the ceiling: an
   output re-rated to a level still above its `nsfw-ceiling` stays blocked, and the preview says so.
3. Mods Studio calls `POST /api/mod/generation-dispute/resolve` (`callModEndpoint`). The main app then:
   - re-reads the charges with `getOrchestratorWorkflowCharges`, net of `credit` entries;
   - credits the refund (rule below);
   - sends the notification (deduped by key);
   - sets `status = Overturned` and `settledAt`.

If step 2 or 3 fails, the row stays Pending with a ruling recorded. The queue shows "re-rated, refund
pending" with a Retry action. Retry repeats steps 2 and 3 and cannot double-pay. A 429 or timeout from
the orchestrator is shown as such, never as success.

**Uphold:** requires a reason from a fixed list. The note is optional and internal only. The endpoint
notifies the user with that reason and sets `status = Upheld`. Nothing else moves.

**Refund rule (overturn only), pending open question 2:** credit each overturned output's share of the
request's cost, in the colour(s) it was paid. Use a bank → user `createBuzzTransaction` per colour, with
`externalTransactionId = generation-dispute:<workflowId>:<outputId>:<colour>`. The key is per output, not
per dispute, so no path pays an output twice. Amounts come from the resolve-time re-read and never from
the filing snapshot. Guards are copied from the App Block refund:

- a separate money permission (`generation.dispute.refund` on the main-app endpoint);
- a per-moderator rate limit, which is what bounds throughput (a per-output share can never exceed the
  request's total debit). If question 2 picks whole-request refunds, a large-amount permission like
  `APP_REFUND_CAP_BUZZ` is added.

**Permissions** (Mods Studio, held by nobody until ticked on `/admin`):

- page grants for the request view and the queue;
- `generation.dispute.refund` (also checked by the main-app endpoint, which sees the moderator's own
  session through `callModEndpoint`);
- `generation.output.rerate`, new: the re-rate action moves from `generation.output.moderate` to it
  before `BLOB_ACTIONS.rerate` is turned on. `generation.output.moderate` also grants the child-safety
  review verdicts (`notCsam`, `flagged`), so a dispute resolver must not need it, and re-rating must be
  stoppable without also stopping Release and Review. Checked on Mods Studio's server before the
  orchestrator write;
- `generation.dispute.resolve`;
- `generation.dispute.revoke`.

**Notifications:** new `generation-dispute-overturned` / `-upheld` types, copying
`generation-mute.notifications.ts`, with a fixed reason sentence and a link to the generator.

**Prod read-back (owner: the builder, daily for the first two weeks):** for every Overturned row, the
sum of its credits on the ledger by external-id prefix must not exceed its debit legs. Any row that
fails is shown on the queue's settling tab.

## Acceptance checks (each can fail)

- Filing the cap + 1th dispute in a UTC day is refused, and two concurrent filings at cap − 1 let only one
  through.
- A revoked user's filing is refused, and the disabled action shows the reason.
- A dispute on a child-safety block, or on a request that already has a dispute, is refused.
- Running resolve twice, and retrying after a forced failure at step 3, credits exactly once per output
  and colour.
- One test per row of the case table: the owner's view after a re-rate matches the row.
- Without `generation.output.rerate`, the re-rate action is refused server-side, even with the page
  grant and `generation.output.moderate`.
- Every re-rate and ruling leaves exactly one ModActivity row, and a re-rate whose orchestrator call
  fails leaves a row marked failed, not succeeded.
- A just-filed dispute is not offered again on the next queue render.

## Open questions

For the product owner:

1. **Retention versus the 6-month window.** Keep every blocked output for 6 months (cost unmeasured), or
   narrow the window? And where does a user find a block older than 30 days to dispute it?
2. **Refund amount.** Should it be the output's share or the whole request? Should it be paid even when
   the re-rated output stays blocked under the Buzz rule? Does a re-rate outside a dispute refund?
3. **The daily cap.** What number, and should it vary by membership tier?
4. **Child-safety blocks.** Confirm they are excluded from disputes and never rendered in the request
   view.
5. **Green-paid outputs on civitai.red.** Is "unlock with yellow on civitai.red" (case table, row 2)
   acceptable, or must they stay blocked everywhere (an orchestrator change)?
6. **Who turns things on in prod.** Who switches on the flag and the page grants, and when?

For the mod team (mock-up review):

7. Is the request view enough to rule? Which queue filters matter?
8. Should revocation be timed or permanent, and should the user be told?
9. What is the fixed list of uphold reasons?
10. Should one dispute cover a request's hidden outputs as a group? And should the queue be its own
    page, or a "Generator" tab in Rating Disputes?

For the orchestrator owner (items 1 and 2 shipped):

11. Item 3: does the moderator's workflow read carry `transactions`? Can the workflow JSON carry a
    per-request `MatureContent` reason instead of Mods Studio deriving it? Does blue Buzz from a
    non-member set `allowMatureContent: false` at charge time? Is a hand rating fed back to the
    classifier (the moderation lead asked)?
12. Item 4: which retention option is feasible, and at what cost?
13. What does each review verdict (`notCsam`, `flagged`) trigger downstream? Until answered, Review
    stays off. And is clearing a ceiling (Release) ever right for a disputed output, or only re-rating?

## How it ships

**One PR for the whole project.** (a), (b) and (c) land in it in that order, as successive groups of commits,
each behind its own switch. Nothing turns on for moderators or users until that switch is turned on.

0. **Mock-up review (gate, done).** The mod team reviewed the clickable mock-ups before any code.
1. **(a) The request view.** Read-only, behind the "Generation Requests" page grant. Brake: un-tick the
   grant on `/admin`. Item 1 has landed and withheld outputs show their originals; the writes are in,
   each off behind its `BLOB_ACTIONS` switch. It closes on the condition in slice (a).
2. **(b) Dispute from the generator.** Its code is added only once these are settled: open questions 1–6
   for the product owner (retention, refund amount, cap, child-safety exclusion, green-paid outputs on
   civitai.red, who switches it on), and the mod-team answers from the mock-up review. It adds:

   - the table and migration, applied by hand to each environment **before** the release tag that carries
     the code;
   - the filing procedure, the dispute-state read, the cap entry and the generator UI.

   **Brake:** a Flipt flag, `generationBlockDisputes`, read on the server by the filing procedure and the
   dispute-state read, and by the generator UI. Its targeting rules are off for everyone; `enabled`
   alone is not relied on as a switch. **The flag stays off in prod until (c) is in and the re-rate
   (item 2, live) has passed its first live test**, so no dispute is filed that nobody can rule on.

3. **(c) Queue and re-rating.** Orchestrator item 2 (the re-rate write) exists, so its code waits only on
   the refund rule (open question 2). It adds the queue, the resolve endpoint, refunds, notifications,
   ModActivity and the dispute permissions, and reuses the request view's re-rate. Its pages and permissions
   are held by nobody until ticked on `/admin`.

**Removal condition for the flag:** the flag and the generator's external-form link are deleted once the
moderation lead has checked the goal on prod. That removal is filed as a task when (b) lands.

**Reverting (b) or (c):** turn the flag off first. Keep the queue page up until every Pending dispute is
settled.
