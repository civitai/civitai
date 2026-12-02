# Moderator App — Page Migration Checklist

Tracking the migration of moderator pages from the main Civitai Next.js app
(`src/pages/moderator/**`) into the standalone SvelteKit app (`apps/moderator`).

**This file is the tracker; the process is the
[`moderator-page-migration`](../../.claude/skills/moderator-page-migration/SKILL.md) skill.** Read the
skill before porting a page — it carries the inventory method, the side-effect classification, the
cutover (delete the legacy page, redirect its URL, trim what it orphans) and the review gates. Read this
file for how far each page has got and what earlier ports deferred.

## How to read this

The new app uses **Kysely** (via `@civitai/db/kysely`) — **no tRPC, no Prisma engine**. So
migrating a page is not just porting a React component; it means recreating the page's entire
**backend slice** as SvelteKit `load` functions / form actions backed by Kysely queries:

- **tRPC procedures** → SvelteKit `+page.server.ts` `load` (queries) and form `actions` (mutations).
- **Services/methods** → ported service functions (Prisma → Kysely), living in `apps/moderator/src/lib/server/`.
- **Schemas** → the zod input contracts, reusable on the server (and for client form validation).
- **Infra** → whichever `@civitai/*` packages must be pulled in (`@civitai/redis`, `@civitai/clickhouse`, S3 helpers, orchestrator client, email, etc.). Pull only what a page needs (cherry-pick model — see [new-app-integration.md](../packages/new-app-integration.md)).

Each page is a checkbox. Sub-bullets list the procedures, services, schemas, and infra to recreate.

**How the page is built is standardised** — Svelte 5 idiom, shadcn primitives, styling tokens, component
placement: [`apps/moderator/CLAUDE.md`](../../apps/moderator/CLAUDE.md). Before ticking a page, run the
[`svelte-review`](../../.claude/skills/svelte-review/SKILL.md) skill over it. Both apply equally to
Retool migrations, so the two migration paths converge on the same result.

---

## Priority tiers

Tiering reflects head-moderator guidance on what's actually used day-to-day.

