package auth

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"
)

// The personal-key auth metrics (keytransport.go). testdata/personal-key-auth/cases.json holds
// hand-written expectations that personal-key-auth-metrics.feed-go-parity.test.ts holds the app to as
// well, so the app and this service classify every request the same way. Every key below is a fake.

type personalKeyAuthFixture struct {
	Flag string `json:"flag"`
	HLL  struct {
		KeysPrefix  string `json:"keysPrefix"`
		UsersPrefix string `json:"usersPrefix"`
		TTLSeconds  int    `json:"ttlSeconds"`
		Days        []struct {
			NowMs int64  `json:"nowMs"`
			Day   string `json:"day"`
		} `json:"days"`
	} `json:"hll"`
	WebhookToken    string   `json:"webhookToken"`
	Transports      []string `json:"transports"`
	KeyFormats      []string `json:"keyFormats"`
	RouteGroups     []string `json:"routeGroups"`
	UAFamilies      []string `json:"uaFamilies"`
	CredentialCases []struct {
		Name          string  `json:"name"`
		Authorization *string `json:"authorization"`
		URL           string  `json:"url"`
		Transport     *string `json:"transport"`
		Token         *string `json:"token"`
	} `json:"credentialCases"`
	KeyFormatCases []struct {
		Token  *string `json:"token"`
		Format string  `json:"format"`
	} `json:"keyFormatCases"`
	UACases []struct {
		UA     *string `json:"ua"`
		Family string  `json:"family"`
	} `json:"uaCases"`
	RouteCases []struct {
		URL   string `json:"url"`
		Group string `json:"group"`
	} `json:"routeCases"`
}

func readPersonalKeyAuthFixture(t *testing.T) personalKeyAuthFixture {
	t.Helper()
	b, err := os.ReadFile("../../testdata/personal-key-auth/cases.json")
	if err != nil {
		t.Fatal(err)
	}
	var f personalKeyAuthFixture
	if err := json.Unmarshal(b, &f); err != nil {
		t.Fatal(err)
	}
	// A fixture that loaded nothing would pass every loop below.
	if len(f.CredentialCases) != 22 || len(f.KeyFormatCases) != 14 || len(f.UACases) != 25 || len(f.RouteCases) != 11 || len(f.HLL.Days) != 3 {
		t.Fatalf("fixture holds %d credential, %d format, %d ua, %d route, %d day cases; want 22, 14, 25, 11, 3",
			len(f.CredentialCases), len(f.KeyFormatCases), len(f.UACases), len(f.RouteCases), len(f.HLL.Days))
	}
	return f
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

func TestPersonalKeyAuthConstantsMatchTheSharedFixture(t *testing.T) {
	f := readPersonalKeyAuthFixture(t)
	if PersonalKeyAuthFlag != f.Flag {
		t.Errorf("flag %q, want %q", PersonalKeyAuthFlag, f.Flag)
	}
	if PersonalKeyQueryKeysKey != f.HLL.KeysPrefix || PersonalKeyQueryUsersKey != f.HLL.UsersPrefix {
		t.Errorf("prefixes %q %q, want %q %q", PersonalKeyQueryKeysKey, PersonalKeyQueryUsersKey, f.HLL.KeysPrefix, f.HLL.UsersPrefix)
	}
	if PersonalKeyQueryTTL != time.Duration(f.HLL.TTLSeconds)*time.Second {
		t.Errorf("ttl %v, want %ds", PersonalKeyQueryTTL, f.HLL.TTLSeconds)
	}
	for name, pair := range map[string][2][]string{
		"transports": {KeyTransports, f.Transports}, "key formats": {KeyFormats, f.KeyFormats},
		"route groups": {RouteGroups, f.RouteGroups}, "ua families": {UAFamilies, f.UAFamilies},
	} {
		if !slices.Equal(pair[0], pair[1]) {
			t.Errorf("%s %v, want %v", name, pair[0], pair[1])
		}
	}
	for _, d := range f.HLL.Days {
		keys, users := PersonalKeyQueryDayKeys(time.UnixMilli(d.NowMs))
		if keys != f.HLL.KeysPrefix+":"+d.Day || users != f.HLL.UsersPrefix+":"+d.Day {
			t.Errorf("at %d: %q %q, want day %s", d.NowMs, keys, users, d.Day)
		}
	}
}

func TestPersonalKeyAuthClassifiesAsTheApp(t *testing.T) {
	f := readPersonalKeyAuthFixture(t)
	isWebhook := func(v string) bool { return v == f.WebhookToken }
	for _, c := range f.CredentialCases {
		t.Run(c.Name, func(t *testing.T) {
			req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, c.URL, nil)
			if c.Authorization != nil {
				req.Header.Set("Authorization", *c.Authorization)
			}
			got := RequestBearerCredential(req.Header.Get("Authorization"), req.URL.RawQuery, isWebhook)
			want := BearerCredential{Token: deref(c.Token), HasToken: c.Token != nil, Transport: deref(c.Transport)}
			if got != want {
				t.Fatalf("got %+v, want %+v", got, want)
			}
			// Every request a token is read from is one withKeyAuthRequest keeps.
			if got.HasToken && !mayCarryKey(req) {
				t.Fatalf("mayCarryKey false for a request carrying %+v", got)
			}
		})
	}
	for _, c := range f.KeyFormatCases {
		if got := KeyFormat(deref(c.Token)); got != c.Format {
			t.Errorf("KeyFormat(%q) = %q, want %q", deref(c.Token), got, c.Format)
		}
	}
	// The request labels as LabelsFor reads them off a request.
	for _, c := range f.UACases {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, "/", nil)
		if c.UA != nil {
			req.Header.Set("User-Agent", *c.UA)
		}
		if got := LabelsFor(req).UAFamily; got != c.Family {
			t.Errorf("ua family of %q = %q, want %q", deref(c.UA), got, c.Family)
		}
	}
	for _, c := range f.RouteCases {
		req := httptest.NewRequestWithContext(context.Background(), http.MethodGet, c.URL, nil)
		if got := LabelsFor(req).RouteGroup; got != c.Group {
			t.Errorf("route group of %q = %q, want %q", c.URL, got, c.Group)
		}
	}
}

