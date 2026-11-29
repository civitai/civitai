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

// With WithNoTimeAnswer (FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE_NO_TIME), a failure the retry has no
// time for (under NoTimeRetryMin left) is returned still marked as the app's 503 (no_time_answered)
// instead of unmarked (handed_back), with its own reason and no second call; with that much left the
// second call is made, even with less than one whole feed call left. Without WithFeedRetry the mark
// changes nothing (one call, returned marked, no outcome).
func TestInfiniteFeedRetryNoTimeAnswer(t *testing.T) {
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
		// Under NoTimeRetryMin (500 ms) left: no second call, the first failure answered as is.
		{"400ms left, failed call: answered", true, 400 * time.Millisecond, []scriptStep{{err: errRefused}}, 1, []string{"no_time_answered"}, "feed-unavailable", true},
		{"400ms left, a 502: answered", true, 400 * time.Millisecond, []scriptStep{{status: 502}}, 1, []string{"no_time_answered"}, "feed-status", true},
		// 3 s left is under one whole 5 s call (handed_back without the mark), but over NoTimeRetryMin:
		// the second call is made.
		{"3s left, failed call: retried, a page", true, 3 * time.Second, []scriptStep{{err: errRefused}, {status: 200}}, 2, []string{"recovered"}, "", false},
		{"3s left, failed call twice: the 503", true, 3 * time.Second, []scriptStep{{err: errRefused}, {err: errRefused}}, 2, []string{"failed"}, "feed-unavailable", true},
		{"40s left: retried as before", true, 40 * time.Second, []scriptStep{{err: errRefused}, {status: 200}}, 2, []string{"recovered"}, "", false},
		{"3s left, a 400: not the 503, as before", true, 3 * time.Second, []scriptStep{{status: 400}}, 1, nil, "feed-status", false},
		{"no retry on the ctx: marked, no outcome", false, 3 * time.Second, []scriptStep{{err: errRefused}}, 1, nil, "feed-unavailable", true},
	} {
		f := newInfFixture(t)
		sf := &scriptFeed{t: t, script: c.script}
		var outcomes []string
		ctx := WithNoTimeAnswer(context.Background())
		if c.retry {
			ctx = WithFeedRetry(ctx, func(o string) { outcomes = append(outcomes, o) })
		}
		ctx, cancel := context.WithTimeout(ctx, c.left)
		_, err := serveInfCtx(t, ctx, f, sf)
		cancel()
		if len(sf.queries) != c.wantCalls {
			t.Errorf("%s: feed called %d times, want %d", c.name, len(sf.queries), c.wantCalls)
		}
		if !slices.Equal(outcomes, c.wantOutcomes) {
			t.Errorf("%s: retry outcomes %v, want %v", c.name, outcomes, c.wantOutcomes)
		}
		if got := fallback.Reason(err); got != c.wantReason {
			t.Errorf("%s: reason %q (%v), want %q", c.name, got, err, c.wantReason)
		}
		if got := IsUnavailable(err); got != c.wantMarked {
			t.Errorf("%s: IsUnavailable = %v, want %v", c.name, got, c.wantMarked)
		}
	}
}

