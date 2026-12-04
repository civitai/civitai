package server

import (
	"context"
	"crypto/sha512"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"reflect"
	"testing"
	"time"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/vmihailenco/msgpack/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// Signed-in callers on the public GET /api/v1/models list (FEED_GO_V1_MODELS_SERVE_SIGNED_IN; DESIGN.md
// §16.14). Node's handler searches with searchViewer's viewer: the session's user, or a full-scope
// personal key's (src/pages/api/v1/models/index.ts searchViewer). With the switch on that viewer is
// decided here (v1ListSession, v1ListCredential) and handed to the port (listViewer, v1models.ListViewer);
// everything the port does not answer exactly as Node does is handed back under a narrower reason.
// Every expected viewer and reason is a literal.

// putSession writes a session entry into the compute fixture's session cache.
func putSession(t *testing.T, f *computeFixture, id int, v map[string]any) {
	t.Helper()
	b, err := msgpack.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	f.s.Resolver.Sessions.Redis.(*testkit.Redis).SetString("session:data2:"+itoa(id), b)
}

// putKey writes a full-scope personal key for userID, used a minute ago (no lastUsedAt write due), and
// that user's session entry, into v1BearerResolver's cache.
func putKey(t *testing.T, r *auth.Resolver, name string, userID int, session map[string]any) {
	t.Helper()
	cache := r.APIKeys.Cache.Redis.(*testkit.Redis)
	put := func(key string, v any) {
		b, err := msgpack.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		cache.SetString(key, b)
	}
	sum := sha512.Sum512([]byte(name + bearerTestSecret))
	put("packed:caches:api-key-principal:"+hex.EncodeToString(sum[:]), map[string]any{"apiKey": map[string]any{
		"id": userID, "userId": userID, "tokenScope": auth.ScopeFull, "tokenScopeWide": auth.ScopeFull,
		"lastUsedAt": time.Now().Add(-time.Minute), "buzzLimit": nil, "clientId": nil, "type": "User", "expiresAt": nil,
	}})
	if session != nil {
		put("session:data2:"+itoa(userID), session)
	}
}

// listDecision is what the list's compute was handed: the viewer (nil: none) and the signed-out marker.
type listDecision struct {
	viewer    *v1models.ListViewer
	signedOut bool
}

// recordListDecisions wraps s's list compute to record, per call, the decision it was handed.
func recordListDecisions(s *Server) *[]listDecision {
	got := &[]listDecision{}
	inner := s.computeV1ModelsFn
	s.computeV1ModelsFn = func(ctx context.Context, r *http.Request) (*computed, error) {
		*got = append(*got, listDecision{viewer: listViewer(ctx), signedOut: listSignedOut(ctx)})
		return inner(ctx, r)
	}
	return got
}

// The PickleTensor / full / fp32 preferences, merged over the defaults (v1models.FilePreferences).
var picklePrefs = map[string]string{"format": "PickleTensor", "size": "full", "fp": "fp32", "quantType": "Q4_K_M"}

// A session cookie, both switches on: a non-banned user is answered as the viewer (the port runs once,
// with that viewer: id, username, merged file preferences) on the credentialed headers; a moderator, a
// query naming an own list and file preferences not read here are handed back each under its own
// `v1-models-signed-in-*` reason; a banned user is still Node's 403 (`v1-models-session-banned`), a
// session-cache miss its own reason, and a cookie resolving to nobody the signed-out answer. Every
// request is counted once under its class. The served rows are red on origin/main by construction:
// there a resolved user is always `v1-models-session` (the switch and the viewer do not exist).
func TestServeV1ModelsListSignedInSession(t *testing.T) {
	f := newComputeFixture(t)
	putSession(t, f, 44, map[string]any{"id": 44, "username": "prefs-d", "filePreferences": map[string]any{"format": "PickleTensor", "size": "full", "fp": "fp32"}})
	putSession(t, f, 45, map[string]any{"id": 45, "username": "default-e", "filePreferences": map[string]any{"size": "pruned", "fp": "fp16", "format": "SafeTensor"}})
	putSession(t, f, 46, map[string]any{"id": 46, "username": "oddprefs-f", "filePreferences": map[string]any{"fp": nil}})
	const list = "/api/v1/models?limit=2"
	cases := []struct {
		name   string
		target string
		sub    int // 0 = a token that does not verify
		reason string
		class  string
		viewer *v1models.ListViewer // the viewer handed to the port when served; nil = signed out
	}{
		{"a user: the viewer", list, 42, "", V1ModelsListSessionSignedIn, &v1models.ListViewer{ID: 42, Username: "viewer-a"}},
		{"a user with non-default file preferences: carried, merged", list, 44, "", V1ModelsListSessionSignedIn, &v1models.ListViewer{ID: 44, Username: "prefs-d", FilePreferences: picklePrefs}},
		{"a user with the column-default preferences: the defaults", list, 45, "", V1ModelsListSessionSignedIn, &v1models.ListViewer{ID: 45, Username: "default-e"}},
		{"a user, nsfw: the viewer", list + "&nsfw=true", 42, "", V1ModelsListSessionSignedIn, &v1models.ListViewer{ID: 42, Username: "viewer-a"}},
		{"a moderator", list, 7, "v1-models-signed-in-moderator", V1ModelsListSessionSignedIn, nil},
		{"own list: hidden", list + "&hidden=true", 42, "v1-models-signed-in-own-list", V1ModelsListSessionSignedIn, nil},
		{"own list: favorites, any value", list + "&favorites=false", 42, "v1-models-signed-in-own-list", V1ModelsListSessionSignedIn, nil},
		{"own list: followed", list + "&followed=true", 42, "v1-models-signed-in-own-list", V1ModelsListSessionSignedIn, nil},
		{"file preferences not read here (a null fp)", list, 46, "v1-models-signed-in-file-preferences", V1ModelsListSessionSignedIn, nil},
		{"a banned user: Node's 403", list, 43, "v1-models-session-banned", V1ModelsListSessionBanned, nil},
		{"a session-cache miss (preferences unread)", list, 99, "session-cache-miss", V1ModelsListSessionError, nil},
		{"nobody: signed out", list, 0, "", V1ModelsListSessionUnresolved, nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, computes := serveV1Server(t, reg, true)
			s.Resolver = f.s.Resolver
			s.V1ListAnonSessions, s.V1ListSignedIn = true, true
			decisions := recordListDecisions(s)
			cookie := "civ-token=not-a-token"
			if tc.sub != 0 {
				cookie = "civ-token=" + f.token(t, tc.sub)
			}
			w := httptest.NewRecorder()
			s.ServeV1ModelsHTTP(w, v1Request(tc.target, map[string]string{"Cookie": cookie}))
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
			if w.Code != http.StatusOK || up.count() != 0 || *computes != 1 || w.Header().Get(ServedByHeader) != ServedByGo {
				t.Fatalf("code=%d proxied=%d computes=%d served-by=%q, want Go's 200", w.Code, up.count(), *computes, w.Header().Get(ServedByHeader))
			}
			if len(*decisions) != 1 || !reflect.DeepEqual((*decisions)[0].viewer, tc.viewer) || (*decisions)[0].signedOut {
				t.Fatalf("decisions %+v, want one with viewer %+v", *decisions, tc.viewer)
			}
			if vary := w.Header().Get("Vary"); vary != "Authorization, Cookie" {
				t.Fatalf("Vary %q, want the credentialed Vary", vary)
			}
		})
	}
}

