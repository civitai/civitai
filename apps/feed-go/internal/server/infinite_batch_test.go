package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"sync"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/feed"
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/trpc"
)

// Measured 2026-12-02 on the public route: the app's unbatched answer to
// {"json":{"limit":1,"postId":2147483000}} and its batch answer to {"0":<the same envelope>}.
const (
	batchEnvelope  = `{"json":{"items":[],"nextCursor":null},"meta":{"values":{"nextCursor":["undefined"]},"v":1}}`
	nodeUnbatched  = `{"result":{"data":{"json":{"items":[],"nextCursor":null},"meta":{"values":{"nextCursor":["undefined"]},"v":1}}}}`
	nodeBatchOfOne = `[{"result":{"data":{"json":{"items":[],"nextCursor":null},"meta":{"values":{"nextCursor":["undefined"]},"v":1}}}}]`
	batchCall      = `{"json":{"limit":1,"postId":2147483000}}`
	batchPath      = "/api/trpc/image.getInfinite"
)

// batchTarget is the route's URL with query pairs (each value query-escaped).
func batchTarget(pairs ...string) string {
	v := ""
	for i := 0; i+1 < len(pairs); i += 2 {
		if v != "" {
			v += "&"
		}
		v += pairs[i] + "=" + url.QueryEscape(pairs[i+1])
	}
	return batchPath + "?" + v
}

// urlRecorder is a hand-back target that records each request's URL.
type urlRecorder struct {
	mu   sync.Mutex
	urls []string
}

func (p *urlRecorder) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	p.mu.Lock()
	p.urls = append(p.urls, r.URL.String())
	p.mu.Unlock()
	w.WriteHeader(http.StatusTeapot)
}

// batchServer is a server serving image.getInfinite with the batch switch set as on, its compute fn.
func batchServer(on bool, fn func(context.Context, *http.Request) (*computed, error)) (*Server, *prometheus.Registry, *urlRecorder) {
	reg := prometheus.NewRegistry()
	up := &urlRecorder{}
	s := &Server{
		Metrics: NewMetrics(reg), Log: quietLog(), AllowedOrigins: allowed, Fallback: up,
		ServeInfinite: true, InfiniteServeBatch: on, Infinite: &feed.InfiniteDeps{},
	}
	s.computeInfiniteFn = fn
	return s, reg, up
}

var siteOrigin = map[string]string{"Origin": "https://site.example"}

// The app's batch body is its unbatched body inside `[` `]` (an invariant of the two measured
// answers, pinned so the literal below cannot drift from what was measured).
func TestBatchMeasuredBodiesAgree(t *testing.T) {
	if nodeBatchOfOne != "["+nodeUnbatched+"]" || nodeUnbatched != `{"result":{"data":`+batchEnvelope+`}}` {
		t.Fatal("the measured batch, unbatched and envelope literals disagree")
	}
}

