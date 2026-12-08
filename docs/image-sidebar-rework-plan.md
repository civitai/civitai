# Plan: image detail sidebar rework (tasks 2–7)

**Status:** In progress — tasks 2 and 3 planned (v2: two plan-review rounds, five lanes, all thumbs up; the scale lane was skipped because neither adds a query) and built; task 4 planned (v3: a redesign after round 1, then two rounds, six lanes, all thumbs up) and built; later tasks are added as sections when they are
planned. The interaction events (task 1) are in `docs/image-sidebar-events-plan.md`.

The rework ships as one PR. Each task is its own section, behind its own Flipt flag, mods first,
with today's card unchanged while its flag is off. Every section below the ad stays inside
`ClientOnlySection name="image-detail-sidebar"` in `ImageDetail2.tsx`.

Flags follow the existing mods-first form, `{ availability: ['mod'], fliptKey: '…' }`
(`src/server/services/feature-flags.service.ts`, e.g. `masonryLandscapeSpan`): mods see it while
Flipt is unreachable or the flag does not exist yet; Flipt decides once the flag exists. Creating
each flag in Flipt is production config, done by an owner.

## Task 2 · Compact tags

Flag: `imageDetailCompactTags` (`image-detail-compact-tags`).

The median image carries 32 tags and about 1% of images ever get a tag vote, most from the
creator. Show plain chips, move voting into a modal. No server or rule change: `tag.addTagVotes`
and `tag.removeTagVotes` and their side effects are untouched, and the modal renders today's
component.

### Existing systems

Searches: `grep -rn "<VotableTags" src` (5 callers; `ImageDetail2`, `ImageDetailByProps`, `AddedImage`
and the bounty entry page pass `collapsible`, so `variant` is chosen per caller and only
`ImageDetail2` passes `compact`),
`grep -rn showAllTags src`, `grep -rln HiddenTagsSection src`, `gh pr list --search "compact tags"`
(none), `docs/features/README.md` (no tags entry).

