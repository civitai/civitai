package server

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/testutil"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// batchFixture is testdata/trpc_batch_two_calls.json: the app's answer to a batch of two calls, measured
// with tRPC's own handler over the app's transformer (src/server/trpc/__tests__/trpc-batch-wire-format.test.ts
// writes and pins it), in both write formats.
type batchFixture struct {
	Path      string        `json:"path"`
	Superjson batchMeasured `json:"superjson"`
	Devalue   batchMeasured `json:"devalue"`
}

type batchMeasured struct {
	Envelopes []string `json:"envelopes"`
	Batch     string   `json:"batch"`
	Unbatched []string `json:"unbatched"`
}

func loadBatchFixture(t *testing.T) batchFixture {
	t.Helper()
	b, err := os.ReadFile("testdata/trpc_batch_two_calls.json")
	if err != nil {
		t.Fatal(err)
	}
	var f batchFixture
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	if f.Path != ProcedurePlacementSpace+","+ProcedureVotableTags || len(f.Superjson.Envelopes) != 2 || len(f.Devalue.Envelopes) != 2 {
		t.Fatalf("fixture %+v is not the two-call batch these tests read", f)
	}
	return f
}

// The two calls' inputs, as the browser's batch link writes them (superjson envelopes).
const (
	batchSpaceInput = `{"json":{"surface":"sticker","targetType":"image","targetId":42,"authed":true}}`
	batchTagsInput  = `{"json":{"id":42,"type":"image","authed":true}}`
)

// twoCallTarget is the batch of placement.getSpace and tag.getVotableTags with their inputs.
func twoCallTarget() string {
	return "/api/trpc/" + ProcedurePlacementSpace + "," + ProcedureVotableTags + "?batch=1&input=" +
		url.QueryEscape(`{"0":`+batchSpaceInput+`,"1":`+batchTagsInput+`}`)
}

// publicRoutePath is a request path one public route pattern takes: the pattern itself, a subtree's
// with an id, and the batch route's a batch of two procedures (its pattern is not a path).
func publicRoutePath(pattern string) string {
	switch {
	case pattern == trpcBatchPattern:
		return "/api/trpc/" + ProcedureRemixCards + "," + ProcedureVotableTags
	case strings.HasSuffix(pattern, "/"):
		return pattern + "123"
	}
	return pattern
}

// urlProxy is a hand-back upstream recording each request's path and query as received.
type urlProxy struct {
	mu   sync.Mutex
	urls []string
}

func (p *urlProxy) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p.mu.Lock()
	p.urls = append(p.urls, r.URL.RequestURI())
	p.mu.Unlock()
	w.WriteHeader(http.StatusTeapot)
}

func (p *urlProxy) got() []string {
	p.mu.Lock()
	defer p.mu.Unlock()
	return append([]string(nil), p.urls...)
}

// seenCall is what one call's compute saw.
type seenCall struct {
	path, query string
}

// batchTestServer serves placement.getSpace and tag.getVotableTags (their switches on, each compute
// answering its fixture envelope and recording what it saw) with the batch switch as given, every
// other route's switch off, from an allowed origin.
func batchTestServer(on bool, envelopes []string) (*Server, *prometheus.Registry, *urlProxy, *sync.Map) {
	reg := prometheus.NewRegistry()
	up := &urlProxy{}
	seen := &sync.Map{}
	s := &Server{Metrics: NewMetrics(reg), Log: quietLog(), AllowedOrigins: allowed, Fallback: up, ServeTRPCBatch: on,
		ServePlacementSpace: true, ServeVotableTags: true}
	answer := func(endpoint, envelope string) func(context.Context, *http.Request) (*computed, error) {
		return func(_ context.Context, r *http.Request) (*computed, error) {
			seen.Store(endpoint, seenCall{r.URL.Path, r.URL.RawQuery})
			return &computed{payload: []byte(envelope), ttl: &trpc.SignedOutTTL}, nil
		}
	}
	s.computePlacementSpaceFn = answer(EndpointPlacementSpace, envelopes[0])
	s.computeVotableTagsFn = answer(EndpointVotableTags, envelopes[1])
	return s, reg, up, seen
}

func batchGet(target string, headers map[string]string) *http.Request {
	h := map[string]string{"Origin": "https://site.example"}
	for k, v := range headers {
		h[k] = v
	}
	return methodRequest(http.MethodGet, target, nil, h)
}

func batchMetric(t *testing.T, reg *prometheus.Registry, outcome, reason string) float64 {
	t.Helper()
	return nodeCount(t, reg, "feed_go_trpc_batch_total", map[string]string{EndpointLabel: EndpointTRPCBatch, "outcome": outcome, "reason": reason})
}

func batchCallsMetric(t *testing.T, reg *prometheus.Registry, outcome string) float64 {
	t.Helper()
	return nodeCount(t, reg, "feed_go_trpc_batch_calls_total", map[string]string{EndpointLabel: EndpointTRPCBatch, "outcome": outcome})
}

func partialCallsMetric(t *testing.T, reg *prometheus.Registry, endpoint, reason string) float64 {
	t.Helper()
	return nodeCount(t, reg, "feed_go_trpc_batch_partial_calls_total", map[string]string{EndpointLabel: endpoint, "reason": reason})
}

