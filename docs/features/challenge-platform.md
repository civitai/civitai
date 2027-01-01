# Challenge Platform

Canonical reference for how Civitai's challenge platform works: automated daily/system challenges,
moderator-created challenges, and user-created ("public") challenges, all AI-judged. This is the
single source of truth — it supersedes the former `daily-challenge.md`,
`dynamic-challenge-judging-categories.md`, `dynamic-judging-categories-plan.md`,
`challenge-design-questions.md`, and the public/user-challenge plan+spec docs.

Anything not yet live is tagged **(deferred)**.

---

## 1. Overview

A challenge is a time-boxed, AI-judged creative contest around one or more community models.
Challenges live in the `Challenge` table; entries are `CollectionItem` rows in each challenge's
Contest-mode collection. An LLM (via the Civitai LLM client) generates challenge content and scores
entries/winners.

`Challenge.source` (`ChallengeSource` enum) determines origin and behavior:

| Source | Origin | Judging | Funding |
|---|---|---|---|
| `System` | AI-generated daily challenges (cron) | The day's rubric set: scheduled, rotating, or the fixed default (§3 Daily plan) | Platform prizes |
| `Mod` | Moderator-created | Stored categories, or the fixed default | Mod-configured |
| `User` | User-created ("public") | Creator-defined **weighted categories** | **Entry-fee funded** |

Two Flipt flags gate the surface:

- **`challenge-platform-enabled`** (feature flag `challengePlatform`) — the whole platform (router, page SSR, nav, job start).
- **`user-challenges`** (feature flag `userChallenges`) — user creation + management. **This is the flag rolled out to testers via segmented rollout.**

Judging is category-driven for **all** sources (no feature flag): any challenge that stores `judgingCategories` is judged by them; the rest fall back to the default four.

---

## 2. Architecture & key files

**Server**
- `src/server/jobs/daily-challenge-processing.ts` — challenge setup + `reviewEntries()` (entry validation + AI scoring), `getJudgedEntries` ranking, `startScheduledChallenge` activation.
- `src/server/jobs/challenge-auto-queue.ts` — `ensureChallengeHorizon()` (30-day pipeline).
- `src/server/jobs/challenge-activation.ts` — `runChallengeActivation()` (Scheduled → Active).
- `src/server/jobs/challenge-completion.ts` — `runChallengeCompletion()` (winner picking).
- `src/server/games/daily-challenge/generative-content.ts` — LLM content + review generation, rubric injection.
- `src/server/games/daily-challenge/daily-challenge.utils.ts` — `getChallengeConfig()`, state helpers.
- `src/server/games/daily-challenge/daily-challenge-scoring.ts` — weighted scoring utils.
- `src/server/games/daily-challenge/challenge-helpers.ts` — DB helpers, collection creation, winner management.
- `src/server/services/challenge-category.service.ts` — DB-backed category library + rubric resolution.
- `src/server/games/daily-challenge/challenge-funding.ts` / `challenge-pool.ts` — entry-fee charge/refund, pool math.
- `src/server/services/challenge.service.ts` — CRUD, mod actions, user procedures, detail assembly.
- `src/server/routers/challenge.router.ts` · `src/server/schema/challenge.schema.ts`.
- `src/shared/constants/challenge.constants.ts` — presets, keys, judge whitelist, economics constants.
- `src/server/flipt/client.ts` — flag keys.

**Client**
- `src/components/Challenge/ChallengeUpsertForm.tsx` (unified create/edit, `variant` prop), `CategoryWeights.tsx`, `ChallengeContextMenu.tsx`, `ChallengeSubmitModal.tsx`, `challenge.utils.ts`.
- `src/components/Cards/ChallengeCard.tsx`.
- `src/pages/challenges/index.tsx` (feed + "Your Challenges" personal view), `src/pages/challenges/[id]/[[...slug]].tsx` (detail), `src/pages/challenges/[id]/edit.tsx`, `src/pages/challenges/create.tsx`, `src/pages/moderator/challenges.tsx`.

**Config source**: `getChallengeConfig()` reads `REDIS_SYS_KEYS.DAILY_CHALLENGE.CONFIG` from sysRedis with a code-default fallback (fail-open). LLM prompt text comes from the `ChallengeType` table; judge personas from `ChallengeJudge`.

**Debug**: `/api/testing/daily-challenge` (actions: `article`, `collection`, `review`, `winners`, `complete-review`, `complete-challenge`, `create-challenge`) — guarded by `WEBHOOK_TOKEN`.

---

## 3. Lifecycle & states

`ChallengeStatus`:

```
Scheduled → Active → Completing → Completed
    ↓          ↓
Cancelled   Cancelled
```

- **Scheduled** — funded, waiting for `startsAt`. The only state a user challenge may be edited/deleted in.
- **Active** — accepting submissions (between `startsAt` and `endsAt`).
- **Completing** — winner-picking in progress; guards against duplicate processing.
- **Completed** — winners announced (terminal).
- **Cancelled** — voided before completion (terminal); hidden from public, visible to mods.

Transitions are date/job-driven and enforced at the application layer only (no DB constraints).

### Completion: what a failed run leaves, and how the retry resumes

