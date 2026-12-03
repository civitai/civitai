package config

import "testing"

// FEED_GO_V1_MODELS_SERVE_OAUTH_KEY defaults off, reads apart from its prerequisites, and is refused at
// startup without FEED_GO_V1_MODELS_SERVE_CREDENTIAL (Validate) and without the principal-cache miss
// fill (ValidateOAuthKey), each with its own literal message.
func TestV1ModelsServeOAuthKeySwitch(t *testing.T) {
	t.Setenv("FEED_GO_V1_MODELS_SERVE_CREDENTIAL", "")
	t.Setenv("FEED_GO_V1_MODELS_SERVE_OAUTH_KEY", "")
	if LoadV1Models().ServeOAuthKey {
		t.Fatal("FEED_GO_V1_MODELS_SERVE_OAUTH_KEY unset reads as on")
	}
	t.Setenv("FEED_GO_V1_MODELS_SERVE_OAUTH_KEY", "true")
	if c := LoadV1Models(); !c.ServeOAuthKey || c.ServeCredential {
		t.Fatalf("FEED_GO_V1_MODELS_SERVE_OAUTH_KEY=true reads oauth-key=%v credential=%v, want true, false", c.ServeOAuthKey, c.ServeCredential)
	}
	//nolint:gosec // G101: a startup refusal message, not a credential
	const noCredential = "FEED_GO_V1_MODELS_SERVE_OAUTH_KEY is on without FEED_GO_V1_MODELS_SERVE_CREDENTIAL: GET /api/v1/models reads an API key only with that switch, so it would answer no OAuth key"
	const noFill = "FEED_GO_V1_MODELS_SERVE_OAUTH_KEY is on without FEED_GO_BEARER_KEY_MISS_FILL: an OAuth key is never in the principal cache, so its ApiKey row is read from the primary by the miss fill that switch turns on (never in eval mode)"
	for _, c := range []struct {
		on, credential, fill bool
		refusal              string // "" = starts
	}{
		{false, false, false, ""},
		{false, true, false, ""},
		{true, true, true, ""},
		{true, false, true, noCredential},
		{true, true, false, noFill},
	} {
		v := V1Models{ServeOAuthKey: c.on, ServeCredential: c.credential, Serve: true, FallbackURL: "http://node.invalid"}
		err := v.Validate(true)
		if err == nil {
			err = v.ValidateOAuthKey(c.fill)
		}
		switch {
		case c.refusal == "" && err != nil:
			t.Errorf("%+v: %v, want it to start", c, err)
		case c.refusal != "" && (err == nil || err.Error() != c.refusal):
			t.Errorf("%+v: %v, want the refusal %q", c, err, c.refusal)
		}
	}
}
