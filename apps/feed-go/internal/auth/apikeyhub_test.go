package auth

import (
	"context"
	"net/http"
	"net/http/httptest"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/authhub"
	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
)

// byIDHub is the auth hub's GET /api/auth/identity?userId= (apps/auth/src/routes/api/auth/identity/
// +server.ts:34-41): it records each request and answers status and body.
type byIDHub struct {
	hits   atomic.Int32
	mu     sync.Mutex
	path   string
	query  string
	auth   string
	status int
	body   string
	delay  time.Duration
}

func (h *byIDHub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.hits.Add(1)
	h.mu.Lock()
	h.path, h.query, h.auth = r.URL.Path, r.URL.RawQuery, r.Header.Get("Authorization")
	status, body, delay := h.status, h.body, h.delay
	h.mu.Unlock()
	if delay > 0 {
		select {
		case <-time.After(delay):
		case <-r.Context().Done():
			return
		}
	}
	w.WriteHeader(status)
	_, _ = w.Write([]byte(body))
}

const byIDSecret = "svc-secret-hotel-india"

// attachByIDHub turns FEED_GO_APIKEY_SESSION_HUB_FETCH on for the fixture's resolver, with a hub
// answering status and body.
func attachByIDHub(t *testing.T, f *resolveFixture, status int, body string) *byIDHub {
	t.Helper()
	h := &byIDHub{status: status, body: body}
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	f.r.HubByID = &authhub.ByID{Base: srv.URL, Token: byIDSecret, HTTP: srv.Client(), Timeout: 300 * time.Millisecond}
	return h
}

// The hub user of key k-uncached-hub's owner, user 55, as the hub's JSON carries it.
const hubKeyUser55 = `{"id":55,"username":"key-viewer-t","isModerator":false,"bannedAt":null,"memorialized":false,` +
	`"tier":"silver-tier-u","browsingLevel":12,"showNsfw":true,"meta":{"systemAccount":false}}`

// Off (HubByID nil, the default), an API key whose user the session cache does not hold falls back
// `session-cache-miss` and the hub is not asked; on, the user is read from the hub by id as
// getSessionUserById does (packages/civitai-auth/src/session-client.ts:217-253): one GET
// /api/auth/identity?userId=55 with AUTH_INTERNAL_TOKEN as the Bearer, and the request resolves as the
// key's user. Red on origin/main: there the miss is `session-cache-miss` whatever is configured.
func TestResolveAPIKeyMissReadsTheHubByID(t *testing.T) {
	for _, on := range []bool{false, true} {
		f := newBearerFixture(t)
		h := attachByIDHub(t, f, 200, hubKeyUser55)
		if !on {
			f.r.HubByID = nil
		}
		f.principal(t, "k-uncached-hub", f.apiKeyRow(55, nil))
		u, err := f.r.Resolve(context.Background(), request(map[string]string{"Authorization": "Bearer k-uncached-hub"}, "/x"))
		if !on {
			if fallback.Reason(err) != "session-cache-miss" || u != nil {
				t.Fatalf("off: %+v, %v; want the session-cache-miss fallback", u, err)
			}
			if got := h.hits.Load(); got != 0 {
				t.Fatalf("off: hub requests = %d, want 0", got)
			}
			continue
		}
		if err != nil {
			t.Fatalf("on: Resolve: %v", err)
		}
		if got := h.hits.Load(); got != 1 {
			t.Fatalf("on: hub requests = %d, want 1", got)
		}
		h.mu.Lock()
		path, query, auth := h.path, h.query, h.auth
		h.mu.Unlock()
		if path != "/api/auth/identity" || query != "userId=55" || auth != "Bearer svc-secret-hotel-india" {
			t.Fatalf("hub request %s?%s (Authorization %q), want /api/auth/identity?userId=55 with the service secret", path, query, auth)
		}
		if u == nil || u.ID != 55 || u.Username != "key-viewer-t" || !u.APIKey || u.IsModerator || u.Banned ||
			u.Tier == nil || *u.Tier != "silver-tier-u" || u.BrowsingLevel != 12 || !u.ShowNsfw || u.BrowsingPrefsUnread {
			t.Fatalf("on: user %+v, want the hub's user 55 from the key", u)
		}
	}
}

