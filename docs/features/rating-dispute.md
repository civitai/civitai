# Rating disputes

How an owner contests the NSFW rating of something they published, and how a moderator (or the system) resolves it.

## Why it exists

A rated entity's `nsfwLevel` is derived: from its images and from a floor that the text scan of its text sets. A technical guide with a PG cover but a couple of R demo images, or a post whose caption the text scan read as mature, can land above what the owner intended. The dispute flow lets the owner ask for a different level, routes the request to one moderator queue, and auto-approves the cases the content itself already settles.

## Entity types

Nine, from `@civitai/shared/rating-review` (`RATING_REVIEW_ENTITY_TYPES`): `Article`, `Model`, `Post`, `Bounty`, `BountyEntry`, `Challenge`, `Crucible`, `Collection`, spelled as `EntityModeration.entityType` spells them, and `Song`, a song's `Image` id (see `docs/features/music.md`, "Rating disputes"). The same module holds the level options per entity, their labels, the entity page paths, the scan-reason reader and the notification builder, so both apps render the same thing.

A Model's rating is its `nsfw` flag rather than a level. It is shown as SFW/NSFW and stored as PG (`nsfw = false`) or R (`nsfw = true`).

Feature flags: `articleRatingDispute` (Flipt `article-rating-dispute`) for Article, `ratingDispute` (Flipt `rating-dispute`) for the other eight; a Song also needs `music` (`ratingDisputeEnabled`).

## Data model

`RatingReview` is the dispute row, one per submission:

| Column | Meaning |
|---|---|
| `entityType`, `entityId` | The disputed entity. `entityType` is `TEXT`: the `EntityType` enum has no `Challenge`. |
| `userId` | The owner who filed it. |
| `currentLevel` | The rating when filed: the highest set bit of `nsfwLevel` (Model: from `nsfw`). |
| `suggestedLevel` | What the owner asked for. |
| `appliedLevel` | What the resolution set; null until resolved, and null when the entity was gone. |
| `userComment`, `modComment` | Free text from each side. |
| `status` | `ReportStatus`: `Pending`, then `Actioned` (the suggestion was applied) or `Unactioned` (a different level was). |
| `resolvedBy`, `resolvedAt` | The moderator, or `constants.system.user.id` for an auto-approval. |
| `resolvedTextHash` | The hash of the text the last completed scan read, at resolve time (`result.textHash` on the `EntityModeration` row). |

A partial unique index `RatingReview_pending_per_entity` on `(entityType, entityId) WHERE status = 'Pending'` allows one open dispute per entity and serializes concurrent filings.

`ArticleRatingReview` is frozen history. The `RatingReview` migration copies its rows in (with new ids) and is re-runnable for the release cutover.

## Filing (main app)

`src/server/services/rating-review.service.ts` (`createRatingReview`, `getRatingReviewForOwner`), router `ratingReview.create` / `ratingReview.getMine`, and one `OwnerRatingControls` component on each of the eight entity pages; a song files from its ⋯ menu instead.

- **Owner only**, checked in the service.
- **One Pending per entity** (the partial unique index).
- **3 per 24h per user, shared across types**; moderators bypass. Redis key `rating-review:rate:<userId>`.
- **Eligibility.** Article is always disputable, including unrated. A Song needs no text scan, only a level and a review by its own scans (`ingestion` Scanned). The others need the live `EntityModeration` row to be a text-scan raise (`result.version` set and a level above PG; Model R or above — `isTextScanRaised` from `@civitai/shared/rated-entity-sql`) or a prior resolved review. Non-Article unrated is refused.
- **Re-filing** after a resolution needs the scanned text to have changed: the live `result.textHash` differs from the last review's `resolvedTextHash`. An edit with no new completed scan cannot re-file until it is scanned. A copied row with no hash falls back to "the entity was edited after the resolution".

## Overrides and auto-approve

Article, Post, Bounty, BountyEntry and Challenge carry the override pair `moderatorNsfwLevel` + `moderatorNsfwLevelBasis`, always written and cleared together. The override wins over the derived level; the basis is the content-derived level when the override was written. Model has no override column: its resolution is the `nsfw` flag plus an `nsfw` lock.

When the content has since dropped below the basis, the owner sees a stale-override notice, and a dispute down to the content's level can auto-approve.

- **Article** keeps its own gate (`article-rating-review.helpers.ts`): down-direction, an active non-Blocked override, a clean scan, published, the derived level at or below the suggestion, and the derived level below the basis.
- **Post, Bounty, BountyEntry** use the generalized gate in `rating-review.derived.ts`: the same direction, override, no-scan-in-flight, settled-images and derived-below-basis conditions. Approval clears the pair, recomputes `nsfwLevel` in the same transaction, and queues the cascade. A Bounty approval also writes and locks `nsfw`.
- **Challenge, Crucible and Collection** never auto-approve (`isModeratorOnlyEntityType`); a moderator always resolves them. Lowering a Challenge also narrows its allowed mask and collection gate, which only the moderator resolve writes.

A Pending dispute blocked only by a scan in flight is re-evaluated when the scan completes (`maybeAutoResolveDisputeAfterScan` for Article, `maybeAutoResolveRatingDisputeAfterScan` for the others).

## Resolving (`apps/moderator`, `/ratings`)

