package server

import (
	"context"
	"maps"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// exposeHeaders is BLOCK_CORS_EXPOSE_HEADERS (block-scope.middleware.ts), as a literal: the one
// setBlockCors header that reaches the caller of `[id]` for an allowed origin.
const exposeHeaders = "Retry-After, Deprecation, Link"

// serveV1OriginServer is serveV1Server with FEED_GO_V1_MODELS_SERVE_ORIGIN on and a block-app
// allow-list of one env origin and one OauthClient origin.
func serveV1OriginServer(t *testing.T, reg *prometheus.Registry) (*Server, *v1Upstream, *int) {
	t.Helper()
	s, up, computes := serveV1Server(t, reg, true)
	s.V1ModelsServeOrigin = true
	s.BlockOrigins = v1models.NewBlockOrigins(v1models.BlockOriginsConfig{
		AllowedOrigins: "https://block.example.test",
		AppsDomain:     "apps.example.test",
		PreviewDomain:  "preview.example.test",
	}, func(context.Context) ([]string, error) { return []string{"https://client.example.test"}, nil }, nil)
	return s, up, computes
}

func originHeaders(origin string, extra map[string]string) map[string]string {
	h := map[string]string{"Origin": origin}
	maps.Copy(h, extra)
	return h
}

// With FEED_GO_V1_MODELS_SERVE_ORIGIN on, `[id]` with an Origin is answered here as Node answers it:
// an origin setBlockCors does not accept gets exactly the answer the request without an Origin gets
// (PublicEndpoint's CORS `*`, nothing else); an accepted one (BLOCK_ALLOWED_ORIGINS or an OauthClient
// entry) the same plus Access-Control-Expose-Headers, on the 200 and on Next's 304 alike.
func TestServeV1ModelsIDOriginServed(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, up, computes := serveV1OriginServer(t, reg)
	base := httptest.NewRecorder()
	s.ServeV1ModelsIDHTTP(base, v1Request("/api/v1/models/42", nil))
	if base.Code != http.StatusOK || base.Header().Get("Access-Control-Expose-Headers") != "" {
		t.Fatalf("no Origin: code=%d Expose=%q", base.Code, base.Header().Get("Access-Control-Expose-Headers"))
	}
	allowed := base.Header().Clone()
	allowed.Set("Access-Control-Expose-Headers", exposeHeaders)
	for _, c := range []struct {
		name, origin string
		want         http.Header
	}{
		{"an origin on no list", "https://elsewhere.example", base.Header()},
		{"Origin: null", "null", base.Header()},
		{"a dev-tunnel near miss (http)", "http://dev-0123456789abcdef.apps.example.test", base.Header()},
		{"a BLOCK_ALLOWED_ORIGINS origin", "https://block.example.test", allowed},
		{"an OauthClient origin", "https://client.example.test", allowed},
	} {
		before := *computes
		w := httptest.NewRecorder()
		s.ServeV1ModelsIDHTTP(w, v1Request("/api/v1/models/42", originHeaders(c.origin, nil)))
		if w.Code != http.StatusOK || w.Body.String() != v1DetailBody || *computes != before+1 || up.count() != 0 {
			t.Errorf("%s: code=%d body=%s computes=%d proxied=%d", c.name, w.Code, w.Body.String(), *computes-before, up.count())
		}
		if got := w.Header(); !headersEqual(got, c.want) {
			t.Errorf("%s: headers\n got %v\nwant %v", c.name, got, c.want)
		}
	}
	// Next's 304 keeps every header set before it, setBlockCors's included.
	w := httptest.NewRecorder()
	s.ServeV1ModelsIDHTTP(w, v1Request("/api/v1/models/42", originHeaders("https://block.example.test", map[string]string{"If-None-Match": v1DetailETag})))
	if w.Code != http.StatusNotModified || w.Header().Get("Access-Control-Expose-Headers") != exposeHeaders || w.Header().Get("ETag") != v1DetailETag {
		t.Errorf("304: code=%d Expose=%q ETag=%q", w.Code, w.Header().Get("Access-Control-Expose-Headers"), w.Header().Get("ETag"))
	}
	if n := v1Count(t, reg, EndpointV1ModelsID, "feed_go_requests_total", map[string]string{"outcome": "served"}); n != 7 {
		t.Errorf("served = %v, want 7", n)
	}
	// Node's 404 is written after the same header writes: an accepted origin's carries the header too.
	compute := s.computeV1ModelsFn
	s.computeV1ModelsFn = func(context.Context, *http.Request) (*computed, error) {
		return &computed{payload: []byte(`{"error":"No model with id 42"}`), notFound: true, absent: true}, nil
	}
	for origin, want := range map[string]string{"https://block.example.test": exposeHeaders, "https://elsewhere.example": ""} {
		w := httptest.NewRecorder()
		s.ServeV1ModelsIDHTTP(w, v1Request("/api/v1/models/42", originHeaders(origin, nil)))
		if w.Code != http.StatusNotFound || w.Header().Get("Access-Control-Expose-Headers") != want {
			t.Errorf("404, %s: code=%d Expose=%q, want %q", origin, w.Code, w.Header().Get("Access-Control-Expose-Headers"), want)
		}
	}
	s.computeV1ModelsFn = compute
	// The list reads no Origin: its answer is unchanged by an allowed one.
	w = httptest.NewRecorder()
	s.ServeV1ModelsHTTP(w, v1Request("/api/v1/models?limit=2", originHeaders("https://block.example.test", nil)))
	if w.Code != http.StatusOK || w.Header().Get("Access-Control-Expose-Headers") != "" {
		t.Errorf("list with an allowed Origin: code=%d Expose=%q", w.Code, w.Header().Get("Access-Control-Expose-Headers"))
	}
}

// What the switch does not decide is handed back before anything is computed, each under its own
// reason; and with the switch off every Origin is still the `v1-models-origin` fallback.
func TestServeV1ModelsIDOriginFallbacks(t *testing.T) {
	for _, c := range []struct {
		name    string
		origins []string
		setup   func(*Server)
		reason  string
	}{
		{"switch off", []string{"https://elsewhere.example"}, func(s *Server) { s.V1ModelsServeOrigin = false }, "v1-models-origin"},
		{"switch off, an allowed origin", []string{"https://block.example.test"}, func(s *Server) { s.V1ModelsServeOrigin = false }, "v1-models-origin"},
		{"switch on, no allow-list", []string{"https://elsewhere.example"}, func(s *Server) { s.BlockOrigins = nil }, "v1-models-origin-list"},
		{"a dev-tunnel session host", []string{"https://dev-0123456789abcdef.apps.example.test"}, nil, "v1-models-origin-session"},
		{"a direct-preview session host", []string{"https://s-abc.preview.example.test"}, nil, "v1-models-origin-session"},
		{"a value not normalized here", []string{"https://user@block.example.test"}, nil, "v1-models-origin-unparsed"},
		{"two Origin lines", []string{"https://block.example.test", "https://elsewhere.example"}, nil, "v1-models-origin-unparsed"},
	} {
		reg := prometheus.NewRegistry()
		s, up, computes := serveV1OriginServer(t, reg)
		if c.setup != nil {
			c.setup(s)
		}
		r := v1Request("/api/v1/models/42", nil)
		r.Header["Origin"] = c.origins
		w := httptest.NewRecorder()
		s.ServeV1ModelsIDHTTP(w, r)
		if w.Code != http.StatusTeapot || up.count() != 1 || *computes != 0 {
			t.Errorf("%s: code=%d proxied=%d computes=%d, want 418, 1, 0", c.name, w.Code, up.count(), *computes)
		}
		if n := v1Count(t, reg, EndpointV1ModelsID, "feed_go_fallback_total", map[string]string{"reason": c.reason}); n != 1 {
			t.Errorf("%s: %s = %v, want 1", c.name, c.reason, n)
		}
	}
}
