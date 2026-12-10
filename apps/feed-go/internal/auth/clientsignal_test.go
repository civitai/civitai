package auth

import (
	"bytes"
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/testkit"
)

// FEED_GO_RECORD_API_KEY_CLIENT_SIGNAL (Resolver.ClientSignals): the app's API-key client signals
// (src/server/auth/api-key-client-signals.ts), recorded for the public requests whose personal API key
// is read here. Every key and value below is written out literally: the app's
// (`caches:api-key-client-accounts:<window>:<address>` -> {<userId>: <apiKeyId>}, and
// `caches:api-key-rejected-client-reported:<window>:<address>:<apiKeyId>` = `1`, each for one hour),
// under the fixture store's `ns:` prefix.

// signalNow is 2026-12-10T15:30:00Z, in window 499143 (floor(1796916600000 / 3600000)).
var signalNow = time.UnixMilli(1796916600000)

const (
	signalAccountsKey   = "ns:caches:api-key-client-accounts:499143:203.0.113.7"
	signalRejectionsKey = "ns:caches:privileged-route-rejections:499143:203.0.113.7"
	signalReportedKey   = "ns:caches:api-key-rejected-client-reported:499143:203.0.113.7:7"
)

// edgeHeaders are a request's edge attestation: the address 203.0.113.7.
func edgeHeaders(h map[string]string) map[string]string {
	out := map[string]string{"cf-ray": "8f1e2d3c4b5a6978-LAX", "cf-connecting-ip": "203.0.113.7"}
	for k, v := range h {
		out[k] = v
	}
	return out
}

type signalCounts struct {
	mu      sync.Mutex
	results map[string]int
	reports map[string]int
}

func (c *signalCounts) snapshot() (map[string]int, map[string]int) {
	c.mu.Lock()
	defer c.mu.Unlock()
	return maps(c.results), maps(c.reports)
}

func maps(m map[string]int) map[string]int {
	out := map[string]int{}
	for k, v := range m {
		out[k] = v
	}
	return out
}

// newSignalFixture is the bearer fixture with the signals on (both thresholds: accounts 4, rejected 7)
// on the fixture's cache store, counted, logging to the returned buffer; user 45 has a session and
// `k-full` is its full-scope personal key (id 7). The address 203.0.113.7 has 9 refusals in the window.
func newSignalFixture(t *testing.T) (*resolveFixture, *signalCounts, *bytes.Buffer) {
	t.Helper()
	f := newBearerFixture(t)
	f.session(t, 45, map[string]any{"id": 45, "username": "viewer-c"})
	f.principal(t, "k-full", f.apiKeyRow(45, nil))
	f.cache.SetString(signalRejectionsKey, []byte("9"))
	counts := &signalCounts{results: map[string]int{}, reports: map[string]int{}}
	var logs bytes.Buffer
	f.r.ClientSignals = &ClientSignals{
		Redis: f.cache, Prefix: "ns:", AccountsThreshold: 4, RejectedThreshold: 7,
		Now: func() time.Time { return signalNow },
		Observe: func(r string) {
			counts.mu.Lock()
			defer counts.mu.Unlock()
			counts.results[r]++
		},
		Report: func(s string) {
			counts.mu.Lock()
			defer counts.mu.Unlock()
			counts.reports[s]++
		},
		Log: slog.New(slog.NewJSONHandler(&logs, nil)),
	}
	return f, counts, &logs
}

// signalKeysOf lists the keys the signals write (never the refusal count, which only the app writes).
func signalKeysOf(c *testkit.Redis) []string {
	var out []string
	for _, k := range c.AllKeys() {
		if strings.HasPrefix(k, "ns:caches:api-key-client-accounts:") || strings.HasPrefix(k, "ns:caches:api-key-rejected-client-reported:") {
			out = append(out, k)
		}
	}
	return out
}

// checkRecorded holds the store to the app's two writes for user 45's key 7 from 203.0.113.7.
func checkRecorded(t *testing.T, f *resolveFixture) {
	t.Helper()
	if got := f.cache.Hash(signalAccountsKey); len(got) != 1 || got["45"] != "7" {
		t.Fatalf("%s = %v, want {45: 7}", signalAccountsKey, got)
	}
	if d := f.cache.Expiry(signalAccountsKey); d != time.Hour {
		t.Fatalf("%s expiry %v, want 1h", signalAccountsKey, d)
	}
	if v, ok := f.cache.String(signalReportedKey); !ok || string(v) != "1" {
		t.Fatalf("%s = %q (held %v), want `1`", signalReportedKey, v, ok)
	}
	if d := f.cache.Expiry(signalReportedKey); d != time.Hour {
		t.Fatalf("%s expiry %v, want 1h", signalReportedKey, d)
	}
	if got, want := signalKeysOf(f.cache), []string{signalAccountsKey, signalReportedKey}; !slices.Equal(got, want) {
		t.Fatalf("signal keys %v, want %v", got, want)
	}
}

