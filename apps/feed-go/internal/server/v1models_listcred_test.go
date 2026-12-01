package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// FEED_GO_V1_MODELS_SERVE_CREDENTIAL on, the public list (MixedAuthEndpoint): a key Node searches
// for signed out is computed exactly as a request without a credential (no session read: the marker
// reaches the port) and answered with the credentialed headers (Vary: Authorization, Cookie; the
// private Cache-Control, or the handler's `private, no-store` above SFW); every other shape is handed
// back as it came, with its own reason. Every decided request is counted once under its key class.
func TestServeV1ModelsListCredential(t *testing.T) {
	const list = "/api/v1/models?limit=2"
	cases := []struct {
		name    string
		target  string
		headers [][2]string
		reason  string // "" = served
		class   string // "" = not decided (an earlier check handed it back)
		cc      string // the served answer's Cache-Control
	}{
		{"a ReadOnly key", list, [][2]string{{"Authorization", "Bearer k-read"}}, "", auth.ListKeyScoped, "max-age=0, private, no-cache"},
		{"?token= a ReadOnly key", list + "&token=k-read", nil, "", auth.ListKeyScoped, "max-age=0, private, no-cache"},
		{"a key short of the route's scope", list, [][2]string{{"Authorization", "Bearer k-images"}}, "", auth.ListKeyScoped, "max-age=0, private, no-cache"},
		{"a moderator's ReadOnly key: decided from the key alone", list, [][2]string{{"Authorization", "Bearer k-mod"}}, "", auth.ListKeyScoped, "max-age=0, private, no-cache"},
		{"nsfw: the handler's own Cache-Control", list + "&nsfw=true", [][2]string{{"Authorization", "Bearer k-read"}}, "", auth.ListKeyScoped, "private, no-store"},
		{"a full-scope key", list, [][2]string{{"Authorization", "Bearer k-full"}}, "v1-models-key-full", auth.ListKeyFull, ""},
		{"a banned user's full key", list, [][2]string{{"Authorization", "Bearer k-banned"}}, "v1-models-key-full", auth.ListKeyFull, ""},
		{"an unknown key", list, [][2]string{{"Authorization", "Bearer k-unknown"}}, "bearer-key-cache-miss", auth.ListKeyMiss, ""},
		{"?token= unknown", list + "&token=k-unknown", nil, "bearer-key-cache-miss", auth.ListKeyMiss, ""},
		{"a lastUsedAt write due", list, [][2]string{{"Authorization", "Bearer k-due"}}, "bearer-last-used", auth.ListKeyOther, ""},
		{"a provider token", list, [][2]string{{"Authorization", "Bearer github:x"}}, "v1-models-key-provider", auth.ListKeyOther, ""},
		{"the scheme alone", list, [][2]string{{"Authorization", "Bearer"}}, "v1-models-key-none", auth.ListKeyOther, ""},
		{"an empty first ?token=", list + "&token=&token=k-read", nil, "v1-models-key-none", auth.ListKeyOther, ""},
		{"two Authorization lines", list, [][2]string{{"Authorization", "Bearer k-read"}, {"Authorization", "Basic x"}}, "bearer-multiple-headers", auth.ListKeyOther, ""},
		{"a malformed key", list, [][2]string{{"Authorization", "Bearer k-r\xe9ad"}}, "bearer-malformed", auth.ListKeyOther, ""},
		{"own list: hidden", list + "&hidden=true", [][2]string{{"Authorization", "Bearer k-read"}}, "v1-models-key-own-list", auth.ListKeyScoped, ""},
		{"own list: favorites, any value", list + "&favorites=false", [][2]string{{"Authorization", "Bearer k-read"}}, "v1-models-key-own-list", auth.ListKeyScoped, ""},
		{"own list: followed", list + "&token=k-read&followed=true", nil, "v1-models-key-own-list", auth.ListKeyScoped, ""},
		{"a session cookie: the serve-only check first", list, [][2]string{{"Authorization", "Bearer k-read"}, {"Cookie", "__Secure-civ-token=x"}}, "v1-models-session-cookie", "", ""},
		{"an etag query: the serve-only check first", list + "&etag=abc", [][2]string{{"Authorization", "Bearer k-read"}}, "v1-models-etag", "", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, computes := serveV1Server(t, reg, true)
			s.Resolver, _ = v1BearerResolver(t)
			s.V1ModelsServeCredential = true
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
			for _, c := range auth.ListKeyClasses {
				want := 0.0
				if c == tc.class {
					want = 1
				}
				if n := listKeyCount(t, reg, c); n != want {
					t.Fatalf("class %s = %v, want %v", c, n, want)
				}
			}
			if tc.reason != "" {
				if w.Code != http.StatusTeapot || up.count() != 1 || *computes != 0 || up.paths[0] != tc.target {
					t.Fatalf("code=%d proxied=%d computes=%d paths=%v, want 418, 1, 0, the request as it came", w.Code, up.count(), *computes, up.paths)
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
				"Cache-Control": tc.cc,
				"ETag":          v1ListETag,
			} {
				if got := w.Header().Get(name); got != want {
					t.Fatalf("%s = %q, want %q", name, got, want)
				}
			}
		})
	}
}

