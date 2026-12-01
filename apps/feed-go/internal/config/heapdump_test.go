package config

import (
	"strings"
	"testing"
)

// FEED_GO_HEAP_DUMP defaults off; FEED_GO_HEAP_DUMP_THRESHOLD_MIB defaults to 250 and, with the switch
// on, refuses a value that is not a positive integer.
func TestLoadHeapDump(t *testing.T) {
	for _, k := range []string{"DATAPACKET_DATABASE_RO_URL", "REDIS_URL", "REDIS_SYS_URL", "AUTH_JWKS_URI", "AUTH_JWT_ISSUER"} {
		t.Setenv(k, "x://"+k)
	}
	for in, want := range map[string]bool{"": false, "false": false, "junk": false, "true": true, "1": true} {
		t.Setenv("FEED_GO_HEAP_DUMP", in)
		c, err := Load()
		if err != nil {
			t.Fatal(err)
		}
		if c.HeapDump != want || c.HeapDumpThresholdMiB != 250 {
			t.Errorf("FEED_GO_HEAP_DUMP=%q -> %v threshold %d, want %v threshold 250", in, c.HeapDump, c.HeapDumpThresholdMiB, want)
		}
	}
	t.Setenv("FEED_GO_HEAP_DUMP", "true")
	for in, want := range map[string]int{"300": 300, " 1 ": 1, "4096": 4096} {
		t.Setenv("FEED_GO_HEAP_DUMP_THRESHOLD_MIB", in)
		c, err := Load()
		if err != nil || c.HeapDumpThresholdMiB != want {
			t.Errorf("FEED_GO_HEAP_DUMP_THRESHOLD_MIB=%q -> %v (%v), want %d", in, c, err, want)
		}
	}
	for _, in := range []string{"0", "-5", "junk", "1.5"} {
		t.Setenv("FEED_GO_HEAP_DUMP_THRESHOLD_MIB", in)
		if _, err := Load(); err == nil || !strings.Contains(err.Error(), "FEED_GO_HEAP_DUMP_THRESHOLD_MIB") {
			t.Errorf("switch on, FEED_GO_HEAP_DUMP_THRESHOLD_MIB=%q: err %v, want a refusal naming the variable", in, err)
		}
	}
	// Off, a bad value is unused and never refuses a start.
	t.Setenv("FEED_GO_HEAP_DUMP", "false")
	t.Setenv("FEED_GO_HEAP_DUMP_THRESHOLD_MIB", "junk")
	c, err := Load()
	if err != nil || c.HeapDumpThresholdMiB != 250 {
		t.Errorf("switch off, junk threshold: %v (%v), want 250 and no error", c, err)
	}
}
