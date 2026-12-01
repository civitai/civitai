package server

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/modelfeed"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// batchNode is the Node app a hand-back reaches: it records the request as it arrived (method, the
// request target, Content-Type and body) and answers 418 with a body of its own, so an answer that is
// the proxy's can never read as one written here.
type batchNode struct {
	mu      sync.Mutex
	calls   int
	method  string
	target  string
	ctype   string
	body    string
	status  int
	answer  string
	respHdr map[string]string
}

const batchNodeAnswer = `node answered`

// errModelCursorForTest is a computation's fallback, as modelfeed's cursor refusal reads.
var errModelCursorForTest = fallback.New("model-cursor")

func (n *batchNode) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b, _ := io.ReadAll(r.Body)
	n.mu.Lock()
	n.calls++
	n.method, n.target, n.ctype, n.body = r.Method, r.URL.RequestURI(), r.Header.Get("Content-Type"), string(b)
	status, answer := n.status, n.answer
	n.mu.Unlock()
	if status == 0 {
		status, answer = http.StatusTeapot, batchNodeAnswer
	}
	for k, v := range n.respHdr {
		w.Header().Set(k, v)
	}
	w.WriteHeader(status)
	_, _ = io.WriteString(w, answer) //nolint:gosec // G705: a test double's fixed body
}

// The one call's input, the batch's inputs object holding it, and both as the query carries them.
const (
	batchInner  = `{"json":{"sort":"Newest","limit":2}}`
	batchInputs = `{"0":` + batchInner + `}`
	batchPath   = "/api/trpc/model.getAll"
	// batchAnswer is modelsEnvelope in tRPC's batch envelope: what the app's resolveResponse writes for
	// a batch of one call (`[{"result":{"data":<envelope>}}]`, the httpBatchLink branch).
	batchAnswer = `[{"result":{"data":{"json":{"items":[{"id":5001,"name":"a"},{"id":5002,"name":"b"}],"nextCursor":"1|2|3"}}}}]`
)

func batchGET(rawQuery string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, batchPath+"?"+rawQuery, nil)
	r.Header.Set("Origin", "https://site.example")
	return r
}

func batchPOST(rawQuery, ctype, body string) *http.Request {
	target := batchPath
	if rawQuery != "" {
		target += "?" + rawQuery
	}
	r := httptest.NewRequestWithContext(context.Background(), http.MethodPost, target, strings.NewReader(body))
	r.Header.Set("Origin", "https://site.example")
	if ctype != "" {
		r.Header.Set("Content-Type", ctype)
	}
	return r
}

// batchServer is the public model.getAll route with the batch switch as given, a Node app that records
// what it is handed, and a model compute that records the request it computed and answers
// modelsEnvelope with no cache TTL.
func batchServer(reg *prometheus.Registry, on bool) (s *Server, node *batchNode, seen *[]*http.Request) {
	node = &batchNode{}
	seen = new([]*http.Request)
	s = &Server{
		Metrics: NewMetrics(reg), Log: quietLog(), AllowedOrigins: allowed, Fallback: node,
		ServeModelGetAll: true, TRPCServeSingleBatch: on,
	}
	s.computeModelsFn = func(_ context.Context, r *http.Request) (*computed, error) {
		*seen = append(*seen, r)
		return &computed{payload: []byte(modelsEnvelope)}, nil
	}
	return s, node, seen
}

func batchCount(t *testing.T, reg *prometheus.Registry, outcome, reason string) float64 {
	t.Helper()
	v, _ := metricValue(t, reg, "feed_go_trpc_batch_total", map[string]string{"feed_endpoint": EndpointModelGetAll, "outcome": outcome, "reason": reason})
	return v
}

