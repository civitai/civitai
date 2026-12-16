package v1models

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The caller's own lists on GET /api/v1/models (FEED_GO_V1_MODELS_SERVE_OWN_LIST; DESIGN.md §16.16).
// Every expected SQL fragment, argument, reason and value is a literal transcribed from Node
// (src/server/services/model.service.ts getModelsRaw, user.service.ts getUserBookmarkCollections,
// collection.service.ts getAvailableCollectionItemsFilterForUser), never derived from the code under
// test.

// whereOf is the statement's WHERE through its ORDER BY, whitespace collapsed (NormalizeSQL).
func whereOf(t *testing.T, text string) string {
	t.Helper()
	n := NormalizeSQL(text)
	_, after, ok := strings.Cut(n, " WHERE ")
	if !ok {
		t.Fatalf("no WHERE in %q", n)
	}
	where, _, ok := strings.Cut(after, " ORDER BY ")
	if !ok {
		t.Fatalf("no ORDER BY in %q", n)
	}
	return where
}

// Each own-list clause, at Node's place in the AND list, with Node's text and bound values. Archived
// is on so no archive clause binds first; the viewer is 42. Red on the stubbed path (no clause).
func TestRawQueryOwnListClauses(t *testing.T) {
	cases := []struct {
		name  string
		in    RawInput
		where string
		args  []any
	}{
		{
			"hidden: the viewer's Hide engagements (model.service.ts:956-963)",
			RawInput{IncludeWithheld: true, HiddenBy: 42},
			`EXISTS ( SELECT 1 FROM "ModelEngagement" e WHERE e."modelId" = mm."modelId" AND e."userId" = $1 AND e."type" = 'Hide'::"ModelEngagementType") AND mm."status" = $2::"ModelStatus" AND mm."availability" != 'Private'::"Availability" AND (mm."nsfwLevel" & $3) != 0`,
			[]any{42, "Published", 1, 101},
		},
		{
			"followed, nobody followed: Node's `1 = 0` (:978-980)",
			RawInput{IncludeWithheld: true, Followed: true},
			`1 = 0 AND mm."status" = $1::"ModelStatus" AND mm."availability" != 'Private'::"Availability" AND (mm."nsfwLevel" & $2) != 0`,
			[]any{"Published", 1, 101},
		},
		{
			"followed: the followed users (:981-983)",
			RawInput{IncludeWithheld: true, Followed: true, FollowedUserIDs: []int{5, 9}},
			`mm."userId" IN ($1,$2) AND mm."status" = $3::"ModelStatus" AND mm."availability" != 'Private'::"Availability" AND (mm."nsfwLevel" & $4) != 0`,
			[]any{5, 9, "Published", 1, 101},
		},
		{
			"favorites: the collection's items the viewer may see (:1194-1230)",
			RawInput{IncludeWithheld: true, CollectionID: 77, CollectionViewerID: 42},
			`mm."status" = $1::"ModelStatus" AND mm."availability" != 'Private'::"Availability" AND EXISTS ( SELECT 1 FROM "CollectionItem" ci WHERE ci."modelId" = mm."modelId" AND ci."collectionId" = $2 AND (ci."status" = $3::"CollectionItemStatus" OR (ci."status" = $4::"CollectionItemStatus" AND ci."addedById" = $5)) ) AND (mm."nsfwLevel" & $6) != 0`,
			[]any{"Published", 77, "ACCEPTED", "REVIEW", 42, 1, 101},
		},
		{
			"hidden after types, before the status (Node's AND order)",
			RawInput{IncludeWithheld: true, HiddenBy: 7, Types: []string{"LORA"}},
			`m.type = ANY(ARRAY[$1]::"ModelType"[]) AND EXISTS ( SELECT 1 FROM "ModelEngagement" e WHERE e."modelId" = mm."modelId" AND e."userId" = $2 AND e."type" = 'Hide'::"ModelEngagementType") AND mm."status" = $3::"ModelStatus" AND mm."availability" != 'Private'::"Availability" AND (mm."nsfwLevel" & $4) != 0`,
			[]any{"LORA", 7, "Published", 1, 101},
		},
		{
			"none of them: no clause",
			RawInput{IncludeWithheld: true},
			`mm."status" = $1::"ModelStatus" AND mm."availability" != 'Private'::"Availability" AND (mm."nsfwLevel" & $2) != 0`,
			[]any{"Published", 1, 101},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			in := c.in
			in.Archived, in.Sort, in.BrowsingLevel, in.ViewerID = true, SortHighestRated, 1, 42
			text, args, err := RawQuery(&in)
			if err != nil {
				t.Fatal(err)
			}
			if got := whereOf(t, text); got != c.where {
				t.Fatalf("WHERE\n got %s\nwant %s", got, c.where)
			}
			if !reflect.DeepEqual(args, c.args) {
				t.Fatalf("args %#v, want %#v", args, c.args)
			}
		})
	}
}

