package feed

import (
	"context"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
)

// Node reads the viewer's own media tab in Newest or Oldest order from Postgres with their held images
// (isOwnMediaTabRead); this port has no such read, so exactly that shape must fall back, and nothing
// else may.
func TestOwnMediaTabFallsBackOnNodesShapeOnly(t *testing.T) {
	serve := func(in InfiniteInput, viewer, keyUser *Viewer) error {
		// Index on with no feed service: a request that does not fall back on the shape stops here.
		d := &InfiniteDeps{Deps: &Deps{Model3Ds: model3dServed5, Config: Config{ImageIndexFeed: true}}}
		_, err := ServeInfinite(context.Background(), d, InfiniteRequest{Input: &in, Viewer: viewer, KeyUser: keyUser})
		return err
	}
	owner := &Viewer{ID: 5}
	cases := []struct {
		name    string
		in      InfiniteInput
		viewer  *Viewer
		keyUser *Viewer
		want    string
	}{
		{"owner, Newest", tab(SortNewest, nil), owner, nil, "infinite-own-media-tab"},
		{"owner, Oldest", tab(SortOldest, nil), owner, nil, "infinite-own-media-tab"},
		{"owner, Most Reactions", tab(SortMostReactions, nil), owner, nil, "index-feed-unconfigured"},
		{"another signed-in viewer, Newest", tab(SortNewest, nil), &Viewer{ID: 6}, nil, "index-feed-unconfigured"},
		{"signed out, Newest", tab(SortNewest, nil), nil, nil, "index-feed-unconfigured"},
		{"the owner's key (no owner view), Newest", tab(SortNewest, nil), nil, &Viewer{ID: 5}, "index-feed-unconfigured"},
		{"owner, by username only", tab(SortNewest, func(in *InfiniteInput) { in.UserID = 0; in.Username = "alice" }), owner, nil, "index-feed-unconfigured"},
	}
	for _, c := range cases {
		if got := fallback.Reason(serve(c.in, c.viewer, c.keyUser)); got != c.want {
			t.Errorf("%s: fallback %q, want %q", c.name, got, c.want)
		}
	}
}

// tab is a creator-scoped input in `sort`, then edit.
func tab(sort string, edit func(in *InfiniteInput)) InfiniteInput {
	var in InfiniteInput
	in.UserID = 5
	in.Sort = sort
	if edit != nil {
		edit(&in)
	}
	return in
}

// The owner's other reads keep their own path, as in Node: drafts, a hub, and every Postgres-path shape.
func TestOwnMediaTabLeavesOtherOwnReads(t *testing.T) {
	for name, in := range map[string]InfiniteInput{
		"drafts":            tab(SortNewest, func(in *InfiniteInput) { in.NotPublished = true }),
		"a hub":             tab(SortNewest, func(in *InfiniteInput) { in.HubID = 9 }),
		"the submit picker": tab(SortNewest, func(in *InfiniteInput) { in.PublishedOnly = true }),
		"requiringMeta":     tab(SortNewest, func(in *InfiniteInput) { in.RequiringMeta = true }),
		"a post":            tab(SortNewest, func(in *InfiniteInput) { in.PostID = 3 }),
	} {
		if in.ownMediaTab(5) {
			t.Errorf("%s: read as the own media tab", name)
		}
	}
	in := tab(SortNewest, nil)
	if !in.ownMediaTab(5) {
		t.Fatal("control: the plain own tab must read as the own media tab")
	}
}

