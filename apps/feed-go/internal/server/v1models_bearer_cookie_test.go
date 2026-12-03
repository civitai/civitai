package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync/atomic"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
)

// FEED_GO_V1_MODELS_SERVE_BEARER_WITH_COOKIE on the public list. Node (MixedAuthEndpoint ->
// getApiAuthSession -> getServerAuthSession -> resolveSession) reads the token with
// readRequestBearerToken and, when it gives one, takes the session from getSessionFromBearerToken alone:
// the cookies are never read. requestCarriesCallerCredentials is already true on the Authorization
// header, so the cookie moves neither Vary nor Cache-Control. So a request whose Authorization header
// carries a token is answered as that header alone, a session cookie or not. Every shape where Node
// does read the cookie despite an Authorization line (no token part, an empty header beside a
// `?token=` that may be the webhook token) and a `?token=` with no header stay handed back
// `v1-models-session-cookie`, as does every shape with the switch off.

// bearerCookieServer is serveV1Server with the list's credential path on, the bearer resolver whose
// session-cookie read is counted (CookieNames runs first on every cookie read: auth.Resolver.Resolve),
// and the compute recording whether the port was told to answer signed out.
func bearerCookieServer(t *testing.T, reg *prometheus.Registry, on bool) (s *Server, up *v1Upstream, computes *int, cookieReads *atomic.Int32, signedOut *[]bool) {
	t.Helper()
	s, up, computes = serveV1Server(t, reg, true)
	res, _ := v1BearerResolver(t)
	cookieReads = &atomic.Int32{}
	res.CookieNames = func(string) []string {
		cookieReads.Add(1)
		return []string{"__Secure-civ-token"}
	}
	s.Resolver = res
	s.V1ModelsServeCredential = true
	s.V1ModelsServeBearerWithCookie = on
	signedOut = &[]bool{}
	inner := s.computeV1ModelsFn
	s.computeV1ModelsFn = func(ctx context.Context, r *http.Request) (*computed, error) {
		*signedOut = append(*signedOut, listSignedOut(ctx))
		return inner(ctx, r)
	}
	return s, up, computes, cookieReads, signedOut
}

// The session cookie names Node's requestCarriesCallerCredentials reads (SESSION_COOKIE_NAMES).
var bearerCookieNames = []string{"__Host-civ-token", "__Secure-civ-token", "civ-token", "__Secure-civitai-token", "civitai-token"}

// bearerCookieSwitches are the list switches a bearerCookieCase turns: off is the new switch off.
type bearerCookieSwitches struct{ off, keyNone, sessions bool }

type bearerCookieCase struct {
	name    string
	target  string
	headers [][2]string
	sw      bearerCookieSwitches
	reason  string // "" = served signed out
	cc      string // the served answer's Cache-Control
}

