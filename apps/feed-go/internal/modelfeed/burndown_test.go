package modelfeed

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"sync"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The four model.getAll shapes ported behind their own switches: a text `query` (Ports.Query),
// `hidden` (Ports.Hidden), the Recently Added sort beside a collection (Ports.RecentlyAdded) and a
// gallery-settings miss on the showcase hold (Config.ServeGallerySettingsMiss). Off, each is the
// fallback it always was; on, the expectations below are transcribed from the Node code each names
// (src/server/services/model.service.ts unless said otherwise).

// --- switches off: the old reasons ---

func TestBurnDownSwitchesOffFallBackAsBefore(t *testing.T) {
	everyOtherPort := Ports{IDs: true, Followed: true, HidePaid: true, NewCreators: true, PublishedRange: true}
	for raw, want := range map[string]string{
		`{"json":{"query":"cat girl"}}`:                                              "input-query",
		`{"json":{"hidden":true}}`:                                                   "input-hidden",
		`{"json":{"hidden":"true"}}`:                                                 "input-hidden",
		`{"json":{"hidden":1}}`:                                                      "input-hidden",
		`{"json":{"sort":"Recently Added"}}`:                                         "model-sort-recently-added",
		`{"json":{"sort":"Recently Added","collectionId":41}}`:                       "model-sort-recently-added",
		`{"json":{"sort":"Recently Added","collectionId":41,"cursor":8999}}`:         "model-cursor",
		`{"json":{"sort":"Recently Added","collectionId":41,"cursor":"8999"}}`:       "model-sort-recently-added",
		`{"json":{"sort":"Highest Rated","collectionId":41,"cursor":8999}}`:          "model-cursor",
		`{"json":{"query":"cat girl","hidden":true,"sort":"Recently Added"}}`:        "input-query",
		`{"json":{"hidden":true,"sort":"Recently Added","collectionId":41}}`:         "input-hidden",
		`{"json":{"pending":true}}`:                                                  "input-pending",
		`{"json":{"pending":true,"query":"x"}}`:                                      "input-query",
		`{"json":{"sort":"Recently Added","collectionId":41,"browsingLevel":"x"}}`:   "model-sort-recently-added",
		`{"json":{"query":"cat girl","sort":"Recently Added","collectionId":41}}`:    "input-query",
		`{"json":{"hidden":true,"query":"cat girl","sort":"Recently Added"}}`:        "input-query",
		`{"json":{"hidden":"maybe"}}`:                                                "input-hidden",
		`{"json":{"sort":"Recently Added","collectionId":41,"cursor":"2026-01-01"}}`: "model-sort-recently-added",
	} {
		for _, p := range []Ports{{}, everyOtherPort} {
			if _, err := parseWith(t, raw, p); fallback.Reason(err) != want {
				t.Errorf("off %+v, %s: %v (%q), want %s", p, raw, err, fallback.Reason(err), want)
			}
		}
	}
	// Positive control: the same harness parses a shape it serves.
	if _, err := parseWith(t, `{"json":{"sort":"Highest Rated"}}`, Ports{}); err != nil {
		t.Fatalf("control: %v", err)
	}
}

// `pending` stays a fallback with these switches on: only its own (Ports.Pending, pending_test.go)
// computes it.
func TestBurnDownPendingStillFallsBack(t *testing.T) {
	on := Ports{Query: true, Hidden: true, RecentlyAdded: true}
	for _, raw := range []string{`{"json":{"pending":true}}`, `{"json":{"pending":true,"hidden":true}}`} {
		if _, err := parseWith(t, raw, on); fallback.Reason(err) != "input-pending" {
			t.Errorf("%s: %v (%q), want input-pending", raw, err, fallback.Reason(err))
		}
	}
}

// --- parsing with the switches on ---