// The prefixes and window are the app's, written out (REDIS_KEYS.CACHES, CLIENT_WINDOW_SECONDS).
func TestClientSignalConstantsAreTheApps(t *testing.T) {
	for got, want := range map[string]string{ //nolint:gosec // G101: Redis key prefixes, not credentials
		APIKeyClientAccountsKey:         "caches:api-key-client-accounts",
		PrivilegedRouteRejectionsKey:    "caches:privileged-route-rejections",
		APIKeyRejectedClientReportedKey: "caches:api-key-rejected-client-reported",
	} {
		if got != want {
			t.Fatalf("prefix %q, want %q", got, want)
		}
	}
	if ClientWindow != 3600*time.Second {
		t.Fatalf("window %v, want 3600s", ClientWindow)
	}
}

// signalFixtureCase is one case of the fixture the app's parity test reads too
// (src/server/auth/__tests__/api-key-client-signal.feed-go-parity.test.ts).
type signalFixtureCase struct {
	Name     string            `json:"name"`
	Headers  map[string]string `json:"headers"`
	NowMs    int64             `json:"nowMs"`
	APIKeyID int               `json:"apiKeyId"`
	// AccountsWindowSeconds is the multi-account signal's own window (API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS),
	// 0 when unset; AccountsWindow its window id (0: the same as Window).
	AccountsWindowSeconds int     `json:"accountsWindowSeconds"`
	IP                    *string `json:"ip"`
	Window                int64   `json:"window"`
	AccountsWindow        int64   `json:"accountsWindow"`
	AccountsKey           string  `json:"accountsKey"`
	RejectionsKey         string  `json:"rejectionsKey"`
	ReportedKey           string  `json:"reportedKey"`
}

// The app and this service build the same strings from the same requests: the shared, hand-written
// fixture (apps/feed-go/testdata/api-key-client-signal/cases.json) pins the address each request is
// keyed by (or none), its window, and the three keys.
func TestClientSignalKeysMatchTheSharedFixture(t *testing.T) {
	b, err := os.ReadFile("../../testdata/api-key-client-signal/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var fx struct {
		Prefixes      map[string]string   `json:"prefixes"`
		WindowSeconds int                 `json:"windowSeconds"`
		Cases         []signalFixtureCase `json:"cases"`
	}
	if err := json.Unmarshal(b, &fx); err != nil {
		t.Fatal(err)
	}
	if fx.Prefixes["API_KEY_CLIENT_ACCOUNTS"] != APIKeyClientAccountsKey ||
		fx.Prefixes["PRIVILEGED_ROUTE_REJECTIONS"] != PrivilegedRouteRejectionsKey ||
		fx.Prefixes["API_KEY_REJECTED_CLIENT_REPORTED"] != APIKeyRejectedClientReportedKey ||
		time.Duration(fx.WindowSeconds)*time.Second != ClientWindow {
		t.Fatalf("fixture prefixes %v / window %d differ from this service's", fx.Prefixes, fx.WindowSeconds)
	}
	var keyed, none, windowed int
	for _, c := range fx.Cases {
		t.Run(c.Name, func(t *testing.T) {
			h := http.Header{}
			for k, v := range c.Headers {
				h.Set(k, v)
			}
			ip := EdgeClientIP(h)
			if c.IP == nil {
				if ip != "" {
					t.Fatalf("address %q, want none", ip)
				}
				return
			}
			window := ClientWindowOf(time.UnixMilli(c.NowMs))
			if ip != *c.IP || window != c.Window {
				t.Fatalf("address %q window %d, want %q %d", ip, window, *c.IP, c.Window)
			}
			accountsLength, wantAccounts := ClientWindow, c.Window
			if c.AccountsWindowSeconds != 0 {
				accountsLength, wantAccounts = time.Duration(c.AccountsWindowSeconds)*time.Second, c.AccountsWindow
			}
			accounts := ClientWindowFor(time.UnixMilli(c.NowMs), accountsLength)
			if accounts != wantAccounts {
				t.Fatalf("accounts window %d, want %d", accounts, wantAccounts)
			}
			for got, want := range map[string]string{
				ClientWindowKey(APIKeyClientAccountsKey, accounts, ip):                         c.AccountsKey,
				ClientWindowKey(PrivilegedRouteRejectionsKey, window, ip):                      c.RejectionsKey,
				ClientWindowKey(APIKeyRejectedClientReportedKey, window, ip, itoa(c.APIKeyID)): c.ReportedKey,
			} {
				if got != want {
					t.Fatalf("key %q, want %q", got, want)
				}
			}
		})
		if c.IP == nil {
			none++
		} else {
			keyed++
		}
		if c.AccountsWindowSeconds != 0 {
			windowed++
		}
	}
	// A fixture that lost its cases would pass every loop above.
	if keyed != 13 || none != 7 || windowed != 2 {
		t.Fatalf("fixture cases: %d keyed, %d with no address, %d with a multi-account window; want 13, 7 and 2", keyed, none, windowed)
	}
}

