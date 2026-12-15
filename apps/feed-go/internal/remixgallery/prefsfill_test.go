package remixgallery

import (
	"context"
	"errors"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/hiddenprefs"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// The hidden-preferences fill on the two remix-gallery routes (Deps.HiddenFill, Deps.BlockedByFill):
// which fields are read, from which database, in which order, and what each failure hands back. The
// answers' bytes and the write-back are held to Node's in internal/server (remixgallery_golden_test.go,
// remixvisibility_golden_test.go). Expected reasons are the literals this port documents.

// userList is a packed `{ id, username }[]` hash field.
func userList(ids ...int) string {
	l := make([]any, len(ids))
	for i, id := range ids {
		l[i] = jspack.O("id", id, "username", "u")
	}
	return string(jspack.Pack(l))
}

// fillDB answers the three user-list fills (hiddenprefs/fill.go) with rows per field, recording the
// field of each query and its first argument (the fills run in parallel: under mu); fail fails every
// query.
type fillDB struct {
	rows   map[string][]int
	fail   error
	mu     sync.Mutex
	fields []string
	args   []any
}

func (f *fillDB) db() *testkit.DB {
	route := func(match, field string) testkit.Route {
		return testkit.Route{Match: match, Rows: func(args []any) (*testkit.Rows, error) {
			f.mu.Lock()
			f.fields = append(f.fields, field)
			f.args = append(f.args, args[0])
			f.mu.Unlock()
			if f.fail != nil {
				return nil, f.fail
			}
			r := testkit.NewRows([]string{"id", "username"})
			for _, id := range f.rows[field] {
				r.Data = append(r.Data, []any{float64(id), "u"})
			}
			return r, nil
		}}
	}
	// Hidden users before blocked users: both join on the target user, only the first orders.
	return &testkit.DB{Routes: []testkit.Route{
		route(`ORDER BY ue."createdAt" DESC`, hiddenprefs.FieldHiddenUsers),
		route(`WHERE ue."targetUserId" = `, hiddenprefs.FieldBlockedByUsers),
		route(`u."id" = ue."targetUserId"`, hiddenprefs.FieldBlockedUsers),
	}}
}

const fillViewer = 1201

func prefsKey() string { return hiddenprefs.HashKey(fillViewer) }

// A viewer whose hidden users are cached and whose block lists are not: the block lists are read from
// the primary (never the replica), and the excluded ids are the hidden users, then the users who
// blocked the viewer, then the ones the viewer blocked, each once.
func TestServeCardsFillsHiddenPrefs(t *testing.T) {
	rdb := testkit.NewRedis()
	rdb.SetString(HostsKey+":11", hostsEntry(11, true))
	rdb.SetHash(prefsKey(), map[string]string{hiddenprefs.FieldHiddenUsers: userList(5, 6)})
	replica := &fillDB{}
	primary := &fillDB{rows: map[string][]int{hiddenprefs.FieldBlockedByUsers: {9, 6}, hiddenprefs.FieldBlockedUsers: {8, 5}}}
	f := &fakeDB{storylines: [][]any{{71, "T", 11, nil, int64(1), `[]`}}}
	d := deps(rdb, f, &fakeHidden{ok: false})
	d.HiddenFill = &hiddenprefs.Deps{Cache: rdb, FillMisses: true, Replica: replica.db(), Primary: primary.db()}
	if _, err := ServeCards(context.Background(), d, CardsRequest{
		Input: CardsInput{IDs: []int{11}}, Level: 1, ViewerID: fillViewer, Storylines: true,
	}); err != nil {
		t.Fatal(err)
	}
	if len(replica.fields) != 0 {
		t.Errorf("replica fills %v, want none (the hidden users are cached)", replica.fields)
	}
	got := append([]string(nil), primary.fields...)
	slices.Sort(got)
	if want := []string{hiddenprefs.FieldBlockedByUsers, hiddenprefs.FieldBlockedUsers}; !slices.Equal(got, want) {
		t.Errorf("primary fills %v, want %v", got, want)
	}
	for _, a := range primary.args {
		if a != fillViewer {
			t.Errorf("fill bound %v, want the viewer %d", a, fillViewer)
		}
	}
	calls := f.calls["storylines"]
	if len(calls) != 1 {
		t.Fatalf("storylines statement sent %d times", len(calls))
	}
	if got, want := calls[0][2].([]int), []int{5, 6, 9, 8}; !slices.Equal(got, want) {
		t.Errorf("excluded %v, want %v", got, want)
	}
}

// What the fill hands back on the card summaries.
func TestServeCardsHiddenPrefsFillHandsBack(t *testing.T) {
	for _, c := range []struct {
		name      string
		hash      map[string]string
		keyErr    bool
		noPrimary bool
		fail      bool
		off       bool
		reason    string
	}{
		{name: "the fill off", off: true, reason: "remix-gallery-hidden-prefs-miss"},
		{name: "a block list missing, no primary", hash: map[string]string{hiddenprefs.FieldHiddenUsers: userList(5)}, noPrimary: true, reason: "remix-gallery-hidden-prefs-miss"},
		{name: "the hash unreadable", keyErr: true, reason: "remix-gallery-hidden-prefs-failed"},
		{name: "a fill read fails", fail: true, reason: hiddenprefs.ReasonFillFailed},
		{name: "a cached entry not an object", hash: map[string]string{
			hiddenprefs.FieldHiddenUsers: string(jspack.Pack([]any{5})), hiddenprefs.FieldBlockedUsers: userList(), hiddenprefs.FieldBlockedByUsers: userList(),
		}, reason: hiddenprefs.ReasonShape},
		{name: "a cached id not an integer", hash: map[string]string{
			hiddenprefs.FieldHiddenUsers: string(jspack.Pack([]any{jspack.O("id", 5.5, "username", "u")})), hiddenprefs.FieldBlockedUsers: userList(), hiddenprefs.FieldBlockedByUsers: userList(),
		}, reason: hiddenprefs.ReasonShape},
		{name: "a cached field not a list", hash: map[string]string{hiddenprefs.FieldHiddenUsers: string(jspack.Pack(5.0))}, reason: hiddenprefs.ReasonShape},
	} {
		t.Run(c.name, func(t *testing.T) {
			rdb := testkit.NewRedis()
			rdb.SetString(HostsKey+":11", hostsEntry(11, true))
			if c.hash != nil {
				rdb.SetHash(prefsKey(), c.hash)
			}
			if c.keyErr {
				rdb.KeyErr = func(key string) error {
					if key == prefsKey() {
						return errors.New("shard down")
					}
					return nil
				}
			}
			db := &fillDB{}
			if c.fail {
				db.fail = errors.New("replica down")
			}
			d := deps(rdb, &fakeDB{}, &fakeHidden{ok: false})
			if !c.off {
				d.HiddenFill = &hiddenprefs.Deps{Cache: rdb, FillMisses: true, Replica: db.db(), Primary: db.db()}
				if c.noPrimary {
					d.HiddenFill.Primary = nil
				}
			}
			_, err := ServeCards(context.Background(), d, CardsRequest{
				Input: CardsInput{IDs: []int{11}}, Level: 1, ViewerID: fillViewer, Storylines: true,
			})
			if got := fallback.Reason(err); got != c.reason {
				t.Errorf("reason %q (%v), want %q", got, err, c.reason)
			}
		})
	}
}

// The visibility's blocked-by list filled from the primary: the owner who blocked the viewer refuses the
// host, another user's block does not; the host's owner is never filled (amIBlockedByUser does not read
// their list); and the fill's hand-backs.
func TestServeVisibilityFillsBlockedBy(t *testing.T) {
	for _, c := range []struct {
		name      string
		viewer    int
		rows      []int
		hash      map[string]string
		keyErr    bool
		noPrimary bool
		noReader  bool
		fail      bool
		reason    string // "" : the check passed (the next statement's error)
		filled    bool
	}{
		{name: "the owner blocked the viewer", viewer: fillViewer, rows: []int{5, 610}, reason: "remix-visibility-host-not-visible", filled: true},
		{name: "another user blocked the viewer", viewer: fillViewer, rows: []int{5}, reason: "", filled: true},
		{name: "nobody blocked the viewer", viewer: fillViewer, reason: "", filled: true},
		{name: "the owner: never filled", viewer: 610, reason: ""},
		{name: "no primary", viewer: fillViewer, noPrimary: true, reason: "remix-visibility-prefs-miss"},
		{name: "no blocked-by reader", viewer: fillViewer, noReader: true, reason: "remix-visibility-prefs-miss"},
		{name: "the hash unreadable", viewer: fillViewer, keyErr: true, reason: "remix-visibility-prefs-unread"},
		{name: "the fill read fails", viewer: fillViewer, fail: true, reason: hiddenprefs.ReasonFillFailed, filled: true},
		{name: "the list re-read not a list", viewer: fillViewer, hash: map[string]string{hiddenprefs.FieldBlockedByUsers: string(jspack.Pack("x"))}, reason: hiddenprefs.ReasonShape},
	} {
		t.Run(c.name, func(t *testing.T) {
			var args []any
			db := hostCheckDB(hostRow(1, "Scanned", nil), &args)
			rdb := testkit.NewRedis()
			if c.hash != nil {
				rdb.SetHash(hiddenprefs.HashKey(c.viewer), c.hash)
			}
			if c.keyErr {
				rdb.KeyErr = func(string) error { return errors.New("shard down") }
			}
			fill := &fillDB{rows: map[string][]int{hiddenprefs.FieldBlockedByUsers: c.rows}}
			if c.fail {
				fill.fail = errors.New("primary down")
			}
			replica := &fillDB{}
			var reader BlockedBy = stubBlockedBy{}
			if c.noReader {
				reader = nil
			}
			d := &Deps{Replica: db, Primary: db, Hosts: &hydrate.PackedReader{Redis: testkit.NewRedis()},
				BlockedBy: reader, ServeOwnerView: true,
				BlockedByFill: &hiddenprefs.Deps{Cache: rdb, FillMisses: true, Replica: replica.db(), Primary: fill.db()}}
			if c.noPrimary {
				d.BlockedByFill.Primary = nil
			}
			_, err := ServeVisibility(context.Background(), d, VisibilityRequest{
				Input: VisibilityInput{ImageID: hostCheckID}, Level: 31, ViewerID: c.viewer,
			})
			if got := fallback.Reason(err); got != c.reason {
				t.Errorf("reason %q (%v), want %q", got, err, c.reason)
			}
			if c.reason == "" && (err == nil || !strings.Contains(err.Error(), "after the host check")) {
				t.Errorf("%v, want the host check passed and the next statement sent", err)
			}
			if filled := len(fill.fields) > 0; filled != c.filled {
				t.Errorf("filled %v (%v), want %v", filled, fill.fields, c.filled)
			}
			if c.filled && (!slices.Equal(fill.fields, []string{hiddenprefs.FieldBlockedByUsers}) || fill.args[0] != c.viewer) {
				t.Errorf("fills %v bound %v, want only %s for the viewer", fill.fields, fill.args, hiddenprefs.FieldBlockedByUsers)
			}
			if len(replica.fields) != 0 {
				t.Errorf("replica fills %v, want none (the block list reads the primary)", replica.fields)
			}
		})
	}
}
