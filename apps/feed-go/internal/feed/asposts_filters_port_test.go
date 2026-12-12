package feed

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

var filtersOn = GalleryPorts{FilterKeys: true, Creator: true}

// Off (the default), each filter-store key falls back as before the port. An invariant guard.
func TestGalleryFilterKeysPortOffFallsBackAsBefore(t *testing.T) {
	for _, k := range []string{"followed", "notPublished", "pending", "poiOnly", "minorOnly"} {
		if _, err := ParseGallery(parseObj(t, `{"`+k+`":true}`), GalleryPorts{}); fallback.Reason(err) != "input-"+k {
			t.Errorf("%s off: %v, want input-%s", k, err, k)
		}
	}
}

// On: `notPublished` coerced (JS truthiness), the others strict booleans; each truthy one makes the
// answer viewer-scoped.
func TestParseGalleryFilterKeys(t *testing.T) {
	in, err := ParseGallery(parseObj(t, `{"followed":true,"notPublished":"no","pending":true,"poiOnly":true,"minorOnly":false}`), filtersOn)
	if err != nil {
		t.Fatal(err)
	}
	if f := in.Filters; !f.Followed || !f.NotPublished || !f.Pending || !f.PoiOnly || f.MinorOnly || f.BaseModels != nil {
		t.Fatalf("filters %+v, want followed, notPublished, pending, poiOnly", in.Filters)
	}
	bm, err := ParseGallery(parseObj(t, `{"baseModels":["SDXL 1.0","","SDXL 1.0"]}`), filtersOn)
	if err != nil || len(bm.Filters.BaseModels) != 3 || bm.Filters.BaseModels[1] != "" {
		t.Fatalf("baseModels: %+v, %v; want kept as sent", bm, err)
	}
	for _, bad := range []string{`{"baseModels":null}`, `{"baseModels":"SDXL 1.0"}`, `{"baseModels":[1]}`} {
		if _, err := ParseGallery(parseObj(t, bad), filtersOn); fallback.Reason(err) != "input-invalid" {
			t.Errorf("%s: %v, want input-invalid", bad, err)
		}
	}
	for _, k := range []string{"followed", "pending", "poiOnly", "minorOnly"} {
		one, err := ParseGallery(parseObj(t, `{"`+k+`":true}`), filtersOn)
		if err != nil || !one.ViewerScopedGallery() {
			t.Errorf("%s true: viewer-scoped %v, err %v; want true", k, one != nil && one.ViewerScopedGallery(), err)
		}
		for _, bad := range []string{"null", `"true"`, "1"} {
			if _, err := ParseGallery(parseObj(t, `{"`+k+`":`+bad+`}`), filtersOn); fallback.Reason(err) != "input-invalid" {
				t.Errorf("%s %s: %v, want input-invalid", k, bad, err)
			}
		}
	}
	if in, err := ParseGallery(parseObj(t, `{"notPublished":0}`), filtersOn); err != nil || in.Filters.NotPublished || in.ViewerScopedGallery() {
		t.Fatalf("notPublished 0: %+v, %v; want false, not viewer-scoped", in, err)
	}
}

// getAllImages: an honoured `notPublished` replaces the published clause (drafts only), whatever
// `pending` says; `poiOnly` / `minorOnly` only for a moderator.
func TestBuildGalleryFilterClauses(t *testing.T) {
	base := ImagesQuery{Limit: 10, Sort: SortNewest, BrowsingLevel: 1, Model3DID: 5}
	// Honoured: the creator scope is the viewer's own (canRequestUnpublished).
	draft := base
	draft.NotPublished, draft.Pending, draft.ViewerID, draft.TargetUserID = true, true, 2118901, 2118901
	if sql := draft.Build().SQL; !strings.Contains(sql, `(p."publishedAt" IS NULL)`) || strings.Contains(sql, `(p."publishedAt" < now())`) {
		t.Fatalf("notPublished: want the draft clause only:\n%s", sql)
	}
	mod := base
	mod.PoiOnly, mod.MinorOnly, mod.IsModerator = true, true, true
	if sql := mod.Build().SQL; !strings.Contains(sql, `(i."poi" = TRUE)`) || !strings.Contains(sql, `(i."minor" = TRUE)`) {
		t.Fatalf("moderator poi/minor: want both clauses:\n%s", sql)
	}
	user := mod
	user.IsModerator = false
	if sql := user.Build().SQL; strings.Contains(sql, `(i."poi" = TRUE)`) || strings.Contains(sql, `(i."minor" = TRUE)`) {
		t.Fatalf("non-moderator poi/minor: want neither clause:\n%s", sql)
	}
}

