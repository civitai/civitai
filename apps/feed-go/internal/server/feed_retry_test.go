package server

import (
	"context"
	"errors"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"slices"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
)

// retryFeed is the feed service failing its first `fail` calls with a refused connection, then
// answering an empty page; it counts the calls.
type retryFeed struct {
	mu    sync.Mutex
	fail  int
	calls int
}

func (f *retryFeed) Fetch(context.Context, string) (feedsvc.Answer, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.calls++
	if f.calls <= f.fail {
		return feedsvc.Answer{}, errors.New("dial tcp: connection refused")
	}
	return feedsvc.Answer{Status: 200}, nil
}

// feedRetryCount reads feed_go_feed_retry_total{feed_endpoint="infinite",outcome}.
func feedRetryCount(t *testing.T, reg *prometheus.Registry, outcome string) float64 {
	t.Helper()
	v, _ := metricValue(t, reg, "feed_go_feed_retry_total", map[string]string{"feed_endpoint": "infinite", "outcome": outcome})
	return v
}

// The public image.getInfinite route end to end (the real compute, resolver and feed handler), for a
// signed-in viewer, whose failed feed call is the app's 503: with FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE
// on, the call is made a second time here before that 503, as the app's own call after a hand-back
// would be. A second answer is served (recovered), a second failure is the 503 (failed). With a
// request budget shorter than one feed call (2 s against the client's 5 s) there is no second call
// here: the request is handed back, the app's call being the retry (handed_back), unless
// FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE_NO_TIME is on, when a short second call is made with the
// time left (short_recovered), its failure still handed back (short_handed_back), never the 503.
// Off, there is one call and the request is handed back as before (the app makes the second), with no
// retry counted, whatever the no-time switch says.
func TestServeInfiniteRetriesTheFeedCallBeforeThe503(t *testing.T) {
	const input = `{"json":{"browsingLevel":1,"sort":"Newest","limit":10}}`
	for _, c := range []struct {
		name        string
		answer      bool
		noTime      bool          // AnswerInfiniteFeedUnavailableNoTime
		budget      time.Duration // 0: DefaultRequestBudget (6 s)
		fail        int
		wantCode    int
		wantCalls   int
		wantProxied int
		wantRetry   map[string]float64
		wantOutcome map[string]float64
	}{
		{"on, a failure then a page", true, false, 0, 1, http.StatusOK, 2, 0,
			map[string]float64{"recovered": 1, "failed": 0, "other": 0, "handed_back": 0, "short_recovered": 0, "short_handed_back": 0},
			map[string]float64{"served_empty": 1, "feed_unavailable": 0, "fallback": 0}},
		{"on, two failures", true, false, 0, 2, http.StatusServiceUnavailable, 2, 0,
			map[string]float64{"recovered": 0, "failed": 1, "other": 0, "handed_back": 0, "short_recovered": 0, "short_handed_back": 0},
			map[string]float64{"served_empty": 0, "feed_unavailable": 1, "fallback": 0}},
		{"off, a failure", false, false, 0, 1, http.StatusTeapot, 1, 1,
			map[string]float64{"recovered": 0, "failed": 0, "other": 0, "handed_back": 0, "short_recovered": 0, "short_handed_back": 0},
			map[string]float64{"served_empty": 0, "feed_unavailable": 0, "fallback": 1}},
		{"on, a 2s budget: handed back", true, false, 2 * time.Second, 2, http.StatusTeapot, 1, 1,
			map[string]float64{"recovered": 0, "failed": 0, "other": 0, "handed_back": 1, "short_recovered": 0, "short_handed_back": 0},
			map[string]float64{"served_empty": 0, "feed_unavailable": 0, "fallback": 1}},
		// FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE_NO_TIME: with a 2 s budget (under one whole call) a
		// short second call is made with the time left; its failure is handed back as before, never
		// the 503. Under 500 ms left it is handed back at once.
		{"on, no-time on, a 2s budget: short call, a page", true, true, 2 * time.Second, 1, http.StatusOK, 2, 0,
			map[string]float64{"recovered": 0, "failed": 0, "other": 0, "handed_back": 0, "short_recovered": 1, "short_handed_back": 0},
			map[string]float64{"served_empty": 1, "feed_unavailable": 0, "fallback": 0}},
		{"on, no-time on, a 2s budget: short call fails, handed back", true, true, 2 * time.Second, 2, http.StatusTeapot, 2, 1,
			map[string]float64{"recovered": 0, "failed": 0, "other": 0, "handed_back": 0, "short_recovered": 0, "short_handed_back": 1},
			map[string]float64{"served_empty": 0, "feed_unavailable": 0, "fallback": 1}},
		{"on, no-time on, a 400ms budget: handed back at once", true, true, 400 * time.Millisecond, 2, http.StatusTeapot, 1, 1,
			map[string]float64{"recovered": 0, "failed": 0, "other": 0, "handed_back": 1, "short_recovered": 0, "short_handed_back": 0},
			map[string]float64{"served_empty": 0, "feed_unavailable": 0, "fallback": 1}},
		{"on, no-time on, the default budget: retried as before", true, true, 0, 2, http.StatusServiceUnavailable, 2, 0,
			map[string]float64{"recovered": 0, "failed": 1, "other": 0, "handed_back": 0, "short_recovered": 0, "short_handed_back": 0},
			map[string]float64{"served_empty": 0, "feed_unavailable": 1, "fallback": 0}},
		{"off, no-time on, a 2s budget: handed back, no retry", false, true, 2 * time.Second, 1, http.StatusTeapot, 1, 1,
			map[string]float64{"recovered": 0, "failed": 0, "other": 0, "handed_back": 0, "short_recovered": 0, "short_handed_back": 0},
			map[string]float64{"served_empty": 0, "feed_unavailable": 0, "fallback": 1}},
	} {
		f := newComputeFixture(t)
		reg := prometheus.NewRegistry()
		rf := &retryFeed{fail: c.fail}
		f.s.Metrics = NewMetrics(reg)
		f.s.Deps.Feed = rf
		f.s.Infinite = &feed.InfiniteDeps{Deps: f.s.Deps}
		f.s.ServeInfinite = true
		f.s.AnswerInfiniteFeedUnavailable = c.answer
		f.s.AnswerInfiniteFeedUnavailableNoTime = c.noTime
		f.s.RequestBudget = c.budget
		f.s.AllowedOrigins = allowed
		proxied := 0
		f.s.Fallback = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
			proxied++
			w.WriteHeader(http.StatusTeapot)
		})
		r := regionRequest("/api/trpc/"+ProcedureInfinite+"?input="+url.QueryEscape(input), map[string]string{"cookie": "civ-token=" + f.token(t, 42)})
		r.Host = "green.example"
		w := httptest.NewRecorder()
		f.s.ServeInfiniteHTTP(w, r)
		body, _ := io.ReadAll(w.Body)
		if w.Code != c.wantCode {
			t.Errorf("%s: status %d (%s), want %d", c.name, w.Code, body, c.wantCode)
		}
		// Every 503 here is the app's own answer, byte for byte (the same literal and headers
		// TestAnswerInfiniteFeedUnavailableWritesNodes503 pins), the no-time one included.
		if c.wantCode == http.StatusServiceUnavailable {
			if string(body) != feedUnavailableSuperjson {
				t.Errorf("%s: body\n  %s\nwant\n  %s", c.name, body, feedUnavailableSuperjson)
			}
			if got := responseHeaders(w.Header()); !maps.Equal(got, feedUnavailableHeaders) {
				t.Errorf("%s: headers %v, want %v", c.name, got, feedUnavailableHeaders)
			}
		}
		if rf.calls != c.wantCalls || proxied != c.wantProxied {
			t.Errorf("%s: feed calls %d, proxied %d, want %d, %d", c.name, rf.calls, proxied, c.wantCalls, c.wantProxied)
		}
		for o, want := range c.wantRetry {
			if v := feedRetryCount(t, reg, o); v != want {
				t.Errorf("%s: feed_go_feed_retry_total{%s} = %v, want %v", c.name, o, v, want)
			}
		}
		for o, want := range c.wantOutcome {
			if v := infiniteServeCount(t, reg, o); v != want {
				t.Errorf("%s: requests{outcome=%s} = %v, want %v", c.name, o, v, want)
			}
		}
	}
}

// feed_go_feed_retry_total exists at 0 for every retry outcome on the infinite route, and on no other
// route (only image.getInfinite retries).
func TestFeedRetryIsSeeded(t *testing.T) {
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	for _, o := range []string{"recovered", "failed", "other", "handed_back", "short_recovered", "short_handed_back"} {
		if v, found := metricValue(t, reg, "feed_go_feed_retry_total", map[string]string{"feed_endpoint": "infinite", "outcome": o}); !found || v != 0 {
			t.Errorf("feed_retry{infinite,%s} = %v found=%v, want a 0 series", o, v, found)
		}
	}
	if !slices.Equal(feed.RetryOutcomes, []string{"recovered", "failed", "other", "handed_back", "short_recovered", "short_handed_back"}) {
		t.Errorf("feed.RetryOutcomes = %v", feed.RetryOutcomes)
	}
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	for _, mf := range mfs {
		if mf.GetName() != "feed_go_feed_retry_total" {
			continue
		}
		if n := len(mf.GetMetric()); n != 6 {
			t.Errorf("feed_go_feed_retry_total has %d series, want 6", n)
		}
	}
}
