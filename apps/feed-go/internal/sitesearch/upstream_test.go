package sitesearch

import (
	"bytes"
	stdgzip "compress/gzip"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync"
	"testing"

	"github.com/andybalholm/brotli"
	"go.opentelemetry.io/otel/attribute"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
)

// upstreamBody is the backend's answer in these tests; its encoded forms are built from it.
const upstreamBody = `{"hits":[{"id":7,"name":"Tool é"}],"query":"t","processingTimeMs":3,"limit":20,"offset":0,"estimatedTotalHits":1}`

func gzipped(t *testing.T, s string) []byte {
	t.Helper()
	var b bytes.Buffer
	w := stdgzip.NewWriter(&b)
	if _, err := io.WriteString(w, s); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

func brotlied(t *testing.T, s string) []byte {
	t.Helper()
	var b bytes.Buffer
	w := brotli.NewWriter(&b)
	if _, err := io.WriteString(w, s); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	return b.Bytes()
}

// backend is a TLS search backend offering HTTP/2 that answers in encoding ("" = no Content-Encoding) and
// records each call's Accept-Encoding and protocol.
type backend struct {
	srv *httptest.Server

	mu       sync.Mutex
	encoding string
	body     []byte
	accepts  []string
	protos   []string
}

func newBackend(t *testing.T, encoding string, body []byte) *backend {
	t.Helper()
	b := &backend{encoding: encoding, body: body}
	b.srv = httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		b.mu.Lock()
		b.accepts = append(b.accepts, r.Header.Get("Accept-Encoding"))
		b.protos = append(b.protos, r.Proto)
		enc, body := b.encoding, b.body
		b.mu.Unlock()
		if enc != "" {
			w.Header().Set("Content-Encoding", enc)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(body)
	}))
	b.srv.EnableHTTP2 = true
	b.srv.StartTLS()
	t.Cleanup(b.srv.Close)
	return b
}

func (b *backend) client(t *testing.T, opts ClientOptions) *Client {
	t.Helper()
	c, err := newClient(b.srv.URL, "k", opts, b.srv.Client().Transport.(*http.Transport).Clone())
	if err != nil {
		t.Fatal(err)
	}
	return c
}

// Each switch's request and decode: what the client asks, what it reads back from each encoding the
// backend may answer in, and the protocol it speaks. Every case that answers reads upstreamBody exactly.
func TestClientEncodingsAndProtocol(t *testing.T) {
	gz, br := gzipped(t, upstreamBody), brotlied(t, upstreamBody)
	cases := []struct {
		name      string
		opts      ClientOptions
		encoding  string
		body      []byte
		wantAsk   string
		wantProto string
		wantErr   bool
	}{
		{"default gzip", ClientOptions{}, "gzip", gz, "gzip", "HTTP/2.0", false},
		{"default identity", ClientOptions{}, "", []byte(upstreamBody), "gzip", "HTTP/2.0", false},
		{"fast gzip", ClientOptions{FastDecode: true}, "gzip", gz, "gzip", "HTTP/2.0", false},
		{"fast identity", ClientOptions{FastDecode: true}, "identity", []byte(upstreamBody), "gzip", "HTTP/2.0", false},
		{"fast refuses br it did not ask", ClientOptions{FastDecode: true}, "br", br, "gzip", "HTTP/2.0", true},
		{"br asked, br answered", ClientOptions{AcceptBrotli: true}, "br", br, "br, gzip", "HTTP/2.0", false},
		{"br asked, gzip answered", ClientOptions{AcceptBrotli: true}, "gzip", gz, "br, gzip", "HTTP/2.0", false},
		{"br asked, upper case", ClientOptions{AcceptBrotli: true}, "BR", br, "br, gzip", "HTTP/2.0", false},
		{"an encoding not asked", ClientOptions{AcceptBrotli: true}, "zstd", []byte(upstreamBody), "br, gzip", "HTTP/2.0", true},
		{"two encodings", ClientOptions{AcceptBrotli: true}, "gzip, br", gz, "br, gzip", "HTTP/2.0", true},
		{"http1", ClientOptions{HTTP1: true}, "gzip", gz, "gzip", "HTTP/1.1", false},
		{"http1 fast", ClientOptions{HTTP1: true, FastDecode: true}, "gzip", gz, "gzip", "HTTP/1.1", false},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			b := newBackend(t, c.encoding, c.body)
			res, err := b.client(t, c.opts).Post(context.Background(), "/indexes/tools_v2/search", []byte(`{"q":"t"}`))
			if c.wantErr {
				if err == nil {
					t.Fatalf("read %q, want an error", res.Body)
				}
			} else {
				if err != nil {
					t.Fatal(err)
				}
				if res.Status != 200 || string(res.Body) != upstreamBody {
					t.Fatalf("status %d body %q, want 200 and %q", res.Status, res.Body, upstreamBody)
				}
			}
			if len(b.accepts) != 1 || b.accepts[0] != c.wantAsk || b.protos[0] != c.wantProto {
				t.Fatalf("asked Accept-Encoding %q over %q, want %q over %q", b.accepts, b.protos, c.wantAsk, c.wantProto)
			}
		})
	}
}