// The same signed-in session requests with FEED_GO_V1_MODELS_SERVE_SIGNED_IN off are today's
// hand-backs (`v1-models-session`, counted resolved), whatever the user; a moderator and an own list
// included. Invariant guard for the default (the pre-change code answered them the same).
func TestServeV1ModelsListSignedInSessionOff(t *testing.T) {
	if (&Server{}).V1ListSignedIn {
		t.Fatal("V1ListSignedIn is on in a zero Server")
	}
	f := newComputeFixture(t)
	for _, tc := range []struct {
		target string
		sub    int
	}{
		{"/api/v1/models?limit=2", 42},
		{"/api/v1/models?limit=2", 7},
		{"/api/v1/models?limit=2&hidden=true", 42},
	} {
		reg := prometheus.NewRegistry()
		s, up, computes := serveV1Server(t, reg, true)
		s.Resolver = f.s.Resolver
		s.V1ListAnonSessions = true
		s.ServeV1ModelsHTTP(httptest.NewRecorder(), v1Request(tc.target, map[string]string{"Cookie": "civ-token=" + f.token(t, tc.sub)}))
		if up.count() != 1 || *computes != 0 || v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": "v1-models-session"}) != 1 {
			t.Fatalf("%s user %d: proxied=%d computes=%d, want handed back v1-models-session", tc.target, tc.sub, up.count(), *computes)
		}
		assertListSessionCounts(t, reg, V1ModelsListSessionResolved)
	}
}

