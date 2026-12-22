package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"

	"github.com/prometheus/client_golang/prometheus"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// FEED_GO_V1_MODEL_VERSIONS_SERVE_CREDENTIAL (DESIGN.md §37.5): the public model-versions route decides
// its caller as MixedAuthEndpoint and the handler's restOwnerOrModeratorViewer do, through the list's
// own key reading and the session resolver, and hands the port the viewer. Every expected viewer and
// reason is a literal. The visibility the port derives from the viewer is held to the real Node handler
// by the golden file (internal/v1models/modelversion_golden_test.go).

// mvRequest is a GET of the route with headers, on the apex test host.
func mvRequest(target string, headers map[string]string) *http.Request {
	return v1Request(target, headers)
}

func TestV1ModelVersionsCallerKeys(t *testing.T) {
	r, _ := v1BearerResolver(t)
	// A full-scope personal key whose user is a moderator (the fixture's k-mod is a scoped key).
	putKey(t, r, "k-full-mod", 67, map[string]any{"id": 67, "username": "mod-g", "isModerator": true})
	s := &Server{Resolver: r}
	const path = "/api/v1/model-versions/42"
	for _, c := range []struct {
		name    string
		target  string
		headers map[string]string
		viewer  *v1models.VersionViewer
		reason  string
	}{
		{"a full-scope key: its user", path, map[string]string{"Authorization": "Bearer k-full"}, &v1models.VersionViewer{ID: 61}, ""},
		{"?token= a full-scope key: its user", path + "?token=k-full", nil, &v1models.VersionViewer{ID: 61}, ""},
		{"a moderator's full-scope key: a moderator", path, map[string]string{"Authorization": "Bearer k-full-mod"}, &v1models.VersionViewer{ID: 67, Moderator: true}, ""},
		{"a scoped key: no one", path, map[string]string{"Authorization": "Bearer k-read"}, nil, ""},
		{"a moderator's scoped key: no one (rights withheld)", path, map[string]string{"Authorization": "Bearer k-mod"}, nil, ""},
		{"a banned user's full key: no session, no one", path, map[string]string{"Authorization": "Bearer k-banned"}, nil, ""},
		{"a key standing for no session: no one", path, map[string]string{"Authorization": "Bearer k-delegate"}, nil, ""},
		{"a header bearer beside a session cookie: the key alone", path, map[string]string{"Authorization": "Bearer k-full", "Cookie": "__Secure-civ-token=x"}, &v1models.VersionViewer{ID: 61}, ""},
		{"no token part, no cookie: no one", path, map[string]string{"Authorization": "Bearer"}, nil, ""},
		{"an empty ?token=, no cookie: no one", path + "?token=", nil, nil, ""},
		{"a due lastUsedAt write", path, map[string]string{"Authorization": "Bearer k-due"}, nil, "bearer-last-used"},
		{"a key the cache does not hold", path, map[string]string{"Authorization": "Bearer k-nope"}, nil, "bearer-key-cache-miss"},
		{"a provider token", path, map[string]string{"Authorization": "Bearer github:x"}, nil, "v1-models-key-provider"},
		{"a malformed key", path, map[string]string{"Authorization": "Bearer k-r\xe9ad"}, nil, "bearer-malformed"},
		{"?token= beside a session cookie", path + "?token=k-full", map[string]string{"Cookie": "__Secure-civ-token=x"}, nil, "v1-model-versions-session-cookie"},
	} {
		t.Run(c.name, func(t *testing.T) {
			req := mvRequest(c.target, c.headers)
			v, err := s.v1ModelVersionsCaller(req.Context(), req)
			if got := fallback.Reason(err); got != c.reason {
				t.Fatalf("reason %q (%v), want %q", got, err, c.reason)
			}
			if !reflect.DeepEqual(v, c.viewer) {
				t.Fatalf("viewer %+v, want %+v", v, c.viewer)
			}
		})
	}
}