// A narrowing filter sends the owner's read to the feed (twin: Node's ownMediaTabNarrowed).
func TestOwnMediaTabNarrowedByAFilter(t *testing.T) {
	for name, edit := range map[string]func(in *InfiniteInput){
		"baseModels":     func(in *InfiniteInput) { in.BaseModels = []string{"SDXL 1.0"} },
		"tools":          func(in *InfiniteInput) { in.Tools = []int{1} },
		"techniques":     func(in *InfiniteInput) { in.Techniques = []int{1} },
		"tags":           func(in *InfiniteInput) { in.Tags = []int{1} },
		"fromPlatform":   func(in *InfiniteInput) { in.FromPlatform = true },
		"include meta":   func(in *InfiniteInput) { in.WithMeta = true },
		"period":         func(in *InfiniteInput) { in.Period = "Week" },
		"modelVersionId": func(in *InfiniteInput) { in.ModelVersionID = 1 },
		"model3dId":      func(in *InfiniteInput) { in.Model3DID = 1 },
	} {
		if in := tab(SortNewest, edit); in.ownMediaTab(5) {
			t.Errorf("%s: read as the own media tab", name)
		}
	}
	for name, edit := range map[string]func(in *InfiniteInput){
		"types=[video] alone": func(in *InfiniteInput) { in.Types = []string{"video"} },
		"period AllTime":      func(in *InfiniteInput) { in.Period = "AllTime" },
		"generation":          func(in *InfiniteInput) { in.Generation = []string{"txt2img"} },
		"followed":            func(in *InfiniteInput) { in.Followed = true },
		"newCreators":         func(in *InfiniteInput) { in.NewCreators = true },
	} {
		if in := tab(SortNewest, edit); !in.ownMediaTab(5) {
			t.Errorf("control %s: must still read as the own media tab", name)
		}
	}
}

// --- FEED_GO_INFINITE_SERVE_OWN_MEDIA_TAB (InfinitePorts.OwnMediaTab) ---------------------------

var ownTabOn = InfinitePorts{OwnMediaTab: true}

// newOwnTabFixture is newInfFixture with the switch on (ServeInfinite reads InfiniteDeps.Ports).
func newOwnTabFixture(t *testing.T) *infFixture {
	f := newInfFixture(t)
	f.deps.Ports = ownTabOn
	return f
}

// ownTabRow is a page row as the owner media tab query returns it: the text cursor
// `CONCAT(i."sortAt", '|', i."id")`.
func ownTabRow(id int, cursor string) RawImage {
	r := infRow(id, 100)
	r.CursorID, r.CursorText = 0, cursor
	return r
}

// On, the owner's own tab is read from Postgres (never the feed) in sortAt order with
// ownerTabImageSql's visibility, and its next cursor is the look-ahead row's text cursor as returned.
// Red at the base: the shape fell back (infinite-own-media-tab) whatever the switch.
func TestServeOwnMediaTabNewest(t *testing.T) {
	f := newOwnTabFixture(t)
	f.rows = []RawImage{
		ownTabRow(31, "2026-12-20 10:00:05.5|31"),
		ownTabRow(29, "2026-12-20 10:00:04|29"),
		ownTabRow(30, "2026-12-20 10:00:04|28"), // the look-ahead row (its cursor is pinned as given)
	}
	m := map[string]any{"userId": num("5"), "sort": "Newest", "limit": num("2")}
	j, ans, err := serveInfWith(t, f, ownTabOn, m, InfiniteRequest{Cap: 1, Viewer: &Viewer{ID: 5}})
	if err != nil {
		t.Fatalf("owner, Newest: %v", err)
	}
	if len(f.feed.queries) != 0 || len(f.sql) != 1 {
		t.Fatalf("owner, Newest: feed %v, %d page queries; want Postgres only", f.feed.queries, len(f.sql))
	}
	sql := f.sql[0]
	for _, want := range []string{
		`ORDER BY i."sortAt" DESC, i."id" DESC`,
		`CONCAT(i."sortAt", '|', i."id") "cursorId"`,
		`i."needsReview" IS DISTINCT FROM 'csam'`,
		`OR i."ingestion" IN ($`,
	} {
		if !strings.Contains(sql, want) {
			t.Errorf("owner, Newest: SQL lacks %q:\n%s", want, sql)
		}
	}
	if strings.Contains(sql, `ORDER BY i."id" DESC`) || strings.Contains(sql, `(i."sortAt", i."id")`) {
		t.Errorf("owner, Newest, first page: id order or a cursor clause:\n%s", sql)
	}
	for _, st := range []string{"Pending", "Rescan", "Error"} {
		if !bindsArg(f.sqlArgs[0], st) {
			t.Errorf("owner, Newest: scan state %s not bound: %v", st, f.sqlArgs[0])
		}
	}
	if got := itemIDs(j); !reflect.DeepEqual(got, []float64{31, 29}) {
		t.Errorf("owner, Newest: items %v, want [31 29] in the query's order", got)
	}
	if j["nextCursor"] != "2026-12-20 10:00:04|28" || j["source"] != "db" || ans.Trivial {
		t.Errorf("owner, Newest: nextCursor %v source %v trivial %v, want the look-ahead's text, db", j["nextCursor"], j["source"], ans.Trivial)
	}
}