// `query: z.string().optional()` (src/server/schema/model.schema.ts:77): a string is the query (""
// is no search: getModelsRaw's `if (query && …)`, model.service.ts:715); null or another type is the
// schema's 400. A U+FFFD (a lone surrogate the decoder replaced) falls back.
func TestPortQueryParse(t *testing.T) {
	for raw, want := range map[string]string{
		`{"json":{"query":"cat girl"}}`: "cat girl",
		`{"json":{"query":" "}}`:        " ",
		`{"json":{"query":""}}`:         "",
		`{"json":{}}`:                   "",
	} {
		in, err := parseWith(t, raw, Ports{Query: true})
		if err != nil {
			t.Fatalf("on, %s: %v (%q)", raw, err, fallback.Reason(err))
		}
		if in.Query != want {
			t.Errorf("on, %s: Query %q, want %q", raw, in.Query, want)
		}
	}
	for raw, want := range map[string]string{
		`{"json":{"query":null}}`:            "input-invalid",
		`{"json":{"query":7}}`:               "input-invalid",
		`{"json":{"query":["cat"]}}`:         "input-invalid",
		`{"json":{"query":"a\ud800b"}}`:      "input-query",
		`{"json":{"query":"a�b"}}`:           "input-query",
		`{"json":{"query":"x","limit":101}}`: "input-invalid",
	} {
		if _, err := parseWith(t, raw, Ports{Query: true}); fallback.Reason(err) != want {
			t.Errorf("on, %s: %v (%q), want %s", raw, err, fallback.Reason(err), want)
		}
	}
}

// `hidden: booleanString().optional().default(false)` (model.schema.ts:121).
func TestPortHiddenParse(t *testing.T) {
	for raw, want := range map[string]bool{
		`{"json":{"hidden":true}}`:    true,
		`{"json":{"hidden":"true"}}`:  true,
		`{"json":{"hidden":1}}`:       true,
		`{"json":{"hidden":false}}`:   false,
		`{"json":{"hidden":"false"}}`: false,
		`{"json":{"hidden":null}}`:    false,
		`{"json":{}}`:                 false,
	} {
		in, err := parseWith(t, raw, Ports{Hidden: true})
		if err != nil {
			t.Fatalf("on, %s: %v (%q)", raw, err, fallback.Reason(err))
		}
		if in.Hidden != want {
			t.Errorf("on, %s: Hidden %v, want %v", raw, in.Hidden, want)
		}
	}
	if _, err := parseWith(t, `{"json":{"hidden":"maybe"}}`, Ports{Hidden: true}); fallback.Reason(err) != "input-invalid" {
		t.Fatalf("hidden maybe: %v, want input-invalid", err)
	}
}

// Recently Added on: beside a collection it is parsed (getModelsRaw's throw, model.service.ts:646,
// needs `!input.collectionId`); without one it stays the fallback (Node's BAD_REQUEST, whose bytes
// this port does not write). A JSON number cursor is keysetCursorSchema's number member
// (src/server/schema/base.schema.ts:178, an int4 integer from CURSOR_MIN 0) read by parseCursor's
// scalar branch (src/server/utils/pagination-helpers.ts:146, one field only); 0 is no cursor
// (getCursorClauses' `if (!cursor)`, pagination-helpers.ts:355).
func TestPortRecentlyAddedParse(t *testing.T) {
	on := Ports{RecentlyAdded: true}
	for raw, want := range map[string]struct {
		collection, tag int
		cursor          string
	}{
		`{"json":{"sort":"Recently Added","collectionId":41}}`:                      {41, 0, ""},
		`{"json":{"sort":"Recently Added","collectionId":41,"collectionTagId":88}}`: {41, 88, ""},
		`{"json":{"sort":"Recently Added","collectionId":41,"cursor":8999}}`:        {41, 0, "8999"},
		`{"json":{"sort":"Recently Added","collectionId":41,"cursor":"8999"}}`:      {41, 0, "8999"},
		`{"json":{"sort":"Recently Added","collectionId":41,"cursor":0}}`:           {41, 0, ""},
		`{"json":{"sort":"Recently Added","collectionId":41,"cursor":2147483647}}`:  {41, 0, "2147483647"},
		`{"json":{"sort":"Recently Added","collectionId":41,"cursor":"0"}}`:         {41, 0, "0"},
	} {
		in, err := parseWith(t, raw, on)
		if err != nil {
			t.Fatalf("on, %s: %v (%q)", raw, err, fallback.Reason(err))
		}
		if in.Sort != SortRecentlyAdded || in.CollectionID != want.collection || in.CollectionTagID != want.tag || in.Cursor != want.cursor {
			t.Errorf("on, %s: sort %q collection %d tag %d cursor %q, want Recently Added %d %d %q",
				raw, in.Sort, in.CollectionID, in.CollectionTagID, in.Cursor, want.collection, want.tag, want.cursor)
		}
	}
	for raw, want := range map[string]string{
		`{"json":{"sort":"Recently Added"}}`:                                       "model-sort-recently-added",
		`{"json":{"sort":"Recently Added","collectionId":0}}`:                      "model-sort-recently-added",
		`{"json":{"sort":"Recently Added","collectionTagId":88}}`:                  "model-sort-recently-added",
		`{"json":{"sort":"Recently Added","cursor":8999}}`:                         "model-sort-recently-added",
		`{"json":{"sort":"Recently Added","limit":101}}`:                           "input-invalid", // zod first
		`{"json":{"sort":"Recently Added","collectionId":41,"cursor":-1}}`:         "model-cursor",
		`{"json":{"sort":"Recently Added","collectionId":41,"cursor":2147483648}}`: "model-cursor",
		`{"json":{"sort":"Recently Added","collectionId":41,"cursor":1.5}}`:        "model-cursor",
		`{"json":{"sort":"Recently Added","collectionId":41,"cursor":true}}`:       "model-cursor",
		// A number cursor for a multi-field sort is parseCursor's 400 (pagination-helpers.ts:166).
		`{"json":{"sort":"Highest Rated","collectionId":41,"cursor":8999}}`: "model-cursor",
		`{"json":{"collectionId":41,"cursor":8999}}`:                        "model-cursor",
	} {
		if _, err := parseWith(t, raw, on); fallback.Reason(err) != want {
			t.Errorf("on, %s: %v (%q), want %s", raw, err, fallback.Reason(err), want)
		}
	}
}

