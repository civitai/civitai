package modelfeed

import (
	"fmt"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/superjson"
)

// boundRefusedKind is nodeanswer.GetAllPublishedBoundRefused's value, spelled out so the table below also
// compiles (and goes red) against a tree without it.
const boundRefusedKind = "getall-published-bound-refused"

// The earliest days publishedDateSchema accepts. The schema's round trip (`new Date(<day>T00:00:00.000Z)
// .toISOString()`) passes every day of year 0 and year 1, and publishedRangeError checks only one end,
// a reversed range and the width, so getModelsRaw builds the page query with publishedRangeBounds.
// pgDbRead.cancellableQuery binds a Date as `date.toISOString()` (formatSqlParam,
// packages/civitai-db/src/db-helpers.ts), an untyped text parameter Postgres reads as the column's
// `timestamp(3)`:
//
//   - year 1: `0001-01-01T00:00:00.000Z` is a real timestamp, the query runs, and its answer is the
//     page (no model is published in year 1: an empty one). 0001-01-01 is also time.Time's zero, so
//     the bound must be carried as a bound, never read as "no range".
//   - year 0: `0000-…` is no timestamp Postgres reads (`22008 date/time field value out of range`,
//     raised at bind on the first such parameter: the CTE's gte, which is always the year-0 end), so
//     getModelsFeed's throwDbError makes it a 500 INTERNAL_SERVER_ERROR. pgx would instead send Go's
//     year 0 as `0001 BC`, which Postgres accepts, so the page query must never be sent: the answer
//     is Node's 500 (nodeanswer.GetAllPublishedBoundRefused), after every early return getModelsRaw
//     makes ahead of the page query.
//   - the latest day, 9999-12-31, as publishedTo: the lt is the midnight after it, which toISOString
//     writes `+010000-01-01T00:00:00.000Z` and Postgres refuses (`22009 time zone displacement out
//     of range`): the same 500. pgx would send Go's year 10000 in binary, which Postgres accepts.
//
// Red before the change: every year-0 range and every range starting 0001-01-01 was the
// `input-published-range` hand-back (detail `day-out-of-range`); the year-10000 lt was computed.
func TestPublishedRangeEarliestDays(t *testing.T) {
	if boundRefusedKind != nodeanswer.GetAllPublishedBoundRefused {
		t.Fatalf("boundRefusedKind %q is not nodeanswer.GetAllPublishedBoundRefused", boundRefusedKind)
	}
	y0 := func(v string) string { return `date/time field value out of range: "` + v + `"` }
	for _, c := range []struct {
		from, to string
		// gte and lt are publishedRangeBounds: from's midnight and the midnight after to.
		gte, lt time.Time
		// refused is the message of the error Postgres raises on the first parameter it refuses ("" for
		// a range it reads).
		refused string
	}{
		{"0001-01-01", "0001-01-05", day(1, 1, 1), day(1, 1, 6), ""},
		{"0001-01-01", "0001-01-01", day(1, 1, 1), day(1, 1, 2), ""},
		{"0001-01-02", "0001-01-05", day(1, 1, 2), day(1, 1, 6), ""},
		{"0001-12-31", "0002-01-31", day(1, 12, 31), day(2, 2, 1), ""},
		{"0000-01-01", "0000-01-10", day(0, 1, 1), day(0, 1, 11), y0("0000-01-01T00:00:00.000Z")},
		{"0000-01-01", "0000-01-01", day(0, 1, 1), day(0, 1, 2), y0("0000-01-01T00:00:00.000Z")},
		{"0000-12-31", "0001-01-02", day(0, 12, 31), day(1, 1, 3), y0("0000-12-31T00:00:00.000Z")},
		{"0000-12-31", "0000-12-31", day(0, 12, 31), day(1, 1, 1), y0("0000-12-31T00:00:00.000Z")},
		{"0000-02-29", "0000-03-01", day(0, 2, 29), day(0, 3, 2), y0("0000-02-29T00:00:00.000Z")},
		{"9999-12-01", "9999-12-31", day(9999, 12, 1), day(10000, 1, 1), `time zone displacement out of range: "+010000-01-01T00:00:00.000Z"`},
		{"9999-12-31", "9999-12-31", day(9999, 12, 31), day(10000, 1, 1), `time zone displacement out of range: "+010000-01-01T00:00:00.000Z"`},
		{"9999-12-01", "9999-12-30", day(9999, 12, 1), day(9999, 12, 31), ""},
	} {
		name := c.from + ".." + c.to
		raw := fmt.Sprintf(`{"json":{"publishedFrom":%q,"publishedTo":%q,"limit":2,"browsingLevel":1,"period":"AllTime"}}`, c.from, c.to)
		in, err := parseWith(t, raw, Ports{PublishedRange: true})
		if err != nil {
			t.Errorf("%s: handed back %q (detail %q): %v; want served", name, fallback.Reason(err), fallback.SafeDetail(err), err)
			continue
		}
		if !in.PublishedFrom.Equal(c.gte) || !in.PublishedTo.Equal(c.lt.AddDate(0, 0, -1)) {
			t.Errorf("%s: parsed %v .. %v", name, in.PublishedFrom, in.PublishedTo)
		}
		e := newEnv([]testRow{})
		ans, err := serve(t, e, in, nil)
		if c.refused == "" {
			// The normal compute: the page query runs with both bounds bound, in the CTE and the WHERE.
			if err != nil {
				t.Errorf("%s: %v (%q), want the page", name, err, fallback.Reason(err))
				continue
			}
			if len(items(t, ans)) != 0 {
				t.Errorf("%s: %d items, want the empty page", name, len(items(t, ans)))
			}
			if v, _ := ans.Value.Get("nextCursor"); v != (superjson.Undefined{}) {
				t.Errorf("%s: nextCursor %v, want undefined", name, v)
			}
			if len(e.queries) != 1 || !strings.HasPrefix(strings.TrimSpace(e.queries[0]), "WITH ranged AS MATERIALIZED") ||
				!strings.Contains(e.queries[0], `m."publishedAt" >= $`) || !strings.Contains(e.queries[0], `m."publishedAt" < $`) {
				t.Errorf("%s: %d page queries, want one carrying the range: %.200s", name, len(e.queries), norm(strings.Join(e.queries, " | ")))
				continue
			}
			var times []time.Time
			for _, a := range e.args[0] {
				if tm, ok := a.(time.Time); ok {
					times = append(times, tm)
				}
			}
			if want := []time.Time{c.gte, c.lt, c.gte, c.lt}; !reflect.DeepEqual(times, want) {
				t.Errorf("%s: bound %v, want %v", name, times, want)
			}
			continue
		}
		// Node's 500, and no page query sent.
		a, ok := nodeanswer.From(err)
		if !ok {
			t.Errorf("%s: %v (%q), want Node's 500", name, err, fallback.Reason(err))
			continue
		}
		want := nodeanswer.Answer{Kind: boundRefusedKind, Status: http.StatusInternalServerError, TRPCCode: "INTERNAL_SERVER_ERROR",
			TRPCMessage: c.refused}
		if !reflect.DeepEqual(a, want) {
			t.Errorf("%s: answer %+v, want %+v", name, a, want)
		}
		if len(e.queries) != 0 {
			t.Errorf("%s: %d page queries sent, want none", name, len(e.queries))
		}
	}
}

