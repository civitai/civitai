package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/fallback"
	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// Fixture limits no default equals (the app's are 30, 100, 600 s, 1800 s), so a hardcoded constant
// cannot pass.
const (
	testIPThreshold  = 3
	testNetThreshold = 7
	testWindow       = 300 * time.Second
	testCooldown     = 900 * time.Second
)

// testNowMs is the throttle's clock in these tests: 2026-12-10T15:30:59.999Z, in the 300 s window
// 5989722 (floor(1796916659999 / 300000)).
const testNowMs = 1796916659999

type throttleCounts struct {
	mu        sync.Mutex
	failures  map[string]int
	throttled map[string]int
	errors    map[string]int
}

func (c *throttleCounts) inc(m *map[string]int, k string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if *m == nil {
		*m = map[string]int{}
	}
	(*m)[k]++
}

func (c *throttleCounts) get(m map[string]int, k string) int {
	c.mu.Lock()
	defer c.mu.Unlock()
	return m[k]
}

// newTestThrottle is a throttle over rd under the `ns:` prefix, in mode (the variant read on every
// request), at the fixture limits and a fixed clock, counted and logged.
func newTestThrottle(rd *testkit.Redis, mode *string, now *time.Time) (*KeyThrottle, *throttleCounts, *bytes.Buffer) {
	c := &throttleCounts{}
	var buf bytes.Buffer
	var mu sync.Mutex
	kt := &KeyThrottle{
		Redis: rd, Prefix: "ns:", Mode: func() string { return *mode },
		IPThreshold: testIPThreshold, NetThreshold: testNetThreshold, Window: testWindow, Cooldown: testCooldown,
		Now:       func() time.Time { return *now },
		Failure:   func(b string) { c.inc(&c.failures, b) },
		Throttled: func(m, b string) { c.inc(&c.throttled, m+"/"+b) },
		Error:     func(k string) { c.inc(&c.errors, k) },
		Log:       slog.New(slog.NewTextHandler(&lockedWriter{w: &buf, mu: &mu}, nil)),
	}
	return kt, c, &buf
}

type lockedWriter struct {
	w  *bytes.Buffer
	mu *sync.Mutex
}

func (l *lockedWriter) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.w.Write(p)
}

// keyReq is a request from ip as the edge attests it ("" = no address), with authz as its
// Authorization header ("" = none).
func keyReq(ip, authz string) *http.Request {
	r := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/api/v1/models", nil)
	if ip != "" {
		r.Header.Set("Cf-Ray", "8f1e2d3c4b5a6978-LAX")
		r.Header.Set("Cf-Connecting-Ip", ip)
	}
	if authz != "" {
		r.Header.Set("Authorization", authz)
	}
	return r
}

const liveKeyHeader = "Bearer 0123456789abcdef0123456789abcdef"

// fail runs one request from ip whose key the lookup found no row for, to its end.
func fail(t *testing.T, kt *KeyThrottle, ip string) {
	t.Helper()
	req := keyReq(ip, liveKeyHeader)
	ctx, tr := kt.Begin(req.Context(), req)
	if tr == nil {
		t.Fatalf("no throttle state for %s", ip)
	}
	noteKeyMiss(ctx)
	tr.Finish(ctx)
	kt.Wait()
}

