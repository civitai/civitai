package config

import "testing"

// FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS defaults off, reads when set, and is refused at startup without
// the primary open, with its literal message.
func TestV1ImagesServeUsernameMissSwitch(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS", "")
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.V1ImagesServeUsernameMiss {
		t.Fatal("FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS unset reads as on")
	}
	if err := c.ValidateV1ImagesUsernameMiss(false); err != nil {
		t.Fatalf("off without the primary: %v, want it to start", err)
	}
	t.Setenv("FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS", "true")
	if c, err = Load(); err != nil {
		t.Fatal(err)
	}
	if !c.V1ImagesServeUsernameMiss {
		t.Fatal("FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS=true reads as off")
	}
	if err := c.ValidateV1ImagesUsernameMiss(true); err != nil {
		t.Fatalf("on with the primary: %v, want it to start", err)
	}
	const refusal = "FEED_GO_V1_IMAGES_SERVE_USERNAME_MISS is on without the primary database open: it needs FEED_GO_COMPUTE_MISSES and a FEED_GO_CACHE_WRITEBACK cache that reads the primary (DATABASE_URL)"
	if err := c.ValidateV1ImagesUsernameMiss(false); err == nil || err.Error() != refusal {
		t.Fatalf("on without the primary: %v, want %q", err, refusal)
	}
}
