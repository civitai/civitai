# Generation review in Mods Studio, and disputing a block from the generator

**Status:** (a), (b) and (c) built on the project's one PR: re-rating and refunds (so Overturn) are on
after their live tests, release and review verdicts stay off behind their switches, and filing is
behind a moderators-only flag. The defaults below are one-line changes for the
product owner's open answers.

Plan v5. v4 folded in two rounds of plan review. v5 rebuilds (b) and (c) on what (a) shipped (the
request view, the moderator re-rate through the orchestrator, the whole-request refund, and the
per-output history), and replaces the open questions that block building with defaults, each held in
one place so an answer is a one-line change.

## Goal

Moderators can open any generation request in Mods Studio (`apps/moderator`) and see its prompt,
settings and every output, blocked and unblocked, without the orchestration dashboard. They can change
an output's rating and so unlock it. A user who thinks a block is wrong disputes it from the generator.
Disputes land in a Mods Studio queue that shows the whole request. Re-rating releases the output under
the Buzz-type rules. An overturned dispute refunds the Buzz, and the user is told the outcome and the
reason.

**Done when**, on prod (the closing conditions of (b) and (c)):

- a user files a dispute from the generator; the daily cap holds; a revoked user cannot file;
- a moderator clears it in Mods Studio with the whole request in view, and the user sees the output
  unlocked, or still blocked with the reason (green-paid outputs above the green limit stay blocked);
- an overturned dispute credits back the Buzz, and the user receives the outcome with a reason, upheld
  or overturned;
- the dispute path stays open for as long as the request exists: the policy's 6 months, capped by the
  orchestrator's 30-day retention, so 30 days today.

The project lead checks (b); the moderation lead checks (c).

The work splits into three slices:

- **(a) Request view.** A moderator opens any request by id and sees all of its outputs.
- **(b) Dispute from the generator.** "Dispute this block" on a blocked output. It is capped per user
  per day, and a moderator can revoke it.
- **(c) Dispute queue and re-rating.** A moderator clears a dispute, and the user sees the output
  unlocked, or still blocked with the reason. An overturned dispute refunds the Buzz and tells the user
  why. The dispute path stays open for the policy's 6 months, capped by the orchestrator's 30-day
  retention.

## Defaults

Each is one constant or config entry, named here, so an answer changes one line. The policy owner
approved the cap, the child-safety exclusion, the whole-request refund, the 30-day revocation, the
green-paid rule and the 6-month window (capped by orchestrator retention) as written.

