package feedsvc

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.opentelemetry.io/otel/trace"
)

func spanAttrs(s sdktrace.ReadOnlySpan) map[attribute.Key]attribute.Value {
	out := map[attribute.Key]attribute.Value{}
	for _, kv := range s.Attributes() {
		out[kv.Key] = kv.Value
	}
	return out
}

// On a sampled request every feed-service call is a client span of its own: the path, the attempt,
// the status, whether the connection was reused and the time to the first response byte. A failed
// call is an error span; an unsampled request makes no span at all.
func TestFetchSpan(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Query().Get("sort") == "oldest" {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		_, _ = w.Write([]byte(`{"items":[5]}`))
	}))
	defer srv.Close()
	c := &Client{BaseURL: srv.URL, HTTP: srv.Client()}

	rec := tracetest.NewSpanRecorder()
	tp := sdktrace.NewTracerProvider(sdktrace.WithSampler(sdktrace.AlwaysSample()), sdktrace.WithSpanProcessor(rec))
	defer func() { _ = tp.Shutdown(context.Background()) }()
	ctx, root := tp.Tracer("test").Start(context.Background(), "serve infinite")

	if _, err := c.Fetch(ctx, "levels=1&sort=newest&limit=1"); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Fetch(WithAttempt(ctx, 2), "levels=1&sort=newest&limit=1"); err != nil {
		t.Fatal(err)
	}
	if _, err := c.Fetch(ctx, "sort=oldest"); err != nil {
		t.Fatal(err)
	}
	bad := &Client{BaseURL: "http://127.0.0.1:1", HTTP: srv.Client()}
	if _, err := bad.Fetch(ctx, "levels=1"); err == nil {
		t.Fatal("a refused connection must be an error")
	}
	root.End()

	var calls []sdktrace.ReadOnlySpan
	for _, s := range rec.Ended() {
		if s.Name() == "feed-service fetch" {
			calls = append(calls, s)
		}
	}
	if len(calls) != 4 {
		t.Fatalf("%d feed-service spans, want 4 (one per call)", len(calls))
	}
	for i, s := range calls {
		if s.SpanKind() != trace.SpanKindClient || s.Parent().SpanID() != root.SpanContext().SpanID() {
			t.Fatalf("call %d: kind %v parent %v, want a client child of the request span", i, s.SpanKind(), s.Parent().SpanID())
		}
		a := spanAttrs(s)
		if a["url.path"].AsString() != "/v1/feed" || a["http.request.method"].AsString() != "GET" {
			t.Fatalf("call %d: attrs %v", i, a)
		}
	}
	want := []struct {
		attempt int64
		status  int64
		err     bool
	}{{1, 200, false}, {2, 200, false}, {1, 503, false}, {1, 0, true}}
	for i, w := range want {
		a := spanAttrs(calls[i])
		if got := a["feed_go.feed.attempt"].AsInt64(); got != w.attempt {
			t.Errorf("call %d: attempt %d, want %d", i, got, w.attempt)
		}
		if got := a["http.response.status_code"].AsInt64(); got != w.status {
			t.Errorf("call %d: status %d, want %d", i, got, w.status)
		}
		if isErr := calls[i].Status().Code == codes.Error; isErr != w.err {
			t.Errorf("call %d: error status %v, want %v", i, isErr, w.err)
		}
		if !w.err {
			if _, ok := a["feed_go.upstream.ttfb_ms"]; !ok {
				t.Errorf("call %d: no ttfb_ms", i)
			}
			if _, ok := a["feed_go.upstream.conn_reused"]; !ok {
				t.Errorf("call %d: no conn_reused", i)
			}
		}
	}
	// The second call reuses the first one's keep-alive connection.
	if !spanAttrs(calls[1])["feed_go.upstream.conn_reused"].AsBool() {
		t.Errorf("call 1: conn_reused false, want true")
	}

	// Unsampled: no span, the call itself unchanged.
	before := len(rec.Ended())
	if _, err := c.Fetch(context.Background(), "levels=1&sort=newest&limit=1"); err != nil {
		t.Fatal(err)
	}
	if got := len(rec.Ended()); got != before {
		t.Fatalf("an unsampled call made %d spans", got-before)
	}
}
