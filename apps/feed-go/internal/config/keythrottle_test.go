package config

import "testing"

// The throttle's limits are read as the app's intString(1).default(n) reads them: unset or empty is
// the default; ASCII digits for an integer of at least 1; anything else (a sign, a space, a fraction,
// 0) fails startup naming the variable.
func TestAppIntString(t *testing.T) {
	const k = "API_KEY_AUTH_FAILURE_IP_THRESHOLD"
	for _, tc := range []struct {
		raw     string
		want    int
		wantErr bool
	}{
		{"", 30, false},
		{"3", 3, false},
		{"0007", 7, false},
		{"0", 0, true},
		{"-3", 0, true},
		{"+3", 0, true},
		{" 3", 0, true},
		{"3.5", 0, true},
		{"x", 0, true},
	} {
		t.Setenv(k, tc.raw)
		got, err := appIntString(k, 30)
		if (err != nil) != tc.wantErr || got != tc.want {
			t.Errorf("%q: %d, %v; want %d, error %v", tc.raw, got, err, tc.want, tc.wantErr)
		}
	}
}

// FEED_GO_TRPC_CALLER_LIMIT is off (unset or empty), off, log or flag; anything else fails startup.
func TestCallerLimitMode(t *testing.T) {
	const k = "FEED_GO_TRPC_CALLER_LIMIT"
	for _, tc := range []struct {
		raw, want string
		wantErr   bool
	}{
		{"", CallerLimitOff, false},
		{"off", CallerLimitOff, false},
		{"log", CallerLimitLog, false},
		{"flag", CallerLimitFlag, false},
		{"true", "", true},
		{"1", "", true},
		{"enforce", "", true},
		{"Log", "", true},
	} {
		t.Setenv(k, tc.raw)
		got, err := callerLimitMode()
		if (err != nil) != tc.wantErr || got != tc.want {
			t.Errorf("%q: %q, %v; want %q, error %v", tc.raw, got, err, tc.want, tc.wantErr)
		}
	}
}

// The caller limit's enforce deadline is the app's TRPC_CALLER_LIMIT_ENFORCE_DEADLINE_MS: 500 ms
// unset, an integer from 1 to 1000 otherwise.
func TestCallerLimitDeadline(t *testing.T) {
	const k = "TRPC_CALLER_LIMIT_ENFORCE_DEADLINE_MS"
	for _, tc := range []struct {
		raw     string
		want    int64
		wantErr bool
	}{
		{"", 500, false},
		{"1", 1, false},
		{"1000", 1000, false},
		{"1001", 0, true},
		{"0", 0, true},
		{"x", 0, true},
	} {
		t.Setenv(k, tc.raw)
		got, err := callerLimitDeadline()
		if (err != nil) != tc.wantErr || got.Milliseconds() != tc.want {
			t.Errorf("%q: %v, %v; want %d ms, error %v", tc.raw, got, err, tc.want, tc.wantErr)
		}
	}
}