// Oldest pages forward (ASC, `>=`), and a cursor this route issued is read back as getRowCursor reads
// it: the instant at millisecond precision (".25" is 250 ms) and the id.
func TestServeOwnMediaTabOldestCursor(t *testing.T) {
	f := newOwnTabFixture(t)
	f.rows = []RawImage{ownTabRow(41, "2026-12-20 10:00:06|41")}
	m := map[string]any{"userId": num("5"), "sort": "Oldest", "limit": num("2"), "cursor": "2026-12-20 10:00:03.25|40"}
	j, _, err := serveInfWith(t, f, ownTabOn, m, InfiniteRequest{Cap: 1, Viewer: &Viewer{ID: 5}})
	if err != nil {
		t.Fatal(err)
	}
	if len(f.sql) != 1 || !strings.Contains(f.sql[0], `ORDER BY i."sortAt" ASC, i."id" ASC`) ||
		!regexp.MustCompile(`\(i\."sortAt", i\."id"\) >= \(\$\d+, \$\d+\)`).MatchString(f.sql[0]) {
		t.Fatalf("Oldest with a cursor: %v", f.sql)
	}
	at := time.Date(2026, 12, 20, 10, 0, 3, 250*int(time.Millisecond), time.UTC)
	if !bindsArg(f.sqlArgs[0], at) || !bindsArg(f.sqlArgs[0], 40) {
		t.Fatalf("Oldest with a cursor: args %v, want %v and 40 bound", f.sqlArgs[0], at)
	}
	if got := itemIDs(j); !reflect.DeepEqual(got, []float64{41}) || j["nextCursor"] != nil {
		t.Fatalf("last page: items %v nextCursor %v, want [41] and none", got, j["nextCursor"])
	}
}

// Only the owner's own Newest/Oldest tab takes the port; another viewer, signed out, the owner's key
// and every other sort keep the feed path (no own-tab SQL), the switch on.
func TestServeOwnMediaTabOnlyTheOwner(t *testing.T) {
	for name, c := range map[string]struct {
		viewer, keyUser *Viewer
		sort            string
	}{
		"another viewer":        {viewer: &Viewer{ID: 6}, sort: "Newest"},
		"signed out":            {sort: "Newest"},
		"the owner's key":       {keyUser: &Viewer{ID: 5}, sort: "Newest"},
		"owner, Most Reactions": {viewer: &Viewer{ID: 5}, sort: "Most Reactions"},
	} {
		f := newOwnTabFixture(t)
		m := map[string]any{"userId": num("5"), "sort": c.sort, "limit": num("2")}
		_, _, err := serveInfWith(t, f, ownTabOn, m, InfiniteRequest{Cap: 1, Viewer: c.viewer, KeyUser: c.keyUser})
		if fallback.Reason(err) == ReasonOwnMediaTab || len(f.feed.queries) != 1 {
			t.Errorf("%s: err %v, feed queries %v; want the feed path", name, err, f.feed.queries)
		}
		for _, sql := range f.sql {
			if strings.Contains(sql, `i."sortAt" DESC`) || strings.Contains(sql, `IS DISTINCT FROM 'csam'`) {
				t.Errorf("%s: own-tab SQL:\n%s", name, sql)
			}
		}
	}
}