// A request is counted once, however many times its key is read on one context.
func TestPersonalKeyAuthCountsARequestOnce(t *testing.T) {
	f, _ := restFixture(t)
	on := true
	c := withPersonalKeyAuth(f, &on)
	req := restRequest("/api/v1/models", authz("Bearer "+legacyFakeKey))
	ctx := f.r.withSignalClient(req.Context(), req)
	key := &cachedAPIKey{id: 7, userID: 51, scope: ScopeFull, typ: apiKeyTypeUser}
	f.r.noteKey(ctx, key, false, nil, nil)
	f.r.noteKey(ctx, key, false, nil, nil)
	if len(c.labels) != 1 {
		t.Fatalf("counted %d times, want once", len(c.labels))
	}
}

const legacyFakeKey = "0123456789abcdef0123456789abcdef"

type keyAuthCounts struct {
	mu      sync.Mutex
	labels  []PersonalKeyAuthLabels
	results []string
}

// withPersonalKeyAuth wires the metrics on f's cache store under `ns:`, with the flag reading *on,
// at 2025-12-10 (the fixture's first day).
func withPersonalKeyAuth(f *resolveFixture, on *bool) *keyAuthCounts {
	c := &keyAuthCounts{}
	f.r.PersonalKeyAuth = &PersonalKeyAuth{
		On: func() bool { return *on },
		Count: func(l PersonalKeyAuthLabels) {
			c.mu.Lock()
			defer c.mu.Unlock()
			c.labels = append(c.labels, l)
		},
		Observe: func(r string) {
			c.mu.Lock()
			defer c.mu.Unlock()
			c.results = append(c.results, r)
		},
		Redis: f.cache, Prefix: "ns:",
		Now: func() time.Time { return time.UnixMilli(1765411199999) },
	}
	return c
}

func hllKeysOf(f *resolveFixture) []string {
	var out []string
	for _, k := range f.cache.AllKeys() {
		if strings.HasPrefix(k, "ns:caches:personal-key-query-") {
			out = append(out, k)
		}
	}
	return out
}

