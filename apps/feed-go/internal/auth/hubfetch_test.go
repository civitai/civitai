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

// fakeHub is the auth hub's GET /api/auth/identity: it counts requests and answers status and body.
type fakeHub struct {
	hits   atomic.Int32
	mu     sync.Mutex
	method string
	path   string
	auth   string
	status int
	body   string
	delay  time.Duration
}

func (h *fakeHub) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	h.hits.Add(1)
	h.mu.Lock()
	h.method, h.path, h.auth = r.Method, r.URL.Path, r.Header.Get("Authorization")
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

func (h *fakeHub) seen() (method, path, auth string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.method, h.path, h.auth
}

// attachHub gives the fixture's resolver a hub answering status and body, the switch set to on.
func attachHub(t *testing.T, f *resolveFixture, on bool, status int, body string) *fakeHub {
	t.Helper()
	h := &fakeHub{status: status, body: body}
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	f.r.HubFetch = on
	f.r.Hub = &authhub.Client{Issuer: issuer, InternalURL: srv.URL, HTTP: srv.Client(), Timeout: 300 * time.Millisecond}
	return h
}

// hubFixture is a resolve fixture whose user 44 is not in the session cache, with a hub answering
// status and body for it.
func hubFixture(t *testing.T, on bool, status int, body string) (*resolveFixture, *fakeHub, string) {
	t.Helper()
	f := newResolveFixture(t)
	h := attachHub(t, f, on, status, body)
	return f, h, f.token(t, func(m map[string]any) { m["sub"] = "44"; m["jti"] = "tok-44" })
}

// The hub user feed-go reads, as the hub's JSON carries it (dates are ISO strings: session-client.ts:35-36).
const hubUser44 = `{"id":44,"username":"hub-viewer-k","isModerator":true,"bannedAt":"2025-03-04T05:06:07.000Z",` +
	`"tier":"gold-tier-v","isEarlyAdopter":true,"appBuilderApproved":true,"onboarding":13,` +
	`"browsingLevel":28,"showNsfw":true,"memorialized":false}`

// With FEED_GO_SESSION_HUB_FETCH on, a session-cache miss is fetched from the hub as
// resolveSessionUser does (packages/civitai-auth/src/session-client.ts:159-196): one GET
// /api/auth/identity with the session token as a Bearer (:357-365), and the user read as a cached one.
func TestResolveFetchesASessionMissFromTheHub(t *testing.T) {
	f, h, tok := hubFixture(t, true, 200, hubUser44)
	u, err := f.r.Resolve(context.Background(), request(map[string]string{"Cookie": "__Secure-civ-token=" + tok}, "/x"))
	if err != nil {
		t.Fatalf("Resolve: %v", err)
	}
	if got := h.hits.Load(); got != 1 {
		t.Fatalf("hub requests = %d, want 1", got)
	}
	method, path, auth := h.seen()
	if method != "GET" || path != "/api/auth/identity" || auth != "Bearer "+tok {
		t.Fatalf("hub request %s %s (Authorization %q), want GET /api/auth/identity with the session token", method, path, auth)
	}
	if u == nil || u.ID != 44 || u.Username != "hub-viewer-k" || !u.IsModerator || !u.Banned || u.Memorialized || u.APIKey ||
		u.Tier == nil || *u.Tier != "gold-tier-v" || !u.IsEarlyAdopter || !u.AppBuilderApproved || u.Onboarding != 13 ||
		u.BrowsingLevel != 28 || !u.ShowNsfw || u.BrowsingPrefsUnread {
		t.Fatalf("user %+v, want the hub's user 44", u)
	}
}

// Off (the default), a miss falls back without asking the hub; on, the same request asks it once
// (positive control).
func TestResolveHubFetchSwitch(t *testing.T) {
	for _, c := range []struct {
		on       bool
		hub      bool
		wantHits int32
		wantErr  string
	}{
		{on: false, hub: true, wantHits: 0, wantErr: "session-cache-miss"},
		{on: true, hub: false, wantHits: 0, wantErr: "session-cache-miss"},
		{on: true, hub: true, wantHits: 1, wantErr: ""},
	} {
		f, h, tok := hubFixture(t, c.on, 200, hubUser44)
		if !c.hub {
			f.r.Hub = nil
		}
		u, err := f.r.Resolve(context.Background(), request(map[string]string{"Cookie": "__Secure-civ-token=" + tok}, "/x"))
		if fallback.Reason(err) != c.wantErr {
			t.Errorf("on=%v hub=%v: fallback %q, want %q", c.on, c.hub, fallback.Reason(err), c.wantErr)
		}
		if c.wantErr == "" && (u == nil || u.ID != 44) {
			t.Errorf("on=%v hub=%v: user %+v, want 44", c.on, c.hub, u)
		}
		if got := h.hits.Load(); got != c.wantHits {
			t.Errorf("on=%v hub=%v: hub requests = %d, want %d", c.on, c.hub, got, c.wantHits)
		}
	}
}

