# Knights vote limits

Votes (rating, yes/no answers, hidden checks) are paced per player. Two layers apply, and the second is authoritative.

Both layers pause the same way: once a window is full, voting stops for a fixed time counted from the vote that filled it,
10 minutes for the minute limit and 1 hour for the hour limit (`pauseMsOf`, `queue/vote-rate.ts`), and the day limit pauses
until the next UTC midnight. Only recorded votes count, in both layers. So a pause lasts the same whichever layer catches the vote.

## Redis check, before the vote transaction

`createVoteGate` (`apps/knights/src/lib/server/vote-limits/gate.ts`) wraps the one `?/vote` action in `routes/play/+page.server.ts`, after the muted
check and form validation, so only real vote attempts count. Moderators are never paced.

- It runs as one atomic Lua `EVAL` per vote. Keys share a `{userId}` hash tag, so it works on a cluster. Counters and the cooldown are Knights-owned
  keys under `knights:vote-limit:{userId}:*` on the cache Redis (`getCacheRedis()`, `runtime.ts`).
- In flight: at most `IN_FLIGHT_CAP` (3) votes at once per player. The slot is freed in `finally`; one that is never freed (a check that timed
  out and was abandoned, a crashed request) expires 30 s after it was taken. Over the cap is a 429 marked `busy` (no lockout): the page sends votes one at a time from a queue (`createSerialQueue`, `routes/play/optimistic.ts`) and resends a busy vote after 0.4 s, 1.2 s and 3 s, so only a script reaches the cap. A reached limit is a 429 with `lockoutSeconds` and a message naming the limit (below).
- Windows: a counter per minute, hour and day, each with its expiry set inside the script. Tripping one sets the fixed pause above.
  The day window is the UTC day the gold cap uses: its counter key carries the date, and tripping it
  pauses until the next UTC midnight. While it runs every vote is refused before the vote transaction starts, answered from the cooldown alone (no ledger read).
- Counting: a vote is counted when it enters and taken back out when it releases its slot unrecorded (refused by the vote
  transaction, for example already judged or settled meanwhile, or failed), unless it left a ledger row (a late judgment that
  counted toward the Watch). The refused vote that trips a cooldown is taken back out too. `guard`'s `recorded` option decides.
- The gate dates a trip from the refused vote; the refusal that tripped it then reads the ledger (`trippedPause`, `lockout.ts`)
  and brings the cooldown in to the ledger's end (`trim`), dated from the vote that filled the window, or freezes the ledger's
  end when that is later. A player who comes back late to a full window waits no longer than one who never stopped.
- `/play`, `/play/next` and every pace refusal (429) answer one end. `lockoutFor` (`runtime.ts`, `voteLockout` in `lockout.ts`) takes the
  latest of the cooldown's remaining TTL, the ledger's `voteLock` and, for a refusal, the end it was refused with; a refusal by the
  ledger or by a window tripping now goes through it. A refusal during a running cooldown answers that cooldown, which already holds the
  frozen end. If the ledger cannot be read, a refusal answers its own end (still a 429).
- `voteLockout` writes. An end past the running cooldown is frozen into the cooldown key (`freeze`: never shortens it, TTL the time left),
  so the countdown never moves later during a pause: later votes are refused at the cooldown before they count toward a fixed window
  and trip a longer one. This happens the first time a pause is shown, whether by `/play` load, `/play/next` or a refusal.
- A frozen end is fixed both ways, like a Redis cooldown already was: a moderator raising the limits does not release a player already
  paused; new limits apply to pauses that have not started. With Redis down nothing is frozen and the answer is the ledger end, as before.
- The pause names its limit. The cooldown key's value is the length (ms) of the window that set it: the tripping window, or the ledger
  window whose end was frozen in (`voteLock` reports it). `votePause` / `pauseFor` return it with the end. The `/play` panel and the 429
  message then say "the per-minute / hourly / daily vote limit", and the panel shows the local time voting reopens. The caps themselves
  are never shown. A cooldown set before this (value `1`) or a pause nothing can label keeps the generic pace copy.
- When a minute or hour pause ends no vote is left in that window, so the player starts a fresh one. The ledger counts the day
  window from UTC midnight (`windowSpan`, `queue/vote-rate.ts`), so a day pause ends at the next one.
- Limits: the original game's sysRedis key `new-order:config` (`{ perMinute, perHour, perDay }`, edited on the moderator Config page,
  below), cached 60 s in `config.ts`. A missing, unreadable or invalid value keeps `VOTE_LIMITS` (`queue/vote-rate.ts`).
- Redis down or silent: the gate is skipped (with a 5 s breaker, so votes do not each wait on it) and the ledger check decides. Failing votes
  because a cache is unavailable would be worse than leaning on the database.

## Ledger check, inside the transaction

`pacingGate` (`queue.service.ts`) takes the per-player advisory lock and calls `voteLockUntil`, which reads `KnightsVote`: for the
minute and hour windows, the latest vote in the last pause length that had `max` votes within the window behind it (`lastFilling`);
the pause ends that pause length after it. `queueDeps.voteLimits`
is a getter over the same live-limits cache. Note that spreading `queueDeps` (`{ ...queueDeps }`) copies the limits as they are at that moment.

## Editing on the moderator Config page

The "Knights vote limits" card on `/knights-of-new-order/config` edits `perMinute`, `perHour` and `perDay` of `new-order:config`,
the most votes one player can cast in each window (`vote-limits-config.service.ts` in the moderator app). It saves on its own,
through the `?/voteLimits` action. Every save writes all three; each is a required whole number of at least 1, with no reset, and
the badge names the shared default from `@civitai/shared/new-order-config`. Every other field of the key (`abuseDetection`,
`autoSmiteAbusers`, `poolQuotas`, `abuseThreshold`, anything unknown) is carried over unchanged. Each save writes a `ModActivity`
row (`NewOrderConfig`, `new-order.config.update`, the limits before and after), and the card shows the last one.

The page does not edit the abuse scan's thresholds or the auto-smite switch; they are set through the main-app endpoint below.
The main-app moderator endpoint (`src/server/api-routes/mod/new-order/rate-limit-config.ts`) writes the same key and shares the same
validation and merge (`newOrderConfigPatchSchema`, `mergeNewOrderConfig`). If the system store cannot be read, the card says so and
cannot save; the rest of the page still works.

## Tests

`gate.test.ts` runs the real scripts in Lua (wasmoon) through `fake-redis.ts`, over an in-memory store with a clock the test moves.
`pause-freeze.test.ts` runs the vote action, that gate and `voteLockout` together over an in-memory ledger; `lockout.pglite.test.ts`
runs the gate, `castVote` and `voteLockout` over the real `KnightsVote` ledger in PGlite.