// getPersonalLeadIdsForFeed (src/server/controllers/model.controller.ts:722, :728): a truthy `query`
// or `hidden` gives no lead.
func TestPersonalHotLeadEligibleQueryHidden(t *testing.T) {
	on := Ports{Query: true, Hidden: true}
	for raw, want := range map[string]bool{
		`{"json":{"sort":"Hot"}}`:                  true,
		`{"json":{"sort":"Hot","query":"cat"}}`:    false,
		`{"json":{"sort":"Hot","query":""}}`:       true,
		`{"json":{"sort":"Hot","hidden":true}}`:    false,
		`{"json":{"sort":"Hot","hidden":"false"}}`: true,
	} {
		in, err := parseWith(t, raw, on)
		if err != nil {
			t.Fatalf("%s: %v", raw, err)
		}
		if got := in.PersonalHotLeadEligible(); got != want {
			t.Errorf("%s: eligible %v, want %v", raw, got, want)
		}
	}
}

// --- the page query ---

// The text search's hits are getModelsRaw's first clause (`mm."modelId" IN (…)`,
// model.service.ts:833-835), bound as one int4[] (the `int4[]` spelling keeps its text apart from
// the ids' and the pin's).
func TestBuildTextSearchIDs(t *testing.T) {
	stmt := build(t, PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 1, SearchIDs: []int{913, 422}})
	want := selCols + `CONCAT(mm."thumbsUpCount", '|', mm."downloadCount", '|', mm."modelId")::text as "cursorId"
		FROM "ModelMetric" mm JOIN "Model" m ON m."id" = mm."modelId"
		WHERE mm."modelId" = ANY($1::int4[])
		AND (mm."mode" IS NULL OR mm."mode" != 'Archived'::"ModelModifier")
		AND (mm."mode" IS DISTINCT FROM 'TakenDown'::"ModelModifier")
		AND mm."status" = 'Published'::"ModelStatus"
		AND mm."availability" != 'Private'::"Availability"
		AND (mm."nsfwLevel" & $2) != 0
		ORDER BY mm."thumbsUpCount" DESC, mm."downloadCount" DESC, mm."modelId"
		LIMIT $3`
	if got := norm(stmt.Text); got != norm(want) {
		t.Fatalf("SQL:\n got  %s\n want %s", got, norm(want))
	}
	if wantArgs := []any{[]int{913, 422}, 1, 3}; !reflect.DeepEqual(stmt.Args, wantArgs) {
		t.Fatalf("args %#v, want %#v", stmt.Args, wantArgs)
	}
	if off := build(t, PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 1}); strings.Contains(off.Text, "int4[]") {
		t.Fatalf("no hits bound without a search:\n%s", norm(off.Text))
	}
}

