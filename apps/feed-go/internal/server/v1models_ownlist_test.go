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
	"github.com/civitai/civitai/apps/feed-go/internal/nodeanswer"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
	"github.com/civitai/civitai/apps/feed-go/internal/v1models"
)

// The caller's own lists on the public GET /api/v1/models (FEED_GO_V1_MODELS_SERVE_OWN_LIST; DESIGN.md
// §16.16). Node (src/pages/api/v1/models/index.ts): `favorites` or `hidden` with no session, or with a
// key short of CollectionsRead under REST_SCOPE_ENFORCE=enforce, is the 401 (:57, :71-77;
// session-scope.ts requestHoldsScope); getApiAuthSession(MODEL_VIEW_SCOPE) gives no session to a key
// holding neither ModelsRead nor AIServicesRead under enforce (applySessionScope); searchViewer keeps a
// session's and a full-scope key's user, and a scoped key's user (moderator rights withheld) only when an
// own list reads true (:251-262). Every expected viewer, reason, status, body and count is a literal.

// The scope bits (packages/civitai-auth/src/token-scope.ts), literal.
const (
	scopeModelsRead      int64 = 1 << 2  // 4
	scopeMediaRead       int64 = 1 << 5  // 32
	scopeAIServicesRead  int64 = 1 << 14 // 16384
	scopeCollectionsRead int64 = 1 << 17 // 131072
)

// putScopedKey writes a key of scope for userID, used a minute ago, and that user's session entry
// (nil: none), into v1BearerResolver's cache.
func putScopedKey(t *testing.T, r *auth.Resolver, name string, userID int, scope int64, session map[string]any) {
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
		"id": userID, "userId": userID, "tokenScope": scope, "tokenScopeWide": scope,
		"lastUsedAt": time.Now().Add(-time.Minute), "buzzLimit": nil, "clientId": nil, "type": "User", "expiresAt": nil,
	}})
	if session != nil {
		put("session:data2:"+itoa(userID), session)
	}
}

// ownListDecision is what the list's compute was handed.
type ownListDecision struct {
	viewer    *v1models.ListViewer
	signedOut bool
	own       bool
}

func recordOwnListDecisions(s *Server) *[]ownListDecision {
	got := &[]ownListDecision{}
	inner := s.computeV1ModelsFn
	s.computeV1ModelsFn = func(ctx context.Context, r *http.Request) (*computed, error) {
		*got = append(*got, ownListDecision{viewer: listViewer(ctx), signedOut: listSignedOut(ctx), own: listOwnList(ctx)})
		return inner(ctx, r)
	}
	return got
}

// ownListCount is feed_go_v1_models_own_list_total{feed_endpoint="v1-models", caller, outcome, reason};
// a missing series fails.
func ownListCount(t *testing.T, reg *prometheus.Registry, caller, outcome, reason string) float64 {
	t.Helper()
	v, found := metricValue(t, reg, "feed_go_v1_models_own_list_total", map[string]string{"feed_endpoint": EndpointV1Models, "caller": caller, "outcome": outcome, "reason": reason})
	if !found {
		t.Fatalf("feed_go_v1_models_own_list_total{caller=%q,outcome=%q,reason=%q} is not exported", caller, outcome, reason)
	}
	return v
}

// ownListTotal is the sum of every feed_go_v1_models_own_list_total series.
func ownListTotal(t *testing.T, reg *prometheus.Registry) float64 {
	t.Helper()
	mfs, err := reg.Gather()
	if err != nil {
		t.Fatal(err)
	}
	sum := 0.0
	for _, mf := range mfs {
		if mf.GetName() == "feed_go_v1_models_own_list_total" {
			for _, m := range mf.GetMetric() {
				sum += m.GetCounter().GetValue()
			}
		}
	}
	return sum
}

