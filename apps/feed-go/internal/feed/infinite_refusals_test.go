package feed

import (
	"net/http"
	"strings"
	"testing"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// wantInfiniteAnswer checks err is reason's fallback marked with kind's tRPC answer.
func wantInfiniteAnswer(t *testing.T, name string, err error, reason string, kind nodeanswer.Kind, status int, code, msg string) {
	t.Helper()
	a, ok := nodeanswer.From(err)
	if fallback.Reason(err) != reason || !ok || a.Kind != kind || a.Status != status || a.TRPCCode != code || a.TRPCMessage != msg {
		t.Errorf("%s: reason %q answer %+v (%v); want %s %s %d %s %q", name, fallback.Reason(err), a, ok, reason, kind, status, code, msg)
	}
}

// FEED_GO_INFINITE_ANSWER_FEED_REFUSED: a feed query the mapper rejects is answerWithoutFeed's
// BAD_REQUEST with Node's own message, on the same fallback reason; off, the plain fallback.
func TestServeInfiniteFeedRefused(t *testing.T) {
	for _, c := range []struct {
		name, reason, msg string
		m                 map[string]any
	}{
		{"an unparsed cursor", "feed-cursor:unparsed", "Malformed cursor; pass the nextCursor from the previous page", map[string]any{"cursor": "nope"}},
		{"past the deep offset", "feed-offset>20000", "This feed cannot be paged this far; narrow the filters", map[string]any{"cursor": num("20001")}},
		{"past the deep offset, an offset cursor", "feed-offset>20000", "This feed cannot be paged this far; narrow the filters", map[string]any{"cursor": "20001|1700000000000"}},
	} {
		f := newInfFixture(t)
		f.deps.Ports.AnswerFeedRefused = true
		_, _, _, err := serveInf(t, f, c.m, InfiniteRequest{Cap: 1})
		wantInfiniteAnswer(t, c.name, err, c.reason, nodeanswer.InfiniteFeedRefused, http.StatusBadRequest, "BAD_REQUEST", c.msg)
		if len(f.feed.queries) != 0 {
			t.Errorf("%s: feed called %v, want no call", c.name, f.feed.queries)
		}

		f = newInfFixture(t)
		_, _, _, err = serveInf(t, f, c.m, InfiniteRequest{Cap: 1})
		if _, marked := nodeanswer.From(err); fallback.Reason(err) != c.reason || marked {
			t.Errorf("%s off: %v (marked %v), want the plain %s fallback", c.name, err, marked, c.reason)
		}
	}
	// The mapper's `sort:` rejection is answered with answerWithoutFeed's message; a rejection Node does
	// not name keeps its plain fallback.
	d := &InfiniteDeps{Ports: InfinitePorts{AnswerFeedRefused: true}}
	wantInfiniteAnswer(t, "sort", d.feedRefused("sort:Hat Turf"), "feed-sort:Hat Turf", nodeanswer.InfiniteFeedRefused,
		http.StatusBadRequest, "BAD_REQUEST", `Sort "Hat Turf" is not supported`)
	if err := d.feedRefused("other:thing"); fallback.Reason(err) != "feed-other:thing" {
		t.Errorf("an unnamed rejection: %v", err)
	} else if _, marked := nodeanswer.From(err); marked {
		t.Errorf("an unnamed rejection was answered: %v", err)
	}
}

// primaryUsers is a primary database whose User table holds the given names.
func primaryUsers(users map[string]int, reads *int) *testkit.DB {
	return &testkit.DB{Routes: []testkit.Route{{Match: `SELECT id FROM "User" WHERE username = $1 LIMIT 1`, Rows: func(args []any) (*testkit.Rows, error) {
		*reads++
		if id, ok := users[args[0].(string)]; ok {
			return testkit.NewRows([]string{"id"}, []any{id}), nil
		}
		return testkit.NewRows([]string{"id"}), nil
	}}}}
}

// FEED_GO_INFINITE_SERVE_USERNAME_MISS: a username the replica misses is read on the primary
// (findUserIdByUsername's dbWrite fallback): there, it is the creator scope; nowhere, the feed path's
// 404 NOT_FOUND `User not found`, and the Postgres path's hand-back. Off, or without a primary, the
// username-miss fallback with no primary read.
func TestServeInfiniteUsernameMiss(t *testing.T) {
	reads := 0
	f := newInfFixture(t)
	f.deps.Ports.UsernameMiss = true
	f.deps.Primary = primaryUsers(map[string]int{"zed": 2118977}, &reads)
	_, _, _, err := serveInf(t, f, map[string]any{"username": "zed"}, InfiniteRequest{Cap: 1})
	if reads != 1 || len(f.feed.queries) != 1 || !strings.Contains(f.feed.queries[0], "2118977") {
		t.Fatalf("on the primary: reads %d, feed %v (%v); want one read and the creator in the feed query", reads, f.feed.queries, err)
	}

	reads = 0
	f = newInfFixture(t)
	f.deps.Ports.UsernameMiss = true
	f.deps.Primary = primaryUsers(nil, &reads)
	_, _, _, err = serveInf(t, f, map[string]any{"username": "zed"}, InfiniteRequest{Cap: 1})
	wantInfiniteAnswer(t, "nowhere, the feed path", err, "username-miss", nodeanswer.InfiniteUserNotFound, http.StatusNotFound, "NOT_FOUND", "User not found")
	if reads != 1 || len(f.feed.queries) != 0 {
		t.Errorf("nowhere: reads %d feed %v, want one read and no feed call", reads, f.feed.queries)
	}

	reads = 0
	f = newInfFixture(t)
	f.deps.Ports.UsernameMiss = true
	f.deps.Primary = primaryUsers(nil, &reads)
	_, _, _, err = serveInf(t, f, map[string]any{"username": "zed", "ids": []any{num("11")}}, InfiniteRequest{Cap: 1})
	if _, marked := nodeanswer.From(err); fallback.Reason(err) != "username-miss" || marked || reads != 1 {
		t.Errorf("nowhere, the Postgres path: %v (marked %v, reads %d), want the plain username-miss", err, marked, reads)
	}

	for name, setup := range map[string]func(*infFixture){
		"off":        func(f *infFixture) { f.deps.Primary = primaryUsers(nil, &reads) },
		"no primary": func(f *infFixture) { f.deps.Ports.UsernameMiss = true },
	} {
		reads = 0
		f = newInfFixture(t)
		setup(f)
		_, _, _, err = serveInf(t, f, map[string]any{"username": "zed"}, InfiniteRequest{Cap: 1})
		if _, marked := nodeanswer.From(err); fallback.Reason(err) != "username-miss" || marked || reads != 0 {
			t.Errorf("%s: %v (marked %v, reads %d), want the plain username-miss and no primary read", name, err, marked, reads)
		}
	}
}

// SortOutsideSchema marks an `input-sort` whose value ImageSort does not hold (the schema's refusal);
// Random and Recently Added outside a collection are ImageSort values Node answers later.
func TestSortOutsideSchema(t *testing.T) {
	for input, outside := range map[string]bool{
		`{"sort":"Most%20Reactions"}`: true,
		`{"sort":"Hot"}`:              true,
		`{"sort":5}`:                  true,
		`{"sort":["Newest"]}`:         true,
		`{"sort":"Random"}`:           false,
		`{"sort":"Recently Added"}`:   false,
	} {
		_, err := ParseInfinite(parseObj(t, input))
		if fallback.Reason(err) != "input-sort" || SortOutsideSchema(err) != outside {
			t.Errorf("%s: %v (outside %v), want input-sort, outside %v", input, err, SortOutsideSchema(err), outside)
		}
	}
	if _, err := ParseInfinite(parseObj(t, `{"sort":"Newest"}`)); err != nil || SortOutsideSchema(err) {
		t.Errorf("a valid sort: %v", err)
	}
}
