package feed

import (
	"context"
	"errors"
	"slices"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
)

// scriptFeed answers its calls in order from script (a step with err set fails the call, else it
// answers status with ids), and records the queries. A call past the script fails the test.
type scriptFeed struct {
	t       *testing.T
	script  []scriptStep
	queries []string
	timeout time.Duration // 0: no AttemptTimeout method is consulted (see timedScriptFeed)
}

type scriptStep struct {
	status int
	ids    []int
	err    error
}

func (f *scriptFeed) Fetch(_ context.Context, query string) (feedsvc.Answer, error) {
	f.queries = append(f.queries, query)
	n := len(f.queries)
	if n > len(f.script) {
		f.t.Fatalf("feed called %d times, script has %d steps", n, len(f.script))
	}
	s := f.script[n-1]
	if s.err != nil {
		return feedsvc.Answer{}, s.err
	}
	return feedsvc.Answer{Status: s.status, IDs: s.ids}, nil
}

// timedScriptFeed is a scriptFeed with its own per-call timeout, as feedsvc.Client reports it.
type timedScriptFeed struct{ *scriptFeed }

func (f timedScriptFeed) AttemptTimeout() time.Duration { return f.timeout }

// serveInfCtx is serveInf's ServeInfinite call under ctx, for a signed-in viewer (whose failed feed
// call is the app's 503: lastGoodKey is undefined), returning only the answer and the error.
func serveInfCtx(t *testing.T, ctx context.Context, f *infFixture, fetcher FeedFetcher) (*InfiniteAnswer, error) {
	t.Helper()
	f.deps.Feed = fetcher
	in, err := ParseInfinite(map[string]any{})
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	return ServeInfinite(ctx, f.deps, InfiniteRequest{Input: in, Cap: 1, Viewer: &Viewer{ID: 5}})
}

var errRefused = errors.New("dial tcp: connection refused")

// With the retry on (WithFeedRetry: the route answers the app's 503 itself), a feed call that fails
// as that 503 is made once more, at once and with the same query, as the app's own call after a
// hand-back would be: a second answer is served (recovered), a second failure is the 503 (failed), and
// a second call that answers neither (a 4xx) is that answer as before (other). A first result that is
// not the 503 (a page, a 4xx, an anonymous first page's unmarked failure) is never retried.
func TestInfiniteFeedRetry(t *testing.T) {
	ok := scriptStep{status: 200}
	down := scriptStep{err: errRefused}
	for _, c := range []struct {
		name         string
		script       []scriptStep
		wantCalls    int
		wantOutcomes []string
		wantReason   string // "" = answered
		wantMarked   bool
	}{
		{"failed call, then a page", []scriptStep{down, ok}, 2, []string{"recovered"}, "", false},
		{"503, then a page", []scriptStep{{status: 503}, ok}, 2, []string{"recovered"}, "", false},
		{"failed call twice", []scriptStep{down, down}, 2, []string{"failed"}, "feed-unavailable", true},
		{"502, then a failed call", []scriptStep{{status: 502}, down}, 2, []string{"failed"}, "feed-unavailable", true},
		{"failed call, then a 500", []scriptStep{down, {status: 500}}, 2, []string{"failed"}, "feed-status", true},
		{"failed call, then a 400", []scriptStep{down, {status: 400}}, 2, []string{"other"}, "feed-status", false},
		{"a page: no retry", []scriptStep{ok}, 1, nil, "", false},
		{"a 400: not retried", []scriptStep{{status: 400}}, 1, nil, "feed-status", false},
		{"a 404: not retried", []scriptStep{{status: 404}}, 1, nil, "feed-status", false},
		{"a 600: not retried", []scriptStep{{status: 600}}, 1, nil, "feed-status", false},
	} {
		f := newInfFixture(t)
		sf := &scriptFeed{t: t, script: c.script}
		var outcomes []string
		ctx := WithFeedRetry(context.Background(), func(o string) { outcomes = append(outcomes, o) })
		ans, err := serveInfCtx(t, ctx, f, sf)
		if len(sf.queries) != c.wantCalls {
			t.Errorf("%s: feed called %d times, want %d", c.name, len(sf.queries), c.wantCalls)
		}
		if len(sf.queries) == 2 && sf.queries[0] != sf.queries[1] {
			t.Errorf("%s: retry query %q differs from the first %q", c.name, sf.queries[1], sf.queries[0])
		}
		if !slices.Equal(outcomes, c.wantOutcomes) {
			t.Errorf("%s: retry outcomes %v, want %v", c.name, outcomes, c.wantOutcomes)
		}
		if got := fallback.Reason(err); got != c.wantReason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.wantReason)
		}
		if c.wantReason == "" && (err != nil || ans == nil) {
			t.Errorf("%s: answer %v, error %v, want a page", c.name, ans, err)
		}
		if got := IsUnavailable(err); got != c.wantMarked {
			t.Errorf("%s: IsUnavailable = %v, want %v", c.name, got, c.wantMarked)
		}
	}
}