// With FEED_GO_TRPC_SERVE_SINGLE_BATCH on, a batch of exactly one call is answered here as the app
// answers it, GET (the inputs object in the query) or POST (in a JSON body), signed out or with a
// session cookie: status 200, the batch envelope around the compute's payload, the private
// Cache-Control (createContext never caches a batch), and the computation ran on the unbatched GET of
// the one call (its `input` the call's envelope, no `batch`, no body), the session cookie included.
// Nothing is handed back; counted answered.
func TestSingleBatchAnswered(t *testing.T) {
	wantHeaders := map[string]string{
		"content-type":  "application/json",
		"cache-control": privateCC,
		"vary":          "trpc-accept, accept",
	}
	for _, c := range []struct {
		name   string
		req    func() *http.Request
		cookie string
	}{
		{"GET, signed out", func() *http.Request { return batchGET("batch=1&input=" + url.QueryEscape(batchInputs)) }, ""},
		{"GET, session cookie", func() *http.Request {
			r := batchGET("batch=1&input=" + url.QueryEscape(batchInputs))
			r.Header.Set("Cookie", "__Secure-civitai-token=abc")
			return r
		}, "__Secure-civitai-token=abc"},
		{"POST", func() *http.Request { return batchPOST("batch=1", "application/json", batchInputs) }, ""},
		{"POST, charset and whitespace", func() *http.Request {
			return batchPOST("batch=1", "application/json; charset=utf-8", " {\n \"0\" : "+batchInner+" }\n")
		}, ""},
		{"GET, other query values kept", func() *http.Request {
			return batchGET("input=" + url.QueryEscape(batchInputs) + "&batch=1&x=y")
		}, ""},
	} {
		reg := prometheus.NewRegistry()
		s, node, seen := batchServer(reg, true)
		w := httptest.NewRecorder()
		s.ServeModelGetAllHTTP(w, c.req())
		checkAnswer(t, c.name, w, http.StatusOK, wantHeaders, batchAnswer)
		if node.calls != 0 || len(*seen) != 1 {
			t.Fatalf("%s: proxied=%d computes=%d, want 0, 1", c.name, node.calls, len(*seen))
		}
		g := (*seen)[0]
		q := g.URL.Query()
		if g.Method != http.MethodGet || q.Get("input") != batchInner || q.Has("batch") || g.ContentLength != 0 || g.URL.Path != batchPath {
			t.Errorf("%s: computed %s %s (length %d), want the unbatched GET of the one call", c.name, g.Method, g.URL, g.ContentLength)
		}
		if got := g.Header.Get("Cookie"); got != c.cookie {
			t.Errorf("%s: computed with Cookie %q, want %q", c.name, got, c.cookie)
		}
		if c.name == "GET, other query values kept" && q.Get("x") != "y" {
			t.Errorf("%s: computed query %q lost x", c.name, g.URL.RawQuery)
		}
		if n := batchCount(t, reg, BatchOutcomeAnswered, BatchReasonNone); n != 1 {
			t.Errorf("%s: trpc_batch{answered} = %v, want 1", c.name, n)
		}
		if n := modelsServeCount(t, reg, "served"); n != 1 {
			t.Errorf("%s: served = %v, want 1", c.name, n)
		}
	}
}