// The sub-shapes and cursors this port does not read stay the fallback, before any query.
func TestServeOwnMediaTabUnportedStillFallsBack(t *testing.T) {
	for name, extra := range map[string]map[string]any{
		"pending":               {"pending": true},
		"prioritizedUserIds":    {"prioritizedUserIds": []any{num("5")}},
		"a numeric cursor":      {"cursor": num("12345")},
		"a digit-string cursor": {"cursor": "12345"},
		"a feed cursor":         {"cursor": "feed:1:2"},
		"a T separator":         {"cursor": "2026-12-20T10:00:00|5"},
		"a zone":                {"cursor": "2026-12-20 10:00:00+00|5"},
		"micro fraction":        {"cursor": "2026-12-20 10:00:00.1234|5"},
		"month 13":              {"cursor": "2026-13-01 00:00:00|5"},
		"Feb 30":                {"cursor": "2026-02-30 00:00:00|5"},
		"id 0":                  {"cursor": "2026-12-20 10:00:00|0"},
		"id past int4":          {"cursor": "2026-12-20 10:00:00|2147483648"},
		"a year before 1970":    {"cursor": "0099-12-20 10:00:00|5"},
		"three fields":          {"cursor": "2026-12-20 10:00:00|5|6"},
	} {
		f := newOwnTabFixture(t)
		m := map[string]any{"userId": num("5"), "sort": "Newest", "limit": num("2")}
		for k, v := range extra {
			m[k] = v
		}
		in, err := ParseInfiniteWith(m, ownTabOn)
		if err != nil {
			t.Fatalf("%s: parse: %v", name, err)
		}
		_, err = ServeInfinite(context.Background(), f.deps, InfiniteRequest{Input: in, Cap: 1, Viewer: &Viewer{ID: 5}})
		if fallback.Reason(err) != ReasonOwnMediaTab || len(f.sql) != 0 || len(f.feed.queries) != 0 {
			t.Errorf("%s: err %v, %d queries, feed %v; want %s before any read", name, err, len(f.sql), f.feed.queries, ReasonOwnMediaTab)
		}
	}
	// Control: the same request with no cursor is served.
	f := newOwnTabFixture(t)
	f.rows = []RawImage{ownTabRow(31, "2026-12-20 10:00:05|31")}
	if _, _, err := serveInfWith(t, f, ownTabOn, map[string]any{"userId": num("5"), "sort": "Newest", "limit": num("2")},
		InfiniteRequest{Cap: 1, Viewer: &Viewer{ID: 5}}); err != nil || len(f.sql) != 1 {
		t.Fatalf("control: err %v, %d queries", err, len(f.sql))
	}
}

// parseOwnTabCursor reads exactly the text Postgres returns for CONCAT(timestamp(3), '|', int).
func TestParseOwnTabCursor(t *testing.T) {
	ms := int(time.Millisecond)
	for text, want := range map[string]*OwnTabCursor{
		"2026-12-20 10:00:05|31":         {SortAt: time.Date(2026, 12, 20, 10, 0, 5, 0, time.UTC), ID: 31},
		"2026-12-20 10:00:05.5|31":       {SortAt: time.Date(2026, 12, 20, 10, 0, 5, 500*ms, time.UTC), ID: 31},
		"2026-12-20 10:00:05.25|31":      {SortAt: time.Date(2026, 12, 20, 10, 0, 5, 250*ms, time.UTC), ID: 31},
		"2026-12-20 10:00:05.007|31":     {SortAt: time.Date(2026, 12, 20, 10, 0, 5, 7*ms, time.UTC), ID: 31},
		"2024-02-29 23:59:59.999|7":      {SortAt: time.Date(2024, 2, 29, 23, 59, 59, 999*ms, time.UTC), ID: 7},
		"2026-12-20 10:00:05|2147483647": {SortAt: time.Date(2026, 12, 20, 10, 0, 5, 0, time.UTC), ID: 2147483647},
	} {
		got, ok := parseOwnTabCursor(&Input{CursorText: text})
		if !ok || !reflect.DeepEqual(got, want) {
			t.Errorf("%q = %+v, %v; want %+v", text, got, ok, want)
		}
	}
	if got, ok := parseOwnTabCursor(&Input{}); !ok || got != nil {
		t.Errorf("no cursor = %+v, %v; want nil, ok", got, ok)
	}
	if _, ok := parseOwnTabCursor(&Input{Cursor: 5}); ok {
		t.Error("a numeric cursor read as ok")
	}
}

