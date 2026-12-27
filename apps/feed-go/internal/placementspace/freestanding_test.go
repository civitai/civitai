package placementspace

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// freePlacementDayStart floors to UTC midnight: the boundary and the middle of a day, an instant in
// another zone, and the last millisecond before midnight. Literal instants, not derived.
func TestFreeDayStart(t *testing.T) {
	for in, want := range map[string]string{
		"2026-12-23T00:00:00.000Z":      "2026-12-23T00:00:00.000Z",
		"2026-12-23T15:04:05.678Z":      "2026-12-23T00:00:00.000Z",
		"2026-12-23T23:59:59.999Z":      "2026-12-23T00:00:00.000Z",
		"2026-12-24T00:00:00.000Z":      "2026-12-24T00:00:00.000Z",
		"2026-12-24T01:30:00.000+05:00": "2026-12-23T00:00:00.000Z", // 20:30 UTC the day before
	} {
		at, err := time.Parse(time.RFC3339Nano, in)
		if err != nil {
			t.Fatal(err)
		}
		if got := superjson.FormatDate(FreeDayStart(at)); got != want {
			t.Errorf("FreeDayStart(%s) = %s, want %s", in, got, want)
		}
	}
}

type sent struct {
	sql  string
	args []any
}

// countDB answers the n-th statement with counts[n] (an error for a negative count) and records it.
type countDB struct {
	counts []int64
	sent   []sent
}

func (d *countDB) route() testkit.Route {
	return testkit.Route{Match: "", SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		i := len(d.sent)
		d.sent = append(d.sent, sent{sql, args})
		if i >= len(d.counts) {
			return nil, errors.New("unexpected statement")
		}
		if d.counts[i] < 0 {
			return nil, errors.New("replica down")
		}
		return testkit.NewRows([]string{"count"}, []any{d.counts[i]}), nil
	}}
}

const (
	todaySQL     = `select count(*) as "count" from "Placement" where "placerId" = $1 and "free" = $2 and "createdAt" >= $3::timestamp`
	todayWaivSQL = todaySQL + ` and "data"->>$4 = $5`
	hereSQL      = `select count(*) as "count" from "Placement" where "placerId" = $1 and "free" = $2 and "surface" = $3 and "targetType" = $4 and "targetId" = $5`
	hereWaivSQL  = hereSQL + ` and "data"->>$6 = $7`
)

// The allowance's chain, then the target's, each a base count and (only past zero) the team- and
// event-waived counts; the answer nets them. Statements and arguments are literal.
func TestFreeStanding(t *testing.T) {
	now := time.Date(2026, 12, 23, 15, 0, 0, 0, time.UTC)
	in := Input{Surface: "sticker", TargetType: "image", TargetID: 41}
	db := &countDB{counts: []int64{3, 1, 1, 2, 2, 0}}
	got, err := FreeStanding(context.Background(), &testkit.DB{Routes: []testkit.Route{db.route()}}, 7001, in, now)
	if err != nil {
		t.Fatal(err)
	}
	b, err := superjson.Serialize(got)
	if err != nil {
		t.Fatal(err)
	}
	// 3 today less 1 team and 1 event: 1 used, 0 left; 2 here, both team-waived: not used here.
	if want := `{"json":{"used":1,"remaining":0,"resetsAt":"2026-12-24T00:00:00.000Z","usedHere":false},"meta":{"values":{"resetsAt":["Date"]},"v":1}}`; string(b) != want {
		t.Errorf("answer %s\nwant %s", b, want)
	}
	day := "2026-12-23T00:00:00.000Z"
	want := []sent{
		{todaySQL, []any{7001, true, day}},
		{todayWaivSQL, []any{7001, true, day, "waiver", "team"}},
		{todayWaivSQL, []any{7001, true, day, "waiver", "event"}},
		{hereSQL, []any{7001, true, "sticker", "image", 41}},
		{hereWaivSQL, []any{7001, true, "sticker", "image", 41, "waiver", "team"}},
		{hereWaivSQL, []any{7001, true, "sticker", "image", 41, "waiver", "event"}},
	}
	if !reflect.DeepEqual(db.sent, want) {
		t.Errorf("statements\n got %v\nwant %v", db.sent, want)
	}
}

// A zero base count skips its waived counts; nothing used is one remaining.
func TestFreeStandingNone(t *testing.T) {
	db := &countDB{counts: []int64{0, 0}}
	got, err := FreeStanding(context.Background(), &testkit.DB{Routes: []testkit.Route{db.route()}}, 5, Input{Surface: "remixGallery", TargetType: "model", TargetID: 9}, time.Date(2026, 12, 24, 0, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	b, _ := superjson.Serialize(got)
	if want := `{"json":{"used":0,"remaining":1,"resetsAt":"2026-12-25T00:00:00.000Z","usedHere":false},"meta":{"values":{"resetsAt":["Date"]},"v":1}}`; string(b) != want {
		t.Errorf("answer %s\nwant %s", b, want)
	}
	if len(db.sent) != 2 {
		t.Errorf("%d statements, want 2", len(db.sent))
	}
	// A used one here, over the allowance today: remaining floors at 0, usedHere is true.
	db = &countDB{counts: []int64{4, 0, 0, 1, 0, 0}}
	got, err = FreeStanding(context.Background(), &testkit.DB{Routes: []testkit.Route{db.route()}}, 5, Input{Surface: "sticker", TargetType: "image", TargetID: 9}, time.Date(2026, 12, 24, 0, 0, 0, 0, time.UTC))
	if err != nil {
		t.Fatal(err)
	}
	b, _ = superjson.Serialize(got)
	if want := `{"json":{"used":4,"remaining":0,"resetsAt":"2026-12-25T00:00:00.000Z","usedHere":true},"meta":{"values":{"resetsAt":["Date"]},"v":1}}`; string(b) != want {
		t.Errorf("answer %s\nwant %s", b, want)
	}
}

// assertPromotionSurfaceReadable's refusals and gates are handed back before any statement.
func TestFreeStandingSurfaces(t *testing.T) {
	for _, s := range []string{"storyline", "galleryPromotion", "modelPromotion"} {
		db := &countDB{}
		_, err := FreeStanding(context.Background(), &testkit.DB{Routes: []testkit.Route{db.route()}}, 5, Input{Surface: s, TargetType: "model", TargetID: 1}, time.Now())
		if fallback.Reason(err) != ReasonFreeStandingSurface || len(db.sent) != 0 {
			t.Errorf("%s: %v, %d statements; want %s before any", s, err, len(db.sent), ReasonFreeStandingSurface)
		}
	}
}

// A failed count anywhere is the read hand-back, never a partial answer.
func TestFreeStandingReadFailures(t *testing.T) {
	for i := range 6 {
		counts := []int64{1, 0, 0, 1, 0, 0}
		counts[i] = -1
		db := &countDB{counts: counts}
		got, err := FreeStanding(context.Background(), &testkit.DB{Routes: []testkit.Route{db.route()}}, 5, Input{Surface: "sticker", TargetType: "image", TargetID: 1}, time.Now())
		if fallback.Reason(err) != ReasonFreeStandingRead || got != nil {
			t.Errorf("failing statement %d: %v, %v; want %s", i+1, got, err, ReasonFreeStandingRead)
		}
	}
}