// Every other shape naming `batch` is handed back with the switch on, under its narrower reason, and
// never computed: the request reaches the Node app exactly as it came (method, request target, body).
func TestSingleBatchOtherShapesHandedBack(t *testing.T) {
	two := `{"0":` + batchInner + `,"1":` + batchInner + `}`
	for _, c := range []struct {
		name   string
		req    func() *http.Request
		reason string
	}{
		{"two calls", func() *http.Request { return batchGET("batch=1&input=" + url.QueryEscape(two)) }, ReasonTRPCBatchShape},
		{"two calls, POST", func() *http.Request { return batchPOST("batch=1", "application/json", two) }, ReasonTRPCBatchShape},
		{"the comma path", func() *http.Request {
			r := batchGET("batch=1&input=" + url.QueryEscape(two))
			r.URL.Path = batchPath + ",model.getAll"
			return r
		}, ReasonTRPCBatchShape},
		{"batch=true", func() *http.Request { return batchGET("batch=true&input=" + url.QueryEscape(batchInputs)) }, ReasonTRPCBatchShape},
		{"batch twice", func() *http.Request { return batchGET("batch=1&batch=1&input=" + url.QueryEscape(batchInputs)) }, ReasonTRPCBatchShape},
		{"key other than 0", func() *http.Request { return batchGET("batch=1&input=" + url.QueryEscape(`{"1":`+batchInner+`}`)) }, ReasonTRPCBatchShape},
		{"duplicate key 0", func() *http.Request {
			return batchGET("batch=1&input=" + url.QueryEscape(`{"0":`+batchInner+`,"0":`+batchInner+`}`))
		}, ReasonTRPCBatchShape},
		{"call not an object", func() *http.Request { return batchGET("batch=1&input=" + url.QueryEscape(`{"0":[1]}`)) }, ReasonTRPCBatchShape},
		{"inputs an array", func() *http.Request { return batchGET("batch=1&input=" + url.QueryEscape(`[`+batchInner+`]`)) }, ReasonTRPCBatchShape},
		{"malformed JSON, GET", func() *http.Request { return batchGET("batch=1&input=" + url.QueryEscape(`{"0":`)) }, ReasonTRPCBatchShape},
		{"trailing bytes", func() *http.Request { return batchGET("batch=1&input=" + url.QueryEscape(batchInputs+`x`)) }, ReasonTRPCBatchShape},
		{"no input", func() *http.Request { return batchGET("batch=1") }, ReasonTRPCBatchShape},
		{"a semicolon in the query", func() *http.Request { return batchGET("batch=1&input=" + url.QueryEscape(batchInputs) + ";x") }, ReasonTRPCBatchShape},
		{"POST naming input in the query", func() *http.Request {
			return batchPOST("batch=1&input="+url.QueryEscape(batchInputs), "application/json", batchInputs)
		}, ReasonTRPCBatchShape},
		{"GET with a form Content-Type", func() *http.Request {
			r := batchGET("batch=1&input=" + url.QueryEscape(batchInputs))
			r.Header.Set("Content-Type", "multipart/form-data; boundary=x")
			return r
		}, ReasonTRPCBatchShape},
		{"malformed JSON, POST", func() *http.Request { return batchPOST("batch=1", "application/json", `{"0":`) }, ReasonTRPCBatchBody},
		{"oversize body", func() *http.Request {
			return batchPOST("batch=1", "application/json", `{"0":{"json":{"query":"`+strings.Repeat("a", maxTRPCBatchBody)+`"}}}`)
		}, ReasonTRPCBatchBody},
		{"POST, text/plain", func() *http.Request { return batchPOST("batch=1", "text/plain", batchInputs) }, ReasonTRPCBatchBody},
		{"POST, no Content-Type", func() *http.Request { return batchPOST("batch=1", "", batchInputs) }, ReasonTRPCBatchBody},
		{"POST, Application/JSON", func() *http.Request { return batchPOST("batch=1", "Application/JSON", batchInputs) }, ReasonTRPCBatchBody},
		{"POST, latin1", func() *http.Request { return batchPOST("batch=1", "application/json; charset=latin1", batchInputs) }, ReasonTRPCBatchBody},
		{"POST, gzip", func() *http.Request {
			r := batchPOST("batch=1", "application/json", batchInputs)
			r.Header.Set("Content-Encoding", "gzip")
			return r
		}, ReasonTRPCBatchBody},
		{"streamed (trpc-accept)", func() *http.Request {
			r := batchGET("batch=1&input=" + url.QueryEscape(batchInputs))
			r.Header.Set("trpc-accept", "application/jsonl")
			return r
		}, ReasonTRPCBatchStream},
		{"streamed (Accept)", func() *http.Request {
			r := batchPOST("batch=1", "application/json", batchInputs)
			r.Header.Set("Accept", "application/json, application/jsonl")
			return r
		}, ReasonTRPCBatchStream},
		{"PUT", func() *http.Request {
			r := batchPOST("batch=1", "application/json", batchInputs)
			r.Method = http.MethodPut
			return r
		}, ReasonTRPCBatchMethod},
	} {
		reg := prometheus.NewRegistry()
		s, node, seen := batchServer(reg, true)
		r := c.req()
		wantMethod, wantTarget := r.Method, r.URL.RequestURI()
		var wantBody string
		if r.Body != nil {
			b, _ := io.ReadAll(r.Body)
			wantBody = string(b)
			r.Body = io.NopCloser(strings.NewReader(wantBody))
		}
		w := httptest.NewRecorder()
		s.ServeModelGetAllHTTP(w, r)
		if w.Code != http.StatusTeapot || w.Body.String() != batchNodeAnswer || len(*seen) != 0 {
			t.Errorf("%s: code=%d body=%q computes=%d, want the Node app's answer and no compute", c.name, w.Code, w.Body.String(), len(*seen))
			continue
		}
		if node.calls != 1 || node.method != wantMethod || node.target != wantTarget || node.body != wantBody {
			t.Errorf("%s: handed back %d× %s %s body %d bytes, want once %s %s body %d bytes", c.name, node.calls, node.method, node.target,
				len(node.body), wantMethod, wantTarget, len(wantBody))
		}
		if got := w.Header().Get(ServedByHeader); got != ServedByNode {
			t.Errorf("%s: %s = %q, want node", c.name, ServedByHeader, got)
		}
		if n := modelsFallbacks(t, reg, c.reason); n != 1 {
			t.Errorf("%s: fallback{%s} = %v, want 1", c.name, c.reason, n)
		}
		if n := batchCount(t, reg, BatchOutcomeHandedBack, c.reason); n != 1 {
			t.Errorf("%s: trpc_batch{handed_back,%s} = %v, want 1", c.name, c.reason, n)
		}
	}
}

