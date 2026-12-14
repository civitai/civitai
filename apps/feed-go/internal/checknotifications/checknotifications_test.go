package checknotifications

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/browsing"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

func mustJSON(t *testing.T, s string) any {
	t.Helper()
	dec := json.NewDecoder(strings.NewReader(s))
	dec.UseNumber()
	var v any
	if err := dec.Decode(&v); err != nil {
		t.Fatal(err)
	}
	return v
}

// body is v as superjson writes it.
func body(t *testing.T, v superjson.Object) string {
	t.Helper()
	b, err := superjson.Serialize(v)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// summarizeUnreadCounts' key order: `all` first, each category lower-cased where it was first set
// (the last count of a repeated category winning, every count added to `all`), then the floors flag
// and the menu's counts in the handler's order.
func TestAnswerKeyOrder(t *testing.T) {
	v, err := answer([]Row{{"Comment", 1, false}, {"Buzz", 2, false}, {"COMMENT", 5, true}, {"", 3, false}}, 6, 7, 2, 4, 9)
	if err != nil {
		t.Fatal(err)
	}
	const want = `{"json":{"all":11,"comment":5,"buzz":2,"":3,"unreadCountsAreFloors":1,"pendingPlacements":6,"pendingStickerPlacements":2,"pendingRemixSubmissions":4,"pendingCollectionReviews":9,"unopenedBoxes":6,"unclaimedPrizes":7}}`
	if got := body(t, v); got != want {
		t.Errorf("answer\n got %s\nwant %s", got, want)
	}
	v, err = answer(nil, 0, 0, 0, 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	const empty = `{"json":{"all":0,"unreadCountsAreFloors":0,"pendingPlacements":0,"pendingStickerPlacements":0,"pendingRemixSubmissions":0,"pendingCollectionReviews":0,"unopenedBoxes":0,"unclaimedPrizes":0}}`
	if got := body(t, v); got != empty {
		t.Errorf("no rows\n got %s\nwant %s", got, empty)
	}
	if _, err := answer([]Row{{"a", maxSafe, false}, {"b", 1, false}}, 0, 0, 0, 0, 0); fallback.Reason(err) != ReasonCountValue {
		t.Errorf("a total past MAX_SAFE_INTEGER: %v, want %s", err, ReasonCountValue)
	}
}

// isMysteryBoxBlockedIn.
func TestBlockedIn(t *testing.T) {
	for _, k := range []struct {
		country string
		list    []string
		want    bool
	}{
		{"", nil, false},
		{"DE", nil, false},
		{"", []string{"DE"}, true},
		{"XX", []string{"DE"}, true},
		{"T1", []string{"DE"}, true},
		{"USA", []string{"DE"}, true},
		{"de", []string{"DE"}, true},
		{" de ", []string{"DE"}, true},
		{"US", []string{"DE"}, false},
		{"us", []string{"DE"}, false},
	} {
		if got := BlockedIn(k.country, k.list); got != k.want {
			t.Errorf("BlockedIn(%q, %v) = %v, want %v", k.country, k.list, got, k.want)
		}
	}
}

// getMysteryBoxBlockedRegions' value check: an array of strings, trimmed and upper-cased; anything
// else unreadable (boxes hidden); a non-ASCII entry unported.
func TestParseBlockedRegions(t *testing.T) {
	for _, k := range []struct {
		raw  string
		want regions
	}{
		{`[]`, regions{readable: true, codes: []string{}}},
		{`[" de\t", "fr"]`, regions{readable: true, codes: []string{"DE", "FR"}}},
		{`null`, regions{}},
		{`{"DE":true}`, regions{}},
		{`["DE", 1]`, regions{}},
		{`"DE"`, regions{}},
		{`["dé"]`, regions{readable: true, codes: []string{"DÉ"}, unported: true}},
	} {
		if got := parseBlockedRegions([]byte(k.raw)); !reflect.DeepEqual(got, k.want) {
			t.Errorf("%s: %+v, want %+v", k.raw, got, k.want)
		}
	}
}

// isEventShopItemData over a definition's params.
func TestIsEventBox(t *testing.T) {
	for raw, want := range map[string]bool{
		`{"event":"holiday"}`:   true,
		`{"event":""}`:          true,
		`{"event":1}`:           false,
		`{"event":null}`:        false,
		`{"emptyRule":"keep"}`:  false,
		`{}`:                    false,
		`["event"]`:             false,
		`null`:                  false,
		`"event"`:               false,
		`{"event":{"x":"y"}}`:   false,
		`{"event":"a","b":"c"}`: true,
	} {
		if got := IsEventBox([]byte(raw)); got != want {
			t.Errorf("IsEventBox(%s) = %v, want %v", raw, got, want)
		}
	}
}

// resolveImageFeedAddonExclusions over the default addons: the level held to the selectable levels
// (0 and Blocked alone read as PG), the people tags at every level, the child tags and the minor
// switch from R up.
func TestResolveExclusions(t *testing.T) {
	people := []int{5161, 5162, 5188, 5249, 130818, 130820, 133182, 130401, 110980}
	child := []int{5351, 306619, 154326, 161829, 163032}
	for _, k := range []struct {
		levels int
		want   Exclusions
	}{
		{browsing.AllLevels, Exclusions{DisableMinor: true, DisablePoi: true, ExcludedTagIDs: append(slices.Clone(people), child...)}},
		{browsing.SFWLevels, Exclusions{DisablePoi: true, ExcludedTagIDs: people}},
		{0, Exclusions{DisablePoi: true, ExcludedTagIDs: people}},
		{browsing.Blocked, Exclusions{DisablePoi: true, ExcludedTagIDs: people}},
	} {
		if got := ResolveExclusions(browsing.DefaultAddons, k.levels); !reflect.DeepEqual(got, k.want) {
			t.Errorf("levels %d: %+v, want %+v", k.levels, got, k.want)
		}
	}
	// A tag two addons name is bound once, where it is first seen.
	dup := []browsing.Addon{
		{Type: "some", NsfwLevels: []int{1}, ExcludedTagIDs: []int{3, 1}},
		{Type: "some", NsfwLevels: []int{1}, ExcludedTagIDs: []int{1, 2}},
	}
	if got := ResolveExclusions(dup, 1).ExcludedTagIDs; !slices.Equal(got, []int{3, 1, 2}) {
		t.Errorf("tags %v, want [3 1 2]", got)
	}
}

// The review statement's viewer-dependent clauses appear with their switches, each binding the
// viewer for the own-image exemption, the tag ids bound in order; NodeText restores Node's casts.
func TestReviewsSQLClauses(t *testing.T) {
	sql, args := ReviewsSQL(7, 3, Exclusions{})
	if strings.Contains(sql, `rv_i."minor" != TRUE`) || strings.Contains(sql, `rv_i."poi" != TRUE`) || strings.Contains(sql, "TagsOnImageDetails") {
		t.Errorf("no exclusions: a clause is present:\n%s", sql)
	}
	base := len(args)
	sql, args = ReviewsSQL(7, 3, Exclusions{DisableMinor: true, DisablePoi: true, ExcludedTagIDs: []int{11, 12}})
	for _, c := range []string{`(rv_i."minor" != TRUE OR rv_i."userId" = $`, `(rv_i."poi" != TRUE OR rv_ip."userId" = $`, `rv_toi."tagId" IN ($`} {
		if !strings.Contains(sql, c) {
			t.Errorf("missing %q", c)
		}
	}
	if len(args) != base+5 || !slices.Equal(args[len(args)-6:len(args)-2], []any{7, 11, 12, 7}) {
		t.Errorf("args %v: want the minor and poi viewers, the tags, the viewer, then the article's two", args)
	}
	if strings.Contains(NodeText(sql), "::text::") || !strings.Contains(NodeText(sql), `$1::"CollectionItemStatus"`) {
		t.Errorf("NodeText did not restore Node's casts")
	}
	if NormalizeSQL("a b\n\tc\r") != "abc" {
		t.Error("NormalizeSQL keeps whitespace")
	}
}

// serveDeps is a Deps over a fake service answering body and a replica keyed by statement.
func serveDeps(t *testing.T, countBody string, rows map[string]*testkit.Rows, errs map[string]error) (*Deps, *testkit.DB, *[]string) {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(countBody))
	}))
	t.Cleanup(srv.Close)
	c, err := NewCountClient(srv.URL, "tok", nil)
	if err != nil {
		t.Fatal(err)
	}
	// The routes match by substring, in order: "itemDefinitionId" is the held statement's (it names
	// ItemDefinition too), "ItemDefinition" after it the definitions read's.
	db := &testkit.DB{}
	for _, name := range []string{"KeyValue", "itemDefinitionId", "ItemDefinition", "Prize", "Placement", "CollectionItem"} {
		db.Routes = append(db.Routes, testkit.Route{Match: name, SQLRows: func(string, []any) (*testkit.Rows, error) {
			if e := errs[name]; e != nil {
				return nil, e
			}
			if r := rows[name]; r != nil {
				return testkit.NewRows(r.Cols, r.Data...), nil
			}
			return testkit.NewRows([]string{"x"}), nil
		}})
	}
	var observed []string
	var mu sync.Mutex
	return &Deps{Notifications: c, Replica: db, Observe: func(p string) {
		mu.Lock()
		observed = append(observed, p)
		mu.Unlock()
	}}, db, &observed
}

