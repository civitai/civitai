package config

import (
	"strings"
	"testing"
	"time"
)

func env(m map[string]string) func(string) string { return func(k string) string { return m[k] } }

func base() map[string]string {
	return map[string]string{
		"REDIS_URL": "redis://cache:6379", "REDIS_SYS_URL": "redis://sys:6379",
		"AUTH_JWKS_URI": "https://auth.example.test/.well-known/jwks.json", "AUTH_JWT_ISSUER": "https://auth.example.test",
	}
}

func TestDefaults(t *testing.T) {
	c, err := Load(env(base()))
	if err != nil {
		t.Fatal(err)
	}
	if c.Mode != "shadow" || c.Addr != ":8080" || c.InternalAddr != ":9090" || !c.RedisCluster || c.SysReadTimeout != time.Second ||
		c.AuthCookieMode != "shared" || !c.AuthLegacyRead || c.UpdateAgeMs != 86_400_000 || !c.OutwardTraffic ||
		c.TrackerWorkers != 16 || c.TrackerQueue != 10000 || c.ShadowWorkers != 8 || c.ComputeBudget != 2*time.Second ||
		c.JWKSRefresh != 10*time.Minute || c.JWKSMaxStaleness != 30*time.Minute || c.CacheKeyPrefix != "" {
		t.Fatalf("defaults: %+v", c)
	}
	if got := strings.Join(c.CookieNames(""), ","); got != "__Secure-civ-token,__Host-civ-token" {
		t.Fatalf("cookie names %s", got)
	}
}

func TestRequiredAndServeMode(t *testing.T) {
	for _, k := range []string{"REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		m := base()
		delete(m, k)
		if _, err := Load(env(m)); err == nil {
			t.Errorf("missing %s accepted", k)
		}
	}
	m := base()
	m["BEACON_GO_MODE"] = "write"
	if _, err := Load(env(m)); err == nil {
		t.Error("an unknown mode was accepted")
	}
	m["BEACON_GO_MODE"] = "serve"
	if _, err := Load(env(m)); err == nil {
		t.Error("serve without a fallback or tracker URL was accepted")
	}
	m["BEACON_GO_FALLBACK_URL"] = "http://node:3000"
	if _, err := Load(env(m)); err == nil {
		t.Error("serve without a tracker URL was accepted")
	}
	m["CLICKHOUSE_TRACKER_URL"] = "tracker:8080"
	if _, err := Load(env(m)); err == nil {
		t.Error("a tracker URL without a scheme was accepted")
	}
	m["CLICKHOUSE_TRACKER_URL"] = "http://tracker:8080"
	if c, err := Load(env(m)); err != nil || c.Mode != "serve" {
		t.Fatalf("serve: %v", err)
	}
}

func TestOverrides(t *testing.T) {
	m := base()
	m["AUTH_SESSION_COOKIE_MODE"] = "host"
	m["AUTH_LEGACY_READ"] = " OFF "
	m["AUTH_SESSION_UPDATE_AGE"] = "3600"
	m["CACHE_KEY_NAMESPACE"] = "dev"
	m["REDIS_CLUSTER"] = "false"
	m["CIVITAI_MODERATION_USER_ID"] = "-3"
	m["BEACON_GO_JWKS_REFRESH_MS"] = "1000"
	c, err := Load(env(m))
	if err != nil {
		t.Fatal(err)
	}
	if c.AuthCookieMode != "host" || c.AuthLegacyRead || c.UpdateAgeMs != 3_600_000 || c.CacheKeyPrefix != "dev:" ||
		c.RedisCluster || c.ModerationAccountID != 0 || c.JWKSMaxStaleness != 3*time.Second {
		t.Fatalf("%+v", c)
	}
	if got := strings.Join(c.CookieNames(""), ","); got != "__Host-civ-token" {
		t.Fatalf("cookie names %s", got)
	}
	c.AuthIssuer = "http://localhost:5173"
	if got := strings.Join(c.CookieNames(""), ","); got != "civ-token" {
		t.Fatalf("insecure cookie names %s", got)
	}
}

