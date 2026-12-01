package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"
)

// Session cookies on the public GET /api/v1/models list (FEED_GO_V1_MODELS_SERVE_SESSION_ANON; DESIGN.md
// §16.13). MixedAuthEndpoint reads the cookie with getApiAuthSession({ whenBanned: 'refuse' }) and the
// handler searches with that session's user, or with none. Off (the default) every session cookie is
// handed back (`v1-models-session-cookie`).

// listSessionCount is feed_go_v1_models_list_session_total{feed_endpoint="v1-models", class}; a
// missing series fails, so a zero is always a read of an exported series.
func listSessionCount(t *testing.T, reg *prometheus.Registry, class string) float64 {
	t.Helper()
	v, found := metricValue(t, reg, "feed_go_v1_models_list_session_total", map[string]string{"feed_endpoint": EndpointV1Models, "class": class})
	if !found {
		t.Fatalf("feed_go_v1_models_list_session_total{class=%q} is not exported", class)
	}
	return v
}

// assertListSessionCounts holds every class of feed_go_v1_models_list_session_total at 0 except want
// ("" = none), which reads 1.
func assertListSessionCounts(t *testing.T, reg *prometheus.Registry, want string) {
	t.Helper()
	for _, c := range V1ModelsListSessionClasses {
		w := 0.0
		if c == want {
			w = 1
		}
		if n := listSessionCount(t, reg, c); n != w {
			t.Fatalf("list_session{class=%s} = %v, want %v", c, n, w)
		}
	}
}

// With the switch on, the cookie is read with the real resolver (a JWKS-verified hub token, the session
// cache): a cookie that resolves to nobody (a token that does not verify; a session cookie name the host
// does not read) is answered with the signed-out body (the port runs once, no hand-back) and the
// credentialed headers PublicEndpoint and MixedAuthEndpoint set for any session cookie; a user is handed
// back `v1-models-session`, a banned user `v1-models-session-banned` (Node's 403), a resolve that falls
// back under its own reason (`session-cache-miss`), each before the port runs. Every request is counted
// once under its class. Every served row is red on the pre-change code (`v1-models-session-cookie`).
func TestServeV1ModelsListSessionAnon(t *testing.T) {
	f := newComputeFixture(t)
	const list = "/api/v1/models?limit=2"
	cases := []struct {
		name   string
		cookie string
		reason string // "" = served
		class  string
	}{
		{"a token that does not verify: nobody", "civ-token=not-a-token", "", V1ModelsListSessionUnresolved},
		{"a session cookie name the host does not read: nobody", "__Secure-civitai-token=x", "", V1ModelsListSessionUnresolved},
		{"a user: handed back", "civ-token=" + f.token(t, 42), "v1-models-session", V1ModelsListSessionResolved},
		{"a moderator: handed back", "civ-token=" + f.token(t, 7), "v1-models-session", V1ModelsListSessionResolved},
		{"a banned user: Node's 403, handed back", "civ-token=" + f.token(t, 43), "v1-models-session-banned", V1ModelsListSessionBanned},
		{"a user the session cache does not hold: the resolver's fallback", "civ-token=" + f.token(t, 99), "session-cache-miss", V1ModelsListSessionError},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, computes := serveV1Server(t, reg, true)
			s.Resolver = f.s.Resolver
			s.V1ListAnonSessions = true
			w := httptest.NewRecorder()
			s.ServeV1ModelsHTTP(w, v1Request(list, map[string]string{"Cookie": "theme=dark; " + tc.cookie}))
			assertListSessionCounts(t, reg, tc.class)
			if tc.reason != "" {
				if w.Code != http.StatusTeapot || up.count() != 1 || *computes != 0 {
					t.Fatalf("code=%d proxied=%d computes=%d, want 418, 1, 0", w.Code, up.count(), *computes)
				}
				if n := v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": tc.reason}); n != 1 {
					t.Fatalf("fallback{%s} = %v, want 1", tc.reason, n)
				}
				return
			}
			if w.Code != http.StatusOK || up.count() != 0 || *computes != 1 || w.Header().Get(ServedByHeader) != ServedByGo || w.Body.String() != v1ListBody {
				t.Fatalf("code=%d proxied=%d computes=%d served-by=%q body=%q, want Go's 200 with the list body", w.Code, up.count(), *computes, w.Header().Get(ServedByHeader), w.Body.String())
			}
			if cc, vary := w.Header().Get("Cache-Control"), w.Header().Get("Vary"); cc != privateCacheControl || vary != "Authorization, Cookie" {
				t.Fatalf("Cache-Control %q Vary %q, want %q and the credentialed Vary", cc, vary, privateCacheControl)
			}
		})
	}
}

