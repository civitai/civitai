# Knights v2: image reports

From Knight up, a player who sees an image that breaks the site's rules reports it instead of rating it. Report replaces the Blocked
answer: a Blocked vote was graded against whatever the other players agreed on, so a player who was right could be marked wrong.

A report is not a vote. It is never part of a rating's agreement, pays nothing when it is made, and is graded only by a moderator.

Code: `apps/knights/src/lib/server/yesno/rating-report.ts` (recording, opening the review), `report-cases.ts` (everything after),
`report.ts` (`fileImagePull`, the main-app Report). Migration `20280202120000_knights_image_report`, by hand.

## The path of a report

```mermaid
stateDiagram-v2
  Open --> Reported: enough reports
  Reported --> Open: players answer "no"
  Reported --> Moderators: players answer "yes", cannot agree, or run out of time
  Moderators --> Closed: upheld
  Moderators --> Open: dismissed
```

1. **Report.** `?/skip` with a reason (`KNIGHTS_BLOCK_REASONS`) and an optional note. Each player has a number of reports per UTC day
   (`reportDailyCap` on the Config page); past it Report is unavailable until midnight UTC.
2. **Pause.** Once enough players reported the item (`imageReportThreshold`, fewer for a possible minor) it becomes `Reported` and nobody
   rates it. Ratings already given stay pending.
3. **Review.** A yes/no item on the `knights.yesno.content_check` axis asks Templars, then Paladins if they cannot agree, about the image, with
   the usual [stage rules](knights-queue-escalation.md). An item already past Knight starts at Paladin, and a rank nobody active holds is
   skipped. Each rank has `REVIEW_STAGE_HOURS`; running out of time sends the case to the moderators. A reason is reviewed once per item.
   Reviewers are not told the image was reported, never
   review an image they reported, and are not asked if they turned yes/no questions off in Settings.
4. **Moderators.** The image is pulled from Knights (`KnightsImagePull`, reason `review-confirmed`) and one main-app Report is filed for the
   case (keyed by the pull), or the image's open one is shared. A possible minor reported before the filing is the reason it names; one
   reported after joins the case as it stands. Blocking the image, or dismissing the Report, decides it. Until then the image stays visible on the site.

`advanceReportCases` runs each step in the tick; `decideReportCase` is the whole decision as a pure function. A case whose image or
Report is gone closes with nobody graded.

## Grading

| Outcome | Reporters | Reviewers | Ratings already given |
|---|---|---|---|
| Upheld by a moderator | Correct, paid as a correct rating at their rank | "yes" Correct, "no" Wrong | set aside |
| Dismissed by a moderator | Wrong, like any wrong rating: accuracy only, no smite | "no" Correct, "yes" Wrong | rating goes on |
| Players answered "no" | set aside | "no" Correct, "yes" Wrong | rating goes on |
| Never reviewed | set aside when the rating settles | | graded as usual |

A report's pay sits outside the daily gold cap, bounded by the report cap. A report from a player whose vote would not count is stored
with `counted` false and always set aside.

## Storage

- `KnightsQuestionReport`: one row per report, `itemId` the rating item, or the negative reference id for a skill check.
- `KnightsVote`: a report of a rating item is also a ledger row, with the Blocked value, a `blockReason` and weight 0. `isReportRow` in
  `@civitai/db/knights` finds them (and a held player's old Blocked vote). Rating agreement, labels and the abuse scan leave them out;
  accuracy counts one once a moderator rules.
- The item's `meta`: `reportPausedAt`, `reportReason`, and `reportPullId` once the moderators have the case.

## Skill checks

A skill check offers the same control and gives the same reply, and its report is never graded and never smites; some go straight to the
moderators. Nothing sent to the
page may tell the two apart, so `/judgments` lists it like a report nobody else made and sends no item id for either, and the recap
counts neither.

## Players see

`/judgments` has a Reported filter and the states Reported, Under moderator review, Correct and Wrong. The Codex explains reports under
How judging works. In the moderator app, content checks and their pulls are left out of the Questions tab: the Report decides them.

`knights_image_report_oldest_age_seconds` ([metrics](knights-metrics.md)) grows when cases stop moving.
