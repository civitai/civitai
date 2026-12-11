package server

import (
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
	"go.opentelemetry.io/otel/attribute"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"

	"github.com/civitai/civitai/apps/feed-go/internal/profanity"
	"github.com/civitai/civitai/apps/feed-go/internal/sitesearch"
)

// passthroughSwitch is the Node app's `site-search-passthrough` flag as SearchDeps.Passthrough reads it.
type passthroughSwitch bool

func (p passthroughSwitch) On() bool { return bool(p) }

// With the Node app's passthrough flag read on, the public route answers a request Node passes through
// with the backend's bytes exactly (whitespace and an invalid UTF-8 byte included, as Node's res.end
// sends them); read off, or not read at all, the same answer is checked in full and handed to Node.
func TestServeSearchFollowsNodePassthrough(t *testing.T) {
	raw := " {\"hits\":[{\"id\":1,\"name\":\"\xff\"}],\"query\":\"t\"}\n"
	for _, c := range []struct {
		name   string
		sw     interface{ On() bool }
		served bool
	}{
		{"flag on", passthroughSwitch(true), true},
		{"flag off", passthroughSwitch(false), false},
		{"flag not read", nil, false},
	} {
		reg := prometheus.NewRegistry()
		s, up, _, node := searchServer(t, reg, true)
		up.res = &sitesearch.Response{Status: 200, Body: []byte(raw)}
		s.Search.Passthrough = c.sw
		w := httptest.NewRecorder()
		PublicMux(s).ServeHTTP(w, searchRequest(searchToolsPath, searchToolsBody, nil))
		if c.served {
			if w.Code != http.StatusOK || node.calls != 0 || w.Body.String() != raw || w.Header().Get(ServedByHeader) != ServedByGo {
				t.Errorf("%s: code %d node %d body %q, want 200 with the backend's bytes", c.name, w.Code, node.calls, w.Body.String())
			}
			continue
		}
		if w.Code != http.StatusTeapot || node.calls != 1 || fallbackCount(t, reg, "search-upstream-shape") != 1 {
			t.Errorf("%s: code %d node %d, want handed back under search-upstream-shape", c.name, w.Code, node.calls)
		}
	}
}

// A sampled served request records the route's own phases in its trace: `search profanity` (on the
// SFW site), `search validate`, `search shape` and `search write` (with the answer's size), each a
// child of the request span. The names are literals: they are what a trace query reads.
func TestServeSearchRecordsPhaseSpans(t *testing.T) {
	data, err := profanity.Shipped()
	if err != nil {
		t.Fatal(err)
	}
	reg := prometheus.NewRegistry()
	s, _, _, _ := searchServer(t, reg, true)
	s.SearchProfanity = &profanity.Checker{Data: data, Verdicts: profanity.NewMetrics(reg),
		Redis: searchRows{
			profanity.KeyPrefix + profanity.TypeBenign:  `{"type":"ProfanityBenignWord","data":[]}`,
			profanity.KeyPrefix + profanity.TypeBlocked: `{"type":"ProfanityWord","data":[]}`,
		}}
	rec := tracetest.NewSpanRecorder()
	tp := sdktrace.NewTracerProvider(sdktrace.WithSampler(sdktrace.AlwaysSample()), sdktrace.WithSpanProcessor(rec))
	s.Tracer = tp.Tracer("test")

	r := searchRequest(searchToolsPath, `{"q":"cat"}`, nil)
	r.Host = "green.example.test"
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("code %d, want served", w.Code)
	}
	roots := endedNamed(rec, "serve site-search")
	if len(roots) != 1 {
		t.Fatalf("%d request spans; spans: %v", len(roots), spanNames(rec))
	}
	root := roots[0].SpanContext().SpanID()
	for _, name := range []string{"search profanity", "search validate", "search shape", "search write"} {
		sp := endedNamed(rec, name)
		if len(sp) != 1 || sp[0].Parent().SpanID() != root {
			t.Fatalf("%q: %d spans, want one child of the request span; spans: %v", name, len(sp), spanNames(rec))
		}
	}
	write := endedNamed(rec, "search write")[0]
	var size int64 = -1
	for _, kv := range write.Attributes() {
		if kv.Key == attribute.Key("feed_go.response.bytes") {
			size = kv.Value.AsInt64()
		}
	}
	if size != int64(len(searchToolsHits)) || w.Body.String() != searchToolsHits {
		t.Errorf("search write: %d bytes recorded, body %q, want %d", size, w.Body.String(), len(searchToolsHits))
	}
}
