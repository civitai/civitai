package config

import "testing"

// FEED_GO_V1_MODELS_ID_ORIGIN_IPV4 is off unless set to a true value, and is refused without
// FEED_GO_V1_MODELS_SERVE_ORIGIN. Red before the change: it was not read.
func TestLoadV1ModelsOriginIPv4(t *testing.T) {
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_V1_MODELS_ID_ORIGIN_IPV4", in)
		if got := LoadV1Models().OriginIPv4; got != want {
			t.Errorf("FEED_GO_V1_MODELS_ID_ORIGIN_IPV4=%q -> %v, want %v", in, got, want)
		}
	}
	const refused = "FEED_GO_V1_MODELS_ID_ORIGIN_IPV4 is on without FEED_GO_V1_MODELS_SERVE_ORIGIN: GET /api/v1/models/[id] decides an Origin only with that switch, so it would decide no IPv4 origin"
	if err := (V1Models{OriginIPv4: true}).Validate(false); err == nil || err.Error() != refused {
		t.Errorf("without SERVE_ORIGIN: %v, want %q", err, refused)
	}
}
