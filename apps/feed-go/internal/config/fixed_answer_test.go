package config

import "testing"

// The fixed-answer switches are each off unless set, and each is its own: setting one turns on no
// other (a mix-up in the env names would read one switch from another's variable).
func TestLoadFixedAnswerSwitches(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	read := func(c *Config) map[string]bool {
		return map[string]bool{
			"FEED_GO_V1_MODELS_ANSWER_METHOD":            c.V1ModelsAnswerMethod,
			"FEED_GO_V1_MODELS_ID_SERVE_METHODS":         c.V1ModelsIDServeMethods,
			"FEED_GO_V1_MODELS_ID_SERVE_BEARER_SPACE":    c.V1ModelsIDServeBearerSpace,
			"FEED_GO_V1_MODELS_ID_SERVE_BEARER_LATIN1":   c.V1ModelsIDServeBearerLatin1,
			"FEED_GO_V1_MODELS_ID_SERVE_OAUTH_KEY":       c.V1ModelsIDServeOAuthKey,
			"FEED_GO_V1_IMAGES_SERVE_METHODS":            c.V1ImagesServeMethods,
			"FEED_GO_V1_MODELS_ANSWER_AUTHED_ONLY":       c.V1ModelsAnswerAuthOnly,
			"FEED_GO_V1_MODELS_ANSWER_PAGE_LIMIT":        c.V1ModelsAnswerPageLimit,
			"FEED_GO_V1_IMAGES_ANSWER_PAGE_LIMIT":        c.V1ImagesAnswerPageLimit,
			"FEED_GO_V1_IMAGES_ANSWER_FEED_REFUSED":      c.V1ImagesAnswerFeedRefused,
			"FEED_GO_V1_IMAGES_ANSWER_CURSOR":            c.V1ImagesAnswerCursor,
			"FEED_GO_V1_IMAGES_ANSWER_META_RATE_LIMITED": c.V1ImagesAnswerMetaRateLimited,
			"FEED_GO_V1_IMAGES_SERVE_META_VIEWER":        c.V1ImagesServeMetaViewer,
			"FEED_GO_TRPC_ANSWER_ORIGIN":                 c.TRPCAnswerOrigin,
			"FEED_GO_INFINITE_SERVE_INPUT_ENVELOPE":      c.InfiniteServeInputEnvelope,
			"FEED_GO_TRPC_ANSWER_MALFORMED":              c.TRPCAnswerMalformed,
			"FEED_GO_TRPC_HANDBACK_NESTED_UNDEFINED":     c.TRPCHandBackNestedUndefined,
			"FEED_GO_INFINITE_SERVE_BATCH":               c.InfiniteServeBatch,
		}
	}
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	names := read(c)
	if len(names) != 18 {
		t.Fatalf("%d switches, want 18", len(names))
	}
	for name, on := range names {
		if on {
			t.Errorf("%s is on unset", name)
		}
	}
	for name := range names {
		for in, want := range map[string]bool{"junk": false, "false": false, "true": true, "1": true} {
			t.Setenv(name, in)
			c, err := Load()
			if err != nil {
				t.Fatal(err)
			}
			for other, on := range read(c) {
				if w := want && other == name; on != w {
					t.Errorf("%s=%q: %s = %v, want %v", name, in, other, on, w)
				}
			}
		}
		t.Setenv(name, "")
	}
}
