package config

import "testing"

// FEED_GO_V1_MODELS_ID_ORIGIN_HOSTS is off unless set to a true value, and is refused without
// FEED_GO_V1_MODELS_SERVE_ORIGIN. Red before the change: it was not read.
func TestLoadV1ModelsOriginHosts(t *testing.T) {
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_V1_MODELS_ID_ORIGIN_HOSTS", in)
		if got := LoadV1Models().OriginHosts; got != want {
			t.Errorf("FEED_GO_V1_MODELS_ID_ORIGIN_HOSTS=%q -> %v, want %v", in, got, want)
		}
	}
	const refused = "FEED_GO_V1_MODELS_ID_ORIGIN_HOSTS is on without FEED_GO_V1_MODELS_SERVE_ORIGIN: GET /api/v1/models/[id] decides an Origin only with that switch, so it would decide no origin host"
	if err := (V1Models{OriginHosts: true}).Validate(false); err == nil || err.Error() != refused {
		t.Errorf("without SERVE_ORIGIN: %v, want %q", err, refused)
	}
}