// The mapper's `visibility`: `notPublished` first, refused without a creator.
func TestMapNotPublished(t *testing.T) {
	if _, r := feedsvc.Map(feedsvc.Query{BrowsingLevel: 1, ModelVersionID: 9, NotPublished: true, Scheduled: true, Sort: "Newest"}); r == nil || r.Reason != "flag:unpublished:no-user" || r.Rejected {
		t.Fatalf("no creator: refusal %+v, want flag:unpublished:no-user", r)
	}
	got, r := feedsvc.Map(feedsvc.Query{BrowsingLevel: 1, UserID: 2118901, Model3DID: 5, NotPublished: true, Scheduled: true, Sort: "Newest", Limit: 2})
	if want := "levels=1&userIds=2118901&model3dIds=5&visibility=unpublished&sort=newest&limit=2"; r != nil || got != want {
		t.Fatalf("creator: got %q refusal %+v, want %q", got, r, want)
	}
}

// The feed path: `pending` and an unscoped `notPublished` are the mapper's empty page (no feed call);
// `followed` changes nothing in the query (the handler sends false).
func TestServeGalleryFilterKeysFeedPage(t *testing.T) {
	serve := func(input string) ([]string, error) {
		t.Helper()
		feed := &fakeFeed{answers: map[string]feedsvc.Answer{}}
		d := &Deps{Model3Ds: model3dServed5, Feed: feed, Config: Config{ImageIndexFeed: true}, Now: func() time.Time { return time.Unix(0, 0) }}
		in, err := ParseGallery(parseObj(t, input), filtersOn)
		if err != nil {
			t.Fatalf("%s: %v", input, err)
		}
		_, err = Serve(context.Background(), d, Request{Input: in, Viewer: &Viewer{ID: 2118901}})
		return feed.queries, err
	}
	for _, input := range []string{`{"model3dId":5,"limit":10,"pending":true}`, `{"model3dId":5,"limit":10,"notPublished":true}`} {
		if queries, err := serve(input); err != nil || len(queries) != 0 {
			t.Errorf("%s: err %v, queries %v; want an empty page and no feed call", input, err, queries)
		}
	}
	plain, _ := serve(`{"model3dId":5,"limit":10}`)
	followed, err := serve(`{"model3dId":5,"limit":10,"followed":true}`)
	if fallback.Reason(err) != "feed-status" || len(plain) != 1 || len(followed) != 1 || plain[0] != followed[0] {
		t.Fatalf("followed: queries %v vs plain %v, err %v; want the same single call", followed, plain, err)
	}
}

// On the Postgres path `notPublished` is honoured for a moderator or the viewer's own creator scope
// only (canRequestUnpublished); anyone else gets the published clause.
func TestServeGalleryNotPublishedAuthorization(t *testing.T) {
	for _, c := range []struct {
		name, input string
		viewer      *Viewer
		draft       bool
	}{
		{"a moderator", `{"model3dId":5,"limit":10,"notPublished":true}`, &Viewer{ID: 1, IsModerator: true}, true},
		{"the viewer's own creator scope", `{"model3dId":5,"limit":10,"notPublished":true,"userId":2118901}`, &Viewer{ID: 2118901}, true},
		{"another creator's scope", `{"model3dId":5,"limit":10,"notPublished":true,"userId":2118902}`, &Viewer{ID: 2118901}, false},
		{"no creator scope", `{"model3dId":5,"limit":10,"notPublished":true}`, &Viewer{ID: 2118901}, false},
	} {
		in, err := ParseGallery(parseObj(t, c.input), filtersOn)
		if err != nil {
			t.Fatal(err)
		}
		db := &recordingDB{}
		d := &Deps{Model3Ds: model3dServed5, DB: db, Now: func() time.Time { return time.Unix(0, 0) }}
		_, _ = Serve(context.Background(), d, Request{Input: in, Viewer: c.viewer})
		if len(db.sql) != 1 || strings.Contains(db.sql[0], `(p."publishedAt" IS NULL)`) != c.draft {
			t.Errorf("%s: page SQL %d, draft clause %v, want %v", c.name, len(db.sql), len(db.sql) == 1 && strings.Contains(db.sql[0], `(p."publishedAt" IS NULL)`), c.draft)
		}
	}
}