// The port reads the signed-out resolution v1ListSession recorded (auth.WithResolved), not the cookie
// again: the resolver's session read happens once per request, and the compute's own Resolve answers
// nobody with no error.
func TestServeV1ModelsListSessionResolvesOnce(t *testing.T) {
	f := newComputeFixture(t)
	reg := prometheus.NewRegistry()
	s, _, computes := serveV1Server(t, reg, true)
	s.Resolver = f.s.Resolver
	s.V1ListAnonSessions = true
	var inCompute []string
	inner := s.computeV1ModelsFn
	s.computeV1ModelsFn = func(ctx context.Context, r *http.Request) (*computed, error) {
		// A token that would resolve to user 42 if read: the recorded resolution must win.
		r2 := r.Clone(ctx)
		r2.Header.Set("Cookie", "civ-token="+f.token(t, 42))
		u, err := s.Resolver.Resolve(ctx, r2)
		switch {
		case err != nil:
			inCompute = append(inCompute, "error")
		case u != nil:
			inCompute = append(inCompute, "user")
		default:
			inCompute = append(inCompute, "nobody")
		}
		return inner(ctx, r)
	}
	w := httptest.NewRecorder()
	s.ServeV1ModelsHTTP(w, v1Request("/api/v1/models?limit=2", map[string]string{"Cookie": "civ-token=not-a-token"}))
	if w.Code != http.StatusOK || *computes != 1 || len(inCompute) != 1 || inCompute[0] != "nobody" {
		t.Fatalf("code=%d computes=%d compute's Resolve=%v, want 200, 1, [nobody]", w.Code, *computes, inCompute)
	}
}

// What the switch does not lift: an `etag` query (MixedAuthEndpoint's database check) and a conditional
// request this service does not decide still fall back first, with no session read; an API credential
// beside a cookie is decided as before (Node reads the key and never the cookie): with
// FEED_GO_V1_MODELS_SERVE_CREDENTIAL off it is `bearer-token`, with it on the serve-only cookie
// hand-back. Nothing is counted under any class.
func TestServeV1ModelsListSessionAnonLeavesTheRest(t *testing.T) {
	f := newComputeFixture(t)
	const list = "/api/v1/models?limit=2"
	cases := []struct {
		name       string
		target     string
		headers    map[string]string
		credential bool
		reason     string
	}{
		{"an etag query", list + "&etag=abc", map[string]string{"Cookie": "civ-token=not-a-token"}, false, "v1-models-etag"},
		{"an unreadable conditional request", list, map[string]string{"Cookie": "civ-token=not-a-token", "If-None-Match": "\"a\xff\""}, false, "v1-models-conditional"},
		{"a key and a cookie, the credential switch off", list, map[string]string{"Cookie": "civ-token=not-a-token", "Authorization": "Bearer k-read"}, false, "bearer-token"},
		{"a ?token= and a cookie, the credential switch off", list + "&token=k-read", map[string]string{"Cookie": "civ-token=not-a-token"}, false, "bearer-token"},
		{"a key and a cookie, the credential switch on", list, map[string]string{"Cookie": "civ-token=not-a-token", "Authorization": "Bearer k-read"}, true, "v1-models-session-cookie"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, computes := serveV1Server(t, reg, true)
			if tc.credential {
				s.Resolver, _ = v1BearerResolver(t)
				s.V1ModelsServeCredential = true
			} else {
				s.Resolver = f.s.Resolver
			}
			s.V1ListAnonSessions = true
			w := httptest.NewRecorder()
			s.ServeV1ModelsHTTP(w, v1Request(tc.target, tc.headers))
			if w.Code != http.StatusTeapot || up.count() != 1 || *computes != 0 {
				t.Fatalf("code=%d proxied=%d computes=%d, want 418, 1, 0", w.Code, up.count(), *computes)
			}
			if n := v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": tc.reason}); n != 1 {
				t.Fatalf("fallback{%s} = %v, want 1", tc.reason, n)
			}
			assertListSessionCounts(t, reg, "")
		})
	}
}

