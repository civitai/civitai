package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// ssrServer is a server whose image.getInfinite compute is fn and whose fallback proxy fails the
// test: the SSR serve endpoint never proxies.
func ssrServer(t *testing.T, reg *prometheus.Registry, on bool, fn func(context.Context, *http.Request) (*computed, error)) *Server {
	t.Helper()
	s := newPhaseServer(reg, 1, nil)
	s.SSRServeInfinite = on
	s.computeInfiniteFn = fn
	s.Fallback = http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		t.Error("the SSR serve endpoint proxied a request to the fallback")
		w.WriteHeader(http.StatusTeapot)
	})
	return s
}

const ssrInput = `{"json":{"modelVersionId":7,"limit":20}}`

func postSSR(t *testing.T, h http.Handler, ctx context.Context, body string) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequestWithContext(ctx, http.MethodPost, SSRServePathPrefix+ProcedureInfinite, strings.NewReader(body)))
	return w
}

func ssrBody(t *testing.T, headers map[string]string) string {
	t.Helper()
	b, err := json.Marshal(SSRServeRequest{Input: ssrInput, Headers: headers})
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func ssrCount(t *testing.T, reg *prometheus.Registry, name string, labels map[string]string) float64 {
	t.Helper()
	v, _ := metricValue(t, reg, name, labels)
	return v
}

// Off (the default), every request is the `ssr-serve-off` hand-back: a 204 naming the Node app and
// the reason, nothing computed, nothing proxied.
func TestSSRServeOffHandsBack(t *testing.T) {
	reg := prometheus.NewRegistry()
	s := ssrServer(t, reg, false, func(context.Context, *http.Request) (*computed, error) {
		t.Error("computed with FEED_GO_SSR_SERVE_INFINITE off")
		return nil, nil
	})
	w := postSSR(t, http.HandlerFunc(s.SSRServeInfiniteHandler), context.Background(), ssrBody(t, nil))
	if w.Code != http.StatusNoContent || w.Header().Get(ServedByHeader) != ServedByNode || w.Header().Get(HandbackReasonHeader) != "ssr-serve-off" {
		t.Fatalf("off: %d served=%q reason=%q, want 204 node ssr-serve-off", w.Code, w.Header().Get(ServedByHeader), w.Header().Get(HandbackReasonHeader))
	}
	if w.Body.Len() != 0 {
		t.Fatalf("off: body %q, want none", w.Body.String())
	}
	if n := ssrCount(t, reg, "feed_go_fallback_total", map[string]string{"feed_endpoint": EndpointInfinite, "mode": ModeSSR, "reason": "ssr-serve-off"}); n != 1 {
		t.Fatalf("fallback{ssr, ssr-serve-off} = %v, want 1", n)
	}
	if n := ssrCount(t, reg, "feed_go_requests_total", map[string]string{"feed_endpoint": EndpointInfinite, "mode": ModeSSR, "outcome": "fallback"}); n != 1 {
		t.Fatalf("requests{ssr, fallback} = %v, want 1", n)
	}
}

// On, a computed answer is a 200 carrying ServedByGo and exactly the compute's superjson envelope;
// the compute sees the shadow sample's synthetic request: the procedure's path, the raw input, the
// forwarded host and cookie, and the verified-crawler header read as the app's decision.
func TestSSRServeAnswersWithTheComputedEnvelope(t *testing.T) {
	reg := prometheus.NewRegistry()
	const envelope = `{"json":{"items":[{"id":4},{"id":9}],"nextCursor":"9|1"},"meta":{"values":{"items.0.createdAt":["Date"]}}}`
	var seen *http.Request
	crawler := false
	s := ssrServer(t, reg, true, func(_ context.Context, r *http.Request) (*computed, error) {
		seen = r
		crawler = verifiedCrawler(r)
		return &computed{payload: []byte(envelope)}, nil
	})
	headers := map[string]string{"host": "civitai.example", "cookie": "__Secure-civitai-token=abc", "x-civitai-verified-bot": "googlebot"}
	w := postSSR(t, http.HandlerFunc(s.SSRServeInfiniteHandler), context.Background(), ssrBody(t, headers))
	if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo || w.Header().Get("Content-Type") != "application/json" {
		t.Fatalf("served: %d served=%q type=%q, want 200 go application/json", w.Code, w.Header().Get(ServedByHeader), w.Header().Get("Content-Type"))
	}
	if got := w.Body.String(); got != envelope {
		t.Fatalf("body = %s, want the compute's envelope %s", got, envelope)
	}
	if w.Header().Get(HandbackReasonHeader) != "" {
		t.Fatalf("a served answer carries a hand-back reason %q", w.Header().Get(HandbackReasonHeader))
	}
	if seen == nil || seen.URL.Path != "/api/trpc/"+ProcedureInfinite || seen.URL.Query().Get("input") != ssrInput ||
		seen.Host != "civitai.example" || seen.Header.Get("Cookie") != "__Secure-civitai-token=abc" || seen.Method != http.MethodGet {
		t.Fatalf("synthetic request = %+v", seen)
	}
	if !crawler {
		t.Fatal("the forwarded verified-crawler header was not read as the app's decision")
	}
	if n := ssrCount(t, reg, "feed_go_requests_total", map[string]string{"feed_endpoint": EndpointInfinite, "mode": ModeSSR, "outcome": "served"}); n != 1 {
		t.Fatalf("requests{ssr, served} = %v, want 1", n)
	}
	if n := ssrCount(t, reg, "feed_go_requests_total", map[string]string{"feed_endpoint": EndpointInfinite, "mode": "serve", "outcome": "served"}); n != 0 {
		t.Fatalf("an SSR answer was counted as a public serve (%v)", n)
	}
	if s.InFlight() != 0 {
		t.Fatalf("serve slots held after the answer: %d", s.InFlight())
	}
}

// An answer that loaded nothing is served_empty, as on the public route.
func TestSSRServeTrivialIsServedEmpty(t *testing.T) {
	reg := prometheus.NewRegistry()
	s := ssrServer(t, reg, true, func(context.Context, *http.Request) (*computed, error) {
		return &computed{payload: []byte(`{"json":{"items":[]}}`), trivial: true}, nil
	})
	if w := postSSR(t, http.HandlerFunc(s.SSRServeInfiniteHandler), context.Background(), ssrBody(t, nil)); w.Code != http.StatusOK {
		t.Fatalf("code %d, want 200", w.Code)
	}
	if n := ssrCount(t, reg, "feed_go_requests_total", map[string]string{"feed_endpoint": EndpointInfinite, "mode": ModeSSR, "outcome": "served_empty"}); n != 1 {
		t.Fatalf("requests{ssr, served_empty} = %v, want 1", n)
	}
}

// A fallback is handed back with its own reason; a compute error with HandbackReasonError. Neither is
// proxied, and each is counted under mode ssr.
func TestSSRServeHandsBackFallbacksAndErrors(t *testing.T) {
	cases := []struct {
		err             error
		reason, outcome string
	}{
		{fallback.New("input-hubId"), "input-hubId", "fallback"},
		{errors.New("replica down"), HandbackReasonError, "error"},
	}
	for _, c := range cases {
		reg := prometheus.NewRegistry()
		s := ssrServer(t, reg, true, func(context.Context, *http.Request) (*computed, error) { return nil, c.err })
		w := postSSR(t, http.HandlerFunc(s.SSRServeInfiniteHandler), context.Background(), ssrBody(t, nil))
		if w.Code != http.StatusNoContent || w.Header().Get(ServedByHeader) != ServedByNode || w.Header().Get(HandbackReasonHeader) != c.reason {
			t.Fatalf("%v: %d served=%q reason=%q, want 204 node %s", c.err, w.Code, w.Header().Get(ServedByHeader), w.Header().Get(HandbackReasonHeader), c.reason)
		}
		if n := ssrCount(t, reg, "feed_go_fallback_total", map[string]string{"feed_endpoint": EndpointInfinite, "mode": ModeSSR, "reason": c.reason}); n != 1 {
			t.Fatalf("%v: fallback{ssr, %s} = %v, want 1", c.err, c.reason, n)
		}
		if n := ssrCount(t, reg, "feed_go_requests_total", map[string]string{"feed_endpoint": EndpointInfinite, "mode": ModeSSR, "outcome": c.outcome}); n != 1 {
			t.Fatalf("%v: requests{ssr, %s} = %v, want 1", c.err, c.outcome, n)
		}
	}
}

// The SSR serve shares the public routes' serve slots: a full pod is the `bulkhead` hand-back, and
// nothing is computed.
func TestSSRServeSharesTheServeSlots(t *testing.T) {
	reg := prometheus.NewRegistry()
	s := ssrServer(t, reg, true, func(context.Context, *http.Request) (*computed, error) {
		t.Error("computed past a full bulkhead")
		return nil, nil
	})
	s.MaxInFlight = 1
	if !s.acquireServe() {
		t.Fatal("could not take the only slot")
	}
	w := postSSR(t, http.HandlerFunc(s.SSRServeInfiniteHandler), context.Background(), ssrBody(t, nil))
	s.releaseServe()
	if w.Code != http.StatusNoContent || w.Header().Get(HandbackReasonHeader) != "bulkhead" {
		t.Fatalf("full pod: %d reason=%q, want 204 bulkhead", w.Code, w.Header().Get(HandbackReasonHeader))
	}
}

// The SSR serve runs under the request budget even with FEED_GO_NODE_TIMEOUT_PARITY on, which gives the
// public image.getInfinite route NodeParityBudget (90 s): a compute past the budget is the `deadline`
// hand-back at the budget.
func TestSSRServeRunsUnderTheRequestBudget(t *testing.T) {
	reg := prometheus.NewRegistry()
	s := ssrServer(t, reg, true, func(ctx context.Context, _ *http.Request) (*computed, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	})
	s.RequestBudget = 30 * time.Millisecond
	s.NodeTimeoutParity = true
	if s.serveBudget(EndpointInfinite) <= time.Second {
		t.Fatalf("control: the public route's budget is %v, want NodeParityBudget", s.serveBudget(EndpointInfinite))
	}
	done := make(chan *httptest.ResponseRecorder, 1)
	go func() {
		done <- postSSR(t, http.HandlerFunc(s.SSRServeInfiniteHandler), context.Background(), ssrBody(t, nil))
	}()
	select {
	case w := <-done:
		if w.Code != http.StatusNoContent || w.Header().Get(HandbackReasonHeader) != "deadline" {
			t.Fatalf("past the budget: %d reason=%q, want 204 deadline", w.Code, w.Header().Get(HandbackReasonHeader))
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the SSR serve outlived the request budget by seconds: it ran under NodeParityBudget")
	}
}

// A caller that gave up (its request context cancelled) cancels the compute: the `canceled` hand-back.
func TestSSRServeCallerGoneIsCanceled(t *testing.T) {
	reg := prometheus.NewRegistry()
	ctx, cancel := context.WithCancel(context.Background())
	s := ssrServer(t, reg, true, func(c context.Context, _ *http.Request) (*computed, error) {
		cancel()
		<-c.Done()
		return nil, c.Err()
	})
	w := postSSR(t, http.HandlerFunc(s.SSRServeInfiniteHandler), ctx, ssrBody(t, nil))
	if got := w.Header().Get(HandbackReasonHeader); got != "canceled" {
		t.Fatalf("caller gone: reason %q, want canceled", got)
	}
}

// A body that is not an SSRServeRequest, or past maxSSRServeBody, is a 400; any method but POST a 405.
func TestSSRServeRefusesMalformedRequests(t *testing.T) {
	reg := prometheus.NewRegistry()
	s := ssrServer(t, reg, true, func(context.Context, *http.Request) (*computed, error) {
		t.Error("computed a malformed request")
		return nil, nil
	})
	h := http.HandlerFunc(s.SSRServeInfiniteHandler)
	for _, body := range []string{"not json", `{"input":7}`, `{"input":"` + strings.Repeat("a", maxSSRServeBody) + `"}`} {
		if w := postSSR(t, h, context.Background(), body); w.Code != http.StatusBadRequest {
			t.Errorf("body of %d bytes: %d, want 400", len(body), w.Code)
		}
	}
	if n := ssrCount(t, reg, "feed_go_requests_total", map[string]string{"feed_endpoint": EndpointInfinite, "mode": ModeSSR, "outcome": "bad_request"}); n != 3 {
		t.Fatalf("requests{ssr, bad_request} = %v, want 3", n)
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequestWithContext(context.Background(), http.MethodGet, SSRServePathPrefix+ProcedureInfinite, nil))
	if w.Code != http.StatusMethodNotAllowed {
		t.Fatalf("GET: %d, want 405", w.Code)
	}
}

// The endpoint is on the internal listener only, mounted with the switch off too (its hand-back says
// so), and not on an eval pod.
func TestSSRServeRouteOnInternalMuxOnly(t *testing.T) {
	path := SSRServePathPrefix + ProcedureInfinite
	s := muxServer()
	if code := statusOf(InternalMux(s, okHandler(), false), path); code != http.StatusMethodNotAllowed {
		t.Fatalf("internal %s (switch off): %d, want 405 (mounted)", path, code)
	}
	w := postSSR(t, InternalMux(s, okHandler(), false), context.Background(), ssrBody(t, nil))
	if w.Code != http.StatusNoContent || w.Header().Get(HandbackReasonHeader) != "ssr-serve-off" {
		t.Fatalf("internal POST (switch off): %d reason=%q, want 204 ssr-serve-off", w.Code, w.Header().Get(HandbackReasonHeader))
	}
	if code := statusOf(PublicMux(s), path); code != http.StatusNotFound {
		t.Fatalf("public %s: %d, want 404", path, code)
	}
	s.EvalMode = true
	if code := statusOf(InternalMux(s, okHandler(), false), path); code != http.StatusNotFound {
		t.Fatalf("eval mode: internal %s = %d, want 404", path, code)
	}
}
