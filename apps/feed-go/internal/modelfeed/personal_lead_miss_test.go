package modelfeed

import (
	"context"
	"errors"
	"reflect"
	"sort"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// FEED_GO_GETALL_SERVE_PERSONAL_LEAD_CANDIDATES_MISS (PersonalLeadStore.ServeCandidatesMiss): the
// candidate list read as getPersonalLeadCandidates reads it (src/server/services/model.service.ts):
//
//	if (entry === 'unavailable') return null;
//	if (!entry || Date.now() - entry.cachedAt > FRESH_MS) { …background refresh… }
//	if (entry) candidatesL1 = { data: entry.data, at: Date.now() };
//	return entry?.data ?? null;
//
// so a stale entry is served and kept in process, a missing or unreadable one is null: no lead.
func TestPersonalLeadCandidatesMissServed(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		const key = "ns:packed:caches:personal-hot-lead-candidates"
		cache := testkit.NewRedis()
		var seen []string
		s := &PersonalLeadStore{Redis: cache, Prefix: "ns:", ServeCandidatesMiss: true,
			Observe: func(m string) { seen = append(seen, m) }}
		ctx := context.Background()
		cache.SetString(key, candidateEntry(time.Now().Add(-40*time.Minute)))
		got, err := s.Candidates(ctx)
		if err != nil || !reflect.DeepEqual(got, wantCandidates) {
			t.Fatalf("stale: %+v, %v; want %+v", got, err, wantCandidates)
		}
		// Kept in process for 60 s like a fresh one: served with the entry gone, no read.
		cache.DelKey(key)
		time.Sleep(59 * time.Second)
		if got, err := s.Candidates(ctx); err != nil || !reflect.DeepEqual(got, wantCandidates) || cache.Calls != 1 {
			t.Fatalf("in-process stale copy at 59s: %+v, %v after %d reads", got, err, cache.Calls)
		}
		time.Sleep(time.Second)
		if _, err := s.Candidates(ctx); !errors.Is(err, errNoPersonalLeadCandidates) || fallback.Reason(err) != "" {
			t.Fatalf("missing: %v (%q), want errNoPersonalLeadCandidates, no fallback", err, fallback.Reason(err))
		}
		cache.Err = errors.New("redis: connection refused")
		if _, err := s.Candidates(ctx); !errors.Is(err, errNoPersonalLeadCandidates) || fallback.Reason(err) != "" {
			t.Fatalf("unreadable: %v, want errNoPersonalLeadCandidates", err)
		}
		cache.Err = nil
		// An entry not in Node's shape still hands back (not modelled), and counts nothing.
		cache.SetString(key, []byte{0xc1})
		if _, err := s.Candidates(ctx); fallback.Reason(err) != ReasonPersonalLeadCandidates {
			t.Fatalf("undecodable: %v, want %q", err, ReasonPersonalLeadCandidates)
		}
		if want := []string{"candidates-stale", "candidates-missing", "candidates-unavailable"}; !reflect.DeepEqual(seen, want) {
			t.Fatalf("observed %v, want %v", seen, want)
		}
	})
	// Off: the stale entry hands back, as before (control: the same store, switch off).
	cache := testkit.NewRedis()
	cache.SetString("ns:packed:caches:personal-hot-lead-candidates", candidateEntry(time.Now().Add(-40*time.Minute)))
	if _, err := (&PersonalLeadStore{Redis: cache, Prefix: "ns:"}).Candidates(context.Background()); fallback.Reason(err) != ReasonPersonalLeadCandidates {
		t.Fatalf("off, stale: %v, want %q", err, ReasonPersonalLeadCandidates)
	}
}

