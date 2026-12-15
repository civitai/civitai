package server

import (
	"context"
	"crypto/sha512"
	"encoding/hex"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgconn"
	"github.com/prometheus/client_golang/prometheus"
	"github.com/vmihailenco/msgpack/v5"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/callerlimit"
	"github.com/civitai/civitai/apps/feed-go/internal/generationdata"
	"github.com/civitai/civitai/apps/feed-go/internal/hydrate"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// gdKeyResolver is a Resolver with API keys on over an in-memory principal cache, one key per case of
// TestGenerationDataKeyViewer, and the session entries of their users: 42 (viewer-a), 77 (a
// moderator), 66 (a banned user), 55 (a memorialized user). Every scope is a literal TokenScope value
// (packages/civitai-auth/src/token-scope.ts). k-due's lastUsedAt is two hours old (a write due); k-gone
// is a revocation tombstone. The returned cache is the one the resolver reads.
func gdKeyResolver(t *testing.T) (*auth.Resolver, *testkit.Redis) {
	t.Helper()
	cache := testkit.NewRedis()
	now := time.Now()
	put := func(key string, v any) {
		b, err := msgpack.Marshal(v)
		if err != nil {
			t.Fatal(err)
		}
		cache.SetString(key, b)
	}
	principal := func(name string) string {
		sum := sha512.Sum512([]byte(name + bearerTestSecret))
		return "packed:caches:api-key-principal:" + hex.EncodeToString(sum[:])
	}
	key := func(name string, id, userID, scope int, typ string, lastUsed time.Time) {
		put(principal(name), map[string]any{"apiKey": map[string]any{
			"id": id, "userId": userID, "tokenScope": scope, "tokenScopeWide": scope, "lastUsedAt": lastUsed,
			"buzzLimit": nil, "clientId": nil, "type": typ, "expiresAt": nil,
		}})
	}
	fresh := now.Add(-time.Minute)
	key("k-full-user", 1, 42, 33554431, "User", fresh)      // TokenScope.Full: the one key with a session's views
	key("k-media-read", 2, 42, 32, "User", fresh)           // MediaRead alone
	key("k-read-only", 3, 42, 10701093, "User", fresh)      // TokenScopePresets.ReadOnly (holds MediaRead)
	key("k-system-full", 4, 42, 33554431, "System", fresh)  // a System key holding Full: no owner view
	key("k-full-plus", 5, 42, 67108863, "User", fresh)      // Full | AppBlocksSubmit: not exactly Full
	key("k-models-read", 6, 42, 4, "User", fresh)           // ModelsRead alone: no MediaRead
	key("k-ai-services", 7, 42, 16384, "User", fresh)       // AIServicesRead alone
	key("k-mod-media", 9, 77, 32, "User", fresh)            // a moderator's MediaRead key
	key("k-mod-models", 10, 77, 4, "User", fresh)           // a moderator's key without MediaRead
	key("k-banned-media", 11, 66, 32, "User", fresh)        // a banned user's MediaRead key: no session
	key("k-memorial-full", 12, 55, 33554431, "User", fresh) // a memorialized user's full key: no session
	key("k-client-creds", 13, 42, 268435488, "User", fresh) // a client-credentials bit (1<<28) | MediaRead: no session
	key("k-mod-full", 15, 77, 33554431, "User", fresh)      // a moderator's full-scope personal key
	key("k-due", 16, 42, 32, "User", now.Add(-2*time.Hour)) // a lastUsedAt write due
	put(principal("k-gone"), map[string]any{"revoked": true})
	put("session:data2:42", map[string]any{"id": 42, "username": "viewer-a"})
	put("session:data2:77", map[string]any{"id": 77, "username": "mod-b", "isModerator": true})
	put("session:data2:66", map[string]any{"id": 66, "username": "banned-c", "bannedAt": "2026-01-01T00:00:00.000Z"})
	put("session:data2:55", map[string]any{"id": 55, "username": "gone-d", "memorialized": true})
	packed := &hydrate.PackedReader{Redis: cache}
	return &auth.Resolver{
		Sessions:    packed,
		CookieNames: auth.FixedCookieNames("__Secure-civ-token"),
		APIKeys:     &auth.APIKeys{Cache: packed, Secret: bearerTestSecret, Now: func() time.Time { return now }},
	}, cache
}

// gdReplica answers every statement with no row and records which visibility statement it was sent:
// "owner:<id>" for assertImageVisibleToViewer's statement with the viewer's owner exceptions (its
// viewer argument), "no-viewer" for the one with none (userId undefined).
type gdReplica struct {
	mu   sync.Mutex
	sent []string
}

func (g *gdReplica) db() *testkit.DB {
	return &testkit.DB{Routes: []testkit.Route{{SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		g.mu.Lock()
		defer g.mu.Unlock()
		switch {
		case strings.Contains(sql, `(i."acceptableMinor" = FALSE OR i."userId" = `):
			g.sent = append(g.sent, "owner:"+strconv.Itoa(args[1].(int)))
		case strings.Contains(sql, `(i."acceptableMinor" = FALSE)`):
			g.sent = append(g.sent, "no-viewer")
		default:
			g.sent = append(g.sent, "other")
		}
		return testkit.NewRows([]string{"id", "userId", "nsfwLevel", "postId", "ingestion", "blockedFor", "visibleSignedOut"}), nil
	}}}}
}

