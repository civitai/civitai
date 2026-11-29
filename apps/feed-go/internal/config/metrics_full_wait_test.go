package config

import "testing"

// FEED_GO_AS_POSTS_METRICS_FULL_WAIT is off unless set, and FEED_GO_METRICS_FULL_WAIT_MAX is read only
// with it on: unset, zero, negative or junk is 4, any positive value as given.
//
// Fails on the pre-change code (neither field exists); on the switch defaulting on; on the bound read
// while the switch is off, or its default changed.
func TestLoadAsPostsMetricsFullWait(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for _, c := range []struct {
		on, max string
		wantOn  bool
		wantMax int
	}{
		{"", "", false, 0},
		{"", "9", false, 0},
		{"false", "9", false, 0},
		{"junk", "9", false, 0},
		{"true", "", true, 4},
		{"1", "0", true, 4},
		{"true", "-3", true, 4},
		{"true", "x", true, 4},
		{"true", "9", true, 9},
		{"yes", "1", true, 1},
	} {
		t.Setenv("FEED_GO_AS_POSTS_METRICS_FULL_WAIT", c.on)
		t.Setenv("FEED_GO_METRICS_FULL_WAIT_MAX", c.max)
		cfg, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if cfg.AsPostsMetricsFullWait != c.wantOn || cfg.MetricsFullWaitMax != c.wantMax {
			t.Errorf("FULL_WAIT=%q MAX=%q: on %v max %d, want %v %d", c.on, c.max,
				cfg.AsPostsMetricsFullWait, cfg.MetricsFullWaitMax, c.wantOn, c.wantMax)
		}
	}
}
