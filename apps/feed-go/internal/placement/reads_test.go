package placement

import (
	"context"
	"errors"
	"slices"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

func rows(cols []string, data ...[]any) func([]any) (*testkit.Rows, error) {
	return func([]any) (*testkit.Rows, error) { return testkit.NewRows(cols, data...), nil }
}

func failing([]any) (*testkit.Rows, error) { return nil, errors.New("read failed") }

// SpaceRows keys the rows by entityType, the first of a type kept, a NULL price or slot count nil.
func TestSpaceRows(t *testing.T) {
	db := &testkit.DB{Routes: []testkit.Route{{Match: `from "PlacementSpace"`, Rows: rows(
		[]string{"entityType", "mode", "price", "freeSlots", "settings"},
		[]any{"image", "auto", 300, nil, `{"a":1}`},
		[]any{"user", "off", nil, 2, nil},
		[]any{"image", "review", 1, 1, `{}`},
	)}}}
	got, err := SpaceRows(context.Background(), db, "sticker", []Level{{"image", 1}, {"user", 2}})
	if err != nil {
		t.Fatal(err)
	}
	img, usr := got["image"], got["user"]
	if len(got) != 2 || img.Mode != "auto" || img.Price == nil || *img.Price != 300 || img.FreeSlots != nil || string(img.Settings) != `{"a":1}` ||
		usr.Mode != "off" || usr.Price != nil || usr.FreeSlots == nil || *usr.FreeSlots != 2 || usr.Settings != nil {
		t.Errorf("rows: %+v", got)
	}
	if _, err := SpaceRows(context.Background(), &testkit.DB{Routes: []testkit.Route{{Match: "PlacementSpace", Rows: failing}}}, "sticker", []Level{{"user", 2}}); err == nil {
		t.Error("a failed read answered")
	}
}

// ReadConfig: no row and a JSON null are every default; a row is parsed for the surface; a failed read
// is an error. ReadScore: no row and a NULL score are 0.
func TestReadConfigAndScore(t *testing.T) {
	ctx := context.Background()
	cfgDB := func(data ...[]any) *testkit.DB {
		return &testkit.DB{Routes: []testkit.Route{{Match: `"KeyValue"`, Rows: rows([]string{"key", "value"}, data...)}}}
	}
	for name, c := range map[string]struct {
		db   *testkit.DB
		rate float64
	}{
		"no row":    {cfgDB(), 0.3},
		"json null": {cfgDB([]any{ConfigKey, "null"}), 0.3},
		"a row":     {cfgDB([]any{ConfigKey, `{"declineFeeRates":{"sticker":0.25}}`}), 0.25},
	} {
		got, err := ReadConfig(ctx, c.db, "sticker")
		if err != nil || got.DeclineFeeRate != c.rate {
			t.Errorf("%s: %+v, %v; want rate %v", name, got, err, c.rate)
		}
	}
	if _, err := ReadConfig(ctx, &testkit.DB{Routes: []testkit.Route{{Match: "KeyValue", Rows: failing}}}, "sticker"); err == nil {
		t.Error("config: a failed read answered")
	}
	scoreDB := func(data ...[]any) *testkit.DB {
		return &testkit.DB{Routes: []testkit.Route{{Match: `'scores'`, Rows: rows([]string{"score"}, data...)}}}
	}
	for name, c := range map[string]struct {
		db   *testkit.DB
		want int
	}{
		"no row":     {scoreDB(), 0},
		"null score": {scoreDB([]any{nil}), 0},
		"negative":   {scoreDB([]any{-40}), -40},
	} {
		if got, err := ReadScore(ctx, c.db, 9); err != nil || got != c.want {
			t.Errorf("score %s: %d, %v; want %d", name, got, err, c.want)
		}
	}
	if _, err := ReadScore(ctx, &testkit.DB{Routes: []testkit.Route{{Match: "scores", Rows: failing}}}, 9); err == nil {
		t.Error("score: a failed read answered")
	}
}

// OwnerCapTiers reads status, metadata and product metadata at their columns; a row of another width is
// ErrProductMetadata.
func TestOwnerCapTiers(t *testing.T) {
	cols := make([]string, 23)
	row := make([]any, 23)
	row[1], row[9], row[14] = "active", map[string]any{}, map[string]any{"tier": "silver"}
	db := &testkit.DB{Routes: []testkit.Route{{Match: `"CustomerSubscription"`, Rows: rows(cols, row)}}}
	got, err := OwnerCapTiers(context.Background(), db, 5, TierKey)
	if err != nil || !slices.Equal(got, []string{"silver"}) {
		t.Errorf("silver: %v, %v", got, err)
	}
	narrow := &testkit.DB{Routes: []testkit.Route{{Match: `"CustomerSubscription"`, Rows: rows([]string{"id"}, []any{"x"})}}}
	if _, err := OwnerCapTiers(context.Background(), narrow, 5, TierKey); !errors.Is(err, ErrProductMetadata) {
		t.Errorf("a narrow row: %v", err)
	}
	if _, err := OwnerCapTiers(context.Background(), &testkit.DB{Routes: []testkit.Route{{Match: "Customer", Rows: failing}}}, 5, TierKey); err == nil {
		t.Error("a failed read answered")
	}
}

// ReservedFreeSlots counts the base, then (only when it is not 0) the team- and event-waived rows, and
// answers the base net of both.
func TestReservedFreeSlots(t *testing.T) {
	count := func(all, team, event int64, seen *[]string) *testkit.DB {
		return &testkit.DB{Routes: []testkit.Route{{Match: `count(*)`, Rows: func(args []any) (*testkit.Rows, error) {
			n := all
			waiver := ""
			if len(args) == 8 {
				waiver = args[7].(string)
				n = map[string]int64{"team": team, "event": event}[waiver]
			}
			*seen = append(*seen, waiver)
			return testkit.NewRows([]string{"count"}, []any{n}), nil
		}}}}
	}
	var seen []string
	if got, err := ReservedFreeSlots(context.Background(), count(0, 9, 9, &seen), "sticker", "image", 3); err != nil || got != 0 || !slices.Equal(seen, []string{""}) {
		t.Errorf("an empty base: %d, %v after %q", got, err, seen)
	}
	seen = nil
	if got, err := ReservedFreeSlots(context.Background(), count(5, 1, 2, &seen), "sticker", "image", 3); err != nil || got != 2 || !slices.Equal(seen, []string{"", "team", "event"}) {
		t.Errorf("5 less 1 and 2: %d, %v after %q", got, err, seen)
	}
	if _, err := ReservedFreeSlots(context.Background(), &testkit.DB{Routes: []testkit.Route{{Match: "count", Rows: failing}}}, "sticker", "image", 3); err == nil {
		t.Error("a failed read answered")
	}
}