// A body the client decodes itself is held to maxUpstreamBody decoded bytes, as a body net/http
// decodes is: a small gzip past the cap is an error, not 32 MiB read.
func TestClientDecodedBodyCap(t *testing.T) {
	big := gzipped(t, "{"+strings.Repeat(" ", maxUpstreamBody)+"}")
	for _, opts := range []ClientOptions{{}, {FastDecode: true}, {AcceptBrotli: true}} {
		b := newBackend(t, "gzip", big)
		if _, err := b.client(t, opts).Post(context.Background(), "/multi-search", []byte(`{}`)); err == nil || !strings.Contains(err.Error(), "past 33554432 bytes") {
			t.Errorf("%+v: err %v, want the size cap", opts, err)
		}
	}
}

// A pooled gzip decoder is rearmed for every call: two calls in a row with different bodies each read
// their own.
func TestClientReusesGzipDecoder(t *testing.T) {
	b := newBackend(t, "gzip", gzipped(t, `{"a":1}`))
	c := b.client(t, ClientOptions{FastDecode: true})
	for _, want := range []string{`{"a":1}`, `{"b":22}`} {
		b.mu.Lock()
		b.body = gzipped(t, want)
		b.mu.Unlock()
		res, err := c.Post(context.Background(), "/multi-search", []byte(`{}`))
		if err != nil || string(res.Body) != want {
			t.Fatalf("read %q (%v), want %q", res.Body, err, want)
		}
	}
}

func attrsOf(sp sdktrace.ReadOnlySpan) map[attribute.Key]attribute.Value {
	out := map[attribute.Key]attribute.Value{}
	for _, kv := range sp.Attributes() {
		out[kv.Key] = kv.Value
	}
	return out
}