// A year-0 range is Node's 500 only where getModelsRaw reaches its page query: an early return ahead
// of it (here a blocked tag, enforceBlockedBrowsingTagsForModels' empty page) answers first, as in Node.
func TestPublishedRangeYearZeroAfterEarlyReturns(t *testing.T) {
	in, err := parseWith(t, `{"json":{"publishedFrom":"0000-01-01","publishedTo":"0000-01-10","tag":"Blocked Tag","limit":2,"browsingLevel":1}}`,
		Ports{PublishedRange: true})
	if err != nil {
		t.Fatalf("handed back %q (detail %q): %v; want served", fallback.Reason(err), fallback.SafeDetail(err), err)
	}
	e := newEnv()
	ans, err := serve(t, e, in, nil)
	if err != nil || len(items(t, ans)) != 0 || len(e.queries) != 0 {
		t.Fatalf("blocked tag, year-0 range: %v (%q) queries=%d; want the empty page, no query", err, fallback.Reason(err), len(e.queries))
	}
}

// Node parses the cursor (getCursorClauses' parseCursor, whose wrong token count is its 400) before it
// sends the page query, so a cursor it refuses answers ahead of a year-0 range's 500: the cursor's own
// answer, never the published bound's.
func TestPublishedRangeYearZeroAfterCursorRefusal(t *testing.T) {
	in, err := parseWith(t, `{"json":{"publishedFrom":"0000-01-01","publishedTo":"0000-01-10","limit":2,"browsingLevel":1}}`,
		Ports{PublishedRange: true})
	if err != nil {
		t.Fatalf("handed back %q (detail %q): %v; want served", fallback.Reason(err), fallback.SafeDetail(err), err)
	}
	in.Cursor = "1|2|3|4"
	e := newEnv([]testRow{})
	_, err = serve(t, e, in, nil)
	if a, ok := nodeanswer.From(err); fallback.Reason(err) != "model-cursor" || (ok && a.Kind == nodeanswer.GetAllPublishedBoundRefused) || len(e.queries) != 0 {
		t.Fatalf("year-0 range, a 4-token cursor: %v (%q, answer %+v), queries=%d; want the cursor's model-cursor, no query",
			err, fallback.Reason(err), a, len(e.queries))
	}
}