func TestServeV1ModelsListBearerWithCookie(t *testing.T) {
	const list = "/api/v1/models?limit=2"
	type sw = bearerCookieSwitches
	cases := []bearerCookieCase{
		// Served: the header gave a token, so Node never reads the cookie.
		{"a ReadOnly key and a session cookie", list, [][2]string{{"Authorization", "Bearer k-read"}, {"Cookie", "__Secure-civ-token=x"}}, sw{}, "", "max-age=0, private, no-cache"},
		{"another scheme with a token part", list, [][2]string{{"Authorization", "Basic k-read"}, {"Cookie", "civ-token=x"}}, sw{}, "", "max-age=0, private, no-cache"},
		{"a header key beside a ?token=: the header wins", list + "&token=k-unknown", [][2]string{{"Authorization", "Bearer k-read"}, {"Cookie", "civ-token=x"}}, sw{}, "", "max-age=0, private, no-cache"},
		{"nsfw: the handler's own Cache-Control", list + "&nsfw=true", [][2]string{{"Authorization", "Bearer k-read"}, {"Cookie", "civ-token=x"}}, sw{}, "", "private, no-store"},
		{"the cookie among others on two lines", list, [][2]string{{"Authorization", "Bearer k-read"}, {"Cookie", "a=1"}, {"Cookie", "b=2; __Secure-civ-token=x"}}, sw{}, "", "max-age=0, private, no-cache"},
		{"every session switch on: the cookie still unread", list, [][2]string{{"Authorization", "Bearer k-read"}, {"Cookie", "__Secure-civ-token=x"}}, sw{keyNone: true, sessions: true}, "", "max-age=0, private, no-cache"},
		// A delegate agent's key beside the user's own session cookie: answered as the key alone, signed
		// out. The cookie never lends the agent the user's session.
		{"a delegate key and a session cookie", list, [][2]string{{"Authorization", "Bearer k-delegate"}, {"Cookie", "__Secure-civ-token=x"}}, sw{}, "", "max-age=0, private, no-cache"},
		{"a delegate key and a session cookie, every session switch on", list, [][2]string{{"Authorization", "Bearer k-delegate"}, {"Cookie", "__Secure-civ-token=x"}}, sw{keyNone: true, sessions: true}, "", "max-age=0, private, no-cache"},
		// Handed back: Node reads the cookie, or this service cannot tell whether it does.
		{"off", list, [][2]string{{"Authorization", "Bearer k-read"}, {"Cookie", "__Secure-civ-token=x"}}, sw{off: true}, "v1-models-session-cookie", ""},
		{"the scheme alone", list, [][2]string{{"Authorization", "Bearer"}, {"Cookie", "__Secure-civ-token=x"}}, sw{}, "v1-models-session-cookie", ""},
		{"the scheme and a space", list, [][2]string{{"Authorization", "Bearer "}, {"Cookie", "__Secure-civ-token=x"}}, sw{}, "v1-models-session-cookie", ""},
		{"two spaces before the key", list, [][2]string{{"Authorization", "Bearer  k-read"}, {"Cookie", "__Secure-civ-token=x"}}, sw{}, "v1-models-session-cookie", ""},
		{"a scheme with no token part", list, [][2]string{{"Authorization", "Token"}, {"Cookie", "__Secure-civ-token=x"}}, sw{}, "v1-models-session-cookie", ""},
		{"the scheme alone, key-none on, sessions off", list, [][2]string{{"Authorization", "Bearer"}, {"Cookie", "__Secure-civ-token=x"}}, sw{keyNone: true}, "v1-models-key-none", ""},
		{"a ?token= (maybe the webhook token)", list + "&token=k-read", [][2]string{{"Cookie", "__Secure-civ-token=x"}}, sw{}, "v1-models-session-cookie", ""},
		{"an empty header, a ?token=", list + "&token=k-read", [][2]string{{"Authorization", ""}, {"Cookie", "__Secure-civ-token=x"}}, sw{}, "v1-models-session-cookie", ""},
		{"two Authorization lines", list, [][2]string{{"Authorization", "Bearer k-read"}, {"Authorization", "Basic x"}, {"Cookie", "__Secure-civ-token=x"}}, sw{}, "v1-models-session-cookie", ""},
		{"an etag query: still the serve-only check", list + "&etag=abc", [][2]string{{"Authorization", "Bearer k-read"}, {"Cookie", "__Secure-civ-token=x"}}, sw{}, "v1-models-etag", ""},
		{"no credential at all", list, [][2]string{{"Cookie", "__Secure-civ-token=x"}}, sw{}, "v1-models-session-cookie", ""},
	}
	named := make([]bearerCookieCase, 0, len(bearerCookieNames))
	for _, name := range bearerCookieNames {
		named = append(named, bearerCookieCase{"cookie " + name, list, [][2]string{{"Authorization", "Bearer k-read"}, {"Cookie", name + "=x"}}, sw{}, "", "max-age=0, private, no-cache"})
	}
	for _, tc := range append(cases, named...) {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, computes, cookieReads, signedOut := bearerCookieServer(t, reg, !tc.sw.off)
			s.V1ModelsServeKeyNone = tc.sw.keyNone
			s.V1ListAnonSessions, s.V1ListSignedIn = tc.sw.sessions, tc.sw.sessions
			req := v1Request(tc.target, nil)
			for _, h := range tc.headers {
				req.Header.Add(h[0], h[1])
			}
			w := httptest.NewRecorder()
			s.ServeV1ModelsHTTP(w, req)
			if n := cookieReads.Load(); n != 0 {
				t.Fatalf("the session cookie was read %d times, want 0", n)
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
			if w.Code != http.StatusOK || up.count() != 0 || *computes != 1 || len(*signedOut) != 1 || !(*signedOut)[0] {
				t.Fatalf("code=%d proxied=%d computes=%d signedOut=%v, want 200, 0, 1, [true]", w.Code, up.count(), *computes, *signedOut)
			}
			if w.Body.String() != `{"items":[{"id":1}],"metadata":{}}` {
				t.Fatalf("body %q, want the signed-out body", w.Body)
			}
			if n := listKeyCount(t, reg, auth.ListKeyScoped); n != 1 {
				t.Fatalf("class scoped = %v, want 1", n)
			}
			for name, want := range map[string]string{
				ServedByHeader:  ServedByGo,
				"Vary":          "Authorization, Cookie",
				"Cache-Control": tc.cc,
				"ETag":          `"vi1v4hbjily"`,
			} {
				if got := w.Header().Get(name); got != want {
					t.Fatalf("%s = %q, want %q", name, got, want)
				}
			}
		})
	}
}