// With FEED_GO_INFINITE_SERVE_BATCH on, a batch of one call is computed as the unbatched call (its
// input the call's envelope, no `batch` pair) and, served, written as the app writes it: the measured
// body byte for byte, 200, the app's private Cache-Control whatever the call's own cache policy (a
// signed-out page here, which unbatched is public), tRPC's Vary and the next.config.mjs headers.
// Nothing is proxied; it counts as served.
func TestBatchOfOneServed(t *testing.T) {
	for _, ttl := range []*trpc.CacheTTL{&trpc.SignedOutTTL, nil} {
		var seen *http.Request
		s, reg, up := batchServer(true, func(_ context.Context, r *http.Request) (*computed, error) {
			seen = r
			return &computed{payload: []byte(batchEnvelope), ttl: ttl, trivial: true}, nil
		})
		w := httptest.NewRecorder()
		s.ServeInfiniteHTTP(w, methodRequest(http.MethodGet, batchTarget("batch", "1", "input", `{"0":`+batchCall+`}`), nil, siteOrigin))
		checkAnswer(t, "batch of one", w, http.StatusOK, map[string]string{
			"content-type":    "application/json",
			"cache-control":   privateCC,
			"vary":            "trpc-accept, accept",
			"x-frame-options": "DENY",
		}, nodeBatchOfOne)
		if seen == nil {
			t.Fatal("the call was not computed")
		}
		if q := seen.URL.Query(); len(q) != 1 || q.Get("input") != batchCall {
			t.Errorf("computed as %q, want only input=%s", seen.URL.RawQuery, batchCall)
		}
		if len(up.urls) != 0 || infiniteServeCount(t, reg, "served_empty") != 1 || infiniteServeFallbacks(t, reg, "input-envelope") != 0 {
			t.Errorf("proxied %v, served_empty %v, input-envelope %v; want none, 1, 0", up.urls,
				infiniteServeCount(t, reg, "served_empty"), infiniteServeFallbacks(t, reg, "input-envelope"))
		}
	}
	// The unbatched request is written as before (the batch writer is the batch's alone).
	s, _, _ := batchServer(true, func(context.Context, *http.Request) (*computed, error) {
		return &computed{payload: []byte(batchEnvelope), ttl: &trpc.SignedOutTTL}, nil
	})
	w := httptest.NewRecorder()
	s.ServeInfiniteHTTP(w, methodRequest(http.MethodGet, batchTarget("input", batchCall), nil, siteOrigin))
	if w.Code != http.StatusOK || w.Body.String() != nodeUnbatched || w.Header().Get("Cache-Control") != "public, max-age=60, s-maxage=60, stale-while-revalidate=30" {
		t.Errorf("unbatched: %d %s %q", w.Code, w.Body.String(), w.Header().Get("Cache-Control"))
	}
}

// Off (the default), every batch is the `input-envelope` hand-back of the real compute (its envelope
// parse refuses a batch), proxied as it came.
func TestBatchOffHandedBackAsBefore(t *testing.T) {
	s, reg, up := batchServer(false, nil)
	target := batchTarget("batch", "1", "input", `{"0":`+batchCall+`}`)
	w := httptest.NewRecorder()
	s.ServeInfiniteHTTP(w, methodRequest(http.MethodGet, target, nil, siteOrigin))
	if w.Code != http.StatusTeapot || len(up.urls) != 1 || up.urls[0] != target || infiniteServeFallbacks(t, reg, "input-envelope") != 1 {
		t.Fatalf("off: code %d proxied %v envelope %v", w.Code, up.urls, infiniteServeFallbacks(t, reg, "input-envelope"))
	}
}