// A batch whose every call is served here is answered as the app answers it, byte for byte (the measured
// fixture, superjson and devalue alike), 200, with the app's private Cache-Control for a batch whatever
// each call's own policy (each answered the public signed-out TTL here), tRPC's Vary and the
// next.config.mjs headers. Each call was computed by its own route's compute, on its own path, its input
// the only query pair. Nothing is proxied; the batch and its calls are counted, and each call as its
// route's served call.
func TestTRPCBatchServedIsTheAppsBatch(t *testing.T) {
	f := loadBatchFixture(t)
	for name, m := range map[string]batchMeasured{"superjson": f.Superjson, "devalue": f.Devalue} {
		t.Run(name, func(t *testing.T) {
			s, reg, up, seen := batchTestServer(true, m.Envelopes)
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, batchGet(twoCallTarget(), nil))
			checkAnswer(t, name, w, http.StatusOK, map[string]string{
				"content-type":    "application/json",
				"cache-control":   privateCC,
				"vary":            "trpc-accept, accept",
				"x-frame-options": "DENY",
			}, m.Batch)
			if len(up.got()) != 0 {
				t.Fatalf("proxied %v", up.got())
			}
			for endpoint, want := range map[string]seenCall{
				EndpointPlacementSpace: {"/api/trpc/" + ProcedurePlacementSpace, url.Values{"input": {batchSpaceInput}}.Encode()},
				EndpointVotableTags:    {"/api/trpc/" + ProcedureVotableTags, url.Values{"input": {batchTagsInput}}.Encode()},
			} {
				got, ok := seen.Load(endpoint)
				if !ok || got.(seenCall) != want {
					t.Errorf("%s computed as %+v, want %+v", endpoint, got, want)
				}
				if n := nodeCount(t, reg, "feed_go_requests_total", map[string]string{EndpointLabel: endpoint, "mode": "serve", "outcome": "served"}); n != 1 {
					t.Errorf("%s served %v, want 1", endpoint, n)
				}
			}
			if batchMetric(t, reg, TRPCBatchServed, "") != 1 || batchCallsMetric(t, reg, TRPCBatchServed) != 2 {
				t.Errorf("batch served %v calls %v, want 1 and 2", batchMetric(t, reg, TRPCBatchServed, ""), batchCallsMetric(t, reg, TRPCBatchServed))
			}
		})
	}
}

// The fixture is the app's batch framing of its own unbatched answers (pinned, so the literal the Go
// side reads cannot drift from what was measured): each call's unbatched body is `{"result":{"data":
// <envelope>}}` and the batch is those bodies in a JSON array.
func TestTRPCBatchFixtureIsTheUnbatchedAnswersInAnArray(t *testing.T) {
	f := loadBatchFixture(t)
	for _, m := range []batchMeasured{f.Superjson, f.Devalue} {
		for i, e := range m.Envelopes {
			if m.Unbatched[i] != `{"result":{"data":`+e+`}}` {
				t.Fatalf("unbatched %d = %s", i, m.Unbatched[i])
			}
		}
		if m.Batch != "["+strings.Join(m.Unbatched, ",")+"]" {
			t.Fatalf("batch %s is not the unbatched answers in an array", m.Batch)
		}
	}
}

// Each call of a batch is written as the app writes a batch call: never edge-cached, so devalue for a
// capable web client even where the same call unbatched is edge-cacheable (pinned to superjson). The
// unbatched request on the call's own route keeps its own decision (the control).
func TestTRPCBatchCallsWriteAsABatch(t *testing.T) {
	var mu sync.Mutex
	decided := map[string]bool{}
	s, _, _, _ := batchTestServer(true, []string{`{"json":1}`, `{"json":2}`})
	s.WriteDevalue = true
	record := func(key string) func(context.Context, *http.Request) (*computed, error) {
		return func(ctx context.Context, _ *http.Request) (*computed, error) {
			mu.Lock()
			decided[key] = trpc.DevalueWrite(ctx, &trpc.SignedOutTTL)
			mu.Unlock()
			return &computed{payload: []byte(`{"json":0}`)}, nil
		}
	}
	s.computePlacementSpaceFn = record("batch")
	s.computeVotableTagsFn = record("batch")
	capable := map[string]string{"x-client": "web", "x-client-version": "5.0.2080"}
	PublicMux(s).ServeHTTP(httptest.NewRecorder(), batchGet(twoCallTarget(), capable))
	s.computePlacementSpaceFn = record("unbatched")
	PublicMux(s).ServeHTTP(httptest.NewRecorder(), batchGet("/api/trpc/"+ProcedurePlacementSpace+"?input="+url.QueryEscape(batchSpaceInput), capable))
	if !decided["batch"] || decided["unbatched"] {
		t.Fatalf("devalue decided %v, want true in the batch and false unbatched (edge-cacheable)", decided)
	}
}

// One call that would not be served here hands the WHOLE batch back as it came (`batch-partial`), its
// path and query untouched, whatever the other call answered; nothing of this service's is written.
// The call's own reason is counted. Every way a call is not served: a fallback from its compute, a
// compute error, its route's serve switch off (nothing is computed then), a refused origin (decided
// before any compute), and a procedure a batch does not serve.
func TestTRPCBatchPartialHandsBackTheWholeBatch(t *testing.T) {
	f := loadBatchFixture(t)
	target := twoCallTarget()
	cases := []struct {
		name, target, endpoint, reason string
		setup                          func(*Server) *bool
		headers                        map[string]string
	}{
		{name: "a fallback from one compute", target: target, endpoint: EndpointVotableTags, reason: "votable-tags-moderator",
			setup: func(s *Server) *bool {
				s.computeVotableTagsFn = func(context.Context, *http.Request) (*computed, error) {
					return nil, fallback.New("votable-tags-moderator")
				}
				return nil
			}},
		{name: "a compute error", target: target, endpoint: EndpointPlacementSpace, reason: HandbackReasonError,
			setup: func(s *Server) *bool {
				s.computePlacementSpaceFn = func(context.Context, *http.Request) (*computed, error) {
					return nil, errors.New("replica on fire")
				}
				return nil
			}},
		{name: "one route's serve switch off", target: target, endpoint: EndpointVotableTags, reason: "votable-tags-off",
			setup: func(s *Server) *bool {
				s.ServeVotableTags = false
				ran := false
				s.computePlacementSpaceFn = func(context.Context, *http.Request) (*computed, error) {
					ran = true
					return &computed{payload: []byte(`{"json":1}`)}, nil
				}
				return &ran
			}},
		{name: "a procedure a batch does not serve", endpoint: EndpointInfinite, reason: ReasonBatchProcedure,
			target: "/api/trpc/" + ProcedurePlacementSpace + "," + ProcedureInfinite + "?batch=1&input=" +
				url.QueryEscape(`{"0":`+batchSpaceInput+`,"1":{"json":{"limit":1}}}`),
			setup: func(*Server) *bool { return nil }},
		{name: "a refused origin", target: target, endpoint: "", reason: "origin",
			headers: map[string]string{"Origin": "https://elsewhere.example"},
			setup:   func(*Server) *bool { return nil }},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			s, reg, up, _ := batchTestServer(true, f.Superjson.Envelopes)
			ran := c.setup(s)
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, batchGet(c.target, c.headers))
			if w.Code != http.StatusTeapot || len(up.got()) != 1 || up.got()[0] != c.target {
				t.Fatalf("code %d proxied %v, want 418 and the batch as it came (%s)", w.Code, up.got(), c.target)
			}
			if w.Header().Get(ServedByHeader) != ServedByNode {
				t.Errorf("%s = %q, want node", ServedByHeader, w.Header().Get(ServedByHeader))
			}
			if batchMetric(t, reg, TRPCBatchHandedBack, ReasonBatchPartial) != 1 || batchMetric(t, reg, TRPCBatchServed, "") != 0 ||
				batchCallsMetric(t, reg, TRPCBatchHandedBack) != 2 {
				t.Errorf("batch metrics: partial %v served %v calls %v", batchMetric(t, reg, TRPCBatchHandedBack, ReasonBatchPartial),
					batchMetric(t, reg, TRPCBatchServed, ""), batchCallsMetric(t, reg, TRPCBatchHandedBack))
			}
			// Counted under the call that ended the batch. Both calls of the refused-origin case fail, and
			// the batch stops waiting at the first: either may be it (endpoint "").
			n := partialCallsMetric(t, reg, c.endpoint, c.reason)
			if c.endpoint == "" {
				n = partialCallsMetric(t, reg, EndpointPlacementSpace, c.reason) + partialCallsMetric(t, reg, EndpointVotableTags, c.reason)
			}
			if n < 1 || (c.endpoint != "" && n != 1) {
				t.Errorf("partial call {%s, %s} = %v, want 1", c.endpoint, c.reason, n)
			}
			for _, e := range []string{EndpointPlacementSpace, EndpointVotableTags} {
				if n := nodeCount(t, reg, "feed_go_requests_total", map[string]string{EndpointLabel: e, "mode": "serve", "outcome": "served"}); n != 0 {
					t.Errorf("%s counted served %v in a handed-back batch", e, n)
				}
			}
			if ran != nil && *ran {
				t.Error("a call was computed although another's switch was off")
			}
		})
	}
}