// The app and this service derive the same sources and build the same keys from the same requests:
// the shared, hand-written fixture (testdata/api-key-auth-throttle/cases.json) pins each request's
// sources (or none), its window and both keys per source, plus the credential test, flag and message.
func TestKeyThrottleMatchesTheSharedFixture(t *testing.T) {
	b, err := os.ReadFile("../../testdata/api-key-auth-throttle/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		Prefixes    map[string]string `json:"prefixes"`
		Flag        string            `json:"flag"`
		Message     string            `json:"message"`
		Credentials []struct {
			Token  string `json:"token"`
			APIKey bool   `json:"apiKey"`
		} `json:"credentials"`
		Cases []struct {
			Name          string            `json:"name"`
			Headers       map[string]string `json:"headers"`
			NowMs         int64             `json:"nowMs"`
			WindowSeconds int64             `json:"windowSeconds"`
			Window        int64             `json:"window"`
			Sources       []struct {
				Bucket      string `json:"bucket"`
				ID          string `json:"id"`
				FailureKey  string `json:"failureKey"`
				CooldownKey string `json:"cooldownKey"`
			} `json:"sources"`
		} `json:"cases"`
	}
	if err := json.Unmarshal(b, &fx); err != nil {
		t.Fatal(err)
	}
	if fx.Prefixes["API_KEY_AUTH_FAILURES"] != APIKeyAuthFailuresKey || fx.Prefixes["API_KEY_AUTH_COOLDOWN"] != APIKeyAuthCooldownKey ||
		fx.Flag != APIKeyAuthThrottleFlag || fx.Message != APIKeyAuthThrottledMessage {
		t.Fatalf("fixture prefixes %v / flag %q / message %q differ from this service's", fx.Prefixes, fx.Flag, fx.Message)
	}
	for _, c := range fx.Credentials {
		if got := IsAPIKeyCredential(c.Token); got != c.APIKey {
			t.Errorf("IsAPIKeyCredential(%q) = %v, want %v", c.Token, got, c.APIKey)
		}
	}
	var keyed, none int
	for _, c := range fx.Cases {
		t.Run(c.Name, func(t *testing.T) {
			h := http.Header{}
			for k, v := range c.Headers {
				h.Set(k, v)
			}
			sources := ThrottleSources(EdgeClientIP(h))
			if len(sources) != len(c.Sources) {
				t.Fatalf("sources %v, want %d", sources, len(c.Sources))
			}
			if len(sources) == 0 {
				none++
				return
			}
			keyed++
			window := ClientWindowFor(time.UnixMilli(c.NowMs), time.Duration(c.WindowSeconds)*time.Second)
			if window != c.Window {
				t.Fatalf("window %d, want %d", window, c.Window)
			}
			for i, s := range sources {
				want := c.Sources[i]
				if s.Bucket != want.Bucket || s.ID != want.ID {
					t.Errorf("source %d = %+v, want %s %s", i, s, want.Bucket, want.ID)
				}
				if got := ThrottleFailureKey(s, window); got != want.FailureKey {
					t.Errorf("failure key %q, want %q", got, want.FailureKey)
				}
				if got := ThrottleCooldownKey(s); got != want.CooldownKey {
					t.Errorf("cooldown key %q, want %q", got, want.CooldownKey)
				}
			}
		})
	}
	// A filter that matched nothing would pass every loop above.
	if keyed != 11 || none != 4 || len(fx.Credentials) != 5 {
		t.Fatalf("checked %d keyed, %d unkeyed cases, %d credentials; want 11, 4, 5", keyed, none, len(fx.Credentials))
	}
}

// Off (no variant, an unknown one, a variant in another case) is no Redis call at all, whatever the
// request carries.
func TestKeyThrottleOffMakesNoRedisCall(t *testing.T) {
	for _, variant := range []string{"", "off", "SHADOW", "enforced", "on"} {
		rd := testkit.NewRedis()
		now := time.UnixMilli(testNowMs)
		kt, _, _ := newTestThrottle(rd, &variant, &now)
		req := keyReq("203.0.113.9", liveKeyHeader)
		ctx, tr := kt.Begin(req.Context(), req)
		noteKeyMiss(ctx)
		tr.Finish(ctx)
		kt.Wait()
		if tr != nil || rd.Calls != 0 || lookupGate(ctx) != nil {
			t.Errorf("variant %q: state %v, %d Redis calls; want none", variant, tr, rd.Calls)
		}
	}
}