// Node's rules, written from session-client.ts / cookies.ts / local-origin.ts.
func TestNodeRules(t *testing.T) {
	ages := []struct {
		in   string
		want float64
	}{{"", 86_400_000}, {"abc", 86_400_000}, {"0", 86_400_000}, {" 60 ", 60_000}, {"-5", -5000}, {"1e3", 1_000_000}}
	for _, c := range ages {
		if got := UpdateAgeMs(c.in); got != c.want {
			t.Errorf("UpdateAgeMs(%q) = %v, want %v", c.in, got, c.want)
		}
	}
	reads := []struct {
		in   string
		want bool
	}{{"", true}, {"false", false}, {"FALSE", false}, {" 0 ", false}, {"off", false}, {"No", false}, {"nope", true}, {"true", true}}
	for _, c := range reads {
		if got := LegacyReadEnabled(c.in); got != c.want {
			t.Errorf("LegacyReadEnabled(%q) = %v, want %v", c.in, got, c.want)
		}
	}
	cases := []struct {
		link, optIn string
		want        bool
	}{
		{"", "", true}, {"https://civitai.example.test", "", true}, {"http://localhost:3000", "", false},
		{"http://app.localhost", "", false}, {"http://127.0.0.1", "", false}, {"http://[::1]:3000", "", false},
		{"http://localhost:3000", "true", true}, {"http://localhost:3000", "TRUE", false}, {"::bad", "", true},
	}
	for _, c := range cases {
		if got := OutwardTrafficAllowed(c.link, c.optIn); got != c.want {
			t.Errorf("OutwardTrafficAllowed(%q, %q) = %v, want %v", c.link, c.optIn, got, c.want)
		}
	}
}

// AUTH_SESSION_COOKIE_MODE_BY_SITE: a site listed host reads only the host-only slot; every other site keeps the
// global mode (shared here), and an entry with a mistyped mode leaves its site unlisted.
func TestCookieNamesPerSite(t *testing.T) {
	m := base()
	m["AUTH_SESSION_COOKIE_MODE_BY_SITE"] = "civitai.red:host, civitai.example:Host"
	c, err := Load(env(m))
	if err != nil {
		t.Fatal(err)
	}
	cases := map[string]string{
		"civitai.red":         "__Host-civ-token",
		"www.civitai.red:443": "__Host-civ-token",
		"civitai.com":         "__Secure-civ-token,__Host-civ-token",
		"civitai.example":     "__Secure-civ-token,__Host-civ-token",
		"":                    "__Secure-civ-token,__Host-civ-token",
	}
	for host, want := range cases {
		if got := strings.Join(c.CookieNames(host), ","); got != want {
			t.Errorf("CookieNames(%q) = %s, want %s", host, got, want)
		}
	}
}

// The session cookie names a request to civitai.com reads, in order, for each mode the main app's
// readSessionToken knows (packages/civitai-auth/src/cookies.ts): the mode's own slot first, the shared
// slot only while the legacy read is on, a site listed in AUTH_SESSION_COOKIE_MODE_BY_SITE in its own
// mode whatever the global env says, and the bare name on http. auth.Resolve reads the first present.
func TestCookieNamesPerMode(t *testing.T) {
	cases := []struct {
		name, issuer, mode, legacy, bySite, want string
	}{
		{"defaults", "https://auth.civitai.com", "", "", "", "__Secure-civ-token,__Host-civ-token"},
		{"shared", "https://auth.civitai.com", "shared", "", "", "__Secure-civ-token,__Host-civ-token"},
		{"host", "https://auth.civitai.com", "host", "", "", "__Host-civ-token,__Secure-civ-token"},
		{"host, legacy read garbage", "https://auth.civitai.com", "host", "garbage", "", "__Host-civ-token,__Secure-civ-token"},
		{"host, legacy read false", "https://auth.civitai.com", "host", "false", "", "__Host-civ-token"},
		{"host, legacy read off", "https://auth.civitai.com", "host", "off", "", "__Host-civ-token"},
		{"shared, legacy read no", "https://auth.civitai.com", "shared", "no", "", "__Host-civ-token"},
		{"mistyped mode is shared", "https://auth.civitai.com", "Host", "", "", "__Secure-civ-token,__Host-civ-token"},
		{"site listed shared beats host and legacy off", "https://auth.civitai.com", "host", "false", "civitai.com:shared", "__Secure-civ-token,__Host-civ-token"},
		{"site listed host beats shared", "https://auth.civitai.com", "shared", "", "civitai.com:host", "__Host-civ-token"},
		{"another site listed", "https://auth.civitai.com", "host", "", "civitai.red:shared", "__Host-civ-token,__Secure-civ-token"},
		{"http issuer", "http://localhost:3000", "host", "", "", "civ-token"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			m := base()
			m["AUTH_JWT_ISSUER"] = c.issuer
			m["AUTH_SESSION_COOKIE_MODE"] = c.mode
			m["AUTH_LEGACY_READ"] = c.legacy
			m["AUTH_SESSION_COOKIE_MODE_BY_SITE"] = c.bySite
			cfg, err := Load(env(m))
			if err != nil {
				t.Fatal(err)
			}
			if got := strings.Join(cfg.CookieNames("civitai.com"), ","); got != c.want {
				t.Errorf("CookieNames(civitai.com) = %s, want %s", got, c.want)
			}
		})
	}
}

