package config

import "testing"

// FEED_GO_SEARCH_SERVE_OAUTH_KEY defaults off, is read apart from its prerequisites, and is refused at
// startup without REST_SCOPE_ENFORCE set (Validate: the key's answer follows the app's value) and
// without the principal-cache miss fill (ValidateSearchOAuthKey: the key's row is that read), each with
// its own literal message.
func TestSearchOAuthKeySwitch(t *testing.T) {
	t.Setenv("FEED_GO_SEARCH_SERVE_OAUTH_KEY", "")
	if c := LoadV1Models(); c.SearchServeOAuthKey {
		t.Fatal("FEED_GO_SEARCH_SERVE_OAUTH_KEY unset reads on, want off")
	}
	t.Setenv("FEED_GO_SEARCH_SERVE_OAUTH_KEY", "true")
	if c := LoadV1Models(); !c.SearchServeOAuthKey || c.ImagesServeOAuthKey || c.ServeOAuthKey {
		t.Fatalf("FEED_GO_SEARCH_SERVE_OAUTH_KEY=true reads search=%v images=%v models=%v, want true, false, false",
			c.SearchServeOAuthKey, c.ImagesServeOAuthKey, c.ServeOAuthKey)
	}

	//nolint:gosec // G101: startup refusal messages, not credentials
	const (
		noEnforce = "FEED_GO_SEARCH_SERVE_OAUTH_KEY is on without REST_SCOPE_ENFORCE: site search answers an OAuth key signed out or as its user as the app's REST_SCOPE_ENFORCE decides it, so set it as the app's pods have it"
		noFill    = "FEED_GO_SEARCH_SERVE_OAUTH_KEY is on without FEED_GO_BEARER_KEY_MISS_FILL: an OAuth key is never in the principal cache, so its ApiKey row is read from the primary by the miss fill that switch turns on (never in eval mode)"
	)
	for _, c := range []struct {
		name          string
		on, set, fill bool
		refusal       string // "" = starts
	}{
		{"off", false, false, false, ""},
		{"on with its prerequisites", true, true, true, ""},
		{"on without REST_SCOPE_ENFORCE", true, false, true, noEnforce},
		{"on without the miss fill", true, true, false, noFill},
	} {
		t.Run(c.name, func(t *testing.T) {
			v := V1Models{SearchServeOAuthKey: c.on, RestScopeEnforceSet: c.set, RestScopeEnforce: "enforce"}
			err := v.Validate(true)
			if err == nil {
				err = v.ValidateSearchOAuthKey(c.fill)
			}
			switch {
			case c.refusal == "" && err != nil:
				t.Errorf("%v, want it to start", err)
			case c.refusal != "" && (err == nil || err.Error() != c.refusal):
				t.Errorf("%v, want the refusal %q", err, c.refusal)
			}
		})
	}
}
