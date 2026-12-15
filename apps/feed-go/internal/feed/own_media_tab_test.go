package feed

import (
	"context"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// Node reads the viewer's own media tab in Newest or Oldest order from Postgres with their held images
// (isOwnMediaTabRead); this port has no such read, so exactly that shape must fall back, and nothing
// else may.
func TestOwnMediaTabFallsBackOnNodesShapeOnly(t *testing.T) {
	serve := func(in InfiniteInput, viewer, keyUser *Viewer) error {
		// Index on with no feed service: a request that does not fall back on the shape stops here.
		d := &InfiniteDeps{Deps: &Deps{Model3Ds: model3dServed5, Config: Config{ImageIndexFeed: true}}}
		_, err := ServeInfinite(context.Background(), d, InfiniteRequest{Input: &in, Viewer: viewer, KeyUser: keyUser})
		return err
	}
	owner := &Viewer{ID: 5}
	cases := []struct {
		name    string
		in      InfiniteInput
		viewer  *Viewer
		keyUser *Viewer
		want    string
	}{
		{"owner, Newest", tab(SortNewest, nil), owner, nil, "infinite-own-media-tab"},
		{"owner, Oldest", tab(SortOldest, nil), owner, nil, "infinite-own-media-tab"},
		{"owner, Most Reactions", tab(SortMostReactions, nil), owner, nil, "index-feed-unconfigured"},
		{"another signed-in viewer, Newest", tab(SortNewest, nil), &Viewer{ID: 6}, nil, "index-feed-unconfigured"},
		{"signed out, Newest", tab(SortNewest, nil), nil, nil, "index-feed-unconfigured"},
		{"the owner's key (no owner view), Newest", tab(SortNewest, nil), nil, &Viewer{ID: 5}, "index-feed-unconfigured"},
		{"owner, by username only", tab(SortNewest, func(in *InfiniteInput) { in.UserID = 0; in.Username = "alice" }), owner, nil, "index-feed-unconfigured"},
	}
	for _, c := range cases {
		if got := fallback.Reason(serve(c.in, c.viewer, c.keyUser)); got != c.want {
			t.Errorf("%s: fallback %q, want %q", c.name, got, c.want)
		}
	}
}

// tab is a creator-scoped input in `sort`, then edit.
func tab(sort string, edit func(in *InfiniteInput)) InfiniteInput {
	var in InfiniteInput
	in.UserID = 5
	in.Sort = sort
	if edit != nil {
		edit(&in)
	}
	return in
}

// The owner's other reads keep their own path, as in Node: drafts, a hub, and every Postgres-path shape.
func TestOwnMediaTabLeavesOtherOwnReads(t *testing.T) {
	for name, in := range map[string]InfiniteInput{
		"drafts":            tab(SortNewest, func(in *InfiniteInput) { in.NotPublished = true }),
		"a hub":             tab(SortNewest, func(in *InfiniteInput) { in.HubID = 9 }),
		"the submit picker": tab(SortNewest, func(in *InfiniteInput) { in.PublishedOnly = true }),
		"requiringMeta":     tab(SortNewest, func(in *InfiniteInput) { in.RequiringMeta = true }),
		"a post":            tab(SortNewest, func(in *InfiniteInput) { in.PostID = 3 }),
	} {
		if in.ownMediaTab(5) {
			t.Errorf("%s: read as the own media tab", name)
		}
	}
	in := tab(SortNewest, nil)
	if !in.ownMediaTab(5) {
		t.Fatal("control: the plain own tab must read as the own media tab")
	}
}