// BEACON_GO_TRACK_BATCH_SERVE is off unless it is exactly `true` (after trimming): a typo or any other
// truthy spelling leaves /api/track/batch on the Node app.
func TestTrackBatchServeSwitch(t *testing.T) {
	cases := []struct {
		value string
		want  bool
	}{
		{"", false}, {"false", false}, {"1", false}, {"yes", false}, {"TRUE", false}, {"ture", false},
		{"true", true}, {" true ", true},
	}
	for _, c := range cases {
		m := base()
		if c.value != "" {
			m["BEACON_GO_TRACK_BATCH_SERVE"] = c.value
		}
		cfg, err := Load(env(m))
		if err != nil {
			t.Fatal(err)
		}
		if cfg.TrackBatchServe != c.want {
			t.Errorf("BEACON_GO_TRACK_BATCH_SERVE=%q: %v, want %v", c.value, cfg.TrackBatchServe, c.want)
		}
	}
}

// BEACON_GO_SESSION_HUB_FETCH reads like the other BEACON_GO_* switches (exactly `true` after trimming,
// default off); AUTH_HUB_INTERNAL_URL is the Node app's variable, read as given.
func TestSessionHubFetchSwitch(t *testing.T) {
	for _, c := range []struct {
		value string
		want  bool
	}{{"", false}, {"false", false}, {"1", false}, {"TRUE", false}, {"true", true}, {" true ", true}} {
		value, want := c.value, c.want
		m := base()
		m["BEACON_GO_SESSION_HUB_FETCH"] = value
		cfg, err := Load(env(m))
		if err != nil {
			t.Fatal(err)
		}
		if cfg.SessionHubFetch != want {
			t.Errorf("BEACON_GO_SESSION_HUB_FETCH=%q: %v, want %v", value, cfg.SessionHubFetch, want)
		}
	}
	m := base()
	m["AUTH_HUB_INTERNAL_URL"] = "http://hub-internal.example.test:3000"
	cfg, err := Load(env(m))
	if err != nil {
		t.Fatal(err)
	}
	if cfg.AuthHubInternalURL != "http://hub-internal.example.test:3000" {
		t.Fatalf("AuthHubInternalURL = %q", cfg.AuthHubInternalURL)
	}
}

