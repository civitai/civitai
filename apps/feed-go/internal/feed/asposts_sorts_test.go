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
		_, queries, err := serveSorted(t, `{"model3dId":5,"limit":10,"sort":"`+s+`"}`, &Deps{Hydrator: model3dServed5, Config: Config{ImageIndexFeed: true}})
		a, ok := nodeanswer.From(err)
		if !ok || a.Kind != nodeanswer.GallerySort || a.Status != http.StatusBadRequest || a.TRPCCode != "BAD_REQUEST" || a.TRPCMessage != msg || len(queries) != 0 {
			t.Errorf("%s: err %v answer %+v queries %v; want the 400 %q and no feed call", s, err, a, queries, msg)
		}
	}
	// A refusal the mapper reaches first is its empty page, not the 400 (generation: input:generation).
	res, queries, err := serveSorted(t, `{"model3dId":5,"limit":10,"sort":"Random","generation":["txt2img"]}`, &Deps{Hydrator: model3dServed5, Config: Config{ImageIndexFeed: true}})
	if err != nil || res == nil || len(res.Items) != 0 || len(queries) != 0 {
		t.Fatalf("an earlier refusal: result %+v err %v queries %v; want the empty page", res, err, queries)
	}
}

// The Postgres path (getAllImages orders neither sort without a collection) is not answered here.
func TestServeGalleryUnmappedSortPostgresNotAnswered(t *testing.T) {
	if _, _, err := serveSorted(t, `{"model3dId":5,"limit":10,"sort":"Random"}`, &Deps{Hydrator: model3dServed5, Config: Config{}}); fallback.Reason(err) != "gallery-sort-query" {
		t.Errorf("Postgres path: %v, want gallery-sort-query", err)
	}
}

// galleryVersion is model 2119701 (version 2119601) with the given gallery settings entry, on the feed
// path with sponsored posts off, and the blocked tags 5161 and 5351.
func galleryVersion(settings string) func() *Deps {
	db := &testkit.DB{Routes: []testkit.Route{
		{Match: `SELECT "modelId" FROM "ModelVersion" WHERE id = $1`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"modelId"}, []any{2119701}), nil
		}},
		{Match: `SELECT "userId", mode::text, poi FROM "Model"`, Rows: func([]any) (*testkit.Rows, error) {
			return testkit.NewRows([]string{"userId", "mode", "poi"}, []any{2119901, nil, false}), nil
		}},
	}}
	cache := testkit.NewRedis()
	cache.SetString(hydrate.GallerySettingsKey("", 2119701), []byte(settings))
	cache.SetString(BlockedTagsKey, []byte(`[{"id":5161,"name":"a"},{"id":5351,"name":"b"}]`))
	return func() *Deps {
		return &Deps{Hydrator: model3dServed5, DB: db, Gallery: &GalleryStore{Cache: cache, DB: db}, Blocked: &BlockedTags{Cache: cache},
			Config: Config{ImageIndexFeed: true, CreatorPromotions: PromotionsOff}}
	}
}

func wantSortAnswer(t *testing.T, name string, err error, queries []string, msg string) {
	t.Helper()
	a, ok := nodeanswer.From(err)
	if !ok || a.Kind != nodeanswer.GallerySort || a.Status != http.StatusBadRequest || a.TRPCCode != "BAD_REQUEST" || a.TRPCMessage != msg || len(queries) != 0 {
		t.Errorf("%s: err %v answer %+v queries %v; want the 400 %q and no feed call", name, err, a, queries, msg)
	}
}