// Build's own-tab query: ownerTabImageSql in place of the plain gates, sortAt bounds for `jumpTo`,
// and nothing of it without OwnTab (the control).
func TestBuildOwnTab(t *testing.T) {
	base := ImagesQuery{Limit: 2, Sort: SortNewest, BrowsingLevel: 1, ViewerID: 5, TargetUserID: 5}
	plain := base.Build()
	if strings.Contains(plain.SQL, `i."sortAt" DESC`) || strings.Contains(plain.SQL, `IS DISTINCT FROM 'csam'`) || plain.TextCursor ||
		!strings.Contains(plain.SQL, `AND i."needsReview" IS NULL AND i."acceptableMinor" = FALSE`) {
		t.Fatalf("control (OwnTab off): want the plain gates and id order:\n%s", plain.SQL)
	}
	own := base
	own.OwnTab = true
	b := own.Build()
	if !b.TextCursor || b.CacheTTL != 0 || b.PersonalizedViewerID != 5 {
		t.Fatalf("own tab: TextCursor %v CacheTTL %v PersonalizedViewerID %d", b.TextCursor, b.CacheTTL, b.PersonalizedViewerID)
	}
	if strings.Contains(b.SQL, `AND i."needsReview" IS NULL AND i."acceptableMinor" = FALSE AND (i."nsfwLevel"`) {
		t.Fatalf("own tab: the plain gates are still there:\n%s", b.SQL)
	}
	// ownerTabImageSql, whole, as Node writes it (binds renumbered, imageReviewedSql inlined).
	a := &sqlArgs{}
	got := ownerTabSQL(a, 5, 1)
	want := `((i."needsReview" IS NULL AND i."acceptableMinor" = FALSE
      AND (i."nsfwLevel" & $1) != 0 AND i."nsfwLevel" != 0 AND ` + hydrate.ImageReviewedSQL("i") + `)
    OR ((i."userId" = $2 AND i."needsReview" IS DISTINCT FROM 'csam')
      AND ((i."nsfwLevel" & $3) != 0 OR i."nsfwLevel" = 0)
      AND (` + hydrate.ImageReviewedSQL("i") + ` OR i."ingestion" IN ($4::"ImageIngestionStatus", $5::"ImageIngestionStatus", $6::"ImageIngestionStatus"))))`
	if got != want || !reflect.DeepEqual(a.args, []any{1, 5, 1, "Pending", "Rescan", "Error"}) {
		t.Fatalf("ownerTabSQL =\n%s\nargs %v\nwant\n%s", got, a.args, want)
	}
	// The built page carries that clause whole (binds renumbered to $N on both sides): its owner arm,
	// the csam exclusion and the scan-state list included, which the plain gates do not hold.
	binds := regexp.MustCompile(`\$\d+`)
	if !strings.Contains(binds.ReplaceAllString(b.SQL, "$$N"), binds.ReplaceAllString(want, "$$N")) {
		t.Fatalf("own tab: ownerTabImageSql missing:\n%s", b.SQL)
	}

	// jumpTo: Newest bounds sortAt below the month's end, Oldest from its start; no edge-id subquery.
	for sort, wantClause := range map[string]string{SortNewest: `i."sortAt" < $`, SortOldest: `i."sortAt" >= $`} {
		j := own
		j.Sort, j.JumpTo = sort, "2026-11"
		b := j.Build()
		if !strings.Contains(b.SQL, wantClause) || strings.Contains(b.SQL, `SELECT j.id FROM "Image" j`) {
			t.Errorf("%s jumpTo: want %q and no edge-id subquery:\n%s", sort, wantClause, b.SQL)
		}
		bound := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
		if sort == SortOldest {
			bound = time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
		}
		if !bindsArg(b.Args, bound) {
			t.Errorf("%s jumpTo: args %v, want %v", sort, b.Args, bound)
		}
	}
	// A numeric Cursor is never read on the own tab (the caller zeroes it; the row cursor pages).
	c := own
	c.Cursor, c.OwnTabCursor = 99, &OwnTabCursor{SortAt: time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC), ID: 7}
	b = c.Build()
	if strings.Contains(b.SQL, `((CONCAT(`) || !strings.Contains(b.SQL, `(i."sortAt", i."id") <= ($`) {
		t.Fatalf("own tab cursor:\n%s", b.SQL)
	}
}
