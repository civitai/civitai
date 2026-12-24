# Plan: image detail sidebar rework (tasks 2–7)

**Status:** In progress — tasks 2 and 3 planned (v2: two plan-review rounds, five lanes, all thumbs up; the scale lane was skipped because neither adds a query) and built; task 4 planned (v3: a redesign after round 1, then two rounds, six lanes, all thumbs up) and built; task 5 planned (v3: three rounds, six lanes, all thumbs up); task 6 planned (v3: three rounds, five lanes, all thumbs up); task 7 planned (v2: a redesign to the spec's wrapper after round 1, six lanes, all thumbs up); later tasks are added as sections when they are
planned. The interaction events (task 1) are in `docs/image-sidebar-events-plan.md`.

The rework ships as one PR. Each task is its own section. Every section below the ad stays inside
`ClientOnlySection name="image-detail-sidebar"` in `ImageDetail2.tsx`.

## One flag for the whole rework

The PR owner's decision (Dec 10): one flag turns on the whole new sidebar,
`imageDetailSidebarV2: { availability: ['mod'], fliptKey: 'image-detail-sidebar-v2' }`
(`src/server/services/feature-flags.service.ts`). It replaces the per-card flags the task sections
below were first built with; where a section names its own flag, read this one.
- Every client gate and every server gate reads it. That covers `collection.getPublicByImage`
  (task 5) and `image.getSimilar` (task 7), both via `isFlagProtected`.
- With the flag off, the sidebar is today's, exactly: each task keeps its flag-off branch.
- The sidebar interaction events (task 1) are not behind it. Everyone is tracked, so the old
  sidebar's baseline is measured too.
- **Similar (task 7) stays moderators only** until the search owner signs off on its load. This is
  one extra check on top of the flag, not a second flag:
  - on the server, the shared `isModeratorView` middleware (`src/server/trpc.ts`) on `image.getSimilar`;
  - on the client, `currentUser.isModerator` in the Similar tab's `hidden`.

  Both carry a comment naming the sign-off as the condition to remove them.

Mods-first works as before: mods see the new sidebar while Flipt is unreachable or the flag does not
exist yet; Flipt decides once it exists. Creating it is production config, done by an owner.

**Brake (owner item: the PR owner, or someone they name).** Before the release tag, create
`image-detail-sidebar-v2` in Flipt: a boolean, `enabled` false, with one rule that turns it on for
mods. `enabled` is only the answer when no rule matches.
- **To turn the new sidebar off for everyone, mods included:** disable or delete the mod rule and
  leave `enabled` false. The server gates refuse at once; the page shows today's sidebar on the
  viewer's next load.
- **Deleting the flag, or a Flipt outage,** falls back to `['mod']` and leaves it on for mods.

**Removal:** a follow-up removes the flag, its flag-off branches, and Similar's moderator check once
the search owner has signed off. Its closing condition: none of them remain, checked by the
reviewer of the removal PR.

## Task 2 · Tags as a plain line, at the bottom

> Revised after tester feedback: see "Revisions after tester feedback" at the end.

Flag: the rework's one flag (above). Built first behind its own `imageDetailCompactTags`.

**Revised December 8th on the spec author's pick (spec v5).** This replaces the first build of the task, which
showed compact chips in two rows near the top with a ⋯ menu for every viewer. The median image
carries 32 tags, and about 1% of images ever get a tag vote, 77% of those votes from the creator.
So tags stop being a card with vote controls and become one plain line of links, the last thing on
the panel. Nothing changes on the server or in the rules: `tag.addTagVotes`,
`tag.removeTagVotes` and their side effects are untouched.

### Existing systems

Searches run:
- `grep -rn "<VotableTags" src`: 5 callers; only `ImageDetail2` passes a `variant`.
- `grep -rn showAllTags src`
- `grep -rn getTagFeedHref src`
- `grep -rn countFittingItems src`
- `grep -rn "startAdding\|defaultAdding\|voting=" src`: only this task's first build uses them.
- `grep -rn openSetBrowsingLevelModal src`: 9 files.

| Part | Exists today | Extend or new |
| --- | --- | --- |
| Tag list | `VotableTags` with `variant: 'compact' \| 'full'` (this PR's first build); `full` is today's component | `variant: 'line' \| 'full'`. `full` is unchanged; `line` replaces `compact` |
| Line rendering | `CompactVotableTags` (this PR): chips in two rows, measured with `countFittingItems` and `useResizeObserver`; overflow stays mounted but hidden | Reworked into `VotableTagsLine`: the badge, then text links on **one** row, with `+N` and the owner/mod ⋯ at the end. Same measuring and keep-mounted approach. The `rows` parameter is removed, since nothing uses two rows any more |
| Tag link | The `VotableTag` link (`VotableTag.tsx:247-258`): `getTagFeedHref(tagId, mediaType)`, the label from `getTagDisplayName` (moderation display names and overrides such as 1girl→woman), `data-activity="tag-click:image"`, and the `tags` `click` event with no target for a tag still being voted in (id 0) | Extracted into one `TagFeedLink` that both the chip and the line render, so the label, href, activity and event cannot drift apart. The chip's look stays its own |
| Rating badge | `BrowsingLevelBadge` in `VotableTags`. For any signed-in viewer, clicking it opens "Vote for image rating" (`openSetBrowsingLevelModal` → `image.updateImageNsfwLevel`), a community rating signal used in moderation, not a tag vote | Reused first on the line, **click kept**. The spec moves *tag* voting off the sidebar, and removing the rating vote would drop a moderation signal nobody asked to remove. Put to the spec author as a question (below) |
| Non-public tags | `VotableTags` filters them with `features.canViewNsfw` (`visibleTags`) | Unchanged; `+N` counts only the tags that pass |
| Expanded state | `showAllTags` in localStorage (site-wide) | Reused. Expanded, the line wraps and `+N` becomes "Show less", the collapse control the spec's "expands and collapses in place" needs |
| Editor modal | `openContentDialog({ title: 'Tags', children: <VotableTags variant="full" canAdd … /> })` (this PR) | Reused unchanged: today's component, with arrows, the add control, and the mod tag adder (mods only) |
| Who gets ⋯ | Every viewer, with Suggest / Vote / Hide / Edit items (this PR) | A `canEdit` prop, which `ImageDetail2` passes as `isOwner \|\| isModerator` (`isOwner` already exists there). It is a single button that opens the modal; there is no menu |
| Chip `voting` prop, `VotableTagAdd` `defaultAdding`, `VotableTags` `startAdding` | Added by this PR's first build for the old menu | Removed; nothing calls them now |
| Placement | `VotableTags` near the top of the sidebar branch in `ImageDetail2` | With the flag on, the line is the last child of the sidebar branch, after `ImageExternalMeta`, and the old card is not rendered. With the flag off, today's card stays where it is |
| Events | `tags` `expandTags` / `close` on `+N`, and `click` on a link (task 1) | Same. The ⋯ button sends nothing, so the tag-click count stays clean |

### Design

- **Layout.** One row with no card, border or heading: the badge, then the tags as `Anchor`s in muted
  body text, then `+N` (a text button), then ⋯ for owner and mods.
- **Comma placement.** The separating ", " sits inside each link's own inline element, so a flex gap
  cannot collapse it into "a,b,c". A browser test checks the rendered text.
- **Cutting.** The line is cut by layout, not a fixed count: `countFittingItems` over one row. Each
  item is measured with its comma. A viewer with no ⋯ has no tail slot, so no gap is reserved for
  one. Hidden links stay mounted (`invisible absolute`, `aria-hidden`), so a wider container
  re-measures and shows more.
- **`+N`.** It is the visible tags minus the shown ones, and there is none when everything fits.
  Expanded, everything shows and wraps, and "Show less" and ⋯ follow the last link.
- **Viewers.** Anyone who is neither the owner nor a mod gets no tag vote UI: no arrows, score bar,
  menu or add control. The badge keeps its rating-vote click (see above).
- **Position.** The line is last after External data (and after the song "More from" card on a
  song page), on desktop and in the phone sheet, since both use the same branch. It stays inside
  `ImageSidebarEventsProvider`; outside it the click events would be dropped silently.
- **Flag off.** `variant="full"` where it is today, unchanged.

### How it ships

It ships inside the one PR, behind its flag, mods first. There is no server change and no migration.

**Temporary code:** the flag-off branch (today's card in its old place). It is removed by
the follow-up whose closing condition is "flag at 100% and the flag-off branch deleted", checked by
the reviewer of the flag-removal PR. That is the same condition tasks 4 and 5 use, filed as one
task for the rework's flags.

**Brake:** the rework's one flag (above). Off restores today's card; nothing else holds state.

**Read-back after deploy (owner item: the PR owner, or someone they name).** As a mod, open an image with 32
or more tags and check that:
- the line is last, after External data, on desktop and at phone width;
- `+N` equals the visible tags minus the shown ones;
- ⋯ opens the modal, and an upvote and an un-vote both succeed;
- a non-mod still sees today's card.

**Widening signal.** When the flag goes past mods, compare daily tag votes before and after, split
into owner/mod and everyone else. A drop from everyone else is expected. A drop in owner/mod votes
means ⋯ is broken, and the flag goes off.

### Tests

- **Browser** (scripted network, real providers), at 450px and at phone width (≈375px):
  - The line is one row and its links are shown. Tags past the width are hidden and counted by
    `+N`. `+N` expands (the line wraps) and "Show less" collapses it. A wider container shows more
    links.
  - The text reads "a, b, c" with spaces, and an overridden tag (1girl) shows its display label. Each link goes to its tag feed. A viewer without
    `canViewNsfw` is neither shown nor counted R tags.
  - A signed-in viewer who is not the owner sees the links (a positive check that the line
    rendered) and no ⋯, arrows or add control. The badge is present and opens the rating modal,
    pinning today's rating-vote behaviour so a change to it is deliberate.
  - The owner, through ⋯: an upvote calls `tag.addTagVotes`, a downvote calls it with the downvote,
    an un-vote calls `tag.removeTagVotes`, and adding a tag calls `addTagVotes`.
  - A mod, through ⋯: sees and uses the moderation adder.
  - Flag off (`variant="full"`): today's chips with vote arrows.
- **Placement**, in the existing `ImageDetail2.clientOnlySections` browser test (its feature-flag mock
  becomes settable; no new module mock):
  - flag on, the tag line is the last element of the sidebar, after External data;
  - flag off, today's card is where it was.
- **Unit:** `countFittingItems` gets one-row cases: all fit, a cut with a tail, and a cut with no
  tail (the no-⋯ viewer). The two-row cases go with the `rows` parameter.
- **Owner item, unchanged:** the moderation owner signs off before merge.

### Answered by the spec author

- **Rating badge:** it keeps its click. Spec v8 (Dec 8): "The rating badge keeps today's click (the
  'Vote for image rating' dialog)… 'no vote control' below means tag votes."

Follow-up (separate, not this task): non-creators can no longer cast tag votes from the sidebar,
including downvotes on wrong moderation tags. After rollout, watch whether tag disputes reaching
moderators change.

## Task 3 · "How it was made"

> Revised after tester feedback: see "Revisions after tester feedback" at the end.

Flag: the rework's one flag (above). Built first behind its own `imageDetailHowMade`.

Process, Remixed from and Generation data describe the same thing and already share one query.
One card with tabs replaces the three.

### Existing systems

Searches: `grep -rn "<Tabs" src/components` (Mantine `Tabs` in `Apps/ReportTabs.tsx`,
`Apps/ReviewDetailTabsView.tsx`, `Sticker/StickerPicker.tsx`; the spec's
`CivitaiWrapped/CivitaiTabs.tsx` no longer exists), `grep -rn useImageProcessData src`,
`grep -rn "useImageGenerationData(" src`.

| Part                               | Exists today                                                                                                                                                                | Extend or new                                                                                                                                                                                                 |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Card shell                         | `CollapsibleCard` (title, icon, actions, storage, lazy mount, `onToggle`)                                                                                                   | New `TabbedCollapsibleCard` built on it, beside it                                                                                                                                                            |
| Tabs                               | Mantine `Tabs` (about 30 users; `Apps/ReportTabs.tsx` puts a count chip in a tab label)                                                                                     | Reuse: `keepMounted={false}` so only the active tab mounts; the list gets `flex-nowrap overflow-x-auto` so it scrolls sideways on narrow widths; counts as a small `Badge` in the label, as `ReportTabs` does |
| Prompt                             | `ImageMeta`                                                                                                                                                                 | Reuse as is                                                                                                                                                                                                   |
| Resources                          | `ImageResources`, 3-item limit + "show more"                                                                                                                                | Extend: `limit` prop, the tab passes none (show all)                                                                                                                                                          |
| Process                            | `ImageProcess` (card + tools/techniques)                                                                                                                                    | Split: `ImageProcessBody` (no card) used by the old card and the tab                                                                                                                                          |
| Remixed from                       | `ImageRemixOfDetails` (card + `image.get` per verified source, hidden-preference filter)                                                                                    | Split: `useRemixSources(imageId)` + `ImageRemixOfBody`; the old card uses both                                                                                                                                |
| Copy all                           | inline in `ImageGenerationData` (`encodeMetadata(meta)`)                                                                                                                    | Extract `CopyAllMetaButton({ meta, card })`, used by both cards (same text by construction; `card` is the event card, `generationData` or `howMade`)                                                          |
| Once-per-session fold row (task 1) | `ImageSidebarEventsProvider` sends `generationData` `initialOpen`/`initialClosed` from `image-detail-section:generation-data`                                               | Extend: with the flag on it sends `howMade` from `image-detail-section:how-made` (falling back to the migrated value), so the row describes the card on screen                                                |
| Data                               | `useImageGenerationData` / `useImageProcessData` (one `image.getGenerationData` request; the public process read for signed-out viewers when generation data needs sign-in) | Reuse: same hooks, same input, so React Query still sends one request                                                                                                                                         |

### Design

- `TabbedCollapsibleCard({ title, icon, actions, storageKey, tabs, onToggle, onTabChange })`, tabs
  `{ value, label, count?, hidden?, content }[]`. Selected tab in localStorage
  `image-detail-tab:${storageKey}`; a stored tab that is hidden now falls back to the default tab, then
  the first visible one. Renders nothing when every tab is hidden.
- Card "How it was made", `storageKey="how-made"`, actions = Copy all (when there is meta). Tabs and
  the rule that hides each, the same rule its card uses today:
  - **Prompt** (`ImageMeta`): hidden without meta. Signed-out viewer while generation data needs
    sign-in: this tab shows today's sign-in prompt instead.
  - **Resources** (`ImageResources`, all of them), count = resources: hidden without resources.
  - **Process** (`ImageProcessBody`): hidden without tools and techniques.
  - **Remixed from** (`ImageRemixOfBody`): hidden unless a verified source survives the viewer's
    filters (the sources hook runs in the card, as the old card's did on mount).
- Default tab: Prompt if shown, else the first shown.
- Open-state migration: when `image-detail-section:how-made` was never written and
  `image-detail-section:generation-data` was, `how-made` starts from that value.
- Flag on: `ImageDetail2` renders this card where Generation data was, and drops the Process,
  Remixed from and Generation data cards. External data stays its own card. Flag off: unchanged.
- Events: `howMade` `open`/`close`, `tab` (with `tab`), `copyAll`, so task 1's baseline keeps
  measuring folds and copies under the flag.
- Rollback: the new card's fold and tab choices live under new keys and are not written back to
  `generation-data`; with the flag off the old card keeps its own stored state.

### Tests

- Browser, real components over the scripted tRPC network: an image with only a prompt shows one
  tab; with resources and process shows those tabs with counts; a stored tab that is now hidden
  falls back; only the active tab's content mounts; Copy all copies the same text as the old card for
  the same meta; one `image.getGenerationData` request for the whole sidebar (the scripted network
  counts requests; a signed-out viewer while generation data needs sign-in sends the public process
  read instead, as today). Phone width checked.
- Flag off, real components: the Process and Remixed-from cards still render and still hide when
  empty, and Generation data's Resources still shows 3 items and "show more" (`ImageResources`
  without `limit`).

## Task 4 · Post card on every image

Flag: the rework's one flag (above). Built first behind its own `imageDetailPostCard`.

33% of posts have a title and 49% more than one image, but the post card loads from the contest
query, so it shows only on contest entries. Show it whenever the image is in a published post,
with the rest of the post as a strip.

**Version 3** (v2 was a redesign after round 1; v3 answers the v2 round). v1 added a procedure, `image.getPostSummary`,
over a shared Redis copy of each post's images. Round 1 found that copy re-implements the viewer
rules the post page's own query already enforces, and missed three: a minor or SFW-only model's
held gallery level, the selectable-level trim (Blocked-rated images), and the viewer's
browsing-settings tag exclusions; it also needed new busts in paths the flag does not gate. v2
reads what the post page reads.

### Existing systems

Searches: `grep -rn getPostDetailByImageId src`, `grep -rn useImageContestCollectionDetails src`,
`grep -rn usePostImagesWithTail src`, `grep -rn "image.getInfinite" src/components/Post`,
`grep -rn getPostDetailVisibility src/server`, `grep -rn getHeldGalleryLevel src/server`.

| Part                                                                  | Exists today                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | Extend or new                                                                                                                                                                                                |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Post title, detail, visibility                                        | `post.get` (`getPostDetail`, `getPostDetailVisibility`: published, not model-restricted, nsfwLevel set; owner and mods see their own). Already called by `ImageDetail2` for text slides                                                                                                                                                                                                                                                                                                                                                                                                                                                     | Reuse: `post.get({ id: image.postId })`                                                                                                                                                                      |
| A post's images, with the server's viewer rules                       | The post page's query, `image.getInfinite({ postId, … })` (`PostDetail.tsx`). `getInfiniteImagesHandler` clamps to the held gallery level of a minor or SFW-only model (`getHeldGalleryLevel`; covered for `postId` by `image-feeds-gallery-hold.test.ts`); `getAllImages` applies published post, not Private, selectable levels, `enforceBlockedBrowsingTags` (browsing-settings tag, POI and minor exclusions), songs per viewer, review state, restricted, blocked media; ordered `index, id`. Not on the server: a contest collection's level cap, which the post page applies on the client (`viewerCollectionCap`, `PostDetail.tsx`) | Reuse through the hook below, **without** `pending` (only published, reviewed images; the owner's pending images are not siblings). `getAllImages` does not query-cache a `postId` read                      |
| The hook that wraps that query                                        | `usePostImagesWithTail({ seed, postId, browsingLevel, enabled })` (`Image/AsPosts/usePostImagesWithTail.ts`): `image.getInfinite({ postId, limit: POST_IMAGE_LIMIT, include: ['cosmetics','tagIds'] })` + `useApplyHiddenPreferences`, `skipBatch`, 5-minute stale time, never broadens on a null `postId`                                                                                                                                                                                                                                                                                                                                  | Reuse with an empty module-level `seed`; extend it to also return `hasMore` (the page's next cursor), so it can share its query key with the detail modal opened from an unfiltered gallery                  |
| Post-scoped detail                                                    | `ImageDetailProvider` runs `useQueryImages({ postId, browsingLevel })` when the detail is opened scoped to a post (`?postId=`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Not reused: it is only present for post-scoped opens and carries the viewer's own browsing level and paging; the card needs the same answer on every open. The hook's query is cached per post for 5 minutes |
| Tiles                                                                 | `AspectRatioImageCard` (wraps `ImageGuard2`: the viewer's blur) with `RoutedDialogLink`, as `ImageRemixOfDetails` draws its tiles                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Reuse                                                                                                                                                                                                        |
| Viewer's level                                                        | `useViewerBrowsingLevelDebounced` (as `RemixGalleryCard`: the sidebar's provider is set to this image's rating, which must not scope other images)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Reuse                                                                                                                                                                                                        |
| Card                                                                  | `ImageDetailPostCard` (title, 75px-clamped detail; storyline mode drops the detail)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Extend: optional `postId`, `siblings`, `moreCount`, `countLabel`; same storyline rule                                                                                                                        |
| Readers of the contest `post` field                                   | only `ImageDetail2`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Flag on: not read. Flag off: still read, so the field stays while the flag exists                                                                                                                            |
| A new procedure and cache (the spec's `image.getPostSummary` + Redis) | —                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | **Not built**: a departure from the spec's letter, for the reasons above; put to the spec author (see Departures)                                                                                            |

### Design

- With the flag on and the image in a post (`image.postId`; not a text slide): `post.get({ id })`
  and `usePostImagesWithTail({ seed: [], postId, browsingLevel: viewerLevel, enabled })`, both
  enabled only when the flag is on. Nothing renders while either loads, or after an error.
- **Contest posts** (`post.collectionId` set): no sibling strip. The post page caps a contest's
  images at the collection's level on the client, and repeating that here (collection metadata,
  manager bypass, judging) is more than this card needs; contest entries already have the Contests
  card. Title and detail still show, without a count.
- `siblings` = the hook's images without the current one. The strip shows the first 4 as
  `AspectRatioImageCard` tiles (blurred per the viewer's settings) linking into the image detail;
  a `+N` tile counts the rest and links to the post. "N images" counts the whole post including
  this image; when the hook reports `hasMore` (more than 20, the most a post can hold today; only
  older posts exceed it) it reads "20+ images".
- Header: the title, linking to `/posts/{postId}`; an untitled post reads "From this post", as in
  the mockup.
- Hidden when there is no title and no sibling the viewer can see. Storyline mode keeps today's rule
  (title only).
- Position: with the flag on, first after the creator block (the spec's final order, confirmed by
  the spec author on 2026-12-08). Flag off: today's card, today's place.
- Events: `post` `click` with `targetId` = the sibling clicked; a title or `+N` click sends none.
- Scope: the card renders inside `SearchBrowsingScope` (the viewer's level and a nested addons
  provider), and passes the viewer's addon filters (`useFeedAddonFilters`) with the read, as the post
  page does. The sidebar's own level and addons follow this image's rating, which must not decide
  what other images show (found in code review: minor/POI exclusions resolved at a PG image's level
  were off for a mature viewer). Both reads start together; a contest post's image answer goes
  unused.

### How it ships

Inside the one PR, behind its flag. No server change. The contest controller's `post` field and the
old card's read of it stay while the flag exists (the flag-off path reads them). Removing both is a
follow-up whose closing condition is "flag at 100% and the flag-off branch deleted", checked by the
reviewer of the flag-removal PR.

### Cost and the widening gate

Per image detail view with the flag on: one `post.get` (3–5 reads: the post, a block check,
storyline texts, an app-chip marker) and one `image.getInfinite` by `postId`, which runs the whole
`getAllImages` DB path (blocked-tags, held-level and gallery lookups, the indexed SQL, its cache
fetches) and holds a slot in the shared `heavy-image` bulkhead (20 per pod, shared with the main
feed). The post read is cached by React Query for the session; the images read for 5 minutes (the hook's stale time), so paging through one post costs them about once. Detail views are about 2.8M a day
(told by `docs/features/feed-impressions.md`, not measured here).

Gate before widening past mods, run by the PR author (or whoever widens the flag) at a 5% rollout,
compared with the day before: `heavy-image` bulkhead rejects (`request-bulkhead.ts`) do not rise
above the prior day's rate, and `image.getInfinite` p95 does not rise by more than 10%. If either
fails, stop at 5% and the owner decides between a sidebar read that does not take a heavy slot and
a `postId` cache tag in `getAllImages`. Turning the flag off stops new page loads only; open tabs
keep it until they reload.

### Tests

- Browser, real components over the scripted tRPC network (the network answers what the server
  would): a non-contest image in a multi-image post shows the title link, 4 sibling tiles and `+N`;
  a contest post shows no strip; an X sibling renders behind the blur for a viewer with blur on;
  an untitled post shows "From this post"; a one-image untitled post shows nothing; a sibling
  hidden by the viewer's preferences is not shown; a full page reads "N+"; storyline mode drops the
  detail; the request carries no `pending` and the viewer's level; flag off renders today's card.
  Phone width (375px) checked.
- No new server code, so no new router test; the visibility the spec's router test asked for is the
  post page's own, already covered (`image-feeds-gallery-hold.test.ts` for the held level on a
  `postId` read, `post-detail-visibility.test.ts` for the post).

### Departures from the spec, put to the spec author (mail 2026-12-08)

No `image.getPostSummary` procedure; no Redis cache (replaced by the widening gate above); no new
router test (the existing ones cover the reused reads); the spec's visibility check (the contest
controller's `assertImageVisibleToViewer`) replaced by `post.get`'s own visibility rule plus the
image page's own `image.get` gate; the contest `post` field kept while the
flag exists; the owner's pending images not shown as siblings; no strip on contest posts. Default
until answered: this plan.

## Task 5 · "More like this": In collections + Remixes

Flag: the rework's one flag (above). Built first behind its own `imageDetailExplore` (the spec's name).

The panel has no discovery surface. A tabbed card after "How it was made": **In collections**
(public collections that hold this image), **Remixes** (today's remix gallery, moved in), and a
reserved **Similar** slot, hidden until task 7. Each tab is hidden when empty; the card is hidden
when all are.

Decided with the spec author (mail, 2026-12-08): contest-mode collections are excluded (the Contests
card already shows them); order by item count, newest first on ties.

### Existing systems

Searches: `grep -rn "CollectionItem" src/server/services/collection.service.ts`,
`grep -rn eligibleCollectionIds src/server`, `grep -rn getAllCollectionsInfiniteHandler src/server`,
`grep -rn "createCachedObject" src/server/services/*.cache.ts`, `grep -rn RemixGalleryCard src`,
`ls src/server/search-index` (the metrics-images index the spec names is retired: no `collectionIds`).

| Part | Exists today | Extend or new |
| --- | --- | --- |
| Collections holding an image | None for public collections. `getUserCollectionItemsByItem` (the viewer's own, for the save modal), `getContestsFromEntity` (contest mode only) | New query, `CollectionItem` by `imageId` (hash index), `status = ACCEPTED` |
| Which collections may be shown | `collectionSemanticEligibleText` (`semantic-collection-eligibility.ts`): read Public, availability not Unsearchable/Private, owner not -1/banned/deleted, nsfwLevel set and not Blocked; `eligibleCollectionIds(ids, browsingLevel)` re-checks it live (`semantic-collection-search.service.ts`) | Reuse the rule in the cached query, plus `availability = 'Public'` (the spec's rule; the shared rule also admits EarlyAccess) and `mode` not Contest and not Folder; per request a live check of the same rule **and** that this image is still an accepted item, at the viewer's clamped level |
| Card data for a list of ids | `getAllCollectionsInfiniteHandler({ input: { ids, limit, browsingLevel } })`, which semantic collection search hydrates through | Not reused: it re-sorts by `createdAt` and cuts at `limit`, runs a live unbounded `COUNT(*)` per collection (`getCollectionItemCount`), a contributor count and up to 10 fallback cover images per cover-less collection, none of which the row shows, and item-count ordering aims every request at the largest collections. The row's fields (name, owner, cover, item count) are cached per image instead |
| Cover checks | `getAllCollectionsInfiniteHandler` (`collection.controller.ts`) runs three on each cover: `withServableCovers` (servable/withheld for this viewer), `isCoverWithinBrowsingLevel` (the cover's rating and ToS at the clamped level), `getRequestImageFilter` (the browsing-settings tag/POI/minor exclusions; the viewer's own hidden tags are filtered on the client) | Extract those three into one exported helper, `filterCollectionCovers(rows, ctx, browsingLevel)`, used by the handler (unchanged behaviour) and by this procedure on the at most 5 rows, over the covers' **live** rows; plus drop a cover whose uploader the viewer hid or blocked |
| Client hidden preferences for collections | `useApplyHiddenPreferences({ type: 'collections' })`: level, hidden owner, hidden cover image, hidden/system tags on the cover, POI and minor on the cover (as the collections feed uses it) | Reuse on the rows |
| Hidden and blocked owners | `getAllHiddenForUser` + `viewerExcludedUserIds` (hidden, blocked, blocked-by) | Reuse on the server too |
| Item counts for ordering | `CollectionMetric.itemCount` (timeframe `AllTime`, written by the metrics job) | Reuse, cached with the row |
| Per-image cache, empty results cached | `createCachedObject`, lazy instance, `idKey: 'imageId'`, notFound markers for empty (`contest-collection-items.cache.ts`) | New `image-public-collections.cache.ts` on that pattern, TTL `CacheTTL.md` (10 min, the spec's 10–30), no bust |
| Remixes | `RemixGalleryCard` (`remixGallery` flag, `placement.getRemixGalleryVisibility` → `render`, its own grid, manage buttons, submit button, events) | Split: `useRemixGalleryVisibility(imageId)` (the flag + visibility query, unchanged) and `RemixGalleryBody` (everything inside today's card, the header's manage buttons included, without the card and title). The old card wraps the body; the tab renders it |
| Tabbed card | `TabbedCollapsibleCard` (task 3) | Reuse |
| Collection tiles | `CollectionCard` (feed card, up to 4 covers) | Not reused: a sidebar row is a cover thumbnail, name, owner and count, as the mockup draws. The cover is `AspectRatioImageCard aspectRatio="square"` (wraps `ImageGuard2`: blur per the viewer), as the post card's strip |

### Design

- **`collection.getPublicByImage({ imageId, browsingLevel })`**, `publicProcedure` behind
  `isFlagProtected` on the rework's flag, limit 5 (fixed). Steps:
  1. **Per-image cache first** (viewer-independent, 10 min): up to 50 rows for collections holding
     the image as an accepted item, matching the shared rule plus `availability = 'Public'`, not
     Contest or Folder mode, ordered by AllTime item count desc then newest. Each row: id, name,
     type, owner (id, username), item count, collection `nsfwLevel`, cover (`Collection.imageId` with
     its url, type, size, hash, nsfwLevel, tagIds, poi, minor, userId). Images in no public
     collection (about 94%) cache as notFound and return `[]` here, before any other read.
  2. Only when there are candidates: `assertImageVisibleToViewer` on the current image (NOT_FOUND →
     `[]`), as the contest controller does.
  3. Clamp the level (`relatedPostsBrowsingLevel(ctx, input.browsingLevel)`); live re-check of the
     candidate ids: still eligible (the same rule, including `availability = 'Public'` and not
     Contest or Folder mode), still holding this image as an accepted item,
     collection level within the clamped level. Drop Music collections for viewers who cannot see
     songs; drop owners in `viewerExcludedUserIds(getAllHiddenForUser(viewer))`.
  4. Keep cached order, take 5. Re-read those covers' live rows (one primary-key read: nsfwLevel,
     tosViolation, tags, poi, minor, userId) and run `filterCollectionCovers` on them, then drop a
     cover whose uploader is in the viewer's excluded users. A failed check shows the row with no
     cover (no fallback item images); the cached cover fields are never trusted for a decision.
  So a collection made private, archived, re-rated or emptied of this image disappears on the next
  request; a new membership appears within 10 minutes.
- **Client:** `ImageExploreCard` on `TabbedCollapsibleCard`, `storageKey="explore"`. Tabs in order:
  Similar (hidden until task 7), In collections, Remixes. Default tab: In collections when it has
  rows, else Remixes. The collections query runs only with the flag on, at the viewer's own level,
  once per image; rows go through `useApplyHiddenPreferences({ type: 'collections' })`. A failed
  query (including FORBIDDEN after the flag is pulled) hides the In collections tab only.
- **Remixes** is shown exactly when today's remix gallery card renders (its `remixGallery` flag, its
  `visibility.render`, and not on songs, as `ImageDetail2` guards it today). `render` is true for an
  open gallery with no entries (it shows its pitch), so the card is hidden only when there are no
  collections **and** the gallery would not render. That is narrower than the spec's "hidden on
  images with no public collection and no remixes": today's card shows an open gallery's pitch, and
  moving it into a tab should not drop it. Put to the spec author.
- Placed after "How it was made" (or Generation data with that flag off). With this flag on, the
  standalone `RemixGalleryCard` is not rendered (it is the Remixes tab). Flag off: unchanged.
- Events: `explore` `open`/`close`, `tab` (so task 1's baseline covers the new card); a collection
  click is `click` with `tab: 'collections'` and `targetId` = collection id; remix entries keep their
  `remixGallery` click.

### How it ships

Inside the one PR, behind its flag. No migration. The new procedure is flag-protected on the server,
so turning the flag off refuses every request, open tabs included (they hide the tab).

### Cost

Per detail view with the flag on: one Redis read (the per-image cache). About 94% of images stop
there (cached notFound). A miss is one query: the image's `CollectionItem` rows by `imageId` (hash
index; every membership row of the image, private bookmarks included, filtered by the join) joined
to `Collection`, `User`, `CollectionMetric` and the cover `Image`, capped at 50. For the ~6% with
candidates: one image-visibility read, one live re-check of at most 50 ids by primary key (with an
`EXISTS` on this image's item), the viewer's hidden lists (already cached per user), and one
cover-servability read for at most 5 covers. The remix gallery's queries are today's (moved, not
multiplied). Before widening past mods, the PR author runs `EXPLAIN ANALYZE` of the miss query on
the read replica for the most-collected image (top `ImageMetric.collectedCount`) and records it.

### Tests

- Service (PGlite): a cover above the viewer's clamped level, a cover a browsing-settings rule
  excludes (a POI image for a mature viewer), a cover by a user the viewer blocked, and a cover re-rated after caching each come back with no
  cover; the handler's own cover behaviour is unchanged after the helper extraction (its existing
  tests). Private, unlisted, unsearchable, early-access, contest-mode, folder and
  banned-owner collections never return (the spec's "private and unlisted never appear"); a
  collection the image was removed from after caching is dropped; a collection above the viewer's
  clamped level is dropped (including when the client asks for a higher level than allowed); a
  hidden or blocked owner is dropped; order is item count desc; at most 5 even when hidden owners
  are dropped from the top; an image the viewer may not see returns `[]`.
- Browser (scripted network): the card hides when there are no collections and the gallery would not
  render; the In collections tab lists rows linking to `/collections/{id}`, with a hidden-owner row dropped
  and a cover with a tag the viewer hid removed and an X cover blurred; a failed collections query hides only that
  tab; the Remixes tab shows today's gallery body (manage buttons included) and is absent on a song;
  the Similar tab never renders; flag off renders today's `RemixGalleryCard` where it is. Phone width.

### Answered by the spec author (spec v8)

- **Remixes visibility:** as built. The card is hidden only when there is no public collection and
  the remix gallery would not render; an open gallery with no entries still shows its pitch.
- **Collection names:** shown as written, with no profanity mask (the spec author, 2026-12-08).

## Task 6 · Liked by tab on Discussion

> Revised after tester feedback: see "Revisions after tester feedback" at the end.

Flag: the rework's one flag (above). Built first behind its own `imageDetailLikedBy`.

Owners can already see who reacted, in a hover card or popover on the reactions bar. This task adds
the same list as a **Liked by** tab on the Discussion card, for the image's owner only. Everyone
else sees today's Discussion card.

### Existing systems

Searches run:
- `grep -rn "ImageReactorsList\|ImageReactorsPreview" src`: only the reactions bar in `ImageDetail2`.
- `grep -rn getImageReactors src/server`
- `grep -rn "storageKey=\"discussion\"" src`
- `grep -rn keepMounted src/components/Image`
- `grep -rn "'discussion'" src/components`: no event call yet.
- `docs/features/README.md`: no reactors entry.

| Part | Exists today | Extend or new |
| --- | --- | --- |
| Who reacted | `ImageReactorsList` (`Reaction/ImageReactorsPreview.tsx`) has the heading "Who reacted", the note "Only you can see this", the list with its loading, error and empty states, and the Creator Studio link. It is mounted only while open | Reused as the tab's content, unchanged, with its own "Who reacted" heading. The tab is labelled "Liked by", as the spec names it |
| Read and access | `reaction.getImageReactors` (protected) calls `getImageReactors` (`image-reactors.service.ts:55`), which answers NOT_FOUND unless the caller owns the image, and for a hard-blocked image (`hidesReactors`) | Unchanged on the server: who can read it does not widen. The tab renders for the owner. On a hard-blocked image it shows the list's own error, as the reactions-bar popover does today |
| Discussion card | `CollapsibleCard` `storageKey="discussion"`, `expandFor={linkedTo}` (a comment deep link opens it). Children stay mounted after the first open, so a typed comment survives a fold | Flag on and viewer is the owner: `TabbedCollapsibleCard` with the same `storageKey`, so the open state carries over. Otherwise today's card |
| Tabbed card | `TabbedCollapsibleCard` (task 3) remembers the chosen tab site-wide and mounts only the active panel | Extended with optional per-tab options. `remember: false` on Liked by means picking it is never stored, so the card always opens on Comments; the spec asks only for the open state to carry over. Task 7 uses the same option for Similar. `remember: false` is what keeps the reactors read off page load: a remembered Liked by would send it on the owner's next image. Per-tab `keepMounted` (Mantine's `Tabs.Panel` prop): switching to Liked by keeps the comment box and its draft. It also gains `expandFor`, passed through to `CollapsibleCard` |
| Events | `discussion` is one of the sidebar event cards (added in de242046ff), and no call sends it today. The requester's event list left Discussion out | None in this task. Sending events from the new branch only would count owners only, and from both branches would ship an unflagged change nobody asked for. "Instrument the Discussion card for everyone" is recorded as a follow-up in `docs/image-sidebar-events-plan.md` |

### Design

- **Scope.** The text-slide Discussion card (`storageKey="discussion"` on a text post, around
  `ImageDetail2.tsx:1109`) stays unchanged on purpose: a text slide has no image reactors. Only the
  image sidebar's card changes.

- **New component.** `ImageDiscussionCard({ imageId, userId, song, linkedTo, likedBy })` holds both
  branches, so `ImageDetail2` shows one element. `likedBy` is
  `features.imageDetailSidebarV2 && isOwner`.
- **`likedBy` false:** today's `CollapsibleCard` and comments, unchanged.
- **`likedBy` true:** two tabs.
  - **Comments** (`comments`): `ImageDetailComments`, `keepMounted`. It is the initial tab on every
    image.
  - **Liked by** (`likedBy`): `ImageReactorsList`. It mounts only while active,
    so the reactors read happens only after the owner picks the tab, at most once per image viewed
    (React Query caches per image id).
- **Tab values** are slugs (`comments`, `likedBy`).
- **Deep links.** A comment link (`linkedTo`) opens the folded card, as today. The tab is not
  remembered, so a fresh page view lands on Comments. If an owner has switched to Liked by and then
  follows a comment link on the same page, the card stays on Liked by. This is accepted: owner-only,
  and one click away.
- **Blocked images.** The tab shows for every owner, as the done-when says. On a hard-blocked image
  the server answers not found, and the list shows its own error, the same as the reactions-bar
  popover does today.

### How it ships

It ships inside the one PR, behind its flag, mods first. There is no server change and no
migration.

**Temporary code:** the flag-off branch. It is removed by the flag-removal follow-up (above).

**Brake:** the rework's one flag (above). Off restores today's card; the open state uses the same
localStorage key.

**Read-back after deploy (owner item, the same person).** While the flag is mods only, a mod can
check the owner view only on their own images.
- As a mod, open one of your images that has reactions. Discussion opens on Comments, and Liked by
  shows a non-empty list.
- Open someone else's image. Discussion has no tabs, and no `reaction.getImageReactors` request
  appears in the network tab.
- For the first hour, watch `reaction.getImageReactors` request and error volume in the logs.

### Tests

Browser tests (scripted network, real providers) run at sidebar width. The phone check runs in the
real bottom sheet: `ImageDetail2.phoneSheet.browser.test.tsx` mounts `image-detail-sheet` at 390px,
and a new case there, with the flag on and the viewer as owner, finds the Discussion tabs inside the
sheet.

- **Owner, flag on:** both tabs show and Comments is selected. Nothing is sent to
  `reaction.getImageReactors` until Liked by is opened. Then it is sent once with the image id and
  the reactors are listed.
- **Owner, after a reload:** having switched to Liked by, a remount opens on Comments again, with no
  reactors request.
- **Draft:** text typed in the comment box survives switching to Liked by and back.
- **Non-owner, flag on:** the comment box is present, with no tab list, no Liked by and no reactors
  request.
- **Owner, flag off:** the comment box is present, with no tab list.
- **Deep link:** with the card folded, a new `linkedTo` opens it on Comments, for both branches.
  This fails if `expandFor` is not passed through. It is tested on `ImageDiscussionCard` directly,
  because `ImageDetail2.commentDeepLink.browser.test.tsx` mounts only the detail provider, not the
  sidebar.

## Task 7 · Similar tab

Flag: the rework's one flag (above), plus moderators only until the search owner's sign-off. Built
first behind its own `imageDetailSimilar` (the spec's name).

"More like this" gets a **Similar** tab, first in tab order. When a viewer picks the tab it shows 8
images that look like this one, with a footer link to the full similar-images search.

### Existing systems

Searches run:
- `grep -rn "similarTo\|imageId" src/server/schema/semantic-image-search.schema.ts`
- `grep -rln "SimilarImagesHoverCard\|MoreLikeThisButton" src`
- `grep -rn withCandidateCache src/server`
- `grep -rn "semanticSearchCandidateCache\|timeSemanticSearch" src/server`
- `grep -rn "'search.semantic'" src/server/routers src/shared/constants`
- `gh pr list --search "more like this"`: #11939 (merged Dec 8) built `SimilarImagesPreview` and the feed's hover card.

| Part | Exists today | Extend or new |
| --- | --- | --- |
| The similar search itself | `searchSemanticImages({ input: { imageId, limit, browsingLevel }, user, … })` (`semantic-image-search.service.ts`). The anchor must be visible to the viewer and not refused (`isMoreLikeThisRefused`), else NOT_FOUND. The level is capped to the anchor's rating. CSAM-flagged results are dropped. Hydration runs through the image feed's own fetch (`getAllImages`), so publish state, privacy, blocks, moderation, level, hidden users, tags and images, and POI/minor addons all hold per viewer | Reused unchanged: the new procedure calls this function, so there is no second search path |
| Per-image cache | `withCandidateCache` (`semantic-candidate-cache.ts`), applied inside that function. It caches the candidate id block in Redis, keyed by the anchor id, the level gate and the viewer class (mod/user), never a user. So it is per image and shared by viewers, filtered per viewer after (hydration), behind single-flight and a concurrency bulkhead. Blocks are aligned, so the hover card's 6 and the tab's 8 share one block | Reused, TTL as is (`CacheTTL.md`, 10 minutes). **Departure from the spec's "24 hours":** the spec's goal (an id list cached per image, filtered per viewer after) is already met by this cache. A 24-hour TTL would mean a second cache of the same ids, or changing the shared one. The 24-hour cache would raise only the search-service hit rate, not the Postgres hydration each request still does. Told to the spec author |
| The procedure | `semanticImageSearch.search` adds, in its router: the `timeSemanticSearch('images')` timer, the `search.semantic` rate limit, a `track.search` analytics row, and the gates. The gates are `imageSearch` or `feedSearch` (`imageSearchOrOwnImages`) and `moreLikeThis` for `imageId` (`refuseUnflaggedFilters`) | **New `image.getSimilar({ imageId, browsingLevel })`**, the spec's wrapper, with a fixed limit of 8. It owns, scoped to this caller: (1) its own access check, `isFlagProtected` on the rework's flag on the server, plus moderators only until the search owner's sign-off, so pulling the flag refuses calls at once; (2) its own rate limit, the same `search.semantic` / `search.semantic-signed-out` limit definitions, counted per procedure, so it does not spend the search page's budget; (3) its own timer, `timeSemanticSearch('image-similar')`; (4) no `track.search` row, so tab opens never read as user "more like this" searches in search analytics. The service's own `semanticSearchAudit` row (index `images`) is still written for each first-page search, as for every similar search; that table is an audit of what the search returned, not usage analytics. It does not inherit the `moreLikeThis` and `imageSearch`/`feedSearch` gates: that is the spec's choice of one flag for this tab, and is stated as a rule change below |
| Cache hit rate | `semanticSearchCandidateCache` counts hits and misses per `index`, inside `withCandidateCache` | `searchSemanticImages` gains an optional `metricIndex` (default the collection) that `withCandidateCache` uses as the counter's `index` label. The new procedure passes `'image-similar'`, so this tab's hit rate is its own series. Nothing else changes for existing callers |
| A small "similar images" grid | `SimilarImagesPreview` (`Image/SimilarImagesHoverCard.tsx`): the query, then the heading, a 3-column grid of `ImageGuard2` tiles linking to `/images/{id}`, and loading, error with "Try again", and empty states | The grid and its states move into `SimilarImagesGrid({ items, isPending, isError, refetch, heading, columns })` in the same file. `SimilarImagesPreview` keeps its query and renders the grid unchanged. The tab renders the grid over `image.getSimilar` with `columns={4}` (8 tiles as 4/4) and no heading. Its level is `useFeedBrowsingLevel(includePG13)`, as the hover card computes it. The card sits in `SearchBrowsingScope`, so this is the viewer's level with the green-domain feed cap (#11939), and the cache key matches the hover card's. No `browsingLevel` prop |
| "Search all similar" | `isMoreLikeThisVisible(features, image)` and `moreLikeThisHref` (`MoreLikeThisButton.tsx`), already used on the detail page | Per the spec: the semantic search page, `/search/images?similarTo={id}`, shown only to viewers with `imageSearch`. It also requires `isMoreLikeThisVisible`, so it never links a viewer to a page that would refuse them (that page needs `moreLikeThis`) |
| Tabbed card | `ImageExploreCard` on `TabbedCollapsibleCard`. Per-tab `remember: false` (task 6). The fallback picks the first shown tab when neither the remembered nor the default tab is shown | Similar is added first, with `remember: false`. **Fix:** a `remember: false` tab is never chosen by fallback. With nothing else to show (the collections and remix reads pending, or both empty), the card shows the tab list with no panel open (`Tabs value={null}`), and Similar mounts only when clicked. The card is keyed by image id in `ImageDetail2`, so a pick never carries to the next or previous image (`ImageDetailModal` reuses one `ImageDetail2`); done in task 6's review round for this card and Discussion |
| Events | `explore` `tab` and `click` (task 5) | `tab` `similar`, and `click` with `tab: 'similar'` and `targetId` = the image |

**Rule change: who may run a similarity search.** Today three places decide it, all requiring
`moreLikeThis` plus `imageSearch` or `feedSearch`:
- the search router (`imageSearchOrOwnImages`, `refuseUnflaggedFilters`);
- `offersMoreLikeThis`;
- `isMoreLikeThisVisible`.

`image.getSimilar` bypasses all three, for this tab only and for 8 results of one image, on
the rework's flag and, for now, the moderator check. That is the spec's one-flag design for this tab. The other three
deciders are unchanged, and the footer link still follows them.

### Design

- **Server.** `image.getSimilar` is a `publicProcedure` with the timer, `isFlagProtected`, the rate
  limit and input `{ imageId, browsingLevel }`. It calls
  `searchSemanticImages({ input: { imageId, limit: 8, browsingLevel }, user, ...credentialViews(ctx), domain, metricIndex: 'image-similar' })`
  and returns its `items`. Nothing per viewer is cached: per-viewer filtering is hydration, after
  the cache.
- **Client tab:** `hidden: !(features.imageDetailSidebarV2 && currentUser.isModerator && isMoreLikeThisAnchor(image))`. `isMoreLikeThisAnchor` (an image, not a video, and not refused) is pulled out of `isMoreLikeThisVisible`, which then calls it, so both share one anchor rule.
  The image is the detail image, which carries `type`, `minor`, `poi`, `ingestion` and
  `blockedFor`; `ingestion` presence is checked in the build. If it were missing, the server's
  anchor check still refuses: the tab would show its error state, and nothing leaks.
- **Loading:** the query lives inside the tab's content, which mounts only when Similar is the
  active tab. Similar is active only after a click, because of the fallback fix. So nothing is
  requested on page load, while the other reads are pending, or on images with nothing else.

### How it ships

It ships inside the one PR, behind its flag, mods first. There is no migration. The server changes
are the new procedure and the optional `metricIndex` passed through to `withCandidateCache`.

**Temporary code:** the flag-off branch and the moderator check, removed by the flag-removal
follow-up (above).

**Brake:** the rework's one flag (above); `image.getSimilar` checks it on every call, so calls are
refused at once.

**Read-back after deploy (same owner):**
- As a mod, open an image and check the network tab: no `image.getSimilar` request before Similar
  is clicked. This check can fail.
- Click Similar: one request, up to 8 tiles, and the footer link opens similar search.
- The `semantic_search_candidate_cache_total{index="image-similar"}` series appears.
- p95 is read as `histogram_quantile(0.95, sum by (le) (rate(semantic_search_request_seconds_bucket{index="image-similar"}[1h])))`.
  This is server time. Client render time is not measured, which is noted as a gap against "p95 tab
  load".
- Re-opening within the client's 60-second stale time sends no request at all.

**Owner items:**
- The p95 done-when is read server-side; the spec author is asked whether that is enough (client render time is not measured).
- Rate limiting per procedure gives a scripted caller a second budget of cache misses against the shared 4-slot bulkhead (signed-out: 20 a minute per IP). This goes into the widening sign-off.
- The search owner signs off on load before this widens past mods. The estimate is requests per day
  from the explore card's open rate, in the image sidebar events (the spec's "Task 7"),
  times the Similar tab's share.
- Sizing for that sign-off, read from code. Each request, hit or miss, runs:
  - two `getAllImages` calls (the anchor, then up to 24 ids over at most 3 rounds);
  - two CSAM id queries;
  - a hidden-preferences read.

  A miss also holds one of 4 per-pod search slots (shared with feed text search) for up to 20s,
  then fails with TOO_MANY_REQUESTS. The client does not retry. Requests per day and the 10- and
  60-minute peaks could not be measured from here (ClickHouse and the replica were unreachable),
  so they come with the sign-off request.
- Lifting the moderator check (server and client) once the search owner signs off.

### Tests

- **Browser** (scripted network, real providers, sidebar width; the explore card is not in the phone
  sheet test):
  - Similar is listed first and **present** (a positive check), and no `image.getSimilar` request
    is sent before it is clicked:
    - with the collections and remix reads still pending (no tab panel open);
    - with both empty (only Similar listed, no panel open);
    - with collections present (In collections open).
  - Clicking Similar sends one request with `{ imageId, browsingLevel }` and shows the tiles, which
    link to `/images/{id}`, in 4 columns. The footer links to `/search/images?similarTo={id}` for a
    viewer with `imageSearch` and `moreLikeThis`, and is absent without `imageSearch`.
  - **Not carried:** after picking Similar, a remount opens on In collections (or no panel), with no
    request.
  - **Hidden:** flag off, a video, and a POI, minor, blocked or unscanned image. Each case also checks
    that another tab still renders.
  - **Error:** a failed request shows the error state with "Try again".
- **Server (unit, no own-module mocks):** `withCandidateCache` with a `metricIndex` counts hits and
  misses under that label, and its cache key is the same as without it. It runs over the fake Redis
  and a fake candidate source, so the tab and the hover card share a block. The flag gate is
  `isFlagProtected`, which already has its own tests.
- **`TabbedCollapsibleCard`:** a `remember: false` tab is never active without a click (covered by
  the explore cases above).

## Revisions after tester feedback

Testers on the flag found the tags and rating hard to find at the bottom, the comma-joined tags hard
to tell apart, who reacted shown twice, and the resources a click further away than before.

- **Tags (task 2).** A collapsible card again (`ImageTagsCard`), second in the sidebar, under the
  post card. Folded (the default, remembered as `image-detail-section:tags`), its header is the
  rating badge and one row of tag pills cut with `+N`; open, it is `VotableTags` with its votes and
  add controls. The rating badge keeps its rating vote. The `line` variant and its ⋯ dialog are
  gone; the card reports `tags` `open` / `close`, and its fold is the session's `tags` state row.
- **Resources (task 3).** No Resources tab: the first tab, now "Generation data", shows the
  resources (3 and "show more") above the prompt, as the old Generation data card did.
- **Liked by (task 6).** Removed from Discussion. The owner's hover card (and touch button) on the
  reaction bar is the one place who reacted is shown.
