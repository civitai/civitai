package server

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/shadow"
)

// Session cookies on the public GET /api/v1/images route (FEED_GO_V1_IMAGES_SERVE_SESSION; DESIGN.md
// §13.8.2). Node reads the cookie with getApiAuthSession({ whenBanned: 'anonymous' }) and, with no API
// credential, runImageSearch reads with a cookie session's views. Off (the default) every session
// cookie is handed back (`v1-images-session-cookie`) and a session resolved any other way too
// (`v1-images-session`).

// privateCacheControl is PublicEndpoint's PRIVATE_CACHE_CONTROL: the answer to a request carrying a
// credential, a session cookie included, whether or not it resolves.
const privateCacheControl = "max-age=0, private, no-cache"

// sessionRequest is a public images request for user 42's page carrying a session cookie, whose
// session is u (nil: the cookie resolves to nobody) or the fallback err, pre-resolved on its context as
// Resolve's answer (auth.WithResolved), so the case does not depend on the token's verification.
func sessionRequest(u *auth.SessionUser, err error, headers map[string]string) *http.Request {
	h := map[string]string{"Cookie": "a=1; __Secure-civ-token=t"}
	for k, v := range headers {
		h[k] = v
	}
	r := v1Request("/api/v1/images?userId=42", h)
	return r.WithContext(auth.WithResolved(r.Context(), u, err))
}

// With the switch on, a session cookie is answered for its session: a user its own page (the owner's
// view, as a full-scope key's: ownerFeedQuery), a cookie that resolves to nobody and a banned user
// (`whenBanned: 'anonymous'`) the page as anyone's (anonFeedQuery), each with PublicEndpoint's
// credentialed headers. A moderator's session is handed back (`v1-images-session-moderator`), a banned
// moderator's answered as signed out; the resolver's own fallback stays a fallback. Every served row
// is red on the pre-change code, which handed each one back (`v1-images-session-cookie`).
func TestServeV1ImagesSessionServesTheCookiesViewer(t *testing.T) {
	user := &auth.SessionUser{ID: 42, Username: "viewer-a"}
	for _, c := range []struct {
		name   string
		user   *auth.SessionUser
		err    error
		query  string // the feed query asked; "" = handed back
		reason string
	}{
		{"a user: its own page", user, nil, ownerFeedQuery, ""},
		{"a cookie that resolves to nobody: anyone's page", nil, nil, anonFeedQuery, ""},
		{"a banned user: anyone's page", &auth.SessionUser{ID: 42, Username: "viewer-a", Banned: true}, nil, anonFeedQuery, ""},
		{"a banned moderator: anyone's page", &auth.SessionUser{ID: 42, Username: "viewer-a", Banned: true, IsModerator: true}, nil, anonFeedQuery, ""},
		{"a moderator: handed back", &auth.SessionUser{ID: 42, Username: "viewer-a", IsModerator: true}, nil, "", "v1-images-session-moderator"},
		{"the resolver's fallback", nil, fallback.New("session-cache-miss"), "", "session-cache-miss"},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, _ := serveV1ImagesServer(t, reg, true)
			s.computeV1Fn = nil // the real port
			resolver, reads := bearerResolver(t)
			rec := &recordingFeed{}
			s.Resolver, s.V1, s.ServeV1ImagesSession = resolver, keyedV1Deps(rec), true
			w := httptest.NewRecorder()
			s.ServeV1ImagesHTTP(w, sessionRequest(c.user, c.err, nil))
			if reads.Load() != 0 {
				t.Fatalf("principal-cache reads %d, want 0: a cookie is no API key", reads.Load())
			}
			if c.reason != "" {
				if up.count() != 1 || rec.last() != "" || imagesCount(t, reg, "feed_go_fallback_total", map[string]string{"mode": "serve", "reason": c.reason}) != 1 {
					t.Fatalf("proxied %d feed query %q, want 1 handed back with reason %s and none asked", up.count(), rec.last(), c.reason)
				}
				return
			}
			if w.Code != http.StatusOK || up.count() != 0 || w.Header().Get(ServedByHeader) != ServedByGo || rec.last() != c.query {
				t.Fatalf("code %d proxied %d served-by %q feed query %q, want 200 0 go %q", w.Code, up.count(), w.Header().Get(ServedByHeader), rec.last(), c.query)
			}
			if cc, vary := w.Header().Get("Cache-Control"), w.Header().Get("Vary"); cc != privateCacheControl || vary != "Authorization, Cookie" {
				t.Fatalf("Cache-Control %q Vary %q, want %q and the credentialed Vary", cc, vary, privateCacheControl)
			}
		})
	}
}