func itoa(n int) string {
	b, _ := json.Marshal(n)
	return string(b)
}

// A personal API key in the Authorization header, on a request the edge attested: both of the app's
// writes, and the answer is the key's user, as without the signals.
func TestClientSignalRecordsAPersonalKey(t *testing.T) {
	f, counts, logs := newSignalFixture(t)
	checkResolve(t, f.r, request(edgeHeaders(map[string]string{"Authorization": "Bearer k-full"}), "/x"), bearerWant{id: 45, key: true})
	f.r.ClientSignals.Wait()
	checkRecorded(t, f)
	results, reports := counts.snapshot()
	if !maps2Equal(results, map[string]int{ClientSignalRecorded: 1}) || !maps2Equal(reports, map[string]int{ClientSignalRejectedClient: 1}) {
		t.Fatalf("counted %v, reports %v; want one recorded, one rejected_client report", results, reports)
	}
	var line map[string]any
	if err := json.Unmarshal(logs.Bytes(), &line); err != nil {
		t.Fatalf("log %q: %v", logs.String(), err)
	}
	want := map[string]any{"level": "WARN", "msg": "api-key-used-by-rejected-client", "clientIp": "203.0.113.7", "userId": float64(45),
		"apiKeyId": float64(7), "rejections": float64(9), "threshold": float64(7), "windowSeconds": float64(3600)}
	delete(line, "time")
	if !jsonEqual(line, want) {
		t.Fatalf("log %v, want %v", line, want)
	}

	// The same key again in the window: the account is already held and the marker claimed, so nothing
	// is reported twice (as when the app also records a request this service hands back).
	checkResolve(t, f.r, request(edgeHeaders(map[string]string{"Authorization": "Bearer k-full"}), "/x"), bearerWant{id: 45, key: true})
	f.r.ClientSignals.Wait()
	checkRecorded(t, f)
	if _, reports := counts.snapshot(); !maps2Equal(reports, map[string]int{ClientSignalRejectedClient: 1}) {
		t.Fatalf("reports %v after a second request, want still one", reports)
	}
}

// A scoped personal key and a `?token=`-less header bearer of any scheme count as the app counts them:
// recordPersonalApiKeyAuthentication reads the key's type and subject, never its scope.
func TestClientSignalRecordsAScopedPersonalKey(t *testing.T) {
	f, _, _ := newSignalFixture(t)
	f.principal(t, "k-scoped", f.apiKeyRow(45, func(row map[string]any) {
		row["tokenScope"], row["tokenScopeWide"] = ScopeReadOnly, ScopeReadOnly
	}))
	checkResolve(t, f.r, request(edgeHeaders(map[string]string{"Authorization": "Token k-scoped"}), "/x"), bearerWant{reason: "bearer-scoped-key"})
	f.r.ClientSignals.Wait()
	checkRecorded(t, f)
}