// A cleared entry is a miss to readCachedUser (session-client.ts:137), which getSessionUserById
// then fetches: on, it is read from the hub; off, it stays `session-cache-cleared`.
func TestResolveAPIKeyClearedEntryReadsTheHubByID(t *testing.T) {
	for _, on := range []bool{false, true} {
		f := newBearerFixture(t)
		h := attachByIDHub(t, f, 200, hubKeyUser55)
		if !on {
			f.r.HubByID = nil
		}
		f.session(t, 55, map[string]any{"id": 55, "username": "stale-viewer", "clearedAt": time.Date(2024, 1, 3, 0, 0, 0, 0, time.UTC)})
		f.principal(t, "k-cleared", f.apiKeyRow(55, nil))
		want := bearerWant{reason: "session-cache-cleared"}
		wantHits := int32(0)
		if on {
			want, wantHits = bearerWant{id: 55, key: true}, 1
		}
		checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-cleared"}, "/x"), want)
		if got := h.hits.Load(); got != wantHits {
			t.Fatalf("on=%v: hub requests = %d, want %d", on, got, wantHits)
		}
	}
}

// A cached user is never fetched by id.
func TestResolveAPIKeyCacheHitDoesNotReadTheHub(t *testing.T) {
	f := newBearerFixture(t)
	h := attachByIDHub(t, f, 200, hubKeyUser55)
	f.session(t, 55, map[string]any{"id": 55, "username": "cached-key-viewer"})
	f.principal(t, "k-cached", f.apiKeyRow(55, nil))
	u, err := f.r.Resolve(context.Background(), request(map[string]string{"Authorization": "Bearer k-cached"}, "/x"))
	if err != nil || u == nil || u.Username != "cached-key-viewer" {
		t.Fatalf("got %+v, %v; want the cached user", u, err)
	}
	if got := h.hits.Load(); got != 0 {
		t.Fatalf("hub requests = %d, want 0", got)
	}
}

// Each hub answer, as getBearerTokenUser then reads it (src/server/auth/bearer-token.ts:39-73): the
// hub's "no such user" (404, a null body) is Node's null user, so the key stands for no session
// (signed out); a fetched user is held to the cached user's checks (banned, memorialized, the
// moderation account, the id, a system account's write key); any other failure hands back
// `session-hub-by-id-unavailable`, so the app decides.
func TestResolveAPIKeyHubByIDAnswers(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
		delay  time.Duration
		want   bearerWant
		result string // the OnHubByID result
	}{
		{"hub 404: no such user, signed out", 404, `{"error":"not_found"}`, 0, bearerWant{}, "no_user"},
		{"null body: no such user, signed out", 200, `null`, 0, bearerWant{}, "no_user"},
		{"hub 401 (secret refused)", 401, `{"error":"unauthorized"}`, 0, bearerWant{reason: "session-hub-by-id-unavailable"}, "unavailable"},
		{"hub 500", 500, `{"error":"boom"}`, 0, bearerWant{reason: "session-hub-by-id-unavailable"}, "unavailable"},
		{"hub timeout", 200, hubKeyUser55, 2 * time.Second, bearerWant{reason: "session-hub-by-id-unavailable"}, "unavailable"},
		{"malformed JSON", 200, `{"id":55,"username":`, 0, bearerWant{reason: "session-hub-by-id-unavailable"}, "unavailable"},
		{"a moderator", 200, `{"id":55,"username":"key-mod-w","isModerator":true}`, 0, bearerWant{id: 55, moderator: true, key: true}, "user"},
		{"banned: signed out", 200, `{"id":55,"username":"banned-key-x","bannedAt":"2025-03-04T05:06:07.000Z"}`, 0, bearerWant{}, "user"},
		{"memorialized: signed out", 200, `{"id":55,"username":"memorial-key-y","memorialized":true}`, 0, bearerWant{}, "user"},
		{"the moderation account: signed out", 200, `{"id":55,"username":"CivitaiModeration"}`, 0, bearerWant{}, "user"},
		{"another user's id", 200, `{"id":56,"username":"other-key-z"}`, 0, bearerWant{reason: "session-id-mismatch"}, "user"},
		{"a cleared entry from the hub", 200, `{"id":55,"clearedAt":"2025-03-04T05:06:07.000Z"}`, 0, bearerWant{reason: "session-cache-cleared"}, "user"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newBearerFixture(t)
			h := attachByIDHub(t, f, c.status, c.body)
			h.mu.Lock()
			h.delay = c.delay
			h.mu.Unlock()
			var results []string
			f.r.OnHubByID = func(r string) { results = append(results, r) }
			f.principal(t, "k-hub", f.apiKeyRow(55, nil))
			checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-hub"}, "/x"), c.want)
			if got := h.hits.Load(); got != 1 {
				t.Fatalf("hub requests = %d, want 1", got)
			}
			if len(results) != 1 || results[0] != c.result {
				t.Fatalf("OnHubByID results %v, want [%s]", results, c.result)
			}
		})
	}
}

