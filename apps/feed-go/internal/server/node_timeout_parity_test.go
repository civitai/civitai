package server

import (
	"context"
	"io"
	"maps"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"
	"testing/synctest"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/feedsvc"
)

// The literals the parity is stated in, against the app's: FEED_PRIMARY_TIMEOUT_MS is 5_000
// (src/server/services/feed-primary.service.ts) and serveFromFeed makes that call once; the request
// budget the switch replaces is 6 s; the parity budget is 90 s.
func TestNodeTimeoutParityLiterals(t *testing.T) {
	if feedsvc.Timeout != 5*time.Second {
		t.Errorf("feedsvc.Timeout = %v, want 5s (the app's FEED_PRIMARY_TIMEOUT_MS)", feedsvc.Timeout)
	}
	if DefaultRequestBudget != 6*time.Second {
		t.Errorf("DefaultRequestBudget = %v, want 6s", DefaultRequestBudget)
	}
	if NodeParityBudget != 90*time.Second {
		t.Errorf("NodeParityBudget = %v, want 90s", NodeParityBudget)
	}
	// The listener's write deadline follows either parity switch: FEED_GO_NODE_TIMEOUT_PARITY (the tRPC
	// routes) and FEED_GO_V1_NODE_TIMEOUT_PARITY (the REST routes) each put a route under 90 s.
	for _, c := range []struct {
		budget     time.Duration
		parity, v1 bool
		want       time.Duration
	}{
		{0, false, false, 6 * time.Second},
		{2 * time.Second, false, false, 2 * time.Second},
		{0, true, false, 90 * time.Second},
		{2 * time.Second, true, false, 90 * time.Second},
		{120 * time.Second, true, false, 120 * time.Second},
		{120 * time.Second, false, false, 120 * time.Second},
		{0, false, true, 90 * time.Second},
		{2 * time.Second, false, true, 90 * time.Second},
		{120 * time.Second, false, true, 120 * time.Second},
		{0, true, true, 90 * time.Second},
	} {
		s := &Server{RequestBudget: c.budget, NodeTimeoutParity: c.parity, V1NodeTimeoutParity: c.v1}
		if got := s.ListenerBudget(); got != c.want {
			t.Errorf("ListenerBudget(budget %v, parity %v, v1 %v) = %v, want %v", c.budget, c.parity, c.v1, got, c.want)
		}
	}
}

// hungFeed is a feed service that never answers: each call ends when its context does, at the
// latest after the client's own 5 s (as feedsvc.Client.Fetch bounds a call). It records how long
// each call took on the bubble's clock.
type hungFeed struct {
	mu    sync.Mutex
	calls []time.Duration
}

func (f *hungFeed) AttemptTimeout() time.Duration { return 5 * time.Second }

func (f *hungFeed) Fetch(ctx context.Context, _ string) (feedsvc.Answer, error) {
	start := time.Now()
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	<-ctx.Done()
	f.mu.Lock()
	f.calls = append(f.calls, time.Since(start))
	f.mu.Unlock()
	return feedsvc.Answer{}, ctx.Err()
}