// The first call that will not be served cancels the others: a sibling still computing is not waited
// for, and its cancellation is not counted as a reason of its own.
func TestTRPCBatchPartialCancelsTheRest(t *testing.T) {
	f := loadBatchFixture(t)
	s, reg, up, _ := batchTestServer(true, f.Superjson.Envelopes)
	s.computePlacementSpaceFn = func(ctx context.Context, _ *http.Request) (*computed, error) {
		<-ctx.Done()
		return nil, ctx.Err()
	}
	s.computeVotableTagsFn = func(context.Context, *http.Request) (*computed, error) {
		return nil, fallback.New("votable-tags-banned")
	}
	done := make(chan struct{})
	w := httptest.NewRecorder()
	go func() {
		PublicMux(s).ServeHTTP(w, batchGet(twoCallTarget(), nil))
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the batch waited for a call it no longer needed")
	}
	if w.Code != http.StatusTeapot || len(up.got()) != 1 {
		t.Fatalf("code %d proxied %v", w.Code, up.got())
	}
	if partialCallsMetric(t, reg, EndpointVotableTags, "votable-tags-banned") != 1 || partialCallsMetric(t, reg, EndpointPlacementSpace, "canceled") != 0 {
		t.Fatal("partial calls not counted by the reason that ended the batch alone")
	}
}

// With FEED_GO_SERVE_TRPC_BATCH off (the default) the batch route computes nothing and hands every
// batch back as it came (`trpc-batch-off`); each procedure's own route answers a batched request
// exactly as before (its own compute sees the batch, and refuses it there: the `input-envelope`
// hand-back of the real computes, TestBatchOffHandedBackAsBefore).
func TestTRPCBatchOff(t *testing.T) {
	f := loadBatchFixture(t)
	s, reg, up, seen := batchTestServer(false, f.Superjson.Envelopes)
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, batchGet(twoCallTarget(), nil))
	if w.Code != http.StatusTeapot || len(up.got()) != 1 || up.got()[0] != twoCallTarget() {
		t.Fatalf("off: code %d proxied %v, want the batch handed back as it came", w.Code, up.got())
	}
	if _, ok := seen.Load(EndpointPlacementSpace); ok {
		t.Fatal("off: a call was computed")
	}
	if batchMetric(t, reg, TRPCBatchHandedBack, ReasonTRPCBatchOff) != 1 {
		t.Fatal("off: the hand-back not counted")
	}
	// The single route: its own compute takes the batched request as it came (not the batch route).
	one := "/api/trpc/" + ProcedurePlacementSpace + "?batch=1&input=" + url.QueryEscape(`{"0":`+batchSpaceInput+`}`)
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, batchGet(one, nil))
	got, ok := seen.Load(EndpointPlacementSpace)
	if !ok || !strings.Contains(got.(seenCall).query, "batch=1") {
		t.Fatalf("off: the route's own compute saw %+v, want the batched request as it came", got)
	}
	if batchMetric(t, reg, TRPCBatchServed, "") != 0 {
		t.Fatal("off: a batch was served")
	}
}

// With the switch on, a batch of one call on a batch-served procedure's own route is that batch: served
// as the app's one-element array (the measured batch framing of the call's answer).
func TestTRPCBatchOfOneOnTheRoute(t *testing.T) {
	f := loadBatchFixture(t)
	s, reg, up, seen := batchTestServer(true, f.Superjson.Envelopes)
	one := "/api/trpc/" + ProcedurePlacementSpace + "?batch=1&input=" + url.QueryEscape(`{"0":`+batchSpaceInput+`}`)
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, batchGet(one, nil))
	if w.Code != http.StatusOK || w.Body.String() != "["+f.Superjson.Unbatched[0]+"]" || len(up.got()) != 0 {
		t.Fatalf("batch of one: %d %s proxied %v", w.Code, w.Body.String(), up.got())
	}
	wantQuery := url.Values{"input": {batchSpaceInput}}.Encode()
	if got, _ := seen.Load(EndpointPlacementSpace); got.(seenCall).query != wantQuery {
		t.Fatalf("computed as %+v", got)
	}
	if batchMetric(t, reg, TRPCBatchServed, "") != 1 {
		t.Fatal("not counted as a served batch")
	}
	// image.getInfinite keeps its own batch of one (§14.13): not the batch route's.
	s.ServeInfinite = true
	s.computeInfiniteFn = func(context.Context, *http.Request) (*computed, error) {
		return nil, fallback.New("infinite-sentinel")
	}
	w = httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, batchGet("/api/trpc/"+ProcedureInfinite+"?batch=1&input="+url.QueryEscape(`{"0":{"json":{}}}`), nil))
	if v, _ := metricValue(t, reg, "feed_go_fallback_total", map[string]string{EndpointLabel: EndpointInfinite, "mode": "serve", "reason": "infinite-sentinel"}); v != 1 ||
		batchMetric(t, reg, TRPCBatchServed, "") != 1 || batchCallsMetric(t, reg, TRPCBatchHandedBack) != 0 {
		t.Fatalf("image.getInfinite's batch: its own compute's hand-back %v, want 1 and the batch route untouched", v)
	}
}

