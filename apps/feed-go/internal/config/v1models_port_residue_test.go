package config

import "testing"

// FEED_GO_V1_MODELS_SERVE_BASE_MODELS_EMPTY, _SERVE_FOLLOWED_SIGNED_OUT, _SERVE_FROM_PLATFORM and
// _ANSWER_KEY_OWN_LIST_NO_SESSION are each off unless set to a true value, and each is its own switch.
func TestLoadV1ModelsResidueSwitches(t *testing.T) {
	names := []string{"FEED_GO_V1_MODELS_SERVE_BASE_MODELS_EMPTY", "FEED_GO_V1_MODELS_SERVE_FOLLOWED_SIGNED_OUT",
		"FEED_GO_V1_MODELS_SERVE_FROM_PLATFORM", "FEED_GO_V1_MODELS_ANSWER_KEY_OWN_LIST_NO_SESSION"}
	for i, name := range names {
		for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
			for _, n := range names {
				t.Setenv(n, "")
			}
			t.Setenv(name, in)
			c := LoadV1Models()
			got := []bool{c.ServeBaseModelsEmpty, c.ServeFollowedSignedOut, c.ServeFromPlatform, c.AnswerKeyOwnListNoSession}
			for j := range names {
				if w := want && i == j; got[j] != w {
					t.Errorf("%s=%q: %s -> %v, want %v", name, in, names[j], got[j], w)
				}
			}
		}
	}
}