// `hidden && sessionUser?.id` (model.service.ts:944-951): the viewer's Hide engagement, after the type
// filter and before `followed`; signed out, no clause.
func TestBuildHidden(t *testing.T) {
	stmt := build(t, PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 1, ViewerID: 7, Hidden: true,
		Types: []string{"LORA"}, Followed: true, FollowedUserIDs: []int{41}})
	got := norm(stmt.Text)
	frags := []string{
		`m.type = ANY($1::text[]::"ModelType"[])`,
		`EXISTS (SELECT 1 FROM "ModelEngagement" e WHERE e."modelId" = mm."modelId" AND e."userId" = $2 AND e."type" = 'Hide'::"ModelEngagementType")`,
		`mm."userId" = ANY($3::int[])`,
	}
	last := -1
	for _, f := range frags {
		i := strings.Index(got, f)
		if i < 0 {
			t.Fatalf("missing %s in\n%s", f, got)
		}
		if i < last {
			t.Fatalf("%s out of getModelsRaw's order in\n%s", f, got)
		}
		last = i
	}
	if !reflect.DeepEqual(stmt.Args[:3], []any{[]string{"LORA"}, 7, []int{41}}) {
		t.Fatalf("args %#v", stmt.Args)
	}
	if out := build(t, PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 1, Hidden: true}); strings.Contains(out.Text, "ModelEngagement") {
		t.Fatalf("signed out: %s", norm(out.Text))
	}
}

// Recently Added beside a collection (model.service.ts:1199-1203, :1242, :1408-1410): the
// CollectionItem join after the FROM (the item filter of the semi-join, the tag too), no semi-join,
// ORDER BY `ci."id" DESC`, the cursor column the bare item id, and the single-field cursor's inclusive
// predicate (getCursorClauses, pagination-helpers.ts:381).
func TestBuildRecentlyAdded(t *testing.T) {
	stmt := build(t, PageQuery{Take: 2, Sort: SortRecentlyAdded, BrowsingLevel: 1, ViewerID: 7, CollectionID: 41,
		CollectionTagID: 88, Cursor: "5003"})
	want := selCols + `ci."id"::text as "cursorId"
		FROM "ModelMetric" mm JOIN "Model" m ON m."id" = mm."modelId"
		JOIN "CollectionItem" ci ON ci."modelId" = mm."modelId"
		AND ci."collectionId" = $1
		AND (ci."status" = 'ACCEPTED'::"CollectionItemStatus" OR (ci."status" = 'REVIEW'::"CollectionItemStatus" AND ci."addedById" = $2))
		AND ci."tagId" = $3
		WHERE (mm."mode" IS NULL OR mm."mode" != 'Archived'::"ModelModifier")
		AND (mm."mode" IS DISTINCT FROM 'TakenDown'::"ModelModifier" OR mm."userId" = $7)
		AND mm."status" = 'Published'::"ModelStatus"
		AND mm."availability" != 'Private'::"Availability"
		AND ((ci."id" <= $4))
		AND (mm."nsfwLevel" & $5) != 0
		ORDER BY ci."id" DESC
		LIMIT $6`
	if got := norm(stmt.Text); got != norm(want) {
		t.Fatalf("SQL:\n got  %s\n want %s", got, norm(want))
	}
	if wantArgs := []any{41, 7, 88, int64(5003), 1, 3, 7}; !reflect.DeepEqual(stmt.Args, wantArgs) {
		t.Fatalf("args %#v, want %#v", stmt.Args, wantArgs)
	}
	// Signed out, no tag, no cursor: the accepted items only.
	out := norm(build(t, PageQuery{Take: 2, Sort: SortRecentlyAdded, BrowsingLevel: 1, CollectionID: 41}).Text)
	if !strings.Contains(out, `JOIN "CollectionItem" ci ON ci."modelId" = mm."modelId" AND ci."collectionId" = $1 AND ci."status" = 'ACCEPTED'::"CollectionItemStatus" WHERE`) ||
		strings.Contains(out, `EXISTS (SELECT 1 FROM "CollectionItem"`) || !strings.HasSuffix(out, `ORDER BY ci."id" DESC LIMIT $3`) {
		t.Fatalf("signed out:\n%s", out)
	}
	// Every other sort keeps the semi-join (no join).
	hr := norm(build(t, PageQuery{Take: 2, Sort: SortHighestRated, BrowsingLevel: 1, CollectionID: 41}).Text)
	if strings.Contains(hr, `JOIN "CollectionItem"`) || !strings.Contains(hr, `EXISTS (SELECT 1 FROM "CollectionItem" ci`) {
		t.Fatalf("Highest Rated in a collection:\n%s", hr)
	}
	// A date-like token would be bound against the integer item id (Node's 500): model-cursor; and
	// without a collection getModelsRaw throws (model.service.ts:646).
	if _, err := (&PageQuery{Take: 2, Sort: SortRecentlyAdded, BrowsingLevel: 1, CollectionID: 41, Cursor: "2026-01-02 03:04:05"}).Build(); fallback.Reason(err) != "model-cursor" {
		t.Fatalf("date cursor: %v", err)
	}
	if _, err := (&PageQuery{Take: 2, Sort: SortRecentlyAdded, BrowsingLevel: 1}).Build(); fallback.Reason(err) != "model-sort-recently-added" {
		t.Fatalf("no collection: %v", err)
	}
}