// Off (the default), the same requests are handed back as before: a session cookie before anything is
// computed (`v1-images-session-cookie`: no feed query, no session read), a session resolved without a
// session cookie name after the read (`v1-images-session`). Invariant guards for the default (the
// pre-change code answered both the same), not regression coverage.
func TestServeV1ImagesSessionOffHandsSessionsBack(t *testing.T) {
	for _, c := range []struct {
		name   string
		r      *http.Request
		reason string
	}{
		{"a session cookie", sessionRequest(&auth.SessionUser{ID: 42}, nil, nil), "v1-images-session-cookie"},
		{"a session resolved for a request with no session cookie name", func() *http.Request {
			r := v1Request("/api/v1/images?userId=42", nil)
			return r.WithContext(auth.WithResolved(r.Context(), &auth.SessionUser{ID: 42}, nil))
		}(), "v1-images-session"},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, _ := serveV1ImagesServer(t, reg, true)
			s.computeV1Fn = nil
			resolver, _ := bearerResolver(t)
			rec := &recordingFeed{}
			s.Resolver, s.V1 = resolver, keyedV1Deps(rec)
			s.ServeV1ImagesHTTP(httptest.NewRecorder(), c.r)
			if up.count() != 1 || rec.last() != "" || imagesCount(t, reg, "feed_go_fallback_total", map[string]string{"mode": "serve", "reason": c.reason}) != 1 {
				t.Fatalf("proxied %d feed query %q, want 1 handed back with reason %s", up.count(), rec.last(), c.reason)
			}
		})
	}
}

// An API key beside a session cookie: Node reads the key first and never the cookies, so the answer
// is the key's whatever the cookie. With both serve switches on it is served as the key's (the session
// switch lifts only the cookie's hand-back); with the session switch alone the key is handed back
// (`bearer-token`), as it is with no cookie. The first row is red on the pre-change code
// (`v1-images-session-cookie`); a scoped key reads its page with neither the owner's view nor the
// cookie's (scopedFeedQuery), though the cookie's session is the owner's.
func TestServeV1ImagesSessionLeavesTheKeyFirst(t *testing.T) {
	for _, c := range []struct {
		name, authz string
		bearer      bool
		query       string
		reason      string
	}{
		{"full-scope key and a cookie, both switches", "Bearer k-full-user", true, ownerFeedQuery, ""},
		{"scoped key and its owner's cookie, both switches", "Bearer k-media-read", true, scopedFeedQuery, ""},
		{"a key and a cookie, the session switch alone", "Bearer k-full-user", false, "", "bearer-token"},
		{"a header with no token part (the app reads the cookies): not ported", "Bearer", true, "", "v1-images-key-none"},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, _ := serveV1ImagesServer(t, reg, true)
			s.computeV1Fn = nil
			resolver, _ := bearerResolver(t)
			rec := &recordingFeed{}
			s.Resolver, s.V1, s.ServeV1ImagesSession, s.ServeV1ImagesBearer = resolver, keyedV1Deps(rec), true, c.bearer
			// The cookie's session is user 42 itself: were it read, a scoped key's page would be the owner's.
			w := httptest.NewRecorder()
			s.ServeV1ImagesHTTP(w, sessionRequest(&auth.SessionUser{ID: 42, Username: "viewer-a"}, nil, map[string]string{"Authorization": c.authz}))
			if c.reason != "" {
				if up.count() != 1 || imagesCount(t, reg, "feed_go_fallback_total", map[string]string{"mode": "serve", "reason": c.reason}) != 1 {
					t.Fatalf("proxied %d, want 1 with reason %s", up.count(), c.reason)
				}
				return
			}
			if w.Code != http.StatusOK || up.count() != 0 || rec.last() != c.query {
				t.Fatalf("code %d proxied %d feed query %q, want 200 0 %q", w.Code, up.count(), rec.last(), c.query)
			}
			if w.Header().Get("Cache-Control") != privateCacheControl {
				t.Fatalf("Cache-Control %q, want %q", w.Header().Get("Cache-Control"), privateCacheControl)
			}
		})
	}
}

