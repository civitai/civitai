package feed

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
)

// A gallery scoped to a 3D model answers only where the model's by-id reads answer the viewer
// (canServeModel3DById): otherwise the empty page, with no feed or replica read.

func TestServeGalleryModel3DGate(t *testing.T) {
	for _, c := range []struct {
		name    string
		served  Model3DVisibility
		viewer  Viewer
		queries int
	}{
		{"a model the viewer cannot reach", model3dGate{}, Viewer{ID: 2118901}, 0},
		{"a model the viewer can reach", model3dServed5, Viewer{ID: 2118901}, 1},
		{"a model only a moderator reaches, a moderator", moderatorOnly{}, Viewer{ID: 2118901, IsModerator: true}, 1},
		{"a model only a moderator reaches, a stranger", moderatorOnly{}, Viewer{ID: 2118901}, 0},
	} {
		feed := &fakeFeed{answers: map[string]feedsvc.Answer{}}
		d := &Deps{Model3Ds: c.served, Feed: feed, Config: Config{ImageIndexFeed: true}, Now: func() time.Time { return time.Unix(0, 0) }}
		in, err := ParseGallery(parseObj(t, `{"model3dId":5,"limit":10}`), GalleryPorts{})
		if err != nil {
			t.Fatal(err)
		}
		res, _ := Serve(context.Background(), d, Request{Input: in, Viewer: &c.viewer})
		if len(feed.queries) != c.queries {
			t.Errorf("%s: feed queries %v, want %d", c.name, feed.queries, c.queries)
		}
		if c.queries == 0 && (res == nil || len(res.Items) != 0) {
			t.Errorf("%s: result %+v, want the empty page", c.name, res)
		}
	}
}

func TestServeInfiniteModel3DGate(t *testing.T) {
	f := newInfFixture(t)
	f.rows = []RawImage{infRow(1, 10)}
	j, _, ans, err := serveInf(t, f, map[string]any{"model3dId": num("5")}, InfiniteRequest{Cap: 1, Viewer: &Viewer{ID: 8}})
	if err != nil {
		t.Fatal(err)
	}
	if ids := itemIDs(j); len(ids) != 0 || !ans.Trivial || len(f.sql) != 0 || len(f.feed.queries) != 0 {
		t.Errorf("unreachable: items %v trivial %v sql %d feed %v; want the empty page and no read", ids, ans.Trivial, len(f.sql), f.feed.queries)
	}

	f = newInfFixture(t)
	f.rows = []RawImage{infRow(1, 10)}
	f.hydrator.model3d = model3dServed5
	// The fixture's feed has no answer for the query (a feed-status fallback): asked is what counts.
	_, _, _, _ = serveInf(t, f, map[string]any{"model3dId": num("5")}, InfiniteRequest{Cap: 1, Viewer: &Viewer{ID: 8}})
	if len(f.sql)+len(f.feed.queries) == 0 {
		t.Errorf("reachable: no read; want the page queried")
	}
}

// moderatorOnly serves 3D model 5 to a moderator only: the gate passes the viewer's moderator flag.
type moderatorOnly struct{ model3dGate }

func (moderatorOnly) VisibleModel3DIDs(_ context.Context, _ []int, _ int, isModerator bool) (map[int]bool, error) {
	return map[int]bool{5: isModerator}, nil
}

// failingGate fails the 3D read: the request fails with it rather than answering a page.
type failingGate struct{ model3dGate }

var errGate = errors.New("replica down")

func (failingGate) VisibleModel3DIDs(context.Context, []int, int, bool) (map[int]bool, error) {
	return nil, errGate
}

func TestServeGalleryModel3DGateReadFails(t *testing.T) {
	feed := &fakeFeed{answers: map[string]feedsvc.Answer{}}
	d := &Deps{Model3Ds: failingGate{}, Feed: feed, Config: Config{ImageIndexFeed: true}, Now: func() time.Time { return time.Unix(0, 0) }}
	in, err := ParseGallery(parseObj(t, `{"model3dId":5,"limit":10}`), GalleryPorts{})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := Serve(context.Background(), d, Request{Input: in, Viewer: &Viewer{ID: 2118901}}); !errors.Is(err, errGate) || len(feed.queries) != 0 {
		t.Errorf("err %v, feed queries %v; want the read's error and no feed call", err, feed.queries)
	}
}