// The public mux routes only the procedure's own path: a comma list (two procedures) never reaches
// the route, whatever the switch says (the mux's 404), and nothing is computed or proxied.
func TestSingleBatchCommaPathNotRouted(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, node, seen := batchServer(reg, true)
	w := httptest.NewRecorder()
	r := batchGET("batch=1&input=" + url.QueryEscape(`{"0":`+batchInner+`,"1":`+batchInner+`}`))
	r.URL.Path = batchPath + ",model.getAll"
	PublicMux(s).ServeHTTP(w, r)
	if w.Code != http.StatusNotFound || node.calls != 0 || len(*seen) != 0 {
		t.Fatalf("comma path: code=%d proxied=%d computes=%d, want 404, 0, 0", w.Code, node.calls, len(*seen))
	}
	// Positive control: the single-call shape on the same mux is answered.
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, batchGET("batch=1&input="+url.QueryEscape(batchInputs)))
	if w.Code != http.StatusOK || w.Body.String() != batchAnswer {
		t.Fatalf("single call through the mux: code=%d body=%q", w.Code, w.Body.String())
	}
}

// With the switch off (the default) a batch runs exactly as before: the real compute refuses it (a GET
// as input-envelope, ParseInput's ErrBatched; a POST as method), and the request is handed to the
// Node app as it came. Counted on feed_go_trpc_batch_total under the reason it always had.
func TestSingleBatchOffUnchanged(t *testing.T) {
	for _, c := range []struct {
		name   string
		req    func() *http.Request
		reason string
	}{
		{"GET", func() *http.Request { return batchGET("batch=1&input=" + url.QueryEscape(batchInputs)) }, "input-envelope"},
		{"POST", func() *http.Request { return batchPOST("batch=1", "application/json", batchInputs) }, "method"},
	} {
		reg := prometheus.NewRegistry()
		node := &batchNode{}
		s := &Server{
			Metrics: NewMetrics(reg), Log: quietLog(), AllowedOrigins: allowed, Fallback: node,
			ServeModelGetAll: true, Models: &modelfeed.Deps{},
		}
		r := c.req()
		wantMethod, wantTarget := r.Method, r.URL.RequestURI()
		w := httptest.NewRecorder()
		s.ServeModelGetAllHTTP(w, r)
		if w.Code != http.StatusTeapot || w.Body.String() != batchNodeAnswer || node.calls != 1 || node.method != wantMethod || node.target != wantTarget {
			t.Errorf("%s off: code=%d body=%q proxied=%d %s %s, want the request handed back as it came", c.name, w.Code, w.Body.String(), node.calls, node.method, node.target)
		}
		if c.name == "POST" && node.body != batchInputs {
			t.Errorf("POST off: proxied body %q, want %q", node.body, batchInputs)
		}
		if n := modelsFallbacks(t, reg, c.reason); n != 1 {
			t.Errorf("%s off: fallback{%s} = %v, want 1", c.name, c.reason, n)
		}
		for _, reason := range TRPCBatchReasons {
			if n := modelsFallbacks(t, reg, reason); n != 0 {
				t.Errorf("%s off: fallback{%s} = %v, want 0", c.name, reason, n)
			}
		}
		if n := batchCount(t, reg, BatchOutcomeHandedBack, c.reason); n != 1 {
			t.Errorf("%s off: trpc_batch{handed_back,%s} = %v, want 1", c.name, c.reason, n)
		}
	}
	// With the switch on, the same requests are answered (positive control for the two above).
	for _, r := range []*http.Request{batchGET("batch=1&input=" + url.QueryEscape(batchInputs)), batchPOST("batch=1", "application/json", batchInputs)} {
		s, node, _ := batchServer(prometheus.NewRegistry(), true)
		w := httptest.NewRecorder()
		s.ServeModelGetAllHTTP(w, r)
		if w.Code != http.StatusOK || w.Body.String() != batchAnswer || node.calls != 0 {
			t.Errorf("on, %s: code=%d body=%q proxied=%d, want answered", r.Method, w.Code, w.Body.String(), node.calls)
		}
	}
	// The route off wins over the batch switch: model-getall-off, never computed.
	reg := prometheus.NewRegistry()
	s, node, seen := batchServer(reg, true)
	s.ServeModelGetAll = false
	s.ServeModelGetAllHTTP(httptest.NewRecorder(), batchGET("batch=1&input="+url.QueryEscape(batchInputs)))
	if node.calls != 1 || len(*seen) != 0 || batchCount(t, reg, BatchOutcomeHandedBack, "model-getall-off") != 1 {
		t.Errorf("route off: proxied=%d computes=%d, want the model-getall-off hand-back", node.calls, len(*seen))
	}
}