// A request outside the batch shape the app reads exactly as these calls, or wider than the app's cap,
// is handed back as it came (`batch-shape`) and nothing is computed.
func TestTRPCBatchOutsideTheShapeHandedBack(t *testing.T) {
	f := loadBatchFixture(t)
	two := `{"0":` + batchSpaceInput + `,"1":` + batchTagsInput + `}`
	path := "/api/trpc/" + ProcedurePlacementSpace + "," + ProcedureVotableTags
	q := func(pairs ...string) string {
		v := ""
		for i := 0; i+1 < len(pairs); i += 2 {
			if v != "" {
				v += "&"
			}
			v += pairs[i] + "=" + url.QueryEscape(pairs[i+1])
		}
		return path + "?" + v
	}
	wide := strings.Repeat(ProcedurePlacementSpace+",", MaxTRPCBatchCalls) + ProcedurePlacementSpace
	wideInput := map[string]json.RawMessage{}
	for i := 0; i <= MaxTRPCBatchCalls; i++ {
		wideInput[strconv.Itoa(i)] = json.RawMessage(batchSpaceInput)
	}
	wideJSON, _ := json.Marshal(wideInput)
	cases := []struct {
		name, method, target string
		headers              map[string]string
	}{
		{"batch=2", http.MethodGet, q("batch", "2", "input", two), nil},
		{"no batch pair", http.MethodGet, q("input", two), nil},
		{"two batch pairs", http.MethodGet, q("batch", "1", "batch", "1", "input", two), nil},
		{"a token pair", http.MethodGet, q("batch", "1", "input", two, "token", "k"), nil},
		{"another pair", http.MethodGet, q("batch", "1", "input", two, "x", "1"), nil},
		{"no input", http.MethodGet, q("batch", "1"), nil},
		{"an array input", http.MethodGet, q("batch", "1", "input", `[`+batchSpaceInput+`,`+batchTagsInput+`]`), nil},
		{"not JSON", http.MethodGet, q("batch", "1", "input", `{"0":`), nil},
		{"a missing call", http.MethodGet, q("batch", "1", "input", `{"0":`+batchSpaceInput+`}`), nil},
		{"a call out of range", http.MethodGet, q("batch", "1", "input", `{"0":`+batchSpaceInput+`,"2":`+batchTagsInput+`}`), nil},
		{"an extra call", http.MethodGet, q("batch", "1", "input", `{"0":`+batchSpaceInput+`,"1":`+batchTagsInput+`,"2":{}}`), nil},
		{"a raw semicolon", http.MethodGet, path + "?batch=1;x&input=" + url.QueryEscape(two), nil},
		{"trpc-accept jsonl", http.MethodGet, q("batch", "1", "input", two), map[string]string{"trpc-accept": "application/jsonl"}},
		{"Accept jsonl", http.MethodGet, q("batch", "1", "input", two), map[string]string{"Accept": "text/html, application/jsonl"}},
		{"form-data", http.MethodGet, q("batch", "1", "input", two), map[string]string{"Content-Type": "multipart/form-data; boundary=x"}},
		{"a POST", http.MethodPost, q("batch", "1", "input", two), map[string]string{"Content-Type": "application/json"}},
		{"wider than the app's cap", http.MethodGet, "/api/trpc/" + wide + "?batch=1&input=" + url.QueryEscape(string(wideJSON)), nil},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			s, reg, up, seen := batchTestServer(true, f.Superjson.Envelopes)
			h := map[string]string{"Origin": "https://site.example"}
			for k, v := range c.headers {
				h[k] = v
			}
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, methodRequest(c.method, c.target, nil, h))
			if w.Code != http.StatusTeapot || len(up.got()) != 1 || up.got()[0] != c.target {
				t.Fatalf("code %d proxied %v, want the request as it came", w.Code, up.got())
			}
			if batchMetric(t, reg, TRPCBatchHandedBack, ReasonBatchShape) != 1 {
				t.Fatalf("batch-shape %v, want 1", batchMetric(t, reg, TRPCBatchHandedBack, ReasonBatchShape))
			}
			if _, computedAny := seen.Load(EndpointPlacementSpace); computedAny {
				t.Fatal("a call was computed")
			}
		})
	}
	// Controls: the widest batch the app takes, and a JSON Content-Type, are computed and served.
	at := strings.Repeat(ProcedurePlacementSpace+",", MaxTRPCBatchCalls-1) + ProcedurePlacementSpace
	atInput := map[string]json.RawMessage{}
	for i := 0; i < MaxTRPCBatchCalls; i++ {
		atInput[strconv.Itoa(i)] = json.RawMessage(batchSpaceInput)
	}
	atJSON, _ := json.Marshal(atInput)
	for name, req := range map[string]*http.Request{
		"at the cap":        batchGet("/api/trpc/"+at+"?batch=1&input="+url.QueryEscape(string(atJSON)), nil),
		"JSON content type": batchGet(twoCallTarget(), map[string]string{"Content-Type": "application/json"}),
	} {
		s, _, up, _ := batchTestServer(true, f.Superjson.Envelopes)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, req)
		if w.Code != http.StatusOK || len(up.got()) != 0 {
			t.Errorf("control %s: %d proxied %v", name, w.Code, up.got())
		}
	}
}

