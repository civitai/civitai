# Holiday Tree Farm

A December event. Three bare, generated trees (the count is tunable, see below) stand "on the line" on the event page. Players hang
ornaments on them; a tree that reaches 20 ships 30 seconds later (tunable) into the feed and the
CivitaiOfficial "Fresh Trees" collection, and the next tree takes its slot.

## Pieces

| Piece                                      | Where                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Event registration (window, flag, preview) | `src/server/events/treefarm2026.event.ts`, constants in `src/shared/constants/treefarm2026.constants.ts`                                                                                                                                                                                                                                |
| Hanging an ornament                        | `placeOrnament` in `src/server/events/tree-farm/tree-farm.service.ts`, reached from the normal sticker placement mutation                                                                                                                                                                                                               |
| The line: generate, stage, ship            | `src/server/events/tree-farm/line.service.ts`, job `tree-farm-line` (every minute)                                                                                                                                                                                                                                                      |
| Tree prompt                                | `src/server/events/tree-farm/recipes.ts`                                                                                                                                                                                                                                                                                                |
| North Pole time (sky bands, crossfade)     | `src/shared/utils/north-pole-time.ts`                                                                                                                                                                                                                                                                                                   |
| Who may play                               | `treeFarmPlayerSql` in `src/server/events/tree-farm/player.ts`                                                                                                                                                                                                                                                                          |
| Reads                                      | `treeFarm.getLine`, `treeFarm.getMine` (`src/server/routers/tree-farm.router.ts`)                                                                                                                                                                                                                                                       |
| Table                                      | `EventTree` (migration `20271231181500_event_tree`)                                                                                                                                                                                                                                                                                     |
| Civchan (auto-hang)                        | `src/server/events/tree-farm/auto-hang.service.ts`, job `tree-farm-auto-hang` (every minute). Opt-in in `User.settings.treeFarmAutoHang`, per-ornament opt-out in `UserCosmetic.data.autoHang`. `scripts/oneoffs/clear-tree-farm-auto-hang.ts` forgets every choice (dry run by default): run it after a rollback, before any re-enable |

## Rules

- **Ornaments are sticker placements.** A Sticker cosmetic with `data.event = 'treefarm2026'` and
  `data.ornament = true`. Each one is an approved, free `Placement` on the tree image, marked
  `data.waiver = 'event'`, so the existing overlays and hover cards draw it and it never counts
  against the free sticker allowance or the team remix waiver.
- **Trees only.** Ornaments are refused on ordinary images, in comment stickers and in chat. A tree
  takes ornaments only. The client sticker pickers (chat, comments, image placement) read the
  user's cosmetics and still list owned ornaments, which placement then refuses; hiding them there is
  front-end work. The server's owned-sticker cache leaves them out.
- **Not behind the sticker flags.** `stickers` and `stickerPlacement` stay mod-only. The event shelf
  lists ornaments, the shop sells them, and a tree on the line takes them for anyone who can play
  the event; every other sticker stays behind the flags.
- **20-hour recharge per ornament.** Owning an ornament lets a player hang it again 20 hours after
  they last hung it (`Placement.data.readyAt`, capped at the hang plus 20 hours so hangs from the
  24-hour days count 20; a hang written before that field recharges at 00:00 UTC). Nothing is consumed. Several different ornaments from one player may go on one tree.
- **20 per tree**, decided under the tree's row lock; a full tree is frozen while it loads.
- **Notes** on ornaments go through the same text checks as sticker notes, are limited per player
  per hour, and can be switched off at runtime (`treeFarm2026Notes`).

## The line

- A tree on the line is an unpublished CivitaiOfficial draft post, so it appears in no feed until it
  ships. Its post's sticker space is `off`, so nothing but the tree branch places on it.
- Trees are generated ahead into a buffer by the job, each drawn fresh for the North Pole time band
  (Boise wall clock) it will be staged in. Generation pauses after repeated failures and is capped
  per day. A tree goes on the line only after its image passes the scan; it is re-checked on the line
  and at ship.
