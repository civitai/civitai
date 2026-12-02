package config

import (
	"os"
	"testing"
)

// FEED_GO_V1_MODELS_SERVE_OWN_LIST defaults off, reads apart from its prerequisites, and is refused at
// startup without FEED_GO_V1_MODELS_SERVE_SIGNED_IN or without REST_SCOPE_ENFORCE set at all, each with
// its own literal message. REST_SCOPE_ENFORCE reads as the app's env schema reads it: one of `off`,
// `report`, `enforce` exactly, anything else `off`.
func TestV1ModelsServeOwnListSwitch(t *testing.T) {
	t.Setenv("FEED_GO_V1_MODELS_SERVE_OWN_LIST", "")
	if LoadV1Models().ServeOwnList {
		t.Fatal("FEED_GO_V1_MODELS_SERVE_OWN_LIST unset reads as on")
	}
	t.Setenv("FEED_GO_V1_MODELS_SERVE_SIGNED_IN", "")
	t.Setenv("FEED_GO_V1_MODELS_SERVE_OWN_LIST", "true")
	if c := LoadV1Models(); !c.ServeOwnList || c.ServeSignedIn {
		t.Fatalf("FEED_GO_V1_MODELS_SERVE_OWN_LIST=true reads own-list=%v signed-in=%v, want true, false", c.ServeOwnList, c.ServeSignedIn)
	}

	t.Setenv("REST_SCOPE_ENFORCE", "x")
	if err := os.Unsetenv("REST_SCOPE_ENFORCE"); err != nil {
		t.Fatal(err)
	}
	if c := LoadV1Models(); c.RestScopeEnforceSet || c.RestScopeEnforce != "off" {
		t.Fatalf("REST_SCOPE_ENFORCE unset reads set=%v value=%q, want false, off", c.RestScopeEnforceSet, c.RestScopeEnforce)
	}
	for _, c := range []struct{ env, want string }{
		{"off", "off"},
		{"report", "report"},
		{"enforce", "enforce"},
		{"", "off"},
		{"ENFORCE", "off"},
		{" enforce", "off"},
		{"true", "off"},
	} {
		t.Setenv("REST_SCOPE_ENFORCE", c.env)
		if v := LoadV1Models(); !v.RestScopeEnforceSet || v.RestScopeEnforce != c.want {
			t.Errorf("REST_SCOPE_ENFORCE=%q reads set=%v value=%q, want true, %q", c.env, v.RestScopeEnforceSet, v.RestScopeEnforce, c.want)
		}
	}

	const noSignedIn = "FEED_GO_V1_MODELS_SERVE_OWN_LIST is on without FEED_GO_V1_MODELS_SERVE_SIGNED_IN: GET /api/v1/models answers an own list only for a viewer that switch decides"
	const noEnforce = "FEED_GO_V1_MODELS_SERVE_OWN_LIST is on without REST_SCOPE_ENFORCE: a scoped key's 401 on an own list follows the app's REST_SCOPE_ENFORCE, so set it as the app's pods have it"
	for _, c := range []struct {
		on, signedIn, enforceSet bool
		refusal                  string // "" = starts
	}{
		{false, false, false, ""},
		{true, true, true, ""},
		{true, false, true, noSignedIn},
		{true, true, false, noEnforce},
	} {
		err := V1Models{ServeOwnList: c.on, ServeSignedIn: c.signedIn, RestScopeEnforceSet: c.enforceSet}.ValidateOwnList()
		switch {
		case c.refusal == "" && err != nil:
			t.Errorf("%+v: %v, want it to start", c, err)
		case c.refusal != "" && (err == nil || err.Error() != c.refusal):
			t.Errorf("%+v: %v, want the refusal %q", c, err, c.refusal)
		}
	}
}
