# Crucible

Head-to-head content competitions. Creators open a crucible, entrants submit images or videos, and the community judges them two at a time. Each vote moves the entries' ELO ratings, and when the crucible ends the final ranking splits the prize pool.

Crucible is separate from the Challenges platform and its judging engine.

## Lifecycle

1. **Create.** The creator sets up the crucible and pays the setup cost and any seeded pool. It starts right away, or at a scheduled time up to 30 days out. A crucible runs on the Buzz of the site it is created on (green on civitai.com, yellow on civitai.red); a green crucible is limited to PG and PG-13. On civitai.com, only crucibles limited to PG and PG-13 whose text is not mature can be entered, whichever Buzz funds them; the rest are entered on civitai.red.
2. **Review.** The name, description and cover are checked automatically before anyone else can see the crucible. Until then only its creator and moderators can open it.
3. **Enter.** While the crucible is active, entrants submit published media from their library, or generate or upload it from the submit dialog. Media added from the dialog stays an unpublished draft until it is entered, and entering schedules its post for the crucible's end; an entry that is refused, or not saved and refunded, leaves it a draft, and the dialog keeps offering it in later visits. A dialog draft whose post was given other media can't be entered, since entering would publish them too; the dialog marks it and says why. Each entry pays the entry fee in the Buzz of the site the entrant is on, except the free entries the creator offers. The creator can't enter their own crucible.
4. **Judge.** Signed-in users with a creator score of at least 500 (and moderators) are shown two entries side by side and pick one. Every vote updates both entries' ratings.
5. **Finish.** At the end time the crucible closes, final positions are fixed by rating, and each winner is awarded a prize to claim.

### Cancelling

- The creator can cancel while the crucible is still upcoming; the setup cost and seeded pool are refunded.
- A moderator can cancel it while it runs; every entry fee, the setup cost and the seeded pool are refunded and entrants are told.
- Once it has ended with entries, it can no longer be cancelled: finalizing owns the pool from then on.
- A crucible with no entries that is past its start and has not passed review is cancelled automatically, with the setup cost and seeded pool refunded: at once if its text or cover was refused, or once review is still unfinished a day after its start or its last edit, whichever is later. The creator is told.

### Removing an entry

A moderator can remove an entry while the crucible runs. The entry fee is refunded and the entrant is told. An entrant can remove their own entry from the crucible page while it runs; there is no refund. A post the dialog scheduled for that entry goes back to the entrant's drafts, so it stays private and the media can be entered again; a moderator's removal publishes it at once. That entry, like one whose image is deleted, can no longer be seen or place, but its fee stays in the pool. Its slot opens again under the per-user limit and the total cap, and an entry made in it pays the fee even if the gone entry was free.

## Setup options

| Option                             | What it does                                                                                                                               | Cost                   |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------- |
| Duration                           | 24 hours, 3 days or 7 days                                                                                                                 | Free, Free, 1,000 Buzz |
| Start date                         | Schedule the start instead of opening immediately                                                                                          | Free                   |
| Content type                       | Image or video entries                                                                                                                     | Free                   |
| Content rating                     | Which content levels entries may have                                                                                                      | Free                   |
| Entry fee                          | Paid by each entry; feeds the prize pool                                                                                                   | Free                   |
| Entry limits                       | Entries per user, and an optional cap on total entries                                                                                     | Free                   |
| Free entries                       | The first N entries per user cost nothing                                                                                                  | Free                   |
| Seeded prize pool                  | Buzz the creator adds to the pool up front                                                                                                 | The seeded amount      |
| Prize distribution                 | Custom split across positions (default 50 / 30 / 20)                                                                                       | 500 Buzz               |
| Resource requirements              | Entries must be made with one of up to 10 chosen models. If a chosen model is limited to PG and PG-13, so are the crucible and every entry | 500 Buzz               |
| Base models                        | Entries must be made with a checkpoint of one of up to 10 base models; applies on top of any resource requirement                          | Free                   |
| Minimum view time _(video only)_   | Judges must watch this long of both clips before voting                                                                                    | Free                   |
| Maximum clip length _(video only)_ | Longer clips are refused at submission                                                                                                     | Free                   |

Settings can change only before the crucible starts; after that only the name, description and images can, until it ends.

## Prize pool

The pool is the seeded amount plus the fee of every paid entry. Free entries add nothing, so a crucible with no seed and only free entries has a pool of 0.

