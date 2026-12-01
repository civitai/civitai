package feed

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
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
	for input, want := range map[string]int{`{"postId":7}`: 7, `{"postId":0}`: 0, `{"postId":null}`: 0, `{}`: 0} {
		in, err := ParseGallery(parseObj(t, input), postIDOn)
		if err != nil || in.PostID != want {
			t.Errorf("%s: %+v, %v, want PostID %d", input, in, err, want)
		}
	}
	for _, input := range []string{`{"postId":-1}`, `{"postId":1.5}`, `{"postId":"7"}`, `{"postId":2147483648}`} {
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
	if x := extraQuery(q, []int{2113502}, 20); x.IndexOrder || strings.Contains(x.Build().SQL, `i."index"`) {
		t.Fatalf("without postId: IndexOrder %v, want the sort's order", x.IndexOrder)
	}
}

// On the feed path the mapper refuses a post's media to the site caller (`input:postId`): Node's empty
// page, no feed call. The control without postId makes the call.
func TestServeGalleryPostIDFeedPageIsEmpty(t *testing.T) {
	serve := func(input string) (*Result, []string, error) {
		t.Helper()
		feed := &fakeFeed{answers: map[string]feedsvc.Answer{}}
		d := &Deps{Feed: feed, Config: Config{ImageIndexFeed: true, LazyPostImages: true}, Now: func() time.Time { return time.Unix(0, 0) }}
		in, err := ParseGallery(parseObj(t, input), postIDOn)
		if err != nil {
			t.Fatalf("%s: parse: %v", input, err)
		}
		res, err := Serve(context.Background(), d, Request{Input: in})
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
	d := &Deps{DB: db, Config: Config{}, Now: func() time.Time { return time.Unix(0, 0) }}
	if _, err := Serve(context.Background(), d, Request{Input: in}); fallback.Reason(err) != "gallery-post-index-order" || len(db.sql) != 0 {
		t.Fatalf("err %v, queries %d; want gallery-post-index-order before any query", err, len(db.sql))
	}
}