// Page 1 with no candidate list: `if (result === 'failed' || result === 'no-candidates') return [];`
// before the write. The page is plain Hot (the official pin, then the main page), and the viewer's
// lead key is not written.
func TestServePersonalLeadPage1NoCandidates(t *testing.T) {
	src := leadSources()
	src.candErr = errNoPersonalLeadCandidates
	e, cache := page1Env(src,
		[]testRow{{id: 3, owner: 9, cursor: "7|3"}, {id: 1, owner: 9, cursor: "6|1"}},
		[]testRow{{id: 10, owner: 9, cursor: "5|10"}, {id: 11, owner: 9, cursor: "4|11"}},
	)
	var observed []string
	e.deps.ObservePersonalLeadCompute = func(o string, _ time.Duration) { observed = append(observed, o) }
	ans, err := servePage1(e, leadPage1Input(), false)
	if err != nil {
		t.Fatalf("Serve: %v", err)
	}
	if got := itemIDs(t, ans); !reflect.DeepEqual(got, []int64{3, 1, 10, 11}) {
		t.Fatalf("items %v, want [3 1 10 11]", got)
	}
	if !reflect.DeepEqual(observed, []string{"no-candidates"}) {
		t.Fatalf("compute observed %v, want [no-candidates]", observed)
	}
	if cache.Has(leadKey) {
		raw, _ := cache.String(leadKey)
		t.Fatalf("lead key written: %x, want nothing", raw)
	}
	if got := idArg(t, e.queries[0], e.args[0], "= ANY"); !reflect.DeepEqual(got, []int{3, 1, 99}) {
		t.Fatalf("pinned page binds %v, want [3 1 99]", got)
	}
}