// assertOwnListCounts holds every own-list series at 0 except want (caller "" = none counted): the
// (caller, outcome) series under reason, its fallback reason on handed-back and "" on every other
// outcome. Each (caller, outcome) is exported from the start, handed-back under `other` too.
func assertOwnListCounts(t *testing.T, reg *prometheus.Registry, caller, outcome, reason string) {
	t.Helper()
	for _, c := range []string{"session", "full-key", "scoped-key"} {
		for _, o := range []string{"answered", "unauthorized", "fixed", "favorites-missing", "handed-back"} {
			seeded := ""
			if o == "handed-back" {
				seeded = "other"
			}
			if c != caller || o != outcome {
				if n := ownListCount(t, reg, c, o, seeded); n != 0 {
					t.Fatalf("own_list{%s,%s,%q} = %v, want 0", c, o, seeded, n)
				}
			}
		}
	}
	want := 0.0
	if caller != "" {
		want = 1
		label := ""
		if outcome == "handed-back" {
			label = reason
		}
		if n := ownListCount(t, reg, caller, outcome, label); n != 1 {
			t.Fatalf("own_list{%s,%s,%q} = %v, want 1", caller, outcome, label, n)
		}
	}
	if n := ownListTotal(t, reg); n != want {
		t.Fatalf("own_list total %v, want %v", n, want)
	}
}

// ownListCase is one public list request and Node's answer to it.
type ownListCase struct {
	name    string
	target  string
	key     string // Authorization: Bearer <key>; "" = none
	session int    // a session cookie for this compute-fixture user; 0 = none
	enforce string // REST_SCOPE_ENFORCE
	// status is the answer: 200 (computed with viewer / signedOut / own), 401 (Node's), or 418 (handed
	// back under reason).
	status    int
	reason    string
	viewer    *v1models.ListViewer
	signedOut bool
	caller    string // the own-list counter's caller; "" = not counted
	outcome   string
}

const ownListPath = "/api/v1/models?limit=2"