// A full-scope personal key with both FEED_GO_V1_MODELS_SERVE_CREDENTIAL and the switch on: the key's
// user is the viewer (class full-viewer, no signed-out marker); a moderator's full key, an own list and
// unreadable preferences are handed back; a banned user's full key stands for no session and is
// answered signed out (full-no-session, the signed-out marker); a key whose user is not in the session
// cache is handed back under its own reason (full); a scoped key is unchanged (scoped, signed out).
// The served full-key rows are red on origin/main by construction (`v1-models-key-full` there).
func TestServeV1ModelsListSignedInKey(t *testing.T) {
	const list = "/api/v1/models?limit=2"
	cases := []struct {
		name      string
		target    string
		key       string // "" = the ?token= in target
		reason    string
		class     string
		viewer    *v1models.ListViewer
		signedOut bool
	}{
		{"a full-scope key: its user", list, "k-full", "", auth.ListKeyFullViewer, &v1models.ListViewer{ID: 61, Username: "full-a"}, false},
		{"?token= a full-scope key: its user", list + "&token=k-full", "", "", auth.ListKeyFullViewer, &v1models.ListViewer{ID: 61, Username: "full-a"}, false},
		{"a full key with preferences", list, "k-full-prefs", "", auth.ListKeyFullViewer, &v1models.ListViewer{ID: 72, Username: "prefs-g", FilePreferences: picklePrefs}, false},
		{"a moderator's full key", list, "k-full-mod", "v1-models-signed-in-moderator", auth.ListKeyFullViewer, nil, false},
		{"a full key, own list", list + "&hidden=true", "k-full", "v1-models-key-own-list", auth.ListKeyFullViewer, nil, false},
		{"a full key, unreadable preferences", list, "k-full-oddprefs", "v1-models-signed-in-file-preferences", auth.ListKeyFullViewer, nil, false},
		{"a banned user's full key: no session, signed out", list, "k-banned", "", auth.ListKeyFullNoSession, nil, true},
		{"a full key whose user is not cached", list, "k-full-nosession", "session-cache-miss", auth.ListKeyFull, nil, false},
		{"a scoped key: unchanged", list, "k-read", "", auth.ListKeyScoped, nil, true},
		{"a scoped key, own list: unchanged", list + "&hidden=true", "k-read", "v1-models-key-own-list", auth.ListKeyScoped, nil, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, computes := serveV1Server(t, reg, true)
			s.Resolver, _ = v1BearerResolver(t)
			putKey(t, s.Resolver, "k-full-mod", 70, map[string]any{"id": 70, "username": "mod-f", "isModerator": true})
			putKey(t, s.Resolver, "k-full-nosession", 71, nil)
			putKey(t, s.Resolver, "k-full-prefs", 72, map[string]any{"id": 72, "username": "prefs-g", "filePreferences": map[string]any{"format": "PickleTensor", "size": "full", "fp": "fp32"}})
			putKey(t, s.Resolver, "k-full-oddprefs", 73, map[string]any{"id": 73, "username": "odd-h", "filePreferences": "fp32"})
			s.V1ModelsServeCredential, s.V1ListSignedIn = true, true
			decisions := recordListDecisions(s)
			req := v1Request(tc.target, nil)
			if tc.key != "" {
				req.Header.Set("Authorization", "Bearer "+tc.key)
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
				if w.Code != http.StatusTeapot || up.count() != 1 || *computes != 0 {
					t.Fatalf("code=%d proxied=%d computes=%d, want 418, 1, 0", w.Code, up.count(), *computes)
				}
				if n := v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": tc.reason}); n != 1 {
					t.Fatalf("fallback{%s} = %v, want 1", tc.reason, n)
				}
				return
			}
			if w.Code != http.StatusOK || up.count() != 0 || *computes != 1 {
				t.Fatalf("code=%d proxied=%d computes=%d, want Go's 200", w.Code, up.count(), *computes)
			}
			if len(*decisions) != 1 || !reflect.DeepEqual((*decisions)[0].viewer, tc.viewer) || (*decisions)[0].signedOut != tc.signedOut {
				t.Fatalf("decisions %+v, want one with viewer %+v signed-out %v", *decisions, tc.viewer, tc.signedOut)
			}
			if vary, cc := w.Header().Get("Vary"), w.Header().Get("Cache-Control"); vary != "Authorization, Cookie" || cc != privateCacheControl {
				t.Fatalf("Vary %q Cache-Control %q, want the credentialed headers", vary, cc)
			}
		})
	}
}