func (g *gdReplica) statements() string {
	g.mu.Lock()
	defer g.mu.Unlock()
	return strings.Join(g.sent, ",")
}

// gdKeyServer is the route's server (generationDataServer over the `offsite-a1111-cached` fixture) with
// the key resolver, a replica that returns no row (so an admitted key ends in the visibility
// statement's not-visible hand-back, which names the statement the viewer was read with), and the
// caller limit counting log-only.
func gdKeyServer(t *testing.T, reg *prometheus.Registry) (*Server, *gdReplica, *proxyRecorder) {
	t.Helper()
	fx := generationDataCase(t, "offsite-a1111-cached")
	s, _, up, _ := generationDataServer(t, reg, fx)
	s.Resolver, _ = gdKeyResolver(t)
	g := &gdReplica{}
	s.GenerationDataRoute.Replica = g.db()
	registerCallerLimitScripts()
	rd := testkit.NewRedis()
	s.CallerLimit = &CallerLimit{
		Limiter: &callerlimit.Limiter{Redis: rd, Now: func() time.Time { return clNow }},
		LogOnly: true,
		Count:   s.Metrics.CountTRPCCallerLimit,
	}
	t.Cleanup(s.CallerLimit.Wait)
	return s, g, up
}

// gdKeyRequest is an API client's call: the key in the Authorization header, from origin ("" none).
func gdKeyRequest(t *testing.T, key, origin string) *http.Request {
	t.Helper()
	fx := generationDataCase(t, "offsite-a1111-cached")
	return generationDataRequest(fx.Host, fx.Request.Input, nil, map[string]string{"Origin": origin, "Authorization": "Bearer " + key})
}