// An anonymous first page's failed call is not the app's 503 (the app may answer it from its
// last-good page): it is handed back unmarked and the app's call is the second one, so it is not
// retried here even with the retry on.
func TestInfiniteFeedRetryNotForAnonymousFirstPage(t *testing.T) {
	f := newInfFixture(t)
	sf := &scriptFeed{t: t, script: []scriptStep{{err: errRefused}, {status: 200}}}
	var outcomes []string
	ctx := WithFeedRetry(context.Background(), func(o string) { outcomes = append(outcomes, o) })
	f.deps.Feed = sf
	in, err := ParseInfinite(map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	_, err = ServeInfinite(ctx, f.deps, InfiniteRequest{Input: in, Cap: 1})
	if len(sf.queries) != 1 || len(outcomes) != 0 {
		t.Fatalf("feed called %d times, outcomes %v, want 1 call and none", len(sf.queries), outcomes)
	}
	if fallback.Reason(err) != "feed-unavailable" || IsUnavailable(err) {
		t.Fatalf("err %v (marked %v), want the unmarked feed-unavailable fallback", err, IsUnavailable(err))
	}
}

// With the retry off (no WithFeedRetry: the switch is off, or a shadow or probe compute), the failed
// call is made once and returned marked, exactly as before: the hand-back gives the app's call.
func TestInfiniteFeedRetryOff(t *testing.T) {
	f := newInfFixture(t)
	sf := &scriptFeed{t: t, script: []scriptStep{{err: errRefused}, {status: 200}}}
	_, err := serveInfCtx(t, context.Background(), f, sf)
	if len(sf.queries) != 1 {
		t.Fatalf("feed called %d times, want 1", len(sf.queries))
	}
	if fallback.Reason(err) != "feed-unavailable" || !IsUnavailable(err) {
		t.Fatalf("err %v (marked %v), want the marked feed-unavailable fallback", err, IsUnavailable(err))
	}
}

// The retry gets a whole feed call's time, as the app's call after a hand-back does: when the
// request's deadline leaves less than the fetcher's per-call timeout, nothing is retried here and the
// failure is handed back unmarked (handed_back), so the app makes the second call; with at least that
// left, it is retried. The timeout read is the fetcher's own (feedsvc.Client.AttemptTimeout), else
// feedsvc.Timeout (5 s).
func TestInfiniteFeedRetryRespectsTheDeadline(t *testing.T) {
	for _, c := range []struct {
		name         string
		left         time.Duration
		ownTimeout   time.Duration // 0: the fetcher has no AttemptTimeout (feedsvc.Timeout applies)
		wantCalls    int
		wantOutcomes []string
		wantMarked   bool
	}{
		{"3s left, 5s default call: handed back", 3 * time.Second, 0, 1, []string{"handed_back"}, false},
		{"40s left, 5s default call: retried", 40 * time.Second, 0, 2, []string{"failed"}, true},
		{"3s left, 1s own call: retried", 3 * time.Second, time.Second, 2, []string{"failed"}, true},
		{"3s left, 7s own call: handed back", 3 * time.Second, 7 * time.Second, 1, []string{"handed_back"}, false},
	} {
		f := newInfFixture(t)
		sf := &scriptFeed{t: t, script: []scriptStep{{err: errRefused}, {err: errRefused}}, timeout: c.ownTimeout}
		var fetcher FeedFetcher = sf
		if c.ownTimeout != 0 {
			fetcher = timedScriptFeed{sf}
		}
		var outcomes []string
		ctx, cancel := context.WithTimeout(WithFeedRetry(context.Background(), func(o string) { outcomes = append(outcomes, o) }), c.left)
		_, err := serveInfCtx(t, ctx, f, fetcher)
		cancel()
		if len(sf.queries) != c.wantCalls {
			t.Errorf("%s: feed called %d times, want %d", c.name, len(sf.queries), c.wantCalls)
		}
		if !slices.Equal(outcomes, c.wantOutcomes) {
			t.Errorf("%s: retry outcomes %v, want %v", c.name, outcomes, c.wantOutcomes)
		}
		if fallback.Reason(err) != "feed-unavailable" {
			t.Errorf("%s: reason %q (%v), want feed-unavailable", c.name, fallback.Reason(err), err)
		}
		if got := IsUnavailable(err); got != c.wantMarked {
			t.Errorf("%s: IsUnavailable = %v, want %v", c.name, got, c.wantMarked)
		}
	}
}

// With WithShortRetry (FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE_NO_TIME), a failure the whole-call
// retry has no time for gets a second call anyway when at least ShortRetryMin is left: a page from it
// is served (short_recovered), a failure of it is handed back UNMARKED (short_handed_back), never the
// 503. Under ShortRetryMin it is handed back at once (handed_back), as without it. With a whole call
// left the retry runs as without it. Without WithFeedRetry it changes nothing (one call, returned
// marked, no outcome).
func TestInfiniteFeedShortRetry(t *testing.T) {
	for _, c := range []struct {
		name         string
		retry        bool
		left         time.Duration
		script       []scriptStep
		wantCalls    int
		wantOutcomes []string
		wantReason   string
		wantMarked   bool
	}{
		{"3s left, failed call, then a page", true, 3 * time.Second, []scriptStep{{err: errRefused}, {status: 200}}, 2, []string{"short_recovered"}, "", false},
		{"3s left, failed call twice: handed back", true, 3 * time.Second, []scriptStep{{err: errRefused}, {err: errRefused}}, 2, []string{"short_handed_back"}, "feed-unavailable", false},
		{"3s left, a 502 then a 500: handed back", true, 3 * time.Second, []scriptStep{{status: 502}, {status: 500}}, 2, []string{"short_handed_back"}, "feed-status", false},
		{"3s left, failed call then a 400: other, as that answer", true, 3 * time.Second, []scriptStep{{err: errRefused}, {status: 400}}, 2, []string{"other"}, "feed-status", false},
		{"400ms left: handed back at once", true, 400 * time.Millisecond, []scriptStep{{err: errRefused}}, 1, []string{"handed_back"}, "feed-unavailable", false},
		{"40s left: the whole-call retry, as before", true, 40 * time.Second, []scriptStep{{err: errRefused}, {err: errRefused}}, 2, []string{"failed"}, "feed-unavailable", true},
		{"3s left, a 400: not retried", true, 3 * time.Second, []scriptStep{{status: 400}}, 1, nil, "feed-status", false},
		{"no retry on the ctx: marked, no outcome", false, 3 * time.Second, []scriptStep{{err: errRefused}}, 1, nil, "feed-unavailable", true},
	} {
		f := newInfFixture(t)
		sf := &scriptFeed{t: t, script: c.script}
		var outcomes []string
		ctx := WithShortRetry(context.Background())
		if c.retry {
			ctx = WithFeedRetry(ctx, func(o string) { outcomes = append(outcomes, o) })
		}
		ctx, cancel := context.WithTimeout(ctx, c.left)
		ans, err := serveInfCtx(t, ctx, f, sf)
		cancel()
		if len(sf.queries) != c.wantCalls {
			t.Errorf("%s: feed called %d times, want %d", c.name, len(sf.queries), c.wantCalls)
		}
		if len(sf.queries) == 2 && sf.queries[0] != sf.queries[1] {
			t.Errorf("%s: retry query %q differs from the first %q", c.name, sf.queries[1], sf.queries[0])
		}
		if !slices.Equal(outcomes, c.wantOutcomes) {
			t.Errorf("%s: retry outcomes %v, want %v", c.name, outcomes, c.wantOutcomes)
		}
		if got := fallback.Reason(err); got != c.wantReason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.wantReason)
		}
		if c.wantReason == "" && (err != nil || ans == nil) {
			t.Errorf("%s: answer %v, error %v, want a page", c.name, ans, err)
		}
		if got := IsUnavailable(err); got != c.wantMarked {
			t.Errorf("%s: IsUnavailable = %v, want %v", c.name, got, c.wantMarked)
		}
	}
}