// The address's failures are counted in its window (SET NX EX then INCR: the key carries the window's
// TTL); the threshold-th starts the cooldown (its end in epoch ms, the cooldown's TTL) and logs once; a
// later failure while it runs keeps the end (SET NX) and logs nothing.
func TestKeyThrottleCrossingStartsTheCooldownOnce(t *testing.T) {
	rd := testkit.NewRedis()
	mode := ThrottleShadow
	now := time.UnixMilli(testNowMs)
	kt, counts, logs := newTestThrottle(rd, &mode, &now)
	const ip = "203.0.113.9"
	failKey := "ns:caches:api-key-auth-failures:ip:5989722:203.0.113.9"
	coolKey := "ns:caches:api-key-auth-cooldown:ip:203.0.113.9"
	for i := 1; i < testIPThreshold; i++ {
		fail(t, kt, ip)
	}
	if v, _ := rd.String(failKey); string(v) != "2" || rd.Expiry(failKey) != testWindow {
		t.Fatalf("failures %q ttl %v, want 2 and %v", v, rd.Expiry(failKey), testWindow)
	}
	if rd.Has(coolKey) {
		t.Fatal("cooldown started below the threshold")
	}
	fail(t, kt, ip)
	if v, _ := rd.String(coolKey); string(v) != "1796917559999" || rd.Expiry(coolKey) != testCooldown {
		t.Fatalf("cooldown %q ttl %v, want 1796917559999 (now + 900 s) and %v", v, rd.Expiry(coolKey), testCooldown)
	}
	now = now.Add(10 * time.Second)
	fail(t, kt, ip)
	if v, _ := rd.String(coolKey); string(v) != "1796917559999" {
		t.Fatalf("cooldown end moved to %q", v)
	}
	if n := strings.Count(logs.String(), "msg=api-key-auth-throttle"); n != 1 {
		t.Fatalf("%d crossing lines, want 1:\n%s", n, logs.String())
	}
	for _, want := range []string{"bucket=ip", "source=203.0.113.9", "failures=3", "threshold=3", "windowSeconds=300", "cooldownSeconds=900", "mode=shadow"} {
		if !strings.Contains(logs.String(), want) {
			t.Errorf("log line lacks %s:\n%s", want, logs.String())
		}
	}
	if strings.Contains(logs.String(), "0123456789abcdef") {
		t.Fatal("the log line carries key material")
	}
	if got := counts.get(counts.failures, ThrottleBucketIP); got != 4 {
		t.Fatalf("ip failures counted %d, want 4", got)
	}
}

// presetCooldown starts 203.0.113.9's cooldown ending endsMs, as either service would have.
func presetCooldown(rd *testkit.Redis, endsMs string) {
	rd.SetStringTTL("ns:caches:api-key-auth-cooldown:ip:203.0.113.9", []byte(endsMs), testCooldown)
}

// Enforce: a VALID key from a throttled source gets no session, and its key is not read (no call on
// the principal cache); Retry-After is the whole seconds left, rounded up. Without the request's
// throttle state the same key resolves (the control).
func TestKeyThrottleEnforceRefusesAValidKeyWithoutLookingItUp(t *testing.T) {
	f := newBearerFixture(t)
	f.session(t, 45, map[string]any{"id": 45, "username": "viewer-c"})
	f.principal(t, "k-live", f.apiKeyRow(45, nil))
	mode := ThrottleEnforce
	now := time.UnixMilli(testNowMs)
	kt, counts, _ := newTestThrottle(f.cache, &mode, &now)
	presetCooldown(f.cache, "1796916780499") // 120.5 s from now

	req := keyReq("203.0.113.9", "Bearer k-live")
	checkResolve(t, f.r, req, bearerWant{id: 45, key: true}) // control: the key is live
	ctx, tr := kt.Begin(req.Context(), req)
	ref := tr.Refusal()
	if ref == nil || ref.Bucket != ThrottleBucketIP || ref.RetryAfterSeconds != 121 {
		t.Fatalf("refusal %+v, want ip, 121 s", ref)
	}
	calls := f.cache.Calls
	checkResolve(t, f.r, req.WithContext(ctx), bearerWant{reason: ThrottleFallbackReason})
	if f.cache.Calls != calls {
		t.Fatalf("the throttled lookup made %d cache calls, want none", f.cache.Calls-calls)
	}
	if got := counts.get(counts.throttled, "enforce/ip"); got != 1 {
		t.Fatalf("throttled{enforce,ip} = %d, want 1", got)
	}
	// An end at or before now is no cooldown.
	presetCooldown(f.cache, "1796916659999")
	if _, tr := kt.Begin(req.Context(), req); tr.Refusal() != nil {
		t.Fatal("a cooldown ending now still refuses")
	}
}