// FEED_GO_GETALL_SERVE_PERSONAL_LEAD_HIDDEN_MISS (PersonalLeadStore.ServeHiddenMiss): getAllHiddenForUsersCached
// reads each field as `hashFields[field] ?? fill(field)`, and computePersonalLead reads four of them.
// A missing field the lead does not read changes nothing; one it reads is its source query's ids
// (the replica for hidden models and users, the primary for the block lists); an unreadable hash
// reads all four from source. A field in a shape Node does not write still hands back, as does a
// block-list miss with no primary.
func TestPersonalLeadHiddenMissFilled(t *testing.T) {
	const key = "ns:packed:user:4101:hidden-prefs"
	ctx := context.Background()
	var mu sync.Mutex
	reads := map[string][]any{}
	route := func(db, name, match string, ids ...int32) testkit.Route {
		return testkit.Route{Match: match, SQLRows: func(sql string, a []any) (*testkit.Rows, error) {
			mu.Lock()
			reads[db+" "+name] = a
			mu.Unlock()
			rows := make([][]any, len(ids))
			for i, id := range ids {
				rows[i] = []any{id}
			}
			return testkit.NewRows([]string{"id"}, rows...), nil
		}}
	}
	replica := &testkit.DB{Routes: []testkit.Route{
		route("replica", "models", `"ModelEngagement" WHERE "userId" = $1 AND "type" = 'Hide'::"ModelEngagementType"`, 71, 72),
		route("replica", "users", `WHERE ue."userId" = $1 AND ue.type = 'Hide'::"UserEngagementType"`, 81),
	}}
	primary := &testkit.DB{Routes: []testkit.Route{
		route("primary", "blocked", `WHERE ue."userId" = $1 AND ue.type = 'Block'::"UserEngagementType"`, 82, 84),
		route("primary", "blockedBy", `WHERE ue."targetUserId" = $1 AND ue.type = 'Block'::"UserEngagementType"`, 83),
	}}
	store := func(h map[string]string, err error) (*PersonalLeadStore, *[]string) {
		cache := testkit.NewRedis()
		if h != nil {
			cache.SetHash(key, h)
		}
		cache.Err = err
		var observed []string
		seen := &observed
		return &PersonalLeadStore{Redis: cache, Prefix: "ns:", DB: replica, Primary: primary, ServeHiddenMiss: true,
			Observe: func(m string) { *seen = append(*seen, m) }}, seen
	}
	for _, c := range []struct {
		name    string
		hash    func() map[string]string
		readErr error
		want    PersonalLeadHidden
		reads   []string
		seen    []string
	}{
		{"every field cached", hiddenHash, nil,
			PersonalLeadHidden{ModelIDs: []int{7, 8}, UserIDs: []int{21, 22, 24, 23}}, nil, nil},
		{"an unread field missing (implicit images, tags)", func() map[string]string {
			h := hiddenHash()
			delete(h, "hidden-images-implicit")
			delete(h, "hidden-tags-4")
			h["hidden-images-3"] = string(jspack.Pack(nil))
			return h
		}, nil, PersonalLeadHidden{ModelIDs: []int{7, 8}, UserIDs: []int{21, 22, 24, 23}}, nil, nil},
		{"hidden models and blocked-by missing", func() map[string]string {
			h := hiddenHash()
			delete(h, "hidden-models-3")
			h["blocked-by-users-2"] = string(jspack.Pack(nil))
			return h
		}, nil, PersonalLeadHidden{ModelIDs: []int{71, 72}, UserIDs: []int{21, 22, 24, 83}},
			[]string{"primary blockedBy", "replica models"}, []string{"hidden-filled"}},
		{"no hash at all", func() map[string]string { return nil }, nil,
			PersonalLeadHidden{ModelIDs: []int{71, 72}, UserIDs: []int{81, 82, 84, 83}},
			[]string{"primary blocked", "primary blockedBy", "replica models", "replica users"}, []string{"hidden-filled"}},
		{"an unreadable hash", hiddenHash, errors.New("redis: connection refused"),
			PersonalLeadHidden{ModelIDs: []int{71, 72}, UserIDs: []int{81, 82, 84, 83}},
			[]string{"primary blocked", "primary blockedBy", "replica models", "replica users"}, []string{"hidden-filled"}},
	} {
		for k := range reads {
			delete(reads, k)
		}
		s, seen := store(c.hash(), c.readErr)
		got, err := s.Hidden(ctx, leadViewerID)
		if err != nil || !reflect.DeepEqual(got, c.want) {
			t.Errorf("%s: %+v, %v; want %+v", c.name, got, err, c.want)
		}
		keys := make([]string, 0, len(reads))
		for k, a := range reads {
			keys = append(keys, k)
			if !reflect.DeepEqual(a, []any{4101}) {
				t.Errorf("%s: %s args %v, want [4101]", c.name, k, a)
			}
		}
		sort.Strings(keys)
		if len(keys) == 0 {
			keys = nil
		}
		if !reflect.DeepEqual(keys, c.reads) || !reflect.DeepEqual(*seen, c.seen) {
			t.Errorf("%s: reads %v observed %v, want %v / %v", c.name, keys, *seen, c.reads, c.seen)
		}
	}
	// A cached field Node does not write in that shape still hands back.
	h := hiddenHash()
	h["hidden-models-3"] = string(jspack.Pack(7))
	s, _ := store(h, nil)
	if _, err := s.Hidden(ctx, leadViewerID); fallback.Reason(err) != ReasonPersonalLeadHidden {
		t.Fatalf("misshapen: %v, want %q", err, ReasonPersonalLeadHidden)
	}
	// A block-list miss with no primary hands back.
	h = hiddenHash()
	delete(h, "blocked-users-2")
	s, _ = store(h, nil)
	s.Primary = nil
	if _, err := s.Hidden(ctx, leadViewerID); fallback.Reason(err) != ReasonPersonalLeadHidden {
		t.Fatalf("no primary: %v, want %q", err, ReasonPersonalLeadHidden)
	}
	// Off (control): an unread field missing hands back, as before.
	h = hiddenHash()
	delete(h, "hidden-images-implicit")
	s, _ = store(h, nil)
	s.ServeHiddenMiss = false
	if _, err := s.Hidden(ctx, leadViewerID); fallback.Reason(err) != ReasonPersonalLeadHidden {
		t.Fatalf("off: %v, want %q", err, ReasonPersonalLeadHidden)
	}
	// The statements, whole (user-preferences.service.ts HiddenModels / HiddenUsers / BlockedUsers /
	// BlockedByUsers, ids only).
	for got, want := range map[string]string{
		sqlLeadHiddenModels: `SELECT "modelId" FROM "ModelEngagement" WHERE "userId" = $1 AND "type" = 'Hide'::"ModelEngagementType"`,
		sqlLeadHiddenUsers:  `SELECT ue."targetUserId" FROM "UserEngagement" ue JOIN "User" u ON u."id" = ue."targetUserId" WHERE ue."userId" = $1 AND ue.type = 'Hide'::"UserEngagementType"`,
		sqlLeadBlockedUsers: `SELECT ue."targetUserId" FROM "UserEngagement" ue JOIN "User" u ON u."id" = ue."targetUserId" WHERE ue."userId" = $1 AND ue.type = 'Block'::"UserEngagementType"`,
		sqlLeadBlockedBy:    `SELECT ue."userId" FROM "UserEngagement" ue JOIN "User" u ON u."id" = ue."userId" WHERE ue."targetUserId" = $1 AND ue.type = 'Block'::"UserEngagementType"`,
	} {
		if got != want {
			t.Errorf("statement\n  %s\nwant\n  %s", got, want)
		}
	}
}