// A version's first page: the pinned posts' getAllImages call refuses the sort first, with its own
// message (Recently Added ahead of the blocked-tag check, Random past it). Without pinned or sponsored
// posts the page's mapper answers; a later page never fetches them.
func TestServeGalleryUnmappedSortVersionFirstPage(t *testing.T) {
	const version = `{"modelId":2119701,"modelVersionId":2119601,"limit":10`
	pinned := galleryVersion(`{"sfwHeld":false,"pinnedPosts":{"2119601":[2119801]}}`)
	none := galleryVersion(`{"sfwHeld":false,"pinnedPosts":{}}`)
	for _, s := range []string{"Random", "Recently Added"} {
		_, queries, err := serveSorted(t, version+`,"sort":"`+s+`"}`, pinned())
		wantSortAnswer(t, s+" pinned", err, queries, s+" sort requires a collectionId")
		_, queries, err = serveSorted(t, version+`,"sort":"`+s+`"}`, none())
		wantSortAnswer(t, s+" nothing pinned", err, queries, `Sort "`+s+`" is not supported`)
		_, queries, err = serveSorted(t, version+`,"sort":"`+s+`","cursor":"feed:1700:20"}`, pinned())
		wantSortAnswer(t, s+" later page", err, queries, `Sort "`+s+`" is not supported`)
	}
	// Every requested tag blocked: Recently Added's pinned call refuses before its blocked-tag check;
	// Random's returns its empty page, and so does the page.
	_, queries, err := serveSorted(t, version+`,"sort":"Recently Added","tags":[5161,5351]}`, pinned())
	wantSortAnswer(t, "Recently Added all blocked", err, queries, "Recently Added sort requires a collectionId")
	res, queries, err := serveSorted(t, version+`,"sort":"Random","tags":[5161,5351]}`, pinned())
	if err != nil || res == nil || len(res.Items) != 0 || len(queries) != 0 {
		t.Errorf("Random all blocked: result %+v err %v queries %v; want the empty page", res, err, queries)
	}
	res, queries, err = serveSorted(t, version+`,"sort":"Recently Added","tags":[5161,5351]}`, none())
	if err != nil || res == nil || len(res.Items) != 0 || len(queries) != 0 {
		t.Errorf("Recently Added all blocked, nothing pinned: result %+v err %v queries %v; want the empty page", res, err, queries)
	}
}

// sponsoredWouldFetch is loadFirstPage's decision to run the sponsored getAllImages call: a live pick
// the viewer's level holds, for a viewer the flag gives sponsored posts, not already pinned.
func TestSponsoredWouldFetch(t *testing.T) {
	preCap := 1 | 4 | 8
	args := func(a PromotionAudience, v *Viewer, pinned []int) firstPageArgs {
		return firstPageArgs{promotions: liveRun(), audience: a, viewer: v, modelID: 7, modelVersionID: 9,
			pinnedIDs: pinned, browsingLevel: 1, preCap: &preCap, now: firstPageNow}
	}
	mod := &Viewer{ID: 3, IsModerator: true}
	for _, c := range []struct {
		name   string
		a      firstPageArgs
		want   bool
		reason string
	}{
		{"live pick, on for the viewer", args(PromotionsModsTesters, mod, nil), true, ""},
		{"off for the viewer (signed out)", args(PromotionsModsTesters, nil, nil), false, ""},
		{"flag off", args(PromotionsOff, mod, nil), false, ""},
		{"already pinned", args(PromotionsModsTesters, mod, []int{40}), false, ""},
		{"audience unknown", args(PromotionsUnknown, mod, nil), false, "sponsored-post"},
	} {
		got, err := sponsoredWouldFetch(context.Background(), c.a)
		if got != c.want || fallback.Reason(err) != c.reason {
			t.Errorf("%s: %v %v, want %v reason %q", c.name, got, err, c.want, c.reason)
		}
	}
	noVersion := args(PromotionsModsTesters, mod, nil)
	noVersion.modelVersionID = 0
	if got, err := sponsoredWouldFetch(context.Background(), noVersion); got || err != nil {
		t.Errorf("no version: %v %v, want no fetch", got, err)
	}
}

// Random on a version's first page where getAllImages answers before its refusal: a username scope
// (resolved first, a miss its 404) and a moderator's level of unselectable bits only (its empty page).
// Both are the app's; gallery-sort-query here comes ahead of the username lookup's own hand-back.
func TestServeGalleryUnmappedSortRandomAnsweredFirstFallsBack(t *testing.T) {
	ports := GalleryPorts{UnmappedSorts: true, Creator: true}
	mod := &Viewer{ID: 3, IsModerator: true}
	for _, c := range []struct {
		name, input string
		viewer      *Viewer
	}{
		{"username", `,"username":"someone"}`, nil},
		{"unselectable level", `,"browsingLevel":32}`, mod},
	} {
		d := galleryVersion(`{"sfwHeld":false,"pinnedPosts":{"2119601":[2119801]}}`)()
		d.Now = func() time.Time { return time.Unix(0, 0) }
		d.Feed = &fakeFeed{answers: map[string]feedsvc.Answer{}}
		in, err := ParseGallery(parseObj(t, `{"modelId":2119701,"modelVersionId":2119601,"limit":10,"sort":"Random"`+c.input), ports)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if _, err := Serve(context.Background(), d, Request{Input: in, Viewer: c.viewer}); fallback.Reason(err) != "gallery-sort-query" {
			t.Errorf("%s: %v, want gallery-sort-query", c.name, err)
		}
	}
}