// A batch outside the shape the app reads as call "0" alone, or whose answer is not written here as
// the app writes it, is not taken: the real compute refuses it as before (the `input-envelope`
// hand-back for a GET; a POST is `method`, a `token` pair the request policy's), proxied as it came.
func TestBatchOutsideTheShapeHandedBack(t *testing.T) {
	call := `{"0":` + batchCall + `}`
	jsonCT := map[string]string{"Origin": "https://site.example", "Content-Type": "application/json"}
	const envelope = "input-envelope"
	for _, c := range []struct {
		name    string
		method  string
		target  string
		headers map[string]string
		devalue bool
		reason  string // "" = not checked (another step's)
	}{
		{"batch=2", http.MethodGet, batchTarget("batch", "2", "input", call), siteOrigin, false, envelope},
		{"batch=true", http.MethodGet, batchTarget("batch", "true", "input", call), siteOrigin, false, envelope},
		{"two batch pairs", http.MethodGet, batchTarget("batch", "1", "batch", "1", "input", call), siteOrigin, false, envelope},
		{"two input pairs", http.MethodGet, batchTarget("batch", "1", "input", call, "input", call), siteOrigin, false, envelope},
		{"a token pair", http.MethodGet, batchTarget("batch", "1", "input", call, "token", "k"), siteOrigin, false, ""},
		{"another pair", http.MethodGet, batchTarget("batch", "1", "input", call, "x", "1"), siteOrigin, false, envelope},
		{"no input", http.MethodGet, batchTarget("batch", "1"), siteOrigin, false, envelope},
		{"an array input", http.MethodGet, batchTarget("batch", "1", "input", `[`+batchCall+`]`), siteOrigin, false, envelope},
		{"a null input", http.MethodGet, batchTarget("batch", "1", "input", `null`), siteOrigin, false, envelope},
		{"not JSON", http.MethodGet, batchTarget("batch", "1", "input", `{"0":`), siteOrigin, false, envelope},
		{"no call 0", http.MethodGet, batchTarget("batch", "1", "input", `{"1":`+batchCall+`}`), siteOrigin, false, envelope},
		{"a second call", http.MethodGet, batchTarget("batch", "1", "input", `{"0":`+batchCall+`,"1":`+batchCall+`}`), siteOrigin, false, envelope},
		{"a raw semicolon", http.MethodGet, batchPath + "?batch=1;x&input=" + url.QueryEscape(call), siteOrigin, false, envelope},
		{"trpc-accept jsonl", http.MethodGet, batchTarget("batch", "1", "input", call), map[string]string{"Origin": "https://site.example", "trpc-accept": "application/jsonl"}, false, envelope},
		{"trpc-accept json", http.MethodGet, batchTarget("batch", "1", "input", call), map[string]string{"Origin": "https://site.example", "trpc-accept": "application/json"}, false, envelope},
		{"Accept jsonl", http.MethodGet, batchTarget("batch", "1", "input", call), map[string]string{"Origin": "https://site.example", "Accept": "text/html, application/jsonl"}, false, envelope},
		// Node reads header bytes as latin1 and JS trim() drops U+00A0: a stream to the app.
		{"Accept jsonl with a raw 0xA0", http.MethodGet, batchTarget("batch", "1", "input", call), map[string]string{"Origin": "https://site.example", "Accept": "application/jsonl\xa0"}, false, envelope},
		{"Accept with any byte past ASCII", http.MethodGet, batchTarget("batch", "1", "input", call), map[string]string{"Origin": "https://site.example", "Accept": "application/json, text/\xe9"}, false, envelope},
		{"form-data", http.MethodGet, batchTarget("batch", "1", "input", call), map[string]string{"Origin": "https://site.example", "Content-Type": "multipart/form-data; boundary=x"}, false, envelope},
		{"a POST", http.MethodPost, batchTarget("batch", "1", "input", call), jsonCT, false, "method"},
		{"a devalue-capable caller", http.MethodGet, batchTarget("batch", "1", "input", call),
			map[string]string{"Origin": "https://site.example", "x-client": "web", "x-client-version": "5.0.2080"}, true, envelope},
	} {
		s, reg, up := batchServer(true, nil) // the real compute: it refuses a batch at its envelope parse
		s.WriteDevalue = c.devalue
		w := httptest.NewRecorder()
		s.ServeInfiniteHTTP(w, methodRequest(c.method, c.target, nil, c.headers))
		if w.Code != http.StatusTeapot || len(up.urls) != 1 || up.urls[0] != c.target {
			t.Errorf("%s: code %d proxied %v, want 418 and the request as it came", c.name, w.Code, up.urls)
		}
		if c.reason != "" && infiniteServeFallbacks(t, reg, c.reason) != 1 {
			t.Errorf("%s: %s %v, want 1", c.name, c.reason, infiniteServeFallbacks(t, reg, c.reason))
		}
		if n := infiniteServeCount(t, reg, "served") + infiniteServeCount(t, reg, "served_empty"); n != 0 {
			t.Errorf("%s: counted served %v", c.name, n)
		}
	}
	// Controls: the same request with an accepted Accept or a JSON Content-Type is computed.
	for name, h := range map[string]map[string]string{
		"Accept json":       {"Origin": "https://site.example", "Accept": "application/json"},
		"JSON content type": jsonCT,
	} {
		computedOnce := false
		s, _, up := batchServer(true, func(context.Context, *http.Request) (*computed, error) {
			computedOnce = true
			return &computed{payload: []byte(batchEnvelope)}, nil
		})
		w := httptest.NewRecorder()
		s.ServeInfiniteHTTP(w, methodRequest(http.MethodGet, batchTarget("batch", "1", "input", call), nil, h))
		if !computedOnce || w.Code != http.StatusOK || w.Body.String() != nodeBatchOfOne || len(up.urls) != 0 {
			t.Errorf("control %s: computed %v code %d body %s proxied %v", name, computedOnce, w.Code, w.Body.String(), up.urls)
		}
	}
}

