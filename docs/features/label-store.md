# Label store

One record of every moderation judgement, from people and from models, in the Postgres schema
`label_store`. The moderation pipelines train from it and write their predictions into it.

**The rule:** any feature where a person or a model judges content writes through the store's
functions. Do not add a per-feature label table. Queue tables (claims, quotas, leases) stay with the
feature.

Migrations: `packages/civitai-db-schema/prisma/migrations/20261103120000_label_store/`, then
`20261124120000_label_store_attach_bytes/`. The schema sits
outside Prisma (the drift guard reads `public` only), so there is no Prisma model; call it with raw SQL.

## Tables

| Table | One row per | Notes |
|---|---|---|
| `subject` | distinct input judged | `subjectType` + `subjectId` (site id as text) + `contentHash`. No FK to site tables, so judgements outlive the content. Holds a snapshot of the input, a pointer to retained bytes, and a keyed owner hash for erasure. |
| `label` | human judgement | Never updated; deleted only with its subject, or by the Knights verdict batch undo below (which logs a `label` change whose label is gone). `labellerRef` is a keyed hash of the person, never a raw user id. |
| `prediction` | model output | Kept apart from labels. `modelRef` (model@version), per-class `scores`, `versions` (policy, threshold, preprocessing), `inputHash` of exactly what the model saw. |
| `consensus` | (subject, question) with human labels | Each person counted once, latest answer. Only moderator and knight labels count; appeal outcomes do not. A tie for the top answer gives no outcome. `trainable` when the question's `rule` is met and the subject is not excluded. `modelAgrees` compares the latest prediction. |
| `rule` | question version | Minimum human labels and whether they must be unanimous. A question with no rule never becomes trainable. |
| `change` | change a reader must apply | `label`, `prediction`, `consensus`, `subject` (bytes or a missing field changed), `exclusion`, `deletion`. Ordered by (`txid`, `id`). |
| `erased_subject`, `erased_owner` | erased subject or owner | Tombstones: recording anything for one raises (site paths log it to `record_failure`). |
| `record_failure` | judgement that could not be recorded | The count to watch. |

A **question** names what was asked and keeps different scales apart: `image.block` (block / clear) is
a different question from a rating question. Bump `questionVersion` when a question or its options
change.

## Writing

| Function | For | On bad input |
|---|---|---|
| `record_label(...)` | site code recording a human judgement | logs to `record_failure` and returns NULL; does not raise on bad input |
| `record_prediction(...)` | database-side producers (the scan-flag trigger); app code uses `submit_predictions` | same |
| `submit_prediction(...)` | the authenticated prediction endpoint, on behalf of pipelines | raises |
| `submit_predictions(p_items)` | the endpoint's batch, and what app code calls to record predictions: a JSON array of `submit_prediction` arguments | refuses per item, never the batch |
| `attach_bytes(p_subject_type, p_subject_id, p_content_hash, p_bytes_ref, p_expire_at)` | pointing a subject at bytes the site keeps (no expiry when `p_expire_at` is NULL) | sets the pointer once, only on the subject with that exact `p_content_hash`; returns false (nothing changed) for an excluded subject, one that already has a pointer, or no such subject; raises on store errors |
| `exclude(p_subject_type, p_subject_id, p_reason)` | taking an item out of training | `erasure` deletes it; `safety`, `removed` and `retention` keep the judgements and drop snapshot, pHash and bytes pointer |
| `erase_owner(p_user_id)` | a user's erasure request | deletes every subject the user owns and tombstones the owner; not called on account deletion |

The nightly `appeal-decision-records` job (`sweepLabelStore`) excludes images by the same rule it applies
to appeal records; scan flags, votes and pipeline predictions also check it when they land. An image is
excluded when it, or another image sharing its stored file, matches. Deleting an appeal record takes its
image out too. The same job excludes a `model_text` subject as `removed` once its model is deleted (soft or hard),
so the owner's text goes and the judgements stay. Every leg runs in batches of 5,000.

The functions belong to the owner of the site tables. App code may call only the routines in the
allowlist of the `no-ungranted-label-store-routine` guard.

Pass people as user ids (`p_labeller_user_id`, `p_owner_user_id`); the store hashes them. Give every
call a `p_source_ref` that is unique to the source row: a retry with the same ref records nothing.

Wired today by triggers: scan label flags (predictions) and votes (labels), image appeal decisions, and
scan label byte copies and withdrawals. `CALL label_store.backfill_batches()` replays those source tables,
committing every 25 rows; `backfill()` does it in one transaction, for tests. Both are idempotent. A
scan flag, vote or pipeline prediction on an image the site already excludes is recorded and excluded at
once; appeal decisions are refused upstream for such images, and direct `record_*` calls wait for the
nightly sweep.