// The short call's time, as literals: made with at least 500 ms left, with the time left minus 250 ms.
func TestShortRetryLimitLiterals(t *testing.T) {
	for _, c := range []struct {
		left  time.Duration
		want  time.Duration
		retry bool
	}{
		{990 * time.Millisecond, 740 * time.Millisecond, true}, // after a 5 s timeout in a 6 s budget
		{1300 * time.Millisecond, 1050 * time.Millisecond, true},
		{700 * time.Millisecond, 450 * time.Millisecond, true},
		{500 * time.Millisecond, 250 * time.Millisecond, true},
		{499 * time.Millisecond, 0, false},
		{100 * time.Millisecond, 0, false},
	} {
		got, retry := shortRetryLimit(c.left)
		if got != c.want || retry != c.retry {
			t.Errorf("shortRetryLimit(%v) = %v, %v, want %v, %v", c.left, got, retry, c.want, c.retry)
		}
	}
}

// deadlineFeed records the time left on each call's context and answers from script; a step with
// hang set waits for the call's context to end and fails with its error, as a feed call that times out.
type deadlineFeed struct {
	t      *testing.T
	script []deadlineStep
	left   []time.Duration // time.Until(ctx.Deadline()) at each call; -1 for no deadline
}

type deadlineStep struct {
	status int
	err    error
	hang   bool
}

