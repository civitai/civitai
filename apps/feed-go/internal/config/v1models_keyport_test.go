package config

import "testing"

// FEED_GO_V1_MODELS_SERVE_KEY_PROVIDER, _SERVE_KEY_NONE and _SERVE_TAG_UNICODE are each off unless set
// to a true value, each its own switch; the provider port is refused without
// FEED_GO_V1_MODELS_SERVE_CREDENTIAL. Red before the change: none was read.
func TestLoadV1ModelsKeyPortSwitches(t *testing.T) {
	names := []string{"FEED_GO_V1_MODELS_SERVE_KEY_PROVIDER", "FEED_GO_V1_MODELS_SERVE_KEY_NONE", "FEED_GO_V1_MODELS_SERVE_TAG_UNICODE"}
	for i, name := range names {
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			for _, n := range names {
				t.Setenv(n, "")
			}
			t.Setenv(name, in)
			c := LoadV1Models()
			got := []bool{c.ServeKeyProvider, c.ServeKeyNone, c.ServeTagUnicode}
			for j := range names {
				if w := want && i == j; got[j] != w {
					t.Errorf("%s=%q: %s -> %v, want %v", name, in, names[j], got[j], w)
				}
			}
		}
	}
	c := V1Models{Serve: true, FallbackURL: "http://node.example.test", ServeKeyProvider: true}
	const refused = "FEED_GO_V1_MODELS_SERVE_KEY_PROVIDER is on without FEED_GO_V1_MODELS_SERVE_CREDENTIAL: GET /api/v1/models reads an API key only with that switch, so it would answer no provider token"
	if err := c.Validate(true); err == nil || err.Error() != refused {
		t.Errorf("provider without the credential switch: %v, want %q", err, refused)
	}
	c.ServeCredential = true
	if err := c.Validate(true); err != nil {
		t.Errorf("provider with the credential switch: %v", err)
	}
}