// The serve-only gate alone: with session, a session cookie passes it (the port reads it); a
// conditional request it cannot read is still handed back, cookie or not. Literal reasons.
func TestV1ImagesServeOnlySessionGate(t *testing.T) {
	cookie := map[string]string{"Cookie": "__Host-civ-token=t"}
	badConditional := map[string]string{"Cookie": "__Host-civ-token=t", "If-None-Match": "\"\xc3\xa9\""}
	for _, c := range []struct {
		name    string
		headers map[string]string
		session bool
		want    string
	}{
		{"cookie, switch off", cookie, false, "v1-images-session-cookie"},
		{"cookie, switch on", cookie, true, ""},
		{"no cookie, switch on", nil, true, ""},
		{"unreadable conditional and a cookie, switch on", badConditional, true, "v1-images-conditional"},
	} {
		r := v1Request("/api/v1/images?limit=2", c.headers)
		if got := fallback.Reason(v1ImagesServeOnly(r, c.session)); got != c.want {
			t.Errorf("%s: reason %q, want %q", c.name, got, c.want)
		}
	}
}

// Every signed-in v1-images golden fixture (Node's own answer for that session over the same world)
// through the PUBLIC route with the session switch on, its cookie a real session token the resolver
// verifies: a user's request is served Node's body, with the credentialed headers and an ETag that
// answers a conditional request with a 304; the moderator's (signed-in-moderator) is handed back
// (`v1-images-session-moderator`). TestServeV1ImagesGolden pins the same four handed back with the
// switch off.
func TestServeV1ImagesGoldenSessions(t *testing.T) {
	served, moderator := 0, 0
	for _, path := range goldenFiles(t, "v1-images", goldenMinV1) {
		fx := goldenLoad(t, path)
		if fx.Request.Session == nil {
			continue
		}
		t.Run(fx.Name, func(t *testing.T) {
			env := goldenSetup(t, fx)
			reg := prometheus.NewRegistry()
			up := &v1Upstream{}
			s := env.server
			s.Metrics, s.Log, s.V1ImagesFallback, s.ServeV1Images = NewMetrics(reg), slog.New(slog.NewTextHandler(io.Discard, nil)), up, true
			s.ServeV1ImagesSession = true
			request := func(extra map[string]string) *http.Request {
				r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, fx.Request.Path+"?"+fx.Request.Query, nil)
				for k, v := range env.headers {
					r.Header.Set(k, v)
				}
				for k, v := range extra {
					r.Header.Set(k, v)
				}
				r.Host = env.headers["host"]
				return r
			}
			w := httptest.NewRecorder()
			s.ServeV1ImagesHTTP(w, request(nil))
			if fx.Name == "signed-in-moderator" {
				if w.Code != http.StatusTeapot || up.count() != 1 || imagesCount(t, reg, "feed_go_fallback_total", map[string]string{"reason": "v1-images-session-moderator"}) != 1 {
					t.Fatalf("code=%d proxied=%d, want a v1-images-session-moderator fallback", w.Code, up.count())
				}
				moderator++
				return
			}
			if fx.Expect.Fallback != "" {
				t.Fatalf("a signed-in fixture expects the fallback %q: this test does not handle it", fx.Expect.Fallback)
			}
			if w.Code != http.StatusOK || up.count() != 0 {
				t.Fatalf("code=%d proxied=%d, want 200 served here", w.Code, up.count())
			}
			rep, err := shadow.CompareJSON(w.Body.Bytes(), fx.Expect.Body)
			if err != nil {
				t.Fatalf("compare: %v", err)
			}
			goldenReport(t, rep, w.Body.Bytes())
			env.feed.check(t, true)
			wantCC := privateCacheControl
			if goldenV1NoStore[fx.Name] {
				wantCC = noStoreCC
			}
			etag := w.Header().Get("ETag")
			if cc := w.Header().Get("Cache-Control"); cc != wantCC || etag == "" || w.Header().Get("Vary") != "Authorization, Cookie" ||
				w.Header().Get(ServedByHeader) != ServedByGo {
				t.Fatalf("headers %v, want Cache-Control %q, an ETag, Vary Authorization, Cookie, served by go", w.Header(), wantCC)
			}
			var anyBody map[string]json.RawMessage
			if err := json.Unmarshal(w.Body.Bytes(), &anyBody); err != nil {
				t.Fatalf("the served body is not JSON: %v", err)
			}
			w = httptest.NewRecorder()
			s.ServeV1ImagesHTTP(w, request(map[string]string{"If-None-Match": etag}))
			if w.Code != http.StatusNotModified || w.Body.Len() != 0 || w.Header().Get("ETag") != etag || up.count() != 0 {
				t.Fatalf("revalidating with its ETag: code=%d body=%d bytes ETag=%q proxied=%d, want a 304", w.Code, w.Body.Len(), w.Header().Get("ETag"), up.count())
			}
			served++
		})
	}
	// Positive control: every signed-in fixture reached an arm (TestServeV1ImagesGolden counts four).
	if served != 3 || moderator != 1 {
		t.Fatalf("served %d, moderator handed back %d; want 3 and 1", served, moderator)
	}
}