// Only a comma list of this service's own tRPC procedures is a batch path; any other path under
// /api/trpc/ is still the mux's 404.
func TestTRPCBatchPath(t *testing.T) {
	for path, want := range map[string][]string{
		"/api/trpc/" + ProcedurePlacementSpace + "," + ProcedureVotableTags:    {ProcedurePlacementSpace, ProcedureVotableTags},
		"/api/trpc/" + ProcedurePlacementSpace:                                 {ProcedurePlacementSpace},
		"/api/trpc/" + ProcedureInfinite + "," + ProcedureInfinite:             {ProcedureInfinite, ProcedureInfinite},
		"/api/trpc/" + ProcedurePlacementSpace + ",model.getById":              nil,
		"/api/trpc/" + ProcedurePlacementSpace + ",":                           nil,
		"/api/trpc/," + ProcedurePlacementSpace:                                nil,
		"/api/trpc/":                                                           nil,
		"/api/trpc-go/" + ProcedurePlacementSpace + "," + ProcedureVotableTags: nil,
	} {
		got, ok := batchProcedures(path)
		if ok != (want != nil) || strings.Join(got, ",") != strings.Join(want, ",") {
			t.Errorf("batchProcedures(%q) = %v %v, want %v", path, got, ok, want)
		}
	}
	s, _, up, _ := batchTestServer(true, []string{`{"json":1}`, `{"json":2}`})
	for _, p := range []string{"/api/trpc/" + ProcedurePlacementSpace + ",model.getById?batch=1", "/api/trpc/model.getById?batch=1"} {
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, batchGet(p, nil))
		if w.Code != http.StatusNotFound {
			t.Errorf("%s: %d, want 404", p, w.Code)
		}
	}
	if len(up.got()) != 0 {
		t.Fatalf("an unrouted path was proxied: %v", up.got())
	}
}

// A batch that cannot be handed back (it carries X-Feed-Go-No-Handback, or a route of it is in
// FEED_GO_HANDBACK_OFF) and is not served is answered here with the hand-back-off 503, as a batch: one
// SERVICE_UNAVAILABLE element per call, each on its own path. Never proxied.
func TestTRPCBatchHandBackOff(t *testing.T) {
	for name, setup := range map[string]func(*Server, *http.Request){
		"no-handback header": func(_ *Server, r *http.Request) { r.Header.Set(NoHandbackHeader, "1") },
		"a route's hand-back off": func(s *Server, _ *http.Request) {
			s.HandBackOff = map[string]bool{EndpointVotableTags: true}
		},
	} {
		t.Run(name, func(t *testing.T) {
			s, _, up, _ := batchTestServer(true, []string{`{"json":1}`, `{"json":2}`})
			s.computeVotableTagsFn = func(context.Context, *http.Request) (*computed, error) {
				return nil, fallback.New("votable-tags-moderator")
			}
			r := batchGet(twoCallTarget(), nil)
			setup(s, r)
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, r)
			if w.Code != http.StatusServiceUnavailable || len(up.got()) != 0 || w.Header().Get(HandbackReasonHeader) != ReasonBatchPartial ||
				w.Header().Get(ServedByHeader) != ServedByGo {
				t.Fatalf("code %d proxied %v reason %q", w.Code, up.got(), w.Header().Get(HandbackReasonHeader))
			}
			var body []struct {
				Error struct {
					JSON struct {
						Data struct {
							Code string `json:"code"`
							Path string `json:"path"`
						} `json:"data"`
					} `json:"json"`
				} `json:"error"`
			}
			if err := json.Unmarshal(w.Body.Bytes(), &body); err != nil || len(body) != 2 ||
				body[0].Error.JSON.Data.Path != ProcedurePlacementSpace || body[1].Error.JSON.Data.Path != ProcedureVotableTags ||
				body[0].Error.JSON.Data.Code != "SERVICE_UNAVAILABLE" || body[1].Error.JSON.Data.Code != "SERVICE_UNAVAILABLE" {
				t.Fatalf("body %s (%v), want one SERVICE_UNAVAILABLE per call on its path", w.Body.String(), err)
			}
		})
	}
}

// Eval mode stubs a batch's hand-back as it stubs every route's (handBack), with the batch's reason.
func TestTRPCBatchEvalModeStub(t *testing.T) {
	s, _, _, _ := batchTestServer(true, []string{`{"json":1}`, `{"json":2}`})
	s.EvalMode = true
	fb := evalUpstreams(s)
	s.computeVotableTagsFn = func(context.Context, *http.Request) (*computed, error) {
		return nil, fallback.New("votable-tags-moderator")
	}
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, batchGet(twoCallTarget(), nil))
	assertStub(t, w, fb, ReasonBatchPartial)
}