// With the switch on, a request whose Authorization header carries a token is decided exactly as the
// same request with no cookie: the same status, body, headers, fallback reason and key class, for every
// key shape the credential path decides (signed out, handed back with its own reason). Each row also
// pins the no-cookie answer, so a change to the bearer path alone cannot pass as agreement.
func TestServeV1ModelsListBearerWithCookieMatchesBearerAlone(t *testing.T) {
	const list = "/api/v1/models?limit=2"
	cases := []struct {
		name, target, authz string
		provider            bool
		reason, class       string // reason "" = served signed out
	}{
		{"a ReadOnly key", list, "Bearer k-read", false, "", auth.ListKeyScoped},
		{"a moderator's ReadOnly key", list, "Bearer k-mod", false, "", auth.ListKeyScoped},
		{"a full-scope key", list, "Bearer k-full", false, "v1-models-key-full", auth.ListKeyFull},
		{"a banned user's full key", list, "Bearer k-banned", false, "v1-models-key-full", auth.ListKeyFull},
		{"an unknown key", list, "Bearer k-unknown", false, "bearer-key-cache-miss", auth.ListKeyMiss},
		{"a lastUsedAt write due", list, "Bearer k-due", false, "bearer-last-used", auth.ListKeyOther},
		{"a provider token, off", list, "Bearer github:x", false, "v1-models-key-provider", auth.ListKeyOther},
		{"a provider token, on", list, "Bearer github:x", true, "", auth.ListKeyOther},
		{"a malformed key", list, "Bearer k-r\xe9ad", false, "bearer-malformed", auth.ListKeyOther},
		{"own list: hidden", list + "&hidden=true", "Bearer k-read", false, "v1-models-key-own-list", auth.ListKeyScoped},
		{"a delegate agent's key", list, "Bearer k-delegate", false, "", auth.ListKeyScoped},
		{"own list: hidden, a delegate agent's key", list + "&hidden=true", "Bearer k-delegate", false, "v1-models-key-own-list", auth.ListKeyScoped},
	}
	type answer struct {
		code                                int
		body, vary, cc, etag, served, class string
		reason                              float64
		proxied, computes                   int
	}
	run := func(t *testing.T, target, authz, cookie string, provider bool, reason string) answer {
		t.Helper()
		reg := prometheus.NewRegistry()
		srv, up, computes, cookieReads, _ := bearerCookieServer(t, reg, true)
		srv.V1ModelsServeKeyProvider = provider
		h := map[string]string{"Authorization": authz}
		if cookie != "" {
			h["Cookie"] = cookie
		}
		w := httptest.NewRecorder()
		srv.ServeV1ModelsHTTP(w, v1Request(target, h))
		if n := cookieReads.Load(); n != 0 {
			t.Fatalf("the session cookie was read %d times, want 0", n)
		}
		a := answer{code: w.Code, body: w.Body.String(), vary: w.Header().Get("Vary"), cc: w.Header().Get("Cache-Control"),
			etag: w.Header().Get("ETag"), served: w.Header().Get(ServedByHeader), proxied: up.count(), computes: *computes}
		for _, c := range auth.ListKeyClasses {
			if listKeyCount(t, reg, c) == 1 {
				a.class = c
			}
		}
		if reason != "" {
			a.reason = v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": reason})
		}
		return a
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			alone := run(t, tc.target, tc.authz, "", tc.provider, tc.reason)
			if alone.class != tc.class {
				t.Fatalf("bearer alone: class %q, want %q", alone.class, tc.class)
			}
			if tc.reason != "" && (alone.code != http.StatusTeapot || alone.reason != 1 || alone.proxied != 1) {
				t.Fatalf("bearer alone: %+v, want handed back %s", alone, tc.reason)
			}
			if tc.reason == "" && (alone.code != http.StatusOK || alone.served != ServedByGo || alone.vary != "Authorization, Cookie") {
				t.Fatalf("bearer alone: %+v, want served with the credentialed Vary", alone)
			}
			for _, name := range bearerCookieNames {
				if with := run(t, tc.target, tc.authz, name+"=x", tc.provider, tc.reason); with != alone {
					t.Fatalf("with %s: %+v, want the bearer alone's %+v", name, with, alone)
				}
			}
		})
	}
}

