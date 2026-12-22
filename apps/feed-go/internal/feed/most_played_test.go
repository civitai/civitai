package feed

import (
	"reflect"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
)

// image.getInfinite serves Most Played as it serves the other count sorts: through the feed service.
func TestServeInfiniteMostPlayedFromFeed(t *testing.T) {
	f := newInfFixture(t)
	f.rows = []RawImage{infRow(11, 100), infRow(10, 100)}
	const q = "levels=1&excludedTags=9901&types=audio&excludePoi=1&sort=plays&periodDays=7&limit=2"
	f.feed.answers[q] = feedsvc.Answer{Status: 200, IDs: []int{11, 10}, NextCursor: "42|10"}
	j, _, _, err := serveInf(t, f, map[string]any{
		"sort": "Most Played", "types": []any{"audio"}, "period": "Week", "limit": num("2"),
	}, InfiniteRequest{Cap: 1, SignedOutCanSeeSongs: true})
	if err != nil {
		t.Fatalf("serve: %v (queries %v)", err, f.feed.queries)
	}
	if !reflect.DeepEqual(f.feed.queries, []string{q}) {
		t.Fatalf("feed queries = %v", f.feed.queries)
	}
	if got := itemIDs(j); !reflect.DeepEqual(got, []float64{11, 10}) || j["source"] != "feed" {
		t.Fatalf("answer ids %v source %v", got, j["source"])
	}
}

// The posts gallery orders its own page and has no play order: Most Played goes back to Node there, as
// an ImageSort value (not the schema's refusal), like Random and Recently Added.
func TestGalleryHandsMostPlayedToNode(t *testing.T) {
	_, err := Parse(map[string]any{"sort": "Most Played"})
	if fallback.Reason(err) != "input-sort" || SortOutsideSchema(err) {
		t.Fatalf("gallery Parse of Most Played: %v (outside schema %v)", err, SortOutsideSchema(err))
	}
}