// The two sink switches read like the route's (exactly `true`), default off, and serve only with the
// route on; each requires what it writes through in serve mode, and is not checked in shadow mode.
func TestTrackBatchSinkSwitches(t *testing.T) {
	for _, c := range []struct {
		route, imp, feed, rows      string
		wantImp, wantFeed, wantRows bool
	}{
		{"", "", "", "", false, false, false},
		{"true", "", "", "", false, false, false},
		{"true", "true", "", "", true, false, false},
		{"true", "", "true", "", false, true, false},
		{"true", "TRUE", "1", "", false, false, false},
		{"", "true", "true", "true", false, false, false},
		{"true", " true ", " true ", "", true, true, false},
		{"true", "", "true", "true", false, true, true},
		{"true", "", "true", " true ", false, true, true},
		{"true", "", "true", "TRUE", false, true, false},
		// Rows need the feed sink: on without it they stay off (serve mode refuses to start).
		{"true", "", "", "true", false, false, false},
		{"", "", "true", "true", false, false, false},
	} {
		m := base()
		m["BEACON_GO_TRACK_BATCH_SERVE"] = c.route
		m["BEACON_GO_TRACK_BATCH_SERVE_IMPRESSIONS"] = c.imp
		m["BEACON_GO_TRACK_BATCH_SERVE_FEED"] = c.feed
		m["BEACON_GO_TRACK_BATCH_SERVE_FEED_ROWS"] = c.rows
		cfg, err := Load(env(m))
		if err != nil {
			t.Fatal(err)
		}
		if imp, feed, rows, signedIn := cfg.ServeSinks(); imp != c.wantImp || feed != c.wantFeed || rows != c.wantRows || signedIn {
			t.Errorf("route %q impressions %q feed %q rows %q: %v %v %v %v, want %v %v %v false", c.route, c.imp, c.feed, c.rows, imp, feed, rows, signedIn, c.wantImp, c.wantFeed, c.wantRows)
		}
	}
	// Default off: unset is off.
	if cfg, err := Load(env(base())); err != nil || cfg.TrackBatchServeFeedRows {
		t.Fatalf("default: %v %v", err, cfg.TrackBatchServeFeedRows)
	}
	serve := func(extra map[string]string) error {
		m := base()
		m["BEACON_GO_MODE"] = "serve"
		m["BEACON_GO_FALLBACK_URL"] = "http://node.example.test"
		m["CLICKHOUSE_TRACKER_URL"] = "http://tracker.example.test"
		m["BEACON_GO_TRACK_BATCH_SERVE"] = "true"
		for k, v := range extra {
			m[k] = v
		}
		_, err := Load(env(m))
		return err
	}
	if err := serve(nil); err != nil {
		t.Fatalf("route alone: %v", err)
	}
	for name, c := range map[string]struct {
		extra map[string]string
		ok    bool
	}{
		"impressions without ClickHouse":  {map[string]string{"BEACON_GO_TRACK_BATCH_SERVE_IMPRESSIONS": "true"}, false},
		"impressions without a username":  {map[string]string{"BEACON_GO_TRACK_BATCH_SERVE_IMPRESSIONS": "true", "CLICKHOUSE_HOST": "http://ch.example.test:8123"}, false},
		"impressions, host not a URL":     {map[string]string{"BEACON_GO_TRACK_BATCH_SERVE_IMPRESSIONS": "true", "CLICKHOUSE_HOST": "ch:8123", "CLICKHOUSE_USERNAME": "u"}, false},
		"impressions configured":          {map[string]string{"BEACON_GO_TRACK_BATCH_SERVE_IMPRESSIONS": "true", "CLICKHOUSE_HOST": "http://ch.example.test:8123", "CLICKHOUSE_USERNAME": "u"}, true},
		"feed without Flipt":              {map[string]string{"BEACON_GO_TRACK_BATCH_SERVE_FEED": "true"}, false},
		"feed, Flipt not a URL":           {map[string]string{"BEACON_GO_TRACK_BATCH_SERVE_FEED": "true", "FLIPT_URL": "flipt"}, false},
		"feed configured":                 {map[string]string{"BEACON_GO_TRACK_BATCH_SERVE_FEED": "true", "FLIPT_URL": "http://flipt.example.test"}, true},
		"sinks on, route off":             {map[string]string{"BEACON_GO_TRACK_BATCH_SERVE": "", "BEACON_GO_TRACK_BATCH_SERVE_IMPRESSIONS": "true", "BEACON_GO_TRACK_BATCH_SERVE_FEED": "true", "BEACON_GO_TRACK_BATCH_SERVE_FEED_ROWS": "true"}, true},
		"feed rows without the feed sink": {map[string]string{"BEACON_GO_TRACK_BATCH_SERVE_FEED_ROWS": "true", "CLICKHOUSE_HOST": "http://ch.example.test:8123", "CLICKHOUSE_USERNAME": "u"}, false},
		"feed rows without ClickHouse":    {map[string]string{"BEACON_GO_TRACK_BATCH_SERVE_FEED": "true", "FLIPT_URL": "http://flipt.example.test", "BEACON_GO_TRACK_BATCH_SERVE_FEED_ROWS": "true"}, false},
		"feed rows configured":            {map[string]string{"BEACON_GO_TRACK_BATCH_SERVE_FEED": "true", "FLIPT_URL": "http://flipt.example.test", "BEACON_GO_TRACK_BATCH_SERVE_FEED_ROWS": "true", "CLICKHOUSE_HOST": "http://ch.example.test:8123", "CLICKHOUSE_USERNAME": "u"}, true},
	} {
		if err := serve(c.extra); (err == nil) != c.ok {
			t.Errorf("%s: err %v", name, err)
		}
	}
	// Shadow mode checks none of it.
	m := base()
	m["BEACON_GO_TRACK_BATCH_SERVE_IMPRESSIONS"] = "true"
	m["BEACON_GO_TRACK_BATCH_SERVE_FEED"] = "true"
	cfg, err := Load(env(m))
	if err != nil || cfg.ClickHouseWorkers != 8 || cfg.ClickHouseQueue != 2000 {
		t.Fatalf("shadow: %v %+v", err, cfg)
	}
}

