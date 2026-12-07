package config

import "testing"

// FEED_GO_V1_IMAGES_SERVE_KEY_NONE, _KEY_SCOPE and _OAUTH_KEY default off, read apart from their
// prerequisites, and are refused at startup without FEED_GO_V1_IMAGES_SERVE_BEARER (each), without
// REST_SCOPE_ENFORCE set (_KEY_SCOPE: Validate) and without the principal-cache miss fill (_OAUTH_KEY:
// ValidateImagesOAuthKey), each with its own literal message.
func TestV1ImagesKeyPortSwitches(t *testing.T) {
	for _, name := range []string{"FEED_GO_V1_IMAGES_SERVE_KEY_NONE", "FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE", "FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY", "FEED_GO_V1_IMAGES_SERVE_BEARER"} {
		t.Setenv(name, "")
	}
	if c := LoadV1Models(); c.ImagesServeKeyNone || c.ImagesServeKeyScope || c.ImagesServeOAuthKey {
		t.Fatalf("unset reads key-none=%v key-scope=%v oauth=%v, want all off", c.ImagesServeKeyNone, c.ImagesServeKeyScope, c.ImagesServeOAuthKey)
	}
	for _, c := range []struct {
		name string
		read func(V1Models) bool
	}{
		{"FEED_GO_V1_IMAGES_SERVE_KEY_NONE", func(v V1Models) bool { return v.ImagesServeKeyNone }},
		{"FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE", func(v V1Models) bool { return v.ImagesServeKeyScope }},
		{"FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY", func(v V1Models) bool { return v.ImagesServeOAuthKey }},
	} {
		t.Setenv(c.name, "true")
		if v := LoadV1Models(); !c.read(v) || v.ImagesServeBearer {
			t.Fatalf("%s=true reads %v (serve-bearer %v), want true, false", c.name, c.read(v), v.ImagesServeBearer)
		}
		t.Setenv(c.name, "")
	}

	//nolint:gosec // G101: startup refusal messages, not credentials
	const (
		noBearerNone  = "FEED_GO_V1_IMAGES_SERVE_KEY_NONE is on without FEED_GO_V1_IMAGES_SERVE_BEARER: GET /api/v1/images decides an API credential only with that switch, so it would decide none"
		noBearerScope = "FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE is on without FEED_GO_V1_IMAGES_SERVE_BEARER: GET /api/v1/images decides an API credential only with that switch, so it would decide none"
		noBearerOAuth = "FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY is on without FEED_GO_V1_IMAGES_SERVE_BEARER: GET /api/v1/images decides an API credential only with that switch, so it would decide none"
		noEnforce     = "FEED_GO_V1_IMAGES_SERVE_KEY_SCOPE is on without REST_SCOPE_ENFORCE: a key short of the images route's scope is answered as the app's REST_SCOPE_ENFORCE decides it, so set it as the app's pods have it"
		noFill        = "FEED_GO_V1_IMAGES_SERVE_OAUTH_KEY is on without FEED_GO_BEARER_KEY_MISS_FILL: an OAuth key is never in the principal cache, so its ApiKey row is read from the primary by the miss fill that switch turns on (never in eval mode)"
	)
	for _, c := range []struct {
		name                                  string
		none, scope, oauth, bearer, set, fill bool
		refusal                               string // "" = starts
	}{
		{"all off", false, false, false, false, false, false, ""},
		{"all on with their prerequisites", true, true, true, true, true, true, ""},
		{"key-none without serve-bearer", true, false, false, false, true, true, noBearerNone},
		{"key-scope without serve-bearer", false, true, false, false, true, true, noBearerScope},
		{"oauth without serve-bearer", false, false, true, false, true, true, noBearerOAuth},
		{"key-scope without REST_SCOPE_ENFORCE", false, true, false, true, false, true, noEnforce},
		{"oauth without the miss fill", false, false, true, true, true, false, noFill},
		{"key-none needs neither REST_SCOPE_ENFORCE nor the fill", true, false, false, true, false, false, ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			v := V1Models{
				ImagesServeKeyNone: c.none, ImagesServeKeyScope: c.scope, ImagesServeOAuthKey: c.oauth,
				ImagesServeBearer: c.bearer, ServeImages: true, ImagesFallbackURL: "http://node.invalid",
				RestScopeEnforceSet: c.set, RestScopeEnforce: "report",
			}
			err := v.Validate(true)
			if err == nil {
				err = v.ValidateImagesOAuthKey(c.fill)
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