// The time split under WithNoTimeAnswer, as literals: the first call is cut to the time left minus
// 2 s when that is under the fetcher's per-call timeout, and has no limit of its own otherwise; the
// second call is made with at least 500 ms left, with the time left minus 250 ms.
func TestNoTimeSplitLiterals(t *testing.T) {
	const attempt = 5 * time.Second
	for _, c := range []struct {
		left, want time.Duration
	}{
		{6 * time.Second, 4 * time.Second}, // the 6 s budget: a 4 s first call, 2 s kept back
		{3300 * time.Millisecond, 1300 * time.Millisecond},
		{7 * time.Second, 0},         // 5 s already leaves 2 s: the call keeps its own timeout
		{9 * time.Second, 0},         // likewise
		{2 * time.Second, 0},         // no room for both calls: the first keeps it all
		{1700 * time.Millisecond, 0}, // likewise
		{6900 * time.Millisecond, 4900 * time.Millisecond},
	} {
		if got := noTimeFirstLimit(c.left, attempt); got != c.want {
			t.Errorf("noTimeFirstLimit(%v, 5s) = %v, want %v", c.left, got, c.want)
		}
	}
	if got := noTimeFirstLimit(6*time.Second, 3*time.Second); got != 0 {
		t.Errorf("noTimeFirstLimit(6s, own 3s) = %v, want 0 (3 s already leaves 3 s)", got)
	}
	for _, c := range []struct {
		left  time.Duration
		want  time.Duration
		retry bool
	}{
		{1900 * time.Millisecond, 1650 * time.Millisecond, true}, // after a 4 s first call that hung
		{3 * time.Second, 2750 * time.Millisecond, true},
		{700 * time.Millisecond, 450 * time.Millisecond, true},
		{500 * time.Millisecond, 250 * time.Millisecond, true},
		{499 * time.Millisecond, 0, false},
		{100 * time.Millisecond, 0, false},
	} {
		got, retry := noTimeRetryLimit(c.left)
		if got != c.want || retry != c.retry {
			t.Errorf("noTimeRetryLimit(%v) = %v, %v, want %v, %v", c.left, got, retry, c.want, c.retry)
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

// The deadline each call sees, under WithNoTimeAnswer with the 6 s budget: the first call's context
// ends 2 s before the request's (at 4 s), and after a fast failure the second call's ends 250 ms before
// it. Without WithNoTimeAnswer both calls see the request's own deadline, as before.
func TestNoTimeCallDeadlines(t *testing.T) {
	const budget = 6 * time.Second
	for _, c := range []struct {
		name                 string
		noTime               bool
		firstMin, firstMax   time.Duration
		secondMin, secondMax time.Duration
	}{
		{"no-time on", true, 3800 * time.Millisecond, 4 * time.Second, 5500 * time.Millisecond, 5750 * time.Millisecond},
		{"no-time off (retry on)", false, 5800 * time.Millisecond, budget, 5800 * time.Millisecond, budget},
	} {
		f := newInfFixture(t)
		df := &deadlineFeed{t: t, script: []deadlineStep{{err: errRefused}, {status: 200}}}
		var outcomes []string
		ctx := WithFeedRetry(context.Background(), func(o string) { outcomes = append(outcomes, o) })
		if c.noTime {
			ctx = WithNoTimeAnswer(ctx)
		}
		ctx, cancel := context.WithTimeout(ctx, budget)
		// A fast first failure leaves the whole 6 s, over one 5 s call: off, the retry runs too.
		_, err := serveInfCtx(t, ctx, f, timedDeadlineFeed{df, 5 * time.Second})
		cancel()
		if err != nil || len(df.left) != 2 || !slices.Equal(outcomes, []string{"recovered"}) {
			t.Fatalf("%s: err %v, calls %d, outcomes %v, want a page after 2 calls (recovered)", c.name, err, len(df.left), outcomes)
		}
		if l := df.left[0]; l < c.firstMin || l > c.firstMax {
			t.Errorf("%s: first call had %v left, want %v..%v", c.name, l, c.firstMin, c.firstMax)
		}
		if l := df.left[1]; l < c.secondMin || l > c.secondMax {
			t.Errorf("%s: second call had %v left, want %v..%v", c.name, l, c.secondMin, c.secondMax)
		}
	}
}

// timedDeadlineFeed is a deadlineFeed reporting its own per-call timeout.
type timedDeadlineFeed struct {
	*deadlineFeed
	timeout time.Duration
}

func (f timedDeadlineFeed) AttemptTimeout() time.Duration { return f.timeout }

// The case the switch was made for: a first call that times out. Under WithNoTimeAnswer it is cut
// short (left minus 2 s), so the second call still has time: a second answer is served (recovered), a
// second call that hangs too fails at its own limit, 250 ms before the request's deadline, as the
// app's 503 (failed, feed-unavailable, class deadline), not as the request's deadline. Before, the
// first call kept the request's whole time, and with less than one whole call left after it the
// failure was answered at once (no_time_answered) with no second call. The budget is 2.6 s (a 0.6 s
// first call), so the test stays short; TestNoTimeSplitLiterals pins the 6 s budget's 4 s.
func TestNoTimeFirstCallTimesOut(t *testing.T) {
	const budget = 2600 * time.Millisecond
	for _, c := range []struct {
		name        string
		second      deadlineStep
		wantOutcome string
		wantMarked  bool
	}{
		{"then a page", deadlineStep{status: 200}, "recovered", false},
		{"then it hangs again", deadlineStep{hang: true}, "failed", true},
	} {
		f := newInfFixture(t)
		df := &deadlineFeed{t: t, script: []deadlineStep{{hang: true}, c.second}}
		var outcomes []string
		ctx := WithNoTimeAnswer(WithFeedRetry(context.Background(), func(o string) { outcomes = append(outcomes, o) }))
		ctx, cancel := context.WithTimeout(ctx, budget)
		start := time.Now()
		ans, err := serveInfCtx(t, ctx, f, timedDeadlineFeed{df, 5 * time.Second})
		took := time.Since(start)
		reqErr := ctx.Err()
		cancel()
		if len(df.left) != 2 || !slices.Equal(outcomes, []string{c.wantOutcome}) {
			t.Fatalf("%s: calls %d, outcomes %v, want 2 calls and [%s]", c.name, len(df.left), outcomes, c.wantOutcome)
		}
		if l := df.left[0]; l < 400*time.Millisecond || l > 600*time.Millisecond {
			t.Errorf("%s: first call had %v left, want 0.4..0.6s (2.6s minus 2s)", c.name, l)
		}
		if got := IsUnavailable(err); got != c.wantMarked {
			t.Errorf("%s: IsUnavailable = %v (%v), want %v", c.name, got, err, c.wantMarked)
		}
		if c.wantMarked {
			if fallback.Reason(err) != "feed-unavailable" || fallback.SafeDetail(err) != "deadline" {
				t.Errorf("%s: err %v (%s/%s), want feed-unavailable/deadline", c.name, err, fallback.Reason(err), fallback.SafeDetail(err))
			}
			if reqErr != nil || took > budget-100*time.Millisecond {
				t.Errorf("%s: the request's own context ended (%v) or it took %v: the second call must end first", c.name, reqErr, took)
			}
		} else if err != nil || ans == nil {
			t.Errorf("%s: answer %v, error %v, want a page", c.name, ans, err)
		}
	}
}

// An anonymous first page (never the app's 503) keeps its whole call under WithNoTimeAnswer: it is not
// cut short, and its failure is handed back unmarked with no second call, as without it.
func TestNoTimeAnonymousFirstPageKeepsItsCall(t *testing.T) {
	f := newInfFixture(t)
	df := &deadlineFeed{t: t, script: []deadlineStep{{err: errRefused}}}
	var outcomes []string
	ctx := WithNoTimeAnswer(WithFeedRetry(context.Background(), func(o string) { outcomes = append(outcomes, o) }))
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	f.deps.Feed = timedDeadlineFeed{df, 5 * time.Second}
	in, err := ParseInfinite(map[string]any{})
	if err != nil {
		t.Fatal(err)
	}
	_, err = ServeInfinite(ctx, f.deps, InfiniteRequest{Input: in, Cap: 1})
	if len(df.left) != 1 || len(outcomes) != 0 {
		t.Fatalf("calls %d, outcomes %v, want 1 call and none", len(df.left), outcomes)
	}
	if l := df.left[0]; l < 5800*time.Millisecond {
		t.Errorf("first call had %v left, want the request's whole ~6s", l)
	}
	if fallback.Reason(err) != "feed-unavailable" || IsUnavailable(err) {
		t.Fatalf("err %v (marked %v), want the unmarked feed-unavailable fallback", err, IsUnavailable(err))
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
