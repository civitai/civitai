package config

import "testing"

// FEED_GO_SERVE_TRPC_BATCH is off unless set, read as every boolean switch is, and is its own: it turns
// on neither image.getInfinite's batch of one (FEED_GO_INFINITE_SERVE_BATCH) nor is turned on by it.
func TestLoadServeTRPCBatch(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	c, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if c.ServeTRPCBatch {
		t.Fatal("FEED_GO_SERVE_TRPC_BATCH is on unset")
	}
	for in, want := range map[string]bool{"junk": false, "false": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_SERVE_TRPC_BATCH", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.ServeTRPCBatch != want || c.InfiniteServeBatch {
			t.Errorf("FEED_GO_SERVE_TRPC_BATCH=%q: %v (infinite batch %v), want %v", in, c.ServeTRPCBatch, c.InfiniteServeBatch, want)
		}
	}
	t.Setenv("FEED_GO_SERVE_TRPC_BATCH", "")
	t.Setenv("FEED_GO_INFINITE_SERVE_BATCH", "true")
	if c, err := Load(); err != nil || c.ServeTRPCBatch {
		t.Fatalf("FEED_GO_INFINITE_SERVE_BATCH turned on the tRPC batch (%v)", err)
	}
}
