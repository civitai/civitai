package feed

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

var sortsOn = GalleryPorts{UnmappedSorts: true}

// Off (the default), Random and Recently Added fall back as before. An invariant guard.
func TestGalleryUnmappedSortsPortOffFallsBackAsBefore(t *testing.T) {
	for _, s := range []string{"Random", "Recently Added"} {
		if _, err := ParseGallery(parseObj(t, `{"sort":"`+s+`"}`), GalleryPorts{}); fallback.Reason(err) != "input-sort" {
			t.Errorf("%s off: %v, want input-sort", s, err)
		}
	}
}

// On, the two unmapped sorts are read (the rest of the input with the default sort); any other unknown
// sort still falls back.
func TestParseGalleryUnmappedSorts(t *testing.T) {
	for _, s := range []string{"Random", "Recently Added"} {
		in, err := ParseGallery(parseObj(t, `{"sort":"`+s+`","limit":4}`), sortsOn)
		if err != nil || in.UnmappedSort != s || in.Sort != imagesDefaults.sort || in.Limit != 4 {
			t.Errorf("%s: %+v, %v", s, in, err)
		}
	}
	if _, err := ParseGallery(parseObj(t, `{"sort":"Hot"}`), sortsOn); fallback.Reason(err) != "input-sort" {
		t.Fatalf("Hot: %v, want input-sort", err)
	}
}

func serveSorted(t *testing.T, input string, d *Deps) (*Result, []string, error) {
	t.Helper()
	feed := &fakeFeed{answers: map[string]feedsvc.Answer{}}
	if d.Config.ImageIndexFeed {
		d.Feed = feed
	}
	d.Now = func() time.Time { return time.Unix(0, 0) }
	in, err := ParseGallery(parseObj(t, input), sortsOn)
	if err != nil {
		t.Fatalf("%s: %v", input, err)
	}
	res, err := Serve(context.Background(), d, Request{Input: in})
	return res, feed.queries, err
}

// The feed path: the mapper rejects the sort before any call, the app's 400 with its own message.
func TestServeGalleryUnmappedSortAnswered(t *testing.T) {
	for s, msg := range map[string]string{"Random": `Sort "Random" is not supported`, "Recently Added": `Sort "Recently Added" is not supported`} {
		_, queries, err := serveSorted(t, `{"model3dId":5,"limit":10,"sort":"`+s+`"}`, &Deps{Config: Config{ImageIndexFeed: true}})
		a, ok := nodeanswer.From(err)
		if !ok || a.Kind != nodeanswer.GallerySort || a.Status != http.StatusBadRequest || a.TRPCCode != "BAD_REQUEST" || a.TRPCMessage != msg || len(queries) != 0 {
			t.Errorf("%s: err %v answer %+v queries %v; want the 400 %q and no feed call", s, err, a, queries, msg)
		}
	}
	// A refusal the mapper reaches first is its empty page, not the 400 (generation: input:generation).
	res, queries, err := serveSorted(t, `{"model3dId":5,"limit":10,"sort":"Random","generation":["txt2img"]}`, &Deps{Config: Config{ImageIndexFeed: true}})
	if err != nil || res == nil || len(res.Items) != 0 || len(queries) != 0 {
		t.Fatalf("an earlier refusal: result %+v err %v queries %v; want the empty page", res, err, queries)
	}
}

// The Postgres path, and a version's first page (whose pinned and sponsored getAllImages calls the app
// runs before the page), are not answered here.
func TestServeGalleryUnmappedSortNotAnswered(t *testing.T) {
	if _, _, err := serveSorted(t, `{"model3dId":5,"limit":10,"sort":"Random"}`, &Deps{Config: Config{}}); fallback.Reason(err) != "gallery-sort-query" {
		t.Errorf("Postgres path: %v, want gallery-sort-query", err)
	}
	db := &testkit.DB{Routes: []testkit.Route{
		{Match: `SELECT "modelId" FROM "ModelVersion" WHERE id = $1`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"modelId"}, []any{2119701}), nil
		}},
		{Match: `SELECT "userId", mode::text, poi FROM "Model"`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"userId", "mode", "poi"}, []any{2119901, nil, false}), nil
		}},
	}}
	cache := testkit.NewRedis()
	cache.SetString(hydrate.GallerySettingsKey("", 2119701), []byte(`{"sfwHeld":false,"pinnedPosts":{}}`))
	gallery := func() *Deps {
		return &Deps{DB: db, Gallery: &GalleryStore{Cache: cache, DB: db}, Config: Config{ImageIndexFeed: true}}
	}
	if _, queries, err := serveSorted(t, `{"modelId":2119701,"modelVersionId":2119601,"limit":10,"sort":"Random"}`, gallery()); fallback.Reason(err) != "gallery-sort-query" || len(queries) != 0 {
		t.Errorf("a version's first page: err %v queries %v, want gallery-sort-query and no feed call", err, queries)
	}
	_, _, err := serveSorted(t, `{"modelId":2119701,"modelVersionId":2119601,"limit":10,"sort":"Random","cursor":"feed:1700:20"}`, gallery())
	if a, ok := nodeanswer.From(err); !ok || a.Kind != nodeanswer.GallerySort {
		t.Errorf("a later page of a version: err %v, want the 400", err)
	}
}
