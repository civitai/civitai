package config

import "testing"

// FEED_GO_SEARCH_SERVE_SCOPED_KEY defaults off, is read apart from FEED_GO_SEARCH_SERVE_OAUTH_KEY, and is
// refused at startup without REST_SCOPE_ENFORCE set (Validate: the key's answer follows the app's
// value), with its own literal message. It reads nothing from the primary, so the miss fill is no
// prerequisite.
func TestSearchScopedKeySwitch(t *testing.T) {
	t.Setenv("FEED_GO_SEARCH_SERVE_SCOPED_KEY", "")
	t.Setenv("FEED_GO_SEARCH_SERVE_OAUTH_KEY", "")
	if c := LoadV1Models(); c.SearchServeScopedKey {
		t.Fatal("FEED_GO_SEARCH_SERVE_SCOPED_KEY unset reads on, want off")
	}
	t.Setenv("FEED_GO_SEARCH_SERVE_SCOPED_KEY", "true")
	if c := LoadV1Models(); !c.SearchServeScopedKey || c.SearchServeOAuthKey {
		t.Fatalf("FEED_GO_SEARCH_SERVE_SCOPED_KEY=true reads scoped=%v oauth=%v, want true, false", c.SearchServeScopedKey, c.SearchServeOAuthKey)
	}
	t.Setenv("FEED_GO_SEARCH_SERVE_SCOPED_KEY", "")
	t.Setenv("FEED_GO_SEARCH_SERVE_OAUTH_KEY", "true")
	if c := LoadV1Models(); c.SearchServeScopedKey || !c.SearchServeOAuthKey {
		t.Fatalf("FEED_GO_SEARCH_SERVE_OAUTH_KEY=true reads scoped=%v oauth=%v, want false, true", c.SearchServeScopedKey, c.SearchServeOAuthKey)
	}

	//nolint:gosec // G101: a startup refusal message, not a credential
	const noEnforce = "FEED_GO_SEARCH_SERVE_SCOPED_KEY is on without REST_SCOPE_ENFORCE: site search answers a scoped API key signed out or as its user as the app's REST_SCOPE_ENFORCE decides it, so set it as the app's pods have it"
	for _, c := range []struct {
		name    string
		on, set bool
		refusal string // "" = starts
	}{
		{"off", false, false, ""},
		{"on with REST_SCOPE_ENFORCE set", true, true, ""},
		{"on without REST_SCOPE_ENFORCE", true, false, noEnforce},
	} {
		t.Run(c.name, func(t *testing.T) {
			v := V1Models{SearchServeScopedKey: c.on, RestScopeEnforceSet: c.set, RestScopeEnforce: "enforce"}
			err := v.Validate(true)
			if err == nil {
				// No miss fill: never a prerequisite of this switch.
				err = v.ValidateSearchOAuthKey(false)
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
