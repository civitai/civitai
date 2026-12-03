package config

import "testing"

// FEED_GO_V1_MODELS_ID_SERVE_ORIGIN_PREFLIGHT is off unless set to a true value, turns on no other
// switch, and is refused without FEED_GO_V1_MODELS_SERVE_ORIGIN (the block-app allow-list decision it
// reads). A wiring guard: it landed with the switch, so it was never run against code without it.
func TestLoadV1ModelsIDServeOriginPreflight(t *testing.T) {
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_V1_MODELS_SERVE_ORIGIN", "")
		t.Setenv("FEED_GO_V1_MODELS_ID_SERVE_OTHER_METHODS", "")
		t.Setenv("FEED_GO_V1_MODELS_ID_SERVE_ORIGIN_PREFLIGHT", in)
		c := LoadV1Models()
		if c.IDServeOriginPreflight != want || c.ServeOrigin || c.IDServeOtherMethods {
			t.Errorf("FEED_GO_V1_MODELS_ID_SERVE_ORIGIN_PREFLIGHT=%q -> %v (origin %v, other methods %v), want %v", in, c.IDServeOriginPreflight, c.ServeOrigin, c.IDServeOtherMethods, want)
		}
	}
	const refused = "FEED_GO_V1_MODELS_ID_SERVE_ORIGIN_PREFLIGHT is on without FEED_GO_V1_MODELS_SERVE_ORIGIN: an OPTIONS /api/v1/models/[id] Origin is decided only with that switch's block-app allow-list, so it would answer nothing"
	if err := (V1Models{IDServeOriginPreflight: true}).Validate(false); err == nil || err.Error() != refused {
		t.Errorf("without the origin switch: %v, want %q", err, refused)
	}
	if err := (V1Models{IDServeOriginPreflight: true, ServeOrigin: true}).Validate(false); err != nil {
		t.Errorf("with the origin switch: %v, want nil", err)
	}
}