// A cached user is never fetched, switch on or not.
func TestResolveCacheHitDoesNotAskTheHub(t *testing.T) {
	f, h, _ := hubFixture(t, true, 200, hubUser44)
	f.session(t, 42, map[string]any{"id": 42, "username": "cached-viewer-m"})
	u, err := f.r.Resolve(context.Background(), request(map[string]string{"Cookie": "__Secure-civ-token=" + f.token(t, nil)}, "/x"))
	if err != nil || u == nil || u.Username != "cached-viewer-m" {
		t.Fatalf("got %+v, %v; want the cached user", u, err)
	}
	if got := h.hits.Load(); got != 0 {
		t.Fatalf("hub requests = %d, want 0", got)
	}
}

// An API key's uncached user is not fetched with the token call, whatever FEED_GO_SESSION_HUB_FETCH
// says: Node reads it by user id with the service secret (getSessionUserById,
// session-client.ts:217-253), which is Resolver.HubByID's own switch (apikeyhub_test.go), off here.
func TestResolveAPIKeyMissDoesNotAskTheHub(t *testing.T) {
	f := newBearerFixture(t)
	h := attachHub(t, f, true, 200, `{"id":55,"username":"key-viewer-t"}`)
	f.principal(t, "k-uncached-hub", f.apiKeyRow(55, nil))
	checkResolve(t, f.r, request(map[string]string{"Authorization": "Bearer k-uncached-hub"}, "/x"), bearerWant{reason: "session-cache-miss"})
	if got := h.hits.Load(); got != 0 {
		t.Fatalf("hub requests = %d, want 0", got)
	}
}

// Each failed fetch falls back, by the reason Node gives it (session-client.ts:366-368, :187-193); a
// hub user is held to the cached user's checks (id, memorialized, the moderation account).
func TestResolveHubFailuresFallBack(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
		delay  time.Duration
		want   string // fallback reason; "" = signed out
	}{
		{"hub 500", 500, `{"error":"boom"}`, 0, "session-hub-unavailable"},
		{"hub 502", 502, ``, 0, "session-hub-unavailable"},
		{"hub timeout", 200, hubUser44, 2 * time.Second, "session-hub-unavailable"},
		{"malformed JSON", 200, `{"id":44,"username":`, 0, "session-hub-unavailable"},
		{"hub 404", 404, `{"error":"not_found"}`, 0, "session-hub-invalid"},
		{"hub 401", 401, `{"error":"unauthorized"}`, 0, "session-hub-invalid"},
		{"another user's id", 200, `{"id":45,"username":"other-viewer-n"}`, 0, "session-id-mismatch"},
		// refusesMemorializedSession applies to a fetched user too (session-client.ts:205).
		{"memorialized", 200, `{"id":44,"username":"memorial-viewer-s","memorialized":true}`, 0, ""},
		// refuseModerationAccountSession (src/server/auth/session-client.ts:70).
		{"the moderation account", 200, `{"id":44,"username":"civitaiMODERATION"}`, 0, ""},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f, h, tok := hubFixture(t, true, c.status, c.body)
			h.mu.Lock()
			h.delay = c.delay
			h.mu.Unlock()
			u, err := f.r.Resolve(context.Background(), request(map[string]string{"Cookie": "__Secure-civ-token=" + tok}, "/x"))
			if fallback.Reason(err) != c.want {
				t.Fatalf("fallback %q (%v), want %q", fallback.Reason(err), err, c.want)
			}
			if u != nil {
				t.Fatalf("user %+v, want none", u)
			}
			if err == nil && c.want == "" && h.hits.Load() != 1 {
				t.Fatalf("hub requests = %d, want 1", h.hits.Load())
			}
		})
	}
}
