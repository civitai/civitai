package config

import (
	"strings"
	"testing"
)

// FEED_GO_TRPC_SERVE_SINGLE_BATCH is off unless set true, its own switch (the route's does not turn it
// on), and refused at startup without FEED_GO_SERVE_MODEL_GETALL, the route that computes the batch.
func TestLoadTRPCServeSingleBatch(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	t.Setenv("FEED_GO_SERVE_MODEL_GETALL", "true")
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_TRPC_SERVE_SINGLE_BATCH", in)
		c, err := Load()
		if err != nil {
			t.Fatalf("FEED_GO_TRPC_SERVE_SINGLE_BATCH=%q: %v", in, err)
		}
		if c.TRPCServeSingleBatch != want {
			t.Errorf("FEED_GO_TRPC_SERVE_SINGLE_BATCH=%q -> %v, want %v", in, c.TRPCServeSingleBatch, want)
		}
	}
	t.Setenv("FEED_GO_SERVE_MODEL_GETALL", "")
	t.Setenv("FEED_GO_TRPC_SERVE_SINGLE_BATCH", "true")
	if _, err := Load(); err == nil || !strings.Contains(err.Error(), "FEED_GO_TRPC_SERVE_SINGLE_BATCH is on without FEED_GO_SERVE_MODEL_GETALL") {
		t.Fatalf("the switch without the route: err = %v, want the startup refusal", err)
	}
	t.Setenv("FEED_GO_TRPC_SERVE_SINGLE_BATCH", "")
	if c, err := Load(); err != nil || c.TRPCServeSingleBatch {
		t.Fatalf("both unset: TRPCServeSingleBatch=%v err=%v, want false, nil", c.TRPCServeSingleBatch, err)
	}
}