// BEACON_GO_PING_SERVE_ROLL_DUE reads like the other serve switches: exactly `true` (surrounding
// whitespace ignored) is on, anything else, unset included, is off.
func TestPingServeRollDueSwitch(t *testing.T) {
	for _, c := range []struct {
		value string
		want  bool
	}{
		{"", false},
		{"true", true},
		{" true ", true},
		{"TRUE", false},
		{"1", false},
		{"yes", false},
		{"false", false},
	} {
		m := base()
		if c.value != "" {
			m["BEACON_GO_PING_SERVE_ROLL_DUE"] = c.value
		}
		cfg, err := Load(env(m))
		if err != nil {
			t.Fatal(err)
		}
		if cfg.PingServeRollDue != c.want {
			t.Errorf("BEACON_GO_PING_SERVE_ROLL_DUE=%q: %v, want %v", c.value, cfg.PingServeRollDue, c.want)
		}
	}
}

// BEACON_GO_TRACK_BATCH_FEED_HOT_LEAD: exactly `true` is on (off by default), in either mode, and on
// it needs FLIPT_URL in either mode; FLIPT_DEPLOYMENT_ID is read as given.
func TestTrackBatchFeedHotLeadSwitch(t *testing.T) {
	cfg, err := Load(env(base()))
	if err != nil || cfg.TrackBatchFeedHotLead || cfg.FliptDeploymentID != "" {
		t.Fatalf("default: %v %v %q", err, cfg.TrackBatchFeedHotLead, cfg.FliptDeploymentID)
	}
	for _, mode := range []string{"shadow", "serve"} {
		for _, c := range []struct {
			value, flipt string
			want, ok     bool
		}{
			{"true", "http://flipt.example.test", true, true},
			{" true ", "http://flipt.example.test", true, true},
			{"TRUE", "http://flipt.example.test", false, true},
			{"1", "", false, true},
			{"true", "", false, false},
		} {
			m := base()
			m["BEACON_GO_MODE"] = mode
			m["BEACON_GO_FALLBACK_URL"] = "http://node.example.test"
			m["CLICKHOUSE_TRACKER_URL"] = "http://tracker.example.test"
			m["BEACON_GO_TRACK_BATCH_FEED_HOT_LEAD"] = c.value
			m["FLIPT_URL"] = c.flipt
			m["FLIPT_DEPLOYMENT_ID"] = "dep-example"
			cfg, err := Load(env(m))
			if (err == nil) != c.ok {
				t.Errorf("%s %q flipt %q: err %v", mode, c.value, c.flipt, err)
				continue
			}
			if err == nil && (cfg.TrackBatchFeedHotLead != c.want || cfg.FliptDeploymentID != "dep-example") {
				t.Errorf("%s %q: on %v deployment %q, want %v", mode, c.value, cfg.TrackBatchFeedHotLead, cfg.FliptDeploymentID, c.want)
			}
		}
	}
}

