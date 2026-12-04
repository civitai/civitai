package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// FEED_GO_V1_ANSWER_UNKNOWN_KEY (Server.V1AnswerUnknownKey): an API key the primary has no ApiKey row
// for, on the three public v1 routes. Node's getSessionFromBearerToken returns null for it, and each
// route then answers the signed-out body with the credentialed headers (never a 401). `k-unknown` is a
// fake: no principal-cache entry, and the primary (noKeyRows) has no row for it. Every "on" row that
// is answered is red before the switch existed, where the same request was handed back
// `bearer-key-unknown` (or `v1-images-query-token-miss`).

// noKeyRows is a primary with no ApiKey row at all, counting the reads it answers.
func noKeyRows(reads *atomic.Int32) *testkit.DB {
	cols := []string{"id", "userId", "tokenScope", "tokenScopeWide", "lastUsedAt", "buzzLimit", "clientId", "type", "expiresAt"}
	return &testkit.DB{Routes: []testkit.Route{{Match: `FROM "ApiKey"`, Rows: func([]any) (*testkit.Rows, error) {
		reads.Add(1)
		return testkit.NewRows(cols), nil
	}}}}
}

// unknownKeyCounts reads feed_go_v1_unknown_key_total on endpoint for every outcome; a missing series
// fails, so a zero is always a read of an exported series.
func unknownKeyCounts(t *testing.T, reg *prometheus.Registry, endpoint string) map[string]float64 {
	t.Helper()
	out := map[string]float64{}
	for _, o := range []string{"signed-out", "cookie", "off"} {
		v, found := metricValue(t, reg, "feed_go_v1_unknown_key_total", map[string]string{"feed_endpoint": endpoint, "outcome": o})
		if !found {
			t.Fatalf("feed_go_v1_unknown_key_total{%s,%s} is not exported", endpoint, o)
		}
		out[o] = v
	}
	return out
}

// wantUnknownKeyCount fails unless exactly outcome (or nothing, for "") was counted once on endpoint.
func wantUnknownKeyCount(t *testing.T, reg *prometheus.Registry, endpoint, outcome string) {
	t.Helper()
	for o, n := range unknownKeyCounts(t, reg, endpoint) {
		want := 0.0
		if o == outcome {
			want = 1
		}
		if n != want {
			t.Fatalf("unknown_key{%s,%s} = %v, want %v", endpoint, o, n, want)
		}
	}
}

