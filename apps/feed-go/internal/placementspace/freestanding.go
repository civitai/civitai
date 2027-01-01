package placementspace

import (
	"context"
	"strconv"
	"strings"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/placement"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// `placement.getFreeStanding` (src/server/routers/placement.router.ts): where the signed-in placer stands
// against the free-placement allowance, and whether they already spent a free placement on the target.
// getFreePlacementAllowance and hasUsedFreePlacementOn (src/server/services/free-placement.service.ts),
// each countFreeTier over countPlacements (packages/civitai-db-queries/src/placement.db.ts) on the
// replica (kyselyRead). A listing, never a guard; nothing is written. DESIGN.md §42.

// FreePlacementsPerDay is FREE_PLACEMENTS_PER_DAY (src/shared/utils/placement.ts).
const FreePlacementsPerDay = 1

// dayMS is DAY_MS: freePlacementDayStart floors the epoch to it (UTC midnight, no time zone read).
const dayMS = 24 * 60 * 60 * 1000

// promotionSurfaces is PROMOTION_SURFACES (src/shared/utils/promotion.ts).
var promotionSurfaces = []string{"galleryPromotion", "modelPromotion"}

// Hand-back reasons of FreeStanding.
const (
	// ReasonFreeStandingSurface: a surface assertPromotionSurfaceReadable refuses or gates per viewer.
	// `storyline` is refused (Node's 401); a promotion surface reads the viewer's `creatorPromotions`
	// or `sponsoredModelSlots` flag, which this port does not evaluate. Node answers both.
	ReasonFreeStandingSurface = "free-standing-surface"
	// ReasonFreeStandingRead: a count failed. Node's query rejects (a 500); the app answers it.
	ReasonFreeStandingRead = "free-standing-read"
)

// FreeStandingReasons are every hand-back reason FreeStanding returns, for the route's seeded series.
var FreeStandingReasons = []string{ReasonFreeStandingSurface, ReasonFreeStandingRead}

// FreeDayStart is freePlacementDayStart(now): the UTC midnight starting now's day.
func FreeDayStart(now time.Time) time.Time {
	ms := now.UnixMilli()
	return time.UnixMilli(ms - ((ms%dayMS)+dayMS)%dayMS).UTC()
}

// cond is one `column = value` (or a Date bound: gte) of a count's where object, in the object's key
// order.
type cond struct {
	column string
	value  any
	// gte: the value is a Date bound, sent as its ISO string cast to timestamp (`>= $n::timestamp`).
	gte bool
}

// freeCountSQL is countPlacements(db, where) as Kysely compiles it for where's conditions in order, and
// with waiver set, over teamWaivedWhere / eventWaivedWhere of it (`"data"->>$n = $m`, the key bound).
func freeCountSQL(where []cond, waiver string) (string, []any) {
	var args []any
	arg := func(v any) string {
		args = append(args, v)
		return "$" + strconv.Itoa(len(args))
	}
	conds := make([]string, 0, len(where)+1)
	for _, c := range where {
		if c.gte {
			conds = append(conds, `"`+c.column+`" >= `+arg(c.value)+`::timestamp`)
			continue
		}
		conds = append(conds, `"`+c.column+`" = `+arg(c.value))
	}
	if waiver != "" {
		conds = append(conds, `"data"->>`+arg("waiver")+` = `+arg(waiver))
	}
	return `select count(*) as "count" from "Placement" where ` + strings.Join(conds, " and "), args
}

// todayWhere is freePlacementsTodayWhere(placerID) at dayStart: the placer's free placements since UTC
// midnight, every surface and status.
func todayWhere(placerID int, dayStart time.Time) []cond {
	return []cond{
		{column: "placerId", value: placerID},
		{column: "free", value: true},
		{column: "createdAt", value: superjson.FormatDate(dayStart), gte: true},
	}
}

// onWhere is freePlacementsOnWhere({ placerId, surface, targetType, targetId }): the placer's free
// placements on one space, every status.
func onWhere(placerID int, in Input) []cond {
	return []cond{
		{column: "placerId", value: placerID},
		{column: "free", value: true},
		{column: "surface", value: in.Surface},
		{column: "targetType", value: in.TargetType},
		{column: "targetId", value: in.TargetID},
	}
}

// countFreeTier ports Node's countFreeTier: the base count and, only when it is not zero, the team-
// then the event-waived counts subtracted, in sequence.
func countFreeTier(ctx context.Context, q placement.Querier, where []cond) (int, error) {
	count := func(waiver string) (int, error) {
		sql, args := freeCountSQL(where, waiver)
		var n int64
		if err := placement.QueryRow(ctx, q, sql, args, &n); err != nil {
			return 0, fallback.Wrap(ReasonFreeStandingRead, err)
		}
		return int(n), nil
	}
	all, err := count("")
	if err != nil || all == 0 {
		return 0, err
	}
	team, err := count("team")
	if err != nil {
		return 0, err
	}
	event, err := count("event")
	if err != nil {
		return 0, err
	}
	return all - team - event, nil
}

// FreeStanding is the router's query for placerID (the session's user) at now:
// assertPromotionSurfaceReadable, then `{ ...getFreePlacementAllowance, usedHere }` —
// `{ used, remaining, resetsAt, usedHere }`. Node runs the two reads in parallel; this runs the
// allowance's counts and then the target's, each chain in Node's order. Handed back:
// ReasonFreeStandingSurface, ReasonFreeStandingRead.
func FreeStanding(ctx context.Context, q placement.Querier, placerID int, in Input, now time.Time) (superjson.Object, error) {
	if in.Surface == "storyline" || contains(promotionSurfaces, in.Surface) {
		return nil, fallback.New(ReasonFreeStandingSurface)
	}
	dayStart := FreeDayStart(now)
	used, err := countFreeTier(ctx, q, todayWhere(placerID, dayStart))
	if err != nil {
		return nil, err
	}
	here, err := countFreeTier(ctx, q, onWhere(placerID, in))
	if err != nil {
		return nil, err
	}
	return superjson.Object{
		{Key: "used", Val: used},
		{Key: "remaining", Val: max(FreePlacementsPerDay-used, 0)},
		{Key: "resetsAt", Val: dayStart.Add(24 * time.Hour)},
		{Key: "usedHere", Val: here > 0},
	}, nil
}
