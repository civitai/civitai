package feed

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

var postIDOn = GalleryPorts{PostID: true}
var strippedOn = GalleryPorts{StrippedKeys: true}

// Off (the default), `postId` and a key zod strips fall back as before the ports. Invariant guards:
// base fell back the same way.
func TestGalleryPostIDAndStrippedKeysPortsOffFallBackAsBefore(t *testing.T) {
	if _, err := ParseGallery(parseObj(t, `{"postId":7}`), GalleryPorts{}); fallback.Reason(err) != "input-postId" {
		t.Errorf("postId off: %v, want input-postId", err)
	}
	for _, k := range []string{"view", "query", "includeMeta"} {
		err := func() error { _, err := ParseGallery(parseObj(t, `{"`+k+`":"x"}`), GalleryPorts{}); return err }()
		if fallback.Reason(err) != "input-unknown-key" || fallback.SafeDetail(err) != k {
			t.Errorf("%s off: %v, want input-unknown-key / %s", k, err, k)
		}
	}
}

// On, `postId` is read as image.getInfinite reads it: a non-negative int4 integer, 0 = none; anything
// else is the schema's or this service's refusal (input-invalid).
func TestParseGalleryPostID(t *testing.T) {
	for input, want := range map[string]int{`{"postId":7}`: 7, `{"postId":0}`: 0, `{}`: 0} {
		in, err := ParseGallery(parseObj(t, input), postIDOn)
		if err != nil || in.PostID != want {
			t.Errorf("%s: %+v, %v, want PostID %d", input, in, err, want)
		}
	}
	// z.number().optional(): a literal null is the schema's BAD_REQUEST too.
	for _, input := range []string{`{"postId":null}`, `{"postId":-1}`, `{"postId":1.5}`, `{"postId":"7"}`, `{"postId":2147483648}`} {
		if _, err := ParseGallery(parseObj(t, input), postIDOn); fallback.Reason(err) != "input-invalid" {
			t.Errorf("%s: %v, want input-invalid", input, err)
		}
	}
	// The port lifts only its own key.
	if _, err := ParseGallery(parseObj(t, `{"postId":7,"userId":5}`), postIDOn); fallback.Reason(err) != "input-userId" {
		t.Fatalf("userId beside postId: %v, want input-userId", err)
	}
}

// On, the keys zod strips are read as absent; any other key outside the schema still falls back.
func TestParseGalleryStrippedKeys(t *testing.T) {
	in, err := ParseGallery(parseObj(t, `{"view":"feed","section":"images","query":"cat","similarTo":5,"search":"x","useIndex":true,"includeMeta":true,"limit":3}`), strippedOn)
	if err != nil || in.Limit != 3 {
		t.Fatalf("stripped keys: %+v, %v, want parsed with limit 3", in, err)
	}
	if _, err := ParseGallery(parseObj(t, `{"view":"feed","vector":[1]}`), strippedOn); fallback.Reason(err) != "input-unknown-key" || fallback.SafeDetail(err) != "vector" {
		t.Fatalf("another unknown key: %v, want input-unknown-key / vector", err)
	}
}

// galleryLegacyKeys must stay outside the schema: zod strips only a key it does not have.
func TestGalleryStrippedKeysAreStrippedByZod(t *testing.T) {
	if want := []string{"includeMeta"}; len(galleryLegacyKeys) != 1 || galleryLegacyKeys[0] != want[0] {
		t.Errorf("galleryLegacyKeys = %v, want %v (a change here is a reviewed parity decision)", galleryLegacyKeys, want)
	}
	for _, k := range append(append(append([]string(nil), strippedURLKeys...), strippedLegacyKeys...), galleryLegacyKeys...) {
		if imagesSchema.Has(k) {
			t.Errorf("%s is a getInfiniteImagesSchema key now: parse it (or classify it) instead of ignoring it", k)
		}
		if !galleryAbsentKeys[k] {
			t.Errorf("%s is not in galleryAbsentKeys", k)
		}
	}
}