// --- serving ---

// fakeSearch answers the text search with ids (or err) and records each request.
type fakeSearch struct {
	mu   sync.Mutex
	ids  []int
	err  error
	reqs []v1models.SearchRequest
}

func (f *fakeSearch) SearchModelIDs(_ context.Context, r v1models.SearchRequest) ([]int, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.reqs = append(f.reqs, r)
	return append([]int{}, f.ids...), f.err
}

// searchEnv is an env whose models 1 and 4 have a version and an image, with a search answering ids.
func searchEnv(ids []int, pages ...[]testRow) (*env, *fakeSearch) {
	e := newEnv(pages...)
	for _, id := range []int{1, 4} {
		e.sources.page.Data[id] = hydrate.ModelData{Versions: []superjson.Object{version(10*id, "Pony", nil)}}
		e.sources.images[10*id] = []superjson.Object{image(100*id, 9, 1, nil)}
	}
	s := &fakeSearch{ids: ids}
	e.deps.Search = s
	return e, s
}

func queryInput(t *testing.T, extra string) *Input {
	t.Helper()
	in, err := parseWith(t, `{"json":{"query":"cat girl","limit":2,"browsingLevel":31`+extra+`}}`, Ports{Query: true, IDs: true})
	if err != nil {
		t.Fatalf("parse: %v (%q)", err, fallback.Reason(err))
	}
	return in
}

// getModelsRaw's search (model.service.ts:715-723): the models index (MODELS_SEARCH_INDEX,
// packages/civitai-shared/src/search-index-queue.ts:2), the query as sent, `limit: take`, one filter
// `nsfwLevel IN [<Flags.instanceToArray(browsingLevel)>]`, no offset, no sort; the hits are bound as
// the page's first clause, and the page keeps the sort's order.
func TestServeTextSearch(t *testing.T) {
	e, s := searchEnv([]int{913, 422}, []testRow{{id: 4, owner: 9, cursor: "a"}, {id: 1, owner: 9, cursor: "b"}})
	ans, err := serve(t, e, queryInput(t, ""), nil)
	if err != nil {
		t.Fatalf("Serve: %v (%q)", err, fallback.Reason(err))
	}
	wantReq := v1models.SearchRequest{Index: "models_v9", Query: "cat girl", Limit: 2, Filter: []string{"nsfwLevel IN [1,2,4,8,16]"}}
	if len(s.reqs) != 1 || !reflect.DeepEqual(s.reqs[0], wantReq) {
		t.Fatalf("search requests %#v, want [%#v]", s.reqs, wantReq)
	}
	if len(e.args) != 1 || !reflect.DeepEqual(e.args[0][0], []int{913, 422}) || !strings.Contains(norm(e.queries[0]), `WHERE mm."modelId" = ANY($1::int4[]) AND`) {
		t.Fatalf("page query: %v\n%s", e.args, norm(e.queries[0]))
	}
	got := items(t, ans)
	if len(got) != 2 || field(t, got[0], "id") != int64(4) || field(t, got[1], "id") != int64(1) {
		t.Fatalf("items in the page query's order: %v", got)
	}
}

// No hit is getModelsRaw's early `{ items: [], isPrivate: false }` (model.service.ts:767-772): no page
// query, no nextCursor.
func TestServeTextSearchNoHits(t *testing.T) {
	e, s := searchEnv([]int{})
	ans, err := serve(t, e, queryInput(t, ""), nil)
	if err != nil {
		t.Fatalf("Serve: %v (%q)", err, fallback.Reason(err))
	}
	if len(s.reqs) != 1 || len(e.queries) != 0 || !ans.Trivial || len(items(t, ans)) != 0 {
		t.Fatalf("no hits: %d searches, %d page queries, trivial %v", len(s.reqs), len(e.queries), ans.Trivial)
	}
	if v, _ := ans.Value.Get("nextCursor"); v != (superjson.Undefined{}) {
		t.Fatalf("nextCursor %#v, want undefined", v)
	}
}