// Serve with every part answering: the boxes through their definitions, the prizes, the placements
// by surface, the reviews summed, the count summarized.
func TestServeAllParts(t *testing.T) {
	d, _, observed := serveDeps(t, `[{"category":"Comment","count":2}]`, map[string]*testkit.Rows{
		"KeyValue":         testkit.NewRows([]string{"value"}, []any{[]byte(`["DE"]`)}),
		"itemDefinitionId": testkit.NewRows([]string{"itemDefinitionId", "count"}, []any{2, 3}, []any{1, 1}),
		"ItemDefinition":   testkit.NewRows([]string{"id", "params"}, []any{1, []byte(`{}`)}, []any{2, []byte(`{"emptyRule":"keep"}`)}),
		"Prize":            testkit.NewRows([]string{"count"}, []any{4}),
		"Placement":        testkit.NewRows([]string{"surface", "count"}, []any{"remixGallery", 2}, []any{"other", 9}, []any{"sticker", 5}),
		"CollectionItem":   testkit.NewRows([]string{"collectionId", "pending"}, []any{10, 1}, []any{11, 6}),
	}, nil)
	v, err := Serve(context.Background(), d, Request{ViewerID: 7, MysteryBox: true, UserMenuV2: true, Country: "US", Levels: 31})
	if err != nil {
		t.Fatal(err)
	}
	const want = `{"json":{"all":2,"comment":2,"unreadCountsAreFloors":0,"pendingPlacements":7,"pendingStickerPlacements":5,"pendingRemixSubmissions":2,"pendingCollectionReviews":7,"unopenedBoxes":4,"unclaimedPrizes":4}}`
	if got := body(t, v); got != want {
		t.Errorf("answer\n got %s\nwant %s", got, want)
	}
	if len(*observed) != 0 {
		t.Errorf("degraded %v, want none", *observed)
	}
}

