package feed

import (
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// isSongsOnlyImageFeed (image.schema.ts): songs alone take the Postgres path, never the feed
// service, which times out on `types=audio` over wide periods (#11938).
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
	f = newInfFixture(t)
	f.deps.Feed = nil
	_, _, _, err = serveInf(t, f, map[string]any{"types": []any{"image", "audio"}}, InfiniteRequest{Cap: 1})
	if got := fallback.Reason(err); got != "index-feed-unconfigured" {
		t.Errorf("songs beside images: reason %q (%v), want index-feed-unconfigured (the feed path)", got, err)
	}

	// A hub's songs stay on the feed path: the Postgres query has no hubs.
	f = newInfFixture(t)
	f.deps.Feed = nil
	_, _, err = serveInfWith(t, f, InfinitePorts{HubID: true}, map[string]any{"types": []any{"audio"}, "hubId": num("12")}, InfiniteRequest{Cap: 1})
	if got := fallback.Reason(err); got != "index-feed-unconfigured" {
		t.Errorf("songs in a hub: reason %q (%v), want index-feed-unconfigured (the feed path)", got, err)
	}
}

// The gallery reads songs alone on its own Postgres arm, with the image index feed on: no feed call
// and no hand-back for the songs themselves (Node's gallery is deleted). Random is the probe: the
// feed path answers its 400, the Postgres path falls back as gallery-sort-query
// (TestServeGalleryUnmappedSortPostgresNotAnswered).
func TestServeGallerySongsFromPostgres(t *testing.T) {
	_, queries, err := serveSorted(t, `{"model3dId":5,"limit":10,"sort":"Random","types":["audio"]}`, &Deps{Config: Config{ImageIndexFeed: true}})
	if fallback.Reason(err) != "gallery-sort-query" || len(queries) != 0 {
		t.Errorf("songs: %v, queries %v; want the Postgres path and no feed call", err, queries)
	}
	_, _, err = serveSorted(t, `{"model3dId":5,"limit":10,"sort":"Random","types":["image","audio"]}`, &Deps{Config: Config{ImageIndexFeed: true}})
	if a, ok := nodeanswer.From(err); !ok || a.Kind != nodeanswer.GallerySort {
		t.Errorf("songs beside images: %v, want the feed path's sort refusal", err)
	}
}

// getImagesFromFeedServiceForRest's songs arm (getAllImages' page, the feed arm's shaping) is not
// ported; it is handed back.
func TestServeV1SongsHandedBack(t *testing.T) {
	f := newV1Fixture(nil)
	if _, err := serveV1(t, f, "type=audio", nil); fallback.Reason(err) != "v1-songs-db" {
		t.Errorf("type=audio: %v, want v1-songs-db", err)
	}
	if _, err := serveV1(t, f, "type=image", nil); fallback.Reason(err) == "v1-songs-db" {
		t.Errorf("type=image: %v, want the feed path", err)
	}
}