// Shadow never refuses: the request from a throttled source resolves, and is counted as one it would
// have refused.
func TestKeyThrottleShadowNeverRefuses(t *testing.T) {
	f := newBearerFixture(t)
	f.session(t, 45, map[string]any{"id": 45, "username": "viewer-c"})
	f.principal(t, "k-live", f.apiKeyRow(45, nil))
	mode := ThrottleShadow
	now := time.UnixMilli(testNowMs)
	kt, counts, _ := newTestThrottle(f.cache, &mode, &now)
	presetCooldown(f.cache, "1796917559999")
	req := keyReq("203.0.113.9", "Bearer k-live")
	ctx, tr := kt.Begin(req.Context(), req)
	if tr == nil || tr.Refusal() != nil {
		t.Fatalf("state %v refusal %+v, want a state and no refusal", tr, tr.Refusal())
	}
	checkResolve(t, f.r, req.WithContext(ctx), bearerWant{id: 45, key: true})
	if got := counts.get(counts.throttled, "shadow/ip"); got != 1 {
		t.Fatalf("throttled{shadow,ip} = %d, want 1", got)
	}
}

// Failures from different addresses of one network add up on the network: /24 for IPv4 (an
// IPv4-mapped IPv6 address counts as its IPv4 address), /48 for IPv6. Reaching the network's
// threshold throttles every address in it, one that never failed included, and no other network.
func TestKeyThrottleNetworkAggregation(t *testing.T) {
	for _, tc := range []struct {
		name      string
		addresses []string
		netKey    string
		inside    string
		outside   string
	}{
		{"ipv4 /24", []string{"203.0.113.1", "203.0.113.2", "203.0.113.3", "::ffff:203.0.113.4", "203.0.113.5", "203.0.113.6", "::ffff:cb00:7107"},
			"ns:caches:api-key-auth-cooldown:net:203.0.113.0/24", "203.0.113.250", "198.51.100.1"},
		{"ipv6 /48", []string{"2001:db8:1::1", "2001:db8:1:1::1", "2001:db8:1:2::1", "2001:db8:1:3::1", "2001:db8:1:4::1", "2001:db8:1:ffff::1", "2001:0db8:0001:9::1"},
			"ns:caches:api-key-auth-cooldown:net:2001:db8:1::/48", "2001:db8:1:abcd::99", "2001:db8:2::1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rd := testkit.NewRedis()
			mode := ThrottleEnforce
			now := time.UnixMilli(testNowMs)
			kt, _, _ := newTestThrottle(rd, &mode, &now)
			for i, a := range tc.addresses {
				if rd.Has(tc.netKey) {
					t.Fatalf("network throttled after %d failures, want %d", i, testNetThreshold)
				}
				fail(t, kt, a)
			}
			if !rd.Has(tc.netKey) {
				t.Fatalf("no network cooldown after %d failures; keys %v", len(tc.addresses), rd.AllKeys())
			}
			for _, k := range rd.AllKeys() {
				if strings.HasPrefix(k, "ns:caches:api-key-auth-cooldown:ip:") {
					t.Fatalf("an address cooldown %s (no address reached %d)", k, testIPThreshold)
				}
			}
			req := keyReq(tc.inside, liveKeyHeader)
			if _, tr := kt.Begin(req.Context(), req); tr.Refusal() == nil || tr.Refusal().Bucket != ThrottleBucketNet {
				t.Fatalf("%s in the network: refusal %+v, want net", tc.inside, tr.Refusal())
			}
			req = keyReq(tc.outside, liveKeyHeader)
			if _, tr := kt.Begin(req.Context(), req); tr.Refusal() != nil {
				t.Fatalf("%s outside the network refused", tc.outside)
			}
		})
	}
}