// GET /api/v1/images: the handler's getApiAuthSession takes the bearer's null and reads no cookie, so
// an unknown key in the header is the signed-out page (anonFeedQuery: no viewer), a session cookie or
// not. A `?token=` with no row may be the webhook token: signed out with no session cookie, handed back
// with one. Off, each is the hand-back it always was. A key the principal cache holds is untouched, and
// a miss that was never read (no primary) stays `bearer-key-cache-miss`.
func TestServeV1ImagesUnknownKey(t *testing.T) {
	const anonBody = `{"items":[],"metadata":{}}`
	for _, c := range []struct {
		name, query, authz, cookie string
		on, primary                bool
		feed, reason, outcome      string // reason "" = served with feed as the feed query
		reads                      int32
	}{
		{"header, on: signed out", "", "Bearer k-unknown", "", true, true, anonFeedQuery, "", "signed-out", 1},
		{"header and a session cookie, on: still signed out (Node reads no cookie)", "", "Bearer k-unknown", "__Secure-civ-token=t", true, true, anonFeedQuery, "", "signed-out", 1},
		{"header, off: handed back as before", "", "Bearer k-unknown", "", false, true, "", "bearer-key-unknown", "off", 1},
		{"?token=, on: signed out", "&token=k-unknown", "", "", true, true, anonFeedQuery, "", "signed-out", 1},
		{"?token= and a session cookie, on: may be the webhook token", "&token=k-unknown", "", "__Secure-civ-token=t", true, true, "", "v1-unknown-key-cookie", "cookie", 1},
		{"?token=, off: handed back as before", "&token=k-unknown", "", "", false, true, "", "v1-images-query-token-miss", "off", 1},
		{"a cached key, on: its own page, nothing counted", "", "Bearer k-full-user", "", true, true, ownerFeedQuery, "", "", 0},
		{"no primary, on: never read, still a cache miss", "", "Bearer k-unknown", "", true, false, "", "bearer-key-cache-miss", "", 0},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, _ := serveV1ImagesServer(t, reg, true)
			s.computeV1Fn = nil
			resolver, _ := bearerResolver(t)
			reads := &atomic.Int32{}
			if c.primary {
				resolver.APIKeys.Primary = noKeyRows(reads)
			}
			rec := &recordingFeed{}
			s.Resolver, s.V1, s.ServeV1ImagesBearer, s.ServeV1ImagesQueryToken = resolver, keyedV1Deps(rec), true, true
			s.ServeV1ImagesSession = true
			s.V1AnswerUnknownKey = c.on
			headers := map[string]string{}
			if c.authz != "" {
				headers["Authorization"] = c.authz
			}
			if c.cookie != "" {
				headers["Cookie"] = c.cookie
			}
			w := httptest.NewRecorder()
			s.ServeV1ImagesHTTP(w, v1Request("/api/v1/images?userId=42"+c.query, headers))
			if n := reads.Load(); n != c.reads {
				t.Fatalf("primary reads = %d, want %d", n, c.reads)
			}
			wantUnknownKeyCount(t, reg, EndpointV1Images, c.outcome)
			if c.reason != "" {
				if up.count() != 1 || imagesCount(t, reg, "feed_go_fallback_total", map[string]string{"mode": "serve", "reason": c.reason}) != 1 {
					t.Fatalf("code %d proxied %d, want 1 hand-back with reason %s", w.Code, up.count(), c.reason)
				}
				return
			}
			if w.Code != http.StatusOK || up.count() != 0 || w.Header().Get(ServedByHeader) != ServedByGo || rec.last() != c.feed {
				t.Fatalf("code %d proxied %d served-by %q feed query %q, want 200 0 go %q", w.Code, up.count(), w.Header().Get(ServedByHeader), rec.last(), c.feed)
			}
			if c.feed == anonFeedQuery && w.Body.String() != anonBody {
				t.Fatalf("body %q, want the signed-out page %q", w.Body, anonBody)
			}
			for name, want := range map[string]string{"Vary": "Authorization, Cookie", "Cache-Control": "max-age=0, private, no-cache"} {
				if got := w.Header().Get(name); got != want {
					t.Fatalf("%s = %q, want %q (the credentialed arm)", name, got, want)
				}
			}
		})
	}
}

// The images page an unknown key gets is byte for byte the page a request with no credential gets
// (only the cache headers differ, which follow the credential, not the session).
func TestServeV1ImagesUnknownKeyBodyIsTheAnonymousBody(t *testing.T) {
	serve := func(headers map[string]string) *httptest.ResponseRecorder {
		reg := prometheus.NewRegistry()
		s, _, _ := serveV1ImagesServer(t, reg, true)
		s.computeV1Fn = nil
		resolver, _ := bearerResolver(t)
		resolver.APIKeys.Primary = noKeyRows(&atomic.Int32{})
		s.Resolver, s.V1, s.ServeV1ImagesBearer, s.V1AnswerUnknownKey = resolver, keyedV1Deps(&recordingFeed{}), true, true
		w := httptest.NewRecorder()
		s.ServeV1ImagesHTTP(w, v1Request("/api/v1/images?userId=42", headers))
		return w
	}
	key, anon := serve(map[string]string{"Authorization": "Bearer k-unknown"}), serve(nil)
	if key.Code != http.StatusOK || anon.Code != http.StatusOK || key.Body.String() != anon.Body.String() {
		t.Fatalf("unknown key %d %q, anonymous %d %q: want the same 200 body", key.Code, key.Body, anon.Code, anon.Body)
	}
}

