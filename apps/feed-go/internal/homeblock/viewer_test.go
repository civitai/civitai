package homeblock

import (
	"context"
	"errors"
	"maps"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// fakeFlags answers Enabled from on (key "<fliptKey>/<entity>"), or err; it records each call.
type fakeFlags struct {
	on    map[string]bool
	err   error
	calls []string
	ctxs  []map[string]string
}

func (f *fakeFlags) Enabled(_ context.Context, fliptKey, entityID string, evalCtx map[string]string) (bool, error) {
	f.calls = append(f.calls, fliptKey+"/"+entityID)
	f.ctxs = append(f.ctxs, maps.Clone(evalCtx))
	if f.err != nil {
		return false, f.err
	}
	return f.on[fliptKey+"/"+entityID], nil
}

// testFlag is a real FeatureFlagKey from flipt_keys.json, and testFliptKey its Flipt key.
const (
	testFlag     = "feedGoTransportInfinite"
	testFliptKey = "feed-go-transport-infinite"
)

// gatedRow is a system Feed block flagged with testFlag; its entry is feedEntry's shape.
var gatedRow = row{id: 7, metadata: `{"title": "Testers", "featureFlag": "` + testFlag + `"}`, typ: "Feed", userID: -1}

// The table is the registry's: the test flag maps to its Flipt key (a positive control on the embed).
func TestFliptKeysTable(t *testing.T) {
	if got := fliptKeys()[testFlag]; got != testFliptKey {
		t.Fatalf("fliptKeys()[%q] = %q, want %q", testFlag, got, testFliptKey)
	}
	if n := len(fliptKeys()); n < 100 {
		t.Fatalf("%d flags in the table, want the registry's (over 100)", n)
	}
}

// A flagged block is decided for the viewer as canViewHomeBlock decides it (isFlagOnFor): a moderator
// is on without Flipt; a signed-in viewer is isFliptOnForTesters (entity and userId the id,
// isModerator "false"); anyone else isFliptPublic (entity and userId "0"). On, it is answered Private
// (the controller's ctx.cache.skip); every other case is handed back under its own reason.
func TestServeFlagged(t *testing.T) {
	key := "packed:home-blocks:Feed:7:green"
	cases := []struct {
		name     string
		meta     string
		viewer   *Viewer
		flags    *fakeFlags
		off      bool // ServeFlagged off
		reason   string
		wantCall string // "" = Flipt not asked
	}{
		{"signed in, on", "", &Viewer{ID: 1001}, &fakeFlags{on: map[string]bool{testFliptKey + "/1001": true}}, false, "", testFliptKey + "/1001"},
		{"signed in, off", "", &Viewer{ID: 1001}, &fakeFlags{}, false, "home-block-denied", testFliptKey + "/1001"},
		{"signed out, public", "", nil, &fakeFlags{on: map[string]bool{testFliptKey + "/0": true}}, false, "", testFliptKey + "/0"},
		{"signed out, not public", "", nil, &fakeFlags{on: map[string]bool{testFliptKey + "/1001": true}}, false, "home-block-denied", testFliptKey + "/0"},
		{"a moderator: on without Flipt", "", &Viewer{ID: 1002, IsModerator: true}, &fakeFlags{}, false, "", ""},
		{"an API key", "", &Viewer{ID: 1001, APIKey: true}, &fakeFlags{}, false, "home-block-gated-key", ""},
		{"the read fails", "", &Viewer{ID: 1001}, &fakeFlags{err: errors.New("flipt down")}, false, "home-block-flag-failed", testFliptKey + "/1001"},
		{"a flag with no Flipt key", `{"featureFlag": "noSuchFlag"}`, &Viewer{ID: 1001}, &fakeFlags{}, false, "home-block-flag-unknown", ""},
		{"a flag that is not a string", `{"featureFlag": 3}`, &Viewer{ID: 1001}, &fakeFlags{}, false, "home-block-flag-unknown", ""},
		{"a null flag", `{"featureFlag": null}`, &Viewer{ID: 1001}, &fakeFlags{}, false, "home-block-flag-unknown", ""},
		{"the switch off", "", &Viewer{ID: 1001}, &fakeFlags{on: map[string]bool{testFliptKey + "/1001": true}}, true, "home-block-gated", ""},
		{"no flag reader", "", &Viewer{ID: 1001}, nil, false, "home-block-gated", ""},
	}
	for _, c := range cases {
		r := gatedRow
		if c.meta != "" {
			r.metadata = c.meta
		}
		d, _, _ := store([]row{r}, map[string][]byte{key: feedEntry})
		d.ServeFlagged = !c.off
		if c.flags != nil {
			d.Flags = c.flags
		}
		a, err := ServeFor(context.Background(), d, Request{ID: 7, Domain: "green", Viewer: c.viewer})
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.reason)
			continue
		}
		if c.reason == "" && !a.Private {
			t.Errorf("%s: answered public, want Private (ctx.cache.skip)", c.name)
		}
		var calls []string
		if c.flags != nil {
			calls = c.flags.calls
		}
		if got := strings.Join(calls, ","); got != c.wantCall {
			t.Errorf("%s: Flipt asked %q, want %q", c.name, got, c.wantCall)
		}
		if c.wantCall != "" && c.flags != nil {
			entity := strings.TrimPrefix(c.wantCall, testFliptKey+"/")
			want := map[string]string{"userId": entity, "isModerator": "false"}
			if !maps.Equal(c.flags.ctxs[0], want) {
				t.Errorf("%s: context %v, want %v", c.name, c.flags.ctxs[0], want)
			}
		}
	}
	// Control: an unflagged block is never Private and asks nobody.
	f := &fakeFlags{}
	d, _, _ := store([]row{feedRow}, map[string][]byte{key: feedEntry})
	d.ServeFlagged, d.Flags = true, f
	a, err := ServeFor(context.Background(), d, Request{ID: 7, Domain: "green", Viewer: &Viewer{ID: 1001}})
	if err != nil || a.Private || len(f.calls) != 0 {
		t.Errorf("unflagged: %v private=%v calls=%v, want a public answer and no Flipt read", err, a.Private, f.calls)
	}
}

// An Event block's access is the event's own (getEventAccess), not ported: handed back, switch or no.
func TestServeEventHandsBack(t *testing.T) {
	for _, on := range []bool{false, true} {
		d, _, _ := store([]row{{id: 7, metadata: `{"event": "x"}`, typ: "Event", userID: -1}}, nil)
		d.ServeFlagged, d.Flags = on, &fakeFlags{}
		if _, err := ServeFor(context.Background(), d, Request{ID: 7, Domain: "green"}); fallback.Reason(err) != "home-block-event" {
			t.Errorf("ServeFlagged=%v: %v, want home-block-event", on, err)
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
		a, err := ServeFor(context.Background(), d, Request{ID: 9, Domain: "green", Viewer: &Viewer{ID: 1004}})
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.reason)
			continue
		}
		if c.reason == "" && a.Private {
			t.Errorf("%s: answered Private, want the public policy (not skipped)", c.name)
		}
	}
	// Control: a system Collection block needs no read.
	d, db, _ := store([]row{{id: 9, metadata: `{"collection": {"id": 42}}`, typ: "Collection", userID: -1}}, map[string][]byte{key: ent})
	collectionRows(db, nil, errors.New("must not be read"))
	d.ServeUserCollections = true
	if _, err := ServeFor(context.Background(), d, Request{ID: 9, Domain: "green"}); err != nil {
		t.Errorf("a system Collection block: %v, want the answer without a Collection read", err)
	}
}