// The caller limit counts each call of a batch as it would count it unbatched: one count per call, in
// that call's procedure's counters. A batch handed back takes back what its calls counted (the app counts
// them again), and a call the limit refuses hands the whole batch back (the app refuses it from the same
// counters), never this service's own 429.
func TestTRPCBatchCallerLimit(t *testing.T) {
	cases := trpcCases(t)
	remix, tags := cases["/api/trpc/"+ProcedureRemixCards], cases["/api/trpc/"+ProcedureVotableTags]
	batchReq := func() *http.Request {
		in := func(c handBackCase) string {
			u, _ := url.Parse(c.target)
			return u.Query().Get("input")
		}
		target := "/api/trpc/" + ProcedureRemixCards + "," + ProcedureVotableTags + "?batch=1&input=" +
			url.QueryEscape(`{"0":`+in(remix)+`,"1":`+in(tags)+`}`)
		r := handBackRequest(handBackCase{method: http.MethodGet, target: target}, map[string]string{"Origin": "https://site.example.test"})
		return r.WithContext(auth.WithResolved(r.Context(), clViewer, nil))
	}

	t.Run("one count per call", func(t *testing.T) {
		rd := testkit.NewRedis()
		s, fb, reg := callerLimitServer(t, rd, clFlag{"enforce", true})
		s.ServeTRPCBatch = true
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, batchReq())
		if w.Code != http.StatusOK || fb.calls != 0 {
			t.Fatalf("batch: %d (proxied %d), want served", w.Code, fb.calls)
		}
		if clCount(rd, clSessionMinute) != 2 || clCount(rd, clAccountMinute) != 2 {
			t.Fatalf("counters %d/%d, want 2 each (one per call)", clCount(rd, clSessionMinute), clCount(rd, clAccountMinute))
		}
		for _, e := range []string{EndpointRemixCards, EndpointVotableTags} {
			if clMetric(t, reg, e, "enforce", CallerLimitCounted) != 1 {
				t.Errorf("%s: counted %v, want 1", e, clMetric(t, reg, e, "enforce", CallerLimitCounted))
			}
		}
		// The control: the same two calls unbatched count the same.
		rd2 := testkit.NewRedis()
		s2, _, _ := callerLimitServer(t, rd2, clFlag{"enforce", true})
		for _, c := range []handBackCase{remix, tags} {
			PublicMux(s2).ServeHTTP(httptest.NewRecorder(), clRequest(c, clViewer, nil))
		}
		if clCount(rd2, clSessionMinute) != 2 {
			t.Fatalf("unbatched control counted %d, want 2", clCount(rd2, clSessionMinute))
		}
	})

	t.Run("a refused call hands the batch back", func(t *testing.T) {
		rd := testkit.NewRedis()
		s, fb, reg := callerLimitServer(t, rd, clFlag{"enforce", true})
		s.ServeTRPCBatch = true
		rd.SetStringTTL(clSessionTen, []byte("1500"), 20*time.Second)
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, batchReq())
		s.batchCalls.Wait()
		s.CallerLimit.Wait()
		if w.Code != http.StatusTeapot || fb.calls != 1 {
			t.Fatalf("over the limit: %d (proxied %d), want the batch handed back", w.Code, fb.calls)
		}
		if clCount(rd, clAccountMinute) != 0 {
			t.Fatalf("a refused batch left %d on the account", clCount(rd, clAccountMinute))
		}
		if batchMetric(t, reg, TRPCBatchHandedBack, ReasonBatchPartial) != 1 ||
			partialCallsMetric(t, reg, EndpointRemixCards, ReasonCallerRateLimited)+partialCallsMetric(t, reg, EndpointVotableTags, ReasonCallerRateLimited) < 1 {
			t.Fatal("the refusal not counted as the batch's reason")
		}
	})

	t.Run("a handed-back batch takes its counts back", func(t *testing.T) {
		rd := testkit.NewRedis()
		s, fb, reg := callerLimitServer(t, rd, clFlag{"enforce", true})
		s.ServeTRPCBatch = true
		resolved := make(chan struct{})
		s.computeRemixCardsFn = func(ctx context.Context, r *http.Request) (*computed, error) {
			if _, err := s.Resolver.Resolve(ctx, r); err != nil {
				return nil, err
			}
			close(resolved)
			return &computed{payload: []byte(`{"json":1}`)}, nil
		}
		s.computeVotableTagsFn = func(ctx context.Context, _ *http.Request) (*computed, error) {
			select {
			case <-resolved:
			case <-ctx.Done():
			}
			return nil, fallback.New("votable-tags-moderator")
		}
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, batchReq())
		s.batchCalls.Wait()
		s.CallerLimit.Wait()
		if w.Code != http.StatusTeapot || fb.calls != 1 {
			t.Fatalf("%d (proxied %d), want handed back", w.Code, fb.calls)
		}
		if clCount(rd, clAccountMinute) != 0 || clMetric(t, reg, EndpointRemixCards, "enforce", CallerLimitRefunded) != 1 {
			t.Fatalf("account %d refunded %v, want the counted call taken back", clCount(rd, clAccountMinute),
				clMetric(t, reg, EndpointRemixCards, "enforce", CallerLimitRefunded))
		}
	})
}

// Each batch metric's Help names every reason and outcome it is seeded with, so a reason added to the
// code cannot be missing from what a dashboard reader sees.
func TestTRPCBatchMetricHelpNamesItsLabels(t *testing.T) {
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	help := map[string]string{}
	for _, mf := range mfs {
		help[mf.GetName()] = mf.GetHelp()
	}
	want := map[string][]string{
		"feed_go_trpc_batch_total":               append([]string{TRPCBatchServed, TRPCBatchHandedBack}, TRPCBatchReasons...),
		"feed_go_trpc_batch_calls_total":         {TRPCBatchServed, TRPCBatchHandedBack},
		"feed_go_trpc_batch_duration_seconds":    {"outcome"},
		"feed_go_trpc_batch_partial_calls_total": {ReasonBatchPartial, ReasonBatchDeadline, ReasonBatchProcedure, "panic"},
		"feed_go_trpc_batch_slot_wait_total":     {SlotWaitAcquired, SlotWaitBulkhead},
	}
	for name, words := range want {
		h, ok := help[name]
		if !ok {
			t.Fatalf("%s not registered", name)
		}
		for _, w := range words {
			if !strings.Contains(h, w) {
				t.Errorf("%s Help does not name %q: %s", name, w, h)
			}
		}
	}
}

// The batch's metrics exist at 0 from construction: every outcome with its reasons, and each
// batch-served route with its serve switch's reason.
func TestTRPCBatchMetricsSeeded(t *testing.T) {
	m := NewMetrics(prometheus.NewRegistry())
	if n := testutil.CollectAndCount(m.TRPCBatch); n != 1+len(TRPCBatchReasons) {
		t.Fatalf("feed_go_trpc_batch_total has %d series, want %d", n, 1+len(TRPCBatchReasons))
	}
	if n := testutil.CollectAndCount(m.TRPCBatchCalls); n != 2 {
		t.Fatalf("feed_go_trpc_batch_calls_total has %d series, want 2", n)
	}
	if n := testutil.CollectAndCount(m.TRPCBatchPartialCalls); n != len(batchRoutes) {
		t.Fatalf("feed_go_trpc_batch_partial_calls_total has %d series, want one per batch route (%d)", n, len(batchRoutes))
	}
}

// The batch-served procedures are exactly the public tRPC routes whose handler is serveProcedure (a
// ledger: a route added to the batch without its own route serving it the same way, or dropped from it,
// fails here). Each serves through its procedureRoute: its own switch off is its `-off` hand-back.
func TestTRPCBatchRoutesAreTheirOwnRoutes(t *testing.T) {
	want := []string{ProcedureHomeBlock, ProcedureRemixCards, ProcedureRemixVisibility, ProcedureResourceSelect,
		ProcedureCommentSection, ProcedureUserCreator, ProcedureActiveSales, ProcedureStorylinePosts,
		ProcedureStickerPlacements, ProcedureVotableTags, ProcedureEngagedModels, ProcedureDonationGoal,
		ProcedurePlacementSpace, ProcedureCheckNotifications, ProcedureLiveNow, ProcedureSiteStatus, ProcedureBugLatest, ProcedureStickerCosmetics,
		ProcedureChatUnreadCount, ProcedureDismissedAnnouncements, ProcedureFreeStanding, ProcedureSearchHydration,
		ProcedureEntityCollaborators, ProcedureAuctions, ProcedureFollowedAnnouncements, ProcedureContestDetails, ProcedureAssociated}
	if len(batchRoutes) != len(want) {
		t.Fatalf("%d batch routes, want %d", len(batchRoutes), len(want))
	}
	s := &Server{}
	for _, p := range want {
		rt, ok := s.batchRoute(p)
		if !ok {
			t.Fatalf("%s is not a batch route", p)
		}
		c := handBackCases["/api/trpc/"+p]
		if rt.endpoint != c.endpoint || fallback.Reason(rt.off) != c.reason {
			t.Errorf("%s: route {%s, %s}, want its own route's {%s, %s}", p, rt.endpoint, fallback.Reason(rt.off), c.endpoint, c.reason)
		}
	}
}