// The request that adds the threshold-th account to the address's window reports it once, logging the
// accounts and key ids the window holds, sorted by account; the next account adds itself silently.
func TestClientSignalReportsTheThresholdthAccount(t *testing.T) {
	f, counts, logs := newSignalFixture(t)
	f.cache.DelKey(signalRejectionsKey)
	f.cache.SetHashTTL(signalAccountsKey, map[string]string{"402": "9402", "401": "9401", "403": "9403"}, 20*time.Minute)
	checkResolve(t, f.r, request(edgeHeaders(map[string]string{"Authorization": "Bearer k-full"}), "/x"), bearerWant{id: 45, key: true})
	f.r.ClientSignals.Wait()
	if got := f.cache.Hash(signalAccountsKey); len(got) != 4 || got["45"] != "7" {
		t.Fatalf("accounts %v, want the three and 45: 7", got)
	}
	if d := f.cache.Expiry(signalAccountsKey); d != time.Hour {
		t.Fatalf("expiry %v, want 1h (EXPIRE on every add)", d)
	}
	if f.cache.Has(signalReportedKey) {
		t.Fatal("a reported marker with no refusals")
	}
	var line map[string]any
	if err := json.Unmarshal(logs.Bytes(), &line); err != nil {
		t.Fatalf("log %q: %v", logs.String(), err)
	}
	delete(line, "time")
	want := map[string]any{"level": "WARN", "msg": "api-key-multi-account-client", "clientIp": "203.0.113.7", "threshold": float64(4),
		"windowSeconds": float64(3600), "accounts": []any{
			map[string]any{"userId": float64(45), "apiKeyId": float64(7)},
			map[string]any{"userId": float64(401), "apiKeyId": float64(9401)},
			map[string]any{"userId": float64(402), "apiKeyId": float64(9402)},
			map[string]any{"userId": float64(403), "apiKeyId": float64(9403)},
		}}
	if !jsonEqual(line, want) {
		t.Fatalf("log %v, want %v", line, want)
	}
	f.session(t, 46, map[string]any{"id": 46, "username": "viewer-e"})
	f.principal(t, "k-other", f.apiKeyRow(46, func(row map[string]any) { row["id"] = 8 }))
	checkResolve(t, f.r, request(edgeHeaders(map[string]string{"Authorization": "Bearer k-other"}), "/x"), bearerWant{id: 46, key: true})
	f.r.ClientSignals.Wait()
	if got := f.cache.Hash(signalAccountsKey); len(got) != 5 || got["46"] != "8" {
		t.Fatalf("accounts %v, want five with 46: 8", got)
	}
	results, reports := counts.snapshot()
	if !maps2Equal(reports, map[string]int{ClientSignalMultiAccount: 1}) || !maps2Equal(results, map[string]int{ClientSignalRecorded: 2}) {
		t.Fatalf("reports %v results %v, want one multi_account report over two recorded requests", reports, results)
	}
}

// An account already in the window at exactly the threshold count adds nothing and reports nothing
// again: only the request whose HSETNX added the threshold-th account reports.
func TestClientSignalRepeatAtTheThresholdReportsNothing(t *testing.T) {
	f, counts, logs := newSignalFixture(t)
	f.cache.DelKey(signalRejectionsKey)
	f.cache.SetHashTTL(signalAccountsKey, map[string]string{"45": "7", "401": "9401", "402": "9402", "403": "9403"}, 20*time.Minute)
	checkResolve(t, f.r, request(edgeHeaders(map[string]string{"Authorization": "Bearer k-full"}), "/x"), bearerWant{id: 45, key: true})
	f.r.ClientSignals.Wait()
	if got := f.cache.Hash(signalAccountsKey); len(got) != 4 || got["45"] != "7" {
		t.Fatalf("accounts %v, want the same four", got)
	}
	results, reports := counts.snapshot()
	if !maps2Equal(results, map[string]int{ClientSignalRecorded: 1}) || len(reports) != 0 || logs.Len() != 0 {
		t.Fatalf("results %v reports %v log %q; want one recorded and no report", results, reports, logs.String())
	}
}

// The refusal threshold is inclusive (`count >= threshold`): 7 refusals against 7 report, 6 do not.
func TestClientSignalRejectedThresholdBoundary(t *testing.T) {
	for _, c := range []struct {
		refusals string
		report   bool
	}{{"7", true}, {"6", false}} {
		f, counts, _ := newSignalFixture(t)
		f.cache.SetString(signalRejectionsKey, []byte(c.refusals))
		checkResolve(t, f.r, request(edgeHeaders(map[string]string{"Authorization": "Bearer k-full"}), "/x"), bearerWant{id: 45, key: true})
		f.r.ClientSignals.Wait()
		_, reports := counts.snapshot()
		if f.cache.Has(signalReportedKey) != c.report || (reports[ClientSignalRejectedClient] == 1) != c.report {
			t.Fatalf("%s refusals: marker %v, reports %v; want a report %v", c.refusals, f.cache.Has(signalReportedKey), reports, c.report)
		}
	}
}