// A header key on a tRPC procedure: counted once with its labels; no HyperLogLog is written.
func TestPersonalKeyAuthCountsAHeaderKey(t *testing.T) {
	f := newBearerFixture(t)
	f.session(t, 45, map[string]any{"id": 45, "username": "viewer-c"})
	f.principal(t, legacyFakeKey, f.apiKeyRow(45, nil))
	on := true
	c := withPersonalKeyAuth(f, &on)
	req := request(map[string]string{"Authorization": "Bearer " + legacyFakeKey, "User-Agent": "curl/8.5.0"}, "/api/trpc/image.getInfinite")
	checkResolve(t, f.r, req, bearerWant{id: 45, key: true})
	f.r.PersonalKeyAuth.Wait()
	want := []PersonalKeyAuthLabels{{Transport: TransportHeader, KeyFormat: KeyFormatLegacy, RouteGroup: RouteGroupTRPC, UAFamily: "curl"}}
	if !slices.Equal(c.labels, want) {
		t.Fatalf("counted %v, want %v", c.labels, want)
	}
	if keys := hllKeysOf(f); len(keys) != 0 {
		t.Fatalf("wrote %v for a header key", keys)
	}
}

// A `?token=` key on /api/v1/images: counted, and its key id (7) and user id (51) added to the day's
// HyperLogLogs, each set to expire in three days.
func TestPersonalKeyAuthAddsAQueryKeyToTheDay(t *testing.T) {
	f, _ := restFixture(t)
	f.principal(t, legacyFakeKey, f.apiKeyRow(51, nil))
	on := true
	c := withPersonalKeyAuth(f, &on)
	checkImagesWith(t, f.r, ImagesOptions{QueryToken: true}, "/api/v1/images?limit=2&token="+legacyFakeKey,
		[][2]string{{"User-Agent", "SwarmUI/0.9"}}, imagesWant{id: 51, full: true}, "full")
	f.r.PersonalKeyAuth.Wait()
	want := []PersonalKeyAuthLabels{{Transport: TransportQuery, KeyFormat: KeyFormatLegacy, RouteGroup: RouteGroupAPIV1, UAFamily: "swarmui"}}
	if !slices.Equal(c.labels, want) {
		t.Fatalf("counted %v, want %v", c.labels, want)
	}
	keysKey, usersKey := "ns:caches:personal-key-query-keys:2025-12-10", "ns:caches:personal-key-query-users:2025-12-10"
	if got := f.cache.Members(keysKey); !slices.Equal(got, []string{"7"}) {
		t.Fatalf("%s = %v, want [7]", keysKey, got)
	}
	if got := f.cache.Members(usersKey); !slices.Equal(got, []string{"51"}) {
		t.Fatalf("%s = %v, want [51]", usersKey, got)
	}
	for _, k := range []string{keysKey, usersKey} {
		if d := f.cache.Expiry(k); d != 72*time.Hour {
			t.Fatalf("%s expiry %v, want 72h", k, d)
		}
	}
	if !slices.Equal(c.results, []string{PersonalKeyQueryWritten}) {
		t.Fatalf("results %v, want [written]", c.results)
	}
	// Never the key, nor its hash, in a HyperLogLog's name or members.
	for _, k := range hllKeysOf(f) {
		for _, m := range append([]string{k}, f.cache.Members(k)...) {
			if strings.Contains(m, legacyFakeKey) || strings.Contains(m, nodeHash(legacyFakeKey)) {
				t.Fatalf("the store holds the key or its hash: %q", m)
			}
		}
	}
}

