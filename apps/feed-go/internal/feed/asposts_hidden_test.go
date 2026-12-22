package feed

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

var hiddenOn = GalleryPorts{Hidden: true}

// Off (the default), `hidden: true` falls back as before the port; false was, and stays, nothing. An
// invariant guard: base fell back the same way.
func TestGalleryHiddenPortOffFallsBackAsBefore(t *testing.T) {
	if _, err := ParseGallery(parseObj(t, `{"hidden":true,"modelId":7}`), GalleryPorts{}); fallback.Reason(err) != "input-hidden" {
		t.Errorf("off: %v, want input-hidden", err)
	}
	if in, err := ParseGallery(parseObj(t, `{"hidden":false}`), GalleryPorts{}); err != nil || in.Hidden {
		t.Errorf("hidden false off: %+v, %v", in, err)
	}
}

// On, `hidden` is z.boolean().optional(): a boolean or absent, anything else the BAD_REQUEST. A true
// one makes the answer viewer-scoped (never edge-cached), with or without a model.
func TestParseGalleryHidden(t *testing.T) {
	for input, want := range map[string]bool{`{"hidden":true}`: true, `{"hidden":false}`: false, `{}`: false} {
		in, err := ParseGallery(parseObj(t, input), hiddenOn)
		if err != nil || in.Hidden != want || in.ViewerScopedGallery() != want {
			t.Errorf("%s: %+v, %v, want Hidden and ViewerScopedGallery %v", input, in, err, want)
		}
	}
	for _, input := range []string{`{"hidden":null}`, `{"hidden":"true"}`, `{"hidden":1}`} {
		if _, err := ParseGallery(parseObj(t, input), hiddenOn); fallback.Reason(err) != "input-invalid" {
			t.Errorf("%s: %v, want input-invalid", input, err)
		}
	}
}

// `ids` as mapSearchInputToFeedQuery sends it: the positive ones, the first 200, after `techniques` and
// before the post ids; only impossible ids are refused (`ids:none`, an empty page), after `tags:none`
// and before `tags>100`.
func TestMapIDs(t *testing.T) {
	got, refusal := feedsvc.Map(feedsvc.Query{BrowsingLevel: 1, ModelVersionID: 9, IDs: []int{2114001, 0, -3, 2114002},
		Techniques: []int{3}, PostIDs: []int{2114501}, Sort: "Newest", Limit: 2})
	if want := "levels=1&versionIds=9&techniques=3&ids=2114001%2C2114002&postIds=2114501&sort=newest&limit=2"; refusal != nil || got != want {
		t.Fatalf("ids: got %q refusal %+v, want %q", got, refusal, want)
	}
	many := make([]int, 201)
	for i := range many {
		many[i] = i + 1
	}
	got, refusal = feedsvc.Map(feedsvc.Query{BrowsingLevel: 1, ModelVersionID: 9, IDs: many, Sort: "Newest", Limit: 2})
	if refusal != nil || !strings.Contains(got, "%2C199%2C200&") || strings.Contains(got, "%2C201&") {
		t.Fatalf("201 ids: got %q refusal %+v, want the first 200", got, refusal)
	}
	for _, c := range []struct {
		name   string
		q      feedsvc.Query
		reason string
	}{
		{"only impossible ids", feedsvc.Query{BrowsingLevel: 1, ModelVersionID: 9, IDs: []int{0, -1}, Sort: "Newest"}, "ids:none"},
		{"tags:none first", feedsvc.Query{BrowsingLevel: 1, ModelVersionID: 9, Tags: []int{0}, IDs: []int{0}, Sort: "Newest"}, "tags:none"},
		{"ids:none before tags>100", feedsvc.Query{BrowsingLevel: 1, ModelVersionID: 9, Tags: many, IDs: []int{0}, Sort: "Newest"}, "ids:none"},
	} {
		if _, refusal := feedsvc.Map(c.q); refusal == nil || refusal.Reason != c.reason || refusal.Rejected {
			t.Errorf("%s: refusal %+v, want %s (an empty page)", c.name, refusal, c.reason)
		}
	}
}