At the end, entries need a minimum number of votes to place; ties go to the earlier entry. On a new crucible that bar follows the time the entry was live: 75% of the votes it was expected to get, given how much of the run it was entered for, with a floor of 25 votes. It is never higher than the old bar (75% of the average), so the change only loosens it for entries that were live for less of the run. The submit modal's "votes needed" is a live estimate of the same bar. Crucibles that were already running or finished when this shipped keep the old bar, 75% of the average votes per entry. Prizes follow the prize distribution, but an entrant takes at most one: their best-placed entry. Their other entries keep their positions on the leaderboard and win nothing, and the next entrant takes the next prize. When fewer entrants place than there are prizes, the unfilled shares go to the winners in proportion to their own. Entries whose media was blocked, taken down or re-rated outside the crucible's levels, and entries by an account banned when the crucible ends, can't place: their fees stay in the pool and the next entrant moves up. If nobody entered, or nothing could be awarded, the seed goes back to the creator.

The discovery page's Prize Pool sort uses the same pool. Whenever upcoming crucibles are listed alongside running ones, every running crucible comes first, whatever the sort.

Prizes are plain Buzz. A winner claims theirs from the link in their results notification (or the banner on the crucible page): on civitai.com it is paid in green, and on civitai.red the winner picks green or yellow. A prize nobody claims is paid in green after 30 days. A winner banned after the crucible ends has their prize held, neither claimable nor auto-paid, until the ban is lifted. Claiming is shared with challenge winner prizes; see `src/server/services/prize.service.ts`. A place whose share rounds to 0 Buzz is not a prize: it is not listed on the crucible page, not awarded at finalize, and not counted in Crucibles Won.

## Your crucible stats

The crucible welcome panel counts participation broadly and results narrowly. Crucibles Entered and Votes Cast cover every crucible you entered while it was running or after it ended (cancelled ones are left out) and all your judging votes. Buzz Won, Best Finish and Avg Finish come from ended crucibles only, so they read 0 or a dash until one ends. Buzz Won is gross prize Buzz, including prizes awarded at finalize and not yet claimed, with a "3 of 12 won" subline: crucibles where you took a prize that paid Buzz over ended crucibles you entered. Best Finish is your best rank among creators with how many creators placed ("#2 of 48"). Avg Finish is the mean placement percentile ("Top X%") over ended crucibles where you placed and at least 5 entrants placed, ranked by your best entry; crucibles where you did not place are left out, and it shows a dash until 3 crucibles count.

## Leaderboards

Three boards rank crucible activity over the last 30 days, refreshed nightly:

- **Crucible Judges:** each crucible you judge adds 10 × √(your votes in it), counting up to 50 votes per crucible, so judging many crucibles beats piling votes into one.
- **Crucible Competitors:** in each completed crucible with at least 5 placed entrants, 1 point for every entrant your best entry finished above.
- **Crucible Hosts:** each of your completed crucibles adds 10 × √(its entrants), counting entrants whose account was at least 30 days old when they entered.

## Judging

- Judges never see their own entries, and never see the same pair twice.
- Pairs favour the entries this judge has voted on least, then those with the fewest votes overall, so new entries get ranked quickly without one late entry turning up in every pair a judge sees.
- New entries' ratings move faster until they have enough votes.
- Judges can react to each entry (Like, Heart, Laugh or Cry) from a compact pill on the entry. Neither counts nor reactors are shown on the judge page or the crucible pages, the same as contest collections. The reactions are ordinary image reactions: Buzz rewards and notifications fire as usual, and counts show normally on other surfaces.
- Judges can skip a pair. Skipped entries stay out for the rest of the visit (up to the last 20) and come back only once nothing else is left to judge.
- On video crucibles with a minimum view time, only real playback counts. Skipping ahead or pausing does not add to it. A vote on an under-watched pair is rejected, and the judge keeps that pair.
- A block hides the crucible both ways: a creator who blocked someone, and anyone the creator blocked, can't see each other's crucibles in lists or on their pages, enter, judge or follow them. Moderators are exempt.

## Judging is blind while a crucible runs

On the crucible page, other people's entries show no creator and open in a media-only viewer instead of the image detail (creator, prompt, resources) until the crucible is completed or cancelled. Entrants still see their own entries in full, and moderators see everything.

Media entered from the submit dialog also stays off the entrant's profile, the public feeds and search while the crucible runs: its post is scheduled for the crucible's end, so only the entrant (under their scheduled posts) and moderators see it, and the crucible's own grid, judging and leaderboard still show the entry. It goes public at the end, or immediately when the crucible is cancelled or a moderator removes the entry. An entry the entrant withdraws returns its post to their drafts instead. Media entered from the library was already public and stays public, so anyone who finds its image page, the crucible's owner included, can see who made it: blind judging does not cover it. While its post is hidden, the same media can't be entered into a second crucible.

