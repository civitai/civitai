package v1models

import (
	"context"
	"encoding/json"
	"reflect"
	"slices"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// A favorites list sorted Recently Added on GET /api/v1/models (FEED_GO_V1_MODELS_SERVE_OWN_LIST_RECENT;
// DESIGN.md §16.16). Node (src/server/services/model.service.ts getModelsRaw): with a collectionId the
// :657 refusal does not fire; :1211-1215 JOINs "CollectionItem" ci instead of the EXISTS (:1217-1225);
// :1254 orders by `ci."id" DESC` alone; :1262-1268 getCursorClauses over that one field is the inclusive
// `((ci."id" <= $n))` pushed into the AND list; :1418 selects `ci."id" as "cursorId"`; :1524-1530 the
// popped lookahead row's cursorId (an int4, a number to node-postgres) is metadata.nextCursor
// (src/pages/api/v1/models/index.ts:217-218). Every expected fragment, argument and body is a literal.

// tailAfterCursorID is the normalized statement after its select list: FROM through LIMIT.
func tailAfterCursorID(t *testing.T, text string) string {
	t.Helper()
	_, after, ok := strings.Cut(NormalizeSQL(text), `ci."id" as "cursorId" `)
	if !ok {
		t.Fatalf("the cursorId is not ci.\"id\": %s", NormalizeSQL(text))
	}
	return after
}

func TestRawQueryFavoritesRecentlyAdded(t *testing.T) {
	base := RawInput{IncludeWithheld: true, Archived: true, Sort: SortRecentlyAdded, BrowsingLevel: 1, ViewerID: 42, Take: 2,
		CollectionID: 77, CollectionViewerID: 42}

	// With a cursor: the join (its own args first, as the FROM binds before the WHERE), the inclusive
	// single-field cursor, the item id order.
	in := base
	in.Cursor = "5003"
	text, args, err := RawQuery(&in)
	if err != nil {
		t.Fatal(err)
	}
	const tail = `FROM "ModelMetric" mm JOIN "Model" m ON m."id" = mm."modelId" JOIN "CollectionItem" ci ON ci."modelId" = mm."modelId" AND ci."collectionId" = $1 AND (ci."status" = $2::"CollectionItemStatus" OR (ci."status" = $3::"CollectionItemStatus" AND ci."addedById" = $4)) WHERE mm."status" = $5::"ModelStatus" AND mm."availability" != 'Private'::"Availability" AND ((ci."id" <= $6)) AND (mm."nsfwLevel" & $7) != 0 ORDER BY ci."id" DESC LIMIT $8`
	if got := tailAfterCursorID(t, text); got != tail {
		t.Fatalf("statement\n got %s\nwant %s", got, tail)
	}
	if want := []any{77, "ACCEPTED", "REVIEW", 42, "Published", 5003, 1, 3}; !reflect.DeepEqual(args, want) {
		t.Fatalf("args %#v, want %#v", args, want)
	}
	// Node's own whitespace: fromAndJoin's `\n      ${rangedJoin}\n      ${collectionJoin}` (no ranged
	// join), then the join's lines and its trailing empty collectionTagId line.
	const raw = "JOIN \"Model\" m ON m.\"id\" = mm.\"modelId\"\n      \n      JOIN \"CollectionItem\" ci ON ci.\"modelId\" = mm.\"modelId\"\n        AND ci.\"collectionId\" = $1\n        AND (ci.\"status\" = $2::\"CollectionItemStatus\" OR (ci.\"status\" = $3::\"CollectionItemStatus\" AND ci.\"addedById\" = $4))\n        \n    WHERE\n      "
	if !strings.Contains(text, raw) {
		t.Fatalf("the join's text is not Node's:\n%q", text)
	}
	if strings.Contains(text, `EXISTS (`) {
		t.Fatalf("a Recently Added collection keeps the EXISTS:\n%s", NormalizeSQL(text))
	}

	// No cursor: no cursor clause.
	text, args, err = RawQuery(&base)
	if err != nil {
		t.Fatal(err)
	}
	const noCursor = `FROM "ModelMetric" mm JOIN "Model" m ON m."id" = mm."modelId" JOIN "CollectionItem" ci ON ci."modelId" = mm."modelId" AND ci."collectionId" = $1 AND (ci."status" = $2::"CollectionItemStatus" OR (ci."status" = $3::"CollectionItemStatus" AND ci."addedById" = $4)) WHERE mm."status" = $5::"ModelStatus" AND mm."availability" != 'Private'::"Availability" AND (mm."nsfwLevel" & $6) != 0 ORDER BY ci."id" DESC LIMIT $7`
	if got := tailAfterCursorID(t, text); got != noCursor {
		t.Fatalf("no cursor\n got %s\nwant %s", got, noCursor)
	}
	if want := []any{77, "ACCEPTED", "REVIEW", 42, "Published", 1, 3}; !reflect.DeepEqual(args, want) {
		t.Fatalf("no cursor args %#v, want %#v", args, want)
	}

	// One base model with the base-model metrics: the join still reads mm (ModelMetric is joined on
	// that path too), after the base model's own joins.
	bm := base
	bm.BaseModels, bm.BaseModelMetrics = []string{"SDXL 1.0"}, true
	text, args, err = RawQuery(&bm)
	if err != nil {
		t.Fatal(err)
	}
	const bmTail = `FROM "ModelBaseModelMetric" mbm JOIN "Model" m ON m."id" = mbm."modelId" JOIN "ModelMetric" mm ON mm."modelId" = mbm."modelId" JOIN "CollectionItem" ci ON ci."modelId" = mm."modelId" AND ci."collectionId" = $1 AND (ci."status" = $2::"CollectionItemStatus" OR (ci."status" = $3::"CollectionItemStatus" AND ci."addedById" = $4)) WHERE mbm."baseModel" = $5 AND mbm."status" = $6::"ModelStatus" AND mbm."availability" != 'Private'::"Availability" AND (mbm."nsfwLevel" & $7) != 0 ORDER BY ci."id" DESC LIMIT $8`
	if got := tailAfterCursorID(t, text); got != bmTail {
		t.Fatalf("one base model\n got %s\nwant %s", got, bmTail)
	}
	if want := []any{77, "ACCEPTED", "REVIEW", 42, "SDXL 1.0", "Published", 1, 3}; !reflect.DeepEqual(args, want) {
		t.Fatalf("one base model args %#v, want %#v", args, want)
	}

	// The cursor as parseCursor reads one token: parseInt's leading digits, 0 included; a negative
	// number is its 400; a date (its date branch, bound against the int item id: Postgres refuses it,
	// Node's 500) and a strict ISO string (keysetCursorSchema's Date, the same) are not ported.
	for _, c := range []struct {
		cursor string
		reason string
		arg    any
	}{
		{"0", "", 0},
		{"12abc", "", 12},
		{"2147483647", "", 2147483647},
		{"-5", "v1-models-cursor", nil},
		{"2147483648", "v1-models-cursor", nil},
		{"2026-01-02 03:04:05", "v1-models-cursor", nil},
		{"2026-01-02T03:04:05.000Z", "v1-models-cursor", nil},
		{"x", "v1-models-cursor", nil},
	} {
		in := base
		in.Cursor = c.cursor
		_, args, err := RawQuery(&in)
		if reason(err) != c.reason {
			t.Errorf("cursor %q: reason %q (%v), want %q", c.cursor, reason(err), err, c.reason)
			continue
		}
		if c.reason == "" && (len(args) != 8 || args[5] != c.arg) {
			t.Errorf("cursor %q: args %#v, want %#v bound sixth", c.cursor, args, c.arg)
		}
	}

	// Every other sort over the same collection keeps the EXISTS and its own order (invariant guard).
	hr := base
	hr.Sort = SortHighestRated
	text, _, err = RawQuery(&hr)
	if err != nil {
		t.Fatal(err)
	}
	if n := NormalizeSQL(text); strings.Contains(n, `JOIN "CollectionItem"`) || !strings.Contains(n, `EXISTS ( SELECT 1 FROM "CollectionItem" ci`) ||
		!strings.HasSuffix(n, `ORDER BY mm."thumbsUpCount" DESC, mm."downloadCount" DESC, mm."modelId" LIMIT $7`) {
		t.Fatalf("Highest Rated over a collection:\n%s", n)
	}
}

// The switch: off, a Recently Added favorites list is handed back before any read (as before); on, the
// favorites collection is read as for any other sort.
func TestReadOwnListsRecentlyAddedSwitch(t *testing.T) {
	viewer := &ListViewer{ID: 42, Username: "viewer-a"}
	in := &ListInput{Favorites: true, Sort: SortRecentlyAdded}
	for _, c := range []struct {
		on     bool
		reason string
		want   ownLists
		calls  int
	}{
		{false, "v1-models-own-list-favorites-recently-added", ownLists{}, 0},
		{true, "", ownLists{collectionID: 12, viewerID: 42}, 2},
	} {
		db := ownListDB{bookmarks: [][]any{{11, "Article"}, {12, "Model"}}, owner: []any{42}}.db()
		d := &Deps{DB: db, Config: Config{ServeOwnListRecent: c.on}}
		got, err := d.readOwnLists(context.Background(), in, viewer)
		if reason(err) != c.reason {
			t.Fatalf("on=%v: reason %q (%v), want %q", c.on, reason(err), err, c.reason)
		}
		if !reflect.DeepEqual(got, c.want) || len(db.Calls) != c.calls {
			t.Fatalf("on=%v: %+v after %d reads, want %+v after %d", c.on, got, len(db.Calls), c.want, c.calls)
		}
	}
}

// The cursor column: an int item id is kept as its decimal text, and written back as a number for
// Recently Added only; every other sort's cursor is the CONCAT's text, written as a string.
func TestRecentlyAddedNextCursor(t *testing.T) {
	for _, c := range []struct {
		col  any
		want *string
	}{
		{int32(9002), strp("9002")},
		{int64(9002), strp("9002")},
		{"1|1|5001", strp("1|1|5001")},
		{[]byte("1|1|5001"), strp("1|1|5001")},
		{nil, nil},
	} {
		if got := cursorIDOf(c.col); !reflect.DeepEqual(got, c.want) {
			t.Errorf("cursorIDOf(%#v) = %v, want %v", c.col, got, c.want)
		}
	}
	if v := nextCursorValue(SortRecentlyAdded, "9002"); v != int64(9002) {
		t.Errorf("Recently Added: %#v, want int64(9002)", v)
	}
	if v := nextCursorValue(SortNewest, "9002"); v != "9002" {
		t.Errorf("Newest: %#v, want the string", v)
	}
	ans := listAnswer(&ListInput{Sort: SortRecentlyAdded, Query: []feed.QueryParam{{Key: "favorites", Values: []string{"true"}}}}, nil, "9002", "https://o.test", "/api/v1/models")
	if body, _ := superjson.Plain(ans.Body); string(body) != `{"items":[],"metadata":{"nextCursor":9002,"nextPage":"https://o.test/api/v1/models?favorites=true&cursor=9002"}}` {
		t.Errorf("body %s", body)
	}
}

func strp(s string) *string { return &s }

// End to end through ServeList: a signed-in viewer's favorites list sorted Recently Added reads the
// bookmark collection, runs the joined statement, and answers the page with the lookahead row's item id
// as a numeric nextCursor; the next page binds it. Off, it is handed back before any statement.
func TestServeListFavoritesRecentlyAdded(t *testing.T) {
	const query = "favorites=true&sort=Recently%20Added&limit=1"
	run := func(t *testing.T, on bool, q string) (*Answer, *[]string, *[][]any, error) {
		t.Helper()
		w := newTestWorld()
		d := w.deps(t)
		d.Config.AnswerSortRecentlyAdded, d.Config.ServeOwnListRecent = true, on
		var stmts []string
		var stmtArgs [][]any
		first := w.modelRow
		second := map[string]any{}
		for k, v := range first {
			second[k] = v
		}
		first["cursorId"], second["id"], second["cursorId"] = int32(9003), int32(5002), int32(9002)
		cols := make([]string, 0, len(first))
		for k := range first {
			cols = append(cols, k)
		}
		slices.Sort(cols)
		row := func(m map[string]any) []any {
			out := make([]any, len(cols))
			for i, c := range cols {
				out[i] = m[c]
			}
			return out
		}
		w.db.Routes = append([]testkit.Route{
			{Match: `FROM "Collection" WHERE "userId" = $1 AND "mode" = 'Bookmark'::"CollectionMode"`, Rows: func([]any) (*testkit.Rows, error) {
				return testkit.NewRows([]string{"id", "type"}, []any{11, "Article"}, []any{12, "Model"}), nil
			}},
			{Match: `FROM "Collection" c WHERE c.id = $1`, Rows: func([]any) (*testkit.Rows, error) {
				return testkit.NewRows([]string{"userId"}, []any{42}), nil
			}},
			{Match: `as "cursorId"`, SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
				stmts, stmtArgs = append(stmts, sql), append(stmtArgs, args)
				return testkit.NewRows(cols, row(first), row(second)), nil
			}},
		}, w.db.Routes...)
		ans, err := ServeList(context.Background(), d, d.Sources, ListRequest{Query: q, Path: "/api/v1/models",
			Host: "site.example.test", Viewer: &ListViewer{ID: 42, Username: "viewer-a"}, OwnList: true, Serving: true})
		return ans, &stmts, &stmtArgs, err
	}

	ans, stmts, args, err := run(t, true, query)
	if err != nil {
		t.Fatalf("on: %v (%s)", err, reason(err))
	}
	body, _ := superjson.Plain(ans.Body)
	const meta = `"metadata":{"nextCursor":9002,"nextPage":"https://site.example.test/api/v1/models?favorites=true&sort=Recently%20Added&limit=1&cursor=9002"}`
	if !strings.Contains(string(body), meta) {
		t.Fatalf("body lacks %s:\n%s", meta, body)
	}
	var page struct {
		Items []struct {
			ID int `json:"id"`
		} `json:"items"`
	}
	if err := json.Unmarshal(body, &page); err != nil || len(page.Items) != 1 || page.Items[0].ID != 5001 {
		t.Fatalf("items %+v (%v), want model 5001 alone (the lookahead row 5002 popped)", page.Items, err)
	}
	if len(*stmts) != 1 {
		t.Fatalf("%d model statements, want 1", len(*stmts))
	}
	n := NormalizeSQL((*stmts)[0])
	if !strings.Contains(n, `JOIN "CollectionItem" ci ON ci."modelId" = mm."modelId" AND ci."collectionId" = $1 AND (ci."status" = $2::"CollectionItemStatus" OR (ci."status" = $3::"CollectionItemStatus" AND ci."addedById" = $4)) WHERE`) ||
		!strings.Contains(n, `ORDER BY ci."id" DESC LIMIT $`) || strings.Contains(n, `<= $`) {
		t.Fatalf("first page statement:\n%s", n)
	}
	a := (*args)[0]
	if !reflect.DeepEqual(a[:4], []any{12, "ACCEPTED", "REVIEW", 42}) || a[len(a)-1] != 2 {
		t.Fatalf("first page args %#v, want the collection 12, the viewer 42 and LIMIT 2", a)
	}

	// The next page: the cursor the first page handed out, bound as the item id.
	_, stmts, args, err = run(t, true, query+"&cursor=9002")
	if err != nil {
		t.Fatalf("next page: %v (%s)", err, reason(err))
	}
	if n := NormalizeSQL((*stmts)[0]); !strings.Contains(n, `AND ((ci."id" <= $`) {
		t.Fatalf("next page statement has no cursor clause:\n%s", n)
	}
	if !slices.Contains((*args)[0], any(9002)) {
		t.Fatalf("next page args %#v lack 9002", (*args)[0])
	}

	// Off: today's hand-back, before any statement.
	_, stmts, _, err = run(t, false, query)
	if reason(err) != "v1-models-own-list-favorites-recently-added" || len(*stmts) != 0 {
		t.Fatalf("off: %q after %d statements, want the hand-back before any", reason(err), len(*stmts))
	}
	// Recently Added with no favorites list is still getModelsRaw's 400, switch on or off.
	_, stmts, _, err = run(t, true, "sort=Recently%20Added&limit=1")
	if reason(err) != "v1-models-sort" || len(*stmts) != 0 {
		t.Fatalf("no favorites: %q after %d statements, want the 400's v1-models-sort", reason(err), len(*stmts))
	}
}