// hiddenFixture is a model gallery (model 2114701, version 2114601, owned by 2114901) whose settings
// hide two images on the version and pin one post.
type hiddenFixture struct {
	db      *testkit.DB
	feed    *fakeFeed
	pageSQL []string
}

func newHiddenFixture() *hiddenFixture {
	f := &hiddenFixture{feed: &fakeFeed{answers: map[string]feedsvc.Answer{}}}
	f.db = &testkit.DB{Routes: []testkit.Route{
		{Match: `SELECT "modelId" FROM "ModelVersion" WHERE id = $1`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"modelId"}, []any{2114701}), nil
		}},
		{Match: `SELECT "userId" FROM "Model" WHERE id = $1`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"userId"}, []any{2114901}), nil
		}},
		{Match: `SELECT "userId", mode::text, poi FROM "Model"`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"userId", "mode", "poi"}, []any{2114901, nil, false}), nil
		}},
		{Match: `"cursorId"`, SQLRows: func(sql string, _ []any) (*testkit.Rows, error) {
			f.pageSQL = append(f.pageSQL, sql)
			return testkit.NewRows(nil), nil
		}},
	}}
	return f
}

func (f *hiddenFixture) serve(t *testing.T, input, settings string, viewer *Viewer) (*Result, error) {
	t.Helper()
	cache := testkit.NewRedis()
	cache.SetString(hydrate.GallerySettingsKey("", 2114701), []byte(settings))
	// Sponsored posts off: getSponsoredGalleryPost returns before it reads anything.
	d := &Deps{DB: f.db, Feed: f.feed, Gallery: &GalleryStore{Cache: cache, DB: f.db}, Hydrator: &resourceHydrator{recordingHydrator: &recordingHydrator{page: &hydrate.Page{}}}, Model3Ds: model3dServed5,
		Config: Config{ImageIndexFeed: true, LazyPostImages: true, CreatorPromotions: PromotionsOff}, Now: func() time.Time { return time.Unix(0, 0) }}
	in, err := ParseGallery(parseObj(t, input), hiddenOn)
	if err != nil {
		t.Fatalf("%s: parse: %v", input, err)
	}
	return Serve(context.Background(), d, Request{Input: in, Viewer: viewer})
}

// servePostgres is serve on the Postgres path; lazy: LazyPostImages (each post completed).
func (f *hiddenFixture) servePostgres(t *testing.T, input, settings string, lazy bool, viewer *Viewer) (*Result, error) {
	t.Helper()
	cache := testkit.NewRedis()
	cache.SetString(hydrate.GallerySettingsKey("", 2114701), []byte(settings))
	page := &hydrate.Page{Basic: map[int]hydrate.BasicUser{5: {ID: 5, Username: "alice"}}}
	d := &Deps{DB: f.db, Gallery: &GalleryStore{Cache: cache, DB: f.db}, Hydrator: &resourceHydrator{recordingHydrator: &recordingHydrator{page: page}}, Model3Ds: model3dServed5,
		Config: Config{LazyPostImages: lazy, CreatorPromotions: PromotionsOff}, Now: func() time.Time { return time.Date(2025, 1, 1, 0, 0, 0, 0, time.UTC) }}
	in, err := ParseGallery(parseObj(t, input), hiddenOn)
	if err != nil {
		t.Fatalf("%s: parse: %v", input, err)
	}
	return Serve(context.Background(), d, Request{Input: in, Viewer: viewer})
}

func (f *hiddenFixture) ownerReads() int {
	n := 0
	for _, sql := range f.db.Calls {
		if strings.Contains(sql, `SELECT "userId" FROM "Model" WHERE id = $1`) {
			n++
		}
	}
	return n
}

const hiddenSettings = `{"sfwHeld":false,"pinnedPosts":{"2114601":[2114501]},"hiddenImages":{"2114601":[2114001,2114002]}}`