// Off (the default), the same credentialed list requests are today's `bearer-token` hand-back with
// nothing read and nothing counted; on, a request without a credential is answered with the same
// bytes and headers as off, and never counted. The shadow is unaffected: a credentialed list sample
// stays `bearer-token` with the switch on.
func TestServeV1ModelsListCredentialOff(t *testing.T) {
	if (&Server{}).V1ModelsServeCredential {
		t.Fatal("V1ModelsServeCredential is on in a zero Server")
	}
	for _, target := range []string{"/api/v1/models?limit=2&token=k-read", "/api/v1/models?limit=2"} {
		reg := prometheus.NewRegistry()
		s, up, computes := serveV1Server(t, reg, true)
		resolver, reads := v1BearerResolver(t)
		s.Resolver = resolver
		req := v1Request(target, nil)
		if target == "/api/v1/models?limit=2" {
			req.Header.Set("Authorization", "Bearer k-read")
		}
		w := httptest.NewRecorder()
		s.ServeV1ModelsHTTP(w, req)
		if w.Code != http.StatusTeapot || up.count() != 1 || *computes != 0 || reads.Load() != 0 {
			t.Fatalf("%s off: code=%d proxied=%d computes=%d reads=%d, want 418, 1, 0, 0", target, w.Code, up.count(), *computes, reads.Load())
		}
		if n := v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": "bearer-token"}); n != 1 {
			t.Fatalf("%s off: bearer-token = %v, want 1", target, n)
		}
	}
	var answers [2]*httptest.ResponseRecorder
	for i, on := range []bool{false, true} {
		reg := prometheus.NewRegistry()
		s, _, _ := serveV1Server(t, reg, true)
		s.Resolver, _ = v1BearerResolver(t)
		s.V1ModelsServeCredential = on
		answers[i] = httptest.NewRecorder()
		s.ServeV1ModelsHTTP(answers[i], v1Request("/api/v1/models?limit=2", nil))
		for _, c := range auth.ListKeyClasses {
			if n := listKeyCount(t, reg, c); n != 0 {
				t.Fatalf("on=%v, no credential: class %s = %v, want 0", on, c, n)
			}
		}
	}
	if off, on := answers[0], answers[1]; off.Code != 200 || on.Code != 200 || off.Body.String() != on.Body.String() || !headersEqual(off.Header(), on.Header()) {
		t.Fatalf("no credential: off %d %v, on %d %v, want the same 200", off.Code, off.Header(), on.Code, on.Header())
	}

	reg := prometheus.NewRegistry()
	s, _, computes := serveV1Server(t, reg, true)
	s.Resolver, _ = v1BearerResolver(t)
	s.V1ModelsServeCredential = true
	s.compare(context.Background(), EndpointV1Models, ShadowRequest{Input: "limit=2", Path: V1ModelsPath, Node: []byte(v1ListBody),
		Headers: map[string]string{"host": "h.example", "authorization": "present", SampleCredentialHeader: sampleKey("k-read")}})
	v, _ := metricValue(t, reg, "feed_go_fallback_total", map[string]string{"feed_endpoint": EndpointV1Models, "mode": "shadow", "reason": "bearer-token"})
	if *computes != 0 || v != 1 {
		t.Fatalf("shadow, switch on: computes=%d bearer-token=%v, want 0, 1", *computes, v)
	}
}