// A creator's list (`username || user`) or a collection (civitai#11864) matches the query against the
// name in SQL, not the index: Node's. With the query port alone (Ports.CreatorQuery and
// Ports.CollectionQuery off, collection_query_test.go has them on) each is handed back.
func TestParseCreatorQueryFallsBack(t *testing.T) {
	for _, extra := range []string{`,"username":"someone"`, `,"user":"someone"`, `,"collectionId":7`} {
		_, err := parseWith(t, `{"json":{"query":"cat girl"`+extra+`}}`, Ports{Query: true})
		if fallback.Reason(err) != "input-query" {
			t.Errorf("%s: %v (%q), want input-query", extra, err, fallback.Reason(err))
		}
	}
	for _, input := range []string{
		`{"json":{"query":"","username":"someone"}}`,
		`{"json":{"query":"cat girl","username":"someone","ids":[1]}}`,
		`{"json":{"query":"cat girl","username":"someone","ids":[]}}`,
	} {
		if _, err := parseWith(t, input, Ports{Query: true, IDs: true}); err != nil {
			t.Errorf("%s: %v (%q), want parsed", input, err, fallback.Reason(err))
		}
	}
}

// The search runs on every getModelsRaw call, so on every page of getModelsFeed's loop
// (model.controller.ts:782-795), with the same request.
func TestServeTextSearchEveryPage(t *testing.T) {
	e, s := searchEnv([]int{913, 422},
		[]testRow{{id: 1, owner: 9, cursor: "a"}, {id: 2, owner: 9, cursor: "b"}, {id: 3, owner: 9, cursor: "7|6|3"}},
		[]testRow{{id: 4, owner: 9, cursor: "c"}})
	if _, err := serve(t, e, queryInput(t, ""), nil); err != nil {
		t.Fatal(err)
	}
	if len(s.reqs) != 2 || len(e.queries) != 2 || !reflect.DeepEqual(s.reqs[0], s.reqs[1]) {
		t.Fatalf("%d searches, %d pages; want 2 identical searches", len(s.reqs), len(e.queries))
	}
	for i := range e.args {
		if !reflect.DeepEqual(e.args[i][0], []int{913, 422}) {
			t.Errorf("page %d does not bind the hits first: %v", i+1, e.args[i])
		}
	}
}

// A level of 0 sends no filter (`browsingLevel ? … : undefined`, then `.filter(isDefined)`).
func TestSearchRequestNoLevel(t *testing.T) {
	got := searchRequest("dragon", 0, 37)
	want := v1models.SearchRequest{Index: "models_v9", Query: "dragon", Limit: 37, Filter: []string{}}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("%#v, want %#v", got, want)
	}
	if got := searchRequest("dragon", 1|16, 5).Filter; !reflect.DeepEqual(got, []string{"nsfwLevel IN [1,16]"}) {
		t.Fatalf("level 17: %v", got)
	}
}

// A non-empty `ids` skips the search (`(!ids || ids.length === 0)`, model.service.ts:715); an empty
// one does not.
func TestServeTextSearchSkippedWithIDs(t *testing.T) {
	e, s := searchEnv([]int{913}, []testRow{{id: 1, owner: 9, cursor: "a"}})
	if _, err := serve(t, e, queryInput(t, `,"ids":[1]`), nil); err != nil {
		t.Fatal(err)
	}
	if len(s.reqs) != 0 || strings.Contains(e.queries[0], "int4[]") {
		t.Fatalf("ids [1]: %d searches; want none and no hits bound", len(s.reqs))
	}
	e, s = searchEnv([]int{913}, []testRow{{id: 1, owner: 9, cursor: "a"}})
	if _, err := serve(t, e, queryInput(t, `,"ids":[]`), nil); err != nil {
		t.Fatal(err)
	}
	if len(s.reqs) != 1 {
		t.Fatalf("ids []: %d searches, want 1", len(s.reqs))
	}
}

// The official-checkpoint pin skips a text search (`… && !input.query`, model.controller.ts:754).
func TestServeTextSearchNoPin(t *testing.T) {
	for _, q := range []string{"", "cat girl"} {
		e, _ := searchEnv([]int{913}, []testRow{{id: 1, owner: 9, cursor: "a"}}, []testRow{})
		e.sources.official = []hydrate.OfficialModel{{ID: 1, Type: "Checkpoint"}}
		in := queryInput(t, `,"sort":"Hot","baseModels":["Pony"]`)
		in.Query = q
		if _, err := serve(t, e, in, nil); err != nil {
			t.Fatalf("query %q: %v (%q)", q, err, fallback.Reason(err))
		}
		want := 1
		if q != "" {
			want = 0
		}
		if e.sources.officialCalls != want {
			t.Errorf("query %q: %d official reads, want %d", q, e.sources.officialCalls, want)
		}
	}
}