var ownListCases = []ownListCase{
	// A session: no token scope, so requestHoldsScope passes whatever REST_SCOPE_ENFORCE says.
	{"session, hidden", ownListPath + "&hidden=true", "", 42, "enforce", 200, "", &v1models.ListViewer{ID: 42, Username: "viewer-a"}, false, "session", "answered"},
	{"session, favorites", ownListPath + "&favorites=1", "", 42, "off", 200, "", &v1models.ListViewer{ID: 42, Username: "viewer-a"}, false, "session", "answered"},
	{"session, followed", ownListPath + "&followed=true", "", 42, "report", 200, "", &v1models.ListViewer{ID: 42, Username: "viewer-a"}, false, "session", "answered"},
	{"session, favorites=false: still the viewer", ownListPath + "&favorites=false", "", 42, "enforce", 200, "", &v1models.ListViewer{ID: 42, Username: "viewer-a"}, false, "session", "answered"},
	{"session, a moderator: still handed back", ownListPath + "&hidden=true", "", 7, "enforce", 418, "v1-models-signed-in-moderator", nil, false, "", ""},
	// A full-scope key: every bit, CollectionsRead included.
	{"full key, hidden, enforce", ownListPath + "&hidden=true", "k-full", 0, "enforce", 200, "", &v1models.ListViewer{ID: 61, Username: "full-a"}, false, "full-key", "answered"},
	{"full key, favorites", ownListPath + "&favorites=true", "k-full", 0, "off", 200, "", &v1models.ListViewer{ID: 61, Username: "full-a"}, false, "full-key", "answered"},
	// A scoped key holding CollectionsRead and ModelsRead (the read-only preset).
	{"scoped key with CollectionsRead, hidden, enforce", ownListPath + "&hidden=true", "k-read", 0, "enforce", 200, "", &v1models.ListViewer{ID: 62, Username: "read-b", NoOwnerView: true}, false, "scoped-key", "answered"},
	{"scoped key with CollectionsRead, followed, enforce", ownListPath + "&followed=yes", "k-read", 0, "enforce", 200, "", &v1models.ListViewer{ID: 62, Username: "read-b", NoOwnerView: true}, false, "scoped-key", "answered"},
	{"scoped key, hidden=false: signed out, own keys read", ownListPath + "&hidden=false", "k-read", 0, "enforce", 200, "", nil, true, "scoped-key", "answered"},
	{"a moderator's scoped key: the user, rights withheld", ownListPath + "&hidden=true", "k-mod", 0, "enforce", 200, "", &v1models.ListViewer{ID: 64, Username: "mod-d", NoOwnerView: true}, false, "scoped-key", "answered"},
	// A scoped key with ModelsRead but no CollectionsRead.
	{"no CollectionsRead, favorites, enforce: 401", ownListPath + "&favorites=true", "k-models", 0, "enforce", 401, "v1-models-own-list-key-scope", nil, false, "scoped-key", "unauthorized"},
	{"no CollectionsRead, hidden=false, enforce: 401 (the key is named)", ownListPath + "&hidden=false", "k-models", 0, "enforce", 401, "v1-models-own-list-key-scope", nil, false, "scoped-key", "unauthorized"},
	{"no CollectionsRead, favorites, report: the user", ownListPath + "&favorites=true", "k-models", 0, "report", 200, "", &v1models.ListViewer{ID: 66, Username: "models-g", NoOwnerView: true}, false, "scoped-key", "answered"},
	{"no CollectionsRead, favorites, off: the user", ownListPath + "&favorites=true", "k-models", 0, "off", 200, "", &v1models.ListViewer{ID: 66, Username: "models-g", NoOwnerView: true}, false, "scoped-key", "answered"},
	{"no CollectionsRead, followed, enforce: no 401 for followed", ownListPath + "&followed=true", "k-models", 0, "enforce", 200, "", &v1models.ListViewer{ID: 66, Username: "models-g", NoOwnerView: true}, false, "scoped-key", "answered"},
	// A key with AIServicesRead and CollectionsRead (MODEL_VIEW_SCOPE's other bit).
	{"AIServicesRead and CollectionsRead, hidden, enforce", ownListPath + "&hidden=true", "k-ai", 0, "enforce", 200, "", &v1models.ListViewer{ID: 67, Username: "ai-h", NoOwnerView: true}, false, "scoped-key", "answered"},
	// A key short of MODEL_VIEW_SCOPE: no session under enforce.
	{"MediaRead only, hidden, enforce: no session, 401", ownListPath + "&hidden=true", "k-images", 0, "enforce", 401, "v1-models-own-list-key-no-session", nil, false, "scoped-key", "unauthorized"},
	{"MediaRead only, hidden, off: the user", ownListPath + "&hidden=true", "k-images", 0, "off", 200, "", &v1models.ListViewer{ID: 63, Username: "images-c", NoOwnerView: true}, false, "scoped-key", "answered"},
	{"MediaRead only, followed, enforce: signed-out followed, handed back", ownListPath + "&followed=true", "k-images", 0, "enforce", 418, "v1-models-own-list-signed-out", nil, false, "scoped-key", "handed-back"},
	// A banned user's scoped key stands for no session, whatever REST_SCOPE_ENFORCE says.
	{"a banned user's scoped key, favorites, off: 401", ownListPath + "&favorites=true", "k-banned-read", 0, "off", 401, "v1-models-own-list-key-no-session", nil, false, "scoped-key", "unauthorized"},
	// A value the schema rejects is not decided here.
	{"scoped key, hidden=maybe", ownListPath + "&hidden=maybe", "k-read", 0, "enforce", 418, "v1-models-own-list-input", nil, false, "scoped-key", "handed-back"},
	// Unchanged: a banned user's full key (no session) and a key with no own list.
	{"a banned user's full key, own list: still handed back", ownListPath + "&hidden=true", "k-banned", 0, "enforce", 418, "v1-models-key-own-list", nil, false, "", ""},
	{"scoped key, no own list: signed out, not counted", ownListPath, "k-models", 0, "enforce", 200, "", nil, true, "", ""},
}