// Each part degrades to zero on its own failure and is observed; the others are answered.
func TestServeDegrades(t *testing.T) {
	boom := errors.New("boom")
	d, _, observed := serveDeps(t, `[{"category":"Comment","count":2}]`, map[string]*testkit.Rows{
		"KeyValue": testkit.NewRows([]string{"value"}, []any{[]byte(`[]`)}),
	}, map[string]error{"itemDefinitionId": boom, "Prize": boom, "Placement": boom, "CollectionItem": boom})
	v, err := Serve(context.Background(), d, Request{ViewerID: 7, MysteryBox: true, UserMenuV2: true, Country: "US", Levels: 31})
	if err != nil {
		t.Fatal(err)
	}
	const want = `{"json":{"all":2,"comment":2,"unreadCountsAreFloors":0,"pendingPlacements":0,"pendingStickerPlacements":0,"pendingRemixSubmissions":0,"pendingCollectionReviews":0,"unopenedBoxes":0,"unclaimedPrizes":0}}`
	if got := body(t, v); got != want {
		t.Errorf("answer\n got %s\nwant %s", got, want)
	}
	got := slices.Sorted(slices.Values(*observed))
	if !slices.Equal(got, []string{PartBoxes, PartCollectionReviews, PartPlacements, PartPrizes}) {
		t.Errorf("degraded %v", got)
	}

	// The count failing degrades to no rows.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) { w.WriteHeader(http.StatusUnauthorized) }))
	defer srv.Close()
	d.Notifications, _ = NewCountClient(srv.URL, "tok", nil)
	*observed = nil
	v, err = Serve(context.Background(), d, Request{ViewerID: 7, Levels: 31})
	if err != nil {
		t.Fatal(err)
	}
	if got := body(t, v); !strings.HasPrefix(got, `{"json":{"all":0,"unreadCountsAreFloors":0,`) || !slices.Contains(*observed, PartNotifications) {
		t.Errorf("count failed: %s, degraded %v", got, *observed)
	}
}