Wired today from site code: moderator rulings on text-scan `minor` and `poi` flags on models
(`src/server/services/text-scan/label-capture.ts`), recorded by the flag writer in the ruling's own
transaction under a savepoint. Subject `model_text` with `subjectId` = the model id and `contentHash` = the hash of the scanned text
the ruling covers, with that text as the snapshot while it is unchanged; family `text_scan`, questions
`text_scan.model.minor` / `text_scan.model.poi`, values `flag` / `clear`; a ruling on the owner's appeal is
kind `appeal`. The ref is `TextScanRuling:Model:<id>:<label>:<kind>:<value>:<textHash>:<labeller hash>`,
so a retried ruling records nothing. These questions have no `rule` row yet, so they never become
trainable.

Also wired from site code: moderator verdicts on Creator Shop listings
(`src/server/services/creator-shop-labels.service.ts`), recorded in the verdict's own transaction, after
its write, under the same savepoint helper (`recordUnderSavepoint` in `label-store.service.ts`). Subject `shop_cosmetic`, `shop_pack` or
`shop_mystery_pack`, `subjectId` = the listing id, `contentHash` = sha256 of the judged art and text
(artwork storage key, title, description; a pack's cover and members; a mystery pack's reviewed edit):
price is in the snapshot, not the hash. Family `creator_shop`; question `creator_shop.listing.review`
(`approve`, `request_changes`, `reject`, `revert`) or `creator_shop.listing.takedown` (`takedown`); the
moderator's note is the `reasonNote`. `attach_bytes` points the subject at the artwork
(`cf-image:<key>`, no expiry). The ref is `CreatorShopReview:<listingId>:<history entry at>:<value>`
(`CreatorShopTakedown:<listingId>:<at>`). Verdicts made before the live path existed were backfilled
once from each listing's review history under the same refs, with snapshot `contentAt: 'reconstructed'`
(live labels say `verdict`). Listings reviewed before that history existed got one label inferred from
their status, ref `CreatorShopReviewInferred:…`, `contentAt: 'backfill'` and `inferred: true` in the
snapshot; filter them out by ref prefix. Mystery packs were not backfilled: their labels start with
the live path. A deleted listing is excluded as `removed`; a takedown is
not excluded. No `rule` rows yet.