Completion (`pickWinnersForChallenge`, and the moderator's End challenge for the legacy engine) is a
sequence of steps with side effects and no transaction across them. A failure leaves the challenge in
`Completing` with the steps before it done. The retry does not undo them: it resumes from what they
recorded. Closing the collection is how the deadline is enforced, so a failed completion never
reopens it.

| Step | Safe to have run before a later failure? | What makes the retry safe |
|---|---|---|
| Claim (`Active` → `Completing`) | Yes | Counts `metadata.completion.attempts`; released only by the backoff reset or a moderator retry, both guarded on the claim stamp |
| Refund unjudgeable paid reviews | Yes | Keyed per entry (`challengeReviewRefundTxId`) |
| Close the collection | Yes | Idempotent; the challenge has ended either way |
| Judge | Yes | Pairwise verdicts persist and are reused; the legacy engine re-judges only while no winner rows exist |
| Winner rows | Yes | Written whole or not at all (`createChallengeWinners`), under a lock on the claim stamp; the retry reuses them |
| Winner payouts | Yes | Keyed by the stored place (`winnerPayoutExternalId`) |
| Participation prizes | Yes | Keyed per user (`challenge-entry-prize-<challenge>-<user>`) |
| Zero-entry refund (user challenges) | Yes | Reverses the actual charges by transaction-id prefix (`refundUserChallengeFunds`); never a fresh credit |
| Mark `Completed` | — | Guarded on the claim stamp on the cron path; the moderator legacy path's write is not guarded and records the metadata it read before its claim |
| Notify winners | Yes | Keyed per place, and after `Completed` |

A step added to this path names its retry key in this table.

**Retry and alert.** The hourly `challenge-completion` job releases a `Completing` claim once its
backoff runs out: 1, 2, 3, 6, 11 and 22 hours after successive attempts, then daily. Each failure logs
`challenge-completion` to Axiom with its `attempt`. Every 6 hours `challenge-health-check` posts to the
mod Discord channel for any challenge that has failed 3 or more times, and for any ended challenge
still `Active` 4 hours after `endsAt`. A moderator can retry a challenge whose claim is older than
40 minutes by clicking End challenge again.

**Scheduling / queue**
- Horizon = **30 days**; `challenge-auto-queue` tops up `System` challenges so it's always full. Mod/user challenges in the window count toward the total.
- Auto-created challenges are inserted directly as **Scheduled** (never Draft); the horizon query counts Scheduled only.
- **Unlimited concurrent active challenges** — jobs process each independently with per-challenge error isolation.
- `visibleAt` controls public feed appearance (default 7 days before `startsAt`; user challenges = `now()`).
- Active-challenge edits are restricted to non-competitive fields.

**Daily plan** (`src/server/games/daily-challenge/daily-schedule.ts`, `daily-plan.ts`) — what each System daily is
generated and judged with, resolved at creation by `resolveDailyPlan`:
- **Schedule:** `DAILY_CHALLENGE_SCHEDULE` maps a UTC start date to an occasion, a one-line brief, a rubric set and a
  judge (by name; ids differ per environment). December 2026 is filled in, with comedy once a week. The occasion goes to the article writer as the creative angle on top
  of the featured resource; the theme rules still anchor the theme to the resource. A missing judge name falls back
  to the default judge.
- **Rotation:** an unscheduled date gets `pickDailyRubricSet(date)`, a pure function of the date: comedy on
  Fridays, the other ten sets cycled by day number so two days running never share a set; default judge.
- **Rubric sets:** `DAILY_RUBRIC_SETS` (`challenge.constants.ts`), theme 50 in every set; `comedy` is
  `DEFAULT_CATEGORY_ROWS` itself. The set is stored as the challenge's `judgingCategories`, shown in the Judging
  panel, and recorded in `metadata.dailyPlan` (`setKey`, `source`, `judgeName`, `occasion`).
- **Brakes:** Flipt `daily-challenge-schedule` (calendar entries) and `daily-challenge-rubric-rotation`
  (unscheduled days), read once per creation batch. Both default-off: off, unknown or unreachable gives the fixed
  rubric and default judge. The reschedule route reads them too; rows already written change only when
  the route rewrites them.
- **Already-queued rows:** `/api/admin/reschedule-daily-challenges` (webhook token) re-plans Scheduled System dailies
  that have not started, have no entries and are not yet visible. GET is a dry run that returns each proposal with
  the row's current values and their hash (keep the response: it is the only copy of the old rows), and returns a
  proposal the POST would reject (such as a generated article with no title) as that row's error; POST applies
  exactly the reviewed proposals, re-deriving rubric and judge server-side and refusing a row that changed.
  `rubricOnly=true` changes only rubric and judge, and may touch a visible daily that has not started;
  `mode=defaults&rubricOnly=true` puts rubric and judge back to the default.
- **Hand edits to a queued daily** (applied by hand per environment, like §9):
  - *Open the model requirement:* set `modelVersionIds` to `'{}'`; an empty list skips the resource check
    everywhere (§4). The generated article is written around the required resource, so edit its text in the same
    change.
  - *Replace the cover:* do what creation does. `duplicateImage()` (`daily-challenge-processing.ts`) copies the
    source image as a postless `Image` owned by the judge's user, and both `Challenge.coverImageId` and the
    challenge collection's `Collection.imageId` point at the copy. Point both at a new copy, not at the source.
    The copy shares the source's file URL, so keep the source image and its post.
- **Generated covers** (`challenge-cover-gen.ts`, flag `daily-challenge-generated-cover`): a system daily is
  still created with the showcase copy as its cover, and the `daily-challenge-cover` job replaces it with one
  drawn for the day's theme before it goes public. State is `Challenge.metadata.coverGen`: `pending` →
  `submitting` → `generating` → `staging` → `scanning` → `done`, or `fallback`, which keeps the current
  cover: the showcase copy, or after a theme rewrite of a `done` row, the cover generated for the old theme.
  - *Who gets one:* dailies created while the flag is on and more than 2 hours from `visibleAt`, and queued
    Scheduled system dailies starting on or after 2027-01-01 whose cover is still creation's copy (postless,
    owned by the judge's user). A moderator's own cover is never replaced.
  - *Per daily:* an LLM writes an image prompt from the title, theme, invitation and occasion; one Nano Banana 3
    workflow makes 4 images (a failed, expired, cancelled, stuck or unsubmittable workflow gets one more try on
    Nano Banana Pro; a scan still unfinished after 2 hours gets one more 2-hour wait on the same images). Outputs the orchestrator rated above PG are dropped, and an `outputs` log line (`daily-challenge-cover`)
    counts what came back and why the others were not staged; the rest are stored as bare
    images owned by the judge's user and scanned. A vision LLM picks the one that best shows the theme among
    those that pass the cover rule (`challengeCoverImageSql`), are not a person of interest, are `Scanned` and
    are `nsfwLevel` 1.
  - *The swap* is one statement: `Challenge.coverImageId` and the collection's `Collection.imageId` move to the
    winner, and only while the challenge is Scheduled, before `visibleAt`, and its cover is still
    `coverGen.expectedCoverId`. Otherwise the row ends in `fallback`.
  - *Brakes:* the flag (off: creation writes no `coverGen` and the job does nothing), the site generation
    kill switch, a Buzz budget per UTC day (`DAILY_BUZZ_BUDGET`), at most 12 submissions per UTC day and 3 per
    tick, and a breaker that pauses submissions for 30 minutes after 5 infrastructure failures in an hour. The
    budget check adds the orchestrator's dry-run price of the next workflow to what the day's
    `daily-challenge-cover` workflows have cost, read from the orchestrator, so a cache eviction cannot reset it
    and a workflow whose submit reply was lost still counts; it submits nothing when either read fails. A row
    stuck mid-move for 30 minutes falls back and is never resubmitted. Alerts (Axiom
    `daily-challenge-cover.alert`): breaker, ceiling, budget, an unreadable brake, and a high fallback share
    among recent dailies.
  - *A theme rewrite* by the reschedule route restarts a daily's `coverGen` at `pending`, unless its cover is no
    longer the one the job expects (a moderator's own) or the row was rolled back.
  - *Rollback:* turn the flag off, then by hand set `coverImageId` and `Collection.imageId` back to
    `coverGen.fallbackImageId` on Scheduled rows whose cover is still the generated one, and mark them
    `rolledBack`.

**Runtime jobs**

| Job | Schedule | Function |
|---|---|---|
| `daily-challenge-setup` | `0 22 * * *` (10 PM UTC) | `createUpcomingChallenge()` — AI-generate next system challenge (if none upcoming) |
| `challenge-auto-queue` | `0 6 * * *` (6 AM UTC) | `ensureChallengeHorizon()` — maintain 30-day horizon |
| `daily-challenge-cover` | `*/15 * * * *` | `runDailyChallengeCoverTick()` — generated covers for system dailies (§3 Generated covers) |
| `daily-challenge-process-entries` | `*/10 * * * *` | `reviewEntries()` — validate + AI-score across all active challenges |
| `challenge-activation` | `0 * * * *` (hourly) | `runChallengeActivation()` — Scheduled → Active at `startsAt` |
| `challenge-completion` | `0 * * * *` (hourly) | `runChallengeCompletion()` — pick winners past `endsAt` |

**Moderator quick actions** (replace manual status edits): Scheduled → *Cancel*; Active → *End & Pick Winners* / *Void*; terminal states → none. End/void/pick-winners is **moderator-only for all sources**, including user challenges ("mods own ending").

**Re-judge Entries** (Active, before `endsAt`; `challenge.rejudge`) deletes the judge's comments, reactions, tags and scores on every judged entry, clears the ladder, and adds those entries to `Challenge.metadata.pendingReview`; the next `daily-challenge-process-entries` runs judge them again.

---

## 4. Entries, scoring & winner selection

**Entry validation** (`reviewEntries()`; failure → rejected):
1. **NSFW** — image `nsfwLevel` must satisfy the challenge's `allowedNsfwLevel` bitwise flag.
2. **Required resource** — image must use ≥1 of the challenge's `modelVersionIds` (via `ImageResourceNew.modelVersionId`, SQL `ANY()` OR-match), and the match must be on a row with **`detected = true`** — i.e. the resource was read out of the image's own generation metadata. A `detected: false` row is asserted by the uploader (the post's model-version link, or the hand-credit mutation — see [image-resources.md](image-resources.md)), so counting it would make the requirement self-certifiable on challenges with real prize pools. Enforced identically at submit (`collection.service`), at promotion (`challenge-rewards`) and in the modal precheck (`checkImageEligibility`); challenges with no `modelVersionIds` skip the check entirely. An image that carries a required model only on a `detected: false` row is reported as **"Model not detected"** rather than "Wrong model".
   **Compatible base model** — the featured version must also be able to run on the entry's checkpoint: the same base model, or a `fit` row from the version's base model to the checkpoint's (Pony ↔ SDXL ↔ Illustrious ↔ NoobAI, Flux.1 ↔ Flux.1 Krea, …) — `challenge-resource-compat.ts`, which reads fit alone (`getFitLevel`) without the on-site gates, so a base model the site does not generate with is still judged on compatibility alone. The checkpoint is any `detected = true` resource of type Checkpoint.
   - **Any checkpoint** — an image with several checkpoints (refiner, upscale passes) passes if the featured version is compatible with any one of them.
   - **Unknown passes** — no detected checkpoint (an off-site run on a checkpoint Civitai does not host), a base model the table does not know, or the catch-all `Other` all pass: the rule refuses only a mismatch it can prove. So metadata that names the featured resource but no checkpoint passes.
   - **No retro-reject** — entries submitted before the rule (`ACCEPTED`, or still in `REVIEW` and possibly fee-paid) are accepted and keep counting toward participation prizes; they are dropped only from the winner pick. Promotion does not apply the rule for that reason: entry fees are not refunded.

   A type the rules do not list (ControlNet, …) passes within one model family (an SDXL ControlNet on a Pony checkpoint) and is refused across families. Enforced at submit (before the entry fee), in `checkImageEligibility` ("Incompatible base model"), and in `getJudgedEntries`, so an entry submitted before the rule cannot place. The submit modal's image cards check on the client and do not show it (the image feed carries no checkpoint base model), so the entrant sees the refusal at submit.
3. **Recency** — image `createdAt` ≥ challenge `startsAt`.

**AI scoring** — each accepted entry is scored 0–10 per judging dimension. The LLM also returns a `reaction`, a `comment` (posted to the image), and a `summary`. Score/summary are stored on `CollectionItem.note`.

**Owed reviews** — an entry whose review fails goes into `Challenge.metadata.pendingReview` and is retried on later ticks regardless of sampling, the `reviewedAt` window or the per-user cap. A failure counts as an attempt only on a tick where some other review succeeded, so a provider outage retries until it recovers; after 3 counted attempts the entry is dropped and logged. Winner picking waits while a challenge still owes reviews, up to 2 hours past `endsAt` (`OWED_REVIEW_GRACE_HOURS`); the challenge stays Active meanwhile, so the review job keeps working through the list.

**Ranking**
- Every source: `calculateWeightedCategoryScore` over the challenge's stored categories (§6); a challenge with none
  uses the fixed default (theme 50 / aesthetic 20 / humor 15 / wittiness 15).

**Winner selection**: close collection → rank → dedup to each user's single best entry → send top `finalReviewAmount` (10) to the LLM for final winner selection with reasons → award winner prizes (yellow Buzz) → award entry-participation prizes (blue Buzz) → store `Challenge.metadata.completionSummary` (`{ judgingProcess, outcome, completedAt }`) → notify.

**Base prize structure** (`System`, from config):

| Place | Buzz | Points |
|---|---|---|
| 1st | 5,000 | 150 |
| 2nd | 2,500 | 100 |
| 3rd | 1,500 | 50 |

Participation prize: users with ≥ `entryPrizeRequirement` (10) valid entries get 200 Buzz + 10 points, awarded immediately on hitting the threshold (winners excluded), plus a completion sweep.

---

## 5. Judging system

### Judges (`ChallengeJudge`)
AI judge personas with custom prompts/bios. When `Challenge.judgeId` is set, the judge's profile is shown as the "creator" in feed + detail (**display-layer only** — `createdById` is unchanged, so owner checks must never use the displayed `createdBy.id`, which is `judgeUserId ?? createdById`). Judges offered to users are the `userSelectable` rows, falling back to the `USER_SELECTABLE_JUDGE_NAMES` whitelist.

**Holiday judges (December 2026).** Each rubric set has its own holiday persona of CivBot or CivChan, and a
scheduled day is judged by the persona of its set (`HOLIDAY_JUDGE_BY_SET`, `daily-schedule.ts`): CivBot is Jolly
(story), Reindeer (cute), Solstice (epic), Cracker (clever), Sleigh Racer (action) and Gala (glam); CivChan is the Frost
Queen (craft, named *Frost CivChan*), Elf (comedy), Krampus (spooky), Cocoa (cozy) and Lantern (mood). A name with no
judge row falls back to the default judge. Each is a
Duplicate of CivBot / CivChan in the moderator judge panel with a persona block prepended to the system and content
prompts: the voice changes, the scoring does not. Same user account as the source judge, not user-selectable. The
Duplicate action does not copy `collectionPrompt`; copy it by hand. To change one mid-month, edit the copy in place
(a new Duplicate gets a new id that already-planned rows do not point at). Deactivating a judge does not stop it
judging rows that reference it (`getJudgingConfig` does not filter on `active`).

**Recent winners (anti-sameness).** On a System daily whose rubric has Creativity or Wordplay, the review
prompt lists why the last 10 System winners won, as data, and the judge scores a repeat of one of those
ideas lower on those categories only (`recent-winners.ts`). The stored criteria of those categories say
so, so the Judging panel tells entrants.

**Judge-model shadow.** `reviewShadow` in the daily config (`{ model, sampleRate, provider? }`) reviews a
sample with a second model and logs both to Axiom; only production scores reach users. It runs only on
SFW System dailies, only for entries the scan has cleared at an SFW level that no moderator review
holds, and only with a `provider`
pin that denies data collection, e.g. `{ order: ['wafer/us'], allowFallbacks: false, dataCollection:
'deny' }` (`shadowFor`). The shadow call carries `entry <imageId>` instead of the entrant's username,
it gets no recent-winner ideas (judge-written reasons can name other entrants), so on a freshness
day its Creativity and Wordplay scores are not comparable with production's, and its log
records OpenRouter's generation id, which OpenRouter's generation API resolves to the host
that served it. Recent-winner ideas on an SFW daily come only from SFW dailies whose winning image is
still scanned SFW and not blocked, held or model-restricted.

**Stopping a judge mid-challenge.** Each review tick loads a non-default judge fresh from the DB, so editing its
prompts in the judge panel takes effect on the next tick; Re-judge Entries re-scores what it already judged.

### Dynamic judging categories (`ChallengeCategory`)
Judging is category-driven: a challenge's `judgingCategories` (a weighted mix from a curated library) determines which scoring rubrics the judge applies. Behavior-preserving by default — the default rows (`theme 50 / aesthetic 20 / humor 15 / wittiness 15`) rank identically to the old fixed weights; outcomes change only when categories/weights are reshaped.

**Library table `ChallengeCategory`** (structural migration `prisma/migrations/20260709201808_challenge_category_table`; edit `packages/civitai-db-schema/prisma/schema.full.prisma`, never the slim schema):

| Column | Purpose |
|---|---|
| `key` (PK) | stable id (`theme`, `aesthetic`, …) |
| `label` | picker display + sanitized score-JSON key |
| `criteria` | terse one-liner — **client-visible** |
| `rubric` | rich SFW scoring block — **server-only** |
| `rubricNsfw` | NSFW override; `null` → falls back to `rubric` |
| `group`, `sortOrder`, `active` | picker grouping/ordering/soft-hide |

Per-category **weights** live on the challenge instance (`Challenge.judgingCategories Json?`, rows of `{ key, weight, label, criteria }`), not in the library.

**Rubric resolution** (`pickCategoryRubric`, server): DB `rubricNsfw` (when nsfw) → DB `rubric` → text derived from `label`+`criteria`. `criteria` is the terse, client-visible one-liner; `rubric` is the detailed scoring guidance and is **not the same thing**. Rich rubric text lives **only in the DB**, never committed to the repo: the row structure + `criteria` are inserted by the committed structural migration, and the rich `rubric`/`rubricNsfw` are added by the gitignored seed (§9). An unseeded table degrades to the terse criteria-derived form, so **seeding is required** for full-quality judging. `getChallengeCategoryRows` caches the library for 5 min and **unions** the DB rows over the preset baseline (`mergeCategoryRows` — DB overrides/adds by `key`, presets fill the rest), so the mandatory presets (esp. `theme`) are structurally guaranteed regardless of table state; a missing table falls back to `presetFallbackRows()` (structure + criteria only). Because the union keeps the baseline present, persisting a single category (`upsertChallengeCategory`) is a plain upsert that can never orphan `theme`.

**Prompt injection** — the sentinel `{{SCORING_RUBRICS}}` (`SCORING_RUBRICS_SENTINEL`, `generative-content.ts`) sits in a judge's `reviewPrompt` where the rubric block goes:
- `injectRubrics(reviewPrompt, block)` replaces every sentinel occurrence; **if the sentinel is absent, the prompt is returned byte-for-byte unchanged** (unmigrated judges are unaffected — this is the backward-compat guarantee).
- `resolveRubricBlock(categories, { nsfw })` assembles the block from the selected categories.
- `buildFallbackMessages` (the live path) **always resolves the sentinel**: `effectiveCategories = input.categories?.length ? input.categories : DEFAULT_CATEGORY_ROWS`. So a null/empty-category challenge on a migrated judge renders the four pre-migration canonical blocks — never a literal `{{SCORING_RUBRICS}}` — while keeping the fixed `RESPONSE_SCHEMA`. A challenge with real categories gets those categories' rubrics + a category-keyed schema (`buildCategoryReviewSchema`).

Net invariants: (a) sentinel absent → identical to legacy; (b) sentinel present + null categories → default blocks + fixed schema; (c) sentinel present + real categories → category rubrics + category schema.

### Judge-prompt migration
The 3 SFW judges — **CivBot, CivChan, GigaBot** — have their baked `THEME/WITTINESS/HUMOR/AESTHETIC SCORING` blocks replaced by the single `{{SCORING_RUBRICS}}` sentinel (otherwise the model would see the rubric twice). The INTEGRITY-CHECK anti-cheat line moves into the always-present static prompt so it survives the strip. **CivChan NSFW is intentionally excluded** (the `rubricNsfw` set is incomplete in v1, so it stays on its baked blocks).

This is a **DB content change applied manually per environment** (retool/psql) — see §9. Rich rubric text lives only in the DB and the gitignored `scripts/migrations/*.local.sql`; it is never committed to the repo.

**Prod caveat**: until the sentinel migration is applied to an environment, that env's real judges lack the sentinel, so `injectRubrics` is a no-op and dynamic category selection is inert there (safe legacy behavior). Category rows can be seeded independently; they are dormant until the sentinel is present.

**Status**: category library + injection + default-rubric fallback + mod persistence/UI are **shipped**, and judging is category-driven for **all sources** — the `dynamic-judging-categories` flag was removed; any challenge that stores `judgingCategories` is judged by them, others fall back to the default four. Judge-prompt sentinel migration + rubric seed = human-applied per env, **required** (§9). Historical backfill and the NSFW rubric set are **(deferred)** — the default-rubric fallback makes backfill unnecessary for correctness.

---

## 6. Public / user-created challenges

Gated by `userChallenges`. Only `User`-source behavior below is new; `System`/`Mod` paths are untouched.

### Creation form
One component, `ChallengeUpsertForm`, with `variant?: 'moderator' | 'user'` (`isUser = variant === 'user'`). `UserChallengeUpsertForm` is a thin `<ChallengeUpsertForm variant="user" />` wrapper; create page `/challenges/create`.
- **Shared**: basics (title/theme/cover/description), schedule, prize distribution.
- **User-only**: entry-fee section (`entryFee`, `initialPrizeBuzz`, `dist1/2/3`), `<CategoryWeights />`, restricted judge picker, `InputContentRatingSelect` (browsing level), `source` forced to `User`. The judging-prompt override is hidden.
- **Mod-only** (hidden for users): source, event, eligible-models multiselect, fixed prize mode, paid-review budget.
- Submit: `isUser` → `upsertUserChallenge`; else → `upsert`.

### Weighted categories
Schema in `challenge.schema.ts`: each category `{ key ∈ CHALLENGE_CATEGORY_KEYS, label(1–50), criteria(1–500), weight(1–100) }`; array `.min(1).max(4)` with a `superRefine` requiring **exactly one `theme`** (mandatory), unique preset keys (`custom` may repeat), case-insensitive unique labels, and **weights summing to 100**. `CHALLENGE_CATEGORY_KEYS = ['theme','humor','wittiness','aesthetic','custom']`.

`CategoryWeights` UI: Theme row pre-selected and non-removable; up to 3 more; preset rows auto-fill read-only label/criteria; custom rows editable; per-row integer weight; live "must total 100%"; add disabled at 4. Editable only while **Scheduled + 0 entries**.

**Weighted scoring** (`daily-challenge-scoring.ts`, `calculateWeightedCategoryScore`, keyed by category **label**), theme always gated:
- `themeScore < 2` (`THEME_DISQUALIFY_THRESHOLD`) → `null` (disqualified).
- else weighted = `Σ clamp(score, 0, 10) * weight/100`.
- `themeScore < 4` (`THEME_GATE_THRESHOLD`) → cap result at `5.0` (`THEME_GATE_MAX_SCORE`).

### Selectable judges
User picker restricted to `USER_SELECTABLE_JUDGE_NAMES = ['CivBot', 'CivChan']` — keyed by **name** (not id/userId; ids differ per env, and `CivChan` shares a `userId` with `"CivChan NSFW"`, so a userId filter would leak the NSFW judge). `getActiveJudgeOptions` filters `{ active: true, name: { in: whitelist } }`; `upsertUserChallenge` re-validates the chosen judge resolves to an allowed name.

Review generation for `User` source routes through `buildCategoryReviewSchema` (one 0–10 score per category label). The job passes `categories: judgingCategories.map(c => ({ name: c.label, criteria: c.criteria }))` into `generateReview`; stored `score` is `Record<label, number>`. `getJudgedEntries` computes `weightedRating` in JS for `User`, drops `null`, best entry per user, sorts desc, slices to `finalReviewAmount`. Score consumers (`parseJudgeScore`, `JudgeScoreBadge`, `ReviewImageActivity`) tolerate category-keyed scores.

### Economics (entry-fee model)
Users fund challenges by an **entry fee** (no fixed prize mode). Hard invariant: **Buzz is never minted** — every pool/refund derives from actual charge transactions, never from row counts. Logic in `challenge-funding.ts` / `challenge-pool.ts`. Constants (`challenge.constants.ts`):

| Constant | Value | Meaning |
|---|---|---|
| `CHALLENGE_ENTRY_HOUSE_CUT` | 25 | flat house cut per entry (rest reaches the pool) |
| `CHALLENGE_MIN_ENTRY_FEE` | 50 | minimum entry fee |
| `CHALLENGE_MAX_ENTRY_FEE` | 100,000 | maximum entry fee |
| `CHALLENGE_MIN_CREATOR_SCORE` | 5,000 | minimum creator score to create a challenge (eligibility gate) |
| `CHALLENGE_MAX_INITIAL_PRIZE` | 10,000,000 | cap on creator-seeded initial prize |

Idempotency-key prefixes: entry fee `challenge-entry-fee-${challengeId}-${imageId}`, initial prize `challenge-initial-prize-${challengeId}`, and matching `-refund-` prefixes.

- **Charges/refunds reverse only real money** — `refundUserChallengeFunds` reverses collected fee charges (unpaid entries can't refund); on partial-charge failure, successful legs are refunded before throwing (no stranded Buzz).
- **Completion pool uses the REAL collected amount** — `prizePool` seeds to `basePrizePool` at create and increments only from charged entries; `User` completion derives the prize breakdown from `prizePool` + `prizeDistribution` (not from ACCEPTED row count). `System`/`Mod` stay count-based.
- **Residual refund on zero-winner completion** — a paid `User` challenge that completes with no winners refunds collected fees + initial prize. Partial-winner pro-rata is **(deferred)**.

### Safety / gating
- **Scan gate** — `getChallengeDetail(id, viewerId?)` returns `null` when `source === 'User' && scanStatus !== 'Scanned' && createdById !== viewer`. Activation excludes unscanned user challenges; a `Blocked` user challenge past its start is **auto-voided + refunded**.
- **Text moderation** — author text (title/theme/description/invitation) is scanned via XGuard on create + on any text edit (`scanUserChallenge` → `challengeModerationAdapter`). A `blocked` verdict hides the challenge (ingestion `Blocked`). An NSFW verdict escalates via `applyChallengeNsfwEscalation`: a **green** (`buzzType=green`, safe-site) user challenge is **voided** (`voidChallenge` — Cancelled + collection closed + initial prize refunded) and the creator is notified to recreate on civitai.red — green challenges must be SFW; a **yellow** challenge is instead raised to R (add the R bit + collection `forcedBrowsingLevel`) and stays live. Only the `nsfw` label is scanned for now (`suggestive`/`explicit` pending reliability), so nsfw's 0.75 threshold lets borderline text through.
- **Browsing level** — user challenges are not clamped to SFW; `InputContentRatingSelect` (defaults SFW, user-selectable) drives `allowedNsfwLevel` (1–63). NSFW isolation (real-cover `browsingLevel` exclusion + client `<Gated>` soft-gate) is handled in the blocker-fix work.
- **Orphan guard** — cover `createImage` runs after eligibility assertion, so an ineligible caller leaves no orphan Image.
- **Paid-out challenges are delete-guarded** — `ChallengeWinner` is ON DELETE CASCADE, so deleting a `Completed` challenge erases who won while the prize Buzz stays spent in the ledger and winners keep their cosmetics — a badge with no surviving explanation. `Completing` is mid-payout and worse. `deleteChallenge` refuses both unless called with `{ force: true }`; neither status is voidable (`voidChallenge` takes Active/Scheduled/Cancelled only), so a hard block would strand moderators on a challenge that has to come down. No UI passes `force` — `challenge.delete` accepts it on `moderatorDeleteChallengeSchema` and both call sites send `{ id }` alone. `Active` stays refused outright, force or not. Creators never reach this: `deleteUserChallenge` already allows only `Scheduled` (0 entries) or `Cancelled`.
- **Entrant posts survive deletion** — `Post.collectionId` was ON DELETE CASCADE and `Image.postId` is ON DELETE SET NULL, so dropping a challenge's collection deleted the submission post of everyone who entered and left their images alive with no post (a 404 on the owner's own image, still served from the feed index, which requires `postId IS NOT NULL` at build time only). `Post.collectionId` is a back-reference recording where a post was created, not ownership — `CollectionItem` is the membership join and keeps its CASCADE. Migration `20260901000000_post_collection_set_null` flips the FK to SET NULL, and that is what makes every path safe, including the ones no service owns (raw SQL, Retool, the `User` -> `Collection` cascade). **It is applied by hand and is not automatic** — an environment it has not reached still cascades. `deleteChallenge` and `deleteCollectionById` still call `detachPostsFromCollection` (`src/server/services/collection-post-detach.ts`) first, not for correctness but for cost: the FK's own SET NULL measures 23.0s on the largest contest collection (22,833 posts), holding row locks on all of them, and in `deleteChallenge` it would also blow past Prisma's 5s interactive transaction default — which is why that call sits outside the transaction. Account deletion relies on the FK alone. A partial detach is safe to retry. Entries still go with the collection; the posts become ordinary posts.
- **Null-safe deleted creator** — `createdById` is nullable (`ON DELETE SET NULL`); `buildChallengeDetail` falls back to system user (`?? -1`).

### User challenge management
Creators can **view / edit their own `User` challenges only while `Scheduled` with 0 entries**. Delete additionally allows `Cancelled` — a moderator-voided challenge is already dead and refunded, so the entry-count block guards `Scheduled` only and a Cancelled challenge is deletable however many entries it holds. End/void/pick-winners stay moderator-only.
- `deleteUserChallenge({ id, userId })` — `protectedProcedure`, both flags; guards owner + `source=User` + (`Scheduled` with 0 entries, or `Cancelled`), then `deleteChallenge` (refunds escrowed prize, cascades — entrant posts detached first, see Safety / gating). Delete re-reads status so it **fails safe** if it races activation (blocks on `Active`); full idempotency under concurrent delete is an open verification item **(deferred)**.
- `getUserChallengeForEdit({ id, userId })` — owner-or-moderator-gated edit payload. **Not** status-filtered: a live or finished challenge still opens, read-only (the form disables every field past `Scheduled`), so the write gate in `upsertUserChallenge` is the only editability check.
- `getInfiniteChallenges`/`getChallengeDetail` expose top-level **`createdById`** (the field all owner checks use).
- Client: `useDeleteUserChallenge()`, `ChallengeContextMenu` (owner Edit/Delete, self-gating), owner menu on `ChallengeCard` + detail; edit route `/challenges/[id]/edit` (`variant="user"`, standing-only, creator exempt from scan gate, `visibleAt=now()`). The two personal engagement views are merged into one **"Your Challenges"** page (`/challenges?engagement=participated|created`) with a Participated | Created control plus a status control; Created defaults to Scheduled. The horizontal `YourChallengesRow` on `/challenges` covers both entered and created challenges (`getMyChallenges`; `MyChallengeResult` gains a `hosting` member with its own badge and "Manage"/"View results" CTA), and its "See all" link routes to whichever tab the row's contents match. Community Challenges' participation filter has a "Hosting" option (`ChallengeParticipation.Created`). The user-dropdown nav link reads "Your Challenges".

---

## 7. Anti-gaming

- **User cooldown** 14 days; **resource cooldown** 90 days between features.
- **Entry cap** `maxEntriesPerUser` (2× the entry requirement); **scored cap** `maxScoredPerUser: 5` (only 5 entries/user get AI-scored).
- **Best-entry-per-user** in final judgment; **one winner per user** (top-N dedup).
- **Recency** — only images created during the window qualify.
- **INTEGRITY CHECK** — text in an image asking for a high score voids the entry.

---

## 8. Configuration & flags

**Config** (sysRedis `DAILY_CHALLENGE.CONFIG`, code-default fallback): `challengeType`, `userCooldown`, `resourceCooldown`, `prizes[]`, `entryPrizeRequirement`, `entryPrize`, `reviewAmount {min,max}`, `maxScoredPerUser`, `finalReviewAmount`, `reviewShadow` (`{model, sampleRate} | null`; shadow-reviews a sample of entries on a candidate model and logs both to Axiom, see `civitai-llm-client.md`). LLM prompt text is per-type in `ChallengeType`.

**Flipt flags**

| Flipt key | Feature flag | Gates |
|---|---|---|
| `challenge-platform-enabled` | `challengePlatform` | whole platform |
| `user-challenges` | `userChallenges` | user create/manage (**tester rollout**) |
| `daily-challenge-schedule` | — | daily calendar entries (§3 Daily plan) |
| `daily-challenge-rubric-rotation` | — | rotating rubric on unscheduled dailies |
| `daily-challenge-generated-cover` | — | generated covers for system dailies (§3 Generated covers) |

Flipt is **GitOps-only** (writes via the GitOps repo, not the API).

---

## 9. Operations: judging-setup migrations & release runbook

DB-content changes for judging are **applied manually per environment** (retool/psql) — the repo does
not auto-run them (`prisma migrate deploy` is never used here). The rubric SQL is maintained in
gitignored `scripts/migrations/*.local.sql`:

| File | Effect | Depends on |
|---|---|---|
| `prisma/migrations/20260709201808_challenge_category_table` (committed) | Creates `ChallengeCategory` + inserts 26 rows (structure + terse `criteria`) | Apply first — the seed below UPDATEs these rows |
| `challenge-category-rubric-seed.local.sql` | UPDATEs the rich `rubric` / `rubricNsfw` for all 26 categories (idempotent) | **Required** — an unseeded table degrades judging to terse criteria |
| `dynamic-judging-categories-judge-prompts.local.sql` | Replaces baked blocks → `{{SCORING_RUBRICS}}` sentinel for CivBot/CivChan/GigaBot | **the `buildFallbackMessages` default-rubric fallback must be deployed first** |
| `test-judge-sentinel.local.sql` | Optional hidden `CivBot Sentinel Test` judge for pre-flight validation | none |

**⚠️ Ordering (per environment):**

1. **Deploy** the application code carrying `injectRubrics` / `buildFallbackMessages` default-rubric fallback to the environment.
2. **Only then** apply `dynamic-judging-categories-judge-prompts.local.sql`. Applying it before the deploy sends a literal `{{SCORING_RUBRICS}}` (with zero scoring criteria) to the LLM — a real regression, not a graceful no-op.
3. Apply the structural category migration, then `challenge-category-rubric-seed.local.sql` — deploy-independent, but **required** for full-quality judging (an unseeded/partially-seeded table falls back to terse criteria).
4. Enabling `user-challenges` before the sentinel migration is safe but means testers' custom categories are silently ignored (judge falls back to baked blocks). Prefer: migrate judges, then open the flag.

**Verification** (after applying the judge-prompt file): expect `has_sentinel = true` and `blocks_removed = true` for CivBot/CivChan/GigaBot:

```sql
SELECT name,
  position('{{SCORING_RUBRICS}}' in "reviewPrompt") > 0 AS has_sentinel,
  "reviewPrompt" NOT LIKE '%THEME SCORING (0-10):%'    AS blocks_removed
FROM "ChallengeJudge" WHERE name IN ('CivBot','CivChan','GigaBot');
```

**Release-to-testers sequence**: merge `feat/public-challenges` → deploy lands in prod → apply the judge-prompt sentinel SQL (verify) → enable `user-challenges` with a segmented rollout to the tester segment.

---

## 10. Database tables

- **`Challenge`** — `startsAt`/`endsAt`/`visibleAt`; `title`/`description`/`theme`/`coverImageId`; `nsfwLevel`/`allowedNsfwLevel` (bitwise); `modelVersionIds Int[]` (OR-match); `collectionId`; `maxEntriesPerUser`; `prizes`/`entryPrize`/`entryPrizeRequirement`/`prizePool`; `judgingCategories Json?`; `createdById` (nullable), `judgeId`, `source`, `status`, `scanStatus`; `metadata Json` (`completionSummary`, `challengeType`, `reviewedAt` — the review window, `pendingReview` — owed reviews, imageId → attempts).
- **`ChallengeType`** — LLM prompts (`promptSystemMessage`, `promptCollection`, `promptArticle`, `promptReview`, `promptWinner`).
- **`ChallengeJudge`** — persona prompts/bios, incl. `reviewPrompt` (carries the sentinel post-migration), `active`.
- **`ChallengeCategory`** — the judging-category library (§5).
- **`ChallengeWinner`** — `challengeId`/`userId`/`imageId`/`place`/`buzzAwarded`/`pointsAwarded`/`reason`; `@@unique([challengeId, place])`.
- **Entries** = `CollectionItem` rows in the challenge collection (`status`, `note` carries score JSON) — no dedicated entry table.
