# Plan: image detail sidebar interaction events

**Status:** In review — plan reviewed (two rounds, all lanes thumbs up); built in a draft PR. The ClickHouse table does not
exist yet.

The image detail sidebar is about to be reworked (compact tags, a tabbed "How it was made" card, a
post card on every image, an explore card). Today nothing records whether anyone opens Generation
data, presses Copy all, expands the tags or clicks a remix gallery entry, so there is no baseline to
judge the new cards against. This adds one event, `imageSidebarInteractions`, and instruments
today's cards with it. No visual change.

## What gets recorded

One row per interaction:

| column     | type                     | meaning                                                                                         |
| ---------- | ------------------------ | ----------------------------------------------------------------------------------------------- |
| `time`     | `DateTime64(3)`          | when the server received the event                                                              |
| `userId`   | `UInt32`                 | from the session, never the payload; 0 when signed out                                          |
| `imageId`  | `UInt32`                 | the image the sidebar belongs to                                                                |
| `card`     | `LowCardinality(String)` | `tags`, `post`, `howMade`, `explore`, `discussion`, `generationData`, `process`, `remixGallery` |
| `action`   | `LowCardinality(String)` | `open`, `close`, `tab`, `copyAll`, `expandTags`, `click`, `initialOpen`, `initialClosed`        |
| `tab`      | `LowCardinality(String)` | the tab chosen, for `action = 'tab'`; `''` otherwise                                            |
| `targetId` | `UInt32`                 | what was clicked (a tag id, an image id); 0 when nothing                                        |

The card and action lists are the spec's, accepted in full so the later sidebar tasks only add a
call. Instrumented now, exactly the four surfaces the spec names:

| card             | action                         | where                             |
| ---------------- | ------------------------------ | --------------------------------- |
| `generationData` | `open` / `close`               | the card's collapse toggle        |
| `generationData` | `copyAll`                      | the Copy all button               |
| `tags`           | `expandTags` / `close`         | the tags chevron                  |
| `tags`           | `open` / `close`               | the new sidebar's tags card fold  |
| `tags`           | `click`, `targetId` = tag id   | a tag chip's link to the tag feed |
| `remixGallery`   | `click`, `targetId` = image id | a gallery entry                   |

Post, Process and Discussion exist today but are not in the spec's list for this task, so they send
nothing yet. Only the sidebar on the image detail page sends events: the same components on feed
cards, the post editor and bounty entries send nothing.

### What "open" can and cannot tell us

Generation data starts open (`CollapsibleCard` `defaultOpen = true`), and its state is remembered
across images in localStorage (`image-detail-section:generation-data`). The tags expansion is
remembered the same way (`showAllTags`). So for these two cards an `open`/`expandTags` row is a
re-open by someone who folded it earlier, and most viewers send nothing at all.

The spec author's answer: keep close/copyAll/click as the baseline, and add each instrumented card's
**remembered state once per browser session**, on the first image detail view of the session:
`generationData` and `tags` each get one `initialOpen` or `initialClosed` row (about two rows per
session, not per view). That gives the share of viewers who start with a card folded. Without
session storage (private mode, blocked storage) no state row is sent, rather than one per view.

## Existing systems

Searches run: `gh pr list --search imageSidebarInteractions --state all` (none),
`git branch -a | grep -i sidebar` (only profile-sidebar work), `grep -rn enqueueTrackEvent src`,
`grep -rn "dataset.activity" src` (finds `ActivityReportingProvider`; an earlier, narrower grep had
missed it), `ls src/server/clickhouse/migrations`, `docs/features/README.md`
(no image-detail or telemetry entry), `node scripts/ports/touched.mjs` on the server files.