// The owner's hidden view: only the model's owner or a moderator gets anything; the page asks the feed
// for the version's hidden images (`ids`), the pinned posts are fetched without them.
func TestServeGalleryHiddenView(t *testing.T) {
	const input = `{"modelId":2114701,"modelVersionId":2114601,"limit":10,"hidden":true}`
	for _, c := range []struct {
		name       string
		viewer     *Viewer
		feedCall   bool
		ownerReads int
	}{
		{"the owner", &Viewer{ID: 2114901}, true, 1},
		{"a moderator (no owner read)", &Viewer{ID: 2114902, IsModerator: true}, true, 0},
		{"another user", &Viewer{ID: 2114902}, false, 1},
		{"signed out", nil, false, 1},
	} {
		f := newHiddenFixture()
		res, err := f.serve(t, input, hiddenSettings, c.viewer)
		if f.ownerReads() != c.ownerReads {
			t.Errorf("%s: owner reads %d, want %d", c.name, f.ownerReads(), c.ownerReads)
		}
		if !c.feedCall {
			if err != nil || res == nil || len(res.Items) != 0 || !res.NextCursor.None() || len(f.feed.queries) != 0 || len(f.pageSQL) != 0 {
				t.Errorf("%s: result %+v, err %v, feed %v, page SQL %d; want an empty gallery and nothing read", c.name, res, err, f.feed.queries, len(f.pageSQL))
			}
			continue
		}
		// The fake feed answers 400: the call is made, then handed back (feed-status).
		if fallback.Reason(err) != "feed-status" || len(f.feed.queries) != 1 || !strings.Contains(f.feed.queries[0], "&ids=2114001%2C2114002&") {
			t.Errorf("%s: err %v, feed queries %v; want one call carrying the hidden ids", c.name, err, f.feed.queries)
		}
		if len(f.pageSQL) != 1 || strings.Contains(f.pageSQL[0], `i."id" = ANY(`) || !strings.Contains(f.pageSQL[0], `i."postId" = ANY(`) {
			t.Errorf("%s: pinned SQL %v; want the pinned post fetched without the hidden ids", c.name, f.pageSQL)
		}
	}
}

// Node's `hiddenImages[modelVersionId] ?? []`: a version that hides nothing, or no version, is no `ids`
// filter at all (the whole gallery); `hidden` without a model is not the hidden view (no owner read).
func TestServeGalleryHiddenWithoutHiddenImages(t *testing.T) {
	for _, c := range []struct {
		name, input, settings string
		ownerReads            int
	}{
		{"a version hiding nothing", `{"modelId":2114701,"modelVersionId":2114601,"limit":10,"hidden":true}`, `{"sfwHeld":false,"pinnedPosts":{},"hiddenImages":{"2114602":[2114003]}}`, 1},
		{"no settings for the model", `{"modelId":2114701,"modelVersionId":2114601,"limit":10,"hidden":true}`, `{"none":true,"hiddenTags":[],"hiddenUsers":[],"hiddenImages":{},"pinnedPosts":{}}`, 1},
		{"no model", `{"model3dId":5,"limit":10,"hidden":true}`, `{"none":true}`, 0},
	} {
		f := newHiddenFixture()
		_, err := f.serve(t, c.input, c.settings, &Viewer{ID: 2114901})
		if fallback.Reason(err) != "feed-status" || len(f.feed.queries) != 1 || strings.Contains(f.feed.queries[0], "ids=") || f.ownerReads() != c.ownerReads {
			t.Errorf("%s: err %v, feed queries %v, owner reads %d; want one call without ids and %d owner reads", c.name, err, f.feed.queries, f.ownerReads(), c.ownerReads)
		}
	}
}