// GET /api/v1/models (MixedAuthEndpoint): getApiAuthSession's null, so the handler searches with no
// viewer: the signed-out body with the credentialed headers, the key still counted class miss. An own
// list is still handed back (the handler's 401 there depends on the user); a session cookie is handed
// back before the credential is read.
func TestServeV1ModelsListUnknownKey(t *testing.T) {
	const list = "/api/v1/models?limit=2"
	for _, c := range []struct {
		name, target   string
		headers        [][2]string
		on             bool
		reason         string // "" = served
		class, outcome string // "" = nothing counted
	}{
		{"header, on: signed out", list, [][2]string{{"Authorization", "Bearer k-unknown"}}, true, "", auth.ListKeyMiss, "signed-out"},
		{"?token=, on: signed out", list + "&token=k-unknown", nil, true, "", auth.ListKeyMiss, "signed-out"},
		{"header, off: handed back as before", list, [][2]string{{"Authorization", "Bearer k-unknown"}}, false, "bearer-key-unknown", auth.ListKeyMiss, "off"},
		{"?token=, off: handed back as before", list + "&token=k-unknown", nil, false, "bearer-key-unknown", auth.ListKeyMiss, "off"},
		{"own list, on: handed back as any signed-out key's", list + "&hidden=true", [][2]string{{"Authorization", "Bearer k-unknown"}}, true, "v1-models-key-own-list", auth.ListKeyMiss, "signed-out"},
		{"a session cookie, on: the serve-only check first", list + "&token=k-unknown", [][2]string{{"Cookie", "__Secure-civ-token=x"}}, true, "v1-models-session-cookie", "", ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, computes := serveV1Server(t, reg, true)
			resolver, _ := v1BearerResolver(t)
			resolver.APIKeys.Primary = noKeyRows(&atomic.Int32{})
			s.Resolver, s.V1ModelsServeCredential, s.V1AnswerUnknownKey = resolver, true, c.on
			var signedOut []bool
			inner := s.computeV1ModelsFn
			s.computeV1ModelsFn = func(ctx context.Context, r *http.Request) (*computed, error) {
				signedOut = append(signedOut, listSignedOut(ctx))
				return inner(ctx, r)
			}
			req := v1Request(c.target, nil)
			for _, h := range c.headers {
				req.Header.Add(h[0], h[1])
			}
			w := httptest.NewRecorder()
			s.ServeV1ModelsHTTP(w, req)
			for _, class := range auth.ListKeyClasses {
				want := 0.0
				if class == c.class {
					want = 1
				}
				if n := listKeyCount(t, reg, class); n != want {
					t.Fatalf("class %s = %v, want %v", class, n, want)
				}
			}
			wantUnknownKeyCount(t, reg, EndpointV1Models, c.outcome)
			if c.reason != "" {
				if w.Code != http.StatusTeapot || up.count() != 1 || *computes != 0 {
					t.Fatalf("code=%d proxied=%d computes=%d, want 418, 1, 0", w.Code, up.count(), *computes)
				}
				if n := v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": c.reason}); n != 1 {
					t.Fatalf("%s = %v, want 1", c.reason, n)
				}
				return
			}
			if w.Code != http.StatusOK || up.count() != 0 || *computes != 1 || len(signedOut) != 1 || !signedOut[0] {
				t.Fatalf("code=%d proxied=%d computes=%d signedOut=%v, want 200, 0, 1, [true]", w.Code, up.count(), *computes, signedOut)
			}
			if w.Body.String() != `{"items":[{"id":1}],"metadata":{}}` {
				t.Fatalf("body %q, want the signed-out body", w.Body)
			}
			for name, want := range map[string]string{
				ServedByHeader:  ServedByGo,
				"Vary":          "Authorization, Cookie",
				"Cache-Control": "max-age=0, private, no-cache",
				"ETag":          `"vi1v4hbjily"`,
			} {
				if got := w.Header().Get(name); got != want {
					t.Fatalf("%s = %q, want %q", name, got, want)
				}
			}
		})
	}
}