// With the switch on, each caller's own list is decided as Node decides it: answered as the viewer
// (the compute handed the viewer and the own-list mark), Node's 401 answered here, or handed back under
// a narrower reason; each counted once under its caller and outcome. Red on the stubbed path: every own
// list there is handed back (`v1-models-signed-in-own-list`, `v1-models-key-own-list`).
func TestServeV1ModelsOwnList(t *testing.T) {
	f := newComputeFixture(t)
	for _, tc := range ownListCases {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, computes := serveV1Server(t, reg, true)
			req := v1Request(tc.target, nil)
			if tc.session != 0 {
				s.Resolver = f.s.Resolver
				s.V1ListAnonSessions = true
				req.Header.Set("Cookie", "civ-token="+f.token(t, tc.session))
			} else {
				s.Resolver, _ = v1BearerResolver(t)
				putScopedKey(t, s.Resolver, "k-models", 66, scopeModelsRead, map[string]any{"id": 66, "username": "models-g"})
				putScopedKey(t, s.Resolver, "k-ai", 67, scopeAIServicesRead|scopeCollectionsRead, map[string]any{"id": 67, "username": "ai-h"})
				putScopedKey(t, s.Resolver, "k-banned-read", 68, auth.ScopeReadOnly, map[string]any{"id": 68, "username": "banned-i", "bannedAt": time.Now().Add(-time.Hour)})
				s.V1ModelsServeCredential = true
				req.Header.Set("Authorization", "Bearer "+tc.key)
			}
			s.V1ListSignedIn, s.V1ModelsServeOwnList, s.RestScopeEnforce = true, true, tc.enforce
			decisions := recordOwnListDecisions(s)
			w := httptest.NewRecorder()
			s.ServeV1ModelsHTTP(w, req)
			assertOwnListCounts(t, reg, tc.caller, tc.outcome, tc.reason)
			switch tc.status {
			case http.StatusTeapot:
				if w.Code != http.StatusTeapot || up.count() != 1 || *computes != 0 {
					t.Fatalf("code=%d proxied=%d computes=%d, want 418, 1, 0", w.Code, up.count(), *computes)
				}
				if n := v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": tc.reason}); n != 1 {
					t.Fatalf("fallback{%s} = %v, want 1", tc.reason, n)
				}
			case http.StatusUnauthorized:
				if w.Code != http.StatusUnauthorized || up.count() != 0 || *computes != 0 || w.Body.String() != `{"error":"Unauthorized"}` {
					t.Fatalf("code=%d body=%q proxied=%d computes=%d, want Node's 401 answered here", w.Code, w.Body.String(), up.count(), *computes)
				}
				if w.Header().Get(ServedByHeader) != ServedByGo || w.Header().Get("Vary") != "Authorization, Cookie" || w.Header().Get("Cache-Control") != privateCacheControl {
					t.Fatalf("served-by %q Vary %q Cache-Control %q, want Go's, with the credentialed headers", w.Header().Get(ServedByHeader), w.Header().Get("Vary"), w.Header().Get("Cache-Control"))
				}
				if n := v1Count(t, reg, EndpointV1Models, "feed_go_requests_total", map[string]string{"mode": "serve", "outcome": OutcomeFixedAnswer}); n != 1 {
					t.Fatalf("requests{fixed_answer} = %v, want 1", n)
				}
			default:
				if w.Code != http.StatusOK || up.count() != 0 || *computes != 1 {
					t.Fatalf("code=%d proxied=%d computes=%d, want Go's 200", w.Code, up.count(), *computes)
				}
				want := ownListDecision{viewer: tc.viewer, signedOut: tc.signedOut, own: tc.caller != ""}
				if len(*decisions) != 1 || !reflect.DeepEqual((*decisions)[0], want) {
					t.Fatalf("decisions %+v, want one %+v", *decisions, want)
				}
			}
		})
	}
}