// followsErr is leadSources whose follow-list read answers err (hydrate.Sources.UserFollows' fallbacks).
type followsErr struct {
	*fakeLeadSources
	err error
}

func (f followsErr) Follows(context.Context, int) ([]int, error) { return nil, f.err }

// FEED_GO_GETALL_SERVE_PERSONAL_LEAD_FAILED (Config.ServePersonalLeadFailed), page 1:
// getPersonalLeadModelIds' `compute(…).catch(() => 'failed')` then `if (result === 'failed' …) return [];`
// before the write, and `if (cached === 'unavailable') return [];` before any compute. Each is plain
// Hot ([3 1 10 11]: the official pin, then the main page) with the lead key not written, counted.
// Off, each hands back as before.
func TestServePersonalLeadPage1Failed(t *testing.T) {
	plainHot := func() [][]testRow {
		return [][]testRow{
			{{id: 3, owner: 9, cursor: "7|3"}, {id: 1, owner: 9, cursor: "6|1"}},
			{{id: 10, owner: 9, cursor: "5|10"}, {id: 11, owner: 9, cursor: "4|11"}},
		}
	}
	for _, c := range []struct {
		name     string
		src      func() PersonalLeadSources
		readErr  bool
		offWhy   string
		observed string
	}{
		{"a database error in the compute", func() PersonalLeadSources {
			s := leadSources()
			s.stakeErr = errors.New("pg: connection reset")
			return s
		}, false, ReasonPersonalLeadFailed, "compute-failed"},
		{"a follow-list replica fill that failed", func() PersonalLeadSources {
			return followsErr{leadSources(), fallback.Wrap("user-follows-miss-failed", errors.New("pg: timeout"))}
		}, false, "user-follows-miss-failed", "follows-miss"},
		{"a lead read the cache could not answer", func() PersonalLeadSources { return leadSources() }, true,
			ReasonPersonalLeadReadFailed, "lead-unavailable"},
	} {
		for _, on := range []bool{true, false} {
			e, cache := page1Env(c.src(), plainHot()...)
			var seen []string
			e.deps.Config.ServePersonalLeadFailed = on
			e.deps.ObservePersonalLead = func(m string) { seen = append(seen, m) }
			if c.readErr {
				cache.Err = errors.New("redis: i/o timeout")
			}
			ans, err := servePage1(e, leadPage1Input(), false)
			if !on {
				if fallback.Reason(err) != c.offWhy {
					t.Errorf("%s, off: %v (%q), want %q", c.name, err, fallback.Reason(err), c.offWhy)
				}
				continue
			}
			if err != nil {
				t.Errorf("%s: %v", c.name, err)
				continue
			}
			if got := itemIDs(t, ans); !reflect.DeepEqual(got, []int64{3, 1, 10, 11}) {
				t.Errorf("%s: items %v, want [3 1 10 11]", c.name, got)
			}
			cache.Err = nil
			if cache.Has(leadKey) {
				t.Errorf("%s: lead key written", c.name)
			}
			if !reflect.DeepEqual(seen, []string{c.observed}) {
				t.Errorf("%s: observed %v, want [%s]", c.name, seen, c.observed)
			}
		}
	}
}