// GET /api/v1/models/[id] (withBlockScope over PublicEndpoint): resolveHubTokenClaims' null hands the
// request to PublicEndpoint, which reads no session: the body any caller gets, with the credentialed
// headers. Off, the hand-back it always was.
func TestServeV1ModelsIDUnknownKey(t *testing.T) {
	for _, c := range []struct {
		name    string
		on      bool
		reason  string
		outcome string
	}{
		{"on: the body any caller gets", true, "", "signed-out"},
		{"off: handed back as before", false, "bearer-key-unknown", "off"},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, computes := serveV1Server(t, reg, true)
			resolver, _ := v1BearerResolver(t)
			reads := &atomic.Int32{}
			resolver.APIKeys.Primary = noKeyRows(reads)
			s.Resolver, s.V1BearerAuth, s.V1AnswerUnknownKey = resolver, true, c.on
			var decided []bool
			inner := s.computeV1ModelsFn
			s.computeV1ModelsFn = func(ctx context.Context, r *http.Request) (*computed, error) {
				decided = append(decided, credentialDecided(ctx))
				return inner(ctx, r)
			}
			w := httptest.NewRecorder()
			s.ServeV1ModelsIDHTTP(w, v1Request("/api/v1/models/42", map[string]string{"Authorization": "Bearer k-unknown"}))
			if reads.Load() != 1 {
				t.Fatalf("primary reads = %d, want 1", reads.Load())
			}
			wantUnknownKeyCount(t, reg, EndpointV1ModelsID, c.outcome)
			if c.reason != "" {
				if w.Code != http.StatusTeapot || up.count() != 1 || *computes != 0 {
					t.Fatalf("code=%d proxied=%d computes=%d, want 418, 1, 0", w.Code, up.count(), *computes)
				}
				if n := v1Count(t, reg, EndpointV1ModelsID, "feed_go_fallback_total", map[string]string{"reason": c.reason}); n != 1 {
					t.Fatalf("%s = %v, want 1", c.reason, n)
				}
				return
			}
			if w.Code != http.StatusOK || up.count() != 0 || *computes != 1 || len(decided) != 1 || !decided[0] {
				t.Fatalf("code=%d proxied=%d computes=%d decided=%v, want 200, 0, 1, [true]", w.Code, up.count(), *computes, decided)
			}
			if w.Body.String() != `{"id":42,"name":"a"}` {
				t.Fatalf("body %q, want the body any caller gets", w.Body)
			}
			for name, want := range map[string]string{
				ServedByHeader:  ServedByGo,
				"Vary":          "Authorization, Cookie",
				"Cache-Control": "private, no-store",
			} {
				if got := w.Header().Get(name); got != want {
					t.Fatalf("%s = %q, want %q", name, got, want)
				}
			}
		})
	}
}

// Every outcome is exported from the start on the three v1 routes, reading 0, and on no other route;
// the outcome set is a literal ledger.
func TestV1UnknownKeyIsSeeded(t *testing.T) {
	if want := []string{"signed-out", "cookie", "off"}; len(V1UnknownKeyOutcomes) != len(want) ||
		V1UnknownKeyOutcomes[0] != want[0] || V1UnknownKeyOutcomes[1] != want[1] || V1UnknownKeyOutcomes[2] != want[2] {
		t.Fatalf("V1UnknownKeyOutcomes = %v, want %v", V1UnknownKeyOutcomes, want)
	}
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	for _, e := range []string{EndpointV1Images, EndpointV1Models, EndpointV1ModelsID} {
		for o, n := range unknownKeyCounts(t, reg, e) {
			if n != 0 {
				t.Errorf("unknown_key{%s,%s} = %v, want 0", e, o, n)
			}
		}
	}
	if _, found := metricValue(t, reg, "feed_go_v1_unknown_key_total", map[string]string{"feed_endpoint": EndpointInfinite, "outcome": "off"}); found {
		t.Errorf("seeded on %s", EndpointInfinite)
	}
}
