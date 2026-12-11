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