func (f *deadlineFeed) Fetch(ctx context.Context, _ string) (feedsvc.Answer, error) {
	left := time.Duration(-1)
	if d, ok := ctx.Deadline(); ok {
		left = time.Until(d)
	}
	f.left = append(f.left, left)
	n := len(f.left)
	if n > len(f.script) {
		f.t.Fatalf("feed called %d times, script has %d steps", n, len(f.script))
	}
	s := f.script[n-1]
	switch {
	case s.hang:
		<-ctx.Done()
		return feedsvc.Answer{}, ctx.Err()
	case s.err != nil:
		return feedsvc.Answer{}, s.err
	}
	return feedsvc.Answer{Status: s.status}, nil
}

// timedDeadlineFeed is a deadlineFeed reporting its own per-call timeout, and ending each call at it
// (as feedsvc.Client.Fetch does).
type timedDeadlineFeed struct {
	*deadlineFeed
	timeout time.Duration
}

func (f timedDeadlineFeed) AttemptTimeout() time.Duration { return f.timeout }

func (f timedDeadlineFeed) Fetch(ctx context.Context, q string) (feedsvc.Answer, error) {
	ctx, cancel := context.WithTimeout(ctx, f.timeout)
	defer cancel()
	return f.deadlineFeed.Fetch(ctx, q)
}

// The case the switch is for: a first call that times out at its own per-call timeout, leaving less
// than one whole call. The first call is NOT cut short (it sees its whole timeout); the short call then
// gets the time left minus 250 ms: a page from it is served, and a second hang ends at that limit,
// before the request's deadline, and is handed back unmarked (feed-unavailable, class deadline). The
// scale is shrunk (a 1 s call in a 1.8 s budget, leaving 0.8 s) so the test stays short.
func TestShortRetryAfterATimeout(t *testing.T) {
	const budget, call = 1800 * time.Millisecond, time.Second
	for _, c := range []struct {
		name        string
		second      deadlineStep
		wantOutcome string
	}{
		{"then a page", deadlineStep{status: 200}, "short_recovered"},
		{"then it hangs again", deadlineStep{hang: true}, "short_handed_back"},
	} {
		f := newInfFixture(t)
		df := &deadlineFeed{t: t, script: []deadlineStep{{hang: true}, c.second}}
		var outcomes []string
		ctx := WithShortRetry(WithFeedRetry(context.Background(), func(o string) { outcomes = append(outcomes, o) }))
		ctx, cancel := context.WithTimeout(ctx, budget)
		start := time.Now()
		ans, err := serveInfCtx(t, ctx, f, timedDeadlineFeed{df, call})
		took := time.Since(start)
		reqErr := ctx.Err()
		cancel()
		if len(df.left) != 2 || !slices.Equal(outcomes, []string{c.wantOutcome}) {
			t.Fatalf("%s: calls %d, outcomes %v, want 2 calls and [%s]", c.name, len(df.left), outcomes, c.wantOutcome)
		}
		if l := df.left[0]; l < 900*time.Millisecond || l > call {
			t.Errorf("%s: first call had %v left, want its whole 1s (not cut short)", c.name, l)
		}
		// The short call's limit is the time left at that point minus 250 ms; measured from the request's
		// own deadline so fixture work before the first call cannot shift it.
		if l := df.left[1]; l < 150*time.Millisecond || l > 550*time.Millisecond {
			t.Errorf("%s: short call had %v left, want at most 0.55s (0.8s left minus 250ms)", c.name, l)
		}
		if c.wantOutcome == "short_recovered" {
			if err != nil || ans == nil {
				t.Errorf("%s: answer %v, error %v, want a page", c.name, ans, err)
			}
			continue
		}
		if IsUnavailable(err) || fallback.Reason(err) != "feed-unavailable" || fallback.SafeDetail(err) != "deadline" {
			t.Errorf("%s: err %v (marked %v, %s/%s), want the unmarked feed-unavailable/deadline hand-back", c.name, err, IsUnavailable(err), fallback.Reason(err), fallback.SafeDetail(err))
		}
		if reqErr != nil || took >= budget {
			t.Errorf("%s: the request's own context ended (%v) or it took %v: the short call must end first", c.name, reqErr, took)
		}
	}
}