// On a sampled request the call is the `search upstream` span with `search read body` its child: the
// status, protocol, encoding, the connection's reuse (a new one first, then reused), the time to the
// first byte and the sizes on each. Unsampled, no span. The names and keys are literals: they are what
// a trace query reads.
func TestClientSpans(t *testing.T) {
	gz := gzipped(t, upstreamBody)
	b := newBackend(t, "gzip", gz)
	c := b.client(t, ClientOptions{FastDecode: true})
	rec := tracetest.NewSpanRecorder()
	tp := sdktrace.NewTracerProvider(sdktrace.WithSampler(sdktrace.AlwaysSample()), sdktrace.WithSpanProcessor(rec))

	for i, wantReused := range []bool{false, true} {
		ctx, root := tp.Tracer("test").Start(context.Background(), "serve site-search")
		if _, err := c.Post(ctx, "/multi-search", []byte(`{}`)); err != nil {
			t.Fatal(err)
		}
		root.End()
		var up, read sdktrace.ReadOnlySpan
		for _, sp := range rec.Ended() {
			if sp.SpanContext().TraceID() != root.SpanContext().TraceID() {
				continue
			}
			switch sp.Name() {
			case "search upstream":
				up = sp
			case "search read body":
				read = sp
			}
		}
		if up == nil || read == nil {
			t.Fatalf("call %d: upstream %v read %v", i, up != nil, read != nil)
		}
		if up.Parent().SpanID() != root.SpanContext().SpanID() || read.Parent().SpanID() != up.SpanContext().SpanID() {
			t.Fatalf("call %d: search upstream must be the request's child and search read body its own", i)
		}
		a := attrsOf(up)
		if a["http.response.status_code"].AsInt64() != 200 || a["feed_go.upstream.protocol"].AsString() != "HTTP/2.0" ||
			a["feed_go.upstream.encoding"].AsString() != "gzip" || !a["feed_go.upstream.decoded_here"].AsBool() ||
			a["feed_go.response.bytes"].AsInt64() != int64(len(upstreamBody)) {
			t.Errorf("call %d: upstream attributes %v", i, a)
		}
		if got := a["feed_go.upstream.conn_reused"]; got.Type() != attribute.BOOL || got.AsBool() != wantReused {
			t.Errorf("call %d: conn_reused %v, want %v", i, got.String(), wantReused)
		}
		if ttfb, ok := a["feed_go.upstream.ttfb_ms"]; !ok || ttfb.AsFloat64() <= 0 {
			t.Errorf("call %d: ttfb_ms %v (set %v), want > 0", i, ttfb.String(), ok)
		}
		if _, ok := a["feed_go.upstream.tls_handshake_ms"]; ok == wantReused {
			t.Errorf("call %d: tls_handshake_ms set %v on a connection reused %v", i, ok, wantReused)
		}
		r := attrsOf(read)
		if r["feed_go.response.bytes"].AsInt64() != int64(len(upstreamBody)) || r["feed_go.upstream.wire_bytes"].AsInt64() != int64(len(gz)) {
			t.Errorf("call %d: read body attributes %v, want %d bytes from %d on the wire", i, r, len(upstreamBody), len(gz))
		}
	}

	// net/http's own decode: the encoding still reads gzip, and no wire size is known.
	rec2 := tracetest.NewSpanRecorder()
	tp2 := sdktrace.NewTracerProvider(sdktrace.WithSampler(sdktrace.AlwaysSample()), sdktrace.WithSpanProcessor(rec2))
	ctx, root := tp2.Tracer("test").Start(context.Background(), "serve site-search")
	if _, err := b.client(t, ClientOptions{}).Post(ctx, "/multi-search", []byte(`{}`)); err != nil {
		t.Fatal(err)
	}
	root.End()
	for _, sp := range rec2.Ended() {
		a := attrsOf(sp)
		switch sp.Name() {
		case "search upstream":
			if a["feed_go.upstream.encoding"].AsString() != "gzip" || a["feed_go.upstream.decoded_here"].AsBool() {
				t.Errorf("net/http decode: upstream attributes %v", a)
			}
		case "search read body":
			if _, ok := a["feed_go.upstream.wire_bytes"]; ok {
				t.Errorf("net/http decode: a wire size %v it cannot know", a["feed_go.upstream.wire_bytes"].String())
			}
		}
	}

	// Not sampled: no span at all.
	rec3 := tracetest.NewSpanRecorder()
	tp3 := sdktrace.NewTracerProvider(sdktrace.WithSampler(sdktrace.NeverSample()), sdktrace.WithSpanProcessor(rec3))
	ctx, root = tp3.Tracer("test").Start(context.Background(), "serve site-search")
	if _, err := c.Post(ctx, "/multi-search", []byte(`{}`)); err != nil {
		t.Fatal(err)
	}
	root.End()
	if n := len(rec3.Ended()); n != 0 {
		t.Errorf("unsampled: %d spans, want 0", n)
	}
}