// A post hidden whole is stored as its id, never as its image ids (the settings are public), so the
// hidden view reads the post's images itself and lists them beside the images hidden one by one.
func TestServeGalleryHiddenViewListsHiddenPosts(t *testing.T) {
	const input = `{"modelId":2114701,"modelVersionId":2114601,"limit":10,"hidden":true}`
	for _, c := range []struct {
		name, settings, wantIDs string
		postReads               int
	}{
		{"a hidden post on the version", `{"sfwHeld":false,"pinnedPosts":{},"hiddenImages":{"2114601":[2114001]},"hiddenPosts":{"2114601":[2114502]}}`, "&ids=2114001%2C2114003%2C2114004&", 1},
		{"a hidden post on another version", `{"sfwHeld":false,"pinnedPosts":{},"hiddenImages":{"2114601":[2114001]},"hiddenPosts":{"2114602":[2114502]}}`, "&ids=2114001&", 0},
	} {
		f := newHiddenFixture()
		postReads := 0
		f.db.Routes = append([]testkit.Route{{Match: `SELECT id FROM "Image" WHERE "postId" = ANY($1)`, Rows: func(args []any) (*testkit.Rows, error) {
			postReads++
			return testkit.NewRows([]string{"id"}, []any{2114003}, []any{2114001}, []any{2114004}), nil
		}}}, f.db.Routes...)
		_, err := f.serve(t, input, c.settings, &Viewer{ID: 2114901})
		if fallback.Reason(err) != "feed-status" || len(f.feed.queries) != 1 || !strings.Contains(f.feed.queries[0], c.wantIDs) || postReads != c.postReads {
			t.Errorf("%s: err %v, feed queries %v, post reads %d; want one call carrying %q and %d post reads", c.name, err, f.feed.queries, postReads, c.wantIDs, c.postReads)
		}
	}
}

// Outside the hidden view the server drops the version's hidden posts and hidden images: their media
// are not on the page (the client filters them too), nor on a pinned post, and a post left with none is
// off the page. With lazy post images a completion brings a post's hidden image back, and it is dropped
// again.
func TestServeGalleryDropsHiddenPostsAndImages(t *testing.T) {
	const settings = `{"sfwHeld":false,"pinnedPosts":{"2114601":[2114506,2114507]},"hiddenImages":{"2114601":[2114002,2114005,2114008]},"hiddenPosts":{"2114601":[2114502,2114506]}}`
	for _, lazy := range []bool{false, true} {
		f := newHiddenFixture()
		f.db.Routes = append([]testkit.Route{
			{Match: `"cursorId"`, SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
				if strings.Contains(fmt.Sprint(args), "2114506") {
					// The pinned posts: 2114506 is hidden whole, 2114507 holds a hidden image.
					return infRows([]RawImage{infRow(2114006, 2114506), infRow(2114007, 2114507), infRow(2114008, 2114507)}, false), nil
				}
				if strings.Contains(sql, `i."postId" = ANY(`) {
					// The completion: post 2114501's hidden 2114002 comes back.
					return infRows([]RawImage{infRow(2114001, 2114501), infRow(2114002, 2114501), infRow(2114004, 2114504)}, false), nil
				}
				// Post 2114502 is hidden whole; post 2114503 holds only a hidden image.
				rows := []RawImage{infRow(2114001, 2114501), infRow(2114003, 2114502), infRow(2114005, 2114503), infRow(2114004, 2114504)}
				if !lazy {
					rows = append(rows, infRow(2114002, 2114501))
				}
				return infRows(rows, false), nil
			}},
			{Match: `FROM "ResourceReview" rr`, Rows: func([]any) (*testkit.Rows, error) { return testkit.NewRows(nil), nil }},
			{Match: `FROM "ImageResourceNew"`, Rows: func([]any) (*testkit.Rows, error) { return testkit.NewRows(nil), nil }},
		}, f.db.Routes...)
		res, err := f.servePostgres(t, `{"modelId":2114701,"modelVersionId":2114601,"limit":10}`, settings, lazy, &Viewer{ID: 2114902})
		if err != nil {
			t.Fatalf("lazy %v: serve: %v", lazy, err)
		}
		if got, want := postImages(t, res.Items), "2114501:[2114001] 2114504:[2114004] 2114507:[2114007]"; got != want {
			t.Errorf("lazy %v: page = %s, want %s", lazy, got, want)
		}
	}
}

// postImages renders a page's posts as "postId:[imageId ...]", sorted by post id.
func postImages(t *testing.T, items []any) string {
	t.Helper()
	out := make([]string, 0, len(items))
	for _, item := range items {
		post := item.(superjson.Object)
		postID, _ := post.Get("postId")
		images, _ := post.Get("images")
		var ids []string
		for _, img := range images.([]any) {
			id, _ := img.(superjson.Object).Get("id")
			ids = append(ids, fmt.Sprint(id))
		}
		out = append(out, fmt.Sprintf("%v:%v", postID, ids))
	}
	sort.Strings(out)
	return strings.Join(out, " ")
}