// The search's failures: no backend is `input-query`; a call the guard refused is `input-query`; any
// other failure is `model-query-search-failed` (Node makes its own call). None reaches a page query.
func TestServeTextSearchFailures(t *testing.T) {
	for _, c := range []struct {
		name   string
		search v1models.ModelSearcher
		reason string
	}{
		{"no backend", nil, "input-query"},
		{"rejected", &fakeSearch{err: v1models.ErrSearchRejected}, "input-query"},
		{"failed", &fakeSearch{err: errors.New("search: status 502")}, "model-query-search-failed"},
	} {
		e, _ := searchEnv(nil, []testRow{{id: 1, owner: 9, cursor: "a"}})
		e.deps.Search = c.search
		if _, err := serve(t, e, queryInput(t, ""), nil); fallback.Reason(err) != c.reason || len(e.queries) != 0 {
			t.Errorf("%s: %v (%q), %d page queries; want %s and none", c.name, err, fallback.Reason(err), len(e.queries), c.reason)
		}
	}
}

// `hidden` signed in binds the viewer in the Hide clause; signed out it reads nothing
// (model.service.ts:944).
func TestServeHidden(t *testing.T) {
	in, err := parseWith(t, `{"json":{"hidden":true,"limit":2,"browsingLevel":1}}`, Ports{Hidden: true})
	if err != nil {
		t.Fatal(err)
	}
	e, _ := searchEnv(nil, []testRow{{id: 1, owner: 9, cursor: "a"}})
	if _, err := serve(t, e, in, &Viewer{ID: 7}); err != nil {
		t.Fatal(err)
	}
	if q := norm(e.queries[0]); !strings.Contains(q, `e."userId" = $1 AND e."type" = 'Hide'::"ModelEngagementType")`) || e.args[0][0] != 7 {
		t.Fatalf("signed in: %v\n%s", e.args[0], q)
	}
	e, _ = searchEnv(nil, []testRow{{id: 1, owner: 9, cursor: "a"}})
	if _, err := serve(t, e, in, nil); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(e.queries[0], "ModelEngagement") {
		t.Fatalf("signed out: %s", norm(e.queries[0]))
	}
}

// Recently Added in a readable collection: the join, ordered by the item id; nextCursor is the
// lookahead row's `ci."id"`, which node-postgres reads as a JS number (an int4), so the wire carries a
// number (model.service.ts:1406, :1516); a later page binds it as the item-id cursor.
func TestServeRecentlyAdded(t *testing.T) {
	on := Ports{RecentlyAdded: true}
	in, err := parseWith(t, `{"json":{"sort":"Recently Added","collectionId":41,"limit":2,"browsingLevel":1}}`, on)
	if err != nil {
		t.Fatal(err)
	}
	e, _ := searchEnv(nil,
		[]testRow{{id: 1, owner: 9, cursor: "9001"}, {id: 2, owner: 9, cursor: "9000"}, {id: 3, owner: 9, cursor: "8999"}},
		[]testRow{{id: 4, owner: 9, cursor: "8999"}})
	withCollections(e, testCollections)
	ans, err := serve(t, e, in, nil)
	if err != nil {
		t.Fatalf("Serve: %v (%q)", err, fallback.Reason(err))
	}
	got := items(t, ans)
	if len(got) != 2 || field(t, got[0], "id") != int64(1) || field(t, got[1], "id") != int64(4) {
		t.Fatalf("items %v", got)
	}
	if v, _ := ans.Value.Get("nextCursor"); v != int64(8999) {
		t.Fatalf("nextCursor %#v, want the number 8999", v)
	}
	payload, err := superjson.Serialize(ans.Value)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(payload), `"nextCursor":8999`) {
		t.Fatalf("wire: %s", payload)
	}
	q := norm(e.queries[0])
	if !strings.Contains(q, `JOIN "CollectionItem" ci ON ci."modelId" = mm."modelId" AND ci."collectionId" = $1 AND ci."status" = 'ACCEPTED'::"CollectionItemStatus" WHERE`) ||
		!strings.Contains(q, `ci."id"::text as "cursorId"`) || !strings.HasSuffix(q, `ORDER BY ci."id" DESC LIMIT $3`) {
		t.Fatalf("page 1: %s", q)
	}
	if !reflect.DeepEqual(e.args[0], []any{41, 1, 3}) || !reflect.DeepEqual(e.args[1], []any{41, int64(8999), 1, 3}) {
		t.Fatalf("args %#v", e.args)
	}

	// A request carrying that number as its cursor binds it.
	in, err = parseWith(t, `{"json":{"sort":"Recently Added","collectionId":41,"limit":2,"browsingLevel":1,"cursor":8999}}`, on)
	if err != nil {
		t.Fatal(err)
	}
	e, _ = searchEnv(nil, []testRow{{id: 4, owner: 9, cursor: "8998"}})
	withCollections(e, testCollections)
	if _, err := serve(t, e, in, nil); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(e.args[0], []any{41, int64(8999), 1, 3}) || !strings.Contains(norm(e.queries[0]), `AND ((ci."id" <= $2)) AND`) {
		t.Fatalf("cursor 8999: %v\n%s", e.args[0], norm(e.queries[0]))
	}
}