// Every credential the app does not report, and every request with no edge-attested address, records
// nothing and counts nothing; each is answered as without the signals.
func TestClientSignalRecordsNothingElse(t *testing.T) {
	for _, c := range []struct {
		name    string
		setup   func(t *testing.T, f *resolveFixture)
		headers map[string]string
		ctx     func(context.Context) context.Context
		want    bearerWant
	}{
		{name: "signed out", headers: edgeHeaders(nil), want: bearerWant{}},
		{name: "a session cookie", setup: func(t *testing.T, f *resolveFixture) {
			f.session(t, 42, map[string]any{"id": 42, "username": "viewer-a"})
		}, headers: nil, want: bearerWant{id: 42}},
		{name: "a system key", setup: func(t *testing.T, f *resolveFixture) {
			f.principal(t, "k-x", f.apiKeyRow(45, func(row map[string]any) { row["type"] = "System" }))
		}, headers: edgeHeaders(map[string]string{"Authorization": "Bearer k-x"}), want: bearerWant{reason: "bearer-scoped-key"}},
		{name: "an OAuth client's key", setup: func(t *testing.T, f *resolveFixture) {
			f.principal(t, "k-x", f.apiKeyRow(45, func(row map[string]any) { row["clientId"] = "app-1" }))
		}, headers: edgeHeaders(map[string]string{"Authorization": "Bearer k-x"}), want: bearerWant{reason: "bearer-key-uncacheable"}},
		{name: "an access token", setup: func(t *testing.T, f *resolveFixture) {
			f.principal(t, "k-x", f.apiKeyRow(45, func(row map[string]any) { row["type"] = "Access" }))
		}, headers: edgeHeaders(map[string]string{"Authorization": "Bearer k-x"}), want: bearerWant{reason: "bearer-key-uncacheable"}},
		{name: "a client-credentials key", setup: func(t *testing.T, f *resolveFixture) {
			f.principal(t, "k-x", f.apiKeyRow(45, func(row map[string]any) { row["tokenScopeWide"] = ScopeClientCredentialsOnly }))
		}, headers: edgeHeaders(map[string]string{"Authorization": "Bearer k-x"}), want: bearerWant{}},
		{name: "a session-exchange key", setup: func(t *testing.T, f *resolveFixture) {
			f.principal(t, "k-x", f.apiKeyRow(45, func(row map[string]any) { row["tokenScopeWide"] = ScopeReadOnly | 1<<34 }))
		}, headers: edgeHeaders(map[string]string{"Authorization": "Bearer k-x"}), want: bearerWant{reason: "bearer-scoped-key"}},
		{name: "a banned user's key", setup: func(t *testing.T, f *resolveFixture) {
			f.session(t, 47, map[string]any{"id": 47, "username": "banned-f", "bannedAt": time.Date(2024, 1, 2, 0, 0, 0, 0, time.UTC)})
			f.principal(t, "k-x", f.apiKeyRow(47, nil))
		}, headers: edgeHeaders(map[string]string{"Authorization": "Bearer k-x"}), want: bearerWant{}},
		{name: "the moderation account's key", setup: func(t *testing.T, f *resolveFixture) {
			f.session(t, 9131, map[string]any{"id": 9131, "username": "mod-account"})
			f.principal(t, "k-x", f.apiKeyRow(9131, nil))
		}, headers: edgeHeaders(map[string]string{"Authorization": "Bearer k-x"}), want: bearerWant{}},
		{name: "a system account's write key (the app decides it from the primary)", setup: func(t *testing.T, f *resolveFixture) {
			f.session(t, 48, map[string]any{"id": 48, "username": "system-g", "meta": map[string]any{"systemAccount": true}})
			f.principal(t, "k-x", f.apiKeyRow(48, nil))
		}, headers: edgeHeaders(map[string]string{"Authorization": "Bearer k-x"}), want: bearerWant{reason: "bearer-system-account"}},
		{name: "a provider download token", headers: edgeHeaders(map[string]string{"Authorization": "Bearer prov:secret"}), want: bearerWant{}},
		{name: "the orchestrator service token", headers: edgeHeaders(map[string]string{"Authorization": "Bearer orch-service-token"}), want: bearerWant{}},
		{name: "an unknown key", headers: edgeHeaders(map[string]string{"Authorization": "Bearer k-unknown"}), want: bearerWant{reason: "bearer-key-cache-miss"}},
		{name: "no cf-ray", headers: map[string]string{"cf-connecting-ip": "203.0.113.7", "Authorization": "Bearer k-full"}, want: bearerWant{id: 45, key: true}},
		{name: "no cf-connecting-ip", headers: map[string]string{"cf-ray": "8f1e2d3c4b5a6978-LAX", "X-Forwarded-For": "203.0.113.7", "Authorization": "Bearer k-full"}, want: bearerWant{id: 45, key: true}},
		{name: "a shadow sample", headers: edgeHeaders(map[string]string{"Authorization": "Bearer k-full"}), ctx: WithRedactedCredentials, want: bearerWant{reason: "bearer-token"}},
	} {
		t.Run(c.name, func(t *testing.T) {
			f, counts, logs := newSignalFixture(t)
			if c.setup != nil {
				c.setup(t, f)
			}
			req := request(c.headers, "/x")
			if c.name == "a session cookie" {
				req = request(edgeHeaders(map[string]string{"Cookie": "__Secure-civ-token=" + f.token(t, nil)}), "/x")
			}
			if c.ctx != nil {
				req = req.WithContext(c.ctx(req.Context()))
			}
			checkResolve(t, f.r, req, c.want)
			f.r.ClientSignals.Wait()
			if got := signalKeysOf(f.cache); len(got) != 0 {
				t.Fatalf("wrote %v, want nothing", got)
			}
			if results, reports := counts.snapshot(); len(results) != 0 || len(reports) != 0 || logs.Len() != 0 {
				t.Fatalf("counted %v, reports %v, logged %q; want nothing", results, reports, logs.String())
			}
		})
	}
}