// The pinned and sponsored fetches clear the model scope, so an input `postId` orders them by the
// post's own index; without one the order is the sort's.
func TestExtraQueryPostIDIndexOrder(t *testing.T) {
	q := ImagesQuery{Limit: 10, Sort: SortNewest, BrowsingLevel: 1, ModelID: 9, ModelVersionID: 11, PostID: 2113501}
	x := extraQuery(q, []int{2113502}, 20)
	b := x.Build()
	if !x.IndexOrder || !strings.Contains(b.SQL, `i."postId" = $`) || !strings.Contains(b.SQL, `ORDER BY i."index", i."id"`) || !hasArg(b.Args, 2113501) {
		t.Fatalf("with postId: IndexOrder %v, args %v, want the post clause and the index order:\n%s", x.IndexOrder, b.Args, b.SQL)
	}
	q.PostID = 0
	if x := extraQuery(q, []int{2113502}, 20); x.IndexOrder || strings.Contains(x.Build().SQL, `ORDER BY i."index"`) {
		t.Fatalf("without postId: IndexOrder %v, want the sort's order", x.IndexOrder)
	}
}

// On the feed path the mapper refuses a post's media to the site caller (`input:postId`): Node's empty
// page, no feed call. The control without postId makes the call.
func TestServeGalleryPostIDFeedPageIsEmpty(t *testing.T) {
	serve := func(input string) (*Result, []string, error) {
		t.Helper()
		feed := &fakeFeed{answers: map[string]feedsvc.Answer{}}
		d := &Deps{Hydrator: model3dServed5, Feed: feed, Config: Config{ImageIndexFeed: true, LazyPostImages: true}, Now: func() time.Time { return time.Unix(0, 0) }}
		in, err := ParseGallery(parseObj(t, input), postIDOn)
		if err != nil {
			t.Fatalf("%s: parse: %v", input, err)
		}
		// A moderator: the post-scope gates (TestServeGalleryPostIDGates) are not this test's subject.
		res, err := Serve(context.Background(), d, Request{Input: in, Viewer: &Viewer{ID: 1, IsModerator: true}})
		return res, feed.queries, err
	}
	res, queries, err := serve(`{"model3dId":5,"limit":10,"postId":2113501}`)
	if err != nil || res == nil || len(res.Items) != 0 || !res.NextCursor.None() || len(queries) != 0 {
		t.Fatalf("postId: result %+v, err %v, feed queries %v; want an empty gallery and no feed call", res, err, queries)
	}
	if _, queries, err := serve(`{"model3dId":5,"limit":10}`); fallback.Reason(err) != "feed-status" || len(queries) != 1 {
		t.Fatalf("control without postId: err %v, feed queries %v; want one call", err, queries)
	}
}

// On the Postgres path a post's media without a model scope is paged on its nullable index, which the
// gallery's page loop does not port: a named fallback before any query.
func TestServeGalleryPostIDPostgresIndexPageFallsBack(t *testing.T) {
	in, err := ParseGallery(parseObj(t, `{"model3dId":5,"limit":10,"postId":2113501}`), postIDOn)
	if err != nil {
		t.Fatal(err)
	}
	db := &recordingDB{}
	d := &Deps{Hydrator: model3dServed5, DB: db, Config: Config{}, Now: func() time.Time { return time.Unix(0, 0) }}
	// A moderator: the post-scope gates are not this test's subject.
	if _, err := Serve(context.Background(), d, Request{Input: in, Viewer: &Viewer{ID: 1, IsModerator: true}}); fallback.Reason(err) != "gallery-post-index-order" || len(db.sql) != 0 {
		t.Fatalf("err %v, queries %d; want gallery-post-index-order before any query", err, len(db.sql))
	}
}

// fakeModels is the post→version and version→model caches (resolveImageModelIds' reads).
type fakeModels struct{ posts, versions map[int]int }

func (f fakeModels) PostVersions(_ context.Context, ids []int) (map[int]int, error) {
	out := map[int]int{}
	for _, id := range ids {
		if v, ok := f.posts[id]; ok {
			out[id] = v
		}
	}
	return out, nil
}

func (f fakeModels) VersionModels(_ context.Context, ids []int) (map[int]int, error) {
	out := map[int]int{}
	for _, id := range ids {
		if m, ok := f.versions[id]; ok {
			out[id] = m
		}
	}
	return out, nil
}