// A later page whose lead read fails: `cached === 'unavailable'` is no lead, so only the official pin
// is excluded, counted lead-unavailable. Off, it hands back (read-failed), as before.
func TestServePersonalLeadCursorReadFailed(t *testing.T) {
	for _, on := range []bool{true, false} {
		e, cache := leadEnv([]testRow{{id: 12, owner: 9, cursor: "5|12"}})
		cache.SetString(leadKey, jspack.Pack([]any{7, 5}))
		cache.Err = errors.New("redis: i/o timeout")
		var seen []string
		e.deps.Config.ServePersonalLeadFailed = on
		e.deps.ObservePersonalLead = func(m string) { seen = append(seen, m) }
		_, err := serveLead(e, leadCursorInput())
		if !on {
			if fallback.Reason(err) != ReasonPersonalLeadReadFailed {
				t.Fatalf("off: %v, want %q", err, ReasonPersonalLeadReadFailed)
			}
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		if got := idArg(t, e.queries[0], e.args[0], "!= ALL"); !reflect.DeepEqual(got, []int{3, 1, 99}) {
			t.Fatalf("excludes %v, want the official [3 1 99] only", got)
		}
		if !reflect.DeepEqual(seen, []string{"lead-unavailable"}) {
			t.Fatalf("observed %v, want [lead-unavailable]", seen)
		}
	}
	// A cached entry Node would decode differently is not a read failure: still handed back with the
	// switch on (undecodable).
	e, cache := leadEnv([]testRow{{id: 12, owner: 9, cursor: "5|12"}})
	cache.SetString(leadKey, []byte{0xc1})
	e.deps.Config.ServePersonalLeadFailed = true
	if _, err := serveLead(e, leadCursorInput()); fallback.Reason(err) != ReasonPersonalLeadUndecodable {
		t.Fatalf("undecodable, on: %v, want %q", err, ReasonPersonalLeadUndecodable)
	}
}

// With the switch on, only Node's own failures are answered: a plain user-follows-miss (no fill ran:
// Node fills it and serves a lead), a hidden-preferences hand-back and a follow-list shape mismatch
// still hand back, counting nothing; so does a compute error on a cancelled request.
func TestServePersonalLeadPage1FailedOnlyNodesFailures(t *testing.T) {
	for _, c := range []struct {
		name string
		src  PersonalLeadSources
		ctx  func() context.Context
		want string
	}{
		{"a follow list no fill ran for", followsErr{leadSources(), fallback.Safef("user-follows-miss", "1 id")}, nil, "user-follows-miss"},
		{"a follow list in another shape", followsErr{leadSources(), fallback.Safef("user-follows-shape", "follows")}, nil, "user-follows-shape"},
		{"a hidden-preferences hand-back", func() PersonalLeadSources {
			s := leadSources()
			s.hiddenErr = fallback.Safef(ReasonPersonalLeadHidden, "shape")
			return s
		}(), nil, ReasonPersonalLeadHidden},
	} {
		e, _ := page1Env(c.src)
		var seen []string
		e.deps.Config.ServePersonalLeadFailed = true
		e.deps.ObservePersonalLead = func(m string) { seen = append(seen, m) }
		if _, err := servePage1(e, leadPage1Input(), false); fallback.Reason(err) != c.want || len(seen) != 0 {
			t.Errorf("%s: %v (%q) observed %v, want %q and nothing counted", c.name, err, fallback.Reason(err), seen, c.want)
		}
	}
	// A cancelled request is not read as Node's failure: the lead read error is not answered.
	e, cache := page1Env(leadSources())
	var seen []string
	e.deps.Config.ServePersonalLeadFailed = true
	e.deps.ObservePersonalLead = func(m string) { seen = append(seen, m) }
	cache.Err = errors.New("redis: i/o timeout")
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	_, err := Serve(ctx, e.deps, Request{Input: leadPage1Input(), Viewer: &Viewer{ID: leadViewerID}, PersonalLeadFirstPage: true})
	if fallback.Reason(err) == "" && err == nil || len(seen) != 0 {
		t.Fatalf("cancelled: %v observed %v, want a hand-back and nothing counted", err, seen)
	}
}
