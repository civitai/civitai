package feed

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// servesSongsFromPostgres (image.service.ts): getAllImagesIndex reads songs alone with getAllImages,
// never the feed service, which times out on `types=audio` over wide periods.
func TestServeInfiniteSongsFromPostgres(t *testing.T) {
	// No feed service configured: a request on the feed path would fall back before anything else.
	// On the Postgres path a feed cursor is getCursor's 400, handed back as input-cursor.
	f := newInfFixture(t)
	f.deps.Feed = nil
	_, _, _, err := serveInf(t, f, map[string]any{"types": []any{"audio"}, "cursor": "feed:1:2"}, InfiniteRequest{Cap: 1})
	if got := fallback.Reason(err); got != "input-cursor" {
		t.Errorf("songs: reason %q (%v), want input-cursor (the Postgres path)", got, err)
	}

	// Songs beside images stay on the feed path.
	for _, types := range [][]any{{"image", "audio"}, {"image"}, {"audio", "audio"}} {
		f := newInfFixture(t)
		f.deps.Feed = nil
		_, _, _, err := serveInf(t, f, map[string]any{"types": types}, InfiniteRequest{Cap: 1})
		if got := fallback.Reason(err); got != "index-feed-unconfigured" {
			t.Errorf("types %v: reason %q (%v), want index-feed-unconfigured (the feed path)", types, got, err)
		}
	}
}

// getImagesAsPostsInfiniteHandler reaches getAllImagesIndex too; its songs-alone Postgres read is
// not ported for the gallery's page loop, so it is handed back.
func TestServeGallerySongsHandedBack(t *testing.T) {
	_, queries, err := serveSorted(t, `{"model3dId":5,"limit":10,"types":["audio"]}`, &Deps{Config: Config{ImageIndexFeed: true}})
	if fallback.Reason(err) != "gallery-songs-db" || len(queries) != 0 {
		t.Errorf("songs: %v, queries %v; want gallery-songs-db and no feed call", err, queries)
	}
	// The feed path's mapper refuses the sort before any call (TestServeGalleryUnmappedSortAnswered).
	_, _, err = serveSorted(t, `{"model3dId":5,"limit":10,"sort":"Random","types":["image","audio"]}`, &Deps{Config: Config{ImageIndexFeed: true}})
	if a, ok := nodeanswer.From(err); !ok || a.Kind != nodeanswer.GallerySort {
		t.Errorf("songs beside images: %v, want the feed path's sort refusal", err)
	}
}

// getImagesFromFeedServiceForRest's songs-alone Postgres read publishes the feed arm's shaping with
// the image's own createdAt, which neither ported arm does; it is handed back.
func TestServeV1SongsHandedBack(t *testing.T) {
	f := newV1Fixture(nil)
	if _, err := serveV1(t, f, "type=audio", nil); fallback.Reason(err) != "v1-songs-db" {
		t.Errorf("type=audio: %v, want v1-songs-db", err)
	}
	if _, err := serveV1(t, f, "type=image", nil); fallback.Reason(err) == "v1-songs-db" {
		t.Errorf("type=image: %v, want the feed path", err)
	}
}