func TestV1ModelVersionsCallerSessions(t *testing.T) {
	f := newComputeFixture(t)
	s := &Server{Resolver: f.s.Resolver}
	const path = "/api/v1/model-versions/42"
	for _, c := range []struct {
		name    string
		sub     int // 0: a cookie that does not verify
		headers map[string]string
		viewer  *v1models.VersionViewer
		reason  string
	}{
		{"a user: the viewer", 42, nil, &v1models.VersionViewer{ID: 42}, ""},
		{"a moderator: a moderator (a session keeps the rights)", 7, nil, &v1models.VersionViewer{ID: 7, Moderator: true}, ""},
		{"a banned user: Node's 403", 43, nil, nil, "v1-model-versions-session-banned"},
		{"nobody: no one", 0, nil, nil, ""},
		{"an Authorization with no token part: the cookie", 42, map[string]string{"Authorization": "Bearer"}, &v1models.VersionViewer{ID: 42}, ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			h := map[string]string{"Cookie": "civ-token=not-a-token"}
			if c.sub != 0 {
				h["Cookie"] = "civ-token=" + f.token(t, c.sub)
			}
			for k, v := range c.headers {
				h[k] = v
			}
			req := mvRequest(path, h)
			v, err := s.v1ModelVersionsCaller(req.Context(), req)
			if got := fallback.Reason(err); got != c.reason {
				t.Fatalf("reason %q (%v), want %q", got, err, c.reason)
			}
			if !reflect.DeepEqual(v, c.viewer) {
				t.Fatalf("viewer %+v, want %+v", v, c.viewer)
			}
		})
	}
}

// With the switch on, a credentialed request is no longer handed back before the port: it reaches the
// port's own first check (here unconfigured: no image location). Off, today's hand-backs. Red on the
// base for the on rows (the switch did not exist: `bearer-token` / `v1-model-versions-session-cookie`).
func TestComputeV1ModelVersionsCredentialSwitch(t *testing.T) {
	r, _ := v1BearerResolver(t)
	for _, c := range []struct {
		name    string
		target  string
		headers map[string]string
		off, on string
	}{
		{"a full-scope key", "/api/v1/model-versions/42", map[string]string{"Authorization": "Bearer k-full"}, "bearer-token", "v1-model-versions-unconfigured-urls"},
		{"a scoped key", "/api/v1/model-versions/42", map[string]string{"Authorization": "Bearer k-read"}, "bearer-token", "v1-model-versions-unconfigured-urls"},
		{"?token=", "/api/v1/model-versions/42?token=k-full", nil, "bearer-token", "v1-model-versions-unconfigured-urls"},
		{"a session cookie that resolves to nobody", "/api/v1/model-versions/42", map[string]string{"Cookie": "__Secure-civ-token=x"}, "v1-model-versions-session-cookie", "v1-model-versions-unconfigured-urls"},
		// Still decided before the caller, whatever it is.
		{"an etag beside a key", "/api/v1/model-versions/42?etag=a", map[string]string{"Authorization": "Bearer k-full"}, "bearer-token", "v1-model-versions-etag"},
		{"a path beside a key", "/api/v1/model-versions/mini/42", map[string]string{"Authorization": "Bearer k-full"}, "bearer-token", "v1-model-versions-path"},
		{"a refused key", "/api/v1/model-versions/42", map[string]string{"Authorization": "Bearer k-due"}, "bearer-token", "bearer-last-used"},
	} {
		for _, on := range []bool{false, true} {
			s := &Server{V1Models: &V1ModelsDeps{Deps: &v1models.Deps{}}, Resolver: r, V1ModelVersionsServeCredential: on}
			req := mvRequest(c.target, c.headers)
			_, err := s.computeV1ModelVersions(req.Context(), req)
			want := c.off
			if on {
				want = c.on
			}
			if got := fallback.Reason(err); got != want {
				t.Errorf("%s, switch %v: reason %q (%v), want %q", c.name, on, got, err, want)
			}
		}
	}
}

// A credentialed answer carries MixedAuthEndpoint's credentialed arm: Vary on the cookie too, and the
// private cache; the handler's no-store still wins. The anonymous arm is unchanged.
func TestV1ModelVersionsAnswerCredentialedHeaders(t *testing.T) {
	for _, c := range []struct {
		name         string
		credentialed bool
		noStore      bool
		vary, cc     string
	}{
		{"anonymous", false, false, "Authorization", v1PublicCC},
		// PRIVATE_CACHE_CONTROL (src/server/middleware/middleware-utils.ts).
		{"credentialed", true, false, "Authorization, Cookie", "max-age=0, private, no-cache"},
		{"credentialed, the handler's no-store", true, true, "Authorization, Cookie", v1DetailCC},
	} {
		t.Run(c.name, func(t *testing.T) {
			got, err := v1ModelVersionsAnswer(mvRequest("/api/v1/model-versions/42", nil), &v1models.VersionAnswer{Body: versionBody, NoStore: c.noStore}, c.credentialed, "")
			if err != nil {
				t.Fatal(err)
			}
			h := map[string]string{}
			for _, x := range got.headers {
				h[x.Name] = x.Value
			}
			if h["Vary"] != c.vary || h["Cache-Control"] != c.cc {
				t.Errorf("Vary %q Cache-Control %q, want %q %q", h["Vary"], h["Cache-Control"], c.vary, c.cc)
			}
		})
	}
}

