# Knights queue sources

Moved from `apps/knights/CLAUDE.md`. The enqueue contract lives in the main app: `src/server/services/knights/enqueue.service.ts`.

The enqueue contract is `{ source, questionKey, items: [{ imageId, priority: 0|1|2|3, minRank?, votesNeeded?, expiresAt?, prediction? }] }`. Priority 0 is used only by restricted review (below); the moderator endpoint's item input accepts 1-3.
It is implemented once, in the main app: `src/server/services/knights/enqueue.service.ts` (`enqueueKnightsItems`, one batch insert).
Per item it answers `enqueued` | `duplicate` | `refused` (refusal reasons: see the result type in `enqueue.service.ts`). Defaults and the stage-rank rule match `enqueueItem` here; the stage ranks and TTL live in
`@civitai/shared/new-order`. An open, Inquisitor or Ruling item for the same question and image makes a new one a duplicate; the partial unique
index `KnightsQueueItem_open_question_image_key` (migration `20261210120000_knights_v2_tables`, applied by hand, which also has the `prediction` column) closes the race.

- `POST /api/mod/knights/enqueue` (`src/server/api-routes/mod/knights/enqueue.ts`): a moderator session or full-access API key that also holds the
  `knightsEnqueue` grant. Up to 1000 items per call; a 200 does not mean every item was queued, read `results`. Unlike the producers below, it also refuses images Knights may not show (`not-servable`: `servableImage` in `@civitai/db/knights`: published on a post whose availability Knights shows (`postShownToKnights`), rated, no block marker or review hold, not flagged poi/minor). The availabilities Knights shows are an allow-list,
  `KNIGHTS_SHOWN_POST_AVAILABILITIES`: Public, Unsearchable and EarlyAccess (Moderation Lead ruling, 2026-11-24). Any other value, including one
  added to the enum later, is hidden until it is listed.
- The image-scan pipeline (`scan-sample`: safe-looking priority 1, NSFW priority 2) and an owner's own rating (`owner-rating`, priority 1) also enqueue
  here, beside today's game, which is untouched. Both pass `requirePublished`: an image with no post is refused (`no-post`), and so is one whose post is
  a draft or scheduled for later (`unpublished`), which the publish sweep below picks up once the post goes live (a Pending owner rating there is queued as
  `owner-rating` whatever the rates and `maxOpen`, unless the image ever had an item or its level is locked), and one whose post's availability Knights does not show (`private-post`). An owner rating on a video is refused too (`not-still-image`; the scan hook only ever passes still
  images). Both hooks live in `src/server/services/knights/sources.ts`, never throw into the scan, and are
  **off unless** the sys Redis key `system:knights-v2-sources` (`REDIS_SYS_KEYS.SYSTEM.KNIGHTS_V2_SOURCES`) holds
  `{"enabled":true,"sfwRate":1,"nsfwRate":0.3}`; a missing or unreadable key means off, rates are 0-1 samples per pool. Set it in sys Redis; no
  deploy needed.
- Sampling happens once the post is live. A scan result samples its image only when the post is already published (`publishedAt` set and not in
  the future; otherwise `unpublished`). Posts that go live later are sampled by the `knights-publish-sampling` job
  (`src/server/jobs/knights-publish-sampling.ts`, every minute; `sampleNewlyLivePostsForKnights` in `src/server/services/knights/sampling.ts`):
  it reads posts published after its cursor and up to a minute ago, whatever set `publishedAt` (an owner's publish, a scheduled date
  arriving, a model, version or collection publish), at most 200 per run in `(publishedAt, id)` order, so posts sharing one instant drain
  across runs. It also re-reads the posts published in the 15 minutes behind its cursor (up to 2000), since a scheduled publish stamps the
  scheduled time and an owner's publish stamps before it commits, so a post can land behind a cursor that has passed it. Never more than six
  hours back. Their scanned still images on a post Knights shows (`servableImageContent` and `postShownToKnights` in `@civitai/db/knights`) go through the same enqueue and rates as a scan
  sample, with the same `scan-sample` source; an image not scanned yet is left to its scan. The SFW/NSFW split there is `Image.nsfwLevel`
  above the SFW levels, as the scan splits it. The cursor (`{ publishedAt, postId }`) is a `KeyValue` row, `knights-publish-sampling:cursor`,
  stored only after a run completes; a run that could not read the sources switch in time stores nothing, so the window is retried, while
  a switch that is off moves the cursor on.