// FEED_GO_GENERATION_DATA_SERVE_API_KEY: image.getGenerationData decides every API key as createContext,
// enforceTokenScope and getImageGenerationData decide it (src/server/createContext.ts,
// src/server/services/oauth/enforce-token-scope.ts, src/server/auth/full-user-credential.ts):
//   - a full-scope personal key: its user with the session's views: the owner's statement, bound to the
//     user (and a moderator's full key is the moderator hand-back, as a moderator's session is);
//   - any other key holding MediaRead (MediaRead alone, the ReadOnly preset, a System key holding Full,
//     Full plus an opt-in bit, a moderator's MediaRead key, whose rights are withheld): the statement
//     with no viewer (ownerOrModeratorViewer undefined);
//   - any other key: enforceTokenScope's 403 FORBIDDEN, written here, nothing read (a moderator's too);
//   - a key that stands for no session (a banned or memorialized user's, a client-credentials token):
//     signed out, handed back (and, from no Origin, the app's origin refusal: handed back too);
//   - a key the principal cache does not hold, a revocation tombstone, a lastUsedAt write this service
//     does not make: the resolver's own hand-back.
//
// The caller limit counts what the app's callerRateLimit counts after enforceTokenScope: an admitted
// key once (the not-visible hand-back then takes it back), never a refused or signed-out one, nor a
// moderator on a full key. Each case runs from an allowed Origin and from none (an API client), which
// reads the key on the refused-Origin path (bearerOrigin). Off, every key is handed back as before:
// `generation-data-api-key` for the full key, `bearer-scoped-key` for any other, even one without
// MediaRead. Red before the change: every key was one of those two hand-backs.
func TestGenerationDataKeyViewer(t *testing.T) {
	notVisible := generationdata.ReasonImageNotVisible
	for _, c := range []struct {
		name, key  string
		on         bool
		reason     string // "" = the 403
		statements string // the visibility statements sent
		counted    bool   // the caller limit counted (and, handed back, refunded) the call
		noOrigin   string // the reason with no Origin, when it differs
	}{
		{"full-scope personal key", "k-full-user", true, notVisible, "owner:42", true, ""},
		{"MediaRead alone", "k-media-read", true, notVisible, "no-viewer", true, ""},
		{"ReadOnly preset", "k-read-only", true, notVisible, "no-viewer", true, ""},
		{"System key holding Full", "k-system-full", true, notVisible, "no-viewer", true, ""},
		{"Full plus AppBlocksSubmit", "k-full-plus", true, notVisible, "no-viewer", true, ""},
		{"moderator, MediaRead: rights withheld", "k-mod-media", true, notVisible, "no-viewer", true, ""},
		{"moderator, full key", "k-mod-full", true, ReasonGenerationDataModerator, "", false, ""},
		{"ModelsRead alone", "k-models-read", true, "", "", false, ""},
		{"AIServicesRead alone", "k-ai-services", true, "", "", false, ""},
		{"moderator, no MediaRead", "k-mod-models", true, "", "", false, ""},
		{"banned user's key", "k-banned-media", true, ReasonGenerationDataSignedOut, "", false, "origin"},
		{"memorialized user's full key", "k-memorial-full", true, ReasonGenerationDataSignedOut, "", false, "origin"},
		{"client-credentials token", "k-client-creds", true, ReasonGenerationDataSignedOut, "", false, "origin"},
		{"unknown key", "k-nobody", true, "bearer-key-cache-miss", "", false, ""},
		{"revoked key", "k-gone", true, "bearer-key-revoked", "", false, ""},
		{"lastUsedAt write due, no writer", "k-due", true, "bearer-last-used", "", false, ""},
		{"off: full key", "k-full-user", false, ReasonGenerationDataAPIKey, "", true, ""},
		{"off: MediaRead key", "k-media-read", false, "bearer-scoped-key", "", false, ""},
		{"off: ModelsRead key", "k-models-read", false, "bearer-scoped-key", "", false, ""},
	} {
		for _, origin := range []string{"https://site.example", ""} {
			t.Run(c.name+"/origin="+origin, func(t *testing.T) {
				reg := prometheus.NewRegistry()
				s, g, up := gdKeyServer(t, reg)
				s.GenerationDataServeAPIKey = c.on
				w := httptest.NewRecorder()
				PublicMux(s).ServeHTTP(w, gdKeyRequest(t, c.key, origin))
				s.CallerLimit.Wait()
				reason := c.reason
				if origin == "" && c.noOrigin != "" {
					reason = c.noOrigin
				}
				if reason == "" {
					if w.Code != http.StatusForbidden || w.Body.String() != generationDataForbiddenBody || up.calls != 0 {
						t.Fatalf("status %d body %s, proxied %d (reasons %v); want the 403 %s, not proxied",
							w.Code, w.Body.String(), up.calls, endpointFallbackReasons(t, reg, EndpointGenerationData), generationDataForbiddenBody)
					}
				} else {
					l := map[string]string{"feed_endpoint": EndpointGenerationData, "mode": "serve", "reason": reason}
					if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 || up.calls != 1 {
						t.Fatalf("fallback%v = %v, proxied %d (reasons %v); want 1 and 1", l, v, up.calls, endpointFallbackReasons(t, reg, EndpointGenerationData))
					}
				}
				if got := g.statements(); got != c.statements {
					t.Errorf("visibility statements %q, want %q", got, c.statements)
				}
				counted, refunded := clMetric(t, reg, EndpointGenerationData, callerlimit.ModeLog, CallerLimitCounted),
					clMetric(t, reg, EndpointGenerationData, callerlimit.ModeLog, CallerLimitRefunded)
				if want := map[bool]float64{true: 1, false: 0}[c.counted]; counted != want || refunded != want {
					t.Errorf("caller limit counted %v, refunded %v; want %v and %v", counted, refunded, want, want)
				}
			})
		}
	}
}