// postGallery serves `input` on the Postgres path over model 2113701 (version 2113601) and model 2113702
// (version 2113602, taken down, owned by 2113902), recording the page SQL. Post 2113501 is on version
// 2113601, post 2113502 on version 2113602; post 2113509 is in no cache.
func postGallery(t *testing.T, input string, viewer *Viewer) (*Result, []string, [][]any, error) {
	t.Helper()
	var sqls []string
	var args [][]any
	owners := map[int]int{2113701: 2113901, 2113702: 2113902}
	modes := map[int]any{2113701: nil, 2113702: "TakenDown"}
	db := &testkit.DB{Routes: []testkit.Route{
		{Match: `SELECT "modelId" FROM "ModelVersion" WHERE id = $1`, Rows: func(a []any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"modelId"}, []any{map[int]int{2113601: 2113701, 2113602: 2113702}[a[0].(int)]}), nil
		}},
		{Match: `SELECT "userId", mode::text, poi FROM "Model"`, Rows: func(a []any) (*testkit.Rows, error) {
			ids := a[0].([]int)
			out := make([][]any, 0, len(ids))
			for _, id := range ids {
				out = append(out, []any{owners[id], modes[id], false})
			}
			return testkit.NewRows([]string{"userId", "mode", "poi"}, out...), nil
		}},
		{Match: `"cursorId"`, SQLRows: func(sql string, a []any) (*testkit.Rows, error) {
			sqls, args = append(sqls, sql), append(args, a)
			return testkit.NewRows(nil), nil
		}},
	}}
	cache := testkit.NewRedis()
	for _, m := range []int{2113701, 2113702} {
		cache.SetString(hydrate.GallerySettingsKey("", m), []byte(`{"sfwHeld":false,"pinnedPosts":{}}`))
	}
	d := &Deps{DB: db, Gallery: &GalleryStore{Cache: cache, DB: db}, Hydrator: &resourceHydrator{recordingHydrator: &recordingHydrator{page: &hydrate.Page{}}},
		Models: fakeModels{posts: map[int]int{2113501: 2113601, 2113502: 2113602}, versions: map[int]int{2113601: 2113701, 2113602: 2113702}},
		Config: Config{CreatorPromotions: PromotionsOff}, Now: func() time.Time { return time.Unix(0, 0) }}
	in, err := ParseGallery(parseObj(t, input), postIDOn)
	if err != nil {
		t.Fatalf("%s: parse: %v", input, err)
	}
	res, err := Serve(context.Background(), d, Request{Input: in, Viewer: viewer})
	return res, sqls, args, err
}

// On the Postgres path a model gallery with a post scope pages the post's images in the sort's order.
func TestServeGalleryPostIDPostgresPage(t *testing.T) {
	_, sqls, args, err := postGallery(t, `{"modelId":2113701,"modelVersionId":2113601,"limit":10,"postId":2113501}`, nil)
	if err != nil {
		t.Fatalf("serve: %v", err)
	}
	if len(sqls) != 1 || !strings.Contains(sqls[0], `i."postId" = $`) || !hasArg(args[0], 2113501) || strings.Contains(sqls[0], `ORDER BY i."index"`) {
		t.Fatalf("page SQL %v args %v: want the post clause for 2113501 in the sort's order", sqls, args)
	}
}

// The post's own version's model gates the gallery too (resolveImageModelIds): a post on a model
// withheld from the viewer, or a post the caches do not hold, empties the gallery before any page
// query; a moderator is not gated.
func TestServeGalleryPostIDGates(t *testing.T) {
	for _, c := range []struct {
		name   string
		input  string
		viewer *Viewer
		pages  int
	}{
		{"a post on a taken-down model, signed out", `{"modelId":2113701,"modelVersionId":2113601,"limit":10,"postId":2113502}`, nil, 0},
		{"a post the caches do not hold", `{"modelId":2113701,"modelVersionId":2113601,"limit":10,"postId":2113509}`, nil, 0},
		{"a post on a taken-down model, its owner", `{"modelId":2113701,"modelVersionId":2113601,"limit":10,"postId":2113502}`, &Viewer{ID: 2113902}, 1},
		{"a moderator", `{"modelId":2113701,"modelVersionId":2113601,"limit":10,"postId":2113502}`, &Viewer{ID: 1, IsModerator: true}, 1},
	} {
		res, sqls, _, err := postGallery(t, c.input, c.viewer)
		if err != nil || len(sqls) != c.pages || (c.pages == 0 && (res == nil || len(res.Items) != 0)) {
			t.Errorf("%s: result %+v, err %v, page queries %d; want %d", c.name, res, err, len(sqls), c.pages)
		}
	}
}