// With the switch off every own list is today's hand-back, whatever the caller and REST_SCOPE_ENFORCE,
// and nothing is counted. Invariant guard for the default (the pre-change code answered them the same).
func TestServeV1ModelsOwnListOff(t *testing.T) {
	if (&Server{}).V1ModelsServeOwnList {
		t.Fatal("V1ModelsServeOwnList is on in a zero Server")
	}
	f := newComputeFixture(t)
	for _, tc := range []struct {
		target, key string
		session     int
		reason      string
	}{
		{ownListPath + "&hidden=true", "", 42, "v1-models-signed-in-own-list"},
		{ownListPath + "&favorites=true", "k-full", 0, "v1-models-key-own-list"},
		{ownListPath + "&followed=true", "k-read", 0, "v1-models-key-own-list"},
		{ownListPath + "&hidden=true", "k-images", 0, "v1-models-key-own-list"},
	} {
		reg := prometheus.NewRegistry()
		s, up, computes := serveV1Server(t, reg, true)
		req := v1Request(tc.target, nil)
		if tc.session != 0 {
			s.Resolver = f.s.Resolver
			s.V1ListAnonSessions = true
			req.Header.Set("Cookie", "civ-token="+f.token(t, tc.session))
		} else {
			s.Resolver, _ = v1BearerResolver(t)
			s.V1ModelsServeCredential = true
			req.Header.Set("Authorization", "Bearer "+tc.key)
		}
		s.V1ListSignedIn, s.RestScopeEnforce = true, "enforce"
		s.ServeV1ModelsHTTP(httptest.NewRecorder(), req)
		if up.count() != 1 || *computes != 0 || v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": tc.reason}) != 1 {
			t.Fatalf("%s %s: proxied=%d computes=%d, want handed back %s", tc.target, tc.key, up.count(), *computes, tc.reason)
		}
		assertOwnListCounts(t, reg, "", "", "")
	}
}

// The real port behind the decision, with the replica's own-list reads: a session's favorites list
// whose bookmark collections exist reaches the port past the reads (here configured without image URLs:
// `v1-models-unconfigured-urls`), one whose Model collection is missing is handed back
// `v1-models-own-list-favorites-missing` and counted favorites-missing (Node creates it first), and a
// signed-out caller's favorites is still the authed-only 401's fallback (the 401 switch off).
func TestServeV1ModelsOwnListReachesThePort(t *testing.T) {
	f := newComputeFixture(t)
	bookmarks := func(rows ...[]any) *testkit.DB {
		return &testkit.DB{Routes: []testkit.Route{
			{Match: `FROM "Collection" WHERE "userId" = $1`, Rows: func([]any) (*testkit.Rows, error) {
				return testkit.NewRows([]string{"id", "type"}, rows...), nil
			}},
			{Match: `FROM "Collection" c WHERE c.id = $1`, Rows: func([]any) (*testkit.Rows, error) {
				return testkit.NewRows([]string{"userId"}, []any{42}), nil
			}},
		}}
	}
	for _, tc := range []struct {
		name    string
		target  string
		session int
		db      *testkit.DB
		reason  string
		outcome string
	}{
		{"favorites: past the reads", ownListPath + "&favorites=true", 42, bookmarks([]any{11, "Article"}, []any{12, "Model"}), "v1-models-unconfigured-urls", "handed-back"},
		{"favorites, the Model collection missing", ownListPath + "&favorites=true", 42, bookmarks([]any{11, "Article"}), "v1-models-own-list-favorites-missing", "favorites-missing"},
		{"hidden: no read, past the parse", ownListPath + "&hidden=true", 42, bookmarks(), "v1-models-unconfigured-urls", "handed-back"},
		{"signed out, favorites: the authed-only 401's fallback", ownListPath + "&favorites=true", 0, bookmarks(), "v1-models-authed-only", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, up, _ := serveV1Server(t, reg, true)
			s.computeV1ModelsFn = nil // the real compute
			s.V1Models = &V1ModelsDeps{Deps: &v1models.Deps{DB: tc.db, Config: v1models.Config{BaseURL: "https://s.example"}}}
			s.Resolver = f.s.Resolver
			s.V1ListAnonSessions, s.V1ListSignedIn, s.V1ModelsServeOwnList, s.RestScopeEnforce = true, true, true, "enforce"
			headers := map[string]string{}
			if tc.session != 0 {
				headers["Cookie"] = "civ-token=" + f.token(t, tc.session)
			}
			s.ServeV1ModelsHTTP(httptest.NewRecorder(), v1Request(tc.target, headers))
			if up.count() != 1 {
				t.Fatalf("proxied=%d, want 1", up.count())
			}
			if n := v1Count(t, reg, EndpointV1Models, "feed_go_fallback_total", map[string]string{"reason": tc.reason}); n != 1 {
				t.Fatalf("fallback{%s} = %v, want 1", tc.reason, n)
			}
			caller := ""
			if tc.outcome != "" {
				caller = "session"
			}
			assertOwnListCounts(t, reg, caller, tc.outcome, tc.reason)
		})
	}
}