// A lastUsedAt write due on an admitted key is made here, as getSessionFromBearerToken makes it, when the
// writer is wired (FEED_GO_BEARER_LAST_USED_WRITE): exactly one row update, for the key's id, and the
// key decided as any other (here the statement with no viewer). Without the writer it is the
// `bearer-last-used` hand-back (TestGenerationDataKeyViewer).
func TestGenerationDataKeyLastUsedWrite(t *testing.T) {
	reg := prometheus.NewRegistry()
	s, g, _ := gdKeyServer(t, reg)
	s.GenerationDataServeAPIKey = true
	lw := &lastUsedRecorder{}
	s.Resolver.APIKeys.LastUsed = lw
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, gdKeyRequest(t, "k-due", "https://site.example"))
	s.Resolver.APIKeys.WaitLastUsed()
	if got := g.statements(); got != "no-viewer" {
		t.Fatalf("statements %q, want the one with no viewer (the key admitted)", got)
	}
	if ids := lw.ids(); len(ids) != 1 || ids[0] != 16 {
		t.Fatalf("lastUsedAt writes for %v, want one for key 16", ids)
	}
}

// FEED_GO_GENERATION_DATA_SERVE_OAUTH_KEY (with the API-key switch and the miss fill): a key the app never
// caches, read from its primary row:
//   - an OAuth client's token holding MediaRead, with the audit pool: admitted (the statement with no
//     viewer; the not-visible hand-back here, so no row: the app writes its own);
//   - the same without the audit pool: `generation-data-oauth-audit`, nothing read past the key;
//   - an OAuth client's token without MediaRead: the 403, no row;
//   - an `Access` token with no client holding MediaRead: subject `apiKey`, no audit row needed:
//     admitted with or without the pool;
//   - the OAuth switch off, or the API-key switch off under it: `bearer-key-uncacheable`.
func TestGenerationDataOAuthKey(t *testing.T) {
	fresh := time.Now().Add(-10 * time.Minute)
	mediaRead := []any{91, 42, auth.ScopeMediaRead, nil, fresh, nil, "client-1", "Access", nil}
	modelsRead := []any{94, 42, int64(4), nil, fresh, nil, "client-1", "Access", nil}
	noClient := []any{96, 42, auth.ScopeMediaRead, nil, fresh, nil, nil, "Access", nil}
	for _, c := range []struct {
		name          string
		row           []any
		apiKey, oauth bool
		audit         bool
		reason        string // "" = the 403
		statements    string
	}{
		{"admitted, audit pool", mediaRead, true, true, true, generationdata.ReasonImageNotVisible, "no-viewer"},
		{"admitted, no audit pool", mediaRead, true, true, false, ReasonGenerationDataOAuthAudit, ""},
		{"no MediaRead", modelsRead, true, true, true, "", ""},
		{"Access token with no client, no audit pool", noClient, true, true, false, generationdata.ReasonImageNotVisible, "no-viewer"},
		{"OAuth switch off", mediaRead, true, false, true, "bearer-key-uncacheable", ""},
		{"API-key switch off", mediaRead, false, true, true, "bearer-key-uncacheable", ""},
	} {
		for _, origin := range []string{"https://site.example", ""} {
			t.Run(c.name+"/origin="+origin, func(t *testing.T) {
				reg := prometheus.NewRegistry()
				s, g, up := gdKeyServer(t, reg)
				s.GenerationDataServeAPIKey, s.GenerationDataServeOAuthKey = c.apiKey, c.oauth
				s.Resolver.APIKeys.Primary = oauthRowDB(c.row)
				aw := &auditWriter{}
				if c.audit {
					s.OAuthAudit = aw
				}
				w := httptest.NewRecorder()
				PublicMux(s).ServeHTTP(w, gdKeyRequest(t, "k-cold-oauth", origin))
				s.WaitOAuthAudit()
				if c.reason == "" {
					if w.Code != http.StatusForbidden || w.Body.String() != generationDataForbiddenBody {
						t.Fatalf("status %d body %s (reasons %v); want the 403", w.Code, w.Body.String(), endpointFallbackReasons(t, reg, EndpointGenerationData))
					}
				} else {
					l := map[string]string{"feed_endpoint": EndpointGenerationData, "mode": "serve", "reason": c.reason}
					if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 || up.calls != 1 {
						t.Fatalf("fallback%v = %v, proxied %d (reasons %v); want 1 and 1", l, v, up.calls, endpointFallbackReasons(t, reg, EndpointGenerationData))
					}
				}
				if got := g.statements(); got != c.statements {
					t.Errorf("statements %q, want %q", got, c.statements)
				}
				if rows := aw.rows(); len(rows) != 0 {
					t.Errorf("audit rows %v, want none (nothing answered here)", rows)
				}
			})
		}
	}
}