| Part                        | What already does some of it                                                                                                                                                                                                                                                                      | Extend or new                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Client transport            | `enqueueTrackEvent` (`src/components/TrackView/trackEventBuffer.ts:187`): buffers, flushes to `/api/track/batch` every 3 s, at 20 events, and on `visibilitychange`/`pagehide` via `sendBeacon`; never throws                                                                                     | Reuse as is                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Batch route                 | `/api/track/batch` (`src/pages/api/track/batch.ts`, `createTrackBatchHandler`): same-origin guard, per-event parse, one `Tracker` per batch, dispatch by `kind`                                                                                                                                   | Extend: one new `kind` with its own branch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Batch schema                | `trackBatchEventSchema` (`src/server/schema/track.schema.ts:1165`), a union on `kind`                                                                                                                                                                                                             | Extend: an `imageSidebar` arm                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Go port of the route        | `beacon-go` answers `/api/track/batch` in shadow (`ports/manifest.json:256`, `apps/beacon-go/internal/beacon/trackbatch.go`). A kind it does not know is `track-event-invalid` and the whole batch goes to Node                                                                                   | Extend: a named fallback reason `track-image-sidebar`, so these batches are counted as a known Node-only kind, not as invalid (as `impression` was before its sink was ported)                                                                                                                                                                                                                                                                                                                                                                          |
| Row writer                  | `Tracker.impressions` (`src/server/clickhouse/tracker.ts:777`): `trackMany`, one direct ClickHouse insert per batch (`async_insert`), userId only. `tagEngagement` (`:1032`) is the one-row-per-request tracker-service pattern                                                                   | Reuse the `impressions` shape: one `trackMany` per batch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `actions` table + `details` | `AppStore_Action` (`track.schema.ts:984`, actor-meta-free in `tracker.ts`, Go arm in `trackbatch_arms.go`) is the closest precedent: one client-postable type with the step in `details.action`                                                                                                   | Not used. Touch points compared: an action type needs a schema arm, an `actions.type` Enum16 widening **plus a tracker restart** (the step that shipped two features collecting zero rows, `migrations/README.md`), a Go arm and regenerated beacon-go vectors; the new kind needs a schema arm, a route branch, a tracker method, a Go fallback reason and a `CREATE TABLE` with no restart. Comparable code; the table wins on the spec's explicit ask for its own table with a TTL (`actions` has none) and on typed columns for per-card `GROUP BY` |
| `data-activity` clicks      | `ActivityReportingProvider` (`src/providers/ActivityReportingProvider.tsx`, mounted in `_app.tsx`) records any clicked `data-activity` slug into the `activities` table via `/api/internal/activity`. Copy all (`copy:image-meta`) and the tag link (`tag-click:image`) are already counted there | Runs beside, untouched. Those rows carry a slug and a user only: no image, no card, no tag id, and nothing for the chevron, the fold or the remix gallery, so they cannot give per-card rates per image view. The baseline query reads the new table only. Retiring the two slugs is a separate decision (other readers of `activities` may use them)                                                                                                                                                                                                   |
| Card open state             | `CollapsibleCard` (`src/components/Image/DetailV2/CollapsibleCard.tsx`)                                                                                                                                                                                                                           | Extend: optional `onToggle(open)`, called from the reader's click or key only, not from `expandFor`                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| Denominator                 | `TrackView type="ImageView" entityType="Image"` (`ImageDetail2.tsx:537`) writes `views`                                                                                                                                                                                                           | Reuse                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| DDL home                    | `src/server/clickhouse/migrations/*.sql`, applied by hand                                                                                                                                                                                                                                         | New file there                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

## Design decisions

- **One `trackMany` insert per batch.** The batch route collects the batch's `imageSidebar` events
  and hands them to `Tracker.imageSidebarInteractions(rows)` once, like impressions. Volume is not
  measured (ClickHouse was unreachable from here during planning); plausible rates put it at a
  fifth to a third of image views, so per-event tracker requests are the wrong default. This also
  means rows go straight to ClickHouse, not through the tracker service, so no tracker restart.
- **`LowCardinality(String)` columns, not `Enum8`**: a new card or action is a zod change only. The
  zod enums are the allowlist; `tab` is at most 32 characters of `[a-zA-Z0-9-]`; `imageId` and
  `targetId` are `.int().positive().max(2_147_483_647)` like the sibling batch schemas.
- **`userId` from the session only**, no IP or user agent (as on `impressions`). The saved query
  therefore de-duplicates signed-in viewers by `userId`; signed-out rows (`userId = 0`) cannot be
  de-duplicated and are reported as raw counts beside them.
- **Scoped by a provider, not by props.** `ImageSidebarEventsProvider imageId` wraps the sidebar's
  `ClientOnlySection` in `ImageDetail2`; `useImageSidebarEvent()` returns a no-op outside it, so
  `VotableTags`, `VotableTag` and `ImageGenerationData` stay silent on feed cards, the post editor
  and bounty pages without a prop threaded through each. Not `ImageDetailContext`
  (`ImageDetailProvider.tsx:63`): it holds no current image id (only an index into its items), its
  value is a fresh object on every provider render, and its accessor throws outside the provider;
  subscribing every tag chip to it would re-render them on each detail-state change. The new
  provider's value is memoized on `imageId`.
- **No feature flag**, and not behind the sidebar rework's flag (`imageDetailSidebarV2`): everyone
  is tracked, so the old sidebar's baseline is measured. No UI changes, and the closest telemetry precedent (`UserMenu_Click`) ships
  unflagged. Every event comes from a click or key press, never an effect, so a render loop cannot
  emit; no client-side dedupe (two quick toggles are two real toggles).