// What is never counted nor throttled, so never costs a Redis call: no edge-attested address, a token
// that is no API key (a JWT, a provider token), no credential, a cookie session only.
func TestKeyThrottleIgnoresRequestsItDoesNotCount(t *testing.T) {
	for _, tc := range []struct {
		name string
		req  *http.Request
	}{
		{"no address", keyReq("", liveKeyHeader)},
		{"no cf-ray", func() *http.Request {
			r := keyReq("", liveKeyHeader)
			r.Header.Set("Cf-Connecting-Ip", "203.0.113.9")
			return r
		}()},
		{"a JWT", keyReq("203.0.113.9", "Bearer aaa.bbb.ccc")},
		{"a provider token", keyReq("203.0.113.9", "Bearer provider:secret")},
		{"no credential", keyReq("203.0.113.9", "")},
		{"a cookie only", func() *http.Request {
			r := keyReq("203.0.113.9", "")
			r.Header.Set("Cookie", "__Secure-civitai-token=abc")
			return r
		}()},
	} {
		t.Run(tc.name, func(t *testing.T) {
			rd := testkit.NewRedis()
			mode := ThrottleEnforce
			now := time.UnixMilli(testNowMs)
			kt, _, _ := newTestThrottle(rd, &mode, &now)
			_, tr := kt.Begin(tc.req.Context(), tc.req)
			if tr != nil || rd.Calls != 0 {
				t.Fatalf("state %v, %d Redis calls; want none", tr, rd.Calls)
			}
		})
	}
	// The `?token=` credential is read as the app reads it: an API key there is counted.
	rd := testkit.NewRedis()
	mode := ThrottleEnforce
	now := time.UnixMilli(testNowMs)
	kt, _, _ := newTestThrottle(rd, &mode, &now)
	r := keyReq("203.0.113.9", "")
	r.URL.RawQuery = "token=0123456789abcdef0123456789abcdef"
	if _, tr := kt.Begin(r.Context(), r); tr == nil || tr.Transport() != TransportQuery {
		t.Fatalf("a ?token= key: state %v, want one read from the query", tr)
	}
}

// Through the real lookup: a key the primary has no row for is a failure; a key that matched and was
// refused for its scope or its user, a revocation tombstone handed back, and an unknown key whose
// request was handed back to the app (which counts it) are not.
func TestKeyThrottleCountsOnlyUnknownKeysThisServiceAnswered(t *testing.T) {
	for _, tc := range []struct {
		name       string
		key        string
		handedBack bool
		failed     bool
	}{
		{"an unknown key", "k-unknown", false, true},
		{"an unknown key handed back", "k-unknown", true, false},
		{"a scoped key", "k-scoped", false, false},
		{"a banned user's key", "k-banned", false, false},
		{"a revocation tombstone", "k-revoked", false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, _, _ := newFillFixture(t, keyRows())
			f.session(t, 46, map[string]any{"id": 46, "username": "banned", "bannedAt": time.Date(2024, 1, 2, 0, 0, 0, 0, time.UTC)})
			f.principal(t, "k-scoped", f.apiKeyRow(45, func(r map[string]any) { r["tokenScope"], r["tokenScopeWide"] = 1, 1 }))
			f.principal(t, "k-banned", f.apiKeyRow(46, nil))
			f.principal(t, "k-revoked", map[string]any{"revoked": true})
			mode := ThrottleShadow
			now := time.UnixMilli(testNowMs)
			kt, counts, _ := newTestThrottle(f.cache, &mode, &now)
			req := keyReq("203.0.113.9", "Bearer "+tc.key)
			ctx, tr := kt.Begin(req.Context(), req)
			_, _ = f.r.Resolve(ctx, req.WithContext(ctx))
			if tc.handedBack {
				MarkHandedBack(ctx)
			}
			tr.Finish(ctx)
			kt.Wait()
			got := counts.get(counts.failures, ThrottleBucketIP) == 1 && f.cache.Has("ns:caches:api-key-auth-failures:ip:5989722:203.0.113.9")
			if got != tc.failed {
				t.Fatalf("failure recorded %v, want %v; keys %v", got, tc.failed, f.cache.AllKeys())
			}
		})
	}
}

// Fail open: a cache that refuses every call throttles nothing and counts each failed call; the
// request goes on.
func TestKeyThrottleFailsOpen(t *testing.T) {
	rd := testkit.NewRedis()
	presetCooldown(rd, "1796917559999")
	rd.Err = errors.New("cache down")
	mode := ThrottleEnforce
	now := time.UnixMilli(testNowMs)
	kt, counts, _ := newTestThrottle(rd, &mode, &now)
	req := keyReq("203.0.113.9", liveKeyHeader)
	ctx, tr := kt.Begin(req.Context(), req)
	if tr == nil || tr.Refusal() != nil || lookupGate(ctx) != nil {
		t.Fatalf("state %v refusal %+v: want a state that refuses nothing", tr, tr.Refusal())
	}
	noteKeyMiss(ctx)
	tr.Finish(ctx)
	kt.Wait()
	// One for the cooldown read, one for each source's count.
	if got := counts.get(counts.errors, KeyThrottleErrorRedis); got != 3 {
		t.Fatalf("redis errors %d, want 3", got)
	}
}