Also wired from site code: Knights of New Order rating votes (`apps/knights/src/lib/server/conversion/labels.ts`), written
by the tick once graded, never for a held player. One `knight` label per vote: subject `image`
(`contentHash` = hash of the image url), family `knights`, the Knights question key and version (`knights.image.nsfwLevel`),
the chosen option as the value, ref `KnightsVote:<itemId>:<labeller hash>`. Each choice question gets a `rule` row
(`minHuman` = its `votesToResolve`, not unanimous). Yes/no answers are written by the same pass, as given rather than when
graded, one `knight` label per answer: subject `image`, question `knights.yesno.<producer question id>`, value `yes` or `no`, ref
`KnightsYesNoVote:<producer question id>:<labeller hash>`. Each answered question gets its own `rule` row (`minHuman` =
`YESNO_CONSENSUS_VOTES`, 4, the game's fewest answers to settle one; not unanimous), so the store's `consensus` computes its majority.

Knights verdicts (`apps/knights/src/lib/server/conversion/verdict-labels.ts`), behind `KNIGHTS_VERDICT_LABELS`: one `knight`
label per settled rating verdict once it is written back, question `image.rating` v1, value the settled level, labeller ref
`knights:verdict`, ref `KnightsVerdict:<itemId>:<value>`. Only images the Knights image gate calls servable are labelled,
and a verdict re-rated because no stage agreed gets none. The writer checks that the `image.rating` rule has the expected
settings and writes nothing while it is missing or different: the rule is created by hand, since adding or changing it
moves the consensus of every label on that question. The backlog's first batch runs by hand with
`pnpm --filter @civitai/knights-app run verdict-label-batch` (dry run, `--apply`, `--rerun-check`, and `--print-undo`, the SQL
that deletes the labels an apply wrote, by their ids; turn the switch off before running it). The undo is one transaction,
so one role needs all of it: delete on the store's labels and consensus, insert on its changes, `refresh_consensus`, and
update on `"KnightsQueueItem"`.

Takedown copy verdicts (`apps/moderator/src/lib/server/cases/case-verdict.ts`), recorded by intake on /cases/[ref]:
one `moderator` label per verdict on an Image target, family `takedown`, question `takedown.dmca.copy`, value
`near_copy`, `style_only` or `unsure`, ref `CaseTarget:<id>:verdict:<event id>`. The reason is a fixed code, `reasonNote`
is always NULL and the snapshot is empty, so nothing about the claimant reaches the store. Model targets and test cases
get a `label_skipped` case event instead. No `rule` row exists for the question, so these labels are never trainable.
A failure inside `record_label` is noted by the store, and one at the call through `note_failure`; either is retried from
the case page.

Article category changes (`apps/moderator/src/lib/server/article-category.ts`): one `moderator` label per change a
moderator makes on Article Lookup, subject `article_text` (`contentHash` = hash of the title and body), family
`article_category`, question `article.category`, value the category's name, ref `ArticleCategory:<ModActivity id>`,
recorded in the change's own transaction under a savepoint. The snapshot is empty, so no article text is stored.
Returning an article to its scanned category records no label. No `rule` row exists for the question.

Pipelines submit predictions to `POST /api/mod/label-store/predictions` as a moderator holding the
moderator-app permission `labelStore.submitPrediction`. Images only, up to 500 per call; each comes back
recorded, a duplicate, or rejected with a reason. The ref is stored as `pipeline:<sourceRef>` under family
`pipeline`, so it never collides with a site producer's.

```sql
SELECT label_store.record_label(
  p_subject_type => 'model_text', p_subject_id => '123', p_content_hash => label_store.text_hash($text),
  p_family => 'my_feature', p_question => 'my_feature.question', p_value => $answer,
  p_labeller_kind => 'moderator', p_labeller_user_id => $modId,
  p_source_ref => 'MyFeatureDecision:' || $decisionId, p_labelled_at => now(),
  p_snapshot => jsonb_build_object('text', $text), p_owner_user_id => $ownerId
);
```

## V3 shadow predictions

Shadow model heads (`src/server/services/v3-shadow/producer.ts`) write through `submit_predictions` under their own
question, `v3.<surface>.<head>`, never a human-labelled one, so they cannot move a consensus. Migration
`20280103120000_label_store_v3_shadow` adds what they need:

- `v3_route(type, id)`: `general` or `restricted`, the one router the producers, the sweep and the moderator Lab
  call; only `general` is written, and callers treat any other value, unknown included, as restricted. Its legs are
  `v3_allowed(image_id)`, `v3_allowed_owner(user_id)` and `v3_subject_allowed(type, id)`, false when a leg cannot be
  read. An image must be
  scanned and pass the same held-media rule `training_examples` reads, through the views `v3_image_held` and
  `v3_image_allowed` (readable by their owner only); every other type is judged by its owner and its own holds,
  and a model's text or training entry also by its model's and version's. A training entry is never judged by its
  own scan, which the database does not hold: its producer applies that before submitting. `submit_prediction` refuses a V3 question on a subject not routed to `general`, whoever calls it.
- `subject_owner(type, id)`: `submit_prediction` stores an owner for images, `training_entry`
  (`<ModelFile.id>:<entry blob id>`) and each `<domain>_text` type, so `erase_owner` reaches them.
- `delete_predictions(sourceRef, limit)` (one run's undo, `scripts/v3-shadow-undo.ts`) and
  `delete_v3_subject_predictions(type, ids)` (the sweep): V3 questions only, at most 5,000 rows per call, change
  rows included, consensus re-run.
- `predictions_feed` and `changes_feed` leave out V3 questions.

Each prediction is mirrored to the ClickHouse table `v3ShadowPredictions` (DDL in `src/server/clickhouse/migrations/`,
180-day TTL). The nightly sweep (`sweepV3Shadow`) deletes V3 rows in both stores for subjects no longer routed to
`general`, ClickHouse rows of erased subjects, and label_store rows past 180 days. It fails the job when its last
success is over 48 hours old.

## Reading

Readers get a role that can select five views and nothing else: `labels_feed`, `predictions_feed`,
`changes_feed`, `training_examples` (trainable subjects with outcome and bytes pointer) and
`pipeline_failures` (trainable subjects the model got wrong). Pull `changes_feed` by
`("txid", "id") > (cursor)` in that order, and apply each row to keep a copy of the labels and predictions.
A `label` change whose `refId` is no longer in `labels_feed` means that label was taken back: delete it. The
view holds back rows of transactions still running, so a cursor never skips one;
a long transaction on the primary delays the feed until it ends.

`training_examples` reads each image subject's `Image` row when queried. It leaves out a subject whose
row is gone, carries a minor or real-person flag (the gate's `imageNotPersonFlagged`), or is held for
minor or real-person review (`needsReview` of `minor` or `poi`), or is held by the gate's CSAM and minor
legs (`labelStoreHeldSql`), and brings it back when that is lifted. Both rules are generated from the gate's own
definitions (`apps/knights` `image-gate.ts`) into the migration. Three legs are stricter than the gate on purpose:
the CSAM-report owner hold whatever block the image carries (`ownerHeldImageSql`), the level half of the skill check's
minor signal (`minorSignalLevel`), which the gate leaves to its callers, and an image with the pHash of a held image
(`heldPHashTwinSql`). Each only keeps an image out of training. A flag or hold change writes no `changes_feed` row, so read
trainable examples from `training_examples` itself rather than from a copy kept off the feed.

The reader role is created outside this repo; the migration's grant block is re-run once it exists.
There is no writer role: predictions come in through an authenticated site endpoint.
