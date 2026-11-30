package config

import (
	"math"
	"testing"
	"time"
)

// AUTH_SESSION_UPDATE_AGE as Node reads it: `(Number(v) || 24 * 60 * 60) * 1000` ms.
func TestSessionUpdateAgeReadsAsNodeDoes(t *testing.T) {
	cases := []struct {
		in   string
		want time.Duration
	}{
		{"", 24 * time.Hour},
		{"   ", 24 * time.Hour},
		{"0", 24 * time.Hour},
		{"abc", 24 * time.Hour},
		{"NaN", 24 * time.Hour},
		{"1_000", 24 * time.Hour}, // Number("1_000") is NaN
		{"3600", time.Hour},
		{" 3600 ", time.Hour},
		{"1.5", 1500 * time.Millisecond},
		{"3456000", 40 * 24 * time.Hour},
		{"1e3", 1000 * time.Second},
		{"-5", -5 * time.Second},
		{"Infinity", time.Duration(math.MaxInt64)},
		{"-Infinity", time.Duration(math.MinInt64)},
		{"1e300", time.Duration(math.MaxInt64)},
	}
	for _, c := range cases {
		if got := sessionUpdateAge(c.in); got != c.want {
			t.Errorf("sessionUpdateAge(%q) = %v, want %v", c.in, got, c.want)
		}
	}
}

// Load reads both variables: the switch off unless set, the age as above.
func TestLoadReadsTheSessionRollSettings(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_SESSION_ROLL_HANDBACK", "")
	t.Setenv("AUTH_SESSION_UPDATE_AGE", "")
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.SessionRollHandback || c.SessionUpdateAge != 24*time.Hour {
		t.Fatalf("defaults: handback %v, age %v; want off, 24h", c.SessionRollHandback, c.SessionUpdateAge)
	}
	t.Setenv("FEED_GO_SESSION_ROLL_HANDBACK", "true")
	t.Setenv("AUTH_SESSION_UPDATE_AGE", "7200")
	if c, err = Load(); err != nil {
		t.Fatal(err)
	}
	if !c.SessionRollHandback || c.SessionUpdateAge != 2*time.Hour {
		t.Fatalf("set: handback %v, age %v; want on, 2h", c.SessionRollHandback, c.SessionUpdateAge)
	}
}