// Every API-key lookup passes the throttle: readPrincipalUnmarked is the one function that reads the
// principal cache, it starts with lookupGate, it notes a miss with no row, and it is reached only
// through readPrincipalWith, whose callers are exactly these (the ledger: a new caller, or one gone,
// fails here, so it is checked to reach the gate the same way).
func TestEveryKeyLookupPassesTheThrottle(t *testing.T) {
	fset := token.NewFileSet()
	names, err := filepath.Glob("*.go")
	if err != nil {
		t.Fatal(err)
	}
	var files []*ast.File
	for _, name := range names {
		if strings.HasSuffix(name, "_test.go") {
			continue
		}
		f, err := parser.ParseFile(fset, name, nil, 0)
		if err != nil {
			t.Fatal(err)
		}
		files = append(files, f)
	}
	if len(files) < 10 {
		t.Fatalf("parsed %d files: the glob matched too little", len(files))
	}
	callers := map[string][]string{} // callee -> enclosing functions
	var unmarked *ast.FuncDecl
	{
		for _, file := range files {
			for _, d := range file.Decls {
				fn, ok := d.(*ast.FuncDecl)
				if !ok || fn.Body == nil {
					continue
				}
				if fn.Name.Name == "readPrincipalUnmarked" {
					unmarked = fn
				}
				ast.Inspect(fn.Body, func(n ast.Node) bool {
					call, ok := n.(*ast.CallExpr)
					if !ok {
						return true
					}
					var name string
					switch f := call.Fun.(type) {
					case *ast.SelectorExpr:
						name = f.Sel.Name
					case *ast.Ident:
						name = f.Name
					}
					switch name {
					case "readPrincipalUnmarked", "readPrincipalWith", "readPrincipal", "principalKey", "lookupGate", "noteKeyMiss":
						callers[name] = append(callers[name], fn.Name.Name)
					}
					return true
				})
			}
		}
	}
	for callee, want := range map[string][]string{
		"readPrincipalUnmarked": {"readPrincipalWith"},
		"readPrincipalWith":     {"DetailCredentialWith", "imagesKey", "listPrincipal", "readPrincipal", "resolveBearer"},
		"readPrincipal":         {"DetailCredentialWith"},
		// The principal cache's key: read in the lookup, written by its fill.
		"principalKey": {"readPrincipalUnmarked", "writePrincipal"},
		"lookupGate":   {"readPrincipalUnmarked"},
		"noteKeyMiss":  {"readPrincipalUnmarked"},
	} {
		got := callers[callee]
		sort.Strings(got)
		if !slices.Equal(got, want) {
			t.Errorf("callers of %s = %v, want %v", callee, got, want)
		}
	}
	if unmarked == nil || len(unmarked.Body.List) == 0 {
		t.Fatal("readPrincipalUnmarked not found")
	}
	first, ok := unmarked.Body.List[0].(*ast.IfStmt)
	if !ok || !strings.Contains(exprText(first.Init), "lookupGate") {
		t.Fatal("readPrincipalUnmarked does not start with lookupGate")
	}
}

func exprText(s ast.Stmt) string {
	var b strings.Builder
	ast.Inspect(s, func(n ast.Node) bool {
		if id, ok := n.(*ast.Ident); ok {
			b.WriteString(id.Name + " ")
		}
		return true
	})
	return b.String()
}

// The lookup gate's refusal is the throttled fallback.
func TestKeyThrottleGateReason(t *testing.T) {
	ctx := context.WithValue(context.Background(), throttleRequestKey{}, &ThrottleRequest{refusal: &ThrottleRefusal{Bucket: ThrottleBucketIP, RetryAfterSeconds: 1}})
	if r := fallback.Reason(lookupGate(ctx)); r != "api-key-auth-throttled" {
		t.Fatalf("reason %q, want api-key-auth-throttled", r)
	}
	if lookupGate(withSampleRead(ctx)) != nil {
		t.Fatal("a sample's read is refused")
	}
}