// The public image.getInfinite route end to end (the real compute, resolver and feed handler) for a
// signed-in viewer whose feed call hangs, on a fake clock. The app's serveFromFeed makes one call,
// gives up at its 5 s FEED_PRIMARY_TIMEOUT_MS and answers its 503; it never calls again. With
// FEED_GO_NODE_TIMEOUT_PARITY and FEED_GO_INFINITE_ANSWER_FEED_UNAVAILABLE on, this route does the
// same: one 5 s call, then the app's 503 at 5 s, nothing handed back and no retry counted, whatever
// the no-time switch says. Without the parity switch the request's 6 s budget leaves 1 s after the
// timeout, so it is handed back at 5 s (handed_back), or, with the no-time switch, after a short call
// of the 1 s left minus 250 ms (5.75 s, short_handed_back), and the app then makes its own call. With
// the parity switch on and the answer switch off the request is handed back at 5 s, as before.
func TestServeInfiniteNodeTimeoutParityHungFeed(t *testing.T) {
	const input = `{"json":{"browsingLevel":1,"sort":"Newest","limit":10}}`
	zero := map[string]float64{"recovered": 0, "failed": 0, "other": 0, "handed_back": 0, "short_recovered": 0, "short_handed_back": 0}
	with := func(outcome string) map[string]float64 {
		m := maps.Clone(zero)
		m[outcome] = 1
		return m
	}
	for _, c := range []struct {
		name                   string
		parity, answer, noTime bool
		wantCode               int
		wantCalls              []time.Duration
		wantElapsed            time.Duration
		wantProxied            int
		wantRetry              map[string]float64
		wantOutcome            map[string]float64
	}{
		{"parity on: one 5s call, the app's 503", true, true, false, http.StatusServiceUnavailable,
			[]time.Duration{5 * time.Second}, 5 * time.Second, 0, zero,
			map[string]float64{"feed_unavailable": 1, "fallback": 0, "served_empty": 0}},
		{"parity on, no-time on: the same", true, true, true, http.StatusServiceUnavailable,
			[]time.Duration{5 * time.Second}, 5 * time.Second, 0, zero,
			map[string]float64{"feed_unavailable": 1, "fallback": 0, "served_empty": 0}},
		{"parity off: handed back at 5s", false, true, false, http.StatusTeapot,
			[]time.Duration{5 * time.Second}, 5 * time.Second, 1, with("handed_back"),
			map[string]float64{"feed_unavailable": 0, "fallback": 1, "served_empty": 0}},
		{"parity off, no-time on: a 750ms short call, handed back at 5.75s", false, true, true, http.StatusTeapot,
			[]time.Duration{5 * time.Second, 750 * time.Millisecond}, 5750 * time.Millisecond, 1, with("short_handed_back"),
			map[string]float64{"feed_unavailable": 0, "fallback": 1, "served_empty": 0}},
		{"parity on, answer off: handed back at 5s", true, false, false, http.StatusTeapot,
			[]time.Duration{5 * time.Second}, 5 * time.Second, 1, zero,
			map[string]float64{"feed_unavailable": 0, "fallback": 1, "served_empty": 0}},
	} {
		t.Run(c.name, func(t *testing.T) {
			f := newComputeFixture(t)
			synctest.Test(t, func(t *testing.T) {
				// The session token is signed on the bubble's clock, the one the resolver reads.
				f.now = time.Now()
				// The key fetch is the only network call: without keep-alives its connection's
				// goroutines end with the response, so none outlives the bubble.
				f.s.Resolver.Verifier.HTTP = &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
				reg := prometheus.NewRegistry()
				hf := &hungFeed{}
				f.s.Metrics = NewMetrics(reg)
				f.s.Deps.Feed = hf
				f.s.Infinite = &feed.InfiniteDeps{Deps: f.s.Deps}
				f.s.ServeInfinite = true
				f.s.AnswerInfiniteFeedUnavailable = c.answer
				f.s.AnswerInfiniteFeedUnavailableNoTime = c.noTime
				f.s.NodeTimeoutParity = c.parity
				f.s.AllowedOrigins = allowed
				proxied := 0
				f.s.Fallback = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
					proxied++
					w.WriteHeader(http.StatusTeapot)
				})
				r := regionRequest("/api/trpc/"+ProcedureInfinite+"?input="+url.QueryEscape(input), map[string]string{"cookie": "civ-token=" + f.token(t, 42)})
				r.Host = "green.example"
				w := httptest.NewRecorder()
				start := time.Now()
				f.s.ServeInfiniteHTTP(w, r)
				elapsed := time.Since(start)
				body, _ := io.ReadAll(w.Body)
				if w.Code != c.wantCode {
					t.Errorf("status %d (%s), want %d", w.Code, body, c.wantCode)
				}
				if c.wantCode == http.StatusServiceUnavailable {
					if string(body) != feedUnavailableSuperjson {
						t.Errorf("body\n  %s\nwant\n  %s", body, feedUnavailableSuperjson)
					}
					if got := responseHeaders(w.Header()); !maps.Equal(got, feedUnavailableHeaders) {
						t.Errorf("headers %v, want %v", got, feedUnavailableHeaders)
					}
				}
				if elapsed != c.wantElapsed {
					t.Errorf("answered after %v, want %v", elapsed, c.wantElapsed)
				}
				hf.mu.Lock()
				calls := append([]time.Duration(nil), hf.calls...)
				hf.mu.Unlock()
				if len(calls) != len(c.wantCalls) {
					t.Fatalf("feed calls %v, want %v", calls, c.wantCalls)
				}
				for i := range calls {
					if calls[i] != c.wantCalls[i] {
						t.Errorf("feed call %d took %v, want %v", i+1, calls[i], c.wantCalls[i])
					}
				}
				if proxied != c.wantProxied {
					t.Errorf("proxied %d, want %d", proxied, c.wantProxied)
				}
				for o, want := range c.wantRetry {
					if v := feedRetryCount(t, reg, o); v != want {
						t.Errorf("feed_go_feed_retry_total{%s} = %v, want %v", o, v, want)
					}
				}
				for o, want := range c.wantOutcome {
					if v := infiniteServeCount(t, reg, o); v != want {
						t.Errorf("requests{outcome=%s} = %v, want %v", o, v, want)
					}
				}
			})
		})
	}
}

