package config

import "testing"

// FEED_GO_V1_MODELS_SERVE_QUERY_UTF8 is off unless set to a true value, turns on no other switch, and
// is refused without FEED_GO_V1_MODELS_SERVE_QUERY_ENCODING (it reads only that switch's lenient
// decoding). A wiring guard: it landed with the switch, so it was never run against code without it.
func TestLoadV1ModelsServeQueryUTF8(t *testing.T) {
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_V1_MODELS_SERVE_QUERY_ENCODING", "")
		t.Setenv("FEED_GO_V1_MODELS_SERVE_QUERY_UTF8", in)
		c := LoadV1Models()
		if c.ServeQueryUTF8 != want || c.ServeQueryEncoding {
			t.Errorf("FEED_GO_V1_MODELS_SERVE_QUERY_UTF8=%q -> %v (encoding %v), want %v (encoding false)", in, c.ServeQueryUTF8, c.ServeQueryEncoding, want)
		}
	}
	const refused = "FEED_GO_V1_MODELS_SERVE_QUERY_UTF8 is on without FEED_GO_V1_MODELS_SERVE_QUERY_ENCODING: GET /api/v1/models reads invalid UTF-8 as the app does only on the lenient decoding that switch turns on, so it would decide nothing"
	if err := (V1Models{ServeQueryUTF8: true}).Validate(false); err == nil || err.Error() != refused {
		t.Errorf("without the encoding switch: %v, want %q", err, refused)
	}
	if err := (V1Models{ServeQueryUTF8: true, ServeQueryEncoding: true}).Validate(false); err != nil {
		t.Errorf("with the encoding switch: %v, want nil", err)
	}
}