// A key's call answered here is counted against the caller limit exactly once and never taken back (the
// app never sees it, so nothing counts it again), under the key's own bucket (`key:<id>`, the app's
// callerLimitSubject for an API key): the full-scope key at the resolve, the scoped key once admitted
// past enforceTokenScope. The FORBIDDEN is never counted. Over the golden fixtures, from an allowed
// Origin and from none.
func TestGenerationDataKeyCallerLimitServed(t *testing.T) {
	registerCallerLimitScripts()
	for _, c := range []struct {
		fixture string
		counted bool
	}{
		{"key-full-stranger", true},
		{"key-scoped-stranger", true},
		{"key-scoped-no-media-read", false},
	} {
		for _, origin := range []string{"https://site.example", ""} {
			t.Run(c.fixture+"/origin="+origin, func(t *testing.T) {
				fx := generationDataCase(t, c.fixture)
				reg := prometheus.NewRegistry()
				s, rdb, _, _ := generationDataServer(t, reg, fx)
				generationDataKeyServer(t, s, rdb, fx)
				rd := testkit.NewRedis()
				s.CallerLimit = &CallerLimit{
					Limiter: &callerlimit.Limiter{Redis: rd, Now: func() time.Time { return clNow }},
					LogOnly: true,
					Count:   s.Metrics.CountTRPCCallerLimit,
				}
				w := httptest.NewRecorder()
				PublicMux(s).ServeHTTP(w, generationDataRequest(fx.Host, fx.Request.Input, nil,
					map[string]string{"Origin": origin, "Authorization": "Bearer " + generationDataKeyBearer}))
				s.CallerLimit.Wait()
				if want := map[bool]int{true: 200, false: 403}[c.counted]; w.Code != want {
					t.Fatalf("status %d, want %d", w.Code, want)
				}
				counted := clMetric(t, reg, EndpointGenerationData, callerlimit.ModeLog, CallerLimitCounted)
				refunded := clMetric(t, reg, EndpointGenerationData, callerlimit.ModeLog, CallerLimitRefunded)
				minute := "trpc:caller-limit:{u:7101}:key:8801:general:60:30000000"
				if !c.counted {
					if counted != 0 || len(rd.AllKeys()) != 0 {
						t.Fatalf("counted %v, keys %v; want none", counted, rd.AllKeys())
					}
					return
				}
				if counted != 1 || refunded != 0 || clCount(rd, minute) != 1 {
					t.Fatalf("counted %v, refunded %v, %s = %d (keys %v); want 1, 0, 1", counted, refunded, minute, clCount(rd, minute), rd.AllKeys())
				}
			})
		}
	}
}