The owner's notification of a new entry does not name the entrant, and the theme review judge is not told who entered.

## Rankings are hidden while a crucible runs

Showing a live leaderboard would bias judges, so scores and positions stay hidden until the crucible ends. Entrants can see only their own standing. Once the crucible is completed or cancelled, the full ranking is public.

The crucible card and page show how many different people have entered next to the entry count. It is a bare number, never who, so judging stays blind. It is the same count the 10-entrant creator milestone uses: distinct users with an entry, the host excluded, entries since removed or withdrawn included.

The entry count on the crucible page is the number of entries its grid lists to the viewer. An entry whose image was deleted, is not yet scanned, is held for review, is unpublished or falls outside the viewer's browsing level is left out, as it is from the grid; the viewer's own entries still count unless their image was deleted. The crucible cards in the feed and the entry cap still count every entry.

## Accepted entries

Other features can act on an entry once it is accepted, for example an event that gives a team points for each entrant. An entry is accepted when judges can see it, checked every two minutes. Crucibles listed for an AI theme review (internal staff config) are not accepted by this check. Only crucibles carrying an event tag a subscriber listens for are swept. When an entry leaves the crucible, every subscriber is told to take it back: at once when a moderator or the owner removes it or the entrant withdraws it, and at the next check when its image or the entrant's account is deleted. An entry that stays in the crucible but is hidden another way (a ToS flag, a review hold, an unpublished post, a re-rating out of the crucible's levels) stays accepted; a subscriber that must not count it checks for that itself. Code: `src/server/services/crucible-entry-accepted.ts`.

## AI theme review

Staff can turn on an AI theme review for a crucible. It is internal for now: there is no setting in the UI, and the review's prompt is kept with the operator config, outside the repo. Every few minutes the review checks each new judgeable image entry against the crucible's theme, using the daily challenge's judge. It runs in one of three modes:

- **Shadow:** verdicts are only recorded, and every entry is accepted.
- **Flag:** an off-theme entry is reported to moderators (or flagged to the owner's review queue, below) and accepted. A moderator who agrees removes it, which takes back what it earned; one who keeps it has nothing to do.
- **Enforce:** an off-theme entry is removed with the reason "Off-topic for this crucible", its fee is refunded, and the entrant is told the theme review removed it.

An entry that passes is accepted. When the judge can't score an entry, or the review fails outright, it is tried again a few times; after that it is reported to moderators (or flagged to the owner's review queue, below) and accepted. Entries tried least go first, so ones that keep failing never hold up new entries. If a step fails partway (say the report is filed, or the flag recorded, but the accept fails), the next run finishes the remaining steps without reviewing or reporting the entry again. Code: `src/server/services/crucible-theme-review.ts`.

## Starting-image check

A crucible can set starting images and ask entrants to edit one of them. Every few minutes the check compares each new judgeable image entry with the crucible's usable starting images, in one of three modes:

- **Shadow:** verdicts are only recorded.
- **Flag:** an entry that edits none of them is flagged for review and stays in.
- **Enforce:** such an entry is removed, its fee refunded, and the entrant is told why. Until its verdict is in, an entry under enforce is not accepted.

An entry whose judges disagree is never removed by the check; it is flagged for review, as is one that could not be checked after its last try. If none of a crucible's starting images can be used any more (re-rated, held, or outside its levels), its entries pass unchecked and the crucible is flagged once. Code: `src/server/services/crucible-starting-image-review.ts`.

## Check review queue

Behind the `crucible-check-review-queue` Flipt flag, evaluated per crucible (the crucible id is the entity). With it off, what the starting-image check and the theme review flag goes to moderators as a report. With it on, it goes to the crucible owner's review queue instead, and no report is filed:

- The owner gets one notification a day while new entries are flagged, and one when no starting image can be used any more.
- The queue is the **Flagged by checks** panel on the crucible page, for the owner and moderators. Each row is one check's flag on one entry: the check, its verdict, each judge's reason (or the theme score and review), the entry image and the starting image it matched. An image outside the viewer's browsing level shows as hidden; one held or blocked is left out, as on the entries grid. Who entered follows blind judging: moderators see it, the owner does not, and a theme review summary that names the entrant is withheld from the owner.
- **Keep** settles that flag; the entry stays. Under enforce, Keep on the starting-image flag of an entry the check could not finish also accepts it. **Remove** is the owner's removal (fee refunded, entrant told the owner removed it) and does not count toward the owner's removal limit; a moderator's Remove is a moderator removal. Every removal from the queue is logged, and moderators see the log on the crucible page.
- A flag can be decided once. The queue lists only running crucibles, and a Remove is refused once the crucible has ended; a flag left undecided at the end stays undecided, and the entry stays in.
- Turning the flag off for a crucible hands its undecided flags to moderators as reports at the next check run. They do not come back if it is turned on again. If the flag cannot be read, nothing is handed back.

