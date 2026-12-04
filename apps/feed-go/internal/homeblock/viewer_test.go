package homeblock

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// gatedRow is a system Feed block flagged with a real FeatureFlagKey; its entry is feedEntry's shape.
var gatedRow = row{id: 7, metadata: `{"title": "Testers", "featureFlag": "feedGoTransportInfinite"}`, typ: "Feed", userID: -1}

// A block with a `featureFlag` member (any value, even null: isHomeBlockGated tests `!== undefined`) is
// decided per viewer by canViewHomeBlock through Flipt, not ported: handed back `home-block-gated`, the
// user-collection switch on or off. (The viewer-level pin is the server's
// TestHomeBlockFlaggedHandedBackForEveryViewer.)
func TestServeFlaggedHandsBack(t *testing.T) {
	key := "packed:home-blocks:Feed:7:green"
	for _, meta := range []string{"", `{"featureFlag": null}`, `{"featureFlag": "noSuchFlag"}`} {
		for _, on := range []bool{false, true} {
			r := gatedRow
			if meta != "" {
				r.metadata = meta
			}
			d, _, _ := store([]row{r}, map[string][]byte{key: feedEntry})
			d.ServeUserCollections = on
			if _, err := Serve(context.Background(), d, Request{ID: 7, Domain: "green"}); fallback.Reason(err) != "home-block-gated" {
				t.Errorf("metadata %q, ServeUserCollections=%v: %v, want home-block-gated", r.metadata, on, err)
			}
		}
	}
}

// An Event block's access is the event's own (getEventAccess), not ported: handed back, switch or no.
func TestServeEventHandsBack(t *testing.T) {
	for _, on := range []bool{false, true} {
		d, _, _ := store([]row{{id: 7, metadata: `{"event": "x"}`, typ: "Event", userID: -1}}, nil)
		d.ServeUserCollections = on
		if _, err := Serve(context.Background(), d, Request{ID: 7, Domain: "green"}); fallback.Reason(err) != "home-block-event" {
			t.Errorf("ServeUserCollections=%v: %v, want home-block-event", on, err)
		}
	}
}

// collectionRows answers the Collection read from cols (id -> read, owner), or fails with err.
func collectionRows(db *testkit.DB, cols map[int][2]any, err error) {
	db.Routes = append([]testkit.Route{{
		Match: `FROM "Collection"`,
		Rows: func(args []any) (*testkit.Rows, error) {
			if err != nil {
				return nil, err
			}
			out := testkit.NewRows([]string{"read", "userId"})
			if id, ok := args[0].(int); ok {
				if c, found := cols[id]; found {
					out.Data = append(out.Data, []any{c[0], c[1]})
				}
			}
			return out, nil
		},
	}}, db.Routes...)
}

// A user's own Collection block (getCollectionBlockAudience with blockUserId the row's owner): shared
// whoever the viewer is when the collection is Public, or Unlisted and owned by the block's owner,
// then answered from the shared entry with the public policy; every other case is handed back.
func TestServeUserCollection(t *testing.T) {
	key := "packed:home-blocks:Collection:42:green"
	own := row{id: 9, metadata: `{"collection": {"id": 42}}`, typ: "Collection", userID: 1001}
	ent := entry(jspack.O("id", float64(9), "collection", jspack.O("id", float64(42))))
	cases := []struct {
		name   string
		meta   string
		col    *[2]any // nil: no row
		dbErr  error
		off    bool
		reason string
	}{
		{"Public, another owner", "", &[2]any{"Public", 1003}, nil, false, ""},
		{"Unlisted, the block's owner", "", &[2]any{"Unlisted", 1001}, nil, false, ""},
		{"Unlisted, another owner", "", &[2]any{"Unlisted", 1003}, nil, false, "home-block-collection-viewer"},
		{"Private", "", &[2]any{"Private", 1001}, nil, false, "home-block-collection-viewer"},
		{"no row on the replica", "", nil, nil, false, "home-block-collection-miss"},
		{"the read fails", "", nil, errors.New("replica down"), false, "home-block-collection-failed"},
		{"no collection id", `{"collection": {}}`, &[2]any{"Public", 1003}, nil, false, "home-block-identifier"},
		{"the switch off", "", &[2]any{"Public", 1003}, nil, true, "home-block-collection-audience"},
	}
	for _, c := range cases {
		r := own
		if c.meta != "" {
			r.metadata = c.meta
		}
		d, db, _ := store([]row{r}, map[string][]byte{key: ent})
		cols := map[int][2]any{}
		if c.col != nil {
			cols[42] = *c.col
		}
		collectionRows(db, cols, c.dbErr)
		d.ServeUserCollections = !c.off
		_, err := Serve(context.Background(), d, Request{ID: 9, Domain: "green"})
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.reason)
		}
	}
	// Control: a system Collection block needs no read.
	d, db, _ := store([]row{{id: 9, metadata: `{"collection": {"id": 42}}`, typ: "Collection", userID: -1}}, map[string][]byte{key: ent})
	collectionRows(db, nil, errors.New("must not be read"))
	d.ServeUserCollections = true
	if _, err := Serve(context.Background(), d, Request{ID: 9, Domain: "green"}); err != nil {
		t.Errorf("a system Collection block: %v, want the answer without a Collection read", err)
	}
	// A user-owned clone of the system Collection block (sourceId set, userId 1001): fromSystem, so
	// shared without a Collection read, whichever way the switch is set.
	for _, on := range []bool{true, false} {
		d, db, _ := store([]row{{id: 31, metadata: `{}`, typ: "Collection", userID: 1001, sourceID: 9}}, map[string][]byte{
			systemKey: systemEntry(systemMap, time.Minute),
			key:       ent,
		})
		d.Now = func() time.Time { return cloneNow }
		collectionRows(db, nil, errors.New("must not be read"))
		d.ServeUserCollections = on
		if _, err := Serve(context.Background(), d, Request{ID: 31, Domain: "green"}); err != nil {
			t.Errorf("a user's clone of a system Collection block, switch %v: %v, want the answer without a Collection read", on, err)
		}
	}
}