// A feed call that fails at once (a refused connection, twice in a row) on the same route: the app's
// serveFromFeed makes one call and answers its 503, so with the parity switch on there is one call and
// the 503, where without it the call is made a second time first (the hand-back's second call, made
// here: `failed`).
func TestServeInfiniteNodeTimeoutParityNoRetry(t *testing.T) {
	const input = `{"json":{"browsingLevel":1,"sort":"Newest","limit":10}}`
	for _, c := range []struct {
		name       string
		parity     bool
		wantCalls  int
		wantFailed float64
	}{
		{"parity on: one call", true, 1, 0},
		{"parity off: retried once", false, 2, 1},
	} {
		f := newComputeFixture(t)
		reg := prometheus.NewRegistry()
		rf := &retryFeed{fail: 2}
		f.s.Metrics = NewMetrics(reg)
		f.s.Deps.Feed = rf
		f.s.Infinite = &feed.InfiniteDeps{Deps: f.s.Deps}
		f.s.ServeInfinite = true
		f.s.AnswerInfiniteFeedUnavailable = true
		f.s.NodeTimeoutParity = c.parity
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
		if w.Code != http.StatusServiceUnavailable || string(body) != feedUnavailableSuperjson {
			t.Errorf("%s: status %d body %s, want the app's 503", c.name, w.Code, body)
		}
		if rf.calls != c.wantCalls || proxied != 0 {
			t.Errorf("%s: feed calls %d, proxied %d, want %d, 0", c.name, rf.calls, proxied, c.wantCalls)
		}
		if v := feedRetryCount(t, reg, "failed"); v != c.wantFailed {
			t.Errorf("%s: feed_go_feed_retry_total{failed} = %v, want %v", c.name, v, c.wantFailed)
		}
	}
}

