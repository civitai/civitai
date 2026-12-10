package config

import "testing"

// FEED_GO_V1_MODELS_SERVE_PRICE, _SERVE_DOWNLOADABLE and _SERVE_DESCRIPTION_OWNER are each off unless
// set to a true value, and each is its own switch.
func TestLoadV1ModelsPortShapeSwitches(t *testing.T) {
	names := []string{"FEED_GO_V1_MODELS_SERVE_PRICE", "FEED_GO_V1_MODELS_SERVE_DOWNLOADABLE",
		"FEED_GO_V1_MODELS_SERVE_DESCRIPTION_OWNER"}
	for i, name := range names {
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			for _, n := range names {
				t.Setenv(n, "")
			}
			t.Setenv(name, in)
			c := LoadV1Models()
			got := []bool{c.ServePrice, c.ServeDownloadable, c.ServeDescriptionOwner}
			for j := range names {
				if w := want && i == j; got[j] != w {
					t.Errorf("%s=%q: %s -> %v, want %v", name, in, names[j], got[j], w)
				}
			}
		}
	}
}
