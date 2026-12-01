package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
)

// FEED_GO_V1_MODELS_SERVE_KEY_PROVIDER and _SERVE_KEY_NONE on the public list. civitai.com answered
// each of these signed out, 2026-12-01: `Authorization: Bearer prov:secret`, `Bearer`, `Bearer `,
// `Token`, and `?token=a:b`, each 200 with the signed-out items under the credentialed headers
// (`Vary: Authorization, Cookie`, `max-age=0, private, no-cache`). A provider token is decided signed out
// with no session read; a credential readRequestBearerToken reads no token from is decided by the
// cookies (none: signed out). Off, each is handed back with its reason. Red before the change: every
// one was handed back.
func TestServeV1ModelsListKeyPorts(t *testing.T) {
	const list = "/api/v1/models?limit=2"
	type sw struct{ provider, none bool }
	cases := []struct {
		name    string
		target  string
		headers [][2]string
		on      sw
		reason  string // "" = served signed out
	}{
		{"a provider token", list, [][2]string{{"Authorization", "Bearer github:x"}}, sw{provider: true}, ""},
		{"a provider ?token=", list + "&token=a:b", nil, sw{provider: true}, ""},
		{"a provider token, off", list, [][2]string{{"Authorization", "Bearer github:x"}}, sw{}, "v1-models-key-provider"},
		{"a provider token, own list", list + "&followed=true", [][2]string{{"Authorization", "Bearer github:x"}}, sw{provider: true}, "v1-models-key-own-list"},
		{"the scheme alone", list, [][2]string{{"Authorization", "Bearer"}}, sw{none: true}, ""},
		{"the scheme and a space", list, [][2]string{{"Authorization", "Bearer "}}, sw{none: true}, ""},
		{"a scheme with no token part", list, [][2]string{{"Authorization", "Token"}}, sw{none: true}, ""},
		{"an empty first ?token=", list + "&token=&token=k-read", nil, sw{none: true}, ""},
		{"the scheme alone, off", list, [][2]string{{"Authorization", "Bearer"}}, sw{}, "v1-models-key-none"},
		{"the scheme alone with a session cookie, sessions off", list, [][2]string{{"Authorization", "Bearer"}, {"Cookie", "__Secure-civ-token=x"}}, sw{none: true}, "v1-models-key-none"},
		{"the scheme alone, a real key elsewhere: not key-none", list, [][2]string{{"Authorization", "Bearer k-read"}}, sw{none: true}, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, computes := serveV1Server(t, reg, true)
			s.Resolver, _ = v1BearerResolver(t)
			s.V1ModelsServeCredential = true
			s.V1ModelsServeKeyProvider, s.V1ModelsServeKeyNone = tc.on.provider, tc.on.none
			var signedOut []bool
			inner := s.computeV1ModelsFn
			s.computeV1ModelsFn = func(ctx context.Context, r *http.Request) (*computed, error) {
				signedOut = append(signedOut, listSignedOut(ctx))
				return inner(ctx, r)
			}
			req := v1Request(tc.target, nil)
			for _, h := range tc.headers {
				req.Header.Add(h[0], h[1])
			}
			w := httptest.NewRecorder()
			s.ServeV1ModelsHTTP(w, req)
			if tc.reason != "" {
				if w.Code != http.StatusTeapot || up.count() != 1 || *computes != 0 {
					t.Fatalf("code=%d proxied=%d computes=%d, want 418, 1, 0", w.Code, up.count(), *computes)
				}
				if n := v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": tc.reason}); n != 1 {
					t.Fatalf("%s = %v, want 1", tc.reason, n)
				}
				return
			}
			if w.Code != 200 || up.count() != 0 || *computes != 1 || len(signedOut) != 1 || !signedOut[0] {
				t.Fatalf("code=%d proxied=%d computes=%d signedOut=%v, want 200, 0, 1, [true]", w.Code, up.count(), *computes, signedOut)
			}
			if w.Body.String() != v1ListBody {
				t.Fatalf("body %q, want the signed-out body %q", w.Body, v1ListBody)
			}
			for name, want := range map[string]string{
				ServedByHeader:  ServedByGo,
				"Vary":          "Authorization, Cookie",
				"Cache-Control": "max-age=0, private, no-cache",
				"ETag":          v1ListETag,
			} {
				if got := w.Header().Get(name); got != want {
					t.Fatalf("%s = %q, want %q", name, got, want)
				}
			}
		})
	}
}