- Each image is sampled at most once (`oncePerImage`): an image that ever had a rating item, in any status, is not queued again by either
  sampler, so a rescan or a republished post never re-queues it (a republish restores the old `publishedAt`, outside the job's window
  anyway). The draw is fixed per image (`knightsSampleDraw`, a hash of the image id compared with the pool's rate), so a scan and the job,
  or two overlapping runs, decide the same way; raising a rate admits images an earlier draw left out. The moderator enqueue endpoint keeps
  the open-item duplicate rule.
- Backpressure: the optional `maxOpen` field (a whole number, default 5000 when missing or unusable) pauses **sampling only** (scan and publish) while more
  than that many rating items players can be served are open at the Knight stage (`countOpenServableKnightItems` in `@civitai/db/knights`: items whose image is a draft, scheduled, deleted, held, or flagged poi/minor cannot be judged and do not count; yes/no questions share the queue table but are not counted either). Owner ratings always enqueue. The main app counts them up to
  `maxOpen + 1` on the `(status, minRank, ...)` index and caches the count in process for 60 s. One count runs at a time; a scan waits at
  most 500 ms for it and is not throttled when it is slower, and the count still fills the cache when it lands. A failed count does not
  throttle, is not cached, and pauses counting for 10 s. The publish job counts once per run instead, uncached, after dropping images that
  already had an item, and queues at most as many as keep the count within `maxOpen`; the rest are dropped as a capped scan is, and a failed
  count fails the run, which the next run retries. The moderator Config page edits the three fields above, the open-item cap `maxOpen` ("Knights queue: max open items"; a blank box keeps the stored cap; whole
  numbers up to `KNIGHTS_SOURCES_MAX_OPEN_LIMIT`), and the optional
  `yesNoShare` (the "Yes/no questions" switch, stored as 1 or 0; Knights only checks it against 0, see [yes/no questions](knights-yesno-questions.md)); a save there keeps the stored game settings, and keeps a stored `yesNoShare` unless the switch changed. Its "Reset" link
  removes a stored `yesNoShare` (audited like any save), so Knights falls back to `KNIGHTS_YESNO_DEFAULT_SHARE`. The same page edits
  the [game settings](#game-settings).
- Inquisitor queue: moderator app `/knights-of-new-order/inquisitor` (own page grant), tabbed Blocked, Pushed down and Write-back conflict; a rating with no consensus never comes here, Knights re-rates it ([queue escalation](knights-queue-escalation.md#rule-4-a-split-at-the-end-of-the-path-is-re-rated)). A moderator's rating goes through the moderator app's
  `updateImageNsfwLevel` (activity `setNsfwLevel`), the item closes (`moderator-ruled`) and its pending votes are graded against that level, Blocked included.
  A triage page: J/K move, 1 to 5 rate PG to XXX, 6 is Blocked, which asks for a reason from the Knights' list (`KNIGHTS_BLOCK_REASONS`, picked by
  digit) and records it on the image as `metadata.nsfwLevelReason` (`Inquisitor ruling: <reason>`); other levels record no reason.
- Restricted review (`restricted-review`, priority 0; `src/server/services/knights/restricted-review.ts`): R-rated images hidden only by a
  base-model mature restriction (`Image.modelRestricted`, see [NSFW license restrictions](../nsfw-license-restrictions.md)). Its selector,
  `restrictedReviewCandidates`, takes restricted, unlocked, scanned images at one level that pass `servableImage`, so an image with any other
  hold is never queued. New ones are queued when the post goes live or leaves Private, or images move to a live post
  (before the owner-rating half), when a scan lands on a live post, and when a
  restriction is flagged on live images (the newest 100 per call, taken from the newest 1,000 a resource write flags, and per run of the hourly
  reconcile); all of these stop while the sources switch
  is off, and none waits on the rates or `maxOpen`. Knights serves priority 0 before every other priority, after escalated items
  ([queue escalation](knights-queue-escalation.md)), so while a batch is open other work waits for the players it reaches. The backlog (images
  restricted before restricted review existed) drains through the hourly `knights-restricted-review-drip` job: with `restrictedReviewDrip` set
  on the sources switch (0 to 2,000; absent or 0 is off; the moderator Config page's "Restricted backlog"), it tops the open restricted-review items up to that
  many with the newest R candidates; it adds only while fewer than that are open, and does not cap what other paths queue. It can also be queued by hand:
  `POST /api/mod/knights/enqueue` with `{ mode: "restrictedReview", level: 4, limit (≤ 2000), dryRun }` (R only), and
  `{ mode: "closeRestrictedReview", dryRun }` closes every open, unwritten or Inquisitor restricted-review item (not one a moderator is ruling),
  after which the backlog mode can queue those images again. A consensus below R unhides the image; every unhide is logged as a
  `setNsfwLevelKono` ModActivity row with `details.lifted = true`, and `POST /api/mod/knights/restricted-review-revert`
  (`{ since, until?, imageIds?, dryRun }`, moderators) puts the logged images that are still at the Knights level back to their earlier level,
  one at a time, moderator-locked.
- Dev queue: with the migration applied to your local database, `cd apps/knights && pnpm run dev:enqueue-recent [count]` enqueues the newest eligible
  images (scanned, unlocked, and servable: published, level not 0 or Blocked, no block marker, no review hold; default 50, max 1000) as source `dev-backfill`. It reads `DATABASE_URL` from
  `apps/knights/.env`, is safe to repeat, and refuses to run unless the host is `localhost` or `127.0.0.1`.

## Paladin tag review

A Knights-side source: Paladins answer the moderator tag review queue as yes/no questions and their consensus is written back
through the moderator app (detail: [yes/no questions](knights-yesno-questions.md#moderator-tag-review-source-tag-reviewts-tag-writebackts)).
It is off until the moderator Config page's "Paladin tag review" switch turns it on (`modTagReview`, audited like every save);
off means no new items, nothing served and nothing written back, while items whose tag a moderator ruled still close.

Switch-on checklist, in order:

1. Both apps released with the source (Knights and the moderator app; either order is inert while the switch is off).
2. `KNIGHTS_TAG_REVIEW_TOKEN` set to the same value on both apps, and `MODERATOR_APP_INTERNAL_URL` (or `MODERATOR_APP_URL`) on
   Knights, by an infra owner. Knights' database user also needs `SELECT` on the tables this source reads beyond Knights'
   own: `TagsOnImageNew`, `TagsOnImageDetails` and `Tag` (the flagged tags and the rating check), and `CsamReport`,
   `ImageReport` and `Report` (the eligibility predicate). Knights only reads them. Without the grants
   the source fails closed: nothing is created or served, and the tick logs the permission errors.
3. The moderation team's sign-off: moderators keep their full queue, and items only leave it sooner.
4. Then the switch. With no Paladin active it creates nothing.

## Game settings

The core game settings are saved under the optional `game` object of the same `system:knights-v2-sources` key (no new key; the
main app ignores it). The Config page is their only source: Knights reads no game setting from the environment, and uses the
built-in `default` while none is saved. Fields: `reportDailyCap` (a whole number of reports per player and UTC day; 0 turns Report
off while open cases still finish) and `imageReportThreshold` ([image reports](knights-image-reports.md)), `hiddenCheckRate` (0-1, default 5%, 0 stops serving skill checks),
`hiddenCheckProbationShare` (0-1, default 0: 0 serves no probation checks, takes in no agreement verdicts and pauses their
promotion; checks already promoted keep serving), and the booleans `inquisitorQueue` (default off: the
switch for the whole [in-game inquisitor](knights-inquisitor.md) feature and for mod-confirmed skill checks; agreement skill
checks serve either way), `skillCheckServeJudged` (default off: a Knight may be
served a skill check on an image they already judged or answered as an Acolyte, and the same check again once a level has no
new ones for them, see [hidden checks](knights-hidden-checks-and-smites.md)), `yesNoPlayerDefault` (default off:
whether a player who never set the questions switch in Knights settings gets yes/no questions; content checks ignore it), `apprenticeSmites` (default on),
`restrictDownRating` (default on: a consensus more than one level below the image's level goes to the Inquisitors as `pushed-down`),
and the kill switches `shopDisabled`, `conversionDisabled` and `signalsDisabled` ([live updates](knights-live-updates.md)), each
default off (the feature runs). The list, its ranges and the reader are `KNIGHTS_GAME_SETTINGS` (each entry carries its
`default`, `label` and `range`) / `readKnightsSourcesConfig` in `@civitai/shared/new-order`; a stored field that is out of range
is dropped on read, so that setting falls back to its default.

A stored field that is not on this list is dropped on read and pruned by the next save that changes a setting. That covers the
retired `harvest` and `harvestHiddenCheckShare`, and the tuning values that are code constants: skill-check grading and
retirement (failure window, severe distance, settle delay, retire minimum answers and failure rate; `hidden/config.ts`), the
mod-confirmed pool cap and the inquisitor backlog cap (`skill-check/config.ts`), and the yes/no stretch, max age and report
threshold (`yesno/config.ts`).

Knights reads them, with `yesNoShare`, through one cached source (`apps/knights/src/lib/server/settings`), at most every 30 s:

- a saved value wins over the built-in default;
- a read that fails or takes over 400 ms keeps the last value read;
- before any good read, the built-in defaults apply (shop open, conversion and live updates on);
- a read that succeeds but finds the key absent, empty or unreadable (not JSON, not an object) counts as nothing saved: every
  setting falls back to its default at once. Only a failed read keeps the last value.

The two kill switches follow the same rule, so a store outage never flips the shop or conversion away from the last known state.

The moderator Config page (`/knights-of-new-order/config`) is one column: the queue counts and the last change, then cards for
Queue intake (switch, both rates, the open-item cap, the restricted backlog), Yes/no questions (the yes/no share and `yesNoPlayerDefault`), Image reports (`reportDailyCap`, `imageReportThreshold`), Paladin tag
review, Skill checks & smites (the in-game inquisitor queue, the skill check rate, repeat checks and images already seen, the probation share
and Acolyte wrong-answer smites), [Knights vote limits](knights-vote-limits.md#editing-on-the-moderator-config-page), and last the
"Shop and conversion" danger-zone card. Each setting with a Knights default carries a "Default (…)" or "Custom" badge that names the built-in default
from `KNIGHTS_GAME_SETTINGS` (its tooltip: Knights' built-in default, used while nothing is saved here); number boxes show the same
default as their placeholder, and recorded changes name an unset value the same way. A custom row has a "Reset" link that
removes the saved value. Every on/off setting is a plain switch showing the value in effect (the saved one, else the default);
flipping a switch that has nothing saved saves the flipped value. Kill switches show the feature, not the stored "disabled":
Shop on means open, Gold to Buzz conversion and Live updates on mean running. "Sources on" and Paladin tag review are plain
switches with no default, and the "Restricted backlog" box has no default either (no badge). A sticky bar counts unsaved changes and saves them through the page's two
actions (`?/save` for the sources, `?/game` for the game settings, each only when its fields changed); Discard restores what is
stored. The game form posts only the changed fields; `saveGameSettings`
(`apps/moderator/src/lib/server/knights/sources-config.service.ts`) applies them over what is stored, carries every other field over
(switch, rates, `maxOpen`, `restrictedReviewDrip`, `yesNoShare`, other game settings), refuses an out-of-range or mistyped value without coercing it, and
writes and audits through the same path as the sources form (`ModActivity`, `knights.sources.update`, with before and after).
The moderator app is the only writer of the key. Every save is a compare-and-set: it writes only if the key still holds what it
read, otherwise it reads again and reapplies its change, up to three times, then refuses with "Another moderator saved the config
at the same time", so two saves never overwrite each other. A
change to either kill switch is refused unless confirmed; the page asks in a dialog before saving one, or before turning the sources
on. The last recorded change is under "Recent changes" at the bottom.