// FEED_GO_V1_MODEL_VERSIONS_ANSWER_METHOD: MixedAuthEndpoint with ['GET'] answers a preflight with its
// 200 and any other bodyless method with its 405, nothing handed back; off, both are the `method`
// hand-back as today. Red on the base for the on rows.
func TestServeV1ModelVersionsAnswerMethod(t *testing.T) {
	for _, c := range []struct {
		method string
		on     bool
		code   int
		body   string
	}{
		{http.MethodOptions, true, http.StatusOK, ""},
		{http.MethodPost, true, http.StatusMethodNotAllowed, `{"error":"Method not allowed"}`},
		// The recorder keeps a HEAD body; a real server drops it, as Node's does.
		{http.MethodHead, true, http.StatusMethodNotAllowed, `{"error":"Method not allowed"}`},
		{http.MethodOptions, false, http.StatusTeapot, ""},
		{http.MethodPost, false, http.StatusTeapot, ""},
	} {
		t.Run(c.method+map[bool]string{true: " on", false: " off"}[c.on], func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up := versionServer(t, reg, true, &v1models.VersionAnswer{Body: versionBody})
			s.V1ModelVersionsAnswerMethod = c.on
			req := httptest.NewRequestWithContext(context.Background(), c.method, "/api/v1/model-versions/42", nil)
			req.Host = "site.example.test"
			w := httptest.NewRecorder()
			s.ServeV1ModelVersionsHTTP(w, req)
			if w.Code != c.code {
				t.Fatalf("code %d, want %d", w.Code, c.code)
			}
			if c.on {
				if up.count() != 0 || w.Body.String() != c.body {
					t.Fatalf("handed back %d, body %q; want 0, %q", up.count(), w.Body.String(), c.body)
				}
				if v := v1Count(t, reg, EndpointV1ModelVersions, "feed_go_requests_total", map[string]string{"outcome": OutcomeFixedAnswer}); v != 1 {
					t.Errorf("fixed_answer = %v, want 1", v)
				}
				return
			}
			if up.count() != 1 || v1Count(t, reg, EndpointV1ModelVersions, "feed_go_fallback_total", map[string]string{"reason": "method"}) != 1 {
				t.Fatalf("handed back %d, want 1 under method", up.count())
			}
		})
	}
}

// The seam: the real request checks and caller decision, then the port, then the headers. The port is
// a stub that records what it was handed: with the switch on, a credentialed request reaches it with
// the decided viewer and DecideViewer, and its answer carries the credentialed arm; an uncredentialed
// one the anonymous arm and no viewer. Off, nothing reaches the port with a credential. Red on the base
// (no switch, no viewer).
func TestComputeV1ModelVersionsHandsTheCallerToThePort(t *testing.T) {
	r, _ := v1BearerResolver(t)
	for _, c := range []struct {
		name     string
		headers  map[string]string
		target   string
		viewer   *v1models.VersionViewer
		vary, cc string
	}{
		{"a full-scope key", map[string]string{"Authorization": "Bearer k-full"}, "/api/v1/model-versions/42", &v1models.VersionViewer{ID: 61}, "Authorization, Cookie", "max-age=0, private, no-cache"},
		{"?token= a full-scope key", nil, "/api/v1/model-versions/42?token=k-full", &v1models.VersionViewer{ID: 61}, "Authorization, Cookie", "max-age=0, private, no-cache"},
		{"a scoped key: no viewer, still the credentialed arm", map[string]string{"Authorization": "Bearer k-read"}, "/api/v1/model-versions/42", nil, "Authorization, Cookie", "max-age=0, private, no-cache"},
		// A moderator on a scoped key reaches the port as no one: no Moderator, so the port runs the
		// Published statement (golden `scoped-key-moderator / unpublished`: filtered, the 404). The app's
		// flagged-visibility test pinned this on the deleted handler ("a moderator on a scoped key reads
		// published versions only").
		{"a moderator's scoped key: no viewer, so published versions only", map[string]string{"Authorization": "Bearer k-mod"}, "/api/v1/model-versions/42", nil, "Authorization, Cookie", "max-age=0, private, no-cache"},
		{"no credential", nil, "/api/v1/model-versions/42", nil, "Authorization", v1PublicCC},
	} {
		t.Run(c.name, func(t *testing.T) {
			var got []v1models.VersionRequest
			s := &Server{V1Models: &V1ModelsDeps{Deps: &v1models.Deps{}}, Resolver: r, V1ModelVersionsServeCredential: true}
			s.serveModelVersionFn = func(_ context.Context, _ *v1models.Deps, req v1models.VersionRequest) (*v1models.VersionAnswer, error) {
				got = append(got, req)
				return &v1models.VersionAnswer{Body: versionBody}, nil
			}
			req := mvRequest(c.target, c.headers)
			comp, err := s.computeV1ModelVersions(req.Context(), req)
			if err != nil {
				t.Fatalf("handed back %v (%s)", err, fallback.Reason(err))
			}
			if len(got) != 1 || !got[0].DecideViewer || !reflect.DeepEqual(got[0].Viewer, c.viewer) || got[0].ID != "42" {
				t.Fatalf("port handed %+v, want one request for 42 with viewer %+v", got, c.viewer)
			}
			h := map[string]string{}
			for _, x := range comp.headers {
				h[x.Name] = x.Value
			}
			if h["Vary"] != c.vary || h["Cache-Control"] != c.cc {
				t.Errorf("Vary %q Cache-Control %q, want %q %q", h["Vary"], h["Cache-Control"], c.vary, c.cc)
			}
		})
	}
}