// An answered batch's computation that falls back, or any other error, is handed back as the batch
// that came (POST, its query and body), never as the unbatched GET computed from it, and never answered
// with the unbatched route's fixed answers.
func TestSingleBatchComputeFallbackHandsBackTheBatch(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, node, _ := batchServer(reg, true)
	s.computeModelsFn = func(context.Context, *http.Request) (*computed, error) {
		return nil, errModelCursorForTest
	}
	w := httptest.NewRecorder()
	s.ServeModelGetAllHTTP(w, batchPOST("batch=1", "application/json", batchInputs))
	if w.Code != http.StatusTeapot || node.method != http.MethodPost || node.target != batchPath+"?batch=1" || node.body != batchInputs || node.ctype != "application/json" {
		t.Fatalf("code=%d handed back %s %s %q (%s), want the POST batch as it came", w.Code, node.method, node.target, node.body, node.ctype)
	}
	if n := batchCount(t, reg, BatchOutcomeHandedBack, "model-cursor"); n != 1 {
		t.Fatalf("trpc_batch{handed_back,model-cursor} = %v, want 1", n)
	}
	// An origin the app refuses: the batch is handed back, not the unbatched route's 401 (on with
	// TRPCAnswerOrigin for an unbatched GET).
	reg = prometheus.NewRegistry()
	s, node, seen := batchServer(reg, true)
	s.TRPCAnswerOrigin = true
	r := batchGET("batch=1&input=" + url.QueryEscape(batchInputs))
	r.Header.Del("Origin")
	w = httptest.NewRecorder()
	s.ServeModelGetAllHTTP(w, r)
	if w.Code != http.StatusTeapot || node.calls != 1 || len(*seen) != 0 || node.target != r.URL.RequestURI() {
		t.Fatalf("origin: code=%d proxied=%d computes=%d target=%q, want the batch handed back", w.Code, node.calls, len(*seen), node.target)
	}
	if n := batchCount(t, reg, BatchOutcomeHandedBack, "origin"); n != 1 {
		t.Fatalf("trpc_batch{handed_back,origin} = %v, want 1", n)
	}
}