// getModelsRaw's hidePrivateModels (:849): off for a followed list and a favorites collection, as for
// ids and a username; on otherwise (hidden included).
func TestHidePrivateModelsOwnLists(t *testing.T) {
	for _, c := range []struct {
		name string
		in   ListInput
		raw  RawInput
		want bool
	}{
		{"no filter", ListInput{}, RawInput{}, true},
		{"hidden", ListInput{Hidden: true}, RawInput{HiddenBy: 42}, true},
		{"followed", ListInput{Followed: true}, RawInput{Followed: true}, false},
		{"followed=false", ListInput{}, RawInput{}, true},
		{"favorites' collection", ListInput{Favorites: true}, RawInput{CollectionID: 77}, false},
		{"ids", ListInput{}, RawInput{IDs: []int{}}, false},
		{"username", ListInput{Username: "x"}, RawInput{}, false},
	} {
		if got := hidePrivateModels(&c.in, &c.raw); got != c.want {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

// The parse: with OwnList the three keys are read as booleanString; a value the schema rejects is
// handed back (`v1-models-own-list-input`). Without it `favorites` / `hidden` are the 401 and
// `followed` its own fallback, as before. A favorites text query with `page` is handed back: the
// handler reads (and may create) the bookmark collections before that 400.
func TestParseListOwnList(t *testing.T) {
	on := ListPorts{OwnList: true, AnswerQuery: true}
	for _, c := range []struct {
		query                       string
		ports                       ListPorts
		reason                      string
		favorites, hidden, followed bool
	}{
		{"favorites=true&hidden=0&followed=yes", on, "", true, false, true},
		{"hidden=ON", on, "", false, true, false},
		{"favorites=false", on, "", false, false, false},
		{"favorites=maybe", on, "v1-models-own-list-input", false, false, false},
		{"hidden=1&hidden=1", on, "v1-models-own-list-input", false, false, false},
		{"query=cat&page=2&favorites=true", on, "v1-models-own-list-favorites-query-page", false, false, false},
		{"favorites=true", ListPorts{}, "v1-models-authed-only", false, false, false},
		{"hidden=true", ListPorts{}, "v1-models-authed-only", false, false, false},
		{"followed=true", ListPorts{}, "v1-models-followed", false, false, false},
	} {
		in, err := ParseListWith(c.query, c.ports)
		if reason(err) != c.reason {
			t.Errorf("%s (own %v): reason %q, want %q", c.query, c.ports.OwnList, reason(err), c.reason)
			continue
		}
		if c.reason != "" {
			continue
		}
		if in.Favorites != c.favorites || in.Hidden != c.hidden || in.Followed != c.followed {
			t.Errorf("%s: favorites %v hidden %v followed %v, want %v %v %v", c.query, in.Favorites, in.Hidden, in.Followed, c.favorites, c.hidden, c.followed)
		}
	}
	// Not favorites: the text query's 400 is still answered.
	_, err := ParseListWith("query=cat&page=2&hidden=true", on)
	if a, ok := nodeanswer.From(err); !ok || a.Kind != nodeanswer.V1ModelsQueryPage || a.Status != 400 {
		t.Fatalf("hidden text query with page: %v, want the query-page 400", err)
	}
	// Deps.ParseListOwn: a shadow sample never reads the own lists, whatever ownList says.
	d := &Deps{}
	if _, err := d.ParseListOwn("hidden=true", false, true); reason(err) != "v1-models-authed-only" {
		t.Fatalf("sample: %q, want v1-models-authed-only", reason(err))
	}
	if in, err := d.ParseListOwn("hidden=true", true, true); err != nil || !in.Hidden {
		t.Fatalf("public, own: %v %v, want hidden read", in, err)
	}
	if _, err := d.ParseListOwn("hidden=true", true, false); reason(err) != "v1-models-authed-only" {
		t.Fatalf("public, not own: %q, want v1-models-authed-only", reason(err))
	}
}

// ownListDB answers the three own-list reads for user 42.
type ownListDB struct {
	bookmarks [][]any // id, type
	owner     []any   // the permission read's row; nil = no row
	follows   [][]any // targetUserId
	fail      bool
}

func (f ownListDB) db() *testkit.DB {
	return &testkit.DB{Routes: []testkit.Route{
		{Match: `FROM "Collection" WHERE "userId" = $1 AND "mode" = 'Bookmark'::"CollectionMode"`, Rows: func(args []any) (*testkit.Rows, error) {
			if f.fail {
				return nil, errors.New("replica down")
			}
			if !reflect.DeepEqual(args, []any{42}) {
				return nil, errors.New("bookmarks read for the wrong user")
			}
			return testkit.NewRows([]string{"id", "type"}, f.bookmarks...), nil
		}},
		{Match: `FROM "Collection" c WHERE c.id = $1`, Rows: func(args []any) (*testkit.Rows, error) {
			if f.owner == nil {
				return testkit.NewRows([]string{"userId"}), nil
			}
			return testkit.NewRows([]string{"userId"}, f.owner), nil
		}},
		{Match: `FROM "UserEngagement" WHERE "userId" = $1 AND "type" = 'Follow'::"UserEngagementType"`, Rows: func(args []any) (*testkit.Rows, error) {
			if !reflect.DeepEqual(args, []any{42}) {
				return nil, errors.New("follows read for the wrong user")
			}
			return testkit.NewRows([]string{"targetUserId"}, f.follows...), nil
		}},
	}}
}

// The reads: favorites is the viewer's one Model bookmark collection, handed back when Node would
// create the Article or the Model one first (a write: `v1-models-own-list-favorites-missing`), when
// several Model ones exist, when the collection is gone or not the viewer's, and for Recently Added;
// hidden reads nothing; followed is the followed users, none included. No viewer, or no truthy own
// list, reads nothing.
func TestReadOwnLists(t *testing.T) {
	viewer := &ListViewer{ID: 42, Username: "viewer-a"}
	both := [][]any{{11, "Article"}, {12, "Model"}, {13, nil}}
	cases := []struct {
		name   string
		in     ListInput
		v      *ListViewer
		db     ownListDB
		reason string
		want   ownLists
		calls  int
	}{
		{"favorites: the Model bookmark collection", ListInput{Favorites: true}, viewer, ownListDB{bookmarks: both, owner: []any{42}}, "", ownLists{collectionID: 12, viewerID: 42}, 2},
		{"favorites, no collection at all: Node creates both", ListInput{Favorites: true}, viewer, ownListDB{}, ErrFavoritesMissing, ownLists{}, 1},
		{"favorites, no Model one: Node creates it", ListInput{Favorites: true}, viewer, ownListDB{bookmarks: [][]any{{11, "Article"}}}, "v1-models-own-list-favorites-missing", ownLists{}, 1},
		{"favorites, no Article one: Node creates it", ListInput{Favorites: true}, viewer, ownListDB{bookmarks: [][]any{{12, "Model"}}, owner: []any{42}}, "v1-models-own-list-favorites-missing", ownLists{}, 1},
		{"favorites, two Model ones", ListInput{Favorites: true}, viewer, ownListDB{bookmarks: [][]any{{11, "Article"}, {12, "Model"}, {14, "Model"}}}, "v1-models-own-list-favorites-multiple", ownLists{}, 1},
		{"favorites, gone before the permission read", ListInput{Favorites: true}, viewer, ownListDB{bookmarks: both}, "v1-models-own-list-favorites-gone", ownLists{}, 2},
		{"favorites, someone else's", ListInput{Favorites: true}, viewer, ownListDB{bookmarks: both, owner: []any{43}}, "v1-models-own-list-favorites-permission", ownLists{}, 2},
		{"favorites, Recently Added", ListInput{Favorites: true, Sort: SortRecentlyAdded}, viewer, ownListDB{bookmarks: both}, "v1-models-own-list-favorites-recently-added", ownLists{}, 0},
		{"favorites, the read failed", ListInput{Favorites: true}, viewer, ownListDB{fail: true}, "", ownLists{}, 1},
		{"hidden: no read", ListInput{Hidden: true}, viewer, ownListDB{}, "", ownLists{hiddenBy: 42, viewerID: 42}, 0},
		{"followed, nobody", ListInput{Followed: true}, viewer, ownListDB{}, "", ownLists{followed: true, followedUserIDs: []int{}, viewerID: 42}, 1},
		{"followed", ListInput{Followed: true}, viewer, ownListDB{follows: [][]any{{5}, {9}}}, "", ownLists{followed: true, followedUserIDs: []int{5, 9}, viewerID: 42}, 1},
		{"all three", ListInput{Favorites: true, Hidden: true, Followed: true}, viewer, ownListDB{bookmarks: both, owner: []any{42}, follows: [][]any{{5}}}, "", ownLists{hiddenBy: 42, followed: true, followedUserIDs: []int{5}, collectionID: 12, viewerID: 42}, 3},
		{"no viewer", ListInput{Hidden: true}, nil, ownListDB{}, "v1-models-own-list-signed-out", ownLists{}, 0},
		{"nothing truthy", ListInput{}, viewer, ownListDB{}, "", ownLists{}, 0},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			db := c.db.db()
			d := &Deps{DB: db}
			got, err := d.readOwnLists(context.Background(), &c.in, c.v)
			if c.db.fail {
				if err == nil || reason(err) != "" {
					t.Fatalf("err %v, want the read's own error", err)
				}
			} else if reason(err) != c.reason {
				t.Fatalf("reason %q (%v), want %q", reason(err), err, c.reason)
			}
			if !reflect.DeepEqual(got, c.want) {
				t.Fatalf("own lists %+v, want %+v", got, c.want)
			}
			if len(db.Calls) != c.calls {
				t.Fatalf("%d reads, want %d", len(db.Calls), c.calls)
			}
		})
	}
}

// The reads end to end into the statement: a favorites and followed list for viewer 42 binds the
// collection, the viewer's REVIEW items and the followed users where Node binds them.
func TestOwnListsIntoRawQuery(t *testing.T) {
	db := ownListDB{bookmarks: [][]any{{11, "Article"}, {12, "Model"}}, owner: []any{42}, follows: [][]any{{5}}}.db()
	d := &Deps{DB: db}
	own, err := d.readOwnLists(context.Background(), &ListInput{Favorites: true, Followed: true}, &ListViewer{ID: 42})
	if err != nil {
		t.Fatal(err)
	}
	raw := RawInput{IncludeWithheld: true, Archived: true, Sort: SortHighestRated, BrowsingLevel: 1, ViewerID: 42}
	own.apply(&raw)
	text, args, err := RawQuery(&raw)
	if err != nil {
		t.Fatal(err)
	}
	const where = `mm."userId" IN ($1) AND mm."status" = $2::"ModelStatus" AND mm."availability" != 'Private'::"Availability" AND EXISTS ( SELECT 1 FROM "CollectionItem" ci WHERE ci."modelId" = mm."modelId" AND ci."collectionId" = $3 AND (ci."status" = $4::"CollectionItemStatus" OR (ci."status" = $5::"CollectionItemStatus" AND ci."addedById" = $6)) ) AND (mm."nsfwLevel" & $7) != 0`
	if got := whereOf(t, text); got != where {
		t.Fatalf("WHERE\n got %s\nwant %s", got, where)
	}
	if want := []any{5, "Published", 12, "ACCEPTED", "REVIEW", 42, 1, 101}; !reflect.DeepEqual(args, want) {
		t.Fatalf("args %#v, want %#v", args, want)
	}
	if hidePrivateModels(&ListInput{Favorites: true, Followed: true}, &raw) {
		t.Fatal("hidePrivateModels on for a followed favorites list")
	}
}

// getModelsRaw's moderationOwnerId: the viewer owns their taken-down, POI and minor-flagged models
// in the list, unless the credential has no owner view (a scoped key's own list), when the
// taken-down and POI clauses bind NULL and the minor clause has no owner exception.
func TestRawQueryNoOwnerView(t *testing.T) {
	const head = `( mm."mode" IS DISTINCT FROM $1::"ModelModifier" OR ($2::boolean AND mm."userId" = $3) OR $4::boolean ) AND (mm."poi" = false OR mm."userId" = $5) AND `
	for _, c := range []struct {
		noOwnerView bool
		minor       string
		args        []any
	}{
		{false, `(mm."minor" = false OR mm."userId" = $6)`, []any{"TakenDown", true, 42, false, 42, 42}},
		{true, `mm."minor" = false`, []any{"TakenDown", false, nil, false, nil}},
	} {
		in := RawInput{Archived: true, Sort: SortHighestRated, BrowsingLevel: 1, ViewerID: 42,
			DisablePoi: true, DisableMinor: true, NoOwnerView: c.noOwnerView}
		text, args, err := RawQuery(&in)
		if err != nil {
			t.Fatal(err)
		}
		if where := whereOf(t, text); !strings.HasPrefix(where, head+c.minor+" AND ") {
			t.Fatalf("noOwnerView %v: WHERE\n got %s\nwant prefix %s", c.noOwnerView, where, head+c.minor)
		}
		if got := args[:len(c.args)]; !reflect.DeepEqual(got, c.args) {
			t.Fatalf("noOwnerView %v: args %#v, want %#v", c.noOwnerView, got, c.args)
		}
	}
}
