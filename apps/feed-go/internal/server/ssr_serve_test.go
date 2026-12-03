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
func ssrServer(t *testing.T, reg *prometheus.Registry, fn func(context.Context, *http.Request) (*computed, error)) *Server {
	t.Helper()
	s := newPhaseServer(reg, 1, nil)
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
	b, err := json.Marshal(ShadowRequest{Input: ssrInput, Headers: headers})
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

// A computed answer is a 200 carrying ServedByGo and exactly the compute's superjson envelope;
// the compute sees the shadow sample's synthetic request: the procedure's path, the raw input, the
// forwarded host and cookie, and the verified-crawler header read as the app's decision.
func TestSSRServeAnswersWithTheComputedEnvelope(t *testing.T) {
	reg := prometheus.NewRegistry()
	const envelope = `{"json":{"items":[{"id":4},{"id":9}],"nextCursor":"9|1"},"meta":{"values":{"items.0.createdAt":["Date"]}}}`
	var seen *http.Request
	crawler := false
	s := ssrServer(t, reg, func(_ context.Context, r *http.Request) (*computed, error) {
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
	s := ssrServer(t, reg, func(context.Context, *http.Request) (*computed, error) {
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
		s := ssrServer(t, reg, func(context.Context, *http.Request) (*computed, error) { return nil, c.err })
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
	s := ssrServer(t, reg, func(context.Context, *http.Request) (*computed, error) {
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
	s := ssrServer(t, reg, func(ctx context.Context, _ *http.Request) (*computed, error) {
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
	s := ssrServer(t, reg, func(c context.Context, _ *http.Request) (*computed, error) {
		cancel()
		<-c.Done()
		return nil, c.Err()
	})
	w := postSSR(t, http.HandlerFunc(s.SSRServeInfiniteHandler), ctx, ssrBody(t, nil))
	if got := w.Header().Get(HandbackReasonHeader); got != "canceled" {
		t.Fatalf("caller gone: reason %q, want canceled", got)
	}
}

// A body that is not a ShadowRequest, or past maxSSRServeBody, is a 400; any method but POST a 405.
func TestSSRServeRefusesMalformedRequests(t *testing.T) {
	reg := prometheus.NewRegistry()
	s := ssrServer(t, reg, func(context.Context, *http.Request) (*computed, error) {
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

// The endpoint is mounted on neither listener: the Node app's image.getInfinite procedure forwards to
// the public route, which answers a page's in-process prefetch too, so the app no longer calls it. The
// handler stays: driven directly, a server without image.getInfinite deps still hands back the real
// compute's `infinite-unconfigured` (the control: the 404s below are the mux's).
func TestSSRServeRouteNotMounted(t *testing.T) {
	path := SSRServePathPrefix + ProcedureInfinite
	s := muxServer()
	if code := statusOf(InternalMux(s, okHandler(), false), path); code != http.StatusNotFound {
		t.Fatalf("internal %s: %d, want 404 (not mounted)", path, code)
	}
	if w := postSSR(t, InternalMux(s, okHandler(), false), context.Background(), ssrBody(t, nil)); w.Code != http.StatusNotFound {
		t.Fatalf("internal POST: %d, want 404 (not mounted)", w.Code)
	}
	w := postSSR(t, http.HandlerFunc(s.SSRServeInfiniteHandler), context.Background(), ssrBody(t, nil))
	if w.Code != http.StatusNoContent || w.Header().Get(HandbackReasonHeader) != "infinite-unconfigured" {
		t.Fatalf("the handler, driven directly, without deps: %d reason=%q, want 204 infinite-unconfigured", w.Code, w.Header().Get(HandbackReasonHeader))
	}
	if code := statusOf(PublicMux(s), path); code != http.StatusNotFound {
		t.Fatalf("public %s: %d, want 404", path, code)
	}
	s.EvalMode = true
	if code := statusOf(InternalMux(s, okHandler(), false), path); code != http.StatusNotFound {
		t.Fatalf("eval mode: internal %s = %d, want 404", path, code)
	}
}

// The body is the shadow sample's (ShadowRequest): a full sample, Node's answer and response headers
// included, is read for its input and headers alone and answered, never compared.
func TestSSRServeReadsAShadowSampleBody(t *testing.T) {
	reg := prometheus.NewRegistry()
	var input string
	s := ssrServer(t, reg, func(_ context.Context, r *http.Request) (*computed, error) {
		input = r.URL.Query().Get("input")
		return &computed{payload: []byte(`{"json":{"items":[]}}`)}, nil
	})
	b, err := json.Marshal(ShadowRequest{Input: ssrInput, Headers: map[string]string{"host": "h"}, Node: json.RawMessage(`{"json":{"items":[{"id":1}]}}`), SampleRate: 0.5})
	if err != nil {
		t.Fatal(err)
	}
	w := postSSR(t, http.HandlerFunc(s.SSRServeInfiniteHandler), context.Background(), string(b))
	if w.Code != http.StatusOK || w.Body.String() != `{"json":{"items":[]}}` || input != ssrInput {
		t.Fatalf("full sample body: %d %q input=%q, want 200, the computed answer, the sample's input", w.Code, w.Body.String(), input)
	}
	if n := ssrCount(t, reg, "feed_go_shadow_compare_total", map[string]string{"feed_endpoint": EndpointInfinite, "result": "match"}); n != 0 {
		t.Fatalf("the SSR serve compared a sample (%v)", n)
	}
}

// A panic in the SSR compute is the `panic` hand-back, counted under where="ssr", never "serve".
func TestSSRServePanicIsLabelledSSR(t *testing.T) {
	reg := prometheus.NewRegistry()
	s := ssrServer(t, reg, func(context.Context, *http.Request) (*computed, error) { panic("boom") })
	w := postSSR(t, http.HandlerFunc(s.SSRServeInfiniteHandler), context.Background(), ssrBody(t, nil))
	if w.Code != http.StatusNoContent || w.Header().Get(HandbackReasonHeader) != "panic" {
		t.Fatalf("panic: %d reason=%q, want 204 panic", w.Code, w.Header().Get(HandbackReasonHeader))
	}
	if n := ssrCount(t, reg, "feed_go_panics_total", map[string]string{"where": ModeSSR}); n != 1 {
		t.Fatalf("panics{ssr} = %v, want 1", n)
	}
	if n := ssrCount(t, reg, "feed_go_panics_total", map[string]string{"where": "serve"}); n != 0 {
		t.Fatalf("panics{serve} = %v, want 0: an SSR panic was counted as a public serve's", n)
	}
}

// A shadow sample marked source "ssr" (a page prefetch) is counted in the feed_go_ssr_shadow_*
// families, per viewer class too, and never in feed_go_shadow_compare_total; any other source,
// absent included, is the /api/trpc sampler's and counted where it always was.
func TestShadowSampleSourceSplitsTheFamilies(t *testing.T) {
	reg := prometheus.NewRegistry()
	s := newPhaseServer(reg, 2, nil)
	s.computeInfiniteFn = func(context.Context, *http.Request) (*computed, error) {
		return &computed{payload: []byte(`{"json":{"items":[{"id":1},{"id":2}]}}`), viewerClass: "crawler"}, nil
	}
	h := http.HandlerFunc(s.ShadowInfiniteHandler)
	post := func(source string) {
		b, err := json.Marshal(ShadowRequest{Input: ssrInput, Headers: map[string]string{"host": "h"},
			Node: json.RawMessage(`{"json":{"items":[{"id":2},{"id":1}]}}`), Source: source})
		if err != nil {
			t.Fatal(err)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/internal/shadow/"+ProcedureInfinite, strings.NewReader(string(b))))
		if w.Code != http.StatusAccepted {
			t.Fatalf("source %q: %d, want 202", source, w.Code)
		}
	}
	count := func(name string, labels map[string]string) func() float64 {
		return func() float64 { return ssrCount(t, reg, name, labels) }
	}
	ssrOrder := count("feed_go_ssr_shadow_compare_total", map[string]string{"feed_endpoint": EndpointInfinite, "result": "order"})
	ssrViewer := count("feed_go_ssr_shadow_compare_viewer_total", map[string]string{"feed_endpoint": EndpointInfinite, "viewer": "crawler", "result": "order"})
	trpcOrder := count("feed_go_shadow_compare_total", map[string]string{"feed_endpoint": EndpointInfinite, "result": "order", SourceLabel: SourceShadow})
	trpcViewer := count("feed_go_shadow_compare_viewer_total", map[string]string{"feed_endpoint": EndpointInfinite, "viewer": "crawler", "result": "order"})

	post(ShadowSourceSSR)
	waitFor(t, "the ssr sample's result", func() bool { return ssrOrder() == 1 && len(s.ShadowQueue) == 0 })
	if ssrViewer() != 1 || trpcOrder() != 0 || trpcViewer() != 0 {
		t.Fatalf("ssr sample: ssr viewer %v, shadow %v, shadow viewer %v; want 1, 0, 0", ssrViewer(), trpcOrder(), trpcViewer())
	}
	for i, src := range []string{"", "SSR", "serve-parity"} {
		post(src) // one at a time: the queue holds two
		waitFor(t, "the sample's result", func() bool { return trpcOrder() == float64(i+1) && len(s.ShadowQueue) == 0 })
	}
	if ssrOrder() != 1 || trpcViewer() != 3 {
		t.Fatalf("other sources: ssr %v, shadow viewer %v; want 1, 3", ssrOrder(), trpcViewer())
	}
}