// BEACON_GO_TRACK_BATCH_SERVE_FEED_ROWS_SIGNED_IN: exactly `true` is on (off by default). It is the
// only switch that makes serve mode write a signed-in viewer's feed rows: BEACON_GO_TRACK_BATCH_FEED_HOT_LEAD
// alone evaluates (for the shadow comparison) and never adds the sink. Serve mode refuses it without
// BEACON_GO_TRACK_BATCH_SERVE_FEED_ROWS or BEACON_GO_TRACK_BATCH_FEED_HOT_LEAD; shadow mode never
// writes, so it checks neither.
func TestTrackBatchServeFeedRowsSignedInSwitch(t *testing.T) {
	cfg, err := Load(env(base()))
	if err != nil || cfg.TrackBatchServeFeedRowsSignedIn {
		t.Fatalf("default: %v %v", err, cfg.TrackBatchServeFeedRowsSignedIn)
	}
	if _, _, _, signedIn := cfg.ServeSinks(); signedIn {
		t.Fatal("default: signed-in feed rows served")
	}
	load := func(mode, rows, hotLead, signedIn string) (*Config, error) {
		m := base()
		m["BEACON_GO_MODE"] = mode
		m["BEACON_GO_FALLBACK_URL"] = "http://node.example.test"
		m["CLICKHOUSE_TRACKER_URL"] = "http://tracker.example.test"
		m["BEACON_GO_TRACK_BATCH_SERVE"] = "true"
		m["BEACON_GO_TRACK_BATCH_SERVE_FEED"] = "true"
		m["FLIPT_URL"] = "http://flipt.example.test"
		m["FLIPT_DEPLOYMENT_ID"] = "dep-example"
		m["CLICKHOUSE_HOST"] = "http://ch.example.test:8123"
		m["CLICKHOUSE_USERNAME"] = "u"
		m["BEACON_GO_TRACK_BATCH_SERVE_FEED_ROWS"] = rows
		m["BEACON_GO_TRACK_BATCH_FEED_HOT_LEAD"] = hotLead
		m["BEACON_GO_TRACK_BATCH_SERVE_FEED_ROWS_SIGNED_IN"] = signedIn
		return Load(env(m))
	}
	for _, c := range []struct {
		mode, rows, hotLead, signedIn string
		ok                            bool
		wantRows, wantHotLead         bool
		wantSignedIn                  bool // ServeSinks' fourth value
	}{
		// Every combination of the three in serve mode.
		{"serve", "", "", "", true, false, false, false},
		{"serve", "true", "", "", true, true, false, false},
		{"serve", "", "true", "", true, false, true, false},
		// The evaluation with the rows sink: still no signed-in rows served (the F1 split).
		{"serve", "true", "true", "", true, true, true, false},
		{"serve", "", "", "true", false, false, false, false},
		{"serve", "true", "", "true", false, false, false, false},
		{"serve", "", "true", "true", false, false, false, false},
		{"serve", "true", "true", "true", true, true, true, true},
		{"serve", "true", "true", " true ", true, true, true, true},
		{"serve", "true", "true", "TRUE", true, true, true, false},
		{"serve", "true", "true", "1", true, true, true, false},
		// Shadow mode: never refused, never served (ServeSinks is only read in serve mode, and holds
		// the same answer from the switches alone).
		{"shadow", "", "", "true", true, false, false, false},
		{"shadow", "true", "", "true", true, true, false, false},
		{"shadow", "", "true", "true", true, false, true, false},
	} {
		cfg, err := load(c.mode, c.rows, c.hotLead, c.signedIn)
		name := c.mode + " rows=" + c.rows + " hotLead=" + c.hotLead + " signedIn=" + c.signedIn
		if (err == nil) != c.ok {
			t.Errorf("%s: err %v, want ok %v", name, err, c.ok)
			continue
		}
		if err != nil {
			if !strings.Contains(err.Error(), "BEACON_GO_TRACK_BATCH_SERVE_FEED_ROWS_SIGNED_IN requires") {
				t.Errorf("%s: refused for another reason: %v", name, err)
			}
			continue
		}
		_, _, rows, signedIn := cfg.ServeSinks()
		if rows != c.wantRows || cfg.TrackBatchFeedHotLead != c.wantHotLead || signedIn != c.wantSignedIn {
			t.Errorf("%s: rows %v hotLead %v signedIn %v, want %v %v %v", name, rows, cfg.TrackBatchFeedHotLead, signedIn, c.wantRows, c.wantHotLead, c.wantSignedIn)
		}
	}
	// The route off: the signed-in switch, like the others, is not checked (nothing is served).
	m := base()
	m["BEACON_GO_MODE"] = "serve"
	m["BEACON_GO_FALLBACK_URL"] = "http://node.example.test"
	m["CLICKHOUSE_TRACKER_URL"] = "http://tracker.example.test"
	m["BEACON_GO_TRACK_BATCH_SERVE_FEED_ROWS_SIGNED_IN"] = "true"
	if cfg, err := Load(env(m)); err != nil {
		t.Fatalf("route off: %v", err)
	} else if _, _, _, signedIn := cfg.ServeSinks(); signedIn {
		t.Fatal("route off: signed-in feed rows served")
	}
	// Each refusal names its own missing switch.
	for want, c := range map[string][2]string{
		"requires BEACON_GO_TRACK_BATCH_SERVE_FEED_ROWS": {"", "true"},
		"requires BEACON_GO_TRACK_BATCH_FEED_HOT_LEAD":   {"true", ""},
	} {
		if _, err := load("serve", c[0], c[1], "true"); err == nil || !strings.HasSuffix(err.Error(), want) {
			t.Errorf("rows=%q hotLead=%q: err %v, want ...%s", c[0], c[1], err, want)
		}
	}
}