// Flag off, a non-personal key, a key with no session, or a sample: nothing is counted or written,
// and the answer is the same as with the metrics unwired.
func TestPersonalKeyAuthCountsNothingElse(t *testing.T) {
	f, _ := restFixture(t)
	f.principal(t, legacyFakeKey, f.apiKeyRow(51, nil))
	flag := false
	c := withPersonalKeyAuth(f, &flag)
	target := "/api/v1/images?token=" + legacyFakeKey
	checkImagesWith(t, f.r, ImagesOptions{QueryToken: true}, target, nil, imagesWant{id: 51, full: true}, "full")
	flag = true
	// The banned user's key stands for no session; the system key is no personal key.
	checkImagesWith(t, f.r, ImagesOptions{QueryToken: true}, "/api/v1/images?token=k-banned", nil, imagesWant{}, "full")
	checkImagesWith(t, f.r, ImagesOptions{QueryToken: true}, "/api/v1/images?token=k-system", nil, imagesWant{id: 55}, "scoped")
	f.r.PersonalKeyAuth.Wait()
	if len(c.labels) != 0 || len(hllKeysOf(f)) != 0 {
		t.Fatalf("counted %v, wrote %v; want nothing", c.labels, hllKeysOf(f))
	}
	// A shadow sample's placeholder credential is never counted.
	req := request(map[string]string{"Authorization": "Bearer " + legacyFakeKey}, "/api/trpc/x")
	_, _ = f.r.Resolve(WithRedactedCredentials(context.Background()), req)
	f.r.PersonalKeyAuth.Wait()
	if len(c.labels) != 0 {
		t.Fatalf("counted a redacted sample: %v", c.labels)
	}
}

// The metrics change no answer: each request resolves the same with them unwired, wired off, and on.
func TestPersonalKeyAuthNeverChangesTheAnswer(t *testing.T) {
	for _, mode := range []string{"unwired", "off", "on"} {
		t.Run(mode, func(t *testing.T) {
			f, _ := restFixture(t)
			f.principal(t, legacyFakeKey, f.apiKeyRow(51, nil))
			on := mode == "on"
			if mode != "unwired" {
				withPersonalKeyAuth(f, &on)
			}
			checkImagesWith(t, f.r, ImagesOptions{QueryToken: true}, "/api/v1/images?token="+legacyFakeKey, nil, imagesWant{id: 51, full: true}, "full")
			checkImagesWith(t, f.r, ImagesOptions{}, "/api/v1/images?token="+legacyFakeKey, nil, imagesWant{reason: "bearer-query-token"}, "")
			checkImagesWith(t, f.r, ImagesOptions{}, "/api/v1/images", [][2]string{authz("Bearer " + legacyFakeKey)}, imagesWant{id: 51, full: true}, "")
			if f.r.PersonalKeyAuth != nil {
				f.r.PersonalKeyAuth.Wait()
			}
		})
	}
}

// Wired, the metrics add no allocation to a public request with the flag off, nor to a cookie or
// anonymous request with it on: only a request that carries an API credential, with the flag on,
// keeps anything for later, and its labels are read only once its key is known to be personal.
func TestPersonalKeyAuthAddsNoAllocations(t *testing.T) {
	cases := []struct {
		name    string
		on      bool
		target  string
		headers [][2]string
	}{
		{"flag off, header key", false, "/api/v1/models", [][2]string{authz("Bearer " + legacyFakeKey), {"User-Agent", "curl/8.5.0"}}},
		{"flag off, query key", false, "/api/download/models/1?token=" + legacyFakeKey, [][2]string{{"User-Agent", "SwarmUI/0.9"}}},
		{"flag on, cookie", true, "/api/trpc/image.getInfinite?input=%7B%7D", [][2]string{{"Cookie", "__Secure-civ-token=t"}, {"User-Agent", "Mozilla/5.0"}}},
		{"flag on, anonymous", true, "/api/v1/images?limit=2&sort=Newest", [][2]string{{"User-Agent", "python-requests/2.31.0"}}},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f, _ := restFixture(t)
			on := c.on
			withPersonalKeyAuth(f, &on)
			req := restRequest(c.target, c.headers...)
			ctx := req.Context()
			if n := testing.AllocsPerRun(200, func() { _ = f.r.withSignalClient(ctx, req) }); n != 0 {
				t.Fatalf("%v allocations per request, want 0", n)
			}
		})
	}
	// Control: the measurement sees the one request that is kept (flag on, a key in the header).
	f, _ := restFixture(t)
	on := true
	withPersonalKeyAuth(f, &on)
	req := restRequest("/api/v1/models", authz("Bearer "+legacyFakeKey))
	ctx := req.Context()
	if n := testing.AllocsPerRun(200, func() { _ = f.r.withSignalClient(ctx, req) }); n == 0 {
		t.Fatal("0 allocations for a kept request: the measurement sees nothing")
	}
}