// The positive control for the cookie-read counter the tests above hold at 0: a session cookie with no
// API credential, sessions on, is read by v1ListSession (auth.Resolver.Resolve asks CookieNames), so
// the counter moves. "civ-token" is a session cookie name to requestCarriesCallerCredentials but not
// one this resolver reads, so the read finds no token and the answer is the signed-out body.
func TestServeV1ModelsListBearerWithCookieCounterSeesARead(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, up, computes, cookieReads, _ := bearerCookieServer(t, reg, true)
	s.V1ListAnonSessions = true
	w := httptest.NewRecorder()
	s.ServeV1ModelsHTTP(w, v1Request("/api/v1/models?limit=2", map[string]string{"Cookie": "civ-token=x"}))
	if w.Code != http.StatusOK || *computes != 1 || up.count() != 0 {
		t.Fatalf("code=%d computes=%d proxied=%d, want 200, 1, 0", w.Code, *computes, up.count())
	}
	if n := cookieReads.Load(); n == 0 {
		t.Fatal("a session read the counter did not see: the counter cannot detect a cookie read")
	}
}

// X-Feed-Go-No-Handback (the forwarder's own requests) grants nothing: a shape this switch does not
// serve gets the 503 the header asks for instead of a hand-back, never a computed answer; a shape it
// serves is served as without the header.
func TestServeV1ModelsListBearerWithCookieNoHandback(t *testing.T) {
	const list = "/api/v1/models?limit=2"
	for _, tc := range []struct {
		name, authz string
		served      bool
	}{
		{"the scheme alone: not served", "Bearer", false},
		{"a key: served", "Bearer k-read", true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, computes, _, _ := bearerCookieServer(t, reg, true)
			w := httptest.NewRecorder()
			s.ServeV1ModelsHTTP(w, v1Request(list, map[string]string{
				"Authorization": tc.authz, "Cookie": "__Secure-civ-token=x", NoHandbackHeader: "1",
			}))
			if tc.served {
				if w.Code != http.StatusOK || *computes != 1 || up.count() != 0 {
					t.Fatalf("code=%d computes=%d proxied=%d, want 200, 1, 0", w.Code, *computes, up.count())
				}
				return
			}
			if w.Code != http.StatusServiceUnavailable || *computes != 0 || up.count() != 0 {
				t.Fatalf("code=%d computes=%d proxied=%d, want 503, 0, 0", w.Code, *computes, up.count())
			}
		})
	}
}