// The budget a public computation runs under, on a fake clock: a compute that takes 8 s (past the
// 6 s request budget, well inside the 90 s parity budget) is the `deadline` fallback without the
// switch and served with it, on image.getInfinite and on model.getAll; one that takes 95 s is the
// `deadline` fallback either way. The deadline the compute sees is 6 s away without the switch and
// 90 s away with it, and a request budget above 90 s is kept. The gallery route (as-posts) is not a
// route the switch covers: it stays on the request budget.
func TestNodeTimeoutParityBudget(t *testing.T) {
	type route struct {
		name     string
		endpoint string
		serve    func(s *Server, w http.ResponseWriter)
		set      func(s *Server, fn func(context.Context, *http.Request) (*computed, error))
		payload  string
	}
	routes := []route{
		{"infinite", EndpointInfinite,
			func(s *Server, w http.ResponseWriter) {
				s.ServeInfiniteHTTP(w, infiniteServeRequest("https://site.example"))
			},
			func(s *Server, fn func(context.Context, *http.Request) (*computed, error)) {
				s.ServeInfinite = true
				s.computeInfiniteFn = fn
			}, infiniteServeEnvelope},
		{"model.getAll", EndpointModelGetAll,
			func(s *Server, w http.ResponseWriter) {
				s.ServeModelGetAllHTTP(w, modelsServeRequest("https://site.example"))
			},
			func(s *Server, fn func(context.Context, *http.Request) (*computed, error)) {
				s.ServeModelGetAll = true
				s.computeModelsFn = fn
			}, modelsEnvelope},
		{"as-posts", EndpointAsPosts,
			func(s *Server, w http.ResponseWriter) { s.ServeHTTP(w, publicRequest()) },
			func(s *Server, fn func(context.Context, *http.Request) (*computed, error)) { s.computeFn = fn },
			""},
	}
	for _, rt := range routes {
		for _, c := range []struct {
			name     string
			parity   bool
			budget   time.Duration
			work     time.Duration
			wantLeft time.Duration
			wantCode int // http.StatusOK = served, StatusTeapot = handed back (deadline)
		}{
			{"off, 8s", false, 0, 8 * time.Second, 6 * time.Second, http.StatusTeapot},
			{"off, 5s", false, 0, 5 * time.Second, 6 * time.Second, http.StatusOK},
			{"on, 8s", true, 0, 8 * time.Second, 90 * time.Second, http.StatusOK},
			{"on, 95s", true, 0, 95 * time.Second, 90 * time.Second, http.StatusTeapot},
			{"on, a 120s request budget, 95s", true, 120 * time.Second, 95 * time.Second, 120 * time.Second, http.StatusOK},
		} {
			if rt.endpoint == EndpointAsPosts && c.parity {
				// Not covered: the request budget, as with the switch off.
				c.wantLeft = 6 * time.Second
				if c.budget > 0 {
					c.wantLeft = c.budget
				}
				c.wantCode = http.StatusTeapot
				if c.work < c.wantLeft {
					c.wantCode = http.StatusOK
				}
			}
			t.Run(rt.name+"/"+c.name, func(t *testing.T) {
				synctest.Test(t, func(t *testing.T) {
					reg := prometheus.NewRegistry()
					s, proxied, _ := serveInfiniteServer(reg, false, nil)
					s.NodeTimeoutParity = c.parity
					s.RequestBudget = c.budget
					var left time.Duration
					payload := rt.payload
					if payload == "" {
						payload = modelsEnvelope
					}
					rt.set(s, func(ctx context.Context, _ *http.Request) (*computed, error) {
						dl, ok := ctx.Deadline()
						if !ok {
							t.Error("the compute ran without a deadline")
						}
						left = time.Until(dl)
						select {
						case <-time.After(c.work):
							return &computed{payload: []byte(payload)}, nil
						case <-ctx.Done():
							return nil, ctx.Err()
						}
					})
					w := httptest.NewRecorder()
					rt.serve(s, w)
					if left != c.wantLeft {
						t.Errorf("the compute's deadline was %v away, want %v", left, c.wantLeft)
					}
					if w.Code != c.wantCode {
						t.Errorf("status %d, want %d", w.Code, c.wantCode)
					}
					wantProxied, wantDeadline := 0, 0.0
					if c.wantCode == http.StatusTeapot {
						wantProxied, wantDeadline = 1, 1
					}
					if *proxied != wantProxied {
						t.Errorf("proxied %d, want %d", *proxied, wantProxied)
					}
					v, _ := metricValue(t, reg, "feed_go_fallback_total", map[string]string{"feed_endpoint": rt.endpoint, "mode": "serve", "reason": "deadline"})
					if v != wantDeadline {
						t.Errorf("fallback{%s,deadline} = %v, want %v", rt.endpoint, v, wantDeadline)
					}
				})
			})
		}
	}
}