`apps/moderator/src/lib/server/rating-dispute-queue.ts` loads the queue (`ratingDisputeTriageLoad`) and wires the resolve action; `rating-reviews.service.ts` resolves; `rating-review-actions.ts` runs the side effects after commit. Song disputes are not listed, deep-linked or counted here, nor listed or ruled on from a ticket: they are decided on the Audio review page. The page uses the shared triage master-detail layout: type tabs (Posts, Models, Articles, Other; Other narrows by `kind`), status, ask lower/higher and scan-raised chips, sort, `q` owner/ID search, an `owner` filter and `selected`. The detail is image-first — a preview strip, the scanned text, the owner's comment and the scan's reason — and two-press keys rate. `/articles/ratings` redirects to `/ratings?tab=articles`.

A moderator applies a level; the review reads `Actioned` when it matches the suggestion and `Unactioned` otherwise. One transaction, every read that feeds a write on its connection:

1. Claim the Pending review with the status, `appliedLevel` and `resolvedTextHash`. A lost race reads "Review already resolved" and writes nothing.
2. If the entity is gone, close the review `Unactioned` with no other write.
3. Otherwise write the entity; an update that matches no row throws and the claim rolls back:
   - **Article, Post, BountyEntry:** the override pair and `nsfwLevel`; Article also locks `userNsfwLevel`.
   - **Bounty:** as above, plus `nsfw` from the applied level, locked.
   - **Model:** `nsfw`, keeping its lock. Marking a model NSFW is refused while it is flagged POI, minor or SFW-only, by the `UPDATE`'s own condition.
   - **Song:** through the moderator rating writer (`writeImageNsfwLevel` on this transaction; its cache, activity and search work runs after commit), which sets and locks the level and refuses, rolling the claim back, a song its own scans have not reviewed. A ruling is refused the same way before the claim while the song's scans are running or due a retry. A song that can never be reviewed (Blocked, NotFound, or an Error or Rescan past the ingest cron's retry ceilings) closes as a gone entity does.
   - **Challenge:** lower-only, judged against the live level read under a row lock. The allowed mask is narrowed to the applied level, its collection's `forcedBrowsingLevel` follows, and the basis is the narrowed mask's level.
4. Queue `JobQueue(UpdateNsfwLevel)` for Post, Bounty, BountyEntry and Model, so the main app's crons run the connected-entity cascade.

The basis comes from the shared derivation (`computeRatedEntityDerivedNsfwLevel` in both apps) and is content only: it never reads the Bounty `nsfw` flag the resolve writes.

After commit: search-index sync for Article, Bounty and Model; for a Model, `/api/v1/model-versions/bust-cache` for its versions, since resource data carries `Model.nsfw`; the owner notification; a `ModActivity` row; and, for Article only, the `articleRatingReviewsResolved` ClickHouse event.

### What sets an article's rating

An Article dispute's detail opens with "What sets this rating" (`article-rating-inputs.ts`, `ArticleRatingInputs.svelte`). It computes the level from the rule the main app's `updateArticleNsfwLevels` and the moderator restore also read (`articleImageCountedText` and `articleImageLevelText` in `@civitai/db-queries/article-nsfw-level`): the highest of the author's level, the counted cover, banner and body images, and the moderation floor. A cover or banner counts when Scanned or Blocked, a body image when Scanned, and none counts once a kept delete hid it. The card lists each image at that level (body images first, then cover, then banner) by id and level, and says whether the text scan, an XGuard flag or actioned NSFW report, or the author's own rating sets it, with counts of the images below it and of those that do not count. A moderator pin on the article is shown beside the derived level.

- **Who sees what.** An input withheld from moderators without the CSAM grant shows only its id and level, to every moderator, grant holders included, and cannot be re-rated here. A minor-flagged image (`Image.minor`, or `needsReview = 'minor'`) is shown to any moderator. For each review it sends that carries a minor-flagged url, a load records one `minorFlaggedMedia:sent` `ModActivity` row naming every minor-flagged image whose url it sends: inputs, preview, cover and .com face, for any entity type. A review that sends none writes no row. When that row cannot be written, or there is no viewer, those urls go out blank, drawn as a load problem ("Couldn't load this image. Reload."), and the inputs card says it could not load. The row is a companion activity, so it does not count as a moderator action. An article's legacy `cover` string, with no image behind it to check, is not sent.
- **Re-rate.** The `rateInput` action (`rating-dispute-rate-input.ts`) takes the review, the image and a level, refuses a dispute that is no longer Pending and an image that is not a counted image of that article, and rates through `rateImages` (`image-rate.ts`), the image queues' own writer, with the reason `Rating dispute #<review id>`. That sets and locks the image's level and records a `setNsfwLevel` row. The image's nsfw-level trigger queues `JobQueue(Image, UpdateNsfwLevel)`, and the main app's `update-nsfw-levels` cron re-derives the article from it, within about a minute. A moderator pin still wins over the re-derived level; ruling the dispute stays the resolve action above.

## Notifications

`rating-review-approved` and `rating-review-rejected`, `NotificationCategory.System`, built by `buildRatingReviewNotification` and linking to the entity page. Auto-approvals use the approved type. `article-rating-review-*` stays registered only to render historical notifications.

## Known follow-ups

- `ModActivity` rows for Post, Bounty, BountyEntry and Challenge show on the moderation board but not on the owner's User Lookup activity, which joins only image, model and article.