- **[Tier 1 — Primary](#tier-1--primary):** the pages the head moderator actively uses. Migrate these first.
- **[Tier 2 — Low priority](#tier-2--low-priority):** pages the head moderator doesn't use or doesn't know about. Real features, but defer until Tier 1 is done.
- **[Excluded — will not migrate](#excluded--will-not-migrate):** Paddle (per decision: no Paddle pages in the moderator app) + dev/test scaffolds.

> **Counts:** Tier 1 ≈ **31** pages · Tier 2 ≈ **31** pages · Excluded **6** (2 Paddle + 4 scaffolds).

### Suggested order within Tier 1

1. **Postgres-only, read-mostly** pages first (reports, blocklists, articles, article-rating-review) to establish the SvelteKit load/action patterns.
2. **Shared service backbone** — `image.service`, `report.service`, `user.service` (see [Shared backend services](#shared-backend-services)); porting these unblocks the whole image/CSAM cluster.
3. **Redis / ClickHouse-backed** pages (scanner-policies, generation-config, strikes, prompt-audit-test).
4. **Heavy external-integration** pages last (CSAM/NCMEC, training-data/orchestrator, image moderation).

---

# Tier 1 — Primary

## 1. Core moderation

- [ ] **`/moderator/strikes`** — `src/pages/moderator/strikes.tsx` — flag: `strikes`
  - Procedures: `strike.getUserStandings`, `strike.getUserHistory` (queries); `strike.create`, `strike.void` (mutations)
  - Services (`src/server/services/strike.service.ts`): `getUserStandings`, `getStrikeHistoryForMod`, `getStrikesForUser`, `createStrike`, `voidStrike`, `getActiveStrikePoints`, `getStrikeSummary`
  - Schemas: `strike.schema.ts` (`createStrikeSchema`, `voidStrikeSchema`, `getUserStandingsSchema`, `strikeStatusColorScheme`), `user.schema.ts` (`userMetaSchema`)
  - Infra: **Postgres** (heavy raw SQL aggregations) + notification service + email + session refresh; ClickHouse for user scores
  - Notes: optional entity linking, expiration, rate-limit (`shouldRateLimitStrike`), integrates with muting + session invalidation

- [x] **`/moderator/reports`** — `src/pages/moderator/reports.tsx` — flag: none — **Migrated.**
  - Procedures: `report.getAll` (query); `report.setStatus`, `report.update` (mutations)
  - Services (`src/server/services/report.service.ts`): `getReports`, `updateReportById`, `bulkSetReportStatus`
  - Schemas: `report.schema.ts` (report-reason schemas, `getReportsSchema`, `setReportStatusSchema`, `updateReportSchema`) + status/reason color constants
  - Infra: **Postgres** + moderator activity/IP tracking
  - Notes: heavy entity polymorphism (Model/Image/Comment/Article/Post/User/Collection/Bounty/CommentV2/ComicProject/Model3D/Chat). Shared `report.service` also powers image appeals — port once.

- [x] **`/moderator/blocklists`** — `src/pages/moderator/blocklists.tsx` — flag: `blocklists` — **Migrated** (first Redis page; spoke writes the same `system:blocklist:${type}` cache the main-app validators + cron read — no callback)
  - Procedures: `blocklist.getBlocklist` (query); `blocklist.upsertBlocklist`, `blocklist.removeItems` (mutations)
  - Services (`src/server/services/blocklist.service.ts`): `getBlocklistDTO`, `getBlocklistData`, `upsertBlocklist`, `removeBlocklistItems` (+ utilities `throwOnBlockedLinkDomain`, `findBlockedMessagePattern` / `throwOnBlockedMessagePattern`, `getBlockedEmailDomains`)
  - Schemas: `blocklist.schema.ts` + `BlocklistType` enum (`server/common/enums.ts`)
  - Infra: **Postgres + Redis** (1-month TTL, fail-open reads, key `SYSTEM.BLOCKLIST:${type}`)
  - Notes: types = LinkDomain / MessagePattern / EmailDomain; case-insensitive; no cross-pod bust (TTL + lazy refresh). `MessagePattern` has two enforcement surfaces with different behaviour — chat **refuses** the message, a comment is accepted and **reported** (`message-pattern.service.ts`). The operator-facing wording lives in `apps/moderator/src/lib/blocklist.ts`'s `BLOCKLIST_DESCRIPTIONS`.

- [x] **`/moderator/auditor`** — `src/pages/moderator/auditor.tsx` — flag: none — **Migrated.** The prompt tester
  runs the audit **server-side** (a form `action` calling `@civitai/mod-utils/prompt-audit`
  `getPromptHighlightSegments` — `@civitai/mod-utils` is pure and would import client-side fine, but the
  vocabulary is tens of KB of JSON the spoke has no reason to ship) and renders pass/flagged with
  full-category highlighting. Deferred (not in mod-utils): the
  `cleanPrompt`/`getTagsFromPrompt` views and the profanity tester (`useCheckProfanity` stays in the main
  app — still used by search/UI). Legacy page deleted; `/moderator/auditor` redirects (catchall) to
  **`/audit/prompt-tester`** (label "Prompt Tester"), one of the three tools under the spoke's **Audit** nav
  group (`/audit` → prohibited-prompts · prompt-tester · scanner-audit).

- [x] **`/moderator/scanner-audit`** (index) — `src/pages/moderator/scanner-audit/index.tsx` — flag: none
  - Procedures: none — server redirect to `/moderator/scanner-audit/text`. Trivial. **Migrated.**

- [x] **`/moderator/scanner-audit/[mode]`** — `src/pages/moderator/scanner-audit/[mode]/index.tsx` — flag: none — **Migrated.**
  - Procedures: `scannerReview.list`, `scannerReview.reviewStats`, `scannerReview.exportRows` (queries)
  - Services (`src/server/services/scanner-review.service.ts`): `listScans`, `getLabelReviewStats`
  - Schemas: `scanner-review.schema.ts` (`listScansSchema`, `labelReviewStatsSchema`, `queueViewSchema`)
  - Infra: **ClickHouse** (`scanner_label_results` AggregatingMergeTree, partition pruning, GROUP BY dedup) + **Postgres** (`ScannerLabelReview` verdicts)
  - Notes: 3 scanners (xguard_text/xguard_prompt/image_ingestion), 2 queue views (triggered/near-miss), CSV export up to 50k rows

- [x] **`/moderator/scanner-audit/[mode]/[label]`** — `src/pages/moderator/scanner-audit/[mode]/[label].tsx` — flag: none — **Migrated** (policy sidebar + highlight terms now in `@civitai/mod-utils`).
  - Procedures: `scannerReview.focusedRun`, `scannerReview.focusedItemContent`, `scannerReview.getWorkflowRaw` (queries); `scannerReview.upsertVerdict` (mutation)
  - Services: `scanner-review.service.ts` (`focusedRun`, `focusedItemContent`, `upsertLabelVerdict`, `deleteLabelVerdict`); `scanner-content.service.ts` (`getWorkflowRaw`, `getScanContents`, `snapshotScanContent`)
  - Schemas: `scanner-review.schema.ts` (`focusedRunSchema`, `focusedItemContentSchema`, `upsertLabelVerdictSchema`) + `ReviewVerdict` enum
  - Infra: **ClickHouse + Postgres (`ScannerLabelReview`, `ScannerContentSnapshot`) + Orchestrator** (live workflow JSON)
  - Notes: per-item review UI, prefetch next 5, keyboard nav, content snapshot survives orchestrator 30-day TTL on first verdict

- [ ] **`/moderator/scanner-policies`** — `src/pages/moderator/scanner-policies/index.tsx` — flag: none
  - Procedures (13): queries `listLabels`, `listCandidates`, `getSystemPrompt`, `listExports`, `getDownloadUrl`; mutations `upsertCandidate`, `setActive`, `deleteCandidate`, `deleteLabel`, `setSystemPrompt`, `cancelRun`, `startRun`, `deleteExport`
  - Services: `scanner-policies.service.ts` (candidate/system-prompt/export CRUD), `scanner-policies-test.service.ts` (`startRun`), `scanner-policies-dataset.service.ts` (`deleteExport`)
  - Schemas: `scanner-policies.schema.ts` (full set)
  - Infra: **Redis** (sysRedis candidates + system prompts, fail-open) + **Postgres** (`DatasetExport`, `ScannerPoliciesRun`) + **S3** (workbooks/signed URLs) + **Signals** (test-run progress)
  - Notes: background test-runner scores datasets and writes results to S3; the most complex page in this cluster

## 2. Image / content review

> Most of this cluster funnels through **`image.service.ts`** (~7.9K lines) and **`report.service.ts`** — port those shared services once (see [Shared backend services](#shared-backend-services)).

- [x] **`/moderator/images`** — **Migrated.** All 9 views are served by the shared image-queue page (`$lib/components/image-queue/`, `$lib/server/image-queue.ts`): eight under `/images/[slug]`, and `reported` at `/reports/image` since 2026-10-15 (`/images/reported` redirects there). Originally: all 9 views (minor/poi/tag/newUser/modRule/remixSource/csam/reported/appeals) live under the spoke's `/images/[slug]` (kind-discriminated payload; per-card immediate actions with optimistic dimming). Main-app page deleted; `/moderator/images` + subtree redirect via the catchall (`MIGRATED_ROUTES` in `src/shared/constants/migrated-moderator-routes.ts` includes `images`; longest matching key wins, so one entry covers the subtree). Access gated per-slug in the spoke's `hooks.server.ts` (pathname).
  - Spoke queries: `image-review.service.ts` (`getImageReviewQueue`, `getReportedImageQueue`, `getAppealImageQueue`, `getImageReviewCounts`, `getModerationRuleDefinitions`) — all Kysely.
  - Spoke mutations: `image-moderation.service.ts` (`acceptImage`=unblock, `blockImage`=TOS, `resolveImageAppeal`) + `reports.service.ts` `setReportStatus`. Spoke owns writes; only main-app call is the Meilisearch enqueue.
  - **Main-app trim:** deleted `images.tsx`; removed orphaned `report.bulkUpdateStatus` (+ handler + `bulkUpdateReportStatusSchema`), `report.resolveAppeal` procedure (+ handler; **kept** `resolveAppealSchema`/`resolveEntityAppeal` service — still used by `handleUnblockImages`), and `image.getModeratorPOITags` (+ service + `POITag` type). **Kept** `image.moderate` (shared with NeedsReviewBadge/UnblockImage/comics). The review-queue procedures were kept at the time for an output type referenced by `src/types/router.ts`; that follow-up trim has since landed and neither the procedures nor the reference remain.
  - **Deferred infra (TODO moderator-migration):** pHash blocklist add on block, tos-violation + appeal notifications/emails, buzz (report reward, appeal refund), the DeleteTOS ClickHouse event (feeds appeal `tosReason` — becomes load-bearing once the spoke is the primary block path), Redis post-cache busts, comics re-queue, and Delete's violationType/violationDetails.

- [x] **`/moderator/images/to-ingest`** — `src/pages/moderator/images/to-ingest.tsx` — flag: none — **Migrated** (commit e087b20f7, ingestion pages cutover).
  - Procedures: `image.getAllImagesPendingIngestion` (query)
  - Services: `image.service.ts` → `getImagesPendingIngestion`
  - Infra: **Postgres only.** Simplest of the image pages.

- [x] **`/moderator/image-tags`** — `src/pages/moderator/image-tags.tsx` — flag: none — **Migrated.** tagReview queue ported to Kysely (match the `TagsOnImageNew` partial-index predicate EXACTLY incl. the `::integer` cast — a mismatched form seq-scans the table; no Tag join in the CTE); tags read from `TagsOnImageDetails` + a `TagsOnImageVote` hash-index vote count, NOT the expensive `ImageTag` view. Moderator decisions are authoritative → direct `upsert_tag_on_image` (disabled/keep) via the ported `upsertTagsOnImageNew` helper, NOT the weighted-vote system. Per-tag + per-card Remove/Keep instead of multi-select bulk. Trimmed orphaned `tag.moderateTags`. New shared spoke helpers: `tags-on-image.service.ts` (Kysely `upsertTagsOnImageNew` + `applyTagRules`), `cache.ts` (`bustCachedObject`/`bustImageTagCaches`).
  - Procedures at the time of the port: `image.getModeratorReviewQueue` (with `tagReview: true`) and `tag.moderateTags`, both since removed from main along with `images.tsx` and `getImageModerationReviewQueue`. The vote plumbing (`getVotableTags`/`addTagVotes`/`removeTagVotes`) is app-wide and **stays in main**.
  - Infra: **Postgres** (TagsOnImageNew/Details/Vote) + Redis (imageTags/tagIds/thumbnail cache busts, shared `system:tag-rules`) + search-index enqueue

- [x] **`/moderator/image-rating-review`** — `src/pages/moderator/image-rating-review.tsx` — flag: none — **Migrated.** Deferred: VotableTags (needs the tag-voting slice, shared with image-tags), `imageMetadataCache.refresh` (Wave 3 Redis). Model3D nsfwLevel sync is no longer a deferral — the main app now derives it from the thumbnail via the connected-entity cascade (`docs/model3d-thumbnail-nsfw-propagation.md` in the main repo), so the spoke's direct `nsfwLevel` write drives it automatically. Main-app `getImageRatingRequests`/`updateImageNsfwLevel` left in place (image.service migrates with the image cluster; `updateImageNsfwLevel` still backs downleveled-review + user voting).
  - Procedures: `image.getImageRatingRequests` (query); `image.updateImageNsfwLevel` (mutation)
  - Services: `image.service.ts` → `getImageRatingRequests`, `updateImageNsfwLevel`, `updatePendingImageRatings`
  - Schemas: `image.schema.ts` (`imageRatingReviewInput`, `updateImageNsfwLevelSchema`)
  - Infra: **Postgres + Redis (thumbnail cache) + Knights of New Order** queue
  - Notes: `updateImageNsfwLevel` calls raw SQL `update_nsfw_levels_new` and updates KoNO pending votes — shared with downleveled-review

- [x] **`/moderator/downleveled-review`** — `src/pages/moderator/downleveled-review.tsx` — flag: none — **Migrated.** ClickHouse `knights_new_order_downleveled` queue + Kysely image enrichment; shares `updateImageNsfwLevel` (now `$lib/server/image-nsfw-level.ts`) with image-rating-review. Same card/grid styling; markers = set (teal) + original (rose).
  - Procedures: `image.getDownleveledImages` (query); `image.updateImageNsfwLevel` (mutation, reused)
  - Services: `image.service.ts` → `getDownleveledImages` (+ `updateImageNsfwLevel`)
  - Schemas: `image.schema.ts` (`downleveledReviewInput`, `updateImageNsfwLevelSchema`)
  - Infra: **Postgres + Redis + Knights of New Order**

- [x] **`/moderator/ingestion-error-review`** — `src/pages/moderator/ingestion-error-review.tsx` — flag: none — **Migrated** (commit e087b20f7, ingestion pages cutover).
  - Procedures: `image.getIngestionErrorImages` (query); `image.resolveIngestionError` (mutation)
  - Services: `image.service.ts` → `getIngestionErrorImages`, `resolveIngestionError`
  - Schemas: `image.schema.ts` (`ingestionErrorReviewInput`, `resolveIngestionErrorInput`)
  - Infra: **Postgres only**

- [x] **`/moderator/comics-review`** — `src/pages/moderator/comics-review.tsx` — flag: none — **Migrated.**
  Queue ported to Kysely (`comic-review.service.ts` → `getComicReviewQueue`: ComicPanel ⋈ Image ⋈
  ComicProject ⋈ ComicChapter-on-`(projectId, chapterPosition)` ⋈ User, OR-filtered on
  needsReview/ingestion/tosViolation, keyset on `p.id`). Approve/Block reuse the ported
  `acceptImage`/`blockImage`; each also enqueues the parent comic (`syncSearchIndex` `entityType: 'comic'`
  = project id) so the listing refreshes — the one sanctioned main-app call, replacing the legacy
  moderateImages re-queue. Per-card optimistic actions + reason/limit filters + cursor paging. **Main-app
  cleanup:** removed the orphaned inline `comics.getModReviewQueue` procedure (only this page used it);
  `image.moderate`/`moderateImages` kept (shared).

- [ ] **`/moderator/tags`** — `src/pages/moderator/tags.tsx` — flag: `moderateTags`
  - Procedures: `tag.getManagableTags` (query, **raw SQL in controller**); `tag.addTags`, `tag.disableTags`, `tag.deleteTags` (mutations)
  - Services: `tag.service.ts` (`addTags`, `disableTags`, `deleteTags`) + port the `getManagableTags` raw SQL
  - Schemas: `tag.schema.ts` (`adjustTagsSchema`, `deleteTagsSchema`)
  - Infra: **Postgres only.** Manages `TagsOnTags` relationships (Parent/Replace/Append).
  - ⚠️ **Confirm before migrating:** commented out in `ModerationNav.tsx` — tag moderation may already be superseded by `/moderator/image-tags`. Not on the head-mod low-priority list, so kept here pending confirmation.

## 3. CSAM & content moderation

- [ ] **`/moderator/csam`** (index) — `src/pages/moderator/csam/index.tsx` — flag: `csamReports`
  - Procedures: `csam.getCsamReports`, `csam.getCsamReportsStats` (queries)
  - Services: `csam.service.ts` → `getCsamReportsPaged`, `getCsamReportStats`
  - Schemas: `base.schema.ts` (`paginationSchema`) + user select
  - Infra: **Postgres only**

- [ ] **`/moderator/csam/external`** — `src/pages/moderator/csam/external.tsx` — flag: `csamReports`
  - Procedures: `csam.createExternalReport` (mutation)
  - Services: `csam.service-new.ts` → `createExternalCsamReport`
  - Schemas: `csam.schema.ts` (`createExternalCsamReportSchema`, `externalCsamFileAnnotationsSchema`, `csamContentsDictionary`, `csamCapabilitiesDictionary`)
  - Infra: **Postgres + S3 (secured CSAM bucket) + NCMEC CyberTipline API (`@civitai/cybertipline-tools`) + ClickHouse (user activity) + Orchestrator (consumer strikes)**
  - Notes: highest-sensitivity, most-integrated page. Migrate last within Tier 1.

- [ ] **`/moderator/csam/[userId]`** — `src/pages/moderator/csam/[userId].tsx` — flag: `csamReports`
  - Procedures: `user.getById` (query); UI components submit via `csam.createReport`
  - Services: user lookup by id; `CsamProvider`/`CsamImageSelection`/`CsamDetailsForm` components → full CSAM chain on submit
  - Schemas: `base.schema.ts` (`getByIdSchema`) + `csam.schema.ts`
  - Infra: page itself **Postgres only**, but `csam.createReport` pulls the full CSAM chain (S3/NCMEC/ClickHouse/orchestrator)

- [x] **`/moderator/articles`** — `src/pages/moderator/articles.tsx` — flag: none (`isModerator` check) — **Migrated** (commit 22fb33e6d; restore/delete owned by spoke).
  - Procedures: `moderator.articles.query` (query)
  - Services: `article.service.ts` → `getModeratorArticles`
  - Schemas: `article.schema.ts` (`getModeratorArticlesSchema` extends `infiniteQuerySchema`)
  - Infra: **Postgres only.** `ArticleContextMenu` may issue extra mutations — verify.

- [x] **`/moderator/article-rating-review`** — `src/pages/moderator/article-rating-review.tsx` — flag: `articleRatingDispute` — **Migrated** (commit 1603e46e0; spoke owns mutations, optimistic resolve), **then retired**: the spoke's `/ratings` queue (`RatingReview`, every rated entity) replaced it, and the old path redirects there. The procedures below no longer exist.
  - Procedures: `article.getRatingReviews`, `article.getRatingReviewCounts` (queries)
  - Services: `article.service.ts` → `getArticleRatingReviews`, `getArticleRatingReviewCounts`
  - Schemas: `article.schema.ts` (`getArticleRatingReviewsSchema`) + `ReportStatus` enum
  - Infra: **Postgres only** (secondary image lookup for cover images)
  - Generalized to `/ratings` (all rated entities) by text-scan plan 05; `/articles/ratings` redirects; `ArticleRatingReview` is frozen history, dropped in plan 06.

- [ ] **`/moderator/models`** — `src/pages/moderator/models/index.tsx` — flag: none (`requireModerator`)
  - Procedures: `model.getAllPagedSimple` (query); `model.declineReview`, `modelVersion.declineReview` (mutations)
  - Services: `model.service.ts` → `getModels` (+ decline-review handler); `model-version.service.ts` → decline-review handler
  - Schemas: `model.schema.ts` (`getAllModelsSchema`, `declineReviewSchema`)
  - Infra: **Postgres + Meilisearch (index updates) + Redis (caching middleware)**

- [x] **`/moderator/training-models`** — **Migrated** to the spoke at **`/audit/training-models`**.
  - Spoke: `training-moderation.service.ts` (`getTrainingModelsFeed`, `toggleCannotPublish`,
    `getTrainingAnnouncement`/`setTrainingAnnouncement`) — all Kysely; the announcement is the same
    `KeyValue` row `training.getAnnouncement` still reads, and `cannotPublish` is a jsonb `||` merge on
    `Model.meta` plus the Meilisearch enqueue. Ban reuses `setBanned`.
  - Training-data zip: the spoke's `/api/training-data/[versionId]` asks the main app's
    `trainingData.resolve` moderator endpoint for a signed URL as the moderator, streams the bytes itself,
    and JSZip unpacks them client-side. The resolve stays in the main app because `ModelFile.url` goes
    through the storage resolver with a delivery-worker fallback, which the spoke would have to re-derive.
  - Training Studio versions have no zip: their `Training Data` row points at the trained model. The
    version page reads their dataset from the training workflow and renders it with
    `$lib/components/WorkflowDataset.svelte`, shared with `/audit/training-data/workflow/[workflowId]`,
    and `trainingData.resolve` refuses that row.
  - Filters: username is an EXACT match (as in the main app), plus model id (deep link from the main-app model menu; an unusable id matches nothing), workflow id,
    created-date range and publishing status. Infinite scroll became cursor paging with a Next link, matching the other queues.
  - **Main-app trim:** deleted the page + its SCSS; removed `moderator.models.queryTraining`,
    `model.toggleCannotPublish`, `training.setAnnouncement` and their services/schemas
    (`getTrainingModelsForModerators`, `toggleCannotPublish`, `getTrainingModerationFeedSchema`).
    **Kept** `training.getAnnouncement` — the training form renders it.

## 4. Generation & training

- ~~**`/moderator/generation`**~~ — **removed**. The "Unavailable Resources" list was replaced by a
  per-version "Block generation" action on the model-version menu, backed by the
  `ModelVersionFlag.GenerationDisabled` bit on `ModelVersion.flags`. No page to migrate.
- [ ] **`/moderator/generation-config`** — `generation-config.tsx` + `components/Moderation/GenerationConfig/` (`GateRulesSection`, `GeneratorMessagesSection`, `target-inputs`) — flag: none
  - Procedures: `getGateRules`, `getGeneratorMessages` (queries); `saveGateRule`, `deleteGateRule`, `saveGeneratorMessage`, `deleteGeneratorMessage` (mutations)
  - Services: `generation/generation.service.ts` (the same names)
  - Schemas: `shared/generation/gates.ts` (`gateRuleSchema`), `shared/generation/messages.ts` (`generatorMessageSchema`)
  - Infra: **Redis** — sysRedis hashes `GENERATION.GATE_RULES` / `GENERATION.MESSAGES` (one field per entry, migrated on first use from `SYSTEM.FEATURES`; the status cards still read `SYSTEM.FEATURES`) **+ Flipt** (`GENERATION_TESTING`)
- [x] **`/moderator/generation-restrictions`** — **Migrated** to the spoke at
  **`/audit/generator-restrictions`** (label "Generator Restrictions"). Its `scam` type has since moved
  to **`/users/scam-restrictions`** (Users nav section, own grant); `?type=scam` redirects there.
  - Spoke: `user-restriction.service.ts` reads the queue with Kysely and writes suspicious matches to the
    SAME `system:suspicious-audit-matches` list (shared Redis, 1000-entry trim) that
    `userRestriction.getSuspiciousMatches` still serves `/moderator/suspicious-audit-matches` from.
  - Rulings go through the EXISTING `resolveRestriction` (`/api/mod/restriction/resolve`) — main owns the
    mute clear, the subscription, the notification and the session refresh in one write. Ban reuses
    `setBanned` and then upholds, as the main app did; an account already banned is upheld without a
    second ban. The bulk ruling retries a 429 once its `Retry-After` has passed.
  - Trigger prompts are highlighted by `@civitai/mod-utils/prompt-audit` server-side rather than by
    re-running each row's stored `matchedRegex` in the browser; the recorded match and regex still render
    beside the prompt.
  - **Not ported:** the "View Generations" drawer — it is built on
    `orchestrator.queryUserGeneratedImages` + `WorkflowData`, a port of its own. The user link goes to
    User Lookup instead.
  - **Main-app trim:** deleted the page; removed `userRestriction.getAll`, `.resolve` and
    `.saveSuspiciousMatches` with their schemas, and `UserGenerationsDrawer`. **Kept**
    `getSuspiciousMatches`/`clearSuspiciousMatches` (suspicious-audit-matches page) and
    `resolveUserRestriction` (the mod endpoint).
- [x] **`/moderator/review/training-data`** (index + `[versionId]`) — **Migrated** to the spoke at
  **`/audit/training-data`** and **`/audit/training-data/[versionId]`**.
  - Spoke: `training-moderation.service.ts` (`getTrainingReviewQueue`, `getTrainingVersionDetail`,
    `moderateTrainingData`). The detail read goes through the WRITE connection — `ModelFile.metadata` is
    TOASTed jsonb the logical subscriber drops on UPDATE, so on the replica `trainingResults` is empty.
  - Approve/deny releases the orchestrator's moderation gate for the workflow
    (`POST /v1/manager/workflows/{id}/moderation-gate`) and then
    POSTs the `resource-training-v2` webhook, because the orchestrator does not reliably fire it —
    without that an approved run stays Paused in our database.
  - **CSAM report ported**, but through a NEW main-app endpoint `/api/mod/csam/training-data-report`
    (`fileCsamReport`, split out of `createCsamReportHandler`): filing it also denies the run and
    soft-deletes the account, one transaction the spoke would have to re-derive.
  - **Not ported:** the index page's "Recheck Training Status" button — in the main app its click handler
    only invalidated the query and never called `modelVersion.recheckTrainingStatus`, so porting it would
    have ported a dead control. That procedure is untouched and still serves model owners.
  - **Main-app trim:** deleted both pages; removed `moderator.modelVersions.query`,
    `moderator.trainingData.approve`/`.deny`, `modelVersion.getTrainingDetails` and their handlers/
    schemas (`queryModelVersions`, `queryModelVersionsSchema`,
    `queryModelVersionsForModeratorHandler`, `getModelVersionForTrainingReviewHandler`,
    `handleApproveTrainingData`). **Kept** `handleDenyTrainingData` — the CSAM path calls it.
#### Audit-section follow-ups (from the five-agent review, 2026-08-18)

Deliberately deferred; none blocks the three pages above.

- **Two new permissions need granting on `/admin`:** `audit.ban.execute` and `csam.report.file`. Until
  someone ticks them, only `moderator:admin` can ban from an audit queue or file a CSAM report — the
  pages themselves are separately unreachable until their `NAVIGATION` paths are granted.
- **Prompt text renders verbatim.** An earlier revision ran it through `getPromptHighlightSegments` for
  category colouring, which normalises — decoding HTML entities and stripping combining marks — and so
  folded away the evasion being reviewed. Reverted: the trigger card now renders the stored string
  unchanged and highlights the recorded `matchedWord` by literal search (`HighlightedText.svelte`). The
  stored `matchedRegex` is still never executed; it is attacker-influenced text. This is about the
  audit trigger card. The minor and remix-source image queues and Image Lookup do highlight through `getPromptHighlightSegments`
  (categories from `reviewHighlightCategories` in `apps/moderator/src/lib/image-review.ts`), and Image
  Lookup shows the stored prompt beside the highlighted copy.
- **"Allowed to publish" widened.** The main app's Prisma `not: { path, equals: true }` compiled to SQL
  that excluded rows whose `meta` (or whose `cannotPublish` key) was null; the spoke's
  `IS DISTINCT FROM 'true'` includes them. The spoke's reading is almost certainly the intended one,
  but the two apps disagree while both exist.
- **Checkbox parsing is settled.** `checkboxField` in `$lib/server/query.ts` is the one parser, used by
  all three ban actions. `z.coerce.boolean()` is banned for checkboxes — it maps `"off"`/`"false"`/`"0"`
  to `true`, which on a ban means purging media the operator explicitly unticked.
- **`BanConfirmForm` now serves all three ban sites**, including `user-lookup`'s. Unban and purge kept
  their own blocks there — they have no fields and a different confirmation shape, and folding them in
  would mean a `mode` prop switching off two-thirds of the body.
- **Shared shapes extracted:** `TrainingAssetViewer` (fetch + progress + abort + revoke, used by both
  training pages for zip datasets), `Pager` (offset) and `CursorPager` (keyset) — plus `NumberedPager` (shadcn
  `Pagination`, for the image grids), added later,
  `HighlightedText`, and a single `ActionResult`. `TrainingDataSheet` moved page-local.
- **Both feature flags are retired.** `trainingModelsModeration` and `reviewTrainingData` had no reader
  left but a nav `hidden:` clause pointing at a redirect; removed from `feature-flags.service.ts` and
  from `ModerationNav`. Access is the spoke's role grants.
- **`handleDenyTrainingData` survives on one non-obvious caller** — the CSAM path in
  `csam.controller.ts`, no tRPC route. Do not sweep it as dead.

- [x] **`/moderator/prompt-audit-test`** — `prompt-audit-test.tsx` — **Migrated** to the spoke at
  **`/audit/prohibited-prompts`** (under the Audit nav group), **without** the "flag as suspicious" feature.
  The spoke reads ClickHouse directly (`prohibited-prompts.service.ts` → today's `prohibitedRequests` + per-user
  counts) and highlights each prompt via `getPromptHighlightSegments` server-side. Legacy page deleted;
  `/moderator/prompt-audit-test` redirects via the catchall. **Main-app cleanup:** removed the two orphaned
  `userRestriction` procedures (`getTodaysAuditResults`, `getTodaysUserCounts`); **kept** `saveSuspiciousMatches`
  (still used by generation-restrictions), `debugAudit`/`debugAuditPrompt`, and the ClickHouse client.
- [ ] **`/moderator/testing/model3d-seed`** — `testing/model3d-seed.tsx` — flag: none
  - Procedures: **none** — direct HTTP POST to `/api/testing/model3d-seed`
  - Services: recreate the `/api/testing/model3d-seed` handler → `upsertModel3DFromWorkflow`
  - Infra: **S3 + Cloudflare Images** (upload hooks) + the testing API endpoint
  - Notes: testing/seed tool, not in nav. Migrate only if 3D-model seeding is still needed — otherwise treat as excluded.

## 5. Cosmetics (grant only)

> Only **grant** is Tier 1. The cosmetic *store-management* pages are [Tier 2](#cosmetic-store).

- [x] **`/moderator/cosmetics/grant`** — `cosmetics/grant.tsx` — flag: none — **Migrated** (commit ef3023543, full cutover to spoke).
  - Procedures: `cosmetic.getPaged`, `user.getAll` (queries); `cosmetic.grantToUsers` (mutation)
  - Services: `cosmetic.service.ts` (`getPaginatedCosmetics`, `grantCosmeticsToUsers`, `grantCosmetics`); `user.controller.ts` user search
  - Schemas: `cosmetic.schema.ts` (`getPaginatedCosmeticsSchema`, `grantCosmeticsToUsersSchema`), `user.schema.ts` (`getAllUsersInput`)
  - Infra: **Postgres only** (idempotent INSERT … ON CONFLICT DO NOTHING)

---

# Tier 2 — Low priority

Real, working features the head moderator doesn't use or doesn't know about. Migrate after Tier 1.

## Challenges & contests

> Cluster funnels through **`challenge.service.ts`**.

- [ ] **`/moderator/challenges`** — `challenges.tsx` — flag: `challengePlatform`
  - Procedures: queries `getModeratorList`, `getSystemConfig`, `getJudges`; mutations `updateSystemConfig`, `endAndPickWinners`, `voidChallenge`, `delete`
  - Services: `challenge.service.ts` (`getModeratorChallenges`, `getChallengeSystemConfig`, `updateChallengeSystemConfig`, `getActiveJudges`, `endChallengeAndPickWinners`, `voidChallenge`, `deleteChallenge`)
  - Schemas: `challenge.schema.ts` (`getModeratorChallengesSchema`, `challengeQuickActionSchema`, `updateChallengeConfigSchema`, `deleteChallengeSchema`)
  - Infra: **Postgres + Redis (config cache) + notifications + buzz transactions** (winner payout)
- [ ] **`/moderator/challenges/create`** — `challenges/create.tsx` — flag: `challengePlatform`
  - Procedures: `getJudges`, `getEvents` (queries); `upsert` (mutation)
  - Services: `challenge.service.ts` (`getActiveJudges`, `getChallengeEvents`, `upsertChallenge`)
  - Schemas: `challenge.schema.ts` (`upsertChallengeSchema`, `getChallengeEventsSchema`)
  - Infra: **Postgres + S3** (cover image; creates a linked Collection in Contest mode)
- [ ] **`/moderator/challenges/[id]/edit`** — `challenges/[id]/edit.tsx` — flag: `challengePlatform`
  - Procedures: `getForEdit`, `getJudges`, `getEvents` (queries); `upsert` (mutation)
  - Services: `challenge.service.ts` (`getChallengeForEdit` + create's services)
  - Schemas: `base.schema.ts` (`getByIdSchema`) + create's schemas
  - Infra: **Postgres + S3**
- [ ] **`/moderator/challenges/events`** — `challenges/events.tsx` — flag: `challengePlatform`
  - Procedures: `getEvents` (query); `upsertEvent`, `deleteEvent` (mutations)
  - Services: `challenge.service.ts` (`getChallengeEvents`, `upsertChallengeEvent`, `deleteChallengeEvent`)
  - Schemas: `challenge.schema.ts` (`getChallengeEventsSchema`, `upsertChallengeEventSchema`, `deleteChallengeSchema`, `challengeEventTitleColors`)
  - Infra: **Postgres only**
- [ ] **`/moderator/challenges/playground`** — `challenges/playground.tsx` — flag: `challengePlatform`
  - Procedures: `getJudges`, `getModeratorList` (queries); `playgroundGenerateContent`, `playgroundReviewImage`, `playgroundPickWinners` (mutations)
  - Services: `challenge.service.ts` (playground methods) + `games/daily-challenge/generative-content.ts` (`generateArticle`, `generateReview`, `generateWinners`) + `daily-challenge.utils.ts` (judging config) + `template-engine.ts`
  - Schemas: `challenge.schema.ts` (`playgroundGenerateContentSchema`, `playgroundReviewImageSchema`, `playgroundPickWinnersSchema`)
  - Infra: **Postgres + AI/LLM (OpenRouter) + Cloudflare Images**
  - Notes: LLM-heavy; depends on template engine + judging config.
- [ ] **`/moderator/contests`** (index) — `contests/index.tsx` — flag: `profileCollections`
  - Procedures: `collection.getInfinite` (query, via `useQueryCollections`)
  - Services: `collection.service.ts` → `getAllCollectionsInfinite` (filtered `CollectionMode.Contest`)
  - Schemas: `collection.schema.ts` (`getAllCollectionsInfiniteSchema`), `CollectionSort` enum
  - Infra: **Postgres only**
- [ ] **`/moderator/contests/bans`** — `contests/bans.tsx` — flag: none
  - Procedures: `user.getAll` (query); `user.toggleBan` (mutation)
  - Services: `user.service.ts` (`getUsers`, `updateUserById`), `participation-ban.service.ts` (`setParticipationBan`), `auth/session-invalidation.ts` (`refreshSession`)
  - Schemas: `user.schema.ts` (`getAllUsersInput`, `toggleBanUserSchema`)
  - Infra: **Postgres only** (stores `user.meta.contestBanDetails`; session refresh after toggle)
- [ ] **`/moderator/auctions`** — `auctions.tsx` — flag: `auctionsMod`
  - Procedures: `auction.modGetAuctionBases` (query); `auction.modUpdateAuctionBase` (mutation)
  - Services: `auction.service.ts` (`getAuctionBases`, `updateAuctionBase`)
  - Schemas: `auction.schema.ts` (`getAuctionBasesInput`, `updateAuctionBaseInput`)
  - Infra: **Postgres only** (edits affect new auctions only, not running ones)

## Cosmetic store

> Cluster funnels through **`cosmetic-shop.service.ts`**. (Grant is Tier 1.)

- [ ] **`/moderator/cosmetic-store`** (index) — `cosmetic-store/index.tsx` — flag: none — **navigation only, no backend**
- [ ] **`/moderator/cosmetic-store/badges`** — `cosmetic-store/badges/index.tsx` — flag: none
  - Procedures: `productBadge.getProductsWithBadges`, `productBadge.getBadgeHistory` (queries); `productBadge.upsertProductBadge` (mutation)
  - Services: `product-badge.service.ts` (`getProductsWithBadges`, `getBadgeHistory`, `upsertProductBadge`, `resizeBadgeImage`, `syncActiveBadgeMetadata`)
  - Schemas: `product-badge.schema.ts` (`getProductsWithBadgesInput`, `getBadgeHistoryInput`, `upsertProductBadgeInput`)
  - Infra: **Postgres + Cloudflare Images + Orchestrator (image conversion) + S3**
- [ ] **`/moderator/cosmetic-store/cosmetics`** — `cosmetic-store/cosmetics/index.tsx` — flag: none
  - Procedures: `cosmetic.getPaged`, `cosmeticShop.getPreviewImages`, `userProfile.get` (queries)
  - Services: `cosmetic.service.ts` → `getPaginatedCosmetics`; `cosmetic-shop.service.ts` → `getUserPreviewImagesForCosmetics`
  - Schemas: `cosmetic.schema.ts` (`getPaginatedCosmeticsSchema`), `cosmetic-shop.schema.ts` (`getPreviewImagesInput`)
  - Infra: **Postgres only**
- [ ] **`/moderator/cosmetic-store/products`** — `cosmetic-store/products/index.tsx` — flag: none
  - Procedures: `cosmeticShop.getShopItemsPaged` (query); `cosmeticShop.deleteShopItem` (mutation)
  - Services: `cosmetic-shop.service.ts` (`getPaginatedCosmeticShopItems`, `deleteCosmeticShopItem`)
  - Schemas: `cosmetic-shop.schema.ts` (`getPaginatedCosmeticShopItemInput`), `base.schema.ts` (`getByIdSchema`)
  - Infra: **Postgres only** (delete blocked if purchases exist)
- [ ] **`/moderator/cosmetic-store/products/create`** — `cosmetic-store/products/create.tsx` — flag: none
  - Procedures: `cosmeticShop.upsertShopItem`, `cosmeticShop.upsertCosmetic` (mutations, via `CosmeticShopItemUpsertForm`)
  - Services: `cosmetic-shop.service.ts` (`upsertCosmeticShopItem`, `upsertCosmetic`)
  - Schemas: `cosmetic-shop.schema.ts` (`upsertCosmeticShopItemInput`, `upsertCosmeticInput`)
  - Infra: **Postgres + Image service**
- [ ] **`/moderator/cosmetic-store/products/[id]/edit`** — `cosmetic-store/products/[id]/edit.tsx` — flag: none
  - Procedures: `cosmeticShop.getShopItemById` (query); `upsertShopItem`, `upsertCosmetic` (mutations)
  - Services: `cosmetic-shop.service.ts` (`getShopItemById`, `upsertCosmeticShopItem`, `upsertCosmetic`)
  - Schemas: `base.schema.ts` (`getByIdSchema`), `cosmetic-shop.schema.ts` (upsert inputs)
  - Infra: **Postgres + Image service.** SSG prefetch; dbRead→dbWrite fallback on read miss.
- [ ] **`/moderator/cosmetic-store/sections`** — `cosmetic-store/sections/index.tsx` — flag: none
  - Procedures: `cosmeticShop.getAllSections` (query); `cosmeticShop.updateSectionsOrder`, `cosmeticShop.deleteShopSection` (mutations)
  - Services: `cosmetic-shop.service.ts` (`getShopSections`, `reorderCosmeticShopSections`, `deleteCosmeticShopSection`)
  - Schemas: `cosmetic-shop.schema.ts` (`getAllCosmeticShopSections`, `updateCosmeticShopSectionsOrderInput`), `base.schema.ts` (`getByIdSchema`)
  - Infra: **Postgres only** (reorder via `UNNEST … WITH ORDINALITY`)
- [ ] **`/moderator/cosmetic-store/sections/create`** — `cosmetic-store/sections/create.tsx` — flag: none
  - Procedures: `cosmeticShop.upsertShopSection` (mutation, via `CosmeticShopSectionUpsertForm`)
  - Services: `cosmetic-shop.service.ts` → `upsertCosmeticShopSection`; `image.service.ts` → `createEntityImages`, `enqueueImageIngestion`
  - Schemas: `cosmetic-shop.schema.ts` (`upsertCosmeticShopSectionInput`)
  - Infra: **Postgres + Image service** (section requires an image, enqueued for async ingestion)
- [ ] **`/moderator/cosmetic-store/sections/[id]/edit`** — `cosmetic-store/sections/[id]/edit.tsx` — flag: none
  - Procedures: `cosmeticShop.getSectionById` (query); `cosmeticShop.upsertShopSection` (mutation)
  - Services: `cosmetic-shop.service.ts` (`getSectionById`, `upsertCosmeticShopSection`) + image helpers
  - Schemas: `base.schema.ts` (`getByIdSchema`), `cosmetic-shop.schema.ts` (`upsertCosmeticShopSectionInput`)
  - Infra: **Postgres + Image service.** Section items via delete-all-then-insert on join table.

## Rewards, Buzz & cash

- [ ] **`/moderator/rewards`** (index) — `rewards/index.tsx` — flag: none
  - Procedures: `purchasableReward.getModeratorPaged` (query)
  - Services: `purchasable-reward.service.ts` → `getPaginatedPurchasableRewardsModerator`
  - Schemas: `purchasable-reward.schema.ts` (`getPaginatedPurchasableRewardsModeratorSchema`)
  - Infra: **Postgres only** — ⚠️ commented out in `ModerationNav.tsx`
- [ ] **`/moderator/rewards/create`** — `rewards/create.tsx` — flag: none
  - Procedures: `purchasableReward.upsert` (mutation)
  - Services: `purchasable-reward.service.ts` → `purchasableRewardUpsert`
  - Schemas: `purchasable-reward.schema.ts` (`purchasableRewardUpsertSchema`)
  - Infra: **Postgres + S3 (cover) + Buzz service**
- [ ] **`/moderator/rewards/update/[id]`** — `rewards/update/[id].tsx` — flag: none
  - Procedures: `purchasableReward.getById` (query); `purchasableReward.upsert` (mutation)
  - Services: `purchasable-reward.service.ts` (`getPurchasableReward`, `purchasableRewardUpsert`)
  - Schemas: `base.schema.ts` (`getByIdSchema`), `purchasable-reward.schema.ts` (`purchasableRewardUpsertSchema`)
  - Infra: **Postgres + S3 + Buzz service.** SSG prefetch.
- [ ] **`/moderator/rewards-bonus-events`** — `rewards-bonus-events.tsx` — flag: none
  - Procedures: `rewardsBonusEvent.getPaged` (query); `rewardsBonusEvent.delete` (+ `upsert` via modal) (mutations)
  - Services: `rewards-bonus-event.service.ts` (`getRewardsBonusEventsPaged`, `deleteRewardsBonusEvent`, `getRewardsBonusEventById`, `upsertRewardsBonusEvent`)
  - Schemas: `rewards-bonus-event.schema.ts` (`getRewardsBonusEventsPagedSchema`, `upsertRewardsBonusEventSchema`), `base.schema.ts` (`getByIdSchema`)
  - Infra: **Postgres only** (in-memory cache, 5-min TTL, busted on upsert/delete)
- [ ] **`/moderator/buzz-withdrawal-requests`** — `buzz-withdrawal-requests.tsx` — flags: `creatorsProgram` (router), `buzzWithdrawalTransfer` (transfer/revert buttons)
  - Procedures: `buzzWithdrawalRequest.getPaginated` (query); `buzzWithdrawalRequest.update` (mutation)
  - Services: `buzz-withdrawal-request.service.ts` (`getPaginatedBuzzWithdrawalRequests`, `updateBuzzWithdrawalRequest`)
  - Schemas: `buzz-withdrawal-request.schema.ts` (`getPaginatedBuzzWithdrawalRequestSchema`, `updateBuzzWithdrawalRequestSchema`, `buzzWithdrawalRequestHistoryMetadataSchema`)
  - Infra: **Postgres + Redis + Stripe (transfer reversal) + Tipalti + Axiom + notifications**
  - Notes: **deprecated** (replaced by cash-management) and commented out in nav. Likely **don't migrate** — confirm before investing.
- [ ] **`/moderator/cash-management`** — `cash-management.tsx` — flag: `cashManagement`
  - Procedures: `moderator.cash.getCashForUser`, `moderator.cash.getWithdrawalHistory`, `user.getCreator` (queries); `moderator.cash.adjustBalance`, `moderator.cash.updateWithdrawal` (mutations)
  - Services: `creator-program.service.ts` (`getCash`, `getWithdrawalHistory`, `modAdjustCashBalance`, `updateCashWithdrawal`)
  - Schemas: `creator-program.schema.ts` (`modCashAdjustmentSchema`, `updateCashWithdrawalSchema`)
  - Infra: **Postgres + Buzz service + ClickHouse (subscription tier) + Axiom**
  - Notes: new system replacing buzz-withdrawal-requests; tier caps via ClickHouse; manual Tipalti refund path
- [ ] **`/moderator/code-gifts`** — `code-gifts.tsx` — flag: none
  - Procedures: `redeemableCode.getAllGiftNotices` (query); `redeemableCode.deleteGiftNotice`, `redeemableCode.upsertGiftNotice` (mutations)
  - Services: `redeemableCode.service.ts` (`getAllGiftNotices`, `deleteGiftNotice`, `upsertGiftNotice`)
  - Schemas: `redeemableCode.schema.ts` (`upsertGiftNoticeSchema`, `deleteGiftNoticeSchema`, `giftNoticeSchema`)
  - Infra: **Postgres only** (notices in `KeyValue` table)

## Other low-priority

- [ ] **`/moderator/announcements`** — `announcements.tsx` — flag: `announcements`
  - Procedures: `announcement.getAnnouncementsPaged` (query); `announcement.deleteAnnouncement` (+ `upsertAnnouncement` via modal) (mutations)
  - Services: `announcement.service.ts` (`getAnnouncementsPaged`, `deleteAnnouncement`, `upsertAnnouncement`)
  - Schemas: `announcement.schema.ts` (`upsertAnnouncementSchema`, `getAnnouncementsPagedSchema`, `getCurrentAnnouncementsSchema`)
  - Infra: **Postgres + Redis** (cache bust)
- [ ] **`/moderator/home-blocks/featured-collections`** — `home-blocks/featured-collections.tsx` — flag: none
  - Procedures: `homeBlock.getFeaturedCollectionsPool` (query); `addCollectionToFeaturedPool`, `removeCollectionFromFeaturedPool`, `acknowledgeFeaturedCollection` (mutations)
  - Services: `home-block.service.ts` (`getFeaturedCollectionsPool`, `add/remove/acknowledge…`, `computeFeaturedCollectionsState`, `getOrCreateFeaturedCollectionsSystemBlock`)
  - Schemas: `home-block.schema.ts` (`toggleFeaturedCollectionInputSchema`, `homeBlockMetaSchema`)
  - Infra: **Postgres + Redis** (`homeBlockCacheBust`); coupled to a background job that computes featured state
- [ ] **`/moderator/service-status`** — `service-status.tsx` — flag: `serviceStatus`
  - Procedures: `generation.getStatusModerator`, `training.getStatusModerator` (queries); `generation.setStatus`, `training.setStatus` (mutations)
  - Services: `generation/generation.service.ts` (`getGenerationStatus`, `setGenerationStatus`); `training.service.ts` (`getTrainingServiceStatus`, `setTrainingServiceStatus`)
  - Schemas: `generation.schema.ts` (`generationStatusModeSchema`), `training.schema.ts` (`trainingServiceStatusSchema`)
  - Infra: **Redis (sysRedis)** only; edge-cache bust (`generation-status`). Fail-open reads, fail-loud writes.
- [ ] **`/moderator/duplicate-hashes`** — `duplicate-hashes.tsx` — flag: none
  - Procedures: **none** — raw SQL in `getServerSideProps`
  - Infra: **Postgres only** (raw `dbRead.$queryRaw`)
  - Notes: SSR-only; port the raw SQL to Kysely in a `load`. Lightweight. Orphaned — not in nav.
- [ ] **`/moderator/suspicious-audit-matches`** — `suspicious-audit-matches.tsx` — flag: none
  - Procedures: `userRestriction.getSuspiciousMatches` (query); `userRestriction.clearSuspiciousMatches` (mutation) — **logic inline in `user-restriction.router.ts`**, no service file
  - Infra: **Redis only** (sysRedis list `SYSTEM.SUSPICIOUS_AUDIT_MATCHES`, latest 1000)
  - Notes: extract inline router logic into a service; JSON download is client-side blob. Not in nav.
- [ ] **`/moderator/research/rater-sanity`** — `research/rater-sanity.tsx` — flag: none
  - Procedures: `research.raterGetSanityImages` (query); `research.raterUpdateSanityImages` (mutation) — **logic inline in router**
  - Services: extract inline logic (`getSanityIds` helper)
  - Schemas: `research.schema.ts` (`raterUpdateSanityImagesSchema`)
  - Infra: **Postgres (raw SQL on `Image`) + Redis (sysRedis `RATINGS_SANITY_IDS` set)**
  - Notes: not on the head-mod list; commented out in nav + research-only — parked here pending confirmation (could be excluded).

- [ ] **`/moderator/huggingface-import`** — `huggingface-import.tsx` + `components/Moderation/HuggingFaceImport/` — flag: none (`requireModerator`) — **added 2026-09-14, after this inventory was taken**
  - Procedures: `huggingFaceImport.getAll`, `getCounts`, `getConfig` (queries); `lookup`, `enqueue`, `attach`, `detach`, `delete`, `renameGroup`, `retry`, `cancel`, `setConfig` (mutations)
  - Services: `huggingface.service.ts` (HF API client), `huggingface-import.service.ts` (queue + resumable multipart transfer), `huggingface-import-config.service.ts` (transfer settings)
  - Schemas: `huggingface-import.schema.ts`
  - Infra: **Postgres (`HuggingFaceImport`) + S3/B2 multipart + Redis (sysRedis transfer config) + the `process-huggingface-imports` cron**
  - Notes: a port moves the page, not the transfer — the cron and the model-file create path (`createFileHandler` for the tRPC surfaces, `createModelFile` for the cron's auto-attach; both carry the scan + hash submission) stay in the main app, so this is delegate-shaped if it moves at all.

---

# Excluded — will not migrate

## Payments (Paddle) — dropped

Per decision: **no Paddle pages in the moderator app.** Paddle adjustment/customer tooling stays in the
main app (or moves to a Retool/admin surface), not here.

- [ ] ~~`/moderator/paddle/adjustments`~~ — read-only Paddle refunds/cashbacks/chargebacks viewer. **Not migrating.**
- [ ] ~~`/moderator/paddle/customer/[paddleCustomerId]`~~ — Paddle-customer → user redirect utility. **Not migrating.**

## Dev scaffolds

Client-only playgrounds/demos with no backend slice and no production value:

- [ ] ~~`/moderator/aspect-ratio-explorer`~~ — client-only AR calculator (localStorage)
- [x] ~~`/moderator/link-demo`~~ — Civitai Link demo (`useCivitaiLink`). **Deleted**, not migrated: it walked through the retired A1111 "SD Settings → Civitai tab" pairing flow.
- [ ] ~~`/moderator/test`~~ — UI playground (slots, upload, Headless UI)
- [ ] ~~`/moderator/test2`~~ — slot-system reference demo

---

## Shared backend services

Several services back **multiple** pages. Port these once, early, to unblock whole clusters
(★ = backs Tier 1 pages; the rest back only Tier 2):

| Service | File | Pages it backs |
|---|---|---|
| ★ **Image** | `image.service.ts` (~7.9K lines) | images, to-ingest, image-tags, image-rating-review, downleveled-review, ingestion-error-review, comics-review, cosmetic section image ingestion |
| ★ **Report** | `report.service.ts` | reports, images (appeals + bulk status), comics-review |
| ★ **User** | `user.service.ts` | cosmetics/grant, generation-restrictions, csam (+ Tier 2 contests/bans) |
| ★ **Generation** | `generation/generation.service.ts` | generation, generation-config (+ Tier 2 service-status) |
| ★ **Notification / Email / Session-invalidation** | `notification.service.ts`, email templates, `auth/session-invalidation.ts` | strikes, reports, generation-restrictions (+ Tier 2 contests/bans, buzz-withdrawal) |
| **Cosmetic shop** | `cosmetic-shop.service.ts` | the 8 cosmetic-store management pages (Tier 2) |
| **Challenge** | `challenge.service.ts` | all 6 challenge pages (Tier 2) |
| **Creator program** | `creator-program.service.ts` | cash-management (Tier 2) |

## Cross-cutting infra to wire (cherry-pick model)

Pull the `@civitai/*` package + env only when a migrated page actually needs it:

- **Redis** (`@civitai/redis`, `REDIS_URL`+`REDIS_SYS_URL`) — blocklists, scanner-policies, generation-config, strikes, prompt-audit-test, suspicious-matches, rater-sanity, model caching (+ Tier 2 announcements, home-blocks, service-status)
- **ClickHouse** (`@civitai/clickhouse`) — scanner-audit, csam/external, prompt-audit-test, strikes (user scores) (+ Tier 2 cash-management)
- **Meilisearch** — models, images (moderate), image-tags, comics
- **S3** — images (pHash), scanner-policies, csam, training-data, model3d-seed (+ Tier 2 cosmetic images, rewards, challenges)
- **Orchestrator client** (`ORCHESTRATOR_ACCESS_TOKEN`) — scanner-audit detail, csam/external, training-data review (+ Tier 2 product badges)
- **External report APIs** — NCMEC CyberTipline (`@civitai/cybertipline-tools`) — csam/external
- **LLM (OpenRouter)** — challenges/playground (Tier 2)
- **Stripe / Tipalti** — buzz-withdrawal, cash-management (Tier 2). *(Paddle dropped entirely.)*
- **Flipt** — generation-config
- **Axiom** (`@civitai/axiom`) — generation-restrictions, training-data (+ Tier 2 buzz-withdrawal, cash-management)
- **Signals** — scanner-policies (test-run progress)

### Recurring porting gotchas

- **Inline router logic** (no service file) needs extraction into a service before porting: `suspicious-audit-matches`, `generation-restrictions`, `prompt-audit-test`, `rater-sanity`, `comics.getModReviewQueue`, `tag.getManagableTags`.
- **Raw SQL** (Prisma `$queryRaw`) must be re-expressed in Kysely: strikes aggregations, duplicate-hashes, tags, image NSFW (`update_nsfw_levels_new`), cosmetic reorder (`UNNEST … WITH ORDINALITY`), grant (`ON CONFLICT`).
- **`/api/download/training-data/{versionId}`** and **`/api/testing/model3d-seed`** are plain API routes, not tRPC — migrate separately.
- **Feature flags** drove gating in the old app; decide the equivalent gating mechanism in the SvelteKit app (the auth `isModerator` guard already covers access; per-feature flags need a port or removal).