// `baseModels` reaches the feed query (its non-empty names) and the Postgres page.
func TestServeGalleryBaseModels(t *testing.T) {
	feed := &fakeFeed{answers: map[string]feedsvc.Answer{}}
	in, err := ParseGallery(parseObj(t, `{"model3dId":5,"limit":10,"baseModels":["SDXL 1.0",""]}`), filtersOn)
	if err != nil {
		t.Fatal(err)
	}
	_, _ = Serve(context.Background(), &Deps{Model3Ds: model3dServed5, Feed: feed, Config: Config{ImageIndexFeed: true}, Now: func() time.Time { return time.Unix(0, 0) }}, Request{Input: in})
	if len(feed.queries) != 1 || !strings.Contains(feed.queries[0], "&baseModels=SDXL+1.0&") {
		t.Fatalf("feed queries %v: want one carrying baseModels=SDXL+1.0", feed.queries)
	}
	db := &recordingDB{}
	_, _ = Serve(context.Background(), &Deps{Model3Ds: model3dServed5, DB: db, Now: func() time.Time { return time.Unix(0, 0) }}, Request{Input: in})
	if len(db.sql) != 1 || !strings.Contains(db.sql[0], `mv."baseModel" = ANY(`) {
		t.Fatalf("page SQL %v: want the base-model clause", db.sql)
	}
}

// `newCreators`: the request's board on the feed query (its ids as `userIds`); an empty board is an
// empty feed page with no feed call; no board reader configured falls back.
func TestServeGalleryNewCreators(t *testing.T) {
	now := time.Date(2026, 12, 1, 3, 0, 0, 0, time.UTC)
	serve := func(board []any, configured bool) ([]string, error) {
		t.Helper()
		cache := testkit.NewRedis()
		cache.SetString(NewCreatorsKey+":images-new", packedBoard(board, float64(now.UnixMilli())))
		feed := &fakeFeed{answers: map[string]feedsvc.Answer{}}
		d := &Deps{Model3Ds: model3dServed5, Feed: feed, Config: Config{ImageIndexFeed: true}, Now: func() time.Time { return now }}
		if configured {
			d.NewCreators = &NewCreatorBoards{Cache: cache, Now: func() time.Time { return now }}
		}
		in, err := ParseGallery(parseObj(t, `{"model3dId":5,"limit":10,"newCreators":true}`), filtersOn)
		if err != nil {
			t.Fatal(err)
		}
		_, err = Serve(context.Background(), d, Request{Input: in})
		return feed.queries, err
	}
	if queries, err := serve([]any{2118911, 2118912}, true); fallback.Reason(err) != "feed-status" || len(queries) != 1 || !strings.Contains(queries[0], "&userIds=2118911%2C2118912&") {
		t.Fatalf("board: err %v, queries %v; want one call carrying the board's userIds", err, queries)
	}
	if queries, err := serve([]any{}, true); err != nil || len(queries) != 0 {
		t.Fatalf("empty board: err %v, queries %v; want an empty page and no feed call", err, queries)
	}
	if queries, err := serve([]any{2118911}, false); fallback.Reason(err) != "new-creators-unconfigured" || len(queries) != 0 {
		t.Fatalf("no reader: err %v, queries %v", err, queries)
	}
}
