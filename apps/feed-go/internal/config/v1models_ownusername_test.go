package config

import "testing"

// FEED_GO_V1_MODELS_SERVE_OWN_USERNAME defaults off, reads apart from its prerequisite, and is refused
// at startup without FEED_GO_V1_MODELS_SERVE_SIGNED_IN, with its own literal message.
func TestV1ModelsServeOwnUsernameSwitch(t *testing.T) {
	t.Setenv("FEED_GO_V1_MODELS_SERVE_SIGNED_IN", "")
	t.Setenv("FEED_GO_V1_MODELS_SERVE_OWN_USERNAME", "")
	if LoadV1Models().ServeOwnUsername {
		t.Fatal("FEED_GO_V1_MODELS_SERVE_OWN_USERNAME unset reads as on")
	}
	t.Setenv("FEED_GO_V1_MODELS_SERVE_OWN_USERNAME", "true")
	if c := LoadV1Models(); !c.ServeOwnUsername || c.ServeSignedIn {
		t.Fatalf("FEED_GO_V1_MODELS_SERVE_OWN_USERNAME=true reads own-username=%v signed-in=%v, want true, false", c.ServeOwnUsername, c.ServeSignedIn)
	}
	const noSignedIn = "FEED_GO_V1_MODELS_SERVE_OWN_USERNAME is on without FEED_GO_V1_MODELS_SERVE_SIGNED_IN: GET /api/v1/models answers a viewer only with that switch, so it would answer no own username filter"
	for _, c := range []struct {
		on, signedIn bool
		refusal      string // "" = starts
	}{
		{false, false, ""},
		{false, true, ""},
		{true, true, ""},
		{true, false, noSignedIn},
	} {
		v := V1Models{ServeOwnUsername: c.on, ServeSignedIn: c.signedIn, ServeSessionAnon: true, Serve: true, FallbackURL: "http://node.invalid"}
		err := v.Validate(true)
		switch {
		case c.refusal == "" && err != nil:
			t.Errorf("%+v: %v, want it to start", c, err)
		case c.refusal != "" && (err == nil || err.Error() != c.refusal):
			t.Errorf("%+v: %v, want the refusal %q", c, err, c.refusal)
		}
	}
}
