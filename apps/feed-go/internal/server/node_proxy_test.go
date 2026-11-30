package server

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"reflect"
	"sort"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
)

// The node-proxy endpoints (node_proxy.go): one internal twin of every public route, which answers a
// request or hands it back with its reason, and never proxies it anywhere.

// countingUpstream is a fallback upstream that counts every request it is handed: a node-proxy
// endpoint must never reach one.
type countingUpstream struct{ n atomic.Int64 }

func (u *countingUpstream) ServeHTTP(w http.ResponseWriter, _ *http.Request) {
	u.n.Add(1)
	w.WriteHeader(http.StatusTeapot)
}

// nodeProxyServer is a server with every public route's upstream set to one counting upstream, every
// serve switch OFF (a node-proxy endpoint does not read them), and the compute hooks unset.
func nodeProxyServer(reg *prometheus.Registry) (*Server, *countingUpstream) {
	up := &countingUpstream{}
	s := newPhaseServer(reg, 1, nil)
	s.Fallback, s.V1Fallback, s.V1ImagesFallback, s.SearchFallback = up, up, up, up
	return s, up
}

func nodeProxyBody(t *testing.T, input, path string, headers map[string]string) string {
	t.Helper()
	b, err := json.Marshal(ShadowRequest{Input: input, Path: path, Headers: headers})
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

// postNodeProxy posts body to path on the internal mux (the endpoint as mounted).
func postNodeProxy(t *testing.T, s *Server, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	w := httptest.NewRecorder()
	InternalMux(s, okHandler(), false).ServeHTTP(w, httptest.NewRequestWithContext(context.Background(), http.MethodPost, path, strings.NewReader(body)))
	return w
}

func nodeProxyCount(t *testing.T, reg *prometheus.Registry, name string, labels map[string]string) float64 {
	t.Helper()
	v, _ := metricValue(t, reg, name, labels)
	return v
}

// The ledger: every public route has exactly one node-proxy twin and every twin names a public route,
// pinned to the literal list of seven so that a public route added without a twin, or a twin removed,
// fails here (both sets are compared to it, and to each other).
func TestNodeProxyTwinsEveryPublicRoute(t *testing.T) {
	want := []string{
		"/api/search/",
		"/api/trpc/image.getImagesAsPostsInfinite",
		"/api/trpc/image.getInfinite",
		"/api/trpc/model.getAll",
		"/api/v1/images",
		"/api/v1/models",
		"/api/v1/models/",
	}
	s := muxServer()
	s.EvalMode = true // mounts every public route, whatever upstream is set
	routes := publicRoutes(s)
	public := make([]string, 0, len(routes))
	for _, rt := range routes {
		public = append(public, rt.pattern)
	}
	sort.Strings(public)
	if !reflect.DeepEqual(public, want) {
		t.Fatalf("public routes changed:\n got  %q\n want %q\n(a public route needs a node-proxy twin in nodeProxyRoutes)", public, want)
	}
	twins := map[string]int{}
	paths := map[string]bool{}
	proxies := nodeProxyRoutes()
	twinned := make([]string, 0, len(proxies))
	for _, rt := range proxies {
		twins[rt.publicPattern]++
		if paths[rt.path] {
			t.Errorf("node-proxy path %s mounted twice", rt.path)
		}
		paths[rt.path] = true
		if !strings.HasPrefix(rt.path, NodeProxyPathPrefix+"/") {
			t.Errorf("node-proxy path %s is outside %s", rt.path, NodeProxyPathPrefix)
		}
		twinned = append(twinned, rt.publicPattern)
	}
	sort.Strings(twinned)
	if !reflect.DeepEqual(twinned, want) {
		t.Fatalf("node-proxy twins:\n got  %q\n want %q", twinned, want)
	}
	for p, n := range twins {
		if n != 1 {
			t.Errorf("%s has %d node-proxy twins, want 1", p, n)
		}
	}
}

// Each endpoint is on the internal listener only (a GET is its 405: mounted), never on the public
// one, and not on an eval pod.
func TestNodeProxyRoutesOnInternalMuxOnly(t *testing.T) {
	paths := []string{
		"/internal/node-proxy/image.getImagesAsPostsInfinite",
		"/internal/node-proxy/model.getAll",
		"/internal/node-proxy/image.getInfinite",
		"/internal/node-proxy/api/v1/models",
		"/internal/node-proxy/api/v1/models/id",
		"/internal/node-proxy/api/v1/images",
		"/internal/node-proxy/api/search",
	}
	if n := len(nodeProxyRoutes()); n != len(paths) {
		t.Fatalf("%d node-proxy routes, want %d", n, len(paths))
	}
	s := muxServer()
	for _, p := range paths {
		if code := statusOf(InternalMux(s, okHandler(), false), p); code != http.StatusMethodNotAllowed {
			t.Errorf("internal GET %s: %d, want 405 (mounted, POST only)", p, code)
		}
		if code := statusOf(PublicMux(s), p); code != http.StatusNotFound {
			t.Errorf("public %s: %d, want 404", p, code)
		}
	}
	s.EvalMode = true
	for _, p := range paths {
		if code := statusOf(InternalMux(s, okHandler(), false), p); code != http.StatusNotFound {
			t.Errorf("eval mode: internal %s = %d, want 404", p, code)
		}
	}
}

// A tRPC endpoint answers with the compute's superjson envelope (a 200, X-Feed-Go-Served: go), the
// compute seeing the route's synthetic request: the procedure's path, the raw input, the forwarded
// headers. The route's serve switch is off and does not matter; nothing is proxied; the answer is
// counted under mode node-proxy and never under serve.
func TestNodeProxyServesTheTRPCRoutes(t *testing.T) {
	const input = `{"json":{"limit":20}}`
	cases := []struct {
		path, procedure, endpoint string
		hook                      func(*Server, func(context.Context, *http.Request) (*computed, error))
	}{
		{"/internal/node-proxy/image.getImagesAsPostsInfinite", Procedure, EndpointAsPosts,
			func(s *Server, fn func(context.Context, *http.Request) (*computed, error)) { s.computeFn = fn }},
		{"/internal/node-proxy/model.getAll", ProcedureModelGetAll, EndpointModelGetAll,
			func(s *Server, fn func(context.Context, *http.Request) (*computed, error)) { s.computeModelsFn = fn }},
		{"/internal/node-proxy/image.getInfinite", ProcedureInfinite, EndpointInfinite,
			func(s *Server, fn func(context.Context, *http.Request) (*computed, error)) { s.computeInfiniteFn = fn }},
	}
	for _, c := range cases {
		reg := prometheus.NewRegistry()
		s, up := nodeProxyServer(reg)
		envelope := `{"json":{"items":[{"id":4}],"route":"` + c.endpoint + `"},"meta":{}}`
		var seen *http.Request
		c.hook(s, func(_ context.Context, r *http.Request) (*computed, error) {
			seen = r
			return &computed{payload: []byte(envelope)}, nil
		})
		w := postNodeProxy(t, s, c.path, nodeProxyBody(t, input, "", map[string]string{"host": "site.example.test", "cookie": "__Secure-civ-token=abc"}))
		if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo || w.Header().Get("Content-Type") != "application/json" {
			t.Fatalf("%s: %d served=%q type=%q, want 200 go application/json", c.path, w.Code, w.Header().Get(ServedByHeader), w.Header().Get("Content-Type"))
		}
		if got := w.Body.String(); got != envelope {
			t.Fatalf("%s: body %s, want %s", c.path, got, envelope)
		}
		if seen == nil || seen.Method != http.MethodGet || seen.URL.Path != "/api/trpc/"+c.procedure ||
			seen.URL.Query().Get("input") != input || seen.Host != "site.example.test" || seen.Header.Get("Cookie") != "__Secure-civ-token=abc" {
			t.Fatalf("%s: synthetic request %+v", c.path, seen)
		}
		if up.n.Load() != 0 {
			t.Fatalf("%s: proxied %d requests", c.path, up.n.Load())
		}
		if n := nodeProxyCount(t, reg, "feed_go_requests_total", map[string]string{"feed_endpoint": c.endpoint, "mode": ModeNodeProxy, "outcome": "served"}); n != 1 {
			t.Fatalf("%s: requests{node-proxy, served} = %v, want 1", c.path, n)
		}
		for _, mode := range []string{"serve", ModeSSR} {
			if n := nodeProxyCount(t, reg, "feed_go_requests_total", map[string]string{"feed_endpoint": c.endpoint, "mode": mode, "outcome": "served"}); n != 0 {
				t.Fatalf("%s: counted under mode %s (%v)", c.path, mode, n)
			}
		}
		if s.InFlight() != 0 {
			t.Fatalf("%s: serve slots held after the answer: %d", c.path, s.InFlight())
		}
	}
}

// A node-proxy request is computed as an answered request, not a compared one: sampledRequest is
// false (so `[id]`'s origin cache, the list's ports and model.getAll's personal lead are read as the
// public route reads them), while its verified-crawler header is still read as the app's decision.
// Control: the shadow's synthetic request of the same sample is a sample.
func TestNodeProxyComputesAsThePublicRoute(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, _ := nodeProxyServer(reg)
	var sampled, crawler, marked bool
	s.computeModelsFn = func(ctx context.Context, r *http.Request) (*computed, error) {
		sampled, crawler, marked = sampledRequest(r), verifiedCrawler(r), isNodeProxied(ctx)
		return &computed{payload: []byte(`{"json":{"items":[]}}`)}, nil
	}
	w := postNodeProxy(t, s, "/internal/node-proxy/model.getAll", nodeProxyBody(t, `{"json":{}}`, "", map[string]string{"x-civitai-verified-bot": "googlebot"}))
	if w.Code != http.StatusOK {
		t.Fatalf("code %d, want 200", w.Code)
	}
	if sampled || !crawler || !marked {
		t.Fatalf("node-proxy request: sampled=%v crawler=%v marked=%v, want false, true, true", sampled, crawler, marked)
	}
	shadow, err := SyntheticModelGetAllRequest(context.Background(), ShadowRequest{Input: `{"json":{}}`})
	if err != nil {
		t.Fatal(err)
	}
	if !sampledRequest(shadow) {
		t.Fatal("control: the shadow's synthetic request is not a sample")
	}
}

// v1RESTHeaders is the answer-header list every REST model and images answer carries (sorted,
// canonical): PublicEndpoint's CORS and Vary, the handler's Cache-Control, Next's ETag, res.json's
// Content-Type and the config's X-Frame-Options.
const v1RESTHeaders = "Access-Control-Allow-Headers, Access-Control-Allow-Methods, Access-Control-Allow-Origin, Cache-Control, Content-Type, Etag, Vary, X-Frame-Options"

// A REST endpoint carries the public route's answer on a 200: its status and the names of its own
// headers in their headers, each of those headers as the public route writes it, and its body.
func TestNodeProxyServesTheRESTRoutes(t *testing.T) {
	cases := []struct {
		name, path, input, reqPath, endpoint string
		body, etag, cc, methods              string
	}{
		{"images", "/internal/node-proxy/api/v1/images", "limit=2", "/api/v1/images", EndpointV1Images, v1ListBody, v1ListETag, publicCC, "GET"},
		{"model list", "/internal/node-proxy/api/v1/models", "limit=2", "/api/v1/models", EndpointV1Models, v1ListBody, v1ListETag, publicCC, "GET"},
		{"model [id]", "/internal/node-proxy/api/v1/models/id", "", "/api/v1/models/42", EndpointV1ModelsID, v1DetailBody, v1DetailETag, noStoreCC, "GET"},
	}
	for _, c := range cases {
		reg := prometheus.NewRegistry()
		s, up := nodeProxyServer(reg)
		var seen *http.Request
		hook := func(_ context.Context, r *http.Request) (*computed, error) {
			seen = r
			return &computed{payload: []byte(c.body)}, nil
		}
		s.computeV1Fn, s.computeV1ModelsFn = hook, hook
		w := postNodeProxy(t, s, c.path, nodeProxyBody(t, c.input, c.reqPath, map[string]string{"host": "site.example.test"}))
		if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo {
			t.Fatalf("%s: %d served=%q, want 200 go", c.name, w.Code, w.Header().Get(ServedByHeader))
		}
		if got := w.Header().Get(NodeProxyAnswerStatusHeader); got != "200" {
			t.Fatalf("%s: answer status %q, want 200", c.name, got)
		}
		if got := w.Header().Get(NodeProxyAnswerHeadersHeader); got != v1RESTHeaders {
			t.Fatalf("%s: answer headers %q, want %q", c.name, got, v1RESTHeaders)
		}
		want := map[string]string{
			"X-Frame-Options":              "DENY",
			"Vary":                         "Authorization",
			"Access-Control-Allow-Origin":  "*",
			"Access-Control-Allow-Headers": "Authorization, Content-Type, *",
			"Access-Control-Allow-Methods": c.methods,
			"Cache-Control":                c.cc,
			"Etag":                         c.etag,
			"Content-Type":                 "application/json; charset=utf-8",
		}
		for k, v := range want {
			if got := w.Header().Get(k); got != v {
				t.Errorf("%s: %s = %q, want %q", c.name, k, got, v)
			}
		}
		if got := w.Body.String(); got != c.body {
			t.Fatalf("%s: body %s, want %s", c.name, got, c.body)
		}
		if seen == nil || seen.URL.Path != c.reqPath || seen.URL.RawQuery != c.input || seen.Host != "site.example.test" {
			t.Fatalf("%s: synthetic request %+v", c.name, seen)
		}
		if up.n.Load() != 0 {
			t.Fatalf("%s: proxied %d requests", c.name, up.n.Load())
		}
		if n := nodeProxyCount(t, reg, "feed_go_requests_total", map[string]string{"feed_endpoint": c.endpoint, "mode": ModeNodeProxy, "outcome": "served"}); n != 1 {
			t.Fatalf("%s: requests{node-proxy, served} = %v, want 1", c.name, n)
		}
	}
}

// Site search through its real compute: the backend's answer with the route's headers. The request
// carries no `cf-connecting-ip` (the Node app does not forward it), which on the public route is the
// `search-rate-limit-ip` hand-back; here the rate limit is the Node app's and is not counted at all.
func TestNodeProxyServesSiteSearchWithoutTheRateLimit(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, up, rate, node := searchServer(t, reg, false)
	counting := &countingUpstream{}
	s.Fallback = counting // the search route's own upstream is node, which records
	w := postNodeProxy(t, s, "/internal/node-proxy/api/search", nodeProxyBody(t, searchToolsBody, searchToolsPath, map[string]string{"host": "red.example.test"}))
	if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo || w.Header().Get(NodeProxyAnswerStatusHeader) != "200" {
		t.Fatalf("code %d served=%q status=%q reason=%q, want 200 go 200", w.Code, w.Header().Get(ServedByHeader), w.Header().Get(NodeProxyAnswerStatusHeader), w.Header().Get(HandbackReasonHeader))
	}
	if got := w.Body.String(); got != searchToolsHits {
		t.Fatalf("body %s, want the backend's", got)
	}
	const wantHeaders = "Access-Control-Allow-Headers, Access-Control-Allow-Methods, Access-Control-Allow-Origin, Cache-Control, Content-Type, Vary, X-Frame-Options"
	if got := w.Header().Get(NodeProxyAnswerHeadersHeader); got != wantHeaders {
		t.Fatalf("answer headers %q, want %q", got, wantHeaders)
	}
	if got := w.Header().Get("Access-Control-Allow-Methods"); got != "POST" {
		t.Fatalf("Access-Control-Allow-Methods %q, want POST", got)
	}
	if len(up.calls) != 1 || up.calls[0].Path != "/indexes/tools_v2/search" {
		t.Fatalf("backend calls %+v, want the one search", up.calls)
	}
	if rate.charged() != 0 || len(rate.counts) != 0 {
		t.Fatalf("counted in %d windows (%d), want none: the Node app counts it", len(rate.counts), rate.charged())
	}
	if node.calls != 0 || counting.n.Load() != 0 {
		t.Fatalf("proxied: search upstream %d, tRPC upstream %d", node.calls, counting.n.Load())
	}
	// A recorded backend answer in the body is never read: the request above called the backend, and
	// so does one carrying `upstream`.
	b, err := json.Marshal(ShadowRequest{Input: searchToolsBody, Path: searchToolsPath, Headers: map[string]string{"host": "red.example.test"}, Upstream: json.RawMessage(`{"hits":[]}`)})
	if err != nil {
		t.Fatal(err)
	}
	if w := postNodeProxy(t, s, "/internal/node-proxy/api/search", string(b)); w.Code != http.StatusOK || w.Body.String() != searchToolsHits || len(up.calls) != 2 {
		t.Fatalf("with upstream: code %d body %s backend calls %d, want the backend's answer", w.Code, w.Body.String(), len(up.calls))
	}
}

// `[id]`'s not-found answer (FEED_GO_V1_MODELS_ANSWER_NOT_FOUND: c.absent) is carried with its own
// status, 404, on the node-proxy 200, and counted not_found; a not-found the port cannot prove absent
// is the `v1-models-not-found` hand-back, never a 404.
func TestNodeProxyCarriesTheNotFoundStatus(t *testing.T) {
	const notFound = `{"error":"No model with id 42"}`
	for _, absent := range []bool{true, false} {
		reg := prometheus.NewRegistry()
		s, up := nodeProxyServer(reg)
		s.computeV1ModelsFn = func(context.Context, *http.Request) (*computed, error) {
			return &computed{payload: []byte(notFound), notFound: true, absent: absent}, nil
		}
		w := postNodeProxy(t, s, "/internal/node-proxy/api/v1/models/id", nodeProxyBody(t, "", "/api/v1/models/42", nil))
		if up.n.Load() != 0 {
			t.Fatalf("absent=%v: proxied %d", absent, up.n.Load())
		}
		if !absent {
			if w.Code != http.StatusNoContent || w.Header().Get(HandbackReasonHeader) != "v1-models-not-found" {
				t.Fatalf("unproven not-found: %d reason=%q, want 204 v1-models-not-found", w.Code, w.Header().Get(HandbackReasonHeader))
			}
			continue
		}
		if w.Code != http.StatusOK || w.Header().Get(NodeProxyAnswerStatusHeader) != "404" || w.Body.String() != notFound || w.Header().Get("ETag") != v1NotFoundETag {
			t.Fatalf("absent: %d status=%q body=%s etag=%q, want 200 carrying the 404", w.Code, w.Header().Get(NodeProxyAnswerStatusHeader), w.Body.String(), w.Header().Get("ETag"))
		}
		if n := nodeProxyCount(t, reg, "feed_go_requests_total", map[string]string{"feed_endpoint": EndpointV1ModelsID, "mode": ModeNodeProxy, "outcome": OutcomeNotFound}); n != 1 {
			t.Fatalf("requests{node-proxy, not_found} = %v, want 1", n)
		}
	}
}

// A fixed answer the public route writes itself (here the model list's paging guard, behind
// V1ModelsAnswerPageLimit) is carried with its status and headers; with its switch off it is the
// hand-back of the reason it stood in for, as on the public route.
func TestNodeProxyCarriesTheFixedAnswers(t *testing.T) {
	const body = `{"error":"page limit"}`
	answer := nodeanswer.Answer{Kind: nodeanswer.V1ModelsPageLimit, Status: http.StatusBadRequest, Body: []byte(body), CacheControl: noStoreCC}
	for _, on := range []bool{true, false} {
		reg := prometheus.NewRegistry()
		s, up := nodeProxyServer(reg)
		s.V1ModelsAnswerPageLimit = on
		s.computeV1ModelsFn = func(context.Context, *http.Request) (*computed, error) {
			return nil, nodeanswer.Wrap(fallback.New("v1-models-page-limit"), answer)
		}
		w := postNodeProxy(t, s, "/internal/node-proxy/api/v1/models", nodeProxyBody(t, "limit=2&page=9", "/api/v1/models", nil))
		if up.n.Load() != 0 {
			t.Fatalf("on=%v: proxied %d", on, up.n.Load())
		}
		if !on {
			if w.Code != http.StatusNoContent || w.Header().Get(HandbackReasonHeader) != "v1-models-page-limit" {
				t.Fatalf("switch off: %d reason=%q, want 204 v1-models-page-limit", w.Code, w.Header().Get(HandbackReasonHeader))
			}
			continue
		}
		if w.Code != http.StatusOK || w.Header().Get(NodeProxyAnswerStatusHeader) != "400" || w.Body.String() != body || w.Header().Get("Cache-Control") != noStoreCC {
			t.Fatalf("switch on: %d status=%q body=%s cc=%q, want 200 carrying the 400", w.Code, w.Header().Get(NodeProxyAnswerStatusHeader), w.Body.String(), w.Header().Get("Cache-Control"))
		}
		if n := nodeProxyCount(t, reg, "feed_go_requests_total", map[string]string{"feed_endpoint": EndpointV1Models, "mode": ModeNodeProxy, "outcome": OutcomeFixedAnswer}); n != 1 {
			t.Fatalf("requests{node-proxy, fixed_answer} = %v, want 1", n)
		}
	}
}

// Every endpoint hands back a fallback (204, its reason) and a compute error (204, `error`), counted
// under mode node-proxy, and proxies nothing: the counting upstream behind every public route is
// called zero times. Site search falls back through its real compute (an API credential).
func TestNodeProxyHandsBackAndNeverProxies(t *testing.T) {
	for _, rt := range nodeProxyRoutes() {
		for _, c := range []struct {
			err             error
			reason, outcome string
		}{
			{fallback.New("input-hubId"), "input-hubId", "fallback"},
			{errors.New("replica down"), HandbackReasonError, "error"},
		} {
			reg := prometheus.NewRegistry()
			s, up := nodeProxyServer(reg)
			fail := func(context.Context, *http.Request) (*computed, error) { return nil, c.err }
			s.computeFn, s.computeModelsFn, s.computeInfiniteFn, s.computeV1Fn, s.computeV1ModelsFn = fail, fail, fail, fail, fail
			path, headers := "", map[string]string{"host": "red.example.test"}
			reason, outcome := c.reason, c.outcome
			switch rt.endpoint {
			case EndpointV1ModelsID:
				path = "/api/v1/models/42"
			case EndpointV1Models:
				path = "/api/v1/models"
			case EndpointV1Images:
				path = "/api/v1/images"
			case EndpointSearch:
				path, headers["authorization"] = searchToolsPath, "present"
				reason, outcome = "bearer-token", "fallback"
			}
			w := postNodeProxy(t, s, rt.path, nodeProxyBody(t, `{"json":{}}`, path, headers))
			if w.Code != http.StatusNoContent || w.Header().Get(ServedByHeader) != ServedByNode || w.Header().Get(HandbackReasonHeader) != reason {
				t.Fatalf("%s %v: %d served=%q reason=%q, want 204 node %s", rt.path, c.err, w.Code, w.Header().Get(ServedByHeader), w.Header().Get(HandbackReasonHeader), reason)
			}
			if up.n.Load() != 0 {
				t.Fatalf("%s %v: proxied %d requests to a fallback upstream", rt.path, c.err, up.n.Load())
			}
			if n := nodeProxyCount(t, reg, "feed_go_fallback_total", map[string]string{"feed_endpoint": rt.endpoint, "mode": ModeNodeProxy, "reason": reason}); n != 1 {
				t.Fatalf("%s %v: fallback{node-proxy, %s} = %v, want 1", rt.path, c.err, reason, n)
			}
			if n := nodeProxyCount(t, reg, "feed_go_requests_total", map[string]string{"feed_endpoint": rt.endpoint, "mode": ModeNodeProxy, "outcome": outcome}); n != 1 {
				t.Fatalf("%s %v: requests{node-proxy, %s} = %v, want 1", rt.path, c.err, outcome, n)
			}
			if n := nodeProxyCount(t, reg, "feed_go_fallback_total", map[string]string{"feed_endpoint": rt.endpoint, "mode": "serve", "reason": reason}); n != 0 {
				t.Fatalf("%s %v: counted as a public serve fallback (%v)", rt.path, c.err, n)
			}
		}
	}
}

// Any method but POST is a 405; a body that is not a ShadowRequest, past maxNodeProxyBody, or a REST
// body whose path is not its route's is a 400. Nothing is computed for any of them.
func TestNodeProxyRefusesMalformedRequests(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, up := nodeProxyServer(reg)
	never := func(context.Context, *http.Request) (*computed, error) {
		t.Error("computed a malformed request")
		return nil, errors.New("unreachable")
	}
	s.computeFn, s.computeModelsFn, s.computeInfiniteFn, s.computeV1Fn, s.computeV1ModelsFn = never, never, never, never, never
	for _, rt := range nodeProxyRoutes() {
		for _, method := range []string{http.MethodGet, http.MethodPut} {
			w := httptest.NewRecorder()
			InternalMux(s, okHandler(), false).ServeHTTP(w, httptest.NewRequestWithContext(context.Background(), method, rt.path, nil))
			if w.Code != http.StatusMethodNotAllowed {
				t.Errorf("%s %s: %d, want 405", method, rt.path, w.Code)
			}
		}
		for _, body := range []string{"not json", `{"input":7}`, `{"input":"` + strings.Repeat("a", maxNodeProxyBody) + `"}`} {
			if w := postNodeProxy(t, s, rt.path, body); w.Code != http.StatusBadRequest {
				t.Errorf("%s, body of %d bytes: %d, want 400", rt.path, len(body), w.Code)
			}
		}
	}
	// A REST body naming another route's path (or none where the route needs one).
	for path, bad := range map[string][]string{
		"/internal/node-proxy/api/v1/models/id": {"", "/api/v1/models", "/api/v1/models/", "/api/v1/images"},
		"/internal/node-proxy/api/v1/models":    {"/api/v1/models/42", "/api/v1/images"},
		"/internal/node-proxy/api/v1/images":    {"/api/v1/models", "/api/v1/images/5"},
		"/internal/node-proxy/api/search":       {"", "/api/search", "/api/v1/images"},
	} {
		for _, p := range bad {
			if w := postNodeProxy(t, s, path, nodeProxyBody(t, "", p, nil)); w.Code != http.StatusBadRequest {
				t.Errorf("%s with path %q: %d, want 400", path, p, w.Code)
			}
		}
	}
	if up.n.Load() != 0 {
		t.Fatalf("proxied %d requests", up.n.Load())
	}
}

// The compute runs under the public route's budget (serveBudget): NodeParityBudget for model.getAll
// with FEED_GO_NODE_TIMEOUT_PARITY on, which the SSR serve endpoint never uses. Control: the request
// budget is far shorter.
func TestNodeProxyRunsUnderThePublicRoutesBudget(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, _ := nodeProxyServer(reg)
	s.RequestBudget = 50 * time.Millisecond
	s.NodeTimeoutParity = true
	var left time.Duration
	s.computeModelsFn = func(ctx context.Context, _ *http.Request) (*computed, error) {
		dl, ok := ctx.Deadline()
		if ok {
			left = time.Until(dl)
		}
		return &computed{payload: []byte(`{"json":{}}`)}, nil
	}
	if w := postNodeProxy(t, s, "/internal/node-proxy/model.getAll", nodeProxyBody(t, `{"json":{}}`, "", nil)); w.Code != http.StatusOK {
		t.Fatalf("code %d, want 200", w.Code)
	}
	if left <= time.Second {
		t.Fatalf("the compute's deadline was %v away, want NodeParityBudget's (the request budget is %v)", left, s.RequestBudget)
	}
}

// The internal listener's write deadline (InternalWriteTimeout) is shorter than a node-proxy budget
// can be: an endpoint moves its own request's deadline, so an answer computed past the listener's
// deadline still arrives whole. The listener's deadline is shortened to 300 ms here; the compute
// takes 600 ms.
func TestNodeProxyAnswerOutlivesTheInternalWriteTimeout(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, _ := nodeProxyServer(reg)
	const envelope = `{"json":{"items":[{"id":1}]}}`
	s.computeFn = func(context.Context, *http.Request) (*computed, error) {
		time.Sleep(600 * time.Millisecond)
		return &computed{payload: []byte(envelope)}, nil
	}
	ts := httptest.NewUnstartedServer(nil)
	ts.Config = InternalHTTPServer("", InternalMux(s, okHandler(), false))
	ts.Config.WriteTimeout = 300 * time.Millisecond
	ts.Start()
	defer ts.Close()
	req, err := http.NewRequestWithContext(context.Background(), http.MethodPost, ts.URL+"/internal/node-proxy/"+Procedure,
		strings.NewReader(nodeProxyBody(t, `{"json":{}}`, "", nil)))
	if err != nil {
		t.Fatal(err)
	}
	res, err := ts.Client().Do(req)
	if err != nil {
		t.Fatalf("connection cut by the listener's write timeout: %v", err)
	}
	defer func() { _ = res.Body.Close() }()
	b, err := io.ReadAll(res.Body)
	if err != nil {
		t.Fatalf("body: %v (cut by the write timeout?)", err)
	}
	if res.StatusCode != http.StatusOK || string(b) != envelope {
		t.Fatalf("code %d body %q, want 200 and the envelope", res.StatusCode, b)
	}
}

// A panic in a node-proxy compute is the `panic` hand-back, counted under where="node-proxy".
func TestNodeProxyPanicIsLabelledNodeProxy(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, up := nodeProxyServer(reg)
	s.computeInfiniteFn = func(context.Context, *http.Request) (*computed, error) { panic("boom") }
	w := postNodeProxy(t, s, "/internal/node-proxy/image.getInfinite", nodeProxyBody(t, `{"json":{}}`, "", nil))
	if w.Code != http.StatusNoContent || w.Header().Get(HandbackReasonHeader) != "panic" || up.n.Load() != 0 {
		t.Fatalf("panic: %d reason=%q proxied=%d, want 204 panic 0", w.Code, w.Header().Get(HandbackReasonHeader), up.n.Load())
	}
	if n := nodeProxyCount(t, reg, "feed_go_panics_total", map[string]string{"where": ModeNodeProxy}); n != 1 {
		t.Fatalf("panics{node-proxy} = %v, want 1", n)
	}
	if n := nodeProxyCount(t, reg, "feed_go_panics_total", map[string]string{"where": "serve"}); n != 0 {
		t.Fatalf("panics{serve} = %v, want 0", n)
	}
}

// A full pod (every serve slot of the shared pool held) is the `bulkhead` hand-back, nothing computed.
func TestNodeProxySharesTheServeSlots(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, _ := nodeProxyServer(reg)
	s.computeFn = func(context.Context, *http.Request) (*computed, error) {
		t.Error("computed past a full bulkhead")
		return nil, errors.New("unreachable")
	}
	s.MaxInFlight = 1
	if !s.acquireServe() {
		t.Fatal("could not take the only slot")
	}
	w := postNodeProxy(t, s, "/internal/node-proxy/"+Procedure, nodeProxyBody(t, `{"json":{}}`, "", nil))
	s.releaseServe()
	if w.Code != http.StatusNoContent || w.Header().Get(HandbackReasonHeader) != "bulkhead" {
		t.Fatalf("full pod: %d reason=%q, want 204 bulkhead", w.Code, w.Header().Get(HandbackReasonHeader))
	}
}
