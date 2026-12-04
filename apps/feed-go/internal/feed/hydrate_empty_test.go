package feed

import (
	"context"
	"reflect"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// FEED_GO_V1_IMAGES_SERVE_FEED_HYDRATE_EMPTY (V1Deps.ServeFeedHydrateEmpty): a feed page whose every
// id the hydrate filters out (here: an unpublished post) is Node's answerWithoutFeed('rest')
// `hydrate:empty`, `{ items: [], nextCursor }`, written by the REST handler as any page: no items, the
// cursor and the next page's URL. Trivial (no row shaped). Off, the feed-hydrate-empty fallback.
func TestServeV1FeedHydrateEmpty(t *testing.T) {
	newF := func(next string) *v1Fixture {
		f := newV1Fixture([]RawImage{{ID: 11, PostID: 101, UserID: 5, Type: "image"}})
		f.feed.ans = feedsvc.Answer{Status: 200, IDs: []int{11}, NextCursor: next}
		return f
	}
	f := newF("1700000000000|10")
	if _, err := serveV1(t, f, "limit=2&sort=Newest", nil); fallback.Reason(err) != "feed-hydrate-empty" {
		t.Fatalf("off: %v, want feed-hydrate-empty", err)
	}
	f = newF("1700000000000|10")
	f.deps.ServeFeedHydrateEmpty = true
	got, err := serveV1(t, f, "limit=2&sort=Newest", nil)
	const want = `{"items":[],"metadata":{"nextCursor":"feed:1700000000000:10",` +
		`"nextPage":"https://civitai.example/api/v1/images?limit=2&sort=Newest&cursor=feed%3A1700000000000%3A10"}}`
	if err != nil || got != want {
		t.Fatalf("on: %s %v\nwant %s", got, err, want)
	}
	if !reflect.DeepEqual(f.trivial, []bool{true}) {
		t.Fatalf("trivial %v, want [true]", f.trivial)
	}
	// The feed's last page: no cursor, no next page.
	f = newF("")
	f.deps.ServeFeedHydrateEmpty = true
	if got, err := serveV1(t, f, "limit=2&sort=Newest", nil); err != nil || got != `{"items":[],"metadata":{}}` {
		t.Fatalf("last page: %s %v", got, err)
	}
	// The empty hydrate is noted once, with the feed's id count.
	f = newF("1700000000000|10")
	f.deps.ServeFeedHydrateEmpty = true
	var noted []int
	ctx := WithEmptyHydrateNote(context.Background(), func(_ context.Context, ids int) { noted = append(noted, ids) })
	in, err := ParseV1With("limit=2&sort=Newest", f.deps.Ports)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ServeV1(ctx, f.deps, V1Request{Input: in, Host: "civitai.example", Path: "/api/v1/images"}); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(noted, []int{1}) {
		t.Fatalf("noted %v, want [1]", noted)
	}
	// Control: a page the hydrate keeps is noted never.
	noted = nil
	if _, err := ServeV1(ctx, f.deps, V1Request{Input: in, Viewer: &Viewer{ID: 5}, Host: "civitai.example", Path: "/api/v1/images"}); err != nil || noted != nil {
		t.Fatalf("own image: %v, noted %v; want served, nothing noted", err, noted)
	}
}

// FEED_GO_INFINITE_SERVE_FEED_HYDRATE_EMPTY (InfiniteDeps.ServeFeedHydrateEmpty): getAllImagesIndex
// answers `hydrate:empty` with `{ ...answerWithoutFeed(served, 'website'), source: 'feed' }`:
// `{ items: [], nextCursor, source: 'feed' }`, trivial. Off, the feed-hydrate-empty fallback.
func TestServeInfiniteFeedHydrateEmpty(t *testing.T) {
	const query = "levels=1&excludedTags=9901&excludePoi=1&sort=reactions&limit=2"
	for _, on := range []bool{false, true} {
		f := newInfFixture(t)
		f.feed.answers[query] = feedsvc.Answer{Status: 200, IDs: []int{40}, NextCursor: "1700000000000|40"}
		f.deps.ServeFeedHydrateEmpty = on
		_, _, ans, err := serveInf(t, f, map[string]any{"limit": num("2")}, InfiniteRequest{Cap: 1})
		if !on {
			if fallback.Reason(err) != "feed-hydrate-empty" {
				t.Fatalf("off: %v, want feed-hydrate-empty", err)
			}
			continue
		}
		if err != nil {
			t.Fatalf("on: %v", err)
		}
		b, err := superjson.Plain(ans.Value)
		if err != nil {
			t.Fatal(err)
		}
		if got, want := string(b), `{"items":[],"nextCursor":"feed:1700000000000:40","source":"feed"}`; got != want || !ans.Trivial {
			t.Fatalf("on: %s trivial %v, want %s trivial", got, ans.Trivial, want)
		}
	}
}

// image.getInfinite's empty hydrate is noted once with the feed's id count, switch on or off.
func TestInfiniteEmptyHydrateNoted(t *testing.T) {
	const query = "levels=1&excludedTags=9901&excludePoi=1&sort=reactions&limit=2"
	for _, on := range []bool{false, true} {
		f := newInfFixture(t)
		f.feed.answers[query] = feedsvc.Answer{Status: 200, IDs: []int{40, 41}, NextCursor: "1700000000000|40"}
		f.deps.ServeFeedHydrateEmpty = on
		in, err := ParseInfinite(map[string]any{"limit": num("2")})
		if err != nil {
			t.Fatal(err)
		}
		var noted []int
		ctx := WithEmptyHydrateNote(context.Background(), func(_ context.Context, ids int) { noted = append(noted, ids) })
		_, _ = ServeInfinite(ctx, f.deps, InfiniteRequest{Input: in, Cap: 1})
		if !reflect.DeepEqual(noted, []int{2}) {
			t.Errorf("on=%v: noted %v, want [2]", on, noted)
		}
	}
}