| Part                          | Exists today                                                                                                                                                                                      | Extend or new                                                                                                                                                                                                                  |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Tag list                      | `VotableTags` (`src/components/VotableTags/VotableTags.tsx`): rating badge, add control, mod tag adder, chips, chevron                                                                            | Extend: `variant: 'compact' \| 'full'`, default `full` = today unchanged                                                                                                                                                       |
| Chip                          | `VotableTag`: vote arrows, score bar (`--progress-width`), link to the tag feed, ⋮ menu with "Hide content with this tag", needs-review flag, hourglass and the "Up for consideration" hover card | Extend: `voting` prop, default `true` (today); `false` drops the arrows, the remove ✕ and the score bar. The link, ⋮ menu, needs-review flag, hourglass and hover card stay, so held or still-voting tags still look different |
| Expanded state                | `showAllTags` localStorage (site-wide)                                                                                                                                                            | Reuse as the compact list's expanded state                                                                                                                                                                                     |
| Suggest a tag                 | `VotableTagAdd`                                                                                                                                                                                   | Reuse; it gets a `defaultAdding` prop so the modal can open with the input focused                                                                                                                                             |
| Mod tag adder                 | `VotableTagMature`, mods only (`canAddModerated` requires `isModerator`)                                                                                                                          | Reuse inside the modal; who sees it does not change (the spec says owner and mods, but today it is mods only and this task does not widen it)                                                                                  |
| Hide a tag                    | ⋮ menu on each chip (`useToggleHiddenPreferences`); `Tags/HiddenTagsModal` (the viewer's hidden-tags editor, opened from `BrowsingMode.tsx`)                                                      | Reuse both: chips keep their ⋮ menu; the ⋯ item "Hide content with a tag" opens `HiddenTagsModal` the same way `BrowsingMode` does                                                                                             |
| Modal                         | `openContentDialog` (`Dialog/Common/ContentDialog.tsx`; `.claude/rules/components.md`: a titled modal around content, no new file; lifts over the phone sheet)                                    | Reuse: `openContentDialog({ title: 'Tags', children: <VotableTags variant="full" … /> })`. No new modal component, no direct `dialogStore.trigger` (the `no-unlisted-dialog-open` ratchet)                                     |
| Row measuring                 | `src/hooks/useResizeObserver` (batched; `LineClamp` measures overflow with it)                                                                                                                    | Reuse                                                                                                                                                                                                                          |
| Visibility of non-public tags | `VotableTags` filters by `features.canViewNsfw`                                                                                                                                                   | Unchanged: both variants use the same `displayedTags`                                                                                                                                                                          |
| Events                        | `useImageSidebarEvent` (task 1)                                                                                                                                                                   | Compact: `tags` `expandTags`/`close` on `+N` and `click` on a chip link, so task 1's baseline keeps measuring the same interactions under the flag                                                                             |

### Design

- **Order:** the rating badge (`BrowsingLevelBadge`, as today) leads, then the chips, then `+N` and
  `⋯`. The badge counts inside the two rows.
- **Two rows, measured, nothing unmounted.** Every visible chip stays mounted in one wrapping
  container. A layout pass (on mount and from `useResizeObserver` on the container) reads each
  item's `offsetTop`, finds the last chip that still fits in the first two rows with room for `+N`
  and `⋯`, and hides the rest with CSS. Because hidden chips stay mounted, a wider sidebar (desktop
  resize, phone rotation) re-measures them and shows more. Expanded (`showAllTags`), nothing is
  hidden and `+N` becomes "Show less".
- **`+N` counts only tags this viewer can see:** `displayedTags.length` (already filtered by
  `canViewNsfw`) minus the chips shown, never `tags.length`, which would reveal non-public tags and
  open onto nothing. No `+N` when everything fits.
- **⋯ menu** (Mantine `Menu`): Suggest a tag (signed-in; opens the modal with the add input open),
  Vote on tags (opens the modal), Hide content with a tag (signed-in; opens `HiddenTagsModal`),
  and for mods **Edit tags** (opens the modal, where the moderation tag adder is). The modal passes
  `canAdd`, `nsfwLevel` and `mediaType` and **not** `collapsible` or initial `tags`, so it shows every
  chip with arrows, the add control and, for mods, the moderation adder: today's component, every
  vote path unchanged.
- **Owner and the moderation adder:** the spec says "owner and mods"; today only mods have it, and
  `addTagVotes` does not gate moderation tags by role, so giving owners the adder would change who
  can apply moderation tags. Kept mods-only; the question goes to the moderation owner with the
  sign-off ask.
- Chip click still links to the tag feed (`getTagFeedHref`).
- **Before widening past mods:** every chip in the full list stays mounted (median 32) so the
  row cut can re-measure; the full variant mounts 6 when collapsed. Measure the compact list's mount
  time at a p99 tag count on a low-end phone before widening; if it is too slow, mount only the
  shown chips plus one row ahead (code review, perf lane).
- The add input carries `data-autofocus`: inside the modal, Mantine's focus trap otherwise focuses the
  modal's first control, which blurs the input shut (found by the Suggest a tag test).
- Flag off: `variant="full"`, exactly today.

### Tests

- Browser, real components over the scripted tRPC network:
  - compact: at most two rows at sidebar width (450px) and at phone width (≈375px); `+N` equals the
    hidden visible tags (a viewer without `canViewNsfw` on an image with R tags is not counted
    them); `+N` expands and collapses; a wider container shows more chips.
  - modal: from Vote on tags, an upvote and a downvote call `tag.addTagVotes`, un-voting calls
    `tag.removeTagVotes`, Suggest a tag adds through `addTagVotes`; a mod sees and uses the
    moderation adder from Edit tags; the chip ⋮ hide still toggles hidden preferences.
  - flag off (`variant="full"`): today's chips with vote arrows; an upvote calls `addTagVotes`.
- Moderation-owner sign-off before merge (owner item).

## Task 3 · "How it was made"

Flag: `imageDetailHowMade` (`image-detail-how-made`).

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

Flag: `imageDetailPostCard` (`image-detail-post-card`).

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
- Position: with the flag on, above tags (the spec's proposed order). Asked of the spec author on
  2026-12-08, unanswered; default above tags under the flag. Flag off: today's card, today's place.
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
