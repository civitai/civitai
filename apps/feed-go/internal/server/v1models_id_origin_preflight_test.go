package server

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// FEED_GO_V1_MODELS_ID_SERVE_ORIGIN_PREFLIGHT: a browser's CORS preflight to `/api/v1/models/{id}`
// carries an Origin. withBlockScope's setBlockCors answers it itself (204) only for an origin on the
// block-app allow-list; any other origin is passed through untouched to PublicEndpoint, whose
// addCorsHeaders (allowCredentials off: the Origin is never read) writes the preflight's 200, exactly
// as for a preflight without an Origin. On, such a preflight gets that 200 here; an allowed origin
// stays `method` (its 204 is not written here), an Origin the allow-list decision does not make is
// handed back under that decision's reason, and a bearer still hands back (the middleware verifies it
// first). Off, every preflight with an Origin is `method`. Red before the change: all were `method`.
func TestV1ModelsIDServeOriginPreflight(t *testing.T) {
	// The answer, literally: PublicEndpoint's anonymous Vary and CORS headers, addCorsHeaders' Max-Age,
	// the API policy's default Cache-Control, next.config's X-Frame-Options; no body, no Content-Type.
	preflight200 := map[string]string{
		"x-frame-options":              "DENY",
		"vary":                         "Authorization",
		"access-control-allow-origin":  "*",
		"access-control-allow-headers": "Authorization, Content-Type, *",
		"access-control-allow-methods": "GET",
		"access-control-max-age":       "7200",
		"cache-control":                "max-age=0, private, no-cache",
	}
	type tc struct {
		name    string
		origins []string
		headers map[string]string
		body    string
		setup   func(*Server)
		reason  string // "" = the preflight's 200
	}
	cases := []tc{
		{name: "an origin on no list", origins: []string{"https://elsewhere.example"}},
		{name: "Origin: null (the route does not opt in to opaque origins)", origins: []string{"null"}},
		{name: "an empty Origin", origins: []string{""}},
		{name: "a dev-tunnel near miss (http)", origins: []string{"http://dev-0123456789abcdef.apps.example.test"}},
		{name: "an origin new URL() refuses", origins: []string{"not a url"}},
		{name: "a BLOCK_ALLOWED_ORIGINS origin (setBlockCors's 204)", origins: []string{"https://block.example.test"}, reason: "method"},
		{name: "an OauthClient origin (setBlockCors's 204)", origins: []string{"https://client.example.test"}, reason: "method"},
		{name: "a dev-tunnel session host", origins: []string{"https://dev-0123456789abcdef.apps.example.test"}, reason: "v1-models-origin-session"},
		{name: "a value not normalized here", origins: []string{"https://user@block.example.test"}, reason: "v1-models-origin-unparsed"},
		{name: "two Origin lines", origins: []string{"https://elsewhere.example", "https://other.example"}, reason: "v1-models-origin-unparsed"},
		{name: "a bearer", origins: []string{"https://elsewhere.example"}, headers: map[string]string{"Authorization": "Bearer t"}, reason: "method"},
		{name: "a body", origins: []string{"https://elsewhere.example"}, body: `{"a":1}`, headers: map[string]string{"Content-Type": "application/json"}, reason: "method"},
		{name: "FEED_GO_V1_MODELS_SERVE_ORIGIN off", origins: []string{"https://elsewhere.example"}, setup: func(s *Server) { s.V1ModelsServeOrigin = false }, reason: "method"},
		{name: "no allow-list decision", origins: []string{"https://elsewhere.example"}, setup: func(s *Server) { s.BlockOrigins = nil }, reason: "method"},
		{name: "FEED_GO_V1_MODELS_ID_SERVE_METHODS off", origins: []string{"https://elsewhere.example"}, setup: func(s *Server) { s.V1ModelsIDServeMethods = false }, reason: "method"},
	}
	for _, on := range []bool{true, false} {
		for _, c := range cases {
			reg := prometheus.NewRegistry()
			s, up, computes := serveV1OriginServer(t, reg)
			s.V1ModelsIDServeMethods, s.V1ModelsIDServeOriginPreflight = true, on
			if c.setup != nil {
				c.setup(s)
			}
			var body io.Reader
			if c.body != "" {
				body = strings.NewReader(c.body)
			}
			r := methodRequest(http.MethodOptions, "/api/v1/models/42", body, c.headers)
			r.Header["Origin"] = c.origins
			w := httptest.NewRecorder()
			s.ServeV1ModelsIDHTTP(w, r)
			reason := c.reason
			if !on {
				reason = "method"
			}
			name := c.name
			if !on {
				name = "off, " + name
			}
			if *computes != 0 {
				t.Errorf("%s: computed %d, want 0", name, *computes)
			}
			if reason == "" {
				checkAnswer(t, name, w, http.StatusOK, preflight200, "")
				if up.count() != 0 || fixedCount(t, reg, EndpointV1ModelsID) != 1 {
					t.Errorf("%s: proxied=%d fixed=%v, want 0 and 1", name, up.count(), fixedCount(t, reg, EndpointV1ModelsID))
				}
				continue
			}
			if w.Code != http.StatusTeapot || up.count() != 1 || routeFallbacks(t, reg, EndpointV1ModelsID, reason) != 1 {
				t.Errorf("%s: code=%d proxied=%d %s=%v, want 418, 1, 1", name, w.Code, up.count(), reason, routeFallbacks(t, reg, EndpointV1ModelsID, reason))
			}
		}
	}
}

// The allow-list decision is the GET's own: a failed OauthClient read leaves it unknown, and the
// preflight is handed back as `v1-models-origin-list`, never answered as if the origin were not on it.
func TestV1ModelsIDServeOriginPreflightListUnknown(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, up, _ := serveV1OriginServer(t, reg)
	s.V1ModelsIDServeMethods, s.V1ModelsIDServeOriginPreflight = true, true
	s.BlockOrigins = v1models.NewBlockOrigins(v1models.BlockOriginsConfig{AppsDomain: "apps.example.test"},
		func(context.Context) ([]string, error) { return nil, errors.New("replica down") }, nil)
	r := methodRequest(http.MethodOptions, "/api/v1/models/42", nil, map[string]string{"Origin": "https://elsewhere.example"})
	w := httptest.NewRecorder()
	s.ServeV1ModelsIDHTTP(w, r)
	if w.Code != http.StatusTeapot || up.count() != 1 || routeFallbacks(t, reg, EndpointV1ModelsID, "v1-models-origin-list") != 1 {
		t.Errorf("code=%d proxied=%d, want 418, 1 under v1-models-origin-list", w.Code, up.count())
	}
}
