# Plan: image detail sidebar rework (tasks 2–7)

**Status:** In progress — tasks 2 and 3 planned (v2: two plan-review rounds, five lanes, all thumbs up; the scale lane was skipped because neither adds a query); tasks 2 and 3 built; later tasks are added as sections when they are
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
- **Before widening past mods:** every visible chip stays mounted (median 32, the full list) so the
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