// With the credential switch on and FEED_GO_V1_MODELS_SERVE_SIGNED_IN off, a full-scope key is today's
// `v1-models-key-full` (class full), with exactly one principal read; with it on the same key is read
// once too: the switch adds the user's session read, never a second principal read (the lastUsedAt
// decision is made once, in the same place).
func TestServeV1ModelsListSignedInKeyReadsThePrincipalOnce(t *testing.T) {
	for _, on := range []bool{false, true} {
		reg := prometheus.NewRegistry()
		s, up, computes := serveV1Server(t, reg, true)
		resolver, reads := v1BearerResolver(t)
		s.Resolver = resolver
		s.V1ModelsServeCredential, s.V1ListSignedIn = true, on
		s.ServeV1ModelsHTTP(httptest.NewRecorder(), v1Request("/api/v1/models?limit=2", map[string]string{"Authorization": "Bearer k-full"}))
		if reads.Load() != 1 {
			t.Fatalf("on=%v: principal reads = %d, want 1", on, reads.Load())
		}
		if !on && (up.count() != 1 || *computes != 0 || v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": "v1-models-key-full"}) != 1 || listKeyCount(t, reg, auth.ListKeyFull) != 1) {
			t.Fatalf("off: proxied=%d computes=%d, want handed back v1-models-key-full, class full", up.count(), *computes)
		}
		if on && (up.count() != 0 || *computes != 1 || listKeyCount(t, reg, auth.ListKeyFullViewer) != 1) {
			t.Fatalf("on: proxied=%d computes=%d, want served, class full-viewer", up.count(), *computes)
		}
	}
}

// The real port behind the decision: a signed-in viewer reaches v1models.ServeList (here configured
// without image URLs, so a request that passes every viewer check ends at `v1-models-unconfigured-urls`).
// A `username` filter that may name the viewer is handed back (`v1-models-signed-in-own-username`:
// enforceBlockedBrowsingTagsForModels' own scope is not ported), another username passes; a query
// carrying hidden tags, users or models (`excludedTagIds`, `excludedUserIds`, `excludedModelIds`: the
// only way hidden preferences reach Node's list, which reads none from the session) keeps the unported
// key's own fallback, as for any caller.
func TestServeV1ModelsListSignedInReachesThePort(t *testing.T) {
	f := newComputeFixture(t)
	putSession(t, f, 47, map[string]any{"id": 47, "username": "Viewer_C"})
	const list = "/api/v1/models?limit=2"
	for _, tc := range []struct {
		name, target, reason string
	}{
		{"no filter: past the viewer checks", list, "v1-models-unconfigured-urls"},
		{"username: the viewer, lowercase", list + "&username=viewer_c", "v1-models-signed-in-own-username"},
		{"username: the viewer, as typed with a space", list + "&username=Viewer%20C", "v1-models-signed-in-own-username"},
		{"username: someone else", list + "&username=someone", "v1-models-unconfigured-urls"},
		{"hidden tags in the query", list + "&excludedTagIds=5", "v1-models-excludedTagIds"},
		{"hidden users in the query", list + "&excludedUserIds=5", "v1-models-excludedUserIds"},
		{"hidden models in the query", list + "&excludedModelIds=5", "v1-models-excludedModelIds"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, _ := serveV1Server(t, reg, true)
			s.computeV1ModelsFn = nil // the real compute
			s.V1Models = &V1ModelsDeps{Deps: &v1models.Deps{Config: v1models.Config{BaseURL: "https://s.example"}}}
			s.Resolver = f.s.Resolver
			s.V1ListAnonSessions, s.V1ListSignedIn = true, true
			s.ServeV1ModelsHTTP(httptest.NewRecorder(), v1Request(tc.target, map[string]string{"Cookie": "civ-token=" + f.token(t, 47)}))
			if up.count() != 1 {
				t.Fatalf("proxied=%d, want 1", up.count())
			}
			if n := v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": tc.reason}); n != 1 {
				t.Fatalf("fallback{%s} = %v, want 1", tc.reason, n)
			}
		})
	}
}