// With both flags off nothing is read for boxes or prizes; a country the list blocks reads no boxes;
// an event's box is handed back after the reads; an unported blocked list is handed back.
func TestServeBoxGates(t *testing.T) {
	rows := map[string]*testkit.Rows{
		"KeyValue":         testkit.NewRows([]string{"value"}, []any{[]byte(`["DE"]`)}),
		"itemDefinitionId": testkit.NewRows([]string{"itemDefinitionId", "count"}, []any{1, 1}),
		"ItemDefinition":   testkit.NewRows([]string{"id", "params"}, []any{1, []byte(`{"event":"holiday"}`)}),
	}
	d, db, _ := serveDeps(t, `[]`, rows, nil)
	if _, err := Serve(context.Background(), d, Request{ViewerID: 7, Country: "US", Levels: 31}); err != nil {
		t.Fatal(err)
	}
	for _, c := range db.Calls {
		if strings.Contains(c, `"KeyValue"`) || strings.Contains(c, `"Item"`) || strings.Contains(c, `"ItemDefinition"`) || strings.Contains(c, `"Prize"`) {
			t.Errorf("flags off: read %q", c)
		}
	}
	db.Calls = nil
	if _, err := Serve(context.Background(), d, Request{ViewerID: 7, MysteryBox: true, Country: "DE", Levels: 31}); err != nil {
		t.Fatal(err)
	}
	for _, c := range db.Calls {
		if strings.Contains(c, `"Item"`) {
			t.Errorf("blocked country: read %q", c)
		}
	}
	if _, err := Serve(context.Background(), d, Request{ViewerID: 7, MysteryBox: true, Country: "US", Levels: 31}); fallback.Reason(err) != ReasonEventBox {
		t.Errorf("event box: %v, want %s", err, ReasonEventBox)
	}
	rows["KeyValue"] = testkit.NewRows([]string{"value"}, []any{[]byte(`["DÉ"]`)})
	d2, _, _ := serveDeps(t, `[]`, rows, nil)
	if _, err := Serve(context.Background(), d2, Request{ViewerID: 7, MysteryBox: true, Country: "US", Levels: 31}); fallback.Reason(err) != ReasonBlockedRegions {
		t.Errorf("unported list: %v, want %s", err, ReasonBlockedRegions)
	}
}

// blockedRegionsForDisplay: one read per TTL across callers; a failed read is kept as unreadable
// (boxes hidden) for the TTL; after it, read again.
func TestBlockedRegionsMemo(t *testing.T) {
	now := time.Date(2026, 12, 5, 0, 0, 0, 0, time.UTC)
	var fail bool
	db := &testkit.DB{Routes: []testkit.Route{{Match: "KeyValue", SQLRows: func(string, []any) (*testkit.Rows, error) {
		if fail {
			return nil, errors.New("down")
		}
		return testkit.NewRows([]string{"value"}, []any{[]byte(`["DE"]`)}), nil
	}}}}
	d := &Deps{Replica: db, Now: func() time.Time { return now }}
	reads := func() int {
		n := 0
		for _, c := range db.Calls {
			if strings.Contains(c, "KeyValue") {
				n++
			}
		}
		return n
	}
	var wg sync.WaitGroup
	for range 8 {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if hidden, err := d.boxesHidden(context.Background(), "DE"); err != nil || !hidden {
				t.Errorf("DE: %v, %v; want hidden", hidden, err)
			}
		}()
	}
	wg.Wait()
	if hidden, _ := d.boxesHidden(context.Background(), "US"); hidden || reads() != 1 {
		t.Errorf("US hidden %v after %d reads; want shown after 1", hidden, reads())
	}
	fail = true
	now = now.Add(BlockedRegionsTTL + time.Second)
	if hidden, _ := d.boxesHidden(context.Background(), "US"); !hidden || reads() != 2 {
		t.Errorf("failed read: hidden %v after %d reads; want hidden after 2", hidden, reads())
	}
	fail = false
	now = now.Add(BlockedRegionsTTL / 2)
	if hidden, _ := d.boxesHidden(context.Background(), "US"); !hidden || reads() != 2 {
		t.Errorf("within the TTL of a failure: hidden %v after %d reads; want hidden, no read", hidden, reads())
	}
	now = now.Add(BlockedRegionsTTL)
	if hidden, _ := d.boxesHidden(context.Background(), "US"); hidden || reads() != 3 {
		t.Errorf("after the TTL: hidden %v after %d reads; want shown after 3", hidden, reads())
	}
	// No row: no list, nothing hidden.
	d2 := &Deps{Replica: &testkit.DB{Routes: []testkit.Route{{Match: "KeyValue", SQLRows: func(string, []any) (*testkit.Rows, error) {
		return testkit.NewRows([]string{"value"}), nil
	}}}}}
	if hidden, err := d2.boxesHidden(context.Background(), ""); hidden || err != nil {
		t.Errorf("no row: hidden %v (%v), want shown", hidden, err)
	}
}

// The request ending is ctx's error, never a degraded answer.
func TestServeContextEnds(t *testing.T) {
	d, _, observed := serveDeps(t, `[]`, nil, nil)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := Serve(ctx, d, Request{ViewerID: 7, MysteryBox: true, UserMenuV2: true, Levels: 31}); !errors.Is(err, context.Canceled) {
		t.Errorf("err %v, want canceled", err)
	}
	if len(*observed) != 0 {
		t.Errorf("degraded %v on a canceled request", *observed)
	}
}