// cursorWire: every other sort's nextCursor stays the CONCAT string.
func TestCursorWire(t *testing.T) {
	if v, err := cursorWire(SortHighestRated, "20|10|5001"); err != nil || v != "20|10|5001" {
		t.Fatalf("Highest Rated: %#v %v", v, err)
	}
	if v, err := cursorWire(SortRecentlyAdded, "77"); err != nil || v != int64(77) {
		t.Fatalf("Recently Added: %#v %v", v, err)
	}
}

// fakeHolds answers the gallery-hold computation from a map and records the ids asked.
type fakeHolds struct {
	holds map[int]hydrate.GalleryHold
	asked [][]int
}

func (f *fakeHolds) GalleryHolds(_ context.Context, ids []int) (map[int]hydrate.GalleryHold, error) {
	f.asked = append(f.asked, ids)
	out := map[int]hydrate.GalleryHold{}
	for _, id := range ids {
		if h, ok := f.holds[id]; ok {
			out[id] = h
		}
	}
	return out, nil
}

// A gallery-settings key absent from the cache on the showcase hold (getShowcaseHeldLevels, whose
// getGallerySettingsByModelId rebuilds it): off, the `gallery-settings-miss` fallback; on, the hold
// is computed from the model's row (feed.HoldComputingGallery): a held model shows only its held
// level's images, and a model with no row is no settings (the flags' limit, SFW for an SFW-only
// model), as Node's null.
func TestServeGallerySettingsMiss(t *testing.T) {
	setup := func(holds *fakeHolds, on bool) *env {
		e := newEnv([]testRow{{id: 1, owner: 9, sfwOnly: true, cursor: "x"}})
		e.sources.page.Data[1] = hydrate.ModelData{Versions: []superjson.Object{version(10, "Pony", nil)}}
		e.sources.images[10] = []superjson.Object{image(101, 9, 4, nil), image(102, 9, 1, nil)}
		e.deps.Gallery = &feed.GalleryStore{Cache: testkit.NewRedis()} // no key cached
		if holds != nil {
			e.deps.GalleryHolds = holds
		}
		e.deps.Config.ServeGallerySettingsMiss = on
		return e
	}
	in := baseInput()
	lv := 31
	in.BrowsingLevel = &lv
	shown := func(a *Answer) []any {
		imgs := field(t, items(t, a)[0], "images").([]any)
		out := make([]any, 0, len(imgs))
		for _, img := range imgs {
			id, _ := img.(superjson.Object).Get("id")
			out = append(out, id)
		}
		return out
	}
	viewer := &Viewer{ID: 3}
	holds := &fakeHolds{holds: map[int]hydrate.GalleryHold{1: {Held: true, Level: 4}}}
	if _, err := serve(t, setup(holds, false), in, viewer); fallback.Reason(err) != "gallery-settings-miss" {
		t.Fatalf("off: %v (%q), want gallery-settings-miss", err, fallback.Reason(err))
	}
	if _, err := serve(t, setup(nil, true), in, viewer); fallback.Reason(err) != "gallery-settings-miss" {
		t.Fatalf("on, no computation: %v (%q), want gallery-settings-miss", err, fallback.Reason(err))
	}
	a, err := serve(t, setup(holds, true), in, viewer)
	if err != nil {
		t.Fatalf("on: %v (%q)", err, fallback.Reason(err))
	}
	if got := shown(a); !reflect.DeepEqual(got, []any{int64(101)}) || !reflect.DeepEqual(holds.asked, [][]int{{1}}) {
		t.Fatalf("held at level 4: images %v, holds asked %v; want [101] and [[1]]", got, holds.asked)
	}
	a, err = serve(t, setup(&fakeHolds{}, true), in, viewer)
	if err != nil {
		t.Fatalf("on, no row: %v", err)
	}
	if got := shown(a); !reflect.DeepEqual(got, []any{int64(102)}) {
		t.Fatalf("no row (the SFW limit): images %v, want [102]", got)
	}
}
