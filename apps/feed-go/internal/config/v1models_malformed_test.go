package config

import "testing"

// FEED_GO_V1_MODELS_ANSWER_MALFORMED and FEED_GO_V1_MODELS_ANSWER_CURSOR are each off unless set to a
// true value, and each is its own switch. Red before the change: neither was read.
func TestLoadV1ModelsMalformedSwitches(t *testing.T) {
	names := []string{"FEED_GO_V1_MODELS_ANSWER_MALFORMED", "FEED_GO_V1_MODELS_ANSWER_CURSOR"}
	for i, name := range names {
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			for _, n := range names {
				t.Setenv(n, "")
			}
			t.Setenv(name, in)
			c := LoadV1Models()
			got := []bool{c.AnswerMalformed, c.AnswerCursor}
			for j := range names {
				if w := want && i == j; got[j] != w {
					t.Errorf("%s=%q: %s -> %v, want %v", name, in, names[j], got[j], w)
				}
			}
		}
	}
}