// The API request policy runs before the method, as on the list (serveV1ModelsLabelled: apiRequestPolicy,
// then v1Method inside the compute): Node's proxy answers a blocked region's 451 before any endpoint
// wrapper, so with FEED_GO_V1_MODEL_VERSIONS_ANSWER_METHOD on an OPTIONS or POST from a blocked region, or
// from a crawler's user agent, gets exactly what a GET gets: the region's hand-back (or the 451 with
// FEED_GO_ANSWER_REGION_BLOCKED), the crawler's hand-back. Never the preflight 200 or the 405. Audit
// round 1 on #12440: red with the method check first.
func TestServeV1ModelVersionsPolicyBeforeMethod(t *testing.T) {
	for _, c := range []struct {
		name    string
		headers map[string]string
		answer  bool // AnswerRegionBlocked
		code    int  // 418: the app (handed back)
		reason  string
	}{
		{"a blocked region", map[string]string{"cf-ipcountry": "GB"}, false, http.StatusTeapot, "region-blocked"},
		{"a blocked region, the 451 answered here", map[string]string{"cf-ipcountry": "GB"}, true, http.StatusUnavailableForLegalReasons, ""},
		{"a crawler's user agent", map[string]string{"User-Agent": "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)"}, false, http.StatusTeapot, "crawler-user-agent"},
	} {
		for _, method := range []string{http.MethodGet, http.MethodOptions, http.MethodPost} {
			t.Run(c.name+" "+method, func(t *testing.T) {
				reg := prometheus.NewRegistry()
				s, up := versionServer(t, reg, true, &v1models.VersionAnswer{Body: versionBody})
				s.V1ModelVersionsAnswerMethod = true
				s.RegionBlockRules = blockRules(t)
				s.AnswerRegionBlocked = c.answer
				req := httptest.NewRequestWithContext(context.Background(), method, "/api/v1/model-versions/42", nil)
				req.Host = "site.example.test"
				for k, v := range c.headers {
					req.Header.Set(k, v)
				}
				w := httptest.NewRecorder()
				s.ServeV1ModelVersionsHTTP(w, req)
				if w.Code != c.code {
					t.Fatalf("code %d, want %d", w.Code, c.code)
				}
				if c.reason != "" {
					if up.count() != 1 || v1Count(t, reg, EndpointV1ModelVersions, "feed_go_fallback_total", map[string]string{"reason": c.reason}) != 1 {
						t.Fatalf("handed back %d, want 1 under %s", up.count(), c.reason)
					}
				} else if up.count() != 0 {
					t.Fatalf("handed back %d, want the 451 here", up.count())
				}
				if v := v1Count(t, reg, EndpointV1ModelVersions, "feed_go_requests_total", map[string]string{"outcome": OutcomeFixedAnswer}); v != 0 {
					t.Errorf("fixed_answer = %v, want 0 (no preflight or 405)", v)
				}
			})
		}
	}
}
