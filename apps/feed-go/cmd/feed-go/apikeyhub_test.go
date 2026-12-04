package main

import (
	"reflect"
	"testing"
	"time"

	"github.com/civitai/civitai/apps/feed-go/internal/auth"
	"github.com/civitai/civitai/apps/feed-go/internal/config"
)

// What run() hands the resolver for an API key's uncached user (FEED_GO_APIKEY_SESSION_HUB_FETCH): a
// by-id hub read with the secret and hubFetchBase's base (AUTH_HUB_INTERNAL_URL, else AUTH_JWT_ISSUER)
// only with the switch on, outside eval mode, with the wall clock, the secret set and a base; nil
// otherwise.
func TestAPIKeyHubByID(t *testing.T) {
	if !reflect.DeepEqual(auth.HubByIDResults, []string{"user", "no_user", "unavailable"}) {
		t.Fatalf("HubByIDResults = %v", auth.HubByIDResults)
	}
	on := func(mut func(*config.Config)) *config.Config {
		c := &config.Config{APIKeySessionHubFetch: true, AuthInternalToken: "svc-secret-foxtrot", //nolint:gosec // G101: a test fixture, not a credential
			AuthIssuer: "https://issuer.example.test", AuthHubInternalURL: "http://hub.internal.test:3000"}
		if mut != nil {
			mut(c)
		}
		return c
	}
	b := apiKeyHubByID(on(nil))
	if b == nil || b.Base != "http://hub.internal.test:3000" || b.Token != "svc-secret-foxtrot" {
		t.Fatalf("on: %+v, want the internal URL and the secret", b)
	}
	b = apiKeyHubByID(on(func(c *config.Config) { c.AuthHubInternalURL = "" }))
	if b == nil || b.Base != "https://issuer.example.test" || b.Token != "svc-secret-foxtrot" {
		t.Fatalf("no internal URL: %+v, want the issuer", b)
	}
	for name, mut := range map[string]func(*config.Config){
		"switch off":     func(c *config.Config) { c.APIKeySessionHubFetch = false },
		"eval mode":      func(c *config.Config) { c.Eval.Mode = true },
		"a frozen clock": func(c *config.Config) { c.Eval.Now = time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC) },
		"no secret":      func(c *config.Config) { c.AuthInternalToken = "" },
		"a blank secret": func(c *config.Config) { c.AuthInternalToken = "  " },
		"no base":        func(c *config.Config) { c.AuthHubInternalURL, c.AuthIssuer = "", "" },
	} {
		if b := apiKeyHubByID(on(mut)); b != nil {
			t.Errorf("%s: %+v, want nil", name, b)
		}
	}
}