// A computation that returns a cache TTL for a batch (none does: modelGetAllTTL) is never written as
// the batch's answer: trpc-batch-cacheable, handed back.
func TestSingleBatchCacheableAnswerHandedBack(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, node, _ := batchServer(reg, true)
	s.computeModelsFn = func(context.Context, *http.Request) (*computed, error) {
		return &computed{payload: []byte(modelsEnvelope), ttl: &trpc.SignedOutTTL}, nil
	}
	w := httptest.NewRecorder()
	s.ServeModelGetAllHTTP(w, batchGET("batch=1&input="+url.QueryEscape(batchInputs)))
	if w.Code != http.StatusTeapot || node.calls != 1 || modelsFallbacks(t, reg, ReasonTRPCBatchCacheable) != 1 {
		t.Fatalf("code=%d proxied=%d cacheable=%v, want handed back as trpc-batch-cacheable", w.Code, node.calls, modelsFallbacks(t, reg, ReasonTRPCBatchCacheable))
	}
}

// modelGetAllTTL: createContext's cacheable policy, never for an answered batch, signed out included.
func TestModelGetAllTTL(t *testing.T) {
	batch := withBatchCall(context.Background(), &batchCall{synthetic: true})
	notAnswered := withBatchCall(context.Background(), &batchCall{})
	user := &auth.SessionUser{ID: 7}
	for _, c := range []struct {
		name    string
		ctx     context.Context
		user    *auth.SessionUser
		crawler bool
		want    *trpc.CacheTTL
	}{
		{"signed out", context.Background(), nil, false, &trpc.SignedOutTTL},
		{"a batch call not answered here", notAnswered, nil, false, &trpc.SignedOutTTL},
		{"session", context.Background(), user, false, nil},
		{"crawler", context.Background(), nil, true, nil},
		{"answered batch, signed out", batch, nil, false, nil},
		{"answered batch, session", batch, user, false, nil},
	} {
		got := modelGetAllTTL(c.ctx, c.user, c.crawler)
		if (got == nil) != (c.want == nil) || (got != nil && *got != *c.want) {
			t.Errorf("%s: %v, want %v", c.name, got, c.want)
		}
	}
}

// singleBatchInput's literal table: the one call's raw input, or a refusal.
func TestSingleBatchInput(t *testing.T) {
	for _, c := range []struct {
		raw, want string
		ok        bool
	}{
		{`{"0":{"json":{}}}`, `{"json":{}}`, true},
		{" {\"0\" :\t{\"json\":{\"a\":1}} } \n", `{"json":{"a":1}}`, true},
		{`{"0":{"json":{}}}`, `{"json":{}}`, true},
		{`{"0":{"json":{}},"1":{"json":{}}}`, "", false},
		{`{"0":{"json":{}},"0":{"json":{}}}`, "", false},
		{`{"1":{"json":{}}}`, "", false},
		{`{}`, "", false},
		{`{"0":null}`, "", false},
		{`{"0":"x"}`, "", false},
		{`{"0":[]}`, "", false},
		{`[{"json":{}}]`, "", false},
		{`{"0":{"json":{}}}x`, "", false},
		{`{"0":{"json":{}}}{}`, "", false},
		{`{"0":{"json":{}}`, "", false},
		{``, "", false},
		{"\xef\xbb\xbf" + `{"0":{"json":{}}}`, "", false},
	} {
		got, ok := singleBatchInput([]byte(c.raw))
		if ok != c.ok || string(got) != c.want {
			t.Errorf("%q: %q %v, want %q %v", c.raw, got, ok, c.want, c.ok)
		}
	}
}

