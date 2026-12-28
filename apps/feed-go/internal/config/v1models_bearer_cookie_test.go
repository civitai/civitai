package config

import "testing"

// FEED_GO_V1_MODELS_SERVE_BEARER_WITH_COOKIE is off unless set to a true value, touches no other list
// switch, and is refused without FEED_GO_V1_MODELS_SERVE_CREDENTIAL.
func TestLoadV1ModelsBearerWithCookie(t *testing.T) {
	const name = "FEED_GO_V1_MODELS_SERVE_BEARER_WITH_COOKIE"
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv(name, in)
		c := LoadV1Models()
		if c.ServeBearerWithCookie != want {
			t.Errorf("%s=%q -> %v, want %v", name, in, c.ServeBearerWithCookie, want)
		}
		if c.ServeKeyNone || c.ServeKeyProvider || c.ServeCredential || c.ServeSessionAnon {
			t.Errorf("%s=%q turned another list switch on: %+v", name, in, c)
		}
	}
	c := V1Models{Serve: true, FallbackURL: "http://node.example.test", ServeBearerWithCookie: true}
	const refused = "FEED_GO_V1_MODELS_SERVE_BEARER_WITH_COOKIE is on without FEED_GO_V1_MODELS_SERVE_CREDENTIAL: GET /api/v1/models reads an API key only with that switch, so it would answer no key sent with a session cookie"
	if err := c.Validate(true); err == nil || err.Error() != refused {
		t.Errorf("without the credential switch: %v, want %q", err, refused)
	}
	c.ServeCredential = true
	if err := c.Validate(true); err != nil {
		t.Errorf("with the credential switch: %v", err)
	}
}
