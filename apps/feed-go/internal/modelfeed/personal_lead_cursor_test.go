package modelfeed

import (
	"context"
	"errors"
	"reflect"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/jspack"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// leadViewerID is the flagged viewer of these tests; distinct from every id, level and limit below.
const leadViewerID = 4101

// leadKey is getPersonalLeadModelIds' key, `${PERSONAL_HOT_LEAD}:${userId}:${browsingLevel}`, written out
// in full so a wrong prefix, separator or field order shows.
const leadKey = "ns:packed:caches:personal-hot-lead:4101:3"

// leadEnv is pinEnv (official checkpoints 3, 1, 99) with the lead cache on a fake Redis under the "ns:"
// key prefix.
func leadEnv(pages ...[]testRow) (*env, *testkit.Redis) {
	e := pinEnv(pages...)
	cache := testkit.NewRedis()
	e.deps.PersonalLeads = &PackedPersonalLeads{Redis: cache, Prefix: "ns:"}
	return e, cache
}

// leadCursorInput is a flagged viewer's later Hot page: base model Pony (so the official pin applies),
// browsingLevel 35 (Blocked|PG13|PG), which a non-moderator's request resolves to 3 (Blocked stripped):
// the level the key is read at.
func leadCursorInput(limit int) *Input {
	in := hotInput(limit)
	lv := 35
	in.BrowsingLevel, in.Cursor = &lv, "6|11"
	return in
}

func serveLead(e *env, in *Input) (*Answer, error) {
	return Serve(context.Background(), e.deps, Request{Input: in, Viewer: &Viewer{ID: leadViewerID}, PersonalLeadCursor: true})
}

// A later page of a flagged viewer: the cached lead (7, 3, 5; 3 is also official) is excluded beside
// the official pin, lead first, each id once (`[...new Set([...leadIds, ...officialIds])]`), from the
// one main page; no pinned page runs (a cursor), and the answer is that page.
func TestServePersonalLeadCursorExcludesCachedLead(t *testing.T) {
	e, cache := leadEnv([]testRow{{id: 12, owner: 9, cursor: "5|12"}, {id: 13, owner: 9, cursor: "4|13"}})
	cache.SetString(leadKey, jspack.Pack([]any{7, 3, 5}))
	ans, err := serveLead(e, leadCursorInput(2))
	if err != nil {
		t.Fatalf("Serve: %v", err)
	}
	if got := itemIDs(t, ans); !reflect.DeepEqual(got, []int64{12, 13}) || len(e.queries) != 1 {
		t.Fatalf("items %v after %d queries, want [12 13] after 1", got, len(e.queries))
	}
	if got := idArg(t, e.queries[0], e.args[0], "!= ALL"); !reflect.DeepEqual(got, []int{7, 3, 5, 1, 99}) {
		t.Fatalf("main page excludes %v, want [7 3 5 1 99]", got)
	}
	if got := idArg(t, e.queries[0], e.args[0], "= ANY"); got != nil {
		t.Fatalf("a later page is restricted to %v", got)
	}
}

// Outside the official pin (Hot without a base-model filter) the lead alone is excluded.
func TestServePersonalLeadCursorWithoutOfficialPin(t *testing.T) {
	e, cache := leadEnv([]testRow{{id: 12, owner: 9, cursor: "5|12"}})
	cache.SetString(leadKey, jspack.Pack([]any{7, 5}))
	in := leadCursorInput(2)
	in.BaseModels = nil
	if _, err := serveLead(e, in); err != nil {
		t.Fatal(err)
	}
	if got := idArg(t, e.queries[0], e.args[0], "!= ALL"); !reflect.DeepEqual(got, []int{7, 5}) {
		t.Fatalf("excludes %v, want [7 5]", got)
	}
	if e.sources.officialCalls != 0 {
		t.Fatalf("%d official reads, want 0", e.sources.officialCalls)
	}
}

// What a later page reads as no lead (`[]`, so only the official pin is excluded): no entry, an empty
// list, and a value that is not a list (`Array.isArray(cached)` false). Without the pin, nothing is
// excluded at all (no `!= ALL` clause).
func TestServePersonalLeadCursorNoLead(t *testing.T) {
	for name, val := range map[string][]byte{
		"no entry":   nil,
		"empty list": jspack.Pack([]any{}),
		"not a list": jspack.Pack(jspack.O("ids", []any{7})),
		"a number":   jspack.Pack(7),
	} {
		t.Run(name, func(t *testing.T) {
			e, cache := leadEnv([]testRow{{id: 12, owner: 9, cursor: "5|12"}})
			if val != nil {
				cache.SetString(leadKey, val)
			}
			if _, err := serveLead(e, leadCursorInput(2)); err != nil {
				t.Fatal(err)
			}
			if got := idArg(t, e.queries[0], e.args[0], "!= ALL"); !reflect.DeepEqual(got, []int{3, 1, 99}) {
				t.Fatalf("excludes %v, want the official [3 1 99] only", got)
			}
			if cache.Calls != 1 {
				t.Fatalf("%d lead reads, want 1", cache.Calls)
			}
			e2, cache2 := leadEnv([]testRow{{id: 12, owner: 9, cursor: "5|12"}})
			if val != nil {
				cache2.SetString(leadKey, val)
			}
			in := leadCursorInput(2)
			in.BaseModels = nil
			if _, err := serveLead(e2, in); err != nil {
				t.Fatal(err)
			}
			if strings.Contains(e2.queries[0], `mm."modelId" != ALL(`) {
				t.Fatalf("an exclusion with no lead and no pin:\n%s", e2.queries[0])
			}
		})
	}
}

// The key is read at the level the request resolves to (getModelsInfiniteHandler's
// input.browsingLevel: Blocked stripped for a non-moderator, then the domain cap), never the raw one: a
// lead cached only under the raw level is not this viewer's, and one under the capped level is.
func TestServePersonalLeadCursorKeyLevel(t *testing.T) {
	e, cache := leadEnv([]testRow{{id: 12, owner: 9, cursor: "5|12"}})
	cache.SetString("ns:packed:caches:personal-hot-lead:4101:35", jspack.Pack([]any{8}))
	if _, err := serveLead(e, leadCursorInput(2)); err != nil {
		t.Fatal(err)
	}
	if got := idArg(t, e.queries[0], e.args[0], "!= ALL"); !reflect.DeepEqual(got, []int{3, 1, 99}) {
		t.Fatalf("raw-level entry read: excludes %v, want [3 1 99]", got)
	}

	// Signed in on a domain capped to PG/PG13 (3): a sent 7 reads at 7 & 3 = 3.
	e, cache = leadEnv([]testRow{{id: 12, owner: 9, cursor: "5|12"}})
	cache.SetString(leadKey, jspack.Pack([]any{8}))
	in := leadCursorInput(2)
	lv := 7
	in.BrowsingLevel = &lv
	if _, err := Serve(context.Background(), e.deps, Request{Input: in, Viewer: &Viewer{ID: leadViewerID}, Cap: 3, PersonalLeadCursor: true}); err != nil {
		t.Fatal(err)
	}
	if got := idArg(t, e.queries[0], e.args[0], "!= ALL"); !reflect.DeepEqual(got, []int{8, 3, 1, 99}) {
		t.Fatalf("capped: excludes %v, want [8 3 1 99]", got)
	}
}

// A resolved level of 0 is Node's `!browsingLevel`: no lead and no read.
func TestServePersonalLeadCursorLevelZero(t *testing.T) {
	e, cache := leadEnv([]testRow{{id: 12, owner: 9, cursor: "5|12"}})
	cache.SetString("ns:packed:caches:personal-hot-lead:4101:0", jspack.Pack([]any{8}))
	in := leadCursorInput(2)
	lv := 32 // Blocked only: a non-moderator's request resolves to 0
	in.BrowsingLevel = &lv
	if _, err := serveLead(e, in); err != nil {
		t.Fatal(err)
	}
	if cache.Calls != 0 {
		t.Fatalf("%d lead reads at level 0, want 0", cache.Calls)
	}
}

// What hands the later page back: a read error, an entry that does not decode (or is empty), a list
// with an element that is not an int4 integer, and no reader configured.
func TestServePersonalLeadCursorFallbacks(t *testing.T) {
	for _, c := range []struct {
		name   string
		val    []byte
		err    error
		reason string
	}{
		{"read error", nil, errors.New("redis: connection refused"), ReasonPersonalLeadReadFailed},
		{"undecodable", []byte{0xc1}, nil, ReasonPersonalLeadUndecodable},
		{"empty value", []byte{}, nil, ReasonPersonalLeadUndecodable},
		{"fraction", jspack.Pack([]any{7, 2.5}), nil, ReasonPersonalLeadUndecodable},
		{"string element", jspack.Pack([]any{7, "5"}), nil, ReasonPersonalLeadUndecodable},
		{"past int4", jspack.Pack([]any{7, 2147483648}), nil, ReasonPersonalLeadUndecodable},
	} {
		t.Run(c.name, func(t *testing.T) {
			e, cache := leadEnv([]testRow{{id: 12, owner: 9, cursor: "5|12"}})
			if c.val != nil {
				cache.SetString(leadKey, c.val)
			}
			cache.Err = c.err
			_, err := serveLead(e, leadCursorInput(2))
			if got := fallback.Reason(err); got != c.reason {
				t.Fatalf("reason %q (%v), want %q", got, err, c.reason)
			}
			if len(e.queries) != 0 {
				t.Fatalf("%d page queries before the fallback, want 0", len(e.queries))
			}
		})
	}
	e, _ := leadEnv([]testRow{{id: 12, owner: 9, cursor: "5|12"}})
	e.deps.PersonalLeads = nil
	if _, err := serveLead(e, leadCursorInput(2)); fallback.Reason(err) != ReasonPersonalLeadReadFailed {
		t.Fatalf("no reader: %v, want %q", err, ReasonPersonalLeadReadFailed)
	}
}

// Page 1 is never served with the mark: its lead is not computed here, so it falls back before any
// read or query, whatever the cache holds.
func TestServePersonalLeadCursorFirstPageFallsBack(t *testing.T) {
	e, cache := leadEnv([]testRow{{id: 12, owner: 9, cursor: "5|12"}})
	cache.SetString(leadKey, jspack.Pack([]any{7}))
	in := leadCursorInput(2)
	in.Cursor = ""
	if _, err := serveLead(e, in); fallback.Reason(err) != ReasonPersonalHotLead {
		t.Fatalf("page 1: %v, want %q", err, ReasonPersonalHotLead)
	}
	if cache.Calls != 0 || len(e.queries) != 0 {
		t.Fatalf("page 1: %d reads, %d queries, want 0 and 0", cache.Calls, len(e.queries))
	}
}

// Without the mark (an unflagged viewer, or the switch off) the lead cache is never read and only the
// official pin is excluded, as before the port.
func TestServeWithoutPersonalLeadMarkReadsNoLead(t *testing.T) {
	e, cache := leadEnv([]testRow{{id: 12, owner: 9, cursor: "5|12"}})
	cache.SetString(leadKey, jspack.Pack([]any{7}))
	if _, err := Serve(context.Background(), e.deps, Request{Input: leadCursorInput(2), Viewer: &Viewer{ID: leadViewerID}}); err != nil {
		t.Fatal(err)
	}
	if cache.Calls != 0 {
		t.Fatalf("%d lead reads, want 0", cache.Calls)
	}
	if got := idArg(t, e.queries[0], e.args[0], "!= ALL"); !reflect.DeepEqual(got, []int{3, 1, 99}) {
		t.Fatalf("excludes %v, want [3 1 99]", got)
	}
}

func TestPersonalLeadCacheKey(t *testing.T) {
	if got := PersonalLeadCacheKey("", 77, 31); got != "packed:caches:personal-hot-lead:77:31" {
		t.Fatalf("key %q", got)
	}
}
