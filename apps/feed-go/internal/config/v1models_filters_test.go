package config

import "testing"

// FEED_GO_V1_MODELS_SERVE_FILTERS, _SERVE_AVAILABILITY, _SERVE_USER and _SERVE_TAGNAME are each off
// unless set to a true value, and each is its own switch. Red before the change: none was read
// (_SERVE_TAGNAME was added later, the same way).
func TestLoadV1ModelsFilterSwitches(t *testing.T) {
	names := []string{"FEED_GO_V1_MODELS_SERVE_FILTERS", "FEED_GO_V1_MODELS_SERVE_AVAILABILITY", "FEED_GO_V1_MODELS_SERVE_USER",
		"FEED_GO_V1_MODELS_SERVE_TAGNAME"}
	for i, name := range names {
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			for _, n := range names {
				t.Setenv(n, "")
			}
			t.Setenv(name, in)
			c := LoadV1Models()
			got := []bool{c.ServeFilters, c.ServeAvailability, c.ServeUser, c.ServeTagname}
			for j := range names {
				if w := want && i == j; got[j] != w {
					t.Errorf("%s=%q: %s -> %v, want %v", name, in, names[j], got[j], w)
				}
			}
		}
	}
}