// The long slots under the parity budget, on a fake clock: with one long slot per pod, two
// model.getAll computes of 8 s started together both reach the 6 s request budget; the first to get
// there takes the slot and is served at 8 s, the other is the `deadline` fallback at 6 s (as without
// the switch) and counted on feed_go_parity_long_refused_total. Once the first is done its slot is
// free again: a third 8 s compute is served. A compute under 6 s never needs a long slot.
func TestNodeTimeoutParityLongSlots(t *testing.T) {
	if DefaultParityLongInFlight != 4 {
		t.Errorf("DefaultParityLongInFlight = %d, want 4", DefaultParityLongInFlight)
	}
	synctest.Test(t, func(t *testing.T) {
		reg := prometheus.NewRegistry()
		s, proxied, _ := serveModelsServer(reg, true, nil)
		s.NodeTimeoutParity = true
		s.ParityLongInFlight = 1
		work := func(d time.Duration) func(context.Context, *http.Request) (*computed, error) {
			return func(ctx context.Context, _ *http.Request) (*computed, error) {
				select {
				case <-time.After(d):
					return &computed{payload: []byte(modelsEnvelope)}, nil
				case <-ctx.Done():
					return nil, ctx.Err()
				}
			}
		}
		s.computeModelsFn = work(8 * time.Second)
		start := time.Now()
		type res struct {
			code    int
			elapsed time.Duration
		}
		out := make(chan res, 2)
		for range 2 {
			go func() {
				w := httptest.NewRecorder()
				s.ServeModelGetAllHTTP(w, modelsServeRequest("https://site.example"))
				out <- res{w.Code, time.Since(start)}
			}()
		}
		got := []res{<-out, <-out}
		if got[0].elapsed > got[1].elapsed {
			got[0], got[1] = got[1], got[0]
		}
		if got[0] != (res{http.StatusTeapot, 6 * time.Second}) || got[1] != (res{http.StatusOK, 8 * time.Second}) {
			t.Errorf("two 8s computes with one long slot: %+v, want the deadline fallback at 6s and a 200 at 8s", got)
		}
		if *proxied != 1 {
			t.Errorf("proxied %d, want 1", *proxied)
		}
		if v, _ := metricValue(t, reg, "feed_go_parity_long_refused_total", map[string]string{"feed_endpoint": EndpointModelGetAll}); v != 1 {
			t.Errorf("feed_go_parity_long_refused_total = %v, want 1", v)
		}
		if v, _ := metricValue(t, reg, "feed_go_fallback_total", map[string]string{"feed_endpoint": EndpointModelGetAll, "mode": "serve", "reason": "deadline"}); v != 1 {
			t.Errorf("fallback{model-getall,deadline} = %v, want 1", v)
		}
		if s.parityLongInFlight.Load() != 0 {
			t.Errorf("long slots held after both ended: %d, want 0", s.parityLongInFlight.Load())
		}
		w := httptest.NewRecorder()
		s.ServeModelGetAllHTTP(w, modelsServeRequest("https://site.example"))
		if w.Code != http.StatusOK {
			t.Errorf("a third 8s compute after the slot was freed: %d, want 200", w.Code)
		}
		s.computeModelsFn = work(5 * time.Second)
		s.ParityLongInFlight = 1
		s.parityLongInFlight.Store(1) // every long slot taken
		w = httptest.NewRecorder()
		s.ServeModelGetAllHTTP(w, modelsServeRequest("https://site.example"))
		if w.Code != http.StatusOK {
			t.Errorf("a 5s compute with no long slot free: %d, want 200 (it never needs one)", w.Code)
		}
		s.parityLongInFlight.Store(0)
		// A compute that panics after taking its long slot gives it back.
		s.computeModelsFn = func(context.Context, *http.Request) (*computed, error) {
			time.Sleep(7 * time.Second)
			panic("boom")
		}
		w = httptest.NewRecorder()
		s.ServeModelGetAllHTTP(w, modelsServeRequest("https://site.example"))
		if s.parityLongInFlight.Load() != 0 {
			t.Errorf("long slots held after a panicking compute: %d, want 0", s.parityLongInFlight.Load())
		}
	})
}