| Decision                | Default                                                                                                                                                                                                                                                                                                                                                                                           | Where it lives                                                                                                                                                                                                |
| ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Daily cap               | 3 filed disputes per user, rolling 24 hours; a refused filing does not count                                                                                                                                                                                                                                                                                                                      | `generation-disputes.daily` in `src/shared/constants/site-usage-limits.ts`, spread into `usageLimitDefs` (tunable without a deploy), enforced by `rateLimit(usageLimits(...), …, { onlyCountSuccess: true })` |
| Attempt limit           | 30 filing attempts per user per hour, refused or not, so the allow-list and window cannot be probed for free (a decision added in build)                                                                                                                                                                                                                                                          | `generation-disputes.attempts-hourly`, beside the daily cap, enforced by `rateLimit(usageLimits(...))` before it                                                                                              |
| What can be disputed    | An allow-list of rating-driven blocks: `MatureContent`, `NsfwLevel`/`NSFWLevel`, `siteRestricted`, `canUpgrade`, `nsfwCapped`, `privateGen`. Anything else is not (child-safety, `tos`, `membershipRequired`, `pendingRating`, any new code), and a request with ANY child-safety block cannot be disputed at all                                                                                 | `DISPUTABLE_BLOCKED_REASONS` and `disputableOutputs` in `packages/civitai-shared/src/generation-dispute.ts`                                                                                                   |
| One dispute per request | Ever (moderation's recommendation)                                                                                                                                                                                                                                                                                                                                                                | the unique index on `GenerationDispute.workflowId`                                                                                                                                                            |
| Refund cap              | Off. Moderation recommends 5,000 Buzz per refund; when the policy owner decides, setting the constant turns it on, and an overturn above it by a moderator without the large-refund permission is refused (the dispute stays Pending for one who has it), never closed without its refund                                                                                                         | `GENERATION_DISPUTE_REFUND_CAP_BUZZ` in `packages/civitai-shared/src/generation-dispute.ts` (null = off)                                                                                                      |
| Dispute window          | 6 months by policy, capped by the orchestrator's retention of 30 days (confirmed by the project lead), so 30 days from the request's creation                                                                                                                                                                                                                                                     | `GENERATION_DISPUTE_WINDOW_DAYS` in the same file, from `ORCHESTRATOR_RETENTION_DAYS` in `packages/civitai-shared/src/orchestrator-retention.ts`                                                              |
| Overturn refund         | The whole request by default; or the released outputs' share, a set amount, or none (with a reason kept in the history). Each account gets its part back as a ledger credit; never more than is left; paid even when an output stays blocked under the green rule; none when the request cannot be refunded (nothing charged, fund-paid, part credited by the orchestrator), and the user is told | `refundWorkflow` (`apps/moderator/src/lib/server/workflow-refund.ts`)                                                                                                                                         |
| Revoking                | A moderator turns a user's disputes off for 30 days                                                                                                                                                                                                                                                                                                                                               | `GENERATION_DISPUTE_REVOKE_DAYS`, and the one check both apps read, `generationDisputeRevocation(meta, now)`, in the shared file (the `participation-ban.ts` shape)                                           |
| Green-paid outputs      | Re-rated R or above, they stay blocked, and the reason is shown                                                                                                                                                                                                                                                                                                                                   | the orchestrator's own `MatureContent` rule; what the owner sees, by the one shared `ratingBlock` rule (see "Who decides")                                                                                    |
| Who sees it             | Everything user-facing behind a new Flipt flag, created disabled in Flipt before the release, then targeted at moderators only                                                                                                                                                                                                                                                                    | `generationBlockDisputes` (`availability: ['mod']`, Flipt key `generation-block-disputes`, so the fallback with Flipt down is moderators only) in `src/server/services/feature-flags.service.ts`              |
| Uphold and overturn     | Never the orchestrator's review verdicts (`flagged`, `notCsam`): those are child-safety verdicts                                                                                                                                                                                                                                                                                                  | an Overturn is a re-rate plus the refund; an Uphold writes nothing to the orchestrator                                                                                                                        |

## Existing systems

Searches run: `orchestrator`, `getManagerWorkflow`, `manager/workflows`, `blockedReason`,
`BLOCKED_REASONS`, `WithheldOutput`, `SubmitBlockedImagesForReviewButton`, `refundTransaction`,
`transactions.list`, `getPostedOutputs`, `UserRestriction`, `RatingReview`, `usageLimitDefs`,
`rateLimit(`, `withDistributedLock`, `createNotificationProcessor`, and `dispute`. These ran across
`src/`, `apps/moderator/src/`, `packages/civitai-db-schema/` and `node_modules/@civitai/orchestration-client`.
I also ran `git branch -a` and `gh pr list --search dispute`, and found no prior generation-dispute work.

| Part                                             | What already does some of it                                                                                                                                                                                                                                                                                                                                                                                                                                        | Extend or new                                                                                                                                                                                |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Read any workflow by id                          | `getManagerWorkflow` (`apps/moderator/src/lib/server/orchestrator.ts:116`), the manager API with Mods Studio's server-side client                                                                                                                                                                                                                                                                                                                                   | Extend                                                                                                                                                                                       |
| Normalise a workflow's outputs, blocked included | `readWorkflow` (`apps/moderator/src/lib/server/user-workflows.service.ts:251`), with `readBlob` (`:144-156`) keeping withheld outputs as `WithheldOutput` (`:96`) with their `blockedReason`                                                                                                                                                                                                                                                                        | Extend: add the request header fields (resources, settings, debit legs)                                                                                                                      |
| Open workflows by id                             | `getUserWorkflowsByIds` (`user-workflows.service.ts:409`) reads the owner from the id (`workflow-id.ts`). `UserWorkflowCard.svelte` renders one workflow, including a link to the orchestration dashboard that the request view replaces for moderators                                                                                                                                                                                                             | Extend the endpoint and the card                                                                                                                                                             |
| Serve an orchestrator blob to a moderator        | `probeOrchestratorBlob` / `fetchOrchestratorBlobContent` (`apps/moderator/src/lib/server/orchestrator.ts:171, 197`) and the route `src/routes/api/training-workflow-blob/[workflowId]/[index]/+server.ts`. They show that, with today's credential, a blocked blob redirects to the orchestrator's placeholder image. The main app's `preserveBlob` (`src/server/services/generator-evidence/preserve-blob.ts:87`) reports `blocked-unreadable` for the same reason | Reuse the route shape. Blocked bytes need orchestrator item 1                                                                                                                                |
| A user's generations grid                        | `UserWorkflowsPanel.svelte`, served by `src/routes/api/user-workflows/[userId]/+server.ts:21`                                                                                                                                                                                                                                                                                                                                                                       | Reuse, linked from the request view                                                                                                                                                          |
| View permission                                  | `user.generations.view` (`apps/moderator/src/lib/permissions.ts:118`)                                                                                                                                                                                                                                                                                                                                                                                               | Reuse                                                                                                                                                                                        |
| Open-one-workflow page shape                     | `apps/moderator/src/routes/audit/training-data/workflow/[workflowId]/`                                                                                                                                                                                                                                                                                                                                                                                              | Copy the shape                                                                                                                                                                               |
| Main-app moderator reads                         | `queryUserGeneratedImages` / `getWorkflowForModeration` (`src/server/routers/orchestrator.router.ts:861, 883`)                                                                                                                                                                                                                                                                                                                                                      | Not used: Mods Studio already reads the orchestrator directly                                                                                                                                |
| Who sees a blocked output                        | `BlobData` (`src/shared/orchestrator/workflow-data.ts:427`, block logic roughly `:460-495`) and `BLOCKED_REASONS` (`:64`)                                                                                                                                                                                                                                                                                                                                           | Reuse: a re-rate changes the inputs, and this decides the result                                                                                                                             |
| Owner's yellow unlock                            | `assertUnlockReleasesOutput` / `assertUnlockAllowed` (`src/server/services/orchestrator/orchestration-new.service.ts:3306, 3363`)                                                                                                                                                                                                                                                                                                                                   | Unchanged                                                                                                                                                                                    |
| Today's dispute path                             | `SubmitBlockedImagesForReviewButton` (`src/components/ImageGeneration/QueueItem.tsx:863`) links to an external form, and nothing in the repo reads those submissions. Blocked outputs show as "N Items Hidden" cards grouped by reason (`BlockedBlocks`, `:939`)                                                                                                                                                                                                    | Replace behind the flag                                                                                                                                                                      |
| Dispute state per output in the generator        | `getPostedOutputs` (`src/server/routers/orchestrator.router.ts:476`, read by `usePostedOutputIds`): an id-capped read kept out of the cached queue response                                                                                                                                                                                                                                                                                                         | Copy the shape                                                                                                                                                                               |
| Queue cache                                      | `bustQueriedWorkflowsCache` (`orchestration-new.service.ts:3664`)                                                                                                                                                                                                                                                                                                                                                                                                   | Not needed if the dispute state stays out of the queue response                                                                                                                              |
| What was charged                                 | `getOrchestratorWorkflowCharges` (`src/server/services/blocks/app-workflow-refund.data.ts:169`): `transactions.list[]` by colour, read with the system client                                                                                                                                                                                                                                                                                                       | Reuse at resolve time                                                                                                                                                                        |
| A mod refund of generation Buzz                  | `src/server/api-routes/mod/apps/refund-workflows.ts` (separate money permission, per-call cap `APP_REFUND_CAP_BUZZ`, rate limit, dry run by default) → `app-workflow-refund.service.ts` (per-leg refund in its own colour, distributed lock, notification)                                                                                                                                                                                                          | Replaced by (a)'s `refundWorkflow`, which shares its credit-settlement rule (`settleOrchestratorCredits`, now in `@civitai/buzz`) and counts its earlier `refund-<id>` reversals as refunded |
| Credit from the bank                             | `createBuzzTransaction` (`src/server/services/buzz.service.ts:722`), idempotent on a deterministic `externalTransactionId`                                                                                                                                                                                                                                                                                                                                          | Same pattern: every refund is a ledger credit from the central account under a deterministic id (`refundWorkflow`)                                                                           |
| Triage queue layout                              | `docs/moderator-app/triage-layout.md`, `apps/moderator/src/lib/components/triage/`. Generator Restrictions (`src/routes/audit/generator-restrictions/`, `src/lib/server/restriction-queue.ts`) is already generation-related and resolves Upheld/Overturned with a reason                                                                                                                                                                                           | Copy pieces, not the shell: the header, tabs, chips and pager, not `TriageShell`                                                                                                             |
| Rating disputes                                  | `RatingReview` (`schema.full.prisma:2556`), `@civitai/shared/rating-review`, and `apps/moderator/src/routes/ratings/` (`rating-dispute-queue.ts`). The owner suggests a level and a moderator applies one, with type tabs and notifications                                                                                                                                                                                                                         | Weighed below. Reuse its decision form and level chips                                                                                                                                       |
| Appeals                                          | `Appeal` (`schema.full.prisma:8661`): reason, message, internal notes, `buzzTransactionId`, `context`, keyed on the `EntityType` enum and an `Int` id, with one Pending per entity                                                                                                                                                                                                                                                                                  | Weighed below                                                                                                                                                                                |
| Rating control                                   | `apps/moderator/src/routes/images/ratings/+page.svelte:64-115`                                                                                                                                                                                                                                                                                                                                                                                                      | Reuse                                                                                                                                                                                        |
| User restriction                                 | `UserRestriction` (`schema.full.prisma:11048`) is the generation **mute** queue. Pending means muted, and some readers don't filter by type                                                                                                                                                                                                                                                                                                                         | **Not reused for revocation** (see slice (b))                                                                                                                                                |
| Daily cap                                        | `usageLimitDefs` (`src/shared/constants/usage-limits.ts:153`), with no-deploy overrides (v5 row below)                                                                                                                                                                                                                                                                                                                                                              | Extend: one entry                                                                                                                                                                            |
| Per-user atomic section                          | `withDistributedLock` (`src/server/utils/distributed-lock.ts:121`)                                                                                                                                                                                                                                                                                                                                                                                                  | Not needed in v5: the cap slot and the unique index guard filing                                                                                                                             |
| Outcome notification                             | `generation-restriction-upheld`/`-overturned` (`src/server/notifications/generation-mute.notifications.ts`)                                                                                                                                                                                                                                                                                                                                                         | Copy                                                                                                                                                                                         |
| Copy an output before it expires                 | `preserveBlob` (`preserve-blob.ts:87`), used for generator evidence. It cannot copy a blocked output until item 1 exists                                                                                                                                                                                                                                                                                                                                            | Candidate for retention option (b)                                                                                                                                                           |
| Retention                                        | The orchestrator keeps a request and its outputs 30 days (confirmed by the project lead); the generator's "kept 30 days" copy (`src/components/ImageGeneration/Queue.tsx`) and the posted-output TTL now read the same constant                                                                                                                                                                                                                                     | `ORCHESTRATOR_RETENTION_DAYS` in `packages/civitai-shared/src/orchestrator-retention.ts`                                                                                                     |

**Added in v5, for (b) and (c) on what (a) shipped.** Searches run (each across `src/`,
`apps/moderator/src/` and `packages/`): `SubmitBlockedImagesForReviewButton`, `BlockedBlocks`,
`Items Hidden`, `IconFlag`, `color="orange"`, `forms.clickup`, `getPostedOutputs`, `LaggingType`,
`rating-disputes.daily`, `countedBy`, `usageLimitCounters`, `throwRollingUsageLimited`,
`withDistributedLock`, `createFeatureFlags`, `fliptKey`, `isFlagProtected`, `FLIPT_FEATURE_FLAGS`,
`createNotificationProcessor`, `getNotifications`, `RESOLUTION_REASONS`, `checkedResolutionReason`,
`TriageShell`, `sidebar-counts`, `countKey`, `muteExpiresAt`, `contestBanDetails`, `asJsonbObjectSql`,
`blockDispute|disputeRight|generationDispute|canDispute` (nothing found), and `dispute` in the
generator and orchestrator directories (nothing found). History: `gh pr list --search "generation
dispute"` and `"dispute block"` find only rating, song and service disputes, this project's PR, and a
docs-only PR adding an earlier copy of this plan; `git log -S GenerationDispute` finds only this doc.

| Part                                   | What already does some of it                                                                                                                                                                                                                                                                                                                                                 | Extend or new                                                                                                                                                                                                                                                                                    |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| The orange flag on a blocked request   | `SubmitBlockedImagesForReviewButton` (`src/components/ImageGeneration/QueueItem.tsx:865`), an orange `IconFlagQuestion` linking to an external form nothing in the repo reads                                                                                                                                                                                                | Replace, behind the flag: the same flag opens the dispute dialog                                                                                                                                                                                                                                 |
| The "N Items Hidden" cards             | `BlockedBlocks` (`QueueItem.tsx:943`), one card per reason, carrying reasons but no output ids                                                                                                                                                                                                                                                                               | Extend: the dispute state and action sit under them, fed the request's blocked output ids                                                                                                                                                                                                        |
| A dialog with a note                   | `RatingReviewModal` (`src/components/RatingReview/RatingReviewModal.tsx`) opened by `openDialog` (`src/components/Dialog/triggers/rating-review.ts`)                                                                                                                                                                                                                         | Copy the shape (the dialog guard forbids `@mantine/modals`)                                                                                                                                                                                                                                      |
| Per-output state read in the generator | `orchestrator.getPostedOutputs` (`orchestrator.router.ts:499`), `usePostedOutputIds`, `getKyselyWithoutLag('userPostedOutputs')` + `preventReplicationLag`                                                                                                                                                                                                                   | Copy: a `userGenerationDisputes` lag type and an id-capped read outside the cached queue response                                                                                                                                                                                                |
| Owner-token workflow read              | `getWorkflow` (`src/server/services/orchestrator/workflows.ts:277`) with the `orchestratorOwnWorkProcedure` token, as `assertUnlockReleasesOutput` (`orchestration-new.service.ts:3323`) does                                                                                                                                                                                | Reuse                                                                                                                                                                                                                                                                                            |
| Daily cap                              | `rating-disputes.daily` (`site-usage-limits.ts:810`) is enforced by a hand-written `INCR` window, which `.claude/rules/server.md` rules out. Owner-counted from rows under the owner's lock: `images.minor-review-paid-requests` (`image-owner-minor.service.ts:221`) with `throwRollingUsageLimited` (`rate-limit-error.ts:126`) and a counter in `usage-limit-counters.ts` | New entry `generation-disputes.daily`, enforced by `rateLimit(usageLimits(...), …, { onlyCountSuccess: true })` as `.claude/rules/server.md` names (the `submitSiteAppeal` shape, `report.router.ts:75`), so a refused filing does not count and it lists on `/api/v1/me/limits` from its bucket |
| Flag                                   | Request-scoped `createFeatureFlags` entries with `availability: ['mod']` and a `fliptKey` (`takedownRequests`, `siteAppealForm`, `feature-flags.service.ts:492-496`), read by `isFlagProtected` (`src/server/trpc.ts:544`) and `useFeatureFlags`                                                                                                                             | New entry, same shape                                                                                                                                                                                                                                                                            |
| Stores for a dispute                   | `RatingReview` (Int `entityId` joined to a site table in every query), `Appeal` (`EntityType` enum, one Pending per entity, a fee not a cap), `ServiceDeal` dispute columns (a deal, not an output)                                                                                                                                                                          | New table `GenerationDispute`; v4's comparison still holds                                                                                                                                                                                                                                       |
| Child-safety predicate                 | `isProhibitedBlockedReason` (`packages/civitai-shared/src/orchestrator-blocked-reason.ts:44`), already used by (a)                                                                                                                                                                                                                                                           | Reuse inside `disputableOutputs`                                                                                                                                                                                                                                                                 |
| Re-rate as the moderator               | `rerateBlob` and `target()`'s re-checks (`apps/moderator/src/lib/server/blob-actions.ts`, `blob-action-requests.ts`), with the history row                                                                                                                                                                                                                                   | Reuse: Overturn calls the same write path                                                                                                                                                                                                                                                        |
| Whole-request refund                   | `refundWorkflow` (`apps/moderator/src/lib/server/workflow-refund.ts`), logged                                                                                                                                                                                                                                                                                                | Extend: partial refunds as ledger credits, once per account per decision                                                                                                                                                                                                                         |
| Moderator history                      | `ModActivity` via `recordModActivity`, and (a)'s `generation-output-history.ts`                                                                                                                                                                                                                                                                                              | Extend: dispute rulings and revocations as two more activities                                                                                                                                                                                                                                   |
| Queue layout                           | Rating disputes (`apps/moderator/src/routes/ratings/`, `rating-dispute-queue.ts`) and Generator restrictions (`restriction-queue.ts`, Upheld/Overturned with a reason), on `TriageShell` per `docs/moderator-app/triage-layout.md`                                                                                                                                           | Reuse the triage header, tabs, chips and pager; not `TriageShell` or its decision bar                                                                                                                                                                                                            |
| Writing a resolution                   | Removed appeals (`removed-appeals.service.ts:161`): a status-guarded `dbWrite` update, then the side effects, then a notification from Mods Studio                                                                                                                                                                                                                           | Copy: everything the ruling needs (re-rate, refund, notification) already runs in Mods Studio                                                                                                                                                                                                    |
| Reason lists                           | `RESOLUTION_REASONS` (`packages/civitai-shared/src/resolution-reasons.ts:61`) with `checkedResolutionReason` and `ResolutionReasonFields`                                                                                                                                                                                                                                    | Extend: a `generationDispute` subject                                                                                                                                                                                                                                                            |
| Notifying the user                     | Types registered in the main app (`generation-mute.notifications.ts` shape, `utils.notifications.ts`), sent from Mods Studio with `getNotifications().createNotification` keyed per outcome                                                                                                                                                                                  | New `generation-dispute.notifications.ts`, sent from Mods Studio                                                                                                                                                                                                                                 |
| Turning a privilege off for a while    | Timed mute (`User.muteExpiresAt`, lifted by a job), participation ban (`User.meta`, not timed), `UserRestriction` (the mute queue)                                                                                                                                                                                                                                           | New `User.meta.generationDisputes.revokedUntil`, checked at read time, so no job; merged in SQL (a `jsonb` merge in the update itself)                                                                                                                                                           |
| Queue badge                            | `sidebar-counts.service.ts` with a `countKey` on the NAVIGATION entry                                                                                                                                                                                                                                                                                                        | Extend                                                                                                                                                                                                                                                                                           |

## Who sees a blocked output today, and what a re-rate changes

A re-rate does not unblock anything directly. It changes the output's rating, and the existing
`BlobData` logic then decides what the owner sees. That logic keys on the **domain being viewed** and the
workflow's `allowMatureContent`, not on the Buzz colour that paid: on the green site a generation is
submitted with `allowMatureContent: false` (`orchestrator.router.ts:154`), so an output re-rated R or
above stays blocked there, as the green-Buzz rule asks. Which other site and payer combinations show a
re-rated output is `BlobData`'s and the orchestrator's existing behaviour, unchanged by this project; the
rows this project's code affects are checked live (see Acceptance checks).

**Who decides, in v5.** The orchestrator decides the block from the new rating; (a)'s re-rate
showed it (a request that disallowed mature content served an output re-rated to PG-13). What the owner
then sees is decided today in two places: the generator's `BlobData` (`src/shared/orchestrator/
workflow-data.ts:474-495`, which also rewrites the reason by domain) and Mods Studio's `readBlob`
(`apps/moderator/src/lib/server/user-workflows.service.ts:199-213`, over the cap, mature not allowed).
v5 moves the rating part into **one pure rule** in `packages/civitai-shared/src/orchestrator-rating-block.ts`
(next to `orchestrator-nsfw-level.ts`),
`ratingBlock({ nsfwLevel, nsfwCap, privateGeneration })`, built on `orchestratorNsfwSeverity` and
`isMatureOrchestratorNsfwLevel`, which returns the block (`privateGen`, `nsfwCapped`, `mature`) or none;
`withheldByRating` adds whether the request allows mature results. Mods Studio's `readBlob`, the
generator's `BlobData` (which the filing check reuses for each output's reason), the ruling form's "what
the user will get" line and the overturn's sizing of the released share all call it (the precedent: the shared article image-level rule, #12184). The domain
rewrite (`siteRestricted`, `canUpgrade`) stays in `BlobData`, which is the only domain-aware reader.

**What can be disputed:** only the rating-driven blocks on the allow-list in Defaults (`MatureContent`,
`NsfwLevel`/`NSFWLevel`, `siteRestricted`, `canUpgrade`, `nsfwCapped`, `privateGen`), because the user's
claim is "the rating is wrong" and a lower rating lifts it. **Excluded:** child-safety categories (a
request with any of them cannot be disputed at all; they stay on the existing CSAM review path), `tos`
and `membershipRequired` (not about the rating), `pendingRating` (not final yet), and any reason not on
the list. Open question 4 asks whether `tos` or `membershipRequired` should be disputable.

## Data needed from the orchestrator, and who adds it

The orchestrator owner adds items 1–3. Item 4 is a product decision they cost.

1. **Blocked output bytes for moderators (required, blocks closing (a)).** A manager read that returns
   the content of a withheld output to Mods Studio's server. Today it cannot: with the current credential
   a blocked blob redirects to the placeholder image (`probeOrchestratorBlob`, `preserveBlob`'s
   `blocked-unreadable`). Child-safety outputs are never returned by this read.
2. **A manager write that re-rates one output (required for (c)).** It sets the output's `nsfwLevel` and
   clears a rating-driven `blockedReason`, and records the acting moderator. It leaves the workflow's
   other outputs, cap and `allowMatureContent` alone. It must be idempotent, so the same level sent
   twice is a no-op. **Shipped** as `PUT /v1/manager/blobs/{id}/nsfw-level` (`{ nsfwLevel }`,
   lowercase): it records the moderator as `nsfw-level-rated-by`, keeps the hand rating across rescans,
   and leaves child-safety blocks, the ceiling and other outputs alone. A link the orchestrator cached
   for the old rating stays, so the caller re-reads the workflow afterwards. The request view's rating
   picker calls it, behind its own switch.
3. **`transactions` on the manager read.** Confirmed: the manager read returns each debit with its
   ledger transaction id, which (a)'s refund uses.
4. **Retention.** Answered: the orchestrator keeps requests and their outputs 30 days (the project
   lead, December 2026). The dispute window is the policy's 6 months capped by it, so 30 days, and the
   queue lists the soonest-expiring disputes first, each with when its request expires.
5. **Volume.** Disputable blocked requests per day are still **unmeasured** (that number sets the cap
   and the queue's depth). A lower bound is now logged: opens of the old review form, in "How it
   ships" → Measured gate.

## Slice (a): request view (read-only)

As built:

- **Routes:** `/generation/[workflowId]`, and a lookup box at `/generation` that takes a workflow id or
  any link carrying one. One `NAVIGATION` entry, "Generation Requests", grants both. Viewing also needs
  `user.generations.view`.
- **Reading:** the page load reads the workflow once, through the owner's own listing
  (`getUserWorkflowsByIds`, the owner taken from the id), and `readWorkflow` now also returns:
  - the scalar params as settings (capped);
  - the charges per Buzz account, with refunds already credited shown apart. These are null when the
    read carries no transactions;
  - each output's `blockedReason` and scanner rating.
- **Owner:** the name and ban/mute/deleted state come from the main database.
- **Blocked outputs:**
  - An output the orchestrator served but blocked, or withheld, reaches the page without a url, and
    renders as a labelled placeholder with its reason and rating.
  - Originals are streamed through Mods Studio's own proxy, re-resolved per view; a child-safety output
    is never fetched or proxied.
  - Shown outputs use the orchestrator's signed urls, as the per-account history already does.
- **Card link:** the per-account history card links each workflow id to this view, for moderators who
  can open it. It replaces the orchestration-dashboard link.

**Not in (a):** the user's disputes and the queue. Re-rating, release and review verdicts are on the request view, each behind its own switch: re-rating on, release and review off.

**Closes when** a moderator sees the image of every output on prod, blocked ones included. Item 1 is
live (the manager blob read), so this is now a check on prod after the merge. Blob records and originals
are read as the signed-in moderator (the app's own credential only for a caller with no moderator).

## Slice (b): dispute a block from the generator

**Unit:** one dispute per request, covering its disputable blocked outputs. The user cannot see a blocked
output, so they dispute the hidden group shown under the "N Items Hidden" cards. Moderators still rule
per output. One dispute counts once against the cap.

**Table `GenerationDispute`** (main Postgres, new; migration below):

- `id`, `userId`, `workflowId` (text), `outputs` (jsonb: each disputed output's blob id, block reason
  and rating at filing, for display only), `userNote` (optional, at most 500 characters, blocklist-checked, stored and shown as plain text);
- `status` text, checked to `Pending` | `Resolving` | `Upheld` | `Overturned` | `Expired` (text and a
  check, not an enum, so a later value needs no enum-ordering deploy);
- `resolvingById`, `resolvingAt` (who claimed it, for an overturn in progress);
- `resolvedById`, `resolvedAt`, `resolvedReason` (from the fixed list), `resolvedMessage` (shown to the
  user), `internalNote`;
- `refunded` (jsonb: per account, the request's refund as the ledger shows it after the overturn) and
  `refundNote` (why there was none, when there was none). Kept on the row because the generator shows
  them on every render, which must not call the ledger;
- `createdAt`.
- Indexes: unique `(workflowId)` (one dispute per request, ever), `(userId, createdAt)`, and
  `(status, createdAt)` for the queue.

Per-output levels applied are not stored here: (a)'s history rows already hold them.

**Filing** (tRPC `orchestrator.fileGenerationDispute`, a procedure with `isFlagProtected
('generationBlockDisputes')`, the owner's orchestrator token, and `rateLimit(usageLimits
('generation-disputes.daily'), undefined, { onlyCountSuccess: true })`, whose slot is held while the
call runs, so two filings at the cap cannot both pass):

1. Read the workflow with the user's own token (`getWorkflow`). That proves ownership.
2. Derive each output's block reason exactly as the generator shows it, by building its `BlobData` on
   the server with the domain the user is viewing (`ctx.domain`), as the generator's server read already
   does (`formatGenerationResponse2` and `new WorkflowData(...)`, `poll-iteration.ts:119-128`). Reasons such as
   `siteRestricted`, `canUpgrade`, `nsfwCapped` and `privateGen` exist only after that derivation.
3. Refuse when: any output has a child-safety block (`isProhibitedBlockedReason`); no output has a
   reason on the allow-list; the request is older than the window; the request already has a dispute
   (the unique index decides, so a race loses with "already disputed"); or the user's disputes are
   revoked (`generationDisputeRevocation`).
4. Insert, then `preventReplicationLag('userGenerationDisputes', userId)`.

No lock: the cap's slot and the unique index are the two concurrency guards.

**Dispute state in the generator** (`orchestrator.getGenerationDisputes`): an id-capped read shaped like
`getPostedOutputs`, through `getKyselyWithoutLag('userGenerationDisputes', userId)`. The client calls it
**only when the flag is on and the loaded page has a request with a blocked output, and only with those
workflow ids**, so an ordinary queue open costs nothing. It returns each dispute's status, the reason
and message, and the refund, plus whether the user's disputes are revoked and the disputes left today,
read from the same bucket that enforces the cap (`getUsageLimits({ ids: ['generation-disputes.daily'] })`,
the source behind `/api/v1/me/limits`), never a second count or a hard-coded 3. It stays
outside the cached queue response, so a just-filed dispute is never offered again. It returns nothing
with the flag off.

**What the user sees** under the "N Items Hidden" cards (the copy follows the mock-ups, screen b):

- disputable: "Dispute this block" and "N of 3 disputes left today"; the orange flag in the card header
  opens the same dialog;
- at the cap, revoked, or nothing disputable: the action disabled, with the reason;
- pending; upheld, with the reason; overturned, with the reason, what was released, what stays hidden
  under the green rule, and the Buzz refunded (or why none); expired, with the reason.

The dialog states what a moderator will review, takes an optional note (500 characters), and shows the
disputes left today. With the flag off, the orange flag keeps linking to today's external form.

**Revocation:** `User.meta.generationDisputes = { revokedUntil, revokedById, revokedAt }`, set for 30 days
from the queue, merged in SQL in the update itself, never read-modify-write. It expires on its own at
read time. Restore clears it. Each revoke and restore records a ModActivity row (best-effort: a failed write is logged, not retried). Disputes already Pending
stay in the queue. It is not a `UserRestriction`, because that table is the mute queue.

## Slice (c): dispute queue and re-rating

**Queue route:** `/generation/disputes`, its own NAVIGATION entry (so it does not inherit the request
view's grant by prefix) with a sidebar badge for Pending, behind the existing 60-second counts cache; the badge counts Pending and Resolving. A
full-page list (the triage header, tabs, chips and pager, not `TriageShell`), each row opening its own
route `/generation/disputes/[id]`: tabs Pending (which also lists `Resolving` rows,
marked with who claimed them and how long ago, so a stuck overturn is resumed) / Overturned / Upheld /
Expired,
search by username, user id or workflow id, a "waiting over 24 hours" chip, and offset paging of 50. The
search, chip and badge are in the reviewed mock-ups.

The open item embeds (a)'s request view components (every output, disputed first, unblurred originals
through (a)'s proxy, the history), the user's note, the user's dispute record (filed, overturned and
upheld in 30 days, today's count, revoked or not), and the Buzz charged and already refunded.

**Overturn** (`generation.dispute.resolve` and `generation.refund`; refused while the re-rate or refund
switch is off). The moderator picks a level for each disputed output and a reason from the fixed list;
the line under it says what the user will get (released, or stays blocked under the green rule) and the
refund. Steps:

1. **Claim:** a status-guarded update `Pending → Resolving` that records the moderator. Only one
   moderator gets the row; an Uphold can no longer win it. A row already `Resolving` may be resumed after a
   failure by its claimer, or by another moderator with the grants once the claim is over 5 minutes old.
   The claim also saves what the moderator entered (reason, message, internal note, each output's
   level), so a resume starts from it; "Save draft" keeps the same fields without claiming, and a
   released claim keeps them as a draft. The user sees a reason or message only once the ruling is
   final, and Close-as-expired clears them. Every claim, draft, re-rate, refund, failed attempt,
   release, ruling and notice is a `ModActivity` row, listed newest first in the dispute's history.
2. `checkOutputWrites`: read the workflow and the disputed outputs' blob records, then every other
   output's record, all as the moderator. If any output now has a child-safety block or a CSAM review,
   stop before claiming: the row stays as it was, and the moderator is told it belongs to the
   child-safety review.
   The check fails closed: a record that could not be read, or came back without its scan metadata
   (`nsfw-level`), refuses the overturn as unconfirmed rather than counting as clear; a gone output
   refuses it for good.
3. Re-rate each disputed output through (a)'s write (`rerateBlob`), a few at a time, with its history row.
   A level already set is a no-op.
4. Refund with `refundWorkflow`, by the moderator's choice: the whole request (the default), the
   released outputs' share (each charge × released ÷ outputs, rounded down), a set amount (split across
   accounts in proportion to what is left in each, the remainder a Buzz at a time, so the parts add up), or no refund, with a reason kept in the history.
   The ledger has no partial reversal (`refundTransaction` takes no amount), so every refund made here is
   a credit from the central account, `details.workflowId` on it so the user's history pairs it with the
   charge, filed under `generation-refund:<workflowId>:<account>:<n>`. What is left per account is the
   charge less the orchestrator's own credits, any earlier whole-leg reversal and every credit filed; a
   refund never sends more. Two refunds at once pick the same `n` and the ledger keeps one (the Buzz service
   refuses a duplicate external id), so the total never passes the charge; a dispute pays each account
   its part once (credits carry the dispute's key, and a retry sends only the unpaid accounts).
   The refund cap applies to what this overturn would refund. A request it will not refund (nothing
   charged, fund-paid, part credited by the orchestrator) goes ahead with no refund and the reason
   recorded; a Buzz-service failure leaves the row `Resolving` with the error shown.
   `refundWorkflow` itself emits the `generation-workflow-refund` Axiom event. The request view's Refund
   offers the same, without the share: all that is left, or a set amount.
5. Read the refund back with `getRefundState` (the ledger), and record that, never `refundWorkflow`'s
   return value, which counts only one call's part.
6. Close: an update `Resolving → Overturned`, guarded by this overturn's own claim (moderator and claim
   time), with the reason, message and refund. The money has moved, so the ruling is recorded first.
7. Notify the user (`generation-dispute-overturned`, keyed by the dispute id), best-effort as for an
   Uphold (the project lead's choice): a notice that fails is logged and reported to the moderator, and
   the user still sees the ruling, its reason and the refund in the generator.

A failure at 3 to 6 leaves the row `Resolving`; resuming repeats the steps without paying twice. A
`Resolving` row can also be released back to `Pending` (then upheld) or closed as `Expired`, each
leaving the earlier attempt's re-rates and refunds in the dispute's history, so no row is stuck in
`Resolving`. Upholding a row an earlier overturn claimed warns the moderator that a re-rate or refund may
already have been made, and the uphold notice tells the user that any change already made stands.

**Uphold** (`generation.dispute.resolve`): only from `Pending`. A reason from the fixed list, an optional
internal note, a status-guarded update to `Upheld`, and the notification with the reason. Nothing is
written to the orchestrator.

**Expired:** a request the orchestrator no longer has cannot be re-rated or refunded. The list never asks
the orchestrator per row: it marks a row "may have expired" from the request's age in SQL, and the open
item's one workflow read is what finds it gone. A moderator then closes it as `Expired` with a
notification saying it could not be reviewed in time.

**Reasons:** a new `generationDispute` subject in `RESOLUTION_REASONS` with Overturned and Upheld values
(the uphold list from the mock-ups), so both outcomes reach the user with a reason.

**Revoke and restore** (`generation.dispute.revoke`): from the open item's user card.

**Shared with (a), extracted, not copied:** (a)'s re-rate checks (`target()` in `blob-action-requests.ts`)
were bound to a form action's request. They are pulled out into the event-free `checkOutputWrites`
(the resolved outputs and their blob records in one batch), which both the request view's actions and
Overturn import. Overturn reads the charges as (a) does, through `getUserWorkflowWithLegs`.

**Re-rating outside disputes** stays on (a)'s request view, behind its own switch and permission.

**Audit:** each ruling, revocation and restore writes a ModActivity row filed against the user, as (a)'s
re-rate and refund rows are, and they show in the request's history.

**Notifications:** `generation-dispute-overturned`, `-upheld` and `-expired`, registered in the main app in
a new `generation-dispute.notifications.ts` (the `generation-mute.notifications.ts` shape), sent from
Mods Studio, each linking to the generator.

**Permissions** (Mods Studio; held only by `moderator:admin` until ticked on `/admin`): the queue page grant,
`generation.dispute.resolve`, `generation.dispute.revoke`, `generation.refund.large` (above the refund
cap, read only when the cap is set), and (a)'s `generation.refund`.

**Retention:** the window is 30 days from the request's creation (the policy's 6 months, capped by the
orchestrator's 30-day retention). The generator offers no dispute past it; the Pending tab lists the
soonest-expiring disputes first, each with "expires in …", and the Expired close covers a request that
expires while its dispute waits.

## Acceptance checks (each can fail)

Tests (each must fail with its guard removed):

- The 4th filing within 24 hours is refused; a refused filing does not use a slot; two concurrent filings
  at 2 let only one through.
- A revoked user's filing is refused until `revokedUntil` passes; a restored user can file.
- Filing is refused for a request with any child-safety block, for a `tos` block, for a reason not on the
  allow-list, and for a request that already has a dispute; `siteRestricted`, `nsfwCapped` and
  `privateGen` blocks derived by `BlobData` are accepted.
- `ratingBlock` gives the same answer `BlobData` and `readBlob` gave before the move, on the existing tests
  of both, and the queue line shows "stays blocked" for an output over the request's cap or private.
- With the flag off, filing and the state read refuse or return nothing.
- The state read runs only for requests with a blocked output (the client test fails if it runs for a
  page without one).
- An Uphold on a row another moderator has claimed is refused; a `Resolving` row can be released to
  `Pending` or closed as `Expired`.
- Resuming an overturn after a forced refund failure refunds each debit exactly once, records the
  ledger's refund, and notifies once; a notice that fails still closes the ruling (Overturned, the
  moderator told), never leaving it Resolving; an unrefundable request overturns with no refund and its reason.
- An overturn never sends a review verdict; an uphold writes nothing to the orchestrator.
- Every ruling and revocation leaves exactly one ruling or revocation ModActivity row, beside its step rows.

Live, on the test account, once (the orchestrator decides these rows, so only a live run can fail them):

- a green-site request re-rated R stays hidden in the generator with the green reason;
- the same request re-rated PG-13 is shown;
- the overturn's refund appears on the ledger once, and the notification arrives once.

## Open questions

The defaults above stand in for these; each answer is a one-line change. Questions 1–7 are answered
(the defaults stand). Moderation recommends, pending the policy owner: `tos` and `membershipRequired` not
disputable, one dispute per request, a 5,000-Buzz cap on a single refund (built off, behind its
constant), and no top-up of a request the orchestrator partly credited back.

**A proposal from moderation, not built:** also exclude real-person sexual or likeness blocks from
disputes.

For the product owner:

1. **Retention versus the 6-month window:** answered, 30 days (see item 4).
2. **Refund amount (answered: the moderator chooses; whole request by default, or the released share, a
   set amount, or none).** Whole request (default) or the disputed outputs' share; paid when the output stays
   blocked under the green rule (default yes). Cost of the default: up to 3 whole-request refunds per
   user per day, each a moderator's decision, with no per-refund cap (the App Blocks refund caps one call
   at 5,000 Buzz; should this?). And when the orchestrator already gave back part of a request's charge,
   an overturn pays nothing by default: should it pay the rest?
3. **The daily cap** (default 3).
4. **What can be disputed:** child-safety blocks stay out (default). Also out by default: `tos` and
   `membershipRequired` blocks (not about the rating). Should either be disputable?
5. **One dispute per request, ever** (default), or a second after an Uphold?
6. A policy question on how re-rated green-paid outputs read on the other site: taken up with the policy
   owner outside this doc.
7. **Who turns the flag on in prod**, and when. Recommended: not beyond moderators until disputable
   blocked requests per day are measured (see How it ships).

For the mod team: 8. the fixed lists of overturn and uphold reasons; 9. revocation length (default 30
days) and whether the user is told (default: shown on the generator, no notification).

For the orchestrator owner: 10. retention: answered (30 days); 11. disputable blocked requests per day and their
peak hour, if ClickHouse cannot say; 12. a charge-time question, taken up with the
orchestrator owner outside this doc.

## How it ships

**One PR for the whole project.** (a), (b) and (c) land in it as successive groups of commits.

**Two release trains** (the release constraint): the main app (`release`) carries the filing, the
generator UI, the flag and the notification types; Mods Studio (`release:moderator`) carries the queue,
Overturn and the revocation. Order:

1. The Flipt flag `generation-block-disputes` is created **targeting moderators only**, before either
   release. The code's own fallback is the same (`availability: ['mod']`), so moderators have it from
   deploy, and with Flipt down or the key missing; nobody else does.
2. The `GenerationDispute` migration is applied by hand to each writable environment, with the dry run
   and drift check from `.claude/rules/database.md`.
3. The main app releases (filing and notification types exist, the flag on for moderators only, so they
   can try filing before anyone else).
4. Mods Studio releases (the queue, held only by `moderator:admin` until ticked on `/admin`).

**Who widens it:** moderators have it from the start (this replaces the earlier "off at release", which
was safe only while no moderator could rule; Mods Studio ships in the same PR). Widening it to users is
a Flipt change, made by the Release Captain's flag-state PR after the policy owner approves. The Mods
Studio page grants and permissions are given by the moderation lead.

**Brakes:**

- The flag covers every user-facing path, each checked on the server: filing and the dispute-state read
  refuse before any read, the generator's dispute UI and its daily-cap usage row show only with it, and
  without it the orange flag opens the old external review form as before. It stays moderators-only
  until the queue's grants are held, the live checks above have passed, and the volume below is measured.
- The queue page and its permissions are held only by `moderator:admin` until ticked on `/admin`.
- Overturn refuses while (a)'s re-rate or refund switch is off; both are on, after their live tests.

**Measured gate before the flag targets anyone beyond moderators:** disputable blocked requests per day
and their peak hour (ClickHouse, or the orchestrator owner). The cap of 3 and the queue's depth rest on
that number, and it is **still open**. What exists:

- **Filings.** Moderators-only, almost nothing is filed (none on prod by 2026-12-28), so filings cannot
  size the gate. Re-check them with
  `SELECT "createdAt"::date, status, count(*), count(DISTINCT "userId") FROM "GenerationDispute" GROUP BY 1, 2 ORDER BY 1`.
- **A lower bound on demand.** Each open of the old external review form from the generator logs
  `generation-dispute-demand` to Axiom with what a dispute would have been (`outcome`: `disputable`,
  `nothingDisputable`, `childSafety`, `windowClosed`, by the same rule the generator offers disputes
  with). Disputable requests and users per hour:

  ```
  ['civitai-prod'] | where name == 'generation-dispute-demand' and outcome == 'disputable'
  | summarize requests = dcount(workflowId), users = dcount(userId) by bin(_time, 1h)
  ```

  It counts only users who chose to open a form that costs more effort than the in-app dispute (and
  not a context-menu "open in new tab"), so filings will run above it and it cannot close the gate on
  its own: the count of all disputable blocked requests still has to come from ClickHouse or the
  orchestrator owner.

**After release (owner: the builder, on the first overturn and daily for two weeks):** the row reached
`Overturned`; the ledger's refund rows for the request carry that overturn's attempt id and match the
recorded refund; the re-read blob has the new rating; one notification exists. An Axiom alert on the
`generation-workflow-refund` events fires when overturn refunds pass a daily Buzz total, set before the
flag goes on.

**Retention** is answered: 30 days, so the dispute window is 30 days.

**Removal:** the task to delete the flag and the generator's external form link is filed now, closing
when the moderation lead has checked the goal on prod and the flag has been on for everyone for two
weeks.

**Reverting:** turn the flag off; settle every Pending and Resolving dispute in the queue; then revert
Mods Studio; then the main app (it holds the notification types Mods Studio sends). Rows and
notifications already written stay; refunds are not reversed.