// A batch's calls compute in parallel, never more than MaxTRPCBatchParallel at once (each holds a serve
// slot shared by every route), and all of them are served.
func TestTRPCBatchParallelismIsBounded(t *testing.T) {
	const n = 9
	var running, peak atomic.Int32
	s, _, up, _ := batchTestServer(true, []string{`{"json":1}`, `{"json":2}`})
	s.MaxInFlight = n
	s.computePlacementSpaceFn = func(context.Context, *http.Request) (*computed, error) {
		now := running.Add(1)
		for {
			p := peak.Load()
			if now <= p || peak.CompareAndSwap(p, now) {
				break
			}
		}
		time.Sleep(20 * time.Millisecond)
		running.Add(-1)
		return &computed{payload: []byte(`{"json":1}`)}, nil
	}
	input := map[string]json.RawMessage{}
	for i := range n {
		input[strconv.Itoa(i)] = json.RawMessage(batchSpaceInput)
	}
	in, _ := json.Marshal(input)
	target := "/api/trpc/" + strings.TrimSuffix(strings.Repeat(ProcedurePlacementSpace+",", n), ",") + "?batch=1&input=" + url.QueryEscape(string(in))
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, batchGet(target, nil))
	if w.Code != http.StatusOK || len(up.got()) != 0 || strings.Count(w.Body.String(), `{"result":`) != n {
		t.Fatalf("%d proxied %v body %s", w.Code, up.got(), w.Body.String())
	}
	if p := peak.Load(); p < 2 || p > MaxTRPCBatchParallel {
		t.Fatalf("peak %d calls at once, want 2..%d", p, MaxTRPCBatchParallel)
	}
}

// The batch has one deadline, the request budget (an unbatched call's): a call that never returns (it
// ignores its context) and a batch wider than one wave of slow calls are each handed back whole when it
// passes (`batch-deadline`, counted under the calls still running), and the calls still running are
// cancelled. Asserted on the outcome; the wall-clock bound is only a sanity check, far above the
// deadline and far below the hanging call's own sleep, the same in both cases.
func TestTRPCBatchDeadline(t *testing.T) {
	const (
		budget = 150 * time.Millisecond
		hang   = 5 * time.Second
		sanity = 2 * time.Second
	)
	t.Run("a call that hangs", func(t *testing.T) {
		release := make(chan struct{})
		var cancelled atomic.Bool
		s, reg, up, _ := batchTestServer(true, []string{`{"json":1}`, `{"json":2}`})
		s.RequestBudget = budget
		s.computePlacementSpaceFn = func(ctx context.Context, _ *http.Request) (*computed, error) {
			select { // ignores its context, as a stuck store call would
			case <-release:
			case <-time.After(hang):
			}
			cancelled.Store(ctx.Err() != nil)
			return &computed{payload: []byte(`{"json":1}`)}, nil
		}
		began := time.Now()
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, batchGet(twoCallTarget(), nil))
		took := time.Since(began)
		close(release)
		s.batchCalls.Wait()
		if w.Code != http.StatusTeapot || len(up.got()) != 1 {
			t.Fatalf("code %d proxied %v, want the batch handed back", w.Code, up.got())
		}
		if batchMetric(t, reg, TRPCBatchHandedBack, ReasonBatchDeadline) != 1 || partialCallsMetric(t, reg, EndpointPlacementSpace, ReasonBatchDeadline) != 1 ||
			batchMetric(t, reg, TRPCBatchHandedBack, ReasonBatchPartial) != 0 {
			t.Fatal("not handed back as batch-deadline under the hanging call")
		}
		if !cancelled.Load() {
			t.Fatal("the hanging call's context was not cancelled")
		}
		if took > sanity {
			t.Fatalf("handed back after %v: the batch waited for the hanging call", took)
		}
	})
	t.Run("more waves than fit in the deadline", func(t *testing.T) {
		// Three waves of calls each taking 2/5 of the budget: the deadline lands in the third, and a
		// first-wave call has 3/5 of the budget to spare, so its own budget never ends it first.
		const n = 2*MaxTRPCBatchParallel + 1
		const waveBudget = 2 * budget
		var cancelled atomic.Int32
		s, reg, up, _ := batchTestServer(true, []string{`{"json":1}`, `{"json":2}`})
		s.RequestBudget = waveBudget
		s.MaxInFlight = 2 * n
		s.computePlacementSpaceFn = func(ctx context.Context, _ *http.Request) (*computed, error) {
			time.Sleep(waveBudget * 2 / 5) // each call alone fits its budget; three waves do not
			if ctx.Err() != nil {
				cancelled.Add(1)
			}
			return &computed{payload: []byte(`{"json":1}`)}, nil
		}
		input := map[string]json.RawMessage{}
		for i := range n {
			input[strconv.Itoa(i)] = json.RawMessage(batchSpaceInput)
		}
		in, _ := json.Marshal(input)
		target := "/api/trpc/" + strings.TrimSuffix(strings.Repeat(ProcedurePlacementSpace+",", n), ",") + "?batch=1&input=" + url.QueryEscape(string(in))
		began := time.Now()
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, batchGet(target, nil))
		took := time.Since(began)
		s.batchCalls.Wait()
		if w.Code != http.StatusTeapot || len(up.got()) != 1 {
			t.Fatalf("code %d proxied %v, want the batch handed back", w.Code, up.got())
		}
		if batchMetric(t, reg, TRPCBatchHandedBack, ReasonBatchDeadline) != 1 || partialCallsMetric(t, reg, EndpointPlacementSpace, ReasonBatchDeadline) < 1 {
			t.Fatal("not handed back as batch-deadline under the calls still running")
		}
		if cancelled.Load() < 1 {
			t.Fatal("no call still running at the deadline was cancelled")
		}
		if took > sanity {
			t.Fatalf("handed back after %v", took)
		}
	})
}