// A system account's write key is read from the primary by the app (bearer-token.ts:57-71): a fetched
// user is held to it as a cached one is. ReadOnly, the same user resolves.
func TestResolveAPIKeyHubByIDSystemAccount(t *testing.T) {
	const sys = `{"id":55,"username":"system-key-v","meta":{"systemAccount":true}}`
	f := newBearerFixture(t)
	attachByIDHub(t, f, 200, sys)
	f.principal(t, "k-sys-full", f.apiKeyRow(55, nil))
	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-sys-full"}, "/x"), bearerWant{reason: "bearer-system-account"})
	f.principal(t, "k-sys-read", f.apiKeyRow(55, func(m map[string]any) {
		m["tokenScope"], m["tokenScopeWide"] = ScopeReadOnly, ScopeReadOnly
	}))
	// A ReadOnly key is a scoped key: resolveBearer hands it back after the user is read.
	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-sys-read"}, "/x"), bearerWant{reason: "bearer-scoped-key"})
}

// A sample read (shadow, probe) never fetches: it keeps `session-cache-miss`.
func TestAPIKeySampleReadDoesNotReadTheHub(t *testing.T) {
	f := newBearerFixture(t)
	h := attachByIDHub(t, f, 200, hubKeyUser55)
	u, err := f.r.user(withSampleRead(context.Background()), 55)
	if fallback.Reason(err) != "session-cache-miss" || u != nil {
		t.Fatalf("sample read: %+v, %v; want session-cache-miss", u, err)
	}
	// Positive control: the same read outside a sample fetches.
	if u, err := f.r.user(context.Background(), 55); err != nil || u == nil || u.ID != 55 {
		t.Fatalf("outside a sample: %+v, %v; want user 55", u, err)
	}
	if got := h.hits.Load(); got != 1 {
		t.Fatalf("hub requests = %d, want 1 (the positive control's)", got)
	}
}

// The routes reading an API key's user all read it through keyUser: GET /api/v1/images
// (ImagesCredential) and GET /api/v1/models signed in (ListCredentialViewer) resolve the hub's user
// with the switch on, and hand back `session-cache-miss` with it off.
func TestAPIKeyRoutesReadTheHubByID(t *testing.T) {
	for _, on := range []bool{false, true} {
		f := newBearerFixture(t)
		h := attachByIDHub(t, f, 200, hubKeyUser55)
		if !on {
			f.r.HubByID = nil
		}
		f.principal(t, "k-route", f.apiKeyRow(55, nil))

		v, err := f.r.ImagesCredential(context.Background(), request(map[string]string{"Authorization": "Bearer k-route"}, "/api/v1/images?limit=3"))
		if on {
			if err != nil || v.User == nil || v.User.ID != 55 || v.User.Username != "key-viewer-t" || !v.User.APIKey || !v.Full {
				t.Fatalf("v1 images on: %+v (user %+v), %v; want user 55, full", v, v.User, err)
			}
		} else if fallback.Reason(err) != "session-cache-miss" || v.User != nil {
			t.Fatalf("v1 images off: %+v, %v; want session-cache-miss", v, err)
		}

		r := restRequest("/api/v1/models?limit=2", authz("Bearer k-route"))
		class, u, err := f.r.ListCredentialViewer(r.Context(), r)
		if on {
			if err != nil || class != ListKeyFullViewer || u == nil || u.ID != 55 || !u.APIKey {
				t.Fatalf("v1 models on: %q %+v, %v; want full-viewer, user 55", class, u, err)
			}
		} else if fallback.Reason(err) != "session-cache-miss" || class != ListKeyFull || u != nil {
			t.Fatalf("v1 models off: %q %+v, %v; want full, session-cache-miss", class, u, err)
		}

		// The hub's "no such user" reaches each route as a key standing for no session.
		if on {
			h.mu.Lock()
			h.status, h.body = 404, `{"error":"not_found"}`
			h.mu.Unlock()
			f.principal(t, "k-route-gone", f.apiKeyRow(58, nil))
			v, err := f.r.ImagesCredential(context.Background(), request(map[string]string{"Authorization": "Bearer k-route-gone"}, "/api/v1/images"))
			if err != nil || v.User != nil || v.Full {
				t.Fatalf("v1 images, no such user: %+v, %v; want signed out", v, err)
			}
			r := restRequest("/api/v1/models", authz("Bearer k-route-gone"))
			if class, u, err := f.r.ListCredentialViewer(r.Context(), r); err != nil || class != ListKeyFullNoSession || u != nil {
				t.Fatalf("v1 models, no such user: %q %+v, %v; want full-no-session", class, u, err)
			}
		}
	}
}