// API_KEY_CLIENT_ACCOUNTS_WINDOW_SECONDS (AccountsWindow): the multi-account signal's window id and
// EXPIRE use it, and its report logs it; the rejected-client signal keeps the one-hour window.
// 2026-12-10T15:30:00Z is in ten-minute window 2994861 (floor(1796916600000 / 600000)).
func TestClientSignalAccountsWindowSetting(t *testing.T) {
	f, counts, logs := newSignalFixture(t)
	f.r.ClientSignals.AccountsWindow = 10 * time.Minute
	const tenMinuteKey = "ns:caches:api-key-client-accounts:2994861:203.0.113.7"
	f.cache.SetHashTTL(tenMinuteKey, map[string]string{"401": "9401", "402": "9402", "403": "9403"}, 5*time.Minute)
	// An hour-window hash for the same address is another window: not counted.
	f.cache.SetHashTTL(signalAccountsKey, map[string]string{"404": "9404", "405": "9405", "406": "9406"}, 20*time.Minute)
	checkResolve(t, f.r, request(edgeHeaders(map[string]string{"Authorization": "Bearer k-full"}), "/x"), bearerWant{id: 45, key: true})
	f.r.ClientSignals.Wait()
	if got := f.cache.Hash(tenMinuteKey); len(got) != 4 || got["45"] != "7" {
		t.Fatalf("%s = %v, want the three and 45: 7", tenMinuteKey, got)
	}
	if d := f.cache.Expiry(tenMinuteKey); d != 10*time.Minute {
		t.Fatalf("%s expiry %v, want 10m", tenMinuteKey, d)
	}
	if got := f.cache.Hash(signalAccountsKey); len(got) != 3 || f.cache.Expiry(signalAccountsKey) != 20*time.Minute {
		t.Fatalf("%s = %v (expiry %v), want the hour-window hash untouched", signalAccountsKey, got, f.cache.Expiry(signalAccountsKey))
	}
	if v, ok := f.cache.String(signalReportedKey); !ok || string(v) != "1" || f.cache.Expiry(signalReportedKey) != time.Hour {
		t.Fatalf("%s = %q (held %v, expiry %v), want `1` for the hour", signalReportedKey, v, ok, f.cache.Expiry(signalReportedKey))
	}
	if _, reports := counts.snapshot(); !maps2Equal(reports, map[string]int{ClientSignalMultiAccount: 1, ClientSignalRejectedClient: 1}) {
		t.Fatalf("reports %v, want one of each", reports)
	}
	var multi map[string]any
	for _, line := range bytes.Split(bytes.TrimSpace(logs.Bytes()), []byte("\n")) {
		var m map[string]any
		if err := json.Unmarshal(line, &m); err != nil {
			t.Fatalf("log %q: %v", line, err)
		}
		if m["msg"] == "api-key-multi-account-client" {
			multi = m
		} else if m["windowSeconds"] != float64(3600) {
			t.Fatalf("rejected-client log %v, want windowSeconds 3600", m)
		}
	}
	if multi == nil || multi["windowSeconds"] != float64(600) {
		t.Fatalf("multi-account log %v, want windowSeconds 600", multi)
	}
}

// A nil Resolver is called on two paths that answered before the signals existed: a memoized Resolve
// (WithResolved) and the list's credential read (`bearer-token`). Both still answer, and do not panic.
func TestClientSignalNilResolver(t *testing.T) {
	var r *Resolver
	req := request(edgeHeaders(map[string]string{"Authorization": "Bearer k-full"}), "/x")
	ctx := WithResolved(req.Context(), &SessionUser{ID: 45}, nil)
	if u, err := r.Resolve(ctx, req); err != nil || u == nil || u.ID != 45 {
		t.Fatalf("memoized: %v, %v; want user 45", u, err)
	}
	if class, err := r.ListCredential(req.Context(), req); class != ListKeyOther || err == nil {
		t.Fatalf("list: %q, %v; want the bearer-token hand-back", class, err)
	}
}