// IndexUpdatedAt is `GET /indexes/<uid>` on the client's host with its bearer key, and answers the
// index's updatedAt as the backend wrote it; a status other than 200, or a body without a non-empty
// string updatedAt, is an error.
func TestClientIndexUpdatedAt(t *testing.T) {
	cases := []struct {
		name, body, want string
		status           int
	}{
		{"updatedAt", `{"uid":"tools_v2","createdAt":"2026-01-02T03:04:05.6Z","updatedAt":"2026-11-29T21:00:04.5Z","primaryKey":"id"}`, "2026-11-29T21:00:04.5Z", 200},
		{"refused", `{"message":"The provided API key is invalid.","code":"invalid_api_key"}`, "", 403},
		{"unauthorized", `{"message":"The Authorization header is missing.","code":"missing_authorization_header"}`, "", 401},
		{"a 500", `{"message":"internal"}`, "", 500},
		{"no updatedAt", `{"uid":"tools_v2","primaryKey":"id"}`, "", 200},
		{"an empty updatedAt", `{"uid":"tools_v2","updatedAt":""}`, "", 200},
		{"a number", `{"uid":"tools_v2","updatedAt":1764450004}`, "", 200},
		{"not JSON", `<html>`, "", 200},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var method, path, auth string
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				method, path, auth = r.Method, r.URL.Path, r.Header.Get("Authorization")
				w.WriteHeader(tc.status)
				_, _ = io.WriteString(w, tc.body)
			}))
			defer srv.Close()
			c, err := NewClient(srv.URL, "k-search-1", ClientOptions{})
			if err != nil {
				t.Fatal(err)
			}
			got, err := c.IndexUpdatedAt(context.Background(), "tools_v2")
			if method != http.MethodGet || path != "/indexes/tools_v2" || auth != "Bearer k-search-1" {
				t.Fatalf("call %s %s auth %q, want GET /indexes/tools_v2 with the bearer key", method, path, auth)
			}
			if tc.want == "" {
				if err == nil {
					t.Fatalf("updatedAt %q, want an error", got)
				}
				// A 401 or 403 is the key's missing permission, told apart from every other failure.
				if forbidden := tc.status == 401 || tc.status == 403; errors.Is(err, ErrIndexForbidden) != forbidden {
					t.Fatalf("status %d: errors.Is(err, ErrIndexForbidden) = %v, want %v (%v)", tc.status, !forbidden, forbidden, err)
				}
				return
			}
			if err != nil || got != tc.want {
				t.Fatalf("updatedAt %q, %v; want %q", got, err, tc.want)
			}
		})
	}
}

// rotatingBackend knows only the keys in known; any other key is answered with refusal (status, body).
// keys records the bearer key of every call.
type rotatingBackend struct {
	srv   *httptest.Server
	known map[string]bool
	keys  []string
	// refusal is the answer to a key the backend does not know.
	refusalStatus int
	refusalBody   string
}

func newRotatingBackend(t *testing.T, refusalStatus int, refusalBody string, known ...string) *rotatingBackend {
	t.Helper()
	b := &rotatingBackend{known: map[string]bool{}, refusalStatus: refusalStatus, refusalBody: refusalBody}
	b.knows(known...)
	b.srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		key := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		b.keys = append(b.keys, key)
		if !b.known[key] {
			w.WriteHeader(b.refusalStatus)
			_, _ = io.WriteString(w, b.refusalBody)
			return
		}
		if r.Method == http.MethodGet {
			_, _ = io.WriteString(w, `{"uid":"tools_v2","updatedAt":"2026-11-29T21:00:04.5Z"}`)
			return
		}
		_, _ = io.WriteString(w, `{"results":[]}`)
	}))
	t.Cleanup(b.srv.Close)
	return b
}