// Without WithShortRetry (the switch off), the same timed-out first call is handed back at once, with
// no second call, exactly as before.
func TestShortRetryOffHandsBackAtOnce(t *testing.T) {
	f := newInfFixture(t)
	df := &deadlineFeed{t: t, script: []deadlineStep{{hang: true}}}
	var outcomes []string
	ctx, cancel := context.WithTimeout(WithFeedRetry(context.Background(), func(o string) { outcomes = append(outcomes, o) }), 1800*time.Millisecond)
	defer cancel()
	_, err := serveInfCtx(t, ctx, f, timedDeadlineFeed{df, time.Second})
	if len(df.left) != 1 || !slices.Equal(outcomes, []string{"handed_back"}) {
		t.Fatalf("calls %d, outcomes %v, want 1 call and [handed_back]", len(df.left), outcomes)
	}
	if IsUnavailable(err) || fallback.Reason(err) != "feed-unavailable" {
		t.Fatalf("err %v (marked %v), want the unmarked feed-unavailable hand-back", err, IsUnavailable(err))
	}
}

// The request's own context ending during the second call is that context's error (the `deadline` /
// `canceled` fallback the server makes of it, a hand-back), never the 503: counted as other.
func TestInfiniteFeedRetryContextEnds(t *testing.T) {
	f := newInfFixture(t)
	ctx, cancel := context.WithCancel(context.Background())
	var outcomes []string
	ctx = WithFeedRetry(ctx, func(o string) { outcomes = append(outcomes, o) })
	sf := &cancelOnSecond{scriptFeed: scriptFeed{t: t, script: []scriptStep{{err: errRefused}, {err: errRefused}}}, cancel: cancel}
	_, err := serveInfCtx(t, ctx, f, sf)
	defer cancel()
	if len(sf.queries) != 2 || !slices.Equal(outcomes, []string{"other"}) {
		t.Fatalf("feed called %d times, outcomes %v, want 2 and [other]", len(sf.queries), outcomes)
	}
	if !errors.Is(err, context.Canceled) || IsUnavailable(err) {
		t.Fatalf("err %v (marked %v), want context.Canceled, unmarked", err, IsUnavailable(err))
	}
}

// cancelOnSecond cancels the request's context during the second call, before failing it.
type cancelOnSecond struct {
	scriptFeed
	cancel context.CancelFunc
}

func (f *cancelOnSecond) Fetch(ctx context.Context, query string) (feedsvc.Answer, error) {
	if len(f.queries) == 1 {
		f.cancel()
	}
	return f.scriptFeed.Fetch(ctx, query)
}

// feedsvc.Client's per-call timeout, as the retry's deadline check reads it: feedsvc.Timeout unset,
// the client's own when set.
func TestClientAttemptTimeout(t *testing.T) {
	if got := (&feedsvc.Client{}).AttemptTimeout(); got != 5*time.Second {
		t.Errorf("unset: %v, want 5s", got)
	}
	if got := (&feedsvc.Client{Timeout: 1500 * time.Millisecond}).AttemptTimeout(); got != 1500*time.Millisecond {
		t.Errorf("set: %v, want 1.5s", got)
	}
	if got := attemptTimeout(&feedsvc.Client{Timeout: 2 * time.Second}); got != 2*time.Second {
		t.Errorf("attemptTimeout(client 2s) = %v, want 2s", got)
	}
}