// The own-list 401 is a fixed answer of its own kind, on with FEED_GO_V1_MODELS_SERVE_OWN_LIST only
// (the signed-out authed-only 401 keeps FEED_GO_V1_MODELS_ANSWER_AUTHED_ONLY), and the list route
// answers it.
func TestOwnListUnauthorizedFixedAnswer(t *testing.T) {
	if nodeanswer.V1ModelsOwnListUnauthorized != "v1-models-own-list-unauthorized" {
		t.Fatalf("kind %q", nodeanswer.V1ModelsOwnListUnauthorized)
	}
	if (&Server{}).fixedAnswerOn(nodeanswer.V1ModelsOwnListUnauthorized) {
		t.Fatal("on in a zero Server")
	}
	if !(&Server{V1ModelsServeOwnList: true}).fixedAnswerOn(nodeanswer.V1ModelsOwnListUnauthorized) {
		t.Fatal("off with FEED_GO_V1_MODELS_SERVE_OWN_LIST on")
	}
	if (&Server{V1ModelsAnswerAuthOnly: true}).fixedAnswerOn(nodeanswer.V1ModelsOwnListUnauthorized) {
		t.Fatal("on with only the authed-only switch")
	}
}

// Serve-parity: a scoped key's own list answered for the key's user (viewer class scoped-key-own-list)
// is replayed with its key, as the other credentialed list classes are; never on another route.
func TestParityReplaysCredentialOnScopedOwnList(t *testing.T) {
	if V1ModelsViewerScopedKeyOwnList != "scoped-key-own-list" {
		t.Fatalf("V1ModelsViewerScopedKeyOwnList = %q", V1ModelsViewerScopedKeyOwnList)
	}
	for _, c := range []struct {
		endpoint string
		want     bool
	}{
		{EndpointV1Models, true},
		{EndpointV1ModelsID, false},
		{EndpointV1Images, false},
	} {
		if got := parityReplaysCredential(c.endpoint, nil, &computed{viewerClass: V1ModelsViewerScopedKeyOwnList}); got != c.want {
			t.Errorf("%s: %v, want %v", c.endpoint, got, c.want)
		}
	}
}

// A served scoped-key own list carries viewer class scoped-key-own-list; a session's and a full key's
// keep theirs (none, full-key-user).
func TestScopedOwnListViewerClass(t *testing.T) {
	for _, c := range []struct {
		key, want string
	}{
		{"k-read", "scoped-key-own-list"},
		{"k-full", "full-key-user"},
	} {
		reg := prometheus.NewRegistry()
		s, _, _ := serveV1Server(t, reg, true)
		s.Resolver, _ = v1BearerResolver(t)
		s.V1ModelsServeCredential, s.V1ListSignedIn, s.V1ModelsServeOwnList, s.RestScopeEnforce = true, true, true, "enforce"
		compute := s.v1ModelsCompute(EndpointV1Models, true)
		c2, err := compute(context.Background(), v1Request(ownListPath+"&hidden=true", map[string]string{"Authorization": "Bearer " + c.key}))
		if err != nil {
			t.Fatalf("%s: %v", c.key, err)
		}
		if c2.viewerClass != c.want {
			t.Errorf("%s: viewer class %q, want %q", c.key, c2.viewerClass, c.want)
		}
	}
}