// An answered batch's serve-parity replay sends Node the batch as it came (POST, `?batch=1`, the body)
// and compares the one element of Node's array, with Node's headers: a matching answer is match on
// body and headers. A Node answer that is not a one-element array is bad_body.
func TestSingleBatchServeParityReplaysTheBatch(t *testing.T) {
	for _, c := range []struct {
		name, answer, outcome string
	}{
		{"one element", batchAnswer, ParityCompared},
		{"unbatched object", `{"result":{"data":` + modelsEnvelope + `}}`, ParityBadBody},
		{"two elements", `[{"result":{"data":` + modelsEnvelope + `}},{"result":{"data":` + modelsEnvelope + `}}]`, ParityBadBody},
	} {
		reg := prometheus.NewRegistry()
		s, _, _ := batchServer(reg, true)
		node := &batchNode{status: http.StatusOK, answer: c.answer,
			respHdr: map[string]string{"Content-Type": "application/json", "Cache-Control": privateCC, "Vary": "trpc-accept, accept"}}
		s.Parity = &ServeParity{Rate: 1, Upstream: node, Queue: make(chan struct{}, 4), Timeout: 2 * time.Second, Random: func() float64 { return 0 }}
		w := httptest.NewRecorder()
		s.ServeModelGetAllHTTP(w, batchPOST("batch=1", "application/json", batchInputs))
		s.shadows.Wait()
		if w.Code != http.StatusOK || w.Body.String() != batchAnswer {
			t.Fatalf("%s: served code=%d body=%q", c.name, w.Code, w.Body.String())
		}
		if node.calls != 1 || node.method != http.MethodPost || node.target != batchPath+"?batch=1" || node.body != batchInputs || node.ctype != "application/json" {
			t.Fatalf("%s: replayed %d× %s %s %q (%s), want the POST batch as it came", c.name, node.calls, node.method, node.target, node.body, node.ctype)
		}
		if v := parityOutcome(t, reg, EndpointModelGetAll, c.outcome); v != 1 {
			t.Errorf("%s: serve_parity{%s} = %v, want 1", c.name, c.outcome, v)
		}
		if c.outcome != ParityCompared {
			continue
		}
		if v := compareCount(t, reg, EndpointModelGetAll, "match", SourceServeParity); v != 1 {
			t.Errorf("%s: compare{match,serve-parity} = %v, want 1", c.name, v)
		}
		if v, _ := metricValue(t, reg, "feed_go_shadow_response_total", map[string]string{"feed_endpoint": EndpointModelGetAll, "result": "match", SourceLabel: SourceServeParity}); v != 1 {
			t.Errorf("%s: response{match,serve-parity} = %v, want 1", c.name, v)
		}
	}
}

// Every outcome and the batch reasons exist at 0 on a fresh registry.
func TestTRPCBatchSeeded(t *testing.T) {
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	want := [][2]string{
		{BatchOutcomeAnswered, BatchReasonNone}, {BatchOutcomeRegionBlocked, BatchReasonNone},
		{BatchOutcomeHandedBack, "trpc-batch-shape"}, {BatchOutcomeHandedBack, "trpc-batch-body"},
		{BatchOutcomeHandedBack, "trpc-batch-stream"}, {BatchOutcomeHandedBack, "trpc-batch-method"},
		{BatchOutcomeHandedBack, "trpc-batch-cacheable"}, {BatchOutcomeHandedBack, "model-getall-off"},
		{BatchOutcomeHandedBack, "input-envelope"}, {BatchOutcomeHandedBack, "method"},
	}
	for _, w := range want {
		if v, found := metricValue(t, reg, "feed_go_trpc_batch_total", map[string]string{"feed_endpoint": EndpointModelGetAll, "outcome": w[0], "reason": w[1]}); !found || v != 0 {
			t.Errorf("feed_go_trpc_batch_total{%s,%s} = %v (found %v), want an exported 0", w[0], w[1], v, found)
		}
	}
}