// Off (the default), a session cookie is handed back before anything is computed or resolved, whatever
// it would resolve to, and nothing is counted. Invariant guard for the default (the pre-change code
// answered it the same), not regression coverage.
func TestServeV1ModelsListSessionAnonOff(t *testing.T) {
	f := newComputeFixture(t)
	reg := prometheus.NewRegistry()
	s, up, computes := serveV1Server(t, reg, true)
	s.Resolver = f.s.Resolver
	s.ServeV1ModelsHTTP(httptest.NewRecorder(), v1Request("/api/v1/models?limit=2", map[string]string{"Cookie": "civ-token=not-a-token"}))
	if up.count() != 1 || *computes != 0 || v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": "v1-models-session-cookie"}) != 1 {
		t.Fatalf("proxied=%d computes=%d, want 1 handed back v1-models-session-cookie, 0 computed", up.count(), *computes)
	}
	assertListSessionCounts(t, reg, "")
}

// `[id]` reads no session (PublicEndpoint): the switch changes nothing there, and nothing is counted.
func TestServeV1ModelsListSessionAnonNotOnID(t *testing.T) {
	f := newComputeFixture(t)
	reg := prometheus.NewRegistry()
	s, up, computes := serveV1Server(t, reg, true)
	s.Resolver = f.s.Resolver
	s.V1ListAnonSessions = true
	w := httptest.NewRecorder()
	s.ServeV1ModelsIDHTTP(w, v1Request("/api/v1/models/42", map[string]string{"Cookie": "civ-token=" + f.token(t, 42)}))
	if w.Code != http.StatusOK || up.count() != 0 || *computes != 1 {
		t.Fatalf("code=%d proxied=%d computes=%d, want Go's 200", w.Code, up.count(), *computes)
	}
	assertListSessionCounts(t, reg, "")
}

// A served unresolved-cookie answer is replayed by the serve-side parity sampler like any other served
// answer, with the request's own cookies: Node resolves the same cookie, so a cookie it reads as a user
// shows as a difference. Compared and matched against Node's credentialed answer.
func TestServeV1ModelsListSessionAnonIsReplayed(t *testing.T) {
	f := newComputeFixture(t)
	reg := prometheus.NewRegistry()
	node := restAnswer(http.StatusOK, v1ListBody, privateCacheControl, v1ListETag)
	node.respHdr["Vary"] = "Authorization, Cookie"
	s, _ := v1ParitySrv(t, reg, node)
	s.Resolver = f.s.Resolver
	s.V1ListAnonSessions = true
	const cookie = "civ-token=not-a-token"
	w := httptest.NewRecorder()
	s.ServeV1ModelsHTTP(w, v1Request("/api/v1/models?limit=2", map[string]string{"Cookie": cookie}))
	s.shadows.Wait()
	if w.Header().Get(ServedByHeader) != ServedByGo {
		t.Fatalf("precondition: not served by Go (code %d)", w.Code)
	}
	if node.callCount() != 1 || node.headers[0].Get("Cookie") != cookie {
		t.Fatalf("replays=%d cookie=%q, want 1 with %q", node.callCount(), node.headers, cookie)
	}
	if v := compareCount(t, reg, EndpointV1Models, "match", SourceServeParity); v != 1 {
		t.Fatalf("compare{match,serve-parity} = %v, want 1", v)
	}
	if v, _ := metricValue(t, reg, "feed_go_shadow_response_total", map[string]string{"feed_endpoint": EndpointV1Models, "result": "match", SourceLabel: SourceServeParity}); v != 1 {
		t.Fatalf("response{match,serve-parity} = %v, want 1", v)
	}
}

// Every class is exported from the start on the list, reading 0, and on no other route. The class
// names are a literal ledger (they are the metric's label values).
func TestV1ModelsListSessionIsSeeded(t *testing.T) {
	want := []string{"unresolved", "resolved", "banned", "error", "signed-in"}
	if len(V1ModelsListSessionClasses) != len(want) {
		t.Fatalf("classes %v, want %v", V1ModelsListSessionClasses, want)
	}
	for i, c := range want {
		if V1ModelsListSessionClasses[i] != c {
			t.Fatalf("classes %v, want %v", V1ModelsListSessionClasses, want)
		}
	}
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	for _, c := range want {
		v, found := metricValue(t, reg, "feed_go_v1_models_list_session_total", map[string]string{"feed_endpoint": EndpointV1Models, "class": c})
		if !found || v != 0 {
			t.Errorf("list_session{%s} = %v found=%v, want an exported 0", c, v, found)
		}
		if _, found := metricValue(t, reg, "feed_go_v1_models_list_session_total", map[string]string{"feed_endpoint": EndpointV1ModelsID, "class": c}); found {
			t.Errorf("list_session{v1-models-id,%s} exists, want none", c)
		}
	}
}