User reports, scan blocks and moderator holds on the image are unaffected.

### Working the queue through the API

An agent or script works the queue with the owner's API key (tRPC over HTTP, `Authorization: Bearer <key>`):

1. `crucible.getFlaggedEntries` with `{ limit }` (up to 50) lists the flags in the caller's own running crucibles; add `crucibleId` for one crucible. Pass `browsingLevel`, or the account's own setting is used. Page with `cursor` set to the last `nextCursor` until it is absent. Each item carries `endAt`: decide before it.
2. For each item, `crucible.reviewFlaggedEntry` with `{ entryId, check, decision: 'keep' | 'remove' }`. A Remove may add `reason` (`off-topic`, `breaks-rules`, `low-effort`, or `other` with a `note`); without one, the entrant is told the check's own reason. A flag already decided is refused with what was decided. An item with `removing: true` is a Remove that did not finish; Remove it again.

Moderators can list every crucible with `scope: 'all'`. Code: `src/server/services/crucible-check-review.ts`.

## Abuse check

Once a crucible's entries close, a job checks its entrants once and files what it finds to the moderator app's abuse board (detector `crucible-abuse-check`) for a person to judge. Each finding names the crucible, the account's entries, rank, votes, shared ties and prior bans or reports, and links the bulk-ban page pre-filled with the flagged accounts' ids only. The check bans, removes and holds nothing. It never runs inside finalize or the entry request. When a source cannot be read, the finding says so and the run logs an error. It is off unless the Flipt flag `crucible-abuse-check` answers `shadow`; that variant's attachment holds the thresholds. Code: `src/server/services/crucible-abuse-check/`.

## Team points for entrants

During an event, a crucible carrying the event's rally tag gives the entrant's team points for each accepted entrant, once per person per crucible. The entrant must hold the event's joined team cosmetic and be able to earn event points. The team total moves as soon as the person's first entry in the crucible is accepted. An accept writes an add to the event points ledger, and a revoke writes a remove. Each hourly settle recounts the points from the ledger. An award counts while its entry's latest row is an add, the entry is still in the crucible and judgeable, and its entrant is not banned, deleted or excluded (an exclusion with a start day, `User.meta.eventPointsExcludedFrom`, takes back only the awards earned from that day on; accepts made while the flag is set write no award, so the flag goes on at or after the start). A person counts once per crucible, so a second entry keeps the award when the first leaves. The points come off at the next settle when:

- a moderator or the owner removes the entry, or the entrant withdraws it;
- the entry's image is deleted, or the entrant's account is deleted (which removes the entry);
- the image is later hidden (a ToS flag, a review hold, an unpublished post, a re-rating out of the crucible's levels);
- the entrant is banned.

An entry hidden this way counts again once it is shown. The points never count toward a hat's or a person's points: the ledger type is one no scoring config lists. Code: `src/server/events/crucible-team-award.ts`.

## Notifications

- **Creator:** new entries, the end (with any seed refund), and, with the check review queue on, entries flagged for review and starting images that can no longer be used.
- **Entrants:** the prize they took (or their final position, without one), a cancellation and its refund, and an entry removed by a moderator.
- **Followers and entrants:** a reminder once, 8 hours before the end.
- **Followers:** the results, unless they are the creator or an entrant, who already hear about the end.

Anyone signed in can follow an upcoming or active crucible with the bell on its page. Every crucible notification except a cancellation, a moderator's removal, the notices about its review and the check review queue's two owner notices can be turned off in notification settings.

A crucible's name appears in notifications and Buzz transaction descriptions only once its text has passed review as safe for everyone; a crucible with mature text is never named there.

## Comments

Every crucible page has a discussion, placed above the entries, where testers can ask the creator questions. It is open for as long as the crucible exists, whatever its status. People who can't open the crucible (blocked by its creator, still in review, mature on the green site) can't read or write its comments either.

Moderators can lock the discussion from the menu at the top of the page, as on every other kind of thread. A locked discussion is hidden from everyone, as on challenges. The creator can't lock it.

The creator is notified of new comments from others ("New comments on your crucibles" in notification settings, under Comments). Replies and mentions notify as they do elsewhere.

## Availability

Crucible is behind a feature flag. The background jobs that start, close and pay out crucibles don't check it, so hiding the feature doesn't strand crucibles already in progress.