// A batch call that finds every serve slot taken waits up to TRPCBatchSlotWait for one before it is the
// `bulkhead` fallback (which hands its whole batch back); an unbatched call never waits.
func TestTRPCBatchSlotWait(t *testing.T) {
	t.Run("a slot freed within the wait: served", func(t *testing.T) {
		s, reg, up, _ := batchTestServer(true, []string{`{"json":1}`, `{"json":2}`})
		s.MaxInFlight = 2
		s.inFlight.Store(2) // the pod is full
		go func() {
			time.Sleep(TRPCBatchSlotWait / 3)
			s.releaseServe()
			s.releaseServe()
		}()
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, batchGet(twoCallTarget(), nil))
		if w.Code != http.StatusOK || len(up.got()) != 0 {
			t.Fatalf("code %d proxied %v, want served once a slot freed", w.Code, up.got())
		}
		got := nodeCount(t, reg, "feed_go_trpc_batch_slot_wait_total", map[string]string{EndpointLabel: EndpointPlacementSpace, "outcome": SlotWaitAcquired}) +
			nodeCount(t, reg, "feed_go_trpc_batch_slot_wait_total", map[string]string{EndpointLabel: EndpointVotableTags, "outcome": SlotWaitAcquired})
		if got != 2 {
			t.Fatalf("acquired after a wait %v, want 2", got)
		}
	})
	t.Run("none freed: bulkhead after the wait, the batch handed back", func(t *testing.T) {
		s, reg, up, _ := batchTestServer(true, []string{`{"json":1}`, `{"json":2}`})
		s.MaxInFlight = 1
		s.inFlight.Store(1)
		began := time.Now()
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, batchGet(twoCallTarget(), nil))
		if took := time.Since(began); w.Code != http.StatusTeapot || len(up.got()) != 1 || took < TRPCBatchSlotWait {
			t.Fatalf("code %d proxied %v after %v, want handed back after waiting %v", w.Code, up.got(), took, TRPCBatchSlotWait)
		}
		if partialCallsMetric(t, reg, EndpointPlacementSpace, "bulkhead")+partialCallsMetric(t, reg, EndpointVotableTags, "bulkhead") < 1 {
			t.Fatal("not counted as bulkhead")
		}
	})
	t.Run("an unbatched call never waits", func(t *testing.T) {
		s, reg, up, _ := batchTestServer(true, []string{`{"json":1}`, `{"json":2}`})
		s.MaxInFlight = 1
		s.inFlight.Store(1)
		began := time.Now()
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, batchGet("/api/trpc/"+ProcedurePlacementSpace+"?input="+url.QueryEscape(batchSpaceInput), nil))
		if took := time.Since(began); w.Code != http.StatusTeapot || len(up.got()) != 1 || took >= 15*time.Millisecond {
			t.Fatalf("code %d proxied %v after %v, want the bulkhead hand-back at once", w.Code, up.got(), took)
		}
		if v, _ := metricValue(t, reg, "feed_go_trpc_batch_slot_wait_total", map[string]string{EndpointLabel: EndpointPlacementSpace, "outcome": SlotWaitBulkhead}); v != 0 {
			t.Fatal("an unbatched call waited")
		}
	})
}

// A panic in a batch call outside its compute (which recovers its own) is that call's `panic` fallback,
// counted: the batch is handed back and the process lives on.
func TestTRPCBatchCallPanicIsAHandBack(t *testing.T) {
	s, reg, up, _ := batchTestServer(true, []string{`{"json":1}`, `{"json":2}`})
	s.batchCallHook = func(procedure string) {
		if procedure == ProcedureVotableTags {
			panic("boom")
		}
	}
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, batchGet(twoCallTarget(), nil))
	s.batchCalls.Wait()
	if w.Code != http.StatusTeapot || len(up.got()) != 1 {
		t.Fatalf("code %d proxied %v, want handed back", w.Code, up.got())
	}
	if partialCallsMetric(t, reg, EndpointVotableTags, "panic") != 1 || nodeCount(t, reg, "feed_go_panics_total", map[string]string{"where": EndpointTRPCBatch}) != 1 {
		t.Fatal("the panic not counted")
	}
}

// Each served batch call counts in its own route's families as it would unbatched: its entry
// (feed_go_trpc_entry_total, once per call on the multi-procedure route; once on a route's own path,
// where the route counted the request) and its own duration (feed_go_request_duration_seconds).
func TestTRPCBatchCallsCountOnTheirRoutes(t *testing.T) {
	s, reg, _, _ := batchTestServer(true, []string{`{"json":1}`, `{"json":2}`})
	PublicMux(s).ServeHTTP(httptest.NewRecorder(), batchGet(twoCallTarget(), nil))
	one := "/api/trpc/" + ProcedurePlacementSpace + "?batch=1&input=" + url.QueryEscape(`{"0":`+batchSpaceInput+`}`)
	PublicMux(s).ServeHTTP(httptest.NewRecorder(), batchGet(one, map[string]string{"X-Replaced-Path": "/api/trpc-go/" + ProcedurePlacementSpace}))
	entry := func(e, via string) float64 {
		return nodeCount(t, reg, "feed_go_trpc_entry_total", map[string]string{EndpointLabel: e, "entry": via, "session": TRPCEntrySessionNone})
	}
	if entry(EndpointPlacementSpace, TRPCEntryNodePath) != 1 || entry(EndpointVotableTags, TRPCEntryNodePath) != 1 || entry(EndpointPlacementSpace, TRPCEntryTRPCGo) != 1 {
		t.Fatalf("entries: space node %v, tags node %v, space trpc-go %v; want 1 each",
			entry(EndpointPlacementSpace, TRPCEntryNodePath), entry(EndpointVotableTags, TRPCEntryNodePath), entry(EndpointPlacementSpace, TRPCEntryTRPCGo))
	}
	dur := func(e string) float64 {
		v, _ := metricValue(t, reg, "feed_go_request_duration_seconds", map[string]string{EndpointLabel: e, "mode": "serve", "outcome": "served"})
		return v
	}
	if dur(EndpointPlacementSpace) != 2 || dur(EndpointVotableTags) != 1 {
		t.Fatalf("durations observed: space %v tags %v, want 2 and 1", dur(EndpointPlacementSpace), dur(EndpointVotableTags))
	}
}