// feed_go_oauth_audit_writes_total is seeded at 0 on generation-data for every result, and an admitted
// OAuth token's row answered here counts `written` under generation-data, not image.getInfinite's label.
func TestGenerationDataOAuthAuditMetric(t *testing.T) {
	reg := prometheus.NewRegistry()
	NewMetrics(reg)
	for _, res := range OAuthAuditResults {
		l := map[string]string{EndpointLabel: EndpointGenerationData, "result": res}
		if v, found := metricValue(t, reg, "feed_go_oauth_audit_writes_total", l); !found || v != 0 {
			t.Fatalf("%v: found %v, value %v; want seeded at 0", l, found, v)
		}
	}
	fx := generationDataCase(t, "oauth-media-read")
	reg = prometheus.NewRegistry()
	s, rdb, _, _ := generationDataServer(t, reg, fx)
	generationDataKeyServer(t, s, rdb, fx)
	w := httptest.NewRecorder()
	PublicMux(s).ServeHTTP(w, generationDataRequest(fx.Host, fx.Request.Input, nil,
		map[string]string{"Authorization": "Bearer " + generationDataKeyBearer}))
	s.WaitOAuthAudit()
	if w.Code != http.StatusOK {
		t.Fatalf("status %d, want 200", w.Code)
	}
	for ep, want := range map[string]float64{EndpointGenerationData: 1, EndpointInfinite: 0} {
		l := map[string]string{EndpointLabel: ep, "result": OAuthAuditWritten}
		if v, _ := metricValue(t, reg, "feed_go_oauth_audit_writes_total", l); v != want {
			t.Errorf("%v = %v, want %v", l, v, want)
		}
	}
}

// gdOwnRowReplica answers the visibility statement with one row, the image of user 42 rated R (8), and
// every other statement with no row; it records which visibility statement was sent (gdReplica's labels).
func gdOwnRowReplica(g *gdReplica) *testkit.DB {
	inner := g.db()
	return &testkit.DB{Routes: []testkit.Route{{SQLRows: func(sql string, args []any) (*testkit.Rows, error) {
		rows, err := inner.Routes[0].SQLRows(sql, args)
		if err == nil && strings.Contains(sql, `NULL::boolean AS "visibleSignedOut"`) {
			rows.Data = append(rows.Data, []any{int32(5310001), int32(42), int32(8), int32(5319000), "Scanned", nil, nil})
		}
		return rows, err
	}}}}
}