// Serve-parity on signed-in answers: a full-scope key's answer (viewer class full-key-user) is replayed
// with its key to the /api/v1 Node app, compared, never skipped_credential; a signed-in session's
// answer is replayed with the request's own cookie (a cookie is no API credential). So a viewer whose
// answer Node computes differently reads as a serve-parity mismatch before any ramp.
func TestServeParityV1ModelsListReplaysSignedIn(t *testing.T) {
	t.Run("a full-scope key", func(t *testing.T) {
		reg := prometheus.NewRegistry()
		node := restAnswer(http.StatusOK, v1ListBody, privateCacheControl, v1ListETag)
		node.respHdr["Vary"] = "Authorization, Cookie"
		s, trpcNode := v1ParitySrv(t, reg, node)
		s.Resolver, _ = v1BearerResolver(t)
		s.V1ModelsServeCredential, s.V1ListSignedIn = true, true
		w := httptest.NewRecorder()
		s.ServeV1ModelsHTTP(w, v1Request("/api/v1/models?limit=2", map[string]string{"Authorization": "Bearer k-full"}))
		s.shadows.Wait()
		if w.Code != http.StatusOK || w.Header().Get(ServedByHeader) != ServedByGo {
			t.Fatalf("precondition: code=%d, want Go's 200", w.Code)
		}
		if node.callCount() != 1 || trpcNode.callCount() != 0 || node.headers[0].Get("Authorization") != "Bearer k-full" {
			t.Fatalf("replays %d (v1) %d (tRPC), Authorization %q, want 1, 0, the key", node.callCount(), trpcNode.callCount(), node.headers)
		}
		if v1ParityOutcome(t, reg, EndpointV1Models, ParityCompared) != 1 || v1ParityOutcome(t, reg, EndpointV1Models, ParitySkippedCredential) != 0 {
			t.Fatalf("serve_parity compared=%v skipped_credential=%v, want 1, 0", v1ParityOutcome(t, reg, EndpointV1Models, ParityCompared), v1ParityOutcome(t, reg, EndpointV1Models, ParitySkippedCredential))
		}
		if v := compareCount(t, reg, EndpointV1Models, "match", SourceServeParity); v != 1 {
			t.Fatalf("compare{match,serve-parity} = %v, want 1", v)
		}
	})
	t.Run("a session", func(t *testing.T) {
		f := newComputeFixture(t)
		reg := prometheus.NewRegistry()
		node := restAnswer(http.StatusOK, v1ListBody, privateCacheControl, v1ListETag)
		node.respHdr["Vary"] = "Authorization, Cookie"
		s, _ := v1ParitySrv(t, reg, node)
		s.Resolver = f.s.Resolver
		s.V1ListAnonSessions, s.V1ListSignedIn = true, true
		cookie := "civ-token=" + f.token(t, 42)
		w := httptest.NewRecorder()
		s.ServeV1ModelsHTTP(w, v1Request("/api/v1/models?limit=2", map[string]string{"Cookie": cookie}))
		s.shadows.Wait()
		if w.Header().Get(ServedByHeader) != ServedByGo {
			t.Fatalf("precondition: not served by Go (code %d)", w.Code)
		}
		if node.callCount() != 1 || node.headers[0].Get("Cookie") != cookie {
			t.Fatalf("replays=%d, want 1 with the request's cookie", node.callCount())
		}
		if v := compareCount(t, reg, EndpointV1Models, "match", SourceServeParity); v != 1 {
			t.Fatalf("compare{match,serve-parity} = %v, want 1", v)
		}
	})
	// Node answering differently for the viewer is a serve-parity mismatch, not a match.
	t.Run("a different Node answer is a mismatch", func(t *testing.T) {
		reg := prometheus.NewRegistry()
		node := restAnswer(http.StatusOK, `{"items":[{"id":2}],"metadata":{}}`, privateCacheControl, v1ListETag)
		node.respHdr["Vary"] = "Authorization, Cookie"
		s, _ := v1ParitySrv(t, reg, node)
		s.Resolver, _ = v1BearerResolver(t)
		s.V1ModelsServeCredential, s.V1ListSignedIn = true, true
		s.ServeV1ModelsHTTP(httptest.NewRecorder(), v1Request("/api/v1/models?limit=2", map[string]string{"Authorization": "Bearer k-full"}))
		s.shadows.Wait()
		if v := compareCount(t, reg, EndpointV1Models, "match", SourceServeParity); v != 0 {
			t.Fatalf("compare{match,serve-parity} = %v, want 0", v)
		}
		if v1ParityOutcome(t, reg, EndpointV1Models, ParityCompared) != 1 {
			t.Fatal("the replay was not compared")
		}
	})
}

// parityReplaysCredential on the list: the full-key viewer class replays with its key, as the
// signed-out key class does. Literal ledger.
func TestParityReplaysCredentialOnFullKeyViewer(t *testing.T) {
	if V1ModelsViewerFullKey != "full-key-user" {
		t.Fatalf("V1ModelsViewerFullKey = %q", V1ModelsViewerFullKey)
	}
	for _, c := range []struct {
		endpoint, class string
		want            bool
	}{
		{EndpointV1Models, V1ModelsViewerFullKey, true},
		{EndpointV1ModelsID, V1ModelsViewerFullKey, false},
		{EndpointV1Images, V1ModelsViewerFullKey, false},
	} {
		if got := parityReplaysCredential(c.endpoint, nil, &computed{viewerClass: c.class}); got != c.want {
			t.Errorf("%s / %q: %v, want %v", c.endpoint, c.class, got, c.want)
		}
	}
}