- **Table:** `MergeTree`, `PARTITION BY toYYYYMM(time)`, `ORDER BY (card, action, time)`,
  `TTL toDateTime(time) + INTERVAL 400 DAY` with `ttl_only_drop_parts`. That is the form of the
  recent event tables read as rates over a time window (`emailEvents`, `appBlockEvents`,
  `notificationDigestEvents`); many older tables have no partition or TTL. 400 days keeps a
  year-over-year comparison.

## How it ships

One PR, one release. The release constraint is migration ordering: the table must exist before the
code that inserts into it deploys, or the inserts fail (logged to Axiom as "Failed to track"; with
`async_insert` some may fail silently) and those events are lost.

1. An infra owner applies
   `src/server/clickhouse/migrations/2026-12-07-image-sidebar-interactions.sql` (no tracker restart:
   rows do not go through the tracker service).
2. Merge and deploy.
3. Right after the deploy reaches production, the PR author confirms with a real event: fold and
   reopen Generation data on any image, wait for the 3 s flush, then `SELECT count() FROM default.imageSidebarInteractions WHERE time > now() - INTERVAL 1 HOUR`
   is non-zero. A zero without that interaction proves nothing.
4. Save the per-card query below where the spec author wants it (open question).

During the rolling deploy, a browser on new code whose batch holds only sidebar events and lands on
an old pod gets a 400 (nothing in the batch parses there) and retries it on the next 3 s flush until
it reaches a new pod; mixed batches lose only the sidebar events. Accepted: it lasts as long as the
rollout and is bounded by the buffer's cap.

### The saved query: per-card rates per 1,000 image detail views

```sql
WITH
  (SELECT count() FROM default.views
   WHERE createdDate >= today() - 7 AND time >= now() - INTERVAL 7 DAY
     AND type = 'ImageView' AND entityType = 'Image') AS views
SELECT
  card,
  action,
  count() AS events,
  countIf(userId != 0) AS signedInEvents,
  uniqExactIf(userId, userId != 0) AS signedInUsers,
  round(count() * 1000 / views, 2) AS per1000Views
FROM default.imageSidebarInteractions
WHERE time >= now() - INTERVAL 7 DAY
GROUP BY card, action
ORDER BY card, action;
```

Share of sessions that start with each card folded:

```sql
SELECT card, round(countIf(action = 'initialClosed') / count(), 3) AS foldedShare, count() AS sessions
FROM default.imageSidebarInteractions
WHERE action IN ('initialOpen', 'initialClosed') AND time >= now() - INTERVAL 7 DAY
GROUP BY card;
```

`views` is partitioned by `createdDate`, so the `createdDate` bound is what prunes it. Both sides
include signed-out traffic; `signedInUsers` is the de-duplicated figure.

## Open questions

- Answered by the spec author: the baseline is close/copy/click plus the once-per-session state rows
  (not a row per view); the saved query becomes a Metabase question the spec author's seat saves once
  the table has a few days of rows.
- **For the repo owner:** which infra owner applies the DDL, before the deploy.

## Tests

- Tracker: `imageSidebarInteractions` inserts one batch into the table named by the migration, with
  exactly the migration's columns, `userId` from the session (a payload `userId` is ignored), and
  `''`/`0` for absent `tab`/`targetId`.
- Batch route (the existing `src/tests/api/track/batch.test.ts`): a batch of two sidebar events
  and one action makes one sidebar call carrying both rows and one action call. No separate schema
  test: a schema rejecting bad input is the kind of validation test `.claude/rules/testing.md` skips.
- Browser test (`ImageSidebarEvents.browser.test.tsx`, the app's real hooks over
  `test/scriptedTrpcNetwork`, with only `fetch` stubbed and the real beacon buffer flushed): inside
  the provider, folding and reopening Generation data, Copy all, the tags chevron, a tag click and a
  remix entry click each post exactly one event with the expected fields (the only pre-release guard
  against a double-fire, since there is no flag); the same tag link rendered outside the provider
  posts nothing, next to one inside it that does. The session's first image view posts one state row per card
  (from the stored folds), and a second image view posts none. The tags chevron gains an accessible name ("Show
  all tags" / "Show fewer tags") so it can be found; nothing visual changes.
- Go: a batch with an `imageSidebar` event falls back as `track-image-sidebar`.
- No layout change, so no phone-width check is needed beyond confirming the sidebar still renders in
  the bottom sheet.

## Not in this change

- Applying the DDL (an infra owner).
- Creating the saved question (needs the table first, and the answer on where it lives).
- Events for Post, Process and the cards that do not exist yet; their tasks add a call.
- Events for the Discussion card. They were not in the requester's list, and the Liked by task
  (6/7) adds none, since an owner-only call would skew the rate. Follow-up: instrument the
  Discussion card for everyone, when someone asks for its rate.