// A key without the owner's view gets no owner exemption from the media rule or the block check, at the
// route: on the green host (the SFW cap), a scoped key's and an OAuth token's OWN image rated R is
// handed back `generation-data-media-capped` (Node withholds its media references; answering it would
// give the key media Node withholds), with the blocked-by list never read (no entry for user 42: a read
// would be `generation-data-prefs-miss`). The control: the user's full-scope personal key, which reads as
// the owner's session, passes the media rule and the block check (the fields statement then finds no
// row: `generation-data-image-gone`). This holds FEED_GO_GENERATION_DATA_SERVE_MEDIA_CAPPED off (the
// default; generationDataServer, which gdKeyServer builds on, turns it on for the goldens); on, the key's
// own capped image is answered without its media references (the `key-scoped-own-capped-comfy` golden).
func TestGenerationDataKeyOwnImageAboveCap(t *testing.T) {
	fresh := time.Now().Add(-10 * time.Minute)
	for _, c := range []struct {
		name, key string
		oauthRow  []any
		reason    string
		statement string
	}{
		{"scoped key", "k-media-read", nil, generationdata.ReasonMediaCapped, "no-viewer"},
		{"OAuth token", "k-cold-oauth", []any{91, 42, auth.ScopeMediaRead, nil, fresh, nil, "client-1", "Access", nil}, generationdata.ReasonMediaCapped, "no-viewer"},
		{"full-scope key (control)", "k-full-user", nil, generationdata.ReasonImageGone, "owner:42"},
	} {
		t.Run(c.name, func(t *testing.T) {
			reg := prometheus.NewRegistry()
			s, g, up := gdKeyServer(t, reg)
			s.GenerationDataServeAPIKey = true
			s.GenerationDataRoute.Replica = gdOwnRowReplica(g)
			s.GenerationDataRoute.MediaCapped = false
			if c.oauthRow != nil {
				s.GenerationDataServeOAuthKey = true
				s.Resolver.APIKeys.Primary = oauthRowDB(c.oauthRow)
				s.OAuthAudit = &auditWriter{}
			}
			r := generationDataRequest("green.example", `{"json":{"id":5310001}}`, nil,
				map[string]string{"Authorization": "Bearer " + c.key})
			w := httptest.NewRecorder()
			PublicMux(s).ServeHTTP(w, r)
			s.WaitOAuthAudit()
			l := map[string]string{"feed_endpoint": EndpointGenerationData, "mode": "serve", "reason": c.reason}
			if v, _ := metricValue(t, reg, "feed_go_fallback_total", l); v != 1 || up.calls != 1 {
				t.Fatalf("fallback%v = %v, proxied %d (reasons %v); want 1 and 1", l, v, up.calls, endpointFallbackReasons(t, reg, EndpointGenerationData))
			}
			if got := g.statements(); !strings.HasPrefix(got, c.statement) {
				t.Errorf("statements %q, want the %s statement first", got, c.statement)
			}
		})
	}
}

// lastUsedRecorder records each lastUsedAt row update's key id.
type lastUsedRecorder struct {
	mu   sync.Mutex
	seen []int
}

func (l *lastUsedRecorder) Exec(_ context.Context, _ string, args ...any) (pgconn.CommandTag, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if id, ok := args[1].(int); ok {
		l.seen = append(l.seen, id)
	}
	return pgconn.NewCommandTag("UPDATE 1"), nil
}

func (l *lastUsedRecorder) ids() []int {
	l.mu.Lock()
	defer l.mu.Unlock()
	return append([]int(nil), l.seen...)
}

// The `generation-data-oauth-audit` hand-back is Node-owned: with the route's hand-back off it is still
// proxied, as the app answers that call and writes its row.
func TestGenerationDataOAuthAuditHandBackIsNodeOwned(t *testing.T) {
	r := gdKeyRequest(t, "k-cold-oauth", "https://site.example")
	if !nodeOwnedReason(r, EndpointGenerationData, ReasonGenerationDataOAuthAudit) {
		t.Fatalf("%s is not node-owned on %s", ReasonGenerationDataOAuthAudit, EndpointGenerationData)
	}
	if nodeOwnedReason(r, EndpointGenerationData, ReasonGenerationDataAPIKey) {
		t.Fatalf("%s is node-owned; only the audit hand-back is", ReasonGenerationDataAPIKey)
	}
}