- A full tree ships 30 seconds after it fills unless the `KeyValue` row `tree-farm:load-in-seconds`
  says otherwise (a whole number, 1 to 3600; `treeFarm.setTuning` `{ "loadInSeconds": <n> }`, pods
  pick it up within a minute). The event page's read ships what is due, and the job is the backstop. Shipping adds the tree to Fresh Trees, publishes the post, and stamps
  `shipDoneAt`; the job finishes any ship that stopped part way.
- A shipped tree shows on the images feed, Fresh Trees and the event page, but not on the Followed
  image or post feed of anyone following CivitaiOfficial (`followed-feed.ts`; the image clause is
  mirrored in feed-go's `query.go`).
- Sky bands follow Boise's December sun (MST all month; sunrise 7:58 to 8:18, sunset 5:06 to 5:18 PM):
  dawn 07:15, day 08:45, dusk 16:45, night 18:00.
- Staging prefers a tree for the current band and falls back to the nearest band, so a dry band never
  leaves a slot empty.
- The line holds three trees unless the `KeyValue` row `tree-farm:line-slots` says otherwise (a whole
  number, 1 to 12). A moderator sets it with `treeFarm.setTuning` `{ "lineSlots": <n> }`, logged as
  `tree-farm-tuning-set`; pods pick it up within a minute. Above 3 needs the migration
  `20280109130000_event_tree_slot_ceiling` applied, which widens the slot CHECK to 0..11: until then
  staging stops at slot 2 and logs `treefarm.slot-over-ceiling`. Lowering it never pulls a tree; the
  dropped slots are just not refilled.

## Switches

| Flag                      | Default    | What it does                                                                                                                                          |
| ------------------------- | ---------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `treeFarm2026`            | moderators | Who can play (with the event window and preview, via event access).                                                                                   |
| `treeFarm2026Line`        | off (dark) | The line job, tree generation, the line read and the tree lookup in sticker placement. Off stops all spend, and nothing reads `EventTree`.            |
| `treeFarm2026Notes`       | on         | Ornament notes.                                                                                                                                       |
| `treeFarm2026AutoHang`    | moderators | Civchan's slice under "Your ornaments", the per-ornament toggle, and turning her on. A player who has her on keeps the off switch whatever this says. |
| `treeFarm2026AutoHangRun` | off (dark) | The `tree-farm-auto-hang` job (it also needs `treeFarm2026Line`) and turning her on. Off stops all auto-hanging; turning her off is never gated.      |

## Cheer Board

`treeFarm.getRoster` pages the players who opted in, sorted by ornaments owned, ornaments placed or trees helped
ship. Each row has the player's showcase ornament, all three counts, and the ornaments they hold. The boards and
this list ignore the showcase "off" switch and show the pick while the player still holds it, else the first
owned ornament, else the one they hung most (the most recently hung on a tie). With none, a list card shows tree
art and a top-10 card shows no art.
The `tree-farm-boards` job writes all three counts to Redis every 2 minutes. "Owned" counts distinct
Tree Farm ornaments from any source. Ornaments withheld from the shop or rated off the trees are
left out of the count and the shelf. Players excluded from leaderboards are not listed. All three
sorts list the same players, everyone opted in who owns or has placed an ornament, with 0 for a
count they lack. If the owned count fails, the job keeps the last owned counts of players who
placed an ornament, and owners who placed none drop off until it recovers.

Listing is opt-in, as on the team rosters: `treeFarm.setRosterOptIn` writes
`settings.eventRosterOptIn[treefarm2026]`, and `treeFarm.getMyRosterOptIn` reads it back. An
opt-in shows on the next job run. An opt-out takes the player off the roster boards at once, and
each roster read drops anyone no longer opted in.

The top-10 leaderboards (`treeFarm.getLeaderboard`) use the same opt-in. Both boards are hidden:
they list only opted-in players, and a viewer who is signed out or has not opted in gets no rows
(the roster's total too). `treeFarm.getMyRanks` returns no rank for a player who has not opted in.
An opt-out takes the player off both boards at once. Because the answer depends on the viewer,
`getLeaderboard` and `getRoster` are not edge-cached. Trees shipped, the community goal and the milestone rungs still count everyone.
Opt-in defaults to off, so the boards start empty.

## Community goal milestones

A ladder of claimable cosmetics (`TREE_FARM_MILESTONES` in `boards.service.ts`), unlocked in order as
trees ship. Players see the opened rungs and the next one in full. Later rungs reach the page as
`lockedMilestones` on `treeFarm.getGoal`: name and cosmetic type only, for a placeholder shaped like
the reward. Their targets and reward art never leave the server. Each target after the first is set when the rung before it
unlocks, by the job's pacing (below) or by a moderator, and lives in the `KeyValue` row
`treefarm2026:milestone-targets`. The first rung defaults to 50 and is never paced. The `tree-farm-boards` job opens a reached rung every 2 minutes once `treeFarm2026` is public.

Each rung's cosmetic is found by its exact name, `source = 'Claim'` and
`data.treeFarmMilestone = 'treefarm2026'`. The row must not have `data.event`: a string `data.event`
makes a cosmetic an event decoration, which profiles hide and frames skip.

When the job opens a rung, or finds one opened by hand, it sets the next rung's target from the
shipping pace, unless a target is already stored for it or its cosmetic has a start scheduled by
hand (`computeNextMilestoneTarget` in `milestone-pace.ts`): trees shipped over the pace window (48
hours by default) as a daily pace, times the days left divided by the rungs not yet opened, added to
the trees shipped. The result is at least the floor margin (10 by default) above the larger of the
count and the previous target, and, before rounding, at most the previous target plus the cap
multiplier (4 by default) times the previous gap (the floor wins if they conflict). It is then
rounded by size, to the nearest 10, 25, 50 or 100 by default, so it can land up to half a step above
that cap. It goes through the same checks as a moderator's target (below), and is logged
with every input and the result. Nothing is paced once the event has ended. The pacing knobs
(`windowHours`, `capGapMultiplier`, `floorMargin`, `roundingSteps`) default to the constants at the top
of `milestone-pace.ts`; the `KeyValue` row `treefarm2026:pace-knobs` overrides any of them. A
moderator sets them with `treeFarm.setTuning` `{ "pace": { ... } }`: fields left out keep their stored
value, each is validated, and pods pick a change up within a minute. A paced target's log carries
the knobs it used.

To set or replace the next target, a moderator calls `treeFarm.setMilestoneTarget` with
`{ "rung": "<rung id>", "at": <trees> }`, for example through `/api/trpc` with a full-scope token. It
refuses:

- any rung but the next unopened one;
- a target not above the last target set;
- a target at or below the live trees-shipped count, which would open the rung on the next run,
  unless `allowImmediateOpen: true` is passed.

The rung ids, in order, are the `id`s in `TREE_FARM_MILESTONES`. Each moderator set is logged to Axiom
as `tree-farm-target-set`, each paced one as `tree-farm-target-auto-set`, a paced one the checks
refused as `tree-farm-target-auto-refused` (the next run retries), and each opening as
`tree-farm-rung-opened`.

## Launch

1. Apply the `EventTree` migration by hand to each writable environment before the code merges (dry
   run, then the scoped drift check in `.claude/rules/database.md`). Apply
   `20280109130000_event_tree_slot_ceiling` the same way before raising `tree-farm:line-slots` above 3;
   it is safe in either order with the code.
2. Deploy with `treeFarm2026Line` off.
3. `tree-farm.concurrency.pg.test.ts` passes in CI: placers racing for the last slot and one placer
   on two trees at once (races), plus a deterministic check that publishTree's `shipDoneAt` guard
   publishes a twice-claimed tree once (not a race test).
4. Switch `treeFarm2026Line` on and watch the line's health on `treeFarm.getLine` (moderators).
5. Testers fill a tree: the 21st ornament is refused, the tree ships, Fresh Trees holds it, the slot
   refills.
6. Add the Fresh Trees collection to the home page blocks with `metadata.collection.treeFarm` set;
   that block renders only the Tree Farm banner (`TreeFarmHomeHeader`), not the grid. Then open the
   player flag. The start date is `TREE_FARM_2026_STARTS_AT`.