// With the switch off (no ClientSignals) nothing is written, whatever the request.
func TestClientSignalOff(t *testing.T) {
	f, _, _ := newSignalFixture(t)
	f.r.ClientSignals = nil
	checkResolve(t, f.r, request(edgeHeaders(map[string]string{"Authorization": "Bearer k-full"}), "/x"), bearerWant{id: 45, key: true})
	if got := signalKeysOf(f.cache); len(got) != 0 {
		t.Fatalf("wrote %v with the switch off", got)
	}
}

// The public REST routes that read the key's principal but not its user (`/api/v1/models/[id]`, the
// list's scoped key, the images route's key short of its scope under `enforce`): the app's
// getSessionFromBearerToken read the user, and recorded the key when it stood for a session. Here the
// user is read in the background, from the session cache: recorded for a user, nothing for a banned
// one (no_session).
func TestClientSignalRoutesThatDoNotReadTheUser(t *testing.T) {
	routes := []struct {
		name  string
		scope int64
		call  func(r *Resolver, req *http.Request) error
	}{
		{"v1 model by id", ScopeFull, func(r *Resolver, req *http.Request) error { return r.DetailCredential(req.Context(), req) }},
		{"v1 models list, scoped key", ScopeReadOnly, func(r *Resolver, req *http.Request) error {
			_, err := r.ListCredential(req.Context(), req)
			return err
		}},
		{"v1 images, key short of scope under enforce", 1 << 0, func(r *Resolver, req *http.Request) error {
			_, _, err := r.ImagesCredentialWith(req.Context(), req, ImagesOptions{KeyScope: "enforce"})
			return err
		}},
	}
	for _, rt := range routes {
		t.Run(rt.name+", a user", func(t *testing.T) {
			f, counts, _ := newSignalFixture(t)
			f.principal(t, "k-full", f.apiKeyRow(45, func(row map[string]any) { row["tokenScope"], row["tokenScopeWide"] = rt.scope, rt.scope }))
			if err := rt.call(f.r, request(edgeHeaders(map[string]string{"Authorization": "Bearer k-full"}), "/x")); err != nil {
				t.Fatalf("answer %v, want none", err)
			}
			f.r.ClientSignals.Wait()
			checkRecorded(t, f)
			if results, _ := counts.snapshot(); !maps2Equal(results, map[string]int{ClientSignalRecorded: 1}) {
				t.Fatalf("counted %v, want one recorded", results)
			}
		})
		t.Run(rt.name+", a banned user", func(t *testing.T) {
			f, counts, _ := newSignalFixture(t)
			f.session(t, 45, map[string]any{"id": 45, "username": "viewer-c", "bannedAt": time.Date(2024, 1, 2, 0, 0, 0, 0, time.UTC)})
			f.principal(t, "k-full", f.apiKeyRow(45, func(row map[string]any) { row["tokenScope"], row["tokenScopeWide"] = rt.scope, rt.scope }))
			if err := rt.call(f.r, request(edgeHeaders(map[string]string{"Authorization": "Bearer k-full"}), "/x")); err != nil {
				t.Fatalf("answer %v, want none", err)
			}
			f.r.ClientSignals.Wait()
			if got := signalKeysOf(f.cache); len(got) != 0 {
				t.Fatalf("wrote %v for a banned user's key", got)
			}
			if results, _ := counts.snapshot(); !maps2Equal(results, map[string]int{ClientSignalNoSession: 1}) {
				t.Fatalf("counted %v, want one no_session", results)
			}
		})
	}
}

// A shadow sample of the images route (its credential described, never sent) records nothing.
func TestClientSignalImagesSampleRecordsNothing(t *testing.T) {
	f, counts, _ := newSignalFixture(t)
	req := request(edgeHeaders(map[string]string{"Authorization": "present"}), "/x")
	req = req.WithContext(WithSampleCredential(WithRedactedCredentials(req.Context()), SampleCredentialKeyPrefix+nodeHash("k-full")))
	if _, _, err := f.r.ImagesCredentialWith(req.Context(), req, ImagesOptions{}); err != nil {
		t.Fatalf("answer %v, want none", err)
	}
	f.r.ClientSignals.Wait()
	if got := signalKeysOf(f.cache); len(got) != 0 {
		t.Fatalf("wrote %v for a sample", got)
	}
	if results, _ := counts.snapshot(); len(results) != 0 {
		t.Fatalf("counted %v for a sample", results)
	}
}