// The port answers a list request with no viewer only when v1ListCredential marked it: unmarked, a
// credential is still `bearer-token`, and `[id]`'s marker means nothing on the list. Marked, the
// request reaches the port with its Authorization header untouched (the configured deps' first
// refusal), so no session was read from it.
func TestComputeV1ModelsHonoursTheListMarker(t *testing.T) {
	configured := &Server{
		Resolver: &auth.Resolver{},
		V1Models: &V1ModelsDeps{Deps: &v1models.Deps{Config: v1models.Config{BaseURL: "https://s.example"}}},
	}
	for _, c := range []struct {
		name   string
		ctx    context.Context
		reason string
	}{
		{"unmarked", context.Background(), "bearer-token"},
		{"[id]'s marker", context.WithValue(context.Background(), credentialDecidedKey{}, true), "bearer-token"},
		{"the list's marker", context.WithValue(context.Background(), listSignedOutKey{}, true), "v1-models-unconfigured-urls"},
	} {
		r := httptest.NewRequestWithContext(c.ctx, http.MethodGet, "/api/v1/models?limit=2", nil)
		r.Header.Set("Authorization", "Bearer k")
		_, err := configured.computeV1Models(c.ctx, r)
		if got := fallback.Reason(err); got != c.reason {
			t.Errorf("%s: %q (%v), want %q", c.name, got, err, c.reason)
		}
	}
}

// listKeyCount is feed_go_v1_models_list_key_total{feed_endpoint="v1-models", class}; a missing series
// fails, so a zero is always a read of an exported series.
func listKeyCount(t *testing.T, reg *prometheus.Registry, class string) float64 {
	t.Helper()
	v, found := metricValue(t, reg, "feed_go_v1_models_list_key_total", map[string]string{"feed_endpoint": EndpointV1Models, "class": class})
	if !found {
		t.Fatalf("feed_go_v1_models_list_key_total{class=%q} is not exported", class)
	}
	return v
}

// Every key class is exported from the start on the list, reading 0, and on no other route.
func TestV1ModelsListKeyIsSeeded(t *testing.T) {
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	for _, c := range []string{"full", "scoped", "miss", "other", "full-viewer", "full-no-session", "uncacheable"} {
		v, found := metricValue(t, reg, "feed_go_v1_models_list_key_total", map[string]string{"feed_endpoint": EndpointV1Models, "class": c})
		if !found || v != 0 {
			t.Errorf("class %s = %v (found %v), want an exported 0", c, v, found)
		}
		if _, found := metricValue(t, reg, "feed_go_v1_models_list_key_total", map[string]string{"feed_endpoint": EndpointV1ModelsID, "class": c}); found {
			t.Errorf("class %s is seeded on %s", c, EndpointV1ModelsID)
		}
	}
}