// A batch call that is not served (a fallback, or an error this service answers unbatched with its
// switch on: the feed refusal's 400, the origin's 401) is handed back as the request came, under the
// call's own reason: no unbatched envelope is written to a batch caller.
func TestBatchNotServedHandedBackAsItCame(t *testing.T) {
	refused := nodeanswer.Wrap(fallback.New("feed-offset>20000"), nodeanswer.Answer{Kind: nodeanswer.InfiniteFeedRefused,
		Status: http.StatusBadRequest, TRPCCode: "BAD_REQUEST", TRPCMessage: "x"})
	target := batchTarget("batch", "1", "input", `{"0":`+batchCall+`}`)
	for _, c := range []struct {
		name    string
		err     error
		headers map[string]string
		reason  string
	}{
		{"a fallback", fallback.New("input-unknown-key"), siteOrigin, "input-unknown-key"},
		{"the feed refusal", refused, siteOrigin, "feed-offset>20000"},
		{"a foreign origin", nil, map[string]string{"Origin": "https://elsewhere.example"}, "origin"},
		{"a failed feed call", marked503(), siteOrigin, "feed-unavailable"},
	} {
		s, reg, up := batchServer(true, func(context.Context, *http.Request) (*computed, error) { return nil, c.err })
		s.InfiniteAnswerFeedRefused, s.TRPCAnswerOrigin, s.AnswerInfiniteFeedUnavailable = true, true, true
		w := httptest.NewRecorder()
		s.ServeInfiniteHTTP(w, methodRequest(http.MethodGet, target, nil, c.headers))
		if w.Code != http.StatusTeapot || len(up.urls) != 1 || up.urls[0] != target {
			t.Errorf("%s: code %d proxied %v, want 418 and the batch as it came", c.name, w.Code, up.urls)
		}
		if got := infiniteServeFallbacks(t, reg, c.reason); got != 1 {
			t.Errorf("%s: fallback %s counted %v, want 1", c.name, c.reason, got)
		}
		if infiniteServeCount(t, reg, OutcomeFixedAnswer) != 0 || feedUnavailableOutcome(t, reg, EndpointInfinite) != 0 {
			t.Errorf("%s: counted as a fixed answer or a feed 503", c.name)
		}
	}
	// Controls: the same unbatched call's refusal and failed feed call are written here with their
	// switches on.
	for _, c := range []struct {
		err    error
		status int
	}{{refused, http.StatusBadRequest}, {marked503(), http.StatusServiceUnavailable}} {
		s, _, up := batchServer(true, func(context.Context, *http.Request) (*computed, error) { return nil, c.err })
		s.InfiniteAnswerFeedRefused, s.AnswerInfiniteFeedUnavailable = true, true
		w := httptest.NewRecorder()
		s.ServeInfiniteHTTP(w, methodRequest(http.MethodGet, batchTarget("input", batchCall), nil, siteOrigin))
		if w.Code != c.status || len(up.urls) != 0 {
			t.Errorf("unbatched %v: code %d proxied %v, want %d written here", c.err, w.Code, up.urls, c.status)
		}
	}
}

// A batch is not eval-captured, served or handed back: a corpus request holds one unbatched input,
// which replays as neither. Control: the same call unbatched is captured.
func TestBatchNotEvalCaptured(t *testing.T) {
	for _, c := range []struct {
		name   string
		target string
		err    error
		want   int
	}{
		{"a served batch", batchTarget("batch", "1", "input", `{"0":`+batchCall+`}`), nil, 0},
		{"a handed-back batch", batchTarget("batch", "1", "input", `{"0":`+batchCall+`}`), fallback.New("input-unknown-key"), 0},
		{"the call unbatched", batchTarget("input", batchCall), nil, 1},
	} {
		s, _, _ := batchServer(true, func(context.Context, *http.Request) (*computed, error) {
			if c.err != nil {
				return nil, c.err
			}
			return &computed{payload: []byte(batchEnvelope)}, nil
		})
		rec := &fakeRecorder{}
		s.EvalCapture = &EvalCapture{Recorder: rec, ServeRate: 1, Queue: make(chan struct{}, 2), Random: func() float64 { return 0 }}
		s.ServeInfiniteHTTP(httptest.NewRecorder(), methodRequest(http.MethodGet, c.target, nil, siteOrigin))
		s.shadows.Wait()
		if got := len(rec.got()); got != c.want {
			t.Errorf("%s: %d captures, want %d", c.name, got, c.want)
		}
	}
}