// Off the request path: with the signals' store stalled, the request is answered at once, unchanged;
// the signal gives up at its deadline (error). A failing store is the same: error, answer unchanged.
func TestClientSignalNeverDelaysOrChangesTheAnswer(t *testing.T) {
	for _, c := range []struct {
		name  string
		store func() *testkit.Redis
	}{
		{"stalled", func() *testkit.Redis { s := testkit.NewRedis(); s.Delay = 2 * time.Second; return s }},
		{"down", func() *testkit.Redis { s := testkit.NewRedis(); s.Err = testkit.ErrDown; return s }},
	} {
		t.Run(c.name, func(t *testing.T) {
			f, counts, _ := newSignalFixture(t)
			f.r.ClientSignals.Redis = c.store()
			f.r.ClientSignals.Timeout = 300 * time.Millisecond
			start := time.Now()
			checkResolve(t, f.r, request(edgeHeaders(map[string]string{"Authorization": "Bearer k-full"}), "/x"), bearerWant{id: 45, key: true})
			if took := time.Since(start); took > 150*time.Millisecond {
				t.Fatalf("answered in %v, want at once", took)
			}
			f.r.ClientSignals.Wait()
			if results, _ := counts.snapshot(); !maps2Equal(results, map[string]int{ClientSignalError: 1}) {
				t.Fatalf("counted %v, want one error", results)
			}
		})
	}
}

// At most MaxClientSignalsInFlight requests' signals run at once; past it a request's are dropped
// (busy), and it is answered as any other.
func TestClientSignalBound(t *testing.T) {
	f, counts, _ := newSignalFixture(t)
	stalled := testkit.NewRedis()
	stalled.Delay = 400 * time.Millisecond
	f.r.ClientSignals.Redis = stalled
	f.r.ClientSignals.Timeout = time.Second
	for range MaxClientSignalsInFlight + 1 {
		checkResolve(t, f.r, request(edgeHeaders(map[string]string{"Authorization": "Bearer k-full"}), "/x"), bearerWant{id: 45, key: true})
	}
	if results, _ := counts.snapshot(); !maps2Equal(results, map[string]int{ClientSignalBusy: 1}) {
		t.Fatalf("counted %v while %d run, want one busy", results, MaxClientSignalsInFlight)
	}
	f.r.ClientSignals.Wait()
	if results, _ := counts.snapshot(); !maps2Equal(results, map[string]int{ClientSignalBusy: 1, ClientSignalRecorded: MaxClientSignalsInFlight}) {
		t.Fatalf("counted %v, want one busy and %d recorded", results, MaxClientSignalsInFlight)
	}
}

// The credential rule itself (personal): every kind of key read here, including a row the app never
// caches (an OAuth client's key, an `Access` token), which only the miss fill's uncacheable read reaches.
func TestClientSignalPersonalKeys(t *testing.T) {
	for _, c := range []struct {
		name string
		key  cachedAPIKey
		want bool
	}{
		{"a full-scope personal key", cachedAPIKey{id: 7, userID: 45, typ: "User", scope: ScopeFull}, true},
		{"a scoped personal key", cachedAPIKey{id: 7, userID: 45, typ: "User", scope: ScopeReadOnly}, true},
		{"a system key", cachedAPIKey{id: 7, userID: 45, typ: "System", scope: ScopeFull}, false},
		{"an uncacheable personal row (an OAuth client's key)", cachedAPIKey{id: 7, userID: 45, typ: "User", scope: ScopeFull, uncacheable: true}, false},
		{"an access token", cachedAPIKey{id: 7, userID: 45, typ: "Access", scope: ScopeFull, uncacheable: true}, false},
		{"a runner key", cachedAPIKey{id: 7, userID: 45, typ: "User", scope: ScopeRunnerOnly}, false},
		{"a delegate key", cachedAPIKey{id: 7, userID: 45, typ: "User", scope: ScopeDelegateOnly}, false},
		{"a session-exchange key", cachedAPIKey{id: 7, userID: 45, typ: "User", scope: 1 << 34}, false},
		{"no id", cachedAPIKey{userID: 45, typ: "User", scope: ScopeFull}, false},
	} {
		if got := c.key.personal(); got != c.want {
			t.Errorf("%s: personal %v, want %v", c.name, got, c.want)
		}
	}
}

func maps2Equal(a, b map[string]int) bool {
	if len(a) != len(b) {
		return false
	}
	for k, v := range a {
		if b[k] != v {
			return false
		}
	}
	return true
}

func jsonEqual(a, b any) bool {
	x, err1 := json.Marshal(a)
	y, err2 := json.Marshal(b)
	return err1 == nil && err2 == nil && bytes.Equal(x, y)
}