// Serve-parity replays a list answer served for an API key with that key, to the /api/v1 Node app
// a hand-back reaches (V1Upstream, never the tRPC upstream), counted compared, never
// skipped_credential: Node's own reading of the key is what the signed-out body is held to. A key
// handed back is never replayed (nothing was served), and `[id]`'s credentialed answers are still
// skipped_credential (TestServeParityV1ModelsNeverReplaysACredential).
func TestServeParityV1ModelsListReplaysAnsweredKeys(t *testing.T) {
	run := func(t *testing.T, target string, headers [][2]string) (*httptest.ResponseRecorder, *nodeStub, *nodeStub, *prometheus.Registry) {
		t.Helper()
		reg := prometheus.NewRegistry()
		node := restAnswer(http.StatusOK, v1ListBody, "max-age=0, private, no-cache", v1ListETag)
		s, trpcNode := v1ParitySrv(t, reg, node)
		s.Resolver, _ = v1BearerResolver(t)
		s.V1ModelsServeCredential = true
		r := v1Request(target, nil)
		for _, h := range headers {
			r.Header.Add(h[0], h[1])
		}
		w := httptest.NewRecorder()
		s.ServeV1ModelsHTTP(w, r)
		s.shadows.Wait()
		return w, node, trpcNode, reg
	}
	for _, tc := range []struct {
		name, target, wantAuth, wantURL string
		headers                         [][2]string
	}{
		{"a header key", "/api/v1/models?limit=2", "Bearer k-read", "/api/v1/models?limit=2", [][2]string{{"Authorization", "Bearer k-read"}}},
		{"a ?token= key", "/api/v1/models?limit=2&token=k-read", "", "/api/v1/models?limit=2&token=k-read", nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			w, node, trpcNode, reg := run(t, tc.target, tc.headers)
			if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo {
				t.Fatalf("precondition: code=%d served-by=%q, want Go's 200", w.Code, w.Header().Get(ServedByHeader))
			}
			if node.callCount() != 1 || trpcNode.callCount() != 0 {
				t.Fatalf("replays = %d (v1), %d (tRPC), want 1, 0", node.callCount(), trpcNode.callCount())
			}
			if got := node.headers[0].Get("Authorization"); got != tc.wantAuth {
				t.Fatalf("replayed Authorization = %q, want %q", got, tc.wantAuth)
			}
			if node.urls[0] != tc.wantURL || node.headers[0].Get(ParityReplayHeader) != "1" {
				t.Fatalf("replayed %q (marker %q), want %q with the replay marker", node.urls[0], node.headers[0].Get(ParityReplayHeader), tc.wantURL)
			}
			if v := v1ParityOutcome(t, reg, EndpointV1Models, ParityCompared); v != 1 {
				t.Fatalf("serve_parity{compared} = %v, want 1 (total %v)", v, v1ParityTotal(t, reg, EndpointV1Models))
			}
			if v := v1ParityOutcome(t, reg, EndpointV1Models, ParitySkippedCredential); v != 0 {
				t.Fatalf("serve_parity{skipped_credential} = %v, want 0", v)
			}
		})
	}
	t.Run("a handed-back key is not replayed", func(t *testing.T) {
		w, node, trpcNode, reg := run(t, "/api/v1/models?limit=2", [][2]string{{"Authorization", "Bearer k-full"}})
		if w.Code != http.StatusTeapot {
			t.Fatalf("precondition: code=%d, want the hand-back's 418", w.Code)
		}
		if node.callCount() != 0 || trpcNode.callCount() != 0 || v1ParityTotal(t, reg, EndpointV1Models) != 0 {
			t.Fatalf("replays %d/%d outcomes %v, want 0, 0, 0", node.callCount(), trpcNode.callCount(), v1ParityTotal(t, reg, EndpointV1Models))
		}
	})
}

// parityReplaysCredential on the list: exactly the answered-key class; any other class (a signed-out
// answer, `[id]`'s api-key class) or a nil answer is no credentialed replay. Literal ledger.
func TestParityReplaysCredentialOnListKeyAnswers(t *testing.T) {
	if V1ModelsViewerAPIKeySignedOut != "api-key-signed-out" { //nolint:gosec // G101: a metric label value, not a credential
		t.Fatalf("V1ModelsViewerAPIKeySignedOut = %q", V1ModelsViewerAPIKeySignedOut)
	}
	for _, c := range []struct {
		endpoint, class string
		want            bool
	}{
		{EndpointV1Models, V1ModelsViewerAPIKeySignedOut, true},
		{EndpointV1Models, "", false},
		{EndpointV1Models, V1ViewerAPIKey, false},
		{EndpointV1ModelsID, V1ModelsViewerAPIKeySignedOut, false},
		{EndpointV1Images, V1ModelsViewerAPIKeySignedOut, false},
	} {
		if got := parityReplaysCredential(c.endpoint, nil, &computed{viewerClass: c.class}); got != c.want {
			t.Errorf("%s / %q: %v, want %v", c.endpoint, c.class, got, c.want)
		}
	}
	if parityReplaysCredential(EndpointV1Models, nil, nil) {
		t.Error("a nil answer replays")
	}
}