func (b *rotatingBackend) knows(keys ...string) {
	clear(b.known)
	for _, k := range keys {
		b.known[k] = true
	}
}

const refusedAsUnknown = `{"message":"The provided API key is invalid.","code":"invalid_api_key","type":"auth"}`

// While the keys are rotated, a call the backend refuses with invalid_api_key is resent once with the
// other key, which then holds, for searches and index reads alike; a rollback goes back the same way.
func TestClientRotatedKeys(t *testing.T) {
	ctx := context.Background()
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden} {
		b := newRotatingBackend(t, status, refusedAsUnknown, "k-new")
		c, err := NewClient(b.srv.URL, "k-old", ClientOptions{})
		if err != nil {
			t.Fatal(err)
		}
		c.SetNextAPIKey("k-new", nil)

		res, err := c.Post(ctx, "/multi-search", []byte(`{"queries":[]}`))
		if err != nil || res.Status != http.StatusOK {
			t.Fatalf("%d: Post = %v, %v; want a 200 after the resend", status, res, err)
		}
		if _, err := c.IndexUpdatedAt(ctx, "tools_v2"); err != nil {
			t.Fatalf("%d: IndexUpdatedAt: %v", status, err)
		}
		if want := []string{"k-old", "k-new", "k-new"}; !slices.Equal(b.keys, want) {
			t.Fatalf("%d: keys sent %v, want %v", status, b.keys, want)
		}

		b.knows("k-old")
		b.keys = nil
		if _, err := c.IndexUpdatedAt(ctx, "tools_v2"); err != nil {
			t.Fatalf("%d: IndexUpdatedAt after a rollback: %v", status, err)
		}
		if _, err := c.Post(ctx, "/multi-search", []byte(`{"queries":[]}`)); err != nil {
			t.Fatal(err)
		}
		if want := []string{"k-new", "k-old", "k-old"}; !slices.Equal(b.keys, want) {
			t.Fatalf("%d: keys sent after a rollback %v, want %v", status, b.keys, want)
		}
	}
}

// Any other answer is final: no resend, the pair unmoved. With no next key nothing is ever resent, and
// a backend that refuses both keys leaves the pair on the current one.
func TestClientRotatedKeysNoResend(t *testing.T) {
	ctx := context.Background()
	for _, tc := range []struct {
		name   string
		status int
		body   string
		next   string
		want   []string
	}{
		{"a 500", 500, `{"code":"internal"}`, "k-new", []string{"k-old", "k-old"}},
		{"a 404", 404, `{"code":"index_not_found"}`, "k-new", []string{"k-old", "k-old"}},
		{"a 403 with another code", 403, `{"code":"invalid_search_filter"}`, "k-new", []string{"k-old", "k-old"}},
		{"a 401 missing header", 401, `{"code":"missing_authorization_header"}`, "k-new", []string{"k-old", "k-old"}},
		{"no next key", 403, refusedAsUnknown, "", []string{"k-old", "k-old"}},
		{"both keys refused", 403, refusedAsUnknown, "k-new", []string{"k-old", "k-new", "k-old", "k-new"}},
	} {
		b := newRotatingBackend(t, tc.status, tc.body)
		c, err := NewClient(b.srv.URL, "k-old", ClientOptions{})
		if err != nil {
			t.Fatal(err)
		}
		c.SetNextAPIKey(tc.next, nil)
		for range 2 {
			res, err := c.Post(ctx, "/multi-search", []byte(`{"queries":[]}`))
			if err != nil || res.Status != tc.status {
				t.Fatalf("%s: Post = %v, %v; want the backend's %d as it came", tc.name, res, err, tc.status)
			}
		}
		if !slices.Equal(b.keys, tc.want) {
			t.Fatalf("%s: keys sent %v, want %v", tc.name, b.keys, tc.want)
		}
	}
}
